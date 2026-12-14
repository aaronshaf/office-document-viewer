import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  childElements,
  computeDocumentIntegrity,
  firstChild,
  getAttrLocal,
  parseDocument,
  parseXml,
  readArchive,
  textContent,
  validateDocumentIR,
  type FlowDocumentIR,
  type XmlElement,
  type XmlNode,
} from '@office-document-viewer/core';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';
import * as paginator from '../../../packages/paginator/dist/index.js';

import { collectCorpusFiles } from '../src/corpus/collectCorpusFiles.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';

const validationRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const corpusDir = join(validationRoot, 'corpus');
const UCL_THESIS = join(corpusDir, 'academic/ucl-thesis-template.docx');

const ALPHA_WORD = /[A-Za-z][A-Za-z]{3,}/g;

function tokenizeWords(text: string): string[] {
  return (text.match(ALPHA_WORD) ?? []).map((w) => w.toLowerCase());
}

function stripHtmlToText(html: string): string {
  const noStyle = html.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  // Preserve inline run concatenation (e.g. `Value<span>a</span>` -> `Valuea`), separating only on block/tab/break tags.
  return noStyle
    .replace(/<span[^>]*odv-inline-tab[^>]*>[\s\S]*?<\/span>/gi, ' ')
    .replace(/<\/?(?:p|div|h[1-6]|li|tr|td|th|br|hr|header|footer|section|article|aside|table|thead|tbody|blockquote|caption)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '');
}

function hasVanishOrSpecVanish(rPr: XmlElement | undefined): boolean {
  if (rPr === undefined) return false;
  return childElements(rPr, W, 'vanish').length > 0 || childElements(rPr, W, 'specVanish').length > 0;
}

/** Concatenate adjacent visible run texts per OOXML (no implicit space between `<w:r>` runs). */
function joinVisibleRunTexts(runTexts: readonly string[]): string {
  return runTexts.join('');
}

function pickMcBranch(ac: XmlElement): XmlElement | undefined {
  const choices = childElements(ac, MC, 'Choice');
  let fallback: XmlElement | undefined;
  for (const child of ac.children) {
    if (child.type === 'element' && child.ns === MC && child.localName === 'Fallback') fallback = child;
  }
  for (const choice of choices) {
    const requires = getAttrLocal(choice, 'Requires') ?? '';
    if (/\bwps\b/.test(requires) && firstChild(choice, WPS, 'txbx') !== undefined) return choice;
  }
  return fallback ?? choices[0];
}

/** Visible alphabetic words from one `w:p` (`<w:t>` joined per run, runs joined with layout-aware spacing). */
function visibleWordsInParagraph(p: XmlElement): string[] {
  let inFieldInstr = false;
  const runTexts: string[] = [];

  const walk = (nodes: readonly XmlNode[]): void => {
    for (const node of nodes) {
      if (node.type !== 'element') continue;
      const el = node;

      if (el.ns === W && (el.localName === 'del' || el.localName === 'moveFrom')) continue;
      if (el.ns === W && el.localName === 'instrText') continue;

      if (el.ns === W && el.localName === 'fldChar') {
        const type = getAttrLocal(el, 'fldCharType');
        if (type === 'begin') inFieldInstr = true;
        else if (type === 'separate' || type === 'end') inFieldInstr = false;
        continue;
      }

      if (el.ns === MC && el.localName === 'AlternateContent') {
        const branch = pickMcBranch(el);
        if (branch !== undefined) walk(branch.children);
        continue;
      }

      if (el.ns === MC && (el.localName === 'Choice' || el.localName === 'Fallback')) continue;

      if (el.ns === W && el.localName === 'r') {
        const rPr = firstChild(el, W, 'rPr');
        for (const fc of childElements(el, W, 'fldChar')) {
          const type = getAttrLocal(fc, 'fldCharType');
          if (type === 'begin') inFieldInstr = true;
          else if (type === 'separate' || type === 'end') inFieldInstr = false;
        }
        if (hasVanishOrSpecVanish(rPr)) continue;
        if (inFieldInstr) continue;
        let runText = '';
        for (const c of el.children) {
          if (c.type !== 'element' || c.ns !== W) continue;
          if (c.localName === 't') runText += textContent(c);
          else if (c.localName === 'tab' || c.localName === 'ptab' || c.localName === 'br' || c.localName === 'cr') {
            runText += ' ';
          }
        }
        if (runText !== '') runTexts.push(runText);
        continue;
      }

      if (el.ns === W && el.localName === 't' && !inFieldInstr) runTexts.push(textContent(el));
      else walk(el.children);
    }
  };

  walk(p.children);
  return tokenizeWords(joinVisibleRunTexts(runTexts));
}

