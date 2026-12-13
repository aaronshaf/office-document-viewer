import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  computeDocumentIntegrity,
  parseDocument,
  type BlockNode,
  type Diagnostic,
  type FlowDocumentIR,
  type InlineNode,
  type MathNode,
  type OfficeDocumentIR,
  type ParagraphBlock,
  type PresentationIR,
  type RubyNode,
  type TableBlock,
  type TextRunNode,
} from '../../src/index.js';

const ACADEMIC_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus/academic');

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function loadCorpus(name: string): OfficeDocumentIR {
  return parseDocument(new Uint8Array(readFileSync(resolve(ACADEMIC_DIR, name))));
}

/** Every block in document order, descending into table cells. */
function flatten(blocks: readonly BlockNode[] | undefined): BlockNode[] {
  const out: BlockNode[] = [];
  for (const b of blocks ?? []) {
    out.push(b);
    if (b.kind === 'table') for (const row of b.rows) for (const cell of row.cells) out.push(...flatten(cell.blocks));
  }
  return out;
}

function flowBlocks(doc: OfficeDocumentIR): BlockNode[] {
  if (doc.kind !== 'flow') throw new Error('expected a flow document');
  return [
    ...doc.sections.flatMap((s) => flatten(s.blocks)),
    ...Object.values(doc.footnotes).flatMap((n) => flatten(n.blocks)),
  ];
}

/** Every inline node (recursing hyperlinks and ruby bases). */
function inlines(nodes: readonly InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.kind === 'hyperlink') out.push(...inlines(n.children));
    else if (n.kind === 'ruby') out.push(...inlines(n.base));
  }
  return out;
}

function allInlines(doc: OfficeDocumentIR): InlineNode[] {
  const blocks: BlockNode[] =
    doc.kind === 'flow'
      ? flowBlocks(doc)
      : doc.slides.flatMap((s) => [
          ...s.elements.flatMap((el) => (el.content.type === 'text' ? flatten(el.content.blocks) : el.content.type === 'table' ? flatten([el.content.table]) : [])),
          ...flatten(s.speakerNotes),
        ]);
  return blocks.flatMap((b) => (b.kind === 'paragraph' ? inlines(b.children) : []));
}

function paragraphs(doc: OfficeDocumentIR): ParagraphBlock[] {
  return flowBlocks(doc).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
}

function textRuns(doc: OfficeDocumentIR): TextRunNode[] {
  return allInlines(doc).filter((n): n is TextRunNode => n.kind === 'text');
}

function diag(doc: OfficeDocumentIR, severity?: Diagnostic['severity']): Diagnostic[] {
  return severity === undefined ? [...doc.diagnostics] : doc.diagnostics.filter((d) => d.severity === severity);
}

function para(text: string, extra: Partial<ParagraphBlock> = {}): ParagraphBlock {
  return { kind: 'paragraph', style: {}, pagination: {}, children: [{ kind: 'text', text, style: {} }], ...extra };
}

function flowDoc(overrides: Partial<FlowDocumentIR> = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [
      {
        id: 'section-1',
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
        blocks: [para('Hello world')],
      },
    ],
    footnotes: {},
    ...overrides,
  };
}

function diagnostic(severity: Diagnostic['severity'], code = 'X'): Diagnostic {
  return { severity, code, part: 'word/document.xml', message: code, count: 1 };
}

// ---------------------------------------------------------------------------
// 1. Document integrity engine
// ---------------------------------------------------------------------------

