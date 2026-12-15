import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHeuristicMeasureAdapter, paginateDocument } from '@office-document-viewer/paginator';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';
import { parseDocument, type FlowDocumentIR, type ImageNode, type InlineNode, type BlockNode } from '../src/index.js';

/**
 * Round 4 facts-based parity: `oxpt-complicated-layout.docx` paints a full-page gradient backdrop and a blue bar
 * (`wp:anchor` + `wp:wrapNone`, `relativeFrom="page"`) and a "CONFIDENTIAL" VML text-path watermark in the default header.
 *
 * ECMA-376 Part 1 §20.4.2.3 `wp:anchor`, §20.4.2.15 `wp:wrapNone`, §20.4.2.1 / §20.4.2.2 `wp:positionH` / `wp:positionV`
 * (`wml.drawing.anchor`, `wml.drawing.wrap`, `wml.drawing.positionHV`), §17.10.1 `w:headerReference` inheritance
 * (`wml.headerFooter.inherit`), §17.3.1.24 `w:pBdr`.
 */
const DOC = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents/oxpt-complicated-layout.docx');

function load(): FlowDocumentIR {
  const doc = parseDocument(new Uint8Array(readFileSync(DOC)));
  if (doc.kind !== 'flow') throw new Error('expected a flow document');
  return doc;
}

function anchoredImages(blocks: readonly BlockNode[] | undefined): ImageNode[] {
  const out: ImageNode[] = [];
  const walk = (nodes: readonly InlineNode[]): void => {
    for (const n of nodes) {
      if (n.kind === 'image' && n.anchor !== undefined) out.push(n);
      else if (n.kind === 'hyperlink') walk(n.children);
    }
  };
  for (const b of blocks ?? []) if (b.kind === 'paragraph') walk(b.children);
  return out;
}

const svgOf = (doc: FlowDocumentIR, node: ImageNode): string => new TextDecoder().decode(doc.assets[node.assetId]!.bytes);

describe('oxpt-complicated-layout: page-anchored decorative shapes (wp:anchor + wp:wrapNone)', () => {
  const doc = load();
  const cover = anchoredImages(doc.sections[0]!.blocks);

  it('turns the full-page gradient rectangle into an out-of-flow SVG centred on the page', () => {
    const backdrop = cover.find((n) => n.anchor!.widthPt > 500)!;
    expect(backdrop).toBeDefined();
    // The node takes no space in line measurement; the real box lives on `anchor`.
    expect(backdrop.widthPt).toBe(0);
    expect(backdrop.heightPt).toBe(0);
    expect(backdrop.layout).toMatchObject({ wrap: 'none', behindText: true });
    expect(backdrop.anchor).toMatchObject({
      widthPt: 581.4,
      heightPt: 752.4,
      horizontal: { relativeFrom: 'page', align: 'center' },
      vertical: { relativeFrom: 'page', align: 'center' },
      behindText: true,
    });
    const svg = svgOf(doc, backdrop);
    // accent1 lumMod20/lumOff80 -> lumMod60/lumOff40; no `a:lin` shades top-to-bottom.
    expect(svg).toContain('stop-color="#deebf7"');
    expect(svg).toContain('stop-color="#9dc3e6"');
    expect(svg).toMatch(/x1="290\.7" y1="0" x2="290\.7" y2="752\.4"/);
  });

  it('keeps the blue bar at pctPosHOffset 45.5% / pctPosVOffset 69% of the page, in front of the text', () => {
    const bar = cover.find((n) => n.anchor!.heightPt < 20)!;
    expect(bar).toBeDefined();
    expect(bar.anchor).toMatchObject({
      widthPt: 226.45,
      heightPt: 9.35,
      horizontal: { relativeFrom: 'page', offsetFraction: 0.455 },
      vertical: { relativeFrom: 'page', offsetFraction: 0.69 },
      behindText: false,
    });
    expect(svgOf(doc, bar)).toContain('fill="#5b9bd5"');
  });

  it('does not leave an empty hoisted paragraph behind for the text-free gradient shape', () => {
    const framed = doc.sections[0]!.blocks.filter((b) => b.kind === 'paragraph' && b.textboxFrame?.widthPt === 581.4);
    expect(framed).toHaveLength(0);
  });

  it('still hoists real text-box content (a floating shape that carries text is not turned into a backdrop)', () => {
    const texts = doc.sections.flatMap((s) => s.blocks).flatMap((b) => (b.kind === 'paragraph' ? b.children : []));
    expect(texts.some((c) => c.kind === 'text' && c.text === 'Here is a text box.')).toBe(true);
  });
});

