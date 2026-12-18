/**
 * DOM side of the semantic reading-position anchor (see `viewAnchor.ts`): finds the text block and character at
 * the top of the viewport (or at the user's selection / caret), and scrolls a freshly mounted rendering so that
 * the same text lands at the same screen offset.
 */
import {
  ANCHOR_SNIPPET_CHARS,
  locateAnchor,
  ordinalOf,
  squash,
  type AnchorBlock,
  type AnchorMatch,
  type AnchorPoint,
  type ViewAnchor,
} from './viewAnchor';

/** Leaf text containers: Pages (PDF `.odv-pdf-sem-block`, flow `p`/`li`/`td`) and Reader share them. */
const BLOCK_SELECTOR =
  'p,h1,h2,h3,h4,h5,h6,li,td,th,pre,figcaption,dt,dd,blockquote,.odv-pdf-sem-block,[role="heading"]';

/** Repeated page furniture and out-of-flow text never anchor a position. */
const EXCLUDED_SELECTOR =
  'header.odv-header,footer,.odv-footnotes,.odv-fn-body,.odv-visually-hidden,[aria-hidden="true"],nav,.odv-page-footnotes,.odv-slide-speaker-notes';

const HEADING_TAG = /^H[1-6]$/;

/** Extra probes kept after the primary one (running headers and page numbers may not exist in the other mode). */
const ALTERNATE_PROBES = 4;

/** Blocks starting within this many px of the topmost visible block count as "at the top" (column ties). */
const TOP_TIE_PX = 30;

export interface DomBlock extends AnchorBlock {
  /** The elements that make up the block: one for ordinary text blocks, several adjacent line spans for PDF text
   *  that has no semantic wrapper (code listings, figure labels). */
  readonly els: readonly HTMLElement[];
}

/** Union of the element rects of a block (viewport coordinates). */
function blockRect(block: { readonly els: readonly HTMLElement[] }): { top: number; bottom: number; height: number } {
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const el of block.els) {
    const r = el.getBoundingClientRect();
    if (r.height > 0) {
      top = Math.min(top, r.top);
      bottom = Math.max(bottom, r.bottom);
    }
  }
  return top > bottom ? { top: 0, bottom: 0, height: 0 } : { top, bottom, height: bottom - top };
}

function spanGroupKey(el: HTMLElement): string {
  return `${el.dataset['pdfPage'] ?? ''}|${el.dataset['pdfCol'] ?? ''}|${el.dataset['pdfPara'] ?? ''}`;
}

function pageOf(el: HTMLElement): number | undefined {
  const holder = el.closest<HTMLElement>('[data-page],[data-page-number]');
  if (holder === null) {
    return undefined;
  }
  const raw = holder.getAttribute('data-page') ?? holder.getAttribute('data-page-number');
  const n = raw === null ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

/**
 * Text blocks of a rendered document in DOM (= reading) order, with squashed text and page. No layout needed.
 * PDF Pages text outside any semantic wrapper is grouped by its paragraph key so it can anchor too.
 */
export function collectDomBlocks(root: ParentNode): DomBlock[] {
  const blocks: DomBlock[] = [];
  let group: { key: string; els: HTMLElement[] } | null = null;
  const flushGroup = (): void => {
    if (group === null) {
      return;
    }
    const first = group.els[0];
    const text = squash(group.els.map((e) => e.textContent ?? '').join(' '));
    if (first !== undefined && text !== '') {
      const page = pageOf(first);
      blocks.push({ els: group.els, text, ...(page !== undefined ? { page } : {}), isHeading: false });
    }
    group = null;
  };
  for (const el of root.querySelectorAll<HTMLElement>(`${BLOCK_SELECTOR},.odv-pdf-span`)) {
    if (el.matches('.odv-pdf-span') && !el.matches(BLOCK_SELECTOR)) {
      if (el.parentElement?.closest(BLOCK_SELECTOR) !== null && el.parentElement !== null) {
        continue; // text of an enclosing block
      }
      if (el.closest(EXCLUDED_SELECTOR) !== null) {
        continue;
      }
      const key = spanGroupKey(el);
      if (group !== null && group.key === key) {
        group.els.push(el);
      } else {
        flushGroup();
        group = { key, els: [el] };
      }
      continue;
    }
    flushGroup();
    if (el.querySelector(BLOCK_SELECTOR) !== null || el.closest(EXCLUDED_SELECTOR) !== null) {
      continue;
    }
    const text = squash(el.textContent ?? '');
    if (text === '') {
      continue;
    }
    const page = pageOf(el);
    blocks.push({
      els: [el],
      text,
      ...(page !== undefined ? { page } : {}),
      isHeading: HEADING_TAG.test(el.tagName) || el.getAttribute('role') === 'heading',
    });
  }
  flushGroup();
  return blocks;
}

function textNodesOf(els: readonly Element[]): Text[] {
  const nodes: Text[] = [];
  for (const el of els) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      nodes.push(n as Text);
    }
  }
  return nodes;
}

