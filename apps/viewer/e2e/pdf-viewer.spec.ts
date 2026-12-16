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
  test('direct ?file= URL shows viewer loading shell without flashing Landing', async ({ page }) => {
    // Delay the PDF response briefly so the initial loading state is observable.
    await page.route('**/samples/iso-32000-pdf-showcase.pdf', async (route) => {
      await new Promise((r) => setTimeout(r, 200));
      await route.continue();
    });
    await page.goto(`/?file=${encodeURIComponent(SAMPLE)}`);
    await expect(page.getByTestId('document-loading-shell')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Office Document Viewer' })).toHaveCount(0);
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  });

  test('opens with verified integrity, three pages and readable text', async ({ page }) => {
    const stage = await openShowcase(page);
    await expect(page.getByTestId('inspector-trigger')).toHaveAttribute(
      'data-integrity-grade',
      'verified',
    );
    await expect(stage.locator('#odv-pdf-page-1')).toBeAttached();
    await expect(stage.locator('#odv-pdf-page-3')).toBeAttached();
    await expect(stage).toContainText('Document Structure');
    await expect(page.getByText('Page 1 of 3', { exact: true })).toBeVisible();
    // Desktop viewport has room for actual size: default to 100%, never upscale beyond 100%.
    await expect(page.getByRole('group', { name: 'Zoom' }).getByText('100%', { exact: true })).toBeVisible();
  });

  test('Outline starts collapsed by default, lists bookmarks when opened, and jumps to target page', async ({ page }) => {
    const stage = await openShowcase(page);
    await expect(page.getByRole('complementary', { name: 'Document outline' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    const outline = page.getByRole('complementary', { name: 'Document outline' });
    await expect(outline.getByRole('button', { name: '1. Document Structure' })).toBeVisible();
    await expect(outline.getByRole('button', { name: '1.2 Navigation' })).toBeVisible();
    await expect(outline.getByRole('button', { name: '2. Vector Graphics' })).toBeVisible();

    await outline.getByRole('button', { name: '3. Interactive Forms' }).click();
    await expect(page.getByText('Page 3 of 3', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(stage.locator('#odv-pdf-page-3')).toBeInViewport();

    // Jumping via outline must never programmatically scroll the outer viewer shell or lift the footer bar.
    const layoutCheck = await page.evaluate(() => {
      const footer = document.querySelector('footer[aria-label="Document status"]');
      const viewer = footer?.parentElement ?? null;
      const rect = footer?.getBoundingClientRect();
      return {
        viewerScrollTop: viewer?.scrollTop ?? -1,
        footerBottom: rect ? Math.round(rect.bottom) : -1,
        viewportHeight: window.innerHeight,
      };
    });
    expect(layoutCheck.viewerScrollTop).toBe(0);
    expect(Math.abs(layoutCheck.footerBottom - layoutCheck.viewportHeight)).toBeLessThanOrEqual(1);
  });

  test('Reflow mode shows the extracted text and can return to Pages', async ({ page }) => {
    const stage = await openShowcase(page);
    const layout = page.getByRole('group', { name: 'Layout' });
    await layout.getByRole('button', { name: 'Reader' }).click();
    await expect(layout.getByRole('button', { name: 'Reader' })).toHaveAttribute('aria-pressed', 'true');
    await expect(stage).toContainText('Vector Graphics');
    // De-hyphenated reflow text (no raw "anno- tations" line-break artifact).
    await expect(stage).toContainText('annotations');
    // Light banner ink (#ffffff / pale blue) is stripped in light Reflow mode so the title stays readable.
    const titleColor = await stage.getByText('ISO 32000 PDF Showcase').first().evaluate((el) => getComputedStyle(el).color);
    expect(titleColor).not.toBe('rgb(255, 255, 255)');
    // Display button remains completely inside the viewport (toolbar never overflows when Reflow is active).
    const displayBox = await page.getByTestId('display-menu-button').boundingBox();
    const vpWidth = page.viewportSize()?.width ?? 1280;
    expect(displayBox).not.toBeNull();
    expect(displayBox!.x + displayBox!.width).toBeLessThanOrEqual(vpWidth);

    // PDFs expose a clean two-mode switcher: Pages | Reflow (no redundant Page-Sheet / Paginated).
    await expect(layout.getByRole('button', { name: 'Page-Sheet' })).toHaveCount(0);
    await expect(layout.getByRole('button', { name: 'Pages' })).toBeVisible();
    await layout.getByRole('button', { name: 'Pages' }).click();
    await expect(layout.getByRole('button', { name: 'Pages' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(layout.getByRole('button', { name: 'Reader' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(stage.locator('#odv-pdf-page-1')).toBeAttached();
  });

  test('Inspector reports PDF metadata and telemetry', async ({
    page,
  }) => {
    await openShowcase(page);
    // Open Inspector via View menu (and confirm it is no longer a prominent top-right header pill).
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: /Document inspector/ }).click();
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
    await page.getByTestId('inspector-trigger').click();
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
      await expect(page.getByTestId('inspector-trigger')).toHaveAttribute(
        'data-integrity-grade',
        item.grade,
      );
    }
  });

  test.describe('intelligent text selection', () => {
    const RFC = '/test-documents/rfc9457-problem-details.pdf';

    async function openRfc(page: Page) {
      await page.goto('/');
      await page.evaluate(() => window.localStorage.clear());
      await page.goto(`/?file=${RFC}`);
      const stage = page.getByTestId('document-stage');
      await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
      await stage.locator('#odv-pdf-page-1 .odv-pdf-span').first().waitFor();
      return stage;
    }

    /** Selects from the start of the nth page-1 span to the end of the (n + count - 1)th. */
    async function selectSpans(page: Page, from: number, count: number) {
      await page.evaluate(
        ({ from, count }) => {
          const spans = Array.from(
            document.querySelectorAll('#odv-pdf-page-1 .odv-pdf-span'),
          ).filter((el) => (el.textContent ?? '').trim() !== '');
          const first = spans[from]!;
          const last = spans[from + count - 1]!;
          const range = document.createRange();
          range.setStart(first.firstChild!, 0);
          range.setEnd(last.firstChild!, (last.textContent ?? '').length);
          const selection = window.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
        },
        { from, count },
      );
    }

    test('selecting across spans stays quiet (no floating popover) and exposes quote, lines, highlight and note in Tools', async ({ page }) => {
      await openRfc(page);
      await selectSpans(page, 0, 4);
      await expect(page.getByTestId('selection-stats')).toHaveCount(0);
      await page.getByRole('button', { name: 'Tools', exact: true }).click();
      const menu = page.getByRole('menu', { name: 'Tools' });
      await expect(menu.getByTestId('copy-pdf-quote')).toBeVisible();
      await expect(menu.getByTestId('copy-pdf-lines')).toBeVisible();
      await expect(menu.getByTestId('highlight-selection')).toBeVisible();
      await expect(menu.getByTestId('annotate-selection')).toBeVisible();
    });

    test('Find selected text in Tools populates the find bar and shows matches', async ({ page }) => {
      await openRfc(page);
      const word = await page.evaluate(() => {
        const span = Array.from(document.querySelectorAll('#odv-pdf-page-1 .odv-pdf-span')).find(
          (el) => /^[A-Za-z]{6,}$/.test((el.textContent ?? '').trim()),
        );
        if (!span) {
          throw new Error('no single-word span');
        }
        const range = document.createRange();
        range.selectNodeContents(span);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        return (span.textContent ?? '').trim();
      });
      await page.getByRole('button', { name: 'Tools', exact: true }).click();
      await page.getByTestId('find-selection').click();
      await expect(page.getByRole('searchbox', { name: 'Find in document' })).toHaveValue(word);
      await expect.poll(() => page.evaluate(() => CSS.highlights.has('odv-find'))).toBe(true);
      await expect(page.locator('[aria-live="polite"]').filter({ hasText: /\d+\s*(of|\/)\s*\d+|match/i }).first()).toBeVisible();
    });

    test('highlighting a selected passage persists it in the Comments panel', async ({ page }) => {
      await openRfc(page);
      await selectSpans(page, 0, 4);
      await page.getByRole('button', { name: 'Tools', exact: true }).click();
      await page.getByTestId('highlight-selection').click();
      await expect.poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-amber'))).toBe(true);
      const notesTrigger = page.getByTestId('notes-trigger');
      await expect(notesTrigger).toBeVisible();
      await expect(notesTrigger).toHaveAttribute('aria-label', 'Comments (1)');
      await notesTrigger.click();
      const commentsPanel = page.getByRole('complementary', { name: 'Comments', exact: true });
      await expect(commentsPanel).toBeVisible();
      await expect(commentsPanel.getByTestId('annotations-list').locator('li')).toHaveCount(1);
      await page.reload();
      await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
        timeout: 45_000,
      });
      await expect.poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-amber'))).toBe(true);
    });

    test('Comments panel lists comments only: a footnote-heavy DOCX shows zero footnotes', async ({ page }) => {
      await page.goto('/');
      await page.evaluate(() => window.localStorage.clear());
      await page.goto('/?file=/test-documents/hart-natural-law-thesis.docx');
      const stage = page.getByTestId('document-stage');
      await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
      // The footnotes are rendered on the pages themselves...
      await expect(stage.locator('.odv-fnref, [id^="odv-fnref-"]').first()).toBeAttached();
      // ...so the Comments panel has no footnote or endnote sections and no filter bar.
      await page.getByTestId('notes-trigger').click();
      const commentsPanel = page.getByRole('complementary', { name: 'Comments', exact: true });
      await expect(commentsPanel).toBeVisible();
      await expect(commentsPanel.getByRole('heading', { name: 'Footnotes', exact: true })).toHaveCount(0);
      await expect(commentsPanel.getByRole('heading', { name: 'Endnotes', exact: true })).toHaveCount(0);
      await expect(commentsPanel.getByText(/^Footnote \d+$/)).toHaveCount(0);
      await expect(commentsPanel.getByRole('group', { name: 'Filter notes' })).toHaveCount(0);
      await expect(commentsPanel.getByTestId('comments-empty')).toHaveText(
        'No comments yet. Select text to add a comment.',
      );
      await expect(page.getByTestId('notes-trigger')).toHaveAttribute('aria-label', 'Comments');
    });

    test('an emoji reaction shows a margin pill beside the page while Comments is closed; clicking removes it', async ({ page }) => {
      await openRfc(page);
      await expect(page.getByTestId('comments-panel')).toHaveCount(0);

      // First reaction: a pill appears in the right margin immediately, with the panel still closed.
      await selectSpans(page, 0, 4);
      await page.getByTestId('margin-selection-pill').getByTestId('margin-add-reaction').click();
      await page.getByTestId('margin-selection-pill').getByRole('button', { name: 'React with 😄' }).click();
      await expect(page.getByTestId('comments-panel')).toHaveCount(0);
      const pill = page.getByTestId('margin-reaction-pill');
      await expect(pill).toHaveCount(1);
      await expect(pill).toContainText('😄');
      await expect(pill).toContainText('1');
      await expect(pill).toHaveAttribute('aria-label', /^Reaction 😄 \(1\) on .+ — click to remove$/);
      // Reaction-only pills are not Comments-panel cards.
      await expect(page.getByTestId('notes-trigger')).toHaveAttribute('aria-label', 'Comments');

      // Same emoji on the same passage merges into one pill with a count.
      await selectSpans(page, 0, 4);
      await page.getByTestId('margin-selection-pill').getByTestId('margin-add-reaction').click();
      await page.getByTestId('margin-selection-pill').getByRole('button', { name: 'React with 😄' }).click();
      await expect(pill).toHaveCount(1);
      await expect(pill).toContainText('2');

      // Clicking the pill removes one reaction at a time, then the pill is gone.
      await pill.click();
      await expect(pill).toContainText('1');
      await pill.click();
      await expect(pill).toHaveCount(0);
      await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true');
    });

    test('triple-click selects the whole visual paragraph', async ({ page }) => {
      await openRfc(page);
      const span = page
        .locator('#odv-pdf-page-1 .odv-pdf-span[data-pdf-para]')
        .filter({ hasText: /\w{4,}/ })
        .nth(3);
      await span.scrollIntoViewIfNeeded();
      const para = await span.getAttribute('data-pdf-para');
      await span.click({ clickCount: 3 });
      await expect(page.getByTestId('selection-stats')).toHaveCount(0);
      const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
      const expected = await page.evaluate(
        (p) =>
          Array.from(document.querySelectorAll(`#odv-pdf-page-1 .odv-pdf-span[data-pdf-para="${p}"]`))
            .map((el) => el.textContent ?? '')
            .join(''),
        para,
      );
      expect(selected.replace(/\s+/g, '')).toContain(expected.replace(/\s+/g, ''));
    });

    test('dragging across lines and past a short line stays smooth without snapping to page end', async ({
      page,
      isMobile,
    }) => {
      test.skip(isMobile === true, 'Mouse drag selection test runs on desktop.');
      await page.goto('/?file=/test-documents/arxiv-2411-12035-dns-parsing.pdf');
      const stage = page.getByTestId('document-stage');
      await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
      await stage.locator('#odv-pdf-page-1 .odv-pdf-span').first().waitFor();

      const boxes = await page.evaluate(() => {
        const spans = Array.from(document.querySelectorAll('#odv-pdf-page-1 .odv-pdf-span'));
        const first = spans.find((s) =>
          (s.textContent ?? '').startsWith('The Domain Name System (DNS) plays'),
        );
        const shortEnd = spans.find((s) =>
          (s.textContent ?? '').includes('processing a zone'),
        );
        if (!first || !shortEnd) {
          return null;
        }
        first.scrollIntoView({ block: 'center' });
        const r1 = first.getBoundingClientRect();
        const r2 = shortEnd.getBoundingClientRect();
        return {
          startX: r1.left + 20,
          startY: r1.top + r1.height * 0.5,
          gapY: r1.bottom + 3,
          endX: r2.right + 80,
          endY: r2.top + r2.height * 0.5,
        };
      });
      expect(boxes).not.toBeNull();

      await page.mouse.move(boxes!.startX, boxes!.startY);
      await page.mouse.down();
      // Pass through the inter-line gap first: selection must not jump to the bottom of the page.
      await page.mouse.move(boxes!.startX + 40, boxes!.gapY);
      const midLen = await page.evaluate(() => (window.getSelection()?.toString() ?? '').length);
      expect(midLen).toBeLessThan(200);

      // Drag into empty whitespace to the right of the short final line of paragraph 1.
      await page.mouse.move(boxes!.endX, boxes!.endY, { steps: 6 });
      await page.mouse.up();

      const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
      expect(selected).toContain('Domain Name System');
      expect(selected).toContain('take minutes.');
      expect(selected).not.toContain('We propose a novel approach');
      expect(selected).not.toContain('arXiv:2411.12035');
    });
  });

  test('interactive AcroForm fields can be edited, survive Reader round-trip, and save as a filled PDF', async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile === true, 'Desktop form editing and Save PDF download check.');
    const stage = await openShowcase(page);

    const projectInput = stage.locator('input[data-field-name="project_name"]');
    await projectInput.scrollIntoViewIfNeeded();
    await expect(projectInput).toBeVisible();
    await expect(projectInput).toHaveValue('ISO 32000 PDF Showcase');

    // Read-only field stays a non-editable span.
    await expect(stage.locator('span[data-field-name="format_version"]')).toBeVisible();
    await expect(stage.locator('input[data-field-name="format_version"]')).toHaveCount(0);

    // Edit the text field and toggle the checkbox.
    await projectInput.fill('Quarterly Review 2026');
    const approveBox = stage.locator('button[data-field-name="approved"]');
    await expect(approveBox).toHaveAttribute('aria-checked', 'false');
    await approveBox.click();
    await expect(approveBox).toHaveAttribute('aria-checked', 'true');
    await expect(approveBox).toHaveText('✓');

    // Values survive switching to Reader and back to Pages.
    await page.getByRole('button', { name: 'Reader', exact: true }).click();
    await page.getByRole('button', { name: 'Pages', exact: true }).click();
    await expect(stage.locator('input[data-field-name="project_name"]')).toHaveValue(
      'Quarterly Review 2026',
    );
    await expect(stage.locator('button[data-field-name="approved"]')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // Save filled PDF downloads a valid incrementally-updated PDF containing the filled values.
    const saveBtn = page.getByTestId('save-filled-pdf');
    await expect(saveBtn).toBeVisible();
    const downloadPromise = page.waitForEvent('download');
    await saveBtn.click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('iso-32000-pdf-showcase-filled.pdf');
    const savedPath = await download.path();
    expect(savedPath).not.toBeNull();
    const fs = await import('node:fs');
    const savedText = fs.readFileSync(savedPath!).toString('latin1');
    expect(savedText.startsWith('%PDF-1.7')).toBe(true);
    expect(savedText).toContain('(Quarterly Review 2026)');
    expect(savedText).toContain('/AS /Yes');

    // Print media strips page box-shadows, borders, and outlines so sheets print borderless.
    await page.emulateMedia({ media: 'print' });
    const printStyles = await stage.locator('.odv-pdf-page').first().evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return {
        boxShadow: cs.boxShadow,
        borderTopStyle: cs.borderTopStyle,
        outlineStyle: cs.outlineStyle,
      };
    });
    expect(printStyles).toEqual({
      boxShadow: 'none',
      borderTopStyle: 'none',
      outlineStyle: 'none',
    });
  });

  test('Reader mode reflows fluidly on browser resize without shrinking text or losing reading position', async ({
    page,
  }) => {
    test.skip(
      (page.viewportSize()?.width ?? 1280) < 768,
      'Desktop responsive browser-resize Reader flow test.',
    );

    await page.goto('/?file=%2Ftest-documents%2Firs-form-w9.pdf');
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 15000 });

    await page.getByRole('button', { name: 'Reader', exact: true }).click();
    await expect(stage.locator('.odv-mode-reflow')).toBeVisible();
    // Open the outline first so we can verify narrow-viewport auto-collapse and restore.
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(page.getByRole('complementary', { name: 'Document outline' })).toBeVisible();

    // Fit button is hidden in Reader mode and zoom stays at 100% even when narrowing.
    await expect(page.getByRole('button', { name: 'Fit', exact: true })).toHaveCount(0);
    const zoomReadout = page.getByRole('button', { name: /Reset text size to 100%/ });
    await expect(zoomReadout).toHaveText('100%');

    // Scroll mid-document and record the paragraph currently near the top of the workspace.
    const workspace = page.locator('#odv-document-workspace');
    await workspace.evaluate((el) => {
      el.scrollTop = 900;
    });
    await page.waitForTimeout(100);
    const anchorTextBefore = await workspace.evaluate((ws) => {
      const wsTop = ws.getBoundingClientRect().top;
      for (const p of ws.querySelectorAll('.odv-pdf-reflow-page p, p')) {
        const r = p.getBoundingClientRect();
        if (r.height > 0 && r.bottom > wsTop + 12) {
          return (p.textContent ?? '').trim().slice(0, 60);
        }
      }
      return '';
    });
    expect(anchorTextBefore.length).toBeGreaterThan(10);

    // Narrow to 900px: Outline auto-collapses to reclaim room, zoom stays 100%, zero horizontal scroll.
    await page.setViewportSize({ width: 900, height: 900 });
    await page.waitForTimeout(200);
    await expect(page.getByRole('complementary', { name: 'Document outline' })).toHaveCount(0);
    await expect(zoomReadout).toHaveText('100%');
    const dims900 = await workspace.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(dims900.scrollWidth).toBeLessThanOrEqual(dims900.clientWidth + 1);

    // Narrow further to 520px: still zero horizontal overflow.
    await page.setViewportSize({ width: 520, height: 900 });
    await page.waitForTimeout(200);
    const dims520 = await workspace.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(dims520.scrollWidth).toBeLessThanOrEqual(dims520.clientWidth + 1);

    // Widen back to 1280px: auto-collapsed Outline restores and anchored paragraph remains in view.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForTimeout(200);
    await expect(page.getByRole('complementary', { name: 'Document outline' })).toBeVisible();
    await expect(zoomReadout).toHaveText('100%');
    const anchorVisibleAfter = await workspace.evaluate((wsEl, prefix) => {
      const wsRect = wsEl.getBoundingClientRect();
      for (const p of wsEl.querySelectorAll('.odv-pdf-reflow-page p, p')) {
        if ((p.textContent ?? '').trim().startsWith(prefix)) {
          const r = p.getBoundingClientRect();
          return r.bottom > wsRect.top - 40 && r.top < wsRect.bottom + 40;
        }
      }
      return false;
    }, anchorTextBefore);
    expect(anchorVisibleAfter).toBe(true);
  });

  test('deep-link paginated zoom=fit&page=9&pos=0.636 loads with zero CLS and zero header jump on desktop and mobile', async ({
    page,
  }) => {
    const deepUrl =
      '/?file=%2Ftest-documents%2Fpdfjs-tracemonkey.pdf&mode=paginated&zoom=fit&page=9&pos=0.636';
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(vp);
      // Briefly delay the PDF fetch so the loading shell renders before Viewer mounts.
      await page.route('**/test-documents/pdfjs-tracemonkey.pdf', async (route) => {
        await new Promise((r) => setTimeout(r, 150));
        await route.continue();
      });
      await page.addInitScript(() => {
        (window as unknown as { __odvCls: number }).__odvCls = 0;
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const ls = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean };
            if (!ls.hadRecentInput && typeof ls.value === 'number') {
              (window as unknown as { __odvCls: number }).__odvCls += ls.value;
            }
          }
        }).observe({ type: 'layout-shift', buffered: true });
      });

      await page.goto(deepUrl);
      const shell = page.getByTestId('document-loading-shell');
      await expect(shell).toBeVisible();
      const loadingChrome = await page.evaluate(() => {
        const hdr = document.querySelector('header');
        const h1 = document.querySelector('h1');
        return {
          hdrH: hdr ? Math.round(hdr.getBoundingClientRect().height) : 0,
          h1X: h1 ? Math.round(h1.getBoundingClientRect().x) : 0,
          h1Y: h1 ? Math.round(h1.getBoundingClientRect().y) : 0,
        };
      });

      const stage = page.getByTestId('document-stage');
      await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
      await page.waitForTimeout(700);

      const loadedState = await page.evaluate(() => {
        const hdr = document.querySelector('header');
        const h1 = document.querySelector('h1');
        const ws = document.getElementById('odv-document-workspace');
        return {
          cls: (window as unknown as { __odvCls: number }).__odvCls,
          hdrH: hdr ? Math.round(hdr.getBoundingClientRect().height) : 0,
          h1X: h1 ? Math.round(h1.getBoundingClientRect().x) : 0,
          h1Y: h1 ? Math.round(h1.getBoundingClientRect().y) : 0,
          scrollTop: ws ? ws.scrollTop : 0,
          url: window.location.search,
        };
      });

      expect(loadedState.cls).toBeLessThanOrEqual(0.005);
      expect(loadedState.hdrH).toBe(loadingChrome.hdrH);
      expect(loadedState.h1X).toBe(loadingChrome.h1X);
      expect(loadedState.h1Y).toBe(loadingChrome.h1Y);
      expect(loadedState.scrollTop).toBeGreaterThan(1000);
      expect(loadedState.url).toContain('page=9');

      await page.unroute('**/test-documents/pdfjs-tracemonkey.pdf');
    }
  });
});
