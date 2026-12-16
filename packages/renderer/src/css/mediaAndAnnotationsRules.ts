export const MEDIA_AND_ANNOTATIONS_RULES = `.odv-table {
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

/* ODF / ECMA-376 left tab stops: advance following text to style:tab-stop/@office:value. */
.odv-tab-left-lead {
  display: inline-block;
  box-sizing: border-box;
  vertical-align: baseline;
}

.odv-inline-tab.odv-tab-left-anchor {
  display: inline-block;
  width: 0;
  overflow: hidden;
  vertical-align: baseline;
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
}`;
