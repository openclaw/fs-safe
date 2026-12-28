use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::os::fd::{AsFd, BorrowedFd, IntoRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::sync::atomic::{AtomicBool, Ordering};

use fs_safe_posix::{
    create_staged_file, is_child_basename, open_root_directory, same_regular_file,
};
use rustix::fs::{self, AtFlags, FileType, Mode, OFlags};
use rustix::io::Errno;

static INHERITED_STDIN: AtomicBool = AtomicBool::new(false);

ctor::declarative::ctor! {
    // Rust startup replaces a closed fd 0 with /dev/null before main. Record
    // its original presence so an absent input cannot publish an empty file.
    #[ctor(unsafe)]
    fn record_inherited_stdin() {
        // SAFETY: F_GETFD accepts any integer fd and needs no variadic argument.
        // This loader callback uses only a POSIX query and a static atomic.
        let flags = unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_GETFD) };
        INHERITED_STDIN.store(flags >= 0, Ordering::Relaxed);
    }
}

fn create_stage(
    parent: BorrowedFd<'_>,
    target: &OsStr,
    prefix: &str,
) -> io::Result<(String, File)> {
    for _ in 0..128 {
        let suffix = getrandom::u64().map_err(io::Error::other)? & 0xffff_ffff_ffff;
        let name = format!("{prefix}{suffix:012x}");
        if OsStr::new(&name) == target {
            continue;
        }
        match create_staged_file(parent, name.as_ref(), OFlags::WRONLY) {
            Ok(fd) => return Ok((name, File::from(fd))),
            Err(Errno::EXIST) => continue,
            Err(error) => return Err(error.into()),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate a staging file",
    ))
}

fn matches_file(parent: BorrowedFd<'_>, name: &OsStr, pin: &File) -> io::Result<bool> {
    let held = fs::fstat(pin).map_err(|error| {
        io::Error::other(format!(
            "could not identify the retained staged file: {error}"
        ))
    })?;
    let current = fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
    Ok(same_regular_file(&held, &current))
}

fn stage_matches(parent: BorrowedFd<'_>, stage: &OsStr, pin: &File) -> io::Result<bool> {
    match matches_file(parent, stage, pin) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        result => result,
    }
}

pub(super) fn close(file: File) -> io::Result<()> {
    // SAFETY: into_raw_fd transfers ownership of this descriptor exactly once.
    Ok(unsafe { rustix::io::try_close(file.into_raw_fd()) }?)
}

pub(super) fn open_parent(
    root: &OsStr,
    path: &OsStr,
    name: &OsStr,
    mkdir: bool,
) -> io::Result<std::os::fd::OwnedFd> {
    if !is_child_basename(name.as_bytes()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid basename",
        ));
    }
    super::directory::walk(open_root_directory(root)?, path, mkdir)
}

pub(super) fn require_stdin(operation: &str) -> io::Result<()> {
    if !INHERITED_STDIN.load(Ordering::Relaxed) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{operation} requires an open stdin"),
        ));
    }
    Ok(())
}

pub(super) fn open_input() -> io::Result<File> {
    // StdinLock can translate EBADF into EOF. File preserves the read error.
    Ok(File::from(io::stdin().as_fd().try_clone_to_owned()?))
}

pub(super) fn fill_payload(
    mut file: File,
    input: &mut impl io::Read,
    mode: Option<Mode>,
) -> io::Result<()> {
    io::copy(input, &mut file)?;
    if let Some(mode) = mode {
        fs::fchmod(&file, mode)?;
    }
    // The guest uses POSIX fsync. File::sync_all requests F_FULLFSYNC on macOS.
    fs::fsync(&file)?;
    close(file)
}

pub(super) fn run(root: &OsStr, path: &OsStr, name: &OsStr, mkdir: bool) -> io::Result<()> {
    let parent = open_parent(root, path, name, mkdir)?;
    require_stdin("write")?;
    let mut input = open_input()?;
    let mode = match fs::statat(&parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) if FileType::from_raw_mode(stat.st_mode).is_file() => {
            Some(Mode::from_raw_mode(stat.st_mode))
        }
        Ok(_) | Err(Errno::NOENT) => None,
        Err(error) => return Err(error.into()),
    };
    replace(parent, name, ".openclaw-write-", |file| {
        fill_payload(file, &mut input, mode)
    })
}

pub(super) fn replace(
    parent: OwnedFd,
    name: &OsStr,
    stage_prefix: &str,
    fill: impl FnOnce(File) -> io::Result<()>,
) -> io::Result<()> {
    let (stage, pin) = create_stage(parent.as_fd(), name, stage_prefix)?;
    let published = (|| -> io::Result<()> {
        fill(pin.try_clone()?)?;
        if !stage_matches(parent.as_fd(), stage.as_ref(), &pin)? {
            return Err(io::Error::other("staged file changed before publication"));
        }
        fs::renameat(&parent, stage.as_str(), &parent, name)?;
        Ok(())
    })();
    if let Err(error) = published {
        if stage_matches(parent.as_fd(), stage.as_ref(), &pin)? {
            match fs::unlinkat(&parent, stage.as_str(), AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => {}
                Err(error) => return Err(error.into()),
            }
        }
        return Err(error);
    }
    settle_replacement(parent, name, pin)
}

