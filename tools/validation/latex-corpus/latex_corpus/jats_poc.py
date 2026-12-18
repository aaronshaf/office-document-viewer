"""Proof of concept: PMC Open Access (AWS open-data bucket) PDFs + JATS XML -> line-role GT, same aligner as arXiv.

  python -m latex_corpus.jats_poc fetch   OUT [--want 40]   random PMC ids, CC-BY-4.0 / CC-BY-SA / CC0 only (license URL
                                                              in the JATS <license>), publisher PDF + XML (never committed)
  python -m latex_corpus.jats_poc process OUT               JATS -> ParsedPaper -> align_paper -> gt/<id>.json + report

Labels come from the article XML (title, sec/title depth, p, list, table-wrap, caption, fn, ref-list); the PDF is the
publisher's typesetting. Politeness: generic UA, >= 1.5 s between requests (S3 bucket, not arXiv).
"""
from __future__ import annotations

import argparse
import json
import random
import re
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

from .align import align_paper
from .config import classify_license_url
from .export import to_a11y_ground_truth, write_gt
from .pdf_extract import extract_lines
from .tex_parse import ParsedPaper, SourceBlock, compact_text, normalize_a11y_text

BASE = "https://pmc-oa-opendata.s3.amazonaws.com"
UA = "document-structure-research-client/1.0 (polite; research)"
_last = [0.0]


def get(url: str, retries: int = 3) -> bytes | None:
    for k in range(retries):
        w = 1.5 - (time.time() - _last[0])
        if w > 0:
            time.sleep(w)
        _last[0] = time.time()
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=90) as r:
                return r.read(60_000_000)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            time.sleep(4 * (k + 1))
        except Exception:  # noqa: BLE001
            time.sleep(4 * (k + 1))
    return None


def fetch(out: Path, want: int) -> None:
    for d in ("pdf", "xml", "json", "gt", "reports"):
        (out / d).mkdir(parents=True, exist_ok=True)
    idxp = out / "index.json"
    idx = json.loads(idxp.read_text()) if idxp.is_file() else {"scanned": 0, "docs": {}}
    rnd = random.Random(5)
    kept = lambda: sum(1 for v in idx["docs"].values() if v["keep"])  # noqa: E731
    while kept() < want and idx["scanned"] < want * 25:
        n = rnd.randint(8_000_000, 12_500_000)  # 2022-2025 era articles: modern JATS, publisher PDFs
        pid = f"PMC{n}.1"
        idx["scanned"] += 1
        if pid in idx["docs"]:
            continue
        js = get(f"{BASE}/{pid}/{pid}.json")
        if not js:
            continue
        meta = json.loads(js)
        rec = {"license_code": meta.get("license_code"), "keep": False}
        idx["docs"][pid] = rec
        if meta.get("license_code") not in ("CC BY", "CC BY-SA", "CC0"):
            continue
        xml = get(f"{BASE}/{pid}/{pid}.xml")
        if not xml:
            continue
        m = re.search(rb'href="(https?://creativecommons\.org/(?:licenses|publicdomain)/[^"]+)"', xml) or \
            re.search(rb">(https?://creativecommons\.org/(?:licenses|publicdomain)/[^<]+)<", xml)
        label, reason = classify_license_url(m.group(1).decode() if m else None)
        rec.update(licenseUrl=m.group(1).decode() if m else None, license=label, reason=reason)
        if not label:
            continue
        pdf = get(f"{BASE}/{pid}/{pid}.pdf")
        if not pdf or not pdf.startswith(b"%PDF"):
            continue
        (out / "xml" / f"{pid}.xml").write_bytes(xml)
        (out / "pdf" / f"{pid}.pdf").write_bytes(pdf)
        rec.update(keep=True, title=meta.get("title"), citation=meta.get("citation"))
        print(f"+ {pid} {label} {rec['citation']} kept={kept()} scanned={idx['scanned']}", flush=True)
        idxp.write_text(json.dumps(idx, indent=1))
    idxp.write_text(json.dumps(idx, indent=1))


# ---------------------------------------------------------------- JATS -> ParsedPaper
SKIP_TAGS = {"xref", "inline-formula", "disp-formula", "label", "fig", "table-wrap", "fn", "supplementary-material",
             "ext-link-skip"}


def etext(el: ET.Element, skip: set[str] = frozenset({"xref", "inline-formula", "mml:math", "sup-xref"})) -> str:
    out: list[str] = []

    def rec(e: ET.Element) -> None:
        tag = e.tag.split("}")[-1]
        if tag in skip or tag == "math":
            if e.tail:
                out.append(e.tail)
            return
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


