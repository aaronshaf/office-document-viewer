from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from odv_synth.align import MIN_COVERAGE, assign_pages, emit_ground_truth
from odv_synth.corpus import SentencePool, load_sentences
from odv_synth.model import build_document
from odv_synth.textnorm import compact_text


class AlignTests(unittest.TestCase):
    def test_assign_pages_prefix_and_full(self) -> None:
        pool = SentencePool(load_sentences())
        doc = build_document(11, pool, template="memo")
        blob = " ".join(b.text for b in doc.blocks if b.text)
        assigned, cov = assign_pages(doc.blocks, [blob])
        self.assertGreaterEqual(cov, MIN_COVERAGE)
        content = [i for i, b in enumerate(doc.blocks) if b.text and b.kind not in {"figure", "pagebreak"}]
        self.assertTrue(all(assigned[i] == 1 for i in content))

    def test_gt_shape_round_trip_fields(self) -> None:
        pool = SentencePool(load_sentences())
        doc = build_document(5, pool, template="journal")
        blob = " ".join(b.text for b in doc.blocks if b.text)
        assigned, cov = assign_pages(doc.blocks, [blob, ""])
        gt = emit_ground_truth(doc, assigned, cov, 1, "chromium")
        self.assertEqual(gt["schema"], "odv-a11y-gt/v1")
        self.assertIn("bodyBlocks", gt)
        self.assertIn("headings", gt)
        self.assertIn("blocks", gt)
        title = next(b for b in gt["bodyBlocks"] if b.get("isTitle"))
        self.assertEqual(next(x for x in gt["blocks"] if x["text"] == doc.title)["role"], "h1")
        self.assertEqual(title["role"], "h1")
        h1 = gt["headings"][0]
        self.assertEqual(h1["level"], 1)
        h2_block = next(b for b in gt["blocks"] if b["role"] == "h2")
        self.assertEqual(compact_text(h2_block["text"]), compact_text(h1["text"]))
        self.assertEqual(gt["headingConvention"]["title"], "h1")


if __name__ == "__main__":
    unittest.main()
