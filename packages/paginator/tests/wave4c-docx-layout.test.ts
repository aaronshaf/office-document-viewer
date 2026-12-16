import { describe, expect, it } from 'vitest';
import type { FlowDocumentIR, ParagraphBlock } from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '../src/index.js';

const para = (text: string): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: {},
  children: [{ kind: 'text', text, style: {} }],
});

function docWithEndnotes(body: ParagraphBlock[]): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    footnotes: {
      en1: { id: 'en1', kind: 'endnote', blocks: [para('Endnote one.')] },
      en2: { id: 'en2', kind: 'endnote', blocks: [para('Endnote two.')] },
    },
    sections: [
      {
        id: 's1',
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
        blocks: body,
      },
    ],
  };
}

describe('Wave 4C: endnotes appendix pagination (§17.11.6)', () => {
  it('starts endnotes on a new page after the body without changing docs that lack endnotes', () => {
    const withNotes = paginateDocument(
      docWithEndnotes([para('Body paragraph.')]),
      createHeuristicMeasureAdapter(),
    );
    expect(withNotes.pages.length).toBe(2);
    const appendix = withNotes.pages[1]!;
    expect(appendix.blocks.length).toBeGreaterThan(0);
    expect((appendix as { endnotesAppendix?: boolean }).endnotesAppendix).toBe(true);
    expect(appendix.pageSetup.columns).toBe(1);

    const noNotes = paginateDocument(
      {
        ...docWithEndnotes([para('Body paragraph.')]),
        footnotes: {},
      },
      createHeuristicMeasureAdapter(),
    );
    expect(noNotes.pages.length).toBe(1);
  });
});