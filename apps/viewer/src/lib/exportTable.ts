/**
 * Table export helpers for the Academic Index. Pure functions over a rendered table: the grid
 * expansion reads only `rows`, `cells`, `colSpan`, `rowSpan` and `textContent`, and the
 * serializers are string-in/string-out, so they run without a DOM.
 */

export type TableGrid = string[][];

/** The subset of a table cell that grid expansion reads. */
interface GridCellLike {
  readonly textContent: string | null;
  readonly colSpan: number;
  readonly rowSpan: number;
}

/** Collapses inner whitespace (including line breaks from wrapped cell text) to single spaces. */
function normalizeCellText(text: string | null): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Expands a rendered table into a rectangular grid. A cell that spans several columns or rows
 * repeats its text in every grid position it covers, so each row of the grid still lines up with
 * the table's columns. `rowSpan="0"` spans to the end of the table, matching HTML semantics. A
 * span that runs past the last row is clipped to the table's rows, and short rows are padded with
 * empty strings so the result is always rectangular.
 */
export function htmlTableToGrid(table: HTMLTableElement): TableGrid {
  const rows = Array.from(table.rows) as unknown as readonly {
    readonly cells: ArrayLike<GridCellLike>;
  }[];
  const sparse: (string | undefined)[][] = rows.map(() => []);

  rows.forEach((row, rowIndex) => {
    const line = sparse[rowIndex];
    if (line === undefined) {
      return;
    }
    let column = 0;
    for (const cell of Array.from(row.cells)) {
      // Skip columns already claimed by a rowspan from an earlier row.
      while (line[column] !== undefined) {
        column += 1;
      }
      const text = normalizeCellText(cell.textContent);
      const colSpan = Math.max(1, Math.floor(cell.colSpan) || 1);
      const requestedRowSpan = Math.floor(cell.rowSpan);
      const rowSpan =
        requestedRowSpan === 0 ? rows.length - rowIndex : Math.max(1, requestedRowSpan || 1);
      const rowEnd = Math.min(rows.length, rowIndex + rowSpan);
      for (let r = rowIndex; r < rowEnd; r += 1) {
        const target = sparse[r];
        if (target === undefined) {
          continue;
        }
        for (let c = column; c < column + colSpan; c += 1) {
          target[c] = text;
        }
      }
      column += colSpan;
    }
  });

  const width = sparse.reduce((max, line) => Math.max(max, line.length), 0);
  return sparse.map((line) => Array.from({ length: width }, (_, c) => line[c] ?? ''));
}

const CSV_NEEDS_QUOTES = /[",\r\n]/;

function csvField(value: string): string {
  return CSV_NEEDS_QUOTES.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** RFC 4180 CSV: quotes fields containing commas, quotes, or line breaks; lines joined with `\n`. */
export function gridToCsv(grid: readonly (readonly string[])[]): string {
  return grid.map((row) => row.map(csvField).join(',')).join('\n');
}

/** TSV: tabs and line breaks inside cells become spaces so every cell stays on one line. */
export function gridToTsv(grid: readonly (readonly string[])[]): string {
  return grid
    .map((row) => row.map((cell) => cell.replace(/\r\n|[\t\r\n]/g, ' ')).join('\t'))
    .join('\n');
}
