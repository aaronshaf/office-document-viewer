import { describe, expect, it } from 'vitest';
import type { PresentationIR, SlideElement } from '@office-document-viewer/core';
import { renderDocumentToHtml } from '../src/index.js';

/** A frame far too small for its text (Keynote `Helvetica-Light` 80pt title in a 320pt-tall box). */
function textFrame(overrides: Partial<SlideElement> = {}): SlideElement {
  return {
    id: 'kn-1-text',
    xPt: 100,
    yPt: 224,
    widthPt: 200,
    heightPt: 40,
    zIndex: 0,
    content: {
      type: 'text',
      blocks: [
        {
          kind: 'paragraph',
          style: { alignment: 'center' },
          pagination: {},
          children: [{ kind: 'text', text: 'The goal of packaging and installing is basically to make that work anywhere', style: { fontSizePt: 80 } }],
        },
      ],
    },
    ...overrides,
  } as SlideElement;
}

function deck(format: PresentationIR['format'], el: SlideElement): PresentationIR {
  return {
    kind: 'presentation',
    format,
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    slideWidthPt: 1024,
    slideHeightPt: 768,
    slides: [{ index: 0, elements: [el] }],
  } as PresentationIR;
}

/** Inline style of the (single) text element wrapper. */
function textFrameStyle(html: string): string {
  const m = /<div class="odv-slide-element[^"]*"[^>]*style="([^"]*)"/.exec(html);
  expect(m, 'text frame wrapper present').not.toBeNull();
  return m?.[1] ?? '';
}

describe('Keynote text frames tolerate a bounded vertical overflow instead of cutting the last line', () => {
  it('extends the bottom clip edge by 0.7 em of the largest run and keeps the other edges clipped', () => {
    const el = textFrame({ id: 'kn-12673-text', heightPt: 319 });
    const { html } = renderDocumentToHtml(deck('key', el));
    const style = textFrameStyle(html);
    expect(style).toContain('overflow: visible');
    expect(style).toContain('clip-path: inset(0 0 -56pt 0)'); // 80pt * 0.7
    expect(style).toContain('height: 319pt');
  });

  it('keeps clipping for frames without authored geometry, zero-height auto-grow frames, and shadowed frames', () => {
    for (const el of [
      textFrame({ id: 'key-0-0-title-placeholder-text', heightPt: 100 }), // legacy synthesized placeholder
      textFrame({ id: 'kn-1-text', heightPt: 0 }), // auto-grow box
      textFrame({ id: 'kn-2-text', heightPt: 100, shadowCss: 'drop-shadow(1px 1px 2px #000)' }),
    ]) {
      const style = textFrameStyle(renderDocumentToHtml(deck('key', el)).html);
      expect(style, el.id).not.toContain('clip-path');
      expect(style, el.id).not.toContain('overflow: visible');
    }
  });

  it('does not change pptx/odp text frames', () => {
    for (const format of ['pptx', 'odp'] as const) {
      const style = textFrameStyle(renderDocumentToHtml(deck(format, textFrame({ id: 'kn-3-text' }))).html);
      expect(style).not.toContain('clip-path');
      expect(style).not.toContain('overflow: visible');
    }
  });

  it('does not change non-text elements', () => {
    const shape = textFrame({
      id: 'kn-4-shape',
      content: { type: 'shape', geometry: 'rect', fill: '#ff0000' } as SlideElement['content'],
    });
    expect(renderDocumentToHtml(deck('key', shape)).html).not.toContain('clip-path');
  });
});

describe('Keynote PostScript Helvetica faces use the Helvetica metric twin', () => {
  it('maps Helvetica-Light / HelveticaNeue-Medium onto Arimo-backed stacks, exact face first', async () => {
    const { resolveFontStack } = await import('../src/fonts.js');
    const light = resolveFontStack('Helvetica-Light');
    expect(light.startsWith("'Helvetica-Light', 'Helvetica'")).toBe(true);
    expect(light).toContain("'Arimo'");
    expect(resolveFontStack('HelveticaNeue-Medium')).toContain("'Helvetica Neue'");
    expect(resolveFontStack('HelveticaNeue-Medium')).toContain("'Arimo'");
    // Plain names are unchanged.
    expect(resolveFontStack('Helvetica')).toBe("'Helvetica', 'Arial', 'Liberation Sans', 'Arimo', sans-serif");
  });
});
