"""HTML+CSS for Chromium / LibreOffice print."""

from __future__ import annotations

import html
import re
from .model import Block, Document, StyleConfig


def _esc(text: str) -> str:
    return html.escape(text, quote=True)


def _page_css(style: StyleConfig) -> str:
    if style.page_size == "landscape-letter":
        size = "letter landscape"
    elif style.page_size == "A4":
        size = "A4"
    else:
        size = "letter"
    footer = {
        "Page N": '"Page " counter(page)',
        "N": "counter(page)",
        "- N -": '"- " counter(page) " -"',
        "N / total": "counter(page) \" / \" counter(pages)",
    }.get(style.footer_style, '"Page " counter(page)')
    hyph = "auto" if style.hyphenation else "manual"
    h_align = style.heading_align
    body_align = style.body_align
    indent = "2em hanging" if style.hanging_indent else "0"
    cols = max(1, style.columns)
    ratio = style.heading_ratio
    base = style.body_size_pt
    if style.same_size_bold_headings:
        h_sizes = [base] * 6
    else:
        h_sizes = [round(base * (ratio ** (6 - i) / ratio**2), 2) for i in range(1, 7)]
        h_sizes = [max(base, s) for s in h_sizes]
        # h1 largest
        h_sizes = [round(base * (ratio ** (7 - i) / (ratio**1.5)), 2) for i in range(1, 7)]
        h_sizes = [max(base + 0.5, s) for s in h_sizes]
    small_caps = "small-caps" if style.small_caps_headings else "normal"
    h_css = []
    tags = ["h1", "h2", "h3", "h4", "h5", "h6"]
    for i, tag in enumerate(tags):
        h_css.append(
            f"""{tag} {{
  font-family: {style.heading_font};
  font-size: {h_sizes[i]}pt;
  font-weight: 700;
  font-variant: {small_caps};
  text-align: {h_align};
  line-height: 1.2;
  margin: 0.7em 0 0.35em 0;
  page-break-after: avoid;
}}"""
        )
    col_css = (
        f"column-count: {cols}; column-gap: 1.15em; column-rule: 0.4pt solid #bbb;"
        if cols > 1
        else ""
    )
    return f"""
@page {{
  size: {size};
  margin: {style.margin_top_in}in {style.margin_side_in}in {style.margin_bottom_in}in {style.margin_side_in}in;
  @top-center {{
    content: "{style.header_text.replace('\\\\', '').replace('\"', '')}";
    font-family: {style.body_font};
    font-size: 8.5pt;
    color: #333;
  }}
  @bottom-center {{
    content: {footer};
    font-family: {style.body_font};
    font-size: 8.5pt;
    color: #333;
  }}
}}
html, body {{
  font-family: {style.body_font};
  font-size: {base}pt;
  line-height: {style.line_height};
  text-align: {body_align};
  hyphens: {hyph};
  hyphenate-limit-chars: 6 3 3;
  color: #111;
  margin: 0;
}}
.flow {{ {col_css} }}
p {{ margin: 0 0 0.55em 0; text-indent: {indent if style.hanging_indent else '0'}; }}
p.hang {{ text-indent: {indent}; }}
blockquote {{
  margin: 0.6em 1.2em;
  font-style: italic;
  border-left: 2pt solid #888;
  padding-left: 0.8em;
}}
ul, ol {{ margin: 0.3em 0 0.7em 1.4em; padding: 0; }}
li {{ margin: 0.15em 0; text-align: left; }}
table {{
  border-collapse: collapse;
  width: 100%;
  font-size: {max(8.0, base - 1.5)}pt;
  margin: 0.6em 0 0.2em 0;
  page-break-inside: avoid;
}}
th, td {{
  border: 0.6pt solid #444;
  padding: 3px 6px;
  text-align: left;
}}
th {{ font-weight: 700; background: #eee; }}
.caption {{
  font-size: {max(8.0, base - 2)}pt;
  font-style: italic;
  text-align: center;
  margin: 0 0 0.8em 0;
}}
.fig {{
  height: 72px;
  margin: 0.5em 0 0.2em 0;
  page-break-inside: avoid;
}}
.formula {{
  text-align: center;
  margin: 0.8em 0;
  font-size: {base + 1}pt;
  font-family: {style.body_font};
}}
pre, code {{
  font-family: {style.mono_font};
  font-size: {max(8.0, base - 2)}pt;
}}
pre {{
  background: #f4f4f4;
  border: 0.5pt solid #ccc;
  padding: 0.5em 0.7em;
  white-space: pre-wrap;
  page-break-inside: avoid;
}}
.footnote {{
  font-size: {max(7.5, base - 3)}pt;
  margin: 0.15em 0;
}}
.notes {{
  margin-top: 1.2em;
  border-top: 0.6pt solid #666;
  padding-top: 0.4em;
}}
.slide-break {{ page-break-after: always; height: 0; }}
h1.title {{
  font-size: {max(h_sizes[0], base * 1.6)}pt;
  text-align: {h_align};
  margin: 0 0 0.6em 0;
}}
{chr(10).join(h_css)}
{_v2_css(style, footer)}
"""


def _v2_css(style: StyleConfig, footer: str) -> str:
    """Profile v2 additions (empty for v1 documents, so v1 HTML is byte-identical)."""
    ex = style.extras
    if ex.get("profile") != "v2":
        return ""
    from .variety import variety_css

    page = ""
    if not ex.get("showHeader", True):
        page += "@page { @top-center { content: none; } }\n"
    if ex.get("footerAlign", "center") != "center":
        a = ex["footerAlign"]
        page += (
            "@page { @bottom-center { content: none; } "
            f"@bottom-{a} {{ content: {footer}; font-family: {style.body_font}; font-size: 8.5pt; color: #333; }} }}\n"
        )
    return page + variety_css(ex, style.body_size_pt, style.mono_font, style.same_size_bold_headings).replace(
        "p code { background: #f1f1f1; }", "p code { background: #f1f1f1; font-size: inherit; }"
    )


