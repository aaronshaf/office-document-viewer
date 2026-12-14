import { useCallback, useEffect, useRef, useState } from 'react';
import { DocumentLoadCoordinator, type OfficeDocumentIR } from '@office-document-viewer/core';
import { Landing } from './components/Landing';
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

type Phase =
  | { readonly kind: 'landing'; readonly error: string | null }
  | {
      readonly kind: 'loading';
      readonly label: string;
      readonly progressFraction: number;
      readonly progressDetail: string | null;
    }
  | { readonly kind: 'ready'; readonly doc: OfficeDocumentIR; readonly title: string };

const FILE_PARAM = 'file';

function readFileParam(): string | null {
  const value = new URLSearchParams(window.location.search).get(FILE_PARAM);
  return value !== null && value.trim() !== '' ? value : null;
}

/** Writes (or clears) `?file=` without reloading, so the viewer state is shareable and reload-safe. */
function writeFileParam(value: string | null): void {
  const url = new URL(window.location.href);
  if (value === null) {
    url.searchParams.delete(FILE_PARAM);
  } else {
    url.searchParams.set(FILE_PARAM, value);
  }
  if (url.href !== window.location.href) {
    window.history.pushState(null, '', url);
  }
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
  const [phase, setPhase] = useState<Phase>({ kind: 'landing', error: null });
  const coordinatorRef = useRef<DocumentLoadCoordinator<DocumentSource> | null>(null);
  const [passwordPrompt, setPasswordPrompt] = useState<PasswordPromptState>(INITIAL_PASSWORD_PROMPT);
  const passwordPromptRef = useRef(passwordPrompt);
  passwordPromptRef.current = passwordPrompt;
  const titlesRef = useRef(new Map<number, string>());
  const progressHandlerRef = useRef<((event: ParseProgressEvent) => void) | null>(null);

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
      writeFileParam(raw);
      open({ kind: 'url', raw });
    },
    [open],
  );

  const openFile = useCallback(
    (file: File) => {
      writeFileParam(null);
      open({ kind: 'file', file });
    },
    [open],
  );

  const cancelPassword = useCallback(() => {
    setPasswordPrompt(clearPrompt());
  }, []);

  const submitPassword = useCallback((password: string) => {
    const pending = passwordPromptRef.current.pending;
    if (pending === null) {
      return;
    }
    setPasswordPrompt((current) => beginUnlock(current));
    unlockDocument(pending.bytes, password).then(
      (doc) => {
        // Drop the pending bytes (and with them the password) as soon as the document opens.
        setPasswordPrompt(clearPrompt());
        writeFileParam(null);
        setPhase({ kind: 'ready', doc, title: pending.name });
      },
      (error: unknown) => {
        const code = error instanceof DocumentParseError ? error.code : null;
        setPasswordPrompt((current) => unlockFailed(current, unlockErrorMessage(code, pending.name)));
      },
    );
  }, []);

  const closeDocument = useCallback(() => {
    writeFileParam(null);
    cancelPending();
  }, [cancelPending]);

  // Subscribe to the load coordinator, load `?file=` on start, and sync with browser back/forward.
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
                    label: `Opening ${title}…`,
                    progressFraction: event.fraction,
                    progressDetail: event.detail ?? null,
                  },
            );
          };
          setPhase({
            kind: 'loading',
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

    const initial = readFileParam();
    if (initial !== null) {
      void coordinator.load({ kind: 'url', raw: initial });
    }

    const onPopState = () => {
      const raw = readFileParam();
      if (raw !== null) {
        void coordinator.load({ kind: 'url', raw });
      } else {
        coordinator.cancel();
      }
    };

    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      unsubscribe();
      coordinator.dispose();
      if (coordinatorRef.current === coordinator) {
        coordinatorRef.current = null;
      }
      titles.clear();
    };
  }, [getCoordinator]);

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

  return (
    <>
    <Landing
      error={phase.kind === 'landing' ? phase.error : null}
      loadingLabel={phase.kind === 'loading' ? phase.label : null}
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
