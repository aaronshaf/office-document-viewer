// Usage: node tools/shot-reader-page.mjs <baseUrl> <file> <page> <dpr> <out.png>
// Screenshots the viewport scrolled to the first figure (or image) of the given Reader page.
import { chromium } from '/home/shaf/code/odv-figure-raster/apps/viewer/node_modules/@playwright/test/index.mjs';
const [base, file, pageNo, dpr, out] = process.argv.slice(2);
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: Number(dpr) });
const p = await ctx.newPage();
await p.goto(`${base}?file=${encodeURIComponent('/test-documents/' + file)}&mode=reflow`);
await p.waitForSelector('[data-testid="document-stage"][data-doc-loaded="true"]', { timeout: 60000 });
const sec = p.locator(`.odv-root > .odv-mode-reflow section[data-page="${pageNo}"]`);
const target = sec.locator('svg.odv-pdf-figure-svg, img.odv-image').first();
await target.scrollIntoViewIfNeeded();
await p.evaluate(() => window.scrollBy(0, -80));
await p.waitForTimeout(1500);
await p.screenshot({ path: out });
const info = await sec.evaluate((s) => ({
  svg: [...s.querySelectorAll('svg.odv-pdf-figure-svg')].map((e) => { const r = e.getBoundingClientRect(); return { w: r.width, h: r.height, text: e.textContent.slice(0, 80) }; }),
  looseImgs: s.querySelectorAll(':scope > img, :scope > .odv-image').length,
  allImgs: s.querySelectorAll('img').length,
}));
console.log(JSON.stringify(info), 'vh', await p.evaluate(() => innerHeight));
await b.close();
