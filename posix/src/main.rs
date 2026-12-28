use std::ffi::OsString;
use std::io::{self, Write};
use std::process::ExitCode;

enum Failure {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Exists,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Missing,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    TooLarge,
    Other(io::Error),
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::Other(error)
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod create;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod directory;
#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
#[path = "../tests/support/mod.rs"]
mod test_support;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod write;

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod read {
    use super::*;
    use std::ffi::OsStr;
    use std::fs::File;
    use std::io::Read;
    use std::os::fd::AsFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;

    use fs_safe_posix::{is_child_basename, open_root_directory};
    use rustix::fs::{Mode, OFlags};

    fn lookup_error(error: impl Into<io::Error>) -> Failure {
        let error = error.into();
        if error.kind() == io::ErrorKind::NotFound {
            Failure::Missing
        } else {
            Failure::Other(error)
        }
    }

    fn limit(value: &OsString) -> Result<u64, Failure> {
        let text = value.to_str().unwrap_or("").trim();
        let digits = text.strip_prefix('+').unwrap_or(text);
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "expected nonnegative byte limit",
            )
            .into());
        }
        Ok(digits.parse().unwrap_or(u64::MAX))
    }

    fn copy_read(
        mut file: impl Read,
        out: &mut impl Write,
        max: Option<u64>,
    ) -> Result<(), Failure> {
        if let Some(max) = max {
            let copied = io::copy(&mut file.by_ref().take(max), out)?;
            if copied == max && io::copy(&mut file.take(1), &mut io::sink())? != 0 {
                return Err(Failure::TooLarge);
            }
        } else {
            io::copy(&mut file, out)?;
        }
        Ok(())
    }

    pub(super) fn run(
        root: &OsStr,
        parent: &OsStr,
        name: &OsStr,
        max: Option<&OsString>,
        out: &mut impl Write,
    ) -> Result<(), Failure> {
        if !is_child_basename(name.as_bytes()) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid basename").into());
        }
        let root = open_root_directory(root).map_err(io::Error::from)?;
        let directory = directory::walk(root, parent, false).map_err(lookup_error)?;
        let max = max.map(limit).transpose()?;
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let fd = rustix::fs::openat(directory.as_fd(), name, flags, Mode::empty())
            .map_err(lookup_error)?;
        let file = File::from(fd);
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.nlink() > 1 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "read requires a regular file with at most one link",
            )
            .into());
        }
        if max.is_some_and(|max| metadata.len() > max) {
            return Err(Failure::TooLarge);
        }
        copy_read(file, out, max)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn bytes_beyond_the_stream_limit_are_a_failure() {
            let mut out = Vec::new();
            assert!(matches!(
                copy_read(&b"abcd"[..], &mut out, Some(3)),
                Err(Failure::TooLarge)
            ));
            assert_eq!(out, b"abc");
        }

        #[test]
        fn eof_below_the_byte_limit_completes_the_read() {
            struct AtEof(bool);
            impl Read for AtEof {
                fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
                    assert!(!self.0, "read again after EOF");
                    self.0 = true;
                    Ok(0)
                }
            }
            assert!(copy_read(AtEof(false), &mut Vec::new(), Some(3)).is_ok());
        }
    }
}

fn run(args: &[OsString], out: &mut impl Write) -> Result<(), Failure> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    const OPERATIONS: &str = r#"["read","readdir","mkdirp","write","create"]"#;
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    const OPERATIONS: &str = "[]";

    match args {
        [command] if command == "capabilities" => {
            writeln!(out, r#"{{"protocolVersion":1,"operations":{OPERATIONS}}}"#)?;
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        [command, root, parent, name, tail @ ..] if command == "read" && tail.len() <= 1 => {
            read::run(root, parent, name, tail.first(), out)?;
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        [command, root, path] if command == "readdir" || command == "mkdirp" => {
            let root = fs_safe_posix::open_root_directory(root).map_err(io::Error::from)?;
            let mkdir = command == "mkdirp";
            let dir = directory::walk(root, path, mkdir)?;
            if mkdir {
                rustix::fs::fsync(dir).map_err(io::Error::from)?;
            } else {
                directory::list(dir, out)?;
            }
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        [command, root, parent, name, mkdir] if command == "write" => {
            write::run(root, parent, name, mkdir == "1")?;
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        [command, root, parent, name, mkdir] if command == "create" => {
            // Let a file-size limit reach the create error and cleanup path as EFBIG.
            // SAFETY: SIG_IGN is a valid disposition in this single-operation process.
            if unsafe { libc::signal(libc::SIGXFSZ, libc::SIG_IGN) } == libc::SIG_ERR {
                return Err(io::Error::last_os_error().into());
            }
            create::run(root, parent, name, mkdir == "1")?;
        }
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "unsupported operation or invalid arguments; use capabilities",
            )
            .into());
        }
    }
    out.flush()?;
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    match run(&args, &mut io::stdout().lock()) {
        Ok(()) => ExitCode::SUCCESS,
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        Err(Failure::Exists) => ExitCode::from(17),
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        Err(Failure::Missing) => ExitCode::from(2),
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        Err(Failure::TooLarge) => {
            eprintln!("file exceeds bounded read limit");
            ExitCode::from(27)
        }
        Err(Failure::Other(error)) => {
            eprintln!("fs-safe-guest: {error}");
            ExitCode::FAILURE
        }
    }
}
