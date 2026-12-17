import { readRelationships } from '../../archive/opc.js';
import { getPartText, hasPart } from '../../archive/zip.js';
import { DEFAULT_PAGE_SETUP } from '../../defaults.js';
import type { BlockNode, BorderEdge, BoxBorders, HeaderFooterSet, PageSetup } from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, firstChild, getAttr, getAttrLocal, parseXml, type XmlElement } from '../../xml/parser.js';
import { resolveColor, type Theme } from '../ooxml/theme.js';
import { parseIntAttr, parseToggleAttr, twipsToPt } from '../ooxml/units.js';
import { wAttr, wChild } from '../ooxml/wml.js';
import { withPart, type DocxContext, type NoteNumbering, type NoteProps } from './context.js';
import { parseGradientFill, parseSolidFill } from '../pptx/shapes.js';
import { blipEmbedId } from './drawing.js';
import { parseBorderEdge } from './styles.js';
import { applyWordExtensionMarkup } from './wordExtensions.js';
import { findDescendant } from '../../xml/parser.js';

/**
 * ECMA-376 Part 1 §17.6.4: when `w:equalWidth` is false and `w:col` children specify `@w:space`,
 * parent `w:cols/@w:space` is ignored in favor of `w:col/@w:space`.
 */
export function resolveColsGutterTwips(
  equalWidth: boolean,
  parentSpaceTwips: number,
  colSpaceTwips: number | undefined,
): number {
  if (!equalWidth) {
    return colSpaceTwips ?? 0;
  }
  return parentSpaceTwips;
}

/** ECMA-376 Part 1 §17.6.4: omitted `w:cols/@w:num` falls back to `w:col` child count (clamped 1..45). */
export function resolveColsCount(numAttr: number | undefined, colChildCount: number): number {
  const raw = numAttr ?? colChildCount;
  return Math.max(1, Math.min(45, raw));
}

export interface HeaderFooterRefs {
  default?: string;
  first?: string;
  even?: string;
}

export interface ParsedSection {
  readonly pageSetup: PageSetup;
  readonly headerRefs: HeaderFooterRefs;
  readonly footerRefs: HeaderFooterRefs;
}

function readRefs(sectPr: XmlElement, localName: 'headerReference' | 'footerReference'): HeaderFooterRefs {
  const refs: HeaderFooterRefs = {};
  for (const el of childElements(sectPr, NS.w, localName)) {
    const type = wAttr(el, 'type') ?? 'default';
    const id = getAttr(el, NS.r, 'id');
    if (id === undefined) continue;
    if (type === 'default' || type === 'first' || type === 'even') refs[type] = id;
  }
  return refs;
}

export interface SectPrExtras {
  /** Theme used to resolve themed page-border colors. */
  readonly theme?: Theme | undefined;
  /** Document-level page background (`w:document/w:background`) applied to the section. */
  readonly backgroundColor?: string | undefined;
  readonly backgroundGradient?: string | undefined;
  readonly backgroundImageAssetId?: string | undefined;
  /** Document-wide default tab-stop interval in pt (`w:settings/w:defaultTabStop`). */
  readonly defaultTabStopPt?: number | undefined;
  /** `w:settings/w:autoHyphenation` (§17.15.1.10); `undefined` when the setting is absent. */
  readonly autoHyphenation?: boolean | undefined;
  /** `w:settings/w:mirrorMargins` (§17.15.1.57); `undefined` when the setting is absent. */
  readonly mirrorMargins?: boolean | undefined;
  /** Document-level `w:settings/w:footnotePr` defaults to merge beneath section overrides. */
  readonly footnoteProps?: NoteNumbering | undefined;
}

/** Reads a boolean `w:settings` toggle (`<w:autoHyphenation/>` is on, `w:val="0"` is off); `undefined` when absent. */
export function parseSettingsToggle(settingsRoot: XmlElement | undefined, name: string): boolean | undefined {
  const el = wChild(settingsRoot, name);
  return el === undefined ? undefined : parseToggleAttr(el) === 'on';
}

