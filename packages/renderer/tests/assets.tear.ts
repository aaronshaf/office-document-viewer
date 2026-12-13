import { assert, choice, expect, host, test, type Choice } from '@anomaly/tear/mbt';
import { AssetRegistry, type UrlAdapter } from '../src/assets.js';

/**
 * Concurrent model test for the real AssetRegistry with a counting fake UrlAdapter that detects
 * double-revokes and revokes of unknown URLs.
 */

const DOCS = ['a', 'b', 'c'] as const;
type DocId = (typeof DOCS)[number];

type Act =
  | { op: 'acquire'; doc: DocId; assets: number }
  | { op: 'release'; doc: DocId }
  | { op: 'disposeAll' };

class FakeUrlAdapter implements UrlAdapter {
  created = 0;
  revokeCalls = 0;
  readonly live = new Set<string>();
  readonly revoked = new Set<string>();
  readonly problems: string[] = [];

  createObjectURL(blob: Blob): string {
    void blob;
    this.created += 1;
    const url = `blob:fake/${this.created}`;
    this.live.add(url);
    return url;
  }

  revokeObjectURL(url: string): void {
    this.revokeCalls += 1;
    if (this.revoked.has(url)) this.problems.push(`double revoke of ${url}`);
    else if (!this.live.has(url)) this.problems.push(`revoke of unknown url ${url}`);
    this.live.delete(url);
    this.revoked.add(url);
  }
}

interface App {
  readonly adapter: FakeUrlAdapter;
  readonly registry: AssetRegistry;
  /** Assets currently acquired per doc, tracked in actual execution order. */
  readonly acquired: Map<DocId, string[]>;
  readonly problems: string[];
  /** True when disposeAll() ran after the most recent acquire (in real execution order). */
  disposedSinceAcquire: boolean;
}

interface Snap {
  disposedSinceAcquire: boolean;
  activeUrlCount: number;
  expectedCount: number;
  adapterLive: number;
  registryUrls: string[];
  acquiredUrls: string[];
  created: number;
  revokeCalls: number;
  revokedDistinct: number;
  problems: string[];
}

function entry(i: number) {
  return { id: `asset${i}`, mimeType: 'image/png', bytes: new Uint8Array([i, i + 1]) };
}

const assetsHost = host<App, Act, null, Snap>({
  open(): App {
    const adapter = new FakeUrlAdapter();
    return { adapter, registry: new AssetRegistry(adapter), acquired: new Map(), problems: [], disposedSinceAcquire: false };
  },
  act(app, a) {
    switch (a.op) {
      case 'acquire': {
        const assets: Record<string, ReturnType<typeof entry>> = {};
        for (let i = 0; i < a.assets; i++) assets[`asset${i}`] = entry(i);
        const urls = app.registry.acquireDocument(a.doc, assets);
        if (urls.size !== a.assets) {
          app.problems.push(`acquire(${a.doc}) returned ${urls.size} urls for ${a.assets} assets`);
        }
        if (new Set(urls.values()).size !== urls.size) app.problems.push('duplicate urls returned');
        app.acquired.set(a.doc, [...urls.values()]);
        app.disposedSinceAcquire = false;
        return null;
      }
      case 'release':
        app.registry.releaseDocument(a.doc);
        app.acquired.delete(a.doc);
        return null;
      case 'disposeAll':
        app.registry.disposeAll();
        app.acquired.clear();
        app.disposedSinceAcquire = true;
        return null;
    }
  },
  observe(app): Snap {
    const acquiredUrls = [...app.acquired.values()].flat().sort();
    return {
      disposedSinceAcquire: app.disposedSinceAcquire,
      activeUrlCount: app.registry.activeUrlCount(),
      expectedCount: acquiredUrls.length,
      adapterLive: app.adapter.live.size,
      registryUrls: [...app.registry.getActiveUrls()].sort(),
      acquiredUrls,
      created: app.adapter.created,
      revokeCalls: app.adapter.revokeCalls,
      revokedDistinct: app.adapter.revoked.size,
      problems: [...app.adapter.problems, ...app.problems],
    };
  },
});

export default test<Act, Record<string, never>, { assets: typeof assetsHost }>({
  id: 'asset-registry',
  maxSteps: 14,
  concurrency: 2,
  hosts: { assets: assetsHost },
  state: () => ({}),
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = [];
    for (const doc of DOCS) {
      for (const assets of [0, 1, 2, 3]) out.push(choice<Act>({ op: 'acquire', doc, assets }, 2));
      out.push(choice<Act>({ op: 'release', doc }, 2));
    }
    out.push(choice<Act>({ op: 'disposeAll' }, 1));
    return out;
  },
  act(w, a) {
    w.hosts.assets.send(a);
  },
  check(w) {
    const s = w.snapshots.assets;
    expect(s.problems, 'no-double-revoke-or-unknown-revoke').toEqual([]);
    assert(s.revokeCalls === s.revokedDistinct, 'revoke-calls-all-distinct', JSON.stringify(s));
    assert(s.activeUrlCount === s.expectedCount, 'active-matches-acquired', JSON.stringify(s));
    assert(s.adapterLive === s.activeUrlCount, 'adapter-live-matches-registry', JSON.stringify(s));
    expect(s.registryUrls, 'registry-urls-are-acquired-urls').toEqual(s.acquiredUrls);
    // no leak: every created url is either live or revoked
    assert(s.created === s.adapterLive + s.revokedDistinct, 'no-url-leak', JSON.stringify(s));
    // disposeAll() brings the registry to zero active urls.
    if (s.disposedSinceAcquire) {
      assert(s.activeUrlCount === 0, 'dispose-all-zeroes-urls', JSON.stringify(s));
      assert(s.adapterLive === 0, 'dispose-all-revokes-everything', JSON.stringify(s));
    }
  },
});
