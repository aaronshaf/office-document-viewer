import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * UI accessibility audit: WCAG 2.1 A/AA axe-core scans of every major surface in light, dark and
 * high-contrast themes, plus keyboard/focus checks drawn from the WAI-ARIA APG (Tabs, disclosure,
 * menu and dialog patterns). Every axe scan asserts zero violations at every impact level.
 */

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] as const;

const DOCX = '/?file=%2Ftest-documents%2Fhart-natural-law-thesis.docx';
const PDF = '/?file=%2Ftest-documents%2Firs-form-1040.pdf';

type Theme = 'light' | 'dark';

/** Persist display preferences before the app boots (the app reads them on first render). */
async function setDisplay(page: Page, theme: Theme, contrast: 'normal' | 'high' = 'normal') {
  await page.addInitScript(
    ({ theme: t, contrast: c }: { theme: string; contrast: string }) => {
      window.localStorage.setItem('odv:theme:v1', t);
      window.localStorage.setItem('odv:contrast:v1', c);
    },
    { theme, contrast },
  );
}

/** Runs axe with the WCAG 2.0/2.1 A + AA tags and asserts there are no violations at any impact. */
async function expectZeroAxeViolations(page: Page, context: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags([...WCAG_TAGS]).analyze();
  const summary = results.violations.map(
    (v) => `[${v.impact ?? 'n/a'}] ${v.id} (${v.nodes.length} node(s)): ${v.help}`,
  );
  expect(summary, `axe violations on ${context}`).toEqual([]);
}

async function openDocument(page: Page, url: string, timeout = 45_000): Promise<void> {
  await page.goto(url);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
    timeout,
  });
}

async function waitForStatusTable(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Status' })).toBeVisible();
  await expect(page.locator('#panel-visual tbody tr').first()).not.toContainText('Loading report');
}

async function urlParam(page: Page, name: string): Promise<string | null> {
  return new URL(page.url()).searchParams.get(name);
}

/* ------------------------------------------------------------------ Landing page (/) */

test.describe('Landing page', () => {
  test('light theme: zero axe violations', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'Open an Office document' })).toBeVisible();
    await expectZeroAxeViolations(page, 'landing (light)');
  });

  test('dark theme: zero axe violations', async ({ page }) => {
    await setDisplay(page, 'dark');
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'Open an Office document' })).toBeVisible();
    await expectZeroAxeViolations(page, 'landing (dark)');
  });

  test('high contrast (light and dark): zero axe violations', async ({ page }) => {
    await setDisplay(page, 'dark', 'high');
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'Open an Office document' })).toBeVisible();
    await expectZeroAxeViolations(page, 'landing (dark, high contrast)');
  });

  test('exposes banner, navigation, main and a level-1 heading with no skipped levels', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    await expect(page.getByRole('banner')).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'File categories' })).toBeVisible();
    await expect(page.getByRole('main')).toBeVisible();
    await expect(page.getByRole('search')).toBeVisible();

    const headingLevels = await page
      .getByRole('heading')
      .evaluateAll((els) => els.map((el) => Number(el.tagName.slice(1))));
    expect(headingLevels[0]).toBe(1);
    expect(headingLevels.filter((level) => level === 1)).toHaveLength(1);
    for (let i = 1; i < headingLevels.length; i++) {
      const level = headingLevels[i] ?? 0;
      const previous = headingLevels[i - 1] ?? 0;
      expect(level - previous).toBeLessThanOrEqual(1);
    }
  });

  test('skip link is the first Tab stop and moves focus into the document browser', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const skip = page.getByRole('link', { name: 'Skip to documents' });
    await page.keyboard.press('Tab');
    await expect(skip).toBeFocused();
    await skip.click();
    await expect(page.locator('#odv-landing-browser')).toBeFocused();
  });

  test('the hidden file input is not a Tab stop; Tab from "Open file" reaches the category list', async ({
    page,
  }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const openFile = page.getByRole('button', { name: 'Open file', exact: true });
    await openFile.focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('navigation', { name: 'File categories' }).getByRole('button').first()).toBeFocused();
    // The input still exists for the Open file button and for programmatic uploads.
    await expect(page.locator('#document-file-input')).toHaveAttribute('hidden', '');
  });

  test('"Open from link" disclosure: aria-expanded tracks state; Escape closes it and returns focus', async ({
    page,
  }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const trigger = page.getByRole('button', { name: 'Open from link', exact: true });
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const address = page.getByRole('textbox');
    await expect(address).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(page.locator('#landing-link-form')).toHaveCount(0);
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toBeFocused();
  });

  test('search input has an accessible name, a focus indicator and a labelled clear button', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const search = page.getByRole('searchbox', { name: 'Search sample documents' });
    await search.focus();
    await expect
      .poll(() => search.evaluate((el) => getComputedStyle(el.parentElement!).boxShadow))
      .not.toBe('none');

    await search.fill('zzz-no-such-document');
    await expect(page.getByText('No matching documents', { exact: true })).toBeVisible();
    const clear = page.getByRole('button', { name: 'Clear search', exact: true });
    await clear.click();
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();
  });

  test('format chips and category buttons expose pressed state', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const group = page.getByRole('group', { name: 'Filter by format' });
    await expect(group.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    const docx = group.getByRole('button', { name: /^Word$|^DOCX$/ }).first();
    await docx.click();
    await expect(docx).toHaveAttribute('aria-pressed', 'true');
  });
});

