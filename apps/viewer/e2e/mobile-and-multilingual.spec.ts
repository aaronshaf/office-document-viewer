import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Runs in both the `desktop` (1280×800) and `mobile` (390×844) projects. Viewport-specific
 * assertions branch on `page.viewportSize()` rather than on the project name.
 */

const STAGE = '[data-testid="document-stage"]';

/** Shell pass with contrast enforced; document pass without contrast (author-chosen run colours). */
async function expectNoSeriousAxeViolations(page: Page, context: string): Promise<void> {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
  );
  const shell = await new AxeBuilder({ page })
    .disableRules(['scrollable-region-focusable'])
    .exclude(STAGE)
    .exclude('[data-testid="mobile-page-jump"]')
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

async function expectVerified(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: 'Inspector', exact: true })).toHaveAttribute(
    'data-integrity-grade',
    'verified',
  );
}

async function expectNoHorizontalPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);
  expect(overflow.bodyScrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);
}

function isMobile(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) <= 768;
}

test.describe('landing sample library', () => {
  test('lists the four showcase documents and does not overflow horizontally', async ({ page }) => {
    await page.goto('/');
    const library = page.getByRole('list', { name: 'Academic sample corpus' });
    await expect(library.getByRole('button', { name: /IEEE Transactions Two-Column/ })).toBeVisible();
    await expect(library.getByRole('button', { name: /PLOS ONE Manuscript/ })).toBeVisible();
    await expect(library.getByRole('button', { name: /Hebrew RTL Document/ })).toBeVisible();
    await expect(library.getByRole('button', { name: /Univ\. of Tokyo Master's Thesis \(JA\)/ })).toBeVisible();
    await expectNoHorizontalPageOverflow(page);
    await expectNoSeriousAxeViolations(page, 'landing page');

    if (isMobile(page)) {
      // Single-column stack: the sample library sits below the dropzone card.
      const dropzone = await page.getByRole('heading', { name: 'Choose a file' }).boundingBox();
      const samples = await page.getByRole('heading', { name: 'Sample library' }).boundingBox();
      expect(dropzone).not.toBeNull();
      expect(samples).not.toBeNull();
      expect(samples!.y).toBeGreaterThan(dropzone!.y);
      expect(Math.abs(samples!.x - dropzone!.x)).toBeLessThan(4);
    }
  });

  test('opening a showcase sample from the library loads it', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /Hebrew RTL Document/ }).click();
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
  });
});

test.describe('multilingual showcase documents', () => {
  test('oxpt-hebrew-01.docx — verified, Hebrew text, dir="rtl", no overflow, axe', async ({
    page,
  }) => {
    const stage = await openDocument(page, 'oxpt-hebrew-01.docx');
    await expectVerified(page);

    await expect(stage.locator('[dir="rtl"]').first()).toBeAttached();
    const text = (await stage.textContent()) ?? '';
    expect(text).toMatch(/[֐-׿]/);

    await expectNoHorizontalPageOverflow(page);
    await expectNoSeriousAxeViolations(page, 'oxpt-hebrew-01.docx');
  });

  test('utokyo-master-thesis-ja.docx — verified, Japanese CJK text, axe', async ({ page }) => {
    const stage = await openDocument(page, 'utokyo-master-thesis-ja.docx');
    await expectVerified(page);

    const text = (await stage.textContent()) ?? '';
    expect(text).toMatch(/[぀-ヿ一-鿿]/);

    await expectNoHorizontalPageOverflow(page);
    await expectNoSeriousAxeViolations(page, 'utokyo-master-thesis-ja.docx');
  });

  test('ieee-transactions-two-column.docx — verified, no horizontal overflow, axe', async ({
    page,
  }) => {
    const stage = await openDocument(page, 'ieee-transactions-two-column.docx');
    await expectVerified(page);
    await expect(stage).toContainText(/\w+/);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 2,
    );
    expect(overflow).toBe(true);
    await expectNoSeriousAxeViolations(page, 'ieee-transactions-two-column.docx');
  });
});

