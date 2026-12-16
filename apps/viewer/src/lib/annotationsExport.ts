import {
  ANNOTATION_CONTEXT_WINDOW,
  isAnnotationColor,
  sanitizeAnnotationRecord,
  type AnnotationColor,
  type DocumentAnnotation,
} from './annotations';

/**
 * Portable annotation interchange.
 *
 * - JSON follows the W3C Web Annotation Data Model (https://www.w3.org/TR/annotation-model/): an
 *   `AnnotationCollection` of `Annotation`s whose targets are `TextQuoteSelector` (+ `TextPositionSelector`)
 *   selectors and whose bodies are `TextualBody` entries (note text, colour / reaction tags).
 * - Markdown renders highlights as blockquotes with notes and page references.
 *
 * Import is strict: untrusted text is size-capped, schema-checked and sanitised, and malformed input
 * never throws.
 */

export const W3C_ANNOTATION_CONTEXT = 'http://www.w3.org/ns/anno.jsonld';
const ID_PREFIX = 'urn:odv:annotation:';
const COLOR_TAG = 'color:';
const REACTION_TAG = 'reaction:';
const PAGE_FRAGMENT_SPEC = 'http://tools.ietf.org/rfc/rfc3778';

/** Hard limits for untrusted imports. */
export const W3C_IMPORT_LIMITS = {
  maxChars: 5_000_000,
  maxItems: 10_000,
  maxQuoteChars: 20_000,
  maxNoteChars: 20_000,
  maxOffset: 1_000_000_000,
} as const;

export interface AnnotationExportMeta {
  readonly fileName: string;
  readonly title?: string;
  /** Optional 1-based page number per annotation id (PDFs / paginated documents). */
  readonly pages?: ReadonlyMap<string, number>;
}

