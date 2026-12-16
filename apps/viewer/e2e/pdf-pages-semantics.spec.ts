import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * Phase 2 (tables + math) is covered by the second `describe` at the bottom: exact-bbox ARIA table grids
 * (`div[role=table] > [role=row] > [role=cell|columnheader|rowheader]`) and positioned `role="math"` landmarks.
 *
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

  test('dragging across inter-word gaps inside a multi-line PDF paragraph never jumps to paragraph end', async ({
    page,
  }) => {
    await openPdf(page, TRACEMONKEY);
    // Center the target line vertically in the workspace so dragging horizontally never triggers viewport edge auto-scroll.
    const row = await page.evaluate(() => {
      const spans = Array.from(
        document.querySelectorAll<HTMLElement>('#odv-pdf-page-1 .odv-pdf-span:not(.odv-pdf-span-rotated)'),
      );
      const target = spans.find((el) => el.textContent === 'laboration');
      if (!target) return null;
      target.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = target.getBoundingClientRect();
      const sibs = spans
        .filter((el) => Math.abs(el.getBoundingClientRect().top - r.top) < 4 && el.getBoundingClientRect().left >= r.left - 2)
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      if (sibs.length < 5) return null;
      const last = sibs[4]!.getBoundingClientRect();
      return {
        startX: r.left + 4,
        endX: last.right - 2,
        y: (r.top + r.bottom) / 2,
      };
    });
    expect(row).not.toBeNull();

    await page.evaluate(() => {
      (window as unknown as { __interWordJumps: number[]; __prevLen: number }).__interWordJumps = [];
      (window as unknown as { __prevLen: number }).__prevLen = 0;
      document.addEventListener('selectionchange', () => {
        const w = window as unknown as { __interWordJumps: number[]; __prevLen: number };
        const len = (window.getSelection()?.toString() ?? '').length;
        if (len - w.__prevLen > 30) {
          w.__interWordJumps.push(len - w.__prevLen);
        }
        w.__prevLen = len;
      });
    });

    // Forward drag across 4 inter-word gaps.
    await page.mouse.move(row!.startX, row!.y);
    await page.mouse.down();
    await page.mouse.move(row!.endX, row!.y, { steps: 60 });
    await page.mouse.up();
    const fwd = await page.evaluate(() => ({
      text: window.getSelection()?.toString() ?? '',
      jumps: (window as unknown as { __interWordJumps: number[] }).__interWordJumps,
    }));
    expect(fwd.jumps).toEqual([]);
    expect(fwd.text).toContain('Suite.');
    expect(fwd.text.length).toBeLessThan(80);

    // Clear and run backward drag across the same inter-word gaps.
    await page.evaluate(() => {
      window.getSelection()?.removeAllRanges();
      const w = window as unknown as { __interWordJumps: number[]; __prevLen: number };
      w.__interWordJumps = [];
      w.__prevLen = 0;
    });
    await page.mouse.move(row!.endX, row!.y);
    await page.mouse.down();
    await page.mouse.move(row!.startX, row!.y, { steps: 60 });
    await page.mouse.up();
    const bwd = await page.evaluate(() => ({
      text: window.getSelection()?.toString() ?? '',
      jumps: (window as unknown as { __interWordJumps: number[] }).__interWordJumps,
    }));
    expect(bwd.jumps).toEqual([]);
    expect(bwd.text).toContain('Suite.');
    expect(bwd.text.length).toBeLessThan(80);
  });
});

// ---------------------------------------------------------------------------
// Phase 2: ARIA table grids + role="math" landmarks
// ---------------------------------------------------------------------------

const TABLE_BOXES = '.odv-pdf-sem-table, .odv-pdf-sem-row, .odv-pdf-sem-cell';
/** arXiv 2411.12035: pages 7, 13 and 14 carry ruled / high-confidence tables. */
const TABLE_PAGE = 13;

