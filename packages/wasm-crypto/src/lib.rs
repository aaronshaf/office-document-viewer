//! Size-tuned crypto island exposed over a thin C ABI (linear-memory pointers).
//!
//! Return codes: `>= 0` success (byte count), `-1` invalid args, `-2` cipher/KDF
//! error, `-3` bad PKCS#7 padding, `-4` AEAD authentication failure.

mod ciphers;
mod cms;
mod kdf;

use core::cell::RefCell;

use ciphers::CipherError;

const MAX_ALLOC: usize = 64 * 1024 * 1024;

thread_local! {
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static STREAM: RefCell<Option<cms::CmsStreamVerifier>> = const { RefCell::new(None) };
}

/// Borrow `len` bytes at `ptr`; `None` if null (non-empty) or oversized.
///
/// # Safety
/// `ptr` must be valid for reads of `len` bytes when non-null and `len > 0`.
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
unsafe fn slice<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if len == 0 {
        return Some(&[]);
    }
    if ptr.is_null() || len > MAX_ALLOC || len > isize::MAX as usize {
        return None;
    }
    // SAFETY: non-null, bounded; caller guarantees validity for `len` bytes.
    Some(unsafe { core::slice::from_raw_parts(ptr, len) })
}

/// Mutably borrow `len` bytes at `ptr`; `None` if null or oversized.
///
/// # Safety
/// `ptr` must be valid for writes of `len` bytes, not aliased by other live slices.
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
unsafe fn slice_mut<'a>(ptr: *mut u8, len: usize) -> Option<&'a mut [u8]> {
    if ptr.is_null() || len == 0 || len > MAX_ALLOC {
        return None;
    }
    // SAFETY: non-null, bounded; caller guarantees exclusive validity for `len` bytes.
    Some(unsafe { core::slice::from_raw_parts_mut(ptr, len) })
}

fn code(e: CipherError) -> i32 {
    match e {
        CipherError::InvalidArgs => -1,
        CipherError::Cipher => -2,
        CipherError::Padding => -3,
        CipherError::Auth => -4,
    }
}

