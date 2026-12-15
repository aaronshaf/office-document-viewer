//! Embedded-font engine: raw CFF → OpenType (`OTTO`) wrapper, CFF charset
//! extraction, and EOT (`.fntdata`) → SFNT unwrapping. Pure Rust, no
//! dependencies, no panics.
//!
//! Error codes (shared with the C ABI): `-1` malformed arguments, `-2`
//! corrupt or unsupported input, `-3` limit exceeded.

use std::fmt::Write as _;

const ERR_ARGS: i32 = -1;
const ERR_CORRUPT: i32 = -2;
const ERR_LIMIT: i32 = -3;

/// Largest accepted CFF payload.
const MAX_CFF: usize = 4 * 1024 * 1024;
/// Largest glyph count representable by a CFF INDEX / `maxp`.
const MAX_GLYPHS: usize = 65_535;
/// Largest EOT font payload we will hand back.
const MAX_EOT_FONT: usize = 32 * 1024 * 1024;
/// Format 4 `length` is a `u16`: 16 header bytes + 8 per segment.
const MAX_CMAP4_SEGMENTS: usize = 8_000;

type R<T> = Result<T, i32>;

// ---------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------

fn be16(d: &[u8], p: usize) -> Option<u16> {
    let b = d.get(p..p.checked_add(2)?)?;
    Some(u16::from_be_bytes([*b.first()?, *b.get(1)?]))
}

pub(crate) fn le16(d: &[u8], p: usize) -> Option<u16> {
    let b = d.get(p..p.checked_add(2)?)?;
    Some(u16::from_le_bytes([*b.first()?, *b.get(1)?]))
}

pub(crate) fn le32(d: &[u8], p: usize) -> Option<u32> {
    let b = d.get(p..p.checked_add(4)?)?;
    Some(u32::from_le_bytes([
        *b.first()?,
        *b.get(1)?,
        *b.get(2)?,
        *b.get(3)?,
    ]))
}

pub(crate) fn p16(v: &mut Vec<u8>, x: u16) {
    v.extend_from_slice(&x.to_be_bytes());
}

pub(crate) fn p32(v: &mut Vec<u8>, x: u32) {
    v.extend_from_slice(&x.to_be_bytes());
}

fn pi16(v: &mut Vec<u8>, x: i16) {
    v.extend_from_slice(&x.to_be_bytes());
}

fn clamp_i16(x: i32) -> i16 {
    i16::try_from(x.clamp(i32::from(i16::MIN), i32::from(i16::MAX))).unwrap_or(0)
}

fn clamp_u16(x: i64) -> u16 {
    u16::try_from(x.clamp(0, i64::from(u16::MAX))).unwrap_or(0)
}

// ---------------------------------------------------------------------------
// CFF parsing (Adobe Technical Note #5176)
// ---------------------------------------------------------------------------

/// A parsed CFF INDEX (`count`, `offSize`, `offset[count+1]`, data).
#[derive(Clone, Copy)]
struct Index<'a> {
    cff: &'a [u8],
    count: usize,
    off_size: usize,
    /// Position of `offset[0]`.
    offs: usize,
    /// `object data start - 1`; offsets are 1-based from here.
    base: usize,
    /// Position just past the INDEX.
    end: usize,
}

impl<'a> Index<'a> {
    fn parse(cff: &'a [u8], pos: usize) -> R<Self> {
        let count = usize::from(be16(cff, pos).ok_or(ERR_CORRUPT)?);
        if count == 0 {
            let end = pos.checked_add(2).ok_or(ERR_CORRUPT)?;
            return Ok(Self {
                cff,
                count,
                off_size: 1,
                offs: end,
                base: end,
                end,
            });
        }
        let off_size = usize::from(
            *cff.get(pos.checked_add(2).ok_or(ERR_CORRUPT)?)
                .ok_or(ERR_CORRUPT)?,
        );
        if !(1..=4).contains(&off_size) {
            return Err(ERR_CORRUPT);
        }
        let offs = pos + 3;
        let array_len = (count + 1).checked_mul(off_size).ok_or(ERR_CORRUPT)?;
        let data_start = offs.checked_add(array_len).ok_or(ERR_CORRUPT)?;
        let mut idx = Self {
            cff,
            count,
            off_size,
            offs,
            base: data_start - 1,
            end: data_start,
        };
        let first = idx.offset(0).ok_or(ERR_CORRUPT)?;
        let last = idx.offset(count).ok_or(ERR_CORRUPT)?;
        if first != 1 || last < 1 {
            return Err(ERR_CORRUPT);
        }
        idx.end = idx.base.checked_add(last).ok_or(ERR_CORRUPT)?;
        if idx.end > cff.len() {
            return Err(ERR_CORRUPT);
        }
        Ok(idx)
    }

    fn offset(&self, i: usize) -> Option<usize> {
        let start = self.offs.checked_add(i.checked_mul(self.off_size)?)?;
        let b = self.cff.get(start..start.checked_add(self.off_size)?)?;
        Some(b.iter().fold(0usize, |a, &x| (a << 8) | usize::from(x)))
    }

    fn get(&self, i: usize) -> Option<&'a [u8]> {
        if i >= self.count {
            return None;
        }
        let a = self.offset(i)?;
        let b = self.offset(i + 1)?;
        if a < 1 || b < a {
            return None;
        }
        self.cff
            .get(self.base.checked_add(a)?..self.base.checked_add(b)?)
    }
}

#[derive(Default)]
struct TopDict {
    bbox: Option<[f64; 4]>,
    charstrings: Option<usize>,
    charset: usize,
    is_cid: bool,
    matrix_a: Option<f64>,
    fd_array: Option<usize>,
    fd_select: Option<usize>,
}

struct DictEntry<'a> {
    raw_ops: Vec<&'a [u8]>,
    nums: Vec<f64>,
    op: u32,
    op_bytes: &'a [u8],
}

fn parse_real(d: &[u8], p: &mut usize) -> R<f64> {
    let (mut mant, mut frac, mut exp) = (0f64, 0i32, 0i32);
    let (mut seen_dot, mut neg, mut in_exp, mut exp_neg) = (false, false, false, false);
    'outer: loop {
        let b = *d.get(*p).ok_or(ERR_CORRUPT)?;
        *p += 1;
        for nib in [b >> 4, b & 15] {
            match nib {
                0..=9 if in_exp => {
                    exp = exp
                        .saturating_mul(10)
                        .saturating_add(i32::from(nib))
                        .min(400)
                }
                0..=9 => {
                    mant = mant * 10.0 + f64::from(nib);
                    if seen_dot {
                        frac += 1;
                    }
                }
                0xA => seen_dot = true,
                0xB => in_exp = true,
                0xC => {
                    in_exp = true;
                    exp_neg = true;
                }
                0xE => neg = true,
                0xF => break 'outer,
                _ => {}
            }
        }
    }
    let e = (if exp_neg { -exp } else { exp })
        .saturating_sub(frac)
        .clamp(-300, 300);
    let v = mant * 10f64.powi(e);
    Ok(if neg { -v } else { v })
}

/// A DICT operand as a byte offset, if sane.
fn dict_offset(v: f64) -> Option<usize> {
    (0.0..1e9).contains(&v).then_some(v as usize)
}

fn scan_dict(d: &[u8]) -> R<Vec<DictEntry<'_>>> {
    let mut entries = Vec::new();
    let mut raw_ops: Vec<&[u8]> = Vec::new();
    let mut nums: Vec<f64> = Vec::new();
    let mut p = 0usize;
    while let Some(&b0) = d.get(p) {
        let start = p;
        p += 1;
        match b0 {
            0..=21 => {
                let op = if b0 == 12 {
                    let b1 = *d.get(p).ok_or(ERR_CORRUPT)?;
                    p += 1;
                    1200 + u32::from(b1)
                } else {
                    u32::from(b0)
                };
                let op_bytes = d.get(start..p).ok_or(ERR_CORRUPT)?;
                entries.push(DictEntry {
                    raw_ops: core::mem::take(&mut raw_ops),
                    nums: core::mem::take(&mut nums),
                    op,
                    op_bytes,
                });
            }
            28 => {
                let v = be16(d, p).ok_or(ERR_CORRUPT)?;
                p += 2;
                raw_ops.push(d.get(start..p).ok_or(ERR_CORRUPT)?);
                nums.push(f64::from(v as i16));
            }
            29 => {
                let b: [u8; 4] = d
                    .get(p..p + 4)
                    .and_then(|s| s.try_into().ok())
                    .ok_or(ERR_CORRUPT)?;
                p += 4;
                raw_ops.push(d.get(start..p).ok_or(ERR_CORRUPT)?);
                nums.push(f64::from(i32::from_be_bytes(b)));
            }
            30 => {
                nums.push(parse_real(d, &mut p)?);
                raw_ops.push(d.get(start..p).ok_or(ERR_CORRUPT)?);
            }
            32..=246 => {
                raw_ops.push(d.get(start..p).ok_or(ERR_CORRUPT)?);
                nums.push(f64::from(i32::from(b0) - 139));
            }
            247..=250 => {
                let b1 = i32::from(*d.get(p).ok_or(ERR_CORRUPT)?);
                p += 1;
                raw_ops.push(d.get(start..p).ok_or(ERR_CORRUPT)?);
                nums.push(f64::from((i32::from(b0) - 247) * 256 + b1 + 108));
            }
            251..=254 => {
                let b1 = i32::from(*d.get(p).ok_or(ERR_CORRUPT)?);
                p += 1;
                raw_ops.push(d.get(start..p).ok_or(ERR_CORRUPT)?);
                nums.push(f64::from(-(i32::from(b0) - 251) * 256 - b1 - 108));
            }
            _ => return Err(ERR_CORRUPT),
        }
        if nums.len() > 48 {
            return Err(ERR_CORRUPT);
        }
    }
    Ok(entries)
}

