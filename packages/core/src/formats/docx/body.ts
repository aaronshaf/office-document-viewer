import type { Archive } from '../../archive/zip.js';
import { getPartText, hasPart, tryGetPartText } from '../../archive/zip.js';
import type { BlockNode, InlineNode, RubyNode } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, firstChild, getAttr, parseXml, textContent, type XmlElement, type XmlNode } from '../../xml/parser.js';
import { parseIntAttr, parseToggleAttr } from '../ooxml/units.js';
import { wAttr, wChild } from '../ooxml/wml.js';
import { parseCustomXmlItemProps } from './bibliography.js';
import { storeItemGuidsMatch } from './modern.js';
import type { ParsePropsOptions } from './styles.js';
import {
  parseRichTextBindingFragment,
  parseSdtExtensions,
  unescapeRichTextDataBinding,
} from './wordExtensions.js';

export type { ParsePropsOptions };

/** ST_RubyAlign (ECMA-376 §17.18.73). */
export const RUBY_ALIGN_VALUES = [
  'center',
  'distributeLetter',
  'distributeSpace',
  'left',
  'right',
  'rightVertical',
] as const;
export type RubyAlign = (typeof RUBY_ALIGN_VALUES)[number];

/** Default `w:framePr/@w:lines` when `dropCap` is `drop` or `margin` (existing IR behaviour). */
export const DEFAULT_DROP_CAP_LINES = 3;

const FRAME_WRAP = ['around', 'auto', 'none', 'notBeside', 'through', 'tight'] as const;
const FRAME_ANCHOR = ['margin', 'page', 'text'] as const;
const FRAME_HRULE = ['auto', 'atLeast', 'exact'] as const;
const DROP_CAP = ['none', 'drop', 'margin'] as const;

export type FrameWrap = (typeof FRAME_WRAP)[number];
export type FrameAnchor = (typeof FRAME_ANCHOR)[number];
export type FrameHeightRule = (typeof FRAME_HRULE)[number];
export type DropCapKind = (typeof DROP_CAP)[number];

/** Ruby metrics from `w:rubyPr` — extra keys on a `RubyNode` at runtime, never replacing `base`/`annotation`. */
export interface RubyProperties {
  readonly rubyAlign?: RubyAlign;
  readonly hps?: number;
  readonly hpsRaise?: number;
  readonly hpsBaseText?: number;
  readonly lid?: string;
}

