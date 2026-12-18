"""Batch-4 (PMC) corpus statistics: coverage, journal / publisher / year / language mix, heading-numbering share per source,
and an independent heading spot-check against the raw JATS XML. Stdlib only; reads local data, writes markdown + json.

  python pmc_report.py --manifest manifest-pmc.json --work-dir ~/odv-ml-work/pmc --dumps \
      roundtrip=line-features.jsonl arxiv-b1=ablate/latex.jsonl arxiv-b2=ablate/latex-b2.jsonl arxiv-b3=ablate/latex-b3.jsonl \
      pmc=pmc/dump-all.jsonl --out report.md --json report.json [--spot 12]

Heading numbering is a property of the PDF line (dump feature `startsWithNumbering`) of lines the dump labeler labelled h1..h6
(`h1` is the document title and is excluded from the share). The spot-check counts `<sec><title>` in the raw XML with a regex
(independent of the JATS parser), the GT headings, and the GT headings that have a PDF line labeled h* in the dump.
"""
from __future__ import annotations

import argparse
import collections
import json
import re
import statistics
import unicodedata
from pathlib import Path

HEAD = {"h2", "h3", "h4", "h5", "h6"}


def compact(s: str) -> str:
    s = unicodedata.normalize("NFKC", s).lower()
    return re.sub(r"[^0-9a-zÀ-￿]+", "", s)


def numbering_share(path: Path, want_docs: set[str] | None = None) -> dict:
    n = collections.Counter()
    per_doc: dict[str, list[int]] = collections.defaultdict(lambda: [0, 0])
    by_label = collections.Counter()
    for line in path.open(encoding="utf-8"):
        if '"label":"h' not in line[:2000]:
            continue
        r = json.loads(line)
        lab = r["label"]
        if lab not in HEAD:
            continue
        if want_docs is not None and r["doc"] not in want_docs:
            continue
        num = 1 if (r["features"].get("startsWithNumbering") or 0) >= 0.5 else 0
        n[num] += 1
        by_label[(lab, num)] += 1
        per_doc[r["doc"]][num] += 1
    docs = [(d, v) for d, v in per_doc.items() if v[0] + v[1] >= 3]
    mostly_un = sum(1 for _, v in docs if v[0] > v[1])
    return {"headings": n[0] + n[1], "numbered": n[1], "unnumbered": n[0],
            "numberedShare": round(n[1] / max(1, n[0] + n[1]), 3), "docs": len(per_doc), "docsWith3plus": len(docs),
            "docsMostlyUnnumbered": mostly_un,
            "byLevel": {lab: [by_label[(lab, 0)], by_label[(lab, 1)]] for lab in sorted(HEAD)}}


SEC_RE = re.compile(r"<sec\b[^>]*>\s*(?:<label>.*?</label>\s*)?<title\b", re.S)


def spot_check(ids: list[str], work: Path, dump: Path) -> list[dict]:
    labeled: dict[str, list[str]] = {i: [] for i in ids}
    for line in dump.open(encoding="utf-8"):
        if '"label":"h' not in line[:2000]:
            continue
        r = json.loads(line)
        d = r["doc"].split("/", 1)[-1]
        if d in labeled and r["label"] in ("h1", *HEAD):
            labeled[d].append(compact(r["text"]))
    out = []
    for i in ids:
        xml = (work / "xml" / f"{i}.xml").read_text(encoding="utf-8", errors="ignore")
        body = xml[xml.find("<body"): xml.find("</body>") if "</body>" in xml else None] if "<body" in xml else ""
        n_xml = len(SEC_RE.findall(body))
        gt = json.loads((work / "gt" / f"{i}.json").read_text())
        heads = [h["text"] for h in gt["headings"] if h["text"].strip().lower() not in ("references",)]
        hit, miss = 0, []
        for h in heads:
            c = compact(h)
            if c and any(c in t or (len(t) >= 6 and t in c) for t in labeled[i]):
                hit += 1
            else:
                miss.append(h)
        out.append({"id": i, "xmlSecTitles": n_xml, "gtHeadings": len(heads), "foundLabeledInPdf": hit,
                    "missExamples": [m[:50] for m in miss[:3]]})
    return out