fn parse_dict(d: &[u8]) -> R<TopDict> {
    let mut top = TopDict::default();
    for e in scan_dict(d)? {
        let ops = &e.nums;
        match e.op {
            5 if ops.len() >= 4 => {
                top.bbox = Some([
                    ops.first().copied().unwrap_or(0.0),
                    ops.get(1).copied().unwrap_or(0.0),
                    ops.get(2).copied().unwrap_or(0.0),
                    ops.get(3).copied().unwrap_or(0.0),
                ]);
            }
            15 => top.charset = ops.last().and_then(|&v| dict_offset(v)).unwrap_or(0),
            17 => top.charstrings = ops.last().and_then(|&v| dict_offset(v)),
            1207 if ops.len() >= 6 => top.matrix_a = ops.first().copied(),
            1230 => top.is_cid = true,
            1236 => top.fd_array = ops.last().and_then(|&v| dict_offset(v)),
            1237 => top.fd_select = ops.last().and_then(|&v| dict_offset(v)),
            _ => {}
        }
    }
    Ok(top)
}

struct Cff<'a> {
    top: TopDict,
    num_glyphs: usize,
    names: Index<'a>,
    strings: Index<'a>,
    data: &'a [u8],
}

fn parse_cff(data: &[u8]) -> R<Cff<'_>> {
    if data.len() > MAX_CFF {
        return Err(ERR_LIMIT);
    }
    let (major, hdr_size, off_size) = match data {
        [major, _minor, hdr, off, ..] => (*major, usize::from(*hdr), *off),
        _ => return Err(ERR_CORRUPT),
    };
    if major != 1 || hdr_size < 4 || !(1..=4).contains(&off_size) {
        return Err(ERR_CORRUPT);
    }
    let names = Index::parse(data, hdr_size)?;
    if names.count < 1 {
        return Err(ERR_CORRUPT);
    }
    let tops = Index::parse(data, names.end)?;
    let strings = Index::parse(data, tops.end)?;
    let top = parse_dict(tops.get(0).ok_or(ERR_CORRUPT)?)?;
    let cs_off = top.charstrings.ok_or(ERR_CORRUPT)?;
    let num_glyphs = Index::parse(data, cs_off)?.count;
    if num_glyphs == 0 {
        return Err(ERR_CORRUPT);
    }
    if num_glyphs > MAX_GLYPHS {
        return Err(ERR_LIMIT);
    }
    Ok(Cff {
        top,
        num_glyphs,
        names,
        strings,
        data,
    })
}

/// Expand inclusive SID ranges.
fn sid_ranges(ranges: &[(u16, u16)]) -> Vec<u16> {
    ranges.iter().flat_map(|&(a, b)| a..=b).collect()
}

/// Predefined Expert charset (166 glyphs).
fn expert_charset() -> Vec<u16> {
    sid_ranges(&[
        (0, 1),
        (229, 238),
        (13, 15),
        (99, 99),
        (239, 248),
        (27, 28),
        (249, 266),
        (109, 110),
        (267, 318),
        (158, 158),
        (155, 155),
        (163, 163),
        (319, 326),
        (150, 150),
        (164, 164),
        (169, 169),
        (327, 378),
    ])
}

/// Predefined Expert Subset charset (87 glyphs).
fn expert_subset_charset() -> Vec<u16> {
    sid_ranges(&[
        (0, 1),
        (231, 232),
        (235, 238),
        (13, 15),
        (99, 99),
        (239, 248),
        (27, 28),
        (249, 251),
        (253, 266),
        (109, 110),
        (267, 270),
        (272, 272),
        (300, 302),
        (305, 305),
        (314, 315),
        (158, 158),
        (155, 155),
        (163, 163),
        (320, 326),
        (150, 150),
        (164, 164),
        (169, 169),
        (327, 346),
    ])
}

/// SID (or CID for CID-keyed fonts) of every glyph, indexed by GID.
fn charset_sids(cff: &Cff<'_>) -> R<Vec<u16>> {
    let n = cff.num_glyphs;
    let off = cff.top.charset;
    let predefined = |table: Vec<u16>| -> R<Vec<u16>> {
        if n > table.len() {
            return Err(ERR_CORRUPT);
        }
        Ok(table.into_iter().take(n).collect())
    };
    match off {
        0 if cff.top.is_cid => Ok((0..n).map(|g| u16::try_from(g).unwrap_or(0)).collect()),
        0 => predefined((0..=228).collect()),
        1 => predefined(expert_charset()),
        2 => predefined(expert_subset_charset()),
        _ => {
            let d = cff.data;
            let format = *d.get(off).ok_or(ERR_CORRUPT)?;
            let mut p = off + 1;
            let mut out: Vec<u16> = Vec::with_capacity(n);
            out.push(0);
            match format {
                0 => {
                    while out.len() < n {
                        out.push(be16(d, p).ok_or(ERR_CORRUPT)?);
                        p += 2;
                    }
                }
                1 | 2 => {
                    while out.len() < n {
                        let first = be16(d, p).ok_or(ERR_CORRUPT)?;
                        p += 2;
                        let left = if format == 1 {
                            let v = u16::from(*d.get(p).ok_or(ERR_CORRUPT)?);
                            p += 1;
                            v
                        } else {
                            let v = be16(d, p).ok_or(ERR_CORRUPT)?;
                            p += 2;
                            v
                        };
                        for i in 0..=u32::from(left) {
                            if out.len() >= n {
                                break;
                            }
                            out.push(u16::try_from(u32::from(first) + i).map_err(|_| ERR_CORRUPT)?);
                        }
                    }
                }
                _ => return Err(ERR_CORRUPT),
            }
            Ok(out)
        }
    }
}

pub(crate) fn push_json_str(out: &mut String, bytes: &[u8]) {
    out.push('"');
    for &b in bytes {
        match b {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            0..=0x1F => {
                let _ = write!(out, "\\u{b:04x}");
            }
            _ => out.push(char::from(b)),
        }
    }
    out.push('"');
}

/// Glyph names (or `cid:N` for CID-keyed CFF) for GID `0..num_glyphs`, as JSON:
/// `{"cid":bool,"numGlyphs":N,"glyphs":["..."]}`.
pub fn cff_glyph_names_json(cff_bytes: &[u8]) -> R<Vec<u8>> {
    let cff = parse_cff(cff_bytes)?;
    let sids = charset_sids(&cff)?;
    let mut out = String::new();
    let _ = write!(
        out,
        "{{\"cid\":{},\"numGlyphs\":{},\"glyphs\":[",
        cff.top.is_cid, cff.num_glyphs
    );
    for (gid, &sid) in sids.iter().enumerate() {
        if gid > 0 {
            out.push(',');
        }
        if cff.top.is_cid {
            let _ = write!(out, "\"cid:{sid}\"");
        } else if let Some(name) = STD_STRINGS.get(usize::from(sid)) {
            push_json_str(&mut out, name.as_bytes());
        } else if let Some(s) = cff.strings.get(usize::from(sid) - STD_STRINGS.len()) {
            push_json_str(&mut out, s);
        } else {
            let _ = write!(out, "\"sid:{sid}\"");
        }
    }
    out.push_str("]}");
    Ok(out.into_bytes())
}

// ---------------------------------------------------------------------------
// OpenType (OTTO) synthesis
// ---------------------------------------------------------------------------

struct Params {
    bold: bool,
    italic: bool,
    ascender: i32,
    descender: i32,
}

fn checksum(d: &[u8]) -> u32 {
    d.chunks(4).fold(0u32, |acc, c| {
        let mut w = [0u8; 4];
        for (dst, src) in w.iter_mut().zip(c) {
            *dst = *src;
        }
        acc.wrapping_add(u32::from_be_bytes(w))
    })
}

fn pad4(v: &mut Vec<u8>) {
    while !v.len().is_multiple_of(4) {
        v.push(0);
    }
}

fn utf16be(s: &str) -> Vec<u8> {
    s.encode_utf16().flat_map(u16::to_be_bytes).collect()
}

/// Sanitised PostScript name: printable ASCII, no delimiters, ≤ 63 chars.
fn ps_name(cff: &Cff<'_>) -> String {
    let raw = cff.names.get(0).unwrap_or(b"");
    let s: String = raw
        .iter()
        .filter(|&&b| (33..=126).contains(&b) && !b"[](){}<>/%".contains(&b))
        .take(63)
        .map(|&b| char::from(b))
        .collect();
    if s.is_empty() {
        "Font".to_string()
    } else {
        s
    }
}

