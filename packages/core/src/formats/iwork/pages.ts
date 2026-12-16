import { gunzipSync, strFromU8 } from 'fflate';
import { readArchive, type Archive } from '../../archive/zip.js';
import { DEFAULT_PAGE_SETUP } from '../../defaults.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import type {
  AssetEntry,
  BlockNode,
  BoxSpacingPt,
  CommentEntry,
  FlowDocumentIR,
  FontDescriptor,
  FootnoteEntry,
  HeaderFooterSet,
  ImageNode,
  InlineNode,
  PageSetup,
  ParagraphBlock,
  ParagraphStyle,
  RunStyle,
  TableBlock,
} from '../../ir/types.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import { sanitizeHref } from '../../security/sanitize.js';
import { ScriptDetector } from '../../text/scripts.js';
import {
  childElements,
  getAttrLocal,
  parseXml,
  textContent,
  type XmlElement,
} from '../../xml/parser.js';
import type { ParseOptions } from '../docx/index.js';
import { loadIworkGraph, type IworkGraph } from './container.js';
import {
  decodeProtoFields,
  getBytes,
  getFloat,
  getRefId,
  getUint,
  type IwaArchiveObject,
  type ProtoField,
} from './protobuf.js';
import { IWORK_MESSAGE_TYPES } from './tsd.js';
import {
  blocksFromDrawable,
  headingLevelFromStyleName,
  parseTswpStorage,
  stripTswpControls,
  type TswpContext,
} from './tswp.js';

const US_LETTER: PageSetup = {
  ...DEFAULT_PAGE_SETUP,
  orientation: DEFAULT_PAGE_SETUP.orientation,
  marginsPt: { ...DEFAULT_PAGE_SETUP.marginsPt },
};

function safeRef(fields: readonly ProtoField[], fieldNumber: number): number | undefined {
  try {
    return getRefId(fields, fieldNumber);
  } catch {
    return undefined;
  }
}

function collectText(blocks: readonly BlockNode[] | undefined, detector: ScriptDetector): void {
  if (blocks === undefined) return;
  const inline = (nodes: readonly InlineNode[]): void => {
    for (const n of nodes) {
      if (n.kind === 'text') detector.add(n.text);
      else if (n.kind === 'hyperlink') inline(n.children);
      else if (n.kind === 'field') detector.add(n.fallbackText);
    }
  };
  for (const b of blocks) {
    if (b.kind === 'paragraph') inline(b.children);
    else if (b.kind === 'table') {
      for (const row of b.rows) for (const cell of row.cells) collectText(cell.blocks, detector);
    }
  }
}

function fontsOf(names: Iterable<string>): FontDescriptor[] {
  const out: FontDescriptor[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push({ name: trimmed });
  }
  return out;
}

function pageSetupFromDoc(fields: readonly ProtoField[]): PageSetup {
  const widthPt = getFloat(fields, 30) ?? US_LETTER.widthPt;
  const heightPt = getFloat(fields, 31) ?? US_LETTER.heightPt;
  const left = getFloat(fields, 32) ?? US_LETTER.marginsPt.left;
  const right = getFloat(fields, 33) ?? US_LETTER.marginsPt.right;
  const top = getFloat(fields, 34) ?? US_LETTER.marginsPt.top;
  const bottom = getFloat(fields, 35) ?? US_LETTER.marginsPt.bottom;
  const headerDistancePt = getFloat(fields, 36) ?? US_LETTER.headerDistancePt;
  const footerDistancePt = getFloat(fields, 37) ?? US_LETTER.footerDistancePt;
  const marginsPt: BoxSpacingPt = { top, right, bottom, left };
  return {
    ...US_LETTER,
    widthPt,
    heightPt,
    orientation: widthPt > heightPt ? 'landscape' : 'portrait',
    marginsPt,
    headerDistancePt,
    footerDistancePt,
  };
}

function createCtx(graph: IworkGraph, diag: DiagnosticCollector): TswpContext {
  return {
    graph,
    assets: {},
    footnotes: {},
    comments: {},
    fonts: new Set(),
    seenDrawables: new Set(),
    diag,
    footnoteCounter: 0,
  };
}

function storageKind(obj: IwaArchiveObject | undefined): number | undefined {
  const msg = obj?.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.TSWP_STORAGE) ?? obj?.messages[0];
  return msg === undefined ? undefined : getUint(msg.fields, 1);
}

function lazyDecode(bytes: Uint8Array): ProtoField[] {
  try {
    return decodeProtoFields(bytes);
  } catch {
    return [];
  }
}

function gatherDrawableRefs(fields: readonly ProtoField[], into: number[], depth = 0): void {
  if (depth > 6) return;
  for (const f of fields) {
    const ref = safeRef([f], f.fieldNumber);
    if (ref !== undefined) into.push(ref);
    if (f.wireType === 2 && f.bytes !== undefined && f.bytes.length > 0 && f.bytes.length < 8192) {
      gatherDrawableRefs(lazyDecode(f.bytes), into, depth + 1);
    }
  }
}

