import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

async function expectNoSeriousAxeViolations(
  page: import('@playwright/test').Page,
  context: string,
  includeSelector?: string,
): Promise<void> {
  let builder = new AxeBuilder({ page });
  if (includeSelector !== undefined) {
    // Author-chosen run colors in .docx may not meet WCAG contrast; scan structure/semantics only.
    builder = builder.include(includeSelector).disableRules(['color-contrast']);
  } else {
    // Viewer shell: scrollable `<main>` fails Safari-focused keyboard rule (pre-existing in apps/viewer).
    builder = builder.disableRules(['scrollable-region-focusable']);
  }
  const results = await builder.analyze();
  const bad = results.violations.filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  expect(bad, `${context} should have no critical/serious a11y violations`).toEqual([]);
}

async function waitForDocument(page: import('@playwright/test').Page): Promise<void> {
  const stage = page.getByTestId('document-stage');
  await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 30_000 });
}

test.describe('docx fidelity and accessibility', () => {
  test('landing page passes axe', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Open an Office document' })).toBeVisible();
    await expectNoSeriousAxeViolations(page, 'landing page');
  });

  test('test1.docx — structure, chrome, and axe', async ({ page }) => {
    await page.goto('/?file=/test-documents/test1.docx');
    await waitForDocument(page);

    const stage = page.getByTestId('document-stage');
    await expect(stage.getByRole('heading', { level: 1, name: 'Heading 1' })).toBeVisible();
    await expect(stage.getByRole('heading', { level: 2, name: 'Heading 2' })).toBeVisible();

    const githubLink = stage.getByRole('link', { name: 'link' });
    await expect(githubLink).toBeVisible();
    await expect(githubLink).toHaveAttribute('href', 'https://github.com/aaronshaf/docx-viewer');

    const boldSample = stage.locator('span').filter({ hasText: /^bold$/ }).first();
    await expect(boldSample).toBeVisible();
    await expect(boldSample).toHaveCSS('font-weight', '700');

    const italicSample = stage.locator('span').filter({ hasText: /^italicized$/ }).first();
    await expect(italicSample).toBeVisible();
    await expect(italicSample).toHaveCSS('font-style', 'italic');

    const redText = stage.locator('span').filter({ hasText: /^red text$/ }).first();
    await expect(redText).toBeVisible();
    await expect(redText).toHaveCSS('color', 'rgb(255, 0, 0)');

    const centered = stage.locator('p').filter({ hasText: /center-aligned/i }).first();
    await expect(centered).toHaveCSS('text-align', 'center');

    const rightAligned = stage.locator('p').filter({ hasText: /right-aligned/i }).first();
    await expect(rightAligned).toHaveCSS('text-align', 'right');

    const justified = stage.locator('p').filter({ hasText: /stretched/i }).first();
    await expect(justified).toHaveCSS('text-align', 'justify');

    await expect(stage.locator('img').first()).toBeVisible();

    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    const outlineItem = page.getByRole('button', { name: 'Heading 1' });
    await expect(outlineItem).toBeVisible();
    await outlineItem.click();

    await page.getByRole('button', { name: 'Reader', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Reader', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.getByRole('button', { name: 'Pages', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pages', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await page.getByTestId('inspector-trigger').click();
    await expect(page.getByRole('heading', { name: 'Inspector' })).toBeVisible();
    await expect(page.getByText('Format', { exact: true })).toBeVisible();
    await expect(page.locator('dd').filter({ hasText: /DOCX/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Fonts \(\d+\)/ })).toBeVisible();

    await expectNoSeriousAxeViolations(page, 'test1.docx document stage', '[data-testid="document-stage"]');
  });

  test('english-en.docx — real content and axe', async ({ page }) => {
    await page.goto('/?file=/test-documents/english-en.docx');
    await waitForDocument(page);

    const stage = page.getByTestId('document-stage');
    await expect(stage.getByRole('heading', { name: /Apple/ })).toBeVisible();
    await expect(stage.getByText('Malus domestica')).toBeVisible();
    await expect(stage.getByText(/fallback/i)).toHaveCount(0);

    await expectNoSeriousAxeViolations(page, 'english-en.docx document stage', '[data-testid="document-stage"]');
  });
});