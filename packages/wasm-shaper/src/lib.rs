//! Size-tuned text-shaping island exposed over a thin C ABI (linear-memory pointers).
//!
//! Fonts are copied into a 32-slot registry. Advances are `rustybuzz` glyph
//! `x_advance` values scaled by `font_size_pt * 100 / units_per_em` (1/100 pt).
//! A negative return is an error, so RTL runs report the absolute advance.
//!
//! Return codes: `>= 0` success, `-1` invalid or unknown font, `-2` registry full
//! ([`register_font`] only), `-3` advance overflow.

use std::cell::RefCell;

use rustybuzz::{Direction, Face, UnicodeBuffer};

const MAX_ALLOC: usize = 64 * 1024 * 1024;
const MAX_FONT_BYTES: usize = 4 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 1024 * 1024;
const MAX_FONTS: usize = 32;

struct FontSlot {
    bytes: Vec<u8>,
    face_index: u32,
}

struct Registry {
    slots: [Option<FontSlot>; MAX_FONTS],
}

impl Registry {
    fn new() -> Self {
        Self {
            slots: [const { None }; MAX_FONTS],
        }
    }
}

thread_local! {
    static REGISTRY: RefCell<Registry> = RefCell::new(Registry::new());
}

fn with_registry_mut<T>(f: impl FnOnce(&mut Registry) -> T) -> Option<T> {
    REGISTRY.with(|cell| {
        let mut reg = cell.try_borrow_mut().ok()?;
        Some(f(&mut reg))
    })
}

fn with_face<T>(font_id: u32, f: impl FnOnce(&Face<'_>) -> T) -> Option<T> {
    REGISTRY.with(|cell| {
        let reg = cell.try_borrow().ok()?;
        let idx = usize::try_from(font_id).ok()?;
        let slot = reg.slots.get(idx)?.as_ref()?;
        let face = Face::from_slice(&slot.bytes, slot.face_index)?;
        Some(f(&face))
    })
}

/// Borrow `len` bytes at `ptr`. An empty slice is returned for `len == 0`.
///
/// # Safety
/// When `len > 0`, `ptr` must be valid for reads of `len` bytes.
// SAFETY: private unsafe fn; callers uphold the `# Safety` contract above.
unsafe fn slice<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if len == 0 {
        return Some(&[]);
    }
    if ptr.is_null() || len > MAX_ALLOC {
        return None;
    }
    // SAFETY: non-null, bounded; caller guarantees validity for `len` bytes.
    Some(unsafe { core::slice::from_raw_parts(ptr, len) })
}

/// Write `value` as a little-endian `i32`. Alignment is not required.
///
/// # Safety
/// `ptr` must be non-null and valid for a 4-byte write.
// SAFETY: private unsafe fn; callers uphold the `# Safety` contract above.
unsafe fn write_i32(ptr: *mut i32, value: i32) -> bool {
    if ptr.is_null() {
        return false;
    }
    // SAFETY: caller guarantees 4 writable bytes; the store is unaligned.
    unsafe { ptr.write_unaligned(value) };
    true
}

fn text_direction(code: u32) -> Option<Direction> {
    match code {
        0 => Some(Direction::LeftToRight),
        1 => Some(Direction::RightToLeft),
        _ => None,
    }
}

fn scale_design(units: i64, font_size_pt_x100: u32, units_per_em: i32) -> Option<i32> {
    if units_per_em <= 0 {
        return None;
    }
    let scaled = units.checked_mul(i64::from(font_size_pt_x100))? / i64::from(units_per_em);
    i32::try_from(scaled).ok()
}

fn shape_buffer<'a>(face: &Face<'a>, dir: Direction, text: &str) -> rustybuzz::GlyphBuffer {
    let mut buffer = UnicodeBuffer::new();
    buffer.push_str(text);
    buffer.set_direction(dir);
    rustybuzz::shape(face, &[], buffer)
}

