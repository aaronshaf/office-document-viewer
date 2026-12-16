import type { BlockNode, InlineNode, OfficeDocumentIR } from '@office-document-viewer/core';

export type AnnotationColor = 'amber' | 'sage' | 'rose' | 'sky';

/** Colour ids only. Visible names are localized in the UI via `viewer.colors.*`. */
export const ANNOTATION_COLORS: readonly {
  readonly id: AnnotationColor;
}[] = [
  { id: 'amber' },
  { id: 'sage' },
  { id: 'rose' },
  { id: 'sky' },
] as const;

export const QUICK_REACTIONS = ['👍', '❤️', '😄', '🎉', '🤔', '👀'] as const;

const VALID_COLORS = new Set<string>(ANNOTATION_COLORS.map((c) => c.id));

export function isAnnotationColor(value: string): value is AnnotationColor {
  return VALID_COLORS.has(value);
}

/** Number of context characters kept before / after a quote. */
export const ANNOTATION_CONTEXT_WINDOW = 32;

export interface ReaderAnnotation {
  readonly id: string;
  readonly color: AnnotationColor;
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
  /** 0-based character offset in the flattened document-stage text stream. */
  readonly startOffset: number;
  /** Exclusive end offset in the flattened document-stage text stream. */
  readonly endOffset: number;
  readonly note: string;
  readonly reaction?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Portable alias used by the export/import layer (`annotationsExport.ts`). */
export type DocumentAnnotation = ReaderAnnotation;

export interface SelectionAnchor {
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const STORAGE_PREFIX = 'odv:annotations:v1:';
const CONTEXT_WINDOW = 32;
const HIGHLIGHT_NAMES: Readonly<Record<AnnotationColor, string>> = {
  amber: 'odv-ann-amber',
  sage: 'odv-ann-sage',
  rose: 'odv-ann-rose',
  sky: 'odv-ann-sky',
};

// ---------------------------------------------------------------------------
// Document fingerprinting
// ---------------------------------------------------------------------------

function collectInlineSample(nodes: readonly InlineNode[], chunks: string[], limit: { remaining: number }): void {
  for (const node of nodes) {
    if (limit.remaining <= 0) return;
    if (node.kind === 'text') {
      const piece = node.text.slice(0, limit.remaining);
      chunks.push(piece);
      limit.remaining -= piece.length;
    } else if (node.kind === 'hyperlink') {
      collectInlineSample(node.children, chunks, limit);
    } else if (node.kind === 'ruby') {
      collectInlineSample(node.base, chunks, limit);
    }
  }
}

function collectBlockSample(blocks: readonly BlockNode[], chunks: string[], limit: { remaining: number }): void {
  for (const block of blocks) {
    if (limit.remaining <= 0) return;
    if (block.kind === 'paragraph') {
      collectInlineSample(block.children, chunks, limit);
      chunks.push('\n');
    } else if (block.kind === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) {
          collectBlockSample(cell.blocks, chunks, limit);
          if (limit.remaining <= 0) return;
        }
      }
    }
  }
}

