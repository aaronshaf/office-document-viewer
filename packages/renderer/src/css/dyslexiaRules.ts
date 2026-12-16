export const DYSLEXIA_RULES = `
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
