//! JPEG2000 (JP2 box container & J2K codestream, ISO/IEC 15444-1) decoder.

use crate::png;
use crate::JpxError;

const MAX_DIM: u32 = 8_192;
const MAX_PIXELS: u64 = 32_000_000;
const MAX_COMPS: usize = 16;
const MAX_DECOMP: usize = 16;
const MAX_LAYERS: usize = 1_024;
const MAX_TILES: usize = 65_536;

// ---------------------------------------------------------------------------
// Small integer / byte helpers
// ---------------------------------------------------------------------------

fn ins_sort_u32_dedup(v: &mut Vec<u32>) {
    for i in 1..v.len() {
        let mut j = i;
        while j > 0 && v[j - 1] > v[j] {
            v.swap(j - 1, j);
            j -= 1;
        }
    }
    v.dedup();
}

fn round_i32(v: f64) -> i32 {
    (if v >= 0.0 { v + 0.5 } else { v - 0.5 }) as i32
}

fn round_u8(v: f64) -> u8 {
    round_i32(v).clamp(0, 255) as u8
}

fn u16be(d: &[u8], o: usize) -> Option<u16> {
    Some(u16::from_be_bytes(
        <[u8; 2]>::try_from(d.get(o..o.checked_add(2)?)?).ok()?,
    ))
}

fn u32be(d: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        <[u8; 4]>::try_from(d.get(o..o.checked_add(4)?)?).ok()?,
    ))
}

fn ceil_div_u32(a: u32, b: u32) -> u32 {
    if b == 0 {
        return 0;
    }
    a.div_ceil(b)
}

fn ceil_div_i64(a: i64, b: i64) -> i64 {
    if a >= 0 {
        (a + b - 1) / b
    } else {
        a / b
    }
}

fn floor_log2(n: u32) -> u32 {
    if n <= 1 {
        0
    } else {
        31 - n.leading_zeros()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Signedness {
    Unsigned,
    Signed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wavelet {
    Irreversible97,
    Reversible53,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SubbandOrient {
    Ll,
    Hl,
    Lh,
    Hh,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Progression {
    Lrcp,
    Rlcp,
    Rpcl,
    Pcrl,
    Cprl,
}

impl Progression {
    fn from_byte(v: u8) -> Result<Self, JpxError> {
        match v {
            0 => Ok(Self::Lrcp),
            1 => Ok(Self::Rlcp),
            2 => Ok(Self::Rpcl),
            3 => Ok(Self::Pcrl),
            4 => Ok(Self::Cprl),
            _ => Err(JpxError::Invalid),
        }
    }
}

// ---------------------------------------------------------------------------
// JP2 container & box metadata
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ColorSpace {
    Unspecified,
    Srgb,
    Grayscale,
    Sycc,
    Cmyk,
}

#[derive(Debug, Clone)]
struct Palette {
    num_entries: usize,
    num_cols: usize,
    col_depths: Vec<(u8, Signedness)>,
    entries: Vec<i32>,
}

#[derive(Debug, Clone, Copy)]
struct CmapEntry {
    comp: u16,
    mtyp: u8,
    pcol: u8,
}

#[derive(Debug, Clone, Copy)]
struct CdefEntry {
    cn: u16,
    typ: u16,
    asoc: u16,
}

struct Jp2Meta<'a> {
    codestream: &'a [u8],
    codestream_offset: usize,
    is_jp2_container: bool,
    color_space: ColorSpace,
    palette: Option<Palette>,
    cmap: Vec<CmapEntry>,
    cdef: Vec<CdefEntry>,
}

fn parse_colr(body: &[u8]) -> ColorSpace {
    if body.len() < 3 {
        return ColorSpace::Unspecified;
    }
    let meth = body[0];
    if meth == 1 && body.len() >= 7 {
        match u32be(body, 3) {
            Some(16) | Some(20) | Some(21) => ColorSpace::Srgb,
            Some(17) => ColorSpace::Grayscale,
            Some(18) => ColorSpace::Sycc,
            Some(12) => ColorSpace::Cmyk,
            _ => ColorSpace::Unspecified,
        }
    } else if (meth == 2 || meth == 3) && body.len() >= 23 {
        // ICC profile header offset 16..20 holds color space signature.
        match &body[19..23] {
            b"CMYK" => ColorSpace::Cmyk,
            b"RGB " => ColorSpace::Srgb,
            b"GRAY" => ColorSpace::Grayscale,
            _ => ColorSpace::Unspecified,
        }
    } else {
        ColorSpace::Unspecified
    }
}

fn parse_pclr(body: &[u8]) -> Result<Palette, JpxError> {
    let ne = usize::from(u16be(body, 0).ok_or(JpxError::Invalid)?);
    let npc = usize::from(*body.get(2).ok_or(JpxError::Invalid)?);
    if ne == 0 || ne > 1024 || npc == 0 || npc > MAX_COMPS {
        return Err(JpxError::Invalid);
    }
    let mut pos = 3usize;
    let mut col_depths = Vec::with_capacity(npc);
    for _ in 0..npc {
        let b = *body.get(pos).ok_or(JpxError::Invalid)?;
        pos += 1;
        let bits = (b & 0x7F) + 1;
        if bits > 32 {
            return Err(JpxError::Invalid);
        }
        let sign = if (b & 0x80) != 0 {
            Signedness::Signed
        } else {
            Signedness::Unsigned
        };
        col_depths.push((bits, sign));
    }
    let mut entries = Vec::with_capacity(ne * npc);
    for _ in 0..ne {
        for &(bits, sign) in &col_depths {
            let nbytes = usize::from(bits.div_ceil(8));
            let slice = body.get(pos..pos + nbytes).ok_or(JpxError::Invalid)?;
            pos += nbytes;
            let mut raw = 0u32;
            for &b in slice {
                raw = (raw << 8) | u32::from(b);
            }
            let val = if sign == Signedness::Signed && bits < 32 {
                let shift = 32 - u32::from(bits);
                ((raw << shift) as i32) >> shift
            } else {
                raw as i32
            };
            entries.push(val);
        }
    }
    Ok(Palette {
        num_entries: ne,
        num_cols: npc,
        col_depths,
        entries,
    })
}

fn parse_jp2_meta(bytes: &[u8]) -> Result<Jp2Meta<'_>, JpxError> {
    if bytes.starts_with(&[0xFF, 0x4F, 0xFF, 0x51]) {
        return Ok(Jp2Meta {
            codestream: bytes,
            codestream_offset: 0,
            is_jp2_container: false,
            color_space: ColorSpace::Unspecified,
            palette: None,
            cmap: Vec::new(),
            cdef: Vec::new(),
        });
    }
    if bytes.len() < 12 || bytes[..8] != [0x00, 0x00, 0x00, 0x0C, 0x6A, 0x50, 0x20, 0x20] {
        return Err(JpxError::Invalid);
    }
    if bytes[8..12] != [0x0D, 0x0A, 0x87, 0x0A] {
        return Err(JpxError::Invalid);
    }

    let mut color_space = ColorSpace::Unspecified;
    let mut palette = None;
    let mut cmap = Vec::new();
    let mut cdef = Vec::new();

    let mut pos = 0usize;
    while pos + 8 <= bytes.len() {
        let lbox = u32be(bytes, pos).ok_or(JpxError::Invalid)?;
        let tbox = &bytes[pos + 4..pos + 8];
        let (hdr, box_end) = if lbox == 0 {
            (8usize, bytes.len())
        } else if lbox == 1 {
            if pos + 16 > bytes.len() {
                return Err(JpxError::Invalid);
            }
            let hi = u64::from(u32be(bytes, pos + 8).ok_or(JpxError::Invalid)?);
            let lo = u64::from(u32be(bytes, pos + 12).ok_or(JpxError::Invalid)?);
            let xl = usize::try_from((hi << 32) | lo).map_err(|_| JpxError::Limit)?;
            if xl < 16 || pos.checked_add(xl).is_none_or(|e| e > bytes.len()) {
                return Err(JpxError::Invalid);
            }
            (16, pos + xl)
        } else {
            let l = lbox as usize;
            if l < 8 || pos.checked_add(l).is_none_or(|e| e > bytes.len()) {
                return Err(JpxError::Invalid);
            }
            (8, pos + l)
        };

        let body = &bytes[pos + hdr..box_end];
        if tbox == b"jp2h" {
            let mut hp = 0usize;
            while hp + 8 <= body.len() {
                let hl = u32be(body, hp).ok_or(JpxError::Invalid)? as usize;
                let ht = &body[hp + 4..hp + 8];
                let hend = if hl == 0 {
                    body.len()
                } else {
                    if hl < 8 || hp.checked_add(hl).is_none_or(|e| e > body.len()) {
                        return Err(JpxError::Invalid);
                    }
                    hp + hl
                };
                let sub = &body[hp + 8..hend];
                match ht {
                    b"colr" => {
                        if color_space == ColorSpace::Unspecified {
                            color_space = parse_colr(sub);
                        }
                    }
                    b"pclr" => {
                        palette = Some(parse_pclr(sub)?);
                    }
                    b"cmap" => {
                        cmap.clear();
                        for chunk in sub.as_chunks::<4>().0 {
                            cmap.push(CmapEntry {
                                comp: u16be(chunk, 0).ok_or(JpxError::Invalid)?,
                                mtyp: chunk[2],
                                pcol: chunk[3],
                            });
                        }
                    }
                    b"cdef" if sub.len() >= 2 => {
                        let n = usize::from(u16be(sub, 0).ok_or(JpxError::Invalid)?);
                        cdef.clear();
                        for idx in 0..n {
                            let off = 2 + idx * 6;
                            if off + 6 > sub.len() {
                                break;
                            }
                            cdef.push(CdefEntry {
                                cn: u16be(sub, off).ok_or(JpxError::Invalid)?,
                                typ: u16be(sub, off + 2).ok_or(JpxError::Invalid)?,
                                asoc: u16be(sub, off + 4).ok_or(JpxError::Invalid)?,
                            });
                        }
                    }
                    _ => {}
                }
                hp = hend;
            }
        } else if tbox == b"jp2c" {
            return Ok(Jp2Meta {
                codestream: body,
                codestream_offset: pos + hdr,
                is_jp2_container: true,
                color_space,
                palette,
                cmap,
                cdef,
            });
        }
        pos = box_end;
    }
    Err(JpxError::Invalid)
}

// ---------------------------------------------------------------------------
// J2K Header & Marker Parsing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct CompSiz {
    bit_depth: u8,
    signed: Signedness,
    xr_siz: u32,
    yr_siz: u32,
}

#[derive(Debug, Clone)]
struct CodingStyle {
    progression: Progression,
    num_layers: usize,
    mct: u8,
    use_sop: bool,
    use_eph: bool,
    num_decomp: usize,
    xcb_exp: u8,
    ycb_exp: u8,
    cb_style: u8,
    wavelet: Wavelet,
    precinct_exp: Vec<(u8, u8)>,
}

impl CodingStyle {
    fn precinct_at(&self, res: usize) -> (u8, u8) {
        self.precinct_exp.get(res).copied().unwrap_or((15, 15))
    }
}

#[derive(Debug, Clone, Copy)]
struct QuantStep {
    epsilon: u8,
    mu: u16,
}

#[derive(Debug, Clone)]
struct QuantParams {
    style: u8,
    guard_bits: u8,
    steps: Vec<QuantStep>,
}

impl QuantParams {
    fn step_for_band(&self, lev: usize, num_decomp: usize, band_idx: usize) -> QuantStep {
        if self.style == 1 {
            let base = self
                .steps
                .first()
                .copied()
                .unwrap_or(QuantStep { epsilon: 8, mu: 0 });
            let eps = i32::from(base.epsilon) - (num_decomp as i32) + (lev as i32);
            QuantStep {
                epsilon: eps.max(0) as u8,
                mu: base.mu,
            }
        } else {
            self.steps
                .get(band_idx)
                .or_else(|| self.steps.last())
                .copied()
                .unwrap_or(QuantStep { epsilon: 8, mu: 0 })
        }
    }
}

#[derive(Debug, Clone)]
struct PocEntry {
    rs: usize,
    cs: usize,
    le: usize,
    re: usize,
    ce: usize,
    prog: Progression,
}

struct HeaderInfo {
    width: u32,
    height: u32,
    xsiz: u32,
    ysiz: u32,
    xosiz: u32,
    yosiz: u32,
    xtsiz: u32,
    ytsiz: u32,
    xtosiz: u32,
    ytosiz: u32,
    comps: Vec<CompSiz>,
    cod: CodingStyle,
    coc: Vec<Option<CodingStyle>>,
    qcd: QuantParams,
    qcc: Vec<Option<QuantParams>>,
    roi_shift: Vec<u8>,
    poc: Vec<PocEntry>,
}

fn parse_spcod(
    body: &[u8],
    defined_precincts: bool,
    prog: Progression,
    num_layers: usize,
    mct: u8,
    use_sop: bool,
    use_eph: bool,
) -> Result<CodingStyle, JpxError> {
    if body.len() < 5 {
        return Err(JpxError::Invalid);
    }
    let num_decomp = usize::from(body[0]);
    if num_decomp > MAX_DECOMP {
        return Err(JpxError::Limit);
    }
    let xcb_exp = (body[1] & 0x0F) + 2;
    let ycb_exp = (body[2] & 0x0F) + 2;
    if xcb_exp > 10 || ycb_exp > 10 || xcb_exp + ycb_exp > 12 {
        return Err(JpxError::Invalid);
    }
    let cb_style = body[3];
    let wavelet = if (body[4] & 1) != 0 {
        Wavelet::Reversible53
    } else {
        Wavelet::Irreversible97
    };
    let mut precinct_exp = Vec::with_capacity(num_decomp + 1);
    if defined_precincts {
        for r in 0..=num_decomp {
            let b = *body.get(5 + r).ok_or(JpxError::Invalid)?;
            precinct_exp.push((b & 0x0F, (b >> 4) & 0x0F));
        }
    } else {
        precinct_exp.resize(num_decomp + 1, (15, 15));
    }
    Ok(CodingStyle {
        progression: prog,
        num_layers,
        mct,
        use_sop,
        use_eph,
        num_decomp,
        xcb_exp,
        ycb_exp,
        cb_style,
        wavelet,
        precinct_exp,
    })
}

fn parse_cod(body: &[u8]) -> Result<CodingStyle, JpxError> {
    if body.len() < 10 {
        return Err(JpxError::Invalid);
    }
    let scod = body[0];
    let prog = Progression::from_byte(body[1])?;
    let num_layers = usize::from(u16be(body, 2).ok_or(JpxError::Invalid)?);
    if num_layers == 0 || num_layers > MAX_LAYERS {
        return Err(JpxError::Limit);
    }
    let mct = body[4];
    parse_spcod(
        &body[5..],
        (scod & 0x01) != 0,
        prog,
        num_layers,
        mct,
        (scod & 0x02) != 0,
        (scod & 0x04) != 0,
    )
}

fn parse_coc(
    body: &[u8],
    num_comps: usize,
    base: &CodingStyle,
) -> Result<(usize, CodingStyle), JpxError> {
    let (comp, off) = if num_comps < 257 {
        (usize::from(*body.first().ok_or(JpxError::Invalid)?), 1)
    } else {
        (usize::from(u16be(body, 0).ok_or(JpxError::Invalid)?), 2)
    };
    let scoc = *body.get(off).ok_or(JpxError::Invalid)?;
    let cs = parse_spcod(
        body.get(off + 1..).ok_or(JpxError::Invalid)?,
        (scoc & 0x01) != 0,
        base.progression,
        base.num_layers,
        base.mct,
        base.use_sop,
        base.use_eph,
    )?;
    Ok((comp, cs))
}

fn parse_qcd_body(body: &[u8]) -> Result<QuantParams, JpxError> {
    let sqcd = *body.first().ok_or(JpxError::Invalid)?;
    let style = sqcd & 0x1F;
    let guard_bits = (sqcd >> 5) & 0x07;
    let sp = &body[1..];
    let mut steps = Vec::new();
    match style {
        0 => {
            for &b in sp {
                steps.push(QuantStep {
                    epsilon: (b >> 3) & 0x1F,
                    mu: 0,
                });
            }
        }
        1 => {
            let v = u16be(sp, 0).ok_or(JpxError::Invalid)?;
            steps.push(QuantStep {
                epsilon: ((v >> 11) & 0x1F) as u8,
                mu: v & 0x07FF,
            });
        }
        2 => {
            for pair in sp.as_chunks::<2>().0 {
                let v = u16be(pair, 0).ok_or(JpxError::Invalid)?;
                steps.push(QuantStep {
                    epsilon: ((v >> 11) & 0x1F) as u8,
                    mu: v & 0x07FF,
                });
            }
        }
        _ => return Err(JpxError::Invalid),
    }
    Ok(QuantParams {
        style,
        guard_bits,
        steps,
    })
}

fn parse_poc_body(body: &[u8], num_comps: usize) -> Result<Vec<PocEntry>, JpxError> {
    let entry_len = if num_comps < 257 { 7 } else { 9 };
    let mut out = Vec::new();
    for chunk in body.chunks_exact(entry_len) {
        if num_comps < 257 {
            out.push(PocEntry {
                rs: usize::from(chunk[0]),
                cs: usize::from(chunk[1]),
                le: usize::from(u16be(chunk, 2).ok_or(JpxError::Invalid)?),
                re: usize::from(chunk[4]),
                ce: usize::from(chunk[5]),
                prog: Progression::from_byte(chunk[6])?,
            });
        } else {
            out.push(PocEntry {
                rs: usize::from(chunk[0]),
                cs: usize::from(u16be(chunk, 1).ok_or(JpxError::Invalid)?),
                le: usize::from(u16be(chunk, 3).ok_or(JpxError::Invalid)?),
                re: usize::from(chunk[5]),
                ce: usize::from(u16be(chunk, 6).ok_or(JpxError::Invalid)?),
                prog: Progression::from_byte(chunk[8])?,
            });
        }
    }
    Ok(out)
}

fn parse_main_header(cs: &[u8]) -> Result<(HeaderInfo, usize, Vec<u8>), JpxError> {
    if !cs.starts_with(&[0xFF, 0x4F, 0xFF, 0x51]) {
        return Err(JpxError::Invalid);
    }
    let siz_len = usize::from(u16be(cs, 4).ok_or(JpxError::Invalid)?);
    if siz_len < 41 || 4 + siz_len > cs.len() {
        return Err(JpxError::Invalid);
    }
    let siz = &cs[6..4 + siz_len];
    let xsiz = u32be(siz, 2).ok_or(JpxError::Invalid)?;
    let ysiz = u32be(siz, 6).ok_or(JpxError::Invalid)?;
    let xosiz = u32be(siz, 10).ok_or(JpxError::Invalid)?;
    let yosiz = u32be(siz, 14).ok_or(JpxError::Invalid)?;
    let xtsiz = u32be(siz, 18).ok_or(JpxError::Invalid)?;
    let ytsiz = u32be(siz, 22).ok_or(JpxError::Invalid)?;
    let xtosiz = u32be(siz, 26).ok_or(JpxError::Invalid)?;
    let ytosiz = u32be(siz, 30).ok_or(JpxError::Invalid)?;
    let num_comps = usize::from(u16be(siz, 34).ok_or(JpxError::Invalid)?);
    if num_comps == 0 || num_comps > MAX_COMPS || siz.len() < 36 + num_comps * 3 {
        return Err(JpxError::Invalid);
    }
    let width = xsiz.checked_sub(xosiz).ok_or(JpxError::Invalid)?;
    let height = ysiz.checked_sub(yosiz).ok_or(JpxError::Invalid)?;
    if width == 0 || height == 0 || xtsiz == 0 || ytsiz == 0 {
        return Err(JpxError::Invalid);
    }
    if width > MAX_DIM || height > MAX_DIM || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(JpxError::Limit);
    }

    let num_tx = ceil_div_u32(xsiz.saturating_sub(xtosiz), xtsiz) as usize;
    let num_ty = ceil_div_u32(ysiz.saturating_sub(ytosiz), ytsiz) as usize;
    if num_tx == 0 || num_ty == 0 || num_tx.saturating_mul(num_ty) > MAX_TILES {
        return Err(JpxError::Limit);
    }

    let mut comps = Vec::with_capacity(num_comps);
    for c in 0..num_comps {
        let ssiz = siz[36 + c * 3];
        let bit_depth = (ssiz & 0x7F) + 1;
        if bit_depth > 38 {
            return Err(JpxError::Invalid);
        }
        let signed = if (ssiz & 0x80) != 0 {
            Signedness::Signed
        } else {
            Signedness::Unsigned
        };
        let xr_siz = u32::from(siz[37 + c * 3]);
        let yr_siz = u32::from(siz[38 + c * 3]);
        if xr_siz == 0 || yr_siz == 0 {
            return Err(JpxError::Invalid);
        }
        comps.push(CompSiz {
            bit_depth,
            signed,
            xr_siz,
            yr_siz,
        });
    }

    let mut cod: Option<CodingStyle> = None;
    let mut coc: Vec<Option<CodingStyle>> = vec![None; num_comps];
    let mut qcd: Option<QuantParams> = None;
    let mut qcc: Vec<Option<QuantParams>> = vec![None; num_comps];
    let mut roi_shift = vec![0u8; num_comps];
    let mut poc = Vec::new();
    let mut ppm_raw: Vec<(u8, Vec<u8>)> = Vec::new();

    let mut pos = 4 + siz_len;
    while pos + 2 <= cs.len() {
        let marker = u16be(cs, pos).ok_or(JpxError::Invalid)?;
        if marker == 0xFF90 || marker == 0xFFD9 || marker == 0xFF93 {
            break;
        }
        pos += 2;
        if (0xFF30..=0xFF3F).contains(&marker) {
            continue;
        }
        let len = usize::from(u16be(cs, pos).ok_or(JpxError::Invalid)?);
        if len < 2 || pos + len > cs.len() {
            return Err(JpxError::Invalid);
        }
        let body = &cs[pos + 2..pos + len];
        match marker {
            0xFF52 => cod = Some(parse_cod(body)?),
            0xFF53 => {
                let base = cod.as_ref().ok_or(JpxError::Invalid)?;
                let (c, style) = parse_coc(body, num_comps, base)?;
                if c < num_comps {
                    coc[c] = Some(style);
                }
            }
            0xFF5C => qcd = Some(parse_qcd_body(body)?),
            0xFF5D => {
                let (c, off) = if num_comps < 257 {
                    (usize::from(*body.first().ok_or(JpxError::Invalid)?), 1)
                } else {
                    (usize::from(u16be(body, 0).ok_or(JpxError::Invalid)?), 2)
                };
                if c < num_comps {
                    qcc[c] = Some(parse_qcd_body(body.get(off..).ok_or(JpxError::Invalid)?)?);
                }
            }
            0xFF5E => {
                let (c, off) = if num_comps < 257 {
                    (usize::from(*body.first().ok_or(JpxError::Invalid)?), 1)
                } else {
                    (usize::from(u16be(body, 0).ok_or(JpxError::Invalid)?), 2)
                };
                if c < num_comps && body.get(off + 1).is_some() {
                    roi_shift[c] = body[off + 1];
                }
            }
            0xFF5F => poc = parse_poc_body(body, num_comps)?,
            0xFF60 if !body.is_empty() => {
                ppm_raw.push((body[0], body[1..].to_vec()));
            }
            _ => {}
        }
        pos += len;
    }

    for i in 1..ppm_raw.len() {
        let mut j = i;
        while j > 0 && ppm_raw[j - 1].0 > ppm_raw[j].0 {
            ppm_raw.swap(j - 1, j);
            j -= 1;
        }
    }
    let mut ppm_bytes = Vec::new();
    for (_, b) in ppm_raw {
        ppm_bytes.extend_from_slice(&b);
    }

    Ok((
        HeaderInfo {
            width,
            height,
            xsiz,
            ysiz,
            xosiz,
            yosiz,
            xtsiz,
            ytsiz,
            xtosiz,
            ytosiz,
            comps,
            cod: cod.ok_or(JpxError::Invalid)?,
            coc,
            qcd: qcd.ok_or(JpxError::Invalid)?,
            qcc,
            roi_shift,
            poc,
        },
        pos,
        ppm_bytes,
    ))
}

/// Probed JPEG2000 header metadata (mirrors `@office-document-viewer/wasm-media`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JpxHeader {
    /// Image width in pixels (`Xsiz - XOsiz`).
    pub width: u32,
    /// Image height in pixels (`Ysiz - YOsiz`).
    pub height: u32,
    /// Number of image components (`Csiz`).
    pub components: u16,
    /// Bit depth of component 0 (`1..=38`).
    pub bit_depth: u8,
    /// Whether component 0 samples are signed.
    pub signed: bool,
    /// Reversible 5/3 (`true`) vs irreversible 9/7 (`false`) wavelet.
    pub reversible: Option<bool>,
    /// Multi-component color transform (`RCT`/`ICT`) flag.
    pub mct: Option<bool>,
    /// Byte offset where the raw J2K codestream (`FF 4F FF 51`) begins.
    pub codestream_offset: usize,
    /// Whether input was wrapped in a JP2 box container (`true`) vs raw J2K (`false`).
    pub is_jp2_container: bool,
}

