import { expect, test } from '@playwright/test';

/**
 * Reader, pdfjs-tracemonkey p.11: Figure 10 (78 bar images + vector axes). It must render as ONE sharp vector figure at
 * column width, ≤ 80vh tall, with its axis labels and caption, and no loose unscaled bitmaps.
 */
const URL = '/?file=%2Ftest-documents%2Fpdfjs-tracemonkey.pdf&mode=reflow';

test('page 11 bar chart is one sharp, bounded figure with labels and caption', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto(URL);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  const sec = page.locator('.odv-root > .odv-mode-reflow section[data-page="11"]');
  await expect(sec).toBeAttached();
  const svg = sec.locator('svg.odv-pdf-figure-svg');
  await expect(svg).toHaveCount(1);
  await svg.scrollIntoViewIfNeeded();
  const box = await svg.boundingBox();
  const vh = page.viewportSize()!.height;
  expect(box!.height).toBeLessThanOrEqual(vh * 0.8);
  expect(box!.width).toBeGreaterThan(300);
  // Vector, not a scaled bitmap: no loose <img> children of the page; bars live inside the SVG (sharp at any DPR).
  await expect(sec.locator(':scope > img')).toHaveCount(0);
  // Embedded bars are never upscaled: each rendered at <= natural pixel size x DPR.
  const upscaled = await svg.evaluate((el) => {
    const dpr = window.devicePixelRatio;
    return [...el.querySelectorAll('img')].filter((i) => i.getBoundingClientRect().width * dpr > i.naturalWidth * 1.5).length;
  });
  expect(upscaled).toBe(0);
  // Axis/legend labels are real text, and the caption is a figcaption with accessible name.
  await expect(svg.locator('title')).toContainText('Figure 10. Speedup');
  await expect(sec.locator('figure[data-figure-graphic] figcaption')).toContainText('Figure 10. Speedup');
  expect(await svg.evaluate((el) => el.querySelectorAll('.odv-pdf-span, span').length)).toBeGreaterThan(5);
});