fn settle_replacement(parent: OwnedFd, name: &OsStr, pin: File) -> io::Result<()> {
    let published_identity = matches_file(parent.as_fd(), name, &pin);
    let closed = close(pin);
    let synced = fs::fsync(parent).map_err(io::Error::from);
    settlement_result(published_identity, closed, synced)
}

fn settlement_result(
    identity: io::Result<bool>,
    closed: io::Result<()>,
    synced: io::Result<()>,
) -> io::Result<()> {
    let failure = |step: &str, error: io::Error| {
        io::Error::new(
            error.kind(),
            format!(
                "destination was replaced, but {step} failed: {error}. Check the destination before retrying"
            ),
        )
    };
    if !identity.map_err(|e| failure("destination identity check", e))? {
        return Err(failure(
            "destination identity check",
            io::Error::other("published file differs from the staged file"),
        ));
    }
    closed.map_err(|e| failure("staging descriptor close", e))?;
    synced.map_err(|e| failure("parent directory sync", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_partial_copy_keeps_its_stage_private_and_the_previous_destination_visible() {
        use crate::test_support::Fixture;
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;

        let fixture = Fixture::new();
        let target = fixture.0.join("report");
        std::fs::write(&target, b"previous").unwrap();
        let parent = open_root_directory(fixture.0.as_os_str()).unwrap();
        replace(
            parent,
            OsStr::new("report"),
            ".openclaw-copy-",
            |mut stage| {
                stage.write_all(b"first ")?;
                assert_eq!(stage.metadata()?.permissions().mode() & 0o7777 & !0o600, 0);
                assert_eq!(std::fs::read(&target)?, b"previous");
                fill_payload(stage, &mut &b"second"[..], Some(Mode::from(0o644)))
            },
        )
        .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"first second");
        assert_eq!(
            std::fs::metadata(&target).unwrap().permissions().mode() & 0o7777,
            0o644
        );
    }

    #[test]
    fn a_later_replacement_survives_settlement_of_the_earlier_copy() {
        use crate::test_support::Fixture;

        let fixture = Fixture::new();
        let parent = open_root_directory(fixture.0.as_os_str()).unwrap();
        let name = OsStr::new("report");
        let (stage, first) = create_stage(parent.as_fd(), name, ".openclaw-copy-").unwrap();
        fill_payload(first.try_clone().unwrap(), &mut &b"first"[..], None).unwrap();
        fs::renameat(&parent, stage.as_str(), &parent, name).unwrap();
        replace(
            parent.try_clone().unwrap(),
            name,
            ".openclaw-copy-",
            |file| fill_payload(file, &mut &b"second"[..], None),
        )
        .unwrap();
        let error = settle_replacement(parent, name, first).unwrap_err();
        assert!(error.to_string().contains("destination identity check"));
        assert!(
            error
                .to_string()
                .contains("Check the destination before retrying")
        );
        assert_eq!(std::fs::read(fixture.0.join(name)).unwrap(), b"second");
        assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 1);
    }

    #[test]
    fn missing_stage_is_settled_but_missing_destination_reports_the_os_error() {
        let parent = File::open(std::env::temp_dir()).unwrap();
        let (stage, pin) =
            create_stage(parent.as_fd(), OsStr::new("report"), ".openclaw-write-").unwrap();
        fs::unlinkat(&parent, stage.as_str(), AtFlags::empty()).unwrap();
        assert!(!stage_matches(parent.as_fd(), stage.as_ref(), &pin).unwrap());
        let identity = matches_file(parent.as_fd(), stage.as_ref(), &pin);
        let error = settlement_result(identity, Ok(()), Ok(())).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert!(
            error
                .to_string()
                .contains(&io::Error::from(Errno::NOENT).to_string())
        );
    }

    #[test]
    fn post_replacement_failures_name_the_step_and_preserve_the_cause() {
        let os_error = || io::Error::from(Errno::IO);
        let cause = os_error().to_string();
        let check = |result: io::Result<()>, step: &str, expected: &str| {
            assert_eq!(
                result.unwrap_err().to_string(),
                format!(
                    "destination was replaced, but {step} failed: {expected}. Check the destination before retrying"
                )
            );
        };
        let identify = settlement_result(Err(os_error()), Ok(()), Ok(()));
        check(identify, "destination identity check", &cause);
        let mismatch = settlement_result(Ok(false), Ok(()), Ok(()));
        check(
            mismatch,
            "destination identity check",
            "published file differs from the staged file",
        );
        let close = settlement_result(Ok(true), Err(os_error()), Err(os_error()));
        check(close, "staging descriptor close", &cause);
        let sync = settlement_result(Ok(true), Ok(()), Err(os_error()));
        check(sync, "parent directory sync", &cause);
    }
}