function fnv1aPair(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** Computes a stable, client-side content fingerprint so annotations follow the same document across reloads. */
export function computeDocumentKey(doc: OfficeDocumentIR, title?: string): string {
  const chunks: string[] = [
    doc.format,
    doc.kind,
    doc.metadata.title ?? '',
    doc.metadata.author ?? '',
    title ?? '',
    '|',
  ];
  const limit = { remaining: 6000 };
  if (doc.kind === 'flow') {
    for (const section of doc.sections) {
      collectBlockSample(section.blocks, chunks, limit);
      if (limit.remaining <= 0) break;
    }
  } else if (doc.kind === 'pdf') {
    // Keys for PDFs with reflow text are unchanged (saved highlights keep resolving). Pages with
    // no block text (scanned / span-only) fall back to span text and geometry so such PDFs do not
    // all collapse onto one key.
    for (const page of doc.pages) {
      const before = limit.remaining;
      collectBlockSample(page.blocks, chunks, limit);
      if (limit.remaining === before) {
        chunks.push(`#${page.pageNumber}:${Math.round(page.widthPt)}x${Math.round(page.heightPt)}:`);
        for (const span of page.textSpans) {
          if (limit.remaining <= 0) break;
          const piece = span.text.slice(0, limit.remaining);
          chunks.push(piece, ' ');
          limit.remaining -= piece.length;
        }
      }
      if (limit.remaining <= 0) break;
    }
  } else {
    for (const slide of doc.slides) {
      for (const el of slide.elements) {
        if (el.content.type === 'text') {
          collectBlockSample(el.content.blocks, chunks, limit);
        } else if (el.content.type === 'table') {
          collectBlockSample([el.content.table], chunks, limit);
        }
        if (limit.remaining <= 0) break;
      }
      if (limit.remaining <= 0) break;
    }
  }
  return fnv1aPair(chunks.join(''));
}

export function createAnnotationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ann-${crypto.randomUUID()}`;
  }
  return `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// Text-offset & quote anchoring (survives Page-Sheet ↔ Paginated ↔ Reflow)
// ---------------------------------------------------------------------------

interface TextRunSpan {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

function isIgnoredChromeNode(node: Node, root: HTMLElement): boolean {
  let current: Node | null = node.parentNode;
  while (current !== null && current !== root) {
    if (current instanceof HTMLElement) {
      if (current.getAttribute('aria-hidden') === 'true') {
        return true;
      }
      if (
        current.classList.contains('odv-list-marker') ||
        current.classList.contains('odv-comment-ref-wrap') ||
        current.classList.contains('odv-slide-number') ||
        current.classList.contains('odv-page-footer-label')
      ) {
        return true;
      }
    }
    current = current.parentNode;
  }
  return false;
}

function indexStageText(root: HTMLElement): { readonly fullText: string; readonly spans: readonly TextRunSpan[] } {
  const spans: TextRunSpan[] = [];
  const parts: string[] = [];
  const ownerDoc = root.ownerDocument;
  const walker = ownerDoc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let current = walker.nextNode();
  while (current !== null) {
    const textNode = current as Text;
    const value = textNode.nodeValue ?? '';
    if (value.length > 0 && !isIgnoredChromeNode(textNode, root)) {
      const start = offset;
      const end = start + value.length;
      spans.push({ node: textNode, start, end });
      parts.push(value);
      offset = end;
    }
    current = walker.nextNode();
  }
  return { fullText: parts.join(''), spans };
}

function resolveBoundaryOffset(
  container: Node,
  offset: number,
  spans: readonly TextRunSpan[],
): number | null {
  if (container.nodeType === Node.TEXT_NODE) {
    const span = spans.find((s) => s.node === container);
    if (span === undefined) return null;
    return span.start + Math.max(0, Math.min(offset, span.end - span.start));
  }
  // Element boundary: locate first text span at or after childNodes[offset].
  const ownerDoc = container.ownerDocument;
  if (!ownerDoc) return null;
  const probe = ownerDoc.createRange();
  try {
    probe.setStart(container, offset);
    probe.collapse(true);
  } catch {
    return null;
  }
  for (const span of spans) {
    // comparePoint: 0 when the span starts at the boundary, 1 when it starts after it.
    const cmp = probe.comparePoint(span.node, 0);
    if (cmp >= 0) {
      return span.start;
    }
  }
  const last = spans[spans.length - 1];
  return last ? last.end : 0;
}

/** Captures a mode-independent anchor for the current user selection inside `stage`. */
export function captureSelectionAnchor(
  stage: HTMLElement,
  selection: Selection | null,
): SelectionAnchor | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const range = selection.getRangeAt(0);
  if (!stage.contains(range.startContainer) || !stage.contains(range.endContainer)) {
    return null;
  }
  const { fullText, spans } = indexStageText(stage);
  if (spans.length === 0) {
    return null;
  }
  const start = resolveBoundaryOffset(range.startContainer, range.startOffset, spans);
  const end = resolveBoundaryOffset(range.endContainer, range.endOffset, spans);
  if (start === null || end === null || end <= start) {
    return null;
  }
  const quote = fullText.slice(start, end);
  if (quote.trim() === '') {
    return null;
  }
  const prefix = fullText.slice(Math.max(0, start - CONTEXT_WINDOW), start);
  const suffix = fullText.slice(end, Math.min(fullText.length, end + CONTEXT_WINDOW));
  return { quote, prefix, suffix, startOffset: start, endOffset: end };
}

/**
 * Pure text-anchor matcher: finds the best `[start, end)` in `fullText` for a saved annotation.
 * Fast-paths exact offsets, then scores quote matches by prefix/suffix context and proximity.
 */
export function locateAnchorInText(
  fullText: string,
  anchor: Pick<SelectionAnchor, 'quote' | 'prefix' | 'suffix' | 'startOffset' | 'endOffset'>,
): { readonly start: number; readonly end: number } | null {
  const { quote, prefix, suffix, startOffset, endOffset } = anchor;
  if (quote === '' || fullText === '') {
    return null;
  }
  if (
    startOffset >= 0 &&
    endOffset <= fullText.length &&
    endOffset - startOffset === quote.length &&
    fullText.slice(startOffset, endOffset) === quote
  ) {
    return { start: startOffset, end: endOffset };
  }

  let bestPos = -1;
  let bestScore = -Infinity;
  let searchFrom = 0;
  while (searchFrom <= fullText.length - quote.length) {
    const idx = fullText.indexOf(quote, searchFrom);
    if (idx === -1) break;
    let score = 0;
    if (prefix !== '') {
      const actualPre = fullText.slice(Math.max(0, idx - prefix.length), idx);
      let matched = 0;
      for (let i = 1; i <= Math.min(actualPre.length, prefix.length); i += 1) {
        if (actualPre[actualPre.length - i] === prefix[prefix.length - i]) {
          matched += 1;
        } else {
          break;
        }
      }
      score += matched * 4;
    }
    if (suffix !== '') {
      const actualSuf = fullText.slice(idx + quote.length, idx + quote.length + suffix.length);
      let matched = 0;
      for (let i = 0; i < Math.min(actualSuf.length, suffix.length); i += 1) {
        if (actualSuf[i] === suffix[i]) {
          matched += 1;
        } else {
          break;
        }
      }
      score += matched * 4;
    }
    const distancePenalty = Math.abs(idx - startOffset) / Math.max(1, fullText.length);
    score -= distancePenalty * 2;
    if (score > bestScore) {
      bestScore = score;
      bestPos = idx;
    }
    searchFrom = idx + 1;
  }

  if (bestPos !== -1) {
    return { start: bestPos, end: bestPos + quote.length };
  }
  return null;
}

function rangeFromOffsets(
  ownerDoc: Document,
  spans: readonly TextRunSpan[],
  start: number,
  end: number,
): Range | null {
  let startNode: Text | null = null;
  let startOff = 0;
  let endNode: Text | null = null;
  let endOff = 0;

  for (const span of spans) {
    if (startNode === null && start >= span.start && start < span.end) {
      startNode = span.node;
      startOff = start - span.start;
    }
    if (end > span.start && end <= span.end) {
      endNode = span.node;
      endOff = end - span.start;
      break;
    }
  }
  if (startNode === null || endNode === null) {
    return null;
  }
  const range = ownerDoc.createRange();
  range.setStart(startNode, startOff);
  range.setEnd(endNode, endOff);
  return range;
}

/** Resolves a saved annotation into a live DOM `Range` inside `stage`, or `null` if unmatched. */
export function resolveAnnotationRange(
  stage: HTMLElement,
  annotation: Pick<ReaderAnnotation, 'quote' | 'prefix' | 'suffix' | 'startOffset' | 'endOffset'>,
): Range | null {
  const { fullText, spans } = indexStageText(stage);
  const located = locateAnchorInText(fullText, annotation);
  if (located === null) {
    return null;
  }
  return rangeFromOffsets(stage.ownerDocument, spans, located.start, located.end);
}

// ---------------------------------------------------------------------------
// CSS Custom Highlight API painting (zero DOM mutation)
// ---------------------------------------------------------------------------

function highlightRegistry(): Map<string, unknown> | null {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') {
    return null;
  }
  return (CSS as unknown as { highlights: Map<string, unknown> }).highlights;
}