fn finish(r: Result<usize, CipherError>) -> i32 {
    match r {
        Ok(n) => i32::try_from(n).unwrap_or(-1),
        Err(e) => code(e),
    }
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

/// Argon2id KDF. Returns `out_len` or a negative code.
///
/// # Safety
/// All pointers must be valid for their lengths; `out` must not overlap inputs.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn derive_argon2id(
    pw_ptr: *const u8,
    pw_len: usize,
    salt_ptr: *const u8,
    salt_len: usize,
    iterations: u32,
    memory_kib: u32,
    lanes: u32,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    // SAFETY: forwarded caller contract.
    let (Some(pw), Some(salt), Some(out)) = (
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(pw_ptr, pw_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(salt_ptr, salt_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice_mut(out_ptr, out_len) },
    ) else {
        return -1;
    };
    if out_len > i32::MAX as usize {
        return -1;
    }
    match kdf::argon2id(pw, salt, iterations, memory_kib, lanes, out) {
        Ok(()) => out_len as i32,
        Err(()) => -2,
    }
}

/// PBKDF2-HMAC (`hash_id`: 1 SHA-1, 2 SHA-256, 3 SHA-512). Returns `out_len` or `-1`.
///
/// # Safety
/// All pointers must be valid for their lengths; `out` must not overlap inputs.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn derive_pbkdf2(
    hash_id: u32,
    pw_ptr: *const u8,
    pw_len: usize,
    salt_ptr: *const u8,
    salt_len: usize,
    iterations: u32,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    // SAFETY: forwarded caller contract.
    let (Some(pw), Some(salt), Some(out)) = (
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(pw_ptr, pw_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(salt_ptr, salt_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice_mut(out_ptr, out_len) },
    ) else {
        return -1;
    };
    if out_len > i32::MAX as usize {
        return -1;
    }
    match kdf::pbkdf2(hash_id, pw, salt, iterations, out) {
        Ok(()) => out_len as i32,
        Err(()) => -1,
    }
}

/// Blowfish-CFB decrypt. Returns `ct_len` or a negative code.
///
/// # Safety
/// All pointers must be valid for their lengths; `out` must not overlap inputs.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn decrypt_blowfish_cfb(
    key_ptr: *const u8,
    key_len: usize,
    iv_ptr: *const u8,
    iv_len: usize,
    ct_ptr: *const u8,
    ct_len: usize,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    // SAFETY: forwarded caller contract.
    let (Some(key), Some(iv), Some(ct), Some(out)) = (
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(key_ptr, key_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(iv_ptr, iv_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(ct_ptr, ct_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice_mut(out_ptr, out_len) },
    ) else {
        return -1;
    };
    finish(ciphers::blowfish_cfb_decrypt(key, iv, ct, out))
}

/// AES-256-CBC decrypt with optional PKCS#7 unpad. Returns plaintext length or a negative code.
///
/// # Safety
/// All pointers must be valid for their lengths; `out` must not overlap inputs.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn decrypt_aes256_cbc(
    key_ptr: *const u8,
    key_len: usize,
    iv_ptr: *const u8,
    iv_len: usize,
    ct_ptr: *const u8,
    ct_len: usize,
    unpad_pkcs7: u32,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    // SAFETY: forwarded caller contract.
    let (Some(key), Some(iv), Some(ct), Some(out)) = (
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(key_ptr, key_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(iv_ptr, iv_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(ct_ptr, ct_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice_mut(out_ptr, out_len) },
    ) else {
        return -1;
    };
    finish(ciphers::aes256_cbc_decrypt(
        key,
        iv,
        ct,
        unpad_pkcs7 != 0,
        out,
    ))
}

/// AES-256-GCM decrypt (`ct` = ciphertext || 16-byte tag). Returns plaintext length or negative code.
///
/// # Safety
/// All pointers must be valid for their lengths; `out` must not overlap inputs.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn decrypt_aes256_gcm(
    key_ptr: *const u8,
    key_len: usize,
    nonce_ptr: *const u8,
    nonce_len: usize,
    ct_ptr: *const u8,
    ct_len: usize,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    // SAFETY: forwarded caller contract.
    let (Some(key), Some(nonce), Some(ct)) = (
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(key_ptr, key_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(nonce_ptr, nonce_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(ct_ptr, ct_len) },
    ) else {
        return -1;
    };
    // Plaintext may legitimately be empty (ct_len == 16): out may then be null/0.
    let out: &mut [u8] = if ct_len == 16 {
        &mut []
    } else {
        // SAFETY: forwarded caller contract.
        let Some(o) = (unsafe { slice_mut(out_ptr, out_len) }) else {
            return -1;
        };
        o
    };
    finish(ciphers::aes256_gcm_decrypt(key, nonce, ct, out))
}

/// SHA-1 digest into `out` (20 bytes). Returns 20 or `-1`.
///
/// # Safety
/// All pointers must be valid for their lengths; `out` must not overlap input.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn sha1_hash(
    in_ptr: *const u8,
    in_len: usize,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    // SAFETY: forwarded caller contract.
    let (Some(data), Some(out)) = (unsafe { slice(in_ptr, in_len) }, unsafe {
        slice_mut(out_ptr, out_len)
    }) else {
        return -1;
    };
    let d = ciphers::sha1(data);
    if out.len() < d.len() {
        return -1;
    }
    out[..d.len()].copy_from_slice(&d);
    d.len() as i32
}

/// SHA-256 digest into `out` (32 bytes). Returns 32 or `-1`.
///
/// # Safety
/// All pointers must be valid for their lengths; `out` must not overlap input.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn sha256_hash(
    in_ptr: *const u8,
    in_len: usize,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    // SAFETY: forwarded caller contract.
    let (Some(data), Some(out)) = (unsafe { slice(in_ptr, in_len) }, unsafe {
        slice_mut(out_ptr, out_len)
    }) else {
        return -1;
    };
    let d = ciphers::sha256(data);
    if out.len() < d.len() {
        return -1;
    }
    out[..d.len()].copy_from_slice(&d);
    d.len() as i32
}

/// Pointer to the last JSON output (valid until the next call or [`free_last_output`]).
#[no_mangle]
pub extern "C" fn last_output_ptr() -> *const u8 {
    OUT.with(|o| o.borrow().as_ptr())
}

/// Byte length of the last JSON output.
#[no_mangle]
pub extern "C" fn last_output_len() -> usize {
    OUT.with(|o| o.borrow().len())
}

/// Release the last JSON output buffer.
#[no_mangle]
pub extern "C" fn free_last_output() {
    OUT.with(|o| *o.borrow_mut() = Vec::new());
}

fn store_out(bytes: Vec<u8>) -> i32 {
    OUT.with(|o| {
        let mut o = o.borrow_mut();
        *o = Vec::new();
        match i32::try_from(bytes.len()) {
            Ok(n) => {
                *o = bytes;
                n
            }
            Err(_) => -1,
        }
    })
}

/// Verify a PDF CMS `SignedData` signature over two `/ByteRange` slices and write compact JSON
/// to [`last_output_ptr`] / [`last_output_len`]. Returns JSON byte length or `-1` on invalid args.
///
/// # Safety
/// All non-empty pointer/length pairs must be valid for reads of their lengths.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn verify_pdf_cms_signature_json(
    cms_ptr: *const u8,
    cms_len: usize,
    part1_ptr: *const u8,
    part1_len: usize,
    part2_ptr: *const u8,
    part2_len: usize,
    byte_range_valid: u32,
) -> i32 {
    // SAFETY: forwarded caller contract.
    let (Some(cms_bytes), Some(part1), Some(part2)) = (
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(cms_ptr, cms_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(part1_ptr, part1_len) },
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { slice(part2_ptr, part2_len) },
    ) else {
        return -1;
    };
    let result = cms::verify_pdf_cms_signature(cms_bytes, part1, part2, byte_range_valid != 0);
    store_out(result.to_json_bytes())
}

