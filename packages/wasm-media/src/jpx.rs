//! JP2 / J2K (JPEG2000) container & codestream header probe.
//!
//! Full JPEG2000 decoding (Tier-2 packet/tag-tree parsing, Tier-1 MQ EBCOT bitplane decoder,
//! and 5/3 + 9/7 DWT) adds ~55 KB raw (~17.4 KB brotli) to `odv_wasm_media.wasm`, pushing the
//! binary to ~311.8 KB raw (over the 300 KB / 307,200 B raw budget). Therefore full JPX
//! decoding belongs in a dedicated lazy `packages/wasm-jpx` WASM island, while this module
//! provides bounded JP2 box / J2K `SIZ`+`COD` header probing without breaching the budget.

use crate::MediaError;
use core::fmt::Write;

const MAX_DIM: u32 = 16_384;
const MAX_COMPS: u16 = 16;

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

/// Parsed JP2/J2K codestream header metadata.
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
    /// Reversible 5/3 (`true`) vs irreversible 9/7 (`false`) wavelet, if `COD` marker is present.
    pub reversible: Option<bool>,
    /// Multi-component color transform (`RCT`/`ICT`) flag, if `COD` marker is present.
    pub mct: Option<bool>,
    /// Byte offset where the raw J2K codestream (`FF 4F FF 51`) begins.
    pub codestream_offset: usize,
    /// Whether input was wrapped in a JP2 box container (`true`) vs raw J2K (`false`).
    pub is_jp2_container: bool,
}

/// Returns `true` if `bytes` begins with a JP2 signature box or a J2K `SOC+SIZ` marker.
pub fn is_jpx_bytes(bytes: &[u8]) -> bool {
    (bytes.len() >= 12 && bytes[..8] == [0x00, 0x00, 0x00, 0x0C, 0x6A, 0x50, 0x20, 0x20])
        || (bytes.len() >= 4 && bytes[..4] == [0xFF, 0x4F, 0xFF, 0x51])
}

/// Locate the raw J2K codestream `(offset, slice, is_jp2_container)` inside a JP2 or J2K input.
pub fn locate_codestream(bytes: &[u8]) -> Result<(usize, &[u8], bool), MediaError> {
    if bytes.starts_with(&[0xFF, 0x4F, 0xFF, 0x51]) {
        return Ok((0, bytes, false));
    }
    if bytes.len() < 12 || bytes[..8] != [0x00, 0x00, 0x00, 0x0C, 0x6A, 0x50, 0x20, 0x20] {
        return Err(MediaError::Invalid);
    }
    let mut pos = 0usize;
    while pos + 8 <= bytes.len() {
        let lbox = u32be(bytes, pos).ok_or(MediaError::Invalid)?;
        let tbox = &bytes[pos + 4..pos + 8];
        let (hdr, box_end) = if lbox == 0 {
            (8usize, bytes.len())
        } else if lbox == 1 {
            if pos + 16 > bytes.len() {
                return Err(MediaError::Invalid);
            }
            let hi = u64::from(u32be(bytes, pos + 8).ok_or(MediaError::Invalid)?);
            let lo = u64::from(u32be(bytes, pos + 12).ok_or(MediaError::Invalid)?);
            let xl = usize::try_from((hi << 32) | lo).map_err(|_| MediaError::Limit)?;
            if xl < 16 || pos.checked_add(xl).is_none_or(|e| e > bytes.len()) {
                return Err(MediaError::Invalid);
            }
            (16, pos + xl)
        } else {
            let l = lbox as usize;
            if l < 8 || pos.checked_add(l).is_none_or(|e| e > bytes.len()) {
                return Err(MediaError::Invalid);
            }
            (8, pos + l)
        };
        if tbox == b"jp2c" {
            return Ok((pos + hdr, &bytes[pos + hdr..box_end], true));
        }
        pos = box_end;
    }
    Err(MediaError::Invalid)
}

