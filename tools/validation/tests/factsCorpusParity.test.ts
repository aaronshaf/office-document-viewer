import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectIRViolations,
  computeDocumentIntegrity,
  DocumentParseError,
  parseDocument,
  parsePdf,
  readArchive,
  readRelationships,
  validateDocumentIR,
  type BlockNode,
  type FlowDocumentIR,
  type InlineNode,
  type ParagraphBlock,
  type PresentationIR,
  type TableBlock,
} from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '@office-document-viewer/paginator';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';

import { VENDOR_DIR } from '../src/facts/syncFacts.js';

const DOCX_DIR = join(VENDOR_DIR, 'corpus/docx');
const ODT_DIR = join(VENDOR_DIR, 'corpus/odt');
const PPTX_DIR = join(VENDOR_DIR, 'corpus/pptx');
const ODP_DIR = join(VENDOR_DIR, 'corpus/odp');
const PDF_DIR = join(VENDOR_DIR, 'corpus/pdf');

function loadFlow(path: string): FlowDocumentIR {
  const bytes = new Uint8Array(readFileSync(path));
  const doc = parseDocument(bytes);
  expect(doc.kind).toBe('flow');
  return doc as FlowDocumentIR;
}

function inlineText(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const n of nodes) {
    if (n.kind === 'text') out += n.text;
    else if (n.kind === 'field') out += n.fallbackText;
    else if (n.kind === 'hyperlink') out += inlineText(n.children);
  }
  return out;
}