interface TextualBody {
  readonly type: 'TextualBody';
  readonly value: string;
  readonly purpose: 'commenting' | 'tagging';
  readonly format?: 'text/plain';
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function cleanText(value: string, maxChars: number): string {
  return value.replace(CONTROL_CHARS, '').slice(0, maxChars);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function hasType(value: Record<string, unknown>, expected: string): boolean {
  return asArray(value.type).some((t) => t === expected);
}

function validIso(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || value.length > 64) {
    return fallback;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? fallback : new Date(time).toISOString();
}

function boundedOffset(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= W3C_IMPORT_LIMITS.maxOffset
    ? value
    : undefined;
}

function fnvHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function annotationUrn(id: string): string {
  return `${ID_PREFIX}${encodeURIComponent(id)}`;
}

function idFromUrn(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(ID_PREFIX) || value.length > 600) {
    return undefined;
  }
  try {
    const id = decodeURIComponent(value.slice(ID_PREFIX.length)).trim();
    return id !== '' && id.length <= 200 ? id : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// W3C Web Annotation — export
// ---------------------------------------------------------------------------

function toW3cAnnotation(
  ann: DocumentAnnotation,
  fileName: string,
  page: number | undefined,
): Record<string, unknown> {
  const body: TextualBody[] = [];
  if (ann.note.trim() !== '') {
    body.push({ type: 'TextualBody', value: ann.note, purpose: 'commenting', format: 'text/plain' });
  }
  body.push({ type: 'TextualBody', value: `${COLOR_TAG}${ann.color}`, purpose: 'tagging' });
  if (ann.reaction !== undefined) {
    body.push({ type: 'TextualBody', value: `${REACTION_TAG}${ann.reaction}`, purpose: 'tagging' });
  }
  const selector: Array<Record<string, unknown>> = [
    { type: 'TextQuoteSelector', exact: ann.quote, prefix: ann.prefix, suffix: ann.suffix },
    { type: 'TextPositionSelector', start: ann.startOffset, end: ann.endOffset },
  ];
  if (page !== undefined && Number.isInteger(page) && page >= 1) {
    selector.push({ type: 'FragmentSelector', conformsTo: PAGE_FRAGMENT_SPEC, value: `page=${page}` });
  }
  return {
    id: annotationUrn(ann.id),
    type: 'Annotation',
    motivation: ann.note.trim() !== '' ? 'commenting' : 'highlighting',
    created: ann.createdAt,
    modified: ann.updatedAt,
    body,
    target: { source: fileName, selector },
  };
}

/** Serialises annotations as a W3C Web Annotation Data Model `AnnotationCollection` (JSON-LD). */
export function exportAnnotationsAsW3cJson(
  annotations: readonly DocumentAnnotation[],
  docMeta: AnnotationExportMeta,
): string {
  const items = annotations.map((ann) => toW3cAnnotation(ann, docMeta.fileName, docMeta.pages?.get(ann.id)));
  return JSON.stringify(
    {
      '@context': W3C_ANNOTATION_CONTEXT,
      type: 'AnnotationCollection',
      label: docMeta.title ?? docMeta.fileName,
      generator: { type: 'Software', name: 'Office Document Viewer' },
      created: new Date().toISOString(),
      total: items.length,
      items,
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// W3C Web Annotation — import
// ---------------------------------------------------------------------------

export type W3cImportError = 'empty' | 'too-large' | 'invalid-json' | 'not-w3c' | 'too-many-items';

export type W3cImportResult =
  | { readonly ok: true; readonly annotations: DocumentAnnotation[]; readonly skipped: number }
  | { readonly ok: false; readonly error: W3cImportError };

function contextIsW3c(context: unknown): boolean {
  return asArray(context).some(
    (entry) =>
      typeof entry === 'string' &&
      (entry === W3C_ANNOTATION_CONTEXT || entry === 'https://www.w3.org/ns/anno.jsonld'),
  );
}

interface ParsedBodies {
  note: string;
  color?: AnnotationColor;
  reaction?: string;
}

function parseBodies(rawBody: unknown): ParsedBodies {
  const notes: string[] = [];
  const out: ParsedBodies = { note: '' };
  for (const entry of asArray(rawBody).slice(0, 50)) {
    const body = typeof entry === 'string' ? { value: entry } : isRecord(entry) ? entry : null;
    if (body === null || typeof body.value !== 'string') {
      continue;
    }
    const value = cleanText(body.value, W3C_IMPORT_LIMITS.maxNoteChars);
    const purposes = asArray(body.purpose);
    const isTag = purposes.includes('tagging');
    if (isTag || value.startsWith(COLOR_TAG) || value.startsWith(REACTION_TAG)) {
      if (value.startsWith(COLOR_TAG)) {
        const color = value.slice(COLOR_TAG.length).trim().toLowerCase();
        if (isAnnotationColor(color)) {
          out.color = color;
        }
      } else if (value.startsWith(REACTION_TAG)) {
        const reaction = value.slice(REACTION_TAG.length).trim();
        if (reaction !== '' && reaction.length <= 16) {
          out.reaction = reaction;
        }
      } else if (isAnnotationColor(value.trim().toLowerCase())) {
        out.color = value.trim().toLowerCase() as AnnotationColor;
      }
      continue;
    }
    if (value.trim() !== '') {
      notes.push(value);
    }
  }
  out.note = notes.join('\n\n').slice(0, W3C_IMPORT_LIMITS.maxNoteChars);
  return out;
}

function parseOneItem(raw: unknown, docKey: string): DocumentAnnotation | null {
  if (!isRecord(raw) || !hasType(raw, 'Annotation')) {
    return null;
  }
  const target = asArray(raw.target)[0];
  if (!isRecord(target)) {
    return null;
  }
  let quote: Record<string, unknown> | null = null;
  let position: Record<string, unknown> | null = null;
  for (const selector of asArray(target.selector).slice(0, 20)) {
    if (!isRecord(selector)) {
      continue;
    }
    if (quote === null && hasType(selector, 'TextQuoteSelector')) {
      quote = selector;
    } else if (position === null && hasType(selector, 'TextPositionSelector')) {
      position = selector;
    }
  }
  if (quote === null || typeof quote.exact !== 'string') {
    return null;
  }
  const exact = cleanText(quote.exact, W3C_IMPORT_LIMITS.maxQuoteChars);
  if (exact.trim() === '') {
    return null;
  }
  const prefix =
    typeof quote.prefix === 'string' ? cleanText(quote.prefix, 4096).slice(-ANNOTATION_CONTEXT_WINDOW) : '';
  const suffix =
    typeof quote.suffix === 'string' ? cleanText(quote.suffix, 4096).slice(0, ANNOTATION_CONTEXT_WINDOW) : '';
  const start = position !== null ? boundedOffset(position.start) : undefined;
  const end = position !== null ? boundedOffset(position.end) : undefined;
  const startOffset = start ?? 0;
  const endOffset = end !== undefined && end >= startOffset ? end : startOffset + exact.length;

  const bodies = parseBodies(raw.body);
  const now = new Date().toISOString();
  const created = validIso(raw.created, now);
  const id =
    idFromUrn(raw.id) ?? `ann-w3c-${fnvHash(`${docKey}\u0000${exact}\u0000${startOffset}\u0000${prefix}`)}`;

  return sanitizeAnnotationRecord({
    id,
    color: bodies.color ?? 'amber',
    quote: exact,
    prefix,
    suffix,
    startOffset,
    endOffset,
    note: bodies.note,
    ...(bodies.reaction !== undefined ? { reaction: bodies.reaction } : {}),
    createdAt: created,
    updatedAt: validIso(raw.modified, created),
  });
}

/** Strictly parses a W3C Web Annotation JSON document; reports a typed error instead of throwing. */
export function parseW3cAnnotations(jsonText: string, docKey: string): W3cImportResult {
  if (typeof jsonText !== 'string' || jsonText.trim() === '') {
    return { ok: false, error: 'empty' };
  }
  if (jsonText.length > W3C_IMPORT_LIMITS.maxChars) {
    return { ok: false, error: 'too-large' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, error: 'invalid-json' };
  }
  if (!isRecord(parsed) || !contextIsW3c(parsed['@context'])) {
    return { ok: false, error: 'not-w3c' };
  }
  let rawItems: unknown[];
  if (hasType(parsed, 'AnnotationCollection') || hasType(parsed, 'AnnotationPage')) {
    if (!Array.isArray(parsed.items)) {
      return { ok: false, error: 'not-w3c' };
    }
    rawItems = parsed.items;
  } else if (hasType(parsed, 'Annotation')) {
    rawItems = [parsed];
  } else {
    return { ok: false, error: 'not-w3c' };
  }
  if (rawItems.length > W3C_IMPORT_LIMITS.maxItems) {
    return { ok: false, error: 'too-many-items' };
  }
  const annotations: DocumentAnnotation[] = [];
  const seenIds = new Set<string>();
  let skipped = 0;
  for (const raw of rawItems) {
    let item: DocumentAnnotation | null = null;
    try {
      item = parseOneItem(raw, docKey);
    } catch {
      item = null;
    }
    if (item === null || seenIds.has(item.id)) {
      skipped += 1;
      continue;
    }
    seenIds.add(item.id);
    annotations.push(item);
  }
  return { ok: true, annotations, skipped };
}

/** Imports W3C Web Annotation JSON as viewer annotations. Returns `[]` for anything invalid. */
export function importAnnotationsFromW3cJson(jsonText: string, docKey: string): DocumentAnnotation[] {
  const result = parseW3cAnnotations(jsonText, docKey);
  return result.ok ? result.annotations : [];
}

/** `true` when `jsonText` looks like a W3C Web Annotation document (cheap sniff before a full parse). */
export function looksLikeW3cAnnotations(jsonText: string): boolean {
  return jsonText.length <= W3C_IMPORT_LIMITS.maxChars && /"@context"\s*:/.test(jsonText.slice(0, 4096));
}

// ---------------------------------------------------------------------------
// Markdown export
// ---------------------------------------------------------------------------

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export interface MarkdownExportOptions {
  /** Optional 1-based page number per annotation id. */
  readonly pages?: ReadonlyMap<string, number>;
}

/** Formats highlights as Markdown blockquotes with their notes, colour and page references. */
export function exportAnnotationsAsMarkdown(
  annotations: readonly DocumentAnnotation[],
  docTitle: string,
  options: MarkdownExportOptions = {},
): string {
  const lines: string[] = [`# Annotations — ${oneLine(docTitle) || 'Untitled'}`, ''];
  if (annotations.length === 0) {
    lines.push('_No annotations._');
    return `${lines.join('\n')}\n`;
  }
  const sorted = [...annotations].sort((a, b) => a.startOffset - b.startOffset);
  let lastPage: number | undefined;
  for (const ann of sorted) {
    const page = options.pages?.get(ann.id);
    if (page !== undefined && page !== lastPage) {
      lines.push(`## Page ${page}`, '');
      lastPage = page;
    }
    const quoted = ann.quote.trim().replace(/\r?\n/g, '\n> ');
    lines.push(`> ${quoted}${ann.reaction !== undefined ? ` ${ann.reaction}` : ''}`, '');
    if (ann.note.trim() !== '') {
      const noteLines = ann.note.trim().split(/\r?\n/);
      lines.push(`**Note:** ${noteLines[0] ?? ''}`);
      for (const extra of noteLines.slice(1)) {
        lines.push(extra === '' ? '' : `  ${extra}`);
      }
      lines.push('');
    }
    const meta = [`${ann.color} highlight`];
    if (page !== undefined) {
      meta.push(`page ${page}`);
    }
    meta.push(ann.createdAt.slice(0, 10));
    lines.push(`_${meta.join(' · ')}_`, '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
