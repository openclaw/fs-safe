use std::ffi::{OsStr, OsString};
use std::io;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStringExt;

use rustix::fs::{self, AtFlags, Dir, FileType, Stat};
use rustix::io::Errno;

use super::directory;

struct Directory {
    name: OsString,
    fd: OwnedFd,
    expected: Stat,
    children: std::vec::IntoIter<OsString>,
}

fn inspect(parent: BorrowedFd<'_>, name: &OsStr) -> io::Result<Stat> {
    Ok(fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?)
}

fn verify(current: &Stat, expected: &Stat) -> io::Result<()> {
    if current.st_dev != expected.st_dev
        || current.st_ino != expected.st_ino
        || FileType::from_raw_mode(current.st_mode) != FileType::from_raw_mode(expected.st_mode)
    {
        return Err(io::Error::other("removal entry identity changed"));
    }
    Ok(())
}

fn unlink(parent: BorrowedFd<'_>, name: &OsStr, expected: &Stat) -> io::Result<()> {
    verify(&inspect(parent, name)?, expected)?;
    let flags = if FileType::from_raw_mode(expected.st_mode).is_dir() {
        AtFlags::REMOVEDIR
    } else {
        AtFlags::empty()
    };
    // POSIX unlinkat acts on the name relative to the retained parent.
    // It has no compare-and-unlink operation.
    Ok(fs::unlinkat(parent, name, flags)?)
}

fn descent_error(error: Errno) -> io::Error {
    let cause = io::Error::from(error);
    if error == Errno::XDEV {
        return io::Error::new(
            cause.kind(),
            format!("recursive remove cannot cross mounts: {cause}"),
        );
    }
    #[cfg(target_os = "linux")]
    if error == Errno::NOSYS {
        return io::Error::new(
            io::ErrorKind::Unsupported,
            format!("recursive remove requires openat2 with RESOLVE_NO_XDEV: {cause}"),
        );
    }
    #[cfg(target_os = "linux")]
    if cause.kind() == io::ErrorKind::PermissionDenied {
        return io::Error::new(
            cause.kind(),
            format!(
                "recursive remove could not open a directory with openat2 and RESOLVE_NO_XDEV: {cause}"
            ),
        );
    }
    cause
}

#[cfg(target_os = "linux")]
fn open_child(parent: BorrowedFd<'_>, name: &OsStr) -> io::Result<OwnedFd> {
    fs_safe_posix::open_same_mount_directory_component(parent, name).map_err(descent_error)
}

#[cfg(target_os = "macos")]
fn open_child(parent: BorrowedFd<'_>, name: &OsStr) -> io::Result<OwnedFd> {
    let child = fs_safe_posix::open_directory_component(parent, name)?;
    if !fs_safe_posix::same_mount(&fs::fstatfs(parent)?, &fs::fstatfs(&child)?) {
        return Err(descent_error(Errno::XDEV));
    }
    Ok(child)
}

fn visit(parent: BorrowedFd<'_>, name: &OsStr, recursive: bool) -> io::Result<Option<Directory>> {
    let expected = inspect(parent, name)?;
    if !recursive || !FileType::from_raw_mode(expected.st_mode).is_dir() {
        unlink(parent, name, &expected)?;
        return Ok(None);
    }

    let fd = open_child(parent, name)?;
    verify(&fs::fstat(&fd)?, &expected)?;
    // List the admitted descriptor before modifying the directory. Reopening
    // "." would require search permission even for an empty readable directory.
    let mut children = Vec::new();
    for child in Dir::new(fd.try_clone()?)? {
        let entry = child?;
        let bytes = entry.file_name().to_bytes();
        if !matches!(bytes, b"." | b"..") {
            children.push(OsString::from_vec(bytes.to_vec()));
        }
    }
    Ok(Some(Directory {
        name: name.to_owned(),
        fd,
        expected,
        children: children.into_iter(),
    }))
}

fn check_directories(root_parent: BorrowedFd<'_>, stack: &[Directory]) -> io::Result<()> {
    let mut parent = root_parent;
    for frame in stack {
        verify(&inspect(parent, &frame.name)?, &frame.expected)?;
        parent = frame.fd.as_fd();
    }
    Ok(())
}

fn remove_at(parent: BorrowedFd<'_>, name: &OsStr, recursive: bool) -> io::Result<()> {
    let mut stack: Vec<_> = visit(parent, name, recursive)?.into_iter().collect();
    while !stack.is_empty() {
        check_directories(parent, &stack)?;
        let directory = stack.last_mut().unwrap();
        if let Some(name) = directory.children.next() {
            if let Some(child) = visit(directory.fd.as_fd(), &name, true)? {
                stack.push(child);
            }
        } else {
            let finished = stack.pop().unwrap();
            let containing = stack.last().map_or(parent, |entry| entry.fd.as_fd());
            unlink(containing, &finished.name, &finished.expected)?;
        }
    }

    Ok(())
}

pub(super) fn run(
    root: &OsStr,
    path: &OsStr,
    name: &OsStr,
    recursive: bool,
    force: bool,
) -> io::Result<()> {
    let parent = directory::open_parent(root, path, name, false)?;
    // The released guest stops the entire operation at the first missing entry.
    // Force applies only after opening the root and parent.
    if let Err(error) = remove_at(parent.as_fd(), name, recursive) {
        if force && error.kind() == io::ErrorKind::NotFound {
            return Ok(());
        }
        return Err(error);
    }
    fs::fsync(parent).map_err(|error| {
        let cause = io::Error::from(error);
        io::Error::new(cause.kind(), format!("entry was removed but parent directory sync failed: {cause}. Check the destination before retrying"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explains_an_unavailable_mount_boundary() {
        let cause = io::Error::from(Errno::XDEV);
        assert_eq!(
            descent_error(Errno::XDEV).to_string(),
            format!("recursive remove cannot cross mounts: {cause}")
        );
        #[cfg(target_os = "linux")]
        {
            let cause = io::Error::from(Errno::NOSYS);
            assert_eq!(
                descent_error(Errno::NOSYS).to_string(),
                format!("recursive remove requires openat2 with RESOLVE_NO_XDEV: {cause}")
            );
            let cause = io::Error::from(Errno::PERM);
            assert_eq!(
                descent_error(Errno::PERM).to_string(),
                format!(
                    "recursive remove could not open a directory with openat2 and RESOLVE_NO_XDEV: {cause}"
                )
            );
        }
    }
}
