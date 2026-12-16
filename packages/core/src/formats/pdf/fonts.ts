/**
 * PDF font resolution (ISO 32000 §9): font subtypes, base-14 family mapping, simple-font encodings
 * (`WinAnsiEncoding`, `MacRomanEncoding`, `StandardEncoding`, `PDFDocEncoding`, `/Differences`), `/ToUnicode` CMaps,
 * glyph widths, and OTS-valid embedded font extraction (`/FontFile2`, `/FontFile3` `Type1C` / `CIDFontType0C` / `OpenType`).
 * `/ToUnicode` always takes precedence over `/Encoding` (§9.10.2).
 */
import { getLoadedWasmMedia, loadWasmMediaSync, type WasmMediaModule } from '@office-document-viewer/wasm-media';
import { isDict, isName, isRef, isStream, PdfLexer, pdfDocByteToChar, isString, isKeyword, type PdfDict, type PdfObj, type PdfStream } from './lexer.js';
import type { PdfReader } from './xref.js';
import {
  decodeSymbolicByte,
  extractMacintoshOrSymbolCmap,
  extractTtfPostGlyphNames,
  extractUnicodeCmap,
  isSymbolicEmbeddedTrueType,
  isValidOpenTypeOrTrueTypeSfnt,
  MAX_EMBEDDED_FONT_BYTES,
  MAX_TOTAL_EMBEDDED_FONT_BYTES,
  parseSfntTables,
  readTtfNumGlyphs,
  registerSymbolicEmbeddedTrueType,
  repairNonSymbolicTtfSubset,
  TAG,
  type TtfCodepointMapping,
} from './embeddedTtf.js';
import { isValidPdfFontSubtype } from './specHelpers.js';
import type { AssetEntry } from '../../ir/types.js';

export interface DecodedGlyph {
  readonly text: string;
  /** Advance in thousandths of text space (before size / spacing). */
  readonly width: number;
  /** Downward advance in thousandths of text space when `vertical` writing mode is active (`/W2`, §9.4.4). */
  readonly verticalAdvance?: number;
  /** `true` for the single-byte code 32 (word spacing applies). */
  readonly isSpace: boolean;
}

export interface Type3FontHandle {
  readonly fontMatrix: readonly [number, number, number, number, number, number];
  readonly resources?: PdfDict;
  readonly firstChar: number;
  readonly widths?: readonly number[];
  readonly widthScale: number;
  readonly procName: (code: number) => string | undefined;
  readonly procStream: (name: string) => PdfStream | undefined;
}

export interface PdfFont {
  readonly subtype: string;
  readonly baseFont: string;
  readonly family: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly embedded: boolean;
  readonly vertical: boolean;
  /** Type 3 `/CharProcs` vector glyph runner (ISO 32000-1 §9.6.4). */
  readonly type3?: Type3FontHandle;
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
  const t: (string | undefined)[] = new Array(256).fill(undefined);
  for (let c = 0x20; c < 0x7f; c += 1) t[c] = String.fromCharCode(c);
  return t;
}

const ASCII_GLYPH_NAMES: readonly string[] = [
  'space', 'exclam', 'quotedbl', 'numbersign', 'dollar', 'percent', 'ampersand', 'quotesingle',
  'parenleft', 'parenright', 'asterisk', 'plus', 'comma', 'hyphen', 'period', 'slash',
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'colon', 'semicolon', 'less', 'equal', 'greater', 'question', 'at',
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
  'bracketleft', 'backslash', 'bracketright', 'asciicircum', 'underscore', 'grave',
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
  'braceleft', 'bar', 'braceright', 'asciitilde',
];

const WIN_ANSI_HIGH_NAMES: readonly (string | undefined)[] = [
  'Euro', undefined, 'quotesinglbase', 'florin', 'quotedblbase', 'ellipsis', 'dagger', 'daggerdbl',
  'circumflex', 'perthousand', 'Scaron', 'guilsinglleft', 'OE', undefined, 'Zcaron', undefined,
  undefined, 'quoteleft', 'quoteright', 'quotedblleft', 'quotedblright', 'bullet', 'endash', 'emdash',
  'tilde', 'trademark', 'scaron', 'guilsinglright', 'oe', undefined, 'zcaron', 'Ydieresis',
  'nbspace', 'exclamdown', 'cent', 'sterling', 'currency', 'yen', 'brokenbar', 'section',
  'dieresis', 'copyright', 'ordfeminine', 'guillemotleft', 'logicalnot', 'sfthyphen', 'registered', 'macron',
  'degree', 'plusminus', 'twosuperior', 'threesuperior', 'acute', 'mu', 'paragraph', 'periodcentered',
  'cedilla', 'onesuperior', 'ordmasculine', 'guillemotright', 'onequarter', 'onehalf', 'threequarters', 'questiondown',
  'Agrave', 'Aacute', 'Acircumflex', 'Atilde', 'Adieresis', 'Aring', 'AE', 'Ccedilla',
  'Egrave', 'Eacute', 'Ecircumflex', 'Edieresis', 'Igrave', 'Iacute', 'Icircumflex', 'Idieresis',
  'Eth', 'Ntilde', 'Ograve', 'Oacute', 'Ocircumflex', 'Otilde', 'Odieresis', 'multiply',
  'Oslash', 'Ugrave', 'Uacute', 'Ucircumflex', 'Udieresis', 'Yacute', 'Thorn', 'germandbls',
  'agrave', 'aacute', 'acircumflex', 'atilde', 'adieresis', 'aring', 'ae', 'ccedilla',
  'egrave', 'eacute', 'ecircumflex', 'edieresis', 'igrave', 'iacute', 'icircumflex', 'idieresis',
  'eth', 'ntilde', 'ograve', 'oacute', 'ocircumflex', 'otilde', 'odieresis', 'divide',
  'oslash', 'ugrave', 'uacute', 'ucircumflex', 'udieresis', 'yacute', 'thorn', 'ydieresis',
];

const MAC_ROMAN_HIGH_NAMES: readonly string[] = (
  'Adieresis Aring Ccedilla Eacute Ntilde Odieresis Udieresis aacute agrave acircumflex adieresis atilde aring ccedilla eacute egrave ' +
  'ecircumflex edieresis iacute igrave icircumflex idieresis ntilde oacute ograve ocircumflex odieresis otilde uacute ugrave ucircumflex udieresis ' +
  'dagger degree cent sterling section bullet paragraph germandbls registered copyright trademark acute dieresis notequal AE Oslash ' +
  'infinity plusminus lessequal greaterequal yen mu partialdiff summation product pi integral ordfeminine ordmasculine Omega ae oslash ' +
  'questiondown exclamdown logicalnot radical florin approxequal Delta guillemotleft guillemotright ellipsis nbspace Agrave Atilde Otilde OE oe ' +
  'endash emdash quotedblleft quotedblright quoteleft quoteright divide lozenge ydieresis Ydieresis fraction Euro guilsinglleft guilsinglright fi fl ' +
  'daggerdbl periodcentered quotesinglbase quotedblbase perthousand Acircumflex Ecircumflex Aacute Edieresis Egrave Iacute Icircumflex Idieresis Igrave Oacute Ocircumflex ' +
  'apple Ograve Uacute Ucircumflex Ugrave dotlessi circumflex tilde macron breve dotaccent ring cedilla hungarumlaut ogonek caron'
).split(' ');

