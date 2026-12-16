import { expect, test, type Page } from '@playwright/test';

async function openDoc(page: Page, path: string, extraParams = ''): Promise<void> {
  await page.goto(`/?file=${encodeURIComponent(path)}${extraParams}`);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
    timeout: 45_000,
  });
}

test.describe('Regression guards — UX polish, WebMCP, copy-as-markdown & anti-jump', () => {
  test('clicking menus, Display popover, and layout toggles produces zero button jitter or scroll jump', async ({ page }) => {
    await openDoc(page, '/test-documents/hart-natural-law-thesis.docx', '&mode=paginated&zoom=fit');
    const fileBtn = page.getByRole('button', { name: 'File', exact: true });
    const displayBtn = page.getByRole('button', { name: 'Display', exact: true });
    const pagesBtn = page.getByRole('button', { name: 'Pages', exact: true });
    const readerBtn = page.getByRole('button', { name: 'Reader', exact: true });

    const beforeFile = await fileBtn.boundingBox();
    const beforeDisplay = await displayBtn.boundingBox();
    const beforePages = await pagesBtn.boundingBox();
    const beforeScroll = await page.evaluate(() => window.scrollY);
    expect(beforeFile).not.toBeNull();
    expect(beforeDisplay).not.toBeNull();
    expect(beforePages).not.toBeNull();

    // Open & close File menu
    await fileBtn.click();
    await expect(page.getByRole('menu')).toBeVisible();
    const duringFile = await fileBtn.boundingBox();
    expect(Math.abs(duringFile!.x - beforeFile!.x)).toBeLessThan(1);
    expect(Math.abs(duringFile!.y - beforeFile!.y)).toBeLessThan(1);
    expect(Math.abs(duringFile!.width - beforeFile!.width)).toBeLessThan(1);
    await page.keyboard.press('Escape');

    // Open & close Display popover
    await displayBtn.click();
    await expect(page.getByRole('dialog', { name: /Display/i })).toBeVisible();
    const duringDisplay = await displayBtn.boundingBox();
    expect(Math.abs(duringDisplay!.x - beforeDisplay!.x)).toBeLessThan(1);
    expect(Math.abs(duringDisplay!.y - beforeDisplay!.y)).toBeLessThan(1);
    expect(Math.abs(duringDisplay!.width - beforeDisplay!.width)).toBeLessThan(1);
    await page.keyboard.press('Escape');

    // Switch Pages -> Reader -> Pages and verify zero button width/position jump
    await readerBtn.click();
    await expect(readerBtn).toHaveAttribute('aria-pressed', 'true');
    const afterReaderPages = await pagesBtn.boundingBox();
    expect(Math.abs(afterReaderPages!.x - beforePages!.x)).toBeLessThan(1);
    expect(Math.abs(afterReaderPages!.width - beforePages!.width)).toBeLessThan(1);
    expect(await page.evaluate(() => window.scrollY)).toBe(beforeScroll);
  });

  test('File -> Copy as Markdown copies structured Markdown to clipboard', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openDoc(page, '/test-documents/libreoffice-thesis.odt', '&mode=reflow');

    await page.getByRole('button', { name: 'File', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Copy as Markdown' }).click();

    await expect.poll(async () => page.evaluate(() => navigator.clipboard.readText())).toContain('Bachelor Thesis');
    const md = await page.evaluate(() => navigator.clipboard.readText());
    expect(md).toMatch(/^#{1,6}\s/m);
  });

  test('font-substitution notice appears in status bar and opens Inspector Fonts section', async ({ page }) => {
    await openDoc(page, '/test-documents/hart-natural-law-thesis.docx', '&mode=paginated&zoom=fit');
    const notice = page.getByTestId('font-substitutions-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(/font.*substituted/i);

    await notice.click();
    await expect(page.getByRole('complementary', { name: 'Document inspector' })).toBeVisible();
    await expect(page.locator('#odv-inspector-fonts')).toBeVisible();
  });

  test('WebMCP registers document tools on navigator.modelContext and responds to calls', async ({ page }) => {
    await page.addInitScript(() => {
      const tools = new Map<string, { execute: (args: Record<string, unknown>) => Promise<unknown> | unknown }>();
      (window as unknown as Record<string, unknown>).__odvWebMcpTools = tools;
      Object.defineProperty(navigator, 'modelContext', {
        configurable: true,
        value: {
          registerTool(def: { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> | unknown }, opts?: { signal?: AbortSignal }) {
            tools.set(def.name, def);
            opts?.signal?.addEventListener('abort', () => tools.delete(def.name));
          },
        },
      });
    });

    await openDoc(page, '/test-documents/sample-deck.pptx');
    const toolNames = await page.evaluate(() =>
      Array.from(((window as unknown as Record<string, unknown>).__odvWebMcpTools as Map<string, unknown>).keys()).sort(),
    );
    expect(toolNames).toEqual(
      expect.arrayContaining(['get_document_info', 'get_page_text', 'list_annotations', 'navigate_document', 'search_document']),
    );

    const info = await page.evaluate(async () => {
      const map = (window as unknown as Record<string, unknown>).__odvWebMcpTools as Map<
        string,
        { execute: (args: Record<string, unknown>) => Promise<unknown> | unknown }
      >;
      return await map.get('get_document_info')!.execute({});
    });
    expect(JSON.stringify(info)).toContain('sample-deck.pptx');
  });

  test('Landing omits Location column and keeps workspace background consistent across viewport widths', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#landing-heading')).toBeVisible();
    await expect(page.getByRole('columnheader', { name: /^Location$/i })).toHaveCount(0);

    await openDoc(page, '/test-documents/libreoffice-thesis.odt', '&mode=reflow');
    await page.setViewportSize({ width: 1280, height: 800 });
    const desktopBg = await page.evaluate(() => {
      const ws = document.querySelector('[class*="workspace"]');
      return ws ? getComputedStyle(ws).backgroundColor : '';
    });
    await page.setViewportSize({ width: 640, height: 800 });
    const narrowBg = await page.evaluate(() => {
      const ws = document.querySelector('[class*="workspace"]');
      return ws ? getComputedStyle(ws).backgroundColor : '';
    });
    expect(desktopBg).not.toBe('');
    expect(narrowBg).toBe(desktopBg);
  });

  test('multi-column PDF upward drag selection in column 1 does not yank into column 2', async ({ page }) => {
    await openDoc(page, '/test-documents/arxiv-2411-12035-dns-parsing.pdf', '&mode=paginated&zoom=fit&page=2');
    const page2 = page.locator('.odv-pdf-page[data-page-number="2"]');
    await expect(page2).toBeVisible();

    const coords = await page2.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const midX = rect.left + rect.width * 0.5;
      const leftSpans = Array.from(el.querySelectorAll<HTMLElement>('.odv-pdf-span'))
        .map((s) => ({ r: s.getBoundingClientRect(), text: s.textContent?.trim() ?? '' }))
        .filter((s) => s.text.length >= 6 && s.r.right < midX - 10 && s.r.width > 20)
        .sort((a, b) => a.r.top - b.r.top);
      if (leftSpans.length < 8) return null;
      const start = leftSpans[6]!;
      const end = leftSpans[2]!;
      return {
        midX,
        startX: start.r.left + start.r.width * 0.6,
        startY: start.r.top + start.r.height * 0.5,
        endX: end.r.left + end.r.width * 0.4,
        endY: end.r.top + end.r.height * 0.5,
      };
    });
    expect(coords).not.toBeNull();

    await page.mouse.move(coords!.startX, coords!.startY);
    await page.mouse.down();
    await page.mouse.move(coords!.endX, coords!.endY, { steps: 10 });
    await page.mouse.up();

    const rightColLeaked = await page.evaluate((midX) => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return -1;
      const range = sel.getRangeAt(0);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 4 && r.height > 4);
      const rightRects = rects.filter((r) => r.left > midX + 5);
      return rightRects.length;
    }, coords!.midX);
    expect(rightColLeaked).toBe(0);
  });

  test('status bar stays pinned to viewport bottom with zero outer document scroll even when Inspector is open', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openDoc(page, '/test-documents/ucl-thesis-template.docx', '&mode=paginated&zoom=fit');
    await page.getByTestId('inspector-trigger').click();
    await expect(page.getByRole('complementary', { name: /inspector/i })).toBeVisible();

    await page.evaluate(() => window.scrollTo(0, 500));
    const metrics = await page.evaluate(() => {
      const footer = document.querySelector('footer[aria-label]') as HTMLElement | null;
      return {
        innerH: window.innerHeight,
        docScrollH: document.documentElement.scrollHeight,
        scrollY: window.scrollY,
        footerBottom: footer ? Math.round(footer.getBoundingClientRect().bottom) : -1,
      };
    });
    expect(metrics.docScrollH).toBeLessThanOrEqual(metrics.innerH);
    expect(metrics.scrollY).toBe(0);
    expect(metrics.footerBottom).toBe(metrics.innerH);
  });

  test('print CSS emits exact 1-to-1 PDF sheets for paginated DOCX and landscape slides with zero blank first page', async ({
    page,
  }) => {
    await openDoc(page, '/test-documents/bme-engineering-thesis.docx', '&mode=paginated&zoom=75');
    const domPages = await page.locator('.odv-page').count();
    const docPdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
    const printedDocPages = (docPdf.toString('latin1').match(/\/Type\s*\/Page\b/g) ?? []).length;
    expect(printedDocPages).toBe(domPages);

    await openDoc(page, '/test-documents/poi-themes.pptx');
    const domSlides = await page.locator('.odv-slide').count();
    const slidePdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
    const printedSlides = (slidePdf.toString('latin1').match(/\/Type\s*\/Page\b/g) ?? []).length;
    expect(printedSlides).toBe(domSlides);
  });
});
