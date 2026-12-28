use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};

use fs_safe_posix::{
    create_staged_file, open_directory_component, open_same_mount_directory_component,
};
use rustix::fs::{self, AtFlags, FileType, Mode, OFlags, Stat};
use rustix::io::Errno;

use super::{copy, create, directory, read, remove, write};

const PAYLOAD: &str = "entry";

fn inspect(parent: BorrowedFd<'_>, name: &OsStr) -> io::Result<Stat> {
    Ok(fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?)
}

fn kind(stat: &Stat) -> FileType {
    FileType::from_raw_mode(stat.st_mode)
}

fn unsupported_entry() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "cross-device move requires a regular file, directory or symlink",
    )
}

fn verify_snapshot(actual: &Stat, expected: &Stat) -> io::Result<()> {
    if !directory::same_snapshot(actual, expected) {
        return Err(io::Error::other("source changed during cross-device move"));
    }
    Ok(())
}

fn same_entry(a: &Stat, b: &Stat) -> bool {
    a.st_dev == b.st_dev && a.st_ino == b.st_ino && kind(a) == kind(b)
}

fn verify_identity(actual: &Stat, expected: &Stat) -> io::Result<()> {
    if !same_entry(actual, expected) {
        return Err(io::Error::other("move entry identity changed"));
    }
    Ok(())
}

fn verify_name(parent: BorrowedFd<'_>, name: &OsStr, held: &Stat) -> io::Result<()> {
    verify_identity(&inspect(parent, name)?, held)
}

fn source_file(parent: BorrowedFd<'_>, name: &OsStr, expected: &Stat) -> io::Result<(File, Stat)> {
    let fd = fs_safe_posix::open_same_mount_read_component(parent, name).map_err(|error| {
        let cause = io::Error::from(error);
        io::Error::new(
            cause.kind(),
            format!("could not open same-mount source file: {cause}"),
        )
    })?;
    let pinned = fs::fstat(&fd)?;
    verify_snapshot(&pinned, expected)?;
    let (file, _) = read::admit_regular(File::from(fd), "cross-device move")?;
    Ok((file, pinned))
}

fn source_directory(parent: BorrowedFd<'_>, name: &OsStr, expected: &Stat) -> io::Result<OwnedFd> {
    let fd = open_same_mount_directory_component(parent, name).map_err(|error| {
        let cause = io::Error::from(error);
        io::Error::new(
            cause.kind(),
            format!("could not open source directory for same-mount descent: {cause}"),
        )
    })?;
    verify_snapshot(&fs::fstat(&fd)?, expected)?;
    Ok(fd)
}

fn copy_source_directory(
    parent: BorrowedFd<'_>,
    name: &OsStr,
    expected: &Stat,
    stage: &Stat,
) -> io::Result<OwnedFd> {
    if same_entry(expected, stage) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "cross-device move destination staging directory is inside the source tree",
        ));
    }
    source_directory(parent, name, expected)
}

fn move_file_mode(source: &Stat, stage: &Stat) -> io::Result<Mode> {
    let mode = Mode::from_raw_mode(source.st_mode);
    if mode.intersects(Mode::SUID | Mode::SGID)
        && (source.st_uid != stage.st_uid || source.st_gid != stage.st_gid)
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "cross-device move cannot preserve set-ID bits with different destination ownership",
        ));
    }
    Ok(mode)
}

fn copy_move_file((source, pinned): (File, Stat), stage: File) -> io::Result<()> {
    let mode = move_file_mode(&pinned, &fs::fstat(&stage)?)?;
    if !mode.intersects(Mode::SUID | Mode::SGID) {
        return copy::copy_payload(source, mode, stage);
    }
    // A filesystem may clear a set-ID bit on chmod without returning an error.
    copy::copy_payload(source, mode, stage.try_clone()?)?;
    if Mode::from_raw_mode(fs::fstat(&stage)?.st_mode) != mode {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "cross-device move could not preserve the source set-ID mode",
        ));
    }
    write::close(stage)
}

fn after_publication(step: &str, error: io::Error) -> io::Error {
    io::Error::new(
        error.kind(),
        format!(
            "move destination was published, but {step} failed: {error}. Inspect source and destination before retrying"
        ),
    )
}

