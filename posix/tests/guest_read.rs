use std::process::Command;

fn guest() -> Command {
    Command::new(env!("CARGO_BIN_EXE_fs-safe-guest"))
}

#[test]
fn reports_supported_operations() {
    let result = guest().arg("capabilities").output().unwrap();
    assert!(result.status.success());
    let operations = if cfg!(any(target_os = "linux", target_os = "macos")) {
        r#"["read"]"#
    } else {
        "[]"
    };
    assert_eq!(
        String::from_utf8(result.stdout).unwrap(),
        format!("{{\"protocolVersion\":1,\"operations\":{operations}}}\n")
    );
    assert!(!guest().arg("write").output().unwrap().status.success());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix {
    use super::*;
    use std::ffi::OsStr;
    use std::fs::{self, DirBuilder};
    #[cfg(target_os = "linux")]
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::DirBuilderExt;
    use std::path::{Path, PathBuf};
    use std::process::Output;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir()
                .join(format!("fs-safe-guest-read-{}-{nonce}", std::process::id()));
            DirBuilder::new().mode(0o700).create(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn read(root: &Path, parent: &str, name: &OsStr, max: Option<&str>) -> Output {
        guest()
            .arg("read")
            .arg(root)
            .arg(parent)
            .arg(name)
            .args(max)
            .output()
            .unwrap()
    }

    fn expect_error(output: Output, code: i32) {
        assert_eq!(output.status.code(), Some(code));
        assert!(output.stdout.is_empty());
    }

    #[test]
    fn reads_bytes_within_the_admitted_root_and_limit() {
        let fixture = Fixture::new();
        let root = &fixture.0;
        let parent = root.join("notes").join("day");
        fs::create_dir_all(&parent).unwrap();
        #[cfg(target_os = "linux")]
        let name = OsStr::from_bytes(b"report-\xff");
        #[cfg(target_os = "macos")]
        let name = OsStr::new("report-é");
        let bytes = [0x00, 0xff, 0x80, 0x0a].repeat(17_000);
        fs::write(parent.join(name), &bytes).unwrap();
        let empty = OsStr::new("empty");
        fs::write(root.join(empty), []).unwrap();

        for max in [None, Some("68000"), Some("18446744073709551616")] {
            let result = read(root, "./notes//day/.", name, max);
            assert!(result.status.success());
            assert_eq!(result.stdout, bytes);
        }
        let result = read(root, "", empty, Some("0"));
        assert!(result.status.success());
        assert!(result.stdout.is_empty());
        expect_error(read(root, "notes/day", name, Some("67999")), 27);
        expect_error(read(root, "notes/day", name, Some("-1")), 1);
        expect_error(read(root, "not-created", empty, None), 2);
        expect_error(read(root, "notes", empty, None), 2);
        expect_error(read(&root.join("not-created"), "", empty, None), 1);
    }
}
