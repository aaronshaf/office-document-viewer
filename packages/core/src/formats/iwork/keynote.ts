import { gunzipSync, strFromU8, unzipSync } from 'fflate';
import { readArchive, type Archive } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import type {
  AssetEntry,
  BlockNode,
  InlineNode,
  ListItemMeta,
  ParagraphBlock,
  ParagraphStyle,
  PresentationIR,
  PresentationShowSettings,
  RunStyle,
  SlideAnimationStep,
  SlideElement,
  SlideNode,
  SlideTransition,
  TableBlock,
  TableCell,
  TableRow,
  TextAlignment,
} from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import { ScriptDetector } from '../../text/scripts.js';
import { getAttrLocal, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import type { ParseOptions } from '../docx/index.js';
import { detectImageMime } from '../media/mime.js';
import {
  loadIworkGraph,
  type IworkGraph,
  type IworkMediaAsset,
} from './container.js';
import {
  decodeProtoFields,
  getBool,
  getBytes,
  getFields,
  getFloat,
  getString,
  getUint,
  readVarint,
  type IwaArchiveObject,
  type IwaMessage,
  type ProtoField,
} from './protobuf.js';
import {
  IWORK_MESSAGE_TYPES,
  parseTsdFill,
  parseTsdGeometry,
  parseTsdPathToSvg,
  parseTsdStroke,
  parseTspColor,
  parseTstTable,
  type TsdFill,
  type TsdGeometry,
  type TsdStroke,
} from './tsd.js';

const DEFAULT_SLIDE_WIDTH_PT = 1024;
const DEFAULT_SLIDE_HEIGHT_PT = 768;
const MAX_SLIDES = 5000;
const MAX_ELEMENTS = 4000;

const PLACEHOLDER = IWORK_MESSAGE_TYPES.KN_PLACEHOLDER;
const SHAPE_INFO = IWORK_MESSAGE_TYPES.TSWP_SHAPE_INFO;
const STORAGE = IWORK_MESSAGE_TYPES.TSWP_STORAGE;
const IMAGE = IWORK_MESSAGE_TYPES.TSD_IMAGE;
const GROUP = IWORK_MESSAGE_TYPES.TSD_GROUP;
const TABLE_INFO = IWORK_MESSAGE_TYPES.TST_TABLE_INFO;
const SLIDE = IWORK_MESSAGE_TYPES.KN_SLIDE;
const SLIDE_NODE = IWORK_MESSAGE_TYPES.KN_SLIDE_NODE;

/**
 * Parses an Apple Keynote `.key` package (modern IWA or legacy `index.apxl`) into a presentation IR.
 */
export function parseKeynote(bytes: Uint8Array, options: ParseOptions = {}): PresentationIR {
  return parseKeynoteArchive(readArchive(bytes, options.limits), options);
}

/**
 * Parses an already-opened Keynote package. Modern decks walk `KN.SlideTreeArchive`; legacy decks read `index.apxl`.
 */
export function parseKeynoteArchive(archive: Archive, options: ParseOptions = {}): PresentationIR {
  const graph = loadIworkGraph(archive, options.limits ?? {});
  const diag = new DiagnosticCollector();
  const part = graph.era === 'iwork-09-xml' ? 'index.apxl' : 'Index/Document.iwa';

  const draft =
    graph.era === 'iwork-09-xml'
      ? parseLegacyKeynote(archive, graph, diag)
      : parseModernKeynote(archive, graph, diag);

  const violations = collectIRViolations(draft);
  if (violations.length > 0) {
    if (options.strict) throw new IRValidationError(violations);
    for (const violation of violations) diag.error('IR_INVARIANT', part, violation);
  }
  return { ...draft, diagnostics: diag.toArray() };
}

// ---------------------------------------------------------------------------
// Modern IWA
// ---------------------------------------------------------------------------

interface CharStyle {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly fontSizePt?: number;
  readonly fontFamily?: string;
  readonly color?: string;
  readonly underline?: RunStyle['underline'];
}

interface AttrRef {
  readonly index: number;
  readonly refId?: number;
}

interface ParaData {
  readonly index: number;
  readonly level: number;
}

interface ParseCtx {
  readonly graph: IworkGraph;
  readonly diag: DiagnosticCollector;
  readonly assets: Map<string, AssetEntry>;
  readonly fonts: Set<string>;
  readonly scripts: ScriptDetector;
  readonly names: Map<string, Uint8Array>;
  readonly dataNames: Map<number, string>;
  readonly part: string;
}

function parseModernKeynote(archive: Archive, graph: IworkGraph, diag: DiagnosticCollector): PresentationIR {
  const ctx = createCtx(archive, graph, diag, 'Index/Document.iwa');
  const doc = documentMessage(graph);
  if (doc === undefined) {
    throw new DocumentParseError('MISSING_PART', 'Keynote package has no KN.DocumentArchive', {
      part: 'Index/Document.iwa',
    });
  }
  const showId = safeRef(doc.fields, 2);
  const showObj =
    (showId !== undefined ? graph.objects.get(showId) : undefined) ?? graph.byType.get(IWORK_MESSAGE_TYPES.KN_SHOW)?.[0];
  const show = showObj?.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.KN_SHOW) ?? showObj?.messages[0];
  if (show === undefined) {
    throw new DocumentParseError('MISSING_PART', 'Keynote package has no KN.ShowArchive', {
      part: 'Index/Document.iwa',
    });
  }

  const size = getMessageFieldsSafe(show.fields, 4);
  const width = size ? getFloat(size, 1) : undefined;
  const height = size ? getFloat(size, 2) : undefined;
  const slideWidthPt = width !== undefined && width > 0 ? width : DEFAULT_SLIDE_WIDTH_PT;
  const slideHeightPt = height !== undefined && height > 0 ? height : DEFAULT_SLIDE_HEIGHT_PT;

  const tree = getMessageFieldsSafe(show.fields, 3) ?? [];
  const nodeIds = slideNodeIds(graph, tree);
  if (nodeIds.length > MAX_SLIDES) {
    diag.warn('SLIDE_LIMIT', ctx.part, `Presentation has ${nodeIds.length} slides; only the first ${MAX_SLIDES} are read`);
  }

  registerEmbeddedImages(ctx);

  const slides: SlideNode[] = [];
  for (const nodeId of nodeIds.slice(0, MAX_SLIDES)) {
    const slide = parseSlideNode(ctx, nodeId, slides.length);
    if (slide !== undefined) slides.push(slide);
  }

  const mode = getUint(show.fields, 9);
  const showSettings: PresentationShowSettings = {
    mode: mode === 1 ? 'kiosk' : mode === 2 ? 'browse' : 'present',
    loop: getBool(show.fields, 8) === true,
    ...(getBool(show.fields, 18) === true ? { useTimings: true } : {}),
  };

  return {
    kind: 'presentation',
    format: 'key',
    metadata: {
      ...graph.metadata,
      ...(graph.metadata.application === undefined ? { application: 'Keynote' } : {}),
    },
    fonts: [...ctx.fonts].map((name) => ({ name })),
    detectedScripts: ctx.scripts.result(),
    assets: Object.fromEntries(ctx.assets),
    diagnostics: [],
    slideWidthPt,
    slideHeightPt,
    slides,
    showSettings,
  };
}

function createCtx(archive: Archive, graph: IworkGraph, diag: DiagnosticCollector, part: string): ParseCtx {
  return {
    graph,
    diag,
    assets: new Map(),
    fonts: new Set(),
    scripts: new ScriptDetector(),
    names: archiveNameMap(archive),
    dataNames: readDataNames(graph),
    part,
  };
}

function documentMessage(graph: IworkGraph): IwaMessage | undefined {
  const root = graph.rootId !== undefined ? graph.objects.get(graph.rootId) : undefined;
  return (
    root?.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.KN_DOCUMENT) ??
    graph.byType.get(IWORK_MESSAGE_TYPES.KN_DOCUMENT)?.[0]?.messages.find((m) => m.type === IWORK_MESSAGE_TYPES.KN_DOCUMENT)
  );
}

function slideNodeIds(graph: IworkGraph, treeFields: readonly ProtoField[]): number[] {
  const flat: number[] = [];
  for (const field of getFields(treeFields, 2)) {
    const id = refOf(field);
    if (id !== undefined) flat.push(id);
  }
  if (flat.length > 0) return flat;

  const root = safeRef(treeFields, 1);
  if (root === undefined) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  const walk = (id: number): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const msg = messageOf(graph, id, SLIDE_NODE);
    if (msg === undefined) return;
    out.push(id);
    for (const child of getFields(msg.fields, 1)) {
      const childId = refOf(child);
      if (childId !== undefined) walk(childId);
    }
  };
  walk(root);
  return out;
}

