/**
 * Browser-native WebMCP (W3C Web Machine Learning Community Group) integration.
 *
 * Exposes structured, typed, local-only document tools to in-browser AI agents via
 * `document.modelContext` (current W3C draft) with fallback to `navigator.modelContext`
 * (early Chrome origin trial). Zero runtime cost when the browser does not implement WebMCP.
 */
import type {
  BlockNode,
  InlineNode,
  OfficeDocumentIR,
  TableBlock,
} from '@office-document-viewer/core';

export interface WebMcpToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly consequentialHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface WebMcpTextContent {
  readonly type: 'text';
  readonly text: string;
}

export interface WebMcpToolResult {
  readonly content: readonly WebMcpTextContent[];
  readonly isError?: boolean;
}

export interface WebMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: WebMcpToolAnnotations;
  readonly execute: (input: Record<string, unknown>) => Promise<WebMcpToolResult> | WebMcpToolResult;
}

export interface WebMcpRegisterOptions {
  readonly signal?: AbortSignal;
}

export interface WebMcpModelContext {
  registerTool: (
    tool: WebMcpToolDefinition,
    options?: WebMcpRegisterOptions,
  ) => Promise<void> | void;
  unregisterTool?: (name: string) => Promise<void> | void;
}

export interface WebMcpOutlineEntry {
  readonly id: string;
  readonly text: string;
  readonly level: number;
}

export interface WebMcpAnnotationSummary {
  readonly id: string;
  readonly quote: string;
  readonly note: string;
  readonly color: string;
  readonly reaction?: string;
}

export interface WebMcpViewerContext {
  readonly fileName: string;
  readonly doc: OfficeDocumentIR;
  readonly pageCount: number;
  readonly currentPage: number;
  readonly mode: 'pages' | 'reader';
  readonly outline: readonly WebMcpOutlineEntry[];
  readonly annotations: readonly WebMcpAnnotationSummary[];
  readonly onNavigatePage: (page: number) => void;
  readonly onSetMode: (mode: 'pages' | 'reader') => void;
  readonly onJumpToHeading?: (id: string) => void;
}

export interface WebMcpLibraryItem {
  readonly name: string;
  readonly path: string;
  readonly format: string;
}

export interface WebMcpLandingContext {
  readonly items: readonly WebMcpLibraryItem[];
  readonly onOpenSample: (path: string) => void;
}

/** Resolves the active browser WebMCP host (`document.modelContext` preferred, then `navigator.modelContext`). */
export function getModelContext(): WebMcpModelContext | null {
  const docHost =
    typeof document !== 'undefined'
      ? (document as Document & { modelContext?: WebMcpModelContext }).modelContext
      : undefined;
  if (docHost !== undefined && typeof docHost.registerTool === 'function') {
    return docHost;
  }
  const navHost =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { modelContext?: WebMcpModelContext }).modelContext
      : undefined;
  if (navHost !== undefined && typeof navHost.registerTool === 'function') {
    return navHost;
  }
  return null;
}

function okJson(payload: unknown): WebMcpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function errText(message: string): WebMcpToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function inlineText(nodes: readonly InlineNode[]): string {
  const parts: string[] = [];
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
        parts.push(node.text);
        break;
      case 'hyperlink':
        parts.push(inlineText(node.children));
        break;
      case 'field':
        parts.push(node.fallbackText);
        break;
      case 'tab':
        parts.push('\t');
        break;
      case 'break':
        parts.push('\n');
        break;
      case 'math':
        if (node.fallbackText !== undefined) {
          parts.push(node.fallbackText);
        }
        break;
      case 'image':
        if (node.alt !== '') {
          parts.push(`[Image: ${node.alt}]`);
        }
        break;
      case 'chart':
        parts.push(node.title !== undefined ? `[Chart: ${node.title}]` : '[Chart]');
        break;
      case 'footnoteRef':
        parts.push(`[${node.marker}]`);
        break;
      case 'ruby':
        parts.push(inlineText(node.base));
        break;
      case 'bookmark':
        break;
    }
  }
  return parts.join('');
}

