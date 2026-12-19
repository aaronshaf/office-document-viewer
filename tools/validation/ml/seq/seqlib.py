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
    # numbering augmentation (seq3): numbered-heading info, only filled when the npz has `numlen`
    numlen: torch.Tensor | None = None   # [N] int64 leading section-number token length (0 = none)
    docid: torch.Tensor | None = None    # [N] int64 document index (npz `doc`)
    hn_frac: torch.Tensor | None = None  # [N] float32 per-row (doc-level): share of the doc's lines that are NUMBERED headings
    raw_share: torch.Tensor | None = None  # [N] float32 raw doc_numberedShare
    aug: dict = field(default_factory=dict)  # column indices / z-values used by `apply_strip`
    row_w: torch.Tensor | None = None    # [N] float32 per-row loss weight (hard-example mining); None = 1


REL_NAMES = ["rel_logRatio", "rel_gt105", "rel_gt115", "rel_gt135", "rel_dPrev", "rel_dNext", "rel_localPeak", "rel_shortLarge", "rel_boldLarge"]


def rel_size_features(x: np.ndarray, names: list[str]) -> np.ndarray:
    """'Large relative to body' signals derived ONLY from existing dump columns (a runtime can recompute them from the 68 inputs):
    log size ratio, three step flags, difference to the previous / next line's ratio, local peak, large+short, large+bold."""
    ix = {n: i for i, n in enumerate(names)}
    r = np.nan_to_num(x[:, ix["fontSizeRatioToBody"]], nan=1.0)
    pr = np.nan_to_num(x[:, ix["prev_fontSizeRatioToBody"]], nan=r)  # missing neighbour: no difference
    nx = np.nan_to_num(x[:, ix["next_fontSizeRatioToBody"]], nan=r)
    pr = np.where(np.isnan(x[:, ix["prev_fontSizeRatioToBody"]]), r, pr)
    nx = np.where(np.isnan(x[:, ix["next_fontSizeRatioToBody"]]), r, nx)
    wc = np.nan_to_num(x[:, ix["wordCount"]], nan=99.0)
    bold = np.nan_to_num(x[:, ix["isBold"]], nan=0.0) > 0.5
    big = r > 1.05
    return np.stack([np.log(np.clip(r, 0.25, 6.0)), big, r > 1.15, r > 1.35, np.clip(r - pr, -2, 2), np.clip(r - nx, -2, 2),
                     (r - pr > 0.05) & (r - nx > 0.05), big & (wc <= 10), big & bold], 1).astype(np.float64)


