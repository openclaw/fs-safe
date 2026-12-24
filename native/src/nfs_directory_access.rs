use std::ffi::CStr;
use std::os::fd::BorrowedFd;

use napi::{Env, Result};
use napi_derive::napi;
use rustix::fs::{AtFlags, FileType, Mode, OFlags, StatxFlags, XattrFlags};
use rustix::io::Errno;

use crate::directory_access::{validate_acl_ids, verify_owner_ids};
use crate::unix::{borrowed, nonnegative_fd, os_error};
use crate::{NativeResult, into_napi, native_error};

const NFS_MAGIC: u64 = 0x6969;
const MOUNT_ID_UNIQUE: u32 = 0x4000;
const ACL_NAMES: [&CStr; 6] = [
    c"system.posix_acl_access", c"system.posix_acl_default",
    c"system.nfs4_acl", c"system.nfs4_dacl", c"system.nfs4_sacl", c"security.selinux",
];

fn mount_identity(fd: BorrowedFd<'_>) -> NativeResult<Option<String>> {
    let filesystem = rustix::fs::fstatfs(fd).map_err(|e| os_error(e, "inspect NFS filesystem"))?;
    if filesystem.f_type as u64 != NFS_MAGIC { return Ok(None); }
    let mount = rustix::fs::statx(fd, c"", AtFlags::EMPTY_PATH, StatxFlags::from_bits_retain(MOUNT_ID_UNIQUE))
        .map_err(|e| os_error(e, "inspect unique NFS mount identity"))?;
    if mount.stx_mask & MOUNT_ID_UNIQUE == 0 || mount.stx_mnt_id == 0 {
        return Err(native_error("ENOTSUP", "NFS requires a unique kernel mount identity"));
    }
    let boot = rustix::fs::open("/proc/sys/kernel/random/boot_id", OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty())
        .map_err(|e| os_error(e, "open kernel boot identity"))?;
    let filesystem = rustix::fs::fstatfs(&boot).map_err(|e| os_error(e, "verify kernel boot identity"))?;
    if filesystem.f_type != rustix::fs::PROC_SUPER_MAGIC {
        return Err(native_error("ENOTSUP", "NFS mount identity requires trustworthy procfs"));
    }
    let mut value = [0u8; 64];
    let count = rustix::io::read(&boot, &mut value).map_err(|e| os_error(e, "read kernel boot identity"))?;
    let boot = std::str::from_utf8(&value[..count]).ok().map(str::trim)
        .filter(|text| text.len() == 36 && text.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() }
        }))
        .ok_or_else(|| native_error("ENOTSUP", "kernel boot identity is unverified"))?;
    Ok(Some(format!("{boot}:{}", mount.stx_mnt_id)))
}

pub(super) fn require_mount(fd: i32, expected: &str) -> NativeResult<()> {
    nonnegative_fd(fd, "NFS mount")?;
    if mount_identity(borrowed(fd))?.as_deref() != Some(expected) {
        return Err(native_error("permission-unverified", "NFS mount identity changed"));
    }
    Ok(())
}

#[napi(js_name = "nfsMountIdentity")]
pub fn nfs_mount_identity(env: Env, fd: i32) -> Result<Option<String>> {
    into_napi(env, nonnegative_fd(fd, "NFS mount").and_then(|_| mount_identity(borrowed(fd))))
}

#[derive(Debug, PartialEq, Eq)]
enum Attribute {
    Unsupported,
    Absent,
    Value(Vec<u8>),
}

fn attribute(fd: BorrowedFd<'_>, name: &CStr, posix: bool) -> NativeResult<Attribute> {
    let mut value = vec![0; 256];
    let result = match rustix::fs::fgetxattr(fd, name, value.as_mut_slice()) {
        Err(Errno::RANGE) => {
            value.resize(65_536, 0);
            rustix::fs::fgetxattr(fd, name, value.as_mut_slice())
        }
        result => result,
    };
    match result {
        Ok(length) => {
            value.truncate(length);
            if posix { validate_acl_ids(&value)?; }
            Ok(Attribute::Value(value))
        }
        Err(Errno::NODATA) => Ok(Attribute::Absent),
        Err(Errno::NOTSUP) => Ok(Attribute::Unsupported),
        Err(error) => Err(os_error(error, "read NFS directory ACL")),
    }
}

