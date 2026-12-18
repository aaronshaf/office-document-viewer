"""Align TeX source blocks to PDF lines (compact-text containment + monotone cursor)."""

from __future__ import annotations

import re
from dataclasses import dataclass

from .pdf_extract import PdfLine
from .tex_parse import ParsedPaper, SourceBlock, compact_text, normalize_a11y_text

CAPTION_RE = re.compile(r"^(?:figure|fig\.?|table|chart|diagram|scheme|plate|listing)\s*[\divx]+", re.I)
PAGE_NUM_RE = re.compile(r"^\s*[\divxlcdm]+\s*$", re.I)
ARXIV_STAMP_RE = re.compile(r"arxiv:\d{4}\.\d{4,5}", re.I)
EMAIL_RE = re.compile(r"\b[\w.+-]+@[\w.-]+\.\w{2,}\b")
APPENDIX_RE = re.compile(r"^appendix\s+[a-z0-9]+\.?\s*", re.I)
BRACKET_NUM_RE = re.compile(r"^\[\d+\]\s*")
AFFILIATION_RE = re.compile(
    r"\b(?:university|universit[eé]|department|dept\.|institute|college|laboratory|laboratoire|"
    r"school of|faculty of|gmbh|inc\.|ltd\.)\b",
    re.I,
)
LONG_LINE = 16
WINDOW_BEHIND = 6
WINDOW_AHEAD = 20
TOKEN_COVERAGE = 0.55
MARGIN_BAND = 0.14


@dataclass
class AlignedLine:
    page: int
    line: int
    text: str
    label: str
    matched: bool
    reason: str
    score: float
    block_index: int | None = None


def _tokens(text: str) -> list[str]:
    return re.findall(r"[0-9a-z]+", normalize_a11y_text(text))


def _is_math_line(text: str) -> bool:
    compact = compact_text(text)
    letters = sum(ch.isalpha() for ch in text)
    stripped = re.sub(r"\s+", "", text)
    if not stripped:
        return False
    if letters <= 2 and len(stripped) >= 4:
        return True
    if compact and len(compact) < 0.35 * len(stripped) and len(stripped) >= 6:
        return True
    if re.fullmatch(r"[\s0-9=+\-−–—()\[\]{}.,;:|<>≤≥×÷±∞∑∫√∂^_/*\\]+", text):
        return True
    symbols = sum(not ch.isalnum() and not ch.isspace() for ch in text)
    if letters > 0 and symbols >= letters and len(stripped) >= 8:
        return True
    return False


def _in_margin(ln: PdfLine) -> bool:
    h = ln.page_height or 0
    if h <= 0:
        return False
    lo = min(ln.y0, ln.y1)
    hi = max(ln.y0, ln.y1)
    return lo < MARGIN_BAND * h or h - hi < MARGIN_BAND * h


def _line_variants(text: str) -> list[str]:
    norm = normalize_a11y_text(text)
    variants = [compact_text(norm)]
    stripped = re.sub(
        r"^\s*(?:[\u2022\u00b7\u25e6*+\-–—]|\d+[.)]|[a-zA-Z][.)]|[ivxlcdmIVXLCDM]+[.)])\s+",
        "",
        text,
    )
    variants.append(compact_text(stripped))
    no_sec = re.sub(r"^\s*\d+(?:\.\d+)*\s+", "", norm)
    variants.append(compact_text(no_sec))
    variants.append(compact_text(APPENDIX_RE.sub("", norm)))
    variants.append(compact_text(BRACKET_NUM_RE.sub("", norm)))
    # running headers sometimes insert a space between every letter of the title
    squeezed = re.sub(r"(?<=[A-Za-z])\s+(?=[A-Za-z])", "", text)
    if squeezed != text:
        variants.append(compact_text(squeezed))
    out: list[str] = []
    for v in variants:
        if v and v not in out:
            out.append(v)
    return out


