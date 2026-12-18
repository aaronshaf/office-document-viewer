import type { TFunction } from 'i18next';
import type {
  BlockNode,
  CommentEntry,
  FlowDocumentIR,
  InlineNode,
  OfficeDocumentIR,
} from '@office-document-viewer/core';
import type { RenderMode } from '@office-document-viewer/renderer';
import type { AnnotationColor, ReaderAnnotation } from '../../lib/annotations';
import { pdfPageDomId } from '../../lib/outline';
import type { PdfFormValues } from '../../lib/pdfForms';
import type { ReaderNavKind, ReaderNavMessages } from '../../lib/readerNav';
import type { StructureNode } from '../../lib/structureTree';

export const ZOOM_STEPS = [40, 50, 75, 90, 100, 115, 125, 150, 175, 200] as const;
export const MIN_ZOOM: number = ZOOM_STEPS[0];
export const MAX_ZOOM: number = ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 200;
export const DEFAULT_ZOOM = 100;
const RULER_STORAGE_KEY = 'odv-show-ruler';

/**
 * Smallest zoom Fit-to-Width may pick. Phones need it: a 1920pt Keynote slide (2560px) fits a 390px
 * viewport only at ~14%, which a higher floor would push back into overflow.
 */
export const MIN_FIT_ZOOM = 10;
/** Sub-{@link MIN_ZOOM} rungs, so stepping from a fit zoom such as 14% walks 15 → 20 → … → 40 instead of jumping. */
const SUB_MIN_ZOOM_STEPS = [15, 20, 25, 30] as const;

export function stepZoomValue(currentZoom: number, direction: -1 | 1): number {
  if (currentZoom < MIN_ZOOM) {
    return direction < 0
      ? ([MIN_FIT_ZOOM, ...SUB_MIN_ZOOM_STEPS].reverse().find((step) => step < currentZoom) ?? MIN_FIT_ZOOM)
      : ([...SUB_MIN_ZOOM_STEPS, ...ZOOM_STEPS].find((step) => step > currentZoom) ?? MIN_ZOOM);
  }
  return direction < 0
    ? ([...ZOOM_STEPS].reverse().find((step) => step < currentZoom) ?? MIN_ZOOM)
    : (ZOOM_STEPS.find((step) => step > currentZoom) ?? MAX_ZOOM);
}

