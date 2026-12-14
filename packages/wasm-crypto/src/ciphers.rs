//! Symmetric decryption primitives and hashes (safe Rust, no raw pointers).

use aes::Aes256;
use aes_gcm::aead::{AeadInPlace, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce, Tag};
use blowfish::Blowfish;
use cbc::cipher::generic_array::GenericArray;
use cbc::cipher::{BlockDecryptMut, KeyIvInit};
use cfb_mode::BufDecryptor;
use sha1::{Digest, Sha1};
use sha2::Sha256;

/// Failure kinds, mapped to negative C-ABI codes by the caller.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum CipherError {
    /// Bad key/IV/length arguments (-1).
    InvalidArgs,
    /// Cipher construction/decryption failure (-2).
    Cipher,
    /// Invalid PKCS#7 padding (-3).
    Padding,
    /// AEAD authentication failure (-4).
    Auth,
}

/// Blowfish-CFB (64-bit feedback) decrypt of `ct` into `out[..ct.len()]`.
pub fn blowfish_cfb_decrypt(
    key: &[u8],
    iv: &[u8],
    ct: &[u8],
    out: &mut [u8],
) -> Result<usize, CipherError> {
    if !(4..=56).contains(&key.len()) || iv.len() != 8 || out.len() < ct.len() {
        return Err(CipherError::InvalidArgs);
    }
    let dec =
        BufDecryptor::<Blowfish>::new_from_slices(key, iv).map_err(|_| CipherError::Cipher)?;
    let dst = out.get_mut(..ct.len()).ok_or(CipherError::InvalidArgs)?;
    dst.copy_from_slice(ct);
    let mut dec = dec;
    dec.decrypt(dst);
    Ok(ct.len())
}

/// AES-256-CBC decrypt; optional constant-ish-time PKCS#7 unpad. Returns plaintext length.
pub fn aes256_cbc_decrypt(
    key: &[u8],
    iv: &[u8],
    ct: &[u8],
    unpad: bool,
    out: &mut [u8],
) -> Result<usize, CipherError> {
    if key.len() != 32
        || iv.len() != 16
        || ct.is_empty()
        || !ct.len().is_multiple_of(16)
        || out.len() < ct.len()
    {
        return Err(CipherError::InvalidArgs);
    }
    let mut dec =
        cbc::Decryptor::<Aes256>::new_from_slices(key, iv).map_err(|_| CipherError::Cipher)?;
    let dst = out.get_mut(..ct.len()).ok_or(CipherError::InvalidArgs)?;
    let (src_blocks, _) = ct.as_chunks::<16>();
    let (dst_blocks, _) = dst.as_chunks_mut::<16>();
    for (src_blk, dst_blk) in src_blocks.iter().zip(dst_blocks.iter_mut()) {
        dec.decrypt_block_b2b_mut(
            GenericArray::from_slice(src_blk),
            GenericArray::from_mut_slice(dst_blk),
        );
    }
    if !unpad {
        return Ok(ct.len());
    }
    let pad = usize::from(*dst.last().ok_or(CipherError::Padding)?);
    // Accumulate without early exit on content.
    let mut bad = u8::from(pad == 0 || pad > 16);
    let start = ct.len().saturating_sub(16);
    let tail = dst.get(start..).ok_or(CipherError::Padding)?;
    for (i, b) in tail.iter().enumerate() {
        let in_pad = i >= 16 - pad.min(16);
        bad |= u8::from(in_pad && usize::from(*b) != pad);
    }
    if bad != 0 {
        return Err(CipherError::Padding);
    }
    Ok(ct.len() - pad)
}

/// AES-256-GCM decrypt of `ct = ciphertext || tag(16)`. Returns plaintext length.
pub fn aes256_gcm_decrypt(
    key: &[u8],
    nonce: &[u8],
    ct: &[u8],
    out: &mut [u8],
) -> Result<usize, CipherError> {
    if key.len() != 32 || nonce.len() != 12 || ct.len() < 16 {
        return Err(CipherError::InvalidArgs);
    }
    let n = ct.len() - 16;
    if out.len() < n {
        return Err(CipherError::InvalidArgs);
    }
    let (body, tag) = ct.split_at(n);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| CipherError::Cipher)?;
    let dst = out.get_mut(..n).ok_or(CipherError::InvalidArgs)?;
    dst.copy_from_slice(body);
    let res =
        cipher.decrypt_in_place_detached(Nonce::from_slice(nonce), b"", dst, Tag::from_slice(tag));
    if res.is_err() {
        dst.fill(0);
        return Err(CipherError::Auth);
    }
    Ok(n)
}

/// SHA-1 digest.
pub fn sha1(data: &[u8]) -> [u8; 20] {
    Sha1::digest(data).into()
}

/// SHA-256 digest.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}
