import type { DiagnosticCollector } from '../../diagnostics.js';
import type {
  AssetEntry,
  BlockNode,
  CommentEntry,
  FootnoteEntry,
  FootnoteRefNode,
  HyperlinkNode,
  ImageNode,
  InlineNode,
  ParagraphBlock,
  ParagraphStyle,
  RunStyle,
  TableBlock,
  TextAlignment,
  TextRunNode,
} from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import type { IworkGraph } from './container.js';
import {
  decodeProtoFields,
  getBytes,
  getField,
  getFields,
  getFloat,
  getRefId,
  getString,
  getUint,
  type IwaArchiveObject,
  type ProtoField,
} from './protobuf.js';
import {
  IWORK_MESSAGE_TYPES,
  parseTsdGeometry,
  parseTsdImageDataRef,
  parseTspColor,
  parseTstTable,
} from './tsd.js';

export interface TswpContext {
  readonly graph: IworkGraph;
  readonly assets: Record<string, AssetEntry>;
  readonly footnotes: Record<string, FootnoteEntry>;
  readonly comments: Record<string, CommentEntry>;
  readonly fonts: Set<string>;
  readonly seenDrawables: Set<number>;
  readonly diag: DiagnosticCollector;
  footnoteCounter: number;
}

export interface ResolvedTswpStyle {
  readonly name?: string;
  readonly headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  readonly para: ParagraphStyle;
  readonly run: RunStyle;
}

interface AttrEntry {
  readonly index: number;
  readonly refId?: number;
  readonly intValue?: number;
}

const PARA_BREAK = '\n';
const SOFT_BREAK = '\u2028';
const SECTION_BREAK = '\u0004';
const PAGE_BREAK_A = '\u0005';
const PAGE_BREAK_B = '\u000C';
const COLUMN_BREAK = '\u000B';
const TAB = '\u0009';
const OBJECT_REPLACEMENT = '\uFFFC';

const CONTROL_IN_TEXT = /[\u0000-\u001F\uFFFC\u2028]/g;

const ALIGNMENT: readonly TextAlignment[] = ['left', 'right', 'center', 'justify', 'left'];

function safeDecode(bytes: Uint8Array | undefined): ProtoField[] {
  if (bytes === undefined || bytes.length === 0) return [];
  try {
    return decodeProtoFields(bytes);
  } catch {
    return [];
  }
}

function safeRef(fields: readonly ProtoField[], fieldNumber: number): number | undefined {
  try {
    return getRefId(fields, fieldNumber);
  } catch {
    return undefined;
  }
}

function messageType(obj: IwaArchiveObject | undefined): number | undefined {
  return obj?.messages[0]?.type;
}

function objectOf(graph: IworkGraph, id: number | undefined): IwaArchiveObject | undefined {
  return id === undefined ? undefined : graph.objects.get(id);
}

function primaryFields(obj: IwaArchiveObject | undefined): readonly ProtoField[] {
  return obj?.messages[0]?.fields ?? [];
}

function concatStorageText(fields: readonly ProtoField[]): string {
  const chunks: string[] = [];
  for (const f of getFields(fields, 3)) {
    if (f.wireType === 2 && f.bytes !== undefined) {
      chunks.push(new TextDecoder('utf-8').decode(f.bytes));
    }
  }
  return chunks.join('');
}

function parseAttributeTable(tableBytes: Uint8Array | undefined): AttrEntry[] {
  const inner = safeDecode(tableBytes);
  const out: AttrEntry[] = [];
  for (const entry of getFields(inner, 1)) {
    const ef = safeDecode(entry.bytes);
    if (ef.length === 0) continue;
    const index = getUint(ef, 1);
    if (index === undefined) continue;
    const refId = safeRef(ef, 2);
    const intValue = getUint(ef, 2);
    out.push({
      index,
      ...(refId !== undefined ? { refId } : {}),
      ...(intValue !== undefined && refId === undefined ? { intValue } : {}),
    });
  }
  return out;
}

function lookupAttr(table: readonly AttrEntry[], charIndex: number): AttrEntry | undefined {
  let found: AttrEntry | undefined;
  for (const e of table) {
    if (e.index > charIndex) break;
    found = e;
  }
  return found;
}

