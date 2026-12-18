/**
 * Script-aware text helpers: PUA sanitising, bidi direction, CJK-safe joining,
 * ligature normalisation and prose-only dehyphenation.
 *
 * Zero dependencies, pure functions.
 */

/** Symbol / Wingdings / OpenSymbol private-use bullet code points → `•`. */
const PUA_BULLETS: ReadonlySet<string> = new Set(['', '', '', '', '']);

const PUA_RE = /[-￰-￿]/g;

/**
 * Makes extracted text safe for assistive technology: common symbol-font bullet
 * code points become `•`; every other Private Use / specials code point is
 * stripped so NVDA / VoiceOver never announce "Private Use E021".
 */
export function sanitizeA11yText(text: string): string {
  if (text === '') return text;
  return text.replace(PUA_RE, (ch) => (PUA_BULLETS.has(ch) ? '•' : ''));
}

const LIGATURES: Readonly<Record<string, string>> = {
  'ﬀ': 'ff',
  'ﬁ': 'fi',
  'ﬂ': 'fl',
  'ﬃ': 'ffi',
  'ﬄ': 'ffl',
  'ﬅ': 'st',
  'ﬆ': 'st',
};

/** Expands Latin presentation-form ligatures (`ﬁ` → `fi`) so search/AT see plain letters. */
export function normalizeLigatures(text: string): string {
  return text.replace(/[ﬀ-ﬆ]/g, (ch) => LIGATURES[ch] ?? ch);
}

const RTL_RE = /[\u0590-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const RTL_RE_G = /[\u0590-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LATIN_LETTER_G = /[A-Za-zÀ-ɏͰ-ϿЀ-ӿ]/g;

/** True when the text contains at least one Hebrew / Arabic code point. */
export function hasRtlChars(text: string): boolean {
  return RTL_RE.test(text);
}

/** Dominant direction by strong-letter count. Ties and neutral text are `ltr`. */
export function detectDirection(text: string): 'ltr' | 'rtl' {
  const rtl = text.match(RTL_RE_G)?.length ?? 0;
  if (rtl === 0) return 'ltr';
  const ltr = text.match(LATIN_LETTER_G)?.length ?? 0;
  return rtl > ltr ? 'rtl' : 'ltr';
}

const MIRROR_PAIRS: Readonly<Record<string, string>> = {
  '(': ')',
  ')': '(',
  '[': ']',
  ']': '[',
  '{': '}',
  '}': '{',
  '\u00AB': '\u00BB',
  '\u00BB': '\u00AB',
};

const LTR_ALNUM_RE = /[\p{Script=Latin}\p{Nd}]/u;
const LTR_INNER_SEP_RE = /[.,\-/:]/;
const MARK_RE = /\p{M}/u;

/**
 * Converts a span painted in VISUAL left-to-right glyph order (how LibreOffice / Word
 * write RTL runs into untagged PDFs, ISO 32000-1 §14.8.2.3.2 / §9.10.2) back to LOGICAL
 * reading order: `" לירפא ןפיל לויט"` → `"טיול ליפן אפריל "`.
 *
 * Embedded LTR runs (Latin words, numbers such as `2014`, `10:30`, `3.14`) keep their
 * internal order; the order of runs and RTL characters is reversed; combining marks
 * (niqqud) end up AFTER their base letter; paired brackets are mirrored. Text without
 * RTL characters is returned unchanged. This always reverses — callers decide WHEN a span
 * is visual-order via {@link detectVisualRtlOrder}.
 */
export function normalizeVisualRtlSpan(text: string): string {
  if (text === '' || !RTL_RE.test(text)) return text;
  const chars = Array.from(text);
  const tokens: string[] = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i] as string;
    if (LTR_ALNUM_RE.test(ch)) {
      let j = i + 1;
      while (j < chars.length) {
        const c = chars[j] as string;
        if (LTR_ALNUM_RE.test(c) || MARK_RE.test(c)) {
          j++;
        } else if (LTR_INNER_SEP_RE.test(c) && j + 1 < chars.length && LTR_ALNUM_RE.test(chars[j + 1] as string)) {
          j += 2;
        } else break;
      }
      tokens.push(chars.slice(i, j).join(''));
      i = j;
      continue;
    }
    if (MARK_RE.test(ch)) {
      // Marks precede their base letter in a char-reversed visual string: cluster
      // [marks…, base] and emit base + marks (in logical order).
      let j = i;
      while (j < chars.length && MARK_RE.test(chars[j] as string)) j++;
      if (j < chars.length && !LTR_ALNUM_RE.test(chars[j] as string)) {
        const marks = chars.slice(i, j);
        tokens.push((chars[j] as string) + marks.reverse().join(''));
        i = j + 1;
      } else {
        tokens.push(chars.slice(i, j).join(''));
        i = j;
      }
      continue;
    }
    tokens.push(MIRROR_PAIRS[ch] ?? ch);
    i++;
  }
  return tokens.reverse().join('');
}

