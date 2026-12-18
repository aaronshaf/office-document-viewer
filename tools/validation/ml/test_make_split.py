from __future__ import annotations

import unittest

from make_split import assign, group_key, unit
from train import is_synth_source


class MakeSplitTests(unittest.TestCase):
    def test_deterministic_and_append_only(self) -> None:
        ids = [f"doc-{i}" for i in range(400)]
        first = {d: assign("latex", d) for d in ids}
        again = {d: assign("latex", d) for d in reversed(ids + ["new-doc"])}
        self.assertTrue(all(first[d] == again[d] for d in ids))  # adding a doc never moves another
        frac = sum(v == "train" for v in first.values()) / len(ids)
        self.assertTrue(0.5 < frac < 0.7)

    def test_groups_and_fixed_sources(self) -> None:
        self.assertEqual(assign("roundtrip", "hart-thesis"), assign("roundtrip", "hart-thesis-odt"))
        self.assertEqual(group_key("roundtrip", "zenodo-7850012-a"), group_key("roundtrip", "zenodo-7850012-bb"))
        self.assertEqual(assign("synth", "synth-1"), "train")
        self.assertEqual(assign("synth2", "synth2-200001-datasheet"), "train")  # later batches: train only
        self.assertEqual(assign("tagged", "x"), "test")
        self.assertTrue(0.0 <= unit("k") < 1.0)

    def test_synth_sources(self) -> None:
        self.assertTrue(is_synth_source("synth") and is_synth_source("synth2"))
        self.assertFalse(is_synth_source("roundtrip") or is_synth_source("latex") or is_synth_source(None))


class SplitV2Compat(unittest.TestCase):
    def test_splits_v2_manifest_is_reproduced(self) -> None:
        """The committed splitVersion-2 table must still be what the hash rule gives (no old doc moves)."""
        import json
        from pathlib import Path

        old = json.loads((Path(__file__).parent / "splits" / "splits-v2.json").read_text())["docs"]
        for doc, split in old.items():
            source, _, name = doc.partition("/")
            self.assertEqual(assign(source, name), split, doc)

    def test_pmc_source_uses_the_latex_hash_rule(self) -> None:
        self.assertEqual(group_key("pmc", "PMC123.1"), "pmc:PMC123.1")
        self.assertIn(assign("pmc", "PMC9733012.1"), ("train", "val", "test"))
        self.assertEqual(assign("pmc", "PMC9733012.1"), assign("pmc", "PMC9733012.1"))
        frac = sum(assign("pmc", f"PMC{i}.1") == "test" for i in range(2000)) / 2000
        self.assertTrue(0.15 < frac < 0.25)

    def test_splits_v3_v4_v5_are_append_only(self) -> None:
        """v3, v4 and v5 hash-rule entries are reproduced, and each only adds docs to the previous one (nothing moves)."""
        import json
        from pathlib import Path

        d = Path(__file__).parent / "splits"
        v3 = json.loads((d / "splits-v3.json").read_text())["docs"]
        for name in ("splits-v3.json", "splits-v4.json", "splits-v5.json"):
            p = d / name
            if not p.is_file():
                continue
            for doc, split in json.loads(p.read_text())["docs"].items():
                source, _, rest = doc.partition("/")
                if not source.startswith("synth"):
                    self.assertEqual(assign(source, rest), split, doc)
        v4p = d / "splits-v4.json"
        if v4p.is_file():
            v4 = json.loads(v4p.read_text())["docs"]
            self.assertTrue(all(v4.get(k) == v for k, v in v3.items()))
            self.assertGreater(len(v4), len(v3))
            v5p = d / "splits-v5.json"
            if v5p.is_file():
                v5 = json.loads(v5p.read_text())["docs"]
                self.assertTrue(all(v5.get(k) == v for k, v in v4.items()))  # TEST of v4 is untouched
                new = [k for k in v5 if k not in v4]
                self.assertGreater(len(new), 400)
                self.assertTrue(all(k.startswith("pmc/") for k in new))


if __name__ == "__main__":
    unittest.main()