export function stripTswpControls(text: string): string {
  return text.replace(CONTROL_IN_TEXT, '');
}

export function headingLevelFromStyleName(
  name: string | undefined,
  run: RunStyle,
): 1 | 2 | 3 | 4 | 5 | 6 | undefined {
  if (name !== undefined && name !== '') {
    const trimmed = name.trim();
    const numbered = /^(?:heading|titel|titre|überschrift|kop)\s*([1-6])\b/i.exec(trimmed);
    if (numbered) return Number(numbered[1]) as 1 | 2 | 3 | 4 | 5 | 6;
    if (/^title\b/i.test(trimmed) || /^titel\b/i.test(trimmed)) return 1;
    if (/^subtitle\b/i.test(trimmed) || /^untertitel\b/i.test(trimmed)) return 2;
    if (/^heading\b/i.test(trimmed) || /^überschrift\b/i.test(trimmed)) return 1;
  }
  const size = run.fontSizePt;
  if (run.bold === true && size !== undefined) {
    if (size >= 26) return 1;
    if (size >= 20) return 2;
    if (size >= 16) return 3;
    if (size >= 14) return 4;
  }
  return undefined;
}

function mergeRun(base: RunStyle, overlay: RunStyle): RunStyle {
  return {
    ...base,
    ...overlay,
    ...(overlay.fontFamily === undefined && base.fontFamily !== undefined ? { fontFamily: base.fontFamily } : {}),
    ...(overlay.fontSizePt === undefined && base.fontSizePt !== undefined ? { fontSizePt: base.fontSizePt } : {}),
    ...(overlay.bold === undefined && base.bold !== undefined ? { bold: base.bold } : {}),
    ...(overlay.italic === undefined && base.italic !== undefined ? { italic: base.italic } : {}),
    ...(overlay.underline === undefined && base.underline !== undefined ? { underline: base.underline } : {}),
    ...(overlay.strikethrough === undefined && base.strikethrough !== undefined
      ? { strikethrough: base.strikethrough }
      : {}),
    ...(overlay.color === undefined && base.color !== undefined ? { color: base.color } : {}),
    ...(overlay.backgroundColor === undefined && base.backgroundColor !== undefined
      ? { backgroundColor: base.backgroundColor }
      : {}),
    ...(overlay.verticalAlign === undefined && base.verticalAlign !== undefined
      ? { verticalAlign: base.verticalAlign }
      : {}),
    ...(overlay.letterSpacingPt === undefined && base.letterSpacingPt !== undefined
      ? { letterSpacingPt: base.letterSpacingPt }
      : {}),
  };
}

function mergePara(base: ParagraphStyle, overlay: ParagraphStyle): ParagraphStyle {
  return { ...base, ...overlay };
}

function parseCharProps(fields: readonly ProtoField[]): RunStyle {
  const run: { -readonly [K in keyof RunStyle]?: RunStyle[K] } = {};
  if (getField(fields, 1) !== undefined) run.bold = getUint(fields, 1) !== 0;
  if (getField(fields, 2) !== undefined) run.italic = getUint(fields, 2) !== 0;
  const size = getFloat(fields, 3);
  if (size !== undefined && Number.isFinite(size) && size > 0) run.fontSizePt = size;
  const family = getString(fields, 5);
  if (family !== undefined && family !== '') run.fontFamily = family;
  const colorBytes = getBytes(fields, 7);
  if (colorBytes !== undefined) {
    const color = parseTspColor(colorBytes);
    if (color !== undefined) run.color = color;
  }
  const underline = getUint(fields, 11);
  if (underline !== undefined) {
    run.underline = underline === 0 ? 'none' : underline >= 2 ? 'double' : 'single';
  }
  // Field 12 is strikethru (0=none, 1=single, 2=double); field 13 is capitalization.
  const strike = getUint(fields, 12);
  if (strike !== undefined) {
    run.strikethrough = strike === 0 ? 'none' : strike >= 2 ? 'double' : 'single';
  }
  const bgBytes = getBytes(fields, 26);
  if (bgBytes !== undefined) {
    const bg = parseTspColor(bgBytes);
    if (bg !== undefined) run.backgroundColor = bg;
  }
  const baseline = getFloat(fields, 27) ?? getFloat(fields, 14);
  if (baseline !== undefined && baseline !== 0) run.baselineShiftPt = baseline;
  const tracking = getFloat(fields, 15);
  if (tracking !== undefined && tracking !== 0) run.letterSpacingPt = tracking;
  // TSWP.CharacterStylePropertiesArchive field 10 is superscript (0=none, 1=super, 2=sub);
  // field 16 is ligatures (commonly 1 by default on body styles).
  const valign = getUint(fields, 10);
  if (valign === 1) run.verticalAlign = 'superscript';
  else if (valign === 2) run.verticalAlign = 'subscript';
  return run;
}