function charRect(node: Text, index: number): DOMRect | null {
  const range = document.createRange();
  const limit = Math.min(node.length, index + 8);
  for (let i = index; i < limit; i += 1) {
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    const rects = range.getClientRects();
    for (const rect of rects) {
      if (rect.height > 0) {
        return rect;
      }
    }
  }
  return null;
}

/** First index in [0, length) where `pred` holds, assuming it is monotone (false… then true…); `length` if never. */
function firstWhere(length: number, pred: (i: number) => boolean): number {
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pred(mid)) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

interface TextPosition {
  /** Offset into the block's squashed text. */
  readonly offset: number;
  /** Viewport-relative top of that character (px). */
  readonly top: number;
}

/**
 * The first character of `block` that starts a line fully inside the viewport (falling back to the first
 * partially visible line), expressed as a squashed offset plus its screen position.
 */
function firstVisiblePosition(block: readonly HTMLElement[], viewportTop: number): TextPosition | null {
  let acc = 0;
  let partial: TextPosition | null = null;
  const range = document.createRange();
  for (const node of textNodesOf(block)) {
    const len = node.length;
    if (len === 0) {
      continue;
    }
    range.selectNodeContents(node);
    const whole = range.getBoundingClientRect();
    if (whole.height > 0 && whole.bottom > viewportTop + 1) {
      const fullyVisible = firstWhere(len, (i) => {
        const r = charRect(node, i);
        return r === null ? false : r.top >= viewportTop - 2;
      });
      if (fullyVisible < len) {
        const r = charRect(node, fullyVisible);
        if (r !== null) {
          return { offset: acc + squash(node.data.slice(0, fullyVisible)).length, top: r.top };
        }
      }
      if (partial === null) {
        const part = firstWhere(len, (i) => {
          const r = charRect(node, i);
          return r === null ? false : r.bottom > viewportTop + 1;
        });
        const r = part < len ? charRect(node, part) : null;
        if (r !== null) {
          partial = { offset: acc + squash(node.data.slice(0, part)).length, top: r.top };
        }
      }
    }
    acc += squash(node.data).length;
  }
  return partial;
}

/** Viewport rect of the character at `offset` in the block's squashed text. */
function rectAtSquashedOffset(block: readonly HTMLElement[], offset: number): DOMRect | null {
  let acc = 0;
  let last: DOMRect | null = null;
  for (const node of textNodesOf(block)) {
    const data = node.data;
    for (let i = 0; i < data.length; ) {
      const cp = data.codePointAt(i) ?? 0;
      const step = cp > 0xffff ? 2 : 1;
      const piece = squash(data.slice(i, i + step));
      if (piece.length > 0 && acc >= offset) {
        const r = charRect(node, i);
        if (r !== null) {
          return r;
        }
      }
      acc += piece.length;
      i += step;
    }
    const whole = document.createRange();
    whole.selectNodeContents(node);
    const wr = whole.getBoundingClientRect();
    if (wr.height > 0) {
      last = wr;
    }
  }
  return last ?? block[0]?.getBoundingClientRect() ?? null;
}

function squashedOffsetOfPoint(block: readonly HTMLElement[], container: Node, offset: number): number {
  const range = document.createRange();
  range.setStart(block[0] ?? container, 0);
  range.setEnd(container, offset);
  return squash(range.toString()).length;
}

function snippetAt(text: string, offset: number): string {
  return text.slice(offset, offset + ANCHOR_SNIPPET_CHARS);
}

