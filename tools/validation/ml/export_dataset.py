"""Write the canonical audited line-role dataset as a versioned float32 parquet (no re-dumping needed downstream).

  uv run --with pyarrow python export_dataset.py --combined combined-audit.jsonl --out ~/odv-ml-work/datasets/v4-audit-2026-12-18 \
      --version v4-audit-2026-12-18 --splits splits/splits-v3.json

One row per PDF text line. Features are float32 columns (NaN = missing), exactly the dump's `features` object (outline_*
included; the real-only recipe excludes `^outline_`). Labels: `label_v3` is the frozen original label of every split
(TEST-v3 included); `label_audit` is the audited label (arXiv rows only differ; round-trip rows are identical). Train on
`label_audit` for TRAIN/VAL; report TEST against both `label_v3` and `label_audit`.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

from classes import CLASSES

META = ["doc", "split", "source", "page", "line", "text", "heuristic", "label_v3", "label_audit", "matched_v3", "matched_audit"]


def build(combined: Path, out: Path, version: str, splits: Path | None, chunk: int = 100_000) -> dict:
    out.mkdir(parents=True, exist_ok=True)
    feats: list[str] | None = None
    writer = None
    n = 0
    buf: list[dict] = []
    schema = None

    def flush() -> None:
        nonlocal writer, schema
        if not buf:
            return
        cols: dict[str, list] = {k: [] for k in META}
        cols.update({f: [] for f in feats or []})
        for r in buf:
            lv3 = r.get("label_v3", r["label"]) if r.get("source") == "latex" else r["label"]
            la = r.get("label_audit", r["label"]) if r.get("source") == "latex" else r["label"]
            mv3 = r.get("matched_v3", r.get("matched", 1)) if r.get("source") == "latex" else r.get("matched", 1)
            ma = r.get("matched_audit", r.get("matched", 1)) if r.get("source") == "latex" else r.get("matched", 1)
            vals = [r["doc"], r["split"], r.get("source", "real"), r["page"], r["line"], r["text"].encode("utf-8", "replace").decode("utf-8"), r["heuristic"], lv3, la, mv3, ma]
            for k, v in zip(META, vals):
                cols[k].append(v)
            f = r["features"]
            for name in feats or []:
                x = f.get(name)
                cols[name].append(float("nan") if x is None else float(x))
        arrays = {k: pa.array(v, type=pa.float32() if k in (feats or []) else None) for k, v in cols.items()}
        for k in ("page", "line"):
            arrays[k] = pa.array(cols[k], type=pa.int32())
        for k in ("matched_v3", "matched_audit"):
            arrays[k] = pa.array(cols[k], type=pa.int8())
        table = pa.table(arrays)
        if writer is None:
            schema = table.schema
            writer = pq.ParquetWriter(out / "lines.parquet", schema, compression="zstd")
        writer.write_table(table.cast(schema))
        buf.clear()

    with combined.open() as fh:
        for line in fh:
            r = json.loads(line)
            if feats is None:
                feats = sorted(r["features"])
            buf.append(r)
            n += 1
            if len(buf) >= chunk:
                flush()
    flush()
    assert writer is not None
    writer.close()
    columns = [(f.name, str(f.type)) for f in schema]
    schema_hash = hashlib.sha256(json.dumps({"columns": columns, "classes": CLASSES}, sort_keys=True).encode()).hexdigest()[:16]
    meta = {
        "version": version, "rows": n, "columns": columns, "classes": CLASSES, "featureNames": feats, "schemaHash": schema_hash,
        "splitsManifest": splits.name if splits else None,
        "splitsSha256": hashlib.sha256(splits.read_bytes()).hexdigest()[:16] if splits else None,
    }
    (out / "schema.json").write_text(json.dumps(meta, indent=1) + "\n")
    return meta


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--combined", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--version", required=True)
    ap.add_argument("--splits", type=Path)
    a = ap.parse_args()
    m = build(a.combined, a.out, a.version, a.splits)
    print(json.dumps({k: m[k] for k in ("version", "rows", "schemaHash")}))
