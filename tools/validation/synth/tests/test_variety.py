from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from odv_synth.corpus import SentencePool, load_sentences
from odv_synth.html_render import document_to_html
from odv_synth.model import build_document
from odv_synth.variety import CODE_VARIANTS, TABLE_KINDS, TEMPLATES_V2
from odv_synth.textnorm import compact_text

TRUETYPE = ("Liberation", "DejaVu", "Noto", "Georgia", "Arial", "Courier New", "Times New Roman")


def _docs(profile: str, templates=TEMPLATES_V2, seeds=range(1, 9)):
    pool = SentencePool(load_sentences())
    return [build_document(1000 + 31 * s + i, pool, template=t, profile=profile) for i, t in enumerate(templates) for s in seeds]


class VarietyTests(unittest.TestCase):
    def test_v1_unchanged(self) -> None:
        pool = SentencePool(load_sentences())
        d = build_document(3, pool, template="figures")
        self.assertTrue(d.doc_id.startswith("synth-"))
        self.assertEqual(d.style.extras, {})
        self.assertNotIn("t-grid", document_to_html(d))

    def test_v2_deterministic_and_prefixed(self) -> None:
        pool = SentencePool(load_sentences())
        a = build_document(200001, pool, template="datasheet", profile="v2")
        b = build_document(200001, SentencePool(load_sentences()), template="datasheet", profile="v2")
        self.assertTrue(a.doc_id.startswith("synth2-"))
        self.assertEqual([x.text for x in a.blocks], [x.text for x in b.blocks])
        self.assertEqual(a.style.as_dict(), b.style.as_dict())

    def test_v2_only_truetype_fonts(self) -> None:
        # Type 3 fonts (Nimbus, C059, ...) make the PDF reader drop word spaces and hide mono fonts.
        for d in _docs("v2", seeds=range(1, 4)):
            for f in (d.style.body_font, d.style.heading_font, d.style.mono_font):
                first = f.split(",")[0].strip().strip('"')
                self.assertTrue(first.startswith(TRUETYPE), f)

    def test_v2_covers_table_kinds_with_unique_cells(self) -> None:
        kinds: set[str] = set()
        for d in _docs("v2", templates=("datasheet", "form", "report")):
            for b in d.blocks:
                if b.kind != "table":
                    continue
                kinds.add(b.extra["table_kind"])
                texts = [c.text.lower() for c in b.cells]
                self.assertEqual(len(texts), len(set(texts)))
                self.assertTrue(all(compact_text(t) for t in texts))
        self.assertEqual(kinds, set(TABLE_KINDS))

    def test_v2_table_html_has_style_class(self) -> None:
        pool = SentencePool(load_sentences())
        html = document_to_html(build_document(200002, pool, template="datasheet", profile="v2"))
        self.assertRegex(html, r'<table class="t-\w+ num-\w+"')

    def test_v2_code_varied(self) -> None:
        variants: set[str] = set()
        numbered: set[bool] = set()
        langs: set[str] = set()
        for d in _docs("v2", templates=("code", "manual"), seeds=range(1, 13)):
            for b in d.blocks:
                if b.kind == "code":
                    variants.add(b.extra["variant"])
                    numbered.add(b.extra["numbered"])
                    langs.add(b.extra["lang"])
                    self.assertNotIn("# seed", b.text)
                    self.assertGreaterEqual(len(b.text.splitlines()), 2)
        self.assertEqual(variants, set(CODE_VARIANTS))
        self.assertEqual(numbered, {True, False})
        self.assertGreaterEqual(len(langs), 5)

    def test_v2_inline_code_is_wrapped(self) -> None:
        import html as htmllib

        for d in _docs("v2", templates=("manual",), seeds=range(1, 6)):
            page = document_to_html(d)
            for b in d.blocks:
                for tok in b.extra.get("code_tokens", []):
                    self.assertIn(f"<code>{htmllib.escape(tok, quote=True)}</code>", page)
                    return
        self.fail("no inline code generated")

    def test_v2_heading_scale_is_realistic(self) -> None:
        pool = SentencePool(load_sentences())
        for seed in range(200010, 200030):
            d = build_document(seed, pool, template="report", profile="v2")
            html = document_to_html(d)
            sizes = [float(x) for x in re.findall(r"h2 \{ font-size: ([\d.]+)pt; \}", html)]
            if sizes:
                self.assertLess(sizes[-1], d.style.body_size_pt * 2.0)


if __name__ == "__main__":
    unittest.main()
