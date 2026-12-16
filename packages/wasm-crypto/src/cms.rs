//! Zero-dependency ASN.1 DER PKCS#7 / CMS `SignedData` verifier for PDF signatures.
//!
//! Parses `ContentInfo` (`1.2.840.113549.1.7.2`) → `SignedData`, extracts X.509 signer/issuer
//! Common Name & Organization metadata and `SignerInfo` `messageDigest` (`1.2.840.113549.1.9.4`),
//! and streams PDF `/ByteRange` slices through SHA-1 / SHA-256 / SHA-384 / SHA-512 without
//! concatenating buffers.

use sha1::{Digest as _, Sha1};
use sha2::{Sha256, Sha384, Sha512};

const MAX_CMS_BYTES: usize = 16 * 1024 * 1024;
const MAX_DEPTH: usize = 32;
const MAX_CERTS: usize = 256;
const MAX_SIGNER_INFOS: usize = 64;
const MAX_ATTRS: usize = 256;
const MAX_RDNS: usize = 64;
const MAX_SUBJECT_CHARS: usize = 256;

/// `id-signedData`: `1.2.840.113549.1.7.2`
const OID_SIGNED_DATA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02];
/// `id-messageDigest`: `1.2.840.113549.1.9.4`
const OID_MESSAGE_DIGEST: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x04];

/// `SHA-1`: `1.3.14.3.2.26`
const OID_SHA1: &[u8] = &[0x2b, 0x0e, 0x03, 0x02, 0x1a];
/// `SHA-256`: `2.16.840.1.101.3.4.2.1`
const OID_SHA256: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];
/// `SHA-384`: `2.16.840.1.101.3.4.2.2`
const OID_SHA384: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x02];
/// `SHA-512`: `2.16.840.1.101.3.4.2.3`
const OID_SHA512: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x03];

/// `id-at-commonName`: `2.5.4.3`
const OID_CN: &[u8] = &[0x55, 0x04, 0x03];
/// `id-at-organizationName`: `2.5.4.10`
const OID_O: &[u8] = &[0x55, 0x04, 0x0a];

/// `rsaEncryption`: `1.2.840.113549.1.1.1`
const OID_RSA_ENCRYPTION: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
/// `sha1WithRSAEncryption`: `1.2.840.113549.1.1.5`
const OID_SHA1_WITH_RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x05];
/// `sha256WithRSAEncryption`: `1.2.840.113549.1.1.11`
const OID_SHA256_WITH_RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b];
/// `sha384WithRSAEncryption`: `1.2.840.113549.1.1.12`
const OID_SHA384_WITH_RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0c];
/// `sha512WithRSAEncryption`: `1.2.840.113549.1.1.13`
const OID_SHA512_WITH_RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0d];
/// `ecdsa-with-SHA256`: `1.2.840.10045.4.3.2`
const OID_ECDSA_SHA256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
/// `ecdsa-with-SHA384`: `1.2.840.10045.4.3.3`
const OID_ECDSA_SHA384: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03];
/// `ecdsa-with-SHA512`: `1.2.840.10045.4.3.4`
const OID_ECDSA_SHA512: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x04];

/// Supported CMS digest algorithms.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DigestAlg {
    /// SHA-1 (`1.3.14.3.2.26`)
    Sha1,
    /// SHA-256 (`2.16.840.1.101.3.4.2.1`)
    Sha256,
    /// SHA-384 (`2.16.840.1.101.3.4.2.2`)
    Sha384,
    /// SHA-512 (`2.16.840.1.101.3.4.2.3`)
    Sha512,
}

impl DigestAlg {
    fn from_oid(oid: &[u8]) -> Option<Self> {
        if oid == OID_SHA256 {
            Some(Self::Sha256)
        } else if oid == OID_SHA384 {
            Some(Self::Sha384)
        } else if oid == OID_SHA512 {
            Some(Self::Sha512)
        } else if oid == OID_SHA1 {
            Some(Self::Sha1)
        } else {
            None
        }
    }

    /// Canonical display name for IR `digestAlgorithm`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sha1 => "SHA-1",
            Self::Sha256 => "SHA-256",
            Self::Sha384 => "SHA-384",
            Self::Sha512 => "SHA-512",
        }
    }
}

/// Cryptographic verification outcome for a PDF CMS signature.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CryptoStatus {
    /// `/ByteRange` is valid and computed digest matches CMS `messageDigest`.
    Intact,
    /// `/ByteRange` is invalid or computed digest does not match CMS `messageDigest`.
    Modified,
    /// DER parses cleanly with signer metadata, but has no `messageDigest` signedAttr to verify.
    Unverified,
    /// Malformed DER, unknown content type, or unsupported digest algorithm OID.
    Unsupported,
}

impl CryptoStatus {
    /// JSON string representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Intact => "intact",
            Self::Modified => "modified",
            Self::Unverified => "unverified",
            Self::Unsupported => "unsupported",
        }
    }
}

/// Parsed & verified CMS result serialized to JSON.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerificationResult {
    /// Overall verification status.
    pub crypto_status: CryptoStatus,
    /// Hash algorithm name or dotted OID from `SignerInfo`.
    pub digest_algorithm: Option<String>,
    /// Whether `messageDigest` matched the `/ByteRange` digest (`None` when unverified/unsupported).
    pub digest_matches: Option<bool>,
    /// Signer certificate Subject (`CN` / `O`).
    pub signer_subject: Option<String>,
    /// Signer certificate Issuer (`CN` / `O`).
    pub issuer_subject: Option<String>,
    /// Base64-encoded DER `SubjectPublicKeyInfo` from the matched signer certificate.
    pub spki_der_base64: Option<String>,
    /// Signer certificate `notBefore` validity timestamp in ISO-8601 UTC format.
    pub cert_not_before: Option<String>,
    /// Signer certificate `notAfter` validity timestamp in ISO-8601 UTC format.
    pub cert_not_after: Option<String>,
    /// Signature algorithm name (`RSASSA-PKCS1-v1_5`, `ECDSA`, or dotted OID).
    pub signature_algorithm: Option<String>,
    /// Base64-encoded DER `signedAttrs` normalized with outer `SET OF` (`0x31`) tag per RFC 5652 §5.4.
    pub signed_attrs_der_base64: Option<String>,
    /// Base64-encoded raw signature bytes from `SignerInfo.signature`.
    pub signature_value_base64: Option<String>,
}

