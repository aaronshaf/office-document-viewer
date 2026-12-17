"""Text normalization matching tools/validation/src/a11y/matchLineGroundTruth.ts."""

from __future__ import annotations

import re
import unicodedata

LIGATURES = {
    "\uFB00": "ff",
    "\uFB01": "fi",
    "\uFB02": "fl",
    "\uFB03": "ffi",
    "\uFB04": "ffl",
}

WORD_RE = re.compile(
    r"[\u3400-\u9fff\u3040-\u30ff]|[^\s\W\u3400-\u9fff\u3040-\u30ff_]+",
    re.UNICODE,
)
NON_ALNUM = re.compile(r"[^\w]+", re.UNICODE)
# Keep letters and numbers only, matching TS /[^\p{L}\p{N}]+/gu
COMPACT_STRIP = re.compile(r"[^\W\d_]+|\d+", re.UNICODE)


def normalize_a11y_text(text: str) -> str:
    s = unicodedata.normalize("NFKC", text)
    s = "".join(LIGATURES.get(ch, ch) for ch in s)
    s = s.replace("\u00ad", "")
    s = s.lower()
    s = re.sub(r"\s+", " ", s).strip()
    return s


def compact_text(text: str) -> str:
    """NFKC + ligatures + lower + drop every non-letter/digit (TS compactText)."""
    s = unicodedata.normalize("NFKC", text)
    s = "".join(LIGATURES.get(ch, ch) for ch in s)
    s = s.replace("\u00ad", "")
    s = s.lower()
    return "".join(ch for ch in s if ch.isalnum())


def tokenize_a11y_text(text: str) -> list[str]:
    n = normalize_a11y_text(text)
    return re.findall(r"[0-9a-z\u00c0-\u024f]+|[\u3400-\u9fff]", n)
