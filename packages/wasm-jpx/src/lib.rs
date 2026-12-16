//! Size-tuned, zero-dependency JPEG2000 (JP2 / J2K) to PNG decoder over a thin C ABI.
//!
//! Return codes: `>= 0` success (output byte length, read via
//! [`last_output_ptr`] / [`last_output_len`]), `-1` invalid args, `-2`
//! unsupported or corrupt input, `-3` dimension / memory cap exceeded.

pub mod jpx;
pub mod png;

use std::cell::RefCell;

const MAX_ALLOC: usize = 64 * 1024 * 1024;

/// Decode failure classes for JPEG2000 decoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JpxError {
    /// Unsupported or corrupt input.
    Invalid,
    /// Dimension, tile, or memory cap exceeded.
    Limit,
}

thread_local! {
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Borrow `len` bytes at `ptr`; `None` if null, empty or oversized.
///
/// # Safety
/// `ptr` must be valid for reads of `len` bytes.
// SAFETY: private unsafe fn; callers uphold the `# Safety` contract above.
unsafe fn slice<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if ptr.is_null() || len == 0 || len > MAX_ALLOC {
        return None;
    }
    // SAFETY: non-null, bounded; caller guarantees validity for `len` bytes.
    Some(unsafe { core::slice::from_raw_parts(ptr, len) })
}

type Decoder = fn(&[u8]) -> Result<Vec<u8>, JpxError>;

fn run(input: Option<&[u8]>, f: Decoder) -> i32 {
    let Some(input) = input else { return -1 };
    let result = f(input).map_err(|e| match e {
        JpxError::Invalid => -2,
        JpxError::Limit => -3,
    });
    OUT.with(|o| {
        let mut o = o.borrow_mut();
        *o = Vec::new();
        match result {
            Ok(v) => match i32::try_from(v.len()) {
                Ok(n) => {
                    *o = v;
                    n
                }
                Err(_) => -3,
            },
            Err(code) => code,
        }
    })
}

/// Allocate `len` zeroed bytes in linear memory; null if `len` is 0 or > 64 MiB.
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
/// `ptr`/`len` must be exactly a pair returned by/passed to [`alloc`], freed once.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    // SAFETY: per contract, ptr came from Box<[u8]> of exactly `len` bytes.
    drop(unsafe { Box::from_raw(core::ptr::slice_from_raw_parts_mut(ptr, len)) });
}

/// Pointer to the last successful decode output (valid until the next decode/free).
#[no_mangle]
pub extern "C" fn last_output_ptr() -> *const u8 {
    OUT.with(|o| o.borrow().as_ptr())
}

/// Byte length of the last successful decode output.
#[no_mangle]
pub extern "C" fn last_output_len() -> usize {
    OUT.with(|o| o.borrow().len())
}

/// Release the last decode output.
#[no_mangle]
pub extern "C" fn free_last_output() {
    OUT.with(|o| *o.borrow_mut() = Vec::new());
}

/// Decode a JP2 or J2K stream at `in_ptr` to PNG; returns PNG length (or a negative error).
///
/// # Safety
/// `in_ptr` must be valid for reads of `in_len` bytes.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn decode_jpx_to_png(in_ptr: *const u8, in_len: usize) -> i32 {
    // SAFETY: forwarded caller contract.
    run(unsafe { slice(in_ptr, in_len) }, jpx::decode_to_png)
}

/// Probe a JP2 / J2K stream at `in_ptr` and emit JSON header metadata; returns UTF-8 length (or a negative error).
///
/// # Safety
/// `in_ptr` must be valid for reads of `in_len` bytes.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn probe_jpx_header_json(in_ptr: *const u8, in_len: usize) -> i32 {
    // SAFETY: forwarded caller contract.
    run(unsafe { slice(in_ptr, in_len) }, jpx::probe_header_json)
}
