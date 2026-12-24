use rustix::fs::{AtFlags, FileType, Stat};
use crate::{ExactFileIdentity, NativeResult, native_error};
use crate::unix::{borrowed, nonnegative_fd, os_error};

#[cfg(test)]
thread_local! {
    pub(crate) static BEFORE_RENAME: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = Default::default();
    pub(crate) static BEFORE_LINK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = Default::default();
    pub(crate) static BEFORE_UNLINK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = Default::default();
    pub(crate) static AFTER_UNLINK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = Default::default();
}

fn inspect(fd: i32, name: &str) -> NativeResult<Stat> {
    rustix::fs::statat(borrowed(fd), name, AtFlags::SYMLINK_NOFOLLOW)
        .map_err(|error| os_error(error, "inspect no-replace move fallback"))
}

fn verify(stat: &Stat, expected: &ExactFileIdentity, kind: FileType, links: u64) -> NativeResult<()> {
    if stat.st_dev != expected.dev || stat.st_ino != expected.ino ||
        FileType::from_raw_mode(stat.st_mode) != kind {
        return Err(native_error("path-mismatch", "no-replace move fallback identity changed"));
    }
    // Linux exposes a 32-bit link count on aarch64 and 64-bit on x86_64.
    #[allow(clippy::unnecessary_cast)]
    if kind == FileType::RegularFile && stat.st_nlink as u64 != links {
        return Err(native_error("hardlink", "no-replace move fallback link count changed"));
    }
    Ok(())
}

// Called only after TypeScript admits an unsupported capability in auto mode.
// Both names are direct children of the caller's retained, checked parents.
pub(crate) fn move_fallback(
    source_fd: i32, source: &str, target_fd: i32, target: &str,
    expected: ExactFileIdentity,
) -> NativeResult<()> {
    nonnegative_fd(source_fd, "no-replace move fallback source")?;
    nonnegative_fd(target_fd, "no-replace move fallback target")?;
    crate::validate_child_basename(source)?;
    crate::validate_child_basename(target)?;
    let source_stat = inspect(source_fd, source)?;
    let kind = FileType::from_raw_mode(source_stat.st_mode);
    if kind == FileType::Symlink {
        return Err(native_error("ELOOP", "no-replace move fallback refuses a symlink"));
    }
    if !matches!(kind, FileType::RegularFile | FileType::Directory) {
        return Err(native_error("not-file", "no-replace move fallback requires a file or directory"));
    }
    verify(&source_stat, &expected, kind, 1)?;
    match rustix::fs::statat(borrowed(target_fd), target, AtFlags::SYMLINK_NOFOLLOW) {
        Err(rustix::io::Errno::NOENT) => {}
        Ok(_) => return Err(native_error("EEXIST", "no-replace move fallback destination exists")),
        Err(error) => return Err(os_error(error, "inspect no-replace move fallback destination")),
    }
    if kind == FileType::Directory {
        verify(&inspect(source_fd, source)?, &expected, kind, 1)?;
        #[cfg(test)]
        BEFORE_RENAME.with(|hook| { if let Some(hook) = hook.borrow_mut().take() { hook(); } });
        // rename(2) of a directory onto an existing name succeeds only for an
        // EMPTY directory: non-empty gives ENOTEMPTY, non-directory ENOTDIR.
        // A trailing slash also requires the source dentry to remain a directory;
        // rename never follows a final symlink. This prevents a substituted file
        // from clobbering another file. Identity is still not a syscall condition.
        rustix::fs::renameat(borrowed(source_fd), format!("{source}/"), borrowed(target_fd), target)
            .map_err(|error| match error {
                rustix::io::Errno::NOTEMPTY | rustix::io::Errno::NOTDIR | rustix::io::Errno::EXIST =>
                    native_error("EEXIST", "renameat directory fallback destination exists"),
                error => os_error(error, "renameat directory fallback after unsupported RENAME_NOREPLACE"),
            })?;
        return verify(&inspect(target_fd, target)?, &expected, kind, 1);
    }
    // No AT_SYMLINK_FOLLOW: a substituted symlink is never dereferenced.
    #[cfg(test)]
    BEFORE_LINK.with(|hook| { if let Some(hook) = hook.borrow_mut().take() { hook(); } });
    rustix::fs::linkat(borrowed(source_fd), source, borrowed(target_fd), target, AtFlags::empty())
        .map_err(|error| match error {
            rustix::io::Errno::PERM | rustix::io::Errno::NOTSUP | rustix::io::Errno::MLINK |
            rustix::io::Errno::XDEV | rustix::io::Errno::NOSYS => native_error(
                "FS_SAFE_INTERNAL_MOVE_LINK_UNSUPPORTED",
                format!("renameat2 RENAME_NOREPLACE unavailable; linkat file move fallback unavailable: {error}")),
            error => os_error(error, "linkat file move fallback after unsupported RENAME_NOREPLACE"),
        })?;
    finish_linked(source_fd, source, target_fd, target, &expected)
}

