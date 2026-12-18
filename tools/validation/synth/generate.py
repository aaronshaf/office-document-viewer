#!/usr/bin/env python3
"""Generate varied synthetic PDFs with exact line-role ground truth.

Output lives under --out (default ~/odv-ml-work/synth) and is never committed:
  pdf/*.pdf  gt/*.json  html/*.html  manifest.json
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import traceback
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

# Allow running as `python generate.py` from this directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from odv_synth.align import MIN_COVERAGE, assign_pages, emit_ground_truth, pdf_page_texts, write_gt
from odv_synth.corpus import load_sentences
from odv_synth.html_render import document_to_html
from odv_synth.model import TEMPLATES, TEMPLATE_WEIGHTS, build_document, role_counts
from odv_synth.variety import TEMPLATE_WEIGHTS_V2, TEMPLATES_V2
from odv_synth.renderers import available_renderers, render_document

_SYNTH_DIR = str(Path(__file__).resolve().parent)


def _init_worker() -> None:
    if _SYNTH_DIR not in sys.path:
        sys.path.insert(0, _SYNTH_DIR)


def _one(args: tuple) -> dict:
    seed, template, renderer, out_root, sentences, profile = args
    from odv_synth.corpus import SentencePool as SP

    pool = SP(sentences)
    doc = build_document(seed, pool, template=template, renderer=renderer, profile=profile)
    out_root = Path(out_root)
    pdf_path = out_root / "pdf" / f"{doc.doc_id}.pdf"
    gt_path = out_root / "gt" / f"{doc.doc_id}.json"
    html_path = out_root / "html" / f"{doc.doc_id}.html"
    try:
        html = document_to_html(doc)
        html_path.parent.mkdir(parents=True, exist_ok=True)
        html_path.write_text(html, encoding="utf-8")
        render_document(doc, pdf_path, renderer)
        pages_txt = pdf_page_texts(pdf_path, multi_reading_order=profile == "v2")
        pages, coverage = assign_pages(doc.blocks, pages_txt)
        if coverage < MIN_COVERAGE:
            pdf_path.unlink(missing_ok=True)
            gt_path.unlink(missing_ok=True)
            return {
                "ok": False,
                "id": doc.doc_id,
                "reason": f"coverage {coverage:.3f} < {MIN_COVERAGE}",
                "coverage": coverage,
                "template": template,
                "renderer": renderer,
            }
        gt = emit_ground_truth(doc, pages, coverage, len(pages_txt), renderer)
        write_gt(gt_path, gt)
        rc = role_counts(doc)
        return {
            "ok": True,
            "id": doc.doc_id,
            "pdf": str(pdf_path),
            "gt": str(gt_path),
            "renderer": renderer,
            "template": template,
            "coverage": coverage,
            "pages": len(pages_txt),
            "style": doc.style.as_dict(),
            "roleCounts": rc,
        }
    except Exception as e:  # noqa: BLE001 — worker must not die
        pdf_path.unlink(missing_ok=True)
        return {
            "ok": False,
            "id": f"{'synth2' if profile == 'v2' else 'synth'}-{seed:06d}-{template}",
            "reason": f"{type(e).__name__}: {e}",
            "trace": traceback.format_exc()[-800:],
            "template": template,
            "renderer": renderer,
        }


def _plan(n: int, seed: int, renderers: list[str], profile: str = "v1") -> list[tuple[int, str, str]]:
    """Balanced templates, cycling renderers, unique seeds."""
    import random

    rng = random.Random(seed)
    weights_by = TEMPLATE_WEIGHTS_V2 if profile == "v2" else TEMPLATE_WEIGHTS
    templates = TEMPLATES_V2 if profile == "v2" else TEMPLATES
    names = list(weights_by)
    weights = [weights_by[k] for k in names]
    plan: list[tuple[int, str, str]] = []
    # Guarantee at least a few of each template when n is large enough.
    base = max(1, n // (len(templates) * 4)) if n >= len(templates) else 0
    seq: list[str] = []
    for t in templates:
        seq.extend([t] * base)
    while len(seq) < n:
        seq.append(rng.choices(names, weights=weights, k=1)[0])
    rng.shuffle(seq)
    seq = seq[:n]
    for i, template in enumerate(seq):
        renderer = renderers[i % len(renderers)]
        plan.append((seed + i + 1, template, renderer))
    return plan


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--n", type=int, default=500)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--out", type=Path, default=Path.home() / "odv-ml-work/synth")
    p.add_argument(
        "--renderers",
        default="chromium,libreoffice,latex",
        help="comma list; unavailable engines are skipped",
    )
    p.add_argument("--jobs", type=int, default=max(1, min(6, (os.cpu_count() or 2) // 2 or 1)))
    p.add_argument(
        "--profile",
        choices=["v1", "v2"],
        default="v1",
        help="v1 = original generator (reproduces the first batch); v2 = more template/font/layout/table/code variety",
    )
    p.add_argument("--max-attempts", type=int, default=0, help="0 → 4n retries for coverage discards")
    args = p.parse_args(argv)

    wanted = [x.strip() for x in args.renderers.split(",") if x.strip()]
    avail = available_renderers()
    renderers = [r for r in wanted if r in avail]
    print(f"renderers available: {avail or ['(none)']}")
    print(f"renderers used:      {renderers or ['(none)']}")
    if not renderers:
        print("No PDF renderer available. Install Chromium/Playwright, LibreOffice, or TeX.", file=sys.stderr)
        return 1

    sentences = load_sentences()
    print(f"sentence pool: {len(sentences)}")
    out = args.out.expanduser().resolve()
    (out / "pdf").mkdir(parents=True, exist_ok=True)
    (out / "gt").mkdir(parents=True, exist_ok=True)
    (out / "html").mkdir(parents=True, exist_ok=True)

    target = args.n
    max_attempts = args.max_attempts or max(target * 4, target + 20)
    plan = _plan(max_attempts, args.seed, renderers, args.profile)

    kept: list[dict] = []
    failed: list[dict] = []
    jobs = max(1, args.jobs)

    def consume(result: dict) -> None:
        if result.get("ok"):
            kept.append(result)
            if len(kept) % 25 == 0 or len(kept) == target:
                print(f"  kept {len(kept)}/{target}  (fail {len(failed)})")
        else:
            failed.append(result)

    work = [
        (seed, template, renderer, str(out), sentences, args.profile)
        for seed, template, renderer in plan
    ]

    if jobs == 1:
        for w in work:
            if len(kept) >= target:
                break
            consume(_one(w))
    else:
        with ProcessPoolExecutor(max_workers=jobs, initializer=_init_worker) as ex:
            futs = []
            submitted = 0
            # Submit in waves so we can stop once we have n.
            wave = min(len(work), max(jobs * 4, target + 8))
            for w in work[:wave]:
                futs.append(ex.submit(_one, w))
                submitted += 1
            pending = set(futs)
            next_i = submitted
            while pending and len(kept) < target:
                done = next(as_completed(pending))
                pending.remove(done)
                consume(done.result())
                if len(kept) < target and next_i < len(work):
                    fut = ex.submit(_one, work[next_i])
                    pending.add(fut)
                    next_i += 1
            for fut in pending:
                fut.cancel()

    kept = kept[:target]
    # Waves submit a few more docs than needed; drop this run's surplus so the directory matches the manifest.
    # Only ids planned by *this* run are candidates, so other batches in a shared directory are never touched.
    prefix = "synth2" if args.profile == "v2" else "synth"
    keep_ids = {d["id"] for d in kept}
    planned_ids = {f"{prefix}-{seed:06d}-{template}" for seed, template, _ in plan}
    for sub, ext in (("pdf", ".pdf"), ("gt", ".json"), ("html", ".html")):
        for stem in planned_ids - keep_ids:
            (out / sub / f"{stem}{ext}").unlink(missing_ok=True)
    role_tot: dict[str, int] = {}
    templates: dict[str, int] = {}
    render_counts: dict[str, int] = {}
    covs: list[float] = []
    for d in kept:
        for k, v in d.get("roleCounts", {}).items():
            role_tot[k] = role_tot.get(k, 0) + int(v)
        templates[d["template"]] = templates.get(d["template"], 0) + 1
        render_counts[d["renderer"]] = render_counts.get(d["renderer"], 0) + 1
        covs.append(float(d["coverage"]))

    manifest = {
        "n": len(kept),
        "seed": args.seed,
        "profile": args.profile,
        "out": str(out),
        "renderersAvailable": avail,
        "renderersUsed": renderers,
        "renderCounts": render_counts,
        "templates": templates,
        "roleCounts": role_tot,
        "meanCoverage": sum(covs) / max(1, len(covs)),
        "minCoverage": min(covs) if covs else 0,
        "discarded": [{"id": f.get("id"), "reason": f.get("reason")} for f in failed[:80]],
        "discardedCount": len(failed),
        "docs": [
            {
                "id": d["id"],
                "pdf": d["pdf"],
                "gt": d["gt"],
                "renderer": d["renderer"],
                "template": d["template"],
                "coverage": d["coverage"],
                "pages": d["pages"],
                "style": d["style"],
            }
            for d in kept
        ],
    }
    man_path = out / "manifest.json"
    man_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {len(kept)} docs → {out}")
    print(f"templates: {templates}")
    print(f"roles: {role_tot}")
    print(f"coverage mean={manifest['meanCoverage']:.4f} min={manifest['minCoverage']:.4f}")
    print(f"discarded: {len(failed)}")
    print(f"manifest: {man_path}")
    if len(kept) < target:
        print(f"WARNING: only {len(kept)}/{target} docs passed coverage", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
