import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseOdp } from '../src/formats/odf/odp.js';
import type { SlideElement } from '../src/ir/types.js';

// Regression coverage for zenodo-2559998 (FAIR Ethics, Google Slides export): its master-page
// `ooxml-rect` band uses `svg:viewBox="0 0 0 0"` and path equations built on `logwidth`/`logheight`.
// Before the fix `logwidth` was log10(21600) ≈ 4.33, so the 720×134pt band collapsed to a sliver.

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
].join(' ');

function makeOdp(body: string): Uint8Array {
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content ${NS} office:version="1.3">
  <office:body><office:presentation>
    <draw:page draw:name="p1">${body}</draw:page>
  </office:presentation></office:body>
</office:document-content>`;
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(content),
  });
}

/** A Google-style `ooxml-rect` whose path is expressed in `?f3 = logwidth`, `?f2 = logheight` units. */
function googleRect(viewBox: string): string {
  return `<draw:custom-shape draw:name="band" svg:x="0cm" svg:y="0cm" svg:width="25.399cm" svg:height="4.754cm">
    <draw:enhanced-geometry svg:viewBox="${viewBox}" draw:type="ooxml-rect"
      draw:enhanced-path="M 0 0 L ?f3 0 ?f3 ?f2 0 ?f2 Z N"
      draw:text-areas="0 0 ?f3 ?f2">
      <draw:equation draw:name="f2" draw:formula="logheight"/>
      <draw:equation draw:name="f3" draw:formula="logwidth"/>
    </draw:enhanced-geometry>
  </draw:custom-shape>`;
}

function shapePath(elements: readonly SlideElement[]): { path: string; viewBox: string } | undefined {
  for (const el of elements) {
    if (el.content.type === 'shape') return { path: el.content.svgPath, viewBox: el.content.svgViewBox };
  }
  return undefined;
}

describe('ODP enhanced geometry logwidth/logheight (zenodo-2559998 parity)', () => {
  it('resolves a degenerate svg:viewBox to the 21600 default space so the full-bleed band fills its frame', () => {
    const ir = parseOdp(makeOdp(googleRect('0 0 0 0')));
    const shape = shapePath(ir.slides[0]?.elements ?? []);
    expect(shape).toBeDefined();
    expect(shape?.viewBox).toBe('0 0 21600 21600');
    // ODF 1.3 §19.171: `?f3 = logwidth` is the path coordinate-space width (21600), never log10(21600).
    expect(shape?.path).toBe('M 0 0 L 21600 0 21600 21600 0 21600 Z');
    expect(shape?.path).not.toContain('4.3345');
  });

  it('uses the explicit svg:viewBox width/height as logwidth/logheight instead of their logarithm', () => {
    const ir = parseOdp(makeOdp(googleRect('0 0 1000 500')));
    const shape = shapePath(ir.slides[0]?.elements ?? []);
    expect(shape?.viewBox).toBe('0 0 1000 500');
    expect(shape?.path).toBe('M 0 0 L 1000 0 1000 500 0 500 Z');
  });

  it('keeps the band element at its frame size on the slide (720×134pt geometry is not collapsed)', () => {
    const ir = parseOdp(makeOdp(googleRect('0 0 0 0')));
    const el = ir.slides[0]?.elements.find((e) => e.content.type === 'shape');
    expect(el?.widthPt).toBeCloseTo(719.97, 1);
    expect(el?.heightPt).toBeCloseTo(134.76, 1);
  });
});
