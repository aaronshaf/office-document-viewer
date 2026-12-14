import {
  DocumentParseError,
  parseDocumentWithProgress,
  type DocumentParseErrorCode,
  type OfficeDocumentIR,
  type ParseProgressEvent,
} from '@office-document-viewer/core';

export interface ParseWorkerRequest {
  readonly id: number;
  readonly bytes: ArrayBuffer;
}

export type ParseWorkerProgressMessage = {
  readonly type: 'progress';
  readonly id: number;
  readonly phase: ParseProgressEvent['phase'];
  readonly fraction: number;
  readonly detail?: string;
};

export type ParseWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly doc: OfficeDocumentIR }
  | {
      readonly id: number;
      readonly ok: false;
      readonly code: DocumentParseErrorCode | null;
      readonly message: string;
    };

type OutboundMessage = ParseWorkerResponse | ParseWorkerProgressMessage;

interface WorkerGlobalScopeLike {
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<ParseWorkerRequest>) => void,
  ): void;
  postMessage(message: OutboundMessage): void;
}

const workerScope = self as unknown as WorkerGlobalScopeLike;

workerScope.addEventListener('message', (event: MessageEvent<ParseWorkerRequest>) => {
  const { id, bytes } = event.data;
  try {
    const doc = parseDocumentWithProgress(new Uint8Array(bytes), {}, (ev) => {
      const message: ParseWorkerProgressMessage = {
        type: 'progress',
        id,
        phase: ev.phase,
        fraction: ev.fraction,
        ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
      };
      workerScope.postMessage(message);
    });
    workerScope.postMessage({ id, ok: true, doc });
  } catch (error: unknown) {
    if (error instanceof DocumentParseError) {
      workerScope.postMessage({
        id,
        ok: false,
        code: error.code,
        message: error.message,
      });
    } else {
      workerScope.postMessage({
        id,
        ok: false,
        code: null,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
});