def align_paper(parsed: ParsedPaper, pdf_lines: list[PdfLine]) -> tuple[list[AlignedLine], dict]:
    gt_blocks: list[tuple[SourceBlock, str]] = []
    for b in parsed.blocks:
        if b.kind == "table" and b.cells:
            for cell in b.cells:
                t = (cell.get("text") or "").strip()
                cc = compact_text(t)
                if cc:
                    gt_blocks.append(
                        (
                            SourceBlock(kind="table", text=t, role="table_cell", source_cmd="cell"),
                            cc,
                        )
                    )
            rows: dict[int, list[str]] = {}
            for cell in b.cells:
                rows.setdefault(int(cell.get("row") or 0), []).append(cell.get("text") or "")
            for texts in rows.values():
                joined = " ".join(t for t in texts if t)
                cc = compact_text(joined)
                if cc:
                    gt_blocks.append(
                        (
                            SourceBlock(kind="table", text=joined, role="table_cell", source_cmd="row"),
                            cc,
                        )
                    )
        c = compact_text(b.text)
        if c:
            gt_blocks.append((b, c))
    for fn in parsed.footnotes:
        c = compact_text(fn)
        if c:
            dummy = SourceBlock(kind="paragraph", text=fn, role="footnote", source_cmd="footnote")
            gt_blocks.append((dummy, c))

    haystack_parts = [c for _, c in gt_blocks]
    haystack = "|".join(haystack_parts)
    starts: list[int] = []
    off = 0
    for c in haystack_parts:
        starts.append(off)
        off += len(c) + 1
    block_tokens = [_tokens(b.text) for b, _ in gt_blocks]
    cursor = 0
    results: list[AlignedLine] = []

    def block_at_offset(offset: int) -> int:
        lo, hi = 0, len(starts) - 1
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if starts[mid] <= offset:
                lo = mid
            else:
                hi = mid - 1
        return lo

    def nearest(idxs: list[int]) -> int | None:
        best = None
        best_d = 10**9
        for idx in idxs:
            d = idx - cursor
            d = d if d >= 0 else -d * 2 + 1
            if d < best_d:
                best_d = d
                best = idx
        return best

    labeled = 0
    skipped_math = 0
    empty = 0
    eligible = 0

    def repeat_key(t: str) -> str:
        return re.sub(r"\d+", "", compact_text(t))

    pages_by_key: dict[str, set[int]] = {}
    for ln in pdf_lines:
        k = repeat_key(ln.text)
        if len(k) >= 8:
            pages_by_key.setdefault(k, set()).add(ln.page)

    for ln in pdf_lines:
        text = ln.text.strip()
        if not text:
            empty += 1
            results.append(
                AlignedLine(ln.page, ln.line, text, "other", False, "empty", 0.0)
            )
            continue

        compact_line_list = _line_variants(text)
        compact0 = compact_line_list[0] if compact_line_list else ""

        # artifacts: standalone page numbers in the margin band
        if _in_margin(ln) and PAGE_NUM_RE.match(text):
            eligible += 1
            labeled += 1
            results.append(
                AlignedLine(ln.page, ln.line, text, "artifact", True, "artifact-template", 1.0)
            )
            continue

        rk = repeat_key(text)
        if rk and len(pages_by_key.get(rk, ())) >= 3 and (_in_margin(ln) or len(compact0) <= 80):
            eligible += 1
            labeled += 1
            results.append(
                AlignedLine(ln.page, ln.line, text, "artifact", True, "artifact-repeated", 1.0)
            )
            continue

        if ARXIV_STAMP_RE.search(text) or EMAIL_RE.search(text.replace(" ", "")):
            eligible += 1
            labeled += 1
            results.append(
                AlignedLine(ln.page, ln.line, text, "artifact", True, "artifact-template", 1.0)
            )
            continue

        if compact0 in {"abstract", "references", "bibliography", "acknowledgements", "acknowledgments"}:
            eligible += 1
            labeled += 1
            results.append(AlignedLine(ln.page, ln.line, text, "body", True, "exact", 1.0))
            continue

        # TOC dot leaders → body (same as TS matcher)
        if re.search(r"(?:\.\s*){4,}\s*[\divxlcdm]*\s*$", text, re.I):
            eligible += 1
            labeled += 1
            results.append(AlignedLine(ln.page, ln.line, text, "body", True, "toc", 0.9))
            continue

        if _is_math_line(text):
            skipped_math += 1
            # still try formula containment; do not penalize coverage on failure
            hit = None
            for vi, (b, c) in enumerate(gt_blocks):
                if b.role == "formula" and compact0 and (compact0 in c or (len(c) >= 8 and c in compact0)):
                    hit = vi
                    break
            if hit is not None:
                cursor = hit
                results.append(
                    AlignedLine(ln.page, ln.line, text, "formula", True, "contained", 0.8, hit)
                )
            else:
                results.append(
                    AlignedLine(ln.page, ln.line, text, "formula", False, "math-skip", 0.0)
                )
            continue

        eligible += 1
        if not compact0:
            results.append(AlignedLine(ln.page, ln.line, text, "other", False, "unmatched", 0.0))
            continue

        idxs: list[int] = []
        reason = "unmatched"
        score = 0.0
        for needle in compact_line_list:
            if not needle:
                continue
            # exact block compact
            for vi, (_, c) in enumerate(gt_blocks):
                if c == needle:
                    idxs.append(vi)
            if idxs:
                reason = "exact"
                score = 1.0
                break
            if len(needle) >= 6:
                found = 0
                start_from = 0
                while found < 40:
                    at = haystack.find(needle, start_from)
                    if at < 0:
                        break
                    idxs.append(block_at_offset(at))
                    start_from = at + 1
                    found += 1
                if idxs:
                    reason = "contained"
                    score = min(1.0, len(needle) / 40)
                    break

        if not idxs:
            # reverse containment: PDF line is the heading plus a prefix ("Appendix B. …")
            for vi, (b, c) in enumerate(gt_blocks):
                if len(c) < 12:
                    continue
                if any(c in needle for needle in compact_line_list if len(needle) >= len(c)):
                    idxs.append(vi)
            if idxs:
                reason = "contained"
                score = 0.85

        if not idxs and len(compact0) >= LONG_LINE:
            # token coverage near cursor
            toks = set(_tokens(text))
            if toks:
                lo = max(0, cursor - WINDOW_BEHIND)
                hi = min(len(gt_blocks), cursor + WINDOW_AHEAD)
                best_i, best_cov = None, 0.0
                for vi in range(lo, hi):
                    bt = set(block_tokens[vi])
                    if not bt:
                        continue
                    cov = len(toks & bt) / max(1, len(toks))
                    if cov > best_cov:
                        best_cov, best_i = cov, vi
                if best_i is not None and best_cov >= TOKEN_COVERAGE:
                    idxs = [best_i]
                    reason = "tokens"
                    score = best_cov

        if not idxs:
            if ln.page <= 2 and AFFILIATION_RE.search(text):
                eligible += 1
                labeled += 1
                results.append(
                    AlignedLine(ln.page, ln.line, text, "artifact", True, "artifact-template", 0.7)
                )
                continue
            # Tiny fragments (table crumbs, hyphen tails) are not counted against coverage.
            if len(compact0) < 6:
                eligible -= 1
                results.append(AlignedLine(ln.page, ln.line, text, "other", False, "fragment-skip", 0.0))
                continue
            results.append(AlignedLine(ln.page, ln.line, text, "other", False, "unmatched", 0.0))
            continue

        uniq = sorted(set(idxs))
        # short lines: restrict to window around cursor
        if len(compact0) < LONG_LINE:
            uniq = [i for i in uniq if cursor - WINDOW_BEHIND <= i <= cursor + WINDOW_AHEAD] or uniq
        chosen = nearest(uniq)
        if chosen is None:
            results.append(AlignedLine(ln.page, ln.line, text, "other", False, "unmatched", 0.0))
            continue
        block, _ = gt_blocks[chosen]
        cursor = chosen
        role = block.role
        if role == "body" and CAPTION_RE.match(text.strip()) and len(compact0) <= 160:
            role = "caption"
        labeled += 1
        results.append(
            AlignedLine(ln.page, ln.line, text, role, True, reason, score, chosen)
        )

    coverage = labeled / eligible if eligible else 0.0
    stats = {
        "pdfLines": len(pdf_lines),
        "eligible": eligible,
        "labeled": labeled,
        "unmatched": eligible - labeled,
        "skippedMath": skipped_math,
        "empty": empty,
        "coverage": round(coverage, 4),
        "gtBlocks": len(gt_blocks),
        "reasons": {},
    }
    for r in results:
        stats["reasons"][r.reason] = stats["reasons"].get(r.reason, 0) + 1
    return results, stats
