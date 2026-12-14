import type { BorderEdge, BoxBorders, BoxSpacingPt, TextAlignment } from '@office-document-viewer/core';

import type { OdvTheme } from '../css.js';

export function neutralizeDangerousEscapes(escaped: string): string {
  return escaped
    .replace(/onerror\s*=/gi, 'onerror&#61;')
    .replace(/onload\s*=/gi, 'onload&#61;')
    .replace(/javascript\s*:/gi, 'javascript&#58;');
}

export function escapeHtml(text: string): string {
  const escaped = String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  return neutralizeDangerousEscapes(escaped);
}

function escapeAttr(value: string): string {
  return neutralizeDangerousEscapes(escapeHtml(value));
}

function pt(value: number): string {
  return `${value}pt`;
}

function parseHexRgb(cssColor: string): [number, number, number] | undefined {
  if (typeof cssColor !== 'string') {
    return undefined;
  }
  const trimmed = cssColor.trim().toLowerCase();
  const short = /^#([0-9a-f]{3})$/.exec(trimmed);
  if (short !== null) {
    const s = short[1] as string;
    return [
      Number.parseInt(`${s[0]}${s[0]}`, 16),
      Number.parseInt(`${s[1]}${s[1]}`, 16),
      Number.parseInt(`${s[2]}${s[2]}`, 16),
    ];
  }
  const long = /^#([0-9a-f]{6})$/.exec(trimmed);
  if (long !== null) {
    const s = long[1] as string;
    return [
      Number.parseInt(s.slice(0, 2), 16),
      Number.parseInt(s.slice(2, 4), 16),
      Number.parseInt(s.slice(4, 6), 16),
    ];
  }
  return undefined;
}

function srgbRelativeLuminance(r: number, g: number, b: number): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** True for #rgb / #rrggbb colors whose sRGB relative luminance is below 0.08. */
export function isVeryDarkHexColor(cssColor: string): boolean {
  const rgb = parseHexRgb(cssColor);
  if (rgb === undefined) {
    return false;
  }
  return srgbRelativeLuminance(rgb[0], rgb[1], rgb[2]) < 0.08;
}

export function isDarkTheme(theme: OdvTheme | undefined): boolean {
  return theme === 'dark' || theme === 'high-contrast-dark' || theme === 'high-contrast';
}

function hexRelativeLuminance(cssColor: string): number | undefined {
  const rgb = parseHexRgb(cssColor);
  if (rgb === undefined) {
    return undefined;
  }
  return srgbRelativeLuminance(rgb[0], rgb[1], rgb[2]);
}

function isLightHexColor(cssColor: string): boolean {
  const rgb = parseHexRgb(cssColor);
  if (rgb === undefined) {
    return false;
  }
  return srgbRelativeLuminance(rgb[0], rgb[1], rgb[2]) > 0.5;
}

function isPureWhitePageBackground(backgroundColor: string | undefined): boolean {
  if (backgroundColor === undefined) {
    return false;
  }
  const trimmed = backgroundColor.trim().toLowerCase();
  return trimmed === '#ffffff' || trimmed === '#fff';
}

function alignmentToCss(alignment: TextAlignment | undefined): string | undefined {
  if (alignment === undefined) {
    return undefined;
  }
  switch (alignment) {
    case 'start':
      return 'start';
    case 'end':
      return 'end';
    default:
      return alignment;
  }
}

function borderEdgeCss(
  edge: NonNullable<BoxBorders['top']>,
): string {
  if (edge.style === 'none') {
    return 'none';
  }
  const style = edge.style === 'single' ? 'solid' : edge.style === 'thick' ? 'solid' : edge.style;
  // Sub-pixel hairlines (e.g. 0.05pt) round to 0px in browsers; clamp to a visible floor.
  const width =
    edge.style === 'thick'
      ? Math.max(edge.widthPt, 2)
      : edge.widthPt > 0
        ? Math.max(edge.widthPt, 0.5)
        : edge.widthPt;
  const color = edge.color ?? 'currentColor';
  return `${pt(width)} ${style} ${color}`;
}

