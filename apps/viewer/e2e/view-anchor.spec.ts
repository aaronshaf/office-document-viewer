import { expect, test, type Page } from '@playwright/test';

/**
 * Semantic reading position: switching Pages <-> Reader (and zoom / reload) keeps the SAME TEXT at the top of the
 * viewport instead of a proportional scroll fraction.
 */

const TRACEMONKEY = '/test-documents/pdfjs-tracemonkey.pdf';
const RFC = '/test-documents/rfc9457-problem-details.pdf';
const THESIS = '/test-documents/hart-natural-law-thesis.docx';
const DECK = '/test-documents/sample-deck.pptx';

/** Max px the scroll position may move after the new layout first appears (no visible jump). */
const MAX_POST_SWITCH_JUMP_PX = 40;

async function open(page: Page, file: string, params: string): Promise<void> {
  await page.goto(`?file=${encodeURIComponent(file)}&${params}`);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
    timeout: 45_000,
  });
  // Let fit-to-width, text-layer fitting and the first URL sync settle.
  await page.waitForTimeout(900);
}

interface TopText {
  /** Squashed text of the block at the top. */
  readonly text: string;
  /** Squashed text of the block right after it (a one-line tail at the top is allowed to match the next block). */
  readonly next: string;
  readonly page: number | null;
  readonly top: number;
}

/** The leaf text block at the top of the viewport, in reading order among blocks starting within 30px of the top. */
async function topText(page: Page): Promise<TopText> {
  return page.evaluate(() => {
    const squash = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const ws = document.querySelector<HTMLElement>('#odv-document-workspace')!;
    const stage = document.querySelector<HTMLElement>('[data-testid=document-stage]')!;
    const blockSel = 'p,h1,h2,h3,h4,h5,h6,li,td,th,pre,figcaption,.odv-pdf-sem-block';
    // PDF text outside any semantic wrapper (running headers, listings) is bare spans.
    const sel = `${blockSel},.odv-pdf-span`;
    const wsRect = ws.getBoundingClientRect();
    const rows: { el: HTMLElement; top: number; visibleTop: number; index: number }[] = [];
    [...stage.querySelectorAll<HTMLElement>(sel)].forEach((el, index) => {
      if (el.matches('.odv-pdf-span') && el.parentElement?.closest(blockSel) != null) {
        return;
      }
      if (el.querySelector(blockSel) !== null || el.closest('header.odv-header,footer,.odv-footnotes,[aria-hidden="true"]') !== null) {
        return;
      }
      if (squash(el.textContent ?? '').length < 12) {
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.bottom > wsRect.top + 8 && r.top < wsRect.bottom) {
        rows.push({ el, top: r.top - wsRect.top, visibleTop: Math.max(r.top, wsRect.top), index });
      }
    });
    rows.sort((a, b) => a.visibleTop - b.visibleTop || a.index - b.index);
    const first = rows[0];
    if (first === undefined) {
      throw new Error('no visible text block');
    }
    const tied = rows.filter((r) => r.visibleTop - first.visibleTop <= 30);
    const best = tied.reduce((a, b) => (b.index < a.index ? b : a));
    const holder = best.el.closest<HTMLElement>('[data-page],[data-page-number]');
    const rawPage = holder?.getAttribute('data-page') ?? holder?.getAttribute('data-page-number') ?? null;
    const following = rows.filter((r) => r.index > best.index).sort((a, b) => a.index - b.index)[0];
    return {
      text: squash(best.el.textContent ?? '').slice(0, 8000),
      next: squash(following?.el.textContent ?? '').slice(0, 8000),
      page: rawPage === null ? null : Number(rawPage),
      top: Math.round(best.top),
    };
  });
}

/**
 * Same passage? Paginated flow documents split a paragraph at page breaks, and Reader/Pages wrap differently, so
 * the top block can be a fragment of the other layout's block: compare by shared 20-character windows.
 */
function sameText(a: TopText, b: TopText): boolean {
  const shares = (x: string, y: string): boolean => {
    if (x.length === 0 || y.length === 0) {
      return false;
    }
    if (x.length <= 20) {
      return y.includes(x);
    }
    for (let i = 0; i + 20 <= Math.min(x.length, 200); i += 10) {
      if (y.includes(x.slice(i, i + 20))) {
        return true;
      }
    }
    return false;
  };
  // The top block, or (when only the last line of it was visible) the block after it, may stand in for either.
  return shares(a.text, b.text) || shares(b.text, a.text) || shares(a.next, b.text) || shares(b.next, a.text) || shares(a.text, b.next);
}

async function urlParams(page: Page): Promise<URLSearchParams> {
  return new URLSearchParams(await page.evaluate(() => window.location.search));
}

