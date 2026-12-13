import { useCallback, useEffect, useRef, useState } from 'react';
import type { OfficeDocumentIR } from '@office-document-viewer/core';
import { Landing } from './components/Landing';
import { Viewer } from './components/Viewer';
import {
  FriendlyLoadError,
  describeSource,
  loadDocument,
  type DocumentSource,
} from './lib/load';

type Phase =
  | { readonly kind: 'landing'; readonly error: string | null }
  | { readonly kind: 'loading'; readonly label: string }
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

export function App() {
  const [phase, setPhase] = useState<Phase>({ kind: 'landing', error: null });
  const controllerRef = useRef<AbortController | null>(null);

  const cancelPending = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const open = useCallback(
    (source: DocumentSource) => {
      cancelPending();
      const controller = new AbortController();
      controllerRef.current = controller;
      setPhase({ kind: 'loading', label: `Opening ${describeSource(source)}…` });

      loadDocument(source, controller.signal).then(
        ({ doc, title }) => {
          if (!controller.signal.aborted) {
            setPhase({ kind: 'ready', doc, title });
          }
        },
        (error: unknown) => {
          if (!controller.signal.aborted) {
            setPhase({ kind: 'landing', error: errorMessage(error) });
          }
        },
      );
    },
    [cancelPending],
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

  const closeDocument = useCallback(() => {
    cancelPending();
    writeFileParam(null);
    setPhase({ kind: 'landing', error: null });
  }, [cancelPending]);

  // Load `?file=` on start, and keep the view in step with browser back/forward.
  useEffect(() => {
    const initial = readFileParam();
    if (initial !== null) {
      open({ kind: 'url', raw: initial });
    }

    const onPopState = () => {
      const raw = readFileParam();
      if (raw !== null) {
        open({ kind: 'url', raw });
      } else {
        cancelPending();
        setPhase({ kind: 'landing', error: null });
      }
    };

    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      cancelPending();
    };
  }, [open, cancelPending]);

  if (phase.kind === 'ready') {
    return <Viewer doc={phase.doc} title={phase.title} onClose={closeDocument} />;
  }

  return (
    <Landing
      error={phase.kind === 'landing' ? phase.error : null}
      loadingLabel={phase.kind === 'loading' ? phase.label : null}
      onOpenFile={openFile}
      onOpenRemote={openRemote}
    />
  );
}