const HEBREW_FINAL_RE = /[\u05DA\u05DD\u05DF\u05E3\u05E5]/;
const HEBREW_WORD_RE = /[\u05D0-\u05EA][\u0591-\u05C7\u05D0-\u05EA]*/g;
const HEBREW_MARKS_RE = /[\u0591-\u05C7]/g;
const ARABIC_WORD_RE = /[\u0621-\u064A]+/g;

interface OrderEvidence {
  visual: number;
  logical: number;
}

function collectOrderEvidence(text: string, ev: OrderEvidence): void {
  if (!RTL_RE.test(text)) return;
  for (const raw of text.match(HEBREW_WORD_RE) ?? []) {
    const w = raw.replace(HEBREW_MARKS_RE, '');
    if (w.length < 2) continue;
    // Hebrew final letters only occur at the END of a logical word → at the START visually.
    const first = w.charAt(0);
    const last = w.charAt(w.length - 1);
    const innerFinal = HEBREW_FINAL_RE.test(w.slice(1, -1));
    if (innerFinal) continue;
    if (HEBREW_FINAL_RE.test(last) && !HEBREW_FINAL_RE.test(first)) ev.logical++;
    else if (HEBREW_FINAL_RE.test(first) && !HEBREW_FINAL_RE.test(last)) ev.visual++;
  }
  for (const w of text.match(ARABIC_WORD_RE) ?? []) {
    if (w.length < 3) continue;
    // The definite article "ال" opens logical words; visually it closes them as "لا".
    if (w.startsWith('\u0627\u0644')) ev.logical++;
    else if (w.endsWith('\u0644\u0627')) ev.visual++;
  }
}

/**
 * Evidence-based visual-vs-logical test for RTL text. Returns `true` when the strings
 * show visual (reversed) glyph order — Hebrew final letters (ך ם ן ף ץ) at word STARTS,
 * Arabic "ال" closing words — and `false` when evidence is absent or favours logical order
 * (so already-logical text, e.g. tagged or synthesized, is never reversed).
 */
export function detectVisualRtlOrder(texts: Iterable<string>): boolean {
  const ev: OrderEvidence = { visual: 0, logical: 0 };
  for (const t of texts) collectOrderEvidence(t, ev);
  return ev.visual > ev.logical;
}

/**
 * Applies {@link normalizeVisualRtlSpan} when `text` is visual-order RTL. A span with its
 * own evidence decides for itself; spans without evidence (short words, punctuation) follow
 * `pageIsVisual`, the page-wide verdict.
 */
export function normalizeRtlSpanForPage(text: string, pageIsVisual: boolean): string {
  if (!RTL_RE.test(text)) return text;
  const ev: OrderEvidence = { visual: 0, logical: 0 };
  collectOrderEvidence(text, ev);
  const visual = ev.visual === ev.logical ? pageIsVisual : ev.visual > ev.logical;
  return visual ? normalizeVisualRtlSpan(text) : text;
}

/**
 * Splits a separator-less RTL date (`942014` → `9/4/2014`) when exactly one
 * day/month/year reading is valid. Phone numbers and ambiguous digit strings
 * are left unchanged. Callers pass only visual-order RTL pages, where the
 * producer often drops `/` from the text layer.
 */
export function expandFusedRtlDate(text: string): string {
  const trimmed = text.trim();
  if (!/^\d{5,8}$/.test(trimmed)) return text;
  const year = Number(trimmed.slice(-4));
  if (year < 1900 || year > 2100) return text;
  const prefix = trimmed.slice(0, -4);
  const splits: string[] = [];
  for (let dayLen = 1; dayLen <= 2 && dayLen < prefix.length; dayLen++) {
    const day = Number(prefix.slice(0, dayLen));
    const month = Number(prefix.slice(dayLen));
    if (day < 1 || day > 31 || month < 1 || month > 12) continue;
    splits.push(`${day}/${month}/${year}`);
  }
  if (splits.length !== 1) return text;
  const lead = text.slice(0, text.indexOf(trimmed));
  const tail = text.slice(lead.length + trimmed.length);
  return `${lead}${splits[0]}${tail}`;
}

const EMBEDDED_LTR_RE = /[\p{Script=Latin}\p{Nd}]/u;
/** Separators that stay inside a number or Latin token (`16/4/2014`, `102.3`, `09-7425733`). */
const EMBEDDED_LTR_SEP_RE = /^[.,/:+\-–−]+$/;

