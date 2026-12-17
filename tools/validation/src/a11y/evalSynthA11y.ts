#!/usr/bin/env bun
/**
 * Run the heuristic pdf-a11y pipeline on synthetic {pdf, gt} pairs and print F1.
 *
 *   bun tools/validation/src/a11y/evalSynthA11y.ts --dir ~/odv-ml-work/synth --n 20
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { parseDocument } from '@office-document-viewer/core';

import {
  a11yGroundTruthFromExternalJson,
  collectExternalGtCandidates,
  loadExternalGtJson,
} from './externalGtCorpus.js';
import { evaluateA11y } from './metrics.js';
import { convertOdvPdfToA11yInput, loadInferFn } from './runPdfA11yBench.js';
import { stripPdfAccessibilityTags } from './stripPdfTags.js';

function mean(xs: number[]): number {
  if (xs.length === 0) return Number.NaN;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      dir: { type: 'string' },
      n: { type: 'string', default: '20' },
    },
    allowPositionals: true,
  });
  const dir = values.dir;
  if (dir === undefined || dir === '') {
    console.error('usage: bun tools/validation/src/a11y/evalSynthA11y.ts --dir ~/odv-ml-work/synth [--n 20]');
    return 1;
  }
  const n = Number.parseInt(values.n ?? '20', 10);
  const cands = collectExternalGtCandidates(dir).slice(0, Number.isFinite(n) ? n : 20);
  if (cands.length === 0) {
    console.error(`no pairs in ${dir}`);
    return 1;
  }
  const infer = await loadInferFn();
  const heading: number[] = [];
  const list: number[] = [];
  const table: number[] = [];
  const footnote: number[] = [];
  const code: number[] = [];
  let errors = 0;
  for (const c of cands) {
    try {
      const gt = a11yGroundTruthFromExternalJson(loadExternalGtJson(c.gtPath));
      const ir = parseDocument(new Uint8Array(readFileSync(c.sourcePath)));
      if (ir.kind !== 'pdf') {
        errors += 1;
        continue;
      }
      const pred = infer(stripPdfAccessibilityTags(convertOdvPdfToA11yInput(ir)));
      const m = evaluateA11y(gt, pred);
      heading.push(m.headingF1);
      list.push(m.listF1);
      table.push(m.tableF1);
      footnote.push(m.footnoteF1);
      code.push(m.codeF1);
      console.log(
        `${c.id}  H=${m.headingF1.toFixed(3)}  L=${m.listF1.toFixed(3)}  T=${m.tableF1.toFixed(3)}  FN=${m.footnoteF1.toFixed(3)}  C=${m.codeF1.toFixed(3)}`,
      );
    } catch (e) {
      errors += 1;
      console.error(`${c.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const summary = {
    docs: heading.length,
    errors,
    headingF1: mean(heading),
    listF1: mean(list),
    tableF1: mean(table),
    footnoteF1: mean(footnote),
    codeF1: mean(code),
    roundTripHeadingF1Approx: 0.64,
  };
  console.log(`ODV_SYNTH_HEURISTICS=${JSON.stringify(summary)}`);
  console.log(
    `synthetic mean F1  headings=${summary.headingF1.toFixed(3)}  list=${summary.listF1.toFixed(3)}  table=${summary.tableF1.toFixed(3)}  footnote=${summary.footnoteF1.toFixed(3)}`,
  );
  console.log(`round-trip headings ≈ ${summary.roundTripHeadingF1Approx} (known)`);
  return heading.length === 0 ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('evalSynthA11y.ts')) {
  void main().then((code) => process.exit(code));
}
