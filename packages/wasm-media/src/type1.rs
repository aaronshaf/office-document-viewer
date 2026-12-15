//! Adobe Type 1 (`/FontFile`, PFA / PFB) → CFF v1 (Type 2 charstrings) → `OTTO`.
//!
//! Pure Rust, no dependencies, no panics. The pipeline is:
//!
//! 1. [`split_sections`] — find the cleartext header and the `eexec` section of a raw
//!    PDF `/FontFile` stream or a `.pfb` file (hex or binary `eexec`).
//! 2. [`parse_header`] / [`parse_private`] — `/FontName`, `/FontBBox`, `/FontMatrix`,
//!    `/Encoding`, `/lenIV`, `/Subrs` and `/CharStrings`.
//! 3. [`Interp`] — executes each Type 1 charstring (inlining subrs, flex, hint
//!    replacement, `seac`) into absolute path segments.
//! 4. [`encode_charstring`] / [`build_cff`] — re-emits the paths as Type 2 charstrings
//!    inside a minimal CFF v1 font, which `font::wrap_cff_to_otf` turns into `OTTO`.
//!
//! Hints (`hstem`, `vstem`, `dotsection`, `/BlueValues`, `/StdHW`, `/StdVW`) are dropped:
//! they never affect the outline and Type 2 fonts without hints are valid.
//!
//! Error codes match the C ABI: `-1` malformed arguments, `-2` corrupt or unsupported
//! input, `-3` limit exceeded.

use crate::font::{self, le16, le32, p16, push_json_str, STD_STRINGS};
use std::collections::BTreeMap;
use std::fmt::Write as _;

const ERR_ARGS: i32 = -1;
const ERR_CORRUPT: i32 = -2;
const ERR_LIMIT: i32 = -3;

/// Largest accepted Type 1 font program.
const MAX_TYPE1: usize = 4 * 1024 * 1024;
/// Largest glyph count representable by a CFF INDEX / `maxp`.
const MAX_GLYPHS: usize = 65_535;
/// Largest `/Subrs` array we will allocate.
const MAX_SUBRS: usize = 65_535;
/// Maximum `callsubr` nesting.
const MAX_DEPTH: usize = 16;
/// Operator budget for a single glyph (guards against subr bombs).
const GLYPH_BUDGET: u32 = 100_000;
/// Operator budget for a whole font.
const TOTAL_BUDGET: u32 = 20_000_000;
/// Type 1 operand stack is 24 deep; allow slack for sloppy producers.
const STACK_LIMIT: usize = 96;
/// Fixed-size envelope header of `wrap_type1_to_otf`.
const ENVELOPE_HEADER: usize = 30;

type R<T> = Result<T, i32>;

// ---------------------------------------------------------------------------
// Lexer (PostScript subset)
// ---------------------------------------------------------------------------

fn is_ws(b: u8) -> bool {
    matches!(b, 0 | 9 | 10 | 12 | 13 | 32)
}

fn is_delim(b: u8) -> bool {
    matches!(
        b,
        b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
    )
}

#[derive(Clone)]
struct Lexer<'a> {
    d: &'a [u8],
    p: usize,
}

impl<'a> Lexer<'a> {
    fn new(d: &'a [u8]) -> Self {
        Self { d, p: 0 }
    }

    /// End of the run of regular characters starting at `from`.
    fn regular_end(&self, from: usize) -> usize {
        let mut e = from;
        while let Some(&b) = self.d.get(e) {
            if is_ws(b) || is_delim(b) {
                break;
            }
            e += 1;
        }
        e
    }

    /// End of the balanced `( … )` string starting at `start`.
    fn string_end(&self, start: usize) -> usize {
        let (mut depth, mut e) = (0usize, start);
        while let Some(&b) = self.d.get(e) {
            e += 1;
            match b {
                b'\\' => e += 1,
                b'(' => depth += 1,
                b')' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        break;
                    }
                }
                _ => {}
            }
        }
        e.min(self.d.len())
    }

    /// Next token (names keep their leading `/`); `None` at end of input.
    fn next_token(&mut self) -> Option<&'a [u8]> {
        loop {
            match *self.d.get(self.p)? {
                b if is_ws(b) => self.p += 1,
                b'%' => {
                    while !matches!(self.d.get(self.p), None | Some(b'\n' | b'\r')) {
                        self.p += 1;
                    }
                }
                _ => break,
            }
        }
        let start = self.p;
        let end = match *self.d.get(start)? {
            b'(' => self.string_end(start),
            b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' => start + 1,
            b'/' => self.regular_end(start + 1),
            _ => self.regular_end(start),
        };
        self.p = end;
        self.d.get(start..end)
    }

    /// Next token parsed as an integer.
    fn next_int(&mut self) -> Option<i64> {
        parse_int(self.next_token()?)
    }

    /// Read exactly `len` binary bytes following the single separator after `RD`.
    fn blob(&mut self, len: usize) -> Option<&'a [u8]> {
        let start = self.p.checked_add(1)?;
        let end = start.checked_add(len)?;
        let b = self.d.get(start..end)?;
        self.p = end;
        Some(b)
    }
}

fn parse_int(tok: &[u8]) -> Option<i64> {
    let rest = match tok.split_first()? {
        (b'-' | b'+', r) => r,
        _ => tok,
    };
    let neg = tok.first() == Some(&b'-');
    let (radix, digits) = match rest.iter().position(|&b| b == b'#') {
        Some(i) => {
            let r = u32::try_from(parse_int(rest.get(..i)?)?).ok()?;
            (r, rest.get(i + 1..)?)
        }
        None => (10, rest),
    };
    if digits.is_empty() || !(2..=36).contains(&radix) {
        return None;
    }
    let mut v = 0i64;
    for &b in digits {
        let digit = char::from(b).to_digit(radix)?;
        v = v
            .checked_mul(i64::from(radix))?
            .checked_add(i64::from(digit))?;
    }
    Some(if neg { -v } else { v })
}

/// Decimal number (`-12`, `.5`, `0.0005`, `1e3`); avoids the large std float parser.
fn parse_f64(tok: &[u8]) -> Option<f64> {
    let (neg, body) = match tok.split_first()? {
        (b'-', r) => (true, r),
        (b'+', r) => (false, r),
        _ => (false, tok),
    };
    let (mut mant, mut scale, mut seen, mut dot) = (0f64, 0i32, false, false);
    let mut i = 0usize;
    while let Some(&b) = body.get(i) {
        match b {
            b'0'..=b'9' => {
                mant = mant * 10.0 + f64::from(b - b'0');
                scale -= i32::from(dot);
                seen = true;
            }
            b'.' if !dot => dot = true,
            b'e' | b'E' if seen => {
                let exp = i32::try_from(parse_int(body.get(i + 1..)?)?).ok()?;
                scale = scale.saturating_add(exp.clamp(-400, 400));
                break;
            }
            _ => return None,
        }
        i += 1;
    }
    if !seen {
        return None;
    }
    let v = mant * 10f64.powi(scale.clamp(-300, 300));
    v.is_finite().then_some(if neg { -v } else { v })
}

