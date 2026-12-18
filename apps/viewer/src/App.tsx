import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import i18n from './i18n';
import { DocumentLoadCoordinator, type OfficeDocumentIR } from '@office-document-viewer/core';
import { FormatIcon, normalizeFormatIconKind, type DocumentFormatIconKind } from './components/FormatIcon';
import { Landing } from './components/Landing';
import type { ViewerSearch } from './router';
import { PasswordDialog } from './components/PasswordDialog';
import { Viewer, type ViewerUrlViewState } from './components/Viewer';
import { isMobileViewport } from './components/viewer/viewerHelpers';
import {
  EncryptedDocumentError,
  FriendlyLoadError,
  describeSource,
  loadDocument,
  type DocumentSource,
  unlockDocument,
  type ParseProgressEvent,
} from './lib/load';
import {
  INITIAL_PASSWORD_PROMPT,
  beginUnlock,
  clearPrompt,
  promptForPassword,
  unlockErrorMessage,
  unlockFailed,
  type PasswordPromptState,
} from './lib/password';
import { DocumentParseError } from '@office-document-viewer/core';
import { useDisplayPreferences } from './lib/theme';
import styles from './App.module.css';

type Phase =
  | { readonly kind: 'landing'; readonly error: string | null }
  | {
      readonly kind: 'loading';
      readonly title: string;
      readonly progressFraction: number;
      readonly progressDetail: string | null;
    }
  | { readonly kind: 'ready'; readonly doc: OfficeDocumentIR; readonly title: string };

function initialPhaseForSearch(file: string | undefined): Phase {
  if (file === undefined) {
    return { kind: 'landing', error: null };
  }
  const title = describeSource({ kind: 'url', raw: file });
  return {
    kind: 'loading',
    title,
    progressFraction: 0,
    progressDetail: null,
  };
}

/** Dispatched on `window` by main.tsx when the OS opens a supported file with the installed PWA. */
const LAUNCH_FILE_EVENT = 'odv-launch-file';

/** OS-launched files this session has already opened (see the launch consumer in `App`). */
const handledLaunchFiles = new WeakSet<File>();

function errorMessage(error: unknown): string {
  if (error instanceof FriendlyLoadError) {
    return error.message;
  }
  return i18n.t('app.genericError');
}

/** Keeps the loading progress bar from retreating during a single open request. */
export function mergeMonotonicProgressFraction(current: number, incoming: number): number {
  const clamped = Math.max(0, Math.min(1, incoming));
  return Math.max(current, clamped);
}

/** GPU scaleX value for the direct-link loading track (small minimum so the bar is visible at 0%). */
export function loadingProgressBarScale(fraction: number): number {
  return Math.max(0.08, Math.max(0, Math.min(1, fraction)));
}

function inferLoadingFormat(title: string): DocumentFormatIconKind {
  const match = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(title.trim());
  return normalizeFormatIconKind(match?.[1] ?? 'docx');
}

type MutableViewerSearch = { -readonly [K in keyof ViewerSearch]: ViewerSearch[K] };

/** Removes the view-state params (`mode`, `zoom`, `page`, `slide`, `pos`) so a document starts from a clean view. */
function withoutViewState(prev: ViewerSearch): MutableViewerSearch {
  return withViewState(prev, {});
}

/** Sets the view-state params from `state`, deleting any that are absent; other params are kept. */
function withViewState(prev: ViewerSearch, state: ViewerUrlViewState): MutableViewerSearch {
  const next: MutableViewerSearch = { ...prev };
  delete next.mode;
  delete next.zoom;
  delete next.page;
  delete next.slide;
  delete next.pos;
  delete next.b;
  if (state.mode !== undefined) {
    next.mode = state.mode;
  }
  if (state.zoom !== undefined) {
    next.zoom = state.zoom;
  }
  if (state.page !== undefined) {
    next.page = state.page;
  }
  if (state.slide !== undefined) {
    next.slide = state.slide;
  }
  if (state.pos !== undefined) {
    next.pos = state.pos;
  }
  if (state.b !== undefined) {
    next.b = state.b;
  }
  return next;
}

