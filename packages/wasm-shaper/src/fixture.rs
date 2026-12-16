//! Minimal TrueType face: ASCII advances, `liga` (`fi`/`fl`/`ffi`/`ffl`/Arabic),
//! `kern` (`AV`), Hebrew/Arabic RTL glyphs, and CJK full-width glyphs.
//!
//! Design units (`unitsPerEm` 1000): ascender 800, descender -200, line gap 200.
//! Glyph 0 is `.notdef` (advance 500), glyph 1 is space (300), glyphs 2..=95 are
//! U+0021..=U+007E (advance 600), glyph 96..=99 are Latin ligatures (`fi`, `fl`, `ffi`, `ffl`),
//! glyphs 100..=103 are Hebrew, glyphs 104..=108 are Arabic + Lam-Alef ligature,
//! and glyphs 109..=110 are CJK (`中`, `文`, advance 1000).

pub const FI_GLYPH: u16 = 96;
pub const FL_GLYPH: u16 = 97;
pub const FFI_GLYPH: u16 = 98;
pub const FFL_GLYPH: u16 = 99;
pub const HEB_SHIN_GLYPH: u16 = 100;
pub const HEB_LAMED_GLYPH: u16 = 101;
pub const HEB_VAV_GLYPH: u16 = 102;
pub const HEB_FINAL_MEM_GLYPH: u16 = 103;
pub const ARAB_ALEF_GLYPH: u16 = 104;
pub const ARAB_BEH_GLYPH: u16 = 105;
pub const ARAB_LAM_GLYPH: u16 = 106;
pub const ARAB_MEEM_GLYPH: u16 = 107;
pub const ARAB_LAM_ALEF_GLYPH: u16 = 108;
pub const CJK_ZHONG_GLYPH: u16 = 109;
pub const CJK_WEN_GLYPH: u16 = 110;

const NUM_GLYPHS: u16 = 111;
const UPEM: u16 = 1000;
const ASCENDER: i16 = 800;
const DESCENDER: i16 = -200;
const LINE_GAP: i16 = 200;
const ADVANCE: u16 = 600;
const SPACE_ADVANCE: u16 = 300;
const NOTDEF_ADVANCE: u16 = 500;
const FI_ADVANCE: u16 = 800;
const FL_ADVANCE: u16 = 820;
const FFI_ADVANCE: u16 = 1100;
const FFL_ADVANCE: u16 = 1120;
const HEB_ADVANCE: u16 = 550;
const ARAB_ADVANCE: u16 = 500;
const ARAB_LAM_ALEF_ADVANCE: u16 = 650;
const CJK_ADVANCE: u16 = 1000;
pub const AV_KERN: i16 = -100;

struct Buf {
    bytes: Vec<u8>,
}

impl Buf {
    fn new() -> Self {
        Self { bytes: Vec::new() }
    }

    fn u16(&mut self, value: u16) {
        self.bytes.extend_from_slice(&value.to_be_bytes());
    }

    fn i16(&mut self, value: i16) {
        self.bytes.extend_from_slice(&value.to_be_bytes());
    }

    fn u32(&mut self, value: u32) {
        self.bytes.extend_from_slice(&value.to_be_bytes());
    }

    fn i64(&mut self, value: i64) {
        self.bytes.extend_from_slice(&value.to_be_bytes());
    }

    fn bytes(&mut self, data: &[u8]) {
        self.bytes.extend_from_slice(data);
    }
}

struct Table {
    tag: [u8; 4],
    data: Vec<u8>,
}

fn glyph_advance(gid: u16) -> u16 {
    match gid {
        0 => NOTDEF_ADVANCE,
        1 => SPACE_ADVANCE,
        FI_GLYPH => FI_ADVANCE,
        FL_GLYPH => FL_ADVANCE,
        FFI_GLYPH => FFI_ADVANCE,
        FFL_GLYPH => FFL_ADVANCE,
        HEB_SHIN_GLYPH..=HEB_FINAL_MEM_GLYPH => HEB_ADVANCE,
        ARAB_ALEF_GLYPH..=ARAB_MEEM_GLYPH => ARAB_ADVANCE,
        ARAB_LAM_ALEF_GLYPH => ARAB_LAM_ALEF_ADVANCE,
        CJK_ZHONG_GLYPH | CJK_WEN_GLYPH => CJK_ADVANCE,
        _ => ADVANCE,
    }
}

