"""Python mirror of the context features in packages/pdf-a11y/src/model/lineFeatures.ts (schema v3).

Derives `ctx_*` (neighbour) and `dh_*` (document font-size histogram) features from the columns that a
`--dump-features` JSONL already carries (fontSizePt, isBold, indentRatio, spaceAboveRatio, yRatio,
doc_bodySizePt, row order), so existing round-trip dumps - whose source PDFs are not always available - can be
upgraded without re-running the PDF pipeline.  `ctx_prevSameFamily` / `ctx_nextSameFamily` need font families,
which the dump does not carry: they are TS-only and absent from derived rows.

Parity with the TS implementation is checked by `test_ctx_features.py` (fixture generated from TS) and by
`ctx_features.py --verify REDUMP.jsonl` (derive from an old dump and compare to a fresh TS dump).

Usage:
  uv run python ctx_features.py --in combined.jsonl --out combined-hf.jsonl [--sources roundtrip,latex]
"""

from __future__ import annotations

import argparse
import itertools
import json
import math
import sys
from pathlib import Path
from typing import Any, Iterable, Iterator

CTX_NAMES = [
    "ctx_prevSizeRatio", "ctx_nextSizeRatio", "ctx_prevBoldDelta", "ctx_nextBoldDelta",
    "ctx_gapAboveLH", "ctx_gapBelowLH", "ctx_indentDeltaPrev", "ctx_indentDeltaNext",
    "ctx_isFirstOnPage", "ctx_isLastOnPage", "ctx_distFromFirstLine",
]  # TS also emits ctx_prevSameFamily / ctx_nextSameFamily (not derivable)
DH_NAMES = [
    "dh_sizeRank", "dh_sizeLineFrac", "dh_distinctSizes", "dh_distinctSizesAboveBody",
    "dh_clusterRank", "dh_clusterLineFrac",
]
DERIVED_NAMES = CTX_NAMES + DH_NAMES


def round_size(x: float) -> float:
    return math.floor(x * 2 + 0.5) / 2  # JS Math.round semantics (ties toward +inf)


def _median(xs: list[float]) -> float:
    xs = sorted(xs)
    m = len(xs) >> 1
    return xs[m] if len(xs) % 2 else (xs[m - 1] + xs[m]) / 2


def derive_doc(rows: list[dict[str, Any]]) -> None:
    """Adds the derived features to `row['features']` in place. `rows` = one document in dump order."""
    if not rows:
        return
    body = float(rows[0]["features"]["doc_bodySizePt"])
    body_r = round_size(body)
    by_page: dict[Any, list[dict[str, Any]]] = {}
    for r in rows:
        by_page.setdefault(r["page"], []).append(r)
    gaps: list[float] = []
    size_cnt: dict[float, int] = {}
    clus_cnt: dict[tuple[float, int], int] = {}
    n = 0
    for page in by_page.values():
        for i, r in enumerate(page):
            f = r["features"]
            rs = round_size(f["fontSizePt"])
            if i > 0 and rs == body_r and round_size(page[i - 1]["features"]["fontSizePt"]) == body_r:
                sa = f["spaceAboveRatio"]
                if sa is not None and sa * body > 0 and sa * body < body * 3:
                    gaps.append(sa * body)
            if r["text"].strip() == "":
                continue
            n += 1
            size_cnt[rs] = size_cnt.get(rs, 0) + 1
            ck = (rs, int(f["isBold"]))
            clus_cnt[ck] = clus_cnt.get(ck, 0) + 1
    lh = _median(gaps) if gaps else body * 1.2
    sizes = list(size_cnt)
    order = sorted(clus_cnt, key=lambda c: (-c[0], -c[1]))
    above_body = sum(1 for s in sizes if s > body_r)
    for page in by_page.values():
        first_y = page[0]["features"]["yRatio"]
        for i, r in enumerate(page):
            f = r["features"]
            prev = page[i - 1]["features"] if i > 0 else None
            nxt = page[i + 1]["features"] if i + 1 < len(page) else None
            size = f["fontSizePt"]
            rs = round_size(size)
            ck = (rs, int(f["isBold"]))
            sa = f["spaceAboveRatio"]
            sb = f["spaceBelowRatio"]
            f["ctx_prevSizeRatio"] = None if prev is None else prev["fontSizePt"] / size
            f["ctx_nextSizeRatio"] = None if nxt is None else nxt["fontSizePt"] / size
            f["ctx_prevBoldDelta"] = None if prev is None else f["isBold"] - prev["isBold"]
            f["ctx_nextBoldDelta"] = None if nxt is None else f["isBold"] - nxt["isBold"]
            f["ctx_gapAboveLH"] = None if sa is None else sa * body / lh
            f["ctx_gapBelowLH"] = None if sb is None else sb * body / lh
            f["ctx_indentDeltaPrev"] = None if prev is None else f["indentRatio"] - prev["indentRatio"]
            f["ctx_indentDeltaNext"] = None if nxt is None else f["indentRatio"] - nxt["indentRatio"]
            f["ctx_isFirstOnPage"] = 1 if i == 0 else 0
            f["ctx_isLastOnPage"] = 1 if i == len(page) - 1 else 0
            f["ctx_distFromFirstLine"] = f["yRatio"] - first_y
            f["dh_sizeRank"] = 1 + sum(1 for s in sizes if s > rs)
            f["dh_sizeLineFrac"] = size_cnt.get(rs, 0) / n if n else None
            f["dh_distinctSizes"] = len(sizes)
            f["dh_distinctSizesAboveBody"] = above_body
            idx = order.index(ck) if ck in order else -1
            f["dh_clusterRank"] = idx + 1 if idx >= 0 else None
            f["dh_clusterLineFrac"] = clus_cnt[ck] / n if n and idx >= 0 else None


