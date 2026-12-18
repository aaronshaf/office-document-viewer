"""Label audit (ML-N): cluster confident out-of-fold disagreements by (corpus, class pair, doc type, line pattern).

Inputs (all under the work dir, never committed): the `audit_cache.py` npz, the `audit_oof.py` OOF npz (TRAIN+VAL
documents only; TEST rows are never scored here) and the arXiv ground-truth JSONs (`gt/*.json`, for documentclass,
page count, heading commands and parse notes).

    uv run python label_audit.py --cache real-v3.npz --oof oof-v3.npz --gt-dir ~/odv-ml-work/latex/gt \
        --out-json clusters.json --out-md clusters.md --doc-report doctypes.json
"""
from __future__ import annotations

import argparse
import collections
import json
import re
from pathlib import Path

import numpy as np

from classes import CLASSES

BOOK_CLASSES = {"book", "report", "memoir", "scrbook", "scrreprt", "ucbthesis", "uiucthesis2021", "mitthesis"}


def doc_kind(cls: str | None, pages: int | None, has_chapter: bool) -> str:
    p = pages or 0
    if has_chapter or (cls or "").lower() in BOOK_CLASSES or "thesis" in (cls or "").lower() or p >= 80:
        return "thesis/book"
    return "long-paper(25-79p)" if p >= 25 else "paper(<25p)"


def load_doc_meta(gt_dir: Path) -> dict[str, dict]:
    meta: dict[str, dict] = {}
    for f in sorted(gt_dir.glob("*.json")):
        g = json.loads(f.read_text())
        cmds = collections.Counter(h["cmd"] for h in g.get("sourceHeadings", []))
        lay = g.get("layout", {})
        notes = g.get("parseNotes", [])
        has_chapter = cmds.get("chapter", 0) > 0
        meta["latex/" + f.stem] = {
            "documentclass": lay.get("documentclass"),
            "pages": lay.get("pages"),
            "hasChapter": has_chapter,
            "hasPart": cmds.get("part", 0) > 0,
            "fallbackTitle": "fallback_title_from_arxiv_metadata" in notes,
            "missingInput": any(n.startswith("missing_input") for n in notes),
            "coverage": g.get("alignment", {}).get("coverage"),
            "headingCmds": dict(cmds),
            "kind": doc_kind(lay.get("documentclass"), lay.get("pages"), has_chapter),
        }
    return meta


def load_pmc_meta(manifest: Path) -> dict[str, dict]:
    """PMC batch 4: doc type = publisher (the template family) + two-column flag; keys are `pmc/<id>` like the dump docs."""
    out: dict[str, dict] = {}
    for p in json.loads(manifest.read_text())["papers"]:
        pub = (p.get("publisher") or "?")[:28]
        out["pmc/" + p["id"]] = {"kind": f"{pub}{'/2col' if p.get('twocolumn') else '/1col'}"}
    return out


