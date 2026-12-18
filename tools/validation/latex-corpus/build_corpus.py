#!/usr/bin/env python3
"""Entry point: python3 tools/validation/latex-corpus/build_corpus.py"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from latex_corpus.__main__ import main

if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        import traceback

        traceback.print_exc()
        raise SystemExit(1)
