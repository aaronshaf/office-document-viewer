import { expect, test, type Page } from '@playwright/test';

/**
 * Assistive-technology tree verification.
 *
 * These tests read the accessibility tree that Chromium hands to screen readers
 * (`Accessibility.getFullAXTree` over CDP), not the DOM or an axe rule set: real roles, computed names,
 * heading levels, and which nodes the browser prunes as ignored. They also cover the offline-first PWA
 * surface: the web app manifest (including Web File Handling `file_handlers`), the Service Worker script,
 * its production registration, and the `launchQueue` consumer that receives OS-launched files.
 */

const DOCX_THESIS = '/test-documents/hart-natural-law-thesis.docx';
const DOCX_BILINGUAL = '/test-documents/ntu-dissertation-bilingual.docx';
const DOCX_EQUATIONS = '/test-documents/lo-equation-captions.docx';
const ODT_THESIS = '/test-documents/libreoffice-thesis.odt';
const PPTX_THEMES = '/test-documents/poi-themes.pptx';
const PDF_TRACEMONKEY = '/test-documents/pdfjs-tracemonkey.pdf';

const FILE_HANDLER_MIME_TO_EXTENSION: Readonly<Record<string, string>> = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.oasis.opendocument.text': '.odt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.oasis.opendocument.presentation': '.odp',
  'application/pdf': '.pdf',
  'application/oxps': '.oxps',
  'application/vnd.apple.pages': '.pages',
  'application/vnd.apple.keynote': '.key',
  'application/vnd.ms-xpsdocument': '.xps',
};

const INTERACTIVE_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'listbox',
  'menuitem',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
]);

// Private Use Area: glyph-mapping codepoints must never leak into an accessible name.
const PRIVATE_USE_AREA = /[-]/;

interface AXValue {
  readonly value?: unknown;
}

interface AXNode {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: AXValue;
  readonly name?: AXValue;
  readonly properties?: readonly { readonly name: string; readonly value: AXValue }[];
}

interface AXTreeView {
  /** Nodes the browser did not prune (`ignored: false`). */
  readonly live: readonly AXNode[];
  roleNodes(role: string): readonly AXNode[];
}

function viewOf(nodes: readonly AXNode[]): AXTreeView {
  const live = nodes.filter((node) => node.ignored !== true);
  return {
    live,
    roleNodes: (role) => live.filter((node) => node.role?.value === role),
  };
}

function nameOf(node: AXNode): string {
  return String(node.name?.value ?? '').trim();
}

function headingLevelOf(node: AXNode): number | undefined {
  const level = node.properties?.find((property) => property.name === 'level')?.value.value;
  return typeof level === 'number' ? level : undefined;
}

/** Reads the live accessibility tree through the Chromium DevTools Protocol. */
async function axTree(page: Page): Promise<AXTreeView> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { nodes } = (await cdp.send('Accessibility.getFullAXTree')) as { nodes: AXNode[] };
    return viewOf(nodes);
  } finally {
    await cdp.detach();
  }
}

/** The full, unfiltered CDP AX node list (ignored nodes included), for checks on pruned or empty nodes. */
async function rawAxNodes(page: Page): Promise<AXNode[]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { nodes } = (await cdp.send('Accessibility.getFullAXTree')) as { nodes: AXNode[] };
    return nodes;
  } finally {
    await cdp.detach();
  }
}

/**
 * Normalises a heading for matching DOM text against AX names. The AX name drops list numbering ("2.3 ", "A. ",
 * "A.1 "), so the numeric and lettered prefixes are removed, along with case and whitespace differences.
 */
function comparableHeading(text: string): string {
  return text
    .replace(/^(?:[A-Z]\.\d*(?:\.\d+)*\.?|\d+(?:\.\d+)*\.?)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Opens a document from a clean profile and waits until the viewer reports it loaded. */
async function openDocument(page: Page, file: string, mode?: 'paginated' | 'reflow'): Promise<void> {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto(`/?file=${file}${mode ? `&mode=${mode}` : ''}`);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
    timeout: 60_000,
  });
}

/** Waits until the AX tree exposes at least one node with `role`, then returns a fresh snapshot. */
async function settledTree(page: Page, role: string): Promise<AXTreeView> {
  await expect
    .poll(async () => (await axTree(page)).roleNodes(role).length, { timeout: 20_000 })
    .toBeGreaterThan(0);
  return axTree(page);
}

