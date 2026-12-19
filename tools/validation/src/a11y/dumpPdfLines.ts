#!/usr/bin/env bun
/**
 * Dump the ML line-feature rows of arbitrary PDFs WITHOUT ground truth (label = the heuristic's class, `matched` = 0), for
 * diagnostics of the sequence model on real documents (`tools/validation/ml/seq/real_pdf_rows.py`).
 *
 *   bun tools/validation/src/a11y/dumpPdfLines.ts out.jsonl a.pdf b.pdf ...
 * Same row schema as `dumpMlLineFeatures` (all rows `split: "test"`); lines are the post-table-detector lines the models see.
 */
import { createWriteStream, readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildTextKeyPageCounts, computeLineFeatures } from '../../../../packages/pdf-a11y/src/model/lineFeatures.js';
import { analyzeDocumentLineRoles } from '../../../../packages/pdf-a11y/src/model/lineRoleInference.js';
import { convertOdvPdfToA11yInput } from './runPdfA11yBench.js';
import { stripPdfAccessibilityTags } from './stripPdfTags.js';

// same resolution trick as seqModelSanity.ts (the workspace package is loaded from source)
const ROOT = resolve(fileURLToPath(import.meta.url), '../../../../..');
const core = (await import(join(ROOT, 'packages/core/src/index.ts'))) as typeof import('@office-document-viewer/core');
const [out, ...pdfs] = process.argv.slice(2);
if (out === undefined || pdfs.length === 0) {
  console.error('usage: dumpPdfLines.ts out.jsonl a.pdf [b.pdf ...]');
  process.exit(2);
}
const ws = createWriteStream(out);
for (const f of pdfs) {
  const ir = core.parseDocument(new Uint8Array(readFileSync(f)));
  if (ir.kind !== 'pdf') {
    console.error(`${f}: not a pdf`);
    continue;
  }
  const input = stripPdfAccessibilityTags(convertOdvPdfToA11yInput(ir));
  const analysis = analyzeDocumentLineRoles(input);
  const counts = buildTextKeyPageCounts(analysis);
  let n = 0;
  analysis.pageLines.forEach((lines, p) => {
    lines.forEach((line, i) => {
      const role = analysis.rolesByPage[p]?.[i] ?? { label: 'body' as const, confidence: 0.5 };
      const features = computeLineFeatures({ analysis, pageIndex: p, lineIndex: i, role, textKeyCounts: counts });
      ws.write(
        JSON.stringify({ doc: `real/${basename(f, '.pdf')}`, split: 'test', page: input.pages[p]?.pageNumber ?? p + 1, line: i, text: line.text.length > 80 ? line.text.slice(0, 80) : line.text, label: role.label, heuristic: role.label, matched: 0, features }) + '\n',
      );
      n += 1;
    });
  });
  console.error(`${basename(f)}: ${n} lines`);
}
ws.end();