/// Probe a JP2 or raw J2K codestream header without decoding wavelets or bitplanes.
pub fn probe_header(bytes: &[u8]) -> Result<JpxHeader, JpxError> {
    let meta = parse_jp2_meta(bytes)?;
    let (hdr, _, _) = parse_main_header(meta.codestream)?;
    Ok(JpxHeader {
        width: hdr.width,
        height: hdr.height,
        components: hdr.comps.len() as u16,
        bit_depth: hdr.comps[0].bit_depth,
        signed: hdr.comps[0].signed == Signedness::Signed,
        reversible: Some(hdr.cod.wavelet == Wavelet::Reversible53),
        mct: Some(hdr.cod.mct != 0),
        codestream_offset: meta.codestream_offset,
        is_jp2_container: meta.is_jp2_container,
    })
}

fn push_usize(out: &mut Vec<u8>, mut n: usize) {
    if n == 0 {
        out.push(b'0');
        return;
    }
    let mut buf = [0u8; 20];
    let mut len = 0usize;
    while n > 0 {
        buf[len] = b'0' + (n % 10) as u8;
        n /= 10;
        len += 1;
    }
    while len > 0 {
        len -= 1;
        out.push(buf[len]);
    }
}

fn push_json_bool(out: &mut Vec<u8>, v: Option<bool>) {
    match v {
        Some(true) => out.extend_from_slice(b"true"),
        Some(false) => out.extend_from_slice(b"false"),
        None => out.extend_from_slice(b"null"),
    }
}

/// Probe a JP2/J2K stream and serialize [`JpxHeader`] as JSON.
pub fn probe_header_json(bytes: &[u8]) -> Result<Vec<u8>, JpxError> {
    let h = probe_header(bytes)?;
    let mut out = Vec::with_capacity(160);
    out.extend_from_slice(b"{\"width\":");
    push_usize(&mut out, h.width as usize);
    out.extend_from_slice(b",\"height\":");
    push_usize(&mut out, h.height as usize);
    out.extend_from_slice(b",\"components\":");
    push_usize(&mut out, usize::from(h.components));
    out.extend_from_slice(b",\"bitDepth\":");
    push_usize(&mut out, usize::from(h.bit_depth));
    out.extend_from_slice(b",\"signed\":");
    push_json_bool(&mut out, Some(h.signed));
    out.extend_from_slice(b",\"reversible\":");
    push_json_bool(&mut out, h.reversible);
    out.extend_from_slice(b",\"mct\":");
    push_json_bool(&mut out, h.mct);
    out.extend_from_slice(b",\"codestreamOffset\":");
    push_usize(&mut out, h.codestream_offset);
    out.extend_from_slice(b",\"isJp2Container\":");
    push_json_bool(&mut out, Some(h.is_jp2_container));
    out.push(b'}');
    Ok(out)
}

// ---------------------------------------------------------------------------
// Tag-Tree & Tier-2 Packet Reader
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct TagNode {
    value: u32,
    low: u32,
    known: bool,
}

struct TagTree {
    levels_w: Vec<usize>,
    offsets: Vec<usize>,
    nodes: Vec<TagNode>,
}

impl TagTree {
    fn new(w: usize, h: usize) -> Self {
        let mut levels_w = Vec::new();
        let mut offsets = Vec::new();
        let mut total = 0usize;
        let (mut cw, mut ch) = (w, h);
        loop {
            levels_w.push(cw);
            offsets.push(total);
            total += cw * ch;
            if cw <= 1 && ch <= 1 {
                break;
            }
            cw = cw.div_ceil(2);
            ch = ch.div_ceil(2);
        }
        Self {
            levels_w,
            offsets,
            nodes: vec![
                TagNode {
                    value: 0,
                    low: 0,
                    known: false,
                };
                total
            ],
        }
    }

    fn decode(
        &mut self,
        x: usize,
        y: usize,
        threshold: u32,
        reader: &mut PktBitReader<'_>,
    ) -> Result<Option<u32>, JpxError> {
        let depth = self.levels_w.len();
        let mut path = [0usize; 32];
        let (mut cx, mut cy) = (x, y);
        for level in 0..depth {
            let idx = self.offsets[level] + cy * self.levels_w[level] + cx;
            path[level] = idx;
            cx >>= 1;
            cy >>= 1;
        }
        let mut low = 0u32;
        for level in (0..depth).rev() {
            let idx = path[level];
            let node = &mut self.nodes[idx];
            if node.low < low {
                node.low = low;
            }
            while !node.known && node.low < threshold {
                if reader.read_bit()? == 1 {
                    node.value = node.low;
                    node.known = true;
                } else {
                    node.low += 1;
                }
            }
            if !node.known {
                return Ok(None);
            }
            low = node.value;
        }
        Ok(Some(low))
    }
}

struct PktBitReader<'a> {
    data: &'a [u8],
    pos: usize,
    cur: u8,
    bits_left: u8,
    next_is_7bit: bool,
}

impl<'a> PktBitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            pos: 0,
            cur: 0,
            bits_left: 0,
            next_is_7bit: false,
        }
    }

    fn read_bit(&mut self) -> Result<u32, JpxError> {
        if self.bits_left == 0 {
            let b = *self.data.get(self.pos).ok_or(JpxError::Invalid)?;
            self.pos += 1;
            self.cur = b;
            self.bits_left = if self.next_is_7bit { 7 } else { 8 };
            self.next_is_7bit = b == 0xFF;
        }
        self.bits_left -= 1;
        Ok(u32::from((self.cur >> self.bits_left) & 1))
    }

    fn read_bits(&mut self, n: u32) -> Result<u32, JpxError> {
        let mut val = 0u32;
        for _ in 0..n {
            val = (val << 1) | self.read_bit()?;
        }
        Ok(val)
    }

    fn align_byte(&mut self) -> Result<(), JpxError> {
        self.bits_left = 0;
        if self.next_is_7bit {
            if self.pos < self.data.len() {
                self.pos += 1;
            }
            self.next_is_7bit = false;
        }
        Ok(())
    }

    fn remaining(&self) -> &'a [u8] {
        &self.data[self.pos..]
    }

    fn take_bytes(&mut self, n: usize) -> Result<&'a [u8], JpxError> {
        let end = self.pos.checked_add(n).ok_or(JpxError::Invalid)?;
        let s = self.data.get(self.pos..end).ok_or(JpxError::Invalid)?;
        self.pos = end;
        Ok(s)
    }

    fn skip_sop(&mut self) {
        if self.data.get(self.pos..self.pos + 2) == Some(&[0xFF, 0x91])
            && self.pos + 6 <= self.data.len()
        {
            self.pos += 6;
        }
    }

    fn skip_eph(&mut self) {
        if self.data.get(self.pos..self.pos + 2) == Some(&[0xFF, 0x92]) {
            self.pos += 2;
        }
    }
}

