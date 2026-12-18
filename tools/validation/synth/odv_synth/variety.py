"""Profile `v2`: higher layout / font / table / code variety (append-only; profile `v1` is untouched).

Why this exists (ML-J, see tools/validation/ml/README.md "Synthetic fix"):

* The pipeline's table detector swallows the text of detected tables (`consumedSpanIds`), so those lines never
  reach the line dump. v1 only produced clean ruled grids, 491 / 496 of which were detected -> 25 labeled
  `table_cell` lines in 500 docs. v2 mixes ruled, borderless, booktabs, zebra, key/value, text-heavy and
  auto-width tables, so a realistic share survives as individual cell lines (as in the real corpus).
* v1 code blocks were short, narrow, small-font `<pre>` boxes with a `# seed NN` first line, a very different
  distribution from real code (wide, long lines, large documents). There was no line-number gutter in v1 (the
  gutter hypothesis was wrong). v2 varies line length, indent, line numbers (a gutter in the text), prompts and
  `##` output, box vs plain vs paragraph-per-line rendering and mono size, and adds inline `<code>` in body
  paragraphs.

All randomness comes from the caller's seeded `random.Random`, so a document is deterministic per seed.
"""

from __future__ import annotations

import random
from typing import Any

from .model import Block, Cell, StyleConfig

# Only TrueType families (embedded by Chromium as CID TrueType). Chromium embeds Type1/CFF/variable fonts (Nimbus,
# C059, P052, URW, Ubuntu, ...) as *Type 3*; the PDF reader then (a) reports every span as "Helvetica", so mono
# fonts are never detected (monoFraction 0 on `code` lines), and (b) extracts the text WITHOUT inter-word spaces.
# 86% of the long lines in the first synthetic batch had no spaces, against 4% in the real round-trip corpus and
# <1% in arXiv, i.e. a large train/test shift (wordCount ~1, list markers glued to the text, ...). v1 stacks led
# with those fonts in most documents; v2 does not use them.
SERIF_V2 = (
    '"Liberation Serif", "Times New Roman", serif',
    '"DejaVu Serif", "Liberation Serif", serif',
    '"Noto Serif", "Liberation Serif", serif',
    'Georgia, "Liberation Serif", serif',
)
SANS_V2 = (
    '"Liberation Sans", Arial, sans-serif',
    '"DejaVu Sans", "Liberation Sans", sans-serif',
    '"Noto Sans", "Liberation Sans", sans-serif',
    '"Liberation Sans Narrow", "Liberation Sans", sans-serif',
)
MONO_V2 = (
    '"Liberation Mono", "Courier New", monospace',
    '"DejaVu Sans Mono", "Liberation Mono", monospace',
    '"Noto Mono", "Liberation Mono", monospace',
)

PAGE_SIZES = ("letter", "letter", "A4", "A4", "A5", "legal")

TEMPLATES_V2 = (
    "journal",
    "thesis",
    "report",
    "slides",
    "memo",
    "legal",
    "resume",
    "deep",
    "figures",
    "formulas",
    "code",
    "datasheet",
    "manual",
    "newsletter",
    "form",
)
TEMPLATE_WEIGHTS_V2 = {
    "journal": 6,
    "thesis": 6,
    "report": 7,
    "slides": 4,
    "memo": 4,
    "legal": 4,
    "resume": 3,
    "deep": 8,
    "figures": 8,
    "formulas": 8,
    "code": 10,
    "datasheet": 14,
    "manual": 12,
    "newsletter": 6,
    "form": 8,
}

TABLE_KINDS = ("grid", "plain", "booktabs", "zebra", "kv", "textual", "narrow")
CODE_VARIANTS = ("pre-box", "pre-plain", "lines", "lines-shaded")
CODE_LANGS = ("python", "js", "sql", "r", "shell", "c", "json")

_WORDS = (
    "alpha beta count index result value buffer token line page span total items name size path node left "
    "right score width height offset label depth limit queue state frame cache stride level group batch"
).split()


