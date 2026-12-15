/**
 * PDF font resolution (ISO 32000 §9): font subtypes, base-14 family mapping, simple-font encodings
 * (`WinAnsiEncoding`, `MacRomanEncoding`, `StandardEncoding`, `PDFDocEncoding`, `/Differences`), `/ToUnicode` CMaps and
 * glyph widths. `/ToUnicode` always takes precedence over `/Encoding` (§9.10.2).
 */
import { isDict, isName, PdfLexer, pdfDocByteToChar, isString, isKeyword, type PdfDict, type PdfObj } from './lexer.js';
import type { PdfReader } from './xref.js';
import {
  decodeSymbolicByte,
  isSymbolicEmbeddedTrueType,
  registerSymbolicEmbeddedTrueType,
} from './embeddedTtf.js';
import { isValidPdfFontSubtype } from './specHelpers.js';
import type { AssetEntry } from '../../ir/types.js';

export interface DecodedGlyph {
  readonly text: string;
  /** Advance in thousandths of text space (before size / spacing). */
  readonly width: number;
  /** `true` for the single-byte code 32 (word spacing applies). */
  readonly isSpace: boolean;
}

export interface PdfFont {
  readonly subtype: string;
  readonly baseFont: string;
  readonly family: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly embedded: boolean;
  readonly vertical: boolean;
  /** Glyph-metric class used for fallback widths and generic-family hints (fixed-pitch inferred from `/Flags` or `/Widths` uniformity). */
  readonly metrics: 'mono' | 'serif' | 'sans';
  /** Advance of the space glyph in thousandths of an em (drives `TJ` regime classification). */
  readonly spaceWidth: number;
  /** Registered embedded symbolic font asset (`font/ttf`), when synthesized for OTS-compliant @font-face. */
  readonly embeddedAssetId?: string;
  /** Decodes a show-string operand. */
  decode(bytes: Uint8Array): DecodedGlyph[];
}

// ---------------------------------------------------------------- encodings

const WIN_ANSI_80: readonly number[] = [
  0x20ac, 0x2022, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x2022, 0x017d, 0x2022,
  0x2022, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x2022, 0x017e, 0x0178,
];

const MAC_ROMAN_80 =
  'ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»… ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ';

const STANDARD_HIGH: Readonly<Record<number, string>> = {
  0x27: '’', 0x60: '‘',
  0xa1: '¡', 0xa2: '¢', 0xa3: '£', 0xa4: '⁄', 0xa5: '¥', 0xa6: 'ƒ', 0xa7: '§', 0xa8: '¤', 0xa9: "'", 0xaa: '“', 0xab: '«',
  0xac: '‹', 0xad: '›', 0xae: 'ﬁ', 0xaf: 'ﬂ', 0xb1: '–', 0xb2: '†', 0xb3: '‡', 0xb4: '·', 0xb6: '¶',
  0xb7: '•', 0xb8: '‚', 0xb9: '„', 0xba: '”', 0xbb: '»', 0xbc: '…', 0xbd: '‰', 0xbf: '¿',
  0xc1: '`', 0xc2: '´', 0xc3: 'ˆ', 0xc4: '˜', 0xc5: '¯', 0xc6: '˘', 0xc7: '˙', 0xc8: '¨', 0xca: '˚', 0xcb: '¸',
  0xcd: '˝', 0xce: '˛', 0xcf: 'ˇ', 0xd0: '—', 0xe1: 'Æ', 0xe3: 'ª', 0xe8: 'Ł', 0xe9: 'Ø', 0xea: 'Œ', 0xeb: 'º',
  0xf1: 'æ', 0xf5: 'ı', 0xf8: 'ł', 0xf9: 'ø', 0xfa: 'œ', 0xfb: 'ß',
};

export type EncodingTable = (string | undefined)[];

function asciiBase(): EncodingTable {
  const t: EncodingTable = new Array<string | undefined>(256).fill(undefined);
  for (let c = 0x20; c < 0x7f; c += 1) t[c] = String.fromCharCode(c);
  return t;
}