/// Begin streaming CMS verification. Returns `1` if `/ByteRange` chunks are needed via
/// [`cms_stream_update`], `0` if verification result is already determined, or `-1` on invalid args.
///
/// # Safety
/// `cms_ptr` must be valid for reads of `cms_len` bytes when `cms_len > 0`.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn cms_stream_begin(
    cms_ptr: *const u8,
    cms_len: usize,
    byte_range_valid: u32,
) -> i32 {
    // SAFETY: forwarded caller contract.
    let Some(cms_bytes) = (unsafe { slice(cms_ptr, cms_len) }) else {
        return -1;
    };
    let verifier = cms::CmsStreamVerifier::begin(cms_bytes, byte_range_valid != 0);
    let needs_chunks = i32::from(verifier.needs_chunks());
    STREAM.with(|s| {
        *s.borrow_mut() = Some(verifier);
    });
    needs_chunks
}

/// Feed a `/ByteRange` chunk into the active streaming CMS verifier. Returns `0` or `-1`.
///
/// # Safety
/// `chunk_ptr` must be valid for reads of `chunk_len` bytes when `chunk_len > 0`.
#[no_mangle]
// SAFETY: exported unsafe fn; callers must uphold the `# Safety` contract above.
pub unsafe extern "C" fn cms_stream_update(chunk_ptr: *const u8, chunk_len: usize) -> i32 {
    // SAFETY: forwarded caller contract.
    let Some(chunk) = (unsafe { slice(chunk_ptr, chunk_len) }) else {
        return -1;
    };
    STREAM.with(|s| {
        let mut s = s.borrow_mut();
        match s.as_mut() {
            Some(v) => {
                v.update(chunk);
                0
            }
            None => -1,
        }
    })
}

/// Finalize the active streaming CMS verification and write compact JSON to
/// [`last_output_ptr`] / [`last_output_len`]. Returns JSON byte length or `-1`.
#[no_mangle]
pub extern "C" fn cms_stream_finish_json() -> i32 {
    let verifier = STREAM.with(|s| s.borrow_mut().take());
    let Some(v) = verifier else {
        return -1;
    };
    store_out(v.finish().to_json_bytes())
}

