"""Batch 4: PMC Open Access (AWS open-data bucket `pmc-oa-opendata`): publisher PDF + JATS XML -> line-role GT.

  python -m latex_corpus.pmc fetch   --work-dir D [--want 850] [--seed 7] [--journal-cap 15]   # resumable
  python -m latex_corpus.pmc discover-lang|fetch-lang --work-dir D [--want 25]   # non-English pass (Europe PMC ids, own index; then `merge`)
  python -m latex_corpus.pmc process --work-dir D [--jobs 4] [--manifest-out F]                 # JATS -> align -> gt/<id>.json

Labels come from the article XML (title, sec/title depth, abstract, p, list, table-wrap + caption, fig caption, fn / table
foot, ref-list, ack / appendix); the PDF is the publisher's typesetting (MDPI, Frontiers, BMC, PLOS, Elsevier OA, ...).
Same aligner (`align.py`) and the SAME acceptance bar as batches 2/3: coverage >= 0.70 and strictCoverage >= 0.60.

Licence (per article): the bucket JSON `license_code` is only a prefilter; the accept signal is the creativecommons.org URL(s) in
the JATS `<permissions>`. Unlike the arXiv classifier (`config.classify_license_url`, which also rejects CC-BY 3.0 / 2.x because
arXiv only offers 4.0), PMC articles legitimately carry CC-BY 2.0 / 2.5 / 3.0 (Frontiers, BMC, PLOS, Hindawi ...); those versions
are accepted here as `CC-BY-3.0` etc. NC / ND / unknown licences are always rejected (`classify_pmc_license`).

Politeness: generic UA, no personal data, >= 1.6 s between any two requests, one connection, resumable.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import random
import re
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter
import multiprocessing as mp
from pathlib import Path

from .tex_parse import ParsedPaper, SourceBlock, compact_text, normalize_a11y_text

BASE = "https://pmc-oa-opendata.s3.amazonaws.com"
UA = "document-structure-research-client/1.0 (polite; research)"
MIN_GAP = 1.6
ID_LO, ID_HI = 4_300_000, 12_900_000  # ~2015 .. 2026 articles with modern JATS and publisher PDFs
MAX_PDF = 20_000_000
_last = [0.0]

PREFILTER = {"CC BY", "CC BY-SA", "CC0"}
CC_URL = re.compile(rb"https?://creativecommons\.org/(?:licenses|publicdomain)/[A-Za-z0-9._/-]+")


def classify_pmc_license(urls: list[str]) -> tuple[str | None, str]:
    """(label, reason) from the creativecommons.org URLs of one article; any NC / ND URL rejects the article."""
    found: list[str] = []
    for raw in urls:
        s = raw.lower().replace("https://", "").replace("http://", "").rstrip("/")
        if s.endswith("/legalcode"):
            s = s[: -len("/legalcode")]
        if "/by-nc" in s or "/by-nd" in s:
            return None, "rejected:nc-nd"
        m = re.match(r"creativecommons\.org/licenses/(by|by-sa)/(\d\.\d)", s)
        if m:
            found.append(f"CC-{m.group(1).upper()}-{m.group(2)}")
        elif s.startswith("creativecommons.org/publicdomain/zero/"):
            found.append("CC0")
        elif "creativecommons.org" in s:
            return None, "rejected:other-cc"
    if not found:
        return None, "missing_license"
    # several URLs: the least permissive wins, here simply the first allowed one (all were checked for NC / ND above)
    return found[0], "allowed"


def get(url: str, retries: int = 3) -> bytes | None:
    for k in range(retries):
        w = MIN_GAP - (time.time() - _last[0])
        if w > 0:
            time.sleep(w)
        _last[0] = time.time()
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=90) as r:
                return r.read(MAX_PDF + 1)
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                return None
            time.sleep(5 * (k + 1))
        except Exception:  # noqa: BLE001
            time.sleep(5 * (k + 1))
    return None


def journal_year(citation: str | None) -> tuple[str, int | None]:
    c = citation or ""
    j = c.split(". ")[0].strip() if ". " in c else c.strip()
    m = re.search(r"\.\s+(\d{4})\b", c)
    return j or "?", int(m.group(1)) if m else None


def xml_lang_publisher(xml: bytes) -> tuple[str, str]:
    head = xml[:200_000].decode("utf-8", "ignore")
    m = re.search(r"<article\b[^>]*\bxml:lang=\"([A-Za-z-]+)\"", head)
    p = re.search(r"<publisher-name>(.*?)</publisher-name>", head, re.S) or re.search(
        r"<publisher-name>(.*?)</publisher-name>", xml.decode("utf-8", "ignore"), re.S)
    pub = html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", p.group(1))).strip()) if p else "?"
    return (m.group(1).lower() if m else "en"), pub


def fetch(work: Path, want: int, seed: int, journal_cap: int) -> None:
    for d in ("pdf", "xml", "json", "gt", "reports"):
        (work / d).mkdir(parents=True, exist_ok=True)
    idxp = work / "index.json"
    idx = json.loads(idxp.read_text()) if idxp.is_file() else {"probed": 0, "docs": {}}
    rnd = random.Random(seed)
    for _ in range(idx["probed"]):  # resume the same id stream
        rnd.randint(ID_LO, ID_HI)
    jc: Counter[str] = Counter(v["journal"] for v in idx["docs"].values() if v.get("keep"))
    kept = lambda: sum(1 for v in idx["docs"].values() if v.get("keep"))  # noqa: E731
    save = lambda: idxp.write_text(json.dumps(idx, indent=0))  # noqa: E731
    while kept() < want and idx["probed"] < want * 60:
        pid = f"PMC{rnd.randint(ID_LO, ID_HI)}.1"
        idx["probed"] += 1
        if pid in idx["docs"]:
            continue
        js = get(f"{BASE}/{pid}/{pid}.json")
        if not js:
            continue
        try:
            meta = json.loads(js)
        except ValueError:
            continue
        journal, year = journal_year(meta.get("citation"))
        rec = {"license_code": meta.get("license_code"), "journal": journal, "year": year, "keep": False}
        idx["docs"][pid] = rec
        if meta.get("license_code") not in PREFILTER or meta.get("is_manuscript") or meta.get("is_historical_ocr") \
                or meta.get("is_retracted") or not meta.get("pdf_url") or not meta.get("xml_url"):
            continue
        if jc[journal] >= journal_cap:
            rec["reason"] = "journal_cap"
            continue
        xml = get(f"{BASE}/{pid}/{pid}.xml")
        if not xml or len(xml) > MAX_PDF:
            continue
        perm = re.search(rb"<permissions>.*?</permissions>", xml, re.S)
        urls = [m.decode() for m in CC_URL.findall(perm.group(0) if perm else xml[:300_000])]
        label, reason = classify_pmc_license(urls)
        rec.update(licenseUrl=urls[0] if urls else None, license=label, reason=reason)
        if not label:
            continue
        pdf = get(f"{BASE}/{pid}/{pid}.pdf")
        if not pdf or len(pdf) > MAX_PDF or not pdf.startswith(b"%PDF"):
            rec["reason"] = "no_pdf"
            continue
        lang, publisher = xml_lang_publisher(xml)
        (work / "xml" / f"{pid}.xml").write_bytes(xml)
        (work / "pdf" / f"{pid}.pdf").write_bytes(pdf)
        rec.update(keep=True, title=meta.get("title"), citation=meta.get("citation"), lang=lang, publisher=publisher,
                   pmid=meta.get("pmid"), doi=meta.get("doi"), pdfSha256=hashlib.sha256(pdf).hexdigest())
        jc[journal] += 1
        print(f"+ {pid} {label} [{journal} {year}] kept={kept()} probed={idx['probed']}", flush=True)
        if kept() % 10 == 0:
            save()
    save()


EPMC = "https://www.ebi.ac.uk/europepmc/webservices/rest/search"
LANGS = ("spa", "por", "fre", "ger", "ita", "rus")


def discover_lang(work: Path, per_cell: int = 20) -> None:
    """Candidate ids for the non-English pass from the Europe PMC search API (id discovery only: 1 request / 2 s, generic UA;
    all content still comes from the AWS bucket). Cells = language x year, CC-BY articles with open access."""
    import urllib.parse
    cands: dict[str, dict] = {}
    for lang in LANGS:
        for year in range(2016, 2027):
            q = f'(LANG:{lang}) AND OPEN_ACCESS:y AND LICENSE:"cc by" AND (FIRST_PDATE:[{year}-01-01 TO {year}-12-31])'
            url = EPMC + "?" + urllib.parse.urlencode({"query": q, "format": "json", "pageSize": per_cell, "resultType": "core"})
            raw = get(url)
            if not raw:
                continue
            try:
                res = json.loads(raw)["resultList"]["result"]
            except (ValueError, KeyError):
                continue
            for r in res:
                if r.get("pmcid"):
                    cands[r["pmcid"]] = {"lang": lang, "journal": ((r.get("journalInfo") or {}).get("journal") or {}).get("title"),
                                         "year": r.get("pubYear")}
    (work / "lang-candidates.json").write_text(json.dumps(cands, indent=0))
    print(len(cands), "candidates", Counter(v["lang"] for v in cands.values()))


def fetch_lang(work: Path, want: int, seed: int, journal_cap: int) -> None:
    """Non-English pass over `lang-candidates.json` (see discover_lang): same checks as `fetch` (bucket JSON prefilter, per-article
    licence from the JATS, PDF present) plus xml:lang != en. At most 5 per journal. Own index file; `merge` folds it into index.json."""
    cands = json.loads((work / "lang-candidates.json").read_text())
    idxp = work / "index-lang.json"
    idx = json.loads(idxp.read_text()) if idxp.is_file() else {"probed": 0, "docs": {}}
    main_idx = json.loads((work / "index.json").read_text())["docs"] if (work / "index.json").is_file() else {}
    order = sorted(cands, key=lambda k: hashlib.sha256((str(seed) + k).encode()).hexdigest())
    kept = lambda: sum(1 for v in idx["docs"].values() if v.get("keep"))  # noqa: E731
    jc: Counter[str] = Counter()
    for pm in order:
        if kept() >= want:
            break
        pid = f"{pm}.1"
        if pid in idx["docs"] or pid in main_idx:
            continue
        idx["probed"] += 1
        js = get(f"{BASE}/{pid}/{pid}.json")
        if not js:
            continue
        meta = json.loads(js)
        journal, year = journal_year(meta.get("citation"))
        rec = {"license_code": meta.get("license_code"), "journal": journal, "year": year, "keep": False}
        idx["docs"][pid] = rec
        if meta.get("license_code") not in PREFILTER or meta.get("is_manuscript") or meta.get("is_historical_ocr") \
                or meta.get("is_retracted") or not meta.get("pdf_url") or jc[journal] >= min(5, journal_cap):
            continue
        xml = get(f"{BASE}/{pid}/{pid}.xml")
        if not xml or len(xml) > MAX_PDF:
            continue
        lang, publisher = xml_lang_publisher(xml)
        if lang == "en":
            rec["reason"] = "lang_en"
            continue
        perm = re.search(rb"<permissions>.*?</permissions>", xml, re.S)
        urls = [m.decode() for m in CC_URL.findall(perm.group(0) if perm else xml[:300_000])]
        label, reason = classify_pmc_license(urls)
        rec.update(licenseUrl=urls[0] if urls else None, license=label, reason=reason)
        if not label:
            continue
        pdf = get(f"{BASE}/{pid}/{pid}.pdf")
        if not pdf or len(pdf) > MAX_PDF or not pdf.startswith(b"%PDF"):
            rec["reason"] = "no_pdf"
            continue
        (work / "xml" / f"{pid}.xml").write_bytes(xml)
        (work / "pdf" / f"{pid}.pdf").write_bytes(pdf)
        rec.update(keep=True, title=meta.get("title"), citation=meta.get("citation"), lang=lang, publisher=publisher,
                   pmid=meta.get("pmid"), doi=meta.get("doi"), pdfSha256=hashlib.sha256(pdf).hexdigest())
        jc[journal] += 1
        print(f"+ {pid} {label} lang={lang} [{journal} {year}] kept={kept()} probed={idx['probed']}", flush=True)
        idxp.write_text(json.dumps(idx, indent=0))
    idxp.write_text(json.dumps(idx, indent=0))


def merge(work: Path) -> None:
    """Fold index-lang.json into index.json (disjoint ids); run after both fetchers have stopped."""
    main_p, lang_p = work / "index.json", work / "index-lang.json"
    idx = json.loads(main_p.read_text())
    if lang_p.is_file():
        for k, v in json.loads(lang_p.read_text())["docs"].items():
            idx["docs"].setdefault(k, v)
    main_p.write_text(json.dumps(idx, indent=0))
    print(sum(1 for v in idx["docs"].values() if v.get("keep")), "kept after merge")


# ---------------------------------------------------------------- JATS -> ParsedPaper
def _tag(e: ET.Element) -> str:
    return e.tag.split("}")[-1]


_SKIP = {"xref", "inline-formula", "disp-formula", "math", "alternatives", "tex-math", "sup-xref", "inline-graphic", "graphic",
         "label"}


def etext(el: ET.Element, extra_skip: frozenset[str] = frozenset()) -> str:
    out: list[str] = []

    def rec(e: ET.Element) -> None:
        t = _tag(e)
        if t in _SKIP or t in extra_skip:
            if e.tail:
                out.append(e.tail)
            return
        if t in ("p", "title", "label", "list-item", "td", "th", "tr", "sec", "caption"):
            out.append(" ")
        if e.text:
            out.append(e.text)
        for c in e:
            rec(c)
        if e.tail:
            out.append(e.tail)

    if el.text:
        out.append(el.text)
    for c in el:
        rec(c)
    return normalize_a11y_text(" ".join("".join(out).split()))


def parse_jats(path: Path) -> tuple[ParsedPaper, dict]:
    root = ET.parse(path).getroot()
    blocks: list[SourceBlock] = []
    footnotes: list[str] = []
    captions: list[str] = []
    stats = {"secs": 0, "secsLabeled": 0, "depthHist": Counter(), "formulaAlt": 0}
    lc = [0]

    def add_p(text: str, cmd: str) -> None:
        if len(compact_text(text)) >= 3:
            blocks.append(SourceBlock(kind="paragraph", text=text, role="body", source_cmd=cmd))

    meta = root.find(".//front/article-meta")
    title_el = root.find(".//front/article-meta/title-group/article-title")
    title = etext(title_el) if title_el is not None else ""
    if title:
        blocks.append(SourceBlock(kind="paragraph", text=title, role="h1", is_title=True, source_cmd="article-title"))
    for st in root.findall(".//front/article-meta/title-group/subtitle"):
        add_p(etext(st), "subtitle")
    authors = []
    for c in root.findall(".//front/article-meta/contrib-group/contrib/name"):
        authors.append(" ".join((x.text or "") for x in c))
    if authors:
        add_p(normalize_a11y_text(" ".join(authors)), "author")
    for aff in root.findall(".//front/article-meta//aff"):
        add_p(etext(aff), "aff")
    abstract = ""
    if meta is not None:
        for ab in list(meta.findall("abstract")) + list(meta.findall("trans-abstract")):
            t = etext(ab)
            abstract = abstract or t
            add_p(t, "abstract")
        for kg in meta.findall("kwd-group"):
            add_p(etext(kg), "keywords")

    def caption_of(el: ET.Element, prefix: str) -> None:
        cap = el.find("caption")
        lab = el.find("label")
        if cap is None:
            return
        t = etext(cap)
        if not t:
            return
        if lab is not None and etext(lab):
            t = f"{etext(lab)} {t}"
        elif not re.match(r"^(figure|table|fig\.?)\b", t, re.I):
            t = f"{prefix} {t}"
        t = normalize_a11y_text(t)
        captions.append(t)
        blocks.append(SourceBlock(kind="paragraph", text=t, role="caption", source_cmd="caption"))

    def table(el: ET.Element) -> None:
        cells = []
        for r, tr in enumerate(el.iter("tr")):
            c = 0
            for td in tr:
                if _tag(td) not in ("td", "th"):
                    continue
                cells.append({"row": r, "col": c, "text": etext(td), "isHeader": _tag(td) == "th" or r == 0})
                c += int(td.get("colspan") or 1) if (td.get("colspan") or "1").isdigit() else 1
        cells = [x for x in cells if x["text"]]
        if cells:
            blocks.append(SourceBlock(kind="table", text=normalize_a11y_text(" ".join(x["text"] for x in cells)),
                                      role="table_cell", cells=cells, source_cmd="table"))
        for fn in el.iter("fn"):
            x = etext(fn)
            if x:
                footnotes.append(x)

    def list_block(el: ET.Element) -> None:
        lc[0] += 1
        ordered = el.get("list-type") in ("order", "alpha-lower", "alpha-upper", "roman-lower", "roman-upper")
        for li in el.iter("list-item"):
            x = etext(li)
            if x:
                blocks.append(SourceBlock(kind="list", text=x, role="list_item", ordered=ordered, list_id=f"list-{lc[0]}",
                                          source_cmd="list-item"))

    def heading(st: ET.Element, depth: int, labeled: bool, cmd: str) -> None:
        txt = etext(st)
        if not txt:
            return
        lvl = min(5, depth + 1)
        blocks.append(SourceBlock(kind="heading", text=txt, role=f"h{lvl + 1}", heading_level=lvl, source_cmd=cmd))
        stats["secs"] += 1
        stats["secsLabeled"] += int(labeled)
        stats["depthHist"][lvl] += 1

    def walk(el: ET.Element, depth: int) -> None:
        for ch in el:
            t = _tag(ch)
            if t in ("sec", "app", "ack", "notes", "glossary", "bio"):
                st = ch.find("title")
                if st is not None:
                    heading(st, depth, ch.find("label") is not None, t)
                walk(ch, depth + 1)
            elif t == "p":
                add_p(etext(ch, frozenset({"list", "fig", "table-wrap", "fig-group", "fn-group", "disp-quote"})), "p")
                walk(ch, depth)
            elif t == "list":
                list_block(ch)
            elif t == "fig":
                caption_of(ch, "Figure")
            elif t == "table-wrap":
                caption_of(ch, "Table")
                table(ch)
            elif t in ("disp-quote", "boxed-text", "fig-group", "app-group", "table-wrap-group"):
                if t == "boxed-text":
                    st = ch.find("caption/title") if ch.find("caption/title") is not None else ch.find("title")
                    if st is not None:
                        add_p(etext(st), "boxed-title")
                walk(ch, depth)
            elif t == "def-list":
                for it in ch.iter("def-item"):
                    add_p(etext(it), "def")

    body = root.find(".//body")
    if body is not None:
        walk(body, 0)
    back = root.find(".//back")
    if back is not None:
        for ch in back:
            t = _tag(ch)
            if t in ("ack", "app-group", "notes", "sec", "glossary", "bio"):
                if t == "app-group":
                    walk(ch, 0)
                else:
                    st = ch.find("title")
                    if st is not None:
                        heading(st, 0, ch.find("label") is not None, t)
                    walk(ch, 1)
            elif t == "fn-group":
                for fn in ch.findall("fn"):
                    x = etext(fn)
                    if x:
                        footnotes.append(x)
        for rl in back.findall("ref-list"):
            st = rl.find("title")
            blocks.append(SourceBlock(kind="heading", text=etext(st) if st is not None and etext(st) else "References",
                                      role="h2", heading_level=1, source_cmd="ref-list"))
            stats["secs"] += 1
            stats["depthHist"][1] += 1
            lc[0] += 1
            for ref in rl.iter("ref"):
                src = ref.find("mixed-citation")
                if src is None:
                    src = ref.find("element-citation")
                if src is None:
                    src = ref
                x = etext(src)
                if len(compact_text(x)) >= 12:
                    blocks.append(SourceBlock(kind="list", text=x, role="list_item", ordered=True, list_id="bibliography",
                                              source_cmd="ref"))
    for fn in root.findall(".//front/article-meta/author-notes/fn"):
        x = etext(fn)
        if x:
            footnotes.append(x)
    if not any(b.kind in ("paragraph", "heading") and not b.is_title for b in blocks):
        raise ValueError("too_little_structure")
    heads = [("sec", b.text) for b in blocks if b.kind == "heading"]
    n_disp = len(root.findall(".//disp-formula"))
    stats["dispFormulas"] = n_disp
    stats["depthHist"] = dict(stats["depthHist"])
    return ParsedPaper(blocks=blocks, title=title, headings_src=heads, abstract=abstract, footnotes=footnotes, formulas=[],
                       captions=captions, documentclass="jats", twocolumn=False, math_display_count=n_disp, parse_notes=[],
                       main_file=path.name), stats


# ---------------------------------------------------------------- process
def _process_one(args: tuple[str, dict, str]) -> dict:
    from .align import align_paper
    from .export import to_a11y_ground_truth, write_gt
    from .pdf_extract import extract_lines

    pid, rec, work_s = args
    work = Path(work_s)
    cache = work / "reports" / "rows" / f"{pid}.json"
    if cache.is_file():  # resumable / incremental: a document is processed once (alignment is deterministic)
        return json.loads(cache.read_text())
    row = {"id": pid, "license": rec["license"], "journal": rec["journal"], "year": rec.get("year"), "lang": rec.get("lang"),
           "publisher": rec.get("publisher")}
    try:
        parsed, st = parse_jats(work / "xml" / f"{pid}.xml")
        lines, meta = extract_lines(work / "pdf" / f"{pid}.pdf")
        aligned, stats = align_paper(parsed, lines)
        row.update(coverage=stats["coverage"], strict=stats.get("strictCoverage"), pages=meta.get("pages"),
                   twocolumn=bool(meta.get("twocolumn")), pdfLines=stats.get("pdfLines"),
                   headings=sum(1 for b in parsed.blocks if b.kind == "heading"),
                   lists=sum(1 for b in parsed.blocks if b.kind == "list"),
                   tables=sum(1 for b in parsed.blocks if b.kind == "table"),
                   captions=len(parsed.captions), footnotes=len(parsed.footnotes), jats=st)
        ok = float(stats["coverage"]) >= 0.70 and float(stats.get("strictCoverage", 1)) >= 0.60
        row["accepted"] = ok
        if not ok:
            row["reason"] = "low_coverage"
        else:
            paper = {"id": pid, "title": rec.get("title"), "license": rec["license"], "licenseUrl": rec.get("licenseUrl")}
            write_gt(work / "gt" / f"{pid}.json", to_a11y_ground_truth(parsed, aligned, stats, paper, meta))
    except Exception as e:  # noqa: BLE001
        row.update(error=str(e)[:150], accepted=False, reason="parse_or_pdf")
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps(row))
    return row


def process(work: Path, jobs: int, journal_cap: int, manifest_out: Path | None) -> None:
    idx = json.loads((work / "index.json").read_text())
    todo = sorted((p for p, r in idx["docs"].items() if r.get("keep")), key=lambda p: hashlib.sha256(p.encode()).hexdigest())
    rows = []
    with mp.get_context("fork").Pool(jobs, maxtasksperchild=40) as pool:
        for row in pool.imap(_process_one, [(p, idx["docs"][p], str(work)) for p in todo], chunksize=1):
            rows.append(row)
            print(json.dumps({k: row.get(k) for k in ("id", "journal", "accepted", "coverage", "strict", "reason", "error")}), flush=True)
    per_j: Counter[str] = Counter()
    for r in rows:  # deterministic journal cap on ACCEPTED docs (hash order)
        if r.get("accepted"):
            if per_j[r["journal"]] >= journal_cap:
                r["accepted"], r["reason"] = False, "journal_cap"
                (work / "gt" / f"{r['id']}.json").unlink(missing_ok=True)
            else:
                per_j[r["journal"]] += 1
    (work / "reports" / "process.json").write_text(json.dumps(rows, indent=1))
    acc = [r for r in rows if r.get("accepted")]
    print(f"{len(acc)}/{len(rows)} accepted", file=sys.stderr)
    if manifest_out:
        papers = []
        for r in sorted(acc, key=lambda x: x["id"]):
            rec = idx["docs"][r["id"]]
            if rec.get("publisher") in (None, "?") or "&amp;" in str(rec.get("publisher")):
                rec["publisher"] = xml_lang_publisher((work / "xml" / f"{r['id']}.xml").read_bytes())[1]
            papers.append({
                "id": r["id"], "batch": 4, "source": "pmc", "license": rec["license"], "licenseUrl": rec.get("licenseUrl"),
                "title": rec.get("title"), "journal": rec["journal"], "publisher": rec.get("publisher"), "year": rec.get("year"),
                "lang": rec.get("lang"), "doi": rec.get("doi"), "pmid": rec.get("pmid"), "pdfSha256": rec.get("pdfSha256"),
                "pdfUrl": f"{BASE}/{r['id']}/{r['id']}.pdf", "xmlUrl": f"{BASE}/{r['id']}/{r['id']}.xml",
                "coverage": round(float(r["coverage"]), 4), "strictCoverage": round(float(r["strict"]), 4),
                "pages": r.get("pages"), "twocolumn": r.get("twocolumn")})
        manifest_out.write_text(json.dumps({"batch": 4, "source": "pmc", "bucket": "pmc-oa-opendata", "papers": papers}, indent=0) + "\n")
        print(f"manifest fragment -> {manifest_out}", file=sys.stderr)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["fetch", "discover-lang", "fetch-lang", "merge", "process"])
    ap.add_argument("--work-dir", type=Path, required=True)
    ap.add_argument("--want", type=int, default=850)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--journal-cap", type=int, default=15)
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--manifest-out", type=Path)
    a = ap.parse_args()
    a.work_dir.mkdir(parents=True, exist_ok=True)
    if a.cmd == "fetch":
        fetch(a.work_dir, a.want, a.seed, a.journal_cap)
    elif a.cmd == "discover-lang":
        discover_lang(a.work_dir)
    elif a.cmd == "fetch-lang":
        fetch_lang(a.work_dir, a.want, a.seed, a.journal_cap)
    elif a.cmd == "merge":
        merge(a.work_dir)
    else:
        process(a.work_dir, a.jobs, a.journal_cap, a.manifest_out)


if __name__ == "__main__":
    main()