describe('oxpt-complicated-layout: VML text-path watermark in the default header', () => {
  const doc = load();

  it('paints CONFIDENTIAL behind the text of every section that inherits the default header', () => {
    expect(doc.sections).toHaveLength(4);
    for (const section of doc.sections) {
      const marks = anchoredImages(section.header?.defaultBlocks);
      expect(marks).toHaveLength(1);
      const mark = marks[0]!;
      expect(mark.anchor).toMatchObject({
        widthPt: 527.85,
        heightPt: 131.95,
        horizontal: { relativeFrom: 'margin', align: 'center' },
        vertical: { relativeFrom: 'margin', align: 'center' },
        behindText: true,
      });
      expect(mark.rotationDeg).toBe(315);
      const svg = svgOf(doc, mark);
      expect(svg).toContain('>CONFIDENTIAL</text>');
      expect(svg).toContain('fill="#c0c0c0"');
      expect(svg).toContain('fill-opacity="0.5"');
    }
  });
});

describe('oxpt-complicated-layout: rendered page layers', () => {
  const doc = load();
  const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
  const assetUrls = new Map(Object.values(doc.assets).map((a) => [a.id, `data:${a.mimeType};base64,${Buffer.from(a.bytes).toString('base64')}`]));
  const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated, assetUrls });
  const pages = html.split('<div class="odv-page" ').slice(1);

  it('emits the backdrop and bar as absolutely positioned layers of page 1 (never inline in the text flow)', () => {
    const layers = [...pages[0]!.matchAll(/<img class="odv-anchored"[^>]*>/g)].map((m) => m[0]);
    // Page 1 has no `w:titlePg`, so it also carries the default-header watermark, painted beneath the body backdrop (z -2 < -1).
    expect(layers).toHaveLength(3);
    const backdrop = layers.find((l) => l.includes('width: 581.4pt'))!;
    const bar = layers.find((l) => l.includes('width: 226.45pt'))!;
    const mark = layers.find((l) => l.includes('width: 527.85pt'))!;
    expect(backdrop).toContain('position: absolute');
    expect(backdrop).toContain('z-index: -1');
    expect(bar).toContain('z-index: 1');
    expect(mark).toContain('z-index: -2');
    // The paragraph that hosts the anchors renders no inline image.
    expect(pages[0]!.match(/<p [^>]*><img[^>]*odv-anchored/g)).toBeNull();
  });

  it('emits the watermark below the body layer (z-index -2), rotated, on a page with the default header', () => {
    const page2 = pages[1]!;
    const mark = /<img class="odv-anchored"[^>]*>/.exec(page2)?.[0];
    expect(mark).toBeDefined();
    expect(mark).toContain('z-index: -2');
    expect(mark).toContain('rotate(315deg)');
    // Margin-relative axes read the physical page margins and size, not the (growable) container box.
    expect(mark).toContain('var(--odv-pgmar-left, 72pt)');
    expect(mark).toContain('var(--odv-pgh, 100%)');
    expect(page2).toContain('--odv-pgmar-top: 72pt');
    expect(page2).toContain('--odv-pgh: 792pt');
  });

  it('draws w:pBdr headings outside the text column (w:sz=24 -> 3pt) without moving the text', () => {
    // Heading 1/2 carry 3pt single borders with w:space=0: the border outset is the line width.
    expect(html).toContain('--odv-bdr-out-l: 3pt');
    expect(html).toContain('--odv-bdr-out-r: 3pt');
  });
});