export function baseEncoding(name: string): EncodingTable | undefined {
  switch (name) {
    case 'WinAnsiEncoding': {
      const t = asciiBase();
      for (let c = 0x80; c < 0xa0; c += 1) t[c] = String.fromCharCode(WIN_ANSI_80[c - 0x80] as number);
      for (let c = 0xa0; c < 0x100; c += 1) t[c] = String.fromCharCode(c);
      t[0x7f] = '•';
      return t;
    }
    case 'MacRomanEncoding': {
      const t = asciiBase();
      for (let i = 0; i < 128; i += 1) t[0x80 + i] = MAC_ROMAN_80[i] as string;
      return t;
    }
    case 'StandardEncoding': {
      const t = asciiBase();
      for (const [k, v] of Object.entries(STANDARD_HIGH)) t[Number(k)] = v;
      return t;
    }
    case 'PDFDocEncoding': {
      const t = asciiBase();
      for (let c = 0x80; c < 0x100; c += 1) t[c] = pdfDocByteToChar(c);
      return t;
    }
    default:
      return undefined;
  }
}

const ACCENTS: Readonly<Record<string, string>> = {
  grave: '̀', acute: '́', circumflex: '̂', tilde: '̃', macron: '̄', breve: '̆', dotaccent: '̇',
  dieresis: '̈', ring: '̊', hungarumlaut: '̋', caron: '̌', cedilla: '̧', ogonek: '̨',
};

const GLYPH_NAMES: Readonly<Record<string, string>> = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', quotesingle: "'", parenleft: '(',
  parenright: ')', asterisk: '*', plus: '+', comma: ',', hyphen: '-', minus: '−', period: '.', slash: '/', colon: ':', semicolon: ';',
  less: '<', equal: '=', greater: '>', question: '?', at: '@', bracketleft: '[', backslash: '\\', bracketright: ']', asciicircum: '^',
  underscore: '_', grave: '`', braceleft: '{', bar: '|', braceright: '}', asciitilde: '~', bullet: '•', endash: '–',
  emdash: '—', quoteleft: '‘', quoteright: '’', quotedblleft: '“', quotedblright: '”', quotesinglbase: '‚',
  quotedblbase: '„', ellipsis: '…', fi: 'ﬁ', fl: 'ﬂ', ff: 'ﬀ', ffi: 'ﬃ', ffl: 'ﬄ', Euro: '€',
  trademark: '™', copyright: '©', registered: '®', degree: '°', plusminus: '±', multiply: '×', divide: '÷', section: '§',
  paragraph: '¶', dagger: '†', daggerdbl: '‡', periodcentered: '·', guillemotleft: '«', guillemotright: '»',
  guilsinglleft: '‹', guilsinglright: '›', exclamdown: '¡', questiondown: '¿', cent: '¢', sterling: '£', yen: '¥',
  currency: '¤', brokenbar: '¦', dieresis: '¨', macron: '¯', acute: '´', cedilla: '¸', ordfeminine: 'ª', ordmasculine: 'º',
  logicalnot: '¬', mu: 'µ', onesuperior: '¹', twosuperior: '²', threesuperior: '³', onequarter: '¼', onehalf: '½', threequarters: '¾',
  AE: 'Æ', ae: 'æ', Oslash: 'Ø', oslash: 'ø', germandbls: 'ß', Eth: 'Ð', eth: 'ð', Thorn: 'Þ', thorn: 'þ', OE: 'Œ', oe: 'œ',
  Scaron: 'Š', scaron: 'š', Zcaron: 'Ž', zcaron: 'ž', Ydieresis: 'Ÿ', Lslash: 'Ł', lslash: 'ł', dotlessi: 'ı', florin: 'ƒ',
  perthousand: '‰', fraction: '⁄', circumflex: 'ˆ', tilde: '˜', nbspace: ' ', nonbreakingspace: ' ',
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  theta1: 'ϑ', phi1: 'ϕ', omega1: 'ϖ', sigma1: 'ς',
  summation: '∑', product: '∏', integral: '∫', radical: '√', infinity: '∞', notequal: '≠', lessequal: '≤', greaterequal: '≥',
  approxequal: '≈', equivalence: '≡', similar: '∼', similarequal: '≃', congruent: '≅', proportional: '∝', partialdiff: '∂',
  arrowleft: '←', arrowright: '→', arrowup: '↑', arrowdown: '↓', arrowboth: '↔', arrowdblleft: '⇐', arrowdblright: '⇒', arrowdblboth: '⇔',
  checkmark: '✓', asteriskmath: '*', circlecopyrt: '◯', circlemultiply: '⊗', circleplus: '⊕',
  element: '∈', notelement: '∉', propersubset: '⊂', reflexsubset: '⊆', propersuperset: '⊃', reflexsuperset: '⊇',
  union: '∪', intersection: '∩', universal: '∀', existential: '∃', perpendicular: '⊥', emptyset: '∅', aleph: 'ℵ',
  logicaland: '∧', logicalor: '∨', angbracketleft: '⟨', angbracketright: '⟩', bardbl: '‖',
  prime: '′', minute: '′', second: '″', dotmath: '⋅', minusplus: '∓', star: '⋆', diamond: '⋄', openbullet: '◦', filledbox: '■',
  Rfraktur: 'ℜ', Ifraktur: 'ℑ',
};

