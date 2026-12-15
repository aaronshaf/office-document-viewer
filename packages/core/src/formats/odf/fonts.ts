import { getPartBytes, hasPart, normalizeEntryName, type Archive } from '../../archive/zip.js';
import type { DiagnosticCollector } from '../../diagnostics.js';
import type { AssetEntry, FontDescriptor } from '../../ir/types.js';
import { childElements, getAttr, getAttrLocal, type XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';

/** Per-font uncompressed size cap (ODF embedded fonts). */
const MAX_FONT_BYTES = 10 * 1024 * 1024;
/** Total uncompressed size cap across every embedded font in one package. */
const MAX_TOTAL_FONT_BYTES = 32 * 1024 * 1024;

type Slot = 'regularAssetId' | 'boldAssetId' | 'italicAssetId' | 'boldItalicAssetId';
type SlotMap = { -readonly [K in Slot]?: string };

const SLOTS: readonly Slot[] = ['regularAssetId', 'boldAssetId', 'italicAssetId', 'boldItalicAssetId'];

function svgAttr(el: XmlElement | undefined, name: string): string | undefined {
  return getAttr(el, ODF_NS.svg, name) ?? getAttr(el, null, name);
}

function styleAttr(el: XmlElement | undefined, name: string): string | undefined {
  return getAttr(el, ODF_NS.style, name);
}

/** Strips surrounding quotes from the first `svg:font-family` token. */
function stripQuotes(v: string): string {
  for (const part of v.split(',')) {
    const t = part.trim();
    const unquoted =
      t.length >= 2 && ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"')))
        ? t.slice(1, -1).trim()
        : t;
    if (unquoted !== '') return unquoted;
  }
  return '';
}

function fontMimeFromMagic(bytes: Uint8Array): string | undefined {
  if (bytes.length < 4) return undefined;
  const a = bytes[0] as number;
  const b = bytes[1] as number;
  const c = bytes[2] as number;
  const d = bytes[3] as number;
  if (a === 0x00 && b === 0x01 && c === 0x00 && d === 0x00) return 'font/ttf';
  if (a === 0x74 && b === 0x72 && c === 0x75 && d === 0x65) return 'font/ttf'; // 'true'
  if (a === 0x4f && b === 0x54 && c === 0x54 && d === 0x4f) return 'font/otf'; // OTTO
  if (a === 0x77 && b === 0x4f && c === 0x46 && d === 0x46) return 'font/woff'; // wOFF
  if (a === 0x77 && b === 0x4f && c === 0x46 && d === 0x32) return 'font/woff2'; // wOF2
  if (a === 0x74 && b === 0x74 && c === 0x63 && d === 0x66) return 'font/ttf'; // ttcf
  return undefined;
}

function isExternalHref(href: string): boolean {
  const t = href.trim();
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t) || t.startsWith('//');
}

function normalizeFontHref(href: string): string | undefined {
  let path = href.trim().replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  if (path === '') return undefined;
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep the raw spelling
  }
  try {
    return normalizeEntryName(path);
  } catch {
    return undefined;
  }
}

function isBoldWeight(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const w = raw.trim().toLowerCase();
  if (w === '' || w === 'normal' || w === 'lighter') return false;
  if (w === 'bold' || w === 'bolder') return true;
  const n = Number.parseInt(w, 10);
  return Number.isFinite(n) && n >= 600;
}

function isItalicStyle(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const s = raw.trim().toLowerCase();
  return s === 'italic' || s === 'oblique';
}

function slotFromFileName(fileName: string): Slot {
  const n = fileName.toLowerCase();
  if (n.includes('bolditalic') || n.includes('bold-italic') || n.includes('bold_italic') || n.includes('boldoblique')) {
    return 'boldItalicAssetId';
  }
  if (n.includes('bold')) return 'boldAssetId';
  if (n.includes('italic') || n.includes('oblique')) return 'italicAssetId';
  return 'regularAssetId';
}

function resolveSlot(
  faceWeight: string | undefined,
  faceStyle: string | undefined,
  uriWeight: string | undefined,
  uriStyle: string | undefined,
  fileName: string,
): Slot {
  const weight = uriWeight ?? faceWeight;
  const style = uriStyle ?? faceStyle;
  const hasAttr = (weight !== undefined && weight.trim() !== '') || (style !== undefined && style.trim() !== '');
  if (hasAttr) {
    const bold = isBoldWeight(weight);
    const italic = isItalicStyle(style);
    if (bold && italic) return 'boldItalicAssetId';
    if (bold) return 'boldAssetId';
    if (italic) return 'italicAssetId';
    return 'regularAssetId';
  }
  return slotFromFileName(fileName);
}

