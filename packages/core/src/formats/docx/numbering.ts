import type { ListItemMeta, RunStyle } from '../../ir/types.js';
import { parseXml, childElements, getAttr, getAttrLocal, type XmlElement } from '../../xml/parser.js';
import { NS } from '../../xml/namespaces.js';
import type { Theme } from '../ooxml/theme.js';
import { parseIntAttr, parseOnOffToken } from '../ooxml/units.js';
import { wAttr, wChild, wChildren, wVal } from '../ooxml/wml.js';
import { parseNumberingDurableId } from './wordExtensions.js';
import { mergeParaProps, parseParagraphProps, parseRunProps, toRunStyle, type ParaProps, type RunProps } from './styles.js';

export interface NumLevel {
  readonly ilvl: number;
  readonly start: number;
  readonly numFmt: string;
  readonly lvlText: string;
  /** `w:lvlRestart`: undefined = restart after any higher level; 0 = never; n = restart after level n-1. */
  readonly lvlRestart?: number;
  readonly isLgl: boolean;
  readonly suff: 'tab' | 'space' | 'nothing';
  readonly pPr: ParaProps;
  readonly rPr: RunProps;
  /** `w:lvl/w:pStyle` (§17.9.10): the paragraph style bound to this level. */
  readonly pStyle?: string;
}

export interface AbstractNum {
  readonly id: string;
  readonly levels: ReadonlyMap<number, NumLevel>;
  /** `w15:restartNumberingAfterBreak`: reset this list when the next section begins. */
  readonly restartNumberingAfterBreak?: boolean;
}

export interface NumInstance {
  readonly numId: string;
  readonly abstractNumId: string;
  readonly startOverrides: ReadonlyMap<number, number>;
  readonly levelOverrides: ReadonlyMap<number, NumLevel>;
  /** `w16cid:durableId` on `w:num` (hex or decimal), stored as 8-digit uppercase hex. */
  readonly durableId?: string;
}

/** The list level a paragraph style is bound to through `w:lvl/w:pStyle`. */
export interface StyleNumBinding {
  readonly numId: string;
  readonly ilvl: number;
}

export interface NumberingDefinitions {
  readonly abstractNums: ReadonlyMap<string, AbstractNum>;
  readonly nums: ReadonlyMap<string, NumInstance>;
  /**
   * Reverse lookup of `w:lvl/w:pStyle` (§17.9.10): styleId → the first `w:num` (in document order) that instantiates
   * the abstractNum declaring the level, plus that level's `ilvl`. Absent on hand-built definitions.
   */
  readonly styleToNumPr?: ReadonlyMap<string, StyleNumBinding>;
}

export const EMPTY_NUMBERING: NumberingDefinitions = { abstractNums: new Map(), nums: new Map(), styleToNumPr: new Map() };

function parseLevel(el: XmlElement, theme: Theme | undefined): NumLevel | undefined {
  const ilvl = parseIntAttr(el, 'ilvl');
  if (ilvl === undefined) return undefined;
  const suff = wVal(wChild(el, 'suff'));
  const restart = parseIntAttr(wChild(el, 'lvlRestart'), 'val');
  const lgl = wChild(el, 'isLgl');
  const pStyle = wVal(wChild(el, 'pStyle'));
  return {
    ilvl,
    start: parseIntAttr(wChild(el, 'start'), 'val') ?? 1,
    numFmt: wVal(wChild(el, 'numFmt')) ?? 'decimal',
    lvlText: wVal(wChild(el, 'lvlText')) ?? '',
    isLgl: lgl !== undefined && wVal(lgl) !== '0' && wVal(lgl) !== 'false',
    suff: suff === 'space' ? 'space' : suff === 'nothing' ? 'nothing' : 'tab',
    pPr: parseParagraphProps(wChild(el, 'pPr'), theme),
    rPr: parseRunProps(wChild(el, 'rPr'), theme),
    ...(restart !== undefined ? { lvlRestart: restart } : {}),
    ...(pStyle !== undefined && pStyle !== '' ? { pStyle } : {}),
  };
}

