export type OdvTheme =
  | 'light'
  | 'dark'
  | 'high-contrast'
  | 'high-contrast-light'
  | 'high-contrast-dark';

const HIGH_CONTRAST_DARK_VARS = `
  --odv-page-bg: #000000;
  --odv-surface-bg: #000000;
  --odv-text-color: #ffffff;
  --odv-border-color: #ffffff;
  --odv-shadow: 0 0 0 2px #ffffff;
  --odv-fn-color: #7dd3fc;
`;

const THEME_VARS: Record<OdvTheme, string> = {
  light: `
  --odv-page-bg: #ffffff;
  --odv-surface-bg: #f4f2ee;
  --odv-text-color: #1a1a1a;
  --odv-border-color: #d5d0c8;
  --odv-shadow: 0 1px 3px rgba(0, 0, 0, 0.12), 0 1px 2px rgba(0, 0, 0, 0.08);
  --odv-fn-color: #1a56db;
`,
  dark: `
  --odv-page-bg: #1e222c;
  --odv-surface-bg: #0f1117;
  --odv-text-color: #eceae4;
  --odv-border-color: #3a404e;
  --odv-shadow: 0 0 0 1px rgba(255, 255, 255, 0.08), 0 4px 14px rgba(0, 0, 0, 0.48), 0 18px 40px rgba(0, 0, 0, 0.56);
  --odv-fn-color: #7db3ff;
`,
  'high-contrast-light': `
  --odv-page-bg: #ffffff;
  --odv-surface-bg: #f4f4f4;
  --odv-text-color: #000000;
  --odv-border-color: #000000;
  --odv-shadow: 0 0 0 2px #000000;
  --odv-fn-color: #0000ee;
`,
  'high-contrast-dark': HIGH_CONTRAST_DARK_VARS,
  'high-contrast': HIGH_CONTRAST_DARK_VARS,
};

const DYSLEXIA_RULES = `
:root[data-dyslexia='true'] .odv-root,
:root[data-dyslexia='true'] .odv-root .odv-paragraph,
:root[data-dyslexia='true'] .odv-root .odv-paragraph span,
:root[data-dyslexia='true'] .odv-root .odv-paragraph a,
:root[data-dyslexia='true'] .odv-root .odv-list,
:root[data-dyslexia='true'] .odv-root .odv-table td,
:root[data-dyslexia='true'] .odv-root .odv-table th {
  font-family: 'OpenDyslexic', 'Lexend', 'Verdana', sans-serif !important;
  letter-spacing: 0.05em !important;
  word-spacing: 0.16em !important;
}

:root[data-dyslexia='true'] .odv-root .odv-paragraph,
:root[data-dyslexia='true'] .odv-root .odv-list li {
  line-height: 1.8 !important;
  text-align: left !important;
}

:root[data-dyslexia='true'] .odv-root .odv-paragraph {
  margin-bottom: 0.85em !important;
}

:root[data-dyslexia='true'] .odv-root .odv-math,
:root[data-dyslexia='true'] .odv-root .odv-math *,
:root[data-dyslexia='true'] .odv-root math,
:root[data-dyslexia='true'] .odv-root math *,
:root[data-dyslexia='true'] .odv-root code,
:root[data-dyslexia='true'] .odv-root pre {
  font-family: revert !important;
  letter-spacing: normal !important;
  word-spacing: normal !important;
}

:root[data-dyslexia='true']:not([data-theme='dark']):not([data-contrast='high']) .odv-root {
  --odv-page-bg: #faf4e6;
}

:root[data-dyslexia='true'] .odv-root .odv-pdf-span,
:root[data-dyslexia='true'] .odv-root .odv-pdf-reflow-page,
.odv-root[data-dyslexia='true'] .odv-pdf-span,
.odv-root[data-dyslexia='true'] .odv-pdf-reflow-page {
  font-family: 'OpenDyslexic', 'Lexend', 'Verdana', sans-serif !important;
  letter-spacing: 0.05em !important;
  word-spacing: 0.16em !important;
}
`;