/// Glyph / font names are ASCII in practice; anything else becomes `_`.
fn sanitize_name(raw: &[u8]) -> String {
    raw.iter()
        .take(127)
        .map(|&b| {
            if (33..=126).contains(&b) {
                char::from(b)
            } else {
                '_'
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// eexec / charstring ciphers (Type 1 spec §7)
// ---------------------------------------------------------------------------

const C1: u16 = 52_845;
const C2: u16 = 22_719;

fn decrypt(data: &[u8], key: u16) -> Vec<u8> {
    let mut r = key;
    data.iter()
        .map(|&c| {
            let plain = c ^ r.to_be_bytes()[0];
            r = u16::from(c)
                .wrapping_add(r)
                .wrapping_mul(C1)
                .wrapping_add(C2);
            plain
        })
        .collect()
}

/// Decrypt a charstring or subr; `len_iv < 0` means "stored in the clear".
fn decrypt_charstring(blob: &[u8], len_iv: i64) -> Vec<u8> {
    let Ok(skip) = usize::try_from(len_iv) else {
        return blob.to_vec();
    };
    decrypt(blob, 4330).into_iter().skip(skip).collect()
}

fn hex_val(b: u8) -> Option<u8> {
    char::from(b)
        .to_digit(16)
        .and_then(|d| u8::try_from(d).ok())
}

/// Decode an ASCII-hex `eexec` section (whitespace ignored, stops at the first non-hex byte).
fn hex_decode(d: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(d.len() / 2);
    let mut hi: Option<u8> = None;
    for &b in d {
        if is_ws(b) {
            continue;
        }
        let Some(v) = hex_val(b) else { break };
        match hi.take() {
            Some(h) => out.push((h << 4) | v),
            None => hi = Some(v),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Section splitting (raw PDF stream / PFA / PFB)
// ---------------------------------------------------------------------------

/// `(cleartext, eexec ciphertext)` of a `.pfb` file.
fn split_pfb(input: &[u8]) -> R<(Vec<u8>, Vec<u8>)> {
    let (mut p, mut clear, mut bin) = (0usize, Vec::new(), Vec::new());
    while input.get(p) == Some(&0x80) {
        let kind = *input.get(p + 1).ok_or(ERR_CORRUPT)?;
        if kind == 3 {
            break;
        }
        let len = le32(input, p + 2).ok_or(ERR_CORRUPT)? as usize;
        let start = p + 6;
        let end = start.saturating_add(len).min(input.len());
        let seg = input.get(start..end).ok_or(ERR_CORRUPT)?;
        match kind {
            1 if bin.is_empty() => clear.extend_from_slice(seg),
            2 => bin.extend_from_slice(seg),
            _ => {}
        }
        p = end;
    }
    if clear.is_empty() || bin.is_empty() {
        return Err(ERR_CORRUPT);
    }
    Ok((clear, bin))
}

/// Locate the `eexec` token: `(end of cleartext, start of ciphertext)`.
fn find_eexec(d: &[u8]) -> Option<(usize, usize)> {
    let needle = b"eexec";
    let mut from = 0usize;
    while let Some(rel) = d
        .get(from..)?
        .windows(needle.len())
        .position(|w| w == needle)
    {
        let at = from + rel;
        let end = at + needle.len();
        let before_ok = at == 0 || d.get(at - 1).is_some_and(|&b| is_ws(b));
        let after_ok = d.get(end).is_some_and(|&b| is_ws(b));
        if before_ok && after_ok {
            let mut start = end;
            while d.get(start).is_some_and(|&b| is_ws(b)) {
                start += 1;
            }
            return Some((end, start));
        }
        from = at + 1;
    }
    None
}

/// Split a Type 1 program into cleartext and (already hex-decoded) ciphertext.
fn split_sections(input: &[u8], length1: usize) -> R<(Vec<u8>, Vec<u8>)> {
    let (clear, cipher) = if input.first() == Some(&0x80) {
        split_pfb(input)?
    } else {
        let (clear_end, cipher_start) = match find_eexec(input) {
            Some(v) => v,
            None if length1 > 0 && length1 < input.len() => (length1, length1),
            None => return Err(ERR_CORRUPT),
        };
        let clear = input.get(..clear_end).ok_or(ERR_CORRUPT)?;
        let cipher = input.get(cipher_start..).ok_or(ERR_CORRUPT)?;
        (clear.to_vec(), cipher.to_vec())
    };
    let first4: Vec<u8> = cipher
        .iter()
        .copied()
        .filter(|&b| !is_ws(b))
        .take(4)
        .collect();
    let is_hex = first4.len() == 4 && first4.iter().all(|&b| hex_val(b).is_some());
    let cipher = if is_hex { hex_decode(&cipher) } else { cipher };
    if cipher.len() <= 4 {
        return Err(ERR_CORRUPT);
    }
    Ok((clear, cipher))
}

// ---------------------------------------------------------------------------
// Font program parsing
// ---------------------------------------------------------------------------

/// Parsed Type 1 font program with decrypted charstrings.
struct Type1 {
    name: String,
    bbox: Option<[f64; 4]>,
    matrix: [f64; 6],
    /// `None` = `StandardEncoding`.
    encoding: Option<Vec<(u8, String)>>,
    subrs: Vec<Vec<u8>>,
    glyphs: Vec<(String, Vec<u8>)>,
    index: BTreeMap<String, usize>,
}

struct Header {
    name: String,
    bbox: Option<[f64; 4]>,
    matrix: [f64; 6],
    encoding: Option<Vec<(u8, String)>>,
}

const DEFAULT_MATRIX: [f64; 6] = [0.001, 0.0, 0.0, 0.001, 0.0, 0.0];

/// `[a b …]` or `{a b …}` of exactly `N` numbers.
fn read_numbers<const N: usize>(lx: &mut Lexer<'_>) -> Option<[f64; N]> {
    if !matches!(lx.next_token()?, b"[" | b"{") {
        return None;
    }
    let mut out = [0.0; N];
    for slot in &mut out {
        *slot = parse_f64(lx.next_token()?)?;
    }
    Some(out)
}

fn parse_encoding(lx: &mut Lexer<'_>) -> Option<Vec<(u8, String)>> {
    let mut entries = Vec::new();
    while let Some(t) = lx.next_token() {
        match t {
            b"def" | b"readonly" => break,
            b"dup" => {
                let save = lx.clone();
                let entry = (|| {
                    let code = u8::try_from(lx.next_int()?).ok()?;
                    let name = lx.next_token()?.strip_prefix(b"/")?;
                    (lx.next_token()? == b"put").then(|| (code, sanitize_name(name)))
                })();
                match entry {
                    Some(e) => entries.push(e),
                    None => *lx = save,
                }
            }
            _ => {}
        }
    }
    Some(entries)
}

fn parse_header(clear: &[u8]) -> Header {
    let mut h = Header {
        name: String::new(),
        bbox: None,
        matrix: DEFAULT_MATRIX,
        encoding: None,
    };
    let mut lx = Lexer::new(clear);
    while let Some(t) = lx.next_token() {
        match t {
            b"/FontName" if h.name.is_empty() => {
                if let Some(n) = lx.next_token().and_then(|n| n.strip_prefix(b"/")) {
                    h.name = sanitize_name(n);
                }
            }
            b"/FontBBox" => h.bbox = read_numbers::<4>(&mut lx),
            b"/FontMatrix" => {
                if let Some(m) = read_numbers::<6>(&mut lx) {
                    h.matrix = m;
                }
            }
            b"/Encoding" => {
                let save = lx.clone();
                match lx.next_token() {
                    Some(b"StandardEncoding") => h.encoding = None,
                    Some(_) => {
                        lx = save;
                        h.encoding = parse_encoding(&mut lx);
                    }
                    None => {}
                }
            }
            _ => {}
        }
    }
    h
}

fn parse_subrs<'a>(lx: &mut Lexer<'a>, out: &mut Vec<&'a [u8]>) -> R<()> {
    let count = lx.next_int().and_then(|c| usize::try_from(c).ok());
    let count = count.ok_or(ERR_CORRUPT)?;
    if count > MAX_SUBRS {
        return Err(ERR_LIMIT);
    }
    out.resize(count, &[]);
    loop {
        let save = lx.clone();
        match lx.next_token() {
            Some(b"dup") => {
                let entry = (|| {
                    let idx = usize::try_from(lx.next_int()?).ok()?;
                    let len = usize::try_from(lx.next_int()?).ok()?;
                    lx.next_token()?; // RD / -|
                    Some((idx, lx.blob(len)?))
                })();
                let Some((idx, blob)) = entry else { break };
                if let Some(slot) = out.get_mut(idx) {
                    *slot = blob;
                }
            }
            Some(b"array" | b"NP" | b"|" | b"noaccess" | b"put" | b"readonly") => {}
            _ => {
                *lx = save;
                break;
            }
        }
    }
    Ok(())
}

fn parse_chars<'a>(lx: &mut Lexer<'a>, out: &mut Vec<(String, &'a [u8])>) -> R<()> {
    lx.next_int().ok_or(ERR_CORRUPT)?;
    while let Some(t) = lx.next_token() {
        match t {
            b"end" => break,
            [b'/', name @ ..] => {
                let entry = (|| {
                    let len = usize::try_from(lx.next_int()?).ok()?;
                    lx.next_token()?; // RD / -|
                    lx.blob(len)
                })();
                let Some(blob) = entry else { break };
                if out.len() >= MAX_GLYPHS {
                    return Err(ERR_LIMIT);
                }
                out.push((sanitize_name(name), blob));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Parse the decrypted private section into `(lenIV, subrs, charstrings)` (still encrypted).
/// Private section contents: `lenIV`, subrs and charstrings (both still encrypted).
struct RawPrivate<'a> {
    len_iv: i64,
    subrs: Vec<&'a [u8]>,
    chars: Vec<(String, &'a [u8])>,
}

fn parse_private(d: &[u8]) -> R<RawPrivate<'_>> {
    let mut lx = Lexer::new(d);
    let mut len_iv = 4i64;
    let (mut subrs, mut chars) = (Vec::new(), Vec::new());
    let (mut subrs_done, mut chars_done) = (false, false);
    while let Some(t) = lx.next_token() {
        match t {
            b"/lenIV" => len_iv = lx.next_int().unwrap_or(len_iv),
            b"/Subrs" if !subrs_done => {
                subrs_done = true;
                parse_subrs(&mut lx, &mut subrs)?;
            }
            b"/CharStrings" if !chars_done => {
                chars_done = true;
                parse_chars(&mut lx, &mut chars)?;
            }
            _ => {}
        }
        if subrs_done && chars_done {
            break;
        }
    }
    Ok(RawPrivate {
        len_iv,
        subrs,
        chars,
    })
}

fn parse_type1(input: &[u8], length1: usize) -> R<Type1> {
    if input.is_empty() {
        return Err(ERR_ARGS);
    }
    if input.len() > MAX_TYPE1 {
        return Err(ERR_LIMIT);
    }
    let (clear, cipher) = split_sections(input, length1)?;
    let header = parse_header(&clear);
    let plain: Vec<u8> = decrypt(&cipher, 55_665).into_iter().skip(4).collect();
    let RawPrivate {
        len_iv,
        subrs: raw_subrs,
        chars: raw_chars,
    } = parse_private(&plain)?;
    let subrs = raw_subrs
        .iter()
        .map(|b| decrypt_charstring(b, len_iv))
        .collect();
    let mut glyphs: Vec<(String, Vec<u8>)> = Vec::with_capacity(raw_chars.len());
    let mut index = BTreeMap::new();
    for (name, blob) in raw_chars {
        if !index.contains_key(&name) {
            index.insert(name.clone(), glyphs.len());
            glyphs.push((name, decrypt_charstring(blob, len_iv)));
        }
    }
    if glyphs.is_empty() {
        return Err(ERR_CORRUPT);
    }
    Ok(Type1 {
        name: if header.name.is_empty() {
            "Font".to_string()
        } else {
            header.name
        },
        bbox: header.bbox,
        matrix: header.matrix,
        encoding: header.encoding,
        subrs,
        glyphs,
        index,
    })
}

/// `StandardEncoding` glyph name for a character code.
fn standard_encoding_name(code: u8) -> Option<&'static str> {
    const RANGES: [(u8, u8, usize); 14] = [
        (32, 126, 1),
        (161, 175, 96),
        (177, 180, 111),
        (182, 189, 115),
        (191, 191, 123),
        (193, 200, 124),
        (202, 203, 132),
        (205, 208, 134),
        (225, 225, 138),
        (227, 227, 139),
        (232, 235, 140),
        (241, 241, 144),
        (245, 245, 145),
        (248, 251, 146),
    ];
    RANGES
        .iter()
        .find(|&&(lo, hi, _)| (lo..=hi).contains(&code))
        .and_then(|&(lo, _, sid)| STD_STRINGS.get(sid + usize::from(code - lo)).copied())
}

// ---------------------------------------------------------------------------
// Charstring interpreter: Type 1 → absolute path segments
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
enum Seg {
    Move(f64, f64),
    Line(f64, f64),
    Curve([f64; 6]),
}

impl Seg {
    fn for_points(&self, mut f: impl FnMut(f64, f64)) {
        match *self {
            Self::Move(x, y) | Self::Line(x, y) => f(x, y),
            Self::Curve([a, b, c, d, e, g]) => {
                f(a, b);
                f(c, d);
                f(e, g);
            }
        }
    }

    fn shifted(self, dx: f64, dy: f64) -> Self {
        match self {
            Self::Move(x, y) => Self::Move(x + dx, y + dy),
            Self::Line(x, y) => Self::Line(x + dx, y + dy),
            Self::Curve([a, b, c, d, e, f]) => {
                Self::Curve([a + dx, b + dy, c + dx, d + dy, e + dx, f + dy])
            }
        }
    }
}

struct Glyph {
    segs: Vec<Seg>,
    wx: f64,
}

/// Interpreter failure (corrupt charstring, depth or budget exceeded).
struct Bad;
type Ir<T> = Result<T, Bad>;

/// Whether an interpreter runs a top-level glyph or a `seac` component.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Level {
    Glyph,
    Component,
}

struct Interp<'a> {
    font: &'a Type1,
    budget: &'a mut u32,
    level: Level,
    stack: Vec<f64>,
    ps: Vec<f64>,
    x: f64,
    y: f64,
    sbx: f64,
    wx: f64,
    segs: Vec<Seg>,
    open: bool,
    flex: Option<Vec<(f64, f64)>>,
    flex_start: (f64, f64),
    finished: bool,
}

fn to_index(v: f64) -> Ir<usize> {
    if (0.0..65_536.0).contains(&v) {
        Ok(v as usize)
    } else {
        Err(Bad)
    }
}

impl<'a> Interp<'a> {
    fn new(font: &'a Type1, budget: &'a mut u32, level: Level) -> Self {
        Self {
            font,
            budget,
            level,
            stack: Vec::new(),
            ps: Vec::new(),
            x: 0.0,
            y: 0.0,
            sbx: 0.0,
            wx: 0.0,
            segs: Vec::new(),
            open: false,
            flex: None,
            flex_start: (0.0, 0.0),
            finished: false,
        }
    }

    fn push(&mut self, v: f64) -> Ir<()> {
        if self.stack.len() >= STACK_LIMIT {
            return Err(Bad);
        }
        self.stack.push(v);
        Ok(())
    }

    fn pop(&mut self) -> Ir<f64> {
        self.stack.pop().ok_or(Bad)
    }

    /// Take the top `N` operands and clear the stack (Type 1 operators clear it).
    fn take<const N: usize>(&mut self) -> Ir<[f64; N]> {
        let start = self.stack.len().checked_sub(N).ok_or(Bad)?;
        let mut out = [0.0; N];
        for (dst, src) in out.iter_mut().zip(self.stack.get(start..).ok_or(Bad)?) {
            *dst = *src;
        }
        self.stack.clear();
        Ok(out)
    }

    fn move_by(&mut self, dx: f64, dy: f64) {
        self.x += dx;
        self.y += dy;
        if self.flex.is_some() {
            return;
        }
        if matches!(self.segs.last(), Some(Seg::Move(..))) {
            self.segs.pop();
        }
        self.segs.push(Seg::Move(self.x, self.y));
        self.open = true;
    }

    fn ensure_open(&mut self) {
        if !self.open {
            self.segs.push(Seg::Move(self.x, self.y));
            self.open = true;
        }
    }

    fn line_by(&mut self, dx: f64, dy: f64) {
        self.ensure_open();
        self.x += dx;
        self.y += dy;
        self.segs.push(Seg::Line(self.x, self.y));
    }

    fn curve_by(&mut self, d: [f64; 6]) {
        self.ensure_open();
        let (x1, y1) = (self.x + d[0], self.y + d[1]);
        let (x2, y2) = (x1 + d[2], y1 + d[3]);
        let (x3, y3) = (x2 + d[4], y2 + d[5]);
        self.segs.push(Seg::Curve([x1, y1, x2, y2, x3, y3]));
        self.x = x3;
        self.y = y3;
    }

    fn exec(&mut self, code: &'a [u8], depth: usize) -> Ir<()> {
        if depth > MAX_DEPTH {
            return Err(Bad);
        }
        let mut p = 0usize;
        while let Some(&b) = code.get(p) {
            p += 1;
            if self.finished {
                return Ok(());
            }
            *self.budget = self.budget.checked_sub(1).ok_or(Bad)?;
            match b {
                32..=246 => self.push(f64::from(i32::from(b) - 139))?,
                247..=254 => {
                    let w = i32::from(*code.get(p).ok_or(Bad)?);
                    p += 1;
                    let v = if b <= 250 {
                        (i32::from(b) - 247) * 256 + w + 108
                    } else {
                        -(i32::from(b) - 251) * 256 - w - 108
                    };
                    self.push(f64::from(v))?;
                }
                255 => {
                    let raw: [u8; 4] = code
                        .get(p..p + 4)
                        .and_then(|s| s.try_into().ok())
                        .ok_or(Bad)?;
                    p += 4;
                    self.push(f64::from(i32::from_be_bytes(raw)))?;
                }
                1 | 3 => self.stack.clear(),
                4 => {
                    let [dy] = self.take::<1>()?;
                    self.move_by(0.0, dy);
                }
                5 => {
                    let [dx, dy] = self.take::<2>()?;
                    self.line_by(dx, dy);
                }
                6 => {
                    let [dx] = self.take::<1>()?;
                    self.line_by(dx, 0.0);
                }
                7 => {
                    let [dy] = self.take::<1>()?;
                    self.line_by(0.0, dy);
                }
                8 => {
                    let d = self.take::<6>()?;
                    self.curve_by(d);
                }
                9 => {
                    self.stack.clear();
                    self.open = false;
                }
                10 => {
                    let idx = to_index(self.pop()?)?;
                    let font = self.font;
                    let sub = font.subrs.get(idx).ok_or(Bad)?;
                    self.exec(sub, depth + 1)?;
                }
                11 => return Ok(()),
                13 => {
                    let [sbx, wx] = self.take::<2>()?;
                    (self.sbx, self.wx, self.x, self.y) = (sbx, wx, sbx, 0.0);
                }
                14 => {
                    self.stack.clear();
                    self.finished = true;
                }
                21 => {
                    let [dx, dy] = self.take::<2>()?;
                    self.move_by(dx, dy);
                }
                22 => {
                    let [dx] = self.take::<1>()?;
                    self.move_by(dx, 0.0);
                }
                30 => {
                    let [dy1, dx2, dy2, dx3] = self.take::<4>()?;
                    self.curve_by([0.0, dy1, dx2, dy2, dx3, 0.0]);
                }
                31 => {
                    let [dx1, dx2, dy2, dy3] = self.take::<4>()?;
                    self.curve_by([dx1, 0.0, dx2, dy2, 0.0, dy3]);
                }
                12 => {
                    let e = *code.get(p).ok_or(Bad)?;
                    p += 1;
                    self.escape(e)?;
                }
                _ => self.stack.clear(),
            }
        }
        Ok(())
    }

    fn escape(&mut self, e: u8) -> Ir<()> {
        match e {
            // dotsection, vstem3, hstem3
            0..=2 => self.stack.clear(),
            6 => {
                let a = self.take::<5>()?;
                self.seac(a)?;
            }
            7 => {
                let [sbx, sby, wx, _wy] = self.take::<4>()?;
                (self.sbx, self.wx, self.x, self.y) = (sbx, wx, sbx, sby);
            }
            12 => {
                let b = self.pop()?;
                let a = self.pop()?;
                self.push(if b == 0.0 { 0.0 } else { a / b })?;
            }
            16 => self.call_othersubr()?,
            17 => {
                if let Some(v) = self.ps.pop() {
                    self.push(v)?;
                }
            }
            33 => {
                let [x, y] = self.take::<2>()?;
                (self.x, self.y) = (x, y);
            }
            _ => self.stack.clear(),
        }
        Ok(())
    }

    /// `arg1 … argn n othersubr# callothersubr`: flex (0, 1, 2), hint replacement (3).
    fn call_othersubr(&mut self) -> Ir<()> {
        let no = self.pop()?;
        let n = to_index(self.pop()?)?;
        let start = self.stack.len().checked_sub(n).ok_or(Bad)?;
        let args = self.stack.split_off(start);
        self.ps.clear();
        match no as i64 {
            0 => {
                if let Some(pts) = self.flex.take() {
                    self.finish_flex(&pts);
                }
                let at = |i: usize| args.get(i).copied().unwrap_or(0.0);
                // `pop pop setcurrentpoint` must yield `x y`.
                self.ps = vec![at(2), at(1)];
            }
            1 => {
                self.flex = Some(Vec::new());
                self.flex_start = (self.x, self.y);
            }
            2 => {
                let here = (self.x, self.y);
                if let Some(f) = self.flex.as_mut() {
                    f.push(here);
                }
            }
            3 => self.ps = vec![args.first().copied().unwrap_or(3.0)],
            _ => self.ps = args.into_iter().rev().collect(),
        }
        Ok(())
    }

    /// Seven recorded points: reference point, then two Bézier curves.
    fn finish_flex(&mut self, pts: &[(f64, f64)]) {
        let [_, a, b, c, d, e, f, ..] = pts else {
            return;
        };
        if !self.open {
            let (sx, sy) = self.flex_start;
            self.segs.push(Seg::Move(sx, sy));
            self.open = true;
        }
        self.segs.push(Seg::Curve([a.0, a.1, b.0, b.1, c.0, c.1]));
        self.segs.push(Seg::Curve([d.0, d.1, e.0, e.1, f.0, f.1]));
    }

    /// Outline of a `StandardEncoding` component glyph (no nested `seac`).
    fn component(&mut self, code: f64) -> Ir<Vec<Seg>> {
        let code = u8::try_from(to_index(code)?).map_err(|_| Bad)?;
        let name = standard_encoding_name(code).ok_or(Bad)?;
        let font = self.font;
        let idx = *font.index.get(name).ok_or(Bad)?;
        let (_, cs) = font.glyphs.get(idx).ok_or(Bad)?;
        let mut sub = Interp::new(font, &mut *self.budget, Level::Component);
        sub.exec(cs, 1)?;
        Ok(sub.into_segs())
    }

    /// `asb adx ady bchar achar seac`: base glyph plus the accent shifted into place.
    fn seac(&mut self, [asb, adx, ady, bchar, achar]: [f64; 5]) -> Ir<()> {
        if self.level != Level::Glyph {
            return Err(Bad);
        }
        let base = self.component(bchar)?;
        let accent = self.component(achar)?;
        let (ox, oy) = (self.sbx + adx - asb, ady);
        self.segs.extend(base);
        self.segs
            .extend(accent.into_iter().map(|s| s.shifted(ox, oy)));
        self.finished = true;
        Ok(())
    }

    /// Path without a dangling trailing `moveto`.
    fn into_segs(mut self) -> Vec<Seg> {
        while matches!(self.segs.last(), Some(Seg::Move(..))) {
            self.segs.pop();
        }
        self.segs
    }
}

fn run_glyph(font: &Type1, code: &[u8], total: &mut u32) -> Glyph {
    let mut budget = GLYPH_BUDGET.min(*total);
    let before = budget;
    let mut it = Interp::new(font, &mut budget, Level::Glyph);
    let ok = it.exec(code, 0).is_ok();
    let wx = it.wx;
    let segs = if ok { it.into_segs() } else { Vec::new() };
    *total = total.saturating_sub(before - budget);
    Glyph { segs, wx }
}

// ---------------------------------------------------------------------------
// Type 2 charstring emission
// ---------------------------------------------------------------------------

/// Output coordinate system. `baked` fonts carry a non-trivial `FontMatrix`
/// (skew, translation, anisotropic scale) that is applied to the outlines
/// themselves so the CFF can keep the default 1000-unit em.
struct Xform {
    m: [f64; 6],
    baked: bool,
}

impl Xform {
    fn new(m: [f64; 6]) -> Self {
        let pure = m[1] == 0.0
            && m[2] == 0.0
            && m[4] == 0.0
            && m[5] == 0.0
            && m[0] > 0.0
            && (m[0] - m[3]).abs() <= m[0] * 1e-9
            && (16.0..=16_384.0).contains(&(1.0 / m[0]));
        let valid = m.iter().all(|v| v.abs() < 1e3) && m[0] > 0.0 && m[0] * m[3] != m[1] * m[2];
        if valid {
            Self { m, baked: !pure }
        } else {
            Self {
                m: DEFAULT_MATRIX,
                baked: false,
            }
        }
    }

    fn point(&self, x: f64, y: f64) -> (f64, f64) {
        if self.baked {
            let m = &self.m;
            (
                (m[0] * x + m[2] * y + m[4]) * 1000.0,
                (m[1] * x + m[3] * y + m[5]) * 1000.0,
            )
        } else {
            (x, y)
        }
    }

    /// Advance width in the CFF's own units.
    fn width(&self, wx: f64) -> f64 {
        if self.baked {
            wx * self.m[0] * 1000.0
        } else {
            wx
        }
    }

    /// Advance width in 1/1000 em.
    fn width1000(&self, wx: f64) -> u16 {
        u16::try_from((wx * self.m[0] * 1000.0).round().clamp(0.0, 65_535.0) as i64).unwrap_or(0)
    }
}

fn round_coord(v: f64) -> i32 {
    v.round().clamp(-30_000.0, 30_000.0) as i32
}

/// Append a Type 2 integer operand.
fn t2_num(out: &mut Vec<u8>, v: i32) {
    let v = v.clamp(i32::from(i16::MIN), i32::from(i16::MAX));
    match v {
        -107..=107 => out.push((v + 139) as u8),
        108..=1131 => {
            let w = v - 108;
            out.extend_from_slice(&[(w / 256 + 247) as u8, (w % 256) as u8]);
        }
        -1131..=-108 => {
            let w = -v - 108;
            out.extend_from_slice(&[(w / 256 + 251) as u8, (w % 256) as u8]);
        }
        _ => {
            out.push(28);
            out.extend_from_slice(&(v as i16).to_be_bytes());
        }
    }
}

fn t2_op(out: &mut Vec<u8>, width: &mut Option<i32>, args: &[i32], op: u8) {
    if let Some(w) = width.take() {
        t2_num(out, w);
    }
    for &a in args {
        t2_num(out, a);
    }
    out.push(op);
}

fn encode_charstring(g: &Glyph, xf: &Xform) -> Vec<u8> {
    let mut out = Vec::new();
    let mut width = Some(round_coord(xf.width(g.wx)));
    let (mut cx, mut cy) = (0i32, 0i32);
    let pt = |x: f64, y: f64| {
        let (a, b) = xf.point(x, y);
        (round_coord(a), round_coord(b))
    };
    for seg in &g.segs {
        match *seg {
            Seg::Move(x, y) => {
                let (nx, ny) = pt(x, y);
                let (dx, dy) = (nx - cx, ny - cy);
                match (dx, dy) {
                    (_, 0) => t2_op(&mut out, &mut width, &[dx], 22),
                    (0, _) => t2_op(&mut out, &mut width, &[dy], 4),
                    _ => t2_op(&mut out, &mut width, &[dx, dy], 21),
                }
                (cx, cy) = (nx, ny);
            }
            Seg::Line(x, y) => {
                let (nx, ny) = pt(x, y);
                let (dx, dy) = (nx - cx, ny - cy);
                match (dx, dy) {
                    (_, 0) => t2_op(&mut out, &mut width, &[dx], 6),
                    (0, _) => t2_op(&mut out, &mut width, &[dy], 7),
                    _ => t2_op(&mut out, &mut width, &[dx, dy], 5),
                }
                (cx, cy) = (nx, ny);
            }
            Seg::Curve([a, b, c, d, e, f]) => {
                let (x1, y1) = pt(a, b);
                let (x2, y2) = pt(c, d);
                let (x3, y3) = pt(e, f);
                let (d1x, d1y) = (x1 - cx, y1 - cy);
                let (d2x, d2y) = (x2 - x1, y2 - y1);
                let (d3x, d3y) = (x3 - x2, y3 - y2);
                if d1y == 0 && d3x == 0 {
                    t2_op(&mut out, &mut width, &[d1x, d2x, d2y, d3y], 31);
                } else if d1x == 0 && d3y == 0 {
                    t2_op(&mut out, &mut width, &[d1y, d2x, d2y, d3x], 30);
                } else {
                    t2_op(&mut out, &mut width, &[d1x, d1y, d2x, d2y, d3x, d3y], 8);
                }
                (cx, cy) = (x3, y3);
            }
        }
    }
    t2_op(&mut out, &mut width, &[], 14);
    out
}

// ---------------------------------------------------------------------------
// CFF v1 assembly (Adobe Technical Note #5176)
// ---------------------------------------------------------------------------

fn cff_index(items: &[Vec<u8>]) -> R<Vec<u8>> {
    let mut out = Vec::new();
    p16(&mut out, u16::try_from(items.len()).map_err(|_| ERR_LIMIT)?);
    if items.is_empty() {
        return Ok(out);
    }
    let total: usize = items.iter().map(Vec::len).sum::<usize>() + 1;
    let off_size: u8 = match total {
        0..=0xFF => 1,
        0x100..=0xFFFF => 2,
        0x1_0000..=0xFF_FFFF => 3,
        _ => 4,
    };
    out.push(off_size);
    let mut off = 1usize;
    let put = |out: &mut Vec<u8>, v: usize| {
        let b = u32::try_from(v).unwrap_or(u32::MAX).to_be_bytes();
        out.extend_from_slice(&b[4 - usize::from(off_size)..]);
    };
    put(&mut out, off);
    for it in items {
        off += it.len();
        put(&mut out, off);
    }
    for it in items {
        out.extend_from_slice(it);
    }
    Ok(out)
}

/// Smallest DICT integer encoding.
fn dict_int(out: &mut Vec<u8>, v: i32) {
    match v {
        -107..=107 => out.push((v + 139) as u8),
        108..=1131 => {
            let w = v - 108;
            out.extend_from_slice(&[(w / 256 + 247) as u8, (w % 256) as u8]);
        }
        -1131..=-108 => {
            let w = -v - 108;
            out.extend_from_slice(&[(w / 256 + 251) as u8, (w % 256) as u8]);
        }
        -32768..=32767 => {
            out.push(28);
            out.extend_from_slice(&(v as i16).to_be_bytes());
        }
        _ => dict_int5(out, v),
    }
}

/// Fixed-width integer, so DICT size does not depend on the offset it holds.
fn dict_int5(out: &mut Vec<u8>, v: i32) {
    out.push(29);
    out.extend_from_slice(&v.to_be_bytes());
}

/// Real operand for a small positive `v` (12 decimal places, trailing zeros trimmed).
fn dict_real(out: &mut Vec<u8>, v: f64) {
    let scaled = (v * 1e12).round().clamp(0.0, 1e15) as u64;
    let digits = format!("{scaled:012}");
    let (whole, frac) = digits.split_at(digits.len() - 12);
    let mut nibbles: Vec<u8> = whole.bytes().map(|b| b - b'0').collect();
    nibbles.push(0xA);
    nibbles.extend(frac.trim_end_matches('0').bytes().map(|b| b - b'0'));
    nibbles.push(0xF);
    if nibbles.len() % 2 == 1 {
        nibbles.push(0xF);
    }
    out.push(30);
    out.extend(nibbles.chunks(2).map(|c| {
        let hi = c.first().copied().unwrap_or(0xF);
        let lo = c.get(1).copied().unwrap_or(0xF);
        (hi << 4) | lo
    }));
}

struct CffInput<'a> {
    font_name: &'a str,
    glyph_names: &'a [String],
    charstrings: &'a [Vec<u8>],
    xf: &'a Xform,
    bbox: Option<[i32; 4]>,
}

fn build_cff(c: &CffInput<'_>) -> R<Vec<u8>> {
    let std_sid: BTreeMap<&str, u16> = STD_STRINGS
        .iter()
        .enumerate()
        .filter_map(|(i, s)| Some((*s, u16::try_from(i).ok()?)))
        .collect();
    let mut custom: Vec<Vec<u8>> = Vec::new();
    let mut custom_sid: BTreeMap<&str, u16> = BTreeMap::new();
    let mut charset = vec![0u8];
    for name in c.glyph_names.iter().skip(1) {
        let sid = if let Some(&s) = std_sid.get(name.as_str()) {
            s
        } else if let Some(&s) = custom_sid.get(name.as_str()) {
            s
        } else {
            let s = u16::try_from(STD_STRINGS.len() + custom.len()).map_err(|_| ERR_LIMIT)?;
            custom.push(name.as_bytes().to_vec());
            custom_sid.insert(name.as_str(), s);
            s
        };
        p16(&mut charset, sid);
    }

    let header = [1u8, 0, 4, 4];
    let names = cff_index(&[c.font_name.as_bytes().to_vec()])?;
    let strings = cff_index(&custom)?;
    let gsubrs = cff_index(&[])?;
    let charstrings = cff_index(c.charstrings)?;
    let mut private = Vec::new();
    dict_int(&mut private, 0);
    private.push(20); // defaultWidthX
    dict_int(&mut private, 0);
    private.push(21); // nominalWidthX

    let top = |charset_off: usize, cs_off: usize, private_off: usize| -> R<Vec<u8>> {
        let int = |v: usize| i32::try_from(v).map_err(|_| ERR_LIMIT);
        let mut d = Vec::new();
        if let Some(b) = c.bbox {
            for v in b {
                dict_int(&mut d, v);
            }
            d.push(5);
        }
        if !c.xf.baked && (c.xf.m[0] - 0.001).abs() > 1e-12 {
            let a = c.xf.m[0];
            dict_real(&mut d, a);
            d.extend_from_slice(&[139, 139]);
            dict_real(&mut d, a);
            d.extend_from_slice(&[139, 139]);
            d.extend_from_slice(&[12, 7]);
        }
        dict_int5(&mut d, int(charset_off)?);
        d.push(15);
        dict_int5(&mut d, int(cs_off)?);
        d.push(17);
        dict_int(&mut d, int(private.len())?);
        dict_int5(&mut d, int(private_off)?);
        d.push(18);
        Ok(d)
    };
    let top_len = cff_index(&[top(0, 0, 0)?])?.len();
    let charset_off = header.len() + names.len() + top_len + strings.len() + gsubrs.len();
    let cs_off = charset_off + charset.len();
    let private_off = cs_off + charstrings.len();
    let top_index = cff_index(&[top(charset_off, cs_off, private_off)?])?;

    let mut out = header.to_vec();
    for part in [
        &names,
        &top_index,
        &strings,
        &gsubrs,
        &charset,
        &charstrings,
        &private,
    ] {
        out.extend_from_slice(part);
    }
    if out.len() > MAX_TYPE1 {
        return Err(ERR_LIMIT);
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Conversion driver
// ---------------------------------------------------------------------------

struct Converted {
    font_name: String,
    glyphs: Vec<String>,
    widths1000: Vec<u16>,
    /// `(character code, glyph name)` for glyphs that exist.
    encoding: Vec<(u8, String)>,
    cff: Vec<u8>,
}

fn convert(input: &[u8], length1: usize) -> R<Converted> {
    let font = parse_type1(input, length1)?;
    let xf = Xform::new(font.matrix);

    let mut names = vec![".notdef".to_string()];
    let mut sources: Vec<Option<usize>> = vec![font.index.get(".notdef").copied()];
    for (i, (name, _)) in font.glyphs.iter().enumerate() {
        if name != ".notdef" {
            names.push(name.clone());
            sources.push(Some(i));
        }
    }
    if names.len() > MAX_GLYPHS {
        return Err(ERR_LIMIT);
    }

    let mut total = TOTAL_BUDGET;
    let mut charstrings = Vec::with_capacity(names.len());
    let mut widths1000 = Vec::with_capacity(names.len());
    let mut extent: Option<[f64; 4]> = None;
    for src in &sources {
        let glyph = match src.and_then(|i| font.glyphs.get(i)) {
            Some((_, code)) => run_glyph(&font, code, &mut total),
            None => Glyph {
                segs: Vec::new(),
                wx: 0.0,
            },
        };
        for seg in &glyph.segs {
            seg.for_points(|px, py| {
                let (x, y) = xf.point(px, py);
                let e = extent.get_or_insert([x, y, x, y]);
                *e = [e[0].min(x), e[1].min(y), e[2].max(x), e[3].max(y)];
            });
        }
        widths1000.push(xf.width1000(glyph.wx));
        charstrings.push(encode_charstring(&glyph, &xf));
    }

    let header_bbox = font.bbox.and_then(|[a, b, c, d]| {
        let (x0, y0) = xf.point(a, b);
        let (x1, y1) = xf.point(c, d);
        let b = [x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1)];
        (b[2] > b[0] && b[3] > b[1]).then_some(b)
    });
    let bbox = header_bbox.or(extent).map(|b| b.map(round_coord));

    let cff = build_cff(&CffInput {
        font_name: &font.name,
        glyph_names: &names,
        charstrings: &charstrings,
        xf: &xf,
        bbox,
    })?;

    let mut table: BTreeMap<u8, String> = BTreeMap::new();
    match &font.encoding {
        None => {
            for code in 0..=255u8 {
                if let Some(n) = standard_encoding_name(code) {
                    table.insert(code, n.to_string());
                }
            }
        }
        Some(custom) => table.extend(custom.iter().cloned()),
    }
    let encoding: Vec<(u8, String)> = table
        .into_iter()
        .filter(|(_, n)| n != ".notdef" && font.index.contains_key(n))
        .collect();

    Ok(Converted {
        font_name: font.name,
        glyphs: names,
        widths1000,
        encoding,
        cff,
    })
}

// ---------------------------------------------------------------------------
// Public engine entry points
// ---------------------------------------------------------------------------

/// Glyph table of a Type 1 font as JSON:
/// `{"fontName":"…","numGlyphs":N,"glyphs":["…"],"encoding":{"65":"A"},"widths1000":[…]}`.
///
/// `glyphs` / `widths1000` are indexed by the GID of the converted CFF (`.notdef` is 0).
pub fn type1_glyph_info_json(input: &[u8]) -> R<Vec<u8>> {
    let c = convert(input, 0)?;
    let mut out = String::new();
    out.push_str("{\"fontName\":");
    push_json_str(&mut out, c.font_name.as_bytes());
    let _ = write!(out, ",\"numGlyphs\":{},\"glyphs\":[", c.glyphs.len());
    for (i, g) in c.glyphs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_json_str(&mut out, g.as_bytes());
    }
    out.push_str("],\"encoding\":{");
    for (i, (code, name)) in c.encoding.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "\"{code}\":");
        push_json_str(&mut out, name.as_bytes());
    }
    out.push_str("},\"widths1000\":[");
    for (i, w) in c.widths1000.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "{w}");
    }
    out.push_str("]}");
    Ok(out.into_bytes())
}

/// Convert a Type 1 font to CFF and wrap it into an OTS-valid `OTTO` SFNT.
///
/// `payload` layout (little-endian): `"T12O"`, `flags:u16` (bit0 bold, bit1 italic),
/// `ascender:i16` (0 → 800), `descender:i16` (0 → -200), `length1:u32` (clear-text
/// length hint, used only when no `eexec` token is found), `length2:u32` (advisory;
/// the encrypted section is delimited structurally), `type1_len:u32`,
/// `mapping_count:u32`, `width_count:u32`, then the Type 1 bytes,
/// `mapping_count × (codepoint:u32, gid:u16)` and `width_count × width_1000:u16`.
///
/// GIDs are those reported by [`type1_glyph_info_json`]. A zero or missing width
/// falls back to the width recorded in the Type 1 charstring itself.
pub fn wrap_type1_to_otf(payload: &[u8]) -> R<Vec<u8>> {
    if payload.get(..4) != Some(b"T12O".as_slice()) {
        return Err(ERR_ARGS);
    }
    let field = |at: usize| le32(payload, at).ok_or(ERR_ARGS).map(|v| v as usize);
    let half = |at: usize| le16(payload, at).ok_or(ERR_ARGS);
    let (flags, asc, desc) = (half(4)?, half(6)?, half(8)?);
    let length1 = field(10)?;
    let t1_len = field(18)?;
    let map_count = field(22)?;
    let width_count = field(26)?;
    if t1_len > MAX_TYPE1 {
        return Err(ERR_LIMIT);
    }
    let total =
        ENVELOPE_HEADER as u64 + t1_len as u64 + map_count as u64 * 6 + width_count as u64 * 2;
    if total != payload.len() as u64 {
        return Err(ERR_ARGS);
    }
    let t1_end = ENVELOPE_HEADER + t1_len;
    let map_end = t1_end + map_count * 6;
    let t1_bytes = payload.get(ENVELOPE_HEADER..t1_end).ok_or(ERR_ARGS)?;
    let map_bytes = payload.get(t1_end..map_end).ok_or(ERR_ARGS)?;
    let width_bytes = payload.get(map_end..).ok_or(ERR_ARGS)?;

    let c = convert(t1_bytes, length1)?;
    let given: Vec<u16> = width_bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|b| u16::from_le_bytes(*b))
        .collect();
    let widths: Vec<u16> = c
        .widths1000
        .iter()
        .enumerate()
        .map(|(gid, &own)| given.get(gid).copied().filter(|&w| w != 0).unwrap_or(own))
        .collect();

    let mut cf2o = Vec::with_capacity(22 + c.cff.len() + map_bytes.len() + widths.len() * 2);
    cf2o.extend_from_slice(b"CF2O");
    cf2o.extend_from_slice(&flags.to_le_bytes());
    cf2o.extend_from_slice(&asc.to_le_bytes());
    cf2o.extend_from_slice(&desc.to_le_bytes());
    cf2o.extend_from_slice(
        &u32::try_from(c.cff.len())
            .map_err(|_| ERR_LIMIT)?
            .to_le_bytes(),
    );
    cf2o.extend_from_slice(
        &u32::try_from(map_count)
            .map_err(|_| ERR_LIMIT)?
            .to_le_bytes(),
    );
    cf2o.extend_from_slice(
        &u32::try_from(widths.len())
            .map_err(|_| ERR_LIMIT)?
            .to_le_bytes(),
    );
    cf2o.extend_from_slice(&c.cff);
    cf2o.extend_from_slice(map_bytes);
    for w in &widths {
        cf2o.extend_from_slice(&w.to_le_bytes());
    }
    font::wrap_cff_to_otf(&cf2o)
}

