import { assert, choice, expect, host, test, type Choice } from '@anomaly/tear/mbt';
import { DocumentLoadCoordinator, type LoadState } from '../../src/worker/coordinator.js';
import type { OfficeDocumentIR } from '../../src/ir/types.js';

/**
 * Concurrent model test for the real DocumentLoadCoordinator. The loader hands out a controllable
 * deferred per call, so earlier (slow) loads can settle AFTER newer (fast) ones.
 */

type Act =
  | { op: 'load' }
  | { op: 'cancel' }
  | { op: 'dispose' }
  | { op: 'resolve'; load: number }
  | { op: 'reject'; load: number };

interface Deferred {
  readonly loadNo: number;
  /** The coordinator request id this load was issued under. */
  readonly requestId: number;
  settled: boolean;
  resolve(): void;
  reject(): void;
}

interface App {
  readonly coordinator: DocumentLoadCoordinator<number>;
  readonly deferreds: Deferred[];
  nextLoadNo: number;
  /** Request id of the most recent load() that actually started a loader (0 if none). */
  lastStartedRequestId: number;
  /** True once a cancel()/dispose() ran after the most recent load() (in real execution order). */
  invalidatedSinceLoad: boolean;
  disposed: boolean;
  /** Every state transition seen by a subscriber, with the latest id at that instant. */
  readonly violations: string[];
}

interface Snap {
  status: LoadState<number>['status'];
  stateRequestId: number | null;
  documentMarker: number | null;
  latestRequestId: number;
  pending: number[];
  invalidatedSinceLoad: boolean;
  disposed: boolean;
  violations: string[];
}

function fakeDocument(marker: number): OfficeDocumentIR {
  return { marker } as unknown as OfficeDocumentIR;
}

function openApp(): App {
  const deferreds: Deferred[] = [];
  const app: App = {
    // assigned below (needs the loader closure over `app`)
    coordinator: undefined as unknown as DocumentLoadCoordinator<number>,
    deferreds,
    nextLoadNo: 0,
    lastStartedRequestId: 0,
    invalidatedSinceLoad: false,
    disposed: false,
    violations: [],
  };
  const coordinator = new DocumentLoadCoordinator<number>(
    (_source, signal) =>
      new Promise<OfficeDocumentIR>((resolvePromise, rejectPromise) => {
        const requestId = app.coordinator.latestRequestId;
        const d: Deferred = {
          loadNo: app.nextLoadNo++,
          requestId,
          settled: false,
          resolve: () => {
            if (d.settled) return;
            d.settled = true;
            resolvePromise(fakeDocument(requestId));
          },
          reject: () => {
            if (d.settled) return;
            d.settled = true;
            rejectPromise(new Error(`load ${requestId} failed`));
          },
        };
        deferreds.push(d);
        // A real loader would reject on abort; ours stays pending so stale settles happen late.
        void signal;
      }),
  );
  (app as { coordinator: DocumentLoadCoordinator<number> }).coordinator = coordinator;
  coordinator.subscribe((state) => {
    const latest = coordinator.latestRequestId;
    if (state.status === 'ready' || state.status === 'error') {
      if (state.requestId !== latest) {
        app.violations.push(
          `stale ${state.status} for request ${state.requestId} committed while latest is ${latest}`,
        );
      }
    }
    if (state.status === 'ready') {
      const marker = (state.document as unknown as { marker: number }).marker;
      if (marker !== state.requestId) {
        app.violations.push(`ready request ${state.requestId} carries document of ${marker}`);
      }
    }
  });
  return app;
}

const coordinatorHost = host<App, Act, null, Snap>({
  open: openApp,
  act(app, action) {
    switch (action.op) {
      case 'load': {
        if (app.disposed) {
          void app.coordinator.load(0); // ignored by the coordinator once disposed
          return null;
        }
        app.invalidatedSinceLoad = false;
        void app.coordinator.load(app.nextLoadNo);
        app.lastStartedRequestId = app.coordinator.latestRequestId;
        return null;
      }
      case 'cancel':
        app.coordinator.cancel();
        app.invalidatedSinceLoad = true;
        return null;
      case 'dispose':
        app.coordinator.dispose();
        app.invalidatedSinceLoad = true;
        app.disposed = true;
        return null;
      case 'resolve':
        app.deferreds.find((d) => d.loadNo === action.load)?.resolve();
        return null;
      case 'reject':
        app.deferreds.find((d) => d.loadNo === action.load)?.reject();
        return null;
    }
  },
  observe(app): Snap {
    const s = app.coordinator.state;
    return {
      status: s.status,
      stateRequestId: s.status === 'idle' ? null : s.requestId,
      documentMarker:
        s.status === 'ready' ? (s.document as unknown as { marker: number }).marker : null,
      latestRequestId: app.coordinator.latestRequestId,
      pending: app.deferreds.filter((d) => !d.settled).map((d) => d.loadNo),
      invalidatedSinceLoad: app.invalidatedSinceLoad,
      disposed: app.disposed,
      violations: [...app.violations],
    };
  },
});

export default test<Act, Record<string, never>, { coordinator: typeof coordinatorHost }>({
  id: 'document-load-coordinator',
  maxSteps: 14,
  concurrency: 2,
  hosts: { coordinator: coordinatorHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.coordinator;
    const out: Choice<Act>[] = [
      choice<Act>({ op: 'load' }, 4),
      choice<Act>({ op: 'cancel' }, 1),
      choice<Act>({ op: 'dispose' }, 1),
    ];
    for (const loadNo of snap.pending) {
      out.push(choice<Act>({ op: 'resolve', load: loadNo }, 3));
      out.push(choice<Act>({ op: 'reject', load: loadNo }, 1));
    }
    return out;
  },
  act(w, a) {
    w.hosts.coordinator.send(a);
  },
  check(w) {
    const s = w.snapshots.coordinator;

    expect(s.violations, 'no-stale-commit-observed').toEqual([]);

    // A stale/superseded load never overwrites the active ready document, and ready always
    // matches the latest non-cancelled request id.
    if (s.status === 'ready') {
      assert(s.stateRequestId === s.latestRequestId, 'ready-is-latest', JSON.stringify(s));
      assert(s.documentMarker === s.latestRequestId, 'ready-document-is-latest', JSON.stringify(s));
      assert(!s.invalidatedSinceLoad, 'ready-not-cancelled', JSON.stringify(s));
    }
    if (s.status === 'error') {
      assert(s.stateRequestId === s.latestRequestId, 'error-is-latest', JSON.stringify(s));
      assert(!s.invalidatedSinceLoad, 'error-not-cancelled', JSON.stringify(s));
    }
    if (s.status === 'loading') {
      assert(s.stateRequestId === s.latestRequestId, 'loading-is-latest', JSON.stringify(s));
      assert(!s.invalidatedSinceLoad, 'no-loading-after-cancel', JSON.stringify(s));
    }

    // After cancel()/dispose() the state is never stuck in loading: it is idle until a new load.
    if (s.invalidatedSinceLoad) {
      assert(s.status === 'idle', 'idle-after-cancel-or-dispose', JSON.stringify(s));
    }
    if (s.disposed) {
      assert(s.status === 'idle', 'disposed-stays-idle', JSON.stringify(s));
    }

    // `loading` always has a live loader promise that can still settle it (never stuck).
    if (s.status === 'loading') {
      assert(
        s.pending.length > 0,
        'loading-has-pending-loader',
        `loading with nothing pending: ${JSON.stringify(s)}`,
      );
    }
  },
});
