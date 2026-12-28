use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};

use fs_safe_posix::{create_staged_file, open_directory_component, same_regular_file};
use rustix::fs::{self, AtFlags, Mode, OFlags, RenameFlags, Stat};
use rustix::io::Errno;

use super::{Failure, write};

const PAYLOAD: &str = "payload";

// Keep stdin on read(2). File-to-file io::copy can splice a pipe, which
// ignores O_NONBLOCK on older Linux kernels and waits past the caller's boundary.
struct CreateInput(File);

impl Read for CreateInput {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.read(buf).map_err(|error| {
            if error.kind() == io::ErrorKind::WouldBlock {
                io::Error::new(error.kind(), format!("create payload would block before publication: {error}. Supply the complete input and retry"))
            } else {
                error
            }
        })
    }
}

fn stat(parent: BorrowedFd<'_>, name: &OsStr) -> rustix::io::Result<Stat> {
    fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)
}

fn require_absent(parent: BorrowedFd<'_>, name: &OsStr) -> Result<(), Failure> {
    match stat(parent, name) {
        Ok(_) => Err(Failure::Exists),
        Err(Errno::NOENT) => Ok(()),
        Err(error) => Err(io::Error::from(error).into()),
    }
}

fn same_directory(a: &Stat, b: &Stat) -> bool {
    a.st_dev == b.st_dev
        && a.st_ino == b.st_ino
        && a.st_mode == b.st_mode
        && a.st_size == b.st_size
        && a.st_mtime == b.st_mtime
        && a.st_mtime_nsec == b.st_mtime_nsec
        && a.st_ctime == b.st_ctime
        && a.st_ctime_nsec == b.st_ctime_nsec
        && fs::FileType::from_raw_mode(a.st_mode).is_dir()
}