#[cfg(test)]
mod tests {
    use super::*;

    // -- Type 1 font builder ------------------------------------------------

    enum T {
        N(i32),
        Op(u8),
        Esc(u8),
    }
    use T::{Esc, Op, N};

    fn cs(items: &[T]) -> Vec<u8> {
        let mut v = Vec::new();
        for it in items {
            match *it {
                N(n @ -107..=107) => v.push((n + 139) as u8),
                N(n @ 108..=1131) => {
                    v.extend_from_slice(&[(247 + (n - 108) / 256) as u8, ((n - 108) % 256) as u8])
                }
                N(n @ -1131..=-108) => {
                    v.extend_from_slice(&[(251 + (-n - 108) / 256) as u8, ((-n - 108) % 256) as u8])
                }
                N(n) => {
                    v.push(255);
                    v.extend_from_slice(&n.to_be_bytes());
                }
                Op(o) => v.push(o),
                Esc(o) => v.extend_from_slice(&[12, o]),
            }
        }
        v
    }

    fn encrypt(plain: &[u8], key: u16, iv: &[u8]) -> Vec<u8> {
        let mut r = key;
        iv.iter()
            .chain(plain)
            .map(|&p| {
                let c = p ^ r.to_be_bytes()[0];
                r = u16::from(c)
                    .wrapping_add(r)
                    .wrapping_mul(C1)
                    .wrapping_add(C2);
                c
            })
            .collect()
    }