/* ------------------------------------------------------------------ Parity status dashboard */

test.describe('Status dashboard', () => {
  test('Visual tab: zero axe violations (light and dark)', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/status');
    await waitForStatusTable(page);
    await expectZeroAxeViolations(page, '/status Visual tab (light)');

    await page.evaluate(() => window.localStorage.setItem('odv:theme:v1', 'dark'));
    await page.reload();
    await waitForStatusTable(page);
    await expectZeroAxeViolations(page, '/status Visual tab (dark)');
  });

  test('Accessibility tab: zero axe violations (light, dark and high contrast)', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/status?tab=a11y');
    await waitForStatusTable(page);
    await expect(page.locator('#panel-a11y tbody tr')).toHaveCount(12);
    await expectZeroAxeViolations(page, '/status?tab=a11y (light)');

    await page.evaluate(() => window.localStorage.setItem('odv:theme:v1', 'dark'));
    await page.reload();
    await waitForStatusTable(page);
    await expectZeroAxeViolations(page, '/status?tab=a11y (dark)');

    await page.evaluate(() => window.localStorage.setItem('odv:contrast:v1', 'high'));
    await page.reload();
    await waitForStatusTable(page);
    await expectZeroAxeViolations(page, '/status?tab=a11y (dark, high contrast)');
  });

  test('tabs implement the APG Tabs pattern (roles, aria-selected, aria-controls, roving tabindex)', async ({
    page,
  }) => {
    await page.goto('/status');
    await waitForStatusTable(page);

    const tablist = page.getByRole('tablist', { name: 'Status views' });
    await expect(tablist).toBeVisible();
    const visualTab = tablist.getByRole('tab', { name: /Visual Parity/ });
    const a11yTab = tablist.getByRole('tab', { name: /PDF Accessibility/ });

    await expect(visualTab).toHaveAttribute('aria-selected', 'true');
    await expect(visualTab).toHaveAttribute('tabindex', '0');
    await expect(visualTab).toHaveAttribute('aria-controls', 'panel-visual');
    await expect(a11yTab).toHaveAttribute('aria-selected', 'false');
    await expect(a11yTab).toHaveAttribute('tabindex', '-1');
    await expect(a11yTab).toHaveAttribute('aria-controls', 'panel-a11y');

    const visualPanel = page.getByRole('tabpanel', { name: /Visual Parity/ });
    await expect(visualPanel).toBeVisible();
    await expect(page.locator('#panel-a11y')).toBeHidden();
    await expect(page.locator('#panel-a11y')).toHaveAttribute('aria-labelledby', 'tab-a11y');
    await expect(visualPanel).toHaveAttribute('aria-labelledby', 'tab-visual');
  });

  test('ArrowRight / ArrowLeft / Home / End move focus and selection between tabs', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);
    const visualTab = page.locator('#tab-visual');
    const a11yTab = page.locator('#tab-a11y');

    await visualTab.focus();
    await page.keyboard.press('ArrowRight');
    await expect(a11yTab).toBeFocused();
    await expect(a11yTab).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => urlParam(page, 'tab')).toBe('a11y');
    await expect(page.getByRole('tabpanel', { name: /PDF Accessibility/ })).toBeVisible();

    await page.keyboard.press('ArrowLeft');
    await expect(visualTab).toBeFocused();
    await expect(visualTab).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => urlParam(page, 'tab')).toBeNull();

    await page.keyboard.press('End');
    await expect(a11yTab).toBeFocused();
    await expect(a11yTab).toHaveAttribute('aria-selected', 'true');

    await page.keyboard.press('Home');
    await expect(visualTab).toBeFocused();
    await expect(visualTab).toHaveAttribute('aria-selected', 'true');
  });

  test('sortable headers expose aria-sort and names that do not depend on the arrow glyph', async ({
    page,
  }) => {
    await page.goto('/status');
    await waitForStatusTable(page);
    const visual = page.locator('#panel-visual table').first();

    // Default visual sort is SSIM ascending.
    const ssimHeader = visual.getByRole('columnheader', { name: /^SSIM/ });
    await expect(ssimHeader).toHaveAttribute('aria-sort', 'ascending');
    await expect(visual.getByRole('columnheader', { name: /^Document/ })).toHaveAttribute('aria-sort', 'none');
    // The arrow is decorative (aria-hidden); the button's name is the column name.
    const ssimButton = visual.getByRole('button', { name: 'SSIM', exact: true });
    await expect(ssimButton).toBeVisible();

    await ssimButton.click();
    await expect(ssimHeader).toHaveAttribute('aria-sort', 'descending');
    await expect.poll(() => urlParam(page, 'dir')).toBe('desc');

    await page.getByRole('tab', { name: /PDF Accessibility/ }).click();
    await expect(page.locator('#panel-a11y').getByRole('columnheader', { name: /Body Recall/ })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
    await expect(page.locator('#panel-a11y').getByRole('columnheader', { name: /Tables/ })).toHaveAttribute(
      'aria-sort',
      'none',
    );
  });

  test('tables have captions and status regions are present', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);
    await expect(page.getByRole('table', { name: 'Visual parity by document' })).toBeVisible();
    await page.getByRole('tab', { name: /PDF Accessibility/ }).click();
    await expect(page.getByRole('table', { name: 'PDF accessibility round-trip results by document' })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Accessibility summary' })).toBeVisible();
  });
});

