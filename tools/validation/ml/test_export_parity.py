#!/usr/bin/env python3
"""Regression test: odv-gbdt-v1 export must reproduce LightGBM predict_proba to ~1e-9 on continuous data.

The first real-data run failed parity (maxAbsDiff ~0.15) because split thresholds were rounded to 6
significant digits; LightGBM thresholds are midpoints between neighbouring training values, so rounding
re-routed real rows. Also covers NaN handling for a feature that had no NaN at training time (LightGBM then
treats NaN as 0.0, i.e. missing_type="None").

Run: uv run python test_export_parity.py
"""

from __future__ import annotations

import sys

import lightgbm as lgb
import numpy as np

from classes import NUM_CLASS
from odv_gbdt import export_from_booster, predict_proba_rows


def main() -> int:
    rng = np.random.default_rng(7)
    n, k = 4000, 7
    x = rng.normal(size=(n, k)) * np.array([1.0, 10.0, 0.01, 1000.0, 1.0, 1.0, 1.0])
    x[:, 4] = np.round(x[:, 4], 1)  # coarse feature
    # Fine-grained feature: neighbouring values are 1e-7 apart, far below 6 significant digits.
    x[:, 6] = 1.0 + rng.integers(0, 2000, size=n) * 1e-7
    x[rng.random(n) < 0.15, 5] = np.nan  # feature 5 carries NaN at train time; feature 3 does not
    score = x[:, 0] + (x[:, 6] - 1.0) * 5e3 + 0.5 * np.nan_to_num(x[:, 5]) - x[:, 2] * 40 + (x[:, 3] > 100) * 2
    y = np.digitize(score, np.quantile(score, np.linspace(0, 1, NUM_CLASS + 1)[1:-1])).astype(np.int32)
    names = [f"f{i}" for i in range(k)]
    params = {
        "objective": "multiclass",
        "num_class": NUM_CLASS,
        "num_leaves": 15,
        "learning_rate": 0.1,
        "min_data_in_leaf": 10,
        "verbosity": -1,
        "zero_as_missing": False,
        "seed": 1,
    }
    booster = lgb.train(params, lgb.Dataset(x, label=y, feature_name=names), num_boost_round=30)
    exported, _, used = export_from_booster(booster, feature_names=names, num_iteration=30)

    # Predict-time inputs: fresh continuous rows plus NaNs in every feature (including ones never NaN in training).
    xt = rng.normal(size=(1500, k)) * np.array([1.0, 10.0, 0.01, 1000.0, 1.0, 1.0, 1.0])
    xt[:, 6] = 1.0 + rng.integers(0, 2000, size=1500) * 1e-7
    xt[rng.random(xt.shape) < 0.1] = np.nan
    rows = [{"features": {n_: (None if np.isnan(v) else float(v)) for n_, v in zip(names, r)}} for r in xt]
    lgb_p = booster.predict(xt, num_iteration=used)
    exp_p = predict_proba_rows(exported, rows)
    diff = float(np.max(np.abs(lgb_p - exp_p)))
    print(f"max |lightgbm - export| = {diff:.3e} over {len(rows)} rows, {used} iterations")
    if diff > 1e-7:
        print("FAIL: export does not reproduce LightGBM", file=sys.stderr)
        return 1
    print("PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