export function clearAnnotationHighlights(): void {
  const registry = highlightRegistry();
  if (registry === null) return;
  for (const name of Object.values(HIGHLIGHT_NAMES)) {
    registry.delete(name);
  }
}

/**
 * Paints all annotations non-destructively using the CSS Custom Highlight API and returns
 * a map of `annotation.id -> Range` for click-to-jump scrolling.
 */
export function paintAnnotationHighlights(
  stage: HTMLElement,
  annotations: readonly ReaderAnnotation[],
): ReadonlyMap<string, Range> {
  const rangeMap = new Map<string, Range>();
  const byColor: Record<AnnotationColor, Range[]> = {
    amber: [],
    sage: [],
    rose: [],
    sky: [],
  };

  if (annotations.length > 0) {
    const { fullText, spans } = indexStageText(stage);
    for (const ann of annotations) {
      const located = locateAnchorInText(fullText, ann);
      if (located === null) continue;
      const range = rangeFromOffsets(stage.ownerDocument, spans, located.start, located.end);
      if (range === null) continue;
      rangeMap.set(ann.id, range);
      byColor[ann.color].push(range);
    }
  }

  const registry = highlightRegistry();
  if (registry !== null) {
    for (const color of ANNOTATION_COLORS) {
      const name = HIGHLIGHT_NAMES[color.id];
      const ranges = byColor[color.id];
      if (ranges.length > 0) {
        registry.set(name, new Highlight(...ranges));
      } else {
        registry.delete(name);
      }
    }
  }

  return rangeMap;
}

