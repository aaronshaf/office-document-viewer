import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { computeDocumentIntegrity, type OfficeDocumentIR } from '@office-document-viewer/core';
import { mountDocument, type OutlineItem, type RenderMode } from '@office-document-viewer/renderer';
import styles from '../App.module.css';
import { clearHighlights, findMatches, paintHighlights } from '../lib/find';
import { Inspector } from './Inspector';

const ZOOM_STEPS = [40, 50, 75, 90, 100, 115, 125, 150, 175, 200] as const;
const MIN_ZOOM: number = ZOOM_STEPS[0];
const MAX_ZOOM: number = ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 200;
const DEFAULT_ZOOM = 100;

/**
 * Horizontal space Fit-to-Width must leave free so a slide's full frame lands inside `.workspace`
 * without right-edge clipping: `.workspace` side padding (24px × 2) plus `.odv-slide-stage` side
 * padding (1.5rem = 24px × 2) is 96px, and the rest is a 16px safety margin. Documents keep the
 * original 64px reserve.
 */
const PRESENTATION_FIT_RESERVE_PX = 112;
const DOCUMENT_FIT_RESERVE_PX = 64;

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
    if (record.kind === 'text' && record.revision !== undefined) {
      return true;
    }
    return Object.values(record).some(visit);
  };
  return visit(doc);
}

type SlideView = 'scroll' | 'single';

interface NotePopover {
  readonly noteId: string;
  readonly title: string;
  readonly text: string;
  readonly top: number;
  readonly left: number;
  readonly width: number;
}

const POPOVER_WIDTH_PX = 360;
const POPOVER_MAX_HEIGHT_PX = 280;
const POPOVER_MARGIN_PX = 12;