def apply_style_v2(rng: random.Random, style: StyleConfig) -> None:
    """Widen the v1 style draws in place (extra rng draws happen after v1's)."""
    t = style.template
    serif = t in {"journal", "thesis", "legal", "report"} or rng.random() < 0.45
    style.body_font = rng.choice(SERIF_V2 if serif else SANS_V2)
    style.heading_font = rng.choice(SANS_V2 if rng.random() < 0.4 else [style.body_font])
    style.mono_font = rng.choice(MONO_V2)
    if t != "slides":
        style.body_size_pt = round(rng.uniform(8.5, 12.5) if rng.random() < 0.75 else rng.uniform(12.5, 20.0), 1)
    style.line_height = round(rng.uniform(1.1, 1.9), 2)
    style.margin_top_in = round(rng.uniform(0.4, 1.4), 2)
    style.margin_side_in = round(rng.uniform(0.4, 1.4), 2)
    style.margin_bottom_in = round(rng.uniform(0.5, 1.4), 2)
    if t not in {"slides", "journal"}:
        style.page_size = rng.choice(PAGE_SIZES)
    if t == "newsletter":
        style.columns = rng.choice([2, 3, 3])
    elif t in {"datasheet", "form", "manual"}:
        style.columns = rng.choice([1, 1, 1, 2])
    elif t not in {"journal", "slides", "legal", "resume", "memo"}:
        style.columns = rng.choice([1, 1, 1, 2, 2, 3])
    if style.page_size == "A5" and style.columns > 2:
        style.columns = 2
    style.extras = {
        "profile": "v2",
        "paraStyle": rng.choice(["space", "space", "indent"]),
        "listType": rng.choice(["disc", "disc", "square", "circle", "dash"]),
        "olType": rng.choice(["decimal", "decimal", "lower-alpha", "upper-roman", "lower-roman"]),
        "headingWeight": rng.choice([700, 700, 700, 600, 400]),
        "headingItalic": rng.random() < 0.12,
        "headingUpper": rng.random() < 0.1,
        "headingColor": rng.choice(["#111", "#111", "#111", "#1a3a6b", "#7a1f1f", "#222"]),
        "showHeader": rng.random() < 0.75,
        "footerAlign": rng.choice(["center", "center", "right", "left"]),
        "codeRatio": round(rng.uniform(0.55, 1.0), 2),
        "tableFontRatio": round(rng.uniform(0.82, 1.0), 2),
        "tableCellPad": rng.choice([2, 3, 4, 6, 8]),
        "captionAlign": rng.choice(["center", "left", "left"]),
        # Title / heading scale relative to body (v1's CSS gave Heading 1 up to 11x body, i.e. 100pt headings).
        "titleScale": round(rng.uniform(1.15, 1.9), 2),
    }
    style.hanging_indent = style.hanging_indent and rng.random() < 0.6
    # Real documents often set headings in body size + bold (round-trip median h2/h3 size ratio ~1.1).
    style.same_size_bold_headings = rng.random() < 0.3


# --------------------------------------------------------------------------------------------- tables


def _num(rng: random.Random) -> str:
    k = rng.random()
    if k < 0.35:
        return f"{rng.randint(1, 99)}.{rng.randint(0, 9)}"
    if k < 0.55:
        return str(rng.randint(1, 9999))
    if k < 0.7:
        return f"{rng.randint(1, 99)}%"
    if k < 0.8:
        return f"${rng.randint(1, 999)}.{rng.randint(0, 99):02d}"
    if k < 0.9:
        return f"{rng.randint(1, 99)},{rng.randint(100, 999)}"
    return f"{rng.randint(1, 99)}.{rng.randint(0, 99):02d}"


def _frag(rng: random.Random, pool: Any, lo: int, hi: int) -> str:
    words = pool.take(rng, 1)[0].replace('"', "").split()
    k = rng.randint(lo, hi)
    return " ".join(words[:k]).rstrip(".,;:") or "Item"


