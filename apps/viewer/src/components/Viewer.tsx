import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type SyntheticEvent,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import {
  computeDocumentIntegrity,
  exportDocumentToMarkdown,
  mathMlToLatex,
  saveFilledPdf,
  type BlockNode,
  type CommentEntry,
  type FlowDocumentIR,
  type FootnoteEntry,
  type InlineNode,
  type OfficeDocumentIR,
  type RevisionViewMode,
} from '@office-document-viewer/core';
import {
  exportSelfContainedHtml,
  mountDocument,
  type OutlineItem,
  type RenderMode,
  type RenderOptions,
} from '@office-document-viewer/renderer';
import styles from '../App.module.css';
import { focusFirstFocusable, preferredScrollBehavior, trapFocusKeyDown } from '../lib/a11y';
import {
  ANNOTATION_COLORS,
  QUICK_REACTIONS,
  annotationRectsAtPoint,
  captureSelectionAnchor,
  clearAnnotationHighlights,
  computeDocumentKey,
  createAnnotationId,
  findAnnotationAtPoint,
  formatAnnotationsMarkdown,
  loadAnnotations,
  mergeAnnotations,
  paintAnnotationHighlights,
  parseAnnotationsJson,
  resolveAnnotationRange,
  saveAnnotations,
  serializeAnnotationsJson,
  type AnnotationColor,
  type ReaderAnnotation,
  type SelectionAnchor,
} from '../lib/annotations';
import { clearHighlights, findMatches, paintHighlights } from '../lib/find';
import {
  expandPdfSelectionToParagraph,
  expandPdfSelectionToWord,
  extractIntelligentPdfSelection,
  type IntelligentPdfSelection,
} from '../lib/pdfSelection';
import { buildPdfOutline, pdfPageDomId, type PdfOutlineEntry } from '../lib/outline';
import { pdfToMarkdown } from '../lib/pdfExport';
import { getRawPdfBytes } from '../lib/load';
import {
  advancePlayback,
  buildStepGroups,
  hiddenBuildElementIds,
  retreatPlayback,
  slideSequence,
  type PlaybackContext,
} from '../lib/playback';
import { ensureMetricFontsForDocument } from '../lib/metricFonts';
import type { UseDisplayPreferences } from '../lib/theme';
import { ThemeSegmented } from './ThemeSegmented';
import { CompareDialog } from './CompareDialog';
import { Inspector } from './Inspector';
import { WorkspaceRuler } from './WorkspaceRuler';

const ZOOM_STEPS = [40, 50, 75, 90, 100, 115, 125, 150, 175, 200] as const;
const MIN_ZOOM: number = ZOOM_STEPS[0];
const MAX_ZOOM: number = ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 200;
const DEFAULT_ZOOM = 100;
const RULER_STORAGE_KEY = 'odv-show-ruler';

/** The page ruler defaults to visible; storage can be missing or blocked, so every access is guarded. */
function readStoredRulerVisible(): boolean {
  try {
    return typeof window === 'undefined' || window.localStorage.getItem(RULER_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function writeStoredRulerVisible(visible: boolean): void {
  try {
    window.localStorage.setItem(RULER_STORAGE_KEY, visible ? 'true' : 'false');
  } catch {
    // Storage can be unavailable (private mode, sandboxed frames); the choice then lasts for this visit only.
  }
}

/**
 * Horizontal space Fit-to-Width must leave free so a slide's full frame lands inside `.workspace`
 * without right-edge clipping: `.workspace` side padding (24px × 2) plus `.odv-slide-stage` side
 * padding (1.5rem = 24px × 2) is 96px, and the rest is a 16px safety margin. Documents keep the
 * original 64px reserve.
 */
const PRESENTATION_FIT_RESERVE_PX = 112;
const DOCUMENT_FIT_RESERVE_PX = 64;
/** Extra horizontal slack on phones for page chrome (padding, hairline borders, zoom rounding). */
const MOBILE_DOCUMENT_FIT_EXTRA_PX = 20;
const MOBILE_BREAKPOINT_QUERY = '(max-width: 768px)';
const PRESENTATION_SWIPE_MIN_PX = 48;
const PRESENTATION_SWIPE_HORIZONTAL_RATIO = 1.4;

function isMobileViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(MOBILE_BREAKPOINT_QUERY).matches
    : false;
}

/** True when the IR carries any tracked change (`w:ins`/`w:del`) or non-empty comments. */
function hasMarkup(doc: OfficeDocumentIR): boolean {
  if ('comments' in doc && doc.comments !== undefined && Object.keys(doc.comments).length > 0) {
    return true;
  }
  const seen = new WeakSet<object>();
  const visit = (node: unknown): boolean => {
    if (node === null || typeof node !== 'object' || seen.has(node)) {
      return false;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      return node.some(visit);
    }
    const record = node as Record<string, unknown>;
    if ('revision' in record && record.revision !== undefined) {
      return true;
    }
    return Object.values(record).some(visit);
  };
  return visit(doc);
}

type SlideView = 'scroll' | 'single';

interface MathPopover {
  /** DOM id of the equation (`odv-eq-N`), used for deep links. */
  readonly id: string;
  readonly title: string;
  readonly top: number;
  readonly left: number;
  readonly width: number;
}

interface NotePopover {
  readonly noteId: string;
  readonly title: string;
  readonly text: string;
  readonly html: string;
  readonly prevNoteId: string | null;
  readonly nextNoteId: string | null;
  readonly top: number;
  readonly left: number;
  readonly width: number;
}

interface XrefPreview {
  readonly label: string;
  readonly snippet: string;
  readonly top: number;
  readonly left: number;
  readonly width: number;
}

const POPOVER_WIDTH_PX = 360;
const POPOVER_MAX_HEIGHT_PX = 320;
const NOTE_COPY_FEEDBACK_MS = 1600;
const POPOVER_MARGIN_PX = 12;
const MATH_POPOVER_WIDTH_PX = 320;
const MATH_POPOVER_HEIGHT_PX = 168;
const XREF_PREVIEW_WIDTH_PX = 300;
const XREF_PREVIEW_MAX_HEIGHT_PX = 120;
const XREF_OPEN_DELAY_MS = 150;
const XREF_SNIPPET_MAX = 220;

function assignAcademicAnchors(stage: HTMLElement): void {
  let equationNum = 0;
  let tableNum = 0;
  let figureNum = 0;
  let chartNum = 0;
  const nodes = stage.querySelectorAll<HTMLElement>(
    '.odv-math, table.odv-table, img.odv-image, .odv-chart',
  );
  nodes.forEach((element) => {
    let isEquation = false;
    let indexNumber: number;
    let domPrefix: string;
    if (element.classList.contains('odv-math')) {
      equationNum += 1;
      isEquation = true;
      domPrefix = 'odv-eq';
      indexNumber = equationNum;
    } else if (element instanceof HTMLTableElement) {
      tableNum += 1;
      domPrefix = 'odv-tbl';
      indexNumber = tableNum;
    } else if (element.classList.contains('odv-chart')) {
      chartNum += 1;
      domPrefix = 'odv-chart';
      indexNumber = chartNum;
    } else {
      figureNum += 1;
      domPrefix = 'odv-fig';
      indexNumber = figureNum;
    }
    // Deterministic deep-link ids; an id the renderer or author already set is kept.
    if (element.id === '') {
      element.id = `${domPrefix}-${indexNumber}`;
    }
    if (isEquation) {
      // Equations are click-to-copy targets, so they must be reachable by keyboard too.
      if (!element.hasAttribute('tabindex')) {
        element.setAttribute('tabindex', '0');
      }
      element.dataset.odvEquationIndex = String(indexNumber);
    }
  });
}

/** Gives links whose rendered content is blank (e.g. an underlined space) an accessible name. */
function labelNamelessLinks(stage: HTMLElement): void {
  stage.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((link) => {
    if (
      (link.textContent ?? '').trim() !== '' ||
      link.hasAttribute('aria-label') ||
      link.hasAttribute('aria-labelledby') ||
      link.querySelector('img[alt]:not([alt=""]), [role="img"][aria-label], svg[aria-label]') !== null
    ) {
      return;
    }
    const label = link.title.trim() || link.getAttribute('href')?.trim() || '';
    if (label !== '') {
      link.setAttribute('aria-label', label);
    }
  });
}

/** Scrolls to the element named by `location.hash` inside the stage, once per loaded document. */
function scrollToLocationHash(
  stage: HTMLElement,
  doneRef: { current: unknown },
  doc: unknown,
): void {
  const raw = window.location.hash.replace(/^#/, '');
  if (raw === '' || doneRef.current === doc) {
    return;
  }
  let id = raw;
  try {
    id = decodeURIComponent(raw);
  } catch {
    // Keep the raw fragment when it is not valid percent-encoding.
  }
  const target = stage.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
  if (target === null) {
    return;
  }
  doneRef.current = doc;
  target.scrollIntoView({ block: 'center', behavior: 'auto' });
  // Layout (fonts, pagination) can settle after mount; correct once on the next frame.
  requestAnimationFrame(() => {
    if (target.isConnected) {
      target.scrollIntoView({ block: 'center', behavior: 'auto' });
    }
  });
}

/** Writes the fragment without adding a history entry or reloading the viewer. */
function replaceLocationHash(id: string): void {
  try {
    window.history.replaceState(null, '', `#${id}`);
  } catch {
    // Sandboxed contexts can reject history changes; the jump itself still works.
  }
}

function flashJumpTarget(element: HTMLElement): void {
  const stage = element.closest('[data-testid="document-stage"]');
  if (stage) {
    stage.querySelectorAll('.odv-jump-flash').forEach((node) => {
      node.classList.remove('odv-jump-flash');
    });
  }
  element.classList.remove('odv-jump-flash');
  void element.offsetWidth;
  element.classList.add('odv-jump-flash');
  if (!element.hasAttribute('tabindex')) {
    element.setAttribute('tabindex', '-1');
  }
  element.focus({ preventScroll: true });
  window.setTimeout(() => {
    element.classList.remove('odv-jump-flash');
  }, 1200);
}

function plainTextFromInlines(nodes: readonly InlineNode[]): string {
  const parts: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'text') {
      parts.push(node.text);
    } else if (node.kind === 'hyperlink') {
      parts.push(plainTextFromInlines(node.children));
    } else if (node.kind === 'ruby') {
      parts.push(plainTextFromInlines(node.base));
    }
  }
  return parts.join('');
}

function plainTextFromBlocks(blocks: readonly BlockNode[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      const text = plainTextFromInlines(block.children).trim();
      if (text !== '') {
        parts.push(text);
      }
    } else if (block.kind === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) {
          parts.push(plainTextFromBlocks(cell.blocks));
        }
      }
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function truncateNoteLabel(text: string, max = 72): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

type NotesFilter = 'all' | 'annotations' | 'comments' | 'footnotes';

const NOTES_FILTER_LABELS: Readonly<Record<NotesFilter, string>> = {
  all: 'All',
  annotations: 'Annotations',
  comments: 'Comments',
  footnotes: 'Footnotes',
};

const COMMENT_AVATAR_TONES = 6;

/** Deterministic tone index so one author always keeps the same avatar colour. */
function commentAvatarTone(author: string): number {
  let hash = 0;
  for (const char of author) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  }
  return hash % COMMENT_AVATAR_TONES;
}

/** First letter of the author's name (or their initials for a "Given Family" pair). */
function commentAvatarInitial(author: string, initials: string | undefined): string {
  const fromInitials = initials?.trim();
  const source = fromInitials !== undefined && fromInitials !== '' ? fromInitials : author;
  const first = Array.from(source.trim())[0];
  return first === undefined ? '?' : first.toLocaleUpperCase();
}

/** Short quiet date ("Mar 4, 2024"); an unparseable stamp is dropped rather than shown raw. */
function formatCommentDate(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function footnoteOrdinal(entry: FootnoteEntry, footnotes: FlowDocumentIR['footnotes']): number {
  const siblings = Object.values(footnotes).filter((note) => note.kind === entry.kind);
  const index = siblings.findIndex((note) => note.id === entry.id);
  return index >= 0 ? index + 1 : 0;
}

/** Reads a rendered note (`<li id="odv-fn-…">`) as plain text, without the leading `↩` back-link. */
function truncateSnippet(text: string, max = XREF_SNIPPET_MAX): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) {
    return normalized;
  }
  return `${normalized.slice(0, max - 1).trimEnd()}…`;
}

function textFromContainer(element: Element | null): string {
  if (element === null) {
    return '';
  }
  return truncateSnippet((element as HTMLElement).innerText ?? element.textContent ?? '');
}

function xrefTargetLabel(target: HTMLElement): string {
  const tag = target.tagName;
  if (/^H[1-6]$/.test(tag)) {
    return 'Section';
  }
  if (target.classList.contains('odv-math') || target.querySelector('math') !== null) {
    return 'Equation';
  }
  if (target instanceof HTMLTableElement || target.classList.contains('odv-table')) {
    return 'Table';
  }
  if (target.classList.contains('odv-chart')) {
    return 'Figure';
  }
  if (target instanceof HTMLImageElement || target.classList.contains('odv-image')) {
    return 'Figure';
  }
  if (target.classList.contains('odv-bookmark')) {
    return 'Bookmark';
  }
  return 'Bookmark';
}

function snippetForXrefTarget(target: HTMLElement): string {
  if (target.classList.contains('odv-bookmark')) {
    const text = textFromContainer(target);
    if (text !== '') {
      return text;
    }
    const enclosure =
      target.closest('p, h1, h2, h3, h4, h5, h6, section, table, li, .odv-section-body') ??
      target.parentElement;
    return textFromContainer(enclosure);
  }
  const aria = target.getAttribute('aria-label')?.trim();
  if (aria !== undefined && aria !== '') {
    return truncateSnippet(aria);
  }
  return textFromContainer(target);
}

function resolveXrefTarget(stage: HTMLElement, hashId: string): { label: string; snippet: string } | null {
  const target = stage.querySelector<HTMLElement>(`#${CSS.escape(hashId)}`);
  if (!target) {
    return null;
  }
  const snippet = snippetForXrefTarget(target);
  if (snippet === '') {
    return null;
  }
  return { label: xrefTargetLabel(target), snippet };
}

function isInternalXrefLink(link: HTMLAnchorElement): boolean {
  const href = link.getAttribute('href') ?? '';
  if (!href.startsWith('#') || href.length <= 1) {
    return false;
  }
  if (link.classList.contains('odv-fnref')) {
    return false;
  }
  if (href.startsWith('#odv-fn-') || href.startsWith('#odv-fnref-')) {
    return false;
  }
  return true;
}

type NoteKind = 'footnote' | 'endnote';

interface RenderedNoteContent {
  readonly text: string;
  readonly html: string;
}

const NOTE_PRINT_LAYOUT_STYLES = [
  'padding-left',
  'padding-right',
  'text-indent',
  'margin-left',
  'margin-right',
  'font-family',
  'font-size',
  'line-height',
  'color',
] as const;

function stripNotePrintLayoutStyles(root: HTMLElement): void {
  for (const el of root.querySelectorAll<HTMLElement>('[style]')) {
    for (const prop of NOTE_PRINT_LAYOUT_STYLES) {
      el.style.removeProperty(prop);
    }
    if (!(el.getAttribute('style') ?? '').trim()) {
      el.removeAttribute('style');
    }
  }
}

function hardenNoteLinks(root: HTMLElement): void {
  for (const anchor of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const href = anchor.getAttribute('href') ?? '';
    if (href.startsWith('#')) {
      continue;
    }
    if (/^(https?:|mailto:)/i.test(href)) {
      anchor.setAttribute('target', '_blank');
      anchor.setAttribute('rel', 'noopener noreferrer');
    }
  }
}

function readRenderedNote(stage: HTMLElement, noteId: string): RenderedNoteContent | null {
  const item = stage.querySelector<HTMLElement>(`li[id="odv-fn-${CSS.escape(noteId)}"]`);
  if (!item) {
    return null;
  }
  const clone = item.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('a[href^="#odv-fnref-"]').forEach((link) => link.remove());
  clone.querySelectorAll('.odv-fn-marker').forEach((marker) => marker.remove());
  const bodyEl = clone.querySelector<HTMLElement>('.odv-fn-body') ?? clone;
  stripNotePrintLayoutStyles(bodyEl);
  hardenNoteLinks(bodyEl);
  const text = (bodyEl.textContent ?? '').replace(/\s+/g, ' ').trim();
  const html = bodyEl.innerHTML.trim();
  if (text === '' && html === '') {
    return null;
  }
  return { text, html };
}

function collectRenderedNoteIds(
  stage: HTMLElement,
  kind: NoteKind,
  footnotes: FlowDocumentIR['footnotes'],
): string[] {
  const ids: string[] = [];
  for (const li of stage.querySelectorAll<HTMLElement>('li[id^="odv-fn-"]')) {
    const noteId = li.id.slice('odv-fn-'.length);
    if (noteId === '') {
      continue;
    }
    const entry = footnotes[noteId];
    const noteKind = (entry?.kind ?? 'footnote') as NoteKind;
    if (noteKind === kind) {
      ids.push(noteId);
    }
  }
  return ids;
}

function notePopoverTitleFor(kind: NoteKind, index: number, total: number): string {
  const noun = kind === 'endnote' ? 'Endnote' : 'Footnote';
  if (total <= 1) {
    return `${noun} 1`;
  }
  return `${noun} ${index + 1} of ${total}`;
}

function buildNotePopoverFields(
  stage: HTMLElement,
  noteId: string,
  kind: NoteKind,
  footnotes: FlowDocumentIR['footnotes'],
  content: RenderedNoteContent,
): Pick<NotePopover, 'noteId' | 'title' | 'text' | 'html' | 'prevNoteId' | 'nextNoteId'> {
  const ordered = collectRenderedNoteIds(stage, kind, footnotes);
  if (ordered.length === 0) {
    const entry = footnotes[noteId];
    const siblings = Object.values(footnotes).filter((note) => note.kind === kind);
    const ordinal =
      entry === undefined ? 0 : siblings.findIndex((note) => note.id === entry.id) + 1;
    const noun = kind === 'endnote' ? 'Endnote' : 'Footnote';
    const title =
      siblings.length > 1 && ordinal > 0
        ? `${noun} ${ordinal} of ${siblings.length}`
        : ordinal > 0
          ? `${noun} ${ordinal}`
          : noun;
    return {
      noteId,
      title,
      text: content.text,
      html: content.html,
      prevNoteId: null,
      nextNoteId: null,
    };
  }
  const index = ordered.indexOf(noteId);
  const resolvedIndex = index >= 0 ? index : 0;
  const title =
    index >= 0
      ? notePopoverTitleFor(kind, index, ordered.length)
      : notePopoverTitleFor(kind, resolvedIndex, ordered.length);
  const prevNoteId = index > 0 ? ordered[index - 1]! : null;
  const nextNoteId = index >= 0 && index < ordered.length - 1 ? ordered[index + 1]! : null;
  return {
    noteId,
    title,
    text: content.text,
    html: content.html,
    prevNoteId,
    nextNoteId,
  };
}

/** "A−" / "A+" glyph drawn as an icon so the button's accessible name stays its aria-label. */
function TextSizeGlyph({ sign }: { readonly sign: 'minus' | 'plus' }) {
  return (
    <svg width="26" height="16" viewBox="0 0 26 16" fill="none" aria-hidden="true">
      <text x="0" y="13" fontSize="14" fontWeight="700" fill="currentColor" fontFamily="system-ui, sans-serif">
        A
      </text>
      <path
        d={sign === 'minus' ? 'M14.5 8h8' : 'M14.5 8h8M18.5 4v8'}
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
    </svg>
  );
}

interface AnnotationPopover {
  readonly id: string;
  readonly top: number;
  readonly left: number;
  readonly width: number;
}

const ANNOTATION_POPOVER_MAX_HEIGHT_PX = 380;
const ANNOTATION_POPOVER_WIDTH_PX = 340;

/** Positions a popover under (or above) its anchor, clamped inside the workspace/viewport bounds. */
function placePopover(
  anchor: { getBoundingClientRect(): DOMRect },
  bounds: DOMRect,
  maxHeight: number = POPOVER_MAX_HEIGHT_PX,
  preferredWidth: number = POPOVER_WIDTH_PX,
): { top: number; left: number; width: number } {
  const rect = anchor.getBoundingClientRect();
  const minLeft = Math.max(bounds.left, 0) + POPOVER_MARGIN_PX;
  const maxRight = Math.min(bounds.right, window.innerWidth) - POPOVER_MARGIN_PX;
  const minTop = Math.max(bounds.top, 0) + POPOVER_MARGIN_PX;
  const maxBottom = Math.min(bounds.bottom, window.innerHeight) - POPOVER_MARGIN_PX;
  const width = Math.max(200, Math.min(preferredWidth, maxRight - minLeft));
  const left = Math.max(minLeft, Math.min(rect.left, maxRight - width));
  const below = rect.bottom + 8;
  const fitsBelow = below + maxHeight <= maxBottom;
  const above = rect.top - 8 - maxHeight;
  const rawTop = fitsBelow || above < minTop ? below : above;
  const top = Math.max(minTop, Math.min(rawTop, maxBottom - maxHeight));
  return { top, left, width };
}

interface SelectionStats {
  readonly text: string;
}

type SelectionCopyState = 'idle' | 'copied' | 'failed';
type SelectionCopyKind = 'copy' | 'quote' | 'lines';

const SELECTION_COPY_FEEDBACK_MS = 1600;

/** Null when the selection is empty or whitespace-only. */
function computeSelectionStats(text: string): SelectionStats | null {
  const trimmed = text.trim();
  if (trimmed === '') {
    return null;
  }
  return { text };
}

/** Legacy copy path for contexts without the async Clipboard API. Restores the user's selection. */
function copyWithExecCommand(text: string): boolean {
  const selection = window.getSelection();
  const savedRanges: Range[] = [];
  if (selection !== null) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      savedRanges.push(selection.getRangeAt(index).cloneRange());
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  let copied = false;
  try {
    textarea.select();
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    textarea.remove();
    if (selection !== null) {
      selection.removeAllRanges();
      for (const range of savedRanges) {
        selection.addRange(range);
      }
    }
  }
  return copied;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied or insecure context: fall through to the legacy path.
  }
  return copyWithExecCommand(text);
}

const EMPTY_ANNOTATIONS: readonly ReaderAnnotation[] = [];
const ANNOTATION_STATUS_MS = 2600;

/** Groups threaded Word comments: replies nest under an existing parent; orphans stay top-level. */
function groupCommentThreads(comments: Readonly<Record<string, CommentEntry>> | undefined): {
  readonly roots: readonly CommentEntry[];
  readonly replies: ReadonlyMap<string, readonly CommentEntry[]>;
} {
  const entries = Object.values(comments ?? {});
  const ids = new Set(entries.map((entry) => entry.id));
  const replies = new Map<string, CommentEntry[]>();
  const roots: CommentEntry[] = [];
  for (const entry of entries) {
    if (entry.parentId !== undefined && entry.parentId !== entry.id && ids.has(entry.parentId)) {
      const list = replies.get(entry.parentId) ?? [];
      list.push(entry);
      replies.set(entry.parentId, list);
    } else {
      roots.push(entry);
    }
  }
  return { roots, replies };
}

function annotationFileBase(title: string): string {
  const base = title
    .replace(/\.[^./\\]+$/, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return base === '' ? 'document' : base;
}

function downloadTextFile(filename: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportFileBasename(title: string): string {
  const raw = title.trim() === '' ? 'document' : title.trim().replace(/\.[a-z0-9]+$/i, '');
  const safe = raw.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe === '' ? 'document' : safe;
}

type DocumentMenuId = 'file' | 'view' | 'tools' | 'help';

type DocumentMenuEntry =
  | { readonly kind: 'separator'; readonly key: string }
  | {
      readonly kind: 'item';
      readonly key: string;
      readonly label: string;
      readonly hint?: string;
      readonly role?: 'menuitem' | 'menuitemcheckbox' | 'menuitemradio';
      readonly checked?: boolean;
      readonly disabled?: boolean;
      readonly testId?: string;
      readonly onSelect: () => void;
    };

const DOCUMENT_MENUS: readonly { readonly id: DocumentMenuId; readonly label: string }[] = [
  { id: 'file', label: 'File' },
  { id: 'view', label: 'View' },
  { id: 'tools', label: 'Tools' },
  { id: 'help', label: 'Help' },
];

/** Visual state mirrored into the URL (`mode`, `zoom`, `page`, `slide`, `pos`) so links restore the same view. */
export interface ViewerUrlViewState {
  readonly mode?: 'page-sheet' | 'paginated' | 'reflow';
  readonly zoom?: number | 'fit';
  readonly page?: number;
  readonly slide?: number;
  readonly pos?: number;
}

/** Latest visual state, read by the debounced URL sync without re-running effects on every scroll frame. */
interface ViewStateSnapshot {
  readonly isPresentation: boolean;
  readonly mode: RenderMode;
  readonly fitToWidth: boolean;
  readonly manualZoom: number;
  readonly activeSlideIndex: number;
  readonly pageCurrent: number | null;
}

/** Keeps a restored zoom inside the same bounds the zoom controls step through. */
function clampRestoredZoom(zoom: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(zoom)));
}

/** Render mode restored from the URL; URL `paginated`/`page-sheet` both mean Pages (PDFs use `page-sheet`). */
function initialRenderMode(
  doc: OfficeDocumentIR,
  viewState: ViewerUrlViewState | undefined,
): RenderMode {
  if (viewState?.mode === 'reflow') {
    return 'reflow';
  }
  if (viewState?.mode === 'paginated' || viewState?.mode === 'page-sheet') {
    return doc.kind === 'pdf' ? 'page-sheet' : 'paginated';
  }
  return isMobileViewport() ? 'reflow' : doc.kind === 'pdf' ? 'page-sheet' : 'paginated';
}

function initialFitToWidth(viewState: ViewerUrlViewState | undefined): boolean {
  return typeof viewState?.zoom === 'number' ? false : true;
}

function initialManualZoom(viewState: ViewerUrlViewState | undefined): number {
  return typeof viewState?.zoom === 'number' ? clampRestoredZoom(viewState.zoom) : DEFAULT_ZOOM;
}

function initialSlideIndex(doc: OfficeDocumentIR, viewState: ViewerUrlViewState | undefined): number {
  if (doc.kind !== 'presentation' || doc.slides.length === 0) {
    return 0;
  }
  const requested = (viewState?.slide ?? 1) - 1;
  return Math.max(0, Math.min(doc.slides.length - 1, requested));
}

