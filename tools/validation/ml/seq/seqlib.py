"""Document-as-sequence line-role models (BiGRU / small Transformer) on the cached per-line dump.

Everything lives on the GPU: lines of a document are contiguous in the npz, a training example is a window of
`L` consecutive lines (random phase every epoch, windows may hang over the document edge and are masked),
inference slides overlapping windows and blends logits with a triangular weight.
"""
from __future__ import annotations

import math
import sys
import time
from dataclasses import dataclass, field, asdict
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import NUM_CLASS  # noqa: E402

DEV = torch.device("cuda" if torch.cuda.is_available() else "cpu")
NCHAR = 48


# --------------------------------------------------------------------------- data
@dataclass
class Data:
    x: torch.Tensor          # [N, F] standardised (NaN->0) + missing flags + page flag (+ stack scores)
    txt: torch.Tensor        # [N, NCHAR] int64 char ids (0 pad, 1 unk)
    y: torch.Tensor          # [N] int64
    split: np.ndarray
    doc: np.ndarray
    dstart: torch.Tensor     # [N] start index of the line's document
    dend: torch.Tensor       # [N] end (exclusive)
    docs: dict[int, tuple[int, int]] = field(default_factory=dict)
    n_feat: int = 0
    vocab: int = 0
    norm: dict = field(default_factory=dict)
    teacher: torch.Tensor | None = None  # [N, K] LightGBM probabilities (OOF on train) for distillation


def load_data(path: Path, stack: Path | None = None, page_flag: bool = True, as_input: bool = True, teacher: bool = False, y_key: str = "y", doctype: bool = False) -> Data:
    d = np.load(path)
    x = d["x"].astype(np.float64)
    pc_raw = x[:, [str(n) for n in d["names"]].index("doc_pageCount")].copy()
    split, doc, page = d["split"], d["doc"], d["page"]
    # documents must be contiguous
    chg = np.flatnonzero(np.diff(doc) != 0) + 1
    starts = np.r_[0, chg]
    ends = np.r_[chg, len(doc)]
    assert len(set(doc[starts])) == len(starts), "documents are not contiguous"
    tr = split == 0
    # --- numeric normalisation (fit on TRAIN only)
    ncol = x.shape[1]
    nonneg = np.nanmin(x[tr], 0) >= 0
    logc = nonneg & (np.nanmax(x[tr], 0) > 30)
    x[:, logc] = np.log1p(x[:, logc])
    mu = np.nanmean(x[tr], 0)
    sd = np.nanstd(x[tr], 0)
    sd[~(sd > 1e-9)] = 1.0
    miss_cols = np.flatnonzero(np.isnan(x[tr]).any(0))
    miss = np.isnan(x[:, miss_cols]).astype(np.float32)
    z = np.clip((x - mu) / sd, -6, 6)
    z = np.nan_to_num(z, nan=0.0).astype(np.float32)
    parts = [z, miss]
    if page_flag:
        newpage = np.r_[1, (np.diff(page) != 0) | (np.diff(doc) != 0)].astype(np.float32)
        nextnew = np.r_[newpage[1:], 1].astype(np.float32)
        parts.append(np.stack([newpage, nextnew], 1))
    tproba = np.load(stack)["proba"].astype(np.float32) if (stack is not None and teacher) else None
    if doctype:  # document-type flags from the page count: paper (<25 pages) / report (25-100) / thesis-book (>100)
        parts.append(np.stack([pc_raw < 25, (pc_raw >= 25) & (pc_raw <= 100), pc_raw > 100], 1).astype(np.float32))
    if stack is not None and as_input:
        p = np.load(stack)["proba"].astype(np.float32)
        parts.append(np.log(np.clip(p, 1e-4, 1)) / 4 + 1)  # ~[-1, 1]
    xf = np.concatenate(parts, 1)
    # --- chars
    t = d["txt"]
    cnt = np.bincount(t[tr].ravel(), minlength=65536)
    cnt[0] = 0
    top = np.argsort(-cnt)[:254]
    top = top[cnt[top] >= 5]
    lut = np.ones(65536, dtype=np.int64)
    lut[0] = 0
    lut[top] = np.arange(len(top)) + 2
    txt = lut[t]
    dstart = np.repeat(starts, ends - starts)
    dend = np.repeat(ends, ends - starts)
    out = Data(
        x=torch.from_numpy(xf).to(DEV), txt=torch.from_numpy(txt).to(DEV), y=torch.from_numpy(d[y_key].astype(np.int64)).to(DEV),
        split=split, doc=doc, dstart=torch.from_numpy(dstart).to(DEV), dend=torch.from_numpy(dend).to(DEV),
        n_feat=xf.shape[1], vocab=len(top) + 2,
        norm={"featureNames": [str(n) for n in d["names"]], "logCols": np.flatnonzero(logc).tolist(), "mean": mu.tolist(), "std": sd.tolist(), "missCols": miss_cols.tolist(),
              "chars": top.tolist(), "pageFlag": bool(page_flag), "doctype": bool(doctype), "stack": bool(stack is not None and as_input)},
    )
    if tproba is not None:
        out.teacher = torch.from_numpy(tproba).to(DEV)
    out.docs = {int(doc[s]): (int(s), int(e)) for s, e in zip(starts, ends)}
    return out


