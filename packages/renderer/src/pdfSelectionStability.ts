/**
 * Stabilizes browser drag-selection across absolutely positioned PDF text-layer spans.
 *
 * Without an active end-of-content sentinel, dragging a pointer into an inter-line gap,
 * a column gutter, or the empty space past a short line causes Blink/WebKit hit-testing
 * to fall through onto `.odv-pdf-text-layer` and snap the selection to the last span on
 * the page (flashing the whole page selected on every line crossing).
 *
 * During an active pointer drag, we activate `.odv-pdf-end-of-content` behind the text
 * spans (`z-index: -1`) and reposition it in DOM order adjacent to the visually nearest
 * horizontal span in the active column before the browser updates the selection.
 */

interface CachedSpanBox {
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
  readonly boxes: readonly CachedSpanBox[];
  /** Reference node before the rotated layer so restoring on pointerup preserves original order. */
  readonly rotatedLayer: Element | null;
}

const HORIZONTAL_SPAN_SELECTOR = '.odv-pdf-span:not(.odv-pdf-span-rotated)';
const SENTINEL_SELECTOR = '.odv-pdf-end-of-content';
const SELECTING_CLASS = 'odv-pdf-selecting';

function parseCol(el: HTMLElement): number {
  const raw = el.getAttribute('data-pdf-col');
  const parsed = raw !== null ? Number(raw) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildLayerCache(layer: HTMLElement): ActiveLayerCache | null {
  const sentinel = layer.querySelector<HTMLElement>(SENTINEL_SELECTOR);
  if (sentinel === null) {
    return null;
  }
  const spans = Array.from(layer.querySelectorAll<HTMLElement>(HORIZONTAL_SPAN_SELECTOR));
  const boxes: CachedSpanBox[] = [];
  for (const el of spans) {
    if (typeof el.getBoundingClientRect !== 'function') {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      continue;
    }
    boxes.push({
      el,
      col: parseCol(el),
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
    });
  }
  return {
    layer,
    sentinel,
    boxes,
    rotatedLayer: layer.querySelector('.odv-pdf-rotated-layer'),
  };
}

function moveSentinel(
  sentinel: HTMLElement,
  anchor: HTMLElement,
  position: 'before' | 'after',
): void {
  const parent = anchor.parentNode;
  if (parent === null) {
    return;
  }
  if (position === 'before') {
    if (sentinel.nextSibling !== anchor) {
      parent.insertBefore(sentinel, anchor);
    }
  } else {
    if (sentinel.previousSibling !== anchor) {
      parent.insertBefore(sentinel, anchor.nextSibling);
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

/**
 * Pure geometric resolver: given cached span boxes for a page's text layer and a pointer
 * point in empty space (inter-line gap, right margin, left margin, or column gutter),
 * determines which span the sentinel should sit immediately before or after.
 */
export function resolveSentinelPlacement(
  boxes: readonly CachedSpanBox[],
  clientX: number,
  clientY: number,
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
      // Only leave activeCol if another column has a span directly in the pointer's vertical
      // band whose horizontal footprint contains clientX (e.g. moving across a gutter into
      // the neighbor column, or down into a full-width paragraph below a 2-column region).
      const localBand = boxes.filter((box) => clientY >= box.top - 24 && clientY <= box.bottom + 24);
      const activeInBand = localBand.some((box) => box.col === activeCol);
      const otherDirectHit = localBand.find(
        (box) => box.col !== activeCol && clientX >= box.left - 4 && clientX <= box.right + 4,
      );
      if (otherDirectHit !== undefined && !activeInBand) {
        candidates = boxes.filter((box) => box.col === otherDirectHit.col);
      } else if (otherDirectHit !== undefined) {
        // Both columns exist at this Y, and the pointer explicitly entered the other column's
        // horizontal span (e.g., dragged from right column far left into left column text).
        const activeCoversX = localBand.some(
          (box) => box.col === activeCol && clientX >= box.left - 4 && clientX <= box.right + 4,
        );
        candidates = activeCoversX
          ? activeColBoxes
          : boxes.filter((box) => box.col === otherDirectHit.col);
      } else if (activeInBand) {
        candidates = activeColBoxes;
      }
    }
  }

  // 1. Check if clientY falls vertically within a visual row of spans in this column.
  const rowBoxes = candidates.filter((box) => clientY >= box.top && clientY <= box.bottom);
  if (rowBoxes.length > 0) {
    // Row boxes are already in left-to-right DOM reading order.
    const firstOnRow = rowBoxes[0]!;
    const lastOnRow = rowBoxes[rowBoxes.length - 1]!;
    if (clientX <= firstOnRow.left) {
      return { target: firstOnRow.el, position: 'before' };
    }
    if (clientX >= lastOnRow.right) {
      return { target: lastOnRow.el, position: 'after' };
    }
    // Pointer is in a horizontal gap between two spans on the same row.
    let leftNeighbor = firstOnRow;
    for (const box of rowBoxes) {
      if (box.right <= clientX) {
        leftNeighbor = box;
      } else if (box.left > clientX) {
        return { target: leftNeighbor.el, position: 'after' };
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
    if (box.bottom <= clientY) {
      // Keep the rightmost/last-in-DOM span of the nearest row above.
      if (box.bottom > aboveBottom + 2) {
        aboveBottom = box.bottom;
        aboveLast = box;
      } else if (Math.abs(box.bottom - aboveBottom) <= 2) {
        aboveLast = box;
      }
    } else if (box.top >= clientY) {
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
 * Attaches pointer listeners on a mounted PDF document container so dragging selection
 * across lines, inter-line gaps, short lines, and column gutters never snaps to the end
 * of the page. Returns a cleanup callback invoked by `mountDocument().dispose()`.
 */
export function attachPdfSelectionStabilizer(container: HTMLElement): () => void {
  const doc = container.ownerDocument;
  const win = doc.defaultView;

  let active = false;
  let anchorY = 0;
  let activeCol: number | null = null;
  let anchorSpan: HTMLElement | null = null;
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
    anchorSpan = null;
    activeCol = null;
    for (const cache of activeLayers.values()) {
      restoreSentinel(cache);
    }
    activeLayers.clear();
  };

  const findLayerAtPoint = (target: EventTarget | null, clientX: number, clientY: number): HTMLElement | null => {
    if (target instanceof Element) {
      const direct = target.closest<HTMLElement>('.odv-pdf-text-layer');
      if (direct !== null && container.contains(direct)) {
        return direct;
      }
    }
    for (const layer of container.querySelectorAll<HTMLElement>('.odv-pdf-text-layer')) {
      const rect = layer.getBoundingClientRect();
      if (
        clientX >= rect.left - 48 &&
        clientX <= rect.right + 48 &&
        clientY >= rect.top - 24 &&
        clientY <= rect.bottom + 24
      ) {
        return layer;
      }
    }
    return null;
  };

  const isForwardRelativeToAnchor = (candidate: HTMLElement, clientY: number): boolean => {
    if (anchorSpan !== null && anchorSpan !== candidate && anchorSpan.isConnected) {
      const rel = anchorSpan.compareDocumentPosition(candidate);
      if ((rel & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
        return true;
      }
      if ((rel & Node.DOCUMENT_POSITION_PRECEDING) !== 0) {
        return false;
      }
    }
    return clientY >= anchorY;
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
    anchorY = event.clientY;
    const span = target?.closest<HTMLElement>(HORIZONTAL_SPAN_SELECTOR) ?? null;
    if (span !== null && layer.contains(span)) {
      anchorSpan = span;
      activeCol = parseCol(span);
      moveSentinel(cache.sentinel, span, 'after');
    } else {
      const placement = resolveSentinelPlacement(
        cache.boxes,
        event.clientX,
        event.clientY,
        null,
        true,
      );
      if (placement !== null) {
        anchorSpan = placement.target;
        activeCol = parseCol(placement.target);
        moveSentinel(cache.sentinel, placement.target, placement.position);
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
    const target = event.target instanceof Element ? event.target : null;
    const span = target?.closest<HTMLElement>(HORIZONTAL_SPAN_SELECTOR) ?? null;
    if (span !== null && layer.contains(span)) {
      const forward = isForwardRelativeToAnchor(span, event.clientY);
      activeCol = parseCol(span);
      moveSentinel(cache.sentinel, span, forward ? 'after' : 'before');
      return;
    }
    const draggingForward = event.clientY >= anchorY;
    const placement = resolveSentinelPlacement(
      cache.boxes,
      event.clientX,
      event.clientY,
      activeCol,
      draggingForward,
    );
    if (placement !== null) {
      moveSentinel(cache.sentinel, placement.target, placement.position);
    }
  };

  container.addEventListener('pointerdown', onPointerDown);
  doc.addEventListener('pointermove', onPointerMove, { passive: true });
  doc.addEventListener('pointerup', reset);
  doc.addEventListener('pointercancel', reset);
  win?.addEventListener('blur', reset);

  return () => {
    reset();
    container.removeEventListener('pointerdown', onPointerDown);
    doc.removeEventListener('pointermove', onPointerMove);
    doc.removeEventListener('pointerup', reset);
    doc.removeEventListener('pointercancel', reset);
    win?.removeEventListener('blur', reset);
  };
}
