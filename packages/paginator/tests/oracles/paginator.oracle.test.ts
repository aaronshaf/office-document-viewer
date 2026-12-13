import fc from 'fast-check';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import type {
  BlockNode,
  FlowDocumentIR,
  FootnoteEntry,
  InlineNode,
  PageSetup,
  ParagraphBlock,
  TableBlock,
  TableRow,
} from '@office-document-viewer/core';
import {
  MIN_CONTENT_HEIGHT_PT,
  computeContentBox,
  paginateDocument,
  paragraphPlainText,
  planParagraphSplit,
  splitParagraphAtLines,
  type MeasureAdapter,
  type PaginatedDocumentIR,
} from '../../src/index.js';

// ---- deterministic synthetic measure adapter ------------------------------------------------

const LINE_PT = 12;
const CHARS_PER_LINE = 30;
const CELL_CHARS_PER_LINE = 20;

function paragraphText(p: ParagraphBlock): string {
  return p.children.map((c) => (c.kind === 'text' ? c.text : '')).join('');
}

function collectFootnoteRefIds(nodes: readonly InlineNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (n.kind === 'footnoteRef' && n.noteKind === 'footnote') out.push(n.noteId);
    else if (n.kind === 'hyperlink') out.push(...collectFootnoteRefIds(n.children));
  }
  return out;
}

function paragraphLines(p: ParagraphBlock): number[] {
  const n = Math.max(1, Math.ceil(paragraphText(p).length / CHARS_PER_LINE));
  return Array.from({ length: n }, () => LINE_PT);
}

function rowText(row: TableRow): string {
  return row.cells
    .map((c) => c.blocks.map((b) => (b.kind === 'paragraph' ? paragraphText(b) : '')).join(''))
    .join('|');
}

function rowHeightOf(row: TableRow): number {
  const longest = Math.max(1, ...row.cells.map((c) => rowText({ ...row, cells: [c] }).length));
  return 8 + 6 * Math.ceil(longest / CELL_CHARS_PER_LINE);
}

const synthetic: MeasureAdapter = {
  measureBlockHeightPt(block) {
    if (block.kind === 'paragraph') return paragraphLines(block).reduce((a, b) => a + b, 0);
    if (block.kind === 'table') return block.rows.reduce((a, r) => a + rowHeightOf(r), 0);
    return 0;
  },
  measureParagraphLineHeightsPt: (p) => paragraphLines(p),
  measureTableRowHeightPt: (row) => rowHeightOf(row),
};

// ---- history: a compact document spec -------------------------------------------------------

type BlockSpec =
  | {
      readonly k: 'p';
      readonly len: number;
      readonly keepNext: boolean;
      readonly keepLines: boolean;
      readonly widowControl: boolean;
      readonly pageBreakBefore: boolean;
      readonly split: boolean;
      readonly footnote: boolean;
      readonly footnoteInLink: boolean;
      readonly endnoteRef: boolean;
      readonly doubleInlineBreak: boolean;
    }
  | { readonly k: 'br' }
  | {
      readonly k: 't';
      readonly headers: 0 | 1 | 2;
      readonly rows: readonly { readonly len: number; readonly cantSplit: boolean }[];
    };

interface SectionSpec {
  readonly pageHeightPt: number;
  readonly blocks: readonly BlockSpec[];
}

interface DocSpec {
  readonly pageNumberStart: number | undefined;
  readonly sections: readonly SectionSpec[];
}

const arbBlock: fc.Arbitrary<BlockSpec> = fc.oneof(
  { weight: 6, arbitrary: fc.record({
    k: fc.constant('p' as const),
    len: fc.oneof(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 100, max: 900 })),
    keepNext: fc.boolean(),
    keepLines: fc.boolean(),
    widowControl: fc.boolean(),
    pageBreakBefore: fc.boolean(),
    split: fc.boolean(),
    footnote: fc.boolean(),
    footnoteInLink: fc.boolean(),
    endnoteRef: fc.boolean(),
    doubleInlineBreak: fc.boolean(),
  }) },
  { weight: 1, arbitrary: fc.constant({ k: 'br' as const }) },
  { weight: 3, arbitrary: fc.record({
    k: fc.constant('t' as const),
    headers: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
    rows: fc.array(
      fc.record({ len: fc.oneof(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 80, max: 600 })), cantSplit: fc.boolean() }),
      { minLength: 1, maxLength: 14 },
    ),
  }) },
);

