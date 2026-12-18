"""PDF producers: Chromium (required), LibreOffice and LaTeX when installed."""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from .html_render import document_to_html
from .model import Document


def which(name: str) -> str | None:
    return shutil.which(name)


def find_chromium() -> str | None:
    env = os.environ.get("ODV_CHROME") or os.environ.get("CHROME_PATH")
    if env and Path(env).is_file():
        return env
    home = Path.home()
    candidates = [
        home / ".cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
        home / ".cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell",
    ]
    # Any playwright chromium
    pw = home / ".cache/ms-playwright"
    if pw.is_dir():
        candidates.extend(sorted(pw.glob("chromium-*/chrome-linux*/chrome")))
        candidates.extend(sorted(pw.glob("chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell")))
    for c in candidates:
        if c.is_file():
            return str(c)
    for name in ("google-chrome-stable", "google-chrome", "chromium", "chromium-browser"):
        p = which(name)
        if p:
            return p
    return None


def available_renderers() -> list[str]:
    out: list[str] = []
    if find_chromium():
        out.append("chromium")
    if which("soffice") or which("libreoffice"):
        out.append("libreoffice")
    if which("pdflatex") or which("xelatex"):
        out.append("latex")
    return out


def render_chromium(html: str, pdf_path: Path, timeout: int = 60) -> None:
    chrome = find_chromium()
    if not chrome:
        raise RuntimeError("Chromium not found (set ODV_CHROME)")
    pdf_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="odv-synth-html-") as tmp:
        html_path = Path(tmp) / "doc.html"
        html_path.write_text(html, encoding="utf-8")
        out_tmp = Path(tmp) / "doc.pdf"
        url = html_path.resolve().as_uri()
        cmd = [
            chrome,
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            "--no-pdf-header-footer",
            "--no-first-run",
            "--no-default-browser-check",
            f"--print-to-pdf={out_tmp}",
            url,
        ]
        proc = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
        if proc.returncode != 0 or not out_tmp.is_file() or out_tmp.stat().st_size < 200:
            # older headless flag
            cmd[1] = "--headless"
            proc = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
        if not out_tmp.is_file() or out_tmp.stat().st_size < 200:
            err = (proc.stderr or proc.stdout or b"").decode("utf-8", "replace")[-500:]
            raise RuntimeError(f"chromium print-to-pdf failed rc={proc.returncode}: {err}")
        pdf_path.write_bytes(out_tmp.read_bytes())


