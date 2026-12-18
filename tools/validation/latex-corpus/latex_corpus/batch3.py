"""Batch-3 discovery + download + processing: NEW arXiv papers (not in batch 1 or 2), permissive licenses only.

Different source distribution than batches 1/2: other categories (pure-math subfields, more physics / nlin / astro,
q-bio, q-fin, econ, eess, less-common cs), books / lecture notes / habilitations / monographs / surveys, and
non-English papers (French, German, Spanish, Portuguese, Italian, Russian; license permitting).
Same polite client as batch 2 (generic UA, >= 3.05 s between any two arXiv requests, abs-page license is the
accept/reject signal, CC-BY-4.0 / CC-BY-SA / CC0 only) and the SAME acceptance bar as batch 2
(coverage >= 0.70 and strictCoverage >= 0.60); no relaxation.

  python -m latex_corpus.batch3 fetch   [--work-dir D] [--max-licensed N]   # resumable
  python -m latex_corpus.batch3 process [--jobs 5]                           # appends to manifest.json
"""

from __future__ import annotations

import argparse
import json
import sys
from itertools import zip_longest
from pathlib import Path

from .arxiv_client import ArxivError, build_query, download_paper, fetch_license, search_arxiv, unpack_source
from .config import work_paths

# (family, arXiv category or "", extra query, want licensed). Families: mathpure, physics2, bio, econ, eess, cs2,
# books (lecture notes / textbooks / theses by other keywords), lang (non-English).
PLAN3: tuple[tuple[str, str, str, int], ...] = tuple(
    [("mathpure", c, "", w) for c, w in [
        ("math.AT", 7), ("math.CA", 8), ("math.CV", 6), ("math.DG", 9), ("math.FA", 8), ("math.GR", 6), ("math.GT", 6),
        ("math.KT", 3), ("math.LO", 5), ("math.MG", 5), ("math.QA", 4), ("math.RT", 6), ("math.SP", 5), ("math.SG", 4),
        ("math.RA", 5), ("math.CT", 4), ("math.IT", 6), ("math.GM", 4), ("math.HO", 4), ("math.AC", 4), ("math.OA", 4)]]
    + [("physics2", c, "", w) for c, w in [
        ("physics.soc-ph", 9), ("physics.atom-ph", 6), ("physics.chem-ph", 7), ("physics.bio-ph", 7), ("physics.acc-ph", 5),
        ("physics.ed-ph", 6), ("physics.hist-ph", 4), ("physics.geo-ph", 5), ("physics.ao-ph", 6), ("physics.plasm-ph", 6),
        ("physics.med-ph", 5), ("physics.class-ph", 5), ("hep-ex", 7), ("hep-lat", 6), ("nlin.CD", 5), ("nlin.PS", 5),
        ("cond-mat.str-el", 7), ("cond-mat.soft", 7), ("cond-mat.supr-con", 5), ("cond-mat.quant-gas", 6),
        ("astro-ph.HE", 7), ("astro-ph.SR", 7), ("astro-ph.EP", 6), ("astro-ph.IM", 6), ("nucl-ex", 5), ("math-ph", 8)]]
    + [("bio", c, "", w) for c, w in [
        ("q-bio.CB", 6), ("q-bio.MN", 6), ("q-bio.OT", 5), ("q-bio.SC", 4), ("q-bio.TO", 4), ("stat.OT", 5), ("stat.TH", 6)]]
    + [("econ", c, "", w) for c, w in [
        ("q-fin.RM", 6), ("q-fin.TR", 6), ("q-fin.MF", 6), ("q-fin.GN", 5), ("q-fin.EC", 5), ("econ.TH", 5), ("econ.EM", 6)]]
    + [("eess", c, "", w) for c, w in [("eess.SP", 8), ("eess.IV", 6), ("eess.SY", 8), ("eess.AS", 5)]]
    + [("cs2", c, "", w) for c, w in [
        ("cs.CC", 6), ("cs.CG", 5), ("cs.DM", 6), ("cs.DL", 5), ("cs.ET", 4), ("cs.FL", 4), ("cs.GT", 6), ("cs.GR", 5),
        ("cs.IT", 6), ("cs.MA", 6), ("cs.MM", 4), ("cs.MS", 5), ("cs.NE", 6), ("cs.OS", 4), ("cs.PF", 4), ("cs.SC", 5),
        ("cs.SD", 4), ("cs.SI", 6), ("cs.SY", 6), ("cs.AR", 5), ("cs.CE", 5), ("cs.AI", 8), ("cs.LG", 8), ("cs.CL", 5),
        ("cs.CV", 5), ("cs.DC", 5), ("cs.NA", 4)]]
    + [("books", "", q, w) for q, w in [
        ('ti:"lecture notes" OR ti:"course notes" OR abs:"lecture notes"', 20),
        ('ti:textbook OR abs:textbook OR ti:"introduction to" AND co:pages', 14),
        ('ti:monograph OR abs:monograph OR ti:habilitation OR co:habilitation', 10),
        ('co:"Ph.D. thesis" OR co:"PhD dissertation" OR co:"doctoral thesis" OR co:"Doctoral dissertation"', 24),
        ('ti:tutorial OR ti:"a survey" OR ti:"a review" OR ti:"an overview"', 16),
        ('co:"book" OR ti:"a book" OR co:"chapter of"', 8),
        ('co:"Master thesis" OR co:"Master\'s thesis" OR co:"diploma thesis" OR co:"bachelor"', 8)]]
    + [("lang", "", q, w) for q, w in [
        ('co:"in French" OR co:"en français" OR co:"written in French"', 12),
        ('co:"in German" OR co:"auf Deutsch" OR co:"written in German"', 10),
        ('co:"in Spanish" OR co:"en español" OR co:"written in Spanish"', 10),
        ('co:"in Portuguese" OR co:"em português" OR co:"written in Portuguese"', 10),
        ('co:"in Italian" OR co:"in italiano" OR co:"written in Italian"', 8),
        ('co:"in Russian" OR co:"written in Russian"', 6)]]
)


