"""Re-run parse + align + export for already-downloaded papers into a NEW gt directory (append-only audits).

  python -m latex_corpus.reparse --work-dir ~/odv-ml-work/latex --old-gt ~/odv-ml-work/latex/gt --out-gt DIR [--ids a,b]

The document set is fixed by `--old-gt` (no coverage filter is re-applied: splits must not change); per paper the
license / title metadata and whether the arXiv-metadata fallback title was used are carried over from the old JSON.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .align import align_paper
from .export import to_a11y_ground_truth, write_gt
from .pdf_extract import extract_lines
from .tex_parse import apply_fallback_title, parse_tex_source


def reparse_one(old: dict, work: Path) -> dict:
    aid = old["id"]
    parsed = parse_tex_source(work / "unpacked" / aid.replace("/", "_"))
    if "fallback_title_from_arxiv_metadata" in (old.get("parseNotes") or []):
        apply_fallback_title(parsed, old.get("title") or "")
    pdf_lines, pdf_meta = extract_lines(work / "pdf" / f"{aid.replace('/', '_')}.pdf")
    aligned, stats = align_paper(parsed, pdf_lines)
    paper = {k: old.get(k) for k in ("id", "title", "license", "licenseUrl")}
    return to_a11y_ground_truth(parsed, aligned, stats, paper, pdf_meta)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--work-dir", type=Path, required=True)
    ap.add_argument("--old-gt", type=Path, required=True)
    ap.add_argument("--out-gt", type=Path, required=True)
    ap.add_argument("--ids", default="")
    a = ap.parse_args(argv)
    ids = [i for i in a.ids.split(",") if i] or sorted(p.stem for p in a.old_gt.glob("*.json"))
    failed = 0
    for n, aid in enumerate(ids, 1):
        old = json.loads((a.old_gt / f"{aid}.json").read_text(encoding="utf-8"))
        try:
            write_gt(a.out_gt / f"{aid}.json", reparse_one(old, a.work_dir))
        except Exception as e:  # keep the old file's absence visible; never silently fall back to stale labels
            failed += 1
            print(f"FAILED {aid}: {e}", file=sys.stderr)
        if n % 50 == 0:
            print(f"{n}/{len(ids)}", file=sys.stderr, flush=True)
    print(f"reparsed {len(ids) - failed}/{len(ids)}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