def make_table(rng: random.Random, pool: Any, caption_n: int) -> list[Block]:
    kind = rng.choice(TABLE_KINDS)
    header = rng.random() < 0.85 and kind != "kv"
    cells: list[Cell] = []
    if kind == "kv":
        n_rows = rng.randint(3, 8)
        for r in range(n_rows):
            cells.append(Cell(text=_frag(rng, pool, 1, 3), is_header=True, row=r, col=0))
            cells.append(Cell(text=_frag(rng, pool, 1, 5) if rng.random() < 0.6 else _num(rng), row=r, col=1))
    elif kind == "textual":
        cols = rng.randint(2, 3)
        n_rows = rng.randint(3, 5)
        if header:
            cells.extend(Cell(text=_frag(rng, pool, 1, 2), is_header=True, row=0, col=c) for c in range(cols))
        for r in range(1 if header else 0, n_rows):
            for c in range(cols):
                cells.append(Cell(text=_frag(rng, pool, 5, 16) if c else _frag(rng, pool, 1, 3), row=r, col=c))
    else:
        cols = rng.randint(2, 6) if kind != "narrow" else rng.randint(2, 3)
        n_rows = rng.randint(3, 9)
        if header:
            cells.extend(Cell(text=_frag(rng, pool, 1, 2)[:16], is_header=True, row=0, col=c) for c in range(cols))
        for r in range(1 if header else 0, n_rows):
            for c in range(cols):
                cells.append(Cell(text=_frag(rng, pool, 1, 3)[:18] if c == 0 else _num(rng), row=r, col=c))
    # Unique cell texts within a table so exact-match labelling is unambiguous.
    seen: set[str] = set()
    for cl in cells:
        base, k = cl.text, 1
        while cl.text.lower() in seen:
            k += 1
            cl.text = f"{base} {k}"
        seen.add(cl.text.lower())
    extra = {
        "table_kind": kind,
        "numeric_align": rng.choice(["left", "right", "center"]),
        "width": "100%" if kind in {"grid", "zebra", "textual", "booktabs"} and rng.random() < 0.7 else "auto",
    }
    cap_text = f"Table {caption_n}. {pool.take(rng, 1)[0][:90].rstrip('.')}."
    blocks = [
        Block(kind="table", text=" ".join(cl.text for cl in cells), role="table_cell", cells=cells, extra=extra),
        Block(kind="paragraph", text=cap_text, role="caption"),
    ]
    if rng.random() < 0.35:
        blocks.reverse()  # caption above the table
    return blocks


def table_css(extras: dict[str, Any], base: float) -> str:
    pad = int(extras.get("tableCellPad", 3))
    fs = round(max(7.5, base * float(extras.get("tableFontRatio", 0.9))), 2)
    return f"""
table {{ width: auto; font-size: {fs}pt; border-collapse: collapse; margin: 0.6em 0 0.3em 0; }}
th, td {{ border: none; padding: {pad}px {pad + 4}px; text-align: left; vertical-align: top; background: none; }}
table.t-grid th, table.t-grid td, table.t-narrow th, table.t-narrow td {{ border: 0.6pt solid #444; }}
table.t-booktabs {{ border-top: 1.2pt solid #111; border-bottom: 1.2pt solid #111; }}
table.t-booktabs th {{ border-bottom: 0.6pt solid #111; }}
table.t-zebra tr:nth-child(even) td {{ background: #eee; }}
table.t-zebra th {{ background: #ccd; }}
table.t-plain th {{ border-bottom: 0.5pt solid #999; }}
table.t-kv th {{ font-weight: 700; width: 30%; }}
table.t-textual td, table.t-textual th {{ width: 33%; }}
table.num-right td.n, table.num-right th.n {{ text-align: right; }}
table.num-center td.n, table.num-center th.n {{ text-align: center; }}
"""


# --------------------------------------------------------------------------------------------- code


def _ident(rng: random.Random) -> str:
    return f"{rng.choice(_WORDS)}_{rng.choice(_WORDS)}{rng.randint(1, 99)}"


