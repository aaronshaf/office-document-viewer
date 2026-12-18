import { createHash } from 'node:crypto';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/**
 * Opt-in SEQUENCE line-role model (?lineRoleModel=seq), end to end and OFFLINE: manifests and weights are served from tiny
 * synthetic fixtures through Playwright routes. Proves that
 *  - the default configuration never requests the sequence model,
 *  - ?lineRoleModel=seq fetches + verifies it, applies it, and the indicator says "sequence model",
 *  - every failure (404, blocked, hash mismatch, corrupt) falls back: to the default learned model when it loads, else to heuristics,
 *  - ?lineRoleModel=0 kills everything, and /status lists the sequence release with honest caveats.
 */

const TRACEMONKEY = '/test-documents/pdfjs-tracemonkey.pdf';
const LABELS = [
  'body', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'list_item', 'caption', 'footnote', 'artifact', 'table_cell',
  'formula', 'other', 'code',
];

/** odv-seq-v1 container whose network outputs `body` for every line (all weights zero, head bias favours class 0). */
function constantBodySeqModel(): Buffer {
  // Any valid feature name list works for the runtime: use real names so assertUsableSeqModel accepts it.
  const names = ['fontSizeRatioToBody', 'heur_body', 'isBold'].sort();
  const d = 4;
  const shapes: [string, number[]][] = [
    ['inp.0.weight', [d, names.length + 2]], ['inp.0.bias', [d]], ['inp.1.weight', [d]], ['inp.1.bias', [d]],
    ['rnn.weight_ih_l0', [3 * d, d]], ['rnn.weight_hh_l0', [3 * d, d]], ['rnn.bias_ih_l0', [3 * d]], ['rnn.bias_hh_l0', [3 * d]],
    ['rnn.weight_ih_l0_reverse', [3 * d, d]], ['rnn.weight_hh_l0_reverse', [3 * d, d]], ['rnn.bias_ih_l0_reverse', [3 * d]], ['rnn.bias_hh_l0_reverse', [3 * d]],
    ['head.0.weight', [2 * d]], ['head.0.bias', [2 * d]], ['head.2.weight', [15, 2 * d]], ['head.2.bias', [15]],
  ];
  const tensors: Record<string, unknown> = {};
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const [k, shape] of shapes) {
    const n = shape.reduce((p, q) => p * q, 1);
    const a = new Float32Array(n);
    if (k === 'head.2.bias') a[0] = 12;
    tensors[k] = { shape, dtype: 'f32', offset, bytes: n * 4 };
    chunks.push(Buffer.from(a.buffer));
    offset += n * 4;
  }
  const manifest = {
    format: 'odv-seq-v1',
    cfg: { arch: 'gru', d, layers: 1, use_text: false },
    nFeat: names.length + 2,
    norm: { featureNames: names, logCols: [], mean: names.map(() => 0), std: names.map(() => 1), missCols: [], chars: [] },
    classes: LABELS,
    tensors,
    meta: { trainedAt: '2026-01-01T00:00:00Z' },
  };
  const m = Buffer.from(JSON.stringify(manifest));
  const head = Buffer.alloc(12);
  head.write('ODVSEQ1\0', 0, 'latin1');
  head.writeUInt32LE(m.length, 8);
  return Buffer.concat([head, m, ...chunks]);
}

/** GBDT fixture that demotes every heading (same as pdf-line-role-model.spec.ts). */
function demoteEverythingGbdt(): Buffer {
  return Buffer.from(JSON.stringify({
    format: 'odv-gbdt-v1', objective: 'multiclass', numClass: LABELS.length, classes: LABELS, featureNames: ['fontSizeRatioToBody'],
    trees: LABELS.map((_l, i) => ({ classIndex: i, split: [], threshold: [], defaultLeft: [], left: [], right: [], leafValue: [i === 0 ? 12 : 0] })),
    meta: { trainedAt: '2026-01-01T00:00:00Z', numTrees: LABELS.length, schemaVersion: 2, hybrid: { version: 1, minProb: Object.fromEntries(LABELS.map((l) => [l, 0.5])), headingOverride: 0.8, headingDemote: 0.8 } },
  }));
}

type SeqMode = 'ok' | 'manifest404' | 'blocked' | 'tampered' | 'corrupt';
interface Served { readonly seq: string[]; readonly gbdt: string[] }

async function serve(context: BrowserContext, seqMode: SeqMode, withGbdt: boolean): Promise<Served> {
  const served: Served = { seq: [], gbdt: [] };
  const seqBytes = seqMode === 'corrupt' ? Buffer.alloc(64) : constantBodySeqModel();
  const seqSha = createHash('sha256').update(seqBytes).digest('hex');
  const seqManifest = { modelVersion: `2026-01-01-${seqSha.slice(0, 8)}`, url: 'line-role-seq-e2e.bin', sha256: seqSha, sizeBytes: seqBytes.length, releaseTag: 'model-line-role-seq-e2e' };
  await context.route('**/models/line-role-seq*', async (route) => {
    const url = route.request().url();
    served.seq.push(url);
    if (seqMode === 'blocked') return route.abort('blockedbyclient');
    if (url.endsWith('line-role-seq.manifest.json')) {
      if (seqMode === 'manifest404') return route.fulfill({ status: 404, body: 'nope' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(seqManifest) });
    }
    const body = seqMode === 'tampered' ? Buffer.concat([seqBytes.subarray(0, seqBytes.length - 1), Buffer.from([0xff])]) : seqBytes;
    return route.fulfill({ status: 200, contentType: 'application/octet-stream', body });
  });
  const gbdt = demoteEverythingGbdt();
  const gsha = createHash('sha256').update(gbdt).digest('hex');
  const gManifest = { modelVersion: `2026-01-01-${gsha.slice(0, 8)}`, url: 'line-role-e2e.json', sha256: gsha, sizeBytes: gbdt.length, schemaVersion: 2, releaseTag: 'model-line-role-e2e' };
  await context.route('**/models/line-role.manifest.json', (route) => {
    served.gbdt.push(route.request().url());
    return withGbdt ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(gManifest) }) : route.fulfill({ status: 404, body: 'nope' });
  });
  await context.route('**/models/line-role-e2e.json', (route) => {
    served.gbdt.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'application/json', body: gbdt });
  });
  return served;
}

