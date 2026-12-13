import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { OfficeDocumentIR } from '@office-document-viewer/core';
import { mountDocument, type OutlineItem, type RenderMode } from '@office-document-viewer/renderer';
import styles from '../App.module.css';
import { clearHighlights, findMatches, paintHighlights } from '../lib/find';
import { Inspector } from './Inspector';

const ZOOM_STEPS = [50, 75, 90, 100, 115, 125, 150, 175, 200] as const;
const DEFAULT_ZOOM_INDEX = ZOOM_STEPS.indexOf(100);

export interface ViewerProps {
  readonly doc: OfficeDocumentIR;
  readonly title: string;
  readonly onClose: () => void;
}

export function Viewer({ doc, title, onClose }: ViewerProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const matchesRef = useRef<Range[]>([]);

  const [mode, setMode] = useState<RenderMode>('page-sheet');
  const [highContrast, setHighContrast] = useState(false);
  const [zoomIndex, setZoomIndex] = useState(DEFAULT_ZOOM_INDEX);
  const [outlineOpen, setOutlineOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [outline, setOutline] = useState<readonly OutlineItem[]>([]);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [findQuery, setFindQuery] = useState('');
  const [matchIndex, setMatchIndex] = useState(-1);
  const [matchCount, setMatchCount] = useState(0);

  const zoom = ZOOM_STEPS[zoomIndex] ?? 100;

  // Mount the document. Disposing on cleanup releases every blob URL the renderer created.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return undefined;
    }
    setRenderError(null);
    try {
      const handle = mountDocument(stage, doc, { mode, highContrast });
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
  }, [doc, mode, highContrast]);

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

        <div className={styles.toolbarGroup} role="group" aria-label="Zoom">
          <button
            type="button"
            className={styles.button}
            aria-label="Zoom out"
            disabled={zoomIndex === 0}
            onClick={() => setZoomIndex((index) => Math.max(0, index - 1))}
          >
            -
          </button>
          <button
            type="button"
            className={`${styles.button} ${styles.zoomReadout}`}
            aria-label={`Reset zoom to 100%, currently ${zoom}%`}
            onClick={() => setZoomIndex(DEFAULT_ZOOM_INDEX)}
          >
            {zoom}%
          </button>
          <button
            type="button"
            className={styles.button}
            aria-label="Zoom in"
            disabled={zoomIndex === ZOOM_STEPS.length - 1}
            onClick={() => setZoomIndex((index) => Math.min(ZOOM_STEPS.length - 1, index + 1))}
          >
            +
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
              <h2 className={styles.panelTitle}>Outline</h2>
              <button
                type="button"
                className={styles.button}
                aria-label="Hide outline"
                onClick={() => setOutlineOpen(false)}
              >
                ×
              </button>
            </div>
            {outline.length === 0 ? (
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

        <main className={styles.workspace} aria-label="Document" tabIndex={0}>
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
