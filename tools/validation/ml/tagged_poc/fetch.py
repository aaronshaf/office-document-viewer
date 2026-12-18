#!/usr/bin/env python3
"""POC fetcher for tagged-PDF sources (GAO and Europe PMC rendering answered 403 to generic clients, so only Zenodo is kept; for PMC use latex_corpus/jats_poc.py) (stdlib + poppler `pdfinfo`). Data goes to OUT (never committed).

  fetch.py zenodo OUT [--want 30]   CC-BY-4.0 Zenodo article PDFs, keep only those with /StructTreeRoot (Tagged: yes)

Generic UA, >= 2 s between requests. Writes OUT/pdf/<id>.pdf and OUT/index.json (id, url, license, pages, tagged, scanned).
"""
import argparse, json, re, subprocess, sys, time, urllib.parse, urllib.request
from pathlib import Path

UA = "document-structure-research-client/1.0 (polite; research)"
_last = [0.0]


def get(url, binary=False, retries=3):
    for k in range(retries):
        wait = 2.0 - (time.time() - _last[0])
        if wait > 0:
            time.sleep(wait)
        _last[0] = time.time()
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=60) as r:
                data = r.read(40_000_000)
            return data if binary else data.decode("utf-8", "replace")
        except Exception as e:  # noqa: BLE001
            print("  retry", url[:80], e, file=sys.stderr)
            time.sleep(5 * (k + 1))
    return None


def pdfinfo(p):
    r = subprocess.run(["pdfinfo", str(p)], capture_output=True, text=True)
    tagged = re.search(r"^Tagged:\s+yes", r.stdout, re.M) is not None
    m = re.search(r"^Pages:\s+(\d+)", r.stdout, re.M)
    return tagged, int(m.group(1)) if m else 0


def save(out, idx):
    (out / "index.json").write_text(json.dumps(idx, indent=1))


def run(src, out, want):
    out = Path(out)
    (out / "pdf").mkdir(parents=True, exist_ok=True)
    idx = json.loads((out / "index.json").read_text()) if (out / "index.json").is_file() else {"scanned": 0, "docs": {}}
    kept = lambda: sum(1 for d in idx["docs"].values() if d["keep"])  # noqa: E731
    if src == "zenodo":
        import random
        pages_order = random.Random(7).sample(range(1, 400), 120)  # spread over many uploaders, not one series
        step = idx.get("step", 0)
        while kept() < want and step < len(pages_order):
            page = pages_order[step]
            q = urllib.parse.urlencode({"q": "metadata.rights.id:cc-by-4.0", "size": 25, "page": page, "file_type": "pdf",
                                        "type": "publication", "subtype": "article", "sort": "mostrecent"})
            js = json.loads(get("https://zenodo.org/api/records?" + q) or "{}")
            for h in js.get("hits", {}).get("hits", []):
                did = f"zenodo-{h['id']}"
                f = next((f for f in h["files"] if f["key"].lower().endswith(".pdf") and f["size"] < 12_000_000), None)
                if not f or did in idx["docs"] or (h["metadata"].get("license") or {}).get("id") != "cc-by-4.0":
                    continue
                data = get(f["links"]["self"], binary=True)
                idx["scanned"] += 1
                if not data or not data.startswith(b"%PDF"):
                    continue
                p = out / "pdf" / f"{did}.pdf"
                p.write_bytes(data)
                tagged, pages = pdfinfo(p)
                keep = tagged and 2 <= pages <= 80
                if not keep:
                    p.unlink()
                idx["docs"][did] = {"url": f"https://zenodo.org/records/{h['id']}", "license": "CC-BY-4.0", "pages": pages,
                                    "tagged": tagged, "keep": keep}
                print(did, "tagged" if tagged else "untagged", pages, f"kept={kept()} scanned={idx['scanned']}", flush=True)
                save(out, idx)
                if kept() >= want:
                    break
            step += 1
            idx["step"] = step
            save(out, idx)
    save(out, idx)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("src", choices=["zenodo"])
    ap.add_argument("out")
    ap.add_argument("--want", type=int, default=30)
    a = ap.parse_args()
    run(a.src, a.out, a.want)
