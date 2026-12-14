#!/usr/bin/env bun
import { readFileSync } from 'node:fs';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');

export const WASM_REL_PATH = 'packages/wasm-crypto/wasm/odv_wasm_crypto.wasm';

/** Maximum raw `.wasm` size enforced in CI (256 KiB). */
export const RAW_WASM_BUDGET_BYTES = 256 * 1024;

/** Maximum Brotli-compressed size enforced in CI (100 KiB, level 11). */
export const BROTLI_WASM_BUDGET_BYTES = 100 * 1024;

export interface WasmSizeMetrics {
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly brotliBytes: number;
  readonly wasmPath: string;
}

export interface WasmSizeBudgetReport extends WasmSizeMetrics {
  readonly failures: readonly string[];
  readonly ok: boolean;
}

export function measureWasmSizes(
  wasmBytes: Uint8Array,
  wasmPath = join(REPO_ROOT, WASM_REL_PATH),
): WasmSizeMetrics {
  const buf = Buffer.from(wasmBytes);
  const gzipBytes = gzipSync(buf, { level: 9 }).length;
  const brotliBytes = brotliCompressSync(buf, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  }).length;
  return {
    rawBytes: buf.length,
    gzipBytes,
    brotliBytes,
    wasmPath,
  };
}

export function wasmSizeBudgetFailures(metrics: WasmSizeMetrics): string[] {
  const failures: string[] = [];
  if (metrics.rawBytes > RAW_WASM_BUDGET_BYTES) {
    failures.push(
      `raw wasm ${metrics.rawBytes} B exceeds budget ${RAW_WASM_BUDGET_BYTES} B (${WASM_REL_PATH})`,
    );
  }
  if (metrics.brotliBytes > BROTLI_WASM_BUDGET_BYTES) {
    failures.push(
      `brotli wasm ${metrics.brotliBytes} B exceeds budget ${BROTLI_WASM_BUDGET_BYTES} B (${WASM_REL_PATH})`,
    );
  }
  return failures;
}

export function checkWasmSizeBudget(wasmPath = join(REPO_ROOT, WASM_REL_PATH)): WasmSizeBudgetReport {
  const wasmBytes = readFileSync(wasmPath);
  const metrics = measureWasmSizes(wasmBytes, wasmPath);
  const failures = wasmSizeBudgetFailures(metrics);
  return { ...metrics, failures, ok: failures.length === 0 };
}

function isMain(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return join(dirname(fileURLToPath(import.meta.url)), 'wasmSizeBudget.ts') === script
      || script.endsWith('wasmSizeBudget.ts');
  } catch {
    return script.endsWith('wasmSizeBudget.ts');
  }
}

if (isMain()) {
  const report = checkWasmSizeBudget();
  const lines = [
    `wasm: ${report.wasmPath}`,
    `raw:    ${report.rawBytes} B (budget ${RAW_WASM_BUDGET_BYTES} B)`,
    `gzip:   ${report.gzipBytes} B (level 9)`,
    `brotli: ${report.brotliBytes} B (budget ${BROTLI_WASM_BUDGET_BYTES} B, level 11)`,
  ];
  if (report.ok) {
    console.log(lines.join('\n'));
    process.exit(0);
  }
  console.error([...lines, '', ...report.failures].join('\n'));
  process.exit(1);
}