import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/** WCAG 2.1 AA: every rule in the wcag2a / wcag2aa / wcag21a / wcag21aa tag sets must pass. */
async function expectNoWcagAAViolations(page: Page, context: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    results.violations,
    `axe WCAG 2.1 AA violations on ${context}: ${results.violations
      .map((violation) => `${violation.id}: ${violation.help}`)
      .join('; ')}`,
  ).toEqual([]);
}

async function chooseLanguage(page: Page, code: string): Promise<void> {
  await page.getByTestId('language-selector').selectOption(code);
}

test.describe('internationalisation', () => {
  test('Landing switches to Spanish, sets html[lang], and keeps the choice after reload', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'Open an Office document' })).toBeVisible();

    await chooseLanguage(page, 'es');

    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    await expect(
      page.getByRole('heading', { level: 1, name: 'Abrir un documento de Office' }),
    ).toBeVisible();
    await expect(page.getByRole('region', { name: 'Documentos de ejemplo' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Abrir URL', exact: true })).toBeVisible();

    await page.reload();

    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expect(page.getByTestId('language-selector')).toHaveValue('es');
    await expect(
      page.getByRole('heading', { level: 1, name: 'Abrir un documento de Office' }),
    ).toBeVisible();
  });

  test('Viewer honours ?lang=fr for menus, toolbar and html[lang]', async ({ page }) => {
    await page.goto('/?file=/test-documents/sample-deck.pptx&lang=fr');

    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
    await expect(page.getByRole('button', { name: 'Fichier', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Affichage', exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Outils', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Aide', exact: true })).toBeVisible();
  });

  test('Arabic flips the chrome to RTL; Landing has zero WCAG 2.1 AA violations in es and ar', async ({
    page,
  }) => {
    await page.goto('/');

    await chooseLanguage(page, 'es');
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expectNoWcagAAViolations(page, 'Landing (es)');

    await chooseLanguage(page, 'ar');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expectNoWcagAAViolations(page, 'Landing (ar)');
  });

  test('Arabic UI keeps rendered document pages left-to-right', async ({ page }) => {
    await page.goto('/?file=/test-documents/english-en.docx&lang=ar');

    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('.odv-page').first()).toHaveCSS('direction', 'ltr');
  });
});