fn ascii_glyph(ch: u8) -> u16 {
    u16::from(ch - 0x1f)
}

fn f_glyph() -> u16 {
    ascii_glyph(b'f')
}

fn i_glyph() -> u16 {
    ascii_glyph(b'i')
}

fn l_glyph() -> u16 {
    ascii_glyph(b'l')
}

fn a_cap_glyph() -> u16 {
    ascii_glyph(b'A')
}

fn v_cap_glyph() -> u16 {
    ascii_glyph(b'V')
}

fn head_table() -> Vec<u8> {
    let mut b = Buf::new();
    b.u32(0x0001_0000);
    b.u32(0x0001_0000);
    b.u32(0);
    b.u32(0x5F0F_3CF5);
    b.u16(0);
    b.u16(UPEM);
    b.i64(0);
    b.i64(0);
    b.i16(0);
    b.i16(DESCENDER);
    b.i16(600);
    b.i16(ASCENDER);
    b.u16(0);
    b.u16(8);
    b.i16(2);
    b.i16(0);
    b.i16(0);
    b.bytes
}

fn hhea_table() -> Vec<u8> {
    let mut b = Buf::new();
    b.u32(0x0001_0000);
    b.i16(ASCENDER);
    b.i16(DESCENDER);
    b.i16(LINE_GAP);
    b.u16(ADVANCE);
    b.i16(0);
    b.i16(0);
    b.i16(600);
    b.i16(1);
    b.i16(0);
    b.i16(0);
    b.i16(0);
    b.i16(0);
    b.i16(0);
    b.i16(0);
    b.i16(0);
    b.u16(NUM_GLYPHS);
    b.bytes
}

fn maxp_table() -> Vec<u8> {
    let mut b = Buf::new();
    b.u32(0x0001_0000);
    b.u16(NUM_GLYPHS);
    b.u16(0);
    b.u16(0);
    b.u16(0);
    b.u16(0);
    b.u16(2);
    for _ in 0..8 {
        b.u16(0);
    }
    b.bytes
}

fn hmtx_table() -> Vec<u8> {
    let mut b = Buf::new();
    for gid in 0..NUM_GLYPHS {
        b.u16(glyph_advance(gid));
        b.i16(0);
    }
    b.bytes
}

fn loca_table() -> Vec<u8> {
    vec![0u8; usize::from(NUM_GLYPHS + 1) * 2]
}

fn cmap_table() -> Vec<u8> {
    // Sorted non-overlapping BMP ranges with contiguous GIDs.
    let segs: &[(u16, u16, i16)] = &[
        (0x0020, 0x007E, -31),
        (0x05D5, 0x05D5, HEB_VAV_GLYPH as i16 - 0x05D5),
        (0x05DC, 0x05DC, HEB_LAMED_GLYPH as i16 - 0x05DC),
        (0x05DD, 0x05DD, HEB_FINAL_MEM_GLYPH as i16 - 0x05DD),
        (0x05E9, 0x05E9, HEB_SHIN_GLYPH as i16 - 0x05E9),
        (0x0627, 0x0628, ARAB_ALEF_GLYPH as i16 - 0x0627),
        (0x0644, 0x0645, ARAB_LAM_GLYPH as i16 - 0x0644),
        (0x4E2D, 0x4E2D, CJK_ZHONG_GLYPH as i16 - 0x4E2D),
        (0x6587, 0x6587, CJK_WEN_GLYPH as i16 - 0x6587),
        (0xFFFF, 0xFFFF, 1),
    ];
    let seg_count = segs.len() as u16;
    let seg_count_x2 = seg_count * 2;
    let mut pow = 1u16;
    while pow * 2 <= seg_count {
        pow *= 2;
    }
    let search_range = pow * 2;
    let entry_selector = pow.trailing_zeros() as u16;
    let range_shift = seg_count_x2 - search_range;
    let sub_len = 16 + seg_count_x2 * 4;

    let mut b = Buf::new();
    b.u16(0);
    b.u16(1);
    b.u16(3);
    b.u16(1);
    b.u32(12);
    b.u16(4);
    b.u16(sub_len);
    b.u16(0);
    b.u16(seg_count_x2);
    b.u16(search_range);
    b.u16(entry_selector);
    b.u16(range_shift);
    for &(_, end, _) in segs {
        b.u16(end);
    }
    b.u16(0);
    for &(start, _, _) in segs {
        b.u16(start);
    }
    for &(_, _, delta) in segs {
        b.i16(delta);
    }
    for _ in segs {
        b.u16(0);
    }
    b.bytes
}

