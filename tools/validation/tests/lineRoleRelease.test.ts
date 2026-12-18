import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// @ts-expect-error plain .mjs (no declaration file)
import * as rel from '../src/models/lineRoleRelease.mjs';
// @ts-expect-error plain .mjs
import { fetchLineRoleModel } from '../src/models/fetchLineRoleModel.mjs';
// @ts-expect-error plain .mjs
import { parseArgs, planPublish } from '../src/models/publishLineRoleModel.mjs';
import { loadLineRoleModelFromPublic, loadModelReleasePointer } from '../src/visual/exportStatusReport.js';

function tinyModel(over: Record<string, unknown> = {}, metaOver: Record<string, unknown> = {}) {
  return {
    format: 'odv-gbdt-v1',
    objective: 'multiclass',
    numClass: 2,
    classes: ['a', 'b'],
    featureNames: ['x'],
    trees: [
      { classIndex: 0, split: [], threshold: [], defaultLeft: [], left: [], right: [], leafValue: [0.1] },
      { classIndex: 1, split: [], threshold: [], defaultLeft: [], left: [], right: [], leafValue: [0.2] },
    ],
    meta: {
      trainedAt: '2026-12-18T03:25:17Z',
      numTrees: 2,
      schemaVersion: 2,
      metrics: { macroF1: 0.59, hybridMacroF1: 0.57 },
      ...metaOver,
    },
    ...over,
  };
}
const METRICS = {
  trainedAt: '2026-12-18T03:25:17Z',
  splitVersion: 2,
  parity: { ok: true, maxAbsDiff: 0, atol: 1e-5, nRows: 10 },
};

function setup(model: unknown = tinyModel(), metrics: unknown = METRICS) {
  const dir = mkdtempSync(join(tmpdir(), 'odv-rel-'));
  const file = join(dir, 'odv-gbdt-v1.json');
  writeFileSync(file, JSON.stringify(model));
  writeFileSync(join(dir, 'metrics.json'), JSON.stringify(metrics));
  return { dir, file };
}

describe('validateModelBytes', () => {
  const bytes = (m: unknown) => Buffer.from(JSON.stringify(m));
  it('accepts a trainer export and derives the version from trainedAt + sha', () => {
    const info = rel.validateModelBytes(bytes(tinyModel()), METRICS);
    expect(info.modelVersion).toBe(`2026-12-18-${info.sha256.slice(0, 8)}`);
    expect(info.schemaVersion).toBe(2);
    expect(info.splitVersion).toBe(2);
    expect(info.parity).toEqual({ maxAbsDiff: 0, rows: 10 });
  });
  it.each([
    ['wrong format', tinyModel({ format: 'x' }), METRICS, /format/],
    ['old schema', tinyModel({}, { schemaVersion: 1 }), METRICS, /schemaVersion/],
    ['numTrees mismatch', tinyModel({}, { numTrees: 5 }), METRICS, /numTrees/],
    ['no parity', tinyModel(), { splitVersion: 2 }, /parity/],
    ['failed parity', tinyModel(), { ...METRICS, parity: { ...METRICS.parity, ok: false } }, /parity/],
    ['no splitVersion', tinyModel(), { ...METRICS, splitVersion: undefined }, /splitVersion/],
    ['metrics for another run', tinyModel(), { ...METRICS, trainedAt: '2020-01-01T00:00:00Z' }, /trainedAt/],
  ])('rejects %s', (_n, model, metrics, re) => {
    expect(() => rel.validateModelBytes(bytes(model), metrics)).toThrow(re);
  });
  it('rejects models at or over the 1 MB cap', () => {
    expect(() => rel.validateModelBytes(Buffer.alloc(1_000_000, 32), METRICS)).toThrow(/cap/);
  });
  it('missing metrics => parity metadata error', () => {
    expect(() => rel.validateModelBytes(bytes(tinyModel()), undefined)).toThrow(/parity metadata/);
  });
});

