"""Random structured document + style config. Seeded and deterministic."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Literal

from .corpus import SentencePool
from .textnorm import compact_text

TEMPLATES = (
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
)

# Oversample rare-role templates (deep headings, captions, formulas, code).
TEMPLATE_WEIGHTS = {
    "journal": 8,
    "thesis": 8,
    "report": 8,
    "slides": 5,
    "memo": 5,
    "legal": 5,
    "resume": 4,
    "deep": 14,
    "figures": 14,
    "formulas": 14,
    "code": 14,
}

SERIF_STACKS = (
    '"Liberation Serif", "Nimbus Roman", "DejaVu Serif", "Times New Roman", Times, serif',
    '"Nimbus Roman", "Liberation Serif", Georgia, serif',
    '"DejaVu Serif", "Liberation Serif", "Palatino Linotype", Palatino, serif',
    'Georgia, "Liberation Serif", serif',
    'C059, "Century Schoolbook", "Liberation Serif", serif',
)
SANS_STACKS = (
    '"Liberation Sans", "Nimbus Sans", "DejaVu Sans", Arial, Helvetica, sans-serif',
    '"DejaVu Sans", "Liberation Sans", "Noto Sans", sans-serif',
    '"Noto Sans", "Liberation Sans", Arial, sans-serif',
    'Arial, Helvetica, "Liberation Sans", sans-serif',
    '"Nimbus Sans", "Liberation Sans", sans-serif',
)
MONO_STACKS = (
    '"Liberation Mono", "DejaVu Sans Mono", "Nimbus Mono PS", "Courier New", monospace',
    '"DejaVu Sans Mono", "Liberation Mono", Consolas, monospace',
    '"Noto Mono", "Liberation Mono", monospace',
)

FORMULAS = (
    "P(y | x) = softmax(W x + b)",
    "F1 = 2 P R / (P + R)",
    "E = m c^2",
    "a^2 + b^2 = c^2",
    "L = - sum_i y_i log yhat_i",
    "theta <- theta - eta * nabla L(theta)",
    "H(X) = - sum_x p(x) log p(x)",
    "d/dx (u v) = u dv/dx + v du/dx",
    "int_0^1 x^2 dx = 1/3",
    "||Ax - b||_2^2 + lambda ||x||_1",
)

CODE_SNIPPETS = (
    "def fit(X, y, lr=0.01):\n    w = zeros(X.shape[1])\n    for _ in range(200):\n        w -= lr * X.T @ (X @ w - y)\n    return w\n",
    "function classify(line) {\n  if (line.fontSize > 16 && line.bold) return 'h1';\n  return 'body';\n}\n",
    "SELECT page, role, COUNT(*) AS n\nFROM lines\nGROUP BY page, role\nORDER BY n DESC;\n",
    "class Block:\n    def __init__(self, role, text):\n        self.role = role\n        self.text = text\n",
    "for i, span in enumerate(page.spans):\n    key = compact(span.text)\n    if key in index:\n        labels[i] = index[key]\n",
)


@dataclass
class Cell:
    text: str
    is_header: bool = False
    row: int = 0
    col: int = 0
    rowspan: int = 1
    colspan: int = 1


@dataclass
class Block:
    kind: str
    text: str
    role: str
    heading_wp_level: int | None = None  # Word Heading N (1-6), not the line-role index
    is_title: bool = False
    ordered: bool | None = None
    list_id: str = ""
    list_level: int = 0
    cells: list[Cell] = field(default_factory=list)
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass
class StyleConfig:
    template: str
    page_size: str
    columns: int
    margin_top_in: float
    margin_side_in: float
    margin_bottom_in: float
    body_font: str
    heading_font: str
    mono_font: str
    body_size_pt: float
    line_height: float
    heading_ratio: float
    same_size_bold_headings: bool
    small_caps_headings: bool
    numbered_headings: bool
    heading_align: str
    body_align: str
    hanging_indent: bool
    hyphenation: bool
    footnote_placement: str
    header_text: str
    footer_style: str
    toc: bool
    seed: int
    renderer: str = "chromium"
    extras: dict[str, Any] = field(default_factory=dict)  # profile v2 knobs (see variety.py)

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class Document:
    doc_id: str
    title: str
    abstract: str
    blocks: list[Block]
    style: StyleConfig
    footnotes: list[str]
    running_header: str
    page_footer_prefix: str


def pick_template(rng) -> str:
    names = list(TEMPLATE_WEIGHTS)
    weights = [TEMPLATE_WEIGHTS[n] for n in names]
    return rng.choices(names, weights=weights, k=1)[0]


def sample_style(rng, template: str, seed: int) -> StyleConfig:
    serif = template in {"journal", "thesis", "legal", "report"} or rng.random() < 0.45
    body_font = rng.choice(SERIF_STACKS if serif else SANS_STACKS)
    heading_font = rng.choice(SANS_STACKS if rng.random() < 0.35 else [body_font])
    columns = 1
    page_size = "letter"
    if template == "journal":
        columns = 2
    elif template == "slides":
        page_size = "landscape-letter"
        columns = 1
    elif template == "legal":
        columns = 1
    else:
        columns = rng.choice([1, 1, 1, 2, 3] if template not in {"resume", "memo"} else [1])
        if rng.random() < 0.2:
            page_size = "A4"
    ratio = round(rng.uniform(1.05, 2.0), 2)
    same_size = rng.random() < 0.12
    small_caps = rng.random() < 0.18
    numbered = template in {"journal", "thesis", "report", "legal", "deep"} or rng.random() < 0.4
    if template in {"resume", "memo", "slides"}:
        numbered = False
    align_h = rng.choice(["left", "left", "left", "center", "right"])
    if template in {"journal", "legal"}:
        align_h = "left"
    if template == "slides":
        align_h = rng.choice(["center", "left"])
    footnote_pl = "document-end" if rng.random() < 0.4 else "section-end"
    if template in {"slides", "resume", "memo"}:
        footnote_pl = "document-end"
    return StyleConfig(
        template=template,
        page_size=page_size,
        columns=columns,
        margin_top_in=round(rng.uniform(0.55, 1.15), 2),
        margin_side_in=round(rng.uniform(0.5, 1.05), 2),
        margin_bottom_in=round(rng.uniform(0.6, 1.2), 2),
        body_font=body_font,
        heading_font=heading_font,
        mono_font=rng.choice(MONO_STACKS),
        body_size_pt=round(rng.uniform(9.5, 12.5) if template != "slides" else rng.uniform(16, 22), 1),
        line_height=round(rng.uniform(1.15, 1.7), 2),
        heading_ratio=ratio,
        same_size_bold_headings=same_size,
        small_caps_headings=small_caps,
        numbered_headings=numbered,
        heading_align=align_h,
        body_align=rng.choice(["left", "left", "justify"]),
        hanging_indent=template == "legal" or rng.random() < 0.15,
        hyphenation=rng.random() < 0.5,
        footnote_placement=footnote_pl,
        header_text="",
        footer_style=rng.choice(["Page N", "N", "- N -", "N / total"]),
        toc=template in {"thesis", "report"} or (template not in {"slides", "memo", "resume"} and rng.random() < 0.25),
        seed=seed,
    )


def _wp_to_role(wp_level: int, has_title: bool) -> str:
    """Word Heading N → line role. Title (if present) is h1 and shifts headings +1."""
    n = wp_level + (1 if has_title else 0)
    n = max(1, min(6, n))
    return f"h{n}"


def _heading_text(rng, pool: SentencePool, wp_level: int, numbered: bool, counters: list[int]) -> str:
    while len(counters) < wp_level:
        counters.append(0)
    counters[wp_level - 1] += 1
    del counters[wp_level:]
    label = pool.titleish(rng)
    # Keep headings short and unique.
    words = label.split()
    label = " ".join(words[: rng.randint(2, min(6, len(words) or 2))] or ["Section"])
    if numbered:
        num = ".".join(str(c) for c in counters[:wp_level])
        return f"{num} {label}"
    return label


def _table(rng, pool: SentencePool, caption_n: int) -> tuple[list[Block], str]:
    rows = rng.randint(3, 5)
    cols = rng.randint(3, 5)
    headers = [pool.titleish(rng).split()[0][:12] or f"Col{c}" for c in range(cols)]
    # Unique header labels.
    seen: set[str] = set()
    for i, h in enumerate(headers):
        base = h
        k = 1
        while h.lower() in seen:
            k += 1
            h = f"{base}{k}"
        headers[i] = h
        seen.add(h.lower())
    cells: list[Cell] = []
    for c, h in enumerate(headers):
        cells.append(Cell(text=h, is_header=True, row=0, col=c))
    for r in range(1, rows):
        for c in range(cols):
            if c == 0:
                txt = pool.titleish(rng).split()[0][:14] + str(r)
            else:
                txt = f"{rng.randint(1, 99)}.{rng.randint(0, 9)}"
            cells.append(Cell(text=txt, is_header=False, row=r, col=c))
    # Occasional col span on header
    if cols >= 4 and rng.random() < 0.5:
        cells[0].colspan = 2
        cells[0].text = cells[0].text + " group"
        cells = [cl for cl in cells if not (cl.row == 0 and cl.col == 1)]
        for cl in cells:
            if cl.row == 0 and cl.col > 1:
                cl.col -= 1
    caption = f"Table {caption_n}. {pool.take(rng, 1)[0][:90].rstrip('.')}."
    table_text = " ".join(cl.text for cl in cells)
    blocks = [
        Block(kind="table", text=table_text, role="table_cell", cells=cells),
        Block(kind="paragraph", text=caption, role="caption"),
    ]
    return blocks, caption


def _figure(rng, pool: SentencePool, n: int) -> list[Block]:
    cap = f"Figure {n}. {pool.take(rng, 1)[0][:90].rstrip('.')}."
    hue = rng.randint(0, 360)
    return [
        Block(kind="figure", text="", role="artifact", extra={"hue": hue}),
        Block(kind="paragraph", text=cap, role="caption"),
    ]


def _code(rng) -> Block:
    src = rng.choice(CODE_SNIPPETS)
    # Tiny uniqueness so two code blocks in one doc don't collide badly.
    tag = f"# seed {rng.randint(10, 99)}\n"
    text = tag + src
    return Block(kind="code", text=text, role="other")


def _formula(rng) -> Block:
    text = rng.choice(FORMULAS)
    # Unique-ish by appending a dummy marker only if needed — keep exact render text.
    return Block(kind="formula", text=text, role="formula")


def _list_items(rng, pool: SentencePool, list_id: str, n: int, ordered: bool, nested: bool) -> list[Block]:
    items: list[Block] = []
    for i in range(n):
        t = pool.take(rng, 1)[0]
        # Trim so list items stay on one line often.
        if len(t) > 140:
            t = t[: t.rfind(" ", 0, 140)] + "."
        items.append(
            Block(
                kind="list",
                text=t,
                role="list_item",
                ordered=ordered,
                list_id=list_id,
                list_level=0,
            )
        )
        if nested and i == 0:
            sub = pool.take(rng, 1)[0]
            if len(sub) > 120:
                sub = sub[: sub.rfind(" ", 0, 120)] + "."
            items.append(
                Block(
                    kind="list",
                    text=sub,
                    role="list_item",
                    ordered=False,
                    list_id=list_id + "-n",
                    list_level=1,
                )
            )
    return items


def build_document(
    seed: int,
    pool: SentencePool,
    template: str | None = None,
    renderer: str = "chromium",
    profile: str = "v1",
) -> Document:
    import random

    from . import variety

    v2 = profile == "v2"

    rng = random.Random(seed)
    template = template or pick_template(rng)
    style = sample_style(rng, template, seed)
    style.renderer = renderer
    if v2:
        variety.apply_style_v2(rng, style)

    def new_table(n: int) -> list[Block]:
        return variety.make_table(rng, pool, n) if v2 else _table(rng, pool, n)[0]

    def new_code() -> Block:
        return variety.make_code(rng) if v2 else _code(rng)

    title = pool.titleish(rng)
    # Make titles unique per seed.
    title = f"{title} {seed % 997}"
    header = title if len(title) < 48 else " ".join(title.split()[:6])
    style.header_text = header.replace('"', "").replace("\\", "")
    abstract = pool.paragraph(rng, rng.randint(2, 3))
    running = style.header_text

    blocks: list[Block] = []
    footnotes: list[str] = []
    counters: list[int] = []
    fig_n = 0
    tab_n = 0
    list_n = 0
    fn_n = 0

    def add_title() -> None:
        blocks.append(Block(kind="paragraph", text=title, role="h1", is_title=True))

    def add_heading(wp: int) -> str:
        text = _heading_text(rng, pool, wp, style.numbered_headings, counters)
        role = _wp_to_role(wp, True)
        blocks.append(Block(kind="heading", text=text, role=role, heading_wp_level=wp))
        return text

    def add_paras(n: int, extra_short: bool = False) -> None:
        nonlocal fn_n
        for _ in range(n):
            ns = 1 if extra_short else rng.randint(1, 2)
            text = pool.paragraph(rng, ns)
            blk = Block(kind="paragraph", text=text, role="body")
            if v2 and rng.random() < (0.45 if template in {"manual", "code"} else 0.12):
                blk.text, toks = variety.add_inline_code(rng, text)
                if toks:
                    blk.extra["code_tokens"] = toks
            blocks.append(blk)
            if rng.random() < 0.22 and template not in {"slides", "resume"}:
                fn_n += 1
                fn = f"{fn_n} {pool.take(rng, 1)[0]}"
                if len(fn) > 180:
                    fn = fn[: fn.rfind(" ", 0, 180)] + "."
                footnotes.append(fn)
                blocks.append(Block(kind="footnote", text=fn, role="footnote"))

    def add_quote() -> None:
        text = pool.take(rng, 1)[0]
        blocks.append(Block(kind="quote", text=text, role="body"))

    add_title()

    if template != "slides":
        blocks.append(Block(kind="paragraph", text=f"Abstract. {abstract}", role="body"))

    max_wp = 2
    n_sections = 3
    paras_per = 2
    want_list = True
    want_table = True
    want_fig = True
    want_code = template in {"code", "report", "thesis"}
    want_formula = template in {"formulas", "journal", "thesis"}
    n_fig = 1
    n_formula = 1
    n_code = 1
    n_table = 1

    if template == "journal":
        max_wp, n_sections, paras_per = 3, 4, 2
        n_fig, n_formula, n_table = 2, 2, 1
        want_code = rng.random() < 0.4
    elif template == "thesis":
        max_wp, n_sections, paras_per = 4, 5, 2
        n_fig, n_table, n_formula, n_code = 2, 1, 1, 1
    elif template == "report":
        max_wp, n_sections, paras_per = 3, 4, 2
        n_table, n_fig = 2, 1
    elif template == "slides":
        max_wp, n_sections, paras_per = 1, rng.randint(5, 8), 1
        want_table = rng.random() < 0.4
        want_fig = rng.random() < 0.5
        want_formula = rng.random() < 0.4
        want_code = rng.random() < 0.3
        n_fig = n_table = n_formula = n_code = 1
    elif template == "memo":
        max_wp, n_sections, paras_per = 1, 2, 2
        want_table = False
        want_fig = False
        want_formula = False
        want_code = False
        blocks.insert(
            1,
            Block(
                kind="paragraph",
                text=f"To: Review Committee  From: Editorial Office  Date: 17 December 2026  Subject: {title}",
                role="body",
            ),
        )
    elif template == "legal":
        max_wp, n_sections, paras_per = 2, 5, 2
        want_fig = False
        want_formula = False
        want_code = False
        n_table = 1
    elif template == "resume":
        max_wp, n_sections, paras_per = 1, 4, 1
        want_table = False
        want_fig = False
        want_formula = False
        want_code = False
        want_list = True
    elif template == "deep":
        max_wp, n_sections, paras_per = 5, 3, 1
        want_fig = rng.random() < 0.5
        n_fig = 1
    elif template == "figures":
        max_wp, n_sections, paras_per = 2, 3, 1
        n_fig, n_table = 4, 2
        want_formula = False
        want_code = False
    elif template == "formulas":
        max_wp, n_sections, paras_per = 2, 3, 1
        n_formula = 5
        want_fig = False
        want_code = False
        n_table = 1
    elif template == "code":
        max_wp, n_sections, paras_per = 2, 3, 1
        n_code = 4
        want_formula = rng.random() < 0.4
        n_fig = 1

    if template == "datasheet":
        max_wp, n_sections, paras_per = 2, 3, 1
        n_table, n_fig = 4, 1
        want_formula = want_code = False
    elif template == "manual":
        max_wp, n_sections, paras_per = 2, 4, 1
        n_code, n_table, n_fig = 4, 1, 1
        want_code = True
        want_formula = False
    elif template == "newsletter":
        max_wp, n_sections, paras_per = 2, 5, 1
        n_fig, n_table = 2, 1
        want_formula = want_code = False
    elif template == "form":
        max_wp, n_sections, paras_per = 1, 3, 1
        n_table, n_fig = 3, 0
        want_fig = want_formula = want_code = False

    headings_for_toc: list[str] = []
    fig_budget, tab_budget, form_budget, code_budget = n_fig, n_table, n_formula, n_code

    # Nested heading walk: produce wp levels 1..max_wp at least once for deep.
    if template == "deep":
        for wp in range(1, 6):
            headings_for_toc.append(add_heading(wp))
            add_paras(1, extra_short=True)
            if wp == 2 and want_list:
                list_n += 1
                blocks.extend(_list_items(rng, pool, f"L{list_n}", 3, True, True))
            if wp == 3 and fig_budget:
                fig_n += 1
                fig_budget -= 1
                blocks.extend(_figure(rng, pool, fig_n))
            if wp == 4:
                blocks.append(_formula(rng))
                form_budget = max(0, form_budget - 1)
            if wp == 5:
                blocks.append(new_code())
                code_budget = max(0, code_budget - 1)
    else:
        for s in range(n_sections):
            headings_for_toc.append(add_heading(1))
            add_paras(paras_per, extra_short=template == "slides")
            if template == "slides":
                blocks.append(Block(kind="pagebreak", text="", role="artifact"))
            if want_list and (s == 0 or rng.random() < 0.5):
                list_n += 1
                ordered = rng.random() < 0.5
                blocks.extend(_list_items(rng, pool, f"L{list_n}", rng.randint(3, 5), ordered, nested=rng.random() < 0.5))
            if s == 0 and template in {"thesis", "journal"}:
                add_quote()
            if max_wp >= 2 and s < n_sections - (0 if template != "slides" else 1):
                n_sub = 2 if template in {"thesis", "journal", "report"} else 1
                for _ in range(n_sub):
                    headings_for_toc.append(add_heading(2))
                    add_paras(1, extra_short=True)
                    if max_wp >= 3 and rng.random() < 0.7:
                        headings_for_toc.append(add_heading(3))
                        add_paras(1, extra_short=True)
                        if max_wp >= 4 and rng.random() < 0.6:
                            headings_for_toc.append(add_heading(4))
                            add_paras(1, extra_short=True)
                    if fig_budget > 0 and want_fig:
                        fig_n += 1
                        fig_budget -= 1
                        blocks.extend(_figure(rng, pool, fig_n))
                    if tab_budget > 0 and want_table:
                        tab_n += 1
                        tab_budget -= 1
                        blocks.extend(new_table(tab_n))
                    if form_budget > 0 and want_formula:
                        form_budget -= 1
                        blocks.append(_formula(rng))
                    if code_budget > 0 and want_code:
                        code_budget -= 1
                        blocks.append(new_code())

    while fig_budget > 0 and want_fig:
        fig_n += 1
        fig_budget -= 1
        blocks.extend(_figure(rng, pool, fig_n))
    while tab_budget > 0 and want_table:
        tab_n += 1
        tab_budget -= 1
        blocks.extend(new_table(tab_n))
    while form_budget > 0 and want_formula:
        form_budget -= 1
        blocks.append(_formula(rng))
    while code_budget > 0 and want_code:
        code_budget -= 1
        blocks.append(new_code())

    if style.toc and headings_for_toc:
        toc_blocks = [
            Block(kind="heading", text="Contents", role=_wp_to_role(1, True), heading_wp_level=1),
        ]
        for h in headings_for_toc[:12]:
            # Dot leaders → matcher labels these lines as body (TOC rule).
            toc_blocks.append(
                Block(kind="paragraph", text=f"{h} ................ {rng.randint(1, 9)}", role="body")
            )
        # Insert after abstract (block 1 is title, 2 is abstract when present).
        insert_at = 2 if blocks[1].text.startswith("Abstract.") else 1
        for i, b in enumerate(toc_blocks):
            blocks.insert(insert_at + i, b)

    # Dedup compact texts for non-artifact blocks by appending a silent unique tail if needed.
    seen_c: set[str] = set()
    for b in blocks:
        if b.role in {"artifact"} or not b.text:
            continue
        c = compact_text(b.text)
        if c in seen_c and b.kind == "paragraph":
            extra = pool.take(rng, 1)[0][:40]
            b.text = f"{b.text} {extra}"
            c = compact_text(b.text)
        seen_c.add(c)

    return Document(
        doc_id=f"{'synth2' if v2 else 'synth'}-{seed:06d}-{template}",
        title=title,
        abstract=abstract,
        blocks=blocks,
        style=style,
        footnotes=footnotes,
        running_header=running,
        page_footer_prefix="Page",
    )


def role_counts(doc: Document) -> dict[str, int]:
    counts: dict[str, int] = {}
    for b in doc.blocks:
        if b.kind in {"figure", "pagebreak"}:
            continue
        if b.kind == "table":
            counts["table_cell"] = counts.get("table_cell", 0) + max(1, len(b.cells))
            continue
        counts[b.role] = counts.get(b.role, 0) + 1
    return counts
