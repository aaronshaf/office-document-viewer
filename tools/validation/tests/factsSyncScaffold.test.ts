import { describe, expect, it } from 'vitest';

import { FACT_SET_COVERAGE, loadVendoredFactSets } from '../src/facts/factsLedger.js';
import {
  findUnmappedFactSets,
  guessOwnerFile,
  insertRows,
  renderStubRow,
  SCAFFOLD_MARKER,
  TODO_TRIAGE,
} from '../src/facts/scaffoldLedger.js';
import { countSuiteCases, isExcludedSuite } from '../src/facts/syncFacts.js';

describe('syncFacts --scaffold-ledger helpers', () => {
  it('finds nothing to scaffold for the current snapshot', () => {
    expect(findUnmappedFactSets()).toEqual([]);
  });

  it('finds sets that have no FACT_SET_COVERAGE row', () => {
    const sets = new Map([...loadVendoredFactSets(), ['pml-new-wave.json', ['a', 'b', 'c']]]);
    expect(findUnmappedFactSets(sets, new Set(Object.keys(FACT_SET_COVERAGE)))).toEqual([
      { file: 'pml-new-wave.json', factCount: 3 },
    ]);
  });

  it('renders a pessimistic, triage-flagged stub row that compiles to a valid coverage spec shape', () => {
    const row = renderStubRow({ file: 'wml-new-wave.json', factCount: 7 });
    expect(row).toContain(`'wml-new-wave.json': {`);
    expect(row).toContain(`verificationKind: 'spec-clause'`);
    expect(row).toContain(`verifiedBy: [T_SPEC]`);
    expect(row).toContain(`implementationStatus: 'unimplemented'`);
    expect(row).toContain(TODO_TRIAGE);
    expect(row).toContain('${DOCX}/index.ts');
  });

  it('guesses an owner entry point by fact-set family', () => {
    expect(guessOwnerFile('pml-x.json')).toContain('${PPTX}');
    expect(guessOwnerFile('odf-x.json')).toContain('${ODF}');
    expect(guessOwnerFile('opc-x.json')).toContain('archive/opc.ts');
    expect(guessOwnerFile('pdf-x.json')).toContain('formats/pdf');
    expect(guessOwnerFile('zzz.json')).toContain('${CORE}/index.ts');
  });

  it('inserts rows above the marker and refuses to run without one', () => {
    const src = ['export const X = {', "  'a': {},", `  ${SCAFFOLD_MARKER} keep last`, '};'].join('\n');
    expect(insertRows(src, "  'b': {},")).toBe(['export const X = {', "  'a': {},", "  'b': {},", `  ${SCAFFOLD_MARKER} keep last`, '};'].join('\n'));
    expect(() => insertRows('no marker', 'x')).toThrow(/marker/);
  });

  it('counts conformance cases and classifies spreadsheet suites as out of scope', () => {
    expect(countSuiteCases(JSON.stringify({ cases: [1, 2, 3] }))).toBe(3);
    expect(countSuiteCases(JSON.stringify({ vectors: [1] }))).toBe(1);
    expect(isExcludedSuite('spreadsheet-cells.json')).toBe(true);
    expect(isExcludedSuite('formula-semantics.json')).toBe(true);
    expect(isExcludedSuite('charts.json')).toBe(false);
  });
});
