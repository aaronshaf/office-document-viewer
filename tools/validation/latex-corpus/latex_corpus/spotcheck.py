"""Scripted heading-list spot-check: source \\section vs GT headings."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .tex_parse import compact_text


def heading_agreement(gt: dict[str, Any]) -> dict[str, Any]:
    src = gt.get("sourceHeadings") or []
    src_texts = []
    src_list = []
    for h in src:
        cmd = h.get("cmd", "")
        text = h.get("text", "")
        src_list.append(f"\\{cmd} {text}")
        src_texts.append(compact_text(text))

    gt_list = []
    if any(b.get("isTitle") for b in gt.get("bodyBlocks") or []):
        title = next(b["text"] for b in gt["bodyBlocks"] if b.get("isTitle"))
        gt_list.append(("h1", title))
    for h in gt.get("headings") or []:
        # with title present, Heading 1 → h2
        shift = 1 if any(b.get("isTitle") for b in gt.get("bodyBlocks") or []) else 0
        role = f"h{min(6, int(h.get('level', 1)) + shift)}"
        gt_list.append((role, h.get("text", "")))

    gt_compacts = [compact_text(t) for _, t in gt_list]
    matched = 0
    pairs = []
    used = set()
    for i, st in enumerate(src_texts):
        hit = None
        if not st:
            continue
        for j, gt_c in enumerate(gt_compacts):
            if j in used:
                continue
            if st == gt_c or (len(st) >= 8 and st in gt_c) or (len(gt_c) >= 8 and gt_c in st):
                hit = j
                break
        if hit is not None:
            used.add(hit)
            matched += 1
            pairs.append({"source": src_list[i], "gt": f"{gt_list[hit][0]} {gt_list[hit][1]}", "ok": True})
        else:
            pairs.append({"source": src_list[i], "gt": None, "ok": False})
    denom = max(1, min(len(src_texts), len(gt_list)))
    return {
        "id": gt.get("id"),
        "sourceCount": len(src_list),
        "gtCount": len(gt_list),
        "matched": matched,
        "agreement": round(matched / denom, 4),
        "source": src_list,
        "gt": [f"{r} {t}" for r, t in gt_list],
        "pairs": pairs,
    }


def spotcheck_papers(gt_dir: Path, ids: list[str], report_path: Path) -> dict[str, Any]:
    reports = []
    for aid in ids:
        path = gt_dir / f"{aid.replace('/', '_')}.json"
        if not path.is_file():
            reports.append({"id": aid, "error": "missing_gt"})
            continue
        gt = json.loads(path.read_text(encoding="utf-8"))
        reports.append(heading_agreement(gt))
    mean = (
        sum(r.get("agreement", 0) for r in reports if "agreement" in r) / max(1, sum(1 for r in reports if "agreement" in r))
    )
    out = {"papers": reports, "meanAgreement": round(mean, 4)}
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    md_lines = ["# Heading-list spot-check", "", f"Mean agreement: {mean:.2%}", ""]
    for r in reports:
        md_lines.append(f"## {r.get('id')}")
        if r.get("error"):
            md_lines.append(r["error"])
            continue
        md_lines.append(f"agreement {r['matched']}/{r['sourceCount']} source vs {r['gtCount']} GT ({r['agreement']:.2%})")
        md_lines.append("")
        md_lines.append("source:")
        for s in r["source"]:
            md_lines.append(f"- {s}")
        md_lines.append("gt:")
        for s in r["gt"]:
            md_lines.append(f"- {s}")
        md_lines.append("")
    report_path.with_suffix(".md").write_text("\n".join(md_lines) + "\n", encoding="utf-8")
    return out


def pick_spotcheck_ids(accepted_ids: list[str], n: int = 5) -> list[str]:
    """Deterministic sample spread across the accepted list."""
    if len(accepted_ids) <= n:
        return list(accepted_ids)
    if n == 1:
        return [accepted_ids[0]]
    out = []
    for i in range(n):
        idx = round(i * (len(accepted_ids) - 1) / (n - 1))
        if accepted_ids[idx] not in out:
            out.append(accepted_ids[idx])
    return out[:n]
