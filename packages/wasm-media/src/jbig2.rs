//! Bounded JBIG2 decoder for PDF `JBIG2Decode` streams (plus optional `JBIG2Globals`)
//! and standalone JBIG2 files, emitting an 8-bit grayscale PNG.

use crate::{png, MediaError};

const MAX_DIM: u32 = 16_384;
const MAX_PIXELS: u64 = 32_000_000;
const MAX_SEGMENTS: usize = 10_000;
const MAX_SYMBOLS: usize = 65_536;
const MAX_CUSTOM_TABLES: usize = 256;

const FILE_SIG: [u8; 8] = [0x97, 0x4A, 0x42, 0x32, 0x0D, 0x0A, 0x1A, 0x0A];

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

#[derive(Clone)]
struct Bitmap {
    w: u32,
    h: u32,
    data: Vec<u8>,
}

impl Bitmap {
    fn new(w: u32, h: u32, fill: u8) -> Result<Self, MediaError> {
        if w > MAX_DIM || h > MAX_DIM {
            return Err(MediaError::Limit);
        }
        let pixels = u64::from(w) * u64::from(h);
        if pixels > MAX_PIXELS {
            return Err(MediaError::Limit);
        }
        Ok(Self {
            w,
            h,
            data: vec![fill & 1; pixels as usize],
        })
    }

    #[inline]
    fn get(&self, x: i32, y: i32) -> u8 {
        if x < 0 || y < 0 || x >= self.w as i32 || y >= self.h as i32 {
            return 0;
        }
        self.data[y as usize * self.w as usize + x as usize]
    }

    #[inline]
    fn set(&mut self, x: u32, y: u32, val: u8) {
        if x < self.w && y < self.h {
            self.data[y as usize * self.w as usize + x as usize] = val & 1;
        }
    }

    fn combine(&mut self, src: &Bitmap, dst_x: i32, dst_y: i32, op: u8) {
        let w = self.w as i32;
        let h = self.h as i32;
        let sw = src.w as i32;
        let sh = src.h as i32;
        let x0 = dst_x.max(0);
        let y0 = dst_y.max(0);
        let x1 = (dst_x.saturating_add(sw)).min(w);
        let y1 = (dst_y.saturating_add(sh)).min(h);
        for y in y0..y1 {
            let sy = (y - dst_y) as usize * src.w as usize;
            let dy = y as usize * self.w as usize;
            for x in x0..x1 {
                let sp = src.data[sy + (x - dst_x) as usize] & 1;
                let dp = &mut self.data[dy + x as usize];
                *dp = match op {
                    0 => *dp | sp,       // OR
                    1 => *dp & sp,       // AND
                    2 => *dp ^ sp,       // XOR
                    3 => (*dp ^ sp) ^ 1, // XNOR
                    4 => sp,             // REPLACE
                    _ => *dp | sp,
                };
            }
        }
    }

    fn grow_height(&mut self, new_h: u32, fill: u8) -> Result<(), MediaError> {
        if new_h <= self.h {
            return Ok(());
        }
        if new_h > MAX_DIM {
            return Err(MediaError::Limit);
        }
        let pixels = u64::from(self.w) * u64::from(new_h);
        if pixels > MAX_PIXELS {
            return Err(MediaError::Limit);
        }
        self.h = new_h;
        self.data.resize(pixels as usize, fill & 1);
        Ok(())
    }
}

// ============================================================================
// MQ Arithmetic Decoder (ITU-T T.88 Annex E)
// ============================================================================

#[rustfmt::skip]
const MQ_QE: [(u16, u8, u8, u8); 47] = [
    (0x5601, 1, 1, 1),   (0x3401, 2, 6, 0),   (0x1801, 3, 9, 0),   (0x0AC1, 4, 12, 0),
    (0x0521, 5, 29, 0),  (0x0221, 38, 33, 0), (0x5601, 7, 6, 1),   (0x5401, 8, 14, 0),
    (0x4801, 9, 14, 0),  (0x3801, 10, 14, 0), (0x3001, 11, 17, 0), (0x2401, 12, 18, 0),
    (0x1C01, 13, 20, 0), (0x1601, 29, 21, 0), (0x5601, 15, 14, 1), (0x5401, 16, 14, 0),
    (0x5101, 17, 15, 0), (0x4801, 18, 16, 0), (0x3801, 19, 17, 0), (0x3401, 20, 18, 0),
    (0x3001, 21, 19, 0), (0x2801, 22, 19, 0), (0x2401, 23, 20, 0), (0x2201, 24, 21, 0),
    (0x1C01, 25, 22, 0), (0x1801, 26, 23, 0), (0x1601, 27, 24, 0), (0x1401, 28, 25, 0),
    (0x1201, 29, 26, 0), (0x1101, 30, 27, 0), (0x0AC1, 31, 28, 0), (0x09C1, 32, 29, 0),
    (0x08A1, 33, 30, 0), (0x0521, 34, 31, 0), (0x0441, 35, 32, 0), (0x02A1, 36, 33, 0),
    (0x0221, 37, 34, 0), (0x0141, 38, 35, 0), (0x0111, 39, 36, 0), (0x0085, 40, 37, 0),
    (0x0049, 41, 38, 0), (0x0025, 42, 39, 0), (0x0015, 43, 40, 0), (0x0009, 44, 41, 0),
    (0x0005, 45, 42, 0), (0x0001, 45, 43, 0), (0x5601, 46, 46, 0),
];

pub(crate) struct MqDecoder<'a> {
    data: &'a [u8],
    pos: usize,
    b: u8,
    a: u32,
    c: u32,
    ct: i32,
}

impl<'a> MqDecoder<'a> {
    pub(crate) fn new(data: &'a [u8]) -> Self {
        let b = *data.first().unwrap_or(&0xFF);
        let mut d = Self {
            data,
            pos: 0,
            b,
            a: 0x8000,
            c: u32::from(b) << 16,
            ct: 0,
        };
        d.byte_in();
        d.c <<= 7;
        d.ct -= 7;
        d
    }

    fn byte_in(&mut self) {
        if self.b == 0xFF {
            let b1 = *self.data.get(self.pos + 1).unwrap_or(&0xFF);
            if b1 > 0x8F {
                self.c = self.c.wrapping_add(0xFF00);
                self.ct = 8;
            } else {
                self.pos += 1;
                self.b = b1;
                self.c = self.c.wrapping_add(u32::from(b1) << 9);
                self.ct = 7;
            }
        } else {
            self.pos += 1;
            self.b = *self.data.get(self.pos).unwrap_or(&0xFF);
            self.c = self.c.wrapping_add(u32::from(self.b) << 8);
            self.ct = 8;
        }
    }

    #[inline]
    pub(crate) fn decode(&mut self, cx: &mut u8) -> u8 {
        let idx = usize::from(*cx & 0x7F).min(46);
        let mps = (*cx >> 7) & 1;
        let (qe_u16, nmps, nlps, sw) = MQ_QE[idx];
        let qe = u32::from(qe_u16);

        self.a -= qe;
        let c_high = self.c >> 16;
        let d;
        if c_high < self.a {
            if (self.a & 0x8000) != 0 {
                return mps;
            }
            if self.a < qe {
                d = mps ^ 1;
                let next_mps = if sw != 0 { mps ^ 1 } else { mps };
                *cx = (next_mps << 7) | nlps;
            } else {
                d = mps;
                *cx = (mps << 7) | nmps;
            }
        } else {
            self.c -= self.a << 16;
            if self.a < qe {
                d = mps;
                *cx = (mps << 7) | nmps;
            } else {
                d = mps ^ 1;
                let next_mps = if sw != 0 { mps ^ 1 } else { mps };
                *cx = (next_mps << 7) | nlps;
            }
            self.a = qe;
        }

        while (self.a & 0x8000) == 0 {
            if self.ct == 0 {
                self.byte_in();
            }
            self.a <<= 1;
            self.c <<= 1;
            self.ct -= 1;
        }
        d
    }
}

struct IntCtx {
    cx: [u8; 512],
}

impl IntCtx {
    fn new() -> Self {
        Self { cx: [0; 512] }
    }

    fn decode(&mut self, mq: &mut MqDecoder<'_>) -> Option<i32> {
        let mut prev = 1usize;
        let mut bit = |prev: &mut usize| -> u32 {
            let d = u32::from(mq.decode(&mut self.cx[*prev]));
            *prev = if *prev < 256 {
                (*prev << 1) | (d as usize)
            } else {
                (((*prev << 1) | (d as usize)) & 511) | 256
            };
            d
        };

        let s = bit(&mut prev);
        let (nbits, base) = if bit(&mut prev) == 0 {
            (2u32, 0u32)
        } else if bit(&mut prev) == 0 {
            (4, 4)
        } else if bit(&mut prev) == 0 {
            (6, 20)
        } else if bit(&mut prev) == 0 {
            (8, 84)
        } else if bit(&mut prev) == 0 {
            (12, 340)
        } else {
            (32, 4436)
        };

        let mut v = 0u32;
        for _ in 0..nbits {
            v = (v << 1) | bit(&mut prev);
        }
        v = v.wrapping_add(base);
        if s == 1 && v == 0 {
            None
        } else if s == 1 {
            Some(-(v as i32))
        } else {
            Some(v as i32)
        }
    }
}

struct IaidCtx {
    cx: Vec<u8>,
    code_len: u8,
}

impl IaidCtx {
    fn new(code_len: u8) -> Self {
        let sz = 1usize << code_len.min(16);
        Self {
            cx: vec![0; sz],
            code_len: code_len.min(16),
        }
    }

    fn decode(&mut self, mq: &mut MqDecoder<'_>) -> usize {
        let mut prev = 1usize;
        for _ in 0..self.code_len {
            let d = usize::from(mq.decode(&mut self.cx[prev]));
            prev = (prev << 1) | d;
        }
        prev - (1usize << self.code_len)
    }
}

// ============================================================================
// Bitstream & Standard Huffman Tables (ITU-T T.88 Annex B)
// ============================================================================

struct BitReader<'a> {
    data: &'a [u8],
    byte_pos: usize,
    bit_pos: u8,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            byte_pos: 0,
            bit_pos: 0,
        }
    }

    fn read_bit(&mut self) -> Option<u32> {
        let b = *self.data.get(self.byte_pos)?;
        let bit = u32::from((b >> (7 - self.bit_pos)) & 1);
        self.bit_pos += 1;
        if self.bit_pos == 8 {
            self.bit_pos = 0;
            self.byte_pos += 1;
        }
        Some(bit)
    }

    fn read_bits(&mut self, n: u8) -> Option<u32> {
        let mut v = 0u32;
        for _ in 0..n {
            v = (v << 1) | self.read_bit()?;
        }
        Some(v)
    }

    fn align_byte(&mut self) {
        if self.bit_pos != 0 {
            self.bit_pos = 0;
            self.byte_pos += 1;
        }
    }

    fn bytes_consumed(&self) -> usize {
        if self.bit_pos == 0 {
            self.byte_pos
        } else {
            self.byte_pos + 1
        }
    }
}

