//! EMF+ (GDI+) record scanner that emits a safe, bounded SVG document.

use crate::MediaError;
use core::fmt::Write;

const EMR_COMMENT: u32 = 70;
const EMR_EOF: u32 = 14;
const EMFPLUS_ID: u32 = 0x2B46_4D45;
const MAX_RECORDS: usize = 200_000;
const MAX_POINTS: u32 = 65_536;
const MAX_OUT: usize = 16 * 1024 * 1024;
const MAX_TEXT: usize = 4096;
const MAX_SAVE_DEPTH: usize = 256;
const MAX_CLIPS: u32 = 4096;
const MAX_CLIP_DEPTH: usize = 32;
const LIM: f32 = 1.0e7;

fn u16at(d: &[u8], o: usize) -> Option<u16> {
    Some(u16::from_le_bytes(
        <[u8; 2]>::try_from(d.get(o..o.checked_add(2)?)?).ok()?,
    ))
}
fn u32at(d: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        <[u8; 4]>::try_from(d.get(o..o.checked_add(4)?)?).ok()?,
    ))
}
fn f32at(d: &[u8], o: usize) -> Option<f32> {
    u32at(d, o).map(f32::from_bits)
}
fn i16at(d: &[u8], o: usize) -> Option<i16> {
    u16at(d, o).map(|v| v as i16)
}

/// Finite, bounded float; anything else becomes 0.
fn fin(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(-LIM, LIM)
    } else {
        0.0
    }
}

fn num_d(out: &mut String, v: f32, scale: i64) {
    let s = (f64::from(fin(v)) * scale as f64).round() as i64;
    if s < 0 {
        out.push('-');
    }
    let a = s.unsigned_abs();
    let (ip, mut fp) = (a / scale as u64, a % scale as u64);
    let _ = write!(out, "{ip}");
    if fp != 0 {
        let mut digits = if scale == 1000 { 3 } else { 6 };
        while fp % 10 == 0 {
            fp /= 10;
            digits -= 1;
        }
        let _ = write!(out, ".{fp:0digits$}");
    }
}
fn num(out: &mut String, v: f32) {
    num_d(out, v, 1000);
}

type Xf = [f32; 6];
const IDENT: Xf = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

/// Row-vector composition: apply `a`, then `b`.
fn mul(a: &Xf, b: &Xf) -> Xf {
    [
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    ]
}

enum Obj {
    Brush(u32),
    Pen {
        width: f32,
        color: u32,
    },
    Path {
        pts: Vec<(f32, f32)>,
        types: Vec<u8>,
    },
    Font(f32),
}

struct SavedState {
    idx: u32,
    xf: Xf,
    page_xf: Xf,
    clips: Vec<u32>,
}

struct St {
    objs: Vec<Option<Obj>>,
    xf: Xf,
    page_xf: Xf,
    dpi: (f32, f32),
    bounds: [f32; 4],
    saves: Vec<SavedState>,
    defs: String,
    clip_count: u32,
    active_clips: Vec<u32>,
    open_clips: Vec<u32>,
    out: String,
    seen: bool,
    is_dual: bool,
}

fn hex(out: &mut String, c: u32) {
    const H: &[u8; 16] = b"0123456789abcdef";
    out.push('#');
    for sh in [20, 16, 12, 8, 4, 0] {
        out.push(char::from(H[((c >> sh) & 15) as usize]));
    }
}

