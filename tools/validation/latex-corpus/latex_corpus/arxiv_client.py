"""Polite arXiv fetch: search API, abs-page license, PDF + e-print tarball."""

from __future__ import annotations

import hashlib
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

from .config import (
    ARXIV_ABS,
    ARXIV_API,
    ARXIV_PDF,
    ARXIV_SRC,
    MIN_REQUEST_INTERVAL_S,
    SEARCH_PLAN,
    USER_AGENT,
    classify_license_url,
    work_paths,
)

ATOM = "{http://www.w3.org/2005/Atom}"
ARXIV_NS = "{http://arxiv.org/schemas/atom}"

_last_request = 0.0


class ArxivError(RuntimeError):
    pass


def _wait() -> None:
    global _last_request
    now = time.monotonic()
    gap = MIN_REQUEST_INTERVAL_S - (now - _last_request)
    if gap > 0:
        time.sleep(gap)
    _last_request = time.monotonic()


_RETRYABLE_HTTP = {403, 406, 408, 409, 429, 500, 502, 503, 504}


def _cached_ok(dest: Path) -> bytes | None:
    if not dest.is_file() or dest.stat().st_size < 64:
        return None
    data = dest.read_bytes()
    if dest.suffix == ".pdf":
        if not data.startswith(b"%PDF"):
            dest.unlink(missing_ok=True)
            return None
        return data
    # HTML error pages accidentally saved as e-print binaries
    if dest.suffix in {".bin", ".gz", ".tar"}:
        head = data[:200].lstrip().lower()
        if head.startswith(b"<!doctype") or head.startswith(b"<html"):
            dest.unlink(missing_ok=True)
            return None
    return data


def http_get(url: str, dest: Path | None = None, retries: int = 4, accept: str = "*/*") -> bytes:
    """GET with rate limit, retries, and optional file cache."""
    if dest is not None:
        cached = _cached_ok(dest)
        if cached is not None:
            return cached
    last_err: Exception | None = None
    for attempt in range(retries):
        _wait()
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": accept,
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = resp.read()
                if dest is not None:
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    tmp = dest.with_suffix(dest.suffix + ".part")
                    tmp.write_bytes(data)
                    tmp.replace(dest)
                    checked = _cached_ok(dest)
                    if checked is None:
                        raise ArxivError(f"non-payload response from {url}")
                    return checked
                return data
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code in _RETRYABLE_HTTP:
                time.sleep(min(12, 2.5 * (attempt + 1)))
                continue
            if e.code == 404:
                raise ArxivError(f"404 {url}") from e
            raise ArxivError(f"HTTP {e.code} {url}") from e
        except (urllib.error.URLError, TimeoutError, OSError, ArxivError) as e:
            last_err = e
            time.sleep(min(12, 2.5 * (attempt + 1)))
    raise ArxivError(f"failed GET {url}: {last_err}") from last_err


def _text(el: ET.Element | None) -> str:
    if el is None or el.text is None:
        return ""
    return re.sub(r"\s+", " ", el.text).strip()


def parse_atom_feed(xml_bytes: bytes) -> tuple[int, list[dict[str, Any]]]:
    root = ET.fromstring(xml_bytes)
    total_el = root.find("{http://a9.com/-/spec/opensearch/1.1/}totalResults")
    total = int(_text(total_el) or "0")
    papers: list[dict[str, Any]] = []
    for entry in root.findall(f"{ATOM}entry"):
        id_url = _text(entry.find(f"{ATOM}id"))
        m = re.search(r"arxiv\.org/abs/([^v/\s]+)(?:v\d+)?", id_url)
        if not m:
            continue
        arxiv_id = m.group(1)
        cats = [c.attrib.get("term", "") for c in entry.findall(f"{ATOM}category")]
        primary = _text(entry.find(f"{ARXIV_NS}primary_category"))
        if not primary:
            pc = entry.find(f"{ARXIV_NS}primary_category")
            primary = (pc.attrib.get("term") if pc is not None else "") or (cats[0] if cats else "")
        license_url = None
        for link in entry.findall(f"{ATOM}link"):
            if link.attrib.get("rel") == "license":
                license_url = link.attrib.get("href")
        lic_el = entry.find(f"{ARXIV_NS}license")
        if lic_el is not None:
            license_url = lic_el.attrib.get("href") or _text(lic_el) or license_url
        papers.append(
            {
                "id": arxiv_id,
                "title": _text(entry.find(f"{ATOM}title")),
                "published": _text(entry.find(f"{ATOM}published")),
                "categories": cats,
                "primaryCategory": primary,
                "comment": _text(entry.find(f"{ARXIV_NS}comment")),
                "summary": _text(entry.find(f"{ATOM}summary"))[:500],
                "apiLicenseUrl": license_url,
                "pdfUrl": f"https://arxiv.org/pdf/{arxiv_id}.pdf",
                "srcUrl": f"https://arxiv.org/e-print/{arxiv_id}",
                "absUrl": f"https://arxiv.org/abs/{arxiv_id}",
            }
        )
    return total, papers