test.describe('Assistive-technology tree (Chromium CDP Accessibility.getFullAXTree)', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'Accessibility.getFullAXTree is a Chromium DevTools domain');
  });

  test('DOCX thesis: named heading levels 1-6, main landmark and named footnote references', async ({
    page,
  }) => {
    await openDocument(page, DOCX_THESIS, 'paginated');
    const tree = await settledTree(page, 'heading');

    expect(tree.roleNodes('main')).toHaveLength(1);

    const headings = tree.roleNodes('heading');
    expect(headings.length).toBeGreaterThan(0);
    for (const heading of headings) {
      const level = headingLevelOf(heading);
      expect(level, `heading "${nameOf(heading)}" level`).toBeGreaterThanOrEqual(1);
      expect(level, `heading "${nameOf(heading)}" level`).toBeLessThanOrEqual(6);
      expect(nameOf(heading), 'heading name').not.toBe('');
    }

    const footnoteRefs = tree.roleNodes('doc-noteref');
    expect(footnoteRefs.length).toBeGreaterThan(0);
    for (const ref of footnoteRefs) {
      expect(nameOf(ref), 'footnote reference name').not.toBe('');
    }
  });

  test('DOCX tables and equations: table, row and cell roles plus named math nodes', async ({ page }) => {
    await openDocument(page, DOCX_BILINGUAL, 'reflow');
    const tree = await settledTree(page, 'table');

    expect(tree.roleNodes('table').length).toBeGreaterThan(0);
    expect(tree.roleNodes('row').length).toBeGreaterThan(0);
    const cellLike = [...tree.roleNodes('cell'), ...tree.roleNodes('columnheader')];
    expect(cellLike.length).toBeGreaterThan(0);

    const math = tree.roleNodes('math');
    expect(math.length).toBeGreaterThan(0);
    for (const node of math) {
      expect(nameOf(node), 'math node must carry a spoken name').not.toBe('');
    }
  });

  test('DOCX equation captions: math nodes expose spoken names in the tree', async ({ page }) => {
    await openDocument(page, DOCX_EQUATIONS, 'paginated');
    const tree = await settledTree(page, 'math');

    const math = tree.roleNodes('math');
    expect(math.length).toBeGreaterThan(0);
    for (const node of math) {
      expect(nameOf(node), 'math node must carry a spoken name').not.toBe('');
    }
  });

  test('ODT thesis (Reader): heading hierarchy, main landmark and zero untitled interactive controls', async ({
    page,
  }) => {
    await openDocument(page, ODT_THESIS, 'reflow');
    const tree = await settledTree(page, 'heading');

    expect(tree.roleNodes('main')).toHaveLength(1);

    const levels = new Set(tree.roleNodes('heading').map((heading) => headingLevelOf(heading)));
    expect(levels.has(1), 'document title / top-level heading').toBe(true);
    expect(levels.has(2), 'second-level heading under a section').toBe(true);

    const untitled = tree.live.filter(
      (node) => node.role?.value !== undefined && INTERACTIVE_ROLES.has(String(node.role.value)) && nameOf(node) === '',
    );
    expect(
      untitled.map((node) => String(node.role?.value)),
      'untitled interactive controls',
    ).toEqual([]);
  });

  test('PPTX deck: slide regions are named and headings use valid levels', async ({ page }) => {
    await openDocument(page, PPTX_THEMES);
    const tree = await settledTree(page, 'region');

    expect(tree.roleNodes('main')).toHaveLength(1);

    const slideRegions = tree.roleNodes('region');
    expect(slideRegions.length).toBeGreaterThan(0);
    for (const region of slideRegions) {
      expect(nameOf(region), 'slide region name').not.toBe('');
    }

    const headings = tree.roleNodes('heading');
    expect(headings.length).toBeGreaterThan(0);
    for (const heading of headings) {
      const level = headingLevelOf(heading);
      expect(level, `heading "${nameOf(heading)}" level`).toBeGreaterThanOrEqual(1);
      expect(level, `heading "${nameOf(heading)}" level`).toBeLessThanOrEqual(6);
    }
  });

  test('untagged PDF (Reader): inferred headings, readable text and zero Private Use Area glyphs', async ({
    page,
  }) => {
    await openDocument(page, PDF_TRACEMONKEY, 'reflow');
    const tree = await settledTree(page, 'heading');

    const headings = tree.roleNodes('heading');
    const inferred = headings.filter((heading) => (headingLevelOf(heading) ?? 0) >= 1);
    expect(inferred.length, 'inferred semantic headings').toBeGreaterThanOrEqual(5);
    expect(new Set(inferred.map((heading) => headingLevelOf(heading))).size, 'heading hierarchy depth').toBeGreaterThanOrEqual(2);

    const readable = tree.live.filter((node) => {
      const role = node.role?.value;
      return role === 'paragraph' || role === 'StaticText';
    });
    expect(readable.length, 'readable paragraph / text nodes').toBeGreaterThan(50);

    const puaNodes = tree.live.filter((node) => PRIVATE_USE_AREA.test(nameOf(node)));
    expect(
      puaNodes.map((node) => nameOf(node).slice(0, 60)),
      'AX names containing Private Use Area glyphs',
    ).toEqual([]);
  });

  test('paginated multi-page ODT: headings on off-screen pages stay in the full AX tree and no heading node is unnamed', async ({
    page,
  }) => {
    await openDocument(page, ODT_THESIS, 'paginated');
    await settledTree(page, 'heading');

    // Every rendered page is a `.odv-page`; headings come from DOM pages far below the first viewport.
    const domHeadings = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.odv-page')).map((pageEl, index) => ({
        index,
        texts: Array.from(pageEl.querySelectorAll('h1,h2,h3,h4,h5,h6'))
          .map((heading) => (heading.textContent ?? '').replace(/\s+/g, ' ').trim())
          .filter((text) => text !== ''),
      })),
    );
    expect(domHeadings.length, 'rendered pages in Paginated mode').toBeGreaterThan(10);
    const offscreen = domHeadings.filter((entry) => entry.index >= 10 && entry.texts.length > 0);
    expect(offscreen.length, 'headings on pages beyond the first viewport').toBeGreaterThan(0);

    const lastHeadingPage = domHeadings.filter((entry) => entry.texts.length > 0).at(-1);
    expect(lastHeadingPage?.index ?? 0, 'the last heading-bearing page is well past page 1').toBeGreaterThan(10);
    await expect(
      page.locator('.odv-page').nth(lastHeadingPage?.index ?? 0).locator('h1,h2,h3,h4,h5,h6').first(),
      'last heading page is off-screen when the AX tree is read',
    ).not.toBeInViewport();

    const nodes = await rawAxNodes(page);
    const headingNodes = nodes.filter((node) => node.role?.value === 'heading');
    const liveHeadings = headingNodes.filter((node) => node.ignored !== true);
    const axNames = new Set(liveHeadings.map((node) => comparableHeading(nameOf(node))));

    const domHeadingCount = domHeadings.reduce((total, entry) => total + entry.texts.length, 0);
    expect(liveHeadings.length, 'AX heading nodes across all pages').toBeGreaterThanOrEqual(domHeadingCount);

    const missing = offscreen
      .flatMap((entry) => entry.texts.map((text) => ({ page: entry.index, text })))
      .filter(({ text }) => !axNames.has(comparableHeading(text)));
    expect(
      missing.slice(0, 10),
      'off-screen DOM headings missing from the AX tree (dropped by content-visibility?)',
    ).toEqual([]);

    const emptyNamed = headingNodes.filter((node) => String(node.name?.value ?? '').trim() === '');
    expect(emptyNamed.length, 'heading nodes with an empty accessible name').toBe(0);
  });
});

