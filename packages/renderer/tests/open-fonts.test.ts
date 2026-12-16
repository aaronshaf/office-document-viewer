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

  it('resolves Wave 26 academic, Office, PostScript, CJK, and symbol font stacks', () => {
    const cases: readonly [string, string][] = [
      ['Helvetica', "'Helvetica', 'Arial', 'Liberation Sans', 'Arimo', sans-serif"],
      ['Times', "'Times', 'Times New Roman', 'Liberation Serif', 'Tinos', serif"],
      ['Times-Roman', "'Times', 'Times New Roman', 'Liberation Serif', 'Tinos', serif"],
      ['Courier', "'Courier', 'Courier New', 'Liberation Mono', 'Cousine', monospace"],
      ['Liberation Sans', "'Liberation Sans', 'Arimo', 'Arial', sans-serif"],
      ['Liberation Serif', "'Liberation Serif', 'Tinos', 'Times New Roman', serif"],
      ['Liberation Mono', "'Liberation Mono', 'Cousine', 'Courier New', monospace"],
      ['Calibri Light', "'Calibri Light', 'Calibri', 'Carlito', 'Liberation Sans', system-ui, sans-serif"],
      ['Consolas', "'Consolas', 'Inconsolata', 'Liberation Mono', 'Cousine', monospace"],
      ['Book Antiqua', "'Book Antiqua', 'Palatino', 'Palatino Linotype', 'TeX Gyre Pagella', 'Crimson Pro', 'Liberation Serif', serif"],
      ['Trebuchet MS', "'Trebuchet MS', 'Fira Sans', 'Noto Sans', 'Liberation Sans', sans-serif"],
      ['Baskerville', "'Baskerville', 'Libre Baskerville', 'STIX Two Text', 'Liberation Serif', serif"],
      ['Arial Narrow', "'Arial Narrow', 'Liberation Sans Narrow', 'Nimbus Sans Narrow', 'Arimo', sans-serif"],
      ['Arial Black', "'Arial Black', 'Noto Sans', 'Liberation Sans', 'Arimo', sans-serif"],
      ['Computer Modern', "'Latin Modern Roman', 'CMU Serif', 'STIX Two Text', 'Liberation Serif', serif"],
      ['Deja Vu Serif', "'DejaVu Serif', 'Liberation Serif', 'Tinos', serif"],
      ['Open Sans', "'Open Sans', 'Inter', 'Noto Sans', 'Liberation Sans', sans-serif"],
      ['ArialMT', "'Arial', 'Liberation Sans', 'Arimo', Helvetica, sans-serif"],
      ['TimesNewRoman,Bold', "'Times New Roman', 'Liberation Serif', 'Tinos', Times, serif"],
      ['Linux Libertine G', "'Linux Libertine G', 'Linux Libertine', 'STIX Two Text', 'Liberation Serif', serif"],
      ['Microsoft YaHei', "'Microsoft YaHei', 'Noto Sans CJK SC', 'Source Han Sans CN', sans-serif"],
      ['SimSun', "'SimSun', 'NSimSun', 'Noto Serif CJK SC', serif"],
      ['OpenSymbol', "'OpenSymbol', 'STIX Two Math', 'Noto Sans Symbols2', sans-serif"],
      ['Arabic Typesetting', "'Arabic Typesetting', 'Noto Naskh Arabic', serif"],
    ];
    for (const [name, expected] of cases) {
      expect(resolveFontStack(name), name).toBe(expected);
    }
  });

  it('ignores w:noWrap on fixed-layout tables per ECMA-376 §17.4.29 while keeping it for short autofit labels', async () => {
    const { renderDocumentToHtml } = await import('../src/html.js');
    const makeDoc = (layout: 'fixed' | 'autofit', text: string): FlowDocumentIR => ({
      ...flowDoc([]),
      sections: [
        {
          id: 'main',
          pageSetup: pageSetup(),
          blocks: [
            {
              kind: 'table',
              layout,
              widthPt: 200,
              columnWidthsPt: [100],
              rows: [
                {
                  isHeader: false,
                  cantSplit: false,
                  cells: [
                    {
                      colSpan: 1,
                      rowSpan: 1,
                      widthPt: 100,
                      noWrap: true,
                      blocks: [
                        {
                          kind: 'paragraph',
                          style: {},
                          pagination: {},
                          children: [{ kind: 'text', text, style: {} }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(renderDocumentToHtml(makeDoc('fixed', 'gacgaaagggcctcgtgatacgcctattttt')).html).not.toContain('white-space: nowrap');
    expect(renderDocumentToHtml(makeDoc('autofit', 'p<0.001')).html).toContain('white-space: nowrap');
    expect(renderDocumentToHtml(makeDoc('autofit', 'Solarization + Chicken Litter + Molasses Extra Long')).html).not.toContain('white-space: nowrap');
  });
});
