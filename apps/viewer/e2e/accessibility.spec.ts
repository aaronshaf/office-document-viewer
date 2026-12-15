import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

async function expectNoSeriousAxe(page: Page, context: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const severe = results.violations.filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  expect(
    severe,
    `axe violations on ${context}: ${severe.map((v) => `${v.id}: ${v.help}`).join('; ')}`,
  ).toEqual([]);
}

function isMobileViewport(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) < 768;
}

test.describe('accessibility — keyboard, focus management, landmarks & WCAG 2.1 AA', () => {
  test('Landing page has skip link, proper landmarks, and zero serious axe violations', async ({
    page,
  }) => {
    await page.goto('/');
    const skip = page.getByRole('link', { name: 'Skip to documents' });
    await expect(skip).toHaveAttribute('href', '#odv-landing-browser');

    // First Tab lands on the skip link and reveals it.
    await page.keyboard.press('Tab');
    await expect(skip).toBeFocused();
    await skip.click();
    await expect(page.locator('#odv-landing-browser')).toBeFocused();

    await expectNoSeriousAxe(page, 'Landing page');
  });

  test('PDF viewer has skip link, page regions, live mode announcements, and Display dialog focus trap', async ({
    page,
  }) => {
    test.skip(isMobileViewport(page), 'Desktop keyboard & Display popover flow');
    await page.goto('/?file=%2Fsamples%2Fiso-32000-pdf-showcase.pdf');
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 30_000 });

    // Skip-to-document link focuses the document workspace.
    const skip = page.getByRole('link', { name: 'Skip to document' });
    await expect(skip).toHaveAttribute('href', '#odv-document-workspace');
    await page.keyboard.press('Tab');
    await expect(skip).toBeFocused();
    await skip.click();
    await expect(page.locator('#odv-document-workspace')).toBeFocused();

    // PDF pages expose accessible region labels.
    await expect(stage.getByRole('region', { name: 'Page 1 of 3' })).toBeVisible();
    await expect(stage.getByRole('region', { name: 'Page 3 of 3' })).toBeVisible();

    // Switching layout announces the mode change in the polite live region.
    await page.getByRole('button', { name: 'Reader', exact: true }).click();
    await expect(page.getByTestId('viewer-status')).toHaveText('Reader view');
    await expect(stage.getByRole('region', { name: 'Page 1 of 3' })).toBeVisible();

    // Display dialog moves focus inside on open, traps Tab, and restores focus on Escape.
    const displayTrigger = page.getByTestId('display-menu-button');
    await displayTrigger.click();
    const displayDialog = page.getByTestId('display-popover');
    await expect(displayDialog).toBeVisible();
    await expect
      .poll(() =>
        displayDialog.evaluate((el) => el.contains(document.activeElement)),
      )
      .toBe(true);

    // Shift+Tab from first control wraps cleanly to the last focusable inside Display dialog.
    await page.keyboard.press('Shift+Tab');
    await expect
      .poll(() =>
        displayDialog.evaluate((el) => el.contains(document.activeElement)),
      )
      .toBe(true);

    await page.keyboard.press('Escape');
    await expect(displayDialog).toHaveCount(0);
    await expect(displayTrigger).toBeFocused();

    // Inspector landmark uses format-neutral accessible name.
    await page.keyboard.press('i');
    await expect(page.getByRole('complementary', { name: 'Document inspector' })).toBeVisible();
    await expectNoSeriousAxe(page, 'PDF viewer with Document inspector open');
  });

  test('Presentation mode traps Tab focus and restores focus on Escape', async ({
    page,
  }) => {
    test.skip(isMobileViewport(page), 'Desktop presentation mode flow');
    await page.goto('/?file=%2Ftest-documents%2Fsample-deck.pptx');
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 30_000 });

    const presentBtn = page.getByRole('button', { name: 'Present', exact: true });
    await presentBtn.click();
    const overlay = page.getByTestId('presentation-overlay');
    await expect(overlay).toBeVisible();
    await expect
      .poll(() => overlay.evaluate((el) => el.contains(document.activeElement)))
      .toBe(true);

    // Tabbing 8 times stays strictly trapped inside the presentation modal.
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      const inside = await overlay.evaluate((el) => el.contains(document.activeElement));
      expect(inside).toBe(true);
    }

    await expectNoSeriousAxe(page, 'Presentation overlay');
    await page.keyboard.press('Escape');
    await expect(overlay).toHaveCount(0);
    await expect(presentBtn).toBeFocused();
  });

  test('DOCX footnotes expose descriptive doc-noteref labels and work cleanly under reduced motion', async ({
    page,
  }) => {
    test.skip(isMobileViewport(page), 'Desktop reduced-motion & footnote semantics flow');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/?file=%2Ftest-documents%2Fhart-natural-law-thesis.docx');
    const stage = page.getByTestId('document-stage');
    await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });

    const firstRef = stage.locator('a.odv-fnref[role="doc-noteref"]').first();
    await expect(firstRef).toHaveAttribute('aria-label', /^Footnote /);
    await expectNoSeriousAxe(page, 'DOCX under reduced-motion');
  });

  test('Mobile More sheet moves focus inside and restores focus on Escape', async ({
    page,
  }) => {
    test.skip(!isMobileViewport(page), 'Mobile More sheet focus test');
    await page.goto('/?file=%2Fsamples%2Fiso-32000-pdf-showcase.pdf');
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 30_000,
    });
    const moreBtn = page.getByTestId('mobile-more-button');
    await moreBtn.click();
    const sheet = page.getByTestId('mobile-more-sheet');
    await expect(sheet).toBeVisible();
    await expect
      .poll(() => sheet.evaluate((el) => el.contains(document.activeElement)))
      .toBe(true);
    await expectNoSeriousAxe(page, 'Mobile More sheet');
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(moreBtn).toBeFocused();
  });
});
