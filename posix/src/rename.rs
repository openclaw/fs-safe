use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};

use fs_safe_posix::{
    create_staged_file, open_directory_component, open_same_mount_directory_component,
};
use rustix::fs::{self, AtFlags, FileType, Mode, OFlags, Stat};
use rustix::io::Errno;

use super::{copy, create, directory, read, remove, write};

const PAYLOAD: &str = "entry";

fn inspect(parent: BorrowedFd<'_>, name: &OsStr) -> io::Result<Stat> {
    Ok(fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?)
}

fn kind(stat: &Stat) -> FileType {
    FileType::from_raw_mode(stat.st_mode)
}

fn unsupported_entry() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "cross-device move requires a regular file, directory or symlink",
    )
}

fn verify_snapshot(actual: &Stat, expected: &Stat) -> io::Result<()> {
    if !directory::same_snapshot(actual, expected) {
        return Err(io::Error::other("source changed during cross-device move"));
    }
    Ok(())
}

fn verify_name(parent: BorrowedFd<'_>, name: &OsStr, held: &Stat) -> io::Result<()> {
    let named = inspect(parent, name)?;
    if named.st_dev != held.st_dev || named.st_ino != held.st_ino || kind(&named) != kind(held) {
        return Err(io::Error::other("move entry identity changed"));
    }
    Ok(())
}

fn source_directory(parent: BorrowedFd<'_>, name: &OsStr, expected: &Stat) -> io::Result<OwnedFd> {
    let fd = open_same_mount_directory_component(parent, name).map_err(|error| {
        let cause = io::Error::from(error);
        io::Error::new(
            cause.kind(),
            format!("could not open source directory for same-mount descent: {cause}"),
        )
    })?;
    verify_snapshot(&fs::fstat(&fd)?, expected)?;
    Ok(fd)
}

fn after_publication(step: &str, error: io::Error) -> io::Error {
    io::Error::new(
        error.kind(),
        format!(
            "move destination was published, but {step} failed: {error}. Inspect source and destination before retrying"
        ),
    )
}

fn sync_parents(source: BorrowedFd<'_>, destination: BorrowedFd<'_>) -> io::Result<()> {
    fs::fsync(destination).map_err(|e| after_publication("destination parent sync", e.into()))?;
    fs::fsync(source).map_err(|e| after_publication("source parent sync", e.into()))
}

struct Entry {
    name: OsString,
    expected: Stat,
    // Exclusive end of this directory's preorder range. Cleanup can revisit
    // exactly the copied entries without recursively consuming the Rust stack.
    subtree_end: usize,
}

struct CopyDirectory {
    source: OwnedFd,
    destination: OwnedFd,
    entries: std::vec::IntoIter<OsString>,
    index: usize,
}

impl CopyDirectory {
    fn new(source: OwnedFd, destination: OwnedFd, index: usize) -> io::Result<Self> {
        let entries = directory::child_names(source.as_fd())?.into_iter();
        Ok(Self {
            source,
            destination,
            entries,
            index,
        })
    }
}

fn copy_link(
    src: BorrowedFd<'_>,
    name: &OsStr,
    dst: BorrowedFd<'_>,
    target: &OsStr,
) -> io::Result<()> {
    let value = fs::readlinkat(src, name, Vec::new())?;
    Ok(fs::symlinkat(value.as_c_str(), dst, target)?)
}

fn copy_tree(source: OwnedFd, destination: OwnedFd, root: Entry) -> io::Result<Vec<Entry>> {
    let mut manifest = vec![root];
    let mut stack = vec![CopyDirectory::new(source, destination, 0)?];
    while let Some(frame) = stack.last_mut() {
        let Some(name) = frame.entries.next() else {
            manifest[frame.index].subtree_end = manifest.len();
            stack.pop();
            continue;
        };
        let src = frame.source.as_fd();
        let dst = frame.destination.as_fd();
        let expected = inspect(src, &name)?;
        let index = manifest.len();
        match kind(&expected) {
            FileType::Directory => {
                let child = source_directory(src, &name, &expected)?;
                fs::mkdirat(dst, &name, Mode::from_raw_mode(expected.st_mode))?;
                let output = open_directory_component(dst, &name)?;
                stack.push(CopyDirectory::new(child, output, index)?);
            }
            FileType::Symlink => copy_link(src, &name, dst, &name)?,
            FileType::RegularFile => {
                let (file, _) = read::open_regular(src, &name, "cross-device move")?;
                verify_snapshot(&fs::fstat(&file)?, &expected)?;
                let output = create_staged_file(dst, &name, OFlags::WRONLY)?;
                copy::copy_payload(
                    file,
                    Mode::from_raw_mode(expected.st_mode),
                    File::from(output),
                )?;
            }
            _ => return Err(unsupported_entry()),
        }
        manifest.push(Entry {
            name,
            expected,
            subtree_end: index + 1,
        });
    }
    Ok(manifest)
}

