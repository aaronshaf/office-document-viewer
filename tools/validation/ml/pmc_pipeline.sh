#!/usr/bin/env bash
# PMC batch 4 (publisher PDFs + JATS labels): fetch -> process -> shard -> TS dump -> splits-v5 -> combined5. Data never committed.
#
#   pmc_pipeline.sh fetch|process|dump|split|lean|train|eval   (each step is resumable; run from anywhere)
#
# Memory: every step runs in its own `systemd-run --user --scope -p MemoryMax=...` (the box is shared; this task is capped at 6 GB).
# The TS dump runs ONE shard (<= 100 docs) at a time (peak ~1 GB); the splits step streams.
set -euo pipefail
REPO="${ODV_REPO:-$HOME/odv-pmc}"
W="${PMC_WORK:-$HOME/odv-ml-work/pmc}"            # pdf/ xml/ gt/ index.json reports/ (never committed)
OUT="${PMC_OUT:-$HOME/odv-ml-work/pmc-b4}"        # dump + combined5 (never committed)
A="$HOME/odv-ml-work"
SHARD="${PMC_SHARD:-100}"
run() { systemd-run --user --scope -q -p "MemoryMax=$1" -p MemorySwapMax=0 "${@:2}"; }
cd "$REPO/tools/validation/latex-corpus"
export PYTHONPATH=.
case "${1:-}" in
fetch)
  run 1G python3 -m latex_corpus.pmc fetch --work-dir "$W" --want "${PMC_WANT:-600}"
  run 1G python3 -m latex_corpus.pmc fetch-lang --work-dir "$W" --want "${PMC_LANG_WANT:-30}"
  python3 -m latex_corpus.pmc merge --work-dir "$W" ;;
process)
  run 4G python3 -m latex_corpus.pmc process --work-dir "$W" --jobs 4 --manifest-out "$REPO/tools/validation/latex-corpus/manifest-pmc.json" ;;
dump)
  mkdir -p "$OUT"
  REPO_MANIFEST="$REPO/tools/validation/latex-corpus/manifest-pmc.json" python3 - "$W" "$SHARD" <<'PY'
import json, os, sys
w, n = sys.argv[1], int(sys.argv[2])
ids = [p["id"] for p in json.load(open(os.environ["REPO_MANIFEST"]))["papers"]]
ids.sort()
for k in range(0, len(ids), n):
    d = f"{w}/shards/s{k // n:02d}"
    for sub, ext in (("pdf", "pdf"), ("gt", "json")):
        os.makedirs(f"{d}/{sub}", exist_ok=True)
        for i in ids[k:k + n]:
            dst = f"{d}/{sub}/{i}.{ext}"
            if not os.path.lexists(dst):
                os.symlink(f"{w}/{sub}/{i}.{ext}", dst)
print(len(ids), "docs in", (len(ids) + n - 1) // n, "shards")
PY
  cd "$REPO"
  for s in "$W"/shards/s*; do
    b=$(basename "$s")
    [ -s "$OUT/dump-$b.jsonl" ] && continue
    run 3G bun tools/validation/src/a11y/runPdfA11yBench.ts --dump-features="$OUT/dump-$b.jsonl" --set=external --gt-dir="$s" > "$OUT/dump-$b.log" 2>&1
  done
  cat "$OUT"/dump-s*.jsonl > "$OUT/pmc-b4.jsonl"; cp "$OUT/dump-s00.jsonl.schema.json" "$OUT/pmc-b4.jsonl.schema.json" ;;
split)
  cd "$REPO/tools/validation/ml"
  run 4G uv run python make_split.py --roundtrip "$A/line-features.jsonl" --synth "$A/ablate/synth.jsonl" \
    --latex "$A/ablate/latex.jsonl" "$A/ablate/latex-b2.jsonl" "$A/ablate/latex-b3.jsonl" --pmc "$OUT/pmc-b4.jsonl" \
    --out "$OUT/combined5.jsonl" --manifest splits/splits-v5.json --check-against splits/splits-v4.json | tee "$OUT/split-v5.log" ;;
lean)
  cd "$REPO/tools/validation/ml"
  python3 lean_combined.py "$OUT/combined5.jsonl" "$OUT/combined5-lean.jsonl" ;;
train)  # recipe B, 3 seeds: after (roundtrip,latex,pmc) and before (roundtrip,latex), float32 matrix, 6 GB cap
  cd "$REPO/tools/validation/ml"; export ODV_FEATURE_DTYPE=float32; mkdir -p "$OUT/runs5"
  for spec in "B5 roundtrip,latex,pmc" "B4f roundtrip,latex"; do
    set -- $spec
    for seed in 42 1 2; do
      n=$1_s$seed; [ -f "$OUT/runs5/$n/odv-gbdt-v1.json" ] && continue
      extra=""; [ "$seed" != 42 ] && extra="--seed $seed"
      run 6G uv run python -u train.py --data "$OUT/combined5-lean.jsonl" --out "$OUT/runs5/$n" --work-dir "$OUT/work5" \
        --train-sources "$2" --split-version 5 --hybrid-tune val --parity-test-sample 30000 --no-suspects $extra > "$OUT/runs5/$n.log" 2>&1
    done
  done ;;
eval)
  cd "$REPO/tools/validation/ml"; export ODV_FEATURE_DTYPE=float32; R="$OUT/runs5"
  run 5G uv run python pmc_eval.py --data "$OUT/combined5-lean.jsonl" --splits-v2 splits/splits-v2.json --splits-v4 splits/splits-v4.json \
    --splits-v5 splits/splits-v5.json --before B4f=$R/B4f_s42 --before B4f1=$R/B4f_s1 --before B4f2=$R/B4f_s2 \
    --after B5=$R/B5_s42 --after B51=$R/B5_s1 --after B52=$R/B5_s2 --boot 1000 --json "$OUT/pmc_eval.json" > "$OUT/pmc_eval.md" ;;
*) echo "usage: $0 fetch|process|dump|split|lean|train|eval" >&2; exit 2 ;;
esac