fn total_advance(positions: &[rustybuzz::GlyphPosition]) -> Option<i64> {
    let mut sum: i64 = 0;
    for pos in positions {
        sum = sum.checked_add(i64::from(pos.x_advance))?;
    }
    sum.checked_abs()
}

/// Allocate `len` zeroed bytes in linear memory. Returns null if `len` is 0 or above 64 MiB.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 || len > MAX_ALLOC {
        return core::ptr::null_mut();
    }
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast::<u8>()
}

/// Free a buffer from [`alloc`].
///
/// # Safety
/// `ptr` and `len` must be a pair previously returned by [`alloc`], freed once.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    // SAFETY: per contract, `ptr` came from `Box<[u8]>` of exactly `len` bytes.
    drop(unsafe { Box::from_raw(core::ptr::slice_from_raw_parts_mut(ptr, len)) });
}

/// Copy a validated TTF/OTF face into the registry.
///
/// Returns `font_id >= 0`, `-1` when the font is empty or corrupt, or `-2` when all 32 slots are used.
///
/// # Safety
/// `font_ptr` must be valid for reads of `font_len` bytes when `font_len > 0`.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn register_font(
    font_ptr: *const u8,
    font_len: usize,
    face_index: u32,
) -> i32 {
    if font_len == 0 || font_len > MAX_FONT_BYTES {
        return -1;
    }
    // SAFETY: forwarded caller contract; length is non-zero and capped.
    let Some(bytes) = (unsafe { slice(font_ptr, font_len) }) else {
        return -1;
    };
    if Face::from_slice(bytes, face_index).is_none() {
        return -1;
    }
    match with_registry_mut(|reg| {
        let idx = reg.slots.iter().position(|slot| slot.is_none())?;
        reg.slots[idx] = Some(FontSlot {
            bytes: bytes.to_vec(),
            face_index,
        });
        i32::try_from(idx).ok()
    }) {
        Some(Some(id)) => id,
        Some(None) => -2,
        None => -1,
    }
}

/// Drop a registered face. Returns `0`, or `-1` when `font_id` is not occupied.
#[no_mangle]
pub extern "C" fn unregister_font(font_id: u32) -> i32 {
    let Some(code) = with_registry_mut(|reg| {
        let Ok(idx) = usize::try_from(font_id) else {
            return -1;
        };
        let Some(slot) = reg.slots.get_mut(idx) else {
            return -1;
        };
        if slot.is_none() {
            return -1;
        }
        *slot = None;
        0
    }) else {
        return -1;
    };
    code
}

/// Write ascender, descender, and line gap in 1/100 pt, scaled by `units_per_em`.
///
/// Returns `0`, or `-1` on a bad font, size, or output pointer.
///
/// # Safety
/// Each output pointer must be valid for a 4-byte write. Alignment is not required.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn font_metrics_pt(
    font_id: u32,
    font_size_pt_x100: u32,
    out_asc_x100: *mut i32,
    out_desc_x100: *mut i32,
    out_line_gap_x100: *mut i32,
) -> i32 {
    if out_asc_x100.is_null() || out_desc_x100.is_null() || out_line_gap_x100.is_null() {
        return -1;
    }
    let Some(Some((asc, desc, gap))) = with_face(font_id, |face| {
        let upem = face.units_per_em();
        let asc = scale_design(i64::from(face.ascender()), font_size_pt_x100, upem)?;
        let desc = scale_design(i64::from(face.descender()), font_size_pt_x100, upem)?;
        let gap = scale_design(i64::from(face.line_gap()), font_size_pt_x100, upem)?;
        Some((asc, desc, gap))
    }) else {
        return -1;
    };
    // SAFETY: pointers were checked non-null; each receives one unaligned i32.
    let wrote = unsafe {
        write_i32(out_asc_x100, asc)
            && write_i32(out_desc_x100, desc)
            && write_i32(out_line_gap_x100, gap)
    };
    if wrote {
        0
    } else {
        -1
    }
}

