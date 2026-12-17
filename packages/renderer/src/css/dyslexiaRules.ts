function dx(...suffixes: string[]): string {
  const roots = [
    `:root[data-dyslexia='true'] .odv-root`,
    `:host([data-dyslexia='true']) .odv-root`,
    `.odv-root[data-dyslexia='true']`,
  ];
  if (suffixes.length === 0) {
    return roots.join(',\n');
  }
  return suffixes.flatMap((suffix) => roots.map((root) => `${root}${suffix}`)).join(',\n');
}

export const DYSLEXIA_RULES = `
${dx('', ' .odv-paragraph', ' .odv-paragraph span', ' .odv-paragraph a', ' .odv-list', ' .odv-table td', ' .odv-table th')} {
  font-family: 'OpenDyslexic', 'Lexend', 'Verdana', sans-serif !important;
  letter-spacing: 0.05em !important;
  word-spacing: 0.16em !important;
}

${dx(' .odv-paragraph', ' .odv-list li')} {
  line-height: 1.8 !important;
  text-align: left !important;
}

${dx(' .odv-paragraph')} {
  margin-bottom: 0.85em !important;
}

${dx(' .odv-math', ' .odv-math *', ' math', ' math *', ' code', ' pre')} {
  font-family: revert !important;
  letter-spacing: normal !important;
  word-spacing: normal !important;
}

:root[data-dyslexia='true']:not([data-theme='dark']):not([data-contrast='high']) .odv-root,
:host([data-dyslexia='true']:not([data-theme='dark']):not([data-contrast='high'])) .odv-root,
.odv-root[data-dyslexia='true']:not([data-theme='dark']):not([data-contrast='high']) {
  --odv-page-bg: #faf4e6;
}

${dx(' .odv-pdf-span', ' .odv-pdf-reflow-page')} {
  font-family: 'OpenDyslexic', 'Lexend', 'Verdana', sans-serif !important;
  letter-spacing: 0.05em !important;
  word-spacing: 0.16em !important;
}
`;