test.describe('academic references ledger', () => {
  test('ieee-transactions-two-column.docx — References (N) with BibTeX / RIS / CSL-JSON exports', async ({
    page,
  }) => {
    await openDocument(page, 'ieee-transactions-two-column.docx');
    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    await expect(page.getByTestId('integrity-badge')).toBeVisible();

    const ledger = page.getByTestId('references-ledger');
    await expect(ledger.getByRole('heading', { name: /^References \(\d+\)$/ })).toBeVisible();
    const count = await ledger.getByRole('listitem').count();
    expect(count).toBeGreaterThan(0);

    await expect(ledger.getByRole('button', { name: 'Copy BibTeX', exact: true })).toBeVisible();
    await expect(ledger.getByRole('button', { name: '.bib', exact: true })).toBeVisible();
    await expect(ledger.getByRole('button', { name: '.ris', exact: true })).toBeVisible();
    await expect(ledger.getByRole('button', { name: 'CSL-JSON', exact: true })).toBeVisible();

    const bib = page.waitForEvent('download');
    await ledger.getByRole('button', { name: '.bib', exact: true }).click();
    expect((await bib).suggestedFilename()).toMatch(/-references\.bib$/);

    const ris = page.waitForEvent('download');
    await ledger.getByRole('button', { name: '.ris', exact: true }).click();
    expect((await ris).suggestedFilename()).toMatch(/-references\.ris$/);

    const csl = page.waitForEvent('download');
    await ledger.getByRole('button', { name: 'CSL-JSON', exact: true }).click();
    expect((await csl).suggestedFilename()).toMatch(/-references\.json$/);

    await ledger.getByRole('button', { name: 'Copy BibTeX', exact: true }).click();
    await expect(page.getByText('Copied BibTeX references')).toBeVisible();

    await expectNoSeriousAxeViolations(page, 'references ledger');
  });
});

test.describe('equation click-to-copy popover and deep links', () => {
  test('lo-equation-captions.docx — popover with Copy MathML / Plain Text / Link, Escape closes', async ({
    page,
  }) => {
    const stage = await openDocument(page, 'lo-equation-captions.docx');
    const math = stage.locator('.odv-math').first();
    await expect(math).toHaveAttribute('id', 'odv-eq-1');
    await math.scrollIntoViewIfNeeded();
    await math.click();

    const popover = page.getByTestId('math-copy-popover');
    await expect(popover).toBeVisible();
    await expect(popover).toHaveAttribute('role', 'dialog');
    await expect(popover).toHaveAttribute('aria-label', 'Equation actions');
    await expect(popover.getByRole('button', { name: 'Copy MathML', exact: true })).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Copy Plain Text', exact: true })).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Copy Link', exact: true })).toBeVisible();

    await popover.getByRole('button', { name: 'Copy MathML', exact: true }).click();
    await expect(popover.getByText('Copied MathML')).toBeVisible();
    await popover.getByRole('button', { name: 'Copy Plain Text', exact: true }).click();
    await expect(popover.getByText('Copied plain text')).toBeVisible();
    await popover.getByRole('button', { name: 'Copy Link', exact: true }).click();
    await expect(popover.getByText('Copied link')).toBeVisible();
    expect(new URL(page.url()).hash).toBe('#odv-eq-1');

    await expectNoSeriousAxeViolations(page, 'equation popover open');

    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);
    await expect(math).toBeFocused();
  });

  test('lo-equation-captions.docx — equation can be opened from the keyboard and closed by button', async ({
    page,
  }) => {
    const stage = await openDocument(page, 'lo-equation-captions.docx');
    const math = stage.locator('.odv-math').first();
    await math.focus();
    await page.keyboard.press('Enter');
    const popover = page.getByTestId('math-copy-popover');
    await expect(popover).toBeVisible();
    await popover.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(popover).toHaveCount(0);
    await expect(math).toBeFocused();
  });

  test('lo-equation-captions.docx — deep-link hash scrolls to the equation; index click updates the hash', async ({
    page,
  }) => {
    await page.goto('/?file=/test-documents/lo-equation-captions.docx#odv-eq-2');
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
    const second = stage.locator('#odv-eq-2');
    await expect(second).toBeVisible();
    await expect(second).toBeInViewport();

    // Open the index (a mobile overlay is closed by default, so open it via the toolbar there).
    if (isMobile(page)) {
      await page.getByRole('button', { name: /outline/i }).first().click();
    }
    const sidebar = page.getByRole('complementary', { name: 'Document outline' });
    await sidebar.getByRole('tab', { name: /^Index/ }).click();
    await sidebar.getByRole('button', { name: /^Equation 1:/ }).click();
    await expect.poll(() => new URL(page.url()).hash).toBe('#odv-eq-1');
  });
});

