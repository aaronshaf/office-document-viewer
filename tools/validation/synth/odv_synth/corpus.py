"""Permissively licensed sentence pool (Project Gutenberg / builtin PD). Never lorem ipsum."""

from __future__ import annotations

import os
import re
import urllib.request
from pathlib import Path

# Public-domain fallback so unit tests do not need a network or cache.
_BUILTIN = """
When in the Course of human events it becomes necessary for one people to
dissolve the political bands which have connected them with another and to
assume among the powers of the earth the separate and equal station to which
the Laws of Nature and of Nature's God entitle them, a decent respect to the
opinions of mankind requires that they should declare the causes which impel
them to the separation. We hold these truths to be self-evident, that all men
are created equal, that they are endowed by their Creator with certain
unalienable Rights, that among these are Life, Liberty and the pursuit of
Happiness. That to secure these rights, Governments are instituted among Men,
deriving their just powers from the consent of the governed. Prudence, indeed,
will dictate that Governments long established should not be changed for light
and transient causes. But when a long train of abuses and usurpations, pursuing
invariably the same Object evinces a design to reduce them under absolute
Despotism, it is their right, it is their duty, to throw off such Government.
The right of the people to be secure in their persons, houses, papers, and
effects, against unreasonable searches and seizures, shall not be violated.
Congress shall make no law respecting an establishment of religion, or
prohibiting the free exercise thereof, or abridging the freedom of speech, or
of the press. Alice was beginning to get very tired of sitting by her sister
on the bank, and of having nothing to do. Once or twice she had peeped into
the book her sister was reading, but it had no pictures or conversations in
it. There was nothing so very remarkable in that; nor did Alice think it so
very much out of the way to hear the Rabbit say to itself, Oh dear! Oh dear!
I shall be late! It was the White Rabbit, trotting slowly back again, and
looking anxiously about as it went, as if it had lost something. The first
quality of an historian is a sound and trained judgement, which can distinguish
the probable from the improbable, and the certain from the uncertain. Science
is the great antidote to the poison of enthusiasm and superstition. The wealth
of nations is not to be estimated by the quantity of gold and silver they
possess, but by the quantity of the annual produce of their land and labour.
It is not from the benevolence of the butcher, the brewer, or the baker, that
we expect our dinner, but from their regard to their own interest. The theory
of natural selection is grounded on the belief that each new variety, and
ultimately each new species, is produced and maintained by having some
advantage over those with which it comes into competition. I cannot forecast
to you the action of Russia. It is a riddle wrapped in a mystery inside an
enigma; but perhaps there is a key. That key is Russian national interest.
"""

GUTENBERG = [
    ("alice.txt", "https://www.gutenberg.org/files/11/11-0.txt"),
    ("pride.txt", "https://www.gutenberg.org/files/1342/1342-0.txt"),
    ("sherlock.txt", "https://www.gutenberg.org/files/1661/1661-0.txt"),
    ("frankenstein.txt", "https://www.gutenberg.org/files/84/84-0.txt"),
]

SENTENCE_SPLIT = re.compile(r"(?<=[.!?])\s+(?=[A-Z\"“])")
HEADER_RE = re.compile(r"\*\*\*\s*START OF[^\n]*\*\*\*", re.I)
FOOTER_RE = re.compile(r"\*\*\*\s*END OF[^\n]*\*\*\*", re.I)


def _cache_dirs() -> list[Path]:
    home = Path.home()
    here = Path(__file__).resolve()
    repo = here.parents[3]  # tools/validation/synth/odv_synth -> repo
    return [
        repo / "tools/validation/.cache/external-corpus",
        home / "odv-ml-work/synth/corpus",
        Path(os.environ.get("ODV_SYNTH_CORPUS", home / "odv-ml-work/synth/corpus")),
    ]


def _strip_gutenberg(raw: str) -> str:
    start = HEADER_RE.search(raw)
    if start:
        raw = raw[start.end() :]
    end = FOOTER_RE.search(raw)
    if end:
        raw = raw[: end.start()]
    return raw


def _sentences_from(text: str) -> list[str]:
    text = _strip_gutenberg(text)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"\n{2,}", " ", text)
    text = re.sub(r"\s+", " ", text)
    out: list[str] = []
    seen: set[str] = set()
    for sent in SENTENCE_SPLIT.split(text):
        s = sent.strip().strip("\"“”'")
        s = re.sub(r"\s+", " ", s)
        if 40 <= len(s) <= 280 and s[0].isalpha() and s not in seen:
            if "project gutenberg" in s.lower():
                continue
            seen.add(s)
            out.append(s)
    return out


def _read_files(root: Path) -> list[str]:
    if not root.is_dir():
        return []
    sents: list[str] = []
    for path in sorted(root.rglob("*")):
        if path.suffix.lower() not in {".txt", ".md", ".html"}:
            continue
        try:
            raw = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        sents.extend(_sentences_from(raw))
    return sents


def _download_gutenberg(dest: Path) -> list[str]:
    dest.mkdir(parents=True, exist_ok=True)
    sents: list[str] = []
    for name, url in GUTENBERG:
        path = dest / name
        if not path.exists() or path.stat().st_size < 1000:
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "odv-synth/1.0"})
                with urllib.request.urlopen(req, timeout=30) as resp:
                    path.write_bytes(resp.read())
            except OSError:
                continue
        try:
            sents.extend(_sentences_from(path.read_text(encoding="utf-8", errors="replace")))
        except OSError:
            continue
    return sents


def load_sentences() -> list[str]:
    sents: list[str] = []
    for d in _cache_dirs():
        sents.extend(_read_files(d))
        if len(sents) >= 400:
            break
    if len(sents) < 200:
        dest = Path.home() / "odv-ml-work/synth/corpus"
        sents.extend(_download_gutenberg(dest))
    sents.extend(_sentences_from(_BUILTIN))
    # Stable unique order.
    seen: set[str] = set()
    uniq: list[str] = []
    for s in sents:
        if s not in seen:
            seen.add(s)
            uniq.append(s)
    if len(uniq) < 30:
        raise RuntimeError("sentence pool too small")
    return uniq


class SentencePool:
    def __init__(self, sentences: list[str] | None = None) -> None:
        self.sentences = sentences if sentences is not None else load_sentences()
        self._i = 0

    def take(self, rng, n: int = 1, *, min_len: int = 0) -> list[str]:
        picked: list[str] = []
        guard = 0
        while len(picked) < n and guard < n * 20:
            guard += 1
            idx = rng.randrange(len(self.sentences))
            s = self.sentences[idx]
            if min_len and len(s) < min_len:
                continue
            if s in picked:
                continue
            picked.append(s)
        while len(picked) < n:
            picked.append(self.sentences[len(picked) % len(self.sentences)])
        return picked

    def paragraph(self, rng, sentences: int = 2) -> str:
        return " ".join(self.take(rng, sentences))

    def titleish(self, rng) -> str:
        s = self.take(rng, 1, min_len=40)[0]
        words = re.findall(r"[A-Za-z]+", s)
        words = [w for w in words if w.lower() not in {"the", "and", "of", "a", "to", "in"}]
        n = rng.randint(4, 8)
        chunk = words[:n] if len(words) >= n else (words or ["Synthetic", "Document", "Study"])
        return " ".join(w.capitalize() for w in chunk)
