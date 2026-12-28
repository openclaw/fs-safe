use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::AsFd;
use std::os::unix::fs::PermissionsExt;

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
    let (src_parent, dst_parent) = directory::open_parents(
        (src_root, src_path, src_name),
        (dst_root, dst_path, dst_name),
        mkdir,
    )?;
    let (source, metadata) = read::open_regular(src_parent.as_fd(), src_name, "copy")?;
    let mode = Mode::from_raw_mode(metadata.permissions().mode() as _);
    write::replace(dst_parent, dst_name, ".openclaw-copy-", |stage| {
        copy_payload(source, mode, stage)
    })
}

pub(super) fn copy_payload(source: File, mode: Mode, stage: File) -> io::Result<()> {
    let mut input = CopySource(source);
    write::fill_payload(stage, &mut input, Some(mode))?;
    write::close(input.0)
}
