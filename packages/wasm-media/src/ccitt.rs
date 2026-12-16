//! Zero-dependency ITU-T T.4 / T.6 CCITTFaxDecode decoder (Group 3 1D/2D + Group 4)
//! emitting an 8-bit grayscale PNG.

use crate::{png, MediaError};

/// Flag bit 0: interpret `1` bits as black (`0x00`) and `0` bits as white (`0xFF`)?
/// Actually flips decoded polarity relative to normal white-run=`0xFF`, black-run=`0x00`:
/// when unset (`0`), white runs emit `0xFF` and black runs emit `0x00`;
/// when set (`1`), white runs emit `0x00` and black runs emit `0xFF`.
pub const FLAG_BLACK_IS_1: u32 = 1 << 0;
/// Flag bit 1: each encoded scanline is aligned to a byte boundary (`EncodedByteAlign`).
pub const FLAG_ENCODED_BYTE_ALIGN: u32 = 1 << 1;
/// Flag bit 2: an EOL bit pattern is required before each scanline (`EndOfLine`).
pub const FLAG_END_OF_LINE: u32 = 1 << 2;
/// Flag bit 3: disable `EndOfBlock` (when `0`, `EndOfBlock` is enabled per PDF defaults;
/// when set to `1`, RTC/EOFB is not expected and decoding runs for `rows` or until EOF).
pub const FLAG_NO_END_OF_BLOCK: u32 = 1 << 3;

const MAX_COLUMNS: u32 = 16_384;
const MAX_ROWS: u32 = 32_768;
const MAX_PIXELS: u64 = 32_000_000;

/// White run-length codes: `(pattern, bit_length, run_length)` per ITU-T T.4 Table 2/T.4.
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

/// Black run-length codes: `(pattern, bit_length, run_length)` per ITU-T T.4 Table 3/T.4.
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

struct BitReader<'a> {
    data: &'a [u8],
    bit_pos: usize,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit_pos: 0 }
    }

    fn remaining_bits(&self) -> usize {
        (self.data.len() * 8).saturating_sub(self.bit_pos)
    }

    #[inline]
    fn read_bit(&mut self) -> Option<u8> {
        let byte_idx = self.bit_pos >> 3;
        if byte_idx >= self.data.len() {
            return None;
        }
        let bit = (self.data[byte_idx] >> (7 - (self.bit_pos & 7))) & 1;
        self.bit_pos += 1;
        Some(bit)
    }

    /// Peek up to 13 bits, left-aligned into the low 13 bits of a `u16` (zero-padded on the right).
    #[inline]
    fn peek_13(&self) -> (u16, usize) {
        let rem = self.remaining_bits();
        if rem == 0 {
            return (0, 0);
        }
        let byte_idx = self.bit_pos >> 3;
        let bit_off = self.bit_pos & 7;
        let b0 = u32::from(self.data[byte_idx]);
        let b1 = self.data.get(byte_idx + 1).copied().map_or(0, u32::from);
        let b2 = self.data.get(byte_idx + 2).copied().map_or(0, u32::from);
        let w = (b0 << 16) | (b1 << 8) | b2;
        let bits13 = ((w >> (24 - 13 - bit_off)) & 0x1FFF) as u16;
        (bits13, rem.min(13))
    }

    #[inline]
    fn advance(&mut self, n: usize) {
        self.bit_pos += n;
    }

    fn align_byte(&mut self) {
        let rem = self.bit_pos & 7;
        if rem != 0 {
            self.bit_pos += 8 - rem;
        }
    }

    /// True if all remaining bits in the stream (typically trailing byte padding) are zero.
    fn trailing_zeros_only(&self) -> bool {
        let rem = self.remaining_bits();
        if rem == 0 {
            return true;
        }
        if rem >= 12 {
            return false;
        }
        let (bits, _) = self.peek_13();
        bits == 0
    }

    /// Consume an EOL code (`>= 11` zero bits followed by a `1` bit) if present at the cursor.
    fn try_consume_eol(&mut self) -> bool {
        let saved = self.bit_pos;
        let mut zeros = 0usize;
        while let Some(b) = self.read_bit() {
            if b == 0 {
                zeros += 1;
            } else {
                if zeros >= 11 {
                    return true;
                }
                break;
            }
        }
        self.bit_pos = saved;
        false
    }
}