// ---------------------------------------------------------------------------
// Tier-1 MQ Decoder (ISO 15444-1 Annex C)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct MqState {
    index: u8,
    mps: u8,
}

#[rustfmt::skip]
const MQ_QE: [u16; 47] = [
    0x5601, 0x3401, 0x1801, 0x0AC1, 0x0521, 0x0221, 0x5601, 0x5401,
    0x4801, 0x3801, 0x3001, 0x2401, 0x1C01, 0x1601, 0x5601, 0x5401,
    0x5101, 0x4801, 0x3801, 0x3401, 0x3001, 0x2801, 0x2401, 0x2201,
    0x1C01, 0x1801, 0x1601, 0x1401, 0x1201, 0x1101, 0x0AC1, 0x09C1,
    0x08A1, 0x0521, 0x0441, 0x02A1, 0x0221, 0x0141, 0x0111, 0x0085,
    0x0049, 0x0025, 0x0015, 0x0009, 0x0005, 0x0001, 0x5601,
];

#[rustfmt::skip]
const MQ_NMPS: [u8; 47] = [
     1,  2,  3,  4,  5, 38,  7,  8,
     9, 10, 11, 12, 13, 29, 15, 16,
    17, 18, 19, 20, 21, 22, 23, 24,
    25, 26, 27, 28, 29, 30, 31, 32,
    33, 34, 35, 36, 37, 38, 39, 40,
    41, 42, 43, 44, 45, 45, 46,
];

#[rustfmt::skip]
const MQ_NLPS: [u8; 47] = [
     1,  6,  9, 12, 29, 33,  6, 14,
    14, 14, 17, 18, 20, 21, 14, 14,
    15, 16, 17, 18, 19, 19, 20, 21,
    22, 23, 24, 25, 26, 27, 28, 29,
    30, 31, 32, 33, 34, 35, 36, 37,
    38, 39, 40, 41, 42, 43, 46,
];

#[rustfmt::skip]
const MQ_SWITCH: [bool; 47] = [
    true,  false, false, false, false, false, true,  false,
    false, false, false, false, false, false, true,  false,
    false, false, false, false, false, false, false, false,
    false, false, false, false, false, false, false, false,
    false, false, false, false, false, false, false, false,
    false, false, false, false, false, false, false,
];

struct MqDecoder<'a> {
    data: &'a [u8],
    bp: usize,
    cur_b: u8,
    c: u32,
    a: u32,
    ct: u32,
}

impl<'a> MqDecoder<'a> {
    fn new(data: &'a [u8]) -> Self {
        let b0 = data.first().copied().unwrap_or(0xFF);
        let mut dec = Self {
            data,
            bp: 0,
            cur_b: b0,
            c: u32::from(b0) << 16,
            a: 0x8000,
            ct: 0,
        };
        dec.bytein();
        dec.c <<= 7;
        dec.ct = dec.ct.saturating_sub(7);
        dec
    }

    fn bytein(&mut self) {
        if self.cur_b == 0xFF {
            let b1 = self.data.get(self.bp + 1).copied().unwrap_or(0xFF);
            if b1 > 0x8F {
                self.c += 0xFF00;
                self.ct = 8;
            } else {
                self.bp += 1;
                self.cur_b = b1;
                self.c += u32::from(b1) << 9;
                self.ct = 7;
            }
        } else {
            self.bp += 1;
            self.cur_b = self.data.get(self.bp).copied().unwrap_or(0xFF);
            self.c += u32::from(self.cur_b) << 8;
            self.ct = 8;
        }
    }

    fn renormd(&mut self) {
        loop {
            if self.ct == 0 {
                self.bytein();
            }
            self.a <<= 1;
            self.c = self.c.wrapping_shl(1);
            self.ct -= 1;
            if (self.a & 0x8000) != 0 {
                break;
            }
        }
    }

    fn decode(&mut self, cx: &mut MqState) -> u8 {
        let idx = cx.index as usize;
        let qe = u32::from(MQ_QE[idx]);
        self.a -= qe;
        let c_high = self.c >> 16;
        if c_high < qe {
            let d = if self.a < qe {
                cx.index = MQ_NMPS[idx];
                cx.mps
            } else {
                let d = 1 - cx.mps;
                if MQ_SWITCH[idx] {
                    cx.mps ^= 1;
                }
                cx.index = MQ_NLPS[idx];
                d
            };
            self.a = qe;
            self.renormd();
            d
        } else {
            self.c -= qe << 16;
            if (self.a & 0x8000) == 0 {
                let d = if self.a < qe {
                    let d = 1 - cx.mps;
                    if MQ_SWITCH[idx] {
                        cx.mps ^= 1;
                    }
                    cx.index = MQ_NLPS[idx];
                    d
                } else {
                    cx.index = MQ_NMPS[idx];
                    cx.mps
                };
                self.renormd();
                d
            } else {
                cx.mps
            }
        }
    }
}

struct RawBitReader<'a> {
    data: &'a [u8],
    pos: usize,
    cur: u8,
    bits_left: u8,
    next_is_7bit: bool,
}

impl<'a> RawBitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            pos: 0,
            cur: 0,
            bits_left: 0,
            next_is_7bit: false,
        }
    }

    fn read_bit(&mut self) -> u8 {
        if self.bits_left == 0 {
            let b = self.data.get(self.pos).copied().unwrap_or(0xFF);
            self.pos += 1;
            self.cur = b;
            self.bits_left = if self.next_is_7bit { 7 } else { 8 };
            self.next_is_7bit = b == 0xFF;
        }
        self.bits_left -= 1;
        (self.cur >> self.bits_left) & 1
    }
}

// ---------------------------------------------------------------------------
// EBCOT Bitplane Decoder (ISO 15444-1 Annex D)
// ---------------------------------------------------------------------------

const STATE_SIG: u8 = 0x01;
const STATE_REF: u8 = 0x02;
const STATE_VISITED: u8 = 0x04;
const STATE_SIGN: u8 = 0x08;

const CTX_RL: usize = 17;
const CTX_UNIFORM: usize = 18;