export interface ParsedFramePr {
  readonly dropCap?: DropCapKind;
  readonly lines?: number;
  /** Present when `dropCap` is `drop` or `margin`; defaults to 3 if `lines` is omitted or non-positive. */
  readonly dropCapLines?: number;
  readonly w?: number;
  readonly h?: number;
  readonly hRule?: FrameHeightRule;
  readonly hSpace?: number;
  readonly vSpace?: number;
  readonly wrap?: FrameWrap;
  readonly hAnchor?: FrameAnchor;
  readonly vAnchor?: FrameAnchor;
  readonly x?: number;
  readonly y?: number;
  readonly xAlign?: string;
  readonly yAlign?: string;
  readonly anchorLock?: boolean;
}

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
    try {
      const itemId = parseCustomXmlItemProps(xml).itemID;
      if (itemId === undefined || itemId === '') continue;
      out.set(itemId.toLowerCase(), path);
    } catch {
      // Malformed itemProps must not fail the document.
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

/** Children of an unescaped rich-text WML fragment, ready to drop into `w:sdtContent`. */
function richTextBindingChildren(fragment: XmlElement, inline: boolean): XmlNode[] {
  const body = fragment.localName === 'document' ? firstChild(fragment, NS.w, 'body') : undefined;
  const root = body ?? fragment;
  if (root.localName === 'sdtContent') return [...root.children];
  if (inline && root.localName === 'p') {
    return root.children.filter((c): c is XmlElement => c.type === 'element' && c.ns === NS.w && c.localName === 'r');
  }
  return [root];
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
      const sdtExt = parseSdtExtensions(sdtPr);
      const binding = sdtExt.dataBinding ?? parseSdtDataBinding(sdtPr);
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
          const rich = sdtExt.dataBinding?.richText === true;
          if (rich) {
            const fragment = parseRichTextBindingFragment(unescapeRichTextDataBinding(value));
            if (fragment !== undefined) {
              const injected = richTextBindingChildren(fragment, nextInsideParagraph);
              if (injected.length > 0) {
                setChildren(slot, injected);
                filled += 1;
              } else {
                setChildren(slot, [wmlBoundText(value, nextInsideParagraph)]);
                filled += 1;
              }
            } else {
              setChildren(slot, [wmlBoundText(value, nextInsideParagraph)]);
              filled += 1;
            }
          } else {
            setChildren(slot, [wmlBoundText(value, nextInsideParagraph)]);
            filled += 1;
          }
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

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined {
  return value !== undefined && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

function wmlPlainText(el: XmlElement): string {
  let out = '';
  for (const child of el.children) {
    if (child.type !== 'element' || child.ns !== NS.w) continue;
    if (child.localName === 't') out += textContent(child);
    else out += wmlPlainText(child);
  }
  return out;
}

function hpsVal(el: XmlElement | undefined): number | undefined {
  const n = parseIntAttr(el, 'val');
  return n !== undefined && n >= 0 ? n : undefined;
}

function rubyPrOf(el: XmlElement | undefined): XmlElement | undefined {
  if (el === undefined) return undefined;
  return el.localName === 'rubyPr' ? el : wChild(el, 'rubyPr');
}

/** Parses `w:rubyPr` (or a `w:ruby` that contains it) into alignment / half-point metrics / language. */
export function parseRubyPr(el: XmlElement | undefined): RubyProperties {
  const rubyPr = rubyPrOf(el);
  if (rubyPr === undefined) return {};
  const rubyAlign = oneOf(wAttr(wChild(rubyPr, 'rubyAlign'), 'val'), RUBY_ALIGN_VALUES);
  const hps = hpsVal(wChild(rubyPr, 'hps'));
  const hpsRaise = hpsVal(wChild(rubyPr, 'hpsRaise'));
  const hpsBaseText = hpsVal(wChild(rubyPr, 'hpsBaseText'));
  const lid = wAttr(wChild(rubyPr, 'lid'), 'val')?.trim();
  return {
    ...(rubyAlign !== undefined ? { rubyAlign } : {}),
    ...(hps !== undefined ? { hps } : {}),
    ...(hpsRaise !== undefined ? { hpsRaise } : {}),
    ...(hpsBaseText !== undefined ? { hpsBaseText } : {}),
    ...(lid !== undefined && lid !== '' ? { lid } : {}),
  };
}

/** Convenience alias: accepts `w:ruby` or `w:rubyPr`. */
export function parseRuby(el: XmlElement | undefined): RubyProperties {
  return parseRubyPr(el);
}

function rubyWouldEmit(ruby: XmlElement): boolean {
  const rt = wChild(ruby, 'rt');
  const rubyBase = wChild(ruby, 'rubyBase');
  const annotation = rt === undefined ? '' : wmlPlainText(rt);
  const hasBaseRun =
    rubyBase !== undefined &&
    rubyBase.children.some((c) => c.type === 'element' && c.ns === NS.w && c.localName === 'r');
  return hasBaseRun || annotation !== '';
}

function collectEmittedRubyElements(el: XmlElement, out: XmlElement[]): void {
  if (el.ns === NS.w && el.localName === 'ruby' && rubyWouldEmit(el)) out.push(el);
  for (const child of el.children) {
    if (child.type === 'element') collectEmittedRubyElements(child, out);
  }
}

function assignRubyExtras(node: RubyNode, extra: RubyProperties): void {
  Object.assign(node, extra);
}

function visitRubyNodes(nodes: readonly InlineNode[], visit: (n: RubyNode) => void): void {
  for (const n of nodes) {
    if (n.kind === 'ruby') {
      visit(n);
      visitRubyNodes(n.base, visit);
    } else if (n.kind === 'hyperlink') {
      visitRubyNodes(n.children, visit);
    }
  }
}

function visitBlockRuby(blocks: readonly BlockNode[], visit: (n: RubyNode) => void): void {
  for (const b of blocks) {
    if (b.kind === 'paragraph') visitRubyNodes(b.children, visit);
    else if (b.kind === 'table') {
      for (const row of b.rows) for (const cell of row.cells) visitBlockRuby(cell.blocks, visit);
    }
  }
}

/**
 * Copies `w:rubyPr` metrics onto already-parsed `RubyNode`s in document order, without
 * changing `kind` / `base` / `annotation` IR invariants.
 */
export function attachRubyPropertiesFromXml(root: XmlElement, blocks: readonly BlockNode[]): void {
  const rubies: XmlElement[] = [];
  collectEmittedRubyElements(root, rubies);
  if (rubies.length === 0) return;
  let i = 0;
  visitBlockRuby(blocks, (node) => {
    const el = rubies[i++];
    if (el === undefined) return;
    assignRubyExtras(node, parseRubyPr(el));
  });
}

function framePrOf(el: XmlElement | undefined): XmlElement | undefined {
  if (el === undefined) return undefined;
  return el.localName === 'framePr' ? el : wChild(el, 'framePr');
}

/**
 * Parses `w:framePr` (or a `w:pPr` that contains it). Drop-cap `lines` default to 3 when
 * `dropCap` is `drop` or `margin`, matching existing `dropCapLines` IR behaviour.
 */
export function parseFramePr(el: XmlElement | undefined): ParsedFramePr | undefined {
  const framePr = framePrOf(el);
  if (framePr === undefined) return undefined;
  const dropCap = oneOf(wAttr(framePr, 'dropCap'), DROP_CAP);
  const lines = parseIntAttr(framePr, 'lines');
  const dropCapLines =
    dropCap === 'drop' || dropCap === 'margin' ? (lines !== undefined && lines > 0 ? lines : DEFAULT_DROP_CAP_LINES) : undefined;
  const w = parseIntAttr(framePr, 'w');
  const h = parseIntAttr(framePr, 'h');
  const hRule = oneOf(wAttr(framePr, 'hRule'), FRAME_HRULE);
  const hSpace = parseIntAttr(framePr, 'hSpace');
  const vSpace = parseIntAttr(framePr, 'vSpace');
  const wrap = oneOf(wAttr(framePr, 'wrap'), FRAME_WRAP);
  const hAnchor = oneOf(wAttr(framePr, 'hAnchor'), FRAME_ANCHOR);
  const vAnchor = oneOf(wAttr(framePr, 'vAnchor'), FRAME_ANCHOR);
  const x = parseIntAttr(framePr, 'x');
  const y = parseIntAttr(framePr, 'y');
  const xAlign = wAttr(framePr, 'xAlign');
  const yAlign = wAttr(framePr, 'yAlign');
  const lockRaw = wAttr(framePr, 'anchorLock');
  const lockLower = lockRaw?.trim().toLowerCase();
  const lock =
    lockLower === '1' || lockLower === 'true' || lockLower === 'on'
      ? true
      : lockLower === '0' || lockLower === 'false' || lockLower === 'off'
        ? false
        : undefined;

  const out: { -readonly [K in keyof ParsedFramePr]: ParsedFramePr[K] } = {};
  if (dropCap !== undefined) out.dropCap = dropCap;
  if (lines !== undefined) out.lines = lines;
  if (dropCapLines !== undefined) out.dropCapLines = dropCapLines;
  if (w !== undefined) out.w = w;
  if (h !== undefined) out.h = h;
  if (hRule !== undefined) out.hRule = hRule;
  if (hSpace !== undefined) out.hSpace = hSpace;
  if (vSpace !== undefined) out.vSpace = vSpace;
  if (wrap !== undefined) out.wrap = wrap;
  if (hAnchor !== undefined) out.hAnchor = hAnchor;
  if (vAnchor !== undefined) out.vAnchor = vAnchor;
  if (x !== undefined) out.x = x;
  if (y !== undefined) out.y = y;
  if (xAlign !== undefined && xAlign !== '') out.xAlign = xAlign;
  if (yAlign !== undefined && yAlign !== '') out.yAlign = yAlign;
  if (lock !== undefined) out.anchorLock = lock;
  return out;
}