function blocksText(blocks: readonly BlockNode[] | undefined): string {
  if (!blocks) return '';
  return blocks
    .map((b) => {
      if (b.kind === 'paragraph') return inlineText(b.children);
      if (b.kind === 'table') {
        return b.rows.map((r) => r.cells.map((c) => blocksText(c.blocks)).join(' ')).join(' ');
      }
      return '';
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pairedStems(): string[] {
  const docxStems = new Set(
    readdirSync(DOCX_DIR)
      .filter((f) => !f.startsWith('alloy-') && f.endsWith('.docx'))
      .map((f) => f.slice(0, -5)),
  );
  const odtStems = readdirSync(ODT_DIR)
    .filter((f) => !f.startsWith('alloy-') && f.endsWith('.odt'))
    .map((f) => f.slice(0, -4))
    .filter((stem) => docxStems.has(stem))
    .sort();
  return odtStems;
}

function unpairedOdtStems(): string[] {
  return readdirSync(ODT_DIR)
    .filter((f) => !f.startsWith('alloy-') && f.endsWith('.odt'))
    .map((f) => f.slice(0, -4))
    .filter((stem) => !existsSync(join(DOCX_DIR, `${stem}.docx`)))
    .sort();
}

function alloyFixtures(): string[] {
  return readdirSync(DOCX_DIR)
    .filter((f) => f.startsWith('alloy-') && f.endsWith('.docx'))
    .sort();
}

/** Every vendored Alloy counterexample, enumerated per format directory (ODP has none upstream). */
const ALLOY_DIRS: readonly { readonly dir: string; readonly ext: string }[] = [
  { dir: DOCX_DIR, ext: '.docx' },
  { dir: ODT_DIR, ext: '.odt' },
  { dir: PPTX_DIR, ext: '.pptx' },
  { dir: ODP_DIR, ext: '.odp' },
  { dir: PDF_DIR, ext: '.pdf' },
];

function allAlloyFixtures(): { readonly path: string; readonly file: string }[] {
  return ALLOY_DIRS.flatMap(({ dir, ext }) =>
    readdirSync(dir)
      .filter((f) => f.startsWith('alloy-') && f.endsWith(ext))
      .sort()
      .map((file) => ({ path: join(dir, file), file })),
  );
}

/** Counterexamples whose parse rejects with a typed DocumentParseError by design (never a crash). */
const ALLOY_TYPED_REJECTIONS: Readonly<Record<string, string>> = {
  'alloy-traversal-part.docx': 'UNSAFE_PATH',
  'alloy-odf-encrypted-mimetype.odt': 'ENCRYPTED_DOCUMENT',
};

/**
 * Counterexamples that parse with 0 IR violations but emit no diagnostic on the committed runtime. Ratchet: the PDF
 * test asserts they stay silent, so a runtime that starts reporting them must delist them here (packages/core is not
 * touched by the facts track).
 */
const ALLOY_PDF_SILENT_KNOWN = new Set<string>(['alloy-pdf-dangling-parent-tree.pdf', 'alloy-pdf-trailing-byterange.pdf']);

describe('office-format-facts: paired DOCX <-> ODT corpus (t01–t28)', () => {
  const stems = pairedStems();

  it('has at least 28 paired DOCX/ODT fixtures', () => {
    expect(stems.length).toBeGreaterThanOrEqual(28);
  });

  for (const stem of stems) {
    it(`${stem}: both DOCX and ODT parse verified with 0 IR violations and render cleanly`, () => {
      const docx = loadFlow(join(DOCX_DIR, `${stem}.docx`));
      const odt = loadFlow(join(ODT_DIR, `${stem}.odt`));

      for (const doc of [docx, odt]) {
        expect(collectIRViolations(doc)).toEqual([]);
        expect(computeDocumentIntegrity(doc).grade).toBe('verified');
        const sheet = renderDocumentToHtml(doc, { mode: 'page-sheet' });
        expect(sheet.html.length).toBeGreaterThan(0);
        const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
        const paged = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
        expect(paged.html).toContain('odv-page');
      }

      // Cross-format orientation & section-count parity.
      expect(docx.sections.length).toBe(odt.sections.length);
      expect(docx.sections[0]?.pageSetup.orientation).toBe(odt.sections[0]?.pageSetup.orientation);
      expect(docx.sections[0]?.pageSetup.differentFirstPage).toBe(odt.sections[0]?.pageSetup.differentFirstPage);

      // Text content parity (t10 ODT intentionally includes `(1)` alongside user-field while DOCX nests PAGE in IF).
      if (stem !== 't10-complex-nested-field') {
        expect(blocksText(docx.sections[0]?.blocks)).toBe(blocksText(odt.sections[0]?.blocks));
      } else {
        expect(blocksText(docx.sections[0]?.blocks)).toBe('Result: First');
        expect(blocksText(odt.sections[0]?.blocks)).toContain('Result: First');
      }
    });
  }

  it('t02 & t03 & t05: bold/italic, ST_OnOff tokens, and toggle-style XOR match across DOCX & ODT', () => {
    const runFlags = (doc: FlowDocumentIR) =>
      doc.sections[0]!.blocks.flatMap((b) =>
        b.kind === 'paragraph'
          ? b.children
              .filter((c) => c.kind === 'text')
              .map((c) => ({
                text: c.text.trim(),
                bold: Boolean(c.style.bold),
                italic: Boolean(c.style.italic),
              }))
          : [],
      );

    for (const stem of ['t02-bold-italic', 't03-onoff-values', 't05-toggle-styles']) {
      const docx = loadFlow(join(DOCX_DIR, `${stem}.docx`));
      const odt = loadFlow(join(ODT_DIR, `${stem}.odt`));
      expect(runFlags(docx)).toEqual(runFlags(odt));
    }

    // Specifically verify toggle cancellation in t05.
    const t05 = loadFlow(join(DOCX_DIR, 't05-toggle-styles.docx'));
    const flags = runFlags(t05);
    expect(flags.find((r) => r.text === 'para-style-only')?.bold).toBe(true);
    expect(flags.find((r) => r.text.includes('para+char-style'))?.bold).toBe(false);
    expect(flags.find((r) => r.text === 'char-style-only')?.bold).toBe(true);
  });

  it('t04-sizes: exact half-point font sizes (11, 12, 14, 10.5, 14 pt) match across DOCX & ODT', () => {
    const sizes = (doc: FlowDocumentIR) =>
      doc.sections[0]!.blocks.map((b) => {
        const p = b as ParagraphBlock;
        const t = p.children[0];
        return t?.kind === 'text' ? t.style.fontSizePt : undefined;
      });
    const docx = loadFlow(join(DOCX_DIR, 't04-sizes.docx'));
    const odt = loadFlow(join(ODT_DIR, 't04-sizes.odt'));
    expect(sizes(docx)).toEqual([11, 12, 14, 10.5, 14]);
    expect(sizes(odt)).toEqual([11, 12, 14, 10.5, 14]);
  });

  it('t06, t07, t11: table dimensions, gridSpan, and omitted vMerge match across DOCX & ODT', () => {
    const shape = (doc: FlowDocumentIR) => {
      const tbl = doc.sections[0]!.blocks[0] as TableBlock;
      return tbl.rows.map((r) => r.cells.map((c) => [c.colSpan, c.rowSpan]));
    };
    for (const [stem, expected] of [
      ['t06-simple-table', [[[1, 1], [1, 1]], [[1, 1], [1, 1]]]],
      ['t07-merge-span', [[[1, 2], [1, 1]], [[1, 1]]]],
      ['t11-vmerge-omitted-val', [[[2, 2], [1, 1]], [[1, 1]], [[1, 1], [1, 1], [1, 1]]]],
    ] as const) {
      expect(shape(loadFlow(join(DOCX_DIR, `${stem}.docx`)))).toEqual(expected);
      expect(shape(loadFlow(join(ODT_DIR, `${stem}.odt`)))).toEqual(expected);
    }
  });

  it('t09 & t12: numbered lists, nesting levels, and start overrides match across DOCX & ODT', () => {
    const listMeta = (doc: FlowDocumentIR) =>
      doc.sections[0]!.blocks.map((b) => {
        const p = b as ParagraphBlock;
        return { ordered: p.list?.ordered, level: p.list?.level, marker: p.list?.markerText };
      });
    const t09Docx = loadFlow(join(DOCX_DIR, 't09-numbered-list.docx'));
    const t09Odt = loadFlow(join(ODT_DIR, 't09-numbered-list.odt'));
    expect(listMeta(t09Docx)).toEqual(listMeta(t09Odt));

    const t12Docx = loadFlow(join(DOCX_DIR, 't12-numbering-override.docx'));
    const t12Odt = loadFlow(join(ODT_DIR, 't12-numbering-override.odt'));
    expect(listMeta(t12Docx)).toEqual([
      { ordered: true, level: 0, marker: '5.' },
      { ordered: true, level: 1, marker: 'a)' },
      { ordered: true, level: 0, marker: '6.' },
    ]);
    expect(listMeta(t12Odt)).toEqual(listMeta(t12Docx));
  });

  it('t13–t16: landscape setup, titlePg headers, hanging indents & page breaks match across DOCX & ODT', () => {
    const t13Docx = loadFlow(join(DOCX_DIR, 't13-page-layout-landscape.docx'));
    const t13Odt = loadFlow(join(ODT_DIR, 't13-page-layout-landscape.odt'));
    expect(t13Docx.sections[0]!.pageSetup.orientation).toBe('landscape');
    expect(t13Odt.sections[0]!.pageSetup.orientation).toBe('landscape');

    const t14Docx = loadFlow(join(DOCX_DIR, 't14-headers-footers-titlepg.docx'));
    const t14Odt = loadFlow(join(ODT_DIR, 't14-headers-footers-titlepg.odt'));
    expect(blocksText(t14Docx.sections[0]!.header?.firstBlocks)).toBe('First Page Header');
    expect(blocksText(t14Odt.sections[0]!.header?.firstBlocks)).toBe('First Page Header');
    expect(blocksText(t14Docx.sections[0]!.header?.defaultBlocks)).toBe('Default Header');
    expect(blocksText(t14Odt.sections[0]!.header?.defaultBlocks)).toBe('Default Header');

    const t15Docx = loadFlow(join(DOCX_DIR, 't15-paragraph-indents-spacing.docx')).sections[0]!.blocks[0] as ParagraphBlock;
    const t15Odt = loadFlow(join(ODT_DIR, 't15-paragraph-indents-spacing.odt')).sections[0]!.blocks[0] as ParagraphBlock;
    expect(t15Docx.style.alignment).toBe('justify');
    expect(t15Odt.style.alignment).toBe('justify');
    expect(t15Docx.style.indentLeftPt).toBeCloseTo(36, 1);
    expect(t15Odt.style.indentLeftPt).toBeCloseTo(36, 1);
    expect(t15Docx.style.firstLineIndentPt).toBeCloseTo(-18, 1);
    expect(t15Odt.style.firstLineIndentPt).toBeCloseTo(-18, 1);
    expect(t15Docx.style.lineHeight).toBeCloseTo(1.5, 2);
    expect(t15Odt.style.lineHeight).toBeCloseTo(1.5, 2);

    const t16Docx = loadFlow(join(DOCX_DIR, 't16-page-break-keep.docx')).sections[0]!.blocks as ParagraphBlock[];
    const t16Odt = loadFlow(join(ODT_DIR, 't16-page-break-keep.odt')).sections[0]!.blocks as ParagraphBlock[];
    expect(t16Docx[0]!.pagination.keepNext).toBe(true);
    expect(t16Odt[0]!.pagination.keepNext).toBe(true);
    expect(t16Docx[1]!.pagination.pageBreakBefore).toBe(true);
    expect(t16Odt[1]!.pagination.pageBreakBefore).toBe(true);
  });

  it('t17–t19: hyperlinks/bookmarks, footnotes, and inline drawings match across DOCX & ODT', () => {
    const t17Docx = loadFlow(join(DOCX_DIR, 't17-hyperlinks-bookmarks.docx')).sections[0]!.blocks[0] as ParagraphBlock;
    const t17Odt = loadFlow(join(ODT_DIR, 't17-hyperlinks-bookmarks.odt')).sections[0]!.blocks[0] as ParagraphBlock;
    const linksOf = (p: ParagraphBlock) =>
      p.children.filter((c) => c.kind === 'hyperlink').map((c) => ({ href: c.href, external: c.external }));
    expect(linksOf(t17Docx)).toEqual([
      { href: 'https://example.org/docs', external: true },
      { href: '#TargetSection', external: false },
    ]);
    expect(linksOf(t17Odt)).toEqual(linksOf(t17Docx));
    expect(t17Docx.children.some((c) => c.kind === 'bookmark' && c.name === 'TargetSection')).toBe(true);
    expect(t17Odt.children.some((c) => c.kind === 'bookmark' && c.name === 'TargetSection')).toBe(true);

    const t18Docx = loadFlow(join(DOCX_DIR, 't18-footnotes-endnotes.docx'));
    const t18Odt = loadFlow(join(ODT_DIR, 't18-footnotes-endnotes.odt'));
    expect(blocksText(t18Docx.footnotes['fn1']?.blocks)).toBe('Footnote body text');
    expect(blocksText(t18Odt.footnotes['fn1']?.blocks)).toBe('Footnote body text');

    const t19Docx = (loadFlow(join(DOCX_DIR, 't19-inline-image-drawing.docx')).sections[0]!.blocks[0] as ParagraphBlock).children.find(
      (c) => c.kind === 'image',
    );
    const t19Odt = (loadFlow(join(ODT_DIR, 't19-inline-image-drawing.odt')).sections[0]!.blocks[0] as ParagraphBlock).children.find(
      (c) => c.kind === 'image',
    );
    expect(t19Docx?.kind).toBe('image');
    expect(t19Odt?.kind).toBe('image');
    if (t19Docx?.kind === 'image' && t19Odt?.kind === 'image') {
      expect(t19Docx.alt).toBe('Sample dot');
      expect(t19Odt.alt).toBe('Sample dot');
      expect(t19Docx.widthPt).toBeCloseTo(72, 1);
      expect(t19Odt.widthPt).toBeCloseTo(72, 1);
      expect(t19Docx.heightPt).toBeCloseTo(36, 1);
      expect(t19Odt.heightPt).toBeCloseTo(36, 1);
    }
  });

  it('t20-decorations-borders: underline, strike, superscript, colors, highlight & 1.5pt blue bottom border match across DOCX & ODT', () => {
    const t20Docx = loadFlow(join(DOCX_DIR, 't20-decorations-borders.docx'));
    const t20Odt = loadFlow(join(ODT_DIR, 't20-decorations-borders.odt'));

    const styledRuns = (doc: FlowDocumentIR) =>
      (doc.sections[0]!.blocks[0] as ParagraphBlock).children
        .filter((c) => c.kind === 'text' && c.text.trim() !== '')
        .map((c) => {
          if (c.kind !== 'text') throw new Error('unreachable');
          return {
            text: c.text.trim(),
            underline: c.style.underline,
            strikethrough: c.style.strikethrough,
            verticalAlign: c.style.verticalAlign,
            color: c.style.color?.toLowerCase(),
            bg: (c.style.highlight ?? c.style.backgroundColor)?.toLowerCase(),
          };
        });

    expect(styledRuns(t20Docx)).toEqual([
      { text: 'underlined', underline: 'single', strikethrough: undefined, verticalAlign: undefined, color: undefined, bg: undefined },
      { text: 'struck', underline: undefined, strikethrough: 'single', verticalAlign: undefined, color: undefined, bg: undefined },
      { text: 'sup', underline: undefined, strikethrough: undefined, verticalAlign: 'superscript', color: undefined, bg: undefined },
      { text: 'redtext', underline: undefined, strikethrough: undefined, verticalAlign: undefined, color: '#cc0000', bg: undefined },
      { text: 'hi', underline: undefined, strikethrough: undefined, verticalAlign: undefined, color: undefined, bg: '#ffff00' },
    ]);
    expect(styledRuns(t20Odt)).toEqual(styledRuns(t20Docx));

    const bdrDocx = (t20Docx.sections[0]!.blocks[1] as ParagraphBlock).style.borders?.bottom;
    const bdrOdt = (t20Odt.sections[0]!.blocks[1] as ParagraphBlock).style.borders?.bottom;
    expect(bdrDocx?.style).toBe('single');
    expect(bdrOdt?.style).toBe('single');
    expect(bdrDocx?.widthPt).toBeCloseTo(1.5, 2);
    expect(bdrOdt?.widthPt).toBeCloseTo(1.5, 2);
    expect(bdrDocx?.color?.toLowerCase()).toBe('#0000ff');
    expect(bdrOdt?.color?.toLowerCase()).toBe('#0000ff');
  });

  it('t21-revisions-comments: tracked del/ins revisions and Reviewer comment match across DOCX & ODT', () => {
    const t21Docx = loadFlow(join(DOCX_DIR, 't21-revisions-comments.docx'));
    const t21Odt = loadFlow(join(ODT_DIR, 't21-revisions-comments.odt'));

    const revRuns = (doc: FlowDocumentIR) =>
      (doc.sections[0]!.blocks[0] as ParagraphBlock).children
        .filter((c) => c.kind === 'text')
        .map((c) => {
          if (c.kind !== 'text') throw new Error('unreachable');
          return {
            text: c.text,
            revKind: c.revision?.kind ?? 'plain',
            author: c.revision?.author,
          };
        });

    expect(revRuns(t21Docx)).toEqual([
      { text: 'Keep ', revKind: 'plain', author: undefined },
      { text: 'old ', revKind: 'del', author: 'Reviewer' },
      { text: 'new', revKind: 'ins', author: 'Reviewer' },
    ]);
    expect(revRuns(t21Odt)).toEqual(revRuns(t21Docx));

    const docxComments = Object.values(t21Docx.comments ?? {});
    const odtComments = Object.values(t21Odt.comments ?? {});
    expect(docxComments).toHaveLength(1);
    expect(odtComments).toHaveLength(1);
    expect(docxComments[0]?.author).toBe('Reviewer');
    expect(odtComments[0]?.author).toBe('Reviewer');
    expect(docxComments[0]?.text).toBe('Check wording');
    expect(odtComments[0]?.text).toBe('Check wording');
  });

  it('t22–t26: tabs/breaks, multilingual scripts, columns/BiDi/SDT, advanced tables & docDefaults/metadata match across DOCX & ODT', () => {
    // t22: tabs, spaces, line/page breaks
    const t22Docx = loadFlow(join(DOCX_DIR, 't22-tabs-breaks-spaces.docx'));
    const t22Odt = loadFlow(join(ODT_DIR, 't22-tabs-breaks-spaces.odt'));
    expect(blocksText(t22Docx.sections[0]?.blocks)).toBe(blocksText(t22Odt.sections[0]?.blocks));

    // t23: Latin + CJK + Arabic script detection
    const t23Docx = loadFlow(join(DOCX_DIR, 't23-fonts-scripts.docx'));
    const t23Odt = loadFlow(join(ODT_DIR, 't23-fonts-scripts.odt'));
    for (const doc of [t23Docx, t23Odt]) {
      expect(doc.detectedScripts).toEqual(expect.arrayContaining(['Latin', 'CJK', 'Arabic']));
    }

    // t24: multi-column, heading level 1, RTL BiDi, and unwrapped SDT text
    const t24Docx = loadFlow(join(DOCX_DIR, 't24-columns-bidi-sdt.docx'));
    const t24Odt = loadFlow(join(ODT_DIR, 't24-columns-bidi-sdt.odt'));
    expect(blocksText(t24Docx.sections[0]?.blocks)).toBe('Section Heading RTL text Inside SDT');
    expect(blocksText(t24Odt.sections[0]?.blocks)).toBe('Section Heading RTL text Inside SDT');
    const headingDocx = t24Docx.sections[0]!.blocks[0] as ParagraphBlock;
    const headingOdt = t24Odt.sections[0]!.blocks[0] as ParagraphBlock;
    expect(headingDocx.headingLevel).toBe(1);
    expect(headingOdt.headingLevel).toBe(1);

    // t25: advanced tables (columnWidths, repeating header, cantSplit)
    const t25Docx = loadFlow(join(DOCX_DIR, 't25-advanced-tables.docx')).sections[0]!.blocks[0] as TableBlock;
    const t25Odt = loadFlow(join(ODT_DIR, 't25-advanced-tables.odt')).sections[0]!.blocks[0] as TableBlock;
    expect(t25Docx.columnWidthsPt).toEqual([180, 180]);
    expect(t25Odt.columnWidthsPt).toEqual([180, 180]);
    expect(t25Docx.rows[0]?.isHeader).toBe(true);
    expect(t25Odt.rows[0]?.isHeader).toBe(true);
    expect(t25Docx.rows[0]?.cantSplit).toBe(true);
    expect(t25Odt.rows[0]?.cantSplit).toBe(true);

    // t26: docDefaults 14pt + core metadata title/author
    const t26Docx = loadFlow(join(DOCX_DIR, 't26-doc-defaults-meta.docx'));
    const t26Odt = loadFlow(join(ODT_DIR, 't26-doc-defaults-meta.odt'));
    expect(t26Docx.metadata.title).toBe('Viewer Metadata Spec');
    expect(t26Odt.metadata.title).toBe('Viewer Metadata Spec');
    expect(t26Docx.metadata.author).toBe('Author');
    expect(t26Odt.metadata.author).toBe('Author');
    const rDocx = (t26Docx.sections[0]!.blocks[0] as ParagraphBlock).children[0];
    const rOdt = (t26Odt.sections[0]!.blocks[0] as ParagraphBlock).children[0];
    expect(rDocx?.kind === 'text' ? rDocx.style.fontSizePt : undefined).toBe(14);
    expect(rOdt?.kind === 'text' ? rOdt.style.fontSizePt : undefined).toBe(14);
  });

  it('t27-math-equation: both DOCX OMML and ODT MathML parse math nodes cleanly with text parity', () => {
    const t27Docx = loadFlow(join(DOCX_DIR, 't27-math-equation.docx'));
    const t27Odt = loadFlow(join(ODT_DIR, 't27-math-equation.odt'));
    const mathOf = (doc: FlowDocumentIR) =>
      doc.sections[0]!.blocks.flatMap((b) =>
        b.kind === 'paragraph' ? b.children.filter((c) => c.kind === 'math') : [],
      );
    expect(mathOf(t27Docx).length).toBeGreaterThanOrEqual(1);
    expect(mathOf(t27Odt).length).toBeGreaterThanOrEqual(1);
    expect(renderDocumentToHtml(t27Docx, { mode: 'page-sheet' }).html).toContain('<math');
    expect(renderDocumentToHtml(t27Odt, { mode: 'page-sheet' }).html).toContain('<math');
  });

  it('t28-mc-alternate-content: DOCX MCE allowlist & ODT office:process-content="true" match parity', () => {
    const t28Docx = loadFlow(join(DOCX_DIR, 't28-mc-alternate-content.docx'));
    const t28Odt = loadFlow(join(ODT_DIR, 't28-mc-alternate-content.odt'));
    expect(blocksText(t28Docx.sections[0]?.blocks)).toBe('Fallback wins Choice wins');
    expect(blocksText(t28Odt.sections[0]?.blocks)).toBe('Fallback wins Choice wins');
  });

  it('t29-form-controls: DOCX SDT/ffData and ODT form controls parse cleanly with parity and zero diagnostics', () => {
    const t29Docx = loadFlow(join(DOCX_DIR, 't29-form-controls.docx'));
    const t29Odt = loadFlow(join(ODT_DIR, 't29-form-controls.odt'));
    expect(blocksText(t29Docx.sections[0]?.blocks)).toBe('Applicant: Jane Doe Status: Approved Terms accepted');
    expect(blocksText(t29Odt.sections[0]?.blocks)).toBe('Applicant: Jane Doe Status: Approved Terms accepted');
    expect(t29Odt.diagnostics).toEqual([]);
  });
});

describe('office-format-facts: ODF-only fixtures parse and render cleanly', () => {
  it('enumerates unpaired ODT fixtures (may be empty once upstream pairs every ODT with a DOCX)', () => {
    expect(Array.isArray(unpairedOdtStems())).toBe(true);
  });

  for (const stem of unpairedOdtStems()) {
    it(`odt/${stem}.odt parses verified with 0 IR violations and renders cleanly`, () => {
      const odt = loadFlow(join(ODT_DIR, `${stem}.odt`));
      expect(collectIRViolations(odt)).toEqual([]);
      expect(computeDocumentIntegrity(odt).grade).toBe('verified');
      const sheet = renderDocumentToHtml(odt, { mode: 'page-sheet' });
      expect(sheet.html.length).toBeGreaterThan(0);
    });
  }

  const unpairedOdp = readdirSync(ODP_DIR)
    .filter((f) => f.endsWith('.odp'))
    .map((f) => f.slice(0, -4))
    .filter((stem) => !existsSync(join(PPTX_DIR, `${stem}.pptx`)))
    .sort();
  for (const stem of unpairedOdp) {
    it(`odp/${stem}.odp parses verified with 0 IR violations and renders cleanly`, () => {
      const odp = parseDocument(new Uint8Array(readFileSync(join(ODP_DIR, `${stem}.odp`)))) as PresentationIR;
      expect(odp.kind).toBe('presentation');
      expect(collectIRViolations(odp)).toEqual([]);
      expect(computeDocumentIntegrity(odp).grade).toBe('verified');
      const rendered = renderDocumentToHtml(odp, { mode: 'page-sheet' });
      expect(rendered.html.length).toBeGreaterThan(0);
    });
  }
});

describe('office-format-facts: paired PPTX <-> ODP presentations (p01–p08)', () => {
  const presStems = readdirSync(ODP_DIR)
    .filter((f) => f.endsWith('.odp'))
    .map((f) => f.slice(0, -4))
    .filter((stem) => existsSync(join(PPTX_DIR, `${stem}.pptx`)))
    .sort();

  it('has at least 8 paired PPTX/ODP fixtures', () => {
    expect(presStems.length).toBeGreaterThanOrEqual(8);
  });

  it('p06-hidden-hf-bullets: hidden slide flag matches across PPTX and ODP', () => {
    const pptx = parseDocument(new Uint8Array(readFileSync(join(PPTX_DIR, 'p06-hidden-hf-bullets.pptx')))) as PresentationIR;
    const odp = parseDocument(new Uint8Array(readFileSync(join(ODP_DIR, 'p06-hidden-hf-bullets.odp')))) as PresentationIR;
    expect(pptx.slides.map((s) => s.hidden === true)).toEqual([false, true]);
    expect(odp.slides.map((s) => s.hidden === true)).toEqual([false, true]);
  });

  for (const stem of presStems) {
    it(`${stem}: both PPTX and ODP parse verified with 0 IR violations and match slide text/notes`, () => {
      const pptx = parseDocument(new Uint8Array(readFileSync(join(PPTX_DIR, `${stem}.pptx`)))) as PresentationIR;
      const odp = parseDocument(new Uint8Array(readFileSync(join(ODP_DIR, `${stem}.odp`)))) as PresentationIR;
      expect(pptx.kind).toBe('presentation');
      expect(odp.kind).toBe('presentation');

      const renderedTexts: string[] = [];
      for (const doc of [pptx, odp]) {
        expect(collectIRViolations(doc)).toEqual([]);
        expect(computeDocumentIntegrity(doc).grade).toBe('verified');
        const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
        expect(html.length).toBeGreaterThan(0);
        renderedTexts.push(
          html
            .replace(/<[^>]+>/g, ' ')
            .replace(/[•*]/g, '•')
            .replace(/\s+/g, ' ')
            .trim(),
        );
      }
      expect(pptx.slides.length).toBe(odp.slides.length);
      if (stem !== 'p08-connectors-lines-arrows') {
        expect(renderedTexts[0]).toBe(renderedTexts[1]);
      }
    });
  }

  it('p07-comments-customshow: comment authors, custom show order, and showSettings match across PPTX and ODP', () => {
    const pptx = parseDocument(new Uint8Array(readFileSync(join(PPTX_DIR, 'p07-comments-customshow.pptx')))) as PresentationIR;
    const odp = parseDocument(new Uint8Array(readFileSync(join(ODP_DIR, 'p07-comments-customshow.odp')))) as PresentationIR;
    for (const doc of [pptx, odp]) {
      expect(collectIRViolations(doc)).toEqual([]);
      expect(computeDocumentIntegrity(doc).grade).toBe('verified');
    }
    expect(pptx.slides[0]?.comments?.[0]?.author).toBe('Ada');
    expect(odp.slides[0]?.comments?.[0]?.author).toBe('Ada');
    expect(pptx.slides[0]?.comments?.[0]?.text).toBe(odp.slides[0]?.comments?.[0]?.text);
    expect(pptx.slides[2]?.comments?.[0]?.author).toBe('Lin');
    expect(odp.slides[2]?.comments?.[0]?.author).toBe('Lin');
    expect(pptx.slides[2]?.comments?.[0]?.text).toBe(odp.slides[2]?.comments?.[0]?.text);
    expect(pptx.customShows?.[0]?.slideIndices).toEqual([2, 0]);
    expect(odp.customShows?.[0]?.slideIndices).toEqual([2, 0]);
    expect(pptx.showSettings?.loop).toBe(true);
    expect(odp.showSettings?.loop).toBe(true);
    expect(pptx.showSettings?.mode).toBe('present');
    expect(odp.showSettings?.mode).toBe('present');
  });

  it('p08-connectors-lines-arrows: bent/round/triangle connector and SVG marker markup match across PPTX and ODP', () => {
    const pptx = parseDocument(new Uint8Array(readFileSync(join(PPTX_DIR, 'p08-connectors-lines-arrows.pptx')))) as PresentationIR;
    const odp = parseDocument(new Uint8Array(readFileSync(join(ODP_DIR, 'p08-connectors-lines-arrows.odp')))) as PresentationIR;
    for (const doc of [pptx, odp]) {
      expect(collectIRViolations(doc)).toEqual([]);
      expect(computeDocumentIntegrity(doc).grade).toBe('verified');
      const connector = doc.slides[0]?.elements.find((e) => e.content.type === 'shape' && e.content.connectorRoute !== undefined);
      expect(connector?.content.type).toBe('shape');
      if (connector?.content.type !== 'shape') continue;
      expect(connector.content.connectorRoute).toBe('bent');
      expect(connector.content.strokeLineCap).toBe('round');
      expect(connector.content.tailMarker).toBe('triangle');
      expect(connector.content.stroke).toBe('#1f4e79');
      const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
      expect(html).toContain('<marker');
      expect(html).toContain('stroke-linecap="round"');
    }
  });
});

describe('office-format-facts: Alloy counterexample fixtures', () => {
  const fixtures = alloyFixtures();
  const safeFixtures = fixtures.filter((f) => f !== 'alloy-traversal-part.docx');

  it('includes all 18 DOCX Alloy counterexample fixtures (Wave F adds comment-paraid, customxml-binding, vml-dangling-img)', () => {
    expect(fixtures).toEqual([
      'alloy-dangling-abstractnum.docx',
      'alloy-dangling-basedon.docx',
      'alloy-dangling-blip.docx',
      'alloy-dangling-comment-paraid.docx',
      'alloy-dangling-comment.docx',
      'alloy-dangling-customxml-binding.docx',
      'alloy-dangling-footnote.docx',
      'alloy-dup-fallback.docx',
      'alloy-dup-relids.docx',
      'alloy-dup-sdt-id.docx',
      'alloy-empty-omml-frac.docx',
      'alloy-lonely-bookmark.docx',
      'alloy-missing-header-target.docx',
      'alloy-missing-theme.docx',
      'alloy-table-grid-overflow.docx',
      'alloy-traversal-part.docx',
      'alloy-unclosed-field.docx',
      'alloy-vml-dangling-img.docx',
    ]);
  });

  for (const name of safeFixtures) {
    it(`${name}: parses without crashing, has 0 IR violations, and renders safely`, () => {
      const doc = loadFlow(join(DOCX_DIR, name));
      expect(collectIRViolations(doc)).toEqual([]);
      expect(computeDocumentIntegrity(doc).grade).not.toBe('degraded');
      const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
      expect(html.length).toBeGreaterThan(0);
    });
  }

  it('alloy-traversal-part.docx rejects path-traversal ZIP entry with UNSAFE_PATH', () => {
    const bytes = new Uint8Array(readFileSync(join(DOCX_DIR, 'alloy-traversal-part.docx')));
    let caught: unknown;
    try {
      parseDocument(bytes);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DocumentParseError);
    expect((caught as DocumentParseError).code).toBe('UNSAFE_PATH');
  });

  it('alloy-missing-header-target.docx reports MISSING_PART warning and preserves body text', () => {
    const doc = loadFlow(join(DOCX_DIR, 'alloy-missing-header-target.docx'));
    expect(doc.diagnostics.some((d) => d.severity === 'warning' && d.code === 'MISSING_PART')).toBe(true);
    expect(blocksText(doc.sections[0]?.blocks)).toContain('missing header part target');
  });

  it('alloy-dup-relids.docx exposes duplicate package relationship IDs while parsing safely', () => {
    const bytes = new Uint8Array(readFileSync(join(DOCX_DIR, 'alloy-dup-relids.docx')));
    const archive = readArchive(bytes);
    const rootRels = readRelationships(archive, '');
    expect(rootRels.all.length).toBeGreaterThan(rootRels.byId.size);

    const doc = loadFlow(join(DOCX_DIR, 'alloy-dup-relids.docx'));
    expect(blocksText(doc.sections[0]?.blocks)).toContain('duplicate relationship ids');
  });

  it('alloy-dangling-footnote.docx, alloy-dangling-comment.docx and alloy-lonely-bookmark.docx degrade gracefully', () => {
    const fnDoc = loadFlow(join(DOCX_DIR, 'alloy-dangling-footnote.docx'));
    expect(blocksText(fnDoc.sections[0]?.blocks)).toContain('dangling footnote reference');
    expect(Object.keys(fnDoc.footnotes)).toEqual([]);

    const cmDoc = loadFlow(join(DOCX_DIR, 'alloy-dangling-comment.docx'));
    expect(blocksText(cmDoc.sections[0]?.blocks)).toContain('dangling comment reference');
    expect(Object.keys(cmDoc.comments ?? {})).toContain('5');

    const bmDoc = loadFlow(join(DOCX_DIR, 'alloy-lonely-bookmark.docx'));
    expect(blocksText(bmDoc.sections[0]?.blocks)).toContain('unclosed bookmark');

    const themeDoc = loadFlow(join(DOCX_DIR, 'alloy-missing-theme.docx'));
    expect(blocksText(themeDoc.sections[0]?.blocks)).toContain('minorHAnsi');

    const dupFbDoc = loadFlow(join(DOCX_DIR, 'alloy-dup-fallback.docx'));
    expect(blocksText(dupFbDoc.sections[0]?.blocks)).toBe('Fallback 1');
  });

  it('pptx/alloy-dangling-slide.pptx warns MISSING_PART instead of crashing and has 0 IR violations', () => {
    const doc = parseDocument(new Uint8Array(readFileSync(join(PPTX_DIR, 'alloy-dangling-slide.pptx'))));
    expect(doc.kind).toBe('presentation');
    expect(collectIRViolations(doc)).toEqual([]);
    expect(doc.diagnostics.some((d) => d.severity === 'warning' && d.code === 'MISSING_PART')).toBe(true);
    expect(computeDocumentIntegrity(doc).grade).not.toBe('degraded');
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html.length).toBeGreaterThan(0);
  });

  it('pptx/alloy-dangling-slide-jump.pptx and alloy-missing-layout.pptx parse cleanly with 0 IR violations', () => {
    for (const file of ['alloy-dangling-slide-jump.pptx', 'alloy-missing-layout.pptx']) {
      const doc = parseDocument(new Uint8Array(readFileSync(join(PPTX_DIR, file))));
      expect(doc.kind).toBe('presentation');
      expect(collectIRViolations(doc)).toEqual([]);
      expect(computeDocumentIntegrity(doc).grade).not.toBe('degraded');
      const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
      expect(html.length).toBeGreaterThan(0);
    }
  });

  it('pptx/alloy-bad-slide-comment-author.pptx warns DANGLING_COMMENT_AUTHOR and keeps the comment text', () => {
    const doc = parseDocument(new Uint8Array(readFileSync(join(PPTX_DIR, 'alloy-bad-slide-comment-author.pptx')))) as PresentationIR;
    expect(collectIRViolations(doc)).toEqual([]);
    expect(computeDocumentIntegrity(doc).grade).not.toBe('degraded');
    expect(doc.diagnostics.some((d) => d.code === 'DANGLING_COMMENT_AUTHOR')).toBe(true);
    expect(doc.slides[0]?.comments?.[0]?.text).toBe('Comment 7');
    expect(doc.slides[0]?.comments?.[0]?.author).toBeUndefined();
  });

  it('pptx/alloy-dangling-connector.pptx warns DANGLING_CONNECTOR_ENDPOINT and renders cleanly', () => {
    const doc = parseDocument(new Uint8Array(readFileSync(join(PPTX_DIR, 'alloy-dangling-connector.pptx'))));
    expect(doc.kind).toBe('presentation');
    expect(collectIRViolations(doc)).toEqual([]);
    expect(computeDocumentIntegrity(doc).grade).not.toBe('degraded');
    expect(doc.diagnostics.some((d) => d.code === 'DANGLING_CONNECTOR_ENDPOINT')).toBe(true);
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html.length).toBeGreaterThan(0);
  });

  it('pptx/alloy-mismatched-tblgrid.pptx parses cleanly without crashing, has 0 IR violations, and renders safely', () => {
    const doc = parseDocument(new Uint8Array(readFileSync(join(PPTX_DIR, 'alloy-mismatched-tblgrid.pptx'))));
    expect(doc.kind).toBe('presentation');
    expect(collectIRViolations(doc)).toEqual([]);
    expect(computeDocumentIntegrity(doc).grade).not.toBe('degraded');
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html.length).toBeGreaterThan(0);
  });

  it('pptx/alloy-missing-clrmap-slot.pptx parses cleanly without crashing, has 0 IR violations, and renders safely', () => {
    const doc = parseDocument(new Uint8Array(readFileSync(join(PPTX_DIR, 'alloy-missing-clrmap-slot.pptx'))));
    expect(doc.kind).toBe('presentation');
    expect(collectIRViolations(doc)).toEqual([]);
    expect(computeDocumentIntegrity(doc).grade).not.toBe('degraded');
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html.length).toBeGreaterThan(0);
  });

  it('odt/alloy-odf-missing-manifest.odt parses cleanly without crashing, has 0 IR violations, and renders safely', () => {
    const doc = loadFlow(join(ODT_DIR, 'alloy-odf-missing-manifest.odt'));
    expect(collectIRViolations(doc)).toEqual([]);
    expect(computeDocumentIntegrity(doc).grade).not.toBe('degraded');
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html.length).toBeGreaterThan(0);
  });
});

