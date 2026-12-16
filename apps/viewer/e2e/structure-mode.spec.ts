import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * Structure is the third viewing mode (`Pages · Reader · Structure`, `?mode=structure`). It renders the
 * accessibility tree of the document (`role="tree"`), filters it by category, and jumps back to the document.
 */

const PDF_UNTAGGED = '/test-documents/pdfjs-tracemonkey.pdf';
const DOCX_THESIS = '/test-documents/bme-engineering-thesis.docx';

async function openDocument(page: Page, file: string, query = ''): Promise<void> {
  await page.goto(`/?file=${file}${query}`);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
    timeout: 45_000,
  });
}

/** The desktop Layout segmented control that holds Pages, Reader and Structure. */
function layoutGroup(page: Page) {
  return page.getByRole('group', { name: 'Layout', exact: true });
}

function structurePill(page: Page) {
  return layoutGroup(page).getByRole('button', { name: 'Structure', exact: true });
}

function pagesPill(page: Page) {
  return layoutGroup(page).getByRole('button', { name: 'Pages', exact: true });
}

function structureTree(page: Page) {
  return page.getByRole('tree', { name: 'Accessibility structure tree', exact: true });
}

/** Axe, WCAG 2.1 A/AA tags only; the gate is "no serious or critical violations". */
async function expectNoSeriousOrCriticalViolations(page: Page, context: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const blocking = results.violations.filter(
    (violation) => violation.impact === 'serious' || violation.impact === 'critical',
  );
  expect(
    blocking,
    `serious/critical WCAG 2.1 AA violations on ${context}: ${blocking
      .map((violation) => `${violation.id} (${violation.impact}): ${violation.help}`)
      .join('; ')}`,
  ).toEqual([]);
}

test.describe('Structure view mode', () => {
  test('untagged PDF opens in Structure with inferred headings, filters them, and a node jumps back to Pages on its page', async ({
    page,
  }) => {
    await openDocument(page, PDF_UNTAGGED, '&mode=structure');

    await expect(structurePill(page)).toHaveAttribute('aria-pressed', 'true');
    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'false');

    const tree = structureTree(page);
    await expect(tree).toBeVisible();
    await expect(page.getByText('Inferred via pdf-a11y', { exact: true })).toBeVisible();
    const items = tree.getByRole('treeitem');
    await expect(items.first()).toBeVisible();

    // The Headings pill narrows the tree to heading rows (H1/H2 with their pages); the root row stays as the
    // ancestor of the matches.
    const filters = page.getByRole('group', { name: 'Structure filters', exact: true });
    const headingsFilter = filters.getByRole('button', { name: 'Headings', exact: true });
    await headingsFilter.click();
    await expect(headingsFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(items.nth(1)).toBeVisible();
    expect(await items.count()).toBeGreaterThan(1);
    await expectNoSeriousOrCriticalViolations(page, 'PDF Structure view (Headings filter)');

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
    await expect(structurePill(page)).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('document-stage')).toBeVisible();
    await expect(page.locator(`#odv-pdf-page-${targetPage}`)).toBeInViewport();
    await expect.poll(() => new URL(page.url()).searchParams.get('mode')).toBe('paginated');
  });

  test('DOCX switches Pages → Structure from the toolbar, syncs ?mode=structure, and is axe-clean', async ({
    page,
  }) => {
    await openDocument(page, DOCX_THESIS);
    await expect(pagesPill(page)).toHaveAttribute('aria-pressed', 'true');

    await structurePill(page).click();

    await expect(structurePill(page)).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => new URL(page.url()).searchParams.get('mode')).toBe('structure');

    const tree = structureTree(page);
    await expect(tree).toBeVisible();
    await expect(page.getByText('Native semantic structure', { exact: true })).toBeVisible();
    await expect(tree.getByRole('treeitem').first()).toBeVisible();

    await expectNoSeriousOrCriticalViolations(page, 'DOCX Structure view');
  });
});