/** Maps an Adobe glyph name to Unicode text (`uniXXXX`, `uXXXX`, accented Latin, common punctuation, single letters). */
export function glyphNameToUnicode(glyph: string): string | undefined {
  const base = glyph.split('.')[0] ?? glyph;
  const known = GLYPH_NAMES[base];
  if (known !== undefined) return known;
  if (/^[A-Za-z]$/.test(base)) return base;
  let m = /^uni((?:[0-9A-Fa-f]{4})+)$/.exec(base);
  if (m !== null) {
    const hex = m[1] as string;
    let out = '';
    for (let i = 0; i < hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    return out;
  }
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(base);
  if (m !== null) {
    const cp = parseInt(m[1] as string, 16);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : undefined;
  }
  m = /^([A-Za-z])(grave|acute|circumflex|tilde|macron|breve|dotaccent|dieresis|ring|hungarumlaut|caron|cedilla|ogonek)$/.exec(base);
  if (m !== null) return ((m[1] as string) + (ACCENTS[m[2] as string] as string)).normalize('NFC');
  m = /^[gcC]id(\d+)$/.exec(base);
  if (m !== null) return undefined;
  return undefined;
}

// ---------------------------------------------------------------- ToUnicode CMap

export interface CMap {
  /** Byte lengths declared by `codespacerange` (empty when none). */
  readonly codeLengths: readonly number[];
  readonly spaceRanges: ReadonlyArray<readonly [number, number, number]>;
  lookup(code: number, length: number): string | undefined;
  readonly size: number;
}

const MAX_CMAP_ENTRIES = 1 << 18;

function hexToCode(b: Uint8Array): number {
  let v = 0;
  for (const x of b) v = v * 256 + x;
  return v;
}

function utf16beToString(b: Uint8Array): string {
  let out = '';
  if (b.length === 1) return String.fromCharCode(b[0] as number);
  for (let i = 0; i + 1 < b.length; i += 2) out += String.fromCharCode(((b[i] as number) << 8) | (b[i + 1] as number));
  return out;
}

/** Parses a `/ToUnicode` CMap (`beginbfchar`, `beginbfrange`, `begincodespacerange`). */
export function parseToUnicodeCMap(data: Uint8Array): CMap {
  const maps = new Map<number, Map<number, string>>();
  const spaces: Array<readonly [number, number, number]> = [];
  const lengths = new Set<number>();
  let size = 0;
  const put = (len: number, code: number, text: string): void => {
    if (size >= MAX_CMAP_ENTRIES) return;
    let m = maps.get(len);
    if (m === undefined) {
      m = new Map();
      maps.set(len, m);
    }
    m.set(code, text);
    size += 1;
  };
  const lx = new PdfLexer(data, 0, { refs: false });
  let mode: 'none' | 'char' | 'range' | 'space' = 'none';
  let pending: PdfObj[] = [];
  for (let guard = 0; guard < 4_000_000; guard += 1) {
    const o = lx.next();
    if (o === undefined) break;
    if (isKeyword(o)) {
      switch (o.v) {
        case 'beginbfchar': mode = 'char'; pending = []; break;
        case 'beginbfrange': mode = 'range'; pending = []; break;
        case 'begincodespacerange': mode = 'space'; pending = []; break;
        case 'endbfchar': case 'endbfrange': case 'endcodespacerange': mode = 'none'; pending = []; break;
        default: break;
      }
      continue;
    }
    if (mode === 'none') continue;
    pending.push(o);
    if (mode === 'char' && pending.length === 2) {
      const [s, d] = pending;
      if (isString(s) && isString(d)) put(s.b.length, hexToCode(s.b), utf16beToString(d.b));
      pending = [];
    } else if (mode === 'space' && pending.length === 2) {
      const [lo, hi] = pending;
      if (isString(lo) && isString(hi)) {
        lengths.add(lo.b.length);
        spaces.push([lo.b.length, hexToCode(lo.b), hexToCode(hi.b)]);
      }
      pending = [];
    } else if (mode === 'range' && pending.length === 3) {
      const [lo, hi, dst] = pending;
      if (isString(lo) && isString(hi)) {
        const len = lo.b.length;
        const a = hexToCode(lo.b);
        const z = Math.min(hexToCode(hi.b), a + 0xffff);
        if (Array.isArray(dst)) {
          for (let k = 0; k <= z - a && k < dst.length; k += 1) {
            const e = dst[k];
            if (isString(e as PdfObj)) put(len, a + k, utf16beToString((e as { b: Uint8Array }).b));
          }
        } else if (isString(dst)) {
          const base = utf16beToString(dst.b);
          const last = base.length > 0 ? base.charCodeAt(base.length - 1) : 0;
          for (let k = 0; k <= z - a; k += 1) put(len, a + k, base.slice(0, -1) + String.fromCharCode(last + k));
        }
      }
      pending = [];
    }
  }
  return {
    codeLengths: [...lengths].sort((a, b) => a - b),
    spaceRanges: spaces,
    size,
    lookup: (code, length) => maps.get(length)?.get(code),
  };
}

// ---------------------------------------------------------------- widths

const HELVETICA_WIDTHS: readonly number[] = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
  278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500,
  334, 260, 334, 584,
];
const TIMES_WIDTHS: readonly number[] = [
  250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444, 921,
  722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722, 556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611,
  333, 278, 333, 469, 500, 333,
  444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500, 500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444,
  480, 200, 480, 541,
];