    const HSBW: T = Op(13);
    const ENDCHAR: T = Op(14);
    const RMOVETO: T = Op(21);
    const HLINETO: T = Op(6);
    const VLINETO: T = Op(7);
    const RLINETO: T = Op(5);
    const CLOSEPATH: T = Op(9);
    const CALLSUBR: T = Op(10);
    const RETURN: T = Op(11);

    fn subrs() -> Vec<Vec<u8>> {
        vec![
            cs(&[N(3), N(0), Esc(16), Esc(17), Esc(17), Esc(33), RETURN]),
            cs(&[N(0), N(1), Esc(16), RETURN]),
            cs(&[N(0), N(2), Esc(16), RETURN]),
            cs(&[RETURN]),
            cs(&[N(0), N(10), Op(1), RETURN]),
            cs(&[N(100), N(200), RLINETO, RETURN]),
        ]
    }

    fn glyphs() -> Vec<(&'static str, Vec<u8>)> {
        let flex_moves = [
            (100, 0),
            (-50, 0),
            (30, 5),
            (20, -5),
            (50, 0),
            (25, 5),
            (25, -5),
        ];
        let mut flex = vec![N(0), N(800), HSBW, N(100), N(100), RMOVETO, N(1), CALLSUBR];
        for (dx, dy) in flex_moves {
            flex.extend([N(dx), N(dy), RMOVETO, N(2), CALLSUBR]);
        }
        flex.extend([
            N(50),
            N(300),
            N(100),
            N(0),
            CALLSUBR,
            N(100),
            VLINETO,
            CLOSEPATH,
            ENDCHAR,
        ]);
        vec![
            (".notdef", cs(&[N(0), N(500), HSBW, ENDCHAR])),
            (
                "A",
                cs(&[
                    N(50),
                    N(600),
                    HSBW,
                    N(100),
                    N(0),
                    RMOVETO,
                    N(400),
                    HLINETO,
                    N(700),
                    VLINETO,
                    N(-400),
                    HLINETO,
                    CLOSEPATH,
                    ENDCHAR,
                ]),
            ),
            (
                "B",
                cs(&[
                    N(10),
                    N(700),
                    HSBW,
                    N(0),
                    N(0),
                    RMOVETO,
                    N(4),
                    N(1),
                    N(3),
                    Esc(16),
                    Esc(17),
                    CALLSUBR,
                    N(5),
                    CALLSUBR,
                    N(3),
                    CALLSUBR,
                    N(-60),
                    N(2),
                    Esc(12),
                    HLINETO,
                    CLOSEPATH,
                    ENDCHAR,
                ]),
            ),
            ("F", cs(&flex)),
            (
                "acute",
                cs(&[
                    N(0),
                    N(300),
                    HSBW,
                    N(100),
                    N(500),
                    RMOVETO,
                    N(100),
                    HLINETO,
                    N(100),
                    VLINETO,
                    N(-100),
                    HLINETO,
                    CLOSEPATH,
                    ENDCHAR,
                ]),
            ),
            (
                "Aacute",
                cs(&[
                    N(50),
                    N(600),
                    HSBW,
                    N(0),
                    N(150),
                    N(200),
                    N(65),
                    N(194),
                    Esc(6),
                ]),
            ),
            ("loop", cs(&[N(0), N(250), HSBW, N(6), CALLSUBR, ENDCHAR])),
            (
                "custom.name",
                cs(&[
                    N(0),
                    N(321),
                    HSBW,
                    N(10),
                    N(10),
                    RMOVETO,
                    N(5),
                    VLINETO,
                    ENDCHAR,
                ]),
            ),
        ]
    }