impl VerificationResult {
    fn unsupported() -> Self {
        Self {
            crypto_status: CryptoStatus::Unsupported,
            digest_algorithm: None,
            digest_matches: None,
            signer_subject: None,
            issuer_subject: None,
            spki_der_base64: None,
            cert_not_before: None,
            cert_not_after: None,
            signature_algorithm: None,
            signed_attrs_der_base64: None,
            signature_value_base64: None,
        }
    }

    /// Serialize to compact UTF-8 JSON bytes.
    pub fn to_json_bytes(&self) -> Vec<u8> {
        let mut out = String::with_capacity(256);
        out.push_str("{\"cryptoStatus\":\"");
        out.push_str(self.crypto_status.as_str());
        out.push('"');
        if let Some(ref alg) = self.digest_algorithm {
            out.push_str(",\"digestAlgorithm\":");
            push_json_str(&mut out, alg);
        }
        if let Some(matches) = self.digest_matches {
            out.push_str(",\"digestMatches\":");
            out.push_str(if matches { "true" } else { "false" });
        }
        if let Some(ref signer) = self.signer_subject {
            out.push_str(",\"signerSubject\":");
            push_json_str(&mut out, signer);
        }
        if let Some(ref issuer) = self.issuer_subject {
            out.push_str(",\"issuerSubject\":");
            push_json_str(&mut out, issuer);
        }
        if let Some(ref spki) = self.spki_der_base64 {
            out.push_str(",\"spkiDerBase64\":");
            push_json_str(&mut out, spki);
        }
        if let Some(ref nb) = self.cert_not_before {
            out.push_str(",\"certNotBefore\":");
            push_json_str(&mut out, nb);
        }
        if let Some(ref na) = self.cert_not_after {
            out.push_str(",\"certNotAfter\":");
            push_json_str(&mut out, na);
        }
        if let Some(ref sig_alg) = self.signature_algorithm {
            out.push_str(",\"signatureAlgorithm\":");
            push_json_str(&mut out, sig_alg);
        }
        if let Some(ref attrs) = self.signed_attrs_der_base64 {
            out.push_str(",\"signedAttrsDerBase64\":");
            push_json_str(&mut out, attrs);
        }
        if let Some(ref sig_val) = self.signature_value_base64 {
            out.push_str(",\"signatureValueBase64\":");
            push_json_str(&mut out, sig_val);
        }
        out.push('}');
        out.into_bytes()
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut i = 0usize;
    while i < bytes.len() {
        let b0 = bytes.get(i).copied().unwrap_or(0);
        let b1 = bytes.get(i + 1).copied();
        let b2 = bytes.get(i + 2).copied();

        let n = (usize::from(b0) << 16)
            | (usize::from(b1.unwrap_or(0)) << 8)
            | usize::from(b2.unwrap_or(0));

        if let Some(&c) = TABLE.get((n >> 18) & 0x3f) {
            out.push(char::from(c));
        }
        if let Some(&c) = TABLE.get((n >> 12) & 0x3f) {
            out.push(char::from(c));
        }
        if b1.is_some() {
            if let Some(&c) = TABLE.get((n >> 6) & 0x3f) {
                out.push(char::from(c));
            }
        } else {
            out.push('=');
        }
        if b2.is_some() {
            if let Some(&c) = TABLE.get(n & 0x3f) {
                out.push(char::from(c));
            }
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use core::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Streaming hasher supporting SHA-1 / SHA-256 / SHA-384 / SHA-512 with zero chunk buffering.
enum StreamingHasher {
    Sha1(Sha1),
    Sha256(Sha256),
    Sha384(Sha384),
    Sha512(Sha512),
}

impl StreamingHasher {
    fn new(alg: DigestAlg) -> Self {
        match alg {
            DigestAlg::Sha1 => Self::Sha1(Sha1::new()),
            DigestAlg::Sha256 => Self::Sha256(Sha256::new()),
            DigestAlg::Sha384 => Self::Sha384(Sha384::new()),
            DigestAlg::Sha512 => Self::Sha512(Sha512::new()),
        }
    }

    fn update(&mut self, data: &[u8]) {
        match self {
            Self::Sha1(h) => h.update(data),
            Self::Sha256(h) => h.update(data),
            Self::Sha384(h) => h.update(data),
            Self::Sha512(h) => h.update(data),
        }
    }

    fn finalize_buf(self) -> ([u8; 64], usize) {
        let mut out = [0u8; 64];
        match self {
            Self::Sha1(h) => {
                let d = h.finalize();
                out[..20].copy_from_slice(&d);
                (out, 20)
            }
            Self::Sha256(h) => {
                let d = h.finalize();
                out[..32].copy_from_slice(&d);
                (out, 32)
            }
            Self::Sha384(h) => {
                let d = h.finalize();
                out[..48].copy_from_slice(&d);
                (out, 48)
            }
            Self::Sha512(h) => {
                let d = h.finalize();
                out[..64].copy_from_slice(&d);
                (out, 64)
            }
        }
    }
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

// ---------------------------------------------------------------------------
// Bounded ASN.1 DER reader
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct DerTlv<'a> {
    tag: u8,
    high_tag: bool,
    value: &'a [u8],
    full: &'a [u8],
}

impl<'a> DerTlv<'a> {
    fn is_tag(&self, expected: u8) -> bool {
        !self.high_tag && self.tag == expected
    }
}

struct DerReader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> DerReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn is_empty(&self) -> bool {
        self.pos >= self.bytes.len()
    }

    fn next_tlv(&mut self, depth: usize) -> Result<DerTlv<'a>, ()> {
        if depth > MAX_DEPTH {
            return Err(());
        }
        let start = self.pos;
        let first = *self.bytes.get(self.pos).ok_or(())?;
        self.pos += 1;

        let mut high_tag = false;
        if (first & 0x1f) == 0x1f {
            high_tag = true;
            let mut cont = 0usize;
            loop {
                let b = *self.bytes.get(self.pos).ok_or(())?;
                self.pos += 1;
                cont += 1;
                if cont > 4 {
                    return Err(());
                }
                if (b & 0x80) == 0 {
                    break;
                }
            }
        }

        let len_byte = *self.bytes.get(self.pos).ok_or(())?;
        self.pos += 1;
        let len = if len_byte < 0x80 {
            usize::from(len_byte)
        } else {
            let num_bytes = usize::from(len_byte & 0x7f);
            if num_bytes == 0 || num_bytes > 4 {
                return Err(());
            }
            let len_slice = self.bytes.get(self.pos..self.pos + num_bytes).ok_or(())?;
            if *len_slice.first().ok_or(())? == 0 {
                return Err(());
            }
            self.pos += num_bytes;
            let mut v = 0usize;
            for &b in len_slice {
                v = (v << 8) | usize::from(b);
            }
            if num_bytes == 1 && v < 0x80 {
                return Err(());
            }
            v
        };

        let end = self.pos.checked_add(len).ok_or(())?;
        let value = self.bytes.get(self.pos..end).ok_or(())?;
        let full = self.bytes.get(start..end).ok_or(())?;
        self.pos = end;
        Ok(DerTlv {
            tag: first,
            high_tag,
            value,
            full,
        })
    }

    fn expect_tag(&mut self, tag: u8, depth: usize) -> Result<DerTlv<'a>, ()> {
        let tlv = self.next_tlv(depth)?;
        if !tlv.is_tag(tag) {
            return Err(());
        }
        Ok(tlv)
    }
}

// ---------------------------------------------------------------------------
// X.509 Certificate & Distinguished Name parsing
// ---------------------------------------------------------------------------

struct ParsedCert<'a> {
    serial: &'a [u8],
    issuer_raw: &'a [u8],
    issuer: Option<String>,
    subject: Option<String>,
    not_before: Option<String>,
    not_after: Option<String>,
    spki_der: Option<&'a [u8]>,
}