function parseModernIwa(graph: IworkGraph, options: ParseOptions, diag: DiagnosticCollector): FlowDocumentIR {
  const ctx = createCtx(graph, diag);
  const docObj =
    graph.byType.get(IWORK_MESSAGE_TYPES.TP_DOCUMENT)?.[0] ??
    (graph.rootId !== undefined ? graph.objects.get(graph.rootId) : undefined);
  const docFields = docObj?.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.TP_DOCUMENT)?.fields ?? docObj?.messages[0]?.fields ?? [];
  const pageSetup = pageSetupFromDoc(docFields);

  const bodyId =
    safeRef(docFields, 4) ??
    graph.byType.get(IWORK_MESSAGE_TYPES.TSWP_STORAGE)?.find((o) => (storageKind(o) ?? 0) === 0)?.identifier;
  const bodyObj = bodyId !== undefined ? graph.objects.get(bodyId) : undefined;

  const blocks: BlockNode[] = [];
  if (bodyObj !== undefined) {
    blocks.push(...parseTswpStorage(bodyObj, ctx));
  }

  const extraIds: number[] = [];
  for (const fn of [20, 3, 6, 7, 47]) {
    const id = safeRef(docFields, fn);
    if (id !== undefined) extraIds.push(id);
    const bytes = getBytes(docFields, fn);
    if (bytes !== undefined) gatherDrawableRefs(lazyDecode(bytes), extraIds);
  }
  const floatingId = safeRef(docFields, 20);
  if (floatingId !== undefined) {
    const floating = graph.objects.get(floatingId);
    if (floating !== undefined) gatherDrawableRefs(floating.messages[0]?.fields ?? [], extraIds);
  }
  for (const id of extraIds) {
    const obj = graph.objects.get(id);
    if (obj === undefined) continue;
    const type = obj.messages[0]?.type;
    if (type === IWORK_MESSAGE_TYPES.TSWP_STORAGE) continue;
    if (type === IWORK_MESSAGE_TYPES.TP_DOCUMENT || type === IWORK_MESSAGE_TYPES.TP_SECTION) continue;
    if (ctx.seenDrawables.has(id)) continue;
    blocks.push(...blocksFromDrawable(obj, ctx));
  }

  const headerBlocks: BlockNode[] = [];
  const footerBlocks: BlockNode[] = [];
  for (const storage of graph.byType.get(IWORK_MESSAGE_TYPES.TSWP_STORAGE) ?? []) {
    if (ctx.seenDrawables.has(storage.identifier)) continue;
    const kind = storageKind(storage);
    if (kind === 1) headerBlocks.push(...parseTswpStorage(storage, ctx));
    else if (kind === 8) footerBlocks.push(...parseTswpStorage(storage, ctx));
  }

  // Page-layout documents: leftover textboxes / images not attached to body.
  for (const type of [
    IWORK_MESSAGE_TYPES.TSWP_SHAPE_INFO,
    IWORK_MESSAGE_TYPES.TSD_IMAGE,
    IWORK_MESSAGE_TYPES.TST_TABLE_INFO,
  ]) {
    for (const obj of graph.byType.get(type) ?? []) {
      if (ctx.seenDrawables.has(obj.identifier)) continue;
      blocks.push(...blocksFromDrawable(obj, ctx));
    }
  }

  const header: HeaderFooterSet | undefined =
    headerBlocks.length > 0 ? { defaultBlocks: headerBlocks } : undefined;
  const footer: HeaderFooterSet | undefined =
    footerBlocks.length > 0 ? { defaultBlocks: footerBlocks } : undefined;

  return finishDocument(graph, options, diag, ctx, pageSetup, blocks, header, footer);
}

function looksLikeXml(text: string): boolean {
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  return trimmed.startsWith('<');
}

function readLegacyXmlText(archive: Archive, graph: IworkGraph): string {
  if (graph.xmlIndexText !== undefined && looksLikeXml(graph.xmlIndexText)) return graph.xmlIndexText;
  for (const [rawName, bytes] of archive.parts) {
    const name = rawName.toLowerCase();
    if (!(name.endsWith('index.xml') || name.endsWith('index.apxl') || name.endsWith('index.apxl.gz') || name.endsWith('index.xml.gz'))) {
      continue;
    }
    let payload = bytes;
    if (payload.length >= 2 && payload[0] === 0x1f && payload[1] === 0x8b) {
      try {
        payload = gunzipSync(payload);
      } catch {
        continue;
      }
    }
    const text = strFromU8(payload);
    if (looksLikeXml(text)) return text;
  }
  if (graph.xmlIndexText !== undefined && graph.xmlIndexText.length >= 2) {
    try {
      const raw = new TextEncoder().encode(graph.xmlIndexText);
      if (raw[0] === 0x1f && raw[1] === 0x8b) return strFromU8(gunzipSync(raw));
    } catch {
      /* ignore */
    }
  }
  return graph.xmlIndexText ?? '';
}

function walkXml(
  el: XmlElement,
  fn: (el: XmlElement, stack: readonly XmlElement[]) => void,
  stack: XmlElement[] = [],
): void {
  fn(el, stack);
  stack.push(el);
  for (const child of el.children) {
    if (child.type === 'element') walkXml(child, fn, stack);
  }
  stack.pop();
}