/// Probe a JP2 or raw J2K codestream header without decoding wavelets or bitplanes.
pub fn probe_header(bytes: &[u8]) -> Result<JpxHeader, MediaError> {
    let (codestream_offset, cs, is_jp2_container) = locate_codestream(bytes)?;
    if !cs.starts_with(&[0xFF, 0x4F, 0xFF, 0x51]) {
        return Err(MediaError::Invalid);
    }
    let siz_len = usize::from(u16be(cs, 4).ok_or(MediaError::Invalid)?);
    if siz_len < 41 || 4 + siz_len > cs.len() {
        return Err(MediaError::Invalid);
    }
    let siz = &cs[6..4 + siz_len];
    let xsiz = u32be(siz, 2).ok_or(MediaError::Invalid)?;
    let ysiz = u32be(siz, 6).ok_or(MediaError::Invalid)?;
    let xosiz = u32be(siz, 10).ok_or(MediaError::Invalid)?;
    let yosiz = u32be(siz, 14).ok_or(MediaError::Invalid)?;
    let comps = u16be(siz, 34).ok_or(MediaError::Invalid)?;
    if comps == 0 || comps > MAX_COMPS || siz.len() < 36 + usize::from(comps) * 3 {
        return Err(MediaError::Invalid);
    }
    let width = xsiz.checked_sub(xosiz).ok_or(MediaError::Invalid)?;
    let height = ysiz.checked_sub(yosiz).ok_or(MediaError::Invalid)?;
    if width == 0 || height == 0 || width > MAX_DIM || height > MAX_DIM {
        return Err(MediaError::Limit);
    }
    let ssiz0 = siz[36];
    let bit_depth = (ssiz0 & 0x7F) + 1;
    let signed = (ssiz0 & 0x80) != 0;

    let mut reversible = None;
    let mut mct = None;
    let mut pos = 4 + siz_len;
    while pos + 4 <= cs.len() {
        let marker = u16be(cs, pos).ok_or(MediaError::Invalid)?;
        pos += 2;
        if marker == 0xFF90 || marker == 0xFFD9 || marker == 0xFF93 {
            break;
        }
        let len = usize::from(u16be(cs, pos).ok_or(MediaError::Invalid)?);
        if len < 2 || pos + len > cs.len() {
            break;
        }
        if marker == 0xFF52 && len >= 12 {
            let body = &cs[pos + 2..pos + len];
            mct = Some(body[4] != 0);
            reversible = Some((body[9] & 1) != 0);
            break;
        }
        pos += len;
    }

    Ok(JpxHeader {
        width,
        height,
        components: comps,
        bit_depth,
        signed,
        reversible,
        mct,
        codestream_offset,
        is_jp2_container,
    })
}

/// Probe a JP2/J2K stream and serialize [`JpxHeader`] as JSON.
pub fn probe_header_json(bytes: &[u8]) -> Result<Vec<u8>, MediaError> {
    let h = probe_header(bytes)?;
    let mut s = String::with_capacity(160);
    let rev = match h.reversible {
        Some(true) => "true",
        Some(false) => "false",
        None => "null",
    };
    let mct = match h.mct {
        Some(true) => "true",
        Some(false) => "false",
        None => "null",
    };
    let _ = write!(
        s,
        "{{\"width\":{},\"height\":{},\"components\":{},\"bitDepth\":{},\"signed\":{},\"reversible\":{},\"mct\":{},\"codestreamOffset\":{},\"isJp2Container\":{}}}",
        h.width,
        h.height,
        h.components,
        h.bit_depth,
        h.signed,
        rev,
        mct,
        h.codestream_offset,
        h.is_jp2_container
    );
    Ok(s.into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_j2k(w: u32, h: u32, comps: u16, rev: bool) -> Vec<u8> {
        let mut cs = Vec::new();
        cs.extend_from_slice(&[0xFF, 0x4F, 0xFF, 0x51]); // SOC + SIZ
        let siz_len = 38 + usize::from(comps) * 3;
        cs.extend_from_slice(&(siz_len as u16).to_be_bytes());
        cs.extend_from_slice(&0u16.to_be_bytes()); // Rsiz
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
            cs.extend_from_slice(&[7, 1, 1]); // 8-bit unsigned
        }
        cs.extend_from_slice(&[0xFF, 0x52]); // COD
        cs.extend_from_slice(&12u16.to_be_bytes());
        cs.extend_from_slice(&[0, 0, 0, 1, 1, 2, 2, 2, 0, u8::from(rev)]);
        cs.extend_from_slice(&[0xFF, 0xD9]);
        cs
    }

    #[test]
    fn probes_j2k_and_jp2_container() {
        let j2k = synthetic_j2k(640, 480, 3, true);
        let hdr = probe_header(&j2k).unwrap();
        assert_eq!(hdr.width, 640);
        assert_eq!(hdr.height, 480);
        assert_eq!(hdr.components, 3);
        assert_eq!(hdr.bit_depth, 8);
        assert_eq!(hdr.reversible, Some(true));
        assert_eq!(hdr.mct, Some(true));
        assert!(!hdr.is_jp2_container);
        assert_eq!(hdr.codestream_offset, 0);

        // Wrap in JP2 signature + jp2c box
        let mut jp2 = vec![
            0x00, 0x00, 0x00, 0x0C, b'j', b'P', b' ', b' ', 0x0D, 0x0A, 0x87, 0x0A,
        ];
        jp2.extend_from_slice(&((8 + j2k.len()) as u32).to_be_bytes());
        jp2.extend_from_slice(b"jp2c");
        jp2.extend_from_slice(&j2k);
        let hdr2 = probe_header(&jp2).unwrap();
        assert!(hdr2.is_jp2_container);
        assert_eq!(hdr2.codestream_offset, 20);
        assert_eq!(hdr2.width, 640);
        assert_eq!(hdr2.height, 480);
    }

    #[test]
    fn rejects_invalid_jpx() {
        assert_eq!(probe_header(&[]), Err(MediaError::Invalid));
        assert_eq!(probe_header(&[0; 16]), Err(MediaError::Invalid));
        assert_eq!(
            probe_header(&synthetic_j2k(30_000, 10, 1, false)),
            Err(MediaError::Limit)
        );
    }
}