fn build_name(cff: &Cff<'_>, pr: &Params) -> Vec<u8> {
    let ps = ps_name(cff);
    let no_tag = match ps.split_once('+') {
        Some((tag, rest)) if tag.len() == 6 && !rest.is_empty() => rest.to_string(),
        _ => ps.clone(),
    };
    let family = no_tag
        .split('-')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("Font")
        .to_string();
    let sub = match (pr.bold, pr.italic) {
        (true, true) => "Bold Italic",
        (true, false) => "Bold",
        (false, true) => "Italic",
        (false, false) => "Regular",
    };
    let full = format!("{family} {sub}");
    let strings: [(u16, Vec<u8>); 4] = [
        (1, utf16be(&family)),
        (2, utf16be(sub)),
        (4, utf16be(&full)),
        (6, utf16be(&ps)),
    ];
    let mut t = Vec::new();
    p16(&mut t, 0);
    p16(&mut t, 4);
    p16(&mut t, 6 + 4 * 12);
    let mut off = 0usize;
    for (id, s) in &strings {
        p16(&mut t, 3);
        p16(&mut t, 1);
        p16(&mut t, 0x0409);
        p16(&mut t, *id);
        p16(&mut t, clamp_u16(i64::try_from(s.len()).unwrap_or(0)));
        p16(&mut t, clamp_u16(i64::try_from(off).unwrap_or(0)));
        off += s.len();
    }
    for (_, s) in &strings {
        t.extend_from_slice(s);
    }
    t
}

struct Run {
    start: u32,
    end: u32,
    gid: u16,
}

/// Group sorted `(cp, gid)` pairs into runs contiguous in both codepoint and glyph.
fn runs(sorted: &[(u32, u16)]) -> Vec<Run> {
    let mut out: Vec<Run> = Vec::new();
    for &(cp, gid) in sorted {
        if let Some(r) = out.last_mut() {
            let len = r.end - r.start + 1;
            if cp == r.end + 1 && u32::from(gid) == u32::from(r.gid) + len {
                r.end = cp;
                continue;
            }
        }
        out.push(Run {
            start: cp,
            end: cp,
            gid,
        });
    }
    out
}

fn build_cmap(maps: &[(u32, u16)], num_glyphs: usize) -> Vec<u8> {
    let mut v: Vec<(u32, u16)> = maps
        .iter()
        .copied()
        .filter(|&(cp, g)| {
            g != 0
                && usize::from(g) < num_glyphs
                && cp != 0xFFFF
                && cp <= 0x10_FFFF
                && !(0xD800..=0xDFFF).contains(&cp)
        })
        .collect();
    v.sort_by_key(|m| m.0);
    v.dedup_by_key(|m| m.0);
    let has_astral = v.iter().any(|&(cp, _)| cp > 0xFFFF);

    let bmp: Vec<(u32, u16)> = v.iter().copied().filter(|&(cp, _)| cp < 0xFFFF).collect();
    let mut segs = runs(&bmp);
    segs.truncate(MAX_CMAP4_SEGMENTS);
    let seg_count = segs.len() + 1;

    let mut f4 = Vec::new();
    p16(&mut f4, 4);
    p16(
        &mut f4,
        clamp_u16(i64::try_from(16 + 8 * seg_count).unwrap_or(0)),
    );
    p16(&mut f4, 0);
    let seg_x2 = clamp_u16(i64::try_from(seg_count * 2).unwrap_or(0));
    let entry_selector = seg_count.ilog2();
    let search_range = 2u32 << entry_selector;
    p16(&mut f4, seg_x2);
    p16(&mut f4, clamp_u16(i64::from(search_range)));
    p16(&mut f4, clamp_u16(i64::from(entry_selector)));
    p16(
        &mut f4,
        clamp_u16(i64::from(u32::from(seg_x2).saturating_sub(search_range))),
    );
    for s in &segs {
        p16(&mut f4, clamp_u16(i64::from(s.end)));
    }
    p16(&mut f4, 0xFFFF);
    p16(&mut f4, 0);
    for s in &segs {
        p16(&mut f4, clamp_u16(i64::from(s.start)));
    }
    p16(&mut f4, 0xFFFF);
    for s in &segs {
        p16(
            &mut f4,
            (u32::from(s.gid).wrapping_sub(s.start) & 0xFFFF) as u16,
        );
    }
    // OTS: the 0xFFFF sentinel must map to glyph 0 → idDelta = 1.
    p16(&mut f4, 1);
    for _ in 0..seg_count {
        p16(&mut f4, 0);
    }

    let mut f12 = Vec::new();
    if has_astral {
        let groups = runs(&v);
        p16(&mut f12, 12);
        p16(&mut f12, 0);
        p32(&mut f12, u32::try_from(16 + 12 * groups.len()).unwrap_or(0));
        p32(&mut f12, 0);
        p32(&mut f12, u32::try_from(groups.len()).unwrap_or(0));
        for g in &groups {
            p32(&mut f12, g.start);
            p32(&mut f12, g.end);
            p32(&mut f12, u32::from(g.gid));
        }
    }

    let n_tables: u16 = if has_astral { 2 } else { 1 };
    let first_off = 4 + 8 * u32::from(n_tables);
    let mut t = Vec::new();
    p16(&mut t, 0);
    p16(&mut t, n_tables);
    p16(&mut t, 3);
    p16(&mut t, 1);
    p32(&mut t, first_off);
    if has_astral {
        p16(&mut t, 3);
        p16(&mut t, 10);
        p32(&mut t, first_off + u32::try_from(f4.len()).unwrap_or(0));
    }
    t.extend_from_slice(&f4);
    t.extend_from_slice(&f12);
    t
}

struct Metrics {
    units: i32,
    bbox: [i16; 4],
    widths: Vec<u16>,
    avg: u16,
    max: u16,
}

fn build_os2(m: &Metrics, pr: &Params, first: u16, last: u16) -> Vec<u8> {
    let sc = |x: i32| clamp_i16(x * m.units / 1000);
    let [_, ymin, _, ymax] = m.bbox;
    let mut t = Vec::new();
    p16(&mut t, 4);
    pi16(&mut t, i16::try_from(m.avg).unwrap_or(i16::MAX));
    p16(&mut t, if pr.bold { 700 } else { 400 });
    p16(&mut t, 5);
    p16(&mut t, 0);
    for v in [650, 600, 0, 75, 650, 600, 0, 350, 50, 300] {
        pi16(&mut t, sc(v));
    }
    pi16(&mut t, 0);
    t.extend_from_slice(&[0u8; 10]);
    p32(&mut t, 1);
    p32(&mut t, 0);
    p32(&mut t, 0);
    p32(&mut t, 0);
    t.extend_from_slice(b"NONE");
    let mut sel = 0x0080u16;
    sel |= if pr.bold { 0x0020 } else { 0 };
    sel |= if pr.italic { 0x0001 } else { 0 };
    sel |= if !pr.bold && !pr.italic { 0x0040 } else { 0 };
    p16(&mut t, sel);
    p16(&mut t, first);
    p16(&mut t, last);
    pi16(&mut t, clamp_i16(pr.ascender));
    pi16(&mut t, clamp_i16(pr.descender));
    pi16(&mut t, 0);
    p16(
        &mut t,
        clamp_u16(i64::from(pr.ascender.max(i32::from(ymax)))),
    );
    p16(
        &mut t,
        clamp_u16(i64::from((-pr.descender).max(-i32::from(ymin)))),
    );
    p32(&mut t, 1);
    p32(&mut t, 0);
    pi16(&mut t, sc(500));
    pi16(&mut t, sc(700));
    p16(&mut t, 0);
    p16(&mut t, 32);
    p16(&mut t, 1);
    t
}

fn build_head(m: &Metrics, pr: &Params) -> Vec<u8> {
    let mut t = Vec::new();
    p32(&mut t, 0x0001_0000);
    p32(&mut t, 0x0001_0000);
    p32(&mut t, 0); // checkSumAdjustment, patched after assembly
    p32(&mut t, 0x5F0F_3CF5);
    p16(&mut t, 0x000B);
    p16(&mut t, clamp_u16(i64::from(m.units)));
    // created / modified: 2020-01-01T00:00:00Z in seconds since 1904-01-01 (deterministic).
    t.extend_from_slice(&3_660_681_600u64.to_be_bytes());
    t.extend_from_slice(&3_660_681_600u64.to_be_bytes());
    for v in m.bbox {
        pi16(&mut t, v);
    }
    p16(&mut t, u16::from(pr.bold) | (u16::from(pr.italic) << 1));
    p16(&mut t, 8);
    pi16(&mut t, 2);
    pi16(&mut t, 0);
    pi16(&mut t, 0);
    t
}

fn build_hhea(m: &Metrics, pr: &Params, num_glyphs: usize) -> Vec<u8> {
    let mut t = Vec::new();
    p32(&mut t, 0x0001_0000);
    pi16(&mut t, clamp_i16(pr.ascender));
    pi16(&mut t, clamp_i16(pr.descender));
    pi16(&mut t, 0);
    p16(&mut t, m.max);
    pi16(&mut t, 0);
    pi16(&mut t, 0);
    pi16(&mut t, m.bbox[2]);
    pi16(&mut t, 1);
    pi16(&mut t, 0);
    pi16(&mut t, 0);
    t.extend_from_slice(&[0u8; 8]);
    pi16(&mut t, 0);
    p16(&mut t, clamp_u16(i64::try_from(num_glyphs).unwrap_or(0)));
    t
}

fn build_post(pr: &Params) -> Vec<u8> {
    let mut t = Vec::new();
    p32(&mut t, 0x0003_0000);
    p32(&mut t, if pr.italic { 0xFFF4_0000 } else { 0 });
    pi16(&mut t, -100);
    pi16(&mut t, 50);
    t.extend_from_slice(&[0u8; 20]);
    t
}

