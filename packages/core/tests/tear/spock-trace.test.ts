import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DocumentLoadCoordinator, type LoadState } from '../../src/worker/coordinator.js';
import type { OfficeDocumentIR } from '../../src/ir/types.js';
// Test-only deep import: the renderer package is not a dependency of core, and the registry is the
// real implementation under conformance.
import { AssetRegistry, type UrlAdapter } from '../../../renderer/src/assets.js';

/**
 * Trace conformance: run the REAL DocumentLoadCoordinator / AssetRegistry through scripted and
 * seeded-random sequences, log every step as spock JSONL, and ask `spock trace` whether some
 * behavior of the exhaustively checked spec matches step by step.
 */

const SPECS = fileURLToPath(new URL('../../../../specs/', import.meta.url));
const COORD_SPEC = join(SPECS, 'load_coordinator.spock');
const ASSET_SPEC = join(SPECS, 'asset_registry.spock');
const HAS_SPOCK = spawnSync('spock', ['--version'], { stdio: 'ignore' }).status === 0;

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'odv-spock-trace-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function spockTrace(spec: string, traceFile: string, extra: string[] = []): string {
  // execFileSync throws on a non-zero exit, so returning at all means exit code 0.
  return execFileSync('spock', ['trace', spec, traceFile, '--model', 'checked', ...extra], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function writeTrace(name: string, lines: readonly unknown[]): string {
  const file = join(dir, name);
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

/** Small deterministic PRNG so failures are reproducible by seed. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

// ---------------------------------------------------------------- DocumentLoadCoordinator

const MAX_REQ = 5; // must match `MAX_REQ` in specs/load_coordinator.spock

type CoordOp =
  | { op: 'load' }
  | { op: 'cancel' }
  | { op: 'dispose' }
  | { op: 'complete'; req: number }
  | { op: 'fail'; req: number };

function coordState(
  c: DocumentLoadCoordinator<number>,
  pending: ReadonlyMap<number, unknown>,
  disposed: boolean,
) {
  const s: LoadState<number> = c.state;
  const status =
    s.status === 'idle'
      ? 'Idle'
      : s.status === 'loading'
        ? { Loading: s.requestId }
        : s.status === 'ready'
          ? { Ready: s.requestId }
          : { Error: s.requestId };
  return {
    latest: c.latestRequestId,
    status,
    inflight: [...pending.keys()].sort((a, b) => a - b),
    disposed,
  };
}

/** Runs `pick`-driven ops on the real coordinator and returns spock trace lines. */
async function runCoordinator(next: (enabled: CoordOp[]) => CoordOp | undefined): Promise<unknown[]> {
  const pending = new Map<number, { resolve(): void; reject(): void }>();
  const coordinator: DocumentLoadCoordinator<number> = new DocumentLoadCoordinator<number>(
    () =>
      new Promise<OfficeDocumentIR>((resolve, reject) => {
        const id = coordinator.latestRequestId;
        pending.set(id, {
          resolve: () => resolve({ id } as unknown as OfficeDocumentIR),
          reject: () => reject(new Error(`load ${id} failed`)),
        });
      }),
  );
  let disposed = false;
  const lines: unknown[] = [{ state: coordState(coordinator, pending, disposed) }];

  for (;;) {
    const enabled: CoordOp[] = [];
    const latest = coordinator.latestRequestId;
    if (!disposed && latest < MAX_REQ) enabled.push({ op: 'load' }, { op: 'dispose' });
    if (latest < MAX_REQ) enabled.push({ op: 'cancel' });
    for (const req of pending.keys()) enabled.push({ op: 'complete', req }, { op: 'fail', req });
    const chosen = next(enabled);
    if (chosen === undefined) break;

    let action: string;
    let args: number[] = [];
    switch (chosen.op) {
      case 'load':
        void coordinator.load(0);
        action = 'start_load';
        break;
      case 'cancel':
        coordinator.cancel();
        action = 'cancel';
        break;
      case 'dispose':
        coordinator.dispose();
        disposed = true;
        action = 'dispose';
        break;
      case 'complete':
      case 'fail': {
        const entry = pending.get(chosen.req);
        pending.delete(chosen.req);
        if (chosen.op === 'complete') entry?.resolve();
        else entry?.reject();
        action = chosen.op === 'complete' ? 'complete_load' : 'fail_load';
        args = [chosen.req];
        break;
      }
    }
    await flush(); // let the coordinator's promise continuations commit before observing
    lines.push({ action, args, state: coordState(coordinator, pending, disposed) });
  }
  return lines;
}

function scripted(ops: CoordOp[]): (enabled: CoordOp[]) => CoordOp | undefined {
  let i = 0;
  return () => ops[i++];
}

function seeded(seed: number): (enabled: CoordOp[]) => CoordOp | undefined {
  const r = rng(seed);
  return (enabled) => (enabled.length === 0 ? undefined : enabled[Math.floor(r() * enabled.length)]);
}

describe.skipIf(!HAS_SPOCK)('DocumentLoadCoordinator conforms to specs/load_coordinator.spock', () => {
  it('scripted race: slow early load finishing after newer loads, cancel, error, dispose', async () => {
    const lines = await runCoordinator(
      scripted([
        { op: 'load' }, // 1 (slow)
        { op: 'load' }, // 2
        { op: 'fail', req: 2 }, // fast newest request errors
        { op: 'complete', req: 1 }, // slow stale load finishes late: must not overwrite the error
        { op: 'load' }, // 3
        { op: 'cancel' }, // invalidates 3 (latest 4)
        { op: 'complete', req: 3 }, // late settle after cancel stays idle
        { op: 'dispose' }, // latest 5, terminal
      ]),
    );
    const file = writeTrace('coordinator-scripted.jsonl', lines);
    const out = spockTrace(COORD_SPEC, file, ['--require-all-actions']);
    expect(out).toContain('matches');
  });

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))('random run, seed %i', async (seed) => {
    const lines = await runCoordinator(seeded(seed));
    expect(lines.length).toBeGreaterThan(2);
    spockTrace(COORD_SPEC, writeTrace(`coordinator-seed-${seed}.jsonl`, lines));
  });

  it('rejects a trace where a stale load overwrites the active document (exit 14 or 12)', () => {
    const file = writeTrace('coordinator-stale-overwrite.jsonl', [
      { state: { latest: 0, status: 'Idle', inflight: [], disposed: false } },
      { action: 'start_load', args: [], state: { latest: 1, status: { Loading: 1 }, inflight: [1] } },
      { action: 'start_load', args: [], state: { latest: 2, status: { Loading: 2 }, inflight: [1, 2] } },
      // BUG: request 1 is stale yet its completion commits Ready(1).
      { action: 'complete_load', args: [1], state: { latest: 2, status: { Ready: 1 }, inflight: [2] } },
    ]);
    const res = spawnSync('spock', ['trace', COORD_SPEC, file, '--model', 'checked'], {
      encoding: 'utf8',
    });
    expect(res.status).not.toBe(0);
    expect([12, 13, 14]).toContain(res.status);
  });
});