/** Fraction (0–1) of the scrollable range the workspace is currently scrolled through. */
function scrollRatioOf(workspace: HTMLElement): number {
  const range = workspace.scrollHeight - workspace.clientHeight;
  if (range <= 0) {
    return 0;
  }
  return Math.min(1, Math.max(0, workspace.scrollTop / range));
}

/** Visual state to mirror into the URL for the current snapshot (Reader and Pages share `mode=reflow|paginated`). */
function viewUrlStateFor(
  snapshot: ViewStateSnapshot,
  workspace: HTMLElement | null,
): ViewerUrlViewState {
  const zoom: number | 'fit' = snapshot.fitToWidth ? 'fit' : snapshot.manualZoom;
  if (snapshot.isPresentation) {
    return { zoom, slide: snapshot.activeSlideIndex + 1 };
  }
  const reflow = snapshot.mode === 'reflow';
  const ratio = workspace === null ? 0 : scrollRatioOf(workspace);
  return {
    mode: reflow ? 'reflow' : 'paginated',
    zoom,
    ...(!reflow && snapshot.pageCurrent !== null ? { page: snapshot.pageCurrent } : {}),
    ...(ratio > 0.005 ? { pos: Math.round(ratio * 1000) / 1000 } : {}),
  };
}

export interface ViewerProps {
  readonly doc: OfficeDocumentIR;
  readonly title: string;
  readonly onClose: () => void;
  readonly display: UseDisplayPreferences;
  /** View state from the URL, applied once when this document mounts. */
  readonly initialViewState?: ViewerUrlViewState;
  /** Called (debounced) when the visual state changes, so the URL can mirror it without new history entries. */
  readonly onViewStateChange?: (state: ViewerUrlViewState) => void;
}

const VIEW_SYNC_SCROLL_DEBOUNCE_MS = 250;
const VIEW_SYNC_CHANGE_DEBOUNCE_MS = 60;