fn assemble(tables: &[([u8; 4], Vec<u8>)]) -> Vec<u8> {
    let n = tables.len();
    let entry_selector = n.max(1).ilog2();
    let search_range = 16usize << entry_selector;
    let mut out = Vec::new();
    p32(&mut out, 0x4F54_544F);
    p16(&mut out, clamp_u16(i64::try_from(n).unwrap_or(0)));
    p16(
        &mut out,
        clamp_u16(i64::try_from(search_range).unwrap_or(0)),
    );
    p16(&mut out, clamp_u16(i64::from(entry_selector)));
    p16(
        &mut out,
        clamp_u16(i64::try_from(n * 16 - search_range.min(n * 16)).unwrap_or(0)),
    );
    let mut off = 12 + 16 * n;
    let mut head_off = None;
    for (tag, data) in tables {
        out.extend_from_slice(tag);
        p32(&mut out, checksum(data));
        p32(&mut out, u32::try_from(off).unwrap_or(0));
        p32(&mut out, u32::try_from(data.len()).unwrap_or(0));
        if tag == b"head" {
            head_off = Some(off);
        }
        off += data.len().div_ceil(4) * 4;
    }
    for (_, data) in tables {
        out.extend_from_slice(data);
        pad4(&mut out);
    }
    if let Some(h) = head_off {
        let adj = 0xB1B0_AFBAu32.wrapping_sub(checksum(&out));
        if let Some(dst) = out.get_mut(h + 8..h + 12) {
            dst.copy_from_slice(&adj.to_be_bytes());
        }
    }
    out
}

fn push_int5(out: &mut Vec<u8>, v: i32) {
    out.push(29);
    out.extend_from_slice(&v.to_be_bytes());
}

fn index_off_size(total: usize) -> R<usize> {
    if total <= 0xFF {
        Ok(1)
    } else if total <= 0xFFFF {
        Ok(2)
    } else if total <= 0xFF_FFFF {
        Ok(3)
    } else if total <= u32::MAX as usize {
        Ok(4)
    } else {
        Err(ERR_LIMIT)
    }
}

fn encode_index(items: &[&[u8]]) -> R<Vec<u8>> {
    let count = u16::try_from(items.len()).map_err(|_| ERR_LIMIT)?;
    let mut out = Vec::new();
    p16(&mut out, count);
    if items.is_empty() {
        return Ok(out);
    }
    let total = items
        .iter()
        .try_fold(1usize, |acc, s| acc.checked_add(s.len()))
        .ok_or(ERR_LIMIT)?;
    let off_size = index_off_size(total)?;
    out.push(u8::try_from(off_size).map_err(|_| ERR_LIMIT)?);
    let push_off = |buf: &mut Vec<u8>, off: usize| -> R<()> {
        let b = u32::try_from(off).map_err(|_| ERR_LIMIT)?.to_be_bytes();
        buf.extend_from_slice(&b[4 - off_size..]);
        Ok(())
    };
    let mut off = 1usize;
    push_off(&mut out, off)?;
    for it in items {
        off += it.len();
        push_off(&mut out, off)?;
    }
    for it in items {
        out.extend_from_slice(it);
    }
    Ok(out)
}

fn shift_offset(orig: usize, min_off: usize, delta: isize) -> R<i32> {
    if orig < min_off {
        return Err(ERR_CORRUPT);
    }
    let shifted = isize::try_from(orig)
        .ok()
        .and_then(|o| o.checked_add(delta))
        .ok_or(ERR_CORRUPT)?;
    i32::try_from(shifted).map_err(|_| ERR_CORRUPT)
}

fn copy_dict_entry(out: &mut Vec<u8>, e: &DictEntry<'_>, tops_end: usize, delta: isize) -> R<()> {
    if e.op == 18 && e.raw_ops.len() >= 2 {
        if let Some(off) = e.nums.get(1).and_then(|&v| dict_offset(v)) {
            for op in &e.raw_ops[..e.raw_ops.len() - 1] {
                out.extend_from_slice(op);
            }
            let new_off = if off == 0 {
                0
            } else {
                shift_offset(off, tops_end, delta)?
            };
            push_int5(out, new_off);
            out.extend_from_slice(e.op_bytes);
            return Ok(());
        }
    }
    for op in &e.raw_ops {
        out.extend_from_slice(op);
    }
    out.extend_from_slice(e.op_bytes);
    Ok(())
}

