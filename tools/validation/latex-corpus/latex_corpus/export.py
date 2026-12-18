"""Serialize parsed+aligned papers into the TS A11yGroundTruth JSON shape."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .align import AlignedLine
from .config import BIBITEM_ROLE, HEADING_MAP
from .tex_parse import ParsedPaper, normalize_a11y_text


def to_a11y_ground_truth(
    parsed: ParsedPaper,
    aligned: list[AlignedLine],
    stats: dict[str, Any],
    paper: dict[str, Any],
    pdf_meta: dict[str, Any],
) -> dict[str, Any]:
    body_blocks: list[dict[str, Any]] = []
    headings: list[dict[str, Any]] = []
    list_items: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    code_blocks: list[str] = []
    footnotes = [normalize_a11y_text(f) for f in parsed.footnotes if f]

    for b in parsed.blocks:
        if b.is_title:
            body_blocks.append({"kind": "paragraph", "text": b.text, "isTitle": True})
            continue
        if b.kind == "heading":
            body_blocks.append({"kind": "heading", "text": b.text})
            headings.append({"text": b.text, "level": int(b.heading_level or 1)})
            continue
        if b.kind == "list":
            body_blocks.append({"kind": "list", "text": b.text})
            list_items.append(
                {
                    "text": b.text,
                    "ordered": bool(b.ordered),
                    "level": int(b.list_level or 0),
                    "listId": b.list_id or "list",
                }
            )
            continue
        if b.kind == "code":
            body_blocks.append({"kind": "code", "text": b.text})
            code_blocks.append(b.text)
            continue
        if b.kind == "table":
            body_blocks.append({"kind": "table", "text": b.text})
            tables.append({"cells": b.cells, "adjacencies": _adjacencies(b.cells)})
            continue
        if b.role == "formula":
            # Not a first-class A11yBodyBlockKind; keep as paragraph for bench
            # plus a dedicated formulas[] list for the dump adapter overlay.
            continue
        if b.role == "caption":
            body_blocks.append({"kind": "paragraph", "text": b.text})
            continue
        if b.kind == "paragraph":
            body_blocks.append({"kind": "paragraph", "text": b.text})

    labeled_blocks = []
    page_for_block: dict[int, int] = {}
    for al in aligned:
        if al.matched and al.block_index is not None:
            page_for_block.setdefault(al.block_index, al.page)
    for i, b in enumerate(parsed.blocks):
        labeled_blocks.append(
            {
                "role": b.role,
                "text": b.text,
                "page": page_for_block.get(i),
                "kind": b.kind,
                "source": b.source_cmd,
            }
        )

    pdf_lines_out = [
        {
            "page": al.page,
            "line": al.line,
            "text": al.text,
            "label": al.label,
            "matched": al.matched,
            "reason": al.reason,
            "score": al.score,
        }
        for al in aligned
    ]

    return {
        "id": paper["id"],
        "title": paper.get("title") or parsed.title,
        "license": paper.get("license"),
        "licenseUrl": paper.get("licenseUrl"),
        "headingMap": HEADING_MAP,
        "bibitemRole": BIBITEM_ROLE,
        # Serializable A11yGroundTruth (body4Grams recomputed by the TS adapter).
        "bodyBlocks": body_blocks,
        "headings": headings,
        "listItems": list_items,
        "tables": tables,
        "footnotes": footnotes,
        "codeBlocks": code_blocks,
        "headerFooterTemplates": [],
        "formulas": parsed.formulas,
        "captions": parsed.captions,
        "blocks": labeled_blocks,
        "pdfLines": pdf_lines_out,
        "alignment": stats,
        "layout": {
            "documentclass": parsed.documentclass,
            "texTwocolumn": parsed.twocolumn,
            "pdfTwocolumn": pdf_meta.get("twocolumn", False),
            "pages": pdf_meta.get("pages"),
            "mathDisplayCount": parsed.math_display_count,
        },
        "parseNotes": parsed.parse_notes,
        "mainFile": parsed.main_file,
        "sourceHeadings": [{"cmd": c, "text": t} for c, t in parsed.headings_src],
    }


def _adjacencies(cells: list[dict[str, Any]]) -> list[dict[str, Any]]:
    pairs: list[dict[str, Any]] = []
    by_row: dict[int, list[dict[str, Any]]] = {}
    by_col: dict[int, list[dict[str, Any]]] = {}
    for cell in cells:
        by_row.setdefault(cell["row"], []).append(cell)
        by_col.setdefault(cell["col"], []).append(cell)
    for row in by_row.values():
        row.sort(key=lambda c: c["col"])
        for a, b in zip(row, row[1:]):
            pairs.append({"a": a["text"], "b": b["text"], "dir": "east", "isHeaderA": a.get("isHeader", False)})
    for col in by_col.values():
        col.sort(key=lambda c: c["row"])
        for a, b in zip(col, col[1:]):
            pairs.append({"a": a["text"], "b": b["text"], "dir": "south", "isHeaderA": a.get("isHeader", False)})
    return pairs


def write_gt(path: Path, doc: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def manifest_entry(paper: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": paper["id"],
        "license": paper.get("license"),
        "licenseUrl": paper.get("licenseUrl"),
        "title": paper.get("title"),
        "pdfUrl": paper.get("pdfUrl") or f"https://arxiv.org/pdf/{paper['id']}.pdf",
        "srcUrl": paper.get("srcUrl") or f"https://arxiv.org/e-print/{paper['id']}",
        "absUrl": paper.get("absUrl") or f"https://arxiv.org/abs/{paper['id']}",
        "pdfSha256": paper.get("pdfSha256"),
        "primaryCategory": paper.get("primaryCategory") or paper.get("searchCat"),
        "categories": paper.get("categories") or [],
    }