    struct Build {
        len_iv: i64,
        hex: bool,
        matrix: &'static str,
        encoding: &'static str,
    }

    impl Default for Build {
        fn default() -> Self {
            Self {
                len_iv: 4,
                hex: false,
                matrix: "[0.001 0 0 0.001 0 0]",
                encoding: "256 array\n0 1 255 {1 index exch /.notdef put} for\ndup 65 /A put\ndup 66 /B put\ndup 8#301 /Aacute put\nreadonly def",
            }
        }
    }

    fn private_section(b: &Build) -> Vec<u8> {
        let mut subrs = subrs();
        // Loop subr (index 6) calls itself.
        subrs.push(cs(&[N(6), CALLSUBR, RETURN]));
        let blob = |plain: &[u8]| -> Vec<u8> {
            match usize::try_from(b.len_iv) {
                Ok(n) => encrypt(plain, 4330, &vec![b'x'; n]),
                Err(_) => plain.to_vec(),
            }
        };
        let mut p = Vec::new();
        p.extend_from_slice(
            format!(
                "dup /Private 8 dict dup begin\n/RD {{string currentfile exch readstring pop}} executeonly def\n/ND {{noaccess def}} executeonly def\n/NP {{noaccess put}} executeonly def\n/BlueValues [-15 0 700 715] def\n/lenIV {} def\n/Subrs {} array\n",
                b.len_iv,
                subrs.len()
            )
            .as_bytes(),
        );
        for (i, s) in subrs.iter().enumerate() {
            let e = blob(s);
            p.extend_from_slice(format!("dup {i} {} RD ", e.len()).as_bytes());
            p.extend_from_slice(&e);
            p.extend_from_slice(b" NP\n");
        }
        p.extend_from_slice(
            format!(
                "ND\n2 index /CharStrings {} dict dup begin\n",
                glyphs().len()
            )
            .as_bytes(),
        );
        for (name, code) in glyphs() {
            let e = blob(&code);
            p.extend_from_slice(format!("/{name} {} -| ", e.len()).as_bytes());
            p.extend_from_slice(&e);
            p.extend_from_slice(b" |-\n");
        }
        p.extend_from_slice(b"end\nend\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n");
        p
    }

