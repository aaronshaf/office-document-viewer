import { readFileSync } from 'node:fs';

import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Structure is the third viewing mode (`Pages · Reader · Structure`, `?mode=structure`). It renders the
 * accessibility tree of the document (`role="tree"`), filters it by category, and jumps back to the document.
 * Wave 16 adds jump-to-element activation, Split View (desktop), the audit export, Read Aloud controls and the
 * `/element` Web Component playground; this file gates them end to end.
 */

const PDF_UNTAGGED = '/test-documents/pdfjs-tracemonkey.pdf';
const DOCX_THESIS = '/test-documents/bme-engineering-thesis.docx';
const DOCX_TABLES = '/test-documents/ntu-dissertation-bilingual.docx';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] as const;

type ThemeCase = {
  readonly name: string;
  readonly theme: 'light' | 'dark';
  readonly contrast: 'normal' | 'high';
};

/** The three WCAG gate themes: light, dark and the high-contrast palette (light base). */
const THEME_CASES: readonly ThemeCase[] = [
  { name: 'light', theme: 'light', contrast: 'normal' },
  { name: 'dark', theme: 'dark', contrast: 'normal' },
  { name: 'high-contrast', theme: 'light', contrast: 'high' },
];

interface PageProblems {
  readonly pageErrors: string[];
  readonly consoleErrors: string[];
}

/** Records uncaught page errors and console errors so each test can assert they stay at zero. */
function watchProblems(page: Page): PageProblems {
  const problems: PageProblems = { pageErrors: [], consoleErrors: [] };
  page.on('pageerror', (error) => problems.pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.consoleErrors.push(message.text());
  });
  return problems;
}

async function openDocument(page: Page, file: string, query = ''): Promise<void> {
  await page.goto(`/?file=${file}${query}`);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
    timeout: 45_000,
  });
}

/** Persists the theme and contrast preference the viewer reads at boot (`odv:theme:v1`, `odv:contrast:v1`). */
async function setDisplayPreferences(page: Page, themeCase: ThemeCase): Promise<void> {
  await page.goto('/');
  await page.evaluate(
    ([theme, contrast]) => {
      window.localStorage.setItem('odv:theme:v1', theme);
      window.localStorage.setItem('odv:contrast:v1', contrast);
    },
    [themeCase.theme, themeCase.contrast] as const,
  );
}

/** The desktop Layout segmented control that holds Pages and Reader (Structure lives in View). */
function layoutGroup(page: Page) {
  return page.getByRole('group', { name: 'Layout', exact: true });
}

function pagesPill(page: Page) {
  return layoutGroup(page).getByRole('button', { name: 'Pages', exact: true });
}

function readerPill(page: Page) {
  return layoutGroup(page).getByRole('button', { name: 'Reader', exact: true });
}

async function selectStructureFromViewMenu(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await page.getByTestId('view-menu-structure').click();
}

async function expectStructureCheckedInViewMenu(page: Page, checked: boolean): Promise<void> {
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await expect(page.getByTestId('view-menu-structure')).toHaveAttribute('aria-checked', String(checked));
  await page.keyboard.press('Escape');
}

function structureTree(page: Page) {
  return page.getByRole('tree', { name: 'Accessibility structure tree', exact: true });
}

function structureFilter(page: Page, name: string) {
  return page.getByRole('group', { name: 'Structure filters', exact: true }).getByRole('button', { name, exact: true });
}

/**
 * Axe, WCAG 2.1 A/AA tags, every impact level: the gate is zero violations, not "no serious or critical".
 * Any axe result is reported with its rule id, impact, help text and the first offending targets.
 */
async function expectZeroWcagViolations(page: Page, context: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags([...WCAG_TAGS]).analyze();
  const summary = results.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    help: violation.help,
    targets: violation.nodes.slice(0, 3).map((node) => node.target.join(' ')),
  }));
  expect(summary, `WCAG 2.1 AA violations on ${context}`).toEqual([]);
}

/** Activates a Structure row with the keyboard (Enter), which jumps to its element in Pages. */
async function activateRow(page: Page, row: Locator) {
  await row.focus();
  await page.keyboard.press('Enter');
}