export function parseNumbering(xml: string, theme: Theme | undefined, part = 'word/numbering.xml'): NumberingDefinitions {
  const root = parseXml(xml, part);
  const abstractNums = new Map<string, AbstractNum>();
  const nums = new Map<string, NumInstance>();

  const styleLinkToAbs = new Map<string, string>();
  const numStyleLinks = new Map<string, string>();

  for (const abs of wChildren(root, 'abstractNum')) {
    const id = wAttr(abs, 'abstractNumId');
    if (id === undefined) continue;
    const levels = new Map<number, NumLevel>();
    for (const lvl of wChildren(abs, 'lvl')) {
      const parsed = parseLevel(lvl, theme);
      if (parsed) levels.set(parsed.ilvl, parsed);
    }
    const styleLink = wVal(wChild(abs, 'styleLink'));
    if (styleLink !== undefined && styleLink !== '') styleLinkToAbs.set(styleLink, id);
    const numStyleLink = wVal(wChild(abs, 'numStyleLink'));
    if (numStyleLink !== undefined && numStyleLink !== '') numStyleLinks.set(id, numStyleLink);
    const restartRaw = getAttr(abs, NS.w15, 'restartNumberingAfterBreak') ?? getAttrLocal(abs, 'restartNumberingAfterBreak');
    const restartParsed = restartRaw === undefined ? undefined : parseOnOffToken(restartRaw);
    abstractNums.set(id, {
      id,
      levels,
      ...(restartParsed === true ? { restartNumberingAfterBreak: true } : {}),
    });
  }

  // §17.9.21 w:numStyleLink / §17.9.27 w:styleLink: resolve numbering-style indirection with cycle guard.
  for (const [id, styleName] of numStyleLinks) {
    const abs = abstractNums.get(id);
    if (abs === undefined || abs.levels.size > 0) continue;
    const visited = new Set<string>([id]);
    let curStyle: string | undefined = styleName;
    while (curStyle !== undefined) {
      const targetId = styleLinkToAbs.get(curStyle);
      if (targetId === undefined || visited.has(targetId)) break;
      visited.add(targetId);
      const target = abstractNums.get(targetId);
      if (target !== undefined && target.levels.size > 0) {
        abstractNums.set(id, {
          id,
          levels: target.levels,
          ...(abs.restartNumberingAfterBreak === true ? { restartNumberingAfterBreak: true } : {}),
        });
        break;
      }
      curStyle = numStyleLinks.get(targetId);
    }
  }

  for (const num of childElements(root, NS.w, 'num')) {
    const numId = wAttr(num, 'numId');
    const abstractNumId = wVal(wChild(num, 'abstractNumId'));
    if (numId === undefined || abstractNumId === undefined) continue;
    const startOverrides = new Map<number, number>();
    const levelOverrides = new Map<number, NumLevel>();
    for (const ov of wChildren(num, 'lvlOverride')) {
      const ilvl = parseIntAttr(ov, 'ilvl');
      if (ilvl === undefined) continue;
      const so = parseIntAttr(wChild(ov, 'startOverride'), 'val');
      if (so !== undefined) startOverrides.set(ilvl, so);
      const lvl = wChild(ov, 'lvl');
      if (lvl) {
        const parsed = parseLevel(lvl, theme);
        if (parsed) levelOverrides.set(ilvl, parsed);
      }
    }
    const durableId = parseNumberingDurableId(getAttr(num, NS.w16cid, 'durableId') ?? getAttrLocal(num, 'durableId'));
    nums.set(numId, {
      numId,
      abstractNumId,
      startOverrides,
      levelOverrides,
      ...(durableId !== undefined ? { durableId } : {}),
    });
  }
  return { abstractNums, nums, styleToNumPr: buildStyleBindings(abstractNums, nums) };
}

