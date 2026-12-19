"""Tests for the numbering-robust additions (strip augmentation, relative-size features, unnumbered metrics). `python3 -m pytest test_seq3.py`
or `python test_seq3.py` (needs numpy + torch; runs on CPU)."""
from __future__ import annotations

import numpy as np
import torch

import seqlib as S
from numbering import numbering_len


def test_numbering_len():
    assert numbering_len("1.2 Methods") == 4
    assert numbering_len("1 Introduction") == 2
    assert numbering_len("A.3 Proofs") == 4
    assert numbering_len("IV. Results") == 4
    assert numbering_len("3) item") == 3
    for t in ["Attributes", "Appendix B.", "2024 was a year", "Table of Contents", "1.", "x 1 y", ""]:
        assert numbering_len(t) == 0, t


def _toy():
    names = ["fontSizeRatioToBody", "prev_fontSizeRatioToBody", "next_fontSizeRatioToBody", "wordCount", "isBold", "startsWithNumbering", "numberingDepth", "doc_numberedShare", "doc_pageCount"]
    n = 6
    x = np.array([[1.0, np.nan, 1.0, 5, 0, 0, np.nan, 0.5, 3],
                  [1.4, 1.0, 1.0, 3, 1, 1, 1.0, 0.5, 3],
                  [1.0, 1.4, 1.0, 5, 0, 0, np.nan, 0.5, 3],
                  [1.2, 1.0, 1.0, 2, 1, 1, 2.0, 0.5, 3],
                  [1.0, 1.2, 1.0, 5, 0, 0, np.nan, 0.5, 3],
                  [1.0, 1.0, np.nan, 5, 0, 0, np.nan, 0.5, 3]], dtype=np.float32)
    y = np.array([0, 2, 0, 3, 0, 0], dtype=np.int16)
    txt = np.zeros((n, 48), dtype=np.uint16)
    for i, t in enumerate(["body text", "1 Introduction", "more", "2.1 Methods", "x", "y"]):
        txt[i, : len(t)] = [ord(c) for c in t]
    return dict(x=x, y=y, h=y, split=np.zeros(n, np.int8), doc=np.zeros(n, np.int32), page=np.ones(n, np.int32), line=np.arange(n, dtype=np.int32),
                matched=np.ones(n, np.int8), src=np.ones(n, np.int8), txt=txt, names=np.array(names), docnames=np.array(["d"]),
                numlen=np.array([0, 2, 0, 4, 0, 0], np.int16))


def test_rel_size_features_shape_and_values():
    d = _toy()
    r = S.rel_size_features(d["x"].astype(np.float64), [str(n) for n in d["names"]])
    assert r.shape == (6, len(S.REL_NAMES))
    assert r[1, 1] == 1 and r[1, 3] == 1 and r[1, 6] == 1  # 1.4: >1.05, >1.35, local peak
    assert r[1, 8] == 1 and r[1, 7] == 1                    # bold + short
    assert r[0, 1] == 0 and r[2, 3] == 0


def test_strip_removes_numbering_on_both_channels(tmp_path):
    d = _toy()
    p = tmp_path / "toy.npz"
    np.savez(p, **d)
    D = S.load_data(p)
    c = S.Cfg(strip_p=1.0)
    strip, dsr = S.draw_strip(D, c)
    assert strip.cpu().tolist() == [False, True, False, True, False, False]  # headings with a number, doc stripped
    idc = torch.arange(6, device=S.DEV)[None]
    m = torch.ones(1, 6, dtype=torch.bool, device=S.DEV)
    x2, t2 = S.apply_strip(D, D.x[idc], D.txt[idc], idc, m, strip, dsr)
    a = D.aug
    assert torch.allclose(x2[0, 1, a["sw"]], x2[0, 0, a["sw"]])           # startsWithNumbering looks like an unnumbered line
    assert x2[0, 1, a["nd"]] == 0 and x2[0, 1, a["nd_miss"]] == 1
    keep = [i for i in range(x2.shape[-1]) if i != a["share"]]
    assert (x2[0, 0, keep] == D.x[0, keep]).all() and (x2[0, 5, keep] == D.x[5, keep]).all()  # untouched lines identical (except the doc-level share)
    assert (x2[0, :, a["share"]] < D.x[idc][0, :, a["share"]]).all()      # document numbered share lowered for the stripped document
    assert (t2[0, 1, :12] == D.txt[1, 2:14]).all() and (t2[0, 1, 12:] == 0).all()   # "1 Introduction" -> "Introduction"
    assert (t2[0, 3, :7] == D.txt[3, 4:11]).all() and (t2[0, 3, 7:] == 0).all()     # "2.1 Methods" -> "Methods"
    assert (t2[0, 0] == D.txt[0]).all()
    # no augmentation => no change at all
    s0, d0 = S.draw_strip(D, S.Cfg())
    assert not s0.any() and not d0.any()


def test_numdrop_is_label_blind(tmp_path):
    d = _toy()
    d["y"][:] = 0  # no headings at all: dropout still strips numbered lines
    np.savez(tmp_path / "nd.npz", **d)
    D = S.load_data(tmp_path / "nd.npz")
    strip, _ = S.draw_strip(D, S.Cfg(numdrop_p=1.0))
    assert strip.cpu().tolist() == [False, True, False, True, False, False]


def test_norm_reuse_gives_same_features(tmp_path):
    d = _toy()
    p = tmp_path / "toy.npz"
    np.savez(p, **d)
    D = S.load_data(p, relsize=True)
    D2 = S.load_data(p, norm=D.norm, relsize=True)
    assert torch.allclose(D.x, D2.x) and (D.txt == D2.txt).all()


if __name__ == "__main__":
    import tempfile, pathlib
    test_numbering_len(); test_rel_size_features_shape_and_values()
    with tempfile.TemporaryDirectory() as t:
        test_numdrop_is_label_blind(pathlib.Path(t))
        test_strip_removes_numbering_on_both_channels(pathlib.Path(t)); test_norm_reuse_gives_same_features(pathlib.Path(t))
    print("ok")
