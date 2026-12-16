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

export function resolveThemeVars(theme: OdvTheme): string {
  return THEME_VARS[theme];
}

export function resolveThemeExtras(theme: OdvTheme): string {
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
  return `${darkThemeExtras}${highContrastLightExtras}${highContrastDarkExtras}`;
}