def load_data(path: Path, stack: Path | None = None, page_flag: bool = True, as_input: bool = True, teacher: bool = False, y_key: str = "y", doctype: bool = False,
              relsize: bool = False, norm: dict | None = None) -> Data:
    """`norm` (a checkpoint's `norm` dict) re-uses that model's standardisation / char vocabulary instead of fitting on this file's TRAIN."""
    d = np.load(path)
    x = d["x"].astype(np.float64)
    names_l = [str(n) for n in d["names"]]
    pc_raw = x[:, names_l.index("doc_pageCount")].copy()
    raw_share = x[:, names_l.index("doc_numberedShare")].copy().astype(np.float32) if "doc_numberedShare" in names_l else None
    rel_raw = rel_size_features(x, names_l) if relsize else None
    split, doc, page = d["split"], d["doc"], d["page"]
    # documents must be contiguous
    chg = np.flatnonzero(np.diff(doc) != 0) + 1
    starts = np.r_[0, chg]
    ends = np.r_[chg, len(doc)]
    assert len(set(doc[starts])) == len(starts), "documents are not contiguous"
    tr = split == 0
    # --- numeric normalisation (fit on TRAIN only)
    ncol = x.shape[1]
    if norm is not None:
        logc = np.zeros(ncol, bool); logc[norm["logCols"]] = True
    else:
        nonneg = np.nanmin(x[tr], 0) >= 0
        logc = nonneg & (np.nanmax(x[tr], 0) > 30)
    x[:, logc] = np.log1p(x[:, logc])
    if norm is not None:
        mu, sd, miss_cols = np.array(norm["mean"]), np.array(norm["std"]), np.array(norm["missCols"], dtype=int)
    else:
        mu = np.nanmean(x[tr], 0)
        sd = np.nanstd(x[tr], 0)
        sd[~(sd > 1e-9)] = 1.0
        miss_cols = np.flatnonzero(np.isnan(x[tr]).any(0))
    miss = np.isnan(x[:, miss_cols]).astype(np.float32)
    z = np.clip((x - mu) / sd, -6, 6)
    z = np.nan_to_num(z, nan=0.0).astype(np.float32)
    parts = [z, miss]
    rel_norm = None
    if relsize:
        if norm is not None and "rel" in norm:
            rmu, rsd = np.array(norm["rel"]["mean"]), np.array(norm["rel"]["std"])
        else:
            rmu, rsd = rel_raw[tr].mean(0), rel_raw[tr].std(0)
            rsd[~(rsd > 1e-9)] = 1.0
        rel_norm = {"mean": rmu.tolist(), "std": rsd.tolist(), "names": REL_NAMES}
        parts.append(np.clip((rel_raw - rmu) / rsd, -6, 6).astype(np.float32))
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
    if norm is not None:
        top = np.array(norm["chars"], dtype=np.int64)
    else:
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
              "chars": top.tolist(), "pageFlag": bool(page_flag), "doctype": bool(doctype), "stack": bool(stack is not None and as_input),
              "relsize": bool(relsize), **({"rel": rel_norm} if rel_norm else {})},
    )
    if "numlen" in d.files:  # numbering-augmentation inputs
        yv = d[y_key].astype(np.int64)
        heading = (yv >= 1) & (yv <= 6)
        nl = d["numlen"].astype(np.int64)
        nh = np.bincount(doc, weights=(heading & (nl > 0)).astype(np.float64))
        cntd = np.bincount(doc).clip(min=1)
        out.numlen = torch.from_numpy(nl).to(DEV)
        out.docid = torch.from_numpy(doc.astype(np.int64)).to(DEV)
        out.hn_frac = torch.from_numpy((nh / cntd)[doc].astype(np.float32)).to(DEV)
        if raw_share is not None:
            out.raw_share = torch.from_numpy(raw_share).to(DEV)

        def z0(name: str, raw: float) -> float:
            c = names_l.index(name)
            v = np.log1p(raw) if logc[c] else raw
            return float(np.clip((v - mu[c]) / sd[c], -6, 6))

        mc = [int(c) for c in miss_cols]
        nd = names_l.index("numberingDepth") if "numberingDepth" in names_l else -1
        out.aug = {
            "sw": names_l.index("startsWithNumbering"), "sw0": z0("startsWithNumbering", 0.0), "nd": nd,
            "nd_miss": (len(names_l) + mc.index(nd)) if nd in mc else -1,
            "share": names_l.index("doc_numberedShare"), "share_mu": float(mu[names_l.index("doc_numberedShare")]), "share_sd": float(sd[names_l.index("doc_numberedShare")]),
        }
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
    strip_p: float = 0.0     # per epoch, P(document is "unnumbered"): numbering of its HEADING lines is removed (text prefix + numbering features)
    numdrop_p: float = 0.0   # per epoch, P(numbered line loses its numbering) for ANY numbered line (label-blind numbering dropout)
    up_unnum: float = 1.0    # loss weight multiplier of heading lines without numbering (incl. the stripped ones)
    relsize: bool = False    # data-level flag (recorded here for the manifest): large-relative-to-body features appended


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


