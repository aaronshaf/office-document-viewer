#!/usr/bin/env python3
"""Generate a learnable synthetic JSONL dataset matching the line-role contract."""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np

from classes import CLASSES

FEATURE_NAMES = [
    "font_size",
    "is_bold",
    "is_italic",
    "x_left",
    "width",
    "y_top",
    "page_frac",
    "indent",
    "line_height",
    "char_count",
    "word_count",
    "digit_ratio",
    "upper_ratio",
    "starts_with_marker",
    "is_centered",
    "gap_before",
    "space_width",
    "is_all_caps",
    "punct_ratio",
    "ends_with_colon",
]

# Class prior over PDF lines (body-heavy, rare headings/formula).
PRIOR = np.array(
    [
        0.50,  # body
        0.02,  # h1
        0.05,  # h2
        0.04,  # h3
        0.02,  # h4
        0.015,  # h5
        0.015,  # h6
        0.10,  # list_item
        0.03,  # caption
        0.03,  # footnote
        0.05,  # artifact
        0.05,  # table_cell
        0.02,  # formula
        0.02,  # other
        0.02,  # code
    ],
    dtype=np.float64,
)
PRIOR /= PRIOR.sum()

TEXT_SNIPPETS = {
    "body": [
        "The following section reviews prior work on document structure.",
        "Results are consistent with the measurements reported above.",
        "In this paper we describe a method for tagging PDF content.",
    ],
    "h1": ["Introduction", "Related Work", "Conclusion"],
    "h2": ["Experimental Setup", "Baseline Model", "Discussion"],
    "h3": ["Data Collection", "Training Details", "Limitations"],
    "h4": ["Hyperparameters", "Ablation", "Error Analysis"],
    "h5": ["Seed Sensitivity", "Runtime", "Memory"],
    "h6": ["Note on Units", "See Also", "Notation"],
    "list_item": [
        "First, extract text lines from each page.",
        "Second, compute geometric features.",
        "Third, classify each line role.",
    ],
    "caption": [
        "Figure 1. Layout of a sample page.",
        "Table 2. Per-class F1 on the held-out set.",
    ],
    "footnote": [
        "1 See Smith et al. for a longer discussion.",
        "2 Correspondence: authors@example.org.",
    ],
    "artifact": ["Page 12", "CONFIDENTIAL", "Draft — do not circulate"],
    "table_cell": ["12.4", "Accuracy", "n=128", "0.91"],
    "formula": ["E = mc^2", "P(y|x) = softmax(Wx + b)", "F1 = 2PR / (P+R)"],
    "other": ["TODO", "??? ", "[placeholder]"],
    "code": ["def f(x): return x", "for i in range(10):", "}"],
}


def _clip(x: float, lo: float, hi: float) -> float:
    return float(min(hi, max(lo, x)))


