#!/usr/bin/env bun
/**
 * Facts-driven visual parity & font/IR audit harness for the external open-license
 * dissertation corpus (`tools/validation/corpus/external-dissertations.json`).
 *
 * Works strictly against files cached in gitignored `tools/validation/.cache/external-corpus/`.
 * Run `bun tools/validation/src/corpus/fetchExternalCorpus.ts` first to populate the cache.
 *
 * Usage:
 *   bun tools/validation/src/corpus/runExternalParity.ts [options]
 *     --format <docx|odt|pdf|pptx|odp|pages|key|xps>  Filter by format (repeatable or comma-separated)
 *     --filter <substring>              Case-insensitive match on entry id or title
 *     --limit <N>                       Audit at most N cached dissertations
 *     --visual                          Also run LibreOffice/Poppler vs ODV Chromium SSIM
 *     --pages <spec>                    Visual SSIM page sample (default: 1,2,3); supports 1, first,mid,last, etc.
 *     --dpi <N>                         Raster DPI for visual SSIM (default: 96)
 *     --with-metric-fonts               Inject @fontsource metric twins into Chromium
 *     --out <path>                      Output JSON summary path (default: .cache/external-corpus/parity-summary.json)
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  collectIRViolations,
  parseDocumentAsync,
  type FlowDocumentIR,
  type OfficeDocumentIR,
  type PresentationIR,
} from '@office-document-viewer/core';
import { buildFontPlan } from '@office-document-viewer/renderer';
import { runVisualParity, type VisualRow } from '../visual/runVisualDiff.js';
import {
  EXTERNAL_CACHE_DIR,
  listCachedExternalEntries,
  type ExternalCorpusEntry,
} from './fetchExternalCorpus.js';

export interface ExternalDocAuditRow {
  readonly id: string;
  readonly title: string;
  readonly format: ExternalCorpusEntry['format'];
  readonly degree: ExternalCorpusEntry['degree'];
  readonly license: string;
  readonly bytes: number;
  readonly parseOk: boolean;
  readonly parseMs: number;
  readonly parseError?: string;
  readonly irViolations: number;
  readonly diagnosticCodes: readonly string[];
  readonly usedFonts: readonly string[];
  readonly fallbackFonts: readonly string[];
  readonly libreOfficePages?: number | null;
  readonly odvPages?: number;
  readonly pageDelta?: number | null;
  readonly meanSsim?: number;
  readonly minSsim?: number;
  readonly pageSsim?: readonly number[];
}

function collectUsedFonts(doc: OfficeDocumentIR): string[] {
  const used = new Set<string>();
  const add = (f: string | undefined): void => {
    if (!f) return;
    const t = f.trim();
    if (t && !t.startsWith('odv-pdf-emb-') && !t.startsWith('odv-pdf-sym-')) used.add(t);
  };
  for (const f of doc.fonts ?? []) add(f.name);
  if (doc.kind === 'flow') {
    const visitBlocks = (blocks: FlowDocumentIR['sections'][number]['blocks'] | undefined): void => {
      for (const b of blocks ?? []) {
        if (b.kind === 'paragraph') {
          add(b.list?.markerStyle?.fontFamily);
          for (const c of b.children) {
            if (c.kind === 'text' || c.kind === 'field') add(c.style.fontFamily);
            else if (c.kind === 'hyperlink') {
              for (const hc of c.children) if (hc.kind === 'text') add(hc.style.fontFamily);
            }
          }
        } else if (b.kind === 'table') {
          for (const row of b.rows) for (const cell of row.cells) visitBlocks(cell.blocks);
        }
      }
    };
    for (const s of doc.sections) {
      visitBlocks(s.blocks);
      visitBlocks(s.header?.defaultBlocks);
      visitBlocks(s.footer?.defaultBlocks);
    }
    for (const fn of Object.values(doc.footnotes)) visitBlocks(fn.blocks);
  } else if (doc.kind === 'pdf') {
    for (const p of doc.pages) for (const sp of p.textSpans) add(sp.fontFamily);
  } else {
    const pres: PresentationIR = doc;
    for (const sl of pres.slides) {
      for (const el of sl.elements) {
        if (el.content.type === 'text') {
          for (const b of el.content.blocks) {
            if (b.kind === 'paragraph') {
              for (const c of b.children) if (c.kind === 'text') add(c.style.fontFamily);
            }
          }
        }
      }
    }
  }
  return [...used].sort();
}

async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      format: { type: 'string', multiple: true },
      filter: { type: 'string' },
      limit: { type: 'string' },
      visual: { type: 'boolean' },
      pages: { type: 'string' },
      dpi: { type: 'string' },
      'with-metric-fonts': { type: 'boolean' },
      out: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });

  const formatFilter = new Set(
    (values.format ?? [])
      .flatMap((s) => s.split(','))
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

  let items = listCachedExternalEntries().filter(
    ({ entry }) => formatFilter.size === 0 || formatFilter.has(entry.format),
  );
  const filterNeedle = values.filter?.trim().toLowerCase() ?? '';
  if (filterNeedle.length > 0) {
    items = items.filter(
      ({ entry }) =>
        entry.id.toLowerCase().includes(filterNeedle) || entry.title.toLowerCase().includes(filterNeedle),
    );
  }
  if (values.limit !== undefined) {
    const n = Number.parseInt(values.limit, 10);
    if (Number.isFinite(n) && n >= 0) items = items.slice(0, n);
  }
  if (items.length === 0) {
    const filterHint =
      filterNeedle.length > 0 ? ` (filter="${values.filter}" matched nothing)` : '';
    console.error(
      `No cached external dissertations found in ${EXTERNAL_CACHE_DIR}${filterHint}. Run fetchExternalCorpus.ts first.`,
    );
    return 1;
  }

  console.log(
    `Auditing ${items.length} cached external dissertations (visual=${values.visual === true})...`,
  );

  const rows: ExternalDocAuditRow[] = [];
  const fontHistogram = new Map<string, number>();
  const fallbackFontHistogram = new Map<string, number>();
  const diagHistogram = new Map<string, number>();

  for (const { entry, localPath } of items) {
    const t0 = performance.now();
    try {
      const bytes = readFileSync(localPath);
      const doc = await parseDocumentAsync(bytes);
      const parseMs = Math.round(performance.now() - t0);
      const violations = collectIRViolations(doc);
      const usedFonts = collectUsedFonts(doc);
      const fontPlan = buildFontPlan(doc);
      const fallbackFonts = fontPlan
        .filter((f) => f.source === 'open-web' || f.source === 'panose-fallback')
        .map((f) => f.requestedName)
        .filter((name) => !name.startsWith('odv-pdf-'));
      for (const f of usedFonts) fontHistogram.set(f, (fontHistogram.get(f) ?? 0) + 1);
      for (const f of fallbackFonts) fallbackFontHistogram.set(f, (fallbackFontHistogram.get(f) ?? 0) + 1);
      const diagCodes = [...new Set(doc.diagnostics.map((d) => d.code))].sort();
      for (const code of diagCodes) diagHistogram.set(code, (diagHistogram.get(code) ?? 0) + 1);

      let visualRow: VisualRow | undefined;
      if (values.visual) {
        const res = await runVisualParity([localPath], {
          ssimDpi: Number.parseInt(values.dpi ?? '96', 10) || 96,
          samplePages: values.pages ?? '1,2,3',
          withMetricFonts: values['with-metric-fonts'] === true,
        });
        visualRow = res.rows[0];
      }

      const pageSsim = visualRow?.pageSsim;
      const docMeanSsim =
        pageSsim !== undefined && pageSsim.length > 0
          ? Number((pageSsim.reduce((a, v) => a + v, 0) / pageSsim.length).toFixed(4))
          : undefined;
      const docMinSsim =
        pageSsim !== undefined && pageSsim.length > 0
          ? Number(Math.min(...pageSsim).toFixed(4))
          : undefined;

      const row: ExternalDocAuditRow = {
        id: entry.id,
        title: entry.title,
        format: entry.format,
        degree: entry.degree,
        license: entry.license,
        bytes: entry.bytes,
        parseOk: true,
        parseMs,
        irViolations: violations.length,
        diagnosticCodes: diagCodes,
        usedFonts,
        fallbackFonts,
        ...(visualRow !== undefined
          ? {
              libreOfficePages: visualRow.loPages,
              odvPages: visualRow.odvPages,
              pageDelta: visualRow.pageDelta,
              ...(docMeanSsim !== undefined ? { meanSsim: docMeanSsim } : {}),
              ...(docMinSsim !== undefined ? { minSsim: docMinSsim } : {}),
              ...(pageSsim !== undefined ? { pageSsim } : {}),
            }
          : {}),
      };
      rows.push(row);
      const ssimStr =
        row.meanSsim !== undefined
          ? ` ssim=${row.meanSsim.toFixed(4)} pages=${row.odvPages}/${row.libreOfficePages ?? '?'}`
          : '';
      console.log(
        `  [ok] ${entry.format.padEnd(4)} ${String(parseMs).padStart(4)}ms ir=${violations.length}${ssimStr}  ${entry.id}`,
      );
    } catch (err) {
      const parseMs = Math.round(performance.now() - t0);
      const msg = err instanceof Error ? err.message : String(err);
      rows.push({
        id: entry.id,
        title: entry.title,
        format: entry.format,
        degree: entry.degree,
        license: entry.license,
        bytes: entry.bytes,
        parseOk: false,
        parseMs,
        parseError: msg,
        irViolations: 0,
        diagnosticCodes: [],
        usedFonts: [],
        fallbackFonts: [],
      });
      console.error(`  [ERR] ${entry.format.padEnd(4)} ${entry.id}: ${msg}`);
    }
  }

  const parsedOk = rows.filter((r) => r.parseOk).length;
  const irClean = rows.filter((r) => r.parseOk && r.irViolations === 0).length;
  const ssimRows = rows.filter((r) => r.meanSsim !== undefined);
  const meanSsim =
    ssimRows.length > 0
      ? Number((ssimRows.reduce((a, r) => a + (r.meanSsim ?? 0), 0) / ssimRows.length).toFixed(4))
      : undefined;

  const byFormat: Record<
    string,
    { total: number; parseOk: number; ssimCount: number; meanSsim?: number; exactPageMatches: number }
  > = {};
  for (const r of rows) {
    const slot = (byFormat[r.format] ??= { total: 0, parseOk: 0, ssimCount: 0, exactPageMatches: 0 });
    slot.total += 1;
    if (r.parseOk) slot.parseOk += 1;
    if (r.meanSsim !== undefined) slot.ssimCount += 1;
    if (r.pageDelta === 0) slot.exactPageMatches += 1;
  }
  for (const [fmt, slot] of Object.entries(byFormat)) {
    const fmtSsim = rows.filter((r) => r.format === fmt && r.meanSsim !== undefined);
    if (fmtSsim.length > 0) {
      slot.meanSsim = Number(
        (fmtSsim.reduce((a, r) => a + (r.meanSsim ?? 0), 0) / fmtSsim.length).toFixed(4),
      );
    }
  }

  const topFonts = [...fontHistogram.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
  const topFallbackFonts = [...fallbackFontHistogram.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
  const topDiagnostics = [...diagHistogram.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
  const worstSsim = [...ssimRows].sort((a, b) => (a.meanSsim ?? 1) - (b.meanSsim ?? 1)).slice(0, 15);

  const summary = {
    generatedAt: new Date().toISOString(),
    total: rows.length,
    parsedOk,
    irClean,
    ...(meanSsim !== undefined ? { meanSsim } : {}),
    byFormat,
    topFonts,
    topFallbackFonts,
    topDiagnostics,
    worstSsim: worstSsim.map((r) => ({
      id: r.id,
      format: r.format,
      meanSsim: r.meanSsim,
      odvPages: r.odvPages,
      libreOfficePages: r.libreOfficePages,
      pageDelta: r.pageDelta,
    })),
    rows,
  };

  const outPath = values.out ?? join(EXTERNAL_CACHE_DIR, 'parity-summary.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);

  console.log('\n=== EXTERNAL DISSERTATION PARITY SUMMARY ===');
  console.log(`Parsed OK: ${parsedOk}/${rows.length} | IR Clean: ${irClean}/${parsedOk}`);
  if (meanSsim !== undefined) console.log(`Mean SSIM (${ssimRows.length} measured): ${meanSsim}`);
  for (const [fmt, slot] of Object.entries(byFormat)) {
    console.log(
      `  ${fmt.padEnd(5)} ok=${slot.parseOk}/${slot.total}` +
        (slot.meanSsim !== undefined ? ` meanSsim=${slot.meanSsim.toFixed(4)} exactPages=${slot.exactPageMatches}/${slot.ssimCount}` : ''),
    );
  }
  if (topFallbackFonts.length > 0) {
    console.log('\nTop unmapped/fallback fonts across dissertations:');
    for (const [font, count] of topFallbackFonts.slice(0, 15)) {
      console.log(`  ${String(count).padStart(3)}x  ${font}`);
    }
  }
  if (worstSsim.length > 0) {
    console.log('\nLowest SSIM dissertations:');
    for (const r of worstSsim.slice(0, 10)) {
      console.log(
        `  ${r.format.padEnd(4)} ${(r.meanSsim ?? 0).toFixed(4)} pages=${r.odvPages}/${r.libreOfficePages ?? '?'}  ${r.id}`,
      );
    }
  }
  console.log(`\nReport written to ${outPath}`);
  return parsedOk === rows.length ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('runExternalParity.ts')) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
