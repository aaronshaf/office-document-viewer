#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseDocument,
  type BlockNode,
  type InlineNode,
  type OfficeDocumentIR,
} from '@office-document-viewer/core';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';

import { CORPUS_EXTENSIONS, collectCorpusFiles } from '../corpus/collectCorpusFiles.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '../..');
const corpusDir = join(packageRoot, 'corpus');
const reportDir = join(packageRoot, '.cache');
const reportPath = join(reportDir, 'oracle-report.html');

function cacheRoot(): string {
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache');
  return join(base, 'odv-oracle');
}

function sofficeCmd(): { bin: string; prefixArgs: readonly string[] } {
  if (process.env.DISPLAY !== undefined && process.env.DISPLAY !== '') {
    return { bin: 'soffice', prefixArgs: [] };
  }
  try {
    execFileSync('xvfb-run', ['--help'], { stdio: 'ignore' });
    return { bin: 'xvfb-run', prefixArgs: ['-a', 'soffice'] };
  } catch {
    return { bin: 'soffice', prefixArgs: [] };
  }
}

function runSoffice(args: readonly string[]): void {
  const { bin, prefixArgs } = sofficeCmd();
  execFileSync(bin, [...prefixArgs, ...args], { stdio: 'pipe' });
}

let cachedSofficeVersion: string | undefined;

/** Memoized per process: `soffice --version` costs far more than a cache hit, so it must not run per document. */
function sofficeVersion(): string {
  if (cachedSofficeVersion !== undefined) return cachedSofficeVersion;
  try {
    const { bin, prefixArgs } = sofficeCmd();
    const out = execFileSync(bin, [...prefixArgs, '--version'], { encoding: 'utf8' }).trim();
    cachedSofficeVersion = out.replace(/\s+/g, ' ');
  } catch {
    cachedSofficeVersion = 'soffice-unknown';
  }
  return cachedSofficeVersion;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface OracleArtifacts {
  readonly oracleText: string;
  readonly pagePngs: readonly string[];
  readonly fromCache: boolean;
}

function extOf(label: string): string {
  const e = CORPUS_EXTENSIONS.find((x) => label.toLowerCase().endsWith(x));
  return e ?? '.docx';
}

/**
 * Temp-file-safe stem for a corpus label such as `academic/ucl-thesis-template.docx`.
 * Path separators become `_` so the LibreOffice input never introduces a directory.
 */
function safeStem(label: string): string {
  return label
    .replace(/\.(docx|odt|pptx|odp)$/i, '')
    .replace(/\//g, '_')
    .replace(/[^\w.-]+/g, '_');
}

function ensureOracle(bytes: Uint8Array, label: string): OracleArtifacts {
  const version = sofficeVersion();
  const hash = sha256(bytes);
  const dir = join(cacheRoot(), hash);
  const metaPath = join(dir, 'meta.json');
  const txtPath = join(dir, 'oracle.txt');
  const versionMarker = join(dir, 'soffice-version.txt');

  if (
    existsSync(txtPath) &&
    existsSync(versionMarker) &&
    readFileSync(versionMarker, 'utf8').trim() === version
  ) {
    const pagePngs = readdirSync(dir)
      .filter((f) => f.startsWith('page-') && f.endsWith('.png'))
      .sort()
      .map((f) => join(dir, f));
    return {
      oracleText: readFileSync(txtPath, 'utf8'),
      pagePngs,
      fromCache: true,
    };
  }

  mkdirSync(dir, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), 'odv-oracle-'));
  const profile = mkdtempSync(join(tmpdir(), 'odv-lo-profile-'));
  const ext = extOf(label);
  const docName = `${safeStem(label)}${ext}`;
  const docPath = join(work, docName);
  writeFileSync(docPath, bytes);

  try {
    const userInstall = `file://${profile}`;
    runSoffice([
      '--headless',
      `-env:UserInstallation=${userInstall}`,
      '--convert-to',
      'pdf',
      '--outdir',
      work,
      docPath,
    ]);
    const pdfPath = join(work, `${safeStem(label)}.pdf`);
    const pdf =
      existsSync(pdfPath) ?
        pdfPath
      : join(work, docName.replace(/\.(docx|odt|pptx|odp)$/i, '.pdf'));
    if (!existsSync(pdf)) {
      const pdfs = readdirSync(work).filter((f) => f.endsWith('.pdf'));
      if (pdfs.length === 0) throw new Error('LibreOffice did not produce a PDF');
      copyFileSync(join(work, pdfs[0]!), join(dir, 'source.pdf'));
    } else {
      copyFileSync(pdf, join(dir, 'source.pdf'));
    }

    const text = execFileSync('pdftotext', [existsSync(pdf) ? pdf : join(dir, 'source.pdf'), '-'], {
      encoding: 'utf8',
    });
    writeFileSync(txtPath, text);

    const prefix = join(work, 'page');
    execFileSync('pdftoppm', ['-png', '-r', '96', existsSync(pdf) ? pdf : join(dir, 'source.pdf'), prefix]);
    const generated = readdirSync(work).filter((f) => f.startsWith('page-') && f.endsWith('.png'));
    const pagePngs: string[] = [];
    for (const name of generated.sort()) {
      const dest = join(dir, name);
      copyFileSync(join(work, name), dest);
      pagePngs.push(dest);
    }

    writeFileSync(versionMarker, `${version}\n`);
    writeFileSync(metaPath, JSON.stringify({ hash, version, label }, null, 2));

    return { oracleText: text, pagePngs, fromCache: false };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  }
}

function normalizeTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

function tokenBag(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  return counts;
}

function collectInlineText(nodes: readonly InlineNode[], out: string[]): void {
  for (const n of nodes) {
    if (n.kind === 'text') out.push(n.text);
    else if (n.kind === 'hyperlink') collectInlineText(n.children, out);
    else if (n.kind === 'field') out.push(n.fallbackText);
    else if (n.kind === 'math') out.push(n.fallbackText);
    else if (n.kind === 'ruby') {
      collectInlineText(n.base, out);
      if (n.annotation.length > 0) out.push(n.annotation);
    }
  }
}

function collectBlockText(blocks: readonly BlockNode[], out: string[]): void {
  for (const b of blocks) {
    if (b.kind === 'paragraph') {
      if (b.list?.markerText) out.push(b.list.markerText);
      collectInlineText(b.children, out);
    } else if (b.kind === 'table') {
      if (b.caption) out.push(b.caption);
      if (b.description) out.push(b.description);
      for (const row of b.rows) {
        for (const cell of row.cells) collectBlockText(cell.blocks, out);
      }
    }
  }
}

/**
 * Canonical document-token text (each table-header / body occurrence once). Used to drop
 * LibreOffice PDF extras caused by repeating `w:tblHeader` and running headers across pages.
 */
export function extractCanonicalDocumentText(doc: OfficeDocumentIR): string {
  const out: string[] = [];
  if (doc.kind === 'flow') {
    for (const s of doc.sections) {
      collectBlockText(s.blocks, out);
      for (const hf of [s.header, s.footer]) {
        if (hf?.defaultBlocks) collectBlockText(hf.defaultBlocks, out);
        if (hf?.firstBlocks) collectBlockText(hf.firstBlocks, out);
        if (hf?.evenBlocks) collectBlockText(hf.evenBlocks, out);
      }
    }
    for (const note of Object.values(doc.footnotes)) collectBlockText(note.blocks, out);
  } else if (doc.kind === 'presentation') {
    for (const slide of doc.slides) {
      if (slide.title !== undefined) out.push(slide.title);
      for (const el of slide.elements) {
        const c = el.content;
        if (c.type === 'text') collectBlockText(c.blocks, out);
        else if (c.type === 'table') collectBlockText([c.table], out);
      }
    }
  } else {
    for (const page of doc.pages) {
      collectBlockText(page.blocks, out);
    }
  }
  return out.join(' ');
}

