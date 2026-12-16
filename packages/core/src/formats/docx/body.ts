import type { Archive } from '../../archive/zip.js';
import { getPartText, hasPart, tryGetPartText } from '../../archive/zip.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, parseXml, textContent, type XmlElement, type XmlNode } from '../../xml/parser.js';
import { parseToggleAttr } from '../ooxml/units.js';
import { wChild } from '../ooxml/wml.js';
import { storeItemGuidsMatch } from './modern.js';
import type { ParsePropsOptions } from './styles.js';

export type { ParsePropsOptions };

const DS = 'http://schemas.openxmlformats.org/officeDocument/2006/customXml';

type MutableEl = XmlElement & { children: XmlNode[] };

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
  return parseSdtDataBinding(sdtPr)?.storeItemID;
}

export interface SdtDataBinding {
  readonly storeItemID?: string;
  readonly xpath?: string;
  readonly prefixMappings?: string;
}

/** Reads `w:sdtPr/w:dataBinding` storeItemID / xpath / prefixMappings. */
export function parseSdtDataBinding(sdtPr: XmlElement | undefined): SdtDataBinding | undefined {
  if (sdtPr === undefined) return undefined;
  const binding = childElements(sdtPr, NS.w, 'dataBinding')[0];
  if (binding === undefined) return undefined;
  const storeItemID = getAttr(binding, NS.w, 'storeItemID') ?? getAttr(binding, null, 'storeItemID');
  const xpath = getAttr(binding, NS.w, 'xpath') ?? getAttr(binding, null, 'xpath');
  const prefixMappings = getAttr(binding, NS.w, 'prefixMappings') ?? getAttr(binding, null, 'prefixMappings');
  if (storeItemID === undefined && xpath === undefined) return undefined;
  return {
    ...(storeItemID !== undefined ? { storeItemID } : {}),
    ...(xpath !== undefined ? { xpath } : {}),
    ...(prefixMappings !== undefined ? { prefixMappings } : {}),
  };
}

function itemPathFromPropsPath(propsPath: string): string {
  return propsPath.replace(/itemProps(\d+)\.xml$/i, 'item$1.xml');
}

/** Loads customXml item XML roots keyed by datastore GUID (same keys as `loadCustomXmlItemIds`). */
export function loadCustomXmlItemPayloads(archive: Archive): ReadonlyMap<string, XmlElement> {
  const out = new Map<string, XmlElement>();
  const ids = loadCustomXmlItemIds(archive);
  for (const [guid, propsPath] of ids) {
    const itemPath = itemPathFromPropsPath(propsPath);
    const xml = tryGetPartText(archive, itemPath);
    if (xml === undefined) continue;
    try {
      out.set(guid, parseXml(xml, itemPath));
    } catch {
      // Malformed customXml payloads must not fail the document.
    }
  }
  return out;
}

interface XpathStep {
  readonly prefix?: string;
  readonly local: string;
  readonly index?: number;
}