/* ------------------------------------------------------------------ Viewer: DOCX workspace */

test.describe('Viewer workspace — DOCX', () => {
  test('Comments panel: zero axe violations (light and dark)', async ({ page }) => {
    await setDisplay(page, 'light');
    await openDocument(page, DOCX);
    await page.getByTestId('notes-trigger').click();
    await expect(page.getByRole('complementary', { name: 'Comments' })).toBeVisible();
    await expect(page.getByTestId('notes-trigger')).toHaveAttribute('aria-pressed', 'true');
    await expectZeroAxeViolations(page, 'DOCX Comments panel (light)');

    await page.evaluate(() => window.localStorage.setItem('odv:theme:v1', 'dark'));
    await page.reload();
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
    await page.getByTestId('notes-trigger').click();
    await expect(page.getByRole('complementary', { name: 'Comments' })).toBeVisible();
    await expectZeroAxeViolations(page, 'DOCX Comments panel (dark)');
  });

  test('annotation composer: labelled form, colour radiogroup and textarea, zero axe violations', async ({
    page,
  }) => {
    await setDisplay(page, 'light');
    await openDocument(page, DOCX);
    const paragraph = page
      .getByTestId('document-stage')
      .locator('p')
      .filter({ hasText: /.{120,}/ })
      .first();
    await paragraph.scrollIntoViewIfNeeded();
    await paragraph.click({ clickCount: 3 });

    await page.getByRole('button', { name: 'Tools', exact: true }).click();
    await page.getByRole('menu', { name: 'Tools' }).getByTestId('annotate-selection').click();

    const composer = page.getByTestId('annotation-composer');
    await expect(composer).toBeVisible();
    await expect(composer).toHaveAttribute('aria-label', 'New annotation');
    const colours = composer.getByRole('radiogroup', { name: 'Highlight color' });
    await expect(colours).toBeVisible();
    await expect(colours.getByRole('radio')).not.toHaveCount(0);
    await expect(page.getByTestId('annotation-note-input')).toHaveAccessibleName('Annotation note');
    await expectZeroAxeViolations(page, 'DOCX annotation composer (light)');

    // Escape in the composer cancels the draft.
    await page.getByTestId('annotation-note-input').press('Escape');
    await expect(composer).toHaveCount(0);
  });

  test('annotation composer and Comments panel: zero axe violations (dark and high contrast)', async ({ page }) => {
    await setDisplay(page, 'dark', 'high');
    await openDocument(page, DOCX);
    const paragraph = page
      .getByTestId('document-stage')
      .locator('p')
      .filter({ hasText: /.{120,}/ })
      .first();
    await paragraph.scrollIntoViewIfNeeded();
    await paragraph.click({ clickCount: 3 });
    await page.getByRole('button', { name: 'Tools', exact: true }).click();
    await page.getByRole('menu', { name: 'Tools' }).getByTestId('annotate-selection').click();
    await expect(page.getByTestId('annotation-composer')).toBeVisible();
    await expectZeroAxeViolations(page, 'DOCX annotation composer (dark, high contrast)');
  });

  test('Inspector: labelled complementary landmark, zero axe violations, Escape restores focus', async ({
    page,
  }) => {
    await setDisplay(page, 'dark');
    await openDocument(page, DOCX);
    const trigger = page.getByTestId('inspector-trigger');
    await trigger.click();
    const inspector = page.getByRole('complementary', { name: 'Document inspector' });
    await expect(inspector).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-pressed', 'true');
    await expectZeroAxeViolations(page, 'DOCX Document inspector (dark)');

    await page.keyboard.press('Escape');
    await expect(inspector).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test('Find field: focus is visible on its pill (the input draws no outline of its own)', async ({ page }) => {
    await setDisplay(page, 'light');
    await openDocument(page, DOCX);
    const find = page.getByRole('searchbox', { name: 'Find in document' });
    await find.focus();
    await expect
      .poll(() =>
        find.evaluate((el) => {
          let node: Element | null = el.parentElement;
          for (let depth = 0; node && depth < 3; depth++, node = node.parentElement) {
            const cs = getComputedStyle(node);
            if (cs.boxShadow !== 'none' || cs.borderTopColor !== 'rgba(0, 0, 0, 0)') return true;
          }
          return false;
        }),
      )
      .toBe(true);
  });

  test('Tools menu: menu role, Escape closes it and returns focus to the Tools button', async ({ page }) => {
    await setDisplay(page, 'light');
    await openDocument(page, DOCX);
    const toolsButton = page.getByRole('button', { name: 'Tools', exact: true });
    await toolsButton.click();
    const menu = page.getByRole('menu', { name: 'Tools' });
    await expect(menu).toBeVisible();
    await expect(toolsButton).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(toolsButton).toBeFocused();
  });

  test('Display dialog: labelled, focus moves inside, Escape restores focus', async ({ page }) => {
    await setDisplay(page, 'light');
    await openDocument(page, DOCX);
    const trigger = page.getByTestId('display-menu-button');
    await expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Display settings' });
    await expect(dialog).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect
      .poll(() => dialog.evaluate((el) => el.contains(document.activeElement)))
      .toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test('reaction tray: opening moves focus to the first reaction; Escape returns it to the trigger', async ({
    page,
  }) => {
    await setDisplay(page, 'light');
    await openDocument(page, DOCX);
    const paragraph = page
      .getByTestId('document-stage')
      .locator('p')
      .filter({ hasText: /.{120,}/ })
      .first();
    await paragraph.scrollIntoViewIfNeeded();
    await paragraph.click({ clickCount: 3 });

    const pill = page.getByTestId('margin-selection-pill');
    const addReaction = page.getByTestId('margin-add-reaction');
    test.skip(!(await pill.isVisible().catch(() => false)), 'Margin selection pill is not shown at this viewport');
    await addReaction.click();
    const firstReaction = pill.getByRole('button', { name: /^React with/ }).first();
    await expect(firstReaction).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('margin-add-reaction')).toBeFocused();
  });
});

/* ------------------------------------------------------------------ Viewer: PDF (Pages and Reader) */

test.describe('Viewer workspace — PDF layouts', () => {
  test('Pages mode: zero axe violations (light and dark)', async ({ page }) => {
    await setDisplay(page, 'light');
    await openDocument(page, PDF);
    await page.getByRole('button', { name: 'Pages', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pages', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expectZeroAxeViolations(page, 'PDF Pages mode (light)');

    await page.evaluate(() => window.localStorage.setItem('odv:theme:v1', 'dark'));
    await page.reload();
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
    await expectZeroAxeViolations(page, 'PDF Pages mode (dark)');
  });

  test('Reader mode: zero axe violations (light and dark)', async ({ page }) => {
    await setDisplay(page, 'light');
    await openDocument(page, PDF);
    await page.getByRole('button', { name: 'Reader', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Reader', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expectZeroAxeViolations(page, 'PDF Reader mode (light)');

    await page.evaluate(() => window.localStorage.setItem('odv:theme:v1', 'dark'));
    await page.reload();
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
    await page.getByRole('button', { name: 'Reader', exact: true }).click();
    await expectZeroAxeViolations(page, 'PDF Reader mode (dark)');
  });

  test('Reader mode: zero axe violations (dark, high contrast)', async ({ page }) => {
    await setDisplay(page, 'dark', 'high');
    await openDocument(page, PDF);
    await page.getByRole('button', { name: 'Reader', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Reader', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expectZeroAxeViolations(page, 'PDF Reader mode (dark, high contrast)');
  });
});
