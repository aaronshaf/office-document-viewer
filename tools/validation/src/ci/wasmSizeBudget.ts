#!/usr/bin/env bun
import { existsSync, readFileSync } from 'node:fs';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');

export interface WasmIslandBudget {
  readonly id: 'crypto' | 'media' | 'jpx' | 'shaper';
  readonly relPath: string;
  readonly rawBudgetBytes: number;
  readonly brotliBudgetBytes: number;
  /** When true, a missing file is skipped; a file on disk is always gated. */
  readonly optional: boolean;
}

/** Size gates for every Rust WASM island. Shaper is optional until the artifact is built. */
export const WASM_ISLAND_BUDGETS: readonly WasmIslandBudget[] = [
  {
    id: 'crypto',
    relPath: 'packages/wasm-crypto/wasm/odv_wasm_crypto.wasm',
    rawBudgetBytes: 256 * 1024,
    brotliBudgetBytes: 100 * 1024,
    optional: false,
  },
  {
    id: 'media',
    relPath: 'packages/wasm-media/wasm/odv_wasm_media.wasm',
    rawBudgetBytes: 300 * 1024,
    brotliBudgetBytes: 120 * 1024,
    optional: false,
  },
  {
    id: 'jpx',
    relPath: 'packages/wasm-jpx/wasm/odv_wasm_jpx.wasm',
    rawBudgetBytes: 120 * 1024,
    brotliBudgetBytes: 45 * 1024,
    optional: false,
  },
  {
    id: 'shaper',
    relPath: 'packages/wasm-shaper/wasm/odv_wasm_shaper.wasm',
    rawBudgetBytes: 640 * 1024,
    brotliBudgetBytes: 180 * 1024,
    optional: true,
  },
];

/** @deprecated Prefer {@link WASM_ISLAND_BUDGETS}; crypto island path kept for existing callers. */
export const WASM_REL_PATH = WASM_ISLAND_BUDGETS[0]!.relPath;

/** Maximum raw crypto `.wasm` size enforced in CI (256 KiB). */
export const RAW_WASM_BUDGET_BYTES = WASM_ISLAND_BUDGETS[0]!.rawBudgetBytes;

/** Maximum Brotli-compressed crypto size enforced in CI (100 KiB, level 11). */
export const BROTLI_WASM_BUDGET_BYTES = WASM_ISLAND_BUDGETS[0]!.brotliBudgetBytes;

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

export interface WasmIslandReport extends WasmSizeBudgetReport {
  readonly id: WasmIslandBudget['id'];
  readonly skipped: boolean;
}

export interface AllWasmSizeBudgetReport {
  readonly islands: readonly WasmIslandReport[];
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

export function wasmSizeBudgetFailures(
  metrics: WasmSizeMetrics,
  budgets: Pick<WasmIslandBudget, 'rawBudgetBytes' | 'brotliBudgetBytes' | 'relPath'> = WASM_ISLAND_BUDGETS[0]!,
): string[] {
  const failures: string[] = [];
  const label = budgets.relPath;
  if (metrics.rawBytes > budgets.rawBudgetBytes) {
    failures.push(`raw wasm ${metrics.rawBytes} B exceeds budget ${budgets.rawBudgetBytes} B (${label})`);
  }
  if (metrics.brotliBytes > budgets.brotliBudgetBytes) {
    failures.push(
      `brotli wasm ${metrics.brotliBytes} B exceeds budget ${budgets.brotliBudgetBytes} B (${label})`,
    );
  }
  return failures;
}

export function checkWasmSizeBudget(wasmPath = join(REPO_ROOT, WASM_REL_PATH)): WasmSizeBudgetReport {
  const wasmBytes = readFileSync(wasmPath);
  const metrics = measureWasmSizes(wasmBytes, wasmPath);
  const island = WASM_ISLAND_BUDGETS.find((item) => wasmPath.endsWith(item.relPath)) ?? WASM_ISLAND_BUDGETS[0]!;
  const failures = wasmSizeBudgetFailures(metrics, island);
  return { ...metrics, failures, ok: failures.length === 0 };
}

export function checkAllWasmSizeBudgets(repoRoot = REPO_ROOT): AllWasmSizeBudgetReport {
  const islands: WasmIslandReport[] = [];
  const failures: string[] = [];
  for (const island of WASM_ISLAND_BUDGETS) {
    const wasmPath = join(repoRoot, island.relPath);
    if (!existsSync(wasmPath)) {
      if (island.optional) {
        islands.push({
          id: island.id,
          skipped: true,
          rawBytes: 0,
          gzipBytes: 0,
          brotliBytes: 0,
          wasmPath,
          failures: [],
          ok: true,
        });
        continue;
      }
      const missing = `missing required wasm island ${island.relPath}`;
      failures.push(missing);
      islands.push({
        id: island.id,
        skipped: false,
        rawBytes: 0,
        gzipBytes: 0,
        brotliBytes: 0,
        wasmPath,
        failures: [missing],
        ok: false,
      });
      continue;
    }
    const wasmBytes = readFileSync(wasmPath);
    const metrics = measureWasmSizes(wasmBytes, wasmPath);
    const islandFailures = wasmSizeBudgetFailures(metrics, island);
    failures.push(...islandFailures);
    islands.push({
      id: island.id,
      skipped: false,
      ...metrics,
      failures: islandFailures,
      ok: islandFailures.length === 0,
    });
  }
  return { islands, failures, ok: failures.length === 0 };
}

function formatIsland(island: WasmIslandReport): string[] {
  if (island.skipped) {
    return [`wasm[${island.id}]: ${island.wasmPath} (skipped: not built)`];
  }
  const budget = WASM_ISLAND_BUDGETS.find((item) => item.id === island.id)!;
  return [
    `wasm[${island.id}]: ${island.wasmPath}`,
    `raw:    ${island.rawBytes} B (budget ${budget.rawBudgetBytes} B)`,
    `gzip:   ${island.gzipBytes} B (level 9)`,
    `brotli: ${island.brotliBytes} B (budget ${budget.brotliBudgetBytes} B, level 11)`,
  ];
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
  const report = checkAllWasmSizeBudgets();
  const lines = report.islands.flatMap((island, i) => [
    ...(i > 0 ? [''] : []),
    ...formatIsland(island),
  ]);
  if (report.ok) {
    console.log(lines.join('\n'));
    process.exit(0);
  }
  console.error([...lines, '', ...report.failures].join('\n'));
  process.exit(1);
}
