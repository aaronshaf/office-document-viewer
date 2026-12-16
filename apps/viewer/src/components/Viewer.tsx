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
  buildFontPlan,
  exportAccessibleEpub,
  exportSelfContainedHtml,
  mountDocument,
  renderAccessibleHtmlDocument,
  type AccessibleExportLabels,
  type OutlineItem,
  type RenderMode,
  type RenderOptions,
} from '@office-document-viewer/renderer';
import styles from '../App.module.css';
import viewerStyles from './Viewer.module.css';
import { focusFirstFocusable, preferredScrollBehavior, trapFocusKeyDown } from '../lib/a11y';
import {
  findNextStructuralTarget,
  resolveReaderNavKey,
  type ReaderNavKind,
  type ReaderNavMessages,
} from '../lib/readerNav';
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
import {
  exportAnnotationsAsMarkdown,
  exportAnnotationsAsW3cJson,
  looksLikeW3cAnnotations,
  parseW3cAnnotations,
} from '../lib/annotationsExport';
import {
  attachInteractivePdfForms,
  clearPdfFormValues,
  exportPdfFormValuesJson,
  hasFillablePdfFields,
  loadPdfFormValues,
  savePdfFormValues,
  type PdfFormValues,
} from '../lib/pdfForms';
import { clearHighlights, findMatches, paintHighlights } from '../lib/find';
import { extractCleanDocumentCopy } from '../lib/documentCopy';
import { documentToMarkdown, semanticHtmlToMarkdown } from '../lib/documentMarkdown';
import { registerViewerWebMcpTools } from '../lib/webMcp';
import { FormatIcon } from './FormatIcon';
import {
  expandPdfSelectionToParagraph,
  expandPdfSelectionToWord,
  extractIntelligentPdfSelection,
  type IntelligentPdfSelection,
} from '../lib/pdfSelection';
import { buildPdfOutline, pdfPageDomId, type PdfOutlineEntry } from '../lib/outline';
import {
  isContainerTarget,
  locateStructureNode,
  structureScrollTarget,
  type StructureNode,
} from '../lib/structureTree';
import type { ReadingItem } from '../lib/readAloud';
import {
  ReadAloudStrip,
  StructureView,
  useReadAloud,
  type StructureJumpOptions,
} from './StructureView';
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
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { UseDisplayPreferences } from '../lib/theme';
import { ThemeSegmented } from './ThemeSegmented';
import { LanguageSelector } from './LanguageSelector';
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

/** A user reaction with no written comment: it lives as a margin pill, not as a Comments card. */
function isReactionOnlyAnnotation(annotation: ReaderAnnotation): boolean {
  return (
    annotation.reaction !== undefined && annotation.reaction !== '' && annotation.note.trim() === ''
  );
}

/** Margin pill for one emoji reaction, grouping identical emoji that sit close together. */
interface MarginReactionPill {
  readonly key: string;
  readonly emoji: string;
  readonly count: number;
  readonly ids: readonly string[];
  readonly noteIds: readonly string[];
  readonly hasNote: boolean;
  readonly label: string;
  readonly top: number;
  readonly left: number;
}

interface MarginNoteItem {
  readonly id: string;
  readonly color: AnnotationColor;
  readonly note: string;
  readonly top: number;
  readonly left: number;
}

const MARGIN_PILL_HEIGHT_PX = 26;
const MARGIN_PILL_GAP_PX = 6;
const MARGIN_PILL_GROUP_PX = 14;
const MARGIN_PILL_MIN_GUTTER_PX = 56;
const PAGE_SURFACE_SELECTOR = '.odv-page, .odv-pdf-page, .odv-page-sheet, .odv-slide, .odv-mode-reflow';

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

