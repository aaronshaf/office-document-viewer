import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  InlineNode,
  ParagraphBlock,
  PdfDocumentIR,
} from '@office-document-viewer/core';
import {
  buildAccessibilityAuditReport,
  formatAccessibilityAuditJson,
  formatAccessibilityAuditMarkdown,
} from '../auditExport';
import { buildStructureTree } from '../structureTree';

const text = (t: string): InlineNode => ({ kind: 'text', text: t, style: {} });
const para = (children: InlineNode[], extra: Partial<ParagraphBlock> = {}): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: {},
  children,
  ...extra,
});
const heading = (level: 1 | 2 | 3 | 4, t: string): ParagraphBlock => para([text(t)], { headingLevel: level });

function flowDoc(blocks: BlockNode[], metadata: FlowDocumentIR['metadata'] = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata,
    fonts: [],
    detectedScripts: [],
    assets: { img: { id: 'img', mimeType: 'image/png', bytes: new Uint8Array([1]) } },
    diagnostics: [],
    sections: [{ id: 's1', pageSetup: {} as never, blocks }],
    footnotes: {},
  };
}

const NOW = new Date('2026-12-15T10:00:00.000Z');

describe('buildAccessibilityAuditReport', () => {
  const doc = flowDoc(
    [
      heading(1, 'Title'),
      heading(3, 'Jumped | ahead'),
      para([], { headingLevel: 2 }),
      para([{ kind: 'image', assetId: 'img', alt: 'Chart', widthPt: 1, heightPt: 1 }]),
      para([{ kind: 'image', assetId: 'img', alt: '', widthPt: 1, heightPt: 1 }]),
      {
        kind: 'table',
        columnWidthsPt: [10],
        rows: [{ isHeader: false, cantSplit: false, cells: [{ colSpan: 1, rowSpan: 1, blocks: [para([text('x')])] }] }],
      },
      para([text('private  glyph')]),
    ],
    { title: 'Report', author: 'A. Author' },
  );
  const report = buildAccessibilityAuditReport(doc, 'report.docx', undefined, NOW);

  it('captures metadata, source, counts and the heading outline', () => {
    expect(report.generatedAt).toBe('2026-12-15T10:00:00.000Z');
    expect(report.metadata).toMatchObject({ format: 'docx', kind: 'flow', documentTitle: 'Report', author: 'A. Author' });
    expect(report.metadata.language).toBeUndefined();
    expect(report.structureSource).toBe('native-office');
    expect(report.counts).toMatchObject({ heading: 3, table: 1, figure: 2 });
    expect(report.headingOutline.map((h) => [h.level, h.text, h.empty])).toEqual([
      [1, 'Title', false],
      [3, 'Jumped | ahead', false],
      [2, '', true],
    ]);
    expect(report.headingOutline[1]?.skippedFrom).toBe(1);
  });

  it('lists skipped levels, empty headings, missing alt, header-less tables and PUA status', () => {
    expect(report.skippedHeadingLevels).toHaveLength(1);
    expect(report.skippedHeadingLevels[0]?.message).toBe('Skipped from H1 to H3');
    expect(report.emptyHeadings).toHaveLength(1);
    expect(report.figuresMissingAlt).toHaveLength(1);
    expect(report.figuresWithAlt).toBe(1);
    expect(report.tablesWithoutHeaderRow).toHaveLength(1);
    expect(report.puaClean).toBe(false);
  });

  it('scores the WCAG 2.1 AA checklist over the automatically testable criteria', () => {
    const { wcag } = report;
    expect(wcag.version).toBe('2.1');
    expect(wcag.level).toBe('AA');
    const status = (criterion: string, name: RegExp) =>
      wcag.checks.find((c) => c.criterion === criterion && name.test(c.name))?.status;
    expect(status('1.1.1', /text alternatives/)).toBe('fail');
    expect(status('1.3.1', /hierarchy/)).toBe('fail');
    expect(status('1.3.1', /header rows/)).toBe('fail');
    expect(status('1.3.2', /extractable/)).toBe('fail');
    expect(status('2.4.2', /title/)).toBe('pass');
    expect(status('2.4.6', /Headings/)).toBe('fail');
    expect(status('3.1.1', /Language/)).toBe('fail');
    expect(status('1.4.3', /Contrast/)).toBe('manual');
    expect(wcag.manual).toBe(2);
    expect(wcag.passed + wcag.failed + wcag.manual).toBe(wcag.checks.length);
    expect(wcag.score).toBe(Math.round((wcag.passed / (wcag.passed + wcag.failed)) * 100));
    expect(wcag.score).toBeLessThan(50);
  });

  it('scores a clean document 100', () => {
    const clean = buildAccessibilityAuditReport(
      flowDoc(
        [
          heading(1, 'A'),
          heading(2, 'B'),
          para([{ kind: 'image', assetId: 'img', alt: 'ok', widthPt: 1, heightPt: 1 }]),
        ],
        { title: 'Clean', language: 'en-US' },
      ),
      'clean',
      undefined,
      NOW,
    );
    expect(clean.wcag.failed).toBe(0);
    expect(clean.wcag.score).toBe(100);
  });

  it('reuses a prebuilt summary', () => {
    const summary = buildStructureTree(doc, 'report.docx');
    const again = buildAccessibilityAuditReport(doc, 'report.docx', summary, NOW);
    expect(again.counts).toEqual(report.counts);
  });

  it('reports inferred PDF structure with page count', () => {
    const pdf: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      pdfVersion: '1.7',
      metadata: { title: 'Scan', language: 'en' },
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      pages: [],
    };
    const r = buildAccessibilityAuditReport(pdf, 'scan.pdf', undefined, NOW);
    expect(r.structureSource).toBe('inferred-pdf-a11y');
    expect(r.metadata.pageCount).toBe(0);
    expect(buildAccessibilityAuditReport({ ...pdf, tagged: true }, 'x', undefined, NOW).structureSource).toBe('tagged-pdf');
  });

  it('cross-checks a declared PDF/UA claim in JSON and Markdown (PDF only)', () => {
    const pdf: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      pdfVersion: '2.0',
      metadata: { title: 'Claim', language: 'en' },
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      pages: [],
      pdfProfiles: { pdfUA: 'PDF/UA-2' },
    };
    const untagged = buildAccessibilityAuditReport(pdf, 'claim.pdf', undefined, NOW);
    expect(untagged.claimedProfile).toBe('PDF/UA-2');
    expect(untagged.claimCrossCheck?.status).toBe('contradicted');
    const tagged = buildAccessibilityAuditReport({ ...pdf, tagged: true }, 'claim.pdf', undefined, NOW);
    expect(tagged.claimedProfile).toBe('PDF/UA-2');
    expect(tagged.claimCrossCheck?.status).toBe('consistent');
    expect(JSON.parse(formatAccessibilityAuditJson(tagged)).claimedProfile).toBe('PDF/UA-2');
    const md = formatAccessibilityAuditMarkdown(tagged);
    expect(md).toContain('- Claimed profile: PDF/UA-2');
    expect(md).toContain('PDF/UA claim cross-check (consistent)');
    const noClaim = buildAccessibilityAuditReport({ ...pdf, pdfProfiles: {} }, 'x', undefined, NOW);
    expect(noClaim.claimedProfile).toBeUndefined();
    expect(formatAccessibilityAuditMarkdown(noClaim)).not.toContain('cross-check');
  });
});