def sample_features(rng: np.random.Generator, label: str) -> dict[str, float]:
    """Class-conditional features so a shallow tree can recover the label."""
    page_frac = float(rng.uniform(0.08, 0.88))
    font_size = float(rng.normal(11.0, 0.8))
    is_bold = 0.0
    is_italic = 0.0
    x_left = float(rng.uniform(0.08, 0.18))
    width = float(rng.uniform(0.55, 0.78))
    indent = float(abs(rng.normal(0.0, 0.01)))
    line_height = float(rng.normal(14.0, 1.2))
    char_count = float(rng.integers(40, 120))
    word_count = max(4.0, round(char_count / 5.5))
    digit_ratio = float(rng.beta(1.2, 12.0))
    upper_ratio = float(rng.beta(1.5, 8.0))
    starts_with_marker = 0.0
    is_centered = 0.0
    gap_before = float(rng.uniform(0.0, 8.0))
    space_width = float(rng.normal(3.2, 0.3))
    is_all_caps = 0.0
    punct_ratio = float(rng.beta(1.5, 10.0))
    ends_with_colon = 0.0

    if label == "h1":
        font_size, is_bold, page_frac = 22.0 + rng.normal(0, 1.0), 1.0, float(rng.uniform(0.05, 0.22))
        char_count, is_centered, gap_before = float(rng.integers(8, 32)), 1.0, float(rng.uniform(10, 24))
        upper_ratio, is_all_caps = float(rng.uniform(0.15, 0.45)), 0.0
    elif label == "h2":
        font_size, is_bold, char_count = 16.5 + rng.normal(0, 0.6), 1.0, float(rng.integers(10, 40))
        gap_before = float(rng.uniform(8, 16))
    elif label == "h3":
        font_size, is_bold, char_count = 13.8 + rng.normal(0, 0.4), 1.0, float(rng.integers(10, 42))
        gap_before = float(rng.uniform(6, 12))
    elif label == "h4":
        font_size, is_bold, char_count = 12.4 + rng.normal(0, 0.3), 1.0, float(rng.integers(8, 36))
    elif label == "h5":
        font_size, is_bold, is_italic, char_count = 11.6 + rng.normal(0, 0.25), 1.0, 1.0, float(rng.integers(8, 28))
    elif label == "h6":
        font_size, is_italic, char_count = 11.2 + rng.normal(0, 0.2), 1.0, float(rng.integers(6, 24))
        ends_with_colon = 1.0
    elif label == "list_item":
        starts_with_marker, indent = 1.0, float(rng.uniform(0.12, 0.22))
        x_left = 0.08 + indent
        char_count = float(rng.integers(18, 90))
        font_size = 11.0 + rng.normal(0, 0.4)
    elif label == "caption":
        is_italic, font_size, page_frac = 1.0, 9.5 + rng.normal(0, 0.4), float(rng.uniform(0.35, 0.8))
        char_count, digit_ratio = float(rng.integers(16, 70)), float(rng.uniform(0.05, 0.25))
        is_centered = 1.0 if rng.random() < 0.6 else 0.0
    elif label == "footnote":
        font_size, page_frac = 8.2 + rng.normal(0, 0.3), float(rng.uniform(0.88, 0.97))
        char_count, digit_ratio = float(rng.integers(20, 90)), float(rng.uniform(0.02, 0.15))
        x_left = float(rng.uniform(0.08, 0.14))
    elif label == "artifact":
        page_frac = float(rng.choice([rng.uniform(0.0, 0.06), rng.uniform(0.94, 1.0)]))
        font_size, char_count = 8.0 + rng.normal(0, 0.5), float(rng.integers(4, 24))
        is_all_caps, upper_ratio = 1.0 if rng.random() < 0.5 else 0.0, float(rng.uniform(0.4, 1.0))
        is_centered = 1.0
    elif label == "table_cell":
        font_size, char_count, width = 10.0 + rng.normal(0, 0.4), float(rng.integers(1, 18)), float(rng.uniform(0.08, 0.22))
        digit_ratio, x_left = float(rng.uniform(0.3, 1.0)), float(rng.uniform(0.1, 0.75))
        indent = 0.0
    elif label == "formula":
        font_size, is_italic, char_count = 11.5 + rng.normal(0, 0.5), 1.0, float(rng.integers(6, 40))
        punct_ratio, is_centered = float(rng.uniform(0.25, 0.7)), 1.0
        digit_ratio = float(rng.uniform(0.1, 0.45))
    elif label == "code":
        font_size, char_count = 9.5 + rng.normal(0, 0.3), float(rng.integers(8, 70))
        punct_ratio, indent = float(rng.uniform(0.15, 0.45)), float(rng.uniform(0.02, 0.1))
    elif label == "other":
        font_size, char_count = 11.0 + rng.normal(0, 1.5), float(rng.integers(1, 16))
        punct_ratio, is_all_caps = float(rng.uniform(0.2, 0.8)), 1.0 if rng.random() < 0.3 else 0.0
    else:  # body
        font_size = 11.0 + rng.normal(0, 0.35)
        char_count = float(rng.integers(45, 140))
        is_bold = 1.0 if rng.random() < 0.04 else 0.0

    word_count = max(1.0, round(char_count / (4.8 if label != "table_cell" else 3.0)))
    y_top = _clip(page_frac + rng.normal(0, 0.01), 0.0, 1.0)
    line_height = max(6.0, font_size * 1.25 + rng.normal(0, 0.4))
    space_width = max(1.0, font_size * 0.28 + rng.normal(0, 0.15))

    feats = {
        "font_size": _clip(font_size, 6.0, 36.0),
        "is_bold": is_bold,
        "is_italic": is_italic,
        "x_left": _clip(x_left, 0.0, 1.0),
        "width": _clip(width, 0.02, 1.0),
        "y_top": y_top,
        "page_frac": _clip(page_frac, 0.0, 1.0),
        "indent": _clip(indent, 0.0, 0.5),
        "line_height": line_height,
        "char_count": char_count,
        "word_count": float(word_count),
        "digit_ratio": _clip(digit_ratio, 0.0, 1.0),
        "upper_ratio": _clip(upper_ratio, 0.0, 1.0),
        "starts_with_marker": starts_with_marker,
        "is_centered": is_centered,
        "gap_before": max(0.0, gap_before),
        "space_width": space_width,
        "is_all_caps": is_all_caps,
        "punct_ratio": _clip(punct_ratio, 0.0, 1.0),
        "ends_with_colon": ends_with_colon,
    }
    return feats


