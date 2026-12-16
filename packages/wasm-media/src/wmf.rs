//! Bounded Windows Metafile (WMF) decoder that emits a safe SVG document.

use crate::png;
use core::fmt::Write;

const ALDUS_KEY: u32 = 0x9AC6_CDD7;
const MAX_RECORDS: usize = 200_000;
const MAX_POINTS: usize = 65_536;
const MAX_OUT: usize = 16 * 1024 * 1024;
const MAX_TEXT: usize = 4096;
const MAX_OBJECTS: usize = 4096;
const MAX_DC_STACK: usize = 64;
const MAX_DIB_DIM: u32 = 4096;
const MAX_DIB_PIXELS: u64 = 16 * 1024 * 1024;
const LIM: f32 = 1.0e7;

const ERR_INVALID_ARGS: i32 = -1;
const ERR_INVALID: i32 = -2;
const ERR_LIMIT: i32 = -3;

fn u16at(d: &[u8], o: usize) -> Option<u16> {
    Some(u16::from_le_bytes(
        <[u8; 2]>::try_from(d.get(o..o.checked_add(2)?)?).ok()?,
    ))
}

fn i16at(d: &[u8], o: usize) -> Option<i16> {
    u16at(d, o).map(|v| v as i16)
}

fn u32at(d: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        <[u8; 4]>::try_from(d.get(o..o.checked_add(4)?)?).ok()?,
    ))
}

fn i32at(d: &[u8], o: usize) -> Option<i32> {
    u32at(d, o).map(|v| v as i32)
}

fn fin(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(-LIM, LIM)
    } else {
        0.0
    }
}

fn num(out: &mut String, v: f32) {
    let s = (f64::from(fin(v)) * 1000.0).round() as i64;
    if s < 0 {
        out.push('-');
    }
    let a = s.unsigned_abs();
    let (ip, mut fp) = (a / 1000, a % 1000);
    let _ = write!(out, "{ip}");
    if fp != 0 {
        let mut digits = 3usize;
        while fp % 10 == 0 {
            fp /= 10;
            digits -= 1;
        }
        let _ = write!(out, ".{fp:0digits$}");
    }
}

/// Convert WMF `COLORREF` (`0x00BBGGRR`) to `#rrggbb`.
fn hex_colorref(out: &mut String, c: u32) {
    const H: &[u8; 16] = b"0123456789abcdef";
    let r = (c & 0xFF) as usize;
    let g = ((c >> 8) & 0xFF) as usize;
    let b = ((c >> 16) & 0xFF) as usize;
    out.push('#');
    for byte in [r, g, b] {
        out.push(char::from(H[byte >> 4]));
        out.push(char::from(H[byte & 15]));
    }
}

#[derive(Clone, Copy)]
struct Pen {
    style: u16,
    width: f32,
    color: u32,
}

impl Default for Pen {
    fn default() -> Self {
        Self {
            style: 0,
            width: 1.0,
            color: 0x0000_0000,
        }
    }
}

#[derive(Clone, Copy)]
struct Brush {
    style: u16,
    color: u32,
}

impl Default for Brush {
    fn default() -> Self {
        Self {
            style: 0,
            color: 0x00FF_FFFF,
        }
    }
}

#[derive(Clone)]
struct Font {
    height: f32,
    escapement: i16,
    weight: i16,
    italic: bool,
    underline: bool,
    strikeout: bool,
    symbol_charset: bool,
}

impl Default for Font {
    fn default() -> Self {
        Self {
            height: 12.0,
            escapement: 0,
            weight: 400,
            italic: false,
            underline: false,
            strikeout: false,
            symbol_charset: false,
        }
    }
}

#[derive(Clone)]
enum Obj {
    Pen(Pen),
    Brush(Brush),
    Font(Font),
    Other,
}

#[derive(Clone)]
struct Dc {
    pen: Pen,
    brush: Brush,
    font: Font,
    bk_color: u32,
    text_color: u32,
    bk_mode: u16,
    map_mode: u16,
    poly_fill_mode: u16,
    text_align: u16,
    cur_x: f32,
    cur_y: f32,
    win_org: (f32, f32),
    win_ext: (f32, f32),
    vp_org: (f32, f32),
    vp_ext: (f32, f32),
    has_win_ext: bool,
    has_vp_ext: bool,
}

impl Dc {
    fn axis_scales(&self) -> (f32, f32) {
        if !self.has_win_ext || self.win_ext.0.abs() <= 1e-6 || self.win_ext.1.abs() <= 1e-6 {
            return (1.0, 1.0);
        }
        if !self.has_vp_ext {
            return (1.0, 1.0);
        }
        let sx = self.vp_ext.0 / self.win_ext.0;
        let sy = self.vp_ext.1 / self.win_ext.1;
        // MS-WMF §2.1.1.16: MM_ISOTROPIC (7) preserves equal logical-to-device axis scale.
        if self.map_mode == 7 {
            let u = sx.abs().min(sy.abs());
            (u.copysign(sx), u.copysign(sy))
        } else {
            (sx, sy)
        }
    }

    fn map_x(&self, x: f32) -> f32 {
        if !self.has_win_ext || self.win_ext.0.abs() <= 1e-6 {
            return x;
        }
        let (sx, _) = self.axis_scales();
        fin((x - self.win_org.0) * sx + self.vp_org.0)
    }

    fn map_y(&self, y: f32) -> f32 {
        if !self.has_win_ext || self.win_ext.1.abs() <= 1e-6 {
            return y;
        }
        let (_, sy) = self.axis_scales();
        fin((y - self.win_org.1) * sy + self.vp_org.1)
    }

    fn map_pt(&self, x: f32, y: f32) -> (f32, f32) {
        (self.map_x(x), self.map_y(y))
    }

    fn scale_x(&self) -> f32 {
        if self.has_win_ext && self.has_vp_ext && self.win_ext.0.abs() > 1e-6 {
            fin(self.axis_scales().0.abs())
        } else {
            1.0
        }
    }

    fn scale_y(&self) -> f32 {
        if self.has_win_ext && self.has_vp_ext && self.win_ext.1.abs() > 1e-6 {
            fin(self.axis_scales().1.abs())
        } else {
            1.0
        }
    }

    fn y_flipped(&self) -> bool {
        if self.has_win_ext && self.has_vp_ext {
            (self.win_ext.1 < 0.0) ^ (self.vp_ext.1 < 0.0)
        } else {
            false
        }
    }
}

struct BBox {
    valid: bool,
    min_x: f32,
    min_y: f32,
    max_x: f32,
    max_y: f32,
}

impl BBox {
    fn new() -> Self {
        Self {
            valid: false,
            min_x: 0.0,
            min_y: 0.0,
            max_x: 0.0,
            max_y: 0.0,
        }
    }

    fn add(&mut self, x: f32, y: f32) {
        let x = fin(x);
        let y = fin(y);
        if !self.valid {
            self.valid = true;
            self.min_x = x;
            self.max_x = x;
            self.min_y = y;
            self.max_y = y;
        } else {
            self.min_x = self.min_x.min(x);
            self.max_x = self.max_x.max(x);
            self.min_y = self.min_y.min(y);
            self.max_y = self.max_y.max(y);
        }
    }
}

struct State {
    dc: Dc,
    stack: Vec<Dc>,
    objs: Vec<Option<Obj>>,
    out: String,
    bbox: BBox,
    explicit_vp_box: Option<[f32; 4]>,
    explicit_win_box: Option<[f32; 4]>,
}

