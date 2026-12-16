import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import type {
  BlockNode,
  InlineNode,
  OfficeDocumentIR,
  ParagraphBlock,
  PdfDocumentIR,
  PdfOutlineItem,
  PdfPage,
  TableBlock,
} from '@office-document-viewer/core';
import { formatApaCitation, formatBibTeX } from '../citation';
import { gridToCsv, gridToTsv, htmlTableToGrid } from '../exportTable';
import {
  EncryptedDocumentError,
  FriendlyLoadError,
  describeSource,
  loadDocument,
  parseDocumentInWorker,
  resolveRemoteUrl,
} from '../load';
import { buildPdfOutline, pdfPageDomId } from '../outline';
import { pdfToMarkdown } from '../pdfExport';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

interface FakeCell {
  readonly textContent: string | null;
  readonly colSpan?: number;
  readonly rowSpan?: number;
}

/** Minimal table shape `htmlTableToGrid` reads, so span expansion runs without a DOM. */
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

const PAGE_BOX = { x0: 0, y0: 0, x1: 612, y1: 792 } as const;

function textRun(text: string): InlineNode {
  return { kind: 'text', text, style: {} };
}

function paragraph(
  text: string,
  headingLevel?: ParagraphBlock['headingLevel'],
): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children: [textRun(text)],
    ...(headingLevel === undefined ? {} : { headingLevel }),
  };
}

function paragraphWithChildren(
  children: readonly InlineNode[],
  headingLevel?: ParagraphBlock['headingLevel'],
): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children,
    ...(headingLevel === undefined ? {} : { headingLevel }),
  };
}

function tableBlock(grid: readonly (readonly string[])[]): TableBlock {
  return {
    kind: 'table',
    columnWidthsPt: grid[0]?.map(() => 80) ?? [],
    rows: grid.map((row, rowIndex) => ({
      isHeader: rowIndex === 0,
      cantSplit: false,
      cells: row.map((text) => ({
        colSpan: 1,
        rowSpan: 1,
        blocks: [paragraph(text)],
      })),
    })),
  };
}

function emptyPage(pageNumber: number, blocks: readonly BlockNode[] = []): PdfPage {
  return {
    pageNumber,
    widthPt: 612,
    heightPt: 792,
    mediaBox: PAGE_BOX,
    cropBox: PAGE_BOX,
    rotateDeg: 0,
    userUnit: 1,
    textSpans: [],
    paths: [],
    images: [],
    annotations: [],
    blocks,
  };
}