    fn clear_text(b: &Build) -> Vec<u8> {
        format!(
            "%!PS-AdobeFont-1.0: Test 1.0\n12 dict begin\n/FontInfo 1 dict dup begin /Notice (a (nested) string) readonly def end readonly def\n/FontName /ABCDEF+Test-Font def\n/FontMatrix {} readonly def\n/FontBBox {{0 0 600 700}} readonly def\n/Encoding {}\ncurrentdict end\ncurrentfile eexec\n",
            b.matrix, b.encoding
        )
        .into_bytes()
    }

    fn trailer() -> Vec<u8> {
        let mut t = Vec::new();
        for _ in 0..8 {
            t.extend_from_slice(&[b'0'; 64]);
            t.push(b'\n');
        }
        t.extend_from_slice(b"cleartomark\n");
        t
    }

    fn cipher(b: &Build) -> Vec<u8> {
        encrypt(&private_section(b), 55_665, &[0, 0, 0, 0])
    }

    fn build_raw(b: &Build) -> Vec<u8> {
        let mut out = clear_text(b);
        let c = cipher(b);
        if b.hex {
            for (i, chunk) in c.chunks(32).enumerate() {
                if i > 0 {
                    out.push(b'\n');
                }
                for byte in chunk {
                    out.extend_from_slice(format!("{byte:02X}").as_bytes());
                }
            }
            out.push(b'\n');
        } else {
            out.extend_from_slice(&c);
        }
        out.extend_from_slice(&trailer());
        out
    }