function visibleParagraphWordsFromDocumentXml(bytes: Uint8Array): string[] {
  const archive = readArchive(bytes);
  const part = archive.parts.get('word/document.xml');
  if (part === undefined) return [];
  const root = parseXml(new TextDecoder().decode(part), 'word/document.xml');
  const body = firstChild(root, W, 'body');
  if (body === undefined) return [];
  const words: string[] = [];
  const collectParagraphs = (nodes: readonly XmlNode[]): void => {
    for (const child of nodes) {
      if (child.type !== 'element') continue;
      if (child.ns === W && child.localName === 'p') {
        words.push(...visibleWordsInParagraph(child));
      } else if (child.ns === MC && child.localName === 'AlternateContent') {
        const branch = pickMcBranch(child);
        if (branch !== undefined) collectParagraphs(branch.children);
      } else if (
        child.ns === W &&
        (child.localName === 'tbl' ||
          child.localName === 'tr' ||
          child.localName === 'tc' ||
          child.localName === 'sdt' ||
          child.localName === 'sdtContent')
      ) {
        collectParagraphs(child.children);
      }
    }
  };
  collectParagraphs(body.children);
  return words;
}

function conservationRatio(xmlWords: readonly string[], htmlText: string): number {
  const unique = [...new Set(xmlWords)];
  if (unique.length === 0) return 1;
  const htmlSet = new Set(tokenizeWords(htmlText));
  const conserved = unique.filter((w) => htmlSet.has(w)).length;
  return conserved / unique.length;
}

function headerFooterBlocks(set: {
  readonly defaultBlocks?: readonly { kind: string }[];
  readonly firstBlocks?: readonly { kind: string }[];
  readonly evenBlocks?: readonly { kind: string }[];
}): unknown[] {
  return [...(set.defaultBlocks ?? []), ...(set.firstBlocks ?? []), ...(set.evenBlocks ?? [])];
}

describe('corpus XML→HTML alphabetic word conservation', () => {
  const docxFiles = collectCorpusFiles(corpusDir, 'corpus').filter((f) => f.label.endsWith('.docx'));

  it(`conserves ≥98% of visible XML words for ${docxFiles.length} corpus .docx files`, () => {
    const started = performance.now();
    const failures: string[] = [];

    for (const { label, bytes } of docxFiles) {
      const doc = parseDocument(bytes);
      validateDocumentIR(doc);
      expect(doc.diagnostics.filter((d) => d.severity === 'error'), label).toEqual([]);

      const xmlWords = visibleParagraphWordsFromDocumentXml(bytes);
      const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
      const ratio = conservationRatio(xmlWords, stripHtmlToText(html));
      if (ratio < 0.98) failures.push(`${label}: ${(ratio * 100).toFixed(1)}% (${xmlWords.length} unique XML words)`);
    }

    expect(failures, failures.join('\n')).toEqual([]);
    expect(performance.now() - started).toBeLessThan(8000);
  });
});

function loadAcademicDocx(relativePath: string): FlowDocumentIR {
  const bytes = readFileSync(join(corpusDir, 'academic', relativePath));
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error(`expected flow document for ${relativePath}`);
  return doc;
}

function assertCleanParse(doc: FlowDocumentIR, label: string): void {
  validateDocumentIR(doc);
  expect(doc.diagnostics.filter((d) => d.severity === 'error'), label).toEqual([]);
  expect(doc.diagnostics.filter((d) => d.severity === 'warning'), label).toEqual([]);
  const integrity = computeDocumentIntegrity(doc);
  expect(integrity.grade, label).toBe('verified');
}

