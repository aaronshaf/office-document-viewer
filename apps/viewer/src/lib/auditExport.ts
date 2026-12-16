/**
 * Accessibility audit export: turns the Structure tree into a structured JSON report and a clean Markdown
 * report (metadata, element counts, heading outline with skipped-level warnings, missing alt text, empty
 * headings, private-use-glyph cleanliness and a WCAG 2.1 AA checklist with a score).
 *
 * Pure and dependency-free (apart from the structure tree); safe in SSR / jsdom.
 */
import type { OfficeDocumentIR } from '@office-document-viewer/core';
import {
  buildStructureTree,
  type StructureNode,
  type StructureTreeSummary,
} from './structureTree';

export type AuditCheckStatus = 'pass' | 'fail' | 'manual';

export interface AuditCheck {
  /** WCAG 2.1 success criterion number, e.g. `1.1.1`. */
  readonly criterion: string;
  readonly name: string;
  readonly level: 'A' | 'AA';
  readonly status: AuditCheckStatus;
  readonly detail: string;
}

export interface AuditHeading {
  readonly level: number;
  readonly text: string;
  readonly nodeId: string;
  readonly pageNumber?: number;
  readonly skippedFrom?: number;
  readonly empty: boolean;
}

export interface AuditFigureRef {
  readonly nodeId: string;
  readonly name: string;
  readonly pageNumber?: number;
}

export interface AccessibilityAuditReport {
  readonly generatedAt: string;
  readonly title: string;
  readonly metadata: {
    readonly format: string;
    readonly kind: OfficeDocumentIR['kind'];
    readonly documentTitle?: string;
    readonly author?: string;
    readonly language?: string;
    readonly pageCount?: number;
    readonly slideCount?: number;
  };
  readonly structureSource: StructureTreeSummary['source'];
  readonly counts: StructureTreeSummary['counts'];
  readonly headingOutline: readonly AuditHeading[];
  readonly skippedHeadingLevels: readonly { readonly nodeId: string; readonly message: string }[];
  readonly emptyHeadings: readonly AuditFigureRef[];
  readonly figuresMissingAlt: readonly AuditFigureRef[];
  readonly figuresWithAlt: number;
  readonly tablesWithoutHeaderRow: readonly AuditFigureRef[];
  readonly puaClean: boolean;
  /** Declared PDF/UA profile (e.g. `PDF/UA-2`) read from XMP; only present for PDFs that claim one. */
  readonly claimedProfile?: string;
  /** Cross-check of the declared PDF/UA claim against what this audit actually found. */
  readonly claimCrossCheck?: {
    readonly status: 'consistent' | 'contradicted';
    readonly detail: string;
  };
  readonly wcag: {
    readonly version: '2.1';
    readonly level: 'AA';
    /** 0–100: passed / (passed + failed) over automatically testable criteria. */
    readonly score: number;
    readonly passed: number;
    readonly failed: number;
    readonly manual: number;
    readonly checks: readonly AuditCheck[];
  };
}

function walk(node: StructureNode, visit: (n: StructureNode) => void): void {
  visit(node);
  for (const child of node.children) walk(child, visit);
}

function ref(node: StructureNode): AuditFigureRef {
  return {
    nodeId: node.id,
    name: node.name,
    ...(node.pageNumber !== undefined ? { pageNumber: node.pageNumber } : {}),
  };
}