function tableText(table: TableBlock): string {
  return table.rows
    .map((row) =>
      row.cells
        .map((cell) => cell.blocks.map(blockText).filter(Boolean).join(' '))
        .join('\t'),
    )
    .filter(Boolean)
    .join('\n');
}

function blockText(block: BlockNode): string {
  switch (block.kind) {
    case 'paragraph':
      return inlineText(block.children).trim();
    case 'table':
      return tableText(block);
    case 'pageBreak':
      return '';
  }
}

/** Extracts clean semantic plain text per 1-based page/slide (or single flow body when unpaginated). */
export function extractDocumentPageTexts(doc: OfficeDocumentIR): readonly string[] {
  if (doc.kind === 'pdf') {
    return doc.pages.map((page) => {
      if (page.blocks.length > 0) {
        return page.blocks.map(blockText).filter(Boolean).join('\n\n');
      }
      return page.textSpans.map((span) => span.text).join(' ').replace(/\s+/g, ' ').trim();
    });
  }
  if (doc.kind === 'presentation') {
    return doc.slides.map((slide) => {
      const parts: string[] = [];
      for (const el of slide.elements) {
        if (el.content.type === 'text') {
          const text = el.content.blocks.map(blockText).filter(Boolean).join('\n');
          if (text !== '') parts.push(text);
        } else if (el.content.type === 'table') {
          const text = tableText(el.content.table);
          if (text !== '') parts.push(text);
        } else if (el.content.type === 'chart' && el.content.chart.title !== undefined) {
          parts.push(`[Chart: ${el.content.chart.title}]`);
        }
      }
      return parts.join('\n\n');
    });
  }
  return doc.sections.map((section) => section.blocks.map(blockText).filter(Boolean).join('\n\n'));
}

function countWords(texts: readonly string[]): number {
  let total = 0;
  for (const text of texts) {
    const trimmed = text.trim();
    if (trimmed !== '') {
      total += trimmed.split(/\s+/).length;
    }
  }
  return total;
}