fn paint(out: &mut String, attr: &str, c: u32) {
    let _ = write!(out, " {attr}=\"");
    hex(out, c);
    out.push('"');
    let a = c >> 24;
    if a < 255 {
        let _ = write!(out, " {attr}-opacity=\"");
        num(out, a as f32 / 255.0);
        out.push('"');
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Enc {
    Int16,
    Float,
}

impl Enc {
    fn of(flags: u16) -> Self {
        if flags & 0x4000 != 0 {
            Self::Int16
        } else {
            Self::Float
        }
    }
}

/// Read `n` points (compressed int16 or float32) starting at `o`.
fn points(d: &[u8], o: usize, n: u32, enc: Enc) -> Option<Vec<(f32, f32)>> {
    if n > MAX_POINTS {
        return None;
    }
    let compressed = enc == Enc::Int16;
    let step = if compressed { 4 } else { 8 };
    let mut v = Vec::with_capacity(n as usize);
    for i in 0..n as usize {
        let p = o + i * step;
        v.push(if compressed {
            (f32::from(i16at(d, p)?), f32::from(i16at(d, p + 2)?))
        } else {
            (f32at(d, p)?, f32at(d, p + 4)?)
        });
    }
    Some(v)
}

fn rect(d: &[u8], o: usize, enc: Enc) -> Option<[f32; 4]> {
    let p = points(d, o, 2, enc)?;
    Some([p[0].0, p[0].1, p[1].0, p[1].1])
}

fn xf_pt(m: &Xf, p: (f32, f32)) -> (f32, f32) {
    (
        fin(p.0 * m[0] + p.1 * m[2] + m[4]),
        fin(p.0 * m[1] + p.1 * m[3] + m[5]),
    )
}

fn write_matrix(out: &mut String, m: &Xf) {
    if *m != IDENT {
        out.push_str(" transform=\"matrix(");
        for (i, v) in m.iter().enumerate() {
            if i > 0 {
                out.push(' ');
            }
            num_d(out, *v, 1_000_000);
        }
        out.push_str(")\"");
    }
}

impl St {
    fn eff_xf(&self) -> Xf {
        mul(&self.xf, &self.page_xf)
    }

    fn sync_clips(&mut self) {
        let mut common = 0usize;
        while common < self.open_clips.len()
            && common < self.active_clips.len()
            && self.open_clips[common] == self.active_clips[common]
        {
            common += 1;
        }
        while self.open_clips.len() > common {
            self.open_clips.pop();
            self.out.push_str("</g>");
        }
        for &id in &self.active_clips[common..] {
            let _ = write!(self.out, "<g clip-path=\"url(#c{id})\">");
            self.open_clips.push(id);
        }
    }

    fn tag(&mut self, name: &str) {
        self.sync_clips();
        self.out.push('<');
        self.out.push_str(name);
    }

    fn end(&mut self, closing: &str) {
        let xf = self.eff_xf();
        write_matrix(&mut self.out, &xf);
        self.out.push_str(closing);
        self.seen = true;
    }

    fn brush_color(&self, flags: u16, v: u32) -> Option<u32> {
        if flags & 0x8000 != 0 {
            return Some(v);
        }
        match self.objs.get((v & 0xFF) as usize)? {
            Some(Obj::Brush(c)) => Some(*c),
            _ => None,
        }
    }

    fn stroke(&mut self, id: usize) {
        let (w, c) = match self.objs.get(id) {
            Some(Some(Obj::Pen { width, color })) => (*width, *color),
            _ => (1.0, 0xFF00_0000),
        };
        self.out.push_str(" fill=\"none\"");
        paint(&mut self.out, "stroke", c);
        self.out.push_str(" stroke-width=\"");
        num(&mut self.out, if w < 1.0 { 1.0 } else { w });
        self.out.push('"');
    }

    fn path_d(pts: &[(f32, f32)], types: &[u8]) -> String {
        let mut s = String::new();
        let pt = |s: &mut String, i: usize| {
            num(s, pts[i].0);
            s.push(' ');
            num(s, pts[i].1);
        };
        let n = pts.len().min(types.len());
        let mut i = 0;
        while i < n {
            let t = types[i];
            match t & 0x0F {
                0 => s.push('M'),
                3 if i + 2 < n => {
                    s.push('C');
                    pt(&mut s, i);
                    s.push(' ');
                    pt(&mut s, i + 1);
                    s.push(' ');
                    i += 2;
                }
                _ => s.push('L'),
            }
            pt(&mut s, i);
            if types[i] & 0x80 != 0 {
                s.push('Z');
            }
            i += 1;
        }
        s
    }

    fn object(&mut self, flags: u16, d: &[u8]) {
        if flags & 0x8000 != 0 {
            return;
        }
        let id = (flags & 0xFF) as usize;
        let obj = match (flags >> 8) & 0x7F {
            1 => Self::brush(d).map(Obj::Brush),
            2 => Self::pen(d),
            3 => Self::path(d),
            6 => f32at(d, 4).map(|s| Obj::Font(fin(s).clamp(1.0, 4096.0))),
            _ => None,
        };
        if let Some(slot) = self.objs.get_mut(id) {
            *slot = obj;
        }
    }

    fn brush(d: &[u8]) -> Option<u32> {
        match u32at(d, 4)? {
            0 => u32at(d, 8),
            1 => u32at(d, 12),
            4 => u32at(d, 32),
            _ => Some(0xFF80_8080),
        }
    }

    fn pen(d: &[u8]) -> Option<Obj> {
        let flags = u32at(d, 8)?;
        let width = fin(f32at(d, 16)?);
        let mut o = 20usize;
        for (bit, size) in [
            (0x1, 24),
            (0x2, 4),
            (0x4, 4),
            (0x8, 4),
            (0x10, 4),
            (0x20, 4),
            (0x40, 4),
            (0x80, 4),
        ] {
            if flags & bit != 0 {
                o += size;
            }
        }
        if flags & 0x100 != 0 {
            o += 4 + 4 * u32at(d, o)?.min(1024) as usize;
        }
        if flags & 0x200 != 0 {
            o += 4;
        }
        if flags & 0x400 != 0 {
            o += 4 + 4 * u32at(d, o)?.min(1024) as usize;
        }
        let color = if flags & 0x1800 == 0 {
            Self::brush(d.get(o..)?)?
        } else {
            0xFF00_0000
        };
        Some(Obj::Pen { width, color })
    }

    fn path(d: &[u8]) -> Option<Obj> {
        let n = u32at(d, 4)?;
        let flags = u16at(d, 8)?;
        if n > MAX_POINTS || flags & 0x0800 != 0 {
            return None;
        }
        let comp = Enc::of(flags);
        let pts = points(d, 12, n, comp)?;
        let to = 12 + n as usize * if comp == Enc::Int16 { 4 } else { 8 };
        let types = d.get(to..to + n as usize)?.to_vec();
        Some(Obj::Path { pts, types })
    }

    fn set_xf(&mut self, v: Xf) {
        if v.iter().all(|x| x.is_finite() && x.abs() < LIM) {
            self.xf = v;
        }
    }

    fn mat(d: &[u8]) -> Option<Xf> {
        let mut m = IDENT;
        for (i, s) in m.iter_mut().enumerate() {
            *s = f32at(d, i * 4)?;
        }
        Some(m)
    }

    fn alloc_clip(&mut self) -> Option<u32> {
        if self.clip_count >= MAX_CLIPS {
            return None;
        }
        self.clip_count += 1;
        Some(self.clip_count)
    }

    fn push_exclude_outer(&self, d: &mut String) {
        let [ox0, oy0, ox1, oy1] = self.bounds;
        d.push('M');
        num(d, ox0);
        d.push(' ');
        num(d, oy0);
        d.push('L');
        num(d, ox1);
        d.push(' ');
        num(d, oy0);
        d.push('L');
        num(d, ox1);
        d.push(' ');
        num(d, oy1);
        d.push('L');
        num(d, ox0);
        d.push(' ');
        num(d, oy1);
        d.push('Z');
    }

    fn apply_clip_mode(&mut self, mode: u16, id: u32) {
        match mode {
            1 | 4 => {
                // Intersect (1) or Exclude (4, where c{id} already holds Universe \ Excluded)
                if self.active_clips.len() < MAX_CLIP_DEPTH {
                    self.active_clips.push(id);
                }
            }
            _ => {
                // Replace (0) or fallback
                self.active_clips.clear();
                self.active_clips.push(id);
            }
        }
    }

    fn set_page_transform(&mut self, flags: u16, scale: f32) {
        if !scale.is_finite() || scale <= 0.0 {
            return;
        }
        let (sx, sy) = match flags & 0xFF {
            0..=2 => (1.0, 1.0),                           // World, Display, Pixel
            3 => (self.dpi.0 / 72.0, self.dpi.1 / 72.0),   // Point
            4 => (self.dpi.0, self.dpi.1),                 // Inch
            5 => (self.dpi.0 / 300.0, self.dpi.1 / 300.0), // Document
            6 => (self.dpi.0 / 25.4, self.dpi.1 / 25.4),   // Millimeter
            _ => return,
        };
        let m = [fin(scale * sx), 0.0, 0.0, fin(scale * sy), 0.0, 0.0];
        if m.iter().all(|x| x.is_finite() && x.abs() < LIM) {
            self.page_xf = m;
        }
    }

    fn set_clip_rect(&mut self, flags: u16, d: &[u8]) -> Option<()> {
        let comp = Enc::of(flags);
        let r = rect(d, 0, comp)?;
        let (x, y, w, h) = (fin(r[0]), fin(r[1]), fin(r[2]).max(0.0), fin(r[3]).max(0.0));
        let mode = (flags >> 8) & 0x0F;
        if mode == 4 && (w == 0.0 || h == 0.0) {
            return Some(());
        }
        let id = self.alloc_clip()?;
        let eff = self.eff_xf();
        let _ = write!(self.defs, "<clipPath id=\"c{id}\">");
        if mode == 4 {
            let mut path = String::new();
            self.push_exclude_outer(&mut path);
            let corners = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)];
            for (i, pt) in corners.into_iter().enumerate() {
                let tp = xf_pt(&eff, pt);
                path.push(if i == 0 { 'M' } else { 'L' });
                num(&mut path, tp.0);
                path.push(' ');
                num(&mut path, tp.1);
            }
            path.push('Z');
            let _ = write!(self.defs, "<path d=\"{path}\" clip-rule=\"evenodd\"/>");
        } else {
            self.defs.push_str("<rect x=\"");
            num(&mut self.defs, x);
            self.defs.push_str("\" y=\"");
            num(&mut self.defs, y);
            self.defs.push_str("\" width=\"");
            num(&mut self.defs, w);
            self.defs.push_str("\" height=\"");
            num(&mut self.defs, h);
            self.defs.push('"');
            write_matrix(&mut self.defs, &eff);
            self.defs.push_str("/>");
        }
        self.defs.push_str("</clipPath>");
        self.apply_clip_mode(mode, id);
        Some(())
    }

    fn set_clip_path(&mut self, flags: u16) -> Option<()> {
        let (pts, types) = match self.objs.get((flags & 0xFF) as usize)? {
            Some(Obj::Path { pts, types }) => (pts.clone(), types.clone()),
            _ => return Some(()),
        };
        let mode = (flags >> 8) & 0x0F;
        if mode == 4 && pts.is_empty() {
            return Some(());
        }
        let id = self.alloc_clip()?;
        let eff = self.eff_xf();
        let _ = write!(self.defs, "<clipPath id=\"c{id}\">");
        if mode == 4 {
            let mut path = String::new();
            self.push_exclude_outer(&mut path);
            let tpts: Vec<(f32, f32)> = pts.iter().map(|&p| xf_pt(&eff, p)).collect();
            let dd = Self::path_d(&tpts, &types);
            path.push_str(&dd);
            if !dd.is_empty() && !dd.ends_with('Z') {
                path.push('Z');
            }
            let _ = write!(self.defs, "<path d=\"{path}\" clip-rule=\"evenodd\"/>");
        } else {
            let dd = Self::path_d(&pts, &types);
            let _ = write!(self.defs, "<path d=\"{dd}\" clip-rule=\"evenodd\"");
            write_matrix(&mut self.defs, &eff);
            self.defs.push_str("/>");
        }
        self.defs.push_str("</clipPath>");
        self.apply_clip_mode(mode, id);
        Some(())
    }

    fn record(&mut self, typ: u16, flags: u16, d: &[u8]) -> Option<()> {
        let comp = Enc::of(flags);
        match typ {
            0x4008 => self.object(flags, d),
            0x4025 => {
                let idx = u32at(d, 0)?;
                if self.saves.len() < MAX_SAVE_DEPTH {
                    self.saves.push(SavedState {
                        idx,
                        xf: self.xf,
                        page_xf: self.page_xf,
                        clips: self.active_clips.clone(),
                    });
                }
            }
            0x4026 => {
                let idx = u32at(d, 0)?;
                if let Some(pos) = self.saves.iter().rposition(|s| s.idx == idx) {
                    let saved = self.saves.remove(pos);
                    self.saves.truncate(pos);
                    self.xf = saved.xf;
                    self.page_xf = saved.page_xf;
                    self.active_clips = saved.clips;
                }
            }
            0x402A => self.set_xf(Self::mat(d)?),
            0x402B => self.xf = IDENT,
            0x402C => {
                let m = Self::mat(d)?;
                let r = if flags & 0x2000 != 0 {
                    mul(&self.xf, &m)
                } else {
                    mul(&m, &self.xf)
                };
                self.set_xf(r);
            }
            0x4030 => self.set_page_transform(flags, f32at(d, 0)?),
            0x4031 => self.active_clips.clear(),
            0x4032 => self.set_clip_rect(flags, d)?,
            0x4033 => self.set_clip_path(flags)?,
            0x400A => {
                let c = self.brush_color(flags, u32at(d, 0)?)?;
                let n = u32at(d, 4)?.min(MAX_POINTS);
                let sz = if comp == Enc::Int16 { 8 } else { 16 };
                for i in 0..n as usize {
                    let r = rect(d, 8 + i * sz, comp)?;
                    self.rect_el(r, |s| paint(&mut s.out, "fill", c));
                }
            }
            0x400B => {
                let n = u32at(d, 0)?.min(MAX_POINTS);
                let sz = if comp == Enc::Int16 { 8 } else { 16 };
                for i in 0..n as usize {
                    let r = rect(d, 4 + i * sz, comp)?;
                    self.rect_el(r, |s| s.stroke((flags & 0xFF) as usize));
                }
            }
            0x400E | 0x400F => {
                let fill = typ == 0x400E;
                let (r, c) = if fill {
                    (
                        rect(d, 4, comp)?,
                        Some(self.brush_color(flags, u32at(d, 0)?)?),
                    )
                } else {
                    (rect(d, 0, comp)?, None)
                };
                self.tag("ellipse");
                for (k, v) in [
                    ("cx", r[0] + r[2] / 2.0),
                    ("cy", r[1] + r[3] / 2.0),
                    ("rx", r[2].abs() / 2.0),
                    ("ry", r[3].abs() / 2.0),
                ] {
                    let _ = write!(self.out, " {k}=\"");
                    num(&mut self.out, v);
                    self.out.push('"');
                }
                match c {
                    Some(c) => paint(&mut self.out, "fill", c),
                    None => self.stroke((flags & 0xFF) as usize),
                }
                self.end("/>");
            }
            0x400C | 0x400D => {
                let fill = typ == 0x400C;
                let (c, n, o) = if fill {
                    (
                        Some(self.brush_color(flags, u32at(d, 0)?)?),
                        u32at(d, 4)?,
                        8,
                    )
                } else {
                    (None, u32at(d, 0)?, 4)
                };
                let pts = points(d, o, n, comp)?;
                if pts.is_empty() {
                    return Some(());
                }
                let closed = fill || flags & 0x2000 != 0;
                self.tag(if closed { "polygon" } else { "polyline" });
                self.out.push_str(" points=\"");
                for (i, (x, y)) in pts.iter().enumerate() {
                    if i > 0 {
                        self.out.push(' ');
                    }
                    num(&mut self.out, *x);
                    self.out.push(',');
                    num(&mut self.out, *y);
                }
                self.out.push('"');
                match c {
                    Some(c) => paint(&mut self.out, "fill", c),
                    None => self.stroke((u32at(d, 0).map_or(0, |_| flags & 0xFF)) as usize),
                }
                self.end("/>");
            }
            0x4014 | 0x4015 => {
                let (pts, types) = match self.objs.get((flags & 0xFF) as usize)? {
                    Some(Obj::Path { pts, types }) => (pts.clone(), types.clone()),
                    _ => return Some(()),
                };
                let v = u32at(d, 0)?;
                let dd = Self::path_d(&pts, &types);
                self.tag("path");
                let _ = write!(self.out, " d=\"{dd}\"");
                if typ == 0x4014 {
                    let c = self.brush_color(flags, v)?;
                    self.out.push_str(" fill-rule=\"evenodd\"");
                    paint(&mut self.out, "fill", c);
                } else {
                    self.stroke((v & 0xFF) as usize);
                }
                self.end("/>");
            }
            0x401C => self.string(flags, d)?,
            _ => {}
        }
        Some(())
    }

    fn rect_el(&mut self, r: [f32; 4], style: impl FnOnce(&mut Self)) {
        self.tag("rect");
        for (k, v) in [
            ("x", r[0]),
            ("y", r[1]),
            ("width", r[2].abs()),
            ("height", r[3].abs()),
        ] {
            let _ = write!(self.out, " {k}=\"");
            num(&mut self.out, v);
            self.out.push('"');
        }
        style(self);
        self.end("/>");
    }

    fn string(&mut self, flags: u16, d: &[u8]) -> Option<()> {
        let c = self.brush_color(flags, u32at(d, 0)?)?;
        let len = (u32at(d, 8)? as usize).min(MAX_TEXT);
        let (x, y) = (f32at(d, 12)?, f32at(d, 16)?);
        let size = match self.objs.get((flags & 0xFF) as usize) {
            Some(Some(Obj::Font(s))) => *s,
            _ => 12.0,
        };
        let units = (0..len).map_while(|i| u16at(d, 28 + i * 2));
        let mut text = String::new();
        for ch in char::decode_utf16(units) {
            match ch.unwrap_or('\u{FFFD}') {
                '&' => text.push_str("&amp;"),
                '<' => text.push_str("&lt;"),
                '>' => text.push_str("&gt;"),
                '"' => text.push_str("&quot;"),
                '\'' => text.push_str("&#39;"),
                '\n' | '\t' | ' ' => text.push(' '),
                ch if ch.is_control() || ch == '\u{FFFE}' || ch == '\u{FFFF}' => {}
                ch => text.push(ch),
            }
        }
        self.tag("text");
        self.out.push_str(" x=\"");
        num(&mut self.out, x);
        self.out.push_str("\" y=\"");
        num(&mut self.out, y + size);
        self.out.push_str("\" font-size=\"");
        num(&mut self.out, size);
        self.out.push_str("\" font-family=\"sans-serif\"");
        paint(&mut self.out, "fill", c);
        self.end(">");
        self.out.push_str(&text);
        self.out.push_str("</text>");
        Some(())
    }
}

