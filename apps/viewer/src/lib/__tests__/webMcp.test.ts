import { describe, expect, it, vi } from 'vitest';
import type { PdfDocumentIR } from '@office-document-viewer/core';
import {
  registerLandingWebMcpTools,
  registerViewerWebMcpTools,
  type WebMcpModelContext,
  type WebMcpToolDefinition,
} from '../webMcp';

function createMockHost() {
  const tools = new Map<string, WebMcpToolDefinition>();
  const signals = new Map<string, AbortSignal | undefined>();
  const host: WebMcpModelContext = {
    registerTool: (tool, options) => {
      tools.set(tool.name, tool);
      signals.set(tool.name, options?.signal);
      options?.signal?.addEventListener('abort', () => {
        tools.delete(tool.name);
      });
    },
  };
  return { host, tools, signals };
}

function makeSamplePdf(): PdfDocumentIR {
  return {
    kind: 'pdf',
    format: 'pdf',
    metadata: { title: 'Sample Research Paper', author: 'A. Researcher' },
    assets: {},
    fonts: [],
    diagnostics: [],
    a11yInference: {
      source: 'inferred',
      multiColumnPages: 1,
      artifactsFiltered: 2,
      headingsInferred: 2,
      listsInferred: 0,
      codeBlocksInferred: 0,
      tablesInferred: 0,
      footnotesInferred: 0,
      formLabelsInferred: 0,
      figuresSummarized: 0,
    },
    pages: [
      {
        pageNumber: 1,
        widthPt: 612,
        heightPt: 792,
        textSpans: [],
        blocks: [
          {
            kind: 'paragraph',
            headingLevel: 1,
            style: {},
            children: [{ kind: 'text', text: 'Introduction' }],
          },
          {
            kind: 'paragraph',
            style: {},
            children: [{ kind: 'text', text: 'WebMCP enables local AI tools in the browser.' }],
          },
        ],
      },
      {
        pageNumber: 2,
        widthPt: 612,
        heightPt: 792,
        textSpans: [],
        blocks: [
          {
            kind: 'paragraph',
            style: {},
            children: [{ kind: 'text', text: 'Second page discussing benchmark methodology.' }],
          },
        ],
      },
    ],
  } as unknown as PdfDocumentIR;
}

describe('WebMCP viewer tools', () => {
  it('registers all 5 viewer tools, executes them cleanly, and aborts them on cleanup', async () => {
    const { host, tools } = createMockHost();
    const onNavigatePage = vi.fn();
    const onSetMode = vi.fn();
    const onJumpToHeading = vi.fn();

    const cleanup = registerViewerWebMcpTools(
      {
        fileName: 'paper.pdf',
        doc: makeSamplePdf(),
        pageCount: 2,
        currentPage: 1,
        mode: 'pages',
        outline: [{ id: 'h-intro', text: 'Introduction', level: 1 }],
        annotations: [{ id: 'a1', quote: 'local AI tools', note: 'Key point', color: 'amber' }],
        onNavigatePage,
        onSetMode,
        onJumpToHeading,
      },
      host,
    );

    expect([...tools.keys()]).toEqual([
      'get_document_info',
      'get_page_text',
      'search_document',
      'list_annotations',
      'navigate_document',
    ]);

    const info = await tools.get('get_document_info')!.execute({});
    const parsedInfo = JSON.parse(info.content[0]!.text);
    expect(parsedInfo.title).toBe('Sample Research Paper');
    expect(parsedInfo.pageCount).toBe(2);
    expect(parsedInfo.pdfAccessibility.source).toBe('inferred');

    const pageRes = await tools.get('get_page_text')!.execute({ page: 1, endPage: 2 });
    const parsedPage = JSON.parse(pageRes.content[0]!.text);
    expect(parsedPage.units).toHaveLength(2);
    expect(parsedPage.units[0].text).toContain('WebMCP enables local AI tools');

    const searchRes = await tools.get('search_document')!.execute({ query: 'methodology' });
    const parsedSearch = JSON.parse(searchRes.content[0]!.text);
    expect(parsedSearch.matchCount).toBe(1);
    expect(parsedSearch.matches[0].unit).toBe(2);

    const annRes = await tools.get('list_annotations')!.execute({});
    expect(JSON.parse(annRes.content[0]!.text).readerAnnotations).toHaveLength(1);

    const navRes = await tools.get('navigate_document')!.execute({
      page: 2,
      mode: 'reader',
      headingId: 'h-intro',
    });
    expect(navRes.isError).toBeUndefined();
    expect(onNavigatePage).toHaveBeenCalledWith(2);
    expect(onSetMode).toHaveBeenCalledWith('reader');
    expect(onJumpToHeading).toHaveBeenCalledWith('h-intro');

    const badPage = await tools.get('get_page_text')!.execute({ page: 99 });
    expect(badPage.isError).toBe(true);

    cleanup();
    expect(tools.size).toBe(0);
  });

  it('registers library tools and refuses unknown arbitrary paths', async () => {
    const { host, tools } = createMockHost();
    const onOpenSample = vi.fn();
    const cleanup = registerLandingWebMcpTools(
      {
        items: [
          { name: 'IETF RFC 9457', path: '/test-documents/rfc9457-problem-details.pdf', format: 'PDF' },
          { name: 'IEEE Transactions', path: '/test-documents/ieee-transactions-two-column.docx', format: 'DOCX' },
        ],
        onOpenSample,
      },
      host,
    );

    const listRes = await tools.get('list_library_documents')!.execute({ format: 'pdf' });
    expect(JSON.parse(listRes.content[0]!.text).count).toBe(1);

    const openOk = await tools.get('open_library_document')!.execute({ name: 'RFC 9457' });
    expect(openOk.isError).toBeUndefined();
    expect(onOpenSample).toHaveBeenCalledWith('/test-documents/rfc9457-problem-details.pdf');

    const openBad = await tools.get('open_library_document')!.execute({ path: 'https://evil.example/a.docx' });
    expect(openBad.isError).toBe(true);

    cleanup();
    expect(tools.size).toBe(0);
  });

  it('is a safe no-op when modelContext is absent', () => {
    const cleanup = registerLandingWebMcpTools({ items: [], onOpenSample: () => {} }, null);
    expect(() => cleanup()).not.toThrow();
  });
});