async function open(page: Page, query: string): Promise<void> {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto(`/?file=${TRACEMONKEY}${query}`);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
}

async function readerHeadings(page: Page): Promise<number> {
  await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Reader' }).click();
  const stage = page.getByTestId('document-stage');
  await expect(stage).toBeVisible();
  await page.waitForTimeout(500);
  return stage.locator('h1, h2, h3, h4, h5, h6').count();
}

test.describe('sequence line-role model (offline fixture)', () => {
  test('default: the sequence model is never requested and no indicator is shown', async ({ page, context }) => {
    const served = await serve(context, 'ok', false);
    await open(page, '');
    expect(served.seq).toEqual([]);
    await expect(page.getByTestId('line-role-model-indicator')).toHaveCount(0);
  });

  test('?lineRoleModel=seq: fetched, verified, applied, and indicated as "sequence model"', async ({ page, context }) => {
    const served = await serve(context, 'ok', false);
    await open(page, '&lineRoleModel=0');
    const baseline = await readerHeadings(page);
    expect(baseline).toBeGreaterThan(0);
    expect(served.seq).toEqual([]);
    await open(page, '&lineRoleModel=seq');
    expect(served.seq.some((u) => u.endsWith('line-role-seq.manifest.json'))).toBe(true);
    expect(served.seq.some((u) => u.endsWith('line-role-seq-e2e.bin'))).toBe(true);
    const indicator = page.getByTestId('line-role-model-indicator');
    await expect(indicator).toBeAttached();
    await expect(indicator).toHaveAttribute('data-model-kind', 'sequence');
    await expect(indicator).toContainText('sequence model');
    await expect(indicator).toHaveAttribute('title', /model-line-role-seq-e2e/);
    // constant-body network: demotes the headings without a structural cue, keeps keyword / numbered ones
    expect(await readerHeadings(page)).toBeLessThan(baseline);
  });

  for (const mode of ['manifest404', 'blocked', 'tampered', 'corrupt'] as const) {
    test(`fallback (${mode}) without GBDT: opens normally with heuristic headings, indicator says heuristics`, async ({ page, context }) => {
      const served = await serve(context, mode, false);
      await open(page, '&lineRoleModel=seq');
      expect(served.seq.length).toBeGreaterThan(0);
      const indicator = page.getByTestId('line-role-model-indicator');
      await expect(indicator).toHaveAttribute('data-model-kind', 'heuristics');
      await expect(indicator).toContainText('heuristics only');
      expect(await readerHeadings(page)).toBeGreaterThan(0);
    });
  }

  test('fallback (404) with the default model available: the learned GBDT runs instead and the indicator says so', async ({ page, context }) => {
    await serve(context, 'manifest404', true);
    await open(page, '&lineRoleModel=seq');
    const indicator = page.getByTestId('line-role-model-indicator');
    await expect(indicator).toHaveAttribute('data-model-kind', 'gbdt');
    await expect(indicator).toHaveAttribute('data-fallback', 'sequence');
    await expect(indicator).toContainText('learned model');
    await expect(indicator).toContainText('sequence model unavailable');
  });

  test('kill switch ?lineRoleModel=0: no model request of either family', async ({ page, context }) => {
    const served = await serve(context, 'ok', true);
    await open(page, '&lineRoleModel=0');
    expect(served.seq).toEqual([]);
    expect(served.gbdt).toEqual([]);
    await expect(page.getByTestId('line-role-model-indicator')).toHaveCount(0);
  });

  test('/status lists the sequence release with its caveats; ?lineRoleModel=seq runs the live check', async ({ page, context }) => {
    await serve(context, 'ok', true);
    await page.goto('/status?tab=a11y');
    const row = page.getByTestId('line-role-seq-row');
    await expect(row).toBeVisible();
    await expect(page.getByTestId('line-role-seq-badge')).toContainText('Opt-in');
    await expect(page.getByTestId('line-role-seq-metrics')).toContainText('Macro-F1');
    await row.locator('summary').click();
    await expect(page.getByTestId('line-role-seq-release')).toContainText('model-line-role-seq-v1');
    await expect(page.getByTestId('line-role-seq-caveat')).toContainText('reading line text');
    await expect(page.getByTestId('line-role-seq-live')).toContainText('Not loaded on this page');
    await page.goto('/status?tab=a11y&lineRoleModel=seq');
    await expect(page.getByTestId('line-role-seq-live')).toContainText(/Live check passed|Live check failed/);
  });
});
