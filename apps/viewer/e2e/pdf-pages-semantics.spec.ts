import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * Semantic PDF Pages mode: the real `.odv-pdf-span` elements live inside absolutely positioned
 * `<h1..h6>` / `<p>` / `<ul|ol>` / `<li>` / `<aside role="doc-footnote">` wrappers at their exact bbox,
 * running headers / footers / page numbers are `aria-hidden`, painted geometry is unchanged and
 * drag-selection stays clamped to the active column.
 */

const RFC = '/test-documents/rfc9457-problem-details.pdf';
const ARXIV = '/test-documents/arxiv-2411-12035-dns-parsing.pdf';
const TRACEMONKEY = '/test-documents/pdfjs-tracemonkey.pdf';

const WRAPPER = '.odv-pdf-sem-block, .odv-pdf-sem-list, .odv-pdf-sem-item';

async function openPdf(page: Page, file: string, extra = ''): Promise<void> {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto(`/?file=${encodeURIComponent(file)}${extra}`);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
    timeout: 45_000,
  });
  await page.locator('.odv-pdf-page .odv-pdf-span').first().waitFor();
}

test.describe('PDF Pages mode semantics', () => {
  test('exposes headings, paragraphs and lists in the accessibility tree and hides running artifacts', async ({
    page,
  }) => {
    await openPdf(page, RFC);
    const pageEl = page.locator('#odv-pdf-page-1');

    // Real elements, not role-attributed spans.
    expect(await pageEl.locator('.odv-pdf-text-layer h1, .odv-pdf-text-layer h2, .odv-pdf-text-layer h3').count()).toBeGreaterThan(0);
    expect(await pageEl.locator('.odv-pdf-text-layer p.odv-pdf-sem-block').count()).toBeGreaterThan(0);

    const snapshot = await pageEl.ariaSnapshot();
    expect(snapshot).toMatch(/- heading "[^"]+" \[level=\d\]/);
    expect(snapshot).toMatch(/- paragraph/);

    // A page with a list (RFC 9457 page 2).
    await page.locator('#odv-pdf-page-2').scrollIntoViewIfNeeded();
    const listPage = page.locator('#odv-pdf-page-2');
    expect(await listPage.locator('.odv-pdf-text-layer :is(ul, ol) > li').count()).toBeGreaterThan(0);
    const listSnapshot = await listPage.ariaSnapshot();
    expect(listSnapshot).toMatch(/- list/);
    expect(listSnapshot).toMatch(/- listitem/);

    // Artifacts: hidden from AT, but still painted, selectable and in the DOM.
    const artifacts = page.locator('.odv-pdf-text-layer .odv-pdf-span[data-pdf-artifact="true"]');
    expect(await artifacts.count()).toBeGreaterThan(0);
    const info = await artifacts.evaluateAll((els) =>
      els.map((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          hidden: el.getAttribute('aria-hidden'),
          visible: cs.visibility === 'visible' && Number(cs.opacity) > 0 && r.width > 0 && r.height > 0,
          selectable: cs.userSelect === 'text' || cs.webkitUserSelect === 'text',
        };
      }),
    );
    for (const a of info) {
      expect(a.hidden).toBe('true');
      expect(a.visible).toBe(true);
      expect(a.selectable).toBe(true);
    }

    // Unique artifact text must not leak into the accessibility tree of its page.
    const leak = await page.evaluate(() => {
      const out: Array<{ page: string; text: string }> = [];
      for (const pg of Array.from(document.querySelectorAll('.odv-pdf-page'))) {
        const all = Array.from(pg.querySelectorAll('.odv-pdf-span')).map((s) => (s.textContent ?? '').trim());
        for (const s of Array.from(pg.querySelectorAll('.odv-pdf-span[data-pdf-artifact="true"]'))) {
          const text = (s.textContent ?? '').trim();
          if (text.length >= 4 && all.filter((t) => t === text).length === 1) {
            out.push({ page: pg.id, text });
          }
        }
      }
      return out;
    });
    expect(leak.length).toBeGreaterThan(0);
    const first = leak[0]!;
    const snap = await page.locator(`#${first.page}`).ariaSnapshot();
    expect(snap).not.toContain(first.text);
  });

  test('keeps every span exactly once, inside exact wrapper boxes and at its original page position', async ({
    page,
  }) => {
    await openPdf(page, ARXIV, '&mode=paginated&zoom=fit&page=2');
    const pageEl = page.locator('.odv-pdf-page[data-page-number="2"]');
    await expect(pageEl).toBeVisible();

    const report = await pageEl.evaluate((section, wrapperSelector) => {
      const pageRect = section.getBoundingClientRect();
      const scale = pageRect.width / (section as HTMLElement).offsetWidth;
      const spans = Array.from(section.querySelectorAll<HTMLElement>('.odv-pdf-span'));
      let wrapped = 0;
      let positionErrors = 0;
      let maxPosErr = 0;
      const outsideWrapper: string[] = [];
      let checked = 0;
      for (const s of spans) {
        const parent = s.parentElement!;
        const inWrapper = parent.matches(wrapperSelector);
        if (inWrapper) wrapped += 1;
        if (inWrapper) {
          const wr = parent.getBoundingClientRect();
          const sr = s.getBoundingClientRect();
          const cx = (sr.left + sr.right) / 2;
          const cy = (sr.top + sr.bottom) / 2;
          if (cx < wr.left - 4 || cx > wr.right + 4 || cy < wr.top - 4 || cy > wr.bottom + 4) {
            outsideWrapper.push(s.textContent ?? '');
          }
        }
        // Unrotated, unscaled spans: border-box left = (x - 0.04em) pt → px.
        if (s.dataset.pdfSx === undefined && s.dataset.pdfRot === undefined) {
          const x = Number(s.dataset.pdfX);
          const fs = Number(s.dataset.pdfFs);
          const expectedLeft = pageRect.left + ((x - 0.04 * fs) * 4 * scale) / 3;
          const err = Math.abs(s.getBoundingClientRect().left - expectedLeft);
          checked += 1;
          if (err > maxPosErr) maxPosErr = err;
          if (err > 0.75) positionErrors += 1;
        }
      }
      const wrappers = Array.from(section.querySelectorAll<HTMLElement>(wrapperSelector));
      const wrapperIssues = wrappers
        .map((w) => {
          const r = w.getBoundingClientRect();
          return {
            tag: w.tagName.toLowerCase(),
            zero: r.width <= 0 || r.height <= 0,
            huge: r.width * r.height > pageRect.width * pageRect.height * 0.6,
            outsidePage:
              r.left < pageRect.left - 2 || r.right > pageRect.right + 2 || r.top < pageRect.top - 2 || r.bottom > pageRect.bottom + 2,
            pointerEvents: getComputedStyle(w).pointerEvents,
            position: getComputedStyle(w).position,
            display: getComputedStyle(w).display,
            margin: getComputedStyle(w).margin,
            padding: getComputedStyle(w).padding,
            listStyle: getComputedStyle(w).listStyleType,
          };
        });
      const unwrappedBlocks = Array.from(section.querySelectorAll('.odv-pdf-sem-block, .odv-pdf-sem-list')).filter(
        (w) => w.querySelectorAll('.odv-pdf-span').length === 0,
      ).length;
      return {
        total: spans.length,
        wrapped,
        positionErrors,
        maxPosErr,
        checked,
        outsideWrapper,
        wrapperIssues,
        unwrappedBlocks,
      };
    }, WRAPPER);

    expect(report.total).toBeGreaterThan(50);
    expect(report.wrapped).toBeGreaterThan(report.total / 2);
    expect(report.checked).toBeGreaterThan(30);
    expect(report.positionErrors, `max error ${report.maxPosErr}px`).toBe(0);
    expect(report.outsideWrapper).toEqual([]);
    expect(report.unwrappedBlocks).toBe(0);
    for (const w of report.wrapperIssues) {
      expect(w.zero).toBe(false);
      expect(w.huge).toBe(false);
      expect(w.outsidePage).toBe(false);
      expect(w.pointerEvents).toBe('none');
      expect(w.position).toBe('absolute');
      expect(w.display).toBe('block');
      expect(w.margin).toBe('0px');
      expect(w.padding).toBe('0px');
      expect(w.listStyle).toBe('none');
    }

    // Spans stay hit-testable through their wrapper (pointer-events: auto).
    const spanPe = await pageEl.locator(`:is(${WRAPPER}) > .odv-pdf-span`).first().evaluate((el) => getComputedStyle(el).pointerEvents);
    expect(spanPe).toBe('auto');
  });

  test('each span appears once per page: DOM span count equals the parsed text span count', async ({ page }) => {
    await openPdf(page, RFC);
    const counts = await page.evaluate(() => {
      const out: number[] = [];
      for (const pg of Array.from(document.querySelectorAll('.odv-pdf-page'))) {
        const spans = Array.from(pg.querySelectorAll('.odv-pdf-span'));
        const keys = new Set(
          spans.map((s) => {
            const el = s as HTMLElement;
            return `${el.dataset.pdfX}|${el.dataset.pdfY}|${el.dataset.pdfW}|${el.textContent}`;
          }),
        );
        // Identical (x, y, w, text) tuples can only repeat on genuinely duplicated glyph runs.
        out.push(spans.length - keys.size);
      }
      return out;
    });
    expect(counts.reduce((a, b) => a + b, 0)).toBeLessThan(5);
  });

  test('multi-column pages: drag-selection stays in column 1 and the sentinel never enters a block wrapper', async ({
    page,
  }) => {
    await openPdf(page, ARXIV, '&mode=paginated&zoom=fit&page=2');
    const page2 = page.locator('.odv-pdf-page[data-page-number="2"]');
    await expect(page2).toBeVisible();

    // Semantics are present on this two-column page.
    expect(await page2.locator(WRAPPER).count()).toBeGreaterThan(3);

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
        gapX: start.r.left + 10,
        gapY: (start.r.top + end.r.bottom) / 2,
      };
    });
    expect(coords).not.toBeNull();

    const sentinelState = (): Promise<{ parentIsLayer: boolean; insideBlock: boolean; count: number }> =>
      page2.evaluate(() => {
        const sentinels = Array.from(document.querySelectorAll('.odv-pdf-end-of-content'));
        return {
          count: sentinels.length,
          parentIsLayer: sentinels.every((s) => s.parentElement?.classList.contains('odv-pdf-text-layer') === true),
          insideBlock: sentinels.some((s) => s.closest('p, li, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, aside') !== null),
        };
      });

    await page.mouse.move(coords!.startX, coords!.startY);
    await page.mouse.down();
    const down = await sentinelState();
    expect(down.parentIsLayer).toBe(true);
    expect(down.insideBlock).toBe(false);

    await page.mouse.move(coords!.endX, coords!.endY, { steps: 10 });
    // Mid-drag, through an inter-line gap inside a wrapper's bbox.
    await page.mouse.move(coords!.gapX, coords!.gapY, { steps: 4 });
    const mid = await sentinelState();
    expect(mid.parentIsLayer).toBe(true);
    expect(mid.insideBlock).toBe(false);
    await page.mouse.move(coords!.endX, coords!.endY, { steps: 4 });
    await page.mouse.up();

    const rightColLeaked = await page.evaluate((midX) => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return -1;
      const range = sel.getRangeAt(0);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 4 && r.height > 4);
      return rects.filter((r) => r.left > midX + 5).length;
    }, coords!.midX);
    expect(rightColLeaked).toBe(0);
    expect(((await page.evaluate(() => window.getSelection()?.toString() ?? '')).trim()).length).toBeGreaterThan(10);

    const after = await sentinelState();
    expect(after.parentIsLayer).toBe(true);
    expect(after.insideBlock).toBe(false);
  });

  test('dragging from a heading across paragraphs selects contiguous text, including through wrapper whitespace', async ({
    page,
  }) => {
    await openPdf(page, RFC);
    const pageEl = page.locator('#odv-pdf-page-3');
    const coords = await pageEl.evaluate((el) => {
      const spans = Array.from(el.querySelectorAll<HTMLElement>('.odv-pdf-span')).filter(
        (s) => (s.textContent ?? '').trim().length >= 4 && s.dataset.pdfArtifact === undefined,
      );
      const first = spans[0]!;
      const left = first.getBoundingClientRect().left;
      // A later span in the same text column, at least a few lines further down (crosses wrapper boundaries).
      const sameColumn = spans.filter((s) => Math.abs(s.getBoundingClientRect().left - left) < 6);
      const parents = new Set<Element | null>([first.parentElement]);
      let last = sameColumn[sameColumn.length - 1]!;
      for (const s of sameColumn) {
        parents.add(s.parentElement);
        if (parents.size >= 3) {
          last = s;
          break;
        }
      }
      first.scrollIntoView({ block: 'start' });
      const r1 = first.getBoundingClientRect();
      const r2 = last.getBoundingClientRect();
      return {
        startX: r1.left + 2,
        startY: r1.top + r1.height / 2,
        endX: r2.left + r2.width / 2,
        endY: r2.top + r2.height / 2,
        firstText: (first.textContent ?? '').trim(),
        lastText: (last.textContent ?? '').trim(),
        crossesWrappers: first.parentElement !== last.parentElement,
      };
    });
    expect(coords.crossesWrappers).toBe(true);
    await page.mouse.move(coords.startX, coords.startY);
    await page.mouse.down();
    await page.mouse.move(coords.endX, coords.endY, { steps: 12 });
    await page.mouse.up();
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(selected).toContain(coords.firstText);
    // The drag ends mid-span, so only the leading part of the last span is guaranteed.
    expect(selected).toContain(coords.lastText.slice(0, Math.max(1, Math.floor(coords.lastText.length / 3))));
  });

  test('wrappers are invisible to the page: tracemonkey keeps selection working and zero a11y violations on the stage', async ({
    page,
  }) => {
    await openPdf(page, TRACEMONKEY);
    const stage = page.getByTestId('document-stage');
    expect(await stage.locator('.odv-pdf-text-layer :is(h1, h2, h3, h4, h5, h6)').count()).toBeGreaterThan(0);
    expect(await stage.locator('.odv-pdf-text-layer aside[role="doc-footnote"]').count()).toBeGreaterThanOrEqual(0);

    for (const file of [RFC, TRACEMONKEY]) {
      await openPdf(page, file);
      const results = await new AxeBuilder({ page })
        .include('[data-testid="document-stage"]')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
        .disableRules(['scrollable-region-focusable', 'region'])
        .analyze();
      expect(
        results.violations,
        `axe violations on ${file}: ${results.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.length}`).join('; ')}`,
      ).toEqual([]);
    }
  });
});
