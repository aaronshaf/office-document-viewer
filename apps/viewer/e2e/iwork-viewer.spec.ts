import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

async function setDisplay(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.addInitScript(
    ({ t }) => {
      localStorage.setItem('odv.theme', t);
      localStorage.setItem('odv.highContrast', '0');
      localStorage.setItem('odv.dyslexia', '0');
    },
    { t: theme },
  );
}

async function expectNoSeriousAxe(page: Page, label: string): Promise<void> {
  // Audit all viewer chrome & document structure; exclude author-authored ink inside
  // `[data-testid="document-stage"]` only for color-contrast (authors may intentionally use red ink).
  const chromeResult = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .exclude('[data-testid="document-stage"]')
    .analyze();
  const structureResult = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .disableRules(['color-contrast'])
    .analyze();
  const severe = [...chromeResult.violations, ...structureResult.violations].filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  expect(
    severe.map((v) => ({
      id: v.id,
      impact: v.impact,
      nodes: v.nodes.slice(0, 3).map((n) => n.html),
    })),
    `${label} should have no serious or critical axe violations`,
  ).toEqual([]);
}

test.describe('Apple iWork (.pages & .key) live viewer', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('Apple Pages (.pages) renders paginated + reader modes with zero axe violations (light & dark)', async ({
    page,
  }) => {
    for (const theme of ['light', 'dark'] as const) {
      await setDisplay(page, theme);
      const consoleErrors: string[] = [];
      const onConsole = (msg: { type: () => string; text: () => string }) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      };
      const onPageError = (err: Error) => consoleErrors.push(err.message);
      page.on('console', onConsole);
      page.on('pageerror', onPageError);

      await page.goto('/?file=/test-documents/pages-hamsci-methodology.pages');
      const stage = page.getByTestId('document-stage');
      await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 30_000 });
      await expect(page.getByRole('contentinfo', { name: 'Document status' })).toContainText('PAGES');
      await expect(stage.locator('.odv-page').first()).toBeVisible();
      await expect(stage).toContainText('HamSCI');

      const layout = page.getByRole('group', { name: 'Layout' });
      await layout.getByRole('button', { name: 'Reader' }).click();
      await expect(layout.getByRole('button', { name: 'Reader' })).toHaveAttribute('aria-pressed', 'true');
      await expect(stage).toContainText('HamSCI');
      await layout.getByRole('button', { name: 'Pages' }).click();

      await expectNoSeriousAxe(page, `Apple Pages (${theme})`);
      expect(consoleErrors, `console errors (${theme})`).toEqual([]);
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
    }
  });

  test('Apple Pages (.pages) native table worksheet renders structured table content', async ({ page }) => {
    await setDisplay(page, 'light');
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    await page.goto('/?file=/test-documents/pages-rdm-data-journey.pages');
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 30_000 });
    await expect(page.getByRole('contentinfo', { name: 'Document status' })).toContainText('PAGES');
    await expect(stage.locator('table').first()).toBeVisible();
    await expect(stage).toContainText('Data Journey');
    expect(consoleErrors).toEqual([]);
  });

  test('Apple Keynote (.key) renders slide deck with navigation and zero axe violations (light & dark)', async ({
    page,
  }) => {
    for (const theme of ['light', 'dark'] as const) {
      await setDisplay(page, theme);
      const consoleErrors: string[] = [];
      const onConsole = (msg: { type: () => string; text: () => string }) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      };
      const onPageError = (err: Error) => consoleErrors.push(err.message);
      page.on('console', onConsole);
      page.on('pageerror', onPageError);

      await page.goto('/?file=/test-documents/key-python-packaging.key');
      const stage = page.getByTestId('document-stage');
      await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 30_000 });
      await expect(page.getByRole('contentinfo', { name: 'Document status' })).toContainText('KEY');
      await expect(stage.locator('.odv-slide').first()).toBeVisible();
      await expect(stage).toContainText('Python');

      await expectNoSeriousAxe(page, `Apple Keynote (${theme})`);
      expect(consoleErrors, `console errors (${theme})`).toEqual([]);
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
    }
  });

  test('Apple Keynote (.key) Docker Compose lecture renders multiple slides cleanly', async ({ page }) => {
    await setDisplay(page, 'light');
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    await page.goto('/?file=/test-documents/key-docker-compose-lecture.key');
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 30_000 });
    await expect(page.getByRole('contentinfo', { name: 'Document status' })).toContainText('KEY');
    const slideCount = await stage.locator('.odv-slide').count();
    expect(slideCount).toBeGreaterThanOrEqual(5);
    expect(consoleErrors).toEqual([]);
  });
});