const STANDARD_HIGH_NAMES: Readonly<Record<number, string>> = {
  0x27: 'quoteright', 0x60: 'quoteleft',
  0xa1: 'exclamdown', 0xa2: 'cent', 0xa3: 'sterling', 0xa4: 'fraction', 0xa5: 'yen', 0xa6: 'florin', 0xa7: 'section', 0xa8: 'currency',
  0xa9: 'quotesingle', 0xaa: 'quotedblleft', 0xab: 'guillemotleft', 0xac: 'guilsinglleft', 0xad: 'guilsinglright', 0xae: 'fi', 0xaf: 'fl',
  0xb1: 'endash', 0xb2: 'dagger', 0xb3: 'daggerdbl', 0xb4: 'periodcentered', 0xb6: 'paragraph', 0xb7: 'bullet', 0xb8: 'quotesinglbase',
  0xb9: 'quotedblbase', 0xba: 'quotedblright', 0xbb: 'guillemotright', 0xbc: 'ellipsis', 0xbd: 'perthousand', 0xbf: 'questiondown',
  0xc1: 'grave', 0xc2: 'acute', 0xc3: 'circumflex', 0xc4: 'tilde', 0xc5: 'macron', 0xc6: 'breve', 0xc7: 'dotaccent', 0xc8: 'dieresis',
  0xca: 'ring', 0xcb: 'cedilla', 0xcd: 'hungarumlaut', 0xce: 'ogonek', 0xcf: 'caron', 0xd0: 'emdash', 0xe1: 'AE', 0xe3: 'ordfeminine',
  0xe8: 'Lslash', 0xe9: 'Oslash', 0xea: 'OE', 0xeb: 'ordmasculine', 0xf1: 'ae', 0xf5: 'dotlessi', 0xf8: 'lslash', 0xf9: 'oslash', 0xfa: 'oe', 0xfb: 'germandbls',
};

function asciiGlyphBase(): (string | undefined)[] {
  const t: (string | undefined)[] = new Array(256).fill(undefined);
  for (let c = 0x20; c <= 0x7e; c += 1) t[c] = ASCII_GLYPH_NAMES[c - 0x20];
  return t;
}

function baseEncodingGlyphNames(name: string): (string | undefined)[] | undefined {
  switch (name) {
    case 'WinAnsiEncoding': {
      const t = asciiGlyphBase();
      for (let i = 0; i < 128; i += 1) t[0x80 + i] = WIN_ANSI_HIGH_NAMES[i];
      t[0x7f] = 'bullet';
      return t;
    }
    case 'MacRomanEncoding': {
      const t = asciiGlyphBase();
      for (let i = 0; i < 128; i += 1) t[0x80 + i] = MAC_ROMAN_HIGH_NAMES[i];
      return t;
    }
    case 'StandardEncoding': {
      const t = asciiGlyphBase();
      for (const [k, v] of Object.entries(STANDARD_HIGH_NAMES)) t[Number(k)] = v;
      return t;
    }
    case 'PDFDocEncoding':
      return asciiGlyphBase();
    default:
      return undefined;
  }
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
  summation: '∑', summationdisplay: '∑', summationtext: '∑', product: '∏', productdisplay: '∏',
  integral: '∫', integraldisplay: '∫', integraltext: '∫', radical: '√', infinity: '∞', notequal: '≠', lessequal: '≤', greaterequal: '≥',
  approxequal: '≈', equivalence: '≡', similar: '∼', similarequal: '≃', congruent: '≅', proportional: '∝', partialdiff: '∂', nabla: '∇',
  arrowleft: '←', arrowright: '→', arrowup: '↑', arrowdown: '↓', arrowboth: '↔', arrowdblleft: '⇐', arrowdblright: '⇒', arrowdblboth: '⇔',
  checkmark: '✓', asteriskmath: '*', circlecopyrt: '◯', circleminus: '⊖', circlemultiply: '⊗', circleplus: '⊕',
  element: '∈', notelement: '∉', propersubset: '⊂', reflexsubset: '⊆', propersuperset: '⊃', reflexsuperset: '⊇',
  union: '∪', intersection: '∩', universal: '∀', existential: '∃', perpendicular: '⊥', emptyset: '∅', aleph: 'ℵ',
  logicaland: '∧', logicalor: '∨', angbracketleft: '⟨', angbracketright: '⟩', bardbl: '‖',
  parenleftbig: '(', parenleftBig: '(', parenleftbigg: '(', parenlefttp: '(', parenleftbt: '(',
  parenrightbig: ')', parenrightBig: ')', parenrightbigg: ')', parenrighttp: ')', parenrightbt: ')',
  spade: '♠', club: '♣', heart: '♥', diamond: '♦',
  prime: '′', minute: '′', second: '″', dotmath: '⋅', minusplus: '∓', star: '⋆', openbullet: '◦', filledbox: '■',
  Rfraktur: 'ℜ', Ifraktur: 'ℑ',
  lozenge: '◊', sfthyphen: '-', softhyphen: '-', breve: '˘', dotaccent: '˙', ring: '˚', hungarumlaut: '˝', ogonek: '˛', caron: 'ˇ',
  longst: 'ﬅ', st: 'ﬆ',
};

/** Maps an Adobe glyph name to Unicode text (`uniXXXX`, `uXXXX`, accented Latin, ligatures, common punctuation, single letters). */
export function glyphNameToUnicode(glyph: string): string | undefined {
  const base = glyph.split('.')[0] ?? glyph;
  if (base === '') return undefined;
  const known = GLYPH_NAMES[base];
  if (known !== undefined) return known;
  if (base.includes('_')) {
    const parts = base.split('_');
    let out = '';
    for (const part of parts) {
      if (part === '') return undefined;
      const resolved = glyphNameToUnicode(part);
      if (resolved === undefined) return undefined;
      out += resolved;
    }
    return out;
  }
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
  entries(): Iterable<readonly [number, number, string]>;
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
    *entries(): Iterable<readonly [number, number, string]> {
      for (const [len, m] of maps) {
        for (const [code, text] of m) {
          yield [len, code, text] as const;
        }
      }
    },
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
  if (/(?:bookantiqua|palatino|garamond|agaramond|georgia|cambria|minion|sabon|caslon|baskerville|bembo|charter|bookman|century|didot|bodoni|lucidabright|milaserif|miloserif|ebgaramond|libertine|crimson|merriweather|lora|constantia|utopia|charis|gentium|hoefler)/.test(lower)) {
    return { family: name, metrics: 'serif' };
  }
  return { family: name, metrics: 'sans' };
}