impl State {
    fn alloc_obj(&mut self, obj: Obj) {
        for slot in &mut self.objs {
            if slot.is_none() {
                *slot = Some(obj);
                return;
            }
        }
        if self.objs.len() < MAX_OBJECTS {
            self.objs.push(Some(obj));
        }
    }

    fn write_fill(&mut self) {
        if self.dc.brush.style == 1 {
            self.out.push_str(" fill=\"none\"");
        } else {
            self.out.push_str(" fill=\"");
            hex_colorref(&mut self.out, self.dc.brush.color);
            self.out.push('"');
        }
    }

    fn write_stroke(&mut self) {
        if self.dc.pen.style == 5 {
            self.out.push_str(" stroke=\"none\"");
            return;
        }
        self.out.push_str(" stroke=\"");
        hex_colorref(&mut self.out, self.dc.pen.color);
        self.out.push('"');
        let scale = (self.dc.scale_x() + self.dc.scale_y()) * 0.5;
        let w = (self.dc.pen.width * scale).max(1.0);
        self.out.push_str(" stroke-width=\"");
        num(&mut self.out, w);
        self.out.push('"');
        match self.dc.pen.style {
            1 => self.out.push_str(" stroke-dasharray=\"6,3\""),
            2 => self.out.push_str(" stroke-dasharray=\"2,2\""),
            3 => self.out.push_str(" stroke-dasharray=\"6,2,2,2\""),
            4 => self.out.push_str(" stroke-dasharray=\"6,2,2,2,2,2\""),
            _ => {}
        }
    }

    fn write_fill_rule(&mut self) {
        if self.dc.poly_fill_mode == 2 {
            self.out.push_str(" fill-rule=\"nonzero\"");
        } else {
            self.out.push_str(" fill-rule=\"evenodd\"");
        }
    }

    fn emit_rect(&mut self, l: f32, t: f32, r: f32, b: f32, rx: Option<(f32, f32)>, fill: bool) {
        let (x0, y0) = self.dc.map_pt(l, t);
        let (x1, y1) = self.dc.map_pt(r, b);
        self.bbox.add(x0, y0);
        self.bbox.add(x1, y1);
        let x = x0.min(x1);
        let y = y0.min(y1);
        let w = (x1 - x0).abs();
        let h = (y1 - y0).abs();
        self.out.push_str("<rect x=\"");
        num(&mut self.out, x);
        self.out.push_str("\" y=\"");
        num(&mut self.out, y);
        self.out.push_str("\" width=\"");
        num(&mut self.out, w);
        self.out.push_str("\" height=\"");
        num(&mut self.out, h);
        self.out.push('"');
        if let Some((ew, eh)) = rx {
            let rxx = (ew.abs() * 0.5 * self.dc.scale_x()).min(w * 0.5);
            let ryy = (eh.abs() * 0.5 * self.dc.scale_y()).min(h * 0.5);
            if rxx > 0.0 || ryy > 0.0 {
                self.out.push_str(" rx=\"");
                num(&mut self.out, rxx);
                self.out.push_str("\" ry=\"");
                num(&mut self.out, ryy);
                self.out.push('"');
            }
        }
        if fill {
            self.write_fill();
        } else {
            self.out.push_str(" fill=\"none\"");
        }
        self.write_stroke();
        self.out.push_str("/>");
    }

    fn emit_ellipse(&mut self, l: f32, t: f32, r: f32, b: f32) {
        let (x0, y0) = self.dc.map_pt(l, t);
        let (x1, y1) = self.dc.map_pt(r, b);
        self.bbox.add(x0, y0);
        self.bbox.add(x1, y1);
        let cx = (x0 + x1) * 0.5;
        let cy = (y0 + y1) * 0.5;
        let rx = (x1 - x0).abs() * 0.5;
        let ry = (y1 - y0).abs() * 0.5;
        self.out.push_str("<ellipse cx=\"");
        num(&mut self.out, cx);
        self.out.push_str("\" cy=\"");
        num(&mut self.out, cy);
        self.out.push_str("\" rx=\"");
        num(&mut self.out, rx);
        self.out.push_str("\" ry=\"");
        num(&mut self.out, ry);
        self.out.push('"');
        self.write_fill();
        self.write_stroke();
        self.out.push_str("/>");
    }

    fn emit_arc_kind(&mut self, kind: ArcKind, params: &[u8]) -> Option<()> {
        let yr2 = f32::from(i16at(params, 0)?);
        let xr2 = f32::from(i16at(params, 2)?);
        let yr1 = f32::from(i16at(params, 4)?);
        let xr1 = f32::from(i16at(params, 6)?);
        let b = f32::from(i16at(params, 8)?);
        let r = f32::from(i16at(params, 10)?);
        let t = f32::from(i16at(params, 12)?);
        let l = f32::from(i16at(params, 14)?);

        let (x0, y0) = self.dc.map_pt(l, t);
        let (x1, y1) = self.dc.map_pt(r, b);
        self.bbox.add(x0, y0);
        self.bbox.add(x1, y1);

        let cx = (x0 + x1) * 0.5;
        let cy = (y0 + y1) * 0.5;
        let rx = (x1 - x0).abs() * 0.5;
        let ry = (y1 - y0).abs() * 0.5;
        if rx < 1e-6 || ry < 1e-6 {
            return Some(());
        }

        let (px1, py1) = self.dc.map_pt(xr1, yr1);
        let (px2, py2) = self.dc.map_pt(xr2, yr2);
        let a1 = ((py1 - cy) / ry).atan2((px1 - cx) / rx);
        let a2 = ((py2 - cy) / ry).atan2((px2 - cx) / rx);
        let sx = cx + rx * a1.cos();
        let sy = cy + ry * a1.sin();
        let ex = cx + rx * a2.cos();
        let ey = cy + ry * a2.sin();

        let tau = core::f32::consts::TAU;
        let ccw = !self.dc.y_flipped();
        let sweep = if ccw { 0 } else { 1 };
        let diff = if ccw {
            (a1 - a2).rem_euclid(tau)
        } else {
            (a2 - a1).rem_euclid(tau)
        };

        // Full ellipse if start and end radials coincide.
        if (sx - ex).abs() < 1e-3 && (sy - ey).abs() < 1e-3 {
            self.emit_ellipse(l, t, r, b);
            return Some(());
        }

        let large = u8::from(diff > core::f32::consts::PI);
        self.out.push_str("<path d=\"");
        match kind {
            ArcKind::Arc => {
                self.out.push('M');
                num(&mut self.out, sx);
                self.out.push(' ');
                num(&mut self.out, sy);
            }
            ArcKind::Pie => {
                self.out.push('M');
                num(&mut self.out, cx);
                self.out.push(' ');
                num(&mut self.out, cy);
                self.out.push_str(" L");
                num(&mut self.out, sx);
                self.out.push(' ');
                num(&mut self.out, sy);
            }
            ArcKind::Chord => {
                self.out.push('M');
                num(&mut self.out, sx);
                self.out.push(' ');
                num(&mut self.out, sy);
            }
        }
        self.out.push_str(" A");
        num(&mut self.out, rx);
        self.out.push(' ');
        num(&mut self.out, ry);
        let _ = write!(self.out, " 0 {large} {sweep} ");
        num(&mut self.out, ex);
        self.out.push(' ');
        num(&mut self.out, ey);
        if kind != ArcKind::Arc {
            self.out.push('Z');
        }
        self.out.push('"');
        if kind == ArcKind::Arc {
            self.out.push_str(" fill=\"none\"");
        } else {
            self.write_fill();
        }
        self.write_stroke();
        self.out.push_str("/>");
        Some(())
    }

