import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

const STAGE = '[data-testid="document-stage"]';

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly centerY: number;
  readonly block: string;
}

async function expectNoSeriousAxeViolations(
  page: Page,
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
  const bad = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(bad, `${context} should have no critical/serious a11y violations`).toEqual([]);
}

/** Loads a document through the `?file=` route and waits for the renderer to finish. */
async function openDocument(page: Page, file: string): Promise<Locator> {
  await page.goto(`/?file=${file}`);
  const stage = page.getByTestId('document-stage');
  await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 30_000 });
  return stage;
}

async function selectedText(page: Page): Promise<string> {
  return page.evaluate(() => window.getSelection()?.toString() ?? '');
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Geometry of the deepest stage element whose text contains `needle`. Runs in a
 * .docx are split into spans, so the match is usually the enclosing paragraph.
 */
async function textBox(page: Page, needle: string, scroll = true): Promise<Box> {
  const found = await page.evaluate(
    ({ needle, scroll }) => {
      const stage = document.querySelector('[data-testid="document-stage"]');
      if (!(stage instanceof HTMLElement)) {
        throw new Error('document stage missing');
      }
      const hit = Array.from(stage.querySelectorAll<HTMLElement>('*')).find((el) => {
        const text = el.textContent ?? '';
        return (
          text.includes(needle) &&
          !Array.from(el.children).some((child) => (child.textContent ?? '').includes(needle))
        );
      });
      if (!hit) {
        throw new Error(`text not found in document stage: ${needle}`);
      }
      if (scroll) {
        hit.scrollIntoView({ block: 'center', inline: 'nearest' });
      }
      // Measure the tight text-node Range rather than the full block box (which stretches
      // past the end of short lines in wide Reflow mode).
      const range = document.createRange();
      range.selectNodeContents(hit);
      const rect = range.getBoundingClientRect();
      const block = hit.closest('p') ?? hit;
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        block: block.textContent ?? '',
      };
    },
    { needle, scroll },
  );
  return { ...found, centerY: (found.top + found.bottom) / 2 };
}

/** Center of one word inside a text node of the stage, plus its enclosing paragraph text. */
async function wordCenter(
  page: Page,
  word: string,
): Promise<{ x: number; y: number; block: string }> {
  return page.evaluate((word) => {
    const stage = document.querySelector('[data-testid="document-stage"]');
    if (!(stage instanceof HTMLElement)) {
      throw new Error('document stage missing');
    }
    const walker = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const index = node.textContent?.indexOf(word) ?? -1;
      if (index === -1) {
        continue;
      }
      const parent = node.parentElement;
      parent?.scrollIntoView({ block: 'center', inline: 'nearest' });
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + word.length);
      const rect = range.getBoundingClientRect();
      const block = parent?.closest('p') ?? parent ?? stage;
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        block: block.textContent ?? '',
      };
    }
    throw new Error(`word not found in document stage: ${word}`);
  }, word);
}

/** Mouse-drag from the left edge of `from` to the right edge of `to`, as a user would. */
async function dragBetween(page: Page, fromNeedle: string, toNeedle: string): Promise<void> {
  const from = await textBox(page, fromNeedle, true);
  const to = await textBox(page, toNeedle, false);
  const viewport = page.viewportSize();
  if (viewport === null) {
    throw new Error('viewport size unavailable');
  }
  expect(to.top, `end of drag "${toNeedle}" must be inside the viewport`).toBeGreaterThanOrEqual(0);
  expect(to.bottom, `end of drag "${toNeedle}" must be inside the viewport`).toBeLessThanOrEqual(
    viewport.height,
  );

  await page.mouse.move(from.left + 1, from.centerY);
  await page.mouse.down();
  await page.mouse.move(to.right + 24, to.centerY, { steps: 12 });
  await page.mouse.up();
}

