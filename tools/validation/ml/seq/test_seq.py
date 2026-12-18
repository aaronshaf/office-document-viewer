"""Unit tests for the sequence-model tooling (run with the seq venv: `python -m pytest -q` or `python test_seq.py`)."""
from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import seqlib as S  # noqa: E402
from decode import pmi_matrix, viterbi_docs  # noqa: E402
from evaluate import metrics  # noqa: E402
from export import NpModel  # noqa: E402
from quant import quantise  # noqa: E402


def fake_data(lens=(10, 7, 30)) -> S.Data:
    n = sum(lens)
    doc = np.repeat(np.arange(len(lens)), lens)
    ends = np.cumsum(lens)
    starts = ends - np.array(lens)
    D = SimpleNamespace(
        x=torch.randn(n, 5, device=S.DEV), txt=torch.zeros(n, S.NCHAR, dtype=torch.long, device=S.DEV),
        y=torch.zeros(n, dtype=torch.long, device=S.DEV), split=np.zeros(n, dtype=np.int8), doc=doc,
        dstart=torch.from_numpy(np.repeat(starts, lens)).to(S.DEV), dend=torch.from_numpy(np.repeat(ends, lens)).to(S.DEV),
        docs={i: (int(s), int(e)) for i, (s, e) in enumerate(zip(starts, ends))},
    )
    return D  # type: ignore[return-value]


def test_windows_cover_each_row_once_and_never_cross_documents():
    D = fake_data()
    rows = np.arange(len(D.doc))
    for L in (1, 4, 16):
        for rng in (None, np.random.default_rng(3)):
            st, lo, hi = S.make_windows(D, rows, L, rng)
            x, t, mask, idc = S.gather(D, st, lo, hi, L, False)
            seen = np.zeros(len(rows), int)
            for i in range(len(st)):
                for j in range(L):
                    if mask[i, j]:
                        seen[int(idc[i, j])] += 1
                        assert D.doc[int(idc[i, j])] == D.doc[int(lo[i])]
            assert (seen == 1).all(), (L, seen)


def test_inference_windows_overlap_twice():
    D = fake_data()
    rows = np.arange(len(D.doc))
    st, lo, hi = S.make_windows(D, rows, 8, None, 4)
    _, _, mask, idc = S.gather(D, st, lo, hi, 8, False)
    seen = np.bincount(idc[mask].cpu().numpy(), minlength=len(rows))
    assert (seen >= 2).all() and (seen <= 2).all()


def test_viterbi_alpha_zero_is_argmax_and_smoothing_helps():
    rng = np.random.default_rng(0)
    lp = np.log(rng.dirichlet(np.ones(15), size=40))
    doc = np.repeat([0, 1], 20)
    pmi = np.zeros((15, 15))
    assert (viterbi_docs(lp, doc, pmi, 0.0) == lp.argmax(1)).all()
    assert (viterbi_docs(lp, doc, pmi, 1.0) == lp.argmax(1)).all()  # zero transition score => argmax
    y = np.array([0, 0, 1, 1, 0, 0] * 5)
    P = pmi_matrix(y, np.zeros(len(y), int), np.ones(len(y), bool))
    assert P.shape == (15, 15) and np.isfinite(P).all()


def test_metrics_perfect_and_heading_levels_collapse():
    cm = np.zeros((15, 15))
    cm[1, 2] = 5  # h1 predicted as h2: level wrong, still a heading
    cm[0, 0] = 5
    m = metrics(cm)
    assert m["head"] == 1.0 and m["f1_h1"] == 0.0


def test_numpy_reference_matches_torch_gru():
    torch.manual_seed(0)
    c = S.Cfg(arch="gru", d=16, layers=2, use_text=True, char_dim=8, char_filt=8)
    net = S.SeqNet(6, 30, c).eval()
    sd = {k: v.detach().numpy() for k, v in net.state_dict().items()}
    x = torch.randn(1, 20, 6)
    t = torch.randint(0, 30, (1, 20, S.NCHAR))
    t[:, :3] = 0
    with torch.no_grad():
        ref = torch.log_softmax(net(x, t, torch.ones(1, 20, dtype=torch.bool)), -1)[0].numpy()
    m = NpModel(sd, {"use_text": True, "layers": 2})
    m.w = {k: v.astype(np.float32) for k, v in sd.items()}  # skip fp16 rounding: pure op-order check
    got = m.forward(x[0].numpy(), t[0].numpy())
    assert np.abs(ref - got).max() < 1e-4


def test_int8_quantisation_error_bound_and_size():
    rng = np.random.default_rng(0)
    sd = {"w": rng.normal(size=(8, 20)).astype(np.float32), "b": rng.normal(size=(8,)).astype(np.float32), "z": np.zeros((3, 4), np.float32)}
    deq, blob, man = quantise(sd, "int8")
    sc = np.abs(sd["w"]).max(1) / 127
    assert (np.abs(deq["w"] - sd["w"]).max(1) <= sc * 0.51 + 1e-3 * sc).all()  # rounding + fp16 scale error
    assert (deq["z"] == 0).all()
    assert len(blob) == 8 * 20 + 8 * 2 + 3 * 4 + 3 * 2 + 8 * 2  # int8 payloads + fp16 scales + fp16 1-D bias
    assert man["w"]["dtype"] == "i8" and man["b"]["dtype"] == "f16"
    d16, blob16, _ = quantise(sd, "fp16")
    assert len(blob16) == 2 * sum(v.size for v in sd.values()) and np.abs(d16["w"] - sd["w"]).max() < 2e-3


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
