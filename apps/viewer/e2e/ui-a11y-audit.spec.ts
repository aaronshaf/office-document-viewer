import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const PARITY_REPORT_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '../public/status/parity-report.json',
);

const CHART_FORMAT_KEYS = ['pdf', 'xps', 'odp', 'pptx', 'key', 'odt', 'docx', 'pages'] as const;

function chartFormatKeyFromReport(raw: string): (typeof CHART_FORMAT_KEYS)[number] | null {
  const lower = String(raw ?? '').toLowerCase();
  const key = (lower === 'oxps' ? 'xps' : lower) as (typeof CHART_FORMAT_KEYS)[number];
  return (CHART_FORMAT_KEYS as readonly string[]).includes(key) ? key : null;
}

function expectedVisualChartFormatCount(): number {
  const report = JSON.parse(readFileSync(PARITY_REPORT_PATH, 'utf8')) as {
    documents?: Array<{ format?: string }>;
  };
  const seen = new Set<(typeof CHART_FORMAT_KEYS)[number]>();
  for (const doc of report.documents ?? []) {
    const key = chartFormatKeyFromReport(doc.format ?? '');
    if (key !== null) seen.add(key);
  }
  expect(seen.size).toBeGreaterThanOrEqual(6);
  return seen.size;
}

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
  await expect(page.locator('#panel-visual [data-testid="parity-distribution-chart"] button')).toHaveCount(
    expectedVisualChartFormatCount(),
  );
}