def interleaved_plan() -> list[tuple[str, str, str, int]]:
    from collections import defaultdict

    by: dict[str, list] = defaultdict(list)
    for item in PLAN3:
        by[item[0]].append(item)
    order = ["books", "lang", "mathpure", "physics2", "bio", "econ", "eess", "cs2"]
    out = []
    for group in zip_longest(*(by[f] for f in order)):
        out.extend(g for g in group if g)
    return out


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def prior_ids(paths: dict[str, Path]) -> set[str]:
    seen: set[str] = set()
    L = paths["logs"]
    for f in [L / "fetched.json", *L.glob("*/fetched.json")]:  # batch 1, batch 2, batch3, slices
        if f.is_file():
            seen |= {p["id"] for p in json.loads(f.read_text())["papers"]}
    for f in [L / "license_skips.jsonl", *L.glob("*/license_skips.jsonl")]:
        if f.is_file():
            seen |= {json.loads(l)["id"] for l in f.read_text().splitlines() if l.strip()}
    return seen


def fetch(work_dir: Path | None, max_licensed: int, tag: str = "batch3") -> None:
    paths = work_paths(work_dir)
    bdir = paths["logs"] / tag
    bdir.mkdir(exist_ok=True)
    out_path, skip_path = bdir / "fetched.json", bdir / "license_skips.jsonl"
    selected: list[dict] = json.loads(out_path.read_text())["papers"] if out_path.is_file() else []
    seen = prior_ids(paths)  # includes this tag's own fetched / skipped ids (resume)
    log(f"known ids {len(seen)}; resuming {len(selected)} batch-3 papers")
    skip_f = skip_path.open("a", encoding="utf-8")
    try:
        for family, cat, extra, want in interleaved_plan():
            if len(selected) >= max_licensed:
                break
            key = cat or extra[:60]
            already = sum(1 for p in selected if p.get("planKey") == key)
            done_marker = bdir / "plan_done.txt"
            if already >= want or (done_marker.is_file() and key in done_marker.read_text().splitlines()):
                continue
            query = build_query(cat, extra) if cat else extra
            got, scanned, start, max_scan = already, 0, 0, want * 10
            log(f"[{family}] {query!r} want={want} have={already}")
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
                                 searchCat=cat or "books", planKey=key)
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
                    log(f"  + {paper['id']} {label} {key[:30]} ({got}/{want}; total {len(selected)}; scanned {scanned})")
                    if got >= want or scanned >= max_scan or len(selected) >= max_licensed:
                        break
                start += len(papers)
                if start >= total:
                    break
            with (bdir / "plan_done.txt").open("a") as f:  # a plan entry is attempted once per fetch run set
                if got >= want or scanned >= max_scan or start >= total:
                    f.write(key + "\n")
            log(f"[{family}] {key[:40]}: kept {got}/{want} of {scanned} scanned")
    finally:
        skip_f.close()
        out_path.write_text(json.dumps({"papers": selected}, indent=1), encoding="utf-8")
    log(f"fetch done: {len(selected)} licensed papers")


def _shard(args):
    papers, paths, min_cov, min_strict, k = args
    from .__main__ import process_papers

    paths = dict(paths)
    r = process_papers(papers, paths, min_cov, min_strict, skip_log=f"process_skips.{k}.jsonl")
    return r