function isInside(stack: readonly XmlElement[], localNames: readonly string[]): boolean {
  return stack.some((e) => localNames.includes(e.localName));
}

function sfaId(el: XmlElement): string | undefined {
  return getAttrLocal(el, 'ID');
}

function sfaIdref(el: XmlElement): string | undefined {
  return getAttrLocal(el, 'IDREF');
}

function buildIdMap(root: XmlElement): Map<string, XmlElement> {
  const map = new Map<string, XmlElement>();
  walkXml(root, (el) => {
    const id = sfaId(el);
    if (id !== undefined && !map.has(id)) map.set(id, el);
  });
  return map;
}

function resolveRef(el: XmlElement | undefined, idMap: Map<string, XmlElement>): XmlElement | undefined {
  if (el === undefined) return undefined;
  const ref = sfaIdref(el) ?? getAttrLocal(el, 'parent-ident') ?? getAttrLocal(el, 'ident');
  if (ref !== undefined) {
    const hit = idMap.get(ref);
    if (hit !== undefined) return hit;
  }
  for (const child of el.children) {
    if (child.type === 'element' && (child.localName.endsWith('-ref') || child.localName === 'parent-ref')) {
      const idref = sfaIdref(child);
      if (idref !== undefined) {
        const hit = idMap.get(idref);
        if (hit !== undefined) return hit;
      }
    }
  }
  return el;
}

function firstChildLocal(el: XmlElement, localName: string): XmlElement | undefined {
  return childElements(el).find((c) => c.localName === localName);
}

function propElement(map: XmlElement | undefined, localName: string): XmlElement | undefined {
  if (map === undefined) return undefined;
  return childElements(map).find((c) => c.localName === localName);
}

function propString(map: XmlElement | undefined, localName: string): string | undefined {
  const el = propElement(map, localName);
  if (el === undefined) return undefined;
  const strEl = childElements(el).find((c) => c.localName === 'string');
  const attr = getAttrLocal(strEl, 'string') ?? getAttrLocal(el, 'string');
  if (attr !== undefined) return attr;
  const text = textContent(el).trim();
  return text === '' ? undefined : text;
}

