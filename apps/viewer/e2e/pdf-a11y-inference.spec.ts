import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Accessibility inference end-to-end: inferred figure landmarks, Reader code blocks, form-control
 * labels and the Inspector provenance readout (`data-testid="pdf-a11y-inference"`).
 */

const STAGE = '[data-testid="document-stage"]';
const TRACEMONKEY = '/test-documents/pdfjs-tracemonkey.pdf';
const IRS_1040 = '/test-documents/irs-form-1040.pdf';

async function openPdf(page: Page, file: string): Promise<Locator> {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto(`/?file=${file}`);
  const stage = page.getByTestId('document-stage');
  await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  return stage;
}

async function expectNoSeriousAxe(page: Page, context: string, exclude?: string): Promise<void> {
  let builder = new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .disableRules(['scrollable-region-focusable']);
  if (exclude !== undefined) {
    builder = builder.exclude(exclude);
  }
  const results = await builder.analyze();
  const severe = results.violations.filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  expect(
    severe,
    `axe violations on ${context}: ${severe.map((v) => `${v.id}: ${v.help}`).join('; ')}`,
  ).toEqual([]);
}

test.describe('PDF accessibility inference', () => {
  test('tracemonkey: inferred figures, Reader code blocks and Inspector provenance', async ({ page }) => {
    const stage = await openPdf(page, TRACEMONKEY);

    // Pages mode: zero-ink, named figure landmarks over the inferred graphics.
    const figures = stage.locator('figure.odv-pdf-inferred-figure[data-a11y-source="inferred"]');
    await expect(figures.first()).toBeAttached();
    expect(await figures.count()).toBeGreaterThan(0);
    await expect(figures.first()).toHaveAttribute('role', 'figure');
    await expect(figures.first()).toHaveAttribute('aria-label', /^Inferred /);

    // Inspector: provenance readout names the inference source and the multi-column / figure counts.
    await page.getByTestId('inspector-trigger').click();
    const readout = page.locator('[data-testid="pdf-properties"] [data-testid="pdf-a11y-inference"]');
    await expect(readout).toBeVisible();
    await expect(readout).toContainText('Inferred from layout');
    await expect(readout).toContainText(/\d+ multi-col page\(s\)/);
    await expect(readout).toContainText(/\d+ figure\(s\)/);

    // Reader mode: inferred code becomes <pre><code>, and figures become visible captions.
    const layout = page.getByRole('group', { name: 'Layout' });
    await layout.getByRole('button', { name: 'Reader' }).click();
    await expect(layout.getByRole('button', { name: 'Reader' })).toHaveAttribute('aria-pressed', 'true');
    const codeBlocks = stage.locator('pre.odv-code-block[data-a11y-source="inferred"] > code');
    await expect(codeBlocks.first()).toBeAttached();
    expect(await codeBlocks.count()).toBeGreaterThan(0);
    await expect(stage.locator('figure.odv-pdf-reflow-figure').first()).toBeVisible();

    await expectNoSeriousAxe(page, 'pdfjs-tracemonkey.pdf (Reader + Inspector)');
  });

  test('irs-form-1040: inferred form labels and hybrid Inspector provenance', async ({ page }) => {
    const stage = await openPdf(page, IRS_1040);

    // Form controls without author /TU expose their spatially inferred names, tagged as inferred.
    const controls = stage.locator('[data-field-editable="true"][data-a11y-source="inferred"]');
    await expect(controls.first()).toBeAttached();
    expect(await controls.count()).toBeGreaterThan(100);
    const firstLine = stage.locator('input[data-field-name="topmostSubform[0].Page1[0].f1_01[0]"]');
    const firstLabel = await firstLine.getAttribute('aria-label');
    expect(firstLabel).toBeTruthy();
    expect(firstLabel!.length).toBeGreaterThan(10);
    expect(firstLabel).toMatch(/tax year|Jan/i);
    await expect(firstLine).toHaveAttribute('data-a11y-source', 'inferred');

    // Inspector: hybrid provenance (tagged PDF plus inferred form labels).
    await page.getByTestId('inspector-trigger').click();
    const readout = page.locator('[data-testid="pdf-properties"] [data-testid="pdf-a11y-inference"]');
    await expect(readout).toBeVisible();
    await expect(readout).toContainText('Hybrid (tagged + inferred)');
    await expect(readout).toContainText(/\d+ form label\(s\)/);

    await expectNoSeriousAxe(page, 'irs-form-1040.pdf shell', STAGE);
  });
});
