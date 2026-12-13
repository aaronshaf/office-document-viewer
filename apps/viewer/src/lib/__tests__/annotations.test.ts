import { describe, expect, it } from 'vitest';
import type { FlowDocumentIR } from '@office-document-viewer/core';
import {
  computeDocumentKey,
  formatAnnotationsMarkdown,
  loadAnnotations,
  locateAnchorInText,
  mergeAnnotations,
  parseAnnotationsJson,
  saveAnnotations,
  serializeAnnotationsJson,
  type ReaderAnnotation,
  type StorageLike,
} from '../annotations';

function makeFlowDoc(text: string, title = 'Paper'): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: { title, author: 'Ada Lovelace' },
    fonts: [],
    assets: {},
    detectedScripts: ['Latin'],
    diagnostics: [],
    sections: [
      {
        id: 'sec-0',
        pageSetup: {
          widthPt: 612,
          heightPt: 792,
          orientation: 'portrait',
          marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
          headerDistancePt: 36,
          footerDistancePt: 36,
          columns: 1,
          differentFirstPage: false,
          evenAndOddHeaders: false,
        },
        blocks: [
          {
            kind: 'paragraph',
            style: { alignment: 'left', spaceBeforePt: 0, spaceAfterPt: 0 },
            pagination: {},
            children: [{ kind: 'text', text, style: {} }],
          },
        ],
      },
    ],
    footnotes: {},
  };
}

function memoryStorage(): StorageLike {
  const store = new Map<string, string>();
  return {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      store.set(k, v);
    },
    removeItem: (k) => {
      store.delete(k);
    },
  };
}

const sampleAnn = (overrides: Partial<ReaderAnnotation> = {}): ReaderAnnotation => ({
  id: 'ann-1',
  color: 'amber',
  quote: 'formal verification',
  prefix: 'Client-side ',
  suffix: ' catches regressions',
  startOffset: 12,
  endOffset: 31,
  note: 'Cite in Section 2',
  createdAt: '2026-12-13T12:00:00.000Z',
  updatedAt: '2026-12-13T12:00:00.000Z',
  ...overrides,
});

describe('annotations engine', () => {
  it('computes deterministic content keys that distinguish different documents', () => {
    const a1 = computeDocumentKey(makeFlowDoc('Alpha theorem proof'), 'a.docx');
    const a2 = computeDocumentKey(makeFlowDoc('Alpha theorem proof'), 'a.docx');
    const b = computeDocumentKey(makeFlowDoc('Beta theorem proof'), 'a.docx');
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).toMatch(/^[0-9a-f]{16}$/);
  });

  it('locates exact offset matches immediately', () => {
    const text = 'Client-side formal verification catches regressions.';
    const hit = locateAnchorInText(text, sampleAnn());
    expect(hit).toEqual({ start: 12, end: 31 });
    expect(text.slice(hit!.start, hit!.end)).toBe('formal verification');
  });

  it('re-anchors repeated quotes using surrounding prefix/suffix context when offsets shift', () => {
    const text =
      'Intro formal verification overview. Later: Client-side formal verification catches regressions cleanly.';
    const hit = locateAnchorInText(text, sampleAnn({ startOffset: 0, endOffset: 19 }));
    expect(hit).not.toBeNull();
    expect(text.slice(hit!.start, hit!.end)).toBe('formal verification');
    expect(text.slice(hit!.start - 12, hit!.start)).toBe('Client-side ');
  });

  it('returns null when quote is absent', () => {
    expect(locateAnchorInText('Unrelated manuscript', sampleAnn())).toBeNull();
  });

  it('persists and reloads annotations sorted by offset, and clears storage when empty', () => {
    const storage = memoryStorage();
    const list = [
      sampleAnn({ id: 'ann-late', startOffset: 200, endOffset: 219 }),
      sampleAnn({ id: 'ann-early', startOffset: 10, endOffset: 29 }),
    ];
    saveAnnotations('doc-key', list, storage);
    const loaded = loadAnnotations('doc-key', storage);
    expect(loaded.map((a) => a.id)).toEqual(['ann-early', 'ann-late']);

    saveAnnotations('doc-key', [], storage);
    expect(loadAnnotations('doc-key', storage)).toEqual([]);
  });

  it('round-trips JSON export/import and sanitizes unknown colors', () => {
    const json = serializeAnnotationsJson('paper.docx', 'deadbeef00000001', [sampleAnn()]);
    const parsed = parseAnnotationsJson(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.annotations).toHaveLength(1);
      expect(parsed.annotations[0]?.note).toBe('Cite in Section 2');
    }

    const withBadColor = parseAnnotationsJson(
      JSON.stringify([{ quote: 'hello', color: 'neon-purple', note: 'hi' }]),
    );
    expect(withBadColor.ok).toBe(true);
    if (withBadColor.ok) {
      expect(withBadColor.annotations[0]?.color).toBe('amber');
    }

    expect(parseAnnotationsJson('not json').ok).toBe(false);
    expect(parseAnnotationsJson('{"version":1}').ok).toBe(false);
  });

  it('merges imported annotations without duplicating identical anchors', () => {
    const existing = [sampleAnn({ id: 'ann-1', note: 'Old note', updatedAt: '2026-12-13T10:00:00.000Z' })];
    const incoming = [
      sampleAnn({ id: 'ann-dup', note: 'Updated note', updatedAt: '2026-12-13T12:00:00.000Z' }),
      sampleAnn({ id: 'ann-2', quote: 'second quote', startOffset: 60, endOffset: 72, note: 'New' }),
    ];
    const merged = mergeAnnotations(existing, incoming);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.id).toBe('ann-1');
    expect(merged[0]?.note).toBe('Updated note');
    expect(merged[1]?.id).toBe('ann-2');
  });

  it('formats Markdown reading notes cleanly', () => {
    const md = formatAnnotationsMarkdown('ieee.docx', [sampleAnn({ color: 'sage' })]);
    expect(md).toContain('# Annotations — ieee.docx');
    expect(md).toContain('> formal verification');
    expect(md).toContain('Cite in Section 2');
    expect(md).toContain('(sage)');
  });
});
