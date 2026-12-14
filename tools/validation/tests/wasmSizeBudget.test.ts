import { describe, expect, it } from 'vitest';

import {
  BROTLI_WASM_BUDGET_BYTES,
  RAW_WASM_BUDGET_BYTES,
  measureWasmSizes,
  wasmSizeBudgetFailures,
} from '../src/ci/wasmSizeBudget.js';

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
});