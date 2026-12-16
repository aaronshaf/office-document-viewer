export function buildFlowAndTypographyRules(vars: string): string {
  return `
.odv-root {
  color: var(--odv-text-color);
  font-family: system-ui, sans-serif;
  line-height: 1.5;
  box-sizing: border-box;
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
  user-select: text;
  -webkit-user-select: text;
  ${vars}
}

/* ECMA-376 Part 1 §17.3.2.38: omitted w:sz across docDefaults/styles defaults to 20 half-points (10pt). */
.odv-root[data-format='docx'] {
  font-size: 10pt;
}

.odv-root *,
.odv-root *::before,
.odv-root *::after {
  box-sizing: inherit;
}

.odv-mode-page-sheet {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1.5rem;
  padding: 1.5rem;
  background: var(--odv-surface-bg);
}

.odv-mode-reflow {
  max-width: 100%;
  padding: 1rem;
  background: var(--odv-surface-bg);
  font-size: 11.5pt;
  line-height: 1.62;
  overflow-wrap: anywhere;
}

.odv-pdf-reflow-page p {
  line-height: 1.6;
  margin-bottom: 0.7em;
}

/* ECMA-376 §17.3.2.44 w:webHidden: hidden in web/reflow view, visible in page-sheet and paginated print layout */
.odv-mode-reflow .odv-web-hidden {
  display: none;
}

.odv-mode-reflow .odv-paragraph {
  -webkit-hyphens: auto;
  hyphens: auto;
  text-align-last: start;
  overflow-wrap: break-word;
  white-space: break-spaces;
  user-select: text;
  -webkit-user-select: text;
}

/* Reader mode: never balance multi-column section markup across the full document height. */
.odv-mode-reflow .odv-section-body,
.odv-mode-reflow .odv-columns,
.odv-mode-reflow [style*='column-count'] {
  column-count: 1 !important;
  columns: auto !important;
}

.odv-mode-reflow {
  overflow-x: clip;
}

.odv-mode-reflow .odv-section-body {
  max-width: 100%;
}

.odv-mode-reflow .odv-table {
  max-width: 100% !important;
  width: 100%;
  table-layout: auto;
}

.odv-mode-paginated {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1.5rem;
  padding: 1.5rem;
  background: var(--odv-surface-bg);
}

.odv-section {
  width: 100%;
  user-select: text;
  -webkit-user-select: text;
}

.odv-section-body {
  user-select: text;
  -webkit-user-select: text;
  overflow-wrap: break-word;
}

.odv-mode-paginated .odv-section-body a,
.odv-mode-paginated .odv-multicol-fn-grid a {
  overflow-wrap: break-word;
}

.odv-page {
  margin-inline: auto;
  background: var(--odv-page-bg);
  color: var(--odv-text-color);
  box-shadow: var(--odv-shadow);
  position: relative;
  overflow: hidden;
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
  user-select: text;
  -webkit-user-select: text;
}

.odv-mode-page-sheet .odv-page,
.odv-mode-paginated .odv-page {
  display: flex;
  flex-direction: column;
}

.odv-mode-page-sheet .odv-header,
.odv-mode-page-sheet .odv-footer,
.odv-mode-page-sheet .odv-page-footnotes,
.odv-mode-paginated .odv-header,
.odv-mode-paginated .odv-footer,
.odv-mode-paginated .odv-page-footnotes {
  flex-shrink: 0;
}

.odv-mode-paginated .odv-page-body {
  min-width: 0;
}

.odv-mode-page-sheet .odv-footer,
.odv-mode-paginated .odv-footer {
  margin-top: auto;
}

.odv-mode-page-sheet .odv-page-footnotes-bottom + .odv-footer,
.odv-mode-paginated .odv-page-footnotes-bottom + .odv-footer {
  margin-top: 0.5rem;
}

.odv-header,
.odv-footer {
  font-size: 0.85em;
  color: var(--odv-text-color);
}

.odv-header .odv-paragraph,
.odv-footer .odv-paragraph {
  white-space: break-spaces;
}

/* Paginated/print layout uses the document run sizes (Word / Writer), not the reflow chrome scale. */
.odv-mode-paginated .odv-header,
.odv-mode-page-sheet .odv-header,
.odv-mode-paginated .odv-footer,
.odv-mode-page-sheet .odv-footer {
  font-size: inherit;
  color: inherit;
}

.odv-header {
  margin-bottom: 0.4rem;
  overflow: visible;
}

/* ODF 1.3 §16.2: header/footer paragraph styles carry their own font size; do not shrink them. */
.odv-root[data-format='odt'] .odv-header,
.odv-root[data-format='odt'] .odv-footer {
  font-size: inherit;
  color: inherit;
}

.odv-footer {
  margin-top: 0.4rem;
}

.odv-paragraph {
  margin: 0;
  user-select: text;
  -webkit-user-select: text;
}

/* Structural headings demoted to paragraphs: keep line box so paginated layout matches Word/Writer. */
.odv-paragraph.odv-empty-heading {
  min-height: 1em;
}

/* ECMA-376 Part 1 §17.3.1.20: w:outlineLvl is structural outline metadata and implies no UA heading size/weight. */
.odv-root h1.odv-paragraph,
.odv-root h2.odv-paragraph,
.odv-root h3.odv-paragraph,
.odv-root h4.odv-paragraph,
.odv-root h5.odv-paragraph,
.odv-root h6.odv-paragraph {
  font-size: inherit;
  font-weight: inherit;
}

.odv-root [data-text-valign='top'] > span { vertical-align: top; }
.odv-root [data-text-valign='middle'] > span { vertical-align: middle; }
.odv-root [data-text-valign='bottom'] > span { vertical-align: bottom; }
.odv-root [data-text-valign='baseline'] > span { vertical-align: baseline; }

.odv-root .odv-lh-exact img {
  max-height: var(--odv-exact-lh);
}

.odv-root .odv-lh-exact .odv-paragraph span[style] {
  line-height: inherit;
  vertical-align: baseline;
  margin-top: 0;
  margin-bottom: 0;
  padding-top: 0;
  padding-bottom: 0;
}`;
}