/**
 * Restores embedded LTR runs after a visual right-to-left span reversal.
 *
 * LibreOffice paints an RTL line by reversing run order while keeping each
 * number or Latin word internally left-to-right. A blanket span reversal then
 * flips `102` `.` `3` into `3.102` and `16/4/2014` into `2014/4/16`. Neutral
 * operators (`=`, `$`) stay where the reversal put them, because they are not
 * part of the numeric token.
 */
export function restoreEmbeddedLtrRuns<T extends { readonly text: string }>(rtlReversed: readonly T[]): T[] {
  const strongLtr = (t: T): boolean => EMBEDDED_LTR_RE.test(t.text) && detectDirection(t.text) !== 'rtl';
  const sep = (t: T): boolean => EMBEDDED_LTR_SEP_RE.test(t.text.trim());
  const out: T[] = [];
  let i = 0;
  while (i < rtlReversed.length) {
    const cur = rtlReversed[i];
    if (cur === undefined || !strongLtr(cur)) {
      if (cur !== undefined) out.push(cur);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < rtlReversed.length) {
      const it = rtlReversed[j];
      if (it === undefined) break;
      if (strongLtr(it)) {
        j++;
        continue;
      }
      const nxt = rtlReversed[j + 1];
      if (sep(it) && nxt !== undefined && strongLtr(nxt)) {
        j++;
        continue;
      }
      break;
    }
    const run = rtlReversed.slice(i, j);
    if (run.length > 1) out.push(...[...run].reverse());
    else out.push(run[0] as T);
    i = j;
  }
  return out;
}

/** True when the first code point of `ch` is CJK ideograph / kana / hangul / CJK punctuation / full-width form. */
export function isCjkChar(ch: string): boolean {
  if (ch === '') return false;
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  return (
    (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x2fdf) || // CJK radicals
    (cp >= 0x3000 && cp <= 0x30ff) || // CJK punctuation, Hiragana, Katakana
    (cp >= 0x3100 && cp <= 0x312f) || // Bopomofo
    (cp >= 0x3130 && cp <= 0x318f) || // Hangul compat Jamo
    (cp >= 0x31a0 && cp <= 0x31ff) ||
    (cp >= 0x3200 && cp <= 0x33ff) || // enclosed CJK, CJK compat
    (cp >= 0x3400 && cp <= 0x4dbf) || // Ext A
    (cp >= 0x4e00 && cp <= 0x9fff) || // Unified
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // Compat ideographs
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK compat forms
    (cp >= 0xff00 && cp <= 0xffef) || // Half/full-width forms
    (cp >= 0x20000 && cp <= 0x2fa1f) // Ext B..F, compat supplement
  );
}

