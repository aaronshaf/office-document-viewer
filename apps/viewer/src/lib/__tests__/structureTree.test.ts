import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  InlineNode,
  ParagraphBlock,
  PdfDocumentIR,
  PresentationIR,
} from '@office-document-viewer/core';
import { buildStructureTree, filterStructureTree } from '../structureTree';

function para(children: InlineNode[], extra: Partial<ParagraphBlock> = {}): ParagraphBlock {
  return { kind: 'paragraph', style: {}, pagination: {}, children, ...extra };
}

const text = (t: string): InlineNode => ({ kind: 'text', text: t, style: {} });

const heading = (level: 1 | 2 | 3 | 4 | 5 | 6, t: string): ParagraphBlock =>
  para([text(t)], { headingLevel: level });

const PNG_1x1 = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==')
    .split('')
    .map((c) => c.charCodeAt(0)),
);

function flowDoc(blocks: BlockNode[], overrides: Partial<FlowDocumentIR> = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: { title: 'Test doc' },
    fonts: [],
    detectedScripts: ['Latin'],
    assets: { img1: { id: 'img1', mimeType: 'image/png', bytes: PNG_1x1 } },
    diagnostics: [],
    sections: [{ id: 's1', pageSetup: {} as never, blocks }],
    footnotes: {},
    ...overrides,
  };
}

const MATHML =
  '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi><mo>=</mo><mfrac><mn>1</mn><mn>2</mn></mfrac></math>';

describe('buildStructureTree — flow documents', () => {
  const doc = flowDoc(
    [
      heading(1, 'Title'),
      heading(3, 'Skipped section'),
      {
        kind: 'table',
        id: 'tbl-1',
        columnWidthsPt: [80, 80],
        rows: [
          {
            isHeader: true,
            cantSplit: false,
            cells: [
              { colSpan: 1, rowSpan: 1, blocks: [para([text('H1')])] },
              { colSpan: 1, rowSpan: 1, blocks: [para([text('H2')])] },
            ],
          },
          {
            isHeader: false,
            cantSplit: false,
            cells: [
              { colSpan: 1, rowSpan: 1, blocks: [para([text('A')])] },
              { colSpan: 1, rowSpan: 1, blocks: [para([text('B')])] },
            ],
          },
        ],
      },
      para([{ kind: 'image', assetId: 'img1', alt: 'Meaningful alt', widthPt: 1, heightPt: 1 }]),
      para([{ kind: 'image', assetId: 'img1', alt: '', widthPt: 1, heightPt: 1 }]),
      para([{ kind: 'math', display: 'block', mathml: MATHML, fallbackText: 'x = 1/2' }]),
      para([text('See '), { kind: 'footnoteRef', noteId: 'n1', noteKind: 'footnote', marker: '1' }]),
    ],
    {
      footnotes: {
        n1: { id: 'n1', kind: 'footnote', blocks: [para([text('Footnote body')])] },
      },
    },
  );

  const summary = buildStructureTree(doc);

  it('uses native-office provenance and aggregates counts', () => {
    expect(summary.source).toBe('native-office');
    expect(summary.counts.heading).toBe(2);
    expect(summary.counts.table).toBe(1);
    expect(summary.counts.math).toBe(1);
    expect(summary.counts.footnote).toBeGreaterThanOrEqual(2);
    expect(summary.figuresWithAlt).toBe(1);
    expect(summary.figuresMissingAlt).toBe(1);
    expect(summary.puaClean).toBe(true);
  });

  it('detects skipped heading levels and missing alt text', () => {
    expect(summary.headingsWithSkips).toBe(1);
    expect(summary.issues.some((i) => i.kind === 'skipped-heading-level')).toBe(true);
    expect(summary.issues.some((i) => i.kind === 'missing-alt')).toBe(true);
  });
});

