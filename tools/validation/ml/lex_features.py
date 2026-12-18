"""Python mirror of the lexical features in packages/pdf-a11y/src/model/lineFeatures.ts (`computeLexicalFeatures`,
feature schema v4, `ml/textfeat`).

They are a pure function of the line text, so existing dumps are upgraded without the PDFs:
  uv run python lex_features.py --in combined3.jsonl --out combined3-lex.jsonl
Parity with TS is pinned by `fixtures/lex-parity-fixture.json` (generated from TS, checked on both sides by
`test_lex_features.py` and `packages/pdf-a11y/tests/lexicalFeatures.test.ts`).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path
from typing import Any

LEX_NAMES = [
    "lex_digitFrac", "lex_punctFrac", "lex_symbolFrac", "lex_mathFrac", "lex_cjkFrac", "lex_titleCaseWordRatio",
    "lex_upperWordFrac", "lex_endsComma", "lex_endsHyphen", "lex_endsSentence", "lex_endsDigit", "lex_endsParenNum",
    "lex_endsCodeTerm", "lex_startsLower", "lex_leadAlphaNum", "lex_leadBracketRef", "lex_leadSuper", "lex_leadCJKNum",
    "lex_leadSymbol", "lex_captionFigure", "lex_captionTable", "lex_kwAbstract", "lex_kwReferences", "lex_kwBackmatter",
    "lex_kwChapter", "lex_hasUrl", "lex_commaFrac", "lex_codeTokenFrac", "lex_hasAssign", "lex_codeStart", "lex_dotLeader",
]

ABSTRACT_KW = ["abstract", "zusammenfassung", "résumé", "resume", "resumen", "resumo", "riassunto", "аннотация", "реферат", "摘要", "要旨", "概要", "요약"]
REFERENCES_KW = [
    "references", "reference", "bibliography", "literaturverzeichnis", "literatur", "bibliographie", "références", "referencias",
    "bibliografía", "bibliografia", "список литературы", "литература", "библиография", "参考文献", "参考资料", "參考文獻", "참고문헌",
]
BACKMATTER_KW = [
    "appendices", "appendix", "anhang", "annexes", "annexe", "anexo", "apéndice", "apendice", "приложение", "附录", "附錄", "付録", "부록",
    "acknowledgements", "acknowledgments", "acknowledgement", "acknowledgment", "danksagung", "remerciements", "agradecimientos",
    "благодарности", "благодарность", "致谢", "致謝", "謝辞", "감사의 글",
]
CHAPTER_KW = ["chapter", "kapitel", "chapitre", "capítulo", "capitulo", "глава", "section", "abschnitt", "sección", "раздел", "part", "teil", "partie", "parte", "часть"]
FIGURE_KW = ["figure", "fig", "abbildung", "abb", "figura", "рисунок", "рис", "图", "圖", "図"]
TABLE_KW = ["table", "tab", "tabelle", "tabla", "cuadro", "tableau", "таблица", "табл", "表"]

# JS `\s` / String.prototype.trim whitespace set
_WS = set("\t\n\v\f\r       　﻿") | {chr(c) for c in range(0x2000, 0x200B)}


def js_trim(s: str) -> str:
    i, j = 0, len(s)
    while i < j and s[i] in _WS:
        i += 1
    while j > i and s[j - 1] in _WS:
        j -= 1
    return s[i:j]


_WS_CLASS = "[" + "".join(re.escape(c) for c in sorted(_WS)) + "]"
_NOT_WS_CLASS = "[^" + "".join(re.escape(c) for c in sorted(_WS)) + "]"
_SPLIT_WS = re.compile(_WS_CLASS + "+")
_WS_RE = re.compile(_WS_CLASS)


def _cat(c: str) -> str:
    return unicodedata.category(c)


NUM_PREFIX_RE = re.compile(r"^(?:[0-9]+(?:\.[0-9]+)*\.?|[ivxlcdm]+[.)]|[a-z][.)])" + _WS_CLASS + "*")
LEX_ID = r"(?:[0-9]+(?:[.\-–][0-9]+)*[a-z]?|[ivxlc]+|[a-z]\.[0-9]+)"
SEP_AFTER_ID = re.compile(r"^[.:：。|—–-]")
HAS_URL_RE = re.compile(r"(?:https?://|www\.|ftp://|doi:|arxiv:|(?<![^\W_])10\.[0-9]{4,9}/)")
ASSIGN_RE = re.compile(r"(?:==|!=|<=|>=|=>|->|:=|\+\+|&&|\|\||::|[A-Za-z0-9_]" + _WS_CLASS + r"?=" + _WS_CLASS + r"?" + _NOT_WS_CLASS + ")")
CODE_START_RE = re.compile(
    r"^(?://|/\*|\*/|#include|#define|#!|\$ |>>> |\.\.\. |import |from " + _NOT_WS_CLASS + r"+ import|def |class |function |return |var |let |const |public |private |static |void |int |if \(|for \(|while \(|</?[a-z]+[ >])"
)
DOT_LEADER_RE = re.compile(r"(?:\." + _WS_CLASS + r"?){4,}|…{2,}|(?:·" + _WS_CLASS + r"?){4,}")
ENDS_PAREN_NUM_RE = re.compile(r"[(（\[]" + _WS_CLASS + r"*[0-9]{1,3}(?:\.[0-9]{1,2})?[a-z]?" + _WS_CLASS + r"*[)）\]]$")
LEAD_ALPHANUM_RE = re.compile(r"^(?:(?:[A-Za-z]|[ivxlcdm]{2,6}|[IVXLCDM]{2,6})[.)](?=" + _WS_CLASS + r"|$)|[A-Z](?:\.[0-9]+)+(?=" + _WS_CLASS + r"|$))")
LEAD_CJK_NUM_RE = re.compile(
    r"^(?:第" + _WS_CLASS + r"*[0-9０-９一二三四五六七八九十百千零〇]+" + _WS_CLASS + r"*[章节節条條部篇编編课課]|[一二三四五六七八九十]+[、.．])"
)
SUPER_CHARS = "¹²³*†‡§¶∗"
CODE_TOKEN_CHARS = "{}[]<>=;_\\|&#$^~"
COMMA_CHARS = ",;，；、"
CLOSER_QUOTES = "\"'”’»"
_CAPTION_CACHE: dict[str, re.Pattern[str]] = {}
_ROMAN_ONLY = re.compile(r"[0-9]")
_DIGITS_ROMAN_START = re.compile(r"^(?:[0-9]+|[ivxlcdm]+)")
_LEAD_BRACKET_BODY = set()


def _is_cjk(cp: int) -> bool:
    return (
        0x3040 <= cp <= 0x30FF or 0x3400 <= cp <= 0x4DBF or 0x4E00 <= cp <= 0x9FFF
        or 0xAC00 <= cp <= 0xD7AF or 0xF900 <= cp <= 0xFAFF
    )


def _is_math(c: str, cp: int) -> bool:
    return _cat(c) == "Sm" or 0x0370 <= cp <= 0x03FF or 0x1D400 <= cp <= 0x1D7FF


def _is_closer(c: str) -> bool:
    return _cat(c) in ("Pe", "Pf") or c in CLOSER_QUOTES


def _kw_match(s: str, kws: list[str]) -> int:
    for kw in kws:
        if not s.startswith(kw):
            continue
        rest = s[len(kw):]
        if rest == "":
            return 1
        if ord(kw[0]) >= 0x2E80:
            if len(rest) <= 12:  # JS counts code points via [...rest]; Python len is code points
                return 1
            continue
        c = rest[0]
        if c in ":.—–-：。":
            return 1
        if c in _WS:
            words = [w for w in _SPLIT_WS.split(js_trim(rest)) if w]
            if len(words) <= 5:
                return 1
    return 0


def _chapter_match(s: str) -> int:
    for kw in CHAPTER_KW:
        if not s.startswith(kw):
            continue
        after = s[len(kw):]
        rest = after.lstrip("".join(sorted(_WS)))
        if rest != after:
            m = _DIGITS_ROMAN_START.match(rest)
            if m and not (len(rest) > m.end() and _cat(rest[m.end()]).startswith("L")):
                return 1
    return 0


def _caption_level(s: str, kws: list[str]) -> int:
    key = "|".join(kws)
    re_ = _CAPTION_CACHE.get(key)
    if re_ is None:
        re_ = re.compile("^(?:" + "|".join(re.escape(k) for k in kws) + r")\.?" + _WS_CLASS + "*(" + LEX_ID + ")")
        _CAPTION_CACHE[key] = re_
    m = re_.match(s)
    if m is None:
        return 0
    after = s[m.end():]
    if after and _cat(after[0]).startswith("L") and re.search(r"[a-z]$", m.group(1)) and not _ROMAN_ONLY.search(m.group(1)):
        return 0
    return 2 if SEP_AFTER_ID.match(after) else 1


def _lead_bracket(text: str) -> int:
    # /^[[［]\s*[\p{L}\p{N}][\p{L}\p{N}\s,;–-]{0,20}[\]］]/u  (greedy with backtracking, so emulate with a loop)
    if not text or text[0] not in "[［":
        return 0
    i = 1
    while i < len(text) and text[i] in _WS:
        i += 1
    if i >= len(text) or not _cat(text[i])[0] in "LN":
        return 0
    i += 1
    j = i
    k = 0
    while j < len(text) and k < 20 and (_cat(text[j])[0] in "LN" or text[j] in _WS or text[j] in ",;–-"):
        j += 1
        k += 1
    # try every end position from longest to shortest
    for e in range(j, i - 1, -1):
        if e < len(text) and text[e] in "]］":
            return 1
    return 0


def lexical_features(raw: str) -> dict[str, float]:
    text = js_trim(raw)
    chars = list(text)
    n = digits = punct = symbol = math_n = cjk = code_tok = commas = 0
    for c in chars:
        if c in _WS:
            continue
        n += 1
        cp = ord(c)
        cat = _cat(c)
        if cat == "Nd":
            digits += 1
        elif cat[0] == "P":
            punct += 1
        elif cat[0] == "S":
            symbol += 1
        if _is_math(c, cp):
            math_n += 1
        if _is_cjk(cp):
            cjk += 1
        if c in CODE_TOKEN_CHARS:
            code_tok += 1
        if c in COMMA_CHARS:
            commas += 1

    def frac(k: int) -> float:
        return k / n if n > 0 else 0.0

    upper_first = cased_first = upper_words = upper_cand = tokens = 0
    for tok in _SPLIT_WS.split(text):
        if tok == "":
            continue
        tokens += 1
        first = True
        lu = ll = 0
        for c in tok:
            cat = _cat(c)
            if cat == "Lu":
                lu += 1
                if first:
                    upper_first += 1
                    cased_first += 1
                first = False
            elif cat == "Ll":
                ll += 1
                if first:
                    cased_first += 1
                first = False
            elif cat[0] == "L":
                first = False
        if lu + ll >= 2:
            upper_cand += 1
            if ll == 0:
                upper_words += 1

    last = chars[-1] if chars else ""
    prev_of_last = chars[-2] if len(chars) > 1 else ""
    k = len(chars)
    while k > 0 and _is_closer(chars[k - 1]):
        k -= 1
    core = chars[k - 1] if k > 0 else ""
    first_char = chars[0] if chars else ""
    lower = text.lower()
    stripped = NUM_PREFIX_RE.sub("", lower, count=1)

    return {
        "lex_digitFrac": frac(digits),
        "lex_punctFrac": frac(punct),
        "lex_symbolFrac": frac(symbol),
        "lex_mathFrac": frac(math_n),
        "lex_cjkFrac": frac(cjk),
        "lex_titleCaseWordRatio": upper_first / cased_first if cased_first > 0 else 0.0,
        "lex_upperWordFrac": upper_words / upper_cand if upper_cand > 0 else 0.0,
        "lex_endsComma": 1 if last != "" and last in COMMA_CHARS else 0,
        "lex_endsHyphen": 1 if last in ("-", "‐", "‑", "­") and prev_of_last != "" and _cat(prev_of_last)[0] == "L" else 0,
        "lex_endsSentence": 1 if core != "" and core in ".!?…。！？｡" else 0,
        "lex_endsDigit": 1 if last != "" and _cat(last) == "Nd" else 0,
        "lex_endsParenNum": 1 if ENDS_PAREN_NUM_RE.search(text) else 0,
        "lex_endsCodeTerm": 1 if last in (";", "{", "}") else 0,
        "lex_startsLower": 1 if first_char != "" and _cat(first_char) == "Ll" else 0,
        "lex_leadAlphaNum": 1 if LEAD_ALPHANUM_RE.search(text) else 0,
        "lex_leadBracketRef": _lead_bracket(text),
        "lex_leadSuper": 1 if first_char != "" and (first_char in SUPER_CHARS or "⁰" <= first_char <= "₟") else 0,
        "lex_leadCJKNum": 1 if LEAD_CJK_NUM_RE.search(text) else 0,
        "lex_leadSymbol": 1
        if first_char != "" and (_cat(first_char)[0] == "S" or _cat(first_char) in ("Pd", "Po")) and (len(chars) == 1 or chars[1] in _WS)
        else 0,
        "lex_captionFigure": _caption_level(lower, FIGURE_KW),
        "lex_captionTable": _caption_level(lower, TABLE_KW),
        "lex_kwAbstract": _kw_match(stripped, ABSTRACT_KW),
        "lex_kwReferences": _kw_match(stripped, REFERENCES_KW),
        "lex_kwBackmatter": _kw_match(stripped, BACKMATTER_KW),
        "lex_kwChapter": _chapter_match(lower),
        "lex_hasUrl": 1 if HAS_URL_RE.search(lower) else 0,
        "lex_commaFrac": commas / tokens if tokens > 0 else 0.0,
        "lex_codeTokenFrac": frac(code_tok),
        "lex_hasAssign": 1 if ASSIGN_RE.search(text) else 0,
        "lex_codeStart": 1 if CODE_START_RE.search(text) else 0,
        "lex_dotLeader": 1 if DOT_LEADER_RE.search(text) else 0,
    }


TAIL_FEATURES = ("lex_endsComma", "lex_endsHyphen", "lex_endsSentence", "lex_endsDigit", "lex_endsParenNum", "lex_endsCodeTerm")


def _utf16_len(s: str) -> int:
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def derive_row(r: dict[str, Any]) -> dict[str, float | None]:
    """Lexical features for an old dump row. The dump keeps only the first 80 UTF-16 units of each line's text, so for
    longer lines the tail cues (`lex_ends*`) are unknown (None) and the fraction/head cues are computed on the 80-char
    prefix (an approximation). Rows whose text is complete get exactly the TS values."""
    t = r["text"]
    lf: dict[str, float | None] = dict(lexical_features(t))
    cc = r["features"].get("charCount")
    if cc is not None and cc > _utf16_len(js_trim(t)):
        for n in TAIL_FEATURES:
            lf[n] = None
    return lf


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--in", dest="inp", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument(
        "--exact", type=Path, nargs="*", default=[],
        help="fresh TS `--dump-features` JSONLs (same docs, ids without the `latex/` prefix): their lex_* columns (computed on the "
        "FULL line text) replace the derived ones; the other columns are checked against the old rows",
    )
    ap.add_argument("--doc-prefix", default="latex/")
    a = ap.parse_args()
    exact: dict[tuple[str, int, int], list[float]] = {}
    ts_other: dict[tuple[str, int, int], dict[str, Any]] = {}
    for p in a.exact:
        with p.open(encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = json.loads(line)
                k = (a.doc_prefix + r["doc"], r["page"], r["line"])
                exact[k] = [r["features"][n] for n in LEX_NAMES]
                ts_other[k] = {"text": r["text"], "label": r["label"], "charCount": r["features"]["charCount"]}
    print(f"exact TS rows: {len(exact)}", file=sys.stderr)
    cache: dict[str, dict[str, float | None]] = {}
    nrows = n_exact = n_trunc = n_text_diff = 0
    with a.inp.open(encoding="utf-8") as fh, a.out.open("w", encoding="utf-8") as out:
        for line in fh:
            if not line.strip():
                continue
            r: dict[str, Any] = json.loads(line)
            k = (r["doc"], r["page"], r["line"])
            ex = exact.get(k)
            if ex is not None:
                o = ts_other[k]
                if o["text"] != r["text"] or o["charCount"] != r["features"]["charCount"] or o["label"] != r["label"]:
                    n_text_diff += 1
                    ex = None
            if ex is not None:
                r["features"].update(dict(zip(LEX_NAMES, ex)))
                n_exact += 1
            else:
                lf = derive_row(r)
                n_trunc += any(lf[n] is None for n in TAIL_FEATURES)
                r["features"].update(lf)
            out.write(json.dumps(r, separators=(",", ":")) + "\n")
            nrows += 1
    print(f"wrote {nrows} rows -> {a.out}: {n_exact} exact (TS, full text), {nrows - n_exact} derived "
          f"({n_trunc} with unknown tail cues because the dump truncates text at 80 chars); {n_text_diff} TS rows disagreed with the old dump", file=sys.stderr)


if __name__ == "__main__":
    main()