function firstChar(s: string): string {
  const cp = s.codePointAt(0);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

function lastChar(s: string): string {
  if (s === '') return '';
  const cu = s.charCodeAt(s.length - 1);
  if (cu >= 0xdc00 && cu <= 0xdfff && s.length >= 2) return s.slice(-2);
  return s.slice(-1);
}

const NO_SPACE_BEFORE = /^[,.;:!?%)\]}»”’›…]/;
const NO_SPACE_AFTER = /[(\[{«“‘‹]$/;

/**
 * Joins two adjacent text runs on one visual line.
 *
 * - Never inserts an ASCII space between two CJK characters (Chinese/Japanese
 *   do not use inter-word spaces; this also covers soft line wraps).
 * - `gapPt` is the visible gap between the end of `a` and the start of `b`.
 *   Uniform letter-spacing (`trackEm`) is subtracted first so tracked headings
 *   do not turn into `T I T L E`.
 */
export function joinTextSmart(
  a: string,
  b: string,
  gapPt: number,
  fontSizePt: number,
  trackEm = 0,
): string {
  if (a === '') return b;
  if (b === '') return a;
  if (/\s$/.test(a) || /^\s/.test(b)) return a + b;
  const lc = lastChar(a);
  const fc = firstChar(b);
  const size = fontSizePt > 0 ? fontSizePt : 10;
  const effectiveGap = gapPt - trackEm * size;
  const aCjk = isCjkChar(lc);
  const bCjk = isCjkChar(fc);
  if (aCjk && bCjk) return a + b;
  if (NO_SPACE_BEFORE.test(b) || NO_SPACE_AFTER.test(a)) return a + b;
  // Mixed CJK / Latin: authors rarely type a space; only add one for a clearly visible gap.
  if (aCjk || bCjk) return effectiveGap > 0.3 * size ? `${a} ${b}` : a + b;
  return effectiveGap > 0.15 * size ? `${a} ${b}` : a + b;
}

/**
 * Joins two soft-wrapped PROSE lines: dehyphenates when appropriate, inserts no
 * space between two CJK characters, otherwise a single ASCII space.
 */
/**
 * Appends a Latin-only reading of a bilingual paragraph.
 *
 * When Han/Kana and Latin share a line, each Latin word is separated by CJK
 * tokens and English 4-grams never form. The original string stays intact (its
 * grams remain); the projection only adds the contiguous Latin reading.
 * Paragraphs that are already one script, or shorter than four words, are unchanged.
 */
export function appendScriptProjection(text: string): string {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (trimmed.split(/\s+/).length < 4) return text;
  const cjkRe = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  if (!cjkRe.test(trimmed) || !/[A-Za-z]{2,}/.test(trimmed)) return text;
  const latin = trimmed
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (latin.split(/\s+/).length < 4 || latin === trimmed) return text;
  return `${trimmed} ${latin}`;
}

export function joinWrappedLines(prev: string, next: string): string {
  if (prev === '') return next;
  if (next === '') return prev;
  const d = dehyphenateProseJoin(prev, next);
  if (d !== undefined) return d;
  const a = prev.replace(/\s+$/, '');
  const b = next.replace(/^\s+/, '');
  if (isCjkChar(lastChar(a)) && isCjkChar(firstChar(b))) return a + b;
  return `${a} ${b}`;
}

/** Compound prefixes whose trailing hyphen is part of the word and must survive a line wrap. */
export const COMPOUND_PREFIXES: ReadonlySet<string> = new Set([
  'self',
  'non',
  'well',
  'cross',
  'semi',
  'anti',
  'half',
  'ill',
  'all',
  'ex',
  'co',
  're',
  'sub',
  'pre',
]);

/** Prefixes that are also common word-initial syllables; see {@link dehyphenateProseJoin}. */
const AMBIGUOUS_PREFIXES: ReadonlySet<string> = new Set(['ex', 'co', 're', 'sub', 'pre']);

/**
 * PROSE ONLY. Joins a hyphen-wrapped line pair into one word, or returns
 * `undefined` when the pair is not a dehyphenation candidate (caller joins with
 * a space). Never call this for code blocks.
 *
 * - `inter-` + `national` → `international`
 * - `self-` + `driving`   → `self-driving` (compound prefix keeps its hyphen)
 * - `state-of-the-` + `art` → `state-of-the-art` (already hyphenated compound)
 * - `API-` + `specific` → `API-specific` (all-caps acronym stem keeps its hyphen)
 * - soft hyphen (U+00AD) is always removed
 *
 * Rule (hard hyphen at a line end): join only when the next line starts with a lowercase letter AND the
 * word before the hyphen is >= 2 letters, is not already hyphenated, is not an acronym and is not a
 * compound prefix. Otherwise the hyphen is kept (and the lines are space-joined when the next line
 * starts uppercase/digit: "Retry-" + "After" is handled by the caller as a plain wrap).
 * A hyphen in the middle of a line is never touched. The rule is page/column independent: paragraphs are
 * assembled from consecutive lines, so a wrap across a page or column break takes the same path.
 */
export function dehyphenateProseJoin(prev: string, next: string): string | undefined {
  const p = prev.replace(/\s+$/, '');
  const n = next.replace(/^\s+/, '');
  if (p === '' || n === '') return undefined;
  const last = p.charAt(p.length - 1);
  const soft = last === '­';
  const hard = last === '-' || last === '‐';
  if (!soft && !hard) return undefined;
  // Continuation must begin with a lowercase letter (not a digit, capital or CJK).
  if (!/^\p{Ll}/u.test(n)) return undefined;
  const stem = p.slice(0, -1);
  if (soft) return stem + n;
  const m = /([\p{L}][\p{L}\p{M}'’-]*)$/u.exec(stem);
  if (!m || !m[1]) return undefined;
  const word = m[1];
  if (stem.length > 0 && !/\p{L}$/u.test(stem)) return undefined;
  // Need at least 2 letters before the hyphen to be a wrapped word (not "x-").
  if (word.replace(/[^\p{L}]/gu, '').length < 2) return undefined;
  if (word.includes('-') || word.includes('‐')) return `${stem}-${n}`;
  // An all-caps acronym stem is never a split syllable: "API-" + "specific" is "API-specific", not "APIspecific".
  if (/^\p{Lu}{2,}$/u.test(word)) return `${stem}-${n}`;
  const lw = word.toLowerCase();
  if (COMPOUND_PREFIXES.has(lw)) {
    // Short prefixes are also ordinary first syllables ("re-lated", "ex-pensive", "sub-stance"): they keep the
    // hyphen only before a vowel ("re-enter", "pre-empt", "co-operate"). The rest are always compound prefixes.
    if (!AMBIGUOUS_PREFIXES.has(lw) || /^[aeiouy]/i.test(n)) return `${stem}-${n}`;
    return stem + n;
  }
  return stem + n;
}