// ---------------------------------------------------------------------------
// Local persistence, JSON import/export & Markdown notes export
// ---------------------------------------------------------------------------

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Validates and normalizes one untrusted annotation record (also used by the W3C importer). */
export function sanitizeAnnotationRecord(raw: unknown): ReaderAnnotation | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const quote = typeof r.quote === 'string' ? r.quote : '';
  if (quote.trim() === '') return null;
  const colorRaw = typeof r.color === 'string' ? r.color : 'amber';
  const color: AnnotationColor = VALID_COLORS.has(colorRaw) ? (colorRaw as AnnotationColor) : 'amber';
  const startOffset = typeof r.startOffset === 'number' && Number.isFinite(r.startOffset) && r.startOffset >= 0
    ? Math.floor(r.startOffset)
    : 0;
  const endOffset = typeof r.endOffset === 'number' && Number.isFinite(r.endOffset) && r.endOffset >= startOffset
    ? Math.floor(r.endOffset)
    : startOffset + quote.length;
  const now = new Date().toISOString();
  const reaction =
    typeof r.reaction === 'string' && r.reaction.trim() !== '' && r.reaction.trim().length <= 16
      ? r.reaction.trim()
      : undefined;
  return {
    id: typeof r.id === 'string' && r.id.trim() !== '' ? r.id.trim() : createAnnotationId(),
    color,
    quote,
    prefix: typeof r.prefix === 'string' ? r.prefix.slice(-CONTEXT_WINDOW) : '',
    suffix: typeof r.suffix === 'string' ? r.suffix.slice(0, CONTEXT_WINDOW) : '',
    startOffset,
    endOffset,
    note: typeof r.note === 'string' ? r.note : '',
    ...(reaction !== undefined ? { reaction } : {}),
    createdAt: typeof r.createdAt === 'string' && r.createdAt !== '' ? r.createdAt : now,
    updatedAt: typeof r.updatedAt === 'string' && r.updatedAt !== '' ? r.updatedAt : now,
  };
}

export function loadAnnotations(docKey: string, storage: StorageLike | null = defaultStorage()): ReaderAnnotation[] {
  if (storage === null) return [];
  try {
    const raw = storage.getItem(`${STORAGE_PREFIX}${docKey}`);
    if (raw === null || raw.trim() === '') return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(sanitizeAnnotationRecord)
      .filter((item): item is ReaderAnnotation => item !== null)
      .sort((a, b) => a.startOffset - b.startOffset);
  } catch {
    return [];
  }
}

export function saveAnnotations(
  docKey: string,
  annotations: readonly ReaderAnnotation[],
  storage: StorageLike | null = defaultStorage(),
): void {
  if (storage === null) return;
  try {
    if (annotations.length === 0) {
      storage.removeItem(`${STORAGE_PREFIX}${docKey}`);
      return;
    }
    storage.setItem(`${STORAGE_PREFIX}${docKey}`, JSON.stringify(annotations));
  } catch {
    // Storage quota or private-mode restriction: keep annotations in memory gracefully.
  }
}

