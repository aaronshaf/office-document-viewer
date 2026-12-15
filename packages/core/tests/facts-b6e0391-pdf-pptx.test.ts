/**
 * office-format-facts b6e0391 (PR #49): PDF `TJ` regimes / fixed-pitch inference and PPTX anchor, bullet-marker and table facts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BlockNode, PdfDocumentIR, PresentationIR, TableBlock } from '../src/index.js';
import { classifyTjAdjustment, parseDocument, parsePdf } from '../src/index.js';

const DOCS = resolve(__dirname, '../../../apps/viewer/public/test-documents');
const arxivPath = resolve(DOCS, 'arxiv-2411-12035-dns-parsing.pdf');
const deckPath = resolve(DOCS, 'sample-deck.pptx');

const blockText = (b: BlockNode): string =>
  b.kind === 'paragraph' ? b.children.map((c) => (c.kind === 'text' ? c.text : '')).join('') : '';

describe('pdf.layout.tjAdjustmentRegimes — classifyTjAdjustment', () => {
  it('classifies the four regimes relative to the font space width', () => {
    const sp = 278;
    expect(classifyTjAdjustment(0, sp)).toBe('kerning');
    expect(classifyTjAdjustment(50, sp)).toBe('kerning'); // positive = tighten
    expect(classifyTjAdjustment(-99, sp)).toBe('kerning');
    expect(classifyTjAdjustment(-100, sp)).toBe('tracking');
    expect(classifyTjAdjustment(-138, sp)).toBe('tracking');
    expect(classifyTjAdjustment(-139, sp)).toBe('wordSpace');
    expect(classifyTjAdjustment(-350, sp)).toBe('wordSpace');
    expect(classifyTjAdjustment(-416, sp)).toBe('wordSpace');
    expect(classifyTjAdjustment(-417, sp)).toBe('tabularJump');
    expect(classifyTjAdjustment(-1063, 531)).toBe('tabularJump');
  });
});

describe.skipIf(!existsSync(arxivPath))('arxiv-2411-12035-dns-parsing.pdf', () => {
  const doc = parsePdf(new Uint8Array(readFileSync(arxivPath))) as PdfDocumentIR;

  it('infers fixed pitch for pdfTeX Symbolic-only fonts from /Widths uniformity', () => {
    const tt = doc.fonts.find((f) => f.name === 'SFTT0800' || f.altNames?.includes('SFTT0800'));
    expect(tt?.pitch).toBe('fixed');
    expect(tt?.genericFamily).toBe('monospace');
    const lato = doc.fonts.find((f) => f.name === 'Lato' || f.altNames?.includes('Lato'));
    expect(lato?.pitch).toBeUndefined();
    expect(lato?.genericFamily).toBe('sans-serif');
    expect(doc.fonts.find((f) => f.name === 'Times New Roman')?.genericFamily).toBe('serif');
  });

  it('keeps tracked headings together instead of splitting into spaced letters', () => {
    const page1 = doc.pages[0]?.blocks.map(blockText) ?? [];
    expect(page1).toContain('ORIGINAL ARTICLE');
    const all = doc.pages.flatMap((p) => p.blocks.map(blockText));
    expect(all.some((t) => /\bF I G U R E\b|\bO R I G\b/.test(t))).toBe(false);
    expect(all.filter((t) => t.startsWith('FIGURE 3')).length).toBeGreaterThan(0);
    // Single-letter words next to equal word-space adjustments are not tracking.
    expect(all.some((t) => t.includes('plays a critical role'))).toBe(true);
  });

  it('splits tabular TJ jumps into separately positioned spans', () => {
    // `[(www.example.com.)-1063(3600)-1062(IN)-1062(A)-1062(192)...]` in SFTT0800 (space width 531).
    const ttNames = new Set(
      doc.fonts
        .filter((f) => f.name === 'SFTT0800' || f.altNames?.includes('SFTT0800'))
        .map((f) => f.name),
    );
    const spans = doc.pages.flatMap((p) => p.textSpans).filter((s) => ttNames.has(s.fontFamily));
    expect(spans.some((s) => s.text === 'www.example.com.')).toBe(true);
    const row = spans.filter((s) => s.text === '3600' || s.text === 'IN');
    expect(row.length).toBeGreaterThanOrEqual(2);
    const t = row.find((s) => s.text === '3600');
    const n = row.find((s) => s.text === 'IN' && t !== undefined && Math.abs(s.yPt - t.yPt) < 0.5);
    expect(t).toBeDefined();
    expect(n).toBeDefined();
    if (t !== undefined && n !== undefined) expect(n.xPt).toBeGreaterThan(t.xPt);
  });

  it('advances span origin on leading negative TJ adjustments before the first glyph (Figure 4 C struct)', () => {
    // pdfTeX color changes start a black token with a leading negative TJ shift (`[-525 (newline)] TJ`).
    // That shift must advance `xPt` rather than stretching `widthPt` from the pre-shift x coordinate.
    const p8 = doc.pages[7];
    expect(p8).toBeDefined();
    const typeSpan = p8!.textSpans.find(
      (s) => s.text === 'uint64_t' && Math.abs(s.yPt - 269.88) < 1,
    );
    const fieldSpan = p8!.textSpans.find(
      (s) => s.text === 'newline' && Math.abs(s.yPt - 269.88) < 1,
    );
    expect(typeSpan).toBeDefined();
    expect(fieldSpan).toBeDefined();
    // Space gap between end of `uint64_t` and start of `newline` must be ~1 monospace cell (~3.7pt).
    expect(fieldSpan!.xPt - (typeSpan!.xPt + (typeSpan!.widthPt ?? 0))).toBeGreaterThan(2.5);
  });
});

describe.skipIf(!existsSync(deckPath))('sample-deck.pptx', () => {
  const deck = parseDocument(new Uint8Array(readFileSync(deckPath))) as PresentationIR;
  const textEls = (i: number) => (deck.slides[i]?.elements ?? []).flatMap((e) => (e.content.type === 'text' ? [{ e, c: e.content }] : []));

  it('pml.bodyPr.verticalTextAnchorAndInsets: text elements carry anchor and default insets', () => {
    const s1 = textEls(0);
    expect(s1.map((x) => x.c.verticalAlign)).toEqual(expect.arrayContaining(['bottom', 'top', 'middle']));
    for (const { c } of s1) expect(c.insetsPt).toEqual({ left: 7.2, right: 7.2, top: 3.6, bottom: 3.6 });
    expect(textEls(1).some((x) => x.c.verticalAlign === 'middle')).toBe(true);
    expect(textEls(1).some((x) => x.c.verticalAlign === 'top')).toBe(true);
  });

  it('pml.text.bullets: bullet colour/font reach list.markerStyle and indents are preserved', () => {
    const bullets = textEls(1).flatMap((x) => x.c.blocks).filter((b) => b.kind === 'paragraph' && b.list?.markerText === '•');
    expect(bullets.length).toBe(3);
    for (const b of bullets) {
      if (b.kind !== 'paragraph') continue;
      expect(b.list?.markerStyle?.color?.toLowerCase()).toBe('#0c7c59');
      expect(b.list?.markerStyle?.fontFamily).toBe('Arial');
      expect(b.style.indentLeftPt).toBeCloseTo(22.5, 1);
      expect(b.style.firstLineIndentPt).toBeCloseTo(-22.5, 1);
    }
    const texts = bullets.map(blockText);
    expect(texts.some((t) => t.startsWith('Core:'))).toBe(true);
    expect(texts.some((t) => t.startsWith('Renderer:'))).toBe(true);
    expect(texts.some((t) => t.startsWith('Viewer:'))).toBe(true);
  });

  it('pml.table.rowHeightAndCellMargins: row heights, cell anchor and default margins', () => {
    const table = (deck.slides[2]?.elements ?? []).flatMap((e) => (e.content.type === 'table' ? [e.content.table] : []))[0] as TableBlock;
    expect(table.rows.length).toBe(5);
    for (const row of table.rows) {
      expect(row.heightPt).toBeCloseTo(44, 0);
      expect(row.heightRule).toBe('atLeast');
      for (const cell of row.cells) expect(cell.paddingPt).toEqual({ left: 7.2, right: 7.2, top: 3.6, bottom: 3.6 });
    }
    const middles = table.rows.flatMap((r) => r.cells).filter((c) => c.verticalAlign === 'middle');
    expect(middles.length).toBeGreaterThanOrEqual(13);
  });
});
