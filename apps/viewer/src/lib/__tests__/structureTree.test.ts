// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  InlineNode,
  ParagraphBlock,
  PdfDocumentIR,
  PresentationIR,
} from '@office-document-viewer/core';
import {
  attrSelector,
  buildStructureTree,
  filterStructureTree,
  isJumpable,
  resolveStructureTarget,
  structureScrollTarget,
  type StructureNode,
} from '../structureTree';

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

function findNodes(root: StructureNode, pred: (n: StructureNode) => boolean): StructureNode[] {
  const out: StructureNode[] = [];
  const walk = (n: StructureNode): void => {
    if (pred(n)) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out;
}

const tableBlock = (id: string | undefined, blocks: BlockNode[]): BlockNode => ({
  kind: 'table',
  ...(id !== undefined ? { id } : {}),
  columnWidthsPt: [50],
  rows: [{ isHeader: true, cantSplit: false, cells: [{ colSpan: 1, rowSpan: 1, blocks }] }],
});

describe('structure anchors (Wave 15A renderer attributes)', () => {
  const doc = flowDoc([
    heading(1, 'Intro'),
    para([text('lead')], { id: 'p-lead' }),
    para([text('Sub')], { headingLevel: 2, id: 'h-sub' }),
    // A heading inside a table cell still consumes a heading ordinal in the renderer.
    tableBlock('tbl-a', [heading(2, 'Cell heading')]),
    heading(2, 'After table'),
    tableBlock(undefined, [para([text('x')])]),
    para([{ kind: 'image', assetId: 'img1', alt: 'Chart of sales', widthPt: 1, heightPt: 1 }]),
    // Cropped images are not stamped with data-odv-figure-idx, so they must not consume an ordinal.
    para([
      {
        kind: 'image',
        assetId: 'img1',
        alt: 'Cropped',
        widthPt: 10,
        heightPt: 10,
        crop: { topPct: 5, rightPct: 5, bottomPct: 5, leftPct: 5 },
      },
    ]),
    para([{ kind: 'image', assetId: 'img1', alt: 'Second figure', widthPt: 1, heightPt: 1 }]),
    para([text('a '), { kind: 'math', display: 'inline', mathml: MATHML, fallbackText: 'x' }]),
    para([{ kind: 'math', display: 'block', mathml: MATHML, fallbackText: 'x = 1/2' }]),
    para([text('See '), { kind: 'footnoteRef', noteId: 'n1', noteKind: 'footnote', marker: '1' }]),
  ], {
    footnotes: { n1: { id: 'n1', kind: 'footnote', blocks: [para([text('Footnote body')])] } },
  });
  const { root } = buildStructureTree(doc);

  it('numbers headings in render order and carries node-id / id / idx selectors', () => {
    const headings = findNodes(root, (n) => n.category === 'heading');
    expect(headings.map((h) => h.anchorIndex)).toEqual([1, 2, 4]);
    const sub = headings.find((h) => h.name === 'Sub');
    expect(sub?.targetId).toBe('h-sub');
    expect(sub?.anchorSelectors).toEqual([
      '[data-odv-node-id="h-sub"]',
      '[id="h-sub"]',
      '[data-odv-heading-idx="2"]',
    ]);
    const intro = headings[0];
    expect(intro?.anchorKind).toBe('heading');
    expect(intro?.anchorSelectors).toEqual(['[data-odv-heading-idx="1"]']);
    // Heading #3 lives in the table cell; "After table" skips over it.
    expect(headings.find((h) => h.name === 'After table')?.anchorSelectors).toContain('[data-odv-heading-idx="4"]');
  });

  it('anchors tables on their colgroup (explicit id or table-N fallback)', () => {
    const tables = findNodes(root, (n) => n.category === 'table');
    expect(tables.map((t) => t.anchorIndex)).toEqual([1, 2]);
    expect(tables[0]?.targetId).toBe('tbl-a');
    expect(tables[0]?.anchorSelectors).toEqual([
      '[data-odv-node-id="tbl-a"]',
      'colgroup[data-odv-table-idx="1"]',
      '[id="tbl-a"]',
    ]);
    expect(tables[1]?.targetId).toBe('table-2');
    expect(tables[1]?.anchorSelectors).toContain('[data-odv-node-id="table-2"]');
    // Rows and cells inherit the table anchor so every row can be jumped to.
    const row = findNodes(tables[0]!, (n) => n.role === 'row')[0];
    expect(row?.anchorInherited).toBe(true);
    expect(row?.anchorSelectors).toEqual(tables[0]?.anchorSelectors);
  });

  it('anchors figures and math by ordinal; cropped images do not consume figure ordinals', () => {
    const figs = findNodes(root, (n) => n.category === 'figure');
    expect(figs.map((f) => f.name)).toEqual(['Chart of sales', 'Cropped', 'Second figure']);
    expect(figs[0]?.anchorSelectors).toEqual([
      '[data-odv-node-id="figure-1"]',
      '[data-odv-figure-idx="1"]',
      'img[alt="Chart of sales"]',
    ]);
    expect(figs[1]?.anchorIndex).toBeUndefined();
    expect(figs[1]?.anchorSelectors).toEqual(['img[alt="Cropped"]']);
    expect(figs[2]?.targetId).toBe('figure-2');
    const maths = findNodes(root, (n) => n.category === 'math');
    expect(maths.map((m) => m.targetId)).toEqual(['math-1', 'math-2']);
    expect(maths[1]?.anchorSelectors).toEqual(['[data-odv-node-id="math-2"]', '[data-odv-math-idx="2"]']);
  });

  it('anchors footnotes by odv-fn-* and refs by odv-fnref-*', () => {
    const notes = findNodes(root, (n) => n.category === 'footnote');
    const body = notes.find((n) => n.badge === 'Footnote');
    expect(body?.targetId).toBe('odv-fn-n1');
    expect(body?.anchorSelectors?.[0]).toBe('[id="odv-fn-n1"]');
    const ref = notes.find((n) => n.badge === 'Note ref');
    expect(ref?.anchorSelectors).toEqual(['[id="odv-fnref-n1"]', '[data-note-id="n1"]']);
  });

  it('gives every non-root node an anchor (own or inherited) and marks them jumpable', () => {
    const missing = findNodes(root, (n) => n !== root && !isJumpable(n) && n.category !== 'artifact');
    expect(missing).toEqual([]);
    expect(findNodes(root, (n) => n.badge === 'Section')[0]?.anchorSelectors).toEqual(['[data-section-id="s1"]']);
  });

  it('anchors slides and slide elements', () => {
    const deck: PresentationIR = {
      kind: 'presentation',
      format: 'pptx',
      metadata: { title: 'Deck' },
      fonts: [],
      detectedScripts: [],
      assets: { img1: { id: 'img1', mimeType: 'image/png', bytes: PNG_1x1 } },
      diagnostics: [],
      slideWidthPt: 720,
      slideHeightPt: 540,
      slides: [
        { index: 0, title: 'One', elements: [] },
        {
          index: 1,
          title: 'Two',
          elements: [
            {
              id: 'pic-1',
              xPt: 0,
              yPt: 0,
              widthPt: 1,
              heightPt: 1,
              zIndex: 0,
              content: { type: 'image', image: { kind: 'image', assetId: 'img1', alt: 'Logo', widthPt: 1, heightPt: 1 } },
            },
            {
              id: 'txt-1',
              xPt: 0,
              yPt: 0,
              widthPt: 1,
              heightPt: 1,
              zIndex: 1,
              content: { type: 'text', blocks: [heading(2, 'Slide body heading')] },
            },
          ],
          speakerNotes: [para([text('notes')])],
        },
      ],
    };
    const tree = buildStructureTree(deck).root;
    const slide2 = tree.children[1]!;
    expect(slide2.targetId).toBe('slide-2');
    expect(slide2.slideNumber).toBe(2);
    expect(slide2.anchorSelectors).toEqual([
      '[data-odv-slide-idx="2"]',
      '[data-odv-node-id="slide-2"]',
      '[id="odv-slide-2"]',
    ]);
    const pic = slide2.children.find((c) => c.id === 'pic-1');
    expect(pic?.slideNumber).toBe(2);
    expect(pic?.anchorSelectors?.[0]).toBe('[data-element-id="pic-1"]');
    expect(pic?.anchorSelectors).toContain('[data-odv-slide-idx="2"]');
    const body = slide2.children.find((c) => c.id === 'txt-1');
    expect(body?.anchorKind).toBe('heading');
    expect(body?.anchorSelectors).toContain('[data-odv-heading-idx="1"]');
    expect(body?.anchorSelectors).toContain('[data-element-id="txt-1"]');
    const notes = slide2.children.find((c) => c.name === 'Speaker notes');
    expect(notes?.slideNumber).toBe(2);
  });

  it('anchors PDF pages by id and data-page-number', () => {
    const pdfDoc: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      pdfVersion: '1.7',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      pages: [
        {
          pageNumber: 3,
          widthPt: 1,
          heightPt: 1,
          mediaBox: { x0: 0, y0: 0, x1: 1, y1: 1 },
          cropBox: { x0: 0, y0: 0, x1: 1, y1: 1 },
          rotateDeg: 0,
          userUnit: 1,
          textSpans: [],
          paths: [],
          images: [],
          annotations: [],
          blocks: [heading(1, 'Only')],
        },
      ],
    };
    const page = buildStructureTree(pdfDoc).root.children[0]!;
    expect(page.anchorKind).toBe('pdf-page');
    expect(page.anchorSelectors).toEqual(['[id="odv-pdf-page-3"]', '[data-page-number="3"]']);
  });
});