function buildChecks(input: {
  readonly summary: StructureTreeSummary;
  readonly hasTitle: boolean;
  readonly hasLanguage: boolean;
  readonly tablesWithoutHeader: number;
  readonly emptyHeadings: number;
  readonly headingTotal: number;
}): AuditCheck[] {
  const { summary } = input;
  const checks: AuditCheck[] = [];
  const add = (c: AuditCheck): void => {
    checks.push(c);
  };
  const figTotal = summary.figuresWithAlt + summary.figuresMissingAlt;
  add({
    criterion: '1.1.1',
    name: 'Non-text content has text alternatives',
    level: 'A',
    status: summary.figuresMissingAlt === 0 ? 'pass' : 'fail',
    detail:
      figTotal === 0
        ? 'No figures found.'
        : `${summary.figuresWithAlt} of ${figTotal} figures have alternative text.`,
  });
  add({
    criterion: '1.3.1',
    name: 'Headings use a logical hierarchy',
    level: 'A',
    status: summary.headingsWithSkips === 0 ? 'pass' : 'fail',
    detail:
      summary.headingsWithSkips === 0
        ? `${input.headingTotal} headings, no skipped levels.`
        : `${summary.headingsWithSkips} skipped heading level${summary.headingsWithSkips === 1 ? '' : 's'}.`,
  });
  add({
    criterion: '1.3.1',
    name: 'Data tables declare header rows',
    level: 'A',
    status: input.tablesWithoutHeader === 0 ? 'pass' : 'fail',
    detail:
      summary.counts.table === 0
        ? 'No tables found.'
        : `${input.tablesWithoutHeader} of ${summary.counts.table} tables have no header row.`,
  });
  add({
    criterion: '1.3.2',
    name: 'Text is extractable in reading order (no private-use glyph placeholders)',
    level: 'A',
    status: summary.puaClean ? 'pass' : 'fail',
    detail: summary.puaClean
      ? 'No private-use or replacement characters in the extracted text.'
      : 'Private-use or replacement characters were found in the extracted text.',
  });
  add({
    criterion: '2.4.2',
    name: 'Document has a title',
    level: 'A',
    status: input.hasTitle ? 'pass' : 'fail',
    detail: input.hasTitle ? 'A document title is set.' : 'No document title in the metadata.',
  });
  add({
    criterion: '2.4.6',
    name: 'Headings and labels describe their topic',
    level: 'AA',
    status: input.emptyHeadings === 0 ? 'pass' : 'fail',
    detail:
      input.emptyHeadings === 0
        ? 'No empty headings.'
        : `${input.emptyHeadings} empty heading${input.emptyHeadings === 1 ? '' : 's'}.`,
  });
  add({
    criterion: '3.1.1',
    name: 'Language of page is declared',
    level: 'A',
    status: input.hasLanguage ? 'pass' : 'fail',
    detail: input.hasLanguage ? 'A document language is set.' : 'No document language in the metadata.',
  });
  add({
    criterion: '1.4.3',
    name: 'Contrast (minimum)',
    level: 'AA',
    status: 'manual',
    detail: 'Colour contrast depends on the author’s palette; review manually.',
  });
  add({
    criterion: '2.1.1',
    name: 'Keyboard operable (viewer)',
    level: 'A',
    status: 'manual',
    detail: 'Structure, Reader and Pages modes are keyboard operable; interactive form fields need manual review.',
  });
  return checks;
}

/**
 * A declared `pdfuaid:part` claim is only plausible when the file has an authored structure tree and the
 * automatic WCAG checks found no failures. This is a consistency check, not PDF/UA validation.
 */
function crossCheckPdfUaClaim(
  claimed: string,
  source: StructureTreeSummary['source'],
  failedChecks: number,
): NonNullable<AccessibilityAuditReport['claimCrossCheck']> {
  if (source !== 'tagged-pdf') {
    return {
      status: 'contradicted',
      detail: `Declares ${claimed}, but no authored tag tree was found (structure was ${source}); the claim cannot hold.`,
    };
  }
  if (failedChecks > 0) {
    return {
      status: 'contradicted',
      detail: `Declares ${claimed} and is tagged, but ${failedChecks} automatic check${failedChecks === 1 ? '' : 's'} failed.`,
    };
  }
  return {
    status: 'consistent',
    detail: `Declares ${claimed}; the tag tree is present and no automatic check failed. Full conformance still needs a PDF/UA validator.`,
  };
}