function buildViewerTools(ctx: WebMcpViewerContext): readonly WebMcpToolDefinition[] {
  const pageTexts = extractDocumentPageTexts(ctx.doc);
  const wordCount = countWords(pageTexts);

  return [
    {
      name: 'get_document_info',
      description:
        'Returns metadata, structure, page count, outline headings, and PDF accessibility telemetry for the currently open Office or PDF document.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      execute: () => {
        const meta = ctx.doc.metadata;
        return okJson({
          fileName: ctx.fileName,
          format: ctx.doc.format,
          kind: ctx.doc.kind,
          title: meta.title ?? ctx.fileName,
          author: meta.author ?? null,
          language: meta.language ?? null,
          pageCount: ctx.pageCount,
          currentPage: ctx.currentPage,
          mode: ctx.mode,
          wordCount,
          outlineCount: ctx.outline.length,
          outline: ctx.outline.slice(0, 60),
          ...(ctx.doc.kind === 'pdf' && ctx.doc.a11yInference !== undefined
            ? { pdfAccessibility: ctx.doc.a11yInference }
            : {}),
        });
      },
    },
    {
      name: 'get_page_text',
      description:
        'Reads clean semantic text from one or more 1-based pages, slides, or sections of the currently open document (up to 10 units per call).',
      inputSchema: {
        type: 'object',
        properties: {
          page: {
            type: 'integer',
            minimum: 1,
            description: '1-based page, slide, or section number to read.',
          },
          endPage: {
            type: 'integer',
            minimum: 1,
            description: 'Optional inclusive end page/slide/section (at most 10 units returned).',
          },
        },
        required: ['page'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      execute: (input) => {
        const total = pageTexts.length;
        if (total === 0) {
          return okJson({ totalUnits: 0, units: [] });
        }
        const rawStart = Number(input['page']);
        if (!Number.isInteger(rawStart) || rawStart < 1 || rawStart > total) {
          return errText(`page must be an integer between 1 and ${total}.`);
        }
        const rawEnd = input['endPage'] !== undefined ? Number(input['endPage']) : rawStart;
        if (!Number.isInteger(rawEnd) || rawEnd < rawStart) {
          return errText('endPage must be an integer greater than or equal to page.');
        }
        const clampedEnd = Math.min(total, rawEnd, rawStart + 9);
        const units = [];
        for (let p = rawStart; p <= clampedEnd; p += 1) {
          units.push({
            unit: p,
            text: pageTexts[p - 1] ?? '',
          });
        }
        return okJson({
          unitKind: ctx.doc.kind === 'pdf' ? 'page' : ctx.doc.kind === 'presentation' ? 'slide' : 'section',
          totalUnits: total,
          units,
        });
      },
    },
    {
      name: 'search_document',
      description:
        'Searches the currently open document for a case-insensitive text query and returns matching snippets with their 1-based page/slide/section numbers.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            description: 'Case-insensitive text to search for.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Maximum matches to return (default 20).',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      execute: (input) => {
        const query = typeof input['query'] === 'string' ? input['query'].trim() : '';
        if (query === '') {
          return errText('query must be a non-empty string.');
        }
        const rawLimit = input['limit'] !== undefined ? Number(input['limit']) : 20;
        const limit = Number.isInteger(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 20;
        const needle = query.toLowerCase();
        const matches: { unit: number; snippet: string }[] = [];
        for (let i = 0; i < pageTexts.length && matches.length < limit; i += 1) {
          const text = pageTexts[i] ?? '';
          const lower = text.toLowerCase();
          let offset = 0;
          while (matches.length < limit) {
            const idx = lower.indexOf(needle, offset);
            if (idx < 0) break;
            const start = Math.max(0, idx - 60);
            const end = Math.min(text.length, idx + query.length + 80);
            const prefix = start > 0 ? '…' : '';
            const suffix = end < text.length ? '…' : '';
            matches.push({
              unit: i + 1,
              snippet: `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`,
            });
            offset = idx + Math.max(1, needle.length);
          }
        }
        return okJson({ query, matchCount: matches.length, matches });
      },
    },
    {
      name: 'list_annotations',
      description:
        'Lists document comments, footnotes, and local reader highlights/notes on the currently open document.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      execute: () => {
        const footnotes =
          ctx.doc.kind === 'flow'
            ? Object.values(ctx.doc.footnotes).map((fn) => ({
                id: fn.id,
                text: fn.blocks.map(blockText).filter(Boolean).join(' '),
              }))
            : [];
        const docComments =
          ctx.doc.kind === 'flow'
            ? Object.values(ctx.doc.comments ?? {}).map((c) => ({
                id: c.id,
                author: c.author ?? null,
                date: c.date ?? null,
                text: c.text,
              }))
            : [];
        return okJson({
          readerAnnotations: ctx.annotations,
          documentComments: docComments,
          footnoteCount: footnotes.length,
          footnotes: footnotes.slice(0, 50),
        });
      },
    },
    {
      name: 'navigate_document',
      description:
        'Navigates the viewer to a 1-based page/slide number, jumps to an outline heading id, or switches between Pages and Reader view modes.',
      inputSchema: {
        type: 'object',
        properties: {
          page: {
            type: 'integer',
            minimum: 1,
            description: '1-based page or slide number to navigate to.',
          },
          headingId: {
            type: 'string',
            description: 'Outline heading id from get_document_info.',
          },
          mode: {
            type: 'string',
            enum: ['pages', 'reader'],
            description: 'Viewer reading mode.',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
      execute: (input) => {
        const applied: string[] = [];
        if (input['mode'] === 'pages' || input['mode'] === 'reader') {
          ctx.onSetMode(input['mode']);
          applied.push(`mode=${input['mode']}`);
        }
        if (input['page'] !== undefined) {
          const target = Number(input['page']);
          if (!Number.isInteger(target) || target < 1 || target > ctx.pageCount) {
            return errText(`page must be an integer between 1 and ${ctx.pageCount}.`);
          }
          ctx.onNavigatePage(target);
          applied.push(`page=${target}`);
        }
        if (typeof input['headingId'] === 'string' && input['headingId'].trim() !== '') {
          const id = input['headingId'].trim();
          const exists = ctx.outline.some((entry) => entry.id === id);
          if (!exists) {
            return errText(`Unknown headingId "${id}". Call get_document_info to inspect valid outline ids.`);
          }
          ctx.onJumpToHeading?.(id);
          applied.push(`headingId=${id}`);
        }
        if (applied.length === 0) {
          return errText('Provide at least one of page, headingId, or mode.');
        }
        return okJson({ ok: true, applied });
      },
    },
  ];
}

function buildLandingTools(ctx: WebMcpLandingContext): readonly WebMcpToolDefinition[] {
  return [
    {
      name: 'list_library_documents',
      description:
        'Lists the built-in local sample documents (DOCX, ODT, PPTX, ODP, PDF) available in the Office Document Viewer library.',
      inputSchema: {
        type: 'object',
        properties: {
          format: {
            type: 'string',
            description: 'Optional format filter such as DOCX, ODT, PPTX, ODP, or PDF.',
          },
          query: {
            type: 'string',
            description: 'Optional substring filter over document name or path.',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      execute: (input) => {
        const fmt = typeof input['format'] === 'string' ? input['format'].trim().toUpperCase() : '';
        const q = typeof input['query'] === 'string' ? input['query'].trim().toLowerCase() : '';
        const filtered = ctx.items.filter((item) => {
          if (fmt !== '' && item.format.toUpperCase() !== fmt) return false;
          if (q !== '' && !`${item.name} ${item.path}`.toLowerCase().includes(q)) return false;
          return true;
        });
        return okJson({ count: filtered.length, documents: filtered });
      },
    },
    {
      name: 'open_library_document',
      description:
        'Opens one of the built-in local sample documents from the viewer library by its path or exact title.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path from list_library_documents (e.g. "/test-documents/rfc9457-problem-details.pdf").',
          },
          name: {
            type: 'string',
            description: 'Exact or partial title from list_library_documents.',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
      execute: (input) => {
        const rawPath = typeof input['path'] === 'string' ? input['path'].trim() : '';
        const rawName = typeof input['name'] === 'string' ? input['name'].trim().toLowerCase() : '';
        const match =
          (rawPath !== '' ? ctx.items.find((item) => item.path === rawPath) : undefined) ??
          (rawName !== ''
            ? ctx.items.find((item) => item.name.toLowerCase() === rawName) ??
              ctx.items.find((item) => item.name.toLowerCase().includes(rawName))
            : undefined);
        if (match === undefined) {
          return errText('No matching library document found. Call list_library_documents first.');
        }
        ctx.onOpenSample(match.path);
        return okJson({ opened: match });
      },
    },
  ];
}

function registerTools(
  tools: readonly WebMcpToolDefinition[],
  host: WebMcpModelContext | null = getModelContext(),
): () => void {
  if (host === null) {
    return () => {};
  }
  const controller = new AbortController();
  const registeredNames: string[] = [];
  for (const tool of tools) {
    try {
      const maybePromise = host.registerTool(tool, { signal: controller.signal });
      registeredNames.push(tool.name);
      if (maybePromise !== undefined && typeof (maybePromise as Promise<void>).catch === 'function') {
        void (maybePromise as Promise<void>).catch(() => {
          // Ignore AbortError or duplicate registration during fast React re-mounts.
        });
      }
    } catch {
      // Feature-detected experimental browser API; fail quietly if rejected.
    }
  }
  return () => {
    controller.abort();
    if (typeof host.unregisterTool === 'function') {
      for (const name of registeredNames) {
        try {
          const maybePromise = host.unregisterTool(name);
          if (maybePromise !== undefined && typeof (maybePromise as Promise<void>).catch === 'function') {
            void (maybePromise as Promise<void>).catch(() => {});
          }
        } catch {
          // Ignore legacy unregister failures.
        }
      }
    }
  };
}

/** Registers WebMCP tools for an open document and returns a cleanup callback. */
export function registerViewerWebMcpTools(
  ctx: WebMcpViewerContext,
  host?: WebMcpModelContext | null,
): () => void {
  return registerTools(buildViewerTools(ctx), host);
}

/** Registers WebMCP tools for the Landing sample library and returns a cleanup callback. */
export function registerLandingWebMcpTools(
  ctx: WebMcpLandingContext,
  host?: WebMcpModelContext | null,
): () => void {
  return registerTools(buildLandingTools(ctx), host);
}
