use crate::tar_pax::{LocalPax, parse_local_pax};
use std::io::{self, Read};

pub const INVALID_HEADER: &str = "archive-header-invalid";
pub const META_LIMIT: &str = "archive-meta-entry-size-exceeds-limit";
pub const DECODED_LIMIT: &str = "archive-decoded-size-exceeds-limit";
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub const INVALID_GNU_PATH: &str = "archive-gnu-path-invalid";
pub const MANIFEST_LIMIT: &str = "archive-manifest-size-exceeds-limit";
pub const MAX_MANIFEST_BYTES: u64 = 64 * 1024 * 1024;

pub fn charge_manifest_path(total: &mut u64, path: &str, limit: u64) -> io::Result<()> {
    let cost = (path.len() as u64).checked_mul(2).and_then(|bytes| bytes.checked_add(64));
    *total = cost.and_then(|cost| total.checked_add(cost)).filter(|sum| *sum <= limit)
        .ok_or_else(|| io::Error::other(MANIFEST_LIMIT))?;
    Ok(())
}

#[derive(Clone, Copy)]
pub struct TarMeterLimits {
    pub windows_paths: bool,
    pub max_entries: usize,
    pub max_meta_entry_bytes: u64,
    pub max_decoded_bytes: u64,
    pub max_manifest_bytes: u64,
}

impl TarMeterLimits {
    pub fn from_js(
        entries: f64,
        metadata: f64,
        decoded: f64,
        manifest: f64,
        windows_paths: bool,
    ) -> Result<Self, &'static str> {
        fn limit(value: f64, maximum: u64, field: &'static str) -> Result<u64, &'static str> {
            // Check first: min would hide NaN and integer casts saturate.
            if !value.is_finite() || value < 0.0 {
                return Err(field);
            }
            Ok(value.min(maximum as f64) as u64)
        }

        Ok(Self {
            windows_paths,
            max_entries: limit(entries, u32::MAX as u64, "maxEntries")? as usize,
            max_meta_entry_bytes: limit(metadata, MAX_SAFE_INTEGER, "maxMetaEntryBytes")?,
            max_decoded_bytes: limit(decoded, MAX_SAFE_INTEGER, "maxDecodedBytes")?,
            max_manifest_bytes: limit(manifest, MAX_MANIFEST_BYTES, "maxManifestBytes")?,
        })
    }
}

enum MeterState {
    Header,
    Eof,
    Data {
        remaining: u64,
    },
    Metadata {
        kind: u8,
        body: Vec<u8>,
        used: usize,
        padding: u64,
    },
    SparseHeader {
        meta_bytes: u64,
    },
}

/// One admitted identity and decoded payload range, independent of executor.
#[derive(Debug, Clone)]
pub struct TarMember {
    pub path: String,
    pub entry_type: u8,
    pub size: u64,
    pub mode: u32,
    pub offset: u64,
}

impl TarMember {
    pub fn kind(&self) -> &'static str {
        match self.entry_type {
            0 | b'0' | b'7' => "file",
            b'5' | b'D' => "directory",
            b'1' => "hardlink", b'2' => "symlink",
            b'3' | b'4' | b'6' => "blocked",
            _ => "other",
        }
    }
}

// A push consumes at most one framing boundary and emits at most one member.
pub struct TarMetadataMeter<R> {
    inner: R,
    limits: TarMeterLimits,
    entries: usize,
    remaining_decoded_bytes: u64,
    state: MeterState,
    block: [u8; 512],
    block_len: usize,
    pending_pax: Option<LocalPax>,
    pending_gnu: [bool; 2],
    pending_gnu_path: Option<String>,
    manifest_bytes: u64,
    zero_blocks: u8,
    offset: u64,
    member: Option<TarMember>,
}

impl<R> TarMetadataMeter<R> {
    pub fn new(inner: R, limits: TarMeterLimits) -> Self {
        Self {
            inner,
            limits,
            entries: 0,
            remaining_decoded_bytes: limits.max_decoded_bytes,
            state: MeterState::Header,
            block: [0; 512],
            block_len: 0,
            pending_pax: None,
            pending_gnu: [false; 2],
            pending_gnu_path: None,
            manifest_bytes: 0,
            zero_blocks: 0,
            offset: 0,
            member: None,
        }
    }