type Metrics = 'sans' | 'serif' | 'mono';

function builtinWidth(kind: Metrics, ch: string): number {
  if (kind === 'mono') return 600;
  const cp = ch.length > 0 ? ch.charCodeAt(0) : 32;
  const table = kind === 'sans' ? HELVETICA_WIDTHS : TIMES_WIDTHS;
  if (cp >= 32 && cp <= 126) return table[cp - 32] as number;
  if (cp >= 0x4e00 && cp <= 0x9fff) return 1000;
  return kind === 'sans' ? 556 : 500;
}

// ---------------------------------------------------------------- family mapping

interface FamilyInfo {
  readonly family: string;
  readonly metrics: Metrics;
}

/** Strips a subset prefix (`ABCDEF+`). */
export function stripSubsetPrefix(baseFont: string): string {
  return /^[A-Z]{6}\+/.test(baseFont) ? baseFont.slice(7) : baseFont;
}

function mapFamily(baseFont: string, flags: number | undefined): FamilyInfo {
  const raw = stripSubsetPrefix(baseFont);
  const lower = raw.toLowerCase().replace(/[\s_]/g, '');
  if (/^(symbol)/.test(lower)) return { family: 'Symbol', metrics: 'sans' };
  if (/^zapfdingbats/.test(lower)) return { family: 'Zapf Dingbats', metrics: 'sans' };
  if (/courier|consolas|mono|typewriter|lucidaconsole|menlo|nimbusmonl/.test(lower)) {
    return { family: /courier|nimbusmonl/.test(lower) ? 'Courier New' : cleanName(raw), metrics: 'mono' };
  }
  // pdfTeX Computer Modern font names (ISO 32000-1 §9.6.2 BaseFont).
  if (/^(?:cmtt|cmsltt)\d*$/.test(lower)) return { family: 'Courier New', metrics: 'mono' };
  if (/^cmsy\d*$/.test(lower)) return { family: 'Symbol', metrics: 'sans' };
  if (/^(?:cmmi|cmr|cmex|cmbx|cmb|cmti|cmsl|cmcsc|cmbxti|cmbxsl)\d*$/.test(lower)) {
    return { family: 'Times New Roman', metrics: 'serif' };
  }
  if (/^cmss[a-z]*\d*$/.test(lower)) return { family: 'Helvetica', metrics: 'sans' };
  if (/helvetica|arial|liberationsans|nimbussans|nimbussanl/.test(lower)) {
    const base = /helvetica|nimbussan/.test(lower) ? 'Helvetica' : 'Arial';
    if (/(?:[-,]bdou\b|outline)/i.test(raw)) return { family: `${base} Outline`, metrics: 'sans' };
    if (/(?:[-,]blk(?:cn|cond)\b|black.*cond|heavy.*cond)/i.test(raw)) return { family: `${base} Black Condensed`, metrics: 'sans' };
    if (/(?:[-,](?:bd)?cn(?:o)?\b|cond|condensed|narrow)/i.test(raw)) return { family: `${base} Condensed`, metrics: 'sans' };
    if (/(?:[-,]blk\b|black|heavy)/i.test(raw)) return { family: `${base} Black`, metrics: 'sans' };
    return { family: base, metrics: 'sans' };
  }
  // URW Nimbus Roman No9 L matches Times New Roman metrics (§9.8.1 font substitution).
  if (/timesnewroman|times|liberationserif|nimbusrom|tinos/.test(lower)) return { family: 'Times New Roman', metrics: 'serif' };
  const name = cleanName(raw);
  if (/serif/.test(lower) && !/sans/.test(lower)) return { family: name, metrics: 'serif' };
  if (flags !== undefined) {
    if ((flags & 1) !== 0) return { family: name, metrics: 'mono' };
    if ((flags & 2) !== 0) return { family: name, metrics: 'serif' };
  }
  return { family: name, metrics: 'sans' };
}