fn gsub_table() -> Vec<u8> {
    let mut b = Buf::new();
    // Header
    b.u16(1);
    b.u16(0);
    b.u16(10); // ScriptList
    b.u16(48); // FeatureList
    b.u16(62); // LookupList

    // ScriptList at 10 (length 38 -> ends at 48)
    b.u16(2);
    b.bytes(b"arab");
    b.u16(14);
    b.bytes(b"latn");
    b.u16(26);
    // arab ScriptTable at ScriptList+14 (12 bytes)
    b.u16(4);
    b.u16(0);
    b.u16(0);
    b.u16(0xFFFF);
    b.u16(1);
    b.u16(0);
    // latn ScriptTable at ScriptList+26 (12 bytes)
    b.u16(4);
    b.u16(0);
    b.u16(0);
    b.u16(0xFFFF);
    b.u16(1);
    b.u16(0);

    // FeatureList at 48 (length 14 -> ends at 62)
    b.u16(1);
    b.bytes(b"liga");
    b.u16(8);
    b.u16(0);
    b.u16(1);
    b.u16(0);

    // LookupList at 58
    b.u16(1);
    b.u16(4);
    // LookupTable at LookupList+4
    b.u16(4); // LigatureSubst
    b.u16(0);
    b.u16(1);
    b.u16(8);

    // LigatureSubstFormat1 at LookupTable+8
    b.u16(1);
    b.u16(10); // Coverage offset
    b.u16(2); // ligatureSetCount
    b.u16(18); // LigatureSet 0 (f_glyph)
    b.u16(56); // LigatureSet 1 (arab_lam)

    // CoverageFormat1 at +10 (8 bytes -> 10..18)
    b.u16(1);
    b.u16(2);
    b.u16(f_glyph());
    b.u16(ARAB_LAM_GLYPH);

    // LigatureSet 0 at +18 (38 bytes -> 18..56)
    b.u16(4);
    b.u16(10); // ffi
    b.u16(18); // ffl
    b.u16(26); // fi
    b.u16(32); // fl
               // ffi (8 bytes)
    b.u16(FFI_GLYPH);
    b.u16(3);
    b.u16(f_glyph());
    b.u16(i_glyph());
    // ffl (8 bytes)
    b.u16(FFL_GLYPH);
    b.u16(3);
    b.u16(f_glyph());
    b.u16(l_glyph());
    // fi (6 bytes)
    b.u16(FI_GLYPH);
    b.u16(2);
    b.u16(i_glyph());
    // fl (6 bytes)
    b.u16(FL_GLYPH);
    b.u16(2);
    b.u16(l_glyph());

    // LigatureSet 1 at +56 (arab_lam + arab_alef -> ARAB_LAM_ALEF_GLYPH)
    b.u16(1);
    b.u16(4);
    b.u16(ARAB_LAM_ALEF_GLYPH);
    b.u16(2);
    b.u16(ARAB_ALEF_GLYPH);

    b.bytes
}