const PDF_RULES = `
.odv-pdf-page {
  position: relative;
  overflow: hidden;
  background: var(--odv-page-bg);
  color: var(--odv-text-color);
  box-shadow: var(--odv-shadow);
  isolation: isolate;
}

.odv-pdf-svg {
  position: absolute;
  left: 0;
  top: 0;
  display: block;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
  z-index: 0;
}

.odv-pdf-image {
  position: absolute;
  display: block;
  z-index: 1;
  max-width: none;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}

.odv-pdf-annots {
  position: absolute;
  inset: 0;
  z-index: 2;
}

.odv-pdf-form-layer {
  position: absolute;
  inset: 0;
  z-index: 4;
  pointer-events: none;
}

.odv-pdf-text-layer {
  position: absolute;
  inset: 0;
  z-index: 3;
  overflow: hidden;
  cursor: text;
}

.odv-pdf-end-of-content {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: -1;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}

.odv-pdf-text-layer.odv-pdf-selecting .odv-pdf-end-of-content {
  top: 0;
  pointer-events: auto;
  user-select: text;
  -webkit-user-select: text;
}

.odv-pdf-rotated-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.odv-pdf-span {
  position: absolute;
  display: inline-block;
  white-space: pre;
  line-height: 1;
  transform-origin: 0.04em 1.045em;
  user-select: text;
  -webkit-user-select: text;
  padding: 0.2em 0.04em;
  margin: -0.2em -0.04em;
  cursor: text;
}

.odv-pdf-span::selection {
  background: rgba(37, 99, 235, 0.28);
}

[data-theme='dark'] .odv-pdf-span::selection {
  background: rgba(96, 165, 250, 0.36);
}

.odv-pdf-span-rotated {
  pointer-events: auto;
}

.odv-pdf-annot {
  position: absolute;
  box-sizing: border-box;
}

.odv-pdf-annot-link {
  display: block;
  background: transparent;
  user-select: none;
  -webkit-user-select: none;
  -webkit-user-drag: none;
}

.odv-pdf-annot-link:hover,
.odv-pdf-annot-link:focus-visible {
  outline: 1px solid color-mix(in srgb, var(--odv-fn-color, #1a56db) 55%, transparent);
  background: color-mix(in srgb, var(--odv-fn-color, #1a56db) 8%, transparent);
}

.odv-pdf-annot-widget {
  display: flex;
  align-items: center;
  overflow: hidden;
  font-size: 9pt;
  padding: 0 2pt;
  border: none;
  background: transparent;
}

.odv-pdf-annot-checkbox {
  justify-content: center;
  padding: 0;
  font-size: 8pt;
  line-height: 1;
}

.odv-pdf-annot-multiline {
  display: block;
  padding: 2pt;
  white-space: pre-wrap;
  line-height: 1.25;
  overflow-wrap: break-word;
}

.odv-pdf-annot-comb {
  display: grid;
  padding: 0;
}

.odv-pdf-comb-cell {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  overflow: hidden;
}

.odv-pdf-field-control {
  pointer-events: auto;
  color: #111827;
  font-family: 'Arimo', 'Liberation Sans', Helvetica, Arial, sans-serif;
  border-radius: 1pt;
  outline: none;
  transition: background-color 100ms ease, box-shadow 100ms ease;
}

.odv-pdf-field-control:hover {
  background: rgba(26, 115, 232, 0.08);
}

.odv-pdf-field-control:focus,
.odv-pdf-field-control:focus-visible,
.odv-pdf-field-control:focus-within {
  background: rgba(26, 115, 232, 0.06);
  box-shadow: inset 0 0 0 1.25pt rgba(26, 115, 232, 0.85);
}

.odv-pdf-field-input,
.odv-pdf-field-textarea,
.odv-pdf-field-select {
  margin: 0;
  appearance: none;
  -webkit-appearance: none;
  line-height: 1.2;
}

.odv-pdf-field-textarea {
  resize: none;
}

.odv-pdf-annot-checkbox.odv-pdf-field-control {
  cursor: pointer;
  margin: 0;
  font-weight: 700;
}

.odv-pdf-comb-input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: transparent;
  caret-color: #1a73e8;
  outline: none;
  font: inherit;
  opacity: 0;
  cursor: text;
}

.odv-pdf-annot-highlight {
  background: color-mix(in srgb, #eab308 28%, transparent);
  pointer-events: none;
}

.odv-pdf-annot-note {
  border: 1pt dashed var(--odv-border-color);
  background: color-mix(in srgb, var(--odv-fn-color, #1a56db) 10%, transparent);
  pointer-events: none;
}

.odv-pdf-empty {
  margin: 2rem auto;
  max-width: 32rem;
  text-align: center;
  color: var(--odv-text-color);
  opacity: 0.8;
}

.odv-pdf-reflow-page {
  max-width: 48rem;
  margin: 0 auto 1.5rem;
}

/* Inferred figure landmark (Pages mode): zero painted ink and no pointer capture, so the
   rendered page pixels stay identical to the unannotated layout. */
.odv-pdf-inferred-figure {
  position: absolute;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}

/* Standard screen-reader-only text: laid out for AT, clipped away for sighted readers. */
.odv-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  border: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

/* Inferred figure caption (Reader mode): a calm, bordered note instead of a raw graphic. */
.odv-pdf-reflow-figure {
  margin: 1rem 0;
  padding: 0.5rem 0.75rem;
  border-inline-start: 3px solid var(--odv-border-color);
  background: var(--odv-surface-bg);
  color: var(--odv-text-color);
  font-size: 0.95em;
}

.odv-pdf-reflow-figure figcaption {
  margin: 0;
  line-height: 1.45;
}

/* Inferred code block (Reader mode): monospace, whitespace preserved, wraps instead of overflowing. */
.odv-code-block {
  margin: 1rem 0;
  padding: 0.75rem 1rem;
  border: 1px solid var(--odv-border-color);
  border-radius: 6px;
  background: var(--odv-surface-bg);
  color: var(--odv-text-color);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace;
  font-size: 0.875em;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow-x: auto;
}

.odv-code-block code {
  font: inherit;
  white-space: inherit;
}

.odv-root[data-theme='dark'] .odv-pdf-page,
.odv-root[data-theme='high-contrast'] .odv-pdf-page,
.odv-root[data-theme='high-contrast-dark'] .odv-pdf-page {
  background: var(--odv-page-bg);
  color: var(--odv-text-color);
}

.odv-root[data-theme='dark'] .odv-pdf-annot-highlight,
.odv-root[data-theme='high-contrast'] .odv-pdf-annot-highlight,
.odv-root[data-theme='high-contrast-dark'] .odv-pdf-annot-highlight {
  background: oklch(0.45 0.095 85 / 0.44);
}

.odv-root[data-theme='dark'] .odv-pdf-span,
.odv-root[data-theme='high-contrast'] .odv-pdf-span,
.odv-root[data-theme='high-contrast-dark'] .odv-pdf-span {
  color: var(--odv-text-color);
}

.odv-root[data-theme='high-contrast'] .odv-pdf-annot-link:hover,
.odv-root[data-theme='high-contrast-dark'] .odv-pdf-annot-link:hover,
.odv-root[data-theme='high-contrast'] .odv-pdf-annot-link:focus-visible,
.odv-root[data-theme='high-contrast-dark'] .odv-pdf-annot-link:focus-visible {
  outline: 2px solid #ffffff;
  background: transparent;
}

.odv-root[data-theme='high-contrast-light'] .odv-pdf-annot-link:hover,
.odv-root[data-theme='high-contrast-light'] .odv-pdf-annot-link:focus-visible {
  outline: 2px solid #000000;
  background: transparent;
}
`;

/**
 * Scoped base stylesheet for Office Document Viewer rendering.
 */