#[derive(Clone, Copy)]
struct HuffLine {
    rangelow: i32,
    preflen: u8,
    rangelen: u8,
    oob: bool,
    lower: bool,
}

#[derive(Clone)]
struct HuffTable {
    lines: Vec<(HuffLine, u32)>, // (line, prefix_code)
}

impl HuffTable {
    fn build(spec: &[HuffLine]) -> Self {
        let mut len_count = [0u32; 33];
        let mut max_len = 0u8;
        for l in spec {
            if l.preflen > 0 && (l.preflen as usize) < len_count.len() {
                len_count[l.preflen as usize] += 1;
                max_len = max_len.max(l.preflen);
            }
        }
        let mut first_code = [0u32; 33];
        let mut code = 0u32;
        for bits in 1..=max_len as usize {
            code = (code + len_count[bits - 1]) << 1;
            first_code[bits] = code;
        }
        let mut next_code = first_code;
        let mut lines = Vec::with_capacity(spec.len());
        for &l in spec {
            if l.preflen == 0 {
                continue;
            }
            let c = next_code[l.preflen as usize];
            next_code[l.preflen as usize] += 1;
            lines.push((l, c));
        }
        Self { lines }
    }

    fn decode(&self, br: &mut BitReader<'_>) -> Option<Option<i32>> {
        let mut code = 0u32;
        for len in 1..=32u8 {
            code = (code << 1) | br.read_bit()?;
            for &(line, pcode) in &self.lines {
                if line.preflen == len && pcode == code {
                    if line.oob {
                        return Some(None);
                    }
                    let offset = br.read_bits(line.rangelen)?;
                    let val = if line.lower {
                        line.rangelow.wrapping_sub(offset as i32)
                    } else {
                        line.rangelow.wrapping_add(offset as i32)
                    };
                    return Some(Some(val));
                }
            }
        }
        None
    }
}

const fn hl(rangelow: i32, preflen: u8, rangelen: u8) -> HuffLine {
    HuffLine {
        rangelow,
        preflen,
        rangelen,
        oob: false,
        lower: false,
    }
}

const fn hl_low(rangelow: i32, preflen: u8, rangelen: u8) -> HuffLine {
    HuffLine {
        rangelow,
        preflen,
        rangelen,
        oob: false,
        lower: true,
    }
}

const fn hl_oob(preflen: u8) -> HuffLine {
    HuffLine {
        rangelow: 0,
        preflen,
        rangelen: 0,
        oob: true,
        lower: false,
    }
}

fn std_huff_table(id: u8) -> HuffTable {
    let spec: &[HuffLine] = match id {
        // B.1
        1 => &[hl(0, 1, 4), hl(16, 2, 8), hl(272, 3, 16), hl(65808, 3, 32)],
        // B.2
        2 => &[
            hl(0, 1, 0),
            hl(1, 2, 0),
            hl(2, 3, 0),
            hl(3, 4, 3),
            hl(11, 5, 6),
            hl(75, 6, 32),
            hl_oob(6),
        ],
        // B.3
        3 => &[
            hl(-256, 8, 8),
            hl(0, 1, 0),
            hl(1, 2, 0),
            hl(2, 3, 0),
            hl(3, 4, 3),
            hl(11, 5, 6),
            hl_low(-257, 8, 32),
            hl(75, 7, 32),
            hl_oob(6),
        ],
        // B.4
        4 => &[
            hl(1, 1, 0),
            hl(2, 2, 0),
            hl(3, 3, 0),
            hl(4, 4, 3),
            hl(12, 5, 6),
            hl(76, 5, 32),
        ],
        // B.5
        5 => &[
            hl(-255, 7, 8),
            hl(1, 1, 0),
            hl(2, 2, 0),
            hl(3, 3, 0),
            hl(4, 4, 3),
            hl(12, 5, 6),
            hl_low(-256, 7, 32),
            hl(76, 6, 32),
        ],
        // B.6
        6 => &[
            hl(-2048, 5, 10),
            hl(-1024, 4, 9),
            hl(-512, 4, 8),
            hl(-256, 4, 7),
            hl(-128, 5, 6),
            hl(-64, 5, 5),
            hl(-32, 4, 5),
            hl(0, 2, 7),
            hl(128, 3, 7),
            hl(256, 3, 8),
            hl(512, 4, 9),
            hl(1024, 4, 10),
            hl_low(-2049, 6, 32),
            hl(2048, 6, 32),
        ],
        // B.7
        7 => &[
            hl(-1024, 4, 9),
            hl(-512, 3, 8),
            hl(-256, 4, 7),
            hl(-128, 5, 6),
            hl(-64, 5, 5),
            hl(-32, 4, 5),
            hl(0, 4, 5),
            hl(32, 5, 5),
            hl(64, 5, 6),
            hl(128, 4, 7),
            hl(256, 3, 8),
            hl(512, 3, 9),
            hl(1024, 3, 10),
            hl_low(-1025, 5, 32),
            hl(2048, 5, 32),
        ],
        // B.8
        8 => &[
            hl(-15, 8, 3),
            hl(-7, 9, 1),
            hl(-5, 8, 1),
            hl(-3, 9, 0),
            hl(-2, 7, 0),
            hl(-1, 4, 0),
            hl(0, 2, 1),
            hl(2, 5, 0),
            hl(3, 6, 0),
            hl(4, 3, 4),
            hl(20, 6, 1),
            hl(22, 4, 4),
            hl(38, 4, 5),
            hl(70, 5, 6),
            hl(134, 5, 7),
            hl(262, 6, 7),
            hl(390, 7, 8),
            hl(646, 6, 10),
            hl_low(-16, 9, 32),
            hl(1670, 9, 32),
            hl_oob(2),
        ],
        // B.9
        9 => &[
            hl(-31, 8, 4),
            hl(-15, 9, 2),
            hl(-11, 8, 2),
            hl(-7, 9, 1),
            hl(-5, 7, 1),
            hl(-3, 4, 1),
            hl(-1, 3, 1),
            hl(1, 3, 1),
            hl(3, 5, 1),
            hl(5, 6, 1),
            hl(7, 3, 5),
            hl(39, 6, 2),
            hl(43, 4, 5),
            hl(75, 4, 6),
            hl(139, 5, 7),
            hl(267, 5, 8),
            hl(523, 6, 8),
            hl(779, 7, 9),
            hl(1291, 6, 11),
            hl_low(-32, 9, 32),
            hl(3339, 9, 32),
            hl_oob(2),
        ],
        // B.10
        10 => &[
            hl(-21, 7, 4),
            hl(-5, 8, 0),
            hl(-4, 7, 0),
            hl(-3, 5, 2),
            hl(1, 2, 2),
            hl(5, 5, 0),
            hl(6, 6, 0),
            hl(7, 7, 0),
            hl(8, 8, 0),
            hl(9, 2, 5),
            hl(41, 5, 1),
            hl(43, 4, 5),
            hl(75, 4, 6),
            hl(139, 5, 7),
            hl(267, 5, 8),
            hl(523, 6, 8),
            hl(779, 7, 9),
            hl(1291, 6, 11),
            hl_low(-22, 8, 32),
            hl(3339, 8, 32),
            hl_oob(2),
        ],
        // B.11
        11 => &[
            hl(1, 1, 0),
            hl(2, 2, 1),
            hl(4, 4, 0),
            hl(5, 4, 1),
            hl(7, 5, 1),
            hl(9, 5, 2),
            hl(13, 6, 2),
            hl(17, 7, 2),
            hl(21, 7, 3),
            hl(29, 7, 4),
            hl(45, 7, 5),
            hl(77, 7, 6),
            hl(141, 7, 32),
        ],
        // B.12
        12 => &[
            hl(1, 1, 0),
            hl(2, 2, 0),
            hl(3, 3, 1),
            hl(5, 5, 0),
            hl(6, 5, 1),
            hl(8, 6, 1),
            hl(10, 7, 0),
            hl(11, 7, 1),
            hl(13, 7, 2),
            hl(17, 7, 3),
            hl(25, 7, 4),
            hl(41, 8, 5),
            hl(73, 8, 32),
        ],
        // B.13
        13 => &[
            hl(1, 1, 0),
            hl(2, 3, 0),
            hl(3, 4, 0),
            hl(4, 5, 0),
            hl(5, 4, 1),
            hl(7, 3, 3),
            hl(15, 6, 1),
            hl(17, 6, 2),
            hl(21, 6, 3),
            hl(29, 6, 4),
            hl(45, 6, 5),
            hl(77, 7, 6),
            hl(141, 7, 32),
        ],
        // B.14
        14 => &[
            hl(-2, 3, 0),
            hl(-1, 3, 0),
            hl(0, 1, 0),
            hl(1, 3, 0),
            hl(2, 3, 0),
        ],
        // B.15
        _ => &[
            hl(-24, 7, 4),
            hl(-8, 6, 2),
            hl(-4, 5, 1),
            hl(-2, 4, 0),
            hl(-1, 3, 0),
            hl(0, 1, 0),
            hl(1, 3, 0),
            hl(2, 4, 0),
            hl(3, 5, 1),
            hl(5, 6, 2),
            hl(9, 7, 4),
            hl_low(-25, 7, 32),
            hl(25, 7, 32),
        ],
    };
    HuffTable::build(spec)
}

fn parse_custom_huff_table(data: &[u8]) -> Option<HuffTable> {
    let flags = *data.first()?;
    let has_oob = (flags & 1) != 0;
    let htj_ps = ((flags >> 1) & 7) + 1;
    let htj_rs = ((flags >> 4) & 7) + 1;
    let mut br = BitReader::new(data.get(1..)?);
    let mut low = br.read_bits(32)? as i32;
    let high = br.read_bits(32)? as i32;
    let mut lines = Vec::new();
    while low < high && lines.len() < 4096 {
        let preflen = br.read_bits(htj_ps)? as u8;
        let rangelen = br.read_bits(htj_rs)? as u8;
        lines.push(hl(low, preflen, rangelen));
        let span = 1i64.checked_shl(u32::from(rangelen)).unwrap_or(1 << 32);
        low = (i64::from(low) + span).min(i64::from(i32::MAX)) as i32;
    }
    let preflen_low = br.read_bits(htj_ps)? as u8;
    lines.push(hl_low(low.saturating_sub(1), preflen_low, 32));
    let preflen_high = br.read_bits(htj_ps)? as u8;
    lines.push(hl(high, preflen_high, 32));
    if has_oob {
        let preflen_oob = br.read_bits(htj_ps)? as u8;
        lines.push(hl_oob(preflen_oob));
    }
    Some(HuffTable::build(&lines))
}