/** `Calibri-BoldItalic` → `Calibri`; `ArialMT` → `Arial`; `TimesNewRomanPS-BoldMT` → `Times New Roman`. */
function cleanName(raw: string): string {
  let n = raw.replace(/[-,](Bold|Italic|Oblique|BoldItalic|BoldOblique|Regular|Roman|Medium|Light|Semibold|Demi|Black|Heavy)(MT|PS)?.*$/i, '');
  n = n.replace(/(MT|PSMT|PS)$/, '');
  n = n.replace(/([a-z])([A-Z])/g, '$1 $2');
  n = n.replace(/[-_]/g, ' ').trim();
  return n === '' ? raw : n;
}

/** Reads bold/italic bits from embedded TrueType/OpenType `head.macStyle` and `OS/2` tables (ISO/IEC 14496-22). */
function readTrueTypeStyle(ttf: Uint8Array): { bold: boolean; italic: boolean } {
  if (ttf.length < 12) return { bold: false, italic: false };
  const dv = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
  const sfnt = dv.getUint32(0);
  if (sfnt !== 0x00010000 && sfnt !== 0x74727565 && sfnt !== 0x4f54544f) {
    return { bold: false, italic: false };
  }
  const numTables = Math.min(64, dv.getUint16(4));
  let bold = false;
  let italic = false;
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    if (rec + 16 > ttf.length) break;
    const tag = dv.getUint32(rec);
    const off = dv.getUint32(rec + 8);
    const len = dv.getUint32(rec + 12);
    if (tag === 0x68656164 && len >= 46 && off + 46 <= ttf.length) {
      // `head.macStyle` (offset 44): bit 0 = Bold, bit 1 = Italic.
      const macStyle = dv.getUint16(off + 44);
      if ((macStyle & 1) !== 0) bold = true;
      if ((macStyle & 2) !== 0) italic = true;
    } else if (tag === 0x4f532f32 && len >= 64 && off + 64 <= ttf.length) {
      // `OS/2.usWeightClass` (offset 4) and `OS/2.fsSelection` (offset 62).
      const weightClass = dv.getUint16(off + 4);
      const fsSel = dv.getUint16(off + 62);
      if (weightClass >= 600 || (fsSel & 32) !== 0) bold = true;
      if ((fsSel & 1) !== 0 || (fsSel & 512) !== 0) italic = true;
    }
  }
  return { bold, italic };
}