function parseSlideNode(ctx: ParseCtx, nodeId: number, index: number): SlideNode | undefined {
  const node = messageOf(ctx.graph, nodeId, SLIDE_NODE);
  if (node === undefined) return undefined;
  const slideId = safeRef(node.fields, 2);
  const slide = slideId !== undefined ? messageOf(ctx.graph, slideId, SLIDE) : undefined;
  if (slide === undefined) return undefined;

  const hidden = getBool(node.fields, 4) === true;
  const name = getString(node.fields, 11);
  const templateId = safeRef(slide.fields, 17);
  const template = templateId !== undefined ? messageOf(ctx.graph, templateId, SLIDE) : undefined;

  let fill = styleFill(ctx, safeRef(slide.fields, 1));
  if (fill === undefined && template !== undefined) fill = styleFill(ctx, safeRef(template.fields, 1));
  const background: Partial<Pick<SlideNode, 'backgroundColor' | 'backgroundGradient' | 'backgroundImageAssetId' | 'backgroundImageRepeat'>> =
    fill === undefined ? {} : fillToBackground(ctx, fill);

  const drawableIds = orderedDrawableIds(slide);
  const templateIds = template === undefined ? [] : orderedDrawableIds(template).filter((id) => !drawableIds.includes(id));
  const ids = [...templateIds, ...drawableIds].slice(0, MAX_ELEMENTS);

  const elements: SlideElement[] = [];
  const idsByDrawable = new Map<number, string[]>();
  let titleFromKind: string | undefined;
  let firstText: string | undefined;
  let zIndex = 0;
  const seen = new Set<number>();

  const takeText = (kind: number | undefined, plain: string): void => {
    const line = plain.split('\n').map((part) => part.trim()).find((part) => part !== '');
    if (line === undefined) return;
    if (firstText === undefined) firstText = line;
    if (kind === 2) titleFromKind = line;
  };

  for (const id of templateIds) {
    zIndex = appendDrawable(ctx, id, 0, 0, zIndex, elements, idsByDrawable, seen, takeText, true);
  }
  for (const id of ids.slice(templateIds.length)) {
    zIndex = appendDrawable(ctx, id, 0, 0, zIndex, elements, idsByDrawable, seen, takeText, false);
  }

  const notes = noteBlocks(ctx, safeRef(slide.fields, 27));
  const transition = readTransition(slide.fields);
  const animationSteps = readBuilds(ctx, slide.fields, idsByDrawable);
  const title = titleFromKind ?? firstText;

  // Apple Keynote built-in themes (e.g. "Gradient" referencing macOS-bundled `gradient_10x7.jpeg`
  // absent from `Data/`) leave `background` empty while text runs are white (#ffffff). Synthesize
  // a matching dark backdrop so white text never vanishes on a white slide canvas.
  if (
    background.backgroundColor === undefined &&
    background.backgroundGradient === undefined &&
    background.backgroundImageAssetId === undefined
  ) {
    const fallbackBg = inferThemeBackdropFallback(ctx, slide, template, elements);
    if (fallbackBg !== undefined) Object.assign(background, fallbackBg);
  }

  return {
    index,
    ...(name !== undefined && name !== '' ? { name } : { name: `slide-${index + 1}` }),
    ...(title !== undefined ? { title } : {}),
    ...(hidden ? { hidden: true } : {}),
    ...background,
    elements,
    ...(notes !== undefined ? { speakerNotes: notes } : {}),
    ...(transition !== undefined ? { transition } : {}),
    ...(animationSteps.length > 0 ? { animationSteps } : {}),
  };
}