    fn invalid(message: &str) -> io::Error {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{INVALID_HEADER}: {message}"),
        )
    }

    fn meta_limit() -> io::Error {
        io::Error::new(io::ErrorKind::InvalidData, META_LIMIT)
    }

    fn validate_gnu_body(body: &[u8], kind: u8, windows: bool) -> io::Result<&str> {
        let value = body.strip_suffix(&[0]).unwrap_or(body);
        if value.is_empty() || value.contains(&0) {
            return Err(Self::invalid("empty GNU name or embedded NUL"));
        }
        let name = std::str::from_utf8(value)
            .map_err(|_| Self::invalid("GNU name is not valid UTF-8"))?;
        if kind == b'L' {
            crate::tar_path::validate_path(name, windows)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, INVALID_GNU_PATH))?;
        }
        Ok(name)
    }

    fn validate_checksum(&self) -> io::Result<()> {
        let field = &self.block[148..156];
        let end = field.iter().position(|byte| *byte == 0).unwrap_or(field.len());
        let text = std::str::from_utf8(&field[..end]).unwrap_or("").trim_matches(' ');
        let sum: u64 = self.block.iter().enumerate()
            .map(|(index, byte)| if (148..156).contains(&index) { 32 } else { *byte as u64 }).sum();
        if text.is_empty() || !text.bytes().all(|byte| (b'0'..=b'7').contains(&byte))
            || !matches!(field[7], 0 | b' ')
            || field[end..].iter().any(|byte| *byte != 0 && *byte != b' ')
            || u64::from_str_radix(text, 8).ok() != Some(sum)
        {
            return Err(Self::invalid("checksum failure"));
        }
        Ok(())
    }

    fn count_member(&mut self) -> io::Result<()> {
        if self.entries >= self.limits.max_entries {
            return Err(io::Error::other("archive-entry-count-exceeds-limit"));
        }
        self.entries += 1;
        Ok(())
    }

    fn padded_size(size: u64) -> io::Result<u64> {
        let padded = size.checked_add(511)
            .map(|value| value / 512 * 512)
            .ok_or_else(|| Self::invalid("entry size overflows TAR padding"))?;
        if padded > MAX_SAFE_INTEGER {
            return Err(Self::invalid("entry padding exceeds the safe integer range"));
        }
        Ok(padded)
    }

    fn parse_size(field: &[u8; 12]) -> io::Result<u64> {
        if field[0] & 0x80 != 0 {
            if field[0] != 0x80 || field[1..4].iter().any(|byte| *byte != 0) {
                return Err(Self::invalid("base-256 size is negative or overflows u64"));
            }
            let mut value = 0_u64;
            for byte in &field[4..] {
                value = value
                    .checked_shl(8)
                    .ok_or_else(|| Self::invalid("base-256 size overflow"))?;
                value |= *byte as u64;
            }
            if value > MAX_SAFE_INTEGER {
                return Err(Self::invalid("base-256 size exceeds the safe integer range"));
            }
            return Ok(value);
        }
        let end = field
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(field.len());
        if field[end..].iter().any(|byte| *byte != 0 && *byte != b' ') {
            return Err(Self::invalid("size has non-padding bytes after NUL"));
        }
        let text = std::str::from_utf8(&field[..end])
            .map_err(|_| Self::invalid("size is not ASCII octal"))?
            .trim_matches(' ');
        if text.is_empty() || !text.bytes().all(|byte| (b'0'..=b'7').contains(&byte)) {
            return Err(Self::invalid("size is not valid octal"));
        }
        let value = u64::from_str_radix(text, 8).map_err(|_| Self::invalid("octal size overflow"))?;
        if value > MAX_SAFE_INTEGER {
            return Err(Self::invalid("octal size exceeds the safe integer range"));
        }
        Ok(value)
    }

    fn finish_header(&mut self) -> io::Result<()> {
        if self.block.iter().all(|byte| *byte == 0) {
            if self.pending_pax.is_some() {
                return Err(Self::invalid("dangling PAX metadata"));
            }
            if self.pending_gnu.iter().any(|pending| *pending) {
                return Err(Self::invalid("dangling GNU metadata"));
            }
            self.zero_blocks += 1;
            self.state = if self.zero_blocks == 2 { MeterState::Eof } else { MeterState::Header };
            self.block_len = 0;
            return Ok(());
        }
        if self.zero_blocks != 0 {
            return Err(Self::invalid("nonzero header after one TAR zero block"));
        }
        self.validate_checksum()?;
        crate::tar_path::validate_header_fields(&self.block)?;
        let name_end = self.block[..100]
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(100);
        if name_end == 0 {
            return Err(Self::invalid("entry path is empty"));
        }
        if !matches!(self.block[156], b'5' | b'D') && self.block[..name_end].last() == Some(&b'/') {
            return Err(Self::invalid(
                "non-directory entry path ends with a separator",
            ));
        }
        let mut size = Self::parse_size(self.block[124..136].try_into().unwrap())?;
        Self::padded_size(size)?;
        let entry_type = self.block[156];
        // Directory/link headers cannot carry bodies; PAX/GNU metadata can.
        if matches!(entry_type, b'1' | b'2' | b'5') && size != 0 {
            return Err(Self::invalid("directory or link has a nonzero body size"));
        }
        if matches!(entry_type, b'x' | b'g' | b'L' | b'K' | b'X' | b'N')
            && size > self.limits.max_meta_entry_bytes
        {
            return Err(Self::meta_limit());
        }
        if matches!(entry_type, b'g' | b'X' | b'N') {
            return Err(Self::invalid(
                "global/old PAX and old GNU metadata are not supported",
            ));
        }
        if matches!(entry_type, b'x' | b'L' | b'K') {
            let gnu_index = usize::from(entry_type == b'K');
            let repeated_or_mixed = if entry_type == b'x' {
                self.pending_gnu.iter().any(|pending| *pending)
            } else {
                self.pending_gnu[gnu_index]
            };
            if self.pending_pax.is_some() || repeated_or_mixed || size == 0 {
                return Err(Self::invalid("empty, repeated or mixed PAX/GNU metadata"));
            }
            let magic = &self.block[257..265];
            if magic != b"ustar\x0000" && magic != b"ustar  \0" {
                return Err(Self::invalid("unrecognized PAX/GNU header format"));
            }
            let padded = Self::padded_size(size)?;
            let length = usize::try_from(size).map_err(|_| Self::meta_limit())?;
            let mut body = Vec::new();
            body.try_reserve_exact(length)
                .map_err(|_| Self::meta_limit())?;
            body.resize(length, 0);
            if entry_type != b'x' {
                self.pending_gnu[gnu_index] = true;
            }
            self.state = MeterState::Metadata {
                kind: entry_type,
                body,
                used: 0,
                padding: padded - size,
            };
            self.block_len = 0;
            return Ok(());
        }
        // Preserve sparse extension metering before reporting unsupported PAX.
        if entry_type != b'S'
            && let Some(pax) = &self.pending_pax
        {
            size = pax.member_size(entry_type, size, &self.block[..name_end])?;
        }
        let padded = Self::padded_size(size)?;
        self.state = if entry_type == b'S' {
            match self.block[482] {
                0 => return Err(Self::invalid("GNU sparse entries are not supported")),
                1 => MeterState::SparseHeader {
                    meta_bytes: 0,
                },
                _ => return Err(Self::invalid("GNU sparse extension flag is not 0 or 1")),
            }
        } else {
            self.count_member()?;
            if self.pending_gnu_path.as_ref().is_some_and(|path| path.ends_with(['/', '\\']))
                && !matches!(entry_type, b'5' | b'D')
            {
                return Err(Self::invalid("GNU effective non-directory path ends with a separator"));
            }
            let raw_path = crate::tar_path::validate_member(&self.block, self.limits.windows_paths)?;
            let override_path = self.pending_pax.as_ref().and_then(|pax| pax.path.as_deref())
                .or(self.pending_gnu_path.as_deref());
            if let Some(path) = override_path {
                crate::tar_path::validate_path(path, self.limits.windows_paths)?;
            }
            charge_manifest_path(&mut self.manifest_bytes, override_path.unwrap_or(&raw_path), self.limits.max_manifest_bytes)?;
            self.member = Some(TarMember {
                // validate_member already admitted the complete owned raw path.
                path: override_path.map_or(raw_path, str::to_owned), entry_type, size,
                mode: crate::tar_mode::manifest_mode(&self.block, matches!(entry_type, b'5' | b'D')),
                offset: self.offset,
            });
            self.pending_pax = None;
            self.pending_gnu = [false; 2];
            self.pending_gnu_path = None;
            MeterState::Data { remaining: padded }
        };
        self.block_len = 0;
        if matches!(self.state, MeterState::Data { remaining: 0 }) {
            self.state = MeterState::Header;
        }
        Ok(())
    }

    fn finish_sparse_header(&mut self, meta_bytes: u64) -> io::Result<()> {
        let metered = meta_bytes.checked_add(512).ok_or_else(Self::meta_limit)?;
        if metered > self.limits.max_meta_entry_bytes {
            return Err(Self::meta_limit());
        }
        self.state = match self.block[504] {
            0 => return Err(Self::invalid("GNU sparse entries are not supported")),
            1 => MeterState::SparseHeader {
                meta_bytes: metered,
            },
            _ => return Err(Self::invalid("GNU sparse extension flag is not 0 or 1")),
        };
        self.block_len = 0;
        Ok(())
    }

    fn meter(&mut self, bytes: &[u8]) -> io::Result<()> {
        let mut offset = 0;
        while offset < bytes.len() {
            match self.state {
                MeterState::Eof => {
                    if bytes[offset..].iter().any(|byte| *byte != 0) {
                        return Err(Self::invalid("nonzero data after TAR EOF"));
                    }
                    return Ok(());
                }
                MeterState::Metadata {
                    kind,
                    ref mut body,
                    ref mut used,
                    padding,
                } => {
                    let take = (body.len() - *used).min(bytes.len() - offset);
                    body[*used..*used + take].copy_from_slice(&bytes[offset..offset + take]);
                    *used += take;
                    offset += take;
                    if *used == body.len() {
                        if kind == b'x' {
                            self.pending_pax = Some(parse_local_pax(body)?);
                        } else {
                            let name = Self::validate_gnu_body(body, kind, self.limits.windows_paths)?;
                            if kind == b'L' { self.pending_gnu_path = Some(name.to_owned()); }
                        }
                        self.state = if padding == 0 {
                            MeterState::Header
                        } else {
                            MeterState::Data { remaining: padding }
                        };
                    }
                }
                MeterState::Header => {
                    let take = (512 - self.block_len).min(bytes.len() - offset);
                    self.block[self.block_len..self.block_len + take]
                        .copy_from_slice(&bytes[offset..offset + take]);
                    self.block_len += take;
                    offset += take;
                    if self.block_len == 512 {
                        self.finish_header()?;
                    }
                }
                MeterState::Data { remaining } => {
                    let take = remaining.min((bytes.len() - offset) as u64);
                    offset += take as usize;
                    let remaining = remaining - take;
                    self.state = if remaining == 0 {
                        MeterState::Header
                    } else {
                        MeterState::Data { remaining }
                    };
                }
                MeterState::SparseHeader {
                    meta_bytes,
                } => {
                    let take = (512 - self.block_len).min(bytes.len() - offset);
                    self.block[self.block_len..self.block_len + take]
                        .copy_from_slice(&bytes[offset..offset + take]);
                    self.block_len += take;
                    offset += take;
                    if self.block_len == 512 {
                        self.finish_sparse_header(meta_bytes)?;
                    }
                }
            }
        }
        Ok(())
    }

    pub fn finish(&self) -> io::Result<()> {
        if self.pending_pax.is_some() {
            return Err(Self::invalid("dangling PAX metadata"));
        }
        if self.pending_gnu.iter().any(|pending| *pending) {
            return Err(Self::invalid("dangling GNU metadata"));
        }
        match self.state {
            MeterState::Eof => Ok(()),
            MeterState::Header if self.block_len == 0 => Err(Self::invalid("missing two-block TAR EOF")),
            MeterState::Header => Err(Self::invalid("truncated TAR header")),
            MeterState::Data { .. } => Err(Self::invalid("truncated TAR entry data")),
            MeterState::Metadata { .. } => Err(Self::invalid("truncated PAX/GNU metadata")),
            MeterState::SparseHeader { .. } => Err(Self::invalid("truncated GNU sparse header")),
        }
    }
}