// ============================================================================
// CCITT Group 4 / MMR (ITU-T T.6)
// ============================================================================

const WHITE_RUNS: &[(u16, u8, u16)] = &[
    (0x35, 8, 0),
    (0x07, 6, 1),
    (0x07, 4, 2),
    (0x08, 4, 3),
    (0x0B, 4, 4),
    (0x0C, 4, 5),
    (0x0E, 4, 6),
    (0x0F, 4, 7),
    (0x13, 5, 8),
    (0x14, 5, 9),
    (0x07, 5, 10),
    (0x08, 5, 11),
    (0x08, 6, 12),
    (0x03, 6, 13),
    (0x34, 6, 14),
    (0x35, 6, 15),
    (0x2A, 6, 16),
    (0x2B, 6, 17),
    (0x27, 7, 18),
    (0x0C, 7, 19),
    (0x08, 7, 20),
    (0x17, 7, 21),
    (0x03, 7, 22),
    (0x04, 7, 23),
    (0x28, 7, 24),
    (0x2B, 7, 25),
    (0x13, 7, 26),
    (0x24, 7, 27),
    (0x18, 7, 28),
    (0x02, 8, 29),
    (0x03, 8, 30),
    (0x1A, 8, 31),
    (0x1B, 8, 32),
    (0x12, 8, 33),
    (0x13, 8, 34),
    (0x14, 8, 35),
    (0x15, 8, 36),
    (0x16, 8, 37),
    (0x17, 8, 38),
    (0x28, 8, 39),
    (0x29, 8, 40),
    (0x2A, 8, 41),
    (0x2B, 8, 42),
    (0x2C, 8, 43),
    (0x2D, 8, 44),
    (0x04, 8, 45),
    (0x05, 8, 46),
    (0x0A, 8, 47),
    (0x0B, 8, 48),
    (0x52, 8, 49),
    (0x53, 8, 50),
    (0x54, 8, 51),
    (0x55, 8, 52),
    (0x24, 8, 53),
    (0x25, 8, 54),
    (0x58, 8, 55),
    (0x59, 8, 56),
    (0x5A, 8, 57),
    (0x5B, 8, 58),
    (0x4A, 8, 59),
    (0x4B, 8, 60),
    (0x32, 8, 61),
    (0x33, 8, 62),
    (0x34, 8, 63),
    (0x1B, 5, 64),
    (0x12, 5, 128),
    (0x17, 6, 192),
    (0x37, 7, 256),
    (0x36, 8, 320),
    (0x37, 8, 384),
    (0x64, 8, 448),
    (0x65, 8, 512),
    (0x68, 8, 576),
    (0x67, 8, 640),
    (0xCC, 9, 704),
    (0xCD, 9, 768),
    (0xD2, 9, 832),
    (0xD3, 9, 896),
    (0xD4, 9, 960),
    (0xD5, 9, 1024),
    (0xD6, 9, 1088),
    (0xD7, 9, 1152),
    (0xD8, 9, 1216),
    (0xD9, 9, 1280),
    (0xDA, 9, 1344),
    (0xDB, 9, 1408),
    (0x98, 9, 1472),
    (0x99, 9, 1536),
    (0x9A, 9, 1600),
    (0x18, 6, 1664),
    (0x9B, 9, 1728),
    (0x08, 11, 1792),
    (0x0C, 11, 1856),
    (0x0D, 11, 1920),
    (0x12, 12, 1984),
    (0x13, 12, 2048),
    (0x14, 12, 2112),
    (0x15, 12, 2176),
    (0x16, 12, 2240),
    (0x17, 12, 2304),
    (0x1C, 12, 2368),
    (0x1D, 12, 2432),
    (0x1E, 12, 2496),
    (0x1F, 12, 2560),
];