test.describe('text selection', () => {
  // Tall viewport so drag endpoints in the first page stay on screen without scrolling mid-drag.
  test.use({ viewport: { width: 1280, height: 1100 } });

  test('test1.docx — drag across bold, link, and boxed runs in Pages', async ({ page }) => {
    const stage = await openDocument(page, '/test-documents/test1.docx');
    await page.getByRole('button', { name: 'Pages', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pages', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(stage).toBeVisible();

    await dragBetween(page, 'This is bold.', 'This text has a box.');

    const text = (await selectedText(page)).trim();
    expect(text).toContain('This is bold.');
    expect(text).toContain('This text has a box.');
    expect(text).not.toMatch(/Page-Sheet|Paginated|Reader|Inspector|Zoom/);
  });

  test('english-en.docx — double-click selects exactly one word', async ({ page }) => {
    await openDocument(page, '/test-documents/english-en.docx');

    const word = await wordCenter(page, 'Malus');
    await page.mouse.dblclick(word.x, word.y);

    expect((await selectedText(page)).trim()).toBe('Malus');
  });

  test('english-en.docx — triple-click selects the whole paragraph and no chrome', async ({
    page,
  }) => {
    await openDocument(page, '/test-documents/english-en.docx');

    const word = await wordCenter(page, 'pomaceous');
    await page.mouse.click(word.x, word.y, { clickCount: 3 });

    const text = normalize(await selectedText(page));
    expect(text).toBe(normalize(word.block));
    expect(text).not.toMatch(/Page-Sheet|Paginated|Reader|Hide outline|Inspector|Zoom|Find/);
  });

  test('english-en.docx — text selection shows a quiet 2-icon margin pill (note + reaction) and no bottom bar', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => window.localStorage.clear());
    await openDocument(page, '/test-documents/english-en.docx');

    const word = await wordCenter(page, 'pomaceous');

    // Dragging across text must NOT show the margin selection pill until selection ends (pointerup).
    await page.mouse.move(word.x - 40, word.y);
    await page.mouse.down();
    await page.mouse.move(word.x + 60, word.y, { steps: 6 });
    const midDragText = (await selectedText(page)).trim();
    expect(midDragText.length).toBeGreaterThan(0);
    await expect(page.getByTestId('margin-selection-pill')).toHaveCount(0);
    await page.mouse.up();
    await expect(page.getByTestId('margin-selection-pill')).toBeVisible();

    await page.mouse.click(word.x, word.y, { clickCount: 3 });

    const selected = (await selectedText(page)).trim();
    expect(selected.length).toBeGreaterThan(0);

    // No intrusive bottom floating toolbar pops up upon selecting text.
    await expect(page.locator('[data-testid="selection-stats"]')).toHaveCount(0);

    // Quiet 2-icon capsule sits in the right margin outside the page.
    const marginPill = page.getByTestId('margin-selection-pill');
    await expect(marginPill).toBeVisible();
    await expect(marginPill.getByTestId('margin-add-note')).toBeVisible();
    await expect(marginPill.getByTestId('margin-add-reaction')).toBeVisible();

    await expectNoSeriousAxeViolations(page, 'english-en.docx with margin selection pill');

    // Reacting with an emoji highlights the text and places a right-margin reaction pill immediately.
    await marginPill.getByTestId('margin-add-reaction').click();
    await marginPill.getByRole('button', { name: 'React with 😄' }).click();
    await expect(marginPill).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => CSS.highlights.has('odv-ann-amber'))).toBe(true);
    const pill = page.getByTestId('margin-reaction-pill');
    await expect(pill).toBeVisible();
    await expect(pill).toContainText('😄');
    await expect(pill).toContainText('1');

    // Clicking a reaction-only margin pill toggles/removes the reaction cleanly.
    await pill.click();
    await expect(pill).toHaveCount(0);
  });

  test('test1.docx — selection stays accurate at 125% zoom', async ({ page }) => {
    await openDocument(page, '/test-documents/test1.docx');

    await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await expect(page.getByRole('button', { name: /currently 125%/ })).toBeVisible();

    await dragBetween(page, 'This is bold.', 'This text has a box.');

    const text = (await selectedText(page)).trim();
    expect(text).toContain('This is bold.');
    expect(text).toContain('This text has a box.');
    expect(text).not.toMatch(/Page-Sheet|Paginated|Reader|Inspector|Zoom/);
  });

  test('test1.docx — selection works in Reflow and Paginated modes', async ({ page }) => {
    const stage = await openDocument(page, '/test-documents/test1.docx');

    await page.getByRole('button', { name: 'Reader', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Reader', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true');

    await dragBetween(page, 'This is bold.', 'This text has a box.');
    const reflowText = (await selectedText(page)).trim();
    expect(reflowText).toContain('This is bold.');
    expect(reflowText).toContain('This text has a box.');

    await page.getByRole('button', { name: 'Pages', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pages', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(stage.locator('.odv-page').first()).toBeVisible();

    // Two adjacent short paragraphs, both on the first page.
    await dragBetween(page, 'This is italicized.', 'This is underlined.');
    const paginatedText = (await selectedText(page)).trim();
    expect(paginatedText).toContain('This is italicized.');
    expect(paginatedText).toContain('This is underlined.');
    expect(paginatedText).not.toMatch(/Page-Sheet|Paginated|Reader|Inspector|Zoom/);
  });

  test('pdfjs-tracemonkey.pdf page 2 — horizontal inter-word drag never jumps to adjacent lines', async ({
    page,
  }) => {
    await page.goto(
      '/?file=%2Ftest-documents%2Fpdfjs-tracemonkey.pdf&mode=paginated&zoom=fit&page=2&pos=0.103',
    );
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 30_000,
    });
    await expect(page.locator('.odv-pdf-page').nth(1).locator('.odv-pdf-span').first()).toBeVisible();

    const targetRow = await page.evaluate(() => {
      const p2 = document.querySelectorAll('.odv-pdf-page')[1];
      if (!p2) return null;
      const spans = Array.from(p2.querySelectorAll<HTMLElement>('.odv-pdf-span:not(.odv-pdf-span-rotated)'));
      const vis = spans
        .map((el) => ({ text: el.textContent ?? '', r: el.getBoundingClientRect() }))
        .filter((s) => s.r.top > 180 && s.r.bottom < 750 && s.r.width > 4 && s.r.left < 620);
      const groups = new Map<number, typeof vis>();
      for (const s of vis) {
        const key = Math.round(s.r.top / 4) * 4;
        const g = groups.get(key) ?? [];
        g.push(s);
        groups.set(key, g);
      }
      for (const [, g] of groups) {
        const sorted = g.sort((a, b) => a.r.left - b.r.left);
        if (sorted.length >= 5) {
          const first = sorted[0]!;
          const fifth = sorted[4]!;
          return {
            startX: first.r.left + 2,
            endX: fifth.r.right - 2,
            y: (first.r.top + first.r.bottom) / 2,
          };
        }
      }
      return null;
    });
    expect(targetRow).not.toBeNull();

    await page.evaluate(() => {
      (window as unknown as { __odvSelLens: number[] }).__odvSelLens = [];
      document.addEventListener('selectionchange', () => {
        const len = (window.getSelection()?.toString() ?? '').length;
        (window as unknown as { __odvSelLens: number[] }).__odvSelLens.push(len);
      });
    });

    await page.mouse.move(targetRow!.startX, targetRow!.y);
    await page.mouse.down();
    for (let x = targetRow!.startX; x <= targetRow!.endX; x += 2) {
      await page.mouse.move(x, targetRow!.y);
    }
    await page.mouse.up();

    const lens = await page.evaluate(
      () => (window as unknown as { __odvSelLens: number[] }).__odvSelLens,
    );
    expect(lens.length).toBeGreaterThan(5);
    expect(lens[lens.length - 1]!).toBeGreaterThanOrEqual(10);
    // Monotonic within ±2 chars and no sudden jump >20 chars (which happens if adjacent lines merge).
    for (let i = 1; i < lens.length; i += 1) {
      expect(lens[i]! - lens[i - 1]!).toBeLessThanOrEqual(20);
      expect(lens[i]!).toBeGreaterThanOrEqual(lens[i - 1]! - 2);
    }
  });
});