def _py(rng: random.Random, n: int) -> list[str]:
    a, b, c = _ident(rng), _ident(rng), _ident(rng)
    lines = [f"def {a}({b}, {c}={rng.randint(1, 50)}):"]
    for _ in range(max(2, n - 2)):
        k = rng.random()
        d = _ident(rng)
        if k < 0.35:
            lines.append(f"    {d} = [{b}[i] * {c} for i in range(len({b})) if {b}[i] > {rng.randint(0, 9)}]")
        elif k < 0.6:
            lines.append(f"    if {d} is None or {b} > {c}:")
            lines.append(f'        raise ValueError("{rng.choice(_WORDS)} out of range: %r" % {b})')
        else:
            lines.append(f"    {d} = {a}({b}, {c} - {rng.randint(1, 5)})")
    lines.append(f"    return {c}")
    return lines


def _js(rng: random.Random, n: int) -> list[str]:
    a, b = _ident(rng), _ident(rng)
    lines = [f"export function {a}({b}, opts = {{}}) {{"]
    for _ in range(max(2, n - 2)):
        d = _ident(rng)
        lines.append(f"  const {d} = {b}.filter((x) => x.{rng.choice(_WORDS)} > {rng.randint(0, 99)}).map(String);")
    lines.append(f"  return {b}.length ? {b} : null;")
    lines.append("}")
    return lines


def _sql(rng: random.Random, n: int) -> list[str]:
    t, c1, c2 = rng.choice(_WORDS), rng.choice(_WORDS), rng.choice(_WORDS)
    return [
        f"SELECT {c1}, {c2}, COUNT(*) AS n_{rng.randint(1, 99)}",
        f"FROM {t}_{rng.randint(1, 99)}",
        f"WHERE {c1} > {rng.randint(0, 99)} AND {c2} IS NOT NULL",
        f"GROUP BY {c1}, {c2}",
        f"ORDER BY n_{rng.randint(1, 99)} DESC LIMIT {rng.randint(5, 50)};",
    ]


def _r(rng: random.Random, n: int) -> list[str]:
    d = _ident(rng)
    lines = [f'{d} <- read.csv("{rng.choice(_WORDS)}{rng.randint(1, 9)}.csv", header = TRUE)', f"summary({d})"]
    for _ in range(rng.randint(2, 4)):
        parts = [
            f"{rng.choice(_WORDS).capitalize():<7}:{rng.randint(0, 9)}.{rng.randint(0, 999):03d}"
            for _ in range(rng.randint(3, 5))
        ]
        lines.append("##  " + "   ".join(parts))
    return lines


def _shell(rng: random.Random, n: int) -> list[str]:
    lines: list[str] = []
    for _ in range(max(2, n - 1)):
        lines.append(
            f"$ {rng.choice(['grep', 'sort', 'curl', 'tar', 'git'])} --{rng.choice(_WORDS)}={rng.randint(1, 99)}"
            f" {_ident(rng)}.txt | head -n {rng.randint(3, 40)}"
        )
        if rng.random() < 0.4:
            lines.append(f"{rng.randint(100, 9999)} {_ident(rng)} ok")
    return lines


def _c(rng: random.Random, n: int) -> list[str]:
    a, b = _ident(rng), _ident(rng)
    lines = [f"static int {a}(const char *{b}, size_t n) {{", "    int acc = 0;"]
    for _ in range(max(1, n - 4)):
        lines.append(f"    for (size_t i = 0; i < n; i++) acc += {b}[i] * {rng.randint(2, 31)};")
    lines += ["    return acc;", "}"]
    return lines


def _json(rng: random.Random, n: int) -> list[str]:
    vals = [str(rng.randint(0, 999)), "true", '"' + rng.choice(_WORDS) + '"']
    items = [f'  "{_ident(rng)}": {rng.choice(vals)},' for _ in range(max(3, n - 2))]
    items[-1] = items[-1].rstrip(",")
    return ["{", *items, "}"]


