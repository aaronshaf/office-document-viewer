import { expect, test } from '@playwright/test';

/**
 * Reader mode, arxiv-2411-12035 page 6: two boxed listings with captions below. Each caption sits with its own
 * preformatted block, nothing is duplicated, and no "Inferred diagram" blob appears.
 */
const URL = '/?file=%2Ftest-documents%2Farxiv-2411-12035-dns-parsing.pdf&mode=reflow';

test('page 6 figures: own captions, preformatted blocks, no duplicates', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto(URL);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  const sec = page.locator('.odv-root > .odv-mode-reflow section[data-page="6"]');
  await expect(sec).toBeAttached();
  await expect(sec.locator('text=Inferred diagram')).toHaveCount(0);
  const figures = sec.locator('figure.odv-pdf-reflow-figure');
  await expect(figures).toHaveCount(2);
  await expect(figures.nth(0).locator('figcaption')).toHaveText('FIGURE 1 Example of a simple zone file');
  await expect(figures.nth(0).locator('pre')).toContainText('$ORIGIN example.com.');
  await expect(figures.nth(1).locator('figcaption')).toHaveText(
    'FIGURE 2 Augmented Backus–Naur form (ABNF) grammar for items in resource records',
  );
  const abnf = (await figures.nth(1).locator('pre').innerText()).split('\n').filter((l) => l.trim() !== '');
  expect(abnf).toHaveLength(8);
  expect(abnf[0]).toContain('⟨non-special⟩ ::=');
  await expect(sec.getByText('FIGURE 1 Example of a simple zone file')).toHaveCount(1);
  await expect(sec.getByText('⟨non-special⟩ ::=', { exact: false })).toHaveCount(1);
  await figures.nth(1).scrollIntoViewIfNeeded();
});