function parseParaProps(fields: readonly ProtoField[]): ParagraphStyle {
  const para: { -readonly [K in keyof ParagraphStyle]?: ParagraphStyle[K] } = {};
  const align = getUint(fields, 1);
  if (align !== undefined) para.alignment = ALIGNMENT[align] ?? 'left';
  const first = getFloat(fields, 7);
  if (first !== undefined && first !== 0) para.firstLineIndentPt = first;
  const left = getFloat(fields, 11);
  if (left !== undefined && left !== 0) para.indentLeftPt = left;
  const right = getFloat(fields, 16);
  if (right !== undefined && right !== 0) para.indentRightPt = right;
  const spaceAfter = getFloat(fields, 18);
  if (spaceAfter !== undefined && spaceAfter !== 0 && spaceAfter !== 1) para.spaceAfterPt = spaceAfter;
  const spaceBefore = getFloat(fields, 19);
  if (spaceBefore !== undefined && spaceBefore !== 0) para.spaceBeforePt = spaceBefore;
  const lineBytes = getBytes(fields, 13);
  if (lineBytes !== undefined) {
    const lf = safeDecode(lineBytes);
    const amount = getFloat(lf, 2);
    const mode = getUint(lf, 1) ?? 0;
    if (amount !== undefined && amount > 0) {
      if (mode === 0) para.lineHeight = amount;
      else {
        para.lineHeightRule = mode === 2 ? 'exact' : 'atLeast';
        para.lineHeightPt = amount;
      }
    }
  }
  return para;
}

function styleSuperAndProps(obj: IwaArchiveObject): {
  superFields: readonly ProtoField[];
  charFields: readonly ProtoField[];
  paraFields: readonly ProtoField[];
} {
  const fields = primaryFields(obj);
  const superFields = safeDecode(getBytes(fields, 1));
  return {
    superFields,
    charFields: safeDecode(getBytes(fields, 11)),
    paraFields: safeDecode(getBytes(fields, 12)),
  };
}

const styleCache = new WeakMap<IworkGraph, Map<number, ResolvedTswpStyle>>();

function resolveStyle(graph: IworkGraph, id: number | undefined, stack: number[] = []): ResolvedTswpStyle {
  const empty: ResolvedTswpStyle = { para: {}, run: {} };
  if (id === undefined) return empty;
  let cache = styleCache.get(graph);
  if (cache === undefined) {
    cache = new Map();
    styleCache.set(graph, cache);
  }
  const cached = cache.get(id);
  if (cached !== undefined) return cached;
  if (stack.includes(id)) return empty;
  const obj = objectOf(graph, id);
  if (obj === undefined) return empty;

  const { superFields, charFields, paraFields } = styleSuperAndProps(obj);
  const parentId = safeRef(superFields, 3);
  const parent = resolveStyle(graph, parentId, [...stack, id]);
  const name = getString(superFields, 1) ?? getString(primaryFields(obj), 1);
  const run = mergeRun(parent.run, parseCharProps(charFields));
  const para = mergePara(parent.para, parseParaProps(paraFields));
  const headingLevel = headingLevelFromStyleName(name, run) ?? parent.headingLevel;
  const resolved: ResolvedTswpStyle = {
    ...(name !== undefined ? { name } : {}),
    ...(headingLevel !== undefined ? { headingLevel } : {}),
    para,
    run,
  };
  cache.set(id, resolved);
  return resolved;
}

