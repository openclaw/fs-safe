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
        Ok(length) => {
            value.truncate(length);
            validate_acl_ids(&value)?;
            Ok(Some(value))
        }
        Err(rustix::io::Errno::NODATA) => Ok(None),
        Err(error) => Err(os_error(error, "read directory ACL")),
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn validate_acl_ids(value: &[u8]) -> NativeResult<()> {
    if value.len() < 4 || value[..4] != 2u32.to_le_bytes() || !(value.len() - 4).is_multiple_of(8) {
        return Err(native_error("ENOTSUP", "directory ACL format is unverified"));
    }
    for entry in value[4..].as_chunks::<8>().0 {
        let tag = u16::from_le_bytes([entry[0], entry[1]]);
        let id = u32::from_le_bytes([entry[4], entry[5], entry[6], entry[7]]);
        if matches!(tag, 0x02 | 0x08) && id == u32::MAX {
            return Err(native_error("permission-unverified", "directory ACL contains an unmapped principal"));
        }
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn overflow_id(path: &str) -> NativeResult<u32> {
    use rustix::fs::{Mode, OFlags};
    let fd = rustix::fs::open(path, OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty())
        .map_err(|e| os_error(e, "open kernel overflow identity"))?;
    let filesystem = rustix::fs::fstatfs(&fd).map_err(|e| os_error(e, "verify kernel overflow identity"))?;
    if filesystem.f_type != rustix::fs::PROC_SUPER_MAGIC {
        return Err(native_error("ENOTSUP", "directory ownership requires trusted procfs identity values"));
    }
    let mut value = [0u8; 32];
    let length = rustix::io::read(&fd, &mut value).map_err(|e| os_error(e, "read kernel overflow identity"))?;
    std::str::from_utf8(&value[..length]).ok().and_then(|text| text.trim().parse::<u32>().ok())
        .filter(|id| *id != u32::MAX)
        .ok_or_else(|| native_error("ENOTSUP", "kernel overflow identity is unverified"))
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn verify_owner_ids(uid: u32, gid: u32) -> NativeResult<()> {
    if uid == u32::MAX || gid == u32::MAX || uid == overflow_id("/proc/sys/kernel/overflowuid")? ||
        gid == overflow_id("/proc/sys/kernel/overflowgid")? {
        return Err(native_error("permission-unverified", "directory ownership may contain an unmapped principal"));
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn supports_posix_acl_model(filesystem: u64) -> bool {
    matches!(filesystem, 0xef53 | 0x58465342 | 0x9123683e | 0x01021994)
}

#[cfg(target_os = "macos")]
fn supports_darwin_ownership(name: &[u8], flags: u32, euid: u32) -> bool {
    euid == 0 && matches!(name, b"apfs" | b"hfs") && flags & libc::MNT_LOCAL as u32 != 0 &&
        flags & libc::MNT_IGNORE_OWNERSHIP as u32 == 0
}

#[cfg(target_os = "macos")]
fn supports_darwin_observed(name: &[u8], flags: u32) -> bool {
    name == b"apfs" && flags & libc::MNT_LOCAL as u32 != 0 &&
        flags & libc::MNT_IGNORE_OWNERSHIP as u32 == 0
}

#[allow(clippy::unnecessary_cast)]
fn snapshot(fd: BorrowedFd<'_>, _observed: bool) -> NativeResult<Access> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        let filesystem = rustix::fs::fstatfs(fd).map_err(|e| os_error(e, "inspect directory ACL filesystem"))?;
        if !supports_posix_acl_model(filesystem.f_type as u64) {
            return Err(native_error("ENOTSUP", "directory access preservation requires ext, XFS, Btrfs or tmpfs"));
        }
    }
    let before = stat(fd)?;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    verify_owner_ids(before.st_uid, before.st_gid)?;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let acl = Acl {
        access: read_acl(fd, c"system.posix_acl_access")?,
        default: read_acl(fd, c"system.posix_acl_default")?,
    };
    #[cfg(target_os = "macos")]
    let acl = {
        let filesystem = rustix::fs::fstatfs(fd).map_err(|e| os_error(e, "inspect directory ownership filesystem"))?;
        let name: Vec<u8> = filesystem.f_fstypename.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
        let supported = if _observed {
            supports_darwin_observed(&name, filesystem.f_flags)
        } else {
            supports_darwin_ownership(&name, filesystem.f_flags, unsafe { libc::geteuid() })
        };
        if !supported {
            return Err(native_error("ENOTSUP", "directory access preservation requires root and local APFS or HFS with ownership enabled"));
        }
        if _observed {
            let owner = (before.st_mode >> 6) & 7;
            let group = (before.st_mode >> 3) & 7;
            let other = before.st_mode & 7;
            if matches!(before.st_uid, 99 | u32::MAX) || matches!(before.st_gid, 99 | u32::MAX) ||
                owner & group != group || group & other != other {
                return Err(native_error("permission-unverified", "caller-observed directory access requires known IDs and conventional permissions"));
            }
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

fn set_owner(target: i32, access: &Access) -> NativeResult<()> {
    if unsafe { libc::fchown(target, access.uid, access.gid) } != 0 {
        let error = std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
        return Err(os_error(rustix::io::Errno::from_raw_os_error(error), "preserve directory ownership"));
    }
    Ok(())
}

fn copy(source: i32, target: i32, observed: bool) -> NativeResult<()> {
    nonnegative_fd(source, "directory access source")?;
    nonnegative_fd(target, "directory access target")?;
    let access = snapshot(borrowed(source), observed)?;
    let target_access = snapshot(borrowed(target), observed)?;
    rustix::fs::fchmod(borrowed(target), Mode::empty())
        .map_err(|e| os_error(e, "restrict directory while preserving access"))?;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        install_acl(borrowed(target), c"system.posix_acl_access", &None)?;
        install_acl(borrowed(target), c"system.posix_acl_default", &access.acl.default)?;
    }
    #[cfg(target_os = "macos")]
    crate::darwin_security::clear_private_clone_acl(borrowed(target))?;
    if observed || target_access.uid != access.uid || target_access.gid != access.gid {
        set_owner(target, &access)?;
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    install_acl(borrowed(target), c"system.posix_acl_access", &access.acl.access)?;
    rustix::fs::fchmod(borrowed(target), Mode::from_bits_retain(access.mode as _))
        .map_err(|e| os_error(e, "preserve directory mode"))?;
    if snapshot(borrowed(source), observed)? != access || snapshot(borrowed(target), observed)? != access {
        return Err(native_error("permission-unverified", "directory access did not remain equivalent"));
    }
    Ok(())
}

#[napi(js_name = "copyDirectoryAccess")]
pub fn copy_directory_access(env: Env, source: i32, target: i32) -> Result<()> {
    into_napi(env, copy(source, target, false))
}

#[napi(js_name = "directoryAccessEquals")]
pub fn directory_access_equals(env: Env, source: i32, target: i32) -> Result<bool> {
    into_napi(env, (|| {
        nonnegative_fd(source, "directory access source")?;
        nonnegative_fd(target, "directory access target")?;
        Ok(snapshot(borrowed(source), false)? == snapshot(borrowed(target), false)?)
    })())
}

#[cfg(target_os = "macos")]
fn require_restorable_observed_access(access: &Access) -> NativeResult<()> {
    let uid = unsafe { libc::geteuid() };
    if uid == 0 {
        return Ok(());
    }
    if access.uid != uid {
        return Err(native_error("EACCES", "caller does not own the observed directory policy"));
    }
    if access.mode & 0o2000 == 0 || access.gid == unsafe { libc::getegid() } {
        return Ok(());
    }
    let count = unsafe { libc::getgroups(0, std::ptr::null_mut()) };
    if count < 0 {
        return Err(native_error("EACCES", "cannot verify directory group membership"));
    }
    let mut groups = vec![0 as libc::gid_t; count as usize];
    let length = unsafe { libc::getgroups(count, groups.as_mut_ptr()) };
    if length < 0 || length as usize > groups.len() || !groups[..length as usize].contains(&access.gid) {
        return Err(native_error("EACCES", "caller cannot retain the directory setgid policy"));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn preserve_observed(source: i32, target: i32, match_existing: bool) -> NativeResult<bool> {
    nonnegative_fd(source, "directory access source")?;
    nonnegative_fd(target, "directory access target")?;
    let access = snapshot(borrowed(source), true)?;
    let target_access = snapshot(borrowed(target), true)?;
    if match_existing && access != target_access {
        return Ok(false);
    }
    let source_identity = stat(borrowed(source))?;
    let target_identity = stat(borrowed(target))?;
    if source_identity.st_dev == target_identity.st_dev && source_identity.st_ino == target_identity.st_ino {
        return Ok(true);
    }
    require_restorable_observed_access(&access)?;
    if !match_existing {
        copy(source, target, true)?;
    } else {
        set_owner(target, &access)?;
        rustix::fs::fchmod(borrowed(target), Mode::from_bits_retain(access.mode as _))
            .map_err(|e| os_error(e, "restore directory mode after ownership normalization"))?;
        if snapshot(borrowed(source), true)? != access || snapshot(borrowed(target), true)? != access {
            return Err(native_error("permission-unverified", "observed directory access did not remain equivalent"));
        }
    }
    Ok(true)
}

#[cfg(not(target_os = "macos"))]
fn preserve_observed(_source: i32, _target: i32, _match_existing: bool) -> NativeResult<bool> {
    Err(native_error("ENOTSUP", "caller-observed directory access requires local APFS with ownership enabled"))
}

#[napi(js_name = "preserveObservedDirectoryAccess")]
pub fn preserve_observed_directory_access(env: Env, source: i32, target: i32, match_existing: bool) -> Result<bool> {
    into_napi(env, preserve_observed(source, target, match_existing))
}

#[cfg(all(test, any(target_os = "linux", target_os = "android")))]
mod tests {
    use super::{supports_posix_acl_model, validate_acl_ids};

    #[test]
    fn rejects_filesystems_with_different_or_unknown_acl_models() {
        for magic in [0x6969, 0x2fc12fc1, 0xff534d42, 0x794c7630, 0x65735546] {
            assert!(!supports_posix_acl_model(magic));
        }
        assert!(supports_posix_acl_model(0xef53));
    }

    #[test]
    fn rejects_unmapped_named_acl_principals() {
        for tag in [0x02u16, 0x08] {
            let mut acl = 2u32.to_le_bytes().to_vec();
            acl.extend(tag.to_le_bytes());
            acl.extend(7u16.to_le_bytes());
            acl.extend(u32::MAX.to_le_bytes());
            assert!(validate_acl_ids(&acl).is_err());
            acl[8..12].copy_from_slice(&12345u32.to_le_bytes());
            assert!(validate_acl_ids(&acl).is_ok());
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod darwin_tests {
    use super::{supports_darwin_observed, supports_darwin_ownership};

    #[test]
    fn rejects_disabled_or_unverified_volume_ownership() {
        let local = libc::MNT_LOCAL as u32;
        assert!(supports_darwin_ownership(b"apfs", local, 0));
        assert!(supports_darwin_ownership(b"hfs", local, 0));
        assert!(!supports_darwin_ownership(b"apfs", local, 501));
        assert!(!supports_darwin_ownership(b"hfs", local, 501));
        assert!(!supports_darwin_ownership(b"apfs", local | libc::MNT_IGNORE_OWNERSHIP as u32, 0));
        assert!(!supports_darwin_ownership(b"nfs", local, 0));
        assert!(!supports_darwin_ownership(b"apfs", 0, 0));
        assert!(supports_darwin_observed(b"apfs", local));
        assert!(!supports_darwin_observed(b"hfs", local));
        assert!(!supports_darwin_observed(b"apfs", local | libc::MNT_IGNORE_OWNERSHIP as u32));
        assert!(!supports_darwin_observed(b"apfs", 0));
    }
}
