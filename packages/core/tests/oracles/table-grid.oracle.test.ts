import fc from 'fast-check';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { EMPTY_RELATIONSHIPS } from '../../src/archive/opc.js';
import { DiagnosticCollector } from '../../src/diagnostics.js';
import type { DocxContext } from '../../src/formats/docx/context.js';
import { parseCellBlocks } from '../../src/formats/docx/blocks.js';
import { EMPTY_NUMBERING, NumberingState, emptyStyleSheet, parseTable, parseXml, type TableBlock } from '../../src/index.js';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

interface XmlCellSpec {
  readonly colSpan: number;
  readonly vMerge?: 'restart' | 'continue';
}

interface TableRowPlan {
  readonly isHeader: boolean;
  readonly cantSplit: boolean;
  readonly cells: readonly XmlCellSpec[];
}

interface TablePlan {
  readonly cols: number;
  readonly rows: readonly TableRowPlan[];
}

interface GridAnchor {
  r: number;
  c: number;
  rowSpan: number;
  colSpan: number;
}

function buildTablePlan(rows: number, cols: number, rolls: readonly number[]): TablePlan {
  const openMerges = new Map<number, { span: number; rowsLeft: number }>();
  let roll = 0;
  const next = (mod: number): number => {
    const v = rolls[roll++] ?? 0;
  return mod <= 1 ? 0 : Math.abs(v) % mod;
  };

  const rowPlans: TableRowPlan[] = [];
  for (let r = 0; r < rows; r++) {
    const cells: XmlCellSpec[] = [];
    let col = 0;
    const touched = new Set<number>();
    while (col < cols) {
      const continuing = openMerges.get(col);
      if (continuing !== undefined) {
        cells.push({ colSpan: continuing.span, vMerge: 'continue' });
        touched.add(col);
        continuing.rowsLeft -= 1;
        if (continuing.rowsLeft <= 0) openMerges.delete(col);
        col += continuing.span;
        continue;
      }

      const maxSpan = Math.min(3, cols - col);
      const colSpan = 1 + next(maxSpan);
      const canStartVMerge = r < rows - 1 && next(3) === 0;
      if (canStartVMerge) {
        const maxLen = rows - r;
        const mergeLen = 1 + next(maxLen);
        cells.push({ colSpan, vMerge: 'restart' });
        openMerges.set(col, { span: colSpan, rowsLeft: mergeLen - 1 });
      } else {
        cells.push({ colSpan });
        openMerges.delete(col);
      }
      touched.add(col);
      col += colSpan;
    }

    for (const key of [...openMerges.keys()]) {
      if (!touched.has(key)) openMerges.delete(key);
    }

    rowPlans.push({
      isHeader: next(2) === 1,
      cantSplit: next(2) === 1,
      cells,
    });
  }

  return { cols, rows: rowPlans };
}

function modelAnchors(plan: TablePlan): GridAnchor[] {
  const anchors: GridAnchor[] = [];
  const openMerges = new Map<number, number>();
  for (let ri = 0; ri < plan.rows.length; ri++) {
    const row = plan.rows[ri]!;
    let col = 0;
    const touched = new Set<number>();
    for (const cell of row.cells) {
      if (cell.vMerge === 'continue') {
        const idx = openMerges.get(col);
        if (idx !== undefined) anchors[idx]!.rowSpan += 1;
        touched.add(col);
        col += cell.colSpan;
        continue;
      }
      const idx = anchors.length;
      anchors.push({ r: ri, c: col, rowSpan: 1, colSpan: cell.colSpan });
      if (cell.vMerge === 'restart') openMerges.set(col, idx);
      else openMerges.delete(col);
      touched.add(col);
      col += cell.colSpan;
    }
    for (const key of [...openMerges.keys()]) {
      if (!touched.has(key)) openMerges.delete(key);
    }
  }
  return anchors;
}

function occupancyFromAnchors(plan: TablePlan, anchors: readonly GridAnchor[]): boolean[][] {
  const grid = Array.from({ length: plan.rows.length }, () => Array.from({ length: plan.cols }, () => false));
  for (const a of anchors) {
    for (let dr = 0; dr < a.rowSpan; dr++) {
      for (let dc = 0; dc < a.colSpan; dc++) {
        grid[a.r + dr]![a.c + dc] = true;
      }
    }
  }
  return grid;
}

function tablePlanToXml(plan: TablePlan): string {
  const gridCols = Array.from({ length: plan.cols }, () => '<w:gridCol w:w="1440"/>').join('');
  const rowXml = plan.rows
    .map((row) => {
      const trPr: string[] = [];
      if (row.isHeader) trPr.push('<w:tblHeader/>');
      if (row.cantSplit) trPr.push('<w:cantSplit/>');
      const trPrBlock = trPr.length > 0 ? `<w:trPr>${trPr.join('')}</w:trPr>` : '';
      const cells = row.cells
        .map((cell) => {
          const tcPr: string[] = [];
          if (cell.colSpan > 1) tcPr.push(`<w:gridSpan w:val="${cell.colSpan}"/>`);
          if (cell.vMerge !== undefined) {
            tcPr.push(`<w:vMerge w:val="${cell.vMerge === 'restart' ? 'restart' : 'continue'}"/>`);
          }
          const tcPrBlock = tcPr.length > 0 ? `<w:tcPr>${tcPr.join('')}</w:tcPr>` : '';
          return `<w:tc>${tcPrBlock}<w:p/></w:tc>`;
        })
        .join('');
      return `<w:tr>${trPrBlock}${cells}</w:tr>`;
    })
    .join('');
  return `<w:tbl xmlns:w="${W_NS}"><w:tblPr/><w:tblGrid>${gridCols}</w:tblGrid>${rowXml}</w:tbl>`;
}

