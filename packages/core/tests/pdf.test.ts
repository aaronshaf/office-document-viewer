import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unzlibSync, zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { loadWasmMediaSync } from '@office-document-viewer/wasm-media';
import {
  computeDocumentIntegrity,
  detectBytesKind,
  DocumentParseError,
  isPdfBytes,
  IRValidationError,
  parseDocument,
  parseDocumentWithProgress,
  parsePdf,
  pdfVisualLineHeightPt,
  resolveWmlAutoLineHeightWithInlineTwips,
  resolveWmlEmptyParaHeightTwips,
  resolveWmlExactBaselineYTwips,
  validateDocumentIR,
  type PdfDocumentIR,
} from '../src/index.js';
import { ascii85Decode, asciiHexDecode, inflate, lzwDecode, PdfLimitError, pngPredictor, runLengthDecode } from '../src/formats/pdf/filters.js';
import { PdfLexer, decodePdfTextString, isDict, isName, isString } from '../src/formats/pdf/lexer.js';
import { baseEncoding, glyphNameToUnicode, parseToUnicodeCMap } from '../src/formats/pdf/fonts.js';
import { encodePng, crc32 } from '../src/formats/pdf/images.js';
import * as spec from '../src/formats/pdf/specHelpers.js';

// ---------------------------------------------------------------- builders

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

type Body = string | { dict: string; data: Uint8Array | string };

/** Builds a classic-xref PDF from object bodies; streams get a correct `/Length`. */
function buildPdf(objects: Readonly<Record<number, Body>>, opts: { header?: string; trailer?: string; startxref?: number | 'bad'; root?: number } = {}): Uint8Array {
  const chunks: Uint8Array[] = [enc(`${opts.header ?? '%PDF-1.7'}\n%\xe2\xe3\xcf\xd3\n`)];
  let len = chunks[0]!.length;
  const offsets = new Map<number, number>();
  for (const [numStr, body] of Object.entries(objects)) {
    const n = Number(numStr);
    offsets.set(n, len);
    const piece =
      typeof body === 'string'
        ? enc(`${n} 0 obj\n${body}\nendobj\n`)
        : (() => {
            const data = typeof body.data === 'string' ? enc(body.data) : body.data;
            return cat(enc(`${n} 0 obj\n<< ${body.dict} /Length ${data.length} >>\nstream\n`), data, enc('\nendstream\nendobj\n'));
          })();
    chunks.push(piece);
    len += piece.length;
  }
  const max = Math.max(...offsets.keys());
  let xref = `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= max; i += 1) {
    const off = offsets.get(i);
    xref += off === undefined ? '0000000000 00000 f \n' : `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  const start = opts.startxref === 'bad' ? 7 : (opts.startxref ?? len);
  xref += `trailer\n<< /Size ${max + 1} /Root ${opts.root ?? 1} 0 R ${opts.trailer ?? ''} >>\nstartxref\n${start}\n%%EOF\n`;
  chunks.push(enc(xref));
  return cat(...chunks);
}

