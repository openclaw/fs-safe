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

#[cfg(target_os = "macos")]
pub fn same_mount(parent_fs: &rustix::fs::StatFs, child_fs: &rustix::fs::StatFs) -> bool {
    // SAFETY: macOS fsid_t is exactly two initialized i32 values in statfs.
    unsafe {
        libc::memcmp(
            (&parent_fs.f_fsid as *const libc::fsid_t).cast(),
            (&child_fs.f_fsid as *const libc::fsid_t).cast(),
            std::mem::size_of::<libc::fsid_t>(),
        ) == 0
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn open_same_mount_directory_component(
    parent: BorrowedFd<'_>,
    name: &OsStr,
) -> Result<OwnedFd> {
    if name != "." && !is_child_basename(name.as_bytes()) {
        return Err(Errno::INVAL);
    }
    open_same_mount(parent, name, directory_flags())
}

pub fn read_file_flags() -> OFlags {
    OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn open_same_mount_read_component(parent: BorrowedFd<'_>, name: &OsStr) -> Result<OwnedFd> {
    if !is_child_basename(name.as_bytes()) {
        return Err(Errno::INVAL);
    }
    open_same_mount(parent, name, read_file_flags())
}

#[cfg(target_os = "linux")]
fn open_same_mount(parent: BorrowedFd<'_>, name: &OsStr, flags: OFlags) -> Result<OwnedFd> {
    use rustix::fs::ResolveFlags;
    rustix::fs::openat2(
        parent,
        name,
        flags,
        Mode::empty(),
        ResolveFlags::BENEATH | ResolveFlags::NO_MAGICLINKS | ResolveFlags::NO_XDEV,
    )
}

#[cfg(target_os = "macos")]
fn open_same_mount(parent: BorrowedFd<'_>, name: &OsStr, flags: OFlags) -> Result<OwnedFd> {
    let child = rustix::fs::openat(parent, name, flags, Mode::empty())?;
    if !same_mount(&rustix::fs::fstatfs(parent)?, &rustix::fs::fstatfs(&child)?) {
        return Err(Errno::XDEV);
    }
    Ok(child)
}

pub fn create_staged_file(parent: BorrowedFd<'_>, name: &OsStr, access: OFlags) -> Result<OwnedFd> {
    if !is_child_basename(name.as_bytes()) || !matches!(access, OFlags::RDWR | OFlags::WRONLY) {
        return Err(Errno::INVAL);
    }
    rustix::fs::openat(
        parent,
        name,
        access | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::from(0o600),
    )
}

pub fn same_regular_file(held: &rustix::fs::Stat, named: &rustix::fs::Stat) -> bool {
    rustix::fs::FileType::from_raw_mode(held.st_mode).is_file()
        && rustix::fs::FileType::from_raw_mode(named.st_mode).is_file()
        && held.st_dev == named.st_dev
        && held.st_ino == named.st_ino
}

#[cfg(any(target_os = "linux", target_os = "android"))]
pub fn no_replace_unsupported(error: Errno) -> bool {
    matches!(error, Errno::INVAL | Errno::NOSYS)
        || error == Errno::NOTSUP
        || error == Errno::OPNOTSUPP
}

#[cfg(target_os = "linux")]
pub fn is_9p_filesystem(info: &rustix::fs::StatFs) -> bool {
    info.f_type == 0x0102_1997
}