const arbSection: fc.Arbitrary<SectionSpec> = fc.record({
  pageHeightPt: fc.integer({ min: 100, max: 420 }),
  blocks: fc.array(arbBlock, { minLength: 0, maxLength: 9 }),
});

const arbDoc: fc.Arbitrary<DocSpec> = fc.record({
  pageNumberStart: fc.option(fc.integer({ min: 1, max: 30 }), { nil: undefined }),
  sections: fc.array(arbSection, { minLength: 1, maxLength: 4 }),
});

// ---- build a FlowDocumentIR from a spec -----------------------------------------------------

function text(t: string) {
  return { kind: 'text' as const, text: t, style: {} };
}

function fill(token: string, len: number): string {
  return token + 'x'.repeat(Math.max(0, len - token.length));
}

interface Built {
  readonly doc: FlowDocumentIR;
  readonly tableHeaders: ReadonlyMap<string, readonly string[]>;
}

function buildDoc(spec: DocSpec): Built {
  let counter = 0;
  const footnotes: Record<string, FootnoteEntry> = {};
  const tableHeaders = new Map<string, string[]>();
  const sections = spec.sections.map((s, si) => {
    const pageSetup: PageSetup = {
      widthPt: 612,
      heightPt: s.pageHeightPt,
      orientation: 'portrait',
      marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
      headerDistancePt: 18,
      footerDistancePt: 18,
      columns: 1,
      differentFirstPage: false,
      evenAndOddHeaders: false,
      ...(si === 0 && spec.pageNumberStart !== undefined ? { pageNumberStart: spec.pageNumberStart } : {}),
    };
    const blocks: BlockNode[] = s.blocks.map((b): BlockNode => {
      const n = counter++;
      if (b.k === 'br') return { kind: 'pageBreak' };
      if (b.k === 'p') {
        let children: ParagraphBlock['children'][number][] = [text(fill(`P${n};`, b.len))];
        if (b.split) {
          children.push({ kind: 'break', breakType: 'page' });
          if (b.doubleInlineBreak) children.push({ kind: 'break', breakType: 'page' });
          children.push(text(fill(`P${n}b;`, 20)));
        }
        const noteId = `fn${n}`;
        const footnoteEntry: FootnoteEntry = {
          id: noteId,
          kind: 'footnote',
          blocks: [
            {
              kind: 'paragraph',
              style: {},
              pagination: {},
              children: [text(fill(`F${n};`, 40))],
            },
          ],
        };
        if (b.footnote && !b.footnoteInLink) {
          children.push({ kind: 'footnoteRef', noteId, noteKind: 'footnote', marker: '1' });
          footnotes[noteId] = footnoteEntry;
        }
        if (b.footnoteInLink) {
          children.push({
            kind: 'hyperlink',
            href: `https://example.test/${n}`,
            children: [
              text(fill(`L${n};`, Math.min(b.len, 24))),
              { kind: 'footnoteRef', noteId, noteKind: 'footnote', marker: '1' },
            ],
          });
          footnotes[noteId] = footnoteEntry;
        }
        if (b.endnoteRef) {
          children.push({ kind: 'footnoteRef', noteId: `en${n}`, noteKind: 'endnote', marker: 'i' });
        }
        return {
          kind: 'paragraph',
          id: `p${n}`,
          style: {},
          pagination: {
            ...(b.keepNext ? { keepNext: true } : {}),
            ...(b.keepLines ? { keepLines: true } : {}),
            widowControl: b.widowControl,
            ...(b.pageBreakBefore ? { pageBreakBefore: true } : {}),
          },
          children,
        };
      }
      const id = `t${n}`;
      const rows: TableRow[] = b.rows.map((r, ri) => {
        const isHeader = ri < b.headers;
        const token = `${isHeader ? 'H' : 'R'}${n}_${ri};`;
        return {
          isHeader,
          cantSplit: r.cantSplit,
          cells: [
            {
              colSpan: 1,
              rowSpan: 1,
              blocks: [{ kind: 'paragraph', style: {}, pagination: {}, children: [text(fill(token, r.len))] }],
            },
          ],
        };
      });
      tableHeaders.set(
        id,
        rows.filter((r) => r.isHeader).map((r) => rowTokens(r).join('')),
      );
      const table: TableBlock = { kind: 'table', id, columnWidthsPt: [100], rows };
      return table;
    });
    return { id: `s${si}`, pageSetup, blocks };
  });
  const doc: FlowDocumentIR = {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections,
    footnotes,
  };
  return { doc, tableHeaders };
}