fn parse_2_digits(bytes: &[u8]) -> Option<u8> {
    let a = *bytes.first()?;
    let b = *bytes.get(1)?;
    if !a.is_ascii_digit() || !b.is_ascii_digit() {
        return None;
    }
    Some((a - b'0') * 10 + (b - b'0'))
}

fn parse_asn1_time(tlv: DerTlv<'_>) -> Option<String> {
    if tlv.high_tag {
        return None;
    }
    let bytes = tlv.value;
    let (year, rest) = if tlv.tag == 0x17 {
        // UTCTime: YYMMDDHHMMSSZ (13 bytes)
        if bytes.len() != 13 || bytes.get(12) != Some(&b'Z') {
            return None;
        }
        let yy = parse_2_digits(bytes.get(0..2)?)?;
        let year = if yy >= 50 {
            1900 + u16::from(yy)
        } else {
            2000 + u16::from(yy)
        };
        (year, bytes.get(2..12)?)
    } else if tlv.tag == 0x18 {
        // GeneralizedTime: YYYYMMDDHHMMSSZ (15 bytes)
        if bytes.len() != 15 || bytes.get(14) != Some(&b'Z') {
            return None;
        }
        let cc = parse_2_digits(bytes.get(0..2)?)?;
        let yy = parse_2_digits(bytes.get(2..4)?)?;
        let year = u16::from(cc) * 100 + u16::from(yy);
        (year, bytes.get(4..14)?)
    } else {
        return None;
    };
    let month = parse_2_digits(rest.get(0..2)?)?;
    let day = parse_2_digits(rest.get(2..4)?)?;
    let hour = parse_2_digits(rest.get(4..6)?)?;
    let minute = parse_2_digits(rest.get(6..8)?)?;
    let second = parse_2_digits(rest.get(8..10)?)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z"
    ))
}

fn parse_validity(validity_val: &[u8], depth: usize) -> (Option<String>, Option<String>) {
    if validity_val.is_empty() {
        return (None, None);
    }
    let mut vr = DerReader::new(validity_val);
    let Ok(nb_tlv) = vr.next_tlv(depth) else {
        return (None, None);
    };
    let Ok(na_tlv) = vr.next_tlv(depth) else {
        return (parse_asn1_time(nb_tlv), None);
    };
    (parse_asn1_time(nb_tlv), parse_asn1_time(na_tlv))
}

fn format_oid_dotted(oid: &[u8]) -> Option<String> {
    if oid.is_empty() || oid.len() > 64 {
        return None;
    }
    use core::fmt::Write as _;
    let first = *oid.first()?;
    let a = first / 40;
    let b = first % 40;
    let mut out = String::new();
    let _ = write!(out, "{a}.{b}");
    let mut acc: u64 = 0;
    let mut in_arc = false;
    for &byte in oid.get(1..)? {
        acc = acc.checked_shl(7)?.checked_add(u64::from(byte & 0x7f))?;
        in_arc = true;
        if (byte & 0x80) == 0 {
            let _ = write!(out, ".{acc}");
            acc = 0;
            in_arc = false;
        }
    }
    if in_arc {
        return None;
    }
    Some(out)
}

