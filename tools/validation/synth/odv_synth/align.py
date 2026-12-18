"""Assign GT blocks to PDF pages via pdftotext; emit round-trip-compatible JSON."""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path
from typing import Any

from .model import Block, Document
from .textnorm import compact_text, normalize_a11y_text

MIN_COVERAGE = 0.95


_SEP = " zqxjzqxj "


def _pdftotext_pages(pdf_path: Path, mode: str) -> list[str]:
    proc = subprocess.run(
        ["pdftotext", mode, str(pdf_path), "-"],
        capture_output=True,
        timeout=60,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"pdftotext failed: {proc.stderr[:200]!r}")
    pages = proc.stdout.decode("utf-8", errors="replace").split("\f")
    # Drop trailing empty page from final form feed.
    while pages and pages[-1].strip() == "":
        pages.pop()
    return pages or [""]


def pdf_page_texts(pdf_path: Path, multi_reading_order: bool = False) -> list[str]:
    """Per-page text. With `multi_reading_order`, each page also carries the content-stream order text (after a
    separator that never occurs inside compact text), because `-layout` interleaves CSS columns and splits
    multi-line blocks (code, tables) that are contiguous in stream order."""
    layout = _pdftotext_pages(pdf_path, "-layout")
    if not multi_reading_order:
        return layout
    raw = _pdftotext_pages(pdf_path, "-raw")
    raw += [""] * (len(layout) - len(raw))
    return [lay + _SEP + r for lay, r in zip(layout, raw)]


def _page_compacts(pages: list[str]) -> list[str]:
    return [compact_text(p) for p in pages]


def assign_pages(blocks: list[Block], pages: list[str]) -> tuple[list[int | None], float]:
    """Return 1-based page for each block and coverage of content blocks."""
    comps = _page_compacts(pages)
    n = len(comps)
    assigned: list[int | None] = [None] * len(blocks)
    cursor = 0
    content_idx = [
        i
        for i, b in enumerate(blocks)
        if b.kind not in {"figure", "pagebreak"} and compact_text(b.text)
    ]
    hits = 0

    def search(compact: str, start: int) -> int | None:
        if not compact:
            return None
        for p in range(start, n):
            if compact in comps[p]:
                return p
        # Prefix: block split across pages — take the page with the longest prefix.
        min_len = min(16, len(compact))
        best_p, best_l = None, 0
        for p in range(start, n):
            hay = comps[p]
            # longest prefix of compact present in hay
            lo, hi = min_len, len(compact)
            found = 0
            while lo <= hi:
                mid = (lo + hi) // 2
                if compact[:mid] in hay:
                    found = mid
                    lo = mid + 1
                else:
                    hi = mid - 1
            if found > best_l:
                best_l, best_p = found, p
        if best_p is not None and best_l >= min_len:
            return best_p
        # Wrap from 0 if the cursor skipped the true page (rare).
        if start > 0:
            return search(compact, 0)
        return None

    for i in content_idx:
        b = blocks[i]
        c = compact_text(b.text)
        p = search(c, cursor)
        if p is None and b.kind == "table" and b.cells:
            # Match first header cell then walk.
            for cell in b.cells:
                cc = compact_text(cell.text)
                if len(cc) >= 3:
                    p = search(cc, cursor)
                    if p is not None:
                        break
        if p is not None:
            assigned[i] = p + 1
            cursor = p
            hits += 1
        elif b.role == "artifact":
            assigned[i] = max(1, cursor + 1)
            hits += 1

    coverage = hits / max(1, len(content_idx))
    return assigned, coverage


def _header_footer_patterns(doc: Document) -> list[str]:
    header = re.escape(normalize_a11y_text(doc.running_header))
    pats = [header] if header else []
    pats.append(r"(?:page\s+)?(?:\d+|[ivxlcdm]+)(?:\s*(?:/|of)\s*(?:\d+|[ivxlcdm]+))?")
    return pats


def _adjacencies(cells: list) -> list[dict[str, Any]]:
    by_row: dict[int, list] = {}
    by_col: dict[int, list] = {}
    for c in cells:
        by_row.setdefault(c.row, []).append(c)
        by_col.setdefault(c.col, []).append(c)
    pairs: list[dict[str, Any]] = []
    for row in by_row.values():
        row.sort(key=lambda x: x.col)
        for a, b in zip(row, row[1:]):
            pairs.append(
                {
                    "a": normalize_a11y_text(a.text),
                    "b": normalize_a11y_text(b.text),
                    "dir": "east",
                    "isHeaderA": a.is_header,
                }
            )
    for col in by_col.values():
        col.sort(key=lambda x: x.row)
        for a, b in zip(col, col[1:]):
            pairs.append(
                {
                    "a": normalize_a11y_text(a.text),
                    "b": normalize_a11y_text(b.text),
                    "dir": "south",
                    "isHeaderA": a.is_header,
                }
            )
    return pairs


