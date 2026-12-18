#!/usr/bin/env python3
"""Offline unit tests for TeX structure extraction and license filtering."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from latex_corpus.config import classify_license_url  # noqa: E402
from latex_corpus.tex_parse import (  # noqa: E402
    latex_to_text,
    normalize_a11y_text,
    parse_tex_source,
)


SAMPLE = r"""
\documentclass[twocolumn]{article}
\newcommand{\foo}{Hello}
\title{A Study of Widgets}
\author{A. Author}
\begin{document}
\maketitle
\begin{abstract}
This paper studies widgets in detail.
\end{abstract}
\section{Introduction}
Widgets are important. See footnote.\footnote{A clarifying note about widgets.}
\subsection{Motivation}
We list reasons:
\begin{itemize}
\item First reason about apples
\item Second reason about oranges
\end{itemize}
\section{Method}
\begin{equation}
E = mc^2
\end{equation}
\begin{figure}
\caption{A schematic of a widget}
\end{figure}
\begin{table}
\caption{Results}
\begin{tabular}{cc}
A & B \\
1 & 2 \\
\end{tabular}
\end{table}
\begin{thebibliography}{9}
\bibitem{x} Author, Title, 2020.
\end{thebibliography}
\end{document}
"""


class LicenseTests(unittest.TestCase):
    def test_allow_cc_by_40(self):
        label, reason = classify_license_url("http://creativecommons.org/licenses/by/4.0/")
        self.assertEqual(label, "CC-BY-4.0")
        self.assertEqual(reason, "allowed")

    def test_allow_cc0(self):
        label, _ = classify_license_url("https://creativecommons.org/publicdomain/zero/1.0/")
        self.assertEqual(label, "CC0")

    def test_allow_cc_by_sa(self):
        label, _ = classify_license_url("http://creativecommons.org/licenses/by-sa/4.0/")
        self.assertEqual(label, "CC-BY-SA-4.0")

    def test_reject_arxiv_default(self):
        label, reason = classify_license_url("http://arxiv.org/licenses/nonexclusive-distrib/1.0/")
        self.assertIsNone(label)
        self.assertIn("rejected", reason)

    def test_reject_cc_by_nc(self):
        label, reason = classify_license_url("https://creativecommons.org/licenses/by-nc/4.0/")
        self.assertIsNone(label)

    def test_reject_cc_by_30(self):
        label, _ = classify_license_url("https://creativecommons.org/licenses/by/3.0/")
        self.assertIsNone(label)


class TexParseTests(unittest.TestCase):
    def test_latex_to_text_strips_commands(self):
        self.assertEqual(latex_to_text(r"\textbf{Hello} \cite{x} world"), "Hello world")

    def test_sample_paper_structure(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "main.tex").write_text(SAMPLE, encoding="utf-8")
            parsed = parse_tex_source(root)
        self.assertEqual(normalize_a11y_text(parsed.title), "a study of widgets")
        roles = [(b.role, b.source_cmd) for b in parsed.blocks]
        self.assertIn(("h1", "title"), roles)
        self.assertTrue(any(b.kind == "heading" and b.heading_level == 1 for b in parsed.blocks))
        self.assertTrue(any(b.role == "h2" and "introduction" in b.text for b in parsed.blocks))
        self.assertTrue(any(b.role == "h3" and "motivation" in b.text for b in parsed.blocks))
        self.assertGreaterEqual(sum(1 for b in parsed.blocks if b.role == "list_item"), 3)
        self.assertTrue(parsed.footnotes)
        self.assertTrue(any(b.role == "caption" for b in parsed.blocks))
        self.assertTrue(any(b.kind == "table" for b in parsed.blocks))
        self.assertTrue(parsed.twocolumn)
        self.assertGreaterEqual(parsed.math_display_count, 1)


BATCH2_SAMPLE = r"""
\documentclass{article}
\title{Listings and Citations}
\author{Ada Lovelace\thanks{Equal contribution.} \and Alan Turing}
\begin{document}
\maketitle
\section{Intro}\label{sec:intro}
Prior work~\cite[Thm.~1]{key2020} showed this. See \cref{sec:intro} and \textcolor{red}{red text}.
\begin{lstlisting}[language=Python]
def add(a, b):
    return a + b