function registerFont(ctx: TswpContext, run: RunStyle): void {
  if (run.fontFamily !== undefined && run.fontFamily !== '') ctx.fonts.add(run.fontFamily);
}

function emptyParagraph(style: ParagraphStyle = {}, headingLevel?: 1 | 2 | 3 | 4 | 5 | 6): ParagraphBlock {
  return {
    kind: 'paragraph',
    ...(headingLevel !== undefined ? { headingLevel } : {}),
    style,
    pagination: {},
    children: [],
  };
}

function textRun(text: string, style: RunStyle): TextRunNode | undefined {
  const cleaned = stripTswpControls(text);
  if (cleaned === '') return undefined;
  return { kind: 'text', text: cleaned, style };
}

function flushHyperlink(href: string | undefined, children: InlineNode[]): InlineNode[] {
  if (children.length === 0) return [];
  if (href === undefined) return children;
  const safe = sanitizeHref(href);
  if (safe === null) return children;
  const node: HyperlinkNode = {
    kind: 'hyperlink',
    href: safe,
    external: !safe.startsWith('#'),
    children,
  };
  return [node];
}

function tstToTable(parsed: ReturnType<typeof parseTstTable>, run: RunStyle): TableBlock {
  const columns = Math.max(parsed.columns, parsed.cells[0]?.length ?? 0, 1);
  const rows = parsed.cells.map((row, r) => ({
    isHeader: r < parsed.headerRows,
    cantSplit: false,
    cells: Array.from({ length: columns }, (_, c) => {
      const text = row[c] ?? '';
      const para: ParagraphBlock = {
        kind: 'paragraph',
        style: {},
        pagination: {},
        children: text === '' ? [] : [{ kind: 'text', text, style: run }],
      };
      return { colSpan: 1, rowSpan: 1, blocks: [para] };
    }),
  }));
  return {
    kind: 'table',
    ...(parsed.tableName !== undefined && parsed.tableName !== '' ? { caption: parsed.tableName } : {}),
    columnWidthsPt: Array.from({ length: columns }, () => 72),
    rows,
  };
}

function registerAsset(ctx: TswpContext, asset: AssetEntry): string {
  const existing = ctx.assets[asset.id];
  if (existing === undefined) ctx.assets[asset.id] = asset;
  return asset.id;
}

function imageFromDrawable(obj: IwaArchiveObject, ctx: TswpContext): ImageNode | undefined {
  const msg = obj.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.TSD_IMAGE) ?? obj.messages[0];
  if (msg === undefined) return undefined;
  const asset = parseTsdImageDataRef(msg.bytes, ctx.graph);
  if (asset === undefined) return undefined;
  const id = registerAsset(ctx, asset);
  const drawableFields = safeDecode(getBytes(msg.fields, 1));
  const geomBytes = getBytes(drawableFields, 1);
  const geom = geomBytes !== undefined ? parseTsdGeometry(geomBytes) : undefined;
  const image: ImageNode = {
    kind: 'image',
    assetId: id,
    alt: asset.fileName ?? 'image',
    ...(geom !== undefined && geom.widthPt > 0 ? { widthPt: geom.widthPt } : {}),
    ...(geom !== undefined && geom.heightPt > 0 ? { heightPt: geom.heightPt } : {}),
    ...(geom !== undefined && geom.angleDeg !== 0 ? { rotationDeg: geom.angleDeg } : {}),
  };
  return image;
}

function tableFromDrawable(obj: IwaArchiveObject, ctx: TswpContext, run: RunStyle): TableBlock | undefined {
  try {
    const parsed = parseTstTable(obj, ctx.graph);
    if (parsed.rows === 0 && parsed.columns === 0) return undefined;
    return tstToTable(parsed, run);
  } catch {
    return undefined;
  }
}

function shapeStorageId(obj: IwaArchiveObject): number | undefined {
  const fields = primaryFields(obj);
  return safeRef(fields, 2) ?? safeRef(fields, 5) ?? safeRef(fields, 15) ?? safeRef(fields, 1);
}