describe('computeDocumentIntegrity', () => {
  it('grades a clean document as verified', () => {
    const r = computeDocumentIntegrity(flowDoc());
    expect(r.grade).toBe('verified');
    expect([r.warningCount, r.errorCount, r.infoCount, r.irViolationCount]).toEqual([0, 0, 0, 0]);
    expect(r.wordCount).toBe(2);
    expect(r.characterCount).toBe('Hello world'.length);
    expect(r.readingTimeMinutes).toBe(1);
    expect(r.counts.sections).toBe(1);
    expect(r.counts.paragraphs).toBe(1);
    expect(r.fonts).toEqual({ total: 0, embedded: 0 });
  });

  it('info diagnostics alone never lower the grade', () => {
    const r = computeDocumentIntegrity(flowDoc({ diagnostics: [diagnostic('info'), diagnostic('info', 'Y')] }));
    expect(r.grade).toBe('verified');
    expect(r.infoCount).toBe(2);
  });

  it('grades warnings as advisory', () => {
    const r = computeDocumentIntegrity(flowDoc({ diagnostics: [diagnostic('warning'), diagnostic('info')] }));
    expect(r.grade).toBe('advisory');
    expect(r.warningCount).toBe(1);
    expect(r.infoCount).toBe(1);
  });

  it('grades error diagnostics as degraded (even alongside warnings)', () => {
    const r = computeDocumentIntegrity(flowDoc({ diagnostics: [diagnostic('warning'), diagnostic('error')] }));
    expect(r.grade).toBe('degraded');
    expect(r.errorCount).toBe(1);
    expect(r.warningCount).toBe(1);
  });

  it('grades IR violations as degraded even without diagnostics', () => {
    const doc = flowDoc({
      sections: [
        {
          ...flowDoc().sections[0]!,
          blocks: [{ kind: 'paragraph', style: {}, pagination: {}, children: [{ kind: 'image', assetId: 'img:missing', alt: '' }] }],
        },
      ],
    });
    const r = computeDocumentIntegrity(doc);
    expect(r.irViolationCount).toBe(1);
    expect(r.errorCount).toBe(0);
    expect(r.grade).toBe('degraded');
  });

  it('computes reading time: 0 words → 0, then ceil(words / 225) with a 1 minute floor', () => {
    const withWords = (n: number): number =>
      computeDocumentIntegrity(flowDoc({ sections: [{ ...flowDoc().sections[0]!, blocks: [para(Array.from({ length: n }, () => 'w').join(' '))] }] })).readingTimeMinutes;
    expect(withWords(0)).toBe(0);
    expect(withWords(1)).toBe(1);
    expect(withWords(225)).toBe(1);
    expect(withWords(226)).toBe(2);
    expect(withWords(450)).toBe(2);
    expect(withWords(451)).toBe(3);
  });

  it('walks tables recursively, headers/footers, footnotes/endnotes, and tallies structure', () => {
    const nested: TableBlock = {
      kind: 'table',
      columnWidthsPt: [100],
      rows: [{ isHeader: false, cantSplit: false, cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('inner cell words')] }] }],
    };
    const outer: TableBlock = {
      kind: 'table',
      columnWidthsPt: [100, 100],
      rows: [
        {
          isHeader: true,
          cantSplit: false,
          cells: [
            { colSpan: 1, rowSpan: 1, blocks: [para('outer')] },
            { colSpan: 1, rowSpan: 1, blocks: [nested] },
          ],
        },
      ],
    };
    const math: MathNode = { kind: 'math', display: 'inline', mathml: '<math/>', fallbackText: 'x' };
    const body: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      headingLevel: 1,
      children: [
        { kind: 'text', text: 'Intro ', style: {} },
        { kind: 'hyperlink', href: 'https://example.org', external: true, children: [{ kind: 'text', text: 'link', style: {} }] },
        math,
        { kind: 'image', assetId: 'img:a', alt: '' },
        { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
        { kind: 'field', fieldType: 'page', fallbackText: '7', style: {} },
      ],
    };
    const header = { defaultBlocks: [para('running header')] };
    const base = flowDoc();
    const doc = flowDoc({
      assets: { 'img:a': { id: 'img:a', mimeType: 'image/png', bytes: new Uint8Array([1]) } },
      fonts: [{ name: 'A' }, { name: 'B', embedded: { regularAssetId: 'x' } }],
      comments: { '0': { id: '0', text: 'c' }, '1': { id: '1', text: 'd' } },
      footnotes: {
        fn1: { id: 'fn1', kind: 'footnote', blocks: [para('foot note text')] },
        en1: { id: 'en1', kind: 'endnote', blocks: [para('end')] },
      },
      sections: [
        { ...base.sections[0]!, header, blocks: [body, outer] },
        // Header inherited by reference must not be double counted.
        { ...base.sections[0]!, id: 'section-2', header, blocks: [para('second section')] },
      ],
    });
    const r = computeDocumentIntegrity(doc);
    expect(r.grade).toBe('verified');
    expect(r.counts).toEqual({
      sections: 2,
      paragraphs: 7, // body, outer, inner, header (once), second, fn, en
      headings: 1,
      tables: 2,
      figures: 1,
      equations: 1,
      footnotes: 1,
      endnotes: 1,
      comments: 2,
      trackedInsertions: 0,
      trackedDeletions: 0,
      hyperlinks: 1,
      slides: 0,
    });
    // "Intro" + "link" (2), outer (1) + inner cell words(3) + header(2) + second section(2) + footnote(3) + endnote(1); page field is excluded.
    expect(r.wordCount).toBe(2 + 1 + 3 + 2 + 2 + 3 + 1);
    expect(r.fonts).toEqual({ total: 2, embedded: 1 });
  });

  it('counts words across run boundaries and Unicode scripts', () => {
    const p: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        { kind: 'text', text: 'Hel', style: {} },
        { kind: 'text', text: 'lo ', style: { bold: true } },
        { kind: 'text', text: 'мир 42 — 日本語', style: {} },
      ],
    };
    const r = computeDocumentIntegrity(flowDoc({ sections: [{ ...flowDoc().sections[0]!, blocks: [p] }] }));
    // "Hello", "мир", "42", "日本語"
    expect(r.wordCount).toBe(4);
  });

  it('skips deleted revisions in word/character counts but tracks them separately', () => {
    const p: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        { kind: 'text', text: 'kept ', style: {} },
        { kind: 'text', text: 'added ', style: {}, revision: { kind: 'ins', author: 'a' } },
        { kind: 'text', text: 'removed words here', style: {}, revision: { kind: 'del', author: 'a' } },
      ],
    };
    const r = computeDocumentIntegrity(flowDoc({ sections: [{ ...flowDoc().sections[0]!, blocks: [p] }] }));
    expect(r.wordCount).toBe(2);
    expect(r.characterCount).toBe('kept added'.length);
    expect(r.counts.trackedInsertions).toBe(1);
    expect(r.counts.trackedDeletions).toBe(1);
  });

  it('counts ruby base text (not the annotation) as words', () => {
    const ruby: RubyNode = { kind: 'ruby', base: [{ kind: 'text', text: 'base', style: {} }], annotation: 'ann' };
    const p: ParagraphBlock = { kind: 'paragraph', style: {}, pagination: {}, children: [ruby] };
    const r = computeDocumentIntegrity(flowDoc({ sections: [{ ...flowDoc().sections[0]!, blocks: [p] }] }));
    expect(r.wordCount).toBe(1);
  });

  it('handles presentations: slides, speaker notes, pictures', () => {
    const deck: PresentationIR = {
      kind: 'presentation',
      format: 'pptx',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: { 'img:p': { id: 'img:p', mimeType: 'image/png', bytes: new Uint8Array([1]) } },
      diagnostics: [diagnostic('warning')],
      slideWidthPt: 960,
      slideHeightPt: 540,
      slides: [
        {
          index: 0,
          elements: [
            { id: 'a', xPt: 0, yPt: 0, widthPt: 10, heightPt: 10, zIndex: 0, content: { type: 'text', blocks: [para('slide one text')] } },
            { id: 'b', xPt: 0, yPt: 0, widthPt: 10, heightPt: 10, zIndex: 1, content: { type: 'image', image: { kind: 'image', assetId: 'img:p', alt: '' } } },
          ],
          speakerNotes: [para('notes for the speaker')],
        },
        { index: 1, elements: [] },
      ],
    };
    const r = computeDocumentIntegrity(deck);
    expect(r.grade).toBe('advisory');
    expect(r.counts.slides).toBe(2);
    expect(r.counts.sections).toBe(0);
    expect(r.counts.figures).toBe(1);
    expect(r.wordCount).toBe(3 + 4);
  });
});