/** Builds the audit report for a document. Pass an existing `summary` to avoid rebuilding the tree. */
export function buildAccessibilityAuditReport(
  doc: OfficeDocumentIR,
  title: string,
  summary?: StructureTreeSummary,
  now: Date = new Date(),
): AccessibilityAuditReport {
  const tree = summary ?? buildStructureTree(doc, title);
  const headings: AuditHeading[] = [];
  const tablesWithoutHeaderRow: AuditFigureRef[] = [];
  const emptyHeadings: AuditFigureRef[] = [];
  const figuresMissingAlt: AuditFigureRef[] = [];
  const skipByNode = new Map<string, string>();
  for (const issue of tree.issues) {
    if (issue.kind === 'skipped-heading-level') skipByNode.set(issue.nodeId, issue.message);
  }

  walk(tree.root, (n) => {
    if (n.category === 'heading') {
      const empty = n.issues?.includes('empty-heading') === true;
      const message = skipByNode.get(n.id);
      const from = message === undefined ? undefined : /H(\d)/.exec(message)?.[1];
      headings.push({
        level: n.level ?? 1,
        text: empty ? '' : n.name,
        nodeId: n.id,
        empty,
        ...(n.pageNumber !== undefined ? { pageNumber: n.pageNumber } : {}),
        ...(from !== undefined ? { skippedFrom: Number(from) } : {}),
      });
      if (empty) emptyHeadings.push(ref(n));
    } else if (n.category === 'figure' && n.issues?.includes('missing-alt') === true) {
      figuresMissingAlt.push(ref(n));
    } else if (n.category === 'table') {
      if (!(n.meta ?? []).some((m) => /header row/.test(m))) tablesWithoutHeaderRow.push(ref(n));
    }
  });

  const meta = doc.metadata;
  const checks = buildChecks({
    summary: tree,
    hasTitle: (meta.title ?? '').trim() !== '',
    hasLanguage: (meta.language ?? '').trim() !== '',
    tablesWithoutHeader: tablesWithoutHeaderRow.length,
    emptyHeadings: emptyHeadings.length,
    headingTotal: headings.length,
  });
  const passed = checks.filter((c) => c.status === 'pass').length;
  const failed = checks.filter((c) => c.status === 'fail').length;
  const manual = checks.filter((c) => c.status === 'manual').length;
  const testable = passed + failed;

  const claimedProfile = doc.kind === 'pdf' ? doc.pdfProfiles?.pdfUA : undefined;
  const claimCrossCheck =
    claimedProfile === undefined
      ? undefined
      : crossCheckPdfUaClaim(claimedProfile, tree.source, failed);

  return {
    generatedAt: now.toISOString(),
    title,
    metadata: {
      format: doc.format,
      kind: doc.kind,
      ...(meta.title !== undefined && meta.title.trim() !== '' ? { documentTitle: meta.title.trim() } : {}),
      ...(meta.author !== undefined && meta.author.trim() !== '' ? { author: meta.author.trim() } : {}),
      ...(meta.language !== undefined && meta.language.trim() !== '' ? { language: meta.language.trim() } : {}),
      ...(doc.kind === 'pdf' ? { pageCount: doc.pages.length } : {}),
      ...(doc.kind === 'presentation' ? { slideCount: doc.slides.length } : {}),
    },
    structureSource: tree.source,
    counts: tree.counts,
    headingOutline: headings,
    skippedHeadingLevels: tree.issues
      .filter((i) => i.kind === 'skipped-heading-level')
      .map((i) => ({ nodeId: i.nodeId, message: i.message })),
    emptyHeadings,
    figuresMissingAlt,
    figuresWithAlt: tree.figuresWithAlt,
    tablesWithoutHeaderRow,
    puaClean: tree.puaClean,
    ...(claimedProfile !== undefined && claimCrossCheck !== undefined
      ? { claimedProfile, claimCrossCheck }
      : {}),
    wcag: {
      version: '2.1',
      level: 'AA',
      score: testable === 0 ? 100 : Math.round((passed / testable) * 100),
      passed,
      failed,
      manual,
      checks,
    },
  };
}

