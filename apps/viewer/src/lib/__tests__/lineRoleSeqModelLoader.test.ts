import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { getPdfSeqLineRoleModel, setPdfLineRoleModel, setPdfSeqLineRoleModel } from '@office-document-viewer/core';
import {
  ensureLineRoleModels,
  isLineRoleModelEnabled,
  lineRoleModelMode,
  loadAndRegisterSeqLineRoleModel,
  resetLineRoleModelCache,
  resetSeqLineRoleModelCache,
} from '../lineRoleModelLoader';
import { tinySeqContainer } from '../../../../../packages/pdf-a11y/tests/helpers/tinySeqModel';

function mkFetch(opts: { tamper?: boolean; manifest404?: boolean; asset404?: boolean; corrupt?: boolean } = {}) {
  const bytes = Buffer.from(opts.corrupt ? new Uint8Array(40) : tinySeqContainer({ weights: 'body' }));
  const sha = createHash('sha256').update(bytes).digest('hex');
  const manifest = {
    modelVersion: `2026-01-01-${sha.slice(0, 8)}`,
    url: 'line-role-seq-test.bin',
    sha256: opts.tamper ? '0'.repeat(64) : sha,
    sizeBytes: bytes.length,
    releaseTag: 'model-line-role-seq-test',
  };
  const calls: string[] = [];
  const fetchImpl = async (url: string): Promise<Response> => {
    calls.push(url);
    if (url.endsWith('line-role-seq.manifest.json')) {
      return opts.manifest404 ? new Response('', { status: 404 }) : new Response(JSON.stringify(manifest), { status: 200 });
    }
    if (url.endsWith('line-role.manifest.json')) return new Response('', { status: 404 }); // no GBDT in these tests
    return opts.asset404 ? new Response('', { status: 404 }) : new Response(bytes, { status: 200 });
  };
  return { fetchImpl, calls, manifest };
}

afterEach(() => {
  setPdfLineRoleModel(null);
  setPdfSeqLineRoleModel(null);
  resetLineRoleModelCache();
  resetSeqLineRoleModelCache();
});

describe('?lineRoleModel= modes', () => {
  it('default is the GBDT; seq is opt-in; 0/false/off disables everything', () => {
    expect(lineRoleModelMode('')).toBe('gbdt');
    expect(lineRoleModelMode('?lineRoleModel=1')).toBe('gbdt');
    expect(lineRoleModelMode('?lineRoleModel=seq')).toBe('seq');
    expect(lineRoleModelMode('?lineRoleModel=SEQ')).toBe('seq');
    expect(lineRoleModelMode('?lineRoleModel=0')).toBe('off');
    expect(lineRoleModelMode('', 'seq')).toBe('seq');
    expect(lineRoleModelMode('', '0')).toBe('off');
    expect(lineRoleModelMode('?lineRoleModel=0', 'seq')).toBe('off'); // query beats env
    expect(lineRoleModelMode('?lineRoleModel=gbdt', 'seq')).toBe('gbdt');
    expect(isLineRoleModelEnabled('?lineRoleModel=seq')).toBe(true);
  });
});

describe('sequence model loading', () => {
  it('registers a verified model with its release provenance', async () => {
    const { fetchImpl, calls, manifest } = mkFetch();
    const s = await loadAndRegisterSeqLineRoleModel('/', fetchImpl);
    expect(s.state).toBe('active');
    expect(calls).toEqual(['/models/line-role-seq.manifest.json', '/models/line-role-seq-test.bin']);
    const reg = getPdfSeqLineRoleModel();
    expect(reg?.info.modelVersion).toBe(manifest.modelVersion);
    expect(reg?.info.releaseTag).toBe('model-line-role-seq-test');
    expect(reg?.promote).toBe('off');
  });

  for (const [name, opts] of [
    ['manifest 404', { manifest404: true }],
    ['asset 404', { asset404: true }],
    ['sha256 tamper', { tamper: true }],
    ['corrupt container', { corrupt: true }],
  ] as const) {
    it(`falls back (nothing registered) on ${name}`, async () => {
      const s = await loadAndRegisterSeqLineRoleModel('/', mkFetch(opts).fetchImpl);
      expect(s.state).toBe('unavailable');
      expect(getPdfSeqLineRoleModel()).toBeNull();
    });
  }

  it('times out instead of hanging', async () => {
    const hang = () => new Promise<Response>(() => {});
    const t0 = Date.now();
    const s = await Promise.race([
      loadAndRegisterSeqLineRoleModel('/', hang),
      new Promise<{ state: string }>((r) => setTimeout(() => r({ state: 'hung' }), 12_000)),
    ]);
    expect(s.state).toBe('unavailable');
    expect(Date.now() - t0).toBeLessThan(11_000);
  }, 15_000);

  it('ensureLineRoleModels: off clears, gbdt loads no sequence model, seq requests both manifests', async () => {
    const m = mkFetch();
    const seq = await ensureLineRoleModels('seq', '/', m.fetchImpl);
    expect(seq.seq.state).toBe('active');
    expect(seq.gbdt.state).toBe('unavailable'); // GBDT manifest 404 in this fixture: sequence model still active
    expect(m.calls.some((u) => u.endsWith('line-role.manifest.json'))).toBe(true);
    expect(getPdfSeqLineRoleModel()).not.toBeNull();
    const gbdtOnly = await ensureLineRoleModels('gbdt', '/', m.fetchImpl);
    expect(gbdtOnly.seq.state).toBe('disabled');
    expect(getPdfSeqLineRoleModel()).toBeNull(); // switching modes clears the opt-in model
    await ensureLineRoleModels('seq', '/', m.fetchImpl);
    const off = await ensureLineRoleModels('off', '/', m.fetchImpl);
    expect(off.gbdt.state).toBe('disabled');
    expect(off.seq.state).toBe('disabled');
    expect(getPdfSeqLineRoleModel()).toBeNull();
  });

  it('default mode never requests the sequence manifest', async () => {
    const m = mkFetch();
    await ensureLineRoleModels('gbdt', '/', m.fetchImpl);
    expect(m.calls.some((u) => u.includes('line-role-seq'))).toBe(false);
  });
});
