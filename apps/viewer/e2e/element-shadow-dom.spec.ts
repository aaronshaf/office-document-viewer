import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const PLAYGROUND = '/element';
const VIEWER = 'office-document-viewer';

interface ViewerProbe {
  readonly a11y: { readonly palette: string };
  readonly i18n: { readonly locale?: string; readonly dictionaryLocale?: string | null };
  readonly src: string;
  loadUrl(url: string): Promise<void>;
}

async function openPlayground(page: Page): Promise<void> {
  await page.goto(PLAYGROUND);
  await expect(page.getByTestId('element-event-log')).toContainText('odv-load', { timeout: 45_000 });
}

test.describe('<office-document-viewer> on /element', () => {
  test.setTimeout(120_000);

  test('renders inside Shadow DOM and fires odv-load on the demo document', async ({ page }) => {
    await openPlayground(page);

    const probe = await page.locator(VIEWER).evaluate((el: HTMLElement) => {
      const root = el.shadowRoot;
      return {
        hasShadowRoot: root !== null,
        lightDomPages: el.querySelectorAll('.odv-page, [data-page-number]').length,
        shadowPages: root?.querySelectorAll('[data-page-number], .odv-page').length ?? 0,
        status: root?.querySelector('[part="status"]')?.textContent ?? '',
      };
    });

    expect(probe.hasShadowRoot).toBe(true);
    expect(probe.lightDomPages).toBe(0);
    expect(probe.shadowPages).toBeGreaterThan(0);
    expect(probe.status).toBe('Document ready');
  });

  test('theme, contrast and dyslexia update the element only, never the host page', async ({ page }) => {
    await openPlayground(page);
    const viewer = page.locator(VIEWER);

    const hostBefore = await page.evaluate(() => ({ ...document.documentElement.dataset }));
    const regionBefore = await viewer.evaluate((el: HTMLElement) => {
      const region = el.shadowRoot?.querySelector<HTMLElement>('.odv-wc-region');
      return region === null || region === undefined ? '' : getComputedStyle(region).backgroundColor;
    });

    await viewer.evaluate((el: HTMLElement) => {
      el.setAttribute('theme', 'dark');
      el.setAttribute('contrast', 'high');
      el.setAttribute('dyslexia-font', 'true');
    });

    await expect
      .poll(() => viewer.evaluate((el: HTMLElement) => (el as unknown as ViewerProbe).a11y.palette))
      .toBe('high-contrast-dark');

    const regionAfter = await viewer.evaluate((el: HTMLElement) => {
      const region = el.shadowRoot?.querySelector<HTMLElement>('.odv-wc-region');
      return region === null || region === undefined ? '' : getComputedStyle(region).backgroundColor;
    });
    expect(regionAfter).not.toBe('');
    expect(regionAfter).not.toBe(regionBefore);

    expect(await viewer.evaluate((el: HTMLElement) => el.dataset.dyslexiaFont)).toBe('true');

    const hostAfter = await page.evaluate(() => ({ ...document.documentElement.dataset }));
    expect(hostAfter).toEqual(hostBefore);
  });

  test('locale="ar" makes the chrome RTL with Arabic labels; a string override wins inside Shadow DOM', async ({
    page,
  }) => {
    await openPlayground(page);
    const viewer = page.locator(VIEWER);

    await page.getByLabel('Locale', { exact: true }).selectOption('ar');
    await expect(page.getByTestId('element-event-log')).toContainText('chrome rtl', { timeout: 15_000 });
    await expect
      .poll(() => viewer.evaluate((el: HTMLElement) => (el as unknown as ViewerProbe).i18n.dictionaryLocale))
      .toBe('ar');

    // Status text is rendered at load time, so reload the same document to pick up the locale.
    await viewer.evaluate(async (el: HTMLElement) => {
      await (el as unknown as ViewerProbe).loadUrl((el as unknown as ViewerProbe).src);
    });

    const arabic = await viewer.evaluate((el: HTMLElement) => {
      const root = el.shadowRoot;
      return {
        regionDir: root?.querySelector('.odv-wc-region')?.getAttribute('dir') ?? null,
        regionLang: root?.querySelector('.odv-wc-region')?.getAttribute('lang') ?? null,
        contentDir: root?.querySelector('.odv-wc-host')?.getAttribute('dir') ?? null,
        status: root?.querySelector('[part="status"]')?.textContent ?? '',
      };
    });
    expect(arabic.regionDir).toBe('rtl');
    expect(arabic.regionLang).toBe('ar');
    expect(arabic.contentDir).not.toBe('rtl');
    expect(arabic.status).toBe('المستند جاهز');

    await page.getByLabel('Override string key', { exact: true }).selectOption('status.ready');
    await page.getByLabel('Override text (optional)', { exact: true }).fill('Custom ready label');
    await expect
      .poll(() =>
        viewer.evaluate((el: HTMLElement) => {
          return (el as unknown as ViewerProbe).i18n.locale;
        }),
      )
      .toBe('ar');

    await viewer.evaluate(async (el: HTMLElement) => {
      await (el as unknown as ViewerProbe).loadUrl((el as unknown as ViewerProbe).src);
    });
    await expect(viewer.locator('[part="status"]')).toHaveText('Custom ready label');
    expect(await viewer.evaluate((el: HTMLElement) => el.shadowRoot?.querySelector('.odv-wc-region')?.getAttribute('dir'))).toBe(
      'rtl',
    );
  });

  test('a host font manifest failure is reported on odv-fonts-resolved with the token redacted', async ({
    page,
  }) => {
    const requested: string[] = [];
    await page.route('**/host-fonts-e2e/**', (route) => {
      requested.push(route.request().url());
      return route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
    });

    await openPlayground(page);
    const viewer = page.locator(VIEWER);

    await viewer.evaluate((el: HTMLElement) => {
      const sink: string[] = [];
      (window as unknown as { __odvFontEvents: string[] }).__odvFontEvents = sink;
      el.addEventListener('odv-fonts-resolved', (event) => {
        sink.push(JSON.stringify((event as CustomEvent).detail));
      });
      (el as unknown as { fonts: unknown }).fonts = {
        families: {
          Arial: [{ url: '/host-fonts-e2e/Arial-Regular.woff2?token=secret123', weight: 400 }],
        },
      };
    });

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __odvFontEvents: string[] }).__odvFontEvents.length))
      .toBeGreaterThan(0);

    const events = await page.evaluate(() => (window as unknown as { __odvFontEvents: string[] }).__odvFontEvents);
    const serialized = events.join('\n');
    expect(requested.some((url) => url.includes('token=secret123'))).toBe(true);
    expect(serialized).toContain('?[REDACTED]');
    expect(serialized).not.toContain('secret123');

    const failureCount = events
      .map((raw) => JSON.parse(raw) as { report: { entries: { failures: unknown[] }[] } })
      .reduce((total, detail) => total + detail.report.entries.reduce((n, e) => n + e.failures.length, 0), 0);
    expect(failureCount).toBeGreaterThan(0);

    const log = page.getByTestId('element-event-log');
    await expect(log).toContainText('[REDACTED]');
    await expect(log).not.toContainText('secret123');
  });

  test('structure mode renders a tree inside Shadow DOM, and axe finds no critical or serious violations', async ({
    page,
  }) => {
    await page.goto(PLAYGROUND);
    await page.getByLabel('Bundled demo', { exact: true }).selectOption('/test-documents/rfc9457-problem-details.pdf');
    const log = page.getByTestId('element-event-log');
    await expect(log.locator('li', { hasText: 'odv-load' }).filter({ hasText: 'rfc9457' })).toHaveCount(1, {
      timeout: 45_000,
    });

    await page.getByRole('button', { name: 'structure', exact: true }).click();
    await expect(page.locator(VIEWER)).toHaveAttribute('mode', 'structure');

    const tree = await page.locator(VIEWER).evaluate((el: HTMLElement) => {
      const root = el.shadowRoot;
      const nav = root?.querySelector('nav.odv-structure-tree');
      const host = root?.querySelector<HTMLElement>('.odv-wc-host');
      return {
        hasNav: nav !== null && nav !== undefined,
        navLabel: nav?.getAttribute('aria-label') ?? null,
        treeCount: root?.querySelectorAll('[role="tree"]').length ?? 0,
        treeItems: root?.querySelectorAll('[role="treeitem"]').length ?? 0,
        pageHidden: host?.hidden ?? null,
      };
    });
    expect(tree.hasNav).toBe(true);
    expect(tree.navLabel).toBeTruthy();
    expect(tree.treeCount).toBe(1);
    expect(tree.treeItems).toBeGreaterThan(0);
    expect(tree.pageHidden).toBe(true);

    const results = await new AxeBuilder({ page }).analyze();
    const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
    expect(
      blocking.map((v) => `${v.id} (${v.impact}): ${v.nodes.length} node(s)`),
      'critical/serious axe violations on /element',
    ).toEqual([]);
  });
});