/// Convert the EMF+ records embedded in an EMF file into an SVG document.
pub fn decode_to_svg(d: &[u8]) -> Result<Vec<u8>, MediaError> {
    if u32at(d, 0) != Some(1) || u32at(d, 40) != Some(0x464D_4520) {
        return Err(MediaError::Invalid);
    }
    let i32at = |o: usize| u32at(d, o).map(|v| v as i32 as f32);
    let (mut vx, mut vy, mut vw, mut vh) = (
        i32at(8).ok_or(MediaError::Invalid)?,
        i32at(12).ok_or(MediaError::Invalid)?,
        0.0,
        0.0,
    );
    let (r, b) = (
        i32at(16).ok_or(MediaError::Invalid)?,
        i32at(20).ok_or(MediaError::Invalid)?,
    );
    vw += r - vx;
    vh += b - vy;
    if vw <= 0.0 || vh <= 0.0 {
        let f = |o| i32at(o).unwrap_or(0.0);
        (vx, vy, vw, vh) = (f(24), f(28), f(32) - f(24), f(36) - f(28));
    }
    if vw <= 0.0 || vh <= 0.0 || vw > LIM || vh > LIM {
        (vx, vy, vw, vh) = (0.0, 0.0, 100.0, 100.0);
    }
    let outer = [
        (vx - vw).min(-100_000.0),
        (vy - vh).min(-100_000.0),
        (vx + 2.0 * vw).max(100_000.0),
        (vy + 2.0 * vh).max(100_000.0),
    ];
    let mut st = St {
        objs: (0..256).map(|_| None).collect(),
        xf: IDENT,
        page_xf: IDENT,
        dpi: (96.0, 96.0),
        bounds: outer,
        saves: Vec::new(),
        defs: String::new(),
        clip_count: 0,
        active_clips: Vec::new(),
        open_clips: Vec::new(),
        out: String::new(),
        seen: false,
        is_dual: false,
    };
    let mut count = 0usize;
    let mut p = 0usize;
    while let (Some(rt), Some(rs)) = (u32at(d, p), u32at(d, p + 4)) {
        let rs = rs as usize;
        if rs < 8 || p + rs > d.len() {
            break;
        }
        if rt == EMR_COMMENT && rs >= 16 && u32at(d, p + 12) == Some(EMFPLUS_ID) {
            let dsz = u32at(d, p + 8).ok_or(MediaError::Invalid)? as usize;
            let end = (p + 12 + dsz).min(p + rs);
            let mut q = p + 16;
            while q + 12 <= end {
                let (Some(ty), Some(fl), Some(sz), Some(ds)) = (
                    u16at(d, q),
                    u16at(d, q + 2),
                    u32at(d, q + 4),
                    u32at(d, q + 8),
                ) else {
                    break;
                };
                let sz = sz as usize;
                if sz < 12 || q + sz > end {
                    break;
                }
                count += 1;
                if count > MAX_RECORDS || st.defs.len() + st.out.len() > MAX_OUT {
                    return Err(MediaError::Limit);
                }
                let dl = (ds as usize).min(sz - 12);
                let body = d.get(q + 12..q + 12 + dl).ok_or(MediaError::Invalid)?;
                let _ = st.record(ty, fl, body);
                if ty == 0x4001 {
                    st.seen = true;
                    // MS-EMFPLUS §2.3.7.2: EmfPlusHeader flags bit 0 = EmfPlusDual.
                    if fl & 0x0001 != 0 {
                        st.is_dual = true;
                    }
                    if let (Some(dx), Some(dy)) = (u32at(body, 8), u32at(body, 12)) {
                        if (1..=4800).contains(&dx) && (1..=4800).contains(&dy) {
                            st.dpi = (dx as f32, dy as f32);
                        }
                    }
                }
                q += sz;
            }
        } else if rt == EMR_EOF {
            break;
        }
        p += rs;
    }
    if !st.seen {
        return Err(MediaError::Invalid);
    }
    st.active_clips.clear();
    st.sync_clips();
    let mut s = String::with_capacity(st.defs.len() + st.out.len() + 200);
    s.push_str("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"");
    for (i, v) in [vx, vy, vw, vh].into_iter().enumerate() {
        if i > 0 {
            s.push(' ');
        }
        num(&mut s, v);
    }
    s.push_str("\" width=\"");
    num(&mut s, vw);
    s.push_str("\" height=\"");
    num(&mut s, vh);
    if st.is_dual {
        s.push_str("\" data-emfplus-dual=\"1");
    }
    s.push_str("\">");
    if !st.defs.is_empty() {
        s.push_str("<defs>");
        s.push_str(&st.defs);
        s.push_str("</defs>");
    }
    s.push_str(&st.out);
    s.push_str("</svg>");
    Ok(s.into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(ty: u16, fl: u16, body: &[u8]) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&ty.to_le_bytes());
        v.extend_from_slice(&fl.to_le_bytes());
        v.extend_from_slice(&((12 + body.len()) as u32).to_le_bytes());
        v.extend_from_slice(&(body.len() as u32).to_le_bytes());
        v.extend_from_slice(body);
        v
    }

    fn emf(plus: &[u8]) -> Vec<u8> {
        let mut h = vec![0u8; 88];
        h[0..4].copy_from_slice(&1u32.to_le_bytes());
        h[4..8].copy_from_slice(&88u32.to_le_bytes());
        h[16..20].copy_from_slice(&99i32.to_le_bytes());
        h[20..24].copy_from_slice(&49i32.to_le_bytes());
        h[40..44].copy_from_slice(&0x464D_4520u32.to_le_bytes());
        let mut c = Vec::new();
        c.extend_from_slice(&70u32.to_le_bytes());
        c.extend_from_slice(&((16 + plus.len()) as u32).to_le_bytes());
        c.extend_from_slice(&((4 + plus.len()) as u32).to_le_bytes());
        c.extend_from_slice(&EMFPLUS_ID.to_le_bytes());
        c.extend_from_slice(plus);
        h.extend(c);
        h
    }

    #[test]
    fn fill_rects_and_ellipse() {
        let mut rb = Vec::new();
        rb.extend_from_slice(&0xFFFF_0000u32.to_le_bytes());
        rb.extend_from_slice(&1u32.to_le_bytes());
        for v in [1i16, 2, 30, 40] {
            rb.extend_from_slice(&v.to_le_bytes());
        }
        let mut s = rec(0x4001, 0, &[0; 16]);
        s.extend(rec(0x400A, 0xC000, &rb));
        let svg = String::from_utf8(decode_to_svg(&emf(&s)).unwrap()).unwrap();
        assert!(svg.starts_with("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 99 49\""));
        assert!(svg.contains("<rect x=\"1\" y=\"2\" width=\"30\" height=\"40\" fill=\"#ff0000\"/>"));
    }

    #[test]
    fn rejects_plain_emf() {
        assert!(decode_to_svg(&emf(&[])).is_err());
    }

    fn fill_rect_f(color: u32, r: [f32; 4]) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(&color.to_le_bytes());
        b.extend_from_slice(&1u32.to_le_bytes());
        for v in r {
            b.extend_from_slice(&v.to_le_bytes());
        }
        rec(0x400A, 0x8000, &b)
    }

    #[test]
    fn save_restore_and_clip_rect_modes() {
        let mut s = rec(0x4001, 0, &[0; 16]);
        // SetClipRect(Replace=0) [0, 0, 50, 50]
        let mut cr1 = Vec::new();
        for v in [0.0f32, 0.0, 50.0, 50.0] {
            cr1.extend_from_slice(&v.to_le_bytes());
        }
        s.extend(rec(0x4032, 0x0000, &cr1));
        // Save(1)
        s.extend(rec(0x4025, 0, &1u32.to_le_bytes()));
        // SetClipRect(Intersect=1) [10, 10, 20, 20]
        let mut cr2 = Vec::new();
        for v in [10.0f32, 10.0, 20.0, 20.0] {
            cr2.extend_from_slice(&v.to_le_bytes());
        }
        s.extend(rec(0x4032, 0x0100, &cr2));
        s.extend(fill_rect_f(0xFFFF_0000, [0.0, 0.0, 40.0, 40.0]));
        // Restore(1) -> back to [c1]
        s.extend(rec(0x4026, 0, &1u32.to_le_bytes()));
        // SetClipRect(Exclude=4) [5, 5, 10, 10]
        let mut cr3 = Vec::new();
        for v in [5.0f32, 5.0, 10.0, 10.0] {
            cr3.extend_from_slice(&v.to_le_bytes());
        }
        s.extend(rec(0x4032, 0x0400, &cr3));
        s.extend(fill_rect_f(0xFF00_FF00, [0.0, 0.0, 40.0, 40.0]));
        // ResetClip
        s.extend(rec(0x4031, 0, &[]));
        s.extend(fill_rect_f(0xFF00_00FF, [0.0, 0.0, 10.0, 10.0]));

        let svg = String::from_utf8(decode_to_svg(&emf(&s)).unwrap()).unwrap();
        assert!(svg.contains("<defs><clipPath id=\"c1\"><rect x=\"0\" y=\"0\" width=\"50\" height=\"50\"/></clipPath>"));
        assert!(svg.contains(
            "<clipPath id=\"c2\"><rect x=\"10\" y=\"10\" width=\"20\" height=\"20\"/></clipPath>"
        ));
        assert!(svg.contains("<clipPath id=\"c3\"><path d=\""));
        assert!(svg.contains("clip-rule=\"evenodd\"/></clipPath></defs>"));
        assert!(svg.contains("<g clip-path=\"url(#c1)\"><g clip-path=\"url(#c2)\"><rect x=\"0\" y=\"0\" width=\"40\" height=\"40\" fill=\"#ff0000\"/></g><g clip-path=\"url(#c3)\"><rect x=\"0\" y=\"0\" width=\"40\" height=\"40\" fill=\"#00ff00\"/></g></g><rect x=\"0\" y=\"0\" width=\"10\" height=\"10\" fill=\"#0000ff\"/>"));
    }

    #[test]
    fn set_clip_path_and_page_transform() {
        let mut hdr = vec![0u8; 16];
        hdr[8..12].copy_from_slice(&96u32.to_le_bytes());
        hdr[12..16].copy_from_slice(&96u32.to_le_bytes());
        let mut s = rec(0x4001, 0, &hdr);

        // Object Path id=2: triangle (0,0)-(10,0)-(0,10)
        let mut path_body = Vec::new();
        path_body.extend_from_slice(&1u32.to_le_bytes()); // version
        path_body.extend_from_slice(&3u32.to_le_bytes()); // count = 3
        path_body.extend_from_slice(&0u16.to_le_bytes()); // flags = float
        path_body.extend_from_slice(&0u16.to_le_bytes()); // pad
        for (x, y) in [(0.0f32, 0.0f32), (10.0, 0.0), (0.0, 10.0)] {
            path_body.extend_from_slice(&x.to_le_bytes());
            path_body.extend_from_slice(&y.to_le_bytes());
        }
        path_body.extend_from_slice(&[0x00, 0x01, 0x81]);
        // Type = 3 (Path) in flags bits 8..14 -> 0x0300 | id 2 = 0x0302
        s.extend(rec(0x4008, 0x0302, &path_body));

        // SetPageTransform: UnitTypePoint (3), pageScale = 1.5 -> 1.5 * 96 / 72 = 2.0
        s.extend(rec(0x4030, 3, &1.5f32.to_le_bytes()));
        // SetClipPath id=2, CombineModeReplace=0
        s.extend(rec(0x4033, 0x0002, &[]));
        s.extend(fill_rect_f(0xFFFF_0000, [1.0, 2.0, 3.0, 4.0]));

        let svg = String::from_utf8(decode_to_svg(&emf(&s)).unwrap()).unwrap();
        assert!(svg.contains("<clipPath id=\"c1\"><path d=\"M0 0L10 0L0 10Z\" clip-rule=\"evenodd\" transform=\"matrix(2 0 0 2 0 0)\"/></clipPath>"));
        assert!(svg.contains("<g clip-path=\"url(#c1)\"><rect x=\"1\" y=\"2\" width=\"3\" height=\"4\" fill=\"#ff0000\" transform=\"matrix(2 0 0 2 0 0)\"/></g>"));
    }

    #[test]
    fn page_transform_units_and_reset_world_transform() {
        let mut s = rec(0x4001, 0, &[0; 16]); // default 96 DPI
                                              // SetPageTransform Inch (4), scale 1.0 -> 96.0
        s.extend(rec(0x4030, 4, &1.0f32.to_le_bytes()));
        // SetWorldTransform translate(1, 2)
        let mut m = Vec::new();
        for v in [1.0f32, 0.0, 0.0, 1.0, 1.0, 2.0] {
            m.extend_from_slice(&v.to_le_bytes());
        }
        s.extend(rec(0x402A, 0, &m));
        s.extend(fill_rect_f(0xFFFF_0000, [0.0, 0.0, 1.0, 1.0]));
        // ResetWorldTransform (0x402B) keeps page transform (96, 0, 0, 96, 0, 0)
        s.extend(rec(0x402B, 0, &[]));
        s.extend(fill_rect_f(0xFF00_FF00, [0.0, 0.0, 1.0, 1.0]));

        let svg = String::from_utf8(decode_to_svg(&emf(&s)).unwrap()).unwrap();
        assert!(svg.contains("transform=\"matrix(96 0 0 96 96 192)\""));
        assert!(svg.contains("transform=\"matrix(96 0 0 96 0 0)\""));
    }
}