export function Viewer({
  doc,
  title,
  onClose,
  display,
  initialViewState,
  onViewStateChange,
}: ViewerProps) {
  const {
    themePreference,
    resolvedTheme,
    systemDark,
    contrastPreference,
    highContrast,
    systemHighContrast,
    dyslexiaMode,
    setThemePreference,
    setContrastPreference,
    toggleHighContrast,
    toggleDyslexiaMode,
  } = display;
  const stageRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const matchesRef = useRef<Range[]>([]);
  const activeSlideRef = useRef(0);
  // Document whose view state was seeded from the URL (or reset on a later doc swap), used to skip the first reset.
  const viewStateDocRef = useRef<OfficeDocumentIR | null>(doc);
  // The document this Viewer mounted with; only its URL state is restored, and only once.
  const mountedDocRef = useRef(doc);
  const viewRestoredRef = useRef(false);
  const viewSyncTimerRef = useRef<number | null>(null);
  const viewSnapshotRef = useRef<ViewStateSnapshot | null>(null);
  const onViewStateChangeRef = useRef(onViewStateChange);
  onViewStateChangeRef.current = onViewStateChange;
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverAnchorRef = useRef<HTMLElement | null>(null);
  const slideViewRef = useRef<SlideView>('scroll');
  const pendingCommentJumpRef = useRef<string | null>(null);
  const presentationOverlayRef = useRef<HTMLDivElement>(null);
  const presentationHostRef = useRef<HTMLDivElement>(null);
  const presentationFullscreenRef = useRef(false);
  const presentationTouchStartRef = useRef<{ readonly x: number; readonly y: number } | null>(
    null,
  );
  const mobilePageJumpInputRef = useRef<HTMLInputElement>(null);
  const outlineButtonRef = useRef<HTMLButtonElement>(null);
  const inspectorButtonRef = useRef<HTMLButtonElement>(null);
  const displayMenuButtonRef = useRef<HTMLButtonElement>(null);
  const displayPopoverRef = useRef<HTMLDivElement>(null);
  const shortcutsDialogRef = useRef<HTMLDialogElement>(null);
  const shortcutsPreviouslyFocusedRef = useRef<HTMLElement | null>(null);
  const presentButtonRef = useRef<HTMLButtonElement>(null);
  const mobileFindToggleRef = useRef<HTMLButtonElement>(null);
  const mobileMoreButtonRef = useRef<HTMLButtonElement>(null);
  const mobileSheetRef = useRef<HTMLDivElement>(null);
  const [viewerStatus, setViewerStatus] = useState('');
  const viewerStatusTimerRef = useRef<number | null>(null);
  const announceViewer = useCallback((message: string) => {
    setViewerStatus(message);
    if (viewerStatusTimerRef.current !== null) {
      window.clearTimeout(viewerStatusTimerRef.current);
    }
    viewerStatusTimerRef.current = window.setTimeout(() => {
      viewerStatusTimerRef.current = null;
      setViewerStatus('');
    }, 1800);
  }, []);

  const isPresentation = doc.kind === 'presentation';
  const isPdf = doc.kind === 'pdf';
  const [isMobile, setIsMobile] = useState<boolean>(() => isMobileViewport());
  const [mobileFindOpen, setMobileFindOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const pagesMode: RenderMode = isPdf ? 'page-sheet' : 'paginated';
  // Phones default to single-column Reader so documents are immediately readable without pinching;
  // desktop defaults to real Pages (paginated for flow docs, fixed pages for PDFs).
  const [mode, setMode] = useState<RenderMode>(() => initialRenderMode(doc, initialViewState));
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
  const [displayMenuPlacement, setDisplayMenuPlacement] = useState<{
    readonly top: number;
    readonly right: number;
  }>({ top: 0, right: 8 });
  // High Contrast is orthogonal to Light / Dark: it picks the matching high-contrast document palette.
  const renderTheme = (
    highContrast
      ? resolvedTheme === 'dark'
        ? 'high-contrast-dark'
        : 'high-contrast-light'
      : resolvedTheme
  ) as NonNullable<RenderOptions['theme']>;
  const [revisionMode, setRevisionMode] = useState<RevisionViewMode>('final');
  const showMarkup = revisionMode === 'all-markup';
  const docHasMarkup = useMemo(() => hasMarkup(doc), [doc]);
  const integrity = useMemo(() => computeDocumentIntegrity(doc), [doc]);
  const integrityLabel =
    integrity.grade === 'verified'
      ? 'Verified Integrity'
      : integrity.grade === 'advisory'
        ? 'Advisory'
        : 'Degraded';
  const [fitToWidth, setFitToWidth] = useState(() => initialFitToWidth(initialViewState));
  const [manualZoom, setManualZoom] = useState(() => initialManualZoom(initialViewState));
  const [fitZoom, setFitZoom] = useState(DEFAULT_ZOOM);
  // Start with the document outline collapsed by default so the reading canvas has maximum room.
  const [outlineOpen, setOutlineOpen] = useState(false);
  const autoCollapsedOutlineRef = useRef(false);
  const reflowAnchorRef = useRef<{ readonly element: Element; readonly progress: number } | null>(null);
  const lastReflowWidthRef = useRef(0);
  const restoringReflowScrollRef = useRef(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [showAnnotations, setShowAnnotations] = useState(true);
  const notesTriggerRef = useRef<HTMLButtonElement>(null);
  // Two-line document header: collapsible for extra reading room, with a quiet text menu strip.
  const [headerCollapsed, setHeaderCollapsed] = useState(false);
  const [notesFilter, setNotesFilter] = useState<NotesFilter>('all');
  const [rulerVisible, setRulerVisible] = useState(readStoredRulerVisible);
  useEffect(() => {
    writeStoredRulerVisible(rulerVisible);
  }, [rulerVisible]);
  const [openMenu, setOpenMenu] = useState<{
    readonly id: DocumentMenuId;
    readonly top: number;
    readonly left: number;
  } | null>(null);
  const menuTriggerRefs = useRef<Partial<Record<DocumentMenuId, HTMLButtonElement | null>>>({});
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<readonly OutlineItem[]>([]);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const pinnedOutlineRef = useRef<{ readonly id: string; readonly until: number } | null>(null);
  const [workspaceScrolled, setWorkspaceScrolled] = useState(false);
  const [pageTelemetry, setPageTelemetry] = useState<{
    readonly current: number;
    readonly total: number;
  } | null>(null);
  const [activeSlideIndex, setActiveSlideIndex] = useState(() =>
    initialSlideIndex(doc, initialViewState),
  );
  const [slideView, setSlideView] = useState<SlideView>('scroll');
  slideViewRef.current = slideView;
  const [notePopover, setNotePopover] = useState<NotePopover | null>(null);
  const [noteCopyState, setNoteCopyState] = useState<'idle' | 'copied'>('idle');
  const [mathPopover, setMathPopover] = useState<MathPopover | null>(null);
  const [annPopover, setAnnPopover] = useState<AnnotationPopover | null>(null);
  const [annPopNote, setAnnPopNote] = useState('');
  const [annPopCopyState, setAnnPopCopyState] = useState<'idle' | 'copied'>('idle');
  const annPopoverRef = useRef<HTMLDivElement>(null);
  const annPopAnchorRef = useRef<{ id: string; clientX: number; clientY: number } | null>(null);
  const annPopReturnFocusRef = useRef<HTMLElement | null>(null);
  const annPopNoteRef = useRef('');
  annPopNoteRef.current = annPopNote;
  const [xrefPreview, setXrefPreview] = useState<XrefPreview | null>(null);
  const [mathCopyStatus, setMathCopyStatus] = useState('');
  const mathPopoverRef = useRef<HTMLDivElement>(null);
  const xrefAnchorRef = useRef<HTMLAnchorElement | null>(null);
  const xrefPreviewRef = useRef<HTMLDivElement>(null);
  const xrefOpenTimerRef = useRef<number | null>(null);
  const mathAnchorRef = useRef<HTMLElement | null>(null);
  const hashScrolledDocRef = useRef<unknown>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [findQuery, setFindQuery] = useState('');
  const [findMatchCase, setFindMatchCase] = useState(false);
  const [findWholeWord, setFindWholeWord] = useState(false);
  const [matchIndex, setMatchIndex] = useState(-1);
  const [matchCount, setMatchCount] = useState(0);
  const [presentationOpen, setPresentationOpen] = useState(false);
  const [presentationNotesOpen, setPresentationNotesOpen] = useState(false);
  const [customShowName, setCustomShowName] = useState<string | null>(null);
  const [buildStep, setBuildStep] = useState(0);
  const buildStepRef = useRef(0);
  buildStepRef.current = buildStep;
  const [compareOpen, setCompareOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [mobilePageJumpOpen, setMobilePageJumpOpen] = useState(false);
  const [mobilePageJumpDraft, setMobilePageJumpDraft] = useState('1');
  const shortcutsDialogTitleId = useId();
  const [selectionStats, setSelectionStats] = useState<SelectionStats | null>(null);
  const [selectionCopyState, setSelectionCopyState] = useState<SelectionCopyState>('idle');
  const [pdfSelection, setPdfSelection] = useState<IntelligentPdfSelection | null>(null);
  const selectionAnchorRef = useRef<SelectionAnchor | null>(null);
  const [marginSelectionPos, setMarginSelectionPos] = useState<{ top: number; left: number } | null>(null);
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const [marginItems, setMarginItems] = useState<
    readonly (
      | { readonly kind: 'reaction'; readonly id: string; readonly reaction: string; readonly top: number; readonly left: number }
      | {
          readonly kind: 'note';
          readonly id: string;
          readonly color: AnnotationColor;
          readonly note: string;
          readonly reaction?: string;
          readonly top: number;
          readonly left: number;
        }
    )[]
  >([]);
  const [focusedWidth, setFocusedWidth] = useState(false);
  const selectionCopyTimerRef = useRef<number | null>(null);
  const docKey = useMemo(() => computeDocumentKey(doc, title), [doc, title]);
  const [annotationState, setAnnotationState] = useState(() => ({
    key: docKey,
    items: loadAnnotations(docKey),
  }));
  const readerAnnotations =
    annotationState.key === docKey ? annotationState.items : EMPTY_ANNOTATIONS;
  const readerAnnotationsRef = useRef<readonly ReaderAnnotation[]>(readerAnnotations);
  readerAnnotationsRef.current = readerAnnotations;
  const archivalReaderNotes = useMemo(
    () =>
      readerAnnotations.map((item) => ({
        quote: item.quote,
        note: item.note,
        color: item.color,
      })),
    [readerAnnotations],
  );
  const annotationRangesRef = useRef<ReadonlyMap<string, Range>>(new Map());
  const importInputRef = useRef<HTMLInputElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const annotationStatusTimerRef = useRef<number | null>(null);
  const [annotationStatus, setAnnotationStatus] = useState('');
  const [draftAnchor, setDraftAnchor] = useState<SelectionAnchor | null>(null);
  const [draftColor, setDraftColor] = useState<AnnotationColor>('amber');
  const [draftNote, setDraftNote] = useState('');
  const [editingAnnotationId, setEditingAnnotationId] = useState<string | null>(null);
  const [editColor, setEditColor] = useState<AnnotationColor>('amber');
  const [editNote, setEditNote] = useState('');
  const [pdfFormValues, setPdfFormValues] = useState<ReadonlyMap<string, string | boolean>>(
    () => new Map(),
  );
  const pdfFormValuesRef = useRef<ReadonlyMap<string, string | boolean>>(pdfFormValues);
  pdfFormValuesRef.current = pdfFormValues;
  const [formResetTick, setFormResetTick] = useState(0);

  const flowDoc = doc.kind === 'flow' ? doc : null;
  const rawPdfBytes = doc.kind === 'pdf' ? getRawPdfBytes(doc) : undefined;
  const hasEditablePdfForms = useMemo(() => {
    if (doc.kind !== 'pdf' || rawPdfBytes === undefined || doc.encryption !== undefined) {
      return false;
    }
    return doc.pages.some((p) =>
      p.annotations.some(
        (a) =>
          a.kind === 'widget' &&
          a.readOnly !== true &&
          a.hidden !== true &&
          a.noView !== true &&
          (a.fieldType === 'text' ||
            a.fieldType === 'checkbox' ||
            a.fieldType === 'radio' ||
            a.fieldType === 'choice'),
      ),
    );
  }, [doc, rawPdfBytes]);
  const pdfOutline = useMemo(() => (doc.kind === 'pdf' ? buildPdfOutline(doc) : []), [doc]);
  const sidebarNotesCount =
    flowDoc === null
      ? 0
      : Object.keys(flowDoc.footnotes).length + Object.keys(flowDoc.comments ?? {}).length;
  const totalNotesCount = sidebarNotesCount + readerAnnotations.length;
  const supportsNotesPanel = flowDoc !== null || isPdf;
  const commentThreads = useMemo(() => groupCommentThreads(flowDoc?.comments), [flowDoc]);
  const hasFootnoteEntries =
    flowDoc !== null &&
    Object.values(flowDoc.footnotes).some((n) => n.kind === 'footnote' || n.kind === 'endnote');
  const availableNotesFilters: readonly NotesFilter[] = [
    ...(readerAnnotations.length > 0 ? (['annotations'] as const) : []),
    ...(commentThreads.roots.length > 0 ? (['comments'] as const) : []),
    ...(hasFootnoteEntries ? (['footnotes'] as const) : []),
  ];
  // Filter chips only appear when at least two kinds of notes exist; a filter whose notes vanish falls back to All.
  const activeNotesFilter: NotesFilter =
    availableNotesFilters.length >= 2 && availableNotesFilters.includes(notesFilter)
      ? notesFilter
      : 'all';
  const activePresentationSlide =
    doc.kind === 'presentation' ? doc.slides[activeSlideIndex] : undefined;
  const sequence = useMemo(
    () => (doc.kind === 'presentation' ? slideSequence(doc, customShowName) : []),
    [doc, customShowName],
  );
  const sequencePos = Math.max(0, sequence.indexOf(activeSlideIndex));
  const activeBuildGroups = useMemo(() => buildStepGroups(activePresentationSlide), [activePresentationSlide]);
  const nextSlideInSequence =
    doc.kind === 'presentation' ? doc.slides[sequence[sequencePos + 1] ?? -1] : undefined;
  const activeSlideHasSpeakerNotes =
    activePresentationSlide?.speakerNotes !== undefined &&
    activePresentationSlide.speakerNotes.length > 0;
  const activeSlideSpeakerNotesText =
    activePresentationSlide?.speakerNotes === undefined
      ? ''
      : truncateNoteLabel(plainTextFromBlocks(activePresentationSlide.speakerNotes), 2000);

  const selectRenderMode = useCallback((nextMode: RenderMode) => {
    setMode(nextMode);
    if (isMobileViewport()) {
      setFitToWidth(nextMode !== 'reflow');
    }
    announceViewer(nextMode === 'reflow' ? 'Reader view' : 'Pages view');
  }, [announceViewer]);

  // Reader mode always reflows fluidly to the available width, so Fit-to-Width zoom scaling
  // only applies to fixed-page / slide modes (never shrink Reader text as the browser narrows).
  const effectiveFitToWidth = mode !== 'reflow' && fitToWidth;
  const zoom = effectiveFitToWidth ? fitZoom : manualZoom;

  function stepZoom(direction: -1 | 1): void {
    const next =
      direction < 0
        ? ([...ZOOM_STEPS].reverse().find((step) => step < zoom) ?? MIN_ZOOM)
        : (ZOOM_STEPS.find((step) => step > zoom) ?? MAX_ZOOM);
    setFitToWidth(false);
    setManualZoom(next);
  }

  useEffect(() => {
    // The first run for this document keeps the view state seeded from the URL; later doc swaps reset it.
    const seededFromUrl = viewStateDocRef.current === doc;
    viewStateDocRef.current = doc;
    if (!seededFromUrl) {
      setMode(initialRenderMode(doc, undefined));
      setFitToWidth(true);
      setManualZoom(DEFAULT_ZOOM);
      activeSlideRef.current = 0;
      setActiveSlideIndex(0);
    } else {
      activeSlideRef.current = initialSlideIndex(doc, initialViewState);
    }
    setRevisionMode('final');
    pinnedOutlineRef.current = null;
    setActiveHeadingId(null);
    setPageTelemetry(null);
    setSlideView('scroll');
    popoverAnchorRef.current = null;
    setNotePopover(null);
    mathAnchorRef.current = null;
    setMathPopover(null);
    setMathCopyStatus('');
    setCommentsOpen(false);
    pendingCommentJumpRef.current = null;
    setPresentationOpen(false);
    setPresentationNotesOpen(false);
    setCustomShowName(null);
    setBuildStep(0);
    presentationFullscreenRef.current = false;
    setCompareOpen(false);
    setFocusedWidth(false);
    setSelectionCopyState('idle');
    selectionAnchorRef.current = null;
    setMarginSelectionPos(null);
    setReactionPickerOpen(false);
    setMarginItems([]);
    setDraftAnchor(null);
    setDraftNote('');
    setEditingAnnotationId(null);
    setPdfFormValues(new Map());
  }, [doc]);

  // Load the persisted annotations that belong to the current document fingerprint.
  useEffect(() => {
    setAnnotationState((previous) =>
      previous.key === docKey ? previous : { key: docKey, items: loadAnnotations(docKey) },
    );
  }, [docKey]);

  useEffect(() => {
    return () => {
      clearAnnotationHighlights();
      if (annotationStatusTimerRef.current !== null) {
        window.clearTimeout(annotationStatusTimerRef.current);
      }
      if (viewerStatusTimerRef.current !== null) {
        window.clearTimeout(viewerStatusTimerRef.current);
      }
    };
  }, []);

  // Focus the note textarea whenever a new annotation draft opens.
  useEffect(() => {
    if (draftAnchor !== null) {
      composerTextareaRef.current?.focus();
    }
  }, [draftAnchor]);

  // Quiet selection tracking for Tools / Comments actions without showing any floating popover.
  useEffect(() => {
    const update = () => {
      const stage = stageRef.current;
      const selection = window.getSelection();
      const inStage =
        stage !== null &&
        selection !== null &&
        !selection.isCollapsed &&
        selection.rangeCount > 0 &&
        stage.contains(selection.anchorNode) &&
        stage.contains(selection.focusNode);
      selectionAnchorRef.current = inStage ? captureSelectionAnchor(stage, selection) : null;
      // PDF page layouts rebuild clean prose from positioned runs (spacing, de-hyphenation).
      const smart =
        inStage && isPdf && mode !== 'reflow'
          ? extractIntelligentPdfSelection(stage, selection, doc.metadata.title ?? title)
          : null;
      const next = !inStage
        ? null
        : smart !== null
          ? computeSelectionStats(smart.cleanText)
          : computeSelectionStats(selection.toString());
      // Keep the same object while the text is unchanged so drags do not re-render needlessly.
      setSelectionStats((previous) =>
        previous !== null && next !== null && previous.text === next.text ? previous : next,
      );
      if (next === null) {
        setReactionPickerOpen(false);
      }
      setPdfSelection((previous) =>
        previous !== null && smart !== null && previous.quotedText === smart.quotedText && previous.rawLinesText === smart.rawLinesText
          ? previous
          : smart,
      );
    };
    update();
    document.addEventListener('selectionchange', update);
    return () => {
      document.removeEventListener('selectionchange', update);
    };
  }, [doc, isPdf, mode, title]);

  // Position the quiet 2-icon right-margin pill beside the active selection on desktop.
  useEffect(() => {
    if (isMobile || selectionStats === null || (flowDoc === null && !isPdf)) {
      setMarginSelectionPos(null);
      return undefined;
    }
    const workspace = workspaceRef.current;
    const stage = stageRef.current;
    if (!workspace || !stage) {
      setMarginSelectionPos(null);
      return undefined;
    }
    const reposition = () => {
      const selection = window.getSelection();
      if (
        selection === null ||
        selection.isCollapsed ||
        selection.rangeCount === 0 ||
        !stage.contains(selection.anchorNode) ||
        !stage.contains(selection.focusNode)
      ) {
        setMarginSelectionPos(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const selRect = range.getBoundingClientRect();
      const wsRect = workspace.getBoundingClientRect();
      if (selRect.height <= 0 || selRect.bottom < wsRect.top || selRect.top > wsRect.bottom) {
        setMarginSelectionPos(null);
        return;
      }
      const anchorEl =
        range.commonAncestorContainer instanceof Element
          ? range.commonAncestorContainer
          : range.commonAncestorContainer.parentElement;
      const pageEl =
        anchorEl?.closest('.odv-page, .odv-pdf-page, .odv-page-sheet') ?? stage;
      const pageRect = pageEl.getBoundingClientRect();
      const pillWidth = reactionPickerOpen ? 228 : 84;
      const pillHeight = 38;
      const left = Math.max(
        wsRect.left + 12,
        Math.min(pageRect.right + 14, wsRect.right - pillWidth - 12),
      );
      const top = Math.max(
        wsRect.top + 8,
        Math.min(selRect.top + selRect.height / 2 - pillHeight / 2, wsRect.bottom - pillHeight - 8),
      );
      setMarginSelectionPos((prev) =>
        prev !== null && Math.abs(prev.top - top) < 0.5 && Math.abs(prev.left - left) < 0.5
          ? prev
          : { top, left },
      );
    };
    reposition();
    workspace.addEventListener('scroll', reposition, { passive: true });
    window.addEventListener('resize', reposition, { passive: true });
    return () => {
      workspace.removeEventListener('scroll', reposition);
      window.removeEventListener('resize', reposition);
    };
  }, [isMobile, selectionStats, flowDoc, isPdf, reactionPickerOpen, zoom, mode, outlineOpen, commentsOpen, inspectorOpen]);

  // Position quiet right-margin note cards and reaction chips beside their highlighted passages.
  useEffect(() => {
    const visible = readerAnnotations.filter(
      (ann) => ann.note.trim() !== '' || ann.reaction !== undefined,
    );
    if (isMobile || !showAnnotations || commentsOpen || inspectorOpen || visible.length === 0) {
      setMarginItems([]);
      return undefined;
    }
    const workspace = workspaceRef.current;
    const stage = stageRef.current;
    if (!workspace || !stage) {
      setMarginItems([]);
      return undefined;
    }
    const reposition = () => {
      const wsRect = workspace.getBoundingClientRect();
      const next: (
        | { readonly kind: 'reaction'; readonly id: string; readonly reaction: string; readonly top: number; readonly left: number }
        | {
            readonly kind: 'note';
            readonly id: string;
            readonly color: AnnotationColor;
            readonly note: string;
            readonly reaction?: string;
            readonly top: number;
            readonly left: number;
          }
      )[] = [];
      let lastBottom = -Infinity;
      for (const ann of visible) {
        const range = annotationRangesRef.current.get(ann.id);
        if (range === undefined) continue;
        const rect = range.getBoundingClientRect();
        if (rect.height <= 0 || rect.bottom < wsRect.top || rect.top > wsRect.bottom) continue;
        const anchorEl =
          range.commonAncestorContainer instanceof Element
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement;
        const pageEl =
          anchorEl?.closest('.odv-page, .odv-pdf-page, .odv-page-sheet') ?? stage;
        const pageRect = pageEl.getBoundingClientRect();
        const rawLeft = pageRect.right + 16;
        const gutter = wsRect.right - rawLeft;
        const hasNote = ann.note.trim() !== '';
        if (hasNote && gutter >= 224) {
          const top = Math.max(wsRect.top + 8, Math.max(rect.top - 4, lastBottom + 8));
          if (top > wsRect.bottom - 64) continue;
          lastBottom = top + 72;
          next.push({
            kind: 'note',
            id: ann.id,
            color: ann.color,
            note: ann.note.trim(),
            ...(ann.reaction !== undefined ? { reaction: ann.reaction } : {}),
            top,
            left: rawLeft,
          });
        } else if (ann.reaction !== undefined && gutter >= 60) {
          const top = Math.max(wsRect.top + 8, Math.max(rect.top - 2, lastBottom + 8));
          if (top > wsRect.bottom - 36) continue;
          lastBottom = top + 30;
          next.push({
            kind: 'reaction',
            id: ann.id,
            reaction: ann.reaction,
            top,
            left: rawLeft,
          });
        }
      }
      setMarginItems(next);
    };
    const raf = requestAnimationFrame(reposition);
    workspace.addEventListener('scroll', reposition, { passive: true });
    window.addEventListener('resize', reposition, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      workspace.removeEventListener('scroll', reposition);
      window.removeEventListener('resize', reposition);
    };
  }, [isMobile, showAnnotations, commentsOpen, inspectorOpen, readerAnnotations, zoom, mode, outlineOpen]);

  useEffect(() => {
    return () => {
      if (selectionCopyTimerRef.current !== null) {
        window.clearTimeout(selectionCopyTimerRef.current);
      }
    };
  }, []);

  // Reading width: constrain the reflow column to ~68ch for long-form reading. Stage attributes
  // survive re-mounts, so this only needs to track the mode and the toggle.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    if ((doc.kind === 'flow' || doc.kind === 'pdf') && mode === 'reflow' && focusedWidth) {
      stage.dataset.readingWidth = 'focused';
    } else {
      delete stage.dataset.readingWidth;
    }
  }, [doc, mode, focusedWidth]);

  async function handleCopySelection(kind: SelectionCopyKind = 'copy'): Promise<void> {
    const text =
      kind === 'quote'
        ? (pdfSelection?.quotedText ?? '')
        : kind === 'lines'
          ? (pdfSelection?.rawLinesText ?? '')
          : (selectionStats?.text ?? '');
    if (text.trim() === '') {
      return;
    }
    const copied = await copyTextToClipboard(text);
    setSelectionCopyState(copied ? 'copied' : 'failed');
    if (selectionCopyTimerRef.current !== null) {
      window.clearTimeout(selectionCopyTimerRef.current);
    }
    selectionCopyTimerRef.current = window.setTimeout(() => {
      selectionCopyTimerRef.current = null;
      setSelectionCopyState('idle');
    }, SELECTION_COPY_FEEDBACK_MS);
  }

  /** Keyboard / context-menu copy on PDF pages yields reflowed, de-hyphenated prose. */
  function handleStageCopy(event: ReactClipboardEvent<HTMLElement>): void {
    const stage = stageRef.current;
    if (!isPdf || mode === 'reflow' || stage === null) {
      return;
    }
    const smart = extractIntelligentPdfSelection(stage, window.getSelection(), doc.metadata.title ?? title);
    if (smart === null || smart.cleanText.trim() === '') {
      return;
    }
    event.preventDefault();
    event.clipboardData.setData('text/plain', smart.cleanText);
  }

  /** Link annotation rect under the pointer, even though the text layer sits above the links. */
  function pdfLinkAt(clientX: number, clientY: number): HTMLAnchorElement | null {
    const hit = document
      .elementsFromPoint(clientX, clientY)
      .find((el): el is HTMLAnchorElement => el instanceof HTMLAnchorElement && el.classList.contains('odv-pdf-annot-link'));
    return hit ?? null;
  }

  function handleStageClick(event: ReactMouseEvent<HTMLElement>): void {
    handleSlideJump(event);
    const stage = stageRef.current;
    if (!isPdf || mode === 'reflow' || stage === null || !(event.target instanceof Element)) {
      return;
    }
    const selection = window.getSelection();
    if (event.detail === 3 && selection !== null) {
      expandPdfSelectionToParagraph(stage, event.target, selection);
      return;
    }
    if (event.detail === 2 && selection !== null) {
      expandPdfSelectionToWord(stage, event.target, selection);
      return;
    }
    if (event.detail !== 1 || event.button !== 0 || selection?.isCollapsed === false) {
      return;
    }
    // A real link click (links on top) is handled natively.
    if (event.target.closest('a') !== null) {
      return;
    }
    const link = pdfLinkAt(event.clientX, event.clientY);
    const href = link?.getAttribute('href') ?? '';
    if (href === '') {
      return;
    }
    const internal = /^#odv-pdf-page-(\d+)$/.exec(href);
    if (internal !== null) {
      event.preventDefault();
      scrollToPdfPage(Number(internal[1]));
    } else if (/^(https?:|mailto:)/i.test(href)) {
      event.preventDefault();
      window.open(href, '_blank', 'noopener,noreferrer');
    }
  }

  function handleStageMouseMove(event: ReactMouseEvent<HTMLElement>): void {
    const stage = stageRef.current;
    if (!isPdf || mode === 'reflow' || stage === null || event.buttons !== 0) {
      return;
    }
    const over = pdfLinkAt(event.clientX, event.clientY) !== null;
    if (over) {
      stage.dataset.pdfLinkHover = 'true';
    } else if (stage.dataset.pdfLinkHover !== undefined) {
      delete stage.dataset.pdfLinkHover;
    }
  }

  function findSelectedPdfText(): void {
    const text = pdfSelection?.cleanText.trim() ?? '';
    if (text === '') {
      return;
    }
    setFindQuery(text);
    if (isMobile) {
      setMobileFindOpen(true);
    }
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
    });
  }

  // Compute Fit-to-Width zoom whenever the workspace resizes or the document changes.
  useEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace) {
      return undefined;
    }

    const widthPt =
      doc.kind === 'presentation'
        ? doc.slideWidthPt
        : doc.kind === 'pdf'
          ? Math.max(1, ...doc.pages.map((page) => page.widthPt))
          : Math.max(
              612,
              ...doc.sections.map((section) => section.pageSetup.widthPt),
            );
    const targetWidthPx = Math.max(1, widthPt * (96 / 72));

    const updateFitZoom = () => {
      const workspaceWidth = workspace.clientWidth;
      if (workspaceWidth <= 0) {
        return;
      }
      const isMobileFit = workspaceWidth <= 768;
      const reservePx =
        doc.kind === 'presentation'
          ? isMobileFit
            ? 24
            : PRESENTATION_FIT_RESERVE_PX
          : isMobileFit
            ? MOBILE_DOCUMENT_FIT_EXTRA_PX
            : DOCUMENT_FIT_RESERVE_PX;
      const slackPx = isMobileFit && doc.kind !== 'presentation' ? MOBILE_DOCUMENT_FIT_EXTRA_PX : 0;
      const raw = Math.floor(((workspaceWidth - reservePx - slackPx) / targetWidthPx) * 100);
      // Shrink to fit narrow viewports, but default to 100% when there is room rather than upscaling.
      setFitZoom(Math.max(28, Math.min(DEFAULT_ZOOM, raw)));
    };

    updateFitZoom();
    const observer = new ResizeObserver(updateFitZoom);
    observer.observe(workspace);
    return () => {
      observer.disconnect();
    };
  }, [doc]);

  // Reader mode: auto-reclaim horizontal space by tucking the Outline rail on narrow desktop
  // windows (< 960px), and restore it automatically when widened (>= 1040px) unless manually toggled.
  useEffect(() => {
    if (isMobile || mode !== 'reflow') {
      return undefined;
    }
    const syncOutlineForWidth = () => {
      const w = window.innerWidth;
      if (w < 960) {
        setOutlineOpen((open) => {
          if (open) {
            autoCollapsedOutlineRef.current = true;
          }
          return false;
        });
      } else if (w >= 1040 && autoCollapsedOutlineRef.current) {
        autoCollapsedOutlineRef.current = false;
        setOutlineOpen(true);
      }
    };
    syncOutlineForWidth();
    window.addEventListener('resize', syncOutlineForWidth);
    return () => {
      window.removeEventListener('resize', syncOutlineForWidth);
    };
  }, [isMobile, mode]);

  // Reader mode: keep the paragraph the user is reading anchored at the top of the viewport as
  // browser resizing or sidebar toggles re-wrap lines and change total document height.
  useEffect(() => {
    if (mode !== 'reflow') {
      reflowAnchorRef.current = null;
      lastReflowWidthRef.current = 0;
      return undefined;
    }
    const workspace = workspaceRef.current;
    const stage = stageRef.current;
    if (!workspace || !stage) {
      return undefined;
    }

    const BLOCK_SELECTOR =
      '.odv-paragraph, .odv-heading, .odv-list-item, .odv-table, .odv-pdf-reflow-page p, h1, h2, h3, h4, p';

    const captureAnchor = () => {
      if (restoringReflowScrollRef.current) {
        return;
      }
      if (workspace.scrollTop < 4) {
        reflowAnchorRef.current = null;
        return;
      }
      const wsTop = workspace.getBoundingClientRect().top;
      const blocks = stage.querySelectorAll(BLOCK_SELECTOR);
      for (const el of blocks) {
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0 || rect.bottom <= wsTop + 8) {
          continue;
        }
        const progress = Math.max(0, Math.min(1, (wsTop - rect.top) / rect.height));
        reflowAnchorRef.current = { element: el, progress };
        return;
      }
    };

    lastReflowWidthRef.current = workspace.clientWidth;
    captureAnchor();

    let restoreFrame = 0;
    const onScroll = () => {
      captureAnchor();
    };
    workspace.addEventListener('scroll', onScroll, { passive: true });

    const observer = new ResizeObserver(() => {
      const nextWidth = workspace.clientWidth;
      const prevWidth = lastReflowWidthRef.current;
      if (nextWidth <= 0) {
        return;
      }
      lastReflowWidthRef.current = nextWidth;
      if (prevWidth <= 0 || Math.abs(nextWidth - prevWidth) < 2) {
        return;
      }
      const anchor = reflowAnchorRef.current;
      if (anchor === null || !anchor.element.isConnected) {
        return;
      }
      const wsTop = workspace.getBoundingClientRect().top;
      const rect = anchor.element.getBoundingClientRect();
      if (rect.height <= 0) {
        return;
      }
      const targetTop = workspace.scrollTop + (rect.top - wsTop) + anchor.progress * rect.height;
      restoringReflowScrollRef.current = true;
      workspace.scrollTop = Math.max(0, Math.round(targetTop));
      cancelAnimationFrame(restoreFrame);
      restoreFrame = requestAnimationFrame(() => {
        restoringReflowScrollRef.current = false;
      });
    });
    observer.observe(workspace);

    return () => {
      cancelAnimationFrame(restoreFrame);
      restoringReflowScrollRef.current = false;
      workspace.removeEventListener('scroll', onScroll);
      observer.disconnect();
    };
  }, [doc, mode]);

  useEffect(() => {
    void ensureMetricFontsForDocument(doc);
  }, [doc]);

  // Mount the document. Disposing on cleanup releases every blob URL the renderer created.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return undefined;
    }
    setRenderError(null);
    try {
      const handle = mountDocument(stage, doc, {
        mode,
        highContrast,
        showMarkup,
        revisionMode,
        theme: renderTheme,
      });
      stage.dataset.docLoaded = 'true';
      setOutline(doc.kind === 'pdf' ? buildPdfOutline(doc) : handle.outline);
      labelNamelessLinks(stage);
      assignAcademicAnchors(stage);
      scrollToLocationHash(stage, hashScrolledDocRef, doc);
      return () => {
        delete stage.dataset.docLoaded;
        handle.dispose();
      };
    } catch (error: unknown) {
      setOutline([]);
      setRenderError(
        error instanceof Error
          ? `This document could not be rendered: ${error.message}`
          : 'This document could not be rendered.',
      );
      return undefined;
    }
  }, [doc, mode, highContrast, renderTheme, dyslexiaMode, revisionMode, showMarkup, formResetTick]);

  // Keep PDF form edits synchronized with Viewer state and restore them across re-mounts (e.g., Reader ↔ Pages).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'pdf' || mode === 'reflow') {
      return undefined;
    }
    const existing = pdfFormValuesRef.current;
    if (existing.size > 0) {
      for (const control of stage.querySelectorAll<HTMLElement>('.odv-pdf-field-control')) {
        const key = control.dataset.fieldKey ?? control.dataset.fieldName ?? '';
        if (key === '' || !existing.has(key)) {
          continue;
        }
        const val = existing.get(key)!;
        const role = control.getAttribute('role');
        if (role === 'checkbox') {
          const checked = Boolean(val);
          control.setAttribute('aria-checked', checked ? 'true' : 'false');
          control.dataset.fieldChecked = checked ? 'true' : 'false';
          control.textContent = checked ? '✓' : '';
        } else if (role === 'radio') {
          const onValue = control.dataset.fieldOnValue ?? 'On';
          const selected = val === true || val === onValue;
          control.setAttribute('aria-checked', selected ? 'true' : 'false');
          control.dataset.fieldChecked = selected ? 'true' : 'false';
          control.textContent = selected ? '●' : '';
        } else if (control.classList.contains('odv-pdf-annot-comb')) {
          const strVal = String(val);
          const input = control.querySelector<HTMLInputElement>('.odv-pdf-comb-input');
          if (input !== null) {
            input.value = strVal;
          }
          const chars = Array.from(strVal);
          control.querySelectorAll<HTMLElement>('.odv-pdf-comb-cell').forEach((cell, idx) => {
            cell.textContent = chars[idx] ?? '';
          });
        } else if (
          control instanceof HTMLInputElement ||
          control instanceof HTMLTextAreaElement ||
          control instanceof HTMLSelectElement
        ) {
          control.value = String(val);
        }
      }
    }

    const onFormChange = (event: Event): void => {
      const detail = (
        event as CustomEvent<{
          readonly key?: string;
          readonly value?: string | boolean;
        }>
      ).detail;
      if (detail?.key === undefined || detail.key === '' || detail.value === undefined) {
        return;
      }
      setPdfFormValues((prev) => {
        const next = new Map(prev);
        next.set(detail.key!, detail.value!);
        return next;
      });
    };

    stage.addEventListener('odv-form-change', onFormChange);
    return () => {
      stage.removeEventListener('odv-form-change', onFormChange);
    };
  }, [doc, mode, highContrast, renderTheme, dyslexiaMode, formResetTick]);

  // Re-anchor reader highlights after every (re)mount: they survive Page-Sheet / Paginated / Reflow.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    if (!showAnnotations) {
      clearAnnotationHighlights();
      annotationRangesRef.current = new Map();
      return;
    }
    annotationRangesRef.current = paintAnnotationHighlights(stage, readerAnnotations);
  }, [doc, mode, revisionMode, renderTheme, dyslexiaMode, readerAnnotations, showAnnotations]);

  // Outline ScrollSpy and page telemetry for flow and PDF documents.
  useEffect(() => {
    const workspace = workspaceRef.current;
    const stage = stageRef.current;
    if (!workspace || !stage || (doc.kind !== 'flow' && doc.kind !== 'pdf')) {
      setActiveHeadingId(null);
      setPageTelemetry(null);
      return undefined;
    }

    let rafId: number | null = null;

    const computeScrollTelemetry = () => {
      rafId = null;
      setWorkspaceScrolled(workspace.scrollTop > 4);

      if (mode === 'paginated' || doc.kind === 'pdf') {
        const pages = stage.querySelectorAll<HTMLElement>(
          doc.kind === 'pdf' ? '.odv-pdf-page, .odv-page' : '.odv-page',
        );
        const total = pages.length;
        if (total > 0) {
          const midY = workspace.getBoundingClientRect().top + workspace.clientHeight * 0.35;
          let current = 1;
          for (let i = 0; i < total; i += 1) {
            const pageEl = pages[i];
            if (pageEl && pageEl.getBoundingClientRect().top <= midY) {
              current = i + 1;
            }
          }
          setPageTelemetry((prev) =>
            prev && prev.current === current && prev.total === total ? prev : { current, total },
          );
        } else {
          setPageTelemetry(null);
        }
      } else {
        setPageTelemetry((prev) => (prev === null ? prev : null));
      }

      if (outline.length === 0) {
        setActiveHeadingId(null);
        return;
      }

      const pinned = pinnedOutlineRef.current;
      if (pinned !== null) {
        if (Date.now() < pinned.until) {
          setActiveHeadingId((previous) => (previous === pinned.id ? previous : pinned.id));
          return;
        }
        pinnedOutlineRef.current = null;
      }

      const threshold = workspace.getBoundingClientRect().top + 48;
      let currentId: string | null = outline[0]?.id ?? null;
      for (const item of outline) {
        const targetPage = (item as PdfOutlineEntry).targetPage;
        const heading = stage.querySelector<HTMLElement>(
          doc.kind === 'pdf'
            ? targetPage === undefined
              ? '#odv-pdf-no-target'
              : `#${CSS.escape(pdfPageDomId(targetPage))}`
            : `#${CSS.escape(item.id)}`,
        );
        if (heading === null) {
          continue;
        }
        if (heading.getBoundingClientRect().top <= threshold) {
          currentId = item.id;
        }
      }
      setActiveHeadingId((previous) => (previous === currentId ? previous : currentId));
    };

    const scheduleUpdate = () => {
      if (rafId !== null) {
        return;
      }
      rafId = window.requestAnimationFrame(computeScrollTelemetry);
    };

    computeScrollTelemetry();
    const initialFrame = window.requestAnimationFrame(computeScrollTelemetry);
    workspace.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate);
    const resizeObserver = new ResizeObserver(scheduleUpdate);
    resizeObserver.observe(stage);

    return () => {
      window.cancelAnimationFrame(initialFrame);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      workspace.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
      resizeObserver.disconnect();
    };
  }, [doc, mode, revisionMode, outline, zoom]);

  useEffect(() => {
    const commentId = pendingCommentJumpRef.current;
    if (commentId === null || !showMarkup) {
      return;
    }
    pendingCommentJumpRef.current = null;
    const frame = window.requestAnimationFrame(() => {
      const stage = stageRef.current;
      if (!stage) {
        return;
      }
      const target =
        stage.querySelector<HTMLElement>(`#odv-comment-${CSS.escape(commentId)}`) ??
        stage.querySelector<HTMLElement>(`#odv-comment-ref-${CSS.escape(commentId)}`);
      target?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [showMarkup, doc, mode, renderTheme]);

  // Keep mobile shell state reactive across viewport resizes / orientation changes.
  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }
    const mql = window.matchMedia(MOBILE_BREAKPOINT_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      setIsMobile(event.matches);
      if (!event.matches) {
        setMobileFindOpen(false);
        setMobileMenuOpen(false);
      }
    };
    setIsMobile(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  // Auto-focus the mobile find input when the slide-in find bar opens.
  useEffect(() => {
    if (!mobileFindOpen) {
      return undefined;
    }
    const id = requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [mobileFindOpen]);

  // Focus the mobile More sheet when opened so keyboard and screen-reader users land inside it.
  useEffect(() => {
    if (!mobileMenuOpen) {
      return undefined;
    }
    const id = requestAnimationFrame(() => {
      focusFirstFocusable(mobileSheetRef.current);
    });
    return () => cancelAnimationFrame(id);
  }, [mobileMenuOpen]);

  // Display settings popover: anchored under the Display button, dismissed by outside click or Escape.
  useEffect(() => {
    if (!displayMenuOpen) {
      return undefined;
    }
    const focusId = requestAnimationFrame(() => {
      focusFirstFocusable(displayPopoverRef.current);
    });
    const place = () => {
      const button = displayMenuButtonRef.current;
      if (button === null) {
        return;
      }
      const rect = button.getBoundingClientRect();
      const maxRight = Math.max(8, window.innerWidth - 296 - 8);
      setDisplayMenuPlacement({
        top: Math.round(rect.bottom + 6),
        right: Math.min(maxRight, Math.max(8, Math.round(window.innerWidth - rect.right))),
      });
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        displayPopoverRef.current?.contains(target) ||
        displayMenuButtonRef.current?.contains(target)
      ) {
        return;
      }
      setDisplayMenuOpen(false);
    };
    place();
    window.addEventListener('resize', place);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      cancelAnimationFrame(focusId);
      window.removeEventListener('resize', place);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [displayMenuOpen]);

  // Document menu strip: outside click / resize dismiss; focus lands on the first item when opened.
  const openMenuId = openMenu?.id ?? null;
  useEffect(() => {
    if (openMenuId === null) {
      return undefined;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (menuPopoverRef.current?.contains(target)) {
        return;
      }
      for (const trigger of Object.values(menuTriggerRefs.current)) {
        if (trigger?.contains(target)) {
          return;
        }
      }
      setOpenMenu(null);
    };
    const onResize = () => setOpenMenu(null);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    const frame = requestAnimationFrame(() => {
      menuPopoverRef.current
        ?.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')
        ?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [openMenuId]);

  useEffect(() => {
    if (isMobile || headerCollapsed) {
      setOpenMenu(null);
    }
  }, [isMobile, headerCollapsed]);

  // Single-slide focus mode: show only the active slide frame. Re-applies after every re-mount.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'presentation') {
      return;
    }
    if (slideView === 'single') {
      stage.dataset.slideView = 'single';
      stage.dataset.activeSlide = String(activeSlideIndex);
    } else {
      delete stage.dataset.slideView;
      delete stage.dataset.activeSlide;
    }
    const frames = stage.querySelectorAll<HTMLElement>('.odv-slide-frame');
    frames.forEach((frame) => {
      const index = Number(
        frame.querySelector<HTMLElement>('section.odv-slide')?.dataset.slideIndex ?? '-1',
      );
      const hide =
        (slideView === 'single' && index !== activeSlideIndex) ||
        (customShowName !== null && !sequence.includes(index));
      frame.style.display = hide ? 'none' : '';
      if (hide) {
        frame.setAttribute('aria-hidden', 'true');
      } else {
        frame.removeAttribute('aria-hidden');
      }
    });
    return () => {
      delete stage.dataset.slideView;
      delete stage.dataset.activeSlide;
    };
  }, [doc, mode, renderTheme, showMarkup, slideView, activeSlideIndex, customShowName, sequence]);

  // Footnote / endnote reference links open a preview popover instead of jumping.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'flow') {
      return undefined;
    }
    const onClick = (event: globalThis.MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const link = target.closest<HTMLAnchorElement>('a[href^="#odv-fn-"], a.odv-fnref');
      if (!link || !stage.contains(link) || link.closest('li[id^="odv-fn-"]') !== null) {
        return;
      }
      const href = link.getAttribute('href') ?? '';
      const noteId = link.dataset.noteId ?? href.replace(/^#odv-fn-/, '');
      if (noteId === '') {
        return;
      }
      const content = readRenderedNote(stage, noteId);
      if (content === null) {
        return;
      }
      event.preventDefault();
      const entry = doc.footnotes[noteId];
      const kind = (entry?.kind ?? 'footnote') as NoteKind;
      const bounds = workspaceRef.current?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      popoverAnchorRef.current = link;
      setNoteCopyState('idle');
      setNotePopover({
        ...buildNotePopoverFields(stage, noteId, kind, doc.footnotes, content),
        ...placePopover(link, bounds),
      });
    };
    stage.addEventListener('click', onClick);
    return () => {
      stage.removeEventListener('click', onClick);
    };
  }, [doc]);

  const closeXrefPreview = useCallback(() => {
    if (xrefOpenTimerRef.current !== null) {
      window.clearTimeout(xrefOpenTimerRef.current);
      xrefOpenTimerRef.current = null;
    }
    xrefAnchorRef.current = null;
    setXrefPreview(null);
  }, []);

  // Internal hash links: hover/focus preview of the jump target (footnote refs keep their own popover).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'flow') {
      return undefined;
    }

    const openForLink = (link: HTMLAnchorElement) => {
      if (!isInternalXrefLink(link)) {
        return;
      }
      const hash = link.getAttribute('href')?.slice(1) ?? '';
      let hashId: string;
      try {
        hashId = decodeURIComponent(hash);
      } catch {
        hashId = hash;
      }
      const resolved = resolveXrefTarget(stage, hashId);
      if (resolved === null) {
        return;
      }
      const bounds =
        workspaceRef.current?.getBoundingClientRect() ??
        new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      xrefAnchorRef.current = link;
      setXrefPreview({
        ...resolved,
        ...placePopover(link, bounds, XREF_PREVIEW_MAX_HEIGHT_PX, XREF_PREVIEW_WIDTH_PX),
      });
    };

    const scheduleOpen = (link: HTMLAnchorElement) => {
      if (xrefOpenTimerRef.current !== null) {
        window.clearTimeout(xrefOpenTimerRef.current);
      }
      xrefOpenTimerRef.current = window.setTimeout(() => {
        xrefOpenTimerRef.current = null;
        openForLink(link);
      }, XREF_OPEN_DELAY_MS);
    };

    const onPointerOver = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const link = target.closest<HTMLAnchorElement>('a[href^="#"]');
      if (!link || !stage.contains(link) || !isInternalXrefLink(link)) {
        return;
      }
      scheduleOpen(link);
    };

    const onPointerOut = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const link = target.closest<HTMLAnchorElement>('a[href^="#"]');
      if (!link || link !== xrefAnchorRef.current) {
        return;
      }
      const related = event.relatedTarget;
      if (related instanceof Node && xrefPreviewRef.current?.contains(related)) {
        return;
      }
      closeXrefPreview();
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLAnchorElement) || !stage.contains(target)) {
        return;
      }
      if (!isInternalXrefLink(target)) {
        return;
      }
      openForLink(target);
    };

    const onFocusOut = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLAnchorElement) || target !== xrefAnchorRef.current) {
        return;
      }
      const related = event.relatedTarget;
      if (related instanceof Node && xrefPreviewRef.current?.contains(related)) {
        return;
      }
      closeXrefPreview();
    };

    const onScroll = () => {
      closeXrefPreview();
    };

    stage.addEventListener('pointerover', onPointerOver);
    stage.addEventListener('pointerout', onPointerOut);
    stage.addEventListener('focusin', onFocusIn);
    stage.addEventListener('focusout', onFocusOut);
    workspaceRef.current?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      stage.removeEventListener('pointerover', onPointerOver);
      stage.removeEventListener('pointerout', onPointerOut);
      stage.removeEventListener('focusin', onFocusIn);
      stage.removeEventListener('focusout', onFocusOut);
      workspaceRef.current?.removeEventListener('scroll', onScroll);
      closeXrefPreview();
    };
  }, [doc, closeXrefPreview]);

  const closeNotePopover = useCallback((restoreFocus: boolean) => {
    const anchor = popoverAnchorRef.current;
    popoverAnchorRef.current = null;
    setNotePopover(null);
    setNoteCopyState('idle');
    if (restoreFocus && anchor?.isConnected) {
      anchor.focus({ preventScroll: true });
    }
  }, []);

  // While the popover is open: focus it, follow its anchor on scroll/resize, dismiss on outside click.
  const popoverOpen = notePopover !== null;
  useEffect(() => {
    if (!popoverOpen) {
      return undefined;
    }
    popoverRef.current?.focus({ preventScroll: true });
    const reposition = () => {
      const anchor = popoverAnchorRef.current;
      const workspace = workspaceRef.current;
      if (!anchor?.isConnected || !workspace) {
        return;
      }
      const placed = placePopover(anchor, workspace.getBoundingClientRect());
      setNotePopover((current) => (current === null ? current : { ...current, ...placed }));
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (popoverRef.current?.contains(target) || popoverAnchorRef.current?.contains(target)) {
        return;
      }
      closeNotePopover(false);
    };
    const workspace = workspaceRef.current;
    workspace?.addEventListener('scroll', reposition, { passive: true });
    window.addEventListener('resize', reposition);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      workspace?.removeEventListener('scroll', reposition);
      window.removeEventListener('resize', reposition);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [popoverOpen, closeNotePopover]);

  function jumpToNote(noteId: string): void {
    closeNotePopover(false);
    const target = stageRef.current?.querySelector<HTMLElement>(
      `li[id="odv-fn-${CSS.escape(noteId)}"]`,
    );
    target?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
  }

  function stepNotePopover(direction: 'prev' | 'next'): void {
    if (notePopover === null || doc.kind !== 'flow') {
      return;
    }
    const targetId = direction === 'prev' ? notePopover.prevNoteId : notePopover.nextNoteId;
    if (targetId === null) {
      return;
    }
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    const content = readRenderedNote(stage, targetId);
    if (content === null) {
      return;
    }
    const kind = (doc.footnotes[targetId]?.kind ?? 'footnote') as NoteKind;
    setNoteCopyState('idle');
    setNotePopover((current) =>
      current === null
        ? current
        : {
            ...current,
            ...buildNotePopoverFields(stage, targetId, kind, doc.footnotes, content),
          },
    );
  }

  function copyNotePopoverText(): void {
    if (notePopover === null) {
      return;
    }
    void copyTextToClipboard(notePopover.text).then((copied) => {
      if (!copied) {
        return;
      }
      setNoteCopyState('copied');
      window.setTimeout(() => setNoteCopyState('idle'), NOTE_COPY_FEEDBACK_MS);
    });
  }

  const closeMathPopover = useCallback((restoreFocus: boolean) => {
    const anchor = mathAnchorRef.current;
    mathAnchorRef.current = null;
    setMathPopover(null);
    setMathCopyStatus('');
    if (restoreFocus && anchor?.isConnected) {
      anchor.focus({ preventScroll: true });
    }
  }, []);

  // Clicking (or Enter/Space on) an equation opens a compact copy / deep-link popover.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return undefined;
    }
    const open = (math: HTMLElement) => {
      if (math.id === '') {
        return;
      }
      const bounds =
        workspaceRef.current?.getBoundingClientRect() ??
        new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      mathAnchorRef.current = math;
      setMathCopyStatus('');
      setMathPopover({
        id: math.id,
        title: `Equation ${math.dataset.odvEquationIndex ?? ''}`.trim(),
        ...placePopover(math, bounds, MATH_POPOVER_HEIGHT_PX, MATH_POPOVER_WIDTH_PX),
      });
    };
    const onClick = (event: globalThis.MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const math = target.closest<HTMLElement>('.odv-math');
      if (!math || !stage.contains(math)) {
        return;
      }
      // A drag-selection that ends on an equation is text selection, not a request for actions.
      const selection = window.getSelection();
      if (selection !== null && !selection.isCollapsed && selection.toString().trim() !== '') {
        return;
      }
      // Links inside an equation (rare) keep their own behaviour.
      if (target.closest('a[href]') !== null) {
        return;
      }
      open(math);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') {
        return;
      }
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.classList.contains('odv-math')) {
        return;
      }
      event.preventDefault();
      open(target);
    };
    stage.addEventListener('click', onClick);
    stage.addEventListener('keydown', onKeyDown);
    return () => {
      stage.removeEventListener('click', onClick);
      stage.removeEventListener('keydown', onKeyDown);
    };
  }, [doc]);

  const mathPopoverOpen = mathPopover !== null;
  useEffect(() => {
    if (!mathPopoverOpen) {
      return undefined;
    }
    mathPopoverRef.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    const reposition = () => {
      const anchor = mathAnchorRef.current;
      const workspace = workspaceRef.current;
      if (!anchor?.isConnected || !workspace) {
        return;
      }
      const placed = placePopover(
        anchor,
        workspace.getBoundingClientRect(),
        MATH_POPOVER_HEIGHT_PX,
        MATH_POPOVER_WIDTH_PX,
      );
      setMathPopover((current) => (current === null ? current : { ...current, ...placed }));
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (mathPopoverRef.current?.contains(target)) {
        return;
      }
      // Clicking another equation re-opens for that one via the stage click handler.
      closeMathPopover(false);
    };
    const workspace = workspaceRef.current;
    workspace?.addEventListener('scroll', reposition, { passive: true });
    window.addEventListener('resize', reposition);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      workspace?.removeEventListener('scroll', reposition);
      window.removeEventListener('resize', reposition);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [mathPopoverOpen, closeMathPopover]);

  function copyMathAction(kind: 'mathml' | 'latex' | 'text' | 'link'): void {
    const anchor = mathAnchorRef.current;
    if (!anchor?.isConnected || mathPopover === null) {
      return;
    }
    let payload: string;
    let label: string;
    if (kind === 'mathml') {
      const mathElement = anchor.querySelector('math');
      payload = (mathElement?.outerHTML ?? anchor.innerHTML).trim();
      label = 'Copied MathML';
    } else if (kind === 'latex') {
      const mathElement = anchor.querySelector('math');
      payload = mathMlToLatex((mathElement?.outerHTML ?? anchor.innerHTML).trim());
      label = 'Copied LaTeX';
    } else if (kind === 'text') {
      payload = (anchor.getAttribute('aria-label') ?? anchor.textContent ?? '').trim();
      label = 'Copied plain text';
    } else {
      const url = new URL(window.location.href);
      url.hash = mathPopover.id;
      payload = url.toString();
      label = 'Copied link';
      replaceLocationHash(mathPopover.id);
    }
    void copyTextToClipboard(payload).then((copied) => {
      setMathCopyStatus(copied ? label : 'Copy failed');
    });
  }

  const closeAnnotationPopover = useCallback((restoreFocus: boolean, saveDraft = true) => {
    const anchor = annPopAnchorRef.current;
    if (anchor !== null && saveDraft) {
      const current = readerAnnotationsRef.current.find((item) => item.id === anchor.id);
      const draft = annPopNoteRef.current.trim();
      if (current !== undefined && draft !== current.note) {
        const now = new Date().toISOString();
        const sorted = readerAnnotationsRef.current
          .map((item) => (item.id === anchor.id ? { ...item, note: draft, updatedAt: now } : item))
          .sort((a, b) => a.startOffset - b.startOffset);
        readerAnnotationsRef.current = sorted;
        setAnnotationState({ key: docKey, items: sorted });
        saveAnnotations(docKey, sorted);
      }
    }
    annPopAnchorRef.current = null;
    setAnnPopover(null);
    setAnnPopCopyState('idle');
    const returnTo = annPopReturnFocusRef.current;
    annPopReturnFocusRef.current = null;
    if (restoreFocus && returnTo?.isConnected) {
      returnTo.focus({ preventScroll: true });
    }
  }, [docKey]);

  /** Anchor rect for the clicked line box of a highlight, so the card sits next to what was tapped. */
  const annotationAnchorRect = useCallback((): DOMRect | null => {
    const anchor = annPopAnchorRef.current;
    if (anchor === null) {
      return null;
    }
    const range = annotationRangesRef.current.get(anchor.id);
    if (range === undefined) {
      return null;
    }
    const lines = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
    const hit = annotationRectsAtPoint(range, anchor.clientX, anchor.clientY, 4)[0];
    return hit ?? lines[0] ?? range.getBoundingClientRect();
  }, []);

  // Tapping or clicking a painted highlight (no DOM element of its own) opens its card.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'flow' && doc.kind !== 'pdf') {
      return undefined;
    }
    const onClick = (event: globalThis.MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      if (
        target.closest(
          'a, button, input, textarea, select, summary, [role="button"], .odv-fnref, .odv-math, math, [data-slide-jump]',
        ) !== null
      ) {
        return;
      }
      if (window.getSelection()?.isCollapsed === false) {
        return;
      }
      const id = findAnnotationAtPoint(event.clientX, event.clientY, annotationRangesRef.current);
      if (id === null) {
        return;
      }
      const annotation = readerAnnotationsRef.current.find((item) => item.id === id);
      if (annotation === undefined) {
        return;
      }
      if (annPopAnchorRef.current?.id === id) {
        return;
      }
      if (annPopAnchorRef.current !== null) {
        closeAnnotationPopover(false);
      }
      annPopAnchorRef.current = { id, clientX: event.clientX, clientY: event.clientY };
      const active = document.activeElement;
      annPopReturnFocusRef.current =
        active instanceof HTMLElement && active !== document.body ? active : workspaceRef.current;
      const rect = annotationAnchorRect();
      const bounds =
        workspaceRef.current?.getBoundingClientRect() ??
        new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      const placed =
        rect === null
          ? { top: 80, left: 16, width: ANNOTATION_POPOVER_WIDTH_PX }
          : placePopover(
              { getBoundingClientRect: () => rect },
              bounds,
              ANNOTATION_POPOVER_MAX_HEIGHT_PX,
              ANNOTATION_POPOVER_WIDTH_PX,
            );
      setAnnPopNote(annotation.note);
      setAnnPopCopyState('idle');
      setAnnPopover({ id, ...placed });
    };
    stage.addEventListener('click', onClick);
    return () => {
      stage.removeEventListener('click', onClick);
    };
  }, [doc, closeAnnotationPopover, annotationAnchorRect]);

  const annPopoverOpen = annPopover !== null;
  useEffect(() => {
    if (!annPopoverOpen) {
      return undefined;
    }
    annPopoverRef.current?.focus({ preventScroll: true });
    const reposition = () => {
      const rect = annotationAnchorRect();
      const workspace = workspaceRef.current;
      if (rect === null || !workspace) {
        return;
      }
      const placed = placePopover(
        { getBoundingClientRect: () => rect },
        workspace.getBoundingClientRect(),
        ANNOTATION_POPOVER_MAX_HEIGHT_PX,
        ANNOTATION_POPOVER_WIDTH_PX,
      );
      setAnnPopover((current) => (current === null ? current : { ...current, ...placed }));
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (annPopoverRef.current?.contains(target)) {
        return;
      }
      // Tapping another highlight swaps cards through the stage click handler.
      closeAnnotationPopover(false);
    };
    const workspace = workspaceRef.current;
    workspace?.addEventListener('scroll', reposition, { passive: true });
    window.addEventListener('resize', reposition);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      workspace?.removeEventListener('scroll', reposition);
      window.removeEventListener('resize', reposition);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [annPopoverOpen, closeAnnotationPopover, annotationAnchorRect]);

  // The card disappears if its highlight is deleted elsewhere (sidebar, import, other tab).
  useEffect(() => {
    if (annPopover !== null && !readerAnnotations.some((item) => item.id === annPopover.id)) {
      annPopAnchorRef.current = null;
      setAnnPopover(null);
    }
  }, [annPopover, readerAnnotations]);

  const activeAnnotation =
    annPopover === null ? null : (readerAnnotations.find((item) => item.id === annPopover.id) ?? null);

  function recolorActiveAnnotation(color: AnnotationColor): void {
    if (activeAnnotation === null || activeAnnotation.color === color) {
      return;
    }
    const now = new Date().toISOString();
    commitAnnotations(
      readerAnnotationsRef.current.map((item) =>
        item.id === activeAnnotation.id ? { ...item, color, updatedAt: now } : item,
      ),
    );
    announceAnnotation(`Highlight color changed to ${color}`);
  }

  function saveActiveAnnotationNote(): void {
    if (activeAnnotation === null) {
      return;
    }
    const draft = annPopNote.trim();
    if (draft === activeAnnotation.note) {
      return;
    }
    const now = new Date().toISOString();
    commitAnnotations(
      readerAnnotationsRef.current.map((item) =>
        item.id === activeAnnotation.id ? { ...item, note: draft, updatedAt: now } : item,
      ),
    );
    announceAnnotation('Saved note');
  }

  function deleteActiveAnnotation(): void {
    if (activeAnnotation === null) {
      return;
    }
    const id = activeAnnotation.id;
    closeAnnotationPopover(true, false);
    deleteAnnotation(id);
  }

  function copyActiveAnnotationQuote(): void {
    if (activeAnnotation === null) {
      return;
    }
    void copyTextToClipboard(activeAnnotation.quote).then((copied) => {
      if (!copied) {
        return;
      }
      setAnnPopCopyState('copied');
      window.setTimeout(() => setAnnPopCopyState('idle'), NOTE_COPY_FEEDBACK_MS);
    });
  }

  // Recompute matches whenever the query, find options, or rendered layout changes.
  useEffect(() => {
    const stage = stageRef.current;
    const matches =
      stage && findQuery.trim() !== ''
        ? findMatches(stage, findQuery, {
            matchCase: findMatchCase,
            wholeWord: findWholeWord,
          })
        : [];
    matchesRef.current = matches;
    setMatchCount(matches.length);
    setMatchIndex(-1);
    paintHighlights(matches, -1);
    return () => {
      clearHighlights();
    };
  }, [doc, mode, renderTheme, revisionMode, findQuery, findMatchCase, findWholeWord]);

  function jumpToMatch(direction: 1 | -1): void {
    const matches = matchesRef.current;
    const total = matches.length;
    if (total === 0) {
      return;
    }
    const next =
      matchIndex < 0
        ? direction === 1
          ? 0
          : total - 1
        : (matchIndex + direction + total) % total;
    setMatchIndex(next);
    paintHighlights(matches, next);
    matches[next]?.startContainer.parentElement?.scrollIntoView({
      block: 'center',
      behavior: preferredScrollBehavior(),
    });
  }

  function announceAnnotation(message: string): void {
    setAnnotationStatus(message);
    if (annotationStatusTimerRef.current !== null) {
      window.clearTimeout(annotationStatusTimerRef.current);
    }
    annotationStatusTimerRef.current = window.setTimeout(() => {
      annotationStatusTimerRef.current = null;
      setAnnotationStatus('');
    }, ANNOTATION_STATUS_MS);
  }

  function commitAnnotations(next: readonly ReaderAnnotation[]): void {
    const sorted = [...next].sort((a, b) => a.startOffset - b.startOffset);
    readerAnnotationsRef.current = sorted;
    setAnnotationState({ key: docKey, items: sorted });
    saveAnnotations(docKey, sorted);
  }

  function buildAnnotation(
    anchor: SelectionAnchor,
    color: AnnotationColor,
    note: string,
    reaction?: string,
  ): ReaderAnnotation {
    const now = new Date().toISOString();
    return {
      id: createAnnotationId(),
      color,
      ...anchor,
      note,
      ...(reaction !== undefined ? { reaction } : {}),
      createdAt: now,
      updatedAt: now,
    };
  }

  function highlightSelection(color: AnnotationColor): void {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    const anchor = captureSelectionAnchor(stage, window.getSelection()) ?? selectionAnchorRef.current;
    if (anchor === null) {
      announceAnnotation('Could not highlight that selection');
      return;
    }
    setShowAnnotations(true);
    commitAnnotations([...readerAnnotationsRef.current, buildAnnotation(anchor, color, '')]);
    selectionAnchorRef.current = null;
    setReactionPickerOpen(false);
    window.getSelection()?.removeAllRanges();
    announceAnnotation('Highlighted selection');
  }

  function reactToSelection(emoji: string): void {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    const anchor = captureSelectionAnchor(stage, window.getSelection()) ?? selectionAnchorRef.current;
    if (anchor === null) {
      announceAnnotation('Could not react to that selection');
      return;
    }
    setShowAnnotations(true);
    commitAnnotations([...readerAnnotationsRef.current, buildAnnotation(anchor, 'amber', '', emoji)]);
    selectionAnchorRef.current = null;
    setReactionPickerOpen(false);
    window.getSelection()?.removeAllRanges();
    announceAnnotation(`Added ${emoji} reaction`);
  }

  function openMarginAnnotationCard(id: string, trigger: HTMLElement): void {
    const annotation = readerAnnotationsRef.current.find((item) => item.id === id);
    if (annotation === undefined) {
      return;
    }
    if (annPopAnchorRef.current !== null) {
      closeAnnotationPopover(false);
    }
    const triggerRect = trigger.getBoundingClientRect();
    annPopAnchorRef.current = {
      id,
      clientX: triggerRect.left,
      clientY: triggerRect.top + triggerRect.height / 2,
    };
    annPopReturnFocusRef.current = trigger;
    const bounds =
      workspaceRef.current?.getBoundingClientRect() ??
      new DOMRect(0, 0, window.innerWidth, window.innerHeight);
    const placed = placePopover(
      { getBoundingClientRect: () => triggerRect },
      bounds,
      ANNOTATION_POPOVER_MAX_HEIGHT_PX,
      ANNOTATION_POPOVER_WIDTH_PX,
    );
    setAnnPopNote(annotation.note);
    setAnnPopCopyState('idle');
    setAnnPopover({ id, ...placed });
  }

  function openAnnotationComposer(): void {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    const anchor = captureSelectionAnchor(stage, window.getSelection()) ?? selectionAnchorRef.current;
    if (anchor === null) {
      announceAnnotation('Could not annotate that selection');
      return;
    }
    setShowAnnotations(true);
    setDraftAnchor(anchor);
    setDraftColor('amber');
    setDraftNote('');
    setEditingAnnotationId(null);
    openNotesPanel();
    selectionAnchorRef.current = null;
    setReactionPickerOpen(false);
    window.getSelection()?.removeAllRanges();
  }

  function closeComposer(): void {
    setDraftAnchor(null);
    setDraftNote('');
    requestAnimationFrame(() => {
      notesTriggerRef.current?.focus();
    });
  }

  function saveDraftAnnotation(): void {
    if (draftAnchor === null) {
      return;
    }
    commitAnnotations([
      ...readerAnnotationsRef.current,
      buildAnnotation(draftAnchor, draftColor, draftNote.trim()),
    ]);
    announceAnnotation('Saved annotation');
    closeComposer();
  }

  function startEditingAnnotation(annotation: ReaderAnnotation): void {
    setDraftAnchor(null);
    setEditingAnnotationId(annotation.id);
    setEditColor(annotation.color);
    setEditNote(annotation.note);
  }

  function saveEditedAnnotation(): void {
    const id = editingAnnotationId;
    if (id === null) {
      return;
    }
    const now = new Date().toISOString();
    commitAnnotations(
      readerAnnotationsRef.current.map((item) =>
        item.id === id ? { ...item, color: editColor, note: editNote.trim(), updatedAt: now } : item,
      ),
    );
    setEditingAnnotationId(null);
    announceAnnotation('Updated annotation');
  }

  function deleteAnnotation(id: string): void {
    commitAnnotations(readerAnnotationsRef.current.filter((item) => item.id !== id));
    if (editingAnnotationId === id) {
      setEditingAnnotationId(null);
    }
    announceAnnotation('Deleted annotation');
  }

  function jumpToAnnotation(annotation: ReaderAnnotation): void {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    const range =
      annotationRangesRef.current.get(annotation.id) ?? resolveAnnotationRange(stage, annotation);
    const target = range?.startContainer.parentElement ?? null;
    if (target === null) {
      announceAnnotation('Could not find this passage in the document');
      return;
    }
    if (isMobileViewport()) {
      setOutlineOpen(false);
    }
    target.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
    flashJumpTarget(target);
  }

  function exportAnnotations(): void {
    if (readerAnnotations.length === 0) {
      return;
    }
    downloadTextFile(
      `${annotationFileBase(title)}-annotations.json`,
      serializeAnnotationsJson(title, docKey, readerAnnotations),
      'application/json',
    );
    announceAnnotation('Exported annotations');
  }

  async function importAnnotations(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (file === undefined) {
      return;
    }
    try {
      const parsed = parseAnnotationsJson(await file.text());
      if (!parsed.ok) {
        announceAnnotation(parsed.error);
      } else {
        commitAnnotations(mergeAnnotations(readerAnnotationsRef.current, parsed.annotations));
        const count = parsed.annotations.length;
        announceAnnotation(`Imported ${count} ${count === 1 ? 'annotation' : 'annotations'}`);
      }
    } catch {
      announceAnnotation('Could not read that file');
    } finally {
      input.value = '';
    }
  }

  async function copyAnnotationsMarkdown(): Promise<void> {
    if (readerAnnotations.length === 0) {
      return;
    }
    const copied = await copyTextToClipboard(formatAnnotationsMarkdown(title, readerAnnotations));
    announceAnnotation(copied ? 'Copied notes' : 'Copy failed');
  }

  function renderColorChoice(
    groupName: string,
    value: AnnotationColor,
    onChange: (color: AnnotationColor) => void,
  ) {
    return (
      <div className={styles.annColorChoice} role="radiogroup" aria-label="Highlight color">
        {ANNOTATION_COLORS.map((c) => (
          <label key={c.id} className={styles.annColorOption}>
            <input
              type="radio"
              name={groupName}
              value={c.id}
              checked={value === c.id}
              onChange={() => onChange(c.id)}
              className={styles.annColorInput}
            />
            <span className={styles.annColorDot} data-annotation-color={c.id} aria-hidden="true" />
            <span className={styles.annColorLabel}>{c.label}</span>
          </label>
        ))}
      </div>
    );
  }

  function handleNoteKeyDown(
    event: KeyboardEvent<HTMLTextAreaElement>,
    onSubmit: () => void,
    onCancel: () => void,
  ): void {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      onSubmit();
    } else if (event.key === 'Escape') {
      // Cancel the draft only; the window-level Escape handler must not also close the Inspector.
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  }

  function renderCommentThread(entry: CommentEntry, depth: number, seen: Set<string>) {
    seen.add(entry.id);
    const author = entry.author?.trim() || 'Unknown author';
    const excerpt = truncateNoteLabel(entry.text.trim() || '(empty comment)');
    const dateLabel = formatCommentDate(entry.date);
    const children = (commentThreads.replies.get(entry.id) ?? []).filter((c) => !seen.has(c.id));
    return (
      <li key={entry.id} className={depth > 0 ? styles.commentReply : undefined}>
        <button
          type="button"
          className={`${styles.notesItemButton} ${styles.commentCard}`}
          onClick={() => jumpToComment(entry.id)}
        >
          <span className={styles.commentHead}>
            <span
              className={styles.commentAvatar}
              data-tone={commentAvatarTone(author)}
              aria-hidden="true"
            >
              {commentAvatarInitial(author, entry.initials)}
            </span>
            <span className={styles.commentWho}>
              <span className={styles.notesItemMeta}>
                {depth > 0 ? 'Reply' : 'Comment'} · {author}
                {entry.resolved === true && <span className={styles.resolvedPill}>Resolved</span>}
              </span>
              {dateLabel !== null && <span className={styles.commentDate}>{dateLabel}</span>}
            </span>
          </span>
          <span className={styles.commentBody}>{excerpt}</span>
        </button>
        {children.length > 0 && (
          <ul className={`${styles.commentReplies} ${styles.commentList}`}>
            {children.map((child) => renderCommentThread(child, depth + 1, seen))}
          </ul>
        )}
      </li>
    );
  }

  function jumpToOutline(id: string): void {
    pinnedOutlineRef.current = { id, until: Date.now() + 150 };
    setActiveHeadingId(id);
    if (isMobileViewport()) {
      setOutlineOpen(false);
    }
    if (doc.kind === 'pdf') {
      const entry = pdfOutline.find((candidate) => candidate.id === id);
      if (entry?.targetPage !== undefined) {
        scrollToPdfPage(entry.targetPage);
      } else if (entry?.href !== undefined && /^https?:\/\//i.test(entry.href)) {
        window.open(entry.href, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    const target = stageRef.current?.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    target?.scrollIntoView({ block: 'start', behavior: 'auto' });
  }

  function scrollToPdfPage(pageNumber: number): void {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    const target =
      stage.querySelector<HTMLElement>(`#${CSS.escape(pdfPageDomId(pageNumber))}`) ??
      stage.querySelector<HTMLElement>(`.odv-pdf-page[data-page-number="${pageNumber}"]`) ??
      stage.querySelectorAll<HTMLElement>('.odv-pdf-page, .odv-page')[pageNumber - 1];
    target?.scrollIntoView({ block: 'start', behavior: 'auto' });
  }

  function scrollToCommentTarget(commentId: string): void {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    const target =
      stage.querySelector<HTMLElement>(`#odv-comment-${CSS.escape(commentId)}`) ??
      stage.querySelector<HTMLElement>(`#odv-comment-ref-${CSS.escape(commentId)}`);
    target?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
  }

  function jumpToComment(commentId: string): void {
    closeNotePopover(false);
    if (isMobileViewport()) {
      setOutlineOpen(false);
    }
    if (revisionMode !== 'all-markup') {
      pendingCommentJumpRef.current = commentId;
      setRevisionMode('all-markup');
      return;
    }
    scrollToCommentTarget(commentId);
  }

  function jumpToFootnoteRef(noteId: string): void {
    closeNotePopover(false);
    if (isMobileViewport()) {
      setOutlineOpen(false);
    }
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    const target =
      stage.querySelector<HTMLElement>(`#odv-fnref-${CSS.escape(noteId)}`) ??
      stage.querySelector<HTMLElement>(`#odv-fn-${CSS.escape(noteId)}`) ??
      stage.querySelector<HTMLElement>(`a[href="#odv-fn-${CSS.escape(noteId)}"]`);
    target?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
  }

  const jumpToSlide = useCallback(
    (index: number) => {
      if (doc.kind !== 'presentation' || doc.slides.length === 0) {
        return;
      }
      const clamped = Math.max(0, Math.min(doc.slides.length - 1, index));
      activeSlideRef.current = clamped;
      setActiveSlideIndex(clamped);
      setBuildStep(0);
      if (slideViewRef.current === 'single') {
        workspaceRef.current?.scrollTo({ top: 0, behavior: 'auto' });
        return;
      }
      const target = stageRef.current?.querySelector<HTMLElement>(
        `section.odv-slide[data-slide-index="${clamped}"]`,
      );
      target?.scrollIntoView({ block: 'start', behavior: 'auto' });
    },
    [doc],
  );

  const jumpToDocumentPage = useCallback(
    (pageNumber: number) => {
      const total = pageTelemetry?.total ?? 0;
      if (total <= 0) {
        return;
      }
      const target = Math.max(1, Math.min(total, Math.round(pageNumber)));
      const stage = stageRef.current;
      if (!stage) {
        return;
      }
      const pageEl =
        stage.querySelector<HTMLElement>(`#${CSS.escape(pdfPageDomId(target))}`) ??
        stage.querySelector<HTMLElement>(
          `.odv-pdf-page[data-page-number="${target}"], .odv-page[data-page-number="${target}"]`,
        ) ??
        stage.querySelectorAll<HTMLElement>('.odv-pdf-page, .odv-page')[target - 1];
      pageEl?.scrollIntoView({ block: 'start', behavior: preferredScrollBehavior() });
      setPageTelemetry((prev) =>
        prev && prev.total === total ? { current: target, total } : { current: target, total },
      );
    },
    [pageTelemetry?.total],
  );

  const closeMobilePageJump = useCallback(() => {
    setMobilePageJumpOpen(false);
  }, []);

  const openMobilePageJump = useCallback(() => {
    const current = isPresentation
      ? activeSlideIndex + 1
      : pageTelemetry?.current ?? 1;
    setMobilePageJumpDraft(String(current));
    setMobilePageJumpOpen(true);
  }, [activeSlideIndex, isPresentation, pageTelemetry?.current]);

  const submitMobilePageJump = useCallback(
    (event?: FormEvent<HTMLFormElement>) => {
      event?.preventDefault();
      const parsed = Number(mobilePageJumpDraft);
      if (!Number.isFinite(parsed)) {
        return;
      }
      const maxTotal = isPresentation ? doc.slides.length : (pageTelemetry?.total ?? 0);
      if (maxTotal <= 0) {
        return;
      }
      const clamped = Math.max(1, Math.min(maxTotal, Math.round(parsed)));
      if (isPresentation) {
        jumpToSlide(clamped - 1);
      } else {
        jumpToDocumentPage(clamped);
      }
      setMobilePageJumpOpen(false);
    },
    [
      doc,
      isPresentation,
      jumpToDocumentPage,
      jumpToSlide,
      mobilePageJumpDraft,
      pageTelemetry?.total,
    ],
  );

  useEffect(() => {
    if (!mobilePageJumpOpen) {
      return undefined;
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMobilePageJump();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeMobilePageJump, mobilePageJumpOpen]);

  useEffect(() => {
    if (!mobilePageJumpOpen) {
      return;
    }
    requestAnimationFrame(() => {
      const input = mobilePageJumpInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    });
  }, [mobilePageJumpOpen]);

  // Snapshot the live visual state for the URL sync. Written during render (like buildStepRef) so the
  // debounced timers always read the latest committed values.
  viewSnapshotRef.current = {
    isPresentation,
    mode,
    fitToWidth,
    manualZoom,
    activeSlideIndex,
    pageCurrent: pageTelemetry?.current ?? null,
  };

  // Restore scroll position / page / slide from the URL exactly once, after the document has mounted into the stage.
  useEffect(() => {
    if (mountedDocRef.current !== doc || viewRestoredRef.current) {
      return undefined;
    }
    const frame = window.requestAnimationFrame(() => {
      if (viewRestoredRef.current) {
        return;
      }
      const workspace = workspaceRef.current;
      const stage = stageRef.current;
      if (workspace !== null && stage !== null && initialViewState !== undefined) {
        if (doc.kind === 'presentation') {
          if (initialViewState.slide !== undefined) {
            stage
              .querySelector<HTMLElement>(
                `section.odv-slide[data-slide-index="${activeSlideRef.current}"]`,
              )
              ?.scrollIntoView({ block: 'start', behavior: 'auto' });
          }
        } else if (initialViewState.pos !== undefined && initialViewState.pos > 0) {
          const range = Math.max(0, workspace.scrollHeight - workspace.clientHeight);
          workspace.scrollTop = Math.round(initialViewState.pos * range);
        } else if (
          initialViewState.page !== undefined &&
          initialViewState.page > 1 &&
          initialViewState.mode !== 'reflow'
        ) {
          const target = initialViewState.page;
          const pageEl =
            stage.querySelector<HTMLElement>(`#${CSS.escape(pdfPageDomId(target))}`) ??
            stage.querySelector<HTMLElement>(
              `.odv-pdf-page[data-page-number="${target}"], .odv-page[data-page-number="${target}"]`,
            ) ??
            stage.querySelectorAll<HTMLElement>('.odv-pdf-page, .odv-page')[target - 1];
          pageEl?.scrollIntoView({ block: 'start', behavior: 'auto' });
        }
      }
      viewRestoredRef.current = true;
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [doc, initialViewState]);

  const scheduleViewSync = useCallback((delayMs: number) => {
    if (viewSyncTimerRef.current !== null) {
      window.clearTimeout(viewSyncTimerRef.current);
    }
    viewSyncTimerRef.current = window.setTimeout(() => {
      viewSyncTimerRef.current = null;
      const onChange = onViewStateChangeRef.current;
      const snapshot = viewSnapshotRef.current;
      if (!viewRestoredRef.current || onChange === undefined || snapshot === null) {
        return;
      }
      onChange(viewUrlStateFor(snapshot, workspaceRef.current));
    }, delayMs);
  }, []);

  // Discrete changes (mode, zoom, slide, page) sync after a short debounce so rapid stepping stays quiet.
  useEffect(() => {
    if (viewRestoredRef.current) {
      scheduleViewSync(VIEW_SYNC_CHANGE_DEBOUNCE_MS);
    }
  }, [mode, fitToWidth, manualZoom, activeSlideIndex, pageTelemetry?.current, scheduleViewSync]);

  // Scrolling syncs the position after a longer debounce, so the URL is written once the reader settles.
  useEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace) {
      return undefined;
    }
    const onScroll = () => {
      if (viewRestoredRef.current) {
        scheduleViewSync(VIEW_SYNC_SCROLL_DEBOUNCE_MS);
      }
    };
    workspace.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      workspace.removeEventListener('scroll', onScroll);
    };
  }, [doc, scheduleViewSync]);

  useEffect(() => {
    return () => {
      if (viewSyncTimerRef.current !== null) {
        window.clearTimeout(viewSyncTimerRef.current);
        viewSyncTimerRef.current = null;
      }
    };
  }, []);

  /** Delegated handler for `[data-slide-jump]` targets inside rendered slides (click, Enter, Space). */
  const handleSlideJump = useCallback(
    (event: ReactMouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => {
      if (doc.kind !== 'presentation' || !(event.target instanceof Element)) {
        return;
      }
      if ('key' in event && event.key !== 'Enter' && event.key !== ' ') {
        return;
      }
      const el = event.target.closest<HTMLElement>('[data-slide-jump]');
      if (el === null || !event.currentTarget.contains(el)) {
        return;
      }
      const index = Number(el.dataset.slideJump);
      if (!Number.isInteger(index) || index < 0 || index >= doc.slides.length) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      jumpToSlide(index);
    },
    [doc, jumpToSlide],
  );

  /** Moves one click forward/back: a build step first (when presenting), otherwise a slide in the active show. */
  const stepPlayback = useCallback(
    (direction: 1 | -1, stepsEnabled: boolean) => {
      if (doc.kind !== 'presentation' || doc.slides.length === 0) {
        return;
      }
      const ctx: PlaybackContext = {
        sequence,
        slides: doc.slides,
        loop: doc.showSettings?.loop === true,
        stepsEnabled,
      };
      const current = { slideIndex: activeSlideRef.current, step: stepsEnabled ? buildStepRef.current : 0 };
      const next = direction === 1 ? advancePlayback(ctx, current) : retreatPlayback(ctx, current);
      if (next.slideIndex !== current.slideIndex) {
        jumpToSlide(next.slideIndex);
      }
      setBuildStep(next.step);
    },
    [doc, sequence, jumpToSlide],
  );

  const handlePresentationTouchStart = useCallback((event: ReactTouchEvent<HTMLElement>) => {
    if (event.touches.length !== 1) {
      presentationTouchStartRef.current = null;
      return;
    }
    const touch = event.touches[0];
    if (!touch) {
      return;
    }
    presentationTouchStartRef.current = { x: touch.clientX, y: touch.clientY };
  }, []);

  const handlePresentationTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLElement>, stepsEnabled: boolean) => {
      const start = presentationTouchStartRef.current;
      presentationTouchStartRef.current = null;
      if (start === null || event.changedTouches.length !== 1) {
        return;
      }
      const touch = event.changedTouches[0];
      if (!touch) {
        return;
      }
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (
        Math.abs(dx) < PRESENTATION_SWIPE_MIN_PX ||
        Math.abs(dx) <= Math.abs(dy) * PRESENTATION_SWIPE_HORIZONTAL_RATIO
      ) {
        return;
      }
      stepPlayback(dx < 0 ? 1 : -1, stepsEnabled);
    },
    [stepPlayback],
  );

  const mobilePageJumpMax = isPresentation ? doc.slides.length : (pageTelemetry?.total ?? 0);
  const mobilePageJumpEnabled =
    mobilePageJumpMax > 0 && (isPresentation || pageTelemetry !== null);
  const mobilePageReadout = isPresentation
    ? `${activeSlideIndex + 1} / ${doc.slides.length}`
    : pageTelemetry !== null
      ? `${pageTelemetry.current} / ${pageTelemetry.total}`
      : '';
  const singleSlideSwipeActive =
    isPresentation && slideView === 'single' && !presentationOpen && doc.slides.length > 0;

  const restorePresentButtonFocus = useCallback(() => {
    requestAnimationFrame(() => {
      presentButtonRef.current?.focus();
    });
  }, []);

  const exitPresentation = useCallback(() => {
    if (presentationFullscreenRef.current && document.fullscreenElement !== null) {
      void document.exitFullscreen().catch(() => undefined);
    }
    presentationFullscreenRef.current = false;
    setPresentationOpen(false);
    setPresentationNotesOpen(false);
    restorePresentButtonFocus();
  }, [restorePresentButtonFocus]);

  const enterPresentation = useCallback(() => {
    if (doc.kind !== 'presentation' || doc.slides.length === 0) {
      return;
    }
    setSlideView('single');
    setPresentationOpen(true);
    setPresentationNotesOpen(false);
    window.requestAnimationFrame(() => {
      const overlay = presentationOverlayRef.current;
      focusFirstFocusable(overlay);
      if (overlay?.requestFullscreen) {
        void overlay.requestFullscreen().then(
          () => {
            presentationFullscreenRef.current = true;
          },
          () => {
            presentationFullscreenRef.current = false;
          },
        );
      }
    });
  }, [doc]);

  // Mirror the active slide into the presentation overlay host.
  useEffect(() => {
    if (!presentationOpen) {
      return;
    }
    const stage = stageRef.current;
    const host = presentationHostRef.current;
    if (!stage || !host || doc.kind !== 'presentation') {
      return;
    }
    if (doc.kind !== 'presentation') {
      return;
    }
    const presentationDoc = doc;
    const slide = stage.querySelector<HTMLElement>(
      `section.odv-slide[data-slide-index="${activeSlideIndex}"]`,
    );
    const frame = slide?.closest<HTMLElement>('.odv-slide-frame');
    host.replaceChildren();
    if (!frame) {
      return;
    }
    const clone = frame.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.odv-slide-speaker-notes, .odv-slide-comments').forEach((node) => node.remove());
    clone.style.display = '';
    clone.removeAttribute('aria-hidden');
    const hiddenIds = hiddenBuildElementIds(
      buildStepGroups(presentationDoc.slides[activeSlideIndex]),
      buildStep,
    );
    if (hiddenIds.size > 0) {
      clone.querySelectorAll<HTMLElement>('[data-element-id]').forEach((el) => {
        if (hiddenIds.has(el.dataset.elementId ?? '')) {
          el.setAttribute('data-odv-build-hidden', 'true');
        }
      });
    }
    host.appendChild(clone);

    const slideSection = clone.querySelector<HTMLElement>('section.odv-slide');
    const widthPt = presentationDoc.slideWidthPt;
    const heightPt = presentationDoc.slideHeightPt;
    if (!slideSection || widthPt <= 0 || heightPt <= 0) {
      return;
    }
    const fit = () => {
      const region = host.parentElement;
      if (!region) {
        return;
      }
      const maxW = region.clientWidth;
      const maxH = region.clientHeight;
      if (maxW <= 0 || maxH <= 0) {
        return;
      }
      const slideW = (widthPt * 96) / 72;
      const slideH = (heightPt * 96) / 72;
      const scale = Math.min(maxW / slideW, maxH / slideH, 1);
      host.style.width = `${slideW}px`;
      host.style.height = `${slideH}px`;
      host.style.transform = `scale(${scale})`;
      host.style.transformOrigin = 'center center';
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(host.parentElement ?? host);
    return () => {
      observer.disconnect();
      host.style.width = '';
      host.style.height = '';
      host.style.transform = '';
    };
  }, [presentationOpen, activeSlideIndex, buildStep, doc, mode, renderTheme, showMarkup]);

  useEffect(() => {
    if (!presentationOpen) {
      return undefined;
    }
    const onFullscreenChange = () => {
      if (presentationFullscreenRef.current && document.fullscreenElement === null) {
        setPresentationOpen(false);
        setPresentationNotesOpen(false);
        presentationFullscreenRef.current = false;
        restorePresentButtonFocus();
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
    };
  }, [presentationOpen, restorePresentButtonFocus]);

  useEffect(() => {
    if (!shortcutsOpen) {
      return undefined;
    }
    const dialog = shortcutsDialogRef.current;
    if (!dialog) {
      return undefined;
    }

    shortcutsPreviouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    }

    return () => {
      if (dialog.open) {
        dialog.close();
      }
      const previouslyFocused = shortcutsPreviouslyFocusedRef.current;
      requestAnimationFrame(() => {
        if (previouslyFocused?.isConnected) {
          previouslyFocused.focus();
        }
      });
    };
  }, [shortcutsOpen]);

  const handleShortcutsDialogClick = useCallback((event: ReactMouseEvent<HTMLDialogElement>) => {
    const dialog = shortcutsDialogRef.current;
    if (!dialog) {
      return;
    }
    if (event.target === dialog) {
      setShortcutsOpen(false);
      return;
    }
    const rect = dialog.getBoundingClientRect();
    const { clientX, clientY } = event;
    if (
      clientX < rect.left ||
      clientX > rect.right ||
      clientY < rect.top ||
      clientY > rect.bottom
    ) {
      setShortcutsOpen(false);
    }
  }, []);

  const handleShortcutsDialogCancel = useCallback((event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    setShortcutsOpen(false);
  }, []);

  // Global keyboard shortcuts: Cmd/Ctrl+F, Escape for Inspector, and presentation slide navigation.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      const isEditable =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable === true;
      const modifierActive = event.ctrlKey || event.metaKey || event.altKey;

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === 'f'
      ) {
        // Inside an open dialog, leave Ctrl/Cmd+F to the browser rather than the document find.
        const dialogTarget = event.target instanceof Element ? event.target : null;
        const inDialog =
          compareOpen ||
          presentationOpen ||
          shortcutsOpen ||
          dialogTarget?.closest('dialog') != null ||
          dialogTarget?.closest('[role="dialog"]') != null;
        if (!inDialog) {
          event.preventDefault();
          if (isMobile) {
            setMobileFindOpen(true);
            requestAnimationFrame(() => {
              findInputRef.current?.focus();
              findInputRef.current?.select();
            });
          } else {
            findInputRef.current?.focus();
            findInputRef.current?.select();
          }
        }
        return;
      }

      if (event.key === '?') {
        if (compareOpen || presentationOpen || modifierActive || isEditable) {
          return;
        }
        event.preventDefault();
        setShortcutsOpen((open) => !open);
        return;
      }

      if (
        !modifierActive &&
        !isEditable &&
        !compareOpen &&
        !presentationOpen &&
        !shortcutsOpen &&
        openMenu === null
      ) {
        if (event.key === '/') {
          event.preventDefault();
          if (isMobile) {
            setMobileFindOpen(true);
            requestAnimationFrame(() => {
              findInputRef.current?.focus();
              findInputRef.current?.select();
            });
          } else {
            findInputRef.current?.focus();
            findInputRef.current?.select();
          }
          return;
        }

        if (event.key === 'i' || event.key === 'I') {
          event.preventDefault();
          toggleInspectorPanel();
          return;
        }

        if (doc.kind === 'flow' || doc.kind === 'pdf') {
          if ((event.key === 'm' || event.key === 'M') && docHasMarkup) {
            event.preventDefault();
            setRevisionMode((current) => (current === 'all-markup' ? 'final' : 'all-markup'));
            return;
          }
          if (event.key === '1') {
            event.preventDefault();
            setMode(doc.kind === 'pdf' ? 'page-sheet' : 'paginated');
            return;
          }
          if (event.key === '2' || event.key === '3') {
            event.preventDefault();
            setMode('reflow');
            return;
          }
        }

        if (event.key === '-' || event.key === '+') {
          event.preventDefault();
          if (event.key === '-') {
            const next =
              [...ZOOM_STEPS].reverse().find((step) => step < zoom) ?? MIN_ZOOM;
            setFitToWidth(false);
            setManualZoom(next);
          } else {
            const next = ZOOM_STEPS.find((step) => step > zoom) ?? MAX_ZOOM;
            setFitToWidth(false);
            setManualZoom(next);
          }
          return;
        }
        if (event.key === '=') {
          event.preventDefault();
          const next = ZOOM_STEPS.find((step) => step > zoom) ?? MAX_ZOOM;
          setFitToWidth(false);
          setManualZoom(next);
          return;
        }
        if (event.key === '0') {
          event.preventDefault();
          setFitToWidth(false);
          setManualZoom(DEFAULT_ZOOM);
          return;
        }
      }

      if (event.key === 'Escape') {
        if (presentationOpen) {
          event.preventDefault();
          exitPresentation();
          return;
        }
        if (mobileMenuOpen) {
          event.preventDefault();
          setMobileMenuOpen(false);
          mobileMoreButtonRef.current?.focus();
          return;
        }
        if (mobileFindOpen) {
          event.preventDefault();
          setMobileFindOpen(false);
          mobileFindToggleRef.current?.focus();
          return;
        }
        if (openMenu !== null) {
          event.preventDefault();
          setOpenMenu(null);
          menuTriggerRefs.current[openMenu.id]?.focus();
          return;
        }
        if (displayMenuOpen) {
          event.preventDefault();
          setDisplayMenuOpen(false);
          displayMenuButtonRef.current?.focus();
          return;
        }
        if (reactionPickerOpen) {
          event.preventDefault();
          setReactionPickerOpen(false);
          return;
        }
        if (annPopAnchorRef.current !== null) {
          event.preventDefault();
          closeAnnotationPopover(true);
          return;
        }
        if (mathAnchorRef.current !== null) {
          event.preventDefault();
          closeMathPopover(true);
          return;
        }
        if (xrefPreview !== null) {
          event.preventDefault();
          closeXrefPreview();
          return;
        }
        if (popoverAnchorRef.current !== null) {
          closeNotePopover(true);
          return;
        }
        if (compareOpen || shortcutsOpen) {
          // Native <dialog> onCancel closes via React state.
          return;
        }
        if (document.activeElement !== findInputRef.current && commentsOpen) {
          setCommentsOpen(false);
          requestAnimationFrame(() => {
            notesTriggerRef.current?.focus();
          });
          return;
        }
        if (document.activeElement !== findInputRef.current && inspectorOpen) {
          setInspectorOpen(false);
          requestAnimationFrame(() => {
            inspectorButtonRef.current?.focus();
          });
        }
        return;
      }

      if (
        doc.kind === 'presentation' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        if (isEditable) {
          return;
        }

        const inPresentation = presentationOpen;
        const forwardKey =
          event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === 'PageDown';
        const backKey = event.key === 'ArrowLeft' || event.key === 'ArrowUp' || event.key === 'PageUp';
        if (inPresentation && (event.key === ' ' || forwardKey)) {
          event.preventDefault();
          stepPlayback(1, true);
        } else if (inPresentation && backKey) {
          event.preventDefault();
          stepPlayback(-1, true);
        } else if (!inPresentation && forwardKey) {
          event.preventDefault();
          stepPlayback(1, false);
        } else if (!inPresentation && backKey) {
          event.preventDefault();
          stepPlayback(-1, false);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [
    doc,
    docHasMarkup,
    inspectorOpen,
    commentsOpen,
    compareOpen,
    shortcutsOpen,
    displayMenuOpen,
    reactionPickerOpen,
    openMenu,
    isMobile,
    mobileFindOpen,
    mobileMenuOpen,
    stepPlayback,
    closeNotePopover,
    closeMathPopover,
    closeAnnotationPopover,
    closeXrefPreview,
    xrefPreview,
    presentationOpen,
    exitPresentation,
    zoom,
  ]);

  const handleFindKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      jumpToMatch(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      // Handled here, so the window-level Escape handler (which closes the Inspector) must not also run.
      event.preventDefault();
      event.stopPropagation();
      // Clearing the query also clears the highlights via the find effect's cleanup.
      setFindQuery('');
      event.currentTarget.blur();
      if (isMobile) {
        setMobileFindOpen(false);
        requestAnimationFrame(() => {
          mobileFindToggleRef.current?.focus();
        });
      }
    }
  };

  // ----- Document menu strip (File / View / Tools / Help) -----
  const MENU_WIDTH = 272;

  function showDocumentMenu(id: DocumentMenuId): void {
    const trigger = menuTriggerRefs.current[id];
    if (!trigger) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    setOpenMenu({
      id,
      top: Math.round(rect.bottom + 4),
      left: Math.max(8, Math.min(Math.round(rect.left - 4), window.innerWidth - MENU_WIDTH - 8)),
    });
  }

  function closeDocumentMenu(restoreFocus: boolean): void {
    const current = openMenu;
    setOpenMenu(null);
    if (restoreFocus && current !== null) {
      menuTriggerRefs.current[current.id]?.focus();
    }
  }

  function toggleInspectorPanel(): void {
    setInspectorOpen((open) => {
      const next = !open;
      if (next) {
        setCommentsOpen(false);
      }
      return next;
    });
  }

  function openNotesPanel(): void {
    setInspectorOpen(false);
    setCommentsOpen(true);
  }

  function toggleNotesPanel(): void {
    setCommentsOpen((open) => {
      const next = !open;
      if (next) {
        setInspectorOpen(false);
      }
      return next;
    });
  }

  function downloadHtmlExport(): void {
    const html = exportSelfContainedHtml(doc, {
      title,
      mode: 'page-sheet',
      theme: 'light',
      revisionMode,
      notes: archivalReaderNotes,
    });
    downloadTextFile(`${exportFileBasename(title)}-archival.html`, html, 'text/html;charset=utf-8');
  }

  function downloadMarkdownExport(): void {
    const markdown =
      doc.kind === 'pdf'
        ? pdfToMarkdown(doc, { includeFrontmatter: true })
        : exportDocumentToMarkdown(doc, { revisionMode, includeFrontmatter: true });
    if (markdown === null || markdown === undefined) {
      return;
    }
    downloadTextFile(`${exportFileBasename(title)}.md`, markdown, 'text/markdown;charset=utf-8');
  }

  function downloadFilledPdf(): void {
    if (rawPdfBytes === undefined) {
      return;
    }
    const savedBytes = saveFilledPdf(rawPdfBytes, pdfFormValuesRef.current);
    const buffer = savedBytes.buffer.slice(
      savedBytes.byteOffset,
      savedBytes.byteOffset + savedBytes.byteLength,
    ) as ArrayBuffer;
    const blob = new Blob([buffer], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${exportFileBasename(title)}-filled.pdf`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    announceViewer('Saved filled PDF');
  }

  function resetPdfForm(): void {
    setPdfFormValues(new Map());
    setFormResetTick((tick) => tick + 1);
    announceViewer('Form fields reset');
  }

  function documentMenuEntries(id: DocumentMenuId): readonly DocumentMenuEntry[] {
    const sep = (key: string): DocumentMenuEntry => ({ kind: 'separator', key });
    const entries: DocumentMenuEntry[] = [];
    if (id === 'file') {
      entries.push(
        { kind: 'item', key: 'open', label: 'Open another', onSelect: onClose },
        sep('s1'),
        {
          kind: 'item',
          key: 'print',
          label: 'Print / Save as PDF',
          hint: 'Ctrl+P',
          onSelect: () => window.print(),
        },
      );
      if (hasEditablePdfForms) {
        entries.push({
          kind: 'item',
          key: 'save-filled-pdf',
          label: 'Save filled PDF',
          onSelect: downloadFilledPdf,
        });
        if (pdfFormValues.size > 0) {
          entries.push({
            kind: 'item',
            key: 'reset-pdf-form',
            label: 'Reset form fields',
            onSelect: resetPdfForm,
          });
        }
      }
      if (flowDoc !== null || isPdf) {
        entries.push(
          sep('s2'),
          {
            kind: 'item',
            key: 'export-html',
            label: 'Export self-contained HTML',
            onSelect: downloadHtmlExport,
          },
          {
            kind: 'item',
            key: 'export-md',
            label: 'Export Markdown',
            onSelect: downloadMarkdownExport,
          },
        );
      }
    } else if (id === 'view') {
      if (!isPresentation) {
        entries.push(
          {
            kind: 'item',
            key: 'layout-pages',
            label: 'Pages',
            role: 'menuitemradio',
            checked: mode !== 'reflow',
            hint: '1',
            onSelect: () => selectRenderMode(pagesMode),
          },
          {
            kind: 'item',
            key: 'layout-reflow',
            label: 'Reader',
            role: 'menuitemradio',
            checked: mode === 'reflow',
            hint: '2',
            onSelect: () => selectRenderMode('reflow'),
          },
          sep('s1'),
        );
      } else {
        entries.push(
          {
            kind: 'item',
            key: 'present',
            label: 'Present',
            disabled: doc.slides.length === 0,
            onSelect: () => enterPresentation(),
          },
          sep('s1'),
        );
      }
      entries.push({
        kind: 'item',
        key: 'outline',
        label: 'Document outline',
        role: 'menuitemcheckbox',
        checked: outlineOpen,
        onSelect: () => {
          autoCollapsedOutlineRef.current = false;
          setOutlineOpen((open) => !open);
        },
      });
      if (!isPresentation && mode !== 'reflow') {
        entries.push({
          kind: 'item',
          key: 'ruler',
          label: 'Horizontal ruler',
          role: 'menuitemcheckbox',
          checked: rulerVisible,
          onSelect: () => setRulerVisible((on) => !on),
        });
      }
      if (supportsNotesPanel) {
        entries.push({
          kind: 'item',
          key: 'show-annotations',
          label: 'Show comments & highlights',
          role: 'menuitemcheckbox',
          checked: showAnnotations,
          onSelect: () => {
            setShowAnnotations((on) => {
              const next = !on;
              if (!next) {
                setCommentsOpen(false);
                setAnnPopover(null);
              }
              return next;
            });
          },
        });
      }
      entries.push({
        kind: 'item',
        key: 'view-inspector',
        label: 'Document inspector',
        role: 'menuitemcheckbox',
        checked: inspectorOpen,
        hint: 'I',
        onSelect: toggleInspectorPanel,
      });
      entries.push(
        sep('s2'),
        ...(mode !== 'reflow'
          ? [
              {
                kind: 'item' as const,
                key: 'fit',
                label: 'Fit to width',
                role: 'menuitemcheckbox' as const,
                checked: fitToWidth,
                onSelect: () => setFitToWidth((on) => !on),
              },
            ]
          : []),
        {
          kind: 'item',
          key: 'reset-zoom',
          label: mode === 'reflow' ? 'Reset text size (100%)' : 'Reset zoom (100%)',
          hint: '0',
          onSelect: () => {
            setFitToWidth(false);
            setManualZoom(DEFAULT_ZOOM);
          },
        },
        sep('s3'),
        {
          kind: 'item',
          key: 'display',
          label: 'Display settings…',
          onSelect: () => setDisplayMenuOpen(true),
        },
      );
    } else if (id === 'tools') {
      if (selectionStats !== null) {
        if (flowDoc !== null || isPdf) {
          entries.push(
            {
              kind: 'item',
              key: 'selection-highlight',
              label: 'Highlight selection',
              testId: 'highlight-selection',
              onSelect: () => highlightSelection('amber'),
            },
            {
              kind: 'item',
              key: 'selection-note',
              label: 'Add note to selection',
              testId: 'annotate-selection',
              onSelect: openAnnotationComposer,
            },
          );
        }
        if (pdfSelection !== null) {
          entries.push(
            {
              kind: 'item',
              key: 'selection-copy-quote',
              label: 'Copy quote',
              testId: 'copy-pdf-quote',
              onSelect: () => void handleCopySelection('quote'),
            },
            {
              kind: 'item',
              key: 'selection-copy-lines',
              label: 'Copy lines',
              testId: 'copy-pdf-lines',
              onSelect: () => void handleCopySelection('lines'),
            },
          );
          if (
            pdfSelection.cleanText.length >= 2 &&
            pdfSelection.cleanText.length <= 60 &&
            !pdfSelection.cleanText.includes('\n')
          ) {
            entries.push({
              kind: 'item',
              key: 'selection-find',
              label: 'Find selected text',
              testId: 'find-selection',
              onSelect: findSelectedPdfText,
            });
          }
        }
        if (entries.length > 0) {
          entries.push(sep('s-selection'));
        }
      }
      if (flowDoc !== null) {
        entries.push({
          kind: 'item',
          key: 'compare',
          label: 'Compare documents…',
          onSelect: () => setCompareOpen(true),
        });
      }
      if (supportsNotesPanel) {
        entries.push({
          kind: 'item',
          key: 'notes',
          label: 'Comments & notes',
          role: 'menuitemcheckbox',
          checked: commentsOpen,
          onSelect: toggleNotesPanel,
        });
      }
      entries.push({
        kind: 'item',
        key: 'inspector',
        label: 'Document inspector',
        role: 'menuitemcheckbox',
        checked: inspectorOpen,
        hint: 'I',
        onSelect: toggleInspectorPanel,
      });
    } else {
      entries.push({
        kind: 'item',
        key: 'shortcuts',
        label: 'Keyboard shortcuts',
        hint: '?',
        onSelect: () => setShortcutsOpen(true),
      });
    }
    return entries;
  }

  function selectMenuEntry(entry: Extract<DocumentMenuEntry, { kind: 'item' }>): void {
    if (entry.disabled === true) {
      return;
    }
    // Return focus to the trigger first so dialogs opened by the action restore it correctly.
    closeDocumentMenu(true);
    entry.onSelect();
  }

  function handleMenuTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>, id: DocumentMenuId): void {
    const index = DOCUMENT_MENUS.findIndex((menu) => menu.id === id);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      showDocumentMenu(id);
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const step = event.key === 'ArrowRight' ? 1 : -1;
      const next = DOCUMENT_MENUS[(index + step + DOCUMENT_MENUS.length) % DOCUMENT_MENUS.length];
      if (next !== undefined) {
        menuTriggerRefs.current[next.id]?.focus();
        if (openMenu !== null) {
          showDocumentMenu(next.id);
        }
      }
    }
  }

  function handleMenuPopoverKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const root = menuPopoverRef.current;
    if (root === null || openMenu === null) {
      return;
    }
    const items = Array.from(
      root.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not([aria-disabled="true"])'),
    );
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const focusAt = (next: number) => {
      event.preventDefault();
      items[(next + items.length) % items.length]?.focus();
    };
    if (event.key === 'ArrowDown') {
      focusAt(current + 1);
    } else if (event.key === 'ArrowUp') {
      focusAt(current < 0 ? items.length - 1 : current - 1);
    } else if (event.key === 'Home') {
      focusAt(0);
    } else if (event.key === 'End') {
      focusAt(items.length - 1);
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const index = DOCUMENT_MENUS.findIndex((menu) => menu.id === openMenu.id);
      const step = event.key === 'ArrowRight' ? 1 : -1;
      const next = DOCUMENT_MENUS[(index + step + DOCUMENT_MENUS.length) % DOCUMENT_MENUS.length];
      if (next !== undefined) {
        menuTriggerRefs.current[next.id]?.focus();
        showDocumentMenu(next.id);
      }
    } else if (event.key === 'Tab') {
      closeDocumentMenu(true);
    }
  }

  const showRuler = !isMobile && !isPresentation && mode !== 'reflow' && rulerVisible;

  const countLabel =
    findQuery.trim() === ''
      ? ''
      : matchCount === 0
        ? 'No matches'
        : matchIndex < 0
          ? `${matchCount} ${matchCount === 1 ? 'match' : 'matches'}`
          : `${matchIndex + 1} of ${matchCount}`;

  return (
    <div className={styles.viewer}>
      <a href="#odv-document-workspace" className="skip-link no-print">
        Skip to document
      </a>
      <div className="visually-hidden" role="status" aria-live="polite" data-testid="annotation-status">
        {annotationStatus}
      </div>
      <div className="visually-hidden" role="status" aria-live="polite" data-testid="viewer-status">
        {viewerStatus}
      </div>
      {isMobile ? (
        <header
          className={`${styles.toolbar} ${styles.mobileToolbar} no-print`}
          data-scrolled={workspaceScrolled ? 'true' : undefined}
        >
          <div className={styles.mobileAppBar}>
            <button
              type="button"
              className={`${styles.button} ${styles.mobileIconButton}`}
              aria-label="Open another"
              onClick={onClose}
            >
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path
                  d="M12.5 4.5 7 10l5.5 5.5"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>

            <h1 className={styles.mobileToolbarTitle} title={title}>
              {title}
            </h1>

            <div className={styles.mobileToolbarActions}>
              <button
                ref={mobileFindToggleRef}
                type="button"
                className={`${styles.button} ${styles.mobileIconButton}`}
                data-testid="mobile-find-toggle"
                aria-label="Find in document"
                aria-expanded={mobileFindOpen}
                onClick={() => setMobileFindOpen((open) => !open)}
              >
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <circle cx="9" cy="9" r="5.5" stroke="currentColor" strokeWidth="1.65" />
                  <path
                    d="m13.2 13.2 3.5 3.5"
                    stroke="currentColor"
                    strokeWidth="1.65"
                    strokeLinecap="round"
                  />
                </svg>
              </button>

              <button
                ref={outlineButtonRef}
                type="button"
                className={`${styles.button} ${styles.mobileIconButton}`}
                aria-label="Outline"
                aria-pressed={outlineOpen}
                onClick={() => setOutlineOpen((open) => !open)}
              >
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    d="M3.5 5.5h13M3.5 10h13M3.5 14.5h9"
                    stroke="currentColor"
                    strokeWidth="1.65"
                    strokeLinecap="round"
                  />
                </svg>
              </button>

              <button
                ref={inspectorButtonRef}
                type="button"
                className={`${styles.button} ${styles.mobileIconButton}`}
                data-testid="inspector-trigger"
                aria-label="Inspector"
                aria-pressed={inspectorOpen}
                title={`Inspector — ${integrityLabel}`}
                data-integrity-grade={integrity.grade}
                onClick={toggleInspectorPanel}
              >
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <circle cx="10" cy="10" r="7" stroke="currentColor" strokeWidth="1.65" />
                  <path
                    d="M10 9.2v4.3M10 6.5h.01"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                  />
                </svg>
                <span className={`${styles.integrityDot} ${styles.mobileIntegrityDot}`} aria-hidden="true" />
              </button>

              <button
                ref={mobileMoreButtonRef}
                type="button"
                className={`${styles.button} ${styles.mobileIconButton}`}
                data-testid="mobile-more-button"
                aria-label="More options"
                aria-expanded={mobileMenuOpen}
                aria-haspopup="dialog"
                onMouseDown={(event) => {
                  if (selectionStats !== null) {
                    event.preventDefault();
                  }
                }}
                onClick={() => setMobileMenuOpen((open) => !open)}
              >
                <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                  <circle cx="10" cy="4.5" r="1.4" />
                  <circle cx="10" cy="10" r="1.4" />
                  <circle cx="10" cy="15.5" r="1.4" />
                </svg>
              </button>
            </div>
          </div>

          {mobileFindOpen && (
            <div className={styles.mobileFindOverlay} role="search" aria-label="Find in document">
              <input
                ref={findInputRef}
                type="search"
                className={styles.mobileFindInput}
                placeholder="Find…"
                aria-label="Find in document"
                value={findQuery}
                onChange={(event) => setFindQuery(event.currentTarget.value)}
                onKeyDown={handleFindKeyDown}
              />
              <span className={styles.findCount} aria-live="polite">
                {countLabel}
              </span>
              <button
                type="button"
                className={`${styles.button} ${styles.findOptionButton ?? ''}`}
                aria-label="Match case"
                title="Match case"
                aria-pressed={findMatchCase}
                onClick={() => setFindMatchCase((on) => !on)}
              >
                Aa
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.findOptionButton ?? ''}`}
                aria-label="Whole word"
                title="Whole word"
                aria-pressed={findWholeWord}
                onClick={() => setFindWholeWord((on) => !on)}
              >
                W
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.mobileFindNavButton}`}
                aria-label="Previous match"
                disabled={matchCount === 0}
                onClick={() => jumpToMatch(-1)}
              >
                ↑
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.mobileFindNavButton}`}
                aria-label="Next match"
                disabled={matchCount === 0}
                onClick={() => jumpToMatch(1)}
              >
                ↓
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.mobileFindNavButton}`}
                aria-label="Close find"
                onClick={() => {
                  setMobileFindOpen(false);
                  requestAnimationFrame(() => {
                    mobileFindToggleRef.current?.focus();
                  });
                }}
              >
                ×
              </button>
            </div>
          )}
        </header>
      ) : (
      <header className={`${styles.toolbar} ${styles.toolbarDesktop} no-print`}>
        <div
          className={styles.toolbarPrimaryWrap}
          data-collapsed={headerCollapsed ? 'true' : undefined}
        >
          <div className={styles.toolbarPrimaryClip} inert={headerCollapsed}>
            <div className={styles.toolbarPrimary}>
              <button
                type="button"
                className={`${styles.toolbarDocButton} ${
                  isPresentation
                    ? styles.toolbarDocButtonAmber
                    : isPdf
                      ? styles.toolbarDocButtonRed
                      : styles.toolbarDocButtonBlue
                }`}
                aria-label="Open another"
                title="Open another document"
                onClick={onClose}
              >
                <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
                  <path
                    className={styles.docIconPage}
                    d="M7.5 3h11.25L26 10.25V26.5a2.5 2.5 0 0 1-2.5 2.5h-16A2.5 2.5 0 0 1 5 26.5v-21A2.5 2.5 0 0 1 7.5 3Z"
                  />
                  <path className={styles.docIconFold} d="M18.75 3v5.25a2 2 0 0 0 2 2H26L18.75 3Z" />
                  {isPresentation ? (
                    <>
                      <rect
                        className={styles.docIconStroke}
                        x="9.5"
                        y="14.25"
                        width="12"
                        height="7.75"
                        rx="1.5"
                        fill="none"
                        strokeWidth="1.6"
                      />
                      <path
                        className={styles.docIconStroke}
                        d="M13 25h5"
                        fill="none"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                      />
                    </>
                  ) : (
                    <>
                      <rect className={styles.docIconLine} x="9.5" y="15.25" width="12" height="1.6" rx="0.8" />
                      <rect className={styles.docIconLine} x="9.5" y="19" width="12" height="1.6" rx="0.8" />
                      <rect className={styles.docIconLine} x="9.5" y="22.75" width="7.75" height="1.6" rx="0.8" />
                    </>
                  )}
                </svg>
              </button>

              <div className={styles.toolbarTitleStack}>
                <div className={styles.toolbarTitleRow}>
                  <h1 className={styles.toolbarTitle} title={title}>
                    {title}
                  </h1>
                </div>
                <div className={styles.toolbarMenuBar} role="group" aria-label="Document menus">
                  {DOCUMENT_MENUS.map((menu) => (
                    <button
                      key={menu.id}
                      ref={(node) => {
                        menuTriggerRefs.current[menu.id] = node;
                      }}
                      type="button"
                      className={styles.toolbarMenuTrigger}
                      aria-haspopup="menu"
                      aria-expanded={openMenu?.id === menu.id}
                      aria-controls={openMenu?.id === menu.id ? 'document-menu-popover' : undefined}
                      onMouseDown={(event) => {
                        if (selectionStats !== null) {
                          event.preventDefault();
                        }
                      }}
                      onClick={() => {
                        if (openMenu?.id === menu.id) {
                          closeDocumentMenu(true);
                        } else {
                          showDocumentMenu(menu.id);
                        }
                      }}
                      onPointerEnter={() => {
                        if (openMenu !== null && openMenu.id !== menu.id) {
                          showDocumentMenu(menu.id);
                        }
                      }}
                      onKeyDown={(event) => handleMenuTriggerKeyDown(event, menu.id)}
                    >
                      {menu.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className={styles.toolbarPrimaryActions}>
                {hasEditablePdfForms && pdfFormValues.size > 0 && (
                  <button
                    type="button"
                    className={`${styles.button} ${styles.compareTrigger}`}
                    data-testid="save-filled-pdf"
                    title="Download a copy of this PDF with your filled form fields"
                    onClick={downloadFilledPdf}
                  >
                    Save PDF
                  </button>
                )}

                {flowDoc !== null && (
                  <button
                    type="button"
                    className={`${styles.button} ${styles.compareTrigger}`}
                    aria-pressed={compareOpen}
                    onClick={() => setCompareOpen((open) => !open)}
                  >
                    Compare
                  </button>
                )}

                {supportsNotesPanel && (
                  <button
                    ref={notesTriggerRef}
                    type="button"
                    className={styles.notesTrigger}
                    data-testid="notes-trigger"
                    aria-pressed={commentsOpen}
                    aria-label={
                      totalNotesCount > 0
                        ? `Comments and notes (${totalNotesCount})`
                        : 'Comments and notes'
                    }
                    title={
                      totalNotesCount > 0
                        ? `Comments and notes (${totalNotesCount})`
                        : 'Comments and notes'
                    }
                    onMouseDown={(event) => {
                      if (selectionStats !== null) {
                        event.preventDefault();
                      }
                    }}
                    onClick={toggleNotesPanel}
                  >
                    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                      <path
                        d="M4 4.5h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H9.5L6 16.5v-3H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z"
                        stroke="currentColor"
                        strokeWidth="1.45"
                        strokeLinejoin="round"
                      />
                      <path
                        d="M6.5 7.75h7M6.5 10.25h4.5"
                        stroke="currentColor"
                        strokeWidth="1.45"
                        strokeLinecap="round"
                      />
                    </svg>
                    {totalNotesCount > 0 && (
                      <span className={styles.notesTriggerDot} aria-hidden="true" />
                    )}
                  </button>
                )}

                <button
                  ref={displayMenuButtonRef}
                  type="button"
                  className={`${styles.button} ${styles.displayTrigger}`}
                  data-testid="display-menu-button"
                  aria-expanded={displayMenuOpen}
                  aria-haspopup="dialog"
                  aria-controls={displayMenuOpen ? 'display-popover' : undefined}
                  title="Display, theme, high contrast, and dyslexia settings"
                  onClick={() => setDisplayMenuOpen((open) => !open)}
                >
                  Display
                  {(highContrast || dyslexiaMode) && (
                    <span className={styles.displayDot} aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className={styles.toolbarSecondary}>
          {!isPresentation && (
            <div className={styles.segmentedControl ?? ''} role="group" aria-label="Layout">
              <button
                type="button"
                className={styles.button}
                aria-pressed={mode !== 'reflow'}
                onClick={() => selectRenderMode(pagesMode)}
              >
                Pages
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={mode === 'reflow'}
                onClick={() => selectRenderMode('reflow')}
              >
                Reader
              </button>
            </div>
          )}

          {isPresentation && (
            <div className={styles.segmentedControl ?? ''} role="group" aria-label="Slide view">
              <button
                type="button"
                className={styles.button}
                aria-pressed={slideView === 'scroll'}
                onClick={() => setSlideView('scroll')}
              >
                Scroll
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={slideView === 'single'}
                onClick={() => {
                  setSlideView('single');
                  workspaceRef.current?.scrollTo({ top: 0, behavior: 'auto' });
                }}
              >
                Single Slide
              </button>
              <button
                ref={presentButtonRef}
                type="button"
                className={styles.button}
                aria-pressed={presentationOpen}
                disabled={doc.slides.length === 0}
                onClick={() => enterPresentation()}
              >
                Present
              </button>
              {doc.customShows !== undefined && doc.customShows.length > 0 && (
                <select
                  className={styles.showSelect}
                  data-testid="custom-show-select"
                  aria-label="Slide show"
                  value={customShowName ?? ''}
                  onChange={(event) => {
                    const name = event.target.value === '' ? null : event.target.value;
                    setCustomShowName(name);
                    const first = slideSequence(doc, name)[0];
                    if (first !== undefined) {
                      jumpToSlide(first);
                    }
                  }}
                >
                  <option value="">All slides</option>
                  {doc.customShows.map((show) => (
                    <option key={show.name} value={show.name}>
                      {show.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          <span className={styles.toolbarDivider ?? ''} aria-hidden="true" />

          <button
            type="button"
            className={`${styles.button} ${styles.printTrigger}`}
            data-testid="print-button"
            title="Print or save as PDF (Ctrl+P)"
            onClick={() => window.print()}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M4.5 6V2.5h7V6M4.5 11.5h-1a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v3.5a1 1 0 0 1-1 1h-1"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <rect
                x="4.5"
                y="9.5"
                width="7"
                height="4"
                rx="0.75"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
            </svg>
            Print
          </button>

          <button
            ref={outlineButtonRef}
            type="button"
            className={`${styles.button} ${styles.outlineTrigger}`}
            aria-pressed={outlineOpen}
            onClick={() => {
              autoCollapsedOutlineRef.current = false;
              setOutlineOpen((open) => !open);
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect
                x="2"
                y="2.5"
                width="12"
                height="11"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.3"
              />
              <path d="M6 2.75v10.5" stroke="currentColor" strokeWidth="1.3" />
              <path d="M3.4 5.5h1.2M3.4 8h1.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
            Outline
          </button>

          <span className={styles.toolbarDivider ?? ''} aria-hidden="true" />

          <div className={styles.toolbarZoom} role="group" aria-label={mode === 'reflow' ? 'Text size' : 'Zoom'}>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={mode === 'reflow' ? 'Decrease text size' : 'Zoom out'}
              disabled={!effectiveFitToWidth && manualZoom <= MIN_ZOOM}
              onClick={() => stepZoom(-1)}
            >
              −
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.zoomReadout}`}
              aria-label={
                mode === 'reflow'
                  ? `Reset text size to 100%, currently ${zoom}%`
                  : `Reset zoom to 100%, currently ${zoom}%`
              }
              onClick={() => {
                setFitToWidth(false);
                setManualZoom(DEFAULT_ZOOM);
              }}
            >
              {zoom}%
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={mode === 'reflow' ? 'Increase text size' : 'Zoom in'}
              disabled={!effectiveFitToWidth && manualZoom >= MAX_ZOOM}
              onClick={() => stepZoom(1)}
            >
              +
            </button>
            {mode !== 'reflow' && (
              <button
                type="button"
                className={styles.button}
                aria-pressed={fitToWidth}
                onClick={() => setFitToWidth((on) => !on)}
              >
                Fit
              </button>
            )}
          </div>

          <div
            className={styles.findGroup ?? ''}
            data-has-query={findQuery !== '' ? 'true' : undefined}
          >
            <svg
              className={styles.findIcon}
              width="15"
              height="15"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
            >
              <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.4" />
              <path d="m10.4 10.4 3.6 3.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
            <input
              ref={findInputRef}
              type="search"
              className={styles.findInput}
              placeholder="Find…"
              aria-label="Find in document"
              value={findQuery}
              onChange={(event) => setFindQuery(event.currentTarget.value)}
              onKeyDown={handleFindKeyDown}
            />
            <span className={styles.findCount} aria-live="polite">
              {countLabel}
            </span>
            <button
              type="button"
              className={`${styles.button} ${styles.findOptionButton ?? ''}`}
              aria-label="Match case"
              title="Match case"
              aria-pressed={findMatchCase}
              onClick={() => setFindMatchCase((on) => !on)}
            >
              Aa
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.findOptionButton ?? ''}`}
              aria-label="Whole word"
              title="Whole word"
              aria-pressed={findWholeWord}
              onClick={() => setFindWholeWord((on) => !on)}
            >
              W
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label="Previous match"
              disabled={matchCount === 0}
              onClick={() => jumpToMatch(-1)}
            >
              ↑
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label="Next match"
              disabled={matchCount === 0}
              onClick={() => jumpToMatch(1)}
            >
              ↓
            </button>
          </div>

          {flowDoc !== null && docHasMarkup && (
            <>
              <span className={styles.toolbarDivider ?? ''} aria-hidden="true" />
              <div
                className={`${styles.segmentedControl ?? ''} ${styles.revisionGroup}`}
                role="group"
                aria-label="Revision view"
              >
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={revisionMode === 'final'}
                  onClick={() => setRevisionMode('final')}
                >
                  Final
                </button>
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={revisionMode === 'all-markup'}
                  onClick={() =>
                    setRevisionMode((current) => (current === 'all-markup' ? 'final' : 'all-markup'))
                  }
                >
                  Markup
                </button>
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={revisionMode === 'original'}
                  onClick={() => setRevisionMode('original')}
                >
                  Original
                </button>
              </div>
            </>
          )}

          <button
            type="button"
            className={styles.headerToggle}
            aria-label={headerCollapsed ? 'Show header' : 'Hide header'}
            title={headerCollapsed ? 'Show header' : 'Collapse header'}
            aria-expanded={!headerCollapsed}
            onClick={() => setHeaderCollapsed((collapsed) => !collapsed)}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d={headerCollapsed ? 'm4 6 4 4 4-4' : 'm4 10 4-4 4 4'}
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </header>
      )}

      {!isMobile && openMenu !== null && (
        <div
          ref={menuPopoverRef}
          id="document-menu-popover"
          className={`${styles.documentMenu} no-print`}
          role="menu"
          aria-label={DOCUMENT_MENUS.find((menu) => menu.id === openMenu.id)?.label ?? 'Menu'}
          style={{ top: openMenu.top, left: openMenu.left }}
          onKeyDown={handleMenuPopoverKeyDown}
        >
          {documentMenuEntries(openMenu.id).map((entry) =>
            entry.kind === 'separator' ? (
              <div key={entry.key} className={styles.documentMenuSeparator} role="separator" />
            ) : (
              <button
                key={entry.key}
                type="button"
                className={styles.documentMenuItem}
                role={entry.role ?? 'menuitem'}
                aria-checked={entry.role !== undefined ? entry.checked === true : undefined}
                aria-disabled={entry.disabled === true ? true : undefined}
                data-testid={entry.testId}
                tabIndex={-1}
                onMouseDown={(event) => {
                  if (selectionStats !== null) {
                    event.preventDefault();
                  }
                }}
                onClick={() => selectMenuEntry(entry)}
              >
                <span className={styles.documentMenuCheck} aria-hidden="true">
                  {entry.checked === true ? '✓' : ''}
                </span>
                <span className={styles.documentMenuLabel}>{entry.label}</span>
                {entry.hint !== undefined && (
                  <kbd className={styles.documentMenuHint}>{entry.hint}</kbd>
                )}
              </button>
            ),
          )}
        </div>
      )}

      {isMobile && mobileMenuOpen && (
        <>
          <div
            className={`${styles.mobileSheetBackdrop} no-print`}
            aria-hidden="true"
            onClick={() => {
              setMobileMenuOpen(false);
              requestAnimationFrame(() => {
                mobileMoreButtonRef.current?.focus();
              });
            }}
          />
          <div
            ref={mobileSheetRef}
            className={`${styles.mobileSheet} no-print`}
            role="dialog"
            aria-modal="true"
            aria-label="Document options"
            data-testid="mobile-more-sheet"
            tabIndex={-1}
            onKeyDown={(event) => trapFocusKeyDown(mobileSheetRef.current, event)}
          >
            <div className={styles.mobileSheetHandle} aria-hidden="true" />

            {!isPresentation && (
              <section className={styles.mobileSheetSection}>
                <span className={styles.mobileSheetLabel}>Layout</span>
                <div
                  className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
                  role="group"
                  aria-label="Layout"
                >
                  <button
                    type="button"
                    className={styles.button}
                    aria-pressed={mode !== 'reflow'}
                    onClick={() => {
                      selectRenderMode(pagesMode);
                      setMobileMenuOpen(false);
                    }}
                  >
                    Pages
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    aria-pressed={mode === 'reflow'}
                    onClick={() => {
                      selectRenderMode('reflow');
                      setMobileMenuOpen(false);
                    }}
                  >
                    Reader
                  </button>
                </div>
              </section>
            )}

            {!isPresentation && (
              <section className={styles.mobileSheetSection} data-testid="mobile-text-size">
                <span className={styles.mobileSheetLabel}>
                  {mode === 'reflow' ? 'Text size' : 'Zoom'}
                </span>
                <div
                  className={styles.mobileSheetStepper}
                  role="group"
                  aria-label={mode === 'reflow' ? 'Text size' : 'Zoom'}
                >
                  <button
                    type="button"
                    className={styles.button}
                    aria-label={mode === 'reflow' ? 'Decrease text size' : 'Zoom out'}
                    disabled={!fitToWidth && manualZoom <= MIN_ZOOM}
                    onClick={() => stepZoom(-1)}
                  >
                    {mode === 'reflow' ? (
                      <TextSizeGlyph sign="minus" />
                    ) : (
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M3.5 8h9" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
                      </svg>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`${styles.button} ${styles.mobileSheetStepperReadout}`}
                    data-testid="mobile-zoom-readout"
                    aria-label={
                      mode === 'reflow'
                        ? `Reset text size to 100%, currently ${zoom}%`
                        : `Toggle fit to width, currently ${zoom}%`
                    }
                    onClick={() => {
                      if (mode === 'reflow') {
                        setFitToWidth(false);
                        setManualZoom(DEFAULT_ZOOM);
                      } else {
                        setFitToWidth((on) => !on);
                      }
                    }}
                  >
                    {zoom}%
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    aria-label={mode === 'reflow' ? 'Increase text size' : 'Zoom in'}
                    disabled={!fitToWidth && manualZoom >= MAX_ZOOM}
                    onClick={() => stepZoom(1)}
                  >
                    {mode === 'reflow' ? (
                      <TextSizeGlyph sign="plus" />
                    ) : (
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M3.5 8h9M8 3.5v9" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
                      </svg>
                    )}
                  </button>
                  {mode !== 'reflow' && (
                    <button
                      type="button"
                      className={styles.button}
                      aria-pressed={fitToWidth}
                      onClick={() => setFitToWidth((on) => !on)}
                    >
                      Fit
                    </button>
                  )}
                </div>
              </section>
            )}

            {isPresentation && (
              <section className={styles.mobileSheetSection}>
                <span className={styles.mobileSheetLabel}>Slide view</span>
                <div
                  className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
                  role="group"
                  aria-label="Slide view"
                >
                  <button
                    type="button"
                    className={styles.button}
                    aria-pressed={slideView === 'scroll'}
                    onClick={() => {
                      setSlideView('scroll');
                      setMobileMenuOpen(false);
                    }}
                  >
                    Scroll
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    aria-pressed={slideView === 'single'}
                    onClick={() => {
                      setSlideView('single');
                      workspaceRef.current?.scrollTo({ top: 0, behavior: 'auto' });
                      setMobileMenuOpen(false);
                    }}
                  >
                    Single Slide
                  </button>
                  <button
                    ref={presentButtonRef}
                    type="button"
                    className={styles.button}
                    aria-pressed={presentationOpen}
                    disabled={doc.slides.length === 0}
                    onClick={() => {
                      setMobileMenuOpen(false);
                      enterPresentation();
                    }}
                  >
                    Present
                  </button>
                </div>
                {doc.customShows !== undefined && doc.customShows.length > 0 && (
                  <select
                    className={styles.showSelect}
                    data-testid="custom-show-select"
                    aria-label="Slide show"
                    value={customShowName ?? ''}
                    onChange={(event) => {
                      const name = event.target.value === '' ? null : event.target.value;
                      setCustomShowName(name);
                      const first = slideSequence(doc, name)[0];
                      if (first !== undefined) {
                        jumpToSlide(first);
                      }
                      setMobileMenuOpen(false);
                    }}
                  >
                    <option value="">All slides</option>
                    {doc.customShows.map((show) => (
                      <option key={show.name} value={show.name}>
                        {show.name}
                      </option>
                    ))}
                  </select>
                )}
              </section>
            )}

            {flowDoc !== null && docHasMarkup && (
              <section className={styles.mobileSheetSection}>
                <span className={styles.mobileSheetLabel}>Revision view</span>
                <div
                  className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
                  role="group"
                  aria-label="Revision view"
                >
                  <button
                    type="button"
                    className={styles.button}
                    aria-pressed={revisionMode === 'final'}
                    onClick={() => {
                      setRevisionMode('final');
                      setMobileMenuOpen(false);
                    }}
                  >
                    Final
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    aria-pressed={revisionMode === 'all-markup'}
                    onClick={() => {
                      setRevisionMode((current) =>
                        current === 'all-markup' ? 'final' : 'all-markup',
                      );
                      setMobileMenuOpen(false);
                    }}
                  >
                    Markup
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    aria-pressed={revisionMode === 'original'}
                    onClick={() => {
                      setRevisionMode('original');
                      setMobileMenuOpen(false);
                    }}
                  >
                    Original
                  </button>
                </div>
              </section>
            )}

            <div className={styles.mobileSheetActions}>
              {selectionStats !== null && (flowDoc !== null || isPdf) && (
                <>
                  <button
                    type="button"
                    className={styles.mobileSheetActionRow}
                    data-testid="highlight-selection"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      highlightSelection('amber');
                      setMobileMenuOpen(false);
                    }}
                  >
                    <span className={styles.mobileSheetActionLabel}>Highlight selection</span>
                  </button>
                  <button
                    type="button"
                    className={styles.mobileSheetActionRow}
                    data-testid="annotate-selection"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setMobileMenuOpen(false);
                      openAnnotationComposer();
                    }}
                  >
                    <span className={styles.mobileSheetActionLabel}>Add note to selection</span>
                  </button>
                </>
              )}

              <button
                type="button"
                className={styles.mobileSheetActionRow}
                data-testid="display-menu-button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setDisplayMenuOpen(true);
                }}
              >
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true" className={styles.mobileSheetActionIcon}><circle cx="10" cy="10" r="6.5" stroke="currentColor" strokeWidth="1.6" /><path d="M10 3.5v13a6.5 6.5 0 0 1 0-13Z" fill="currentColor" /></svg>
                <span className={styles.mobileSheetActionLabel}>Display &amp; Theme</span>
                {(highContrast || dyslexiaMode) && (
                  <span className={styles.displayDot} aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                className={styles.mobileSheetActionRow}
                data-testid="print-button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  window.print();
                }}
              >
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true" className={styles.mobileSheetActionIcon}><path d="M6 7V3.5h8V7M6 14H4.5a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H14M6 11.5h8v5H6z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" /></svg>
                <span className={styles.mobileSheetActionLabel}>Print / Save PDF</span>
              </button>

              {supportsNotesPanel && (
                <button
                  type="button"
                  className={styles.mobileSheetActionRow}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    openNotesPanel();
                  }}
                >
                  <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true" className={styles.mobileSheetActionIcon}><path d="M4 4.5h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H9.5L6 16.5v-3H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /><path d="M6.5 7.75h7M6.5 10.25h4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
                  <span className={styles.mobileSheetActionLabel}>
                    {totalNotesCount > 0 ? `Comments & notes (${totalNotesCount})` : 'Comments & notes'}
                  </span>
                </button>
              )}

              {flowDoc !== null && (
                <button
                  type="button"
                  className={styles.mobileSheetActionRow}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    setCompareOpen(true);
                  }}
                >
                  <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true" className={styles.mobileSheetActionIcon}><path d="M7.5 3.5h-3v13h3M12.5 3.5h3v13h-3M10 2.5v15" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                  <span className={styles.mobileSheetActionLabel}>Compare versions</span>
                </button>
              )}
            </div>
          </div>
        </>
      )}

      {displayMenuOpen && (
        <div
          ref={displayPopoverRef}
          id="display-popover"
          className={`${styles.displayPopover} no-print`}
          data-testid="display-popover"
          role="dialog"
          aria-label="Display settings"
          tabIndex={-1}
          onKeyDown={(event) => trapFocusKeyDown(displayPopoverRef.current, event)}
          style={isMobile ? undefined : { top: displayMenuPlacement.top, right: displayMenuPlacement.right }}
        >
          <section className={styles.displaySection} aria-labelledby="display-theme-heading">
            <h2 id="display-theme-heading" className={styles.displayHeading}>
              Theme
            </h2>
            <ThemeSegmented themePreference={themePreference} onChange={setThemePreference} />
            {themePreference === 'system' && (
              <p className={styles.displayNote}>
                Following OS ({systemDark ? 'Dark' : 'Light'})
              </p>
            )}
          </section>
          <section className={styles.displaySection} aria-labelledby="display-textsize-heading">
            <h2 id="display-textsize-heading" className={styles.displayHeading}>
              Text size
            </h2>
            <div className={styles.displayStepper} role="group" aria-label="Text size">
              <button
                type="button"
                className={styles.button}
                data-testid="display-text-decrease"
                aria-label="Decrease text size"
                disabled={!effectiveFitToWidth && manualZoom <= MIN_ZOOM}
                onClick={() => stepZoom(-1)}
              >
                <TextSizeGlyph sign="minus" />
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.displayStepperReadout}`}
                data-testid="display-text-readout"
                aria-label={`Reset text size to 100%, currently ${zoom}%`}
                onClick={() => {
                  setFitToWidth(false);
                  setManualZoom(DEFAULT_ZOOM);
                }}
              >
                {zoom}%
              </button>
              <button
                type="button"
                className={styles.button}
                data-testid="display-text-increase"
                aria-label="Increase text size"
                disabled={!effectiveFitToWidth && manualZoom >= MAX_ZOOM}
                onClick={() => stepZoom(1)}
              >
                <TextSizeGlyph sign="plus" />
              </button>
            </div>
          </section>
          <section className={styles.displaySection} aria-labelledby="display-contrast-heading">
            <h2 id="display-contrast-heading" className={styles.displayHeading}>
              Contrast
            </h2>
            <button
              type="button"
              className={`${styles.button} ${styles.displayToggle}`}
              data-testid="high-contrast-toggle"
              aria-pressed={highContrast}
              onClick={toggleHighContrast}
            >
              High Contrast
            </button>
            <p className={styles.displayNote}>
              {contrastPreference === 'system' && systemHighContrast
                ? 'Following OS high contrast'
                : 'Works in both Light and Dark modes'}
              {contrastPreference !== 'system' && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className={styles.displayLink}
                    onClick={() => setContrastPreference('system')}
                  >
                    Reset to OS
                  </button>
                </>
              )}
            </p>
          </section>
          <section className={styles.displaySection} aria-labelledby="display-reading-heading">
            <h2 id="display-reading-heading" className={styles.displayHeading}>
              Reading
            </h2>
            <button
              type="button"
              className={`${styles.button} ${styles.displayToggle}`}
              data-testid="dyslexia-toggle"
              aria-pressed={dyslexiaMode}
              onClick={toggleDyslexiaMode}
            >
              Dyslexia mode
            </button>
            <p className={styles.displayNote}>OpenDyslexic font · wider spacing · left-aligned</p>
            {!isPresentation && (
              <>
                <button
                  type="button"
                  className={`${styles.button} ${styles.displayToggle}`}
                  data-testid="ruler-toggle"
                  aria-pressed={rulerVisible}
                  onClick={() => setRulerVisible((on) => !on)}
                >
                  Show page ruler
                </button>
                <p className={styles.displayNote}>Ruler above page-based documents</p>
              </>
            )}
            {(flowDoc !== null || isPdf) && mode === 'reflow' && (
              <>
                <button
                  type="button"
                  className={`${styles.button} ${styles.displayToggle}`}
                  data-testid="focused-width-toggle"
                  aria-pressed={focusedWidth}
                  onClick={() => setFocusedWidth((on) => !on)}
                >
                  Focused width
                </button>
                <p className={styles.displayNote}>Narrow ~68ch column in Reader view</p>
              </>
            )}
          </section>
          <section className={styles.displaySection} aria-labelledby="display-shortcuts-heading">
            <h2 id="display-shortcuts-heading" className={styles.displayHeading}>
              Help
            </h2>
            <button
              type="button"
              className={`${styles.button} ${styles.displayToggle} ${styles.displayShortcutsButton}`}
              data-testid="display-shortcuts-button"
              onClick={() => {
                setDisplayMenuOpen(false);
                setShortcutsOpen(true);
              }}
            >
              <span>Keyboard shortcuts</span>
              <kbd className={styles.shortcutsKeyBadge}>?</kbd>
            </button>
          </section>
        </div>
      )}

      <div className={styles.body}>
        {outlineOpen && (
          <aside className={`${styles.sidebar} no-print`} aria-label="Document outline">
            <div className={`${styles.panelHeader} ${styles.sidebarHeader}`}>
              <button
                type="button"
                className={`${styles.button} ${styles.iconButton} ${styles.sidebarCollapseBtn}`}
                aria-label="Hide outline"
                title="Hide outline"
                onClick={() => {
                  autoCollapsedOutlineRef.current = false;
                  setOutlineOpen(false);
                  requestAnimationFrame(() => {
                    outlineButtonRef.current?.focus();
                  });
                }}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M13 8H3.5M7.5 3.75 3.25 8l4.25 4.25"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              <h2 className={styles.panelTitle}>
                {isPresentation ? `Slides (${doc.slides.length})` : 'Document outline'}
              </h2>
            </div>
            {isPresentation ? (
              doc.slides.length === 0 ? (
                <p className={styles.muted}>This presentation has no slides.</p>
              ) : (
                <ul className={styles.outlineList}>
                  {doc.slides.map((slide) => {
                    const slideLabel = `${slide.index + 1}. ${slide.title?.trim() || `Slide ${slide.index + 1}`}`;
                    return (
                      <li key={slide.index}>
                        <button
                          type="button"
                          className={styles.outlineButton}
                          aria-current={activeSlideIndex === slide.index ? 'true' : undefined}
                          title={slideLabel}
                          onClick={() => jumpToSlide(slide.index)}
                        >
                          <span className={styles.outlineLabel}>{slideLabel}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : outline.length === 0 ? (
              <p className={styles.muted}>
                {isPdf ? 'This document has no bookmarks or headings.' : 'This document has no headings.'}
              </p>
            ) : (
              <ul className={styles.outlineList}>
                {outline.map((item) => (
                  <li
                    key={item.id}
                    style={{ '--outline-depth': Math.max(0, item.level - 1) } as CSSProperties}
                  >
                    <button
                      type="button"
                      className={styles.outlineButton}
                      aria-current={activeHeadingId === item.id ? 'location' : undefined}
                      title={item.text}
                      onClick={() => jumpToOutline(item.id)}
                    >
                      <span className={styles.outlineLabel}>{item.text}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}

        <div className={styles.workspaceShell}>
          {!outlineOpen && !isMobile && (
            <button
              type="button"
              className={`${styles.outlineReopenButton} no-print`}
              aria-label="Show outline"
              title="Show document outline"
              onClick={() => {
                autoCollapsedOutlineRef.current = false;
                setOutlineOpen(true);
                requestAnimationFrame(() => {
                  outlineButtonRef.current?.focus();
                });
              }}
            >
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
                <path
                  d="M3 4.5h12M3 9h12M3 13.5h7"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          )}
          {showRuler && <WorkspaceRuler scale={zoom / 100} />}
          <main
            id="odv-document-workspace"
            ref={workspaceRef}
            className={styles.workspace}
            aria-label="Document"
            tabIndex={0}
            data-fit-width={effectiveFitToWidth ? 'true' : undefined}
            data-render-mode={mode}
            data-zoom-over={zoom > 100 ? 'true' : undefined}
            onTouchStart={singleSlideSwipeActive ? handlePresentationTouchStart : undefined}
            onTouchEnd={
              singleSlideSwipeActive
                ? (event) => handlePresentationTouchEnd(event, false)
                : undefined
            }
          >
          {renderError !== null && (
            <div role="alert" className={styles.alert}>
              {renderError}
            </div>
          )}
          {isPresentation && slideView === 'single' && !presentationOpen && doc.slides.length > 0 && (
            <div
              className={`${styles.slideControls} no-print`}
              role="group"
              aria-label="Slide navigation"
            >
              <button
                type="button"
                className={styles.button}
                disabled={sequencePos <= 0}
                onClick={() => stepPlayback(-1, false)}
              >
                <span aria-hidden="true">← </span>Previous
              </button>
              <span className={styles.slideCounter} aria-live="polite">
                Slide {sequencePos + 1} of {sequence.length}
              </span>
              <button
                type="button"
                className={styles.button}
                disabled={sequencePos >= sequence.length - 1}
                onClick={() => stepPlayback(1, false)}
              >
                Next<span aria-hidden="true"> →</span>
              </button>
            </div>
          )}
          <div
            className={styles.zoomFrame}
            data-fit-width={effectiveFitToWidth ? 'true' : undefined}
            style={{ zoom: zoom / 100 }}
          >
            <div
              ref={stageRef}
              className={styles.stage}
              data-testid="document-stage"
              data-hide-annotations={!showAnnotations ? 'true' : undefined}
              onClick={handleStageClick}
              onKeyDown={handleSlideJump}
              onCopy={handleStageCopy}
              onMouseMove={handleStageMouseMove}
            />
          </div>
          <span className="visually-hidden" role="status" aria-live="polite">
            {selectionCopyState === 'copied'
              ? 'Copied to clipboard'
              : selectionCopyState === 'failed'
                ? 'Copy failed'
                : ''}
          </span>
          {!isMobile && marginSelectionPos !== null && (
            <div
              className={`${styles.marginSelectionPill} no-print`}
              role="toolbar"
              aria-label="Selection actions"
              data-testid="margin-selection-pill"
              style={{ top: marginSelectionPos.top, left: marginSelectionPos.left }}
            >
              {reactionPickerOpen ? (
                <div className={styles.marginReactionTray} role="group" aria-label="Choose a reaction">
                  {QUICK_REACTIONS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      className={styles.marginReactionOption}
                      aria-label={`React with ${emoji}`}
                      title={`React with ${emoji}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => reactToSelection(emoji)}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className={styles.marginIconButton}
                    data-testid="margin-add-note"
                    aria-label="Add note"
                    title="Add note"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={openAnnotationComposer}
                  >
                    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                      <path
                        d="M4.5 4h11A1.5 1.5 0 0 1 17 5.5v8A1.5 1.5 0 0 1 15.5 15H8l-3.5 3v-3A1.5 1.5 0 0 1 3 13.5v-8A1.5 1.5 0 0 1 4.5 4Z"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinejoin="round"
                      />
                      <path
                        d="M10 6.75v5.5M7.25 9.5h5.5"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className={styles.marginIconButton}
                    data-testid="margin-add-reaction"
                    aria-label="Add emoji reaction"
                    title="Add emoji reaction"
                    aria-expanded={reactionPickerOpen}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => setReactionPickerOpen(true)}
                  >
                    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                      <path
                        d="M11.5 3.65A6.5 6.5 0 1 0 16.35 8.5"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      />
                      <circle cx="7.75" cy="9" r="0.95" fill="currentColor" />
                      <circle cx="12.25" cy="9" r="0.95" fill="currentColor" />
                      <path
                        d="M7.5 12c.65.95 1.55 1.45 2.5 1.45s1.85-.5 2.5-1.45"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      />
                      <path
                        d="M15.5 2.75v3.5M13.75 4.5h3.5"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                </>
              )}
            </div>
          )}
          {!isMobile &&
            marginItems.map((item) =>
              item.kind === 'reaction' ? (
                <button
                  key={item.id}
                  type="button"
                  className={`${styles.marginReactionChip} no-print`}
                  data-testid="margin-reaction-chip"
                  aria-label={`Reaction ${item.reaction} — view note`}
                  title="View highlight or add note"
                  style={{ top: item.top, left: item.left }}
                  onClick={(event) => openMarginAnnotationCard(item.id, event.currentTarget)}
                >
                  <span aria-hidden="true">{item.reaction}</span>
                  <span className={styles.marginReactionCount}>1</span>
                </button>
              ) : (
                <button
                  key={item.id}
                  type="button"
                  className={`${styles.marginNoteCard} no-print`}
                  data-testid="margin-note-card"
                  aria-label={`Note: ${item.note}`}
                  style={{ top: item.top, left: item.left }}
                  onClick={(event) => openMarginAnnotationCard(item.id, event.currentTarget)}
                >
                  <span className={styles.marginNoteHead}>
                    <span
                      className={styles.annCardDot}
                      data-annotation-color={item.color}
                      aria-hidden="true"
                    />
                    <span className={styles.marginNoteMeta}>Note</span>
                    {item.reaction !== undefined && (
                      <span className={styles.marginNoteEmoji} aria-hidden="true">
                        {item.reaction}
                      </span>
                    )}
                  </span>
                  <span className={styles.marginNoteBody}>{item.note}</span>
                </button>
              ),
            )}
        </main>
        </div>

        {commentsOpen && supportsNotesPanel && (
          <aside
            className={`${styles.inspector} ${styles.commentsPanel ?? ''} no-print`}
            aria-label="Comments and notes"
            data-testid="comments-panel"
          >
            <div className={styles.panelHeader}>
              <h2 className={styles.panelTitle}>
                {totalNotesCount > 0 ? `Comments & notes (${totalNotesCount})` : 'Comments & notes'}
              </h2>
              <div className={styles.annActions}>
                <button
                  type="button"
                  className={styles.annActionButton}
                  data-testid="toggle-annotations-visibility"
                  aria-pressed={showAnnotations}
                  title={showAnnotations ? 'Hide highlights and comments in document' : 'Show highlights and comments in document'}
                  onClick={() => {
                    setShowAnnotations((on) => {
                      const next = !on;
                      if (!next) {
                        setAnnPopover(null);
                      }
                      return next;
                    });
                  }}
                >
                  {showAnnotations ? 'Hide in doc' : 'Show in doc'}
                </button>
                <button
                  type="button"
                  className={`${styles.button} ${styles.iconButton ?? ''}`}
                  aria-label="Hide comments and notes"
                  onClick={() => {
                    setCommentsOpen(false);
                    requestAnimationFrame(() => {
                      notesTriggerRef.current?.focus();
                    });
                  }}
                >
                  ×
                </button>
              </div>
            </div>
            <div className={styles.notesPanel}>
              {availableNotesFilters.length >= 2 && (
                <div className={styles.notesFilters} role="group" aria-label="Filter notes">
                  {(['all', ...availableNotesFilters] as const).map((filter) => (
                    <button
                      key={filter}
                      type="button"
                      className={styles.notesFilterChip}
                      data-testid={`notes-filter-${filter}`}
                      aria-pressed={activeNotesFilter === filter}
                      onClick={() => setNotesFilter(filter)}
                    >
                      {NOTES_FILTER_LABELS[filter]}
                    </button>
                  ))}
                </div>
              )}
              {(activeNotesFilter === 'all' ||
                activeNotesFilter === 'annotations' ||
                draftAnchor !== null) && (
                <section aria-labelledby="sidebar-annotations-heading">
                  <div className={styles.annHeader}>
                    <h3 className={styles.notesGroupTitle} id="sidebar-annotations-heading">
                      {readerAnnotations.length > 0
                        ? `Annotations (${readerAnnotations.length})`
                        : 'Annotations'}
                    </h3>
                    <div className={styles.annHeaderActions}>
                      {readerAnnotations.length > 0 && (
                        <>
                          <button
                            type="button"
                            className={styles.annActionButton}
                            data-testid="export-annotations"
                            title="Export annotations as JSON"
                            onClick={exportAnnotations}
                          >
                            Export
                          </button>
                          <button
                            type="button"
                            className={styles.annActionButton}
                            data-testid="copy-annotations-md"
                            title="Copy annotations as Markdown"
                            onClick={() => void copyAnnotationsMarkdown()}
                          >
                            MD
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className={styles.annActionButton}
                        title="Import annotations from JSON"
                        onClick={() => importInputRef.current?.click()}
                      >
                        Import
                      </button>
                      <input
                        ref={importInputRef}
                        type="file"
                        hidden
                        accept=".json,application/json"
                        aria-label="Import annotations JSON file"
                        data-testid="import-annotations-input"
                        onChange={(event) => void importAnnotations(event)}
                      />
                    </div>
                  </div>
                  {annotationStatus !== '' && (
                    <p className={styles.annStatus} aria-hidden="true">
                      {annotationStatus}
                    </p>
                  )}
                  {draftAnchor !== null && (
                    <form
                      className={styles.annComposer}
                      data-testid="annotation-composer"
                      aria-label="New annotation"
                      onSubmit={(event: FormEvent<HTMLFormElement>) => {
                        event.preventDefault();
                        saveDraftAnnotation();
                      }}
                    >
                      <blockquote className={styles.annQuote}>
                        {`“${truncateNoteLabel(draftAnchor.quote, 140)}”`}
                      </blockquote>
                      <textarea
                        ref={composerTextareaRef}
                        className={styles.annTextarea}
                        data-testid="annotation-note-input"
                        aria-label="Annotation note"
                        placeholder="Comment or note…"
                        rows={2}
                        value={draftNote}
                        onChange={(event) => setDraftNote(event.target.value)}
                        onKeyDown={(event) =>
                          handleNoteKeyDown(event, saveDraftAnnotation, closeComposer)
                        }
                      />
                      <div className={styles.annFormFooter}>
                        {renderColorChoice('annotation-draft-color', draftColor, setDraftColor)}
                        <div className={styles.annFormActions}>
                          <button
                            type="button"
                            className={`${styles.annActionButton} ${styles.annCancelButton}`}
                            onClick={closeComposer}
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            className={`${styles.annActionButton} ${styles.annPrimaryButton}`}
                            data-testid="save-annotation"
                          >
                            Save note
                          </button>
                        </div>
                      </div>
                    </form>
                  )}
                  {selectionStats !== null && draftAnchor === null && (
                    <div className={styles.annActions}>
                      <button
                        type="button"
                        className={styles.annActionButton}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => highlightSelection('amber')}
                      >
                        Highlight selection
                      </button>
                      <button
                        type="button"
                        className={styles.annActionButton}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={openAnnotationComposer}
                      >
                        Add note
                      </button>
                    </div>
                  )}
                  {readerAnnotations.length === 0 && draftAnchor === null && selectionStats === null && (
                    <p className={styles.muted}>
                      Select any text in the document to highlight or add a reading note.
                    </p>
                  )}
                  {readerAnnotations.length > 0 && (
                    <ul className={styles.annList} data-testid="annotations-list">
                      {readerAnnotations.map((ann) => (
                        <li
                          key={ann.id}
                          className={styles.annItem}
                          data-annotation-color={ann.color}
                          data-testid="annotation-item"
                        >
                          {editingAnnotationId === ann.id ? (
                            <form
                              className={styles.annEditForm}
                              aria-label="Edit annotation"
                              onSubmit={(event: FormEvent<HTMLFormElement>) => {
                                event.preventDefault();
                                saveEditedAnnotation();
                              }}
                            >
                              <blockquote className={styles.annQuote}>
                                {`“${truncateNoteLabel(ann.quote, 96)}”`}
                              </blockquote>
                              <textarea
                                className={styles.annTextarea}
                                aria-label="Annotation note"
                                placeholder="Comment or note…"
                                rows={2}
                                value={editNote}
                                // eslint-disable-next-line jsx-a11y/no-autofocus
                                autoFocus
                                onChange={(event) => setEditNote(event.target.value)}
                                onKeyDown={(event) =>
                                  handleNoteKeyDown(event, saveEditedAnnotation, () =>
                                    setEditingAnnotationId(null),
                                  )
                                }
                              />
                              <div className={styles.annFormFooter}>
                                {renderColorChoice(`annotation-edit-color-${ann.id}`, editColor, setEditColor)}
                                <div className={styles.annFormActions}>
                                  <button
                                    type="button"
                                    className={`${styles.annActionButton} ${styles.annCancelButton}`}
                                    onClick={() => setEditingAnnotationId(null)}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="submit"
                                    className={`${styles.annActionButton} ${styles.annPrimaryButton}`}
                                  >
                                    Save
                                  </button>
                                </div>
                              </div>
                            </form>
                          ) : (
                            <>
                              <div className={styles.annCardHeader}>
                                <span className={styles.annCardMeta}>
                                  <span
                                    className={styles.annCardDot}
                                    data-annotation-color={ann.color}
                                    aria-hidden="true"
                                  />
                                  <span className={styles.annCardLabel}>
                                    {ann.note !== '' ? 'Note' : 'Highlight'}
                                  </span>
                                  {ann.reaction !== undefined && (
                                    <span
                                      className={styles.annReactionBadge}
                                      aria-label={`Reaction ${ann.reaction}`}
                                    >
                                      {ann.reaction}
                                    </span>
                                  )}
                                </span>
                                <div className={styles.annActions}>
                                  <button
                                    type="button"
                                    className={styles.annActionButton}
                                    aria-label="Edit annotation"
                                    onClick={() => startEditingAnnotation(ann)}
                                  >
                                    Edit
                                  </button>
                                  <button
                                    type="button"
                                    className={`${styles.annActionButton} ${styles.annDeleteButton}`}
                                    aria-label="Delete annotation"
                                    onClick={() => deleteAnnotation(ann.id)}
                                  >
                                    Delete
                                  </button>
                                </div>
                              </div>
                              {ann.note !== '' && <p className={styles.annNote}>{ann.note}</p>}
                              <button
                                type="button"
                                className={styles.annQuoteButton}
                                onClick={() => jumpToAnnotation(ann)}
                              >
                                {truncateNoteLabel(ann.quote, 96)}
                              </button>
                            </>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
              {commentThreads.roots.length > 0 &&
                (activeNotesFilter === 'all' || activeNotesFilter === 'comments') && (
                <section aria-labelledby="sidebar-comments-heading">
                  <h3 className={styles.notesGroupTitle} id="sidebar-comments-heading">
                    Comments
                  </h3>
                  <ul className={`${styles.notesList} ${styles.commentList}`}>
                    {commentThreads.roots.map((entry) => renderCommentThread(entry, 0, new Set()))}
                  </ul>
                </section>
              )}
              {flowDoc !== null &&
                (activeNotesFilter === 'all' || activeNotesFilter === 'footnotes') &&
                Object.values(flowDoc.footnotes).some((n) => n.kind === 'footnote') && (
                <section aria-labelledby="sidebar-footnotes-heading">
                  <h3 className={styles.notesGroupTitle} id="sidebar-footnotes-heading">
                    Footnotes
                  </h3>
                  <ul className={styles.notesList}>
                    {Object.values(flowDoc.footnotes)
                      .filter((entry) => entry.kind === 'footnote')
                      .sort(
                        (a, b) =>
                          footnoteOrdinal(a, flowDoc.footnotes) -
                          footnoteOrdinal(b, flowDoc.footnotes),
                      )
                      .map((entry) => {
                        const number = footnoteOrdinal(entry, flowDoc.footnotes);
                        const excerpt = truncateNoteLabel(plainTextFromBlocks(entry.blocks));
                        return (
                          <li key={entry.id}>
                            <button
                              type="button"
                              className={styles.notesItemButton}
                              onClick={() => jumpToFootnoteRef(entry.id)}
                            >
                              <span className={styles.notesItemMeta}>Footnote {number}</span>
                              <span className={styles.notesItemText}>
                                {excerpt || '(empty footnote)'}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                  </ul>
                </section>
              )}
              {flowDoc !== null &&
                (activeNotesFilter === 'all' || activeNotesFilter === 'footnotes') &&
                Object.values(flowDoc.footnotes).some((n) => n.kind === 'endnote') && (
                <section aria-labelledby="sidebar-endnotes-heading">
                  <h3 className={styles.notesGroupTitle} id="sidebar-endnotes-heading">
                    Endnotes
                  </h3>
                  <ul className={styles.notesList}>
                    {Object.values(flowDoc.footnotes)
                      .filter((entry) => entry.kind === 'endnote')
                      .sort(
                        (a, b) =>
                          footnoteOrdinal(a, flowDoc.footnotes) -
                          footnoteOrdinal(b, flowDoc.footnotes),
                      )
                      .map((entry) => {
                        const number = footnoteOrdinal(entry, flowDoc.footnotes);
                        const excerpt = truncateNoteLabel(plainTextFromBlocks(entry.blocks));
                        return (
                          <li key={entry.id}>
                            <button
                              type="button"
                              className={styles.notesItemButton}
                              onClick={() => jumpToFootnoteRef(entry.id)}
                            >
                              <span className={styles.notesItemMeta}>Endnote {number}</span>
                              <span className={styles.notesItemText}>
                                {excerpt || '(empty endnote)'}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                  </ul>
                </section>
              )}
            </div>
          </aside>
        )}

        {inspectorOpen && (
          <aside className={`${styles.inspector} no-print`} aria-label="Document inspector">
            <div className={styles.panelHeader}>
              <h2 className={styles.panelTitle}>Inspector</h2>
              <button
                type="button"
                className={`${styles.button} ${styles.iconButton ?? ''}`}
                aria-label="Hide inspector"
                onClick={() => {
                  setInspectorOpen(false);
                  requestAnimationFrame(() => {
                    inspectorButtonRef.current?.focus();
                  });
                }}
              >
                ×
              </button>
            </div>
            <Inspector
              doc={doc}
              documentTitle={title}
              integrity={integrity}
              revisionMode={revisionMode}
              readerNotes={archivalReaderNotes}
            />
          </aside>
        )}
      </div>

      {isMobile ? (
        (isPresentation || mode !== 'reflow') && (
          <div className={styles.mobileStatusPillAnchor}>
            {mobilePageJumpOpen && (
              <button
                type="button"
                className={styles.mobilePageJumpBackdrop}
                aria-label="Dismiss page picker"
                onClick={closeMobilePageJump}
              />
            )}
            {mobilePageJumpOpen && mobilePageJumpEnabled && (
              <div
                className={styles.mobilePageJumpPopover}
                role="dialog"
                aria-label="Go to page"
                data-testid="mobile-page-jump-popover"
              >
                <form className={styles.mobilePageJumpForm} onSubmit={submitMobilePageJump}>
                  <input
                    ref={mobilePageJumpInputRef}
                    className={styles.mobilePageJumpInput}
                    type="number"
                    min={1}
                    max={mobilePageJumpMax}
                    inputMode="numeric"
                    aria-label="Page number"
                    value={mobilePageJumpDraft}
                    onChange={(event) => setMobilePageJumpDraft(event.currentTarget.value)}
                  />
                  <button type="submit" className={styles.button}>
                    Go
                  </button>
                </form>
              </div>
            )}
            <footer className={`${styles.mobileStatusPill} no-print`} aria-label="Document status">
            {mobilePageJumpEnabled ? (
              <button
                type="button"
                className={styles.mobilePillPageJump}
                data-testid="mobile-page-jump"
                aria-label="Go to page"
                aria-expanded={mobilePageJumpOpen}
                onClick={openMobilePageJump}
              >
                {mobilePageReadout}
              </button>
            ) : (
              <span className={styles.mobilePillPage}>
                {isPresentation
                  ? doc.slides.length === 0
                    ? '0 slides'
                    : `${activeSlideIndex + 1} / ${doc.slides.length}`
                  : pageTelemetry !== null
                    ? `${pageTelemetry.current} / ${pageTelemetry.total}`
                    : 'Pages'}
              </span>
            )}
            <span className={styles.mobilePillDivider} aria-hidden="true" />
            <div className={styles.mobilePillZoom} role="group" aria-label="Zoom">
              <button
                type="button"
                className={`${styles.button} ${styles.iconButton ?? ''}`}
                aria-label="Zoom out"
                disabled={!fitToWidth && manualZoom <= MIN_ZOOM}
                onClick={() => {
                  const next =
                    [...ZOOM_STEPS].reverse().find((step) => step < zoom) ?? MIN_ZOOM;
                  setFitToWidth(false);
                  setManualZoom(next);
                }}
              >
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M3.5 8h9" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
                </svg>
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.mobilePillZoomReadout}`}
                aria-label={`Reset zoom to 100%, currently ${zoom}%`}
                onClick={() => {
                  setFitToWidth(false);
                  setManualZoom(DEFAULT_ZOOM);
                }}
              >
                {zoom}%
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.iconButton ?? ''}`}
                aria-label="Zoom in"
                disabled={!fitToWidth && manualZoom >= MAX_ZOOM}
                onClick={() => {
                  const next = ZOOM_STEPS.find((step) => step > zoom) ?? MAX_ZOOM;
                  setFitToWidth(false);
                  setManualZoom(next);
                }}
              >
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M3.5 8h9M8 3.5v9"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={fitToWidth}
                onClick={() => setFitToWidth((on) => !on)}
              >
                Fit
              </button>
            </div>
          </footer>
          </div>
        )
      ) : (
      <footer className={`${styles.statusBar} no-print`} aria-label="Document status">
        <div className={styles.statusBarLeft}>
          <span className={styles.statusFormatBadge}>{doc.format.toUpperCase()}</span>
          {isPresentation ? (
            <span className={styles.statusBarItem}>
              {doc.slides.length === 0
                ? '0 slides'
                : `Slide ${activeSlideIndex + 1} / ${doc.slides.length}`}
            </span>
          ) : pageTelemetry !== null ? (
            <div className={styles.statusPageNav} role="group" aria-label="Page navigation">
              <button
                type="button"
                className={styles.statusNavButton}
                aria-label="Previous page"
                disabled={pageTelemetry.current <= 1}
                onClick={() => jumpToDocumentPage(pageTelemetry.current - 1)}
              >
                ‹
              </button>
              <span className={styles.statusBarItem}>
                Page {pageTelemetry.current} of {pageTelemetry.total}
              </span>
              <button
                type="button"
                className={styles.statusNavButton}
                aria-label="Next page"
                disabled={pageTelemetry.current >= pageTelemetry.total}
                onClick={() => jumpToDocumentPage(pageTelemetry.current + 1)}
              >
                ›
              </button>
            </div>
          ) : (
            <span className={styles.statusBarItem}>
              {mode === 'reflow' ? 'Reader view' : 'Pages view'}
            </span>
          )}
          <span className={styles.statusDot} aria-hidden="true">
            ·
          </span>
          <span className={styles.statusBarItem}>
            {integrity.wordCount.toLocaleString()}{' '}
            {integrity.wordCount === 1 ? 'word' : 'words'}
          </span>
          {integrity.readingTimeMinutes > 0 && (
            <>
              <span
                className={`${styles.statusDot} ${styles.statusBarMetaSecondary}`}
                aria-hidden="true"
              >
                ·
              </span>
              <span className={`${styles.statusBarItem} ${styles.statusBarMetaSecondary}`}>
                {integrity.readingTimeMinutes} min read
              </span>
            </>
          )}
        </div>
        <div className={styles.statusBarRight}>
          <span
            className={`${styles.statusLocalBadge} ${styles.statusBarMetaSecondary}`}
            title="100% client-side — your document never leaves your browser"
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M8 2 3 4.2v3.6c0 3.1 2.1 5.6 5 6.4 2.9-.8 5-3.3 5-6.4V4.2L8 2Z"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
              <path
                d="m5.8 8.1 1.5 1.5 3-3.1"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            Local only
          </span>
          <span
            className={`${styles.statusDot} ${styles.statusBarMetaSecondary}`}
            aria-hidden="true"
          >
            ·
          </span>
          <button
            ref={inspectorButtonRef}
            type="button"
            className={styles.statusBarAction}
            data-testid="inspector-trigger"
            aria-label={`Inspector — ${integrityLabel}`}
            aria-pressed={inspectorOpen}
            title={`Inspector — ${integrityLabel}`}
            data-integrity-grade={integrity.grade}
            onClick={toggleInspectorPanel}
          >
            <span className={styles.statusIntegrityDot} aria-hidden="true" />
            <span>
              {integrity.grade === 'verified'
                ? 'Verified'
                : integrity.grade === 'advisory'
                  ? 'Advisory'
                  : 'Degraded'}
            </span>
          </button>
          <span className={styles.statusDot} aria-hidden="true">
            ·
          </span>
          <button
            type="button"
            className={styles.statusBarAction}
            aria-label="Open keyboard shortcuts"
            onClick={() => setShortcutsOpen(true)}
          >
            <span>Shortcuts</span>
            <kbd className={styles.statusKbd}>?</kbd>
          </button>
        </div>
      </footer>
      )}

      {xrefPreview !== null && (
        <div
          ref={xrefPreviewRef}
          className={`${styles.xrefPreview} no-print`}
          role="tooltip"
          data-testid="xref-preview"
          style={{
            top: xrefPreview.top,
            left: xrefPreview.left,
            width: xrefPreview.width,
            maxHeight: XREF_PREVIEW_MAX_HEIGHT_PX,
          }}
        >
          <span className={styles.xrefPreviewLabel}>{xrefPreview.label}</span>
          <p className={styles.xrefPreviewSnippet}>{xrefPreview.snippet}</p>
        </div>
      )}

      {notePopover !== null && (
        <div
          ref={popoverRef}
          className={`${styles.notePopover} no-print`}
          role="dialog"
          aria-label="Note preview"
          data-testid="footnote-popover"
          tabIndex={-1}
          onKeyDown={(event) => trapFocusKeyDown(popoverRef.current, event)}
          style={{
            top: notePopover.top,
            left: notePopover.left,
            width: notePopover.width,
            maxHeight: POPOVER_MAX_HEIGHT_PX,
          }}
        >
          <div className={styles.notePopoverHeader}>
            <h2 className={styles.notePopoverTitle}>{notePopover.title}</h2>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label="Close footnote"
              onClick={() => closeNotePopover(true)}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="m4 4 8 8M12 4l-8 8"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
          <div className={styles.notePopoverBody}>
            {notePopover.html !== '' ? (
              <div
                className={styles.notePopoverRich}
                dangerouslySetInnerHTML={{ __html: notePopover.html }}
              />
            ) : (
              <p>{notePopover.text}</p>
            )}
          </div>
          <div className={styles.notePopoverFooter}>
            {(notePopover.prevNoteId !== null || notePopover.nextNoteId !== null) && (
              <div className={styles.notePopoverFooterNav}>
                <button
                  type="button"
                  className={`${styles.button} ${styles.buttonSecondary} ${styles.notePopoverNavButton}`}
                  aria-label="Previous footnote"
                  disabled={notePopover.prevNoteId === null}
                  onClick={() => stepNotePopover('prev')}
                >
                  ‹ Previous
                </button>
                <button
                  type="button"
                  className={`${styles.button} ${styles.buttonSecondary} ${styles.notePopoverNavButton}`}
                  aria-label="Next footnote"
                  disabled={notePopover.nextNoteId === null}
                  onClick={() => stepNotePopover('next')}
                >
                  Next ›
                </button>
              </div>
            )}
            <div className={styles.notePopoverFooterActions}>
              <button
                type="button"
                className={`${styles.button} ${styles.buttonSecondary}`}
                aria-label="Copy footnote"
                onClick={() => copyNotePopoverText()}
              >
                {noteCopyState === 'copied' ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                className={styles.button}
                onClick={() => jumpToNote(notePopover.noteId)}
              >
                Jump to note
              </button>
            </div>
          </div>
        </div>
      )}

      {annPopover !== null && activeAnnotation !== null && (
        <div
          ref={annPopoverRef}
          className={`${styles.notePopover} ${styles.annPopover} no-print`}
          role="dialog"
          aria-label={activeAnnotation.note !== '' ? 'Note' : 'Highlight'}
          data-testid="annotation-popover"
          tabIndex={-1}
          onKeyDown={(event) => trapFocusKeyDown(annPopoverRef.current, event)}
          style={{
            top: annPopover.top,
            left: annPopover.left,
            width: annPopover.width,
            maxHeight: ANNOTATION_POPOVER_MAX_HEIGHT_PX,
          }}
        >
          <div className={styles.notePopoverHeader}>
            <h2 className={styles.annPopoverTitle}>
              <span
                className={styles.annColorDot}
                data-annotation-color={activeAnnotation.color}
                aria-hidden="true"
              />
              {activeAnnotation.note !== '' ? 'Note' : 'Highlight'}
              {activeAnnotation.reaction !== undefined && (
                <span className={styles.annReactionBadge} aria-label={`Reaction ${activeAnnotation.reaction}`}>
                  {activeAnnotation.reaction}
                </span>
              )}
            </h2>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label="Close highlight"
              onClick={() => closeAnnotationPopover(true)}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <div className={styles.annPopoverBody}>
            <blockquote className={styles.annPopoverQuote} data-testid="annotation-popover-quote">
              {activeAnnotation.quote}
            </blockquote>
            <textarea
              className={styles.annPopoverTextarea}
              aria-label="Highlight note"
              placeholder="Comment or note…"
              rows={2}
              value={annPopNote}
              onChange={(event) => setAnnPopNote(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  saveActiveAnnotationNote();
                }
              }}
            />
          </div>
          <div className={styles.annPopoverFooter}>
            <div className={styles.annSwatches} role="group" aria-label="Highlight color">
              {ANNOTATION_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={styles.annSwatch}
                  data-annotation-color={c.id}
                  aria-label={c.label}
                  aria-pressed={activeAnnotation.color === c.id}
                  onClick={() => recolorActiveAnnotation(c.id)}
                />
              ))}
            </div>
            <div className={styles.annFormActions}>
              <button
                type="button"
                className={styles.annActionButton}
                aria-label="Copy highlighted text"
                onClick={copyActiveAnnotationQuote}
              >
                {annPopCopyState === 'copied' ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                className={`${styles.annActionButton} ${styles.annDeleteButton}`}
                aria-label="Delete highlight"
                onClick={deleteActiveAnnotation}
              >
                Delete
              </button>
              {annPopNote.trim() !== activeAnnotation.note ? (
                <button
                  type="button"
                  className={`${styles.annActionButton} ${styles.annPrimaryButton}`}
                  aria-label="Save note"
                  onClick={saveActiveAnnotationNote}
                >
                  Save
                </button>
              ) : (
                <button
                  type="button"
                  className={`${styles.annActionButton} ${styles.annCancelButton}`}
                  onClick={() => closeAnnotationPopover(true)}
                >
                  Done
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {mathPopover !== null && (
        <div
          ref={mathPopoverRef}
          className={`${styles.notePopover} no-print`}
          role="dialog"
          aria-label="Equation actions"
          data-testid="math-copy-popover"
          tabIndex={-1}
          onKeyDown={(event) => trapFocusKeyDown(mathPopoverRef.current, event)}
          style={{
            top: mathPopover.top,
            left: mathPopover.left,
            width: mathPopover.width,
          }}
        >
          <div className={styles.notePopoverHeader}>
            <h2 className={styles.notePopoverTitle}>{mathPopover.title}</h2>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label="Close"
              onClick={() => closeMathPopover(true)}
            >
              ×
            </button>
          </div>
          <div className={styles.mathPopoverActions}>
            <button type="button" className={styles.button} onClick={() => copyMathAction('mathml')}>
              Copy MathML
            </button>
            <button
              type="button"
              className={styles.button}
              data-testid="equation-copy-latex"
              onClick={() => copyMathAction('latex')}
            >
              Copy LaTeX
            </button>
            <button type="button" className={styles.button} onClick={() => copyMathAction('text')}>
              Copy Plain Text
            </button>
            <button type="button" className={styles.button} onClick={() => copyMathAction('link')}>
              Copy Link
            </button>
          </div>
          <span className={styles.mathPopoverStatus} aria-live="polite">
            {mathCopyStatus}
          </span>
        </div>
      )}

      {flowDoc !== null && compareOpen && (
        <CompareDialog
          open={compareOpen}
          baseDoc={flowDoc}
          baseDocName={title}
          onClose={() => setCompareOpen(false)}
        />
      )}

      <dialog
        ref={shortcutsDialogRef}
        className={styles.shortcutsDialog}
        aria-labelledby={shortcutsDialogTitleId}
        data-testid="shortcuts-dialog"
        onClick={handleShortcutsDialogClick}
        onCancel={handleShortcutsDialogCancel}
      >
        <div className={styles.shortcutsDialogInner}>
          <header className={styles.shortcutsDialogHeader}>
            <h2 id={shortcutsDialogTitleId} className={styles.shortcutsDialogTitle}>
              Keyboard shortcuts
            </h2>
            <button
              type="button"
              className={`${styles.button} ${styles.shortcutsCloseIcon}`}
              aria-label="Close keyboard shortcuts"
              onClick={() => setShortcutsOpen(false)}
            >
              ×
            </button>
          </header>

          <div className={styles.shortcutsBody}>
            <section className={styles.shortcutsGroup} aria-labelledby="shortcuts-group-view">
              <h3 id="shortcuts-group-view" className={styles.shortcutsGroupHeading}>
                Navigation &amp; view
              </h3>
              <dl className={styles.shortcutsLedger}>
                <div className={styles.shortcutsRow}>
                  <dt>Find in document</dt>
                  <dd>
                    <span className={styles.shortcutsCombo}>
                      <kbd>Ctrl</kbd>
                      <span className={styles.shortcutsSep}>/</span>
                      <kbd>Cmd</kbd>
                      <span className={styles.shortcutsSep}>+</span>
                      <kbd>F</kbd>
                    </span>
                    <span className={styles.shortcutsOr}>or</span>
                    <kbd>/</kbd>
                  </dd>
                </div>
                {!isPresentation && (
                  <>
                    <div className={styles.shortcutsRow}>
                      <dt>Pages view</dt>
                      <dd>
                        <kbd>1</kbd>
                      </dd>
                    </div>
                    <div className={styles.shortcutsRow}>
                      <dt>Reader view</dt>
                      <dd>
                        <kbd>2</kbd>
                      </dd>
                    </div>
                  </>
                )}
                {isPresentation && (
                  <div className={styles.shortcutsRow}>
                    <dt>Previous / next slide</dt>
                    <dd>
                      <span className={styles.shortcutsCombo}>
                        <kbd>←</kbd>
                        <kbd>→</kbd>
                      </span>
                      <span className={styles.shortcutsOr}>or</span>
                      <span className={styles.shortcutsCombo}>
                        <kbd>PgUp</kbd>
                        <kbd>PgDn</kbd>
                      </span>
                    </dd>
                  </div>
                )}
                <div className={styles.shortcutsRow}>
                  <dt>Zoom in / out</dt>
                  <dd>
                    <span className={styles.shortcutsCombo}>
                      <kbd>+</kbd>
                      <kbd>−</kbd>
                    </span>
                  </dd>
                </div>
                <div className={styles.shortcutsRow}>
                  <dt>Reset zoom to 100%</dt>
                  <dd>
                    <kbd>0</kbd>
                  </dd>
                </div>
              </dl>
            </section>

            <section className={styles.shortcutsGroup} aria-labelledby="shortcuts-group-workspace">
              <h3 id="shortcuts-group-workspace" className={styles.shortcutsGroupHeading}>
                Workspace
              </h3>
              <dl className={styles.shortcutsLedger}>
                {docHasMarkup && (
                  <div className={styles.shortcutsRow}>
                    <dt>Tracked changes &amp; comments</dt>
                    <dd>
                      <kbd>M</kbd>
                    </dd>
                  </div>
                )}
                <div className={styles.shortcutsRow}>
                  <dt>Document inspector</dt>
                  <dd>
                    <kbd>I</kbd>
                  </dd>
                </div>
                <div className={styles.shortcutsRow}>
                  <dt>Keyboard shortcuts</dt>
                  <dd>
                    <kbd>?</kbd>
                  </dd>
                </div>
                <div className={styles.shortcutsRow}>
                  <dt>Close panel or dialog</dt>
                  <dd>
                    <kbd>Esc</kbd>
                  </dd>
                </div>
              </dl>
            </section>
          </div>

          <footer className={styles.shortcutsDialogFooter}>
            <button
              type="button"
              className={`${styles.button} ${styles.shortcutsDoneButton}`}
              onClick={() => setShortcutsOpen(false)}
            >
              Done
            </button>
          </footer>
        </div>
      </dialog>

      {presentationOpen && isPresentation && doc.slides.length > 0 && (
        <div
          ref={presentationOverlayRef}
          className={`${styles.presentationOverlay} no-print`}
          role="dialog"
          aria-modal="true"
          aria-label="Presentation mode"
          data-testid="presentation-overlay"
          tabIndex={-1}
          onKeyDown={(event) => trapFocusKeyDown(presentationOverlayRef.current, event)}
          onTouchStart={handlePresentationTouchStart}
          onTouchEnd={(event) => handlePresentationTouchEnd(event, true)}
        >
          <div className={styles.presentationSlideRegion}>
            <div
              ref={presentationHostRef}
              className={styles.presentationSlideHost}
              onClick={handleSlideJump}
              onKeyDown={handleSlideJump}
            />
          </div>
          {presentationNotesOpen && (
            <aside
              className={styles.presentationNotesDrawer}
              aria-label="Speaker notes"
              data-testid="presenter-notes-panel"
            >
              <h2 className={styles.presentationNotesTitle}>Speaker notes</h2>
              <p>{activeSlideHasSpeakerNotes ? activeSlideSpeakerNotesText : 'No speaker notes for this slide.'}</p>
              <p className={styles.presentationNextPreview} data-testid="presenter-next-slide">
                <span>Next: </span>
                {nextSlideInSequence === undefined
                  ? 'End of show'
                  : nextSlideInSequence.title ?? `Slide ${(sequence[sequencePos + 1] ?? 0) + 1}`}
              </p>
            </aside>
          )}
          <div className={styles.presentationBar} role="toolbar" aria-label="Presentation controls">
            <button
              type="button"
              className={styles.button}
              disabled={!(doc.showSettings?.loop === true && sequence.length > 1) && sequencePos <= 0 && buildStep <= 0}
              onClick={() => stepPlayback(-1, true)}
            >
              Previous
            </button>
            <span className={styles.slideCounter} aria-live="polite">
              Slide {sequencePos + 1} of {sequence.length}
            </span>
            {activeBuildGroups.length > 0 && (
              <span className={styles.stepBadge} data-testid="build-step-badge">
                Step {buildStep}/{activeBuildGroups.length}
              </span>
            )}
            <button
              type="button"
              className={styles.button}
              disabled={
                !(doc.showSettings?.loop === true && sequence.length > 1) &&
                sequencePos >= sequence.length - 1 &&
                buildStep >= activeBuildGroups.length
              }
              onClick={() => stepPlayback(1, true)}
            >
              Next
            </button>
            <button
              type="button"
              className={styles.button}
              data-testid="presenter-notes-toggle"
              aria-pressed={presentationNotesOpen}
              onClick={() => setPresentationNotesOpen((open) => !open)}
            >
              Notes
            </button>
            <button type="button" className={styles.button} onClick={() => exitPresentation()}>
              Exit Presentation
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