fn build_top_dict_bytes(
    entries: &[DictEntry<'_>],
    tops_end: usize,
    delta: isize,
    cs_off: i32,
    charset_off: i32,
    cid_extras: Option<(i32, i32, u32)>,
) -> R<Vec<u8>> {
    let mut out = Vec::new();
    let mut orig_cid_count = 8720u32;
    for e in entries {
        match e.op {
            15 | 17 | 1236 | 1237 => {}
            1234 if cid_extras.is_some() => {
                if let Some(&v) = e.nums.last() {
                    if v >= 0.0 && v <= f64::from(u32::MAX) {
                        orig_cid_count = v.round() as u32;
                    }
                }
            }
            16 => {
                if let Some(off) = e.nums.last().and_then(|&v| dict_offset(v)) {
                    if off > 1 {
                        push_int5(&mut out, shift_offset(off, tops_end, delta)?);
                        out.extend_from_slice(e.op_bytes);
                        continue;
                    }
                }
                copy_dict_entry(&mut out, e, tops_end, delta)?;
            }
            _ => copy_dict_entry(&mut out, e, tops_end, delta)?,
        }
    }
    push_int5(&mut out, charset_off);
    out.push(15);
    push_int5(&mut out, cs_off);
    out.push(17);
    if let Some((fda_off, fds_off, min_cid_count)) = cid_extras {
        let count = orig_cid_count.max(min_cid_count);
        push_int5(&mut out, i32::try_from(count).map_err(|_| ERR_LIMIT)?);
        out.extend_from_slice(&[12, 34]);
        push_int5(&mut out, fda_off);
        out.extend_from_slice(&[12, 36]);
        push_int5(&mut out, fds_off);
        out.extend_from_slice(&[12, 37]);
    }
    Ok(out)
}

fn parse_fdselect(d: &[u8], off: usize, num_glyphs: usize) -> R<Vec<u8>> {
    let format = *d.get(off).ok_or(ERR_CORRUPT)?;
    match format {
        0 => Ok(d
            .get(off + 1..off + 1 + num_glyphs)
            .ok_or(ERR_CORRUPT)?
            .to_vec()),
        3 => {
            let n_ranges = usize::from(be16(d, off + 1).ok_or(ERR_CORRUPT)?);
            if n_ranges == 0 {
                return Err(ERR_CORRUPT);
            }
            let mut p = off + 3;
            let mut out = vec![0u8; num_glyphs];
            let mut prev_first = 0usize;
            let mut prev_fd = 0u8;
            for i in 0..n_ranges {
                let first = usize::from(be16(d, p).ok_or(ERR_CORRUPT)?);
                let fd = *d.get(p + 2).ok_or(ERR_CORRUPT)?;
                p += 3;
                if (i == 0 && first != 0) || first > num_glyphs || (i > 0 && first <= prev_first) {
                    return Err(ERR_CORRUPT);
                }
                if i > 0 {
                    out[prev_first..first].fill(prev_fd);
                }
                prev_first = first;
                prev_fd = fd;
            }
            let sentinel = usize::from(be16(d, p).ok_or(ERR_CORRUPT)?);
            if sentinel != num_glyphs || prev_first >= sentinel {
                return Err(ERR_CORRUPT);
            }
            out[prev_first..sentinel].fill(prev_fd);
            Ok(out)
        }
        _ => Err(ERR_CORRUPT),
    }
}

/// Append a blank `/space` glyph (Type 2 `endchar` `[14]`) at GID `cff.num_glyphs`
/// and return `(updated_cff, space_gid)`.
fn append_space_glyph(cff: &Cff<'_>) -> R<(Vec<u8>, u16)> {
    let space_gid = u16::try_from(cff.num_glyphs).map_err(|_| ERR_LIMIT)?;
    let tops = Index::parse(cff.data, cff.names.end)?;
    if tops.count != 1 {
        return Err(ERR_CORRUPT);
    }
    let top_entries = scan_dict(tops.get(0).ok_or(ERR_CORRUPT)?)?;

    let cs_off = cff.top.charstrings.ok_or(ERR_CORRUPT)?;
    let cs_idx = Index::parse(cff.data, cs_off)?;
    let mut cs_items: Vec<&[u8]> = Vec::with_capacity(cff.num_glyphs + 1);
    for g in 0..cs_idx.count {
        cs_items.push(cs_idx.get(g).ok_or(ERR_CORRUPT)?);
    }
    cs_items.push(&[0x0E]); // Type 2 `endchar`: blank glyph, zero contours.
    let new_cs = encode_index(&cs_items)?;

    let sids = charset_sids(cff)?;
    let mut new_charset = Vec::with_capacity(1 + cff.num_glyphs * 2);
    new_charset.push(0); // Format 0 charset.
    for &sid in sids.get(1..).unwrap_or(&[]) {
        p16(&mut new_charset, sid);
    }
    let cid_min_count = if cff.top.is_cid {
        let max_cid = sids.iter().copied().max().unwrap_or(0);
        let space_cid = if max_cid < u16::MAX {
            max_cid + 1
        } else {
            (1..u16::MAX).find(|c| !sids.contains(c)).ok_or(ERR_LIMIT)?
        };
        p16(&mut new_charset, space_cid);
        Some(u32::from(space_cid) + 1)
    } else {
        p16(&mut new_charset, 1); // SID 1 = "space"
        None
    };

    let placeholder_cid = cid_min_count.map(|m| (0, 0, m));
    let placeholder_top = build_top_dict_bytes(&top_entries, tops.end, 0, 0, 0, placeholder_cid)?;
    let new_tops_len = encode_index(&[&placeholder_top])?.len();
    let orig_tops_len = tops.end - cff.names.end;
    let delta = isize::try_from(new_tops_len)
        .ok()
        .and_then(|n| isize::try_from(orig_tops_len).ok().map(|o| n - o))
        .ok_or(ERR_LIMIT)?;

    let (new_fdselect, new_fdarray) = if cff.top.is_cid {
        let fda_off = cff.top.fd_array.ok_or(ERR_CORRUPT)?;
        let fds_off = cff.top.fd_select.ok_or(ERR_CORRUPT)?;
        let mut fds = parse_fdselect(cff.data, fds_off, cff.num_glyphs)?;
        fds.push(0);
        let mut fdselect_buf = Vec::with_capacity(1 + fds.len());
        fdselect_buf.push(0); // Format 0 FDSelect.
        fdselect_buf.extend_from_slice(&fds);

        let fda_idx = Index::parse(cff.data, fda_off)?;
        if fda_idx.count == 0 {
            return Err(ERR_CORRUPT);
        }
        let mut fd_bufs = Vec::with_capacity(fda_idx.count);
        for i in 0..fda_idx.count {
            let fd_entries = scan_dict(fda_idx.get(i).ok_or(ERR_CORRUPT)?)?;
            let mut fd_out = Vec::new();
            for e in &fd_entries {
                copy_dict_entry(&mut fd_out, e, tops.end, delta)?;
            }
            fd_bufs.push(fd_out);
        }
        let fd_refs: Vec<&[u8]> = fd_bufs.iter().map(Vec::as_slice).collect();
        (fdselect_buf, encode_index(&fd_refs)?)
    } else {
        (Vec::new(), Vec::new())
    };

    let tail = cff.data.get(tops.end..).ok_or(ERR_CORRUPT)?;
    let new_cs_off = cff.names.end + new_tops_len + tail.len();
    let new_charset_off = new_cs_off + new_cs.len();
    let cid_actual = if let Some(min_count) = cid_min_count {
        let new_fds_off = new_charset_off + new_charset.len();
        let new_fda_off = new_fds_off + new_fdselect.len();
        Some((
            i32::try_from(new_fda_off).map_err(|_| ERR_LIMIT)?,
            i32::try_from(new_fds_off).map_err(|_| ERR_LIMIT)?,
            min_count,
        ))
    } else {
        None
    };

    let new_top = build_top_dict_bytes(
        &top_entries,
        tops.end,
        delta,
        i32::try_from(new_cs_off).map_err(|_| ERR_LIMIT)?,
        i32::try_from(new_charset_off).map_err(|_| ERR_LIMIT)?,
        cid_actual,
    )?;
    let new_tops = encode_index(&[&new_top])?;
    if new_tops.len() != new_tops_len {
        return Err(ERR_CORRUPT);
    }

    let mut out = Vec::with_capacity(
        cff.names.end
            + new_tops.len()
            + tail.len()
            + new_cs.len()
            + new_charset.len()
            + new_fdselect.len()
            + new_fdarray.len(),
    );
    out.extend_from_slice(cff.data.get(..cff.names.end).ok_or(ERR_CORRUPT)?);
    out.extend_from_slice(&new_tops);
    out.extend_from_slice(tail);
    out.extend_from_slice(&new_cs);
    out.extend_from_slice(&new_charset);
    out.extend_from_slice(&new_fdselect);
    out.extend_from_slice(&new_fdarray);
    Ok((out, space_gid))
}

/// Wrap a raw CFF v1 stream (PDF `/FontFile3`) into an OTS-valid `OTTO` SFNT.
///
/// `payload` layout (little-endian): `"CF2O"`, `flags:u16` (bit0 bold, bit1
/// italic, bits 2..15 optional `spaceWidth1000` in 1/1000 em), `ascender:i16`
/// (0 → 800), `descender:i16` (0 → -200, must be ≤ 0), `cff_len:u32`,
/// `mapping_count:u32`, `width_count:u32`, then the CFF bytes,
/// `mapping_count × (codepoint:u32, gid:u16)`, `width_count × width_1000:u16`.
pub fn wrap_cff_to_otf(payload: &[u8]) -> R<Vec<u8>> {
    if payload.get(..4) != Some(b"CF2O".as_slice()) {
        return Err(ERR_ARGS);
    }
    let flags = le16(payload, 4).ok_or(ERR_ARGS)?;
    let asc_raw = le16(payload, 6).ok_or(ERR_ARGS)? as i16;
    let desc_raw = le16(payload, 8).ok_or(ERR_ARGS)? as i16;
    let cff_len = le32(payload, 10).ok_or(ERR_ARGS)? as usize;
    let map_count = le32(payload, 14).ok_or(ERR_ARGS)? as usize;
    let width_count = le32(payload, 18).ok_or(ERR_ARGS)? as usize;
    if cff_len > MAX_CFF {
        return Err(ERR_LIMIT);
    }
    let total = 22u64 + cff_len as u64 + map_count as u64 * 6 + width_count as u64 * 2;
    if total != payload.len() as u64 {
        return Err(ERR_ARGS);
    }
    let ascender = if asc_raw == 0 {
        800
    } else {
        i32::from(asc_raw)
    };
    let descender = if desc_raw == 0 {
        -200
    } else {
        i32::from(desc_raw)
    };
    if descender > 0 || ascender < 0 {
        return Err(ERR_ARGS);
    }
    let cff_end = 22 + cff_len;
    let map_end = cff_end + map_count * 6;
    let cff_bytes = payload.get(22..cff_end).ok_or(ERR_ARGS)?;
    let map_bytes = payload.get(cff_end..map_end).ok_or(ERR_ARGS)?;
    let width_bytes = payload.get(map_end..).ok_or(ERR_ARGS)?;

    let cff = parse_cff(cff_bytes)?;
    let orig_num_glyphs = cff.num_glyphs;
    let mut maps: Vec<(u32, u16)> = map_bytes
        .as_chunks::<6>()
        .0
        .iter()
        .filter_map(|c| Some((le32(c, 0)?, le16(c, 4)?)))
        .collect();
    let space_w1000 = flags >> 2;
    let has_space_map = maps
        .iter()
        .any(|&(cp, g)| cp == 0x20 && g != 0 && usize::from(g) < orig_num_glyphs);
    let (cff_table, num_glyphs, space_width_opt) =
        if space_w1000 > 0 && !has_space_map && orig_num_glyphs < MAX_GLYPHS {
            match append_space_glyph(&cff) {
                Ok((new_cff, space_gid)) => {
                    maps.push((0x20, space_gid));
                    (new_cff, orig_num_glyphs + 1, Some(u64::from(space_w1000)))
                }
                Err(_) => (cff_bytes.to_vec(), orig_num_glyphs, None),
            }
        } else {
            (cff_bytes.to_vec(), orig_num_glyphs, None)
        };
    let pr = Params {
        bold: flags & 1 != 0,
        italic: flags & 2 != 0,
        ascender,
        descender,
    };

    // Units per em from the CFF FontMatrix (default 1/1000).
    let units = match cff.top.matrix_a {
        Some(a) if a > 0.0 => ((1.0 / a).round() as i64).clamp(16, 16384) as i32,
        _ => 1000,
    };
    let scale = |x: i32| x * units / 1000;
    let pr = Params {
        ascender: scale(pr.ascender),
        descender: scale(pr.descender),
        ..pr
    };
    let bbox = match cff.top.bbox {
        Some([a, b, c, d]) if c > a && d > b => [a, b, c, d].map(|v| clamp_i16(v.round() as i32)),
        _ => [-100, -250, 1100, 950].map(|v| clamp_i16(scale(v))),
    };

    let given: Vec<u16> = width_bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes(*c))
        .collect();
    let nonzero: Vec<u64> = given
        .iter()
        .filter(|&&w| w != 0)
        .map(|&w| u64::from(w))
        .collect();
    let avg1000 = if nonzero.is_empty() {
        500
    } else {
        nonzero.iter().sum::<u64>() / nonzero.len() as u64
    };
    let to_units = |w1000: u64| clamp_u16(i64::try_from(w1000 * units as u64 / 1000).unwrap_or(0));
    let mut widths: Vec<u16> = (0..orig_num_glyphs)
        .map(|g| to_units(given.get(g).map_or(avg1000, |&w| u64::from(w))))
        .collect();
    if let Some(sw) = space_width_opt {
        widths.push(to_units(sw));
    }
    let metrics = Metrics {
        units,
        bbox,
        avg: to_units(avg1000),
        max: widths.iter().copied().max().unwrap_or(0),
        widths,
    };

    let cmap = build_cmap(&maps, num_glyphs);
    let (first, last) = {
        let valid = maps
            .iter()
            .filter(|&&(cp, g)| g != 0 && usize::from(g) < num_glyphs && cp < 0xFFFF);
        let lo = valid.clone().map(|m| m.0).min();
        let hi = valid.map(|m| m.0).max();
        (
            clamp_u16(i64::from(lo.unwrap_or(32))),
            clamp_u16(i64::from(hi.unwrap_or(32))),
        )
    };

    let mut hmtx = Vec::with_capacity(num_glyphs * 4);
    for &w in &metrics.widths {
        p16(&mut hmtx, w);
        pi16(&mut hmtx, 0);
    }
    let mut maxp = Vec::new();
    p32(&mut maxp, 0x0000_5000);
    p16(&mut maxp, clamp_u16(i64::try_from(num_glyphs).unwrap_or(0)));

    let tables: [([u8; 4], Vec<u8>); 9] = [
        (*b"CFF ", cff_table),
        (*b"OS/2", build_os2(&metrics, &pr, first, last)),
        (*b"cmap", cmap),
        (*b"head", build_head(&metrics, &pr)),
        (*b"hhea", build_hhea(&metrics, &pr, num_glyphs)),
        (*b"hmtx", hmtx),
        (*b"maxp", maxp),
        (*b"name", build_name(&cff, &pr)),
        (*b"post", build_post(&pr)),
    ];
    Ok(assemble(&tables))
}

