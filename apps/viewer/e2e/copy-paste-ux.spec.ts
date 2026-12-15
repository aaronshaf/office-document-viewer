import { expect, test, type Page } from '@playwright/test';

async function openDoc(page: Page, file: string) {
  await page.goto(`/?file=${file}`);
  const stage = page.getByTestId('document-stage');
  await expect(stage).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  return stage;
}

test.describe('copy and selection UX', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('Ctrl/Cmd+A selects document content without toolbar chrome', async ({ page }) => {
    await openDoc(page, '/test-documents/test1.docx');
    await page.getByTestId('document-stage').click();
    await page.keyboard.press('ControlOrMeta+a');
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(selected.length).toBeGreaterThan(20);
    expect(selected).toContain('Heading 1');
    expect(selected).not.toContain('Outline');
    expect(selected).not.toContain('Display');
    expect(selected).not.toContain('Local only');
  });

  test('dark mode DOCX copy yields theme-neutral clipboard HTML', async ({ page }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await openDoc(page, '/test-documents/test1.docx');
    await page.getByTestId('display-menu-button').click();
    await page.getByTestId('display-popover').getByTestId('theme-dark').click();
    await page.keyboard.press('Escape');
    const bold = page
      .getByTestId('document-stage')
      .locator('span')
      .filter({ hasText: /^bold$/ })
      .first();
    await bold.scrollIntoViewIfNeeded();
    await page.evaluate(() => {
      const el = Array.from(
        document.querySelectorAll('[data-testid="document-stage"] span'),
      ).find((node) => (node.textContent ?? '').trim() === 'bold');
      if (!(el instanceof HTMLElement)) {
        throw new Error('bold span missing');
      }
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    const clipPromise = page.evaluate(
      () =>
        new Promise<{ plain: string; html: string }>((resolve) => {
          document.addEventListener(
            'copy',
            (event) => {
              resolve({
                plain: event.clipboardData?.getData('text/plain') ?? '',
                html: event.clipboardData?.getData('text/html') ?? '',
              });
            },
            { once: true },
          );
        }),
    );
    await page.keyboard.press('ControlOrMeta+c');
    const captured = await clipPromise;
    expect(captured.plain.trim()).toBe('bold');
    expect(captured.html).not.toMatch(/rgb\(241,\s*245,\s*249\)/i);
    expect(captured.html).not.toMatch(/class="odv-/);
    expect(captured.html).toMatch(/<strong>bold<\/strong>/i);
  });

  test('PDF italic selection copies semantic HTML emphasis', async ({ page }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await openDoc(page, '/samples/iso-32000-pdf-showcase.pdf');
    const copied = await page.evaluate(async () => {
      const spans = Array.from(document.querySelectorAll('#odv-pdf-page-1 .odv-pdf-span'));
      const italic = spans.find((span) => {
        if (!(span instanceof HTMLElement)) {
          return false;
        }
        const style = span.getAttribute('style') ?? '';
        return /font-style:\s*italic/i.test(style);
      });
      if (!(italic instanceof HTMLElement)) {
        throw new Error('no italic span on page 1');
      }
      const range = document.createRange();
      range.selectNodeContents(italic);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.execCommand('copy');
      const items = await navigator.clipboard.read();
      let plain = '';
      let html = '';
      for (const item of items) {
        if (item.types.includes('text/plain')) {
          plain = await (await item.getType('text/plain')).text();
        }
        if (item.types.includes('text/html')) {
          html = await (await item.getType('text/html')).text();
        }
      }
      return { plain, html, italic: (italic.textContent ?? '').trim() };
    });
    expect(copied.plain.length).toBeGreaterThan(0);
    expect(copied.html).toContain('<em>');
    expect(copied.html).not.toMatch(/class="odv-/);
    expect(copied.html).not.toMatch(/rgb\(/);
  });

  test('PDF two-column upward drag above a paragraph stays locked to column 1 without yanking column 2', async ({
    page,
  }) => {
    await page.goto('/?file=%2Ftest-documents%2Fpdfjs-tracemonkey.pdf&mode=paginated&page=2');
    const page2 = page.locator('.odv-pdf-page').nth(1);
    await expect(page2.locator('.odv-pdf-span').first()).toBeVisible({ timeout: 20_000 });

    const coords = await page2.evaluate((pageEl) => {
      const spans = Array.from(pageEl.querySelectorAll<HTMLElement>('.odv-pdf-span'));
      const follows = spans.find((el) => (el.textContent ?? '').includes('follows'));
      const compile = spans.find(
        (el) =>
          (el.textContent ?? '').includes('compile') &&
          follows !== undefined &&
          el.getBoundingClientRect().top > follows.getBoundingClientRect().top,
      );
      if (!follows || !compile) {
        return null;
      }
      follows.scrollIntoView({ block: 'center' });
      const fRect = follows.getBoundingClientRect();
      const cRect = compile.getBoundingClientRect();
      const pageRect = pageEl.getBoundingClientRect();
      return {
        startX: cRect.left + cRect.width * 0.6,
        startY: cRect.top + cRect.height * 0.5,
        followsX: fRect.right - 8,
        followsY: fRect.top + fRect.height * 0.5,
        aboveGapY: fRect.top - 10,
        marginX: Math.max(8, pageRect.left - 40),
      };
    });
    expect(coords).not.toBeNull();
    const { startX, startY, followsX, followsY, aboveGapY, marginX } = coords!;

    await page.mouse.move(startX, startY);
    await page.mouse.down();

    const checkpoints: Array<[number, number]> = [
      [followsX, followsY],
      [followsX, aboveGapY],
      [followsX, aboveGapY - 12],
      [marginX, followsY],
    ];
    for (const [x, y] of checkpoints) {
      await page.mouse.move(x, y, { steps: 4 });
      const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
      expect(selected).not.toMatch(/Overview:\s*Example\s*Tracing\s*Run/i);
      expect(selected).not.toMatch(/TraceMonkey always begins/i);
    }

    await page.mouse.up();
    const finalSelection = await page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(finalSelection.length).toBeGreaterThan(10);
    expect(finalSelection).not.toMatch(/Overview:\s*Example\s*Tracing\s*Run/i);
  });
});