def search_arxiv(query: str, start: int, max_results: int, cache_dir: Path) -> tuple[int, list[dict[str, Any]]]:
    params = {
        "search_query": query,
        "start": str(start),
        "max_results": str(max_results),
        "sortBy": "submittedDate",
        "sortOrder": "descending",
    }
    url = ARXIV_API + "?" + urllib.parse.urlencode(params)
    key = hashlib.sha256(url.encode()).hexdigest()[:24]
    cache = cache_dir / f"{key}.xml"
    data = http_get(url, dest=cache)
    return parse_atom_feed(data)


_LICENSE_HREF = re.compile(
    r'abs-license[^>]*>\s*<a\s+href="([^"]+)"',
    re.I,
)
_LICENSE_HREF_ALT = re.compile(
    r'<a\s+href="([^"]*creativecommons[^"]*|[^\"]*arxiv\.org/licenses[^\"]*)"[^>]*title="Rights',
    re.I,
)


def parse_abs_license(html: str) -> str | None:
    m = _LICENSE_HREF.search(html) or _LICENSE_HREF_ALT.search(html)
    if m:
        return m.group(1).strip()
    m = re.search(r'href="(https?://creativecommons\.org/[^"]+)"', html, re.I)
    if m:
        return m.group(1).strip()
    m = re.search(r'href="(https?://arxiv\.org/licenses/[^"]+)"', html, re.I)
    if m:
        return m.group(1).strip()
    return None


def fetch_license(arxiv_id: str, paths: dict[str, Path], api_license: str | None) -> tuple[str | None, str, str | None]:
    """Return (label, reason, license_url). Uses API field when present, else abs page."""
    if api_license:
        label, reason = classify_license_url(api_license)
        if label or reason != "rejected:unknown":
            return label, reason, api_license
    cache = paths["abs"] / f"{arxiv_id.replace('/', '_')}.html"
    html = http_get(ARXIV_ABS.format(id=arxiv_id), dest=cache).decode("utf-8", errors="replace")
    url = parse_abs_license(html)
    label, reason = classify_license_url(url)
    return label, reason, url


def build_query(cat: str, extra: str) -> str:
    extra = extra.strip()
    if extra:
        return f"cat:{cat} AND ({extra})"
    return f"cat:{cat}"