function parsePrefixMappings(raw: string | undefined): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (raw === undefined || raw === '') return out;
  const re = /xmlns:([A-Za-z_][\w.-]*)\s*=\s*(['"])(.*?)\2/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) out.set(m[1]!, m[3]!);
  return out;
}

function parseXpathStep(step: string): XpathStep | undefined {
  const m = /^(?:([A-Za-z_][\w.-]*):)?([A-Za-z_][\w.-]+)(?:\[(\d+)\])?$/.exec(step.trim());
  if (m === null) return undefined;
  const indexRaw = m[3];
  return {
    ...(m[1] !== undefined ? { prefix: m[1] } : {}),
    local: m[2]!,
    ...(indexRaw !== undefined ? { index: Number(indexRaw) } : {}),
  };
}

function stepMatches(el: XmlElement, step: XpathStep, prefixes: ReadonlyMap<string, string>): boolean {
  if (el.localName !== step.local) return false;
  if (step.prefix === undefined) return true;
  const ns = prefixes.get(step.prefix);
  if (ns === undefined) return true;
  return el.ns === ns;
}

/**
 * Resolves a Word `w:dataBinding/@w:xpath` against a customXml item root.
 * Supports `/ns:root[1]/ns:field[1]` with optional `xmlns:ns='…'` prefixMappings.
 */
export function resolveDataBindingXpath(
  payload: XmlElement,
  xpath: string,
  prefixMappings?: string,
): string | undefined {
  const trimmed = xpath.trim();
  if (trimmed === '') return undefined;
  const prefixes = parsePrefixMappings(prefixMappings);
  const rawSteps = trimmed.split('/').filter((s) => s !== '' && s !== '.');
  const steps: XpathStep[] = [];
  for (const raw of rawSteps) {
    const step = parseXpathStep(raw);
    if (step === undefined) return undefined;
    steps.push(step);
  }
  if (steps.length === 0) return undefined;

  let nodes: XmlElement[] = [payload];
  const first = steps[0]!;
  if (stepMatches(payload, first, prefixes)) {
    steps.shift();
  }

  for (const step of steps) {
    const next: XmlElement[] = [];
    for (const node of nodes) {
      const kids = node.children.filter((c): c is XmlElement => c.type === 'element' && stepMatches(c, step, prefixes));
      if (step.index !== undefined) {
        const hit = kids[step.index - 1];
        if (hit !== undefined) next.push(hit);
      } else {
        next.push(...kids);
      }
    }
    nodes = next;
    if (nodes.length === 0) return undefined;
  }
  const text = nodes.map((n) => textContent(n)).join('').trim();
  return text === '' ? undefined : text;
}

function wmlElement(localName: string, children: readonly XmlNode[]): XmlElement {
  return {
    type: 'element',
    ns: NS.w,
    localName,
    prefix: 'w',
    qname: `w:${localName}`,
    attrs: [],
    children: [...children],
  };
}

function wmlBoundText(text: string, inline: boolean): XmlElement {
  const t = wmlElement('t', [{ type: 'text', text }]);
  const r = wmlElement('r', [t]);
  return inline ? r : wmlElement('p', [r]);
}

function sdtContentIsPlaceholderOrEmpty(sdtPr: XmlElement | undefined, content: XmlElement | undefined): boolean {
  if (content === undefined) return true;
  if (textContent(content).trim() === '') return true;
  const plc = sdtPr === undefined ? undefined : wChild(sdtPr, 'showingPlcHdr');
  return plc !== undefined && parseToggleAttr(plc) !== 'off';
}

function setChildren(el: XmlElement, children: readonly XmlNode[]): void {
  (el as MutableEl).children = [...children];
}

function ensureSdtContent(sdt: XmlElement): XmlElement {
  const existing = wChild(sdt, 'sdtContent');
  if (existing !== undefined) return existing;
  const created = wmlElement('sdtContent', []);
  (sdt as MutableEl).children = [...sdt.children, created];
  return created;
}

/**
 * Fills empty / placeholder `w:sdt` nodes bound to customXml via `w:dataBinding`.
 * Existing non-placeholder content is left alone. Returns the number of SDTs filled.
 */
export function applyCustomXmlDataBindings(root: XmlElement, archive: Archive): number {
  const itemIds = loadCustomXmlItemIds(archive);
  if (itemIds.size === 0) return 0;
  const payloads = loadCustomXmlItemPayloads(archive);
  if (payloads.size === 0) return 0;

  let filled = 0;
  const visit = (el: XmlElement, insideParagraph: boolean): void => {
    const nextInsideParagraph = insideParagraph || (el.ns === NS.w && el.localName === 'p');
    if (el.ns === NS.w && el.localName === 'sdt') {
      const sdtPr = wChild(el, 'sdtPr');
      const binding = parseSdtDataBinding(sdtPr);
      const content = wChild(el, 'sdtContent');
      if (
        binding?.storeItemID !== undefined &&
        binding.xpath !== undefined &&
        sdtContentIsPlaceholderOrEmpty(sdtPr, content)
      ) {
        const payloadKey = [...payloads.keys()].find((guid) => storeItemGuidsMatch(binding.storeItemID!, guid));
        const payload = payloadKey === undefined ? undefined : payloads.get(payloadKey);
        const value =
          payload === undefined ? undefined : resolveDataBindingXpath(payload, binding.xpath, binding.prefixMappings);
        if (value !== undefined) {
          const slot = ensureSdtContent(el);
          setChildren(slot, [wmlBoundText(value, nextInsideParagraph)]);
          filled += 1;
        }
      }
    }
    for (const child of el.children) {
      if (child.type === 'element') visit(child, nextInsideParagraph);
    }
  };
  visit(root, false);
  return filled;
}