export function getBaseStylesheet(theme: OdvTheme = 'light'): string {
  const vars = THEME_VARS[theme];
  const darkThemeExtras =
    theme === 'dark'
      ? `
.odv-root a {
  color: #8ab4f8;
}

.odv-root a:visited {
  color: #c4a7f5;
}

.odv-comment-anchor {
  background-color: rgba(217, 155, 38, 0.28);
  color: var(--odv-text-color);
  border-bottom-color: #eab308;
}

.odv-comment-ref {
  color: #fef3c7;
  background: #78350f;
  border-color: #d97706;
}

.odv-comment-ref:hover,
.odv-comment-ref:focus-visible {
  background: #92400e;
  outline-color: #fbbf24;
}

.odv-ins {
  background-color: rgba(34, 197, 94, 0.22);
  text-decoration-color: #4ade80;
  color: #dcfce7;
}

.odv-del {
  background-color: rgba(239, 68, 68, 0.24);
  color: #fecaca;
}

.odv-tr-ins > td,
.odv-tr-ins > th {
  background-color: rgba(34, 197, 94, 0.22);
  color: #dcfce7;
}

.odv-tr-del > td,
.odv-tr-del > th {
  background-color: rgba(239, 68, 68, 0.24);
  color: #fecaca;
  text-decoration: line-through;
}
`
      : '';
  const highContrastLightExtras =
    theme === 'high-contrast-light'
      ? `
.odv-root a {
  color: #0000b3;
  text-decoration: underline;
}

.odv-comment-anchor {
  background-color: transparent;
  color: #000000;
  border-bottom: 2px solid #000000;
  outline: 1px solid #000000;
  outline-offset: 1px;
}

.odv-comment-ref {
  color: #000000;
  background: #ffffff;
  border: 2px solid #000000;
}

.odv-comment-ref:hover,
.odv-comment-ref:focus-visible {
  background: #f4f4f4;
  outline: 2px solid #000000;
  outline-offset: 1px;
}

.odv-ins {
  background-color: transparent;
  color: #000000;
  text-decoration: underline;
  text-decoration-color: #000000;
  border: 1px solid #000000;
}

.odv-del {
  background-color: transparent;
  color: #000000;
  text-decoration: line-through;
  text-decoration-color: #000000;
  border: 1px solid #000000;
}

.odv-tr-ins > td,
.odv-tr-ins > th {
  background-color: transparent;
  color: #000000;
  text-decoration: underline;
  text-decoration-color: #000000;
}

.odv-tr-del > td,
.odv-tr-del > th {
  background-color: transparent;
  color: #000000;
  text-decoration: line-through;
  text-decoration-color: #000000;
}
`
      : '';
  const highContrastDarkExtras =
    theme === 'high-contrast-dark' || theme === 'high-contrast'
      ? `
.odv-root a {
  color: #7cc4ff;
  text-decoration: underline;
}

.odv-comment-anchor {
  background-color: transparent;
  color: #ffffff;
  border-bottom: 2px solid #ffffff;
  outline: 1px solid #ffeb3b;
  outline-offset: 1px;
}

.odv-comment-ref {
  color: #ffffff;
  background: #000000;
  border: 2px solid #ffffff;
}

.odv-comment-ref:hover,
.odv-comment-ref:focus-visible {
  background: #000000;
  outline: 2px solid #ffeb3b;
  outline-offset: 1px;
}

.odv-ins {
  background-color: transparent;
  color: #ffffff;
  text-decoration: underline;
  text-decoration-color: #ffeb3b;
  border: 1px solid #ffeb3b;
}

.odv-del {
  background-color: transparent;
  color: #ffffff;
  text-decoration: line-through;
  text-decoration-color: #ffeb3b;
  border: 1px solid #ffffff;
}

.odv-tr-ins > td,
.odv-tr-ins > th {
  background-color: transparent;
  color: #ffffff;
  text-decoration: underline;
  text-decoration-color: #ffeb3b;
}

.odv-tr-del > td,
.odv-tr-del > th {
  background-color: transparent;
  color: #ffffff;
  text-decoration: line-through;
  text-decoration-color: #ffeb3b;
}
`
      : '';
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
}

.odv-table {
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
  border-collapse: collapse;
  margin: 0.5rem 0;
  overflow-wrap: break-word;
  break-inside: avoid;
  -webkit-column-break-inside: avoid;
  user-select: text;
  -webkit-user-select: text;
}

.odv-mode-paginated .odv-columns .odv-table[data-fixed-width],
.odv-mode-page-sheet .odv-columns .odv-table[data-fixed-width] {
  max-width: 100%;
}

.odv-table th,
.odv-table td {
  vertical-align: top;
  overflow-wrap: break-word;
  word-break: break-word;
}

.odv-table th .odv-paragraph,
.odv-table td .odv-paragraph {
  text-align-last: start;
  overflow-wrap: break-word;
}

.odv-table th .odv-paragraph[style*='text-align: center'],
.odv-table td .odv-paragraph[style*='text-align: center'],
.odv-table th .odv-paragraph[style*='text-align: right'],
.odv-table td .odv-paragraph[style*='text-align: right'],
.odv-table th .odv-paragraph[style*='text-align: end'],
.odv-table td .odv-paragraph[style*='text-align: end'] {
  text-align-last: auto;
}

.odv-table .odv-table {
  margin: 0.25rem 0;
  width: 100%;
  max-width: 100%;
}

.odv-mode-paginated .odv-table[data-fixed-width],
.odv-mode-page-sheet .odv-table[data-fixed-width] {
  max-width: none;
}

.odv-list {
  margin: 0.25rem 0;
  padding-left: 1.5rem;
  user-select: text;
  -webkit-user-select: text;
}

.odv-list li {
  margin: 0.125rem 0;
}

/* ECMA-376 §17.9 / ODF 1.3 §5.3: list item vertical spacing comes strictly from paragraph
 * space-before/space-after (not synthetic HTML ul/ol/li margins) in fixed page layouts. */
.odv-mode-paginated .odv-list,
.odv-mode-page-sheet .odv-list,
.odv-mode-paginated .odv-list li,
.odv-mode-page-sheet .odv-list li {
  margin: 0;
}

.odv-list-custom {
  list-style: none;
  padding-left: 0;
}

.odv-list-row {
  display: flex;
  align-items: baseline;
  gap: 0.35em;
  column-gap: 0.35em;
}

.odv-list-marker {
  flex: 0 0 auto;
  flex-shrink: 0;
  user-select: none;
  -webkit-user-select: none;
  color: var(--odv-marker-color, inherit);
  font-family: var(--odv-marker-font, inherit);
  font-size: var(--odv-marker-size, inherit);
  font-weight: var(--odv-marker-weight, inherit);
  font-style: var(--odv-marker-style, inherit);
  padding-inline-end: 0.1em;
}

.odv-list:not(.odv-list-custom) > li::marker {
  color: var(--odv-marker-color, currentColor);
  font-family: var(--odv-marker-font, inherit);
  font-size: var(--odv-marker-size, inherit);
  font-weight: var(--odv-marker-weight, inherit);
  font-style: var(--odv-marker-style, inherit);
}

.odv-list-content {
  flex: 1 1 auto;
  min-width: 0;
}

.odv-image {
  max-width: 100%;
  height: auto;
  vertical-align: middle;
}

