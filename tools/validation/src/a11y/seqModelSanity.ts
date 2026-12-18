/**
 * In-product sanity check of the opt-in sequence line-role model on real PDFs (the viewer's own parse path:
 * `parseDocument` -> `applyPdfA11yInference` with the models registered like the viewer's loader does).
 *
 *   bun tools/validation/src/a11y/seqModelSanity.ts [pdf ...]   (default: apps/viewer/public/test-documents/*.pdf)
 *   env ODV_SEQ_MODEL=<line-role-seq-*.bin> (default: the cached release asset), ODV_LINE_ROLE_MODEL=<gbdt json>
 *
 * For each document it prints heading counts for heuristics / GBDT (default) / sequence, the headings the sequence model
 * demoted (so a human can see whether a REAL section heading was lost), re-levelled ones, scoring time, and a JSON line.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../../../..');
const core = (await import(join(ROOT, 'packages/core/src/index.ts'))) as typeof import('@office-document-viewer/core');
const a11y = (await import(join(ROOT, 'packages/pdf-a11y/src/index.ts'))) as typeof import('@office-document-viewer/pdf-a11y');

const cacheDir = join(ROOT, 'tools/validation/.cache/models');
const seqPath = process.env['ODV_SEQ_MODEL'] ?? join(cacheDir, readdirSync(cacheDir).find((f) => /^line-role-seq-.*\.bin$/.test(f)) ?? 'missing.bin');
const gbdtPath = process.env['ODV_LINE_ROLE_MODEL'] ?? join(cacheDir, 'line-role-2026-12-18-e31a023c.json');
const { manifest, weights } = a11y.parseSeqContainer(new Uint8Array(readFileSync(seqPath)));
const seqUsable = a11y.assertUsableSeqModel(a11y.loadSeqModel(manifest, weights));
const gbdtUsable = existsSync(gbdtPath) ? a11y.assertUsableLineRoleModel(a11y.loadGbdtModel(JSON.parse(readFileSync(gbdtPath, 'utf8')))) : null;
const info = { modelVersion: 'bench', releaseTag: 'bench', sha256: '0'.repeat(64) };

type Heading = { level: number; text: string };
function textOf(node: unknown): string {
  if (node === null || typeof node !== 'object') return '';
  const n = node as { text?: unknown; children?: unknown[] };
  return (typeof n.text === 'string' ? n.text : '') + (n.children ?? []).map(textOf).join('');
}
function headingsOf(ir: unknown): Heading[] {
  const out: Heading[] = [];
  const doc = ir as { pages?: { blocks?: { kind: string; headingLevel?: number; children?: unknown[] }[] }[] };
  for (const p of doc.pages ?? []) {
    for (const b of p.blocks ?? []) {
      if (b.kind !== 'paragraph' || b.headingLevel === undefined) continue;
      out.push({ level: b.headingLevel, text: (b.children ?? []).map(textOf).join('').replace(/\s+/g, ' ').trim() });
    }
  }
  return out;
}

function run(bytes: Uint8Array, mode: 'heuristic' | 'gbdt' | 'seq') {
  core.setPdfLineRoleModel(mode !== 'heuristic' && gbdtUsable !== null ? gbdtUsable : null, mode !== 'heuristic' ? info : undefined);
  core.setPdfSeqLineRoleModel(mode === 'seq' ? seqUsable : null, mode === 'seq' ? info : undefined);
  const t0 = performance.now();
  const ir = core.parseDocument(bytes);
  const ms = performance.now() - t0;
  const summary = (ir as { a11yInference?: { lineRoleModel?: { kind?: string; scoringMs: number; fellBackFromSequence?: string } } }).a11yInference?.lineRoleModel;
  return { headings: headingsOf(ir), ms, summary };
}

const dir = join(ROOT, 'apps/viewer/public/test-documents');
const files = process.argv.slice(2).length > 0 ? process.argv.slice(2) : readdirSync(dir).filter((f) => f.endsWith('.pdf')).map((f) => join(dir, f));
const rows: unknown[] = [];
for (const f of files) {
  const bytes = new Uint8Array(readFileSync(f));
  const h = run(bytes, 'heuristic');
  const g = run(bytes, 'gbdt');
  const s = run(bytes, 'seq');
  const norm = (t: string) => t.toLowerCase();
  const sSet = new Map<string, number>();
  s.headings.forEach((x) => sSet.set(norm(x.text), x.level));
  const demoted = h.headings.filter((x) => !sSet.has(norm(x.text)));
  const relevel = h.headings.filter((x) => sSet.has(norm(x.text)) && sSet.get(norm(x.text)) !== x.level).map((x) => `${x.text} h${x.level}->h${sSet.get(norm(x.text))}`);
  const name = f.split('/').pop()!;
  console.log(`\n== ${name}: headings heuristic=${h.headings.length} gbdt=${g.headings.length} seq=${s.headings.length} (seq kind=${s.summary?.kind ?? 'none'}${s.summary?.fellBackFromSequence ? ' FELLBACK ' + s.summary.fellBackFromSequence : ''}, scoring ${s.summary?.scoringMs ?? '-'} ms)`);
  if (demoted.length > 0) console.log(`   demoted by seq (${demoted.length}): ${demoted.map((x) => `h${x.level} "${x.text.slice(0, 60)}"`).join(' | ')}`);
  if (relevel.length > 0) console.log(`   re-levelled by seq (${relevel.length}): ${relevel.slice(0, 12).join(' | ')}${relevel.length > 12 ? ' …' : ''}`);
  rows.push({ name, heuristic: h.headings.length, gbdt: g.headings.length, seq: s.headings.length, demoted: demoted.length, relevelled: relevel.length, scoringMs: s.summary?.scoringMs ?? null, kind: s.summary?.kind ?? null });
}
console.log(`\nODV_SEQ_SANITY_JSON=${JSON.stringify(rows)}`);