impl<R> TarMetadataMeter<R> {
    pub fn take_member(&mut self) -> Option<TarMember> { self.member.take() }

    pub fn boundary(&self) -> usize {
        let boundary = match &self.state {
            MeterState::Header | MeterState::SparseHeader { .. } => 512 - self.block_len,
            MeterState::Metadata { body, used, .. } => body.len() - used,
            MeterState::Data { remaining } => (*remaining).min(65536) as usize,
            MeterState::Eof => 65536,
        };
        boundary.min(65536).min(self.remaining_decoded_bytes.clamp(1, 65536) as usize)
    }

    /// Consume only the next boundary. The caller drains the event before pushing again.
    pub fn push(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let length = bytes.len().min(self.boundary());
        let bytes = &bytes[..length];
        if length as u64 > self.remaining_decoded_bytes {
            if matches!(self.state, MeterState::Eof) && bytes[0] != 0 {
                return Err(Self::invalid("nonzero data after TAR EOF"));
            }
            return Err(io::Error::other(DECODED_LIMIT));
        }
        self.offset += length as u64;
        self.meter(bytes)?;
        self.remaining_decoded_bytes -= length as u64;
        Ok(length)
    }
}

impl<R: Read> Read for TarMetadataMeter<R> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if output.is_empty() { return Ok(0); }
        let length = output.len().min(self.boundary());
        let read = self.inner.read(&mut output[..length])?;
        if read == 0 { self.finish()?; return Ok(0); }
        self.push(&output[..read])
    }
}