// ---------------------------------------------------------------------------
// EOT (.fntdata) unwrapping
// ---------------------------------------------------------------------------

fn is_sfnt(d: &[u8]) -> bool {
    matches!(d.get(..4), Some([0, 1, 0, 0] | b"OTTO" | b"true" | b"typ1"))
}

/// Walk the variable-length EOT header; returns the offset where data starts
/// (the `FontData` follows the optional EUDC block).
fn eot_font_offset(b: &[u8], version: u32) -> Option<usize> {
    let mut p = 82usize; // Padding1 sits at 80..82; FamilyNameSize at 82.
    p = skip_name(b, p)?; // FamilyName
    p = skip_name(b, p.checked_add(2)?)?; // Padding2, StyleName
    p = skip_name(b, p.checked_add(2)?)?; // Padding3, VersionName
    p = skip_name(b, p.checked_add(2)?)?; // Padding4, FullName
    if version >= 0x0002_0001 {
        p = skip_name(b, p.checked_add(2)?)?; // Padding5, RootString
    }
    if version >= 0x0002_0002 {
        p = p.checked_add(4 + 4 + 2)?; // RootStringCheckSum, EUDCCodePage, Padding6
        let sig = usize::from(le16(b, p)?);
        p = p.checked_add(2 + sig)?; // SignatureSize, Signature
        p = p.checked_add(4)?; // EUDCFlags
        let eudc = usize::try_from(le32(b, p)?).ok()?;
        p = p.checked_add(4 + eudc)?; // EUDCFontSize, EUDCFontData
    }
    (p <= b.len()).then_some(p)
}

/// `size:u16` at `p`, then `size` bytes; returns the position after them.
fn skip_name(b: &[u8], p: usize) -> Option<usize> {
    let size = usize::from(le16(b, p)?);
    let end = p.checked_add(2)?.checked_add(size)?;
    (end <= b.len()).then_some(end)
}

/// Extract the SFNT payload of an EOT (`.fntdata`) font; SFNT input passes through.
///
/// MTX-compressed EOTs (`TTEMBED_TTCOMPRESSED`, flags `0x4`) return `-2`;
/// XOR-obfuscated EOTs (`0x1000_0000`, key `0x50`) are decoded.
pub fn unwrap_eot_to_ttf(bytes: &[u8]) -> R<Vec<u8>> {
    if is_sfnt(bytes) {
        return Ok(bytes.to_vec());
    }
    if bytes.len() < 82 || le16(bytes, 34) != Some(0x504C) {
        return Err(ERR_CORRUPT);
    }
    let eot_size = usize::try_from(le32(bytes, 0).ok_or(ERR_CORRUPT)?).map_err(|_| ERR_CORRUPT)?;
    let font_size = usize::try_from(le32(bytes, 4).ok_or(ERR_CORRUPT)?).map_err(|_| ERR_CORRUPT)?;
    let version = le32(bytes, 8).ok_or(ERR_CORRUPT)?;
    let flags = le32(bytes, 12).ok_or(ERR_CORRUPT)?;
    if !matches!(version, 0x0001_0000 | 0x0002_0001 | 0x0002_0002) {
        return Err(ERR_CORRUPT);
    }
    if flags & 0x0000_0004 != 0 {
        return Err(ERR_CORRUPT); // MTX-compressed: unsupported.
    }
    if font_size == 0 || font_size > bytes.len() {
        return Err(ERR_CORRUPT);
    }
    if font_size > MAX_EOT_FONT {
        return Err(ERR_LIMIT);
    }
    let xor = flags & 0x1000_0000 != 0;
    let candidates = [
        eot_font_offset(bytes, version),
        eot_size.checked_sub(font_size),
        bytes.len().checked_sub(font_size),
    ];
    for off in candidates.into_iter().flatten() {
        let Some(slice) = off
            .checked_add(font_size)
            .and_then(|end| bytes.get(off..end))
        else {
            continue;
        };
        let data: Vec<u8> = if xor {
            slice.iter().map(|b| b ^ 0x50).collect()
        } else {
            slice.to_vec()
        };
        if is_sfnt(&data) {
            return Ok(data);
        }
    }
    Err(ERR_CORRUPT)
}

// ---------------------------------------------------------------------------
// CFF standard strings (SID 0..=390)
// ---------------------------------------------------------------------------

pub(crate) static STD_STRINGS: [&str; 391] = [
    ".notdef",
    "space",
    "exclam",
    "quotedbl",
    "numbersign",
    "dollar",
    "percent",
    "ampersand",
    "quoteright",
    "parenleft",
    "parenright",
    "asterisk",
    "plus",
    "comma",
    "hyphen",
    "period",
    "slash",
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "colon",
    "semicolon",
    "less",
    "equal",
    "greater",
    "question",
    "at",
    "A",
    "B",
    "C",
    "D",
    "E",
    "F",
    "G",
    "H",
    "I",
    "J",
    "K",
    "L",
    "M",
    "N",
    "O",
    "P",
    "Q",
    "R",
    "S",
    "T",
    "U",
    "V",
    "W",
    "X",
    "Y",
    "Z",
    "bracketleft",
    "backslash",
    "bracketright",
    "asciicircum",
    "underscore",
    "quoteleft",
    "a",
    "b",
    "c",
    "d",
    "e",
    "f",
    "g",
    "h",
    "i",
    "j",
    "k",
    "l",
    "m",
    "n",
    "o",
    "p",
    "q",
    "r",
    "s",
    "t",
    "u",
    "v",
    "w",
    "x",
    "y",
    "z",
    "braceleft",
    "bar",
    "braceright",
    "asciitilde",
    "exclamdown",
    "cent",
    "sterling",
    "fraction",
    "yen",
    "florin",
    "section",
    "currency",
    "quotesingle",
    "quotedblleft",
    "guillemotleft",
    "guilsinglleft",
    "guilsinglright",
    "fi",
    "fl",
    "endash",
    "dagger",
    "daggerdbl",
    "periodcentered",
    "paragraph",
    "bullet",
    "quotesinglbase",
    "quotedblbase",
    "quotedblright",
    "guillemotright",
    "ellipsis",
    "perthousand",
    "questiondown",
    "grave",
    "acute",
    "circumflex",
    "tilde",
    "macron",
    "breve",
    "dotaccent",
    "dieresis",
    "ring",
    "cedilla",
    "hungarumlaut",
    "ogonek",
    "caron",
    "emdash",
    "AE",
    "ordfeminine",
    "Lslash",
    "Oslash",
    "OE",
    "ordmasculine",
    "ae",
    "dotlessi",
    "lslash",
    "oslash",
    "oe",
    "germandbls",
    "onesuperior",
    "logicalnot",
    "mu",
    "trademark",
    "Eth",
    "onehalf",
    "plusminus",
    "Thorn",
    "onequarter",
    "divide",
    "brokenbar",
    "degree",
    "thorn",
    "threequarters",
    "twosuperior",
    "registered",
    "minus",
    "eth",
    "multiply",
    "threesuperior",
    "copyright",
    "Aacute",
    "Acircumflex",
    "Adieresis",
    "Agrave",
    "Aring",
    "Atilde",
    "Ccedilla",
    "Eacute",
    "Ecircumflex",
    "Edieresis",
    "Egrave",
    "Iacute",
    "Icircumflex",
    "Idieresis",
    "Igrave",
    "Ntilde",
    "Oacute",
    "Ocircumflex",
    "Odieresis",
    "Ograve",
    "Otilde",
    "Scaron",
    "Uacute",
    "Ucircumflex",
    "Udieresis",
    "Ugrave",
    "Yacute",
    "Ydieresis",
    "Zcaron",
    "aacute",
    "acircumflex",
    "adieresis",
    "agrave",
    "aring",
    "atilde",
    "ccedilla",
    "eacute",
    "ecircumflex",
    "edieresis",
    "egrave",
    "iacute",
    "icircumflex",
    "idieresis",
    "igrave",
    "ntilde",
    "oacute",
    "ocircumflex",
    "odieresis",
    "ograve",
    "otilde",
    "scaron",
    "uacute",
    "ucircumflex",
    "udieresis",
    "ugrave",
    "yacute",
    "ydieresis",
    "zcaron",
    "exclamsmall",
    "Hungarumlautsmall",
    "dollaroldstyle",
    "dollarsuperior",
    "ampersandsmall",
    "Acutesmall",
    "parenleftsuperior",
    "parenrightsuperior",
    "twodotenleader",
    "onedotenleader",
    "zerooldstyle",
    "oneoldstyle",
    "twooldstyle",
    "threeoldstyle",
    "fouroldstyle",
    "fiveoldstyle",
    "sixoldstyle",
    "sevenoldstyle",
    "eightoldstyle",
    "nineoldstyle",
    "commasuperior",
    "threequartersemdash",
    "periodsuperior",
    "questionsmall",
    "asuperior",
    "bsuperior",
    "centsuperior",
    "dsuperior",
    "esuperior",
    "isuperior",
    "lsuperior",
    "msuperior",
    "nsuperior",
    "osuperior",
    "rsuperior",
    "ssuperior",
    "tsuperior",
    "ff",
    "ffi",
    "ffl",
    "parenleftinferior",
    "parenrightinferior",
    "Circumflexsmall",
    "hyphensuperior",
    "Gravesmall",
    "Asmall",
    "Bsmall",
    "Csmall",
    "Dsmall",
    "Esmall",
    "Fsmall",
    "Gsmall",
    "Hsmall",
    "Ismall",
    "Jsmall",
    "Ksmall",
    "Lsmall",
    "Msmall",
    "Nsmall",
    "Osmall",
    "Psmall",
    "Qsmall",
    "Rsmall",
    "Ssmall",
    "Tsmall",
    "Usmall",
    "Vsmall",
    "Wsmall",
    "Xsmall",
    "Ysmall",
    "Zsmall",
    "colonmonetary",
    "onefitted",
    "rupiah",
    "Tildesmall",
    "exclamdownsmall",
    "centoldstyle",
    "Lslashsmall",
    "Scaronsmall",
    "Zcaronsmall",
    "Dieresissmall",
    "Brevesmall",
    "Caronsmall",
    "Dotaccentsmall",
    "Macronsmall",
    "figuredash",
    "hypheninferior",
    "Ogoneksmall",
    "Ringsmall",
    "Cedillasmall",
    "questiondownsmall",
    "oneeighth",
    "threeeighths",
    "fiveeighths",
    "seveneighths",
    "onethird",
    "twothirds",
    "zerosuperior",
    "foursuperior",
    "fivesuperior",
    "sixsuperior",
    "sevensuperior",
    "eightsuperior",
    "ninesuperior",
    "zeroinferior",
    "oneinferior",
    "twoinferior",
    "threeinferior",
    "fourinferior",
    "fiveinferior",
    "sixinferior",
    "seveninferior",
    "eightinferior",
    "nineinferior",
    "centinferior",
    "dollarinferior",
    "periodinferior",
    "commainferior",
    "Agravesmall",
    "Aacutesmall",
    "Acircumflexsmall",
    "Atildesmall",
    "Adieresissmall",
    "Aringsmall",
    "AEsmall",
    "Ccedillasmall",
    "Egravesmall",
    "Eacutesmall",
    "Ecircumflexsmall",
    "Edieresissmall",
    "Igravesmall",
    "Iacutesmall",
    "Icircumflexsmall",
    "Idieresissmall",
    "Ethsmall",
    "Ntildesmall",
    "Ogravesmall",
    "Oacutesmall",
    "Ocircumflexsmall",
    "Otildesmall",
    "Odieresissmall",
    "OEsmall",
    "Oslashsmall",
    "Ugravesmall",
    "Uacutesmall",
    "Ucircumflexsmall",
    "Udieresissmall",
    "Yacutesmall",
    "Thornsmall",
    "Ydieresissmall",
    "001.000",
    "001.001",
    "001.002",
    "001.003",
    "Black",
    "Bold",
    "Book",
    "Light",
    "Medium",
    "Regular",
    "Roman",
    "Semibold",
];

