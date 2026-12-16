import { expect, test } from '@playwright/test';

/** OpenXPS / Microsoft XPS 1.0 must be registered as Web File Handling extensions alongside the other formats. */
test.describe('PWA file handling: OpenXPS / XPS', () => {
  test('manifest.webmanifest file_handlers register .oxps and .xps', async ({ request }) => {
    const response = await request.get('/manifest.webmanifest');
    expect(response.status()).toBe(200);
    const manifest = (await response.json()) as {
      file_handlers?: { accept?: Record<string, string[]> }[];
    };
    const handlers = manifest.file_handlers ?? [];
    const acceptFor = (mime: string): string[] =>
      handlers.flatMap((handler) => handler.accept?.[mime] ?? []);

    expect(acceptFor('application/oxps')).toContain('.oxps');
    expect(acceptFor('application/vnd.ms-xpsdocument')).toContain('.xps');

    const allExtensions = handlers.flatMap((handler) => Object.values(handler.accept ?? {}).flat());
    expect(allExtensions).toEqual(expect.arrayContaining(['.oxps', '.xps']));
  });

  test('landing file input accepts .oxps and .xps', async ({ page }) => {
    await page.goto('/');
    const accept = await page.locator('input[type="file"]#document-file-input').getAttribute('accept');
    expect(accept).toContain('.oxps');
    expect(accept).toContain('.xps');
  });
});

/** Apple Pages and Keynote must be registered as Web File Handling extensions and accepted by the landing input. */
test.describe('PWA file handling: Apple Pages / Keynote', () => {
  test('manifest.webmanifest file_handlers register .pages and .key', async ({ request }) => {
    const response = await request.get('/manifest.webmanifest');
    expect(response.status()).toBe(200);
    const manifest = (await response.json()) as {
      file_handlers?: { accept?: Record<string, string[]> }[];
    };
    const handlers = manifest.file_handlers ?? [];
    const acceptFor = (mime: string): string[] =>
      handlers.flatMap((handler) => handler.accept?.[mime] ?? []);

    expect(acceptFor('application/vnd.apple.pages')).toContain('.pages');
    expect(acceptFor('application/vnd.apple.keynote')).toContain('.key');

    const allExtensions = handlers.flatMap((handler) => Object.values(handler.accept ?? {}).flat());
    expect(allExtensions).toEqual(expect.arrayContaining(['.pages', '.key']));
  });

  test('landing file input accepts .pages and .key', async ({ page }) => {
    await page.goto('/');
    const accept = await page.locator('input[type="file"]#document-file-input').getAttribute('accept');
    expect(accept).toContain('.pages');
    expect(accept).toContain('.key');
  });
});
