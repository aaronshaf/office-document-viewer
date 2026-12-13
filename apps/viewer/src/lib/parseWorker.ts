import {
  DocumentParseError,
  parseDocument,
  type DocumentParseErrorCode,
  type OfficeDocumentIR,
} from '@office-document-viewer/core';

export interface ParseWorkerRequest {
  readonly id: number;
  readonly bytes: ArrayBuffer;
}

export type ParseWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly doc: OfficeDocumentIR }
  | {
      readonly id: number;
      readonly ok: false;
      readonly code: DocumentParseErrorCode | null;
      readonly message: string;
    };

interface WorkerGlobalScopeLike {
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<ParseWorkerRequest>) => void,
  ): void;
  postMessage(message: ParseWorkerResponse): void;
}

const workerScope = self as unknown as WorkerGlobalScopeLike;

workerScope.addEventListener('message', (event: MessageEvent<ParseWorkerRequest>) => {
  const { id, bytes } = event.data;
  try {
    const doc = parseDocument(new Uint8Array(bytes));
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
