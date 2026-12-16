/**
 * Stabilizes browser drag-selection across absolutely positioned PDF text-layer spans.
 *
 * Without active stabilization, dragging a pointer into an inter-line gap, a paragraph
 * break, a column gutter, an inter-page gap, or the empty space past a short line causes
 * Blink/WebKit hit-testing to fall through onto `.odv-pdf-text-layer`, `.odv-pages`, or
 * an empty `.odv-pdf-end-of-content` block and yank the selection to Column 2 or the end
 * of the page/document.
 *
 * We combine two complementary guards during an active pointer drag:
 * 1. Capture-phase sentinel placement using scroll-invariant layer-local coordinates and
 *    strict active-column hysteresis.
 * 2. A `selectionchange` + empty-space `selection.extend(...)` clamp that immediately
 *    snaps stray focus nodes (off-span containers, page chrome, or cross-column jumps
 *    while the pointer stays over the active column) back to the geometrically resolved
 *    span boundary before paint.
 */

export interface CachedSpanBox {
  readonly el: HTMLElement;
  readonly col: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

interface ActiveLayerCache {
  readonly layer: HTMLElement;
  readonly sentinel: HTMLElement;
  /** Span boxes in layer-local CSS px (relative to `layer.getBoundingClientRect().left/top`). */
  readonly boxes: readonly CachedSpanBox[];
  readonly colByEl: ReadonlyMap<HTMLElement, number>;
  /** Reference node before the rotated layer so restoring on pointerup preserves original order. */
  readonly rotatedLayer: Element | null;
}

interface SafeFocusTarget {
  readonly node: Node;
  readonly offset: number;
  readonly col: number;
  readonly layer: HTMLElement;
}

const HORIZONTAL_SPAN_SELECTOR = '.odv-pdf-span:not(.odv-pdf-span-rotated)';
const SENTINEL_SELECTOR = '.odv-pdf-end-of-content';
const SELECTING_CLASS = 'odv-pdf-selecting';
const ROW_VERTICAL_TOLERANCE_PX = 2;
const COLUMN_BAND_RADIUS_PX = 36;

function parseCol(el: HTMLElement): number {
  const raw = el.getAttribute('data-pdf-col');
  const parsed = raw !== null ? Number(raw) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * When every span reports the same `data-pdf-col` (e.g. `0` from reading-order-only
 * `spanOrder`), infers distinct columns directly from upward Y-jumps + horizontal separation
 * in reading order so multi-column drag-selection stays locked to the active column.
 */
export function inferSpanColumns(
  rawBoxes: readonly CachedSpanBox[],
): readonly CachedSpanBox[] {
  if (rawBoxes.length <= 1) {
    return rawBoxes;
  }
  const distinctCols = new Set(rawBoxes.map((b) => b.col));
  if (distinctCols.size > 1) {
    return rawBoxes;
  }
  const out: CachedSpanBox[] = [];
  let currentCol = 0;
  let prevTop = rawBoxes[0]!.top;
  const recentWindow: CachedSpanBox[] = [];
  for (const box of rawBoxes) {
    if (recentWindow.length > 0 && box.top < prevTop - 24) {
      let recentMaxRight = -Infinity;
      let recentMinLeft = Infinity;
      for (const prev of recentWindow) {
        if (prev.right > recentMaxRight) recentMaxRight = prev.right;
        if (prev.left < recentMinLeft) recentMinLeft = prev.left;
      }
      const jumpedRight = box.left >= recentMaxRight - 16;
      const jumpedLeft = box.right <= recentMinLeft + 16;
      if (jumpedRight || jumpedLeft) {
        currentCol += 1;
        recentWindow.length = 0;
      }
    }
    const nextBox = box.col === currentCol ? box : { ...box, col: currentCol };
    out.push(nextBox);
    recentWindow.push(nextBox);
    if (recentWindow.length > 8) {
      recentWindow.shift();
    }
    prevTop = box.top;
  }
  return out;
}

function buildLayerCache(layer: HTMLElement): ActiveLayerCache | null {
  const sentinel = layer.querySelector<HTMLElement>(SENTINEL_SELECTOR);
  if (sentinel === null) {
    return null;
  }
  const layerRect =
    typeof layer.getBoundingClientRect === 'function'
      ? layer.getBoundingClientRect()
      : { left: 0, top: 0 };
  const spans = Array.from(layer.querySelectorAll<HTMLElement>(HORIZONTAL_SPAN_SELECTOR));
  const rawBoxes: CachedSpanBox[] = [];
  for (const el of spans) {
    if (typeof el.getBoundingClientRect !== 'function') {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      continue;
    }
    rawBoxes.push({
      el,
      col: parseCol(el),
      left: rect.left - layerRect.left,
      right: rect.right - layerRect.left,
      top: rect.top - layerRect.top,
      bottom: rect.bottom - layerRect.top,
    });
  }
  const boxes = inferSpanColumns(rawBoxes);
  const colByEl = new Map<HTMLElement, number>();
  for (const box of boxes) {
    colByEl.set(box.el, box.col);
  }
  return {
    layer,
    sentinel,
    boxes,
    colByEl,
    rotatedLayer: layer.querySelector('.odv-pdf-rotated-layer'),
  };
}

/**
 * Resolves the direct child of `layer` that contains `anchor`. Spans may live inside semantic wrappers
 * (`<h1..h6>`, `<p>`, `<ul>`/`<ol>`/`<li>`, `<blockquote>`, `<aside>`), and the sentinel `<div>` must stay a
 * direct child of `.odv-pdf-text-layer` (a `<div>` inside `<p>` / `<ul>` / `<li>` / `<h*>` is invalid markup).
 */
export function resolveSentinelTopAnchor(layer: Node, anchor: Node): Node | null {
  let current: Node | null = anchor;
  while (current !== null && current.parentNode !== layer) {
    current = current.parentNode;
  }
  return current;
}

function moveSentinel(
  sentinel: HTMLElement,
  anchor: HTMLElement,
  position: 'before' | 'after',
): void {
  const layer = sentinel.parentNode;
  if (layer === null) {
    return;
  }
  const top = resolveSentinelTopAnchor(layer, anchor);
  if (top === null || top === sentinel) {
    return;
  }
  if (position === 'before') {
    if (sentinel.nextSibling !== top) {
      layer.insertBefore(sentinel, top);
    }
  } else {
    if (sentinel.previousSibling !== top) {
      layer.insertBefore(sentinel, top.nextSibling);
    }
  }
}

function restoreSentinel(cache: ActiveLayerCache): void {
  const { layer, sentinel, rotatedLayer } = cache;
  layer.classList.remove(SELECTING_CLASS);
  if (rotatedLayer !== null && rotatedLayer.parentNode === layer) {
    if (sentinel.nextSibling !== rotatedLayer) {
      layer.insertBefore(sentinel, rotatedLayer);
    }
  } else if (layer.lastChild !== sentinel) {
    layer.appendChild(sentinel);
  }
}

function findEdgeTextNode(el: HTMLElement, side: 'start' | 'end'): Text | null {
  const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
  const walker = el.ownerDocument.createTreeWalker(el, showText);
  let chosen: Text | null = null;
  let current = walker.nextNode();
  while (current !== null) {
    const txt = current as Text;
    if ((txt.nodeValue?.length ?? 0) > 0) {
      if (side === 'start') {
        return txt;
      }
      chosen = txt;
    }
    current = walker.nextNode();
  }
  return chosen;
}

/**
 * Resolves a DOM `(node, offset)` boundary at the start (`'before'`) or end (`'after'`)
 * of a target PDF text span so `Selection.extend()` lands inside a real text node.
 */
export function resolveBoundaryFocus(
  target: HTMLElement,
  position: 'before' | 'after',
): { readonly node: Node; readonly offset: number } | null {
  const textNode = findEdgeTextNode(target, position === 'before' ? 'start' : 'end');
  if (textNode !== null) {
    return {
      node: textNode,
      offset: position === 'before' ? 0 : (textNode.nodeValue?.length ?? 0),
    };
  }
  const parent = target.parentNode;
  if (parent === null) {
    return null;
  }
  const idx = Array.prototype.indexOf.call(parent.childNodes, target);
  if (idx < 0) {
    return null;
  }
  return { node: parent, offset: position === 'before' ? idx : idx + 1 };
}

/**
 * Determines whether a target span/column is forward in reading order relative to the drag anchor.
 * Uses DOM column order before vertical position so dragging from Column 1 bottom into Column 2
 * top stays forward even though `localY < anchorLocalY`.
 */
export function isForwardInReadingOrder(
  anchorCol: number | null,
  targetCol: number | null,
  anchorY: number,
  targetY: number,
  anchorEl?: HTMLElement | null,
  targetEl?: HTMLElement | null,
): boolean {
  if (anchorEl !== undefined && anchorEl !== null && targetEl !== undefined && targetEl !== null) {
    if (anchorEl !== targetEl && anchorEl.isConnected && targetEl.isConnected) {
      const rel = anchorEl.compareDocumentPosition(targetEl);
      if ((rel & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
        return true;
      }
      if ((rel & Node.DOCUMENT_POSITION_PRECEDING) !== 0) {
        return false;
      }
    }
  }
  if (anchorCol !== null && targetCol !== null && anchorCol !== targetCol) {
    return targetCol > anchorCol;
  }
  return targetY >= anchorY;
}

/**
 * Pure geometric resolver: given cached span boxes for a page's text layer and a pointer
 * point in empty space (inter-line gap, right margin, left margin, or column gutter),
 * determines which span the sentinel should sit immediately before or after.
 *
 * Works identically in viewport or layer-local coordinates as long as `boxes` and
 * `(pointX, pointY)` share the same coordinate space.
 */
export function resolveSentinelPlacement(
  boxes: readonly CachedSpanBox[],
  pointX: number,
  pointY: number,
  activeCol: number | null,
  draggingForward: boolean,
): { readonly target: HTMLElement; readonly position: 'before' | 'after' } | null {
  if (boxes.length === 0) {
    return null;
  }

  // Filter by local column only when multiple columns share the pointer's vertical neighborhood.
  // Never compute page-wide column bounds because full-width headings/body share col 0 with
  // a left sidebar column and would shadow col 1.
  let candidates = boxes;
  if (activeCol !== null) {
    const activeColBoxes = boxes.filter((box) => box.col === activeCol);
    if (activeColBoxes.length > 0) {
      // Only leave activeCol if the pointer explicitly enters another column's horizontal
      // footprint in this vertical neighborhood. Never jump across a gutter or paragraph
      // gap into a neighboring column while the pointer stays horizontally over activeCol.
      const localBand = boxes.filter(
        (box) =>
          pointY >= box.top - COLUMN_BAND_RADIUS_PX &&
          pointY <= box.bottom + COLUMN_BAND_RADIUS_PX,
      );
      const otherDirectHit = localBand.find(
        (box) => box.col !== activeCol && pointX >= box.left - 4 && pointX <= box.right + 4,
      );
      if (otherDirectHit !== undefined) {
        const activeCoversX = localBand.some(
          (box) => box.col === activeCol && pointX >= box.left - 4 && pointX <= box.right + 4,
        );
        candidates = activeCoversX
          ? activeColBoxes
          : boxes.filter((box) => box.col === otherDirectHit.col);
      } else {
        candidates = activeColBoxes;
      }
    }
  }

  // 1. Check if pointY falls vertically within a visual row of spans in this column.
  //    `.odv-pdf-span` uses `padding: 0.2em` so adjacent tightly-leaded lines (e.g. 16.8px
  //    padded box vs 13.2px leading) overlap vertically by several pixels. Grouping by
  //    `box.bottom >= minTop - 2 && box.top <= maxBottom + 2` would swallow the lines above
  //    and below and interleave their words by X! Instead, pick the single line whose vertical
  //    center is closest to `pointY` and collect only spans whose vertical centers match that line.
  const directRow = candidates.filter((box) => pointY >= box.top && pointY <= box.bottom);
  let rowBoxes: CachedSpanBox[] = [];
  if (directRow.length > 0) {
    let anchorBox = directRow[0]!;
    let bestDy = Infinity;
    let bestDx = Infinity;
    for (const box of directRow) {
      const midY = (box.top + box.bottom) / 2;
      const dy = Math.abs(midY - pointY);
      const dx = pointX < box.left ? box.left - pointX : pointX > box.right ? pointX - box.right : 0;
      if (dy < bestDy - 0.5 || (Math.abs(dy - bestDy) <= 0.5 && dx < bestDx)) {
        bestDy = dy;
        bestDx = dx;
        anchorBox = box;
      }
    }
    const anchorMidY = (anchorBox.top + anchorBox.bottom) / 2;
    const anchorHeight = Math.max(1, anchorBox.bottom - anchorBox.top);
    const sameRowMaxDy = Math.max(ROW_VERTICAL_TOLERANCE_PX, anchorHeight * 0.42);
    rowBoxes = candidates.filter((box) => {
      const midY = (box.top + box.bottom) / 2;
      return Math.abs(midY - anchorMidY) <= sameRowMaxDy;
    });
  }
  if (rowBoxes.length > 0) {
    const sortedRow = rowBoxes.length > 1 ? [...rowBoxes].sort((a, b) => a.left - b.left) : rowBoxes;
    const firstOnRow = sortedRow[0]!;
    const lastOnRow = sortedRow[sortedRow.length - 1]!;
    if (pointX <= firstOnRow.left) {
      return { target: firstOnRow.el, position: 'before' };
    }
    if (pointX >= lastOnRow.right) {
      return { target: lastOnRow.el, position: 'after' };
    }
    // Pointer is in a horizontal gap (or vertical edge) on this row.
    let leftNeighbor = firstOnRow;
    for (const box of sortedRow) {
      if (box.right <= pointX) {
        leftNeighbor = box;
      } else if (box.left >= pointX) {
        return { target: leftNeighbor.el, position: 'after' };
      } else {
        const midX = (box.left + box.right) / 2;
        return { target: box.el, position: pointX < midX ? 'before' : 'after' };
      }
    }
    return { target: lastOnRow.el, position: 'after' };
  }

  // 2. Pointer is in a vertical gap between rows (or above the first / below the last row).
  let aboveLast: CachedSpanBox | null = null;
  let aboveBottom = -Infinity;
  let belowFirst: CachedSpanBox | null = null;
  let belowTop = Infinity;

  for (const box of candidates) {
    if (box.bottom <= pointY) {
      // Keep the rightmost/last-in-DOM span of the nearest row above.
      if (box.bottom > aboveBottom + 2) {
        aboveBottom = box.bottom;
        aboveLast = box;
      } else if (Math.abs(box.bottom - aboveBottom) <= 2) {
        aboveLast = box;
      }
    } else if (box.top >= pointY) {
      // Keep the leftmost/first-in-DOM span of the nearest row below.
      if (box.top < belowTop - 2) {
        belowTop = box.top;
        belowFirst = box;
      }
    }
  }

  if (draggingForward) {
    if (aboveLast !== null) {
      return { target: aboveLast.el, position: 'after' };
    }
    if (belowFirst !== null) {
      return { target: belowFirst.el, position: 'before' };
    }
  } else {
    if (belowFirst !== null) {
      return { target: belowFirst.el, position: 'before' };
    }
    if (aboveLast !== null) {
      return { target: aboveLast.el, position: 'after' };
    }
  }

  return null;
}

/**
 * Attaches capture-phase pointer and `selectionchange` guards on a mounted PDF document
 * container so dragging selection across lines, inter-line gaps, paragraph breaks, short
 * lines, column gutters, page margins, and page breaks never snaps to Column 2 or page end.
 * Returns a cleanup callback invoked by `mountDocument().dispose()`.
 */
export function attachPdfSelectionStabilizer(container: HTMLElement): () => void {
  const doc = container.ownerDocument;
  const win = doc.defaultView;

  let active = false;
  let clamping = false;
  let anchorLocalX = 0;
  let anchorLocalY = 0;
  let anchorCol: number | null = null;
  let activeCol: number | null = null;
  let anchorSpan: HTMLElement | null = null;
  let anchorLayer: HTMLElement | null = null;
  let pointerOnEmptySpace = false;
  let pointerInAutoScrollEdge = false;
  let lastSafeFocus: SafeFocusTarget | null = null;
  const activeLayers = new Map<HTMLElement, ActiveLayerCache>();

  const getOrBuildLayer = (layer: HTMLElement): ActiveLayerCache | null => {
    const existing = activeLayers.get(layer);
    if (existing !== undefined) {
      return existing;
    }
    const built = buildLayerCache(layer);
    if (built !== null) {
      built.layer.classList.add(SELECTING_CLASS);
      activeLayers.set(layer, built);
    }
    return built;
  };

  const reset = (): void => {
    if (!active && activeLayers.size === 0) {
      return;
    }
    active = false;
    clamping = false;
    anchorSpan = null;
    anchorLayer = null;
    anchorCol = null;
    activeCol = null;
    pointerOnEmptySpace = false;
    pointerInAutoScrollEdge = false;
    lastSafeFocus = null;
    for (const cache of activeLayers.values()) {
      restoreSentinel(cache);
    }
    activeLayers.clear();
  };

  const toLayerLocal = (layer: HTMLElement, clientX: number, clientY: number): { x: number; y: number } => {
    if (typeof layer.getBoundingClientRect !== 'function') {
      return { x: clientX, y: clientY };
    }
    const rect = layer.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  };

  /**
   * Resolves the text layer under `(clientX, clientY)`, falling back to the vertically
   * nearest text layer in `container` during an active drag so dragging into wide margins
   * or inter-page gaps never drops to `null` and lets Blink snap to the end of the document.
   */
  const findLayerAtPoint = (target: EventTarget | null, clientX: number, clientY: number): HTMLElement | null => {
    if (target instanceof Element) {
      const direct = target.closest<HTMLElement>('.odv-pdf-text-layer');
      if (direct !== null && container.contains(direct)) {
        return direct;
      }
    }
    const layers = Array.from(container.querySelectorAll<HTMLElement>('.odv-pdf-text-layer'));
    if (layers.length === 0) {
      return null;
    }
    let nearest: HTMLElement | null = null;
    let bestDist = Infinity;
    for (const layer of layers) {
      if (typeof layer.getBoundingClientRect !== 'function') {
        continue;
      }
      const rect = layer.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) {
        continue;
      }
      if (clientY >= rect.top && clientY <= rect.bottom && clientX >= rect.left - 48 && clientX <= rect.right + 48) {
        return layer;
      }
      const dy = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
      const dx = clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
      const dist = dy * 1000 + dx;
      if (dist < bestDist) {
        bestDist = dist;
        nearest = layer;
      }
    }
    return nearest;
  };

  const extendSelectionToSafeFocus = (): void => {
    if (!active || clamping || lastSafeFocus === null || win === null) {
      return;
    }
    const sel = win.getSelection();
    if (sel === null || sel.anchorNode === null || typeof sel.extend !== 'function') {
      return;
    }
    if (!container.contains(sel.anchorNode) || !lastSafeFocus.node.isConnected) {
      return;
    }
    if (sel.focusNode === lastSafeFocus.node && sel.focusOffset === lastSafeFocus.offset) {
      return;
    }
    clamping = true;
    try {
      const anchorEl =
        sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode.parentElement;
      const anchorSpanEl = anchorEl?.closest<HTMLElement>(HORIZONTAL_SPAN_SELECTOR) ?? null;
      if (anchorSpanEl === null || !container.contains(anchorSpanEl)) {
        // Drag began on an inter-word/inter-line gap (e.g. `.odv-pdf-end-of-content`):
        // re-anchor cleanly on the resolved span edge instead of extending from the sentinel.
        sel.collapse(lastSafeFocus.node, lastSafeFocus.offset);
      } else {
        sel.extend(lastSafeFocus.node, lastSafeFocus.offset);
      }
    } catch {
      // Ignore cross-shadow or detached selection edge cases.
    } finally {
      clamping = false;
    }
  };

  const onSelectionChange = (): void => {
    if (!active || clamping || lastSafeFocus === null || win === null) {
      return;
    }
    const sel = win.getSelection();
    if (sel === null || sel.anchorNode === null || sel.focusNode === null) {
      return;
    }
    if (!container.contains(sel.anchorNode)) {
      return;
    }
    const focusEl =
      sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode.parentElement;
    const focusSpan = focusEl?.closest<HTMLElement>(HORIZONTAL_SPAN_SELECTOR) ?? null;

    // 1. Focus jumped outside any horizontal PDF text span (e.g. onto `.odv-pdf-end-of-content`,
    //    `.odv-pdf-text-layer`, `.odv-pdf-page`, `.odv-pages`, or page chrome).
    if (focusSpan === null || !container.contains(focusSpan)) {
      extendSelectionToSafeFocus();
      return;
    }

    // 2. While the pointer is in empty space (inter-word gap, inter-line gap, paragraph break,
    //    gutter, margin), Blink's native hit-testing against `.odv-pdf-end-of-content` (which sits
    //    outside semantic `<p>`/`<li>`/table wrappers) can snap focus to the end of the entire
    //    wrapper even within the same column and page. Always clamp back to our geometrically
    //    resolved `lastSafeFocus` before paint.
    if (pointerOnEmptySpace) {
      if (
        sel.focusNode !== lastSafeFocus.node ||
        sel.focusOffset !== lastSafeFocus.offset
      ) {
        extendSelectionToSafeFocus();
      }
    }
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    const layer = target?.closest<HTMLElement>('.odv-pdf-text-layer') ?? null;
    if (layer === null || !container.contains(layer)) {
      return;
    }
    reset();
    const cache = getOrBuildLayer(layer);
    if (cache === null) {
      return;
    }
    active = true;
    anchorLayer = layer;
    const local = toLayerLocal(layer, event.clientX, event.clientY);
    anchorLocalX = local.x;
    anchorLocalY = local.y;
    const span = target?.closest<HTMLElement>(HORIZONTAL_SPAN_SELECTOR) ?? null;
    if (span !== null && layer.contains(span)) {
      pointerOnEmptySpace = false;
      anchorSpan = span;
      const col = cache.colByEl.get(span) ?? parseCol(span);
      anchorCol = col;
      activeCol = col;
      moveSentinel(cache.sentinel, span, 'after');
      const focus = resolveBoundaryFocus(span, 'after');
      if (focus !== null) {
        lastSafeFocus = { ...focus, col, layer };
      }
    } else {
      pointerOnEmptySpace = true;
      const placement = resolveSentinelPlacement(
        cache.boxes,
        local.x,
        local.y,
        null,
        true,
      );
      if (placement !== null) {
        anchorSpan = placement.target;
        const col = cache.colByEl.get(placement.target) ?? parseCol(placement.target);
        anchorCol = col;
        activeCol = col;
        moveSentinel(cache.sentinel, placement.target, placement.position);
        const focus = resolveBoundaryFocus(placement.target, placement.position);
        if (focus !== null) {
          lastSafeFocus = { ...focus, col, layer };
        }
      }
    }
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (!active) {
      return;
    }
    if ((event.buttons & 1) === 0) {
      reset();
      return;
    }
    const layer = findLayerAtPoint(event.target, event.clientX, event.clientY);
    if (layer === null) {
      return;
    }
    const cache = getOrBuildLayer(layer);
    if (cache === null) {
      return;
    }
    const local = toLayerLocal(layer, event.clientX, event.clientY);
    const target = event.target instanceof Element ? event.target : null;
    const span = target?.closest<HTMLElement>(HORIZONTAL_SPAN_SELECTOR) ?? null;
    if (span !== null && layer.contains(span)) {
      pointerOnEmptySpace = false;
      const spanCol = cache.colByEl.get(span) ?? parseCol(span);
      const forward = isForwardInReadingOrder(
        anchorCol,
        spanCol,
        anchorLocalY,
        local.y,
        anchorSpan,
        span,
      );
      activeCol = spanCol;
      moveSentinel(cache.sentinel, span, forward ? 'after' : 'before');
      const focus = resolveBoundaryFocus(span, forward ? 'after' : 'before');
      if (focus !== null) {
        lastSafeFocus = { ...focus, col: spanCol, layer };
      }
      return;
    }

    pointerOnEmptySpace = true;
    const viewportH = win?.innerHeight ?? 0;
    pointerInAutoScrollEdge =
      viewportH > 0 && (event.clientY < 48 || event.clientY > viewportH - 48);
    const colForLayer = layer === anchorLayer ? activeCol : null;
    const draggingForward =
      anchorLayer !== null && layer !== anchorLayer
        ? (anchorLayer.compareDocumentPosition(layer) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
        : anchorCol === colForLayer && Math.abs(local.y - anchorLocalY) <= 6
          ? local.x >= anchorLocalX
          : isForwardInReadingOrder(anchorCol, colForLayer, anchorLocalY, local.y);

    const placement = resolveSentinelPlacement(
      cache.boxes,
      local.x,
      local.y,
      colForLayer,
      draggingForward,
    );
    if (placement !== null) {
      const targetCol = cache.colByEl.get(placement.target) ?? parseCol(placement.target);
      moveSentinel(cache.sentinel, placement.target, placement.position);
      const focus = resolveBoundaryFocus(placement.target, placement.position);
      if (focus !== null) {
        lastSafeFocus = { ...focus, col: targetCol, layer };
      }
      extendSelectionToSafeFocus();
    }
  };

  const onMouseMove = (event: MouseEvent): void => {
    if (!active || !pointerOnEmptySpace || pointerInAutoScrollEdge) {
      return;
    }
    if ((event.buttons & 1) === 0) {
      reset();
      return;
    }
    // The pointer is in empty space (inter-word gap, inter-line gap, paragraph break,
    // gutter, or margin) and `onPointerMove` has already extended the selection to
    // `lastSafeFocus`. Suppress Blink's native drag hit-test on `.odv-pdf-end-of-content`
    // so the selection never flashes to the end of the enclosing semantic wrapper for a frame.
    event.preventDefault();
  };

  container.addEventListener('pointerdown', onPointerDown, { capture: true });
  doc.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  doc.addEventListener('mousemove', onMouseMove, { capture: true });
  doc.addEventListener('selectionchange', onSelectionChange);
  doc.addEventListener('pointerup', reset);
  doc.addEventListener('pointercancel', reset);
  win?.addEventListener('blur', reset);

  return () => {
    reset();
    container.removeEventListener('pointerdown', onPointerDown, { capture: true });
    doc.removeEventListener('pointermove', onPointerMove, { capture: true });
    doc.removeEventListener('mousemove', onMouseMove, { capture: true });
    doc.removeEventListener('selectionchange', onSelectionChange);
    doc.removeEventListener('pointerup', reset);
    doc.removeEventListener('pointercancel', reset);
    win?.removeEventListener('blur', reset);
  };
}