#[cfg(test)]
mod tests {
    use super::*;

    fn index(items: &[&[u8]]) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&(items.len() as u16).to_be_bytes());
        if items.is_empty() {
            return v;
        }
        v.push(1);
        let mut off = 1u8;
        v.push(off);
        for it in items {
            off += it.len() as u8;
            v.push(off);
        }
        for it in items {
            v.extend_from_slice(it);
        }
        v
    }

    fn int(v: i32) -> Vec<u8> {
        if (-107..=107).contains(&v) {
            vec![(v + 139) as u8]
        } else {
            int5(v)
        }
    }

    /// Fixed-width (5-byte) integer operand, so DICT size is offset-independent.
    fn int5(v: i32) -> Vec<u8> {
        let mut o = vec![29];
        o.extend_from_slice(&v.to_be_bytes());
        o
    }

    /// Minimal CFF: glyphs `.notdef`, `A`, custom "foo", `B` (format-1 charset).
    fn tiny_cff(cid: bool, matrix: bool) -> Vec<u8> {
        let header = [1u8, 0, 4, 1];
        let names = index(&[b"ABCDEF+Test-Bold"]);
        let strings = index(&[b"foo"]);
        let gsubrs = index(&[]);
        let charstrings = index(&[&[0x0e], &[0x0e], &[0x0e], &[0x0e]]);
        // charset: format 1 → [34 (A) +0], [391 (foo) +0], [35 (B) +0]
        let charset: Vec<u8> = vec![1, 0, 34, 0, 1, 135, 0, 0, 35, 0];
        let build_top = |cs_off: i32, charset_off: i32| {
            let mut d = Vec::new();
            for v in [-50, -200, 1000, 900] {
                d.extend(int(v));
            }
            d.push(5);
            d.extend(int5(charset_off));
            d.push(15);
            d.extend(int5(cs_off));
            d.push(17);
            if matrix {
                // FontMatrix [0.0005 0 0 0.0005 0 0]; real ".0005" = nibbles a,0,0,0,5,f.
                let real = [30, 0xa0, 0x00, 0x5f];
                d.extend_from_slice(&real);
                d.extend(int(0));
                d.extend(int(0));
                d.extend_from_slice(&real);
                d.extend(int(0));
                d.extend(int(0));
                d.extend_from_slice(&[12, 7]);
            }
            if cid {
                d.extend(int(391));
                d.extend(int(392));
                d.extend(int(0));
                d.extend_from_slice(&[12, 30]);
            }
            d
        };
        // Top DICT size is stable (29-prefixed ints), so two passes settle offsets.
        let top_len = index(&[&build_top(10_000, 10_000)]).len();
        let cs_off = header.len() + names.len() + top_len + strings.len() + gsubrs.len();
        let charset_off = cs_off + charstrings.len();
        let top = index(&[&build_top(cs_off as i32, charset_off as i32)]);
        let mut cff = header.to_vec();
        for part in [&names, &top, &strings, &gsubrs, &charstrings, &charset] {
            cff.extend_from_slice(part);
        }
        cff
    }

    fn envelope(cff: &[u8], flags: u16, maps: &[(u32, u16)], widths: &[u16]) -> Vec<u8> {
        let mut v = b"CF2O".to_vec();
        v.extend_from_slice(&flags.to_le_bytes());
        v.extend_from_slice(&0i16.to_le_bytes());
        v.extend_from_slice(&0i16.to_le_bytes());
        v.extend_from_slice(&(cff.len() as u32).to_le_bytes());
        v.extend_from_slice(&(maps.len() as u32).to_le_bytes());
        v.extend_from_slice(&(widths.len() as u32).to_le_bytes());
        v.extend_from_slice(cff);
        for (cp, g) in maps {
            v.extend_from_slice(&cp.to_le_bytes());
            v.extend_from_slice(&g.to_le_bytes());
        }
        for w in widths {
            v.extend_from_slice(&w.to_le_bytes());
        }
        v
    }

    #[test]
    fn std_strings_table_is_exact() {
        assert_eq!(STD_STRINGS.len(), 391);
        for (sid, name) in [
            (0, ".notdef"),
            (1, "space"),
            (26, "nine"),
            (34, "A"),
            (59, "Z"),
            (66, "a"),
            (91, "z"),
            (95, "asciitilde"),
            (109, "fi"),
            (149, "germandbls"),
            (228, "zcaron"),
            (229, "exclamsmall"),
            (274, "Asmall"),
            (299, "Zsmall"),
            (346, "commainferior"),
            (378, "Ydieresissmall"),
            (379, "001.000"),
            (390, "Semibold"),
        ] {
            assert_eq!(STD_STRINGS[sid], name, "SID {sid}");
        }
    }

    #[test]
    fn expert_charsets_have_spec_lengths() {
        assert_eq!(expert_charset().len(), 166);
        assert_eq!(expert_subset_charset().len(), 87);
    }

    #[test]
    fn extracts_glyph_names() {
        let json =
            String::from_utf8(cff_glyph_names_json(&tiny_cff(false, false)).unwrap()).unwrap();
        assert_eq!(
            json,
            r#"{"cid":false,"numGlyphs":4,"glyphs":[".notdef","A","foo","B"]}"#
        );
    }

    #[test]
    fn extracts_cids() {
        let json =
            String::from_utf8(cff_glyph_names_json(&tiny_cff(true, false)).unwrap()).unwrap();
        assert_eq!(
            json,
            r#"{"cid":true,"numGlyphs":4,"glyphs":["cid:0","cid:34","cid:391","cid:35"]}"#
        );
    }

    #[test]
    fn wraps_into_consistent_otto() {
        let cff = tiny_cff(false, false);
        let out = wrap_cff_to_otf(&envelope(
            &cff,
            1,
            &[(0x41, 1), (0x42, 3), (0x20AC, 2), (0x1F600, 2)],
            &[500, 600, 700, 800],
        ))
        .unwrap();
        assert_eq!(&out[..4], b"OTTO");
        assert_eq!(out.len() % 4, 0);
        assert_eq!(checksum(&out), 0xB1B0_AFBA, "whole-file checksum");
        let n = usize::from(be16(&out, 4).unwrap());
        assert_eq!(n, 9);
        let tags: Vec<&[u8]> = (0..n).map(|i| &out[12 + 16 * i..16 + 16 * i]).collect();
        assert_eq!(
            tags,
            [
                b"CFF ".as_slice(),
                b"OS/2",
                b"cmap",
                b"head",
                b"hhea",
                b"hmtx",
                b"maxp",
                b"name",
                b"post"
            ]
        );
        let table = |tag: &[u8]| -> &[u8] {
            let i = tags.iter().position(|t| *t == tag).unwrap();
            let r = 12 + 16 * i;
            let off = u32::from_be_bytes(out[r + 8..r + 12].try_into().unwrap()) as usize;
            let len = u32::from_be_bytes(out[r + 12..r + 16].try_into().unwrap()) as usize;
            &out[off..off + len]
        };
        assert_eq!(table(b"CFF "), cff.as_slice());
        assert_eq!(table(b"OS/2").len(), 96);
        assert_eq!(table(b"head").len(), 54);
        assert_eq!(table(b"hhea").len(), 36);
        assert_eq!(table(b"hmtx").len(), 16);
        assert_eq!(table(b"maxp"), [0, 0, 0x50, 0, 0, 4]);
        assert_eq!(table(b"post").len(), 32);
        assert_eq!(be16(table(b"OS/2"), 4), Some(700));
        assert_eq!(
            u32::from_be_bytes(table(b"head")[12..16].try_into().unwrap()),
            0x5F0F_3CF5
        );
        assert_eq!(be16(table(b"head"), 18), Some(1000));
        // cmap: (3,1) + (3,10) because 0x1F600 is astral.
        let cm = table(b"cmap");
        assert_eq!(be16(cm, 2), Some(2));
        let off4 = u32::from_be_bytes(cm[8..12].try_into().unwrap()) as usize;
        let seg_x2 = usize::from(be16(cm, off4 + 6).unwrap());
        let segs = seg_x2 / 2;
        assert_eq!(be16(cm, off4 + 14 + seg_x2 - 2), Some(0xFFFF)); // last endCode
        let delta_pos = off4 + 16 + seg_x2 * 2;
        assert_eq!(be16(cm, delta_pos + seg_x2 - 2), Some(1)); // sentinel idDelta
                                                               // A→1 and B→3 are not contiguous; € → 2: 3 segments + sentinel.
        assert_eq!(segs, 4);
    }

    #[test]
    fn cmap_runs_and_dedup() {
        let cm = build_cmap(
            &[
                (0x42, 2),
                (0x41, 1),
                (0x41, 3),
                (0x43, 3),
                (0x44, 9),
                (0xFFFF, 1),
            ],
            4,
        );
        let seg_x2 = usize::from(be16(&cm, 4 + 8 + 6).unwrap());
        // 'A'→1, 'B'→2, 'C'→3 coalesce (dup 'A'→3 dropped); 'D'→9 out of range.
        assert_eq!(seg_x2 / 2, 2);
        let end0 = be16(&cm, 4 + 8 + 14).unwrap();
        assert_eq!(end0, 0x43);
    }

    #[test]
    fn font_matrix_sets_units_per_em() {
        let out =
            wrap_cff_to_otf(&envelope(&tiny_cff(false, true), 0, &[(0x41, 1)], &[500])).unwrap();
        let head_rec = (0..9)
            .find(|&i| &out[12 + 16 * i..16 + 16 * i] == b"head")
            .unwrap();
        let off = u32::from_be_bytes(
            out[12 + 16 * head_rec + 8..12 + 16 * head_rec + 12]
                .try_into()
                .unwrap(),
        ) as usize;
        assert_eq!(be16(&out, off + 18), Some(2000));
    }

    #[test]
    fn wrap_error_codes() {
        let cff = tiny_cff(false, false);
        assert_eq!(wrap_cff_to_otf(b"nope"), Err(-1));
        let mut bad_len = envelope(&cff, 0, &[], &[]);
        bad_len.pop();
        assert_eq!(wrap_cff_to_otf(&bad_len), Err(-1));
        assert_eq!(
            wrap_cff_to_otf(&envelope(&[1, 2, 3, 4, 5], 0, &[], &[])),
            Err(-2)
        );
        let mut huge = envelope(&cff, 0, &[], &[]);
        huge[10..14].copy_from_slice(&(5u32 * 1024 * 1024).to_le_bytes());
        assert_eq!(wrap_cff_to_otf(&huge), Err(-3));
        let mut bad_desc = envelope(&cff, 0, &[], &[]);
        bad_desc[8..10].copy_from_slice(&100i16.to_le_bytes());
        assert_eq!(wrap_cff_to_otf(&bad_desc), Err(-1));
        assert_eq!(cff_glyph_names_json(&cff[..cff.len() - 40]), Err(-2));
    }

    #[test]
    fn truncated_cff_never_panics() {
        let cff = tiny_cff(false, true);
        for n in 0..cff.len() {
            let _ = cff_glyph_names_json(&cff[..n]);
            let _ = wrap_cff_to_otf(&envelope(&cff[..n], 0, &[(65, 1)], &[]));
        }
    }

    #[test]
    fn eot_unwrap() {
        let sfnt = [0u8, 1, 0, 0, 9, 9, 9, 9];
        assert_eq!(unwrap_eot_to_ttf(&sfnt).unwrap(), sfnt);
        let mut eot = vec![0u8; 82];
        eot[4..8].copy_from_slice(&(sfnt.len() as u32).to_le_bytes());
        eot[8..12].copy_from_slice(&0x0002_0001u32.to_le_bytes());
        eot[34..36].copy_from_slice(&0x504Cu16.to_le_bytes());
        // Family "A" (2 bytes), then style/version/full empty, padding, root string empty.
        eot.extend_from_slice(&[2, 0, b'A', 0]); // 82..: FamilyNameSize=2
        for _ in 0..3 {
            eot.extend_from_slice(&[0, 0, 0, 0]); // Padding, size 0
        }
        eot.extend_from_slice(&[0, 0, 0, 0]); // Padding5, RootStringSize 0
        eot.extend_from_slice(&sfnt);
        let total = eot.len() as u32;
        eot[0..4].copy_from_slice(&total.to_le_bytes());
        assert_eq!(unwrap_eot_to_ttf(&eot).unwrap(), sfnt);
        // XOR-obfuscated payload.
        let mut x = eot.clone();
        x[12..16].copy_from_slice(&0x1000_0000u32.to_le_bytes());
        let n = x.len();
        for b in &mut x[n - sfnt.len()..] {
            *b ^= 0x50;
        }
        assert_eq!(unwrap_eot_to_ttf(&x).unwrap(), sfnt);
        // MTX-compressed → unsupported.
        let mut c = eot.clone();
        c[12..16].copy_from_slice(&4u32.to_le_bytes());
        assert_eq!(unwrap_eot_to_ttf(&c), Err(-2));
        assert_eq!(unwrap_eot_to_ttf(&[1, 2, 3]), Err(-2));
    }

    #[test]
    fn synthesises_space_glyph_when_requested_and_unmapped() {
        let cff = tiny_cff(false, true); // FontMatrix 0.0005 -> unitsPerEm = 2000
        let flags = 1u16 | (525u16 << 2);
        let out = wrap_cff_to_otf(&envelope(&cff, flags, &[(0x41, 1)], &[500, 600])).unwrap();
        assert_eq!(checksum(&out), 0xB1B0_AFBA);
        let table = |tag: &[u8; 4]| -> &[u8] {
            let n = usize::from(be16(&out, 4).unwrap());
            let i = (0..n)
                .find(|&k| &out[12 + 16 * k..16 + 16 * k] == tag)
                .unwrap();
            let r = 12 + 16 * i;
            let off = u32::from_be_bytes(out[r + 8..r + 12].try_into().unwrap()) as usize;
            let len = u32::from_be_bytes(out[r + 12..r + 16].try_into().unwrap()) as usize;
            &out[off..off + len]
        };
        // Orig had 4 glyphs; synthetic /space is GID 4.
        assert_eq!(be16(table(b"maxp"), 4), Some(5));
        assert_eq!(be16(table(b"hhea"), 34), Some(5));
        let hmtx = table(b"hmtx");
        assert_eq!(hmtx.len(), 20);
        // 525/1000 em at 2000 unitsPerEm -> 1050 font units.
        assert_eq!(be16(hmtx, 4 * 4), Some(1050));
        // OS/2 firstCharIndex is now 0x20 (32).
        assert_eq!(be16(table(b"OS/2"), 64), Some(0x20));
        // CFF parses cleanly and ends with "space" charstring [14].
        let new_cff = table(b"CFF ");
        let json = String::from_utf8(cff_glyph_names_json(new_cff).unwrap()).unwrap();
        assert!(json.contains(r#""numGlyphs":5"#));
        assert!(json.ends_with(r#","space"]}"#));
        let parsed = parse_cff(new_cff).unwrap();
        let cs = Index::parse(new_cff, parsed.top.charstrings.unwrap()).unwrap();
        assert_eq!(cs.get(4), Some(&[0x0E][..]));
    }

    #[test]
    fn skips_space_synthesis_when_already_mapped() {
        let cff = tiny_cff(false, false);
        let flags = 525u16 << 2;
        let out = wrap_cff_to_otf(&envelope(&cff, flags, &[(0x20, 1), (0x41, 1)], &[])).unwrap();
        let n = usize::from(be16(&out, 4).unwrap());
        let maxp_i = (0..n)
            .find(|&k| &out[12 + 16 * k..16 + 16 * k] == b"maxp")
            .unwrap();
        let off = u32::from_be_bytes(
            out[12 + 16 * maxp_i + 8..12 + 16 * maxp_i + 12]
                .try_into()
                .unwrap(),
        ) as usize;
        assert_eq!(be16(&out, off + 4), Some(4));
    }
}