// ---- observation helpers --------------------------------------------------------------------

function rowTokens(row: TableRow): string[] {
  return rowText(row).match(/[HR]\d+_\d+;/g) ?? [];
}

function contentTokens(blocks: readonly BlockNode[]): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'paragraph') out.push(...(paragraphText(b).match(/P\d+b?;/g) ?? []));
    else if (b.kind === 'table') {
      for (const r of b.rows) if (!r.isHeader) out.push(...rowTokens(r));
    }
  }
  return out;
}

function expectedTokens(doc: FlowDocumentIR): string[] {
  return doc.sections.flatMap((s) => contentTokens(s.blocks));
}

function flowPlainText(blocks: readonly BlockNode[]): string {
  let out = '';
  for (const b of blocks) {
    if (b.kind === 'paragraph') out += paragraphPlainText(b);
    else if (b.kind === 'table') {
      for (const row of b.rows) {
        if (row.isHeader) continue;
        for (const cell of row.cells) out += flowPlainText(cell.blocks);
      }
    }
  }
  return out;
}

function documentPlainText(doc: FlowDocumentIR): string {
  return doc.sections.map((s) => flowPlainText(s.blocks)).join('');
}

function paginatedPlainText(result: PaginatedDocumentIR): string {
  return result.pages.map((p) => flowPlainText(p.blocks)).join('');
}

function duplicateParagraphIds(blocks: readonly BlockNode[]): string[] {
  const seen = new Set<string>();
  const dup: string[] = [];
  for (const b of blocks) {
    if (b.kind !== 'paragraph' || b.id === undefined) continue;
    if (seen.has(b.id)) dup.push(b.id);
    else seen.add(b.id);
  }
  return dup;
}

function orphanHeadingLevels(blocks: readonly BlockNode[]): number[] {
  const bad: number[] = [];
  for (const b of blocks) {
    if (b.kind === 'paragraph' && b.headingLevel !== undefined && b.id === undefined) bad.push(b.headingLevel);
  }
  return bad;
}

function pagesOf(doc: FlowDocumentIR, result: PaginatedDocumentIR) {
  return result.pages.map((p) => ({ page: p, doc }));
}

function contentHeightOf(setup: PageSetup): number {
  return Math.max(MIN_CONTENT_HEIGHT_PT, setup.heightPt - setup.marginsPt.top - setup.marginsPt.bottom);
}

function pageUsedPt(doc: FlowDocumentIR, blocks: readonly BlockNode[], footnoteIds: readonly string[]): number {
  let used = blocks.reduce((a, b) => a + synthetic.measureBlockHeightPt(b, 0), 0);
  for (const id of footnoteIds) {
    const fn = doc.footnotes[id];
    if (fn) used += fn.blocks.reduce((a, b) => a + synthetic.measureBlockHeightPt(b, 0), 0);
  }
  return used;
}

function nonEmptySectionIds(doc: FlowDocumentIR): string[] {
  return doc.sections
    .filter((s) => s.blocks.some((b) => b.kind !== 'pageBreak'))
    .map((s) => s.id);
}

function byCheckpoint(observations: ReadonlyArray<Observation>): Map<string, unknown> {
  return new Map(observations.map((o) => [o.checkpoint, o.value]));
}

function paginateForOracle(
  doc: FlowDocumentIR,
  observe: (checkpoint: string, value: unknown) => void,
): PaginatedDocumentIR | null {
  try {
    const result = paginateDocument(doc, synthetic);
    observe('paginationError', null);
    return result;
  } catch (e) {
    observe(
      'paginationError',
      e instanceof Error ? `${e.name}: ${e.message}` : String(e),
    );
    return null;
  }
}

function requirePagination(m: Map<string, unknown>): Verdict | undefined {
  const err = m.get('paginationError');
  if (err !== null && err !== undefined) {
    return violation('paginationError', `pagination must not throw: ${String(err)}`);
  }
  return undefined;
}