def discover_licensed(
    paths: dict[str, Path],
    target: int,
    max_licensed: int,
    log,
) -> list[dict[str, Any]]:
    """Search + license-filter until we have max_licensed allowed papers or queries exhaust."""
    selected: list[dict[str, Any]] = []
    seen: set[str] = set()
    skip_path = paths["logs"] / "license_skips.jsonl"
    disc_path = paths["logs"] / "discovered.json"
    if disc_path.is_file():
        prev = json.loads(disc_path.read_text(encoding="utf-8"))
        for p in prev.get("papers", []):
            if p["id"] not in seen:
                seen.add(p["id"])
                selected.append(p)
        log(f"resumed {len(selected)} licensed papers from {disc_path}")
        if len(selected) >= max_licensed:
            return selected[:max_licensed]

    skip_f = skip_path.open("a", encoding="utf-8")
    try:
        for spec in SEARCH_PLAN:
            if len(selected) >= max_licensed:
                break
            cat = str(spec["cat"])
            extra = str(spec["extra"])
            family = str(spec["family"])
            already = sum(1 for p in selected if p.get("searchCat") == cat)
            want = int(spec["want"])
            if already >= want:
                log(f"cat {cat}: already {already} licensed, skip search")
                continue
            if family in {"physics", "math"} and len(selected) >= 200:
                log(f"cat {cat}: skip extra {family} fill (pool {len(selected)})")
                continue
            query = build_query(cat, extra)
            start = 0
            page = 80
            got_for_cat = already
            scanned_cat = 0
            # Physics/math CC hit-rate is low; cap abs-page checks so discovery stays bounded.
            max_scan = want * 5 if family in {"physics", "math"} else want * 3
            log(f"search {query!r} (family={family}, want={want}, max_scan={max_scan})")
            empty_pages = 0
            while got_for_cat < want and scanned_cat < max_scan and len(selected) < max_licensed:
                try:
                    total, papers = search_arxiv(query, start, page, paths["api"])
                except ArxivError as e:
                    log(f"search error {e}")
                    break
                if not papers:
                    break
                new_on_page = 0
                for paper in papers:
                    if paper["id"] in seen:
                        continue
                    seen.add(paper["id"])
                    scanned_cat += 1
                    new_on_page += 1
                    if scanned_cat % 15 == 0:
                        log(f"cat {cat}: scanned {scanned_cat} kept {got_for_cat}")
                    try:
                        label, reason, lic_url = fetch_license(paper["id"], paths, paper.get("apiLicenseUrl"))
                    except ArxivError as e:
                        skip_f.write(json.dumps({"id": paper["id"], "reason": f"license_fetch:{e}"}) + "\n")
                        continue
                    paper["license"] = label
                    paper["licenseUrl"] = lic_url
                    paper["licenseReason"] = reason
                    paper["family"] = family
                    paper["searchCat"] = cat
                    if label is None:
                        skip_f.write(json.dumps({"id": paper["id"], "reason": reason, "licenseUrl": lic_url}) + "\n")
                        skip_f.flush()
                        continue
                    selected.append(paper)
                    got_for_cat += 1
                    if len(selected) % 5 == 0:
                        log(f"licensed {len(selected)}/{max_licensed} (last {paper['id']} {label} {cat})")
                        disc_path.write_text(
                            json.dumps({"papers": selected}, indent=2),
                            encoding="utf-8",
                        )
                    if got_for_cat >= want or len(selected) >= max_licensed or scanned_cat >= max_scan:
                        break
                if new_on_page == 0:
                    empty_pages += 1
                    log(f"cat {cat}: page start={start} all already seen ({empty_pages} empty)")
                    if empty_pages >= 2:
                        break
                else:
                    empty_pages = 0
                start += len(papers)
                if start >= total:
                    break
            log(f"cat {cat}: kept {got_for_cat} licensed (pool {len(selected)})")
            disc_path.write_text(json.dumps({"papers": selected}, indent=2), encoding="utf-8")
    finally:
        skip_f.close()
    log(f"discovery done: {len(selected)} licensed papers")
    return selected[:max_licensed]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _first_ok(urls: list[str], dest: Path, accept: str = "*/*") -> bytes:
    errors: list[str] = []
    for url in urls:
        try:
            return http_get(url, dest=dest, accept=accept)
        except ArxivError as e:
            errors.append(str(e))
            if dest.is_file():
                dest.unlink(missing_ok=True)
    raise ArxivError(" | ".join(errors[:4]))


def download_paper(paper: dict[str, Any], paths: dict[str, Path], log) -> dict[str, Any]:
    aid = paper["id"]
    safe = aid.replace("/", "_")
    pdf_path = paths["pdf"] / f"{safe}.pdf"
    src_path = paths["src"] / f"{safe}.bin"
    pdf_urls = [
        ARXIV_PDF.format(id=aid),
        f"https://export.arxiv.org/pdf/{aid}",
        f"https://arxiv.org/pdf/{aid}.pdf",
        f"https://arxiv.org/pdf/{aid}",
    ]
    src_urls = [
        ARXIV_SRC.format(id=aid),
        f"https://arxiv.org/e-print/{aid}",
        f"https://export.arxiv.org/src/{aid}",
        f"https://arxiv.org/src/{aid}",
    ]
    try:
        _first_ok(pdf_urls, pdf_path, accept="application/pdf,*/*")
        _first_ok(src_urls, src_path, accept="application/gzip,application/x-tar,application/octet-stream,*/*")
    except ArxivError as e:
        paper["downloadError"] = str(e)
        log(f"download fail {aid}: {e}")
        return paper
    paper["pdfPath"] = str(pdf_path)
    paper["srcPath"] = str(src_path)
    paper["pdfSha256"] = sha256_file(pdf_path)
    paper["srcSha256"] = sha256_file(src_path)
    paper["pdfBytes"] = pdf_path.stat().st_size
    paper["srcBytes"] = src_path.stat().st_size
    return paper