    fn emit_text(&mut self, x: f32, y: f32, raw_bytes: &[u8], clip_opaque_rect: Option<[f32; 4]>) {
        let (tx, ty) = if self.dc.text_align & 0x01 != 0 {
            self.dc.map_pt(self.dc.cur_x, self.dc.cur_y)
        } else {
            self.dc.map_pt(x, y)
        };
        let size = (self.dc.font.height * self.dc.scale_y()).clamp(1.0, 4096.0);

        if let Some([l, t, r, b]) = clip_opaque_rect {
            let (rx0, ry0) = self.dc.map_pt(l, t);
            let (rx1, ry1) = self.dc.map_pt(r, b);
            self.bbox.add(rx0, ry0);
            self.bbox.add(rx1, ry1);
            self.out.push_str("<rect x=\"");
            num(&mut self.out, rx0.min(rx1));
            self.out.push_str("\" y=\"");
            num(&mut self.out, ry0.min(ry1));
            self.out.push_str("\" width=\"");
            num(&mut self.out, (rx1 - rx0).abs());
            self.out.push_str("\" height=\"");
            num(&mut self.out, (ry1 - ry0).abs());
            self.out.push_str("\" fill=\"");
            hex_colorref(&mut self.out, self.dc.bk_color);
            self.out.push_str("\"/>");
        }

        let mut text = String::new();
        for &b in raw_bytes.iter().take(MAX_TEXT) {
            let ch = if self.dc.font.symbol_charset {
                decode_symbol_byte(b)
            } else {
                decode_cp1252_byte(b)
            };
            push_xml_escaped(&mut text, ch);
        }
        if text.is_empty() {
            return;
        }

        let baseline_y = match self.dc.text_align & 0x18 {
            0x18 => ty,               // TA_BASELINE
            0x08 => ty - size * 0.15, // TA_BOTTOM
            _ => ty + size * 0.85,    // TA_TOP
        };
        self.bbox.add(tx, baseline_y);
        self.bbox.add(tx, baseline_y - size);

        self.out.push_str("<text x=\"");
        num(&mut self.out, tx);
        self.out.push_str("\" y=\"");
        num(&mut self.out, baseline_y);
        self.out.push_str("\" font-size=\"");
        num(&mut self.out, size);
        self.out.push_str("\" font-family=\"sans-serif\"");
        match self.dc.text_align & 0x06 {
            0x02 => self.out.push_str(" text-anchor=\"end\""),
            0x06 => self.out.push_str(" text-anchor=\"middle\""),
            _ => {}
        }
        if self.dc.font.weight >= 700 {
            self.out.push_str(" font-weight=\"bold\"");
        }
        if self.dc.font.italic {
            self.out.push_str(" font-style=\"italic\"");
        }
        if self.dc.font.underline && self.dc.font.strikeout {
            self.out
                .push_str(" text-decoration=\"underline line-through\"");
        } else if self.dc.font.underline {
            self.out.push_str(" text-decoration=\"underline\"");
        } else if self.dc.font.strikeout {
            self.out.push_str(" text-decoration=\"line-through\"");
        }
        if self.dc.font.escapement != 0 {
            let deg = -f32::from(self.dc.font.escapement) / 10.0;
            self.out.push_str(" transform=\"rotate(");
            num(&mut self.out, deg);
            self.out.push(' ');
            num(&mut self.out, tx);
            self.out.push(' ');
            num(&mut self.out, baseline_y);
            self.out.push_str(")\"");
        }
        self.out.push_str(" fill=\"");
        hex_colorref(&mut self.out, self.dc.text_color);
        self.out.push_str("\">");
        self.out.push_str(&text);
        self.out.push_str("</text>");
    }

    fn emit_dib(&mut self, dx: f32, dy: f32, dw: f32, dh: f32, dib: &[u8]) {
        let Some(png_bytes) = dib_to_png(dib) else {
            return;
        };
        let (x0, y0) = self.dc.map_pt(dx, dy);
        let (x1, y1) = self.dc.map_pt(dx + dw, dy + dh);
        self.bbox.add(x0, y0);
        self.bbox.add(x1, y1);
        self.out.push_str("<image x=\"");
        num(&mut self.out, x0.min(x1));
        self.out.push_str("\" y=\"");
        num(&mut self.out, y0.min(y1));
        self.out.push_str("\" width=\"");
        num(&mut self.out, (x1 - x0).abs());
        self.out.push_str("\" height=\"");
        num(&mut self.out, (y1 - y0).abs());
        self.out
            .push_str("\" preserveAspectRatio=\"none\" href=\"data:image/png;base64,");
        base64_push(&mut self.out, &png_bytes);
        self.out.push_str("\"/>");
    }