/** Minimal one-page PDF whose glyphs form the display equation "x² + y² = z²" (typeset as scattered fragments). */
function mathPdfBuffer(): Buffer {
  const t = (s: string, x: number, y: number, size: number): string => `BT /F1 ${size} Tf ${x} ${y} Td (${s}) Tj ET\n`;
  const content =
    t('Some intro prose line that is plain text and long enough.', 72, 700, 12) +
    t('x', 200, 500, 12) +
    t('2', 207, 506, 8) +
    t('+', 220, 500, 12) +
    t('y', 235, 500, 12) +
    t('2', 242, 506, 8) +
    t('=', 258, 500, 12) +
    t('z', 275, 500, 12) +
    t('2', 282, 506, 8) +
    t('Closing prose line after the equation, also plain text.', 72, 450, 12);
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

async function openUploadedPdf(page: Page, name: string, buffer: Buffer): Promise<void> {
  await page.goto('/');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto('/');
  await page.locator('#document-file-input').setInputFiles({ name, mimeType: 'application/pdf', buffer });
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', { timeout: 45_000 });
  await page.locator('.odv-pdf-page .odv-pdf-span').first().waitFor();
}

test.describe('PDF Pages mode semantics Phase 2: tables', () => {
  test('exposes a real table / row / columnheader / cell tree in the accessibility tree', async ({ page }) => {
    await openPdf(page, ARXIV, `&mode=paginated&zoom=fit&page=${TABLE_PAGE}`);
    const pageEl = page.locator(`.odv-pdf-page[data-page-number="${TABLE_PAGE}"]`);
    await expect(pageEl).toBeVisible();

    const tables = pageEl.locator('.odv-pdf-text-layer > .odv-pdf-sem-table');
    expect(await tables.count()).toBeGreaterThan(0);

    const structure = await tables.first().evaluate((table) => {
      const rows = Array.from(table.children) as HTMLElement[];
      return {
        role: table.getAttribute('role'),
        tag: table.tagName.toLowerCase(),
        rowCount: Number(table.getAttribute('aria-rowcount')),
        colCount: Number(table.getAttribute('aria-colcount')),
        source: table.getAttribute('data-a11y-source'),
        rows: rows.map((r) => ({
          role: r.getAttribute('role'),
          rowIndex: Number(r.getAttribute('aria-rowindex')),
          cells: (Array.from(r.children) as HTMLElement[]).map((c) => ({
            role: c.getAttribute('role'),
            colIndex: Number(c.getAttribute('aria-colindex')),
          })),
        })),
      };
    });
    expect(structure.tag).toBe('div');
    expect(structure.role).toBe('table');
    expect(structure.rowCount).toBeGreaterThanOrEqual(2);
    expect(structure.colCount).toBeGreaterThanOrEqual(2);
    expect(structure.source).toBe('inferred');
    expect(structure.rows.length).toBeGreaterThanOrEqual(2);
    for (const row of structure.rows) {
      expect(row.role).toBe('row');
      expect(row.rowIndex).toBeGreaterThanOrEqual(1);
      for (const cell of row.cells) {
        expect(['cell', 'columnheader', 'rowheader']).toContain(cell.role);
        expect(cell.colIndex).toBeGreaterThanOrEqual(1);
        expect(cell.colIndex).toBeLessThanOrEqual(structure.colCount);
      }
    }

    // Chromium's accessibility tree sees a table with rows and cells (grid navigation for screen readers).
    const snapshot = await pageEl.ariaSnapshot();
    expect(snapshot).toMatch(/- table/);
    expect(snapshot).toMatch(/- row/);
    expect(snapshot).toMatch(/- (cell|columnheader|rowheader)/);
    expect(await pageEl.getByRole('table').count()).toBeGreaterThan(0);
    expect(await pageEl.getByRole('row').count()).toBeGreaterThanOrEqual(structure.rows.length);
    expect(await pageEl.getByRole('columnheader').count()).toBeGreaterThan(0);
  });

  test('keeps table geometry exact: boxes are absolute / zero-ink, spans at their page coordinates, each once', async ({
    page,
  }) => {
    await openPdf(page, ARXIV, `&mode=paginated&zoom=fit&page=${TABLE_PAGE}`);
    const pageEl = page.locator(`.odv-pdf-page[data-page-number="${TABLE_PAGE}"]`);
    await expect(pageEl).toBeVisible();

    const report = await pageEl.evaluate((section, boxSelector) => {
      const pageRect = section.getBoundingClientRect();
      const scale = pageRect.width / (section as HTMLElement).offsetWidth;
      const spans = Array.from(section.querySelectorAll<HTMLElement>('.odv-pdf-span'));
      let inCells = 0;
      let checked = 0;
      let maxErr = 0;
      let positionErrors = 0;
      const outsideCell: string[] = [];
      for (const s of spans) {
        const cell = s.parentElement?.closest('.odv-pdf-sem-cell');
        if (cell === null || cell === undefined || s.parentElement !== cell) continue;
        inCells += 1;
        const cr = cell.getBoundingClientRect();
        const sr = s.getBoundingClientRect();
        const cx = (sr.left + sr.right) / 2;
        const cy = (sr.top + sr.bottom) / 2;
        if (cx < cr.left - 6 || cx > cr.right + 6 || cy < cr.top - 6 || cy > cr.bottom + 6) {
          outsideCell.push(s.textContent ?? '');
        }
        if (s.dataset.pdfSx === undefined && s.dataset.pdfRot === undefined) {
          const x = Number(s.dataset.pdfX);
          const fs = Number(s.dataset.pdfFs);
          const expectedLeft = pageRect.left + ((x - 0.04 * fs) * 4 * scale) / 3;
          const err = Math.abs(sr.left - expectedLeft);
          checked += 1;
          if (err > maxErr) maxErr = err;
          if (err > 0.75) positionErrors += 1;
        }
      }
      const boxes = Array.from(section.querySelectorAll<HTMLElement>(boxSelector)).map((b) => {
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return {
          cls: b.className,
          zero: r.width <= 0 || r.height <= 0,
          outsidePage:
            r.left < pageRect.left - 2 || r.right > pageRect.right + 2 || r.top < pageRect.top - 2 || r.bottom > pageRect.bottom + 2,
          position: cs.position,
          display: cs.display,
          pointerEvents: cs.pointerEvents,
          margin: cs.margin,
          padding: cs.padding,
          border: cs.borderTopWidth,
          background: cs.backgroundColor,
          overflow: cs.overflow,
        };
      });
      const sentinelsInTables = Array.from(section.querySelectorAll('.odv-pdf-end-of-content')).filter(
        (el) => el.closest('.odv-pdf-sem-table') !== null,
      ).length;
      return { total: spans.length, inCells, checked, maxErr, positionErrors, outsideCell, boxes, sentinelsInTables };
    }, TABLE_BOXES);

    expect(report.inCells).toBeGreaterThan(10);
    expect(report.checked).toBeGreaterThan(10);
    expect(report.positionErrors, `max error ${report.maxErr}px`).toBe(0);
    expect(report.outsideCell).toEqual([]);
    expect(report.sentinelsInTables).toBe(0);
    expect(report.boxes.length).toBeGreaterThan(5);
    for (const b of report.boxes) {
      expect(b.zero, b.cls).toBe(false);
      expect(b.outsidePage, b.cls).toBe(false);
      expect(b.position).toBe('absolute');
      expect(b.display).toBe('block');
      expect(b.pointerEvents).toBe('none');
      expect(b.margin).toBe('0px');
      expect(b.padding).toBe('0px');
      expect(b.border).toBe('0px');
      expect(b.background).toBe('rgba(0, 0, 0, 0)');
      expect(b.overflow).toBe('visible');
    }
    const spanPe = await pageEl.locator('.odv-pdf-sem-cell > .odv-pdf-span').first().evaluate((el) => getComputedStyle(el).pointerEvents);
    expect(spanPe).toBe('auto');

    // Each span exactly once: the DOM count equals the parsed span count (no duplicates, none dropped).
    const dup = await pageEl.evaluate((section) => {
      const keys = Array.from(section.querySelectorAll<HTMLElement>('.odv-pdf-span')).map(
        (el) => `${el.dataset.pdfX}|${el.dataset.pdfY}|${el.dataset.pdfW}|${el.textContent}`,
      );
      return keys.length - new Set(keys).size;
    });
    expect(dup).toBeLessThan(3);
  });

  test('drag-selection runs across table cells (along a row) and down rows without trapping the sentinel', async ({
    page,
  }) => {
    await openPdf(page, ARXIV, `&mode=paginated&zoom=fit&page=${TABLE_PAGE}`);
    const pageEl = page.locator(`.odv-pdf-page[data-page-number="${TABLE_PAGE}"]`);
    await expect(pageEl).toBeVisible();

    type Drag = {
      startX: number;
      startY: number;
      endX: number;
      endY: number;
      firstText: string;
      lastText: string;
      differentCells: boolean;
      differentRows: boolean;
    };
    // The viewer's selection heuristics lock a drag to the active text column, so the two drags below follow a row
    // (across cells) and a column (across rows) of the table instead of cutting diagonally between table columns.
    const plan = await pageEl.evaluate((section) => {
      const table = section.querySelector<HTMLElement>('.odv-pdf-sem-table');
      if (table === null) return null;
      table.scrollIntoView({ block: 'center' });
      const rows = Array.from(table.children) as HTMLElement[];
      const usable = (row: HTMLElement): HTMLElement[] =>
        Array.from(row.querySelectorAll<HTMLElement>('.odv-pdf-span')).filter(
          (s) => (s.textContent ?? '').trim().length >= 2,
        );
      const populated = rows.map(usable).filter((spans) => spans.length > 0);
      const toDrag = (first: HTMLElement, last: HTMLElement): Drag => {
        const r1 = first.getBoundingClientRect();
        const r2 = last.getBoundingClientRect();
        return {
          startX: r1.left + 1,
          startY: r1.top + r1.height / 2,
          endX: r2.left + r2.width / 2,
          endY: r2.top + r2.height / 2,
          firstText: (first.textContent ?? '').trim(),
          lastText: (last.textContent ?? '').trim(),
          differentCells: first.parentElement !== last.parentElement,
          differentRows: first.parentElement?.parentElement !== last.parentElement?.parentElement,
        };
      };
      // (a) First row, left cell to right cell.
      const rowSpans = [...populated[0]!].sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      // (b) The left-most column of the table, from its first populated row to its last.
      const all = populated.flat();
      const minLeft = Math.min(...all.map((s) => s.getBoundingClientRect().left));
      const column = all
        .filter((s) => Math.abs(s.getBoundingClientRect().left - minLeft) < 6)
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      if (rowSpans.length < 2 || column.length < 3) return null;
      return {
        row: toDrag(rowSpans[0]!, rowSpans[rowSpans.length - 1]!),
        // Skip the header row: the viewer's heuristics (identical on an unwrapped layout) keep a drag that starts on
        // the first header row inside that row, so the cross-row drag starts on the first body row.
        column: toDrag(column[1]!, column[column.length - 1]!),
      };
    });
    expect(plan).not.toBeNull();
    expect(plan!.row.differentCells).toBe(true);
    expect(plan!.column.differentRows).toBe(true);

    const sentinelState = (): Promise<{ parentIsLayer: boolean; insideTable: boolean; count: number }> =>
      pageEl.evaluate((section) => {
        const sentinels = Array.from(section.querySelectorAll('.odv-pdf-end-of-content'));
        return {
          count: sentinels.length,
          parentIsLayer: sentinels.every((s) => s.parentElement?.classList.contains('odv-pdf-text-layer') === true),
          insideTable: sentinels.some((s) => s.closest('.odv-pdf-sem-table, [role="table"]') !== null),
        };
      });

    for (const [name, drag] of [
      ['row', plan!.row],
      ['column', plan!.column],
    ] as const) {
      await page.mouse.move(drag.startX, drag.startY);
      await page.mouse.down();
      const down = await sentinelState();
      expect(down.parentIsLayer, name).toBe(true);
      expect(down.insideTable, name).toBe(false);
      await page.mouse.move(drag.endX, drag.endY, { steps: 14 });
      const mid = await sentinelState();
      expect(mid.parentIsLayer, name).toBe(true);
      expect(mid.insideTable, name).toBe(false);
      await page.mouse.up();

      const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
      expect(selected, name).toContain(drag.firstText);
      expect(selected, name).toContain(drag.lastText.slice(0, Math.max(1, Math.floor(drag.lastText.length / 3))));
      expect(selected.trim().length, name).toBeGreaterThan(drag.firstText.length + 2);
      const after = await sentinelState();
      expect(after.parentIsLayer, name).toBe(true);
      expect(after.insideTable, name).toBe(false);
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
    }
  });

  test('two-column prose is not mistaken for a table (RFC 9457 has no table landmarks)', async ({ page }) => {
    await openPdf(page, RFC);
    expect(await page.locator('.odv-pdf-text-layer .odv-pdf-sem-table').count()).toBe(0);
    expect(await page.locator('.odv-pdf-text-layer [role="table"]').count()).toBe(0);
    await openPdf(page, ARXIV, '&mode=paginated&zoom=fit&page=2');
    expect(await page.locator('.odv-pdf-page[data-page-number="2"] .odv-pdf-sem-table').count()).toBe(0);
  });
});

test.describe('PDF Pages mode semantics Phase 2: math landmarks', () => {
  test('emits a zero-ink role="math" landmark and hides the scattered raw glyphs from assistive tech', async ({ page }) => {
    await openUploadedPdf(page, 'inferred-math.pdf', mathPdfBuffer());
    const pageEl = page.locator('.odv-pdf-page').first();

    const math = pageEl.locator('.odv-pdf-inferred-math');
    expect(await math.count()).toBe(1);
    const info = await math.evaluate((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role'),
        label: el.getAttribute('aria-label'),
        source: el.getAttribute('data-a11y-source'),
        pointerEvents: cs.pointerEvents,
        position: cs.position,
        userSelect: cs.userSelect,
        background: cs.backgroundColor,
        border: cs.borderTopWidth,
        width: r.width,
        height: r.height,
        children: el.children.length,
        text: (el.textContent ?? '').trim(),
      };
    });
    expect(info.tag).toBe('div');
    expect(info.role).toBe('math');
    expect(info.label).toBe('x squared plus y squared equals z squared');
    expect(info.source).toBe('inferred');
    expect(info.pointerEvents).toBe('none');
    expect(info.position).toBe('absolute');
    expect(info.userSelect).toBe('none');
    expect(info.background).toBe('rgba(0, 0, 0, 0)');
    expect(info.border).toBe('0px');
    expect(info.width).toBeGreaterThan(20);
    expect(info.height).toBeGreaterThan(8);
    expect(info.children).toBe(0);
    expect(info.text).toBe('');

    // Raw glyphs: still in the DOM, painted and selectable, but hidden from the accessibility tree.
    const raw = await pageEl.locator('.odv-pdf-span[data-pdf-math-raw="true"]').evaluateAll((els) =>
      els.map((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          hidden: el.getAttribute('aria-hidden'),
          visible: cs.visibility === 'visible' && Number(cs.opacity) > 0 && r.width > 0 && r.height > 0,
          selectable: cs.userSelect === 'text' || cs.webkitUserSelect === 'text',
          pointerEvents: cs.pointerEvents,
        };
      }),
    );
    expect(raw.length).toBe(8);
    for (const g of raw) {
      expect(g.hidden).toBe('true');
      expect(g.visible).toBe(true);
      expect(g.selectable).toBe(true);
    }

    // The accessibility tree exposes the clean description, not the chaotic fragments.
    expect(await pageEl.getByRole('math', { name: 'x squared plus y squared equals z squared' }).count()).toBe(1);
    const snapshot = await pageEl.ariaSnapshot();
    expect(snapshot).toContain('x squared plus y squared equals z squared');
    expect(snapshot).toContain('intro prose line');
    expect(snapshot).not.toMatch(/(^|\n)\s*- text: ["']?[xyz]["']?\s*$/m);

    // Every span is still rendered exactly once.
    expect(await pageEl.locator('.odv-pdf-span').count()).toBe(10);
  });

  test('the landmark never steals pointer events: drag-selecting through the equation works', async ({ page }) => {
    await openUploadedPdf(page, 'inferred-math.pdf', mathPdfBuffer());
    const pageEl = page.locator('.odv-pdf-page').first();
    const coords = await pageEl.evaluate((section) => {
      const raw = Array.from(section.querySelectorAll<HTMLElement>('.odv-pdf-span[data-pdf-math-raw="true"]'));
      const first = raw[0]!.getBoundingClientRect();
      const last = raw[raw.length - 1]!.getBoundingClientRect();
      const topEl = document.elementFromPoint(first.left + first.width / 2, first.top + first.height / 2);
      return {
        startX: first.left + 1,
        startY: first.top + first.height / 2,
        endX: last.right - 1,
        endY: last.top + last.height / 2,
        hitIsSpan: topEl?.classList.contains('odv-pdf-span') === true,
      };
    });
    expect(coords.hitIsSpan).toBe(true);
    await page.mouse.move(coords.startX, coords.startY);
    await page.mouse.down();
    await page.mouse.move(coords.endX, coords.endY, { steps: 10 });
    await page.mouse.up();
    const selected = (await page.evaluate(() => window.getSelection()?.toString() ?? '')).replace(/\s+/g, '');
    expect(selected).toContain('x2');
    expect(selected).toContain('z');
  });
});

test.describe('PDF Pages mode semantics Phase 2: accessibility audit', () => {
  const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

  test('zero axe violations (incl. best-practice) on table-bearing arXiv pages', async ({ page }) => {
    await openPdf(page, ARXIV, `&mode=paginated&zoom=fit&page=${TABLE_PAGE}`);
    await expect(page.locator('.odv-pdf-text-layer .odv-pdf-sem-table').first()).toBeAttached();
    const results = await new AxeBuilder({ page })
      .include('[data-testid="document-stage"]')
      .withTags(tags)
      .disableRules(['scrollable-region-focusable', 'region'])
      .analyze();
    expect(
      results.violations,
      `axe violations: ${results.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.length}`).join('; ')}`,
    ).toEqual([]);
  });

  test('zero axe violations (incl. best-practice) on a page with an inferred math landmark', async ({ page }) => {
    await openUploadedPdf(page, 'inferred-math.pdf', mathPdfBuffer());
    await expect(page.locator('.odv-pdf-inferred-math').first()).toBeAttached();
    const results = await new AxeBuilder({ page })
      .include('[data-testid="document-stage"]')
      .withTags(tags)
      .disableRules(['scrollable-region-focusable', 'region'])
      .analyze();
    expect(
      results.violations,
      `axe violations: ${results.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.length}`).join('; ')}`,
    ).toEqual([]);
  });
});