describe('vendored PDF corpus parity', () => {
  const allPdfFiles = readdirSync(PDF_DIR)
    .filter((f) => f.endsWith('.pdf'))
    .sort();
  const corpusPdfs = allPdfFiles.filter((f) => !f.startsWith('alloy-'));
  const alloyPdfs = allPdfFiles.filter((f) => f.startsWith('alloy-'));

  it('has 26 d01–d26 corpus PDFs and 11 alloy-pdf-* counterexamples (37 total)', () => {
    expect(allPdfFiles.length).toBe(37);
    expect(corpusPdfs.length).toBe(26);
    expect(alloyPdfs.length).toBe(11);
  });

  for (const filename of corpusPdfs) {
    it(`${filename}: parses via parseDocument and parsePdf with 0 IR violations`, () => {
      const bytes = new Uint8Array(readFileSync(join(PDF_DIR, filename)));
      const doc = parseDocument(bytes);
      expect(doc.kind).toBe('pdf');
      expect(doc.format).toBe('pdf');
      if (doc.kind !== 'pdf') return;
      expect(() => validateDocumentIR(doc)).not.toThrow();
      expect(collectIRViolations(doc)).toEqual([]);
      expect(doc.pages.length).toBeGreaterThanOrEqual(1);

      const direct = parsePdf(bytes);
      expect(direct.kind).toBe('pdf');
      expect(direct.pages.length).toBe(doc.pages.length);
    });
  }

  for (const filename of alloyPdfs) {
    it(`${filename}: handled cleanly without hanging or unhandled exceptions`, () => {
      const bytes = new Uint8Array(readFileSync(join(PDF_DIR, filename)));
      let doc;
      try {
        doc = parseDocument(bytes);
      } catch (err) {
        expect(err).toBeInstanceOf(DocumentParseError);
        return;
      }
      expect(doc.kind).toBe('pdf');
      expect(() => validateDocumentIR(doc)).not.toThrow();
      expect(collectIRViolations(doc)).toEqual([]);
      if (ALLOY_PDF_SILENT_KNOWN.has(filename)) {
        expect(doc.diagnostics.length, `${filename} now reports a diagnostic: delist it from ALLOY_PDF_SILENT_KNOWN`).toBe(0);
      } else if (filename !== 'alloy-pdf-bad-widget-ap.pdf') {
        expect(doc.diagnostics.length).toBeGreaterThanOrEqual(1);
      }
      const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
      expect(html.length).toBeGreaterThan(0);
    });
  }

  it('d25-archival-accessibility.pdf: extracts tagged archival structure, language, and title metadata', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(join(PDF_DIR, 'd25-archival-accessibility.pdf'))));
    expect(doc.tagged).toBe(true);
    expect(doc.metadata.title).toBe('Archival Sample');
    expect(doc.metadata.language).toBe('en-US');
    expect(doc.pages[0]?.textSpans.map((s) => s.text)).toEqual(['Archival Header', 'PDF/A + PDF/UA body']);
  });

  it('d26-forms-appearances.pdf: extracts comb text field, quadding, colors, and checked checkbox', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(join(PDF_DIR, 'd26-forms-appearances.pdf'))));
    const annots = doc.pages[0]?.annotations ?? [];
    const zip = annots.find((a) => a.fieldName === 'ZipComb');
    const agree = annots.find((a) => a.fieldName === 'AgreeBox');
    expect(zip?.comb).toBe(true);
    expect(zip?.maxLen).toBe(5);
    expect(zip?.textAlign).toBe('center');
    expect(zip?.fieldValue).toBe('84101');
    expect(zip?.borderColor).toBe('#000000');
    expect(zip?.backgroundColor).toBe('#ffffff');
    expect(agree?.fieldType).toBe('checkbox');
    expect(agree?.fieldValue).toBe('Yes');
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toContain('✓');
  });

  it('alloy-pdf-bad-widget-ap.pdf: survives mismatched /AS vs /AP /N keys with 0 IR violations', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(join(PDF_DIR, 'alloy-pdf-bad-widget-ap.pdf'))));
    expect(collectIRViolations(doc)).toEqual([]);
    expect(doc.pages[0]?.annotations[0]?.fieldName).toBe('BadApBox');
    expect(doc.pages[0]?.annotations[0]?.fieldType).toBe('checkbox');
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toContain('BadApBox');
  });
});