fn init_contexts() -> [MqState; 19] {
    let mut ctx = [MqState { index: 0, mps: 0 }; 19];
    ctx[0].index = 4;
    ctx[CTX_RL].index = 3;
    ctx[CTX_UNIFORM].index = 46;
    ctx
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PassKind {
    Spp,
    Mrp,
    Cleanup,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SegMode {
    Mq,
    Raw,
}

#[derive(Debug, Clone)]
struct CbSegment {
    data: Vec<u8>,
    passes: u32,
    mode: SegMode,
}

struct CodeBlock {
    x0: usize,
    y0: usize,
    w: usize,
    h: usize,
    included_before: bool,
    zbp: u32,
    lblock: u32,
    total_passes: u32,
    segments: Vec<CbSegment>,
}

fn neighbor_counts(
    flags: &[u8],
    w: usize,
    h: usize,
    x: usize,
    y: usize,
    stripe_end_y: usize,
    vsc: bool,
) -> (u8, u8, u8) {
    let is_sig = |nx: isize, ny: isize| -> u8 {
        if nx < 0 || ny < 0 || (nx as usize) >= w || (ny as usize) >= h {
            return 0;
        }
        if vsc && (ny as usize) >= stripe_end_y {
            return 0;
        }
        u8::from((flags[(ny as usize) * w + (nx as usize)] & STATE_SIG) != 0)
    };
    let ix = x as isize;
    let iy = y as isize;
    let h_cnt = is_sig(ix - 1, iy) + is_sig(ix + 1, iy);
    let v_cnt = is_sig(ix, iy - 1) + is_sig(ix, iy + 1);
    let d_cnt = is_sig(ix - 1, iy - 1)
        + is_sig(ix + 1, iy - 1)
        + is_sig(ix - 1, iy + 1)
        + is_sig(ix + 1, iy + 1);
    (h_cnt, v_cnt, d_cnt)
}

fn zc_context(orient: SubbandOrient, h_cnt: u8, v_cnt: u8, d_cnt: u8) -> usize {
    match orient {
        SubbandOrient::Ll | SubbandOrient::Lh => {
            if h_cnt == 2 {
                8
            } else if h_cnt == 1 {
                if v_cnt >= 1 {
                    7
                } else if d_cnt >= 1 {
                    6
                } else {
                    5
                }
            } else if v_cnt == 2 {
                4
            } else if v_cnt == 1 {
                3
            } else if d_cnt >= 2 {
                2
            } else if d_cnt == 1 {
                1
            } else {
                0
            }
        }
        SubbandOrient::Hl => {
            if v_cnt == 2 {
                8
            } else if v_cnt == 1 {
                if h_cnt >= 1 {
                    7
                } else if d_cnt >= 1 {
                    6
                } else {
                    5
                }
            } else if h_cnt == 2 {
                4
            } else if h_cnt == 1 {
                3
            } else if d_cnt >= 2 {
                2
            } else if d_cnt == 1 {
                1
            } else {
                0
            }
        }
        SubbandOrient::Hh => {
            let hv = h_cnt + v_cnt;
            if d_cnt >= 3 {
                8
            } else if d_cnt == 2 {
                if hv >= 1 {
                    7
                } else {
                    6
                }
            } else if d_cnt == 1 {
                if hv >= 2 {
                    5
                } else if hv == 1 {
                    4
                } else {
                    3
                }
            } else if hv >= 2 {
                2
            } else if hv == 1 {
                1
            } else {
                0
            }
        }
    }
}

fn sign_context(
    flags: &[u8],
    w: usize,
    h: usize,
    x: usize,
    y: usize,
    stripe_end_y: usize,
    vsc: bool,
) -> (usize, u8) {
    let contrib = |nx: isize, ny: isize| -> i8 {
        if nx < 0 || ny < 0 || (nx as usize) >= w || (ny as usize) >= h {
            return 0;
        }
        if vsc && (ny as usize) >= stripe_end_y {
            return 0;
        }
        let f = flags[(ny as usize) * w + (nx as usize)];
        if (f & STATE_SIG) == 0 {
            0
        } else if (f & STATE_SIGN) != 0 {
            -1
        } else {
            1
        }
    };
    let ix = x as isize;
    let iy = y as isize;
    let h_sum = (contrib(ix - 1, iy) + contrib(ix + 1, iy)).clamp(-1, 1);
    let v_sum = (contrib(ix, iy - 1) + contrib(ix, iy + 1)).clamp(-1, 1);
    if h_sum == 0 && v_sum == 0 {
        (9, 0)
    } else if h_sum == 0 {
        (10, u8::from(v_sum < 0))
    } else {
        let xor = u8::from(h_sum < 0);
        let v_rel = if h_sum < 0 { -v_sum } else { v_sum };
        let ctx = match v_rel {
            1 => 13,
            0 => 12,
            _ => 11,
        };
        (ctx, xor)
    }
}

enum PassDecoder<'a> {
    Mq(MqDecoder<'a>),
    Raw(RawBitReader<'a>),
}

impl<'a> PassDecoder<'a> {
    fn bit(&mut self, ctx: &mut [MqState; 19], cid: usize) -> u8 {
        match self {
            Self::Mq(mq) => mq.decode(&mut ctx[cid]),
            Self::Raw(raw) => raw.read_bit(),
        }
    }

    fn sign_bit(&mut self, ctx: &mut [MqState; 19], cid: usize, xor: u8) -> u8 {
        match self {
            Self::Mq(mq) => mq.decode(&mut ctx[cid]) ^ xor,
            Self::Raw(raw) => raw.read_bit(),
        }
    }
}

struct CbDecoded {
    mag: Vec<u32>,
    sign: Vec<u8>,
}

fn decode_codeblock(
    cb: &CodeBlock,
    orient: SubbandOrient,
    total_bp: u32,
    cb_style: u8,
) -> Option<CbDecoded> {
    if cb.w == 0 || cb.h == 0 || cb.total_passes == 0 || cb.zbp >= total_bp || total_bp > 30 {
        return None;
    }
    let n = cb.w * cb.h;
    let mut flags = vec![0u8; n];
    let mut mag = vec![0u32; n];
    let mut ctx = init_contexts();

    let vsc = (cb_style & 0x08) != 0;
    let reset_ctx = (cb_style & 0x02) != 0;
    let segsym = (cb_style & 0x20) != 0;

    let first_bp = total_bp - 1 - cb.zbp;
    let mut cur_bp = first_bp;
    let mut pass_kind = PassKind::Cleanup;
    let mut decoded_any = false;

    for seg in &cb.segments {
        let mut dec = match seg.mode {
            SegMode::Mq => PassDecoder::Mq(MqDecoder::new(&seg.data)),
            SegMode::Raw => PassDecoder::Raw(RawBitReader::new(&seg.data)),
        };

        for _ in 0..seg.passes {
            if decoded_any && pass_kind == PassKind::Spp {
                if cur_bp == 0 {
                    break;
                }
                cur_bp -= 1;
            }
            decoded_any = true;
            // Store shifted left by 1 so bit `cur_bp` carries the 0.5 reconstruction midpoint.
            let bit_sig = 3u32 << cur_bp;

            match pass_kind {
                PassKind::Spp => {
                    for y0 in (0..cb.h).step_by(4) {
                        let y_end = (y0 + 4).min(cb.h);
                        for x in 0..cb.w {
                            for y in y0..y_end {
                                let idx = y * cb.w + x;
                                if (flags[idx] & STATE_SIG) != 0 {
                                    continue;
                                }
                                let (hc, vc, dc) =
                                    neighbor_counts(&flags, cb.w, cb.h, x, y, y_end, vsc);
                                if hc + vc + dc == 0 {
                                    continue;
                                }
                                flags[idx] |= STATE_VISITED;
                                let cid = zc_context(orient, hc, vc, dc);
                                if dec.bit(&mut ctx, cid) == 1 {
                                    let (scid, sxor) =
                                        sign_context(&flags, cb.w, cb.h, x, y, y_end, vsc);
                                    let s = dec.sign_bit(&mut ctx, scid, sxor);
                                    flags[idx] |= STATE_SIG | (if s != 0 { STATE_SIGN } else { 0 });
                                    mag[idx] = bit_sig;
                                }
                            }
                        }
                    }
                    pass_kind = PassKind::Mrp;
                }
                PassKind::Mrp => {
                    let half_bit = 1u32 << cur_bp;
                    let val_bit = 1u32 << (cur_bp + 1);
                    for y0 in (0..cb.h).step_by(4) {
                        let y_end = (y0 + 4).min(cb.h);
                        for x in 0..cb.w {
                            for y in y0..y_end {
                                let idx = y * cb.w + x;
                                let f = flags[idx];
                                if (f & STATE_SIG) == 0 || (f & STATE_VISITED) != 0 {
                                    continue;
                                }
                                let cid = if (f & STATE_REF) != 0 {
                                    16
                                } else {
                                    let (hc, vc, dc) =
                                        neighbor_counts(&flags, cb.w, cb.h, x, y, y_end, vsc);
                                    if hc + vc + dc > 0 {
                                        15
                                    } else {
                                        14
                                    }
                                };
                                let bit = dec.bit(&mut ctx, cid);
                                if bit == 0 {
                                    mag[idx] &= !val_bit;
                                }
                                mag[idx] |= half_bit;
                                flags[idx] |= STATE_REF;
                            }
                        }
                    }
                    pass_kind = PassKind::Cleanup;
                }
                PassKind::Cleanup => {
                    for y0 in (0..cb.h).step_by(4) {
                        let y_end = (y0 + 4).min(cb.h);
                        for x in 0..cb.w {
                            let full_stripe = y0 + 4 <= cb.h;
                            let mut y = y0;
                            if full_stripe {
                                let mut all_clear = true;
                                for ry in y0..y0 + 4 {
                                    let idx = ry * cb.w + x;
                                    if (flags[idx] & (STATE_SIG | STATE_VISITED)) != 0 {
                                        all_clear = false;
                                        break;
                                    }
                                    let (hc, vc, dc) =
                                        neighbor_counts(&flags, cb.w, cb.h, x, ry, y_end, vsc);
                                    if hc + vc + dc != 0 {
                                        all_clear = false;
                                        break;
                                    }
                                }
                                if all_clear {
                                    if dec.bit(&mut ctx, CTX_RL) == 0 {
                                        continue;
                                    }
                                    let b1 = dec.bit(&mut ctx, CTX_UNIFORM);
                                    let b0 = dec.bit(&mut ctx, CTX_UNIFORM);
                                    let run = usize::from((b1 << 1) | b0);
                                    let ry = y0 + run;
                                    let idx = ry * cb.w + x;
                                    let (scid, sxor) =
                                        sign_context(&flags, cb.w, cb.h, x, ry, y_end, vsc);
                                    let s = dec.sign_bit(&mut ctx, scid, sxor);
                                    flags[idx] |= STATE_SIG | (if s != 0 { STATE_SIGN } else { 0 });
                                    mag[idx] = bit_sig;
                                    y = ry + 1;
                                }
                            }
                            while y < y_end {
                                let idx = y * cb.w + x;
                                if (flags[idx] & (STATE_SIG | STATE_VISITED)) == 0 {
                                    let (hc, vc, dc) =
                                        neighbor_counts(&flags, cb.w, cb.h, x, y, y_end, vsc);
                                    let cid = zc_context(orient, hc, vc, dc);
                                    if dec.bit(&mut ctx, cid) == 1 {
                                        let (scid, sxor) =
                                            sign_context(&flags, cb.w, cb.h, x, y, y_end, vsc);
                                        let s = dec.sign_bit(&mut ctx, scid, sxor);
                                        flags[idx] |=
                                            STATE_SIG | (if s != 0 { STATE_SIGN } else { 0 });
                                        mag[idx] = bit_sig;
                                    }
                                }
                                y += 1;
                            }
                        }
                    }
                    if segsym && seg.mode == SegMode::Mq {
                        for _ in 0..4 {
                            let _ = dec.bit(&mut ctx, CTX_UNIFORM);
                        }
                    }
                    for f in &mut flags {
                        *f &= !STATE_VISITED;
                    }
                    pass_kind = PassKind::Spp;
                }
            }
            if reset_ctx {
                ctx = init_contexts();
            }
        }
    }

    let sign = flags
        .into_iter()
        .map(|f| u8::from((f & STATE_SIGN) != 0))
        .collect();
    Some(CbDecoded { mag, sign })
}

// ---------------------------------------------------------------------------
// Inverse DWT (5/3 Reversible & 9/7 Irreversible)
// ---------------------------------------------------------------------------

fn reflect(mut idx: isize, n: usize) -> usize {
    let n_i = n as isize;
    while idx < 0 || idx >= n_i {
        if idx < 0 {
            idx = -idx;
        }
        if idx >= n_i {
            idx = 2 * (n_i - 1) - idx;
        }
    }
    idx as usize
}

fn idwt_1d_53(low: &[i32], high: &[i32], i0: usize, buf: &mut [i32]) {
    let n = low.len() + high.len();
    if n == 0 {
        return;
    }
    if n == 1 {
        buf[0] = if (i0 & 1) == 0 { low[0] } else { high[0] >> 1 };
        return;
    }
    if (i0 & 1) == 0 {
        for (k, &v) in low.iter().enumerate() {
            buf[2 * k] = v;
        }
        for (k, &v) in high.iter().enumerate() {
            buf[2 * k + 1] = v;
        }
    } else {
        for (k, &v) in high.iter().enumerate() {
            buf[2 * k] = v;
        }
        for (k, &v) in low.iter().enumerate() {
            buf[2 * k + 1] = v;
        }
    }
    let start_even = i0 & 1;
    for idx in (start_even..n).step_by(2) {
        let l = buf[reflect(idx as isize - 1, n)];
        let r = buf[reflect(idx as isize + 1, n)];
        buf[idx] -= (l + r + 2) >> 2;
    }
    let start_odd = 1 - start_even;
    for idx in (start_odd..n).step_by(2) {
        let l = buf[reflect(idx as isize - 1, n)];
        let r = buf[reflect(idx as isize + 1, n)];
        buf[idx] += (l + r) >> 1;
    }
}

fn idwt_1d_97(low: &[f64], high: &[f64], i0: usize, buf: &mut [f64]) {
    const ALPHA: f64 = -1.586_134_342_059_924;
    const BETA: f64 = -0.052_980_118_572_961;
    const GAMMA: f64 = 0.882_911_075_530_934;
    const DELTA: f64 = 0.443_506_852_043_971;
    const K: f64 = 1.230_174_104_914_001;
    const INV_K: f64 = 1.0 / K;

    let n = low.len() + high.len();
    if n == 0 {
        return;
    }
    if n == 1 {
        buf[0] = if (i0 & 1) == 0 { low[0] } else { high[0] * 0.5 };
        return;
    }
    if (i0 & 1) == 0 {
        for (k, &v) in low.iter().enumerate() {
            buf[2 * k] = v * K;
        }
        for (k, &v) in high.iter().enumerate() {
            buf[2 * k + 1] = v * INV_K;
        }
    } else {
        for (k, &v) in high.iter().enumerate() {
            buf[2 * k] = v * INV_K;
        }
        for (k, &v) in low.iter().enumerate() {
            buf[2 * k + 1] = v * K;
        }
    }
    let start_even = i0 & 1;
    let start_odd = 1 - start_even;
    for idx in (start_even..n).step_by(2) {
        let l = buf[reflect(idx as isize - 1, n)];
        let r = buf[reflect(idx as isize + 1, n)];
        buf[idx] -= DELTA * (l + r);
    }
    for idx in (start_odd..n).step_by(2) {
        let l = buf[reflect(idx as isize - 1, n)];
        let r = buf[reflect(idx as isize + 1, n)];
        buf[idx] -= GAMMA * (l + r);
    }
    for idx in (start_even..n).step_by(2) {
        let l = buf[reflect(idx as isize - 1, n)];
        let r = buf[reflect(idx as isize + 1, n)];
        buf[idx] -= BETA * (l + r);
    }
    for idx in (start_odd..n).step_by(2) {
        let l = buf[reflect(idx as isize - 1, n)];
        let r = buf[reflect(idx as isize + 1, n)];
        buf[idx] -= ALPHA * (l + r);
    }
}

struct DwtBands<'a, T> {
    ll: &'a [T],
    hl: &'a [T],
    lh: &'a [T],
    hh: &'a [T],
    wl: usize,
    wh: usize,
    hl_rows: usize,
    hh_rows: usize,
    x0: usize,
    y0: usize,
}

fn idwt_2d<T: Copy + Default>(
    b: DwtBands<'_, T>,
    idwt_1d: fn(&[T], &[T], usize, &mut [T]),
) -> Vec<T> {
    let w = b.wl + b.wh;
    let h = b.hl_rows + b.hh_rows;
    if w == 0 || h == 0 {
        return Vec::new();
    }
    let mut l_rows = vec![T::default(); w * b.hl_rows];
    for y in 0..b.hl_rows {
        idwt_1d(
            &b.ll[y * b.wl..(y + 1) * b.wl],
            &b.hl[y * b.wh..(y + 1) * b.wh],
            b.x0,
            &mut l_rows[y * w..(y + 1) * w],
        );
    }
    let mut h_rows = vec![T::default(); w * b.hh_rows];
    for y in 0..b.hh_rows {
        idwt_1d(
            &b.lh[y * b.wl..(y + 1) * b.wl],
            &b.hh[y * b.wh..(y + 1) * b.wh],
            b.x0,
            &mut h_rows[y * w..(y + 1) * w],
        );
    }
    let mut out = vec![T::default(); w * h];
    let mut col_l = vec![T::default(); b.hl_rows];
    let mut col_h = vec![T::default(); b.hh_rows];
    let mut col_out = vec![T::default(); h];
    for x in 0..w {
        for y in 0..b.hl_rows {
            col_l[y] = l_rows[y * w + x];
        }
        for y in 0..b.hh_rows {
            col_h[y] = h_rows[y * w + x];
        }
        idwt_1d(&col_l, &col_h, b.y0, &mut col_out);
        for y in 0..h {
            out[y * w + x] = col_out[y];
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Subband / Precinct / Tile Structure
// ---------------------------------------------------------------------------

struct Subband {
    orient: SubbandOrient,
    lev: usize,
    band_idx: usize,
    w: usize,
    h: usize,
    tbx0: usize,
    tby0: usize,
    xcb_sub: u8,
    ycb_sub: u8,
    cbx0: usize,
    cby0: usize,
    num_cbx: usize,
    num_cby: usize,
    cbs: Vec<CodeBlock>,
}

struct Precinct {
    // For each subband in resolution: indices into subband.cbs
    sb_cb_ranges: Vec<(usize, usize, usize, usize)>,
    incl_trees: Vec<Option<TagTree>>,
    zbp_trees: Vec<Option<TagTree>>,
}

struct Resolution {
    trx0: usize,
    try0: usize,
    w: usize,
    h: usize,
    num_px: usize,
    num_py: usize,
    subbands: Vec<Subband>,
    precincts: Vec<Precinct>,
}

struct TileComp {
    tcx0: usize,
    tcy0: usize,
    w: usize,
    h: usize,
    resolutions: Vec<Resolution>,
}

struct SubbandSpec {
    tcx0: usize,
    tcy0: usize,
    tcx1: usize,
    tcy1: usize,
    lev: usize,
    orient: SubbandOrient,
    band_idx: usize,
    xcb_sub: u8,
    ycb_sub: u8,
}

fn build_subband(spec: SubbandSpec) -> Subband {
    let SubbandSpec {
        tcx0,
        tcy0,
        tcx1,
        tcy1,
        lev,
        orient,
        band_idx,
        xcb_sub,
        ycb_sub,
    } = spec;
    let (xob, yob, full) = if lev == 0 {
        // Only used if num_decomp == 0 (LL0)
        (0i64, 0i64, 1i64)
    } else {
        let half = 1i64 << (lev - 1);
        let full = 1i64 << lev;
        match orient {
            SubbandOrient::Ll => (0, 0, full),
            SubbandOrient::Hl => (half, 0, full),
            SubbandOrient::Lh => (0, half, full),
            SubbandOrient::Hh => (half, half, full),
        }
    };
    let tbx0 = ceil_div_i64(tcx0 as i64 - xob, full).max(0) as usize;
    let tbx1 = ceil_div_i64(tcx1 as i64 - xob, full).max(0) as usize;
    let tby0 = ceil_div_i64(tcy0 as i64 - yob, full).max(0) as usize;
    let tby1 = ceil_div_i64(tcy1 as i64 - yob, full).max(0) as usize;
    let w = tbx1.saturating_sub(tbx0);
    let h = tby1.saturating_sub(tby0);
    if w == 0 || h == 0 {
        return Subband {
            orient,
            lev,
            band_idx,
            w: 0,
            h: 0,
            tbx0,
            tby0,
            xcb_sub,
            ycb_sub,
            cbx0: 0,
            cby0: 0,
            num_cbx: 0,
            num_cby: 0,
            cbs: Vec::new(),
        };
    }
    let cb_w = 1usize << xcb_sub;
    let cb_h = 1usize << ycb_sub;
    let cbx0 = tbx0 >> xcb_sub;
    let cbx1 = tbx1.div_ceil(cb_w);
    let cby0 = tby0 >> ycb_sub;
    let cby1 = tby1.div_ceil(cb_h);
    let num_cbx = cbx1 - cbx0;
    let num_cby = cby1 - cby0;
    let mut cbs = Vec::with_capacity(num_cbx * num_cby);
    for cby in cby0..cby1 {
        let sy0 = (cby << ycb_sub).max(tby0);
        let sy1 = ((cby + 1) << ycb_sub).min(tby1);
        for cbx in cbx0..cbx1 {
            let sx0 = (cbx << xcb_sub).max(tbx0);
            let sx1 = ((cbx + 1) << xcb_sub).min(tbx1);
            cbs.push(CodeBlock {
                x0: sx0 - tbx0,
                y0: sy0 - tby0,
                w: sx1 - sx0,
                h: sy1 - sy0,
                included_before: false,
                zbp: 0,
                lblock: 3,
                total_passes: 0,
                segments: Vec::new(),
            });
        }
    }
    Subband {
        orient,
        lev,
        band_idx,
        w,
        h,
        tbx0,
        tby0,
        xcb_sub,
        ycb_sub,
        cbx0,
        cby0,
        num_cbx,
        num_cby,
        cbs,
    }
}

fn build_tile_comp(
    tx0: u32,
    ty0: u32,
    tx1: u32,
    ty1: u32,
    comp: &CompSiz,
    style: &CodingStyle,
) -> TileComp {
    let tcx0 = ceil_div_u32(tx0, comp.xr_siz) as usize;
    let tcy0 = ceil_div_u32(ty0, comp.yr_siz) as usize;
    let tcx1 = ceil_div_u32(tx1, comp.xr_siz) as usize;
    let tcy1 = ceil_div_u32(ty1, comp.yr_siz) as usize;
    let w = tcx1.saturating_sub(tcx0);
    let h = tcy1.saturating_sub(tcy0);
    let n_l = style.num_decomp;
    let mut resolutions = Vec::with_capacity(n_l + 1);
    let mut band_idx = 0usize;

    for r in 0..=n_l {
        let scale = 1usize << (n_l - r);
        let trx0 = tcx0.div_ceil(scale);
        let try0 = tcy0.div_ceil(scale);
        let trx1 = tcx1.div_ceil(scale);
        let try1 = tcy1.div_ceil(scale);
        let rw = trx1.saturating_sub(trx0);
        let rh = try1.saturating_sub(try0);

        let (ppx, ppy) = style.precinct_at(r);
        let (px0, px1, py0, py1) = if rw == 0 || rh == 0 {
            (0, 0, 0, 0)
        } else {
            let pw = 1usize << ppx;
            let ph = 1usize << ppy;
            (
                trx0 >> ppx,
                trx1.div_ceil(pw),
                try0 >> ppy,
                try1.div_ceil(ph),
            )
        };
        let num_px = px1 - px0;
        let num_py = py1 - py0;

        let mut subbands = Vec::new();
        if r == 0 {
            let xcb_sub = style.xcb_exp.min(ppx);
            let ycb_sub = style.ycb_exp.min(ppy);
            subbands.push(build_subband(SubbandSpec {
                tcx0,
                tcy0,
                tcx1,
                tcy1,
                lev: n_l,
                orient: SubbandOrient::Ll,
                band_idx,
                xcb_sub,
                ycb_sub,
            }));
            band_idx += 1;
        } else {
            let lev = n_l + 1 - r;
            let xcb_sub = style.xcb_exp.min(ppx.saturating_sub(1));
            let ycb_sub = style.ycb_exp.min(ppy.saturating_sub(1));
            for orient in [SubbandOrient::Hl, SubbandOrient::Lh, SubbandOrient::Hh] {
                subbands.push(build_subband(SubbandSpec {
                    tcx0,
                    tcy0,
                    tcx1,
                    tcy1,
                    lev,
                    orient,
                    band_idx,
                    xcb_sub,
                    ycb_sub,
                }));
                band_idx += 1;
            }
        }

        let sub_ppx = if r == 0 { ppx } else { ppx.saturating_sub(1) };
        let sub_ppy = if r == 0 { ppy } else { ppy.saturating_sub(1) };

        let mut precincts = Vec::with_capacity(num_px * num_py);
        for py in py0..py1 {
            for px in px0..px1 {
                let mut sb_cb_ranges = Vec::with_capacity(subbands.len());
                let mut incl_trees = Vec::with_capacity(subbands.len());
                let mut zbp_trees = Vec::with_capacity(subbands.len());
                for sb in &subbands {
                    if sb.w == 0 || sb.h == 0 {
                        sb_cb_ranges.push((0, 0, 0, 0));
                        incl_trees.push(None);
                        zbp_trees.push(None);
                        continue;
                    }
                    let psx0 = (px << sub_ppx).max(sb.tbx0);
                    let psx1 = ((px + 1) << sub_ppx).min(sb.tbx0 + sb.w);
                    let psy0 = (py << sub_ppy).max(sb.tby0);
                    let psy1 = ((py + 1) << sub_ppy).min(sb.tby0 + sb.h);
                    if psx0 >= psx1 || psy0 >= psy1 {
                        sb_cb_ranges.push((0, 0, 0, 0));
                        incl_trees.push(None);
                        zbp_trees.push(None);
                        continue;
                    }
                    let c_x0 = (psx0 >> sb.xcb_sub).saturating_sub(sb.cbx0);
                    let c_x1 = psx1
                        .div_ceil(1usize << sb.xcb_sub)
                        .saturating_sub(sb.cbx0)
                        .min(sb.num_cbx);
                    let c_y0 = (psy0 >> sb.ycb_sub).saturating_sub(sb.cby0);
                    let c_y1 = psy1
                        .div_ceil(1usize << sb.ycb_sub)
                        .saturating_sub(sb.cby0)
                        .min(sb.num_cby);
                    let tw = c_x1.saturating_sub(c_x0);
                    let th = c_y1.saturating_sub(c_y0);
                    sb_cb_ranges.push((c_x0, c_x1, c_y0, c_y1));
                    if tw > 0 && th > 0 {
                        incl_trees.push(Some(TagTree::new(tw, th)));
                        zbp_trees.push(Some(TagTree::new(tw, th)));
                    } else {
                        incl_trees.push(None);
                        zbp_trees.push(None);
                    }
                }
                precincts.push(Precinct {
                    sb_cb_ranges,
                    incl_trees,
                    zbp_trees,
                });
            }
        }

        resolutions.push(Resolution {
            trx0,
            try0,
            w: rw,
            h: rh,
            num_px,
            num_py,
            subbands,
            precincts,
        });
    }

    TileComp {
        tcx0,
        tcy0,
        w,
        h,
        resolutions,
    }
}

fn read_num_passes(r: &mut PktBitReader<'_>) -> Result<u32, JpxError> {
    if r.read_bit()? == 0 {
        return Ok(1);
    }
    if r.read_bit()? == 0 {
        return Ok(2);
    }
    let next2 = r.read_bits(2)?;
    if next2 < 3 {
        return Ok(3 + next2);
    }
    let next5 = r.read_bits(5)?;
    if next5 < 31 {
        return Ok(6 + next5);
    }
    Ok(37 + r.read_bits(7)?)
}

fn split_pass_segments(prev_passes: u32, n_cp: u32, cb_style: u8) -> Vec<(u32, SegMode)> {
    let termall = (cb_style & 0x04) != 0;
    let bypass = (cb_style & 0x01) != 0;
    if !termall && !bypass {
        return vec![(n_cp, SegMode::Mq)];
    }
    if termall {
        let mut out = Vec::with_capacity(n_cp as usize);
        for offset in 0..n_cp {
            let p = prev_passes + offset;
            let mode = if bypass && p >= 10 && ((p - 10) % 3) < 2 {
                SegMode::Raw
            } else {
                SegMode::Mq
            };
            out.push((1, mode));
        }
        return out;
    }
    // Selective arithmetic coding bypass without termall
    let mut out = Vec::new();
    let mut rem = n_cp;
    let mut p = prev_passes;
    while rem > 0 {
        if p < 10 {
            let take = rem.min(10 - p);
            out.push((take, SegMode::Mq));
            p += take;
            rem -= take;
        } else {
            let phase = (p - 10) % 3;
            if phase < 2 {
                let take = rem.min(2 - phase);
                out.push((take, SegMode::Raw));
                p += take;
                rem -= take;
            } else {
                out.push((1, SegMode::Mq));
                p += 1;
                rem -= 1;
            }
        }
    }
    out
}

type PendingSegs = Vec<(usize, SegMode, u32)>;
type PendingBlock = (usize, usize, PendingSegs);

struct PacketReaders<'a, 'b> {
    hdr: &'b mut PktBitReader<'a>,
    body: &'b mut PktBitReader<'a>,
    separate_hdr: bool,
    use_sop: bool,
    use_eph: bool,
}

fn read_packet(
    tcomp: &mut TileComp,
    res_idx: usize,
    prec_idx: usize,
    layer: usize,
    cb_style: u8,
    readers: &mut PacketReaders<'_, '_>,
) -> Result<(), JpxError> {
    let res = &mut tcomp.resolutions[res_idx];
    if prec_idx >= res.precincts.len() {
        return Ok(());
    }
    if readers.use_sop {
        readers.body.skip_sop();
    }
    let hr: &mut PktBitReader<'_> = if readers.separate_hdr {
        readers.hdr
    } else {
        readers.body
    };
    if hr.remaining().is_empty() {
        return Ok(());
    }
    let non_empty = hr.read_bit()?;
    if non_empty == 0 {
        hr.align_byte()?;
        if readers.use_eph {
            hr.skip_eph();
        }
        return Ok(());
    }

    let prec = &mut res.precincts[prec_idx];
    let mut pending: Vec<PendingBlock> = Vec::new();
    let layer_u32 = layer as u32;

    for (sb_idx, sb) in res.subbands.iter_mut().enumerate() {
        let (cx0, cx1, cy0, cy1) = prec.sb_cb_ranges[sb_idx];
        let (Some(incl_tree), Some(zbp_tree)) =
            (&mut prec.incl_trees[sb_idx], &mut prec.zbp_trees[sb_idx])
        else {
            continue;
        };
        for cby in cy0..cy1 {
            for cbx in cx0..cx1 {
                let cb_idx = cby * sb.num_cbx + cbx;
                let cb = &mut sb.cbs[cb_idx];
                let tx = cbx - cx0;
                let ty = cby - cy0;
                let included = if !cb.included_before {
                    let first = incl_tree.decode(tx, ty, layer_u32 + 1, hr)?;
                    if first.is_some_and(|v| v <= layer_u32) {
                        cb.included_before = true;
                        cb.zbp = zbp_tree.decode(tx, ty, u32::MAX, hr)?.unwrap_or(0);
                        true
                    } else {
                        false
                    }
                } else {
                    hr.read_bit()? == 1
                };
                if !included {
                    continue;
                }
                let n_cp = read_num_passes(hr)?;
                while hr.read_bit()? == 1 {
                    cb.lblock += 1;
                }
                let segs = split_pass_segments(cb.total_passes, n_cp, cb_style);
                let mut seg_lens = Vec::with_capacity(segs.len());
                for (seg_passes, mode) in segs {
                    let nbits = cb.lblock + floor_log2(seg_passes);
                    let dlen = hr.read_bits(nbits)? as usize;
                    seg_lens.push((dlen, mode, seg_passes));
                }
                cb.total_passes += n_cp;
                pending.push((sb_idx, cb_idx, seg_lens));
            }
        }
    }

    hr.align_byte()?;
    if readers.use_eph {
        hr.skip_eph();
    }

    for (sb_idx, cb_idx, seg_lens) in pending {
        let cb = &mut res.subbands[sb_idx].cbs[cb_idx];
        for (dlen, mode, seg_passes) in seg_lens {
            let chunk = readers.body.take_bytes(dlen)?;
            let can_append = cb
                .segments
                .last()
                .is_some_and(|s| s.mode == mode && (cb_style & 0x04) == 0 && mode == SegMode::Mq);
            if can_append && (cb_style & 0x01) == 0 {
                if let Some(last) = cb.segments.last_mut() {
                    last.data.extend_from_slice(chunk);
                    last.passes += seg_passes;
                }
            } else {
                cb.segments.push(CbSegment {
                    data: chunk.to_vec(),
                    passes: seg_passes,
                    mode,
                });
            }
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
fn pow2_f64(exp: i32) -> f64 {
    let clamped = exp.clamp(-1022, 1023);
    f64::from_bits(((1023 + clamped) as u64) << 52)
}
// ---------------------------------------------------------------------------

struct TileData<'a> {
    cod: Option<CodingStyle>,
    coc: Vec<Option<CodingStyle>>,
    qcd: Option<QuantParams>,
    qcc: Vec<Option<QuantParams>>,
    roi_shift: Vec<Option<u8>>,
    poc: Option<Vec<PocEntry>>,
    ppt_chunks: Vec<(u8, &'a [u8])>,
    sod_chunks: Vec<&'a [u8]>,
}

fn precinct_step(r_siz: u32, p_exp: u8, num_decomp: usize, r: usize) -> u32 {
    let shift = usize::from(p_exp) + num_decomp - r;
    if shift >= 32 {
        0
    } else {
        r_siz.checked_shl(shift as u32).unwrap_or(0)
    }
}

struct GridQuery<'a> {
    tx0: u32,
    ty0: u32,
    tx1: u32,
    ty1: u32,
    comps: &'a [CompSiz],
    style_for: &'a dyn Fn(usize) -> &'a CodingStyle,
    cs: usize,
    ce: usize,
    rs: usize,
    re: usize,
}

fn collect_precinct_grid(q: &GridQuery<'_>) -> (Vec<u32>, Vec<u32>) {
    let mut x_coords: Vec<u32> = vec![q.tx0];
    let mut y_coords: Vec<u32> = vec![q.ty0];
    for (c, comp) in q.comps.iter().enumerate().take(q.ce).skip(q.cs) {
        let style = (q.style_for)(c);
        for r in q.rs..q.re.min(style.num_decomp + 1) {
            let (ppx, ppy) = style.precinct_at(r);
            let sx = precinct_step(comp.xr_siz, ppx, style.num_decomp, r);
            let sy = precinct_step(comp.yr_siz, ppy, style.num_decomp, r);
            if let Some(q0) = q.tx0.checked_div(sx) {
                let mut x = q0 * sx;
                while x < q.tx1 {
                    if x > q.tx0 {
                        x_coords.push(x);
                    }
                    x = x.saturating_add(sx);
                }
            }
            if let Some(q0) = q.ty0.checked_div(sy) {
                let mut y = q0 * sy;
                while y < q.ty1 {
                    if y > q.ty0 {
                        y_coords.push(y);
                    }
                    y = y.saturating_add(sy);
                }
            }
        }
    }
    ins_sort_u32_dedup(&mut x_coords);
    ins_sort_u32_dedup(&mut y_coords);
    (x_coords, y_coords)
}

struct SpatialVisit<'a> {
    comps: &'a [CompSiz],
    style: &'a CodingStyle,
    tx0: u32,
    ty0: u32,
    c: usize,
    r: usize,
    x: u32,
    y: u32,
    le: usize,
}

fn visit_spatial_precinct(
    tile_comps: &mut [TileComp],
    v: &SpatialVisit<'_>,
    readers: &mut PacketReaders<'_, '_>,
) -> Result<(), JpxError> {
    if v.r > v.style.num_decomp {
        return Ok(());
    }
    let (ppx, ppy) = v.style.precinct_at(v.r);
    let sx = precinct_step(v.comps[v.c].xr_siz, ppx, v.style.num_decomp, v.r);
    let sy = precinct_step(v.comps[v.c].yr_siz, ppy, v.style.num_decomp, v.r);
    if !((v.x == v.tx0) || (sx > 0 && v.x.is_multiple_of(sx)))
        || !((v.y == v.ty0) || (sy > 0 && v.y.is_multiple_of(sy)))
    {
        return Ok(());
    }
    let res = &tile_comps[v.c].resolutions[v.r];
    if res.num_px == 0 || res.num_py == 0 {
        return Ok(());
    }
    let p_mask_x = (1usize << ppx) - 1;
    let p_mask_y = (1usize << ppy) - 1;
    // ISO/IEC 15444-1 §B.12.1.3: if tx0 precedes an aligned trx0*x_div boundary that is a multiple
    // of sx, that aligned coordinate will visit px=0; avoid double-reading precinct 0 at v.x == v.tx0.
    if v.x == v.tx0 && sx > 0 && !v.tx0.is_multiple_of(sx) && (res.trx0 & p_mask_x) == 0 {
        return Ok(());
    }
    if v.y == v.ty0 && sy > 0 && !v.ty0.is_multiple_of(sy) && (res.try0 & p_mask_y) == 0 {
        return Ok(());
    }
    let x_div = v.comps[v.c]
        .xr_siz
        .checked_shl((v.style.num_decomp - v.r) as u32)
        .unwrap_or(0);
    let y_div = v.comps[v.c]
        .yr_siz
        .checked_shl((v.style.num_decomp - v.r) as u32)
        .unwrap_or(0);
    let px = if v.x == v.tx0 || x_div == 0 {
        0
    } else {
        (ceil_div_u32(v.x, x_div) as usize >> ppx).saturating_sub(res.trx0 >> ppx)
    };
    let py = if v.y == v.ty0 || y_div == 0 {
        0
    } else {
        (ceil_div_u32(v.y, y_div) as usize >> ppy).saturating_sub(res.try0 >> ppy)
    };
    if px < res.num_px && py < res.num_py {
        let p = py * res.num_px + px;
        for l in 0..v.le {
            read_packet(&mut tile_comps[v.c], v.r, p, l, v.style.cb_style, readers)?;
        }
    }
    Ok(())
}

fn decode_tile(
    tile_idx: usize,
    num_tx: usize,
    hdr: &HeaderInfo,
    td: &TileData<'_>,
    ppm_bytes: &[u8],
    out_comps: &mut [Vec<i32>],
    comp_dims: &[(usize, usize, usize, usize)],
) -> Result<(), JpxError> {
    let tx = tile_idx % num_tx;
    let ty = tile_idx / num_tx;
    let tx0 = hdr.xosiz.max(hdr.xtosiz + (tx as u32) * hdr.xtsiz);
    let ty0 = hdr.yosiz.max(hdr.ytosiz + (ty as u32) * hdr.ytsiz);
    let tx1 = hdr.xsiz.min(hdr.xtosiz + ((tx as u32) + 1) * hdr.xtsiz);
    let ty1 = hdr.ysiz.min(hdr.ytosiz + ((ty as u32) + 1) * hdr.ytsiz);
    if tx0 >= tx1 || ty0 >= ty1 {
        return Ok(());
    }

    let tile_cod = td.cod.as_ref().unwrap_or(&hdr.cod);
    let tile_qcd = td.qcd.as_ref().unwrap_or(&hdr.qcd);
    let style_for = |c: usize| -> &CodingStyle {
        td.coc[c]
            .as_ref()
            .or_else(|| hdr.coc[c].as_ref())
            .unwrap_or(tile_cod)
    };
    let quant_for = |c: usize| -> &QuantParams {
        td.qcc[c]
            .as_ref()
            .or_else(|| hdr.qcc[c].as_ref())
            .unwrap_or(tile_qcd)
    };
    let roi_for = |c: usize| -> u8 { td.roi_shift[c].unwrap_or(hdr.roi_shift[c]) };

    let num_comps = hdr.comps.len();
    let mut tile_comps = Vec::with_capacity(num_comps);
    let mut max_res = 0usize;
    for (c, comp) in hdr.comps.iter().enumerate() {
        let style = style_for(c);
        max_res = max_res.max(style.num_decomp + 1);
        tile_comps.push(build_tile_comp(tx0, ty0, tx1, ty1, comp, style));
    }

    let mut combined_sod = Vec::new();
    for ch in &td.sod_chunks {
        combined_sod.extend_from_slice(ch);
    }
    let mut combined_ppt = Vec::new();
    if !td.ppt_chunks.is_empty() {
        let mut ppt_order: Vec<usize> = (0..td.ppt_chunks.len()).collect();
        for i in 1..ppt_order.len() {
            let mut j = i;
            while j > 0 && td.ppt_chunks[ppt_order[j - 1]].0 > td.ppt_chunks[ppt_order[j]].0 {
                ppt_order.swap(j - 1, j);
                j -= 1;
            }
        }
        for i in ppt_order {
            combined_ppt.extend_from_slice(td.ppt_chunks[i].1);
        }
    }
    let separate_hdr = !combined_ppt.is_empty() || !ppm_bytes.is_empty();
    let hdr_slice = if !combined_ppt.is_empty() {
        combined_ppt.as_slice()
    } else {
        ppm_bytes
    };
    let mut hdr_reader = PktBitReader::new(hdr_slice);
    let mut body_reader = PktBitReader::new(&combined_sod);

    let default_poc = [PocEntry {
        rs: 0,
        cs: 0,
        le: tile_cod.num_layers,
        re: max_res,
        ce: num_comps,
        prog: tile_cod.progression,
    }];
    let poc_slice: &[PocEntry] = match &td.poc {
        Some(p) if !p.is_empty() => p.as_slice(),
        _ if !hdr.poc.is_empty() => hdr.poc.as_slice(),
        _ => &default_poc,
    };

    let mut seen_packets = vec![false; tile_cod.num_layers * max_res * num_comps * 256];
    let mut readers = PacketReaders {
        hdr: &mut hdr_reader,
        body: &mut body_reader,
        separate_hdr,
        use_sop: tile_cod.use_sop,
        use_eph: tile_cod.use_eph,
    };

    for poc in poc_slice {
        let le = poc.le.min(tile_cod.num_layers);
        let re = poc.re.min(max_res);
        let ce = poc.ce.min(num_comps);
        match poc.prog {
            Progression::Lrcp => {
                for l in 0..le {
                    for r in poc.rs..re {
                        for (c, tc) in tile_comps.iter_mut().enumerate().take(ce).skip(poc.cs) {
                            let np = tc.resolutions.get(r).map_or(0, |rs| rs.precincts.len());
                            let cb_style = style_for(c).cb_style;
                            for p in 0..np {
                                if np <= 256 {
                                    let k = ((l * max_res + r) * num_comps + c) * 256 + p;
                                    if seen_packets[k] {
                                        continue;
                                    }
                                    seen_packets[k] = true;
                                }
                                read_packet(tc, r, p, l, cb_style, &mut readers)?;
                            }
                        }
                    }
                }
            }
            Progression::Rlcp => {
                for r in poc.rs..re {
                    for l in 0..le {
                        for (c, tc) in tile_comps.iter_mut().enumerate().take(ce).skip(poc.cs) {
                            let np = tc.resolutions.get(r).map_or(0, |rs| rs.precincts.len());
                            let cb_style = style_for(c).cb_style;
                            for p in 0..np {
                                read_packet(tc, r, p, l, cb_style, &mut readers)?;
                            }
                        }
                    }
                }
            }
            Progression::Rpcl => {
                for r in poc.rs..re {
                    let (x_coords, y_coords) = collect_precinct_grid(&GridQuery {
                        tx0,
                        ty0,
                        tx1,
                        ty1,
                        comps: &hdr.comps,
                        style_for: &style_for,
                        cs: poc.cs,
                        ce,
                        rs: r,
                        re: r + 1,
                    });
                    for &y in &y_coords {
                        for &x in &x_coords {
                            for c in poc.cs..ce {
                                visit_spatial_precinct(
                                    &mut tile_comps,
                                    &SpatialVisit {
                                        comps: &hdr.comps,
                                        style: style_for(c),
                                        tx0,
                                        ty0,
                                        c,
                                        r,
                                        x,
                                        y,
                                        le,
                                    },
                                    &mut readers,
                                )?;
                            }
                        }
                    }
                }
            }
            Progression::Pcrl => {
                let (x_coords, y_coords) = collect_precinct_grid(&GridQuery {
                    tx0,
                    ty0,
                    tx1,
                    ty1,
                    comps: &hdr.comps,
                    style_for: &style_for,
                    cs: poc.cs,
                    ce,
                    rs: poc.rs,
                    re,
                });
                for &y in &y_coords {
                    for &x in &x_coords {
                        for c in poc.cs..ce {
                            for r in poc.rs..re {
                                visit_spatial_precinct(
                                    &mut tile_comps,
                                    &SpatialVisit {
                                        comps: &hdr.comps,
                                        style: style_for(c),
                                        tx0,
                                        ty0,
                                        c,
                                        r,
                                        x,
                                        y,
                                        le,
                                    },
                                    &mut readers,
                                )?;
                            }
                        }
                    }
                }
            }
            Progression::Cprl => {
                for c in poc.cs..ce {
                    let (x_coords, y_coords) = collect_precinct_grid(&GridQuery {
                        tx0,
                        ty0,
                        tx1,
                        ty1,
                        comps: &hdr.comps,
                        style_for: &style_for,
                        cs: c,
                        ce: c + 1,
                        rs: poc.rs,
                        re,
                    });
                    for &y in &y_coords {
                        for &x in &x_coords {
                            for r in poc.rs..re {
                                visit_spatial_precinct(
                                    &mut tile_comps,
                                    &SpatialVisit {
                                        comps: &hdr.comps,
                                        style: style_for(c),
                                        tx0,
                                        ty0,
                                        c,
                                        r,
                                        x,
                                        y,
                                        le,
                                    },
                                    &mut readers,
                                )?;
                            }
                        }
                    }
                }
            }
        }
    }

    // Reconstruct each tile-component
    let mut tile_bufs_i32: Vec<Vec<i32>> = Vec::with_capacity(num_comps);
    let mut tile_bufs_f64: Vec<Vec<f64>> = Vec::with_capacity(num_comps);
    // ISO/IEC 15444-1 Annex G.1: RCT/ICT require >= 3 components with identical tile dimensions & wavelet.
    let mct_compatible = num_comps >= 3
        && tile_cod.mct != 0
        && tile_comps[0].w == tile_comps[1].w
        && tile_comps[0].h == tile_comps[1].h
        && tile_comps[0].w == tile_comps[2].w
        && tile_comps[0].h == tile_comps[2].h
        && style_for(0).wavelet == style_for(1).wavelet
        && style_for(0).wavelet == style_for(2).wavelet;
    let use_ict = mct_compatible && style_for(0).wavelet == Wavelet::Irreversible97;
    let use_rct = mct_compatible && style_for(0).wavelet == Wavelet::Reversible53;

    for c in 0..num_comps {
        let style = style_for(c);
        let quant = quant_for(c);
        let roi = roi_for(c);
        let tc = &tile_comps[c];
        let bit_depth = i32::from(hdr.comps[c].bit_depth);

        if style.wavelet == Wavelet::Reversible53 {
            let mut ll = Vec::new();
            for (r_idx, res) in tc.resolutions.iter().enumerate() {
                if r_idx == 0 {
                    let sb = &res.subbands[0];
                    ll = vec![0i32; sb.w * sb.h];
                    let step = quant.step_for_band(sb.lev, style.num_decomp, sb.band_idx);
                    let total_bp = u32::from(quant.guard_bits) + u32::from(step.epsilon) - 1;
                    for cb in &sb.cbs {
                        if let Some(dec) = decode_codeblock(cb, sb.orient, total_bp, style.cb_style)
                        {
                            fill_subband_i32(cb, &dec, roi, sb.w, &mut ll);
                        }
                    }
                } else {
                    let mut bands: [Vec<i32>; 3] = [Vec::new(), Vec::new(), Vec::new()];
                    for (bi, sb) in res.subbands.iter().enumerate() {
                        let mut buf = vec![0i32; sb.w * sb.h];
                        let step = quant.step_for_band(sb.lev, style.num_decomp, sb.band_idx);
                        let total_bp = u32::from(quant.guard_bits) + u32::from(step.epsilon) - 1;
                        for cb in &sb.cbs {
                            if let Some(dec) =
                                decode_codeblock(cb, sb.orient, total_bp, style.cb_style)
                            {
                                fill_subband_i32(cb, &dec, roi, sb.w, &mut buf);
                            }
                        }
                        bands[bi] = buf;
                    }
                    let prev_res = &tc.resolutions[r_idx - 1];
                    ll = idwt_2d(
                        DwtBands {
                            ll: &ll,
                            hl: &bands[0],
                            lh: &bands[1],
                            hh: &bands[2],
                            wl: prev_res.w,
                            wh: res.subbands[0].w,
                            hl_rows: prev_res.h,
                            hh_rows: res.subbands[1].h,
                            x0: res.trx0,
                            y0: res.try0,
                        },
                        idwt_1d_53,
                    );
                }
            }
            tile_bufs_i32.push(ll);
            tile_bufs_f64.push(Vec::new());
        } else {
            let mut ll = Vec::new();
            for (r_idx, res) in tc.resolutions.iter().enumerate() {
                if r_idx == 0 {
                    let sb = &res.subbands[0];
                    ll = vec![0.0f64; sb.w * sb.h];
                    let step = quant.step_for_band(sb.lev, style.num_decomp, sb.band_idx);
                    let total_bp = u32::from(quant.guard_bits) + u32::from(step.epsilon) - 1;
                    let r_b = bit_depth;
                    let delta = pow2_f64(r_b - i32::from(step.epsilon))
                        * (1.0 + f64::from(step.mu) / 2048.0);
                    for cb in &sb.cbs {
                        if let Some(dec) = decode_codeblock(cb, sb.orient, total_bp, style.cb_style)
                        {
                            fill_subband_f64(cb, &dec, roi, delta, sb.w, &mut ll);
                        }
                    }
                } else {
                    let mut bands: [Vec<f64>; 3] = [Vec::new(), Vec::new(), Vec::new()];
                    for (bi, sb) in res.subbands.iter().enumerate() {
                        let mut buf = vec![0.0f64; sb.w * sb.h];
                        let step = quant.step_for_band(sb.lev, style.num_decomp, sb.band_idx);
                        let total_bp = u32::from(quant.guard_bits) + u32::from(step.epsilon) - 1;
                        let gain = match sb.orient {
                            SubbandOrient::Ll => 0,
                            SubbandOrient::Hl | SubbandOrient::Lh => 1,
                            SubbandOrient::Hh => 2,
                        };
                        let r_b = bit_depth + gain;
                        let delta = pow2_f64(r_b - i32::from(step.epsilon))
                            * (1.0 + f64::from(step.mu) / 2048.0);
                        for cb in &sb.cbs {
                            if let Some(dec) =
                                decode_codeblock(cb, sb.orient, total_bp, style.cb_style)
                            {
                                fill_subband_f64(cb, &dec, roi, delta, sb.w, &mut buf);
                            }
                        }
                        bands[bi] = buf;
                    }
                    let prev_res = &tc.resolutions[r_idx - 1];
                    ll = idwt_2d(
                        DwtBands {
                            ll: &ll,
                            hl: &bands[0],
                            lh: &bands[1],
                            hh: &bands[2],
                            wl: prev_res.w,
                            wh: res.subbands[0].w,
                            hl_rows: prev_res.h,
                            hh_rows: res.subbands[1].h,
                            x0: res.trx0,
                            y0: res.try0,
                        },
                        idwt_1d_97,
                    );
                }
            }
            if !(use_ict && c < 3) {
                let int_vals: Vec<i32> = ll.into_iter().map(round_i32).collect();
                tile_bufs_i32.push(int_vals);
                tile_bufs_f64.push(Vec::new());
            } else {
                tile_bufs_i32.push(Vec::new());
                tile_bufs_f64.push(ll);
            }
        }
    }

    if use_rct {
        let len = tile_bufs_i32[0]
            .len()
            .min(tile_bufs_i32[1].len())
            .min(tile_bufs_i32[2].len());
        let (b0, rest) = tile_bufs_i32.split_at_mut(1);
        let (b1, b2) = rest.split_at_mut(1);
        for i in 0..len {
            let y0 = b0[0][i];
            let y1 = b1[0][i];
            let y2 = b2[0][i];
            let g = y0 - ((y2 + y1) >> 2);
            let r = y2 + g;
            let b = y1 + g;
            b0[0][i] = r;
            b1[0][i] = g;
            b2[0][i] = b;
        }
    } else if use_ict {
        let len = tile_bufs_f64[0]
            .len()
            .min(tile_bufs_f64[1].len())
            .min(tile_bufs_f64[2].len());
        let mut r_buf = vec![0i32; len];
        let mut g_buf = vec![0i32; len];
        let mut b_buf = vec![0i32; len];
        for i in 0..len {
            let y0 = tile_bufs_f64[0][i];
            let y1 = tile_bufs_f64[1][i];
            let y2 = tile_bufs_f64[2][i];
            r_buf[i] = round_i32(y0 + 1.402 * y2);
            g_buf[i] = round_i32(y0 - 0.344_136 * y1 - 0.714_136 * y2);
            b_buf[i] = round_i32(y0 + 1.772 * y1);
        }
        tile_bufs_i32[0] = r_buf;
        tile_bufs_i32[1] = g_buf;
        tile_bufs_i32[2] = b_buf;
        for c in 3..num_comps {
            if tile_bufs_i32[c].is_empty() && !tile_bufs_f64[c].is_empty() {
                tile_bufs_i32[c] = tile_bufs_f64[c].iter().copied().map(round_i32).collect();
            }
        }
    }

    // Copy tile-components into component canvases with DC level shift
    for c in 0..num_comps {
        let tc = &tile_comps[c];
        let (cx0, cy0, cw, ch) = comp_dims[c];
        let shift = if hdr.comps[c].bit_depth <= 31 {
            1i32 << (hdr.comps[c].bit_depth - 1)
        } else {
            0
        };
        let src = &tile_bufs_i32[c];
        let dst = &mut out_comps[c];
        for y in 0..tc.h {
            let dy = tc.tcy0 + y - cy0;
            if dy >= ch {
                continue;
            }
            for x in 0..tc.w {
                let dx = tc.tcx0 + x - cx0;
                if dx >= cw {
                    continue;
                }
                dst[dy * cw + dx] = src[y * tc.w + x] + shift;
            }
        }
    }

    Ok(())
}

fn fill_subband_i32(cb: &CodeBlock, dec: &CbDecoded, roi: u8, sb_w: usize, out: &mut [i32]) {
    let roi_thresh = if roi > 0 {
        1u32.checked_shl(u32::from(roi))
    } else {
        None
    };
    for y in 0..cb.h {
        for x in 0..cb.w {
            let si = y * cb.w + x;
            let mut m = dec.mag[si] >> 1;
            if m == 0 {
                continue;
            }
            if let Some(th) = roi_thresh {
                if m >= th {
                    m >>= roi;
                }
            }
            let val = if dec.sign[si] != 0 {
                -(m as i32)
            } else {
                m as i32
            };
            out[(cb.y0 + y) * sb_w + (cb.x0 + x)] = val;
        }
    }
}

fn fill_subband_f64(
    cb: &CodeBlock,
    dec: &CbDecoded,
    roi: u8,
    delta: f64,
    sb_w: usize,
    out: &mut [f64],
) {
    let roi_thresh = if roi > 0 {
        1u32.checked_shl(u32::from(roi) + 1)
    } else {
        None
    };
    for y in 0..cb.h {
        for x in 0..cb.w {
            let si = y * cb.w + x;
            let mut m = dec.mag[si];
            if m == 0 {
                continue;
            }
            if let Some(th) = roi_thresh {
                if m >= th {
                    m >>= roi;
                }
            }
            let v = f64::from(m) * 0.5 * delta;
            let val = if dec.sign[si] != 0 { -v } else { v };
            out[(cb.y0 + y) * sb_w + (cb.x0 + x)] = val;
        }
    }
}

// ---------------------------------------------------------------------------
// Top-level Decode & Color/Palette Mapping -> PNG
// ---------------------------------------------------------------------------

fn scale_to_u8(val: i32, bit_depth: u8) -> u8 {
    if bit_depth == 8 {
        val.clamp(0, 255) as u8
    } else {
        let max_v = ((1i64 << bit_depth) - 1).max(1);
        let clamped = i64::from(val).clamp(0, max_v);
        ((clamped * 255 + (max_v >> 1)) / max_v) as u8
    }
}

/// Decode a JP2 container or raw J2K codestream to an 8-bit PNG.
pub fn decode_to_png(bytes: &[u8]) -> Result<Vec<u8>, JpxError> {
    let meta = parse_jp2_meta(bytes)?;
    let cs = meta.codestream;
    let (hdr, mut pos, ppm_bytes) = parse_main_header(cs)?;

    let num_tx = ceil_div_u32(hdr.xsiz.saturating_sub(hdr.xtosiz), hdr.xtsiz) as usize;
    let num_ty = ceil_div_u32(hdr.ysiz.saturating_sub(hdr.ytosiz), hdr.ytsiz) as usize;
    let num_tiles = num_tx * num_ty;
    let num_comps = hdr.comps.len();

    let mut tiles: Vec<Option<TileData<'_>>> = (0..num_tiles).map(|_| None).collect();

    while pos + 2 <= cs.len() {
        let marker = u16be(cs, pos).ok_or(JpxError::Invalid)?;
        if marker == 0xFFD9 {
            break;
        }
        if marker != 0xFF90 {
            return Err(JpxError::Invalid);
        }
        let sot_start = pos;
        pos += 2;
        let sot_len = usize::from(u16be(cs, pos).ok_or(JpxError::Invalid)?);
        if sot_len != 10 || pos + sot_len > cs.len() {
            return Err(JpxError::Invalid);
        }
        let isot = usize::from(u16be(cs, pos + 2).ok_or(JpxError::Invalid)?);
        let psot = u32be(cs, pos + 4).ok_or(JpxError::Invalid)? as usize;
        if isot >= num_tiles {
            return Err(JpxError::Invalid);
        }
        pos += sot_len;

        let tile_end = if psot == 0 {
            if cs.ends_with(&[0xFF, 0xD9]) {
                cs.len() - 2
            } else {
                cs.len()
            }
        } else {
            let end = sot_start.checked_add(psot).ok_or(JpxError::Invalid)?;
            if end < pos || end > cs.len() {
                return Err(JpxError::Invalid);
            }
            end
        };

        let td = tiles[isot].get_or_insert_with(|| TileData {
            cod: None,
            coc: (0..num_comps).map(|_| None).collect(),
            qcd: None,
            qcc: (0..num_comps).map(|_| None).collect(),
            roi_shift: vec![None; num_comps],
            poc: None,
            ppt_chunks: Vec::new(),
            sod_chunks: Vec::new(),
        });

        let mut saw_sod = false;
        while pos + 2 <= tile_end {
            let mk = u16be(cs, pos).ok_or(JpxError::Invalid)?;
            pos += 2;
            if mk == 0xFF93 {
                saw_sod = true;
                break;
            }
            let mlen = usize::from(u16be(cs, pos).ok_or(JpxError::Invalid)?);
            if mlen < 2 || pos + mlen > tile_end {
                return Err(JpxError::Invalid);
            }
            let body = &cs[pos + 2..pos + mlen];
            match mk {
                0xFF52 => td.cod = Some(parse_cod(body)?),
                0xFF53 => {
                    let base = td.cod.as_ref().unwrap_or(&hdr.cod);
                    let (c, style) = parse_coc(body, num_comps, base)?;
                    if c < num_comps {
                        td.coc[c] = Some(style);
                    }
                }
                0xFF5C => td.qcd = Some(parse_qcd_body(body)?),
                0xFF5D => {
                    let (c, off) = if num_comps < 257 {
                        (usize::from(*body.first().ok_or(JpxError::Invalid)?), 1)
                    } else {
                        (usize::from(u16be(body, 0).ok_or(JpxError::Invalid)?), 2)
                    };
                    if c < num_comps {
                        td.qcc[c] =
                            Some(parse_qcd_body(body.get(off..).ok_or(JpxError::Invalid)?)?);
                    }
                }
                0xFF5E => {
                    let (c, off) = if num_comps < 257 {
                        (usize::from(*body.first().ok_or(JpxError::Invalid)?), 1)
                    } else {
                        (usize::from(u16be(body, 0).ok_or(JpxError::Invalid)?), 2)
                    };
                    if c < num_comps && body.get(off + 1).is_some() {
                        td.roi_shift[c] = Some(body[off + 1]);
                    }
                }
                0xFF5F => td.poc = Some(parse_poc_body(body, num_comps)?),
                0xFF61 if !body.is_empty() => {
                    td.ppt_chunks.push((body[0], &body[1..]));
                }
                _ => {}
            }
            pos += mlen;
        }
        if !saw_sod {
            return Err(JpxError::Invalid);
        }
        td.sod_chunks.push(&cs[pos..tile_end]);
        pos = tile_end;
    }

    let mut comp_dims = Vec::with_capacity(num_comps);
    let mut out_comps = Vec::with_capacity(num_comps);
    for comp in &hdr.comps {
        let cx0 = ceil_div_u32(hdr.xosiz, comp.xr_siz) as usize;
        let cy0 = ceil_div_u32(hdr.yosiz, comp.yr_siz) as usize;
        let cx1 = ceil_div_u32(hdr.xsiz, comp.xr_siz) as usize;
        let cy1 = ceil_div_u32(hdr.ysiz, comp.yr_siz) as usize;
        let cw = cx1.saturating_sub(cx0).max(1);
        let ch = cy1.saturating_sub(cy0).max(1);
        comp_dims.push((cx0, cy0, cw, ch));
        out_comps.push(vec![0i32; cw * ch]);
    }

    let mut any_tile = false;
    for (tile_idx, td_opt) in tiles.iter().enumerate() {
        if let Some(td) = td_opt {
            any_tile = true;
            decode_tile(
                tile_idx,
                num_tx,
                &hdr,
                td,
                &ppm_bytes,
                &mut out_comps,
                &comp_dims,
            )?;
        }
    }
    if !any_tile {
        return Err(JpxError::Invalid);
    }

    let w = hdr.width as usize;
    let h = hdr.height as usize;

    // Upsample subsampled components to w * h (keeping raw i32 for pclr or scaled u8)
    let mut upsampled: Vec<Vec<i32>> = Vec::with_capacity(num_comps);
    for (c, comp) in hdr.comps.iter().enumerate() {
        let (_, _, cw, ch) = comp_dims[c];
        if comp.xr_siz == 1 && comp.yr_siz == 1 && cw == w && ch == h {
            upsampled.push(core::mem::take(&mut out_comps[c]));
        } else {
            let mut buf = vec![0i32; w * h];
            let xr = comp.xr_siz as usize;
            let yr = comp.yr_siz as usize;
            for py in 0..h {
                let sy = (py / yr).min(ch - 1);
                for px in 0..w {
                    let sx = (px / xr).min(cw - 1);
                    buf[py * w + px] = out_comps[c][sy * cw + sx];
                }
            }
            upsampled.push(buf);
        }
    }

    // Apply pclr + cmap palette expansion if present
    let (channels_u8, num_ch): (Vec<Vec<u8>>, usize) = if let Some(pal) = &meta.palette {
        let mut chs = Vec::new();
        if meta.cmap.is_empty() {
            for col in 0..pal.num_cols {
                let (bits, _) = pal.col_depths[col];
                let mut ch = vec![0u8; w * h];
                for i in 0..w * h {
                    let pidx = (upsampled[0][i].clamp(0, (pal.num_entries - 1) as i32)) as usize;
                    ch[i] = scale_to_u8(pal.entries[pidx * pal.num_cols + col], bits);
                }
                chs.push(ch);
            }
        } else {
            for m in &meta.cmap {
                let c = usize::from(m.comp);
                if c >= upsampled.len() {
                    return Err(JpxError::Invalid);
                }
                if m.mtyp == 0 {
                    let bits = hdr.comps[c].bit_depth;
                    chs.push(upsampled[c].iter().map(|&v| scale_to_u8(v, bits)).collect());
                } else {
                    let col = usize::from(m.pcol);
                    if col >= pal.num_cols {
                        return Err(JpxError::Invalid);
                    }
                    let (bits, _) = pal.col_depths[col];
                    let mut ch = vec![0u8; w * h];
                    for i in 0..w * h {
                        let pidx =
                            (upsampled[c][i].clamp(0, (pal.num_entries - 1) as i32)) as usize;
                        ch[i] = scale_to_u8(pal.entries[pidx * pal.num_cols + col], bits);
                    }
                    chs.push(ch);
                }
            }
        }
        let n = chs.len();
        (chs, n)
    } else {
        let mut chs = Vec::with_capacity(num_comps);
        for (c, raw) in upsampled.iter().enumerate() {
            let bits = hdr.comps[c].bit_depth;
            chs.push(raw.iter().map(|&v| scale_to_u8(v, bits)).collect());
        }
        let n = chs.len();
        (chs, n)
    };

    // Map channels using cdef & colr into PNG color_type (0, 2, 4, 6)
    emit_png(
        hdr.width,
        hdr.height,
        &channels_u8,
        num_ch,
        meta.color_space,
        &meta.cdef,
        hdr.cod.mct != 0,
    )
}

fn emit_png(
    width: u32,
    height: u32,
    channels: &[Vec<u8>],
    num_ch: usize,
    color_space: ColorSpace,
    cdef: &[CdefEntry],
    has_mct: bool,
) -> Result<Vec<u8>, JpxError> {
    let w = width as usize;
    let h = height as usize;
    let npix = w * h;

    // Resolve channel roles via cdef if present
    let mut color_slots: [Option<usize>; 4] = [None; 4];
    let mut alpha_slot: Option<(usize, bool)> = None; // (index, premultiplied)
    if !cdef.is_empty() {
        for entry in cdef {
            let cn = usize::from(entry.cn);
            if cn >= num_ch {
                continue;
            }
            match entry.typ {
                0 => {
                    if (1..=4).contains(&entry.asoc) {
                        color_slots[usize::from(entry.asoc - 1)] = Some(cn);
                    }
                }
                1 => alpha_slot = Some((cn, false)),
                2 => alpha_slot = Some((cn, true)),
                _ => {}
            }
        }
    }

    let cdef_color_count = color_slots.iter().filter(|s| s.is_some()).count();

    if !cdef.is_empty() && cdef_color_count > 0 {
        if cdef_color_count == 4 && color_slots.iter().all(|s| s.is_some()) {
            let c_idx = color_slots[0].unwrap_or(0);
            let m_idx = color_slots[1].unwrap_or(1);
            let y_idx = color_slots[2].unwrap_or(2);
            let k_idx = color_slots[3].unwrap_or(3);
            let mut rows = Vec::with_capacity(h * (1 + w * 3));
            for y in 0..h {
                rows.push(0);
                for x in 0..w {
                    let i = y * w + x;
                    let (r, g, b) = cmyk_to_rgb(
                        channels[c_idx][i],
                        channels[m_idx][i],
                        channels[y_idx][i],
                        channels[k_idx][i],
                    );
                    rows.extend_from_slice(&[r, g, b]);
                }
            }
            return Ok(png::encode(width, height, 2, &rows));
        }
        if cdef_color_count == 3 {
            let r_i = color_slots[0].unwrap_or(0);
            let g_i = color_slots[1].unwrap_or(1);
            let b_i = color_slots[2].unwrap_or(2);
            let sycc = color_space == ColorSpace::Sycc && !has_mct;
            if let Some((a_i, premul)) = alpha_slot {
                let mut rows = Vec::with_capacity(h * (1 + w * 4));
                for y in 0..h {
                    rows.push(0);
                    for x in 0..w {
                        let i = y * w + x;
                        let a = channels[a_i][i];
                        let [mut r, mut g, mut b] = if sycc {
                            sycc_to_rgb(channels[r_i][i], channels[g_i][i], channels[b_i][i])
                        } else {
                            [channels[r_i][i], channels[g_i][i], channels[b_i][i]]
                        };
                        if premul {
                            r = unpremultiply(r, a);
                            g = unpremultiply(g, a);
                            b = unpremultiply(b, a);
                        }
                        rows.extend_from_slice(&[r, g, b, a]);
                    }
                }
                return Ok(png::encode(width, height, 6, &rows));
            }
            let mut rows = Vec::with_capacity(h * (1 + w * 3));
            for y in 0..h {
                rows.push(0);
                for x in 0..w {
                    let i = y * w + x;
                    let rgb = if sycc {
                        sycc_to_rgb(channels[r_i][i], channels[g_i][i], channels[b_i][i])
                    } else {
                        [channels[r_i][i], channels[g_i][i], channels[b_i][i]]
                    };
                    rows.extend_from_slice(&rgb);
                }
            }
            return Ok(png::encode(width, height, 2, &rows));
        }
        if cdef_color_count == 1 {
            let g_i = color_slots[0].unwrap_or(0);
            if let Some((a_i, premul)) = alpha_slot {
                let mut rows = Vec::with_capacity(h * (1 + w * 2));
                for y in 0..h {
                    rows.push(0);
                    for x in 0..w {
                        let i = y * w + x;
                        let a = channels[a_i][i];
                        let g = if premul {
                            unpremultiply(channels[g_i][i], a)
                        } else {
                            channels[g_i][i]
                        };
                        rows.extend_from_slice(&[g, a]);
                    }
                }
                return Ok(png::encode(width, height, 4, &rows));
            }
            return Ok(encode_gray(width, height, &channels[g_i]));
        }
    }

    match num_ch {
        1 => Ok(encode_gray(width, height, &channels[0])),
        2 => {
            let mut rows = Vec::with_capacity(h * (1 + w * 2));
            for y in 0..h {
                rows.push(0);
                for x in 0..w {
                    let i = y * w + x;
                    rows.extend_from_slice(&[channels[0][i], channels[1][i]]);
                }
            }
            Ok(png::encode(width, height, 4, &rows))
        }
        3 => {
            let mut rows = Vec::with_capacity(h * (1 + w * 3));
            let sycc = color_space == ColorSpace::Sycc && !has_mct;
            for y in 0..h {
                rows.push(0);
                for x in 0..w {
                    let i = y * w + x;
                    if sycc {
                        let rgb = sycc_to_rgb(channels[0][i], channels[1][i], channels[2][i]);
                        rows.extend_from_slice(&rgb);
                    } else {
                        rows.extend_from_slice(&[channels[0][i], channels[1][i], channels[2][i]]);
                    }
                }
            }
            Ok(png::encode(width, height, 2, &rows))
        }
        4..=MAX_COMPS => {
            if color_space == ColorSpace::Cmyk {
                let mut rows = Vec::with_capacity(h * (1 + w * 3));
                for y in 0..h {
                    rows.push(0);
                    for x in 0..w {
                        let i = y * w + x;
                        let (r, g, b) = cmyk_to_rgb(
                            channels[0][i],
                            channels[1][i],
                            channels[2][i],
                            channels[3][i],
                        );
                        rows.extend_from_slice(&[r, g, b]);
                    }
                }
                Ok(png::encode(width, height, 2, &rows))
            } else {
                let mut rows = Vec::with_capacity(h * (1 + w * 4));
                let sycc = color_space == ColorSpace::Sycc && !has_mct;
                let _ = npix;
                for y in 0..h {
                    rows.push(0);
                    for x in 0..w {
                        let i = y * w + x;
                        let [r, g, b] = if sycc {
                            sycc_to_rgb(channels[0][i], channels[1][i], channels[2][i])
                        } else {
                            [channels[0][i], channels[1][i], channels[2][i]]
                        };
                        rows.extend_from_slice(&[r, g, b, channels[3][i]]);
                    }
                }
                Ok(png::encode(width, height, 6, &rows))
            }
        }
        _ => Err(JpxError::Invalid),
    }
}

fn encode_gray(width: u32, height: u32, gray: &[u8]) -> Vec<u8> {
    let w = width as usize;
    let h = height as usize;
    let mut rows = Vec::with_capacity(h * (1 + w));
    for y in 0..h {
        rows.push(0);
        rows.extend_from_slice(&gray[y * w..(y + 1) * w]);
    }
    png::encode(width, height, 0, &rows)
}

/// Unpremultiply an 8-bit color channel by an 8-bit alpha sample.
fn unpremultiply(c: u8, a: u8) -> u8 {
    if a > 0 && a < 255 {
        ((u16::from(c) * 255 + u16::from(a) / 2) / u16::from(a)).min(255) as u8
    } else {
        c
    }
}

/// Convert 8-bit sYCC (Y, Cb, Cr) to 8-bit sRGB per ISO/IEC 15444-1 Annex G.2.
fn sycc_to_rgb(y: u8, cb: u8, cr: u8) -> [u8; 3] {
    let yy = f64::from(y);
    let cbf = f64::from(cb) - 128.0;
    let crf = f64::from(cr) - 128.0;
    [
        round_u8(yy + 1.402 * crf),
        round_u8(yy - 0.344_136 * cbf - 0.714_136 * crf),
        round_u8(yy + 1.772 * cbf),
    ]
}

fn cmyk_to_rgb(c: u8, m: u8, y: u8, k: u8) -> (u8, u8, u8) {
    let nk = u32::from(255 - k);
    let r = ((u32::from(255 - c) * nk + 127) / 255) as u8;
    let g = ((u32::from(255 - m) * nk + 127) / 255) as u8;
    let b = ((u32::from(255 - y) * nk + 127) / 255) as u8;
    (r, g, b)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_j2k_header(w: u32, h: u32, comps: u16, rev: bool) -> Vec<u8> {
        let mut cs = Vec::new();
        cs.extend_from_slice(&[0xFF, 0x4F, 0xFF, 0x51]);
        let siz_len = 38 + usize::from(comps) * 3;
        cs.extend_from_slice(&(siz_len as u16).to_be_bytes());
        cs.extend_from_slice(&0u16.to_be_bytes());
        cs.extend_from_slice(&w.to_be_bytes());
        cs.extend_from_slice(&h.to_be_bytes());
        cs.extend_from_slice(&0u32.to_be_bytes());
        cs.extend_from_slice(&0u32.to_be_bytes());
        cs.extend_from_slice(&w.to_be_bytes());
        cs.extend_from_slice(&h.to_be_bytes());
        cs.extend_from_slice(&0u32.to_be_bytes());
        cs.extend_from_slice(&0u32.to_be_bytes());
        cs.extend_from_slice(&comps.to_be_bytes());
        for _ in 0..comps {
            cs.extend_from_slice(&[7, 1, 1]);
        }
        cs.extend_from_slice(&[0xFF, 0x52]);
        cs.extend_from_slice(&12u16.to_be_bytes());
        cs.extend_from_slice(&[0, 0, 0, 1, 1, 2, 2, 2, 0, u8::from(rev)]);
        cs.extend_from_slice(&[0xFF, 0x5C]);
        cs.extend_from_slice(&10u16.to_be_bytes());
        cs.extend_from_slice(&[0x40, 0x40, 0x48, 0x48, 0x50, 0x48, 0x48, 0x50]);
        cs.extend_from_slice(&[0xFF, 0xD9]);
        cs
    }

    #[test]
    fn probes_j2k_and_jp2_container() {
        let j2k = synthetic_j2k_header(640, 480, 3, true);
        let hdr = probe_header(&j2k).unwrap();
        assert_eq!(hdr.width, 640);
        assert_eq!(hdr.height, 480);
        assert_eq!(hdr.components, 3);
        assert_eq!(hdr.bit_depth, 8);
        assert_eq!(hdr.reversible, Some(true));
        assert_eq!(hdr.mct, Some(true));
        assert!(!hdr.is_jp2_container);

        let mut jp2 = vec![
            0x00, 0x00, 0x00, 0x0C, b'j', b'P', b' ', b' ', 0x0D, 0x0A, 0x87, 0x0A,
        ];
        jp2.extend_from_slice(&((8 + j2k.len()) as u32).to_be_bytes());
        jp2.extend_from_slice(b"jp2c");
        jp2.extend_from_slice(&j2k);
        let hdr2 = probe_header(&jp2).unwrap();
        assert!(hdr2.is_jp2_container);
        assert_eq!(hdr2.codestream_offset, 20);
    }

    #[test]
    fn enforces_dimension_and_pixel_limits() {
        assert_eq!(probe_header(&[]), Err(JpxError::Invalid));
        assert_eq!(probe_header(&[0; 16]), Err(JpxError::Invalid));
        assert_eq!(
            probe_header(&synthetic_j2k_header(8193, 1, 1, true)),
            Err(JpxError::Limit)
        );
        assert_eq!(
            probe_header(&synthetic_j2k_header(8192, 8192, 1, true)),
            Err(JpxError::Limit)
        );
    }

    #[test]
    fn decodes_53_dwt_roundtrip() {
        // Constant 10 across 5 samples -> LL = [10, 10, 10], H = [0, 0]
        let mut out = [0i32; 5];
        idwt_1d_53(&[10, 10, 10], &[0, 0], 0, &mut out);
        assert_eq!(out, [10, 10, 10, 10, 10]);

        // Odd start coordinate i0 = 1
        let mut out_odd = [0i32; 4];
        idwt_1d_53(&[10, 10], &[0, 0], 1, &mut out_odd);
        assert_eq!(out_odd, [10, 10, 10, 10]);
    }

    #[test]
    fn decodes_97_dwt_constant_signal() {
        let mut out = [0.0f64; 6];
        idwt_1d_97(&[50.0, 50.0, 50.0], &[0.0, 0.0, 0.0], 0, &mut out);
        for v in out {
            assert!((v - 50.0).abs() < 1e-9, "got {v}");
        }
        // Odd start coordinate i0 = 1 for 9/7 DWT
        let mut out_odd = [0.0f64; 5];
        idwt_1d_97(&[50.0, 50.0], &[0.0, 0.0, 0.0], 1, &mut out_odd);
        for v in out_odd {
            assert!((v - 50.0).abs() < 1e-9, "got {v}");
        }
    }

    #[test]
    fn cmyk_conversion_matches_standard_formula() {
        assert_eq!(cmyk_to_rgb(0, 255, 255, 0), (255, 0, 0));
        assert_eq!(cmyk_to_rgb(255, 255, 255, 0), (0, 0, 0));
        assert_eq!(cmyk_to_rgb(0, 0, 0, 255), (0, 0, 0));
        assert_eq!(cmyk_to_rgb(0, 0, 0, 0), (255, 255, 255));
    }

    #[test]
    fn parses_pclr_and_emits_cdef_cmyk_and_rgba() {
        // 2-entry RGB palette (8-bit unsigned per column)
        let pclr = parse_pclr(&[0, 2, 3, 7, 7, 7, 255, 0, 0, 0, 255, 0]).unwrap();
        assert_eq!(pclr.num_entries, 2);
        assert_eq!(pclr.num_cols, 3);
        assert_eq!(pclr.entries, vec![255, 0, 0, 0, 255, 0]);

        // 4-comp cdef with 4 color channels -> RGB (color type 2)
        let ch = vec![vec![0u8], vec![255u8], vec![255u8], vec![0u8]];
        let cdef_cmyk = vec![
            CdefEntry {
                cn: 0,
                typ: 0,
                asoc: 1,
            },
            CdefEntry {
                cn: 1,
                typ: 0,
                asoc: 2,
            },
            CdefEntry {
                cn: 2,
                typ: 0,
                asoc: 3,
            },
            CdefEntry {
                cn: 3,
                typ: 0,
                asoc: 4,
            },
        ];
        let png_cmyk = emit_png(1, 1, &ch, 4, ColorSpace::Unspecified, &cdef_cmyk, false).unwrap();
        assert_eq!(png_cmyk[25], 2);

        // 4-comp cdef with opacity channel -> RGBA (color type 6)
        let cdef_rgba = vec![
            CdefEntry {
                cn: 0,
                typ: 0,
                asoc: 1,
            },
            CdefEntry {
                cn: 1,
                typ: 0,
                asoc: 2,
            },
            CdefEntry {
                cn: 2,
                typ: 0,
                asoc: 3,
            },
            CdefEntry {
                cn: 3,
                typ: 1,
                asoc: 0,
            },
        ];
        let png_rgba = emit_png(1, 1, &ch, 4, ColorSpace::Srgb, &cdef_rgba, false).unwrap();
        assert_eq!(png_rgba[25], 6);

        // Premultiplied Gray+Alpha via cdef typ=2
        let ch_ga = vec![vec![64u8], vec![128u8]];
        let cdef_ga_premul = vec![
            CdefEntry {
                cn: 0,
                typ: 0,
                asoc: 1,
            },
            CdefEntry {
                cn: 1,
                typ: 2,
                asoc: 0,
            },
        ];
        let png_ga = emit_png(
            1,
            1,
            &ch_ga,
            2,
            ColorSpace::Grayscale,
            &cdef_ga_premul,
            false,
        )
        .unwrap();
        assert_eq!(png_ga[25], 4);
        assert_eq!(unpremultiply(64, 128), 128);
        assert_eq!(unpremultiply(128, 128), 255);

        // sYCC + cdef channel mapping converts YCbCr -> RGB
        assert_eq!(sycc_to_rgb(128, 128, 128), [128, 128, 128]);
        let ch_sycc = vec![vec![76u8], vec![85u8], vec![255u8]];
        let cdef_sycc = vec![
            CdefEntry {
                cn: 0,
                typ: 0,
                asoc: 1,
            },
            CdefEntry {
                cn: 1,
                typ: 0,
                asoc: 2,
            },
            CdefEntry {
                cn: 2,
                typ: 0,
                asoc: 3,
            },
        ];
        let png_sycc = emit_png(1, 1, &ch_sycc, 3, ColorSpace::Sycc, &cdef_sycc, false).unwrap();
        assert_eq!(png_sycc[25], 2);

        // JSON header serialization without core::fmt
        let json =
            String::from_utf8(probe_header_json(&synthetic_j2k_header(12, 34, 3, true)).unwrap())
                .unwrap();
        assert!(json.contains("\"width\":12"));
        assert!(json.contains("\"height\":34"));
        assert!(json.contains("\"reversible\":true"));
    }

    struct TileTestSpec<'a> {
        xsiz: u32,
        ysiz: u32,
        xosiz: u32,
        yosiz: u32,
        comps: &'a [(u8, u8)],
        prog: u8,
        mct: u8,
        rev: bool,
        precinct_byte: Option<u8>,
        sod_payload: &'a [u8],
    }

    fn build_tile_j2k(spec: TileTestSpec<'_>) -> Vec<u8> {
        let mut cs = Vec::new();
        cs.extend_from_slice(&[0xFF, 0x4F, 0xFF, 0x51]);
        let siz_len = 38 + spec.comps.len() * 3;
        cs.extend_from_slice(&(siz_len as u16).to_be_bytes());
        cs.extend_from_slice(&0u16.to_be_bytes());
        cs.extend_from_slice(&spec.xsiz.to_be_bytes());
        cs.extend_from_slice(&spec.ysiz.to_be_bytes());
        cs.extend_from_slice(&spec.xosiz.to_be_bytes());
        cs.extend_from_slice(&spec.yosiz.to_be_bytes());
        cs.extend_from_slice(&spec.xsiz.to_be_bytes());
        cs.extend_from_slice(&spec.ysiz.to_be_bytes());
        cs.extend_from_slice(&0u32.to_be_bytes());
        cs.extend_from_slice(&0u32.to_be_bytes());
        cs.extend_from_slice(&(spec.comps.len() as u16).to_be_bytes());
        for &(xr, yr) in spec.comps {
            cs.extend_from_slice(&[7, xr, yr]);
        }
        cs.extend_from_slice(&[0xFF, 0x52]);
        let cod_len: u16 = if spec.precinct_byte.is_some() { 13 } else { 12 };
        cs.extend_from_slice(&cod_len.to_be_bytes());
        let scod = if spec.precinct_byte.is_some() { 1 } else { 0 };
        cs.extend_from_slice(&[scod, spec.prog]);
        cs.extend_from_slice(&1u16.to_be_bytes());
        cs.extend_from_slice(&[spec.mct, 0, 2, 2, 0, u8::from(spec.rev)]);
        if let Some(pb) = spec.precinct_byte {
            cs.extend_from_slice(&[pb]);
        }
        cs.extend_from_slice(&[0xFF, 0x5C, 0x00, 0x04, 0x40, 0x40]);
        let psot = 14 + spec.sod_payload.len();
        cs.extend_from_slice(&[0xFF, 0x90, 0x00, 0x0A, 0x00, 0x00]);
        cs.extend_from_slice(&(psot as u32).to_be_bytes());
        cs.extend_from_slice(&[0x00, 0x01, 0xFF, 0x93]);
        cs.extend_from_slice(spec.sod_payload);
        cs.extend_from_slice(&[0xFF, 0xD9]);
        cs
    }

    #[test]
    fn subsampled_mct_mismatch_and_sycc_alpha_behave_safely() {
        // 4:2:0 subsampled 3-comp J2K with mct=1 (both 5/3 and 9/7) must not panic or truncate.
        for rev in [true, false] {
            let cs = build_tile_j2k(TileTestSpec {
                xsiz: 4,
                ysiz: 4,
                xosiz: 0,
                yosiz: 0,
                comps: &[(1, 1), (2, 2), (2, 2)],
                prog: 0,
                mct: 1,
                rev,
                precinct_byte: None,
                sod_payload: &[0, 0, 0],
            });
            let png = decode_to_png(&cs).unwrap();
            assert_eq!(png[25], 2);
        }

        // 4-channel sYCC without cdef must convert YCbCr -> RGB while preserving alpha.
        let ch = vec![vec![76u8], vec![85u8], vec![255u8], vec![200u8]];
        let png_sycc_a = emit_png(1, 1, &ch, 4, ColorSpace::Sycc, &[], false).unwrap();
        assert_eq!(png_sycc_a[25], 6);
        let expected = sycc_to_rgb(76, 85, 255);
        assert_ne!(expected, [76, 85, 255]);
    }

    #[test]
    fn rpcl_subsampled_nonzero_origin_visits_aligned_precinct_once() {
        // XOsiz=3, YOsiz=3, Xsiz=7, Ysiz=7 (4x4 image), 2 comps: (1,1) and (2,2), RPCL, ppx=ppy=1 (2x2).
        // Comp 0: trx 3..7 -> px 1..4 (3x3 = 9 precincts).
        // Comp 1: trx 2..4 -> px 1..2 (1x1 = 1 precinct, aligned at x=4,y=4; must not also read at tx0=3).
        let exact_packets = [0u8; 10];
        let cs = build_tile_j2k(TileTestSpec {
            xsiz: 7,
            ysiz: 7,
            xosiz: 3,
            yosiz: 3,
            comps: &[(1, 1), (2, 2)],
            prog: 2,
            mct: 0,
            rev: true,
            precinct_byte: Some(0x11),
            sod_payload: &exact_packets,
        });
        let png = decode_to_png(&cs).unwrap();
        assert_eq!(png[25], 4);
    }
}