/** Parses a `w:footnotePr` / `w:endnotePr` element (pos, numFmt, numStart, numRestart); `undefined` when it sets nothing. */
export function parseNoteNumbering(el: XmlElement | undefined): NoteNumbering | undefined {
  if (el === undefined) return undefined;
  const out: NoteNumbering = {};
  const pos = wAttr(wChild(el, 'pos'), 'val');
  if (pos === 'pageBottom' || pos === 'beneathText') out.pos = pos;
  const numFmt = wAttr(wChild(el, 'numFmt'), 'val');
  if (numFmt !== undefined && numFmt !== '') out.numFmt = numFmt;
  const numStart = parseIntAttr(wChild(el, 'numStart'), 'val');
  if (numStart !== undefined) out.numStart = numStart;
  const restart = wAttr(wChild(el, 'numRestart'), 'val');
  if (restart === 'continuous' || restart === 'eachSect' || restart === 'eachPage') out.numRestart = restart;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Footnote and endnote numbering properties of a `w:settings` or `w:sectPr` element. */
export function parseNoteProps(container: XmlElement | undefined): NoteProps {
  return {
    footnote: parseNoteNumbering(wChild(container, 'footnotePr')) ?? {},
    endnote: parseNoteNumbering(wChild(container, 'endnotePr')) ?? {},
  };
}

/** `w:settings/w:defaultTabStop/@w:val` (twips) in pt, or `undefined` when absent or non-positive. */
export function parseDefaultTabStop(settingsRoot: XmlElement | undefined): number | undefined {
  const twips = parseIntAttr(wChild(settingsRoot, 'defaultTabStop'), 'val');
  return twips !== undefined && twips > 0 ? twipsToPt(twips) : undefined;
}

/** `w:lnNumType` (§17.6.7): `countBy` is a positive interval (default 1), `start` a non-negative first number (default 1), `restart` defaults to `newPage`. */
function parseLineNumbering(el: XmlElement | undefined): PageSetup['lineNumbering'] {
  if (el === undefined) return undefined;
  const countBy = parseIntAttr(el, 'countBy');
  const start = parseIntAttr(el, 'start');
  const restart = wAttr(el, 'restart');
  return {
    countBy: countBy !== undefined && countBy > 0 ? countBy : 1,
    start: start !== undefined && start >= 0 ? start : 1,
    restart: restart === 'newSection' || restart === 'continuous' ? restart : 'newPage',
  };
}

/** Parses `w:pgBorders` (top/right/bottom/left); edges that are `none` are dropped. */
function parsePageBorders(pgBorders: XmlElement | undefined, theme: Theme | undefined): BoxBorders | undefined {
  if (pgBorders === undefined) return undefined;
  const out: { -readonly [K in keyof BoxBorders]?: BorderEdge } = {};
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const el = wChild(pgBorders, side);
    if (el === undefined) continue;
    const edge = parseBorderEdge(el, theme);
    if (edge.style !== 'none') out[side] = edge;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface DocumentPageBackground {
  readonly backgroundColor?: string;
  readonly backgroundGradient?: string;
  readonly backgroundImageAssetId?: string;
}

function parseBackgroundDrawing(drawing: XmlElement, ctx: DocxContext): DocumentPageBackground | undefined {
  const container = findDescendant(drawing, NS.wp, 'inline') ?? findDescendant(drawing, NS.wp, 'anchor');
  if (container === undefined) return undefined;
  const spPr =
    findDescendant(container, NS.a, 'spPr') ??
    findDescendant(container, NS.wps, 'spPr') ??
    findDescendant(container, NS.wpg, 'grpSpPr');
  const paintParent = spPr ?? container;
  const backgroundGradient = parseGradientFill(paintParent, ctx.theme);
  const blip = findDescendant(container, NS.a, 'blip');
  const assetId = blipEmbedId(blip, ctx);
  const solid = parseSolidFill(paintParent, ctx.theme);
  const backgroundColor = solid !== undefined ? sanitizeCssColor(solid) : undefined;
  if (backgroundGradient === undefined && assetId === undefined && backgroundColor === undefined) return undefined;
  return {
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    ...(backgroundGradient !== undefined ? { backgroundGradient } : {}),
    ...(assetId !== undefined ? { backgroundImageAssetId: assetId } : {}),
  };
}

/**
 * Resolves `w:document/w:background`: themed or RGB `@w:color` and, when present, the `w:drawing`
 * rich fill (gradient or blip). Attribute colour is kept as a fallback under a drawing child.
 */
export function parseDocumentBackground(documentRoot: XmlElement, ctx: DocxContext): DocumentPageBackground | undefined {
  const bg = wChild(documentRoot, 'background');
  if (bg === undefined) return undefined;
  const drawing = wChild(bg, 'drawing');
  const fromDrawing = drawing === undefined ? undefined : parseBackgroundDrawing(drawing, ctx);
  const color = resolveColor(ctx.theme, {
    val: wAttr(bg, 'color'),
    themeColor: wAttr(bg, 'themeColor'),
    themeTint: wAttr(bg, 'themeTint'),
    themeShade: wAttr(bg, 'themeShade'),
  });
  const attributeColor = sanitizeCssColor(color);
  if (fromDrawing !== undefined) {
    return {
      ...(attributeColor !== undefined && fromDrawing.backgroundColor === undefined ? { backgroundColor: attributeColor } : {}),
      ...fromDrawing,
    };
  }
  if (attributeColor === undefined) return undefined;
  return { backgroundColor: attributeColor };
}

/** When `w:displayBackgroundShape` is explicitly off, document backdrops are suppressed (default on). */
export function documentBackgroundEnabled(settingsRoot: XmlElement | undefined): boolean {
  const toggle = parseSettingsToggle(settingsRoot, 'displayBackgroundShape');
  return toggle !== false;
}

/** Parses a `w:sectPr` (or `undefined` for documents without one) into page setup and header/footer references. */
export function parseSectPr(sectPr: XmlElement | undefined, evenAndOddHeaders = false, extras: SectPrExtras = {}): ParsedSection {
  const d = DEFAULT_PAGE_SETUP;
  const backgroundColor = extras.backgroundColor;
  const backgroundGradient = extras.backgroundGradient;
  const backgroundImageAssetId = extras.backgroundImageAssetId;
  const defaultTabStopPt = extras.defaultTabStopPt;
  const settingsFlags = {
    ...(extras.autoHyphenation !== undefined ? { autoHyphenation: extras.autoHyphenation } : {}),
    ...(extras.mirrorMargins !== undefined ? { mirrorMargins: extras.mirrorMargins } : {}),
  };
  const sectionFootnotePr = parseNoteNumbering(wChild(sectPr, 'footnotePr'));
  const mergedFootnotePos = sectionFootnotePr?.pos ?? extras.footnoteProps?.pos;
  const mergedFootnoteRestart = sectionFootnotePr?.numRestart ?? extras.footnoteProps?.numRestart;
  const mergedFootnoteFmt = sectionFootnotePr?.numFmt ?? extras.footnoteProps?.numFmt;
  const mergedFootnoteStart = sectionFootnotePr?.numStart ?? extras.footnoteProps?.numStart;
  const footnoteLayout = {
    ...(mergedFootnotePos !== undefined ? { footnotePosition: mergedFootnotePos } : {}),
    ...(mergedFootnoteRestart !== undefined ? { footnoteRestart: mergedFootnoteRestart } : {}),
    ...(mergedFootnoteFmt !== undefined ? { footnoteNumFmt: mergedFootnoteFmt } : {}),
    ...(mergedFootnoteStart !== undefined ? { footnoteStart: mergedFootnoteStart } : {}),
  };
  if (sectPr === undefined) {
    return {
      pageSetup: {
        ...d,
        marginsPt: { ...d.marginsPt },
        evenAndOddHeaders,
        ...(backgroundColor !== undefined ? { backgroundColor } : {}),
        ...(backgroundGradient !== undefined ? { backgroundGradient } : {}),
        ...(backgroundImageAssetId !== undefined ? { backgroundImageAssetId } : {}),
        ...(defaultTabStopPt !== undefined ? { defaultTabStopPt } : {}),
        ...settingsFlags,
        ...footnoteLayout,
      },
      headerRefs: {},
      footerRefs: {},
    };
  }

  const pgSz = wChild(sectPr, 'pgSz');
  const w = parseIntAttr(pgSz, 'w');
  const h = parseIntAttr(pgSz, 'h');
  const widthPt = w !== undefined && w > 0 ? twipsToPt(w) : d.widthPt;
  const heightPt = h !== undefined && h > 0 ? twipsToPt(h) : d.heightPt;
  const orient = wAttr(pgSz, 'orient');
  const orientation: PageSetup['orientation'] = orient === 'landscape' || (orient === undefined && widthPt > heightPt) ? 'landscape' : 'portrait';

  const pgMar = wChild(sectPr, 'pgMar');
  const m = (name: string, fallback: number): number => {
    const v = parseIntAttr(pgMar, name);
    return v !== undefined ? twipsToPt(v) : fallback;
  };
  const gutter = m('gutter', 0);

  const colsEl = wChild(sectPr, 'cols');
  const colChildren = colsEl !== undefined ? childElements(colsEl, NS.w, 'col') : [];
  const equalWidthRaw = wAttr(colsEl, 'equalWidth');
  const isUnequalCols = equalWidthRaw === '0' || equalWidthRaw?.toLowerCase() === 'false';
  const colsAttr = parseIntAttr(colsEl, 'num');
  const cols = colsAttr ?? (isUnequalCols && colChildren.length > 0 ? colChildren.length : undefined);
  // ECMA-376 Part 1 §17.6.4: when w:equalWidth="0" and w:col children exist, inter-column
  // spacing comes from w:col/@w:space rather than the parent w:cols/@w:space attribute.
  const firstColSpace = isUnequalCols
    ? colChildren
        .slice(0, Math.max(1, colChildren.length - 1))
        .map((c) => parseIntAttr(c, 'space'))
        .find((s): s is number => s !== undefined && s >= 0)
    : undefined;
  const space = firstColSpace ?? parseIntAttr(colsEl, 'space');
  const sepRaw = wAttr(colsEl, 'sep');
  const colRule = sepRaw !== undefined && sepRaw !== '0' && sepRaw.toLowerCase() !== 'false' && sepRaw.toLowerCase() !== 'off';
  const typeRaw = wAttr(wChild(sectPr, 'type'), 'val');
  const sectionType: PageSetup['sectionType'] =
    typeRaw === 'nextPage' || typeRaw === 'continuous' || typeRaw === 'nextColumn' || typeRaw === 'evenPage' || typeRaw === 'oddPage' ? typeRaw : undefined;
  const continuous = sectionType === 'continuous';
  const lineNumbering = parseLineNumbering(wChild(sectPr, 'lnNumType'));
  const titlePg = wChild(sectPr, 'titlePg');
  const pgNumType = wChild(sectPr, 'pgNumType');
  const start = parseIntAttr(pgNumType, 'start');
  const numFmt = wAttr(pgNumType, 'fmt');
  const vAlign = wAttr(wChild(sectPr, 'vAlign'), 'val');
  const verticalAlign = vAlign === 'top' || vAlign === 'center' || vAlign === 'bottom' || vAlign === 'both' ? vAlign : undefined;
  const footnoteColumnsEl = firstChild(sectPr, NS.w15, 'footnoteColumns') ?? firstChild(sectPr, undefined, 'footnoteColumns');
  const footnoteColumnsRaw =
    footnoteColumnsEl === undefined
      ? undefined
      : getAttr(footnoteColumnsEl, NS.w, 'val') ?? getAttr(footnoteColumnsEl, NS.w15, 'val') ?? getAttrLocal(footnoteColumnsEl, 'val');
  const footnoteColumnsParsed = footnoteColumnsRaw === undefined ? undefined : Number.parseInt(footnoteColumnsRaw, 10);
  const footnoteColumns =
    footnoteColumnsParsed !== undefined && Number.isFinite(footnoteColumnsParsed) && footnoteColumnsParsed > 0
      ? footnoteColumnsParsed
      : undefined;
  const pageBorders = parsePageBorders(wChild(sectPr, 'pgBorders'), extras.theme);
  const docGrid = wChild(sectPr, 'docGrid');
  const gridTypeRaw = wAttr(docGrid, 'type');
  const gridMode: NonNullable<PageSetup['lineGridMode']> | undefined =
    docGrid === undefined
      ? undefined
      : gridTypeRaw === 'lines' || gridTypeRaw === 'linesAndChars' || gridTypeRaw === 'snapToChars'
        ? gridTypeRaw
        : 'default';
  const linePitch = parseIntAttr(docGrid, 'linePitch');
  // Only the `lines` / `linesAndChars` / `snapToChars` grids snap line boxes; `default` (the usual `w:linePitch`-only element) is no grid.
  const lineGridPitchPt =
    linePitch !== undefined &&
    linePitch > 0 &&
    (gridMode === 'lines' || gridMode === 'linesAndChars' || gridMode === 'snapToChars')
      ? twipsToPt(linePitch)
      : undefined;

  return {
    pageSetup: {
      widthPt,
      heightPt,
      orientation,
      marginsPt: {
        top: Math.abs(m('top', d.marginsPt.top)),
        right: m('right', d.marginsPt.right),
        bottom: Math.abs(m('bottom', d.marginsPt.bottom)),
        left: m('left', d.marginsPt.left) + gutter,
      },
      headerDistancePt: m('header', d.headerDistancePt),
      footerDistancePt: m('footer', d.footerDistancePt),
      columns: cols !== undefined ? Math.max(1, Math.min(45, cols)) : 1,
      differentFirstPage: titlePg !== undefined && parseToggleAttr(titlePg) === 'on',
      evenAndOddHeaders,
      ...(start !== undefined ? { pageNumberStart: start } : {}),
      ...(numFmt !== undefined && numFmt !== '' ? { pageNumberFormat: numFmt } : {}),
      ...(verticalAlign !== undefined ? { verticalAlign } : {}),
      ...(space !== undefined && space >= 0 ? { columnGapPt: twipsToPt(space) } : {}),
      ...(colRule ? { columnRule: true } : {}),
      ...(continuous ? { continuous: true } : {}),
      ...(sectionType !== undefined ? { sectionType } : {}),
      ...(lineNumbering !== undefined ? { lineNumbering } : {}),
      ...(pageBorders !== undefined ? { pageBorders } : {}),
      ...(lineGridPitchPt !== undefined && gridMode !== undefined ? { lineGridPitchPt, lineGridMode: gridMode } : {}),
      ...(backgroundColor !== undefined ? { backgroundColor } : {}),
      ...(backgroundGradient !== undefined ? { backgroundGradient } : {}),
      ...(backgroundImageAssetId !== undefined ? { backgroundImageAssetId } : {}),
      ...(defaultTabStopPt !== undefined ? { defaultTabStopPt } : {}),
      ...settingsFlags,
      ...footnoteLayout,
      ...(footnoteColumns !== undefined ? { footnoteColumns } : {}),
    },
    headerRefs: readRefs(sectPr, 'headerReference'),
    footerRefs: readRefs(sectPr, 'footerReference'),
  };
}

export type BlockParser = (container: XmlElement, ctx: DocxContext) => BlockNode[];

function loadPart(relId: string, ctx: DocxContext, parseBlocks: BlockParser): BlockNode[] | undefined {
  const rel = ctx.rels.byId.get(relId);
  const path = rel?.partPath;
  if (path === undefined || !hasPart(ctx.archive, path)) {
    ctx.diagnostics.warn('MISSING_PART', ctx.partPath, `Header/footer relationship ${relId} could not be resolved`);
    return undefined;
  }
  const cached = ctx.headerFooterCache.get(path);
  if (cached) return cached;
  const root = parseXml(getPartText(ctx.archive, path), path);
  applyWordExtensionMarkup(root);
  const partCtx = withPart(ctx, path, readRelationships(ctx.archive, path));
  const blocks = parseBlocks(root, partCtx);
  ctx.headerFooterCache.set(path, blocks);
  return blocks;
}

/** Loads the `header*.xml` / `footer*.xml` parts referenced by a section. */
export function loadHeaderFooter(refs: HeaderFooterRefs, ctx: DocxContext, parseBlocks: BlockParser): HeaderFooterSet | undefined {
  const defaultBlocks = refs.default === undefined ? undefined : loadPart(refs.default, ctx, parseBlocks);
  const firstBlocks = refs.first === undefined ? undefined : loadPart(refs.first, ctx, parseBlocks);
  const evenBlocks = refs.even === undefined ? undefined : loadPart(refs.even, ctx, parseBlocks);
  if (defaultBlocks === undefined && firstBlocks === undefined && evenBlocks === undefined) return undefined;
  return {
    ...(defaultBlocks !== undefined ? { defaultBlocks } : {}),
    ...(firstBlocks !== undefined ? { firstBlocks } : {}),
    ...(evenBlocks !== undefined ? { evenBlocks } : {}),
  };
}
