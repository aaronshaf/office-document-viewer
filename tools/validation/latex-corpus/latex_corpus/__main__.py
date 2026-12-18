"""CLI: discover, fetch, parse, align, spot-check, write repo manifest."""

from __future__ import annotations

import argparse
import json
import sys
import traceback
from collections import Counter
from pathlib import Path

from .align import align_paper
from .arxiv_client import fetch_corpus
from .config import (
    BIBITEM_ROLE,
    DEFAULT_MAX_LICENSED,
    DEFAULT_TARGET,
    HEADING_MAP,
    MIN_ALIGNMENT_COVERAGE,
    WORK_DIR,
    work_paths,
)
from .export import manifest_entry, to_a11y_ground_truth, write_gt
from .pdf_extract import extract_lines
from .spotcheck import pick_spotcheck_ids, spotcheck_papers
from .tex_parse import apply_fallback_title, parse_tex_source


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def process_papers(
    papers: list[dict],
    paths: dict[str, Path],
    min_cov: float,
    min_strict: float = 0.0,
    skip_log: str = "process_skips.jsonl",
) -> dict:
    accepted: list[dict] = []
    skip_counts: Counter[str] = Counter()
    coverages: list[float] = []
    skip_f = (paths["logs"] / skip_log).open("w", encoding="utf-8")
    try:
        for i, paper in enumerate(papers):
            aid = paper["id"]
            safe = aid.replace("/", "_")
            if paper.get("skip"):
                skip_counts[paper["skip"]] += 1
                skip_f.write(json.dumps({"id": aid, "reason": paper["skip"]}) + "\n")
                continue
            if not paper.get("pdfPath") or not paper.get("srcPath"):
                skip_counts["download_incomplete"] += 1
                skip_f.write(json.dumps({"id": aid, "reason": "download_incomplete"}) + "\n")
                continue
            unpacked = paths["unpacked"] / safe
            gt_path = paths["gt"] / f"{safe}.json"
            try:
                parsed = parse_tex_source(unpacked)
            except Exception as e:
                reason = str(e).split("\n")[0][:200]
                skip_counts[f"parse:{reason[:40]}"] += 1
                skip_f.write(json.dumps({"id": aid, "reason": f"parse:{reason}"}) + "\n")
                log(f"skip parse {aid}: {reason}")
                continue
            if paper.get("origin") and apply_fallback_title(parsed, paper.get("title") or ""):
                paper["fallbackTitle"] = True
            try:
                pdf_lines, pdf_meta = extract_lines(Path(paper["pdfPath"]))
            except Exception as e:
                skip_counts["pdf_extract"] += 1
                skip_f.write(json.dumps({"id": aid, "reason": f"pdf_extract:{e}"}) + "\n")
                log(f"skip pdf {aid}: {e}")
                continue
            aligned, stats = align_paper(parsed, pdf_lines)
            cov = float(stats["coverage"])
            coverages.append(cov)
            paper["coverage"] = cov
            paper["alignment"] = stats
            paper["layout"] = {
                "documentclass": parsed.documentclass,
                "texTwocolumn": parsed.twocolumn,
                "pdfTwocolumn": pdf_meta.get("twocolumn"),
                "mathDisplayCount": parsed.math_display_count,
            }
            if cov < min_cov or float(stats.get("strictCoverage", 1.0)) < min_strict:
                skip_counts["low_coverage"] += 1
                skip_f.write(
                    json.dumps({"id": aid, "reason": "low_coverage", "coverage": cov, "stats": stats}) + "\n"
                )
                log(f"skip coverage {aid}: {cov:.1%}")
                continue
            doc = to_a11y_ground_truth(parsed, aligned, stats, paper, pdf_meta)
            write_gt(gt_path, doc)
            paper["gtPath"] = str(gt_path)
            accepted.append(paper)
            log(
                f"accept {len(accepted)} {aid} cov={cov:.1%} blocks={len(parsed.blocks)} "
                f"lines={stats['pdfLines']} {parsed.documentclass or '?'} "
                f"{'2col' if pdf_meta.get('twocolumn') else '1col'}"
            )
            if (i + 1) % 10 == 0:
                skip_f.flush()
    finally:
        skip_f.close()
    return {
        "accepted": accepted,
        "skipCounts": dict(skip_counts),
        "coveragesAll": coverages,
        "fetched": len(papers),
    }


