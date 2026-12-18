import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { OfficeDocumentIR, RevisionViewMode } from '@office-document-viewer/core';
import type { OutlineItem, RenderMode } from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import { preferredScrollBehavior } from '../lib/a11y';
import { pdfPageDomId, type PdfOutlineEntry } from '../lib/outline';
import { decodeAnchorParam, encodeAnchorParam, type ViewAnchor } from '../lib/viewAnchor';
import { captureViewAnchor, holdAnchorPosition, restoreViewAnchor } from '../lib/viewAnchorDom';
import {
  isContainerTarget,
  locateStructureNode,
  structureScrollTarget,
  type StructureNode,
} from '../lib/structureTree';
import type { StructureJumpOptions } from '../components/StructureView';
import {
  DEFAULT_ZOOM,
  STRUCTURE_JUMP_HIGHLIGHT_MS,
  STRUCTURE_JUMP_MAX_FRAMES,
  VIEW_SYNC_CHANGE_DEBOUNCE_MS,
  VIEW_SYNC_SCROLL_DEBOUNCE_MS,
  findRenderedPageElement,
  focusRenderedElement,
  initialFitToWidth,
  initialManualZoom,
  computeSmartFitZoom,
  initialRenderMode,
  isMobileViewport,
  slideNumberOf,
  stepZoomValue,
  viewUrlStateFor,
  type PendingStructureJump,
  type ViewStateSnapshot,
  type ViewerUrlViewState,
} from '../components/viewer/viewerHelpers';

export interface UseViewerNavigationOptions {
  readonly doc: OfficeDocumentIR;
  readonly mode: RenderMode;
  readonly setMode: Dispatch<SetStateAction<RenderMode>>;
  readonly structureOpen: boolean;
  readonly setStructureOpen: Dispatch<SetStateAction<boolean>>;
  readonly revisionMode: RevisionViewMode;
  readonly isMobile: boolean;
  readonly isPresentation: boolean;
  readonly pagesMode: RenderMode;
  readonly splitActiveRef: RefObject<boolean>;
  readonly initialViewState: ViewerUrlViewState | undefined;
  readonly onViewStateChange: ((state: ViewerUrlViewState) => void) | undefined;
  readonly activeSlideIndex: number;
  readonly activeSlideRef: RefObject<number>;
  readonly jumpToSlide: (index: number) => void;
  readonly pdfOutline: readonly PdfOutlineEntry[];
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly workspaceRef: RefObject<HTMLElement | null>;
  readonly announceViewer: (message: string) => void;
}

/** Fit-to-Width zoom for the window at first paint, before the workspace is measured. */
function computeInitialFitZoom(doc: OfficeDocumentIR): number {
  if (typeof window === 'undefined' || window.innerWidth <= 0) {
    return DEFAULT_ZOOM;
  }
  return computeSmartFitZoom(doc, window.innerWidth, Math.max(400, window.innerHeight - 64));
}

function initialPageTelemetry(
  doc: OfficeDocumentIR,
  mode: RenderMode,
  initialViewState: ViewerUrlViewState | undefined,
): { readonly current: number; readonly total: number } | null {
  if (doc.kind === 'pdf' && doc.pages.length > 0 && (mode === 'paginated' || doc.kind === 'pdf')) {
    const total = doc.pages.length;
    const requested = initialViewState?.page ?? 1;
    const current = Math.max(1, Math.min(total, Math.round(requested)));
    return { current, total };
  }
  return null;
}

