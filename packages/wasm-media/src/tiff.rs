//! Bounded baseline TIFF decoder (first IFD) that re-encodes to PNG.

use crate::{png, MediaError};
use miniz_oxide::inflate::decompress_to_vec_zlib_with_limit;

const MAX_DIM: u32 = 8192;
const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_VALUES: u32 = 1 << 20;

#[derive(Clone, Copy)]
struct Rd<'a> {
    d: &'a [u8],
    le: bool,
}

impl Rd<'_> {
    fn u16(&self, o: usize) -> Option<u16> {
        let b = <[u8; 2]>::try_from(self.d.get(o..o.checked_add(2)?)?).ok()?;
        Some(if self.le {
            u16::from_le_bytes(b)
        } else {
            u16::from_be_bytes(b)
        })
    }

    fn u32(&self, o: usize) -> Option<u32> {
        let b = <[u8; 4]>::try_from(self.d.get(o..o.checked_add(4)?)?).ok()?;
        Some(if self.le {
            u32::from_le_bytes(b)
        } else {
            u32::from_be_bytes(b)
        })
    }

    /// Read the value array of the IFD entry at `e` as `u32`s.
    fn values(&self, e: usize) -> Option<Vec<u32>> {
        let typ = self.u16(e + 2)?;
        let count = self.u32(e + 4)?;
        let size: usize = match typ {
            1 | 2 | 6 | 7 => 1,
            3 | 8 => 2,
            4 | 9 => 4,
            _ => return None,
        };
        if count > MAX_VALUES {
            return None;
        }
        let total = size.checked_mul(count as usize)?;
        let base = if total <= 4 {
            e + 8
        } else {
            self.u32(e + 8)? as usize
        };
        let mut v = Vec::with_capacity(count as usize);
        for i in 0..count as usize {
            let o = base.checked_add(i * size)?;
            v.push(match size {
                1 => u32::from(*self.d.get(o)?),
                2 => u32::from(self.u16(o)?),
                _ => self.u32(o)?,
            });
        }
        Some(v)
    }
}

fn lzw_decode(src: &[u8], expect: usize) -> Result<Vec<u8>, MediaError> {
    const CLEAR: usize = 256;
    const EOI: usize = 257;
    const MAX_TABLE: usize = 4096;

    let mut out = Vec::with_capacity(expect);
    let mut table: Vec<(u16, u8)> = Vec::with_capacity(MAX_TABLE);
    let mut stack = Vec::with_capacity(256);
    let mut bit_buf: u32 = 0;
    let mut bit_cnt: u32 = 0;
    let mut pos: usize = 0;
    let mut code_size: u32 = 9;
    let mut prev: Option<usize> = None;

    let mut read_code = |width: u32| -> Option<usize> {
        while bit_cnt < width {
            let b = *src.get(pos)?;
            pos += 1;
            bit_buf = (bit_buf << 8) | u32::from(b);
            bit_cnt += 8;
        }
        bit_cnt -= width;
        Some(((bit_buf >> bit_cnt) & ((1u32 << width) - 1)) as usize)
    };

    let reset = |table: &mut Vec<(u16, u8)>, code_size: &mut u32, prev: &mut Option<usize>| {
        table.clear();
        for b in 0..=255u8 {
            table.push((u16::MAX, b));
        }
        table.push((u16::MAX, 0));
        table.push((u16::MAX, 0));
        *code_size = 9;
        *prev = None;
    };

    reset(&mut table, &mut code_size, &mut prev);

    while out.len() < expect {
        let Some(code) = read_code(code_size) else {
            break;
        };
        if code == EOI {
            break;
        }
        if code == CLEAR {
            reset(&mut table, &mut code_size, &mut prev);
            continue;
        }
        let first_byte = if code < table.len() {
            stack.clear();
            let mut cur = code;
            while cur != usize::from(u16::MAX) {
                let &(p, b) = table.get(cur).ok_or(MediaError::Invalid)?;
                stack.push(b);
                if stack.len() > MAX_TABLE {
                    return Err(MediaError::Invalid);
                }
                cur = usize::from(p);
            }
            let first = *stack.last().ok_or(MediaError::Invalid)?;
            out.extend(stack.iter().rev().copied());
            first
        } else if code == table.len() {
            let Some(pcode) = prev else {
                return Err(MediaError::Invalid);
            };
            stack.clear();
            let mut cur = pcode;
            while cur != usize::from(u16::MAX) {
                let &(p, b) = table.get(cur).ok_or(MediaError::Invalid)?;
                stack.push(b);
                if stack.len() > MAX_TABLE {
                    return Err(MediaError::Invalid);
                }
                cur = usize::from(p);
            }
            let first = *stack.last().ok_or(MediaError::Invalid)?;
            out.extend(stack.iter().rev().copied());
            out.push(first);
            first
        } else {
            return Err(MediaError::Invalid);
        };

        if let Some(pcode) = prev {
            if table.len() < MAX_TABLE {
                table.push((pcode as u16, first_byte));
                if matches!(table.len(), 511 | 1023 | 2047) && code_size < 12 {
                    code_size += 1;
                }
            }
        }
        prev = Some(code);
    }
    out.truncate(expect);
    Ok(out)
}

