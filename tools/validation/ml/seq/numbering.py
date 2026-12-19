"""Heading-numbering detection shared by prep, mining and augmentation (pure regex, no model).

`numbering_len(text)` = length of the leading section-number token ("1.2 ", "A.3 ", "IV. ", "3) ") including the whitespace
after it, or 0. Deliberately conservative: a bare capital + dot ("A. Smith") only counts for a single letter followed by a
space; "Appendix B." / "Chapter 3" keywords are NOT numbering (they stay in the text on purpose: they are lexical cues).
"""
from __future__ import annotations

import re

_NUM = re.compile(
    r"""^\s*(?:
        \d{1,3}(?:\.\d{1,3})*\.?          # 1  1.  1.2  1.2.3.
      | [A-Z]\d{0,2}(?:\.\d{1,3})+\.?     # A.1  B.2.3
      | [IVXLC]{1,6}\.                    # IV.
      | [A-Z]\.                           # A.
      | \(\d{1,3}\)|\d{1,3}\)             # (1) 1)
    )\s+(?=\S)""",
    re.X,
)


def numbering_len(text: str) -> int:
    m = _NUM.match(text)
    return m.end() if m else 0
