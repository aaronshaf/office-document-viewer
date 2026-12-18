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


if __name__ == "__main__":
    unittest.main()