export function blocksFromDrawable(
  obj: IwaArchiveObject | undefined,
  ctx: TswpContext,
  run: RunStyle = {},
): BlockNode[] {
  if (obj === undefined) return [];
  if (ctx.seenDrawables.has(obj.identifier)) return [];
  ctx.seenDrawables.add(obj.identifier);
  const type = messageType(obj);
  if (type === IWORK_MESSAGE_TYPES.TSD_IMAGE) {
    const image = imageFromDrawable(obj, ctx);
    if (image === undefined) return [];
    return [{ kind: 'paragraph', style: {}, pagination: {}, children: [image] }];
  }
  if (
    type === IWORK_MESSAGE_TYPES.TST_TABLE_INFO ||
    type === IWORK_MESSAGE_TYPES.TST_TABLE_MODEL ||
    type === IWORK_MESSAGE_TYPES.TST_WP_TABLE_INFO
  ) {
    let tableObj = obj;
    if (type === IWORK_MESSAGE_TYPES.TST_WP_TABLE_INFO) {
      const inner = objectOf(ctx.graph, safeRef(primaryFields(obj), 1) ?? safeRef(primaryFields(obj), 2));
      if (inner !== undefined) tableObj = inner;
    }
    const table = tableFromDrawable(tableObj, ctx, run);
    return table === undefined ? [] : [table];
  }
  if (type === IWORK_MESSAGE_TYPES.TSWP_SHAPE_INFO) {
    const storage = objectOf(ctx.graph, shapeStorageId(obj));
    if (storage !== undefined) return parseTswpStorage(storage, ctx);
    return [];
  }
  if (type === IWORK_MESSAGE_TYPES.TSD_GROUP) {
    const blocks: BlockNode[] = [];
    for (const f of primaryFields(obj)) {
      if (f.bytes === undefined) continue;
      const ref = safeRef([f], f.fieldNumber);
      if (ref !== undefined) blocks.push(...blocksFromDrawable(objectOf(ctx.graph, ref), ctx, run));
      const nested = safeDecode(f.bytes);
      for (const nf of nested) {
        const innerRef = safeRef([nf], nf.fieldNumber);
        if (innerRef !== undefined) blocks.push(...blocksFromDrawable(objectOf(ctx.graph, innerRef), ctx, run));
      }
    }
    return blocks;
  }
  // DrawableAttachmentArchive (2003) and unknown wrappers: follow field-1 drawable ref.
  const wrapped = objectOf(ctx.graph, safeRef(primaryFields(obj), 1));
  if (wrapped !== undefined && wrapped.identifier !== obj.identifier) {
    return blocksFromDrawable(wrapped, ctx, run);
  }
  return [];
}

function inlinesFromDrawable(obj: IwaArchiveObject | undefined, ctx: TswpContext, run: RunStyle): {
  inlines: InlineNode[];
  hoist: BlockNode[];
} {
  if (obj === undefined) return { inlines: [], hoist: [] };
  const type = messageType(obj);
  if (type === IWORK_MESSAGE_TYPES.TSD_IMAGE || (type === undefined && obj.messages.some((m) => m.type === IWORK_MESSAGE_TYPES.TSD_IMAGE))) {
    ctx.seenDrawables.add(obj.identifier);
    const image = imageFromDrawable(obj, ctx);
    return { inlines: image === undefined ? [] : [image], hoist: [] };
  }
  if (type === 2003) {
    return inlinesFromDrawable(objectOf(ctx.graph, safeRef(primaryFields(obj), 1)), ctx, run);
  }
  const blocks = blocksFromDrawable(obj, ctx, run);
  const inlines: InlineNode[] = [];
  const hoist: BlockNode[] = [];
  for (const b of blocks) {
    if (b.kind === 'paragraph' && b.children.length === 1 && b.children[0]!.kind === 'image') {
      inlines.push(b.children[0]!);
    } else {
      hoist.push(b);
    }
  }
  return { inlines, hoist };
}

