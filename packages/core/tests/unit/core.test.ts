import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  childElements,
  DEFAULT_ZIP_LIMITS,
  DocumentParseError,
  NS,
  deobfuscateOdttf,
  eighthsOfPointToPt,
  emuToPt,
  halfPointsToPt,
  normalizeEntryName,
  parseDocument,
  parseToggleAttr,
  parseXml,
  readArchive,
  sanitizeCssColor,
  sanitizeHref,
  twipsToPt,
  validateDocumentIR,
  type BlockNode,
  type InlineNode,
  type OfficeDocumentIR,
} from '../../src/index.js';

const CORPUS_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus');

function collectAllBlocks(doc: OfficeDocumentIR): BlockNode[] {
  if (doc.kind !== 'flow') return [];
  const out: BlockNode[] = [];
  const walk = (blocks: readonly BlockNode[]): void => {
    for (const b of blocks) {
      out.push(b);
      if (b.kind === 'table') {
        for (const row of b.rows) {
          for (const cell of row.cells) {
            walk(cell.blocks);
          }
        }
      }
    }
  };
  for (const s of doc.sections) walk(s.blocks);
  return out;
}

function collectAllInlines(blocks: readonly BlockNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  const walk = (nodes: readonly InlineNode[]): void => {
    for (const n of nodes) {
      out.push(n);
      if (n.kind === 'hyperlink') walk(n.children);
    }
  };
  for (const b of blocks) {
    if (b.kind === 'paragraph') walk(b.children);
  }
  return out;
}

describe('OOXML unit conversions', () => {
  it('converts twips, half-points, eighths of a point, and EMUs to points', () => {
    expect(twipsToPt(0)).toBe(0);
    expect(twipsToPt(20)).toBe(1);
    expect(twipsToPt(240)).toBe(12);
    expect(twipsToPt(-100)).toBe(-5);

    expect(halfPointsToPt(0)).toBe(0);
    expect(halfPointsToPt(2)).toBe(1);
    expect(halfPointsToPt(24)).toBe(12);
    expect(halfPointsToPt(21)).toBe(10.5);

    expect(eighthsOfPointToPt(0)).toBe(0);
    expect(eighthsOfPointToPt(8)).toBe(1);
    expect(eighthsOfPointToPt(4)).toBe(0.5);
    expect(eighthsOfPointToPt(12)).toBe(1.5);

    expect(emuToPt(0)).toBe(0);
    expect(emuToPt(12700)).toBe(1);
    expect(emuToPt(914400)).toBe(72);
  });

  it('parses OOXML toggle attributes', () => {
    expect(parseToggleAttr(undefined)).toBe('inherit');

    const root = parseXml(
      `<w:rPr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:b/>
        <w:i w:val="1"/>
        <w:strike w:val="true"/>
        <w:dstrike w:val="on"/>
        <w:caps w:val="0"/>
        <w:smallCaps w:val="false"/>
        <w:vanish w:val=" OFF "/>
      </w:rPr>`,
    );
    const byName = new Map(childElements(root, NS.w).map((el) => [el.localName, el]));

    expect(parseToggleAttr(byName.get('b'))).toBe('on');
    expect(parseToggleAttr(byName.get('i'))).toBe('on');
    expect(parseToggleAttr(byName.get('strike'))).toBe('on');
    expect(parseToggleAttr(byName.get('dstrike'))).toBe('on');
    expect(parseToggleAttr(byName.get('caps'))).toBe('off');
    expect(parseToggleAttr(byName.get('smallCaps'))).toBe('off');
    expect(parseToggleAttr(byName.get('vanish'))).toBe('off');
  });
});