#[cfg(test)]
#[path = "tar_meter_tests.rs"]
mod pax_tests;

#[cfg(test)]
mod tests {
    use std::io::{Cursor, Read};

    use super::*;

    fn header(entry_type: u8, size: u64, base_256: bool) -> [u8; 512] {
        let mut header = [0_u8; 512];
        header[0] = b'x';
        header[156] = entry_type;
        header[257..265].copy_from_slice(b"ustar\x0000");
        if base_256 {
            header[124] = 0x80;
            header[128..136].copy_from_slice(&size.to_be_bytes());
        } else {
            let encoded = format!("{:011o}\0", size);
            header[124..136].copy_from_slice(encoded.as_bytes());
        }
        pax_tests::checksum(&mut header);
        header
    }

    fn consume(bytes: Vec<u8>, limit: u64) -> io::Result<Vec<u8>> {
        let mut output = Vec::new();
        TarMetadataMeter::new(Cursor::new(bytes), pax_tests::test_limits(limit)).read_to_end(&mut output)?;
        Ok(output)
    }

    #[test]
    fn meters_octal_and_base_256_metadata_before_forwarding() {
        for base_256 in [false, true] {
            let bytes = [header(b'x', 513, base_256).as_slice(), &vec![0; 1024]].concat();
            let error = consume(bytes, 512).unwrap_err();
            assert!(error.to_string().contains(META_LIMIT));
        }
    }