describe('resolveStructureTarget', () => {
  const doc = flowDoc([
    heading(1, 'Intro'),
    para([text('Sub')], { headingLevel: 2, id: 'h-sub' }),
    tableBlock('tbl-a', [para([text('c')])]),
    para([{ kind: 'image', assetId: 'img1', alt: 'Chart', widthPt: 1, heightPt: 1 }]),
    para([{ kind: 'math', display: 'inline', mathml: MATHML, fallbackText: 'x' }]),
  ]);
  const { root } = buildStructureTree(doc);
  const node = (pred: (n: StructureNode) => boolean): StructureNode => findNodes(root, pred)[0]!;

  const stage = document.createElement('div');
  stage.innerHTML = `
    <div class="odv-header"><h1 data-odv-heading-idx="1" data-odv-node-id="hdr">Header heading</h1>
      <img class="odv-image" data-odv-figure-idx="2" data-odv-node-id="figure-2" alt="Logo"></div>
    <h1 data-odv-heading-idx="2" data-odv-node-id="h-intro" id="h-intro">Intro</h1>
    <h2 data-odv-heading-idx="3" data-odv-node-id="h-sub" id="h-sub">Sub</h2>
    <table class="odv-table" id="tbl-a-table"><colgroup id="tbl-a" data-odv-table-idx="1" data-odv-node-id="tbl-a"></colgroup><tr><td>c</td></tr></table>
    <p><img class="odv-image" data-odv-figure-idx="3" data-odv-node-id="figure-3" alt="Chart"></p>
    <p><math data-odv-math-idx="1" data-odv-node-id="math-1"></math></p>
    <div class="odv-footer"><img class="odv-image" data-odv-figure-idx="1" alt="Footer"></div>`;

  it('resolves by node id first', () => {
    expect(resolveStructureTarget(stage, node((n) => n.name === 'Sub'))?.id).toBe('h-sub');
  });

  it('prefers the ordinal among body elements when header content consumed counters', () => {
    // Heading ordinal 1 ("Intro") would match the header heading by raw idx; the body ordinal is the real one.
    expect(resolveStructureTarget(stage, node((n) => n.name === 'Intro'))?.id).toBe('h-intro');
    expect(resolveStructureTarget(stage, node((n) => n.category === 'figure'))?.getAttribute('alt')).toBe('Chart');
  });

  it('resolves tables to their colgroup and scrolls the owning table', () => {
    const colgroup = resolveStructureTarget(stage, node((n) => n.category === 'table'));
    expect(colgroup?.tagName).toBe('COLGROUP');
    expect(structureScrollTarget(colgroup!).tagName).toBe('TABLE');
  });

  it('resolves math and returns null when nothing matches', () => {
    expect(resolveStructureTarget(stage, node((n) => n.category === 'math'))?.tagName).toBe('MATH');
    const ghost: StructureNode = { id: 'g', role: 'x', badge: 'x', category: 'paragraph', name: 'g', children: [], anchorSelectors: ['[data-nope="1"]'] };
    expect(resolveStructureTarget(stage, ghost)).toBeNull();
  });

  it('quotes attribute selectors safely', () => {
    expect(attrSelector('id', 'a"b\\c')).toBe('[id="a\\"b\\\\c"]');
  });
});