/** `Calibri-BoldItalic` → `Calibri`; `ArialMT` → `Arial`; `TimesNewRomanPS-BoldMT` → `Times New Roman`. */
function cleanName(raw: string): string {
  let n = raw.replace(/[-,](Bold|Italic|Oblique|BoldItalic|BoldOblique|Ita(?:l|lic)?|Text(?:Ita(?:l|lic)?)?|MedIta(?:l|lic)?|RegIta(?:l|lic)?|BookIta(?:l|lic)?|Regular|Roman|Medium|Light|Semibold|Demi|Black|Heavy)(MT|PS)?.*$/i, '');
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

  let italic = /(?:italic|obli(?:que)?\b|ital\b|[-,](?:bd)?it\b|(?:[-,]|text|bold|med(?:ium)?|reg(?:ular)?|demi|semi(?:bold)?|light|book|heavy|black|bd)ita\b|[-,]obl\b|[-,](?:bd)?(?:cn)?o\b|slant)/i.test(n)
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

// ---------------------------------------------------------------- embedded font registry

export interface EmbeddedFontMeta {
  readonly cssFamily: string;
  readonly assetId: string;
  readonly baseFont: string;
  readonly logicalFamily: string;
  readonly metrics: Metrics;
  readonly bold: boolean;
  readonly italic: boolean;
}

interface EmbeddedFontRegistry {
  nextId: number;
  totalBytes: number;
  readonly byKey: Map<string, EmbeddedFontMeta>;
  readonly byCssFamily: Map<string, EmbeddedFontMeta>;
}

const embeddedRegistries = new WeakMap<Record<string, AssetEntry>, EmbeddedFontRegistry>();

function getEmbeddedRegistry(assets: Record<string, AssetEntry>): EmbeddedFontRegistry {
  let reg = embeddedRegistries.get(assets);
  if (reg === undefined) {
    reg = { nextId: 0, totalBytes: 0, byKey: new Map(), byCssFamily: new Map() };
    embeddedRegistries.set(assets, reg);
  }
  return reg;
}

/** Metadata for every embedded OTF/TTF font registered into `assets` during PDF parsing. */
export function getEmbeddedFontRegistryMeta(
  assets: Record<string, AssetEntry>,
): ReadonlyMap<string, EmbeddedFontMeta> {
  return embeddedRegistries.get(assets)?.byCssFamily ?? new Map();
}

function getWasmMedia(): WasmMediaModule | undefined {
  return getLoadedWasmMedia() ?? loadWasmMediaSync();
}

function fnv1a32(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  const step = bytes.length > 4096 ? Math.floor(bytes.length / 1024) : 1;
  for (let i = 0; i < bytes.length; i += step) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return `${bytes.length}:${(h >>> 0).toString(16)}`;
}

const LIGATURE_PRESENTATION_CP: Readonly<Record<string, number>> = {
  ff: 0xfb00,
  fi: 0xfb01,
  fl: 0xfb02,
  ffi: 0xfb03,
  ffl: 0xfb04,
  st: 0xfb06,
};

function validToUnicode(cmap: CMap | undefined, code: number, length = 1): string | undefined {
  const tu = cmap?.lookup(code, length);
  return tu !== undefined && tu !== '\uFFFD' && tu !== '\u0000' ? tu : undefined;
}

function ligaturePresentationCp(s: string | undefined): number | undefined {
  return s !== undefined ? LIGATURE_PRESENTATION_CP[s] : undefined;
}

function singleCodepoint(s: string | undefined): number | undefined {
  if (s === undefined || s.length === 0) return undefined;
  const cp = s.codePointAt(0)!;
  if (cp === 0 || cp === 0xfffd) return undefined;
  const expectedLen = cp > 0xffff ? 2 : 1;
  return s.length === expectedLen ? cp : undefined;
}

function readDescriptorAscentDescent(
  reader: PdfReader,
  desc: PdfDict | undefined,
): { readonly ascender?: number; readonly descender?: number } {
  if (desc === undefined) return {};
  const ascRaw = reader.num(desc.m.get('Ascent'));
  const descRaw = reader.num(desc.m.get('Descent'));
  const ascender =
    ascRaw !== undefined && Number.isFinite(ascRaw) && ascRaw > 0
      ? Math.min(32767, Math.round(ascRaw))
      : undefined;
  const descender =
    descRaw !== undefined && Number.isFinite(descRaw) && descRaw !== 0
      ? Math.max(-32768, -Math.abs(Math.round(descRaw)))
      : undefined;
  return {
    ...(ascender !== undefined ? { ascender } : {}),
    ...(descender !== undefined ? { descender } : {}),
  };
}

function registerEmbeddedAsset(
  assets: Record<string, AssetEntry>,
  dedupKey: string,
  bytes: Uint8Array,
  mimeType: 'font/otf' | 'font/ttf',
  meta: Omit<EmbeddedFontMeta, 'cssFamily' | 'assetId'>,
): EmbeddedFontMeta | undefined {
  if (bytes.length === 0 || bytes.length > MAX_EMBEDDED_FONT_BYTES) return undefined;
  const reg = getEmbeddedRegistry(assets);
  const existing = reg.byKey.get(dedupKey);
  if (existing !== undefined) return existing;
  if (reg.totalBytes + bytes.length > MAX_TOTAL_EMBEDDED_FONT_BYTES) return undefined;

  reg.nextId += 1;
  const id = reg.nextId;
  const cssFamily = meta.metrics === 'mono' ? `odv-pdf-emb-${id}-mono` : `odv-pdf-emb-${id}`;
  const assetId = `pdf-emb-font-${id}`;
  const ext = mimeType === 'font/otf' ? 'otf' : 'ttf';
  assets[assetId] = {
    id: assetId,
    mimeType,
    bytes,
    fileName: `${cssFamily}.${ext}`,
  };
  reg.totalBytes += bytes.length;
  const entry: EmbeddedFontMeta = { cssFamily, assetId, ...meta };
  reg.byKey.set(dedupKey, entry);
  reg.byCssFamily.set(cssFamily, entry);
  return entry;
}

function buildMappingSignature(
  mappings: readonly (readonly [number, number])[],
  bold: boolean,
  italic: boolean,
): string {
  let h = (bold ? 1 : 0) | (italic ? 2 : 0);
  for (const [cp, gid] of mappings) {
    h = Math.imul(h ^ cp, 0x01000193);
    h = Math.imul(h ^ gid, 0x01000193);
  }
  return `${mappings.length}:${(h >>> 0).toString(16)}`;
}

function resolveSimpleCffGid(
  glyphName: string | undefined,
  nameToGid: ReadonlyMap<string, number>,
): number | undefined {
  if (glyphName === undefined || glyphName === '' || glyphName === '.notdef') return undefined;
  let gid = nameToGid.get(glyphName);
  if (gid === undefined && (glyphName === 'nbspace' || glyphName === 'nonbreakingspace')) {
    gid = nameToGid.get('space');
  } else if (gid === undefined && glyphName === 'sfthyphen') {
    gid = nameToGid.get('hyphen');
  }
  return gid !== undefined && gid > 0 ? gid : undefined;
}

function tryRegisterOpenTypeStream(
  reader: PdfReader,
  streamObj: PdfObj | undefined,
  rawBytes: Uint8Array,
  assets: Record<string, AssetEntry>,
  meta: Omit<EmbeddedFontMeta, 'cssFamily' | 'assetId'>,
): EmbeddedFontMeta | undefined {
  if (rawBytes.length < 12 || rawBytes.length > MAX_EMBEDDED_FONT_BYTES) return undefined;
  const parsed = parseSfntTables(rawBytes);
  if (parsed === undefined) return undefined;
  const streamKey = `ot:${isRef(streamObj ?? null) ? (streamObj as { n: number }).n : 'inline'}:${fnv1a32(rawBytes)}`;
  const existing = getEmbeddedRegistry(assets).byKey.get(streamKey);
  if (existing !== undefined) return existing;

  if (isValidOpenTypeOrTrueTypeSfnt(rawBytes)) {
    const mimeType = parsed.sfntVersion === 0x4f54544f ? 'font/otf' : 'font/ttf';
    return registerEmbeddedAsset(assets, streamKey, rawBytes, mimeType, meta);
  }
  return undefined;
}

function tryRegisterType1C(
  reader: PdfReader,
  desc: PdfDict,
  streamObj: PdfObj | undefined,
  cffBytes: Uint8Array,
  assets: Record<string, AssetEntry>,
  encTable: EncodingTable,
  glyphNamesByCode: readonly (string | undefined)[],
  toUnicode: CMap | undefined,
  widths: readonly number[] | undefined,
  first: number,
  widthScale: number,
  missing: number,
  meta: Omit<EmbeddedFontMeta, 'cssFamily' | 'assetId'>,
  implicitBuiltInEncoding = false,
  spaceWidth?: number,
): { readonly reg: EmbeddedFontMeta; readonly puaOverrides: ReadonlyMap<number, string> } | undefined {
  const wasm = getWasmMedia();
  if (wasm === undefined || cffBytes.length === 0 || cffBytes.length > MAX_EMBEDDED_FONT_BYTES) {
    return undefined;
  }
  let charset;
  try {
    charset = wasm.extractCffCharset(cffBytes);
  } catch {
    return undefined;
  }
  if (charset.isCid || charset.numGlyphs <= 1) return undefined;

  const nameToGid = new Map<string, number>();
  const unicodeToGid = new Map<string, number>();
  for (let gid = 1; gid < charset.glyphs.length; gid += 1) {
    const name = charset.glyphs[gid]!;
    if (!nameToGid.has(name)) nameToGid.set(name, gid);
    const uni = glyphNameToUnicode(name);
    if (uni !== undefined && !unicodeToGid.has(uni)) unicodeToGid.set(uni, gid);
  }

  const mappings: [number, number][] = [];
  const mappedCps = new Set<number>();
  const widths1000 = new Array<number>(charset.numGlyphs).fill(0);
  const hasWidth = new Array<boolean>(charset.numGlyphs).fill(false);
  const puaOverrides = new Map<number, string>();

  for (let c = 0; c < 256; c += 1) {
    const glyphName = glyphNamesByCode[c];
    const tuValid = validToUnicode(toUnicode, c);
    let gid = resolveSimpleCffGid(glyphName, nameToGid);
    if (gid === undefined && tuValid !== undefined) {
      gid = unicodeToGid.get(tuValid);
    }
    if (gid === undefined && !implicitBuiltInEncoding && encTable[c] !== undefined) {
      gid = unicodeToGid.get(encTable[c]!);
    }
    if (gid === undefined || gid <= 0 || gid >= charset.numGlyphs) continue;

    if (widths !== undefined && c >= first && c - first < widths.length) {
      const w = Math.round((widths[c - first] ?? 0) * widthScale);
      if (w >= 0 && (!hasWidth[gid] || (widths1000[gid] === 0 && w > 0))) {
        widths1000[gid] = w;
        hasWidth[gid] = true;
      }
    }

    const decoded =
      tuValid ??
      encTable[c] ??
      (glyphName !== undefined ? glyphNameToUnicode(glyphName) : undefined);
    const cp = singleCodepoint(decoded) ?? ligaturePresentationCp(decoded);
    if (cp !== undefined) {
      if (!mappedCps.has(cp)) {
        mappedCps.add(cp);
        mappings.push([cp, gid]);
      }
    } else if (decoded === undefined || decoded === '' || decoded === '\uFFFD') {
      const pua = 0xe000 + c;
      if (!mappedCps.has(pua)) {
        mappedCps.add(pua);
        mappings.push([pua, gid]);
        puaOverrides.set(c, String.fromCodePoint(pua));
      }
    }
  }

  // Map any remaining CFF glyphs whose Adobe glyph name resolves to a single codepoint.
  for (let gid = 1; gid < charset.glyphs.length; gid += 1) {
    const name = charset.glyphs[gid]!;
    const cp = singleCodepoint(glyphNameToUnicode(name));
    if (cp !== undefined && !mappedCps.has(cp)) {
      mappedCps.add(cp);
      mappings.push([cp, gid]);
    }
  }

  if (mappings.length === 0) return undefined;

  let widthSum = 0;
  let widthCount = 0;
  for (let gid = 1; gid < widths1000.length; gid += 1) {
    if (hasWidth[gid] && widths1000[gid]! > 0) {
      widthSum += widths1000[gid]!;
      widthCount += 1;
    }
  }
  const fallbackW =
    missing > 0
      ? Math.round(missing)
      : widthCount > 0
        ? Math.round(widthSum / widthCount)
        : meta.metrics === 'mono'
          ? 600
          : 500;
  for (let gid = 0; gid < widths1000.length; gid += 1) {
    if (!hasWidth[gid]) widths1000[gid] = fallbackW;
  }

  const streamPart = isRef(streamObj ?? null)
    ? `ref:${(streamObj as { n: number }).n}`
    : `hash:${fnv1a32(cffBytes)}`;
  const dedupKey = `t1c:${streamPart}:${fnv1a32(cffBytes)}:${buildMappingSignature(mappings, meta.bold, meta.italic)}:${spaceWidth ?? 0}`;
  const existing = getEmbeddedRegistry(assets).byKey.get(dedupKey);
  if (existing !== undefined) return { reg: existing, puaOverrides };

  const { ascender, descender } = readDescriptorAscentDescent(reader, desc);
  let otfBytes: Uint8Array;
  try {
    otfBytes = wasm.wrapCffToOtf({
      cffBytes,
      mappings,
      widths: widths1000,
      bold: meta.bold,
      italic: meta.italic,
      ...(ascender !== undefined ? { ascender } : {}),
      ...(descender !== undefined ? { descender } : {}),
      ...(spaceWidth !== undefined && spaceWidth > 0 ? { spaceWidth } : {}),
    });
  } catch {
    return undefined;
  }
  const reg = registerEmbeddedAsset(assets, dedupKey, otfBytes, 'font/otf', meta);
  return reg !== undefined ? { reg, puaOverrides } : undefined;
}

function isBmpNonPuaScalar(cp: number): boolean {
  return cp > 0 && cp < 0x10000 && !(cp >= 0xe000 && cp <= 0xf8ff);
}

function tryRegisterType1FontFile(
  reader: PdfReader,
  desc: PdfDict,
  streamObj: PdfObj | undefined,
  type1Bytes: Uint8Array,
  assets: Record<string, AssetEntry>,
  encTable: EncodingTable,
  glyphNamesByCode: readonly (string | undefined)[],
  toUnicode: CMap | undefined,
  widths: readonly number[] | undefined,
  first: number,
  widthScale: number,
  missing: number,
  length1: number | undefined,
  meta: Omit<EmbeddedFontMeta, 'cssFamily' | 'assetId'>,
  implicitBuiltInEncoding = false,
  spaceWidth?: number,
): { readonly reg: EmbeddedFontMeta; readonly puaOverrides: ReadonlyMap<number, string> } | undefined {
  const wasm = getWasmMedia();
  if (wasm === undefined || type1Bytes.length === 0 || type1Bytes.length > MAX_EMBEDDED_FONT_BYTES) {
    return undefined;
  }
  let info;
  try {
    info = wasm.extractType1Info(type1Bytes);
  } catch {
    return undefined;
  }
  if (info === null || info.numGlyphs <= 1) return undefined;

  const nameToGid = new Map<string, number>();
  const unicodeToGid = new Map<string, number>();
  for (let gid = 1; gid < info.glyphs.length; gid += 1) {
    const name = info.glyphs[gid]!;
    if (!nameToGid.has(name)) nameToGid.set(name, gid);
    const uni = glyphNameToUnicode(name);
    if (uni !== undefined && !unicodeToGid.has(uni)) unicodeToGid.set(uni, gid);
  }

  const mappings: [number, number][] = [];
  const mappedCps = new Set<number>();
  const widths1000 = new Array<number>(info.numGlyphs).fill(0);
  const hasWidth = new Array<boolean>(info.numGlyphs).fill(false);
  const puaOverrides = new Map<number, string>();

  for (let c = 0; c < 256; c += 1) {
    const encName = glyphNamesByCode[c];
    const builtInName = info.encoding[c];
    const glyphName = encName ?? builtInName;
    const tuValid = validToUnicode(toUnicode, c);
    let gid = resolveSimpleCffGid(glyphName, nameToGid);
    if (gid === undefined && tuValid !== undefined) {
      gid = unicodeToGid.get(tuValid);
    }
    if (gid === undefined && !implicitBuiltInEncoding && encTable[c] !== undefined) {
      gid = unicodeToGid.get(encTable[c]!);
    }
    if (gid === undefined || gid <= 0 || gid >= info.numGlyphs) continue;

    if (widths !== undefined && c >= first && c - first < widths.length) {
      const w = Math.round((widths[c - first] ?? 0) * widthScale);
      if (w >= 0 && (!hasWidth[gid] || (widths1000[gid] === 0 && w > 0))) {
        widths1000[gid] = w;
        hasWidth[gid] = true;
      }
    }

    const decoded =
      tuValid ??
      encTable[c] ??
      (glyphName !== undefined ? glyphNameToUnicode(glyphName) : undefined);
    const cp = singleCodepoint(decoded) ?? ligaturePresentationCp(decoded);
    if (cp !== undefined && isBmpNonPuaScalar(cp)) {
      if (!mappedCps.has(cp)) {
        mappedCps.add(cp);
        mappings.push([cp, gid]);
      }
    } else if (decoded === undefined || decoded === '' || decoded === '\uFFFD') {
      const pua = 0xe000 + c;
      if (!mappedCps.has(pua)) {
        mappedCps.add(pua);
        mappings.push([pua, gid]);
        puaOverrides.set(c, String.fromCodePoint(pua));
      }
    }
  }

  for (let gid = 1; gid < info.glyphs.length; gid += 1) {
    const name = info.glyphs[gid]!;
    const cp = singleCodepoint(glyphNameToUnicode(name));
    if (cp !== undefined && isBmpNonPuaScalar(cp) && !mappedCps.has(cp)) {
      mappedCps.add(cp);
      mappings.push([cp, gid]);
    }
  }

  if (mappings.length === 0) return undefined;

  let widthSum = 0;
  let widthCount = 0;
  for (let gid = 1; gid < widths1000.length; gid += 1) {
    if (hasWidth[gid] && widths1000[gid]! > 0) {
      widthSum += widths1000[gid]!;
      widthCount += 1;
    }
  }
  const fallbackW =
    missing > 0
      ? Math.round(missing)
      : widthCount > 0
        ? Math.round(widthSum / widthCount)
        : meta.metrics === 'mono'
          ? 600
          : 500;
  for (let gid = 0; gid < widths1000.length; gid += 1) {
    if (!hasWidth[gid]) widths1000[gid] = fallbackW;
  }

  const streamPart = isRef(streamObj ?? null)
    ? `ref:${(streamObj as { n: number }).n}`
    : `hash:${fnv1a32(type1Bytes)}`;
  const dedupKey = `t1:${streamPart}:${fnv1a32(type1Bytes)}:${buildMappingSignature(mappings, meta.bold, meta.italic)}:${spaceWidth ?? 0}`;
  const existing = getEmbeddedRegistry(assets).byKey.get(dedupKey);
  if (existing !== undefined) return { reg: existing, puaOverrides };

  const { ascender, descender } = readDescriptorAscentDescent(reader, desc);
  const wrapMeta = {
    bold: meta.bold,
    italic: meta.italic,
    ...(length1 !== undefined && length1 > 0 ? { length1 } : {}),
    ...(ascender !== undefined ? { ascender } : {}),
    ...(descender !== undefined ? { descender } : {}),
    ...(spaceWidth !== undefined && spaceWidth > 0 ? { spaceWidth } : {}),
  };
  let otfBytes: Uint8Array | null;
  try {
    otfBytes = wasm.wrapType1ToOtf(type1Bytes, mappings, widths1000, wrapMeta);
  } catch {
    return undefined;
  }
  if (otfBytes === null) return undefined;
  const reg = registerEmbeddedAsset(assets, dedupKey, otfBytes, 'font/otf', meta);
  return reg !== undefined ? { reg, puaOverrides } : undefined;
}

function tryRegisterCidFontType0C(
  reader: PdfReader,
  desc: PdfDict,
  streamObj: PdfObj | undefined,
  cffBytes: Uint8Array,
  assets: Record<string, AssetEntry>,
  encName: string | undefined,
  toUnicode: CMap | undefined,
  wmap: ReadonlyMap<number, number>,
  dw: number,
  meta: Omit<EmbeddedFontMeta, 'cssFamily' | 'assetId'>,
  spaceWidth?: number,
): EmbeddedFontMeta | undefined {
  if (toUnicode === undefined || toUnicode.size === 0) return undefined;
  if (encName !== undefined && encName !== 'Identity-H' && encName !== 'Identity-V') return undefined;
  const wasm = getWasmMedia();
  if (wasm === undefined || cffBytes.length === 0 || cffBytes.length > MAX_EMBEDDED_FONT_BYTES) {
    return undefined;
  }
  let charset;
  try {
    charset = wasm.extractCffCharset(cffBytes);
  } catch {
    return undefined;
  }
  if (charset.numGlyphs <= 1) return undefined;

  const cidToGid = new Map<number, number>();
  for (let gid = 1; gid < charset.glyphs.length; gid += 1) {
    const g = charset.glyphs[gid]!;
    if (g.startsWith('cid:')) {
      const cidNum = Number(g.slice(4));
      if (Number.isInteger(cidNum) && cidNum >= 0) cidToGid.set(cidNum, gid);
    } else if (!charset.isCid) {
      cidToGid.set(gid, gid);
    }
  }

  const mappings: [number, number][] = [];
  const mappedCps = new Set<number>();
  const widths1000 = new Array<number>(charset.numGlyphs).fill(0);
  const hasWidth = new Array<boolean>(charset.numGlyphs).fill(false);

  for (const [, code, text] of toUnicode.entries()) {
    const gid = cidToGid.get(code);
    if (gid === undefined || gid <= 0 || gid >= charset.numGlyphs) continue;
    const w = wmap.get(code) ?? dw;
    if (!hasWidth[gid] || w > 0) {
      widths1000[gid] = Math.max(0, Math.round(w));
      hasWidth[gid] = true;
    }
    const cp = singleCodepoint(text) ?? ligaturePresentationCp(text);
    if (cp !== undefined && !mappedCps.has(cp)) {
      mappedCps.add(cp);
      mappings.push([cp, gid]);
    }
  }
  if (mappings.length === 0) return undefined;

  const fallbackW = Math.max(0, Math.round(dw));
  for (let gid = 0; gid < widths1000.length; gid += 1) {
    if (!hasWidth[gid]) widths1000[gid] = fallbackW;
  }

  const streamPart = isRef(streamObj ?? null)
    ? `ref:${(streamObj as { n: number }).n}`
    : `hash:${fnv1a32(cffBytes)}`;
  const dedupKey = `cid0c:${streamPart}:${fnv1a32(cffBytes)}:${buildMappingSignature(mappings, meta.bold, meta.italic)}:${spaceWidth ?? 0}`;
  const existing = getEmbeddedRegistry(assets).byKey.get(dedupKey);
  if (existing !== undefined) return existing;

  const { ascender, descender } = readDescriptorAscentDescent(reader, desc);
  let otfBytes: Uint8Array;
  try {
    otfBytes = wasm.wrapCffToOtf({
      cffBytes,
      mappings,
      widths: widths1000,
      bold: meta.bold,
      italic: meta.italic,
      ...(ascender !== undefined ? { ascender } : {}),
      ...(descender !== undefined ? { descender } : {}),
      ...(spaceWidth !== undefined && spaceWidth > 0 ? { spaceWidth } : {}),
    });
  } catch {
    return undefined;
  }
  return registerEmbeddedAsset(assets, dedupKey, otfBytes, 'font/otf', meta);
}

function tryRegisterNonSymbolicSimpleTtf(
  reader: PdfReader,
  desc: PdfDict,
  streamObj: PdfObj | undefined,
  ttfBytes: Uint8Array,
  assets: Record<string, AssetEntry>,
  baseName: string | undefined,
  symbolic: boolean,
  encTable: EncodingTable,
  glyphNamesByCode: readonly (string | undefined)[],
  toUnicode: CMap | undefined,
  widths: readonly number[] | undefined,
  first: number,
  meta: Omit<EmbeddedFontMeta, 'cssFamily' | 'assetId'>,
): EmbeddedFontMeta | undefined {
  if (ttfBytes.length < 12 || ttfBytes.length > MAX_EMBEDDED_FONT_BYTES) return undefined;
  const numGlyphs = readTtfNumGlyphs(ttfBytes);
  if (numGlyphs === undefined || numGlyphs < 1) return undefined;

  const cmapUni = extractUnicodeCmap(ttfBytes);
  const cmapMacSym = extractMacintoshOrSymbolCmap(ttfBytes);
  const postNames = extractTtfPostGlyphNames(ttfBytes);
  if (cmapUni === undefined && cmapMacSym === undefined && postNames === undefined) return undefined;

  const mappings: TtfCodepointMapping[] = [];
  const mappedCps = new Set<number>();
  let activeCount = 0;
  let resolvedCount = 0;

  const hasWidthsTable = widths !== undefined && widths.length > 0;
  for (let c = 0; c < 256; c += 1) {
    const tuValid = validToUnicode(toUnicode, c);
    const glyphName = glyphNamesByCode[c];
    const decoded =
      tuValid ??
      encTable[c] ??
      (glyphName !== undefined ? glyphNameToUnicode(glyphName) : undefined);
    const cp = singleCodepoint(decoded) ?? ligaturePresentationCp(decoded);
    const hasWidthEntry =
      hasWidthsTable && c >= first && c - first < widths.length && (widths[c - first] ?? 0) > 0;
    const isActive =
      cp !== undefined &&
      (tuValid !== undefined ||
        hasWidthEntry ||
        (!hasWidthsTable && c >= 0x20 && encTable[c] !== undefined));
    if (!isActive || cp === undefined) continue;

    activeCount += 1;
    let gid: number | undefined;
    if (baseName === 'MacRomanEncoding' && cmapMacSym !== undefined) {
      gid =
        (glyphName !== undefined ? postNames?.get(glyphName) : undefined) ??
        cmapMacSym.get(c) ??
        cmapUni?.get(cp);
    } else if (!symbolic) {
      gid =
        (glyphName !== undefined ? postNames?.get(glyphName) : undefined) ??
        cmapUni?.get(cp) ??
        cmapMacSym?.get(c) ??
        cmapMacSym?.get(0xf000 + c);
    } else {
      gid =
        cmapMacSym?.get(c) ??
        cmapMacSym?.get(0xf000 + c) ??
        (glyphName !== undefined ? postNames?.get(glyphName) : undefined) ??
        cmapUni?.get(cp);
    }
    if (gid !== undefined && gid > 0 && gid < numGlyphs) {
      resolvedCount += 1;
      if (!mappedCps.has(cp)) {
        mappedCps.add(cp);
        mappings.push({ codepoint: cp, gid });
      }
    }
  }

  if (resolvedCount === 0 || (activeCount > 0 && resolvedCount / activeCount < 0.8)) {
    return undefined;
  }

  const pairs = mappings.map((m) => [m.codepoint, m.gid] as const);
  const streamPart = isRef(streamObj ?? null)
    ? `ref:${(streamObj as { n: number }).n}`
    : `hash:${fnv1a32(ttfBytes)}`;
  const dedupKey = `ttf:${streamPart}:${fnv1a32(ttfBytes)}:${buildMappingSignature(pairs, meta.bold, meta.italic)}`;
  const existing = getEmbeddedRegistry(assets).byKey.get(dedupKey);
  if (existing !== undefined) return existing;

  const { ascender, descender } = readDescriptorAscentDescent(reader, desc);
  const repaired = repairNonSymbolicTtfSubset(ttfBytes, mappings, {
    bold: meta.bold,
    italic: meta.italic,
    familyName: meta.logicalFamily,
    ...(ascender !== undefined ? { ascender } : {}),
    ...(descender !== undefined ? { descender } : {}),
  });
  if (repaired === undefined) return undefined;
  return registerEmbeddedAsset(assets, dedupKey, repaired, 'font/ttf', meta);
}

function tryRegisterNonSymbolicCidTtf(
  reader: PdfReader,
  cidDict: PdfDict,
  desc: PdfDict,
  streamObj: PdfObj | undefined,
  ttfBytes: Uint8Array,
  assets: Record<string, AssetEntry>,
  encName: string | undefined,
  toUnicode: CMap | undefined,
  meta: Omit<EmbeddedFontMeta, 'cssFamily' | 'assetId'>,
): EmbeddedFontMeta | undefined {
  if (toUnicode === undefined || toUnicode.size === 0) return undefined;
  if (encName !== undefined && encName !== 'Identity-H' && encName !== 'Identity-V') return undefined;
  if (ttfBytes.length < 12 || ttfBytes.length > MAX_EMBEDDED_FONT_BYTES) return undefined;
  const numGlyphs = readTtfNumGlyphs(ttfBytes);
  if (numGlyphs === undefined || numGlyphs < 1) return undefined;

  const c2gObj = cidDict.m.get('CIDToGIDMap');
  const c2gName = reader.name(c2gObj);
  const c2gStream = c2gName === undefined ? reader.stream(c2gObj) : undefined;
  const c2gBytes = c2gStream !== undefined ? reader.decoded(c2gStream) : undefined;
  if (c2gName !== undefined && c2gName !== 'Identity') return undefined;

  const gidOfCid = (cid: number): number => {
    if (c2gBytes === undefined) return cid;
    const off = cid * 2;
    if (off + 1 >= c2gBytes.length) return 0;
    return ((c2gBytes[off]! << 8) | c2gBytes[off + 1]!) >>> 0;
  };

  const mappings: TtfCodepointMapping[] = [];
  const mappedCps = new Set<number>();
  let totalSingleCp = 0;
  let resolvedCount = 0;

  for (const [, code, text] of toUnicode.entries()) {
    const cp = singleCodepoint(text) ?? ligaturePresentationCp(text);
    if (cp === undefined) continue;
    totalSingleCp += 1;
    const gid = gidOfCid(code);
    if (gid > 0 && gid < numGlyphs) {
      resolvedCount += 1;
      if (!mappedCps.has(cp)) {
        mappedCps.add(cp);
        mappings.push({ codepoint: cp, gid });
      }
    }
  }

  if (resolvedCount === 0 || (totalSingleCp > 0 && resolvedCount / totalSingleCp < 0.8)) {
    return undefined;
  }

  const pairs = mappings.map((m) => [m.codepoint, m.gid] as const);
  const streamPart = isRef(streamObj ?? null)
    ? `ref:${(streamObj as { n: number }).n}`
    : `hash:${fnv1a32(ttfBytes)}`;
  const dedupKey = `cidttf:${streamPart}:${fnv1a32(ttfBytes)}:${buildMappingSignature(pairs, meta.bold, meta.italic)}`;
  const existing = getEmbeddedRegistry(assets).byKey.get(dedupKey);
  if (existing !== undefined) return existing;

  const { ascender, descender } = readDescriptorAscentDescent(reader, desc);
  const repaired = repairNonSymbolicTtfSubset(ttfBytes, mappings, {
    bold: meta.bold,
    italic: meta.italic,
    familyName: meta.logicalFamily,
    ...(ascender !== undefined ? { ascender } : {}),
    ...(descender !== undefined ? { descender } : {}),
  });
  if (repaired === undefined) return undefined;
  return registerEmbeddedAsset(assets, dedupKey, repaired, 'font/ttf', meta);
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

  if (subtype === 'Type0') return buildType0(reader, dict, baseFont, toUnicode, assets);

  const desc = reader.dict(dict.m.get('FontDescriptor'));
  const flags = desc !== undefined ? reader.num(desc.m.get('Flags')) : undefined;
  const fam = mapFamily(baseFont, flags);
  const style = detectStyle(baseFont, desc, reader);
  const embedded = desc !== undefined && (desc.m.has('FontFile') || desc.m.has('FontFile2') || desc.m.has('FontFile3'));

  // Simple-font encoding.
  const symbolic = flags !== undefined && (flags & 4) !== 0;
  let table: EncodingTable | undefined;
  let glyphNames: (string | undefined)[] | undefined;
  let explicitGlyphNames: (string | undefined)[] | undefined;
  const enc = reader.resolve(dict.m.get('Encoding') ?? null);
  let baseName: string | undefined;
  let diffs: PdfObj[] | undefined;
  if (isName(enc)) baseName = enc.v;
  else if (isDict(enc)) {
    baseName = reader.name(enc.m.get('BaseEncoding'));
    diffs = reader.array(enc.m.get('Differences'));
  }
  // ISO 32000-1 §9.6.6.1 Table 114: when /BaseEncoding is absent, an embedded or symbolic font's
  // implicit base encoding is the font program's built-in encoding, not WinAnsiEncoding.
  const implicitBuiltInEncoding = baseName === undefined && (embedded || symbolic);
  if (baseName !== undefined) {
    table = baseEncoding(baseName);
    glyphNames = baseEncodingGlyphNames(baseName);
    explicitGlyphNames = glyphNames !== undefined ? [...glyphNames] : undefined;
  }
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
      glyphNames = new Array<string | undefined>(256).fill(undefined);
      explicitGlyphNames = new Array<string | undefined>(256).fill(undefined);
    } else {
      const fixed = /^Symbol/i.test(stripped);
      const fallbackName = subtype === 'TrueType' || symbolic || fixed ? 'WinAnsiEncoding' : 'StandardEncoding';
      table = [...(baseEncoding(fallbackName) as EncodingTable)];
      glyphNames = baseEncodingGlyphNames(fallbackName) ?? asciiGlyphBase();
      explicitGlyphNames = implicitBuiltInEncoding
        ? new Array<string | undefined>(256).fill(undefined)
        : [...glyphNames];
    }
  } else {
    table = [...table];
    glyphNames = [...(glyphNames ?? asciiGlyphBase())];
    explicitGlyphNames = [...(explicitGlyphNames ?? glyphNames)];
  }
  if (diffs !== undefined) {
    let code = 0;
    for (const d of diffs) {
      const r = reader.resolve(d);
      if (typeof r === 'number') code = Math.trunc(r);
      else if (isName(r)) {
        if (code >= 0 && code < 256) {
          table[code] = glyphNameToUnicode(r.v);
          glyphNames[code] = r.v;
          explicitGlyphNames[code] = r.v;
        }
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
  let type3: Type3FontHandle | undefined;
  if (subtype === 'Type3') {
    const fmArr = reader.numbers(dict.m.get('FontMatrix'));
    const fm = fmArr.length === 6 ? fmArr as unknown as Type3FontHandle['fontMatrix'] : [0.001, 0, 0, 0.001, 0, 0] as const;
    widthScale = ((fm[0] ?? 0.001) * 1000) / 1;
    const charProcs = reader.dict(dict.m.get('CharProcs'));
    const encNames = explicitGlyphNames ?? glyphNames;
    const procByCode = new Map<number, string>();
    if (encNames !== undefined) {
      for (let code = 0; code < encNames.length && code < 256; code += 1) {
        const gn = encNames[code];
        if (gn !== undefined && gn !== '') procByCode.set(code, gn);
      }
    }
    const res = reader.dict(dict.m.get('Resources'));
    type3 = {
      fontMatrix: fm,
      ...(res !== undefined ? { resources: res } : {}),
      firstChar: first,
      ...(widths !== undefined ? { widths } : {}),
      widthScale,
      procName: (code) => procByCode.get(code),
      procStream: (name) => {
        if (charProcs === undefined) return undefined;
        const raw = charProcs.m.get(name);
        const obj = reader.resolve(raw ?? null);
        return isStream(obj) ? obj : undefined;
      },
    };
  }

  // pdfTeX emits /Flags 4 (Symbolic only) for subsetted Type 1 fonts, omitting FixedPitch (bit 0). A uniform /Widths
  // table (e.g. 525 across printable ASCII in Computer Modern Typewriter) identifies fixed-pitch faces.
  let metrics: Metrics = fam.metrics;
  let uniformWidth = 0;
  if (widths !== undefined) {
    const positive = widths.filter((w) => w > 0);
    if (positive.length >= (metrics === 'mono' ? 2 : 10)) {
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
  let puaOverrides: ReadonlyMap<number, string> | undefined;

  if (assets !== undefined) {
    const embMetaBase = {
      baseFont,
      logicalFamily: fam.family,
      metrics,
      bold: style.bold,
      italic: style.italic,
    };
    if (isSymbolicEmbeddedTrueType(reader, dict, subtype, toUnicode)) {
      const reg = registerSymbolicEmbeddedTrueType(reader, dict, assets, style.bold);
      if (reg !== undefined) {
        displayFamily = reg.cssFamily;
        embeddedAssetId = reg.assetId;
        symbolicDecode = true;
      }
    } else if (desc !== undefined && desc.m.has('FontFile3')) {
      const ff3Obj = desc.m.get('FontFile3');
      const ff3 = reader.stream(ff3Obj);
      if (ff3 !== undefined) {
        const ff3Sub = reader.name(ff3.dict.m.get('Subtype'));
        const ff3Bytes = reader.decoded(ff3);
        if (ff3Sub === 'Type1C') {
          const useExplicit = diffs !== undefined || !implicitBuiltInEncoding;
          const res = tryRegisterType1C(
            reader,
            desc,
            ff3Obj,
            ff3Bytes,
            assets,
            encTable,
            useExplicit ? explicitGlyphNames : glyphNames,
            toUnicode,
            widths,
            first,
            widthScale,
            missing,
            embMetaBase,
            useExplicit && implicitBuiltInEncoding,
            spaceWidth,
          );
          if (res !== undefined) {
            displayFamily = res.reg.cssFamily;
            embeddedAssetId = res.reg.assetId;
            if (res.puaOverrides.size > 0) puaOverrides = res.puaOverrides;
          }
        } else if (ff3Sub === 'OpenType') {
          const res = tryRegisterOpenTypeStream(reader, ff3Obj, ff3Bytes, assets, embMetaBase);
          if (res !== undefined) {
            displayFamily = res.cssFamily;
            embeddedAssetId = res.assetId;
          } else {
            const parsed = parseSfntTables(ff3Bytes);
            const cff = parsed?.tables.find((t) => t.tag === TAG('CFF '))?.data;
            if (cff !== undefined) {
              const cffRes = tryRegisterType1C(
                reader,
                desc,
                ff3Obj,
                cff,
                assets,
                encTable,
                diffs !== undefined || !implicitBuiltInEncoding ? explicitGlyphNames : glyphNames,
                toUnicode,
                widths,
                first,
                widthScale,
                missing,
                embMetaBase,
                (diffs !== undefined || !implicitBuiltInEncoding) && implicitBuiltInEncoding,
                spaceWidth,
              );
              if (cffRes !== undefined) {
                displayFamily = cffRes.reg.cssFamily;
                embeddedAssetId = cffRes.reg.assetId;
                if (cffRes.puaOverrides.size > 0) puaOverrides = cffRes.puaOverrides;
              }
            }
          }
        }
      }
    } else if (desc !== undefined && desc.m.has('FontFile')) {
      const ffObj = desc.m.get('FontFile');
      const ff = reader.stream(ffObj);
      if (ff !== undefined) {
        const ffBytes = reader.decoded(ff);
        const length1 = reader.num(ff.dict.m.get('Length1'));
        const res = tryRegisterType1FontFile(
          reader,
          desc,
          ffObj,
          ffBytes,
          assets,
          encTable,
          explicitGlyphNames,
          toUnicode,
          widths,
          first,
          widthScale,
          missing,
          length1,
          embMetaBase,
          implicitBuiltInEncoding,
          spaceWidth,
        );
        if (res !== undefined) {
          displayFamily = res.reg.cssFamily;
          embeddedAssetId = res.reg.assetId;
          if (res.puaOverrides.size > 0) puaOverrides = res.puaOverrides;
        }
      }
    } else if (subtype === 'TrueType' && desc !== undefined && desc.m.has('FontFile2')) {
      const ff2Obj = desc.m.get('FontFile2');
      const ff2 = reader.stream(ff2Obj);
      if (ff2 !== undefined) {
        const res = tryRegisterNonSymbolicSimpleTtf(
          reader,
          desc,
          ff2Obj,
          reader.decoded(ff2),
          assets,
          baseName,
          symbolic,
          encTable,
          glyphNames,
          toUnicode,
          widths,
          first,
          embMetaBase,
        );
        if (res !== undefined) {
          displayFamily = res.cssFamily;
          embeddedAssetId = res.assetId;
        }
      }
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
    ...(type3 !== undefined ? { type3 } : {}),
    decode(bytes) {
      const out: DecodedGlyph[] = [];
      for (const code of bytes) {
        const tuValid = validToUnicode(toUnicode, code);
        const mapped = symbolicDecode
          ? decodeSymbolicByte(code)
          : puaOverrides?.get(code) ??
            (tuValid ??
              encTable[code] ??
              (code >= 0x20 ? String.fromCharCode(code) : ''));
        let w: number | undefined;
        if (widths !== undefined && code >= first && code - first < widths.length) w = (widths[code - first] as number) * widthScale;
        if (w === undefined || (w === 0 && missing > 0)) w = missing > 0 ? missing : builtinWidth(metrics, mapped);
        out.push({ text: mapped, width: w, isSpace: code === 32 });
      }
      return out;
    },
  };
}

function buildType0(
  reader: PdfReader,
  dict: PdfDict,
  baseFont: string,
  toUnicode: CMap | undefined,
  assets?: Record<string, AssetEntry>,
): PdfFont {
  const descendants = reader.array(dict.m.get('DescendantFonts'));
  const cid = reader.dict(descendants?.[0]);
  const cidSubtype = cid !== undefined ? reader.name(cid.m.get('Subtype')) : undefined;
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
  let vDw2: number | undefined;
  let vW2: ReadonlyMap<number, [number, number]> | undefined;
  if (vertical && cid !== undefined) {
    const dw2 = reader.num(cid.m.get('DW2'));
    if (dw2 !== undefined) vDw2 = dw2;
    const w2 = reader.array(cid.m.get('W2'));
    if (w2 !== undefined && w2.length > 0) {
      const map = new Map<number, [number, number]>();
      for (let i = 0; i < w2.length && map.size < 100_000; ) {
        const c1 = reader.num(w2[i]);
        const second = reader.resolve(w2[i + 1] ?? null);
        if (c1 === undefined) break;
        if (Array.isArray(second)) {
          second.forEach((pair, k) => {
            const arr = reader.numbers(pair as PdfObj);
            if (arr.length >= 2) map.set(c1 + k, [arr[0] as number, arr[1] as number]);
          });
          i += 2;
        } else {
          const c2 = reader.num(second);
          const pair = reader.numbers(w2[i + 2] as PdfObj);
          if (c2 !== undefined && pair.length >= 2) {
            for (let c = c1; c <= Math.min(c2, c1 + 65535); c += 1) map.set(c, [pair[0] as number, pair[1] as number]);
          }
          i += 3;
        }
      }
      if (map.size > 0) vW2 = map;
    }
  }

  const spaceWidth = ((): number => {
    const sp = wmap.get(32);
    return sp !== undefined && sp > 0 ? Math.round(sp) : fam.metrics === 'mono' ? 600 : fam.metrics === 'serif' ? 250 : 278;
  })();

  let displayFamily = fam.family;
  let embeddedAssetId: string | undefined;
  if (assets !== undefined && desc !== undefined) {
    const embMetaBase = {
      baseFont,
      logicalFamily: fam.family,
      metrics: fam.metrics,
      bold: style.bold,
      italic: style.italic,
    };
    if (desc.m.has('FontFile3')) {
      const ff3Obj = desc.m.get('FontFile3');
      const ff3 = reader.stream(ff3Obj);
      if (ff3 !== undefined) {
        const ff3Sub = reader.name(ff3.dict.m.get('Subtype'));
        const ff3Bytes = reader.decoded(ff3);
        if (ff3Sub === 'CIDFontType0C' || (ff3Sub === 'Type1C' && cidSubtype === 'CIDFontType0')) {
          const res = tryRegisterCidFontType0C(
            reader,
            desc,
            ff3Obj,
            ff3Bytes,
            assets,
            encName,
            toUnicode,
            wmap,
            dw,
            embMetaBase,
            spaceWidth,
          );
          if (res !== undefined) {
            displayFamily = res.cssFamily;
            embeddedAssetId = res.assetId;
          }
        } else if (ff3Sub === 'OpenType') {
          const res = tryRegisterOpenTypeStream(reader, ff3Obj, ff3Bytes, assets, embMetaBase);
          if (res !== undefined) {
            displayFamily = res.cssFamily;
            embeddedAssetId = res.assetId;
          } else {
            const parsed = parseSfntTables(ff3Bytes);
            const cff = parsed?.tables.find((t) => t.tag === TAG('CFF '))?.data;
            if (cff !== undefined) {
              const cffRes = tryRegisterCidFontType0C(
                reader,
                desc,
                ff3Obj,
                cff,
                assets,
                encName,
                toUnicode,
                wmap,
                dw,
                embMetaBase,
                spaceWidth,
              );
              if (cffRes !== undefined) {
                displayFamily = cffRes.cssFamily;
                embeddedAssetId = cffRes.assetId;
              }
            }
          }
        }
      }
    } else if (cid !== undefined && cidSubtype === 'CIDFontType2' && desc.m.has('FontFile2')) {
      const ff2Obj = desc.m.get('FontFile2');
      const ff2 = reader.stream(ff2Obj);
      if (ff2 !== undefined) {
        const res = tryRegisterNonSymbolicCidTtf(
          reader,
          cid,
          desc,
          ff2Obj,
          reader.decoded(ff2),
          assets,
          encName,
          toUnicode,
          embMetaBase,
        );
        if (res !== undefined) {
          displayFamily = res.cssFamily;
          embeddedAssetId = res.assetId;
        }
      }
    }
  }

  return {
    subtype: 'Type0',
    baseFont,
    family: displayFamily,
    bold: style.bold,
    italic: style.italic,
    embedded: embedded || embeddedAssetId !== undefined,
    vertical,
    metrics: fam.metrics,
    spaceWidth,
    ...(embeddedAssetId !== undefined ? { embeddedAssetId } : {}),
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
        const vx = wmap.get(code) ?? dw;
        const w2pair = vertical ? vW2?.get(code) : undefined;
        const vy = vertical ? (w2pair?.[1] ?? vDw2 ?? dw) : undefined;
        out.push({
          text,
          width: vx,
          ...(vy !== undefined ? { verticalAdvance: vy } : {}),
          isSpace: len === 1 && code === 32,
        });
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
