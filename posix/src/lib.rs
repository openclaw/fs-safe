#![cfg(unix)]

use std::ffi::OsStr;
use std::os::fd::{BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;

use rustix::fs::{Mode, OFlags};
use rustix::io::{Errno, Result};

pub fn is_child_basename(name: &[u8]) -> bool {
    !name.is_empty() && name != b"." && name != b".." && !name.contains(&b'/') && !name.contains(&0)
}

fn directory_flags() -> OFlags {
    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
}

pub fn open_root_directory(root: &OsStr) -> Result<OwnedFd> {
    rustix::fs::open(root, directory_flags(), Mode::empty())
}

pub fn open_directory_component(parent: BorrowedFd<'_>, name: &OsStr) -> Result<OwnedFd> {
    if name != "." && !is_child_basename(name.as_bytes()) {
        return Err(Errno::INVAL);
    }
    rustix::fs::openat(parent, name, directory_flags(), Mode::empty())
}