fn sync_parents(source: BorrowedFd<'_>, destination: BorrowedFd<'_>) -> io::Result<()> {
    fs::fsync(destination).map_err(|e| after_publication("destination parent sync", e.into()))?;
    fs::fsync(source).map_err(|e| after_publication("source parent sync", e.into()))
}

struct Entry {
    name: OsString,
    expected: Stat,
    // Exclusive end of this directory's preorder range. Cleanup can revisit
    // exactly the copied entries without recursively consuming the Rust stack.
    subtree_end: usize,
}

struct CopyDirectory {
    source: OwnedFd,
    destination: OwnedFd,
    entries: std::vec::IntoIter<OsString>,
    index: usize,
}

impl CopyDirectory {
    fn new(source: OwnedFd, destination: OwnedFd, index: usize) -> io::Result<Self> {
        let entries = directory::child_names(source.as_fd())?.into_iter();
        Ok(Self {
            source,
            destination,
            entries,
            index,
        })
    }
}

fn copy_link(
    src: BorrowedFd<'_>,
    name: &OsStr,
    dst: BorrowedFd<'_>,
    target: &OsStr,
) -> io::Result<()> {
    let value = fs::readlinkat(src, name, Vec::new())?;
    Ok(fs::symlinkat(value.as_c_str(), dst, target)?)
}

fn cleanup_error(error: io::Error, result: io::Result<()>) -> io::Error {
    match result {
        Ok(()) => error,
        Err(cleanup) => io::Error::new(
            error.kind(),
            format!("{error}. Move stage cleanup failed: {cleanup}"),
        ),
    }
}

fn create_tree_directory(parent: BorrowedFd<'_>, name: &OsStr, mode: Mode) -> io::Result<OwnedFd> {
    fs::mkdirat(parent, name, mode)?;
    let created = inspect(parent, name)?;
    if !kind(&created).is_dir() {
        return Err(io::Error::other("move stage is no longer a directory"));
    }
    match open_directory_component(parent, name) {
        Ok(fd) => {
            verify_identity(&fs::fstat(&fd)?, &created)?;
            Ok(fd)
        }
        // The creation mode can deny its new owner read access. The entry is
        // still empty, so remove the recorded identity without reopening it.
        Err(error) => Err(cleanup_error(
            error.into(),
            remove::unlink_verified(parent, name, &created),
        )),
    }
}

fn copy_tree(
    source: OwnedFd,
    destination: OwnedFd,
    root: Entry,
    stage: &Stat,
) -> io::Result<Vec<Entry>> {
    let mut manifest = vec![root];
    let mut stack = vec![CopyDirectory::new(source, destination, 0)?];
    while let Some(frame) = stack.last_mut() {
        let Some(name) = frame.entries.next() else {
            manifest[frame.index].subtree_end = manifest.len();
            stack.pop();
            continue;
        };
        let src = frame.source.as_fd();
        let dst = frame.destination.as_fd();
        let expected = inspect(src, &name)?;
        let index = manifest.len();
        match kind(&expected) {
            FileType::Directory => {
                let child = copy_source_directory(src, &name, &expected, stage)?;
                let output =
                    create_tree_directory(dst, &name, Mode::from_raw_mode(expected.st_mode))?;
                stack.push(CopyDirectory::new(child, output, index)?);
            }
            FileType::Symlink => copy_link(src, &name, dst, &name)?,
            FileType::RegularFile => {
                let file = source_file(src, &name, &expected)?;
                let output = create_staged_file(dst, &name, OFlags::WRONLY)?;
                copy_move_file(file, File::from(output))?;
            }
            _ => return Err(unsupported_entry()),
        }
        manifest.push(Entry {
            name,
            expected,
            subtree_end: index + 1,
        });
    }
    Ok(manifest)
}

fn unlink_source(parent: BorrowedFd<'_>, name: &OsStr, expected: &Stat) -> io::Result<()> {
    verify_snapshot(&inspect(parent, name)?, expected)?;
    Ok(fs::unlinkat(parent, name, AtFlags::empty())?)
}