/** Independent reference for {@link planParagraphSplit} (oracle authority, not production). */
function referencePlanParagraphSplit(
  lineHeightsPt: readonly number[],
  remainingPt: number,
  hints: { readonly keepLines?: boolean; readonly widowControl?: boolean },
): number {
  const total = lineHeightsPt.reduce((a, b) => a + b, 0);
  if (total <= remainingPt) return lineHeightsPt.length;
  if (hints.keepLines === true) return 0;
  if (lineHeightsPt.length < 4) return 0;
  let fit = 0;
  let acc = 0;
  for (const h of lineHeightsPt) {
    if (acc + h > remainingPt) break;
    acc += h;
    fit++;
  }
  if (hints.widowControl === false) return fit;
  const first = Math.min(fit, lineHeightsPt.length - 2);
  return first >= 2 ? first : 0;
}

const law = (statement: string, limits: string) => ({
  statement,
  authority: 'packages/paginator/src/paginate.ts#paginateDocument (page-builder contract; ECMA-376 §17.3.1 keepNext/pageBreakBefore, §17.4.49 tblHeader)',
  limits,
});

const histories = { arbitrary: arbDoc, runs: 150, fixedSeeds: [1, 2024] };

// ---- 1. conservation ------------------------------------------------------------------------

oracleProperty({
  id: 'paginator.conservation',
  owns: [
    'packages/paginator/src/paginate.ts#paginateDocument',
    'packages/paginator/src/splitParagraph.ts#splitParagraphAtLines',
    'packages/paginator/src/splitParagraph.ts#paragraphPlainText',
  ],
  law: law(
    'Every paragraph’s plain text and every non-header table body row token appears exactly once across the output pages, in reading order; split paragraphs conserve characters with no duplicate block ids or orphan heading levels on continuations.',
    'Inline and line-level splits concatenate to the source paragraph text; continuation fragments drop id, list, and headingLevel.',
  ),
  histories,
  model(spec: DocSpec) {
    const { doc } = buildDoc(spec);
    return {
      plainText: documentPlainText(doc),
      tokens: expectedTokens(doc),
    };
  },
  driver(spec: DocSpec, observe) {
    const { doc } = buildDoc(spec);
    const result = paginateForOracle(doc, observe);
    if (result === null) return;
    const blocks = result.pages.flatMap((p) => p.blocks);
    observe('plainText', paginatedPlainText(result));
    observe('tokens', result.pages.flatMap((p) => contentTokens(p.blocks)));
    observe('duplicateIds', duplicateParagraphIds(blocks));
    observe('orphanHeadings', orphanHeadingLevels(blocks));
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const e = expected as { plainText: string; tokens: string[] };
    const m = byCheckpoint(observations);
    return (
      requirePagination(m) ??
      differs('plainText', 'paragraph plain text conserved across splits', m.get('plainText'), e.plainText) ??
      differs('tokens', 'table row tokens conserved in reading order', m.get('tokens'), e.tokens) ??
      differs('duplicateIds', 'no duplicate paragraph ids in output', m.get('duplicateIds'), []) ??
      differs('orphanHeadings', 'heading levels only on id-bearing fragments', m.get('orphanHeadings'), []) ??
      pass
    );
  },
});

// ---- 2. vertical fit ------------------------------------------------------------------------

oracleProperty({
  id: 'paginator.vertical-fit',
  owns: [
    'packages/paginator/src/paginate.ts#paginateDocument',
    'packages/paginator/src/paginate.ts#computeContentBox',
    'packages/paginator/src/paginate.ts#planParagraphSplit',
  ],
  law: law(
    'Every page holding two or more blocks fits within its content height (blocks plus reserved footnotes); only a single atomic oversized block may overflow, alone.',
    'Heights come from the synthetic adapter; footnote height is the sum of its blocks. Line-split paragraph fragments use proportional text cuts so reserved height may be slightly below remeasured block height (oracle tolerance: single-line slack per fragment).',
  ),
  histories,
  model: () => [] as string[],
  driver(spec: DocSpec, observe) {
    const { doc } = buildDoc(spec);
    const result = paginateForOracle(doc, observe);
    if (result === null) return;
    const bad: string[] = [];
    for (const { page } of pagesOf(doc, result)) {
      if (page.blocks.length < 2) continue;
      const limit = contentHeightOf(page.pageSetup);
      const used = pageUsedPt(doc, page.blocks, page.footnoteIds);
      const slack = page.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph').length * LINE_PT;
      if (used > limit + slack) bad.push(`page ${page.pageNumber}: ${used} > ${limit}`);
    }
    observe('overfull', bad);
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const m = byCheckpoint(observations);
    return requirePagination(m) ?? differs('overfull', 'multi-block pages fit content height', m.get('overfull'), expected) ?? pass;
  },
});

