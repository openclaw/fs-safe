use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::null_mut;

use napi::{Env, Result};
use napi_derive::napi;
use windows_sys::Win32::Foundation::{
    ERROR_INVALID_OWNER, ERROR_INVALID_PRIMARY_GROUP, ERROR_PRIVILEGE_NOT_HELD, GetLastError, HANDLE, LocalFree,
};
use windows_sys::Wdk::Storage::FileSystem::{FILE_DIRECTORY_FILE, FILE_OPEN, NtSetSecurityObject};
use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::{
    ACE_HEADER, ACL, ATTRIBUTE_SECURITY_INFORMATION, DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION,
    GetAce, GetLengthSid, GetSecurityDescriptorControl, GetSecurityDescriptorSacl, IsValidAcl,
    SetSecurityDescriptorControl,
    IsValidSid, LABEL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
    PSID, SCOPE_SECURITY_INFORMATION, SE_DACL_AUTO_INHERITED, SE_DACL_AUTO_INHERIT_REQ,
    SE_DACL_PRESENT, SE_DACL_PROTECTED, SE_SACL_AUTO_INHERITED, SE_SACL_AUTO_INHERIT_REQ, SE_SACL_PROTECTED,
};
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    GetVolumeInformationByHandleW, READ_CONTROL, WRITE_DAC, WRITE_OWNER,
};
use windows_sys::Win32::System::SystemServices::{
    ACCESS_FILTER_SECURITY_INFORMATION, FILE_PERSISTENT_ACLS, PROCESS_TRUST_LABEL_SECURITY_INFORMATION,
};

use crate::windows::{ReparsePolicy, handle_attributes, handle_file_identity,
    mark_handle_for_deletion, nt_error, nt_open_relative_with_policy, root_handle, set_rename_information,
    transfer_owned_handle_to_runtime, win_error};
use crate::windows_security::is_local_directory_handle;
use crate::{NativeResult, into_napi, native_error};

const ACCESS_CONTROL: u16 = SE_DACL_PRESENT | SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED |
    SE_DACL_AUTO_INHERIT_REQ | SE_SACL_PROTECTED | SE_SACL_AUTO_INHERIT_REQ | SE_SACL_AUTO_INHERITED;

struct Descriptor(*mut c_void);

impl Drop for Descriptor {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Acl {
    revision: u8,
    aces: Vec<Vec<u8>>,
}

#[derive(Debug, PartialEq, Eq)]
struct Access {
    owner: Vec<u8>,
    group: Vec<u8>,
    dacl: Acl,
    access_sacl: Option<Acl>,
    control: u16,
}

struct Inspected {
    descriptor: Descriptor,
    access: Access,
}

fn sid_bytes(sid: PSID) -> NativeResult<Vec<u8>> {
    if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
        return Err(native_error("permission-unverified", "directory owner or group SID is invalid"));
    }
    let count = unsafe { GetLengthSid(sid) } as usize;
    Ok(unsafe { std::slice::from_raw_parts(sid.cast::<u8>(), count) }.to_vec())
}

fn acl_bytes(acl: *mut ACL) -> NativeResult<Acl> {
    if acl.is_null() || unsafe { IsValidAcl(acl) } == 0 {
        return Err(native_error("permission-unverified", "directory access control list is absent or invalid"));
    }
    let header = unsafe { &*acl };
    let mut aces = Vec::with_capacity(usize::from(header.AceCount));
    for index in 0..u32::from(header.AceCount) {
        let mut raw = null_mut();
        if unsafe { GetAce(acl, index, &mut raw) } == 0 || raw.is_null() {
            return Err(win_error(unsafe { GetLastError() }, "read directory access control entry"));
        }
        let size = usize::from(unsafe { (*raw.cast::<ACE_HEADER>()).AceSize });
        if size < size_of::<ACE_HEADER>() {
            return Err(native_error("permission-unverified", "invalid directory access control entry"));
        }
        aces.push(unsafe { std::slice::from_raw_parts(raw.cast::<u8>(), size) }.to_vec());
    }
    Ok(Acl { revision: header.AclRevision, aces })
}