/// Shape UTF-8 text and return the absolute advance in 1/100 pt.
///
/// `direction` is `0` for LTR and `1` for RTL. Returns a negative code on error.
///
/// # Safety
/// `text_ptr` must be valid for reads of `text_len` bytes when `text_len > 0`.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn measure_text_advance_x100(
    font_id: u32,
    font_size_pt_x100: u32,
    direction: u32,
    text_ptr: *const u8,
    text_len: usize,
) -> i32 {
    let Some(dir) = text_direction(direction) else {
        return -1;
    };
    if text_len > MAX_TEXT_BYTES {
        return -1;
    }
    // SAFETY: forwarded caller contract; length is capped.
    let Some(bytes) = (unsafe { slice(text_ptr, text_len) }) else {
        return -1;
    };
    let Ok(text) = core::str::from_utf8(bytes) else {
        return -1;
    };
    if text.is_empty() || font_size_pt_x100 == 0 {
        return if with_face(font_id, |_| ()).is_some() {
            0
        } else {
            -1
        };
    }
    let Some(advance) = with_face(font_id, |face| {
        let glyphs = shape_buffer(face, dir, text);
        let units = total_advance(glyphs.glyph_positions())?;
        scale_design(units, font_size_pt_x100, face.units_per_em())
    }) else {
        return -1;
    };
    advance.unwrap_or(-3)
}

/// Return the shaped glyph count (ligatures collapse, RTL still counts glyphs).
///
/// Returns a negative code on error.
///
/// # Safety
/// `text_ptr` must be valid for reads of `text_len` bytes when `text_len > 0`.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn shape_glyph_count(
    font_id: u32,
    direction: u32,
    text_ptr: *const u8,
    text_len: usize,
) -> i32 {
    let Some(dir) = text_direction(direction) else {
        return -1;
    };
    if text_len > MAX_TEXT_BYTES {
        return -1;
    }
    // SAFETY: forwarded caller contract; length is capped.
    let Some(bytes) = (unsafe { slice(text_ptr, text_len) }) else {
        return -1;
    };
    let Ok(text) = core::str::from_utf8(bytes) else {
        return -1;
    };
    if text.is_empty() {
        return if with_face(font_id, |_| ()).is_some() {
            0
        } else {
            -1
        };
    }
    let Some(count) = with_face(font_id, |face| {
        let glyphs = shape_buffer(face, dir, text);
        i32::try_from(glyphs.len()).ok()
    }) else {
        return -1;
    };
    count.unwrap_or(-1)
}

#[cfg(test)]
mod fixture;

#[cfg(test)]
mod tests {
    use super::*;

    fn reset() {
        REGISTRY.with(|cell| {
            if let Ok(mut reg) = cell.try_borrow_mut() {
                *reg = Registry::new();
            }
        });
    }

    fn register_slice(bytes: &[u8], face_index: u32) -> i32 {
        // SAFETY: `bytes` is a live slice; `register_font` only reads it.
        unsafe { register_font(bytes.as_ptr(), bytes.len(), face_index) }
    }

    fn register_fixture() -> i32 {
        register_slice(&crate::fixture::minimal_font(), 0)
    }

    fn advance_of(font_id: u32, dir: u32, text: &str) -> i32 {
        // SAFETY: `text` is live UTF-8; the export only reads those bytes.
        unsafe { measure_text_advance_x100(font_id, 1_000, dir, text.as_ptr(), text.len()) }
    }

    fn glyphs_of(font_id: u32, dir: u32, text: &str) -> i32 {
        // SAFETY: `text` is live UTF-8; the export only reads those bytes.
        unsafe { shape_glyph_count(font_id, dir, text.as_ptr(), text.len()) }
    }