function detectStyle(baseFont: string, desc: PdfDict | undefined, reader: PdfReader): { bold: boolean; italic: boolean } {
  const n = stripSubsetPrefix(baseFont);
  const lower = n.toLowerCase();
  // ISO 32000-1 §9.8.1 Table 122: match full weight/slant names as well as standard PS/OT abbreviations (-Bd, -BdIt, -BlkCn, -It, -Obl) and URW/CM conventions.
  let bold = /(?:bold|black|heavy|demi(?!.*light)|semibold|extrabold|ultrabold|[-,]bd(?:it|cn|cond|ou)?\b|[-,]blk(?:cn|cond)?\b)/i.test(n)
    || /^(?:cmbx|cmb|cmssbx|cmssdc|sfbx|sfsx|sfxc)/i.test(lower);
  // URW NimbusRomNo9L-Medi / NimbusSanL-Medi serves as Times/Helvetica Bold in pdfTeX when FontWeight is absent.
  const weight = desc !== undefined ? reader.num(desc.m.get('FontWeight')) : undefined;
  if (weight !== undefined && weight >= 600) bold = true;
  else if (weight === undefined && /[-,]medi(?:ital)?\b/i.test(n)) bold = true;

  let italic = /(?:italic|obli(?:que)?\b|ital\b|[-,](?:bd)?it\b|[-,]obl\b|[-,](?:bd)?(?:cn)?o\b|slant)/i.test(n)
    || /^(?:cmti|cmsl|cmbxti|cmbxsl|cmssi|sfti|sfsl|sfsi|sfso)/i.test(lower);
  if (desc !== undefined) {
    const flags = reader.num(desc.m.get('Flags'));
    if (flags !== undefined) {
      if ((flags & 64) !== 0) italic = true;
      if ((flags & 0x40000) !== 0) bold = true;
    }
    const angle = reader.num(desc.m.get('ItalicAngle'));
    if (angle !== undefined && angle !== 0) italic = true;
    if ((!bold || !italic) && desc.m.has('FontFile2')) {
      const ff2 = reader.stream(desc.m.get('FontFile2'));
      if (ff2 !== undefined) {
        const tt = readTrueTypeStyle(reader.decoded(ff2));
        if (tt.bold) bold = true;
        if (tt.italic) italic = true;
      }
    }
  }
  return { bold, italic };
}

// ---------------------------------------------------------------- font construction

const FALLBACK_SPACE: DecodedGlyph = { text: ' ', width: 278, isSpace: true };