async function switchMode(page: Page, to: 'Reader' | 'Pages'): Promise<void> {
  await page.getByRole('button', { name: to }).click();
  await expect(page.getByRole('button', { name: to })).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(1100); // long enough for the hold window to end
}

/** Scrolls the workspace to `fraction` of its range and lets the position settle. */
async function scrollToFraction(page: Page, fraction: number): Promise<void> {
  await page.locator('#odv-document-workspace').evaluate((el, f) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * f);
  }, fraction);
  await page.waitForTimeout(700);
}

/**
 * Records, every animation frame, where the block containing `key` (squashed text) sits relative to the workspace
 * top. A visible "jump" is that position moving after the new layout is on screen.
 */
async function startAnchorTracking(page: Page, key: string): Promise<void> {
  await page.evaluate((k) => {
    const squash = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const ws = document.querySelector<HTMLElement>('#odv-document-workspace')!;
    const w = window as unknown as { __track: { reflow: boolean; top: number | null; scroll: number }[]; __rec: boolean };
    w.__track = [];
    w.__rec = true;
    const tick = (): void => {
      if (!w.__rec) {
        return;
      }
      const reflow = document.querySelector('[data-testid=document-stage] .odv-mode-reflow') !== null;
      let top: number | null = null;
      if (reflow) {
        const blocks = document.querySelectorAll<HTMLElement>('[data-testid=document-stage] p,[data-testid=document-stage] h1,[data-testid=document-stage] h2,[data-testid=document-stage] h3');
        for (const el of blocks) {
          if (squash(el.textContent ?? '').includes(k)) {
            top = el.getBoundingClientRect().top - ws.getBoundingClientRect().top;
            break;
          }
        }
      }
      w.__track.push({ reflow, top, scroll: ws.scrollTop });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, key);
}

async function stopAnchorTracking(page: Page): Promise<{ reflow: boolean; top: number | null; scroll: number }[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __track: { reflow: boolean; top: number | null; scroll: number }[]; __rec: boolean };
    w.__rec = false;
    return w.__track;
  });
}