    #[test]
    fn rejects_corrupt_font_and_bad_face_index() {
        reset();
        let junk = [0u8, 1, 2, 3, 4, 5, 6, 7];
        assert_eq!(register_slice(&junk, 0), -1);
        let font = crate::fixture::minimal_font();
        assert_eq!(register_slice(&font, 1), -1);
        assert!(rustybuzz::Face::from_slice(&font, 0).is_some());
    }

    #[test]
    fn metrics_and_advances_match_design_units() {
        reset();
        let id = register_fixture();
        assert!(id >= 0, "register failed: {id}");
        let font_id = id as u32;
        let mut asc = 0i32;
        let mut desc = 0i32;
        let mut gap = 0i32;
        // SAFETY: `asc`/`desc`/`gap` are live aligned i32 slots for this call.
        let code = unsafe { font_metrics_pt(font_id, 1_000, &mut asc, &mut desc, &mut gap) };
        assert_eq!(code, 0);
        assert_eq!((asc, desc, gap), (800, -200, 200));

        let advance = |text: &str, dir: u32| advance_of(font_id, dir, text);
        let glyphs = |text: &str, dir: u32| glyphs_of(font_id, dir, text);

        assert_eq!(advance("A", 0), 600);
        assert_eq!(advance(" ", 0), 300);
        assert_eq!(advance("f", 0), 600);
        assert_eq!(advance("i", 0), 600);
        assert_eq!(advance("fi", 0), 800, "fi ligature advance");
        assert!(advance("fi", 0) < advance("f", 0) + advance("i", 0));
        assert_eq!(glyphs("fi", 0), 1);
        assert_eq!(glyphs("if", 0), 2);
        assert_eq!(glyphs("ffi", 0), 2);
        assert_eq!(glyphs("ABC", 0), 3);
        assert_eq!(glyphs("ABC", 1), 3);
        assert_eq!(advance("ABC", 1), advance("ABC", 0));
        assert_eq!(advance("", 0), 0);
        assert_eq!(glyphs("", 0), 0);
        assert_eq!(advance("A", 2), -1);
        let bad = [0xffu8];
        // SAFETY: `bad` is a live one-byte slice; the export only reads it.
        let bad_advance = unsafe { measure_text_advance_x100(font_id, 1_000, 0, bad.as_ptr(), 1) };
        assert_eq!(bad_advance, -1);
    }

    #[test]
    fn rtl_clusters_are_visually_reversed() {
        reset();
        let id = register_fixture();
        assert!(id >= 0);
        let clusters = with_face(id as u32, |face| {
            let glyphs = shape_buffer(face, Direction::RightToLeft, "ABC");
            glyphs
                .glyph_infos()
                .iter()
                .map(|info| info.cluster)
                .collect::<Vec<_>>()
        });
        assert_eq!(clusters, Some(vec![2, 1, 0]));
        let liga = with_face(id as u32, |face| {
            let glyphs = shape_buffer(face, Direction::LeftToRight, "fi");
            glyphs
                .glyph_infos()
                .iter()
                .map(|info| info.glyph_id)
                .collect::<Vec<_>>()
        });
        assert_eq!(liga, Some(vec![u32::from(crate::fixture::FI_GLYPH)]));
    }

    #[test]
    fn registry_is_bounded_and_slots_are_reused() {
        reset();
        let font = crate::fixture::minimal_font();
        let mut ids = Vec::new();
        for _ in 0..MAX_FONTS {
            let id = register_slice(&font, 0);
            assert!(id >= 0, "register failed: {id}");
            ids.push(id);
        }
        assert_eq!(register_slice(&font, 0), -2);
        assert_eq!(unregister_font(ids[0] as u32), 0);
        assert_eq!(unregister_font(ids[0] as u32), -1);
        let reused = register_slice(&font, 0);
        assert_eq!(reused, ids[0]);
        assert_eq!(unregister_font(99), -1);
        for id in ids.iter().skip(1) {
            assert_eq!(unregister_font(*id as u32), 0);
        }
        assert_eq!(unregister_font(reused as u32), 0);
    }
}