/** Returns the element the last Structure jump highlighted in the live document, as tag plus text. */
async function jumpTargetOf(page: Page): Promise<{ tag: string; text: string } | null> {
  return page.evaluate(() => {
    const el = document.querySelector<HTMLElement>('[data-odv-structure-jump="true"]');
    if (el === null) return null;
    return { tag: el.tagName, text: (el.textContent ?? '').replace(/\s+/g, ' ').trim() };
  });
}

test.describe('Structure view mode', () => {
  test('untagged PDF opens in Structure with inferred headings, filters them, and a node jumps back to Pages on its page', async ({
    page,
  }) => {
    await openDocument(page, PDF_UNTAGGED, '&mode=structure');

    await expect(layoutGroup(page).getByRole('button')).toHaveCount(2);
    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'false');
    await expect(readerPill(page)).toHaveAttribute('aria-pressed', 'false');
    await expectStructureCheckedInViewMenu(page, true);

    const tree = structureTree(page);
    await expect(tree).toBeVisible();
    await expect(page.getByText('Inferred via pdf-a11y', { exact: true })).toBeVisible();
    const items = tree.getByRole('treeitem');
    await expect(items.first()).toBeVisible();

    // The Headings pill narrows the tree to heading rows (H1/H2 with their pages); the root row stays as the
    // ancestor of the matches.
    const headingsFilter = structureFilter(page, 'Headings');
    await headingsFilter.click();
    await expect(headingsFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(items.nth(1)).toBeVisible();
    expect(await items.count()).toBeGreaterThan(1);
    await expectZeroWcagViolations(page, 'PDF Structure view (Headings filter)');

    // Select the first row (after the root) that names a page; the footer's spoken preview carries
    // "— page N", and "Open in Pages" jumps to that page.
    const spoken = page.getByText('Spoken preview', { exact: true }).locator('xpath=following-sibling::p[1]');
    let targetPage = Number.NaN;
    const rowCount = Math.min(await items.count(), 25);
    for (let index = 1; index < rowCount && Number.isNaN(targetPage); index += 1) {
      await items.nth(index).click();
      const match = /page (\d+)/.exec((await spoken.textContent()) ?? '');
      if (match !== null) {
        targetPage = Number(match[1]);
      }
    }
    expect(Number.isNaN(targetPage), 'a structure row names a PDF page').toBe(false);

    await page.getByRole('button', { name: 'Open in Pages', exact: true }).click();

    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'true');
    await expectStructureCheckedInViewMenu(page, false);
    await expect(page.getByTestId('document-stage')).toBeVisible();
    await expect(page.locator(`#odv-pdf-page-${targetPage}`)).toBeInViewport();
    await expect.poll(() => new URL(page.url()).searchParams.get('mode')).toBe('paginated');
  });

  test('DOCX switches Pages → Structure from the View menu, syncs ?mode=structure, and is axe-clean', async ({
    page,
  }) => {
    await openDocument(page, DOCX_THESIS);
    await expect(layoutGroup(page).getByRole('button')).toHaveCount(2);
    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'true');

    await selectStructureFromViewMenu(page);

    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'false');
    await expect(readerPill(page)).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(() => new URL(page.url()).searchParams.get('mode')).toBe('structure');

    const tree = structureTree(page);
    await expect(tree).toBeVisible();
    await expect(page.getByText('Native semantic structure', { exact: true })).toBeVisible();
    await expect(tree.getByRole('treeitem').first()).toBeVisible();

    await expectZeroWcagViolations(page, 'DOCX Structure view');
  });

  for (const themeCase of THEME_CASES) {
    test(`DOCX Structure view has zero WCAG 2.1 A/AA violations in the ${themeCase.name} theme`, async ({ page }) => {
      await setDisplayPreferences(page, themeCase);
      await openDocument(page, DOCX_THESIS, '&mode=structure');

      // Confirm the preference was applied, so the axe pass really covers that palette.
      await expect(page.locator('html')).toHaveAttribute('data-theme', themeCase.theme);
      if (themeCase.contrast === 'high') {
        await expect(page.locator('html')).toHaveAttribute('data-contrast', 'high');
      }
      await expect(structureTree(page)).toBeVisible();
      await expectZeroWcagViolations(page, `DOCX Structure view (${themeCase.name})`);
    });
  }

  test('activating a heading row jumps to that heading in the document (dblclick and Enter)', async ({ page }) => {
    const problems = watchProblems(page);
    await openDocument(page, DOCX_THESIS, '&mode=structure');
    await structureFilter(page, 'Headings').click();

    const tree = structureTree(page);
    const headingRows = tree.getByRole('treeitem').filter({ has: page.locator('span', { hasText: /^H[1-6]$/ }) });
    await expect(headingRows.first()).toBeVisible();

    // Double-click jumps and returns to Pages with the heading highlighted.
    const first = headingRows.first();
    await first.dblclick();
    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => jumpTargetOf(page)).not.toBeNull();
    const dblTarget = await jumpTargetOf(page);
    expect(dblTarget?.tag, 'double-click jump lands on a heading').toMatch(/^(H[1-6]|DIV|SECTION|P)$/);
    expect(dblTarget?.text.length ?? 0, 'heading target carries text').toBeGreaterThan(0);

    // Enter on a focused row jumps and moves focus into the document.
    await selectStructureFromViewMenu(page);
    await expect(structureTree(page)).toBeVisible();
    await structureFilter(page, 'Headings').click();
    const headingRowsAgain = structureTree(page)
      .getByRole('treeitem')
      .filter({ has: page.locator('span', { hasText: /^H[1-6]$/ }) });
    await expect(headingRowsAgain.nth(1)).toBeVisible();
    await activateRow(page, headingRowsAgain.nth(1));
    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => jumpTargetOf(page)).not.toBeNull();

    expect(problems.pageErrors).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });

  test('activating a table row jumps to the table in the document', async ({ page }) => {
    const problems = watchProblems(page);
    await openDocument(page, DOCX_TABLES, '&mode=structure');
    await structureFilter(page, 'Tables').click();
    await expect(structureFilter(page, 'Tables')).toHaveAttribute('aria-pressed', 'true');

    const tableRow = structureTree(page)
      .getByRole('treeitem')
      .filter({ has: page.locator('span', { hasText: /^Table$/ }) })
      .first();
    await expect(tableRow).toBeVisible();
    await activateRow(page, tableRow);

    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => jumpTargetOf(page)).not.toBeNull();
    const target = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-odv-structure-jump="true"]');
      return el === null ? null : el.tagName === 'TABLE' || el.closest('table') !== null || el.querySelector('table') !== null;
    });
    expect(target, 'table jump highlights a table or the table container').toBe(true);

    expect(problems.pageErrors).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });

  test('Split View (desktop) shows Structure beside the live document and a node click scrolls it without closing Structure', async ({
    page,
  }) => {
    const problems = watchProblems(page);
    await openDocument(page, DOCX_THESIS);
    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'true');

    await page.getByRole('button', { name: 'View', exact: true }).click();
    const splitMenuItem = page.getByTestId('view-menu-split');
    await expect(splitMenuItem).toBeVisible();
    await splitMenuItem.click();
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await expect(page.getByTestId('view-menu-split')).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');

    const splitPane = page.getByTestId('split-pane');
    await expect(splitPane).toBeVisible();
    await expect(page.getByTestId('document-stage')).toBeVisible();
    await expect(splitPane.getByRole('tree', { name: 'Accessibility structure tree', exact: true })).toBeVisible();

    // A single click on a heading row in the pane highlights and scrolls the live stage; the pane stays open.
    await structureFilter(page, 'Headings').click();
    const headingRow = splitPane
      .getByRole('treeitem')
      .filter({ has: page.locator('span', { hasText: /^H[1-6]$/ }) })
      .nth(1);
    await headingRow.click();
    await expect.poll(() => jumpTargetOf(page)).not.toBeNull();

    await expect(splitPane).toBeVisible();
    await expect(splitPane.getByRole('tree', { name: 'Accessibility structure tree', exact: true })).toBeVisible();
    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'true');
    await expectStructureCheckedInViewMenu(page, false);

    expect(problems.pageErrors).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });

  test('audit export downloads Markdown and JSON reports without console or page errors', async ({ page }) => {
    const problems = watchProblems(page);
    await openDocument(page, DOCX_THESIS, '&mode=structure');
    await expect(structureTree(page)).toBeVisible();

    const jsonButton = page.getByTestId('structure-audit-json');
    const markdownButton = page.getByTestId('structure-audit-markdown');
    await expect(jsonButton).toBeVisible();
    await expect(markdownButton).toBeVisible();

    const jsonDownload = page.waitForEvent('download');
    await jsonButton.click();
    const json = await jsonDownload;
    expect(json.suggestedFilename()).toMatch(/-accessibility-audit\.json$/);
    const parsed = JSON.parse(readFileSync((await json.path()) as string, 'utf8')) as Record<string, unknown>;
    expect(parsed).toEqual(expect.any(Object));
    await expect(page.getByTestId('structure-audit-status')).toContainText(/JSON|audit/i);

    const markdownDownload = page.waitForEvent('download');
    await markdownButton.click();
    const markdown = await markdownDownload;
    expect(markdown.suggestedFilename()).toMatch(/-accessibility-audit\.md$/);
    expect(readFileSync((await markdown.path()) as string, 'utf8').trim().length).toBeGreaterThan(0);

    expect(problems.pageErrors).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });

  test('Read Aloud strip renders in Structure and reports unsupported speech without errors', async ({ page }) => {
    const problems = watchProblems(page);
    await page.addInitScript(() => {
      // Simulate a browser without speech synthesis: both globals are getter-backed, so redefine them.
      Object.defineProperty(window, 'speechSynthesis', { value: undefined, configurable: true });
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: undefined, configurable: true });
    });
    await openDocument(page, DOCX_THESIS, '&mode=structure');

    const strip = page.getByTestId('read-aloud-strip');
    await expect(strip).toBeVisible();
    await expect(strip).toContainText('Read aloud is not available in this browser.');
    // Without speech synthesis the transport controls are not offered at all.
    await expect(page.getByTestId('read-aloud-play')).toHaveCount(0);

    expect(problems.pageErrors).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });

  test('Read Aloud controls drive a stubbed speechSynthesis without page errors', async ({ page }) => {
    const problems = watchProblems(page);
    await page.addInitScript(() => {
      class FakeUtterance {
        text: string;
        rate = 1;
        pitch = 1;
        voice: unknown = null;
        lang = '';
        onend: ((event: unknown) => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        onstart: ((event: unknown) => void) | null = null;
        constructor(text: string) {
          this.text = text;
        }
      }
      const synth = {
        speaking: false,
        pending: false,
        paused: false,
        onvoiceschanged: null,
        speak(utterance: FakeUtterance) {
          this.speaking = true;
          window.setTimeout(() => {
            this.speaking = false;
            utterance.onend?.({});
          }, 40);
        },
        cancel() {
          this.speaking = false;
        },
        pause() {
          this.paused = true;
        },
        resume() {
          this.paused = false;
        },
        getVoices() {
          return [];
        },
        addEventListener() {},
        removeEventListener() {},
      };
      Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: FakeUtterance, configurable: true });
    });
    await openDocument(page, DOCX_THESIS, '&mode=structure');

    const strip = page.getByTestId('read-aloud-strip');
    await expect(strip).toBeVisible();
    await expect(strip).not.toContainText('Read aloud is not available in this browser.');

    const play = page.getByTestId('read-aloud-play');
    await play.click();
    await page.getByTestId('read-aloud-stop').click();
    await play.click();
    await page.waitForTimeout(150);

    await expect(strip).toBeVisible();
    expect(problems.pageErrors).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });

  test('Structure view has zero WCAG 2.1 A/AA violations with the audit and Read Aloud controls present', async ({
    page,
  }) => {
    await openDocument(page, DOCX_THESIS, '&mode=structure');
    await expect(page.getByTestId('structure-audit-json')).toBeVisible();
    await expect(page.getByTestId('read-aloud-strip')).toBeVisible();
    await expectZeroWcagViolations(page, 'DOCX Structure view with audit and Read Aloud controls');
  });
});

test.describe('/element Web Component playground', () => {
  test('mounts a live <office-document-viewer> with a shadow root and zero console or page errors', async ({ page }) => {
    const problems = watchProblems(page);
    await page.goto('/element');

    await expect(page.getByTestId('element-playground')).toBeVisible();
    const host = page.locator('office-document-viewer');
    await expect(host).toHaveCount(1, { timeout: 30_000 });

    await expect
      .poll(() => host.evaluate((el) => el.shadowRoot !== null), { timeout: 30_000 })
      .toBe(true);

    expect(problems.pageErrors).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });
});