def process(work_dir: Path | None, repo_dir: Path, min_cov: float, min_strict: float, jobs: int, tag: str = "batch3",
            batch_no: int = 3, manifest_out: Path | None = None) -> None:
    import multiprocessing as mp
    from collections import Counter

    from .__main__ import coverage_distribution
    from .export import manifest_entry
    from .spotcheck import pick_spotcheck_ids, spotcheck_papers

    paths = work_paths(work_dir)
    bdir = paths["logs"] / tag
    papers = json.loads((bdir / "fetched.json").read_text())["papers"]
    for p in papers:
        p["origin"] = tag
    bpaths = dict(paths, logs=bdir)
    # longest-first interleave so shards balance
    shards = [papers[i::jobs] for i in range(jobs)]
    with mp.get_context("fork").Pool(jobs) as pool:
        results = pool.map(_shard, [(s, bpaths, min_cov, min_strict, k) for k, s in enumerate(shards)])
    acc = [p for r in results for p in r["accepted"]]
    skips: Counter = Counter()
    for r in results:
        skips.update(r["skipCounts"])
    reports = paths["reports"] / tag
    reports.mkdir(exist_ok=True)
    mpath = repo_dir / "tools/validation/latex-corpus/manifest.json"
    man = json.loads(mpath.read_text())
    if manifest_out is not None:  # slices: leave the committed manifest untouched, write a fragment next to the data
        man = {"papers": []}
        have = {p["id"] for p in json.loads(mpath.read_text())["papers"]}
    else:
        have = {p["id"] for p in man["papers"]}
    new = sorted((p for p in acc if p["id"] not in have), key=lambda p: p["id"])
    for p in new:
        e = manifest_entry(p)
        e.update(batch=batch_no, family=p.get("family"), origin=tag, coverage=p.get("coverage"),
                 strictCoverage=(p.get("alignment") or {}).get("strictCoverage"))
        if p.get("fallbackTitle"):
            e["fallbackTitle"] = True
        man["papers"].append(e)
    lay = lambda p: p.get("layout") or {}  # noqa: E731
    two = sum(1 for p in new if lay(p).get("pdfTwocolumn") or lay(p).get("texTwocolumn"))
    gts = [json.loads((paths["gt"] / f"{p['id'].replace('/', '_')}.json").read_text()) for p in new]
    s3 = {
        "fetchedBatch3": len(papers),
        "accepted": len(new),
        "skipReasons": dict(skips),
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
        "thresholdNote": "identical to batch 2 (coverage >= 0.70 and strictCoverage >= 0.60); no relaxation",
    }
    s3["thresholdNote"] = "identical to batch 2 (coverage >= 0.70 and strictCoverage >= 0.60); no relaxation"
    if manifest_out is not None:
        manifest_out.write_text(json.dumps({"summary": s3, "papers": man["papers"]}, indent=1, ensure_ascii=False) + "\n")
    else:
        man[f"summaryBatch{batch_no}"] = s3
        mpath.write_text(json.dumps(man, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    spot = spotcheck_papers(paths["gt"], pick_spotcheck_ids([p["id"] for p in new], 5), reports / "spotcheck.json")
    (reports / "summary.json").write_text(json.dumps(s3, indent=2) + "\n")
    log(json.dumps(s3, indent=1))
    log(f"spotcheck mean {spot.get('meanAgreement')}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fetch")
    f.add_argument("--work-dir", type=Path, default=None)
    f.add_argument("--max-licensed", type=int, default=600)
    f.add_argument("--tag", default="batch3", help="log dir name under logs/ (slices: slice1, slice2, ...)")
    pr = sub.add_parser("process")
    pr.add_argument("--work-dir", type=Path, default=None)
    pr.add_argument("--repo-dir", type=Path, default=Path(__file__).resolve().parents[4])
    pr.add_argument("--min-coverage", type=float, default=0.70)
    pr.add_argument("--min-strict-coverage", type=float, default=0.60)
    pr.add_argument("--jobs", type=int, default=5)
    pr.add_argument("--tag", default="batch3")
    pr.add_argument("--batch", type=int, default=3, help="`batch` number written to manifest entries")
    pr.add_argument("--manifest-out", type=Path, default=None, help="write accepted entries here instead of the repo manifest (slices)")
    a = ap.parse_args(argv)
    if a.cmd == "process":
        process(a.work_dir, a.repo_dir, a.min_coverage, a.min_strict_coverage, a.jobs, a.tag, a.batch, a.manifest_out)
    else:
        fetch(a.work_dir, a.max_licensed, a.tag)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