def draw_strip(D: Data, c: Cfg) -> tuple[torch.Tensor, torch.Tensor]:
    """Per-epoch numbering augmentation masks over ALL rows: (strip [N] bool, doc_strip_row [N] bool)."""
    N = len(D.y)
    strip = torch.zeros(N, dtype=torch.bool, device=DEV)
    dsr = torch.zeros(N, dtype=torch.bool, device=DEV)
    if D.numlen is None or (c.strip_p <= 0 and c.numdrop_p <= 0):
        return strip, dsr
    cand = D.numlen > 0
    if c.strip_p > 0:
        ds = torch.rand(int(D.docid.max()) + 1, device=DEV) < c.strip_p
        dsr = ds[D.docid]
        strip |= dsr & cand & (D.y >= 1) & (D.y <= 6)
    if c.numdrop_p > 0:
        strip |= (torch.rand(N, device=DEV) < c.numdrop_p) & cand
    return strip, dsr


def apply_strip(D: Data, x: torch.Tensor, t: torch.Tensor | None, idc: torch.Tensor, mask: torch.Tensor, strip: torch.Tensor, dsr: torch.Tensor):
    """Make stripped lines look like unnumbered ones on BOTH channels: drop the number token from the char ids, clear
    startsWithNumbering / numberingDepth (+ its missing flag), and lower the document-level numbered share of stripped documents."""
    a = D.aug
    sm = strip[idc] & mask
    x = x.clone()
    x[..., a["sw"]] = torch.where(sm, torch.full_like(x[..., a["sw"]], a["sw0"]), x[..., a["sw"]])
    if a["nd"] >= 0:
        x[..., a["nd"]] = torch.where(sm, torch.zeros_like(x[..., a["nd"]]), x[..., a["nd"]])
        if a["nd_miss"] >= 0:
            x[..., a["nd_miss"]] = torch.where(sm, torch.ones_like(x[..., a["nd_miss"]]), x[..., a["nd_miss"]])
    if D.raw_share is not None:
        dm = dsr[idc] & mask
        new = (D.raw_share[idc] - D.hn_frac[idc]).clamp(min=0)
        x[..., a["share"]] = torch.where(dm, ((new - a["share_mu"]) / a["share_sd"]).clamp(-6, 6), x[..., a["share"]])
    if t is not None:
        C = t.shape[-1]
        nl = torch.where(sm, D.numlen[idc], torch.zeros_like(idc))
        pos = torch.arange(C, device=DEV)[None, None] + nl.unsqueeze(-1)
        tp = torch.cat([t, torch.zeros_like(t)], -1)
        t = torch.gather(tp, -1, pos.clamp(max=2 * C - 1))
    return x, t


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
        aug_on = D.numlen is not None and (c.strip_p > 0 or c.numdrop_p > 0)
        strip, dsr = draw_strip(D, c)
        st, lo, hi = make_windows(D, tr_rows, L, rng)
        perm = torch.randperm(len(st), device=DEV)
        st, lo, hi = st[perm], lo[perm], hi[perm]
        tl = 0.0
        for i in range(0, len(st), c.bs):
            x, t, m, idc = gather(D, st[i : i + c.bs], lo[i : i + c.bs], hi[i : i + c.bs], L, c.use_text)
            if not m.any():
                continue
            if aug_on:
                x, t = apply_strip(D, x, t, idc, m, strip, dsr)
            logits = net(x, t, m)
            y = D.y[idc]
            if D.row_w is not None:
                wr = D.row_w[idc][m]
                ce = F.cross_entropy(logits[m], y[m], weight=cw, reduction="none")
                if c.up_unnum != 1.0 and D.numlen is not None:
                    wr = wr * (1 + (c.up_unnum - 1) * (((y >= 1) & (y <= 6)) & ((D.numlen[idc] == 0) | strip[idc])).float()[m])
                loss = (ce * wr).sum() / (cw[y[m]] * wr).sum()
            elif c.up_unnum != 1.0 and D.numlen is not None:
                w_row = 1 + (c.up_unnum - 1) * (((y >= 1) & (y <= 6)) & ((D.numlen[idc] == 0) | strip[idc])).float()
                ce = F.cross_entropy(logits[m], y[m], weight=cw, reduction="none")
                wr = w_row[m]
                loss = (ce * wr).sum() / (cw[y[m]] * wr).sum()
            else:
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