function hyperlinkHref(obj: IwaArchiveObject | undefined): string | undefined {
  if (obj === undefined) return undefined;
  for (const msg of obj.messages) {
    for (const fn of [2, 3, 1, 4]) {
      const s = getString(msg.fields, fn);
      if (s !== undefined && /^(https?:|mailto:|tel:|#)/i.test(s.trim())) return s.trim();
    }
    for (const f of msg.fields) {
      if (f.wireType !== 2 || f.bytes === undefined) continue;
      const s = new TextDecoder('utf-8').decode(f.bytes).trim();
      if (/^(https?:|mailto:|tel:|#)/i.test(s) && s.length < 2000) return s;
    }
  }
  return undefined;
}

function classifyStorageTables(
  fields: readonly ProtoField[],
  graph: IworkGraph,
): {
  paraStyle: AttrEntry[];
  charStyle: AttrEntry[];
  listStyle: AttrEntry[];
  attachment: AttrEntry[];
  smartfield: AttrEntry[];
  paraLevel: AttrEntry[];
} {
  const byRole: Record<string, AttrEntry[]> = {};
  const fallback: Record<number, AttrEntry[]> = {};
  for (const fn of [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28]) {
    const bytes = getBytes(fields, fn);
    if (bytes === undefined) continue;
    const table = parseAttributeTable(bytes);
    if (table.length === 0) continue;
    fallback[fn] = table;
    let role: string | undefined;
    for (const e of table) {
      if (e.refId === undefined) continue;
      const t = messageType(objectOf(graph, e.refId));
      if (t === 2022) role = 'para';
      else if (t === 2021) role = 'char';
      else if (t === IWORK_MESSAGE_TYPES.TSWP_LIST_STYLE || t === IWORK_MESSAGE_TYPES.TSWP_LIST_STYLE_ALT) role = 'list';
      else if (t === 2003 || t === IWORK_MESSAGE_TYPES.TSD_IMAGE || t === IWORK_MESSAGE_TYPES.TST_TABLE_INFO) {
        role = 'attachment';
      } else if (t === 2032) role = 'smart';
      if (role !== undefined) break;
    }
    if (role !== undefined && byRole[role] === undefined) byRole[role] = table;
  }
  return {
    paraStyle: byRole.para ?? fallback[5] ?? [],
    charStyle: byRole.char ?? fallback[8] ?? [],
    listStyle: byRole.list ?? fallback[7] ?? [],
    attachment: byRole.attachment ?? fallback[9] ?? [],
    smartfield: byRole.smart ?? fallback[11] ?? [],
    paraLevel: fallback[14] ?? [],
  };
}

function footnoteFromAttachment(obj: IwaArchiveObject, ctx: TswpContext, _run: RunStyle): FootnoteRefNode | undefined {
  const fields = primaryFields(obj);
  const storageId = safeRef(fields, 1) ?? safeRef(fields, 2);
  const storage = objectOf(ctx.graph, storageId);
  const kind = storage !== undefined ? getUint(primaryFields(storage), 1) : undefined;
  const isFootnoteType = obj.messages.some((m) => m.type === 2031 || m.type === 2033 || m.type === 2010);
  if (kind !== 2 && !isFootnoteType) return undefined;
  ctx.footnoteCounter += 1;
  const id = `fn${ctx.footnoteCounter}`;
  const marker = String(ctx.footnoteCounter);
  const blocks =
    storage !== undefined ? parseTswpStorage(storage, ctx) : [emptyParagraph({}, undefined)];
  ctx.footnotes[id] = { id, kind: 'footnote', blocks };
  return { kind: 'footnoteRef', noteId: id, noteKind: 'footnote', marker };
}

interface ParaBuilder {
  style: ParagraphStyle;
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  list?: ParagraphBlock['list'];
  inlines: InlineNode[];
  href: string | undefined;
  hrefChildren: InlineNode[];
}

function newBuilder(resolved: ResolvedTswpStyle, list?: ParagraphBlock['list']): ParaBuilder {
  return {
    style: resolved.para,
    ...(resolved.headingLevel !== undefined ? { headingLevel: resolved.headingLevel } : {}),
    ...(list !== undefined ? { list } : {}),
    inlines: [],
    href: undefined,
    hrefChildren: [],
  };
}

function pushInline(builder: ParaBuilder, node: InlineNode): void {
  if (builder.href !== undefined) builder.hrefChildren.push(node);
  else builder.inlines.push(node);
}

function setHref(builder: ParaBuilder, href: string | undefined): void {
  if (builder.href === href) return;
  builder.inlines.push(...flushHyperlink(builder.href, builder.hrefChildren));
  builder.hrefChildren = [];
  builder.href = href;
}

function finishBuilder(builder: ParaBuilder): ParagraphBlock {
  setHref(builder, undefined);
  return {
    kind: 'paragraph',
    ...(builder.headingLevel !== undefined ? { headingLevel: builder.headingLevel } : {}),
    ...(builder.list !== undefined ? { list: builder.list } : {}),
    style: builder.style,
    pagination: {},
    children: builder.inlines,
  };
}

function changePoints(
  length: number,
  tables: readonly (readonly AttrEntry[])[],
  text: string,
): number[] {
  const set = new Set<number>([0, length]);
  for (const table of tables) for (const e of table) set.add(Math.min(Math.max(e.index, 0), length));
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (
      ch === PARA_BREAK ||
      ch === SOFT_BREAK ||
      ch === SECTION_BREAK ||
      ch === PAGE_BREAK_A ||
      ch === PAGE_BREAK_B ||
      ch === COLUMN_BREAK ||
      ch === TAB ||
      ch === OBJECT_REPLACEMENT
    ) {
      set.add(i);
      set.add(i + 1);
    }
  }
  return [...set].filter((n) => n >= 0 && n <= length).sort((a, b) => a - b);
}

/**
 * Decodes a `TSWP.StorageArchive` (type 2001) into flow IR blocks: paragraphs, tables,
 * images, hyperlinks, and breaks. Attribute tables are indexed by UTF-16 code unit.
 */
export function parseTswpStorage(storageObj: IwaArchiveObject, ctx: TswpContext): BlockNode[] {
  if (ctx.seenDrawables.has(storageObj.identifier)) return [];
  ctx.seenDrawables.add(storageObj.identifier);

  const msg =
    storageObj.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.TSWP_STORAGE) ?? storageObj.messages[0];
  if (msg === undefined) return [];
  const fields = msg.fields;
  const text = concatStorageText(fields);
  const tables = classifyStorageTables(fields, ctx.graph);
  const points = changePoints(text.length, [tables.paraStyle, tables.charStyle, tables.smartfield, tables.attachment, tables.listStyle, tables.paraLevel], text);

  const blocks: BlockNode[] = [];
  let builder: ParaBuilder | undefined;
  const paraAt = (index: number): ResolvedTswpStyle => {
    const entry = lookupAttr(tables.paraStyle, index);
    return resolveStyle(ctx.graph, entry?.refId);
  };
  const resolveListLabel = (
    listStyleId: number,
    level: number,
    seen = new Set<number>(),
  ): { readonly ordered: boolean; readonly markerText: string } | undefined => {
    if (seen.has(listStyleId) || seen.size >= 8) return undefined;
    seen.add(listStyleId);
    const obj = ctx.graph.objects.get(listStyleId);
    const msg = obj?.messages[0];
    if (msg === undefined) return undefined;
    const superBytes = getBytes(msg.fields, 1);
    let parentId: number | undefined;
    if (superBytes !== undefined) {
      const sf = safeDecode(superBytes);
      const ident = getString(sf, 2)?.toLowerCase() ?? '';
      if (ident.endsWith('-none') || ident === 'none') return undefined;
      parentId = getRefId(sf, 5);
    }
    const labelTypes = msg.fields
      .filter((f) => f.fieldNumber === 11 && f.wireType === 0 && f.varint !== undefined)
      .map((f) => Number(f.varint));
    if (labelTypes.length > 0) {
      const lt = labelTypes[Math.min(level, labelTypes.length - 1)] ?? 0;
      if (lt === 0) return undefined; // kNoLabel — not a list item!
      if (lt === 3) {
        return { ordered: true, markerText: '1.' };
      }
      const strings = msg.fields
        .filter((f) => f.fieldNumber === 16 && f.wireType === 2 && f.bytes !== undefined)
        .map((f) => getString([f], 16) ?? '');
      const marker = strings[Math.min(level, Math.max(0, strings.length - 1))]?.trim();
      return { ordered: false, markerText: marker && marker.length > 0 ? marker : '•' };
    }
    return parentId !== undefined ? resolveListLabel(parentId, level, seen) : undefined;
  };

  const listAt = (index: number): ParagraphBlock['list'] | undefined => {
    const entry = lookupAttr(tables.listStyle, index);
    if (entry?.refId === undefined) return undefined;
    const level = lookupAttr(tables.paraLevel, index)?.intValue ?? 0;
    const resolved = resolveListLabel(entry.refId, level);
    if (resolved === undefined) return undefined;
    return {
      listId: `iwork-list-${entry.refId}`,
      level,
      ordered: resolved.ordered,
      markerText: resolved.markerText,
    };
  };

  const ensureBuilder = (index: number): ParaBuilder => {
    if (builder === undefined) builder = newBuilder(paraAt(index), listAt(index));
    return builder;
  };

  const flushPara = (): void => {
    if (builder === undefined) return;
    blocks.push(finishBuilder(builder));
    builder = undefined;
  };

  for (let p = 0; p < points.length - 1; p++) {
    const start = points[p]!;
    const end = points[p + 1]!;
    if (start >= end) continue;
    const slice = text.slice(start, end);
    const paraStyle = paraAt(start);
    const charEntry = lookupAttr(tables.charStyle, start);
    const charStyle = charEntry?.refId !== undefined ? resolveStyle(ctx.graph, charEntry.refId) : { para: {}, run: {} };
    const run = mergeRun(paraStyle.run, charStyle.run);
    registerFont(ctx, run);
    const smart = lookupAttr(tables.smartfield, start);
    const href = smart?.refId !== undefined ? hyperlinkHref(objectOf(ctx.graph, smart.refId)) : undefined;

    if (slice === PARA_BREAK || slice === SECTION_BREAK) {
      flushPara();
      continue;
    }
    if (slice === PAGE_BREAK_A || slice === PAGE_BREAK_B) {
      flushPara();
      blocks.push({ kind: 'pageBreak' });
      continue;
    }
    if (slice === SOFT_BREAK) {
      const b = ensureBuilder(start);
      setHref(b, href);
      pushInline(b, { kind: 'break', breakType: 'line' });
      continue;
    }
    if (slice === COLUMN_BREAK) {
      const b = ensureBuilder(start);
      setHref(b, href);
      pushInline(b, { kind: 'break', breakType: 'column' });
      continue;
    }
    if (slice === TAB) {
      const b = ensureBuilder(start);
      setHref(b, href);
      pushInline(b, { kind: 'tab' });
      continue;
    }
    if (slice === OBJECT_REPLACEMENT) {
      const att = lookupAttr(tables.attachment, start);
      const target = objectOf(ctx.graph, att?.refId);
      const b = ensureBuilder(start);
      setHref(b, href);
      const fn = target !== undefined ? footnoteFromAttachment(target, ctx, run) : undefined;
      if (fn !== undefined) {
        pushInline(b, fn);
        continue;
      }
      const { inlines, hoist } = inlinesFromDrawable(target, ctx, run);
      for (const n of inlines) pushInline(b, n);
      if (hoist.length > 0) {
        const pending = (builder?.inlines.length ?? 0) + (builder?.hrefChildren.length ?? 0);
        if (pending > 0) flushPara();
        else builder = undefined;
        blocks.push(...hoist);
      }
      continue;
    }

    const b = ensureBuilder(start);
    setHref(b, href);
    const runNode = textRun(slice, run);
    if (runNode !== undefined) pushInline(b, runNode);
  }
  flushPara();
  return blocks;
}

/** Returns the UTF-16 storage string of a `TSWP.StorageArchive` (for tests and table cells). */
export function tswpStorageText(obj: IwaArchiveObject | undefined): string {
  if (obj === undefined) return '';
  const msg = obj.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.TSWP_STORAGE) ?? obj.messages[0];
  return msg === undefined ? '' : concatStorageText(msg.fields);
}
