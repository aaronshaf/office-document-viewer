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

  test('landing page offers drop-zone file input and sample documents', async ({ page }) => {
    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Open an Office document' })).toBeVisible();
    await expect(page.locator('input[type="file"][accept*=".docx"]')).toHaveCount(1);
    await expect(page.getByRole('button', { name: /test1\.docx/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /english-en\.docx/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /test1\.odt/ })).toBeVisible();
  });

  test('landing search and format filters narrow the sample library, with an empty state', async ({
    page,
  }) => {
    await page.goto('/');
    const search = page.getByRole('searchbox', { name: 'Search sample documents' });
    await search.fill('pdf');
    await expect(page.getByRole('button', { name: /RFC 9457/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /test1\.docx/ })).toHaveCount(0);

    await search.fill('zzzz-no-such-file');
    await expect(page.getByText('No matching documents')).toBeVisible();
    await page.getByRole('button', { name: 'Reset filters' }).click();
    await expect(search).toHaveValue('');
    await expect(page.getByRole('button', { name: /test1\.docx/ })).toBeVisible();

    await page.getByRole('button', { name: 'ODT', exact: true }).click();
    await expect(page).toHaveURL(/[?&]type=odt\b/);
    await expect(page.getByRole('button', { name: /test1\.odt/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /test1\.docx/ })).toHaveCount(0);

    // Reload preserves the format filter from the URL query parameter.
    await page.reload();
    await expect(page.getByRole('button', { name: 'ODT', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByRole('button', { name: /test1\.odt/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /test1\.docx/ })).toHaveCount(0);

    // Switching back to All removes ?type= from the route.
    await page.getByRole('button', { name: 'All', exact: true }).click();
    await expect(page).not.toHaveURL(/[?&]type=/);
    await expect(page.getByRole('button', { name: /test1\.docx/ })).toBeVisible();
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
