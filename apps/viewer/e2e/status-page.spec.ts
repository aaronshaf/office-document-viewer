import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const PARITY_REPORT_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '../public/status/parity-report.json',
);

const CHART_FORMAT_KEYS = ['pdf', 'xps', 'odp', 'pptx', 'key', 'odt', 'docx', 'pages'] as const;

function chartFormatKeyFromReport(raw: string): (typeof CHART_FORMAT_KEYS)[number] | null {
  const lower = String(raw ?? '').toLowerCase();
  const key = (lower === 'oxps' ? 'xps' : lower) as (typeof CHART_FORMAT_KEYS)[number];
  return (CHART_FORMAT_KEYS as readonly string[]).includes(key) ? key : null;
}

function parityReportChartFormats(): (typeof CHART_FORMAT_KEYS)[number][] {
  const report = JSON.parse(readFileSync(PARITY_REPORT_PATH, 'utf8')) as {
    documents?: Array<{ format?: string }>;
  };
  const seen = new Set<(typeof CHART_FORMAT_KEYS)[number]>();
  for (const doc of report.documents ?? []) {
    const key = chartFormatKeyFromReport(doc.format ?? '');
    if (key !== null) seen.add(key);
  }
  return [...seen];
}

function expectedChartFormatCount(): number {
  const n = parityReportChartFormats().length;
  expect(n).toBeGreaterThanOrEqual(6);
  expect(n).toBeLessThanOrEqual(8);
  return n;
}

async function urlParams(page: Page): Promise<URLSearchParams> {
  return new URLSearchParams(await page.evaluate(() => window.location.search));
}

async function expectNoSeriousAxe(page: Page, context: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const severe = results.violations.filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  expect(
    severe,
    `axe violations on ${context}: ${severe.map((v) => `${v.id}: ${v.help}`).join('; ')}`,
  ).toEqual([]);
}

async function waitForStatusReady(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Status' })).toBeVisible();
  await expect(page.getByTestId('parity-distribution-chart').getByRole('button')).toHaveCount(
    expectedChartFormatCount(),
  );
}