def _table_html(block: Block) -> str:
    if not block.cells:
        return ""
    kind = block.extra.get("table_kind")
    rows: dict[int, list] = {}
    for c in block.cells:
        rows.setdefault(c.row, []).append(c)
    if kind is None:
        parts = ["<table>"]
    else:
        cls = f"t-{kind} num-{block.extra.get('numeric_align', 'left')}"
        parts = [f'<table class="{cls}" style="width:{block.extra.get("width", "auto")}">']
    for r in sorted(rows):
        parts.append("<tr>")
        for c in sorted(rows[r], key=lambda x: x.col):
            tag = "th" if c.is_header else "td"
            span = ""
            if c.colspan > 1:
                span += f' colspan="{c.colspan}"'
            if c.rowspan > 1:
                span += f' rowspan="{c.rowspan}"'
            if kind is not None and c.col > 0 and re.match(r"^[\d$.,%]+$", c.text):
                span += ' class="n"'
            parts.append(f"<{tag}{span}>{_esc(c.text)}</{tag}>")
        parts.append("</tr>")
    parts.append("</table>")
    return "".join(parts)


def _block_html(block: Block, style: StyleConfig) -> str:
    k = block.kind
    if k == "pagebreak":
        return '<div class="slide-break"></div>'
    if k == "figure":
        hue = int(block.extra.get("hue", 200))
        return (
            f'<div class="fig" style="background:linear-gradient(135deg,'
            f"hsl({hue},60%,55%),hsl({(hue + 80) % 360},55%,70%));\"></div>"
        )
    if k == "table":
        return _table_html(block)
    if k == "formula":
        return f'<div class="formula">{_esc(block.text)}</div>'
    if k == "code":
        variant = block.extra.get("variant")
        if variant in {"lines", "lines-shaded"}:
            lines = "".join(f'<p class="cl">{_esc(ln) or "&nbsp;"}</p>' for ln in block.text.rstrip().split("\n"))
            shade = " shaded" if variant == "lines-shaded" else ""
            return f'<div class="codeblock{shade}">{lines}</div>'
        cls = ' class="c-plain"' if variant == "pre-plain" else ""
        return f"<pre{cls}><code>{_esc(block.text.rstrip())}</code></pre>"
    if k == "quote":
        return f"<blockquote>{_esc(block.text)}</blockquote>"
    if k == "footnote":
        return f'<p class="footnote">{_esc(block.text)}</p>'
    if k == "heading":
        level = block.heading_wp_level or 1
        # Title occupies h1 in the line-role scheme; Word Heading 1 is visually h2.
        vis = min(6, level + 1)
        tag = f"h{vis}"
        return f"<{tag}>{_esc(block.text)}</{tag}>"
    if k == "paragraph":
        cls = []
        if block.is_title:
            return f'<h1 class="title">{_esc(block.text)}</h1>'
        if block.role == "caption":
            return f'<p class="caption">{_esc(block.text)}</p>'
        if style.hanging_indent:
            cls.append("hang")
        attr = f' class="{" ".join(cls)}"' if cls else ""
        body = _esc(block.text)
        for tok in block.extra.get("code_tokens", []):
            body = body.replace(_esc(tok), f"<code>{_esc(tok)}</code>", 1)
        return f"<p{attr}>{body}</p>"
    if k == "list":
        return ""  # grouped by caller
    return f"<p>{_esc(block.text)}</p>"


def _flush_list(items: list[Block]) -> str:
    if not items:
        return ""
    # Group consecutive items; nested level 1 as inner ul.
    ordered = bool(items[0].ordered)
    tag = "ol" if ordered else "ul"
    parts = [f"<{tag}>"]
    i = 0
    while i < len(items):
        it = items[i]
        if it.list_level == 0:
            inner: list[Block] = []
            j = i + 1
            while j < len(items) and items[j].list_level > 0:
                inner.append(items[j])
                j += 1
            if inner:
                parts.append(f"<li>{_esc(it.text)}{_flush_list(inner)}</li>")
            else:
                parts.append(f"<li>{_esc(it.text)}</li>")
            i = j
        else:
            parts.append(f"<li>{_esc(it.text)}</li>")
            i += 1
    parts.append(f"</{tag}>")
    return "".join(parts)


def document_to_html(doc: Document) -> str:
    style = doc.style
    body_parts: list[str] = []
    i = 0
    blocks = doc.blocks
    pending_notes: list[Block] = []
    while i < len(blocks):
        b = blocks[i]
        if b.kind == "list":
            group = [b]
            i += 1
            while i < len(blocks) and blocks[i].kind == "list":
                group.append(blocks[i])
                i += 1
            body_parts.append(_flush_list(group))
            continue
        if b.kind == "footnote" and style.footnote_placement == "document-end":
            pending_notes.append(b)
            i += 1
            continue
        body_parts.append(_block_html(b, style))
        i += 1
    if pending_notes:
        body_parts.append('<div class="notes">')
        body_parts.append("<h2>Notes</h2>" if style.template != "slides" else "<h3>Notes</h3>")
        for n in pending_notes:
            body_parts.append(_block_html(n, style))
        body_parts.append("</div>")
    css = _page_css(style)
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>{_esc(doc.title)}</title>
<style>{css}</style>
</head>
<body>
<div class="flow">
{chr(10).join(body_parts)}
</div>
</body>
</html>
"""
