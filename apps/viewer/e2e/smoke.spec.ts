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
});