// ---- 3. termination -------------------------------------------------------------------------

oracleProperty({
  id: 'paginator.termination',
  owns: [
    'packages/paginator/src/paginate.ts#paginateDocument',
    'packages/paginator/src/paginate.ts#planParagraphSplit',
  ],
  law: law(
    'Pagination always terminates, emits at least one page for every non-empty section, and never emits more pages than there are paragraph pieces, body rows and tables.',
    'Includes oversized blocks, long keepNext chains, empty sections, nested page breaks and tall tables.',
  ),
  histories: { ...histories, runs: 200 },
  model(spec: DocSpec) {
    const { doc } = buildDoc(spec);
    const tables = doc.sections.reduce((n, sec) => n + sec.blocks.filter((b) => b.kind === 'table').length, 0);
    const lineSplitSlack = doc.sections.reduce((n, sec) => {
      let slack = 0;
      for (const b of sec.blocks) {
        if (b.kind === 'paragraph') slack += Math.max(0, paragraphLines(b).length - 1);
      }
      return n + slack;
    }, 0);
    return { sections: nonEmptySectionIds(doc), maxPages: expectedTokens(doc).length + tables + lineSplitSlack };
  },
  driver(spec: DocSpec, observe) {
    const { doc } = buildDoc(spec);
    const result = paginateForOracle(doc, observe);
    if (result === null) return;
    observe('sections', [...new Set(result.pages.map((p) => p.sectionId))]);
    observe('pageCount', result.pages.length);
    observe('sectionOrder', result.pages.map((p) => p.sectionId));
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const e = expected as { sections: string[]; maxPages: number };
    const m = byCheckpoint(observations);
    const sectionsSeen = m.get('sections') as string[];
    const count = m.get('pageCount') as number;
    const order = m.get('sectionOrder') as string[];
    const sectionIdsSorted = [...order].sort();
    return (
      requirePagination(m) ??
      differs('sections', 'every non-empty section gets pages', [...sectionsSeen].sort(), [...e.sections].sort()) ??
      (count > e.maxPages
        ? violation('pageCount', `more pages (${count}) than content units (${e.maxPages})`)
        : undefined) ??
      differs('sectionOrder', 'pages grouped by section in order', order, sectionIdsSorted) ??
      pass
    );
  },
});

// ---- 4. tblHeader repetition ----------------------------------------------------------------

oracleProperty({
  id: 'paginator.header-repetition',
  owns: ['packages/paginator/src/paginate.ts#paginateDocument'],
  law: law(
    'Every slice of a split table starts with that table’s leading isHeader rows, in order and still marked isHeader; the table is never lost.',
    'Tables are generated with 0–2 leading header rows.',
  ),
  histories,
  model(spec: DocSpec) {
    const { tableHeaders } = buildDoc(spec);
    return Object.fromEntries(tableHeaders);
  },
  driver(spec: DocSpec, observe) {
    const { doc } = buildDoc(spec);
    const result = paginateForOracle(doc, observe);
    if (result === null) return;
    const slices: { id: string; leading: string[]; bodyRows: number }[] = [];
    const bodyRowsByTable: Record<string, number> = {};
    for (const page of result.pages) {
      for (const b of page.blocks) {
        if (b.kind !== 'table') continue;
        const leadingRows = [];
        let i = 0;
        while (i < b.rows.length && b.rows[i]!.isHeader) leadingRows.push(b.rows[i++]!);
        const bodyRows = b.rows.length - leadingRows.length;
        slices.push({ id: b.id ?? '?', leading: leadingRows.map((r) => rowTokens(r).join('')), bodyRows });
        bodyRowsByTable[b.id ?? '?'] = (bodyRowsByTable[b.id ?? '?'] ?? 0) + bodyRows;
      }
    }
    observe('slices', slices);
    observe('bodyRows', bodyRowsByTable);
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const exp = expected as Record<string, string[]>;
    const m = byCheckpoint(observations);
    const gate = requirePagination(m);
    if (gate) return gate;
    const slices = m.get('slices') as { id: string; leading: string[]; bodyRows: number }[];
    for (const s of slices) {
      const want = exp[s.id];
      const v = differs('slices', `slice of ${s.id} repeats its header rows`, s.leading, want);
      if (v) return v;
    }
    return pass;
  },
});