fn gpos_table() -> Vec<u8> {
    let mut b = Buf::new();
    // Header
    b.u16(1);
    b.u16(0);
    b.u16(10);
    b.u16(30);
    b.u16(44);
    // ScriptList at 10 (20 bytes -> ends at 30)
    b.u16(1);
    b.bytes(b"latn");
    b.u16(8);
    b.u16(4);
    b.u16(0);
    b.u16(0);
    b.u16(0xFFFF);
    b.u16(1);
    b.u16(0);
    // FeatureList at 30 (14 bytes -> ends at 44)
    b.u16(1);
    b.bytes(b"kern");
    b.u16(8);
    b.u16(0);
    b.u16(1);
    b.u16(0);
    // LookupList at 44
    b.u16(1);
    b.u16(4);
    // LookupTable
    b.u16(2); // PairPos
    b.u16(0);
    b.u16(1);
    b.u16(8);
    // PairPosFormat1
    b.u16(1);
    b.u16(12); // Coverage offset
    b.u16(0x0004); // valueFormat1 = XAdvance
    b.u16(0); // valueFormat2 = none
    b.u16(1); // pairSetCount
    b.u16(18); // pairSetOffset[0]
               // CoverageFormat1 at +12 (6 bytes -> 12..18)
    b.u16(1);
    b.u16(1);
    b.u16(a_cap_glyph());
    // PairSet 0 at +18
    b.u16(1);
    b.u16(v_cap_glyph());
    b.i16(AV_KERN);
    b.bytes
}

fn search_header(count: u16) -> (u16, u16, u16) {
    let mut pow = 1u16;
    while pow.saturating_mul(2) <= count {
        pow *= 2;
    }
    let search = pow.saturating_mul(16);
    let entry = pow.trailing_zeros() as u16;
    let shift = count.saturating_mul(16).saturating_sub(search);
    (search, entry, shift)
}

fn pack_sfnt(mut tables: Vec<Table>) -> Vec<u8> {
    tables.sort_by_key(|table| table.tag);
    let count = u16::try_from(tables.len()).unwrap_or(0);
    let (search, entry, shift) = search_header(count);
    let header_len = 12 + tables.len() * 16;
    let mut cursor = header_len;
    let mut placed: Vec<(usize, &Table)> = Vec::new();
    for table in &tables {
        let pad = (4 - (cursor % 4)) % 4;
        cursor += pad;
        placed.push((cursor, table));
        cursor += table.data.len();
    }
    let mut out = Buf::new();
    out.u32(0x0001_0000);
    out.u16(count);
    out.u16(search);
    out.u16(entry);
    out.u16(shift);
    for (offset, table) in &placed {
        out.bytes(&table.tag);
        out.u32(0);
        out.u32(u32::try_from(*offset).unwrap_or(0));
        out.u32(u32::try_from(table.data.len()).unwrap_or(0));
    }
    let mut body = vec![0u8; cursor.saturating_sub(header_len)];
    for (offset, table) in &placed {
        let start = offset.saturating_sub(header_len);
        let end = start + table.data.len();
        if end <= body.len() {
            body[start..end].copy_from_slice(&table.data);
        }
    }
    out.bytes(&body);
    out.bytes
}

pub fn minimal_font() -> Vec<u8> {
    pack_sfnt(vec![
        Table {
            tag: *b"GPOS",
            data: gpos_table(),
        },
        Table {
            tag: *b"GSUB",
            data: gsub_table(),
        },
        Table {
            tag: *b"cmap",
            data: cmap_table(),
        },
        Table {
            tag: *b"glyf",
            data: Vec::new(),
        },
        Table {
            tag: *b"head",
            data: head_table(),
        },
        Table {
            tag: *b"hhea",
            data: hhea_table(),
        },
        Table {
            tag: *b"hmtx",
            data: hmtx_table(),
        },
        Table {
            tag: *b"loca",
            data: loca_table(),
        },
        Table {
            tag: *b"maxp",
            data: maxp_table(),
        },
    ])
}