_LANG_FN = {"python": _py, "js": _js, "sql": _sql, "r": _r, "shell": _shell, "c": _c, "json": _json}


def make_code(rng: random.Random) -> Block:
    lang = rng.choice(CODE_LANGS)
    lines = _LANG_FN[lang](rng, rng.randint(4, 16))
    numbered = rng.random() < 0.35
    if numbered:
        w = max(2, len(str(len(lines))))
        fmt = rng.choice(["{n:>{w}}  {t}", "{n:0{w}} | {t}", "{n}: {t}"])
        lines = [fmt.format(n=i + 1, w=w, t=t) for i, t in enumerate(lines)]
    return Block(
        kind="code",
        text="\n".join(lines),
        role="other",
        extra={"lang": lang, "numbered": numbered, "variant": rng.choice(CODE_VARIANTS)},
    )


def add_inline_code(rng: random.Random, text: str) -> tuple[str, list[str]]:
    """Insert 1-2 identifier-like tokens into a paragraph; the HTML wraps them in <code>."""
    words = text.split(" ")
    if len(words) < 8:
        return text, []
    toks: list[str] = []
    for _ in range(rng.randint(1, 2)):
        tok = rng.choice(
            [f"{_ident(rng)}()", _ident(rng), f"--{rng.choice(_WORDS)}", f"{rng.choice(_WORDS)}.{rng.choice(_WORDS)}"]
        )
        words.insert(rng.randint(2, len(words) - 2), tok)
        toks.append(tok)
    return " ".join(words), toks


def variety_css(extras: dict[str, Any], base: float, mono: str, same_size: bool = False) -> str:
    """Extra CSS appended after the v1 stylesheet for a v2 document."""
    hw = extras.get("headingWeight", 700)
    hi = "italic" if extras.get("headingItalic") else "normal"
    hu = "uppercase" if extras.get("headingUpper") else "none"
    hc = extras.get("headingColor", "#111")
    lt = extras.get("listType", "disc")
    ul_css = (
        "ul { list-style-type: none; } ul > li::before { content: '\\2013\\00a0'; margin-left: -1.1em; }"
        if lt == "dash"
        else f"ul {{ list-style-type: {lt}; }}"
    )
    code_pt = round(max(7.0, base * float(extras.get("codeRatio", 0.85))), 2)
    heading_sizes = ""
    if not same_size:
        t = float(extras.get("titleScale", 2.0))
        weights = (1.0, 0.62, 0.4, 0.24, 0.13, 0.06)
        sizes = [round(base * (1 + (t - 1) * w), 2) for w in weights]
        heading_sizes = "h1.title { font-size: %spt; }\n" % sizes[0] + "\n".join(
            f"h{i + 1} {{ font-size: {sz}pt; }}" for i, sz in enumerate(sizes) if i > 0
        )
    para = (
        "p { text-indent: 1.4em; margin: 0; } p.caption, p.footnote, .codeblock p { text-indent: 0; }"
        if extras.get("paraStyle") == "indent"
        else ""
    )
    return f"""
h1, h2, h3, h4, h5, h6 {{ font-weight: {hw}; font-style: {hi}; text-transform: {hu}; color: {hc}; }}
{heading_sizes}
{ul_css}
ol {{ list-style-type: {extras.get("olType", "decimal")}; }}
.caption {{ text-align: {extras.get("captionAlign", "center")}; }}
{para}
pre, code {{ font-size: {code_pt}pt; }}
pre.c-plain {{ background: none; border: none; padding: 0.2em 0; }}
p code {{ background: #f1f1f1; }}
.codeblock {{ margin: 0.5em 0; font-family: {mono}; font-size: {code_pt}pt; page-break-inside: avoid; }}
.codeblock.shaded {{ background: #f2f2f2; padding: 0.3em 0.5em; }}
.codeblock p.cl {{ margin: 0; font-family: inherit; white-space: pre-wrap; text-align: left; line-height: 1.25; }}
{table_css(extras, base)}
"""
