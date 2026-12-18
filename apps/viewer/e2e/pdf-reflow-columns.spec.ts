import { expect, test, type Page } from '@playwright/test';

/**
 * Reflow regression (pdfjs-tracemonkey p.4, "3.1 Traces"): two-column body prose was emitted as a
 * 2-column table with one narrow fragment per line and the columns interleaved.
 */
const URL = '/?file=%2Ftest-documents%2Fpdfjs-tracemonkey.pdf&mode=reflow&zoom=fit';

async function openReflow(page: Page): Promise<void> {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto(URL);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  await expect(page.locator('.odv-root > .odv-mode-reflow')).toBeAttached();
}

test.describe('PDF reflow: multi-column body text', () => {
  test('tracemonkey 3.1 Traces reflows as paragraphs in reading order, not a fragment table', async ({ page }) => {
    await openReflow(page);
    const blocks = await page.locator('.odv-root > .odv-mode-reflow').evaluate((root) =>
      [...root.querySelectorAll('h1,h2,h3,h4,h5,h6,p,table,figure,pre')].map((el) => ({
        tag: el.tagName.toLowerCase(),
        text: (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
        inCell: el.closest('td,th') !== null,
      })),
    );

    // "3.1 Traces" is followed by its own column's text, not by the right column's "All LIR primitives".
    const h = blocks.findIndex((b) => b.text === '3.1 Traces');
    expect(h).toBeGreaterThan(-1);
    expect(blocks[h + 1]?.text).toMatch(/^A trace is simply a program path, which may cross function call boundaries/);
    expect(blocks[h + 1]?.tag).toBe('p');
    expect(blocks[h + 1]?.inCell).toBe(false);

    // The right column's "LIR traces are necessarily type-specialized" is real, hyphenation-joined prose.
    const lir = blocks.find((b) => b.text.includes('LIR traces are necessarily type-specialized'));
    expect(lir, 'right-column text present as a paragraph').toBeDefined();
    expect(lir?.tag).toBe('p');
    expect(lir?.inCell).toBe(false);
    expect(lir!.text.split(' ').length).toBeGreaterThan(20);

    // Left column of that page finishes before the right column starts.
    const leftEnd = blocks.findIndex((b) => b.text.includes('A typed trace is a trace annotated'));
    const rightStart = blocks.findIndex((b) => b.text.startsWith('A trace records all its intermediate values'));
    expect(leftEnd).toBeGreaterThan(-1);
    expect(rightStart).toBeGreaterThan(leftEnd);
  });

  test('no one-word-per-line column: no run of 4+ consecutive tiny blocks, no table of prose fragments', async ({ page }) => {
    await openReflow(page);
    // Page 4 (data-page="4") holds the two-column "3. Trace Trees" text; other pages legitimately have
    // short lines (author block, figure labels).
    const stats = await page.locator('.odv-root > .odv-mode-reflow section[data-page="4"]').evaluate((root) => {
      const texts = [...root.querySelectorAll('p')]
        .filter((p) => p.closest('td,th,figure,pre') === null)
        .map((p) => (p.textContent ?? '').replace(/\s+/g, ' ').trim())
        .filter((t) => t !== '');
      let run = 0;
      let maxRun = 0;
      for (const t of texts) {
        run = t.split(' ').length <= 2 ? run + 1 : 0;
        maxRun = Math.max(maxRun, run);
      }
      // Any table whose cells are all prose-sized (>= 40 chars avg) is a two-column text layout, not data.
      const proseTables = [...root.querySelectorAll('table')].filter((tb) => {
        const cells = [...tb.querySelectorAll('td,th')].map((c) => (c.textContent ?? '').trim()).filter((t) => t !== '');
        return cells.length >= 6 && cells.reduce((a, t) => a + t.length, 0) / cells.length >= 40;
      }).length;
      return { maxRun, proseTables };
    });
    expect(stats.maxRun).toBeLessThan(4);
    expect(stats.proseTables).toBe(0);
  });
});
