//! Minimal TrueType face: ASCII advances plus an `f`+`i` `liga` substitution.
//!
//! Design units (`unitsPerEm` 1000): ascender 800, descender -200, line gap 200.
//! Glyph 0 is `.notdef` (advance 500), glyph 1 is space (300), glyphs 2..=95 are
//! U+0021..=U+007E (advance 600), glyph 96 is the `fi` ligature (advance 800).

pub const FI_GLYPH: u16 = 96;

const NUM_GLYPHS: u16 = 97;
const UPEM: u16 = 1000;
const ASCENDER: i16 = 800;
const DESCENDER: i16 = -200;
const LINE_GAP: i16 = 200;
const ADVANCE: u16 = 600;
const SPACE_ADVANCE: u16 = 300;
const NOTDEF_ADVANCE: u16 = 500;
const FI_ADVANCE: u16 = 800;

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
    if gid == 0 {
        NOTDEF_ADVANCE
    } else if gid == 1 {
        SPACE_ADVANCE
    } else if gid == FI_GLYPH {
        FI_ADVANCE
    } else {
        ADVANCE
    }
}

fn f_glyph() -> u16 {
    u16::from(b'f' - 0x1f)
}

fn i_glyph() -> u16 {
    u16::from(b'i' - 0x1f)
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
    let mut b = Buf::new();
    b.u16(0);
    b.u16(1);
    b.u16(3);
    b.u16(1);
    b.u32(12);
    b.u16(4);
    b.u16(32);
    b.u16(0);
    b.u16(4);
    b.u16(4);
    b.u16(1);
    b.u16(0);
    b.u16(0x007E);
    b.u16(0xFFFF);
    b.u16(0);
    b.u16(0x0020);
    b.u16(0xFFFF);
    b.i16(-31);
    b.i16(1);
    b.u16(0);
    b.u16(0);
    b.bytes
}

fn gsub_table() -> Vec<u8> {
    let mut b = Buf::new();
    b.u16(1);
    b.u16(0);
    b.u16(10);
    b.u16(30);
    b.u16(44);
    b.u16(1);
    b.bytes(b"latn");
    b.u16(8);
    b.u16(4);
    b.u16(0);
    b.u16(0);
    b.u16(0xFFFF);
    b.u16(1);
    b.u16(0);
    b.u16(1);
    b.bytes(b"liga");
    b.u16(8);
    b.u16(0);
    b.u16(1);
    b.u16(0);
    b.u16(1);
    b.u16(4);
    b.u16(4);
    b.u16(0);
    b.u16(1);
    b.u16(8);
    b.u16(1);
    b.u16(8);
    b.u16(1);
    b.u16(14);
    b.u16(1);
    b.u16(1);
    b.u16(f_glyph());
    b.u16(1);
    b.u16(4);
    b.u16(FI_GLYPH);
    b.u16(2);
    b.u16(i_glyph());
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