test.describe('mobile footnote bottom sheet', () => {
  test('hart-natural-law-thesis.docx — footnote popover fits in the viewport with citation text', async ({
    page,
  }) => {
    test.skip(!isMobile(page), 'mobile-only layout assertions');
    const stage = await openDocument(page, 'hart-natural-law-thesis.docx');
    await expectVerified(page);
    await expectNoHorizontalPageOverflow(page);

    const fnRef = stage.locator('a.odv-fnref').first();
    await expect(fnRef).toBeAttached();
    await fnRef.scrollIntoViewIfNeeded();
    await fnRef.click();

    const popover = page.getByTestId('footnote-popover');
    await expect(popover).toBeVisible();
    const box = await popover.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(391);
    expect(box!.y + box!.height).toBeLessThanOrEqual(845);

    const bodyText = (await popover.locator('p').first().textContent())?.trim() ?? '';
    expect(bodyText.length).toBeGreaterThan(24);
    expect(bodyText).toMatch(/\w{4,}/);
  });
});

test.describe('mobile viewer chrome', () => {
  test('hart-natural-law-thesis.docx — mobile page jump in Paginated mode updates the pill', async ({
    page,
  }) => {
    test.skip(!isMobile(page), 'mobile-only layout assertions');
    await openDocument(page, 'hart-natural-law-thesis.docx');
    await page.getByTestId('mobile-more-button').click();
    await page.getByRole('button', { name: 'Paginated', exact: true }).click();
    await expect(page.getByTestId('mobile-page-jump')).toBeVisible();

    await page.getByTestId('mobile-page-jump').click();
    await expect(page.getByTestId('mobile-page-jump-popover')).toBeVisible();
    const pageInput = page.getByRole('spinbutton', { name: 'Page number' });
    await pageInput.fill('5');
    await page.getByRole('button', { name: 'Go', exact: true }).click();
    await expect(page.getByTestId('mobile-page-jump-popover')).toHaveCount(0);
    await expect(page.getByTestId('mobile-page-jump')).toContainText(/^5\s*\/\s*\d+/);
    await expectNoHorizontalPageOverflow(page);
  });

  test('toolbar wraps, inspector is a full-width overlay, and nothing overflows horizontally', async ({
    page,
  }) => {
    test.skip(!isMobile(page), 'mobile-only layout assertions');
    await openDocument(page, 'lo-equation-captions.docx');
    await expectNoHorizontalPageOverflow(page);

    const toolbar = page.locator('header, [role="toolbar"]').first();
    const box = await toolbar.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(392);

    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    const inspector = page.getByRole('complementary', { name: /inspector/i }).first();
    await expect(inspector).toBeVisible();
    const panel = await inspector.boundingBox();
    expect(panel).not.toBeNull();
    expect(panel!.x).toBeLessThanOrEqual(1);
    expect(Math.round(panel!.width)).toBeGreaterThanOrEqual(388);
    await expectNoHorizontalPageOverflow(page);
    await expectNoSeriousAxeViolations(page, 'mobile inspector overlay');
  });

  test('review switcher and precision find controls fit with zero horizontal overflow', async ({
    page,
  }) => {
    await openDocument(page, 'torture-complex.docx');
    if (isMobile(page)) {
      await page.getByTestId('mobile-more-button').click();
    }
    const revisionGroup = page.getByRole('group', { name: 'Revision view' });
    await expect(revisionGroup).toBeVisible();
    await revisionGroup.getByRole('button', { name: 'Original', exact: true }).click();
    if (isMobile(page)) {
      await page.getByTestId('mobile-more-button').click();
    }
    await expect(revisionGroup.getByRole('button', { name: 'Original', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    if (isMobile(page)) {
      await page.keyboard.press('Escape');
      await page.getByTestId('mobile-find-toggle').click();
    }

    const matchCaseBtn = page.getByRole('button', { name: 'Match case', exact: true });
    const wholeWordBtn = page.getByRole('button', { name: 'Whole word', exact: true });
    await matchCaseBtn.click();
    await wholeWordBtn.click();
    await expect(matchCaseBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(wholeWordBtn).toHaveAttribute('aria-pressed', 'true');

    await expectNoHorizontalPageOverflow(page);
    await expectNoSeriousAxeViolations(page, 'review switcher and precision find');
  });

  test('phone defaults to readable single-column Reflow, auto-fits Paginated/Page-Sheet with zero horizontal scroll', async ({
    page,
  }) => {
    test.skip(!isMobile(page), 'mobile-only layout assertions');
    const workspace = page.getByRole('main', { name: 'Document' });

    const expectZeroWorkspaceHorizontalScroll = async (label: string) => {
      const dims = await workspace.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      expect(
        dims.scrollWidth,
        `${label}: workspace should not scroll horizontally`,
      ).toBeLessThanOrEqual(dims.clientWidth + 1);
    };

    // libreoffice-thesis.odt: long German headings in Reflow + Page-Sheet + Paginated.
    await openDocument(page, 'libreoffice-thesis.odt');
    await page.getByTestId('mobile-more-button').click();
    await expect(page.getByRole('button', { name: 'Reflow', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.getByRole('button', { name: 'Page-Sheet', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Fit', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expectNoHorizontalPageOverflow(page);
    await expectZeroWorkspaceHorizontalScroll('libreoffice-thesis.odt Page-Sheet');

    await page.getByTestId('mobile-more-button').click();
    await page.getByRole('button', { name: 'Paginated', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Fit', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expectNoHorizontalPageOverflow(page);
    await expectZeroWorkspaceHorizontalScroll('libreoffice-thesis.odt Paginated');

    // Compact non-scrolling single-row mobile header stays bounded.
    const headerDims = await page.locator('header').first().evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      height: el.getBoundingClientRect().height,
    }));
    expect(headerDims.scrollWidth).toBeLessThanOrEqual(headerDims.clientWidth + 1);
    expect(headerDims.height).toBeLessThanOrEqual(64);

    // Opening Outline and selecting a heading auto-dismisses the full-screen sheet on phones.
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    const sidebar = page.getByRole('complementary', { name: 'Document outline' });
    await expect(sidebar).toBeVisible();
    await sidebar.getByRole('button').nth(1).click();
    await expect(sidebar).toHaveCount(0);
    await expectNoSeriousAxeViolations(page, 'mobile paginated reading view');

    // Wide academic fixtures: zero horizontal scroll in every layout mode at phone width.
    for (const file of [
      'ucl-thesis-template.docx',
      'utokyo-master-thesis-ja.docx',
      'torture-complex.docx',
    ]) {
      await openDocument(page, file);
      await expectNoHorizontalPageOverflow(page);
      for (const modeLabel of ['Reflow', 'Page-Sheet', 'Paginated'] as const) {
        await page.getByTestId('mobile-more-button').click();
        await page.getByRole('button', { name: modeLabel, exact: true }).click();
        await expectNoHorizontalPageOverflow(page);
        await expectZeroWorkspaceHorizontalScroll(`${file} ${modeLabel}`);
      }
    }
  });
});