function orderedDrawableIds(slide: IwaMessage): number[] {
  const zOrder = refs(slide.fields, 42);
  const owned = refs(slide.fields, 7);
  const slots = [5, 6, 30, 20].flatMap((field) => refs(slide.fields, field));
  const out: number[] = [];
  const seen = new Set<number>();
  for (const id of [...zOrder, ...owned, ...slots]) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function appendDrawable(
  ctx: ParseCtx,
  id: number,
  originX: number,
  originY: number,
  zIndex: number,
  elements: SlideElement[],
  idsByDrawable: Map<number, string[]>,
  seen: Set<number>,
  takeText: (kind: number | undefined, plain: string) => void,
  fromTemplate: boolean,
): number {
  if (seen.has(id) || elements.length >= MAX_ELEMENTS) return zIndex;
  seen.add(id);
  const obj = ctx.graph.objects.get(id);
  const msg = obj === undefined ? undefined : primaryDrawable(obj);
  if (msg === undefined) return zIndex;

  if (fromTemplate && msg.type === PLACEHOLDER) return zIndex;

  if (msg.type === GROUP) {
    const geom = geometryOf(msg.bytes);
    const nextX = originX + (geom?.xPt ?? 0);
    const nextY = originY + (geom?.yPt ?? 0);
    for (const child of refs(msg.fields, 2)) {
      zIndex = appendDrawable(ctx, child, nextX, nextY, zIndex, elements, idsByDrawable, seen, takeText, fromTemplate);
    }
    return zIndex;
  }

  if (msg.type === IMAGE || msg.type === IWORK_MESSAGE_TYPES.TSD_MOVIE) {
    const asset = resolveImageAsset(ctx, msg.bytes);
    const geom = geometryOf(msg.bytes) ?? zeroGeometry();
    if (asset === undefined || !asset.mimeType.startsWith('image/')) return zIndex;
    rememberAsset(ctx, asset);
    const elementId = `kn-${id}-image`;
    elements.push(boxElement(elementId, geom, originX, originY, zIndex, {
      type: 'image',
      image: {
        kind: 'image',
        assetId: asset.id,
        alt: asset.fileName ?? 'image',
        widthPt: geom.widthPt,
        heightPt: geom.heightPt,
      },
    }));
    track(idsByDrawable, id, elementId);
    return zIndex + 1;
  }

  if (msg.type === TABLE_INFO) {
    const geom = geometryOf(msg.bytes) ?? zeroGeometry();
    let parsed;
    try {
      parsed = parseTstTable(obj!, ctx.graph);
    } catch (error) {
      ctx.diag.warn('TABLE_PARSE', ctx.part, `Table ${id} could not be read`);
      if (!(error instanceof Error)) throw error;
      return zIndex;
    }
    if (parsed.rows <= 0 || parsed.columns <= 0) return zIndex;
    const table = tableFromGrid(ctx, parsed.cells, parsed.headerRows, geom.widthPt, parsed.tableName);
    const elementId = `kn-${id}-table`;
    elements.push(boxElement(elementId, geom, originX, originY, zIndex, { type: 'table', table }));
    track(idsByDrawable, id, elementId);
    return zIndex + 1;
  }

  if (msg.type === PLACEHOLDER || msg.type === SHAPE_INFO) {
    return appendTextShape(ctx, id, msg, originX, originY, zIndex, elements, idsByDrawable, takeText);
  }

  return zIndex;
}

function appendTextShape(
  ctx: ParseCtx,
  id: number,
  msg: IwaMessage,
  originX: number,
  originY: number,
  zIndex: number,
  elements: SlideElement[],
  idsByDrawable: Map<number, string[]>,
  takeText: (kind: number | undefined, plain: string) => void,
): number {
  const shapeInfo = msg.type === PLACEHOLDER ? (fieldBytes(msg.fields, 1) ?? msg.bytes) : msg.bytes;
  const geom = geometryOf(shapeInfo) ?? geometryOf(msg.bytes) ?? zeroGeometry();
  const kind = msg.type === PLACEHOLDER ? getUint(msg.fields, 2) : undefined;
  const storageId = storageIdOf(ctx, shapeInfo);
  const blocks = storageId === undefined ? [] : storageToBlocks(ctx, storageId);
  const plain = blocks.map(blockPlain).join('\n').trim();
  const styleId = findShapeStyleId(shapeInfo);
  const fill = styleFill(ctx, styleId);
  const stroke = styleStroke(ctx, styleId);
  const pathBytes = findPathBytes(shapeInfo);
  const svgPath =
    (pathBytes !== undefined ? parseTsdPathToSvg(pathBytes, geom.widthPt, geom.heightPt) : '') ||
    rectPath(geom.widthPt, geom.heightPt);
  const shapeContent = shapeContentOf(ctx, svgPath, fill, stroke);
  const hasText = blocks.some((block) => block.kind === 'paragraph' && block.children.length > 0);

  if (shapeContent !== undefined && (fill !== undefined || stroke !== undefined)) {
    const shapeId = `kn-${id}-shape`;
    elements.push(boxElement(shapeId, geom, originX, originY, zIndex, shapeContent));
    track(idsByDrawable, id, shapeId);
    zIndex += 1;
  }
  if (hasText) {
    const textId = `kn-${id}-text`;
    elements.push(boxElement(textId, geom, originX, originY, zIndex, { type: 'text', blocks }));
    track(idsByDrawable, id, textId);
    takeText(kind, plain);
    zIndex += 1;
  }
  return zIndex;
}

function boxElement(
  id: string,
  geom: TsdGeometry,
  originX: number,
  originY: number,
  zIndex: number,
  content: SlideElement['content'],
): SlideElement {
  return {
    id,
    xPt: finite(geom.xPt + originX),
    yPt: finite(geom.yPt + originY),
    widthPt: finite(Math.max(geom.widthPt, 0)),
    heightPt: finite(Math.max(geom.heightPt, 0)),
    ...(geom.angleDeg !== 0 && Number.isFinite(geom.angleDeg) ? { rotationDeg: geom.angleDeg } : {}),
    zIndex,
    content,
  };
}

function shapeContentOf(
  ctx: ParseCtx,
  svgPath: string,
  fill: TsdFill | undefined,
  stroke: TsdStroke | undefined,
): SlideElement['content'] | undefined {
  if (svgPath === '') return undefined;
  const painted = fillToShape(ctx, fill);
  const strokeProps = strokePropsOf(stroke);
  if (painted === undefined && strokeProps === undefined) return undefined;
  return {
    type: 'shape',
    svgPath,
    ...(painted ?? {}),
    ...(strokeProps ?? {}),
  };
}

function strokePropsOf(stroke: TsdStroke | undefined):
  | Pick<Extract<SlideElement['content'], { type: 'shape' }>, 'stroke' | 'strokeWidthPt' | 'strokeDash' | 'strokeLineCap' | 'strokeDashArray'>
  | undefined {
  if (stroke === undefined || stroke.dashStyle === 'none') return undefined;
  const dotted =
    stroke.dashStyle === 'dashed' &&
    stroke.dashArray !== undefined &&
    stroke.dashArray.length > 0 &&
    stroke.dashArray.every((n) => n <= Math.max(stroke.widthPt, 1));
  return {
    stroke: stroke.color,
    strokeWidthPt: finite(stroke.widthPt),
    strokeDash: stroke.dashStyle === 'dashed' ? (dotted ? 'dotted' : 'dashed') : 'solid',
    strokeLineCap: stroke.lineCap,
    ...(stroke.dashArray !== undefined && stroke.dashArray.length > 0
      ? { strokeDashArray: stroke.dashArray.map((n) => String(Math.round(n * 100) / 100)).join(' ') }
      : {}),
  };
}

function fillToShape(
  ctx: ParseCtx,
  fill: TsdFill | undefined,
): Pick<Extract<SlideElement['content'], { type: 'shape' }>, 'fill' | 'fillGradient' | 'fillImageAssetId' | 'fillImageRepeat'> | undefined {
  if (fill === undefined) return undefined;
  if (fill.kind === 'solid') return { fill: fill.color };
  if (fill.kind === 'gradient') {
    const css = gradientCss(fill);
    return css === undefined ? undefined : { fillGradient: css };
  }
  const asset = imageAssetFromFill(ctx, fill);
  if (asset === undefined) return undefined;
  return {
    fillImageAssetId: asset.id,
    fillImageRepeat: fill.technique === 'tile' ? 'repeat' : fill.technique === 'original-size' ? 'no-repeat' : 'stretch',
  };
}

function fillToBackground(ctx: ParseCtx, fill: TsdFill): Partial<Pick<SlideNode, 'backgroundColor' | 'backgroundGradient' | 'backgroundImageAssetId' | 'backgroundImageRepeat'>> {
  if (fill.kind === 'solid') return { backgroundColor: fill.color };
  if (fill.kind === 'gradient') {
    const css = gradientCss(fill);
    return css === undefined ? {} : { backgroundGradient: css };
  }
  const asset = imageAssetFromFill(ctx, fill);
  if (asset === undefined) return {};
  return {
    backgroundImageAssetId: asset.id,
    backgroundImageRepeat: fill.technique === 'tile' ? 'repeat' : fill.technique === 'original-size' ? 'no-repeat' : 'stretch',
  };
}

function unresolvedStyleImageName(ctx: ParseCtx, styleId: number | undefined, depth = 0): string | undefined {
  if (styleId === undefined || depth > 8) return undefined;
  const msg = messageOf(ctx.graph, styleId);
  if (msg === undefined) return undefined;
  const props = fieldBytes(msg.fields, 11);
  if (props !== undefined) {
    const fillBytes = fieldBytes(safeFields(props) ?? [], 1);
    if (fillBytes !== undefined) {
      try {
        const fill = parseTsdFill(fillBytes, ctx.graph);
        if (fill?.kind === 'image' && fill.dataId !== undefined) {
          return ctx.dataNames.get(fill.dataId);
        }
      } catch {
        /* ignore */
      }
    }
  }
  return unresolvedStyleImageName(ctx, parentStyleId(msg), depth + 1);
}

function hexLuminance(hex: string): number | undefined {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return undefined;
  const n = Number.parseInt(m[1]!, 16);
  const r = ((n >> 16) & 0xff) / 255;
  const g = ((n >> 8) & 0xff) / 255;
  const b = (n & 0xff) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function inferThemeBackdropFallback(
  ctx: ParseCtx,
  slide: IwaMessage,
  template: IwaMessage | undefined,
  elements: readonly SlideElement[],
): Partial<Pick<SlideNode, 'backgroundColor' | 'backgroundGradient'>> | undefined {
  const presetName =
    unresolvedStyleImageName(ctx, safeRef(slide.fields, 1)) ??
    (template !== undefined ? unresolvedStyleImageName(ctx, safeRef(template.fields, 1)) : undefined);
  if (presetName !== undefined) {
    if (/gradient/i.test(presetName)) {
      return { backgroundGradient: 'linear-gradient(180deg, #214068 0%, #0d1d34 100%)' };
    }
    if (/slate|black|dark|chalk|night|space/i.test(presetName)) {
      return { backgroundColor: '#1b2029' };
    }
  }
  let lightCount = 0;
  let darkCount = 0;
  for (const el of elements) {
    if (el.content.type !== 'text') continue;
    for (const block of el.content.blocks) {
      if (block.kind !== 'paragraph') continue;
      for (const child of block.children) {
        if (child.kind !== 'text' || child.text.trim() === '') continue;
        const lum = child.style.color !== undefined ? hexLuminance(child.style.color) : 0;
        if (lum === undefined) continue;
        if (lum >= 0.8) lightCount += 1;
        else darkCount += 1;
      }
    }
  }
  if (lightCount > 0 && darkCount === 0) {
    return { backgroundColor: '#1b2432' };
  }
  return undefined;
}

function imageAssetFromFill(ctx: ParseCtx, fill: Extract<TsdFill, { kind: 'image' }>): AssetEntry | undefined {
  if (fill.dataId !== undefined) {
    const media = mediaFor(ctx, fill.dataId);
    if (media !== undefined && media.mimeType.startsWith('image/')) {
      const asset = assetFromMedia(fill.dataId, media);
      rememberAsset(ctx, asset);
      return asset;
    }
  }
  if (fill.asset !== undefined && fill.asset.mimeType.startsWith('image/')) {
    const asset = assetFromMedia(fill.dataId ?? hashBytes(fill.asset.bytes), fill.asset);
    rememberAsset(ctx, asset);
    return asset;
  }
  return undefined;
}

function gradientCss(fill: Extract<TsdFill, { kind: 'gradient' }>): string | undefined {
  if (fill.stops.length === 0) return undefined;
  const stops = fill.stops.map((stop) => `${stop.color} ${Math.round(stop.offset * 1000) / 10}%`);
  if (stops.length === 1) stops.push(stops[0]!);
  const list = stops.join(', ');
  if (fill.gradientKind === 'radial') return `radial-gradient(circle, ${list})`;
  const angle = Number.isFinite(fill.angleDeg) ? Math.round(fill.angleDeg * 100) / 100 : 180;
  return `linear-gradient(${angle}deg, ${list})`;
}

function registerEmbeddedImages(ctx: ParseCtx): void {
  for (const [id, media] of ctx.graph.mediaById) {
    if (media.mimeType.startsWith('image/') && media.bytes.length >= 8) rememberAsset(ctx, assetFromMedia(id, media));
  }
  for (const obj of ctx.graph.byType.get(IMAGE) ?? []) {
    const msg = obj.messages.find((m) => m.type === IMAGE);
    if (msg === undefined) continue;
    const asset = resolveImageAsset(ctx, msg.bytes);
    if (asset !== undefined) rememberAsset(ctx, asset);
  }
}

function resolveImageAsset(ctx: ParseCtx, bytes: Uint8Array): AssetEntry | undefined {
  const fields = safeFields(bytes);
  if (fields === undefined) return undefined;
  for (const fieldNumber of [11, 13, 12, 2, 6, 8]) {
    const id = safeRef(fields, fieldNumber);
    if (id === undefined) continue;
    const media = mediaFor(ctx, id);
    if (media !== undefined && media.mimeType.startsWith('image/') && media.bytes.length >= 8) {
      return assetFromMedia(id, media);
    }
  }
  return undefined;
}

function mediaFor(ctx: ParseCtx, id: number): IworkMediaAsset | undefined {
  const known = ctx.graph.mediaById.get(id);
  if (known !== undefined) return known;
  const name = ctx.dataNames.get(id);
  if (name === undefined) return undefined;
  const bytes = lookupName(ctx.names, name);
  if (bytes === undefined || bytes.length < 8) return undefined;
  return { fileName: name, mimeType: detectImageMime(bytes, name), bytes };
}

function assetFromMedia(id: number, media: IworkMediaAsset): AssetEntry {
  return {
    id: `iwork-media-${id}`,
    mimeType: media.mimeType,
    bytes: media.bytes,
    ...(media.fileName !== undefined ? { fileName: media.fileName } : {}),
  };
}

function rememberAsset(ctx: ParseCtx, asset: AssetEntry): void {
  if (!ctx.assets.has(asset.id)) ctx.assets.set(asset.id, asset);
}

function noteBlocks(ctx: ParseCtx, noteId: number | undefined): readonly BlockNode[] | undefined {
  if (noteId === undefined) return undefined;
  const note = messageOf(ctx.graph, noteId);
  if (note === undefined) return undefined;
  const storageId = safeRef(note.fields, 1);
  if (storageId === undefined || messageOf(ctx.graph, storageId, STORAGE) === undefined) return undefined;
  const blocks = storageToBlocks(ctx, storageId);
  return blocks.length > 0 ? blocks : undefined;
}

function readTransition(fields: readonly ProtoField[]): SlideTransition | undefined {
  const archive = fieldBytes(fields, 4);
  if (archive === undefined) return undefined;
  const attrs = fieldBytes(safeFields(archive) ?? [], 2);
  if (attrs === undefined) return undefined;
  const attrFields = safeFields(attrs) ?? [];
  const anim = fieldBytes(attrFields, 8);
  const animFields = anim === undefined ? undefined : safeFields(anim);
  const effect =
    (animFields ? getString(animFields, 2) : undefined) ??
    getString(attrFields, 2) ??
    getString(attrFields, 1);
  if (effect === undefined || effect === '' || effect.toLowerCase() === 'none') return undefined;
  const seconds = getDoubleSafe(attrFields, 3) ?? (animFields ? getDoubleSafe(animFields, 3) : undefined) ?? 0;
  const automatic = getBool(attrFields, 6) === true || (animFields ? getBool(animFields, 6) === true : false);
  const delay = getFloat(attrFields, 5);
  return {
    kind: effect,
    durationMs: Math.max(0, Math.round(seconds * 1000)),
    advanceOnClick: !automatic,
    ...(automatic && delay !== undefined && delay > 0 ? { advanceAfterMs: Math.round(delay * 1000) } : {}),
  };
}

function readBuilds(ctx: ParseCtx, fields: readonly ProtoField[], idsByDrawable: Map<number, string[]>): SlideAnimationStep[] {
  const steps: SlideAnimationStep[] = [];
  for (const field of getFields(fields, 2)) {
    const buildId = refOf(field);
    if (buildId === undefined) continue;
    const build = messageOf(ctx.graph, buildId);
    if (build === undefined) continue;
    const drawableId = safeRef(build.fields, 1);
    const elementIds = drawableId === undefined ? [] : (idsByDrawable.get(drawableId) ?? []);
    if (elementIds.length === 0) continue;
    const attrs = fieldBytes(build.fields, 4);
    const attrFields = attrs === undefined ? undefined : safeFields(attrs);
    const effect = (attrFields ? getString(attrFields, 2) : undefined) ?? getString(build.fields, 2);
    const chunkFields = getFields(fields, 3)
      .map((chunk) => (chunk.bytes === undefined ? undefined : safeFields(chunk.bytes)))
      .filter((chunk): chunk is ProtoField[] => chunk !== undefined);
    const withPrevious = chunkFields.some((chunk) => getBool(chunk, 5) === true || getBool(chunk, 6) === true);
    const step: SlideAnimationStep = {
      elementIds,
      trigger: withPrevious && steps.length > 0 ? 'withPrevious' : 'click',
      ...(effect !== undefined && effect !== '' ? { effect } : {}),
    };
    if (step.trigger === 'withPrevious' && steps.length > 0) {
      const prev = steps[steps.length - 1]!;
      steps[steps.length - 1] = { ...prev, elementIds: [...prev.elementIds, ...elementIds] };
    } else {
      steps.push(step);
    }
  }
  return steps;
}

// ---------------------------------------------------------------------------
// TSWP text
// ---------------------------------------------------------------------------

function storageToBlocks(ctx: ParseCtx, storageId: number): BlockNode[] {
  const msg = messageOf(ctx.graph, storageId, STORAGE);
  if (msg === undefined) return [];
  const text = normalizeStorageText(
    getFields(msg.fields, 3)
      .filter((field) => field.wireType === 2 && field.bytes !== undefined)
      .map((field) => new TextDecoder('utf-8').decode(field.bytes!))
      .join(''),
  );
  if (text.trim() === '') return [];

  const paraStyles = readRefTable(msg.fields, 5);
  const charStyles = readRefTable(msg.fields, 8);
  const listStyles = readRefTable(msg.fields, 7);
  const paraData = readParaData(msg.fields, 6);
  const links = readLinks(ctx, msg.fields);

  const starts = paragraphStarts(text);
  const blocks: BlockNode[] = [];
  const counters = new Map<string, number>();
  for (const start of starts) {
    const end = nextParagraphEnd(text, start);
    const raw = text.slice(start, end);
    const body = raw.replace(/[\u0000\uFFFC]/g, '');
    if (body.trim() === '') continue;

    const paraStyleId = refAt(paraStyles, start);
    const baseChar = resolveCharStyle(ctx, paraStyleId);
    const paraProps = resolveParaProps(ctx, paraStyleId);
    const listStyleId = refAt(listStyles, start);
    const list = listMeta(ctx, listStyleId, dataAt(paraData, start), counters);
    const children = runsForRange(ctx, text, start, end, baseChar, charStyles, links);
    if (children.length === 0) continue;
    for (const child of children) {
      if (child.kind === 'text') {
        ctx.scripts.add(child.text);
        if (child.style.fontFamily !== undefined) ctx.fonts.add(child.style.fontFamily);
      }
    }
    const paragraph: ParagraphBlock = {
      kind: 'paragraph',
      style: paraStyleOf(paraProps),
      pagination: {},
      ...(list !== undefined ? { list } : {}),
      children,
    };
    blocks.push(paragraph);
  }
  return blocks;
}

function runsForRange(
  ctx: ParseCtx,
  text: string,
  start: number,
  end: number,
  base: CharStyle,
  charStyles: readonly AttrRef[],
  links: readonly { index: number; end: number; href: string }[],
): InlineNode[] {
  const points = new Set<number>([start, end]);
  for (const style of charStyles) {
    if (style.index > start && style.index < end) points.add(style.index);
  }
  for (const link of links) {
    if (link.index > start && link.index < end) points.add(link.index);
    if (link.end > start && link.end < end) points.add(link.end);
  }
  const cuts = [...points].sort((a, b) => a - b);
  const nodes: InlineNode[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const from = cuts[i]!;
    const to = cuts[i + 1]!;
    const slice = text.slice(from, to);
    const pieces = slice.split(/[\u2028\u000b]/);
    pieces.forEach((piece, pieceIndex) => {
      if (pieceIndex > 0) nodes.push({ kind: 'break', breakType: 'line' });
      const visible = piece.replace(/[\u0000-\u0008\u000c-\u001f\uFFFC\n\u2029]/g, '');
      if (visible === '') return;
      const over = resolveCharStyle(ctx, refAt(charStyles, from));
      const style = toRunStyle(mergeChar(base, over));
      const link = links.find((item) => from >= item.index && from < item.end);
      const run: InlineNode = { kind: 'text', text: visible, style };
      if (link !== undefined) {
        nodes.push({ kind: 'hyperlink', href: link.href, external: true, children: [run] });
      } else {
        nodes.push(run);
      }
    });
  }
  return nodes;
}

function readLinks(ctx: ParseCtx, fields: readonly ProtoField[]): { index: number; end: number; href: string }[] {
  const table = readRefTable(fields, 11);
  const links: { index: number; end: number; href: string }[] = [];
  for (let i = 0; i < table.length; i++) {
    const entry = table[i]!;
    if (entry.refId === undefined) continue;
    const href = hyperlinkHref(ctx, entry.refId);
    if (href === undefined) continue;
    const end = table[i + 1]?.index ?? Number.MAX_SAFE_INTEGER;
    links.push({ index: entry.index, end, href });
  }
  return links;
}

function hyperlinkHref(ctx: ParseCtx, id: number): string | undefined {
  const msg = messageOf(ctx.graph, id);
  if (msg === undefined) return undefined;
  const candidates = [getString(msg.fields, 2), getString(msg.fields, 1)];
  for (const field of msg.fields) {
    if (field.wireType === 2 && field.bytes !== undefined && field.bytes.length > 0 && field.bytes.length < 2048) {
      const nested = safeFields(field.bytes);
      if (nested !== undefined) {
        const nestedUrl = getString(nested, 2) ?? getString(nested, 1);
        if (nestedUrl !== undefined) candidates.push(nestedUrl);
      }
    }
  }
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const safe = sanitizeHref(candidate.trim());
    if (safe !== null) return safe;
  }
  return undefined;
}

function listMeta(
  ctx: ParseCtx,
  listStyleId: number | undefined,
  level: number,
  counters: Map<string, number>,
): ListItemMeta | undefined {
  if (listStyleId === undefined) return undefined;
  const info = listStyleInfo(ctx, listStyleId);
  if (info === undefined) return undefined;
  const label = info.types[Math.min(level, info.types.length - 1)] ?? 0;
  if (label === 0) return undefined;
  const ordered = label === 3;
  const key = `${listStyleId}:${level}`;
  const next = (counters.get(key) ?? 0) + 1;
  counters.set(key, next);
  const bullet = info.strings[Math.min(level, Math.max(info.strings.length - 1, 0))] ?? '•';
  const markerText = ordered ? `${next}.` : bullet === '' ? '•' : bullet;
  return {
    listId: `kn-list-${listStyleId}`,
    level,
    ordered,
    markerText,
  };
}

function listStyleInfo(ctx: ParseCtx, id: number): { types: number[]; strings: string[] } | undefined {
  const seen = new Set<number>();
  let current: number | undefined = id;
  while (current !== undefined && !seen.has(current) && seen.size < 8) {
    seen.add(current);
    const msg = messageOf(ctx.graph, current);
    if (msg === undefined) return undefined;
    const types = repeatedUints(msg.fields, 11);
    const strings = repeatedStrings(msg.fields, 16);
    if (types.length > 0) return { types, strings };
    current = parentStyleId(msg);
  }
  return undefined;
}

function resolveCharStyle(ctx: ParseCtx, styleId: number | undefined): CharStyle {
  const chain: CharStyle[] = [];
  const seen = new Set<number>();
  let current = styleId;
  while (current !== undefined && !seen.has(current) && chain.length < 8) {
    seen.add(current);
    const msg = messageOf(ctx.graph, current);
    if (msg === undefined) break;
    const charBytes = fieldBytes(msg.fields, 11);
    if (charBytes !== undefined) {
      const fields = safeFields(charBytes);
      if (fields !== undefined) chain.push(readCharStyle(fields));
    }
    current = parentStyleId(msg);
  }
  return chain.reverse().reduce<CharStyle>((base, over) => mergeChar(base, over), {});
}

function resolveParaProps(ctx: ParseCtx, styleId: number | undefined): ParagraphStyle {
  const chain: ParagraphStyle[] = [];
  const seen = new Set<number>();
  let current = styleId;
  while (current !== undefined && !seen.has(current) && chain.length < 8) {
    seen.add(current);
    const msg = messageOf(ctx.graph, current);
    if (msg === undefined) break;
    const paraBytes = fieldBytes(msg.fields, 12);
    if (paraBytes !== undefined) {
      const fields = safeFields(paraBytes);
      if (fields !== undefined) chain.push(readParaStyle(fields));
    }
    current = parentStyleId(msg);
  }
  return chain.reverse().reduce<ParagraphStyle>((base, over) => ({ ...base, ...over }), {});
}

function readCharStyle(fields: readonly ProtoField[]): CharStyle {
  const fontNull = getBool(fields, 4) === true;
  const colorNull = getBool(fields, 6) === true;
  const size = getFloat(fields, 3);
  const colorBytes = fieldBytes(fields, 7);
  let color: string | undefined;
  if (!colorNull && colorBytes !== undefined) {
    try {
      color = parseTspColor(colorBytes);
    } catch {
      color = undefined;
    }
  }
  const underline = getUint(fields, 11);
  const family = fontNull ? undefined : getString(fields, 5);
  return {
    ...(getBool(fields, 1) === true ? { bold: true } : {}),
    ...(getBool(fields, 2) === true ? { italic: true } : {}),
    ...(size !== undefined && size > 0 ? { fontSizePt: size } : {}),
    ...(family !== undefined && family !== '' ? { fontFamily: family } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(underline === 1 ? { underline: 'single' as const } : {}),
    ...(underline === 2 ? { underline: 'double' as const } : {}),
    ...(underline === 3 ? { underline: 'wave' as const } : {}),
  };
}

function readParaStyle(fields: readonly ProtoField[]): ParagraphStyle {
  const alignment = alignmentOf(getUint(fields, 1));
  const before = getFloat(fields, 21);
  const after = getFloat(fields, 20);
  const left = getFloat(fields, 11);
  const right = getFloat(fields, 19);
  const first = getFloat(fields, 7);
  return {
    ...(alignment !== undefined ? { alignment } : {}),
    ...(before !== undefined && before !== 0 ? { spaceBeforePt: before } : {}),
    ...(after !== undefined && after !== 0 ? { spaceAfterPt: after } : {}),
    ...(left !== undefined && left !== 0 ? { indentLeftPt: left } : {}),
    ...(right !== undefined && right !== 0 ? { indentRightPt: right } : {}),
    ...(first !== undefined && first !== 0 ? { firstLineIndentPt: first } : {}),
  };
}

function alignmentOf(value: number | undefined): TextAlignment | undefined {
  if (value === 0) return 'left';
  if (value === 1) return 'right';
  if (value === 2) return 'center';
  if (value === 3) return 'justify';
  if (value === 4) return 'start';
  return undefined;
}

function mergeChar(base: CharStyle, over: CharStyle): CharStyle {
  const fontSizePt = over.fontSizePt ?? base.fontSizePt;
  const fontFamily = over.fontFamily ?? base.fontFamily;
  const color = over.color ?? base.color;
  const underline = over.underline ?? base.underline;
  return {
    ...(base.bold || over.bold ? { bold: true } : {}),
    ...(base.italic || over.italic ? { italic: true } : {}),
    ...(fontSizePt !== undefined ? { fontSizePt } : {}),
    ...(fontFamily !== undefined ? { fontFamily } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(underline !== undefined ? { underline } : {}),
  };
}

function toRunStyle(style: CharStyle): RunStyle {
  return {
    ...(style.bold ? { bold: true } : {}),
    ...(style.italic ? { italic: true } : {}),
    ...(style.fontSizePt !== undefined ? { fontSizePt: style.fontSizePt } : {}),
    ...(style.fontFamily !== undefined ? { fontFamily: style.fontFamily } : {}),
    ...(style.color !== undefined ? { color: style.color } : {}),
    ...(style.underline !== undefined ? { underline: style.underline } : {}),
  };
}

function paraStyleOf(style: ParagraphStyle): ParagraphStyle {
  return style;
}

function readRefTable(fields: readonly ProtoField[], fieldNumber: number): AttrRef[] {
  const table = fieldBytes(fields, fieldNumber);
  if (table === undefined) return [];
  const out: AttrRef[] = [];
  for (const entry of getFields(safeFields(table) ?? [], 1)) {
    if (entry.bytes === undefined) continue;
    const inner = safeFields(entry.bytes);
    if (inner === undefined) continue;
    const index = getUint(inner, 1);
    if (index === undefined) continue;
    const refId = safeRef(inner, 2);
    out.push({ index, ...(refId !== undefined ? { refId } : {}) });
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

function readParaData(fields: readonly ProtoField[], fieldNumber: number): ParaData[] {
  const table = fieldBytes(fields, fieldNumber);
  if (table === undefined) return [];
  const out: ParaData[] = [];
  for (const entry of getFields(safeFields(table) ?? [], 1)) {
    if (entry.bytes === undefined) continue;
    const inner = safeFields(entry.bytes);
    if (inner === undefined) continue;
    const index = getUint(inner, 1);
    if (index === undefined) continue;
    out.push({ index, level: getUint(inner, 2) ?? 0 });
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

function refAt(table: readonly AttrRef[], index: number): number | undefined {
  let ref: number | undefined;
  for (const entry of table) {
    if (entry.index > index) break;
    ref = entry.refId;
  }
  return ref;
}

function dataAt(table: readonly ParaData[], index: number): number {
  let level = 0;
  for (const entry of table) {
    if (entry.index > index) break;
    level = entry.level;
  }
  return level;
}

function paragraphStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n' || ch === '\u2029') starts.push(i + 1);
  }
  return starts;
}

function nextParagraphEnd(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    if (text[i] === '\n' || text[i] === '\u2029') return i;
  }
  return text.length;
}

function normalizeStorageText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function parentStyleId(msg: IwaMessage): number | undefined {
  const superBytes = fieldBytes(msg.fields, 1);
  if (superBytes !== undefined) {
    const parent = safeRef(safeFields(superBytes) ?? [], 3);
    if (parent !== undefined) return parent;
  }
  return safeRef(msg.fields, 3);
}

function storageIdOf(ctx: ParseCtx, bytes: Uint8Array): number | undefined {
  const fields = safeFields(bytes);
  if (fields === undefined) return undefined;
  const direct = storageRef(ctx, fields);
  if (direct !== undefined) return direct;
  const nested = fieldBytes(fields, 1);
  if (nested === undefined) return undefined;
  return storageRef(ctx, safeFields(nested) ?? []);
}

function storageRef(ctx: ParseCtx, fields: readonly ProtoField[]): number | undefined {
  for (const fieldNumber of [4, 2, 3]) {
    const id = safeRef(fields, fieldNumber);
    if (id !== undefined && messageOf(ctx.graph, id, STORAGE) !== undefined) return id;
  }
  return undefined;
}

function styleFill(ctx: ParseCtx, styleId: number | undefined, depth = 0): TsdFill | undefined {
  if (styleId === undefined || depth > 8) return undefined;
  const msg = messageOf(ctx.graph, styleId);
  if (msg === undefined) return undefined;
  const props = fieldBytes(msg.fields, 11);
  if (props !== undefined) {
    const fillBytes = fieldBytes(safeFields(props) ?? [], 1);
    if (fillBytes !== undefined) {
      try {
        const fill = parseTsdFill(fillBytes, ctx.graph);
        if (fill !== undefined) {
          if (fill.kind === 'image') {
            const asset = imageAssetFromFill(ctx, fill);
            if (asset !== undefined) return fill;
          } else {
            return fill;
          }
        }
      } catch {
        // Unreadable fill: try the parent style.
      }
    }
  }
  return styleFill(ctx, parentStyleId(msg), depth + 1);
}

function styleStroke(ctx: ParseCtx, styleId: number | undefined, depth = 0): TsdStroke | undefined {
  if (styleId === undefined || depth > 8) return undefined;
  const msg = messageOf(ctx.graph, styleId);
  if (msg === undefined) return undefined;
  const props = fieldBytes(msg.fields, 11);
  if (props !== undefined) {
    const strokeBytes = fieldBytes(safeFields(props) ?? [], 2);
    if (strokeBytes !== undefined) {
      try {
        const stroke = parseTsdStroke(strokeBytes);
        if (stroke !== undefined && stroke.dashStyle !== 'none') return stroke;
      } catch {
        // Ignore a corrupt stroke and keep walking parents.
      }
    }
  }
  return styleStroke(ctx, parentStyleId(msg), depth + 1);
}

function tableFromGrid(
  ctx: ParseCtx,
  cells: readonly string[][],
  headerRows: number,
  widthPt: number,
  caption: string | undefined,
): TableBlock {
  const columns = cells.reduce((max, row) => Math.max(max, row.length), 0);
  const columnWidth = columns > 0 ? widthPt / columns : widthPt;
  const rows: TableRow[] = cells.map((row, rowIndex) => ({
    isHeader: rowIndex < headerRows,
    cantSplit: false,
    cells: Array.from({ length: columns }, (_, column): TableCell => {
      const text = row[column] ?? '';
      if (text !== '') ctx.scripts.add(text);
      return {
        colSpan: 1,
        rowSpan: 1,
        blocks: text === '' ? [] : [plainParagraph(text)],
      };
    }),
  }));
  return {
    kind: 'table',
    ...(caption !== undefined && caption !== '' ? { caption } : {}),
    widthPt: finite(widthPt),
    columnWidthsPt: Array.from({ length: columns }, () => finite(columnWidth)),
    rows,
  };
}

function plainParagraph(text: string): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children: [{ kind: 'text', text, style: {} }],
  };
}

function blockPlain(block: BlockNode): string {
  if (block.kind !== 'paragraph') return '';
  return block.children
    .map((child) => {
      if (child.kind === 'text') return child.text;
      if (child.kind === 'hyperlink') return child.children.map((node) => (node.kind === 'text' ? node.text : '')).join('');
      if (child.kind === 'break') return '\n';
      return '';
    })
    .join('');
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

function geometryOf(bytes: Uint8Array): TsdGeometry | undefined {
  const found = findGeometryBytes(bytes, 0);
  if (found === undefined) return undefined;
  try {
    return parseTsdGeometry(found);
  } catch {
    return undefined;
  }
}

function findGeometryBytes(bytes: Uint8Array, depth: number): Uint8Array | undefined {
  if (depth > 6) return undefined;
  if (isGeometryBytes(bytes)) return bytes;
  const fields = safeFields(bytes);
  const nested = fields === undefined ? undefined : fieldBytes(fields, 1);
  if (nested === undefined) return undefined;
  return findGeometryBytes(nested, depth + 1);
}

function isFloatPairArchive(bytes: Uint8Array): boolean {
  const fields = safeFields(bytes);
  if (fields === undefined || fields.length === 0 || fields.length > 2) return false;
  return fields.every((field) => field.wireType === 5 && (field.fieldNumber === 1 || field.fieldNumber === 2));
}

function isGeometryBytes(bytes: Uint8Array): boolean {
  const fields = safeFields(bytes);
  if (fields === undefined) return false;
  const point = fieldBytes(fields, 1);
  const size = fieldBytes(fields, 2);
  if (point === undefined || size === undefined) return false;
  return isFloatPairArchive(point) && isFloatPairArchive(size);
}

function isDrawableBytes(bytes: Uint8Array): boolean {
  const nested = fieldBytes(safeFields(bytes) ?? [], 1);
  return nested !== undefined && isGeometryBytes(nested);
}

function findShapeStyleId(bytes: Uint8Array, depth = 0): number | undefined {
  if (depth > 6) return undefined;
  const fields = safeFields(bytes);
  if (fields === undefined) return undefined;
  const nested = fieldBytes(fields, 1);
  const style = safeRef(fields, 2);
  if (nested !== undefined && isDrawableBytes(nested) && style !== undefined) return style;
  if (nested === undefined) return undefined;
  return findShapeStyleId(nested, depth + 1);
}

function findPathBytes(bytes: Uint8Array, depth = 0): Uint8Array | undefined {
  if (depth > 6) return undefined;
  const fields = safeFields(bytes);
  if (fields === undefined) return undefined;
  const nested = fieldBytes(fields, 1);
  if (nested !== undefined && isDrawableBytes(nested)) {
    const path = fieldBytes(fields, 3);
    if (path !== undefined) return path;
  }
  if (nested === undefined) return undefined;
  return findPathBytes(nested, depth + 1);
}

function zeroGeometry(): TsdGeometry {
  return { xPt: 0, yPt: 0, widthPt: 0, heightPt: 0, angleDeg: 0, flags: 0 };
}

function rectPath(width: number, height: number): string {
  if (!(width > 0) || !(height > 0)) return '';
  const w = fmt(width);
  const h = fmt(height);
  return `M 0 0 L ${w} 0 L ${w} ${h} L 0 ${h} Z`;
}

function fmt(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function primaryDrawable(obj: IwaArchiveObject): IwaMessage | undefined {
  for (const type of [PLACEHOLDER, SHAPE_INFO, IMAGE, GROUP, TABLE_INFO, IWORK_MESSAGE_TYPES.TSD_MOVIE, IWORK_MESSAGE_TYPES.TSD_SHAPE]) {
    const msg = obj.messages.find((message) => message.type === type);
    if (msg !== undefined) return msg;
  }
  return obj.messages[0];
}

function messageOf(graph: IworkGraph, id: number, type?: number): IwaMessage | undefined {
  const obj = graph.objects.get(id);
  if (obj === undefined) return undefined;
  if (type === undefined) return obj.messages[0];
  return obj.messages.find((message) => message.type === type);
}

function refs(fields: readonly ProtoField[], fieldNumber: number): number[] {
  const out: number[] = [];
  for (const field of getFields(fields, fieldNumber)) {
    const id = refOf(field);
    if (id !== undefined) out.push(id);
  }
  return out;
}

function refOf(field: ProtoField): number | undefined {
  if (field.wireType !== 2 || field.bytes === undefined) return undefined;
  return getUint(safeFields(field.bytes) ?? [], 1);
}

function fieldBytes(fields: readonly ProtoField[], fieldNumber: number): Uint8Array | undefined {
  return getBytes(fields, fieldNumber);
}

function getMessageFieldsSafe(fields: readonly ProtoField[], fieldNumber: number): ProtoField[] | undefined {
  const bytes = fieldBytes(fields, fieldNumber);
  if (bytes === undefined) return undefined;
  return safeFields(bytes);
}

function safeFields(bytes: Uint8Array): ProtoField[] | undefined {
  try {
    return decodeProtoFields(bytes);
  } catch {
    return undefined;
  }
}

/** Reads a `TSP.Reference` without throwing when the field is not a reference. */
function safeRef(fields: readonly ProtoField[], fieldNumber: number): number | undefined {
  const bytes = fieldBytes(fields, fieldNumber);
  if (bytes === undefined || bytes.length === 0) return undefined;
  const inner = safeFields(bytes);
  if (inner === undefined || inner.length === 0) return undefined;
  const id = getUint(inner, 1);
  return id !== undefined && Number.isFinite(id) ? id : undefined;
}

function repeatedUints(fields: readonly ProtoField[], fieldNumber: number): number[] {
  const out: number[] = [];
  for (const field of getFields(fields, fieldNumber)) {
    if (field.wireType === 0 && field.varint !== undefined) {
      out.push(Number(field.varint));
    } else if (field.wireType === 2 && field.bytes !== undefined) {
      let pos = 0;
      while (pos < field.bytes.length) {
        try {
          const next = readVarint(field.bytes, pos);
          out.push(Number(next.value));
          pos = next.nextOffset;
        } catch {
          break;
        }
      }
    }
  }
  return out;
}

function repeatedStrings(fields: readonly ProtoField[], fieldNumber: number): string[] {
  const out: string[] = [];
  for (const field of getFields(fields, fieldNumber)) {
    if (field.wireType === 2 && field.bytes !== undefined && field.bytes.length > 0) {
      const text = new TextDecoder('utf-8').decode(field.bytes);
      if (text !== '') out.push(text);
    }
  }
  return out;
}

function getDoubleSafe(fields: readonly ProtoField[], fieldNumber: number): number | undefined {
  const field = [...fields].reverse().find((item) => item.fieldNumber === fieldNumber);
  if (field?.wireType !== 1 || field.fixed64 === undefined) return undefined;
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setBigUint64(0, field.fixed64, true);
  return view.getFloat64(0, true);
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function track(map: Map<number, string[]>, drawableId: number, elementId: string): void {
  const list = map.get(drawableId);
  if (list === undefined) map.set(drawableId, [elementId]);
  else list.push(elementId);
}

function hashBytes(bytes: Uint8Array): number {
  let hash = 0;
  const limit = Math.min(bytes.length, 64);
  for (let i = 0; i < limit; i++) hash = (hash * 33 + bytes[i]!) >>> 0;
  return hash || 1;
}

function readDataNames(graph: IworkGraph): Map<number, string> {
  const map = new Map<number, string>();
  const meta =
    graph.byType.get(IWORK_MESSAGE_TYPES.TSP_PACKAGE_METADATA)?.[0] ??
    (graph.objects.get(2)?.messages.some((message) => message.type === IWORK_MESSAGE_TYPES.TSP_PACKAGE_METADATA)
      ? graph.objects.get(2)
      : undefined);
  const msg = meta?.messages.find((message) => message.type === IWORK_MESSAGE_TYPES.TSP_PACKAGE_METADATA) ?? meta?.messages[0];
  if (msg === undefined) return map;
  for (const field of getFields(msg.fields, 4)) {
    if (field.bytes === undefined) continue;
    const inner = safeFields(field.bytes);
    if (inner === undefined) continue;
    const id = getUint(inner, 1);
    const name = getString(inner, 4) ?? getString(inner, 3);
    if (id !== undefined && name !== undefined && name !== '') map.set(id, name);
  }
  return map;
}

function archiveNameMap(archive: Archive): Map<string, Uint8Array> {
  const map = new Map<string, Uint8Array>();
  const add = (name: string, bytes: Uint8Array): void => {
    const norm = name.replace(/^\/+/, '');
    const lower = norm.toLowerCase();
    if (!map.has(lower)) map.set(lower, bytes);
    const base = lower.split('/').pop();
    if (base !== undefined && !map.has(base)) map.set(base, bytes);
  };
  for (const [name, bytes] of archive.parts) {
    add(name, bytes);
    if (name.toLowerCase().endsWith('index.zip')) {
      try {
        const inner = unzipSync(bytes);
        for (const [innerName, innerBytes] of Object.entries(inner)) add(innerName, innerBytes);
      } catch {
        // Index.zip that is not a zip is ignored; IWA bytes are already on the graph.
      }
    }
  }
  return map;
}

function lookupName(map: Map<string, Uint8Array>, name: string): Uint8Array | undefined {
  const lower = name.replace(/^\/+/, '').toLowerCase();
  return map.get(lower) ?? map.get(`data/${lower}`) ?? map.get(lower.split('/').pop() ?? lower);
}

// ---------------------------------------------------------------------------
// Legacy iWork '09 index.apxl
// ---------------------------------------------------------------------------

const LEGACY_SKIP = new Set(['stylesheet', 'styles', 'anon-styles', 'thumbnails', 'notes']);
const LEGACY_DRAW = new Set([
  'title-placeholder',
  'body-placeholder',
  'object-placeholder',
  'slide-number-placeholder',
  'media',
  'tabular-info',
  'shape',
  'image',
  'group',
]);

function parseLegacyKeynote(archive: Archive, graph: IworkGraph, diag: DiagnosticCollector): PresentationIR {
  const xml = readLegacyXml(archive, graph);
  if (xml === undefined || !xml.includes('<')) {
    throw new DocumentParseError('MISSING_PART', 'Legacy Keynote package has no index.apxl', { part: 'index.apxl' });
  }
  const root = parseXml(xml, 'index.apxl');
  const presentation = root.localName === 'presentation' ? root : findDescendant(root, 'presentation');
  if (presentation === undefined) {
    throw new DocumentParseError('UNSUPPORTED_FORMAT', 'index.apxl has no key:presentation root', { part: 'index.apxl' });
  }

  const ctx = createCtx(archive, graph, diag, 'index.apxl');
  const ids = indexXmlIds(presentation);
  const sizeEl = findDescendant(presentation, 'size');
  const slideWidthPt = positive(attrNum(sizeEl, 'w')) ?? DEFAULT_SLIDE_WIDTH_PT;
  const slideHeightPt = positive(attrNum(sizeEl, 'h')) ?? DEFAULT_SLIDE_HEIGHT_PT;
  const slideList = findChild(presentation, 'slide-list') ?? findDescendant(presentation, 'slide-list');
  const slideEls = slideList === undefined ? [] : collectLegacySlides(slideList);
  if (slideEls.length > MAX_SLIDES) {
    diag.warn('SLIDE_LIMIT', 'index.apxl', `Presentation has ${slideEls.length} slides; only the first ${MAX_SLIDES} are read`);
  }

  const slides: SlideNode[] = [];
  for (const slideEl of slideEls.slice(0, MAX_SLIDES)) {
    slides.push(parseLegacySlide(ctx, slideEl, slides.length, ids));
  }

  const playMode = (getAttrLocal(presentation, 'play-mode') ?? '').toLowerCase();
  const loop = (getAttrLocal(presentation, 'mode') ?? '').toLowerCase() === 'loop';
  const showSettings: PresentationShowSettings = {
    mode: playMode === 'hyperlinks' ? 'browse' : playMode === 'autoplay' || playMode === 'self-playing' ? 'kiosk' : 'present',
    loop,
  };

  return {
    kind: 'presentation',
    format: 'key',
    metadata: {
      ...graph.metadata,
      ...(graph.metadata.application === undefined ? { application: 'Keynote' } : {}),
    },
    fonts: [...ctx.fonts].map((name) => ({ name })),
    detectedScripts: ctx.scripts.result(),
    assets: Object.fromEntries(ctx.assets),
    diagnostics: [],
    slideWidthPt,
    slideHeightPt,
    slides,
    showSettings,
  };
}

function readLegacyXml(archive: Archive, graph: IworkGraph): string | undefined {
  for (const [name, bytes] of archive.parts) {
    const base = name.split('/').pop()?.toLowerCase() ?? '';
    if (base === 'index.apxl') return strFromU8(bytes);
    if (base === 'index.apxl.gz') {
      try {
        return strFromU8(gunzipSync(bytes));
      } catch {
        return undefined;
      }
    }
  }
  return graph.xmlIndexText;
}

function parseLegacySlide(ctx: ParseCtx, slideEl: XmlElement, index: number, ids: Map<string, XmlElement>): SlideNode {
  const hidden =
    truthy(getAttrLocal(slideEl, 'hidden')) ||
    truthy(getAttrLocal(slideEl, 'skipped')) ||
    getAttrLocal(slideEl, 'visibility') === 'hidden';
  const name = getAttrLocal(slideEl, 'ID') ?? getAttrLocal(slideEl, 'name');
  const elements: SlideElement[] = [];
  let zIndex = 0;
  let title: string | undefined;
  const drawables = collectLegacyDrawables(slideEl);
  for (const drawable of drawables) {
    if (elements.length >= MAX_ELEMENTS) break;
    const made = emitLegacyDrawable(ctx, drawable, ids, index, zIndex);
    for (const element of made) {
      elements.push(element);
      zIndex += 1;
      if (title === undefined && element.content.type === 'text') {
        const line = element.content.blocks.map(blockPlain).join('\n').split('\n').map((part) => part.trim()).find((part) => part !== '');
        if (drawable.localName === 'title-placeholder' && line !== undefined) title = line;
        else if (line !== undefined && title === undefined && drawable.localName === 'title-placeholder') title = line;
      }
    }
  }
  if (title === undefined) {
    for (const element of elements) {
      if (element.content.type !== 'text') continue;
      const line = element.content.blocks.map(blockPlain).join('\n').trim().split('\n')[0];
      if (line !== undefined && line !== '') {
        title = line;
        break;
      }
    }
  }
  const notesEl = findFirst(slideEl, 'notes', new Set(['stylesheet', 'styles', 'anon-styles']));
  const notes = notesEl === undefined ? [] : paragraphsFromContainer(ctx, notesEl, ids);
  return {
    index,
    ...(name !== undefined ? { name } : { name: `slide-${index + 1}` }),
    ...(title !== undefined ? { title } : {}),
    ...(hidden ? { hidden: true } : {}),
    elements,
    ...(notes.length > 0 ? { speakerNotes: notes } : {}),
  };
}

function emitLegacyDrawable(
  ctx: ParseCtx,
  drawable: XmlElement,
  ids: Map<string, XmlElement>,
  slideIndex: number,
  zIndex: number,
): SlideElement[] {
  if (drawable.localName === 'group') {
    const geom = readLegacyGeometry(drawable);
    const out: SlideElement[] = [];
    let z = zIndex;
    for (const child of collectLegacyDrawables(drawable)) {
      for (const element of emitLegacyDrawable(ctx, child, ids, slideIndex, z)) {
        out.push({ ...element, xPt: element.xPt + geom.x, yPt: element.yPt + geom.y, zIndex: z });
        z += 1;
      }
    }
    return out;
  }

  const geom = readLegacyGeometry(drawable);
  const idBase = `key-${slideIndex}-${zIndex}-${drawable.localName}`;
  if (drawable.localName === 'media' || drawable.localName === 'image') {
    const asset = legacyImageAsset(ctx, drawable, ids, idBase);
    if (asset === undefined) return [];
    return [
      {
        id: `${idBase}-image`,
        xPt: geom.x,
        yPt: geom.y,
        widthPt: geom.w,
        heightPt: geom.h,
        zIndex,
        content: {
          type: 'image',
          image: { kind: 'image', assetId: asset.id, alt: asset.fileName ?? 'image', widthPt: geom.w, heightPt: geom.h },
        },
      },
    ];
  }
  if (drawable.localName === 'tabular-info') {
    const table = legacyTable(ctx, drawable);
    if (table === undefined) return [];
    return [
      {
        id: `${idBase}-table`,
        xPt: geom.x,
        yPt: geom.y,
        widthPt: geom.w,
        heightPt: geom.h,
        zIndex,
        content: { type: 'table', table },
      },
    ];
  }
  const blocks = paragraphsFromContainer(ctx, drawable, ids);
  if (blocks.length === 0) return [];
  return [
    {
      id: `${idBase}-text`,
      xPt: geom.x,
      yPt: geom.y,
      widthPt: geom.w,
      heightPt: geom.h,
      zIndex,
      content: { type: 'text', blocks },
    },
  ];
}

function paragraphsFromContainer(ctx: ParseCtx, root: XmlElement, ids: Map<string, XmlElement>): BlockNode[] {
  const blocks: BlockNode[] = [];
  for (const paragraph of findAll(root, 'p')) {
    const styleId = getAttrLocal(paragraph, 'style');
    const styleEl = styleId === undefined ? undefined : resolveStyle(ids, styleId);
    const run = legacyRunStyle(styleEl, ids);
    const para = legacyParaStyle(styleEl, ids);
    if (run.fontFamily !== undefined) ctx.fonts.add(run.fontFamily);
    const listLevelRaw = attrNum(paragraph, 'list-level');
    const children = legacyInlines(paragraph, run);
    if (children.length === 0) continue;
    for (const child of children) {
      if (child.kind === 'text') ctx.scripts.add(child.text);
    }
    const list =
      listLevelRaw !== undefined && listLevelRaw >= 1
        ? {
            listId: `key-list-${styleId ?? 'p'}`,
            level: Math.max(0, Math.round(listLevelRaw) - 1),
            ordered: false,
            markerText: '•',
          }
        : undefined;
    blocks.push({
      kind: 'paragraph',
      style: para,
      pagination: {},
      ...(list !== undefined ? { list } : {}),
      children,
    });
  }
  return blocks;
}

function legacyInlines(paragraph: XmlElement, style: RunStyle): InlineNode[] {
  const structured = paragraph.children.some(
    (child) => child.type === 'element' && (child.localName === 'span' || child.localName === 'br' || child.localName === 'tab'),
  );
  if (!structured) {
    const text = textContent(paragraph).replace(/\uFFFC/g, '');
    return text === '' ? [] : [{ kind: 'text', text, style }];
  }
  const nodes: InlineNode[] = [];
  for (const child of paragraph.children) {
    if (child.type === 'text') {
      const text = child.text.replace(/\uFFFC/g, '');
      if (text !== '') nodes.push({ kind: 'text', text, style });
    } else if (child.localName === 'br' || child.localName === 'crbr' || child.localName === 'lnbr') {
      nodes.push({ kind: 'break', breakType: 'line' });
    } else if (child.localName === 'tab') {
      nodes.push({ kind: 'tab' });
    } else if (child.localName === 'span') {
      const text = textContent(child).replace(/\uFFFC/g, '');
      if (text !== '') nodes.push({ kind: 'text', text, style });
    }
  }
  return nodes;
}

function legacyRunStyle(styleEl: XmlElement | undefined, ids: Map<string, XmlElement>, depth = 0): RunStyle {
  if (styleEl === undefined || depth > 8) return {};
  const map = elementChildren(styleEl).find((child) => child.localName === 'property-map');
  const own = map === undefined ? {} : runFromPropertyMap(map);
  const parentIdent = getAttrLocal(styleEl, 'parent-ident');
  const parent = parentIdent === undefined ? undefined : ids.get(`ident:${parentIdent}`);
  const inherited = legacyRunStyle(parent, ids, depth + 1);
  return { ...inherited, ...own };
}

function legacyParaStyle(styleEl: XmlElement | undefined, ids: Map<string, XmlElement>, depth = 0): ParagraphStyle {
  if (styleEl === undefined || depth > 8) return {};
  const map = elementChildren(styleEl).find((child) => child.localName === 'property-map');
  const alignment = map === undefined ? undefined : alignmentOf(attrNum(elementChildren(map).find((child) => child.localName === 'alignment'), 'number') ?? numberChild(elementChildren(map).find((child) => child.localName === 'alignment')));
  const parentIdent = getAttrLocal(styleEl, 'parent-ident');
  const parent = parentIdent === undefined ? undefined : ids.get(`ident:${parentIdent}`);
  const inherited = legacyParaStyle(parent, ids, depth + 1);
  return {
    ...inherited,
    ...(alignment !== undefined ? { alignment } : {}),
  };
}

function runFromPropertyMap(map: XmlElement): RunStyle {
  const fontSize = numberChild(elementChildren(map).find((child) => child.localName === 'fontSize'));
  const bold = numberChild(elementChildren(map).find((child) => child.localName === 'bold'));
  const italic = numberChild(elementChildren(map).find((child) => child.localName === 'italic'));
  const fontNameEl = elementChildren(map).find((child) => child.localName === 'fontName');
  const fontName =
    (fontNameEl === undefined ? undefined : getAttrLocal(elementChildren(fontNameEl).find((child) => child.localName === 'string'), 'string')) ??
    (fontNameEl === undefined ? undefined : getAttrLocal(fontNameEl, 'string'));
  const colorEl = elementChildren(map).find((child) => child.localName === 'fontColor');
  const color = colorEl === undefined ? undefined : legacyColor(elementChildren(colorEl).find((child) => child.localName === 'color') ?? colorEl);
  return {
    ...(fontSize !== undefined && fontSize > 0 ? { fontSizePt: fontSize } : {}),
    ...(bold !== undefined && bold !== 0 ? { bold: true } : {}),
    ...(italic !== undefined && italic !== 0 ? { italic: true } : {}),
    ...(fontName !== undefined && fontName !== '' ? { fontFamily: fontName } : {}),
    ...(color !== undefined ? { color } : {}),
  };
}

function legacyColor(el: XmlElement | undefined): string | undefined {
  if (el === undefined) return undefined;
  const r = attrNum(el, 'r');
  const g = attrNum(el, 'g');
  const b = attrNum(el, 'b');
  if (r === undefined || g === undefined || b === undefined) return undefined;
  const scale = r > 1 || g > 1 || b > 1 ? 255 : 1;
  const hex = (channel: number): string =>
    Math.max(0, Math.min(255, Math.round((channel / scale) * 255)))
      .toString(16)
      .padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function legacyImageAsset(ctx: ParseCtx, drawable: XmlElement, ids: Map<string, XmlElement>, idBase: string): AssetEntry | undefined {
  const path = findDataPath(drawable, ids);
  if (path === undefined) return undefined;
  const bytes = lookupName(ctx.names, path);
  if (bytes === undefined || bytes.length < 8) return undefined;
  const mimeType = detectImageMime(bytes, path);
  if (!mimeType.startsWith('image/')) return undefined;
  const fileName = path.split('/').pop();
  const asset: AssetEntry = { id: idBase, mimeType, bytes, ...(fileName !== undefined && fileName !== '' ? { fileName } : {}) };
  rememberAsset(ctx, asset);
  return asset;
}

function findDataPath(root: XmlElement, ids: Map<string, XmlElement>): string | undefined {
  const data = findDescendant(root, 'data');
  const direct = data === undefined ? undefined : getAttrLocal(data, 'path');
  if (direct !== undefined && direct !== '') return direct;
  const ref = findDescendant(root, 'unfiltered-ref');
  const id = ref === undefined ? undefined : getAttrLocal(ref, 'IDREF');
  const target = id === undefined ? undefined : ids.get(id);
  if (target === undefined) return undefined;
  const nested = findDescendant(target, 'data');
  return nested === undefined ? undefined : getAttrLocal(nested, 'path');
}

function legacyTable(ctx: ParseCtx, drawable: XmlElement): TableBlock | undefined {
  const model = findDescendant(drawable, 'tabular-model') ?? drawable;
  const grid = findDescendant(model, 'grid');
  const columns = Math.max(1, Math.round(attrNum(grid, 'numcols') ?? 1));
  const widths = elementChildren(findDescendant(grid ?? model, 'columns') ?? model)
    .filter((child) => child.localName === 'grid-column')
    .map((column) => attrNum(column, 'width') ?? 0);
  const datasource = findDescendant(model, 'datasource');
  if (datasource === undefined || grid === undefined) return undefined;
  const values: string[] = [];
  for (const cell of elementChildren(datasource)) {
    if (cell.localName === 't') {
      const payload = elementChildren(cell).find((child) => child.localName === 'ct');
      values.push(payload === undefined ? '' : (getAttrLocal(payload, 's') ?? textContent(payload)));
    } else if (cell.localName === 'n') {
      values.push(getAttrLocal(cell, 'v') ?? '');
    }
  }
  if (values.length === 0) return undefined;
  const rows: TableRow[] = [];
  for (let offset = 0; offset < values.length; offset += columns) {
    const slice = values.slice(offset, offset + columns);
    rows.push({
      isHeader: rows.length < Math.round(attrNum(model, 'num-header-rows') ?? 0),
      cantSplit: false,
      cells: Array.from({ length: columns }, (_, column) => {
        const text = slice[column] ?? '';
        if (text !== '') ctx.scripts.add(text);
        return { colSpan: 1, rowSpan: 1, blocks: text === '' ? [] : [plainParagraph(text)] };
      }),
    });
  }
  const geom = readLegacyGeometry(drawable);
  const columnWidthsPt =
    widths.length === columns && widths.every((width) => width > 0)
      ? widths
      : Array.from({ length: columns }, () => (geom.w > 0 ? geom.w / columns : 72));
  const caption = getAttrLocal(model, 'name');
  return {
    kind: 'table',
    ...(caption !== undefined && caption !== '' && caption !== 'Unnamed Table' ? { caption } : {}),
    widthPt: geom.w > 0 ? geom.w : columnWidthsPt.reduce((sum, width) => sum + width, 0),
    columnWidthsPt,
    rows,
  };
}

function readLegacyGeometry(el: XmlElement): { x: number; y: number; w: number; h: number } {
  const geom = elementChildren(el).find((child) => child.localName === 'geometry') ?? findDescendant(el, 'geometry');
  let x = 0;
  let y = 0;
  let w = 0;
  let h = 0;
  if (geom !== undefined) {
    for (const child of elementChildren(geom)) {
      if (child.localName === 'position') {
        x = attrNum(child, 'x') ?? 0;
        y = attrNum(child, 'y') ?? 0;
      } else if (child.localName === 'size') {
        w = attrNum(child, 'w') ?? 0;
        h = attrNum(child, 'h') ?? 0;
      }
    }
  }
  return { x: finite(x), y: finite(y), w: finite(Math.max(w, 0)), h: finite(Math.max(h, 0)) };
}

function collectLegacySlides(list: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (el: XmlElement): void => {
    for (const child of elementChildren(el)) {
      if (child.localName === 'slide') {
        out.push(child);
        walk(child);
      }
    }
  };
  walk(list);
  return out;
}

function collectLegacyDrawables(root: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (el: XmlElement): void => {
    for (const child of elementChildren(el)) {
      if (LEGACY_SKIP.has(child.localName)) continue;
      if (LEGACY_DRAW.has(child.localName)) {
        out.push(child);
        continue;
      }
      walk(child);
    }
  };
  walk(root);
  return out;
}

function indexXmlIds(root: XmlElement): Map<string, XmlElement> {
  const map = new Map<string, XmlElement>();
  const walk = (el: XmlElement): void => {
    const id = getAttrLocal(el, 'ID');
    if (id !== undefined && !map.has(id)) map.set(id, el);
    const ident = getAttrLocal(el, 'ident');
    if (ident !== undefined && !map.has(`ident:${ident}`)) map.set(`ident:${ident}`, el);
    for (const child of elementChildren(el)) walk(child);
  };
  walk(root);
  return map;
}

function resolveStyle(ids: Map<string, XmlElement>, styleId: string): XmlElement | undefined {
  return ids.get(styleId);
}

function elementChildren(el: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of el.children) if (child.type === 'element') out.push(child);
  return out;
}

function findChild(el: XmlElement, localName: string): XmlElement | undefined {
  return elementChildren(el).find((child) => child.localName === localName);
}

function findDescendant(el: XmlElement, localName: string): XmlElement | undefined {
  if (el.localName === localName) return el;
  for (const child of elementChildren(el)) {
    const found = findDescendant(child, localName);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findFirst(el: XmlElement, localName: string, blocked: ReadonlySet<string>): XmlElement | undefined {
  if (blocked.has(el.localName)) return undefined;
  if (el.localName === localName) return el;
  for (const child of elementChildren(el)) {
    const found = findFirst(child, localName, blocked);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findAll(el: XmlElement, localName: string): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (node: XmlElement): void => {
    if (node.localName === localName) {
      out.push(node);
      return;
    }
    for (const child of elementChildren(node)) walk(child);
  };
  walk(el);
  return out;
}

function attrNum(el: XmlElement | undefined, name: string): number | undefined {
  if (el === undefined) return undefined;
  const raw = getAttrLocal(el, name);
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function numberChild(el: XmlElement | undefined): number | undefined {
  if (el === undefined) return undefined;
  const direct = attrNum(el, 'number');
  if (direct !== undefined) return direct;
  const nested = elementChildren(el).find((child) => child.localName === 'number');
  return attrNum(nested, 'number');
}

function positive(value: number | undefined): number | undefined {
  return value !== undefined && value > 0 ? value : undefined;
}

function truthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const lower = value.toLowerCase();
  return lower === 'true' || lower === '1' || lower === 'yes';
}
