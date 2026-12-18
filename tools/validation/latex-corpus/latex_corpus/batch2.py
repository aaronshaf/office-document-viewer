"""Batch-2 discovery + download: NEW arXiv papers (not in batch 1), permissive licenses only.

Appends to the same work dir (pdf/, src/, unpacked/, gt/); bookkeeping lives in `logs/batch2/`.
Reuses the polite client in `arxiv_client` (one shared >=3.05 s gap between any two arXiv requests,
generic User-Agent, abs-page license check as the accept/reject signal).

  python -m latex_corpus.batch2 fetch   [--work-dir D] [--max-licensed N]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .arxiv_client import (
    ArxivError,
    build_query,
    download_paper,
    fetch_license,
    search_arxiv,
    unpack_source,
)
from .config import work_paths

# (family, arXiv category, extra query, want licensed). Broader than batch 1 (83% cs): math / physics /
# stat / q-bio / econ / eess, plus theses & long documents and code-heavy CS (PL, SE).
PLAN2: tuple[tuple[str, str, str, int], ...] = (
    ("math", "math.ST", "", 14), ("math", "math.AP", "", 10), ("math", "math.NA", "", 12),
    ("math", "math.DS", "", 8), ("math", "math.CO", "", 8), ("math", "math.PR", "", 8),
    ("math", "math.OC", "", 8), ("math", "math.AG", "", 5), ("math", "math.NT", "", 5),
    ("physics", "hep-th", "", 10), ("physics", "quant-ph", "", 14), ("physics", "astro-ph.CO", "", 8),
    ("physics", "astro-ph.GA", "", 8), ("physics", "cond-mat.mes-hall", "", 8), ("physics", "physics.optics", "", 8),
    ("physics", "physics.flu-dyn", "", 8), ("physics", "gr-qc", "", 8), ("physics", "physics.comp-ph", "", 8),
    ("physics", "cond-mat.mtrl-sci", "", 8), ("physics", "nucl-th", "", 5),
    ("stat", "stat.AP", "", 12), ("stat", "stat.CO", "", 8), ("stat", "stat.ME", "", 10), ("stat", "stat.ML", "", 12),
    ("q-bio", "q-bio.QM", "", 12), ("q-bio", "q-bio.NC", "", 10), ("q-bio", "q-bio.PE", "", 8),
    ("q-bio", "q-bio.GN", "", 8), ("q-bio", "q-bio.BM", "", 6),
    ("econ", "econ.EM", "", 12), ("econ", "econ.TH", "", 8), ("econ", "econ.GN", "", 8),
    ("econ", "q-fin.ST", "", 6), ("econ", "q-fin.PM", "", 6), ("econ", "q-fin.CP", "", 6),
    ("eess", "eess.SP", "", 12), ("eess", "eess.IV", "", 10), ("eess", "eess.SY", "", 10), ("eess", "eess.AS", "", 8),
    ("cs", "cs.PL", "", 14), ("cs", "cs.SE", "", 14), ("cs", "cs.DB", "", 8), ("cs", "cs.CR", "", 10),
    ("cs", "cs.RO", "", 10), ("cs", "cs.DS", "", 6), ("cs", "cs.LO", "", 6), ("cs", "cs.CY", "", 8),
    ("cs", "cs.NI", "", 6), ("cs", "cs.AI", "co:AAAI OR co:IJCAI", 10), ("cs", "cs.LG", "co:thesis", 6),
    ("cs", "cs.CL", "co:ACL OR co:EMNLP", 14), ("cs", "cs.CV", "co:CVPR OR co:ICCV", 10),
    ("cs", "cs.IR", "co:SIGIR OR co:WWW", 8), ("cs", "cs.HC", "co:CHI", 8),
    # theses / dissertations / lecture notes (long, single column, chapters)
    ("thesis", "", 'all:"PhD thesis" OR co:thesis OR co:dissertation', 30),
    ("thesis", "", 'co:"lecture notes" OR ti:"lecture notes"', 12),
    ("thesis", "", 'co:"master thesis" OR co:"Master\'s thesis" OR co:"bachelor thesis"', 12),
)


def interleaved_plan(scale: float = 0.7) -> list[tuple[str, str, str, int]]:
    """Round-robin over families (thesis first) so a capped run still covers every family."""
    import math
    from collections import defaultdict
    from itertools import zip_longest

    by: dict[str, list] = defaultdict(list)
    for fam, cat, extra, want in PLAN2:
        k = 1.0 if fam == "thesis" else scale
        by[fam].append((fam, cat, extra, max(3, math.ceil(want * k))))
    order = ["thesis", "math", "physics", "stat", "q-bio", "econ", "eess", "cs"]
    out = []
    for group in zip_longest(*(by[f] for f in order)):
        out.extend(g for g in group if g)
    return out


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def known_ids(paths: dict[str, Path]) -> set[str]:
    seen: set[str] = set()
    f = paths["logs"] / "fetched.json"
    if f.is_file():
        seen |= {p["id"] for p in json.loads(f.read_text())["papers"]}
    sk = paths["logs"] / "license_skips.jsonl"
    if sk.is_file():
        for line in sk.read_text().splitlines():
            if line.strip():
                seen.add(json.loads(line)["id"])
    return seen


def fetch(work_dir: Path | None, max_licensed: int) -> None:
    paths = work_paths(work_dir)
    bdir = paths["logs"] / "batch2"
    bdir.mkdir(exist_ok=True)
    out_path = bdir / "fetched.json"
    skip_path = bdir / "license_skips.jsonl"
    prev = json.loads(out_path.read_text())["papers"] if out_path.is_file() else []
    selected: list[dict] = list(prev)
    seen = known_ids(paths) | {p["id"] for p in prev}
    if skip_path.is_file():
        seen |= {json.loads(l)["id"] for l in skip_path.read_text().splitlines() if l.strip()}
    batch1 = len(seen - {p["id"] for p in prev})
    log(f"batch-1 known ids: {batch1}; resuming {len(prev)} batch-2 papers")
    skip_f = skip_path.open("a", encoding="utf-8")
    scanned_total = 0
    try:
        for family, cat, extra, want in interleaved_plan():
            if len(selected) >= max_licensed:
                break
            key = cat or extra
            already = sum(1 for p in selected if p.get("planKey") == key)
            if already >= want:
                continue
            query = build_query(cat, extra) if cat else extra
            got, scanned, start = already, 0, 0
            max_scan = want * 8
            log(f"[{family}] {query!r} want={want} have={already} max_scan={max_scan}")
            while got < want and scanned < max_scan and len(selected) < max_licensed:
                try:
                    total, papers = search_arxiv(query, start, 50, paths["api"])
                except ArxivError as e:
                    log(f"search error {e}")
                    break
                if not papers:
                    break
                for paper in papers:
                    if paper["id"] in seen:
                        continue
                    seen.add(paper["id"])
                    scanned += 1
                    scanned_total += 1
                    try:
                        label, reason, url = fetch_license(paper["id"], paths, paper.get("apiLicenseUrl"))
                    except ArxivError as e:
                        skip_f.write(json.dumps({"id": paper["id"], "reason": f"license_fetch:{e}"}) + "\n")
                        continue
                    if label is None:
                        skip_f.write(json.dumps({"id": paper["id"], "reason": reason, "cat": key}) + "\n")
                        skip_f.flush()
                        continue
                    paper.update(license=label, licenseUrl=url, licenseReason=reason, family=family,
                                 searchCat=cat or "thesis", planKey=key)
                    try:
                        paper = download_paper(paper, paths, log)
                        if paper.get("srcPath"):
                            kind = unpack_source(Path(paper["srcPath"]), paths["unpacked"] / paper["id"].replace("/", "_"))
                            paper["srcKind"] = kind
                            if kind == "pdf-only":
                                paper["skip"] = "pdf-only-source"
                    except Exception as e:  # noqa: BLE001
                        paper["downloadError"] = str(e)
                    selected.append(paper)
                    got += 1
                    out_path.write_text(json.dumps({"papers": selected}, indent=1), encoding="utf-8")
                    log(f"  + {paper['id']} {label} {key} ({got}/{want}; total {len(selected)}; scanned {scanned})")
                    if got >= want or scanned >= max_scan or len(selected) >= max_licensed:
                        break
                start += len(papers)
                if start >= total:
                    break
            log(f"[{family}] {key}: kept {got}/{want} of {scanned} scanned")
    finally:
        skip_f.close()
        out_path.write_text(json.dumps({"papers": selected}, indent=1), encoding="utf-8")
    log(f"fetch done: {len(selected)} licensed papers, {scanned_total} abs-page checks")


def process(work_dir: Path | None, repo_dir: Path, min_cov: float, min_strict: float) -> None:
    """Parse + align batch-2 downloads and the batch-1 `low_coverage` skips (re-aligned with the fixed aligner);
    APPEND accepted papers to the repo manifest (existing entries are never touched)."""
    from collections import Counter

    from .__main__ import coverage_distribution, process_papers
    from .export import manifest_entry
    from .spotcheck import pick_spotcheck_ids, spotcheck_papers

    paths = work_paths(work_dir)
    bdir = paths["logs"] / "batch2"
    papers = [p for p in json.loads((bdir / "fetched.json").read_text())["papers"]]
    b1 = {p["id"]: p for p in json.loads((paths["logs"] / "fetched.json").read_text())["papers"]}
    recov_ids = [
        json.loads(l)["id"]
        for l in (paths["logs"] / "batch1_process_skips.jsonl").read_text().splitlines()
        if l.strip() and json.loads(l)["reason"] == "low_coverage"
    ]
    for aid in recov_ids:
        q = dict(b1[aid])
        q["origin"] = "batch1-low-coverage-recovery"
        papers.append(q)
    for p in papers:
        p.setdefault("origin", "batch2")
    print(f"processing {len(papers)} papers ({len(recov_ids)} batch-1 low_coverage re-alignments)", file=sys.stderr)
    bpaths = dict(paths, logs=bdir)
    result = process_papers(papers, bpaths, min_cov, min_strict, skip_log="process_skips.jsonl")
    acc = result["accepted"]
    reports = paths["reports"] / "batch2"
    reports.mkdir(exist_ok=True)
    mpath = repo_dir / "tools/validation/latex-corpus/manifest.json"
    man = json.loads(mpath.read_text())
    have = {p["id"] for p in man["papers"]}
    new = [p for p in acc if p["id"] not in have]
    for p in new:
        e = manifest_entry(p)
        e["batch"] = 2
        e["family"] = p.get("family")
        e["origin"] = p.get("origin")
        if p.get("fallbackTitle"):
            e["fallbackTitle"] = True
        e["coverage"] = p.get("coverage")
        e["strictCoverage"] = (p.get("alignment") or {}).get("strictCoverage")
        man["papers"].append(e)
    lay = lambda p: p.get("layout") or {}  # noqa: E731
    two = sum(1 for p in new if lay(p).get("pdfTwocolumn") or lay(p).get("texTwocolumn"))
    gts = [json.loads((paths["gt"] / f"{p['id'].replace('/', '_')}.json").read_text()) for p in new]
    s2 = {
        "fetchedBatch2": len(papers) - len(recov_ids),
        "recoveredCandidates": len(recov_ids),
        "accepted": len(new),
        "acceptedFromBatch2": sum(1 for p in new if p["origin"] == "batch2"),
        "acceptedFromRecovery": sum(1 for p in new if p["origin"] != "batch2"),
        "skipReasons": result["skipCounts"],
        "licenses": dict(Counter(p.get("license") for p in new)),
        "families": dict(Counter(p.get("family") or "unknown" for p in new)),
        "twocolumn": two,
        "singleColumn": len(new) - two,
        "mathHeavy": sum(1 for p in new if lay(p).get("mathDisplayCount", 0) >= 15),
        "fallbackTitle": sum(1 for p in new if p.get("fallbackTitle")),
        "withCodeBlocks": sum(1 for g in gts if g.get("codeBlocks")),
        "withTables": sum(1 for g in gts if g.get("tables")),
        "withFootnotes": sum(1 for g in gts if g.get("footnotes")),
        "withLists": sum(1 for g in gts if g.get("listItems")),
        "coverageAccepted": coverage_distribution([float(p["coverage"]) for p in new]),
        "strictCoverageAccepted": coverage_distribution([float((p.get("alignment") or {}).get("strictCoverage", 0)) for p in new]),
        "minCoverage": min_cov,
        "minStrictCoverage": min_strict,
        "alignerFixes": "citation/ref stripping, author-block, venue stamps, glyph-junk/letterless/inline-math fragment skips, code blocks",
    }
    man["summaryBatch2"] = s2
    mpath.write_text(json.dumps(man, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    ids = [p["id"] for p in new if p["origin"] == "batch2"]
    spot = spotcheck_papers(paths["gt"], pick_spotcheck_ids(ids, 5), reports / "spotcheck.json")
    (reports / "summary.json").write_text(json.dumps(s2, indent=2) + "\n")
    log(json.dumps(s2, indent=1))
    log(f"spotcheck mean {spot.get('meanAgreement')}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fetch")
    f.add_argument("--work-dir", type=Path, default=None)
    f.add_argument("--max-licensed", type=int, default=520)
    pr = sub.add_parser("process")
    pr.add_argument("--work-dir", type=Path, default=None)
    pr.add_argument("--repo-dir", type=Path, default=Path(__file__).resolve().parents[4])
    pr.add_argument("--min-coverage", type=float, default=0.70)
    pr.add_argument("--min-strict-coverage", type=float, default=0.60)
    a = ap.parse_args(argv)
    if a.cmd == "process":
        process(a.work_dir, a.repo_dir, a.min_coverage, a.min_strict_coverage)
    if a.cmd == "fetch":
        fetch(a.work_dir, a.max_licensed)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