test.describe('semantic reading position across Pages / Reader', () => {
  test('tracemonkey page 4: Reader shows the same text at the top, and back returns to page 4', async ({ page }) => {
    await open(page, TRACEMONKEY, 'mode=paginated&zoom=fit&page=4');
    const before = await topText(page);
    expect(before.page).toBe(4);

    await startAnchorTracking(page, before.text.slice(0, 24));
    await switchMode(page, 'Reader');
    const samples = await stopAnchorTracking(page);
    const reader = await topText(page);
    expect(sameText(before, reader), `Reader top ${reader.text} vs Pages ${before.text}`).toBe(true);
    expect(reader.page).toBe(4);
    expect(Math.abs(reader.top)).toBeLessThan(40);

    // No flash of the top of the document, and once the Reader layout is on screen the anchored paragraph stays put
    // (the hold window absorbs late layout such as font loading before it can be painted).
    const afterSwitch = samples.filter((s) => s.reflow);
    expect(afterSwitch.length).toBeGreaterThan(5);
    expect(Math.min(...afterSwitch.map((s) => s.scroll))).toBeGreaterThan(1000);
    const tops = afterSwitch.map((s) => s.top).filter((t): t is number => t !== null);
    expect(tops.length).toBeGreaterThan(5);
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(MAX_POST_SWITCH_JUMP_PX);

    await switchMode(page, 'Pages');
    const back = await topText(page);
    expect(sameText(before, back), `Pages top ${back.text} vs original ${before.text}`).toBe(true);
    expect(back.page).toBe(4);
    await expect.poll(async () => (await urlParams(page)).get('page'), { timeout: 5_000 }).toBe('4');
  });

  test('rfc9457 deep in the document: Pages -> Reader -> Pages keeps the paragraph', async ({ page }) => {
    await open(page, RFC, 'mode=paginated&zoom=fit&page=9');
    await scrollToFraction(page, 0.62);
    const before = await topText(page);

    await switchMode(page, 'Reader');
    const reader = await topText(page);
    expect(sameText(before, reader), `Reader top ${reader.text} vs Pages ${before.text}`).toBe(true);

    await switchMode(page, 'Pages');
    const back = await topText(page);
    expect(sameText(before, back), `Pages top ${back.text} vs original ${before.text}`).toBe(true);
    expect(back.page).toBe(before.page);
  });

  test('DOCX: Pages -> Reader -> Pages keeps the paragraph and the page', async ({ page }) => {
    await open(page, THESIS, 'mode=paginated&zoom=fit');
    await scrollToFraction(page, 0.45);
    const before = await topText(page);
    expect(before.page).toBeGreaterThan(5);

    await switchMode(page, 'Reader');
    const reader = await topText(page);
    expect(sameText(before, reader), `Reader top ${reader.text} vs Pages ${before.text}`).toBe(true);
    // Proportional mapping would land elsewhere: Reader is shorter than Pages, so the fraction differs.
    const fraction = await page
      .locator('#odv-document-workspace')
      .evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight));
    expect(Math.abs(fraction - 0.45)).toBeGreaterThan(0.005);

    await switchMode(page, 'Pages');
    const back = await topText(page);
    expect(sameText(before, back), `Pages top ${back.text} vs original ${before.text}`).toBe(true);
    expect(back.page).toBe(before.page);
  });

  test('reload keeps the place in Pages and in Reader (b= anchor in the URL)', async ({ page }) => {
    await open(page, RFC, 'mode=paginated&zoom=fit');
    await scrollToFraction(page, 0.5);
    await switchMode(page, 'Reader');
    const before = await topText(page);
    await expect.poll(async () => (await urlParams(page)).get('b'), { timeout: 5_000 }).toMatch(/^[\p{L}\p{N}]{4,40}$/u);

    await page.reload();
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
    await page.waitForTimeout(1200);
    const reloaded = await topText(page);
    expect(sameText(before, reloaded), `after reload ${reloaded.text} vs ${before.text}`).toBe(true);

    await switchMode(page, 'Pages');
    const pagesBefore = await topText(page);
    await page.reload();
    await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
    await page.waitForTimeout(1200);
    expect(sameText(pagesBefore, await topText(page))).toBe(true);
  });

  test('a link with only the old pos= fraction still restores a position', async ({ page }) => {
    await open(page, RFC, 'mode=reflow&zoom=fit&pos=0.4');
    const top = await page.locator('#odv-document-workspace').evaluate((el) => el.scrollTop);
    expect(top).toBeGreaterThan(500);
  });

  test('a stale b= falls back to page/pos instead of staying at the top', async ({ page }) => {
    await open(page, RFC, 'mode=paginated&zoom=fit&page=5&b=zzzzthistextdoesnotexistanywhere');
    const p = (await topText(page)).page;
    expect(p).toBe(5);
  });

  test('zoom changes keep the same text at the top (Pages and Reader)', async ({ page }) => {
    await open(page, RFC, 'mode=paginated&zoom=100');
    await scrollToFraction(page, 0.5);
    const before = await topText(page);
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await page.waitForTimeout(1100);
    expect(sameText(before, await topText(page))).toBe(true);

    await switchMode(page, 'Reader');
    const readerBefore = await topText(page);
    await page.getByRole('button', { name: 'Increase text size' }).click();
    await page.waitForTimeout(1100);
    expect(sameText(readerBefore, await topText(page))).toBe(true);
  });

  test('outline navigation sets the position that the next mode switch follows (heading stays at the top)', async ({ page }) => {
    await open(page, RFC, 'mode=paginated&zoom=fit');
    await page.getByRole('button', { name: 'Show outline' }).click();
    await page.getByRole('button', { name: '6. IANA Considerations' }).click();
    await page.waitForTimeout(700);
    const before = await topText(page);
    expect(before.page).toBeGreaterThan(8);
    await switchMode(page, 'Reader');
    expect(sameText(before, await topText(page))).toBe(true);
  });

  test('presentations have no Reader; zoom keeps the slide', async ({ page }) => {
    await open(page, DECK, 'zoom=fit&slide=3');
    await expect(page.getByRole('button', { name: 'Reader' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await page.waitForTimeout(800);
    await expect.poll(async () => (await urlParams(page)).get('slide')).toBe('3');
  });

  for (const [label, file, fractions] of [
    ['tracemonkey (two-column PDF)', TRACEMONKEY, [0.25, 0.4, 0.7]],
    ['rfc9457 (single-column PDF)', RFC, [0.1, 0.25, 0.4, 0.55]],
    ['DOCX thesis', THESIS, [0.1, 0.25, 0.4, 0.55, 0.7, 0.85]],
  ] as const) {
    test(`sweep ${label}: Pages -> Reader -> Pages returns to the same passage and page`, async ({ page }) => {
      test.setTimeout(120_000);
      await open(page, file, 'mode=paginated&zoom=fit');
      for (const fraction of fractions) {
        await scrollToFraction(page, fraction);
        const before = await topText(page);
        await switchMode(page, 'Reader');
        const reader = await topText(page);
        await switchMode(page, 'Pages');
        const back = await topText(page);
        expect(sameText(before, reader), `${label} @${fraction}: Reader ${reader.text.slice(0, 30)} vs ${before.text.slice(0, 30)}`).toBe(true);
        expect(sameText(before, back), `${label} @${fraction}: back ${back.text.slice(0, 30)} vs ${before.text.slice(0, 30)}`).toBe(true);
        expect(back.page, `${label} @${fraction}: page`).toBe(before.page);
      }
    });
  }
});