const BLACK_RUNS: &[(u16, u8, u16)] = &[
    (0x37, 10, 0),
    (0x02, 3, 1),
    (0x03, 2, 2),
    (0x02, 2, 3),
    (0x03, 3, 4),
    (0x03, 4, 5),
    (0x02, 4, 6),
    (0x03, 5, 7),
    (0x05, 6, 8),
    (0x04, 6, 9),
    (0x04, 7, 10),
    (0x05, 7, 11),
    (0x07, 7, 12),
    (0x04, 8, 13),
    (0x07, 8, 14),
    (0x18, 9, 15),
    (0x17, 10, 16),
    (0x18, 10, 17),
    (0x08, 10, 18),
    (0x67, 11, 19),
    (0x68, 11, 20),
    (0x6C, 11, 21),
    (0x37, 11, 22),
    (0x28, 11, 23),
    (0x17, 11, 24),
    (0x18, 11, 25),
    (0xCA, 12, 26),
    (0xCB, 12, 27),
    (0xCC, 12, 28),
    (0xCD, 12, 29),
    (0x68, 12, 30),
    (0x69, 12, 31),
    (0x6A, 12, 32),
    (0x6B, 12, 33),
    (0xD2, 12, 34),
    (0xD3, 12, 35),
    (0xD4, 12, 36),
    (0xD5, 12, 37),
    (0xD6, 12, 38),
    (0xD7, 12, 39),
    (0x6C, 12, 40),
    (0x6D, 12, 41),
    (0xDA, 12, 42),
    (0xDB, 12, 43),
    (0x54, 12, 44),
    (0x55, 12, 45),
    (0x56, 12, 46),
    (0x57, 12, 47),
    (0x64, 12, 48),
    (0x65, 12, 49),
    (0x52, 12, 50),
    (0x53, 12, 51),
    (0x24, 12, 52),
    (0x37, 12, 53),
    (0x38, 12, 54),
    (0x27, 12, 55),
    (0x28, 12, 56),
    (0x58, 12, 57),
    (0x59, 12, 58),
    (0x2B, 12, 59),
    (0x2C, 12, 60),
    (0x5A, 12, 61),
    (0x66, 12, 62),
    (0x67, 12, 63),
    (0x0F, 10, 64),
    (0xC8, 12, 128),
    (0xC9, 12, 192),
    (0x5B, 12, 256),
    (0x33, 12, 320),
    (0x34, 12, 384),
    (0x35, 12, 448),
    (0x6C, 13, 512),
    (0x6D, 13, 576),
    (0x4A, 13, 640),
    (0x4B, 13, 704),
    (0x4C, 13, 768),
    (0x4D, 13, 832),
    (0x72, 13, 896),
    (0x73, 13, 960),
    (0x74, 13, 1024),
    (0x75, 13, 1088),
    (0x76, 13, 1152),
    (0x77, 13, 1216),
    (0x52, 13, 1280),
    (0x53, 13, 1344),
    (0x54, 13, 1408),
    (0x55, 13, 1472),
    (0x5A, 13, 1536),
    (0x5B, 13, 1600),
    (0x64, 13, 1664),
    (0x65, 13, 1728),
    (0x08, 11, 1792),
    (0x0C, 11, 1856),
    (0x0D, 11, 1920),
    (0x12, 12, 1984),
    (0x13, 12, 2048),
    (0x14, 12, 2112),
    (0x15, 12, 2176),
    (0x16, 12, 2240),
    (0x17, 12, 2304),
    (0x1C, 12, 2368),
    (0x1D, 12, 2432),
    (0x1E, 12, 2496),
    (0x1F, 12, 2560),
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum RunColor {
    White,
    Black,
}

fn read_t4_run(br: &mut BitReader<'_>, color: RunColor) -> Option<u32> {
    let table = match color {
        RunColor::Black => BLACK_RUNS,
        RunColor::White => WHITE_RUNS,
    };
    let mut total = 0u32;
    loop {
        let mut code = 0u16;
        let mut found = None;
        for len in 1..=13u8 {
            code = (code << 1) | (br.read_bit()? as u16);
            for &(pat, plen, val) in table {
                if plen == len && pat == code {
                    found = Some(val);
                    break;
                }
            }
            if found.is_some() {
                break;
            }
        }
        let v = found?;
        total = total.saturating_add(u32::from(v));
        if v < 64 {
            return Some(total);
        }
    }
}

fn find_b1_b2(ref_line: &[u8], a0: i32, cur_color: u8, w: i32) -> (i32, i32) {
    let start = if a0 < 0 { 0 } else { a0 + 1 };
    let mut b1 = w;
    let mut prev_c = if a0 < 0 { 0 } else { ref_line[a0 as usize] };
    let mut i = start;
    while i < w {
        let c = ref_line[i as usize];
        if c != prev_c && c != cur_color {
            b1 = i;
            break;
        }
        prev_c = c;
        i += 1;
    }
    // Special T.6 rule: when a0 == -1 and ref_line[0] == 1 (black) and cur_color == 0 (white), b1 = 0!
    if a0 < 0 && w > 0 && ref_line[0] != cur_color {
        b1 = 0;
    }
    let mut b2 = w;
    if b1 < w {
        let b1c = ref_line[b1 as usize];
        let mut j = b1 + 1;
        while j < w {
            if ref_line[j as usize] != b1c {
                b2 = j;
                break;
            }
            j += 1;
        }
    }
    (b1, b2)
}

fn decode_mmr(data: &[u8], w: u32, h: u32) -> Result<Bitmap, MediaError> {
    let mut bmp = Bitmap::new(w, h, 0)?;
    if w == 0 || h == 0 {
        return Ok(bmp);
    }
    let wi = w as i32;
    let mut br = BitReader::new(data);
    let mut ref_line = vec![0u8; w as usize];

    for y in 0..h as usize {
        let row_off = y * w as usize;
        let mut a0: i32 = -1;
        let mut color: u8 = 0;
        while a0 < wi {
            let Some(b) = br.read_bit() else {
                break;
            };
            if b == 1 {
                // V(0)
                let (b1, _) = find_b1_b2(&ref_line, a0, color, wi);
                let start = a0.max(0);
                for x in start..b1.min(wi) {
                    bmp.data[row_off + x as usize] = color;
                }
                a0 = b1;
                color ^= 1;
                continue;
            }
            let Some(b2) = br.read_bit() else { break };
            if b2 == 1 {
                let Some(b3) = br.read_bit() else { break };
                let (b1, _) = find_b1_b2(&ref_line, a0, color, wi);
                let a1 = (if b3 == 1 { b1 + 1 } else { b1 - 1 }).clamp(0, wi);
                let start = a0.max(0);
                for x in start..a1 {
                    bmp.data[row_off + x as usize] = color;
                }
                a0 = a1;
                color ^= 1;
                continue;
            }
            let Some(b3) = br.read_bit() else { break };
            if b3 == 1 {
                // Horizontal
                let c1 = if color == 1 {
                    RunColor::Black
                } else {
                    RunColor::White
                };
                let c2 = if color == 0 {
                    RunColor::Black
                } else {
                    RunColor::White
                };
                let r1 = read_t4_run(&mut br, c1).unwrap_or(0) as i32;
                let r2 = read_t4_run(&mut br, c2).unwrap_or(0) as i32;
                let start = a0.max(0);
                let a1 = (start + r1).min(wi);
                let a2 = (a1 + r2).min(wi);
                for x in start..a1 {
                    bmp.data[row_off + x as usize] = color;
                }
                for x in a1..a2 {
                    bmp.data[row_off + x as usize] = color ^ 1;
                }
                a0 = a2;
                continue;
            }
            let Some(b4) = br.read_bit() else { break };
            if b4 == 1 {
                // Pass
                let (_, b2pos) = find_b1_b2(&ref_line, a0, color, wi);
                let start = a0.max(0);
                for x in start..b2pos.min(wi) {
                    bmp.data[row_off + x as usize] = color;
                }
                a0 = b2pos;
                continue;
            }
            let Some(b5) = br.read_bit() else { break };
            if b5 == 1 {
                let Some(b6) = br.read_bit() else { break };
                let (b1, _) = find_b1_b2(&ref_line, a0, color, wi);
                let a1 = (if b6 == 1 { b1 + 2 } else { b1 - 2 }).clamp(0, wi);
                let start = a0.max(0);
                for x in start..a1 {
                    bmp.data[row_off + x as usize] = color;
                }
                a0 = a1;
                color ^= 1;
                continue;
            }
            let Some(b6) = br.read_bit() else { break };
            if b6 == 1 {
                let Some(b7) = br.read_bit() else { break };
                let (b1, _) = find_b1_b2(&ref_line, a0, color, wi);
                let a1 = (if b7 == 1 { b1 + 3 } else { b1 - 3 }).clamp(0, wi);
                let start = a0.max(0);
                for x in start..a1 {
                    bmp.data[row_off + x as usize] = color;
                }
                a0 = a1;
                color ^= 1;
                continue;
            }
            // EOFB or zero-pad
            break;
        }
        ref_line.copy_from_slice(&bmp.data[row_off..row_off + w as usize]);
    }
    Ok(bmp)
}

// ============================================================================
// Generic & Refinement Region Arithmetic Decoders
// ============================================================================

struct GenericCfg {
    w: u32,
    h: u32,
    template: u8,
    tpgdon: bool,
    at: [(i8, i8); 4],
}

fn decode_generic_arith(
    mq: &mut MqDecoder<'_>,
    gb_ctx: &mut [u8],
    cfg: &GenericCfg,
) -> Result<Bitmap, MediaError> {
    let mut bmp = Bitmap::new(cfg.w, cfg.h, 0)?;
    let mut ltp = 0u8;
    let w = cfg.w as i32;
    let h = cfg.h as i32;
    let sltp_cx: usize = match cfg.template {
        0 => 0x9B25,
        1 => 0x0795,
        2 => 0x00E5,
        _ => 0x0195,
    };

    for y in 0..h {
        if cfg.tpgdon {
            ltp ^= mq.decode(&mut gb_ctx[sltp_cx]);
            if ltp != 0 {
                if y > 0 {
                    let prev = (y - 1) as usize * cfg.w as usize;
                    let cur = y as usize * cfg.w as usize;
                    bmp.data.copy_within(prev..prev + cfg.w as usize, cur);
                }
                continue;
            }
        }
        for x in 0..w {
            let cx: usize = match cfg.template {
                0 => {
                    let mut c = 0usize;
                    c = (c << 1)
                        | usize::from(
                            bmp.get(x + i32::from(cfg.at[3].0), y + i32::from(cfg.at[3].1)),
                        );
                    c = (c << 1) | usize::from(bmp.get(x - 1, y - 2));
                    c = (c << 1) | usize::from(bmp.get(x, y - 2));
                    c = (c << 1) | usize::from(bmp.get(x + 1, y - 2));
                    c = (c << 1)
                        | usize::from(
                            bmp.get(x + i32::from(cfg.at[2].0), y + i32::from(cfg.at[2].1)),
                        );
                    c = (c << 1)
                        | usize::from(
                            bmp.get(x + i32::from(cfg.at[1].0), y + i32::from(cfg.at[1].1)),
                        );
                    for dx in -2..=2 {
                        c = (c << 1) | usize::from(bmp.get(x + dx, y - 1));
                    }
                    c = (c << 1)
                        | usize::from(
                            bmp.get(x + i32::from(cfg.at[0].0), y + i32::from(cfg.at[0].1)),
                        );
                    for dx in -4..=-1 {
                        c = (c << 1) | usize::from(bmp.get(x + dx, y));
                    }
                    c
                }
                1 => {
                    let mut c = 0usize;
                    for dx in -1..=2 {
                        c = (c << 1) | usize::from(bmp.get(x + dx, y - 2));
                    }
                    for dx in -2..=2 {
                        c = (c << 1) | usize::from(bmp.get(x + dx, y - 1));
                    }
                    c = (c << 1)
                        | usize::from(
                            bmp.get(x + i32::from(cfg.at[0].0), y + i32::from(cfg.at[0].1)),
                        );
                    for dx in -3..=-1 {
                        c = (c << 1) | usize::from(bmp.get(x + dx, y));
                    }
                    c
                }
                2 => {
                    let mut c = 0usize;
                    for dx in -1..=1 {
                        c = (c << 1) | usize::from(bmp.get(x + dx, y - 2));
                    }
                    for dx in -2..=1 {
                        c = (c << 1) | usize::from(bmp.get(x + dx, y - 1));
                    }
                    c = (c << 1)
                        | usize::from(
                            bmp.get(x + i32::from(cfg.at[0].0), y + i32::from(cfg.at[0].1)),
                        );
                    c = (c << 1) | usize::from(bmp.get(x - 2, y));
                    c = (c << 1) | usize::from(bmp.get(x - 1, y));
                    c
                }
                _ => {
                    let mut c = 0usize;
                    for dx in -3..=1 {
                        c = (c << 1) | usize::from(bmp.get(x + dx, y - 1));
                    }
                    c = (c << 1)
                        | usize::from(
                            bmp.get(x + i32::from(cfg.at[0].0), y + i32::from(cfg.at[0].1)),
                        );
                    for dx in -4..=-1 {
                        c = (c << 1) | usize::from(bmp.get(x + dx, y));
                    }
                    c
                }
            };
            let px = mq.decode(&mut gb_ctx[cx]);
            bmp.set(x as u32, y as u32, px);
        }
    }
    Ok(bmp)
}

struct RefineCfg<'a> {
    w: u32,
    h: u32,
    template: u8,
    reference: &'a Bitmap,
    ref_dx: i32,
    ref_dy: i32,
    tpgron: bool,
    at: [(i8, i8); 2],
}

fn decode_refinement(
    mq: &mut MqDecoder<'_>,
    gr_ctx: &mut [u8],
    cfg: &RefineCfg<'_>,
) -> Result<Bitmap, MediaError> {
    let mut bmp = Bitmap::new(cfg.w, cfg.h, 0)?;
    let mut ltp = 0u8;
    let wi = cfg.w as i32;
    let hi = cfg.h as i32;
    let sltp_cx = if cfg.template == 0 { 0x0010 } else { 0x0008 };

    for y in 0..hi {
        if cfg.tpgron {
            ltp ^= mq.decode(&mut gr_ctx[sltp_cx]);
        }
        let ry = y - cfg.ref_dy;
        for x in 0..wi {
            let rx = x - cfg.ref_dx;
            if ltp != 0 {
                let c0 = cfg.reference.get(rx, ry);
                let mut same = true;
                'outer: for dy in -1..=1 {
                    for dx in -1..=1 {
                        if cfg.reference.get(rx + dx, ry + dy) != c0 {
                            same = false;
                            break 'outer;
                        }
                    }
                }
                if same {
                    bmp.set(x as u32, y as u32, c0);
                    continue;
                }
            }
            let cx: usize = if cfg.template == 0 {
                let mut c = 0usize;
                c = (c << 1)
                    | usize::from(bmp.get(x + i32::from(cfg.at[0].0), y + i32::from(cfg.at[0].1)));
                c = (c << 1) | usize::from(bmp.get(x, y - 1));
                c = (c << 1) | usize::from(bmp.get(x + 1, y - 1));
                c = (c << 1) | usize::from(bmp.get(x - 1, y));
                c = (c << 1)
                    | usize::from(
                        cfg.reference
                            .get(rx + i32::from(cfg.at[1].0), ry + i32::from(cfg.at[1].1)),
                    );
                c = (c << 1) | usize::from(cfg.reference.get(rx, ry - 1));
                c = (c << 1) | usize::from(cfg.reference.get(rx + 1, ry - 1));
                c = (c << 1) | usize::from(cfg.reference.get(rx - 1, ry));
                c = (c << 1) | usize::from(cfg.reference.get(rx, ry));
                c = (c << 1) | usize::from(cfg.reference.get(rx + 1, ry));
                c = (c << 1) | usize::from(cfg.reference.get(rx - 1, ry + 1));
                c = (c << 1) | usize::from(cfg.reference.get(rx, ry + 1));
                c = (c << 1) | usize::from(cfg.reference.get(rx + 1, ry + 1));
                c
            } else {
                let mut c = 0usize;
                c = (c << 1) | usize::from(bmp.get(x - 1, y - 1));
                c = (c << 1) | usize::from(bmp.get(x, y - 1));
                c = (c << 1) | usize::from(bmp.get(x + 1, y - 1));
                c = (c << 1) | usize::from(bmp.get(x - 1, y));
                c = (c << 1) | usize::from(cfg.reference.get(rx, ry - 1));
                c = (c << 1) | usize::from(cfg.reference.get(rx - 1, ry));
                c = (c << 1) | usize::from(cfg.reference.get(rx, ry));
                c = (c << 1) | usize::from(cfg.reference.get(rx + 1, ry));
                c = (c << 1) | usize::from(cfg.reference.get(rx, ry + 1));
                c = (c << 1) | usize::from(cfg.reference.get(rx + 1, ry + 1));
                c
            };
            let px = mq.decode(&mut gr_ctx[cx]);
            bmp.set(x as u32, y as u32, px);
        }
    }
    Ok(bmp)
}

