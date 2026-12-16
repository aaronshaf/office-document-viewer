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
  it('maps Calibri in the font table to carlito', () => {
    const doc = flowDoc({ fonts: [{ name: 'Calibri' }] });
    expect(detectMetricTwinFamilies(doc)).toEqual(['carlito']);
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
      fonts: [{ name: 'Fira Sans' }],
      blocks: [para(text('x', 'Comic Neue'))],
    });
    expect(detectMetricTwinFamilies(doc)).toEqual([]);
  });

  it('maps Garamond, Aptos/Segoe UI, and Cambria Math to open metric twins', () => {
    const doc = flowDoc({
      fonts: [
        { name: 'Garamond' },
        { name: 'Aptos' },
        { name: 'Segoe UI' },
        { name: 'Cambria Math' },
        { name: 'STIX Two Text' },
      ],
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
    });
    expect(detectMetricTwinFamilies(doc)).toEqual(['eb-garamond', 'inter']);
  });
});

describe('ensureMetricFontsForDocument', () => {
  it('does not call the loader when no mapped fonts are referenced', async () => {
    const loader = vi.fn(async (_id: MetricTwinId) => undefined);
    const doc = flowDoc({ fonts: [{ name: 'Fira Sans' }] });
    await ensureMetricFontsForDocument(doc, loader);
    expect(loader).not.toHaveBeenCalled();
  });

  it('dedupes loads for the same family across calls', async () => {
    resetMetricFontLoadCacheForTests();
    const loader = vi.fn(async (_id: MetricTwinId) => undefined);
    const doc = flowDoc({ fonts: [{ name: 'Calibri' }] });
    await ensureMetricFontsForDocument(doc, loader);
    await ensureMetricFontsForDocument(doc, loader);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith('carlito');
  });

  it('loads Inter and EB Garamond once each when both Aptos and Garamond are present', async () => {
    resetMetricFontLoadCacheForTests();
    const loader = vi.fn(async (_id: MetricTwinId) => undefined);
    const doc = flowDoc({ fonts: [{ name: 'Aptos' }, { name: 'Garamond' }] });
    const loaded = await ensureMetricFontsForDocument(doc, loader);
    expect(loaded).toEqual(['eb-garamond', 'inter']);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(loader).toHaveBeenCalledWith('inter');
    expect(loader).toHaveBeenCalledWith('eb-garamond');
  });
});