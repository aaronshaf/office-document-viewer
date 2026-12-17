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

async function openDocument(page: Page, file: string, mode?: 'paginated' | 'reflow'): Promise<Locator> {
  await page.goto(`/?file=/test-documents/${file}${mode ? `&mode=${mode}` : ''}`);
  const stage = page.getByTestId('document-stage');
  await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  return stage;
}

async function expectVerified(page: Page): Promise<void> {
  await expect(page.getByTestId('inspector-trigger')).toHaveAttribute(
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
  test('lists 24 real documents in four ecosystem groups and does not overflow horizontally', async ({ page }) => {
    await page.goto('/');
    const samples = page.locator('#odv-landing-browser');
    await expect(samples.locator('ul > li button')).toHaveCount(24);
    await expect(samples.getByRole('heading', { level: 3 })).toHaveCount(4);
    await expect(page.getByRole('searchbox')).toHaveCount(0);
    for (const ext of ['docx', 'odt', 'pages', 'pdf', 'xps', 'pptx', 'odp', 'key']) {
      await expect(samples.getByRole('button', { name: new RegExp(`\\.${ext}$`, 'i') })).toHaveCount(3);
    }
    await expectNoHorizontalPageOverflow(page);
    await expectNoSeriousAxeViolations(page, 'landing page');

    if (isMobile(page)) {
      // Single-column stack: the sample list sits below the primary Open file control.
      const openBtn = await page.getByRole('button', { name: 'Open file' }).boundingBox();
      const samplesHeading = await samples.getByRole('heading', { level: 2 }).boundingBox();
      expect(openBtn).not.toBeNull();
      expect(samplesHeading).not.toBeNull();
      expect(samplesHeading!.y).toBeGreaterThan(openBtn!.y);
    }
  });

  test('opening a sample document from the landing list loads it', async ({ page }) => {
    await page.goto('/');
    await page.locator('#odv-landing-browser').getByRole('button', { name: /bme-engineering-thesis\.docx/ }).click();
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
    await page.getByTestId('inspector-trigger').click();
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

  test('lo-equation-captions.docx — deep-link hash scrolls directly to the target equation', async ({
    page,
  }) => {
    await page.goto('/?file=/test-documents/lo-equation-captions.docx#odv-eq-2');
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
    const second = stage.locator('#odv-eq-2');
    await expect(second).toBeVisible();
    await expect(second).toBeInViewport();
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
    await expect(popover.getByRole('heading', { level: 2 })).toContainText(/Footnote 1 of 77/);

    const box = await popover.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(391);
    expect(box!.y + box!.height).toBeLessThanOrEqual(845);

    const bodyText = (await popover.locator('p').first().textContent())?.trim() ?? '';
    expect(bodyText.length).toBeGreaterThan(24);
    expect(bodyText).toMatch(/\w{4,}/);

    await popover.getByRole('button', { name: 'Next footnote' }).click();
    await expect(popover.getByRole('heading', { level: 2 })).toContainText(/Footnote 2 of 77/);
    const footnoteTwo =
      (await popover.locator('p').first().textContent())?.replace(/\s+/g, ' ').trim() ?? '';
    expect(footnoteTwo).toMatch(/Austin/i);
    expect(footnoteTwo).toMatch(/page 18/i);

    const steppedBox = await popover.boundingBox();
    expect(steppedBox).not.toBeNull();
    expect(steppedBox!.x + steppedBox!.width).toBeLessThanOrEqual(391);
    expect(steppedBox!.y + steppedBox!.height).toBeLessThanOrEqual(845);
    await expectNoSeriousAxeViolations(page, 'hart-natural-law footnote sheet step 2');
  });
});

test.describe('mobile viewer chrome', () => {
  test('hart-natural-law-thesis.docx — mobile page jump in Paginated mode updates the pill', async ({
    page,
  }) => {
    test.skip(!isMobile(page), 'mobile-only layout assertions');
    await openDocument(page, 'hart-natural-law-thesis.docx');
    await page.getByTestId('mobile-more-button').click();
    await page.getByRole('button', { name: 'Pages', exact: true }).click();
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

    await page.getByTestId('inspector-trigger').click();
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
      const revisionGroup = page.getByRole('group', { name: 'Revision view' });
      await expect(revisionGroup).toBeVisible();
      await revisionGroup.getByRole('button', { name: 'Original', exact: true }).click();
      await page.getByTestId('mobile-more-button').click();
      await expect(revisionGroup.getByRole('button', { name: 'Original', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await page.keyboard.press('Escape');
      await page.getByTestId('mobile-find-toggle').click();
    } else {
      await page.getByRole('button', { name: 'View', exact: true }).click();
      await page.getByTestId('view-menu-revision-original').click();
      await page.getByRole('button', { name: 'View', exact: true }).click();
      await expect(page.getByTestId('view-menu-revision-original')).toHaveAttribute('aria-checked', 'true');
      await page.keyboard.press('Escape');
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

    // libreoffice-thesis.odt: long German headings in Reader + Pages.
    await openDocument(page, 'libreoffice-thesis.odt');
    await page.getByTestId('mobile-more-button').click();
    await expect(page.getByRole('button', { name: 'Reader', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.getByRole('button', { name: 'Pages', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Fit', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expectNoHorizontalPageOverflow(page);
    await expectZeroWorkspaceHorizontalScroll('libreoffice-thesis.odt Pages');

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
      for (const modeLabel of ['Reader', 'Pages'] as const) {
        await page.getByTestId('mobile-more-button').click();
        await page.getByRole('button', { name: modeLabel, exact: true }).click();
        await expectNoHorizontalPageOverflow(page);
        await expectZeroWorkspaceHorizontalScroll(`${file} ${modeLabel}`);
      }
    }
  });
});

test.describe('highlights are tappable in the document', () => {
  test('ieee-two-column-paper.docx — click a highlight to recolor, edit its note, and delete it', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => window.localStorage.clear());
    const stage = await openDocument(page, 'ieee-two-column-paper.docx');

    // Select the first words of a long body paragraph and remember where they are on screen.
    const paragraph = stage.locator('p').filter({ hasText: /.{120,}/ }).first();
    await paragraph.scrollIntoViewIfNeeded();
    const point = await paragraph.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node !== null && (node.textContent ?? '').length < 40) {
        node = walker.nextNode();
      }
      if (node === null) {
        throw new Error('no text node');
      }
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, 24);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      const rect = range.getClientRects()[0]!;
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await expect(page.getByTestId('selection-stats')).toHaveCount(0);
    if (isMobile(page)) {
      await page.getByTestId('mobile-more-button').click();
      await page.getByTestId('highlight-selection').click();
    } else {
      await page.getByRole('button', { name: 'Tools', exact: true }).click();
      await page.getByTestId('highlight-selection').click();
    }
    await expect.poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-amber'))).toBe(true);
    await expect(page.getByTestId('selection-stats')).toHaveCount(0);

    const popover = page.getByTestId('annotation-popover');
    const clickHighlight = async () => {
      await paragraph.scrollIntoViewIfNeeded();
      await page.mouse.click(point.x, point.y);
    };

    // Clicking the painted highlight opens its card with a quote, swatches, and a note field.
    await expect(popover).toHaveCount(0);
    await clickHighlight();
    await expect(popover).toBeVisible();
    await expect(popover.getByRole('heading', { name: 'Highlight' })).toBeVisible();
    await expect(popover.getByTestId('annotation-popover-quote')).not.toBeEmpty();
    await expect(popover.getByRole('button', { name: 'Amber' })).toHaveAttribute('aria-pressed', 'true');
    if (isMobile(page)) {
      const box = await popover.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(391);
      expect(box!.y + box!.height).toBeLessThanOrEqual(845);
    }

    // Add a note.
    const note = popover.getByRole('textbox', { name: 'Highlight note' });
    await note.fill('Key verification theorem');
    await popover.getByRole('button', { name: 'Save note' }).click();
    await expect(popover.getByRole('heading', { name: 'Note' })).toBeVisible();

    // One-tap recolor repaints under the Sky highlight name.
    await popover.getByRole('button', { name: 'Sky' }).click();
    await expect(popover.getByRole('button', { name: 'Sky' })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-sky'))).toBe(true);
    await expect.poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-amber'))).toBe(false);

    // Escape closes; clicking again reopens with the saved note, which can be revised.
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);
    await clickHighlight();
    await expect(popover).toBeVisible();
    await expect(note).toHaveValue('Key verification theorem');
    await note.fill('Key verification theorem (revised)');
    await popover.getByRole('button', { name: 'Close highlight' }).click();
    await expect(popover).toHaveCount(0);
    await clickHighlight();
    await expect(note).toHaveValue('Key verification theorem (revised)');

    // Delete removes the card and the painted highlight.
    await popover.getByRole('button', { name: 'Delete highlight' }).click();
    await expect(popover).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-sky'))).toBe(false);
    await page.mouse.click(point.x, point.y);
    await expect(popover).toHaveCount(0);
  });
});

test.describe('text size controls', () => {
  test('hart-natural-law-thesis.docx — mobile More sheet A+ grows Reflow text with zero horizontal overflow', async ({
    page,
  }) => {
    test.skip(!isMobile(page), 'mobile-only layout assertions');
    await openDocument(page, 'hart-natural-law-thesis.docx');
    const workspace = page.getByRole('main', { name: 'Document' });
    const stageHeight = () =>
      page.getByTestId('document-stage').evaluate((el) => el.getBoundingClientRect().height);
    const expectNoOverflow = async () => {
      await expectNoHorizontalPageOverflow(page);
      const dims = await workspace.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      expect(dims.scrollWidth).toBeLessThanOrEqual(dims.clientWidth + 1);
    };

    await page.getByTestId('mobile-more-button').click();
    const sheet = page.getByTestId('mobile-more-sheet');
    await expect(sheet.getByText('Text size', { exact: true }).first()).toBeVisible();
    const readout = sheet.getByTestId('mobile-zoom-readout');
    await expect(readout).toHaveText('100%');
    const baseHeight = await stageHeight();

    await sheet.getByRole('button', { name: 'Increase text size' }).click();
    await expect(readout).toHaveText('115%');
    await sheet.getByRole('button', { name: 'Increase text size' }).click();
    await sheet.getByRole('button', { name: 'Increase text size' }).click();
    await expect(readout).toHaveText('150%');
    await expectNoOverflow();
    expect(await stageHeight()).toBeGreaterThan(baseHeight);

    await sheet.getByRole('button', { name: 'Decrease text size' }).click();
    await expect(readout).toHaveText('125%');
    await readout.click();
    await expect(readout).toHaveText('100%');

    // Pages swaps the section to Zoom with a Fit toggle.
    await sheet.getByRole('button', { name: 'Pages', exact: true }).click();
    await page.getByTestId('mobile-more-button').click();
    await expect(page.getByTestId('mobile-more-sheet').getByRole('button', { name: 'Zoom in' })).toBeVisible();
    await expect(page.getByTestId('mobile-more-sheet').getByRole('button', { name: 'Fit', exact: true })).toBeVisible();
  });

  test('hart-natural-law-thesis.docx — Display popover Text size stepper changes zoom', async ({ page }) => {
    test.skip(isMobile(page), 'desktop popover anchored to the toolbar button');
    await openDocument(page, 'hart-natural-law-thesis.docx');
    await page.getByTestId('display-menu-button').click();
    const popover = page.getByTestId('display-popover');
    await expect(popover.getByTestId('display-text-readout')).toHaveText('100%');
    await popover.getByTestId('display-text-increase').click();
    await expect(popover.getByTestId('display-text-readout')).toHaveText('115%');
    await popover.getByTestId('display-text-decrease').click();
    await expect(popover.getByTestId('display-text-readout')).toHaveText('100%');
  });
});

test.describe('phone 390×844 landing, status and viewer', () => {
  test('Landing renders cleanly in Spanish and RTL Arabic with zero horizontal overflow and no serious axe violations', async ({
    page,
  }) => {
    test.skip(!isMobile(page), 'phone viewport only');
    expect(page.viewportSize()).toEqual({ width: 390, height: 844 });

    for (const code of ['es', 'ar'] as const) {
      await page.goto('/');
      // Mobile landing header is a single compact row; display & language live in its popover.
      const headerBox = await page.getByRole('banner').boundingBox();
      expect(headerBox?.height ?? 999).toBeLessThanOrEqual(64);
      await page.getByTestId('landing-display-toggle').click();
      await page.getByTestId('language-selector').selectOption(code);
      await expect(page.locator('html')).toHaveAttribute('lang', code);
      await expect(page.locator('html')).toHaveAttribute('dir', code === 'ar' ? 'rtl' : 'ltr');
      await expect(page.getByTestId('language-selector')).toHaveValue(code);
      await page.keyboard.press('Escape');
      // Sample filenames (with .docx/.odt/.pages/.pdf/.xps/.pptx/.odp/.key extensions) are language-invariant across all UI locales.
      const samples = page.locator('#odv-landing-browser');
      await expect(samples.locator('ul > li button')).toHaveCount(24);
      await expect(samples.getByRole('button', { name: /\.docx$/i })).toHaveCount(3);
      await expectNoHorizontalPageOverflow(page);
      await expectNoSeriousAxeViolations(page, `landing (${code}) at 390x844`);
    }
  });

  test('StatusPage (/status) renders at 390×844 with zero horizontal overflow and no serious axe violations', async ({
    page,
  }) => {
    test.skip(!isMobile(page), 'phone viewport only');
    expect(page.viewportSize()).toEqual({ width: 390, height: 844 });

    await page.goto('/status');
    await expect(page.getByRole('heading', { name: 'Status' })).toBeVisible();
    await expect(page.locator('table tbody tr').first()).not.toContainText('Loading report');
    await expectNoHorizontalPageOverflow(page);
    await expectNoSeriousAxeViolations(page, 'status page at 390x844');
  });

  test('Viewer on phone: More sheet → Display & Theme toggles theme, and Escape closes cleanly', async ({
    page,
  }) => {
    test.skip(!isMobile(page), 'phone viewport only');
    expect(page.viewportSize()).toEqual({ width: 390, height: 844 });
    await openDocument(page, 'english-en.docx');

    await page.getByTestId('mobile-more-button').click();
    await expect(page.getByTestId('mobile-more-sheet')).toBeVisible();
    await page.getByTestId('display-menu-button').click();

    const popover = page.getByTestId('display-popover');
    await expect(popover).toBeVisible();
    await popover.getByTestId('theme-dark').click();
    await expect(popover.getByTestId('theme-dark')).toHaveAttribute('aria-pressed', 'true');
    await popover.getByTestId('theme-light').click();
    await expect(popover.getByTestId('theme-light')).toHaveAttribute('aria-pressed', 'true');
    await expectNoHorizontalPageOverflow(page);

    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);

    // Reopen the More sheet and confirm Escape dismisses it too.
    await page.getByTestId('mobile-more-button').click();
    await expect(page.getByTestId('mobile-more-sheet')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('mobile-more-sheet')).toHaveCount(0);
    await expectNoHorizontalPageOverflow(page);
  });
});

/** Slides and fixed pages (KEY, PPTX, XPS, PDF, DOCX) must open inside a phone viewport with no horizontal overflow. */
test.describe('smart Fit-to-Width sizing', () => {
  const FIXED_PAGE_SELECTOR = 'section.odv-slide, .odv-page, .odv-pdf-page';

  test('phone 390×844: KEY, PPTX, XPS, PDF and DOCX open with zero horizontal overflow and nothing past the right edge', async ({
    page,
  }) => {
    test.skip(!isMobile(page), 'phone-only overflow assertions');
    for (const [file, mode] of [
      ['key-python-packaging.key', undefined],
      ['sorbonne-theses-workflow.pptx', undefined],
      ['preprints-phase1-report.xps', 'paginated'],
      ['pdfjs-tracemonkey.pdf', 'paginated'],
      ['ucl-thesis-template.docx', 'paginated'],
    ] as const) {
      await openDocument(page, file, mode);
      const measured = await page.evaluate((selector) => {
        const stage = document.querySelector('[data-testid="document-stage"]');
        const ws = stage?.closest<HTMLElement>('main, [role="main"]');
        const pages = [...(stage?.querySelectorAll<HTMLElement>(selector) ?? [])].filter(
          (el) => el.getBoundingClientRect().width > 0,
        );
        return {
          pageCount: pages.length,
          wsScrollWidth: ws?.scrollWidth ?? -1,
          wsClientWidth: ws?.clientWidth ?? -1,
          docScrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          maxRight: Math.max(0, ...pages.map((el) => el.getBoundingClientRect().right)),
        };
      }, FIXED_PAGE_SELECTOR);
      expect(measured.pageCount, `${file} renders at least one page or slide`).toBeGreaterThan(0);
      expect(
        measured.wsScrollWidth,
        `${file}: workspace must not scroll horizontally`,
      ).toBeLessThanOrEqual(measured.wsClientWidth + 1);
      expect(
        measured.docScrollWidth,
        `${file}: document must not scroll horizontally`,
      ).toBeLessThanOrEqual(measured.innerWidth + 1);
      expect(
        measured.maxRight,
        `${file}: rendered page edge must stay inside the phone viewport`,
      ).toBeLessThanOrEqual(measured.innerWidth);
    }
  });

  test('desktop: KEY and PPTX slides open at a comfortable width and fit the viewport height without clipping', async ({
    page,
  }) => {
    test.skip(isMobile(page), 'desktop width and height assertions');
    for (const file of ['key-python-packaging.key', 'sorbonne-theses-workflow.pptx']) {
      await openDocument(page, file);
      const slide = await page.evaluate(() => {
        const first = document.querySelector<HTMLElement>('[data-testid="document-stage"] section.odv-slide');
        const ws = first?.closest<HTMLElement>('main, [role="main"]');
        const r = first?.getBoundingClientRect();
        return {
          width: r?.width ?? -1,
          height: r?.height ?? -1,
          top: r?.top ?? -1,
          bottom: r?.bottom ?? -1,
          workspaceHeight: ws?.clientHeight ?? -1,
          viewportHeight: window.innerHeight,
        };
      });
      expect(slide.width, `${file}: slide width stays comfortable on desktop`).toBeGreaterThan(0);
      expect(slide.width, `${file}: slide width`).toBeLessThanOrEqual(1040);
      expect(slide.height, `${file}: slide height fits the workspace`).toBeLessThanOrEqual(slide.workspaceHeight);
      expect(slide.bottom, `${file}: slide bottom stays inside the viewport`).toBeLessThanOrEqual(
        slide.viewportHeight,
      );
    }
  });
});
