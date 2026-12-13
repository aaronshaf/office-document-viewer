import { describe, expect, it } from 'vitest';
import type { OfficeDocumentIR } from '@office-document-viewer/core';
import { formatApaCitation, formatBibTeX } from '../citation';
import { gridToCsv, gridToTsv, htmlTableToGrid } from '../exportTable';

interface FakeCell {
  readonly textContent: string;
  readonly colSpan?: number;
  readonly rowSpan?: number;
}

/** Builds the minimal table shape `htmlTableToGrid` reads, so span expansion runs without a DOM. */
function fakeTable(rows: readonly (readonly FakeCell[])[]): HTMLTableElement {
  const table = {
    rows: rows.map((cells) => ({
      cells: cells.map((cell) => ({
        textContent: cell.textContent,
        colSpan: cell.colSpan ?? 1,
        rowSpan: cell.rowSpan ?? 1,
      })),
    })),
  };
  return table as unknown as HTMLTableElement;
}

function fakeDoc(overrides: {
  readonly title?: string;
  readonly author?: string;
  readonly createdAt?: string;
  readonly modifiedAt?: string;
  readonly format?: OfficeDocumentIR['format'];
}): OfficeDocumentIR {
  return {
    kind: 'flow',
    format: overrides.format ?? 'docx',
    metadata: {
      ...(overrides.title === undefined ? {} : { title: overrides.title }),
      ...(overrides.author === undefined ? {} : { author: overrides.author }),
      ...(overrides.createdAt === undefined ? {} : { createdAt: overrides.createdAt }),
      ...(overrides.modifiedAt === undefined ? {} : { modifiedAt: overrides.modifiedAt }),
    },
  } as unknown as OfficeDocumentIR;
}

describe('gridToCsv', () => {
  it('joins plain cells with commas and rows with newlines', () => {
    expect(
      gridToCsv([
        ['a', 'b'],
        ['1', '2'],
      ]),
    ).toBe('a,b\n1,2');
  });

  it('quotes cells containing commas', () => {
    expect(gridToCsv([['Smith, J', 'x']])).toBe('"Smith, J",x');
  });

  it('doubles embedded quotes and quotes the cell', () => {
    expect(gridToCsv([['say "hi"', 'plain']])).toBe('"say ""hi""",plain');
  });

  it('quotes cells containing newlines and carriage returns', () => {
    expect(gridToCsv([['line one\nline two', 'a\rb']])).toBe('"line one\nline two","a\rb"');
  });

  it('returns an empty string for an empty grid', () => {
    expect(gridToCsv([])).toBe('');
  });
});

describe('gridToTsv', () => {
  it('joins cells with tabs and rows with newlines', () => {
    expect(
      gridToTsv([
        ['a', 'b'],
        ['1', '2'],
      ]),
    ).toBe('a\tb\n1\t2');
  });

  it('replaces tabs and line breaks inside cells with spaces', () => {
    expect(gridToTsv([['x\ty', 'p\nq', 'r\r\ns']])).toBe('x y\tp q\tr s');
  });

  it('does not quote fields, leaving commas and quotes untouched', () => {
    expect(gridToTsv([['a, "b"', 'c']])).toBe('a, "b"\tc');
  });
});

describe('htmlTableToGrid', () => {
  it('normalizes inner whitespace in cell text', () => {
    const grid = htmlTableToGrid(fakeTable([[{ textContent: '  Mean \n  value ' }]]));
    expect(grid).toEqual([['Mean value']]);
  });

  it('repeats a colspan cell across every column it covers', () => {
    const grid = htmlTableToGrid(
      fakeTable([
        [{ textContent: 'Title', colSpan: 3 }],
        [{ textContent: 'a' }, { textContent: 'b' }, { textContent: 'c' }],
      ]),
    );
    expect(grid).toEqual([
      ['Title', 'Title', 'Title'],
      ['a', 'b', 'c'],
    ]);
  });

  it('places cells under a rowspan from an earlier row', () => {
    const grid = htmlTableToGrid(
      fakeTable([
        [{ textContent: 'Group', rowSpan: 2 }, { textContent: 'x' }],
        [{ textContent: 'y' }],
      ]),
    );
    expect(grid).toEqual([
      ['Group', 'x'],
      ['Group', 'y'],
    ]);
  });

  it('expands a combined rowspan and colspan into a rectangular block', () => {
    const grid = htmlTableToGrid(
      fakeTable([
        [{ textContent: 'H', rowSpan: 2, colSpan: 2 }, { textContent: 'c' }],
        [{ textContent: 'd' }],
        [{ textContent: 'e' }, { textContent: 'f' }, { textContent: 'g' }],
      ]),
    );
    expect(grid).toEqual([
      ['H', 'H', 'c'],
      ['H', 'H', 'd'],
      ['e', 'f', 'g'],
    ]);
  });

  it('pads short rows so the grid is rectangular', () => {
    const grid = htmlTableToGrid(
      fakeTable([[{ textContent: 'a' }, { textContent: 'b' }], [{ textContent: 'c' }]]),
    );
    expect(grid).toEqual([
      ['a', 'b'],
      ['c', ''],
    ]);
  });
});

