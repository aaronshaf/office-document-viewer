export const PAGINATED_AND_PRINT_RULES = `.odv-mode-reflow img,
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
}`;