def write_repo_manifest(accepted: list[dict], repo_manifest: Path, summary: dict) -> None:
    papers = [manifest_entry(p) for p in accepted]
    doc = {
        "version": 1,
        "workDir": str(WORK_DIR),
        "headingMap": HEADING_MAP,
        "bibitemRole": BIBITEM_ROLE,
        "minAlignmentCoverage": MIN_ALIGNMENT_COVERAGE,
        "summary": summary,
        "papers": papers,
    }
    repo_manifest.parent.mkdir(parents=True, exist_ok=True)
    repo_manifest.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def coverage_distribution(xs: list[float]) -> dict:
    if not xs:
        return {"n": 0}
    xs_sorted = sorted(xs)
    def pct(p: float) -> float:
        if not xs_sorted:
            return 0.0
        k = min(len(xs_sorted) - 1, max(0, int(round(p * (len(xs_sorted) - 1)))))
        return round(xs_sorted[k], 4)
    return {
        "n": len(xs),
        "min": round(xs_sorted[0], 4),
        "p25": pct(0.25),
        "p50": pct(0.50),
        "p75": pct(0.75),
        "max": round(xs_sorted[-1], 4),
        "mean": round(sum(xs) / len(xs), 4),
        "ge70": sum(1 for x in xs if x >= 0.70),
        "ge80": sum(1 for x in xs if x >= 0.80),
        "ge90": sum(1 for x in xs if x >= 0.90),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build automatic LaTeX PDF ground-truth corpus from arXiv")
    parser.add_argument("--work-dir", type=Path, default=WORK_DIR)
    parser.add_argument("--repo-dir", type=Path, default=None, help="office-document-viewer checkout (for manifest.json)")
    parser.add_argument("--target", type=int, default=DEFAULT_TARGET, help="accepted papers to aim for")
    parser.add_argument("--max-licensed", type=int, default=DEFAULT_MAX_LICENSED)
    parser.add_argument("--min-coverage", type=float, default=MIN_ALIGNMENT_COVERAGE)
    parser.add_argument("--skip-fetch", action="store_true", help="process already-downloaded papers")
    parser.add_argument("--process-only", action="store_true", help="alias of --skip-fetch")
    args = parser.parse_args(argv)

    paths = work_paths(args.work_dir)
    repo_dir = args.repo_dir
    if repo_dir is None:
        # tools/validation/latex-corpus/latex_corpus/__main__.py → repo root
        repo_dir = Path(__file__).resolve().parents[4]
    manifest_path = repo_dir / "tools/validation/latex-corpus/manifest.json"

    fetched_path = paths["logs"] / "fetched.json"
    if args.skip_fetch or args.process_only:
        if not fetched_path.is_file():
            log("no fetched.json — run without --skip-fetch first")
            return 1
        papers = json.loads(fetched_path.read_text(encoding="utf-8"))["papers"]
        log(f"loaded {len(papers)} downloaded papers")
    else:
        papers = fetch_corpus(args.work_dir, target=args.target, max_licensed=args.max_licensed, log=log)

    result = process_papers(papers, paths, args.min_coverage)
    accepted = result["accepted"]
    license_counts = Counter(p.get("license") for p in accepted)
    family_counts = Counter(p.get("family") or "unknown" for p in accepted)
    two_col = sum(1 for p in accepted if (p.get("layout") or {}).get("pdfTwocolumn") or (p.get("layout") or {}).get("texTwocolumn"))
    math_heavy = sum(1 for p in accepted if (p.get("layout") or {}).get("mathDisplayCount", 0) >= 15)

    accepted_cov = [float(p["coverage"]) for p in accepted]
    all_cov = result["coveragesAll"]
    summary = {
        "fetched": result["fetched"],
        "accepted": len(accepted),
        "skipped": result["fetched"] - len(accepted),
        "skipReasons": result["skipCounts"],
        "licenses": dict(license_counts),
        "families": dict(family_counts),
        "twocolumn": two_col,
        "singleColumn": len(accepted) - two_col,
        "mathHeavy": math_heavy,
        "coverageAccepted": coverage_distribution(accepted_cov),
        "coverageAllParsed": coverage_distribution(all_cov),
        "minCoverage": args.min_coverage,
    }
    (paths["reports"] / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    (paths["reports"] / "accepted.json").write_text(
        json.dumps({"papers": [manifest_entry(p) | {"coverage": p.get("coverage"), "layout": p.get("layout")} for p in accepted]}, indent=2) + "\n",
        encoding="utf-8",
    )

    ids = [p["id"] for p in accepted]
    spot_ids = pick_spotcheck_ids(ids, 5)
    spot = spotcheck_papers(paths["gt"], spot_ids, paths["reports"] / "spotcheck.json")
    summary["spotcheck"] = {"ids": spot_ids, "meanAgreement": spot.get("meanAgreement"), "papers": spot.get("papers")}
    (paths["reports"] / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")

    write_repo_manifest(accepted, manifest_path, {k: v for k, v in summary.items() if k != "spotcheck"})
    # keep a copy in the work dir too
    write_repo_manifest(accepted, paths["reports"] / "manifest.json", summary)

    log(f"accepted {len(accepted)}/{result['fetched']}  licenses={dict(license_counts)}")
    log(f"coverage accepted {summary['coverageAccepted']}")
    log(f"spotcheck mean agreement {spot.get('meanAgreement')} ids={spot_ids}")
    log(f"wrote manifest {manifest_path}")
    log(f"GT files {paths['gt']}")
    if len(accepted) < 150:
        log(f"WARNING: accepted {len(accepted)} < 150 target")
        return 0 if accepted else 1
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