function xrefTargetLabel(target: HTMLElement, t: Translate): string {
  const tag = target.tagName;
  if (/^H[1-6]$/.test(tag)) {
    return t('viewer.xref.section');
  }
  if (target.classList.contains('odv-math') || target.querySelector('math') !== null) {
    return t('viewer.xref.equation');
  }
  if (target instanceof HTMLTableElement || target.classList.contains('odv-table')) {
    return t('viewer.xref.table');
  }
  if (target.classList.contains('odv-chart')) {
    return t('viewer.xref.figure');
  }
  if (target instanceof HTMLImageElement || target.classList.contains('odv-image')) {
    return t('viewer.xref.figure');
  }
  if (target.classList.contains('odv-bookmark')) {
    return t('viewer.xref.bookmark');
  }
  return t('viewer.xref.bookmark');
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

function resolveXrefTarget(stage: HTMLElement, hashId: string, t: Translate): { label: string; snippet: string } | null {
  const target = stage.querySelector<HTMLElement>(`#${CSS.escape(hashId)}`);
  if (!target) {
    return null;
  }
  const snippet = snippetForXrefTarget(target);
  if (snippet === '') {
    return null;
  }
  return { label: xrefTargetLabel(target, t), snippet };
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

function notePopoverTitleFor(kind: NoteKind, index: number, total: number, t: Translate): string {
  const noun = noteNoun(kind, t);
  if (total <= 1) {
    return t('viewer.notes.numbered', { noun, n: 1 });
  }
  return t('viewer.notes.ofTotal', { noun, n: index + 1, total });
}

function noteNoun(kind: NoteKind, t: Translate): string {
  return kind === 'endnote' ? t('viewer.notes.endnote') : t('viewer.notes.footnote');
}

function buildNotePopoverFields(
  stage: HTMLElement,
  noteId: string,
  kind: NoteKind,
  footnotes: FlowDocumentIR['footnotes'],
  content: RenderedNoteContent,
  t: Translate,
): Pick<NotePopover, 'noteId' | 'title' | 'text' | 'html' | 'prevNoteId' | 'nextNoteId'> {
  const ordered = collectRenderedNoteIds(stage, kind, footnotes);
  if (ordered.length === 0) {
    const entry = footnotes[noteId];
    const siblings = Object.values(footnotes).filter((note) => note.kind === kind);
    const ordinal =
      entry === undefined ? 0 : siblings.findIndex((note) => note.id === entry.id) + 1;
    const noun = noteNoun(kind, t);
    const title =
      siblings.length > 1 && ordinal > 0
        ? t('viewer.notes.ofTotal', { noun, n: ordinal, total: siblings.length })
        : ordinal > 0
          ? t('viewer.notes.numbered', { noun, n: ordinal })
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
      ? notePopoverTitleFor(kind, index, ordered.length, t)
      : notePopoverTitleFor(kind, resolvedIndex, ordered.length, t);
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
const EMPTY_PDF_FORM_VALUES: PdfFormValues = Object.freeze({}) as PdfFormValues;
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

function downloadBlobFile(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadTextFile(filename: string, text: string, type: string): void {
  downloadBlobFile(filename, new Blob([text], { type }));
}

const READER_NAV_KINDS: readonly ReaderNavKind[] = ['heading', 'table', 'footnote', 'figure', 'math'];

/** Builds the Reader-navigation announcement templates from the active locale. */
function readerNavMessages(t: (key: string) => string): ReaderNavMessages {
  const entries = READER_NAV_KINDS.map((kind) => [
    kind,
    {
      found: t(`viewer.readerNav.${kind}.found`),
      foundText: t(`viewer.readerNav.${kind}.foundText`),
      none: t(`viewer.readerNav.${kind}.none`),
      noNext: t(`viewer.readerNav.${kind}.noNext`),
      noPrev: t(`viewer.readerNav.${kind}.noPrev`),
    },
  ]);
  return Object.fromEntries(entries) as ReaderNavMessages;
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

type Translate = TFunction;

const ANNOTATION_COLOR_KEYS: Record<AnnotationColor, string> = {
  amber: 'viewer.colors.amber',
  sage: 'viewer.colors.sage',
  rose: 'viewer.colors.rose',
  sky: 'viewer.colors.sky',
};

const DOCUMENT_MENUS: readonly { readonly id: DocumentMenuId; readonly labelKey: string }[] = [
  { id: 'file', labelKey: 'viewer.menu.file' },
  { id: 'view', labelKey: 'viewer.menu.view' },
  { id: 'tools', labelKey: 'viewer.menu.tools' },
  { id: 'help', labelKey: 'viewer.menu.help' },
];

/** Visual state mirrored into the URL (`mode`, `zoom`, `page`, `slide`, `pos`) so links restore the same view. */
export interface ViewerUrlViewState {
  readonly mode?: 'page-sheet' | 'paginated' | 'reflow' | 'structure';
  readonly zoom?: number | 'fit';
  readonly page?: number;
  readonly slide?: number;
  readonly pos?: number;
}

/** Latest visual state, read by the debounced URL sync without re-running effects on every scroll frame. */
interface ViewStateSnapshot {
  readonly isPresentation: boolean;
  readonly structureOpen: boolean;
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
  if (snapshot.structureOpen) {
    // Structure has no zoom or scroll of its own; keep the slide so returning to Slides restores it.
    return snapshot.isPresentation
      ? { mode: 'structure', slide: snapshot.activeSlideIndex + 1 }
      : { mode: 'structure' };
  }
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

/** Frames to wait for a Structure jump target to mount (the document remounts when the render mode changes). */
const STRUCTURE_JUMP_MAX_FRAMES = 60;

/** Milliseconds a Structure jump keeps its highlight. */
const STRUCTURE_JUMP_HIGHLIGHT_MS = 2400;

/** Split View is a desktop-only layout. */
const SPLIT_VIEW_MIN_WIDTH_PX = 960;
const SPLIT_PANE_DEFAULT_PX = 360;
const SPLIT_PANE_MIN_PX = 320;
const SPLIT_PANE_MAX_PX = 520;

/** A Structure jump waiting for the stage to show the document. */
interface PendingStructureJump {
  readonly node: StructureNode;
  readonly focus: boolean;
  /** Presentations: the slide has been requested; the element is resolved on later frames. */
  slideRequested: boolean;
}

function slideNumberOf(node: StructureNode): number | null {
  if (node.slideNumber !== undefined) {
    return node.slideNumber;
  }
  const match = /^slide-(\d+)$/.exec(node.targetId ?? '');
  return match === null ? null : Number(match[1]);
}

const NATIVELY_FOCUSABLE = 'a[href],button,input,select,textarea,summary,[tabindex]';

/** Focuses a rendered element, making it programmatically focusable first when it is not. */
function focusRenderedElement(el: HTMLElement): void {
  if (!el.matches(NATIVELY_FOCUSABLE)) {
    el.setAttribute('tabindex', '-1');
  }
  el.focus({ preventScroll: true });
}

function matchesWideViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia(`(min-width: ${SPLIT_VIEW_MIN_WIDTH_PX}px)`).matches;
}

/**
 * Shared width for the Pages · Reader · Structure segments, so selecting a different segment (which changes
 * the label weight) never reflows the toolbar.
 */
const SEGMENT_BUTTON_STYLE = { minWidth: '6.5rem' } as const;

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
  const { t, i18n } = useTranslation();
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
  const fontSubstitutions = useMemo(() => {
    return buildFontPlan(doc)
      .filter((entry) => entry.source !== 'embedded-odttf' && entry.twinName !== undefined)
      .sort((a, b) => a.requestedName.localeCompare(b.requestedName));
  }, [doc]);
  const integrityLabel =
    integrity.grade === 'verified'
      ? t('viewer.integrity.verified')
      : integrity.grade === 'advisory'
        ? t('viewer.integrity.advisory')
        : t('viewer.integrity.degraded');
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
  // Structure is a third view over the same document: the stage stays mounted but hidden, so Pages and
  // Slides keep their scroll position and the document is not re-parsed when switching back.
  const [structureOpen, setStructureOpen] = useState<boolean>(
    () => initialViewState?.mode === 'structure',
  );
  const pendingStructureJumpRef = useRef<PendingStructureJump | null>(null);
  const [structureJumpTick, setStructureJumpTick] = useState(0);
  const structureJumpHighlightRef = useRef<{ el: HTMLElement; timer: number } | null>(null);
  // Split View: Structure beside the live Pages / Reader / Slides stage (desktop only).
  const [splitOpen, setSplitOpen] = useState(false);
  const [canSplit, setCanSplit] = useState<boolean>(() => matchesWideViewport());
  const [splitWidth, setSplitWidth] = useState(SPLIT_PANE_DEFAULT_PX);
  const [splitDragging, setSplitDragging] = useState(false);
  const splitActive = splitOpen && canSplit && !structureOpen;
  const splitActiveRef = useRef(false);
  splitActiveRef.current = splitActive;
  const structureOpenRef = useRef(structureOpen);
  structureOpenRef.current = structureOpen;
  const spokenHighlightRef = useRef<HTMLElement | null>(null);
  // Last element Read Aloud landed on: keeps repeated identical paragraphs in document order.
  const spokenAfterRef = useRef<Element | null>(null);
  const highlightSpokenRef = useRef<(item: ReadingItem | null) => void>(() => undefined);
  const readAloud = useReadAloud(doc, title, (item) => highlightSpokenRef.current(item));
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
  const [isPointerSelecting, setIsPointerSelecting] = useState(false);
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const addReactionButtonRef = useRef<HTMLButtonElement>(null);
  const [marginItems, setMarginItems] = useState<readonly MarginNoteItem[]>([]);
  const [reactionPills, setReactionPills] = useState<readonly MarginReactionPill[]>([]);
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
  const [pdfFormState, setPdfFormState] = useState<{ readonly key: string; readonly values: PdfFormValues }>(
    () => ({ key: docKey, values: doc.kind === 'pdf' ? loadPdfFormValues(docKey) : {} }),
  );
  // Values always belong to the current document fingerprint; a stale state from the previous document is ignored.
  const pdfFormValues: PdfFormValues = pdfFormState.key === docKey ? pdfFormState.values : EMPTY_PDF_FORM_VALUES;
  const pdfFormValuesRef = useRef<PdfFormValues>(pdfFormValues);
  pdfFormValuesRef.current = pdfFormValues;
  const setPdfFormValues = useCallback(
    (next: PdfFormValues): void => {
      setPdfFormState({ key: docKey, values: next });
      savePdfFormValues(docKey, next);
    },
    [docKey],
  );
  const [formResetTick, setFormResetTick] = useState(0);
  const [xfaNoticeState, setXfaNoticeState] = useState<string | null>(null);
  // Dismissal is per document: a different fingerprint shows the notice again.
  const xfaNoticeDismissed = xfaNoticeState === docKey;
  const setXfaNoticeDismissed = useCallback((dismissed: boolean) => setXfaNoticeState(dismissed ? docKey : null), [docKey]);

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
          a.lockedBySignature !== true &&
          a.hidden !== true &&
          a.noView !== true &&
          (a.fieldType === 'text' ||
            a.fieldType === 'checkbox' ||
            a.fieldType === 'radio' ||
            a.fieldType === 'choice'),
      ),
    );
  }, [doc, rawPdfBytes]);
  const hasFillablePdf = useMemo(() => doc.kind === 'pdf' && hasFillablePdfFields(doc), [doc]);
  const pdfOutline = useMemo(() => (doc.kind === 'pdf' ? buildPdfOutline(doc) : []), [doc]);
  const supportsNotesPanel = flowDoc !== null || isPdf;
  const commentThreads = useMemo(() => groupCommentThreads(flowDoc?.comments), [flowDoc]);
  // The Comments panel holds author comments and highlights/notes only. Footnotes and endnotes stay in the
  // page itself, and pure emoji reactions live as margin pills.
  const documentComments = commentThreads.roots;
  const visibleCommentAnnotations = useMemo(
    () => readerAnnotations.filter((annotation) => !isReactionOnlyAnnotation(annotation)),
    [readerAnnotations],
  );
  const totalNotesCount = documentComments.length + visibleCommentAnnotations.length;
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
    setStructureOpen(false);
    setMode(nextMode);
    if (isMobileViewport()) {
      setFitToWidth(nextMode !== 'reflow');
    }
    announceViewer(nextMode === 'reflow' ? t('viewer.announce.readerView') : t('viewer.announce.pagesView'));
  }, [announceViewer, t]);

  const selectStructureView = useCallback(() => {
    setStructureOpen(true);
    announceViewer(t('viewer.announce.structureView'));
  }, [announceViewer, t]);

  /**
   * Structure → document. Pages is the target for flow and fixed-page documents (both have page or anchor
   * targets); presentations return to Slides. The actual scroll runs after the stage is visible (see the
   * pending-jump effect), because the stage is hidden while Structure is open.
   */
  const jumpToStructureNode = useCallback(
    (node: StructureNode, options?: StructureJumpOptions) => {
      pendingStructureJumpRef.current = {
        node,
        focus: options?.focus ?? true,
        slideRequested: false,
      };
      setStructureJumpTick((tick) => tick + 1);
      if (splitActiveRef.current) {
        // Split View: the live stage is already visible in its current mode; just scroll and highlight.
        return;
      }
      if (isPresentation) {
        setStructureOpen(false);
      } else if (options?.target === 'pages') {
        selectRenderMode(pagesMode);
      } else if (options?.target === 'reader') {
        selectRenderMode('reflow');
      } else {
        // No explicit target: return to whichever reading mode the stage was last in.
        selectRenderMode(mode);
      }
    },
    [isPresentation, mode, pagesMode, selectRenderMode],
  );

  const toggleSplitView = useCallback(() => {
    if (!canSplit) {
      return;
    }
    if (structureOpen) {
      // Moving Structure into the side pane: bring the document stage back next to it.
      setStructureOpen(false);
      setSplitOpen(true);
      announceViewer(t('viewer.announce.splitViewOn'));
      return;
    }
    setSplitOpen((open) => {
      announceViewer(open ? t('viewer.announce.splitViewOff') : t('viewer.announce.splitViewOn'));
      return !open;
    });
  }, [announceViewer, canSplit, structureOpen, t]);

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
  }, [doc]);

  // Restore the session-persisted form values that belong to the current PDF fingerprint.
  useEffect(() => {
    setPdfFormState((previous) =>
      previous.key === docKey
        ? previous
        : { key: docKey, values: doc.kind === 'pdf' ? loadPdfFormValues(docKey) : {} },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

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

  // Suppress the floating margin selection pill while a pointer drag-selection is in progress
  // so it only appears once the user releases the mouse/pointer and finalizes their selection.
  useEffect(() => {
    if (isMobile) return undefined;
    const stage = stageRef.current;
    if (!stage) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      setIsPointerSelecting(true);
      setMarginSelectionPos(null);
    };
    const onPointerEnd = () => {
      setIsPointerSelecting(false);
    };
    stage.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);
    window.addEventListener('blur', onPointerEnd);
    return () => {
      stage.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      window.removeEventListener('blur', onPointerEnd);
    };
  }, [isMobile, doc, mode]);

  // Position the quiet 2-icon right-margin pill beside the active selection on desktop.
  useEffect(() => {
    if (isMobile || isPointerSelecting || selectionStats === null || (flowDoc === null && !isPdf)) {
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
  }, [isMobile, isPointerSelecting, selectionStats, flowDoc, isPdf, reactionPickerOpen, zoom, mode, outlineOpen, commentsOpen, inspectorOpen]);

  // Position quiet right-margin note cards in workspace scroll coordinates (position: absolute
  // inside .workspace) so they scroll at native compositor frame rate with zero lag.
  useEffect(() => {
    const visible = readerAnnotations.filter((ann) => ann.note.trim() !== '');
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
      const scrollTop = workspace.scrollTop;
      const scrollLeft = workspace.scrollLeft;
      const contentRight = Math.max(workspace.clientWidth, workspace.scrollWidth);
      const next: MarginNoteItem[] = [];
      let lastBottom = -Infinity;
      for (const ann of visible) {
        const range = annotationRangesRef.current.get(ann.id);
        if (range === undefined) continue;
        const rect = range.getBoundingClientRect();
        if (rect.height <= 0) continue;
        const anchorEl =
          range.commonAncestorContainer instanceof Element
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement;
        const pageEl =
          anchorEl?.closest('.odv-page, .odv-pdf-page, .odv-page-sheet') ?? stage;
        const pageRect = pageEl.getBoundingClientRect();
        const rawLeft = pageRect.right - wsRect.left + scrollLeft + 16;
        const gutter = contentRight - rawLeft;
        const hasNote = ann.note.trim() !== '';
        if (hasNote && gutter >= 224) {
          const docTop = rect.top - wsRect.top + scrollTop;
          const top = Math.max(8, Math.max(docTop - 4, lastBottom + 8));
          lastBottom = top + 72;
          next.push({
            id: ann.id,
            color: ann.color,
            note: ann.note.trim(),
            top,
            left: rawLeft,
          });
        }
      }
      setMarginItems(next);
    };
    const raf = requestAnimationFrame(reposition);
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => reposition());
    observer?.observe(workspace);
    if (stage !== workspace) observer?.observe(stage);
    window.addEventListener('resize', reposition, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener('resize', reposition);
    };
  }, [isMobile, showAnnotations, commentsOpen, inspectorOpen, readerAnnotations, zoom, mode, outlineOpen]);

  // Right-margin emoji pills (e.g. "😄 1") sit in workspace scroll coordinates (position: absolute
  // inside .workspace) so scrolling stays 100% locked to the reacted line with zero lag.
  // Identical emoji close together merge into one pill; pills never overlap.
  useEffect(() => {
    const reacted = readerAnnotations.filter(
      (ann) => ann.reaction !== undefined && ann.reaction !== '',
    );
    if (isMobile || !showAnnotations || reacted.length === 0) {
      setReactionPills([]);
      return undefined;
    }
    const workspace = workspaceRef.current;
    const stage = stageRef.current;
    if (!workspace || !stage) {
      setReactionPills([]);
      return undefined;
    }
    const reposition = () => {
      const wsRect = workspace.getBoundingClientRect();
      const scrollTop = workspace.scrollTop;
      const scrollLeft = workspace.scrollLeft;
      const contentWidth = Math.max(workspace.clientWidth, workspace.scrollWidth);
      const points: { readonly ann: ReaderAnnotation; readonly top: number; readonly left: number }[] = [];
      for (const ann of reacted) {
        const range = annotationRangesRef.current.get(ann.id) ?? resolveAnnotationRange(stage, ann);
        if (range === null) continue;
        const rect = range.getBoundingClientRect();
        if (rect.height <= 0) continue;
        const anchorEl =
          range.commonAncestorContainer instanceof Element
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement;
        const pageRect = (anchorEl?.closest(PAGE_SURFACE_SELECTOR) ?? stage).getBoundingClientRect();
        const pageRight = pageRect.right - wsRect.left + scrollLeft;
        // Sit just outside the page; tuck inside its right edge when the margin is too narrow.
        let left = pageRight + 12;
        if (contentWidth - left < MARGIN_PILL_MIN_GUTTER_PX) {
          left = pageRight - MARGIN_PILL_MIN_GUTTER_PX;
        }
        left = Math.max(4, Math.min(left, contentWidth - MARGIN_PILL_MIN_GUTTER_PX));
        points.push({ ann, top: rect.top - wsRect.top + scrollTop, left });
      }
      points.sort((a, b) => a.top - b.top);
      const groups: { emoji: string; anns: ReaderAnnotation[]; top: number; left: number }[] = [];
      for (const point of points) {
        const emoji = point.ann.reaction ?? '';
        const group = groups.find(
          (g) => g.emoji === emoji && Math.abs(g.top - point.top) <= MARGIN_PILL_GROUP_PX,
        );
        if (group !== undefined) {
          group.anns.push(point.ann);
        } else {
          groups.push({ emoji, anns: [point.ann], top: point.top, left: point.left });
        }
      }
      const next: MarginReactionPill[] = [];
      let prevBottom = -Infinity;
      for (const group of groups) {
        const top = Math.max(group.top, prevBottom + MARGIN_PILL_GAP_PX);
        prevBottom = top + MARGIN_PILL_HEIGHT_PX;
        const noteIds = group.anns.filter((ann) => ann.note.trim() !== '').map((ann) => ann.id);
        const hasNote = noteIds.length > 0;
        const quote = truncateNoteLabel(group.anns[0]?.quote ?? '', 48);
        const count = group.anns.length;
        next.push({
          key: group.anns.map((ann) => ann.id).join(','),
          emoji: group.emoji,
          count,
          ids: group.anns.map((ann) => ann.id),
          noteIds,
          hasNote,
          label: t('viewer.reactions.pill', {
            emoji: group.emoji,
            n: count,
            quote,
            action: hasNote ? t('viewer.reactions.openComment') : t('viewer.reactions.clickToRemove'),
          }),
          top,
          left: group.left,
        });
      }
      setReactionPills(next);
    };
    const raf = requestAnimationFrame(reposition);
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => reposition());
    observer?.observe(workspace);
    if (stage !== workspace) observer?.observe(stage);
    window.addEventListener('resize', reposition, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener('resize', reposition);
    };
  }, [isMobile, showAnnotations, readerAnnotations, zoom, mode, doc, commentsOpen, inspectorOpen, outlineOpen, t]);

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

  /** Keyboard / context-menu copy yields clean plain text and theme-neutral HTML. */
  function handleStageCopy(event: ReactClipboardEvent<HTMLElement>): void {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    if (isPdf && mode !== 'reflow') {
      const smart = extractIntelligentPdfSelection(stage, window.getSelection(), doc.metadata.title ?? title);
      if (smart === null || smart.cleanText.trim() === '') {
        return;
      }
      event.preventDefault();
      event.clipboardData.setData('text/plain', smart.cleanText);
      event.clipboardData.setData('text/html', smart.cleanHtml);
      return;
    }
    const docCopy = extractCleanDocumentCopy(stage, window.getSelection());
    if (docCopy === null || docCopy.text === '') {
      return;
    }
    event.preventDefault();
    event.clipboardData.setData('text/plain', docCopy.text);
    event.clipboardData.setData('text/html', docCopy.html);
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
          ? t('viewer.render.failedWithReason', { message: error.message })
          : t('viewer.render.failed'),
      );
      return undefined;
    }
  }, [doc, mode, highContrast, renderTheme, dyslexiaMode, revisionMode, showMarkup, formResetTick, t]);

  // Keep PDF form edits synchronized with Viewer state and restore them across re-mounts (Reader ↔ Pages,
  // theme / display changes) and lazily hydrated pages. Radio groups stay exclusive in the stored values.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'pdf' || mode === 'reflow') {
      return undefined;
    }
    return attachInteractivePdfForms(stage, doc, pdfFormValuesRef.current, setPdfFormValues);
  }, [doc, mode, highContrast, renderTheme, dyslexiaMode, formResetTick, setPdfFormValues]);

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

  const computeDisplayMenuPlacement = useCallback(() => {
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
  }, []);

  const openDisplayMenu = useCallback(() => {
    computeDisplayMenuPlacement();
    setDisplayMenuOpen(true);
  }, [computeDisplayMenuPlacement]);

  const toggleDisplayMenu = useCallback(() => {
    setDisplayMenuOpen((open) => {
      if (!open) {
        computeDisplayMenuPlacement();
      }
      return !open;
    });
  }, [computeDisplayMenuPlacement]);

  // Display settings popover: anchored under the Display button, dismissed by outside click or Escape.
  useEffect(() => {
    if (!displayMenuOpen) {
      return undefined;
    }
    const focusId = requestAnimationFrame(() => {
      focusFirstFocusable(displayPopoverRef.current);
    });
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
    computeDisplayMenuPlacement();
    window.addEventListener('resize', computeDisplayMenuPlacement);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      cancelAnimationFrame(focusId);
      window.removeEventListener('resize', computeDisplayMenuPlacement);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [computeDisplayMenuPlacement, displayMenuOpen]);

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
        ?.focus({ preventScroll: true });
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
        ...buildNotePopoverFields(stage, noteId, kind, doc.footnotes, content, t),
        ...placePopover(link, bounds),
      });
    };
    stage.addEventListener('click', onClick);
    return () => {
      stage.removeEventListener('click', onClick);
    };
  }, [doc, t]);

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
      const resolved = resolveXrefTarget(stage, hashId, t);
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
  }, [doc, closeXrefPreview, t]);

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
            ...buildNotePopoverFields(stage, targetId, kind, doc.footnotes, content, t),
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
        title: math.dataset.odvEquationIndex
          ? t('viewer.math.equationTitle', { n: math.dataset.odvEquationIndex })
          : t('viewer.xref.equation'),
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
  }, [doc, t]);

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
      label = t('viewer.math.copiedMathML');
    } else if (kind === 'latex') {
      const mathElement = anchor.querySelector('math');
      payload = mathMlToLatex((mathElement?.outerHTML ?? anchor.innerHTML).trim());
      label = t('viewer.math.copiedLatex');
    } else if (kind === 'text') {
      payload = (anchor.getAttribute('aria-label') ?? anchor.textContent ?? '').trim();
      label = t('viewer.math.copiedText');
    } else {
      const url = new URL(window.location.href);
      url.hash = mathPopover.id;
      payload = url.toString();
      label = t('viewer.math.copiedLink');
      replaceLocationHash(mathPopover.id);
    }
    void copyTextToClipboard(payload).then((copied) => {
      setMathCopyStatus(copied ? label : t('viewer.copy.failed'));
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
    announceAnnotation(t('viewer.announce.highlightColor', { color: t(ANNOTATION_COLOR_KEYS[color]) }));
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
    announceAnnotation(t('viewer.announce.savedNote'));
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
      announceAnnotation(t('viewer.announce.couldNotHighlight'));
      return;
    }
    setShowAnnotations(true);
    commitAnnotations([...readerAnnotationsRef.current, buildAnnotation(anchor, color, '')]);
    selectionAnchorRef.current = null;
    setReactionPickerOpen(false);
    window.getSelection()?.removeAllRanges();
    announceAnnotation(t('viewer.announce.highlighted'));
  }

  function reactToSelection(emoji: string): void {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    const anchor = captureSelectionAnchor(stage, window.getSelection()) ?? selectionAnchorRef.current;
    if (anchor === null) {
      announceAnnotation(t('viewer.announce.couldNotReact'));
      return;
    }
    setShowAnnotations(true);
    commitAnnotations([...readerAnnotationsRef.current, buildAnnotation(anchor, 'amber', '', emoji)]);
    selectionAnchorRef.current = null;
    setReactionPickerOpen(false);
    window.getSelection()?.removeAllRanges();
    announceAnnotation(t('viewer.announce.addedReaction', { emoji }));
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
      announceAnnotation(t('viewer.announce.couldNotAnnotate'));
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
    announceAnnotation(t('viewer.announce.savedAnnotation'));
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
    announceAnnotation(t('viewer.announce.updatedAnnotation'));
  }

  function deleteAnnotation(id: string): void {
    commitAnnotations(readerAnnotationsRef.current.filter((item) => item.id !== id));
    if (editingAnnotationId === id) {
      setEditingAnnotationId(null);
    }
    announceAnnotation(t('viewer.announce.deletedAnnotation'));
  }

  /** A pill with a written comment opens that comment; a reaction-only pill removes its newest reaction. */
  function activateReactionPill(pill: MarginReactionPill): void {
    const commentId = pill.noteIds[0];
    if (commentId !== undefined) {
      openNotesPanel();
      requestAnimationFrame(() => {
        const card = document.querySelector<HTMLElement>(
          `[data-annotation-id="${CSS.escape(commentId)}"]`,
        );
        card?.scrollIntoView({ block: 'nearest', behavior: preferredScrollBehavior() });
        card?.focus({ preventScroll: true });
      });
      return;
    }
    const removeId = pill.ids[pill.ids.length - 1];
    if (removeId === undefined) {
      return;
    }
    commitAnnotations(readerAnnotationsRef.current.filter((item) => item.id !== removeId));
    announceAnnotation(t('viewer.announce.removedReaction', { emoji: pill.emoji }));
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
      announceAnnotation(t('viewer.announce.passageNotFound'));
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
    announceAnnotation(t('viewer.announce.exportedAnnotations'));
  }

  async function importAnnotations(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (file === undefined) {
      return;
    }
    try {
      const text = await file.text();
      if (looksLikeW3cAnnotations(text)) {
        const w3c = parseW3cAnnotations(text, docKey);
        if (!w3c.ok) {
          announceAnnotation(
            w3c.error === 'too-large' || w3c.error === 'too-many-items'
              ? t('viewer.announce.importTooLarge')
              : t('viewer.announce.importInvalid'),
          );
        } else {
          commitAnnotations(mergeAnnotations(readerAnnotationsRef.current, w3c.annotations));
          announceAnnotation(t('viewer.announce.imported', { count: w3c.annotations.length }));
        }
        return;
      }
      const parsed = parseAnnotationsJson(text);
      if (!parsed.ok) {
        announceAnnotation(parsed.error);
      } else {
        commitAnnotations(mergeAnnotations(readerAnnotationsRef.current, parsed.annotations));
        const count = parsed.annotations.length;
        announceAnnotation(t('viewer.announce.imported', { count }));
      }
    } catch {
      announceAnnotation(t('viewer.announce.couldNotRead'));
    } finally {
      input.value = '';
    }
  }

  /** 1-based page number per annotation (PDF pages / paginated sheets); empty in Reader mode. */
  function annotationPageMap(): ReadonlyMap<string, number> {
    const pages = new Map<string, number>();
    const stage = stageRef.current;
    if (stage === null || mode === 'reflow') {
      return pages;
    }
    const pageEls = Array.from(stage.querySelectorAll<HTMLElement>('.odv-pdf-page, .odv-page'));
    if (pageEls.length === 0) {
      return pages;
    }
    for (const ann of readerAnnotationsRef.current) {
      const range = resolveAnnotationRange(stage, ann);
      const node = range?.startContainer;
      const element = node instanceof Element ? node : (node?.parentElement ?? null);
      const index = pageEls.indexOf(element?.closest<HTMLElement>('.odv-pdf-page, .odv-page') ?? stage);
      if (index >= 0) {
        pages.set(ann.id, index + 1);
      }
    }
    return pages;
  }

  function exportAnnotationsW3c(): void {
    if (readerAnnotations.length === 0) {
      return;
    }
    downloadTextFile(
      `${annotationFileBase(title)}-annotations.w3c.json`,
      exportAnnotationsAsW3cJson(readerAnnotations, { fileName: title, title, pages: annotationPageMap() }),
      'application/ld+json;charset=utf-8',
    );
    announceAnnotation(t('viewer.announce.exportedAnnotationsW3c'));
  }

  function exportAnnotationsMarkdownFile(): void {
    if (readerAnnotations.length === 0) {
      return;
    }
    downloadTextFile(
      `${annotationFileBase(title)}-annotations.md`,
      exportAnnotationsAsMarkdown(readerAnnotations, title, { pages: annotationPageMap() }),
      'text/markdown;charset=utf-8',
    );
    announceAnnotation(t('viewer.announce.exportedAnnotationsMarkdown'));
  }

  function exportPdfFormData(): void {
    if (doc.kind !== 'pdf') {
      return;
    }
    downloadTextFile(
      `${annotationFileBase(title)}-form-data.json`,
      exportPdfFormValuesJson(doc, pdfFormValuesRef.current),
      'application/json',
    );
    announceViewer(t('viewer.announce.exportedFormData'));
  }

  async function copyAnnotationsMarkdown(): Promise<void> {
    if (readerAnnotations.length === 0) {
      return;
    }
    const copied = await copyTextToClipboard(formatAnnotationsMarkdown(title, readerAnnotations));
    announceAnnotation(copied ? t('viewer.announce.copiedNotes') : t('viewer.copy.failed'));
  }

  function renderColorChoice(
    groupName: string,
    value: AnnotationColor,
    onChange: (color: AnnotationColor) => void,
  ) {
    return (
      <div className={styles.annColorChoice} role="radiogroup" aria-label={t('viewer.annotations.highlightColor')}>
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
            <span className={styles.annColorLabel}>{t(ANNOTATION_COLOR_KEYS[c.id])}</span>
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
    const author = entry.author?.trim() || t('viewer.comments.unknownAuthor');
    const excerpt = truncateNoteLabel(entry.text.trim() || t('viewer.comments.emptyText'));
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
                {depth > 0 ? t('viewer.comments.reply') : t('viewer.comments.comment')} · {author}
                {entry.resolved === true && <span className={styles.resolvedPill}>{t('viewer.comments.resolved')}</span>}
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
    structureOpen,
    mode,
    fitToWidth,
    manualZoom,
    activeSlideIndex,
    pageCurrent: pageTelemetry?.current ?? null,
  };

  // Applies a Structure jump once the stage shows the document: scrolls the exact element into view,
  // optionally moves focus to it, and highlights it briefly. Retries for a few frames because a render-mode
  // change remounts the document; presentations first bring the slide into view. Works identically from the
  // full Structure view and from Split View (the stage is already visible there, so only the tick changes).
  useEffect(() => {
    if (structureOpen) {
      return undefined;
    }
    let frame = 0;
    let frames = 0;
    const land = (el: HTMLElement, focus: boolean): void => {
      const target = structureScrollTarget(el);
      target.scrollIntoView({ block: 'start', behavior: preferredScrollBehavior() });
      if (focus) {
        focusRenderedElement(target);
      }
      const previous = structureJumpHighlightRef.current;
      if (previous !== null) {
        window.clearTimeout(previous.timer);
        previous.el.removeAttribute('data-odv-structure-jump');
        structureJumpHighlightRef.current = null;
      }
      if (isContainerTarget(target)) {
        // Whole sections are scrolled to, never outlined.
        return;
      }
      target.setAttribute('data-odv-structure-jump', 'true');
      structureJumpHighlightRef.current = {
        el: target,
        timer: window.setTimeout(() => {
          target.removeAttribute('data-odv-structure-jump');
          if (structureJumpHighlightRef.current?.el === target) {
            structureJumpHighlightRef.current = null;
          }
        }, STRUCTURE_JUMP_HIGHLIGHT_MS),
      };
    };
    const attempt = () => {
      const pending = pendingStructureJumpRef.current;
      if (pending === null) {
        return;
      }
      const { node, focus } = pending;
      const stage = stageRef.current;
      if (stage !== null && stage.dataset.docLoaded === 'true') {
        if (isPresentation) {
          const slideNum = slideNumberOf(node);
          if (slideNum !== null && !pending.slideRequested) {
            // Let the slide switch render before resolving the element (single-slide view swaps the DOM).
            pending.slideRequested = true;
            jumpToSlide(slideNum - 1);
            frames += 1;
            frame = window.requestAnimationFrame(attempt);
            return;
          }
          const el = locateStructureNode(stage, node);
          if (el !== null) {
            pendingStructureJumpRef.current = null;
            land(el, focus);
            return;
          }
        } else {
          const el = locateStructureNode(stage, node);
          if (el !== null) {
            pendingStructureJumpRef.current = null;
            land(el, focus);
            return;
          }
        }
      }
      frames += 1;
      if (frames < STRUCTURE_JUMP_MAX_FRAMES) {
        frame = window.requestAnimationFrame(attempt);
      } else {
        pendingStructureJumpRef.current = null;
      }
    };
    frame = window.requestAnimationFrame(attempt);
    return () => window.cancelAnimationFrame(frame);
  }, [structureOpen, mode, doc, isPresentation, jumpToSlide, structureJumpTick]);

  useEffect(
    () => () => {
      const previous = structureJumpHighlightRef.current;
      if (previous !== null) {
        window.clearTimeout(previous.timer);
      }
    },
    [],
  );

  // Read Aloud ↔ document sync: the spoken element is outlined and kept in view (no focus move, so the screen
  // reader never competes with the narration). While Structure is full-screen the tree row carries the highlight.
  highlightSpokenRef.current = (item: ReadingItem | null) => {
    const previous = spokenHighlightRef.current;
    if (previous !== null) {
      previous.removeAttribute('data-odv-read-aloud');
      spokenHighlightRef.current = null;
    }
    const stage = stageRef.current;
    if (item === null) {
      spokenAfterRef.current = null;
    }
    if (item === null || stage === null || structureOpenRef.current) {
      return;
    }
    if (isPresentation) {
      const slideNum = slideNumberOf(item.node);
      if (slideNum !== null && slideNum - 1 !== activeSlideRef.current) {
        jumpToSlide(slideNum - 1);
      }
    }
    const resolve = (attemptsLeft: number): void => {
      const el = locateStructureNode(stage, item.node, spokenAfterRef.current);
      if (el === null) {
        if (attemptsLeft > 0) {
          window.requestAnimationFrame(() => resolve(attemptsLeft - 1));
        }
        return;
      }
      const target = structureScrollTarget(el);
      target.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
      if (isContainerTarget(target)) {
        return;
      }
      target.setAttribute('data-odv-read-aloud', 'true');
      spokenHighlightRef.current = target;
      spokenAfterRef.current = target;
    };
    resolve(isPresentation ? 20 : 0);
  };

  // Announce Read Aloud outcomes (finished / unsupported / error) politely when no strip is on screen.
  useEffect(() => {
    if (readAloud.status === null || structureOpen || splitActive) {
      return;
    }
    const key =
      readAloud.status === 'unsupported'
        ? 'structure.readAloud.unsupported'
        : readAloud.status === 'ended'
          ? 'structure.readAloud.ended'
          : readAloud.status === 'empty'
            ? 'structure.readAloud.empty'
            : 'structure.readAloud.error';
    announceViewer(t(key));
  }, [announceViewer, readAloud.status, splitActive, structureOpen, t]);

  // Split View needs a wide window; fall back to the full Structure / document views below 960px.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const query = window.matchMedia(`(min-width: ${SPLIT_VIEW_MIN_WIDTH_PX}px)`);
    const update = () => setCanSplit(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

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
  }, [mode, structureOpen, fitToWidth, manualZoom, activeSlideIndex, pageTelemetry?.current, scheduleViewSync]);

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

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'a'
      ) {
        const dialogTarget = event.target instanceof Element ? event.target : null;
        const inDialog =
          compareOpen ||
          presentationOpen ||
          shortcutsOpen ||
          dialogTarget?.closest('dialog') != null ||
          dialogTarget?.closest('[role="dialog"]') != null;
        if (!isEditable && !inDialog) {
          const stage = stageRef.current;
          const root = stage?.querySelector('.odv-root') ?? stage;
          const selection = window.getSelection();
          if (root !== null && root !== undefined && selection !== null) {
            const range = document.createRange();
            range.selectNodeContents(root);
            selection.removeAllRanges();
            selection.addRange(range);
            event.preventDefault();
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

        // Reader-mode structural navigation (h / t / f / g / m, Shift = backward). Only while the Reader stage is
        // on screen (not behind the full Structure view), never with Ctrl/Meta/Alt, and never while typing (all
        // guarded above). `M` / `Shift+M` therefore mean "next / previous equation" in Reader view and only
        // toggle tracked-changes markup in Pages view; the markup toggle stays in the View menu everywhere.
        if (mode === 'reflow' && doc.kind !== 'presentation' && !structureOpen) {
          const nav = resolveReaderNavKey(event);
          const surface = stageRef.current;
          if (nav !== null && surface !== null) {
            event.preventDefault();
            const root = surface.querySelector<HTMLElement>('.odv-root') ?? surface;
            // Anchor: the focused element inside the document (the previous jump target keeps focus), else the
            // caret / selection, else the viewport.
            const active = document.activeElement;
            let anchor: Element | null = null;
            if (active !== null && active !== document.body && active !== root && root.contains(active)) {
              anchor = active;
            } else {
              const sel = window.getSelection();
              const node = sel !== null && sel.rangeCount > 0 ? sel.anchorNode : null;
              const el = node instanceof Element ? node : (node?.parentElement ?? null);
              anchor = el !== null && root.contains(el) ? el : null;
            }
            const message = findNextStructuralTarget(
              root,
              nav.kind,
              nav.direction,
              anchor,
              readerNavMessages(t),
            );
            announceViewer(message);
            return;
          }
        }

        if (event.key === 'i' || event.key === 'I') {
          event.preventDefault();
          toggleInspectorPanel();
          return;
        }

        // Read aloud: R toggles play / pause (starts from the top, or from the selected Structure row).
        if (event.key === 'r' || event.key === 'R') {
          event.preventDefault();
          if (!readAloud.supported) {
            announceViewer(t('structure.readAloud.unsupported'));
          } else {
            readAloud.toggle();
          }
          return;
        }

        if (doc.kind === 'flow' || doc.kind === 'pdf') {
          // Pages view only: in Reader view `M` is already consumed by the equation jump above.
          if ((event.key === 'm' || event.key === 'M') && docHasMarkup) {
            event.preventDefault();
            setRevisionMode((current) => (current === 'all-markup' ? 'final' : 'all-markup'));
            return;
          }
        }

        // View switching: 1 = Pages / Slides, 2 = Reader (documents and PDFs), 3 = Structure (every format).
        if (event.key === '1') {
          event.preventDefault();
          if (doc.kind === 'presentation') {
            setStructureOpen(false);
            announceViewer(t('viewer.announce.slidesView'));
          } else {
            selectRenderMode(doc.kind === 'pdf' ? 'page-sheet' : 'paginated');
          }
          return;
        }
        if (event.key === '2' && doc.kind !== 'presentation') {
          event.preventDefault();
          selectRenderMode('reflow');
          return;
        }
        if (event.key === '3') {
          event.preventDefault();
          selectStructureView();
          return;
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
          // The tray replaced the trigger, so return focus to it once it re-mounts.
          requestAnimationFrame(() => {
            addReactionButtonRef.current?.focus();
          });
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
    mode,
    t,
    announceViewer,
    structureOpen,
    readAloud,
    selectRenderMode,
    selectStructureView,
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

  /** UI-language labels are embedded only when the UI language matches the document language (the export carries one `lang`). */
  function accessibleExportLabels(): Partial<AccessibleExportLabels> | undefined {
    const primary = (tag: string): string => tag.toLowerCase().split(/[-_]/)[0] ?? '';
    const docLang = doc.metadata.language ?? 'en';
    if (primary(docLang) !== primary(i18n.resolvedLanguage ?? i18n.language ?? 'en')) {
      return undefined;
    }
    return {
      skipToMain: t('viewer.accessibleExport.skipToMain'),
      tableOfContents: t('viewer.accessibleExport.tableOfContents'),
      notes: t('viewer.accessibleExport.notes'),
      backToReference: t('viewer.accessibleExport.backToReference'),
      page: t('viewer.accessibleExport.page'),
      slide: t('viewer.accessibleExport.slide'),
      speakerNotes: t('viewer.accessibleExport.speakerNotes'),
      untitled: t('viewer.accessibleExport.untitled'),
      category: t('viewer.accessibleExport.category'),
      pageList: t('viewer.accessibleExport.pageList'),
      hiddenSlide: t('viewer.accessibleExport.hiddenSlide'),
    };
  }

  function downloadAccessibleHtmlExport(): void {
    const labels = accessibleExportLabels();
    const html = renderAccessibleHtmlDocument(doc, {
      title,
      ...(labels !== undefined ? { labels } : {}),
    });
    downloadBlobFile(
      `${exportFileBasename(title)}-accessible.html`,
      new Blob([html], { type: 'text/html;charset=utf-8' }),
    );
    announceViewer(t('viewer.announce.accessibleHtmlExported'));
  }

  function downloadEpubExport(): void {
    const labels = accessibleExportLabels();
    const bytes = exportAccessibleEpub(doc, {
      title,
      ...(labels !== undefined ? { labels } : {}),
    });
    downloadBlobFile(
      `${exportFileBasename(title)}.epub`,
      new Blob([bytes as BlobPart], { type: 'application/epub+zip' }),
    );
    announceViewer(t('viewer.announce.epubExported'));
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

  async function copyDocumentAsMarkdown(): Promise<void> {
    const markdown = documentToMarkdown(doc);
    if (markdown.trim() === '') {
      return;
    }
    const copied = await copyTextToClipboard(markdown);
    announceAnnotation(copied ? t('viewer.announce.copiedMarkdown') : t('viewer.copy.markdownFailed'));
  }

  async function copySelectionAsMarkdown(): Promise<void> {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    let markdown = '';
    if (isPdf && mode !== 'reflow') {
      const smart = extractIntelligentPdfSelection(
        stage,
        window.getSelection(),
        doc.metadata.title ?? title,
      );
      if (smart !== null) {
        markdown = semanticHtmlToMarkdown(smart.cleanHtml) || smart.cleanText;
      }
    } else {
      const clean = extractCleanDocumentCopy(stage, window.getSelection());
      if (clean !== null) {
        markdown = semanticHtmlToMarkdown(clean.html) || clean.text;
      }
    }
    if (markdown.trim() === '') {
      markdown = selectionStats?.text ?? '';
    }
    if (markdown.trim() === '') {
      return;
    }
    const copied = await copyTextToClipboard(markdown);
    announceAnnotation(copied ? t('viewer.announce.copiedSelectionMarkdown') : t('viewer.copy.markdownFailed'));
  }

  useEffect(() => {
    const totalUnits = isPresentation
      ? doc.slides.length
      : isPdf
        ? doc.pages.length
        : pageTelemetry?.total ?? doc.sections.length;
    const currentUnit = isPresentation
      ? activeSlideIndex + 1
      : pageTelemetry?.current ?? 1;
    return registerViewerWebMcpTools({
      fileName: title,
      doc,
      pageCount: Math.max(1, totalUnits),
      currentPage: currentUnit,
      mode: mode === 'reflow' ? 'reader' : 'pages',
      outline: outline.map((item) => ({ id: item.id, text: item.text, level: item.level })),
      annotations: readerAnnotations.map((a) => ({
        id: a.id,
        quote: a.quote,
        note: a.note,
        color: a.color,
        ...(a.reaction !== undefined ? { reaction: a.reaction } : {}),
      })),
      onNavigatePage: (pageNum) => {
        if (isPresentation) {
          jumpToSlide(pageNum - 1);
        } else {
          jumpToDocumentPage(pageNum);
        }
      },
      onSetMode: (nextMode) => {
        selectRenderMode(nextMode === 'reader' ? 'reflow' : pagesMode);
      },
      onJumpToHeading: (id) => {
        jumpToOutline(id);
      },
    });
  }, [
    activeSlideIndex,
    doc,
    isPdf,
    isPresentation,
    jumpToDocumentPage,
    jumpToSlide,
    mode,
    outline,
    pageTelemetry,
    pagesMode,
    readerAnnotations,
    selectRenderMode,
    title,
  ]);

  function openFontsInInspector(): void {
    setInspectorOpen(true);
    setCommentsOpen(false);
    requestAnimationFrame(() => {
      document.getElementById('odv-inspector-fonts')?.scrollIntoView({
        behavior: preferredScrollBehavior(),
        block: 'start',
      });
    });
  }

  function downloadFilledPdf(): void {
    if (rawPdfBytes === undefined) {
      return;
    }
    const savedBytes = saveFilledPdf(rawPdfBytes, new Map(Object.entries(pdfFormValuesRef.current)));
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
    announceViewer(t('viewer.announce.savedFilledPdf'));
  }

  function resetPdfForm(): void {
    setPdfFormValues({});
    clearPdfFormValues(docKey);
    setFormResetTick((tick) => tick + 1);
    announceViewer(t('viewer.announce.formReset'));
  }

  function documentMenuEntries(id: DocumentMenuId): readonly DocumentMenuEntry[] {
    const sep = (key: string): DocumentMenuEntry => ({ kind: 'separator', key });
    const entries: DocumentMenuEntry[] = [];
    if (id === 'file') {
      entries.push(
        { kind: 'item', key: 'open', label: t('viewer.menuItems.openAnother'), onSelect: onClose },
        sep('s1'),
        {
          kind: 'item',
          key: 'print',
          label: t('viewer.menuItems.printSave'),
          hint: 'Ctrl+P',
          onSelect: () => window.print(),
        },
      );
      if (hasEditablePdfForms) {
        entries.push({
          kind: 'item',
          key: 'save-filled-pdf',
          label: t('viewer.menuItems.saveFilledPdf'),
          onSelect: downloadFilledPdf,
        });
        if (Object.keys(pdfFormValues).length > 0) {
          entries.push({
            kind: 'item',
            key: 'reset-pdf-form',
            label: t('viewer.menuItems.resetForm'),
            onSelect: resetPdfForm,
          });
        }
      }
      if (hasFillablePdf) {
        entries.push({
          kind: 'item',
          key: 'export-form-data',
          label: t('viewer.menuItems.exportFormData'),
          testId: 'export-form-data',
          onSelect: exportPdfFormData,
        });
      }
      if (supportsNotesPanel) {
        entries.push(sep('s-annotations'));
        if (readerAnnotations.length > 0) {
          entries.push(
            {
              kind: 'item',
              key: 'export-annotations-w3c',
              label: t('viewer.menuItems.exportAnnotationsW3c'),
              testId: 'export-annotations-w3c',
              onSelect: exportAnnotationsW3c,
            },
            {
              kind: 'item',
              key: 'export-annotations-md',
              label: t('viewer.menuItems.exportAnnotationsMarkdown'),
              testId: 'export-annotations-markdown',
              onSelect: exportAnnotationsMarkdownFile,
            },
          );
        }
        entries.push({
          kind: 'item',
          key: 'import-annotations',
          label: t('viewer.menuItems.importAnnotations'),
          testId: 'import-annotations-menu',
          onSelect: () => importInputRef.current?.click(),
        });
      }
      if (flowDoc !== null || isPdf) {
        entries.push(
          sep('s2'),
          {
            kind: 'item',
            key: 'copy-doc-md',
            label: t('viewer.menuItems.copyMarkdown'),
            testId: 'copy-document-markdown',
            onSelect: () => void copyDocumentAsMarkdown(),
          },
          {
            kind: 'item',
            key: 'export-html',
            label: t('viewer.menuItems.exportHtml'),
            onSelect: downloadHtmlExport,
          },
          {
            kind: 'item',
            key: 'export-md',
            label: t('viewer.menuItems.exportMarkdown'),
            onSelect: downloadMarkdownExport,
          },
          {
            kind: 'item',
            key: 'export-accessible-html',
            label: t('viewer.menuItems.exportAccessibleHtml'),
            testId: 'export-accessible-html',
            onSelect: downloadAccessibleHtmlExport,
          },
          {
            kind: 'item',
            key: 'export-epub',
            label: t('viewer.menuItems.exportEpub'),
            testId: 'export-epub',
            onSelect: downloadEpubExport,
          },
        );
      } else {
        entries.push(
          sep('s2'),
          {
            kind: 'item',
            key: 'copy-doc-md',
            label: t('viewer.menuItems.copyMarkdown'),
            testId: 'copy-document-markdown',
            onSelect: () => void copyDocumentAsMarkdown(),
          },
          {
            kind: 'item',
            key: 'export-accessible-html',
            label: t('viewer.menuItems.exportAccessibleHtml'),
            testId: 'export-accessible-html',
            onSelect: downloadAccessibleHtmlExport,
          },
          {
            kind: 'item',
            key: 'export-epub',
            label: t('viewer.menuItems.exportEpub'),
            testId: 'export-epub',
            onSelect: downloadEpubExport,
          },
        );
      }
    } else if (id === 'view') {
      if (!isPresentation) {
        entries.push(
          {
            kind: 'item',
            key: 'layout-pages',
            label: t('viewer.menuItems.pages'),
            role: 'menuitemradio',
            checked: !structureOpen && mode !== 'reflow',
            hint: '1',
            onSelect: () => selectRenderMode(pagesMode),
          },
          {
            kind: 'item',
            key: 'layout-reflow',
            label: t('viewer.menuItems.reader'),
            role: 'menuitemradio',
            checked: !structureOpen && mode === 'reflow',
            hint: '2',
            onSelect: () => selectRenderMode('reflow'),
          },
          {
            kind: 'item',
            key: 'layout-structure',
            label: t('viewer.menuItems.structure'),
            role: 'menuitemradio',
            checked: structureOpen,
            hint: '3',
            onSelect: () => selectStructureView(),
          },
          sep('s1'),
        );
      } else {
        entries.push(
          {
            kind: 'item',
            key: 'present',
            label: t('viewer.menuItems.present'),
            disabled: doc.slides.length === 0,
            onSelect: () => enterPresentation(),
          },
          {
            kind: 'item',
            key: 'layout-slides',
            label: t('viewer.menuItems.slides'),
            role: 'menuitemradio',
            checked: !structureOpen,
            onSelect: () => setStructureOpen(false),
          },
          {
            kind: 'item',
            key: 'layout-structure',
            label: t('viewer.menuItems.structure'),
            role: 'menuitemradio',
            checked: structureOpen,
            onSelect: () => selectStructureView(),
          },
          sep('s1'),
        );
      }
      entries.push({
        kind: 'item',
        key: 'outline',
        label: t('viewer.menuItems.outline'),
        role: 'menuitemcheckbox',
        checked: outlineOpen,
        onSelect: () => {
          autoCollapsedOutlineRef.current = false;
          setOutlineOpen((open) => !open);
        },
      });
      if (canSplit && !isMobile) {
        entries.push({
          kind: 'item',
          key: 'split-view',
          label: t('viewer.menuItems.splitView'),
          role: 'menuitemcheckbox',
          checked: splitActive,
          onSelect: toggleSplitView,
        });
      }
      entries.push({
        kind: 'item',
        key: 'read-aloud',
        label: t('viewer.menuItems.readAloud'),
        role: 'menuitemcheckbox',
        checked: readAloud.state === 'playing' || readAloud.state === 'paused',
        disabled: !readAloud.supported,
        hint: 'R',
        onSelect: () => readAloud.toggle(),
      });
      if (!isPresentation && mode !== 'reflow') {
        entries.push({
          kind: 'item',
          key: 'ruler',
          label: t('viewer.menuItems.ruler'),
          role: 'menuitemcheckbox',
          checked: rulerVisible,
          onSelect: () => setRulerVisible((on) => !on),
        });
      }
      if (supportsNotesPanel) {
        entries.push({
          kind: 'item',
          key: 'show-annotations',
          label: t('viewer.menuItems.showComments'),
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
        label: t('viewer.menuItems.inspector'),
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
                label: t('viewer.menuItems.fitWidth'),
                role: 'menuitemcheckbox' as const,
                checked: fitToWidth,
                onSelect: () => setFitToWidth((on) => !on),
              },
            ]
          : []),
        {
          kind: 'item',
          key: 'reset-zoom',
          label: mode === 'reflow' ? t('viewer.menuItems.resetTextSize') : t('viewer.menuItems.resetZoom'),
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
          label: t('viewer.menuItems.displaySettings'),
          onSelect: openDisplayMenu,
        },
      );
    } else if (id === 'tools') {
      if (selectionStats !== null) {
        if (flowDoc !== null || isPdf) {
          entries.push(
            {
              kind: 'item',
              key: 'selection-highlight',
              label: t('viewer.menuItems.highlightSelection'),
              testId: 'highlight-selection',
              onSelect: () => highlightSelection('amber'),
            },
            {
              kind: 'item',
              key: 'selection-note',
              label: t('viewer.menuItems.addNote'),
              testId: 'annotate-selection',
              onSelect: openAnnotationComposer,
            },
            {
              kind: 'item',
              key: 'selection-copy-md',
              label: t('viewer.menuItems.copySelectionMarkdown'),
              testId: 'copy-selection-markdown',
              onSelect: () => void copySelectionAsMarkdown(),
            },
          );
        }
        if (pdfSelection !== null) {
          entries.push(
            {
              kind: 'item',
              key: 'selection-copy-quote',
              label: t('viewer.menuItems.copyQuote'),
              testId: 'copy-pdf-quote',
              onSelect: () => void handleCopySelection('quote'),
            },
            {
              kind: 'item',
              key: 'selection-copy-lines',
              label: t('viewer.menuItems.copyLines'),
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
              label: t('viewer.menuItems.findSelected'),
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
          label: t('viewer.menuItems.compare'),
          onSelect: () => setCompareOpen(true),
        });
      }
      if (supportsNotesPanel) {
        entries.push({
          kind: 'item',
          key: 'notes',
          label: t('viewer.menuItems.comments'),
          role: 'menuitemcheckbox',
          checked: commentsOpen,
          onSelect: toggleNotesPanel,
        });
      }
      entries.push({
        kind: 'item',
        key: 'inspector',
        label: t('viewer.menuItems.inspector'),
        role: 'menuitemcheckbox',
        checked: inspectorOpen,
        hint: 'I',
        onSelect: toggleInspectorPanel,
      });
    } else {
      entries.push({
        kind: 'item',
        key: 'shortcuts',
        label: t('viewer.menuItems.shortcuts'),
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

  const showRuler = !isMobile && !isPresentation && !structureOpen && mode !== 'reflow' && rulerVisible;

  const countLabel =
    findQuery.trim() === ''
      ? ''
      : matchCount === 0
        ? t('viewer.find.noMatches')
        : matchIndex < 0
          ? t('viewer.find.matches', { count: matchCount })
          : t('viewer.find.ofTotal', { n: matchIndex + 1, total: matchCount });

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
              aria-label={t('viewer.menuItems.openAnother')}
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
                aria-label={t('viewer.find.label')}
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
                aria-label={t('viewer.toolbar.outline')}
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
                aria-label={t('viewer.toolbar.inspector')}
                aria-pressed={inspectorOpen}
                title={t('viewer.toolbar.inspectorTitle', { status: integrityLabel })}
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
                aria-label={t('viewer.toolbar.moreOptions')}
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
            <div className={styles.mobileFindOverlay} role="search" aria-label={t('viewer.find.label')}>
              <input
                ref={findInputRef}
                type="search"
                className={styles.mobileFindInput}
                placeholder={t('viewer.find.placeholder')}
                aria-label={t('viewer.find.label')}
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
                aria-label={t('viewer.find.matchCase')}
                title={t('viewer.find.matchCase')}
                aria-pressed={findMatchCase}
                onClick={() => setFindMatchCase((on) => !on)}
              >
                Aa
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.findOptionButton ?? ''}`}
                aria-label={t('viewer.find.wholeWord')}
                title={t('viewer.find.wholeWord')}
                aria-pressed={findWholeWord}
                onClick={() => setFindWholeWord((on) => !on)}
              >
                W
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.mobileFindNavButton}`}
                aria-label={t('viewer.find.previous')}
                disabled={matchCount === 0}
                onClick={() => jumpToMatch(-1)}
              >
                ↑
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.mobileFindNavButton}`}
                aria-label={t('viewer.find.next')}
                disabled={matchCount === 0}
                onClick={() => jumpToMatch(1)}
              >
                ↓
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.mobileFindNavButton}`}
                aria-label={t('viewer.find.close')}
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
                className={styles.toolbarDocButton}
                aria-label={t('viewer.menuItems.openAnother')}
                title={t('viewer.menuItems.openAnotherTitle')}
                onClick={onClose}
              >
                <FormatIcon format={doc.format} size={28} />
              </button>

              <div className={styles.toolbarTitleStack}>
                <div className={styles.toolbarTitleRow}>
                  <h1 className={styles.toolbarTitle} title={title}>
                    {title}
                  </h1>
                </div>
                <div className={styles.toolbarMenuBar} role="group" aria-label={t('viewer.menu.menus')}>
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
                      {t(menu.labelKey)}
                    </button>
                  ))}
                </div>
              </div>

              <div className={styles.toolbarPrimaryActions}>
                {hasEditablePdfForms && Object.keys(pdfFormValues).length > 0 && (
                  <button
                    type="button"
                    className={`${styles.button} ${styles.compareTrigger}`}
                    data-testid="save-filled-pdf"
                    title={t('viewer.toolbar.savePdfTitle')}
                    onClick={downloadFilledPdf}
                  >
                    {t('viewer.toolbar.savePdf')}
                  </button>
                )}

                {flowDoc !== null && (
                  <button
                    type="button"
                    className={`${styles.button} ${styles.compareTrigger}`}
                    aria-pressed={compareOpen}
                    onClick={() => setCompareOpen((open) => !open)}
                  >
                    {t('viewer.toolbar.compare')}
                  </button>
                )}

                {supportsNotesPanel && (
                  <button
                    ref={notesTriggerRef}
                    type="button"
                    className={styles.notesTrigger}
                    data-testid="notes-trigger"
                    aria-pressed={commentsOpen}
                    aria-label={totalNotesCount > 0 ? t('viewer.comments.withCount', { n: totalNotesCount }) : t('viewer.toolbar.comments')}
                    title={totalNotesCount > 0 ? t('viewer.comments.withCount', { n: totalNotesCount }) : t('viewer.toolbar.comments')}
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
                  title={t('viewer.display.triggerTitle')}
                  onClick={toggleDisplayMenu}
                >
                  {t('viewer.toolbar.display')}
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
            <div className={styles.segmentedControl ?? ''} role="group" aria-label={t('viewer.toolbar.layout')}>
              <button
                type="button"
                className={styles.button}
                style={SEGMENT_BUTTON_STYLE}
                aria-pressed={!structureOpen && mode !== 'reflow'}
                onClick={() => selectRenderMode(pagesMode)}
              >
                {t('viewer.toolbar.pages')}
              </button>
              <button
                type="button"
                className={styles.button}
                style={SEGMENT_BUTTON_STYLE}
                aria-pressed={!structureOpen && mode === 'reflow'}
                onClick={() => selectRenderMode('reflow')}
              >
                {t('viewer.toolbar.reader')}
              </button>
              <button
                type="button"
                className={styles.button}
                style={SEGMENT_BUTTON_STYLE}
                aria-pressed={structureOpen}
                onClick={() => selectStructureView()}
              >
                {t('viewer.toolbar.structure')}
              </button>
            </div>
          )}
          {canSplit && !isMobile && (
            <button
              type="button"
              className={styles.button}
              data-testid="split-view-toggle"
              aria-pressed={splitActive}
              title={t('viewer.toolbar.splitViewTitle')}
              onClick={toggleSplitView}
            >
              {t('viewer.toolbar.splitView')}
            </button>
          )}

          {isPresentation && (
            <div className={styles.segmentedControl ?? ''} role="group" aria-label={t('viewer.toolbar.slideView')}>
              <button
                type="button"
                className={styles.button}
                aria-pressed={!structureOpen && slideView === 'scroll'}
                onClick={() => {
                  setStructureOpen(false);
                  setSlideView('scroll');
                }}
              >
                {t('viewer.toolbar.scroll')}
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={!structureOpen && slideView === 'single'}
                onClick={() => {
                  setStructureOpen(false);
                  setSlideView('single');
                  workspaceRef.current?.scrollTo({ top: 0, behavior: 'auto' });
                }}
              >
                {t('viewer.toolbar.singleSlide')}
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={structureOpen}
                onClick={() => selectStructureView()}
              >
                {t('viewer.toolbar.structure')}
              </button>
              <button
                ref={presentButtonRef}
                type="button"
                className={styles.button}
                aria-pressed={presentationOpen}
                disabled={doc.slides.length === 0}
                onClick={() => enterPresentation()}
              >
                {t('viewer.toolbar.present')}
              </button>
              {doc.customShows !== undefined && doc.customShows.length > 0 && (
                <select
                  className={styles.showSelect}
                  data-testid="custom-show-select"
                  aria-label={t('viewer.toolbar.slideShow')}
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
                  <option value="">{t('viewer.toolbar.allSlides')}</option>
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
            title={t('viewer.toolbar.printTitle')}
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
            {t('viewer.toolbar.print')}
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
            {t('viewer.toolbar.outline')}
          </button>

          <span className={styles.toolbarDivider ?? ''} aria-hidden="true" />

          {!structureOpen && (
          <div className={styles.toolbarZoom} role="group" aria-label={mode === 'reflow' ? t('viewer.display.textSize') : t('viewer.toolbar.zoom')}>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={mode === 'reflow' ? t('viewer.display.decreaseText') : t('viewer.toolbar.zoomOut')}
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
                  ? t('viewer.zoom.resetText', { zoom })
                  : t('viewer.zoom.resetZoom', { zoom })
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
              aria-label={mode === 'reflow' ? t('viewer.display.increaseText') : t('viewer.toolbar.zoomIn')}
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
                {t('viewer.toolbar.fit')}
              </button>
            )}
          </div>
          )}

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
              placeholder={t('viewer.find.placeholder')}
              aria-label={t('viewer.find.label')}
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
              aria-label={t('viewer.find.matchCase')}
              title={t('viewer.find.matchCase')}
              aria-pressed={findMatchCase}
              onClick={() => setFindMatchCase((on) => !on)}
            >
              Aa
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.findOptionButton ?? ''}`}
              aria-label={t('viewer.find.wholeWord')}
              title={t('viewer.find.wholeWord')}
              aria-pressed={findWholeWord}
              onClick={() => setFindWholeWord((on) => !on)}
            >
              W
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={t('viewer.find.previous')}
              disabled={matchCount === 0}
              onClick={() => jumpToMatch(-1)}
            >
              ↑
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={t('viewer.find.next')}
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
                aria-label={t('viewer.revision.group')}
              >
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={revisionMode === 'final'}
                  onClick={() => setRevisionMode('final')}
                >
                  {t('viewer.revision.final')}
                </button>
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={revisionMode === 'all-markup'}
                  onClick={() =>
                    setRevisionMode((current) => (current === 'all-markup' ? 'final' : 'all-markup'))
                  }
                >
                  {t('viewer.revision.markup')}
                </button>
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={revisionMode === 'original'}
                  onClick={() => setRevisionMode('original')}
                >
                  {t('viewer.revision.original')}
                </button>
              </div>
            </>
          )}

          <button
            type="button"
            className={styles.headerToggle}
            aria-label={headerCollapsed ? t('viewer.toolbar.showHeader') : t('viewer.toolbar.hideHeader')}
            title={headerCollapsed ? t('viewer.toolbar.showHeader') : t('viewer.toolbar.collapseHeader')}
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
          aria-label={t(DOCUMENT_MENUS.find((menu) => menu.id === openMenu.id)?.labelKey ?? 'viewer.menu.label')}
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
            aria-label={t('viewer.mobile.options')}
            data-testid="mobile-more-sheet"
            tabIndex={-1}
            onKeyDown={(event) => trapFocusKeyDown(mobileSheetRef.current, event)}
          >
            <div className={styles.mobileSheetHandle} aria-hidden="true" />

            {!isPresentation && (
              <section className={styles.mobileSheetSection}>
                <span className={styles.mobileSheetLabel}>{t('viewer.toolbar.layout')}</span>
                <div
                  className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
                  role="group"
                  aria-label={t('viewer.toolbar.layout')}
                >
                  <button
                    type="button"
                    className={styles.button}
                    style={SEGMENT_BUTTON_STYLE}
                    aria-pressed={!structureOpen && mode !== 'reflow'}
                    onClick={() => {
                      selectRenderMode(pagesMode);
                      setMobileMenuOpen(false);
                    }}
                  >
                    {t('viewer.toolbar.pages')}
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    style={SEGMENT_BUTTON_STYLE}
                    aria-pressed={!structureOpen && mode === 'reflow'}
                    onClick={() => {
                      selectRenderMode('reflow');
                      setMobileMenuOpen(false);
                    }}
                  >
                    {t('viewer.toolbar.reader')}
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    style={SEGMENT_BUTTON_STYLE}
                    aria-pressed={structureOpen}
                    onClick={() => {
                      selectStructureView();
                      setMobileMenuOpen(false);
                    }}
                  >
                    {t('viewer.toolbar.structure')}
                  </button>
                </div>
              </section>
            )}
            {isPresentation && (
              <section className={styles.mobileSheetSection}>
                <span className={styles.mobileSheetLabel}>{t('viewer.toolbar.layout')}</span>
                <div
                  className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
                  role="group"
                  aria-label={t('viewer.toolbar.layout')}
                >
                  <button
                    type="button"
                    className={styles.button}
                    aria-pressed={!structureOpen}
                    onClick={() => {
                      setStructureOpen(false);
                      setMobileMenuOpen(false);
                    }}
                  >
                    {t('viewer.toolbar.slides')}
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    aria-pressed={structureOpen}
                    onClick={() => {
                      selectStructureView();
                      setMobileMenuOpen(false);
                    }}
                  >
                    {t('viewer.toolbar.structure')}
                  </button>
                </div>
              </section>
            )}

            {!isPresentation && (
              <section className={styles.mobileSheetSection} data-testid="mobile-text-size">
                <span className={styles.mobileSheetLabel}>
                  {mode === 'reflow' ? t('viewer.display.textSize') : t('viewer.toolbar.zoom')}
                </span>
                <div
                  className={styles.mobileSheetStepper}
                  role="group"
                  aria-label={mode === 'reflow' ? t('viewer.display.textSize') : t('viewer.toolbar.zoom')}
                >
                  <button
                    type="button"
                    className={styles.button}
                    aria-label={mode === 'reflow' ? t('viewer.display.decreaseText') : t('viewer.toolbar.zoomOut')}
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
                        ? t('viewer.zoom.resetText', { zoom })
                        : t('viewer.zoom.toggleFit', { zoom })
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
                    aria-label={mode === 'reflow' ? t('viewer.display.increaseText') : t('viewer.toolbar.zoomIn')}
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
                      {t('viewer.toolbar.fit')}
                    </button>
                  )}
                </div>
              </section>
            )}

            {isPresentation && (
              <section className={styles.mobileSheetSection}>
                <span className={styles.mobileSheetLabel}>{t('viewer.toolbar.slideView')}</span>
                <div
                  className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
                  role="group"
                  aria-label={t('viewer.toolbar.slideView')}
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
                    {t('viewer.toolbar.scroll')}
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
                    {t('viewer.toolbar.singleSlide')}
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
                    {t('viewer.toolbar.present')}
                  </button>
                </div>
                {doc.customShows !== undefined && doc.customShows.length > 0 && (
                  <select
                    className={styles.showSelect}
                    data-testid="custom-show-select"
                    aria-label={t('viewer.toolbar.slideShow')}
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
                    <option value="">{t('viewer.toolbar.allSlides')}</option>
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
                <span className={styles.mobileSheetLabel}>{t('viewer.revision.group')}</span>
                <div
                  className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
                  role="group"
                  aria-label={t('viewer.revision.group')}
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
                    {t('viewer.revision.final')}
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
                    {t('viewer.revision.markup')}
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
                    {t('viewer.revision.original')}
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
                    <span className={styles.mobileSheetActionLabel}>{t('viewer.menuItems.highlightSelection')}</span>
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
                    <span className={styles.mobileSheetActionLabel}>{t('viewer.menuItems.addNote')}</span>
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
                <span className={styles.mobileSheetActionLabel}>{t('viewer.mobile.displayTheme')}</span>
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
                <span className={styles.mobileSheetActionLabel}>{t('viewer.mobile.printSavePdf')}</span>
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
                    {totalNotesCount > 0 ? t('viewer.comments.withCount', { n: totalNotesCount }) : t('viewer.toolbar.comments')}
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
                  <span className={styles.mobileSheetActionLabel}>{t('viewer.mobile.compareVersions')}</span>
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
          aria-label={t('viewer.display.dialog')}
          tabIndex={-1}
          onKeyDown={(event) => trapFocusKeyDown(displayPopoverRef.current, event)}
          style={isMobile ? undefined : { top: displayMenuPlacement.top, right: displayMenuPlacement.right }}
        >
          <section className={styles.displaySection} aria-labelledby="display-theme-heading">
            <h2 id="display-theme-heading" className={styles.displayHeading}>
              {t('viewer.display.theme')}
            </h2>
            <ThemeSegmented themePreference={themePreference} onChange={setThemePreference} />
            {themePreference === 'system' && (
              <p className={styles.displayNote}>
                {t('viewer.display.followingOs', { mode: systemDark ? t('viewer.display.dark') : t('viewer.display.light') })}
              </p>
            )}
          </section>
          <section className={styles.displaySection} aria-labelledby="display-language-heading">
            <h2 id="display-language-heading" className={styles.displayHeading}>
              {t('viewer.display.language')}
            </h2>
            <LanguageSelector />
          </section>
          <section className={styles.displaySection} aria-labelledby="display-textsize-heading">
            <h2 id="display-textsize-heading" className={styles.displayHeading}>
              {t('viewer.display.textSize')}
            </h2>
            <div className={styles.displayStepper} role="group" aria-label={t('viewer.display.textSize')}>
              <button
                type="button"
                className={styles.button}
                data-testid="display-text-decrease"
                aria-label={t('viewer.display.decreaseText')}
                disabled={!effectiveFitToWidth && manualZoom <= MIN_ZOOM}
                onClick={() => stepZoom(-1)}
              >
                <TextSizeGlyph sign="minus" />
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.displayStepperReadout}`}
                data-testid="display-text-readout"
                aria-label={t('viewer.zoom.resetText', { zoom })}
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
                aria-label={t('viewer.display.increaseText')}
                disabled={!effectiveFitToWidth && manualZoom >= MAX_ZOOM}
                onClick={() => stepZoom(1)}
              >
                <TextSizeGlyph sign="plus" />
              </button>
            </div>
          </section>
          <section className={styles.displaySection} aria-labelledby="display-contrast-heading">
            <h2 id="display-contrast-heading" className={styles.displayHeading}>
              {t('viewer.display.contrast')}
            </h2>
            <button
              type="button"
              className={`${styles.button} ${styles.displayToggle}`}
              data-testid="high-contrast-toggle"
              aria-pressed={highContrast}
              onClick={toggleHighContrast}
            >
              {t('viewer.display.highContrast')}
            </button>
            <p className={styles.displayNote}>
              {contrastPreference === 'system' && systemHighContrast
                ? t('viewer.display.highContrastFollowing')
                : t('viewer.display.worksInBoth')}
              {contrastPreference !== 'system' && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className={styles.displayLink}
                    onClick={() => setContrastPreference('system')}
                  >
                    {t('viewer.display.resetToOs')}
                  </button>
                </>
              )}
            </p>
          </section>
          <section className={styles.displaySection} aria-labelledby="display-reading-heading">
            <h2 id="display-reading-heading" className={styles.displayHeading}>
              {t('viewer.display.reading')}
            </h2>
            <button
              type="button"
              className={`${styles.button} ${styles.displayToggle}`}
              data-testid="dyslexia-toggle"
              aria-pressed={dyslexiaMode}
              onClick={toggleDyslexiaMode}
            >
              {t('viewer.display.dyslexia')}
            </button>
            <p className={styles.displayNote}>{t('viewer.display.dyslexiaNote')}</p>
            {!isPresentation && (
              <>
                <button
                  type="button"
                  className={`${styles.button} ${styles.displayToggle}`}
                  data-testid="ruler-toggle"
                  aria-pressed={rulerVisible}
                  onClick={() => setRulerVisible((on) => !on)}
                >
                  {t('viewer.display.showRuler')}
                </button>
                <p className={styles.displayNote}>{t('viewer.display.rulerNote')}</p>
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
                  {t('viewer.display.focusedWidth')}
                </button>
                <p className={styles.displayNote}>{t('viewer.display.readerNote')}</p>
              </>
            )}
          </section>
          <section className={styles.displaySection} aria-labelledby="display-shortcuts-heading">
            <h2 id="display-shortcuts-heading" className={styles.displayHeading}>
              {t('viewer.menu.help')}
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
              <span>{t('viewer.menuItems.shortcuts')}</span>
              <kbd className={styles.shortcutsKeyBadge}>?</kbd>
            </button>
          </section>
        </div>
      )}

      <div className={styles.body}>
        {outlineOpen && (
          <aside className={`${styles.sidebar} no-print`} aria-label={t('viewer.menuItems.outline')}>
            <div className={`${styles.panelHeader} ${styles.sidebarHeader}`}>
              <button
                type="button"
                className={`${styles.button} ${styles.iconButton} ${styles.sidebarCollapseBtn}`}
                aria-label={t('viewer.outline.hide')}
                title={t('viewer.outline.hide')}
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
                {isPresentation ? t('viewer.outline.slidesCount', { n: doc.slides.length }) : t('viewer.menuItems.outline')}
              </h2>
            </div>
            {isPresentation ? (
              doc.slides.length === 0 ? (
                <p className={styles.muted}>{t('viewer.outline.noSlides')}</p>
              ) : (
                <ul className={styles.outlineList}>
                  {doc.slides.map((slide) => {
                    const slideLabel = t('viewer.outline.slideLine', { n: slide.index + 1, title: slide.title?.trim() || t('viewer.outline.slideNumber', { n: slide.index + 1 }) });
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
                {isPdf ? t('viewer.outline.noBookmarks') : t('viewer.outline.noHeadings')}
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
              aria-label={t('viewer.outline.show')}
              title={t('viewer.outline.showTitle')}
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
            aria-label={t('viewer.document.label')}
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
          {doc.kind === 'pdf' && doc.hasDynamicXfa === true && !xfaNoticeDismissed && (
            <div role="status" className={styles.xfaNotice} data-testid="xfa-notice">
              <div className={styles.xfaNoticeBody}>
                <strong className={styles.xfaNoticeTitle}>{t('viewer.xfa.title')}</strong>
                <span>{t('viewer.xfa.body')}</span>
              </div>
              <button
                type="button"
                className={styles.xfaNoticeDismiss}
                data-testid="xfa-notice-dismiss"
                aria-label={t('viewer.xfa.dismiss')}
                onClick={() => setXfaNoticeDismissed(true)}
              >
                <span aria-hidden="true">×</span>
              </button>
            </div>
          )}
          {structureOpen && (
            <StructureView
              doc={doc}
              title={title}
              onJumpToTarget={jumpToStructureNode}
              {...(isMobile ? {} : { onToggleSplit: toggleSplitView })}
              splitAvailable={canSplit}
              readAloud={readAloud}
            />
          )}
          {isPresentation && !structureOpen && slideView === 'single' && !presentationOpen && doc.slides.length > 0 && (
            <div
              className={`${styles.slideControls} no-print`}
              role="group"
              aria-label={t('viewer.toolbar.slideNavigation')}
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
                {t('viewer.present.slideOf', { current: sequencePos + 1, total: sequence.length })}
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
            style={structureOpen ? { display: 'none' } : { zoom: zoom / 100 }}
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
              ? t('viewer.common.copiedToClipboard')
              : selectionCopyState === 'failed'
                ? t('viewer.copy.failed')
                : ''}
          </span>
          {!isMobile && marginSelectionPos !== null && (
            <div
              className={`${styles.marginSelectionPill} no-print`}
              role="toolbar"
              aria-label={t('viewer.selection.actions')}
              data-testid="margin-selection-pill"
              style={{ top: marginSelectionPos.top, left: marginSelectionPos.left }}
            >
              {reactionPickerOpen ? (
                <div className={styles.marginReactionTray} role="group" aria-label={t('viewer.comments.chooseReaction')}>
                  {QUICK_REACTIONS.map((emoji, index) => (
                    <button
                      key={emoji}
                      type="button"
                      className={styles.marginReactionOption}
                      aria-label={t('viewer.comments.reactWith', { emoji })}
                      title={t('viewer.comments.reactWith', { emoji })}
                      /* Opening the tray removes the trigger, so keyboard focus moves to the first reaction. */
                      autoFocus={index === 0}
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
                    aria-label={t('viewer.comments.addNote')}
                    title={t('viewer.comments.addNote')}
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
                    ref={addReactionButtonRef}
                    type="button"
                    className={styles.marginIconButton}
                    data-testid="margin-add-reaction"
                    aria-label={t('viewer.comments.addReaction')}
                    title={t('viewer.comments.addReaction')}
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
            reactionPills.map((pill) => (
              <button
                key={pill.key}
                type="button"
                className={`${styles.marginReactionPill} no-print`}
                data-testid="margin-reaction-pill"
                data-reaction={pill.emoji}
                aria-label={pill.label}
                title={pill.hasNote ? t('viewer.comments.openCommentTitle') : t('viewer.comments.clickRemoveReaction')}
                style={{ top: pill.top, left: pill.left }}
                onClick={() => activateReactionPill(pill)}
              >
                <span aria-hidden="true" className={styles.marginReactionEmoji}>
                  {pill.emoji}
                </span>
                <span aria-hidden="true" className={styles.marginReactionPillCount}>
                  {pill.count}
                </span>
              </button>
            ))}
          {!isMobile &&
            marginItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`${styles.marginNoteCard} no-print`}
                data-testid="margin-note-card"
                aria-label={t('viewer.comments.noteLabel', { note: item.note })}
                style={{ top: item.top, left: item.left }}
                onClick={(event) => openMarginAnnotationCard(item.id, event.currentTarget)}
              >
                <span className={styles.marginNoteHead}>
                  <span
                    className={styles.annCardDot}
                    data-annotation-color={item.color}
                    aria-hidden="true"
                  />
                  <span className={styles.marginNoteMeta}>{t('viewer.comments.note')}</span>
                </span>
                <span className={styles.marginNoteBody}>{item.note}</span>
              </button>
            ))}
        </main>
        {!structureOpen && !splitActive && (readAloud.state === 'playing' || readAloud.state === 'paused') && (
          <div className={`${viewerStyles.readAloudDock} no-print`} data-testid="read-aloud-dock">
            <ReadAloudStrip api={readAloud} floating />
          </div>
        )}
        </div>

        {splitActive && (
          <aside
            className={`${viewerStyles.splitPane} no-print`}
            style={{ width: splitWidth }}
            aria-label={t('viewer.splitPane.label')}
            data-testid="split-pane"
          >
            <div
              className={viewerStyles.splitHandle}
              role="separator"
              aria-orientation="vertical"
              aria-label={t('viewer.splitPane.resize')}
              aria-valuemin={SPLIT_PANE_MIN_PX}
              aria-valuemax={SPLIT_PANE_MAX_PX}
              aria-valuenow={splitWidth}
              tabIndex={0}
              data-dragging={splitDragging ? 'true' : undefined}
              data-testid="split-resize-handle"
              onKeyDown={(event) => {
                const step = event.shiftKey ? 48 : 16;
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                  event.preventDefault();
                  event.stopPropagation();
                  // The pane is on the right edge: moving the divider left widens it.
                  const delta = event.key === 'ArrowLeft' ? step : -step;
                  setSplitWidth((w) => Math.min(SPLIT_PANE_MAX_PX, Math.max(SPLIT_PANE_MIN_PX, w + delta)));
                }
              }}
              onPointerDown={(event) => {
                event.preventDefault();
                const startX = event.clientX;
                const startWidth = splitWidth;
                const handle = event.currentTarget;
                handle.setPointerCapture?.(event.pointerId);
                setSplitDragging(true);
                const move = (ev: PointerEvent) => {
                  const next = startWidth + (startX - ev.clientX);
                  setSplitWidth(Math.min(SPLIT_PANE_MAX_PX, Math.max(SPLIT_PANE_MIN_PX, next)));
                };
                const up = () => {
                  setSplitDragging(false);
                  window.removeEventListener('pointermove', move);
                  window.removeEventListener('pointerup', up);
                  window.removeEventListener('pointercancel', up);
                };
                window.addEventListener('pointermove', move);
                window.addEventListener('pointerup', up);
                window.addEventListener('pointercancel', up);
              }}
            />
            <div className={viewerStyles.splitContent}>
              <StructureView
                doc={doc}
                title={title}
                variant="split"
                onJumpToTarget={jumpToStructureNode}
                onToggleSplit={toggleSplitView}
                splitAvailable={canSplit}
                readAloud={readAloud}
              />
            </div>
          </aside>
        )}

        {commentsOpen && supportsNotesPanel && (
          <aside
            className={`${styles.inspector} ${styles.commentsPanel ?? ''} no-print`}
            aria-label={t('viewer.toolbar.comments')}
            data-testid="comments-panel"
          >
            <div className={styles.panelHeader}>
              <h2 className={styles.panelTitle}>
                {t('viewer.toolbar.comments')}
                {totalNotesCount > 0 && <span className={styles.panelCount}> ({totalNotesCount})</span>}
              </h2>
              <div className={styles.panelActions}>
                <button
                  type="button"
                  className={styles.panelTextButton}
                  data-testid="toggle-annotations-visibility"
                  title={
                    showAnnotations
                      ? t('viewer.comments.hideHighlightsTitle')
                      : t('viewer.comments.showHighlightsTitle')
                  }
                  aria-label={showAnnotations ? t('viewer.comments.hideHighlights') : t('viewer.comments.showHighlights')}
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
                  {showAnnotations ? t('viewer.comments.hide') : t('viewer.comments.show')}
                </button>
                <button
                  type="button"
                  className={`${styles.button} ${styles.iconButton ?? ''} ${styles.panelCloseButton ?? ''}`}
                  aria-label={t('viewer.comments.close')}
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
              {draftAnchor !== null && (
                <form
                  className={styles.annComposer}
                  data-annotation-color={draftColor}
                  data-testid="annotation-composer"
                  aria-label={t('viewer.comments.newAnnotation')}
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
                    aria-label={t('viewer.comments.annotationNote')}
                    placeholder={t('viewer.comments.placeholder')}
                    rows={3}
                    value={draftNote}
                    onChange={(event) => setDraftNote(event.target.value)}
                    onKeyDown={(event) => handleNoteKeyDown(event, saveDraftAnnotation, closeComposer)}
                  />
                  <div className={styles.annFormFooter}>
                    {renderColorChoice('annotation-draft-color', draftColor, setDraftColor)}
                    <div className={styles.annFormActions}>
                      <button
                        type="button"
                        className={`${styles.annActionButton} ${styles.annCancelButton}`}
                        onClick={closeComposer}
                      >
                        {t('viewer.common.cancel')}
                      </button>
                      <button
                        type="submit"
                        className={`${styles.annActionButton} ${styles.annPrimaryButton}`}
                        data-testid="save-annotation"
                      >
                        {t('viewer.common.save')}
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
                    {t('viewer.menuItems.highlightSelection')}
                  </button>
                  <button
                    type="button"
                    className={styles.annActionButton}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={openAnnotationComposer}
                  >
                    {t('viewer.comments.addNote')}
                  </button>
                </div>
              )}
              {totalNotesCount === 0 && draftAnchor === null && (
                <p className={styles.muted} data-testid="comments-empty">
                  {t('viewer.comments.empty')}
                </p>
              )}
              {visibleCommentAnnotations.length > 0 && (
                <ul className={styles.annList} data-testid="annotations-list" aria-label={t('viewer.comments.listLabel')}>
                  {visibleCommentAnnotations.map((ann) => (
                    <li
                      key={ann.id}
                      className={styles.annItem}
                      data-annotation-color={ann.color}
                      data-annotation-id={ann.id}
                      data-testid="annotation-item"
                      tabIndex={-1}
                    >
                      {editingAnnotationId === ann.id ? (
                        <form
                          className={styles.annEditForm}
                          data-annotation-color={editColor}
                          aria-label={t('viewer.comments.editAnnotation')}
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
                            aria-label={t('viewer.comments.annotationNote')}
                            placeholder={t('viewer.comments.placeholder')}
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
                                {t('viewer.common.cancel')}
                              </button>
                              <button
                                type="submit"
                                className={`${styles.annActionButton} ${styles.annPrimaryButton}`}
                              >
                                {t('viewer.common.save')}
                              </button>
                            </div>
                          </div>
                        </form>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={styles.annQuoteButton}
                            title={t('viewer.comments.jumpToPassage')}
                            onClick={() => jumpToAnnotation(ann)}
                          >
                            {truncateNoteLabel(ann.quote, 96)}
                          </button>
                          {ann.note !== '' ? (
                            <p className={styles.annNote}>{ann.note}</p>
                          ) : (
                            <p className={styles.annKind}>{t('viewer.comments.highlight')}</p>
                          )}
                          <div className={styles.annCardFooter}>
                            {ann.reaction !== undefined && (
                              <span className={styles.annReactionBadge} aria-label={`Reaction ${ann.reaction}`}>
                                {ann.reaction}
                              </span>
                            )}
                            <div className={styles.annCardActions}>
                              <button
                                type="button"
                                className={styles.annLinkButton}
                                aria-label={t('viewer.comments.editAnnotation')}
                                onClick={() => startEditingAnnotation(ann)}
                              >
                                {t('viewer.common.edit')}
                              </button>
                              <span className={styles.annLinkSep} aria-hidden="true">
                                ·
                              </span>
                              <button
                                type="button"
                                className={`${styles.annLinkButton} ${styles.annDeleteButton}`}
                                aria-label={t('viewer.comments.deleteAnnotation')}
                                onClick={() => deleteAnnotation(ann.id)}
                              >
                                {t('viewer.common.delete')}
                              </button>
                            </div>
                          </div>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {documentComments.length > 0 && (
                <section aria-labelledby="sidebar-comments-heading">
                  <h3 className={styles.notesGroupTitle} id="sidebar-comments-heading">
                    {t('viewer.comments.documentComments')}
                  </h3>
                  <ul className={`${styles.notesList} ${styles.commentList}`}>
                    {documentComments.map((entry) => renderCommentThread(entry, 0, new Set()))}
                  </ul>
                </section>
              )}
            </div>
            <footer className={styles.commentsFooter} data-testid="comments-footer">
              {readerAnnotations.length > 0 && (
                <>
                  <button
                    type="button"
                    className={styles.footerLink}
                    data-testid="export-annotations"
                    title={t('viewer.comments.exportJsonTitle')}
                    onClick={exportAnnotations}
                  >
                    {t('viewer.comments.export')}
                  </button>
                  <button
                    type="button"
                    className={styles.footerLink}
                    data-testid="export-annotations-w3c-button"
                    title={t('viewer.comments.exportW3cTitle')}
                    onClick={exportAnnotationsW3c}
                  >
                    W3C
                  </button>
                  <button
                    type="button"
                    className={styles.footerLink}
                    data-testid="copy-annotations-md"
                    title={t('viewer.comments.exportMarkdownTitle')}
                    onClick={() => void copyAnnotationsMarkdown()}
                  >
                    Markdown
                  </button>
                </>
              )}
              <button
                type="button"
                className={styles.footerLink}
                title={t('viewer.comments.importTitle')}
                onClick={() => importInputRef.current?.click()}
              >
                {t('viewer.comments.import')}
              </button>
              <input
                ref={importInputRef}
                type="file"
                hidden
                accept=".json,application/json"
                aria-label={t('viewer.comments.importLabel')}
                data-testid="import-annotations-input"
                onChange={(event) => void importAnnotations(event)}
              />
              {annotationStatus !== '' && (
                <span className={styles.footerStatus} aria-hidden="true">
                  {annotationStatus}
                </span>
              )}
            </footer>
          </aside>
        )}

        {inspectorOpen && (
          <aside className={`${styles.inspector} no-print`} aria-label={t('viewer.toolbar.inspectorPanel')}>
            <div className={styles.panelHeader}>
              <h2 className={styles.panelTitle}>{t('viewer.toolbar.inspector')}</h2>
              <button
                type="button"
                className={`${styles.button} ${styles.iconButton ?? ''}`}
                aria-label={t('viewer.inspector.hide')}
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
        (isPresentation || mode !== 'reflow') && !structureOpen && (
          <div className={styles.mobileStatusPillAnchor}>
            {mobilePageJumpOpen && (
              <button
                type="button"
                className={styles.mobilePageJumpBackdrop}
                aria-label={t('viewer.pagePicker.dismiss')}
                onClick={closeMobilePageJump}
              />
            )}
            {mobilePageJumpOpen && mobilePageJumpEnabled && (
              <div
                className={styles.mobilePageJumpPopover}
                role="dialog"
                aria-label={t('viewer.pagePicker.goTo')}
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
                    aria-label={t('viewer.pagePicker.number')}
                    value={mobilePageJumpDraft}
                    onChange={(event) => setMobilePageJumpDraft(event.currentTarget.value)}
                  />
                  <button type="submit" className={styles.button}>
                    {t('viewer.pagePicker.go')}
                  </button>
                </form>
              </div>
            )}
            <footer className={`${styles.mobileStatusPill} no-print`} aria-label={t('viewer.status.label')}>
            {mobilePageJumpEnabled ? (
              <button
                type="button"
                className={styles.mobilePillPageJump}
                data-testid="mobile-page-jump"
                aria-label={t('viewer.pagePicker.goTo')}
                aria-expanded={mobilePageJumpOpen}
                onClick={openMobilePageJump}
              >
                {mobilePageReadout}
              </button>
            ) : (
              <span className={styles.mobilePillPage}>
                {isPresentation
                  ? doc.slides.length === 0
                    ? t('viewer.status.noSlides')
                    : `${activeSlideIndex + 1} / ${doc.slides.length}`
                  : pageTelemetry !== null
                    ? `${pageTelemetry.current} / ${pageTelemetry.total}`
                    : t('viewer.toolbar.pages')}
              </span>
            )}
            <span className={styles.mobilePillDivider} aria-hidden="true" />
            <div className={styles.mobilePillZoom} role="group" aria-label={t('viewer.toolbar.zoom')}>
              <button
                type="button"
                className={`${styles.button} ${styles.iconButton ?? ''}`}
                aria-label={t('viewer.toolbar.zoomOut')}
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
                aria-label={t('viewer.zoom.resetZoom', { zoom })}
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
                aria-label={t('viewer.toolbar.zoomIn')}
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
                {t('viewer.toolbar.fit')}
              </button>
            </div>
          </footer>
          </div>
        )
      ) : (
      <footer className={`${styles.statusBar} no-print`} aria-label={t('viewer.status.label')}>
        <div className={styles.statusBarLeft}>
          <span className={styles.statusFormatBadge}>{doc.format.toUpperCase()}</span>
          {isPresentation ? (
            <span className={styles.statusBarItem}>
              {doc.slides.length === 0
                ? '0 slides'
                : t('viewer.status.slideCount', { current: activeSlideIndex + 1, total: doc.slides.length })}
            </span>
          ) : pageTelemetry !== null ? (
            <div className={styles.statusPageNav} role="group" aria-label={t('viewer.toolbar.pageNavigation')}>
              <button
                type="button"
                className={styles.statusNavButton}
                aria-label={t('viewer.toolbar.previousPage')}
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
                aria-label={t('viewer.toolbar.nextPage')}
                disabled={pageTelemetry.current >= pageTelemetry.total}
                onClick={() => jumpToDocumentPage(pageTelemetry.current + 1)}
              >
                ›
              </button>
            </div>
          ) : (
            <span className={styles.statusBarItem}>
              {mode === 'reflow' ? t('viewer.announce.readerView') : t('viewer.announce.pagesView')}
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
          {fontSubstitutions.length > 0 && (
            <>
              <button
                type="button"
                className={`${styles.statusBarAction} ${styles.statusBarMetaSecondary}`}
                data-testid="font-substitutions-notice"
                title={t('viewer.status.fontSubstitutions', { list: fontSubstitutions.map((f) => `${f.requestedName} → ${f.twinName}`).join(' · ') })}
                onClick={openFontsInInspector}
              >
                {fontSubstitutions.length === 1
                  ? t('viewer.status.fontsSubstituted', { count: 1 })
                  : t('viewer.status.fontsSubstituted', { count: fontSubstitutions.length })}
              </button>
              <span
                className={`${styles.statusDot} ${styles.statusBarMetaSecondary}`}
                aria-hidden="true"
              >
                ·
              </span>
            </>
          )}
          <span
            className={`${styles.statusLocalBadge} ${styles.statusBarMetaSecondary}`}
            title={t('viewer.status.localTitle')}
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
            {t('viewer.status.localOnly')}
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
            aria-label={t('viewer.toolbar.inspectorTitle', { status: integrityLabel })}
            aria-pressed={inspectorOpen}
            title={t('viewer.toolbar.inspectorTitle', { status: integrityLabel })}
            data-integrity-grade={integrity.grade}
            onClick={toggleInspectorPanel}
          >
            <span className={styles.statusIntegrityDot} aria-hidden="true" />
            <span>
              {integrity.grade === 'verified'
                ? t('viewer.status.verified')
                : integrity.grade === 'advisory'
                  ? t('viewer.integrity.advisory')
                  : t('viewer.integrity.degraded')}
            </span>
          </button>
          <span className={styles.statusDot} aria-hidden="true">
            ·
          </span>
          <button
            type="button"
            className={styles.statusBarAction}
            aria-label={t('viewer.shortcuts.open')}
            onClick={() => setShortcutsOpen(true)}
          >
            <span>{t('viewer.status.shortcuts')}</span>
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
          aria-label={t('viewer.xref.preview')}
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
              aria-label={t('viewer.notes.close')}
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
                  aria-label={t('viewer.notes.previous')}
                  disabled={notePopover.prevNoteId === null}
                  onClick={() => stepNotePopover('prev')}
                >
                  ‹ Previous
                </button>
                <button
                  type="button"
                  className={`${styles.button} ${styles.buttonSecondary} ${styles.notePopoverNavButton}`}
                  aria-label={t('viewer.notes.next')}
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
                aria-label={t('viewer.notes.copy')}
                onClick={() => copyNotePopoverText()}
              >
                {noteCopyState === 'copied' ? t('viewer.common.copied') : t('viewer.common.copy')}
              </button>
              <button
                type="button"
                className={styles.button}
                onClick={() => jumpToNote(notePopover.noteId)}
              >
                {t('viewer.notes.jumpToNote')}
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
          aria-label={activeAnnotation.note !== '' ? t('viewer.comments.note') : t('viewer.comments.highlight')}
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
              {activeAnnotation.note !== '' ? t('viewer.comments.note') : t('viewer.comments.highlight')}
              {activeAnnotation.reaction !== undefined && (
                <span className={styles.annReactionBadge} aria-label={`Reaction ${activeAnnotation.reaction}`}>
                  {activeAnnotation.reaction}
                </span>
              )}
            </h2>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={t('viewer.comments.closeHighlight')}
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
              aria-label={t('viewer.comments.highlightNote')}
              placeholder={t('viewer.comments.commentOrNote')}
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
            <div className={styles.annSwatches} role="group" aria-label={t('viewer.annotations.highlightColor')}>
              {ANNOTATION_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={styles.annSwatch}
                  data-annotation-color={c.id}
                  aria-label={t(ANNOTATION_COLOR_KEYS[c.id])}
                  aria-pressed={activeAnnotation.color === c.id}
                  onClick={() => recolorActiveAnnotation(c.id)}
                />
              ))}
            </div>
            <div className={styles.annFormActions}>
              <button
                type="button"
                className={styles.annActionButton}
                aria-label={t('viewer.comments.copyHighlighted')}
                onClick={copyActiveAnnotationQuote}
              >
                {annPopCopyState === 'copied' ? t('viewer.common.copied') : t('viewer.common.copy')}
              </button>
              <button
                type="button"
                className={`${styles.annActionButton} ${styles.annDeleteButton}`}
                aria-label={t('viewer.comments.deleteHighlight')}
                onClick={deleteActiveAnnotation}
              >
                {t('viewer.common.delete')}
              </button>
              {annPopNote.trim() !== activeAnnotation.note ? (
                <button
                  type="button"
                  className={`${styles.annActionButton} ${styles.annPrimaryButton}`}
                  aria-label={t('viewer.comments.saveNote')}
                  onClick={saveActiveAnnotationNote}
                >
                  {t('viewer.common.save')}
                </button>
              ) : (
                <button
                  type="button"
                  className={`${styles.annActionButton} ${styles.annCancelButton}`}
                  onClick={() => closeAnnotationPopover(true)}
                >
                  {t('viewer.common.done')}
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
          aria-label={t('viewer.math.actions')}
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
              aria-label={t('viewer.common.close')}
              onClick={() => closeMathPopover(true)}
            >
              ×
            </button>
          </div>
          <div className={styles.mathPopoverActions}>
            <button type="button" className={styles.button} onClick={() => copyMathAction('mathml')}>
              {t('viewer.math.copyMathML')}
            </button>
            <button
              type="button"
              className={styles.button}
              data-testid="equation-copy-latex"
              onClick={() => copyMathAction('latex')}
            >
              {t('viewer.math.copyLatex')}
            </button>
            <button type="button" className={styles.button} onClick={() => copyMathAction('text')}>
              {t('viewer.math.copyPlainText')}
            </button>
            <button type="button" className={styles.button} onClick={() => copyMathAction('link')}>
              {t('viewer.math.copyLink')}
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
              {t('viewer.menuItems.shortcuts')}
            </h2>
            <button
              type="button"
              className={`${styles.button} ${styles.shortcutsCloseIcon}`}
              aria-label={t('viewer.shortcuts.close')}
              onClick={() => setShortcutsOpen(false)}
            >
              ×
            </button>
          </header>

          <div className={styles.shortcutsBody}>
            <section className={styles.shortcutsGroup} aria-labelledby="shortcuts-group-view">
              <h3 id="shortcuts-group-view" className={styles.shortcutsGroupHeading}>
                {t('viewer.shortcuts.navigation')}
              </h3>
              <dl className={styles.shortcutsLedger}>
                <div className={styles.shortcutsRow}>
                  <dt>{t('viewer.find.label')}</dt>
                  <dd>
                    <span className={styles.shortcutsCombo}>
                      <kbd>Ctrl</kbd>
                      <span className={styles.shortcutsSep}>/</span>
                      <kbd>Cmd</kbd>
                      <span className={styles.shortcutsSep}>+</span>
                      <kbd>F</kbd>
                    </span>
                    <span className={styles.shortcutsOr}>{t('viewer.shortcuts.or')}</span>
                    <kbd>/</kbd>
                  </dd>
                </div>
                <div className={styles.shortcutsRow} data-testid="shortcut-view-1">
                  <dt>{isPresentation ? t('viewer.announce.slidesView') : t('viewer.announce.pagesView')}</dt>
                  <dd>
                    <kbd>1</kbd>
                  </dd>
                </div>
                {!isPresentation && (
                  <div className={styles.shortcutsRow} data-testid="shortcut-view-2">
                    <dt>{t('viewer.announce.readerView')}</dt>
                    <dd>
                      <kbd>2</kbd>
                    </dd>
                  </div>
                )}
                <div className={styles.shortcutsRow} data-testid="shortcut-view-3">
                  <dt>{t('viewer.announce.structureView')}</dt>
                  <dd>
                    <kbd>3</kbd>
                  </dd>
                </div>
                {isPresentation && (
                  <div className={styles.shortcutsRow}>
                    <dt>{t('viewer.shortcuts.previousNextSlide')}</dt>
                    <dd>
                      <span className={styles.shortcutsCombo}>
                        <kbd>←</kbd>
                        <kbd>→</kbd>
                      </span>
                      <span className={styles.shortcutsOr}>{t('viewer.shortcuts.or')}</span>
                      <span className={styles.shortcutsCombo}>
                        <kbd>PgUp</kbd>
                        <kbd>PgDn</kbd>
                      </span>
                    </dd>
                  </div>
                )}
                <div className={styles.shortcutsRow}>
                  <dt>{t('viewer.shortcuts.zoomInOut')}</dt>
                  <dd>
                    <span className={styles.shortcutsCombo}>
                      <kbd>+</kbd>
                      <kbd>−</kbd>
                    </span>
                  </dd>
                </div>
                <div className={styles.shortcutsRow}>
                  <dt>{t('viewer.shortcuts.resetZoom')}</dt>
                  <dd>
                    <kbd>0</kbd>
                  </dd>
                </div>
              </dl>
            </section>

            {!isPresentation && (
              <section className={styles.shortcutsGroup} aria-labelledby="shortcuts-group-reader">
                <h3 id="shortcuts-group-reader" className={styles.shortcutsGroupHeading}>
                  {t('viewer.shortcuts.readerNavigation')}
                </h3>
                <dl className={styles.shortcutsLedger}>
                  {(
                    [
                      ['H', 'viewer.shortcuts.readerNavHeading'],
                      ['T', 'viewer.shortcuts.readerNavTable'],
                      ['F', 'viewer.shortcuts.readerNavFootnote'],
                      ['G', 'viewer.shortcuts.readerNavFigure'],
                      ['M', 'viewer.shortcuts.readerNavMath'],
                    ] as const
                  ).map(([key, labelKey]) => (
                    <div className={styles.shortcutsRow} key={key} data-testid={`shortcut-reader-nav-${key.toLowerCase()}`}>
                      <dt>{t(labelKey)}</dt>
                      <dd>
                        <kbd>{key}</kbd>
                        <span className={styles.shortcutsSep}>/</span>
                        <span className={styles.shortcutsCombo}>
                          <kbd>Shift</kbd>
                          <span className={styles.shortcutsSep}>+</span>
                          <kbd>{key}</kbd>
                        </span>
                      </dd>
                    </div>
                  ))}
                </dl>
                <p style={{ margin: '0.5rem 0 0', fontSize: '0.8125rem' }}>{t('viewer.shortcuts.readerNavHint')}</p>
              </section>
            )}

            <section className={styles.shortcutsGroup} aria-labelledby="shortcuts-group-workspace">
              <h3 id="shortcuts-group-workspace" className={styles.shortcutsGroupHeading}>
                {t('viewer.shortcuts.workspace')}
              </h3>
              <dl className={styles.shortcutsLedger}>
                {docHasMarkup && (
                  <div className={styles.shortcutsRow} data-testid="shortcut-markup-toggle">
                    <dt>{t('viewer.shortcuts.trackedChanges')}</dt>
                    <dd>
                      <kbd>M</kbd>
                    </dd>
                  </div>
                )}
                <div className={styles.shortcutsRow} data-testid="shortcut-read-aloud">
                  <dt>{t('viewer.shortcuts.readAloud')}</dt>
                  <dd>
                    <kbd>R</kbd>
                  </dd>
                </div>
                <div className={styles.shortcutsRow}>
                  <dt>{t('viewer.toolbar.inspectorPanel')}</dt>
                  <dd>
                    <kbd>I</kbd>
                  </dd>
                </div>
                <div className={styles.shortcutsRow}>
                  <dt>{t('viewer.menuItems.shortcuts')}</dt>
                  <dd>
                    <kbd>?</kbd>
                  </dd>
                </div>
                <div className={styles.shortcutsRow}>
                  <dt>{t('viewer.shortcuts.closePanel')}</dt>
                  <dd>
                    <kbd>Esc</kbd>
                  </dd>
                </div>
              </dl>
              {(flowDoc !== null || isPdf) && (
                <p
                  style={{ margin: '0.5rem 0 0', fontSize: '0.8125rem' }}
                  data-testid="shortcuts-m-key-note"
                >
                  {t('viewer.shortcuts.mKeyNote')}
                </p>
              )}
            </section>
          </div>

          <footer className={styles.shortcutsDialogFooter}>
            <button
              type="button"
              className={`${styles.button} ${styles.shortcutsDoneButton}`}
              onClick={() => setShortcutsOpen(false)}
            >
              {t('viewer.common.done')}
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
          aria-label={t('viewer.present.mode')}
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
              aria-label={t('viewer.present.speakerNotes')}
              data-testid="presenter-notes-panel"
            >
              <h2 className={styles.presentationNotesTitle}>{t('viewer.present.speakerNotes')}</h2>
              <p>{activeSlideHasSpeakerNotes ? activeSlideSpeakerNotesText : t('viewer.present.noNotes')}</p>
              <p className={styles.presentationNextPreview} data-testid="presenter-next-slide">
                <span>{t('viewer.present.nextLabel')}</span>
                {nextSlideInSequence === undefined
                  ? t('viewer.present.endOfShow')
                  : nextSlideInSequence.title ?? t('viewer.outline.slideNumber', { n: (sequence[sequencePos + 1] ?? 0) + 1 })}
              </p>
            </aside>
          )}
          <div className={styles.presentationBar} role="toolbar" aria-label={t('viewer.present.controls')}>
            <button
              type="button"
              className={styles.button}
              disabled={!(doc.showSettings?.loop === true && sequence.length > 1) && sequencePos <= 0 && buildStep <= 0}
              onClick={() => stepPlayback(-1, true)}
            >
              {t('viewer.present.previous')}
            </button>
            <span className={styles.slideCounter} aria-live="polite">
              {t('viewer.present.slideOf', { current: sequencePos + 1, total: sequence.length })}
            </span>
            {activeBuildGroups.length > 0 && (
              <span className={styles.stepBadge} data-testid="build-step-badge">
                {t('viewer.present.step', { current: buildStep, total: activeBuildGroups.length })}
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
              {t('viewer.present.next')}
            </button>
            <button
              type="button"
              className={styles.button}
              data-testid="presenter-notes-toggle"
              aria-pressed={presentationNotesOpen}
              onClick={() => setPresentationNotesOpen((open) => !open)}
            >
              {t('viewer.present.notes')}
            </button>
            <button type="button" className={styles.button} onClick={() => exitPresentation()}>
              {t('viewer.present.exit')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
