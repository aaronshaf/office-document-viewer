import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST1_DOCX = path.join(__dirname, '../public/test-documents/test1.docx');

const STAGE = '[data-testid="document-stage"]';

async function expectNoSeriousAxeViolations(page: Page, context: string): Promise<void> {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
  );
  const shell = await new AxeBuilder({ page })
    .disableRules(['scrollable-region-focusable'])
    .exclude(STAGE)
    .analyze();
  const stageViolations =
    (await page.locator(STAGE).count()) === 0
      ? []
      : (
          await new AxeBuilder({ page })
            .include(STAGE)
            .disableRules(['color-contrast', 'scrollable-region-focusable'])
            .analyze()
        ).violations;
  const bad = [...shell.violations, ...stageViolations].filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  expect(
    bad.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n) => n.target) })),
    `${context} should have no critical/serious a11y violations`,
  ).toEqual([]);
}

async function openDocument(page: Page, file: string): Promise<Locator> {
  await page.goto(`/?file=/test-documents/${file}`);
  const stage = page.getByTestId('document-stage');
  await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  return stage;
}

async function openInspector(page: Page): Promise<void> {
  await page.getByTestId('inspector-trigger').click();
  await expect(page.getByTestId('integrity-badge')).toBeVisible();
}

test.describe('Wave C academic UX', () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test('parse progress bar while opening a document', async ({ page }) => {
    await page.goto('/?file=/test-documents/ucl-thesis-template.docx');
    const progress = page.getByRole('progressbar', { name: 'Opening document' });
    await expect(progress).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
  });

  test('lo-equation-captions.docx — Copy LaTeX in equation popover', async ({ page }) => {
    const stage = await openDocument(page, 'lo-equation-captions.docx');
    const math = stage.locator('.odv-math').first();
    await math.scrollIntoViewIfNeeded();
    await math.click();
    const popover = page.getByTestId('math-copy-popover');
    await expect(popover).toBeVisible();
    await popover.getByTestId('equation-copy-latex').click();
    await expect(popover.getByText('Copied LaTeX')).toBeVisible();
    await expectNoSeriousAxeViolations(page, 'equation latex copy');
  });

  test('english-en.docx vs test1.docx — split compare, next change, export redline HTML', async ({
    page,
  }) => {
    await openDocument(page, 'english-en.docx');
    await page.getByRole('button', { name: 'Tools', exact: true }).click();
    await page.getByTestId('tools-menu-compare').click();
    const dialog = page.getByTestId('compare-dialog');
    await expect(dialog).toBeVisible();
    await dialog.locator('input[type="file"]').setInputFiles(TEST1_DOCX);
    await expect(page.getByTestId('diff-telemetry')).toBeVisible();
    await page.getByTestId('compare-view-split').click();
    await expect(page.getByTestId('compare-view-split')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('compare-split-pane')).toBeVisible();
    await page.getByTestId('compare-next-change').click();
    await expect(page.getByTestId('compare-change-nav')).toContainText(/\d+ \/ \d+ changes/);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('compare-export-html').click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/-vs-.*-redline\.html$/);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });

  test('lo-docx-chart.docx — Export Archival HTML from inspector', async ({ page }) => {
    await openDocument(page, 'lo-docx-chart.docx');
    await openInspector(page);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('export-archival-html').click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/-archival\.html$/);
    await expectNoSeriousAxeViolations(page, 'archival html export');
  });

  test('ieee-two-column-paper.docx — cross-reference preview on internal link hover', async ({
    page,
  }) => {
    const stage = await openDocument(page, 'ieee-two-column-paper.docx');
    const xrefLink = stage
      .locator(
        'a[href^="#"]:not(.odv-fnref):not([href^="#odv-fn-"]):not([href^="#odv-fnref-"])',
      )
      .first();
    await expect(xrefLink).toBeVisible({ timeout: 15_000 });
    await xrefLink.scrollIntoViewIfNeeded();
    await xrefLink.hover();
    const preview = page.getByTestId('xref-preview');
    await expect(preview).toBeVisible({ timeout: 5_000 });
    await expect(preview).toHaveAttribute('role', 'tooltip');
    await expect(preview).toContainText(/\S/);
    await expectNoSeriousAxeViolations(page, 'xref preview');
    await page.keyboard.press('Escape');
    await expect(preview).toHaveCount(0);
  });

  test('bme-engineering-thesis.docx — paginated footnotes anchor to bottom of their page', async ({
    page,
  }) => {
    const stage = await openDocument(page, 'bme-engineering-thesis.docx');
    await expect(page.getByRole('button', { name: 'Pages', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(stage.locator('.odv-mode-paginated .odv-page').first()).toBeVisible({
      timeout: 15_000,
    });
    const fnAside = stage.locator('.odv-page-footnotes').first();
    await expect(fnAside).toBeVisible({ timeout: 15_000 });
    await fnAside.scrollIntoViewIfNeeded();

    const geom = await fnAside.evaluate((aside) => {
      const pageEl = aside.closest('.odv-page');
      if (!pageEl) return null;
      const bodyEl = pageEl.querySelector('.odv-page-body');
      const footerEl = pageEl.querySelector('.odv-footer');
      const pageRect = pageEl.getBoundingClientRect();
      const asideRect = aside.getBoundingClientRect();
      const bodyRect = bodyEl?.getBoundingClientRect();
      const footerRect = footerEl?.getBoundingClientRect();
      const pageStyle = getComputedStyle(pageEl);
      return {
        display: pageStyle.display,
        flexDirection: pageStyle.flexDirection,
        positionAttr: aside.getAttribute('data-footnote-position'),
        belowBody: bodyRect ? asideRect.top >= bodyRect.bottom - 1 : true,
        aboveFooter: footerRect ? asideRect.bottom <= footerRect.top + 1 : true,
        bottomRatio: (asideRect.bottom - pageRect.top) / Math.max(1, pageRect.height),
        hasMarker: aside.querySelector('.odv-fn-marker')?.textContent?.trim() ?? '',
      };
    });

    expect(geom).not.toBeNull();
    expect(geom?.display).toBe('flex');
    expect(geom?.flexDirection).toBe('column');
    expect(geom?.positionAttr).toBe('pageBottom');
    expect(geom?.belowBody).toBe(true);
    expect(geom?.aboveFooter).toBe(true);
    // Footnote block sits in the lower region of the page (anchored to bottom above margins/footer).
    expect(geom?.bottomRatio).toBeGreaterThan(0.65);
    expect(geom?.hasMarker).not.toBe('');
  });
});