    fn record(&mut self, func: u16, p: &[u8]) -> Option<()> {
        match func {
            0x0201 => self.dc.bk_color = u32at(p, 0)?,
            0x0102 => self.dc.bk_mode = u16at(p, 0)?,
            0x0103 => {
                // META_SETMAPMODE (MS-WMF §2.3.5.17): MM_ISOTROPIC (7) enforces uniform axis scaling.
                self.dc.map_mode = u16at(p, 0)?;
            }
            0x0104 | 0x0107 => {} // SETROP2, SETSTRETCHBLTMODE
            0x0106 => self.dc.poly_fill_mode = u16at(p, 0)?,
            0x0209 => self.dc.text_color = u32at(p, 0)?,
            0x012E => self.dc.text_align = u16at(p, 0)?,
            0x020B => {
                let y = f32::from(i16at(p, 0)?);
                let x = f32::from(i16at(p, 2)?);
                self.dc.win_org = (x, y);
                self.update_explicit_win_box();
            }
            0x020C => {
                let cy = f32::from(i16at(p, 0)?);
                let cx = f32::from(i16at(p, 2)?);
                self.dc.win_ext = (cx, cy);
                self.dc.has_win_ext = cx.abs() > 1e-6 && cy.abs() > 1e-6;
                self.update_explicit_win_box();
            }
            0x020D => {
                let y = f32::from(i16at(p, 0)?);
                let x = f32::from(i16at(p, 2)?);
                self.dc.vp_org = (x, y);
                self.update_explicit_vp_box();
            }
            0x020E => {
                let cy = f32::from(i16at(p, 0)?);
                let cx = f32::from(i16at(p, 2)?);
                self.dc.vp_ext = (cx, cy);
                self.dc.has_vp_ext = cx.abs() > 1e-6 && cy.abs() > 1e-6;
                self.update_explicit_vp_box();
            }
            0x020F => {
                let dy = f32::from(i16at(p, 0)?);
                let dx = f32::from(i16at(p, 2)?);
                self.dc.win_org.0 += dx;
                self.dc.win_org.1 += dy;
                self.update_explicit_win_box();
            }
            0x0410 => {
                let yd = f32::from(i16at(p, 0)?);
                let yn = f32::from(i16at(p, 2)?);
                let xd = f32::from(i16at(p, 4)?);
                let xn = f32::from(i16at(p, 6)?);
                if xd.abs() > 1e-6 && yd.abs() > 1e-6 {
                    self.dc.win_ext.0 *= xn / xd;
                    self.dc.win_ext.1 *= yn / yd;
                    self.dc.has_win_ext =
                        self.dc.win_ext.0.abs() > 1e-6 && self.dc.win_ext.1.abs() > 1e-6;
                    self.update_explicit_win_box();
                }
            }
            0x0211 => {
                let dy = f32::from(i16at(p, 0)?);
                let dx = f32::from(i16at(p, 2)?);
                self.dc.vp_org.0 += dx;
                self.dc.vp_org.1 += dy;
                self.update_explicit_vp_box();
            }
            0x0412 => {
                let yd = f32::from(i16at(p, 0)?);
                let yn = f32::from(i16at(p, 2)?);
                let xd = f32::from(i16at(p, 4)?);
                let xn = f32::from(i16at(p, 6)?);
                if xd.abs() > 1e-6 && yd.abs() > 1e-6 {
                    self.dc.vp_ext.0 *= xn / xd;
                    self.dc.vp_ext.1 *= yn / yd;
                    self.dc.has_vp_ext =
                        self.dc.vp_ext.0.abs() > 1e-6 && self.dc.vp_ext.1.abs() > 1e-6;
                    self.update_explicit_vp_box();
                }
            }
            0x001E => {
                if self.stack.len() < MAX_DC_STACK {
                    self.stack.push(self.dc.clone());
                }
            }
            0x0127 => {
                let n = i16at(p, 0)?;
                if n < 0 {
                    let drop_n = (n.unsigned_abs() as usize).min(self.stack.len());
                    if drop_n > 0 {
                        let target = self.stack.len() - drop_n;
                        self.dc = self.stack[target].clone();
                        self.stack.truncate(target);
                    }
                } else if n > 0 {
                    let target = (n as usize).saturating_sub(1);
                    if target < self.stack.len() {
                        self.dc = self.stack[target].clone();
                        self.stack.truncate(target);
                    }
                }
            }
            0x02FA => {
                let style = u16at(p, 0)?;
                let width_x = i16at(p, 2)?;
                let color = u32at(p, 6)?;
                self.alloc_obj(Obj::Pen(Pen {
                    style,
                    width: f32::from(width_x.unsigned_abs().max(1)),
                    color,
                }));
            }
            0x02FC => {
                let style = u16at(p, 0)?;
                let color = u32at(p, 2)?;
                self.alloc_obj(Obj::Brush(Brush { style, color }));
            }
            0x02FB => {
                let height_raw = i16at(p, 0)?;
                let escapement = i16at(p, 4)?;
                let weight = i16at(p, 8)?;
                let italic = *p.get(10)? != 0;
                let underline = *p.get(11)? != 0;
                let strikeout = *p.get(12)? != 0;
                let charset = *p.get(13)?;
                let face_slice = p.get(18..p.len().min(50)).unwrap_or(&[]);
                let end = face_slice
                    .iter()
                    .position(|&b| b == 0)
                    .unwrap_or(face_slice.len());
                let is_symbol = charset == 2 || face_slice[..end].eq_ignore_ascii_case(b"Symbol");
                let h = if height_raw == 0 {
                    12.0
                } else {
                    f32::from(height_raw.unsigned_abs())
                };
                self.alloc_obj(Obj::Font(Font {
                    height: h,
                    escapement,
                    weight,
                    italic,
                    underline,
                    strikeout,
                    symbol_charset: is_symbol,
                }));
            }
            0x00F7 | 0x01F9 | 0x0142 | 0x06FF => {
                self.alloc_obj(Obj::Other);
            }
            0x012D => {
                let idx = usize::from(u16at(p, 0)?);
                if let Some(Some(obj)) = self.objs.get(idx) {
                    match obj {
                        Obj::Pen(pen) => self.dc.pen = *pen,
                        Obj::Brush(brush) => self.dc.brush = *brush,
                        Obj::Font(font) => self.dc.font = font.clone(),
                        Obj::Other => {}
                    }
                }
            }
            0x01F0 => {
                let idx = usize::from(u16at(p, 0)?);
                if let Some(slot) = self.objs.get_mut(idx) {
                    *slot = None;
                }
            }
            0x0214 => {
                let y = f32::from(i16at(p, 0)?);
                let x = f32::from(i16at(p, 2)?);
                self.dc.cur_x = x;
                self.dc.cur_y = y;
            }
            0x0213 => {
                let y = f32::from(i16at(p, 0)?);
                let x = f32::from(i16at(p, 2)?);
                let (x0, y0) = self.dc.map_pt(self.dc.cur_x, self.dc.cur_y);
                let (x1, y1) = self.dc.map_pt(x, y);
                self.dc.cur_x = x;
                self.dc.cur_y = y;
                if self.dc.pen.style != 5 {
                    self.bbox.add(x0, y0);
                    self.bbox.add(x1, y1);
                    self.out.push_str("<line x1=\"");
                    num(&mut self.out, x0);
                    self.out.push_str("\" y1=\"");
                    num(&mut self.out, y0);
                    self.out.push_str("\" x2=\"");
                    num(&mut self.out, x1);
                    self.out.push_str("\" y2=\"");
                    num(&mut self.out, y1);
                    self.out.push('"');
                    self.write_stroke();
                    self.out.push_str("/>");
                }
            }
            0x0325 | 0x0324 => {
                let poly = func == 0x0324;
                let count = usize::from(u16at(p, 0)?).min(MAX_POINTS);
                if count == 0 {
                    return Some(());
                }
                self.out
                    .push_str(if poly { "<polygon" } else { "<polyline" });
                self.out.push_str(" points=\"");
                for i in 0..count {
                    let off = 2 + i * 4;
                    let x = f32::from(i16at(p, off)?);
                    let y = f32::from(i16at(p, off + 2)?);
                    let (mx, my) = self.dc.map_pt(x, y);
                    self.bbox.add(mx, my);
                    if i > 0 {
                        self.out.push(' ');
                    }
                    num(&mut self.out, mx);
                    self.out.push(',');
                    num(&mut self.out, my);
                }
                self.out.push('"');
                if poly {
                    self.write_fill();
                    self.write_fill_rule();
                } else {
                    self.out.push_str(" fill=\"none\"");
                }
                self.write_stroke();
                self.out.push_str("/>");
            }
            0x0538 => {
                let num_polys = usize::from(u16at(p, 0)?).min(MAX_POINTS);
                if num_polys == 0 {
                    return Some(());
                }
                let mut counts = Vec::with_capacity(num_polys);
                let mut total_pts = 0usize;
                for i in 0..num_polys {
                    let c = usize::from(u16at(p, 2 + i * 2)?);
                    total_pts = total_pts.saturating_add(c);
                    if total_pts > MAX_POINTS {
                        return None;
                    }
                    counts.push(c);
                }
                let mut off = 2 + num_polys * 2;
                let mut d = String::new();
                for c in counts {
                    if c == 0 {
                        continue;
                    }
                    for i in 0..c {
                        let x = f32::from(i16at(p, off)?);
                        let y = f32::from(i16at(p, off + 2)?);
                        off += 4;
                        let (mx, my) = self.dc.map_pt(x, y);
                        self.bbox.add(mx, my);
                        d.push(if i == 0 { 'M' } else { 'L' });
                        num(&mut d, mx);
                        d.push(' ');
                        num(&mut d, my);
                    }
                    d.push('Z');
                }
                if !d.is_empty() {
                    self.out.push_str("<path d=\"");
                    self.out.push_str(&d);
                    self.out.push('"');
                    self.write_fill();
                    self.write_fill_rule();
                    self.write_stroke();
                    self.out.push_str("/>");
                }
            }
            0x041B => {
                let b = f32::from(i16at(p, 0)?);
                let r = f32::from(i16at(p, 2)?);
                let t = f32::from(i16at(p, 4)?);
                let l = f32::from(i16at(p, 6)?);
                self.emit_rect(l, t, r, b, None, true);
            }
            0x061C => {
                let eh = f32::from(i16at(p, 0)?);
                let ew = f32::from(i16at(p, 2)?);
                let b = f32::from(i16at(p, 4)?);
                let r = f32::from(i16at(p, 6)?);
                let t = f32::from(i16at(p, 8)?);
                let l = f32::from(i16at(p, 10)?);
                self.emit_rect(l, t, r, b, Some((ew, eh)), true);
            }
            0x0418 => {
                let b = f32::from(i16at(p, 0)?);
                let r = f32::from(i16at(p, 2)?);
                let t = f32::from(i16at(p, 4)?);
                let l = f32::from(i16at(p, 6)?);
                self.emit_ellipse(l, t, r, b);
            }
            0x0817 => self.emit_arc_kind(ArcKind::Arc, p)?,
            0x081A => self.emit_arc_kind(ArcKind::Pie, p)?,
            0x0830 => self.emit_arc_kind(ArcKind::Chord, p)?,
            0x061D => {
                let rop = u32at(p, 0)?;
                let h = f32::from(i16at(p, 4)?);
                let w = f32::from(i16at(p, 6)?);
                let y = f32::from(i16at(p, 8)?);
                let x = f32::from(i16at(p, 10)?);
                let (x0, y0) = self.dc.map_pt(x, y);
                let (x1, y1) = self.dc.map_pt(x + w, y + h);
                self.bbox.add(x0, y0);
                self.bbox.add(x1, y1);
                let color = match rop {
                    0x00FF_0062 => Some(0x00FF_FFFF),
                    0x0000_0042 => Some(0x0000_0000),
                    0x00F0_0021 if self.dc.brush.style != 1 => Some(self.dc.brush.color),
                    _ => None,
                };
                if let Some(c) = color {
                    self.out.push_str("<rect x=\"");
                    num(&mut self.out, x0.min(x1));
                    self.out.push_str("\" y=\"");
                    num(&mut self.out, y0.min(y1));
                    self.out.push_str("\" width=\"");
                    num(&mut self.out, (x1 - x0).abs());
                    self.out.push_str("\" height=\"");
                    num(&mut self.out, (y1 - y0).abs());
                    self.out.push_str("\" fill=\"");
                    hex_colorref(&mut self.out, c);
                    self.out.push_str("\"/>");
                }
            }
            0x0521 => {
                let len = i16at(p, 0)?;
                if len <= 0 {
                    return Some(());
                }
                let ulen = usize::from(len as u16).min(MAX_TEXT);
                let padded = (usize::from(len as u16) + 1) & !1;
                let y = f32::from(i16at(p, 2 + padded)?);
                let x = f32::from(i16at(p, 4 + padded)?);
                let bytes = p.get(2..2 + ulen)?;
                self.emit_text(x, y, bytes, None);
            }
            0x0A32 => {
                let y = f32::from(i16at(p, 0)?);
                let x = f32::from(i16at(p, 2)?);
                let len = i16at(p, 4)?;
                let opts = u16at(p, 6)?;
                if len < 0 {
                    return Some(());
                }
                let has_rect = opts & 0x0006 != 0;
                let rect = if has_rect && p.len() >= 16 {
                    let l = f32::from(i16at(p, 8)?);
                    let t = f32::from(i16at(p, 10)?);
                    let r = f32::from(i16at(p, 12)?);
                    let b = f32::from(i16at(p, 14)?);
                    if opts & 0x0002 != 0 {
                        Some([l, t, r, b])
                    } else {
                        None
                    }
                } else {
                    None
                };
                let str_off = if has_rect { 16 } else { 8 };
                let ulen = usize::from(len as u16).min(MAX_TEXT);
                if ulen > 0 && str_off + ulen <= p.len() {
                    self.emit_text(x, y, &p[str_off..str_off + ulen], rect);
                } else if !has_rect && len > 0 && 16 + ulen <= p.len() {
                    self.emit_text(x, y, &p[16..16 + ulen], None);
                }
            }
            0x0F43 => {
                // META_STRETCHDIB
                let dh = f32::from(i16at(p, 14)?);
                let dw = f32::from(i16at(p, 16)?);
                let dy = f32::from(i16at(p, 18)?);
                let dx = f32::from(i16at(p, 20)?);
                if p.len() > 22 {
                    self.emit_dib(dx, dy, dw, dh, &p[22..]);
                }
            }
            0x0B41 => {
                // META_DIBSTRETCHBLT
                let dh = f32::from(i16at(p, 12)?);
                let dw = f32::from(i16at(p, 14)?);
                let dy = f32::from(i16at(p, 16)?);
                let dx = f32::from(i16at(p, 18)?);
                if p.len() > 20 {
                    self.emit_dib(dx, dy, dw, dh, &p[20..]);
                }
            }
            0x0940 => {
                // META_DIBBITBLT
                let dh = f32::from(i16at(p, 8)?);
                let dw = f32::from(i16at(p, 10)?);
                let dy = f32::from(i16at(p, 12)?);
                let dx = f32::from(i16at(p, 14)?);
                if p.len() > 16 {
                    self.emit_dib(dx, dy, dw, dh, &p[16..]);
                }
            }
            0x0D33 => {
                // META_SETDIBTODEV
                let h = f32::from(u16at(p, 8)?);
                let w = f32::from(u16at(p, 10)?);
                let dy = f32::from(i16at(p, 12)?);
                let dx = f32::from(i16at(p, 14)?);
                if p.len() > 18 {
                    self.emit_dib(dx, dy, w, h, &p[18..]);
                }
            }
            _ => {}
        }
        Some(())
    }