function compactEmbedded(slots: SlotMap): FontDescriptor['embedded'] | undefined {
  const out: SlotMap = {};
  for (const key of SLOTS) {
    const v = slots[key];
    if (v !== undefined) out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function fontFaceUris(face: XmlElement): XmlElement[] {
  const srcs = childElements(face, ODF_NS.svg, 'font-face-src');
  if (srcs.length > 0) {
    return srcs.flatMap((src) => childElements(src, ODF_NS.svg, 'font-face-uri'));
  }
  return childElements(face, ODF_NS.svg, 'font-face-uri');
}

/**
 * Merges `extra` into `base` by family name. Existing slot ids on `base` win;
 * new families are appended. Other descriptor fields on `base` are preserved.
 */
export function mergeFontDescriptors(base: readonly FontDescriptor[], extra: readonly FontDescriptor[]): FontDescriptor[] {
  if (extra.length === 0) return [...base];
  const out: FontDescriptor[] = base.map((f) => ({ ...f }));
  for (const e of extra) {
    const i = out.findIndex((f) => f.name === e.name);
    if (i === -1) {
      out.push(e);
      continue;
    }
    const cur = out[i] as FontDescriptor;
    const embedded = compactEmbedded({ ...e.embedded, ...cur.embedded });
    out[i] = {
      ...cur,
      ...(cur.altNames === undefined && e.altNames !== undefined ? { altNames: e.altNames } : {}),
      ...(cur.genericFamily === undefined && e.genericFamily !== undefined ? { genericFamily: e.genericFamily } : {}),
      ...(cur.pitch === undefined && e.pitch !== undefined ? { pitch: e.pitch } : {}),
      ...(cur.panose1 === undefined && e.panose1 !== undefined ? { panose1: e.panose1 } : {}),
      ...(embedded !== undefined ? { embedded } : {}),
    };
  }
  return out;
}

/**
 * Walks `<office:font-face-decls>/<style:font-face>` in each XML root, extracts
 * locally referenced font files from the package, and returns descriptors keyed
 * by family with `embedded` slots filled. External `http:`/`https:`/`file:` URLs
 * are ignored. Deduplicates by family name + slot.
 */
export function extractOdfEmbeddedFonts(
  archive: Archive,
  xmlRoots: readonly (XmlElement | undefined)[],
  assets: Record<string, AssetEntry>,
  diagnostics: DiagnosticCollector,
): FontDescriptor[] {
  const byFamily = new Map<string, SlotMap>();
  const claimed = new Set<string>();
  const pathToAssetId = new Map<string, string>();
  let nextIndex = 0;
  let totalBytes = 0;

  const store = (path: string, bytes: Uint8Array): string | undefined => {
    const existing = pathToAssetId.get(path);
    if (existing !== undefined) return existing;
    if (bytes.length > MAX_FONT_BYTES) {
      diagnostics.warn('EMBEDDED_FONT', path, `Embedded font exceeds ${MAX_FONT_BYTES} bytes`, 'svg:font-face-uri');
      return undefined;
    }
    if (totalBytes + bytes.length > MAX_TOTAL_FONT_BYTES) {
      diagnostics.warn('EMBEDDED_FONT', path, `Embedded fonts exceed the ${MAX_TOTAL_FONT_BYTES} byte package cap`, 'svg:font-face-uri');
      return undefined;
    }
    const mime = fontMimeFromMagic(bytes);
    if (mime === undefined) {
      diagnostics.warn('EMBEDDED_FONT', path, 'Embedded font has unrecognized or corrupt magic', 'svg:font-face-uri');
      return undefined;
    }
    const id = `odf-font-${nextIndex}`;
    nextIndex += 1;
    totalBytes += bytes.length;
    const fileName = path.slice(path.lastIndexOf('/') + 1);
    assets[id] = { id, mimeType: mime, bytes, fileName };
    pathToAssetId.set(path, id);
    return id;
  };

  for (const root of xmlRoots) {
    if (root === undefined) continue;
    const part = root.localName === 'document-styles' ? 'styles.xml' : 'content.xml';
    for (const decls of childElements(root, ODF_NS.office, 'font-face-decls')) {
      for (const face of childElements(decls, ODF_NS.style, 'font-face')) {
        const styleName = styleAttr(face, 'name');
        const rawFamily = svgAttr(face, 'font-family');
        const stripped = rawFamily !== undefined ? stripQuotes(rawFamily) : '';
        const family = stripped !== '' ? stripped : (styleName ?? '');
        if (family === '') continue;

        const faceWeight = svgAttr(face, 'font-weight');
        const faceStyle = svgAttr(face, 'font-style');
        let slots = byFamily.get(family);
        if (slots === undefined) {
          slots = {};
          byFamily.set(family, slots);
        }

        for (const uri of fontFaceUris(face)) {
          const href = getAttr(uri, ODF_NS.xlink, 'href') ?? getAttrLocal(uri, 'href');
          if (href === undefined || href.trim() === '') continue;
          if (isExternalHref(href)) {
            diagnostics.warn('EXTERNAL_FONT', part, `External embedded font was not fetched: ${href}`, 'svg:font-face-uri');
            continue;
          }
          const path = normalizeFontHref(href);
          if (path === undefined) {
            diagnostics.warn('UNSAFE_PATH', part, `Font path ${JSON.stringify(href)} is not allowed`, 'svg:font-face-uri');
            continue;
          }
          const fileName = path.slice(path.lastIndexOf('/') + 1);
          const slot = resolveSlot(faceWeight, faceStyle, svgAttr(uri, 'font-weight'), svgAttr(uri, 'font-style'), fileName);
          const claim = `${family}\0${slot}`;
          if (claimed.has(claim) || slots[slot] !== undefined) continue;

          if (!hasPart(archive, path)) {
            diagnostics.warn('MISSING_PART', part, `Embedded font part ${path} is missing`, 'svg:font-face-uri');
            continue;
          }
          const bytes = getPartBytes(archive, path);
          const id = store(path, bytes);
          if (id === undefined) continue;
          claimed.add(claim);
          slots[slot] = id;
        }
      }
    }
  }

  const out: FontDescriptor[] = [];
  for (const [name, slots] of byFamily) {
    const embedded = compactEmbedded(slots);
    if (embedded === undefined) continue;
    out.push({ name, embedded });
  }
  return out;
}