describe('formatBibTeX', () => {
  it('builds a @misc entry with title, author, year and note', () => {
    const entry = formatBibTeX(
      fakeDoc({ title: 'Quarterly Results', author: 'Jane Doe', modifiedAt: '2024-05-01T10:00:00Z' }),
    );
    expect(entry).toBe(
      [
        '@misc{doe2024quarterly,',
        '  title = {Quarterly Results},',
        '  author = {Jane Doe},',
        '  year = {2024},',
        '  note = {DOCX document}',
        '}',
      ].join('\n'),
    );
  });

  it('uses the fallback title when the metadata has none', () => {
    const entry = formatBibTeX(fakeDoc({}), 'thesis.odt');
    expect(entry).toContain('  title = {thesis.odt}');
    expect(entry).toContain('note = {DOCX document}');
  });

  it('falls back to createdAt for the year and omits year when no date exists', () => {
    expect(formatBibTeX(fakeDoc({ title: 'A', createdAt: '2019-01-02' }))).toContain(
      'year = {2019}',
    );
    expect(formatBibTeX(fakeDoc({ title: 'A' }))).not.toContain('year');
  });

  it('escapes BibTeX-special characters in values', () => {
    const entry = formatBibTeX(fakeDoc({ title: 'Costs {20%} & \\ rates' }));
    expect(entry).toContain('title = {Costs \\{20\\%\\} \\& \\textbackslash{} rates}');
  });

  it('builds an ASCII-only cite key, folding diacritics out of the surname', () => {
    const entry = formatBibTeX(
      fakeDoc({ title: 'Éclair study', author: 'Zoë Müller', modifiedAt: '2021-06-30' }),
    );
    expect(entry.split('\n')[0]).toBe('@misc{muller2021eclair,');
  });

  it('derives the cite key from the untitled placeholder when there is no metadata', () => {
    expect(formatBibTeX(fakeDoc({})).split('\n')[0]).toBe('@misc{untitled,');
  });

  it('uses a generic cite key when the title has no ASCII letters or digits', () => {
    expect(formatBibTeX(fakeDoc({ title: '—' })).split('\n')[0]).toBe('@misc{document,');
  });
});

describe('formatApaCitation', () => {
  it('produces Author (Year). Title [Format document].', () => {
    expect(
      formatApaCitation(
        fakeDoc({ title: 'Quarterly Results', author: 'Jane Doe', modifiedAt: '2024-05-01' }),
      ),
    ).toBe('Doe, J. (2024). Quarterly Results. [DOCX document].');
  });

  it('formats several authors with an ampersand before the last', () => {
    expect(
      formatApaCitation(
        fakeDoc({ title: 'Joint work', author: 'Ada Lovelace; Alan Turing', modifiedAt: '2020-01-01' }),
      ),
    ).toBe('Lovelace, A., & Turing, A. (2020). Joint work. [DOCX document].');
  });

  it('uses n.d. when no date is available', () => {
    expect(formatApaCitation(fakeDoc({ title: 'Notes', author: 'Jane Doe' }))).toBe(
      'Doe, J. (n.d.). Notes. [DOCX document].',
    );
  });

  it('puts the title in the author position when there is no author', () => {
    expect(
      formatApaCitation(fakeDoc({ title: 'Anonymous report', modifiedAt: '2018-03-04' }), undefined),
    ).toBe('Anonymous report (2018). [DOCX document].');
  });

  it('does not add a second period after a title that already ends in punctuation', () => {
    expect(
      formatApaCitation(
        fakeDoc({ title: 'Why it works?', author: 'Jane Doe', modifiedAt: '2024-01-01', format: 'odp' }),
      ),
    ).toBe('Doe, J. (2024). Why it works? [ODP document].');
  });
});