.odv-mode-paginated .odv-image[style*='width:'],
.odv-mode-page-sheet .odv-image[style*='width:'],
.odv-mode-paginated .odv-image-crop[style*='width:'],
.odv-mode-page-sheet .odv-image-crop[style*='width:'] {
  max-width: none;
}

.odv-image-crop > .odv-image {
  display: block;
  max-width: none;
}

/* ECMA-376 §17.3.1.24 w:pBdr: Word and LibreOffice draw paragraph borders outside the text column (w:space + line width). */
.odv-root[data-format='docx'] [style*='--odv-bdr-out-l'] {
  margin-left: calc(-1 * var(--odv-bdr-out-l, 0pt));
}

.odv-root[data-format='docx'] [style*='--odv-bdr-out-r'] {
  margin-right: calc(-1 * var(--odv-bdr-out-r, 0pt));
}

/* ECMA-376 §20.4.2.3 wp:anchor + §20.4.2.15 wp:wrapNone: decorative shapes and watermarks are painted against the
   page box and never take part in line layout, selection or hit-testing. */
.odv-anchored {
  max-width: none;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}

.odv-image-placeholder {
  display: inline-block;
  background: var(--odv-surface-bg);
  border: 1px dashed var(--odv-border-color);
  color: var(--odv-text-color);
  font-size: 0.75rem;
  text-align: center;
  vertical-align: middle;
}