# --------------------------------------------------------------------------- model
@dataclass
class Cfg:
    arch: str = "gru"        # gru | tf | mlp
    d: int = 96              # model width
    layers: int = 2
    use_text: bool = False
    char_dim: int = 24
    char_filt: int = 48
    drop: float = 0.2
    window: int = 128
    heads: int = 4
    lr: float = 2e-3
    wd: float = 1e-2
    epochs: int = 40
    patience: int = 8
    bs: int = 32
    wpow: float = 0.5
    seed: int = 1
    stack: bool = False
    sched: str = "onecycle"  # onecycle | plateau (halve lr when VAL stalls; trains until VAL plateaus)
    distill: float = 0.0     # weight of the soft-target term (LightGBM OOF probabilities as teacher)


class CharCNN(nn.Module):
    def __init__(self, vocab: int, dim: int, filt: int):
        super().__init__()
        self.emb = nn.Embedding(vocab, dim, padding_idx=0)
        self.c3 = nn.Conv1d(dim, filt, 3, padding=1)
        self.c5 = nn.Conv1d(dim, filt, 5, padding=2)
        self.out = filt * 2

    def forward(self, t: torch.Tensor) -> torch.Tensor:  # t [M, C]
        e = self.emb(t).transpose(1, 2)
        m = (t != 0).unsqueeze(1)
        h = torch.cat([F.relu(self.c3(e)), F.relu(self.c5(e))], 1).masked_fill(~m, -1e4)
        h = h.max(2).values
        return torch.where(m.any(2), h, torch.zeros_like(h))