fn remove_directory(parent: BorrowedFd<'_>, name: &str, held: &Stat) -> io::Result<()> {
    match stat(parent, name.as_ref()) {
        Ok(current) if same_directory(held, &current) => {
            match fs::unlinkat(parent, name, AtFlags::REMOVEDIR) {
                Ok(()) => fs::fsync(parent)?,
                Err(Errno::NOENT) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(_) | Err(Errno::NOENT) => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

fn create_directory(parent: BorrowedFd<'_>, target: &OsStr) -> io::Result<(String, OwnedFd)> {
    for _ in 0..128 {
        let suffix = getrandom::u64().map_err(io::Error::other)? & 0xffff_ffff_ffff;
        let name = format!(".openclaw-create-{suffix:012x}");
        if OsStr::new(&name) == target {
            continue;
        }
        match fs::mkdirat(parent, name.as_str(), Mode::from(0o700)) {
            Ok(()) => {}
            Err(Errno::EXIST) => continue,
            Err(error) => return Err(error.into()),
        }
        let created = stat(parent, name.as_ref())?;
        let opened = open_directory_component(parent, name.as_ref()).and_then(|dir| {
            if same_directory(&created, &fs::fstat(&dir)?) {
                Ok(dir)
            } else {
                Err(Errno::STALE)
            }
        });
        match opened {
            Ok(dir) => return Ok((name, dir)),
            Err(error) => {
                remove_directory(parent, &name, &created)?;
                return Err(error.into());
            }
        }
    }
    Err(io::Error::other("could not allocate a staging directory"))
}

fn cleanup(
    parent: BorrowedFd<'_>,
    name: &str,
    dir: OwnedFd,
    expected: Option<&Stat>,
) -> io::Result<()> {
    match stat(dir.as_fd(), PAYLOAD.as_ref()) {
        Ok(payload)
            if expected.is_some_and(|s| same_regular_file(s, &payload))
                && payload.st_nlink == 1 =>
        {
            match fs::unlinkat(&dir, PAYLOAD, AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => {}
                Err(error) => return Err(error.into()),
            }
        }
        // A changed payload or an unsettled link pair stays available for reconciliation.
        Ok(_) => return Ok(()),
        Err(Errno::NOENT) => {}
        Err(error) => return Err(error.into()),
    }
    let held = fs::fstat(&dir)?;
    write::close(File::from(dir))?;
    remove_directory(parent, name, &held)
}

fn after_publication(step: &str, error: io::Error) -> io::Error {
    io::Error::new(
        error.kind(),
        format!(
            "destination was created, but {step} failed: {error}. Check the destination before retrying"
        ),
    )
}

fn verify(
    parent: BorrowedFd<'_>,
    name: &OsStr,
    expected: &Stat,
    links: Option<u64>,
) -> io::Result<()> {
    let named = stat(parent, name)?;
    if !same_regular_file(expected, &named) {
        return Err(io::Error::other("published file identity changed"));
    }
    #[allow(clippy::unnecessary_cast)]
    if links.is_some_and(|n| named.st_nlink as u64 != n) {
        return Err(io::Error::other("publication link count changed"));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn link_payload(
    dir: BorrowedFd<'_>,
    parent: BorrowedFd<'_>,
    name: &OsStr,
    expected: &Stat,
    filesystem: &fs::StatFs,
    published: &mut bool,
) -> Result<(), Failure> {
    // On NFS-backed 9p, unlink can leave the destination with a second link.
    if fs_safe_posix::is_9p_filesystem(filesystem) {
        // Shared 9p can reject rename flags before checking an occupied name.
        require_absent(parent, name)?;
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "exclusive create requires atomic no-replace rename on 9p. Use a destination filesystem that supports it",
        ).into());
    }
    verify(dir, PAYLOAD.as_ref(), expected, Some(1))?;
    match fs::linkat(dir, PAYLOAD, parent, name, AtFlags::empty()) {
        Ok(()) => *published = true,
        Err(Errno::EXIST) => return Err(Failure::Exists),
        Err(error) => return Err(io::Error::from(error).into()),
    }
    // Both names must still identify the payload before removing the staging link.
    verify(parent, name, expected, Some(2))
        .and_then(|()| verify(dir, PAYLOAD.as_ref(), expected, Some(2)))
        .map_err(|e| after_publication("link verification", e))?;
    fs::unlinkat(dir, PAYLOAD, AtFlags::empty())
        .map_err(|e| after_publication("staging link removal", e.into()))?;
    verify(parent, name, expected, Some(1))
        .map_err(|e| after_publication("destination link verification", e))?;
    Ok(())
}

fn settle(parent: BorrowedFd<'_>, name: &OsStr, expected: &Stat) -> io::Result<()> {
    verify(parent, name, expected, None)
        .map_err(|e| after_publication("destination identity check", e))?;
    fs::fsync(parent).map_err(|e| after_publication("parent directory sync", e.into()))
}

pub(super) fn run(root: &OsStr, path: &OsStr, name: &OsStr, mkdir: bool) -> Result<(), Failure> {
    // CPython rejects a directory stdin at startup, before creating any parents.
    let input_mode = fs::fstat(io::stdin().as_fd())
        .map_err(io::Error::from)?
        .st_mode;
    if fs::FileType::from_raw_mode(input_mode).is_dir() {
        let error = io::Error::from(Errno::ISDIR);
        return Err(io::Error::new(error.kind(), format!("invalid create stdin: {error}")).into());
    }
    let parent = super::directory::open_parent(root, path, name, mkdir)?;
    // The released dispatcher requires the stream object before calling create.
    // A supplied stream is first consumed after the existing-name check.
    write::require_stdin("create")?;
    require_absent(parent.as_fd(), name)?;
    let mut input = CreateInput(write::open_input()?);
    let (stage, dir) = create_directory(parent.as_fd(), name)?;
    let mut identity = None;
    let mut published = false;
    let result = (|| -> Result<(), Failure> {
        let payload = create_staged_file(dir.as_fd(), PAYLOAD.as_ref(), OFlags::WRONLY)
            .map_err(io::Error::from)?;
        let expected = identity.insert(fs::fstat(&payload).map_err(io::Error::from)?);
        // Close the only payload descriptor before publication so NFS can retire its staging link.
        write::fill_payload(File::from(payload), &mut input, None)?;
        match fs::renameat_with(&dir, PAYLOAD, &parent, name, RenameFlags::NOREPLACE) {
            Ok(()) => published = true,
            Err(Errno::EXIST) => return Err(Failure::Exists),
            #[cfg(target_os = "linux")]
            Err(error) if fs_safe_posix::no_replace_unsupported(error) => {
                let filesystem = fs::fstatfs(&parent).map_err(io::Error::from)?;
                link_payload(
                    dir.as_fd(),
                    parent.as_fd(),
                    name,
                    expected,
                    &filesystem,
                    &mut published,
                )?;
            }
            Err(error) => return Err(io::Error::from(error).into()),
        }
        settle(parent.as_fd(), name, expected)?;
        Ok(())
    })();
    finish(
        result,
        cleanup(parent.as_fd(), &stage, dir, identity.as_ref()),
        published,
    )
}

fn finish(
    result: Result<(), Failure>,
    cleanup: io::Result<()>,
    published: bool,
) -> Result<(), Failure> {
    let Err(cleanup) = cleanup else { return result };
    let error = match result {
        Err(Failure::Other(first)) => io::Error::new(
            first.kind(),
            format!("{first}. Staging cleanup also failed: {cleanup}"),
        ),
        Err(Failure::Exists) => io::Error::new(
            cleanup.kind(),
            format!("destination already exists. Staging cleanup failed: {cleanup}"),
        ),
        _ if published => after_publication("staging cleanup", cleanup),
        _ => cleanup,
    };
    Err(error.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Fixture;

    #[test]
    fn reports_both_settlement_and_cleanup_errors() {
        let first = after_publication("parent directory sync", io::Error::from(Errno::IO));
        let cleanup = io::Error::from(Errno::ACCESS);
        let expected = format!("{first}. Staging cleanup also failed: {cleanup}");
        let result = finish(Err(first.into()), Err(cleanup), true);
        assert!(matches!(result, Err(Failure::Other(error)) if error.to_string() == expected));
    }

    #[test]
    fn settlement_error_keeps_the_published_file_and_identifies_the_failed_step() {
        let root = Fixture::new();
        let parent = File::open(&root.0).unwrap();
        std::fs::write(root.0.join("payload"), b"complete").unwrap();
        std::fs::write(root.0.join("other"), b"different").unwrap();
        let other = stat(parent.as_fd(), "other".as_ref()).unwrap();
        fs::renameat(&parent, "payload", &parent, "result").unwrap();
        let error = settle(parent.as_fd(), "result".as_ref(), &other).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("destination was created, but destination identity check failed")
        );
        assert!(
            error
                .to_string()
                .contains("Check the destination before retrying")
        );
        assert_eq!(std::fs::read(root.0.join("result")).unwrap(), b"complete");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn checked_link_fallback_publishes_once_and_leaves_an_existing_file_in_place() {
        let root = Fixture::new();
        let parent = File::open(&root.0).unwrap();
        let filesystem = fs::fstatfs(&parent).unwrap();
        if fs_safe_posix::is_9p_filesystem(&filesystem) {
            return;
        }
        let dest = OsStr::new("report");
        for (bytes, collision) in [(b"first".as_slice(), false), (b"second".as_slice(), true)] {
            let (name, dir) = create_directory(parent.as_fd(), dest).unwrap();
            std::fs::write(root.0.join(&name).join(PAYLOAD), bytes).unwrap();
            let expected = stat(dir.as_fd(), PAYLOAD.as_ref()).unwrap();
            let mut published = false;
            let result = link_payload(
                dir.as_fd(),
                parent.as_fd(),
                dest,
                &expected,
                &filesystem,
                &mut published,
            );
            assert_eq!(published, !collision);
            if collision {
                assert!(matches!(result, Err(Failure::Exists)));
            } else {
                assert!(result.is_ok());
            }
            cleanup(parent.as_fd(), &name, dir, Some(&expected)).unwrap();
            assert_eq!(std::fs::read(root.0.join(dest)).unwrap(), b"first");
            assert_eq!(std::fs::read_dir(&root.0).unwrap().count(), 1);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn unsupported_rename_on_9p_distinguishes_absence_from_collision() {
        let root = Fixture::new();
        let parent = File::open(&root.0).unwrap();
        let dest = OsStr::new("report");
        let (stage, dir) = create_directory(parent.as_fd(), dest).unwrap();
        std::fs::write(root.0.join(&stage).join(PAYLOAD), b"complete").unwrap();
        let expected = stat(dir.as_fd(), PAYLOAD.as_ref()).unwrap();
        let mut filesystem = fs::fstatfs(&parent).unwrap();
        filesystem.f_type = 0x0102_1997;
        let mut published = false;
        let result = link_payload(
            dir.as_fd(),
            parent.as_fd(),
            dest,
            &expected,
            &filesystem,
            &mut published,
        );
        assert!(
            matches!(result, Err(Failure::Other(error)) if error.kind() == io::ErrorKind::Unsupported
            && error.to_string().contains("requires atomic no-replace rename on 9p"))
        );
        assert!(!published && !root.0.join(dest).exists());
        assert_eq!(stat(dir.as_fd(), PAYLOAD.as_ref()).unwrap().st_nlink, 1);
        std::fs::write(root.0.join(dest), b"original").unwrap();
        let original = stat(parent.as_fd(), dest).unwrap();
        let collision = link_payload(
            dir.as_fd(),
            parent.as_fd(),
            dest,
            &expected,
            &filesystem,
            &mut published,
        );
        assert!(matches!(collision, Err(Failure::Exists)));
        assert!(!published);
        cleanup(parent.as_fd(), &stage, dir, Some(&expected)).unwrap();
        assert_eq!(std::fs::read_dir(&root.0).unwrap().count(), 1);
        assert_eq!(std::fs::read(root.0.join(dest)).unwrap(), b"original");
        assert!(same_regular_file(
            &original,
            &stat(parent.as_fd(), dest).unwrap()
        ));
    }
}