// ---------------------------------------------------------------- AssetRegistry

const DOCS = ['d1', 'd2', 'd3'] as const; // atoms of `type Doc` in the `checked` model
type DocId = (typeof DOCS)[number];
const MAX_URLS = 6; // must match `MAX_URLS` in specs/asset_registry.spock
const MAX_ASSETS = 2;

class RecordingAdapter implements UrlAdapter {
  created = 0;
  revokeCalls = 0;
  readonly revoked = new Set<number>();
  createObjectURL(): string {
    this.created += 1;
    return `blob:fake/${this.created}`;
  }
  revokeObjectURL(url: string): void {
    this.revokeCalls += 1;
    this.revoked.add(Number(url.slice('blob:fake/'.length)));
  }
}

type AssetOp =
  | { op: 'acquire'; doc: DocId; n: number }
  | { op: 'release'; doc: DocId }
  | { op: 'disposeAll' };

const urlId = (u: string): number => Number(u.slice('blob:fake/'.length));

function runAssets(next: (enabled: AssetOp[], created: number) => AssetOp | undefined): unknown[] {
  const adapter = new RecordingAdapter();
  const registry = new AssetRegistry(adapter);
  const held = new Map<DocId, number[]>(DOCS.map((d) => [d, []]));

  const state = () => {
    const s: Record<string, unknown> = {
      created: adapter.created,
      live: registry.getActiveUrls().map(urlId).sort((a, b) => a - b),
      revoked: [...adapter.revoked].sort((a, b) => a - b),
      revoke_calls: adapter.revokeCalls,
    };
    for (const d of DOCS) s[`held[${d}]`] = held.get(d);
    return s;
  };

  const lines: unknown[] = [{ state: state() }];
  for (;;) {
    const enabled: AssetOp[] = [{ op: 'disposeAll' }];
    for (const doc of DOCS) {
      enabled.push({ op: 'release', doc });
      for (let n = 0; n <= MAX_ASSETS; n++) {
        if (adapter.created + n <= MAX_URLS) enabled.push({ op: 'acquire', doc, n });
      }
    }
    const chosen = next(enabled, adapter.created);
    if (chosen === undefined) break;

    switch (chosen.op) {
      case 'acquire': {
        const assets: Record<string, { id: string; mimeType: string; bytes: Uint8Array }> = {};
        for (let i = 0; i < chosen.n; i++) {
          assets[`a${i}`] = { id: `a${i}`, mimeType: 'image/png', bytes: new Uint8Array([i]) };
        }
        const urls = registry.acquireDocument(chosen.doc, assets);
        held.set(chosen.doc, [...urls.values()].map(urlId).sort((a, b) => a - b));
        lines.push({ action: 'acquire', args: [chosen.doc, chosen.n], state: state() });
        break;
      }
      case 'release':
        registry.releaseDocument(chosen.doc);
        held.set(chosen.doc, []);
        lines.push({ action: 'release', args: [chosen.doc], state: state() });
        break;
      case 'disposeAll':
        registry.disposeAll();
        for (const d of DOCS) held.set(d, []);
        lines.push({ action: 'dispose_all', args: [], state: state() });
        break;
    }
  }
  return lines;
}

