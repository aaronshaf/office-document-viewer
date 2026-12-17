import { describe, expect, it, vi } from 'vitest';
import type { OfficeDocumentIR } from '@office-document-viewer/core';
import {
  detectMetricTwinFamilies,
  ensureMetricFontsForDocument,
  resetMetricFontLoadCacheForTests,
  type MetricTwinId,
} from '../metricFonts';

const text = (value: string, fontFamily?: string) => ({
  kind: 'text' as const,
  text: value,
  style: fontFamily === undefined ? {} : { fontFamily },
});

const para = (...children: unknown[]) => ({
  kind: 'paragraph' as const,
  style: {},
  pagination: {},
  children,
});

function flowDoc(
  partial: {
    fonts?: { name: string; altNames?: string[] }[];
    blocks?: unknown[];
  } = {},
): OfficeDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: partial.fonts ?? [],
    sections: [{ id: 's1', blocks: partial.blocks ?? [] }],
    footnotes: {},
  } as unknown as OfficeDocumentIR;
}

describe('detectMetricTwinFamilies', () => {
  it('maps an active Calibri run to carlito', () => {
    const doc = flowDoc({
      fonts: [{ name: 'Calibri' }],
      blocks: [para(text('Hello', 'Calibri'))],
    });
    expect(detectMetricTwinFamilies(doc)).toEqual(['carlito']);
  });

  it('does not download twins for declaredOnly fontTable entries with zero active runs', () => {
    const doc = flowDoc({
      fonts: [{ name: 'Calibri' }, { name: 'Times New Roman' }, { name: 'Cambria' }],
    });
    expect(detectMetricTwinFamilies(doc)).toEqual([]);
  });

  it('maps Times New Roman and Arial runs to arimo and tinos', () => {
    const doc = flowDoc({
      blocks: [
        para(text('one', 'Times New Roman'), text('two', 'Arial')),
      ],
    });
    expect(detectMetricTwinFamilies(doc)).toEqual(['arimo', 'tinos']);
  });

  it('returns empty for unknown custom fonts only', () => {
    const doc = flowDoc({
      fonts: [{ name: 'Papyrus' }],
      blocks: [para(text('x', 'Comic Neue'))],
    });
    expect(detectMetricTwinFamilies(doc)).toEqual([]);
  });

  it('maps Garamond, Aptos/Segoe UI, and Cambria Math to open metric twins', () => {
    const names = ['Garamond', 'Aptos', 'Segoe UI', 'Cambria Math', 'STIX Two Text'];
    const doc = flowDoc({
      fonts: names.map((name) => ({ name })),
      blocks: [para(...names.map((name) => text(name, name)))],
    });
    expect(detectMetricTwinFamilies(doc)).toEqual([
      'eb-garamond',
      'inter',
      'stix-two-math',
      'stix-two-text',
    ]);
  });

  it('maps Aptos Display and EB Garamond alt names onto the same twins', () => {
    const doc = flowDoc({
      fonts: [{ name: 'ThesisBody', altNames: ['EB Garamond', 'Aptos Display'] }],
      blocks: [para(text('body', 'ThesisBody'))],
    });
    expect(detectMetricTwinFamilies(doc)).toEqual(['eb-garamond', 'inter']);
  });

  it('ignores alt names on declaredOnly font table entries', () => {
    const doc = flowDoc({
      fonts: [{ name: 'ThesisBody', altNames: ['EB Garamond', 'Aptos Display'] }],
      blocks: [para(text('other', 'Comic Neue'))],
    });
    expect(detectMetricTwinFamilies(doc)).toEqual([]);
  });
});

describe('detectMetricTwinFamilies — Office + dissertation aliases', () => {
  const twinFor = (name: string) =>
    detectMetricTwinFamilies(
      flowDoc({
        fonts: [{ name }],
        blocks: [para(text('sample', name))],
      }),
    );

  it.each<[string, MetricTwinId]>([
    ['Calibri Light', 'carlito'],
    ['Times-Roman', 'tinos'],
    ['Liberation Serif', 'tinos'],
    ['Deja Vu Serif', 'tinos'],
    ['Liberation Sans', 'arimo'],
    ['Arial Narrow', 'arimo'],
    ['Deja Vu Sans', 'arimo'],
    ['Liberation Mono', 'cousine'],
    ['Consolas', 'inconsolata'],
    ['Inconsolata', 'inconsolata'],
    ['Palatino', 'crimson-pro'],
    ['Palatino Linotype', 'crimson-pro'],
    ['Book Antiqua', 'crimson-pro'],
    ['Trebuchet MS', 'fira-sans'],
    ['Fira Sans', 'fira-sans'],
    ['Baskerville', 'libre-baskerville'],
    ['Libre Baskerville', 'libre-baskerville'],
    ['Computer Modern', 'stix-two-text'],
    ['CMU Serif', 'stix-two-text'],
    ['Latin Modern Roman', 'stix-two-text'],
    ['Century Schoolbook', 'stix-two-text'],
  ])('maps %s to %s', (name, twin) => {
    expect(twinFor(name)).toEqual([twin]);
  });

  it('normalizes quoted CSS stacks from PDF spans', () => {
    const doc = {
      kind: 'pdf',
      format: 'pdf',
      metadata: {},
      fonts: [],
      pages: [
        {
          textSpans: [{ fontFamily: "'Deja Vu Serif', serif" }, { fontFamily: '"Consolas", monospace' }],
          paths: [],
          images: [],
        },
      ],
    } as unknown as OfficeDocumentIR;
    expect(detectMetricTwinFamilies(doc)).toEqual(['inconsolata', 'tinos']);
  });

  it('does not load anything for system-only fonts such as Verdana or Comic Sans MS', () => {
    expect(twinFor('Verdana')).toEqual([]);
    expect(twinFor('Comic Sans MS')).toEqual([]);
  });

  it('loads each new twin lazily, exactly once', async () => {
    resetMetricFontLoadCacheForTests();
    const loader = vi.fn(async (_id: MetricTwinId) => undefined);
    const names = ['Palatino', 'Book Antiqua', 'Consolas', 'Trebuchet MS', 'Baskerville'];
    const doc = flowDoc({
      fonts: names.map((name) => ({ name })),
      blocks: [para(...names.map((name) => text(name, name)))],
    });
    const loaded = await ensureMetricFontsForDocument(doc, loader);
    expect(loaded).toEqual(['crimson-pro', 'fira-sans', 'inconsolata', 'libre-baskerville']);
    expect(loader).toHaveBeenCalledTimes(4);
  });
});