def counter_table(c: collections.Counter, top: int = 12) -> list[tuple[str, int]]:
    return c.most_common(top)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--manifest", type=Path, required=True)
    ap.add_argument("--work-dir", type=Path, required=True)
    ap.add_argument("--dumps", nargs="*", default=[], help="NAME=jsonl (heading numbering share per source)")
    ap.add_argument("--pmc-dump", type=Path, help="dump used for the spot-check (default: the dump named pmc)")
    ap.add_argument("--spot", type=int, default=12)
    ap.add_argument("--out", type=Path)
    ap.add_argument("--json", type=Path)
    a = ap.parse_args()

    man = json.loads(a.manifest.read_text())["papers"]
    proc = {r["id"]: r for r in json.loads((a.work_dir / "reports" / "process.json").read_text())}
    cov = [p["coverage"] for p in man]
    st = [p["strictCoverage"] for p in man]
    q = lambda v, f: sorted(v)[int(f * (len(v) - 1))]  # noqa: E731
    res: dict = {"accepted": len(man), "processed": len(proc),
                 "coverage": {"median": statistics.median(cov), "p25": q(cov, .25), "p75": q(cov, .75), "min": min(cov)},
                 "strictCoverage": {"median": statistics.median(st), "min": min(st)}}
    reasons = collections.Counter(r.get("reason") or "accepted" for r in proc.values())
    res["outcomes"] = dict(reasons)
    res["license"] = dict(collections.Counter(p["license"] for p in man))
    jc = collections.Counter(p["journal"] for p in man)
    pc = collections.Counter(p["publisher"] for p in man)
    yc = collections.Counter(p["year"] for p in man)
    lc = collections.Counter(p["lang"] for p in man)
    res.update(journals=len(jc), maxPerJournal=max(jc.values()), topJournals=jc.most_common(15), publishers=len(pc),
               topPublishers=pc.most_common(15), years=dict(sorted(yc.items(), key=lambda x: (x[0] is None, x[0]))), lang=dict(lc))
    res["twocolumn"] = sum(1 for p in man if p.get("twocolumn"))
    res["pagesMedian"] = statistics.median(p["pages"] or 0 for p in man)
    res["pagesMax"] = max(p["pages"] or 0 for p in man)
    acc_rows = [proc[p["id"]] for p in man if p["id"] in proc]
    res["withTables"] = sum(1 for r in acc_rows if r.get("tables"))
    res["withLists"] = sum(1 for r in acc_rows if r.get("lists"))
    res["withFootnotes"] = sum(1 for r in acc_rows if r.get("footnotes"))
    res["withCaptions"] = sum(1 for r in acc_rows if r.get("captions"))
    # XML-side proxy of numbering: <sec><label> share
    secs = sum(r["jats"]["secs"] for r in acc_rows if r.get("jats"))
    lab = sum(r["jats"]["secsLabeled"] for r in acc_rows if r.get("jats"))
    res["jatsSecLabeledShare"] = round(lab / max(1, secs), 3)
    res["numbering"] = {}
    for spec in a.dumps:
        name, _, p = spec.partition("=")
        if Path(p).is_file():
            res["numbering"][name] = numbering_share(Path(p))
    pmc_dump = a.pmc_dump or (Path(dict(s.split("=", 1) for s in a.dumps).get("pmc", "")) if any(s.startswith("pmc=") for s in a.dumps) else None)
    if pmc_dump and pmc_dump.is_file():
        # numbering share per top journal (PDF side)
        by_j: dict[str, list[int]] = collections.defaultdict(lambda: [0, 0])
        jof = {p["id"]: p["journal"] for p in man}
        for line in pmc_dump.open(encoding="utf-8"):
            if '"label":"h' not in line[:2000]:
                continue
            r = json.loads(line)
            if r["label"] in HEAD:
                j = jof.get(r["doc"].split("/", 1)[-1])
                if j:
                    by_j[j][1 if (r["features"].get("startsWithNumbering") or 0) >= 0.5 else 0] += 1
        res["numberingByJournal"] = {j: {"headings": v[0] + v[1], "numberedShare": round(v[1] / max(1, v[0] + v[1]), 2)}
                                     for j, v in sorted(by_j.items(), key=lambda kv: -(kv[1][0] + kv[1][1])) if v[0] + v[1] >= 20}
        # deterministic spot-check sample: first N ids by hash among accepted docs with >= 5 headings
        import hashlib
        cand = [p["id"] for p in man if (proc[p["id"]].get("headings") or 0) >= 5]
        cand.sort(key=lambda i: hashlib.sha256(("spot" + i).encode()).hexdigest())
        res["spotCheck"] = spot_check(cand[: a.spot], a.work_dir, pmc_dump)
        res["spotCheckTotal"] = {"xmlSecTitles": sum(s["xmlSecTitles"] for s in res["spotCheck"]),
                                 "gtHeadings": sum(s["gtHeadings"] for s in res["spotCheck"]),
                                 "foundLabeledInPdf": sum(s["foundLabeledInPdf"] for s in res["spotCheck"])}
    if a.json:
        a.json.write_text(json.dumps(res, indent=1, default=str))
    md: list[str] = []
    md.append(f"accepted {res['accepted']} of {res['processed']} processed; outcomes {res['outcomes']}")
    md.append(f"coverage median {res['coverage']['median']:.3f} p25 {res['coverage']['p25']:.3f} p75 {res['coverage']['p75']:.3f} min {res['coverage']['min']:.3f}; "
              f"strict median {res['strictCoverage']['median']:.3f} min {res['strictCoverage']['min']:.3f}")
    md.append(f"licenses {res['license']}; journals {res['journals']} (max {res['maxPerJournal']}), publishers {res['publishers']}; lang {res['lang']}")
    md.append(f"years {res['years']}")
    md.append(f"two-column {res['twocolumn']}; pages median {res['pagesMedian']} max {res['pagesMax']}; tables {res['withTables']} lists {res['withLists']} footnotes {res['withFootnotes']} captions {res['withCaptions']}")
    md.append("top journals " + ", ".join(f"{k} {v}" for k, v in res["topJournals"]))
    md.append("top publishers " + ", ".join(f"{k} {v}" for k, v in res["topPublishers"]))
    md.append(f"JATS <sec><label> share (XML-side numbering proxy): {res['jatsSecLabeledShare']}")
    md.append("\n| source | h2..h6 lines | numbered | unnumbered | numbered share | docs (>=3 headings) | docs mostly unnumbered |\n|---|---|---|---|---|---|---|")
    for k, v in res["numbering"].items():
        md.append(f"| {k} | {v['headings']} | {v['numbered']} | {v['unnumbered']} | {v['numberedShare']:.0%} | {v['docsWith3plus']} | {v['docsMostlyUnnumbered']} |")
    if "spotCheck" in res:
        md.append("\n| paper | XML `<sec><title>` | GT headings | GT headings with a labeled h* PDF line | example misses |\n|---|---|---|---|---|")
        for s in res["spotCheck"]:
            md.append(f"| {s['id']} | {s['xmlSecTitles']} | {s['gtHeadings']} | {s['foundLabeledInPdf']} | {'; '.join(s['missExamples'])} |")
        t = res["spotCheckTotal"]
        md.append(f"| **total** | {t['xmlSecTitles']} | {t['gtHeadings']} | {t['foundLabeledInPdf']} ({t['foundLabeledInPdf'] / max(1, t['gtHeadings']):.0%}) | |")
    text = "\n".join(md)
    print(text)
    if a.out:
        a.out.write_text(text + "\n")


if __name__ == "__main__":
    main()
