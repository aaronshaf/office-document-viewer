export type OdvTheme = 'light' | 'dark' | 'high-contrast';

const THEME_VARS: Record<OdvTheme, string> = {
  light: `
  --odv-page-bg: #ffffff;
  --odv-surface-bg: #f8f9fa;
  --odv-text-color: #1a1a1a;
  --odv-border-color: #d0d7de;
  --odv-shadow: 0 1px 3px rgba(0, 0, 0, 0.12), 0 1px 2px rgba(0, 0, 0, 0.08);
`,
  dark: `
  --odv-page-bg: #1a1d24;
  --odv-surface-bg: #12141a;
  --odv-text-color: #ebe9e4;
  --odv-border-color: #353b47;
  --odv-shadow: 0 1px 3px rgba(0, 0, 0, 0.45), 0 10px 28px rgba(0, 0, 0, 0.52);
`,
  'high-contrast': `
  --odv-page-bg: #000000;
  --odv-surface-bg: #0a0a0a;
  --odv-text-color: #ffffff;
  --odv-border-color: #ffffff;
  --odv-shadow: none;
`,
};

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
`
      : '';
  const highContrastComments =
    theme === 'high-contrast'
      ? `
.odv-comment-anchor {
  background-color: transparent;
  color: var(--odv-text-color);
  border-bottom: 2px solid var(--odv-border-color);
  outline: 1px solid var(--odv-border-color);
  outline-offset: 1px;
}

.odv-comment-ref {
  color: var(--odv-text-color);
  background: var(--odv-surface-bg);
  border-color: var(--odv-border-color);
}

.odv-comment-ref:hover,
.odv-comment-ref:focus-visible {
  background: var(--odv-page-bg);
  outline-color: var(--odv-text-color);
}
`
      : '';
  return `
.odv-root {
  color: var(--odv-text-color);
  font-family: system-ui, sans-serif;
  line-height: 1.5;
  box-sizing: border-box;
  user-select: text;
  -webkit-user-select: text;
  ${vars}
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
}

.odv-page {
  background: var(--odv-page-bg);
  color: var(--odv-text-color);
  box-shadow: var(--odv-shadow);
  position: relative;
  overflow: hidden;
  user-select: text;
  -webkit-user-select: text;
}

.odv-header,
.odv-footer {
  font-size: 0.85em;
  color: var(--odv-text-color);
}

.odv-header {
  border-bottom: 1px solid var(--odv-border-color);
  margin-bottom: 0.5rem;
  padding-bottom: 0.25rem;
}

.odv-footer {
  border-top: 1px solid var(--odv-border-color);
  margin-top: 0.5rem;
  padding-top: 0.25rem;
}

.odv-paragraph {
  margin: 0;
  user-select: text;
  -webkit-user-select: text;
}

.odv-table {
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
  border-collapse: collapse;
  margin: 0.5rem 0;
  overflow-wrap: break-word;
  user-select: text;
  -webkit-user-select: text;
}

.odv-table th,
.odv-table td {
  vertical-align: top;
  overflow-wrap: break-word;
  word-break: break-word;
}

.odv-table .odv-table {
  margin: 0.25rem 0;
  width: 100%;
  max-width: 100%;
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

.odv-list-custom {
  list-style: none;
  padding-left: 1.25rem;
}

.odv-list-row {
  display: flex;
  align-items: baseline;
  gap: 0.4em;
}

.odv-list-marker {
  flex: 0 0 auto;
  user-select: none;
  -webkit-user-select: none;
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
  font-size: 0.75em;
  vertical-align: super;
  text-decoration: none;
  color: inherit;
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
}

.odv-footnotes ol,
.odv-endnotes ol {
  padding-left: 1.5rem;
}

.odv-notes-heading {
  font-size: 0.85em;
  font-weight: 600;
  letter-spacing: 0.06em;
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

.odv-chart-svg {
  display: block;
  max-width: 100%;
  height: auto;
  margin: 0 auto;
  background: var(--odv-page-bg);
  border: 1px solid var(--odv-border-color);
  border-radius: 6px;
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

.odv-image-float-right {
  float: right;
  margin: 0.25rem 0 0.5rem 1rem;
}

.odv-drop-cap::first-letter {
  float: left;
  font-size: 3.1em;
  line-height: 0.85;
  padding-right: 0.14em;
  font-weight: 600;
}

.odv-math {
  display: inline-block;
  vertical-align: middle;
}

.odv-math-block {
  display: block;
  text-align: center;
  margin: 0.75em 0;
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

.odv-inline-tab {
  display: inline-block;
  width: var(--odv-tab-size, 2em);
}

.odv-paragraph.odv-has-tab-leader {
  display: flex;
  align-items: baseline;
}

.odv-inline-tab.odv-tab-leader-dot,
.odv-inline-tab.odv-tab-leader-hyphen,
.odv-inline-tab.odv-tab-leader-underscore {
  display: inline-block;
  flex: 1 1 auto;
  min-width: 1.5em;
  margin: 0 0.25em;
  align-self: baseline;
  width: auto;
  height: 0;
  vertical-align: baseline;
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
${darkThemeExtras}${highContrastComments}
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
  .odv-mode-page-sheet,
  .odv-mode-paginated,
  .odv-slide-stage {
    padding: 0;
    gap: 0;
    background: transparent;
  }

  .odv-page,
  .odv-slide {
    box-shadow: none;
    break-after: page;
    page-break-after: always;
  }

  .odv-page:last-child,
  .odv-slide:last-child {
    break-after: auto;
    page-break-after: auto;
  }

  .odv-root a[href]::after {
    content: none;
  }

  .odv-root {
    --odv-page-bg: #ffffff;
    --odv-text-color: #000000;
    color: #000;
    background: #fff;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
}
`.trim();
}