    fn build_pfb(b: &Build) -> Vec<u8> {
        let seg = |kind: u8, data: &[u8]| {
            let mut v = vec![0x80, kind];
            v.extend_from_slice(&(data.len() as u32).to_le_bytes());
            v.extend_from_slice(data);
            v
        };
        let mut out = seg(1, &clear_text(b));
        out.extend(seg(2, &cipher(b)));
        out.extend(seg(1, &trailer()));
        out.extend_from_slice(&[0x80, 3]);
        out
    }

    fn font(b: &Build) -> Type1 {
        parse_type1(&build_raw(b), 0).expect("parse")
    }

    fn glyph(f: &Type1, name: &str) -> Glyph {
        let idx = f.index[name];
        let mut total = TOTAL_BUDGET;
        run_glyph(f, &f.glyphs[idx].1, &mut total)
    }

    // -- Type 2 decoder (verifies emitted charstrings) -----------------------

    fn decode_t2(code: &[u8]) -> (Option<i32>, Vec<Seg>) {
        let (mut st, mut segs, mut p): (Vec<i32>, Vec<Seg>, usize) = (vec![], vec![], 0);
        let (mut x, mut y) = (0i32, 0i32);
        let mut width = None;
        let f = |v: i32| f64::from(v);
        while p < code.len() {
            let b = code[p];
            p += 1;
            match b {
                32..=246 => st.push(i32::from(b) - 139),
                247..=250 => {
                    st.push((i32::from(b) - 247) * 256 + i32::from(code[p]) + 108);
                    p += 1;
                }
                251..=254 => {
                    st.push(-(i32::from(b) - 251) * 256 - i32::from(code[p]) - 108);
                    p += 1;
                }
                28 => {
                    st.push(i32::from(i16::from_be_bytes([code[p], code[p + 1]])));
                    p += 2;
                }
                21 | 22 | 4 => {
                    let want = if b == 21 { 2 } else { 1 };
                    assert!(st.len() == want || st.len() == want + 1, "move args {st:?}");
                    if st.len() > want {
                        assert!(
                            width.is_none() && segs.is_empty(),
                            "width only before first op"
                        );
                        width = Some(st.remove(0));
                    }
                    match b {
                        21 => (x, y) = (x + st[0], y + st[1]),
                        22 => x += st[0],
                        _ => y += st[0],
                    }
                    segs.push(Seg::Move(f(x), f(y)));
                    st.clear();
                }
                5..=7 => {
                    match b {
                        5 => (x, y) = (x + st[0], y + st[1]),
                        6 => x += st[0],
                        _ => y += st[0],
                    }
                    segs.push(Seg::Line(f(x), f(y)));
                    st.clear();
                }
                8 | 30 | 31 => {
                    let d: [i32; 6] = match (b, st.as_slice()) {
                        (8, &[a, b, c, d, e, g]) => [a, b, c, d, e, g],
                        (31, &[a, b, c, d]) => [a, 0, b, c, 0, d],
                        (30, &[a, b, c, d]) => [0, a, b, c, d, 0],
                        _ => panic!("curve args {st:?}"),
                    };
                    let (x1, y1) = (x + d[0], y + d[1]);
                    let (x2, y2) = (x1 + d[2], y1 + d[3]);
                    (x, y) = (x2 + d[4], y2 + d[5]);
                    segs.push(Seg::Curve([f(x1), f(y1), f(x2), f(y2), f(x), f(y)]));
                    st.clear();
                }
                14 => {
                    assert!(st.len() <= 1);
                    if let Some(&w) = st.first() {
                        width = Some(w);
                    }
                    assert_eq!(p, code.len(), "endchar must be last");
                    return (width, segs);
                }
                _ => panic!("unexpected op {b}"),
            }
        }
        panic!("no endchar");
    }

    // -- tests ---------------------------------------------------------------

    #[test]
    fn lexer_and_numbers() {
        let mut lx = Lexer::new(b"/A{x}(a (b) \\) c)[1 2]% comment\n/lenIV 8#17 <<");
        let toks: Vec<&[u8]> = std::iter::from_fn(|| lx.next_token()).collect();
        assert_eq!(
            toks,
            [
                &b"/A"[..],
                b"{",
                b"x",
                b"}",
                b"(a (b) \\) c)",
                b"[",
                b"1",
                b"2",
                b"]",
                b"/lenIV",
                b"8#17",
                b"<",
                b"<"
            ]
        );
        assert_eq!(parse_int(b"8#17"), Some(15));
        assert_eq!(parse_int(b"-4"), Some(-4));
        assert_eq!(parse_int(b"RD"), None);
        assert_eq!(parse_int(b"-"), None);
        assert_eq!(parse_f64(b"0.0005"), Some(0.0005));
        assert_eq!(parse_f64(b"inf"), None);
        assert_eq!(parse_f64(b"-nan"), None);
    }

    #[test]
    fn standard_encoding_names() {
        for (code, name) in [
            (32, "space"),
            (39, "quoteright"),
            (65, "A"),
            (96, "quoteleft"),
            (161, "exclamdown"),
            (194, "acute"),
            (225, "AE"),
            (251, "germandbls"),
        ] {
            assert_eq!(standard_encoding_name(code), Some(name), "code {code}");
        }
        for code in [0, 31, 127, 160, 176, 190, 255] {
            assert_eq!(standard_encoding_name(code), None, "code {code}");
        }
    }

    #[test]
    fn parses_header_private_and_charstrings() {
        let f = font(&Build::default());
        assert_eq!(f.name, "ABCDEF+Test-Font");
        assert_eq!(f.bbox, Some([0.0, 0.0, 600.0, 700.0]));
        assert_eq!(f.matrix, DEFAULT_MATRIX);
        assert_eq!(
            f.encoding,
            Some(vec![
                (65, "A".into()),
                (66, "B".into()),
                (193, "Aacute".into())
            ])
        );
        assert_eq!(f.subrs.len(), 7);
        assert_eq!(f.glyphs.len(), glyphs().len());
        assert_eq!(f.subrs[3], cs(&[RETURN]));
        assert_eq!(f.glyphs[1].1, glyphs()[1].1);
    }

    #[test]
    fn every_container_and_lenfiv_yields_the_same_font() {
        let reference = convert(&build_raw(&Build::default()), 0).expect("raw");
        let hex = convert(
            &build_raw(&Build {
                hex: true,
                ..Build::default()
            }),
            0,
        )
        .expect("hex");
        let pfb = convert(&build_pfb(&Build::default()), 0).expect("pfb");
        let iv0 = convert(
            &build_raw(&Build {
                len_iv: 0,
                ..Build::default()
            }),
            0,
        )
        .expect("lenIV 0");
        let clear = convert(
            &build_raw(&Build {
                len_iv: -1,
                ..Build::default()
            }),
            0,
        )
        .expect("lenIV -1");
        for other in [&hex, &pfb, &iv0, &clear] {
            assert_eq!(other.cff, reference.cff);
            assert_eq!(other.glyphs, reference.glyphs);
        }
    }

    #[test]
    fn length1_is_a_fallback_when_eexec_token_is_missing() {
        let raw = build_raw(&Build::default());
        let (_, start) = find_eexec(&raw).expect("eexec");
        // Corrupt the token so only Length1 can locate the cipher text.
        let mut broken = raw.clone();
        let at = raw.windows(5).position(|w| w == b"eexec").expect("pos");
        broken[at] = b'X';
        assert!(convert(&broken, 0).is_err());
        let ok = convert(&broken, start).expect("length1");
        assert_eq!(ok.cff, convert(&raw, 0).expect("raw").cff);
    }

    #[test]
    fn interprets_paths() {
        let f = font(&Build::default());
        let mv = Seg::Move;
        let ln = Seg::Line;
        assert_eq!(
            glyph(&f, "A").segs,
            [
                mv(150.0, 0.0),
                ln(550.0, 0.0),
                ln(550.0, 700.0),
                ln(150.0, 700.0)
            ]
        );
        assert_eq!(glyph(&f, "A").wx, 600.0);
        // callsubr + hint-replacement othersubr + div
        assert_eq!(
            glyph(&f, "B").segs,
            [mv(10.0, 0.0), ln(110.0, 200.0), ln(80.0, 200.0)]
        );
        // flex becomes two curves, setcurrentpoint resumes at the flex end point
        assert_eq!(
            glyph(&f, "F").segs,
            [
                mv(100.0, 100.0),
                Seg::Curve([150.0, 100.0, 180.0, 105.0, 200.0, 100.0]),
                Seg::Curve([250.0, 100.0, 275.0, 105.0, 300.0, 100.0]),
                ln(300.0, 200.0),
            ]
        );
        // seac: accent origin = composite sbx + adx - asb, ady
        let mut expect = glyph(&f, "A").segs;
        expect.extend(
            glyph(&f, "acute")
                .segs
                .into_iter()
                .map(|s| s.shifted(200.0, 200.0)),
        );
        assert_eq!(glyph(&f, "Aacute").segs, expect);
        assert_eq!(glyph(&f, "Aacute").wx, 600.0);
        assert_eq!(
            glyph(&f, "custom.name").segs,
            [mv(10.0, 10.0), ln(10.0, 15.0)]
        );
        // recursive subr: glyph degrades to empty instead of hanging
        assert!(glyph(&f, "loop").segs.is_empty());
        assert!(glyph(&f, ".notdef").segs.is_empty());
    }