/** Builds a decoder for a `/Font` dictionary. Unknown / dangling fonts decode as Latin-1 with Helvetica metrics. */
export function resolveFont(
  reader: PdfReader,
  fontObj: PdfObj | undefined,
  assets?: Record<string, AssetEntry>,
): PdfFont {
  const dict = reader.dict(fontObj);
  if (dict === undefined) return fallbackFont();
  const subtype = reader.name(dict.m.get('Subtype')) ?? 'Type1';
  if (!isValidPdfFontSubtype(subtype)) reader.diag.warn('PDF_FONT_SUBTYPE', 'pdf', `Unknown font subtype /${subtype}`);
  const baseFont = reader.name(dict.m.get('BaseFont')) ?? reader.name(dict.m.get('Name')) ?? 'Helvetica';
  const toUnicodeStream = reader.stream(dict.m.get('ToUnicode'));
  const toUnicode = toUnicodeStream !== undefined ? parseToUnicodeCMap(reader.decoded(toUnicodeStream)) : undefined;

  if (subtype === 'Type0') return buildType0(reader, dict, baseFont, toUnicode);

  const desc = reader.dict(dict.m.get('FontDescriptor'));
  const flags = desc !== undefined ? reader.num(desc.m.get('Flags')) : undefined;
  const fam = mapFamily(baseFont, flags);
  const style = detectStyle(baseFont, desc, reader);
  const embedded = desc !== undefined && (desc.m.has('FontFile') || desc.m.has('FontFile2') || desc.m.has('FontFile3'));

  // Simple-font encoding.
  const symbolic = flags !== undefined && (flags & 4) !== 0;
  let table: EncodingTable | undefined;
  const enc = reader.resolve(dict.m.get('Encoding') ?? null);
  let baseName: string | undefined;
  let diffs: PdfObj[] | undefined;
  if (isName(enc)) baseName = enc.v;
  else if (isDict(enc)) {
    baseName = reader.name(enc.m.get('BaseEncoding'));
    diffs = reader.array(enc.m.get('Differences'));
  }
  if (baseName !== undefined) table = baseEncoding(baseName);
  if (table === undefined) {
    const stripped = stripSubsetPrefix(baseFont);
    if (/^ZapfDingbats/i.test(stripped)) {
      const z: Array<string | undefined> = new Array(256).fill(undefined);
      const map: Readonly<Record<number, string>> = {
        0x20: ' ', 0x27: '✂', 0x2b: '☛', 0x2c: '☞', 0x33: '✓', 0x34: '✔', 0x35: '✕', 0x36: '✖',
        0x37: '✗', 0x38: '✘', 0x48: '★', 0x49: '☆', 0x6c: '●', 0x6d: '❍', 0x6e: '■', 0x6f: '☐',
        0x70: '☐', 0x71: '☐', 0x72: '☐', 0x73: '▲', 0x74: '▼', 0x75: '◆', 0x76: '❖', 0xd4: '→',
      };
      for (const [k, v] of Object.entries(map)) z[Number(k)] = v;
      table = z;
    } else {
      const fixed = /^Symbol/i.test(stripped);
      table = [...(baseEncoding(subtype === 'TrueType' || symbolic || fixed ? 'WinAnsiEncoding' : 'StandardEncoding') as EncodingTable)];
    }
  } else table = [...table];
  if (diffs !== undefined) {
    let code = 0;
    for (const d of diffs) {
      const r = reader.resolve(d);
      if (typeof r === 'number') code = Math.trunc(r);
      else if (isName(r)) {
        if (code >= 0 && code < 256) table[code] = glyphNameToUnicode(r.v);
        code += 1;
      }
    }
  }

  // Widths.
  const first = reader.num(dict.m.get('FirstChar')) ?? 0;
  const widthsArr = reader.array(dict.m.get('Widths'));
  const widths = widthsArr?.map((w) => reader.num(w) ?? 0);
  const missing = desc !== undefined ? (reader.num(desc.m.get('MissingWidth')) ?? 0) : 0;
  let widthScale = 1;
  if (subtype === 'Type3') {
    const fm = reader.numbers(dict.m.get('FontMatrix'));
    widthScale = ((fm[0] ?? 0.001) * 1000) / 1;
  }

  // pdfTeX emits /Flags 4 (Symbolic only) for subsetted Type 1 fonts, omitting FixedPitch (bit 0). A uniform /Widths
  // table (e.g. 525 across printable ASCII in Computer Modern Typewriter) identifies fixed-pitch faces.
  let metrics: Metrics = fam.metrics;
  let uniformWidth = 0;
  if (widths !== undefined) {
    const positive = widths.filter((w) => w > 0);
    if (positive.length >= 10) {
      const lo = Math.min(...positive);
      const hi = Math.max(...positive);
      if (hi - lo <= 2) {
        uniformWidth = positive.reduce((a, b) => a + b, 0) / positive.length;
        if (metrics !== 'mono') metrics = 'mono';
      }
    }
  }
  let spaceWidth: number;
  if (widths !== undefined && first <= 32 && 32 - first < widths.length && (widths[32 - first] as number) > 0) {
    spaceWidth = Math.round((widths[32 - first] as number) * widthScale);
  } else if (metrics === 'mono') {
    spaceWidth = uniformWidth > 0 ? Math.round(uniformWidth) : 600;
  } else spaceWidth = metrics === 'serif' ? 250 : 278;

  const encTable = table;

  let displayFamily = fam.family;
  let embeddedAssetId: string | undefined;
  let symbolicDecode = false;
  if (assets !== undefined && isSymbolicEmbeddedTrueType(reader, dict, subtype, toUnicode)) {
    const reg = registerSymbolicEmbeddedTrueType(reader, dict, assets, style.bold);
    if (reg !== undefined) {
      displayFamily = reg.cssFamily;
      embeddedAssetId = reg.assetId;
      symbolicDecode = true;
    }
  }

  return {
    subtype,
    baseFont,
    family: displayFamily,
    bold: style.bold,
    italic: style.italic,
    embedded: embedded || embeddedAssetId !== undefined,
    vertical: false,
    metrics,
    spaceWidth,
    ...(embeddedAssetId !== undefined ? { embeddedAssetId } : {}),
    decode(bytes) {
      const out: DecodedGlyph[] = [];
      for (const code of bytes) {
        const mapped = symbolicDecode
          ? decodeSymbolicByte(code)
          : toUnicode?.lookup(code, 1) ?? encTable[code] ?? (code >= 0x20 ? String.fromCharCode(code) : '');
        let w: number | undefined;
        if (widths !== undefined && code >= first && code - first < widths.length) w = (widths[code - first] as number) * widthScale;
        if (w === undefined || (w === 0 && missing > 0)) w = missing > 0 ? missing : builtinWidth(metrics, mapped);
        out.push({ text: mapped, width: w, isSpace: code === 32 });
      }
      return out;
    },
  };
}