describe('release tags and pointer', () => {
  it('picks the next model-line-role-vN, ignoring other tags', () => {
    expect(rel.nextReleaseTag([])).toBe('model-line-role-v1');
    expect(rel.nextReleaseTag(['model-line-role-v1', 'model-line-role-v9', 'corpus-v1'])).toBe('model-line-role-v10');
  });
  it('round-trips a pointer and rejects tampering', () => {
    const info = rel.validateModelBytes(Buffer.from(JSON.stringify(tinyModel())), METRICS);
    const pointer = rel.buildPointer({ info, releaseTag: 'model-line-role-v1', assetName: rel.siteAssetName(info.modelVersion) });
    expect(rel.parsePointer(JSON.stringify(pointer))).toEqual(pointer);
    expect(() => rel.parsePointer(JSON.stringify({ ...pointer, sha256: 'abc' }))).toThrow(/sha256/);
    expect(() => rel.parsePointer(JSON.stringify({ ...pointer, releaseTag: 'v1' }))).toThrow(/releaseTag/);
    expect(() => rel.parsePointer(JSON.stringify({ ...pointer, sha256: 'f'.repeat(64) }))).toThrow(/suffix/);
  });
});

describe('planPublish (dry-run planning, no network)', () => {
  it('plans the next tag and never writes the pointer', () => {
    const { file } = setup();
    const opts = parseArgs([file, '--dry-run', '--gzip']);
    const plan = planPublish(opts, ['model-line-role-v2']);
    expect(plan.releaseTag).toBe('model-line-role-v3');
    expect(plan.assetName).toBe(`line-role-${plan.info.modelVersion}.json`);
    expect(plan.gzipAsset).toBe(`${plan.assetName}.gz`);
  });
  it('refuses an existing tag and a missing metrics file', () => {
    const { file, dir } = setup();
    expect(() => planPublish(parseArgs([file, '--tag', 'model-line-role-v1']), ['model-line-role-v1'])).toThrow(/already exists/);
    expect(() => planPublish(parseArgs([file, '--metrics', join(dir, 'nope.json')]), [])).toThrow(/metrics/);
  });
  it('rejects bad args', () => {
    expect(() => parseArgs([])).toThrow(/usage/);
    expect(() => parseArgs(['f', '--tag', 'v1'])).toThrow(/--tag/);
    expect(() => parseArgs(['f', '--bogus'])).toThrow(/unknown option/);
  });
});

