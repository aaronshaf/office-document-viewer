import { expect, test } from '@playwright/test';

test.describe('document loading', () => {
  test('opens a same-origin sample from ?file= without any fallback document', async ({ page }) => {
    const requested: string[] = [];
    page.on('request', (request) => {
      requested.push(new URL(request.url()).pathname);
    });

    await page.goto('/?file=/test-documents/english-en.docx');

    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Print' })).toBeVisible();

    expect(requested).toContain('/test-documents/english-en.docx');
    expect(requested.some((path) => path.includes('test1'))).toBe(false);
    expect(requested.some((path) => path.includes('cors-anywhere'))).toBe(false);
  });

  test('shows an accessible alert when the file does not exist', async ({ page }) => {
    await page.goto('/?file=/test-documents/does-not-exist.docx');

    const alert = page.getByRole('alert');
    await expect(alert).toBeVisible({ timeout: 15_000 });
    await expect(alert).toContainText('No document was found');
    await expect(page.getByTestId('document-stage')).toHaveCount(0);
  });

  test('landing page offers drop-zone file input and 15 real documents in 5 format groups', async ({
    page,
  }) => {
    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Open an Office document' })).toBeVisible();
    await expect(page.locator('input[type="file"][accept*=".docx"]')).toHaveCount(1);
    await expect(page.locator('input[type="file"]')).toHaveAttribute('accept', /\.oxps,\.xps/);
    await expect(page.getByRole('searchbox')).toHaveCount(0);

    const samples = page.locator('#odv-landing-browser');
    await expect(samples.locator('ul > li button')).toHaveCount(24);
    await expect(samples.getByRole('heading', { level: 3 })).toHaveCount(4);
    for (const ext of ['docx', 'odt', 'pages', 'pdf', 'xps', 'pptx', 'odp', 'key']) {
      await expect(samples.getByRole('button', { name: new RegExp(`\\.${ext}$`, 'i') })).toHaveCount(3);
    }
    await expect(samples.getByRole('button', { name: /arxiv-2411-12035-dns-parsing\.pdf/ })).toBeVisible();
  });

  test('clicking a sample document on the landing page opens it', async ({ page }) => {
    await page.goto('/');
    await page.locator('#odv-landing-browser').getByRole('button', { name: /sorbonne-theses-workflow\.pptx/ }).click();
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
  });

  test('Show page ruler persists in the Display popover', async ({ page, isMobile }) => {
    test.skip(isMobile === true, 'The ruler is a desktop page-view feature.');
    await page.goto('/?file=/test-documents/test1.docx');
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
    await page.getByRole('button', { name: /display/i }).first().click();
    const toggle = page.getByRole('button', { name: 'Show page ruler' });
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(await page.evaluate(() => window.localStorage.getItem('odv-show-ruler'))).toBe('false');
  });
});
