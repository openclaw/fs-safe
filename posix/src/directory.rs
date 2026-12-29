use std::ffi::OsStr;
use std::io::{self, Write};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;

use fs_safe_posix::{is_child_basename, open_directory_component, open_root_directory};
use rustix::fs::{AtFlags, Dir, FileType, Mode};
use rustix::io::Errno;

pub(super) fn open_parent(
    root: &OsStr,
    path: &OsStr,
    name: &OsStr,
    mkdir: bool,
) -> io::Result<OwnedFd> {
    if !is_child_basename(name.as_bytes()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid basename",
        ));
    }
    walk(open_root_directory(root)?, path, mkdir)
}

pub(super) fn walk(mut dir: OwnedFd, path: &OsStr, create: bool) -> io::Result<OwnedFd> {
    let parts = path.as_bytes().split(|byte| *byte == b'/');
    if parts.clone().any(|part| part == b"..") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid parent directory: '..' is not allowed",
        ));
    }
    for part in parts.filter(|part| !part.is_empty() && *part != b".") {
        let name = OsStr::from_bytes(part);
        dir = match open_directory_component(dir.as_fd(), name) {
            Err(Errno::NOENT) if create => {
                match rustix::fs::mkdirat(&dir, name, Mode::from(0o777)) {
                    Ok(()) | Err(Errno::EXIST) => open_directory_component(dir.as_fd(), name)?,
                    Err(error) => return Err(error.into()),
                }
            }
            result => result?,
        };
    }
    Ok(dir)
}

fn write_name(out: &mut impl Write, name: &[u8]) -> io::Result<()> {
    out.write_all(b"\"")?;
    for chunk in name.utf8_chunks() {
        for unit in chunk.valid().encode_utf16() {
            match unit {
                0x22 => out.write_all(br#"\""#)?,
                0x5c => out.write_all(br"\\")?,
                0x08 => out.write_all(br"\b")?,
                0x0c => out.write_all(br"\f")?,
                0x0a => out.write_all(br"\n")?,
                0x0d => out.write_all(br"\r")?,
                0x09 => out.write_all(br"\t")?,
                0x20..=0x7e => out.write_all(&[unit as u8])?,
                _ => write!(out, "\\u{unit:04x}")?,
            }
        }
        for byte in chunk.invalid() {
            write!(out, "\\udc{byte:02x}")?;
        }
    }
    out.write_all(b"\"")
}

pub(super) fn list(directory: OwnedFd, out: &mut impl Write) -> io::Result<()> {
    let mut dir = Dir::new(directory)?;
    let mut json = vec![b'['];
    while let Some(entry) = dir.next() {
        let entry = entry?;
        let name = entry.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        let kind = match entry.file_type() {
            FileType::Unknown => {
                match rustix::fs::statat(dir.fd()?, name, AtFlags::SYMLINK_NOFOLLOW) {
                    Ok(stat) => FileType::from_raw_mode(stat.st_mode),
                    Err(Errno::NOENT) => FileType::Unknown,
                    Err(error) => return Err(error.into()),
                }
            }
            kind => kind,
        };
        if json.len() > 1 {
            json.extend_from_slice(b", ");
        }
        json.extend_from_slice(b"{\"name\": ");
        write_name(&mut json, name.to_bytes())?;
        write!(
            json,
            ", \"isDirectory\": {}, \"isFile\": {}}}",
            kind == FileType::Directory,
            kind == FileType::RegularFile
        )?;
    }
    json.extend_from_slice(b"]\n");
    out.write_all(&json)
}
