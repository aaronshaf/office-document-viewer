import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BROTLI_WASM_BUDGET_BYTES,
  RAW_WASM_BUDGET_BYTES,
  WASM_ISLAND_BUDGETS,
  WASM_REL_PATH,
  checkAllWasmSizeBudgets,
  checkWasmSizeBudget,
  measureWasmSizes,
  wasmSizeBudgetFailures,
} from '../src/ci/wasmSizeBudget.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('wasmSizeBudget', () => {
  it('measureWasmSizes reports raw, gzip, and brotli byte counts', () => {
    const payload = new Uint8Array(512);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    const metrics = measureWasmSizes(payload, '/tmp/sample.wasm');
    expect(metrics.rawBytes).toBe(512);
    expect(metrics.gzipBytes).toBeGreaterThan(0);
    expect(metrics.brotliBytes).toBeGreaterThan(0);
    expect(metrics.brotliBytes).toBeLessThanOrEqual(metrics.rawBytes);
    expect(metrics.wasmPath).toBe('/tmp/sample.wasm');
  });

  it('wasmSizeBudgetFailures flags raw and brotli overages', () => {
    expect(wasmSizeBudgetFailures({ rawBytes: 100, gzipBytes: 80, brotliBytes: 50, wasmPath: 'x' })).toEqual(
      [],
    );
    const rawFail = wasmSizeBudgetFailures({
      rawBytes: RAW_WASM_BUDGET_BYTES + 1,
      gzipBytes: 0,
      brotliBytes: 0,
      wasmPath: 'x',
    });
    expect(rawFail.some((m) => m.includes('raw wasm'))).toBe(true);

    const brotliFail = wasmSizeBudgetFailures({
      rawBytes: 100,
      gzipBytes: 50,
      brotliBytes: BROTLI_WASM_BUDGET_BYTES + 1,
      wasmPath: 'x',
    });
    expect(brotliFail.some((m) => m.includes('brotli wasm'))).toBe(true);
  });

  it('gates crypto, media, jpx, and optional shaper islands with distinct budgets', () => {
    expect(WASM_REL_PATH).toBe('packages/wasm-crypto/wasm/odv_wasm_crypto.wasm');
    expect(WASM_ISLAND_BUDGETS.map((i) => i.id)).toEqual(['crypto', 'media', 'jpx', 'shaper']);
    const crypto = WASM_ISLAND_BUDGETS.find((i) => i.id === 'crypto')!;
    const media = WASM_ISLAND_BUDGETS.find((i) => i.id === 'media')!;
    const jpx = WASM_ISLAND_BUDGETS.find((i) => i.id === 'jpx')!;
    const shaper = WASM_ISLAND_BUDGETS.find((i) => i.id === 'shaper')!;
    expect(crypto.rawBudgetBytes).toBe(256 * 1024);
    expect(crypto.brotliBudgetBytes).toBe(100 * 1024);
    expect(crypto.optional).toBe(false);
    expect(media.rawBudgetBytes).toBe(300 * 1024);
    expect(media.brotliBudgetBytes).toBe(120 * 1024);
    expect(media.optional).toBe(false);
    expect(jpx.rawBudgetBytes).toBe(120 * 1024);
    expect(jpx.brotliBudgetBytes).toBe(45 * 1024);
    expect(jpx.optional).toBe(false);
    expect(shaper.rawBudgetBytes).toBe(640 * 1024);
    expect(shaper.brotliBudgetBytes).toBe(180 * 1024);
    expect(shaper.optional).toBe(true);

    const mediaRawOk = wasmSizeBudgetFailures(
      { rawBytes: 256 * 1024 + 1, gzipBytes: 0, brotliBytes: 0, wasmPath: 'media' },
      media,
    );
    expect(mediaRawOk).toEqual([]);
    const mediaRawFail = wasmSizeBudgetFailures(
      { rawBytes: 300 * 1024 + 1, gzipBytes: 0, brotliBytes: 0, wasmPath: 'media' },
      media,
    );
    expect(mediaRawFail.some((m) => m.includes(media.relPath))).toBe(true);
  });

  it('checkAllWasmSizeBudgets measures present islands and skips missing optional shaper', () => {
    const report = checkAllWasmSizeBudgets(repoRoot);
    expect(report.islands).toHaveLength(4);
    const byId = Object.fromEntries(report.islands.map((i) => [i.id, i]));
    expect(byId.crypto?.ok).toBe(true);
    expect(byId.crypto?.skipped).toBe(false);
    expect(byId.crypto?.rawBytes).toBeGreaterThan(0);
    expect(byId.media?.ok).toBe(true);
    expect(byId.media?.skipped).toBe(false);
    expect(byId.media?.rawBytes).toBeGreaterThan(0);
    expect(byId.jpx?.ok).toBe(true);
    expect(byId.jpx?.skipped).toBe(false);
    expect(byId.jpx?.rawBytes).toBeGreaterThan(0);
    const shaperOnDisk = existsSync(join(repoRoot, 'packages/wasm-shaper/wasm/odv_wasm_shaper.wasm'));
    expect(byId.shaper?.skipped).toBe(!shaperOnDisk);
    if (shaperOnDisk) {
      expect(byId.shaper?.skipped).toBe(false);
      expect(byId.shaper?.rawBytes).toBeGreaterThan(0);
      const shaperBudget = WASM_ISLAND_BUDGETS.find((i) => i.id === 'shaper')!;
      const overBudget =
        byId.shaper!.rawBytes > shaperBudget.rawBudgetBytes ||
        byId.shaper!.brotliBytes > shaperBudget.brotliBudgetBytes;
      expect(byId.shaper?.ok).toBe(!overBudget);
      expect(report.ok).toBe(!overBudget);
    } else {
      expect(report.ok).toBe(true);
    }
    expect(checkWasmSizeBudget().ok).toBe(true);
  });
});
