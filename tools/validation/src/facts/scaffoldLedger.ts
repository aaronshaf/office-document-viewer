/**
 * Ledger scaffolding for `syncFacts.ts --scaffold-ledger`.
 *
 * After a new upstream wave is vendored, every new in-scope fact set needs a `FACT_SET_COVERAGE` row in
 * `factsLedger.ts`. This module finds the vendored sets with no row and renders (or inserts) stub rows
 * (`unimplemented` / `spec-clause` / `verifiedBy: [T_SPEC]` / `TODO triage`) so the per-wave chore is: sync with
 * scaffolding, triage the stubs, commit. The stubs are deliberately pessimistic and are rejected by
 * `factsLedger.test.ts` until their `TODO triage` note is replaced by a real triage.
 *
 * Kept separate from `syncFacts.ts` because `factsLedger.ts` imports `syncFacts.ts` (avoids an import cycle).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FACT_SET_COVERAGE, loadVendoredFactSets } from './factsLedger.js';

const here = dirname(fileURLToPath(import.meta.url));
export const LEDGER_PATH = join(here, 'factsLedger.ts');

/** The marker line in `factsLedger.ts` above which scaffolded rows are inserted. */
export const SCAFFOLD_MARKER = '// @scaffold-ledger';
export const TODO_TRIAGE = 'TODO triage';

export interface UnmappedFactSet {
  readonly file: string;
  readonly factCount: number;
}

/** Vendored in-scope fact sets that have no `FACT_SET_COVERAGE` row. */
export function findUnmappedFactSets(
  sets: ReadonlyMap<string, readonly string[]> = loadVendoredFactSets(),
  covered: ReadonlySet<string> = new Set(Object.keys(FACT_SET_COVERAGE)),
): UnmappedFactSet[] {
  return [...sets]
    .filter(([file]) => !covered.has(file))
    .map(([file, ids]) => ({ file, factCount: ids.length }));
}

/** Best-effort owner entry point by fact-set family so the stub row points at a real file. */
export function guessOwnerFile(factSet: string): string {
  if (/^(ecma-wml|wml|ecma-conformance|omml)/.test(factSet)) return '`${DOCX}/index.ts`';
  if (/^(pml|ecma-pml)/.test(factSet)) return '`${PPTX}/index.ts`';
  if (/^odf/.test(factSet)) return '`${ODF}/index.ts`';
  if (/^(opc|shared|ooxml|ecma-supporting)/.test(factSet)) return '`${CORE}/archive/opc.ts`';
  if (/^pdf/.test(factSet)) return '`${CORE}/formats/pdf/index.ts`';
  if (/^(dml|mce)/.test(factSet)) return '`${OOXML}/theme.ts`';
  return '`${CORE}/index.ts`';
}

export function renderStubRow(set: UnmappedFactSet): string {
  return [
    `  '${set.file}': {`,
    `    ownerFiles: [${guessOwnerFile(set.file)}],`,
    `    verificationKind: 'spec-clause',`,
    `    verifiedBy: [T_SPEC],`,
    `    implementationStatus: 'unimplemented',`,
    `    notes: '${TODO_TRIAGE} (${set.factCount} facts, scaffolded by syncFacts.ts --scaffold-ledger).',`,
    `  },`,
  ].join('\n');
}

/** Insert rows above the `@scaffold-ledger` marker line; throws if the marker is missing. */
export function insertRows(source: string, rows: string): string {
  const lines = source.split('\n');
  const idx = lines.findIndex((l) => l.trim().startsWith(SCAFFOLD_MARKER));
  if (idx < 0) throw new Error(`marker "${SCAFFOLD_MARKER}" not found in factsLedger.ts`);
  lines.splice(idx, 0, ...rows.split('\n'));
  return lines.join('\n');
}

export interface ScaffoldOptions {
  /** Print stub rows (and insert them with `write`). Without it, only report how many sets need rows. */
  readonly scaffold: boolean;
  readonly write?: boolean;
}

export function scaffoldLedger(options: ScaffoldOptions): number {
  const unmapped = findUnmappedFactSets();
  if (unmapped.length === 0) {
    console.log('Ledger: every vendored fact set has a FACT_SET_COVERAGE row; nothing to scaffold.');
    return 0;
  }
  const facts = unmapped.reduce((n, s) => n + s.factCount, 0);
  if (!options.scaffold) {
    console.log(
      `Ledger: ${unmapped.length} new fact set(s) (${facts} facts) have no FACT_SET_COVERAGE row: ${unmapped.map((s) => s.file).join(', ')}\n` +
        '  Re-run with --scaffold-ledger (add --write to insert stubs into factsLedger.ts), then triage the rows.',
    );
    return 0;
  }
  const rows = unmapped.map(renderStubRow).join('\n');
  if (options.write) {
    writeFileSync(LEDGER_PATH, insertRows(readFileSync(LEDGER_PATH, 'utf8'), rows));
    console.log(`Inserted ${unmapped.length} stub row(s) (${facts} facts) into ${LEDGER_PATH}:`);
  } else {
    console.log(`Stub rows for ${unmapped.length} new fact set(s) (${facts} facts); paste above the "${SCAFFOLD_MARKER}" marker, or re-run with --write:`);
  }
  console.log(rows);
  console.log(`\nNext: replace every "${TODO_TRIAGE}" note with a real status/owner/verifiedBy, then run the facts tests.`);
  return 0;
}
