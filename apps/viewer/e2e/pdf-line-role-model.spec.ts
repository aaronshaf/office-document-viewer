import { createHash } from 'node:crypto';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/**
 * Learned line-role model, end to end and OFFLINE: the manifest and weights are served from a tiny synthetic
 * model fixture through Playwright routes (no network, no release download). Proves that
 *  - the viewer loads + verifies the model and applies it (indicator + changed heading structure),
 *  - every failure mode (404, blocked, hash mismatch, kill switch) falls back to the pure heuristics,
 *  - /status reports the live state.
 */

const TRACEMONKEY = '/test-documents/pdfjs-tracemonkey.pdf';
const LABELS = [
  'body', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'list_item', 'caption', 'footnote', 'artifact', 'table_cell',
  'formula', 'other', 'code',
];

/** Constant-output model: every line is `body` with probability ~1, so every heuristic heading is demoted. */
function demoteEverythingModel(): Buffer {
  return Buffer.from(
    JSON.stringify({
      format: 'odv-gbdt-v1',
      objective: 'multiclass',
      numClass: LABELS.length,
      classes: LABELS,
      featureNames: ['fontSizeRatioToBody'],
      trees: LABELS.map((_l, i) => ({
        classIndex: i,
        split: [],
        threshold: [],
        defaultLeft: [],
        left: [],
        right: [],
        leafValue: [i === 0 ? 12 : 0],
      })),
      meta: {
        trainedAt: '2026-01-01T00:00:00Z',
        numTrees: LABELS.length,
        schemaVersion: 2,
        hybrid: {
          version: 1,
          minProb: Object.fromEntries(LABELS.map((l) => [l, 0.5])),
          headingOverride: 0.8,
          headingDemote: 0.8,
        },
      },
    }),
  );
}

interface Served {
  readonly requests: string[];
}

async function serveModel(
  context: BrowserContext,
  mode: 'ok' | 'manifest404' | 'blocked' | 'tampered',
): Promise<Served> {
  const bytes = demoteEverythingModel();
  const sha = createHash('sha256').update(bytes).digest('hex');
  const manifest = {
    modelVersion: `2026-01-01-${sha.slice(0, 8)}`,
    url: 'line-role-e2e.json',
    sha256: sha,
    sizeBytes: bytes.length,
    schemaVersion: 2,
    releaseTag: 'model-line-role-e2e',
  };
  const served: Served = { requests: [] };
  await context.route('**/models/line-role*.json', async (route) => {
    const url = route.request().url();
    served.requests.push(url);
    if (mode === 'blocked') return route.abort('blockedbyclient');
    if (url.endsWith('line-role.manifest.json')) {
      if (mode === 'manifest404') return route.fulfill({ status: 404, body: 'nope' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(manifest) });
    }
    const body = mode === 'tampered' ? Buffer.from(bytes.toString().replace('2026-01-01', '2026-01-02')) : bytes;
    return route.fulfill({ status: 200, contentType: 'application/json', body });
  });
  return served;
}

async function openTracemonkey(page: Page, query = ''): Promise<void> {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto(`/?file=${TRACEMONKEY}${query}`);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
}

async function readerHeadingCount(page: Page): Promise<number> {
  await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Reader' }).click();
  const stage = page.getByTestId('document-stage');
  await expect(stage).toBeVisible();
  await page.waitForTimeout(500);
  return stage.locator('h1, h2, h3, h4, h5, h6').count();
}

test.describe('line-role model (offline fixture)', () => {
  test('baseline (kill switch ?lineRoleModel=0): no model request, heuristic headings present', async ({ page, context }) => {
    const served = await serveModel(context, 'ok');
    await openTracemonkey(page, '&lineRoleModel=0');
    expect(served.requests).toEqual([]);
    await expect(page.getByTestId('line-role-model-indicator')).toHaveCount(0);
    expect(await readerHeadingCount(page)).toBeGreaterThan(0);
  });

  test('model path: verified model is fetched, applied, and indicated (hidden marker)', async ({ page, context }) => {
    const served = await serveModel(context, 'ok');
    await openTracemonkey(page);
    expect(served.requests.some((u) => u.endsWith('line-role.manifest.json'))).toBe(true);
    expect(served.requests.some((u) => u.endsWith('line-role-e2e.json'))).toBe(true);
    const indicator = page.getByTestId('line-role-model-indicator');
    await expect(indicator).toBeAttached();
    await expect(indicator).toContainText('learned model');
    await expect(indicator).toHaveAttribute('title', /model-line-role-e2e/);
    // The fixture model demotes every heading, so the structure differs from the heuristic baseline.
    expect(await readerHeadingCount(page)).toBe(0);
  });

  for (const mode of ['manifest404', 'blocked', 'tampered'] as const) {
    test(`fallback (${mode}): document still opens with heuristic headings and no indicator`, async ({ page, context }) => {
      const served = await serveModel(context, mode);
      await openTracemonkey(page);
      expect(served.requests.length).toBeGreaterThan(0);
      await expect(page.getByTestId('line-role-model-indicator')).toHaveCount(0);
      expect(await readerHeadingCount(page)).toBeGreaterThan(0);
    });
  }

  test('/status live check: active with release tag, and unavailable when blocked', async ({ page, context }) => {
    await serveModel(context, 'ok');
    await page.goto('/status?tab=a11y');
    const card = page.getByTestId('line-role-model-card');
    await expect(card).toBeVisible();
    await expect(page.getByTestId('line-role-model-live')).toContainText('model-line-role-e2e');
    await expect(page.getByTestId('line-role-model-badge')).toContainText(/Active in/i);
    await expect(page.getByTestId('line-role-model-caveat')).toContainText('not significantly better');
  });

  test('/status live check falls back to inactive when the model is blocked', async ({ page, context }) => {
    await serveModel(context, 'blocked');
    await page.goto('/status?tab=a11y');
    await expect(page.getByTestId('line-role-model-live')).toContainText(/Live check failed/i);
    await expect(page.getByTestId('line-role-model-badge')).toContainText(/Not in use/i);
  });
});