fn decode_asn1_string(tlv: DerTlv<'_>) -> Option<String> {
    let raw = match tlv.tag {
        // UTF8String, PrintableString, IA5String, T61String, VisibleString
        0x0c | 0x13 | 0x16 | 0x14 | 0x1a => {
            if tlv.tag == 0x0c {
                core::str::from_utf8(tlv.value).ok()?.to_owned()
            } else {
                tlv.value.iter().map(|&b| char::from(b)).collect::<String>()
            }
        }
        // BMPString (UTF-16BE)
        0x1e => {
            if !tlv.value.len().is_multiple_of(2) {
                return None;
            }
            let (pairs, _) = tlv.value.as_chunks::<2>();
            let iter = pairs.iter().map(|c| u16::from_be_bytes(*c));
            char::decode_utf16(iter)
                .map(|r| r.unwrap_or('\u{FFFD}'))
                .collect::<String>()
        }
        _ => return None,
    };

    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_SUBJECT_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn parse_x509_name(name_val: &[u8], depth: usize) -> Result<Option<String>, ()> {
    if depth > MAX_DEPTH {
        return Err(());
    }
    let mut r = DerReader::new(name_val);
    let mut cn: Option<String> = None;
    let mut org: Option<String> = None;
    let mut count = 0usize;

    while !r.is_empty() {
        if count >= MAX_RDNS {
            break;
        }
        count += 1;
        let rdn = r.expect_tag(0x31, depth + 1)?;
        let mut sr = DerReader::new(rdn.value);
        let mut inner = 0usize;
        while !sr.is_empty() {
            if inner >= 16 {
                break;
            }
            inner += 1;
            let atv = sr.expect_tag(0x30, depth + 2)?;
            let mut ar = DerReader::new(atv.value);
            let oid = ar.expect_tag(0x06, depth + 3)?;
            let val_tlv = ar.next_tlv(depth + 3)?;
            if oid.value == OID_CN && cn.is_none() {
                cn = decode_asn1_string(val_tlv);
            } else if oid.value == OID_O && org.is_none() {
                org = decode_asn1_string(val_tlv);
            }
        }
    }

    Ok(match (cn, org) {
        (Some(c), Some(o)) if c != o => Some(format!("{c} ({o})")),
        (Some(c), _) => Some(c),
        (None, Some(o)) => Some(o),
        (None, None) => None,
    })
}

fn parse_certificate<'a>(cert_val: &'a [u8], depth: usize) -> Result<ParsedCert<'a>, ()> {
    let mut cr = DerReader::new(cert_val);
    let tbs = cr.expect_tag(0x30, depth + 1)?;
    let mut tr = DerReader::new(tbs.value);

    // Optional [0] EXPLICIT version
    let first = tr.next_tlv(depth + 2)?;
    let serial_tlv = if first.is_tag(0xa0) {
        tr.expect_tag(0x02, depth + 2)?
    } else if first.is_tag(0x02) {
        first
    } else {
        return Err(());
    };

    // signature AlgorithmIdentifier
    let _sig_alg = tr.expect_tag(0x30, depth + 2)?;
    // issuer Name
    let issuer_tlv = tr.expect_tag(0x30, depth + 2)?;
    let issuer = parse_x509_name(issuer_tlv.value, depth + 3)?;
    // validity
    let validity_tlv = tr.expect_tag(0x30, depth + 2)?;
    let (not_before, not_after) = parse_validity(validity_tlv.value, depth + 3);
    // subject Name
    let subject_tlv = tr.expect_tag(0x30, depth + 2)?;
    let subject = parse_x509_name(subject_tlv.value, depth + 3)?;
    // subjectPublicKeyInfo (fail-soft for synthetic minimal certs)
    let spki_der = match tr.next_tlv(depth + 2) {
        Ok(spki_tlv) if spki_tlv.is_tag(0x30) && !spki_tlv.value.is_empty() => {
            let mut sr = DerReader::new(spki_tlv.value);
            if sr.expect_tag(0x30, depth + 3).is_ok() && sr.expect_tag(0x03, depth + 3).is_ok() {
                Some(spki_tlv.full)
            } else {
                None
            }
        }
        _ => None,
    };

    Ok(ParsedCert {
        serial: serial_tlv.value,
        issuer_raw: issuer_tlv.full,
        issuer,
        subject,
        not_before,
        not_after,
        spki_der,
    })
}

// ---------------------------------------------------------------------------
// CMS ContentInfo -> SignedData -> SignerInfo parsing
// ---------------------------------------------------------------------------

enum ParsedDigestOid {
    Supported(DigestAlg),
    Unknown(Option<String>),
}

struct ParsedCms<'a> {
    digest_oid: ParsedDigestOid,
    message_digest: Option<&'a [u8]>,
    signer_subject: Option<String>,
    issuer_subject: Option<String>,
    spki_der: Option<&'a [u8]>,
    cert_not_before: Option<String>,
    cert_not_after: Option<String>,
    signature_algorithm: Option<String>,
    signed_attrs_full: Option<&'a [u8]>,
    signature_value: &'a [u8],
}

enum Sid<'a> {
    IssuerAndSerial {
        issuer_raw: &'a [u8],
        serial: &'a [u8],
    },
    Other,
}

struct ParsedSignerInfo<'a> {
    sid: Sid<'a>,
    digest_oid: &'a [u8],
    message_digest: Option<&'a [u8]>,
    signature_algorithm_oid: &'a [u8],
    signed_attrs_full: Option<&'a [u8]>,
    signature_value: &'a [u8],
}

fn signature_alg_name(oid: &[u8]) -> Option<String> {
    if oid == OID_RSA_ENCRYPTION
        || oid == OID_SHA256_WITH_RSA
        || oid == OID_SHA384_WITH_RSA
        || oid == OID_SHA512_WITH_RSA
        || oid == OID_SHA1_WITH_RSA
    {
        Some("RSASSA-PKCS1-v1_5".to_owned())
    } else if oid == OID_ECDSA_SHA256 || oid == OID_ECDSA_SHA384 || oid == OID_ECDSA_SHA512 {
        Some("ECDSA".to_owned())
    } else {
        format_oid_dotted(oid)
    }
}

fn encode_signed_attrs_set_base64(raw: &[u8]) -> Option<String> {
    if raw.is_empty() {
        return None;
    }
    let mut normalized = raw.to_vec();
    if let Some(first) = normalized.first_mut() {
        *first = 0x31;
    }
    Some(base64_encode(&normalized))
}

fn parse_signed_attrs<'a>(attrs_val: &'a [u8], depth: usize) -> Result<Option<&'a [u8]>, ()> {
    let mut r = DerReader::new(attrs_val);
    let mut msg_digest: Option<&'a [u8]> = None;
    let mut count = 0usize;
    while !r.is_empty() {
        if count >= MAX_ATTRS {
            return Err(());
        }
        count += 1;
        let attr = r.expect_tag(0x30, depth + 1)?;
        let mut ar = DerReader::new(attr.value);
        let oid = ar.expect_tag(0x06, depth + 2)?;
        let vals = ar.expect_tag(0x31, depth + 2)?;
        if oid.value == OID_MESSAGE_DIGEST {
            let mut vr = DerReader::new(vals.value);
            let oct = vr.expect_tag(0x04, depth + 3)?;
            if msg_digest.is_none() {
                msg_digest = Some(oct.value);
            }
        }
    }
    Ok(msg_digest)
}

