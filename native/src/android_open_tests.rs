use std::fs;
use std::os::fd::AsRawFd;
use std::os::unix::fs::symlink;

use crate::{linux_open, unix};

#[test]
fn android_never_admits_openat2_or_bounded_cleanup() {
    assert!(!linux_open::openat2_available());
    let dir = crate::test_support::temp_path("android-no-openat2");
    fs::create_dir(&dir).unwrap();
    let root = fs::File::open(&dir).unwrap();
    assert!(!unix::owned_tree_removal_available(root.as_raw_fd()));
    assert_eq!(unix::open_cleanup_directory(root.as_raw_fd(), c".").unwrap_err().status, "ENOTSUP");
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn android_component_walk_opens_relative_links_and_rejects_escape() {
    let dir = crate::test_support::temp_path("android-walk");
    fs::create_dir_all(dir.join("actual")).unwrap();
    fs::write(dir.join("actual/file"), b"payload").unwrap();
    symlink("actual", dir.join("alias")).unwrap();
    symlink("..", dir.join("escape")).unwrap();
    let root = fs::File::open(&dir).unwrap();
    let fd = unix::open_owned_beneath(root.as_raw_fd(), "alias/file", libc::O_RDONLY).unwrap();
    assert_eq!(rustix::fs::fstat(&fd).unwrap().st_size, 7);
    for name in ["../outside", "escape/outside"] {
        assert!(unix::open_owned_beneath(root.as_raw_fd(), name, libc::O_RDONLY).is_err());
    }
    let created = unix::open_create_beneath(root.as_raw_fd(), "created", libc::O_WRONLY, 0o600).unwrap();
    unix::close_owned_fd(created).unwrap();
    assert_eq!(unix::open_create_beneath(root.as_raw_fd(), "created", libc::O_WRONLY, 0o600).unwrap_err().status, "EEXIST");
    fs::remove_dir_all(dir).unwrap();
}