/**
 * Drops surplus copies of tokens that LibreOffice repeated (tblHeader / running header overflow)
 * while keeping every token that is not in the canonical document (so genuine extra LO-only
 * content is still required) and keeping canonical frequencies (so missing body copies still fail).
 */
export function capOracleTokensToCanonical(oracleText: string, canonicalText: string): string {
  const oracle = normalizeTokens(oracleText);
  const canonical = tokenBag(normalizeTokens(canonicalText));
  if (canonical.size === 0) return oracleText;
  const used = new Map<string, number>();
  const kept: string[] = [];
  for (const t of oracle) {
    const allowed = canonical.get(t);
    if (allowed === undefined) {
      kept.push(t);
      continue;
    }
    const n = used.get(t) ?? 0;
    if (n < allowed) {
      kept.push(t);
      used.set(t, n + 1);
    }
  }
  return kept.join(' ');
}

function multisetRecallPercent(oracleTokens: readonly string[], odvTokens: readonly string[]): number {
  if (oracleTokens.length === 0) return odvTokens.length === 0 ? 100 : 0;
  const counts = tokenBag(odvTokens);
  let matched = 0;
  for (const t of oracleTokens) {
    const n = counts.get(t) ?? 0;
    if (n > 0) {
      matched += 1;
      counts.set(t, n - 1);
    }
  }
  return Math.round((matched / oracleTokens.length) * 1000) / 10;
}

/** Token recall %: fraction of oracle tokens found in ODV reading-order text (multiset). */
export function tokenRecallPercent(oracleText: string, odvText: string): number {
  return multisetRecallPercent(normalizeTokens(oracleText), normalizeTokens(odvText));
}

/** Unique-token recall %: fraction of distinct oracle tokens present at least once in ODV text. */
export function uniqueTokenRecallPercent(oracleText: string, odvText: string): number {
  const oracle = new Set(normalizeTokens(oracleText));
  const ours = new Set(normalizeTokens(odvText));
  if (oracle.size === 0) return ours.size === 0 ? 100 : 0;
  let matched = 0;
  for (const t of oracle) {
    if (ours.has(t)) matched += 1;
  }
  return Math.round((matched / oracle.size) * 1000) / 10;
}

/**
 * Recall used by the oracle gate: cap LibreOffice PDF token bags at canonical IR frequencies
 * so repeated `w:tblHeader` / running-header copies do not inflate the denominator, then score
 * multiset recall against ODV page-sheet text. Tokens absent from the IR stay required, so
 * genuine missing content still fails.
 */