fn unlink_source(parent: BorrowedFd<'_>, name: &OsStr, expected: &Stat) -> io::Result<()> {
    verify_snapshot(&inspect(parent, name)?, expected)?;
    Ok(fs::unlinkat(parent, name, AtFlags::empty())?)
}

fn remove_copied(source: BorrowedFd<'_>, manifest: &[Entry]) -> io::Result<()> {
    let mut stack: Vec<(usize, OwnedFd)> = Vec::new();
    let mut index = 0;
    while index < manifest.len() || !stack.is_empty() {
        let mut parent = source;
        for (ancestor, fd) in &stack {
            let entry = &manifest[*ancestor];
            verify_name(parent, &entry.name, &entry.expected)?;
            parent = fd.as_fd();
        }
        if stack
            .last()
            .is_some_and(|(at, _)| manifest[*at].subtree_end == index)
        {
            let (at, _held) = stack.pop().unwrap();
            let containing = stack.last().map_or(source, |(_, fd)| fd.as_fd());
            let entry = &manifest[at];
            verify_name(containing, &entry.name, &entry.expected)?;
            fs::unlinkat(containing, &entry.name, AtFlags::REMOVEDIR)?;
            continue;
        }
        let entry = &manifest[index];
        if kind(&entry.expected).is_dir() {
            let child = source_directory(parent, &entry.name, &entry.expected)?;
            stack.push((index, child));
        } else {
            unlink_source(parent, &entry.name, &entry.expected)?;
        }
        index += 1;
    }
    Ok(())
}

fn move_file(
    src: BorrowedFd<'_>,
    name: &OsStr,
    dst: BorrowedFd<'_>,
    target: &OsStr,
    expected: &Stat,
) -> io::Result<()> {
    let (file, _) = read::open_regular(src, name, "cross-device move")?;
    verify_snapshot(&fs::fstat(&file)?, expected)?;
    let pin = write::publish(dst, target, ".openclaw-write-", |stage| {
        copy::copy_payload(file, Mode::from_raw_mode(expected.st_mode), stage)
    })?;
    if !write::matches_file(dst, target, &pin)
        .map_err(|e| after_publication("destination identity check", e))?
    {
        return Err(after_publication(
            "destination identity check",
            io::Error::other("published file differs from the staged file"),
        ));
    }
    write::close(pin).map_err(|e| after_publication("stage descriptor close", e))?;
    unlink_source(src, name, expected).map_err(|e| after_publication("source cleanup", e))
}

fn discard_stage(
    parent: BorrowedFd<'_>,
    name: &str,
    dir: BorrowedFd<'_>,
    payload_is_tree: bool,
) -> io::Result<()> {
    verify_name(parent, name.as_ref(), &fs::fstat(dir)?)?;
    match fs::statat(dir, PAYLOAD, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(_) if payload_is_tree => remove::remove_at(dir, PAYLOAD.as_ref(), true)?,
        Ok(_) => fs::unlinkat(dir, PAYLOAD, AtFlags::empty())?,
        Err(Errno::NOENT) => {}
        Err(error) => return Err(error.into()),
    }
    remove_empty_stage(parent, name, dir)
}

fn remove_empty_stage(parent: BorrowedFd<'_>, name: &str, dir: BorrowedFd<'_>) -> io::Result<()> {
    verify_name(parent, name.as_ref(), &fs::fstat(dir)?)?;
    Ok(fs::unlinkat(parent, name, AtFlags::REMOVEDIR)?)
}