// ---- 5. page number / totalPages integrity --------------------------------------------------

oracleProperty({
  id: 'paginator.page-numbering',
  owns: ['packages/paginator/src/paginate.ts#paginateDocument'],
  law: law(
    'totalPages equals pages.length on every page and pageNumber strictly increases by one, starting at the first section’s pageNumberStart (default 1).',
    'pageNumberStart is only generated on the first section, so numbering stays monotone.',
  ),
  histories,
  model(spec: DocSpec) {
    return spec.pageNumberStart ?? 1;
  },
  driver(spec: DocSpec, observe) {
    const { doc } = buildDoc(spec);
    const result = paginateForOracle(doc, observe);
    if (result === null) return;
    observe('numbers', result.pages.map((p) => p.pageNumber));
    observe('totals', result.pages.map((p) => p.totalPages));
    observe('count', result.pages.length);
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const m = byCheckpoint(observations);
    const count = m.get('count') as number;
    const start = expected as number;
    return (
      requirePagination(m) ??
      differs('numbers', 'sequential page numbers', m.get('numbers'), Array.from({ length: count }, (_, i) => start + i)) ??
      differs('totals', 'totalPages stamped on every page', m.get('totals'), Array.from({ length: count }, () => count)) ??
      pass
    );
  },
});

// ---- 6. footnote attachment -----------------------------------------------------------------

oracleProperty({
  id: 'paginator.footnote-attachment',
  owns: ['packages/paginator/src/paginate.ts#paginateDocument'],
  law: law(
    'Each footnote referenced by the document is attached to exactly the page that holds its reference, once.',
    'Footnote ids are unique per reference; reservation height is covered by the vertical-fit law.',
  ),
  histories,
  model(spec: DocSpec) {
    const { doc } = buildDoc(spec);
    return Object.keys(doc.footnotes).sort();
  },
  driver(spec: DocSpec, observe) {
    const { doc } = buildDoc(spec);
    const result = paginateForOracle(doc, observe);
    if (result === null) return;
    const attached = result.pages.flatMap((p) => p.footnoteIds);
    observe('attached', [...attached].sort());
    const misplaced: string[] = [];
    for (const p of result.pages) {
      const refs = p.blocks
        .filter((b): b is ParagraphBlock => b.kind === 'paragraph')
        .flatMap((b) => collectFootnoteRefIds(b.children));
      if ([...refs].sort().join() !== [...p.footnoteIds].sort().join()) misplaced.push(`page ${p.pageNumber}`);
    }
    observe('misplaced', misplaced);
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const m = byCheckpoint(observations);
    return (
      requirePagination(m) ??
      differs('attached', 'every footnote attached exactly once', m.get('attached'), expected) ??
      differs('misplaced', 'footnotes live on the page of their reference', m.get('misplaced'), []) ??
      pass
    );
  },
});

// ---- 7. planParagraphSplit (widow/orphan, keepLines) ----------------------------------------

interface PlanSplitSpec {
  readonly lines: readonly number[];
  readonly remaining: number;
  readonly keepLines: boolean;
  readonly widowControl: boolean;
}

const arbPlanSplit: fc.Arbitrary<PlanSplitSpec> = fc.record({
  lines: fc.array(fc.integer({ min: 4, max: 24 }), { minLength: 4, maxLength: 14 }),
  remaining: fc.integer({ min: 1, max: 120 }),
  keepLines: fc.boolean(),
  widowControl: fc.boolean(),
});