fn parse_signer_info<'a>(si_val: &'a [u8], depth: usize) -> Result<ParsedSignerInfo<'a>, ()> {
    let mut r = DerReader::new(si_val);
    let _version = r.expect_tag(0x02, depth + 1)?;

    // SignerIdentifier CHOICE: IssuerAndSerialNumber (0x30) or subjectKeyIdentifier [0] (0x80)
    let sid_tlv = r.next_tlv(depth + 1)?;
    let sid = if sid_tlv.is_tag(0x30) {
        let mut sr = DerReader::new(sid_tlv.value);
        let issuer = sr.expect_tag(0x30, depth + 2)?;
        let serial = sr.expect_tag(0x02, depth + 2)?;
        Sid::IssuerAndSerial {
            issuer_raw: issuer.full,
            serial: serial.value,
        }
    } else if sid_tlv.is_tag(0x80) {
        Sid::Other
    } else {
        return Err(());
    };

    // digestAlgorithm AlgorithmIdentifier
    let dig_alg = r.expect_tag(0x30, depth + 1)?;
    let mut dr = DerReader::new(dig_alg.value);
    let dig_oid = dr.expect_tag(0x06, depth + 2)?;

    // Optional signedAttrs [0] IMPLICIT
    let next = r.next_tlv(depth + 1)?;
    let (message_digest, signed_attrs_full, sig_alg_tlv) = if next.is_tag(0xa0) {
        let md = parse_signed_attrs(next.value, depth + 2)?;
        (md, Some(next.full), r.expect_tag(0x30, depth + 1)?)
    } else {
        (None, None, next)
    };
    if !sig_alg_tlv.is_tag(0x30) {
        return Err(());
    }
    let mut sar = DerReader::new(sig_alg_tlv.value);
    let sig_alg_oid = sar.expect_tag(0x06, depth + 2)?;
    let signature = r.expect_tag(0x04, depth + 1)?;

    Ok(ParsedSignerInfo {
        sid,
        digest_oid: dig_oid.value,
        message_digest,
        signature_algorithm_oid: sig_alg_oid.value,
        signed_attrs_full,
        signature_value: signature.value,
    })
}

fn parse_cms<'a>(cms: &'a [u8]) -> Result<ParsedCms<'a>, ()> {
    if cms.is_empty() || cms.len() > MAX_CMS_BYTES {
        return Err(());
    }
    let mut root = DerReader::new(cms);
    let content_info = root.expect_tag(0x30, 0)?;

    // PDF /Contents is commonly zero-padded after the DER ContentInfo; reject non-zero trailing garbage.
    let trailing = cms.get(content_info.full.len()..).ok_or(())?;
    if !trailing.iter().all(|&b| b == 0) {
        return Err(());
    }

    let mut ci = DerReader::new(content_info.value);
    let content_type = ci.expect_tag(0x06, 1)?;
    if content_type.value != OID_SIGNED_DATA {
        return Err(());
    }
    let explicit0 = ci.expect_tag(0xa0, 1)?;
    let mut sd_wrap = DerReader::new(explicit0.value);
    let signed_data = sd_wrap.expect_tag(0x30, 2)?;
    if !sd_wrap.is_empty() || !ci.is_empty() {
        return Err(());
    }

    let mut sd = DerReader::new(signed_data.value);
    let _version = sd.expect_tag(0x02, 3)?;
    let _digest_algs = sd.expect_tag(0x31, 3)?;
    let _encap_content_info = sd.expect_tag(0x30, 3)?;

    let mut certs: Vec<ParsedCert<'a>> = Vec::new();
    let mut next = sd.next_tlv(3)?;

    // Optional certificates [0] IMPLICIT CertificateSet
    if next.is_tag(0xa0) {
        let mut cr = DerReader::new(next.value);
        while !cr.is_empty() && certs.len() < MAX_CERTS {
            let item = cr.next_tlv(4)?;
            if item.is_tag(0x30) {
                if let Ok(cert) = parse_certificate(item.value, 5) {
                    certs.push(cert);
                }
            }
        }
        next = sd.next_tlv(3)?;
    }

    // Optional crls [1] IMPLICIT RevocationInfoChoices
    if next.is_tag(0xa1) {
        next = sd.next_tlv(3)?;
    }

    // signerInfos SET OF SignerInfo
    if !next.is_tag(0x31) {
        return Err(());
    }
    let mut sir = DerReader::new(next.value);
    let mut signer_info: Option<ParsedSignerInfo<'a>> = None;
    let mut si_count = 0usize;
    while !sir.is_empty() {
        if si_count >= MAX_SIGNER_INFOS {
            return Err(());
        }
        si_count += 1;
        let si_tlv = sir.expect_tag(0x30, 4)?;
        let parsed = parse_signer_info(si_tlv.value, 5)?;
        if signer_info.is_none() {
            signer_info = Some(parsed);
        }
    }

    let si = signer_info.ok_or(())?;

    // Match signer cert by IssuerAndSerialNumber; fall back to first cert.
    let matched_cert = match si.sid {
        Sid::IssuerAndSerial { issuer_raw, serial } => certs
            .iter()
            .find(|c| c.issuer_raw == issuer_raw && c.serial == serial)
            .or_else(|| certs.first()),
        Sid::Other => certs.first(),
    };

    let (signer_subject, issuer_subject, spki_der, cert_not_before, cert_not_after) =
        match matched_cert {
            Some(c) => (
                c.subject.clone(),
                c.issuer.clone(),
                c.spki_der,
                c.not_before.clone(),
                c.not_after.clone(),
            ),
            None => (None, None, None, None, None),
        };

    let digest_oid = match DigestAlg::from_oid(si.digest_oid) {
        Some(alg) => ParsedDigestOid::Supported(alg),
        None => ParsedDigestOid::Unknown(format_oid_dotted(si.digest_oid)),
    };

    Ok(ParsedCms {
        digest_oid,
        message_digest: si.message_digest,
        signer_subject,
        issuer_subject,
        spki_der,
        cert_not_before,
        cert_not_after,
        signature_algorithm: signature_alg_name(si.signature_algorithm_oid),
        signed_attrs_full: si.signed_attrs_full,
        signature_value: si.signature_value,
    })
}

// ---------------------------------------------------------------------------
// Public verification API (single-shot & chunked streaming)
// ---------------------------------------------------------------------------

struct CmsMetadata {
    signer_subject: Option<String>,
    issuer_subject: Option<String>,
    spki_der_base64: Option<String>,
    cert_not_before: Option<String>,
    cert_not_after: Option<String>,
    signature_algorithm: Option<String>,
    signed_attrs_der_base64: Option<String>,
    signature_value_base64: Option<String>,
}