fn directory_handle(fd: i32) -> NativeResult<HANDLE> {
    let handle = root_handle(fd)?;
    let attributes = handle_attributes(handle)?;
    if attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != FILE_ATTRIBUTE_DIRECTORY {
        return Err(native_error("ENOTDIR", "directory access requires a plain directory"));
    }
    if !is_local_directory_handle(handle)? {
        return Err(native_error("ENOTSUP", "directory access requires local NTFS"));
    }
    let mut flags = 0;
    let mut name = [0u16; 32];
    if unsafe { GetVolumeInformationByHandleW(handle, null_mut(), 0, null_mut(), null_mut(),
        &mut flags, name.as_mut_ptr(), name.len() as u32) } == 0 {
        return Err(win_error(unsafe { GetLastError() }, "inspect directory access filesystem"));
    }
    let name = &name[..name.iter().position(|value| *value == 0).unwrap_or(name.len())];
    if !name.iter().copied().eq("NTFS".encode_utf16()) || flags & FILE_PERSISTENT_ACLS == 0 {
        return Err(native_error("ENOTSUP", "directory access requires local NTFS with persistent ACLs"));
    }
    Ok(handle)
}

fn snapshot(handle: HANDLE) -> NativeResult<Inspected> {
    let mut owner = null_mut();
    let mut group = null_mut();
    let mut dacl = null_mut();
    let mut descriptor = null_mut();
    let information = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION |
        LABEL_SECURITY_INFORMATION | ATTRIBUTE_SECURITY_INFORMATION | SCOPE_SECURITY_INFORMATION |
        PROCESS_TRUST_LABEL_SECURITY_INFORMATION as u32 | ACCESS_FILTER_SECURITY_INFORMATION as u32;
    let status = unsafe { GetSecurityInfo(handle, SE_FILE_OBJECT, information, &mut owner,
        &mut group, &mut dacl, null_mut(), &mut descriptor) };
    if status != 0 {
        return Err(win_error(status, "read directory access policy"));
    }
    if descriptor.is_null() {
        return Err(native_error("permission-unverified", "directory access descriptor is absent"));
    }
    let descriptor = Descriptor(descriptor);
    let mut control = 0u16;
    let mut revision = 0u32;
    if unsafe { GetSecurityDescriptorControl(descriptor.0, &mut control, &mut revision) } == 0 {
        return Err(win_error(unsafe { GetLastError() }, "read directory access control"));
    }
    let mut present = 0;
    let mut sacl = null_mut();
    let mut defaulted = 0;
    if unsafe { GetSecurityDescriptorSacl(descriptor.0, &mut present, &mut sacl, &mut defaulted) } == 0 {
        return Err(win_error(unsafe { GetLastError() }, "read directory access SACL"));
    }
    let access_sacl = if present == 0 || sacl.is_null() { None } else {
        let value = acl_bytes(sacl)?;
        (!value.aces.is_empty()).then_some(value)
    };
    let access = Access { owner: sid_bytes(owner)?, group: sid_bytes(group)?, dacl: acl_bytes(dacl)?,
        access_sacl, control: control & ACCESS_CONTROL };
    Ok(Inspected { descriptor, access })
}