oracleProperty({
  id: 'paginator.plan-paragraph-split',
  owns: ['packages/paginator/src/paginate.ts#planParagraphSplit'],
  law: {
    statement:
      'planParagraphSplit returns the full line count when the paragraph fits; returns 0 when keepLines is true or fewer than four lines; applies widow/orphan (>=2 lines per side) unless widowControl is false; otherwise returns the greedy fit count.',
    authority: 'packages/paginator/src/paginate.ts#planParagraphSplit',
    limits: 'remainingPt is treated as a hard ceiling on summed line heights.',
  },
  histories: { arbitrary: arbPlanSplit, runs: 200, fixedSeeds: [3, 42] },
  model(plan: PlanSplitSpec) {
    return referencePlanParagraphSplit(plan.lines, plan.remaining, {
      keepLines: plan.keepLines ? true : undefined,
      widowControl: plan.widowControl,
    });
  },
  driver(plan: PlanSplitSpec, observe) {
    observe(
      'linesToKeep',
      planParagraphSplit(plan.lines, plan.remaining, {
        keepLines: plan.keepLines ? true : undefined,
        widowControl: plan.widowControl,
      }),
    );
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const m = byCheckpoint(observations);
    const k = m.get('linesToKeep') as number;
    if (!Number.isFinite(k) || k < 0 || k > (_plan as PlanSplitSpec).lines.length) {
      return violation('linesToKeep', 'lines to keep must be a finite count within [0, line count]');
    }
    return differs('linesToKeep', 'planParagraphSplit matches widow/orphan contract', k, expected) ?? pass;
  },
});

// ---- 8. splitParagraphAtLines (inline conservation & continuation styles) -----------------

interface SplitInlineSpec {
  readonly body: string;
  readonly fieldText: string;
  readonly linkText: string;
  readonly linesToKeep: number;
  readonly totalLines: number;
}

const wordChunk = fc.array(
  fc.constantFrom('thesis', 'chapter', 'lemma', 'proof', 'figure', 'table', 'margin', 'citation'),
  { minLength: 6, maxLength: 16 },
).map((w) => w.join(' '));

const arbSplitInline: fc.Arbitrary<SplitInlineSpec> = fc
  .record({
    body: wordChunk,
    fieldText: wordChunk,
    linkText: wordChunk,
    totalLines: fc.integer({ min: 4, max: 12 }),
    keepFrac: fc.integer({ min: 1, max: 10 }),
  })
  .map(({ keepFrac, totalLines, ...rest }) => ({
    ...rest,
    totalLines,
    linesToKeep: Math.min(totalLines - 1, Math.max(1, Math.round((keepFrac / 10) * totalLines))),
  }));

function paragraphForSplit(spec: SplitInlineSpec): ParagraphBlock {
  const children: ParagraphBlock['children'] = [
    { kind: 'text', text: `${spec.body} `, style: {} },
    { kind: 'field', fieldType: 'page', fallbackText: spec.fieldText, style: {} },
    { kind: 'text', text: ' ', style: {} },
    {
      kind: 'hyperlink',
      href: 'https://example.test/ref',
      children: [{ kind: 'text', text: spec.linkText, style: {} }],
    },
  ];
  return {
    kind: 'paragraph',
    id: 'split-me',
    headingLevel: 1,
    style: { spaceBeforePt: 9, spaceAfterPt: 8, firstLineIndentPt: 14 },
    pagination: { widowControl: true },
    children,
  };
}

