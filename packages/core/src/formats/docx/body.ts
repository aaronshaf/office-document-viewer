import type { Archive } from '../../archive/zip.js';
import { getPartText, hasPart } from '../../archive/zip.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, parseXml, type XmlElement } from '../../xml/parser.js';
import { storeItemGuidsMatch } from './modern.js';
import type { ParsePropsOptions } from './styles.js';

export type { ParsePropsOptions };

const DS = 'http://schemas.openxmlformats.org/officeDocument/2006/customXml';

/**
 * Reads `customXml/itemProps*.xml` and returns `ds:itemID` values keyed by their normalized GUID.
 */
export function loadCustomXmlItemIds(archive: Archive): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const path of archive.parts.keys()) {
    if (!path.startsWith('customXml/itemProps') || !path.endsWith('.xml')) continue;
    if (!hasPart(archive, path)) continue;
    const xml = getPartText(archive, path);
    if (xml === undefined) continue;
    const root = parseXml(xml, path);
    const items =
      root.localName === 'datastoreItem' && (root.ns === DS || root.ns === null)
        ? [root]
        : childElements(root, DS, 'datastoreItem');
    for (const item of items) {
      const itemId = getAttr(item, DS, 'itemID') ?? getAttr(item, null, 'itemID');
      if (itemId === undefined || itemId === '') continue;
      out.set(itemId.toLowerCase(), path);
    }
  }
  return out;
}

/** True when `w:dataBinding/@w:storeItemID` references a datastore item from `itemProps*.xml`. */
export function dataBindingMatchesCustomXml(
  storeItemId: string | undefined,
  datastoreItemIds: Iterable<string>,
): boolean {
  if (storeItemId === undefined || storeItemId === '') return false;
  for (const dsId of datastoreItemIds) {
    if (storeItemGuidsMatch(storeItemId, dsId)) return true;
  }
  return false;
}

/** Finds the datastore part path for an SDT `w:dataBinding/@w:storeItemID`, if any. */
export function resolveDataBindingPartPath(
  storeItemId: string | undefined,
  itemIds: ReadonlyMap<string, string>,
): string | undefined {
  if (storeItemId === undefined || storeItemId === '') return undefined;
  for (const [guid, partPath] of itemIds) {
    if (storeItemGuidsMatch(storeItemId, guid)) return partPath;
  }
  return undefined;
}

export function parseSdtDataBindingStoreItem(sdtPr: XmlElement | undefined): string | undefined {
  if (sdtPr === undefined) return undefined;
  const binding = childElements(sdtPr, NS.w, 'dataBinding')[0];
  if (binding === undefined) return undefined;
  return getAttr(binding, NS.w, 'storeItemID');
}