impl CmsMetadata {
    fn empty() -> Self {
        Self {
            signer_subject: None,
            issuer_subject: None,
            spki_der_base64: None,
            cert_not_before: None,
            cert_not_after: None,
            signature_algorithm: None,
            signed_attrs_der_base64: None,
            signature_value_base64: None,
        }
    }

    fn from_parsed(parsed: &ParsedCms<'_>) -> Self {
        Self {
            signer_subject: parsed.signer_subject.clone(),
            issuer_subject: parsed.issuer_subject.clone(),
            spki_der_base64: parsed.spki_der.map(base64_encode),
            cert_not_before: parsed.cert_not_before.clone(),
            cert_not_after: parsed.cert_not_after.clone(),
            signature_algorithm: parsed.signature_algorithm.clone(),
            signed_attrs_der_base64: parsed
                .signed_attrs_full
                .and_then(encode_signed_attrs_set_base64),
            signature_value_base64: if parsed.signature_value.is_empty() {
                None
            } else {
                Some(base64_encode(parsed.signature_value))
            },
        }
    }

    fn into_result(
        self,
        crypto_status: CryptoStatus,
        digest_algorithm: Option<String>,
        digest_matches: Option<bool>,
    ) -> VerificationResult {
        VerificationResult {
            crypto_status,
            digest_algorithm,
            digest_matches,
            signer_subject: self.signer_subject,
            issuer_subject: self.issuer_subject,
            spki_der_base64: self.spki_der_base64,
            cert_not_before: self.cert_not_before,
            cert_not_after: self.cert_not_after,
            signature_algorithm: self.signature_algorithm,
            signed_attrs_der_base64: self.signed_attrs_der_base64,
            signature_value_base64: self.signature_value_base64,
        }
    }
}

/// Streaming CMS verifier that hashes `/ByteRange` chunks incrementally with O(1) memory.
pub struct CmsStreamVerifier {
    hasher: Option<StreamingHasher>,
    expected_digest: Option<Vec<u8>>,
    immediate_result: Option<VerificationResult>,
    digest_algorithm: String,
    metadata: CmsMetadata,
}

impl CmsStreamVerifier {
    /// Parse `cms_bytes` and prepare for `/ByteRange` streaming.
    pub fn begin(cms_bytes: &[u8], byte_range_valid: bool) -> Self {
        let Ok(parsed) = parse_cms(cms_bytes) else {
            return Self {
                hasher: None,
                expected_digest: None,
                immediate_result: Some(VerificationResult::unsupported()),
                digest_algorithm: String::new(),
                metadata: CmsMetadata::empty(),
            };
        };

        let metadata = CmsMetadata::from_parsed(&parsed);

        let alg = match parsed.digest_oid {
            ParsedDigestOid::Supported(a) => a,
            ParsedDigestOid::Unknown(dotted) => {
                return Self {
                    hasher: None,
                    expected_digest: None,
                    immediate_result: Some(metadata.into_result(
                        CryptoStatus::Unsupported,
                        dotted,
                        None,
                    )),
                    digest_algorithm: String::new(),
                    metadata: CmsMetadata::empty(),
                };
            }
        };

        let alg_name = alg.as_str().to_owned();
        if !byte_range_valid {
            return Self {
                hasher: None,
                expected_digest: None,
                immediate_result: Some(metadata.into_result(
                    CryptoStatus::Modified,
                    Some(alg_name),
                    Some(false),
                )),
                digest_algorithm: String::new(),
                metadata: CmsMetadata::empty(),
            };
        }

        let Some(md) = parsed.message_digest else {
            return Self {
                hasher: None,
                expected_digest: None,
                immediate_result: Some(metadata.into_result(
                    CryptoStatus::Unverified,
                    Some(alg_name),
                    None,
                )),
                digest_algorithm: String::new(),
                metadata: CmsMetadata::empty(),
            };
        };

        Self {
            hasher: Some(StreamingHasher::new(alg)),
            expected_digest: Some(md.to_vec()),
            immediate_result: None,
            digest_algorithm: alg_name,
            metadata,
        }
    }

    /// Returns `true` when byte-range chunks are needed to compute the digest.
    pub fn needs_chunks(&self) -> bool {
        self.hasher.is_some()
    }

    /// Feed a slice of the PDF `/ByteRange` into the active streaming hasher.
    pub fn update(&mut self, chunk: &[u8]) {
        if let Some(ref mut h) = self.hasher {
            h.update(chunk);
        }
    }

    /// Finalize verification and return the structured result.
    pub fn finish(self) -> VerificationResult {
        if let Some(res) = self.immediate_result {
            return res;
        }
        let (Some(hasher), Some(expected)) = (self.hasher, self.expected_digest) else {
            return VerificationResult::unsupported();
        };
        let (digest_buf, digest_len) = hasher.finalize_buf();
        let computed = &digest_buf[..digest_len];
        let matches = ct_eq(computed, &expected);
        self.metadata.into_result(
            if matches {
                CryptoStatus::Intact
            } else {
                CryptoStatus::Modified
            },
            Some(self.digest_algorithm),
            Some(matches),
        )
    }
}