describe('multilingual Hebrew, Arabic RTL & Japanese/CJK corpus regression', () => {
  const hebrewFiles = ['oxpt-hebrew-01.docx', 'oxpt-hebrew-02.docx', 'oxpt-rtl-table.docx'] as const;
  const arabicFiles = [
    'lo-rtl-footnote.docx',
    'lo-rtl-bidi.docx',
    'poi-rtl.docx',
    'docx4j-arabic-align.docx',
    'docx4j-arabic-numbering.docx',
  ] as const;
  const cjkFiles = [
    'utokyo-master-thesis-ja.docx',
    'jp-master-thesis-abstract.docx',
    'ntu-dissertation-bilingual.docx',
    'docling-east-asian-lists.docx',
  ] as const;
  const exoticFiles = [
    'lo-exotic-dropcap-numbered.docx',
    'lo-exotic-multicol-rule.docx',
    'lo-exotic-floating-table-math.docx',
    'tika-smartart-diagram.docx',
    'tika-table-in-run.docx',
    'oxpt-complicated-layout.docx',
  ] as const;

  it.each(hebrewFiles)('Hebrew RTL: %s', (file) => {
    const doc = loadAcademicDocx(file);
    assertCleanParse(doc, file);
    expect(doc.detectedScripts, file).toContain('Hebrew');
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html, file).toMatch(/[\u0590-\u05FF]/);
    expect(html, file).toContain('dir="rtl"');
  });

  it.each(arabicFiles)('Arabic RTL: %s', (file) => {
    const doc = loadAcademicDocx(file);
    assertCleanParse(doc, file);
    expect(doc.detectedScripts, file).toContain('Arabic');
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html, file).toMatch(/[\u0600-\u06FF]/);
    expect(html, file).toContain('dir="rtl"');
  });

  it.each(cjkFiles)('Japanese / CJK: %s', (file) => {
    const doc = loadAcademicDocx(file);
    assertCleanParse(doc, file);
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html, file).toMatch(/[\u3040-\u30FF\u4E00-\u9FFF]/);
    // `ntu-dissertation-bilingual.docx` keeps Chinese in diagram/chart labels rather than body runs,
    // so `detectedScripts` may be Latin-only even though page-sheet HTML preserves CJK text.
    if (file !== 'ntu-dissertation-bilingual.docx') {
      expect(doc.detectedScripts, file).toContain('CJK');
    }
  });

  it.each(exoticFiles)('exotic layout parses cleanly: %s', (file) => {
    const doc = loadAcademicDocx(file);
    assertCleanParse(doc, file);
  });
});

describe('ucl-thesis-template.docx academic regression', () => {
  it('preserves TOC page numbers in page-sheet layout and Roman footer fields', () => {
    const bytes = readFileSync(UCL_THESIS);
    const doc = parseDocument(bytes);
    if (doc.kind !== 'flow') throw new Error('expected flow document');

    const { html, css } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(css).toContain('.odv-mode-reflow .odv-web-hidden');
    for (const pageNum of ['10', '11', '12', '13', '14', '15', '16', '17', '19']) {
      const re = new RegExp(`class="odv-web-hidden"[^>]*>\\s*${pageNum}\\s*<`);
      expect(html, `TOC page ${pageNum}`).toMatch(re);
    }

    const pageFields: Array<{ numberFormat?: string }> = [];
    const walkInlines = (nodes: readonly { kind: string; fieldType?: string; numberFormat?: string; children?: unknown[] }[]): void => {
      for (const n of nodes) {
        if (n.kind === 'field' && n.fieldType === 'page') pageFields.push({ numberFormat: n.numberFormat });
        if (n.kind === 'hyperlink' && Array.isArray(n.children)) walkInlines(n.children as typeof nodes);
      }
    };
    const walkBlocks = (blocks: readonly { kind: string; children?: unknown[]; rows?: { cells: { blocks: unknown[] }[] }[] }[]): void => {
      for (const b of blocks) {
        if (b.kind === 'paragraph' && Array.isArray(b.children)) walkInlines(b.children as Parameters<typeof walkInlines>[0]);
        if (b.kind === 'table' && b.rows) {
          for (const row of b.rows) for (const cell of row.cells) walkBlocks(cell.blocks as typeof blocks);
        }
      }
    };
    for (const section of doc.sections) {
      if (section.footer !== undefined) walkBlocks(headerFooterBlocks(section.footer) as Parameters<typeof walkBlocks>[0]);
    }
    expect(pageFields.some((f) => f.numberFormat === 'lowerRoman')).toBe(true);

    const paginated = paginator.paginateDocument(doc, paginator.createHeuristicMeasureAdapter());
    const paginatedHtml = renderDocumentToHtml(doc, { mode: 'paginated', paginated }).html;
    for (const numeral of ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii']) {
      expect(paginatedHtml, `Roman footer ${numeral}`).toMatch(new RegExp(`>${numeral}<|>${numeral} `));
    }
  });
});