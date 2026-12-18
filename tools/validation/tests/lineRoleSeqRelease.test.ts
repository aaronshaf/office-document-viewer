import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs
import * as rel from '../src/models/lineRoleSeqRelease.mjs';
// @ts-expect-error plain .mjs
import { fetchLineRoleSeqModel } from '../src/models/fetchLineRoleSeqModel.mjs';
// @ts-expect-error plain .mjs
import { buildAsset, parseArgs, planPublish } from '../src/models/publishLineRoleSeqModel.mjs';

const NAMES = ['a_feature', 'b_feature'];
const CLASSES = rel.SEQ_CLASSES;
function exportDir(over: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'seq-export-'));
  const weights = Buffer.alloc(64, 1);
  const manifest = {
    format: 'int8',
    cfg: { arch: 'gru', d: 4, layers: 1, use_text: false },
    nFeat: 2 + 1 + 2,
    norm: { logCols: [], mean: [0, 0], std: [1, 1], missCols: [1], chars: [97] },
    tensors: { 'inp.0.weight': { shape: [4, 5], dtype: 'f16', offset: 0, bytes: 40 } },
    ...over,
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'weights.int8.bin'), weights);
  const features = join(dir, 'features.json');
  writeFileSync(features, JSON.stringify({ featureNames: NAMES }));
  const metrics = join(dir, 'metrics.json');
  writeFileSync(metrics, JSON.stringify({ trainedAt: '2026-12-18T09:54:32Z', splitVersion: 3, macroF1: 0.6, headingF1: 0.7, parity: { ok: true, maxAbsDiff: 1e-5, rows: 10 } }));
  return { dir, features, metrics };
}

describe('seq release tooling', () => {
  it('packs and validates a container; modelVersion = day + sha prefix; pointer round-trips', () => {
    const e = exportDir();
    const { bytes, info } = buildAsset({ dir: e.dir, metrics: e.metrics, features: e.features });
    expect(bytes.subarray(0, 8).toString('latin1')).toBe('ODVSEQ1\0');
    expect(info.modelVersion).toBe(`2026-12-18-${info.sha256.slice(0, 8)}`);
    expect(info.manifest.classes).toEqual(CLASSES);
    const pointer = rel.buildSeqPointer({ info, releaseTag: 'model-line-role-seq-v1', assetName: rel.seqSiteAssetName(info.modelVersion) });
    expect(rel.parseSeqPointer(JSON.stringify(pointer)).releaseTag).toBe('model-line-role-seq-v1');
    expect(() => rel.parseSeqPointer(JSON.stringify({ ...pointer, releaseTag: 'model-line-role-v1' }))).toThrow(/seq/);
    expect(() => rel.parseSeqPointer(JSON.stringify({ ...pointer, sha256: 'x' }))).toThrow();
  });

  it('refuses unverified parity, unsorted features, outline_ inputs, wrong nFeat, oversize and non-int8 exports', () => {
    const e = exportDir();
    const bad = (m: Record<string, unknown>) => {
      const ex = exportDir();
      writeFileSync(ex.metrics, JSON.stringify({ trainedAt: '2026-12-18T00:00:00Z', splitVersion: 3, macroF1: 0.6, headingF1: 0.7, ...m }));
      return () => buildAsset({ dir: ex.dir, metrics: ex.metrics, features: ex.features });
    };
    expect(bad({ parity: { ok: false, maxAbsDiff: 1, rows: 1 } })).toThrow(/parity/);
    expect(bad({})).toThrow(/parity/);
    expect(() => buildAsset({ dir: exportDir({ nFeat: 99 }).dir, metrics: e.metrics, features: e.features })).toThrow(/nFeat/);
    expect(() => buildAsset({ dir: exportDir({ format: 'fp16' }).dir, metrics: e.metrics, features: e.features })).toThrow(/int8/);
    const unsorted = join(e.dir, 'unsorted.json');
    writeFileSync(unsorted, JSON.stringify({ featureNames: ['b', 'a'] }));
    expect(() => buildAsset({ dir: e.dir, metrics: e.metrics, features: unsorted })).toThrow(/sorted/);
    const outline = join(e.dir, 'outline.json');
    writeFileSync(outline, JSON.stringify({ featureNames: ['a', 'outline_x'] }));
    expect(() => buildAsset({ dir: e.dir, metrics: e.metrics, features: outline })).toThrow(/outline_/);
    expect(() => rel.validateSeqContainer(Buffer.alloc(rel.MODEL_MAX_BYTES), { macroF1: 1, headingF1: 1 })).toThrow(/cap/);
  });

  it('plans the next tag, refuses reusing one, and parses CLI args', () => {
    const e = exportDir();
    const opts = parseArgs([e.dir, '--metrics', e.metrics, '--feature-names', e.features, '--dry-run']);
    expect(opts.dryRun).toBe(true);
    expect(planPublish(opts, []).releaseTag).toBe('model-line-role-seq-v1');
    expect(planPublish(opts, ['model-line-role-seq-v1', 'model-line-role-seq-v3']).releaseTag).toBe('model-line-role-seq-v4');
    expect(() => planPublish({ ...opts, tag: 'model-line-role-seq-v1' }, ['model-line-role-seq-v1'])).toThrow(/already exists/);
    expect(() => parseArgs([e.dir, '--metrics', e.metrics, '--tag', 'model-line-role-v1'])).toThrow(/--tag/);
    expect(() => parseArgs([e.dir])).toThrow(/usage/);
  });

  it('fetch: verifies size + sha256, writes the site manifest; skips on no pointer / 404; fails on tamper', async () => {
    const e = exportDir();
    const { bytes, info } = buildAsset({ dir: e.dir, metrics: e.metrics, features: e.features });
    const pointer = rel.buildSeqPointer({ info, releaseTag: 'model-line-role-seq-v1', assetName: rel.seqSiteAssetName(info.modelVersion) });
    const root = mkdtempSync(join(tmpdir(), 'seq-fetch-'));
    const pointerPath = join(root, 'p.json');
    const common = { pointerPath, cacheDir: join(root, 'cache'), destDir: join(root, 'site'), localFile: undefined };
    expect((await fetchLineRoleSeqModel({ ...common, pointerPath: join(root, 'none.json') })).status).toBe('skipped');
    writeFileSync(pointerPath, JSON.stringify(pointer));
    const ok = await fetchLineRoleSeqModel({ ...common, fetchImpl: async () => new Response(bytes, { status: 200 }) });
    expect(ok.status).toBe('ok');
    expect(ok.manifest.sha256).toBe(info.sha256);
    const nf = await fetchLineRoleSeqModel({ ...common, cacheDir: join(root, 'c2'), fetchImpl: async () => new Response('', { status: 404 }) });
    expect(nf.status).toBe('skipped');
    const tampered = Buffer.from(bytes);
    tampered[tampered.length - 1] ^= 0xff;
    await expect(fetchLineRoleSeqModel({ ...common, cacheDir: join(root, 'c3'), fetchImpl: async () => new Response(tampered, { status: 200 }) })).rejects.toThrow(/sha256 mismatch/);
    mkdirSync(join(root, 'x'), { recursive: true });
  });
});
