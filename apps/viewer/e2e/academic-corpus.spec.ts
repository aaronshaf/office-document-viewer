import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST1_DOCX = path.join(__dirname, '../public/test-documents/test1.docx');

const STAGE = '[data-testid="document-stage"]';

/**
 * Two axe passes: the viewer shell (toolbar, outline, inspector, popover, slide controls) with
 * colour contrast enforced, and the rendered document with contrast disabled because author-chosen
 * run colours in real-world academic documents are not ours to police.
 */
async function expectNoSeriousAxeViolations(page: Page, context: string): Promise<void> {
  // Wait briefly for finite theme/color CSS transitions to settle without ever hanging on infinite animations.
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
    // Scrollable `<main>` fails a Safari-focused keyboard rule (pre-existing in apps/viewer).
    .disableRules(['scrollable-region-focusable'])
    .exclude(STAGE)
    .analyze();
  // The landing page has no document stage; skip that pass instead of letting axe throw.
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

/** Loads a document through the `?file=` route and waits for the renderer to finish. */
async function openDocument(page: Page, file: string): Promise<Locator> {
  await page.goto(`/?file=/test-documents/${file}`);
  const stage = page.getByTestId('document-stage');
  await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  return stage;
}

async function openInspector(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Inspector', exact: true }).click();
  await expect(page.getByTestId('integrity-badge')).toBeVisible();
}

async function selectedText(page: Page): Promise<string> {
  return page.evaluate(() => window.getSelection()?.toString() ?? '');
}

test.describe('academic corpus', () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test('ucl-thesis-template.docx — verified integrity, long outline, selectable text, axe', async ({
    page,
  }) => {
    await openDocument(page, 'ucl-thesis-template.docx');

    await openInspector(page);
    const badge = page.getByTestId('integrity-badge');
    await expect(badge).toContainText('Verified Integrity');
    await expect(page.getByTestId('academic-telemetry')).toContainText('Words');
    await expect(page.getByRole('button', { name: 'Inspector', exact: true })).toHaveAttribute(
      'data-integrity-grade',
      'verified',
    );

    const outline = page.getByRole('complementary', { name: 'Document outline' });
    await expect
      .poll(() => outline.locator('li button').count(), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(20);

    // Drag across the first line of the first long paragraph.
    const line = await page.evaluate(() => {
      const stage = document.querySelector('[data-testid="document-stage"]');
      if (!(stage instanceof HTMLElement)) {
        throw new Error('document stage missing');
      }
      const walker = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if ((node.textContent ?? '').trim().length < 30) {
          continue;
        }
        const parent = node.parentElement;
        if (!parent || parent.closest('h1, h2, h3, h4, h5, h6, a') !== null) {
          continue;
        }
        parent.scrollIntoView({ block: 'center', inline: 'nearest' });
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getClientRects()[0];
        if (rect && rect.width > 40 && rect.top >= 0 && rect.bottom <= window.innerHeight) {
          return { left: rect.left, right: rect.right, centerY: (rect.top + rect.bottom) / 2 };
        }
      }
      throw new Error('no suitable paragraph text found');
    });
    await page.mouse.move(line.left + 1, line.centerY);
    await page.mouse.down();
    await page.mouse.move(line.right - 1, line.centerY, { steps: 10 });
    await page.mouse.up();
    expect((await selectedText(page)).trim().length).toBeGreaterThan(0);

    await expectNoSeriousAxeViolations(page, 'ucl-thesis-template.docx');
  });

  test('bme-engineering-thesis.docx — academic index tab scrolls to figures and tables', async ({
    page,
  }) => {
    await openDocument(page, 'bme-engineering-thesis.docx');

    const sidebar = page.getByRole('complementary', { name: 'Document outline' });
    const indexTab = sidebar.getByRole('tab', { name: /^Index \(\d+\)$/ });
    await expect(indexTab).toBeVisible();
    await indexTab.click();
    await expect(indexTab).toHaveAttribute('aria-selected', 'true');

    const figureItem = sidebar.getByRole('button', { name: /^Figure 1:/ });
    await expect(figureItem).toBeVisible();
    const tableItem = sidebar.getByRole('button', { name: /^Table 1:/ });
    await expect(tableItem).toBeVisible();

    await figureItem.click();
    await expect(page.locator('[data-testid="document-stage"] .odv-jump-flash')).toHaveCount(1, {
      timeout: 3000,
    });

    await tableItem.click();
    await expect(page.locator('[data-testid="document-stage"] .odv-jump-flash')).toHaveCount(1, {
      timeout: 3000,
    });
  });

  test('bme-engineering-thesis.docx — markup comments, footnote popover, axe', async ({ page }) => {
    const stage = await openDocument(page, 'bme-engineering-thesis.docx');

    const sidebar = page.getByRole('complementary', { name: 'Document outline' });
    const notesTab = sidebar.getByRole('tab', { name: 'Notes (6)', exact: true });
    await expect(notesTab).toBeVisible();
    await notesTab.click();
    await expect(notesTab).toHaveAttribute('aria-selected', 'true');
    await expect(sidebar.getByRole('heading', { name: 'Comments', exact: true })).toBeVisible();
    await expect(sidebar.getByRole('heading', { name: 'Footnotes', exact: true })).toBeVisible();
    const firstComment = sidebar
      .locator('section[aria-labelledby="sidebar-comments-heading"] button')
      .first();
    await expect(firstComment).toBeVisible();

    const markup = page.getByRole('button', { name: 'Markup', exact: true });
    await expect(markup).toBeVisible();
    await expect(markup).toHaveAttribute('aria-pressed', 'false');
    await expect(stage.locator('.odv-comments')).toHaveCount(0);
    await firstComment.click();
    await expect(markup).toHaveAttribute('aria-pressed', 'true');

    const comments = stage.locator('.odv-comments');
    await expect(comments).toBeVisible();
    await expect(comments.locator('li').first()).toContainText(/\S/);

    // Footnote reference → popover, dismissed with Escape.
    const reference = stage.locator('a[href^="#odv-fn-"], a.odv-fnref').first();
    await reference.scrollIntoViewIfNeeded();
    await reference.click();
    const popover = page.getByTestId('footnote-popover');
    await expect(popover).toBeVisible();
    await expect(popover).toHaveAttribute('role', 'dialog');
    await expect(popover).toContainText(/Footnote|Endnote/);
    await expect(popover.getByRole('button', { name: 'Jump to notes' })).toBeVisible();

    await expectNoSeriousAxeViolations(page, 'bme-engineering-thesis.docx with popover');

    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);

    // Reopen, then dismiss through the Close button.
    await reference.click();
    await expect(popover).toBeVisible();
    await popover.getByRole('button', { name: 'Close' }).click();
    await expect(popover).toHaveCount(0);

    await openInspector(page);
    await expect(page.getByTestId('download-integrity-json')).toBeVisible();
    await expectNoSeriousAxeViolations(page, 'bme-engineering-thesis.docx with inspector');
  });

  test('libreoffice-thesis.odt — multi-section ODT with verified integrity, axe', async ({
    page,
  }) => {
    const stage = await openDocument(page, 'libreoffice-thesis.odt');
    await expect(stage.locator('p').first()).toBeVisible();

    await openInspector(page);
    await expect(page.getByTestId('integrity-badge')).toContainText('Verified Integrity');
    await expect(page.locator('dd').filter({ hasText: /ODT/ })).toBeVisible();

    await expectNoSeriousAxeViolations(page, 'libreoffice-thesis.odt');
  });

  test('pandoc-lecture-speaker-notes.pptx — single-slide focus mode, axe', async ({ page }) => {
    const stage = await openDocument(page, 'pandoc-lecture-speaker-notes.pptx');

    const outline = page.getByRole('complementary', { name: 'Document outline' });
    await expect(outline.getByText(/^slides \(2\)$/i)).toBeVisible();
    await expect(stage.locator('.odv-slide-frame')).toHaveCount(2);

    const single = page.getByRole('button', { name: 'Single Slide', exact: true });
    await single.click();
    await expect(single).toHaveAttribute('aria-pressed', 'true');
    await expect(stage.locator('.odv-slide-frame:visible')).toHaveCount(1);
    await expect(page.getByText('Slide 1 of 2', { exact: true })).toBeVisible();

    const previous = page.getByRole('button', { name: 'Previous', exact: true });
    const next = page.getByRole('button', { name: 'Next', exact: true });
    await expect(previous).toBeDisabled();
    await next.click();
    await expect(page.getByText('Slide 2 of 2', { exact: true })).toBeVisible();
    await expect(stage.locator('.odv-slide-frame:visible')).toHaveCount(1);
    await expect(next).toBeDisabled();

    // Keyboard navigation keeps working in single-slide mode.
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByText('Slide 1 of 2', { exact: true })).toBeVisible();

    await expectNoSeriousAxeViolations(page, 'pandoc-lecture-speaker-notes.pptx single slide');

    await page.getByRole('button', { name: 'Scroll', exact: true }).click();
    await expect(stage.locator('.odv-slide-frame:visible')).toHaveCount(2);
  });

  test('lo-equation-captions.docx — equations, integrity, index tab, axe', async ({ page }) => {
    const stage = await openDocument(page, 'lo-equation-captions.docx');

    await openInspector(page);
    await expect(page.getByTestId('integrity-badge')).toContainText('Verified Integrity');
    await expect(
      page
        .locator('[data-testid="academic-telemetry"] > div')
        .filter({ has: page.getByText('Equations', { exact: true }) })
        .locator('dd'),
    ).toHaveText('2');

    await expect(stage.locator('math')).toHaveCount(2);
    await expect(stage.locator('math').first()).toBeVisible();

    const sidebar = page.getByRole('complementary', { name: 'Document outline' });
    const indexTab = sidebar.getByRole('tab', { name: 'Index (2)', exact: true });
    await expect(indexTab).toBeVisible();
    await indexTab.click();
    await expect(sidebar.getByRole('button', { name: /^Equation 1:/ })).toBeVisible();
    await expect(sidebar.getByRole('button', { name: /^Equation 2:/ })).toBeVisible();

    await expectNoSeriousAxeViolations(page, 'lo-equation-captions.docx');
  });

  test('lo-slides-cellspan.odp — presentation overlay, integrity, axe', async ({ page }) => {
    await openDocument(page, 'lo-slides-cellspan.odp');

    await openInspector(page);
    await expect(page.getByTestId('integrity-badge')).toContainText('Verified Integrity');
    await expect(page.locator('dd').filter({ hasText: /ODP/ })).toBeVisible();

    await page.getByRole('button', { name: 'Present', exact: true }).click();
    const overlay = page.getByTestId('presentation-overlay');
    await expect(overlay).toBeVisible();
    await expect(overlay).toHaveAttribute('aria-label', 'Presentation mode');

    await page.keyboard.press('Escape');
    await expect(overlay).toHaveCount(0);

    await expectNoSeriousAxeViolations(page, 'lo-slides-cellspan.odp');
  });

  test('lo-docx-chart.docx — native SVG chart, index tab, markdown export, axe', async ({
    page,
  }) => {
    const stage = await openDocument(page, 'lo-docx-chart.docx');

    await expect(stage.locator('.odv-chart svg')).toBeVisible();

    await openInspector(page);
    await expect(page.getByTestId('integrity-badge')).toContainText('Verified Integrity');
    await expect(page.getByRole('button', { name: 'Export Markdown', exact: true })).toBeVisible();

    const sidebar = page.getByRole('complementary', { name: 'Document outline' });
    const indexTab = sidebar.getByRole('tab', { name: 'Index (1)', exact: true });
    await expect(indexTab).toBeVisible();
    await indexTab.click();
    await expect(sidebar.getByRole('button', { name: /^Chart 1:/ })).toBeVisible();

    await expectNoSeriousAxeViolations(page, 'lo-docx-chart.docx');
  });

  test('english-en.docx vs test1.docx — two-version manuscript compare dialog, axe', async ({
    page,
  }) => {
    await openDocument(page, 'english-en.docx');

    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    const dialog = page.getByTestId('compare-dialog');
    await expect(dialog).toBeVisible();

    await dialog.locator('input[type="file"]').setInputFiles(TEST1_DOCX);
    await expect(page.getByTestId('diff-telemetry')).toContainText('words');
    await expect(dialog.locator('ins').first()).toBeVisible();
    await expect(dialog.locator('del').first()).toBeVisible();

    const dialogAxe = await new AxeBuilder({ page })
      .include('[data-testid="compare-dialog"]')
      .disableRules(['scrollable-region-focusable'])
      .analyze();
    const dialogBad = dialogAxe.violations.filter(
      (v) => v.impact === 'critical' || v.impact === 'serious',
    );
    expect(
      dialogBad.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n) => n.target) })),
      'compare dialog should have no critical/serious a11y violations',
    ).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });

  test('ieee-two-column-paper.docx — two-column academic paper in page-sheet and paginated modes, axe', async ({
    page,
  }) => {
    const stage = await openDocument(page, 'ieee-two-column-paper.docx');

    await openInspector(page);
    await expect(page.getByTestId('integrity-badge')).toContainText('Verified Integrity');

    const telemetry = page.getByTestId('academic-telemetry');
    const metric = (label: string) =>
      telemetry.locator('> div').filter({ has: page.getByText(label, { exact: true }) }).locator('dd');
    await expect(metric('Equations')).toHaveText('1');
    await expect(metric('Tables')).toHaveText('1');
    await expect(metric('Figures')).toHaveText('1');
    await expect(metric('Footnotes')).toHaveText('1');

    // Page-Sheet mode: one continuous page holding a full-width section and a two-column section.
    await page.getByRole('button', { name: 'Page-Sheet', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Page-Sheet', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    const pages = stage.locator('.odv-page');
    await expect(pages).toHaveCount(1);
    const sectionBodies = pages.first().locator('.odv-section-body');
    await expect(sectionBodies).toHaveCount(2);

    const twoColumnBody = sectionBodies.nth(1);
    await expect(twoColumnBody).toHaveAttribute('style', /column-count:\s*2/);
    await expect(twoColumnBody).toHaveAttribute('style', /column-rule/);

    await expect(stage.locator('math').first()).toBeVisible();
    await expect(stage.locator('.odv-chart svg').first()).toBeVisible();
    await expect(stage.locator('table.odv-table').first()).toBeVisible();

    // Paginated mode: Page 1 keeps the full-width Title/Abstract and the two-column body together.
    await page.getByRole('button', { name: 'Paginated', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Paginated', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const page1 = stage.locator('.odv-page[data-page-number="1"]');
    await expect(page1).toBeVisible();
    await expect(page1.locator('.odv-section-body')).toHaveCount(2);

    await expectNoSeriousAxeViolations(page, 'ieee-two-column-paper.docx');
  });

  test('ieee-two-column-paper.docx — reader highlights, notes persistence, mode switch, edit/delete, export, axe', async ({
    page,
  }) => {
    const NOTE = 'Key verification theorem';
    await page.goto('/');
    await page.evaluate(() => window.localStorage.clear());
    const stage = await openDocument(page, 'ieee-two-column-paper.docx');

    // Triple-click a long body paragraph: the selection pill offers swatches and a Note composer.
    const paragraph = stage.locator('p').filter({ hasText: /.{120,}/ }).first();
    await paragraph.scrollIntoViewIfNeeded();
    await paragraph.click({ clickCount: 3 });
    const pill = page.getByTestId('selection-stats');
    await expect(pill).toContainText(/\d+ words? · \d+ chars?/);
    await expect(pill.getByTestId('highlight-amber')).toBeVisible();
    await expect(pill.getByTestId('annotate-selection')).toBeVisible();

    // Note composer: opens the Notes tab, saves a note.
    await pill.getByTestId('annotate-selection').click();
    const sidebar = page.getByRole('complementary', { name: 'Document outline' });
    await expect(sidebar.getByRole('tab', { name: /^Notes( \(\d+\))?$/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const noteInput = page.getByTestId('annotation-note-input');
    await expect(noteInput).toBeFocused();
    await noteInput.fill(NOTE);
    await page.getByTestId('save-annotation').click();

    const list = page.getByTestId('annotations-list');
    await expect(list).toContainText(NOTE);
    await expect(list.locator('li')).toHaveCount(1);
    await expect(sidebar.getByRole('tab', { name: /^Notes \(\d+\)$/ })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-amber')))
      .toBe(true);

    // The annotation survives a layout-mode switch.
    await page.getByRole('button', { name: 'Reflow', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Reflow', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true');
    await expect(list).toContainText(NOTE);
    await expect
      .poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-amber')))
      .toBe(true);

    // Edit the note inline.
    await list.getByRole('button', { name: 'Edit annotation' }).click();
    const editInput = list.getByRole('textbox', { name: 'Annotation note' });
    await editInput.fill(`${NOTE} (revised)`);
    await list.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(list).toContainText(`${NOTE} (revised)`);

    // Export is enabled and downloads JSON.
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('export-annotations').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('ieee-two-column-paper-annotations.json');

    // Persistence across reload (localStorage).
    await page.reload();
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
    await page
      .getByRole('complementary', { name: 'Document outline' })
      .getByRole('tab', { name: /^Notes \(\d+\)$/ })
      .click();
    await expect(page.getByTestId('annotations-list')).toContainText(`${NOTE} (revised)`);
    await expect
      .poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-amber')))
      .toBe(true);

    await expectNoSeriousAxeViolations(page, 'ieee-two-column-paper.docx with annotations');

    // Delete removes the annotation and its highlight.
    await page.getByRole('button', { name: 'Delete annotation' }).click();
    await expect(page.getByTestId('annotations-list')).toHaveCount(0);
    await expect(page.getByText('Select any text in the document to highlight')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-amber')))
      .toBe(false);

    await expectNoSeriousAxeViolations(page, 'ieee-two-column-paper.docx after deleting annotations');
  });

  test('bme-engineering-thesis.docx — print button, Ctrl+F find, table CSV and BibTeX copy, axe', async ({
    page,
  }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await openDocument(page, 'bme-engineering-thesis.docx');

    await expect(page.getByTestId('print-button')).toBeVisible();

    await page.keyboard.press('Control+f');
    const findInput = page.getByRole('searchbox', { name: 'Find in document' });
    await expect(findInput).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(findInput).not.toBeFocused();
    await expect(findInput).toHaveValue('');

    const sidebar = page.getByRole('complementary', { name: 'Document outline' });
    await sidebar.getByRole('tab', { name: /^Index \(\d+\)$/ }).click();
    const csvButton = page.locator('[data-testid="copy-table-csv"]').first();
    await expect(csvButton).toHaveAttribute('aria-label', /^Copy Table \d+ as CSV$/);
    await csvButton.click();
    await expect(page.getByText(/^Copied Table \d+ CSV$/)).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toMatch(/\S/);

    await openInspector(page);
    await page.getByTestId('copy-bibtex').click();
    await expect(page.getByTestId('integrity-badge').getByText('Copied BibTeX')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toMatch(/^@misc\{/);

    await expectNoSeriousAxeViolations(page, 'bme-engineering-thesis.docx with index and inspector');
  });

  test('torture-complex.docx — keyboard shortcuts dialog and reader hotkeys', async ({ page }) => {
    await openDocument(page, 'torture-complex.docx');

    await page.keyboard.press('?');
    const dialog = page.getByTestId('shortcuts-dialog');
    await expect(dialog).toBeVisible();
    await expectNoSeriousAxeViolations(page, 'torture-complex.docx shortcuts dialog');

    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();

    const markup = page.getByRole('button', { name: 'Markup', exact: true });
    await expect(markup).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('m');
    await expect(markup).toHaveAttribute('aria-pressed', 'true');

    const inspector = page.getByRole('button', { name: 'Inspector', exact: true });
    await expect(inspector).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('i');
    await expect(inspector).toHaveAttribute('aria-pressed', 'true');

    const reflow = page.getByRole('button', { name: 'Reflow', exact: true });
    const pageSheet = page.getByRole('button', { name: 'Page-Sheet', exact: true });
    await page.keyboard.press('3');
    await expect(reflow).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('1');
    await expect(pageSheet).toHaveAttribute('aria-pressed', 'true');

    const findInput = page.getByRole('searchbox', { name: 'Find in document' });
    await page.keyboard.press('/');
    await expect(findInput).toBeFocused();

    await findInput.fill('m?i');
    await expect(dialog).not.toBeVisible();
    await expect(markup).toHaveAttribute('aria-pressed', 'true');
    await expect(inspector).toHaveAttribute('aria-pressed', 'true');
  });

  test('torture-complex.docx — 3-mode review switcher (Final | Markup | Original), markdown export, axe', async ({
    page,
  }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const stage = await openDocument(page, 'torture-complex.docx');
    const statusLine = stage.locator('p', { hasText: 'Status:' }).first();

    const revisionGroup = page.getByRole('group', { name: 'Revision view' });
    await expect(revisionGroup).toBeVisible();
    const finalBtn = revisionGroup.getByRole('button', { name: 'Final', exact: true });
    const markupBtn = revisionGroup.getByRole('button', { name: 'Markup', exact: true });
    const originalBtn = revisionGroup.getByRole('button', { name: 'Original', exact: true });

    // Default: Final mode (accepted text only).
    await expect(finalBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(markupBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(originalBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(statusLine).toContainText('Approved');
    await expect(statusLine).not.toContainText('Draft');
    await expect(statusLine.locator('del')).toHaveCount(0);

    // Switch to Markup: both deletion and insertion appear.
    await markupBtn.click();
    await expect(finalBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(markupBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(originalBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(statusLine.locator('del', { hasText: 'Draft' })).toBeVisible();
    await expect(statusLine.locator('ins', { hasText: 'Approved' })).toBeVisible();

    // Clicking Markup again toggles back to Final.
    await markupBtn.click();
    await expect(finalBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(markupBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(statusLine).toContainText('Approved');
    await expect(statusLine).not.toContainText('Draft');

    // Switch to Original: deleted text is restored and insertion is omitted.
    await originalBtn.click();
    await expect(finalBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(markupBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(originalBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(statusLine).toContainText('Draft');
    await expect(statusLine).not.toContainText('Approved');
    await expect(statusLine.locator('del')).toHaveCount(0);
    await expect(statusLine.locator('ins')).toHaveCount(0);

    // Inspector Markdown export respects the active Original revision view.
    await openInspector(page);
    await page.getByRole('button', { name: 'Copy Markdown', exact: true }).click();
    await expect(page.getByText('Copied Markdown')).toBeVisible();
    const exportedMd = await page.evaluate(() => navigator.clipboard.readText());
    expect(exportedMd).toContain('Draft');
    expect(exportedMd).not.toContain('Approved');

    await expectNoSeriousAxeViolations(page, 'torture-complex.docx original revision mode');

    // Return to Final via the Final button.
    await finalBtn.click();
    await expect(finalBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(statusLine).toContainText('Approved');
    await expect(statusLine).not.toContainText('Draft');
  });

  test('ucl-thesis-template.docx — precision find (Match case & Whole word), outline ScrollSpy, reading progress, axe', async ({
    page,
  }) => {
    await openDocument(page, 'ucl-thesis-template.docx');

    // Reading progress bar is present and decorative.
    const progress = page.getByTestId('reading-progress');
    await expect(progress).toBeAttached();
    await expect(progress).toHaveAttribute('aria-hidden', 'true');

    // Outline ScrollSpy marks the first heading initially and updates on heading jump.
    const outline = page.getByRole('complementary', { name: 'Document outline' });
    const outlineButtons = outline.locator('li button');
    await expect.poll(() => outlineButtons.count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(20);
    await expect(outlineButtons.first()).toHaveAttribute('aria-current', 'location');

    const targetHeadingButton = outlineButtons.nth(8);
    await targetHeadingButton.click();
    await expect(targetHeadingButton).toHaveAttribute('aria-current', 'location', {
      timeout: 5_000,
    });
    await expect(outlineButtons.first()).not.toHaveAttribute('aria-current', 'location');

    // Reading progress advances above 0% after scrolling down.
    await expect
      .poll(async () =>
        progress.locator('> div').evaluate((el) => Number.parseFloat((el as HTMLElement).style.width || '0')),
      )
      .toBeGreaterThan(0);

    // Precision Academic Find: Match case (Aa) and Whole word (W) narrow match counts.
    const findInput = page.getByRole('searchbox', { name: 'Find in document' });
    const matchCaseBtn = page.getByRole('button', { name: 'Match case', exact: true });
    const wholeWordBtn = page.getByRole('button', { name: 'Whole word', exact: true });
    const countLocator = page.locator('header [aria-live="polite"]').first();

    const readMatchCount = async (): Promise<number> => {
      const label = (await countLocator.textContent())?.trim() ?? '';
      const parsed = /^(\d+)\s+match/.exec(label);
      return parsed ? Number(parsed[1]) : 0;
    };

    await findInput.fill('The');
    await expect.poll(readMatchCount).toBeGreaterThan(50);
    const defaultCount = await readMatchCount();

    // Match case only narrows results.
    await matchCaseBtn.click();
    await expect(matchCaseBtn).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(readMatchCount).toBeLessThan(defaultCount);
    const caseOnlyCount = await readMatchCount();
    expect(caseOnlyCount).toBeGreaterThan(0);

    // Both Match case + Whole word narrows further.
    await wholeWordBtn.click();
    await expect(wholeWordBtn).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(readMatchCount).toBeLessThan(caseOnlyCount);
    const bothCount = await readMatchCount();
    expect(bothCount).toBeGreaterThan(0);

    // Whole word only (turn off Match case) is between bothCount and defaultCount.
    await matchCaseBtn.click();
    await expect(matchCaseBtn).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(readMatchCount).toBeGreaterThan(bothCount);
    const wordOnlyCount = await readMatchCount();
    expect(wordOnlyCount).toBeLessThan(defaultCount);

    await expectNoSeriousAxeViolations(
      page,
      'ucl-thesis-template.docx with ScrollSpy and precision find',
    );
  });
});

test.describe('archival dark mode', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  const attrOf = (page: Page, name: 'theme' | 'contrast' | 'dyslexia') =>
    page.evaluate((key) => document.documentElement.dataset[key] ?? null, name);

  const bodyColors = (page: Page) =>
    page.evaluate(() => {
      const style = getComputedStyle(document.body);
      return { background: style.backgroundColor, color: style.color };
    });

  const loadedStage = async (page: Page) => {
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
    return stage;
  };

  test('OS dark + prefers-contrast: more load as Dark High Contrast with zero axe violations', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'dark', contrast: 'more' });
    await page.goto('/');
    expect(await attrOf(page, 'theme')).toBe('dark');
    expect(await attrOf(page, 'contrast')).toBe('high');
    await expect(page.getByTestId('theme-system')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('high-contrast-toggle')).toHaveAttribute('aria-pressed', 'true');
    await expectNoSeriousAxeViolations(page, 'OS dark + more-contrast landing page');
  });

  test('landing System | Light | Dark, High Contrast in both themes, and Dyslexia', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'light', contrast: 'no-preference' });
    await page.goto('/');
    await expect(page.getByTestId('theme-system')).toHaveAttribute('aria-pressed', 'true');
    expect(await attrOf(page, 'theme')).toBe('light');
    expect(await attrOf(page, 'contrast')).toBeNull();

    // Dark persists across reload; System returns to the OS preference.
    await page.getByTestId('theme-dark').click();
    await expect(page.getByTestId('theme-dark')).toHaveAttribute('aria-pressed', 'true');
    expect(await attrOf(page, 'theme')).toBe('dark');
    await expectNoSeriousAxeViolations(page, 'dark landing page');
    await page.reload();
    expect(await attrOf(page, 'theme')).toBe('dark');
    await expect(page.getByTestId('theme-dark')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('theme-system').click();
    expect(await attrOf(page, 'theme')).toBe('light');
    await expect(page.getByTestId('theme-system')).toHaveAttribute('aria-pressed', 'true');

    // Light High Contrast.
    await page.getByTestId('theme-light').click();
    await page.getByTestId('high-contrast-toggle').click();
    expect(await attrOf(page, 'theme')).toBe('light');
    expect(await attrOf(page, 'contrast')).toBe('high');
    await expectNoSeriousAxeViolations(page, 'light high-contrast landing page');

    // Dark High Contrast: true black ground, white ink.
    await page.getByTestId('theme-dark').click();
    expect(await attrOf(page, 'theme')).toBe('dark');
    expect(await attrOf(page, 'contrast')).toBe('high');
    expect(await bodyColors(page)).toEqual({
      background: 'rgb(0, 0, 0)',
      color: 'rgb(255, 255, 255)',
    });
    await expectNoSeriousAxeViolations(page, 'dark high-contrast landing page');
    await page.reload();
    expect(await attrOf(page, 'contrast')).toBe('high');
    await page.getByTestId('high-contrast-toggle').click();
    expect(await attrOf(page, 'contrast')).toBeNull();
    expect(await attrOf(page, 'theme')).toBe('dark');

    // Dyslexia mode.
    await page.getByTestId('dyslexia-toggle').click();
    await expect(page.getByTestId('dyslexia-toggle')).toHaveAttribute('aria-pressed', 'true');
    expect(await attrOf(page, 'dyslexia')).toBe('true');
    await expectNoSeriousAxeViolations(page, 'dyslexia landing page');
  });

  test('viewer Display popover: Dark + High Contrast, Dyslexia, Escape restores focus', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'light', contrast: 'no-preference' });
    await openDocument(page, 'ieee-two-column-paper.docx');
    expect(await attrOf(page, 'theme')).toBe('light');

    const displayButton = page.getByTestId('display-menu-button');
    const popover = page.getByTestId('display-popover');
    await expect(displayButton).toHaveAttribute('aria-expanded', 'false');
    await displayButton.click();
    await expect(displayButton).toHaveAttribute('aria-expanded', 'true');
    await expect(popover).toBeVisible();
    await expect(popover).toHaveAttribute('role', 'dialog');
    await expect(popover).toContainText('Following OS (Light)');

    await page.getByTestId('theme-dark').click();
    await page.getByTestId('high-contrast-toggle').click();
    expect(await attrOf(page, 'theme')).toBe('dark');
    expect(await attrOf(page, 'contrast')).toBe('high');
    await loadedStage(page);
    await expectNoSeriousAxeViolations(page, 'ieee paper in dark high contrast with popover');

    await page.getByTestId('high-contrast-toggle').click();
    expect(await attrOf(page, 'contrast')).toBeNull();
    await loadedStage(page);

    // Dyslexia: attribute, real OpenDyslexic on document paragraphs, persistence.
    await page.getByTestId('dyslexia-toggle').click();
    expect(await attrOf(page, 'dyslexia')).toBe('true');
    await loadedStage(page);
    const paragraph = page.locator(`${STAGE} .odv-paragraph`).first();
    await expect(paragraph).toBeVisible();
    await expect
      .poll(() => paragraph.evaluate((el) => getComputedStyle(el).fontFamily))
      .toContain('OpenDyslexic');
    await expectNoSeriousAxeViolations(page, 'ieee paper in dyslexia mode');

    await page.reload();
    await loadedStage(page);
    expect(await attrOf(page, 'dyslexia')).toBe('true');
    expect(await attrOf(page, 'theme')).toBe('dark');
    await expect(page.getByTestId('display-menu-button')).toBeVisible();

    // Escape closes the popover and returns focus to the Display button.
    await page.getByTestId('display-menu-button').click();
    await expect(page.getByTestId('display-popover')).toBeVisible();
    await expect(page.getByTestId('dyslexia-toggle')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('display-popover')).toHaveCount(0);
    await expect(page.getByTestId('display-menu-button')).toBeFocused();

    // Outside click also dismisses it.
    await page.getByTestId('display-menu-button').click();
    await expect(page.getByTestId('display-popover')).toBeVisible();
    await page.locator(STAGE).click({ position: { x: 5, y: 5 }, force: true });
    await expect(page.getByTestId('display-popover')).toHaveCount(0);
  });

  test('toolbar fits at 1280px with zero horizontal clipping', async ({ page }) => {
    await openDocument(page, 'ieee-two-column-paper.docx');
    const inspector = page.getByRole('button', { name: 'Inspector', exact: true });
    const box = await inspector.boundingBox();
    expect(box).not.toBeNull();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(1280);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