/** The page ruler defaults to visible; storage can be missing or blocked, so every access is guarded. */
export function readStoredRulerVisible(): boolean {
  try {
    return typeof window === 'undefined' || window.localStorage.getItem(RULER_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function writeStoredRulerVisible(visible: boolean): void {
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
export const PRESENTATION_FIT_RESERVE_PX = 112;
export const DOCUMENT_FIT_RESERVE_PX = 64;
/** Phone (≤ this width) Fit-to-Width slack for a slide stage: 8px × 2 side padding plus shadow/zoom-rounding slack. */
export const MOBILE_PRESENTATION_FIT_RESERVE_PX = 28;
/** Phone Fit-to-Width slack for paginated / page-sheet / PDF / XPS pages: 4px × 2 stage padding plus slack. */
export const MOBILE_DOCUMENT_FIT_RESERVE_PX = 24;
/** Widest viewport still treated as a phone for Fit-to-Width sizing (matches {@link MOBILE_BREAKPOINT_QUERY}). */
export const MOBILE_FIT_MAX_WIDTH_PX = 768;
/** Desktop cap on slide width so a 1920pt/960pt slide never sprawls wall-to-wall on a monitor. */
export const DESKTOP_PRESENTATION_MAX_WIDTH_PX = 1020;
/** Desktop cap on portrait page width: Letter (816px) and A4 (794px) stay at 100%, oversized A3 shrinks. */
export const DESKTOP_PORTRAIT_DOCUMENT_MAX_WIDTH_PX = 860;
/** Desktop cap on landscape page width (e.g. 720×540pt slide-aspect XPS/PDF = 960px). */
export const DESKTOP_LANDSCAPE_DOCUMENT_MAX_WIDTH_PX = 960;
/** Landscape pages whose width:height ratio is at least this also fit vertically on desktop. */
const LANDSCAPE_FIT_HEIGHT_ASPECT = 1.2;
/** Landscape pages must be wider than tall by this ratio to count as landscape for sizing. */
const LANDSCAPE_DETECT_ASPECT = 1.1;
/** Desktop presentations: vertical room kept free for slide chrome and workspace padding. */
const PRESENTATION_FIT_VERTICAL_RESERVE_PX = 120;
const PRESENTATION_FIT_MIN_HEIGHT_PX = 320;
/** Desktop landscape documents: vertical room kept free, and the minimum height they fit into. */
const LANDSCAPE_FIT_VERTICAL_RESERVE_PX = 96;
const LANDSCAPE_FIT_MIN_HEIGHT_PX = 420;
/** Fallback page size (US Letter, portrait) for flow documents that carry no section page setup. */
const FLOW_FALLBACK_PAGE_PT = { widthPt: 612, heightPt: 792 } as const;
const PT_TO_CSS_PX = 96 / 72;
export const MOBILE_BREAKPOINT_QUERY = '(max-width: 768px)';
export const PRESENTATION_SWIPE_MIN_PX = 48;
export const PRESENTATION_SWIPE_HORIZONTAL_RATIO = 1.4;

/**
 * Natural page (or slide) size in points: the largest width and height across the document, so one
 * oversized section or page sets the fit for the whole document. Flow documents without a section
 * fall back to US Letter portrait.
 */
export function naturalPageSizePt(doc: OfficeDocumentIR): { readonly widthPt: number; readonly heightPt: number } {
  if (doc.kind === 'presentation') {
    return { widthPt: doc.slideWidthPt, heightPt: doc.slideHeightPt };
  }
  const sizes =
    doc.kind === 'pdf'
      ? doc.pages.map((page) => ({ widthPt: page.widthPt, heightPt: page.heightPt }))
      : doc.sections.map((section) => ({
          widthPt: section.pageSetup.widthPt,
          heightPt: section.pageSetup.heightPt,
        }));
  if (sizes.length === 0) {
    return FLOW_FALLBACK_PAGE_PT;
  }
  let widthPt = 0;
  let heightPt = 0;
  for (const size of sizes) {
    widthPt = Math.max(widthPt, size.widthPt);
    heightPt = Math.max(heightPt, size.heightPt);
  }
  return widthPt > 0 && heightPt > 0 ? { widthPt, heightPt } : FLOW_FALLBACK_PAGE_PT;
}

/**
 * Default Fit-to-Width zoom (percent) for a document in a workspace of the given CSS-pixel size.
 *
 * - Phones (≤ {@link MOBILE_FIT_MAX_WIDTH_PX}): fill the width less a small reserve. Height is ignored.
 * - Desktop presentations: cap the slide at {@link DESKTOP_PRESENTATION_MAX_WIDTH_PX} wide and fit it
 *   vertically, so a whole slide is visible on a laptop without wall-to-wall stretching.
 * - Desktop landscape pages: cap the width and, for slide-like aspect ratios, fit vertically.
 * - Desktop portrait pages: cap the width so oversized paper shrinks while Letter/A4 stay at 100%.
 *
 * Never upscales above {@link DEFAULT_ZOOM}; never drops below {@link MIN_FIT_ZOOM}. A zero or unknown
 * `workspaceHeight` skips the vertical constraint.
 */
export function computeSmartFitZoom(
  doc: OfficeDocumentIR,
  workspaceWidth: number,
  workspaceHeight: number,
): number {
  if (!(workspaceWidth > 0)) {
    return DEFAULT_ZOOM;
  }
  const { widthPt, heightPt } = naturalPageSizePt(doc);
  const targetWidthPx = widthPt * PT_TO_CSS_PX;
  const targetHeightPx = heightPt * PT_TO_CSS_PX;
  const hasHeight = workspaceHeight > 0;
  const isPresentation = doc.kind === 'presentation';

  let scale: number;
  if (workspaceWidth <= MOBILE_FIT_MAX_WIDTH_PX) {
    const reservePx = isPresentation ? MOBILE_PRESENTATION_FIT_RESERVE_PX : MOBILE_DOCUMENT_FIT_RESERVE_PX;
    scale = (workspaceWidth - reservePx) / targetWidthPx;
  } else if (isPresentation) {
    const maxWidthPx = Math.min(workspaceWidth - PRESENTATION_FIT_RESERVE_PX, DESKTOP_PRESENTATION_MAX_WIDTH_PX);
    const maxHeightPx = hasHeight
      ? Math.max(PRESENTATION_FIT_MIN_HEIGHT_PX, workspaceHeight - PRESENTATION_FIT_VERTICAL_RESERVE_PX)
      : Number.POSITIVE_INFINITY;
    scale = Math.min(maxWidthPx / targetWidthPx, maxHeightPx / targetHeightPx);
  } else if (heightPt > 0 && widthPt > heightPt * LANDSCAPE_DETECT_ASPECT) {
    const maxWidthPx = Math.min(workspaceWidth - DOCUMENT_FIT_RESERVE_PX, DESKTOP_LANDSCAPE_DOCUMENT_MAX_WIDTH_PX);
    const fitsHeight = hasHeight && widthPt / heightPt >= LANDSCAPE_FIT_HEIGHT_ASPECT;
    const maxHeightPx = fitsHeight
      ? Math.max(LANDSCAPE_FIT_MIN_HEIGHT_PX, workspaceHeight - LANDSCAPE_FIT_VERTICAL_RESERVE_PX)
      : Number.POSITIVE_INFINITY;
    scale = Math.min(maxWidthPx / targetWidthPx, maxHeightPx / targetHeightPx);
  } else {
    const maxWidthPx = Math.min(workspaceWidth - DOCUMENT_FIT_RESERVE_PX, DESKTOP_PORTRAIT_DOCUMENT_MAX_WIDTH_PX);
    scale = maxWidthPx / targetWidthPx;
  }

  const raw = Math.floor(scale * 100);
  return Math.max(MIN_FIT_ZOOM, Math.min(DEFAULT_ZOOM, raw));
}

export function isMobileViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(MOBILE_BREAKPOINT_QUERY).matches
    : false;
}

/** True when the IR carries any tracked change (`w:ins`/`w:del`) or non-empty comments. */
export function hasMarkup(doc: OfficeDocumentIR): boolean {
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

export type SlideView = 'scroll' | 'single';

export interface MathPopover {
  /** DOM id of the equation (`odv-eq-N`), used for deep links. */
  readonly id: string;
  readonly title: string;
  readonly top: number;
  readonly left: number;
  readonly width: number;
}

export interface NotePopover {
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

export interface XrefPreview {
  readonly label: string;
  readonly snippet: string;
  readonly top: number;
  readonly left: number;
  readonly width: number;
}

export const POPOVER_WIDTH_PX = 360;
export const POPOVER_MAX_HEIGHT_PX = 320;
export const NOTE_COPY_FEEDBACK_MS = 1600;
const POPOVER_MARGIN_PX = 12;
export const MATH_POPOVER_WIDTH_PX = 320;
export const MATH_POPOVER_HEIGHT_PX = 168;
export const XREF_PREVIEW_WIDTH_PX = 300;
export const XREF_PREVIEW_MAX_HEIGHT_PX = 120;
export const XREF_OPEN_DELAY_MS = 150;
const XREF_SNIPPET_MAX = 220;

export function assignAcademicAnchors(stage: HTMLElement): void {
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
export function labelNamelessLinks(stage: HTMLElement): void {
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
export function scrollToLocationHash(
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
export function replaceLocationHash(id: string): void {
  try {
    window.history.replaceState(null, '', `#${id}`);
  } catch {
    // Sandboxed contexts can reject history changes; the jump itself still works.
  }
}

export function flashJumpTarget(element: HTMLElement): void {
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

export function plainTextFromInlines(nodes: readonly InlineNode[]): string {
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

export function plainTextFromBlocks(blocks: readonly BlockNode[]): string {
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

export function truncateNoteLabel(text: string, max = 72): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

/** A user reaction with no written comment: it lives as a margin pill, not as a Comments card. */
export function isReactionOnlyAnnotation(annotation: ReaderAnnotation): boolean {
  return (
    annotation.reaction !== undefined && annotation.reaction !== '' && annotation.note.trim() === ''
  );
}

/** Margin pill for one emoji reaction, grouping identical emoji that sit close together. */
export interface MarginReactionPill {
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

export interface MarginNoteItem {
  readonly id: string;
  readonly color: AnnotationColor;
  readonly note: string;
  readonly top: number;
  readonly left: number;
}

export const MARGIN_PILL_HEIGHT_PX = 26;
export const MARGIN_PILL_GAP_PX = 6;
export const MARGIN_PILL_GROUP_PX = 14;
export const MARGIN_PILL_MIN_GUTTER_PX = 56;
export const PAGE_SURFACE_SELECTOR = '.odv-page, .odv-pdf-page, .odv-page-sheet, .odv-slide, .odv-mode-reflow';

const COMMENT_AVATAR_TONES = 6;

/** Deterministic tone index so one author always keeps the same avatar colour. */
export function commentAvatarTone(author: string): number {
  let hash = 0;
  for (const char of author) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  }
  return hash % COMMENT_AVATAR_TONES;
}

/** First letter of the author's name (or their initials for a "Given Family" pair). */
export function commentAvatarInitial(author: string, initials: string | undefined): string {
  const fromInitials = initials?.trim();
  const source = fromInitials !== undefined && fromInitials !== '' ? fromInitials : author;
  const first = Array.from(source.trim())[0];
  return first === undefined ? '?' : first.toLocaleUpperCase();
}

/** Short quiet date ("Mar 4, 2024"); an unparseable stamp is dropped rather than shown raw. */
export function formatCommentDate(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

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

export function resolveXrefTarget(
  stage: HTMLElement,
  hashId: string,
  t: Translate,
): { label: string; snippet: string } | null {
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

export function isInternalXrefLink(link: HTMLAnchorElement): boolean {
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

export type NoteKind = 'footnote' | 'endnote';

export interface RenderedNoteContent {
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

export function readRenderedNote(stage: HTMLElement, noteId: string): RenderedNoteContent | null {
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

export function buildNotePopoverFields(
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

export interface AnnotationPopover {
  readonly id: string;
  readonly top: number;
  readonly left: number;
  readonly width: number;
}

export const ANNOTATION_POPOVER_MAX_HEIGHT_PX = 380;
export const ANNOTATION_POPOVER_WIDTH_PX = 340;

/** Positions a popover under (or above) its anchor, clamped inside the workspace/viewport bounds. */
export function placePopover(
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

export interface SelectionStats {
  readonly text: string;
}

export type SelectionCopyState = 'idle' | 'copied' | 'failed';
export type SelectionCopyKind = 'copy' | 'quote' | 'lines';

export const SELECTION_COPY_FEEDBACK_MS = 1600;

/** Null when the selection is empty or whitespace-only. */
export function computeSelectionStats(text: string): SelectionStats | null {
  const trimmed = text.trim();
  if (trimmed === '') {
    return null;
  }
  return { text };
}

export const EMPTY_ANNOTATIONS: readonly ReaderAnnotation[] = [];
export const EMPTY_PDF_FORM_VALUES: PdfFormValues = Object.freeze({}) as PdfFormValues;
export const ANNOTATION_STATUS_MS = 2600;

/** Groups threaded Word comments: replies nest under an existing parent; orphans stay top-level. */
export function groupCommentThreads(comments: Readonly<Record<string, CommentEntry>> | undefined): {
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

const READER_NAV_KINDS: readonly ReaderNavKind[] = ['heading', 'table', 'footnote', 'figure', 'math'];

/** Builds the Reader-navigation announcement templates from the active locale. */
export function readerNavMessages(t: (key: string) => string): ReaderNavMessages {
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

export type DocumentMenuId = 'file' | 'view' | 'tools' | 'help';

export type DocumentMenuEntry =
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

export type Translate = TFunction;

export const ANNOTATION_COLOR_KEYS: Record<AnnotationColor, string> = {
  amber: 'viewer.colors.amber',
  sage: 'viewer.colors.sage',
  rose: 'viewer.colors.rose',
  sky: 'viewer.colors.sky',
};

export const DOCUMENT_MENUS: readonly { readonly id: DocumentMenuId; readonly labelKey: string }[] = [
  { id: 'file', labelKey: 'viewer.menu.file' },
  { id: 'view', labelKey: 'viewer.menu.view' },
  { id: 'tools', labelKey: 'viewer.menu.tools' },
  { id: 'help', labelKey: 'viewer.menu.help' },
];

export const MENU_WIDTH = 272;

/** Visual state mirrored into the URL (`mode`, `zoom`, `page`, `slide`, `pos`) so links restore the same view. */
export interface ViewerUrlViewState {
  readonly mode?: 'page-sheet' | 'paginated' | 'reflow' | 'structure';
  readonly zoom?: number | 'fit';
  readonly page?: number;
  readonly slide?: number;
  readonly pos?: number;
  /** Squashed text at the top of the viewport (see `lib/viewAnchor.ts`); wins over `pos` and `page` when present. */
  readonly b?: string;
}

/** Latest visual state, read by the debounced URL sync without re-running effects on every scroll frame. */
export interface ViewStateSnapshot {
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
export function initialRenderMode(
  doc: OfficeDocumentIR,
  viewState: ViewerUrlViewState | undefined,
): RenderMode {
  // Slides are fixed-size and have no Reader layout (the Pages/Reader toggle is hidden for them), so they always
  // open in Slides with fit-to-width. Reader would draw them at natural width and overflow a phone.
  if (doc.kind === 'presentation') {
    return 'paginated';
  }
  if (viewState?.mode === 'reflow') {
    return 'reflow';
  }
  if (viewState?.mode === 'paginated' || viewState?.mode === 'page-sheet') {
    return doc.kind === 'pdf' ? 'page-sheet' : 'paginated';
  }
  return isMobileViewport() ? 'reflow' : doc.kind === 'pdf' ? 'page-sheet' : 'paginated';
}

export function initialFitToWidth(viewState: ViewerUrlViewState | undefined): boolean {
  return typeof viewState?.zoom === 'number' ? false : true;
}

export function initialManualZoom(viewState: ViewerUrlViewState | undefined): number {
  return typeof viewState?.zoom === 'number' ? clampRestoredZoom(viewState.zoom) : DEFAULT_ZOOM;
}

export function initialSlideIndex(doc: OfficeDocumentIR, viewState: ViewerUrlViewState | undefined): number {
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
export function viewUrlStateFor(
  snapshot: ViewStateSnapshot,
  workspace: HTMLElement | null,
  anchor?: { readonly b?: string; readonly page?: number },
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
    ...(!reflow && snapshot.pageCurrent !== null
      ? { page: snapshot.pageCurrent }
      : reflow && anchor?.page !== undefined
        ? { page: anchor.page }
        : {}),
    ...(ratio > 0.005 ? { pos: Math.round(ratio * 1000) / 1000 } : {}),
    ...(ratio > 0.005 && anchor?.b !== undefined ? { b: anchor.b } : {}),
  };
}

/** Frames to wait for a Structure jump target to mount (the document remounts when the render mode changes). */
export const STRUCTURE_JUMP_MAX_FRAMES = 60;

/** Milliseconds a Structure jump keeps its highlight. */
export const STRUCTURE_JUMP_HIGHLIGHT_MS = 2400;

/** Split View is a desktop-only layout. */
export const SPLIT_VIEW_MIN_WIDTH_PX = 960;
export const SPLIT_PANE_DEFAULT_PX = 360;
export const SPLIT_PANE_MIN_PX = 320;
export const SPLIT_PANE_MAX_PX = 520;

/** A Structure jump waiting for the stage to show the document. */
export interface PendingStructureJump {
  readonly node: StructureNode;
  readonly focus: boolean;
  /** Presentations: the slide has been requested; the element is resolved on later frames. */
  slideRequested: boolean;
}

export function slideNumberOf(node: StructureNode): number | null {
  if (node.slideNumber !== undefined) {
    return node.slideNumber;
  }
  const match = /^slide-(\d+)$/.exec(node.targetId ?? '');
  return match === null ? null : Number(match[1]);
}

const NATIVELY_FOCUSABLE = 'a[href],button,input,select,textarea,summary,[tabindex]';

/** Focuses a rendered element, making it programmatically focusable first when it is not. */
export function focusRenderedElement(el: HTMLElement): void {
  if (!el.matches(NATIVELY_FOCUSABLE)) {
    el.setAttribute('tabindex', '-1');
  }
  el.focus({ preventScroll: true });
}

export function matchesWideViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia(`(min-width: ${SPLIT_VIEW_MIN_WIDTH_PX}px)`).matches;
}

/**
 * Shared width for the Pages · Reader · Structure segments, so selecting a different segment (which changes
 * the label weight) never reflows the toolbar.
 */
export const SEGMENT_BUTTON_STYLE = { minWidth: '6.5rem' } as const;

export const VIEW_SYNC_SCROLL_DEBOUNCE_MS = 250;
export const VIEW_SYNC_CHANGE_DEBOUNCE_MS = 60;

/** Locates a rendered PDF or paginated flow page element inside `stage` for a 1-based page number. */
export function findRenderedPageElement(stage: HTMLElement, pageNumber: number): HTMLElement | undefined {
  return (
    stage.querySelector<HTMLElement>(`#${CSS.escape(pdfPageDomId(pageNumber))}`) ??
    stage.querySelector<HTMLElement>(
      `.odv-pdf-page[data-page-number="${pageNumber}"], .odv-page[data-page-number="${pageNumber}"]`,
    ) ??
    stage.querySelectorAll<HTMLElement>('.odv-pdf-page, .odv-page')[pageNumber - 1]
  );
}