    #[test]
    fn rejects_malformed_in_limit_pax() {
        let bytes = [header(b'x', 8, false).as_slice(), &vec![0; 512]].concat();
        let error = consume(bytes, 1024).unwrap_err();
        assert!(error.to_string().contains(INVALID_HEADER));
        assert!(error.to_string().contains("PAX metadata"));
    }

    #[test]
    fn meters_chained_sparse_extension_blocks() {
        let mut main = header(b'S', 0, false);
        main[482] = 1;
        pax_tests::checksum(&mut main);
        let mut first = [0_u8; 512];
        first[504] = 1;
        let second = [0_u8; 512];
        let error = consume([main.as_slice(), &first, &second].concat(), 512).unwrap_err();
        assert!(error.to_string().contains(META_LIMIT));
    }

    #[test]
    fn rejects_random_invalid_size_headers_and_truncation() {
        let mut seed = 0x1234_5678_u64;
        for _ in 0..256 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let mut block = header(b'0', 0, false);
            block[124..136].fill(((seed >> 32) as u8) | 0x08);
            pax_tests::checksum(&mut block);
            assert!(consume(block.to_vec(), 1024).is_err());
        }
        assert!(
            consume(vec![0_u8; 511], 1024)
                .unwrap_err()
                .to_string()
                .contains(INVALID_HEADER)
        );
    }

    #[test]
    fn rejects_base_256_sizes_with_nonzero_high_order_bytes() {
        for offset in 1..4 {
            let mut block = header(b'0', 0, true);
            block[124 + offset] = 1;
            pax_tests::checksum(&mut block);
            let error = consume(block.to_vec(), 1024).unwrap_err();
            assert!(error.to_string().contains(INVALID_HEADER));
            assert!(error.to_string().contains("overflows u64"));
        }
    }

    #[test]
    fn rejects_an_empty_entry_path() {
        let mut block = header(b'0', 0, false);
        block[..100].fill(0);
        pax_tests::checksum(&mut block);
        let error = consume(block.to_vec(), 1024).unwrap_err();
        assert!(error.to_string().contains(INVALID_HEADER));
        assert!(error.to_string().contains("entry path is empty"));
    }
}