def emit_ground_truth(
    doc: Document,
    pages: list[int | None],
    coverage: float,
    pdf_pages: int,
    renderer: str,
) -> dict[str, Any]:
    body_blocks: list[dict[str, Any]] = []
    headings: list[dict[str, Any]] = []
    list_items: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    footnotes: list[str] = []
    code_blocks: list[str] = []
    formulas: list[str] = []
    labeled: list[dict[str, Any]] = []

    for b, page in zip(doc.blocks, pages):
        pg = page or 1
        if b.kind in {"figure", "pagebreak"}:
            continue
        if b.kind == "footnote":
            footnotes.append(normalize_a11y_text(b.text))
            labeled.append({"role": "footnote", "text": b.text, "page": pg})
            continue
        if b.kind == "formula":
            formulas.append(b.text)
            labeled.append({"role": "formula", "text": b.text, "page": pg})
            # Not a round-trip body kind; omitted from bodyBlocks (line matcher uses `blocks`).
            continue
        if b.kind == "code":
            nt = normalize_a11y_text(b.text)
            code_blocks.append(nt)
            body_blocks.append({"kind": "code", "text": nt, "page": pg, "role": "other"})
            labeled.append({"role": "other", "text": b.text, "page": pg})
            continue
        if b.kind == "table":
            cells = [
                {
                    "row": c.row,
                    "col": c.col,
                    "text": c.text,
                    "isHeader": c.is_header,
                }
                for c in b.cells
            ]
            tables.append(
                {"cells": cells, "adjacencies": _adjacencies(b.cells), "style": b.extra.get("table_kind", "grid")}
            )
            body_blocks.append({"kind": "table", "text": normalize_a11y_text(b.text), "page": pg, "role": "table_cell"})
            for c in b.cells:
                labeled.append({"role": "table_cell", "text": c.text, "page": pg})
            continue
        if b.kind == "heading":
            wp = int(b.heading_wp_level or 1)
            wp = max(1, min(6, wp))
            headings.append({"text": normalize_a11y_text(b.text), "level": wp})
            body_blocks.append(
                {"kind": "heading", "text": normalize_a11y_text(b.text), "page": pg, "role": b.role}
            )
            labeled.append({"role": b.role, "text": b.text, "page": pg})
            continue
        if b.kind == "list":
            list_items.append(
                {
                    "text": normalize_a11y_text(b.text),
                    "ordered": bool(b.ordered),
                    "level": b.list_level,
                    "listId": b.list_id,
                }
            )
            body_blocks.append({"kind": "list", "text": normalize_a11y_text(b.text), "page": pg, "role": "list_item"})
            labeled.append({"role": "list_item", "text": b.text, "page": pg})
            continue
        # paragraph / quote
        bb: dict[str, Any] = {
            "kind": "paragraph",
            "text": normalize_a11y_text(b.text),
            "page": pg,
            "role": b.role,
        }
        if b.is_title:
            bb["isTitle"] = True
        body_blocks.append(bb)
        labeled.append({"role": b.role, "text": b.text, "page": pg})

    # Artifacts: running header + page numbers on every page (not in body stream).
    for p in range(1, max(1, pdf_pages) + 1):
        labeled.append({"role": "artifact", "text": doc.running_header, "page": p})
        labeled.append({"role": "artifact", "text": str(p), "page": p})

    return {
        "schema": "odv-a11y-gt/v1",
        "id": doc.doc_id,
        "title": doc.title,
        "renderer": renderer,
        "template": doc.style.template,
        "style": doc.style.as_dict(),
        "coverage": coverage,
        "pages": pdf_pages,
        "headingConvention": {
            "title": "h1",
            "wordHeadingN": "h(N+1) when Title is present, else hN",
            "matchLineGroundTruth": "titleMode=promote (default); Title-style paragraph → h1, Heading 1 → h2",
        },
        "bodyBlocks": body_blocks,
        "headings": headings,
        "listItems": list_items,
        "tables": tables,
        "footnotes": footnotes,
        "codeBlocks": code_blocks,
        "formulas": formulas,
        "headerFooterTemplates": _header_footer_patterns(doc),
        "blocks": labeled,
    }


def write_gt(path: Path, gt: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(gt, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