describe('audit formatters', () => {
  const doc = flowDoc([heading(1, 'Title'), heading(3, 'Deep'), para([{ kind: 'image', assetId: 'img', alt: '', widthPt: 1, heightPt: 1 }])], {
    title: 'T',
  });
  const report = buildAccessibilityAuditReport(doc, 'file | name.docx', undefined, NOW);

  it('serialises round-trippable JSON', () => {
    const json = formatAccessibilityAuditJson(report);
    expect(json.endsWith('\n')).toBe(true);
    expect(JSON.parse(json)).toEqual(JSON.parse(JSON.stringify(report)));
  });

  it('renders clean Markdown with every required section', () => {
    const md = formatAccessibilityAuditMarkdown(report);
    expect(md).toContain('# Accessibility audit: file \\| name.docx');
    expect(md).toContain('Structure source: native-office');
    expect(md).toContain('## WCAG 2.1 AA summary');
    expect(md).toMatch(/\*\*Score: \d+\/100\*\*/);
    expect(md).toContain('| 1.1.1 | A |');
    expect(md).toContain('## Element counts');
    expect(md).toContain('| Headings | 2 |');
    expect(md).toContain('## Heading outline');
    expect(md).toContain('- H1: Title');
    expect(md).toContain('  - H3: Deep — ⚠ skipped from H1');
    expect(md).toContain('## Figures missing alternative text');
    expect(md).toContain('## Empty headings');
    expect(md).toContain('## Text cleanliness');
    expect(md).toContain('Clean: no private-use-area glyph placeholders');
    expect(md).not.toContain('undefined');
  });
});
