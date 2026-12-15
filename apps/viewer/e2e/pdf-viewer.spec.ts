import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/** Native PDF viewing: open the showcase sample and exercise integrity, navigation, outline, Reflow and Inspector. */

const STAGE = '[data-testid="document-stage"]';
const SAMPLE = '/samples/iso-32000-pdf-showcase.pdf';

async function openShowcase(page: Page) {
  await page.goto(`/?file=${SAMPLE}`);
  const stage = page.getByTestId('document-stage');
  await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  return stage;
}

test.describe('PDF showcase', () => {
  test('opens with verified integrity, three pages and readable text', async ({ page }) => {
    const stage = await openShowcase(page);
    await expect(page.getByRole('button', { name: 'Inspector', exact: true })).toHaveAttribute(
      'data-integrity-grade',
      'verified',
    );
    await expect(stage.locator('#odv-pdf-page-1')).toBeAttached();
    await expect(stage.locator('#odv-pdf-page-3')).toBeAttached();
    await expect(stage).toContainText('Document Structure');
    await expect(page.getByText('Page 1 of 3', { exact: true })).toBeVisible();
  });

  test('Outline lists bookmarks and jumps to the target page', async ({ page }) => {
    const stage = await openShowcase(page);
    const outline = page.getByRole('complementary', { name: 'Document outline' });
    await expect(outline.getByRole('button', { name: '1. Document Structure' })).toBeVisible();
    await expect(outline.getByRole('button', { name: '1.2 Navigation' })).toBeVisible();
    await expect(outline.getByRole('button', { name: '2. Vector Graphics' })).toBeVisible();

    await outline.getByRole('button', { name: '3. Interactive Forms' }).click();
    await expect(page.getByText(/Page 3 of 3/)).toBeVisible({ timeout: 10_000 });
    await expect(stage.locator('#odv-pdf-page-3')).toBeInViewport();
  });

  test('Reflow mode shows the extracted text and can return to Page-Sheet', async ({ page }) => {
    const stage = await openShowcase(page);
    const layout = page.getByRole('group', { name: 'Layout' });
    await layout.getByRole('button', { name: 'Reflow' }).click();
    await expect(layout.getByRole('button', { name: 'Reflow' })).toHaveAttribute('aria-pressed', 'true');
    await expect(stage).toContainText('Vector Graphics');
    await layout.getByRole('button', { name: 'Page-Sheet' }).click();
    await expect(layout.getByRole('button', { name: 'Page-Sheet' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(stage.locator('#odv-pdf-page-1')).toBeAttached();
  });

  test('Inspector reports PDF metadata and telemetry', async ({
    page,
  }) => {
    await openShowcase(page);
    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    await expect(page.getByTestId('integrity-badge')).toBeVisible();

    await expect(page.getByText('PDF 1.7 · fixed-page')).toBeVisible();
    const telemetry = page.getByTestId('academic-telemetry');
    for (const label of ['Pages', 'Words', 'Images', 'Vector Paths', 'Annotations', 'Fonts']) {
      await expect(telemetry.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(telemetry.locator('div', { hasText: /^Pages3$/ })).toBeVisible();
    await expect(page.getByTestId('pdf-properties')).toContainText('Tagged PDF');
    await expect(page.getByTestId('pdf-properties')).toContainText('Linearized');
    await expect(page.getByText('ISO 32000 PDF Showcase').first()).toBeVisible();
  });

  test('has no critical or serious axe violations', async ({ page }) => {
    await openShowcase(page);
    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    await expect(page.getByTestId('integrity-badge')).toBeVisible();
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
    );
    const shell = await new AxeBuilder({ page })
      .disableRules(['scrollable-region-focusable'])
      .exclude(STAGE)
      .analyze();
    const doc = await new AxeBuilder({ page })
      .include(STAGE)
      .disableRules(['color-contrast', 'scrollable-region-focusable'])
      .analyze();
    const bad = [...shell.violations, ...doc.violations].filter(
      (v) => v.impact === 'critical' || v.impact === 'serious',
    );
    expect(bad.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) }))).toEqual([]);
  });

  test('opens real-world open-license demo PDFs cleanly (RFC 9457, arXiv, Form W-9, PDF 2.0)', async ({ page }) => {
    const cases: ReadonlyArray<{ path: string; text: string; pages: number; grade: string }> = [
      { path: '/test-documents/rfc9457-problem-details.pdf', text: 'Problem Details for HTTP APIs', pages: 16, grade: 'verified' },
      { path: '/test-documents/arxiv-2411-12035-dns-parsing.pdf', text: 'Parsing Millions of DNS Records per Second', pages: 17, grade: 'verified' },
      { path: '/test-documents/irs-form-w9.pdf', text: 'Request for Taxpayer', pages: 6, grade: 'advisory' },
      { path: '/test-documents/pdf20-utf8-test.pdf', text: 'PDF 2.0 with UTF-8 test file', pages: 1, grade: 'verified' },
    ];
    for (const item of cases) {
      await page.goto(`/?file=${item.path}`);
      const stage = page.getByTestId('document-stage');
      await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
      await expect(stage).toContainText(item.text);
      await expect(stage.locator(`#odv-pdf-page-${item.pages}`)).toBeAttached();
      await expect(page.getByRole('button', { name: 'Inspector', exact: true })).toHaveAttribute(
        'data-integrity-grade',
        item.grade,
      );
    }
  });
});