fn move_directory_or_link(
    src: BorrowedFd<'_>,
    name: &OsStr,
    dst: BorrowedFd<'_>,
    target: &OsStr,
    expected: Stat,
) -> io::Result<()> {
    let is_directory = kind(&expected).is_dir();
    let source = if is_directory {
        Some(source_directory(src, name, &expected)?)
    } else {
        None
    };
    let (stage, dir) = create::create_directory(dst, target, ".openclaw-move-")?;
    let publication = (|| -> io::Result<_> {
        let root = Entry {
            name: name.to_owned(),
            expected,
            subtree_end: 1,
        };
        let (manifest, held) = if let Some(source) = source {
            let mode = Mode::from_raw_mode(root.expected.st_mode);
            fs::mkdirat(
                &dir,
                PAYLOAD,
                if mode.is_empty() {
                    Mode::from(0o700)
                } else {
                    mode
                },
            )?;
            let payload = open_directory_component(dir.as_fd(), PAYLOAD.as_ref())?;
            let manifest = copy_tree(source, payload.try_clone()?, root)?;
            (manifest, Some(payload))
        } else {
            copy_link(src, name, dir.as_fd(), PAYLOAD.as_ref())?;
            (vec![root], None)
        };
        verify_name(dst, stage.as_ref(), &fs::fstat(&dir)?)?;
        let payload = inspect(dir.as_fd(), PAYLOAD.as_ref())?;
        if let Some(fd) = &held {
            verify_name(dir.as_fd(), PAYLOAD.as_ref(), &fs::fstat(fd)?)?;
        }
        fs::renameat(&dir, PAYLOAD, dst, target)?;
        Ok((manifest, held, payload))
    })();
    let (manifest, held, published) = match publication {
        Ok(value) => value,
        Err(error) => {
            discard_stage(dst, &stage, dir.as_fd(), is_directory)?;
            return Err(error);
        }
    };
    let settlement = (|| -> io::Result<()> {
        verify_name(dst, target, &published)?;
        if let Some(fd) = held
            && Mode::from_raw_mode(manifest[0].expected.st_mode).is_empty()
        {
            fs::fchmod(fd, Mode::empty())?;
        }
        Ok(())
    })();
    let cleanup = remove_empty_stage(dst, &stage, dir.as_fd());
    settlement.map_err(|e| after_publication("destination settlement", e))?;
    cleanup.map_err(|e| after_publication("stage cleanup", e))?;
    remove_copied(src, &manifest).map_err(|e| after_publication("source cleanup", e))
}

pub(super) fn run(
    source: (&OsStr, &OsStr, &OsStr),
    destination: (&OsStr, &OsStr, &OsStr),
    mkdir: bool,
) -> io::Result<()> {
    let (src, dst) = directory::open_parents(source, destination, mkdir)?;
    let (name, target) = (source.2, destination.2);
    match fs::renameat(&src, name, &dst, target) {
        Ok(()) => sync_parents(src.as_fd(), dst.as_fd()),
        Err(Errno::XDEV) => cross_device(src.as_fd(), name, dst.as_fd(), target),
        Err(error) => Err(error.into()),
    }
}

fn cross_device(
    src: BorrowedFd<'_>,
    name: &OsStr,
    dst: BorrowedFd<'_>,
    target: &OsStr,
) -> io::Result<()> {
    let expected = inspect(src, name)?;
    match kind(&expected) {
        FileType::Directory | FileType::Symlink => {
            move_directory_or_link(src, name, dst, target, expected)?
        }
        FileType::RegularFile => move_file(src, name, dst, target, &expected)?,
        _ => return Err(unsupported_entry()),
    }
    sync_parents(src, dst)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Fixture;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn fallback_preserves_file_modes_links_and_nested_contents() {
        let source = Fixture::new();
        let destination = Fixture::new();
        let src = fs_safe_posix::open_root_directory(source.0.as_os_str()).unwrap();
        let dst = fs_safe_posix::open_root_directory(destination.0.as_os_str()).unwrap();
        let call =
            |name: &str| cross_device(src.as_fd(), name.as_ref(), dst.as_fd(), name.as_ref());
        std::fs::write(source.0.join("file"), b"full").unwrap();
        std::fs::set_permissions(
            source.0.join("file"),
            std::fs::Permissions::from_mode(0o654),
        )
        .unwrap();
        std::fs::write(destination.0.join("file"), b"prior").unwrap();
        call("file").unwrap();
        assert_eq!(std::fs::read(destination.0.join("file")).unwrap(), b"full");
        assert_eq!(
            std::fs::metadata(destination.0.join("file"))
                .unwrap()
                .permissions()
                .mode()
                & 0o7777,
            0o654
        );

        std::os::unix::fs::symlink("literal", source.0.join("link")).unwrap();
        call("link").unwrap();
        assert_eq!(
            std::fs::read_link(destination.0.join("link")).unwrap(),
            std::path::Path::new("literal")
        );
        std::fs::create_dir_all(source.0.join("tree/first/second")).unwrap();
        std::fs::write(source.0.join("tree/first/file"), b"nested").unwrap();
        std::fs::create_dir(source.0.join("tree/last")).unwrap();
        call("tree").unwrap();
        assert!(destination.0.join("tree/first/second").is_dir());
        assert!(destination.0.join("tree/last").is_dir());
        assert_eq!(
            std::fs::read(destination.0.join("tree/first/file")).unwrap(),
            b"nested"
        );
        assert_eq!(std::fs::read_dir(&source.0).unwrap().count(), 0);
    }
}