describe('office-format-facts: every vendored Alloy counterexample, all formats (dynamic enumeration)', () => {
  const fixtures = allAlloyFixtures();

  it('enumerates all 40 vendored Alloy counterexamples (18 DOCX, 3 ODT, 8 PPTX, 11 PDF); the upstream 50 also include 10 XLSX that ODV does not vendor', () => {
    expect(fixtures.length).toBe(40);
    const byExt = (ext: string) => fixtures.filter((f) => f.file.endsWith(ext)).length;
    expect(byExt('.docx')).toBe(18);
    expect(byExt('.odt')).toBe(3);
    expect(byExt('.pptx')).toBe(8);
    expect(byExt('.pdf')).toBe(11);
  });

  for (const { path, file } of fixtures) {
    it(`${file}: parses without hanging or unhandled crash, has 0 IR violations, and renders safely`, () => {
      const started = performance.now();
      const bytes = new Uint8Array(readFileSync(path));
      let doc;
      try {
        doc = parseDocument(bytes);
      } catch (err) {
        expect(err).toBeInstanceOf(DocumentParseError);
        expect((err as DocumentParseError).code).toBe(ALLOY_TYPED_REJECTIONS[file]);
        return;
      }
      expect(ALLOY_TYPED_REJECTIONS[file], `${file} should have been rejected with a typed error`).toBeUndefined();
      expect(() => validateDocumentIR(doc)).not.toThrow();
      expect(collectIRViolations(doc)).toEqual([]);
      const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
      expect(html.length).toBeGreaterThan(0);
      // Generous wall-clock budget: a hang on a counterexample shows up as a multi-second parse, not a bounded one.
      expect(performance.now() - started).toBeLessThan(10_000);
    });
  }
});