describe('default metric font loader', () => {
  it('has a CSS loader for every twin id (full unicode-range css, no latin-only subsets)', async () => {
    resetMetricFontLoadCacheForTests();
    const ids: MetricTwinId[] = [
      'arimo', 'caladea', 'carlito', 'cousine', 'crimson-pro', 'eb-garamond', 'fira-sans', 'gelasio',
      'inconsolata', 'inter', 'libre-baskerville', 'stix-two-math', 'stix-two-text', 'tinos',
    ];
    const names = [
      'Arial', 'Cambria', 'Calibri', 'Courier New', 'Crimson Pro', 'Garamond', 'Fira Sans', 'Georgia',
      'Consolas', 'Aptos', 'Libre Baskerville', 'Cambria Math', 'STIX Two Text', 'Times New Roman',
    ];
    const loaded = await ensureMetricFontsForDocument(
      flowDoc({
        fonts: names.map((name) => ({ name })),
        blocks: [para(...names.map((name) => text(name, name)))],
      }),
    );
    expect(loaded).toEqual(ids);
  });
});

describe('ensureMetricFontsForDocument', () => {
  it('does not call the loader when no mapped fonts are referenced', async () => {
    const loader = vi.fn(async (_id: MetricTwinId) => undefined);
    const doc = flowDoc({ fonts: [{ name: 'Papyrus' }] });
    await ensureMetricFontsForDocument(doc, loader);
    expect(loader).not.toHaveBeenCalled();
  });

  it('dedupes loads for the same family across calls', async () => {
    resetMetricFontLoadCacheForTests();
    const loader = vi.fn(async (_id: MetricTwinId) => undefined);
    const doc = flowDoc({
      fonts: [{ name: 'Calibri' }],
      blocks: [para(text('Hello', 'Calibri'))],
    });
    await ensureMetricFontsForDocument(doc, loader);
    await ensureMetricFontsForDocument(doc, loader);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith('carlito');
  });

  it('loads Inter and EB Garamond once each when both Aptos and Garamond are present', async () => {
    resetMetricFontLoadCacheForTests();
    const loader = vi.fn(async (_id: MetricTwinId) => undefined);
    const doc = flowDoc({
      fonts: [{ name: 'Aptos' }, { name: 'Garamond' }],
      blocks: [para(text('a', 'Aptos'), text('b', 'Garamond'))],
    });
    const loaded = await ensureMetricFontsForDocument(doc, loader);
    expect(loaded).toEqual(['eb-garamond', 'inter']);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(loader).toHaveBeenCalledWith('inter');
    expect(loader).toHaveBeenCalledWith('eb-garamond');
  });

  it('does not download metric twins for declaredOnly fontTable entries', async () => {
    resetMetricFontLoadCacheForTests();
    const loader = vi.fn(async (_id: MetricTwinId) => undefined);
    const doc = flowDoc({
      fonts: [{ name: 'Calibri' }, { name: 'Cambria' }, { name: 'Garamond' }],
      blocks: [para(text('only arial', 'Arial'))],
    });
    const loaded = await ensureMetricFontsForDocument(doc, loader);
    expect(loaded).toEqual(['arimo']);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith('arimo');
    expect(loader).not.toHaveBeenCalledWith('carlito');
  });

  it('skips the open metric twin when satisfiedFamilies already covers that family', async () => {
    resetMetricFontLoadCacheForTests();
    const loader = vi.fn(async (_id: MetricTwinId) => undefined);
    const doc = flowDoc({
      blocks: [para(text('a', 'Calibri'), text('b', 'Arial'))],
    });
    const loaded = await ensureMetricFontsForDocument(doc, loader, {
      satisfiedFamilies: new Set(['Calibri']),
    });
    expect(detectMetricTwinFamilies(doc, { satisfiedFamilies: new Set(['Calibri']) })).toEqual(['arimo']);
    expect(loaded).toEqual(['arimo']);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith('arimo');
    expect(loader).not.toHaveBeenCalledWith('carlito');
  });

  it('accepts hostSatisfiedFamilies and an options object in place of a loader', async () => {
    resetMetricFontLoadCacheForTests();
    const doc = flowDoc({
      blocks: [para(text('a', 'Times New Roman'), text('b', 'Calibri'))],
    });
    const detected = detectMetricTwinFamilies(doc, {
      hostSatisfiedFamilies: new Set(['times new roman']),
    });
    expect(detected).toEqual(['carlito']);
    const loaded = await ensureMetricFontsForDocument(doc, {
      hostSatisfiedFamilies: new Set(['Calibri', 'Times New Roman']),
    });
    expect(loaded).toEqual([]);
  });
});