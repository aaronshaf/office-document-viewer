import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { OfficeDocumentIR } from '@office-document-viewer/core';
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

  const isPresentation = doc.kind === 'presentation';

  const [mode, setMode] = useState<RenderMode>('page-sheet');
  const [highContrast, setHighContrast] = useState(false);
  const [showMarkup, setShowMarkup] = useState(false);
  const docHasMarkup = useMemo(() => hasMarkup(doc), [doc]);
  const [fitToWidth, setFitToWidth] = useState(isPresentation);
  const [manualZoom, setManualZoom] = useState(DEFAULT_ZOOM);
  const [fitZoom, setFitZoom] = useState(DEFAULT_ZOOM);
  const [outlineOpen, setOutlineOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [outline, setOutline] = useState<readonly OutlineItem[]>([]);
  const [activeSlideIndex, setActiveSlideIndex] = useState(0);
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
  }, [doc.kind, inspectorOpen, jumpToSlide]);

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
            onClick={() => setInspectorOpen((open) => !open)}
          >
            Inspector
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
            <Inspector doc={doc} />
          </aside>
        )}
      </div>
    </div>
  );
}