/// Verify a PDF CMS `SignedData` signature over two `/ByteRange` slices without concatenating.
pub fn verify_pdf_cms_signature(
    cms_bytes: &[u8],
    part1: &[u8],
    part2: &[u8],
    byte_range_valid: bool,
) -> VerificationResult {
    let mut verifier = CmsStreamVerifier::begin(cms_bytes, byte_range_valid);
    if verifier.needs_chunks() {
        verifier.update(part1);
        verifier.update(part2);
    }
    verifier.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn der_tlv(tag: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        let len = body.len();
        if len < 0x80 {
            out.push(len as u8);
        } else if len <= 0xff {
            out.push(0x81);
            out.push(len as u8);
        } else if len <= 0xffff {
            out.push(0x82);
            out.push((len >> 8) as u8);
            out.push(len as u8);
        } else {
            out.push(0x83);
            out.push((len >> 16) as u8);
            out.push((len >> 8) as u8);
            out.push(len as u8);
        }
        out.extend_from_slice(body);
        out
    }

    fn der_seq(body: &[u8]) -> Vec<u8> {
        der_tlv(0x30, body)
    }

    fn der_set(body: &[u8]) -> Vec<u8> {
        der_tlv(0x31, body)
    }

    fn der_oid(oid: &[u8]) -> Vec<u8> {
        der_tlv(0x06, oid)
    }

    fn der_int(val: &[u8]) -> Vec<u8> {
        der_tlv(0x02, val)
    }

    fn der_octets(val: &[u8]) -> Vec<u8> {
        der_tlv(0x04, val)
    }

    fn der_name(cn: Option<&str>, org: Option<&str>) -> Vec<u8> {
        let mut rdns = Vec::new();
        if let Some(c) = cn {
            let mut atv = der_oid(OID_CN);
            atv.extend_from_slice(&der_tlv(0x0c, c.as_bytes()));
            rdns.extend_from_slice(&der_set(&der_seq(&atv)));
        }
        if let Some(o) = org {
            let mut atv = der_oid(OID_O);
            atv.extend_from_slice(&der_tlv(0x13, o.as_bytes()));
            rdns.extend_from_slice(&der_set(&der_seq(&atv)));
        }
        der_seq(&rdns)
    }

    fn der_cert(serial: u8, issuer: &[u8], subject: &[u8]) -> Vec<u8> {
        let alg_id = der_seq(&der_oid(&[
            0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b,
        ]));
        let validity = der_seq(&[]);
        let spki = der_seq(&[]);
        let mut tbs_body = Vec::new();
        tbs_body.extend_from_slice(&der_tlv(0xa0, &der_int(&[2])));
        tbs_body.extend_from_slice(&der_int(&[serial]));
        tbs_body.extend_from_slice(&alg_id);
        tbs_body.extend_from_slice(issuer);
        tbs_body.extend_from_slice(&validity);
        tbs_body.extend_from_slice(subject);
        tbs_body.extend_from_slice(&spki);
        let tbs = der_seq(&tbs_body);
        let mut cert = tbs;
        cert.extend_from_slice(&alg_id);
        cert.extend_from_slice(&der_tlv(0x03, &[0]));
        der_seq(&cert)
    }

    fn build_cms(
        digest_oid: &[u8],
        message_digest: Option<&[u8]>,
        certs: &[Vec<u8>],
        sid_issuer: &[u8],
        sid_serial: u8,
    ) -> Vec<u8> {
        let alg_id = der_seq(&der_oid(digest_oid));
        let digest_algs = der_set(&alg_id);
        let encap = der_seq(&der_oid(&[
            0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01,
        ]));

        let mut certs_body = Vec::new();
        for c in certs {
            certs_body.extend_from_slice(c);
        }

        let mut ias_body = Vec::new();
        ias_body.extend_from_slice(sid_issuer);
        ias_body.extend_from_slice(&der_int(&[sid_serial]));
        let sid = der_seq(&ias_body);

        let mut si_body = Vec::new();
        si_body.extend_from_slice(&der_int(&[1]));
        si_body.extend_from_slice(&sid);
        si_body.extend_from_slice(&alg_id);

        if let Some(md) = message_digest {
            let mut attr = der_oid(OID_MESSAGE_DIGEST);
            attr.extend_from_slice(&der_set(&der_octets(md)));
            let signed_attrs = der_tlv(0xa0, &der_seq(&attr));
            si_body.extend_from_slice(&signed_attrs);
        }

        let sig_alg = der_seq(&der_oid(&[
            0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
        ]));
        si_body.extend_from_slice(&sig_alg);
        si_body.extend_from_slice(&der_octets(&[0xde, 0xad, 0xbe, 0xef]));

        let signer_infos = der_set(&der_seq(&si_body));

        let mut sd_body = Vec::new();
        sd_body.extend_from_slice(&der_int(&[1]));
        sd_body.extend_from_slice(&digest_algs);
        sd_body.extend_from_slice(&encap);
        if !certs.is_empty() {
            sd_body.extend_from_slice(&der_tlv(0xa0, &certs_body));
        }
        sd_body.extend_from_slice(&signer_infos);
        let signed_data = der_seq(&sd_body);

        let mut ci_body = der_oid(OID_SIGNED_DATA);
        ci_body.extend_from_slice(&der_tlv(0xa0, &signed_data));
        der_seq(&ci_body)
    }

    #[test]
    fn verifies_valid_sha256_sha384_sha512_sha1_and_detects_tampering() {
        let p1 = b"%PDF-1.7\n1 0 obj\n";
        let p2 = b"\nendobj\n%%EOF\n";
        let mut combined = Vec::new();
        combined.extend_from_slice(p1);
        combined.extend_from_slice(p2);

        let issuer_name = der_name(Some("Example Root CA"), Some("Example Trust"));
        let subject_name = der_name(Some("Alice Signer"), Some("Acme Corp"));
        let ca_cert = der_cert(1, &issuer_name, &issuer_name);
        let leaf_cert = der_cert(42, &issuer_name, &subject_name);

        let cases: &[(&[u8], &str, Vec<u8>)] = &[
            (OID_SHA256, "SHA-256", Sha256::digest(&combined).to_vec()),
            (OID_SHA384, "SHA-384", Sha384::digest(&combined).to_vec()),
            (OID_SHA512, "SHA-512", Sha512::digest(&combined).to_vec()),
            (OID_SHA1, "SHA-1", Sha1::digest(&combined).to_vec()),
        ];

        for (oid, label, digest) in cases {
            let mut cms = build_cms(
                oid,
                Some(digest),
                &[ca_cert.clone(), leaf_cert.clone()],
                &issuer_name,
                42,
            );
            // Append PDF placeholder zero-padding
            cms.extend_from_slice(&[0u8; 64]);

            let ok = verify_pdf_cms_signature(&cms, p1, p2, true);
            assert_eq!(ok.crypto_status, CryptoStatus::Intact);
            assert_eq!(ok.digest_algorithm.as_deref(), Some(*label));
            assert_eq!(ok.digest_matches, Some(true));
            assert_eq!(
                ok.signer_subject.as_deref(),
                Some("Alice Signer (Acme Corp)")
            );
            assert_eq!(
                ok.issuer_subject.as_deref(),
                Some("Example Root CA (Example Trust)")
            );

            // Flip 1 byte in p2
            let mut bad_p2 = p2.to_vec();
            bad_p2[0] ^= 0x01;
            let tampered = verify_pdf_cms_signature(&cms, p1, &bad_p2, true);
            assert_eq!(tampered.crypto_status, CryptoStatus::Modified);
            assert_eq!(tampered.digest_matches, Some(false));

            // Invalid ByteRange
            let bad_br = verify_pdf_cms_signature(&cms, p1, p2, false);
            assert_eq!(bad_br.crypto_status, CryptoStatus::Modified);
            assert_eq!(bad_br.digest_matches, Some(false));
        }
    }

    #[test]
    fn detached_without_message_digest_is_unverified() {
        let issuer_name = der_name(Some("Root CA"), None);
        let subject_name = der_name(None, Some("Org Only"));
        let cert = der_cert(7, &issuer_name, &subject_name);
        let cms = build_cms(OID_SHA256, None, &[cert], &issuer_name, 7);

        let res = verify_pdf_cms_signature(&cms, b"abc", b"def", true);
        assert_eq!(res.crypto_status, CryptoStatus::Unverified);
        assert_eq!(res.digest_algorithm.as_deref(), Some("SHA-256"));
        assert_eq!(res.digest_matches, None);
        assert_eq!(res.signer_subject.as_deref(), Some("Org Only"));
        assert_eq!(res.issuer_subject.as_deref(), Some("Root CA"));
    }

    #[test]
    fn unknown_digest_oid_and_corrupt_der_return_unsupported() {
        let issuer_name = der_name(Some("CA"), None);
        let cert = der_cert(1, &issuer_name, &issuer_name);
        // MD5 OID 1.2.840.113549.2.5
        let md5_oid = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x02, 0x05];
        let cms_md5 = build_cms(&md5_oid, Some(&[0u8; 16]), &[cert], &issuer_name, 1);

        let res = verify_pdf_cms_signature(&cms_md5, b"a", b"b", true);
        assert_eq!(res.crypto_status, CryptoStatus::Unsupported);
        assert_eq!(res.digest_algorithm.as_deref(), Some("1.2.840.113549.2.5"));
        assert_eq!(res.digest_matches, None);

        // Truncated DER
        for len in 0..cms_md5.len().min(32) {
            let trunc = verify_pdf_cms_signature(&cms_md5[..len], b"a", b"b", true);
            assert_eq!(trunc.crypto_status, CryptoStatus::Unsupported);
        }

        // Non-zero trailing garbage
        let mut garbage = cms_md5.clone();
        garbage.push(0x01);
        assert_eq!(
            verify_pdf_cms_signature(&garbage, b"a", b"b", true).crypto_status,
            CryptoStatus::Unsupported
        );

        // Indefinite length (0x80) rejected
        assert_eq!(
            verify_pdf_cms_signature(&[0x30, 0x80, 0x00, 0x00], b"a", b"b", true).crypto_status,
            CryptoStatus::Unsupported
        );
    }

    #[test]
    fn bmpstring_and_json_escaping() {
        // BMPString "A\"B"
        let bmp: Vec<u8> = "A\"B".encode_utf16().flat_map(u16::to_be_bytes).collect();
        let mut atv = der_oid(OID_CN);
        atv.extend_from_slice(&der_tlv(0x1e, &bmp));
        let name = der_seq(&der_set(&der_seq(&atv)));
        let cert = der_cert(1, &name, &name);
        let digest = Sha256::digest(b"hello").to_vec();
        let cms = build_cms(OID_SHA256, Some(&digest), &[cert], &name, 1);

        let res = verify_pdf_cms_signature(&cms, b"hel", b"lo", true);
        assert_eq!(res.crypto_status, CryptoStatus::Intact);
        assert_eq!(res.signer_subject.as_deref(), Some("A\"B"));
        let json = String::from_utf8(res.to_json_bytes()).expect("valid utf8");
        assert!(json.contains("\"signerSubject\":\"A\\\"B\""));
    }

    #[test]
    fn extracts_spki_validity_sig_alg_and_normalized_signed_attrs() {
        let name = der_name(Some("Signer"), None);
        let spki = der_seq(
            &[
                der_seq(&der_oid(OID_RSA_ENCRYPTION)),
                der_tlv(0x03, &[0x00, 0x05]),
            ]
            .concat(),
        );
        let validity = der_seq(
            &[
                der_tlv(0x17, b"250102030405Z"),
                der_tlv(0x18, b"20501231235959Z"),
            ]
            .concat(),
        );
        let mut tbs_body = Vec::new();
        tbs_body.extend_from_slice(&der_tlv(0xa0, &der_int(&[2])));
        tbs_body.extend_from_slice(&der_int(&[5]));
        tbs_body.extend_from_slice(&der_seq(&der_oid(OID_SHA256_WITH_RSA)));
        tbs_body.extend_from_slice(&name);
        tbs_body.extend_from_slice(&validity);
        tbs_body.extend_from_slice(&name);
        tbs_body.extend_from_slice(&spki);
        let mut cert_body = der_seq(&tbs_body);
        cert_body.extend_from_slice(&der_seq(&der_oid(OID_SHA256_WITH_RSA)));
        cert_body.extend_from_slice(&der_tlv(0x03, &[0]));
        let cert = der_seq(&cert_body);

        let digest = Sha256::digest(b"hello").to_vec();
        let cms = build_cms(OID_SHA256, Some(&digest), &[cert], &name, 5);
        let res = verify_pdf_cms_signature(&cms, b"hel", b"lo", true);

        assert_eq!(res.crypto_status, CryptoStatus::Intact);
        assert_eq!(res.cert_not_before.as_deref(), Some("2025-01-02T03:04:05Z"));
        assert_eq!(res.cert_not_after.as_deref(), Some("2050-12-31T23:59:59Z"));
        assert_eq!(
            res.spki_der_base64.as_deref(),
            Some(base64_encode(&spki).as_str())
        );
        assert_eq!(
            res.signature_algorithm.as_deref(),
            Some("RSASSA-PKCS1-v1_5")
        );
        assert_eq!(
            res.signature_value_base64.as_deref(),
            Some(base64_encode(&[0xde, 0xad, 0xbe, 0xef]).as_str())
        );
        let attrs_b64 = res
            .signed_attrs_der_base64
            .as_deref()
            .expect("signedAttrs present");
        // Starts with 0x31 ('M' in base64 when byte 0 is 0x31 -> 0x31 >> 2 = 12 = 'M')
        assert!(attrs_b64.starts_with('M'));
        assert_eq!(
            signature_alg_name(OID_ECDSA_SHA256).as_deref(),
            Some("ECDSA")
        );
    }
}