fn remove_copied(source: BorrowedFd<'_>, manifest: &[Entry]) -> io::Result<()> {
    let mut stack: Vec<(usize, OwnedFd)> = Vec::new();
    let mut index = 0;
    while index < manifest.len() || !stack.is_empty() {
        let mut parent = source;
        for (ancestor, fd) in &stack {
            let entry = &manifest[*ancestor];
            verify_name(parent, &entry.name, &entry.expected)?;
            parent = fd.as_fd();
        }
        if stack
            .last()
            .is_some_and(|(at, _)| manifest[*at].subtree_end == index)
        {
            let (at, _held) = stack.pop().unwrap();
            let containing = stack.last().map_or(source, |(_, fd)| fd.as_fd());
            let entry = &manifest[at];
            verify_name(containing, &entry.name, &entry.expected)?;
            fs::unlinkat(containing, &entry.name, AtFlags::REMOVEDIR)?;
            continue;
        }
        let entry = &manifest[index];
        if kind(&entry.expected).is_dir() {
            let child = source_directory(parent, &entry.name, &entry.expected)?;
            stack.push((index, child));
        } else {
            unlink_source(parent, &entry.name, &entry.expected)?;
        }
        index += 1;
    }
    Ok(())
}

fn publish_file(
    src: BorrowedFd<'_>,
    name: &OsStr,
    dst: BorrowedFd<'_>,
    target: &OsStr,
    expected: &Stat,
) -> io::Result<()> {
    let file = source_file(src, name, expected)?;
    let pin = write::publish(dst, target, ".openclaw-write-", |stage| {
        copy_move_file(file, stage)
    })?;
    if !write::matches_file(dst, target, &pin)
        .map_err(|e| after_publication("destination identity check", e))?
    {
        return Err(after_publication(
            "destination identity check",
            io::Error::other("published file differs from the staged file"),
        ));
    }
    write::close(pin).map_err(|e| after_publication("stage descriptor close", e))
}

fn discard_stage(
    parent: BorrowedFd<'_>,
    name: &str,
    dir: BorrowedFd<'_>,
    payload_is_tree: bool,
) -> io::Result<()> {
    verify_name(parent, name.as_ref(), &fs::fstat(dir)?)?;
    match fs::statat(dir, PAYLOAD, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(_) if payload_is_tree => remove::remove_at(dir, PAYLOAD.as_ref(), true)?,
        Ok(_) => fs::unlinkat(dir, PAYLOAD, AtFlags::empty())?,
        Err(Errno::NOENT) => {}
        Err(error) => return Err(error.into()),
    }
    remove_empty_stage(parent, name, dir)
}

fn remove_empty_stage(parent: BorrowedFd<'_>, name: &str, dir: BorrowedFd<'_>) -> io::Result<()> {
    verify_name(parent, name.as_ref(), &fs::fstat(dir)?)?;
    Ok(fs::unlinkat(parent, name, AtFlags::REMOVEDIR)?)
}

// A directory without owner write permission may be renamed within its parent,
// but moving it out of the private wrapper can require permission to update "..".
fn publish_directory(
    dir: BorrowedFd<'_>,
    payload: BorrowedFd<'_>,
    dst: BorrowedFd<'_>,
    target: &OsStr,
    zero_mode: bool,
) -> io::Result<()> {
    let held = fs::fstat(payload)?;
    verify_name(dir, PAYLOAD.as_ref(), &held)?;
    let mode = if zero_mode {
        Mode::empty()
    } else {
        Mode::from_raw_mode(held.st_mode)
    };
    if mode.contains(Mode::WUSR) {
        return Ok(fs::renameat(dir, PAYLOAD, dst, target)?);
    }
    let (slot, placeholder) = create::create_directory(dst, target, ".openclaw-move-")?;
    let mut transferred = false;
    let publication = (|| -> io::Result<()> {
        fs::fchmod(payload, Mode::from(0o700))?;
        verify_name(dst, slot.as_ref(), &fs::fstat(&placeholder)?)?;
        verify_name(dir, PAYLOAD.as_ref(), &held)?;
        fs::renameat(dir, PAYLOAD, dst, slot.as_str())?;
        transferred = true;
        fs::fchmod(payload, mode)?;
        if Mode::from_raw_mode(fs::fstat(payload)?.st_mode) != mode {
            return Err(io::Error::other(
                "could not restore the staged directory mode",
            ));
        }
        verify_name(dst, slot.as_ref(), &held)?;
        Ok(fs::renameat(dst, slot.as_str(), dst, target)?)
    })();
    if let Err(error) = publication {
        if transferred {
            verify_name(dst, slot.as_ref(), &held)?;
            fs::fchmod(payload, Mode::from(0o700))?;
            remove::remove_at(dst, slot.as_ref(), true)?;
        } else {
            remove_empty_stage(dst, &slot, placeholder.as_fd())?;
        }
        return Err(error);
    }
    Ok(())
}

