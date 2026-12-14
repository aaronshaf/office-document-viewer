import type { ListItemMeta, RunStyle } from '../../ir/types.js';
import { parseXml, childElements, type XmlElement } from '../../xml/parser.js';
import { NS } from '../../xml/namespaces.js';
import type { Theme } from '../ooxml/theme.js';
import { parseIntAttr } from '../ooxml/units.js';
import { wAttr, wChild, wChildren, wVal } from '../ooxml/wml.js';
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
}

export interface NumInstance {
  readonly numId: string;
  readonly abstractNumId: string;
  readonly startOverrides: ReadonlyMap<number, number>;
  readonly levelOverrides: ReadonlyMap<number, NumLevel>;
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
    abstractNums.set(id, { id, levels });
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
        abstractNums.set(id, { id, levels: target.levels });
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
    nums.set(numId, { numId, abstractNumId, startOverrides, levelOverrides });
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

export function formatNumber(n: number, numFmt: string): string {
  switch (numFmt) {
    case 'decimal':
      return String(n);
    case 'decimalZero':
      return n >= 0 && n < 10 ? `0${n}` : String(n);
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
  private readonly counters = new Map<string, number[]>();

  constructor(private readonly defs: NumberingDefinitions) {}

  private levelFor(num: NumInstance, abs: AbstractNum | undefined, ilvl: number): NumLevel | undefined {
    return num.levelOverrides.get(ilvl) ?? abs?.levels.get(ilvl);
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
      counts = new Array<number>(9).fill(0);
      this.counters.set(key, counts);
    }

    const startOf = (lvl: NumLevel): number => num.startOverrides.get(lvl.ilvl) ?? lvl.start;
    const prev = counts[ilvl] ?? 0;
    counts[ilvl] = prev === 0 ? startOf(level) : prev + 1;

    // Restart deeper levels.
    for (let j = ilvl + 1; j < 9; j++) {
      const deeper = this.levelFor(num, abs, j);
      const restart = deeper?.lvlRestart;
      if (restart === 0) continue;
      const threshold = restart === undefined ? 0 : restart - 1;
      if (ilvl >= threshold) counts[j] = 0;
    }

    const ordered = level.numFmt !== 'bullet' && level.numFmt !== 'none';
    let markerText: string;
    if (level.numFmt === 'bullet') {
      markerText = normalizeBullet(level.lvlText);
    } else {
      markerText = level.lvlText.replace(/%([1-9])/g, (_m, d: string) => {
        const idx = Number(d) - 1;
        const lvl = this.levelFor(num, abs, idx);
        const value = counts[idx] === 0 || counts[idx] === undefined ? (lvl ? startOf(lvl) : 1) : (counts[idx] as number);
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
