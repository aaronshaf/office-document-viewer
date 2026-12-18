#!/usr/bin/env bun
/**
 * Tagged-PDF ground truth exporter (proof of concept for non-LaTeX real sources).
 *
 * For every `<dir>/pdf/*.pdf` that carries a `/StructTreeRoot`, reads the AUTHOR tags (struct tree, H1..H6 / P / L / LI /
 * Table / TD / TH / Footnote) with the viewer's parser (`authorOnly`), and writes `<dir>/gt/<id>.json` in the external-GT
 * shape consumed by `runPdfA11yBench.ts --set=external --gt-dir=<dir>`. Also prints one stats line per document
 * (`<dir>/reports/tagged-gt.jsonl`): tag counts, whether heading texts occur in `pdftotext` output, and the
 * outline/tag heading agreement, so the labeling fidelity can be audited without trusting the parser.
 *
 *   bun tools/validation/src/a11y/exportTaggedGt.ts <dir>
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { parseDocument } from '@office-document-viewer/core';

import { groundTruthFromPdfA11yDocument, taggedGroundTruthIsUsable } from './groundTruthFromPdfA11y.js';
import { bytesContainStructTreeRoot } from './runExternalPdfA11y.js';
import { convertOdvPdfToA11yInput, loadInferFn } from './runPdfA11yBench.js';

const compact = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

async function main(): Promise<number> {
  const dir = process.argv[2];
  if (dir === undefined) {
    console.error('usage: exportTaggedGt.ts <dir with pdf/>');
    return 1;
  }
  mkdirSync(join(dir, 'gt'), { recursive: true });
  mkdirSync(join(dir, 'reports'), { recursive: true });
  const inferFn = await loadInferFn();
  const rows: unknown[] = [];
  let usable = 0;
  for (const f of readdirSync(join(dir, 'pdf')).filter((n) => n.endsWith('.pdf')).sort()) {
    const id = basename(f, '.pdf');
    const bytes = new Uint8Array(readFileSync(join(dir, 'pdf', f)));
    const row: Record<string, unknown> = { id, structTreeRoot: bytesContainStructTreeRoot(bytes) };
    try {
      const ir = parseDocument(bytes);
      if (ir.kind !== 'pdf') throw new Error('not pdf');
      const input = convertOdvPdfToA11yInput(ir);
      const doc = inferFn({ ...input, tagged: true });
      const gt = groundTruthFromPdfA11yDocument(doc, { authorOnly: true });
      const text = compact(execFileSync('pdftotext', ['-q', join(dir, 'pdf', f), '-'], { maxBuffer: 1 << 28 }).toString());
      const levels: Record<string, number> = {};
      for (const h of gt.headings) levels[h.level] = (levels[h.level] ?? 0) + 1;
      const inText = gt.headings.filter((h) => compact(h.text).length > 0 && text.includes(compact(h.text))).length;
      const outline = (input.outline ?? []).map((o) => compact(o.title ?? '')).filter((t) => t !== '');
      const tagH = new Set(gt.headings.map((h) => compact(h.text)));
      Object.assign(row, {
        headings: gt.headings.length,
        headingLevels: levels,
        listItems: gt.listItems.length,
        tables: gt.tables.length,
        footnotes: gt.footnotes.length,
        paragraphs: gt.bodyBlocks.filter((b) => b.kind === 'paragraph').length,
        headingTextInPdf: gt.headings.length > 0 ? inText / gt.headings.length : null,
        outlineEntries: outline.length,
        outlineInTagHeadings: outline.length > 0 ? outline.filter((t) => tagH.has(t)).length / outline.length : null,
        usable: taggedGroundTruthIsUsable(gt),
      });
      if (taggedGroundTruthIsUsable(gt)) {
        usable += 1;
        writeFileSync(
          join(dir, 'gt', `${id}.json`),
          JSON.stringify({
            id,
            renderer: 'tagged-pdf',
            bodyBlocks: gt.bodyBlocks,
            headings: gt.headings,
            listItems: gt.listItems,
            tables: gt.tables,
            footnotes: gt.footnotes,
            codeBlocks: gt.codeBlocks,
            headerFooterTemplates: [],
          }),
        );
      }
    } catch (e) {
      row.error = String(e).slice(0, 200);
    }
    rows.push(row);
    console.log(JSON.stringify(row));
  }
  writeFileSync(join(dir, 'reports', 'tagged-gt.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.error(`usable ${usable}/${rows.length}`);
  return existsSync(join(dir, 'gt')) ? 0 : 1;
}

process.exitCode = await main();