    #[test]
    fn emitted_type2_decodes_back_to_the_same_paths() {
        let f = font(&Build::default());
        let xf = Xform::new(f.matrix);
        for (name, _) in glyphs() {
            let g = glyph(&f, name);
            let (width, segs) = decode_t2(&encode_charstring(&g, &xf));
            assert_eq!(width, Some(g.wx as i32), "{name} width");
            assert_eq!(segs, g.segs, "{name} path");
        }
    }

    #[test]
    fn converts_to_valid_cff_with_names_widths_and_encoding() {
        let c = convert(&build_raw(&Build::default()), 0).expect("convert");
        assert_eq!(c.font_name, "ABCDEF+Test-Font");
        assert_eq!(
            c.glyphs,
            [
                ".notdef",
                "A",
                "B",
                "F",
                "acute",
                "Aacute",
                "loop",
                "custom.name"
            ]
        );
        assert_eq!(c.widths1000, [500, 600, 700, 800, 300, 600, 250, 321]);
        assert_eq!(
            c.encoding,
            [(65, "A".into()), (66, "B".into()), (193, "Aacute".into())]
        );
        let names =
            String::from_utf8(font::cff_glyph_names_json(&c.cff).expect("cff")).expect("utf8");
        assert_eq!(
            names,
            "{\"cid\":false,\"numGlyphs\":8,\"glyphs\":[\".notdef\",\"A\",\"B\",\"F\",\"acute\",\"Aacute\",\"loop\",\"custom.name\"]}"
        );
    }

    #[test]
    fn synthesises_notdef_when_absent() {
        let mut b = Vec::new();
        let g = glyphs();
        let only_a = [&g[1]];
        // Re-use the builder by building a font whose single glyph is `A`.
        let build = Build::default();
        let mut p = String::from("/Subrs 0 array\nND\n2 index /CharStrings 1 dict dup begin\n")
            .into_bytes();
        let e = encrypt(&only_a[0].1, 4330, &[b'x'; 4]);
        p.extend_from_slice(format!("/A {} RD ", e.len()).as_bytes());
        p.extend_from_slice(&e);
        p.extend_from_slice(b" ND\nend\n");
        b.extend_from_slice(&clear_text(&build));
        b.extend_from_slice(&encrypt(&p, 55_665, &[0, 0, 0, 0]));
        let c = convert(&b, 0).expect("convert");
        assert_eq!(c.glyphs, [".notdef", "A"]);
        assert_eq!(c.widths1000, [0, 600]);
    }

    #[test]
    fn glyph_info_json_shape() {
        let json =
            String::from_utf8(type1_glyph_info_json(&build_raw(&Build::default())).expect("json"))
                .expect("utf8");
        assert!(json.starts_with(
            "{\"fontName\":\"ABCDEF+Test-Font\",\"numGlyphs\":8,\"glyphs\":[\".notdef\",\"A\","
        ));
        assert!(json.contains("\"encoding\":{\"65\":\"A\",\"66\":\"B\",\"193\":\"Aacute\"}"));
        assert!(json.ends_with("\"widths1000\":[500,600,700,800,300,600,250,321]}"));
    }

    #[test]
    fn standard_encoding_is_filtered_to_existing_glyphs() {
        let b = Build {
            encoding: "StandardEncoding def",
            ..Build::default()
        };
        let c = convert(&build_raw(&b), 0).expect("convert");
        assert_eq!(
            c.encoding,
            [
                (65, "A".into()),
                (66, "B".into()),
                (70, "F".into()),
                (194, "acute".into())
            ]
        );
    }

    #[test]
    fn matrices_are_native_when_pure_scale_and_baked_otherwise() {
        assert!(!Xform::new(DEFAULT_MATRIX).baked);
        let lato = Xform::new([0.0005, 0.0, 0.0, 0.0005, 0.0, 0.0]);
        assert!(!lato.baked);
        assert_eq!(lato.width1000(1037.0), 519);
        let slanted = Xform::new([0.001, 0.0, 0.000_167, 0.001, 0.0, 0.0]);
        assert!(slanted.baked);
        let (x, y) = slanted.point(100.0, 1000.0);
        assert!((x - 267.0).abs() < 1e-9 && (y - 1000.0).abs() < 1e-9);
        assert!((slanted.width(500.0) - 500.0).abs() < 1e-9);
        // degenerate matrices fall back to the default
        let bad = Xform::new([0.0; 6]);
        assert!(!bad.baked && bad.m == DEFAULT_MATRIX);
    }

    #[test]
    fn wraps_into_otto_with_custom_matrix_and_given_widths() {
        let t1 = build_raw(&Build {
            matrix: "[0.0005 0 0 0.0005 0 0]",
            ..Build::default()
        });
        let mut env = b"T12O".to_vec();
        env.extend_from_slice(&1u16.to_le_bytes()); // bold
        env.extend_from_slice(&0i16.to_le_bytes());
        env.extend_from_slice(&0i16.to_le_bytes());
        for v in [0u32, 0, t1.len() as u32, 2, 3] {
            env.extend_from_slice(&v.to_le_bytes());
        }
        env.extend_from_slice(&t1);
        for (cp, gid) in [(65u32, 1u16), (66, 2)] {
            env.extend_from_slice(&cp.to_le_bytes());
            env.extend_from_slice(&gid.to_le_bytes());
        }
        for w in [0u16, 650, 0] {
            env.extend_from_slice(&w.to_le_bytes());
        }
        let otf = wrap_type1_to_otf(&env).expect("wrap");
        assert_eq!(&otf[..4], b"OTTO");
        assert_eq!(u16::from_be_bytes([otf[4], otf[5]]), 9);
        let table = |tag: &[u8; 4]| {
            (0..9)
                .map(|i| 12 + 16 * i)
                .find(|&r| &otf[r..r + 4] == tag)
                .map(|r| {
                    let off = u32::from_be_bytes([otf[r + 8], otf[r + 9], otf[r + 10], otf[r + 11]])
                        as usize;
                    let len =
                        u32::from_be_bytes([otf[r + 12], otf[r + 13], otf[r + 14], otf[r + 15]])
                            as usize;
                    &otf[off..off + len]
                })
                .expect("table")
        };
        let head = table(b"head");
        assert_eq!(u16::from_be_bytes([head[18], head[19]]), 2000);
        let hmtx = table(b"hmtx");
        let adv = |g: usize| u16::from_be_bytes([hmtx[g * 4], hmtx[g * 4 + 1]]);
        // glyph 0: own width 500 units; glyph 1: caller width 650/1000 em → 1300 units;
        // glyph 2: own width 700 units (kept as-is: the charstring is already in 2000-unit space)
        assert_eq!((adv(0), adv(1), adv(2)), (500, 1300, 700));
        let cff = table(b"CFF ");
        assert!(font::cff_glyph_names_json(cff).is_ok());
    }

    #[test]
    fn rejects_bad_envelopes_and_limits() {
        assert_eq!(wrap_type1_to_otf(b"nope"), Err(ERR_ARGS));
        assert_eq!(wrap_type1_to_otf(b"T12O"), Err(ERR_ARGS));
        let mut env = b"T12O".to_vec();
        env.extend_from_slice(&[0; 6]);
        for v in [0u32, 0, 5, 0, 0] {
            env.extend_from_slice(&v.to_le_bytes());
        }
        assert_eq!(wrap_type1_to_otf(&env), Err(ERR_ARGS)); // length mismatch
        env.extend_from_slice(b"12345");
        assert_eq!(wrap_type1_to_otf(&env), Err(ERR_CORRUPT)); // not a font
        let mut huge = b"T12O".to_vec();
        huge.extend_from_slice(&[0; 6]);
        for v in [0u32, 0, (MAX_TYPE1 + 1) as u32, 0, 0] {
            huge.extend_from_slice(&v.to_le_bytes());
        }
        assert_eq!(wrap_type1_to_otf(&huge), Err(ERR_LIMIT));
        assert_eq!(
            type1_glyph_info_json(&vec![b'a'; MAX_TYPE1 + 1]),
            Err(ERR_LIMIT)
        );
        assert_eq!(type1_glyph_info_json(&[]), Err(ERR_ARGS));
        assert_eq!(
            type1_glyph_info_json(b"%!PS-AdobeFont-1.0\n"),
            Err(ERR_CORRUPT)
        );
    }

    #[test]
    fn corrupt_input_never_panics() {
        let raw = build_raw(&Build::default());
        let hex = build_raw(&Build {
            hex: true,
            ..Build::default()
        });
        let pfb = build_pfb(&Build::default());
        for base in [&raw, &hex, &pfb] {
            for n in (0..base.len()).step_by(7) {
                let _ = convert(&base[..n], 0);
            }
        }
        let mut seed = 0x1234_5678u32;
        let mut next = move || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            seed >> 8
        };
        for _ in 0..400 {
            for base in [&raw, &pfb] {
                let mut m = base.clone();
                for _ in 0..(1 + next() % 6) {
                    let i = next() as usize % m.len();
                    m[i] = next() as u8;
                }
                let _ = convert(&m, 0);
            }
        }
    }
}