export function formatAccessibilityAuditJson(report: AccessibilityAuditReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

const SOURCE_LABELS: Readonly<Record<AccessibilityAuditReport['structureSource'], string>> = {
  'native-office': 'native-office (native semantic structure)',
  'tagged-pdf': 'tagged-pdf (author-tagged PDF structure)',
  'inferred-pdf-a11y': 'inferred-pdf-a11y (structure inferred from page content)',
};

function mdEscape(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

const STATUS_ICON: Readonly<Record<AuditCheckStatus, string>> = {
  pass: 'Pass',
  fail: 'Fail',
  manual: 'Manual review',
};

export function formatAccessibilityAuditMarkdown(report: AccessibilityAuditReport): string {
  const lines: string[] = [];
  const m = report.metadata;
  lines.push(`# Accessibility audit: ${mdEscape(report.title)}`, '');
  lines.push(`Generated ${report.generatedAt}`, '');
  lines.push('## Document', '');
  lines.push(`- Format: ${m.format.toUpperCase()} (${m.kind})`);
  lines.push(`- Structure source: ${SOURCE_LABELS[report.structureSource]}`);
  if (m.documentTitle !== undefined) lines.push(`- Title: ${mdEscape(m.documentTitle)}`);
  if (m.author !== undefined) lines.push(`- Author: ${mdEscape(m.author)}`);
  lines.push(`- Language: ${m.language ?? 'not declared'}`);
  if (report.claimedProfile !== undefined) lines.push(`- Claimed profile: ${mdEscape(report.claimedProfile)}`);
  if (m.pageCount !== undefined) lines.push(`- Pages: ${m.pageCount}`);
  if (m.slideCount !== undefined) lines.push(`- Slides: ${m.slideCount}`);
  lines.push('');

  if (report.claimedProfile !== undefined && report.claimCrossCheck !== undefined) {
    lines.push(
      `> **PDF/UA claim cross-check (${report.claimCrossCheck.status}):** ${mdEscape(report.claimCrossCheck.detail)}`,
      '',
    );
  }

  lines.push('## WCAG 2.1 AA summary', '');
  lines.push(
    `**Score: ${report.wcag.score}/100** (${report.wcag.passed} passed, ${report.wcag.failed} failed, ${report.wcag.manual} need manual review)`,
    '',
  );
  lines.push('| Criterion | Level | Check | Result | Detail |', '| --- | --- | --- | --- | --- |');
  for (const c of report.wcag.checks) {
    lines.push(
      `| ${c.criterion} | ${c.level} | ${mdEscape(c.name)} | ${STATUS_ICON[c.status]} | ${mdEscape(c.detail)} |`,
    );
  }
  lines.push('');

  lines.push('## Element counts', '');
  lines.push('| Element | Count |', '| --- | ---: |');
  const c = report.counts;
  for (const [label, n] of [
    ['Headings', c.heading],
    ['Tables', c.table],
    ['Figures', c.figure],
    ['Math', c.math],
    ['Footnotes', c.footnote],
    ['Links', c.link],
    ['Forms', c.form],
    ['Artifacts', c.artifact],
  ] as const) {
    lines.push(`| ${label} | ${n} |`);
  }
  lines.push('');

  lines.push('## Heading outline', '');
  if (report.headingOutline.length === 0) {
    lines.push('No headings found.', '');
  } else {
    for (const h of report.headingOutline) {
      const indent = '  '.repeat(Math.max(0, h.level - 1));
      const text = h.empty ? '(empty heading)' : mdEscape(h.text);
      const warn = h.skippedFrom !== undefined ? ` — ⚠ skipped from H${h.skippedFrom}` : '';
      lines.push(`${indent}- H${h.level}: ${text}${warn}`);
    }
    lines.push('');
  }
  if (report.skippedHeadingLevels.length > 0) {
    lines.push('### Skipped heading levels', '');
    for (const s of report.skippedHeadingLevels) lines.push(`- ${mdEscape(s.message)} (${s.nodeId})`);
    lines.push('');
  }

  lines.push('## Figures missing alternative text', '');
  if (report.figuresMissingAlt.length === 0) {
    lines.push('None.', '');
  } else {
    for (const f of report.figuresMissingAlt) {
      lines.push(`- ${f.nodeId}${f.pageNumber !== undefined ? ` (page/slide ${f.pageNumber})` : ''}: ${mdEscape(f.name)}`);
    }
    lines.push('');
  }

  lines.push('## Empty headings', '');
  if (report.emptyHeadings.length === 0) {
    lines.push('None.', '');
  } else {
    for (const h of report.emptyHeadings) lines.push(`- ${h.nodeId}`);
    lines.push('');
  }

  lines.push('## Tables without a header row', '');
  if (report.tablesWithoutHeaderRow.length === 0) {
    lines.push('None.', '');
  } else {
    for (const t of report.tablesWithoutHeaderRow) lines.push(`- ${t.nodeId}: ${mdEscape(t.name)}`);
    lines.push('');
  }

  lines.push('## Text cleanliness', '');
  lines.push(
    report.puaClean
      ? 'Clean: no private-use-area glyph placeholders in the extracted text.'
      : 'Not clean: private-use-area or replacement characters were found in the extracted text.',
    '',
  );
  return lines.join('\n');
}