fn build_lut(entries: &[(u16, u8, u16)]) -> Vec<u16> {
    let mut lut = vec![0u16; 8192];
    for &(pat, plen, val) in entries {
        let shift = 13 - usize::from(plen);
        let base = usize::from(pat) << shift;
        let count = 1usize << shift;
        let packed = (u16::from(plen) << 12) | val;
        for slot in &mut lut[base..base + count] {
            *slot = packed;
        }
    }
    lut
}

fn read_run(br: &mut BitReader<'_>, lut: &[u16], max_run: u32) -> Result<u32, MediaError> {
    let mut total = 0u32;
    loop {
        let (bits13, avail) = br.peek_13();
        let entry = lut[usize::from(bits13)];
        if entry == 0 {
            return Err(MediaError::Invalid);
        }
        let plen = usize::from(entry >> 12);
        if plen > avail {
            return Err(MediaError::Invalid);
        }
        br.advance(plen);
        let val = u32::from(entry & 0x0FFF);
        total = total.saturating_add(val);
        if total > max_run {
            return Err(MediaError::Invalid);
        }
        if val < 64 {
            return Ok(total);
        }
    }
}

fn find_b1_b2(ref_line: &[u8], a0: i32, cur_color: u8, w: i32) -> (i32, i32) {
    let start = if a0 < 0 { 0 } else { a0 + 1 };
    let mut b1 = w;
    if a0 < 0 && w > 0 && ref_line[0] != cur_color {
        b1 = 0;
    } else {
        let mut prev = if a0 < 0 { 0 } else { ref_line[a0 as usize] };
        let mut i = start;
        while i < w {
            let c = ref_line[i as usize];
            if c != prev && c != cur_color {
                b1 = i;
                break;
            }
            prev = c;
            i += 1;
        }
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

fn decode_1d_line(
    br: &mut BitReader<'_>,
    white_lut: &[u16],
    black_lut: &[u16],
    row: &mut [u8],
) -> Result<(), MediaError> {
    let w = row.len() as u32;
    let mut x = 0u32;
    let mut color = 0u8;
    while x < w {
        let lut = if color == 0 { white_lut } else { black_lut };
        let run = read_run(br, lut, w - x)?;
        let end = x + run;
        row[x as usize..end as usize].fill(color);
        x = end;
        color ^= 1;
    }
    Ok(())
}

enum Line2dOutcome {
    Done,
    Eofb,
}

fn decode_2d_line(
    br: &mut BitReader<'_>,
    white_lut: &[u16],
    black_lut: &[u16],
    ref_line: &[u8],
    row: &mut [u8],
    allow_eofb_at_start: bool,
) -> Result<Line2dOutcome, MediaError> {
    let wi = row.len() as i32;
    let mut a0: i32 = -1;
    let mut color: u8 = 0;

    while a0 < wi {
        let b1_bit = br.read_bit().ok_or(MediaError::Invalid)?;
        if b1_bit == 1 {
            // V(0)
            let (b1, _) = find_b1_b2(ref_line, a0, color, wi);
            if a0 >= 0 && b1 <= a0 {
                return Err(MediaError::Invalid);
            }
            let start = a0.max(0);
            row[start as usize..b1 as usize].fill(color);
            a0 = b1;
            color ^= 1;
            continue;
        }

        let b2_bit = br.read_bit().ok_or(MediaError::Invalid)?;
        if b2_bit == 1 {
            // VR(1) or VL(1)
            let dir = br.read_bit().ok_or(MediaError::Invalid)?;
            let (b1, _) = find_b1_b2(ref_line, a0, color, wi);
            let a1 = if dir == 1 { b1 + 1 } else { b1 - 1 };
            if a1 < 0 || a1 > wi || (a0 >= 0 && a1 <= a0) {
                return Err(MediaError::Invalid);
            }
            let start = a0.max(0);
            row[start as usize..a1 as usize].fill(color);
            a0 = a1;
            color ^= 1;
            continue;
        }

        let b3_bit = br.read_bit().ok_or(MediaError::Invalid)?;
        if b3_bit == 1 {
            // Horizontal: two run-lengths
            let start = a0.max(0);
            let rem = (wi - start) as u32;
            let (lut1, lut2) = if color == 0 {
                (white_lut, black_lut)
            } else {
                (black_lut, white_lut)
            };
            let r1 = read_run(br, lut1, rem)? as i32;
            let r2 = read_run(br, lut2, rem - r1 as u32)? as i32;
            if a0 >= 0 && r1 == 0 && r2 == 0 {
                return Err(MediaError::Invalid);
            }
            let a1 = start + r1;
            let a2 = a1 + r2;
            row[start as usize..a1 as usize].fill(color);
            row[a1 as usize..a2 as usize].fill(color ^ 1);
            a0 = a2;
            continue;
        }

        let b4_bit = br.read_bit().ok_or(MediaError::Invalid)?;
        if b4_bit == 1 {
            // Pass mode
            let (_, b2) = find_b1_b2(ref_line, a0, color, wi);
            if b2 <= a0 {
                return Err(MediaError::Invalid);
            }
            let start = a0.max(0);
            row[start as usize..b2 as usize].fill(color);
            a0 = b2;
            continue;
        }

        let b5_bit = br.read_bit().ok_or(MediaError::Invalid)?;
        if b5_bit == 1 {
            // VR(2) or VL(2)
            let dir = br.read_bit().ok_or(MediaError::Invalid)?;
            let (b1, _) = find_b1_b2(ref_line, a0, color, wi);
            let a1 = if dir == 1 { b1 + 2 } else { b1 - 2 };
            if a1 < 0 || a1 > wi || (a0 >= 0 && a1 <= a0) {
                return Err(MediaError::Invalid);
            }
            let start = a0.max(0);
            row[start as usize..a1 as usize].fill(color);
            a0 = a1;
            color ^= 1;
            continue;
        }

        let b6_bit = br.read_bit().ok_or(MediaError::Invalid)?;
        if b6_bit == 1 {
            // VR(3) or VL(3)
            let dir = br.read_bit().ok_or(MediaError::Invalid)?;
            let (b1, _) = find_b1_b2(ref_line, a0, color, wi);
            let a1 = if dir == 1 { b1 + 3 } else { b1 - 3 };
            if a1 < 0 || a1 > wi || (a0 >= 0 && a1 <= a0) {
                return Err(MediaError::Invalid);
            }
            let start = a0.max(0);
            row[start as usize..a1 as usize].fill(color);
            a0 = a1;
            color ^= 1;
            continue;
        }

        let b7_bit = br.read_bit().ok_or(MediaError::Invalid)?;
        if b7_bit == 1 {
            // 0000001: uncompressed mode extension (unsupported)
            return Err(MediaError::Invalid);
        }

        // 7 zero bits read so far. If at start of line in Group 4, check for EOL/EOFB (11+ zeros + 1).
        if allow_eofb_at_start && a0 == -1 {
            let mut zeros = 7usize;
            while let Some(b) = br.read_bit() {
                if b == 0 {
                    zeros += 1;
                } else if zeros >= 11 {
                    let _ = br.try_consume_eol();
                    return Ok(Line2dOutcome::Eofb);
                } else {
                    return Err(MediaError::Invalid);
                }
            }
        }
        return Err(MediaError::Invalid);
    }

    Ok(Line2dOutcome::Done)
}

/// Decode an ITU-T T.4 / T.6 CCITT fax stream into an 8-bit grayscale PNG.
///
/// - `k < 0`: Group 4 (T.6) pure 2D MMR.
/// - `k == 0`: Group 3 1D MH.
/// - `k > 0`: Group 3 2D MR.
/// - `flags`:
///   - bit 0 (`FLAG_BLACK_IS_1`): invert pixel polarity (`black_is_1`).
///   - bit 1 (`FLAG_ENCODED_BYTE_ALIGN`): byte-align each scanline (`encoded_byte_align`).
///   - bit 2 (`FLAG_END_OF_LINE`): require/expect EOL codes (`end_of_line`).
///   - bit 3 (`FLAG_NO_END_OF_BLOCK`): suppress `end_of_block` (default `end_of_block = true` when bit 3 is `0`).
/// - When `rows == 0`, row count is inferred up to RTC/EOFB or clean EOF (bounded by safety caps).
pub fn decode_ccitt_to_png(
    bytes: &[u8],
    columns: u32,
    rows: u32,
    k: i32,
    flags: u32,
) -> Result<Vec<u8>, MediaError> {
    if bytes.is_empty() || columns == 0 {
        return Err(MediaError::Invalid);
    }
    if columns > MAX_COLUMNS || rows > MAX_ROWS {
        return Err(MediaError::Limit);
    }
    if rows > 0 && u64::from(columns) * u64::from(rows) > MAX_PIXELS {
        return Err(MediaError::Limit);
    }

    let black_is_1 = (flags & FLAG_BLACK_IS_1) != 0;
    let byte_align = (flags & FLAG_ENCODED_BYTE_ALIGN) != 0;
    let end_of_line = (flags & FLAG_END_OF_LINE) != 0;
    let end_of_block = (flags & FLAG_NO_END_OF_BLOCK) == 0;

    let white_lut = build_lut(WHITE_RUNS);
    let black_lut = build_lut(BLACK_RUNS);

    let w = columns as usize;
    let mut br = BitReader::new(bytes);
    let mut ref_line = vec![0u8; w];
    let mut cur_line = vec![0u8; w];
    let mut pixels: Vec<u8> = if rows > 0 {
        Vec::with_capacity(w * rows as usize)
    } else {
        Vec::new()
    };

    let mut y = 0u32;
    loop {
        if rows > 0 && y >= rows {
            break;
        }
        if rows == 0 {
            if y >= MAX_ROWS || u64::from(columns) * u64::from(y + 1) > MAX_PIXELS {
                return Err(MediaError::Limit);
            }
            if br.trailing_zeros_only() {
                break;
            }
        } else if br.remaining_bits() == 0 {
            return Err(MediaError::Invalid);
        }

        cur_line.fill(0);

        if k < 0 {
            if byte_align && y > 0 {
                br.align_byte();
                if rows == 0 && br.trailing_zeros_only() {
                    break;
                }
            }
            match decode_2d_line(
                &mut br,
                &white_lut,
                &black_lut,
                &ref_line,
                &mut cur_line,
                end_of_block,
            )? {
                Line2dOutcome::Done => {}
                Line2dOutcome::Eofb => break,
            }
        } else if k == 0 {
            let had_eol = br.try_consume_eol();
            if had_eol {
                // Two consecutive EOLs indicate RTC (Return To Control).
                if end_of_block && br.try_consume_eol() {
                    while br.try_consume_eol() {}
                    break;
                }
            } else if end_of_line && y > 0 {
                return Err(MediaError::Invalid);
            } else if byte_align && y > 0 {
                br.align_byte();
                if rows == 0 && br.trailing_zeros_only() {
                    break;
                }
            }
            decode_1d_line(&mut br, &white_lut, &black_lut, &mut cur_line)?;
        } else {
            let had_eol = br.try_consume_eol();
            let is_1d = if had_eol {
                let tag = br.read_bit().ok_or(MediaError::Invalid)?;
                if tag == 1 && end_of_block && br.try_consume_eol() {
                    // Consume any remaining RTC (EOL + 1) codes.
                    while br.try_consume_eol() {
                        if br.read_bit() != Some(1) {
                            break;
                        }
                    }
                    break;
                }
                tag == 1
            } else if end_of_line && y > 0 {
                return Err(MediaError::Invalid);
            } else {
                if byte_align && y > 0 {
                    br.align_byte();
                    if rows == 0 && br.trailing_zeros_only() {
                        break;
                    }
                }
                (y as i32 % k) == 0
            };

            if is_1d {
                decode_1d_line(&mut br, &white_lut, &black_lut, &mut cur_line)?;
            } else {
                match decode_2d_line(
                    &mut br,
                    &white_lut,
                    &black_lut,
                    &ref_line,
                    &mut cur_line,
                    false,
                )? {
                    Line2dOutcome::Done => {}
                    Line2dOutcome::Eofb => break,
                }
            }
        }

        ref_line.copy_from_slice(&cur_line);
        pixels.extend_from_slice(&cur_line);
        y += 1;
    }

    let out_rows = if rows > 0 {
        // If EOFB/RTC ended early when rows > 0, pad remaining rows with white (0).
        while y < rows {
            pixels.resize(pixels.len() + w, 0);
            y += 1;
        }
        rows
    } else {
        if y == 0 {
            return Err(MediaError::Invalid);
        }
        y
    };

    let (white_px, black_px) = if black_is_1 {
        (0x00u8, 0xFFu8)
    } else {
        (0xFFu8, 0x00u8)
    };
    let row_stride = 1 + w;
    let mut png_rows = vec![0u8; row_stride * out_rows as usize];
    for r in 0..out_rows as usize {
        let dst = &mut png_rows[r * row_stride..(r + 1) * row_stride];
        dst[0] = 0;
        let src = &pixels[r * w..(r + 1) * w];
        for (x, &bit) in src.iter().enumerate() {
            dst[1 + x] = if bit != 0 { black_px } else { white_px };
        }
    }
    Ok(png::encode(columns, out_rows, 0, &png_rows))
}

/// Decode a `CCIT` envelope (`"CCIT" + u32_le columns + u32_le rows + i32_le k + u32_le flags + stream`)
/// into an 8-bit grayscale PNG.
pub fn decode_envelope_to_png(bytes: &[u8]) -> Result<Vec<u8>, MediaError> {
    if !bytes.starts_with(b"CCIT") || bytes.len() < 20 {
        return Err(MediaError::Invalid);
    }
    let columns = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let rows = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let k = i32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    let flags = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    decode_ccitt_to_png(&bytes[20..], columns, rows, k, flags)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct BitWriter {
        bytes: Vec<u8>,
        cur: u8,
        used: u8,
    }

    impl BitWriter {
        fn new() -> Self {
            Self {
                bytes: Vec::new(),
                cur: 0,
                used: 0,
            }
        }

        fn write_bits(&mut self, val: u32, len: u8) {
            for i in (0..len).rev() {
                let b = ((val >> i) & 1) as u8;
                self.cur = (self.cur << 1) | b;
                self.used += 1;
                if self.used == 8 {
                    self.bytes.push(self.cur);
                    self.cur = 0;
                    self.used = 0;
                }
            }
        }

        fn align_byte(&mut self) {
            if self.used > 0 {
                self.cur <<= 8 - self.used;
                self.bytes.push(self.cur);
                self.cur = 0;
                self.used = 0;
            }
        }

        fn finish(mut self) -> Vec<u8> {
            self.align_byte();
            self.bytes
        }
    }

    fn write_run(bw: &mut BitWriter, color: u8, mut len: u32) {
        let table = if color == 0 { WHITE_RUNS } else { BLACK_RUNS };
        while len >= 64 {
            let best = table
                .iter()
                .filter(|&&(_, _, v)| v >= 64 && u32::from(v) <= len)
                .max_by_key(|&&(_, _, v)| v)
                .unwrap();
            bw.write_bits(u32::from(best.0), best.1);
            len -= u32::from(best.2);
        }
        let term = table
            .iter()
            .find(|&&(_, _, v)| u32::from(v) == len)
            .unwrap();
        bw.write_bits(u32::from(term.0), term.1);
    }

    /// Parse raw grayscale pixel rows out of our PNG encoder output (zlib stored/deflate via miniz_oxide).
    fn decode_png_pixels(png_bytes: &[u8]) -> (u32, u32, Vec<u8>) {
        assert_eq!(&png_bytes[0..8], b"\x89PNG\r\n\x1a\n");
        let w = u32::from_be_bytes(png_bytes[16..20].try_into().unwrap());
        let h = u32::from_be_bytes(png_bytes[20..24].try_into().unwrap());
        assert_eq!(png_bytes[25], 0); // grayscale
        let mut pos = 8usize;
        let mut idat = Vec::new();
        while pos + 12 <= png_bytes.len() {
            let len = u32::from_be_bytes(png_bytes[pos..pos + 4].try_into().unwrap()) as usize;
            let kind = &png_bytes[pos + 4..pos + 8];
            let data = &png_bytes[pos + 8..pos + 8 + len];
            if kind == b"IDAT" {
                idat.extend_from_slice(data);
            }
            pos += 12 + len;
        }
        let raw = miniz_oxide::inflate::decompress_to_vec_zlib(&idat).unwrap();
        let stride = 1 + w as usize;
        let mut pixels = Vec::with_capacity(w as usize * h as usize);
        for r in 0..h as usize {
            pixels.extend_from_slice(&raw[r * stride + 1..(r + 1) * stride]);
        }
        (w, h, pixels)
    }

    #[test]
    fn huffman_luts_have_no_collisions() {
        for table in [WHITE_RUNS, BLACK_RUNS] {
            let mut lut = vec![0u16; 8192];
            for &(pat, plen, val) in table {
                let shift = 13 - usize::from(plen);
                let base = usize::from(pat) << shift;
                let count = 1usize << shift;
                let packed = (u16::from(plen) << 12) | val;
                for slot in &mut lut[base..base + count] {
                    assert_eq!(*slot, 0, "prefix collision for pattern {pat:#x}/{plen}");
                    *slot = packed;
                }
            }
        }
    }

    #[test]
    fn decodes_group4_mmr_with_eofb_and_row_inference() {
        // 8x3 image:
        // row 0: W W W W B B B B (H: W=4, B=4)
        // row 1: W W W W B B B B (V(0) -> a0=4, V(0) -> a0=8)
        // row 2: W W W B B B B B (VL(1) -> a0=3, V(0) -> a0=8)
        // EOFB: 0x001, 0x001 (12 bits each)
        let mut bw = BitWriter::new();
        // row 0: H(4W, 4B)
        bw.write_bits(0b001, 3);
        write_run(&mut bw, 0, 4);
        write_run(&mut bw, 1, 4);
        // row 1: V(0), V(0)
        bw.write_bits(0b1, 1);
        bw.write_bits(0b1, 1);
        // row 2: VL(1), V(0)
        bw.write_bits(0b010, 3);
        bw.write_bits(0b1, 1);
        // EOFB
        bw.write_bits(0x001, 12);
        bw.write_bits(0x001, 12);
        let data = bw.finish();

        // Explicit rows = 3
        let png = decode_ccitt_to_png(&data, 8, 3, -1, 0).unwrap();
        let (w, h, px) = decode_png_pixels(&png);
        assert_eq!((w, h), (8, 3));
        assert_eq!(
            px,
            vec![
                255, 255, 255, 255, 0, 0, 0, 0, // row 0
                255, 255, 255, 255, 0, 0, 0, 0, // row 1
                255, 255, 255, 0, 0, 0, 0, 0, // row 2
            ]
        );

        // Inferred rows (rows = 0)
        let png_inf = decode_ccitt_to_png(&data, 8, 0, -1, 0).unwrap();
        let (wi, hi, pxi) = decode_png_pixels(&png_inf);
        assert_eq!((wi, hi), (8, 3));
        assert_eq!(pxi, px);

        // BlackIs1 flips polarity
        let png_inv = decode_ccitt_to_png(&data, 8, 3, -1, FLAG_BLACK_IS_1).unwrap();
        let (_, _, px_inv) = decode_png_pixels(&png_inv);
        assert_eq!(px_inv, px.iter().map(|&v| 255 - v).collect::<Vec<_>>());
    }

    #[test]
    fn decodes_group3_1d_mh_with_eol_and_byte_align() {
        // 8x2 image:
        // row 0: B B B W W W W W (0W, 3B, 5W)
        // row 1: W W B B B B W W (2W, 4B, 2W)
        let mut bw = BitWriter::new();
        bw.write_bits(0x001, 12); // EOL
        write_run(&mut bw, 0, 0);
        write_run(&mut bw, 1, 3);
        write_run(&mut bw, 0, 5);
        bw.write_bits(0x001, 12); // EOL
        write_run(&mut bw, 0, 2);
        write_run(&mut bw, 1, 4);
        write_run(&mut bw, 0, 2);
        // RTC (6 EOLs)
        for _ in 0..6 {
            bw.write_bits(0x001, 12);
        }
        let data = bw.finish();

        let png = decode_ccitt_to_png(&data, 8, 0, 0, FLAG_END_OF_LINE).unwrap();
        let (w, h, px) = decode_png_pixels(&png);
        assert_eq!((w, h), (8, 2));
        assert_eq!(
            px,
            vec![
                0, 0, 0, 255, 255, 255, 255, 255, //
                255, 255, 0, 0, 0, 0, 255, 255, //
            ]
        );

        // EncodedByteAlign without EOL
        let mut bw_align = BitWriter::new();
        write_run(&mut bw_align, 0, 0);
        write_run(&mut bw_align, 1, 3);
        write_run(&mut bw_align, 0, 5);
        bw_align.align_byte();
        write_run(&mut bw_align, 0, 2);
        write_run(&mut bw_align, 1, 4);
        write_run(&mut bw_align, 0, 2);
        let data_align = bw_align.finish();

        let png_align = decode_ccitt_to_png(
            &data_align,
            8,
            2,
            0,
            FLAG_ENCODED_BYTE_ALIGN | FLAG_NO_END_OF_BLOCK,
        )
        .unwrap();
        let (_, _, px_align) = decode_png_pixels(&png_align);
        assert_eq!(px_align, px);
    }

    #[test]
    fn decodes_group3_2d_mr() {
        // 8x2 image with k = 2, EndOfLine = true:
        // Line 0: EOL + tag=1 (1D): 4W 4B
        // Line 1: EOL + tag=0 (2D): VR(1) -> a0=5 (5W), V(0) -> a0=8 (3B)
        // RTC: 6 x (EOL + 1)
        let mut bw = BitWriter::new();
        bw.write_bits(0x001, 12);
        bw.write_bits(1, 1);
        write_run(&mut bw, 0, 4);
        write_run(&mut bw, 1, 4);

        bw.write_bits(0x001, 12);
        bw.write_bits(0, 1);
        bw.write_bits(0b011, 3); // VR(1)
        bw.write_bits(0b1, 1); // V(0)

        for _ in 0..6 {
            bw.write_bits(0x001, 12);
            bw.write_bits(1, 1);
        }
        let data = bw.finish();

        let png = decode_ccitt_to_png(&data, 8, 0, 2, FLAG_END_OF_LINE).unwrap();
        let (w, h, px) = decode_png_pixels(&png);
        assert_eq!((w, h), (8, 2));
        assert_eq!(
            px,
            vec![
                255, 255, 255, 255, 0, 0, 0, 0, //
                255, 255, 255, 255, 255, 0, 0, 0, //
            ]
        );
    }

    #[test]
    fn decodes_wide_run_over_2560() {
        // 3000x1 all-black 1D line: 0W, 3000B (2560 + 384 + 56)
        let mut bw = BitWriter::new();
        write_run(&mut bw, 0, 0);
        write_run(&mut bw, 1, 3000);
        let data = bw.finish();

        let png = decode_ccitt_to_png(&data, 3000, 1, 0, FLAG_NO_END_OF_BLOCK).unwrap();
        let (w, h, px) = decode_png_pixels(&png);
        assert_eq!((w, h), (3000, 1));
        assert!(px.iter().all(|&p| p == 0));
    }

    #[test]
    fn rejects_invalid_and_oversized_inputs() {
        assert_eq!(
            decode_ccitt_to_png(&[], 8, 1, -1, 0),
            Err(MediaError::Invalid)
        );
        assert_eq!(
            decode_ccitt_to_png(&[0xFF], 0, 1, -1, 0),
            Err(MediaError::Invalid)
        );
        assert_eq!(
            decode_ccitt_to_png(&[0xFF], 16_385, 1, -1, 0),
            Err(MediaError::Limit)
        );
        assert_eq!(
            decode_ccitt_to_png(&[0xFF], 1, 32_769, -1, 0),
            Err(MediaError::Limit)
        );
        assert_eq!(
            decode_ccitt_to_png(&[0xFF], 2000, 20_000, -1, 0),
            Err(MediaError::Limit)
        );
        // Truncated 1D stream for explicit rows = 2
        let mut bw = BitWriter::new();
        write_run(&mut bw, 0, 8);
        let one_row = bw.finish();
        assert_eq!(
            decode_ccitt_to_png(&one_row, 8, 2, 0, FLAG_NO_END_OF_BLOCK),
            Err(MediaError::Invalid)
        );
        // Invalid envelope header
        assert_eq!(decode_envelope_to_png(b"BAD!"), Err(MediaError::Invalid));
    }

    #[test]
    fn decodes_group4_pass_and_vr_vl_2_3() {
        // 16x3 image:
        // row 0: 4W 6B 6W (H: 4W, 6B, H: 6W, 0B)
        // row 1: Pass over 6B (all 16W): P -> b2=10, then V(0) -> b1=16
        // row 2 (ref=all W): H(2W, 12B) + H(2W, 0B) -> 2W 12B 2W
        // row 3 (ref=2W 12B 2W): VR(2) (a0=4W), VL(3) (b1=14 -> a1=11B, then 5W via V(0) to 16)
        let mut bw = BitWriter::new();
        // row 0
        bw.write_bits(0b001, 3);
        write_run(&mut bw, 0, 4);
        write_run(&mut bw, 1, 6);
        bw.write_bits(0b001, 3);
        write_run(&mut bw, 0, 6);
        write_run(&mut bw, 1, 0);
        // row 1: P (0001) skips b1=4, b2=10 -> paints 0..10 white, a0=10, color=white; V(0) -> b1=16
        bw.write_bits(0b0001, 4);
        bw.write_bits(0b1, 1);
        // row 2: 2W, 12B, 2W
        bw.write_bits(0b001, 3);
        write_run(&mut bw, 0, 2);
        write_run(&mut bw, 1, 12);
        bw.write_bits(0b001, 3);
        write_run(&mut bw, 0, 2);
        write_run(&mut bw, 1, 0);
        // row 3: ref is 2W 12B 2W (b1=2, next b1=14).
        // VR(2): a1 = 2+2 = 4 (4W); VL(3): a1 = 14-3 = 11 (7B); V(0): b1=16 -> 5W
        bw.write_bits(0b000011, 6); // VR(2)
        bw.write_bits(0b0000010, 7); // VL(3)
        bw.write_bits(0b1, 1); // V(0)

        let data = bw.finish();
        let png = decode_ccitt_to_png(&data, 16, 4, -1, FLAG_NO_END_OF_BLOCK).unwrap();
        let (w, h, px) = decode_png_pixels(&png);
        assert_eq!((w, h), (16, 4));
        let row = |r: usize| -> Vec<u8> { px[r * 16..(r + 1) * 16].to_vec() };
        assert_eq!(row(0), [vec![255; 4], vec![0; 6], vec![255; 6]].concat());
        assert_eq!(row(1), vec![255; 16]);
        assert_eq!(row(2), [vec![255; 2], vec![0; 12], vec![255; 2]].concat());
        assert_eq!(row(3), [vec![255; 4], vec![0; 7], vec![255; 5]].concat());
    }
}