// ============================================================================
// Segment Parsers (Symbol Dictionary, Text Region, Halftone, Generic, Page)
// ============================================================================

struct RegionInfo {
    w: u32,
    h: u32,
    x: u32,
    y: u32,
    comb_op: u8,
}

fn parse_region_info(d: &[u8]) -> Option<(RegionInfo, &[u8])> {
    if d.len() < 17 {
        return None;
    }
    Some((
        RegionInfo {
            w: u32be(d, 0)?,
            h: u32be(d, 4)?,
            x: u32be(d, 8)?,
            y: u32be(d, 12)?,
            comb_op: d[16] & 0x07,
        },
        &d[17..],
    ))
}

struct DocState {
    page_bmp: Option<Bitmap>,
    page_w: u32,
    page_h: u32,
    page_h_unknown: bool,
    page_def_px: u8,
    page_comb_op: u8,
    symbols: Vec<(u32, Vec<Bitmap>)>,
    regions: Vec<(u32, Bitmap)>,
    patterns: Vec<(u32, Vec<Bitmap>)>,
    tables: Vec<(u32, HuffTable)>,
}

impl DocState {
    fn new() -> Self {
        Self {
            page_bmp: None,
            page_w: 0,
            page_h: 0,
            page_h_unknown: false,
            page_def_px: 0,
            page_comb_op: 0,
            symbols: Vec::new(),
            regions: Vec::new(),
            patterns: Vec::new(),
            tables: Vec::new(),
        }
    }

    fn collect_symbols(&self, refs: &[u32]) -> Vec<&Bitmap> {
        let mut out = Vec::new();
        for &r in refs {
            for (seg, syms) in &self.symbols {
                if *seg == r {
                    for s in syms {
                        out.push(s);
                    }
                }
            }
        }
        out
    }

    fn find_region(&self, refs: &[u32]) -> Option<&Bitmap> {
        for &r in refs {
            if let Some((_, b)) = self.regions.iter().find(|(s, _)| *s == r) {
                return Some(b);
            }
        }
        None
    }

    fn find_patterns(&self, refs: &[u32]) -> Option<&[Bitmap]> {
        for &r in refs {
            if let Some((_, p)) = self.patterns.iter().find(|(s, _)| *s == r) {
                return Some(p);
            }
        }
        None
    }

    fn custom_tables(&self, refs: &[u32]) -> Vec<&HuffTable> {
        let mut out = Vec::new();
        for &r in refs {
            if let Some((_, t)) = self.tables.iter().find(|(s, _)| *s == r) {
                out.push(t);
            }
        }
        out
    }

    fn composite_to_page(
        &mut self,
        bmp: &Bitmap,
        x: u32,
        y: u32,
        op: u8,
    ) -> Result<(), MediaError> {
        let need_h = y.saturating_add(bmp.h);
        if self.page_bmp.is_none() {
            let pw = if self.page_w > 0 {
                self.page_w
            } else {
                x.saturating_add(bmp.w)
            };
            let ph = if !self.page_h_unknown && self.page_h > 0 {
                self.page_h
            } else {
                need_h
            };
            self.page_bmp = Some(Bitmap::new(pw, ph, self.page_def_px)?);
        } else if self.page_h_unknown {
            if let Some(page) = self.page_bmp.as_mut() {
                page.grow_height(need_h, self.page_def_px)?;
            }
        }
        if let Some(page) = self.page_bmp.as_mut() {
            page.combine(bmp, x as i32, y as i32, op);
        }
        Ok(())
    }

