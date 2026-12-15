import { expect, test, type Page } from '@playwright/test';

/**
 * URL-backed view state: `mode`, `zoom`, `page`, `slide` and `pos` restore on deep links and mirror back
 * into the address bar with replace (never new history entries).
 */

const THESIS = '/test-documents/hart-natural-law-thesis.docx';
const DECK = '/test-documents/sample-deck.pptx';

async function openDocument(page: Page, search: string) {
  await page.goto(`/?file=${search}`);
  const stage = page.getByTestId('document-stage');
  await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  return stage;
}

function workspace(page: Page) {
  return page.locator('#odv-document-workspace');
}

async function urlParams(page: Page): Promise<URLSearchParams> {
  return new URLSearchParams(await page.evaluate(() => window.location.search));
}

test.describe('URL view state', () => {
  test('deep link restores Reader mode, 125% zoom and scroll position', async ({ page }) => {
    await openDocument(page, `${encodeURIComponent(THESIS)}&mode=reflow&zoom=125&pos=0.35`);

    await expect(page.getByRole('button', { name: 'Reader' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Pages' })).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByRole('group', { name: 'Text size' })).toContainText('125%');

    await expect
      .poll(() => workspace(page).evaluate((el) => el.scrollTop), { timeout: 10_000 })
      .toBeGreaterThan(100);
  });

  test('Pages, zoom and jumps mirror into the URL with replace, not new history entries', async ({
    page,
  }) => {
    const stage = await openDocument(page, encodeURIComponent(THESIS));
    await expect(stage.locator('.odv-page').first()).toBeAttached();

    const historyBefore = await page.evaluate(() => window.history.length);

    await page.getByRole('button', { name: 'Pages' }).click();
    await expect(page.getByRole('button', { name: 'Pages' })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await urlParams(page)).get('mode')).toBe('paginated');

    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect
      .poll(async () => (await urlParams(page)).get('zoom'), { timeout: 5_000 })
      .toMatch(/^\d+$/);

    await workspace(page).evaluate((el) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2);
    });
    await expect
      .poll(async () => Number((await urlParams(page)).get('page')), { timeout: 5_000 })
      .toBeGreaterThan(1);

    const params = await urlParams(page);
    expect(params.get('file')).toBe(THESIS);
    expect(params.get('mode')).toBe('paginated');
    expect(params.get('zoom')).toMatch(/^\d+$/);

    expect(await page.evaluate(() => window.history.length)).toBe(historyBefore);
  });

  test('deep-linked presentation opens on slide 3', async ({ page }) => {
    await openDocument(page, `${encodeURIComponent(DECK)}&slide=3`);

    await expect(page.locator('section.odv-slide[data-slide-index="2"]')).toBeInViewport();
    await expect(page.locator('section.odv-slide[data-slide-index="0"]')).not.toBeInViewport();
    expect((await urlParams(page)).get('slide')).toBe('3');
  });
});