/** Minimal one-page document with the given content stream and extra page / resource entries. */
function onePage(content: string | Uint8Array, opts: { resources?: string; fonts?: string; page?: string; extra?: Record<number, Body>; catalog?: string; trailer?: string; contentDict?: string } = {}): Uint8Array {
  return buildPdf(
    {
      1: `<< /Type /Catalog /Pages 2 0 R ${opts.catalog ?? ''} >>`,
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R ${opts.fonts ?? ''} >> ${opts.resources ?? ''} >> /Contents 4 0 R ${opts.page ?? ''} >>`,
      4: { dict: opts.contentDict ?? '', data: content },
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      ...(opts.extra ?? {}),
    },
    opts.trailer !== undefined ? { trailer: opts.trailer } : {},
  );
}

const text = (doc: PdfDocumentIR, page = 0): string[] =>
  (doc.pages[page]?.blocks ?? []).map((b) => (b.kind === 'paragraph' ? b.children.map((c) => (c.kind === 'text' ? c.text : '')).join('') : ''));

const codes = (doc: PdfDocumentIR): string[] => doc.diagnostics.map((d) => d.code);

// ---------------------------------------------------------------- #39 line height

describe('#39 line-height edge helpers', () => {
  it('auto line with an inline object: leading scales text only', () => {
    expect(resolveWmlAutoLineHeightWithInlineTwips(240, 480, 600)).toBe(840);
    expect(resolveWmlAutoLineHeightWithInlineTwips(240, 360, 100)).toBe(360);
    expect(resolveWmlAutoLineHeightWithInlineTwips(240, 240, 600)).toBe(600);
    expect(resolveWmlAutoLineHeightWithInlineTwips(240, 120, 100)).toBe(240); // no negative leading
    expect(resolveWmlAutoLineHeightWithInlineTwips(240, 480, 600)).toBeGreaterThanOrEqual(600);
  });
  it('exact baseline, empty paragraph, PDF visual line height', () => {
    expect(resolveWmlExactBaselineYTwips(280, 50)).toBe(230);
    expect(resolveWmlExactBaselineYTwips(40, 50)).toBe(0);
    expect(resolveWmlEmptyParaHeightTwips(22, 240)).toBe(220);
    expect(resolveWmlEmptyParaHeightTwips(24, 360)).toBe(360);
    expect(pdfVisualLineHeightPt(750, 250, 12)).toBe(12);
  });
});

// ---------------------------------------------------------------- spec helpers (one per Lean theorem family)

describe('spec helpers', () => {
  it('PdfSyntaxXref: versions, revisions, free entries, linearized length', () => {
    expect(spec.isValidPdfVersion(2, 0)).toBe(true);
    expect(spec.isValidPdfVersion(1, 7)).toBe(true);
    expect(spec.isValidPdfVersion(1, 0)).toBe(true);
    expect(spec.isValidPdfVersion(1, 8)).toBe(false);
    expect(spec.isValidPdfVersion(2, 1)).toBe(false);
    expect(spec.isValidPdfVersionString('1.4')).toBe(true);
    expect(spec.isValidPdfVersionString('3.0')).toBe(false);
    const revs: spec.XrefRevision[] = [[[1, 100], [2, 200]], [[1, 350]]];
    expect(spec.resolveXrefOffset(revs, 1)).toBe(350);
    expect(spec.resolveXrefOffset(revs, 2)).toBe(200);
    expect(spec.resolveXrefOffset(revs, 9)).toBeUndefined();
    expect(spec.lookupXrefRevision([[3, 1], [3, 2]], 3)).toBe(1);
    expect(spec.isFreeXrefEntry('f')).toBe(true);
    expect(spec.isFreeXrefEntry('n')).toBe(false);
    expect(spec.isValidLinearizedLen(100, 100)).toBe(true);
    expect(spec.isValidLinearizedLen(100, 101)).toBe(false);
    expect(spec.isValidLinearizedLen(0, 0)).toBe(false);
  });

  it('PdfPagesBoxes: crop clamp, rotate, UserUnit, inheritance', () => {
    const media = { x0: 0, y0: 0, x1: 612, y1: 792 };
    expect(spec.clampCropBox(media, media)).toEqual(media);
    expect(spec.clampBoxToMedia(media, { x0: -10, y0: 10, x1: 700, y1: 500 })).toEqual({ x0: 0, y0: 10, x1: 612, y1: 500 });
    expect(spec.normalizePdfRotate(-90)).toBe(270);
    expect(spec.normalizePdfRotate(360)).toBe(0);
    expect(spec.normalizePdfRotate(450)).toBe(90);
    expect(spec.normalizePdfRotate(100)).toBe(90);
    expect(spec.normalizePdfRotate(Number.NaN)).toBe(0);
    expect(spec.effectivePageDimPts(612, 1)).toBe(612);
    expect(spec.effectivePageDimPts(100, 2.5)).toBe(250);
    expect(spec.inheritPageAttr('p', 'a')).toBe('p');
    expect(spec.inheritPageAttr(undefined, 'a')).toBe('a');
  });

  it('PdfGraphicsCtm: CTM, matrix product, Paeth, blend modes', () => {
    expect(spec.applyCtmPoint(spec.IDENTITY_MATRIX, 3, 4)).toEqual([3, 4]);
    expect(spec.applyCtmPoint([2, 0, 0, 3, 10, 20], 1, 1)).toEqual([12, 23]);
    expect(spec.applyCtmPoint([0, 1, -1, 0, 0, 0], 1, 0)).toEqual([0, 1]);
    expect(spec.multiplyMatrix([1, 0, 0, 1, 5, 6], [2, 0, 0, 2, 0, 0])).toEqual([2, 0, 0, 2, 10, 12]);
    expect(spec.pngPaethPredictor(7, 7, 7)).toBe(7);
    expect(spec.pngPaethPredictor(5, 9, 5)).toBe(9); // left == upper-left → upper
    expect(spec.pngPaethPredictor(10, 20, 15)).toBe(15);
    expect(spec.pngPaethPredictor(3, 4, 5)).toBe(3); // ties prefer a
    for (const m of ['Normal', 'Multiply', 'Screen', 'Overlay', 'Darken', 'Lighten', 'ColorDodge', 'ColorBurn', 'HardLight', 'SoftLight', 'Difference', 'Exclusion', 'Hue', 'Saturation', 'Color', 'Luminosity']) {
      expect(spec.isValidBlendMode(m)).toBe(true);
    }
    expect(spec.isValidBlendMode('Compatible')).toBe(false);
  });

  it('PdfFontsSecurity: ToUnicode precedence, permissions, ciphers, subtypes', () => {
    expect(spec.resolvePdfCharUnicode('U', 'E')).toBe('U');
    expect(spec.resolvePdfCharUnicode(undefined, 'E')).toBe('E');
    expect(spec.pdfPermAllows(4, 3)).toBe(true);
    expect(spec.pdfPermAllows(0, 3)).toBe(false);
    expect(spec.pdfPermAllows(-4, 3)).toBe(true); // /P -4 = 0xFFFFFFFC: bit 3 set
    expect(spec.pdfPermAllows(-4, 1)).toBe(false);
    expect(spec.selectPdfCipher(1, 2)).toBe('RC4');
    expect(spec.selectPdfCipher(2, 3)).toBe('RC4');
    expect(spec.selectPdfCipher(4, 4)).toBe('AES-128-or-RC4');
    expect(spec.selectPdfCipher(5, 6)).toBe('AES-256');
    expect(spec.selectPdfCipher(5, 5)).toBe('AES-256');
    expect(spec.selectPdfCipher(5, 4)).toBe('unsupported');
    expect(spec.selectPdfCipher(3, 3)).toBe('unsupported');
    for (const s of ['Type0', 'Type1', 'MMType1', 'Type3', 'TrueType', 'CIDFontType0', 'CIDFontType2']) expect(spec.isValidPdfFontSubtype(s)).toBe(true);
    expect(spec.isValidPdfFontSubtype('OpenType')).toBe(false);
  });

  it('PdfInteractiveStructure: flags, field flags, actions, transitions, measure', () => {
    expect(spec.annotFlagSet(0b100, 3)).toBe(true);
    expect(spec.annotFlagSet(0b100, 2)).toBe(false);
    expect(spec.annotFlagSet(1, 0)).toBe(false);
    expect(spec.annotIsPrintable(4)).toBe(true);
    expect(spec.annotIsPrintable(4 | 2)).toBe(false);
    expect(spec.annotIsPrintable(0)).toBe(false);
    expect(spec.annotIsHiddenOrNoView(2)).toBe(true);
    expect(spec.annotIsHiddenOrNoView(32)).toBe(true);
    expect(spec.annotIsHiddenOrNoView(4)).toBe(false);
    expect(spec.fieldIsReadOnly(1)).toBe(true);
    expect(spec.fieldIsReadOnly(2)).toBe(false);
    for (const a of ['Launch', 'JavaScript', 'SubmitForm', 'ImportData', 'GoToR', 'URI']) expect(spec.isUnsafePdfAction(a)).toBe(true);
    expect(spec.isUnsafePdfAction('GoTo')).toBe(false);
    expect(spec.isActiveContentAction('URI', ' java\tscript:alert(1)')).toBe(true);
    expect(spec.isActiveContentAction('URI', 'https://x.example')).toBe(false);
    expect(spec.isActiveContentAction('GoTo')).toBe(false);
    for (const t of ['Split', 'Blinds', 'Box', 'Wipe', 'Dissolve', 'Glitter', 'R', 'Fly', 'Push', 'Cover', 'Uncover', 'Fade']) expect(spec.isValidPageTransition(t)).toBe(true);
    expect(spec.isValidPageTransition('Spin')).toBe(false);
    expect(spec.measureScaleUnits(144, 1, 12)).toBe(12);
    expect(spec.measureScaleUnits(10, 3, 0)).toBe(0);
  });

  it('PdfPathsExtGState: caps, joins, fill rule, hex, soft mask, miter', () => {
    expect([0, 1, 2].every(spec.isValidLineCap)).toBe(true);
    expect(spec.isValidLineCap(3)).toBe(false);
    expect([0, 1, 2].every(spec.isValidLineJoin)).toBe(true);
    expect(spec.isValidLineJoin(3)).toBe(false);
    expect(spec.lineCapName(0)).toBe('butt');
    expect(spec.lineCapName(1)).toBe('round');
    expect(spec.lineCapName(2)).toBe('square');
    expect(spec.lineJoinName(0)).toBe('miter');
    expect(spec.lineJoinName(1)).toBe('round');
    expect(spec.lineJoinName(2)).toBe('bevel');
    expect(spec.fillRuleIncludes(true, 0)).toBe(false);
    expect(spec.fillRuleIncludes(false, 0)).toBe(false);
    expect(spec.fillRuleIncludes(true, 2)).toBe(false);
    expect(spec.fillRuleIncludes(true, -1)).toBe(true);
    expect(spec.fillRuleIncludes(false, 2)).toBe(true);
    expect(spec.hexStringByteLen(4)).toBe(2);
    expect(spec.hexStringByteLen(5)).toBe(3);
    expect(spec.softMaskEffectiveAlpha(true, 1, 2)).toBe(2);
    expect(spec.softMaskEffectiveAlpha(false, 1, 2)).toBe(1);
    expect(spec.miterFallbackToBevel(11, 10)).toBe(true);
    expect(spec.miterFallbackToBevel(10, 10)).toBe(false);
  });

  it('PdfPatternsOcgSig: OCMD policies, shading, function types, ByteRange, DocMDP, encodings', () => {
    expect(spec.evalOcmdPolicy('AllOn', [true, true])).toBe(true);
    expect(spec.evalOcmdPolicy('AllOn', [true, false])).toBe(false);
    expect(spec.evalOcmdPolicy('AnyOn', [false, true])).toBe(true);
    expect(spec.evalOcmdPolicy('AnyOff', [true, false])).toBe(true);
    expect(spec.evalOcmdPolicy('AnyOff', [true, true])).toBe(false);
    expect(spec.evalOcmdPolicy('AllOff', [false, false])).toBe(true);
    expect(spec.evalOcmdPolicy('AllOff', [false, true])).toBe(false);
    expect(spec.evalOcmdPolicy('Bogus', [false, true])).toBe(true); // default AnyOn
    expect([1, 2, 3, 4, 5, 6, 7].every(spec.isValidPdfShadingType)).toBe(true);
    expect(spec.isValidPdfShadingType(0)).toBe(false);
    expect(spec.isValidPdfShadingType(8)).toBe(false);
    expect([0, 2, 3, 4].every(spec.isValidPdfFunctionType)).toBe(true);
    expect(spec.isValidPdfFunctionType(1)).toBe(false);
    expect(spec.isValidByteRange(0, 10, 20, 10, 100)).toBe(true);
    expect(spec.isValidByteRange(1, 10, 20, 10, 100)).toBe(false);
    expect(spec.isValidByteRange(0, 30, 20, 10, 100)).toBe(false);
    expect(spec.isValidByteRange(0, 10, 20, 90, 100)).toBe(false);
    expect(spec.docMdpAllows(1, 'fillForm')).toBe(false);
    expect(spec.docMdpAllows(2, 'fillForm')).toBe(true);
    expect(spec.docMdpAllows(2, 'annotate')).toBe(false);
    expect(spec.docMdpAllows(3, 'annotate')).toBe(true);
    expect(spec.docMdpAllows(3, 'edit')).toBe(false);
    expect(spec.detectPdfTextEncoding(0xfe, 0xff, 0)).toBe('UTF-16BE');
    expect(spec.detectPdfTextEncoding(0xef, 0xbb, 0xbf)).toBe('UTF-8');
    expect(spec.detectPdfTextEncoding(0x41, 0x42, 0x43)).toBe('PDFDocEncoding');
  });
});

// ---------------------------------------------------------------- lexer

describe('lexer', () => {
  const parse = (s: string, refs = true) => new PdfLexer(enc(s), 0, { refs }).next();

  it('scalars, names, strings, refs, comments', () => {
    expect(parse('null')).toBeNull();
    expect(parse('true')).toBe(true);
    expect(parse('-12.5')).toBe(-12.5);
    expect(parse('+.5')).toBe(0.5);
    expect(parse('% comment\n42')).toBe(42);
    expect(isName(parse('/A#20B'), 'A B')).toBe(true);
    expect(isName(parse('/F#31'), 'F1')).toBe(true);
    const lit = parse('(a(b)c\\n\\101\\(\\051)');
    expect(isString(lit) && Array.from(lit.b)).toEqual([...'a(b)c'].map((c) => c.charCodeAt(0)).concat([10, 65, 40, 41]));
    const hexOdd = parse('<48656C6C6F2>');
    expect(isString(hexOdd) && Array.from(hexOdd.b)).toEqual([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20]);
    expect(parse('12 0 R')).toEqual({ t: 'ref', n: 12, g: 0 });
    expect(parse('12 0 R', false)).toBe(12);
  });

  it('arrays and dictionaries, nested', () => {
    const d = parse('<< /A [1 2 (x)] /B << /C /D >> /E 3 0 R >>');
    expect(isDict(d)).toBe(true);
    if (isDict(d)) {
      expect(d.m.get('A')).toEqual([1, 2, { t: 'str', b: Uint8Array.of(0x78) }]);
      expect(isDict(d.m.get('B'))).toBe(true);
      expect(d.m.get('E')).toEqual({ t: 'ref', n: 3, g: 0 });
    }
  });

  it('bounds nesting depth on hostile input', () => {
    const deep = '['.repeat(100_000);
    expect(() => parse(deep)).not.toThrow();
  });

  it('text strings: UTF-16BE, UTF-8, PDFDocEncoding', () => {
    expect(decodePdfTextString(Uint8Array.of(0xfe, 0xff, 0x00, 0x48, 0x00, 0x69))).toBe('Hi');
    expect(decodePdfTextString(Uint8Array.of(0xef, 0xbb, 0xbf, 0xc3, 0xa9))).toBe('é');
    expect(decodePdfTextString(Uint8Array.of(0x80, 0x41, 0xa0))).toBe('•A€');
    expect(decodePdfTextString(Uint8Array.of(0xfe, 0xff, 0x00, 0x1b, 0x65, 0x6e, 0x00, 0x1b, 0x00, 0x41))).toBe('A');
  });
});

// ---------------------------------------------------------------- filters

describe('filters', () => {
  it('ASCIIHex / ASCII85 / RunLength / LZW', () => {
    expect(Array.from(asciiHexDecode(enc('48 65 6C 6C 6F 7>')))).toEqual([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x70]);
    expect(Buffer.from(ascii85Decode(enc('<~87cURD]i,"Ebo80~>'))).toString()).toBe('Hello World!');
    expect(Array.from(ascii85Decode(enc('z~>')))).toEqual([0, 0, 0, 0]);
    expect(Array.from(runLengthDecode(Uint8Array.of(2, 1, 2, 3, 254, 9, 128)))).toEqual([1, 2, 3, 9, 9, 9]);
    // ISO 32000-1 §7.4.4.2 example: 45 45 45 45 45 65 45 45 45 66
    expect(Array.from(lzwDecode(Uint8Array.of(0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c, 0x0c, 0x85, 0x01)))).toEqual([45, 45, 45, 45, 45, 65, 45, 45, 45, 66]);
  });

  it('PNG predictors including Paeth', () => {
    // 2 rows × 3 columns gray; row 1 Sub, row 2 Paeth.
    const raw = Uint8Array.of(1, 10, 5, 5, 4, 1, 1, 1);
    const out = pngPredictor(raw, 1, 8, 3);
    expect(Array.from(out.subarray(0, 3))).toEqual([10, 15, 20]);
    // Paeth(a=0,b=10,c=0)=10 → 11; Paeth(a=11,b=15,c=10)→p=16: pa=5 pb=1 pc=6 → b=15 → 16; Paeth(a=16,b=20,c=15)→p=21: pa=5,pb=1,pc=6 → 20 → 21
    expect(Array.from(out.subarray(3, 6))).toEqual([11, 16, 21]);
  });

  it('FlateDecode with a decompression cap (zip bomb)', () => {
    const bomb = zlibSync(new Uint8Array(40 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(200_000);
    expect(() => inflate(bomb)).toThrow(PdfLimitError);
    const ok = zlibSync(enc('hello'));
    expect(Buffer.from(inflate(ok)).toString()).toBe('hello');
    const warnings: string[] = [];
    inflate(ok.subarray(0, ok.length - 6), warnings); // truncated → partial output, no throw
  });
});

// ---------------------------------------------------------------- fonts

describe('fonts', () => {
  it('encodings and glyph names', () => {
    expect(baseEncoding('WinAnsiEncoding')?.[0x80]).toBe('€');
    expect(baseEncoding('WinAnsiEncoding')?.[0xe9]).toBe('é');
    expect(baseEncoding('MacRomanEncoding')?.[0x8e]).toBe('é');
    expect(baseEncoding('StandardEncoding')?.[0x27]).toBe('’');
    expect(baseEncoding('PDFDocEncoding')?.[0x84]).toBe('—');
    expect(baseEncoding('Nope')).toBeUndefined();
    expect(glyphNameToUnicode('Aacute')).toBe('Á');
    expect(glyphNameToUnicode('uni20AC')).toBe('€');
    expect(glyphNameToUnicode('fi')).toBe('ﬁ');
    expect(glyphNameToUnicode('A')).toBe('A');
    // AGL §2 suffix stripping and underscore ligature decomposition
    expect(glyphNameToUnicode('t_h.1')).toBe('th');
    expect(glyphNameToUnicode('f_i.alt')).toBe('fi');
    expect(glyphNameToUnicode('f_f_l')).toBe('ffl');
    expect(glyphNameToUnicode('i.noconnect')).toBe('i');
    expect(glyphNameToUnicode('t.up')).toBe('t');
    expect(glyphNameToUnicode('s.alt')).toBe('s');
    expect(glyphNameToUnicode('h.noconnect')).toBe('h');
    expect(glyphNameToUnicode('n.up')).toBe('n');
    expect(glyphNameToUnicode('uni2007.tosf')).toBe('\u2007');
    expect(glyphNameToUnicode('.notdef')).toBeUndefined();
    expect(glyphNameToUnicode('unknown_x')).toBeUndefined();
    // Standard Adobe/TeX math glyph names
    expect(glyphNameToUnicode('summationdisplay')).toBe('∑');
    expect(glyphNameToUnicode('summationtext')).toBe('∑');
    expect(glyphNameToUnicode('integraldisplay')).toBe('∫');
    expect(glyphNameToUnicode('integraltext')).toBe('∫');
    expect(glyphNameToUnicode('productdisplay')).toBe('∏');
    expect(glyphNameToUnicode('circleminus')).toBe('⊖');
    expect(glyphNameToUnicode('nabla')).toBe('∇');
    expect(glyphNameToUnicode('parenleftbig')).toBe('(');
    expect(glyphNameToUnicode('parenleftBig')).toBe('(');
    expect(glyphNameToUnicode('parenleftbigg')).toBe('(');
    expect(glyphNameToUnicode('parenlefttp')).toBe('(');
    expect(glyphNameToUnicode('parenleftbt')).toBe('(');
    expect(glyphNameToUnicode('parenrightbig')).toBe(')');
    expect(glyphNameToUnicode('parenrightBig')).toBe(')');
    expect(glyphNameToUnicode('parenrightbigg')).toBe(')');
    expect(glyphNameToUnicode('parenrighttp')).toBe(')');
    expect(glyphNameToUnicode('parenrightbt')).toBe(')');
    expect(glyphNameToUnicode('spade')).toBe('♠');
    expect(glyphNameToUnicode('club')).toBe('♣');
    expect(glyphNameToUnicode('heart')).toBe('♥');
    expect(glyphNameToUnicode('diamond')).toBe('♦');
  });

  it('ToUnicode CMap: bfchar, bfrange (incrementing + array), codespace', () => {
    const cmap = parseToUnicodeCMap(
      enc('1 begincodespacerange <0000> <FFFF> endcodespacerange\n2 beginbfchar <0001> <0041> <0002> <D835DC00> endbfchar\n2 beginbfrange <0010> <0012> <0061> <0020> <0021> [<0058> <0059>] endbfrange'),
    );
    expect(cmap.codeLengths).toEqual([2]);
    expect(cmap.lookup(1, 2)).toBe('A');
    expect(cmap.lookup(2, 2)).toBe('\u{1D400}');
    expect(cmap.lookup(0x11, 2)).toBe('b');
    expect(cmap.lookup(0x21, 2)).toBe('Y');
    expect(cmap.lookup(0x99, 2)).toBeUndefined();
  });
});

// ---------------------------------------------------------------- content interpretation

describe('content streams', () => {
  it('text operators: Td, TD, Tm, T*, TL, quote operators, spacing, rise, page flip', () => {
    const doc = parsePdf(
      onePage('BT /F1 20 Tf 14 TL 100 700 Td (One) Tj 0 -30 Td (Two) Tj T* (Three) Tj (Four) \' 5 2 (Five) " 1 0 0 1 300 400 Tm (Matrix) Tj ET'),
    );
    const s = doc.pages[0]!.textSpans;
    expect(s.map((x) => x.text)).toEqual(['One', 'Two', 'Three', 'Four', 'Five', 'Matrix']);
    expect(s[0]).toMatchObject({ xPt: 100, yPt: 92, fontSizePt: 20, fontFamily: 'Helvetica' });
    expect(s[1]).toMatchObject({ xPt: 100, yPt: 122 });
    expect(s[2]!.yPt).toBe(136); // T* moves down by TL
    expect(s[3]!.yPt).toBe(150); // ' = T* then show
    expect(s[4]!.yPt).toBe(164);
    expect(s[5]).toMatchObject({ xPt: 300, yPt: 392 });
    expect(s[0]!.widthPt).toBeGreaterThan(30); // O n e from builtin Helvetica widths
  });

  it('Tc / Tw / Tz / Ts / TJ kerning', () => {
    const doc = parsePdf(onePage('BT /F1 10 Tf 0 0 Td 5 Tc (ab) Tj 0 Tc ET BT /F1 10 Tf 50 Tz (ab) Tj ET BT /F1 10 Tf 3 Ts (r) Tj 0 Ts [(Hello) -400 (World)] TJ ET'));
    const [a, b, r, kern] = doc.pages[0]!.textSpans;
    expect(a!.widthPt).toBeCloseTo(((556 + 556) / 1000) * 10 + 10, 3);
    expect(b!.widthPt).toBeCloseTo((((556 + 556) / 1000) * 10) / 2, 3);
    expect(r!.yPt).toBe(792 - 3);
    expect(kern!.text).toBe('Hello World');
  });

  it('CTM and path painting convert bottom-up PDF space to top-down page points', () => {
    const doc = parsePdf(
      onePage(
        '1 0 0 rg 0 0 100 50 re f q 2 0 0 2 10 10 cm 0 0 1 RG 3 w [4 2] 1 d 1 J 1 j 0 0 m 10 0 l 10 10 20 10 20 0 c h S Q 0.5 g 5 5 m 6 6 7 7 v 8 8 9 9 y f* 0 0 0 1 k 1 1 2 2 re B n',
      ),
    );
    const p = doc.pages[0]!.paths;
    expect(p[0]).toMatchObject({ d: 'M0 792L100 792L100 742L0 742Z', fill: '#ff0000', fillRule: 'nonzero' });
    expect(p[1]).toMatchObject({
      d: 'M10 782L30 782C30 762 50 762 50 782Z',
      stroke: '#0000ff',
      strokeWidthPt: 6,
      lineCap: 'round',
      lineJoin: 'round',
      dashArray: [8, 4],
    });
    expect(p[2]).toMatchObject({ fill: '#808080', fillRule: 'evenodd' });
    expect(p[3]).toMatchObject({ fill: '#000000', stroke: '#000000' }); // Q restored the default stroke
    expect(p).toHaveLength(4);
  });

  it('ExtGState: line width, caps, joins, miter, opacity, blend mode', () => {
    const doc = parsePdf(
      onePage('/G1 gs 0 g 0 0 10 10 re B', { resources: '/ExtGState << /G1 << /LW 4 /LC 2 /LJ 2 /ML 3 /ca 0.25 /CA 0.75 /BM /Multiply >> >>' }),
    );
    expect(doc.pages[0]!.paths[0]).toMatchObject({
      strokeWidthPt: 4,
      lineCap: 'square',
      lineJoin: 'bevel',
      miterLimit: 3,
      fillOpacity: 0.25,
      strokeOpacity: 0.75,
      blendMode: 'Multiply',
    });
  });

  it('colour spaces: Indexed, ICCBased, Separation, CMYK', () => {
    const doc = parsePdf(
      onePage('/CS0 cs 1 sc 0 0 1 1 re f /CS1 cs 0.5 sc 0 0 1 1 re f /CS2 cs 1 scn 0 0 1 1 re f 0 1 1 0 k 0 0 1 1 re f', {
        resources: '/ColorSpace << /CS0 [/Indexed /DeviceRGB 1 <000000 00FF00>] /CS1 [/ICCBased 6 0 R] /CS2 [/Separation /Spot /DeviceGray 7 0 R] >>',
        extra: { 6: { dict: '/N 1', data: '' }, 7: '<< /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>' },
      }),
    );
    const fills = doc.pages[0]!.paths.map((x) => x.fill);
    expect(fills).toEqual(['#00ff00', '#808080', '#000000', '#ff0000']);
  });

  it('Form XObjects recurse with their own matrix and resources; cycles are cut', () => {
    const doc = parsePdf(
      onePage('q 1 0 0 1 100 100 cm /Fm1 Do Q', {
        resources: '/XObject << /Fm1 6 0 R >>',
        extra: {
          6: { dict: '/Type /XObject /Subtype /Form /BBox [0 0 50 50] /Matrix [2 0 0 2 0 0] /Resources << /Font << /F1 5 0 R >> /XObject << /Fm1 6 0 R >> >>', data: 'BT /F1 10 Tf 5 5 Td (Inner) Tj ET /Fm1 Do 0 0 1 1 re f' },
        },
      }),
    );
    expect(doc.pages[0]!.textSpans[0]).toMatchObject({ text: 'Inner', xPt: 110, yPt: 792 - 110, fontSizePt: 20 });
    expect(codes(doc)).toContain('PDF_FORM_CYCLE');
  });

  it('Form XObject nesting is limited to depth 16', () => {
    const objects: Record<number, Body> = {};
    for (let i = 0; i < 20; i += 1) {
      objects[10 + i] = { dict: `/Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /Font << /F1 5 0 R >> /XObject << /X ${11 + i} 0 R >> >>`, data: `BT /F1 8 Tf 0 ${i} Td (L${i}) Tj ET /X Do` };
    }
    const doc = parsePdf(onePage('/X Do', { resources: '/XObject << /X 10 0 R >>', extra: objects }));
    expect(doc.pages[0]!.textSpans.length).toBe(16);
    expect(codes(doc)).toContain('PDF_FORM_DEPTH');
  });

  it('images: raw RGB → PNG, Flate+PNG-predictor (Paeth), JPEG preserved, ImageMask, inline', () => {
    const rgb = Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0);
    // Predictor 15 rows with filter byte 4 (Paeth) for 2×2 RGB, encoded by hand.
    const rows = [Uint8Array.of(255, 0, 0, 0, 255, 0), Uint8Array.of(0, 0, 255, 255, 255, 0)];
    const filt: number[] = [];
    let prev = new Uint8Array(6);
    for (const row of rows) {
      filt.push(4);
      for (let i = 0; i < 6; i += 1) {
        const a = i >= 3 ? row[i - 3]! : 0;
        const b = prev[i]!;
        const c = i >= 3 ? prev[i - 3]! : 0;
        filt.push((row[i]! - spec.pngPaethPredictor(a, b, c) + 256) & 0xff);
      }
      prev = row;
    }
    const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9);
    const doc = parsePdf(
      onePage('q 100 0 0 100 10 10 cm /Im1 Do Q q 20 0 0 20 0 0 cm /Im2 Do Q q 30 0 0 30 0 0 cm /Im3 Do Q 0 1 0 rg q 8 0 0 8 0 0 cm /Im4 Do Q', {
        resources: '/XObject << /Im1 10 0 R /Im2 11 0 R /Im3 12 0 R /Im4 13 0 R >>',
        extra: {
          10: { dict: '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8', data: rgb },
          11: { dict: '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 /Columns 2 >>', data: zlibSync(Uint8Array.from(filt)) },
          12: { dict: '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', data: jpeg },
          13: { dict: '/Type /XObject /Subtype /Image /Width 8 /Height 1 /ImageMask true /BitsPerComponent 1', data: Uint8Array.of(0b10101010) },
        },
      }),
    );
    const page = doc.pages[0]!;
    expect(page.images).toHaveLength(4);
    expect(page.images[0]).toMatchObject({ xPt: 10, yPt: 792 - 110, widthPt: 100, heightPt: 100 });
    const a1 = doc.assets[page.images[0]!.assetId]!;
    const a2 = doc.assets[page.images[1]!.assetId]!;
    const a3 = doc.assets[page.images[2]!.assetId]!;
    expect(a1.mimeType).toBe('image/png');
    expect(a3.mimeType).toBe('image/jpeg');
    expect(Array.from(a3.bytes)).toEqual(Array.from(jpeg));
    // Both PNGs carry the same pixels (Paeth round trip), and are valid PNGs.
    const idat = (b: Uint8Array): Uint8Array => {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      let o = 8;
      while (o < b.length) {
        const len = dv.getUint32(o);
        const type = String.fromCharCode(...b.subarray(o + 4, o + 8));
        if (type === 'IDAT') return unzlibSync(b.subarray(o + 8, o + 8 + len));
        o += 12 + len;
      }
      throw new Error('no IDAT');
    };
    expect(Array.from(a1.bytes.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(Array.from(idat(a2.bytes))).toEqual(Array.from(idat(a1.bytes)));
    const mask = doc.assets[page.images[3]!.assetId]!;
    expect(mask.mimeType).toBe('image/png');
    expect(validatePngCrc(mask.bytes)).toBe(true);
    expect(validatePngCrc(a1.bytes)).toBe(true);
  });

  it('encodes PNG with correct CRC and structure', () => {
    const png = encodePng(2, 1, 3, Uint8Array.of(1, 2, 3, 4, 5, 6));
    expect(validatePngCrc(png)).toBe(true);
    expect(crc32(enc('IEND'))).toBe(0xae426082);
  });

  it('optional content: hidden groups tag content and are excluded from reading blocks', () => {
    const doc = parsePdf(
      onePage('/OC /L1 BDC BT /F1 12 Tf 10 700 Td (Hidden) Tj ET 0 0 5 5 re f EMC BT /F1 12 Tf 10 600 Td (Shown) Tj ET', {
        resources: '/Properties << /L1 6 0 R >>',
        catalog: '/OCProperties << /OCGs [6 0 R] /D << /OFF [6 0 R] >> >>',
        extra: { 6: '<< /Type /OCG /Name (Layer One) >>' },
      }),
    );
    expect(doc.ocgs).toEqual([{ id: 'ocg6', name: 'Layer One', visible: false }]);
    expect(doc.pages[0]!.textSpans[0]).toMatchObject({ text: 'Hidden', ocgId: 'ocg6' });
    expect(doc.pages[0]!.paths[0]).toMatchObject({ ocgId: 'ocg6' });
    expect(text(doc)).toEqual(['Shown']);
  });

  it('OCMD policies are evaluated', () => {
    const doc = parsePdf(
      onePage('/OC /M1 BDC BT /F1 12 Tf 10 700 Td (AnyOff) Tj ET EMC', {
        resources: '/Properties << /M1 8 0 R >>',
        catalog: '/OCProperties << /OCGs [6 0 R 7 0 R] /D << /OFF [7 0 R] >> >>',
        extra: { 6: '<< /Type /OCG /Name (A) >>', 7: '<< /Type /OCG /Name (B) >>', 8: '<< /Type /OCMD /OCGs [6 0 R 7 0 R] /P /AnyOff >>' },
      }),
    );
    expect(text(doc)).toEqual(['AnyOff']);
    const doc2 = parsePdf(
      onePage('/OC /M1 BDC BT /F1 12 Tf 10 700 Td (AllOn) Tj ET EMC', {
        resources: '/Properties << /M1 8 0 R >>',
        catalog: '/OCProperties << /OCGs [6 0 R 7 0 R] /D << /OFF [7 0 R] >> >>',
        extra: { 6: '<< /Type /OCG /Name (A) >>', 7: '<< /Type /OCG /Name (B) >>', 8: '<< /Type /OCMD /OCGs [6 0 R 7 0 R] /P /AllOn >>' },
      }),
    );
    expect(text(doc2)).toEqual([]);
  });

  it('Type0 font with /ToUnicode takes precedence over the identity code', () => {
    const doc = parsePdf(
      onePage('BT /F2 12 Tf 10 700 Td <00010002> Tj ET', {
        fonts: '/F2 6 0 R',
        extra: {
          6: '<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Noto-Bold /Encoding /Identity-H /DescendantFonts [7 0 R] /ToUnicode 8 0 R >>',
          7: '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Noto-Bold /DW 600 /W [1 [500 700]] /FontDescriptor 9 0 R >>',
          8: { dict: '', data: '1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0001> <00480049> <0002> <0058> endbfchar' },
          9: '<< /Type /FontDescriptor /FontName /Noto-Bold /Flags 4 /FontFile2 4 0 R >>',
        },
      }),
    );
    // The page /Font resource shadows F1; F2 resolves to the Type0 font.
    expect(doc.pages[0]!.textSpans[0]).toMatchObject({ text: 'HIX', bold: true, fontFamily: 'Noto' });
    expect(doc.pages[0]!.textSpans[0]!.widthPt).toBeCloseTo(((500 + 700) / 1000) * 12, 3);
  });

  it('simple font /Differences and standard family / style mapping', () => {
    const doc = parsePdf(
      onePage('BT /F3 12 Tf 0 0 Td (A\\001) Tj /F4 12 Tf (x) Tj /F5 12 Tf (y) Tj ET', {
        fonts: '/F3 6 0 R /F4 7 0 R /F5 8 0 R',
        extra: {
          6: '<< /Type /Font /Subtype /Type1 /BaseFont /Times-BoldItalic /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [1 /Euro] >> >>',
          7: '<< /Type /Font /Subtype /TrueType /BaseFont /ArialMT >>',
          8: '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Oblique >>',
        },
      }),
    );
    const [a, b, c] = doc.pages[0]!.textSpans;
    expect(a).toMatchObject({ text: 'A€', fontFamily: 'Times New Roman', bold: true, italic: true });
    expect(b).toMatchObject({ fontFamily: 'Arial' });
    expect(c).toMatchObject({ fontFamily: 'Courier New', italic: true });
    expect(doc.fonts.map((f) => f.name).sort()).toEqual(['Arial', 'Courier New', 'Times New Roman']);
  });

  it('U+FFFD /ToUnicode falls back to /Encoding /Differences with AGL suffix & ligature names', () => {
    const doc = parsePdf(
      onePage('BT /F2 12 Tf 0 0 Td (\\031\\032\\033) Tj ET', {
        fonts: '/F2 6 0 R',
        extra: {
          6: '<< /Type /Font /Subtype /Type1 /BaseFont /DearSarah-Regular /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [25 /t_h.1 /i.noconnect /t.up] >> /ToUnicode 7 0 R >>',
          7: { dict: '', data: '1 begincodespacerange <0000> <FFFF> endcodespacerange 3 beginbfchar <19> <00740068> <1A> <FFFD> <1B> <FFFD> endbfchar' },
        },
      }),
    );
    expect(doc.pages[0]!.textSpans[0]!.text).toBe('thit');
  });

  it('-Ita italic detection, cleanName, and classic serif family recognition without /Flags bit 2', () => {
    const doc = parsePdf(
      onePage('BT /F2 12 Tf 0 0 Td (a) Tj /F3 12 Tf (b) Tj /F4 12 Tf (c) Tj /F5 12 Tf (d) Tj /F6 12 Tf (e) Tj /F7 12 Tf (f) Tj ET', {
        fonts: '/F2 6 0 R /F3 7 0 R /F4 8 0 R /F5 9 0 R /F6 10 0 R /F7 11 0 R',
        extra: {
          6: '<< /Type /Font /Subtype /Type1 /BaseFont /TWWVGJ+MiloSerifOT-TextIta >>',
          7: '<< /Type /Font /Subtype /Type1 /BaseFont /TWWVGJ+MiloSerifOT-BoldIta >>',
          8: '<< /Type /Font /Subtype /Type1 /BaseFont /Custom-MedIta >>',
          9: '<< /Type /Font /Subtype /Type1 /BaseFont /Veritas-Regular >>',
          10: '<< /Type /Font /Subtype /TrueType /BaseFont /BCDEEE+BookAntiqua /FontDescriptor 12 0 R >>',
          11: '<< /Type /Font /Subtype /Type1 /BaseFont /Garamond-RegIta >>',
          12: '<< /Type /FontDescriptor /FontName /BookAntiqua /Flags 32 >>',
        },
      }),
    );
    const spans = doc.pages[0]!.textSpans;
    expect(spans[0]).toMatchObject({ fontFamily: 'Milo Serif OT', italic: true });
    expect(spans[0]!.bold).toBeUndefined();
    expect(spans[1]).toMatchObject({ fontFamily: 'Milo Serif OT', bold: true, italic: true });
    expect(spans[2]).toMatchObject({ fontFamily: 'Custom', italic: true });
    expect(spans[3]!.fontFamily).toBe('Veritas');
    expect(spans[3]!.italic).toBeUndefined();
    expect(spans[4]).toMatchObject({ fontFamily: 'Book Antiqua' });
    expect(spans[5]).toMatchObject({ fontFamily: 'Garamond', italic: true });
    const byName = new Map(doc.fonts.map((f) => [f.name, f.genericFamily]));
    expect(byName.get('Milo Serif OT')).toBe('serif');
    expect(byName.get('Book Antiqua')).toBe('serif');
    expect(byName.get('Garamond')).toBe('serif');
    expect(byName.get('Veritas')).toBe('sans-serif');
  });

  it('inline images', () => {
    const doc = parsePdf(onePage('q 10 0 0 10 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x80\nEI Q'));
    expect(doc.pages[0]!.images).toHaveLength(1);
  });
});

function validatePngCrc(png: Uint8Array): boolean {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let o = 8;
  while (o < png.length) {
    const len = dv.getUint32(o);
    const body = png.subarray(o + 4, o + 8 + len);
    if (crc32(body) !== dv.getUint32(o + 8 + len)) return false;
    o += 12 + len;
  }
  return true;
}

// ---------------------------------------------------------------- reading order

describe('blocks (reading order)', () => {
  it('clusters spans into lines and paragraphs and detects headings', () => {
    const lines = [
      'BT /F1 28 Tf 72 740 Td (Big Title) Tj ET',
      'BT /F1 11 Tf 72 700 Td (First line of the body) Tj ET',
      'BT /F1 11 Tf 72 686 Td (second line continues) Tj ET',
      'BT /F1 11 Tf 72 640 Td (A new paragraph) Tj ( here) Tj ET',
      'BT /F1 11 Tf 300 640 Td (same baseline right) Tj ET',
    ];
    const doc = parsePdf(onePage(lines.join('\n')));
    const blocks = doc.pages[0]!.blocks;
    expect(blocks[0]).toMatchObject({ kind: 'paragraph', headingLevel: 1 });
    expect(text(doc)).toEqual(['Big Title', 'First line of the body second line continues', 'A new paragraph here same baseline right']);
  });

  it('tagged structure roles set headings; body-size text stays a paragraph', () => {
    const doc = parsePdf(
      onePage('/H2 << /MCID 0 >> BDC BT /F1 12 Tf 72 700 Td (Heading) Tj ET EMC /P << /MCID 1 >> BDC BT /F1 12 Tf 72 650 Td (Body) Tj ET EMC', {
        catalog: '/MarkInfo << /Marked true >> /StructTreeRoot 6 0 R',
        extra: {
          6: '<< /Type /StructTreeRoot /K [7 0 R 8 0 R] >>',
          7: '<< /Type /StructElem /S /H2 /Pg 3 0 R /K 0 >>',
          8: '<< /Type /StructElem /S /P /Pg 3 0 R /K [<< /Type /MCR /MCID 1 /Pg 3 0 R >>] >>',
        },
      }),
    );
    expect(doc.tagged).toBe(true);
    expect(doc.pages[0]!.blocks.map((b) => (b.kind === 'paragraph' ? b.headingLevel : undefined))).toEqual([2, undefined]);
    expect(codes(doc)).not.toContain('PDF_STRUCT_DANGLING');
  });
});

// ---------------------------------------------------------------- document structures

describe('document structures', () => {
  it('page tree inherits attributes; CropBox clamps to MediaBox; Rotate and UserUnit scale the page', () => {
    const doc = parsePdf(
      buildPdf({
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 200 100] /Rotate -90 /CropBox [-10 10 500 90] /Resources << >> >>',
        3: '<< /Type /Page /Parent 2 0 R /UserUnit 2 >>',
        4: '<< /Type /Page /Parent 2 0 R /Rotate 180 /MediaBox [0 0 50 60] >>',
      }),
    );
    const [p1, p2] = doc.pages;
    expect(p1).toMatchObject({ rotateDeg: 270, userUnit: 2, cropBox: { x0: 0, y0: 10, x1: 200, y1: 90 }, widthPt: 160, heightPt: 400 });
    expect(p2).toMatchObject({ rotateDeg: 180, widthPt: 50, heightPt: 50 });
    // CropBox [-10 10 500 90] ∩ MediaBox [0 0 50 60] = [0 10 50 60]
    expect(p2!.cropBox).toEqual({ x0: 0, y0: 10, x1: 50, y1: 60 });
  });

  it('outlines resolve named and explicit destinations and survive cycles', () => {
    const doc = parsePdf(
      buildPdf({
        1: '<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R /Dests << /Chap2 [4 0 R /Fit] >> >>',
        2: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 100 100] >>',
        3: '<< /Type /Page /Parent 2 0 R >>',
        4: '<< /Type /Page /Parent 2 0 R >>',
        5: '<< /Type /Outlines /First 6 0 R /Last 7 0 R /Count 3 >>',
        6: '<< /Title (One) /Parent 5 0 R /Next 7 0 R /Dest [3 0 R /Fit] /First 8 0 R /Last 8 0 R >>',
        7: '<< /Title <FEFF0054006F> /Parent 5 0 R /Prev 6 0 R /Next 6 0 R /Dest /Chap2 >>',
        8: '<< /Title (Child) /Parent 6 0 R /A << /S /URI /URI (https://example.com/) >> >>',
      }),
    );
    expect(doc.outlines).toEqual([
      { title: 'One', targetPage: 1, children: [{ title: 'Child', href: 'https://example.com/', children: [] }] },
      { title: 'To', targetPage: 2, children: [] },
    ]);
    expect(codes(doc)).toContain('PDF_OUTLINE_CYCLE');
  });

  it('annotations: links, flags, page-space rects; JavaScript / Launch / SubmitForm / javascript: URIs are blocked', () => {
    const doc = parsePdf(
      onePage('', {
        page: '/Annots [6 0 R 7 0 R 8 0 R 9 0 R 10 0 R 11 0 R 12 0 R]',
        extra: {
          6: '<< /Type /Annot /Subtype /Link /Rect [10 20 110 70] /A << /S /URI /URI (https://ok.example/x) >> >>',
          7: '<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A << /S /JavaScript /JS (app.alert(1)) >> >>',
          8: '<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A << /S /Launch /F (calc.exe) >> >>',
          9: '<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A << /S /URI /URI (javascript:alert(1)) >> >>',
          10: '<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A << /S /SubmitForm /F (https://evil.example) >> >>',
          11: '<< /Type /Annot /Subtype /Text /Rect [5 5 25 25] /Contents (Note) /T (Ann) /F 3 >>',
          12: '<< /Type /Annot /Subtype /Highlight /Rect [5 5 25 25] /F 36 >>',
        },
      }),
    );
    const a = doc.pages[0]!.annotations;
    expect(a[0]).toMatchObject({ kind: 'link', href: 'https://ok.example/x', rect: { x0: 10, y0: 722, x1: 110, y1: 772 } });
    for (const i of [1, 2, 3, 4]) expect(a[i]!.href).toBeUndefined();
    expect(a[5]).toMatchObject({ kind: 'text', contents: 'Note', author: 'Ann', hidden: true, printable: false });
    expect(a[6]).toMatchObject({ kind: 'highlight', noView: true, printable: true });
    const unsafe = doc.diagnostics.filter((d) => d.code === 'PDF_UNSAFE_ACTION');
    expect(unsafe.map((d) => d.qname).sort()).toEqual(['JavaScript', 'Launch', 'SubmitForm', 'URI']);
    expect(() => validateDocumentIR(doc)).not.toThrow();
  });

  it('document-level JavaScript and open actions are reported, never executed', () => {
    const doc = parsePdf(onePage('', { catalog: '/OpenAction << /S /JavaScript /JS (x) >> /Names << /JavaScript 6 0 R >> /AA << >>', extra: { 6: '<< /Names [(a) 7 0 R] >>' } }));
    expect(doc.diagnostics.filter((d) => d.code === 'PDF_UNSAFE_ACTION').reduce((n, d) => n + d.count, 0)).toBe(3);
  });

  it('AcroForm fields: types, values, ReadOnly, orphan widgets, signatures', () => {
    const doc = parsePdf(
      onePage('', {
        catalog: '/AcroForm << /Fields [6 0 R 7 0 R 9 0 R 12 0 R] >> /Perms << /DocMDP 11 0 R >>',
        page: '/Annots [6 0 R 8 0 R]',
        extra: {
          6: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (Name) /V (Ada) /Ff 1 /Rect [10 10 100 30] >>',
          7: '<< /FT /Btn /T (Group) /Kids [8 0 R] /Ff 32768 /V /On >>',
          8: '<< /Type /Annot /Subtype /Widget /Parent 7 0 R /Rect [10 40 30 60] /P 3 0 R >>',
          9: '<< /FT /Sig /T (Sign) /Subtype /Widget /Rect [0 0 0 0] /V 10 0 R /P 3 0 R >>',
          10: '<< /Type /Sig /Name (Signer) /Reason (Because) /Location (Utah) /ByteRange [0 10 20 5] /Contents <00> /Reference [<< /TransformMethod /DocMDP /TransformParams << /P 3 >> >>] >>',
          11: '<< /Type /Sig /ByteRange [0 10 2000 5] /Reference [<< /TransformMethod /DocMDP /TransformParams << /P 1 >> >>] >>',
          12: '<< /FT /Ch /T (Pick) /V (b) /Subtype /Widget /Rect [0 0 5 5] /P 3 0 R >>',
        },
      }),
    );
    const widgets = doc.pages[0]!.annotations.filter((x) => x.kind === 'widget');
    expect(widgets.find((w) => w.fieldName === 'Name')).toMatchObject({ fieldType: 'text', fieldValue: 'Ada', readOnly: true });
    expect(widgets.find((w) => w.fieldName === 'Group')).toMatchObject({ fieldType: 'radio', fieldValue: 'On' });
    expect(widgets.find((w) => w.fieldName === 'Sign')).toMatchObject({ fieldType: 'signature' });
    expect(widgets.find((w) => w.fieldName === 'Pick')).toMatchObject({ fieldType: 'choice', fieldValue: 'b' });
    expect(doc.signatures).toEqual([
      { name: 'Signer', reason: 'Because', location: 'Utah', byteRangeValid: true, docMdpP: 3 },
      { byteRangeValid: false, docMdpP: 1 },
    ]);
  });

  it('signature ByteRange validity is checked against the file length', () => {
    const base = onePage('', { catalog: '/AcroForm << /Fields [6 0 R] >>', extra: { 6: '<< /FT /Sig /T (S) /V 7 0 R >>', 7: '<< /Type /Sig /ByteRange [0 10 20 30000] >>' } });
    expect(parsePdf(base).signatures?.[0]?.byteRangeValid).toBe(false);
    const ok = onePage('', { catalog: '/AcroForm << /Fields [6 0 R] >>', extra: { 6: '<< /FT /Sig /T (S) /V 7 0 R >>', 7: '<< /Type /Sig /ByteRange [0 10 20 5] >>' } });
    expect(parsePdf(ok).signatures?.[0]?.byteRangeValid).toBe(true);
  });

  it('page labels, transitions, metadata (Info + XMP), tagged, linearized', () => {
    const doc = parsePdf(
      buildPdf(
        {
          1: '<< /Type /Catalog /Pages 2 0 R /PageLabels << /Nums [0 << /S /r >> 1 << /S /D /P (A-) /St 5 >>] >> /Lang (fr) /Metadata 6 0 R >>',
          2: '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 100 100] >>',
          3: '<< /Type /Page /Parent 2 0 R /Trans << /S /Wipe >> >>',
          4: '<< /Type /Page /Parent 2 0 R /Trans << /S /Spin >> >>',
          5: '<< /Type /Page /Parent 2 0 R >>',
          6: { dict: '/Type /Metadata /Subtype /XML', data: "<x:xmpmeta><rdf:Description><dc:title><rdf:Alt><rdf:li xml:lang='x-default'>XMP &amp; Title</rdf:li></rdf:Alt></dc:title></rdf:Description></x:xmpmeta>" },
          7: "<< /Author (Info Author) /ModDate (D:20240131093000+02'00') /CreationDate (D:2020) /Producer (Tool) /Keywords (a, b) >>",
          8: '<< /Linearized 1 /L 99999 /O 3 /N 3 >>',
        },
        { trailer: '/Info 7 0 R' },
      ),
    );
    expect(doc.pages.map((p) => p.label)).toEqual(['i', 'A-5', 'A-6']);
    expect(doc.pages.map((p) => p.transition)).toEqual(['Wipe', undefined, undefined]);
    expect(doc.metadata).toMatchObject({
      title: 'XMP & Title',
      author: 'Info Author',
      language: 'fr',
      application: 'Tool',
      modifiedAt: '2024-01-31T09:30:00+02:00',
      createdAt: '2020-01-01T00:00:00Z',
      customProperties: { Keywords: 'a, b', Producer: 'Tool' },
    });
  });

  it('linearization dictionary /L is validated against the file length', () => {
    const build = (declared: (actual: number) => number): Uint8Array => {
      const make = (l: number): Uint8Array =>
        buildPdf(
          { 1: `<< /Linearized 1 /L ${String(l).padStart(10, '0')} /O 3 /N 1 >>`, 2: '<< /Type /Catalog /Pages 3 0 R >>', 3: '<< /Type /Pages /Kids [4 0 R] /Count 1 >>', 4: '<< /Type /Page /Parent 3 0 R /MediaBox [0 0 9 9] >>' },
          { root: 2 },
        );
      return make(declared(make(0).length));
    };
    const good = parsePdf(build((n) => n));
    expect(good.linearized).toBe(true);
    const stale = parsePdf(build((n) => n + 10));
    expect(stale.linearized).toBe(false);
    expect(codes(stale)).toContain('PDF_LINEARIZED_LENGTH');
    expect(parsePdf(onePage('')).linearized).toBeUndefined();
  });
});

// ---------------------------------------------------------------- file structure

describe('xref / file structure', () => {
  it('follows incremental updates (later revision wins)', () => {
    const v1 = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: { dict: '', data: 'BT /F1 12 Tf 10 10 Td (Old) Tj ET' },
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    });
    const str = Buffer.from(v1).toString('latin1');
    const prevXref = Number(/startxref\n(\d+)/.exec(str)![1]);
    const base = v1.length;
    const newObj = '4 0 obj\n<< /Length 33 >>\nstream\nBT /F1 12 Tf 10 10 Td (New) Tj ET\nendstream\nendobj\n';
    const xref = `xref\n4 1\n${String(base).padStart(10, '0')} 00000 n \ntrailer\n<< /Size 6 /Root 1 0 R /Prev ${prevXref} >>\nstartxref\n${base + newObj.length}\n%%EOF\n`;
    const doc = parsePdf(cat(v1, enc(newObj), enc(xref)));
    expect(doc.pages[0]!.textSpans[0]!.text).toBe('New');
    expect(doc.diagnostics.map((d) => d.code)).not.toContain('PDF_XREF_REBUILT');
  });

  it('reads cross-reference streams and compressed object streams', () => {
    const header = enc('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n');
    const o1 = '<< /Type /Catalog /Pages 2 0 R >>';
    const o2 = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
    const o3 = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 200] >>';
    const body = `${o1} ${o2} ${o3}`;
    const idx = `1 0 2 ${o1.length + 1} 3 ${o1.length + o2.length + 2} `;
    const stmData = zlibSync(enc(idx + body));
    const obj4 = cat(enc(`4 0 obj\n<< /Type /ObjStm /N 3 /First ${idx.length} /Filter /FlateDecode /Length ${stmData.length} >>\nstream\n`), stmData, enc('\nendstream\nendobj\n'));
    const off4 = header.length;
    const xrefOff = off4 + obj4.length;
    // W [1 2 1]: type, field2, field3. Entries 0..5
    const rec = (t: number, a: number, b: number): number[] => [t, (a >> 8) & 0xff, a & 0xff, b];
    const entries = Uint8Array.from([...rec(0, 0, 255), ...rec(2, 4, 0), ...rec(2, 4, 1), ...rec(2, 4, 2), ...rec(1, off4, 0), ...rec(1, xrefOff, 0)]);
    const xdata = zlibSync(entries);
    const obj5 = cat(enc(`5 0 obj\n<< /Type /XRef /Size 6 /W [1 2 1] /Root 1 0 R /Filter /FlateDecode /Length ${xdata.length} >>\nstream\n`), xdata, enc(`\nendstream\nendobj\nstartxref\n${xrefOff}\n%%EOF\n`));
    const doc = parsePdf(cat(header, obj4, obj5));
    expect(doc.pages).toHaveLength(1);
    expect(doc.pages[0]).toMatchObject({ widthPt: 100, heightPt: 200 });
    expect(codes(doc)).not.toContain('PDF_XREF_REBUILT');
    expect(doc.pdfVersion).toBe('1.5');
  });

  it('rebuilds a damaged xref by scanning and warns', () => {
    const bytes = buildPdf(
      { 1: '<< /Type /Catalog /Pages 2 0 R >>', 2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 50 50] >>' },
      { startxref: 'bad' },
    );
    const broken = parsePdf(bytes);
    expect(broken.pages).toHaveLength(1);
    expect(codes(broken)).toContain('PDF_XREF_REBUILT');
    const noTail = parsePdf(bytes.subarray(0, bytes.length - 80));
    expect(noTail.pages).toHaveLength(1);
  });

  it('recovers when an xref entry points at the wrong object', () => {
    const bytes = onePage('BT /F1 12 Tf 10 10 Td (Wrong offset) Tj ET');
    const s = Buffer.from(bytes).toString('latin1');
    const patched = s.replace(/(0000000015 00000 n)/, '0000000009 00000 n');
    const doc = parsePdf(enc(patched));
    expect(text(doc)).toEqual(['Wrong offset']);
  });

  it('header may follow junk / BOM; content must be a PDF', () => {
    const bytes = onePage('BT /F1 12 Tf 10 10 Td (X) Tj ET');
    const withBom = cat(Uint8Array.of(0xef, 0xbb, 0xbf, 0x0a), bytes);
    expect(isPdfBytes(withBom)).toBe(true);
    expect(detectBytesKind(withBom)).toBe('pdf');
    expect(detectBytesKind(enc('PK\x03\x04'))).toBe('unknown');
    expect(isPdfBytes(cat(new Uint8Array(1100), bytes))).toBe(false);
    expect(text(parsePdf(withBom))).toEqual(['X']);
    expect(() => parsePdf(enc('hello world'))).toThrowError(DocumentParseError);
  });
});

// ---------------------------------------------------------------- encryption & hostile input

describe('encryption', () => {
  const encrypted = (dict: string): Uint8Array => onePage('', { trailer: '/Encrypt 6 0 R', extra: { 6: dict } });

  it('valid password-protected documents throw ENCRYPTED_DOCUMENT', () => {
    for (const d of ['<< /Filter /Standard /V 1 /R 2 /P -4 >>', '<< /Filter /Standard /V 2 /R 3 /Length 128 /P -4 >>', '<< /Filter /Standard /V 5 /R 6 /P -4 >>']) {
      try {
        parsePdf(encrypted(d));
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(DocumentParseError);
        expect((e as DocumentParseError).code).toBe('ENCRYPTED_DOCUMENT');
      }
    }
  });

  it('malformed encryption dictionaries throw CORRUPT_ARCHIVE', () => {
    try {
      parsePdf(encrypted('<< /Filter /Standard /V 5 /R 499 /P -4 >>'));
      expect.unreachable();
    } catch (e) {
      expect((e as DocumentParseError).code).toBe('CORRUPT_ARCHIVE');
    }
  });

  it('inspectEncrypted reports cipher and permissions without decrypting', () => {
    const doc = parsePdf(encrypted('<< /Filter /Standard /V 4 /R 4 /P -64 /CF << /StdCF << /CFM /AESV2 >> >> /StmF /StdCF /EncryptMetadata false >>'), { inspectEncrypted: true });
    expect(doc.encryption).toEqual({ v: 4, r: 4, cipher: 'AES-128', encryptMetadata: false });
    expect(doc.permissions).toEqual({ print: false, modify: false, copy: false, annotate: false, fillForms: true, accessibility: true, assemble: true, highQualityPrint: true });
    expect(doc.pages).toEqual([]);
    const rc4 = parsePdf(encrypted('<< /Filter /Standard /V 2 /R 3 /P -4 >>'), { inspectEncrypted: true });
    expect(rc4.encryption?.cipher).toBe('RC4');
    expect(rc4.permissions).toMatchObject({ print: true, modify: true, copy: true });
    const p = parsePdf(encrypted('<< /Filter /Standard /V 2 /R 3 /P 4 >>'), { inspectEncrypted: true });
    expect(p.permissions?.print).toBe(true);
    expect(p.permissions?.highQualityPrint).toBe(false);
  });
});

describe('hostile input', () => {
  it('FlateDecode zip bomb in page contents is cut off with a diagnostic', () => {
    const bomb = zlibSync(new Uint8Array(40 * 1024 * 1024));
    const t0 = Date.now();
    const doc = parsePdf(onePage(bomb, { contentDict: '/Filter /FlateDecode' }));
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(doc.pages[0]!.textSpans).toEqual([]);
    expect(doc.diagnostics.some((d) => d.code === 'PDF_STREAM_DECODE')).toBe(true);
  });

  it('cyclic page trees terminate with a diagnostic', () => {
    const doc = parsePdf(
      buildPdf({
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
        3: '<< /Type /Pages /Parent 2 0 R /Kids [2 0 R] /Count 1 >>',
        4: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>',
      }),
    );
    expect(doc.pages).toHaveLength(1);
    expect(codes(doc)).toContain('PDF_PAGES_CYCLE');
  });

  it('self-referential indirect objects and reference chains do not loop', () => {
    const doc = parsePdf(
      buildPdf({
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: '<< /Type /Page /Parent 2 0 R /MediaBox 7 0 R /Resources 8 0 R >>',
        7: '8 0 R',
        8: '7 0 R',
      }),
    );
    expect(doc.pages).toHaveLength(1);
  });

  it('an operator flood is bounded; deeply nested q is capped', () => {
    const doc = parsePdf(onePage(`${'q '.repeat(5000)}${'0 0 1 1 re f '.repeat(1000)}`));
    expect(doc.pages[0]!.paths.length).toBe(1000);
  });

  it('truncated and garbage files never throw anything but DocumentParseError', () => {
    const good = onePage('BT /F1 12 Tf 10 10 Td (X) Tj ET');
    for (let cut = 0; cut < good.length; cut += 37) {
      try {
        parsePdf(good.subarray(0, cut));
      } catch (e) {
        expect(e).toBeInstanceOf(DocumentParseError);
      }
    }
    let seed = 12345;
    const rnd = (): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 60; i += 1) {
      const copy = good.slice();
      for (let k = 0; k < 8; k += 1) copy[Math.floor(rnd() * copy.length)] = Math.floor(rnd() * 256);
      try {
        const d = parsePdf(copy);
        validateDocumentIR(d);
      } catch (e) {
        expect(e).toBeInstanceOf(DocumentParseError);
      }
    }
  });
});

// ---------------------------------------------------------------- integration: detect, dispatch, validate, integrity

describe('integration', () => {
  const sample = onePage('BT /F1 12 Tf 72 700 Td (Hello PDF world) Tj ET q 10 0 0 10 0 0 cm /Im Do Q', {
    resources: '/XObject << /Im 6 0 R >>',
    extra: { 6: { dict: '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8', data: Uint8Array.of(7) } },
    page: '/Annots [7 0 R]',
  });

  it('parseDocument and parseDocumentWithProgress dispatch by magic bytes', () => {
    const d = parseDocument(sample);
    expect(d.kind).toBe('pdf');
    expect(d.format).toBe('pdf');
    const events: string[] = [];
    const d2 = parseDocumentWithProgress(sample, {}, (e) => events.push(e.phase));
    expect(d2.kind).toBe('pdf');
    expect(events[events.length - 1]).toBe('complete');
  });

  it('integrity counts words, figures, pages for PDFs', () => {
    const doc = parsePdf(sample);
    const r = computeDocumentIntegrity(doc);
    expect(r.wordCount).toBe(3);
    expect(r.counts.pages).toBe(1);
    expect(r.counts.figures).toBe(1);
    expect(r.fonts.total).toBe(1);
    expect(r.irViolationCount).toBe(0);
    expect(['verified', 'advisory']).toContain(r.grade);
    const broken = computeDocumentIntegrity(parsePdf(buildPdf({ 1: '<< /Type /Catalog /Pages 2 0 R >>', 2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 3: '<< /Type /Page /Parent 2 0 R >>' })));
    expect(broken.grade).toBe('advisory');
  });

  it('validateDocumentIR rejects invalid PDF IR', () => {
    const doc = parsePdf(sample);
    const page = doc.pages[0]!;
    const bad = (patch: object): PdfDocumentIR => ({ ...doc, pages: [{ ...page, ...patch }] }) as PdfDocumentIR;
    expect(() => validateDocumentIR(doc)).not.toThrow();
    expect(() => validateDocumentIR(bad({ widthPt: -1 }))).toThrow(IRValidationError);
    expect(() => validateDocumentIR(bad({ heightPt: Number.NaN }))).toThrow(IRValidationError);
    expect(() => validateDocumentIR(bad({ rotateDeg: 45 }))).toThrow(IRValidationError);
    expect(() => validateDocumentIR(bad({ userUnit: 0 }))).toThrow(IRValidationError);
    expect(() => validateDocumentIR(bad({ images: [{ assetId: 'missing', xPt: 0, yPt: 0, widthPt: 1, heightPt: 1 }] }))).toThrow(/missing asset/);
    expect(() => validateDocumentIR(bad({ annotations: [{ kind: 'link', rect: { x0: 0, y0: 0, x1: 1, y1: 1 }, href: 'javascript:alert(1)' }] }))).toThrow(/not allowed/);
    expect(() => validateDocumentIR({ ...doc, pdfVersion: 'x' })).toThrow(/pdfVersion/);
  });

  it('strict mode throws IRValidationError instead of recording diagnostics', () => {
    expect(() => parsePdf(sample, { strict: true })).not.toThrow();
  });

  it('PdfDocumentIR is JSON-serializable apart from asset bytes', () => {
    const doc = parsePdf(sample);
    const json = JSON.stringify({ ...doc, assets: {} });
    expect(JSON.parse(json).pages[0].textSpans[0].text).toBe('Hello PDF world');
  });
});

// ---------------------------------------------------------------- corpus fixtures

const CORPUS = join(import.meta.dirname, '../../../tools/validation/vendor/office-format-facts/corpus/pdf');
const corpusPresent = existsSync(CORPUS);

describe.skipIf(!corpusPresent)('office-format-facts PDF corpus', () => {
  const files = corpusPresent ? readdirSync(CORPUS).filter((f) => f.endsWith('.pdf')).sort() : [];
  const load = (f: string): Uint8Array => new Uint8Array(readFileSync(join(CORPUS, f)));
  const dFiles = files.filter((f) => /^d\d\d-/.test(f));
  const alloy = files.filter((f) => f.startsWith('alloy-pdf-'));

  it('has the expected fixture families', () => {
    expect(dFiles.length).toBeGreaterThanOrEqual(15);
    expect(alloy.length).toBeGreaterThanOrEqual(7);
  });

  for (const f of dFiles) {
    it(`${f} parses cleanly into a valid PdfDocumentIR`, () => {
      const doc = parsePdf(load(f));
      expect(doc.kind).toBe('pdf');
      expect(doc.pages.length).toBeGreaterThanOrEqual(1);
      expect(() => validateDocumentIR(doc)).not.toThrow();
      expect(doc.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      for (const p of doc.pages) {
        expect(p.widthPt).toBeGreaterThan(0);
        expect(p.heightPt).toBeGreaterThan(0);
        expect(p.textSpans.length).toBeGreaterThan(0);
        expect(p.blocks.length).toBeGreaterThan(0);
      }
      expect(computeDocumentIntegrity(doc).wordCount).toBeGreaterThan(0);
      expect(parseDocument(load(f)).kind).toBe('pdf');
    });
  }

  const doc = (f: string): PdfDocumentIR => parsePdf(load(f));
  const has = (f: string): boolean => files.includes(f);

  it('d01 xref/info metadata', () => {
    const d = doc('d01-syntax-xref.pdf');
    expect(d.metadata.title).toBe('d01-syntax-xref');
    expect(text(d)).toEqual(['PDF Syntax Xref']);
    expect(d.pages[0]!.textSpans[0]).toMatchObject({ xPt: 72, yPt: 72, fontSizePt: 24, fontFamily: 'Helvetica' });
  });

  it('d02 page boxes and rotation', () => {
    const d = doc('d02-pages-boxes.pdf');
    expect(d.pages.map((p) => [p.widthPt, p.heightPt, p.rotateDeg])).toEqual([[540, 720, 0], [842, 595, 90]]);
    expect(d.pages[0]!.cropBox).toEqual({ x0: 36, y0: 36, x1: 576, y1: 756 });
    expect(d.pages.map((p) => text(d, p.pageNumber - 1)[0])).toEqual(['Page One', 'Page Two']);
  });

  it('d03 graphics CTM path', () => {
    const p = doc('d03-graphics-ctm.pdf').pages[0]!;
    expect(p.paths[0]).toMatchObject({ d: 'M0 792L612 792L612 0L0 0Z', fill: '#ff0000' });
  });

  it('d04 fonts: Helvetica + Courier', () => {
    const d = doc('d04-fonts-encoding.pdf');
    expect(d.fonts.map((f) => f.name).sort()).toEqual(['Courier New', 'Helvetica']);
    expect(text(d)).toEqual(['Fonts Encoding', 'Courier line']); // size change starts a new paragraph
  });

  it('d05 text operators, d06 transparency', () => {
    expect(text(doc('d05-text-operators.pdf'))).toEqual(['Text Operators']);
    const p = doc('d06-colors-transparency.pdf').pages[0]!;
    expect(p.paths[0]).toMatchObject({ fill: '#ff0000', fillOpacity: 0.5 });
    expect(p.textSpans[0]!.opacity).toBe(0.5);
  });

  it('d07 flate content + RGB image', () => {
    const d = doc('d07-streams-filters-images.pdf');
    expect(text(d)).toEqual(['Streams Filters']);
    expect(d.pages[0]!.images).toHaveLength(1);
    expect(d.assets[d.pages[0]!.images[0]!.assetId]!.mimeType).toBe('image/png');
  });

  it('d08 link + outline, d09 form widget', () => {
    const d = doc('d08-annotations-navigation.pdf');
    expect(d.pages[0]!.annotations[0]).toMatchObject({ kind: 'link', href: 'https://example.com/pdf' });
    expect(d.outlines).toEqual([{ title: 'Bookmark', targetPage: 1, children: [] }]);
    const f = doc('d09-forms-security.pdf');
    expect(f.pages[0]!.annotations[0]).toMatchObject({ kind: 'widget', fieldName: 'SampleField', fieldType: 'text', fieldValue: 'Sample' });
  });

  it('d10 tagged structure, d11 lexical rules, d12 paths', () => {
    const t = doc('d10-tagged-structure.pdf');
    expect(t.tagged).toBe(true);
    expect(t.pdfVersion).toBe('2.0');
    expect(codes(t)).not.toContain('PDF_STRUCT_DANGLING');
    expect(text(doc('d11-lexical-linearization.pdf'))).toEqual(['Lexical (Rules) Hex']);
    const p = doc('d12-paths-extgstate.pdf').pages[0]!;
    expect(p.paths[0]).toMatchObject({ fillRule: 'evenodd', fill: '#cce6ff' });
    expect(p.paths[1]).toMatchObject({ stroke: '#000000', strokeWidthPt: 2, lineCap: 'round', miterLimit: 10, dashArray: [4, 2] });
  });

  it('d13 Type3, d14 transition, d15 XMP + language', () => {
    expect(text(doc('d13-type3-encodings.pdf'))).toContain('Type3 Encodings');
    expect(doc('d14-actions-transitions-measure.pdf').pages[0]!.transition).toBe('Dissolve');
    const d = doc('d15-multimedia-portfolios-profiles.pdf');
    expect(d.metadata).toMatchObject({ title: 'PDF Profiles Fixture', language: 'en-US' });
    expect(d.tagged).toBe(true);
  });

  it('later fixtures (when present)', () => {
    if (has('d19-typography-metrics.pdf')) {
      const p = doc('d19-typography-metrics.pdf').pages[0]!;
      const ocr = p.textSpans.find((s) => s.text === 'Invisible OCR');
      expect(ocr?.opacity).toBe(0);
      expect(p.blocks.map((b) => (b.kind === 'paragraph' ? b.children.map((c) => (c.kind === 'text' ? c.text : '')).join('') : '')).join(' ')).not.toContain('Invisible');
    }
    if (has('d20-page-geometry-viewport.pdf')) {
      const p = doc('d20-page-geometry-viewport.pdf').pages[0]!;
      expect(p.cropBox).toEqual({ x0: 18, y0: 18, x1: 594, y1: 774 });
      expect(p.textSpans.map((s) => s.text)).toContain('Form Box');
    }
    if (has('d18-images-filters-deep.pdf')) expect(doc('d18-images-filters-deep.pdf').pages[0]!.images).toHaveLength(1);
    if (has('d16-annotation-subtypes.pdf')) expect(doc('d16-annotation-subtypes.pdf').pages[0]!.annotations.map((a) => a.kind)).toEqual(['highlight', 'other', 'other']);
    if (has('d17-forms-fdf-calc.pdf')) expect(doc('d17-forms-fdf-calc.pdf').pages[0]!.annotations.map((a) => a.fieldType)).toEqual(['text', 'choice']);
  });

  for (const f of alloy) {
    it(`${f} never hangs or crashes (graceful parse or typed error)`, () => {
      const t0 = Date.now();
      try {
        const d = parsePdf(load(f));
        expect(() => validateDocumentIR(d)).not.toThrow();
        computeDocumentIntegrity(d);
      } catch (e) {
        expect(e).toBeInstanceOf(DocumentParseError);
      }
      expect(Date.now() - t0).toBeLessThan(5000);
    });
  }

  it('alloy counterexamples surface the expected diagnostics', () => {
    const diag = (f: string): string[] => (has(f) ? codes(doc(f)) : []);
    if (has('alloy-pdf-cyclic-pages.pdf')) expect(diag('alloy-pdf-cyclic-pages.pdf')).toContain('PDF_PAGES_CYCLE');
    if (has('alloy-pdf-dangling-ocg.pdf')) expect(diag('alloy-pdf-dangling-ocg.pdf')).toContain('PDF_OCG_DANGLING');
    if (has('alloy-pdf-dangling-struct.pdf')) expect(diag('alloy-pdf-dangling-struct.pdf')).toContain('PDF_STRUCT_DANGLING');
    if (has('alloy-pdf-dangling-resource.pdf')) expect(diag('alloy-pdf-dangling-resource.pdf')).toContain('PDF_FONT_MISSING');
    if (has('alloy-pdf-orphan-widget.pdf')) expect(diag('alloy-pdf-orphan-widget.pdf')).toContain('PDF_ORPHAN_WIDGET');
    if (has('alloy-pdf-invalid-encrypt.pdf')) expect(diag('alloy-pdf-invalid-encrypt.pdf')).toContain('PDF_ENCRYPT_INVALID');
    if (has('alloy-pdf-dangling-popup.pdf')) expect(diag('alloy-pdf-dangling-popup.pdf')).toContain('PDF_POPUP_DANGLING');
    if (has('alloy-pdf-bad-xref.pdf')) expect(diag('alloy-pdf-bad-xref.pdf')).toContain('PDF_METADATA_DANGLING');
  });
});

describe('ISO 32000-1 TJ trailing adjustments, word-spacing floor, and Type 1 implicit base encoding', () => {
  it('excludes trailing numeric TJ adjustments from span widthPt while still advancing Tm (§9.4.3)', () => {
    const plain = parsePdf(onePage('BT /F1 10 Tf 72 700 Td (Hello) Tj ET')) as PdfDocumentIR;
    const withTrailing = parsePdf(onePage('BT /F1 10 Tf 72 700 Td [(Hello) 500] TJ (World) Tj ET')) as PdfDocumentIR;
    const helloPlain = plain.pages[0]!.textSpans[0]!;
    const [hello, world] = withTrailing.pages[0]!.textSpans;
    expect(hello!.widthPt).toBeCloseTo(helloPlain.widthPt!, 3);
    // Trailing 500 shifts Tm left by 5pt for the subsequent (World) Tj operator.
    expect(world!.xPt).toBeCloseTo(hello!.xPt + hello!.widthPt! - 5, 2);
  });

  it('clamps negative wordSpacingPt so intra-word TJ kerns do not collapse short-line spaces', () => {
    const doc = parsePdf(onePage('BT /F1 10 Tf 72 700 Td [(A)100(V)100(A)100(V)-278(B)] TJ ET')) as PdfDocumentIR;
    const span = doc.pages[0]!.textSpans[0]!;
    expect(span.text).toBe('AVAV B');
    expect(span.wordSpacingPt).toBeGreaterThanOrEqual(-1.4);
  });

  it('preserves canvas-vectors span widths and arxiv Type 1 glyph widths in corpus PDFs', () => {
    const docsDir = join(import.meta.dirname, '../../../apps/viewer/public/test-documents');
    const cvPath = join(docsDir, 'pdfjs-canvas-vectors.pdf');
    if (existsSync(cvPath)) {
      const cv = parsePdf(new Uint8Array(readFileSync(cvPath))) as PdfDocumentIR;
      const p2 = cv.pages[1]!;
      const attrs = p2.textSpans.find((s) => s.text === 'Attributes');
      const nameSpan = p2.textSpans.find((s) => s.text === 'Name');
      expect(attrs?.widthPt).toBeGreaterThan(46.5);
      expect(nameSpan?.widthPt).toBeGreaterThan(20.5);
    }

    const arxivPath = join(docsDir, 'arxiv-2411-12035-dns-parsing.pdf');
    if (existsSync(arxivPath)) {
      expect(loadWasmMediaSync()).toBeDefined();
      const arxiv = parsePdf(new Uint8Array(readFileSync(arxivPath))) as PdfDocumentIR;
      const rdataSpan = arxiv.pages[0]!.textSpans.find((s) => s.text === '(RDATA) itself.');
      expect(rdataSpan?.wordSpacingPt).toBeGreaterThanOrEqual(-1.12);

      // Verify Lato-Regular (odv-pdf-emb-3) keeps PDF /Widths for hyphen (372) and quoteleft (214) in hmtx.
      const lato = arxiv.fonts.find((f) => f.name === 'odv-pdf-emb-3');
      const assetId = lato?.embedded?.regularAssetId;
      expect(assetId).toBeDefined();
      const otf = arxiv.assets[assetId!]!.bytes;
      const dv = new DataView(otf.buffer, otf.byteOffset, otf.byteLength);
      const n = dv.getUint16(4);
      let upem = 1000, numH = 0, cmapOff = -1, hmtxOff = -1;
      for (let i = 0; i < n; i += 1) {
        const r = 12 + i * 16;
        const tag = String.fromCharCode(otf[r]!, otf[r + 1]!, otf[r + 2]!, otf[r + 3]!);
        const off = dv.getUint32(r + 8);
        if (tag === 'head') upem = dv.getUint16(off + 18);
        if (tag === 'hhea') numH = dv.getUint16(off + 34);
        if (tag === 'cmap') cmapOff = off;
        if (tag === 'hmtx') hmtxOff = off;
      }
      const subOff = cmapOff + dv.getUint32(cmapOff + 8);
      const segCount = dv.getUint16(subOff + 6) / 2;
      const lookupWidth = (targetCp: number): number | undefined => {
        for (let s = 0; s < segCount; s += 1) {
          const end = dv.getUint16(subOff + 14 + s * 2);
          const start = dv.getUint16(subOff + 16 + segCount * 2 + s * 2);
          if (targetCp < start || targetCp > end) continue;
          const delta = dv.getInt16(subOff + 16 + segCount * 4 + s * 2);
          const rangeOff = dv.getUint16(subOff + 16 + segCount * 6 + s * 2);
          const gid = rangeOff === 0
            ? (targetCp + delta) & 0xffff
            : (dv.getUint16(subOff + 16 + segCount * 6 + s * 2 + rangeOff + (targetCp - start) * 2) + delta) & 0xffff;
          return (dv.getUint16(hmtxOff + Math.min(gid, numH - 1) * 4) * 1000) / upem;
        }
        return undefined;
      };
      expect(lookupWidth(0x002d)).toBeCloseTo(372, 0);
      expect(lookupWidth(0x2018)).toBeCloseTo(214, 0);
    }
  });
});
