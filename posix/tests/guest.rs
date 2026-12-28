use std::process::Command;

fn guest() -> Command {
    Command::new(env!("CARGO_BIN_EXE_fs-safe-guest"))
}

#[test]
fn reports_supported_operations() {
    let result = guest().arg("capabilities").output().unwrap();
    assert!(result.status.success());
    let operations = if cfg!(any(target_os = "linux", target_os = "macos")) {
        r#"["read","readdir","mkdirp","write","create","copy","remove","rename"]"#
    } else {
        "[]"
    };
    assert_eq!(
        String::from_utf8(result.stdout).unwrap(),
        format!("{{\"protocolVersion\":1,\"operations\":{operations}}}\n")
    );
    assert!(!guest().arg("create").output().unwrap().status.success());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod support;

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix {
    use super::support::Fixture;
    use super::*;
    use std::ffi::OsStr;
    use std::fs;
    #[cfg(target_os = "linux")]
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;
    use std::process::Output;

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

    #[test]
    fn refuses_unsupported_paths_and_entries_without_output() {
        let fixture = Fixture::new();
        let root = &fixture.0;
        let notes = root.join("notes");
        fs::create_dir(&notes).unwrap();
        fs::write(notes.join("report"), b"hello").unwrap();
        fs::write(notes.join("draft"), b"draft").unwrap();
        fs::hard_link(notes.join("draft"), notes.join("draft-copy")).unwrap();
        std::os::unix::fs::symlink("report", notes.join("report-link")).unwrap();
        std::os::unix::fs::symlink("notes", root.join("notes-link")).unwrap();

        let allowed = read(root, "notes", OsStr::new("report"), None);
        assert!(allowed.status.success());
        assert_eq!(allowed.stdout, b"hello");
        let invalid_parent = read(root, "notes/../notes", OsStr::new("report"), None);
        assert_eq!(
            invalid_parent.stderr,
            b"fs-safe-guest: invalid parent directory: '..' is not allowed\n"
        );
        expect_error(invalid_parent, 1);
        for (parent, name) in [
            ("", "notes/report"),
            ("notes-link", "report"),
            ("notes", "report-link"),
            ("notes", "draft"),
            ("", "notes"),
        ] {
            expect_error(read(root, parent, OsStr::new(name), None), 1);
        }
    }
    fn directory(command: &str, root: &Path, path: &str) -> Output {
        guest().arg(command).arg(root).arg(path).output().unwrap()
    }

    #[test]
    fn lists_immediate_entry_kinds_and_preserves_names() {
        let fixture = Fixture::new();
        let root = &fixture.0;
        let empty = directory("readdir", root, "");
        assert!(empty.status.success());
        assert_eq!(empty.stdout, b"[]\n");

        let parent = root.join("notes");
        fs::create_dir_all(parent.join("day")).unwrap();
        fs::write(parent.join("day/nested"), b"inside").unwrap();
        fs::write(parent.join("line\n\"\\\u{7f}🐾"), []).unwrap();
        std::os::unix::fs::symlink("day", parent.join("link")).unwrap();
        assert!(
            Command::new("mkfifo")
                .arg(parent.join("pipe"))
                .status()
                .unwrap()
                .success()
        );

        #[cfg(target_os = "linux")]
        fs::write(parent.join(OsStr::from_bytes(b"raw-\xff\xc3")), []).unwrap();

        let listing = directory("readdir", root, "./notes//.");
        assert!(listing.status.success());
        let json = String::from_utf8(listing.stdout).unwrap();
        let mut expected = vec![
            r#"{"name": "day", "isDirectory": true, "isFile": false}"#,
            r#"{"name": "line\n\"\\\u007f\ud83d\udc3e", "isDirectory": false, "isFile": true}"#,
            r#"{"name": "link", "isDirectory": false, "isFile": false}"#,
            r#"{"name": "pipe", "isDirectory": false, "isFile": false}"#,
        ];
        if cfg!(target_os = "linux") {
            expected.push(r#"{"name": "raw-\udcff\udcc3", "isDirectory": false, "isFile": true}"#);
        }
        expected.sort_by_key(|row| json.find(row));
        assert_eq!(json, format!("[{}]\n", expected.join(", ")));
    }

    #[test]
    fn creates_missing_directories_with_the_child_umask_and_preserves_existing_modes() {
        use std::os::unix::fs::PermissionsExt;

        let fixture = Fixture::new();
        let root = &fixture.0;
        fs::create_dir(root.join("notes")).unwrap();
        fs::set_permissions(root.join("notes"), fs::Permissions::from_mode(0o711)).unwrap();
        for path in ["./notes//day/year/.", "notes/day/year", ""] {
            let result = Command::new("sh")
                .args(["-c", r#"umask 027; exec "$@""#, "guest"])
                .arg(guest().get_program())
                .arg("mkdirp")
                .arg(root)
                .arg(path)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(result.stdout.is_empty());
        }
        for (path, mode) in [
            ("notes", 0o711),
            ("notes/day", 0o750),
            ("notes/day/year", 0o750),
        ] {
            assert_eq!(
                fs::metadata(root.join(path)).unwrap().permissions().mode() & 0o777,
                mode
            );
        }
    }

    #[test]
    fn directory_operations_report_errors_without_accepting_a_partial_listing() {
        let fixture = Fixture::new();
        let root = &fixture.0;
        fs::create_dir(root.join("notes")).unwrap();
        fs::write(root.join("entry"), []).unwrap();
        std::os::unix::fs::symlink("notes", root.join("link")).unwrap();
        for cmd in ["mkdirp", "readdir"] {
            expect_error(directory(cmd, &root.join("missing"), ""), 1);
            for path in ["new/../notes", "entry/subdir", "link/subdir"] {
                expect_error(directory(cmd, root, path), 1);
            }
        }
        expect_error(directory("readdir", root, "missing"), 1);
        assert!(!root.join("new").exists());
        assert!(!root.join("notes/subdir").exists());
        assert!(!root.join("missing").exists());
    }
    fn payload_command(
        operation: &str,
        root: &Path,
        parent: &str,
        name: &OsStr,
        mkdir: &str,
    ) -> Command {
        let mut command = Command::new("sh");
        command
            .args(["-c", r#"umask 027; exec "$@""#, "guest"])
            .arg(guest().get_program())
            .arg(operation)
            .arg(root)
            .arg(parent)
            .arg(name)
            .arg(mkdir);
        command
    }

    fn write(root: &Path, parent: &str, name: &OsStr, mkdir: &str, bytes: &[u8]) -> Output {
        send_payload(payload_command("write", root, parent, name, mkdir), bytes)
    }

    fn send_payload(mut command: Command, bytes: &[u8]) -> Output {
        use std::io::Write;
        use std::process::Stdio;

        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(bytes).unwrap();
        child.wait_with_output().unwrap()
    }

    fn closed_stdin(operation: &str, root: &Path, name: &OsStr) -> Output {
        Command::new("sh")
            .args(["-c", r#"exec 0<&-; exec "$@""#, "guest"])
            .arg(guest().get_program())
            .arg(operation)
            .arg(root)
            .arg("")
            .arg(name)
            .arg("0")
            .output()
            .unwrap()
    }

    #[test]
    fn writes_literal_names_and_replaces_files_with_the_existing_mode() {
        use std::io::Read;
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let fixture = Fixture::new();
        let root = &fixture.0;
        #[cfg(target_os = "linux")]
        let name = OsStr::from_bytes(b"report 'week 1' \xff");
        #[cfg(target_os = "macos")]
        let name = OsStr::new("report 'week 1' é");
        let target = root.join("notes/day").join(name);
        let bytes = [0x00, 0x80, 0xff, b'\n'].repeat(34_000);

        expect_error(write(root, "notes/day", name, "0", &[]), 1);
        assert!(!root.join("notes").exists());
        let result = write(root, "./notes//day", name, "1", &bytes);
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(result.stdout.is_empty());
        assert_eq!(fs::read(&target).unwrap(), bytes);
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(root.join("notes/day"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o750
        );
        fs::set_permissions(&target, fs::Permissions::from_mode(0o751)).unwrap();
        let mut original = fs::File::open(&target).unwrap();

        let result = write(root, "notes/day", name, "0", &[]);
        assert!(result.status.success());
        assert!(result.stdout.is_empty());
        assert!(fs::read(&target).unwrap().is_empty());
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o751
        );
        assert_ne!(
            original.metadata().unwrap().ino(),
            fs::metadata(&target).unwrap().ino()
        );
        let mut previous = Vec::new();
        original.read_to_end(&mut previous).unwrap();
        assert_eq!(previous, bytes);
        assert_eq!(fs::read_dir(root.join("notes/day")).unwrap().count(), 1);
    }

    #[test]
    fn write_failures_clean_staging_and_keep_existing_contents() {
        let fixture = Fixture::new();
        let root = &fixture.0;
        let name = OsStr::new("report");
        fs::write(root.join(name), b"original").unwrap();

        for input in [
            fs::File::open(root).unwrap(),
            fs::File::options()
                .write(true)
                .open(root.join(name))
                .unwrap(),
        ] {
            let failed_input = payload_command("write", root, "", name, "0")
                .stdin(input)
                .output()
                .unwrap();
            assert!(
                !String::from_utf8_lossy(&failed_input.stderr).contains("destination was replaced")
            );
            expect_error(failed_input, 1);
            assert_eq!(fs::read(root.join(name)).unwrap(), b"original");
            assert_eq!(fs::read_dir(root).unwrap().count(), 1);
        }
        fs::create_dir(root.join("notes")).unwrap();
        expect_error(write(root, "", OsStr::new("notes"), "0", b"draft"), 1);
        assert!(root.join("notes").is_dir());
        assert_eq!(fs::read_dir(root).unwrap().count(), 2);

        expect_error(write(&root.join("missing"), "", name, "1", &[]), 1);
        expect_error(write(root, "new", OsStr::new("notes/report"), "1", &[]), 1);
        assert!(!root.join("missing").exists());
        assert!(!root.join("new").exists());
    }
    #[test]
    fn distinguishes_missing_stdin_from_an_explicit_empty_stream() {
        let fixture = Fixture::new();
        let root = &fixture.0;
        let name = OsStr::new("report");
        fs::write(root.join(name), b"prior").unwrap();
        let missing = closed_stdin("write", root, name);
        expect_error(missing, 1);
        assert_eq!(fs::read(root.join(name)).unwrap(), b"prior");
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);

        let empty = payload_command("write", root, "", name, "0")
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        assert!(empty.status.success());
        assert!(empty.stdout.is_empty());
        assert!(fs::read(root.join(name)).unwrap().is_empty());
    }

    #[test]
    fn create_publishes_complete_private_files_and_preserves_existing_entries() {
        use std::os::unix::fs::MetadataExt;
        let fixture = Fixture::new();
        let root = &fixture.0;
        #[cfg(target_os = "linux")]
        let name = OsStr::from_bytes(b"notes '\xff'");
        #[cfg(target_os = "macos")]
        let name = OsStr::new("notes 'é'");
        let target = root.join("work/day").join(name);
        let command = |mkdir| payload_command("create", root, "work/day", name, mkdir);
        expect_error(command("0").output().unwrap(), 1);
        assert!(!root.join("work").exists());
        let bytes = [0, 0xff, b'\n'].repeat(40_000);
        let created = send_payload(command("1"), &bytes);
        assert!(
            created.status.success(),
            "{}",
            String::from_utf8_lossy(&created.stderr)
        );
        assert!(created.stdout.is_empty() && created.stderr.is_empty());
        let before = target.metadata().unwrap();
        assert_eq!(before.mode() & 0o777, 0o600);
        let existing = command("0")
            .stdin(fs::File::options().write(true).open(&target).unwrap())
            .output()
            .unwrap();
        assert_eq!(existing.status.code(), Some(17));
        assert!(existing.stderr.is_empty() && existing.stdout.is_empty());
        assert_eq!(fs::read(&target).unwrap(), bytes);
        let missing = closed_stdin("create", target.parent().unwrap(), name);
        assert!(!missing.stderr.is_empty());
        expect_error(missing, 1);
        assert_eq!(target.metadata().unwrap().ino(), before.ino());
        assert_eq!(fs::read_dir(target.parent().unwrap()).unwrap().count(), 1);
        let empty = payload_command("create", root, "", OsStr::new("empty"), "0")
            .output()
            .unwrap();
        assert!(empty.status.success());
        assert!(fs::read(root.join("empty")).unwrap().is_empty());
    }

    #[test]
    fn failed_create_cleans_up_the_private_stage_before_publication() {
        let fixture = Fixture::new();
        let root = &fixture.0;
        let result = payload_command("create", root, "new/child", OsStr::new("result"), "1")
            .stdin(fs::File::open(root).unwrap())
            .output()
            .unwrap();
        assert!(String::from_utf8_lossy(&result.stderr).contains("invalid create stdin"));
        assert!(!String::from_utf8_lossy(&result.stderr).contains("destination was created"));
        expect_error(result, 1);
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
        let unreadable = fs::File::options()
            .create_new(true)
            .write(true)
            .open(root.join("input"))
            .unwrap();
        let failed = payload_command("create", root, "", OsStr::new("result"), "0")
            .stdin(unreadable)
            .output()
            .unwrap();
        expect_error(failed, 1);
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
        assert!(root.join("input").exists());
    }

    #[test]
    fn create_requires_eof_to_publish_nonblocking_input() {
        use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
        use std::io::{Write, pipe};
        use std::sync::mpsc;
        use std::time::Duration;

        let fixture = Fixture::new();
        let root = &fixture.0;
        for bytes in [b"".as_slice(), b"prefix".as_slice()] {
            let (reader, mut writer) = pipe().unwrap();
            fcntl_setfl(&reader, fcntl_getfl(&reader).unwrap() | OFlags::NONBLOCK).unwrap();
            writer.write_all(bytes).unwrap();
            // Keep the writer open to produce WouldBlock, with a bounded release if the guest waits.
            let (finished, receiver) = mpsc::channel::<()>();
            let holder = std::thread::spawn(move || {
                let _ = receiver.recv_timeout(Duration::from_secs(5));
                drop(writer);
            });
            let result = payload_command("create", root, "", OsStr::new("result"), "0")
                .stdin(reader)
                .output()
                .unwrap();
            let _ = finished.send(());
            holder.join().unwrap();
            assert!(
                String::from_utf8_lossy(&result.stderr).contains("would block before publication")
            );
            expect_error(result, 1);
            assert_eq!(fs::read_dir(root).unwrap().count(), 0);
        }

        let (reader, mut writer) = pipe().unwrap();
        fcntl_setfl(&reader, fcntl_getfl(&reader).unwrap() | OFlags::NONBLOCK).unwrap();
        writer.write_all(b"complete").unwrap();
        drop(writer);
        let result = payload_command("create", root, "", OsStr::new("result"), "0")
            .stdin(reader)
            .output()
            .unwrap();
        assert!(result.status.success());
        assert_eq!(fs::read(root.join("result")).unwrap(), b"complete");
    }

    #[test]
    fn create_reports_a_file_size_limit_and_discards_the_partial_stage() {
        let fixture = Fixture::new();
        let root = fixture.0.join("root");
        fs::create_dir(&root).unwrap();
        let input = fixture.0.join("input");
        fs::write(&input, [b'x'; 8192]).unwrap();
        let result = Command::new("sh")
            .args(["-c", r#"ulimit -c 0 && ulimit -f 1 && exec "$@""#, "guest"])
            .arg(guest().get_program())
            .arg("create")
            .arg(&root)
            .args(["", "report", "0"])
            .stdin(fs::File::open(input).unwrap())
            .output()
            .unwrap();
        assert!(!result.stderr.is_empty());
        expect_error(result, 1);
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    }

    fn remove(root: &Path, parent: &str, name: &OsStr, recursive: bool, force: bool) -> Output {
        guest()
            .arg("remove")
            .arg(root)
            .arg(parent)
            .arg(name)
            .arg(if recursive { "1" } else { "0" })
            .arg(if force { "1" } else { "0" })
            .output()
            .unwrap()
    }

    fn removed(output: Output) {
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(output.stdout.is_empty());
    }

    #[test]
    fn removes_only_the_named_leaf_and_accepts_empty_directories() {
        let fixture = Fixture::new();
        let root = fixture.0.as_path();
        fs::write(root.join("original"), b"keep").unwrap();
        fs::hard_link(root.join("original"), root.join("alias")).unwrap();
        fs::create_dir(root.join("notes")).unwrap();
        fs::write(root.join("notes/report"), b"keep").unwrap();
        std::os::unix::fs::symlink("notes", root.join("notes-link")).unwrap();
        removed(remove(root, "", "alias".as_ref(), false, false));
        removed(remove(root, "", "notes-link".as_ref(), true, false));
        assert_eq!(fs::read(root.join("original")).unwrap(), b"keep");
        assert_eq!(fs::read(root.join("notes/report")).unwrap(), b"keep");
        expect_error(remove(root, "", "notes".as_ref(), false, true), 1);
        assert_eq!(fs::read(root.join("notes/report")).unwrap(), b"keep");
        removed(remove(root, "./notes", "report".as_ref(), false, false));
        removed(remove(root, "", "notes".as_ref(), false, false));
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
    }

    #[test]
    fn removes_readable_empty_directory_without_search_permission() {
        use std::os::unix::fs::PermissionsExt;

        let fixture = Fixture::new();
        let entry = fixture.0.join("empty");
        fs::create_dir(&entry).unwrap();
        fs::set_permissions(&entry, fs::Permissions::from_mode(0o400)).unwrap();
        let output = remove(&fixture.0, "", "empty".as_ref(), true, false);
        if entry.exists() {
            fs::set_permissions(&entry, fs::Permissions::from_mode(0o700)).unwrap();
        }
        removed(output);
        assert!(!entry.exists());
    }

    #[test]
    fn removes_nested_trees_and_preserves_siblings_with_literal_names() {
        let fixture = Fixture::new();
        let root = fixture.0.as_path();
        let tree = root.join("tree");
        let mut leaf = tree.clone();
        for _ in 0..24 {
            leaf.push("day");
        }
        fs::create_dir_all(&leaf).unwrap();
        #[cfg(target_os = "linux")]
        let name = OsStr::from_bytes(b"notes 'today'\n\xff");
        #[cfg(target_os = "macos")]
        let name = OsStr::new("notes 'today'\né");
        fs::write(leaf.join(name), b"leaf").unwrap();
        fs::create_dir(tree.join("empty")).unwrap();
        fs::write(tree.join("first"), b"one").unwrap();
        fs::write(root.join("kept"), b"keep").unwrap();
        std::os::unix::fs::symlink("../kept", tree.join("link")).unwrap();
        removed(remove(root, "", "tree".as_ref(), true, false));
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
        assert_eq!(fs::read(root.join("kept")).unwrap(), b"keep");
    }

    #[test]
    fn force_requires_an_admitted_parent_and_a_valid_basename() {
        let fixture = Fixture::new();
        let root = fixture.0.as_path();
        fs::create_dir(root.join("present")).unwrap();
        fs::write(root.join("present/report"), b"kept").unwrap();
        for recursive in [false, true] {
            removed(remove(root, "present", "absent".as_ref(), recursive, true));
            expect_error(
                remove(root, "present", "absent".as_ref(), recursive, false),
                1,
            );
            expect_error(remove(root, "absent", "leaf".as_ref(), recursive, true), 1);
            expect_error(
                remove(&root.join("absent"), "", "leaf".as_ref(), recursive, true),
                1,
            );
            for invalid in ["", ".", "./report"] {
                let result = remove(root, "present", invalid.as_ref(), recursive, true);
                assert_eq!(result.stderr, b"fs-safe-guest: invalid basename\n");
                expect_error(result, 1);
            }
        }
        assert_eq!(fs::read(root.join("present/report")).unwrap(), b"kept");
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
    }

    fn rename(
        src: &Path,
        source: &OsStr,
        dst: &Path,
        parent: &str,
        target: &OsStr,
        mkdir: bool,
    ) -> Output {
        transfer_command("rename", (src, "", source), (dst, parent, target), mkdir)
            .output()
            .unwrap()
    }

    #[test]
    fn renames_entries_in_place_and_preserves_inode_and_link_semantics() {
        use std::os::unix::fs::MetadataExt;
        let fixture = Fixture::new();
        let root = &fixture.0;
        let name = OsStr::new("report 'today'\n");
        fs::write(root.join(name), b"new\0bytes").unwrap();
        fs::hard_link(root.join(name), root.join("alias")).unwrap();
        let inode = fs::metadata(root.join(name)).unwrap().ino();
        removed(rename(
            root,
            name,
            root,
            "nested/day",
            "report".as_ref(),
            true,
        ));
        assert!(!root.join(name).exists());
        assert_eq!(
            fs::metadata(root.join("nested/day/report")).unwrap().ino(),
            inode
        );
        assert_eq!(fs::read(root.join("alias")).unwrap(), b"new\0bytes");
        std::os::unix::fs::symlink("alias", root.join("symbol")).unwrap();
        fs::write(root.join("previous"), b"old").unwrap();
        removed(rename(
            root,
            "symbol".as_ref(),
            root,
            "",
            "previous".as_ref(),
            false,
        ));
        assert_eq!(
            fs::read_link(root.join("previous")).unwrap(),
            Path::new("alias")
        );
        fs::create_dir(root.join("empty")).unwrap();
        removed(rename(
            root,
            "nested".as_ref(),
            root,
            "",
            "empty".as_ref(),
            false,
        ));
        assert_eq!(
            fs::metadata(root.join("empty/day/report")).unwrap().ino(),
            inode
        );
        expect_error(
            rename(
                root,
                "alias".as_ref(),
                root,
                "absent",
                "report".as_ref(),
                false,
            ),
            1,
        );
        assert!(!root.join("absent").exists());
        for (src, dst) in [("./alias", "valid"), ("alias", "./valid")] {
            let failure = rename(root, src.as_ref(), root, "unmade", dst.as_ref(), true);
            assert_eq!(failure.stderr, b"fs-safe-guest: invalid basename\n");
            expect_error(failure, 1);
        }
        assert!(!root.join("unmade").exists());
        expect_error(
            rename(
                root,
                "absent".as_ref(),
                root,
                "created",
                "report".as_ref(),
                true,
            ),
            1,
        );
        assert!(root.join("created").is_dir());
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires an explicitly supplied second filesystem"]
    fn renames_across_real_filesystems() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let second = std::env::var_os("FS_SAFE_GUEST_RENAME_TEST_ROOT")
            .expect("set the second filesystem fixture root");
        let source = Fixture::new();
        let destination = Fixture::under(Path::new(&second));
        let (src, dst) = (&source.0, &destination.0);
        assert_ne!(
            fs::metadata(src).unwrap().dev(),
            fs::metadata(dst).unwrap().dev()
        );
        let name = OsStr::from_bytes(b"from-\xff");
        let bytes = b"\0multi-buffer\xff".repeat(24_000);
        fs::write(src.join(name), &bytes).unwrap();
        fs::set_permissions(src.join(name), fs::Permissions::from_mode(0o640)).unwrap();
        fs::write(dst.join("previous"), b"older").unwrap();
        removed(rename(src, name, dst, "", "previous".as_ref(), false));
        assert!(!src.join(name).exists());
        assert_eq!(fs::read(dst.join("previous")).unwrap(), bytes);
        assert_eq!(
            fs::metadata(dst.join("previous")).unwrap().mode() & 0o7777,
            0o640
        );

        std::os::unix::fs::symlink("literal-target", src.join("link")).unwrap();
        removed(rename(
            src,
            "link".as_ref(),
            dst,
            "",
            "previous".as_ref(),
            false,
        ));
        assert!(src.join("link").symlink_metadata().is_err());
        assert_eq!(
            fs::read_link(dst.join("previous")).unwrap(),
            Path::new("literal-target")
        );

        let tree = src.join("tree");
        fs::create_dir_all(tree.join("nested/empty")).unwrap();
        fs::write(tree.join("nested/file"), &bytes).unwrap();
        fs::set_permissions(tree.join("nested/file"), fs::Permissions::from_mode(0o604)).unwrap();
        std::os::unix::fs::symlink("file", tree.join("nested/link")).unwrap();
        fs::create_dir(dst.join("tree")).unwrap();
        removed(rename(
            src,
            "tree".as_ref(),
            dst,
            "",
            "tree".as_ref(),
            false,
        ));
        assert!(!tree.exists());
        assert!(dst.join("tree/nested/empty").is_dir());
        assert_eq!(
            fs::read_link(dst.join("tree/nested/link")).unwrap(),
            Path::new("file")
        );
        assert_eq!(fs::read(dst.join("tree/nested/file")).unwrap(), bytes);
        assert_eq!(
            fs::metadata(dst.join("tree/nested/file")).unwrap().mode() & 0o7777,
            0o604
        );

        fs::create_dir(&tree).unwrap();
        fs::write(tree.join("first"), b"one").unwrap();
        fs::hard_link(tree.join("first"), tree.join("second")).unwrap();
        fs::write(dst.join("kept"), b"earlier destination").unwrap();
        let failure = rename(src, "tree".as_ref(), dst, "", "kept".as_ref(), false);
        assert!(String::from_utf8_lossy(&failure.stderr).contains("regular file"));
        expect_error(failure, 1);
        assert_eq!(fs::read(tree.join("second")).unwrap(), b"one");
        assert_eq!(fs::read(dst.join("kept")).unwrap(), b"earlier destination");
        assert_eq!(fs::read_dir(dst).unwrap().count(), 3);

        for mode in [0o555, 0o400] {
            use std::os::unix::fs::DirBuilderExt;
            let reference = dst.join("reference");
            fs::DirBuilder::new().mode(mode).create(&reference).unwrap();
            let effective = fs::metadata(&reference).unwrap().mode() & 0o7777;
            fs::remove_dir(&reference).unwrap();
            let from = src.join("readonly");
            fs::create_dir(&from).unwrap();
            fs::set_permissions(&from, fs::Permissions::from_mode(mode)).unwrap();
            let out = rename(
                src,
                "readonly".as_ref(),
                dst,
                "",
                "readonly".as_ref(),
                false,
            );
            if from.exists() {
                fs::set_permissions(&from, fs::Permissions::from_mode(0o700)).unwrap();
            }
            removed(out);
            let to = dst.join("readonly");
            assert_eq!(fs::metadata(&to).unwrap().mode() & 0o7777, effective);
            fs::remove_dir(&to).unwrap();
        }
        // SAFETY: geteuid reads the current process credential and takes no arguments.
        if unsafe { libc::geteuid() } != 0 {
            let locked = src.join("locked");
            fs::create_dir(&locked).unwrap();
            fs::write(locked.join("note"), b"complete").unwrap();
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();
            let result = rename(&locked, "note".as_ref(), dst, "", "kept".as_ref(), false);
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
            assert!(
                String::from_utf8_lossy(&result.stderr).contains("move destination was published")
            );
            expect_error(result, 1);
            assert_eq!(fs::read(locked.join("note")).unwrap(), b"complete");
            assert_eq!(fs::read(dst.join("kept")).unwrap(), b"complete");
        }
    }

    fn copy_command(
        source: (&Path, &str, &OsStr),
        destination: (&Path, &str, &OsStr),
        mkdir: bool,
    ) -> Command {
        transfer_command("copy", source, destination, mkdir)
    }

    fn transfer_command(
        operation: &str,
        (src_root, src_path, src_name): (&Path, &str, &OsStr),
        (dst_root, dst_path, dst_name): (&Path, &str, &OsStr),
        mkdir: bool,
    ) -> Command {
        let mut command = guest();
        command
            .arg(operation)
            .arg(src_root)
            .arg(src_path)
            .arg(src_name)
            .arg(dst_root)
            .arg(dst_path)
            .arg(dst_name)
            .arg(if mkdir { "1" } else { "0" });
        command
    }

    #[test]
    fn copies_complete_regular_files_and_applies_the_source_mode() {
        use std::io::Read;
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let from = Fixture::new();
        let to = Fixture::new();
        #[cfg(target_os = "linux")]
        let name = OsStr::from_bytes(b"report 'week 1' \xff");
        #[cfg(target_os = "macos")]
        let name = OsStr::new("report 'week 1' é");
        let source = (from.0.as_path(), "", name);
        let dest = (
            to.0.as_path(),
            "./notes//today",
            OsStr::new("saved\\report"),
        );
        let src_path = from.0.join(name);
        let dst_path = to.0.join("notes/today").join(dest.2);
        let bytes = [0, 0xff, 0x80, b'\n'].repeat(34_000);
        fs::write(&src_path, &bytes).unwrap();
        fs::set_permissions(&src_path, fs::Permissions::from_mode(0o641)).unwrap();
        expect_error(copy_command(source, dest, false).output().unwrap(), 1);
        assert!(!to.0.join("notes").exists());

        let result = copy_command(source, dest, true).output().unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(result.stdout.is_empty());
        assert_eq!(fs::read(&dst_path).unwrap(), bytes);
        assert_eq!(fs::metadata(&dst_path).unwrap().mode() & 0o7777, 0o641);
        fs::set_permissions(&dst_path, fs::Permissions::from_mode(0o600)).unwrap();
        let mut original = fs::File::open(&dst_path).unwrap();
        fs::write(&src_path, []).unwrap();
        let result = copy_command(source, dest, false).output().unwrap();
        assert!(result.status.success());
        assert!(result.stdout.is_empty());
        assert!(fs::read(&dst_path).unwrap().is_empty());
        assert_eq!(fs::metadata(&dst_path).unwrap().mode() & 0o7777, 0o641);
        assert_ne!(
            fs::metadata(&dst_path).unwrap().ino(),
            original.metadata().unwrap().ino()
        );
        let mut previous = Vec::new();
        original.read_to_end(&mut previous).unwrap();
        assert_eq!(previous, bytes);
        assert_eq!(fs::read_dir(dst_path.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn copy_rejects_both_invalid_basenames_before_creating_destination_parents() {
        let fixture = Fixture::new();
        let root = fixture.0.as_path();
        fs::write(root.join("report"), b"original").unwrap();
        for invalid in [".", "./report", "reports/final"] {
            for (source, destination) in [(invalid, "saved"), ("report", invalid)] {
                let result = copy_command(
                    (root, "", OsStr::new(source)),
                    (root, "new/parent", OsStr::new(destination)),
                    true,
                )
                .output()
                .unwrap();
                assert_eq!(result.stderr, b"fs-safe-guest: invalid basename\n");
                expect_error(result, 1);
                assert!(!root.join("new").exists());
            }
        }
        assert_eq!(fs::read(root.join("report")).unwrap(), b"original");
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
    }

    #[test]
    fn copy_failures_preserve_the_destination_and_settle_staging() {
        let from = Fixture::new();
        let to = Fixture::new();
        let source = (from.0.as_path(), "", OsStr::new("report"));
        let dest = (to.0.as_path(), "out", OsStr::new("saved"));
        expect_error(
            copy_command((source.0, "absent", source.2), dest, true)
                .output()
                .unwrap(),
            1,
        );
        assert!(!to.0.join("out").exists());
        expect_error(copy_command(source, dest, true).output().unwrap(), 1);
        assert!(to.0.join("out").is_dir());
        assert_eq!(fs::read_dir(to.0.join("out")).unwrap().count(), 0);

        fs::write(from.0.join("report"), [b'x'; 8192]).unwrap();
        fs::write(to.0.join("out/saved"), b"original").unwrap();
        let copy = copy_command(source, dest, false);
        let result = Command::new("sh")
            .args(["-c", r#"ulimit -c 0 && ulimit -f 1 && exec "$@""#, "guest"])
            .arg(copy.get_program())
            .args(copy.get_args())
            .output()
            .unwrap();
        assert!(!result.stderr.is_empty());
        expect_error(result, 1);
        assert_eq!(fs::read(to.0.join("out/saved")).unwrap(), b"original");
        assert_eq!(fs::read_dir(to.0.join("out")).unwrap().count(), 1);

        fs::create_dir(to.0.join("out/folder")).unwrap();
        expect_error(
            copy_command(source, (dest.0, dest.1, OsStr::new("folder")), false)
                .output()
                .unwrap(),
            1,
        );
        assert!(to.0.join("out/folder").is_dir());
        assert_eq!(fs::read_dir(to.0.join("out")).unwrap().count(), 2);
    }
}