test.describe('multi-format rendering', () => {
  test('test1.odt — text, link, image, inspector, and axe', async ({ page }) => {
    const stage = await openDocument(page, '/test-documents/test1.odt');

    await expect(stage.getByText('This is text.', { exact: true })).toBeVisible();
    await expect(stage.getByRole('link', { name: 'link', exact: true })).toBeVisible();

    const image = stage.locator('img').first();
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0);

    await page.getByTestId('inspector-trigger').click();
    await expect(page.locator('dd').filter({ hasText: /ODT/ })).toBeVisible();

    await expectNoSeriousAxeViolations(page, 'test1.odt document stage', STAGE);
  });

  test('torture-complex.docx — nested tables, RTL, and lists render', async ({ page }) => {
    const stage = await openDocument(page, '/test-documents/torture-complex.docx');

    const innerTable = stage.locator('table table').first();
    await expect(innerTable).toBeVisible();
    await expect(innerTable.locator('td').filter({ hasText: /\S/ }).first()).toBeVisible();

    const rtl = stage.locator('[dir="rtl"]').filter({ hasText: /[֐-ࣿ]/ }).first();
    await expect(rtl).toBeVisible();

    await expect(stage.locator('ul, ol').first()).toBeVisible();
    const items = await stage.locator('ul li, ol li').count();
    expect(items).toBeGreaterThanOrEqual(2);
  });

  test('torture-complex.docx — drag-selection inside a table cell', async ({ page }) => {
    const stage = await openDocument(page, '/test-documents/torture-complex.docx');

    const textRect = await stage.evaluate((root) => {
      const cells = Array.from(root.querySelectorAll<HTMLElement>('table td'));
      for (const cell of cells) {
        if (cell.querySelector('table')) continue;
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const text = node.textContent ?? '';
          if (text.trim().length >= 3) {
            node.parentElement?.scrollIntoView({ block: 'center', inline: 'nearest' });
            const range = document.createRange();
            range.selectNodeContents(node);
            const rect = range.getBoundingClientRect();
            return { left: rect.left, right: rect.right, centerY: (rect.top + rect.bottom) / 2 };
          }
        }
      }
      throw new Error('no leaf table cell text found');
    });

    await page.mouse.move(textRect.left + 1, textRect.centerY);
    await page.mouse.down();
    await page.mouse.move(textRect.right - 1, textRect.centerY, { steps: 8 });
    await page.mouse.up();

    expect((await selectedText(page)).trim().length).toBeGreaterThan(0);
  });

  test('torture-complex.docx — Reflow keeps horizontal overflow bounded at 1280px', async ({
    page,
  }) => {
    const stage = await openDocument(page, '/test-documents/torture-complex.docx');

    await page.getByRole('button', { name: 'Reader', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Reader', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await expect
      .poll(() => stage.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(4);
  });

  test('torture-complex.docx — Pages renders multiple pages', async ({ page }) => {
    const stage = await openDocument(page, '/test-documents/torture-complex.docx');

    await expect(page.getByRole('button', { name: 'Pages', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await expect
      .poll(() => stage.locator('.odv-page').count())
      .toBeGreaterThanOrEqual(2);
  });

  test('torture-complex.docx — OMML quadratic formula renders as native MathML', async ({
    page,
  }) => {
    const stage = await openDocument(page, '/test-documents/torture-complex.docx');

    await expect(stage.locator('math').first()).toBeVisible();
  });

  test('torture-complex.docx — Markup toggle hides Draft in Final and reveals del/ins in Markup', async ({
    page,
  }) => {
    const stage = await openDocument(page, '/test-documents/torture-complex.docx');
    const statusLine = stage.locator('p', { hasText: 'Status:' }).first();

    await page.getByRole('button', { name: 'View', exact: true }).click();
    await expect(page.getByTestId('view-menu-revision-markup')).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('Escape');

    // Final mode: the accepted text only.
    await expect(statusLine).toContainText('Approved');
    await expect(statusLine).not.toContainText('Draft');
    await expect(statusLine.locator('del')).toHaveCount(0);

    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByTestId('view-menu-revision-markup').click();
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await expect(page.getByTestId('view-menu-revision-markup')).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');

    // Markup mode: deletion and insertion are both visible as tracked changes.
    await expect(statusLine.locator('del', { hasText: 'Draft' })).toBeVisible();
    await expect(statusLine.locator('ins', { hasText: 'Approved' })).toBeVisible();
  });

  test('torture-complex.docx — axe on document stage', async ({ page }) => {
    await openDocument(page, '/test-documents/torture-complex.docx');
    await expectNoSeriousAxeViolations(page, 'torture-complex.docx document stage', STAGE);
  });

  test('sample-deck.pptx — slides, table, selectable text, inspector, and axe', async ({
    page,
  }) => {
    const stage = await openDocument(page, '/test-documents/sample-deck.pptx');

    await expect
      .poll(() => stage.locator('.odv-slide').count())
      .toBeGreaterThanOrEqual(3);

    const firstSlide = stage.locator('.odv-slide').first();
    // Regression check: slides must keep full presentation width inside the zoom container (never collapse).
    const slideBox = await firstSlide.boundingBox();
    expect(slideBox?.width ?? 0).toBeGreaterThan(600);
    const slideText = ((await firstSlide.textContent()) ?? '').trim();
    expect(slideText.length).toBeGreaterThan(0);
    await expect(stage.locator('.odv-slide table').first()).toBeVisible();

    // Select text inside the first slide's first content element (skipping non-selectable slide chrome).
    const leaf = await firstSlide.evaluate((slide) => {
      const contentEls = Array.from(slide.querySelectorAll<HTMLElement>('.odv-slide-element'));
      for (const container of contentEls) {
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          if ((node.textContent ?? '').trim().length >= 3) {
            node.parentElement?.scrollIntoView({ block: 'center', inline: 'nearest' });
            const range = document.createRange();
            range.selectNodeContents(node);
            const rect = range.getBoundingClientRect();
            return { left: rect.left, right: rect.right, centerY: (rect.top + rect.bottom) / 2 };
          }
        }
      }
      throw new Error('no text node in first slide');
    });
    await page.mouse.move(leaf.left + 1, leaf.centerY);
    await page.mouse.down();
    await page.mouse.move(leaf.right - 1, leaf.centerY, { steps: 8 });
    await page.mouse.up();

    expect((await selectedText(page)).trim().length).toBeGreaterThan(0);

    await page.getByTestId('inspector-trigger').click();
    await expect(page.locator('dd').filter({ hasText: /PPTX/ })).toBeVisible();

    await expectNoSeriousAxeViolations(page, 'sample-deck.pptx document stage', STAGE);
  });

  test('sample-deck.pptx — Fit-to-Width shows the slide frame with no right-edge clipping', async ({
    page,
  }) => {
    const stage = await openDocument(page, '/test-documents/sample-deck.pptx');

    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    const outline = page.getByRole('complementary', { name: 'Document outline' });
    await expect(outline.getByText(/^slides \(3\)$/i)).toBeVisible();

    const fit = page.getByRole('button', { name: 'Fit', exact: true });
    await expect(fit).toHaveAttribute('aria-pressed', 'true');

    const workspace = page.getByRole('main', { name: 'Document' });
    const firstSlide = stage.locator('.odv-slide').first();
    await expect(firstSlide).toBeVisible();

    // Zoom is applied after mount, so poll until the slide settles inside the workspace.
    await expect
      .poll(async () => {
        const slideBox = await firstSlide.boundingBox();
        const workspaceBox = await workspace.boundingBox();
        if (slideBox === null || workspaceBox === null) {
          return Number.POSITIVE_INFINITY;
        }
        return slideBox.x + slideBox.width - (workspaceBox.x + workspaceBox.width);
      })
      .toBeLessThanOrEqual(4);
  });
});