test.describe('Status dashboard — summary chart, telemetry and URL state', () => {
  test('shows the SSIM distribution chart, glossary tooltips, WASM budgets, and spec conformance without redundant summary cards or a per-document table', async ({
    page,
  }) => {
    const report = JSON.parse(readFileSync(PARITY_REPORT_PATH, 'utf8')) as {
      documents?: unknown[];
    };
    await page.goto('/status');
    await waitForStatusReady(page);

    const panel = page.locator('#panel-visual');
    await expect(panel.getByRole('heading', { name: /External|Dissertation|PDF\.js|Deep-Page/i })).toHaveCount(0);
    await expect(page.getByTestId('external-dissertations-section')).toHaveCount(0);
    await expect(page.getByTestId('external-corpus-stat')).toHaveCount(0);
    await expect(panel.getByRole('group', { name: 'Visual parity summary' })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /Visual Parity/ })).toContainText(
      String(report.documents?.length ?? 0),
    );

    // No 564-row detail table, per-suite table, or suite mosaic strip; only the compact 4-row WASM Budgets table remains.
    await expect(panel.getByRole('group', { name: 'Filter by format' })).toHaveCount(0);
    await expect(panel.locator('table')).toHaveCount(1);
    await expect(panel.getByTestId('spec-facts-conformance')).toBeVisible();
    await expect(panel.getByTestId('spec-facts-suite-strip')).toHaveCount(0);

    // Custom accessible tooltips explain SSIM, LibreOffice, and Poppler (no native OS title popups).
    await expect(page.locator('abbr[title]')).toHaveCount(0);
    const ssimTerm = page.locator('abbr[data-tooltip*="Structural Similarity"]').first();
    const loTerm = page.locator('abbr[data-tooltip*="LibreOffice"]').first();
    const popplerTerm = page.locator('abbr[data-tooltip*="Poppler"]').first();
    await expect(ssimTerm).toBeVisible();
    await expect(loTerm).toBeVisible();
    await expect(popplerTerm).toBeVisible();

    // Hover opens a styled floating role="tooltip" clamped inside the viewport; Escape dismisses it.
    await ssimTerm.hover();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('Structural Similarity');
    const box = await tooltip.boundingBox();
    const vp = page.viewportSize();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual((vp?.width ?? 1280) + 1);
    await page.keyboard.press('Escape');
    await expect(tooltip).toHaveCount(0);

    // Keyboard focus reveals the tooltip immediately and links it via aria-describedby.
    await loTerm.focus();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('LibreOffice');
    const describedBy = await loTerm.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    await expect(tooltip).toHaveAttribute('id', describedBy!);
    await page.keyboard.press('Escape');
    await expect(tooltip).toHaveCount(0);
  });

  test('summary distribution chart shows every report format with per-doc ticks, updates URL, and survives reload', async ({
    page,
  }) => {
    await page.goto('/status');
    await waitForStatusReady(page);

    const chart = page.getByTestId('parity-distribution-chart');
    await expect(chart).toBeVisible();
    const reportFormats = parityReportChartFormats();
    await expect(chart.getByRole('button')).toHaveCount(reportFormats.length);
    expect(await chart.locator('svg rect').count()).toBeGreaterThanOrEqual(reportFormats.length * 10);
    for (const fmt of reportFormats) {
      await expect(chart.getByRole('button', { name: new RegExp(`Filter distribution: ${fmt.toUpperCase()}`) })).toBeVisible();
    }

    const pdfTrack = chart.getByRole('button', { name: /Filter distribution: PDF/ });
    await pdfTrack.click();
    await expect.poll(async () => (await urlParams(page)).get('format')).toBe('pdf');
    await expect(pdfTrack).toHaveAttribute('aria-pressed', 'true');
    await expect(chart).toContainText('142/142 exact pages');

    await page.reload();
    await waitForStatusReady(page);
    expect((await urlParams(page)).get('format')).toBe('pdf');
    await expect(pdfTrack).toHaveAttribute('aria-pressed', 'true');

    // Clicking the active format track clears back to all documents.
    await pdfTrack.click();
    await expect.poll(async () => (await urlParams(page)).get('format')).toBeNull();
    await expect(pdfTrack).toHaveAttribute('aria-pressed', 'false');
  });

  test('PDF Accessibility tab shows a 5-metric distribution chart (no per-document table) with tab=a11y in URL', async ({
    page,
    context,
  }) => {
    // No model is deployed in the preview build: the live probe fails and the badge must say so.
    await context.route('**/models/line-role*.json', (route) => route.fulfill({ status: 404, body: 'none' }));
    await page.goto('/status');
    await waitForStatusReady(page);

    await page.getByRole('tab', { name: /PDF Accessibility/ }).click();
    await expect.poll(async () => (await urlParams(page)).get('tab')).toBe('a11y');

    const panel = page.locator('#panel-a11y');
    const chart = panel.getByTestId('a11y-distribution-chart');
    await expect(chart).toBeVisible();
    await expect(chart.getByRole('button')).toHaveCount(6);
    await expect(chart.getByRole('button', { name: /Body Recall/ })).toBeVisible();
    await expect(chart.getByRole('button', { name: /Reading Order/ })).toBeVisible();
    await expect(panel.getByTestId('real-pdf-a11y-card')).toBeVisible();
    await expect(panel.getByTestId('line-role-model-card')).toBeVisible();
    await expect(panel.getByTestId('line-role-model-badge')).toContainText(/Not in use|heuristics active/i);
    // The per-class table, hybrid line and release live in a collapsed "Details" disclosure.
    const details = panel.getByTestId('line-role-model-details');
    await expect(details.getByRole('table')).toBeHidden();
    await details.locator('summary').click();
    const lineRoleTable = details.getByRole('table');
    await expect(lineRoleTable).toBeVisible();
    // Label, n, Model F1, Heuristic F1, Hybrid F1, Δ
    await expect(lineRoleTable.getByRole('columnheader')).toHaveCount(6);
    await expect(panel.getByTestId('line-role-model-hybrid')).toBeVisible();
  });

  test('Accessibility tab layout screenshots (desktop and 390px mobile)', async ({ page }, testInfo) => {
    await page.goto('/status?tab=a11y');
    await expect(page.getByRole('heading', { name: 'Status' })).toBeVisible();
    await expect(page.getByTestId('line-role-model-card')).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 900 });
    const desktop = testInfo.outputPath('status-a11y-desktop.png');
    await page.locator('#panel-a11y').screenshot({ path: desktop });
    await testInfo.attach('status-a11y-desktop', { path: desktop, contentType: 'image/png' });

    await page.setViewportSize({ width: 390, height: 844 });
    const mobile = testInfo.outputPath('status-a11y-mobile-390.png');
    await page.locator('#panel-a11y').screenshot({ path: mobile });
    await testInfo.attach('status-a11y-mobile-390', { path: mobile, contentType: 'image/png' });
  });

  test('has zero serious or critical axe violations', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusReady(page);
    await expectNoSeriousAxe(page, '/status');
  });

  test('Accessibility tab has zero serious or critical axe violations', async ({ page }) => {
    await page.goto('/status?tab=a11y');
    await expect(page.getByTestId('line-role-model-card')).toBeVisible();
    await expectNoSeriousAxe(page, '/status?tab=a11y');
  });
});
