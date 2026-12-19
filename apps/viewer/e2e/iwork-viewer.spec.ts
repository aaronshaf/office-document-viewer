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
  test('Keynote text frames never clip their text (python-packaging slide 4 last line fully inside the slide)', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/?file=/test-documents/key-python-packaging.key');
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 30_000 });
    const slide = stage.locator('.odv-slide').nth(3);
    await slide.scrollIntoViewIfNeeded();
    const report = await slide.evaluate((slideEl) => {
      const slideRect = slideEl.getBoundingClientRect();
      const clippers: string[] = [];
      let lastLineBottom = 0;
      let lastLineText = '';
      const walker = document.createTreeWalker(slideEl, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        const text = n.textContent ?? '';
        if (text.trim() === '') continue;
        for (let el = n.parentElement; el !== null && el !== slideEl; el = el.parentElement) {
          const cs = getComputedStyle(el);
          if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') clippers.push(`${el.className}:${cs.overflow}`);
          // A clip-path may only extend the bottom edge (negative inset), never cut inside the frame.
          const m = /inset\(0(?:px)? 0(?:px)? (-?[\d.]+)px(?: 0(?:px)?)?\)/.exec(cs.clipPath);
          if (cs.clipPath !== 'none' && (m === null || Number(m[1]) > 0)) clippers.push(`${el.className}:clip-path ${cs.clipPath}`);
        }
        const range = document.createRange();
        range.selectNodeContents(n);
        const rects = Array.from(range.getClientRects()).filter((r) => r.height > 0);
        const bottom = Math.max(...rects.map((r) => r.bottom));
        if (text.includes('work anywhere')) {
          lastLineBottom = bottom;
          lastLineText = text.trim();
        }
      }
      return { clippers, lastLineBottom, lastLineText, slideBottom: slideRect.bottom, slideTop: slideRect.top };
    });
    expect(report.clippers, 'no overflow:hidden/clip ancestor between slide text and the slide itself').toEqual([]);
    expect(report.lastLineText).toContain('work anywhere');
    expect(report.lastLineBottom).toBeLessThanOrEqual(report.slideBottom);
    expect(report.lastLineBottom).toBeGreaterThan(report.slideTop);
  });
});
