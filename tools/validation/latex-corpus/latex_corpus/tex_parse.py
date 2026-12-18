"""Best-effort structure extraction from arXiv TeX sources."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

HEADING_COMMANDS = {
    "part": 1,
    "chapter": 1,
    "section": 1,
    "subsection": 2,
    "subsubsection": 3,
    "paragraph": 4,
    "subparagraph": 5,
}

LIST_ENVS = {"itemize": False, "enumerate": True, "description": False}
TABLE_ENVS = {"tabular", "tabular*", "tabularx", "longtable", "tabu", "array"}
FIGURE_ENVS = {"figure", "figure*", "wrapfigure"}
TABLE_WRAP = {"table", "table*", "sidewaystable"}
MATH_ENVS = {
    "equation",
    "equation*",
    "align",
    "align*",
    "alignat",
    "alignat*",
    "flalign",
    "flalign*",
    "gather",
    "gather*",
    "multline",
    "multline*",
    "eqnarray",
    "eqnarray*",
    "displaymath",
    "mathpar",
}
# Monospace listings become `code` blocks (batch 2); everything else here is dropped.
CODE_ENVS = {"verbatim", "verbatim*", "Verbatim", "lstlisting", "minted", "alltt", "codeblock"}
SKIP_ENVS = {
    "comment",
    "tikzpicture",
    "pgfplot",
    "filecontents",
    "filecontents*",
}

LIGATURES = {"ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl"}


@dataclass
class SourceBlock:
    kind: str  # heading|paragraph|list|table|code|title
    text: str
    role: str  # line-role after Title promotion (h1 for title, h2 for section, ...)
    heading_level: int | None = None
    is_title: bool = False
    ordered: bool | None = None
    list_id: str = ""
    list_level: int = 0
    cells: list[dict[str, Any]] = field(default_factory=list)
    env: str = ""
    source_cmd: str = ""


@dataclass
class ParsedPaper:
    blocks: list[SourceBlock]
    title: str
    headings_src: list[tuple[str, str]]  # (cmd, text) for spot-check
    abstract: str
    footnotes: list[str]
    formulas: list[str]
    captions: list[str]
    documentclass: str
    twocolumn: bool
    math_display_count: int
    parse_notes: list[str]
    main_file: str


def _strip_comments(src: str) -> str:
    out: list[str] = []
    for line in src.splitlines(True):
        i = 0
        buf: list[str] = []
        while i < len(line):
            ch = line[i]
            if ch == "\\" and i + 1 < len(line):
                buf.append(ch)
                buf.append(line[i + 1])
                i += 2
                continue
            if ch == "%":
                buf.append("\n" if line.endswith("\n") else "")
                break
            buf.append(ch)
            i += 1
        out.append("".join(buf))
    return "".join(out)


def _find_braced(s: str, i: int) -> tuple[str, int] | None:
    """Read a {...} group starting at s[i] == '{'."""
    if i >= len(s) or s[i] != "{":
        return None
    depth = 0
    start = i + 1
    j = i
    while j < len(s):
        ch = s[j]
        if ch == "\\" and j + 1 < len(s):
            j += 2
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return s[start:j], j + 1
        j += 1
    return None


def _skip_ws(s: str, i: int) -> int:
    n = len(s)
    while i < n and s[i] in " \t\r\n":
        i += 1
    return i


def _skip_optional(s: str, i: int) -> int:
    i = _skip_ws(s, i)
    while i < len(s) and s[i] == "[":
        depth = 1
        j = i + 1
        while j < len(s) and depth:
            if s[j] == "\\" and j + 1 < len(s):
                j += 2
                continue
            if s[j] == "[":
                depth += 1
            elif s[j] == "]":
                depth -= 1
            j += 1
        i = _skip_ws(s, j)
        if i < len(s) and s[i] == "*":
            i = _skip_ws(s, i + 1)
    if i < len(s) and s[i] == "*":
        i = _skip_ws(s, i + 1)
        return _skip_optional(s, i)
    return i


def _read_cmd_arg(s: str, i: int) -> tuple[str, int] | None:
    """After a command name, skip * / [opt] and read {arg}."""
    i = _skip_optional(s, i)
    i = _skip_ws(s, i)
    if i < len(s) and s[i] == "{":
        found = _find_braced(s, i)
        if found:
            return found
    return None


def _cmd_name(s: str, i: int) -> tuple[str, int] | None:
    if i >= len(s) or s[i] != "\\":
        return None
    j = i + 1
    if j >= len(s):
        return None
    if s[j].isalpha() or s[j] == "@":
        j += 1
        while j < len(s) and (s[j].isalpha() or s[j] == "@"):
            j += 1
        return s[i + 1 : j], j
    return s[j], j + 1


_SIMPLE_MACROS = re.compile(
    r"\\(?:textbf|textit|textrm|texttt|textsc|emph|underline|textbf|bm|mathbf|mathrm|mathsf|mathit|textrm|mbox|hbox|text)\s*\{",
)


# Commands whose argument(s) never print as running text. The batch-1 main loop only dropped the command *name*,
# so keys like `\\cite{Pohozaev}` / `\\label{sec:intro}` leaked into the GT text and broke line containment.
DROP_ONE_RE = re.compile(
    r"(?:cite[a-zA-Z]*|[a-z]*ref|cref|Cref|autoref|vref|nameref|label|index|nocite|bibliography|bibliographystyle|"
    r"includegraphics|vspace|hspace|pagestyle|thispagestyle|hypersetup|pgfplotsset|tikzset|usetikzlibrary|"
    r"graphicspath|footnotemark|marginpar|phantom|hphantom|vphantom|raisebox)"
)
DROP_TWO = {"setlength", "addtolength", "setcounter", "addtocounter"}
SKIP_FIRST = {"textcolor", "href", "colorbox"}
# Colour switches print nothing, but the generic "unknown command: keep its braces" rule used to leak the colour
# name into the text (`{\\color{black} Demand}` -> `blackDemand`): the audit found colour-name leaks in the GT text of 195 of 551 batch-1/2 papers.
DROP_COLOR_ARGS = {"color": 1, "pagecolor": 1, "definecolor": 3, "colorlet": 2}


def latex_to_text(s: str, skip_math: bool = True) -> str:
    """Flatten a TeX fragment to normalized prose (best-effort)."""
    s = s.replace("\\,", " ").replace("\\;", " ").replace("\\:", " ")
    s = s.replace("~", " ").replace("\\&", "&").replace("\\%", "%")
    s = s.replace("\\_", "_").replace("\\#", "#").replace("\\$", "$")
    s = s.replace("\\{", "{").replace("\\}", "}")
    s = s.replace("``", '"').replace("''", '"').replace("`", "'")
    s = s.replace("---", "—").replace("--", "–")
    s = s.replace("\\newline", " ").replace("\\\\", " ")
    s = s.replace("\\par", "\n\n").replace("\\item", " ")
    s = re.sub(r"\\(?:vspace|hspace|kern|vskip|hskip)\*?\{[^}]*\}", " ", s)
    s = re.sub(r"\\(?:label|cite|citep|citet|ref|eqref|pageref|index|footnote|thanks)\{", "<<<CMD{", s)

    # drop \cmd{...} for citations already marked; consume brace groups of dropped cmds
    def drop_marked(m: re.Match[str]) -> str:
        return ""

    out: list[str] = []
    i = 0
    n = len(s)
    while i < n:
        if skip_math and s[i] == "$":
            if i + 1 < n and s[i + 1] == "$":
                j = s.find("$$", i + 2)
                i = n if j < 0 else j + 2
                out.append(" ")
                continue
            j = i + 1
            while j < n:
                if s[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if s[j] == "$":
                    j += 1
                    break
                j += 1
            i = j
            out.append(" ")
            continue
        if s.startswith("\\[", i):
            j = s.find("\\]", i + 2)
            i = n if j < 0 else j + 2
            out.append(" ")
            continue
        if s.startswith("<<<CMD{", i):
            found = _find_braced(s, i + 6)
            i = found[1] if found else i + 7
            continue
        if s[i] == "\\" and i + 1 < n:
            name, j = _cmd_name(s, i) or ("", i + 1)
            if name in {"text", "textbf", "textit", "textrm", "texttt", "textsc", "emph", "underline", "bm", "mathbf", "mathrm", "mathsf", "mathit", "mbox", "hbox", "textrm", "lowercase", "uppercase", "textsc"}:
                arg = _read_cmd_arg(s, j)
                if arg:
                    inner, k = arg
                    out.append(latex_to_text(inner, skip_math=skip_math))
                    i = k
                    continue
            if name in SKIP_FIRST:
                a1 = _read_cmd_arg(s, j)
                if a1:
                    i = a1[1]
                    continue
            if name in DROP_COLOR_ARGS:
                k = _skip_optional(s, j)
                for _ in range(DROP_COLOR_ARGS[name]):
                    a = _read_cmd_arg(s, k)
                    if not a:
                        break
                    k = a[1]
                i = k
                continue
            if name in {"texorpdfstring"}:
                a = _read_cmd_arg(s, j)
                if a:
                    inner, k = a
                    out.append(latex_to_text(inner, skip_math=skip_math))
                    b = _read_cmd_arg(s, k)
                    i = b[1] if b else k
                    continue
            if name != "href" and (DROP_ONE_RE.fullmatch(name) or name in DROP_TWO):
                arg = _read_cmd_arg(s, j)
                if arg and name in DROP_TWO:
                    arg = _read_cmd_arg(s, arg[1]) or arg
                i = arg[1] if arg else j
                continue
            # skip unknown command name, keep following text/braces contents
            i = j
            i = _skip_optional(s, i)
            if i < n and s[i] == "{":
                found = _find_braced(s, i)
                if found:
                    inner, k = found
                    out.append(latex_to_text(inner, skip_math=skip_math))
                    i = k
                    continue
            continue
        out.append(s[i])
        i += 1
    text = "".join(out)
    for k, v in LIGATURES.items():
        text = text.replace(k, v)
    text = re.sub(r"[{}]", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def normalize_a11y_text(text: str) -> str:
    import unicodedata

    s = unicodedata.normalize("NFKC", text)
    for k, v in LIGATURES.items():
        s = s.replace(k, v)
    s = s.replace("\u00ad", "")
    s = re.sub(r"(?:\.\s*){4,}\d*$", "", s)
    s = s.lower()
    s = re.sub(r"\s+", " ", s).strip()
    return s


def compact_text(text: str) -> str:
    return "".join(ch for ch in normalize_a11y_text(text) if ch.isalnum())


def find_main_tex(root: Path) -> Path | None:
    tex_files = [p for p in root.rglob("*.tex") if p.is_file()]
    if not tex_files:
        return None
    scored: list[tuple[int, Path]] = []
    for p in tex_files:
        try:
            raw = p.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        score = 0
        name = p.name.lower()
        if name in {"main.tex", "paper.tex", "manuscript.tex", "article.tex"}:
            score += 50
        if "\\documentclass" in raw:
            score += 40
        if "\\begin{document}" in raw:
            score += 30
        if "\\maketitle" in raw:
            score += 5
        # prefer shorter path
        score -= len(p.relative_to(root).parts)
        scored.append((score, p))
    scored.sort(key=lambda t: (-t[0], str(t[1])))
    return scored[0][1] if scored else None


_INPUT_RE = re.compile(r"\\(input|include|subfile)(?![A-Za-z])\s*(?:\{([^}]*)\}|([^\s%\\]+))")


def expand_inputs(main: Path, max_files: int = 80, max_chars: int = 2_500_000) -> tuple[str, list[str]]:
    notes: list[str] = []
    seen: set[Path] = set()

    def load(path: Path, depth: int) -> str:
        path = path.resolve()
        if path in seen or depth > 12 or len(seen) >= max_files:
            return ""
        if not path.is_file():
            for ext in ("", ".tex"):
                cand = Path(str(path) + ext) if ext else path
                if cand.is_file():
                    path = cand
                    break
            else:
                notes.append(f"missing_input:{path.name}")
                return ""
        seen.add(path)
        try:
            raw = path.read_text(encoding="utf-8", errors="replace")
        except OSError as e:
            notes.append(f"read_fail:{path.name}:{e}")
            return ""
        raw = _strip_comments(raw)
        pieces: list[str] = []
        last = 0
        for m in _INPUT_RE.finditer(raw):
            if m.start() > last:
                pieces.append(raw[last : m.start()])
            rel = (m.group(2) or m.group(3) or "").strip()
            if not rel or rel.endswith((".sty", ".cls", ".bst", ".pdf", ".png", ".jpg")):
                last = m.end()
                continue
            child = (path.parent / rel).resolve()
            if main.parent.resolve() not in child.parents and child.parent != main.parent.resolve():
                notes.append(f"skip_outside_input:{rel}")
                last = m.end()
                continue
            pieces.append("\n" + load(child, depth + 1) + "\n")
            last = m.end()
        pieces.append(raw[last:])
        return "".join(pieces)

    expanded = load(main, 0)
    if len(expanded) > max_chars:
        notes.append("truncated_expanded_source")
        expanded = expanded[:max_chars]
    notes.append(f"inputs_expanded:{len(seen)}")
    return expanded, notes


_NEWCMD = re.compile(
    r"\\(?:newcommand|renewcommand|providecommand)\*?\{?\\([A-Za-z@]+)\}?(?:\[(\d+)\])?(?:\[([^\]]*)\])?\{",
)


def expand_simple_macros(src: str, rounds: int = 2) -> str:
    """Expand 0-arg and 1-arg user macros (best-effort, not a TeX engine)."""
    macros0: dict[str, str] = {}
    macros1: dict[str, str] = {}
    i = 0
    while True:
        m = _NEWCMD.search(src, i)
        if not m:
            break
        name = m.group(1)
        narg = int(m.group(2) or "0")
        found = _find_braced(src, m.end() - 1)
        if not found:
            i = m.end()
            continue
        body, end = found
        if narg == 0 and "\\" not in name:
            macros0[name] = body
        elif narg == 1:
            macros1[name] = body
        i = end
    text = src
    for _ in range(rounds):
        changed = False
        for name, body in macros0.items():
            nxt = re.sub(rf"\\{name}(?![A-Za-z])", lambda _m, b=body: b, text)
            if nxt != text:
                text = nxt
                changed = True
        for name, body in macros1.items():
            pattern = re.compile(rf"\\{name}(?![A-Za-z])\s*\{{")
            pos = 0
            buf: list[str] = []
            last = 0
            while True:
                m = pattern.search(text, pos)
                if not m:
                    break
                found = _find_braced(text, m.end() - 1)
                if not found:
                    pos = m.end()
                    continue
                arg, end = found
                buf.append(text[last : m.start()])
                buf.append(body.replace("#1", arg))
                last = end
                pos = end
                changed = True
            if last:
                buf.append(text[last:])
                text = "".join(buf)
        if not changed:
            break
    return text


def _documentclass_info(src: str) -> tuple[str, bool]:
    m = re.search(r"\\documentclass\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}", src)
    if not m:
        return "", False
    opts = (m.group(1) or "").lower()
    cls = (m.group(2) or "").lower()
    two = "twocolumn" in opts or cls in {"ieeetran", "ieeetrantools"} or "ieee" in cls
    if cls in {"revtex4-2", "revtex4-1", "revtex4", "revtex"}:
        two = "onecolumn" not in opts
    return cls, two


def _extract_env_body(s: str, start_name: str, i: int) -> tuple[str, int] | None:
    """i is index just after \\begin{name}."""
    open_pat = rf"\\begin\{{{re.escape(start_name)}\}}"
    close_pat = rf"\\end\{{{re.escape(start_name)}\}}"
    depth = 1
    j = i
    while j < len(s) and depth:
        m_open = re.search(open_pat, s[j:])
        m_close = re.search(close_pat, s[j:])
        if m_close is None:
            return None
        close_at = j + m_close.start()
        open_at = j + m_open.start() if m_open else None
        if open_at is not None and open_at < close_at:
            depth += 1
            j = open_at + len(m_open.group(0))
        else:
            depth -= 1
            if depth == 0:
                return s[i:close_at], j + m_close.end()
            j = close_at + len(m_close.group(0))
    return None


def _parse_tabular(body: str) -> list[dict[str, Any]]:
    body = re.sub(r"\\hline|\\toprule|\\midrule|\\bottomrule|\\cline\{[^}]*\}", " ", body)
    rows_raw = re.split(r"\\\\", body)
    cells: list[dict[str, Any]] = []
    r = 0
    for row in rows_raw:
        row = row.strip()
        if not row or row.startswith("\\end"):
            continue
        parts = [latex_to_text(p, skip_math=True) for p in row.split("&")]
        parts = [p for p in parts if p]
        if not parts:
            continue
        for c, text in enumerate(parts):
            cells.append({"row": r, "col": c, "text": normalize_a11y_text(text), "isHeader": r == 0})
        r += 1
    return cells


def normalize_heading_levels(blocks: list["SourceBlock"]) -> None:
    """Sectioning commands nest: `\\part` > `\\chapter` > `\\section` > ... A document that uses `\\chapter` (or
    `\\part`) must not put its sections on the chapters' level (audit: 21 of 372 batch-2 papers, 9 of the 12 theses
    with a fallback title had chapter == section == Heading 1). Levels are shifted by the number of *higher*
    command families present (parts, chapters); documents without them are untouched."""
    cmds = {b.source_cmd for b in blocks if b.kind == "heading"}
    has_part = "part" in cmds
    has_chapter = "chapter" in cmds
    for b in blocks:
        if b.kind != "heading" or b.source_cmd not in HEADING_COMMANDS:
            continue
        if b.source_cmd == "part":
            level = 1
        elif b.source_cmd == "chapter":
            level = 1 + (1 if has_part else 0)
        else:
            level = HEADING_COMMANDS[b.source_cmd] + (1 if has_part else 0) + (1 if has_chapter else 0)
        b.heading_level = min(6, level)
        b.role = f"h{min(6, b.heading_level + 1)}"  # a Title is assumed; the no-title branch resets this


def apply_fallback_title(parsed: "ParsedPaper", title: str) -> bool:
    """Source has no `\\title` (custom title pages, theses): use the arXiv metadata title as the Title block, so the
    heading convention (Title -> h1, \\section -> h2) matches title-bearing papers. Returns True when applied."""
    norm = normalize_a11y_text(title or "")
    if parsed.title or len(compact_text(norm)) < 8:
        return False
    for b in parsed.blocks:
        if b.kind == "heading" and b.heading_level:
            b.role = f"h{min(6, b.heading_level + 1)}"
    parsed.blocks.insert(0, SourceBlock(kind="paragraph", text=norm, role="h1", is_title=True, source_cmd="title-arxiv-metadata"))
    parsed.headings_src.insert(0, ("title", title))
    parsed.title = title
    parsed.parse_notes.append("fallback_title_from_arxiv_metadata")
    return True


def parse_tex_source(unpacked_dir: Path) -> ParsedPaper:
    notes: list[str] = []
    main = find_main_tex(unpacked_dir)
    if main is None:
        raise ValueError("no_tex_file")
    expanded, inotes = expand_inputs(main)
    notes.extend(inotes)
    expanded = expand_simple_macros(expanded)
    cls, twocolumn = _documentclass_info(expanded)
    if "\\begin{document}" not in expanded:
        raise ValueError("no_begin_document")

    preamble, body = expanded.split("\\begin{document}", 1)
    body = body.split("\\end{document}")[0] if "\\end{document}" in body else body

    # also pull \title from preamble
    whole_for_title = preamble + "\n" + body

    blocks: list[SourceBlock] = []
    headings_src: list[tuple[str, str]] = []
    footnotes: list[str] = []
    formulas: list[str] = []
    captions: list[str] = []
    title_text = ""
    abstract = ""
    math_display_count = 0
    list_stack: list[tuple[str, bool, int]] = []
    list_counter = 0
    para: list[str] = []

    def flush_para() -> None:
        raw = "".join(para).strip()
        para.clear()
        if not raw:
            return
        text = latex_to_text(raw, skip_math=True)
        norm = normalize_a11y_text(text)
        if len(compact_text(norm)) < 8:
            return
        blocks.append(
            SourceBlock(kind="paragraph", text=norm, role="body", source_cmd="paragraph")
        )

    def add_heading(cmd: str, raw_arg: str) -> None:
        text = latex_to_text(raw_arg, skip_math=True)
        norm = normalize_a11y_text(text)
        if not norm:
            return
        headings_src.append((cmd, text))
        if cmd == "title":
            return
        level = HEADING_COMMANDS.get(cmd, 1)
        # Title promotion: section → h2 when title exists (applied later if title found)
        role = f"h{min(6, level + 1)}"
        blocks.append(
            SourceBlock(
                kind="heading",
                text=norm,
                role=role,
                heading_level=level,  # DOCX Heading N
                source_cmd=cmd,
            )
        )

    # title in preamble
    i = 0
    while True:
        m = re.search(r"\\title(?![A-Za-z])", whole_for_title[i:])
        if not m:
            break
        at = i + m.end()
        arg = _read_cmd_arg(whole_for_title, at)
        if arg:
            title_text = latex_to_text(arg[0], skip_math=True)
            i = arg[1]
            break
        i = at + 1

    # author / affiliation / address lines (plain body paragraphs in the DOCX round-trip equivalent)
    author_texts: list[str] = []
    for m in re.finditer(
        r"\\(author|affiliation|affil|address|institute|email|thanks|icmlauthor|icmlaffiliation|"
        r"icmlcorrespondingauthor|correspondingauthor|orcid)(?![A-Za-z])",
        whole_for_title,
    ):
        at = m.end()
        at = _skip_optional(whole_for_title, at)
        if m.group(1) in {"icmlauthor", "icmlaffiliation"}:
            a1 = _read_cmd_arg(whole_for_title, at)
            if a1:
                a2 = _read_cmd_arg(whole_for_title, a1[1])
                author_texts.append(latex_to_text(a1[0], skip_math=True))
                if a2:
                    author_texts.append(latex_to_text(a2[0], skip_math=True))
            continue
        arg = _read_cmd_arg(whole_for_title, at)
        if arg:
            raw = re.sub(r"\\(?:and|And|AND)(?![A-Za-z])", " ", arg[0])
            raw = re.sub(r"\\thanks\s*\{", "\\thanksx{", raw)
            author_texts.append(latex_to_text(raw, skip_math=True))
            for tm in re.finditer(r"\\thanks\s*\{", arg[0]):
                t = _read_cmd_arg(arg[0], tm.end() - 1)
                if t:
                    author_texts.append(latex_to_text(t[0], skip_math=True))
    author_norm = normalize_a11y_text(" ".join(t for t in author_texts if t))

    # abstract
    am = re.search(r"\\begin\{abstract\}(.*?)\\end\{abstract\}", body, re.S)
    if am:
        abstract = normalize_a11y_text(latex_to_text(am.group(1), skip_math=True))

    src = body
    i = 0
    n = len(src)
    in_skip = 0
    skip_until = ""

    while i < n:
        if skip_until:
            j = src.find(skip_until, i)
            i = n if j < 0 else j + len(skip_until)
            skip_until = ""
            continue
        if src.startswith("\\begin{", i):
            m = re.match(r"\\begin\{([^}]+)\}", src[i:])
            if not m:
                i += 1
                continue
            env = m.group(1)
            i += m.end()
            i = _skip_optional(src, i)
            if env in CODE_ENVS:
                flush_para()
                end_tok = f"\\end{{{env}}}"
                j = src.find(end_tok, i)
                code_raw = src[i : (len(src) if j < 0 else j)]
                if env == "minted":
                    code_raw = re.sub(r"^\s*\{[^}]*\}", "", code_raw)
                code_norm = normalize_a11y_text(code_raw)
                if len(compact_text(code_norm)) >= 8:
                    blocks.append(SourceBlock(kind="code", text=code_norm, role="code", source_cmd=env))
                i = len(src) if j < 0 else j + len(end_tok)
                continue
            if env in SKIP_ENVS:
                skip_until = f"\\end{{{env}}}"
                continue
            if env == "abstract":
                flush_para()
                skip_until = "\\end{abstract}"
                continue
            if env in LIST_ENVS:
                flush_para()
                list_counter += 1
                list_stack.append((f"{env}-{list_counter}", LIST_ENVS[env], len(list_stack)))
                continue
            if env in MATH_ENVS:
                flush_para()
                extracted = _extract_env_body(src, env, i)
                if extracted:
                    math_body, end = extracted
                    math_display_count += 1
                    ft = latex_to_text(math_body, skip_math=False)
                    if ft:
                        formulas.append(normalize_a11y_text(ft))
                        blocks.append(
                            SourceBlock(kind="paragraph", text=normalize_a11y_text(ft), role="formula", env=env, source_cmd="displaymath")
                        )
                    i = end
                continue
            if env in TABLE_ENVS or env in TABLE_WRAP or env in FIGURE_ENVS:
                flush_para()
                extracted = _extract_env_body(src, env, i)
                if extracted:
                    inner, end = extracted
                    cap_m = re.search(r"\\caption\s*(?:\[[^\]]*\])?\s*\{", inner)
                    if cap_m:
                        carg = _find_braced(inner, cap_m.end() - 1)
                        if carg:
                            cap_txt = latex_to_text(carg[0], skip_math=True)
                            prefix = "table " if env in TABLE_WRAP or env in TABLE_ENVS else "figure "
                            if not re.match(r"^(figure|table|fig\.?)\b", cap_txt, re.I):
                                cap_txt = prefix + cap_txt
                            cap_norm = normalize_a11y_text(cap_txt)
                            captions.append(cap_norm)
                            blocks.append(
                                SourceBlock(kind="paragraph", text=cap_norm, role="caption", source_cmd="caption")
                            )
                    if env in TABLE_ENVS or env in TABLE_WRAP:
                        # nested tabular
                        tm = re.search(r"\\begin\{(tabular\*?|tabularx|longtable|tabu|array)\}", inner)
                        tab_body = inner
                        if tm:
                            te = _extract_env_body(inner, tm.group(1), tm.end())
                            if te:
                                tab_body = te[0]
                        cells = _parse_tabular(tab_body)
                        if cells:
                            joined = " ".join(c["text"] for c in cells)
                            blocks.append(
                                SourceBlock(
                                    kind="table",
                                    text=normalize_a11y_text(joined),
                                    role="table_cell",
                                    cells=cells,
                                    env=env,
                                    source_cmd="tabular",
                                )
                            )
                    i = end
                continue
            continue

        if src.startswith("\\end{", i):
            m = re.match(r"\\end\{([^}]+)\}", src[i:])
            if m:
                env = m.group(1)
                i += m.end()
                if env in LIST_ENVS and list_stack:
                    list_stack.pop()
                if env == "abstract" and abstract:
                    flush_para()
                continue
            i += 1
            continue

        if src.startswith("\\item", i) and (i + 5 == n or not src[i + 5].isalpha()):
            flush_para()
            i += 5
            i = _skip_optional(src, i)
            # collect until next \item / \end
            j = i
            while j < n:
                if src.startswith("\\item", j) and (j + 5 == n or not src[j + 5].isalpha()):
                    break
                if src.startswith("\\end{", j):
                    break
                j += 1
            raw = src[i:j]
            text = normalize_a11y_text(latex_to_text(raw, skip_math=True))
            lid, ordered, level = list_stack[-1] if list_stack else ("list-anon", False, 0)
            if text:
                blocks.append(
                    SourceBlock(
                        kind="list",
                        text=text,
                        role="list_item",
                        ordered=ordered,
                        list_id=lid,
                        list_level=level,
                        source_cmd="item",
                    )
                )
            i = j
            continue

        if src.startswith("\\footnote", i):
            arg = _read_cmd_arg(src, i + len("\\footnote"))
            if arg:
                ft = normalize_a11y_text(latex_to_text(arg[0], skip_math=True))
                if ft:
                    footnotes.append(ft)
                i = arg[1]
                continue

        if src.startswith("\\caption", i) and (i + 8 == n or not src[i + 8].isalpha()):
            arg = _read_cmd_arg(src, i + len("\\caption"))
            if arg:
                cap_txt = latex_to_text(arg[0], skip_math=True)
                cap_norm = normalize_a11y_text(cap_txt)
                captions.append(cap_norm)
                blocks.append(SourceBlock(kind="paragraph", text=cap_norm, role="caption", source_cmd="caption"))
                i = arg[1]
                continue

        if src.startswith("\\bibitem", i):
            flush_para()
            i += len("\\bibitem")
            i = _skip_optional(src, i)
            i = _skip_ws(src, i)
            if i < n and src[i] == "{":
                found = _find_braced(src, i)
                i = found[1] if found else i + 1
            j = i
            while j < n:
                if src.startswith("\\bibitem", j) or src.startswith("\\end{", j):
                    break
                j += 1
            text = normalize_a11y_text(latex_to_text(src[i:j], skip_math=True))
            if text:
                blocks.append(
                    SourceBlock(
                        kind="list",
                        text=text,
                        role="list_item",
                        ordered=True,
                        list_id="bibliography",
                        list_level=0,
                        source_cmd="bibitem",
                    )
                )
            i = j
            continue

        mcmd = _cmd_name(src, i)
        if mcmd:
            name, j = mcmd
            if name in HEADING_COMMANDS or name == "title":
                flush_para()
                arg = _read_cmd_arg(src, j)
                if arg:
                    add_heading(name, arg[0])
                    i = arg[1]
                    continue
            if DROP_ONE_RE.fullmatch(name) and name != "href":
                arg = _read_cmd_arg(src, j)
                if arg:
                    i = arg[1]
                    continue
            if name in DROP_TWO:
                a1 = _read_cmd_arg(src, j)
                a2 = _read_cmd_arg(src, a1[1]) if a1 else None
                if a2:
                    i = a2[1]
                    continue
            if name in SKIP_FIRST:
                a1 = _read_cmd_arg(src, j)
                if a1:
                    i = a1[1]
                    continue
            if name in {"[}"}:
                # \[ display math
                end = src.find("\\]", j)
                if end > 0:
                    math_display_count += 1
                    ft = latex_to_text(src[j:end], skip_math=False)
                    if ft:
                        formulas.append(normalize_a11y_text(ft))
                    i = end + 2
                    continue
            i = j
            continue

        if src.startswith("$$", i):
            end = src.find("$$", i + 2)
            flush_para()
            math_display_count += 1
            if end > 0:
                ft = latex_to_text(src[i + 2 : end], skip_math=False)
                if ft:
                    formulas.append(normalize_a11y_text(ft))
                i = end + 2
            else:
                i += 2
            continue

        ch = src[i]
        if ch == "\n":
            # blank line = paragraph break
            if i + 1 < n and src[i + 1] == "\n":
                flush_para()
                i += 1
            else:
                para.append(" ")
            i += 1
            continue
        para.append(ch)
        i += 1

    flush_para()

    # Also parse .bbl if no bibitems found
    if not any(b.source_cmd == "bibitem" for b in blocks):
        for bbl in unpacked_dir.rglob("*.bbl"):
            try:
                bbl_src = _strip_comments(bbl.read_text(encoding="utf-8", errors="replace"))
            except OSError:
                continue
            pos = 0
            while True:
                m = re.search(r"\\bibitem", bbl_src[pos:])
                if not m:
                    break
                k = pos + m.end()
                k = _skip_optional(bbl_src, k)
                k = _skip_ws(bbl_src, k)
                if k < len(bbl_src) and bbl_src[k] == "{":
                    found = _find_braced(bbl_src, k)
                    k = found[1] if found else k
                nxt = re.search(r"\\bibitem|\\end\{", bbl_src[k:])
                chunk = bbl_src[k : k + nxt.start()] if nxt else bbl_src[k:]
                text = normalize_a11y_text(latex_to_text(chunk, skip_math=True))
                if text:
                    blocks.append(
                        SourceBlock(
                            kind="list",
                            text=text,
                            role="list_item",
                            ordered=True,
                            list_id="bibliography",
                            source_cmd="bibitem",
                        )
                    )
                pos = k + (nxt.start() if nxt else len(chunk))

    normalize_heading_levels(blocks)

    if title_text:
        title_norm = normalize_a11y_text(title_text)
        title_block = SourceBlock(
            kind="paragraph",
            text=title_norm,
            role="h1",
            is_title=True,
            source_cmd="title",
        )
        blocks.insert(0, title_block)
        headings_src.insert(0, ("title", title_text))
    else:
        # no title → do not shift: heading level N maps to hN
        for b in blocks:
            if b.kind == "heading" and b.heading_level:
                b.role = f"h{min(6, b.heading_level)}"

    if abstract:
        # insert abstract as body after title
        insert_at = 1 if title_text else 0
        blocks.insert(
            insert_at,
            SourceBlock(kind="paragraph", text=abstract, role="body", source_cmd="abstract"),
        )

    if len(compact_text(author_norm)) >= 6:
        blocks.insert(
            1 if title_text else 0,
            SourceBlock(kind="paragraph", text=author_norm, role="body", source_cmd="author"),
        )

    if not any(b.kind == "heading" for b in blocks) and not title_text:
        notes.append("no_headings_or_title")
        if len([b for b in blocks if b.kind == "paragraph"]) < 3:
            raise ValueError("too_little_structure")

    return ParsedPaper(
        blocks=blocks,
        title=title_text,
        headings_src=headings_src,
        abstract=abstract,
        footnotes=footnotes,
        formulas=formulas,
        captions=captions,
        documentclass=cls,
        twocolumn=twocolumn,
        math_display_count=math_display_count,
        parse_notes=notes,
        main_file=str(main.relative_to(unpacked_dir)) if main.is_relative_to(unpacked_dir) else str(main),
    )