function propNumber(map: XmlElement | undefined, localName: string): number | undefined {
  const el = propElement(map, localName);
  if (el === undefined) return undefined;
  const numEl = childElements(el).find((c) => c.localName === 'number');
  const raw = getAttrLocal(numEl, 'number') ?? getAttrLocal(el, 'number') ?? getAttrLocal(el, 's');
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function propBool(map: XmlElement | undefined, localName: string): boolean | undefined {
  const n = propNumber(map, localName);
  if (n !== undefined) return n !== 0;
  const el = propElement(map, localName);
  if (el === undefined) return undefined;
  if (childElements(el).some((c) => c.localName === 'true')) return true;
  if (childElements(el).some((c) => c.localName === 'false')) return false;
  return undefined;
}

function cssColorFromSf(el: XmlElement | undefined): string | undefined {
  if (el === undefined) return undefined;
  const colorEl =
    el.localName === 'color' ? el : childElements(el).find((c) => c.localName === 'color') ?? el;
  const hex = getAttrLocal(colorEl, 'hex') ?? getAttrLocal(colorEl, 'w');
  if (hex !== undefined && /^#?[0-9a-fA-F]{6}$/.test(hex)) {
    return hex.startsWith('#') ? hex.toLowerCase() : `#${hex.toLowerCase()}`;
  }
  const r = getAttrLocal(colorEl, 'r') ?? getAttrLocal(colorEl, 'red');
  const g = getAttrLocal(colorEl, 'g') ?? getAttrLocal(colorEl, 'green');
  const b = getAttrLocal(colorEl, 'b') ?? getAttrLocal(colorEl, 'blue');
  if (r !== undefined && g !== undefined && b !== undefined) {
    const toByte = (v: string): number => {
      const n = Number(v);
      if (!Number.isFinite(n)) return 0;
      return n <= 1 ? Math.round(n * 255) : Math.round(n);
    };
    const h = (n: number): string => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
    return `#${h(toByte(r))}${h(toByte(g))}${h(toByte(b))}`;
  }
  return undefined;
}

interface LegacyStyle {
  readonly name?: string;
  readonly ident?: string;
  readonly parentIdent?: string;
  readonly para: ParagraphStyle;
  readonly run: RunStyle;
  readonly headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
}

function parseLegacyStyleEl(el: XmlElement): LegacyStyle {
  const name = getAttrLocal(el, 'name');
  const ident = getAttrLocal(el, 'ident');
  const parentIdent = getAttrLocal(el, 'parent-ident');
  const map = firstChildLocal(el, 'property-map');
  const run: { -readonly [K in keyof RunStyle]?: RunStyle[K] } = {};
  const para: { -readonly [K in keyof ParagraphStyle]?: ParagraphStyle[K] } = {};
  const family = propString(map, 'fontName');
  if (family !== undefined) run.fontFamily = family;
  const size = propNumber(map, 'fontSize');
  if (size !== undefined) run.fontSizePt = size;
  const bold = propBool(map, 'bold');
  if (bold !== undefined) run.bold = bold;
  const italic = propBool(map, 'italic');
  if (italic !== undefined) run.italic = italic;
  const underline = propNumber(map, 'underline') ?? (propBool(map, 'word_underline') ? 1 : undefined);
  if (underline !== undefined) run.underline = underline === 0 ? 'none' : underline >= 2 ? 'double' : 'single';
  const strike = propNumber(map, 'strikethru') ?? propNumber(map, 'strikethrough');
  if (strike !== undefined) run.strikethrough = strike === 0 ? 'none' : strike >= 2 ? 'double' : 'single';
  const color = cssColorFromSf(propElement(map, 'fontColor'));
  if (color !== undefined) run.color = color;
  const alignEl = propElement(map, 'alignment');
  const alignRaw = getAttrLocal(alignEl, 'val') ?? getAttrLocal(alignEl, 's') ?? propNumber(map, 'alignment');
  if (typeof alignRaw === 'number') {
    para.alignment = (['left', 'right', 'center', 'justify', 'left'] as const)[alignRaw] ?? 'left';
  } else if (typeof alignRaw === 'string') {
    const v = alignRaw.toLowerCase();
    if (v === 'left' || v === 'center' || v === 'right' || v === 'justify') para.alignment = v;
  }
  const spaceBefore = propNumber(map, 'spaceBefore');
  if (spaceBefore !== undefined) para.spaceBeforePt = spaceBefore;
  const spaceAfter = propNumber(map, 'spaceAfter');
  if (spaceAfter !== undefined) para.spaceAfterPt = spaceAfter;
  const leftInd = propNumber(map, 'leftIndent');
  if (leftInd !== undefined) para.indentLeftPt = leftInd;
  const rightInd = propNumber(map, 'rightIndent');
  if (rightInd !== undefined) para.indentRightPt = rightInd;
  const firstInd = propNumber(map, 'firstLineIndent');
  if (firstInd !== undefined) para.firstLineIndentPt = firstInd;
  const outline = propNumber(map, 'outlineLevel');
  let headingLevel = headingLevelFromStyleName(name, run);
  if (headingLevel === undefined && outline !== undefined && outline >= 1 && outline <= 6) {
    headingLevel = outline as 1 | 2 | 3 | 4 | 5 | 6;
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(ident !== undefined ? { ident } : {}),
    ...(parentIdent !== undefined ? { parentIdent } : {}),
    para,
    run,
    ...(headingLevel !== undefined ? { headingLevel } : {}),
  };
}

function resolveLegacyStyle(
  ident: string | undefined,
  styles: Map<string, LegacyStyle>,
  stack: string[] = [],
): LegacyStyle {
  const empty: LegacyStyle = { para: {}, run: {} };
  if (ident === undefined || ident === '') return empty;
  if (stack.includes(ident)) return empty;
  const direct = styles.get(ident);
  if (direct === undefined) return empty;
  const parent = resolveLegacyStyle(direct.parentIdent, styles, [...stack, ident]);
  const name = direct.name ?? parent.name;
  const identOut = direct.ident ?? parent.ident;
  const parentIdent = direct.parentIdent ?? parent.parentIdent;
  const headingLevel = direct.headingLevel ?? parent.headingLevel;
  return {
    ...(name !== undefined ? { name } : {}),
    ...(identOut !== undefined ? { ident: identOut } : {}),
    ...(parentIdent !== undefined ? { parentIdent } : {}),
    para: { ...parent.para, ...direct.para },
    run: { ...parent.run, ...direct.run },
    ...(headingLevel !== undefined ? { headingLevel } : {}),
  };
}

function parseLegacyStyles(root: XmlElement, idMap: Map<string, XmlElement>): Map<string, LegacyStyle> {
  const styles = new Map<string, LegacyStyle>();
  walkXml(root, (el) => {
    if (el.localName !== 'paragraphstyle' && el.localName !== 'characterstyle') return;
    const parsed = parseLegacyStyleEl(el);
    const keys = [sfaId(el), parsed.ident, parsed.name].filter((k): k is string => k !== undefined);
    for (const k of keys) {
      if (!styles.has(k)) styles.set(k, parsed);
    }
  });
  for (const [k, v] of [...styles.entries()]) {
    if (v.parentIdent !== undefined && !styles.has(v.parentIdent)) {
      const hit = idMap.get(v.parentIdent);
      if (hit !== undefined) {
        const parsed = parseLegacyStyleEl(hit);
        if (parsed.ident !== undefined) styles.set(parsed.ident, parsed);
        const id = sfaId(hit);
        if (id !== undefined) styles.set(id, parsed);
      }
    }
    styles.set(k, v);
  }
  return styles;
}

function pageSetupFromXml(root: XmlElement): PageSetup {
  let widthPt = US_LETTER.widthPt;
  let heightPt = US_LETTER.heightPt;
  let margins: BoxSpacingPt = { ...US_LETTER.marginsPt };
  let headerDistancePt = US_LETTER.headerDistancePt;
  let footerDistancePt = US_LETTER.footerDistancePt;
  walkXml(root, (el) => {
    if (el.localName === 'page-size') {
      const w = Number(getAttrLocal(el, 'w') ?? getAttrLocal(el, 'width') ?? getAttrLocal(el, 'sf:w'));
      const h = Number(getAttrLocal(el, 'h') ?? getAttrLocal(el, 'height'));
      if (Number.isFinite(w) && w > 0) widthPt = w;
      if (Number.isFinite(h) && h > 0) heightPt = h;
    }
    if (el.localName === 'page-margins') {
      const num = (name: string, fallback: number): number => {
        const v = Number(getAttrLocal(el, name));
        return Number.isFinite(v) ? v : fallback;
      };
      margins = {
        top: num('top', margins.top),
        right: num('right', margins.right),
        bottom: num('bottom', margins.bottom),
        left: num('left', margins.left),
      };
      headerDistancePt = num('header', headerDistancePt);
      footerDistancePt = num('footer', footerDistancePt);
    }
  });
  return {
    ...US_LETTER,
    widthPt,
    heightPt,
    orientation: widthPt > heightPt ? 'landscape' : 'portrait',
    marginsPt: margins,
    headerDistancePt,
    footerDistancePt,
  };
}

function mediaFromArchive(archive: Archive, pathHint: string | undefined): { bytes: Uint8Array; fileName: string } | undefined {
  if (pathHint === undefined || pathHint === '') return undefined;
  const normalized = pathHint.replace(/^\/+/, '');
  const lower = normalized.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  for (const [name, bytes] of archive.parts) {
    const n = name.toLowerCase();
    if (n === lower || n.endsWith('/' + lower) || n.endsWith('/' + base) || n === base) {
      return { bytes, fileName: name.split('/').pop() ?? name };
    }
  }
  return undefined;
}

function parseLegacyInlines(
  el: XmlElement,
  run: RunStyle,
  archive: Archive,
  idMap: Map<string, XmlElement>,
  styles: Map<string, LegacyStyle>,
  fonts: Set<string>,
  assets: Record<string, AssetEntry>,
  footnotes: Record<string, FootnoteEntry>,
  comments: Record<string, CommentEntry>,
  counters: { footnote: number; comment: number; image: number },
  hoist: BlockNode[],
): InlineNode[] {
  const out: InlineNode[] = [];
  const pushText = (text: string, style: RunStyle): void => {
    const cleaned = stripTswpControls(text);
    if (cleaned === '') return;
    if (style.fontFamily !== undefined) fonts.add(style.fontFamily);
    out.push({ kind: 'text', text: cleaned, style });
  };
  for (const child of el.children) {
    if (child.type === 'text') {
      pushText(child.text, run);
      continue;
    }
    const styleIdent = getAttrLocal(child, 'style');
    const childStyle = resolveLegacyStyle(styleIdent, styles);
    const nextRun = { ...run, ...childStyle.run };
    switch (child.localName) {
      case 'span':
        out.push(
          ...parseLegacyInlines(child, nextRun, archive, idMap, styles, fonts, assets, footnotes, comments, counters, hoist),
        );
        break;
      case 'link': {
        const hrefRaw = getAttrLocal(child, 'href') ?? getAttrLocal(child, 'url') ?? getAttrLocal(child, 'target');
        const kids = parseLegacyInlines(child, nextRun, archive, idMap, styles, fonts, assets, footnotes, comments, counters, hoist);
        const safe = sanitizeHref(hrefRaw);
        if (safe !== null) {
          out.push({ kind: 'hyperlink', href: safe, external: !safe.startsWith('#'), children: kids });
        } else {
          out.push(...kids);
        }
        break;
      }
      case 'br':
      case 'crbr':
        out.push({ kind: 'break', breakType: 'line' });
        break;
      case 'pgbr':
        hoist.push({ kind: 'pageBreak' });
        break;
      case 'tab':
        out.push({ kind: 'tab' });
        break;
      case 'footnote-mark': {
        counters.footnote += 1;
        const mark = getAttrLocal(child, 'mark') ?? String(counters.footnote);
        const id = `fn${mark}`;
        if (footnotes[id] === undefined) {
          footnotes[id] = {
            id,
            kind: 'footnote',
            blocks: [{ kind: 'paragraph', style: {}, pagination: {}, children: [] }],
          };
        }
        out.push({ kind: 'footnoteRef', noteId: id, noteKind: 'footnote', marker: mark });
        break;
      }
      case 'footnote': {
        counters.footnote += 1;
        const mark = getAttrLocal(child, 'autonumber') ?? getAttrLocal(child, 'mark') ?? String(counters.footnote);
        const id = `fn${mark}`;
        const body = parseLegacyBlocks(child, archive, idMap, styles, fonts, assets, footnotes, comments, counters);
        footnotes[id] = {
          id,
          kind: 'footnote',
          blocks: body.length > 0 ? body : [{ kind: 'paragraph', style: {}, pagination: {}, children: [] }],
        };
        out.push({ kind: 'footnoteRef', noteId: id, noteKind: 'footnote', marker: mark });
        break;
      }
      case 'annotation': {
        counters.comment += 1;
        const id = getAttrLocal(child, 'target') ?? `c${counters.comment}`;
        comments[id] = { id, text: textContent(child).replace(/\s+/g, ' ').trim() };
        out.push(
          ...parseLegacyInlines(child, nextRun, archive, idMap, styles, fonts, assets, footnotes, comments, counters, hoist),
        );
        break;
      }
      case 'attachment':
      case 'image':
      case 'media':
      case 'image-media': {
        const table = findDescendantLocal(child, 'tabular-info') ?? findDescendantLocal(child, 'grid');
        if (table !== undefined) {
          const tbl = parseLegacyTable(table, archive, idMap, styles, fonts, assets, footnotes, comments, counters);
          if (tbl !== undefined) hoist.push(tbl);
          break;
        }
        const image = parseLegacyImage(child, archive, assets, counters);
        if (image !== undefined) out.push(image);
        break;
      }
      case 'tabular-info': {
        const tbl = parseLegacyTable(child, archive, idMap, styles, fonts, assets, footnotes, comments, counters);
        if (tbl !== undefined) hoist.push(tbl);
        break;
      }
      default:
        out.push(
          ...parseLegacyInlines(child, nextRun, archive, idMap, styles, fonts, assets, footnotes, comments, counters, hoist),
        );
        break;
    }
  }
  return out;
}

function findDescendantLocal(el: XmlElement, localName: string): XmlElement | undefined {
  if (el.localName === localName) return el;
  for (const c of el.children) {
    if (c.type !== 'element') continue;
    const hit = findDescendantLocal(c, localName);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function parseLegacyImage(
  el: XmlElement,
  archive: Archive,
  assets: Record<string, AssetEntry>,
  counters: { image: number },
): ImageNode | undefined {
  let path: string | undefined;
  walkXml(el, (node) => {
    if (path !== undefined) return;
    path = getAttrLocal(node, 'path') ?? getAttrLocal(node, 'src');
  });
  const media = mediaFromArchive(archive, path);
  if (media === undefined) return undefined;
  counters.image += 1;
  const id = `iwork-legacy-image-${counters.image}`;
  assets[id] = {
    id,
    mimeType: media.fileName.toLowerCase().endsWith('.png')
      ? 'image/png'
      : media.fileName.toLowerCase().endsWith('.jpg') || media.fileName.toLowerCase().endsWith('.jpeg')
        ? 'image/jpeg'
        : 'application/octet-stream',
    bytes: media.bytes,
    fileName: media.fileName,
  };
  return { kind: 'image', assetId: id, alt: media.fileName };
}

function cellText(el: XmlElement): string {
  const ct = childElements(el).find((c) => c.localName === 'ct' || c.localName === 'n' || c.localName === 'd');
  if (ct !== undefined) {
    return getAttrLocal(ct, 's') ?? getAttrLocal(ct, 'number') ?? textContent(ct);
  }
  return getAttrLocal(el, 's') ?? textContent(el);
}

function parseLegacyTable(
  el: XmlElement,
  archive: Archive,
  idMap: Map<string, XmlElement>,
  styles: Map<string, LegacyStyle>,
  fonts: Set<string>,
  assets: Record<string, AssetEntry>,
  footnotes: Record<string, FootnoteEntry>,
  comments: Record<string, CommentEntry>,
  counters: { footnote: number; comment: number; image: number },
): TableBlock | undefined {
  const grid = el.localName === 'grid' ? el : findDescendantLocal(el, 'grid');
  const cells: XmlElement[] = [];
  walkXml(grid ?? el, (node) => {
    if (node.localName === 't' || node.localName === 'n' || node.localName === 'd' || node.localName === 'g') {
      if (node !== grid) cells.push(node);
    }
  });
  const numcols = Number(getAttrLocal(grid ?? el, 'numcols') ?? getAttrLocal(el, 'numcols') ?? 0);
  const numrows = Number(getAttrLocal(grid ?? el, 'numrows') ?? getAttrLocal(el, 'numrows') ?? 0);
  const cols = numcols > 0 ? numcols : cells.length > 0 ? cells.length : 1;
  const rowsCount = numrows > 0 ? numrows : Math.max(1, Math.ceil(cells.length / cols));
  if (cells.length === 0 && rowsCount === 0) return undefined;
  const rows = Array.from({ length: rowsCount }, (_, r) => ({
    isHeader: r === 0,
    cantSplit: false,
    cells: Array.from({ length: cols }, (_, c) => {
      const cellEl = cells[r * cols + c];
      const text = cellEl !== undefined ? cellText(cellEl) : '';
      const para: ParagraphBlock = {
        kind: 'paragraph',
        style: {},
        pagination: {},
        children: text.trim() === '' ? [] : [{ kind: 'text', text: text.trim(), style: {} }],
      };
      const widthRaw = cellEl !== undefined ? Number(getAttrLocal(cellEl, 'w')) : Number.NaN;
      return {
        colSpan: 1,
        rowSpan: 1,
        ...(Number.isFinite(widthRaw) ? { widthPt: widthRaw } : {}),
        blocks: [para],
      };
    }),
  }));
  void archive;
  void idMap;
  void styles;
  void fonts;
  void assets;
  void footnotes;
  void comments;
  void counters;
  return {
    kind: 'table',
    columnWidthsPt: Array.from({ length: cols }, (_, i) => rows[0]?.cells[i]?.widthPt ?? 72),
    rows,
  };
}

function parseLegacyBlocks(
  container: XmlElement,
  archive: Archive,
  idMap: Map<string, XmlElement>,
  styles: Map<string, LegacyStyle>,
  fonts: Set<string>,
  assets: Record<string, AssetEntry>,
  footnotes: Record<string, FootnoteEntry>,
  comments: Record<string, CommentEntry>,
  counters: { footnote: number; comment: number; image: number },
): BlockNode[] {
  const blocks: BlockNode[] = [];
  const paragraphs = (el: XmlElement): void => {
    for (const child of el.children) {
      if (child.type !== 'element') continue;
      if (child.localName === 'p') {
        const ident = getAttrLocal(child, 'style');
        const st = resolveLegacyStyle(ident, styles);
        if (st.run.fontFamily !== undefined) fonts.add(st.run.fontFamily);
        const hoist: BlockNode[] = [];
        const inlines = parseLegacyInlines(
          child,
          st.run,
          archive,
          idMap,
          styles,
          fonts,
          assets,
          footnotes,
          comments,
          counters,
          hoist,
        );
        blocks.push({
          kind: 'paragraph',
          ...(st.headingLevel !== undefined ? { headingLevel: st.headingLevel } : {}),
          ...(st.ident !== undefined ? { styleId: st.ident } : {}),
          style: st.para,
          pagination: {},
          children: inlines,
        });
        blocks.push(...hoist);
      } else if (
        child.localName === 'tabular-info' ||
        child.localName === 'grid' ||
        child.localName === 'attachment'
      ) {
        const tbl = parseLegacyTable(child, archive, idMap, styles, fonts, assets, footnotes, comments, counters);
        if (tbl !== undefined) blocks.push(tbl);
        else {
          const image = parseLegacyImage(child, archive, assets, counters);
          if (image !== undefined) {
            blocks.push({ kind: 'paragraph', style: {}, pagination: {}, children: [image] });
          }
        }
      } else if (
        child.localName === 'text-body' ||
        child.localName === 'text-storage' ||
        child.localName === 'section' ||
        child.localName === 'page-group'
      ) {
        paragraphs(child);
      } else if (
        !['stylesheet', 'headers', 'footers', 'annotation'].includes(child.localName) &&
        (findDescendantLocal(child, 'p') !== undefined ||
          findDescendantLocal(child, 'attachment') !== undefined ||
          findDescendantLocal(child, 'tabular-info') !== undefined)
      ) {
        paragraphs(child);
      }
    }
  };
  paragraphs(container);
  return blocks;
}

function parseLegacyXml(archive: Archive, graph: IworkGraph, options: ParseOptions, diag: DiagnosticCollector): FlowDocumentIR {
  const xmlText = readLegacyXmlText(archive, graph);
  if (!looksLikeXml(xmlText)) {
    throw new DocumentParseError('MALFORMED_XML', 'Legacy iWork index.xml is missing or unreadable', {
      part: 'index.xml',
    });
  }
  const root = parseXml(xmlText, 'index.xml');
  const idMap = buildIdMap(root);
  const styles = parseLegacyStyles(root, idMap);
  const fonts = new Set<string>();
  const assets: Record<string, AssetEntry> = {};
  const footnotes: Record<string, FootnoteEntry> = {};
  const comments: Record<string, CommentEntry> = {};
  const counters = { footnote: 0, comment: 0, image: 0 };

  let bodyEl: XmlElement | undefined;
  let headerEl: XmlElement | undefined;
  let footerEl: XmlElement | undefined;
  walkXml(root, (el, stack) => {
    if (el.localName !== 'text-body') return;
    if (isInside(stack, ['headers'])) {
      if (headerEl === undefined) headerEl = el;
      return;
    }
    if (isInside(stack, ['footers'])) {
      if (footerEl === undefined) footerEl = el;
      return;
    }
    if (isInside(stack, ['annotation'])) return;
    const storage = [...stack].reverse().find((s) => s.localName === 'text-storage');
    const kind = storage !== undefined ? getAttrLocal(storage, 'kind') : undefined;
    if (kind === 'textbox' || kind === 'cell' || kind === 'footnote') return;
    if (bodyEl === undefined) bodyEl = el;
  });

  const blocks = bodyEl !== undefined
    ? parseLegacyBlocks(bodyEl, archive, idMap, styles, fonts, assets, footnotes, comments, counters)
    : parseLegacyBlocks(root, archive, idMap, styles, fonts, assets, footnotes, comments, counters);

  // Floating page-group textboxes / tables not already in the main body.
  walkXml(root, (el, stack) => {
    if (el.localName !== 'page-group') return;
    void stack;
    const extra = parseLegacyBlocks(el, archive, idMap, styles, fonts, assets, footnotes, comments, counters);
    for (const b of extra) {
      if (b.kind === 'paragraph') {
        const text = b.children
          .map((n) => (n.kind === 'text' ? n.text : ''))
          .join('');
        const already = blocks.some(
          (x) =>
            x.kind === 'paragraph' &&
            x.children.map((n) => (n.kind === 'text' ? n.text : '')).join('') === text &&
            text !== '',
        );
        if (!already) blocks.push(b);
      } else {
        blocks.push(b);
      }
    }
  });

  const headerBlocks =
    headerEl !== undefined
      ? parseLegacyBlocks(headerEl, archive, idMap, styles, fonts, assets, footnotes, comments, counters)
      : [];
  const footerBlocks =
    footerEl !== undefined
      ? parseLegacyBlocks(footerEl, archive, idMap, styles, fonts, assets, footnotes, comments, counters)
      : [];

  // Collect annotations even if they sit outside the body walk.
  walkXml(root, (el) => {
    if (el.localName !== 'annotation') return;
    const id = getAttrLocal(el, 'target') ?? `c${Object.keys(comments).length + 1}`;
    if (comments[id] === undefined) {
      comments[id] = { id, text: textContent(el).replace(/\s+/g, ' ').trim() };
    }
  });
  walkXml(root, (el) => {
    if (el.localName !== 'footnote') return;
    const mark = getAttrLocal(el, 'autonumber') ?? getAttrLocal(el, 'mark');
    if (mark === undefined) return;
    const id = `fn${mark}`;
    if (footnotes[id] === undefined) {
      const body = parseLegacyBlocks(el, archive, idMap, styles, fonts, assets, footnotes, comments, counters);
      footnotes[id] = {
        id,
        kind: 'footnote',
        blocks: body.length > 0 ? body : [{ kind: 'paragraph', style: {}, pagination: {}, children: [] }],
      };
    }
  });

  const ctx: TswpContext = {
    graph,
    assets,
    footnotes,
    comments,
    fonts,
    seenDrawables: new Set(),
    diag,
    footnoteCounter: counters.footnote,
  };
  const pageSetup = pageSetupFromXml(root);
  const header: HeaderFooterSet | undefined = headerBlocks.length > 0 ? { defaultBlocks: headerBlocks } : undefined;
  const footer: HeaderFooterSet | undefined = footerBlocks.length > 0 ? { defaultBlocks: footerBlocks } : undefined;
  return finishDocument(graph, options, diag, ctx, pageSetup, blocks, header, footer);
}

function inferTitle(blocks: readonly BlockNode[], metadataTitle: string | undefined): string | undefined {
  if (metadataTitle !== undefined && metadataTitle !== '') return metadataTitle;
  for (const b of blocks) {
    if (b.kind !== 'paragraph') continue;
    const text = b.children
      .flatMap((n) => {
        if (n.kind === 'text') return [n.text];
        if (n.kind === 'hyperlink') return n.children.map((c) => (c.kind === 'text' ? c.text : ''));
        return [];
      })
      .join('')
      .trim();
    if (text !== '') return text.slice(0, 200);
  }
  return undefined;
}

function finishDocument(
  graph: IworkGraph,
  options: ParseOptions,
  diag: DiagnosticCollector,
  ctx: TswpContext,
  pageSetup: PageSetup,
  blocks: BlockNode[],
  header: HeaderFooterSet | undefined,
  footer: HeaderFooterSet | undefined,
): FlowDocumentIR {
  const title = inferTitle(blocks, graph.metadata.title);
  const metadata = title !== undefined && graph.metadata.title === undefined ? { ...graph.metadata, title } : graph.metadata;

  const detector = new ScriptDetector();
  collectText(blocks, detector);
  if (header?.defaultBlocks !== undefined) collectText(header.defaultBlocks, detector);
  if (footer?.defaultBlocks !== undefined) collectText(footer.defaultBlocks, detector);
  for (const note of Object.values(ctx.footnotes)) collectText(note.blocks, detector);

  const draft: FlowDocumentIR = {
    kind: 'flow',
    format: 'pages',
    metadata,
    fonts: fontsOf(ctx.fonts),
    detectedScripts: detector.result(),
    assets: ctx.assets,
    diagnostics: [],
    sections: [
      {
        id: 's1',
        pageSetup,
        ...(header !== undefined ? { header } : {}),
        ...(footer !== undefined ? { footer } : {}),
        blocks,
      },
    ],
    footnotes: ctx.footnotes,
    ...(Object.keys(ctx.comments).length > 0 ? { comments: ctx.comments } : {}),
  };

  const violations = collectIRViolations(draft);
  if (violations.length > 0) {
    if (options.strict) throw new IRValidationError(violations);
    for (const v of violations) diag.error('IR_INVARIANT', 'Index/Document.iwa', v);
  }
  return { ...draft, diagnostics: diag.toArray() };
}

export function parsePages(bytes: Uint8Array, options: ParseOptions = {}): FlowDocumentIR {
  return parsePagesArchive(readArchive(bytes, options.limits), options);
}

export function parsePagesArchive(archive: Archive, options: ParseOptions = {}): FlowDocumentIR {
  const diag = new DiagnosticCollector();
  const graph = loadIworkGraph(archive, options.limits);
  if (graph.era === 'iwork-09-xml') {
    return parseLegacyXml(archive, graph, options, diag);
  }
  if (graph.era === 'iwork-13-iwa' || graph.era === 'iwork-18-indexzip') {
    return parseModernIwa(graph, options, diag);
  }
  throw new DocumentParseError('UNSUPPORTED_FORMAT', `Unsupported iWork Pages era: ${graph.era}`);
}
