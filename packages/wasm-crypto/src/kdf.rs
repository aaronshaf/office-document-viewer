//! Key derivation functions: Argon2id and PBKDF2 (HMAC-SHA1/256/512).

use argon2::{Algorithm, Argon2, Params, Version};
use hmac::Hmac;
use sha1::Sha1;
use sha2::{Sha256, Sha512};

/// Derive `out.len()` bytes with Argon2id (v1.3). `Err(())` on invalid parameters or failure.
pub fn argon2id(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    memory_kib: u32,
    lanes: u32,
    out: &mut [u8],
) -> Result<(), ()> {
    let params = Params::new(memory_kib, iterations, lanes, Some(out.len())).map_err(|_| ())?;
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password, salt, out)
        .map_err(|_| ())
}

/// PBKDF2 with `hash_id` 1 = SHA-1, 2 = SHA-256, 3 = SHA-512. `Err(())` on unknown hash.
pub fn pbkdf2(
    hash_id: u32,
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    out: &mut [u8],
) -> Result<(), ()> {
    if iterations == 0 {
        return Err(());
    }
    match hash_id {
        1 => ::pbkdf2::pbkdf2::<Hmac<Sha1>>(password, salt, iterations, out).map_err(|_| ()),
        2 => ::pbkdf2::pbkdf2::<Hmac<Sha256>>(password, salt, iterations, out).map_err(|_| ()),
        3 => ::pbkdf2::pbkdf2::<Hmac<Sha512>>(password, salt, iterations, out).map_err(|_| ()),
        _ => Err(()),
    }
}