fn preserve(source_fd: i32, target_fd: i32, match_existing: bool) -> NativeResult<bool> {
    let source = directory_handle(source_fd)?;
    let target = directory_handle(target_fd)?;
    let expected = snapshot(source)?;
    let current = snapshot(target)?;
    if match_existing || current.access == expected.access {
        return Ok(current.access == expected.access);
    }
    if expected.access.access_sacl != current.access.access_sacl ||
        (expected.access.control ^ current.access.control) & (SE_SACL_PROTECTED | SE_SACL_AUTO_INHERIT_REQ | SE_SACL_AUTO_INHERITED) != 0 {
        return Err(native_error("permission-unverified", "directory access SACL differs from its destination"));
    }
    let owner = expected.access.owner != current.access.owner;
    let group = expected.access.group != current.access.group;
    let mut information = DACL_SECURITY_INFORMATION;
    if owner { information |= OWNER_SECURITY_INFORMATION; }
    if group { information |= GROUP_SECURITY_INFORMATION; }
    if expected.access.control & SE_DACL_AUTO_INHERITED != 0 &&
        unsafe { SetSecurityDescriptorControl(expected.descriptor.0, SE_DACL_AUTO_INHERIT_REQ, SE_DACL_AUTO_INHERIT_REQ) } == 0 {
        return Err(win_error(unsafe { GetLastError() }, "retain automatic DACL inheritance"));
    }
    let status = unsafe { NtSetSecurityObject(target, information, expected.descriptor.0) };
    if status < 0 {
        let mut error = nt_error(status, "preserve directory access policy");
        if matches!(error.errno, Some(ERROR_INVALID_OWNER | ERROR_INVALID_PRIMARY_GROUP | ERROR_PRIVILEGE_NOT_HELD)) {
            error.status = "EPERM".into();
        }
        return Err(error);
    }
    if snapshot(source)?.access != expected.access {
        return Err(native_error("permission-unverified", "source directory access changed during preservation"));
    }
    let observed = snapshot(target)?.access;
    if observed != expected.access {
        return Err(native_error("permission-unverified", format!(
            "directory access did not remain equivalent (owner: {}, group: {}, DACL: {}, access SACL: {}, control: {:#06x}/{:#06x})",
            observed.owner == expected.access.owner, observed.group == expected.access.group,
            observed.dacl == expected.access.dacl, observed.access_sacl == expected.access.access_sacl,
            observed.control, expected.access.control)));
    }
    Ok(true)
}

#[napi(js_name = "openDirectoryAccessStage")]
pub fn open_directory_access_stage(env: Env, fd: i32, parent: i32, name: String, identity: String) -> Result<i32> {
    into_napi(env, (|| {
        crate::validate_child_basename(&name)?;
        let original = directory_handle(fd)?;
        let stage = nt_open_relative_with_policy(root_handle(parent)?, &name,
            DELETE | READ_CONTROL | WRITE_DAC | WRITE_OWNER, FILE_OPEN, FILE_DIRECTORY_FILE, ReparsePolicy::Reject)?;
        let admitted = handle_file_identity(stage.0)?;
        if admitted.to_string() != identity || handle_file_identity(original)? != admitted {
            return Err(native_error("path-mismatch", "directory access stage changed before admission"));
        }
        transfer_owned_handle_to_runtime(&mut Some(stage))
    })())
}

#[napi(js_name = "settleDirectoryAccessStage")]
pub fn settle_directory_access_stage(env: Env, fd: i32, parent: i32, stage: String, target_parent: Option<i32>, target: Option<String>) -> Result<()> {
    into_napi(env, (|| {
        crate::validate_child_basename(&stage)?;
        let retained = root_handle(fd)?;
        let parent = root_handle(parent)?;
        let current = nt_open_relative_with_policy(parent, &stage, FILE_READ_ATTRIBUTES,
            FILE_OPEN, FILE_DIRECTORY_FILE, ReparsePolicy::Reject)?;
        if handle_file_identity(retained)? != handle_file_identity(current.0)? ||
            handle_attributes(current.0)? & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != FILE_ATTRIBUTE_DIRECTORY {
            return Err(native_error("path-mismatch", "directory access stage changed before settlement"));
        }
        match (target_parent, target) {
            (Some(target_parent), Some(target)) => {
                crate::validate_child_basename(&target)?;
                set_rename_information(retained, root_handle(target_parent)?, &target, false, "publish directory access stage")
            }
            (None, None) => mark_handle_for_deletion(retained),
            _ => Err(native_error("EINVAL", "directory access publication requires a target parent and basename")),
        }
    })())
}

#[napi(js_name = "copyDirectoryAccess")]
pub fn copy_directory_access(env: Env, source: i32, target: i32) -> Result<()> {
    into_napi(env, preserve(source, target, false).map(|_| ()))
}

#[napi(js_name = "directoryAccessEquals")]
pub fn directory_access_equals(env: Env, source: i32, target: i32) -> Result<bool> {
    into_napi(env, preserve(source, target, true))
}
