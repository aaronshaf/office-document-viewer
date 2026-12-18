"""Combine feature dumps into one JSONL with the fixed per-document (group) hash split `splitVersion` 2.

Inputs (each a `--dump-features` JSONL; its own `split` field is ignored and overwritten):
  --roundtrip  round-trip set (DOCX/ODT -> LibreOffice PDF, GT from the source)
  --synth      synthetic generator corpus (always TRAIN; never evaluated on)
  --latex      arXiv LaTeX corpus; several dump files may be given (batch 1, batch 2, ...)
  --pmc        PMC Open Access corpus (batch 4; publisher PDF + JATS labels), `source` = pmc, same hash rule as latex
  --tagged     optional extra real PDFs with tagged-PDF GT (always TEST; skipped when absent)

Split rule (append-only, deterministic): the group key of a document is hashed with sha256 and mapped to
u in [0,1). Real documents: u < 0.6 -> train, u < 0.8 -> val, else test. Adding a document never moves another
one, and no group is in two splits. Groups merge near-duplicate variants of one source: `<id>-odt` with `<id>`,
and every `zenodo-<record>-*` file of one Zenodo record.

Each output row gets `source` in {synth, roundtrip, latex, tagged} and its `doc` is prefixed with the source
so ids from different corpora cannot collide. `--manifest` writes the doc -> split table (small, committed).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from collections import Counter
from pathlib import Path

SPLIT_VERSION = 5  # 2 = original corpus (latex batch 1); 3 = + latex batch 2; 4 = + latex batch 3; 5 = + PMC batch 4. Same hash rule: no old doc moved.
TRAIN_FRAC = 0.6
VAL_FRAC = 0.2  # test gets the remaining 0.2


def group_key(source: str, doc: str) -> str:
    base = re.sub(r"-odt$", "", doc)
    m = re.match(r"(zenodo-\d+)-", base)
    if m:
        base = m.group(1)
    return f"{source}:{base}"


def unit(key: str) -> float:
    return int.from_bytes(hashlib.sha256(key.encode("utf-8")).digest()[:8], "big") / 2**64


def assign(source: str, doc: str) -> str:
    if source.startswith("synth"):
        return "train"
    if source == "tagged":
        return "test"
    u = unit(group_key(source, doc))
    if u < TRAIN_FRAC:
        return "train"
    if u < TRAIN_FRAC + VAL_FRAC:
        return "val"
    return "test"


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--roundtrip", type=Path, required=True)
    p.add_argument("--synth", type=Path, required=True)
    p.add_argument(
        "--synth-extra",
        action="append",
        default=[],
        metavar="NAME=PATH",
        help="further synthetic batches as separate `source` values (NAME must start with `synth`, e.g. synth2=b2.jsonl); "
        "always TRAIN, and appended to the manifest without touching any existing assignment",
    )
    p.add_argument("--latex", type=Path, nargs="+", required=True)
    p.add_argument("--pmc", type=Path, nargs="*", default=[], help="PMC batch-4 dump files (source `pmc`)")
    p.add_argument("--tagged", type=Path)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--manifest", type=Path)
    p.add_argument(
        "--check-against",
        type=Path,
        help="earlier splits manifest: every doc in it must keep its split (append-only guard); new docs are counted",
    )
    a = p.parse_args()

    sources = [("roundtrip", a.roundtrip), ("synth", a.synth)] + [("latex", f) for f in a.latex] + [("pmc", f) for f in a.pmc]
    for spec in a.synth_extra:
        name, _, path = spec.partition("=")
        if not name.startswith("synth") or name == "synth" or not path:
            raise SystemExit(f"--synth-extra expects NAME=PATH with NAME like synth2, got {spec!r}")
        sources.append((name, Path(path)))
    if a.tagged is not None and a.tagged.exists():
        sources.append(("tagged", a.tagged))
    manifest: dict[str, dict[str, str]] = {}
    counts: Counter[tuple[str, str]] = Counter()
    docs_seen: dict[str, str] = {}
    groups: dict[str, str] = {}
    owner: dict[str, Path] = {}
    with a.out.open("w", encoding="utf-8") as out:
        for source, path in sources:
            with path.open(encoding="utf-8") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    row = json.loads(line)
                    doc = f"{source}/{row['doc']}"
                    split = assign(source, row["doc"])
                    g = group_key(source, row["doc"])
                    if groups.setdefault(g, split) != split:
                        raise SystemExit(f"group {g} split inconsistently")
                    if docs_seen.setdefault(doc, split) != split:
                        raise SystemExit(f"doc {doc} in two splits")
                    if owner.setdefault(doc, path) != path:
                        raise SystemExit(f"doc {doc} appears in two dump files")
                    row["doc"], row["split"], row["source"] = doc, split, source
                    counts[(source, split)] += 1
                    out.write(json.dumps(row, separators=(",", ":")) + "\n")
                    manifest[doc] = {"split": split, "group": g}
    print(f"splitVersion {SPLIT_VERSION}; rows by (source, split):")
    for k in sorted(counts):
        print(f"  {k[0]:9s} {k[1]:5s} lines={counts[k]:7d} docs={sum(1 for d, v in manifest.items() if d.startswith(k[0] + '/') and v['split'] == k[1])}")
    old: dict[str, str] = {}
    if a.check_against:
        old = json.loads(a.check_against.read_text(encoding="utf-8"))["docs"]
        moved = [d for d, sp in old.items() if d in manifest and manifest[d]["split"] != sp]
        missing = [d for d in old if d not in manifest]
        if moved:
            raise SystemExit(f"append-only violated: {len(moved)} docs changed split, e.g. {moved[:3]}")
        new = [d for d in manifest if d not in old]
        by = Counter(manifest[d]["split"] for d in new)
        print(f"append-only OK vs {a.check_against.name}: {len(old) - len(missing)} old docs unchanged, "
              f"{len(missing)} old docs absent from inputs, {len(new)} new docs {dict(by)}")
    if a.manifest:
        a.manifest.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "splitVersion": SPLIT_VERSION,
            "rule": "sha256(groupKey)[:8]/2^64: real <0.6 train, <0.8 val, else test; synth* always train; tagged always test",
            # with --check-against the manifest is `old docs + new docs` (docs of the old manifest that this run
            # did not read, e.g. a synthetic batch passed in an earlier run, are carried over unchanged)
            "docs": {d: sp for d, sp in sorted({**(old if a.check_against else {}), **{d: v["split"] for d, v in manifest.items()}}.items())},
        }
        a.manifest.write_text(json.dumps(payload, indent=1) + "\n", encoding="utf-8")
        print(f"manifest -> {a.manifest}")


if __name__ == "__main__":
    main()