fn verify_security_attributes(fd: BorrowedFd<'_>) -> NativeResult<()> {
    let mut names = vec![0; 256];
    let result = match rustix::fs::flistxattr(fd, names.as_mut_slice()) {
        Err(Errno::RANGE) => {
            names.resize(65_536, 0);
            rustix::fs::flistxattr(fd, names.as_mut_slice())
        }
        result => result,
    };
    let length = match result {
        Ok(length) => length,
        Err(Errno::NOTSUP) => return Ok(()),
        Err(error) => return Err(os_error(error, "list NFS directory access attributes")),
    };
    if names[..length].split(|value| *value == 0).any(|name| {
        name.starts_with(b"security.") && name != b"security.selinux"
    }) {
        return Err(native_error("permission-unverified", "NFS directory has an unsupported security attribute"));
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct Access {
    uid: u32,
    gid: u32,
    mode: u32,
    acl: Vec<Attribute>,
}

fn snapshot(fd: i32, mount: &str) -> NativeResult<Access> {
    require_mount(fd, mount)?;
    let fd = borrowed(fd);
    let before = rustix::fs::fstat(fd).map_err(|e| os_error(e, "inspect NFS directory access"))?;
    if !FileType::from_raw_mode(before.st_mode).is_dir() {
        return Err(native_error("ENOTDIR", "NFS access source must be a directory"));
    }
    verify_owner_ids(before.st_uid, before.st_gid)?;
    verify_security_attributes(fd)?;
    let acl = ACL_NAMES.iter().enumerate().map(|(i, name)| attribute(fd, name, i < 2))
        .collect::<NativeResult<Vec<_>>>()?;
    let after = rustix::fs::fstat(fd).map_err(|e| os_error(e, "recheck NFS directory access"))?;
    if before.st_uid != after.st_uid || before.st_gid != after.st_gid ||
        before.st_mode != after.st_mode || before.st_ctime != after.st_ctime ||
        before.st_ctime_nsec != after.st_ctime_nsec {
        return Err(native_error("path-mismatch", "NFS directory access changed during inspection"));
    }
    Ok(Access { uid: after.st_uid, gid: after.st_gid, mode: after.st_mode & 0o7777, acl })
}

fn install(fd: BorrowedFd<'_>, name: &CStr, source: &Attribute, target: &Attribute) -> NativeResult<()> {
    if source == target { return Ok(()); }
    let result = match (source, target) {
        (Attribute::Unsupported, _) | (_, Attribute::Unsupported) =>
            return Err(native_error("permission-unverified", "NFS ACL support differs between directories")),
        (Attribute::Value(value), _) => rustix::fs::fsetxattr(fd, name, value, XattrFlags::empty()),
        (Attribute::Absent, _) => match rustix::fs::fremovexattr(fd, name) {
            Err(Errno::NODATA) => Ok(()),
            result => result,
        },
    };
    result.map_err(|e| os_error(e, "preserve NFS directory ACL"))
}

fn preserve(source: i32, target: i32, mount: &str, match_existing: bool, posix_acl_mode: bool) -> NativeResult<bool> {
    let access = snapshot(source, mount)?;
    let current = snapshot(target, mount)?;
    if match_existing || access == current { return Ok(access == current); }
    let target_fd = borrowed(target);
    rustix::fs::fchmod(target_fd, Mode::empty())
        .map_err(|e| os_error(e, "restrict NFS directory while preserving access"))?;
    let inherited = attribute(target_fd, ACL_NAMES[0], true)?;
    if matches!(inherited, Attribute::Value(_)) {
        install(target_fd, ACL_NAMES[0], &Attribute::Absent, &inherited)?;
    }
    if (access.uid != current.uid || access.gid != current.gid) &&
        unsafe { libc::fchown(target, access.uid, access.gid) } != 0 {
        let error = std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
        return Err(os_error(Errno::from_raw_os_error(error), "preserve NFS directory owner"));
    }
    if access.mode & 0o7000 != 0 {
        rustix::fs::fchmod(target_fd, Mode::from_bits_retain(access.mode & 0o7000))
            .map_err(|e| os_error(e, "preserve NFS directory special mode"))?;
    }
    for i in [5, 4, 1, 2, 3, 0] {
        let name = ACL_NAMES[i];
        let current = attribute(target_fd, name, i < 2)?;
        install(target_fd, name, &access.acl[i], &current)?;
    }
    let installed = rustix::fs::fstat(target_fd).map_err(|e| os_error(e, "inspect installed NFS mode"))?;
    if installed.st_mode & 0o7777 != access.mode {
        if access.acl[2..=3].iter().any(|acl| matches!(acl, Attribute::Value(_))) {
            let installed_mode = installed.st_mode & 0o7777;
            if !posix_acl_mode || (installed_mode ^ access.mode) & !0o070 != 0 ||
                installed_mode & !access.mode != 0 || snapshot(target, mount)?.acl != access.acl {
                return Err(native_error("permission-unverified", "NFSv4 ACL did not establish the source mode"));
            }
        }
        rustix::fs::fchmod(target_fd, Mode::from_bits_retain(access.mode))
            .map_err(|e| os_error(e, "preserve NFS directory mode"))?;
    }
    if snapshot(source, mount)? != access || snapshot(target, mount)? != access {
        return Err(native_error("permission-unverified", "NFS directory access did not remain equivalent"));
    }
    Ok(true)
}

#[napi(js_name = "preserveNfsDirectoryAccess")]
pub fn preserve_nfs_directory_access(env: Env, source: i32, target: i32, mount: String, match_existing: bool, posix_acl_mode: bool) -> Result<bool> {
    into_napi(env, preserve(source, target, &mount, match_existing, posix_acl_mode))
}