function diagonalCellGradient(edge: BorderEdge, kind: 'down' | 'up'): string {
  const color = edge.color ?? 'currentColor';
  const half = Math.max(edge.widthPt, 0.5) / 2;
  const halfCss = pt(half);
  const direction = kind === 'down' ? 'to bottom right' : 'to top right';
  return `linear-gradient(${direction}, transparent calc(50% - ${halfCss}), ${color} calc(50% - ${halfCss}), ${color} calc(50% + ${halfCss}), transparent calc(50% + ${halfCss}))`;
}

function cellDiagonalBackground(cell: {
  readonly diagonalDown?: BorderEdge;
  readonly diagonalUp?: BorderEdge;
}): string | undefined {
  const layers: string[] = [];
  if (cell.diagonalDown !== undefined && cell.diagonalDown.style !== 'none') {
    layers.push(diagonalCellGradient(cell.diagonalDown, 'down'));
  }
  if (cell.diagonalUp !== undefined && cell.diagonalUp.style !== 'none') {
    layers.push(diagonalCellGradient(cell.diagonalUp, 'up'));
  }
  if (layers.length === 0) {
    return undefined;
  }
  return layers.join(', ');
}

function bordersToCss(borders: BoxBorders | undefined): string {
  if (borders === undefined) {
    return '';
  }
  const parts: string[] = [];
  if (borders.top !== undefined) {
    parts.push(`border-top: ${borderEdgeCss(borders.top)}`);
  }
  if (borders.right !== undefined) {
    parts.push(`border-right: ${borderEdgeCss(borders.right)}`);
  }
  if (borders.bottom !== undefined) {
    parts.push(`border-bottom: ${borderEdgeCss(borders.bottom)}`);
  }
  if (borders.left !== undefined) {
    parts.push(`border-left: ${borderEdgeCss(borders.left)}`);
  }
  return parts.join('; ');
}

function spacingToCssPadding(spacing: BoxSpacingPt): string {
  return `padding: ${pt(spacing.top)} ${pt(spacing.right)} ${pt(spacing.bottom)} ${pt(spacing.left)}`;
}

function styleAttr(styles: Record<string, string | undefined>): string {
  const entries = Object.entries(styles).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '',
  );
  if (entries.length === 0) {
    return '';
  }
  const css = entries.map(([k, v]) => `${k}: ${v}`).join('; ');
  return ` style="${escapeAttr(css)}"`;
}

function cssDeclAttr(css: string): string {
  if (css.length === 0) {
    return '';
  }
  return ` style="${escapeAttr(css)}"`;
}

function splitStylePair(pair: string): [string, string] {
  const idx = pair.indexOf(':');
  if (idx < 0) {
    return ['', ''];
  }
  return [pair.slice(0, idx).trim(), pair.slice(idx + 1).trim()];
}

function cssDeclToRecord(css: string): Record<string, string | undefined> {
  if (css.length === 0) {
    return {};
  }
  return Object.fromEntries(css.split('; ').map(splitStylePair));
}
function dirAttr(direction: 'ltr' | 'rtl' | undefined): string {
  if (direction === 'rtl') {
    return ' dir="rtl"';
  }
  if (direction === 'ltr') {
    return ' dir="ltr"';
  }
  return '';
}
function borderSpacePt(edge: BorderEdge | undefined): number {
  return edge?.spacePt !== undefined && edge.spacePt > 0 ? roundPt(edge.spacePt) : 0;
}

function roundPt(value: number): number {
  return Math.round(value * 100) / 100;
}

/** §17.3.2.20 `w:lang` values: a BCP-47 tag (language subtag plus optional script/region/variant subtags). */
const BCP47_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** Emits a validated `lang` attribute (WCAG 3.1.2, CSS `hyphens`), or nothing for absent/invalid tags. */
export function langAttr(lang: string | undefined): string {
  if (lang === undefined || !BCP47_PATTERN.test(lang)) {
    return '';
  }
  return ` lang="${escapeAttr(lang)}"`;
}

export {
  escapeAttr,
  pt,
  parseHexRgb,
  srgbRelativeLuminance,
  hexRelativeLuminance,
  isLightHexColor,
  isPureWhitePageBackground,
  alignmentToCss,
  borderEdgeCss,
  diagonalCellGradient,
  cellDiagonalBackground,
  bordersToCss,
  spacingToCssPadding,
  styleAttr,
  cssDeclAttr,
  splitStylePair,
  cssDeclToRecord,
  dirAttr,
  borderSpacePt,
  roundPt,
};
