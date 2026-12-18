"""Shared paths, licenses, heading map, and rate-limit settings."""

from __future__ import annotations

from pathlib import Path

USER_AGENT = (
    "OfficeDocumentViewer-LaTeXCorpus/1.0 "
    "(https://github.com/aaronshaf/office-document-viewer; "
    "research PDF line-role ground-truth builder; polite arXiv client)"
)

MIN_REQUEST_INTERVAL_S = 3.05
ARXIV_API = "https://export.arxiv.org/api/query"
ARXIV_ABS = "https://export.arxiv.org/abs/{id}"
ARXIV_PDF = "https://export.arxiv.org/pdf/{id}.pdf"
ARXIV_SRC = "https://export.arxiv.org/e-print/{id}"

WORK_DIR = Path.home() / "odv-ml-work" / "latex"
DEFAULT_TARGET = 200
DEFAULT_MAX_LICENSED = 320
MIN_ALIGNMENT_COVERAGE = 0.70

# Heading map — matches DOCX/ODT round-trip GT + DocLineLabeler title promotion.
# DOCX `Title` style → bodyBlock.isTitle → line role h1 (promote mode).
# DOCX Heading N → headings[].level = N → line role h(N+1) when a Title exists.
# arXiv: \title ≡ Title, \section ≡ Heading 1, \subsection ≡ Heading 2, ...
HEADING_MAP = {
    "title": {
        "source": r"\title",
        "gt": "paragraph isTitle=true (not in headings[])",
        "line_role": "h1",
        "docx_equivalent": "Title style",
    },
    "section": {
        "source": r"\section / \chapter",
        "gt": "heading level 1",
        "line_role": "h2",
        "docx_equivalent": "Heading 1",
    },
    "subsection": {
        "source": r"\subsection",
        "gt": "heading level 2",
        "line_role": "h3",
        "docx_equivalent": "Heading 2",
    },
    "subsubsection": {
        "source": r"\subsubsection",
        "gt": "heading level 3",
        "line_role": "h4",
        "docx_equivalent": "Heading 3",
    },
    "paragraph": {
        "source": r"\paragraph",
        "gt": "heading level 4",
        "line_role": "h5",
        "docx_equivalent": "Heading 4",
    },
    "subparagraph": {
        "source": r"\subparagraph",
        "gt": "heading level 5",
        "line_role": "h6",
        "docx_equivalent": "Heading 5",
    },
}

# bibitem → list_item (bibliography is an ordered/labeled list in the source).
BIBITEM_ROLE = "list_item"

ALLOWED_LICENSE_PREFIXES = (
    ("creativecommons.org/licenses/by/4.0", "CC-BY-4.0"),
    ("creativecommons.org/licenses/by-sa/4.0", "CC-BY-SA-4.0"),
    ("creativecommons.org/licenses/by-sa/3.0", "CC-BY-SA-3.0"),
    ("creativecommons.org/licenses/by-sa/2.5", "CC-BY-SA-2.5"),
    ("creativecommons.org/licenses/by-sa/2.0", "CC-BY-SA-2.0"),
    ("creativecommons.org/licenses/by-sa/1.0", "CC-BY-SA-1.0"),
    ("creativecommons.org/publicdomain/zero/1.0", "CC0"),
    ("creativecommons.org/publicdomain/zero/1.0", "CC0"),
)

REJECTED_LICENSE_HINTS = (
    "nonexclusive-distrib",
    "licenses/nonexclusive",
    "/by-nc",
    "/by-nd",
    "/by/3.0",
    "/by/2.",
    "/by/1.",
)

# Mix of fields. Comment-field conference names raise CC-BY hit-rate (NeurIPS/ICLR/ACL).
SEARCH_PLAN: tuple[dict[str, str | int], ...] = (
    {"cat": "cs.LG", "extra": "co:NeurIPS OR co:ICLR OR co:ICML", "want": 80, "family": "cs"},
    {"cat": "cs.CL", "extra": "co:ACL OR co:EMNLP OR co:NAACL", "want": 40, "family": "cs"},
    {"cat": "cs.CV", "extra": "co:CVPR OR co:ECCV OR co:ICCV", "want": 25, "family": "cs"},
    {"cat": "cs.SE", "extra": "", "want": 12, "family": "cs"},
    {"cat": "stat.ML", "extra": "co:AISTATS OR co:NeurIPS OR co:ICML", "want": 30, "family": "stat"},
    {"cat": "stat.ME", "extra": "", "want": 12, "family": "stat"},
    {"cat": "hep-ph", "extra": "", "want": 15, "family": "physics"},
    {"cat": "cond-mat.stat-mech", "extra": "", "want": 10, "family": "physics"},
    {"cat": "physics.data-an", "extra": "", "want": 8, "family": "physics"},
    {"cat": "math.CO", "extra": "", "want": 12, "family": "math"},
    {"cat": "math.PR", "extra": "", "want": 10, "family": "math"},
    {"cat": "math.OC", "extra": "", "want": 10, "family": "math"},
    # Extra high-yield CS if the first pass is short of the licensed cap.
    {"cat": "cs.IR", "extra": "co:SIGIR OR co:WWW OR co:CIKM", "want": 40, "family": "cs"},
    {"cat": "cs.HC", "extra": "co:CHI OR co:UIST", "want": 20, "family": "cs"},
    {"cat": "cs.DC", "extra": "co:OSDI OR co:SOSP OR co:NSDI", "want": 20, "family": "cs"},
)


def work_paths(work_dir: Path | None = None) -> dict[str, Path]:
    root = (work_dir or WORK_DIR).expanduser().resolve()
    paths = {
        "root": root,
        "cache": root / "cache",
        "api": root / "cache" / "api",
        "abs": root / "cache" / "abs",
        "pdf": root / "pdf",
        "src": root / "src",
        "unpacked": root / "unpacked",
        "gt": root / "gt",
        "logs": root / "logs",
        "reports": root / "reports",
    }
    for p in paths.values():
        p.mkdir(parents=True, exist_ok=True)
    return paths


def classify_license_url(url: str | None) -> tuple[str | None, str]:
    """Return (canonical_label, reason). label is None when rejected."""
    if not url:
        return None, "missing_license"
    raw = url.strip()
    lower = raw.lower().replace("https://", "").replace("http://", "").rstrip("/")
    lower = lower.split("?")[0].split("#")[0]
    if lower.endswith("/legalcode"):
        lower = lower[: -len("/legalcode")]
    for hint in REJECTED_LICENSE_HINTS:
        if hint in lower:
            return None, f"rejected:{hint}"
    for prefix, label in ALLOWED_LICENSE_PREFIXES:
        if lower.startswith(prefix) or prefix in lower:
            return label, "allowed"
    if "creativecommons.org/licenses/by/" in lower and "/by-sa" not in lower:
        return None, "rejected:cc-by-not-4.0"
    if "creativecommons.org" in lower:
        return None, "rejected:other-cc"
    if "arxiv.org/licenses" in lower:
        return None, "rejected:arxiv-default"
    return None, "rejected:unknown"
