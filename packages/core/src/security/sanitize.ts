const ALLOWED_SCHEMES: ReadonlySet<string> = new Set(['https', 'http', 'mailto', 'tel']);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex
const SCHEME_STRIP = /[\u0000-\u0020\u007f-\u009f\u200B-\u200F\u2028\u2029\uFEFF]/g;

/**
 * Returns a safe href or `null`. Allows only `https:`, `http:`, `mailto:`, `tel:` and
 * internal `#anchor` links. Whitespace/control characters that browsers ignore inside a
 * scheme (e.g. `java\tscript:`) are stripped before the scheme is evaluated.
 */
export function sanitizeHref(raw: string | undefined | null): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim().replace(CONTROL_CHARS, '');
  if (trimmed === '') return null;

  if (trimmed.startsWith('#')) return trimmed.length > 1 ? trimmed : null;

  const compact = trimmed.replace(SCHEME_STRIP, '');
  const colon = compact.indexOf(':');
  if (colon === -1) return null; // relative / protocol-relative URLs are not allowed
  const scheme = compact.slice(0, colon).toLowerCase();
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme)) return null;
  if (!ALLOWED_SCHEMES.has(scheme)) return null;
  // Reject schemes obfuscated with zero-width or whitespace characters in the raw string.
  const rawColon = trimmed.indexOf(':');
  if (rawColon === -1 || trimmed.slice(0, rawColon).toLowerCase() !== scheme) return null;
  if (scheme === 'http' || scheme === 'https') {
    // Require something after the scheme, e.g. `https://host`.
    if (!/^https?:\/\/[^/\s]/i.test(trimmed)) return null;
  } else if (compact.length === colon + 1) {
    return null;
  }
  return trimmed;
}

const HEX3 = /^#?([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/;
const HEX6 = /^#?([0-9a-fA-F]{6})$/;
const RGB_FN = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i;

/**
 * Validates and normalizes a color to lowercase `#rrggbb`. Accepts `#RGB`, `#RRGGBB`,
 * bare `RRGGBB` (OOXML style) and `rgb(r, g, b)`. Returns `undefined` for `auto` or anything invalid.
 */
export function sanitizeCssColor(raw: string | undefined | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = raw.trim();
  if (value === '' || value.toLowerCase() === 'auto') return undefined;

  const m6 = HEX6.exec(value);
  if (m6) return `#${(m6[1] as string).toLowerCase()}`;

  const m3 = HEX3.exec(value);
  if (m3) {
    const [, r, g, b] = m3 as unknown as [string, string, string, string];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }

  const fn = RGB_FN.exec(value);
  if (fn) {
    const parts = [fn[1], fn[2], fn[3]].map((p) => Number.parseInt(p as string, 10));
    if (parts.some((n) => n > 255)) return undefined;
    return `#${parts.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
  }
  return undefined;
}