describe.skipIf(!HAS_SPOCK)('AssetRegistry conforms to specs/asset_registry.spock', () => {
  it('scripted: re-acquire, double release, disposeAll', () => {
    const script: AssetOp[] = [
      { op: 'acquire', doc: 'd1', n: 2 },
      { op: 'acquire', doc: 'd2', n: 1 },
      { op: 'acquire', doc: 'd1', n: 1 }, // re-acquire revokes the 2 previous urls
      { op: 'release', doc: 'd2' },
      { op: 'release', doc: 'd2' }, // double release must not double revoke
      { op: 'disposeAll' },
      { op: 'disposeAll' },
    ];
    let i = 0;
    const lines = runAssets(() => script[i++]);
    const file = writeTrace('assets-scripted.jsonl', lines);
    expect(spockTrace(ASSET_SPEC, file, ['--require-all-actions'])).toContain('matches');
  });

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))('random run, seed %i', (seed) => {
    const r = rng(seed * 7919);
    let steps = 0;
    const lines = runAssets((enabled) =>
      steps++ >= 14 ? undefined : enabled[Math.floor(r() * enabled.length)],
    );
    expect(lines.length).toBeGreaterThan(2);
    spockTrace(ASSET_SPEC, writeTrace(`assets-seed-${seed}.jsonl`, lines));
  });

  it('rejects a trace where a released document is revoked twice', () => {
    const file = writeTrace('assets-double-revoke.jsonl', [
      {
        state: { created: 0, live: [], revoked: [], revoke_calls: 0, 'held[d1]': [], 'held[d2]': [], 'held[d3]': [] },
      },
      { action: 'acquire', args: ['d1', 1], state: { created: 1, live: [1], revoked: [], revoke_calls: 0, 'held[d1]': [1] } },
      { action: 'release', args: ['d1'], state: { live: [], revoked: [1], revoke_calls: 1, 'held[d1]': [] } },
      // BUG: a second release revokes url 1 again.
      { action: 'release', args: ['d1'], state: { revoke_calls: 2 } },
    ]);
    const res = spawnSync('spock', ['trace', ASSET_SPEC, file, '--model', 'checked'], {
      encoding: 'utf8',
    });
    expect(res.status).not.toBe(0);
  });
});