describe('security sanitization', () => {
  it('allows safe href schemes and internal anchors while rejecting dangerous URLs', () => {
    expect(sanitizeHref('https://example.com/path?a=1')).toBe('https://example.com/path?a=1');
    expect(sanitizeHref('http://example.com')).toBe('http://example.com');
    expect(sanitizeHref('mailto:user@example.com')).toBe('mailto:user@example.com');
    expect(sanitizeHref('tel:+15551234567')).toBe('tel:+15551234567');
    expect(sanitizeHref('#bookmark_1')).toBe('#bookmark_1');

    expect(sanitizeHref('javascript:alert(1)')).toBeNull();
    expect(sanitizeHref('java\tscript:alert(1)')).toBeNull();
    expect(sanitizeHref('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeHref('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeHref('/relative/path')).toBeNull();
    expect(sanitizeHref('//evil.example/x')).toBeNull();
    expect(sanitizeHref('#')).toBeNull();
    expect(sanitizeHref('https://')).toBeNull();
    expect(sanitizeHref('')).toBeNull();
    expect(sanitizeHref(null)).toBeNull();
    expect(sanitizeHref(undefined)).toBeNull();
  });

  it('normalizes valid CSS colors and rejects auto or invalid values', () => {
    expect(sanitizeCssColor('#ABC')).toBe('#aabbcc');
    expect(sanitizeCssColor('#12abEF')).toBe('#12abef');
    expect(sanitizeCssColor('FF0080')).toBe('#ff0080');
    expect(sanitizeCssColor('rgb(255, 16, 0)')).toBe('#ff1000');

    expect(sanitizeCssColor('auto')).toBeUndefined();
    expect(sanitizeCssColor('AUTO')).toBeUndefined();
    expect(sanitizeCssColor('')).toBeUndefined();
    expect(sanitizeCssColor(null)).toBeUndefined();
    expect(sanitizeCssColor(undefined)).toBeUndefined();
    expect(sanitizeCssColor('#12345')).toBeUndefined();
    expect(sanitizeCssColor('GGGGGG')).toBeUndefined();
    expect(sanitizeCssColor('rgb(256, 0, 0)')).toBeUndefined();
    expect(sanitizeCssColor('red')).toBeUndefined();
  });
});

describe('deobfuscateOdttf', () => {
  it('XORs only the first 32 bytes and round-trips cleanly without mutating input', () => {
    const guid = '{12345678-9ABC-DEF0-1234-56789ABCDEF0}';
    const original = new Uint8Array(64);
    for (let i = 0; i < original.length; i++) original[i] = (i * 7 + 3) & 0xff;
    const snapshot = original.slice();

    const obfuscated = deobfuscateOdttf(original, guid);
    expect(original).toEqual(snapshot);
    expect(obfuscated.slice(0, 32)).not.toEqual(original.slice(0, 32));
    expect(obfuscated.slice(32)).toEqual(original.slice(32));

    const roundTripped = deobfuscateOdttf(obfuscated, guid);
    expect(roundTripped).toEqual(original);
  });

  it('throws RangeError on invalid GUID', () => {
    expect(() => deobfuscateOdttf(new Uint8Array(16), 'not-a-guid')).toThrow(RangeError);
  });
});

describe('safe ZIP limits', () => {
  it('rejects non-ZIP input with INVALID_ZIP', () => {
    expect(() => readArchive(new Uint8Array([1, 2, 3, 4]))).toThrowError(DocumentParseError);
    try {
      readArchive(new Uint8Array(64));
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentParseError);
      expect((err as DocumentParseError).code).toBe('INVALID_ZIP');
    }
  });

  it('rejects path traversal and unsafe entry names with UNSAFE_PATH', () => {
    for (const bad of ['../evil.xml', 'word/../../secret.txt', '/etc/passwd', 'C:\\Windows\\win.ini', 'a\0b']) {
      expect(() => normalizeEntryName(bad)).toThrowError(DocumentParseError);
      try {
        normalizeEntryName(bad);
      } catch (err) {
        expect((err as DocumentParseError).code).toBe('UNSAFE_PATH');
      }
    }

    const badZip = zipSync({ '../evil.xml': strToU8('<evil/>') });
    try {
      readArchive(badZip);
      expect.unreachable('should have thrown UNSAFE_PATH');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentParseError);
      expect((err as DocumentParseError).code).toBe('UNSAFE_PATH');
    }
  });

  it('rejects excessive entry counts with ZIP_LIMIT_EXCEEDED', () => {
    const entries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 6; i++) entries[`file${i}.txt`] = strToU8('ok');
    const zip = zipSync(entries);

    try {
      readArchive(zip, { maxEntries: 4 });
      expect.unreachable('should have thrown ZIP_LIMIT_EXCEEDED');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentParseError);
      expect((err as DocumentParseError).code).toBe('ZIP_LIMIT_EXCEEDED');
    }
  });

  it('rejects zip-bomb expansion ratios with ZIP_LIMIT_EXCEEDED', () => {
    // > 1 MiB of zeros compresses > 100x
    const zeros = new Uint8Array(1.5 * 1024 * 1024);
    const bomb = zipSync({ 'bomb.bin': zeros }, { level: 9 });
    expect(zeros.length / bomb.length).toBeGreaterThan(DEFAULT_ZIP_LIMITS.maxExpansionRatio);

    try {
      readArchive(bomb);
      expect.unreachable('should have thrown ZIP_LIMIT_EXCEEDED');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentParseError);
      expect((err as DocumentParseError).code).toBe('ZIP_LIMIT_EXCEEDED');
    }
  });
});

describe('real corpus smoke tests', () => {
  it('parses and validates test1.docx with headings, formatting, hyperlinks, images, metadata, fonts, and scripts', () => {
    const bytes = new Uint8Array(readFileSync(resolve(CORPUS_DIR, 'test1.docx')));
    const doc = parseDocument(bytes);
    validateDocumentIR(doc);

    expect(doc.kind).toBe('flow');
    if (doc.kind !== 'flow') return;

    const blocks = collectAllBlocks(doc);
    const inlines = collectAllInlines(blocks);

    const headings = blocks.filter((b) => b.kind === 'paragraph' && b.headingLevel !== undefined);
    expect(headings.length).toBeGreaterThan(0);

    const runs = inlines.filter((n) => n.kind === 'text');
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.some((r) => r.style.bold === true)).toBe(true);
    expect(runs.some((r) => r.style.italic === true)).toBe(true);
    expect(runs.some((r) => r.style.color !== undefined)).toBe(true);

    const links = inlines.filter((n) => n.kind === 'hyperlink');
    expect(links.length).toBeGreaterThan(0);

    const images = inlines.filter((n) => n.kind === 'image');
    expect(images.length).toBeGreaterThan(0);
    expect(Object.keys(doc.assets).length).toBeGreaterThan(0);

    expect(doc.metadata).toBeDefined();
    expect(doc.fonts.length).toBeGreaterThan(0);
    expect(doc.detectedScripts.length).toBeGreaterThan(0);
  });

  it('parses and validates english-en.docx', () => {
    const bytes = new Uint8Array(readFileSync(resolve(CORPUS_DIR, 'english-en.docx')));
    const doc = parseDocument(bytes);
    validateDocumentIR(doc);

    expect(doc.kind).toBe('flow');
    if (doc.kind !== 'flow') return;

    expect(doc.sections.length).toBeGreaterThan(0);
    expect(doc.fonts.length).toBeGreaterThan(0);
    expect(doc.detectedScripts).toContain('Latin');
  });
});
