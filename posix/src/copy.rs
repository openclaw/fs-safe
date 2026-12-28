use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::AsFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;

use fs_safe_posix::{is_child_basename, open_root_directory};
use rustix::fs::Mode;

use super::{directory, read, write};

// Keep guest copy on read(2): a Linux copy_file_range zero after partial
// progress can leave readable bytes. Only the source read establishes EOF.
struct CopySource(File);

impl Read for CopySource {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.read(buf)
    }
}

pub(super) fn run(
    (src_root, src_path, src_name): (&OsStr, &OsStr, &OsStr),
    (dst_root, dst_path, dst_name): (&OsStr, &OsStr, &OsStr),
    mkdir: bool,
) -> io::Result<()> {
    if !is_child_basename(src_name.as_bytes()) || !is_child_basename(dst_name.as_bytes()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid basename",
        ));
    }
    let src_root = open_root_directory(src_root)?;
    let dst_root = open_root_directory(dst_root)?;
    let src_parent = directory::walk(src_root, src_path, false)?;
    let dst_parent = directory::walk(dst_root, dst_path, mkdir)?;
    let (source, metadata) = read::open_regular(src_parent.as_fd(), src_name, "copy")?;
    let mode = Mode::from_raw_mode(metadata.permissions().mode() as _);
    write::replace(dst_parent, dst_name, ".openclaw-copy-", |stage| {
        let mut input = CopySource(source);
        write::fill_payload(stage, &mut input, Some(mode))?;
        write::close(input.0)
    })
}