/** Reads a rendered note (`<li id="odv-fn-…">`) as plain text, without the leading `↩` back-link. */
function readRenderedNote(stage: HTMLElement, noteId: string): string | null {
  const item = stage.querySelector<HTMLElement>(`li[id="odv-fn-${CSS.escape(noteId)}"]`);
  if (!item) {
    return null;
  }
  const clone = item.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('a[href^="#odv-fnref-"]').forEach((link) => link.remove());
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** Positions a popover under (or above) its anchor, clamped inside the workspace/viewport bounds. */
function placePopover(
  anchor: Element,
  bounds: DOMRect,
): { top: number; left: number; width: number } {
  const rect = anchor.getBoundingClientRect();
  const minLeft = Math.max(bounds.left, 0) + POPOVER_MARGIN_PX;
  const maxRight = Math.min(bounds.right, window.innerWidth) - POPOVER_MARGIN_PX;
  const minTop = Math.max(bounds.top, 0) + POPOVER_MARGIN_PX;
  const maxBottom = Math.min(bounds.bottom, window.innerHeight) - POPOVER_MARGIN_PX;
  const width = Math.max(200, Math.min(POPOVER_WIDTH_PX, maxRight - minLeft));
  const left = Math.max(minLeft, Math.min(rect.left, maxRight - width));
  const below = rect.bottom + 8;
  const fitsBelow = below + POPOVER_MAX_HEIGHT_PX <= maxBottom;
  const above = rect.top - 8 - POPOVER_MAX_HEIGHT_PX;
  const rawTop = fitsBelow || above < minTop ? below : above;
  const top = Math.max(minTop, Math.min(rawTop, maxBottom - POPOVER_MAX_HEIGHT_PX));
  return { top, left, width };
}

export interface ViewerProps {
  readonly doc: OfficeDocumentIR;
  readonly title: string;
  readonly onClose: () => void;
}

export function Viewer({ doc, title, onClose }: ViewerProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const matchesRef = useRef<Range[]>([]);
  const activeSlideRef = useRef(0);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverAnchorRef = useRef<HTMLElement | null>(null);
  const slideViewRef = useRef<SlideView>('scroll');

  const isPresentation = doc.kind === 'presentation';

  const [mode, setMode] = useState<RenderMode>('page-sheet');
  const [highContrast, setHighContrast] = useState(false);
  const [showMarkup, setShowMarkup] = useState(false);
  const docHasMarkup = useMemo(() => hasMarkup(doc), [doc]);
  const integrity = useMemo(() => computeDocumentIntegrity(doc), [doc]);
  const integrityLabel =
    integrity.grade === 'verified'
      ? 'Verified Integrity'
      : integrity.grade === 'advisory'
        ? 'Advisory'
        : 'Degraded';
  const [fitToWidth, setFitToWidth] = useState(isPresentation);
  const [manualZoom, setManualZoom] = useState(DEFAULT_ZOOM);
  const [fitZoom, setFitZoom] = useState(DEFAULT_ZOOM);
  const [outlineOpen, setOutlineOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [outline, setOutline] = useState<readonly OutlineItem[]>([]);
  const [activeSlideIndex, setActiveSlideIndex] = useState(0);
  const [slideView, setSlideView] = useState<SlideView>('scroll');
  slideViewRef.current = slideView;
  const [notePopover, setNotePopover] = useState<NotePopover | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [findQuery, setFindQuery] = useState('');
  const [matchIndex, setMatchIndex] = useState(-1);
  const [matchCount, setMatchCount] = useState(0);

  const zoom = fitToWidth ? fitZoom : manualZoom;

  useEffect(() => {
    setFitToWidth(doc.kind === 'presentation');
    setManualZoom(DEFAULT_ZOOM);
    setShowMarkup(false);
    activeSlideRef.current = 0;
    setActiveSlideIndex(0);
    setSlideView('scroll');
    popoverAnchorRef.current = null;
    setNotePopover(null);
  }, [doc]);

  // Compute Fit-to-Width zoom whenever the workspace resizes or the document changes.
  useEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace) {
      return undefined;
    }

    const widthPt =
      doc.kind === 'presentation'
        ? doc.slideWidthPt
        : (doc.sections[0]?.pageSetup.widthPt ?? 612);
    const targetWidthPx = Math.max(1, widthPt * (96 / 72));

    const updateFitZoom = () => {
      const workspaceWidth = workspace.clientWidth;
      if (workspaceWidth <= 0) {
        return;
      }
      const reservePx =
        doc.kind === 'presentation' ? PRESENTATION_FIT_RESERVE_PX : DOCUMENT_FIT_RESERVE_PX;
      const raw = Math.floor(((workspaceWidth - reservePx) / targetWidthPx) * 100);
      setFitZoom(Math.max(40, Math.min(150, raw)));
    };

    updateFitZoom();
    const observer = new ResizeObserver(updateFitZoom);
    observer.observe(workspace);
    return () => {
      observer.disconnect();
    };
  }, [doc]);

  // Mount the document. Disposing on cleanup releases every blob URL the renderer created.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return undefined;
    }
    setRenderError(null);
    try {
      const handle = mountDocument(stage, doc, { mode, highContrast, showMarkup });
      stage.dataset.docLoaded = 'true';
      setOutline(handle.outline);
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
  }, [doc, mode, highContrast, showMarkup]);

  // High contrast applies to the chrome as well as the document.
  useEffect(() => {
    const root = document.documentElement;
    if (highContrast) {
      root.dataset.theme = 'high-contrast';
    } else {
      delete root.dataset.theme;
    }
    return () => {
      delete root.dataset.theme;
    };
  }, [highContrast]);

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
      const hide = slideView === 'single' && index !== activeSlideIndex;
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
  }, [doc, mode, highContrast, showMarkup, slideView, activeSlideIndex]);

  // Footnote / endnote reference links open a preview popover instead of jumping.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'flow') {
      return undefined;
    }
    const onClick = (event: MouseEvent) => {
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
      const text = readRenderedNote(stage, noteId);
      if (text === null) {
        return;
      }
      event.preventDefault();
      const entry = doc.footnotes[noteId];
      const kind = entry?.kind ?? 'footnote';
      const siblings = Object.values(doc.footnotes).filter((note) => note.kind === kind);
      const ordinal = entry === undefined ? 0 : siblings.findIndex((note) => note.id === entry.id) + 1;
      const marker = ordinal > 0 ? String(ordinal) : (link.textContent ?? '').trim();
      const noun = kind === 'endnote' ? 'Endnote' : 'Footnote';
      const bounds = workspaceRef.current?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      popoverAnchorRef.current = link;
      setNotePopover({
        noteId,
        title: marker === '' ? noun : `${noun} ${marker}`,
        text,
        ...placePopover(link, bounds),
      });
    };
    stage.addEventListener('click', onClick);
    return () => {
      stage.removeEventListener('click', onClick);
    };
  }, [doc]);

  const closeNotePopover = useCallback((restoreFocus: boolean) => {
    const anchor = popoverAnchorRef.current;
    popoverAnchorRef.current = null;
    setNotePopover(null);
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
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  // Recompute matches whenever the query or the rendered layout changes.
  useEffect(() => {
    const stage = stageRef.current;
    const matches = stage && findQuery.trim() !== '' ? findMatches(stage, findQuery) : [];
    matchesRef.current = matches;
    setMatchCount(matches.length);
    setMatchIndex(-1);
    paintHighlights(matches, -1);
    return () => {
      clearHighlights();
    };
  }, [doc, mode, highContrast, findQuery]);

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
      behavior: 'smooth',
    });
  }

  function jumpToOutline(id: string): void {
    const target = stageRef.current?.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  const jumpToSlide = useCallback(
    (index: number) => {
      if (doc.kind !== 'presentation' || doc.slides.length === 0) {
        return;
      }
      const clamped = Math.max(0, Math.min(doc.slides.length - 1, index));
      activeSlideRef.current = clamped;
      setActiveSlideIndex(clamped);
      if (slideViewRef.current === 'single') {
        workspaceRef.current?.scrollTo({ top: 0, behavior: 'auto' });
        return;
      }
      const target = stageRef.current?.querySelector<HTMLElement>(
        `section.odv-slide[data-slide-index="${clamped}"]`,
      );
      target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    },
    [doc],
  );

  // Global keyboard shortcuts: Cmd/Ctrl+F, Escape for Inspector, and presentation slide navigation.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        findInputRef.current?.focus();
        findInputRef.current?.select();
        return;
      }

      if (event.key === 'Escape') {
        if (popoverAnchorRef.current !== null) {
          closeNotePopover(true);
          return;
        }
        if (document.activeElement !== findInputRef.current && inspectorOpen) {
          setInspectorOpen(false);
        }
        return;
      }

      if (
        doc.kind === 'presentation' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        const target = event.target as HTMLElement | null;
        const tag = target?.tagName;
        const isEditable =
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target?.isContentEditable === true;
        if (isEditable) {
          return;
        }

        if (event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === 'PageDown') {
          event.preventDefault();
          jumpToSlide(activeSlideRef.current + 1);
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp' || event.key === 'PageUp') {
          event.preventDefault();
          jumpToSlide(activeSlideRef.current - 1);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [doc.kind, inspectorOpen, jumpToSlide, closeNotePopover]);

  const handleFindKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      jumpToMatch(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      setFindQuery('');
    }
  };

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
      <header className={`${styles.toolbar} no-print`}>
        <div className={styles.toolbarGroup}>
          <button type="button" className={styles.button} onClick={onClose}>
            ← Open another
          </button>
        </div>

        <h1 className={styles.toolbarTitle} title={title}>
          {title}
        </h1>

        {!isPresentation && (
          <div className={styles.toolbarGroup} role="group" aria-label="Layout">
            <button
              type="button"
              className={styles.button}
              aria-pressed={mode === 'page-sheet'}
              onClick={() => setMode('page-sheet')}
            >
              Page-Sheet
            </button>
            <button
              type="button"
              className={styles.button}
              aria-pressed={mode === 'paginated'}
              onClick={() => setMode('paginated')}
            >
              Paginated
            </button>
            <button
              type="button"
              className={styles.button}
              aria-pressed={mode === 'reflow'}
              onClick={() => setMode('reflow')}
            >
              Reflow
            </button>
          </div>
        )}

        {isPresentation && (
          <div className={styles.toolbarGroup} role="group" aria-label="Slide view">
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
          </div>
        )}

        <div className={styles.toolbarGroup} role="group" aria-label="Zoom">
          <button
            type="button"
            className={styles.button}
            aria-label="Zoom out"
            disabled={!fitToWidth && manualZoom <= MIN_ZOOM}
            onClick={() => {
              const next =
                [...ZOOM_STEPS].reverse().find((step) => step < zoom) ?? MIN_ZOOM;
              setFitToWidth(false);
              setManualZoom(next);
            }}
          >
            -
          </button>
          <button
            type="button"
            className={`${styles.button} ${styles.zoomReadout}`}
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
            className={styles.button}
            aria-label="Zoom in"
            disabled={!fitToWidth && manualZoom >= MAX_ZOOM}
            onClick={() => {
              const next =
                ZOOM_STEPS.find((step) => step > zoom) ?? MAX_ZOOM;
              setFitToWidth(false);
              setManualZoom(next);
            }}
          >
            +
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

        <div className={styles.toolbarGroup}>
          <button
            type="button"
            className={styles.button}
            aria-pressed={outlineOpen}
            onClick={() => setOutlineOpen((open) => !open)}
          >
            Outline
          </button>
          <input
            ref={findInputRef}
            type="search"
            className={styles.findInput}
            placeholder="Find in document"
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
            className={styles.button}
            aria-label="Previous match"
            disabled={matchCount === 0}
            onClick={() => jumpToMatch(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className={styles.button}
            aria-label="Next match"
            disabled={matchCount === 0}
            onClick={() => jumpToMatch(1)}
          >
            ↓
          </button>
        </div>

        <div className={styles.toolbarGroup}>
          <button type="button" className={styles.button} onClick={() => window.print()}>
            Print
          </button>
          <button
            type="button"
            className={styles.button}
            aria-pressed={highContrast}
            onClick={() => setHighContrast((on) => !on)}
          >
            High Contrast
          </button>
          {docHasMarkup && (
            <button
              type="button"
              className={styles.button}
              aria-pressed={showMarkup}
              onClick={() => setShowMarkup((on) => !on)}
            >
              Markup
            </button>
          )}
          <button
            type="button"
            className={styles.button}
            aria-pressed={inspectorOpen}
            title={`Inspector — ${integrityLabel}`}
            data-integrity-grade={integrity.grade}
            onClick={() => setInspectorOpen((open) => !open)}
          >
            Inspector
            <span className={styles.integrityDot} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className={styles.body}>
        {outlineOpen && (
          <aside className={`${styles.sidebar} no-print`} aria-label="Document outline">
            <div className={styles.panelHeader}>
              <h2 className={styles.panelTitle}>
                {isPresentation ? `Slides (${doc.slides.length})` : 'Outline'}
              </h2>
              <button
                type="button"
                className={styles.button}
                aria-label="Hide outline"
                onClick={() => setOutlineOpen(false)}
              >
                ×
              </button>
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
                          {slideLabel}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : outline.length === 0 ? (
              <p className={styles.muted}>This document has no headings.</p>
            ) : (
              <ul className={styles.outlineList}>
                {outline.map((item) => (
                  <li key={item.id} style={{ paddingLeft: `${Math.max(0, item.level - 1) * 12}px` }}>
                    <button
                      type="button"
                      className={styles.outlineButton}
                      title={item.text}
                      onClick={() => jumpToOutline(item.id)}
                    >
                      {item.text}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}

        <main ref={workspaceRef} className={styles.workspace} aria-label="Document" tabIndex={0}>
          {renderError !== null && (
            <div role="alert" className={styles.alert}>
              {renderError}
            </div>
          )}
          {isPresentation && slideView === 'single' && doc.slides.length > 0 && (
            <div
              className={`${styles.slideControls} no-print`}
              role="group"
              aria-label="Slide navigation"
            >
              <button
                type="button"
                className={styles.button}
                disabled={activeSlideIndex <= 0}
                onClick={() => jumpToSlide(activeSlideIndex - 1)}
              >
                <span aria-hidden="true">← </span>Previous
              </button>
              <span className={styles.slideCounter} aria-live="polite">
                Slide {activeSlideIndex + 1} of {doc.slides.length}
              </span>
              <button
                type="button"
                className={styles.button}
                disabled={activeSlideIndex >= doc.slides.length - 1}
                onClick={() => jumpToSlide(activeSlideIndex + 1)}
              >
                Next<span aria-hidden="true"> →</span>
              </button>
            </div>
          )}
          <div className={styles.zoomFrame} style={{ zoom: zoom / 100 }}>
            <div ref={stageRef} className={styles.stage} data-testid="document-stage" />
          </div>
        </main>

        {inspectorOpen && (
          <aside className={`${styles.inspector} no-print`} aria-label="OOXML inspector">
            <div className={styles.panelHeader}>
              <h2 className={styles.panelTitle}>Inspector</h2>
              <button
                type="button"
                className={styles.button}
                aria-label="Hide inspector"
                onClick={() => setInspectorOpen(false)}
              >
                ×
              </button>
            </div>
            <Inspector doc={doc} integrity={integrity} />
          </aside>
        )}
      </div>

      {notePopover !== null && (
        <div
          ref={popoverRef}
          className={`${styles.notePopover} no-print`}
          role="dialog"
          aria-label="Note preview"
          data-testid="footnote-popover"
          tabIndex={-1}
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
              className={styles.button}
              aria-label="Close"
              onClick={() => closeNotePopover(true)}
            >
              ×
            </button>
          </div>
          <p className={styles.notePopoverBody}>{notePopover.text}</p>
          <div className={styles.notePopoverFooter}>
            <button
              type="button"
              className={styles.button}
              onClick={() => jumpToNote(notePopover.noteId)}
            >
              Jump to notes
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