export function useViewerNavigation({
  doc,
  mode,
  setMode,
  structureOpen,
  setStructureOpen,
  revisionMode,
  isMobile,
  isPresentation,
  pagesMode,
  splitActiveRef,
  initialViewState,
  onViewStateChange,
  activeSlideIndex,
  activeSlideRef,
  jumpToSlide,
  pdfOutline,
  stageRef,
  workspaceRef,
  announceViewer,
}: UseViewerNavigationOptions) {
  const { t } = useTranslation();
  const mountedDocRef = useRef(doc);
  const viewRestoredRef = useRef(false);
  const viewSyncTimerRef = useRef<number | null>(null);
  const viewSnapshotRef = useRef<ViewStateSnapshot | null>(null);
  const onViewStateChangeRef = useRef(onViewStateChange);
  onViewStateChangeRef.current = onViewStateChange;

  const [fitToWidth, setFitToWidth] = useState(() => initialFitToWidth(initialViewState));
  const [manualZoom, setManualZoom] = useState(() => initialManualZoom(initialViewState));
  const [fitZoom, setFitZoom] = useState(() => computeInitialFitZoom(doc));
  // Start with the document outline collapsed by default so the reading canvas has maximum room.
  const [outlineOpen, setOutlineOpen] = useState(false);
  const autoCollapsedOutlineRef = useRef(false);
  const reflowAnchorRef = useRef<{ readonly element: Element; readonly progress: number } | null>(null);
  const lastReflowWidthRef = useRef(0);
  const restoringReflowScrollRef = useRef(false);

  const [outline, setOutline] = useState<readonly OutlineItem[]>([]);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const pinnedOutlineRef = useRef<{ readonly id: string; readonly until: number } | null>(null);
  const [workspaceScrolled, setWorkspaceScrolled] = useState(
    () => (initialViewState?.pos ?? 0) > 0 || (initialViewState?.page ?? 1) > 1,
  );
  const [pageTelemetry, setPageTelemetry] = useState<{
    readonly current: number;
    readonly total: number;
  } | null>(() => initialPageTelemetry(doc, mode, initialViewState));

  const pendingStructureJumpRef = useRef<PendingStructureJump | null>(null);
  const [structureJumpTick, setStructureJumpTick] = useState(0);
  const structureJumpHighlightRef = useRef<{ el: HTMLElement; timer: number } | null>(null);

  // Reader mode always reflows fluidly to the available width, so Fit-to-Width zoom scaling
  // only applies to fixed-page / slide modes (never shrink Reader text as the browser narrows).
  const effectiveFitToWidth = mode !== 'reflow' && fitToWidth;
  const zoom = effectiveFitToWidth ? fitZoom : manualZoom;

  const stopAnchorHoldRef = useRef<(() => void) | null>(null);
  // The anchor we last restored and where it left the scroll. While the user has not scrolled since, that exact
  // anchor (mid-line character included) is still the position, so a second switch round-trips without drifting
  // by the line-start granularity of a fresh capture.
  const restoredAnchorRef = useRef<{ readonly anchor: ViewAnchor; scrollTop: number } | null>(null);
  const currentAnchor = useCallback((ws: HTMLElement, st: HTMLElement): ViewAnchor | null => {
    const restored = restoredAnchorRef.current;
    if (restored !== null && Math.abs(ws.scrollTop - restored.scrollTop) < 2) {
      return restored.anchor;
    }
    return captureViewAnchor(ws, st);
  }, []);
  const holdAt = useCallback((ws: HTMLElement, st: HTMLElement, anchor: ViewAnchor, result: ReturnType<typeof restoreViewAnchor>) => {
    const record = { anchor, scrollTop: ws.scrollTop };
    restoredAnchorRef.current = record;
    stopAnchorHoldRef.current?.();
    stopAnchorHoldRef.current = holdAnchorPosition(ws, st, anchor, result, {
      onSettled: (scrollTop) => {
        record.scrollTop = scrollTop;
      },
    });
  }, []);

  // Semantic position transfer. Switching Pages <-> Reader remounts the document and changing zoom re-wraps it,
  // so a raw scrollTop (or fraction) lands on different text. While the OLD layout is still in the DOM (render
  // runs before commit), remember which text is at the top of the viewport (or the selection, if on screen);
  // the layout effect below re-lands the same text at the same screen offset after the new layout is committed.
  // Reads only, so a double render under StrictMode is harmless.
  const layoutKey = `${mode}|${zoom}`;
  const layoutKeyRef = useRef(layoutKey);
  const pendingAnchorRef = useRef<{ readonly anchor: ViewAnchor; readonly doc: OfficeDocumentIR } | null>(null);
  if (layoutKeyRef.current !== layoutKey) {
    layoutKeyRef.current = layoutKey;
    const ws = workspaceRef.current;
    const st = stageRef.current;
    if (viewRestoredRef.current && ws !== null && st !== null && doc.kind !== 'presentation') {
      const anchor = currentAnchor(ws, st);
      pendingAnchorRef.current = anchor === null ? null : { anchor, doc };
    }
  }

  const stepZoom = useCallback(
    (direction: -1 | 1): void => {
      setFitToWidth(false);
      setManualZoom(stepZoomValue(zoom, direction));
    },
    [zoom],
  );

  const toggleOutlinePanel = useCallback((): void => {
    autoCollapsedOutlineRef.current = false;
    setOutlineOpen((open) => !open);
  }, []);

  const collapseOutlinePanel = useCallback((): void => {
    autoCollapsedOutlineRef.current = false;
    setOutlineOpen(false);
  }, []);

  const reopenOutlinePanel = useCallback((): void => {
    autoCollapsedOutlineRef.current = false;
    setOutlineOpen(true);
  }, []);

  const resetNavigationForDoc = useCallback(
    (nextDoc: OfficeDocumentIR, seededFromUrl: boolean): void => {
      if (!seededFromUrl) {
        const nextMode = initialRenderMode(nextDoc, undefined);
        setMode(nextMode);
        setFitToWidth(true);
        setManualZoom(DEFAULT_ZOOM);
        setFitZoom(computeInitialFitZoom(nextDoc));
        setPageTelemetry(initialPageTelemetry(nextDoc, nextMode, undefined));
      } else {
        setFitZoom(computeInitialFitZoom(nextDoc));
      }
      pinnedOutlineRef.current = null;
      setActiveHeadingId(null);
    },
    [setMode],
  );

  const selectRenderMode = useCallback(
    (nextMode: RenderMode) => {
      setStructureOpen(false);
      setMode(nextMode);
      if (isMobileViewport()) {
        setFitToWidth(nextMode !== 'reflow');
      }
      announceViewer(
        nextMode === 'reflow' ? t('viewer.announce.readerView') : t('viewer.announce.pagesView'),
      );
    },
    [announceViewer, setMode, setStructureOpen, t],
  );

  const selectStructureView = useCallback(() => {
    setStructureOpen(true);
    announceViewer(t('viewer.announce.structureView'));
  }, [announceViewer, setStructureOpen, t]);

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
    [isPresentation, mode, pagesMode, selectRenderMode, setStructureOpen, splitActiveRef],
  );

  const scrollToPdfPage = useCallback(
    (pageNumber: number): void => {
      const stage = stageRef.current;
      if (!stage) {
        return;
      }
      findRenderedPageElement(stage, pageNumber)?.scrollIntoView({ block: 'start', behavior: 'auto' });
    },
    [stageRef],
  );

  const jumpToOutline = useCallback(
    (id: string): void => {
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
    },
    [doc.kind, pdfOutline, scrollToPdfPage, stageRef],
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
      const pageEl = findRenderedPageElement(stage, target);
      pageEl?.scrollIntoView({ block: 'start', behavior: preferredScrollBehavior() });
      setPageTelemetry((prev) =>
        prev && prev.total === total ? { current: target, total } : { current: target, total },
      );
    },
    [pageTelemetry?.total, stageRef],
  );

  // Compute Fit-to-Width zoom synchronously before first paint and whenever the workspace resizes.
  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace) {
      return undefined;
    }

    const updateFitZoom = () => {
      const workspaceWidth = workspace.clientWidth;
      if (workspaceWidth <= 0) {
        return;
      }
      const next = computeSmartFitZoom(doc, workspaceWidth, workspace.clientHeight);
      setFitZoom((prev) => (prev === next ? prev : next));
    };

    updateFitZoom();
    const observer = new ResizeObserver(updateFitZoom);
    observer.observe(workspace);
    return () => {
      observer.disconnect();
    };
  }, [doc, workspaceRef]);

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
  }, [doc, mode, stageRef, workspaceRef]);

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
  }, [doc, mode, revisionMode, outline, zoom, stageRef, workspaceRef]);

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
  }, [structureOpen, mode, doc, isPresentation, jumpToSlide, structureJumpTick, stageRef]);

  useEffect(
    () => () => {
      const previous = structureJumpHighlightRef.current;
      if (previous !== null) {
        window.clearTimeout(previous.timer);
      }
    },
    [],
  );

  // After a mode / zoom change commit: put the remembered text back at the same screen offset before paint, then
  // keep it there through late layout (fonts, text-layer fitting, hydration) until the user scrolls.
  useLayoutEffect(() => {
    const pending = pendingAnchorRef.current;
    pendingAnchorRef.current = null;
    const workspace = workspaceRef.current;
    const stage = stageRef.current;
    if (pending === null || pending.doc !== doc || workspace === null || stage === null) {
      return;
    }
    const result = restoreViewAnchor(workspace, stage, pending.anchor);
    holdAt(workspace, stage, pending.anchor, result);
  }, [doc, mode, zoom, holdAt, stageRef, workspaceRef]);

  useEffect(
    () => () => {
      stopAnchorHoldRef.current?.();
    },
    [],
  );

  // Restore scroll position / page / slide from the URL synchronously before first paint,
  // after mountDocument and exact fitZoom have been committed to the DOM (eliminates Page-1 flash & CLS).
  useLayoutEffect(() => {
    if (mountedDocRef.current !== doc || viewRestoredRef.current) {
      return;
    }
    const workspace = workspaceRef.current;
    const stage = stageRef.current;
    if (workspace === null || stage === null) {
      return;
    }
    if (effectiveFitToWidth && workspace.clientWidth > 0) {
      const exactFit = computeSmartFitZoom(doc, workspace.clientWidth, workspace.clientHeight);
      if (fitZoom !== exactFit) {
        // Wait for the synchronous pre-paint re-render with exactFit before measuring scrollHeight.
        return;
      }
    }
    if (initialViewState !== undefined) {
      if (doc.kind === 'presentation') {
        if (initialViewState.slide !== undefined) {
          stage
            .querySelector<HTMLElement>(
              `section.odv-slide[data-slide-index="${activeSlideRef.current}"]`,
            )
            ?.scrollIntoView({ block: 'start', behavior: 'auto' });
        }
      } else if (
        initialViewState.b !== undefined &&
        (() => {
          const anchor = decodeAnchorParam(initialViewState.b, {
            ...(initialViewState.page !== undefined ? { page: initialViewState.page } : {}),
            ...(initialViewState.pos !== undefined ? { pos: initialViewState.pos } : {}),
          });
          if (anchor === undefined) {
            return false;
          }
          holdAt(workspace, stage, anchor, restoreViewAnchor(workspace, stage, anchor));
          return true;
        })()
      ) {
        // Text anchor restored (falls back to page, then pos, inside restoreViewAnchor).
      } else if (initialViewState.pos !== undefined && initialViewState.pos > 0) {
        const range = Math.max(0, workspace.scrollHeight - workspace.clientHeight);
        workspace.scrollTop = Math.round(initialViewState.pos * range);
      } else if (
        initialViewState.page !== undefined &&
        initialViewState.page > 1 &&
        initialViewState.mode !== 'reflow'
      ) {
        const pageEl = findRenderedPageElement(stage, initialViewState.page);
        if (pageEl !== null && pageEl !== undefined) {
          const offset = pageEl.getBoundingClientRect().top - workspace.getBoundingClientRect().top;
          workspace.scrollTop = Math.max(0, Math.round(workspace.scrollTop + offset));
        }
      }
    }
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
      }
    }
    viewRestoredRef.current = true;
  }, [activeSlideRef, doc, effectiveFitToWidth, fitZoom, initialViewState, mode, stageRef, workspaceRef]);

  const scheduleViewSync = useCallback(
    (delayMs: number) => {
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
        const workspace = workspaceRef.current;
        const stage = stageRef.current;
        const live =
          workspace !== null && stage !== null && !snapshot.isPresentation && !snapshot.structureOpen
            ? currentAnchor(workspace, stage)
            : null;
        const b = live === null ? undefined : encodeAnchorParam(live);
        onChange(
          viewUrlStateFor(snapshot, workspace, {
            ...(b !== undefined ? { b } : {}),
            ...(live?.page !== undefined ? { page: live.page } : {}),
          }),
        );
      }, delayMs);
    },
    [currentAnchor, stageRef, workspaceRef],
  );

  // Discrete changes (mode, zoom, slide, page) sync after a short debounce so rapid stepping stays quiet.
  useEffect(() => {
    if (viewRestoredRef.current) {
      scheduleViewSync(VIEW_SYNC_CHANGE_DEBOUNCE_MS);
    }
  }, [
    mode,
    structureOpen,
    fitToWidth,
    manualZoom,
    activeSlideIndex,
    pageTelemetry?.current,
    scheduleViewSync,
  ]);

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
  }, [doc, scheduleViewSync, workspaceRef]);

  useEffect(() => {
    return () => {
      if (viewSyncTimerRef.current !== null) {
        window.clearTimeout(viewSyncTimerRef.current);
        viewSyncTimerRef.current = null;
      }
    };
  }, []);

  return {
    fitToWidth,
    setFitToWidth,
    manualZoom,
    setManualZoom,
    zoom,
    effectiveFitToWidth,
    stepZoom,
    outlineOpen,
    setOutlineOpen,
    toggleOutlinePanel,
    collapseOutlinePanel,
    reopenOutlinePanel,
    outline,
    setOutline,
    activeHeadingId,
    workspaceScrolled,
    pageTelemetry,
    selectRenderMode,
    selectStructureView,
    jumpToStructureNode,
    scrollToPdfPage,
    jumpToOutline,
    jumpToDocumentPage,
    resetNavigationForDoc,
  };
}
