import { expect, test, type Page } from '@playwright/test';

/**
 * Reader mode (reflow) text fidelity, rfc9457-problem-details.pdf:
 *  1. spaces around bold runs ("and SHOULD comprise", "they SHOULD be"),
 *  2. no browser auto-hyphenation of PDF text ("appropri-ate"),
 *  3. the ordered list that crosses a page break is one <ol> with 3 items and no blank gap,
 *  4. /Link annotations render as anchors.
 */
const URL = '/?file=%2Ftest-documents%2Frfc9457-problem-details.pdf&mode=reflow';

async function openReflow(page: Page): Promise<void> {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto(URL);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  await expect(page.locator('.odv-root > .odv-mode-reflow')).toBeAttached();
}

test.describe('PDF reader mode: rfc9457 text fidelity', () => {
  test('bold runs keep their surrounding spaces', async ({ page }) => {
    await openReflow(page);
    const text = await page.locator('.odv-root > .odv-mode-reflow').evaluate((r) => (r as HTMLElement).innerText);
    expect(text).toContain('and SHOULD comprise');
    expect(text).toContain('they SHOULD be');
    expect(text).not.toMatch(/andSHOULD|SHOULDcomprise|theySHOULD|SHOULDbe three/);
  });

  test('PDF paragraphs are not auto-hyphenated by the browser', async ({ page }) => {
    await openReflow(page);
    const hyphens = await page
      .locator('.odv-root > .odv-mode-reflow section[data-page="9"] p')
      .first()
      .evaluate((el) => getComputedStyle(el).hyphens);
    expect(hyphens).toBe('manual');
    const text = await page.locator('.odv-root > .odv-mode-reflow').evaluate((r) => r.textContent ?? '');
    expect(text).toContain('appropriate circumstances');
    expect(text).not.toContain('appropri-ate');
  });

  test('the list over the page break is one list with 3 items and no blank gap', async ({ page }) => {
    await openReflow(page);
    const info = await page.locator('.odv-root > .odv-mode-reflow').evaluate((root) => {
      const ol = [...root.querySelectorAll('ol')].find((o) => (o.textContent ?? '').includes('a type URI'));
      if (!ol) return undefined;
      const items = [...ol.querySelectorAll(':scope > li')].map((li) => li.getBoundingClientRect());
      const gaps = items.slice(1).map((r, i) => r.top - items[i]!.bottom);
      const fontPx = parseFloat(getComputedStyle(ol).fontSize);
      return { count: items.length, maxGap: Math.max(...gaps), fontPx, markers: [...ol.querySelectorAll('.odv-list-marker')].map((m) => m.textContent) };
    });
    expect(info).toBeDefined();
    expect(info!.count).toBe(3);
    expect(info!.markers).toEqual(['1.', '2.', '3.']);
    // item spacing is ordinary paragraph rhythm, not a page-break band
    expect(info!.maxGap).toBeLessThan(info!.fontPx * 0.8);
  });

  test('link annotations render as anchors (external URI and in-document page target)', async ({ page }) => {
    await openReflow(page);
    const anchors = await page.locator('.odv-root > .odv-mode-reflow section[data-page="9"] a').evaluateAll((as) =>
      as.map((a) => ({ text: a.textContent ?? '', href: a.getAttribute('href') ?? '' })),
    );
    expect(anchors.some((a) => a.text.includes('Section') && a.href.startsWith('https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3'))).toBe(true);
    expect(anchors.some((a) => a.text === 'HTTP' && /^#odv-pdf-page-\d+$/.test(a.href))).toBe(true);
  });
});

test.describe('PDF reader mode: tracemonkey word boundaries', () => {
  test('italic / monospace / math-variable runs keep their spaces', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => window.localStorage.clear());
    await page.goto('/?file=%2Ftest-documents%2Fpdfjs-tracemonkey.pdf&mode=reflow');
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
    const text = await page.locator('.odv-root > .odv-mode-reflow').evaluate((r) => (r as HTMLElement).innerText);
    expect(text).not.toMatch(/onloop traces|mapgiving|variablexis|thatLOmust/);
    expect(text).toContain('Note that LO must');
  });
});
