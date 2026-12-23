use std::os::fd::BorrowedFd;

use napi::{Env, Result};
use napi_derive::napi;
use rustix::fs::{FileType, Mode, Stat};

use crate::unix::{borrowed, nonnegative_fd, os_error};
use crate::{NativeResult, into_napi, native_error};

#[cfg(any(target_os = "linux", target_os = "android"))]
#[derive(Debug, PartialEq, Eq)]
struct Acl {
    access: Option<Vec<u8>>,
    default: Option<Vec<u8>>,
}

#[cfg(target_os = "macos")]
#[derive(Debug, PartialEq, Eq)]
struct Acl;

#[derive(Debug, PartialEq, Eq)]
struct Access {
    uid: u32,
    gid: u32,
    mode: u32,
    acl: Acl,
}

fn stat(fd: BorrowedFd<'_>) -> NativeResult<Stat> {
    let stat = rustix::fs::fstat(fd).map_err(|e| os_error(e, "inspect directory access"))?;
    if !FileType::from_raw_mode(stat.st_mode).is_dir() {
        return Err(native_error("ENOTDIR", "access source must be a directory"));
    }
    Ok(stat)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn read_acl(fd: BorrowedFd<'_>, name: &std::ffi::CStr) -> NativeResult<Option<Vec<u8>>> {
    let mut value = vec![0; 256];
    let result = match rustix::fs::fgetxattr(fd, name, value.as_mut_slice()) {
        Err(rustix::io::Errno::RANGE) => {
            value.resize(65_536, 0);
            rustix::fs::fgetxattr(fd, name, value.as_mut_slice())
        }
        result => result,
    };
    match result {
        Ok(length) => { value.truncate(length); Ok(Some(value)) }
        Err(rustix::io::Errno::NODATA) => Ok(None),
        Err(error) => Err(os_error(error, "read directory ACL")),
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn supports_posix_acl_model(filesystem: u64) -> bool {
    matches!(filesystem, 0xef53 | 0x58465342 | 0x9123683e | 0x01021994)
}

#[cfg(target_os = "macos")]
fn supports_darwin_ownership(name: &[u8], flags: u32) -> bool {
    matches!(name, b"apfs" | b"hfs") && flags & libc::MNT_LOCAL as u32 != 0 &&
        flags & libc::MNT_IGNORE_OWNERSHIP as u32 == 0
}

#[allow(clippy::unnecessary_cast)]
fn snapshot(fd: BorrowedFd<'_>) -> NativeResult<Access> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        let filesystem = rustix::fs::fstatfs(fd).map_err(|e| os_error(e, "inspect directory ACL filesystem"))?;
        if !supports_posix_acl_model(filesystem.f_type as u64) {
            return Err(native_error("ENOTSUP", "directory access preservation requires ext, XFS, Btrfs or tmpfs"));
        }
    }
    let before = stat(fd)?;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let acl = Acl {
        access: read_acl(fd, c"system.posix_acl_access")?,
        default: read_acl(fd, c"system.posix_acl_default")?,
    };
    #[cfg(target_os = "macos")]
    let acl = {
        let filesystem = rustix::fs::fstatfs(fd).map_err(|e| os_error(e, "inspect directory ownership filesystem"))?;
        let name: Vec<u8> = filesystem.f_fstypename.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
        if !supports_darwin_ownership(&name, filesystem.f_flags) {
            return Err(native_error("ENOTSUP", "directory access preservation requires local APFS or HFS with ownership enabled"));
        }
        let receipt = crate::darwin_security::inspect_security(fd)?;
        crate::darwin_security::require_receipt_no_acl(&receipt, "directory access preservation")?;
        if !receipt.matches_identity(&before) {
            return Err(native_error("path-mismatch", "directory access identity changed"));
        }
        Acl
    };
    let after = stat(fd)?;
    if before.st_uid != after.st_uid || before.st_gid != after.st_gid ||
        before.st_mode != after.st_mode || before.st_ctime != after.st_ctime ||
        before.st_ctime_nsec != after.st_ctime_nsec {
        return Err(native_error("path-mismatch", "directory access changed during inspection"));
    }
    Ok(Access { uid: after.st_uid, gid: after.st_gid, mode: (after.st_mode & 0o7777) as u32, acl })
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn install_acl(fd: BorrowedFd<'_>, name: &std::ffi::CStr, value: &Option<Vec<u8>>) -> NativeResult<()> {
    let result = match value {
        Some(value) => rustix::fs::fsetxattr(fd, name, value, rustix::fs::XattrFlags::empty()),
        None => match rustix::fs::fremovexattr(fd, name) {
            Err(rustix::io::Errno::NODATA) => Ok(()),
            result => result,
        },
    };
    result.map_err(|e| os_error(e, "preserve directory ACL"))
}

fn copy(source: i32, target: i32) -> NativeResult<()> {
    nonnegative_fd(source, "directory access source")?;
    nonnegative_fd(target, "directory access target")?;
    let access = snapshot(borrowed(source))?;
    let target_access = snapshot(borrowed(target))?;
    if target_access.uid != access.uid || target_access.gid != access.gid {
        // SAFETY: both descriptors remain borrowed for this synchronous call.
        if unsafe { libc::fchown(target, access.uid, access.gid) } != 0 {
            let error = std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
            return Err(os_error(rustix::io::Errno::from_raw_os_error(error), "preserve directory ownership"));
        }
    }
    rustix::fs::fchmod(borrowed(target), Mode::from_bits_retain(access.mode as _))
        .map_err(|e| os_error(e, "preserve directory mode"))?;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        install_acl(borrowed(target), c"system.posix_acl_access", &access.acl.access)?;
        install_acl(borrowed(target), c"system.posix_acl_default", &access.acl.default)?;
    }
    #[cfg(target_os = "macos")]
    crate::darwin_security::clear_private_clone_acl(borrowed(target))?;
    if snapshot(borrowed(source))? != access || snapshot(borrowed(target))? != access {
        return Err(native_error("permission-unverified", "directory access did not remain equivalent"));
    }
    Ok(())
}

#[napi(js_name = "copyDirectoryAccess")]
pub fn copy_directory_access(env: Env, source: i32, target: i32) -> Result<()> {
    into_napi(env, copy(source, target))
}

#[napi(js_name = "directoryAccessEquals")]
pub fn directory_access_equals(env: Env, source: i32, target: i32) -> Result<bool> {
    into_napi(env, (|| {
        nonnegative_fd(source, "directory access source")?;
        nonnegative_fd(target, "directory access target")?;
        Ok(snapshot(borrowed(source))? == snapshot(borrowed(target))?)
    })())
}

#[cfg(all(test, any(target_os = "linux", target_os = "android")))]
mod tests {
    use super::supports_posix_acl_model;

    #[test]
    fn rejects_filesystems_with_different_or_unknown_acl_models() {
        for magic in [0x6969, 0x2fc12fc1, 0xff534d42, 0x794c7630, 0x65735546] {
            assert!(!supports_posix_acl_model(magic));
        }
        assert!(supports_posix_acl_model(0xef53));
    }
}

#[cfg(all(test, target_os = "macos"))]
mod darwin_tests {
    use super::supports_darwin_ownership;

    #[test]
    fn rejects_disabled_or_unverified_volume_ownership() {
        let local = libc::MNT_LOCAL as u32;
        assert!(supports_darwin_ownership(b"apfs", local));
        assert!(supports_darwin_ownership(b"hfs", local));
        assert!(!supports_darwin_ownership(b"apfs", local | libc::MNT_IGNORE_OWNERSHIP as u32));
        assert!(!supports_darwin_ownership(b"nfs", local));
        assert!(!supports_darwin_ownership(b"apfs", 0));
    }
}