oracleProperty({
  id: 'paginator.split-paragraph',
  owns: [
    'packages/paginator/src/splitParagraph.ts#splitParagraphAtLines',
    'packages/paginator/src/splitParagraph.ts#paragraphPlainText',
  ],
  law: {
    statement:
      'splitParagraphAtLines preserves full plain text across fragments, splits at interior offsets only, drops continuation id/heading/list, strips spaceAfter from the first fragment and spaceBefore/firstLineIndent from the continuation.',
    authority: 'packages/paginator/src/splitParagraph.ts#splitParagraphAtLines',
    limits: 'Returns null when no safe boundary exists; oracle histories use splittable text/field/link inlines.',
  },
  histories: { arbitrary: arbSplitInline, runs: 120, fixedSeeds: [5, 99] },
  model(spec: SplitInlineSpec) {
    const p = paragraphForSplit(spec);
    return {
      fullText: paragraphPlainText(p),
      linesToKeep: spec.linesToKeep,
      totalLines: spec.totalLines,
    };
  },
  driver(spec: SplitInlineSpec, observe) {
    const p = paragraphForSplit(spec);
    const parts = splitParagraphAtLines(p, spec.linesToKeep, spec.totalLines);
    observe('splitOk', parts !== null);
    if (parts === null) {
      observe('concat', '');
      observe('continuationMeta', []);
      observe('firstSpaceAfter', null);
      observe('contSpaceBefore', null);
      return;
    }
    const [head, cont] = parts;
    observe('concat', paragraphPlainText(head) + paragraphPlainText(cont));
    observe('continuationMeta', [cont.id, cont.headingLevel, cont.list]);
    observe('firstSpaceAfter', head.style.spaceAfterPt ?? null);
    observe('contSpaceBefore', cont.style.spaceBeforePt ?? null);
    observe('contFirstIndent', cont.style.firstLineIndentPt ?? null);
  },
  check(plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const e = expected as { fullText: string; linesToKeep: number; totalLines: number };
    const m = byCheckpoint(observations);
    if (!m.get('splitOk')) {
      return pass;
    }
    return (
      differs('concat', 'plain text conserved across split', m.get('concat'), e.fullText) ??
      differs('continuationMeta', 'continuation drops id, heading, list', m.get('continuationMeta'), [undefined, undefined, undefined]) ??
      differs('firstSpaceAfter', 'first fragment drops spaceAfter', m.get('firstSpaceAfter'), null) ??
      differs('contSpaceBefore', 'continuation drops spaceBefore', m.get('contSpaceBefore'), null) ??
      differs('contFirstIndent', 'continuation drops firstLineIndent', m.get('contFirstIndent'), null) ??
      pass
    );
  },
});

// ---- 9. keepNext chain cohesion ---------------------------------------------------------------

interface KeepNextSpec {
  readonly fillers: number;
  readonly pageHeightPt: number;
}

const arbKeepNext: fc.Arbitrary<KeepNextSpec> = fc.record({
  fillers: fc.integer({ min: 2, max: 6 }),
  pageHeightPt: fc.integer({ min: 148, max: 260 }),
});

oracleProperty({
  id: 'paginator.keep-next',
  owns: ['packages/paginator/src/paginate.ts#paginateDocument'],
  law: {
    statement:
      'A paragraph with keepNext and its immediate follower always land on the same page; when the pair fits a fresh page but not the current tail, both move to the next page.',
    authority: 'ECMA-376 §17.3.1 keepNext',
    limits: 'Synthetic measure; follower is a single-line paragraph.',
  },
  histories: { arbitrary: arbKeepNext, runs: 80, fixedSeeds: [7, 88] },
  model(spec: KeepNextSpec) {
    const setup: PageSetup = {
      widthPt: 612,
      heightPt: spec.pageHeightPt,
      orientation: 'portrait',
      marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
      headerDistancePt: 18,
      footerDistancePt: 18,
      columns: 1,
      differentFirstPage: false,
      evenAndOddHeaders: false,
    };
    return computeContentBox(setup).heightPt;
  },
  driver(spec: KeepNextSpec, observe) {
    const filler = (i: number): ParagraphBlock => ({
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [text(fill(`F${i};`, 32))],
    });
    const head: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: { keepNext: true },
      children: [text(fill('HEAD;', 28))],
    };
    const tail: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [text(fill('TAIL;', 18))],
    };
    const doc: FlowDocumentIR = {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      footnotes: {},
      sections: [
        {
          id: 'kn',
          pageSetup: {
            widthPt: 612,
            heightPt: spec.pageHeightPt,
            orientation: 'portrait',
            marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
            headerDistancePt: 18,
            footerDistancePt: 18,
            columns: 1,
            differentFirstPage: false,
            evenAndOddHeaders: false,
          },
          blocks: [...Array.from({ length: spec.fillers }, (_, i) => filler(i)), head, tail],
        },
      ],
    };
    const result = paginateForOracle(doc, observe);
    if (result === null) return;
    const pageOf = (token: string) =>
      result.pages.find((p) =>
        p.blocks.some((b) => b.kind === 'paragraph' && paragraphText(b).includes(token)),
      )?.pageNumber;
    observe('headPage', pageOf('HEAD;') ?? -1);
    observe('tailPage', pageOf('TAIL;') ?? -1);
  },
  check(_plan, observations: ReadonlyArray<Observation>): Verdict {
    const m = byCheckpoint(observations);
    return (
      requirePagination(m) ??
      (m.get('headPage') !== m.get('tailPage')
        ? violation('headPage', 'keepNext heading and follower must share a page')
        : undefined) ??
      pass
    );
  },
});