fn finish_linked(
    source_fd: i32, source: &str, target_fd: i32, target: &str,
    expected: &ExactFileIdentity,
) -> NativeResult<()> {
    let kind = FileType::RegularFile;
    let verify_pair = || -> NativeResult<()> {
        // Exactly this two-name interval permits nlink=2; admission and final
        // publication still require nlink=1. Never remove an unverified name.
        verify(&inspect(target_fd, target)?, expected, kind, 2)?;
        verify(&inspect(source_fd, source)?, expected, kind, 2)
    };
    #[cfg(test)]
    BEFORE_UNLINK.with(|hook| { if let Some(hook) = hook.borrow_mut().take() { hook(); } });
    verify_pair().map_err(|error| native_error("FS_SAFE_INTERNAL_MOVE_LINK_CHANGED",
        format!("linkat file move fallback published target; source unlink not attempted: {}", error.reason)))?;
    if let Err(error) = rustix::fs::unlinkat(borrowed(source_fd), source, AtFlags::empty()) {
        // Do not roll back the target: it may be the only remaining source link.
        let linked = verify_pair().is_ok();
        return Err(native_error(
            if linked { "FS_SAFE_INTERNAL_MOVE_SOURCE_LINKED" } else { "FS_SAFE_INTERNAL_MOVE_UNLINK_UNVERIFIED" },
            format!("linkat file move fallback published target; {}: {}",
                if linked { "source still linked" } else { "source removal unverified" },
                os_error(error, "unlinkat source").reason)));
    }
    #[cfg(test)]
    AFTER_UNLINK.with(|hook| { if let Some(hook) = hook.borrow_mut().take() { hook(); } });
    inspect(target_fd, target).and_then(|stat| verify(&stat, expected, kind, 1))
        .map_err(|error| native_error("FS_SAFE_INTERNAL_MOVE_PUBLISHED",
            format!("linkat/unlinkat file move fallback completed; target verification failed: {}", error.reason)))
}

#[cfg(target_os = "linux")]
pub(crate) fn resume_nfs(
    source_fd: i32, source: &str, target_fd: i32, target: &str,
    expected: ExactFileIdentity, mount_id: &str,
) -> NativeResult<()> {
    crate::nfs_directory_access::require_mount(source_fd, mount_id)?;
    crate::nfs_directory_access::require_mount(target_fd, mount_id)?;
    crate::validate_child_basename(source)?;
    crate::validate_child_basename(target)?;
    let parent = |fd| rustix::fs::fstat(borrowed(fd)).map_err(|e| os_error(e, "inspect NFS move parent"));
    let left = parent(source_fd)?;
    let right = parent(target_fd)?;
    let same_parent = left.st_dev == right.st_dev && left.st_ino == right.st_ino;
    if same_parent && source == target {
        return Err(native_error("EINVAL", "NFS move requires distinct source and target names"));
    }
    let observe = |fd, name: &str| match rustix::fs::statat(borrowed(fd), name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => Ok(Some(stat)),
        Err(rustix::io::Errno::NOENT) => Ok(None),
        Err(error) => Err(os_error(error, "inspect NFS move name")),
    };
    let source_stat = observe(source_fd, source)?;
    let target_stat = observe(target_fd, target)?;
    match (source_stat, target_stat) {
        (Some(source_stat), None) => {
            verify(&source_stat, &expected, FileType::RegularFile, 1)?;
            move_fallback(source_fd, source, target_fd, target, expected)
        }
        (Some(source_stat), Some(target_stat)) => {
            if target_stat.st_ino != expected.ino || target_stat.st_dev != expected.dev {
                verify(&source_stat, &expected, FileType::RegularFile, 1)?;
                return Err(native_error("EEXIST", "NFS move target exists with another identity"));
            }
            verify(&source_stat, &expected, FileType::RegularFile, 2)?;
            verify(&target_stat, &expected, FileType::RegularFile, 2)?;
            if same_parent {
                let directory = rustix::fs::Dir::read_from(borrowed(source_fd))
                    .map_err(|error| os_error(error, "open NFS move directory entries"))?;
                let mut source_found = false;
                let mut target_found = false;
                for entry in directory {
                    let entry = entry.map_err(|error| os_error(error, "read NFS move directory entry"))?;
                    let name = entry.file_name().to_bytes();
                    source_found |= name == source.as_bytes();
                    target_found |= name == target.as_bytes();
                    if source_found && target_found { break; }
                }
                if !source_found || !target_found {
                    return Err(native_error("path-mismatch", "NFS move requires two distinct directory entries"));
                }
            }
            finish_linked(source_fd, source, target_fd, target, &expected)
        }
        (None, Some(target_stat)) => {
            verify(&target_stat, &expected, FileType::RegularFile, 1).map_err(|error| {
                if error.status == "hardlink" {
                    native_error("FS_SAFE_INTERNAL_MOVE_PUBLISHED",
                        format!("NFS move source absent; target verification failed: {}", error.reason))
                } else { error }
            })
        }
        (None, None) => Err(native_error("ENOENT", "NFS move has no source or target")),
    }
}