#[cfg(test)]
mod tests {
    // SAFETY (module-wide): every test passes pointers derived from live local
    // buffers with their exact lengths, or null with zero length.
    #![allow(clippy::undocumented_unsafe_blocks)]
    use super::*;
    use aes::Aes256;
    use aes_gcm::aead::{AeadInPlace, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use argon2::{Algorithm, Argon2, AssociatedData, Params, Version};
    use blowfish::Blowfish;
    use cbc::cipher::generic_array::GenericArray;
    use cbc::cipher::{BlockEncryptMut, KeyIvInit};
    use cfb_mode::BufEncryptor;

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    fn pbkdf2_hex(id: u32, pw: &[u8], salt: &[u8], c: u32, n: usize) -> String {
        let mut out = vec![0u8; n];
        // SAFETY: pointers are derived from live local buffers with exact lengths.
        let r = unsafe {
            derive_pbkdf2(
                id,
                pw.as_ptr(),
                pw.len(),
                salt.as_ptr(),
                salt.len(),
                c,
                out.as_mut_ptr(),
                n,
            )
        };
        assert_eq!(r, n as i32);
        hex(&out)
    }

    #[test]
    fn argon2id_rfc9106_vector() {
        let secret = [3u8; 8];
        let ctx = Argon2::new_with_secret(&secret, Algorithm::Argon2id, Version::V0x13, {
            let mut b = argon2::ParamsBuilder::new();
            b.m_cost(32).t_cost(3).p_cost(4).output_len(32);
            b.data(AssociatedData::new(&[4u8; 12]).unwrap());
            b.build().unwrap()
        })
        .unwrap();
        let mut out = [0u8; 32];
        ctx.hash_password_into(&[1u8; 32], &[2u8; 16], &mut out)
            .unwrap();
        assert_eq!(
            hex(&out),
            "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659"
        );
    }

    #[test]
    fn argon2id_abi_matches_and_errors() {
        let (pw, salt) = (b"password", b"somesalt1234");
        let mut a = [0u8; 32];
        // SAFETY: pointers are derived from live local buffers with exact lengths.
        let r = unsafe {
            derive_argon2id(
                pw.as_ptr(),
                pw.len(),
                salt.as_ptr(),
                salt.len(),
                2,
                64,
                2,
                a.as_mut_ptr(),
                32,
            )
        };
        assert_eq!(r, 32);
        let mut expect = [0u8; 32];
        Argon2::new(
            Algorithm::Argon2id,
            Version::V0x13,
            Params::new(64, 2, 2, Some(32)).unwrap(),
        )
        .hash_password_into(pw, salt, &mut expect)
        .unwrap();
        assert_eq!(a, expect);
        // salt too short -> Argon2 error
        // SAFETY: pointers are derived from live local buffers with exact lengths.
        let r = unsafe {
            derive_argon2id(
                pw.as_ptr(),
                pw.len(),
                salt.as_ptr(),
                2,
                2,
                64,
                2,
                a.as_mut_ptr(),
                32,
            )
        };
        assert_eq!(r, -2);
        // null out
        // SAFETY: pointers are derived from live local buffers with exact lengths.
        let r = unsafe {
            derive_argon2id(
                pw.as_ptr(),
                pw.len(),
                salt.as_ptr(),
                salt.len(),
                2,
                64,
                2,
                core::ptr::null_mut(),
                32,
            )
        };
        assert_eq!(r, -1);
    }

    #[test]
    fn pbkdf2_vectors() {
        assert_eq!(
            pbkdf2_hex(1, b"password", b"salt", 1, 20),
            "0c60c80f961f0e71f3a9b524af6012062fe037a6"
        );
        assert_eq!(
            pbkdf2_hex(1, b"password", b"salt", 2, 20),
            "ea6c014dc72d6f8ccd1ed92ace1d41f0d8de8957"
        );
        assert_eq!(
            pbkdf2_hex(2, b"password", b"salt", 1, 32),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        assert_eq!(
            pbkdf2_hex(3, b"password", b"salt", 1, 64),
            "867f70cf1ade02cff3752599a3a53dc4af34c7a669815ae5d513554e1c8cf252c02d470a285a0501bad999bfe943c08f050235d7d68b1da55e63f73b60a57fce"
        );
        let mut o = [0u8; 8];
        let r =
            // SAFETY: pointers are derived from live local buffers with exact lengths.
            unsafe { derive_pbkdf2(9, b"a".as_ptr(), 1, b"b".as_ptr(), 1, 1, o.as_mut_ptr(), 8) };
        assert_eq!(r, -1);
    }

    #[test]
    fn blowfish_cfb_roundtrip() {
        let key = [0x42u8; 16]; // Blowfish-128
        let iv = [7u8; 8];
        let pt: Vec<u8> = (0u8..37).collect(); // not a multiple of 8
        let mut ct = pt.clone();
        BufEncryptor::<Blowfish>::new_from_slices(&key, &iv)
            .unwrap()
            .encrypt(&mut ct);
        assert_ne!(ct, pt);
        let mut out = vec![0u8; ct.len()];
        // SAFETY: pointers are derived from live local buffers with exact lengths.
        let r = unsafe {
            decrypt_blowfish_cfb(
                key.as_ptr(),
                16,
                iv.as_ptr(),
                8,
                ct.as_ptr(),
                ct.len(),
                out.as_mut_ptr(),
                out.len(),
            )
        };
        assert_eq!(r, 37);
        assert_eq!(out, pt);
        // bad iv length
        // SAFETY: pointers are derived from live local buffers with exact lengths.
        let r = unsafe {
            decrypt_blowfish_cfb(
                key.as_ptr(),
                16,
                iv.as_ptr(),
                7,
                ct.as_ptr(),
                ct.len(),
                out.as_mut_ptr(),
                out.len(),
            )
        };
        assert_eq!(r, -1);
    }

    fn cbc_encrypt(key: &[u8; 32], iv: &[u8; 16], pt: &[u8]) -> Vec<u8> {
        let mut enc = cbc::Encryptor::<Aes256>::new_from_slices(key, iv).unwrap();
        let mut out = vec![0u8; pt.len()];
        let (sb, _) = pt.as_chunks::<16>();
        let (db, _) = out.as_chunks_mut::<16>();
        for (s, d) in sb.iter().zip(db.iter_mut()) {
            enc.encrypt_block_b2b_mut(GenericArray::from_slice(s), GenericArray::from_mut_slice(d));
        }
        out
    }

    fn cbc_dec(key: &[u8; 32], iv: &[u8; 16], ct: &[u8], unpad: u32) -> (i32, Vec<u8>) {
        let mut out = vec![0u8; ct.len()];
        // SAFETY: pointers are derived from live local buffers with exact lengths.
        let r = unsafe {
            decrypt_aes256_cbc(
                key.as_ptr(),
                32,
                iv.as_ptr(),
                16,
                ct.as_ptr(),
                ct.len(),
                unpad,
                out.as_mut_ptr(),
                out.len(),
            )
        };
        (r, out)
    }

    #[test]
    fn aes256_cbc_nist_and_padding() {
        let key: [u8; 32] = [
            0x60, 0x3d, 0xeb, 0x10, 0x15, 0xca, 0x71, 0xbe, 0x2b, 0x73, 0xae, 0xf0, 0x85, 0x7d,
            0x77, 0x81, 0x1f, 0x35, 0x2c, 0x07, 0x3b, 0x61, 0x08, 0xd7, 0x2d, 0x98, 0x10, 0xa3,
            0x09, 0x14, 0xdf, 0xf4,
        ];
        let iv: [u8; 16] = core::array::from_fn(|i| i as u8);
        let ct = [
            0xf5, 0x8c, 0x4c, 0x04, 0xd6, 0xe5, 0xf1, 0xba, 0x77, 0x9e, 0xab, 0xfb, 0x5f, 0x7b,
            0xfb, 0xd6,
        ];
        let (r, out) = cbc_dec(&key, &iv, &ct, 0);
        assert_eq!(r, 16);
        assert_eq!(hex(&out), "6bc1bee22e409f96e93d7e117393172a");

        // valid padding: 15 bytes + 0x01
        let mut pt = vec![0xAAu8; 15];
        pt.push(1);
        let (r, out) = cbc_dec(&key, &iv, &cbc_encrypt(&key, &iv, &pt), 1);
        assert_eq!(r, 15);
        assert_eq!(&out[..15], &pt[..15]);
        // full pad block
        let (r, _) = cbc_dec(&key, &iv, &cbc_encrypt(&key, &iv, &[16u8; 16]), 1);
        assert_eq!(r, 0);
        // invalid: pad byte 0, pad byte > 16, inconsistent tail
        for bad in [[0u8; 16], [17u8; 16]] {
            assert_eq!(cbc_dec(&key, &iv, &cbc_encrypt(&key, &iv, &bad), 1).0, -3);
        }
        let mut inc = [9u8; 16];
        inc[15] = 4;
        assert_eq!(cbc_dec(&key, &iv, &cbc_encrypt(&key, &iv, &inc), 1).0, -3);
        // bad length
        assert_eq!(cbc_dec(&key, &iv, &ct[..15], 0).0, -1);
    }

    #[test]
    fn aes256_gcm_valid_and_tampered() {
        let key = [0x11u8; 32];
        let nonce = [0x22u8; 12];
        let pt = b"hello gcm world!!x";
        let mut buf = pt.to_vec();
        let tag = Aes256Gcm::new_from_slice(&key)
            .unwrap()
            .encrypt_in_place_detached(Nonce::from_slice(&nonce), b"", &mut buf)
            .unwrap();
        buf.extend_from_slice(&tag);
        let run = |ct: &[u8]| {
            let mut out = vec![0u8; ct.len() - 16 + 1];
            // SAFETY: pointers are derived from live local buffers with exact lengths.
            let r = unsafe {
                decrypt_aes256_gcm(
                    key.as_ptr(),
                    32,
                    nonce.as_ptr(),
                    12,
                    ct.as_ptr(),
                    ct.len(),
                    out.as_mut_ptr(),
                    out.len(),
                )
            };
            (r, out)
        };
        let (r, out) = run(&buf);
        assert_eq!(r, pt.len() as i32);
        assert_eq!(&out[..pt.len()], pt);
        let mut bad = buf.clone();
        let last = bad.len() - 1;
        bad[last] ^= 1;
        assert_eq!(run(&bad).0, -4);
        let mut bad = buf.clone();
        bad[0] ^= 1;
        assert_eq!(run(&bad).0, -4);
    }

    #[test]
    fn sha_vectors() {
        let mut o = [0u8; 32];
        // SAFETY: pointers are derived from live local buffers with exact lengths.
        let r = unsafe { sha1_hash(b"abc".as_ptr(), 3, o.as_mut_ptr(), 20) };
        assert_eq!(r, 20);
        assert_eq!(hex(&o[..20]), "a9993e364706816aba3e25717850c26c9cd0d89d");
        // SAFETY: pointers are derived from live local buffers with exact lengths.
        let r = unsafe { sha256_hash(b"abc".as_ptr(), 3, o.as_mut_ptr(), 32) };
        assert_eq!(r, 32);
        assert_eq!(
            hex(&o),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            // SAFETY: pointers are derived from live local buffers with exact lengths.
            unsafe { sha256_hash(b"abc".as_ptr(), 3, o.as_mut_ptr(), 31) },
            -1
        );
        // empty input OK
        // SAFETY: pointers are derived from live local buffers with exact lengths.
        let r = unsafe { sha1_hash(core::ptr::null(), 0, o.as_mut_ptr(), 20) };
        assert_eq!(r, 20);
    }

    #[test]
    fn alloc_bounds() {
        assert!(alloc(0).is_null());
        assert!(alloc(MAX_ALLOC + 1).is_null());
        let p = alloc(64);
        assert!(!p.is_null());
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { dealloc(p, 64) };
        // SAFETY: pointer/length pairs come from the caller contract or live locals.
        unsafe { dealloc(core::ptr::null_mut(), 5) };
    }

    #[test]
    fn cms_abi_empty_and_streaming() {
        let r = unsafe {
            verify_pdf_cms_signature_json(
                core::ptr::null(),
                0,
                b"ab".as_ptr(),
                2,
                b"cd".as_ptr(),
                2,
                1,
            )
        };
        assert!(r > 0);
        assert_eq!(last_output_len(), r as usize);
        let ptr = last_output_ptr();
        let json =
            core::str::from_utf8(unsafe { core::slice::from_raw_parts(ptr, last_output_len()) })
                .unwrap();
        assert_eq!(json, "{\"cryptoStatus\":\"unsupported\"}");
        free_last_output();
        assert_eq!(last_output_len(), 0);

        // null non-zero cms_ptr -> -1
        assert_eq!(
            unsafe {
                verify_pdf_cms_signature_json(
                    core::ptr::null(),
                    4,
                    core::ptr::null(),
                    0,
                    core::ptr::null(),
                    0,
                    1,
                )
            },
            -1
        );

        // cms_stream_finish_json without begin -> -1
        assert_eq!(cms_stream_finish_json(), -1);
    }
}