test.describe('Offline-first PWA: manifest, Service Worker and Web File Handling', () => {
  test('manifest.webmanifest serves valid JSON with the five file handler extensions and icons', async ({
    request,
  }) => {
    const response = await request.get('/manifest.webmanifest');
    expect(response.status()).toBe(200);

    const manifest = (await response.json()) as {
      name?: string;
      short_name?: string;
      display?: string;
      start_url?: string;
      scope?: string;
      theme_color?: string;
      background_color?: string;
      icons?: { src: string }[];
      file_handlers?: { action?: string; accept?: Record<string, string[]> }[];
    };

    expect(manifest.name).toBe('Office Document Viewer');
    expect(manifest.short_name).toBe('ODV');
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('./');
    expect(manifest.scope).toBe('./');
    expect(manifest.theme_color).toBe('#ffffff');
    expect(manifest.background_color).toBe('#f9fbfd');

    const handlers = manifest.file_handlers ?? [];
    for (const [mime, extension] of Object.entries(FILE_HANDLER_MIME_TO_EXTENSION)) {
      const extensions = handlers.flatMap((handler) => handler.accept?.[mime] ?? []);
      expect(extensions, `file handler for ${mime}`).toContain(extension);
    }
    const allExtensions = Array.from(
      new Set(handlers.flatMap((handler) => Object.values(handler.accept ?? {}).flat())),
    ).sort();
    expect(allExtensions).toEqual(['.docx', '.key', '.odp', '.odt', '.oxps', '.pages', '.pdf', '.pptx', '.xps']);

    expect(manifest.icons?.length ?? 0).toBeGreaterThan(0);
    for (const icon of manifest.icons ?? []) {
      const iconResponse = await request.get(new URL(icon.src, response.url()).toString());
      expect(iconResponse.status(), `icon ${icon.src}`).toBe(200);
    }
  });

  test('sw.js is fetchable with HTTP 200 and is served as JavaScript', async ({ request }) => {
    const response = await request.get('/sw.js');
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type'] ?? '').toMatch(/javascript/);
    expect(await response.text()).toContain("addEventListener('fetch'");
  });

  test('index.html links the manifest and sets the light theme-color', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', /manifest\.webmanifest$/);
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#ffffff');
  });

  test('production build registers the Service Worker at the app scope', async ({ page }) => {
    await page.goto('/');
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            if (!('serviceWorker' in navigator)) return 'unsupported';
            const registration = await navigator.serviceWorker.getRegistration();
            return registration?.active?.state ?? 'none';
          }),
        { timeout: 30_000 },
      )
      .toBe('activated');

    const scope = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.scope);
    expect(new URL(String(scope)).pathname).toBe('/');
  });

  test('app loads without uncaught errors when launchQueue is unavailable', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.addInitScript(() => {
      // Simulate a browser without the Web File Handling API. `launchQueue` is a getter-only attribute in
      // Chromium, so it must be redefined rather than assigned or deleted.
      Object.defineProperty(window, 'launchQueue', { value: undefined, configurable: true });
    });
    await page.goto('/');
    await expect(page.locator('#root')).not.toBeEmpty();
    expect(pageErrors).toEqual([]);
  });

  test('launchQueue consumer turns OS-launched files into odv-launch-file events', async ({ page }) => {
    await page.addInitScript(() => {
      // Chromium exposes `launchQueue` as a getter-only attribute: redefine it so the fake is what the app sees.
      const queue = {
        setConsumer(consumer: unknown) {
          (window as unknown as Record<string, unknown>).__testLaunchConsumer = consumer;
        },
      };
      Object.defineProperty(window, 'launchQueue', { value: queue, configurable: true });
    });
    await page.goto('/');
    await page.waitForFunction(() => typeof (window as unknown as Record<string, unknown>).__testLaunchConsumer === 'function');

    const launchedNames = await page.evaluate(async () => {
      const win = window as unknown as Record<string, unknown> & {
        __testLaunchConsumer: (params: { files: { getFile(): Promise<File> }[] }) => Promise<void>;
      };
      const received = new Promise<string[]>((resolve) => {
        window.addEventListener(
          'odv-launch-file',
          (event) => resolve((event as CustomEvent<{ files: File[] }>).detail.files.map((file) => file.name)),
          { once: true },
        );
      });
      await win.__testLaunchConsumer({
        files: [{ getFile: async () => new File(['%PDF-1.4'], 'launch-test.pdf', { type: 'application/pdf' }) }],
      });
      return received;
    });

    expect(launchedNames).toEqual(['launch-test.pdf']);
    const pending = await page.evaluate(() =>
      ((window as unknown as { __odvPendingLaunchFiles?: File[] }).__odvPendingLaunchFiles ?? []).map((file) => file.name),
    );
    expect(pending).toEqual(['launch-test.pdf']);
  });
});
