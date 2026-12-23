use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) fn unique_path_in(base: &Path, label: &str) -> PathBuf {
    static NEXT_PATH: AtomicU64 = AtomicU64::new(0);
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let sequence = NEXT_PATH.fetch_add(1, Ordering::Relaxed);
    base.join(format!("fs-safe-{label}-{}-{nonce}-{sequence}", std::process::id()))
}

pub(crate) fn temp_path(label: &str) -> PathBuf {
    unique_path_in(&std::env::temp_dir(), label)
}

#[cfg(windows)]
pub(crate) fn directory(path: &Path) -> std::fs::File {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .unwrap()
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "android"))]
pub(crate) fn isolated_admission_test(name: &str, check: impl FnOnce()) {
    const CHILD_TEST: &str = "FS_SAFE_COPY_ADMISSION_TEST";
    if std::env::var(CHILD_TEST).as_deref() == Ok(name) {
        let limits = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        // A baseline regression can panic before syscall validation.
        assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_CORE, &limits) }, 0);
        check();
        return;
    }
    run_test_child(name, CHILD_TEST, name);
}

pub(crate) fn test_child(name: &str) -> std::process::Command {
    let mut child = std::process::Command::new(std::env::current_exe().unwrap());
    child.args([name, "--exact", "--include-ignored", "--test-threads=1"])
        .args(["--format=pretty", "--color=never"]);
    child
}

pub(crate) fn assert_child_ran(name: &str, output: std::process::Output) {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "child {name} failed\n{stdout}\n{stderr}");
    // libtest exits successfully even when an exact filter matched zero tests.
    assert!(stdout.contains(name), "child did not run {name}\n{stdout}\n{stderr}");
}

pub(crate) fn run_test_child(name: &str, key: &str, value: impl AsRef<std::ffi::OsStr>) {
    assert_child_ran(name, test_child(name).env(key, value).output().unwrap());
}

#[cfg(unix)]
pub(crate) mod record_lock {
    use rustix::fs::{FlockOperation, fcntl_lock};
    use std::{env, fs, path::Path};

    const FILE: &str = "FS_SAFE_RECORD_LOCK_FILE";
    const BLOCKED: &str = "FS_SAFE_RECORD_LOCK_BLOCKED";

    pub(crate) fn run_child() -> bool {
        let Some(path) = env::var_os(FILE) else { return false };
        let file = fs::OpenOptions::new().read(true).write(true).open(path).unwrap();
        let result = fcntl_lock(&file, FlockOperation::NonBlockingLockExclusive);
        if env::var(BLOCKED).unwrap() == "yes" {
            assert!(matches!(result, Err(rustix::io::Errno::AGAIN | rustix::io::Errno::ACCESS)));
        } else {
            result.unwrap();
        }
        true
    }

    pub(crate) fn check(test: &str, path: &Path, blocked: bool) {
        let expected = if blocked { "yes" } else { "no" };
        let output = super::test_child(test).env(FILE, path).env(BLOCKED, expected).output().unwrap();
        super::assert_child_ran(test, output);
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn deny_ficlone_with_eperm() {
    deny_ficlone_with_errno(libc::EPERM);
}

#[cfg(target_os = "linux")]
pub(crate) fn deny_ficlone_with_errno(errno: i32) {
    deny_ioctl_with_errno(libc::FICLONE as u32, errno);
}

#[cfg(target_os = "linux")]
pub(crate) fn deny_ioctl_with_errno(opcode: u32, errno: i32) {
    deny_syscall_argument(libc::SYS_ioctl, 1, opcode, errno);
}

#[cfg(target_os = "linux")]
pub(crate) fn deny_noreplace(errno: i32) {
    deny_syscall_argument(libc::SYS_renameat2, 4, libc::RENAME_NOREPLACE, errno);
}

#[cfg(target_os = "linux")]
fn deny_syscall_argument(syscall: libc::c_long, index: usize, value: u32, errno: i32) {
    // Compare the low word of the selected 64-bit seccomp argument.
    let offset = std::mem::offset_of!(libc::seccomp_data, args) + index * 8;
    let offset = if cfg!(target_endian = "little") { offset } else { offset + 4 };
    let statement = |code: u32, k: u32| libc::sock_filter {
        code: code as u16,
        jt: 0,
        jf: 0,
        k,
    };
    let jump = |k: u32, jt: u8, jf: u8| libc::sock_filter {
        code: (libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K) as u16,
        jt,
        jf,
        k,
    };
    let load = libc::BPF_LD | libc::BPF_W | libc::BPF_ABS;
    let mut filter = [
        statement(load, std::mem::offset_of!(libc::seccomp_data, nr) as u32),
        jump(syscall as u32, 0, 3),
        statement(load, offset as u32),
        jump(value, 0, 1),
        statement(
            libc::BPF_RET | libc::BPF_K,
            libc::SECCOMP_RET_ERRNO | errno as u32,
        ),
        statement(libc::BPF_RET | libc::BPF_K, libc::SECCOMP_RET_ALLOW),
    ];
    install_filter(&mut filter);
}

#[cfg(target_os = "linux")]
pub(crate) fn deny_syscall_with_errno(syscall: libc::c_long, errno: i32) {
    let mut filter = [
        libc::sock_filter { code: (libc::BPF_LD | libc::BPF_W | libc::BPF_ABS) as u16,
            jt: 0, jf: 0, k: std::mem::offset_of!(libc::seccomp_data, nr) as u32 },
        libc::sock_filter { code: (libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K) as u16,
            jt: 0, jf: 1, k: syscall as u32 },
        libc::sock_filter { code: (libc::BPF_RET | libc::BPF_K) as u16,
            jt: 0, jf: 0, k: libc::SECCOMP_RET_ERRNO | errno as u32 },
        libc::sock_filter { code: (libc::BPF_RET | libc::BPF_K) as u16,
            jt: 0, jf: 0, k: libc::SECCOMP_RET_ALLOW },
    ];
    install_filter(&mut filter);
}

#[cfg(target_os = "linux")]
fn install_filter(filter: &mut [libc::sock_filter]) {
    let program = libc::sock_fprog { len: filter.len() as u16, filter: filter.as_mut_ptr() };
    unsafe {
        assert_eq!(libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), 0);
        assert_eq!(libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &program), 0);
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "android"))]
#[test]
#[should_panic(expected = "child did not run")]
fn stale_child_filter_cannot_pass_an_admission_test() {
    isolated_admission_test("test_support::nonexistent_test", || unreachable!());
}
