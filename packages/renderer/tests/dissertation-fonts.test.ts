import { describe, expect, it } from 'vitest';
import type { FlowDocumentIR, FontDescriptor, PageSetup } from '@office-document-viewer/core';
import { buildFontPlan, resolveFontStack } from '../src/index.js';

/**
 * Font mappings driven by the 100-dissertation Zenodo benchmark
 * (tools/validation/.cache/external-corpus/parity-summary.json → topFallbackFonts).
 */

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
    sections: [{ id: 'main', pageSetup: pageSetup(), blocks: [] }],
  };
}

/** Bundled Latin metric twins: the only webfonts allowed to appear in a mapped Latin stack. */
const LATIN_TWINS = ['Arimo', 'Tinos', 'Cousine', 'Inter', 'STIX Two Math', 'STIX Two Text', 'Carlito', 'Caladea'];

const WINGDINGS_STACK = "'Wingdings', 'Noto Sans Symbols2', sans-serif";

describe('dissertation fallback fonts → metric twins', () => {
  it.each<[string, string]>([
    ['Tahoma', 'Arimo'],
    ['Lucida Sans', 'Arimo'],
    ['Lucida Sans Unicode', 'Arimo'],
    ['Lucida Grande', 'Arimo'],
    ['DejaVu Sans', 'Arimo'],
    ['Deja Vu Sans', 'Arimo'],
    ['DejaVu Serif', 'Tinos'],
    ['DejaVu Sans Mono', 'Cousine'],
    ['Source Sans Pro Light', 'Inter'],
    ['Source Sans Pro Semibold', 'Inter'],
    ['Source Sans Pro Bold', 'Inter'],
    ['Symbol', 'STIX Two Math'],
    ['Segoe UI Symbol', 'STIX Two Math'],
  ])('maps %s to the %s twin in the font plan', (name, twin) => {
    const [entry] = buildFontPlan(flowDoc([{ name }]));
    expect(entry?.source, name).toBe('metric-twin');
    expect(entry?.twinName, name).toBe(twin);
    expect(resolveFontStack(name), name).toContain(`'${twin}'`);
  });

  it('keeps Latin twins inside the Tahoma / Verdana / Arimo / Liberation Sans stack', () => {
    expect(resolveFontStack('Tahoma')).toBe("'Tahoma', 'Verdana', 'Arimo', 'Liberation Sans', sans-serif");
  });

  it('reports Verdana as an Arimo metric twin but keeps its existing DejaVu-first stack', () => {
    const [entry] = buildFontPlan(flowDoc([{ name: 'Verdana' }]));
    expect(entry?.source).toBe('metric-twin');
    expect(entry?.twinName).toBe('Arimo');
    expect(resolveFontStack('Verdana')).toBe(
      "'Verdana', 'DejaVu Sans', 'Noto Sans', 'Liberation Sans', sans-serif",
    );
  });

  it('resolves Symbol and Segoe UI Symbol with STIX Two Math before the generic symbol fallbacks', () => {
    expect(resolveFontStack('Symbol')).toBe("'Symbol', 'STIX Two Math', 'Noto Sans Symbols2', sans-serif");
    expect(resolveFontStack('Segoe UI Symbol')).toBe(
      "'Segoe UI Symbol', 'STIX Two Math', 'Noto Sans Symbols2', 'Noto Sans Symbols', sans-serif",
    );
  });

  it('gives Source Sans Pro weight variants their own Inter-backed stack', () => {
    expect(resolveFontStack('Source Sans Pro Light')).toBe(
      "'Source Sans Pro Light', 'Source Sans Pro', 'Inter', 'Noto Sans', sans-serif",
    );
  });
});

describe('symbol dingbat fonts keep a clean symbol fallback (no unmapped system-ui fallback)', () => {
  it.each(['Wingdings', 'Wingdings 2', 'Wingdings 3', 'Webdings'])('%s', (name) => {
    const plan = buildFontPlan(flowDoc([{ name }]));
    expect(plan[0]?.source, name).toBe('open-web');
    expect(resolveFontStack(name), name).toBe(WINGDINGS_STACK);
  });

  it('maps Zapf Dingbats (both spellings) to the ZapfDingbats symbol stack', () => {
    const expected = "'ZapfDingbats', 'D050000L', 'Noto Sans Symbols2', sans-serif";
    expect(resolveFontStack('Zapf Dingbats')).toBe(expected);
    expect(resolveFontStack('ZapfDingbats')).toBe(expected);
  });
});

describe('CJK dissertation fonts never pull in a Latin-only twin', () => {
  const CJK_FAMILIES = [
    'Microsoft YaHei',
    'SimSun',
    'NSimSun',
    'MS Mincho',
    'MS PMincho',
    'MS Gothic',
    'MS PGothic',
    'IPA P明朝',
    'IPAPMincho',
    'IPA明朝',
    '源ノ角ゴシック Normal',
    '源ノ角ゴシック Light',
    'Noto Sans CJK JP',
    'Noto Serif CJK JP',
    'Yu Mincho',
    'Yu Gothic',
  ];

  it.each(CJK_FAMILIES)('%s resolves to a CJK-first stack with no Latin twin', (name) => {
    const stack = resolveFontStack(name);
    for (const twin of LATIN_TWINS) {
      expect(stack, `${name} must not include ${twin}`).not.toContain(`'${twin}'`);
    }
    // The requested CJK family (or a Noto/Source Han/IPA CJK face) is the first hit.
    expect(stack.split(',')[0]?.trim(), name).toMatch(/CJK|Yu |MS |SimSun|NSimSun|Microsoft|IPA|源|Source Han/);
  });

  it.each(CJK_FAMILIES)('%s is not classified as a metric twin', (name) => {
    const [entry] = buildFontPlan(flowDoc([{ name }]));
    expect(entry?.source, name).not.toBe('metric-twin');
    expect(entry?.twinName, name).toBeUndefined();
  });

  it('keeps Noto CJK / Source Han / IPA fallbacks ahead of any generic serif or sans in each CJK stack', () => {
    for (const name of CJK_FAMILIES) {
      const stack = resolveFontStack(name);
      const tokens = stack.split(',').map((t) => t.trim());
      const cjkIndex = tokens.findIndex((t) => /CJK|Source Han|IPA/.test(t));
      const genericIndex = tokens.findIndex((t) => t === 'serif' || t === 'sans-serif');
      expect(cjkIndex, name).toBeGreaterThanOrEqual(0);
      expect(cjkIndex, name).toBeLessThan(genericIndex);
    }
  });
});
