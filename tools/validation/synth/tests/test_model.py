from __future__ import annotations

import random
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from odv_synth.corpus import SentencePool, load_sentences
from odv_synth.model import TEMPLATES, build_document, role_counts
from odv_synth.textnorm import compact_text


class ModelTests(unittest.TestCase):
    def test_seed_is_deterministic(self) -> None:
        pool = SentencePool(load_sentences())
        a = build_document(42, pool, template="journal")
        b = build_document(42, SentencePool(load_sentences()), template="journal")
        self.assertEqual(a.title, b.title)
        self.assertEqual([x.text for x in a.blocks], [x.text for x in b.blocks])
        self.assertEqual(a.style.as_dict(), b.style.as_dict())

    def test_title_is_h1_heading1_is_h2(self) -> None:
        pool = SentencePool(load_sentences())
        doc = build_document(7, pool, template="deep")
        title = next(b for b in doc.blocks if b.is_title)
        self.assertEqual(title.role, "h1")
        h1 = next(b for b in doc.blocks if b.kind == "heading" and b.heading_wp_level == 1)
        self.assertEqual(h1.role, "h2")
        roles = {b.role for b in doc.blocks if b.kind == "heading"}
        self.assertIn("h6", roles)

    def test_no_lorem_ipsum(self) -> None:
        pool = SentencePool(load_sentences())
        blob = " ".join(pool.sentences).lower()
        self.assertNotIn("lorem ipsum", blob)
        doc = build_document(3, pool, template="report")
        text = " ".join(b.text for b in doc.blocks).lower()
        self.assertNotIn("lorem ipsum", text)

    def test_templates_emit_expected_rare_roles(self) -> None:
        pool = SentencePool(load_sentences())
        rng = random.Random(1)
        seen: dict[str, set[str]] = {}
        for t in TEMPLATES:
            doc = build_document(100 + rng.randint(0, 50), pool, template=t)
            counts = role_counts(doc)
            seen[t] = set(counts)
            self.assertIn("h1", counts)
            self.assertIn("body", counts)
        self.assertIn("h6", seen["deep"])
        self.assertIn("caption", seen["figures"])
        self.assertIn("formula", seen["formulas"])
        self.assertIn("other", seen["code"])

    def test_compact_text_strips_punct(self) -> None:
        self.assertEqual(compact_text("Hello, World!"), "helloworld")
        self.assertEqual(compact_text("F1 = 2 P R / (P + R)"), "f12prpr")


if __name__ == "__main__":
    unittest.main()