export function serializeAnnotationsJson(
  documentTitle: string,
  documentKey: string,
  annotations: readonly ReaderAnnotation[],
): string {
  return JSON.stringify(
    {
      version: 1,
      documentTitle,
      documentKey,
      exportedAt: new Date().toISOString(),
      annotations,
    },
    null,
    2,
  );
}

export type ParseAnnotationsResult =
  | { readonly ok: true; readonly annotations: readonly ReaderAnnotation[] }
  | { readonly ok: false; readonly error: string };

export function parseAnnotationsJson(raw: string): ParseAnnotationsResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'File is not valid JSON.' };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as { annotations?: unknown }).annotations)
      ? (parsed as { annotations: unknown[] }).annotations
      : null;
  if (list === null) {
    return { ok: false, error: 'Expected an annotations JSON export with an "annotations" array.' };
  }
  const annotations = list
    .map(sanitizeAnnotationRecord)
    .filter((item): item is ReaderAnnotation => item !== null);
  return { ok: true, annotations };
}

/** Merges imported annotations into existing ones, deduplicating by id or exact anchor span. */
export function mergeAnnotations(
  existing: readonly ReaderAnnotation[],
  incoming: readonly ReaderAnnotation[],
): ReaderAnnotation[] {
  const byId = new Map<string, ReaderAnnotation>();
  const spanKeys = new Map<string, string>();
  for (const item of existing) {
    byId.set(item.id, item);
    spanKeys.set(`${item.startOffset}:${item.endOffset}:${item.quote}`, item.id);
  }
  for (const item of incoming) {
    const spanKey = `${item.startOffset}:${item.endOffset}:${item.quote}`;
    const existingId = byId.has(item.id) ? item.id : spanKeys.get(spanKey);
    if (existingId !== undefined) {
      const prev = byId.get(existingId);
      if (prev === undefined || item.updatedAt >= prev.updatedAt) {
        byId.set(existingId, { ...item, id: existingId });
      }
    } else {
      byId.set(item.id, item);
      spanKeys.set(spanKey, item.id);
    }
  }
  return [...byId.values()].sort((a, b) => a.startOffset - b.startOffset);
}

/** Formats reader annotations as clean Markdown reading notes. */
export function formatAnnotationsMarkdown(
  documentTitle: string,
  annotations: readonly ReaderAnnotation[],
): string {
  const lines: string[] = [`# Annotations — ${documentTitle}`, ''];
  if (annotations.length === 0) {
    lines.push('_No annotations._');
    return lines.join('\n');
  }
  annotations.forEach((ann, index) => {
    const quoted = ann.quote.replace(/\r?\n/g, '\n> ');
    const reactionSuffix = ann.reaction !== undefined ? ` ${ann.reaction}` : '';
    lines.push(`## ${index + 1}. Highlight (${ann.color})${reactionSuffix}`);
    lines.push('');
    lines.push(`> ${quoted}`);
    if (ann.note.trim() !== '') {
      lines.push('');
      lines.push(ann.note.trim());
    }
    lines.push('');
  });
  return lines.join('\n').trimEnd() + '\n';
}

/** Client rects of one range that contain the point, inflated by `padPx`. */
export function annotationRectsAtPoint(
  range: Range,
  clientX: number,
  clientY: number,
  padPx = 4,
): DOMRect[] {
  const hits: DOMRect[] = [];
  for (const rect of Array.from(range.getClientRects())) {
    if (rect.width <= 0 && rect.height <= 0) {
      continue;
    }
    if (
      clientX >= rect.left - padPx &&
      clientX <= rect.right + padPx &&
      clientY >= rect.top - padPx &&
      clientY <= rect.bottom + padPx
    ) {
      hits.push(rect);
    }
  }
  return hits;
}

/**
 * Hit-tests painted reader highlights (which have no DOM elements) at a viewport point.
 * With overlapping highlights the innermost one (smallest hit rect) wins.
 */
export function findAnnotationAtPoint(
  clientX: number,
  clientY: number,
  ranges: ReadonlyMap<string, Range>,
  padPx = 4,
): string | null {
  let bestId: string | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const [id, range] of ranges.entries()) {
    for (const rect of annotationRectsAtPoint(range, clientX, clientY, padPx)) {
      const area = rect.width * rect.height;
      if (area < bestArea) {
        bestArea = area;
        bestId = id;
      }
    }
  }
  return bestId;
}