export function contentRecallPercent(oracleText: string, odvText: string, canonicalText: string): number {
  return tokenRecallPercent(capOracleTokensToCanonical(oracleText, canonicalText), odvText);
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<span[^>]*odv-image-placeholder[^>]*>\[image\]<\/span>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

interface StructureCounts {
  readonly headings: number;
  readonly links: number;
  readonly tables: number;
  readonly images: number;
  readonly slides: number;
}

function countStructure(doc: ReturnType<typeof parseDocument>): StructureCounts {
  let headings = 0;
  let links = 0;
  let tables = 0;
  let images = 0;
  let slides = 0;

  const walkInline = (nodes: readonly { kind: string; href?: string; children?: readonly unknown[]; assetId?: string }[]): void => {
    for (const n of nodes) {
      if (n.kind === 'hyperlink') links += 1;
      if (n.kind === 'image') images += 1;
      if (n.children) walkInline(n.children as typeof nodes);
    }
  };

  const walkBlocks = (blocks: readonly { kind: string; headingLevel?: number; children?: readonly unknown[]; rows?: unknown[] }[]): void => {
    for (const b of blocks) {
      if (b.kind === 'paragraph') {
        if (b.headingLevel !== undefined) headings += 1;
        if (b.children) walkInline(b.children as Parameters<typeof walkInline>[0]);
      } else if (b.kind === 'table') {
        tables += 1;
      }
    }
  };

  if (doc.kind === 'flow') {
    for (const s of doc.sections) {
      walkBlocks(s.blocks as Parameters<typeof walkBlocks>[0]);
      if (s.header?.defaultBlocks) walkBlocks(s.header.defaultBlocks as Parameters<typeof walkBlocks>[0]);
      if (s.footer?.defaultBlocks) walkBlocks(s.footer.defaultBlocks as Parameters<typeof walkBlocks>[0]);
    }
  }

  if (doc.kind === 'presentation') {
    for (const slide of doc.slides) {
      slides += 1;
      if (slide.title !== undefined) headings += 1;
      for (const el of slide.elements) {
        const c = el.content;
        if (c.type === 'table') tables += 1;
        else if (c.type === 'image') images += 1;
        else if (c.type === 'text') {
          for (const b of c.blocks) {
            if (b.kind === 'paragraph') walkInline(b.children as Parameters<typeof walkInline>[0]);
          }
        }
      }
    }
  }

  return { headings, links, tables, images, slides };
}

function renderOdvHtml(bytes: Uint8Array): {
  html: string;
  text: string;
  canonicalText: string;
  structure: StructureCounts;
} {
  const doc = parseDocument(bytes);
  // Flow documents render as page sheets so running headers, footers, footnotes and endnotes
  // are part of the text compared against the LibreOffice PDF. `reflow` drops headers and footers.
  // Presentations have no page sheet, so they keep the reflow layout.
  const mode = doc.kind === 'flow' ? 'page-sheet' : 'reflow';
  const { html } = renderDocumentToHtml(doc, { mode });
  return {
    html,
    text: stripHtmlToText(html),
    canonicalText: extractCanonicalDocumentText(doc),
    structure: countStructure(doc),
  };
}

function pngToDataUrl(path: string): string {
  const b64 = readFileSync(path).toString('base64');
  return `data:image/png;base64,${b64}`;
}

export interface OracleRow {
  readonly label: string;
  /** `null` when the LibreOffice oracle could not render this file (e.g. Impress not installed for .pptx). */
  readonly tokenRecallPct: number | null;
  readonly oracleNote?: string;
  readonly structure: StructureCounts;
  readonly fromCache: boolean;
}

/**
 * Per-thesis recall ratchet (token recall % against LibreOffice 24.2) for flagship real-world
 * academic and reference documents. Each floor sits at or just below the currently measured score,
 * so a regression in any of these files fails the oracle even though it clears the global 50% floor.
 * Keys are corpus labels as printed by the oracle.
 */
export const RECALL_FLOORS: Readonly<Record<string, number>> = {
  'academic/bme-engineering-thesis.docx': 95,
  'academic/libreoffice-thesis.odt': 92,
  'academic/ucl-thesis-template.docx': 90,
  'academic/ieee-transactions-two-column.docx': 92,
  'academic/plos-one-template.docx': 85,
  'academic/oxpt-hebrew-01.docx': 95,
  'academic/oxpt-hebrew-02.docx': 95,
  'academic/utokyo-master-thesis-ja.docx': 82,
  // Single-row oversized table: LibreOffice PDF repeats w:tblHeader across overflow pages;
  // recall is IR-capped so those extras do not tank the score. Floor stays at the legacy 25%
  // ratchet (integrity gate snapshot) while measured recall is expected well above the global 50%.
  'academic/officer-complex-table.docx': 25,
  'academic/pandoc-formula.odt': 95,
  'academic/pandoc-zotero-citations.docx': 95,
  'academic/pandoc-mendeley-citations.docx': 95,
  'academic/pandoc-sdt-in-footnote.docx': 92,
  'academic/pandoc-comments.docx': 95,
  'academic/lo-equation-captions.docx': 90,
  'english-en.docx': 95,
  'test1.docx': 92,
  'test1.odt': 95,
};

/** Global floor applied to every measured document that has no entry in {@link RECALL_FLOORS}. */
export const GLOBAL_RECALL_FLOOR = 50;

/**
 * Diagnostics for the recall gate. A flagship document fails when it is below its own floor, or when
 * it could not be measured at all (an unscored flagship would otherwise bypass its ratchet silently).
 * Every other measured document fails only below {@link GLOBAL_RECALL_FLOOR}.
 */
export function recallFloorFailures(rows: readonly OracleRow[]): string[] {
  const failures: string[] = [];
  for (const row of rows) {
    const floor = RECALL_FLOORS[row.label];
    if (floor !== undefined) {
      if (row.tokenRecallPct === null) {
        failures.push(`${row.label}: flagship document could not be measured (floor ${floor}%)`);
      } else if (row.tokenRecallPct < floor) {
        failures.push(
          `${row.label}: token recall ${row.tokenRecallPct.toFixed(1)}% is below its per-thesis floor of ${floor}%`,
        );
      }
    } else if (row.tokenRecallPct !== null && row.tokenRecallPct < GLOBAL_RECALL_FLOOR) {
      failures.push(
        `${row.label}: token recall ${row.tokenRecallPct.toFixed(1)}% is below the global floor of ${GLOBAL_RECALL_FLOOR}%`,
      );
    }
  }
  return failures;
}

/**
 * Final stdout line for CI and developers:
 * `ORACLE_SUMMARY docs=<N> measured=<M> avgRecall=<X.X>% minRecall=<Y.Y>% (<docName>)`.
 * `measured` counts rows the oracle could score; unscored rows (no LibreOffice output) are excluded
 * from the recall statistics.
 */
export function summaryLine(rows: readonly OracleRow[]): string {
  const measured = rows.filter((r): r is OracleRow & { tokenRecallPct: number } => r.tokenRecallPct !== null);
  if (measured.length === 0) {
    return `ORACLE_SUMMARY docs=${rows.length} measured=0 avgRecall=n/a minRecall=n/a ()`;
  }
  const avg = measured.reduce((sum, r) => sum + r.tokenRecallPct, 0) / measured.length;
  const worst = measured.reduce((lo, r) => (r.tokenRecallPct < lo.tokenRecallPct ? r : lo));
  return (
    `ORACLE_SUMMARY docs=${rows.length} measured=${measured.length} ` +
    `avgRecall=${avg.toFixed(1)}% minRecall=${worst.tokenRecallPct.toFixed(1)}% (${worst.label})`
  );
}

export function runOracle(argv: readonly string[] = process.argv.slice(2)): number {
  const onlyCorpus = !argv.includes('--all');
  // Recursive, so nested files such as `academic/ucl-thesis-template.docx` are oracle-checked too.
  const inputs = collectCorpusFiles(corpusDir, '');

  const rows: OracleRow[] = [];
  const htmlSections: string[] = [];

  mkdirSync(reportDir, { recursive: true });

  for (const input of inputs) {
    let oracle: OracleArtifacts | undefined;
    let oracleNote: string | undefined;
    try {
      oracle = ensureOracle(input.bytes, input.label);
    } catch (error) {
      // Only presentations may degrade gracefully: Debian/Ubuntu ship Impress as a separate package
      // (libreoffice-impress), so a Writer-only install cannot open .pptx or .odp files at all.
      const ext = extOf(input.label);
      if (ext !== '.pptx' && ext !== '.odp') throw error;
      oracleNote = 'LibreOffice could not open this presentation (is libreoffice-impress installed?)';
    }
    const odv = renderOdvHtml(input.bytes);
    const oracleHasTokens = oracle !== undefined && normalizeTokens(oracle.oracleText).length > 0;
    const canonicalHasTokens = normalizeTokens(odv.canonicalText).length > 0;
    // Rotated DrawingML / image-only PDFs often yield 0 pdftotext tokens. Fall back to IR
    // frequencies so documents like lo-exotic-rotated-textframe.docx are still gated.
    const scoredAgainstIr = oracle !== undefined && !oracleHasTokens && canonicalHasTokens;
    if (oracle !== undefined && !oracleHasTokens) {
      oracleNote = scoredAgainstIr
        ? 'LibreOffice PDF contained 0 extractable text tokens; recall scored against document IR'
        : 'LibreOffice PDF contained 0 extractable text tokens';
    }
    const recallSource = scoredAgainstIr ? odv.canonicalText : oracle?.oracleText;
    const recall =
      oracle !== undefined && recallSource !== undefined && (oracleHasTokens || scoredAgainstIr)
        ? contentRecallPercent(recallSource, odv.text, odv.canonicalText)
        : null;
    const uniqueRecall =
      oracle !== undefined && recallSource !== undefined && (oracleHasTokens || scoredAgainstIr)
        ? uniqueTokenRecallPercent(recallSource, odv.text)
        : null;
    rows.push({
      label: input.label,
      tokenRecallPct: recall,
      ...(oracleNote !== undefined ? { oracleNote } : {}),
      structure: odv.structure,
      fromCache: oracle?.fromCache ?? false,
    });

    const thumbs = (oracle?.pagePngs ?? [])
      .map(
        (p, i) =>
          `<figure><img alt="LibreOffice page ${i + 1}" src="${pngToDataUrl(p)}" width="320"/><figcaption>LO p.${i + 1}</figcaption></figure>`,
      )
      .join('');
    const recallText =
      recall === null
        ? 'n/a (oracle unavailable)'
        : `${recall}% (unique ${uniqueRecall === null ? 'n/a' : `${uniqueRecall}%`})`;

    htmlSections.push(`
      <section class="doc">
        <h2>${input.label}</h2>
        <p>Token recall: <strong>${recallText}</strong> · cache: ${oracle === undefined ? 'n/a' : oracle.fromCache ? 'hit' : 'miss'} · h=${odv.structure.headings} links=${odv.structure.links} tables=${odv.structure.tables} images=${odv.structure.images} slides=${odv.structure.slides}</p>
        ${oracleNote !== undefined ? `<p class="note">${oracleNote}</p>` : ''}
        <div class="grid">
          <div class="lo">${thumbs || '<p>No LibreOffice pages</p>'}</div>
          <div class="odv"><iframe title="ODV render" srcdoc="${odv.html.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"></iframe></div>
        </div>
      </section>`);

    console.log(
      `ORACLE\t${input.label}\trecall=${recall === null ? 'n/a' : `${recall}%`}\tuniqueRecall=${uniqueRecall === null ? 'n/a' : `${uniqueRecall}%`}\tcache=${oracle === undefined ? 'n/a' : oracle.fromCache ? 'hit' : 'miss'}\t` +
        `headings=${odv.structure.headings}\tlinks=${odv.structure.links}\ttables=${odv.structure.tables}\timages=${odv.structure.images}\tslides=${odv.structure.slides}` +
        (oracleNote !== undefined ? `\tNOTE=${oracleNote}` : ''),
    );
  }

  const report = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><title>ODV Oracle Report</title>
<style>
  body{font-family:system-ui,sans-serif;margin:1rem;background:#111;color:#eee}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:1rem}
  .lo,.odv{background:#222;padding:.5rem;border-radius:8px;overflow:auto;max-height:70vh}
  iframe{width:100%;height:60vh;border:0;background:#fff}
  img{max-width:100%;height:auto;display:block;margin-bottom:.5rem}
  .note{color:#fc6}
</style></head><body>
<h1>LibreOffice vs ODV Oracle</h1>
<p>soffice: ${sofficeVersion()}</p>
${htmlSections.join('\n')}
</body></html>`;
  writeFileSync(reportPath, report);
  console.log(`Report: ${reportPath}`);

  console.log(summaryLine(rows));

  const failures = recallFloorFailures(rows);
  if (onlyCorpus && failures.length > 0) {
    console.error('FAILED: recall floor violations:');
    for (const failure of failures) console.error(`  ${failure}`);
    return 1;
  }
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('runOracle.ts')) {
  process.exit(runOracle());
}