function nearestHeadingBefore(blocks: readonly DomBlock[], index: number): string | undefined {
  for (let i = index; i >= 0; i -= 1) {
    const b = blocks[i];
    if (b !== undefined && b.isHeading === true) {
      return b.text.slice(0, 60);
    }
  }
  return undefined;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/**
 * Describes the current reading position: the selection or caret when it is on screen, otherwise the first line
 * at the top of the viewport. Returns null when nothing is measurable (hidden stage, empty document).
 */
export function captureViewAnchor(workspace: HTMLElement, stage: HTMLElement): ViewAnchor | null {
  const wsRect = workspace.getBoundingClientRect();
  if (wsRect.height <= 0 || wsRect.width <= 0) {
    return null;
  }
  const blocks = collectDomBlocks(stage);
  if (blocks.length === 0) {
    return null;
  }
  const top = wsRect.top;
  const bottom = wsRect.bottom;
  const height = wsRect.height;

  const probes: { index: number; position: TextPosition }[] = [];
  let selectionProbe = false;

  // A selection (or caret) that is on screen wins: the user is looking at it.
  const selection = window.getSelection();
  if (selection !== null && selection.rangeCount > 0 && stage.contains(selection.anchorNode)) {
    const range = selection.getRangeAt(0);
    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as Element)
        : range.startContainer.parentElement;
    const index = blocks.findIndex((b) => startEl !== null && b.els.some((e) => e.contains(startEl)));
    const block = index >= 0 ? blocks[index] : undefined;
    if (block !== undefined) {
      const rect = range.getClientRects()[0] ?? block.els[0]?.getBoundingClientRect();
      if (rect !== undefined && rect.bottom > top && rect.top < bottom - 8) {
        selectionProbe = true;
        probes.push({
          index,
          position: {
            offset: squashedOffsetOfPoint(block.els, range.startContainer, range.startOffset),
            top: rect.top,
          },
        });
      }
    }
  }

  // Blocks visible in the viewport, topmost first (a block spanning the top edge beats one that starts below it).
  const visible: { index: number; visibleTop: number }[] = [];
  blocks.forEach((b, index) => {
    const r = blockRect(b);
    if (r.height > 0 && r.bottom > top + 1 && r.top < bottom) {
      visible.push({ index, visibleTop: Math.max(r.top, top) });
    }
  });
  visible.sort((a, b) => a.visibleTop - b.visibleTop || a.index - b.index);
  // Multi-column pages show several block starts at about the same height: reading order decides among them
  // (left column before right), not a few pixels of difference in where the first line happens to sit.
  const firstTop = visible[0]?.visibleTop;
  if (firstTop !== undefined) {
    const tied = visible.filter((v) => v.visibleTop - firstTop <= TOP_TIE_PX);
    const earliest = tied.reduce((best, v) => (v.index < best.index ? v : best));
    visible.splice(visible.indexOf(earliest), 1);
    visible.unshift(earliest);
  }

  for (const v of visible) {
    if (probes.length >= 1 + ALTERNATE_PROBES) {
      break;
    }
    if (probes.some((p) => p.index === v.index)) {
      continue;
    }
    const block = blocks[v.index];
    if (block === undefined) {
      continue;
    }
    const position = firstVisiblePosition(block.els, top);
    if (position !== null) {
      probes.push({ index: v.index, position });
    }
  }
  if (probes.length === 0) {
    // Nothing readable on screen (a full-page image, a gap): anchor on the end of the nearest text above, so the
    // other layout opens right after it instead of at a proportional guess.
    let above = -1;
    let aboveBottom = Number.NEGATIVE_INFINITY;
    blocks.forEach((b, index) => {
      const r = blockRect(b);
      if (r.height > 0 && r.bottom <= top + 1 && r.bottom >= aboveBottom) {
        above = index;
        aboveBottom = r.bottom;
      }
    });
    const block = above >= 0 ? blocks[above] : undefined;
    if (block === undefined) {
      return null;
    }
    probes.push({ index: above, position: { offset: Math.max(0, block.text.length - ANCHOR_SNIPPET_CHARS), top } });
  }

  const points: AnchorPoint[] = [];
  for (const probe of probes) {
    const block = blocks[probe.index];
    if (block === undefined) {
      continue;
    }
    const snippet = snippetAt(block.text, probe.position.offset);
    if (snippet.length > 0) {
      // Top-of-viewport anchors land at the top of the other layout (blank page margin above the first line of a
      // page must not be reproduced as other text); a selection keeps its on-screen offset.
      const isSelection = probe === probes[0] && selectionProbe;
      points.push({ snippet, screen: isSelection ? clamp((probe.position.top - top) / height, 0, 0.95) : 0 });
    }
  }
  const first = probes[0];
  const firstBlock = first === undefined ? undefined : blocks[first.index];
  if (points.length === 0 || first === undefined || firstBlock === undefined) {
    return null;
  }
  const range = Math.max(1, workspace.scrollHeight - workspace.clientHeight);
  const heading = nearestHeadingBefore(blocks, first.index);
  return {
    points,
    ...(firstBlock.page !== undefined ? { page: firstBlock.page } : {}),
    ordinal: ordinalOf(first.index, blocks.length),
    ...(heading !== undefined ? { heading } : {}),
    fraction: clamp(workspace.scrollTop / range, 0, 1),
  };
}

export interface RestoreResult {
  readonly match: AnchorMatch;
  /** Block and squashed offset the anchor resolved to (absent for a pure fraction fallback). */
  readonly target?: { readonly els: readonly HTMLElement[]; readonly offset: number };
}

function targetTop(target: { els: readonly HTMLElement[]; offset: number }): number | null {
  const rect = rectAtSquashedOffset(target.els, target.offset);
  return rect === null ? null : rect.top;
}

