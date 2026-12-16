import { describe, expect, it } from 'vitest';
import type { FlowDocumentIR, FontDescriptor, PageSetup } from '@office-document-viewer/core';
import { buildFontPlan, resolveFontStack, resolveFontStackFromDescriptor } from '../src/index.js';

const pageSetup = (): PageSetup => ({
  widthPt: 612,
  heightPt: 792,
  orientation: 'portrait',
  marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
  headerDistancePt: 36,
  footerDistancePt: 36,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
});

function flowDoc(fonts: FontDescriptor[]): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts,
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    footnotes: {},
    sections: [
      {
        id: 'main',
        pageSetup: pageSetup(),
        blocks: [],
      },
    ],
  };
}

describe('open metric font stacks', () => {
  it('maps Garamond to EB Garamond before Liberation Serif / Georgia', () => {
    expect(resolveFontStack('Garamond')).toBe(
      "'Garamond', 'EB Garamond', 'Liberation Serif', Georgia, serif",
    );
    expect(resolveFontStack('EB Garamond')).toBe(
      "'EB Garamond', 'Garamond', 'Liberation Serif', Georgia, serif",
    );
  });

  it('places Inter then Noto Sans after Aptos and Segoe UI (LO substitutes Noto Sans for Aptos)', () => {
    expect(resolveFontStack('Aptos')).toBe(
      "'Aptos', 'Segoe UI', 'Inter', 'Noto Sans', 'Liberation Sans', system-ui, sans-serif",
    );
    expect(resolveFontStack('Segoe UI')).toBe(
      "'Segoe UI', 'Aptos', 'Inter', 'Noto Sans', 'Liberation Sans', system-ui, sans-serif",
    );
    expect(resolveFontStack('Aptos Display')).toBe(
      "'Aptos Display', 'Aptos', 'Inter', 'Noto Sans', 'Liberation Sans', system-ui, sans-serif",
    );
  });

  it('maps Cambria Math / Palatino onto STIX Two and Pagella/Crimson open stacks', () => {
    expect(resolveFontStack('Cambria Math')).toBe(
      "'Cambria Math', 'STIX Two Math', 'STIX Two Text', 'Cambria', 'Caladea', serif",
    );
    expect(resolveFontStack('STIX Two Math')).toBe(
      "'STIX Two Math', 'Cambria Math', 'STIX Two Text', serif",
    );
    expect(resolveFontStack('Palatino')).toBe(
      "'Palatino', 'Palatino Linotype', 'TeX Gyre Pagella', 'Crimson Pro', 'Liberation Serif', serif",
    );
    expect(resolveFontStack('Palatino Linotype')).toBe(
      "'Palatino', 'Palatino Linotype', 'TeX Gyre Pagella', 'Crimson Pro', 'Liberation Serif', serif",
    );
  });

  it('reports metric-twin names for the font-substitutions notice', () => {
    const fonts: FontDescriptor[] = [
      { name: 'Garamond' },
      { name: 'Aptos' },
      { name: 'Segoe UI' },
      { name: 'Cambria Math' },
      { name: 'Calibri' },
    ];
    const plan = buildFontPlan(flowDoc(fonts));
    expect(plan.map((e) => [e.requestedName, e.source, e.twinName])).toEqual([
      ['Garamond', 'metric-twin', 'EB Garamond'],
      ['Aptos', 'metric-twin', 'Inter'],
      ['Segoe UI', 'metric-twin', 'Inter'],
      ['Cambria Math', 'metric-twin', 'STIX Two Math'],
      ['Calibri', 'metric-twin', 'Carlito'],
    ]);
  });

  it('keeps descriptor altNames immediately after the primary name', () => {
    expect(
      resolveFontStackFromDescriptor({
        name: 'Garamond',
        altNames: ['UCLGaramond'],
      }),
    ).toBe("'Garamond', 'UCLGaramond', 'EB Garamond', 'Liberation Serif', Georgia, serif");
  });
});
