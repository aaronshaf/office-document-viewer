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
  test('loads one unified list of 564 documents sorted by SSIM ascending with 3-decimal scores and glossary tooltips', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    const rows = page.locator('#panel-visual table').first().locator('tbody tr');
    await expect(rows).toHaveCount(564);

    const scoreTexts = await rows.evaluateAll((trs) =>
      trs.map((tr) => tr.querySelectorAll('td')[3]?.textContent?.trim() ?? ''),
    );
    const parsedScores: number[] = [];
    for (const raw of scoreTexts) {
      if (raw === '—' || raw === '') continue;
      expect(raw, `SSIM score "${raw}" must use 3 decimal places`).toMatch(/^\d\.\d{3}$/);
      parsedScores.push(Number.parseFloat(raw));
    }
    expect(parsedScores.length).toBeGreaterThanOrEqual(555);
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

    // One unified document listing + the two engineering telemetry tables (WASM budgets, Spec Facts).
    await expect(page.locator('#panel-visual table')).toHaveCount(3);
  });

  test('documents are not split into corpus-source sections and the summary bar has three cards', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    const panel = page.locator('#panel-visual');
    await expect(panel.getByRole('heading', { name: /External|Dissertation|PDF\.js|Deep-Page/i })).toHaveCount(0);
    await expect(page.getByTestId('external-dissertations-section')).toHaveCount(0);
    await expect(page.getByTestId('external-corpus-stat')).toHaveCount(0);
    await expect(panel.getByRole('group', { name: 'Visual parity summary' }).locator('> div')).toHaveCount(3);
    await expect(page.getByRole('tab', { name: /Visual Parity/ })).toContainText('564');

    // Format filter bar shows counts across the whole unified list.
    const filters = panel.getByRole('group', { name: 'Filter by format' });
    await expect(filters.getByRole('button', { name: /^All\s*564$/ })).toBeVisible();
    await expect(filters.getByRole('button', { name: /^DOCX\s*109$/ })).toBeVisible();
    await expect(filters.getByRole('button', { name: /^ODT\s*104$/ })).toBeVisible();
    await expect(filters.getByRole('button', { name: /^PDF\s*142$/ })).toBeVisible();
    await expect(filters.getByRole('button', { name: /^PPTX\s*105$/ })).toBeVisible();
    await expect(filters.getByRole('button', { name: /^ODP\s*104$/ })).toBeVisible();
  });

  test('only demo documents are links; measured-only rows are plain text; flagship rows show inline deep-page samples', async ({
    page,
  }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    const rows = page.locator('#panel-visual table').first().locator('tbody tr');
    const linkedRows = rows.filter({ has: page.getByRole('link') });
    await expect(linkedRows).toHaveCount(32);
    await expect(rows.filter({ hasNot: page.getByRole('link') })).toHaveCount(532);

    const hart = rows.filter({ hasText: 'Jurisprudence Thesis (77 Footnotes)' });
    await expect(hart.getByText('p1 · p15 · p30')).toBeVisible();
  });

  test('DOCX filter updates URL, filters rows, and survives reload', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    await page.getByRole('button', { name: /^DOCX/ }).click();
    await expect.poll(async () => (await urlParams(page)).get('format')).toBe('docx');

    const rows = page.locator('#panel-visual table').first().locator('tbody tr');
    await expect(rows).toHaveCount(109);
    await expect(rows.first()).toContainText('DOCX');

    await page.reload();
    await waitForStatusTable(page);
    expect((await urlParams(page)).get('format')).toBe('docx');
    await expect(page.locator('#panel-visual table').first().locator('tbody tr')).toHaveCount(109);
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

    // The lowest-SSIM rows are measured-only theses (plain text), so pick the first linkable row.
    const firstDoc = page
      .locator('#panel-visual table')
      .first()
      .locator('tbody tr')
      .filter({ has: page.getByRole('link') })
      .first()
      .getByRole('link')
      .first();
    await firstDoc.click();

    const params = await urlParams(page);
    expect(params.get('file')).toMatch(/^\/test-documents\//);
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
  });

  test('summary distribution chart shows all 5 formats with per-doc ticks and toggles format filter', async ({
    page,
  }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    const chart = page.getByTestId('parity-distribution-chart');
    await expect(chart).toBeVisible();
    await expect(chart.getByRole('button')).toHaveCount(5);
    expect(await chart.locator('svg rect').count()).toBeGreaterThanOrEqual(555);

    const pdfTrack = chart.getByRole('button', { name: /Filter distribution: PDF/ });
    await pdfTrack.click();
    await expect.poll(async () => (await urlParams(page)).get('format')).toBe('pdf');
    await expect(pdfTrack).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#panel-visual table').first().locator('tbody tr')).toHaveCount(142);

    // Clicking the active format track clears back to all documents.
    await pdfTrack.click();
    await expect.poll(async () => (await urlParams(page)).get('format')).toBeNull();
    await expect(page.locator('#panel-visual table').first().locator('tbody tr')).toHaveCount(564);
  });

  test('has zero serious or critical axe violations', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);
    await expectNoSeriousAxe(page, '/status');
  });
});