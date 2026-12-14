import { expect, test } from '@playwright/test';

/** An OLE compound header with no valid encryption streams: detected as protected, never decryptable. */
function fakeEncryptedPackage(): Buffer {
  const bytes = Buffer.alloc(4096);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(bytes);
  return bytes;
}

test.describe('password unlock dialog', () => {
  test('opens for protected files, keeps open on a wrong password, and cancels cleanly', async ({ page }) => {
    await page.goto('/');
    await page.locator('#document-file-input').setInputFiles({
      name: 'locked.docx',
      mimeType: 'application/octet-stream',
      buffer: fakeEncryptedPackage(),
    });

    const dialog = page.getByTestId('password-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('never uploaded');
    const input = page.getByTestId('password-input');
    await expect(input).toHaveAttribute('type', 'password');
    await expect(input).toBeFocused();

    await input.fill('not-the-password');
    await page.getByTestId('password-submit').click();
    await expect(page.getByTestId('password-error')).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(input).toHaveValue('');

    await page.getByTestId('password-cancel').click();
    await expect(dialog).toHaveCount(0);
  });
});

test.describe('presentation playback', () => {
  test('presenter notes panel toggles inside presentation mode', async ({ page }) => {
    await page.goto('/?file=/test-documents/sample-deck.pptx');
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
    await page.getByRole('button', { name: 'Present', exact: true }).click();
    await expect(page.getByTestId('presentation-overlay')).toBeVisible();

    await page.getByTestId('presenter-notes-toggle').click();
    await expect(page.getByTestId('presenter-notes-panel')).toBeVisible();
    await expect(page.getByTestId('presenter-next-slide')).toBeVisible();

    await page.getByTestId('presenter-notes-toggle').click();
    await expect(page.getByTestId('presenter-notes-panel')).toHaveCount(0);
  });
});