describe('buildStructureTree — presentation', () => {
  const deck: PresentationIR = {
    kind: 'presentation',
    format: 'pptx',
    metadata: { title: 'Deck' },
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    slideWidthPt: 720,
    slideHeightPt: 540,
    slides: [
      {
        index: 0,
        title: 'Kickoff',
        elements: [
          {
            id: 'el-text',
            xPt: 0,
            yPt: 0,
            widthPt: 1,
            heightPt: 1,
            zIndex: 0,
            content: { type: 'text', blocks: [para([text('Agenda bullet')], { list: { listId: 'l', level: 0, ordered: false, markerText: '•' } })] },
          },
        ],
        speakerNotes: [para([text('Demo reminder')])],
      },
    ],
  };

  it('models slides as regions with speaker notes', () => {
    const summary = buildStructureTree(deck, 'Quarterly deck');
    expect(summary.source).toBe('native-office');
    expect(summary.root.name).toBe('Quarterly deck');
    const slide = summary.root.children[0];
    expect(slide?.role).toBe('region');
    expect(slide?.name).toContain('Slide 1');
    expect(slide?.children.some((c) => c.name === 'Speaker notes')).toBe(true);
    expect(summary.counts.heading).toBeGreaterThanOrEqual(1);
  });
});

describe('buildStructureTree — untagged PDF', () => {
  const pdf: PdfDocumentIR = {
    kind: 'pdf',
    format: 'pdf',
    pdfVersion: '1.7',
    metadata: { title: 'Scan' },
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    pages: [
      {
        pageNumber: 1,
        widthPt: 612,
        heightPt: 792,
        mediaBox: { x0: 0, y0: 0, x1: 612, y1: 792 },
        cropBox: { x0: 0, y0: 0, x1: 612, y1: 792 },
        rotateDeg: 0,
        userUnit: 1,
        textSpans: [],
        paths: [],
        images: [],
        annotations: [
          { kind: 'link', rect: { x0: 0, y0: 0, x1: 1, y1: 1 }, href: 'https://example.com' },
          {
            kind: 'widget',
            rect: { x0: 0, y0: 0, x1: 1, y1: 1 },
            fieldName: 'email',
            fieldType: 'text',
            readOnly: true,
          },
        ],
        blocks: [heading(2, 'Inferred heading')],
        inferredArtifactCount: 3,
      },
    ],
    a11yInference: {
      source: 'inferred',
      multiColumnPages: 0,
      artifactsFiltered: 3,
      listsInferred: 0,
      codeBlocksInferred: 0,
      formLabelsInferred: 0,
      figuresInferred: 0,
    },
  };

  it('marks inferred pdf-a11y source and includes widgets and links', () => {
    const summary = buildStructureTree(pdf);
    expect(summary.source).toBe('inferred-pdf-a11y');
    expect(summary.counts.heading).toBe(1);
    expect(summary.counts.link).toBe(1);
    expect(summary.counts.form).toBe(1);
    const page = summary.root.children.find((c) => c.pageNumber === 1);
    expect(page?.meta?.[0]).toContain('artifacts filtered');
  });

  it('uses tagged-pdf when MarkInfo indicates tagging', () => {
    const tagged = { ...pdf, tagged: true };
    expect(buildStructureTree(tagged).source).toBe('tagged-pdf');
  });
});

describe('filterStructureTree', () => {
  const doc = flowDoc([
    heading(1, 'Alpha'),
    heading(2, 'Beta methods'),
    para([{ kind: 'hyperlink', href: 'https://example.com', external: true, children: [text('Example')] }]),
    {
      kind: 'table',
      columnWidthsPt: [10],
      rows: [{ isHeader: false, cantSplit: false, cells: [{ colSpan: 1, rowSpan: 1, blocks: [para([text('cell')])] }] }],
    },
  ]);
  const { root } = buildStructureTree(doc);

  it('filters by category while keeping ancestor regions', () => {
    const filtered = filterStructureTree(root, 'heading');
    expect(filtered.children.length).toBeGreaterThan(0);
    const names: string[] = [];
    const walk = (n: typeof filtered): void => {
      if (n.category === 'heading') names.push(n.name);
      for (const c of n.children) walk(c);
    };
    walk(filtered);
    expect(names).toEqual(['Alpha', 'Beta methods']);
    expect(names).not.toContain('Example');
  });

  it('filters by search query', () => {
    const filtered = filterStructureTree(root, 'all', 'beta');
    const flat: string[] = [];
    const walk = (n: typeof filtered): void => {
      flat.push(n.name);
      for (const c of n.children) walk(c);
    };
    walk(filtered);
    expect(flat.some((n) => n.toLowerCase().includes('beta'))).toBe(true);
    expect(flat.some((n) => n === 'Alpha')).toBe(false);
  });
});