def iter_docs(path: Path, sources: set[str] | None) -> Iterator[list[dict[str, Any]]]:
    with path.open(encoding="utf-8") as fh:
        rows = (json.loads(l) for l in fh if l.strip())
        for _, grp in itertools.groupby(rows, key=lambda r: r["doc"]):
            doc = list(grp)
            if sources is None or doc[0].get("source") in sources:
                yield doc


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--in", dest="inp", type=Path)
    ap.add_argument("--out", type=Path)
    ap.add_argument("--verify", type=Path, help="fresh TS dump: check derived == TS-computed ctx/dh columns")
    ap.add_argument("--sources", default="roundtrip,latex", help="comma list of `source` values to keep")
    a = ap.parse_args()
    if a.verify is not None:
        sys.exit(1 if verify(a.verify) else 0)
    if a.inp is None or a.out is None:
        ap.error("--in and --out are required")
    src = set(a.sources.split(","))
    nd = nr = 0
    with a.out.open("w", encoding="utf-8") as out:
        for doc in iter_docs(a.inp, src):
            derive_doc(doc)
            for r in doc:
                out.write(json.dumps(r, separators=(",", ":")) + "\n")
            nd += 1
            nr += len(doc)
    print(f"wrote {nr} rows / {nd} docs -> {a.out}", file=sys.stderr)




def verify(dump: Path, tol: float = 1e-9, max_docs: int | None = None) -> int:
    """Compares the derived features with the ones the TS function wrote into a fresh dump. Returns #mismatches."""
    bad = rows_n = docs_n = 0
    worst: dict[str, float] = {}
    for doc in iter_docs(dump, None):
        ts = [{k: r["features"].get(k) for k in DERIVED_NAMES} for r in doc]
        derive_doc(doc)
        for r, t in zip(doc, ts):
            rows_n += 1
            for k in DERIVED_NAMES:
                a, b = r["features"].get(k), t[k]
                if a is None or b is None:
                    ok = a is None and b is None
                else:
                    ok = abs(a - b) <= tol * max(1.0, abs(b))
                    worst[k] = max(worst.get(k, 0.0), abs(a - b))
                if not ok:
                    bad += 1
                    if bad <= 10:
                        print(f"MISMATCH {r['doc']} p{r['page']} l{r['line']} {k}: derived={a} ts={b}")
        docs_n += 1
        if max_docs is not None and docs_n >= max_docs:
            break
    print(f"verified {rows_n} rows / {docs_n} docs x {len(DERIVED_NAMES)} features: {bad} mismatches; max abs diff {max(worst.values(), default=0):.3g}")
    return bad


if __name__ == "__main__":
    main()