def heuristic_label(feats: dict[str, float], true_label: str, rng: np.random.Generator) -> str:
    """Imperfect rule baseline — close to the generating process, with extra errors."""
    if feats["page_frac"] < 0.06 or feats["page_frac"] > 0.94:
        guess = "artifact"
    elif feats["page_frac"] > 0.87 and feats["font_size"] < 9.2:
        guess = "footnote"
    elif feats["starts_with_marker"] > 0.5 or feats["indent"] > 0.11:
        guess = "list_item"
    elif feats["is_bold"] > 0.5 and feats["font_size"] >= 19:
        guess = "h1"
    elif feats["is_bold"] > 0.5 and feats["font_size"] >= 15.5:
        guess = "h2"
    elif feats["is_bold"] > 0.5 and feats["font_size"] >= 13.2:
        guess = "h3"
    elif feats["is_bold"] > 0.5 and feats["font_size"] >= 12.1:
        guess = "h4"
    elif feats["is_bold"] > 0.5 and feats["is_italic"] > 0.5:
        guess = "h5"
    elif feats["ends_with_colon"] > 0.5 and feats["char_count"] < 30:
        guess = "h6"
    elif feats["is_italic"] > 0.5 and feats["font_size"] < 10.2 and feats["is_centered"] > 0.5:
        guess = "caption"
    elif feats["digit_ratio"] > 0.35 and feats["width"] < 0.25:
        guess = "table_cell"
    elif feats["punct_ratio"] > 0.28 and feats["is_italic"] > 0.5 and feats["is_centered"] > 0.5:
        guess = "formula"
    elif feats["char_count"] < 18 and feats["punct_ratio"] > 0.25:
        guess = "other"
    else:
        guess = "body"

    # Heuristic is noisy: ~22% of non-body lines collapse to body, 8% random flip.
    if true_label != "body" and rng.random() < 0.22:
        guess = "body"
    elif rng.random() < 0.08:
        guess = str(rng.choice(CLASSES))
    return guess


def maybe_nulls(feats: dict[str, float], rng: np.random.Generator, p: float) -> dict[str, float | None]:
    out: dict[str, float | None] = {}
    for name, value in feats.items():
        out[name] = None if rng.random() < p else round(float(value), 6)
    return out


def generate(
    n_docs: int = 50,
    seed: int = 42,
    null_prob: float = 0.08,
    label_noise: float = 0.05,
) -> tuple[list[dict], dict]:
    rng = np.random.default_rng(seed)
    n_train, n_val, n_test = 35, 8, 7
    assert n_train + n_val + n_test == n_docs

    rows: list[dict] = []
    for d in range(n_docs):
        if d < n_train:
            split = "train"
        elif d < n_train + n_val:
            split = "val"
        else:
            split = "test"
        n_lines = int(rng.integers(70, 121))
        n_pages = max(1, int(math.ceil(n_lines / 40)))
        for i in range(n_lines):
            label = str(rng.choice(CLASSES, p=PRIOR))
            feats = sample_features(rng, label)
            noisy_label = label
            if rng.random() < label_noise:
                noisy_label = str(rng.choice([c for c in CLASSES if c != label]))
            heur = heuristic_label(feats, noisy_label, rng)
            snippets = TEXT_SNIPPETS[label]
            text = str(snippets[int(rng.integers(0, len(snippets)))])
            rows.append(
                {
                    "doc": f"syn-{d:03d}",
                    "split": split,
                    "page": int(i % n_pages) + 1,
                    "line": i,
                    "text": text,
                    "label": noisy_label,
                    "heuristic": heur,
                    "features": maybe_nulls(feats, rng, null_prob),
                }
            )

    # Guarantee rare classes appear in every split.
    by_split: dict[str, list[int]] = {"train": [], "val": [], "test": []}
    for idx, row in enumerate(rows):
        by_split[row["split"]].append(idx)
    for split, idxs in by_split.items():
        present = {rows[i]["label"] for i in idxs}
        for cls in CLASSES:
            if cls in present:
                continue
            donor = idxs[int(rng.integers(0, len(idxs)))]
            feats = sample_features(rng, cls)
            rows[donor]["label"] = cls
            rows[donor]["heuristic"] = heuristic_label(feats, cls, rng)
            rows[donor]["features"] = maybe_nulls(feats, rng, null_prob)
            rows[donor]["text"] = TEXT_SNIPPETS[cls][0]

    schema = {
        "featureNames": FEATURE_NAMES,
        "classes": CLASSES,
        "nullProb": null_prob,
        "labelNoise": label_noise,
        "nDocs": n_docs,
        "seed": seed,
    }
    return rows, schema


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="JSONL output path (work dir, not the repo)")
    parser.add_argument("--n-docs", type=int, default=50)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--null-prob", type=float, default=0.08)
    parser.add_argument("--label-noise", type=float, default=0.05)
    args = parser.parse_args()

    rows, schema = generate(
        n_docs=args.n_docs,
        seed=args.seed,
        null_prob=args.null_prob,
        label_noise=args.label_noise,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row, separators=(",", ":")) + "\n")
    schema_path = args.out.with_name(args.out.name + ".schema.json")
    schema_path.write_text(json.dumps(schema, indent=2) + "\n", encoding="utf-8")

    counts: dict[str, int] = {c: 0 for c in CLASSES}
    splits: dict[str, int] = {"train": 0, "val": 0, "test": 0}
    for row in rows:
        counts[row["label"]] += 1
        splits[row["split"]] += 1
    print(f"wrote {len(rows)} rows -> {args.out}")
    print(f"schema -> {schema_path}")
    print("splits:", splits)
    print("labels:", counts)


if __name__ == "__main__":
    main()