/** §17.9.10: each `w:lvl/w:pStyle` binds its style to (first instantiating `w:num`, level); the first binding of a style wins. */
function buildStyleBindings(abstractNums: ReadonlyMap<string, AbstractNum>, nums: ReadonlyMap<string, NumInstance>): ReadonlyMap<string, StyleNumBinding> {
  const firstNumOf = new Map<string, string>();
  for (const num of nums.values()) {
    if (!firstNumOf.has(num.abstractNumId)) firstNumOf.set(num.abstractNumId, num.numId);
  }
  const out = new Map<string, StyleNumBinding>();
  for (const abs of abstractNums.values()) {
    const numId = firstNumOf.get(abs.id);
    if (numId === undefined) continue;
    for (const level of [...abs.levels.values()].sort((a, b) => a.ilvl - b.ilvl)) {
      if (level.pStyle !== undefined && !out.has(level.pStyle)) out.set(level.pStyle, { numId, ilvl: Math.max(0, Math.min(8, level.ilvl)) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Number formatting
// ---------------------------------------------------------------------------

export function toRoman(n: number, upper: boolean): string {
  if (n <= 0 || n >= 4000) return String(n);
  const table: ReadonlyArray<readonly [number, string]> = [
    [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
  ];
  let rest = n;
  let out = '';
  for (const [value, glyph] of table) {
    while (rest >= value) {
      out += glyph;
      rest -= value;
    }
  }
  return upper ? out.toUpperCase() : out;
}

/** a, b, … z, aa, bb, … (Word repeats the letter rather than using base-26). */
export function toLetters(n: number, upper: boolean): string {
  if (n <= 0) return String(n);
  const letter = String.fromCharCode(97 + ((n - 1) % 26));
  const out = letter.repeat(Math.floor((n - 1) / 26) + 1);
  return upper ? out.toUpperCase() : out;
}

const CHICAGO_SYMBOLS = ['*', '\u2020', '\u2021', '\u00A7'] as const;

/** `chicago`: *, †, ‡, § and then doubled (**, ††, ‡‡, §§), tripled, … */
function toChicago(n: number): string {
  if (n <= 0) return String(n);
  return (CHICAGO_SYMBOLS[(n - 1) % CHICAGO_SYMBOLS.length] as string).repeat(Math.floor((n - 1) / CHICAGO_SYMBOLS.length) + 1);
}

const LOWER_GREEK = 'αβγδεζηθικλμνξοπρστυφχψω';

/** `lowerGreek`: α…ω (24 letters), repeating the glyph past ω like Latin letter lists. */
function toLowerGreek(n: number): string {
  if (n <= 0) return String(n);
  const letters = [...LOWER_GREEK];
  return (letters[(n - 1) % letters.length] as string).repeat(Math.floor((n - 1) / letters.length) + 1);
}

/**
 * Repeats one glyph of a fixed alphabet: glyphs[0] … glyphs[k-1], then each doubled, tripled, … (the same
 * convention Word uses for `lowerLetter`). `n <= 0` has no representation and stays the plain decimal string.
 */
function toCycle(n: number, glyphs: readonly string[]): string {
  if (n <= 0) return String(n);
  return (glyphs[(n - 1) % glyphs.length] as string).repeat(Math.floor((n - 1) / glyphs.length) + 1);
}

/** `hebrew2` (§17.18.59): the 22 letters of the Hebrew alphabet, א … ת, then doubled, tripled, … */
const HEBREW_ALPHABET = [...'אבגדהוזחטיכלמנסעפצקרשת'];

/** `arabicAbjad`: the 28-letter Abjad order. */
const ARABIC_ABJAD = [...'أبجدهوزحطيكلمنسعفصقرشتثخذضظغ'];

/** `arabicAlpha`: the 28-letter Hijaiyah (alphabetical) order. */
const ARABIC_ALPHA = [...'أبتثجحخدذرزسشصضطظعغفقكلمنهوي'];

/** `aiueo` / `aiueoFullWidth`: the 46 kana of the gojūon table in a-i-u-e-o order (katakana). */
const AIUEO = [...'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン'];

/** `iroha` / `irohaFullWidth`: the 47 kana of the Iroha poem (katakana). */
const IROHA = [...'イロハニホヘトチリヌルヲワカヨタレソツネナラムウヰノオクヤマケフコエテアサキユメミシヱヒモセス'];

/** `ideographTraditional`: the ten Heavenly Stems. */
const HEAVENLY_STEMS = [...'甲乙丙丁戊己庚辛壬癸'];

/** `ideographZodiac`: the twelve Earthly Branches. */
const EARTHLY_BRANCHES = [...'子丑寅卯辰巳午未申酉戌亥'];

/** `ganada`: the fourteen Korean syllables 가 나 다 … 하. */
const GANADA = [...'가나다라마바사아자차카타파하'];

/** `chosung`: the fourteen Korean initial consonants ㄱ ㄴ ㄷ … ㅎ. */
const CHOSUNG = [...'ㄱㄴㄷㄹㅁㅂㅅㅇㅈㅊㅋㅌㅍㅎ'];

const HEBREW_UNITS = ['', 'א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט'] as const;
const HEBREW_TENS = ['', 'י', 'כ', 'ל', 'מ', 'נ', 'ס', 'ע', 'פ', 'צ'] as const;
const HEBREW_HUNDREDS = ['', 'ק', 'ר', 'ש'] as const;

/**
 * `hebrew1` (§17.18.59): Hebrew numerals (gematria) for 1..999: א … ט, י … צ, ק ר ש (100–300), ת (400) and ת repeated for 500–900.
 * 15 and 16 are written טו and טז so the divine name is never spelled. Geresh/gershayim punctuation is not emitted.
 */
function toHebrewNumeral(n: number): string {
  if (n <= 0 || n >= 1000) return String(n);
  let rest = n;
  let out = '';
  while (rest >= 400) {
    out += 'ת';
    rest -= 400;
  }
  out += HEBREW_HUNDREDS[Math.floor(rest / 100)] as string;
  rest %= 100;
  if (rest === 15) return `${out}טו`;
  if (rest === 16) return `${out}טז`;
  return out + (HEBREW_TENS[Math.floor(rest / 10)] as string) + (HEBREW_UNITS[rest % 10] as string);
}

const CJK_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'] as const;
const CJK_PLACES = ['', '十', '百', '千'] as const;

/**
 * `japaneseCounting`, `chineseCounting`, `chineseCountingThousand`, `ideographDigital`: CJK numerals for 1..9999
 * (一 … 九, 十, 百, 千). A leading 一 is dropped before 十/百/千 (10 = 十, 100 = 百); an inner run of zeros is a single 零.
 */
function toCjkNumeral(n: number): string {
  if (n <= 0 || n >= 10000) return String(n);
  const digits = String(n).padStart(4, '0');
  let out = '';
  let pendingZero = false;
  for (let i = 0; i < 4; i++) {
    const d = digits.charCodeAt(i) - 48;
    const place = 3 - i;
    if (d === 0) {
      if (out !== '') pendingZero = true;
      continue;
    }
    if (pendingZero) out += CJK_DIGITS[0];
    pendingZero = false;
    if (!(d === 1 && out === '' && place > 0)) out += CJK_DIGITS[d] as string;
    out += CJK_PLACES[place] as string;
  }
  return out;
}

function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** MS-DOCX §2.4: modulus of the extended alphabetic numbering sequences. */
export const MODULAR_ALPHABET_SIZE = 29;

/**
 * Alphabetic sequence generator (MS-DOCX §2.4 table two): remainder into a symbol set, then the
 * chosen symbol repeats once per full pass. Latin / Greek / Cyrillic styles share this scheme;
 * Word's 29-symbol alphabets use `symbols.length === 29`.
 */
export function formatModularAlphabet(n: number, symbols: readonly string[]): string {
  if (n <= 0 || symbols.length === 0) return String(n);
  const size = symbols.length;
  return (symbols[(n - 1) % size] as string).repeat(Math.floor((n - 1) / size) + 1);
}

/** Zero-pad decimals to `width` digits while `n` is in `1 .. 10^(width-1) - 1`. */
export function formatDecimalZeroPad(n: number, width: number): string {
  if (n < 0 || width < 2) return String(n);
  const limit = 10 ** (width - 1);
  return n < limit ? String(n).padStart(width, '0') : String(n);
}

export function formatNumber(n: number, numFmt: string): string {
  switch (numFmt) {
    case 'decimal':
      return String(n);
    case 'decimalZero':
      return formatDecimalZeroPad(n, 2);
    case 'decimalZero3':
    case '001':
      return formatDecimalZeroPad(n, 3);
    case 'decimalZero4':
    case '0001':
      return formatDecimalZeroPad(n, 4);
    case 'decimalZero5':
    case '00001':
      return formatDecimalZeroPad(n, 5);
    case 'lowerLetter':
      return toLetters(n, false);
    case 'upperLetter':
      return toLetters(n, true);
    case 'lowerRoman':
      return toRoman(n, false);
    case 'upperRoman':
      return toRoman(n, true);
    case 'ordinal':
      return ordinal(n);
    case 'chicago':
      return toChicago(n);
    case 'lowerGreek':
    case 'greekLowerLetter':
      return toLowerGreek(n);
    case 'hebrew1':
      return toHebrewNumeral(n);
    case 'hebrew2':
      return toCycle(n, HEBREW_ALPHABET);
    case 'arabicAbjad':
      return toCycle(n, ARABIC_ABJAD);
    case 'arabicAlpha':
      return toCycle(n, ARABIC_ALPHA);
    case 'aiueo':
    case 'aiueoFullWidth':
      return toCycle(n, AIUEO);
    case 'iroha':
    case 'irohaFullWidth':
      return toCycle(n, IROHA);
    case 'japaneseCounting':
    case 'chineseCounting':
    case 'chineseCountingThousand':
    case 'ideographDigital':
      return toCjkNumeral(n);
    case 'ideographTraditional':
      return toCycle(n, HEAVENLY_STEMS);
    case 'ideographZodiac':
      return toCycle(n, EARTHLY_BRANCHES);
    case 'ganada':
      return toCycle(n, GANADA);
    case 'chosung':
      return toCycle(n, CHOSUNG);
    case 'none':
      return '';
    default:
      return String(n);
  }
}

/** Maps Symbol/Wingdings private-use bullets and Courier "o" to portable glyphs. */
export function normalizeBullet(text: string): string {
  // U+F0B7 (Symbol bullet) needs no entry: every other U+F000–U+F0FF code point falls through to a bullet below.
  const map: Readonly<Record<string, string>> = {
    '\uF0A7': '\u25AA',
    '\uF0A8': '\u25E6',
    '\uF076': '\u2756',
    '\uF0D8': '\u27A2',
    '\uF0FC': '\u2713',
    '\uF0E8': '\u2794',
    '\uF06E': '\u25A0',
    '\uF071': '\u2751',
    o: '\u25E6',
    '\u00B7': '\u2022',
  };
  let out = '';
  for (const ch of text) {
    const mapped = map[ch];
    if (mapped !== undefined) out += mapped;
    else if (ch >= '\uF000' && ch <= '\uF0FF') out += '\u2022';
    else out += ch;
  }
  return out === '' ? '\u2022' : out;
}

const MARKER_TOGGLES = ['bold', 'italic', 'strike', 'dstrike', 'caps', 'smallCaps', 'hidden'] as const;

/** `w:lvl/w:rPr` as an IR run style, or undefined when it carries no formatting. */
export function markerRunStyle(rPr: RunProps): RunStyle | undefined {
  const toggles = Object.fromEntries(MARKER_TOGGLES.map((key) => [key, rPr[key] === 'on'])) as Record<(typeof MARKER_TOGGLES)[number], boolean>;
  const { style } = toRunStyle(Object.assign({ ...rPr }, { toggles }));
  return Object.keys(style).length > 0 ? style : undefined;
}

export interface ListMarker {
  readonly meta: ListItemMeta;
  /** Level paragraph properties (indentation / hanging) to layer under direct formatting. */
  readonly pPr: ParaProps;
  readonly rPr: RunProps;
  readonly suff: 'tab' | 'space' | 'nothing';
}

/**
 * Stateful list counter. Call `next()` once per numbered paragraph in document order.
 * Instances sharing an abstract definition continue one sequence unless they declare a `startOverride`.
 */
export class NumberingState {
  private readonly counters = new Map<string, Array<number | undefined>>();

  constructor(private readonly defs: NumberingDefinitions) {}

  private levelFor(num: NumInstance, abs: AbstractNum | undefined, ilvl: number): NumLevel | undefined {
    return num.levelOverrides.get(ilvl) ?? abs?.levels.get(ilvl);
  }

  private abstractRestartsAfterBreak(key: string): boolean {
    if (key.startsWith('abs:')) {
      return this.defs.abstractNums.get(key.slice(4))?.restartNumberingAfterBreak === true;
    }
    if (key.startsWith('num:')) {
      const num = this.defs.nums.get(key.slice(4));
      if (num === undefined) return false;
      return this.defs.abstractNums.get(num.abstractNumId)?.restartNumberingAfterBreak === true;
    }
    return false;
  }

  /** `w15:restartNumberingAfterBreak`: reset flagged lists at the start of the next section. */
  restartAfterSectionBreak(): void {
    for (const key of [...this.counters.keys()]) {
      if (this.abstractRestartsAfterBreak(key)) this.counters.delete(key);
    }
  }

  /** The list level bound to paragraph style `styleId` via `w:lvl/w:pStyle` (§17.9.10), if any. */
  styleBinding(styleId: string): StyleNumBinding | undefined {
    return this.defs.styleToNumPr?.get(styleId);
  }

  next(numId: string, ilvlIn: number): ListMarker | undefined {
    const num = this.defs.nums.get(numId);
    if (num === undefined) return undefined;
    const abs = this.defs.abstractNums.get(num.abstractNumId);
    const ilvl = Math.max(0, Math.min(8, ilvlIn));
    const level = this.levelFor(num, abs, ilvl);
    if (level === undefined) return undefined;

    const hasOverride = num.startOverrides.size > 0 || num.levelOverrides.size > 0;
    const key = hasOverride ? `num:${num.numId}` : `abs:${num.abstractNumId}`;
    let counts = this.counters.get(key);
    if (counts === undefined) {
      counts = new Array<number | undefined>(9).fill(undefined);
      this.counters.set(key, counts);
    }

    const startOf = (lvl: NumLevel): number => num.startOverrides.get(lvl.ilvl) ?? lvl.start;
    const prev = counts[ilvl];
    counts[ilvl] = prev === undefined ? startOf(level) : prev + 1;

    // Restart deeper levels (ECMA-376 §17.9.11): lvlRestart is 1-based; 0 = never; absent = any higher level (j - 1).
    for (let j = ilvl + 1; j < 9; j++) {
      const deeper = this.levelFor(num, abs, j);
      const restart = deeper?.lvlRestart;
      if (restart === 0) continue;
      const threshold = restart === undefined ? j - 1 : restart - 1;
      if (ilvl <= threshold) counts[j] = undefined;
    }

    const ordered = level.numFmt !== 'bullet' && level.numFmt !== 'none';
    let markerText: string;
    if (level.numFmt === 'bullet') {
      markerText = normalizeBullet(level.lvlText);
    } else {
      markerText = level.lvlText.replace(/%([1-9])/g, (_m, d: string) => {
        const idx = Number(d) - 1;
        const lvl = this.levelFor(num, abs, idx);
        const value = counts[idx] === undefined ? (lvl ? startOf(lvl) : 1) : (counts[idx] as number);
        const fmt = level.isLgl && idx !== ilvl ? 'decimal' : (lvl?.numFmt ?? 'decimal');
        return formatNumber(value, fmt === 'bullet' ? 'decimal' : fmt);
      });
    }

    const markerStyle = markerRunStyle(level.rPr);
    const count = counts[ilvl] as number;
    return {
      meta: {
        listId: key,
        level: ilvl,
        ordered,
        markerText,
        ...(markerStyle !== undefined ? { markerStyle } : {}),
        ...(ordered ? { start: count } : {}),
      },
      pPr: mergeParaProps({}, level.pPr),
      rPr: level.rPr,
      suff: level.suff,
    };
  }
}