/** Scrolls so that `target` sits at `screenFraction` of the viewport height. */
function scrollTargetTo(
  workspace: HTMLElement,
  target: { els: readonly HTMLElement[]; offset: number },
  screenFraction: number,
): number | null {
  const top = targetTop(target);
  if (top === null) {
    return null;
  }
  const wsRect = workspace.getBoundingClientRect();
  const desired = wsRect.top + clamp(screenFraction, -0.2, 0.95) * wsRect.height;
  const delta = top - desired;
  if (Math.abs(delta) >= 0.5) {
    workspace.scrollTop = Math.round(workspace.scrollTop + delta);
  }
  return delta;
}

/**
 * Resolves `anchor` against the rendering currently in `stage` and scrolls to it. Falls back through the
 * heading and finally the scroll fraction when the text cannot be found.
 */
export function restoreViewAnchor(
  workspace: HTMLElement,
  stage: HTMLElement,
  anchor: ViewAnchor,
): RestoreResult {
  const blocks = collectDomBlocks(stage);
  const match = locateAnchor(anchor, blocks);
  const block = match.blockIndex === undefined ? undefined : blocks[match.blockIndex];
  if (block === undefined) {
    // Page shell not hydrated yet (large PDFs) or no text: land on the page, else the raw fraction.
    const pageEl =
      anchor.page === undefined
        ? null
        : stage.querySelector<HTMLElement>(`[data-page="${anchor.page}"],[data-page-number="${anchor.page}"]`);
    if (pageEl !== null) {
      const delta = pageEl.getBoundingClientRect().top - workspace.getBoundingClientRect().top;
      workspace.scrollTop = Math.round(workspace.scrollTop + delta);
      return { match: { ...match, kind: 'fraction' } };
    }
    const range = Math.max(0, workspace.scrollHeight - workspace.clientHeight);
    workspace.scrollTop = Math.round(anchor.fraction * range);
    return { match };
  }
  const target = { els: block.els, offset: match.offset };
  scrollTargetTo(workspace, target, match.screen);
  return { match, target };
}

/** Events that mean the user took over scrolling; the hold ends immediately. */
const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * After a restore, late layout (font loading, text-layer fitting, image decode, fit-to-width zoom) can move the
 * target. Keeps the target at its screen position for a short window or until the user scrolls, whichever is first.
 * `relocate` re-resolves the anchor when the first attempt could not find its text (lazily hydrated PDF pages).
 */
export function holdAnchorPosition(
  workspace: HTMLElement,
  stage: HTMLElement,
  anchor: ViewAnchor,
  initial: RestoreResult,
  options: {
    readonly durationMs?: number;
    /** Called with the scroll position each time the hold leaves the target in place. */
    readonly onSettled?: (scrollTop: number) => void;
  } = {},
): () => void {
  const durationMs = options.durationMs ?? 900;
  let target = initial.target;
  let screen = initial.match.screen;
  let weak = initial.match.kind !== 'exact';
  let cancelled = false;
  let frame = 0;
  let lastRelocate = 0;
  const started = performance.now();
  // Where we last left the scroll position and how tall the content was then. A different scrollTop with an
  // unchanged height means something else scrolled (outline jump, find, keyboard, script): hands off.
  let lastTop = workspace.scrollTop;
  let lastHeight = workspace.scrollHeight;

  const stop = (): void => {
    cancelled = true;
    cancelAnimationFrame(frame);
    for (const name of USER_SCROLL_EVENTS) {
      workspace.removeEventListener(name, stop);
    }
    window.removeEventListener('keydown', stop, true);
  };
  for (const name of USER_SCROLL_EVENTS) {
    workspace.addEventListener(name, stop, { passive: true });
  }
  window.addEventListener('keydown', stop, true);

  const tick = (now: number): void => {
    if (cancelled) {
      return;
    }
    if (now - started > durationMs) {
      stop();
      return;
    }
    if (workspace.scrollTop !== lastTop && workspace.scrollHeight === lastHeight) {
      stop();
      return;
    }
    if (target === undefined || !target.els.every((e) => e.isConnected)) {
      if (now - lastRelocate > 100) {
        lastRelocate = now;
        const next = restoreViewAnchor(workspace, stage, anchor);
        target = next.target;
        screen = next.match.screen;
        weak = next.match.kind !== 'exact';
      }
    } else if (weak && now - lastRelocate > 150) {
      lastRelocate = now;
      const next = restoreViewAnchor(workspace, stage, anchor);
      if (next.target !== undefined) {
        target = next.target;
        screen = next.match.screen;
        weak = next.match.kind !== 'exact';
      }
    } else {
      scrollTargetTo(workspace, target, screen);
    }
    lastTop = workspace.scrollTop;
    lastHeight = workspace.scrollHeight;
    options.onSettled?.(lastTop);
    frame = requestAnimationFrame(tick);
  };
  options.onSettled?.(lastTop);
  frame = requestAnimationFrame(tick);
  return stop;
}
