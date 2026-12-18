#!/usr/bin/env python3
"""Offline unit tests for the PMC (JATS) batch: licence classification, JATS -> blocks, journal / year parsing."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from latex_corpus.pmc import classify_pmc_license, journal_year, parse_jats, xml_lang_publisher  # noqa: E402

JATS = """<?xml version="1.0"?>
<article xmlns:xlink="http://www.w3.org/1999/xlink" xml:lang="es"><front>
<journal-meta><publisher><publisher-name>Acme <italic>Press</italic></publisher-name></publisher></journal-meta>
<article-meta><title-group><article-title>A study of <italic>widgets</italic></article-title></title-group>
<contrib-group><contrib><name><surname>Roe</surname><given-names>Jane</given-names></name></contrib></contrib-group>
<abstract><sec><title>Background</title><p>Widgets matter a lot here.</p></sec></abstract></article-meta></front>
<body>
<sec id="s1"><label>1</label><title>Introduction</title><p>We study widgets <xref ref-type="bibr" rid="r1">[1]</xref> in depth.</p>
<sec id="s1a"><title>Scope</title><p>The scope is narrow and specific.</p>
<list list-type="bullet"><list-item><p>first item of the list</p></list-item><list-item><p>second item of the list</p></list-item></list></sec></sec>
<sec id="s2"><title>Methods</title><p>We measured things.</p>
<fig id="f1"><label>Figure 1</label><caption><p>A diagram of the apparatus.</p></caption></fig>
<table-wrap id="t1"><label>Table 1</label><caption><p>Measured values.</p></caption>
<table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>alpha</td><td>1.5</td></tr></tbody></table>
<table-wrap-foot><fn><p>Values are means.</p></fn></table-wrap-foot></table-wrap></sec>
</body>
<back><ack><title>Acknowledgments</title><p>Thanks to everyone who helped us.</p></ack>
<ref-list><title>References</title><ref id="r1"><mixed-citation>Doe J. Widgets and their uses. J Widg. 2020;1:1-9.</mixed-citation></ref></ref-list></back></article>
"""


class PmcTests(unittest.TestCase):
    def test_license_classifier(self) -> None:
        c = classify_pmc_license
        self.assertEqual(c(["https://creativecommons.org/licenses/by/4.0/"]), ("CC-BY-4.0", "allowed"))
        self.assertEqual(c(["http://creativecommons.org/licenses/by/3.0/"])[0], "CC-BY-3.0")  # unlike the arXiv classifier
        self.assertEqual(c(["https://creativecommons.org/licenses/by-sa/4.0/legalcode"])[0], "CC-BY-SA-4.0")
        self.assertEqual(c(["https://creativecommons.org/publicdomain/zero/1.0/"])[0], "CC0")
        for bad in ("https://creativecommons.org/licenses/by-nc/4.0/", "https://creativecommons.org/licenses/by-nd/4.0/",
                    "https://creativecommons.org/licenses/by-nc-nd/3.0/", "https://creativecommons.org/licenses/by-nc-sa/4.0/"):
            self.assertIsNone(c([bad])[0], bad)
        self.assertIsNone(c(["https://creativecommons.org/licenses/by/4.0/", "https://creativecommons.org/licenses/by-nc/4.0/"])[0])
        self.assertEqual(c([])[1], "missing_license")

    def test_journal_year_lang(self) -> None:
        self.assertEqual(journal_year("Sci Rep. 2023 Jan 5;13:1-9."), ("Sci Rep", 2023))
        self.assertEqual(journal_year(None), ("?", None))
        lang, pub = xml_lang_publisher(JATS.encode())
        self.assertEqual((lang, pub), ("es", "Acme Press"))

    def test_parse_jats(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.xml"
            p.write_text(JATS, encoding="utf-8")
            parsed, st = parse_jats(p)
        roles = [(b.role, b.text) for b in parsed.blocks]
        self.assertEqual(roles[0], ("h1", "a study of widgets"))
        heads = [(b.role, b.text) for b in parsed.blocks if b.kind == "heading"]
        self.assertEqual(heads, [("h2", "introduction"), ("h3", "scope"), ("h2", "methods"), ("h2", "acknowledgments"), ("h2", "references")])
        self.assertEqual(st["secs"], 5)
        self.assertEqual(st["secsLabeled"], 1)  # only the numbered section carries a <label>
        self.assertTrue(any(r == "caption" and t.startswith("figure 1") for r, t in roles))
        self.assertTrue(any(r == "caption" and t.startswith("table 1") for r, t in roles))
        self.assertEqual(sum(1 for b in parsed.blocks if b.kind == "list" and b.list_id != "bibliography"), 2)
        self.assertEqual(sum(1 for b in parsed.blocks if b.list_id == "bibliography"), 1)
        self.assertEqual(sum(1 for b in parsed.blocks if b.kind == "table"), 1)
        self.assertEqual(parsed.footnotes, ["values are means."])
        body = " ".join(b.text for b in parsed.blocks if b.role == "body")
        self.assertNotIn("[1]", body)  # <xref> dropped, as the PDF side strips citations
        self.assertIn("widgets matter a lot here.", body)


if __name__ == "__main__":
    unittest.main()