def render_libreoffice(html: str, pdf_path: Path, timeout: int = 120) -> None:
    soffice = which("soffice") or which("libreoffice")
    if not soffice:
        raise RuntimeError("soffice not installed")
    pdf_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="odv-synth-lo-") as tmp:
        html_path = Path(tmp) / "doc.html"
        html_path.write_text(html, encoding="utf-8")
        proc = subprocess.run(
            [soffice, "--headless", "--norestore", "--convert-to", "pdf", "--outdir", tmp, str(html_path)],
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        produced = Path(tmp) / "doc.pdf"
        if proc.returncode != 0 or not produced.is_file():
            err = (proc.stderr or proc.stdout or b"").decode("utf-8", "replace")[-500:]
            raise RuntimeError(f"libreoffice convert failed: {err}")
        pdf_path.write_bytes(produced.read_bytes())


def _latex_escape(text: str) -> str:
    repl = {
        "\\": r"\textbackslash{}",
        "&": r"\&",
        "%": r"\%",
        "$": r"\$",
        "#": r"\#",
        "_": r"\_",
        "{": r"\{",
        "}": r"\}",
        "~": r"\textasciitilde{}",
        "^": r"\textasciicircum{}",
    }
    return "".join(repl.get(ch, ch) for ch in text)


def document_to_latex(doc: Document) -> str:
    """Simple article.tex approximating the HTML structure (when pdflatex exists)."""
    parts = [
        r"\documentclass[11pt]{article}",
        r"\usepackage[margin=1in]{geometry}",
        r"\usepackage{graphicx}",
        r"\usepackage{booktabs}",
        r"\usepackage{enumitem}",
        r"\usepackage{fancyhdr}",
        r"\usepackage{xcolor}",
        r"\usepackage{listings}",
        r"\pagestyle{fancy}",
        rf"\lhead{{{_latex_escape(doc.running_header)}}}",
        r"\cfoot{\thepage}",
        r"\begin{document}",
        rf"\begin{{center}}\Large\textbf{{{_latex_escape(doc.title)}}}\end{{center}}",
        "",
    ]
    i = 0
    blocks = doc.blocks
    while i < len(blocks):
        b = blocks[i]
        if b.kind == "list":
            group = [b]
            i += 1
            while i < len(blocks) and blocks[i].kind == "list":
                group.append(blocks[i])
                i += 1
            env = "enumerate" if group[0].ordered else "itemize"
            parts.append(rf"\begin{{{env}}}")
            for it in group:
                if it.list_level:
                    parts.append(rf"  \begin{{itemize}}\item {_latex_escape(it.text)}\end{{itemize}}")
                else:
                    parts.append(rf"\item {_latex_escape(it.text)}")
            parts.append(rf"\end{{{env}}}")
            continue
        if b.is_title:
            i += 1
            continue
        if b.kind == "heading":
            wp = b.heading_wp_level or 1
            cmd = {1: "section", 2: "subsection", 3: "subsubsection", 4: "paragraph", 5: "subparagraph"}.get(
                wp, "paragraph"
            )
            parts.append(rf"\{cmd}*{{{_latex_escape(b.text)}}}")
        elif b.kind == "paragraph":
            parts.append(_latex_escape(b.text))
            parts.append("")
        elif b.kind == "quote":
            parts.append(r"\begin{quote}")
            parts.append(_latex_escape(b.text))
            parts.append(r"\end{quote}")
        elif b.kind == "formula":
            parts.append(r"\[")
            parts.append(_latex_escape(b.text))
            parts.append(r"\]")
        elif b.kind == "code":
            parts.append(r"\begin{verbatim}")
            parts.append(b.text.rstrip())
            parts.append(r"\end{verbatim}")
        elif b.kind == "table" and b.cells:
            cols = max(c.col for c in b.cells) + 1
            parts.append(r"\begin{center}\begin{tabular}{" + "l" * cols + "}")
            parts.append(r"\toprule")
            rows: dict[int, list] = {}
            for c in b.cells:
                rows.setdefault(c.row, []).append(c)
            for r in sorted(rows):
                cells = sorted(rows[r], key=lambda x: x.col)
                parts.append(" & ".join(_latex_escape(c.text) for c in cells) + r" \\")
                if r == 0:
                    parts.append(r"\midrule")
            parts.append(r"\bottomrule\end{tabular}\end{center}")
        elif b.kind == "footnote":
            parts.append(r"\par{\footnotesize " + _latex_escape(b.text) + "}")
        elif b.kind == "pagebreak":
            parts.append(r"\newpage")
        i += 1
    parts.append(r"\end{document}")
    return "\n".join(parts)


def render_latex(doc: Document, pdf_path: Path, timeout: int = 120) -> None:
    engine = which("pdflatex") or which("xelatex")
    if not engine:
        raise RuntimeError("pdflatex/xelatex not installed")
    tex = document_to_latex(doc)
    pdf_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="odv-synth-tex-") as tmp:
        tex_path = Path(tmp) / "doc.tex"
        tex_path.write_text(tex, encoding="utf-8")
        proc = subprocess.run(
            [engine, "-interaction=nonstopmode", "-halt-on-error", "doc.tex"],
            cwd=tmp,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        produced = Path(tmp) / "doc.pdf"
        if proc.returncode != 0 or not produced.is_file():
            err = (proc.stderr or proc.stdout or b"").decode("utf-8", "replace")[-800:]
            raise RuntimeError(f"latex failed: {err}")
        pdf_path.write_bytes(produced.read_bytes())


def normalize_pdf(pdf_path: Path, timeout: int = 120) -> None:
    """Re-write a Chromium PDF with poppler's cairo backend (`pdftocairo -pdf`), in place.

    Chromium (Skia) emits one text run per glyph with positioned gaps and no space glyphs. The ODV PDF reader then
    joins glyphs of a line without word spaces (75-86% of long lines spaceless vs 4% in real PDFs; list markers
    glued to the text so the GT labeler cannot strip them), which is a large train/test shift for any text feature.
    Cairo re-emits the same pages with word-level text, ordinary space handling and TrueType fonts; layout is
    unchanged.
    """
    exe = which("pdftocairo")
    if not exe:
        raise RuntimeError("pdftocairo (poppler-utils) not installed")
    with tempfile.TemporaryDirectory(prefix="odv-synth-cairo-") as tmp:
        out = Path(tmp) / "out.pdf"
        proc = subprocess.run([exe, "-pdf", str(pdf_path), str(out)], capture_output=True, timeout=timeout, check=False)
        if proc.returncode != 0 or not out.is_file() or out.stat().st_size < 200:
            raise RuntimeError(f"pdftocairo failed rc={proc.returncode}: {proc.stderr[-300:]!r}")
        pdf_path.write_bytes(out.read_bytes())


def render_document(doc: Document, pdf_path: Path, renderer: str) -> str:
    """Return the HTML (for debugging under the work dir) and write pdf_path."""
    html = document_to_html(doc)
    if renderer == "chromium":
        render_chromium(html, pdf_path)
    elif renderer == "libreoffice":
        render_libreoffice(html, pdf_path)
    elif renderer == "latex":
        render_latex(doc, pdf_path)
    else:
        raise RuntimeError(f"unknown renderer {renderer}")
    if doc.style.extras.get("profile") == "v2" and renderer == "chromium":
        normalize_pdf(pdf_path)
    return html
