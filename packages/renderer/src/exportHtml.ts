import type { OfficeDocumentIR, RevisionViewMode } from '@office-document-viewer/core';

import { getBaseStylesheet, type OdvTheme } from './css.js';
import { renderDocumentToHtml, type RenderMode } from './html.js';
import { escapeAttr, escapeHtml } from './html/escape.js';

export interface ArchivalHtmlOptions {
  readonly title?: string;
  /** Default `'page-sheet'`. */
  readonly mode?: RenderMode;
  /** Default `'light'`. */
  readonly theme?: OdvTheme;
  /** Default `'final'`. */
  readonly revisionMode?: RevisionViewMode;
  /** Inline embedded fonts as `@font-face` data URIs. Default `true`. */
  readonly includeEmbeddedFonts?: boolean;
  readonly notes?: readonly {
    readonly quote?: string;
    readonly note: string;
    readonly color?: string;
  }[];
}

const INLINE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/bmp',
  'image/avif',
]);

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Portable Uint8Array → base64 (no `Buffer` / `btoa` dependency). */
function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const len = bytes.length;
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    parts.push(
      BASE64_ALPHABET[(n >> 18) & 63]! +
        BASE64_ALPHABET[(n >> 12) & 63]! +
        BASE64_ALPHABET[(n >> 6) & 63]! +
        BASE64_ALPHABET[n & 63]!,
    );
  }
  const rest = len - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    parts.push(`${BASE64_ALPHABET[(n >> 18) & 63]!}${BASE64_ALPHABET[(n >> 12) & 63]!}==`);
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    parts.push(
      `${BASE64_ALPHABET[(n >> 18) & 63]!}${BASE64_ALPHABET[(n >> 12) & 63]!}${BASE64_ALPHABET[(n >> 6) & 63]!}=`,
    );
  }
  return parts.join('');
}

function embeddedFontAssetIds(doc: OfficeDocumentIR): Set<string> {
  const ids = new Set<string>();
  for (const font of doc.fonts) {
    const e = font.embedded;
    if (e === undefined) continue;
    for (const id of [e.regularAssetId, e.boldAssetId, e.italicAssetId, e.boldItalicAssetId]) {
      if (id !== undefined) ids.add(id);
    }
  }
  return ids;
}

function buildAssetUrls(doc: OfficeDocumentIR, includeFonts: boolean): Map<string, string> {
  const urls = new Map<string, string>();
  const fontIds = includeFonts ? embeddedFontAssetIds(doc) : new Set<string>();
  for (const [id, asset] of Object.entries(doc.assets)) {
    const mime = asset.mimeType.trim().toLowerCase();
    if (INLINE_IMAGE_MIMES.has(mime)) {
      urls.set(id, `data:${mime};base64,${bytesToBase64(asset.bytes)}`);
    } else if (fontIds.has(id)) {
      urls.set(id, `data:${mime || 'application/octet-stream'};base64,${bytesToBase64(asset.bytes)}`);
    }
  }
  return urls;
}

/** Only accept plain CSS colour tokens so a note colour cannot break out of the style attribute. */
function safeCssColor(color: string | undefined): string | undefined {
  if (color === undefined) return undefined;
  const c = color.trim();
  return /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30})$/.test(c) ? c : undefined;
}

function renderNotes(notes: NonNullable<ArchivalHtmlOptions['notes']>): string {
  if (notes.length === 0) return '';
  const items = notes
    .map((n) => {
      const color = safeCssColor(n.color);
      const style = color !== undefined ? ` style="border-left-color: ${color}"` : '';
      const quote =
        n.quote !== undefined && n.quote !== ''
          ? `<blockquote class="odv-archival-quote">${escapeHtml(n.quote)}</blockquote>`
          : '';
      return `<li class="odv-archival-note"${style}>${quote}<p>${escapeHtml(n.note)}</p></li>`;
    })
    .join('');
  return `<section class="odv-archival-notes" aria-labelledby="odv-archival-notes-title"><h2 id="odv-archival-notes-title">Notes</h2><ol>${items}</ol></section>`;
}

const ARCHIVAL_CSS = `
html { background: var(--odv-archival-bg, #e5e7eb); }
body.odv-root { margin: 0; padding: 1.5rem 1rem 3rem; background: var(--odv-archival-bg, #e5e7eb); }
body.odv-root > main { max-width: 100%; margin: 0 auto; }
.odv-archival-notes { max-width: 48rem; margin: 2rem auto 0; padding: 1rem 1.25rem; background: #fff; color: #111; border-radius: 4px; }
.odv-archival-notes h2 { margin: 0 0 .75rem; font-size: 1.125rem; }
.odv-archival-notes ol { margin: 0; padding-left: 1.25rem; }
.odv-archival-note { margin: 0 0 .75rem; padding-left: .5rem; border-left: 4px solid #d1d5db; }
.odv-archival-quote { margin: 0 0 .25rem; font-style: italic; color: #374151; }
.odv-archival-note p { margin: 0; }
@media print {
  html, body.odv-root { background: #fff; color: #000; padding: 0; }
  .odv-archival-notes { background: #fff; color: #000; box-shadow: none; border-radius: 0; break-before: page; }
}
`.trim();

function themeBackground(theme: OdvTheme): string {
  return theme === 'dark' || theme === 'high-contrast-dark' ? '#111827' : '#e5e7eb';
}

/**
 * Renders a document to one standalone HTML file: images and embedded fonts are inlined as
 * `data:` URIs, no scripts or external URLs are emitted, and a strict CSP forbids network loads.
 */
export function exportSelfContainedHtml(doc: OfficeDocumentIR, options: ArchivalHtmlOptions = {}): string {
  const mode = options.mode ?? 'page-sheet';
  const theme = options.theme ?? 'light';
  const revisionMode = options.revisionMode ?? 'final';
  const includeFonts = options.includeEmbeddedFonts ?? true;

  const assetUrls = buildAssetUrls(doc, includeFonts);
  const { html, css } = renderDocumentToHtml(doc, {
    mode,
    theme,
    revisionMode,
    assetUrls,
    embedFontFaceCss: includeFonts,
  });

  const title = options.title ?? doc.metadata.title ?? 'Document';
  const lang = doc.metadata.language !== undefined ? doc.metadata.language : 'en';
  const notes = options.notes !== undefined ? renderNotes(options.notes) : '';
  const rootStyle = `--odv-archival-bg: ${themeBackground(theme)};`;

  return (
    `<!DOCTYPE html><html lang="${escapeAttr(lang)}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:;">` +
    `<title>${escapeHtml(title)}</title>` +
    `<style>${css}\n${ARCHIVAL_CSS}</style></head>` +
    `<body class="odv-root" data-odv-theme="${escapeAttr(theme)}" data-format="${escapeAttr(doc.format)}" style="${rootStyle}"><main>${html}</main>${notes}</body></html>`
  );
}