fn packbits(src: &[u8], expect: usize) -> Result<Vec<u8>, MediaError> {
    let mut out = Vec::with_capacity(expect);
    let mut i = 0;
    while out.len() < expect {
        let n = *src.get(i).ok_or(MediaError::Invalid)? as i8;
        i += 1;
        if n >= 0 {
            let len = n as usize + 1;
            out.extend_from_slice(src.get(i..i + len).ok_or(MediaError::Invalid)?);
            i += len;
        } else if n != -128 {
            let b = *src.get(i).ok_or(MediaError::Invalid)?;
            i += 1;
            out.resize(out.len() + (1 - i32::from(n)) as usize, b);
        }
    }
    out.truncate(expect);
    Ok(out)
}

/// Decode the first IFD of a baseline TIFF and encode it as an 8-bit PNG.
pub fn decode_to_png(data: &[u8]) -> Result<Vec<u8>, MediaError> {
    let le = match data.get(0..4) {
        Some(b"II*\0") => true,
        Some(b"MM\0*") => false,
        _ => return Err(MediaError::Invalid),
    };
    let rd = Rd { d: data, le };
    let ifd = rd.u32(4).ok_or(MediaError::Invalid)? as usize;
    let n = rd.u16(ifd).ok_or(MediaError::Invalid)? as usize;

    let (mut w, mut h) = (0u32, 0u32);
    let (mut comp, mut photo, mut spp, mut planar, mut pred) = (1u32, u32::MAX, 1u32, 1u32, 1u32);
    let mut rps = u32::MAX;
    let mut bps = vec![1u32];
    let (mut offs, mut cnts, mut cmap) = (Vec::new(), Vec::new(), Vec::new());
    for i in 0..n {
        let e = ifd + 2 + i * 12;
        let tag = rd.u16(e).ok_or(MediaError::Invalid)?;
        let Some(v) = rd.values(e) else { continue };
        let first = v.first().copied();
        match (tag, first) {
            (256, Some(x)) => w = x,
            (257, Some(x)) => h = x,
            (258, _) => bps = v,
            (259, Some(x)) => comp = x,
            (262, Some(x)) => photo = x,
            (273, _) => offs = v,
            (277, Some(x)) => spp = x,
            (278, Some(x)) => rps = x,
            (279, _) => cnts = v,
            (284, Some(x)) => planar = x,
            (317, Some(x)) => pred = x,
            (320, _) => cmap = v,
            _ => {}
        }
    }

    if w == 0 || h == 0 {
        return Err(MediaError::Invalid);
    }
    if w > MAX_DIM || h > MAX_DIM {
        return Err(MediaError::Limit);
    }
    if planar != 1 || !(1..=4).contains(&spp) {
        return Err(MediaError::Invalid);
    }
    let bits = *bps.first().ok_or(MediaError::Invalid)?;
    if !matches!(bits, 1 | 2 | 4 | 8 | 16)
        || bps.len() > 4
        || bps.iter().any(|&b| b != bits)
        || (bps.len() > 1 && bps.len() != spp as usize)
    {
        return Err(MediaError::Invalid);
    }
    let (out_ch, color_type): (usize, u8) = match (photo, spp) {
        (0 | 1, 1) => (1, 0),
        (0 | 1, 2) => (2, 4),
        (2, 3) => (3, 2),
        (2, 4) => (4, 6),
        (3, 1) if bits <= 8 && cmap.len() >= 3usize << bits => (3, 2),
        _ => return Err(MediaError::Invalid),
    };
    if !matches!(comp, 1 | 5 | 8 | 32773 | 32946) {
        return Err(MediaError::Invalid);
    }
    if pred != 1 && !(pred == 2 && bits == 8) {
        return Err(MediaError::Invalid);
    }
    let (wu, hu, spu) = (w as usize, h as usize, spp as usize);
    let row_bytes = (wu * spu * bits as usize).div_ceil(8);
    if wu * hu * out_ch > MAX_BYTES || row_bytes * hu > MAX_BYTES {
        return Err(MediaError::Limit);
    }
    let rps = rps.clamp(1, h) as usize;
    let strips = hu.div_ceil(rps);
    if offs.len() != strips || cnts.len() != strips {
        return Err(MediaError::Invalid);
    }

    let mut raw = Vec::with_capacity(row_bytes * hu);
    for (i, (&o, &c)) in offs.iter().zip(&cnts).enumerate() {
        let rows = rps.min(hu - i * rps);
        let exp = rows * row_bytes;
        let end = (o as usize)
            .checked_add(c as usize)
            .ok_or(MediaError::Invalid)?;
        let src = data.get(o as usize..end).ok_or(MediaError::Invalid)?;
        let strip = match comp {
            1 => src.to_vec(),
            5 => lzw_decode(src, exp)?,
            32773 => packbits(src, exp)?,
            _ => decompress_to_vec_zlib_with_limit(src, exp).map_err(|_| MediaError::Invalid)?,
        };
        let strip = strip.get(..exp).ok_or(MediaError::Invalid)?;
        let start = raw.len();
        raw.extend_from_slice(strip);
        if pred == 2 {
            for row in raw[start..].chunks_exact_mut(row_bytes) {
                for x in spu..row_bytes {
                    row[x] = row[x].wrapping_add(row[x - spu]);
                }
            }
        }
    }

    let sample = |row: &[u8], i: usize| -> u32 {
        match bits {
            8 => u32::from(row[i]),
            16 => u32::from(row[i * 2 + usize::from(le)]),
            _ => {
                let per = (8 / bits) as usize;
                let shift = 8 - bits * (i % per + 1) as u32;
                (u32::from(row[i / per]) >> shift) & ((1 << bits) - 1)
            }
        }
    };
    let max = if bits == 16 { 255 } else { (1u32 << bits) - 1 };
    let scale = |v: u32| (v * 255 / max) as u8;
    let ncol = 1usize << bits.min(8);
    let inv = photo == 0;
    let mut pix = Vec::with_capacity(hu * (wu * out_ch + 1));
    for row in raw.chunks_exact(row_bytes) {
        pix.push(0);
        for x in 0..wu {
            let b = x * spu;
            if photo == 3 {
                let idx = sample(row, b) as usize;
                for plane in 0..3 {
                    pix.push((cmap[plane * ncol + idx] >> 8) as u8);
                }
            } else {
                for s in 0..out_ch {
                    let v = scale(sample(row, b + s));
                    pix.push(if inv && s == 0 { 255 - v } else { v });
                }
            }
        }
    }
    Ok(png::encode(w, h, color_type, &pix))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiff(
        le: bool,
        (w, h): (u32, u32),
        comp: u16,
        photo: u16,
        bps: u16,
        spp: u16,
        strip: &[u8],
    ) -> Vec<u8> {
        let p16 = |v: u16| if le { v.to_le_bytes() } else { v.to_be_bytes() };
        let p32 = |v: u32| if le { v.to_le_bytes() } else { v.to_be_bytes() };
        let mut d = Vec::new();
        d.extend_from_slice(if le { b"II*\0" } else { b"MM\0*" });
        d.extend_from_slice(&p32(8));
        let entries: [(u16, u16, u32); 9] = [
            (256, 4, w),
            (257, 4, h),
            (258, 3, u32::from(bps) << if le { 0 } else { 16 }),
            (259, 3, u32::from(comp) << if le { 0 } else { 16 }),
            (262, 3, u32::from(photo) << if le { 0 } else { 16 }),
            (273, 4, 8 + 2 + 9 * 12 + 4),
            (277, 3, u32::from(spp) << if le { 0 } else { 16 }),
            (278, 4, h),
            (279, 4, strip.len() as u32),
        ];
        d.extend_from_slice(&p16(9));
        for (tag, typ, val) in entries {
            d.extend_from_slice(&p16(tag));
            d.extend_from_slice(&p16(typ));
            d.extend_from_slice(&p32(1));
            d.extend_from_slice(&if typ == 3 {
                let b = p32(0);
                let v = (val >> if le { 0 } else { 16 }) as u16;
                let mut o = b;
                o[..2].copy_from_slice(&p16(v));
                o
            } else {
                p32(val)
            });
        }
        d.extend_from_slice(&p32(0));
        d.extend_from_slice(strip);
        d
    }

    #[test]
    fn rgb_le_be() {
        for le in [true, false] {
            let t = tiff(le, (2, 1), 1, 2, 8, 3, &[255, 0, 0, 0, 255, 0]);
            let p = decode_to_png(&t).unwrap();
            assert_eq!(&p[..4], &[0x89, 0x50, 0x4E, 0x47]);
            assert_eq!(&p[16..24], &[0, 0, 0, 2, 0, 0, 0, 1]);
        }
    }

    #[test]
    fn packbits_roundtrip() {
        let t = tiff(true, (4, 1), 32773, 1, 8, 1, &[0xFD, 7, 0, 9]);
        assert!(decode_to_png(&t).is_ok());
    }

    #[test]
    fn lzw_roundtrip() {
        // 9-bit MSB-first codes: CLEAR(256), 7, 7, 258(=[7,7]), EOI(257) -> [7, 7, 7, 7]
        let codes: [u16; 5] = [256, 7, 7, 258, 257];
        let mut bits: u64 = 0;
        let mut cnt = 0u32;
        let mut strip = Vec::new();
        for c in codes {
            bits = (bits << 9) | u64::from(c);
            cnt += 9;
            while cnt >= 8 {
                cnt -= 8;
                strip.push(((bits >> cnt) & 0xFF) as u8);
            }
        }
        if cnt > 0 {
            strip.push(((bits << (8 - cnt)) & 0xFF) as u8);
        }
        let t = tiff(true, (4, 1), 5, 1, 8, 1, &strip);
        let p = decode_to_png(&t).unwrap();
        assert_eq!(&p[..4], &[0x89, 0x50, 0x4E, 0x47]);
        assert_eq!(&p[16..24], &[0, 0, 0, 4, 0, 0, 0, 1]);
    }

    #[test]
    fn rejects_truncated_and_huge() {
        let t = tiff(true, (2, 1), 1, 2, 8, 3, &[1, 2, 3, 4, 5, 6]);
        assert!(decode_to_png(&t[..t.len() - 3]).is_err());
        let big = tiff(true, (9000, 1), 1, 2, 8, 3, &[0; 6]);
        assert_eq!(decode_to_png(&big), Err(MediaError::Limit));
    }
}
