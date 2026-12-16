import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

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
  await expect(page.getByTestId('parity-distribution-chart').getByRole('button')).toHaveCount(6);
}

test.describe('Status dashboard — summary chart, telemetry and URL state', () => {
  test('shows three summary cards, glossary tooltips, and the 6-format distribution chart without a per-document table', async ({
    page,
  }) => {
    await page.goto('/status');
    await waitForStatusReady(page);

    const panel = page.locator('#panel-visual');
    await expect(panel.getByRole('heading', { name: /External|Dissertation|PDF\.js|Deep-Page/i })).toHaveCount(0);
    await expect(page.getByTestId('external-dissertations-section')).toHaveCount(0);
    await expect(page.getByTestId('external-corpus-stat')).toHaveCount(0);
    await expect(panel.getByRole('group', { name: 'Visual parity summary' }).locator('> div')).toHaveCount(3);
    await expect(page.getByRole('tab', { name: /Visual Parity/ })).toContainText('664');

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

  test('summary distribution chart shows all 6 formats with per-doc ticks, updates URL, and survives reload', async ({
    page,
  }) => {
    await page.goto('/status');
    await waitForStatusReady(page);

    const chart = page.getByTestId('parity-distribution-chart');
    await expect(chart).toBeVisible();
    await expect(chart.getByRole('button')).toHaveCount(6);
    expect(await chart.locator('svg rect').count()).toBeGreaterThanOrEqual(655);
    await expect(chart.getByRole('button', { name: /Filter distribution: PAGES/ })).toBeVisible();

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
  }) => {
    await page.goto('/status');
    await waitForStatusReady(page);

    await page.getByRole('tab', { name: /PDF Accessibility/ }).click();
    await expect.poll(async () => (await urlParams(page)).get('tab')).toBe('a11y');

    const panel = page.locator('#panel-a11y');
    const chart = panel.getByTestId('a11y-distribution-chart');
    await expect(chart).toBeVisible();
    await expect(chart.getByRole('button')).toHaveCount(5);
    await expect(chart.getByRole('button', { name: /Body Recall/ })).toBeVisible();
    await expect(chart.getByRole('button', { name: /Reading Order/ })).toBeVisible();
    await expect(panel.getByRole('table')).toHaveCount(0);
    await expect(panel.getByRole('columnheader')).toHaveCount(0);
    await expect(panel.getByTestId('real-pdf-a11y-card')).toBeVisible();
  });

  test('has zero serious or critical axe violations', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusReady(page);
    await expectNoSeriousAxe(page, '/status');
  });
});