fn publish_directory_or_link(
    src: BorrowedFd<'_>,
    name: &OsStr,
    dst: BorrowedFd<'_>,
    target: &OsStr,
    expected: Stat,
) -> io::Result<Vec<Entry>> {
    let is_directory = kind(&expected).is_dir();
    let source = if is_directory {
        Some(source_directory(src, name, &expected)?)
    } else {
        None
    };
    let (stage, dir) = create::create_directory(dst, target, ".openclaw-move-")?;
    let publication = (|| -> io::Result<_> {
        let root = Entry {
            name: name.to_owned(),
            expected,
            subtree_end: 1,
        };
        let (manifest, held) = if let Some(source) = source {
            let mode = Mode::from_raw_mode(root.expected.st_mode);
            let payload = create_tree_directory(
                dir.as_fd(),
                PAYLOAD.as_ref(),
                if mode.is_empty() {
                    Mode::from(0o700)
                } else {
                    mode
                },
            )?;
            let manifest = copy_tree(source, payload.try_clone()?, root, &fs::fstat(&dir)?)?;
            (manifest, Some(payload))
        } else {
            copy_link(src, name, dir.as_fd(), PAYLOAD.as_ref())?;
            (vec![root], None)
        };
        verify_name(dst, stage.as_ref(), &fs::fstat(&dir)?)?;
        let payload = inspect(dir.as_fd(), PAYLOAD.as_ref())?;
        if let Some(fd) = &held {
            let zero_mode = Mode::from_raw_mode(manifest[0].expected.st_mode).is_empty();
            publish_directory(dir.as_fd(), fd.as_fd(), dst, target, zero_mode)?;
        } else {
            fs::renameat(&dir, PAYLOAD, dst, target)?;
        }
        Ok((manifest, held, payload))
    })();
    let (manifest, _pin, published) = match publication {
        Ok(value) => value,
        Err(error) => {
            return Err(cleanup_error(
                error,
                discard_stage(dst, &stage, dir.as_fd(), is_directory),
            ));
        }
    };
    let settlement = verify_name(dst, target, &published);
    let cleanup = remove_empty_stage(dst, &stage, dir.as_fd());
    settlement.map_err(|e| after_publication("destination settlement", e))?;
    cleanup.map_err(|e| after_publication("stage cleanup", e))?;
    Ok(manifest)
}

pub(super) fn run(
    source: (&OsStr, &OsStr, &OsStr),
    destination: (&OsStr, &OsStr, &OsStr),
    mkdir: bool,
) -> io::Result<()> {
    let (src, dst) = directory::open_parents(source, destination, mkdir)?;
    let (name, target) = (source.2, destination.2);
    match fs::renameat(&src, name, &dst, target) {
        Ok(()) => sync_parents(src.as_fd(), dst.as_fd()),
        Err(Errno::XDEV) => cross_device(src.as_fd(), name, dst.as_fd(), target),
        Err(error) => Err(error.into()),
    }
}

