"""Assemble the committed label-audit report (small JSON + MD) from the audit work-dir artifacts.

  make_audit_report.py --work ~/odv-ml-work/audit/2026-12-18 --annotations reports/label-audit-annotations.json \
      --out-json reports/label-audit-2026-12-18.json --out-md reports/label-audit-2026-12-18.md
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path


def key_of(c: dict) -> str:
    return "|".join((c["corpus"], c["labelToPred"], c["docType"], c["pattern"]))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--work", type=Path, required=True)
    ap.add_argument("--annotations", type=Path, required=True)
    ap.add_argument("--out-json", type=Path, required=True)
    ap.add_argument("--out-md", type=Path, required=True)
    a = ap.parse_args()
    w = a.work
    before = json.loads((w / "clusters-before.json").read_text())
    after_counts = dict((k, v) for k, v in json.loads((w / "counts-after.json").read_text()))
    after = json.loads((w / "clusters-after.json").read_text())["summary"]
    ann = json.loads(a.annotations.read_text())
    clusters = []
    for c in before["clusters"]:
        n = ann.get(str(c["rank"]), {})
        after_n = after_counts.get(key_of(c), 0)
        status = n.get("status")
        # honest status: the OOF model is retrained on the audited labels, so a cluster that a fix targets but that does not
        # shrink is reported as such (remaining lines are then mostly plausible labels the model disagrees with)
        if status == "fixed" and after_n >= 0.5 * c["lines"]:
            status = "fix applied, cluster persists (remaining lines mostly plausible / ambiguous labels)"
        elif status == "partially-fixed" and after_n >= c["lines"]:
            status = "fix applied, no measurable reduction (remaining lines are mostly text absent from the GT)"
        clusters.append({**c, "linesAfterAudit": after_n, "diagnosis": n.get("diagnosis"), "fix": n.get("fix"),
                         "status": status, "examples": [{**e, "text": e["text"][:70]} for e in c["examples"][:3]]})
    report = {
        "date": "2026-12-18", "summaryBefore": before["summary"], "summaryAfter": after,
        "note": "confident (p>0.8) out-of-fold disagreements over real TRAIN+VAL docs (5-fold grouped by document, real-only recipe); "
                "'linesAfterAudit' counts the same (corpus, label->pred, doc type, pattern) cluster against the audited labels (matcher dropped from the key)",
        "docTypes": json.loads((w / "doctypes.json").read_text()),
        "labelChanges": json.loads((w / "merge-report.json").read_text())["stats"],
        "clusters": clusters,
    }
    a.out_json.write_text(json.dumps(report, indent=1, ensure_ascii=False) + "\n")
    rows = ["| # | corpus | label->pred | matcher | doc type | pattern | lines (v3 -> audited) | docs | diagnosis | fix | status | example |",
            "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for c in clusters:
        ex = (c["examples"][0]["text"] if c["examples"] else "").replace("|", "\\|")
        fx = (c["fix"] or "-").split(" ")[0]
        rows.append(f"| {c['rank']} | {c['corpus']} | {c['labelToPred']} | {c['matcher']} | {c['docType']} | {c['pattern']} | {c['lines']} -> {c['linesAfterAudit']} | "
                    f"{c['docs']} | {c['diagnosis']} | {fx} | {c['status']} | `{ex}` |")
    a.out_md.write_text(
        "# Label audit 2026-12-18: top-50 disagreement clusters\n\n"
        f"OOF accuracy {before['summary']['oofAccuracy']} -> {after['oofAccuracy']}; confident disagreements "
        f"{before['summary']['confidentDisagreements']} -> {after['confidentDisagreements']}; top-50 clusters cover "
        f"{before['summary']['top50Coverage']:.0%} of the disagreements. See `tools/validation/ml/README.md` (\"Label audit\").\n\n" + "\n".join(rows) + "\n")
    print(a.out_json, a.out_json.stat().st_size, a.out_md.stat().st_size)


if __name__ == "__main__":
    main()
