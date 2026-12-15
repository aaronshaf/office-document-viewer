import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

const STAGE = '[data-testid="document-stage"]';

async function expectNoSeriousShellAxeViolations(page: Page, context: string): Promise<void> {
  await page.evaluate(() => {
    const finite = document
      .getAnimations()
      .filter((a) => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity)
      .map((a) => a.finished.catch(() => undefined));
    return Promise.race([
      Promise.all(finite),
      new Promise<void>((resolve) => setTimeout(resolve, 400)),
    ]);
  });
  const shell = await new AxeBuilder({ page })
    .disableRules(['scrollable-region-focusable'])
    .exclude(STAGE)
    .analyze();
  const bad = shell.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(
    bad.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n) => n.target) })),
    `${context} should have no critical/serious shell a11y violations`,
  ).toEqual([]);
}

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => {
    errors.push(error.message);
  });
  return errors;
}

async function openDocument(page: Page, file: string): Promise<Locator> {
  await page.goto(`/?file=/test-documents/${file}`);
  const stage = page.getByTestId('document-stage');
  await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  return stage;
}

test.describe('complex format coverage', () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test('poi-themes.pptx — 10 slides, navigation, no page errors, no serious shell axe', async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile === true, 'Single-slide navigation is a desktop toolbar control.');
    const pageErrors = collectPageErrors(page);
    const stage = await openDocument(page, 'poi-themes.pptx');
    await expect(stage.locator('.odv-slide-frame')).toHaveCount(10);

    const single = page.getByRole('button', { name: 'Single Slide', exact: true });
    await single.click();
    await expect(single).toHaveAttribute('aria-pressed', 'true');
    await expect(stage.locator('.odv-slide-frame:visible')).toHaveCount(1);
    const nav = page.getByRole('group', { name: 'Slide navigation' });
    await expect(nav.getByText('Slide 1 of 10', { exact: true })).toBeVisible();

    const previous = nav.getByRole('button', { name: 'Previous', exact: true });
    const next = nav.getByRole('button', { name: 'Next', exact: true });
    await expect(previous).toBeDisabled();
    await next.click();
    await expect(nav.getByText('Slide 2 of 10', { exact: true })).toBeVisible();
    await expect(stage.locator('.odv-slide-frame:visible')).toHaveCount(1);
    await expect(previous).toBeEnabled();

    await page.keyboard.press('ArrowRight');
    await expect(nav.getByText('Slide 3 of 10', { exact: true })).toBeVisible();

    expect(pageErrors, 'poi-themes.pptx should raise no uncaught page errors').toEqual([]);
    await expectNoSeriousShellAxeViolations(page, 'poi-themes.pptx');
  });

  test('poi-chart-picture-bg.pptx — embedded chart SVG, no page errors', async ({ page }) => {
    const pageErrors = collectPageErrors(page);
    const stage = await openDocument(page, 'poi-chart-picture-bg.pptx');
    await expect(stage.locator('.odv-slide-frame').first()).toBeVisible();
    const chartSvg = stage.locator('.odv-chart svg');
    const slideSvg = stage.locator('.odv-slide-frame svg');
    await expect(chartSvg.or(slideSvg).first()).toBeVisible();
    expect(pageErrors, 'poi-chart-picture-bg.pptx should raise no uncaught page errors').toEqual([]);
  });

  test('lo-shapes-test.odp — 8 slides with shapes and tables, no page errors', async ({ page }) => {
    const pageErrors = collectPageErrors(page);
    const stage = await openDocument(page, 'lo-shapes-test.odp');
    await expect(stage.locator('.odv-slide-frame')).toHaveCount(8);
    await expect(stage.locator('.odv-slide-element svg, .odv-slide-frame svg').first()).toBeVisible();
    await expect(stage.locator('table.odv-table').first()).toBeVisible();
    expect(pageErrors, 'lo-shapes-test.odp should raise no uncaught page errors').toEqual([]);
  });

  test('irs-form-w9.pdf — 6 pages, unchecked boxes stay empty, SVG paths render', async ({
    page,
  }) => {
    const pageErrors = collectPageErrors(page);
    const stage = await openDocument(page, 'irs-form-w9.pdf');
    await expect(stage.locator('#odv-pdf-page-1')).toBeAttached();
    await expect(stage.locator('#odv-pdf-page-6')).toBeAttached();
    await expect(
      page.getByRole('group', { name: 'Page navigation' }).getByText('Page 1 of 6', { exact: true }),
    ).toBeVisible();

    const unchecked = stage.locator(
      '[data-field-type="checkbox"][data-field-checked="false"]',
    );
    await expect.poll(async () => unchecked.count()).toBeGreaterThan(0);
    const labels = await unchecked.allTextContents();
    for (const label of labels) {
      expect(label.trim()).toBe('');
      expect(label).not.toMatch(/Off/i);
    }

    await expect(stage.locator('#odv-pdf-page-1 svg.odv-pdf-svg')).toBeVisible();
    const paths = stage.locator('#odv-pdf-page-1 svg path');
    await expect.poll(async () => paths.count()).toBeGreaterThan(50);
    const emptyPaths = await paths.evaluateAll((nodes) =>
      nodes.filter((node) => (node.getAttribute('d') ?? '').trim() === '').length,
    );
    expect(emptyPaths).toBe(0);

    expect(pageErrors, 'irs-form-w9.pdf should raise no uncaught page errors').toEqual([]);
  });

  test('arxiv-2411-12035-dns-parsing.pdf — Figure 4 span gap, outline jump', async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile === true, 'Outline jump is asserted on desktop where the sidebar stays open.');
    const pageErrors = collectPageErrors(page);
    const stage = await openDocument(page, 'arxiv-2411-12035-dns-parsing.pdf');
    await expect(stage.locator('#odv-pdf-page-8')).toBeAttached();
    await stage.locator('#odv-pdf-page-8').scrollIntoViewIfNeeded();

    const geometry = await page.evaluate(() => {
      const root = document.querySelector('#odv-pdf-page-8');
      if (!(root instanceof HTMLElement)) {
        return null;
      }
      const spans = Array.from(root.querySelectorAll('.odv-pdf-span'));
      const types = spans.filter((el) => (el.textContent ?? '') === 'uint64_t');
      const fields = spans.filter((el) => (el.textContent ?? '') === 'newline');
      for (const typeSpan of types) {
        const typeBox = typeSpan.getBoundingClientRect();
        const fieldSpan = fields.find((el) => {
          const box = el.getBoundingClientRect();
          return Math.abs(box.top - typeBox.top) < 4;
        });
        if (fieldSpan !== undefined) {
          const fieldBox = fieldSpan.getBoundingClientRect();
          return { fieldLeft: fieldBox.left, typeRight: typeBox.right };
        }
      }
      return null;
    });
    expect(geometry, 'Figure 4 uint64_t / newline spans should both render on page 8').not.toBeNull();
    expect(geometry!.fieldLeft).toBeGreaterThan(geometry!.typeRight);

    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    const outline = page.getByRole('complementary', { name: 'Document outline' });
    const introduction = outline.getByRole('button', { name: /Introduction/ }).first();
    const conclusion = outline.getByRole('button', { name: /Conclusion/ }).first();
    await expect(introduction).toBeVisible();
    await expect(conclusion).toBeVisible();

    const pageReadout = page
      .getByRole('group', { name: 'Page navigation' })
      .getByText(/^Page \d+ of 17$/, { exact: true });
    await expect(pageReadout).toBeVisible();
    await conclusion.click();
    await expect(conclusion).toHaveAttribute('aria-current', 'location', { timeout: 10_000 });
    await expect(pageReadout).not.toHaveText('Page 1 of 17', { timeout: 10_000 });

    expect(pageErrors, 'arxiv DNS paper should raise no uncaught page errors').toEqual([]);
  });
});