// ---------------------------------------------------------------------------
// Synthetic DOCX builder
// ---------------------------------------------------------------------------

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

function makeDocx(body: string, extra: Record<string, string> = {}): Uint8Array {
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/document.xml': strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w10="urn:schemas-microsoft-com:office:word"><w:body>${body}</w:body></w:document>`,
    ),
  };
  for (const [path, xml] of Object.entries(extra)) files[path] = strToU8(xml);
  return zipSync(files);
}

const parseDocxBody = (body: string): FlowDocumentIR => parseDocument(makeDocx(body)) as FlowDocumentIR;

const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;

// ---------------------------------------------------------------------------
// 3.1 Comment anchors
// ---------------------------------------------------------------------------

describe('DOCX inline comment anchors', () => {
  it('attaches commentIds only to runs inside a comment range', () => {
    const doc = parseDocxBody(
      `<w:p>${run('before ')}<w:commentRangeStart w:id="7"/>${run('inside')}<w:commentRangeEnd w:id="7"/><w:r><w:commentReference w:id="7"/></w:r>${run(' after')}</w:p>`,
    );
    const runs = textRuns(doc);
    expect(runs.map((r) => r.text)).toEqual(['before ', 'inside', ' after']);
    expect(runs[0]!.commentIds).toBeUndefined();
    expect(runs[1]!.commentIds).toEqual(['7']);
    expect(runs[2]!.commentIds).toBeUndefined();
    expect(diag(doc)).toEqual([]);
  });

  it('does not coalesce adjacent runs whose commentIds differ, but coalesces when they match', () => {
    const doc = parseDocxBody(
      `<w:p>${run('a')}${run('b')}<w:commentRangeStart w:id="1"/>${run('c')}${run('d')}<w:commentRangeStart w:id="2"/>${run('e')}<w:commentRangeEnd w:id="1"/>${run('f')}<w:commentRangeEnd w:id="2"/>${run('g')}</w:p>`,
    );
    const runs = textRuns(doc).map((r) => [r.text, r.commentIds]);
    expect(runs).toEqual([
      ['ab', undefined],
      ['cd', ['1']],
      ['e', ['1', '2']],
      ['f', ['2']],
      ['g', undefined],
    ]);
  });

  it('keeps ranges open across paragraphs (multi-paragraph spans)', () => {
    const doc = parseDocxBody(
      `<w:p>${run('one ')}<w:commentRangeStart w:id="3"/>${run('two')}</w:p><w:p>${run('three')}</w:p><w:p>${run('four')}<w:commentRangeEnd w:id="3"/>${run(' five')}</w:p>`,
    );
    const ps = paragraphs(doc).map((p) => p.children.filter((c): c is TextRunNode => c.kind === 'text').map((r) => [r.text, r.commentIds]));
    expect(ps).toEqual([
      [['one ', undefined], ['two', ['3']]],
      [['three', ['3']]],
      [['four', ['3']], [' five', undefined]],
    ]);
  });

  it('handles block-level range markers (siblings of w:p in the body)', () => {
    const doc = parseDocxBody(
      `<w:commentRangeStart w:id="9"/><w:p>${run('covered')}</w:p><w:commentRangeEnd w:id="9"/><w:p>${run('free')}</w:p>`,
    );
    const runs = textRuns(doc);
    expect(runs[0]!.commentIds).toEqual(['9']);
    expect(runs[1]!.commentIds).toBeUndefined();
  });

  it('does not leak an unclosed range into headers or footnotes', () => {
    const doc = parseDocument(
      makeDocx(`<w:p><w:commentRangeStart w:id="5"/>${run('open')}<w:r><w:footnoteReference w:id="1"/></w:r></w:p>`, {
        'word/footnotes.xml': `<?xml version="1.0"?><w:footnotes xmlns:w="${W}"><w:footnote w:id="1"><w:p>${run('note')}</w:p></w:footnote></w:footnotes>`,
        'word/_rels/document.xml.rels': `<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId9" Type="${R}/footnotes" Target="footnotes.xml"/></Relationships>`,
      }),
    ) as FlowDocumentIR;
    const note = Object.values(doc.footnotes)[0]!;
    const noteRun = (note.blocks[0] as ParagraphBlock).children[0] as TextRunNode;
    expect(noteRun.text).toBe('note');
    expect(noteRun.commentIds).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3.2 Tracked moves
// ---------------------------------------------------------------------------

describe('DOCX tracked moves', () => {
  it('maps w:moveTo to an insertion and w:moveFrom to a deletion, silently ignoring range markers', () => {
    const doc = parseDocxBody(
      `<w:p>${run('keep ')}` +
        `<w:moveFromRangeStart w:id="1" w:name="m1" w:author="Ann"/>` +
        `<w:moveFrom w:id="2" w:author="Ann" w:date="2024-01-01T00:00:00Z"><w:r><w:delText xml:space="preserve">moved away </w:delText></w:r></w:moveFrom>` +
        `<w:moveFromRangeEnd w:id="1"/>` +
        `<w:moveToRangeStart w:id="3" w:name="m1" w:author="Ann"/>` +
        `<w:moveTo w:id="4" w:author="Ann" w:date="2024-01-01T00:00:00Z">${run('moved here')}</w:moveTo>` +
        `<w:moveToRangeEnd w:id="3"/></w:p>`,
    );
    const runs = textRuns(doc);
    expect(runs.map((r) => [r.text, r.revision?.kind, r.revision?.author])).toEqual([
      ['keep ', undefined, undefined],
      ['moved away ', 'del', 'Ann'],
      ['moved here', 'ins', 'Ann'],
    ]);
    expect(diag(doc)).toEqual([]);
    const r = computeDocumentIntegrity(doc);
    expect(r.counts.trackedInsertions).toBe(1);
    expect(r.counts.trackedDeletions).toBe(1);
    expect(r.wordCount).toBe(3); // keep + moved here
  });
});

// ---------------------------------------------------------------------------
// 3.3 Ruby
// ---------------------------------------------------------------------------

describe('DOCX ruby annotations', () => {
  it('emits a RubyNode with parsed base runs and plain-text annotation, without diagnostics', () => {
    const doc = parseDocxBody(
      `<w:p><w:r><w:ruby><w:rubyPr><w:rubyAlign w:val="center"/></w:rubyPr><w:rt><w:r><w:t>かん</w:t></w:r><w:r><w:t>じ</w:t></w:r></w:rt><w:rubyBase><w:r><w:rPr><w:b/></w:rPr><w:t>漢</w:t></w:r><w:r><w:t>字</w:t></w:r></w:rubyBase></w:ruby></w:r></w:p>`,
    );
    const ruby = allInlines(doc).find((n): n is RubyNode => n.kind === 'ruby');
    expect(ruby).toBeDefined();
    expect(ruby!.annotation).toBe('かんじ');
    const base = ruby!.base.filter((n): n is TextRunNode => n.kind === 'text');
    expect(base.map((b) => b.text)).toEqual(['漢', '字']);
    expect(base[0]!.style.bold).toBe(true);
    expect(diag(doc)).toEqual([]);
    expect(doc.detectedScripts.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 3.4 gridBefore / gridAfter
// ---------------------------------------------------------------------------

describe('DOCX w:gridBefore / w:gridAfter', () => {
  const tbl =
    `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="1000"/><w:gridCol w:w="2000"/><w:gridCol w:w="3000"/><w:gridCol w:w="4000"/></w:tblGrid>` +
    `<w:tr><w:trPr><w:gridBefore w:val="2"/><w:gridAfter w:val="1"/></w:trPr>` +
    `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/><w:shd w:val="clear" w:fill="FFFF00"/></w:tcPr><w:p>${run('mid')}</w:p></w:tc></w:tr>` +
    `<w:tr><w:tc><w:p>${run('a')}</w:p></w:tc><w:tc><w:p>${run('b')}</w:p></w:tc><w:tc><w:p>${run('c')}</w:p></w:tc><w:tc><w:p>${run('d')}</w:p></w:tc></w:tr>` +
    `</w:tbl><w:p/>`;

  it('inserts leading/trailing spacer cells so later cells keep their grid column', () => {
    const doc = parseDocxBody(tbl);
    const table = flowBlocks(doc).find((b): b is TableBlock => b.kind === 'table')!;
    const row = table.rows[0]!;
    expect(row.cells.map((c) => [c.colSpan, c.rowSpan, c.blocks.length])).toEqual([
      [2, 1, 0],
      [1, 1, 1],
      [1, 1, 0],
    ]);
    expect(row.cells.reduce((n, c) => n + c.colSpan, 0)).toBe(4);
    // The real cell picks up its own shading/width, not the spacer's.
    expect(row.cells[1]!.backgroundColor).toBeDefined();
    expect(row.cells[1]!.widthPt).toBeCloseTo(150, 5);
    expect(row.cells[0]!.backgroundColor).toBeUndefined();
    expect(row.cells[0]!.widthPt).toBeCloseTo(150, 5); // 1000 + 2000 twips
    expect(row.cells[2]!.widthPt).toBeCloseTo(200, 5);
    // Rows without gridBefore/gridAfter are untouched.
    expect(table.rows[1]!.cells).toHaveLength(4);
    expect(diag(doc)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3.5 Decorative VML
// ---------------------------------------------------------------------------

describe('DOCX decorative VML shapes', () => {
  const pictRun = (inner: string): string => `<w:p><w:r><w:pict>${inner}</w:pict></w:r>${run('text')}</w:p>`;

  it('reports decorative-only picts as info, not a content-loss warning', () => {
    const doc = parseDocxBody(
      pictRun(`<v:rect style="width:100pt;height:2pt" fillcolor="black"><v:stroke on="f"/><w10:wrap type="none"/></v:rect><v:line from="0,0" to="100,0"/><v:oval style="width:5pt;height:5pt"/>`),
    );
    expect(diag(doc, 'warning')).toEqual([]);
    const infos = diag(doc, 'info');
    expect(infos).toHaveLength(1);
    expect(infos[0]!.code).toBe('DECORATIVE_VML');
    expect(computeDocumentIntegrity(doc).grade).toBe('verified');
  });

  it('keeps the warning for unrecognized pict content and for picts with a missing image', () => {
    const unknown = parseDocxBody(pictRun(`<v:rect/><v:mystery/>`));
    expect(diag(unknown, 'warning').map((d) => d.code)).toEqual(['UNSUPPORTED_PICT']);
    const empty = parseDocxBody(pictRun(``));
    expect(diag(empty, 'warning').map((d) => d.code)).toEqual(['UNSUPPORTED_PICT']);
    const imagedata = parseDocxBody(pictRun(`<v:shape><v:imagedata/></v:shape>`));
    expect(diag(imagedata, 'warning').map((d) => d.code)).toEqual(['UNSUPPORTED_PICT']);
  });
});

// ---------------------------------------------------------------------------
// 4. ODT native MathML
// ---------------------------------------------------------------------------

const ODF_DECL = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
].join(' ');

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeOdtWithObject(objectContent: string | undefined, frameInner?: string): Uint8Array {
  const frame =
    `<draw:frame text:anchor-type="as-char" svg:width="2cm" svg:height="1cm">` +
    (frameInner ?? `<draw:object xlink:href="./Object 1" xlink:type="simple"/><draw:image xlink:href="./ObjectReplacements/Object 1"/>`) +
    `</draw:frame>`;
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(
      `<?xml version="1.0"?><office:document-content ${ODF_DECL}><office:body><office:text><text:p>Energy ${frame} done</text:p></office:text></office:body></office:document-content>`,
    ),
    'ObjectReplacements/Object 1': PNG_1X1,
  };
  if (objectContent !== undefined) files['Object 1/content.xml'] = strToU8(objectContent);
  return zipSync(files);
}

const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

function odtMath(doc: OfficeDocumentIR): MathNode[] {
  return allInlines(doc).filter((n): n is MathNode => n.kind === 'math');
}

describe('ODT embedded MathML', () => {
  it('turns a formula draw:object into a MathNode and skips the replacement image', () => {
    const doc = parseDocument(
      makeOdtWithObject(
        `<?xml version="1.0"?><math xmlns="${MATHML_NS}"><semantics><mrow><mi>E</mi><mo stretchy="false">=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow><annotation encoding="StarMath 5.0">E = m c^2</annotation></semantics></math>`,
      ),
    );
    const maths = odtMath(doc);
    expect(maths).toHaveLength(1);
    const m = maths[0]!;
    expect(m.display).toBe('inline');
    expect(m.mathml.startsWith(`<math xmlns="${MATHML_NS}"`)).toBe(true);
    expect(m.mathml).toContain('<msup><mi>c</mi><mn>2</mn></msup>');
    expect(m.mathml).toContain('stretchy="false"');
    expect(m.mathml).not.toContain('annotation');
    expect(m.fallbackText).toBe('E = m c^2');
    expect(allInlines(doc).some((n) => n.kind === 'image')).toBe(false);
    expect(Object.keys(doc.assets)).toHaveLength(0);
    expect(diag(doc)).toEqual([]);
    expect(computeDocumentIntegrity(doc).counts.equations).toBe(1);
  });

  it('falls back to concatenated leaf text when there is no annotation', () => {
    const doc = parseDocument(makeOdtWithObject(`<math xmlns="${MATHML_NS}"><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow></math>`));
    expect(odtMath(doc)[0]!.fallbackText).toBe('x + 1');
  });

  it('strips scripts, event handlers, foreign markup and non-allowlisted attributes', () => {
    const evil =
      `<math xmlns="${MATHML_NS}" onload="steal()" xmlns:xlink="http://www.w3.org/1999/xlink">` +
      `<script>alert(1)</script>` +
      `<mrow onclick="evil()" style="x:y" href="javascript:evil()"><mi onclick="evil()" mathvariant="bold">x</mi>` +
      `<mo lspace="1em" onmouseover="evil()">&lt;</mo></mrow>` +
      `<annotation-xml encoding="text/html"><img src="x" onerror="evil()"/></annotation-xml>` +
      `<svg xmlns="http://www.w3.org/2000/svg"><circle/></svg>` +
      `<annotation encoding="x">a &amp; b</annotation>` +
      `</math>`;
    const doc = parseDocument(makeOdtWithObject(evil));
    const m = odtMath(doc)[0]!;
    expect(m.mathml).toBe(
      `<math xmlns="${MATHML_NS}" display="inline"><mrow><mi mathvariant="bold">x</mi><mo lspace="1em">&lt;</mo></mrow></math>`,
    );
    for (const bad of ['script', 'alert', 'onclick', 'onload', 'onmouseover', 'onerror', 'javascript', 'img', 'svg', 'style', 'href', 'annotation']) {
      expect(m.mathml).not.toContain(bad);
    }
    expect(m.fallbackText).toBe('a & b');
  });

  it('keeps reporting non-formula embedded objects as unsupported (info) and keeps the replacement image', () => {
    const doc = parseDocument(
      makeOdtWithObject(`<office:document-content ${ODF_DECL}><office:body/></office:document-content>`),
    );
    expect(odtMath(doc)).toHaveLength(0);
    expect(diag(doc, 'info').map((d) => d.code)).toContain('UNSUPPORTED_DRAWING');
    expect(allInlines(doc).some((n) => n.kind === 'image')).toBe(true);
  });

  it('does not follow external or escaping object hrefs', () => {
    const external = parseDocument(
      makeOdtWithObject(`<math xmlns="${MATHML_NS}"><mi>x</mi></math>`, `<draw:object xlink:href="http://example.org/Object 1"/>`),
    );
    expect(odtMath(external)).toHaveLength(0);
    const escaping = parseDocument(
      makeOdtWithObject(`<math xmlns="${MATHML_NS}"><mi>x</mi></math>`, `<draw:object xlink:href="../../Object 1"/>`),
    );
    expect(odtMath(escaping)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 5. PPTX internal slide jump hyperlinks
// ---------------------------------------------------------------------------

const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';

function slideXml(text: string, linkRid?: string): string {
  const rPr = linkRid === undefined ? '' : `<a:rPr><a:hlinkClick r:id="${linkRid}" action="ppaction://hlinksldjump"/></a:rPr>`;
  return `<?xml version="1.0"?><p:sld xmlns:a="${A_NS}" xmlns:p="${P_NS}" xmlns:r="${R}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r>${rPr}<a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
}

function makePptx(slide1Rels: string): Uint8Array {
  const rels = (inner: string): string => `<?xml version="1.0"?><Relationships xmlns="${REL}">${inner}</Relationships>`;
  return zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(rels(`<Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/>`)),
    'ppt/presentation.xml': strToU8(
      `<?xml version="1.0"?><p:presentation xmlns:p="${P_NS}" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId3"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`,
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      rels(
        `<Relationship Id="rId1" Type="${R}/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide2.xml"/><Relationship Id="rId3" Type="${R}/slide" Target="slides/slide3.xml"/>`,
      ),
    ),
    'ppt/slides/slide1.xml': strToU8(slideXml('go to two', 'rId7')),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(rels(slide1Rels)),
    'ppt/slides/slide2.xml': strToU8(slideXml('second')),
    'ppt/slides/slide3.xml': strToU8(slideXml('third')),
  });
}

describe('PPTX internal slide jump links', () => {
  const firstLink = (doc: OfficeDocumentIR): Extract<InlineNode, { kind: 'hyperlink' }> | undefined =>
    allInlines(doc).find((n): n is Extract<InlineNode, { kind: 'hyperlink' }> => n.kind === 'hyperlink');

  it('maps slide relationships to #odv-slide-N hyperlinks without UNSAFE_HREF', () => {
    const doc = parseDocument(makePptx(`<Relationship Id="rId7" Type="${R}/slide" Target="slide2.xml"/>`));
    const link = firstLink(doc);
    expect(link).toMatchObject({ kind: 'hyperlink', href: '#odv-slide-2', external: false });
    expect(link!.children.map((c) => (c.kind === 'text' ? c.text : ''))).toEqual(['go to two']);
    expect(diag(doc, 'warning')).toEqual([]);
    expect(computeDocumentIntegrity(doc).grade).toBe('verified');
  });

  it('resolves the slide number from presentation order, not from the file name', () => {
    const doc = parseDocument(makePptx(`<Relationship Id="rId7" Type="${R}/slide" Target="../slides/slide3.xml"/>`));
    expect(firstLink(doc)!.href).toBe('#odv-slide-3');
  });

  it('still removes truly unsafe targets with a warning', () => {
    const doc = parseDocument(makePptx(`<Relationship Id="rId7" Type="${R}/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>`));
    expect(firstLink(doc)).toBeUndefined();
    expect(diag(doc, 'warning').map((d) => d.code)).toContain('UNSAFE_HREF');
  });
});

// ---------------------------------------------------------------------------
// 6. Real academic corpus
// ---------------------------------------------------------------------------

describe.skipIf(!existsSync(ACADEMIC_DIR))('academic corpus', () => {
  it('ucl-thesis-template.docx is verified with no content-loss warnings', () => {
    const doc = loadCorpus('ucl-thesis-template.docx');
    const r = computeDocumentIntegrity(doc);
    expect(r.grade).toBe('verified');
    expect(r.warningCount).toBe(0);
    expect(r.errorCount).toBe(0);
    expect(r.irViolationCount).toBe(0);
    expect(r.counts.sections).toBeGreaterThanOrEqual(20);
    expect(r.wordCount).toBeGreaterThan(2000);
    expect(r.readingTimeMinutes).toBeGreaterThanOrEqual(1);
    expect(diag(doc, 'info').map((d) => d.code)).toContain('DECORATIVE_VML');
  });

  it('bme-engineering-thesis.docx is verified with anchored comments and figures', () => {
    const doc = loadCorpus('bme-engineering-thesis.docx');
    const r = computeDocumentIntegrity(doc);
    expect(r.grade).toBe('verified');
    expect(r.warningCount).toBe(0);
    expect(r.counts.comments).toBe(5);
    expect(r.counts.figures).toBeGreaterThanOrEqual(10);
    const anchored = textRuns(doc).filter((t) => t.commentIds !== undefined);
    expect(anchored.length).toBeGreaterThan(0);
    const flow = doc as FlowDocumentIR;
    for (const run of anchored) for (const id of run.commentIds!) expect(flow.comments).toHaveProperty(id);
  });

  it('pandoc-comments.docx attaches commentIds to the commented text', () => {
    const doc = loadCorpus('pandoc-comments.docx');
    const anchored = textRuns(doc).filter((t) => (t.commentIds?.length ?? 0) > 0);
    expect(anchored.length).toBeGreaterThan(0);
    const flow = doc as FlowDocumentIR;
    const referenced = new Set(anchored.flatMap((t) => [...t.commentIds!]));
    for (const id of referenced) expect(flow.comments).toHaveProperty(id);
    expect(computeDocumentIntegrity(doc).counts.comments).toBe(5);
  });

  it('pandoc-track-changes-move.docx yields tracked insertions and deletions without diagnostics', () => {
    const doc = loadCorpus('pandoc-track-changes-move.docx');
    const r = computeDocumentIntegrity(doc);
    expect(r.counts.trackedInsertions).toBeGreaterThanOrEqual(1);
    expect(r.counts.trackedDeletions).toBeGreaterThanOrEqual(1);
    expect(r.warningCount).toBe(0);
    expect(r.grade).toBe('verified');
  });

  it('pandoc-dir-bdo-ruby.docx contains a RubyNode and zero diagnostics', () => {
    const doc = loadCorpus('pandoc-dir-bdo-ruby.docx');
    const rubies = allInlines(doc).filter((n): n is RubyNode => n.kind === 'ruby');
    expect(rubies.length).toBeGreaterThanOrEqual(1);
    for (const ruby of rubies) {
      expect(ruby.base.length).toBeGreaterThan(0);
      expect(ruby.annotation).not.toBe('');
    }
    expect(doc.diagnostics).toEqual([]);
  });

  it('pandoc-table-gridbefore.docx inserts spacer cells for gridBefore', () => {
    const doc = loadCorpus('pandoc-table-gridbefore.docx');
    const table = flowBlocks(doc).find((b): b is TableBlock => b.kind === 'table')!;
    const spacers = table.rows.flatMap((row) => row.cells.filter((c) => c.blocks.length === 0 && c.rowSpan === 1));
    expect(spacers.length).toBeGreaterThan(0);
    for (const spacer of spacers) expect(spacer.colSpan).toBeGreaterThanOrEqual(1);
    // Every row spans the same number of grid columns (spacers fill the offset).
    const widths = new Set(table.rows.map((row) => row.cells.reduce((n, c) => n + c.colSpan, 0)));
    expect(widths.size).toBe(1);
    expect(computeDocumentIntegrity(doc).warningCount).toBe(0);
  });

  it('pandoc-formula.odt renders its formula as a MathNode with no drops', () => {
    const doc = loadCorpus('pandoc-formula.odt');
    const maths = odtMath(doc);
    expect(maths.length).toBeGreaterThanOrEqual(1);
    expect(maths[0]!.mathml).toContain('<math');
    expect(maths[0]!.mathml).not.toContain('annotation');
    expect(maths[0]!.fallbackText).not.toBe('');
    expect(diag(doc, 'warning')).toEqual([]);
    expect(diag(doc, 'info')).toEqual([]);
    expect(computeDocumentIntegrity(doc).counts.equations).toBe(maths.length);
  });

  it('pandoc-lecture-endnotes.pptx has internal #odv-slide-2 links and no warnings', () => {
    const doc = loadCorpus('pandoc-lecture-endnotes.pptx');
    const links = allInlines(doc).filter((n): n is Extract<InlineNode, { kind: 'hyperlink' }> => n.kind === 'hyperlink');
    expect(links.length).toBeGreaterThanOrEqual(1);
    expect(links.some((l) => l.href === '#odv-slide-2' && !l.external)).toBe(true);
    const r = computeDocumentIntegrity(doc);
    expect(r.warningCount).toBe(0);
    expect(doc.diagnostics.some((d) => d.code === 'UNSAFE_HREF')).toBe(false);
    expect(r.grade).toBe('verified');
  });

  it('the whole academic corpus never grades as degraded', () => {
    for (const name of [
      'ucl-thesis-template.docx',
      'bme-engineering-thesis.docx',
      'libreoffice-thesis.odt',
      'pandoc-notes.docx',
      'pandoc-footnote.odt',
      'pandoc-endnote.odt',
      'pandoc-lecture-images.pptx',
      'pandoc-lecture-speaker-notes.pptx',
    ]) {
      const r = computeDocumentIntegrity(loadCorpus(name));
      expect(r.grade, name).not.toBe('degraded');
      expect(r.wordCount, name).toBeGreaterThan(0);
    }
  });
});