describe('fetchLineRoleModel', () => {
  function pointerFor(bytes: Buffer, dir: string) {
    const info = rel.validateModelBytes(bytes, METRICS);
    const pointer = rel.buildPointer({ info, releaseTag: 'model-line-role-v1', assetName: rel.siteAssetName(info.modelVersion) });
    const pointerPath = join(dir, 'model-release.json');
    writeFileSync(pointerPath, JSON.stringify(pointer));
    return { pointer, pointerPath };
  }
  const res = (status: number, body = Buffer.alloc(0)) =>
    Promise.resolve({ ok: status >= 200 && status < 300, status, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) });

  it('skips gracefully with no pointer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-f-'));
    const out = await fetchLineRoleModel({ pointerPath: join(dir, 'none.json'), cacheDir: dir, destDir: join(dir, 'm') });
    expect(out.status).toBe('skipped');
  });
  it('skips gracefully when the asset is not published (404)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-f-'));
    const { pointerPath } = pointerFor(Buffer.from(JSON.stringify(tinyModel())), dir);
    const out = await fetchLineRoleModel({ pointerPath, cacheDir: join(dir, 'c'), destDir: join(dir, 'm'), fetchImpl: () => res(404), localFile: '' });
    expect(out.status).toBe('skipped');
    expect(existsSync(join(dir, 'm'))).toBe(false);
  });
  it('verifies, deploys under models/ and writes a manifest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-f-'));
    const bytes = Buffer.from(JSON.stringify(tinyModel()));
    const { pointer, pointerPath } = pointerFor(bytes, dir);
    const out = await fetchLineRoleModel({ pointerPath, cacheDir: join(dir, 'c'), destDir: join(dir, 'm'), fetchImpl: () => res(200, bytes), localFile: '' });
    expect(out.status).toBe('ok');
    expect(readFileSync(join(dir, 'm', `line-role-${pointer.modelVersion}.json`))).toEqual(bytes);
    const manifest = JSON.parse(readFileSync(join(dir, 'm', 'line-role.manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ modelVersion: pointer.modelVersion, sha256: pointer.sha256, url: `line-role-${pointer.modelVersion}.json` });
  });
  it('FAILS (and deploys nothing) on a sha256 mismatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-f-'));
    const bytes = Buffer.from(JSON.stringify(tinyModel()));
    const { pointerPath } = pointerFor(bytes, dir);
    const tampered = Buffer.from(bytes);
    tampered[tampered.length - 3] = tampered[tampered.length - 3] === 0x20 ? 0x21 : 0x20; // same size, different bytes
    await expect(
      fetchLineRoleModel({ pointerPath, cacheDir: join(dir, 'c'), destDir: join(dir, 'm'), fetchImpl: () => res(200, tampered), localFile: '' }),
    ).rejects.toThrow(/sha256 mismatch/);
    expect(existsSync(join(dir, 'm'))).toBe(false);
  });
  it('fails on non-404 HTTP errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-f-'));
    const { pointerPath } = pointerFor(Buffer.from(JSON.stringify(tinyModel())), dir);
    await expect(fetchLineRoleModel({ pointerPath, cacheDir: join(dir, 'c'), destDir: join(dir, 'm'), fetchImpl: () => res(500), localFile: '' })).rejects.toThrow(/HTTP 500/);
  });
  it('ignores a corrupt cache entry and re-downloads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-f-'));
    const bytes = Buffer.from(JSON.stringify(tinyModel()));
    const { pointer, pointerPath } = pointerFor(bytes, dir);
    mkdirSync(join(dir, 'c'));
    writeFileSync(join(dir, 'c', pointer.assetName), 'corrupt');
    const out = await fetchLineRoleModel({ pointerPath, cacheDir: join(dir, 'c'), destDir: join(dir, 'm'), fetchImpl: () => res(200, bytes), localFile: '' });
    expect(out.status).toBe('ok');
  });
});

describe('status report release pointer', () => {
  it('is null without a pointer and reads one when present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-s-'));
    expect(loadModelReleasePointer(join(dir, 'none.json'))).toBeNull();
    const info = rel.validateModelBytes(Buffer.from(JSON.stringify(tinyModel())), METRICS);
    const pointer = rel.buildPointer({ info, releaseTag: 'model-line-role-v1', assetName: rel.siteAssetName(info.modelVersion) });
    const p = join(dir, 'model-release.json');
    writeFileSync(p, JSON.stringify(pointer));
    expect(loadModelReleasePointer(p)).toMatchObject({ releaseTag: 'model-line-role-v1', sha256: info.sha256 });
    writeFileSync(p, '{bad');
    expect(loadModelReleasePointer(p)).toBeNull();
  });
  it('attaches release to the model card payload only when a pointer exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-s-'));
    const status = {
      modelVersion: 'v', trainedAt: '2026-01-01', metrics: { macroF1: { model: 1, heuristic: 0 }, perClass: [] },
      export: { bytes: 1, trees: 1, iterations: 1 }, parity: { passed: true, maxAbsDiff: 0, rows: 1 }, flags: { runtimeActive: false, usedFor: [] },
    };
    const sp = join(dir, 'model-status.json');
    writeFileSync(sp, JSON.stringify(status));
    expect(loadLineRoleModelFromPublic(sp, join(dir, 'none.json'))?.release).toBeUndefined();
    const info = rel.validateModelBytes(Buffer.from(JSON.stringify(tinyModel())), METRICS);
    const rp = join(dir, 'model-release.json');
    writeFileSync(rp, JSON.stringify(rel.buildPointer({ info, releaseTag: 'model-line-role-v1', assetName: rel.siteAssetName(info.modelVersion) })));
    expect(loadLineRoleModelFromPublic(sp, rp)?.release?.releaseTag).toBe('model-line-role-v1');
  });
});
