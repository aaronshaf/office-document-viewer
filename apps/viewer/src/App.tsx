import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { DocumentLoadCoordinator, type OfficeDocumentIR } from '@office-document-viewer/core';
import { Landing } from './components/Landing';
import type { LandingFilterType } from './router';
import { PasswordDialog } from './components/PasswordDialog';
import { Viewer } from './components/Viewer';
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
      readonly label: string;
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
    label: `Opening ${title}…`,
    progressFraction: 0,
    progressDetail: null,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof FriendlyLoadError) {
    return error.message;
  }
  return 'Something went wrong while opening this document. Try another file.';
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

  const clearFileSearch = useCallback(() => {
    navigate({
      to: '/',
      search: (prev) => {
        const next = { ...prev };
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
        search: (prev) => ({ ...prev, file: raw }),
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

  const setLandingFilterType = useCallback(
    (type: LandingFilterType | undefined) => {
      navigate({
        to: '/',
        search: (prev) => {
          const next = { ...prev };
          if (type === undefined) {
            delete next.type;
          } else {
            next.type = type;
          }
          return next;
        },
      });
    },
    [navigate],
  );

  const setLandingQuery = useCallback(
    (q: string) => {
      navigate({
        to: '/',
        replace: true,
        search: (prev) => {
          const next = { ...prev };
          if (q.trim() === '') {
            delete next.q;
          } else {
            next.q = q;
          }
          return next;
        },
      });
    },
    [navigate],
  );

  const resetLandingFilters = useCallback(() => {
    navigate({
      to: '/',
      search: (prev) => {
        const next = { ...prev };
        delete next.type;
        delete next.q;
        return next;
      },
    });
  }, [navigate]);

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
                    progressFraction: event.fraction,
                    progressDetail: event.detail ?? null,
                  }
                : {
                    kind: 'loading',
                    title,
                    label: `Opening ${title}…`,
                    progressFraction: event.fraction,
                    progressDetail: event.detail ?? null,
                  },
            );
          };
          setPhase({
            kind: 'loading',
            title,
            label: `Opening ${title}…`,
            progressFraction: 0,
            progressDetail: null,
          });
          break;
        }
        case 'ready': {
          const title = titles.get(state.requestId) ?? 'Document';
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
    const loadingLabel = phase.kind === 'loading' ? phase.label : `Opening ${loadingTitle}…`;
    const loadingDetail = phase.kind === 'loading' ? phase.progressDetail : null;
    const pct =
      phase.kind === 'loading'
        ? Math.round(Math.max(0, Math.min(1, phase.progressFraction)) * 100)
        : 0;
    return (
      <div className={styles.loadingShell} data-testid="document-loading-shell">
        <header className={styles.loadingHeader}>
          <button
            type="button"
            className={styles.button}
            onClick={closeDocument}
            aria-label="Back to documents"
          >
            ← Back
          </button>
          <span className={styles.loadingTitle}>{loadingTitle}</span>
        </header>
        <div
          className={styles.loadingProgressTrack}
          role="progressbar"
          aria-label="Opening document"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <div
            className={styles.loadingProgressBar}
            style={{ width: `${Math.max(8, pct)}%` }}
          />
        </div>
        <main className={styles.loadingStage} aria-busy="true">
          <div className={styles.loadingStatus}>
            <span>{loadingLabel}</span>
            {loadingDetail !== null && (
              <span className={styles.loadingDetail}>{loadingDetail}</span>
            )}
          </div>
          <div className={styles.loadingSheet} aria-hidden="true">
            <div className={styles.loadingLineWide} />
            <div className={styles.loadingLineMed} />
            <div className={styles.loadingLineFull} />
            <div className={styles.loadingLineFull} />
            <div className={styles.loadingLineShort} />
          </div>
        </main>
      </div>
    );
  }

  return (
    <>
      <Landing
        error={phase.kind === 'landing' ? phase.error : null}
        loadingLabel={phase.kind === 'loading' ? phase.label : null}
        loadingProgress={phase.kind === 'loading' ? phase.progressFraction : null}
        loadingProgressDetail={phase.kind === 'loading' ? phase.progressDetail : null}
        filterType={search.type}
        searchQuery={search.q ?? ''}
        onFilterTypeChange={setLandingFilterType}
        onSearchQueryChange={setLandingQuery}
        onResetFilters={resetLandingFilters}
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