function pdfDoc(options: {
  readonly pages?: readonly PdfPage[];
  readonly outlines?: readonly PdfOutlineItem[];
  readonly metadata?: PdfDocumentIR['metadata'];
} = {}): PdfDocumentIR {
  return {
    kind: 'pdf',
    format: 'pdf',
    pdfVersion: '1.7',
    metadata: options.metadata ?? {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    pages: options.pages ?? [emptyPage(1)],
    ...(options.outlines === undefined ? {} : { outlines: options.outlines }),
  };
}

function fileLike(name: string, bytes: Uint8Array = new Uint8Array()): File {
  return {
    name,
    arrayBuffer: async () => Uint8Array.from(bytes).buffer,
  } as File;
}

describe('formatBibTeX', () => {
  it('omits author and year when metadata is empty and uses the untitled cite key', () => {
    const entry = formatBibTeX(fakeDoc({}));
    expect(entry).toBe(
      ['@misc{untitled,', '  title = {Untitled document},', '  note = {DOCX document}', '}'].join(
        '\n',
      ),
    );
    expect(entry).not.toContain('author');
    expect(entry).not.toContain('year');
  });

  it('joins several authors with "and" and prefers modifiedAt over createdAt', () => {
    const entry = formatBibTeX(
      fakeDoc({
        title: 'Joint Study',
        author: 'Ada Lovelace; Alan Turing and Grace Hopper',
        createdAt: '2010-01-01',
        modifiedAt: '2022-11-02',
        format: 'odt',
      }),
    );
    expect(entry).toContain('author = {Ada Lovelace and Alan Turing and Grace Hopper}');
    expect(entry).toContain('year = {2022}');
    expect(entry).toContain('note = {ODT document}');
    expect(entry.split('\n')[0]).toBe('@misc{lovelace2022joint,');
  });

  it('escapes every BibTeX-special character, including dollars, hashes, tildes and carets', () => {
    const entry = formatBibTeX(
      fakeDoc({ title: 'A {cost} of 10% & $5 #id_1 ~ ^ \\x' }),
    );
    expect(entry).toContain(
      'title = {A \\{cost\\} of 10\\% \\& \\$5 \\#id\\_1 \\textasciitilde{} \\textasciicircum{} \\textbackslash{}x}',
    );
  });

  it('accepts "Surname, Given" author order and folds punctuation out of the cite key', () => {
    const entry = formatBibTeX(
      fakeDoc({
        title: 'Q3 / Forecast',
        author: 'Doe, Jane Q',
        modifiedAt: 'Year 1999 report',
        format: 'pptx',
      }),
    );
    expect(entry.split('\n')[0]).toBe('@misc{doe1999q3,');
    expect(entry).toContain('author = {Doe, Jane Q}');
    expect(entry).toContain('note = {PPTX document}');
  });

  it('uses the fallback title, collapsing inner whitespace, when metadata title is blank', () => {
    const entry = formatBibTeX(fakeDoc({ title: '   ' }), '  annual\nreport  ');
    expect(entry).toContain('title = {annual report}');
  });

  it('uses a generic cite key when neither author nor title yield ASCII letters', () => {
    expect(formatBibTeX(fakeDoc({ title: '—', author: '***' })).split('\n')[0]).toBe(
      '@misc{document,',
    );
  });
});

describe('formatApaCitation', () => {
  it('formats a comma-style name, n.d. with no date, and the PDF label', () => {
    expect(formatApaCitation(fakeDoc({ title: 'Notes', author: 'Hopper, Grace', format: 'pdf' }))).toBe(
      'Hopper, G. (n.d.). Notes. [PDF document].',
    );
  });

  it('uses an ampersand before the last of three authors', () => {
    expect(
      formatApaCitation(
        fakeDoc({
          title: 'Team paper',
          author: 'Ada Lovelace and Alan Turing; Grace Hopper',
          modifiedAt: '2020-02-02',
        }),
      ),
    ).toBe('Lovelace, A., Turing, A., & Hopper, G. (2020). Team paper. [DOCX document].');
  });

  it('keeps a bare surname when no given name can be derived', () => {
    expect(
      formatApaCitation(fakeDoc({ title: 'Solo', author: 'Plato', createdAt: '0380-01-01' })),
    ).toBe('Plato (0380). Solo. [DOCX document].');
  });

  it('puts a punctuated title in the author position and does not add a second period', () => {
    expect(
      formatApaCitation(
        fakeDoc({ title: 'Why now!', modifiedAt: '2018-03-04', format: 'odp' }),
        undefined,
      ),
    ).toBe('Why now! (2018). [ODP document].');
  });

  it('uses the fallback title for an empty document', () => {
    expect(formatApaCitation(fakeDoc({}), 'slides.pptx')).toBe(
      'slides.pptx (n.d.). [DOCX document].',
    );
  });
});

describe('gridToCsv', () => {
  it('serializes a rectangular grid, quoting commas, quotes and line breaks', () => {
    expect(
      gridToCsv([
        ['Name', 'Note'],
        ['Smith, J', 'say "hi"'],
        ['wrap', 'line one\nline two'],
      ]),
    ).toBe('Name,Note\n"Smith, J","say ""hi"""\nwrap,"line one\nline two"');
  });

  it('returns an empty string for an empty grid and a blank line for a single empty row', () => {
    expect(gridToCsv([])).toBe('');
    expect(gridToCsv([[]])).toBe('');
    expect(gridToCsv([['', '']])).toBe(',');
  });
});

describe('gridToTsv', () => {
  it('joins with tabs and flattens tabs and line breaks inside cells', () => {
    expect(
      gridToTsv([
        ['a', 'b'],
        ['x\ty', 'p\r\nq'],
      ]),
    ).toBe('a\tb\nx y\tp q');
  });

  it('leaves commas and quotes untouched and serializes an empty grid as empty', () => {
    expect(gridToTsv([['a, "b"', 'c']])).toBe('a, "b"\tc');
    expect(gridToTsv([])).toBe('');
  });
});

describe('htmlTableToGrid', () => {
  it('returns an empty grid for a table with no rows', () => {
    expect(htmlTableToGrid(fakeTable([]))).toEqual([]);
  });

  it('treats null cell text as empty, collapses whitespace, and pads short rows', () => {
    expect(
      htmlTableToGrid(
        fakeTable([
          [{ textContent: null }, { textContent: '  Mean \n  value ' }],
          [{ textContent: 'only' }],
        ]),
      ),
    ).toEqual([
      ['', 'Mean value'],
      ['only', ''],
    ]);
  });

  it('repeats colspan and rowspan text so every row stays aligned', () => {
    expect(
      htmlTableToGrid(
        fakeTable([
          [{ textContent: 'H', rowSpan: 2, colSpan: 2 }, { textContent: 'c' }],
          [{ textContent: 'd' }],
          [{ textContent: 'e' }, { textContent: 'f' }, { textContent: 'g' }],
        ]),
      ),
    ).toEqual([
      ['H', 'H', 'c'],
      ['H', 'H', 'd'],
      ['e', 'f', 'g'],
    ]);
  });

  it('treats rowspan 0 as spanning to the last row, matching HTML semantics', () => {
    expect(
      htmlTableToGrid(
        fakeTable([
          [{ textContent: 'A', rowSpan: 0 }, { textContent: 'b' }],
          [{ textContent: 'c' }],
          [{ textContent: 'd' }],
        ]),
      ),
    ).toEqual([
      ['A', 'b'],
      ['A', 'c'],
      ['A', 'd'],
    ]);
  });

  it('clips a rowspan that runs past the last row and treats a zero colspan as one column', () => {
    expect(
      htmlTableToGrid(
        fakeTable([
          [{ textContent: 'A', rowSpan: 99, colSpan: 0 }, { textContent: 'b' }],
        ]),
      ),
    ).toEqual([['A', 'b']]);
  });
});

describe('pdfPageDomId', () => {
  it('names rendered pages with a stable 1-based DOM id', () => {
    expect(pdfPageDomId(1)).toBe('odv-pdf-page-1');
    expect(pdfPageDomId(8)).toBe('odv-pdf-page-8');
  });
});

describe('buildPdfOutline', () => {
  it('returns an empty list for a document with no bookmarks and no headings', () => {
    expect(buildPdfOutline(pdfDoc({ pages: [] }))).toEqual([]);
    expect(buildPdfOutline(pdfDoc({ pages: [emptyPage(1), emptyPage(2)] }))).toEqual([]);
  });

  it('flattens nested bookmarks depth-first, skipping blank titles and clamping levels', () => {
    const outline = buildPdfOutline(
      pdfDoc({
        outlines: [
          {
            title: '  Chapter 1  ',
            targetPage: 1,
            children: [
              {
                title: '   ',
                children: [{ title: 'Deep', targetPage: 2, href: 'https://example.com/a', children: [] }],
              },
              { title: 'Section 1.1', targetPage: 1, children: [] },
            ],
          },
          { title: 'External only', href: 'https://example.com/b', children: [] },
          {
            title: 'L1',
            children: [
              {
                title: 'L2',
                children: [
                  {
                    title: 'L3',
                    children: [
                      {
                        title: 'L4',
                        children: [
                          {
                            title: 'L5',
                            children: [{ title: 'L6', children: [{ title: 'L7', children: [] }] }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(outline.map((item) => [item.level, item.text, item.targetPage, item.href])).toEqual([
      [1, 'Chapter 1', 1, undefined],
      [3, 'Deep', 2, 'https://example.com/a'],
      [2, 'Section 1.1', 1, undefined],
      [1, 'External only', undefined, 'https://example.com/b'],
      [1, 'L1', undefined, undefined],
      [2, 'L2', undefined, undefined],
      [3, 'L3', undefined, undefined],
      [4, 'L4', undefined, undefined],
      [5, 'L5', undefined, undefined],
      [6, 'L6', undefined, undefined],
      [6, 'L7', undefined, undefined],
    ]);
    expect(new Set(outline.map((item) => item.id)).size).toBe(outline.length);
    expect(outline[0]?.id).toBe('odv-pdf-outline-0');
  });

  it('falls back to reading-order headings, including nested inline text, when bookmarks are absent', () => {
    const outline = buildPdfOutline(
      pdfDoc({
        pages: [
          emptyPage(1, [
            paragraph('Introduction', 1),
            paragraph('   ', 2),
            paragraphWithChildren(
              [
                {
                  kind: 'hyperlink',
                  href: '#sec',
                  external: false,
                  children: [textRun('  Nested  '), textRun('heading')],
                },
              ],
              2,
            ),
            { kind: 'pageBreak' },
            tableBlock([['not a heading']]),
          ]),
          emptyPage(2, [paragraph('Conclusion', 1), paragraph('Body copy')]),
        ],
      }),
    );
    expect(outline.map((item) => [item.level, item.text, item.targetPage])).toEqual([
      [1, 'Introduction', 1],
      [2, 'Nested heading', 1],
      [1, 'Conclusion', 2],
    ]);
  });
});

describe('pdfToMarkdown', () => {
  it('exports an empty document as an empty string', () => {
    expect(pdfToMarkdown(pdfDoc({ pages: [] }))).toBe('');
    expect(pdfToMarkdown(pdfDoc({ pages: [emptyPage(1), emptyPage(2)] }))).toBe('');
  });

  it('concatenates reconstructed blocks across pages, including headings and a markdown table', () => {
    const markdown = pdfToMarkdown(
      pdfDoc({
        metadata: { title: 'Two-page notes', author: 'Ada Lovelace' },
        pages: [
          emptyPage(1, [paragraph('First page', 1), paragraph('Alpha paragraph')]),
          emptyPage(2, [
            paragraph('Second page', 1),
            tableBlock([
              ['Name', 'Value'],
              ['a|b', '2'],
            ]),
          ]),
        ],
      }),
      { includeFrontmatter: true },
    );
    expect(markdown).toContain('title: Two-page notes');
    expect(markdown).toContain('author: Ada Lovelace');
    expect(markdown).toContain('# First page');
    expect(markdown).toContain('Alpha paragraph');
    expect(markdown).toContain('# Second page');
    expect(markdown).toContain('| Name | Value |');
    expect(markdown).toContain('| --- | --- |');
    expect(markdown).toContain('| a\\|b | 2 |');
  });

  it('omits frontmatter when includeFrontmatter is false even if metadata exists', () => {
    const markdown = pdfToMarkdown(
      pdfDoc({
        metadata: { title: 'Hidden' },
        pages: [emptyPage(1, [paragraph('Body')])],
      }),
    );
    expect(markdown).toBe('Body');
    expect(markdown).not.toContain('title:');
  });
});

describe('FriendlyLoadError and EncryptedDocumentError', () => {
  it('exposes a user-safe name and message', () => {
    const error = new FriendlyLoadError('Could not open the file.');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('FriendlyLoadError');
    expect(error.message).toBe('Could not open the file.');
  });

  it('keeps the raw bytes so a password retry does not re-read the file', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const error = new EncryptedDocumentError(bytes, 'secret.docx');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('EncryptedDocumentError');
    expect(error.message).toBe('"secret.docx" is password-protected.');
    expect(error.fileName).toBe('secret.docx');
    expect(error.bytes).toBe(bytes);
  });
});

describe('describeSource and resolveRemoteUrl', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      location: { href: 'https://viewer.test/app/', origin: 'https://viewer.test' },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the file name for a local file source', () => {
    expect(describeSource({ kind: 'file', file: fileLike('notes.docx') })).toBe('notes.docx');
  });

  it('returns the decoded last path segment of a valid http(s) URL', () => {
    expect(
      describeSource({ kind: 'url', raw: 'https://files.test/papers/My%20Thesis.pdf' }),
    ).toBe('My Thesis.pdf');
  });

  it('falls back to the hostname when the URL has no path segment', () => {
    expect(describeSource({ kind: 'url', raw: 'https://files.test/' })).toBe('files.test');
  });

  it('returns the raw string when the URL cannot be resolved', () => {
    expect(describeSource({ kind: 'url', raw: '   ' })).toBe('   ');
    expect(describeSource({ kind: 'url', raw: 'javascript:alert(1)' })).toBe('javascript:alert(1)');
  });

  it('resolves same-origin paths and absolute http(s) URLs', () => {
    expect(resolveRemoteUrl('/test-documents/demo.pdf').href).toBe(
      'https://viewer.test/test-documents/demo.pdf',
    );
    expect(resolveRemoteUrl('  https://cdn.test/a.odt  ').href).toBe('https://cdn.test/a.odt');
  });

  it('rejects empty input, malformed URLs and non-http(s) protocols', () => {
    expect(() => resolveRemoteUrl('')).toThrow(FriendlyLoadError);
    expect(() => resolveRemoteUrl('   ')).toThrow(/Enter a document path or URL/);
    expect(() => resolveRemoteUrl('http://[')).toThrow(/is not a valid URL or path/);
    expect(() => resolveRemoteUrl('ftp://files.test/a.pdf')).toThrow(
      /Only http\(s\) URLs and paths on this site can be opened/,
    );
    expect(() => resolveRemoteUrl('file:///tmp/a.pdf')).toThrow(FriendlyLoadError);
    expect(() => resolveRemoteUrl('data:application/pdf,xxxx')).toThrow(FriendlyLoadError);
  });
});

describe('loadDocument error mapping', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      location: { href: 'https://viewer.test/app/', origin: 'https://viewer.test' },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps a CFBF/OLE header to EncryptedDocumentError without dropping the bytes', async () => {
    const bytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
    await expect(
      loadDocument({ kind: 'file', file: fileLike('locked.docx', bytes) }, new AbortController().signal),
    ).rejects.toMatchObject({
      name: 'EncryptedDocumentError',
      fileName: 'locked.docx',
      message: '"locked.docx" is password-protected.',
    });
  });

  it('maps an invalid package to a FriendlyLoadError that names the file', async () => {
    await expect(
      loadDocument(
        { kind: 'file', file: fileLike('broken.zip', new Uint8Array([0x00, 0x01, 0x02])) },
        new AbortController().signal,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(FriendlyLoadError);
      expect((error as Error).message).toMatch(/"broken\.zip" could not be opened/);
      return true;
    });
  });

  it('rejects an already-aborted parse with AbortError before work starts', async () => {
    await expect(
      parseDocumentInWorker(new Uint8Array([1, 2, 3]), AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('maps HTTP 404, non-OK status, HTML responses and network failures to FriendlyLoadError', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;

    fetchMock.mockResolvedValueOnce(new Response('missing', { status: 404 }));
    await expect(loadDocument({ kind: 'url', raw: '/missing.pdf' }, signal)).rejects.toSatisfy(
      (error: unknown) => {
        expect(error).toBeInstanceOf(FriendlyLoadError);
        expect((error as Error).message).toMatch(/No document was found/);
        return true;
      },
    );

    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 503 }));
    await expect(loadDocument({ kind: 'url', raw: '/fail.pdf' }, signal)).rejects.toSatisfy(
      (error: unknown) => {
        expect(error).toBeInstanceOf(FriendlyLoadError);
        expect((error as Error).message).toMatch(/HTTP 503/);
        return true;
      },
    );

    fetchMock.mockResolvedValueOnce(
      new Response('<html>landing</html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    );
    await expect(loadDocument({ kind: 'url', raw: '/masked.pdf' }, signal)).rejects.toSatisfy(
      (error: unknown) => {
        expect(error).toBeInstanceOf(FriendlyLoadError);
        expect((error as Error).message).toMatch(/HTML page instead of a document/);
        return true;
      },
    );

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(loadDocument({ kind: 'url', raw: '/local.pdf' }, signal)).rejects.toSatisfy(
      (error: unknown) => {
        expect(error).toBeInstanceOf(FriendlyLoadError);
        expect((error as Error).message).toMatch(/Could not reach \/local\.pdf on this site/);
        return true;
      },
    );

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(
      loadDocument({ kind: 'url', raw: 'https://cdn.test/remote.pdf' }, signal),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(FriendlyLoadError);
      expect((error as Error).message).toMatch(/cdn\.test/);
      expect((error as Error).message).toMatch(/cross-origin/);
      return true;
    });
  });

  it('rethrown abort errors from fetch are not wrapped as FriendlyLoadError', async () => {
    const abortError = new DOMException('The operation was aborted.', 'AbortError');
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        controller.abort();
        return Promise.reject(abortError);
      }),
    );
    await expect(loadDocument({ kind: 'url', raw: '/slow.pdf' }, controller.signal)).rejects.toBe(
      abortError,
    );
  });

  it('sends same-origin credentials only for URLs on this origin', async () => {
    const fetchMock = vi.fn(async () => new Response('x', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    await loadDocument({ kind: 'url', raw: '/a.pdf' }, signal).catch(() => undefined);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://viewer.test/a.pdf',
      expect.objectContaining({ credentials: 'same-origin', signal }),
    );
    await loadDocument({ kind: 'url', raw: 'https://cdn.test/a.pdf' }, signal).catch(() => undefined);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://cdn.test/a.pdf',
      expect.objectContaining({ credentials: 'omit', signal }),
    );
  });
});