function sameViewState(state: ViewerUrlViewState, search: ViewerSearch): boolean {
  return (
    state.mode === search.mode &&
    state.zoom === search.zoom &&
    state.page === search.page &&
    state.slide === search.slide &&
    state.pos === search.pos &&
    state.b === search.b
  );
}

function createCoordinator(
  onProgressRef: { readonly current: ((event: ParseProgressEvent) => void) | null },
): DocumentLoadCoordinator<DocumentSource> {
  return new DocumentLoadCoordinator<DocumentSource>(async (source, signal) => {
    const { doc } = await loadDocument(source, signal as AbortSignal, (event) => {
      onProgressRef.current?.(event);
    });
    return doc;
  });
}

export function App() {
  const { t } = useTranslation();
  const display = useDisplayPreferences();
  const search = useSearch({ from: '/' });
  const navigate = useNavigate({ from: '/' });
  const [phase, setPhase] = useState<Phase>(() => initialPhaseForSearch(search.file));
  const coordinatorRef = useRef<DocumentLoadCoordinator<DocumentSource> | null>(null);
  const [passwordPrompt, setPasswordPrompt] = useState<PasswordPromptState>(INITIAL_PASSWORD_PROMPT);
  const passwordPromptRef = useRef(passwordPrompt);
  passwordPromptRef.current = passwordPrompt;
  const titlesRef = useRef(new Map<number, string>());
  const progressHandlerRef = useRef<((event: ParseProgressEvent) => void) | null>(null);
  const priorFileInSearchRef = useRef<string | undefined>(search.file);
  const openingLocalFileRef = useRef(false);
  const searchRef = useRef(search);
  searchRef.current = search;

  // Visual state from the URL, passed to the Viewer so a deep link restores the same view.
  const { mode, zoom, page, slide, pos, b } = search;
  const initialViewState = useMemo<ViewerUrlViewState>(
    () => ({
      ...(mode !== undefined ? { mode } : {}),
      ...(zoom !== undefined ? { zoom } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(slide !== undefined ? { slide } : {}),
      ...(pos !== undefined ? { pos } : {}),
      ...(b !== undefined ? { b } : {}),
    }),
    [mode, zoom, page, slide, pos, b],
  );

  // Mirror live visual state back into the URL with replace, so scrolling and paging never add history entries.
  const onViewStateChange = useCallback(
    (nextState: ViewerUrlViewState) => {
      const current = searchRef.current;
      if (current.file === undefined || sameViewState(nextState, current)) {
        return;
      }
      navigate({
        to: '/',
        replace: true,
        search: (prev) => withViewState(prev, nextState),
      });
    },
    [navigate],
  );

  const clearFileSearch = useCallback(() => {
    navigate({
      to: '/',
      search: (prev) => {
        const next = withoutViewState(prev);
        delete next.file;
        return next;
      },
    });
  }, [navigate]);

  const getCoordinator = useCallback(() => {
    if (coordinatorRef.current === null) {
      coordinatorRef.current = createCoordinator(progressHandlerRef);
    }
    return coordinatorRef.current;
  }, []);

  const cancelPending = useCallback(() => {
    coordinatorRef.current?.cancel();
  }, []);

  const open = useCallback(
    (source: DocumentSource) => {
      void getCoordinator().load(source);
    },
    [getCoordinator],
  );

  const openRemote = useCallback(
    (raw: string) => {
      navigate({
        to: '/',
        search: (prev) => ({ ...withoutViewState(prev), file: raw }),
      });
    },
    [navigate],
  );

  const openFile = useCallback(
    (file: File) => {
      openingLocalFileRef.current = true;
      clearFileSearch();
      open({ kind: 'file', file });
    },
    [clearFileSearch, open],
  );

  // Web File Handling (installed PWA): main.tsx's launchQueue consumer stores OS-launched files on
  // `window.__odvPendingLaunchFiles` and then dispatches `odv-launch-file`. Consume that queue on mount (for
  // launches that arrived before this listener existed) and on every event, opening the first file not yet
  // opened through the same path as the file picker. The array itself is left intact; `handledLaunchFiles`
  // records what has been opened, so a file is never opened twice (including across remounts).
  useEffect(() => {
    const drainLaunchQueue = () => {
      const fresh = (window.__odvPendingLaunchFiles ?? []).filter((file) => !handledLaunchFiles.has(file));
      const [first] = fresh;
      if (first !== undefined) {
        handledLaunchFiles.add(first);
        openFile(first);
      }
    };
    drainLaunchQueue();
    window.addEventListener(LAUNCH_FILE_EVENT, drainLaunchQueue);
    return () => {
      window.removeEventListener(LAUNCH_FILE_EVENT, drainLaunchQueue);
    };
  }, [openFile]);

  const cancelPassword = useCallback(() => {
    setPasswordPrompt(clearPrompt());
  }, []);

  const submitPassword = useCallback(
    (password: string) => {
      const pending = passwordPromptRef.current.pending;
      if (pending === null) {
        return;
      }
      setPasswordPrompt((current) => beginUnlock(current));
      unlockDocument(pending.bytes, password).then(
        (doc) => {
          setPasswordPrompt(clearPrompt());
          clearFileSearch();
          setPhase({ kind: 'ready', doc, title: pending.name });
        },
        (error: unknown) => {
          const code = error instanceof DocumentParseError ? error.code : null;
          setPasswordPrompt((current) =>
            unlockFailed(current, unlockErrorMessage(code, pending.name)),
          );
        },
      );
    },
    [clearFileSearch],
  );

  const closeDocument = useCallback(() => {
    clearFileSearch();
    cancelPending();
  }, [clearFileSearch, cancelPending]);

  useEffect(() => {
    const coordinator = getCoordinator();
    const titles = titlesRef.current;

    const unsubscribe = coordinator.subscribe((state) => {
      switch (state.status) {
        case 'idle':
          setPhase({ kind: 'landing', error: null });
          break;
        case 'loading': {
          setPasswordPrompt(clearPrompt());
          const title = describeSource(state.source);
          titles.set(state.requestId, title);
          progressHandlerRef.current = (event) => {
            setPhase((current) =>
              current.kind === 'loading'
                ? {
                    ...current,
                    progressFraction: mergeMonotonicProgressFraction(
                      current.progressFraction,
                      event.fraction,
                    ),
                    progressDetail: event.detail ?? null,
                  }
                : {
                    kind: 'loading',
                    title,
                    progressFraction: mergeMonotonicProgressFraction(0, event.fraction),
                    progressDetail: event.detail ?? null,
                  },
            );
          };
          setPhase({
            kind: 'loading',
            title,
            progressFraction: 0,
            progressDetail: null,
          });
          break;
        }
        case 'ready': {
          const title = titles.get(state.requestId) ?? i18n.t('app.documentFallback');
          titles.delete(state.requestId);
          progressHandlerRef.current = null;
          setPhase({ kind: 'ready', doc: state.document, title });
          break;
        }
        case 'error':
          titles.delete(state.requestId);
          progressHandlerRef.current = null;
          if (state.error instanceof EncryptedDocumentError) {
            setPasswordPrompt(
              promptForPassword({ bytes: state.error.bytes, name: state.error.fileName }),
            );
            setPhase({ kind: 'landing', error: null });
          } else {
            setPhase({ kind: 'landing', error: errorMessage(state.error) });
          }
          break;
      }
    });

    return () => {
      unsubscribe();
      coordinator.dispose();
      if (coordinatorRef.current === coordinator) {
        coordinatorRef.current = null;
      }
      titles.clear();
    };
  }, [getCoordinator]);

  useEffect(() => {
    const coordinator = getCoordinator();
    const raw = search.file ?? null;
    const prior = priorFileInSearchRef.current;
    priorFileInSearchRef.current = search.file;

    if (raw !== null) {
      void coordinator.load({ kind: 'url', raw });
    } else if (prior !== undefined) {
      if (openingLocalFileRef.current) {
        openingLocalFileRef.current = false;
      } else {
        coordinator.cancel();
      }
    }
  }, [getCoordinator, search.file]);

  if (phase.kind === 'ready') {
    return (
      <Viewer
        doc={phase.doc}
        title={phase.title}
        onClose={closeDocument}
        display={display}
        initialViewState={initialViewState}
        onViewStateChange={onViewStateChange}
      />
    );
  }

  // Direct document URLs (`/?file=...`) render a viewer-matched loading shell immediately
  // instead of flashing the Landing page before the document finishes fetching & parsing.
  const isDirectLoading =
    search.file !== undefined &&
    passwordPrompt.pending === null &&
    (phase.kind === 'loading' || (phase.kind === 'landing' && phase.error === null));
  if (isDirectLoading) {
    const loadingTitle =
      phase.kind === 'loading' ? phase.title : describeSource({ kind: 'url', raw: search.file });
    const loadingLabel = t('app.opening', { title: loadingTitle });
    const loadingDetail = phase.kind === 'loading' ? phase.progressDetail : null;
    const fraction =
      phase.kind === 'loading' ? Math.max(0, Math.min(1, phase.progressFraction)) : 0;
    const pct = Math.round(fraction * 100);
    const progressScale = loadingProgressBarScale(fraction);
    const loadingMobile = isMobileViewport();
    const loadingFormat = inferLoadingFormat(loadingTitle);
    const progressTrack = (
      <div
        className={styles.loadingProgressTrack}
        role="progressbar"
        aria-label={t('app.openingDocument')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div
          className={styles.loadingProgressBar}
          style={{ transform: `scaleX(${progressScale})` }}
        />
      </div>
    );
    return (
      <div className={styles.loadingShell} data-testid="document-loading-shell">
        {loadingMobile ? (
          <header className={`${styles.toolbar} ${styles.mobileToolbar} ${styles.loadingChrome}`}>
            <div className={styles.mobileAppBar}>
              <button
                type="button"
                className={`${styles.button} ${styles.mobileIconButton}`}
                onClick={closeDocument}
                aria-label={t('app.backToDocuments')}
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
              <h1 className={styles.mobileToolbarTitle} title={loadingTitle}>
                {loadingTitle}
              </h1>
            </div>
            {progressTrack}
          </header>
        ) : (
          <header className={`${styles.toolbar} ${styles.toolbarDesktop} ${styles.loadingChrome}`}>
            <div className={styles.toolbarPrimaryWrap}>
              <div className={styles.toolbarPrimaryClip}>
                <div className={styles.toolbarPrimary}>
                  <button
                    type="button"
                    className={styles.toolbarDocButton}
                    onClick={closeDocument}
                    aria-label={t('app.backToDocuments')}
                  >
                    <FormatIcon format={loadingFormat} size={28} />
                  </button>
                  <div className={styles.toolbarTitleStack}>
                    <div className={styles.toolbarTitleRow}>
                      <h1 className={styles.toolbarTitle} title={loadingTitle}>
                        {loadingTitle}
                      </h1>
                    </div>
                    <div
                      className={`${styles.toolbarMenuBar} ${styles.loadingMenuBarSpacer}`}
                      aria-hidden="true"
                    >
                      <span className={styles.toolbarMenuTrigger}>{'\u00a0'}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div className={styles.loadingToolbarSecondary} aria-hidden="true" />
            {progressTrack}
          </header>
        )}
        <main className={styles.loadingStage} aria-busy="true">
          <div className={styles.loadingStatus} role="status" aria-live="polite">
            <div className={styles.loadingStatusInner}>
              <span className={styles.spinner} aria-hidden="true" />
              <div className={styles.loadingStatusColumn}>
                <span className={styles.loadingPrimaryLabel}>{loadingLabel}</span>
                <span className={styles.loadingDetail}>
                  {loadingDetail ?? '\u00a0'}
                </span>
              </div>
            </div>
          </div>
        </main>
        {!loadingMobile && <footer className={styles.loadingStatusBar} aria-hidden="true" />}
      </div>
    );
  }

  return (
    <>
      <Landing
        error={phase.kind === 'landing' ? phase.error : null}
        loadingLabel={phase.kind === 'loading' ? t('app.opening', { title: phase.title }) : null}
        loadingProgress={phase.kind === 'loading' ? phase.progressFraction : null}
        loadingProgressDetail={phase.kind === 'loading' ? phase.progressDetail : null}
        onOpenFile={openFile}
        onOpenRemote={openRemote}
        display={display}
      />
      {passwordPrompt.pending !== null && (
        <PasswordDialog
          fileName={passwordPrompt.pending.name}
          error={passwordPrompt.error}
          busy={passwordPrompt.busy}
          onSubmit={submitPassword}
          onCancel={cancelPassword}
        />
      )}
    </>
  );
}