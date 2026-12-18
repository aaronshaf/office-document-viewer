"""Apply audited arXiv labels to an existing combined dump WITHOUT touching features, rows or splits.

  audit_merge.py --base combined3.jsonl --new-dumps s_aa.jsonl s_ab.jsonl ... --out combined-audit.jsonl \
      --test-audited-out test-audited.jsonl

For every `source == latex` row of the base file the (doc, page, line) row of the re-dumped corpus must exist with the
same text prefix. TEST-v3 stays FROZEN: in `--out`, TRAIN/VAL latex rows get the audited `label`/`matched`, TEST rows keep
the v3 ones; every latex row carries both sets (`label_v3`/`matched_v3`, `label_audit`/`matched_audit`). The audited
TEST labels go to a separate file (`--test-audited-out`, TEST rows only, `label` = audited) so a model can be scored
against either. Round-trip and synthetic rows are copied verbatim. Features, rows and the doc -> split assignment never
change (splits-v3.json stays valid; no new splitVersion).
"""
from __future__ import annotations

import argparse
import collections
import json
from pathlib import Path


def load_new(paths: list[Path], doc_prefix: str = "") -> dict[tuple[str, int, int], tuple[str, int, str]]:
    new: dict[tuple[str, int, int], tuple[str, int, str]] = {}
    for p in paths:
        with p.open() as fh:
            for line in fh:
                r = json.loads(line)
                new[(doc_prefix + r["doc"], r["page"], r["line"])] = (r["label"], r["matched"], r["text"])
    return new


def merge(base: Path, new_dumps: list[Path], out: Path, test_audited_out: Path | None = None, doc_prefix: str = "") -> dict:
    new = load_new(new_dumps, doc_prefix)
    stats: collections.Counter = collections.Counter()
    transitions: collections.Counter = collections.Counter()
    seen = set()
    fta = test_audited_out.open("w") if test_audited_out is not None else None
    with base.open() as fi, out.open("w") as fo:
        for line in fi:
            r = json.loads(line)
            ta = None
            if r.get("source") == "latex":
                key = (r["doc"], r["page"], r["line"])
                hit = new.get(key)
                if hit is None or hit[2] != r["text"]:
                    raise SystemExit(f"row {key} missing or text differs in the re-dump")
                seen.add(key)
                r["label_v3"], r["matched_v3"] = r["label"], r.get("matched", 1)
                r["label_audit"], r["matched_audit"] = hit[0], hit[1]
                if r["split"] == "test":
                    ta = dict(r, label=hit[0], matched=hit[1])  # TEST-v3 stays frozen in `r`
                else:
                    r["label"], r["matched"] = hit[0], hit[1]
                stats["latex_rows"] += 1
                if hit[0] != r["label_v3"]:
                    stats["latex_rows_changed"] += 1
                    transitions[(r["split"], r["label_v3"], hit[0])] += 1
            else:
                stats["other_rows"] += 1
            fo.write(json.dumps(r) + "\n")
            if fta is not None and r["split"] == "test":
                fta.write(json.dumps(ta if ta is not None else r) + "\n")
    if fta is not None:
        fta.close()
    extra = set(new) - seen
    if extra:
        raise SystemExit(f"{len(extra)} re-dumped rows have no base row (line sets differ)")
    return {"stats": dict(stats), "transitions": {"|".join(k): v for k, v in transitions.most_common()}}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", type=Path, required=True)
    ap.add_argument("--new-dumps", type=Path, nargs="+", required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--test-audited-out", type=Path)
    ap.add_argument("--doc-prefix", default="", help="prepended to the re-dump doc ids (arXiv dumps use bare ids; the base has `latex/`)")
    ap.add_argument("--report", type=Path)
    a = ap.parse_args()
    rep = merge(a.base, a.new_dumps, a.out, a.test_audited_out, a.doc_prefix)
    if a.report:
        a.report.write_text(json.dumps(rep, indent=1) + "\n")
    print(json.dumps(rep["stats"]))