    fn process_segment(
        &mut self,
        seg_num: u32,
        seg_type: u8,
        refs: &[u32],
        payload: &[u8],
    ) -> Result<(), MediaError> {
        match seg_type {
            // Page Information
            48 => {
                if payload.len() < 19 {
                    return Err(MediaError::Invalid);
                }
                let w = u32be(payload, 0).ok_or(MediaError::Invalid)?;
                let h_raw = u32be(payload, 4).ok_or(MediaError::Invalid)?;
                let flags = payload[16];
                self.page_def_px = (flags >> 2) & 1;
                self.page_comb_op = (flags >> 3) & 3;
                self.page_w = w;
                if h_raw == 0xFFFF_FFFF {
                    self.page_h_unknown = true;
                    let stripe_size = u16be(payload, 17).unwrap_or(0) & 0x7FFF;
                    let init_h = u32::from(stripe_size).max(1);
                    self.page_h = init_h;
                    self.page_bmp = Some(Bitmap::new(w, init_h, self.page_def_px)?);
                } else {
                    self.page_h_unknown = false;
                    self.page_h = h_raw;
                    self.page_bmp = Some(Bitmap::new(w, h_raw, self.page_def_px)?);
                }
            }
            // End of Stripe
            50 => {
                if payload.len() >= 4 && self.page_h_unknown {
                    let y_end = u32be(payload, 0).unwrap_or(0).saturating_add(1);
                    if let Some(page) = self.page_bmp.as_mut() {
                        page.grow_height(y_end, self.page_def_px)?;
                    }
                }
            }
            // Custom Huffman Tables
            53 => {
                if self.tables.len() < MAX_CUSTOM_TABLES {
                    if let Some(t) = parse_custom_huff_table(payload) {
                        self.tables.push((seg_num, t));
                    }
                }
            }
            // Generic Region (36 intermediate, 38 immediate, 39 lossless)
            36 | 38 | 39 => {
                let (info, rest) = parse_region_info(payload).ok_or(MediaError::Invalid)?;
                let flags = *rest.first().ok_or(MediaError::Invalid)?;
                let mmr = (flags & 1) != 0;
                let template = (flags >> 1) & 3;
                let tpgdon = (flags >> 3) & 1 != 0;
                let bmp = if mmr {
                    decode_mmr(&rest[1..], info.w, info.h)?
                } else {
                    let at_bytes = if template == 0 { 8 } else { 2 };
                    if rest.len() < 1 + at_bytes {
                        return Err(MediaError::Invalid);
                    }
                    let mut at = [(0i8, 0i8); 4];
                    for (i, slot) in at.iter_mut().take(at_bytes / 2).enumerate() {
                        *slot = (rest[1 + i * 2] as i8, rest[2 + i * 2] as i8);
                    }
                    let mut mq = MqDecoder::new(&rest[1 + at_bytes..]);
                    let ctx_len = match template {
                        0 => 65536,
                        1 => 8192,
                        _ => 1024,
                    };
                    let mut ctx = vec![0u8; ctx_len];
                    decode_generic_arith(
                        &mut mq,
                        &mut ctx,
                        &GenericCfg {
                            w: info.w,
                            h: info.h,
                            template,
                            tpgdon,
                            at,
                        },
                    )?
                };
                if seg_type == 36 {
                    self.regions.push((seg_num, bmp));
                } else {
                    self.composite_to_page(&bmp, info.x, info.y, info.comb_op)?;
                }
            }
            // Generic Refinement Region (40 intermediate, 42 immediate, 43 lossless)
            40 | 42 | 43 => {
                let (info, rest) = parse_region_info(payload).ok_or(MediaError::Invalid)?;
                let flags = *rest.first().ok_or(MediaError::Invalid)?;
                let template = flags & 1;
                let tpgron = (flags & 2) != 0;
                let at_bytes = if template == 0 { 4 } else { 0 };
                if rest.len() < 1 + at_bytes {
                    return Err(MediaError::Invalid);
                }
                let mut at = [(0i8, 0i8); 2];
                if template == 0 {
                    at[0] = (rest[1] as i8, rest[2] as i8);
                    at[1] = (rest[3] as i8, rest[4] as i8);
                }
                let owned_ref;
                let ref_bmp = if let Some(b) = self.find_region(refs) {
                    b
                } else if let Some(p) = &self.page_bmp {
                    // Extract sub-region of page if referring to page.
                    let mut sub = Bitmap::new(info.w, info.h, 0)?;
                    for y in 0..info.h {
                        for x in 0..info.w {
                            let px = p.get(info.x as i32 + x as i32, info.y as i32 + y as i32);
                            sub.set(x, y, px);
                        }
                    }
                    owned_ref = sub;
                    &owned_ref
                } else {
                    owned_ref = Bitmap::new(info.w, info.h, 0)?;
                    &owned_ref
                };
                let mut mq = MqDecoder::new(&rest[1 + at_bytes..]);
                let mut ctx = vec![0u8; if template == 0 { 8192 } else { 1024 }];
                let bmp = decode_refinement(
                    &mut mq,
                    &mut ctx,
                    &RefineCfg {
                        w: info.w,
                        h: info.h,
                        template,
                        reference: ref_bmp,
                        ref_dx: 0,
                        ref_dy: 0,
                        tpgron,
                        at,
                    },
                )?;
                if seg_type == 40 {
                    self.regions.push((seg_num, bmp));
                } else {
                    self.composite_to_page(&bmp, info.x, info.y, info.comb_op)?;
                }
            }
            // Symbol Dictionary (0)
            0 => {
                let syms = self.decode_symbol_dict(refs, payload)?;
                self.symbols.push((seg_num, syms));
            }
            // Text Region (4 intermediate, 6 immediate, 7 lossless)
            4 | 6 | 7 => {
                let (info, bmp) = self.decode_text_region(refs, payload)?;
                if seg_type == 4 {
                    self.regions.push((seg_num, bmp));
                } else {
                    self.composite_to_page(&bmp, info.x, info.y, info.comb_op)?;
                }
            }
            // Pattern Dictionary (16)
            16 => {
                let pats = decode_pattern_dict(payload)?;
                self.patterns.push((seg_num, pats));
            }
            // Halftone Region (20 intermediate, 22 immediate, 23 lossless)
            20 | 22 | 23 => {
                let (info, bmp) = self.decode_halftone_region(refs, payload)?;
                if seg_type == 20 {
                    self.regions.push((seg_num, bmp));
                } else {
                    self.composite_to_page(&bmp, info.x, info.y, info.comb_op)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn decode_symbol_dict(&self, refs: &[u32], d: &[u8]) -> Result<Vec<Bitmap>, MediaError> {
        let flags = u16be(d, 0).ok_or(MediaError::Invalid)?;
        let sdhuff = (flags & 1) != 0;
        let sdrefagg = (flags & 2) != 0;
        let dh_sel = ((flags >> 2) & 3) as u8;
        let dw_sel = ((flags >> 4) & 3) as u8;
        let bmsize_sel = ((flags >> 6) & 1) as u8;
        let agginst_sel = ((flags >> 7) & 1) as u8;
        let sdtemplate = ((flags >> 10) & 3) as u8;
        let sdrtemplate = ((flags >> 12) & 1) as u8;

        let mut o = 2usize;
        let mut at = [(0i8, 0i8); 4];
        if !sdhuff {
            let n = if sdtemplate == 0 { 4 } else { 1 };
            for slot in at.iter_mut().take(n) {
                *slot = (
                    *d.get(o).ok_or(MediaError::Invalid)? as i8,
                    *d.get(o + 1).ok_or(MediaError::Invalid)? as i8,
                );
                o += 2;
            }
        }
        let mut r_at = [(0i8, 0i8); 2];
        if sdrefagg && sdrtemplate == 0 {
            r_at[0] = (
                *d.get(o).ok_or(MediaError::Invalid)? as i8,
                *d.get(o + 1).ok_or(MediaError::Invalid)? as i8,
            );
            r_at[1] = (
                *d.get(o + 2).ok_or(MediaError::Invalid)? as i8,
                *d.get(o + 3).ok_or(MediaError::Invalid)? as i8,
            );
            o += 4;
        }
        let num_ex = u32be(d, o).ok_or(MediaError::Invalid)? as usize;
        let num_new = u32be(d, o + 4).ok_or(MediaError::Invalid)? as usize;
        if num_ex > MAX_SYMBOLS || num_new > MAX_SYMBOLS {
            return Err(MediaError::Limit);
        }
        let body = &d[o + 8..];

        let in_syms = self.collect_symbols(refs);
        let mut new_syms: Vec<Bitmap> = Vec::with_capacity(num_new);

        if !sdhuff {
            let mut mq = MqDecoder::new(body);
            let mut iadh = IntCtx::new();
            let mut iadw = IntCtx::new();
            let mut iaex = IntCtx::new();
            let mut iaai = IntCtx::new();
            let mut gb_ctx = vec![
                0u8;
                match sdtemplate {
                    0 => 65536,
                    1 => 8192,
                    _ => 1024,
                }
            ];
            let mut gr_ctx = vec![0u8; if sdrtemplate == 0 { 8192 } else { 1024 }];

            let mut hc_height = 0i32;
            while new_syms.len() < num_new {
                let dh = iadh.decode(&mut mq).ok_or(MediaError::Invalid)?;
                hc_height += dh;
                if hc_height <= 0 || hc_height > MAX_DIM as i32 {
                    return Err(MediaError::Invalid);
                }
                let mut sym_w = 0i32;
                while let Some(dw) = iadw.decode(&mut mq) {
                    sym_w += dw;
                    if sym_w < 0 || sym_w > MAX_DIM as i32 || new_syms.len() >= num_new {
                        return Err(MediaError::Invalid);
                    }
                    let sym = if !sdrefagg {
                        decode_generic_arith(
                            &mut mq,
                            &mut gb_ctx,
                            &GenericCfg {
                                w: sym_w as u32,
                                h: hc_height as u32,
                                template: sdtemplate,
                                tpgdon: false,
                                at,
                            },
                        )?
                    } else {
                        let n_inst = iaai.decode(&mut mq).unwrap_or(1);
                        if n_inst == 1 {
                            let total_syms = in_syms.len() + new_syms.len();
                            let code_len = (total_syms.max(1) - 1)
                                .next_power_of_two()
                                .trailing_zeros()
                                .max(1) as u8;
                            let mut iaid = IaidCtx::new(code_len);
                            let mut iardx = IntCtx::new();
                            let mut iardy = IntCtx::new();
                            let id = iaid.decode(&mut mq);
                            let rdx = iardx.decode(&mut mq).unwrap_or(0);
                            let rdy = iardy.decode(&mut mq).unwrap_or(0);
                            let ref_bmp = in_syms
                                .get(id)
                                .copied()
                                .or_else(|| new_syms.get(id.saturating_sub(in_syms.len())))
                                .ok_or(MediaError::Invalid)?;
                            decode_refinement(
                                &mut mq,
                                &mut gr_ctx,
                                &RefineCfg {
                                    w: sym_w as u32,
                                    h: hc_height as u32,
                                    template: sdrtemplate,
                                    reference: ref_bmp,
                                    ref_dx: rdx,
                                    ref_dy: rdy,
                                    tpgron: false,
                                    at: r_at,
                                },
                            )?
                        } else {
                            Bitmap::new(sym_w as u32, hc_height as u32, 0)?
                        }
                    };
                    new_syms.push(sym);
                }
            }

            let exported =
                decode_export_flags(&in_syms, &new_syms, num_ex, |_| iaex.decode(&mut mq))?;
            Ok(exported)
        } else {
            let custom = self.custom_tables(refs);
            let mut ci = 0usize;
            let mut next_custom = || -> HuffTable {
                let t = custom
                    .get(ci)
                    .map(|t| (*t).clone())
                    .unwrap_or_else(|| std_huff_table(1));
                ci += 1;
                t
            };
            let t_dh = match dh_sel {
                0 => std_huff_table(4),
                1 => std_huff_table(5),
                _ => next_custom(),
            };
            let t_dw = match dw_sel {
                0 => std_huff_table(2),
                1 => std_huff_table(3),
                _ => next_custom(),
            };
            let t_bm = if bmsize_sel == 0 {
                std_huff_table(1)
            } else {
                next_custom()
            };
            let _t_agg = if agginst_sel == 0 {
                std_huff_table(1)
            } else {
                next_custom()
            };

            let mut br = BitReader::new(body);
            let mut hc_height = 0i32;
            while new_syms.len() < num_new {
                let dh = t_dh
                    .decode(&mut br)
                    .ok_or(MediaError::Invalid)?
                    .ok_or(MediaError::Invalid)?;
                hc_height += dh;
                if hc_height <= 0 || hc_height > MAX_DIM as i32 {
                    return Err(MediaError::Invalid);
                }
                let mut sym_w = 0i32;
                let mut widths = Vec::new();
                let mut tot_w = 0u32;
                while let Some(Some(dw)) = t_dw.decode(&mut br) {
                    sym_w += dw;
                    if sym_w < 0 || sym_w > MAX_DIM as i32 {
                        return Err(MediaError::Invalid);
                    }
                    widths.push(sym_w as u32);
                    tot_w = tot_w.saturating_add(sym_w as u32);
                }
                if !sdrefagg {
                    let bmsz = t_bm
                        .decode(&mut br)
                        .ok_or(MediaError::Invalid)?
                        .unwrap_or(0);
                    br.align_byte();
                    let start = br.bytes_consumed();
                    let collective = if bmsz == 0 {
                        let stride = tot_w.div_ceil(8) as usize;
                        let need = stride * hc_height as usize;
                        let slice = body.get(start..start + need).ok_or(MediaError::Invalid)?;
                        br = BitReader::new(&body[start + need..]);
                        let mut bmp = Bitmap::new(tot_w, hc_height as u32, 0)?;
                        for y in 0..hc_height as usize {
                            for x in 0..tot_w as usize {
                                let bit = (slice[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1;
                                bmp.set(x as u32, y as u32, bit);
                            }
                        }
                        bmp
                    } else {
                        let need = bmsz.max(0) as usize;
                        let slice = body.get(start..start + need).ok_or(MediaError::Invalid)?;
                        br = BitReader::new(&body[start + need..]);
                        decode_mmr(slice, tot_w, hc_height as u32)?
                    };
                    let mut x_off = 0u32;
                    for sw in widths {
                        if new_syms.len() >= num_new {
                            break;
                        }
                        let mut sym = Bitmap::new(sw, hc_height as u32, 0)?;
                        for y in 0..hc_height as u32 {
                            for x in 0..sw {
                                sym.set(x, y, collective.get((x_off + x) as i32, y as i32));
                            }
                        }
                        new_syms.push(sym);
                        x_off += sw;
                    }
                } else {
                    for sw in widths {
                        if new_syms.len() >= num_new {
                            break;
                        }
                        new_syms.push(Bitmap::new(sw, hc_height as u32, 0)?);
                    }
                }
            }
            let t_ex = std_huff_table(1);
            decode_export_flags(&in_syms, &new_syms, num_ex, |_| {
                t_ex.decode(&mut br).flatten()
            })
        }
    }

    fn decode_text_region(
        &self,
        refs: &[u32],
        d: &[u8],
    ) -> Result<(RegionInfo, Bitmap), MediaError> {
        let (info, rest) = parse_region_info(d).ok_or(MediaError::Invalid)?;
        let flags = u16be(rest, 0).ok_or(MediaError::Invalid)?;
        let sbhuff = (flags & 1) != 0;
        let sbrefine = (flags & 2) != 0;
        let log_strips = (flags >> 2) & 3;
        let strips = 1i32 << log_strips;
        let ref_corner = (flags >> 4) & 3;
        let transposed = (flags & 0x40) != 0;
        let sbcombop = ((flags >> 7) & 3) as u8;
        let sbdefpx = ((flags >> 9) & 1) as u8;
        let ds_offset = {
            let raw = ((flags >> 10) & 0x1F) as i8;
            if raw & 0x10 != 0 {
                i32::from(raw | !0x1F)
            } else {
                i32::from(raw)
            }
        };
        let sbrtemplate = ((flags >> 15) & 1) as u8;

        let mut o = 2usize;
        let mut huff_flags = 0u16;
        if sbhuff {
            huff_flags = u16be(rest, o).ok_or(MediaError::Invalid)?;
            o += 2;
        }
        let mut r_at = [(0i8, 0i8); 2];
        if sbrefine && sbrtemplate == 0 {
            r_at[0] = (
                *rest.get(o).ok_or(MediaError::Invalid)? as i8,
                *rest.get(o + 1).ok_or(MediaError::Invalid)? as i8,
            );
            r_at[1] = (
                *rest.get(o + 2).ok_or(MediaError::Invalid)? as i8,
                *rest.get(o + 3).ok_or(MediaError::Invalid)? as i8,
            );
            o += 4;
        }
        let num_instances = u32be(rest, o).ok_or(MediaError::Invalid)?;
        let body = rest.get(o + 4..).ok_or(MediaError::Invalid)?;

        let syms = self.collect_symbols(refs);
        let mut bmp = Bitmap::new(info.w, info.h, sbdefpx)?;
        if syms.is_empty() || num_instances == 0 {
            return Ok((info, bmp));
        }

        let code_len = (syms.len().max(1) - 1)
            .next_power_of_two()
            .trailing_zeros()
            .max(1) as u8;

        if !sbhuff {
            let mut mq = MqDecoder::new(body);
            let mut iadt = IntCtx::new();
            let mut iafs = IntCtx::new();
            let mut iads = IntCtx::new();
            let mut iait = IntCtx::new();
            let mut iari = IntCtx::new();
            let mut iardw = IntCtx::new();
            let mut iardh = IntCtx::new();
            let mut iardx = IntCtx::new();
            let mut iardy = IntCtx::new();
            let mut iaid = IaidCtx::new(code_len);
            let mut gr_ctx = vec![0u8; if sbrtemplate == 0 { 8192 } else { 1024 }];

            let mut strip_t = iadt.decode(&mut mq).unwrap_or(0) * strips;
            let mut first_s = 0i32;
            let mut count = 0u32;

            while count < num_instances {
                strip_t += iadt.decode(&mut mq).unwrap_or(0) * strips;
                first_s += iafs.decode(&mut mq).unwrap_or(0);
                let mut cur_s = first_s;
                loop {
                    let cur_t = if strips == 1 {
                        0
                    } else {
                        iait.decode(&mut mq).unwrap_or(0)
                    };
                    let id = iaid.decode(&mut mq);
                    let sym_orig = *syms.get(id).ok_or(MediaError::Invalid)?;
                    let refined;
                    let sym = if sbrefine && iari.decode(&mut mq).unwrap_or(0) != 0 {
                        let rdw = iardw.decode(&mut mq).unwrap_or(0);
                        let rdh = iardh.decode(&mut mq).unwrap_or(0);
                        let rdx = iardx.decode(&mut mq).unwrap_or(0);
                        let rdy = iardy.decode(&mut mq).unwrap_or(0);
                        let rw = (sym_orig.w as i32 + rdw).max(0) as u32;
                        let rh = (sym_orig.h as i32 + rdh).max(0) as u32;
                        refined = decode_refinement(
                            &mut mq,
                            &mut gr_ctx,
                            &RefineCfg {
                                w: rw,
                                h: rh,
                                template: sbrtemplate,
                                reference: sym_orig,
                                ref_dx: (rdw >> 1) + rdx,
                                ref_dy: (rdh >> 1) + rdy,
                                tpgron: false,
                                at: r_at,
                            },
                        )?;
                        &refined
                    } else {
                        sym_orig
                    };
                    place_symbol(
                        &mut bmp,
                        sym,
                        &PlaceCfg {
                            cur_s,
                            t: strip_t + cur_t,
                            transposed,
                            ref_corner,
                            comb_op: sbcombop,
                        },
                        &mut cur_s,
                    );
                    count += 1;
                    if count >= num_instances {
                        break;
                    }
                    let Some(ds) = iads.decode(&mut mq) else {
                        break;
                    };
                    cur_s += ds + ds_offset;
                }
            }
        } else {
            let mut br = BitReader::new(body);
            let sym_codes = decode_huff_sym_id_table(&mut br, syms.len())?;
            let custom = self.custom_tables(refs);
            let mut ci = 0usize;
            let mut next_custom = || -> HuffTable {
                let t = custom
                    .get(ci)
                    .map(|t| (*t).clone())
                    .unwrap_or_else(|| std_huff_table(6));
                ci += 1;
                t
            };
            let t_fs = match huff_flags & 3 {
                0 => std_huff_table(6),
                1 => std_huff_table(7),
                _ => next_custom(),
            };
            let t_ds = match (huff_flags >> 2) & 3 {
                0 => std_huff_table(8),
                1 => std_huff_table(9),
                2 => std_huff_table(10),
                _ => next_custom(),
            };
            let t_dt = match (huff_flags >> 4) & 3 {
                0 => std_huff_table(11),
                1 => std_huff_table(12),
                2 => std_huff_table(13),
                _ => next_custom(),
            };

            let mut strip_t = t_dt.decode(&mut br).flatten().unwrap_or(0) * strips;
            let mut first_s = 0i32;
            let mut count = 0u32;
            while count < num_instances {
                strip_t += t_dt.decode(&mut br).flatten().unwrap_or(0) * strips;
                first_s += t_fs.decode(&mut br).flatten().unwrap_or(0);
                let mut cur_s = first_s;
                loop {
                    let cur_t = if strips == 1 {
                        0
                    } else {
                        br.read_bits(log_strips as u8).unwrap_or(0) as i32
                    };
                    let id = sym_codes.decode(&mut br).flatten().unwrap_or(0) as usize;
                    let sym = *syms.get(id).ok_or(MediaError::Invalid)?;
                    place_symbol(
                        &mut bmp,
                        sym,
                        &PlaceCfg {
                            cur_s,
                            t: strip_t + cur_t,
                            transposed,
                            ref_corner,
                            comb_op: sbcombop,
                        },
                        &mut cur_s,
                    );
                    count += 1;
                    if count >= num_instances {
                        break;
                    }
                    let Some(Some(ds)) = t_ds.decode(&mut br) else {
                        break;
                    };
                    cur_s += ds + ds_offset;
                }
            }
        }
        Ok((info, bmp))
    }

    fn decode_halftone_region(
        &self,
        refs: &[u32],
        d: &[u8],
    ) -> Result<(RegionInfo, Bitmap), MediaError> {
        let (info, rest) = parse_region_info(d).ok_or(MediaError::Invalid)?;
        if rest.len() < 21 {
            return Err(MediaError::Invalid);
        }
        let flags = rest[0];
        let hmmr = (flags & 1) != 0;
        let template = (flags >> 1) & 3;
        let comb_op = (flags >> 4) & 7;
        let def_px = (flags >> 7) & 1;
        let gw = u32be(rest, 1).ok_or(MediaError::Invalid)?;
        let gh = u32be(rest, 5).ok_or(MediaError::Invalid)?;
        let gx = u32be(rest, 9).ok_or(MediaError::Invalid)? as i32;
        let gy = u32be(rest, 13).ok_or(MediaError::Invalid)? as i32;
        let rx = i32::from(u16be(rest, 17).ok_or(MediaError::Invalid)? as i16);
        let ry = i32::from(u16be(rest, 19).ok_or(MediaError::Invalid)? as i16);

        let mut bmp = Bitmap::new(info.w, info.h, def_px)?;
        let pats = self.find_patterns(refs).ok_or(MediaError::Invalid)?;
        if pats.is_empty() || gw == 0 || gh == 0 {
            return Ok((info, bmp));
        }
        let bpp = (pats.len() - 1).next_power_of_two().trailing_zeros().max(1);
        let mut planes = Vec::with_capacity(bpp as usize);
        let data = &rest[21..];
        let at = if template <= 1 {
            [(3, -1), (-3, -1), (2, -2), (-2, -2)]
        } else {
            [(2, -1), (0, 0), (0, 0), (0, 0)]
        };
        if hmmr {
            // Sequential MMR planes
            for _ in 0..bpp {
                planes.push(decode_mmr(data, gw, gh)?);
            }
        } else {
            let mut mq = MqDecoder::new(data);
            let mut ctx = vec![
                0u8;
                match template {
                    0 => 65536,
                    1 => 8192,
                    _ => 1024,
                }
            ];
            for _ in 0..bpp {
                planes.push(decode_generic_arith(
                    &mut mq,
                    &mut ctx,
                    &GenericCfg {
                        w: gw,
                        h: gh,
                        template,
                        tpgdon: false,
                        at,
                    },
                )?);
            }
        }
        for mg in 0..gh {
            for ng in 0..gw {
                let mut val = 0usize;
                for p in (0..bpp as usize).rev() {
                    val = (val << 1) | usize::from(planes[p].get(ng as i32, mg as i32));
                }
                if let Some(pat) = pats.get(val) {
                    let px = (gx + mg as i32 * ry + ng as i32 * rx) >> 8;
                    let py = (gy + mg as i32 * rx - ng as i32 * ry) >> 8;
                    bmp.combine(pat, px, py, comb_op);
                }
            }
        }
        Ok((info, bmp))
    }
}

fn decode_export_flags(
    in_syms: &[&Bitmap],
    new_syms: &[Bitmap],
    num_ex: usize,
    mut read_run: impl FnMut(usize) -> Option<i32>,
) -> Result<Vec<Bitmap>, MediaError> {
    let total = in_syms.len() + new_syms.len();
    let mut exported = Vec::with_capacity(num_ex.min(total));
    let mut idx = 0usize;
    let mut flag = false;
    while idx < total {
        let Some(run) = read_run(idx) else {
            break;
        };
        let run = run.max(0) as usize;
        for _ in 0..run {
            if idx >= total {
                break;
            }
            if flag {
                if idx < in_syms.len() {
                    exported.push(in_syms[idx].clone());
                } else {
                    exported.push(new_syms[idx - in_syms.len()].clone());
                }
            }
            idx += 1;
        }
        flag = !flag;
    }
    if exported.is_empty() && num_ex == new_syms.len() {
        return Ok(new_syms.to_vec());
    }
    Ok(exported)
}

struct PlaceCfg {
    cur_s: i32,
    t: i32,
    transposed: bool,
    ref_corner: u16,
    comb_op: u8,
}

fn place_symbol(dst: &mut Bitmap, sym: &Bitmap, cfg: &PlaceCfg, next_s: &mut i32) {
    let wi = sym.w as i32;
    let hi = sym.h as i32;
    let (x, y) = if !cfg.transposed {
        let y = match cfg.ref_corner {
            0 | 2 => cfg.t - (hi - 1),
            _ => cfg.t,
        };
        *next_s = cfg.cur_s + (wi - 1);
        (cfg.cur_s, y)
    } else {
        let x = match cfg.ref_corner {
            0 | 1 => cfg.t,
            _ => cfg.t - (wi - 1),
        };
        *next_s = cfg.cur_s + (hi - 1);
        (x, cfg.cur_s)
    };
    dst.combine(sym, x, y, cfg.comb_op);
}

fn decode_huff_sym_id_table(
    br: &mut BitReader<'_>,
    num_syms: usize,
) -> Result<HuffTable, MediaError> {
    let b1 = std_huff_table(1);
    let mut run_lens = [0u8; 32];
    for slot in &mut run_lens {
        *slot = br.read_bits(4).ok_or(MediaError::Invalid)? as u8;
    }
    let mut r_lines = Vec::new();
    for (i, &l) in run_lens.iter().enumerate() {
        if l > 0 {
            r_lines.push(hl(i as i32, l, 0));
        }
    }
    let r_tab = HuffTable::build(&r_lines);
    let _ = b1;
    let mut sym_lines = Vec::with_capacity(num_syms);
    let mut idx = 0usize;
    while idx < num_syms {
        let code = r_tab.decode(br).ok_or(MediaError::Invalid)?.unwrap_or(0);
        match code {
            0..=31 => {
                sym_lines.push(hl(idx as i32, code as u8, 0));
                idx += 1;
            }
            32 => {
                let rep = 3 + br.read_bits(2).unwrap_or(0) as usize;
                let prev = sym_lines.last().map_or(0, |l| l.preflen);
                for _ in 0..rep {
                    if idx < num_syms {
                        sym_lines.push(hl(idx as i32, prev, 0));
                        idx += 1;
                    }
                }
            }
            33 => {
                let rep = 3 + br.read_bits(3).unwrap_or(0) as usize;
                idx += rep;
            }
            _ => {
                let rep = 11 + br.read_bits(7).unwrap_or(0) as usize;
                idx += rep;
            }
        }
    }
    br.align_byte();
    Ok(HuffTable::build(&sym_lines))
}

fn decode_pattern_dict(d: &[u8]) -> Result<Vec<Bitmap>, MediaError> {
    if d.len() < 7 {
        return Err(MediaError::Invalid);
    }
    let flags = d[0];
    let mmr = (flags & 1) != 0;
    let template = (flags >> 1) & 3;
    let pw = u32::from(d[1]);
    let ph = u32::from(d[2]);
    let gray_max = u32be(d, 3).ok_or(MediaError::Invalid)?;
    let n = gray_max.saturating_add(1).min(MAX_SYMBOLS as u32);
    let tot_w = pw.checked_mul(n).ok_or(MediaError::Limit)?;
    let body = &d[7..];
    let collective = if mmr {
        decode_mmr(body, tot_w, ph)?
    } else {
        let mut mq = MqDecoder::new(body);
        let mut ctx = vec![
            0u8;
            match template {
                0 => 65536,
                1 => 8192,
                _ => 1024,
            }
        ];
        let at = if template == 0 {
            [(pw as i8, 0), (-3, -1), (2, -2), (-2, -2)]
        } else {
            [(pw as i8, 0), (0, 0), (0, 0), (0, 0)]
        };
        decode_generic_arith(
            &mut mq,
            &mut ctx,
            &GenericCfg {
                w: tot_w,
                h: ph,
                template,
                tpgdon: false,
                at,
            },
        )?
    };
    let mut pats = Vec::with_capacity(n as usize);
    for i in 0..n {
        let mut p = Bitmap::new(pw, ph, 0)?;
        for y in 0..ph {
            for x in 0..pw {
                p.set(x, y, collective.get((i * pw + x) as i32, y as i32));
            }
        }
        pats.push(p);
    }
    Ok(pats)
}

fn parse_stream(doc: &mut DocState, mut data: &[u8]) -> Result<(), MediaError> {
    if data.starts_with(&FILE_SIG) {
        if data.len() < 9 {
            return Err(MediaError::Invalid);
        }
        let flags = data[8];
        let hdr_len = if flags & 2 != 0 { 9 } else { 13 };
        data = data.get(hdr_len..).ok_or(MediaError::Invalid)?;
    }

    let mut pos = 0usize;
    let mut seg_count = 0usize;
    while pos + 11 <= data.len() {
        seg_count += 1;
        if seg_count > MAX_SEGMENTS {
            return Err(MediaError::Limit);
        }
        let seg_num = u32be(data, pos).ok_or(MediaError::Invalid)?;
        let flags = data[pos + 4];
        let seg_type = flags & 0x3F;
        let page_assoc_4 = (flags & 0x40) != 0;
        let ref_byte = data[pos + 5];
        let short_cnt = ref_byte >> 5;
        let mut o = pos + 6;

        let ref_count = if short_cnt <= 4 {
            usize::from(short_cnt)
        } else if short_cnt == 7 {
            let word = u32be(data, pos + 5).ok_or(MediaError::Invalid)?;
            let cnt = (word & 0x1FFF_FFFF) as usize;
            let retention_bytes = (cnt + 1).div_ceil(8);
            o = pos + 5 + 4 + retention_bytes;
            cnt
        } else {
            return Err(MediaError::Invalid);
        };

        let ref_sz = if seg_num <= 256 {
            1usize
        } else if seg_num <= 65536 {
            2
        } else {
            4
        };
        let mut refs = Vec::with_capacity(ref_count.min(256));
        for _ in 0..ref_count {
            let r = match ref_sz {
                1 => u32::from(*data.get(o).ok_or(MediaError::Invalid)?),
                2 => u32::from(u16be(data, o).ok_or(MediaError::Invalid)?),
                _ => u32be(data, o).ok_or(MediaError::Invalid)?,
            };
            if refs.len() < 256 {
                refs.push(r);
            }
            o += ref_sz;
        }
        o += if page_assoc_4 { 4 } else { 1 };
        let data_len = u32be(data, o).ok_or(MediaError::Invalid)?;
        o += 4;

        let payload_len = if data_len == 0xFFFF_FFFF {
            data.len().saturating_sub(o)
        } else {
            data_len as usize
        };
        let payload = data
            .get(o..o.checked_add(payload_len).ok_or(MediaError::Invalid)?)
            .ok_or(MediaError::Invalid)?;

        doc.process_segment(seg_num, seg_type, &refs, payload)?;
        pos = o + payload_len;
        if seg_type == 51 || seg_type == 49 {
            break;
        }
    }
    Ok(())
}

/// Decode a JBIG2 stream (optionally preceded by a PDF `JBIG2Globals` stream) to an 8-bit grayscale PNG.
pub fn decode_to_png(bytes: &[u8], globals: Option<&[u8]>) -> Result<Vec<u8>, MediaError> {
    if bytes.is_empty() {
        return Err(MediaError::Invalid);
    }
    let mut doc = DocState::new();
    if let Some(g) = globals {
        if !g.is_empty() {
            parse_stream(&mut doc, g)?;
        }
    }
    parse_stream(&mut doc, bytes)?;

    let page = doc.page_bmp.ok_or(MediaError::Invalid)?;
    if page.w == 0 || page.h == 0 {
        return Err(MediaError::Invalid);
    }
    let row_len = 1 + page.w as usize;
    let mut rows = vec![0u8; row_len * page.h as usize];
    for y in 0..page.h as usize {
        let dst = &mut rows[y * row_len..(y + 1) * row_len];
        dst[0] = 0;
        let src = &page.data[y * page.w as usize..(y + 1) * page.w as usize];
        for (x, &bit) in src.iter().enumerate() {
            dst[1 + x] = if bit != 0 { 0x00 } else { 0xFF };
        }
    }
    Ok(png::encode(page.w, page.h, 0, &rows))
}

/// Decode a length-prefixed `JB2E` envelope (`"JB2E" + u32_le globals_len + globals + stream`) or raw JBIG2 bytes.
pub fn decode_envelope_to_png(bytes: &[u8]) -> Result<Vec<u8>, MediaError> {
    if bytes.starts_with(b"JB2E") && bytes.len() >= 8 {
        let glen = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
        let rest = bytes.get(8..).ok_or(MediaError::Invalid)?;
        let g = rest.get(..glen).ok_or(MediaError::Invalid)?;
        let stream = rest.get(glen..).ok_or(MediaError::Invalid)?;
        return decode_to_png(stream, if g.is_empty() { None } else { Some(g) });
    }
    decode_to_png(bytes, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seg_hdr(num: u32, seg_type: u8, refs: &[u32], page: u8, len: usize) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&num.to_be_bytes());
        v.push(seg_type & 0x3F);
        v.push(((refs.len() as u8) << 5) | 1);
        for &r in refs {
            v.push(r as u8);
        }
        v.push(page);
        v.extend_from_slice(&(len as u32).to_be_bytes());
        v
    }

    #[test]
    fn decodes_mmr_generic_region_to_png() {
        // 4x2 page, 4x2 MMR generic region:
        // row 0: V(0) -> all white (bit 1)
        // row 1: H(white=1, black=2) + V(0) -> 0, 1, 1, 0
        // bits: row0 = 1, row1 = 001 (H), white 1 = 000111, black 2 = 11, V(0) = 1 -> 1_001_000111_11_1
        // + EOFB 000000000001 -> padded: 1001_0001 = 0x91, 1111_1000 = 0xF8, 0x00, 0x10
        let mut stream = Vec::new();
        let mut page_info = Vec::new();
        page_info.extend_from_slice(&4u32.to_be_bytes());
        page_info.extend_from_slice(&2u32.to_be_bytes());
        page_info.extend_from_slice(&72u32.to_be_bytes());
        page_info.extend_from_slice(&72u32.to_be_bytes());
        page_info.push(0); // flags
        page_info.extend_from_slice(&0u16.to_be_bytes());
        stream.extend(seg_hdr(0, 48, &[], 1, page_info.len()));
        stream.extend(page_info);

        let mut gen = Vec::new();
        gen.extend_from_slice(&4u32.to_be_bytes());
        gen.extend_from_slice(&2u32.to_be_bytes());
        gen.extend_from_slice(&0u32.to_be_bytes());
        gen.extend_from_slice(&0u32.to_be_bytes());
        gen.push(4); // REPLACE
        gen.push(1); // MMR = 1
        gen.extend_from_slice(&[0x91, 0xF8, 0x00, 0x10]);
        stream.extend(seg_hdr(1, 38, &[], 1, gen.len()));
        stream.extend(gen);
        stream.extend(seg_hdr(2, 49, &[], 1, 0));

        let png_bytes = decode_to_png(&stream, None).unwrap();
        assert_eq!(
            &png_bytes[..8],
            &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]
        );
        assert_eq!(
            u32::from_be_bytes([png_bytes[16], png_bytes[17], png_bytes[18], png_bytes[19]]),
            4
        );
        assert_eq!(
            u32::from_be_bytes([png_bytes[20], png_bytes[21], png_bytes[22], png_bytes[23]]),
            2
        );
        assert_eq!(png_bytes[25], 0); // 8-bit grayscale
    }

    #[test]
    fn rejects_empty_and_oversized_page() {
        assert_eq!(decode_to_png(&[], None), Err(MediaError::Invalid));
        let mut page_info = Vec::new();
        page_info.extend_from_slice(&30_000u32.to_be_bytes());
        page_info.extend_from_slice(&10u32.to_be_bytes());
        page_info.extend_from_slice(&[0; 11]);
        let mut s = seg_hdr(0, 48, &[], 1, page_info.len());
        s.extend(page_info);
        assert_eq!(decode_to_png(&s, None), Err(MediaError::Limit));
    }
}
