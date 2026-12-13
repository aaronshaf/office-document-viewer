import { getPartBytes, hasPart, type Archive } from '../../archive/zip.js';
import type { RelationshipSet } from '../../archive/opc.js';
import type { AssetEntry, FontDescriptor, FontGenericFamily } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, parseXml, type XmlElement } from '../../xml/parser.js';
import { wAttr, wChild, wChildren, wVal } from './wml.js';

/**
 * De-obfuscates an embedded `.odttf` font (ECMA-376 Part 2 §14.2.1 / Part 1 §17.8.1).
 * The first 32 bytes are XORed with the GUID key bytes (reversed order), applied twice per 16-byte key.
 * Returns a new array; the input is not modified.
 */
export function deobfuscateOdttf(odttfBytes: Uint8Array, fontKeyGuid: string): Uint8Array {
  const hex = fontKeyGuid.replace(/[^0-9a-fA-F]/g, '');
  if (hex.length !== 32) {
    throw new RangeError(`Invalid font key GUID: ${JSON.stringify(fontKeyGuid)}`);
  }
  const key = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    // Reverse byte order of the GUID string.
    key[15 - i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const out = odttfBytes.slice();
  const n = Math.min(32, out.length);
  for (let i = 0; i < n; i++) {
    out[i] = (out[i] as number) ^ (key[i % 16] as number);
  }
  return out;
}

const FAMILY_MAP: Readonly<Record<string, FontGenericFamily>> = {
  roman: 'serif',
  swiss: 'sans-serif',
  modern: 'monospace',
  script: 'cursive',
  decorative: 'fantasy',
};

export interface FontTableResult {
  readonly fonts: FontDescriptor[];
  readonly assets: AssetEntry[];
  readonly issues: string[];
}

const EMBED_ELEMENTS = [
  ['embedRegular', 'regularAssetId'],
  ['embedBold', 'boldAssetId'],
  ['embedItalic', 'italicAssetId'],
  ['embedBoldItalic', 'boldItalicAssetId'],
] as const;

type EmbeddedIds = { -readonly [K in (typeof EMBED_ELEMENTS)[number][1]]?: string };

function fontMime(bytes: Uint8Array): string {
  if (bytes[0] === 0x4f && bytes[1] === 0x54 && bytes[2] === 0x54 && bytes[3] === 0x4f) return 'font/otf';
  return 'font/ttf';
}

export interface FontTableOptions {
  /** Part path of the font table; default `word/fontTable.xml`. */
  readonly part?: string;
  /** Whether to extract embedded fonts into `assets` (default true). */
  readonly extractEmbedded?: boolean;
}

/** Parses `word/fontTable.xml` and extracts embedded (obfuscated) fonts. */
export function parseFontTable(
  xml: string,
  rels: RelationshipSet | undefined,
  archive: Archive | undefined,
  options: FontTableOptions = {},
): FontTableResult {
  const part = options.part ?? 'word/fontTable.xml';
  const root = parseXml(xml, part);
  const fonts: FontDescriptor[] = [];
  const assets: AssetEntry[] = [];
  const issues: string[] = [];

  for (const fontEl of childElements(root, NS.w, 'font')) {
    const name = wAttr(fontEl, 'name');
    if (name === undefined || name === '') continue;

    const altNames: string[] = [];
    for (const alt of wChildren(fontEl, 'altName')) {
      const v = wVal(alt);
      if (v !== undefined && v !== '') altNames.push(...v.split(',').map((s) => s.trim()).filter((s) => s !== ''));
    }
    const familyKey = wVal(wChild(fontEl, 'family'));
    const genericFamily = familyKey === undefined ? undefined : FAMILY_MAP[familyKey];
    const pitchRaw = wVal(wChild(fontEl, 'pitch'));
    const pitch = pitchRaw === 'fixed' ? 'fixed' : pitchRaw === 'variable' ? 'variable' : undefined;
    const panose1 = wVal(wChild(fontEl, 'panose1'));

    const embedded: EmbeddedIds = {};
    if (options.extractEmbedded !== false && rels !== undefined && archive !== undefined) {
      for (const [elementName, field] of EMBED_ELEMENTS) {
        const embedEl = wChild(fontEl, elementName);
        if (embedEl === undefined) continue;
        const asset = extractEmbedded(embedEl, rels, archive, issues);
        if (asset) {
          if (!assets.some((a) => a.id === asset.id)) assets.push(asset);
          embedded[field] = asset.id;
        }
      }
    }

    fonts.push({
      name,
      ...(altNames.length > 0 ? { altNames } : {}),
      ...(genericFamily !== undefined ? { genericFamily } : {}),
      ...(pitch !== undefined ? { pitch } : {}),
      ...(panose1 !== undefined ? { panose1 } : {}),
      ...(Object.keys(embedded).length > 0 ? { embedded } : {}),
    });
  }
  return { fonts, assets, issues };
}

function extractEmbedded(embedEl: XmlElement, rels: RelationshipSet, archive: Archive, issues: string[]): AssetEntry | undefined {
  const rid = getAttr(embedEl, NS.r, 'id');
  const fontKey = wAttr(embedEl, 'fontKey');
  if (rid === undefined) return undefined;
  const rel = rels.byId.get(rid);
  const path = rel?.partPath;
  if (path === undefined || !hasPart(archive, path)) {
    issues.push(`Embedded font relationship ${rid} could not be resolved`);
    return undefined;
  }
  try {
    const raw = getPartBytes(archive, path);
    const bytes = fontKey !== undefined ? deobfuscateOdttf(raw, fontKey) : raw;
    return { id: `font:${path}`, mimeType: fontMime(bytes), bytes, fileName: path.slice(path.lastIndexOf('/') + 1) };
  } catch (error) {
    issues.push(`Failed to extract embedded font ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