def parse_jats(path: Path) -> ParsedPaper:
    root = ET.parse(path).getroot()
    tagn = lambda e: e.tag.split("}")[-1]  # noqa: E731
    blocks: list[SourceBlock] = []
    footnotes: list[str] = []
    captions: list[str] = []
    lc = [0]
    title_el = root.find(".//front/article-meta/title-group/article-title")
    title = etext(title_el) if title_el is not None else ""
    if title:
        blocks.append(SourceBlock(kind="paragraph", text=title, role="h1", is_title=True, source_cmd="article-title"))
    authors = []
    for c in root.findall(".//front/article-meta/contrib-group/contrib/name"):
        authors.append(" ".join(x.text or "" for x in c))
    if authors:
        blocks.append(SourceBlock(kind="paragraph", text=normalize_a11y_text(" ".join(authors)), role="body", source_cmd="author"))
    ab = root.find(".//front/article-meta/abstract")
    abstract = ""
    if ab is not None:
        for sec_t in ab.iter():
            pass
        abstract = etext(ab)
        if abstract:
            blocks.append(SourceBlock(kind="paragraph", text=abstract, role="body", source_cmd="abstract"))

    def caption_of(el: ET.Element, prefix: str) -> None:
        cap = el.find("caption")
        lab = el.find("label")
        if cap is not None:
            t = etext(cap)
            if lab is not None and (lab.text or "").strip():
                t = f"{lab.text.strip()} {t}"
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
                if tagn(td) not in ("td", "th"):
                    continue
                cells.append({"row": r, "col": c, "text": etext(td), "isHeader": tagn(td) == "th" or r == 0})
                c += int(td.get("colspan") or 1)
        cells = [x for x in cells if x["text"]]
        if cells:
            blocks.append(SourceBlock(kind="table", text=normalize_a11y_text(" ".join(x["text"] for x in cells)),
                                      role="table_cell", cells=cells, source_cmd="table"))

    def walk(el: ET.Element, depth: int) -> None:
        for ch in el:
            t = tagn(ch)
            if t == "sec":
                st = ch.find("title")
                if st is not None and etext(st):
                    lvl = min(5, depth + 1)
                    blocks.append(SourceBlock(kind="heading", text=etext(st), role=f"h{min(6, lvl + 1)}", heading_level=lvl,
                                              source_cmd="sec"))
                walk(ch, depth + 1)
            elif t == "p":
                x = etext(ch)
                if len(compact_text(x)) >= 3:
                    blocks.append(SourceBlock(kind="paragraph", text=x, role="body", source_cmd="p"))
                for sub in ch:  # lists / figs / tables nested in <p>
                    st = tagn(sub)
                    if st in ("list", "fig", "table-wrap", "fn-group"):
                        walk(ch, depth)
                        break
            elif t == "list":
                lc[0] += 1
                ordered = ch.get("list-type") in ("order", "alpha-lower", "alpha-upper", "roman-lower", "roman-upper")
                for li in ch.iter("list-item"):
                    x = etext(li)
                    if x:
                        blocks.append(SourceBlock(kind="list", text=x, role="list_item", ordered=ordered,
                                                  list_id=f"list-{lc[0]}", source_cmd="list-item"))
            elif t == "fig":
                caption_of(ch, "Figure")
            elif t == "table-wrap":
                caption_of(ch, "Table")
                table(ch)
            elif t in ("disp-quote", "boxed-text", "fig-group"):
                walk(ch, depth)

    body = root.find(".//body")
    if body is not None:
        walk(body, 0)
    for fn in root.findall(".//fn-group/fn") + root.findall(".//table-wrap-foot/fn"):
        x = etext(fn)
        if x:
            footnotes.append(x)
    refs = root.findall(".//back/ref-list/ref")
    if refs:
        blocks.append(SourceBlock(kind="heading", text="References", role="h2", heading_level=1, source_cmd="ref-list"))
        lc[0] += 1
        for ref in refs:
            x = etext(ref.find("mixed-citation") if ref.find("mixed-citation") is not None else
                      (ref.find("element-citation") if ref.find("element-citation") is not None else ref))
            if len(compact_text(x)) >= 12:
                blocks.append(SourceBlock(kind="list", text=x, role="list_item", ordered=True, list_id="bibliography",
                                          source_cmd="ref"))
    if not any(b.kind in ("paragraph", "heading") and not b.is_title for b in blocks):
        raise ValueError("too_little_structure")
    heads = [("sec", b.text) for b in blocks if b.kind == "heading"]
    return ParsedPaper(blocks=blocks, title=title, headings_src=heads, abstract=abstract, footnotes=footnotes, formulas=[],
                       captions=captions, documentclass="jats", twocolumn=False, math_display_count=len(root.findall(".//disp-formula")),
                       parse_notes=[], main_file=path.name)


def process(out: Path) -> None:
    idx = json.loads((out / "index.json").read_text())
    rows = []
    for pid, rec in idx["docs"].items():
        if not rec.get("keep"):
            continue
        row = {"id": pid, "license": rec["license"]}
        try:
            parsed = parse_jats(out / "xml" / f"{pid}.xml")
            lines, meta = extract_lines(out / "pdf" / f"{pid}.pdf")
            aligned, stats = align_paper(parsed, lines)
            row.update(coverage=stats["coverage"], strict=stats.get("strictCoverage"), pages=meta.get("pages"),
                       twocolumn=bool(meta.get("twocolumn")), headings=sum(1 for b in parsed.blocks if b.kind == "heading"),
                       lists=sum(1 for b in parsed.blocks if b.kind == "list"), tables=sum(1 for b in parsed.blocks if b.kind == "table"),
                       pdfLines=stats.get("pdfLines"))
            ok = float(stats["coverage"]) >= 0.70 and float(stats.get("strictCoverage", 1)) >= 0.60
            row["accepted"] = ok
            if ok:
                paper = {"id": pid, "title": rec.get("title"), "license": rec["license"], "licenseUrl": rec.get("licenseUrl")}
                doc = to_a11y_ground_truth(parsed, aligned, stats, paper, meta)
                write_gt(out / "gt" / f"{pid}.json", doc)
        except Exception as e:  # noqa: BLE001
            row.update(error=str(e)[:150], accepted=False)
        rows.append(row)
        print(json.dumps(row), flush=True)
    (out / "reports" / "poc.json").write_text(json.dumps(rows, indent=1))
    acc = [r for r in rows if r.get("accepted")]
    print(f"{len(acc)}/{len(rows)} accepted", file=sys.stderr)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["fetch", "process"])
    ap.add_argument("out", type=Path)
    ap.add_argument("--want", type=int, default=40)
    a = ap.parse_args()
    (fetch if a.cmd == "fetch" else lambda o, _w=0: process(o))(a.out, a.want) if a.cmd == "fetch" else process(a.out)


if __name__ == "__main__":
    main()
