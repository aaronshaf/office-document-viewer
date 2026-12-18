"""Extract PDF lines with word boxes via pdftotext -tsv (bbox-capable)."""

from __future__ import annotations

import csv
import io
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

try:
    csv.field_size_limit(sys.maxsize)
except OverflowError:
    csv.field_size_limit(2**31 - 1)


@dataclass
class PdfLine:
    page: int  # 1-based
    line: int  # 0-based on page
    text: str
    x0: float
    y0: float
    x1: float
    y1: float
    page_width: float
    page_height: float


def extract_lines(pdf_path: Path) -> tuple[list[PdfLine], dict]:
    """Return reading-order lines and page-layout stats.

    Uses poppler `pdftotext -tsv` (same word boxes as `-bbox-layout`, without
    the brittle XHTML). A PAGE row supplies page width/height.
    """
    proc = subprocess.run(
        ["pdftotext", "-tsv", str(pdf_path), "-"],
        check=False,
        capture_output=True,
        timeout=120,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError(f"pdftotext failed rc={proc.returncode}: {proc.stderr[:200]!r}")
    text = proc.stdout.decode("utf-8", errors="replace")
    reader = csv.DictReader(io.StringIO(text, newline=""), delimiter="\t")
    pages: dict[int, dict] = {}
    # (page, par, block, line) -> list of word dicts
    buckets: dict[tuple[int, str, str, str], list[dict]] = {}
    for row in reader:
        try:
            level = int(row.get("level") or 0)
            page = int(float(row.get("page_num") or 0))
        except ValueError:
            continue
        if page <= 0:
            continue
        left = _f(row.get("left"))
        top = _f(row.get("top"))
        width = _f(row.get("width"))
        height = _f(row.get("height"))
        token = (row.get("text") or "").strip()
        if level == 1 or token == "###PAGE###":
            pages[page] = {"width": width or 612.0, "height": height or 792.0}
            continue
        if token in {"###FLOW###", "###LINE###", "###BLOCK###"}:
            continue
        if level != 5 or not token:
            continue
        key = (page, row.get("par_num") or "0", row.get("block_num") or "0", row.get("line_num") or "0")
        buckets.setdefault(key, []).append(
            {"left": left, "top": top, "right": left + width, "bottom": top + height, "text": token}
        )

    by_page: dict[int, list[PdfLine]] = {}
    for (page, _par, _block, _ln), words in buckets.items():
        words.sort(key=lambda w: (w["top"], w["left"]))
        text = " ".join(w["text"] for w in words)
        text = " ".join(text.split())
        if not text:
            continue
        pw = pages.get(page, {}).get("width", 612.0)
        ph = pages.get(page, {}).get("height", 792.0)
        line = PdfLine(
            page=page,
            line=0,
            text=text,
            x0=min(w["left"] for w in words),
            y0=min(w["top"] for w in words),
            x1=max(w["right"] for w in words),
            y1=max(w["bottom"] for w in words),
            page_width=pw,
            page_height=ph,
        )
        by_page.setdefault(page, []).append(line)

    lines: list[PdfLine] = []
    page_stats: list[dict] = []
    for page in sorted(by_page):
        pw = pages.get(page, {}).get("width", 612.0)
        page_lines = _order_columns(by_page[page], pw)
        for i, ln in enumerate(page_lines):
            ln.line = i
        lines.extend(page_lines)
        xs = [(ln.x0 + ln.x1) / 2 for ln in page_lines]
        two = _is_twocolumn(xs, pw)
        page_stats.append({"page": page, "lines": len(page_lines), "twocolumn": two, "width": pw, "height": pages.get(page, {}).get("height", 792.0)})

    twocol_pages = sum(1 for p in page_stats if p["twocolumn"])
    meta = {
        "pages": len(page_stats),
        "lines": len(lines),
        "twocolumnPages": twocol_pages,
        "twocolumn": twocol_pages >= max(1, len(page_stats) // 2) if page_stats else False,
    }
    return lines, meta


def _f(value: str | None) -> float:
    try:
        return float(value or 0)
    except ValueError:
        return 0.0


def _is_twocolumn(mids: list[float], page_width: float) -> bool:
    if len(mids) < 8 or page_width <= 0:
        return False
    left = sum(1 for x in mids if x < page_width * 0.48)
    right = sum(1 for x in mids if x > page_width * 0.52)
    return left >= 3 and right >= 3 and left / len(mids) > 0.25 and right / len(mids) > 0.25


def _order_columns(lines: list[PdfLine], page_width: float) -> list[PdfLine]:
    if not lines:
        return lines
    mids = [(ln.x0 + ln.x1) / 2 for ln in lines]
    if not _is_twocolumn(mids, page_width):
        return sorted(lines, key=lambda ln: (ln.y0, ln.x0))
    left, right = [], []
    for ln in lines:
        mid = (ln.x0 + ln.x1) / 2
        (left if mid < page_width * 0.5 else right).append(ln)
    left.sort(key=lambda ln: (ln.y0, ln.x0))
    right.sort(key=lambda ln: (ln.y0, ln.x0))
    return left + right
