export const PDF_RULES = `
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

/*
 * Semantic wrappers (Pages mode): real h1-h6 / p / ul / ol / li / blockquote / aside around the actual spans.
 * Each is absolutely positioned at its exact bbox and every child span is offset from the wrapper origin, so the
 * painted pixels are identical to the unwrapped layout while assistive tech gets document structure.
 * All UA / inherited typography is neutralised so spans keep inheriting from the text layer exactly as before.
 */
.odv-pdf-text-layer .odv-pdf-sem-block,
.odv-pdf-text-layer .odv-pdf-sem-list,
.odv-pdf-text-layer .odv-pdf-sem-item,
.odv-pdf-text-layer .odv-pdf-sem-table,
.odv-pdf-text-layer .odv-pdf-sem-row,
.odv-pdf-text-layer .odv-pdf-sem-cell {
  position: absolute;
  display: block;
  box-sizing: border-box;
  margin: 0;
  padding: 0;
  border: 0;
  list-style: none;
  overflow: visible;
  background: none;
  pointer-events: none;
  font: inherit;
  font-weight: inherit;
  font-style: inherit;
  font-stretch: inherit;
  letter-spacing: inherit;
  text-indent: 0;
  text-transform: none;
  text-decoration: none;
  text-align: start;
  color: inherit;
  quotes: none;
  counter-reset: none;
  counter-increment: none;
}

.odv-pdf-text-layer .odv-pdf-sem-block::before,
.odv-pdf-text-layer .odv-pdf-sem-block::after,
.odv-pdf-text-layer .odv-pdf-sem-item::before,
.odv-pdf-text-layer .odv-pdf-sem-item::after,
.odv-pdf-text-layer .odv-pdf-sem-item::marker,
.odv-pdf-text-layer .odv-pdf-sem-table::before,
.odv-pdf-text-layer .odv-pdf-sem-table::after,
.odv-pdf-text-layer .odv-pdf-sem-row::before,
.odv-pdf-text-layer .odv-pdf-sem-row::after,
.odv-pdf-text-layer .odv-pdf-sem-cell::before,
.odv-pdf-text-layer .odv-pdf-sem-cell::after {
  content: none;
}

.odv-pdf-text-layer .odv-pdf-sem-block .odv-pdf-span,
.odv-pdf-text-layer .odv-pdf-sem-item .odv-pdf-span,
.odv-pdf-text-layer .odv-pdf-sem-cell .odv-pdf-span {
  pointer-events: auto;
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
  margin: 0 auto;
}

/* Reader mode is one continuous text flow: the page boundary must not add a gap (a list or paragraph
   that runs over a page break would otherwise show a blank band where the running header was dropped). */
.odv-pdf-reflow-page:last-of-type {
  margin-bottom: 1.5rem;
}

/* PDF text is already set (justified/ragged) from the source: do not let the browser hyphenate it
   ("appropri-ate"); only real hyphens, which are part of the text, may break. */
.odv-mode-reflow .odv-pdf-reflow-page .odv-paragraph {
  -webkit-hyphens: manual;
  hyphens: manual;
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

/* Inferred display-math landmark (Pages mode): same zero-ink contract as the figure landmark. The raw equation
   glyphs underneath stay painted and selectable; they are only hidden from assistive tech. */
.odv-pdf-inferred-math {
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

.odv-pdf-reflow-figure .odv-pdf-reflow-listing {
  margin: 0 0 0.5rem;
}

.odv-pdf-reflow-figure-nodes {
  margin: 0.4rem 0 0;
  padding-inline-start: 1.25rem;
}

/* Graphical figure (Reader mode): one inline vector SVG scaled to the column, aspect ratio reserved, height capped. */
.odv-pdf-reflow-graphic {
  padding: 0.25rem 0 0.5rem;
  border-inline-start: 0;
  background: transparent;
}

.odv-pdf-figure-svg {
  display: block;
  width: 100%;
  height: auto;
  max-height: 70vh;
  margin: 0 auto;
  background: var(--odv-page-bg);
  border-radius: 4px;
}

.odv-pdf-figure-page {
  position: relative;
  overflow: hidden;
  background: var(--odv-page-bg);
  color: var(--odv-text-color);
}

.odv-pdf-reflow-graphic figcaption {
  margin-top: 0.4rem;
  font-size: 0.9em;
}

.odv-pdf-reflow-image {
  display: block;
  max-width: 100%;
  max-height: 70vh;
  width: auto;
  height: auto;
  margin: 1rem auto;
  object-fit: contain;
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