class SeqNet(nn.Module):
    def __init__(self, n_feat: int, vocab: int, c: Cfg):
        super().__init__()
        self.c = c
        self.chars = CharCNN(vocab, c.char_dim, c.char_filt) if c.use_text else None
        din = n_feat + (self.chars.out if self.chars else 0)
        self.inp = nn.Sequential(nn.Linear(din, c.d), nn.LayerNorm(c.d), nn.GELU(), nn.Dropout(c.drop))
        if c.arch == "gru":
            self.rnn = nn.GRU(c.d, c.d, num_layers=c.layers, batch_first=True, bidirectional=True, dropout=c.drop if c.layers > 1 else 0)
            dout = 2 * c.d
        elif c.arch == "tf":
            self.pos = nn.Conv1d(c.d, c.d, 5, padding=2, groups=c.d)  # local position signal
            layer = nn.TransformerEncoderLayer(c.d, c.heads, 2 * c.d, c.drop, batch_first=True, norm_first=True, activation="gelu")
            self.enc = nn.TransformerEncoder(layer, c.layers, enable_nested_tensor=False)
            dout = c.d
        else:  # per-line MLP, no context
            self.mlp = nn.Sequential(nn.Linear(c.d, c.d), nn.GELU(), nn.Dropout(c.drop))
            dout = c.d
        self.head = nn.Sequential(nn.LayerNorm(dout), nn.Dropout(c.drop), nn.Linear(dout, NUM_CLASS))

    def forward(self, x: torch.Tensor, t: torch.Tensor | None, mask: torch.Tensor) -> torch.Tensor:
        # x [B, L, F], t [B, L, C], mask [B, L] (True = real line)
        if self.chars is not None:
            B, L, C = t.shape
            x = torch.cat([x, self.chars(t.reshape(B * L, C)).reshape(B, L, -1)], -1)
        h = self.inp(x) * mask.unsqueeze(-1)
        if self.c.arch == "gru":
            h, _ = self.rnn(h)
        elif self.c.arch == "tf":
            h = h + self.pos(h.transpose(1, 2)).transpose(1, 2)
            h = self.enc(h, src_key_padding_mask=~mask)
        else:
            h = self.mlp(h)
        return self.head(h)


# --------------------------------------------------------------------------- windows
def make_windows(D: Data, rows: np.ndarray, L: int, rng: np.random.Generator | None, stride: int | None = None):
    """Window (start, doc_lo, doc_hi) arrays covering every row of the given split. Random phase if rng is given.

    A window may hang over its document's edges; the part outside [lo, hi) is masked (it belongs to a neighbour doc).
    """
    st, lo, hi = [], [], []
    stride = stride or L
    for did in np.unique(D.doc[rows]):
        s, e = D.docs[int(did)]
        off = -int(rng.integers(0, stride)) if rng is not None else -(L - stride)
        a = np.arange(s + off, e, stride)
        st.append(a)
        lo.append(np.full(len(a), s))
        hi.append(np.full(len(a), e))
    return tuple(torch.from_numpy(np.concatenate(v)).to(DEV) for v in (st, lo, hi))


def gather(D: Data, starts, lo, hi, L: int, use_text: bool):
    idx = starts[:, None] + torch.arange(L, device=DEV)[None]
    mask = (idx >= lo[:, None]) & (idx < hi[:, None])
    idc = idx.clamp(0, len(D.y) - 1)
    x = D.x[idc] * mask.unsqueeze(-1)
    t = D.txt[idc] if use_text else None
    return x, t, mask, idc


def class_weights(D: Data, wpow: float) -> torch.Tensor:
    tr = torch.from_numpy(D.split == 0).to(DEV)
    cnt = torch.bincount(D.y[tr], minlength=NUM_CLASS).double()
    n = cnt.sum()
    w = torch.ones(NUM_CLASS, dtype=torch.float64, device=DEV)
    pres = cnt > 0
    w[pres] = (n / (NUM_CLASS * cnt[pres])) ** wpow
    return w.float()