function makeTestContext(): DocxContext {
  return {
    archive: { parts: new Map(), totalBytes: 0, lowerIndex: new Map() },
    theme: undefined,
    styles: emptyStyleSheet(),
    numbering: new NumberingState(EMPTY_NUMBERING),
    diagnostics: new DiagnosticCollector(),
    assets: {},
    counters: { footnote: 0, endnote: 0, paragraph: 0 },
    headerFooterCache: new Map(),
    partPath: 'word/document.xml',
    rels: EMPTY_RELATIONSHIPS,
    table: undefined,
    fieldStack: [],
  };
}

function parseTableFromPlan(plan: TablePlan): TableBlock {
  const root = parseXml(tablePlanToXml(plan));
  return parseTable(root, makeTestContext(), parseCellBlocks);
}

function occupancyFromParsed(plan: TablePlan, table: TableBlock): boolean[][] | string {
  const rows = plan.rows.length;
  const cols = plan.cols;
  const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => false));
  if (table.rows.length !== rows) return `row count ${table.rows.length} !== ${rows}`;

  for (let r = 0; r < rows; r++) {
    const row = table.rows[r]!;
    if (row.isHeader !== plan.rows[r]!.isHeader) {
      return `row ${r} isHeader mismatch`;
    }
    if (row.cantSplit !== plan.rows[r]!.cantSplit) {
      return `row ${r} cantSplit mismatch`;
    }

    let col = 0;
    let cellIdx = 0;
    while (col < cols) {
      while (col < cols && grid[r]![col]) col++;
      if (col >= cols) break;
      const cell = row.cells[cellIdx++];
      if (cell === undefined) return `row ${r} missing cell at col ${col}`;
      if (cell.colSpan < 1 || cell.rowSpan < 1) return `invalid span at row ${r}`;
      if (col + cell.colSpan > cols || r + cell.rowSpan > rows) return `cell out of bounds at row ${r}`;
      for (let dr = 0; dr < cell.rowSpan; dr++) {
        for (let dc = 0; dc < cell.colSpan; dc++) {
          const rr = r + dr;
          const cc = col + dc;
          if (grid[rr]![cc]) return `overlap at (${rr},${cc})`;
          grid[rr]![cc] = true;
        }
      }
      col += cell.colSpan;
    }
    if (cellIdx !== row.cells.length) return `row ${r} has ${row.cells.length - cellIdx} extra cells`;
    if (grid[r]!.some((covered) => !covered)) return `row ${r} has uncovered columns`;
  }
  return grid;
}

const arbTablePlan: fc.Arbitrary<TablePlan> = fc
  .tuple(
    fc.integer({ min: 1, max: 6 }),
    fc.integer({ min: 1, max: 6 }),
    fc.array(fc.integer({ min: -10000, max: 10000 }), { minLength: 80, maxLength: 80 }),
  )
  .map(([rows, cols, rolls]) => buildTablePlan(rows, cols, rolls));

oracleProperty({
  id: 'table.grid-span-vmerge-coverage',
  law: {
    statement:
      'parseTable lays out cells on an R×C grid with no overlaps or holes; colSpan/rowSpan stay in bounds; tblHeader and cantSplit mirror the source XML rows.',
    authority: 'core/src/formats/docx/table.ts#parseTable',
    limits: 'Synthetic tables up to 6×6 with gridSpan ≤3 and generated vMerge chains.',
  },
  histories: {
    arbitrary: arbTablePlan,
    runs: 80,
    fixedSeeds: [11, 4242],
  },
  model(plan) {
    const anchors = modelAnchors(plan);
    const expectedGrid = occupancyFromAnchors(plan, anchors);
    const hole = expectedGrid.some((row) => row.some((covered) => !covered));
    return {
      anchors,
      expectedGrid,
      expectedComplete: !hole,
      headerFlags: plan.rows.map((r) => r.isHeader),
      cantSplitFlags: plan.rows.map((r) => r.cantSplit),
    };
  },
  driver(plan, observe) {
    const table = parseTableFromPlan(plan);
    observe('parsed', table);
    observe('occupancy', occupancyFromParsed(plan, table));
  },
  check(plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const byCp = new Map(observations.map((o) => [o.checkpoint, o.value]));
    const occupancy = byCp.get('occupancy');
    if (typeof occupancy === 'string') {
      return violation('occupancy', 'grid layout', occupancy, 'valid occupancy grid');
    }
    if (!expected.expectedComplete) {
      return violation('expectedGrid', 'generator invariant', 'plan with holes', 'complete coverage');
    }
    for (let r = 0; r < plan.rows.length; r++) {
      for (let c = 0; c < plan.cols; c++) {
        if (occupancy[r]![c] !== expected.expectedGrid[r]![c]) {
          return violation('occupancy', 'cell coverage', occupancy, expected.expectedGrid);
        }
      }
    }
    const table = byCp.get('parsed') as TableBlock;
    return (
      differs('headerFlags', 'w:tblHeader flags', table.rows.map((row) => row.isHeader), expected.headerFlags) ??
      differs('cantSplitFlags', 'w:cantSplit flags', table.rows.map((row) => row.cantSplit), expected.cantSplitFlags) ??
      pass
    );
  },
});