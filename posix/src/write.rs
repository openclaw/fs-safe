use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsFd, BorrowedFd, IntoRawFd};
use std::os::unix::ffi::OsStrExt;

use fs_safe_posix::{
    create_staged_file, is_child_basename, open_root_directory, same_regular_file,
};
use rustix::fs::{self, AtFlags, FileType, Mode, OFlags};
use rustix::io::Errno;

fn create_stage(parent: BorrowedFd<'_>, target: &OsStr) -> io::Result<(String, File)> {
    for _ in 0..128 {
        let suffix = getrandom::u64().map_err(io::Error::other)? & 0xffff_ffff_ffff;
        let name = format!(".openclaw-write-{suffix:012x}");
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
    match fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(current) => Ok(same_regular_file(&held, &current)),
        Err(Errno::NOENT) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn close(file: File) -> io::Result<()> {
    // SAFETY: into_raw_fd transfers ownership of this descriptor exactly once.
    Ok(unsafe { rustix::io::try_close(file.into_raw_fd()) }?)
}

pub(super) fn run(
    root: &OsStr,
    path: &OsStr,
    name: &OsStr,
    mkdir: bool,
    input: &mut impl Read,
) -> io::Result<()> {
    if !is_child_basename(name.as_bytes()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid basename",
        ));
    }
    let parent = super::directory::walk(open_root_directory(root)?, path, mkdir)?;
    let mode = match fs::statat(&parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) if FileType::from_raw_mode(stat.st_mode).is_file() => {
            Some(Mode::from_raw_mode(stat.st_mode))
        }
        Ok(_) | Err(Errno::NOENT) => None,
        Err(error) => return Err(error.into()),
    };
    let (stage, pin) = create_stage(parent.as_fd(), name)?;
    let published = (|| -> io::Result<()> {
        let mut file = pin.try_clone()?;
        io::copy(input, &mut file)?;
        if let Some(mode) = mode {
            fs::fchmod(&file, mode)?;
        }
        // The guest uses POSIX fsync. File::sync_all requests F_FULLFSYNC on macOS.
        fs::fsync(&file)?;
        close(file)?;
        if !matches_file(parent.as_fd(), stage.as_ref(), &pin)? {
            return Err(io::Error::other("staged file changed before publication"));
        }
        fs::renameat(&parent, stage.as_str(), &parent, name)?;
        Ok(())
    })();
    if let Err(error) = published {
        if matches_file(parent.as_fd(), stage.as_ref(), &pin)? {
            match fs::unlinkat(&parent, stage.as_str(), AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => {}
                Err(error) => return Err(error.into()),
            }
        }
        return Err(error);
    }
    let published_identity = matches_file(parent.as_fd(), name, &pin);
    let closed = close(pin);
    let synced = fs::fsync(parent);
    if !published_identity? {
        return Err(io::Error::other(
            "published file differs from the staged file",
        ));
    }
    closed?;
    Ok(synced?)
}