@torch.no_grad()
def predict_logits(net: SeqNet, D: Data, split: int, L: int, bs: int = 256) -> tuple[np.ndarray, np.ndarray]:
    """Sliding-window inference (stride L/2, triangular blend). Returns (row indices, log-probs [n, K])."""
    net.eval()
    rows = np.flatnonzero(D.split == split)
    stride = max(L // 2, 1)
    starts, lo, hi = make_windows(D, rows, L, None, stride)
    N = len(D.y)
    acc = torch.zeros(N, NUM_CLASS, device=DEV)
    wsum = torch.zeros(N, device=DEV)
    wvec = (1 - (torch.arange(L, device=DEV) - (L - 1) / 2).abs() / (L / 2 + 1)).clamp(min=0.05)
    for i in range(0, len(starts), bs):
        x, t, m, idc = gather(D, starts[i : i + bs], lo[i : i + bs], hi[i : i + bs], L, net.c.use_text)
        lp = F.log_softmax(net(x, t, m).float(), -1)
        w = wvec[None].expand_as(m) * m
        acc.index_add_(0, idc.reshape(-1), (lp * w.unsqueeze(-1)).reshape(-1, NUM_CLASS))
        wsum.index_add_(0, idc.reshape(-1), w.reshape(-1))
    ridx = torch.from_numpy(rows).to(DEV)
    out = acc[ridx] / wsum[ridx].clamp(min=1e-9).unsqueeze(-1)
    return rows, out.cpu().numpy()


def macro_f1(y: np.ndarray, p: np.ndarray) -> float:
    cm = np.bincount(y * NUM_CLASS + p, minlength=NUM_CLASS**2).reshape(NUM_CLASS, NUM_CLASS)
    tp = np.diag(cm)
    sup, pr = cm.sum(1), cm.sum(0)
    f1 = 2 * tp / np.maximum(sup + pr, 1)
    return float(f1[sup > 0].mean())


def train_one(D: Data, c: Cfg, log=print, max_minutes: float = 30.0):
    torch.manual_seed(c.seed)
    rng = np.random.default_rng(c.seed)
    net = SeqNet(D.n_feat, D.vocab, c).to(DEV)
    nparam = sum(p.numel() for p in net.parameters())
    opt = torch.optim.AdamW(net.parameters(), lr=c.lr, weight_decay=c.wd)
    cw = class_weights(D, c.wpow)
    tr_rows = np.flatnonzero(D.split == 0)
    L = c.window
    n_win = len(make_windows(D, tr_rows, L, rng)[0])
    total = c.epochs * math.ceil(n_win / c.bs)
    if c.sched == "plateau":
        sched = torch.optim.lr_scheduler.ReduceLROnPlateau(opt, mode="max", factor=0.5, patience=4, min_lr=1e-5)
    else:
        sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=c.lr, total_steps=total + 10, pct_start=0.1)
    best, best_state, bad, t0 = -1.0, None, 0, time.time()
    val_rows = np.flatnonzero(D.split == 1)
    yv = D.y[torch.from_numpy(val_rows).to(DEV)].cpu().numpy()
    hist = []
    for ep in range(c.epochs):
        net.train()
        st, lo, hi = make_windows(D, tr_rows, L, rng)
        perm = torch.randperm(len(st), device=DEV)
        st, lo, hi = st[perm], lo[perm], hi[perm]
        tl = 0.0
        for i in range(0, len(st), c.bs):
            x, t, m, idc = gather(D, st[i : i + c.bs], lo[i : i + c.bs], hi[i : i + c.bs], L, c.use_text)
            if not m.any():
                continue
            logits = net(x, t, m)
            y = D.y[idc]
            loss = F.cross_entropy(logits[m], y[m], weight=cw)
            if c.distill > 0:
                tp = D.teacher[idc][m]
                soft = -(tp * F.log_softmax(logits[m], -1)).sum(-1)
                loss = (1 - c.distill) * loss + c.distill * (soft * cw[y[m]]).sum() / cw[y[m]].sum()
            opt.zero_grad(set_to_none=True)
            loss.backward()
            nn.utils.clip_grad_norm_(net.parameters(), 1.0)
            opt.step()
            if c.sched != "plateau" and sched.last_epoch < total + 9:
                sched.step()
            tl += float(loss.detach())
        _, lp = predict_logits(net, D, 1, L)
        f = macro_f1(yv, lp.argmax(1))
        hist.append((ep, tl, f))
        if c.sched == "plateau":
            sched.step(f)
        if f > best:
            best, bad = f, 0
            best_state = {k: v.detach().clone() for k, v in net.state_dict().items()}
        else:
            bad += 1
        log(f"  ep{ep:02d} loss {tl / max(1, len(st) / c.bs):.4f} val macroF1 {f:.4f} best {best:.4f} ({time.time() - t0:.0f}s)")
        if bad >= c.patience or (time.time() - t0) / 60 > max_minutes:
            break
    net.load_state_dict(best_state)
    return net, best, nparam, hist
