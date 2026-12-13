import type { OfficeDocumentIR } from '../ir/types.js';

/** Structural subset of `AbortSignal`, so this module needs no DOM typings. */
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

interface AbortControllerLike {
  readonly signal: AbortSignalLike;
  abort(): void;
}

// Provided by every supported runtime (browsers, Node, Bun, Deno, workers).
declare const AbortController: new () => AbortControllerLike;

export type LoadState<S> =
  | { readonly status: 'idle' }
  | { readonly status: 'loading'; readonly requestId: number; readonly source: S }
  | { readonly status: 'ready'; readonly requestId: number; readonly document: OfficeDocumentIR }
  | { readonly status: 'error'; readonly requestId: number; readonly error: Error };

export type LoadOutcome =
  | { readonly requestId: number; readonly status: 'ready'; readonly document: OfficeDocumentIR }
  | { readonly requestId: number; readonly status: 'error'; readonly error: Error }
  /** A newer `load`/`cancel`/`dispose` made this request stale; its result was discarded. */
  | { readonly requestId: number; readonly status: 'superseded' };

export type DocumentLoader<S> = (source: S, signal: AbortSignalLike) => Promise<OfficeDocumentIR>;

/**
 * Race-free load coordinator. Every `load()` gets a monotonically increasing request id; only the
 * newest request may commit state, so a slow earlier load can never overwrite a newer one.
 * Pure and DOM-free: inject the `loader` to drive it deterministically in tests.
 */
export class DocumentLoadCoordinator<S = Uint8Array> {
  private current: LoadState<S> = { status: 'idle' };
  private latestId = 0;
  private controller: AbortControllerLike | undefined;
  private readonly listeners = new Set<(state: LoadState<S>) => void>();
  private disposed = false;

  constructor(private readonly loader: DocumentLoader<S>) {}

  get state(): LoadState<S> {
    return this.current;
  }

  /** The id of the newest request issued so far (0 before any load). */
  get latestRequestId(): number {
    return this.latestId;
  }

  subscribe(listener: (state: LoadState<S>) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(state: LoadState<S>): void {
    this.current = state;
    for (const l of [...this.listeners]) l(state);
  }

  private abortCurrent(): void {
    const c = this.controller;
    this.controller = undefined;
    c?.abort();
  }

  async load(source: S): Promise<LoadOutcome> {
    if (this.disposed) return { requestId: this.latestId, status: 'superseded' };
    this.abortCurrent();
    const requestId = ++this.latestId;
    const controller = new AbortController();
    this.controller = controller;
    this.setState({ status: 'loading', requestId, source });

    try {
      const document = await this.loader(source, controller.signal);
      if (requestId !== this.latestId) return { requestId, status: 'superseded' };
      if (this.controller === controller) this.controller = undefined;
      this.setState({ status: 'ready', requestId, document });
      return { requestId, status: 'ready', document };
    } catch (cause) {
      if (requestId !== this.latestId) return { requestId, status: 'superseded' };
      if (this.controller === controller) this.controller = undefined;
      const error = cause instanceof Error ? cause : new Error(String(cause));
      this.setState({ status: 'error', requestId, error });
      return { requestId, status: 'error', error };
    }
  }

  /** Aborts the in-flight request (if any), invalidates it, and returns to `idle`. */
  cancel(): void {
    this.latestId += 1;
    this.abortCurrent();
    if (this.current.status !== 'idle') this.setState({ status: 'idle' });
  }

  dispose(): void {
    if (this.disposed) return;
    this.latestId += 1;
    this.abortCurrent();
    this.disposed = true;
    this.current = { status: 'idle' };
    this.listeners.clear();
  }
}