.odv-fnref {
  font-size: 0.68em;
  vertical-align: super;
  line-height: 0;
  font-weight: 500;
  text-decoration: none;
  color: var(--odv-fn-color, #1a56db);
  padding: 0;
  padding-inline-start: 0.08em;
  border-radius: 3px;
  transition: background-color 120ms ease;
}

.odv-fnref.odv-endnote-ref {
  padding: 0;
  margin: 0;
}

.odv-fnref:hover,
.odv-fnref:focus-visible {
  background-color: color-mix(in srgb, var(--odv-fn-color, #1a56db) 14%, transparent);
}

.odv-fnref-empty {
  display: none;
}

.odv-fnref-dangling {
  opacity: 0.65;
}

.odv-ruby rt {
  font-size: 0.65em;
}

.odv-footnotes,
.odv-endnotes {
  margin-top: 2rem;
  padding-top: 1rem;
  border-top: 1px solid var(--odv-border-color);
  font-size: 0.9em;
  overflow-wrap: break-word;
}

.odv-mode-page-sheet .odv-footnotes:not(.odv-page-footnotes),
.odv-mode-page-sheet .odv-endnotes,
.odv-mode-page-sheet .odv-comments,
.odv-mode-paginated .odv-footnotes:not(.odv-page-footnotes),
.odv-mode-paginated .odv-endnotes,
.odv-mode-paginated .odv-comments {
  width: 100%;
  max-width: 595pt;
  box-sizing: border-box;
  overflow-wrap: break-word;
}

.odv-page .odv-endnotes {
  max-width: none;
}

.odv-footnotes ol,
.odv-endnotes ol {
  list-style: none;
  margin: 0;
  padding: 0;
}

.odv-footnotes:not(.odv-page-footnotes) li,
.odv-endnotes li {
  display: block;
  margin: 0 0 0.65rem;
  padding: 0.15rem 0.25rem;
  border-radius: 4px;
  transition: background-color 200ms ease;
}

.odv-endnotes li {
  margin: 0;
  padding: 0;
}

/* §17.11: inter-note gap comes from each note paragraph's w:spacing, not synthetic list margins (reflow mode). */
.odv-mode-reflow .odv-footnotes li,
.odv-mode-reflow .odv-endnotes li {
  margin: 0;
  padding: 0;
}

.odv-footnotes li:target,
.odv-endnotes li:target {
  background: color-mix(in srgb, var(--odv-fn-color, #1a56db) 10%, transparent);
}

.odv-footnotes:not(.odv-page-footnotes) .odv-paragraph,
.odv-endnotes .odv-paragraph {
  line-height: 1.48 !important;
}

.odv-mode-reflow .odv-footnotes .odv-paragraph,
.odv-mode-reflow .odv-endnotes .odv-paragraph {
  padding-left: 0 !important;
  padding-right: 0 !important;
  text-indent: 0 !important;
}

.odv-page-footnotes {
  position: relative;
  margin-top: auto;
  width: 100%;
  max-width: none;
  padding-top: 0;
  border-top: none;
  font-size: inherit;
  line-height: inherit;
}

/* ECMA-376 Part 1 §17.11.6 w:separator: short solid black rule (~2in), not a faded gray hairline. */
.odv-page-footnotes::before {
  content: '';
  display: block;
  width: min(144pt, 36%);
  height: 0;
  border-top: 0.5pt solid currentColor;
  opacity: 1;
  margin-top: 6pt;
  margin-bottom: 3pt;
  margin-inline-end: auto;
}

/* ODF 1.3 §20.20 style:footnote-sep: Writer default is a short left-aligned solid rule (~25% rel-width). */
.odv-root[data-format='odt'] .odv-page-footnotes::before {
  width: min(144pt, 25%);
  border-top-width: 0.5pt;
  opacity: 1;
  margin-top: 2.85pt;
  margin-bottom: 2.85pt;
}

.odv-root[data-format='odt'] .odv-fn-marker,
.odv-root[data-format='odt'] .odv-fnref {
  color: inherit;
}

.odv-root[data-format='odt'] .odv-page-footnotes .odv-fn-marker {
  font-size: inherit;
  top: 0;
  vertical-align: baseline;
  font-weight: inherit;
  margin-inline-end: 0.4em;
}

.odv-page-footnotes-continued::before {
  width: 100%;
}

.odv-page-footnotes-beneath {
  margin-top: 10pt;
}

.odv-page-footnotes ol {
  list-style: none;
  margin: 0;
  padding: 0;
}

.odv-page-footnotes li {
  display: block;
  margin: 0;
  padding: 0;
}

.odv-fn-marker {
  display: inline;
  font-size: 0.65em;
  position: relative;
  top: -0.35em;
  vertical-align: baseline;
  line-height: 0;
  margin-inline-end: 0.25em;
  color: var(--odv-fn-color, #1a56db);
  text-decoration: none;
  font-weight: 500;
  padding: 0 0.1em;
  border-radius: 3px;
  transition: background-color 120ms ease;
}

.odv-fn-marker:hover,
.odv-fn-marker:focus-visible {
  background-color: color-mix(in srgb, var(--odv-fn-color, #1a56db) 14%, transparent);
  text-decoration: underline;
}

/* Paginated/print layout matches Word and LibreOffice: note markers are body colour, not link blue. */
.odv-mode-paginated .odv-fnref,
.odv-mode-page-sheet .odv-fnref,
.odv-mode-paginated .odv-fn-marker,
.odv-mode-page-sheet .odv-fn-marker {
  color: inherit;
}

.odv-page-footnotes .odv-fn-body {
  display: block;
  width: 100%;
  min-width: 0;
}

.odv-fn-body > .odv-paragraph:first-child {
  margin-top: 0;
}

.odv-fn-body > .odv-paragraph + .odv-paragraph {
  margin-top: 3pt;
}

/* §17.11: paginated inter-note gap comes from each note's w:spacing / fo:margin, not a synthetic list gap. */
.odv-page-footnotes .odv-fn-body > .odv-paragraph + .odv-paragraph {
  margin-top: 0;
}

.odv-fn-body .odv-table {
  font-size: 0.92em;
  margin: 3pt 0;
}

.odv-fn-backref {
  font-variant-emoji: text;
}

a.odv-fn-backref:not(.odv-fn-marker) {
  font-size: 0.8em;
  opacity: 0.55;
  text-decoration: none;
  margin-inline-start: 0.25em;
}

a.odv-fn-backref:not(.odv-fn-marker):hover,
a.odv-fn-backref:not(.odv-fn-marker):focus-visible {
  opacity: 1;
}

.odv-notes-heading {
  font-size: 0.8em;
  font-weight: 600;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--odv-text-color);
  opacity: 0.72;
  margin: 0 0 0.75rem;
}

.odv-chart {
  display: block;
  margin: 0.75rem auto;
  max-width: 100%;
}

/* ECMA-376 §20.4.2.7 wp:extent: paginated / page-sheet layouts honor inline drawing size (reflow keeps max-width: 100%). */
.odv-mode-paginated .odv-chart[data-wp-extent],
.odv-mode-page-sheet .odv-chart[data-wp-extent] {
  display: inline-block;
  vertical-align: bottom;
  margin: 0;
  max-width: none;
}

.odv-mode-paginated .odv-chart[data-wp-extent] .odv-chart-svg,
.odv-mode-page-sheet .odv-chart[data-wp-extent] .odv-chart-svg {
  display: block;
  max-width: none;
  height: 100%;
  margin: 0;
}

.odv-chart[data-ooxml-frame='true'] .odv-chart-svg {
  background: transparent;
  border: none;
  border-radius: 0;
}

.odv-chart-svg {
  display: block;
  max-width: 100%;
  height: auto;
  margin: 0 auto;
  background: var(--odv-page-bg);
  border: 1px solid var(--odv-border-color);
  border-radius: 6px;
}

.odv-slide .odv-chart {
  margin: 0;
  width: 100%;
  height: 100%;
}

.odv-slide .odv-chart-svg {
  width: 100%;
  height: 100%;
  margin: 0;
  background: transparent;
  border: 0;
  border-radius: 0;
}

.odv-column-break {
  display: block;
  height: 0;
  break-after: column;
  -webkit-column-break-after: always;
  user-select: none;
  -webkit-user-select: none;
}

@supports not (writing-mode: sideways-lr) {
  .odv-cell-btlr {
    writing-mode: vertical-rl !important;
  }
}

.odv-page-break {
  break-after: page;
  page-break-after: always;
  height: 0;
  margin: 0;
  border: 0;
  user-select: none;
  -webkit-user-select: none;
}

.odv-page-footer-label {
  user-select: none;
  -webkit-user-select: none;
}

.odv-slide-stage {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2rem;
  padding: 1.5rem;
  background: var(--odv-surface-bg);
}

.odv-slide-frame {
  position: relative;
  width: max-content;
  max-width: none;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.5rem;
}

.odv-slide-number {
  align-self: flex-end;
  font-size: 0.75rem;
  color: var(--odv-text-color);
  opacity: 0.65;
  user-select: none;
  -webkit-user-select: none;
  line-height: 1;
}

.odv-slide {
  position: relative;
  flex-shrink: 0;
  max-width: none;
  background: var(--odv-page-bg);
  box-shadow: var(--odv-shadow);
  overflow: hidden;
  user-select: text;
  -webkit-user-select: text;
}

.odv-slide-element {
  position: absolute;
  overflow: hidden;
  user-select: text;
  -webkit-user-select: text;
}

.odv-slide-el {
  min-height: 0;
}

.odv-slide-element > .odv-paragraph,
.odv-slide-element > ul,
.odv-slide-element > ol,
.odv-slide-el > .odv-paragraph,
.odv-slide-el > ul,
.odv-slide-el > ol {
  margin-top: 0;
  margin-bottom: 0;
}

.odv-slide-element table.odv-table,
.odv-slide-el table.odv-table {
  margin: 0;
  height: 100%;
  width: 100%;
}

.odv-slide-shape {
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}

.odv-image-block {
  display: block;
  margin-top: 0.5rem;
  margin-bottom: 0.5rem;
}

.odv-image-align-center {
  margin-left: auto;
  margin-right: auto;
}

.odv-image-align-right {
  margin-left: auto;
  margin-right: 0;
}

.odv-image-float-left {
  float: left;
  margin: 0.25rem 1rem 0.5rem 0;
}

.odv-mode-paginated .odv-section-body .odv-image-float-left,
.odv-mode-paginated .odv-section-body .odv-image-float-right {
  break-inside: avoid;
  page-break-inside: avoid;
  -webkit-column-break-inside: avoid;
}

.odv-image-float-right {
  float: right;
  margin: 0.25rem 0 0.5rem 1rem;
}

/* ODF 1.3 §20.298 style:horizontal-pos=center: keep the frame in the line and centre the box. */
.odv-image-float-center {
  float: none;
  display: inline-block;
  vertical-align: middle;
  margin: 0 0.15em;
}

.odv-image-tight {
  shape-outside: margin-box;
}

.odv-textbox {
  display: block;
  box-sizing: border-box;
  margin: 0.75rem 0;
  color: var(--odv-text-color);
  overflow: auto;
}

.odv-textbox > .odv-paragraph:first-child {
  margin-top: 0;
}

.odv-textbox > .odv-paragraph:last-child {
  margin-bottom: 0;
}

.odv-drop-cap-group {
  break-inside: avoid;
  display: flow-root;
}

.odv-drop-cap-frame {
  float: left;
  margin: 0 3.5pt 0 0 !important;
  padding: 0;
  line-height: 0.78 !important;
}

.odv-drop-cap-frame > span {
  position: static !important;
  vertical-align: top !important;
}

.odv-drop-cap::first-letter {
  float: left;
  font-size: 3.1em;
  line-height: 0.85;
  padding-right: 0.14em;
  font-weight: 600;
}

.odv-link {
  overflow-wrap: anywhere;
  white-space: break-spaces;
}

.odv-root a.odv-link,
.odv-root a.odv-link-tab-leader {
  color: var(--odv-fn-color, #1a56db);
  text-decoration: underline;
  white-space: break-spaces;
}

.odv-root a.odv-link.odv-link-custom-ink,
.odv-root a.odv-link-tab-leader.odv-link-custom-ink {
  color: inherit;
}

.odv-root a.odv-link.odv-link-no-underline,
.odv-root a.odv-link-tab-leader.odv-link-no-underline {
  text-decoration: none;
}


.odv-math {
  display: inline-block;
  vertical-align: middle;
  text-indent: 0;
}

.odv-math-block {
  display: block;
  text-align: center;
  text-indent: 0;
  margin: 0.75em 0;
}

.odv-math-left {
  text-align: left;
}

.odv-math-right {
  text-align: right;
}

.odv-math-center {
  text-align: center;
}

.odv-math-box {
  display: inline-block;
  border: 1px solid currentColor;
  padding: 0.12em 0.28em;
  border-radius: 1px;
}
.odv-math-box-notop {
  border-top: none;
}
.odv-math-box-nobot {
  border-bottom: none;
}
.odv-math-box-noleft {
  border-left: none;
}
.odv-math-box-noright {
  border-right: none;
}

.odv-ins {
  background-color: rgba(22, 163, 74, 0.14);
  text-decoration: underline solid #15803d;
}

.odv-del {
  background-color: rgba(220, 38, 38, 0.14);
  color: #b91c1c;
  text-decoration: line-through;
}

.odv-tr-ins > td,
.odv-tr-ins > th {
  background-color: rgba(22, 163, 74, 0.14);
  text-decoration: underline solid #15803d;
}

.odv-tr-del > td,
.odv-tr-del > th {
  background-color: rgba(220, 38, 38, 0.14);
  color: #b91c1c;
  text-decoration: line-through;
}

.odv-slide-speaker-notes {
  width: 100%;
  max-width: 100%;
  font-size: 0.85rem;
  color: var(--odv-text-color);
  opacity: 0.9;
  border: 1px solid var(--odv-border-color);
  border-radius: 0.25rem;
  padding: 0.25rem 0.5rem;
  background: var(--odv-page-bg);
  user-select: text;
  -webkit-user-select: text;
}

.odv-slide-speaker-notes summary {
  cursor: pointer;
  font-weight: 600;
  user-select: none;
  -webkit-user-select: none;
}

.odv-slide-speaker-notes[open] summary {
  margin-bottom: 0.35rem;
}

.odv-slide-comments {
  width: 100%;
  max-width: 100%;
  font-size: 0.85rem;
  color: var(--odv-text-color);
  border: 1px solid var(--odv-border-color);
  border-radius: 0.25rem;
  padding: 0.35rem 0.6rem;
  background: var(--odv-page-bg);
  user-select: text;
  -webkit-user-select: text;
}

.odv-slide-comments-title {
  margin: 0 0 0.25rem 0;
  font-size: 0.8rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  opacity: 0.8;
}

.odv-slide-comments-list {
  margin: 0;
  padding-left: 1.25rem;
}

.odv-slide-comment {
  margin: 0.15rem 0;
  line-height: 1.35;
}

.odv-slide-comment-date {
  font-size: 0.75rem;
  opacity: 0.7;
}

.odv-inline-tab {
  display: inline-block;
  width: var(--odv-tab-size, 36pt);
}

.odv-paragraph.odv-has-tab-leader {
  display: flex;
  align-items: flex-end;
  text-indent: 0;
}

.odv-root a.odv-link-tab-leader {
  display: flex;
  flex: 1 1 auto;
  width: 100%;
  align-items: flex-end;
  text-decoration: none;
  text-indent: 0;
}

@supports (align-items: last baseline) {
  .odv-paragraph.odv-has-tab-leader,
  .odv-root a.odv-link-tab-leader {
    align-items: last baseline;
  }
}

.odv-paragraph.odv-has-tab-leader > *,
.odv-root a.odv-link-tab-leader > * {
  text-indent: 0;
}

.odv-tab-hanging-prefix {
  flex: 0 0 auto;
  box-sizing: border-box;
  padding-right: 4pt;
  white-space: nowrap;
  align-self: flex-start;
}

.odv-tab-spacer-lead {
  flex: 0 0 auto;
  white-space: nowrap;
  text-align: left;
  align-self: flex-start;
  padding-right: 8pt;
}

.odv-tab-leader-text {
  flex: 0 1 auto;
  min-width: 0;
}

.odv-tab-leader-tail {
  flex: 0 0 auto;
  white-space: nowrap;
}

.odv-inline-tab.odv-tab-leader-dot,
.odv-inline-tab.odv-tab-leader-hyphen,
.odv-inline-tab.odv-tab-leader-underscore {
  display: inline-block;
  flex: 1 0 1.25em;
  min-width: 1.5em;
  margin: 0 0.25em;
  align-self: flex-end;
  width: auto;
  height: 0;
  vertical-align: baseline;
}

.odv-has-tab-leader .odv-tab-hanging-prefix + .odv-tab-leader-text + .odv-inline-tab.odv-tab-leader-dot,
.odv-has-tab-leader .odv-tab-hanging-prefix + .odv-tab-leader-text + .odv-inline-tab.odv-tab-leader-hyphen,
.odv-has-tab-leader .odv-tab-hanging-prefix + .odv-tab-leader-text + .odv-inline-tab.odv-tab-leader-underscore,
.odv-link-tab-leader .odv-tab-hanging-prefix + .odv-tab-leader-text + .odv-inline-tab.odv-tab-leader-dot,
.odv-link-tab-leader .odv-tab-hanging-prefix + .odv-tab-leader-text + .odv-inline-tab.odv-tab-leader-hyphen,
.odv-link-tab-leader .odv-tab-hanging-prefix + .odv-tab-leader-text + .odv-inline-tab.odv-tab-leader-underscore {
  flex: 1 0 1.25em;
  align-self: flex-end;
}

.odv-inline-tab.odv-tab-leader-dot {
  border-bottom: 1pt dotted currentColor;
}

.odv-inline-tab.odv-tab-leader-hyphen {
  border-bottom: 1pt dashed currentColor;
}

.odv-inline-tab.odv-tab-leader-underscore {
  border-bottom: 1pt solid currentColor;
}

.odv-inline-tab.odv-tab-spacer {
  display: inline-block;
  flex: 1 1 1em;
  min-width: 0.75em;
  width: auto;
  height: 0;
  vertical-align: baseline;
}

.odv-line-numbered {
  position: relative;
}

.odv-line-numbered::before {
  content: attr(data-line-number);
  position: absolute;
  left: -30pt;
  top: 0;
  width: 22pt;
  text-align: right;
  font-size: 8.5pt;
  font-weight: 400;
  font-style: normal;
  font-variant-numeric: tabular-nums;
  text-indent: 0;
  line-height: inherit;
  color: var(--odv-muted-color);
  user-select: none;
  pointer-events: none;
}

.odv-cell-hide-mark {
  line-height: 1;
}

.odv-comments {
  margin-top: 2rem;
  padding: 1rem 1.1rem;
  border: 1px solid var(--odv-border-color);
  border-radius: 0.35rem;
  background: var(--odv-page-bg);
  box-shadow: var(--odv-shadow);
  font-size: 0.9em;
}

.odv-comments h2 {
  font-size: 0.85em;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  opacity: 0.72;
  margin: 0 0 0.75rem;
}

.odv-comments ol {
  padding-left: 1.5rem;
  margin: 0;
}

.odv-comments li {
  margin: 0.5rem 0;
}

.odv-comments li p {
  margin: 0.25rem 0 0;
}

.odv-comment-replies {
  list-style: none;
  margin: 0.4rem 0 0 0.75rem;
  padding-left: 0.75rem;
  border-left: 2px solid var(--odv-border-color);
}

.odv-comment-resolved {
  display: inline-block;
  margin-left: 0.35em;
  padding: 0 0.45em;
  font-size: 0.72em;
  font-weight: 600;
  border-radius: 999px;
  border: 1px solid var(--odv-border-color);
  opacity: 0.85;
}

.odv-comment-anchor {
  background-color: #fef3c7;
  color: #111827;
  border-bottom: 1.5px solid #d97706;
  border-radius: 2px;
  padding: 0 1px;
}

.odv-comment-ref-wrap {
  user-select: none;
  -webkit-user-select: none;
}

.odv-comment-ref {
  display: inline-block;
  margin-left: 0.15em;
  padding: 0 0.35em;
  font-size: 0.65em;
  font-weight: 600;
  line-height: 1.4;
  text-decoration: none;
  color: #92400e;
  background: #fde68a;
  border: 1px solid #d97706;
  border-radius: 999px;
  vertical-align: super;
}

.odv-comment-ref:hover,
.odv-comment-ref:focus-visible {
  background: #fcd34d;
  outline: 2px solid #d97706;
  outline-offset: 1px;
}

.odv-comment-back {
  margin-right: 0.25em;
  font-size: 0.85em;
  text-decoration: none;
  color: inherit;
  opacity: 0.75;
}

.odv-comment-back:hover,
.odv-comment-back:focus-visible {
  opacity: 1;
  text-decoration: underline;
}
${darkThemeExtras}${highContrastLightExtras}${highContrastDarkExtras}
${PDF_RULES}
${DYSLEXIA_RULES}
.odv-mode-reflow img,
.odv-mode-reflow svg {
  max-width: 100%;
  height: auto;
}


.odv-mode-reflow .odv-frame {
  max-width: 100% !important;
  box-sizing: border-box;
}

.odv-mode-reflow .odv-math-display,
.odv-mode-reflow .odv-math-block {
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  padding-block: 0.2em;
}

.odv-mode-reflow math[display='block'] {
  max-width: 100%;
  overflow: visible;
}

/* ECMA-376 Part 1 §17.3.1.33: omitted w:spacing/@w:line in WordprocessingML defaults to single-line auto spacing. */
.odv-root[data-format='docx'] .odv-page {
  line-height: 1.15;
}

/* ODF 1.3 §20.204 fo:line-height=normal / Writer default 115%: page layout uses the font's
   single-spacing factor, not the viewer's reflow 1.5 reading lead. */
.odv-root[data-format='odt'] .odv-page {
  line-height: 1.15;
}

/* OOXML/ODF list items are paragraphs whose vertical spacing comes strictly from w:spacing / w:contextualSpacing. */
.odv-page .odv-list,
.odv-page .odv-list li {
  margin: 0;
}

/* When .odv-list-marker carries an explicit OOXML hanging-indent min-width, omit extra flex gap so text aligns at exact indentLeftPt. */
.odv-list-row:has(> .odv-list-marker[style*='min-width']) {
  gap: 0;
  column-gap: 0;
}

.odv-list-row:has(> .odv-list-marker[style*='min-width']) > .odv-list-marker {
  box-sizing: border-box;
  padding-inline-end: 0.1em;
  flex-shrink: 0;
}

/* ECMA-376 Part 1 §17.6.11 w:pgMar: headers and footers live inside the top/bottom margin
   bands measured from physical page edges when they fit, preventing vertical body drift. */
.odv-mode-paginated .odv-page[data-hdr-band='true'],
.odv-mode-paginated .odv-page[data-ftr-band='true'] {
  position: relative;
}

.odv-mode-paginated .odv-page[data-hdr-band='true'] > .odv-header {
  position: absolute;
  top: var(--odv-hdr-top, 36pt);
  left: var(--odv-margin-left, 72pt);
  right: var(--odv-margin-right, 72pt);
  margin: 0;
  overflow: visible;
}

.odv-mode-paginated .odv-page[data-ftr-band='true'] > .odv-footer {
  position: absolute;
  bottom: var(--odv-ftr-bottom, 36pt);
  left: var(--odv-margin-left, 72pt);
  right: var(--odv-margin-right, 72pt);
  margin: 0;
}

.odv-header > .odv-table,
.odv-footer > .odv-table {
  margin: 0;
}

/* ECMA-376 §17.4.38 / §17.10.4 and ODF master-page content: the schema-mandated trailing empty
   paragraph after a header/footer table is 0pt of flow height and must not paint into the body. */
.odv-header > .odv-table + .odv-paragraph:last-child,
.odv-footer > .odv-table + .odv-paragraph:last-child {
  height: 0;
  min-height: 0;
  margin: 0;
  padding: 0;
  line-height: 0;
  overflow: hidden;
  visibility: hidden;
}

/* ECMA-376 Part 1 §17.3.1.33 / LibreOffice Writer: DOCX w:spacing/@w:before is
 * kept at the first content page of a section (w:sectPr next/odd/even). Soft
 * wrap-continuations and in-section w:pageBreakBefore pages collapse margin-top
 * (Writer drops spaceBefore after a mid-section page break; restarted
 * w:pgNumType/@w:start="1" is not document Page 1). ODF/Writer collapses
 * top-of-page margin-top on every page including Page 1. */
.odv-root[data-format='docx'] .odv-mode-paginated .odv-page:not([data-section-start='true']) .odv-page-body > .odv-section-body:first-child > :first-child,
.odv-root[data-format='docx'] .odv-mode-paginated .odv-page:not([data-section-start='true']) .odv-page-body > .odv-section-body:first-child > .odv-list:first-child > li:first-child,
.odv-root:not([data-format='docx']) .odv-mode-paginated .odv-page .odv-page-body > .odv-section-body:first-child > :first-child,
.odv-root:not([data-format='docx']) .odv-mode-paginated .odv-page .odv-page-body > .odv-section-body:first-child > .odv-list:first-child > li:first-child {
  margin-top: 0 !important;
}

/* Align custom list markers on text baseline so font metrics match first paragraph line. */
.odv-list-row {
  align-items: baseline;
}

/* Multi-column pages with column-width footnotes (ECMA-376 §17.11.12 / Word & LibreOffice default):
   Column 1 places footnotes at the column bottom while Columns 2..N flow full-height to the margin. */
.odv-mode-paginated .odv-page-body:has(> .odv-multicol-fn-grid) {
  display: flex;
  flex-direction: column;
}

.odv-multicol-fn-grid {
  display: grid;
  flex: 1 0 auto;
  align-items: stretch;
}

.odv-multicol-fn-col1 {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.odv-multicol-fn-col1 > .odv-footnotes-col {
  margin-top: auto;
  padding-top: 2pt;
}

.odv-multicol-fn-rest {
  min-width: 0;
}

.odv-multicol-fn-rest > :first-child,
.odv-mode-paginated .odv-multicol-fn-rest > .odv-paragraph:first-child,
.odv-mode-paginated .odv-multicol-fn-rest > .odv-paragraph:first-of-type {
  margin-top: 0 !important;
}

.odv-bookmark {
  /* anchor target */
}

.odv-visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

@media print {
  html,
  body,
  .odv-mode-page-sheet,
  .odv-mode-paginated,
  .odv-mode-reflow,
  .odv-slide-stage {
    padding: 0;
    margin: 0;
    gap: 0;
    background: #ffffff;
    color: #000000;
  }

  .odv-root,
  :root[data-dyslexia='true'] .odv-root {
    --odv-page-bg: #ffffff;
    --odv-surface-bg: #ffffff;
    --odv-text-color: #000000;
    --odv-border-color: #000000;
    --odv-shadow: none;
    color: #000000;
    background: #ffffff;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  .odv-page,
  .odv-pdf-page,
  .odv-slide {
    background: #ffffff;
    color: #000000;
    box-shadow: none !important;
    margin: 0;
    border: none !important;
    outline: none !important;
    border-radius: 0 !important;
    break-after: page;
    page-break-after: always;
  }

  .odv-mode-paginated .odv-page {
    display: flex;
    flex-direction: column;
  }

  .odv-page:last-child,
  .odv-pdf-page:last-child,
  .odv-slide:last-child {
    break-after: auto;
    page-break-after: auto;
  }

  .odv-section:last-child > .odv-page:last-child {
    break-after: auto;
    page-break-after: auto;
  }

  .odv-comments,
  .odv-footnotes,
  .odv-endnotes {
    background: #ffffff;
    color: #000000;
    box-shadow: none;
    border-radius: 0;
  }

  .odv-comment-ref-wrap,
  .odv-comment-back,
  a.odv-fn-backref:not(.odv-fn-marker),
  .odv-no-print,
  [data-odv-overlay] {
    display: none;
  }

  .odv-root a,
  .odv-root a:visited {
    color: #000000;
  }

  .odv-root a[href]::after {
    content: none;
  }

  .odv-fnref,
  .odv-fn-marker {
    color: #000000;
    text-decoration: none;
    background: none;
  }

  .odv-root [style*='--odv-hl-print'] {
    background-color: var(--odv-hl-print) !important;
    color: #000000 !important;
  }

  .odv-pdf-field-control,
  .odv-pdf-field-control:hover,
  .odv-pdf-field-control:focus,
  .odv-pdf-field-control:focus-within {
    background: transparent !important;
    box-shadow: none !important;
    outline: none !important;
    color: #000000 !important;
  }

  .odv-table thead {
    display: table-header-group;
  }

  .odv-table tfoot {
    display: table-footer-group;
  }

  .odv-table tr[data-cant-split],
  .odv-table tr[style*='break-inside: avoid'] {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .odv-root h1,
  .odv-root h2,
  .odv-root h3,
  .odv-root h4,
  .odv-root h5,
  .odv-root h6 {
    break-after: avoid;
    page-break-after: avoid;
  }

  .odv-image,
  .odv-image-crop,
  .odv-chart,
  .odv-math,
  figure,
  .odv-page-footnotes {
    break-inside: avoid;
    page-break-inside: avoid;
  }
}

@media (forced-colors: active) {
  .odv-pdf-field-control {
    border: 1px solid ButtonBorder;
    color: CanvasText;
  }

  .odv-pdf-field-control:focus,
  .odv-pdf-field-control:focus-visible,
  .odv-pdf-field-control:focus-within,
  .odv-pdf-annot-link:focus-visible,
  .odv-fnref:focus-visible,
  .odv-fn-marker:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: 2px;
  }

  .odv-table,
  .odv-table th,
  .odv-table td {
    border-color: CanvasText;
  }
}
`.trim();
}