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

async function waitForStatusTable(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Status' })).toBeVisible();
  await expect(page.locator('table tbody tr').first()).not.toContainText('Loading report');
}

test.describe('Status dashboard — URL state and parity table', () => {
  test('loads 32 documents sorted by SSIM ascending with 3-decimal scores and glossary tooltips', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    const rows = page.locator('#panel-visual table').first().locator('tbody tr');
    await expect(rows).toHaveCount(32);

    const scoreTexts = await rows.evaluateAll((trs) =>
      trs.map((tr) => tr.querySelectorAll('td')[3]?.textContent?.trim() ?? ''),
    );
    const parsedScores: number[] = [];
    for (const raw of scoreTexts) {
      if (raw === '—' || raw === '') continue;
      expect(raw, `SSIM score "${raw}" must use 3 decimal places`).toMatch(/^\d\.\d{3}$/);
      parsedScores.push(Number.parseFloat(raw));
    }
    expect(parsedScores.length).toBeGreaterThanOrEqual(30);
    for (let i = 1; i < parsedScores.length; i += 1) {
      expect(parsedScores[i]!).toBeGreaterThanOrEqual(parsedScores[i - 1]!);
    }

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

    // Expanded telemetry tables (Documents, External 100-thesis corpus, PDF.js categories, deep-page samples, WASM budgets, Spec Facts suites) are rendered.
    await expect(page.locator('#panel-visual table')).toHaveCount(6);
    await expect(page.getByTestId('external-dissertations-section')).toBeVisible();
    await expect(page.getByTestId('external-corpus-stat')).toContainText('100 / 100');
  });

  test('DOCX filter updates URL, filters rows, and survives reload', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    await page.getByRole('button', { name: /^DOCX/ }).click();
    await expect.poll(async () => (await urlParams(page)).get('format')).toBe('docx');

    const rows = page.locator('#panel-visual table').first().locator('tbody tr');
    await expect(rows).toHaveCount(9);
    await expect(rows.first()).toContainText('DOCX');

    await page.reload();
    await waitForStatusTable(page);
    expect((await urlParams(page)).get('format')).toBe('docx');
    await expect(page.locator('#panel-visual table').first().locator('tbody tr')).toHaveCount(9);
  });

  test('SSIM column toggles dir and Document sets sort=title', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    const ssimBtn = page.locator('#panel-visual').getByRole('button', { name: /^SSIM/ });
    await ssimBtn.click();
    await expect.poll(async () => (await urlParams(page)).get('dir')).toBe('desc');
    const firstDesc = await page.locator('#panel-visual tbody tr').first().innerText();

    await ssimBtn.click();
    await expect.poll(async () => (await urlParams(page)).get('dir')).toBeNull();
    const firstAscAgain = await page.locator('#panel-visual tbody tr').first().innerText();
    expect(firstAscAgain).not.toEqual(firstDesc);

    await page.locator('#panel-visual').getByRole('button', { name: /^Document/ }).click();
    await expect.poll(async () => (await urlParams(page)).get('sort')).toBe('title');
    await expect.poll(async () => (await urlParams(page)).get('dir')).toBe('asc');
  });

  test('PDF Accessibility tab shows 12-doc table with tab=a11y in URL', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    await page.getByRole('tab', { name: /PDF Accessibility/ }).click();
    await expect.poll(async () => (await urlParams(page)).get('tab')).toBe('a11y');

    const rows = page.locator('#panel-a11y tbody tr');
    await expect(rows).toHaveCount(12);
    await expect(page.getByRole('columnheader', { name: /Body Recall/ })).toBeVisible();
  });

  test('document link navigates to viewer with ?file= in the SPA', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    const firstDoc = page.locator('#panel-visual tbody tr').first().getByRole('link').first();
    await firstDoc.click();

    const params = await urlParams(page);
    expect(params.get('file')).toMatch(/^\/test-documents\//);
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
  });

  test('has zero serious or critical axe violations', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);
    await expectNoSeriousAxe(page, '/status');
  });
});