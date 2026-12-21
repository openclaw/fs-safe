use std::fs::{self, File};
use std::os::fd::AsRawFd;
use crate::test_support::{deny_noreplace, run_test_child, temp_path};
use crate::unix;

#[test]
fn seccomp_unsupported_noreplace_is_definitely_unpublished() {
    const NAME: &str = "rename_noreplace_tests::seccomp_unsupported_noreplace_is_definitely_unpublished";
    const CHILD: &str = "FS_SAFE_RENAME_ADMISSION_TEST";
    let Ok(errno) = std::env::var(CHILD) else {
        for errno in [libc::EINVAL, libc::ENOSYS, libc::EOPNOTSUPP] {
            run_test_child(NAME, CHILD, errno.to_string());
        }
        return;
    };
    let directory = temp_path("rename-seccomp");
    fs::create_dir(&directory).unwrap();
    fs::create_dir(directory.join("nested")).unwrap();
    let parent = File::open(&directory).unwrap();
    deny_noreplace(errno.parse().unwrap());
    for prefix in ["", "nested/"] {
        let source = format!("{prefix}source");
        let target = format!("{prefix}target");
        fs::write(directory.join(&source), b"unpublished").unwrap();
        let error = unix::rename_no_replace(parent.as_raw_fd(), &source, parent.as_raw_fd(), &target).unwrap_err();
        assert_eq!(error.status, "FS_SAFE_INTERNAL_RENAME_NOREPLACE_UNSUPPORTED");
        assert!(error.reason.contains("renameat2 RENAME_NOREPLACE"));
        assert_eq!(fs::read(directory.join(&source)).unwrap(), b"unpublished");
        assert!(!directory.join(&target).exists());
        // Only NOREPLACE is denied; ordinary replacement must still work.
        unix::rename_replace(parent.as_raw_fd(), &source, parent.as_raw_fd(), &target).unwrap();
    }
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn seccomp_auto_move_preserves_inode() {
    const NAME: &str = "rename_noreplace_tests::seccomp_auto_move_preserves_inode";
    if std::env::var_os("FS_SAFE_MOVE_SECCOMP_CHILD").is_none() {
        run_test_child(NAME, "FS_SAFE_MOVE_SECCOMP_CHILD", "1");
        return;
    }
    use std::os::unix::fs::MetadataExt;
    let directory = temp_path("move-seccomp");
    fs::create_dir(&directory).unwrap();
    let parent = File::open(&directory).unwrap();
    deny_noreplace(libc::EINVAL);
    for kind in ["directory", "file"] {
        let source = directory.join("source");
        let target = directory.join("target");
        if kind == "directory" { fs::create_dir(&source).unwrap(); }
        else { fs::write(&source, b"keep inode").unwrap(); }
        let before = fs::symlink_metadata(&source).unwrap();
        let error = unix::rename_no_replace(parent.as_raw_fd(), "source", parent.as_raw_fd(), "target").unwrap_err();
        assert_eq!(error.status, unix::RENAME_NOREPLACE_UNSUPPORTED);
        crate::move_noreplace::move_fallback(parent.as_raw_fd(), "source", parent.as_raw_fd(), "target",
            crate::ExactFileIdentity { dev: before.dev(), ino: before.ino() }).unwrap();
        assert_eq!(fs::symlink_metadata(&target).unwrap().ino(), before.ino());
        assert!(!source.exists());
        if kind == "directory" { fs::remove_dir(target).unwrap(); }
        else { fs::remove_file(target).unwrap(); }
    }
    fs::remove_dir(directory).unwrap();
}