fn cross_device(
    src: BorrowedFd<'_>,
    name: &OsStr,
    dst: BorrowedFd<'_>,
    target: &OsStr,
) -> io::Result<()> {
    let expected = inspect(src, name)?;
    match fs::statat(dst, target, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(named) if same_entry(&expected, &named) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "cross-device move source and destination refer to the same entry",
            ));
        }
        Ok(_) | Err(Errno::NOENT) => {}
        Err(error) => return Err(error.into()),
    }
    let manifest = match kind(&expected) {
        FileType::Directory | FileType::Symlink => {
            publish_directory_or_link(src, name, dst, target, expected)?
        }
        FileType::RegularFile => {
            publish_file(src, name, dst, target, &expected)?;
            vec![Entry {
                name: name.to_owned(),
                expected,
                subtree_end: 1,
            }]
        }
        _ => return Err(unsupported_entry()),
    };
    settle_fallback(src, dst, &manifest)
}

fn settle_fallback(src: BorrowedFd<'_>, dst: BorrowedFd<'_>, manifest: &[Entry]) -> io::Result<()> {
    fs::fsync(dst).map_err(|e| after_publication("destination parent sync", e.into()))?;
    remove_copied(src, manifest).map_err(|e| after_publication("source cleanup", e))?;
    fs::fsync(src).map_err(|e| after_publication("source parent sync", e.into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Fixture;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn move_modes_preserve_special_bits_only_for_matching_ownership() {
        let fixture = Fixture::new();
        let file = File::create(fixture.0.join("ordinary")).unwrap();
        let stage = fs::fstat(file).unwrap();
        for bits in [0o640, 0o4640, 0o2640, 0o6640] {
            for (change_owner, change_group) in [(false, false), (true, false), (false, true)] {
                let mut source = stage;
                source.st_mode = (source.st_mode & !0o7777) | bits;
                source.st_uid = source.st_uid.wrapping_add(u32::from(change_owner));
                source.st_gid = source.st_gid.wrapping_add(u32::from(change_group));
                let result = move_file_mode(&source, &stage);
                if bits & 0o6000 != 0 && (change_owner || change_group) {
                    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
                } else {
                    assert_eq!(result.unwrap(), Mode::from_raw_mode(bits));
                }
            }
        }
    }

    #[test]
    fn directory_admission_excludes_the_retained_staging_identity() {
        let fixture = Fixture::new();
        let parent = fs_safe_posix::open_root_directory(fixture.0.as_os_str()).unwrap();
        let dir = |name: &str| {
            std::fs::create_dir(fixture.0.join(name)).unwrap();
            open_directory_component(parent.as_fd(), name.as_ref()).unwrap()
        };
        let stage = dir("stage");
        let source = dir("source");
        let held = fs::fstat(&stage).unwrap();
        let child = copy_source_directory(
            parent.as_fd(),
            "source".as_ref(),
            &fs::fstat(source).unwrap(),
            &held,
        )
        .unwrap();
        assert!(!same_entry(&fs::fstat(child).unwrap(), &held));
        let error =
            copy_source_directory(parent.as_fd(), "stage".as_ref(), &held, &held).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(error.to_string().contains("staging directory"));
    }

    #[test]
    fn fallback_refuses_identical_entries_before_staging() {
        let fixture = Fixture::new();
        let parent = fs_safe_posix::open_root_directory(fixture.0.as_os_str()).unwrap();
        let name = OsStr::new("report");
        std::fs::write(fixture.0.join(name), b"unchanged").unwrap();
        let original = inspect(parent.as_fd(), name).unwrap();
        let error = cross_device(parent.as_fd(), name, parent.as_fd(), name).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(error.to_string().contains("same entry"));
        assert!(directory::same_snapshot(
            &original,
            &inspect(parent.as_fd(), name).unwrap()
        ));
        assert_eq!(std::fs::read(fixture.0.join(name)).unwrap(), b"unchanged");
        assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 1);
    }

    #[test]
    fn newly_created_directory_is_removed_if_its_mode_prevents_opening() {
        // SAFETY: geteuid reads the current effective user ID.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let fixture = Fixture::new();
        let parent = fs_safe_posix::open_root_directory(fixture.0.as_os_str()).unwrap();
        let error =
            create_tree_directory(parent.as_fd(), "entry".as_ref(), Mode::from(0o300)).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::EACCES));
        assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 0);
    }

    #[test]
    fn failed_destination_sync_retains_the_source() {
        let fixture = Fixture::new();
        let src = fs_safe_posix::open_root_directory(fixture.0.as_os_str()).unwrap();
        let name = OsStr::new("source");
        std::fs::write(fixture.0.join(name), b"retain").unwrap();
        let entry = Entry {
            name: name.to_owned(),
            expected: inspect(src.as_fd(), name).unwrap(),
            subtree_end: 1,
        };
        let (unsyncable, _peer) = std::os::unix::net::UnixStream::pair().unwrap();
        let err = settle_fallback(src.as_fd(), unsyncable.as_fd(), &[entry]).unwrap_err();
        assert!(err.to_string().contains("destination parent sync"));
        assert_eq!(std::fs::read(fixture.0.join(name)).unwrap(), b"retain");
    }

    #[test]
    fn fallback_publishes_empty_read_only_directories_with_their_effective_mode() {
        let source = Fixture::new();
        let destination = Fixture::new();
        let src = fs_safe_posix::open_root_directory(source.0.as_os_str()).unwrap();
        let dst = fs_safe_posix::open_root_directory(destination.0.as_os_str()).unwrap();
        for (name, mode) in [("readable", 0o555), ("owner", 0o400)] {
            use std::os::unix::fs::DirBuilderExt;
            let reference = destination.0.join("reference");
            std::fs::DirBuilder::new()
                .mode(mode)
                .create(&reference)
                .unwrap();
            let effective = std::fs::metadata(&reference).unwrap().permissions().mode() & 0o7777;
            std::fs::remove_dir(reference).unwrap();
            let entry = source.0.join(name);
            std::fs::create_dir(&entry).unwrap();
            std::fs::set_permissions(&entry, std::fs::Permissions::from_mode(mode)).unwrap();
            let result = cross_device(src.as_fd(), name.as_ref(), dst.as_fd(), name.as_ref());
            if entry.exists() {
                std::fs::set_permissions(&entry, std::fs::Permissions::from_mode(0o700)).unwrap();
            }
            result.unwrap();
            let installed = destination.0.join(name);
            let actual = std::fs::metadata(&installed).unwrap().permissions().mode() & 0o7777;
            std::fs::set_permissions(&installed, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(actual, effective);
            assert!(!entry.exists());
        }
    }

    #[test]
    fn fallback_preserves_file_modes_links_and_nested_contents() {
        let source = Fixture::new();
        let destination = Fixture::new();
        let src = fs_safe_posix::open_root_directory(source.0.as_os_str()).unwrap();
        let dst = fs_safe_posix::open_root_directory(destination.0.as_os_str()).unwrap();
        let call =
            |name: &str| cross_device(src.as_fd(), name.as_ref(), dst.as_fd(), name.as_ref());
        std::fs::write(source.0.join("file"), b"full").unwrap();
        std::fs::set_permissions(
            source.0.join("file"),
            std::fs::Permissions::from_mode(0o654),
        )
        .unwrap();
        std::fs::write(destination.0.join("file"), b"prior").unwrap();
        call("file").unwrap();
        assert_eq!(std::fs::read(destination.0.join("file")).unwrap(), b"full");
        assert_eq!(
            std::fs::metadata(destination.0.join("file"))
                .unwrap()
                .permissions()
                .mode()
                & 0o7777,
            0o654
        );

        std::os::unix::fs::symlink("literal", source.0.join("link")).unwrap();
        call("link").unwrap();
        assert_eq!(
            std::fs::read_link(destination.0.join("link")).unwrap(),
            std::path::Path::new("literal")
        );
        std::fs::create_dir_all(source.0.join("tree/first/second")).unwrap();
        std::fs::write(source.0.join("tree/first/file"), b"nested").unwrap();
        std::fs::create_dir(source.0.join("tree/last")).unwrap();
        call("tree").unwrap();
        assert!(destination.0.join("tree/first/second").is_dir());
        assert!(destination.0.join("tree/last").is_dir());
        assert_eq!(
            std::fs::read(destination.0.join("tree/first/file")).unwrap(),
            b"nested"
        );
        assert_eq!(std::fs::read_dir(&source.0).unwrap().count(), 0);
    }
}