\end{lstlisting}
Closing paragraph about the results of the study.
\end{document}
"""


class Batch2ParseTests(unittest.TestCase):
    def _parse(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "main.tex").write_text(BATCH2_SAMPLE, encoding="utf-8")
            return parse_tex_source(root)

    def test_citation_and_label_keys_do_not_leak(self):
        text = " ".join(b.text for b in self._parse().blocks)
        for leak in ("key2020", "sec:intro", "thm", "[thm"):
            self.assertNotIn(leak, text)
        self.assertIn("red text", text)
        self.assertNotIn("red red", text)

    def test_author_block_and_code_block(self):
        blocks = self._parse().blocks
        author = [b for b in blocks if b.source_cmd == "author"]
        self.assertEqual(len(author), 1)
        self.assertIn("ada lovelace", author[0].text)
        self.assertIn("alan turing", author[0].text)
        code = [b for b in blocks if b.kind == "code"]
        self.assertEqual(len(code), 1)
        self.assertEqual(code[0].role, "code")
        self.assertIn("return a + b", code[0].text)


class FallbackTitleTests(unittest.TestCase):
    def test_arxiv_title_becomes_title_block_and_shifts_headings(self):
        from latex_corpus.tex_parse import apply_fallback_title

        src = "\\documentclass{book}\\begin{document}\\chapter{Background}\nSome long enough paragraph of text here.\n\\end{document}"
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / "main.tex").write_text(src, encoding="utf-8")
            parsed = parse_tex_source(Path(td))
        self.assertTrue(all(not b.is_title for b in parsed.blocks))
        self.assertTrue(apply_fallback_title(parsed, "A Thesis on Many Things"))
        self.assertTrue(parsed.blocks[0].is_title)
        self.assertEqual([b.role for b in parsed.blocks if b.kind == "heading"], ["h2"])
        self.assertFalse(apply_fallback_title(parsed, "Another Title"))  # already has one


class AuditFixTests(unittest.TestCase):
    """ML-N label audit: systematic parser label errors."""

    def _parse_src(self, src):
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / "main.tex").write_text(src, encoding="utf-8")
            return parse_tex_source(Path(td))

    def test_color_switch_names_do_not_leak_into_text(self):
        self.assertEqual(latex_to_text(r"{\color{black} Demand} Models"), "Demand Models")
        self.assertEqual(latex_to_text(r"a \color[rgb]{0.1,0.2,0.3}b \textcolor{red}{c}"), "a b c")
        self.assertEqual(latex_to_text(r"\definecolor{x}{rgb}{1,0,0}visible"), "visible")

    def test_color_in_heading_keeps_heading_text_clean(self):
        p = self._parse_src(
            "\\documentclass{article}\\title{T}\\begin{document}\\section{{\\color{black}Newsvendor} Models}\n"
            "Some long enough paragraph of text here.\\end{document}"
        )
        self.assertEqual([b.text for b in p.blocks if b.kind == "heading"], ["newsvendor models"])

    def test_chapters_sit_above_sections(self):
        src = (
            "\\documentclass{book}\\title{T}\\begin{document}\\chapter{One}\n"
            "Some long enough paragraph of text here.\n\\section{Sec}\n\\subsection{Sub}\n"
            "Another long enough paragraph of text.\\end{document}"
        )
        heads = [(b.source_cmd, b.heading_level, b.role) for b in self._parse_src(src).blocks if b.kind == "heading"]
        self.assertEqual(heads, [("chapter", 1, "h2"), ("section", 2, "h3"), ("subsection", 3, "h4")])

    def test_parts_shift_everything_and_plain_articles_are_untouched(self):
        src = (
            "\\documentclass{book}\\title{T}\\begin{document}\\part{P}\\chapter{One}\n"
            "Some long enough paragraph of text here.\n\\section{Sec}\\end{document}"
        )
        heads = [(b.source_cmd, b.heading_level) for b in self._parse_src(src).blocks if b.kind == "heading"]
        self.assertEqual(heads, [("part", 1), ("chapter", 2), ("section", 3)])
        art = (
            "\\documentclass{article}\\title{T}\\begin{document}\\section{A}\n"
            "Some long enough paragraph of text here.\n\\subsection{B}\\end{document}"
        )
        heads = [(b.source_cmd, b.heading_level, b.role) for b in self._parse_src(art).blocks if b.kind == "heading"]
        self.assertEqual(heads, [("section", 1, "h2"), ("subsection", 2, "h3")])


class AlignFixTests(unittest.TestCase):
    def test_strip_cites_and_refs(self):
        from latex_corpus.align import strip_cites, strip_refs

        self.assertEqual(" ".join(strip_cites("kernels [Gneiting et al., 2007] can [3, 11] help").split()), "kernels can help")
        self.assertNotIn("2007", strip_cites("end (Smith and Jones, 2007; Lee et al., 2020), we"))
        self.assertNotIn("Wilk et al., 2020)", strip_cites("Wilk et al., 2020), we therefore present"))
        self.assertEqual(" ".join(strip_refs("as shown in Figure 3 and Table 2.1 below").split()), "as shown in and below")


if __name__ == "__main__":
    unittest.main()