def pattern(text: str, size_ratio: float, bold: float) -> str:
    s = text.strip()
    compact = re.sub(r"[\W_]+", "", s)
    letters = sum(c.isalpha() for c in s)
    if len(compact) <= 2:
        return "single-char"
    if re.fullmatch(r"[\d\W]+", s):
        return "digits/punct"
    if re.match(r"^\[\d+\]\s", s) or re.match(r"^\d{1,3}\.\s+[A-Z]", s):
        return "bib-numbered"
    if re.match(r"^(chapter|appendix|part|section)\b", s, re.I):
        return "chapter/appendix/part-keyword"
    if re.match(r"^(\d+(\.\d+)*|[A-Z](\.\d+)*|[IVX]+)\.?\s+\S", s) and len(s) < 90:
        return "numbered-heading-like"
    if re.search(r"\s\d{1,4}$", s) and len(s) > 8 and len(s) < 100:
        return "trailing-page-number"
    if re.match(r"^(figure|fig\.|table|algorithm|listing)\s*\d", s, re.I):
        return "caption-start"
    if s.endswith("-"):
        return "hyphen-end"
    if len(s) >= 8 and letters / len(s) < 0.5:
        return "math-heavy"
    if s.isupper() and len(s) > 3:
        return "all-caps"
    if len(s) < 40 and (bold or size_ratio > 1.1):
        return "short-emphasised"
    return "running-text" if len(s) >= 40 else "short-text"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", type=Path, required=True)
    ap.add_argument("--oof", type=Path, required=True)
    ap.add_argument("--gt-dir", type=Path, required=True)
    ap.add_argument("--pmc-manifest", type=Path, help="manifest-pmc.json: cluster `pmc` rows by publisher / column layout")
    ap.add_argument("--labels", choices=("v3", "audit"), default="v3", help="which label set the OOF run was trained / is audited against")
    ap.add_argument("--min-conf", type=float, default=0.8)
    ap.add_argument("--top", type=int, default=50)
    ap.add_argument("--examples", type=int, default=4)
    ap.add_argument("--counts-out", type=Path, help="also write {corpus|label->pred|doc type|pattern: lines} for EVERY cluster (matcher dropped from the key), "
                    "so a later run on audited labels can be compared cluster by cluster")
    ap.add_argument("--out-json", type=Path, required=True)
    ap.add_argument("--out-md", type=Path)
    ap.add_argument("--doc-report", type=Path)
    a = ap.parse_args()

    d = np.load(a.cache, allow_pickle=True)
    o = np.load(a.oof)
    idx, proba = o["idx"], o["proba"]
    assert not (d["split"][idx] == "test").any(), "TEST rows must never enter the audit"
    names = list(d["names"])
    sr = d["x"][idx, names.index("fontSizeRatioToBody")]
    bold = d["x"][idx, names.index("isBold")]
    ycol, mcol = ("y", "matched") if a.labels == "v3" else ("y_audit", "matched_audit")
    y, text, doc, src, m, page = (d[k][idx] for k in (ycol, "text", "doc", "source", mcol, "page"))
    pred = proba.argmax(1)
    conf = proba.max(1)
    meta = load_doc_meta(a.gt_dir) if a.gt_dir.is_dir() else {}
    pmc_meta = load_pmc_meta(a.pmc_manifest) if a.pmc_manifest else {}
    pages_rt = d["x"][idx, names.index("doc_pageCount")]

    def dtype_of(i: int) -> str:
        if src[i] == "pmc":
            return "pmc/" + pmc_meta.get(doc[i], {"kind": "unknown"})["kind"]
        if src[i] == "latex":
            mm = meta.get(doc[i])
            if mm is None:
                return "latex/unknown"
            return mm["kind"] + ("+fallback-title" if mm["fallbackTitle"] else "")
        return "roundtrip/" + ("long(>=25p)" if pages_rt[i] >= 25 else "short(<25p)")

    sel = np.where((pred != y) & (conf > a.min_conf))[0]
    clusters: dict[tuple, list[int]] = collections.defaultdict(list)
    for i in sel:
        key = (str(src[i]), f"{CLASSES[y[i]]}->{CLASSES[pred[i]]}", "unmatched" if m[i] == 0 else "matched",
               dtype_of(i), pattern(str(text[i]), float(sr[i]) if sr[i] == sr[i] else 1.0, float(bold[i]) if bold[i] == bold[i] else 0.0))
        clusters[key].append(int(i))
    ranked = sorted(clusters.items(), key=lambda kv: -len(kv[1]))
    if a.counts_out:
        counts: collections.Counter = collections.Counter()
        for key, members in clusters.items():
            counts["|".join((key[0], key[1], key[3], key[4]))] += len(members)
        a.counts_out.write_text(json.dumps(counts.most_common(), indent=0) + "\n")
    out = []
    rng = np.random.default_rng(0)
    for rank, (key, members) in enumerate(ranked[: a.top], start=1):
        docs = collections.Counter(doc[i] for i in members)
        pick = rng.choice(members, size=min(a.examples, len(members)), replace=False)
        out.append({
            "rank": rank, "corpus": key[0], "labelToPred": key[1], "matcher": key[2], "docType": key[3],
            "pattern": key[4], "lines": len(members), "docs": len(docs),
            "topDocShare": round(docs.most_common(1)[0][1] / len(members), 3),
            "examples": [{"doc": str(doc[i]), "page": int(page[i]), "text": str(text[i])[:90],
                          "p": round(float(conf[i]), 2)} for i in pick],
        })
    summary = {
        "oofRows": int(len(idx)), "oofDocs": int(len(set(doc))), "oofAccuracy": round(float((pred == y).mean()), 4),
        "confidentDisagreements": int(len(sel)), "minConf": a.min_conf, "clustersTotal": len(ranked),
        "top50Coverage": round(sum(len(v) for _, v in ranked[:50]) / max(1, len(sel)), 3),
    }
    a.out_json.write_text(json.dumps({"summary": summary, "clusters": out}, indent=1, ensure_ascii=False) + "\n")
    if a.out_md:
        lines = ["| # | corpus | label->pred | matcher | doc type | pattern | lines | docs | top-doc share | example |",
                 "|---|---|---|---|---|---|---|---|---|---|"]
        for c in out:
            ex = c["examples"][0]["text"].replace("|", "\\|") if c["examples"] else ""
            lines.append(f"| {c['rank']} | {c['corpus']} | {c['labelToPred']} | {c['matcher']} | {c['docType']} | {c['pattern']} | "
                         f"{c['lines']} | {c['docs']} | {c['topDocShare']} | `{ex}` |")
        a.out_md.write_text("\n".join(lines) + "\n")

    if a.doc_report:
        # per doc-type: heading-level conventions and match coverage (TRAIN+VAL+TEST docs; labels only, no model)
        rep: dict[str, dict] = collections.defaultdict(lambda: collections.Counter())
        for k, mm in meta.items():
            key = mm["kind"] + ("+fallback-title" if mm["fallbackTitle"] else "")
            r = rep[key]
            r["docs"] += 1
            r["hasChapter"] += mm["hasChapter"]
            r["hasPart"] += mm["hasPart"]
            r["missingInput"] += mm["missingInput"]
            r["coverageSum"] += mm["coverage"] or 0
            for c, n in mm["headingCmds"].items():
                r["cmd:" + c] += n
        full = {}
        for k, r in rep.items():
            full[k] = {kk: (round(v / r["docs"], 3) if kk == "coverageSum" else v) for kk, v in r.items()}
            full[k]["meanCoverage"] = full[k].pop("coverageSum")
        a.doc_report.write_text(json.dumps(full, indent=1) + "\n")
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main()