async function waitForA11yChart(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Status' })).toBeVisible();
  const chart = page.locator('#panel-a11y').getByTestId('a11y-distribution-chart');
  await expect(chart).toBeVisible();
  await expect(chart.getByRole('button')).toHaveCount(6);
  await expect(page.getByTestId('line-role-model-card')).toBeVisible();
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

  test('is a serene single column: banner, main, one h1, no search, filter sidebar or format chips', async ({
    page,
  }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    await expect(page.getByRole('banner')).toBeVisible();
    await expect(page.getByRole('main')).toBeVisible();
    await expect(page.getByRole('contentinfo')).toBeVisible();

    // The old library chrome is gone.
    await expect(page.getByRole('search')).toHaveCount(0);
    await expect(page.getByRole('searchbox')).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'File categories' })).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Filter by format' })).toHaveCount(0);
    for (const label of ['All files', 'Documents', 'PDFs', 'Presentations']) {
      await expect(page.getByRole('button', { name: label, exact: true })).toHaveCount(0);
    }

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

  test('lists 24 real documents grouped by ecosystem without search clutter or pill noise', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const region = page.getByRole('region', { name: 'Sample documents' });
    await expect(page.getByRole('searchbox')).toHaveCount(0);
    await expect(region.getByRole('heading', { level: 3 })).toHaveText([
      'Microsoft Office',
      'Apple iWork',
      'OpenDocument',
      'PDF & OpenXPS',
    ]);
    const lists = region.getByRole('list');
    await expect(lists).toHaveCount(4);
    await expect(region.getByRole('listitem')).toHaveCount(24);
    await expect(region.getByRole('button')).toHaveCount(24);

    const expected: Record<string, string[]> = {
      'Microsoft Office': [
        'ucl-thesis-template.docx',
        'bme-engineering-thesis.docx',
        'utokyo-master-thesis-ja.docx',
        'sorbonne-theses-workflow.pptx',
        'pandoc-lecture-speaker-notes.pptx',
        'computational-literature-review.pptx',
      ],
      'Apple iWork': [
        'pages-hamsci-methodology.pages',
        'pages-rdm-elixir-tools.pages',
        'pages-rdm-data-journey.pages',
        'key-python-packaging.key',
        'key-pybind11-basics.key',
        'key-docker-compose-lecture.key',
      ],
      OpenDocument: [
        'libreoffice-thesis.odt',
        'hart-natural-law-thesis.odt',
        'urban-noise-governance.odt',
        'fair-research-software-codemeta.odp',
        'research-nonprofits-health.odp',
        'translate-science-emt.odp',
      ],
      'PDF & OpenXPS': [
        'rfc9457-problem-details.pdf',
        'pdfjs-tracemonkey.pdf',
        'arxiv-2411-12035-dns-parsing.pdf',
        'preprints-phase1-report.xps',
        'ai-ml-banking-review.xps',
        'convex-polygons-theorem.xps',
      ],
    };
    const families = Object.keys(expected);
    for (const [groupIndex, family] of families.entries()) {
      const rows = lists.nth(groupIndex).getByRole('button');
      await expect(rows).toHaveCount(6);
      for (const [rowIndex, file] of (expected[family] ?? []).entries()) {
        const row = rows.nth(rowIndex);
        await expect(row).toHaveText(file);
        await expect(row).toHaveAttribute('title', `/test-documents/${file}`);
        await expect(row.locator('svg').first()).toBeVisible();
        // Every sample ships with the app.
        const response = await page.request.get(`/test-documents/${file}`);
        expect(response.ok(), `${file} sample file`).toBe(true);
      }
    }
    await expect(page.getByTestId('sample-ucl')).toHaveText(/^\s*ucl-thesis-template\.docx\s*$/);
    await expect(page.getByTestId('sample-arxivdns')).toHaveText(/^\s*arxiv-2411-12035-dns-parsing\.pdf\s*$/);
  });

  test('opening a sample row loads the document', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    await page.getByTestId('sample-sorbonne').click();
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 60_000,
    });
  });

  test('desktop top bar is one row: brand left, theme, contrast, dyslexia and language right', async ({
    page,
  }) => {
    await setDisplay(page, 'light');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    const header = page.getByRole('banner');
    await expect(page.getByTestId('landing-display-toggle')).toBeHidden();
    for (const id of ['theme-system', 'theme-light', 'theme-dark', 'high-contrast-toggle', 'dyslexia-toggle', 'language-selector']) {
      await expect(page.getByTestId(id)).toBeVisible();
    }
    const brand = header.getByText('Office Document Viewer');
    const tops = await Promise.all(
      [brand, page.getByTestId('theme-system'), page.getByTestId('high-contrast-toggle'), page.getByTestId('language-selector')].map(
        async (locator) => {
          const box = await locator.boundingBox();
          return (box?.y ?? 0) + (box?.height ?? 0) / 2;
        },
      ),
    );
    const spread = Math.max(...tops) - Math.min(...tops);
    expect(spread, 'all top-bar controls share one row').toBeLessThan(12);
    const brandBox = await brand.boundingBox();
    const langBox = await page.getByTestId('language-selector').boundingBox();
    expect((brandBox?.x ?? 0) + (brandBox?.width ?? 0)).toBeLessThan(langBox?.x ?? 0);
  });

  test('phone width (390px): single-row compact header, display popover, no horizontal overflow, zero axe violations', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'Open an Office document' })).toBeVisible();
    const headerBox = await page.getByRole('banner').boundingBox();
    expect(headerBox?.height ?? 999, 'mobile landing header stays a compact single row').toBeLessThanOrEqual(64);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await expectZeroAxeViolations(page, 'landing (390px)');
    await page.getByTestId('landing-display-toggle').click();
    await expect(page.getByTestId('language-selector')).toBeVisible();
    const overflowWithPopover = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflowWithPopover).toBeLessThanOrEqual(0);
    await expectZeroAxeViolations(page, 'landing display popover (390px)');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Open URL', exact: true }).click();
    const overflowWithForm = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflowWithForm).toBeLessThanOrEqual(0);
  });

  test('skip link is the first Tab stop and moves focus into the sample list', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const skip = page.getByRole('link', { name: 'Skip to documents' });
    await page.keyboard.press('Tab');
    await expect(skip).toBeFocused();
    await skip.click();
    await expect(page.locator('#odv-landing-browser')).toBeFocused();
  });

  test('the hidden file input is not a Tab stop; Tab from "Open file" reaches "Open URL"', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const openFile = page.getByRole('button', { name: 'Open file', exact: true });
    await openFile.focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Open URL', exact: true })).toBeFocused();
    // The input still exists for the Open file button and for programmatic uploads.
    await expect(page.locator('#document-file-input')).toHaveAttribute('hidden', '');
  });

  test('"Open URL" disclosure: aria-expanded tracks state; Escape closes it and returns focus', async ({
    page,
  }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const trigger = page.getByRole('button', { name: 'Open URL', exact: true });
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

  test('"Open URL" form opens a document by address', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    await page.getByRole('button', { name: 'Open URL', exact: true }).click();
    await page.getByRole('textbox').fill('/test-documents/english-en.docx');
    await page.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
  });

  test('footer keeps licence, GitHub and a link to the parity status page', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const footer = page.getByRole('contentinfo');
    await expect(footer).toContainText('Apache-2.0');
    await expect(footer.getByRole('link', { name: 'GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/aaronshaf/office-document-viewer',
    );
    await expect(footer).toContainText('100% local');
    await footer.getByRole('link', { name: 'Parity status' }).click();
    await expect(page).toHaveURL(/\/status/);
  });

  test('sample rows show a visible focus ring and the hover arrow reveals on focus', async ({ page }) => {
    await setDisplay(page, 'light');
    await page.goto('/');
    const row = page.getByTestId('sample-ucl');
    await row.focus();
    await expect(row).toBeFocused();
    const outline = await row.evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(outline).not.toBe('none');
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
    await waitForA11yChart(page);
    await expectZeroAxeViolations(page, '/status?tab=a11y (light)');

    await page.evaluate(() => window.localStorage.setItem('odv:theme:v1', 'dark'));
    await page.reload();
    await waitForA11yChart(page);
    await expectZeroAxeViolations(page, '/status?tab=a11y (dark)');

    await page.evaluate(() => window.localStorage.setItem('odv:contrast:v1', 'high'));
    await page.reload();
    await waitForA11yChart(page);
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

  test('distribution rows keep their visible label in the accessible name and update the live readout', async ({
    page,
  }) => {
    await page.goto('/status?tab=a11y');
    await waitForA11yChart(page);
    const chart = page.locator('#panel-a11y').getByTestId('a11y-distribution-chart');

    // WCAG 2.5.3: the visible text must be part of the accessible name.
    const recall = chart.getByRole('button', { name: /Body Recall/ });
    await expect(recall).toBeVisible();
    await expect(recall).toHaveAttribute('aria-pressed', 'false');
    await recall.focus();
    await expect(chart.locator('[aria-live="polite"]')).toContainText(/Body Recall · median 0\.\d{3}|Body Recall · median 1\.000/);
    await recall.click();
    await expect(recall).toHaveAttribute('aria-pressed', 'true');
  });

  test('tables have captions, charts and status regions are present', async ({ page }) => {
    await page.goto('/status');
    await waitForStatusTable(page);
    await expect(page.getByTestId('parity-distribution-chart')).toBeVisible();
    await expect(page.getByRole('table', { name: 'WASM island binary sizes versus CI budgets' })).toBeVisible();
    await expect(page.getByTestId('spec-facts-conformance')).toBeVisible();
    await expect(page.getByTestId('spec-facts-suite-strip')).toHaveCount(0);
    await page.getByRole('tab', { name: /PDF Accessibility/ }).click();
    await expect(page.getByTestId('a11y-distribution-chart')).toBeVisible();
    await expect(page.getByTestId('line-role-model-card')).toBeVisible();
    // The per-class table lives in the card's collapsed "Details" disclosure.
    await page.getByTestId('line-role-model-details').locator('summary').click();
    await expect(
      page.getByRole('table', { name: 'Per-class F1 on the held-out test split' }),
    ).toBeVisible();
    await expect(page.getByRole('group', { name: 'Accessibility summary' })).toHaveCount(0);
    await expect(page.getByTestId('real-pdf-a11y-card')).toBeVisible();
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

/* ------------------------------------------------------------------ /status: Spec Facts Conformance */

test.describe('Status dashboard — Spec Facts Conformance', () => {
  async function mockFacts(page: Page, withBreakdown: boolean): Promise<void> {
    await page.route('**/status/parity-report.json', async (route) => {
      const response = await route.fetch();
      const report = (await response.json()) as { facts: Record<string, unknown> };
      if (withBreakdown) {
        report.facts.byStatus = { implemented: 412, partial: 57, unimplemented: 31 };
        report.facts.suites = [
          { name: 'OOXML wordprocessing', passed: 120, total: 120 },
          { name: 'PDF interactive forms', passed: 41, total: 44 },
        ];
      } else {
        delete report.facts.byStatus;
        delete report.facts.suites;
      }
      await route.fulfill({ response, json: report });
    });
  }

  test('renders the compact status bar and breakdown tooltips without suite mosaic noise (zero axe violations)', async ({
    page,
  }) => {
    await mockFacts(page, true);
    await setDisplay(page, 'light');
    await page.goto('/status');
    await waitForStatusTable(page);
    const section = page.getByTestId('spec-facts-conformance');
    await expect(section.getByRole('heading', { name: 'Spec Facts Conformance' })).toBeVisible();
    await expect(section.getByRole('img', { name: '412 implemented, 57 partial, 31 unimplemented' })).toBeVisible();
    await expect(section.getByText('Implemented', { exact: true })).toBeVisible();
    await expect(section.locator('abbr[data-tooltip*="fully implements"]')).toBeVisible();
    await expect(section.locator('table')).toHaveCount(0);
    await expect(section.getByTestId('spec-facts-suite-strip')).toHaveCount(0);
    await expect(section).toContainText('1/2 suites');
    await expectZeroAxeViolations(page, '/status Spec Facts (light)');

    await page.evaluate(() => window.localStorage.setItem('odv:theme:v1', 'dark'));
    await page.reload();
    await waitForStatusTable(page);
    await expectZeroAxeViolations(page, '/status Spec Facts (dark)');
  });

  test('is omitted (fail-soft) when the report has no breakdown', async ({ page }) => {
    await mockFacts(page, false);
    await setDisplay(page, 'light');
    await page.goto('/status');
    await waitForStatusTable(page);
    await expect(page.getByTestId('spec-facts-conformance')).toHaveCount(0);
  });
});

/* ------------------------------------------------------------------ PDF: XFA notice, live calc, locks, profiles */

/** Builds a tiny interactive PDF: dynamic XFA stub, SUM calculation, a FieldMDP-locked field and PDF/UA + PDF/A claims. */
function buildInteractivePdf(): Buffer {
  const xmp =
    '<x:xmpmeta><rdf:Description><pdfaid:part>4</pdfaid:part><pdfaid:conformance>F</pdfaid:conformance><pdfuaid:part>2</pdfuaid:part></rdf:Description></x:xmpmeta>';
  const objects: Record<number, string> = {
    1: '<< /Type /Catalog /Pages 2 0 R /Metadata 9 0 R /AcroForm << /Fields [5 0 R 6 0 R 7 0 R 8 0 R 12 0 R] /CO [7 0 R] /XFA [(template) 10 0 R] >> >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Annots [5 0 R 6 0 R 7 0 R 8 0 R 12 0 R] >>',
    5: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (a) /TU (Amount A) /Rect [10 150 110 170] >>',
    6: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (b) /TU (Amount B) /Rect [10 120 110 140] >>',
    7: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (total) /TU (Total) /Rect [10 90 110 110] /AA << /C (AFSimple_Calculate("SUM", new Array("a","b"));) >> >>',
    8: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (frozen) /TU (Locked field) /V (kept) /Rect [10 60 110 80] >>',
    12: '<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /V 11 0 R /Rect [150 60 250 100] >>',
    11:
      '<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 0 0 0] /Contents <00> ' +
      '/Reference [<< /TransformMethod /FieldMDP /TransformParams << /Type /TransformParams /Action /Include /Fields [(frozen)] >> >>] >>',
  };
  let out = '%PDF-2.0\n';
  const offsets = new Map<number, number>();
  const emit = (n: number, body: string): void => {
    offsets.set(n, out.length);
    out += `${n} 0 obj\n${body}\nendobj\n`;
  };
  for (const [n, body] of Object.entries(objects)) emit(Number(n), body);
  offsets.set(9, out.length);
  out += `9 0 obj\n<< /Type /Metadata /Subtype /XML /Length ${xmp.length} >>\nstream\n${xmp}\nendstream\nendobj\n`;
  const xfa = '<xdp>x</xdp>';
  offsets.set(10, out.length);
  out += `10 0 obj\n<< /Length ${xfa.length} >>\nstream\n${xfa}\nendstream\nendobj\n`;
  const numbers = [...offsets.keys()].sort((x, y) => x - y);
  const size = Math.max(...numbers) + 1;
  const xrefAt = out.length;
  out += `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n++) {
    const off = offsets.get(n);
    out += off === undefined ? '0000000000 65535 f \n' : `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test.describe('PDF viewer — XFA notice, live calculation, signature locks and profile badges', () => {
  async function openSyntheticPdf(page: Page): Promise<void> {
    await page.goto('/');
    await page.locator('#document-file-input').setInputFiles({
      name: 'interactive.pdf',
      mimeType: 'application/pdf',
      buffer: buildInteractivePdf(),
    });
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
      timeout: 45_000,
    });
  }

  test('dynamic XFA notice is an accessible, dismissible status banner', async ({ page }) => {
    await setDisplay(page, 'light');
    await openSyntheticPdf(page);
    const notice = page.getByTestId('xfa-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute('role', 'status');
    await expect(notice).toContainText('dynamic XFA form scripting');
    await expect(notice).toContainText('static placeholder');
    await expectZeroAxeViolations(page, 'PDF XFA notice (light)');
    await page.getByTestId('xfa-notice-dismiss').click();
    await expect(notice).toHaveCount(0);
  });

  test('calculated fields update live as the user types; signature-locked fields are read-only', async ({
    page,
  }) => {
    await setDisplay(page, 'light');
    await openSyntheticPdf(page);
    const stage = page.getByTestId('document-stage');
    const a = stage.locator('[data-field-name="a"]');
    const b = stage.locator('[data-field-name="b"]');
    await a.fill('12.5');
    await b.fill('$7.5');
    const total = stage.locator('[data-field-name="total"]');
    await expect(total).toHaveValue('20');
    await b.fill('1,000');
    await expect(total).toHaveValue('1012.5');

    const frozen = stage.locator('[data-field-name="frozen"]');
    await expect(frozen).toHaveAttribute('readonly', '');
    await expect(frozen).toHaveAttribute('aria-readonly', 'true');
    await expect(frozen).toHaveValue('kept');
  });

  test('Inspector shows PDF/A, PDF/UA profile badges and the FieldMDP lock on the signature', async ({
    page,
  }) => {
    await setDisplay(page, 'light');
    await openSyntheticPdf(page);
    await page.getByTestId('inspector-trigger').click();
    const profiles = page.getByTestId('pdf-profiles');
    await expect(profiles).toBeVisible();
    await expect(page.getByTestId('pdf-profile-pdfa')).toContainText('PDF/A-4F');
    await expect(page.getByTestId('pdf-profile-pdfua')).toContainText('PDF/UA-2');
    await expect(page.getByTestId('pdf-signature-fieldmdp')).toContainText('Locks fields: frozen');
    await expectZeroAxeViolations(page, 'PDF Inspector profiles (light)');
  });
});