function buildType0(reader: PdfReader, dict: PdfDict, baseFont: string, toUnicode: CMap | undefined): PdfFont {
  const descendants = reader.array(dict.m.get('DescendantFonts'));
  const cid = reader.dict(descendants?.[0]);
  const desc = reader.dict(cid?.m.get('FontDescriptor'));
  const flags = desc !== undefined ? reader.num(desc.m.get('Flags')) : undefined;
  const fam = mapFamily(baseFont, flags);
  const style = detectStyle(baseFont, desc, reader);
  const embedded = desc !== undefined && (desc.m.has('FontFile') || desc.m.has('FontFile2') || desc.m.has('FontFile3'));
  const dw = (cid !== undefined ? reader.num(cid.m.get('DW')) : undefined) ?? 1000;
  const wmap = new Map<number, number>();
  const w = cid !== undefined ? reader.array(cid.m.get('W')) : undefined;
  if (w !== undefined) {
    for (let i = 0; i < w.length && wmap.size < 100_000; ) {
      const c1 = reader.num(w[i]);
      const second = reader.resolve(w[i + 1] ?? null);
      if (c1 === undefined) break;
      if (Array.isArray(second)) {
        second.forEach((v, k) => wmap.set(c1 + k, reader.num(v) ?? dw));
        i += 2;
      } else {
        const c2 = reader.num(second);
        const width = reader.num(w[i + 2]);
        if (c2 !== undefined && width !== undefined) for (let c = c1; c <= Math.min(c2, c1 + 65535); c += 1) wmap.set(c, width);
        i += 3;
      }
    }
  }
  const encName = reader.name(dict.m.get('Encoding'));
  const vertical = encName !== undefined && /-V$/.test(encName);
  return {
    subtype: 'Type0',
    baseFont,
    family: fam.family,
    bold: style.bold,
    italic: style.italic,
    embedded,
    vertical,
    metrics: fam.metrics,
    spaceWidth: ((): number => {
      const sp = wmap.get(32);
      return sp !== undefined && sp > 0 ? Math.round(sp) : fam.metrics === 'mono' ? 600 : fam.metrics === 'serif' ? 250 : 278;
    })(),
    decode(bytes) {
      const out: DecodedGlyph[] = [];
      const ranges = toUnicode?.spaceRanges ?? [];
      const lengths = toUnicode?.codeLengths ?? [];
      let i = 0;
      while (i < bytes.length) {
        const remaining = bytes.length - i;
        let len = 0;
        if (ranges.length > 0) {
          for (const l of lengths) {
            if (l > remaining) continue;
            const c = hexToCode(bytes.subarray(i, i + l));
            if (ranges.some(([sl, lo, hi]) => sl === l && c >= lo && c <= hi)) {
              len = l;
              break;
            }
          }
          if (len === 0) len = Math.min(lengths[0] ?? 1, remaining);
        } else len = Math.min(2, remaining);
        const code = hexToCode(bytes.subarray(i, i + len));
        const text = toUnicode?.lookup(code, len) ?? (code >= 0x20 ? String.fromCodePoint(Math.min(code, 0x10ffff)) : '');
        out.push({ text, width: wmap.get(code) ?? dw, isSpace: len === 1 && code === 32 });
        i += len;
      }
      return out;
    },
  };
}

export function fallbackFont(): PdfFont {
  return {
    subtype: 'Type1',
    baseFont: 'Helvetica',
    family: 'Helvetica',
    bold: false,
    italic: false,
    embedded: false,
    vertical: false,
    metrics: 'sans',
    spaceWidth: 278,
    decode(bytes) {
      return Array.from(bytes, (c) => (c === 32 ? FALLBACK_SPACE : { text: c >= 0x20 ? String.fromCharCode(c) : '', width: builtinWidth('sans', String.fromCharCode(c)), isSpace: false }));
    },
  };
}