    fn update_explicit_vp_box(&mut self) {
        if self.dc.has_vp_ext {
            let x0 = self.dc.vp_org.0;
            let y0 = self.dc.vp_org.1;
            let x1 = x0 + self.dc.vp_ext.0;
            let y1 = y0 + self.dc.vp_ext.1;
            self.explicit_vp_box = Some([x0.min(x1), y0.min(y1), (x1 - x0).abs(), (y1 - y0).abs()]);
        }
    }

    fn update_explicit_win_box(&mut self) {
        if self.dc.has_win_ext {
            let x0 = self.dc.win_org.0;
            let y0 = self.dc.win_org.1;
            let x1 = x0 + self.dc.win_ext.0;
            let y1 = y0 + self.dc.win_ext.1;
            self.explicit_win_box =
                Some([x0.min(x1), y0.min(y1), (x1 - x0).abs(), (y1 - y0).abs()]);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ArcKind {
    Arc,
    Pie,
    Chord,
}

fn push_xml_escaped(out: &mut String, ch: char) {
    match ch {
        '&' => out.push_str("&amp;"),
        '<' => out.push_str("&lt;"),
        '>' => out.push_str("&gt;"),
        '"' => out.push_str("&quot;"),
        '\'' => out.push_str("&#39;"),
        '\n' | '\t' | ' ' => out.push(' '),
        c if c.is_control() || c == '\u{FFFE}' || c == '\u{FFFF}' => {}
        c => out.push(c),
    }
}

fn decode_cp1252_byte(b: u8) -> char {
    match b {
        0x80 => '\u{20AC}',
        0x82 => '\u{201A}',
        0x83 => '\u{0192}',
        0x84 => '\u{201E}',
        0x85 => '\u{2026}',
        0x86 => '\u{2020}',
        0x87 => '\u{2021}',
        0x88 => '\u{02C6}',
        0x89 => '\u{2030}',
        0x8A => '\u{0160}',
        0x8B => '\u{2039}',
        0x8C => '\u{0152}',
        0x8E => '\u{017D}',
        0x91 => '\u{2018}',
        0x92 => '\u{2019}',
        0x93 => '\u{201C}',
        0x94 => '\u{201D}',
        0x95 => '\u{2022}',
        0x96 => '\u{2013}',
        0x97 => '\u{2014}',
        0x98 => '\u{02DC}',
        0x99 => '\u{2122}',
        0x9A => '\u{0161}',
        0x9B => '\u{203A}',
        0x9C => '\u{0153}',
        0x9E => '\u{017E}',
        0x9F => '\u{0178}',
        other => char::from(other),
    }
}

/// Adobe / Windows Symbol font encoding table for common Greek and math characters.
fn decode_symbol_byte(b: u8) -> char {
    match b {
        0x22 => '\u{2200}', // ∀
        0x24 => '\u{2203}', // ∃
        0x27 => '\u{220B}', // ∋
        0x2A => '\u{2217}', // ∗
        0x2D => '\u{2212}', // −
        0x40 => '\u{2245}', // ≅
        0x41 => '\u{0391}',
        0x42 => '\u{0392}',
        0x43 => '\u{03A7}',
        0x44 => '\u{0394}',
        0x45 => '\u{0395}',
        0x46 => '\u{03A6}',
        0x47 => '\u{0393}',
        0x48 => '\u{0397}',
        0x49 => '\u{0399}',
        0x4A => '\u{03D1}',
        0x4B => '\u{039A}',
        0x4C => '\u{039B}',
        0x4D => '\u{039C}',
        0x4E => '\u{039D}',
        0x4F => '\u{039F}',
        0x50 => '\u{03A0}',
        0x51 => '\u{0398}',
        0x52 => '\u{03A1}',
        0x53 => '\u{03A3}',
        0x54 => '\u{03A4}',
        0x55 => '\u{03A5}',
        0x56 => '\u{03C2}',
        0x57 => '\u{03A9}',
        0x58 => '\u{039E}',
        0x59 => '\u{03A8}',
        0x5A => '\u{0396}',
        0x5C => '\u{2234}', // ∴
        0x5E => '\u{22A5}', // ⊥
        0x60 => '\u{F8E5}',
        0x61 => '\u{03B1}',
        0x62 => '\u{03B2}',
        0x63 => '\u{03C7}',
        0x64 => '\u{03B4}',
        0x65 => '\u{03B5}',
        0x66 => '\u{03C6}',
        0x67 => '\u{03B3}',
        0x68 => '\u{03B7}',
        0x69 => '\u{03B9}',
        0x6A => '\u{03D5}',
        0x6B => '\u{03BA}',
        0x6C => '\u{03BB}',
        0x6D => '\u{03BC}',
        0x6E => '\u{03BD}',
        0x6F => '\u{03BF}',
        0x70 => '\u{03C0}',
        0x71 => '\u{03B8}',
        0x72 => '\u{03C1}',
        0x73 => '\u{03C3}',
        0x74 => '\u{03C4}',
        0x75 => '\u{03C5}',
        0x76 => '\u{03D6}',
        0x77 => '\u{03C9}',
        0x78 => '\u{03BE}',
        0x79 => '\u{03C8}',
        0x7A => '\u{03B6}',
        0x7E => '\u{223C}', // ∼
        0xA0 => '\u{20AC}',
        0xA1 => '\u{03D2}',
        0xA2 => '\u{2032}', // ′
        0xA3 => '\u{2264}', // ≤
        0xA4 => '\u{2044}', // ⁄
        0xA5 => '\u{221E}', // ∞
        0xA6 => '\u{0192}',
        0xAB => '\u{2194}', // ↔
        0xAC => '\u{2190}', // ←
        0xAD => '\u{2191}', // ↑
        0xAE => '\u{2192}', // →
        0xAF => '\u{2193}', // ↓
        0xB0 => '\u{00B0}', // °
        0xB1 => '\u{00B1}', // ±
        0xB2 => '\u{2033}', // ″
        0xB3 => '\u{2265}', // ≥
        0xB4 => '\u{00D7}', // ×
        0xB5 => '\u{221D}', // ∝
        0xB6 => '\u{2202}', // ∂
        0xB7 => '\u{2022}', // •
        0xB8 => '\u{00F7}', // ÷
        0xB9 => '\u{2260}', // ≠
        0xBA => '\u{2261}', // ≡
        0xBB => '\u{2248}', // ≈
        0xBC => '\u{2026}', // …
        0xC1 => '\u{2111}',
        0xC2 => '\u{211C}',
        0xC4 => '\u{2297}', // ⊗
        0xC5 => '\u{2295}', // ⊕
        0xC6 => '\u{2205}', // ∅
        0xC7 => '\u{2229}', // ∩
        0xC8 => '\u{222A}', // ∪
        0xC9 => '\u{2283}', // ⊃
        0xCA => '\u{2287}', // ⊇
        0xCB => '\u{2284}', // ⊄
        0xCC => '\u{2282}', // ⊂
        0xCD => '\u{2286}', // ⊆
        0xCE => '\u{2208}', // ∈
        0xCF => '\u{2209}', // ∉
        0xD0 => '\u{2220}', // ∠
        0xD1 => '\u{2207}', // ∇
        0xD5 => '\u{220F}', // ∏
        0xD6 => '\u{221A}', // √
        0xD7 => '\u{22C5}', // ⋅
        0xD8 => '\u{00AC}', // ¬
        0xD9 => '\u{2227}', // ∧
        0xDA => '\u{2228}', // ∨
        0xDB => '\u{21D4}', // ⇔
        0xDC => '\u{21D0}', // ⇐
        0xDD => '\u{21D1}', // ⇑
        0xDE => '\u{21D2}', // ⇒
        0xDF => '\u{21D3}', // ⇓
        0xE0 => '\u{25CA}', // ◊
        0xE1 => '\u{2329}', // 〈
        0xE5 => '\u{2211}', // ∑
        0xF1 => '\u{232A}', // 〉
        0xF2 => '\u{222B}', // ∫
        _ => decode_cp1252_byte(b),
    }
}

fn dib_to_png(dib: &[u8]) -> Option<Vec<u8>> {
    let hdr_size = u32at(dib, 0)? as usize;
    let (w, h_raw, bpp, comp, clr_used, pal_entry_sz, mask_off) = if hdr_size == 12 {
        let w = u32::from(u16at(dib, 4)?);
        let h = i32::from(u16at(dib, 6)?);
        let bpp = u16at(dib, 10)?;
        (w, h, bpp, 0u32, 0u32, 3usize, 0usize)
    } else if hdr_size >= 40 {
        let w = u32at(dib, 4)?;
        let h = i32at(dib, 8)?;
        let bpp = u16at(dib, 14)?;
        let comp = u32at(dib, 16)?;
        let clr = u32at(dib, 32)?;
        let m_off = if hdr_size == 40 && comp == 3 { 12 } else { 0 };
        (w, h, bpp, comp, clr, 4usize, m_off)
    } else {
        return None;
    };

    if w == 0 || h_raw == 0 || w > MAX_DIB_DIM || h_raw.unsigned_abs() > MAX_DIB_DIM {
        return None;
    }
    let h = h_raw.unsigned_abs();
    let top_down = h_raw < 0;
    if u64::from(w) * u64::from(h) > MAX_DIB_PIXELS {
        return None;
    }
    if comp != 0 && comp != 3 {
        return None;
    }
    if !matches!(bpp, 1 | 4 | 8 | 16 | 24 | 32) {
        return None;
    }

    let pal_off = hdr_size.checked_add(mask_off)?;
    let pal_count = if bpp <= 8 {
        if clr_used == 0 {
            1usize << bpp
        } else {
            (clr_used as usize).min(256)
        }
    } else {
        0
    };
    let pal_bytes = pal_count.checked_mul(pal_entry_sz)?;
    let px_off = pal_off.checked_add(pal_bytes)?;
    let stride = ((w as usize) * usize::from(bpp)).div_ceil(32) * 4;
    let total_px_bytes = stride.checked_mul(h as usize)?;
    if px_off.checked_add(total_px_bytes)? > dib.len() {
        return None;
    }

    let (r_mask, g_mask, b_mask) = if comp == 3 && hdr_size >= 40 {
        (u32at(dib, 40)?, u32at(dib, 44)?, u32at(dib, 48)?)
    } else if bpp == 16 {
        (0x7C00, 0x03E0, 0x001F)
    } else {
        (0x00FF_0000, 0x0000_FF00, 0x0000_00FF)
    };

    let row_bytes = 1 + (w as usize) * 3;
    let mut rows = vec![0u8; row_bytes * (h as usize)];
    for y in 0..h as usize {
        let src_y = if top_down { y } else { (h as usize) - 1 - y };
        let src_row = &dib[px_off + src_y * stride..px_off + (src_y + 1) * stride];
        let dst_row = &mut rows[y * row_bytes..(y + 1) * row_bytes];
        dst_row[0] = 0;
        for x in 0..w as usize {
            let (r, g, b) = match bpp {
                1 => {
                    let idx = usize::from((src_row[x >> 3] >> (7 - (x & 7))) & 1);
                    pal_rgb(dib, pal_off, pal_entry_sz, pal_count, idx)
                }
                4 => {
                    let shift = if x & 1 == 0 { 4 } else { 0 };
                    let idx = usize::from((src_row[x >> 1] >> shift) & 0x0F);
                    pal_rgb(dib, pal_off, pal_entry_sz, pal_count, idx)
                }
                8 => {
                    let idx = usize::from(src_row[x]);
                    pal_rgb(dib, pal_off, pal_entry_sz, pal_count, idx)
                }
                16 => {
                    let v = u32::from(u16::from_le_bytes([src_row[x * 2], src_row[x * 2 + 1]]));
                    (
                        extract_masked(v, r_mask),
                        extract_masked(v, g_mask),
                        extract_masked(v, b_mask),
                    )
                }
                24 => (src_row[x * 3 + 2], src_row[x * 3 + 1], src_row[x * 3]),
                32 => {
                    let v = u32::from_le_bytes([
                        src_row[x * 4],
                        src_row[x * 4 + 1],
                        src_row[x * 4 + 2],
                        src_row[x * 4 + 3],
                    ]);
                    (
                        extract_masked(v, r_mask),
                        extract_masked(v, g_mask),
                        extract_masked(v, b_mask),
                    )
                }
                _ => (0, 0, 0),
            };
            let o = 1 + x * 3;
            dst_row[o] = r;
            dst_row[o + 1] = g;
            dst_row[o + 2] = b;
        }
    }
    Some(png::encode(w, h, 2, &rows))
}

fn pal_rgb(dib: &[u8], off: usize, entry_sz: usize, count: usize, idx: usize) -> (u8, u8, u8) {
    if idx >= count {
        return (0, 0, 0);
    }
    let p = off + idx * entry_sz;
    (dib[p + 2], dib[p + 1], dib[p])
}

fn extract_masked(v: u32, mask: u32) -> u8 {
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let shifted = mask >> shift;
    let bits = shifted.count_ones().min(8);
    let val = (v & mask) >> shift;
    if bits == 8 {
        val as u8
    } else if bits == 0 {
        0
    } else {
        let max_v = (1u32 << bits) - 1;
        ((val.min(max_v) * 255) / max_v) as u8
    }
}

fn base64_push(out: &mut String, data: &[u8]) {
    const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for chunk in data.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(char::from(B64[((n >> 18) & 63) as usize]));
        out.push(char::from(B64[((n >> 12) & 63) as usize]));
        out.push(if chunk.len() > 1 {
            char::from(B64[((n >> 6) & 63) as usize])
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            char::from(B64[(n & 63) as usize])
        } else {
            '='
        });
    }
}

/// Decode an Aldus Placeable or standard Windows Metafile (WMF) into a safe SVG string.
pub fn decode_wmf_to_svg(bytes: &[u8]) -> Result<String, i32> {
    if bytes.is_empty() {
        return Err(ERR_INVALID_ARGS);
    }
    if bytes.len() < 18 {
        return Err(ERR_INVALID);
    }

    let (wmf_off, aldus_box) = if u32at(bytes, 0) == Some(ALDUS_KEY) {
        if bytes.len() < 22 + 18 {
            return Err(ERR_INVALID);
        }
        let l = f32::from(i16at(bytes, 6).ok_or(ERR_INVALID)?);
        let t = f32::from(i16at(bytes, 8).ok_or(ERR_INVALID)?);
        let r = f32::from(i16at(bytes, 10).ok_or(ERR_INVALID)?);
        let b = f32::from(i16at(bytes, 12).ok_or(ERR_INVALID)?);
        let w = (r - l).abs();
        let h = (b - t).abs();
        let box_opt = if w > 0.0 && h > 0.0 && w <= LIM && h <= LIM {
            Some([l.min(r), t.min(b), w, h])
        } else {
            None
        };
        (22usize, box_opt)
    } else {
        (0usize, None)
    };

    let mt_type = u16at(bytes, wmf_off).ok_or(ERR_INVALID)?;
    let mt_hdr_words = u16at(bytes, wmf_off + 2).ok_or(ERR_INVALID)?;
    let mt_version = u16at(bytes, wmf_off + 4).ok_or(ERR_INVALID)?;
    let mt_no_objects = usize::from(u16at(bytes, wmf_off + 10).ok_or(ERR_INVALID)?);
    if !matches!(mt_type, 1 | 2) || mt_hdr_words < 9 || !matches!(mt_version, 0x0100 | 0x0300) {
        return Err(ERR_INVALID);
    }

    let records_start = wmf_off
        .checked_add(usize::from(mt_hdr_words) * 2)
        .ok_or(ERR_INVALID)?;
    if records_start >= bytes.len() {
        return Err(ERR_INVALID);
    }

    let mut dc = Dc {
        pen: Pen::default(),
        brush: Brush::default(),
        font: Font::default(),
        bk_color: 0x00FF_FFFF,
        text_color: 0x0000_0000,
        bk_mode: 2,
        map_mode: 1,
        poly_fill_mode: 1,
        text_align: 0,
        cur_x: 0.0,
        cur_y: 0.0,
        win_org: (0.0, 0.0),
        win_ext: (0.0, 0.0),
        vp_org: (0.0, 0.0),
        vp_ext: (0.0, 0.0),
        has_win_ext: false,
        has_vp_ext: false,
    };
    if let Some([vx, vy, vw, vh]) = aldus_box {
        dc.vp_org = (vx, vy);
        dc.vp_ext = (vw, vh);
        dc.has_vp_ext = true;
    }

    let mut st = State {
        dc,
        stack: Vec::new(),
        objs: vec![None; mt_no_objects.min(MAX_OBJECTS)],
        out: String::new(),
        bbox: BBox::new(),
        explicit_vp_box: None,
        explicit_win_box: None,
    };

    let mut p = records_start;
    let mut count = 0usize;
    let mut saw_eof = false;
    while p + 6 <= bytes.len() {
        let Some(words) = u32at(bytes, p) else {
            break;
        };
        let Some(func) = u16at(bytes, p + 4) else {
            break;
        };
        let rec_bytes = (words as usize).saturating_mul(2);
        if words < 3 || p.checked_add(rec_bytes).is_none_or(|end| end > bytes.len()) {
            break;
        }
        count += 1;
        if count > MAX_RECORDS || st.out.len() > MAX_OUT {
            return Err(ERR_LIMIT);
        }
        if func == 0 {
            saw_eof = true;
            break;
        }
        let params = &bytes[p + 6..p + rec_bytes];
        let _ = st.record(func, params);
        p += rec_bytes;
    }

    if !saw_eof && st.out.is_empty() {
        return Err(ERR_INVALID);
    }

    let [vx, vy, vw, vh] = if let Some(b) = st.explicit_vp_box {
        b
    } else if let Some(b) = aldus_box {
        b
    } else if let Some(b) = st.explicit_win_box {
        b
    } else if st.bbox.valid {
        let w = (st.bbox.max_x - st.bbox.min_x).max(1.0);
        let h = (st.bbox.max_y - st.bbox.min_y).max(1.0);
        [st.bbox.min_x, st.bbox.min_y, w, h]
    } else {
        [0.0, 0.0, 100.0, 100.0]
    };

    let mut svg = String::with_capacity(st.out.len() + 160);
    svg.push_str("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"");
    for (i, val) in [vx, vy, vw, vh].into_iter().enumerate() {
        if i > 0 {
            svg.push(' ');
        }
        num(&mut svg, val);
    }
    svg.push_str("\" width=\"");
    num(&mut svg, vw);
    svg.push_str("\" height=\"");
    num(&mut svg, vh);
    svg.push_str("\">");
    svg.push_str(&st.out);
    svg.push_str("</svg>");
    Ok(svg)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(func: u16, params: &[u8]) -> Vec<u8> {
        assert_eq!(params.len() % 2, 0);
        let words = 3 + params.len() / 2;
        let mut v = Vec::with_capacity(words * 2);
        v.extend_from_slice(&(words as u32).to_le_bytes());
        v.extend_from_slice(&func.to_le_bytes());
        v.extend_from_slice(params);
        v
    }

    fn build_wmf(aldus: Option<(i16, i16, i16, i16, u16)>, recs: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        if let Some((l, t, r, b, inch)) = aldus {
            out.extend_from_slice(&ALDUS_KEY.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&l.to_le_bytes());
            out.extend_from_slice(&t.to_le_bytes());
            out.extend_from_slice(&r.to_le_bytes());
            out.extend_from_slice(&b.to_le_bytes());
            out.extend_from_slice(&inch.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
        }
        let mut eof = recs.to_vec();
        eof.extend_from_slice(&rec(0x0000, &[]));
        let total_words = 9 + eof.len() / 2;
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&9u16.to_le_bytes());
        out.extend_from_slice(&0x0300u16.to_le_bytes());
        out.extend_from_slice(&(total_words as u32).to_le_bytes());
        out.extend_from_slice(&8u16.to_le_bytes());
        out.extend_from_slice(&32u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&eof);
        out
    }

    #[test]
    fn decodes_aldus_and_standard_wmf_shapes_and_escaped_text() {
        let mut r = Vec::new();
        r.extend(rec(0x020B, &[0, 0, 0, 0])); // SetWindowOrg(0,0)
        r.extend(rec(0x020C, &[100, 0, 200, 0])); // SetWindowExt(200,100)
        r.extend(rec(
            0x02FA,
            &[0, 0, 2, 0, 0, 0, 0xFF, 0x00, 0x00, 0x00], // red pen width 2
        ));
        r.extend(rec(0x02FC, &[0, 0, 0x00, 0xFF, 0x00, 0x00, 0, 0])); // green brush
        r.extend(rec(0x012D, &[0, 0])); // select pen
        r.extend(rec(0x012D, &[1, 0])); // select brush
        r.extend(rec(0x041B, &[80, 0, 100, 0, 20, 0, 10, 0])); // Rectangle(10,20,100,80)
        r.extend(rec(0x0418, &[90, 0, 190, 0, 10, 0, 110, 0])); // Ellipse
        let msg = b"<script>&";
        let mut tp = Vec::new();
        tp.extend_from_slice(&(msg.len() as i16).to_le_bytes());
        tp.extend_from_slice(msg);
        tp.push(0); // pad to even
        tp.extend_from_slice(&50i16.to_le_bytes()); // y
        tp.extend_from_slice(&15i16.to_le_bytes()); // x
        r.extend(rec(0x0521, &tp));

        let aldus_svg = decode_wmf_to_svg(&build_wmf(Some((0, 0, 200, 100, 96)), &r)).unwrap();
        assert!(aldus_svg
            .starts_with("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 200 100\""));
        assert!(aldus_svg.contains("<rect x=\"10\" y=\"20\" width=\"90\" height=\"60\" fill=\"#00ff00\" stroke=\"#ff0000\" stroke-width=\"2\"/>"));
        assert!(aldus_svg.contains("<ellipse cx=\"150\" cy=\"50\" rx=\"40\" ry=\"40\""));
        assert!(aldus_svg.contains("&lt;script&gt;&amp;"));
        assert!(!aldus_svg.contains("<script"));

        let std_svg = decode_wmf_to_svg(&build_wmf(None, &r)).unwrap();
        assert!(std_svg
            .starts_with("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 200 100\""));
    }

    #[test]
    fn decodes_stretch_dib_into_inline_png() {
        // 2x1 24bpp DIB (bottom-up): BGR blue, BGR red. Stride = 8 bytes (6 + 2 pad).
        let mut dib = vec![0u8; 40 + 8];
        dib[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib[4..8].copy_from_slice(&2i32.to_le_bytes());
        dib[8..12].copy_from_slice(&1i32.to_le_bytes());
        dib[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib[14..16].copy_from_slice(&24u16.to_le_bytes());
        dib[40..46].copy_from_slice(&[255, 0, 0, 0, 0, 255]);

        let mut p = Vec::new();
        p.extend_from_slice(&0x00CC_0020u32.to_le_bytes());
        p.extend_from_slice(&0u16.to_le_bytes());
        for v in [1i16, 2, 0, 0, 10, 20, 5, 5] {
            p.extend_from_slice(&v.to_le_bytes());
        }
        p.extend_from_slice(&dib);
        let wmf = build_wmf(Some((0, 0, 30, 30, 96)), &rec(0x0F43, &p));
        let svg = decode_wmf_to_svg(&wmf).unwrap();
        assert!(svg.contains("href=\"data:image/png;base64,iVBORw0KGgo"));
    }

    #[test]
    fn rejects_empty_and_corrupt_wmf() {
        assert_eq!(decode_wmf_to_svg(&[]), Err(ERR_INVALID_ARGS));
        assert_eq!(decode_wmf_to_svg(&[1, 2, 3, 4]), Err(ERR_INVALID));
        assert_eq!(decode_wmf_to_svg(&[0u8; 64]), Err(ERR_INVALID));
    }
}