def unpack_source(src_path: Path, dest_dir: Path) -> str:
    """Unpack arXiv e-print (tar.gz, gzipped tex, or PDF-only). Returns kind."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    marker = dest_dir / ".unpacked"
    if marker.is_file():
        return marker.read_text(encoding="utf-8").strip()
    data = src_path.read_bytes()
    kind = "unknown"
    if data[:5] == b"%PDF-":
        (dest_dir / "source.pdf").write_bytes(data)
        kind = "pdf-only"
    else:
        import gzip
        import io
        import tarfile

        payload = data
        if data[:2] == b"\x1f\x8b":
            try:
                uncompressed = gzip.decompress(data)
                payload = uncompressed
            except OSError:
                payload = data
        bio = io.BytesIO(payload)
        if tarfile.is_tarfile(bio):
            bio.seek(0)
            with tarfile.open(fileobj=bio, mode="r:*") as tf:
                def safe(members):
                    for m in members:
                        name = m.name.replace("\\", "/")
                        if name.startswith("/") or ".." in Path(name).parts:
                            continue
                        yield m

                try:
                    tf.extractall(dest_dir, members=safe(tf), filter="data")
                except TypeError:
                    tf.extractall(dest_dir, members=safe(tf))
            kind = "tar"
        else:
            # single .tex (possibly after gunzip)
            text_name = "main.tex"
            (dest_dir / text_name).write_bytes(payload)
            kind = "tex"
    marker.write_text(kind + "\n", encoding="utf-8")
    return kind


def fetch_corpus(work_dir: Path | None, target: int, max_licensed: int, log) -> list[dict[str, Any]]:
    paths = work_paths(work_dir)
    papers = discover_licensed(paths, target=target, max_licensed=max_licensed, log=log)
    fetched_log = paths["logs"] / "fetched.json"
    out: list[dict[str, Any]] = []
    if fetched_log.is_file():
        existing = {p["id"]: p for p in json.loads(fetched_log.read_text(encoding="utf-8")).get("papers", [])}
    else:
        existing = {}
    for i, paper in enumerate(papers):
        aid = paper["id"]
        safe = aid.replace("/", "_")
        disk_pdf = paths["pdf"] / f"{safe}.pdf"
        disk_src = paths["src"] / f"{safe}.bin"
        prev = existing.get(aid)
        if prev and prev.get("pdfSha256") and prev.get("srcPath"):
            src = Path(prev["srcPath"])
            pdf = Path(prev["pdfPath"])
            if src.is_file() and pdf.is_file():
                out.append(prev)
                continue
        if _cached_ok(disk_pdf) and _cached_ok(disk_src):
            paper["pdfPath"] = str(disk_pdf)
            paper["srcPath"] = str(disk_src)
            paper["pdfSha256"] = sha256_file(disk_pdf)
            paper["srcSha256"] = sha256_file(disk_src)
            paper["pdfBytes"] = disk_pdf.stat().st_size
            paper["srcBytes"] = disk_src.stat().st_size
            try:
                kind = unpack_source(disk_src, paths["unpacked"] / safe)
                paper["srcKind"] = kind
                if kind == "pdf-only":
                    paper["skip"] = "pdf-only-source"
            except Exception as e:
                paper["skip"] = f"unpack:{e}"
            out.append(paper)
            continue
        log(f"download {i + 1}/{len(papers)} {aid}")
        try:
            paper = download_paper(paper, paths, log)
            if paper.get("srcPath"):
                kind = unpack_source(Path(paper["srcPath"]), paths["unpacked"] / safe)
                paper["srcKind"] = kind
                if kind == "pdf-only":
                    paper["skip"] = "pdf-only-source"
        except Exception as e:
            paper["downloadError"] = str(e)
            log(f"download fail {aid}: {e}")
        out.append(paper)
        if (i + 1) % 5 == 0:
            fetched_log.write_text(json.dumps({"papers": out}, indent=2), encoding="utf-8")
    fetched_log.write_text(json.dumps({"papers": out}, indent=2), encoding="utf-8")
    return out
