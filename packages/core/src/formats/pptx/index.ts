import {
  firstRelOfType,
  parseContentTypes,
  readRelationships,
  type RelationshipSet,
} from '../../archive/opc.js';
import { getPartBytes, getPartText, hasPart, readArchive, type Archive, type ZipLimits } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import type {
  AssetEntry,
  BlockNode,
  DocumentMetadata,
  FontDescriptor,
  FontGenericFamily,
  PresentationIR,
  SlideElement,
  SlideNode,
} from '../../ir/types.js';
import { ScriptDetector } from '../../text/scripts.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, firstChild, getAttr, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import { detectImageMime } from '../docx/drawing.js';
import type { ParseOptions } from '../docx/index.js';
import { parseTheme, type Theme } from '../ooxml/theme.js';
import { emuToPt, parseIntAttr } from '../ooxml/units.js';
import {
  parseShapeAppearance,
  parseSolidFill,
  PML_NS,
  presetGeomToPath,
  applyGroupToXfrm,
  readGroupTransformEmu,
  readXfrm,
  type GroupTransformEmu,
} from './shapes.js';
import { blocksPlainText, parseTextBody, textBodyHasContent, type TextParseContext } from './text.js';
import { parseDrawingTable } from './table.js';

export type { ParseOptions };

const PRESENTATION_FALLBACK = 'ppt/presentation.xml';
const DEFAULT_SLIDE_WIDTH_PT = 960;
const DEFAULT_SLIDE_HEIGHT_PT = 540;

export interface PptxContext {
  readonly archive: Archive;
  theme: Theme | undefined;
  readonly diagnostics: DiagnosticCollector;
  readonly assets: Record<string, AssetEntry>;
  partPath: string;
  rels: RelationshipSet;
  readonly fontNames: Set<string>;
  elementCounter: number;
}

function partOf(archive: Archive, rels: RelationshipSet, typeSuffix: string, fallback: string): string | undefined {
  const rel = firstRelOfType(rels, typeSuffix);
  if (rel?.partPath !== undefined && hasPart(archive, rel.partPath)) return rel.partPath;
  return hasPart(archive, fallback) ? fallback : undefined;
}

function loadImageAsset(ctx: PptxContext, relId: string): string | undefined {
  const rel = ctx.rels.byId.get(relId);
  if (rel === undefined || rel.targetMode === 'External' || rel.partPath === undefined) return undefined;
  const path = rel.partPath;
  const id = `img:${path}`;
  if (ctx.assets[id] !== undefined) return id;
  if (!hasPart(ctx.archive, path)) return undefined;
  const bytes = getPartBytes(ctx.archive, path);
  const fileName = path.slice(path.lastIndexOf('/') + 1);
  ctx.assets[id] = { id, mimeType: detectImageMime(bytes, fileName), bytes, fileName };
  return id;
}

function placeholderType(sp: XmlElement): string | undefined {
  const ph = findDescendant(sp, PML_NS, 'ph');
  return getAttr(ph, null, 'type');
}

function shapeId(sp: XmlElement, ctx: PptxContext): string {
  const cNvPr = findDescendant(sp, PML_NS, 'cNvPr');
  const id = getAttr(cNvPr, null, 'id');
  return id !== undefined ? `shape-${id}` : `el-${ctx.partPath}-${(ctx.elementCounter += 1)}`;
}

function parseBackground(cSld: XmlElement | undefined, ctx: PptxContext): string | undefined {
  const bg = cSld === undefined ? undefined : childElements(cSld, PML_NS, 'bg')[0];
  if (bg === undefined) return undefined;
  const bgPr = childElements(bg, PML_NS, 'bgPr')[0];
  return parseSolidFill(bgPr, ctx.theme);
}


function parseShape(
  sp: XmlElement,
  ctx: PptxContext,
  zIndex: number,
  group: GroupTransformEmu | undefined,
  titleOut: { value?: string },
): SlideElement[] {
  const spPr = childElements(sp, PML_NS, 'spPr')[0];
  const rawXfrm = readXfrm(spPr);
  const xfrm = applyGroupToXfrm(rawXfrm, group);
  const txBody = childElements(sp, PML_NS, 'txBody')[0];
  const textCtx: TextParseContext = {
    theme: ctx.theme,
    rels: ctx.rels,
    partPath: ctx.partPath,
    diagnostics: ctx.diagnostics,
    fonts: ctx.fontNames,
  };
  const id = shapeId(sp, ctx);
  const elements: SlideElement[] = [];
  const phType = placeholderType(sp);

  const appearance = parseShapeAppearance(spPr, ctx.theme);
  const prstGeom = spPr === undefined ? undefined : findDescendant(spPr, NS.a, 'prstGeom');
  const prst = getAttr(prstGeom, null, 'prst');
  const path =
    prst !== undefined && xfrm.widthPt > 0 && xfrm.heightPt > 0
      ? presetGeomToPath(prst, xfrm.widthPt, xfrm.heightPt, prstGeom)
      : appearance.svgPath;

  if (path !== undefined && (appearance.fill !== undefined || appearance.stroke !== undefined || prst !== undefined)) {
    elements.push({
      id: `${id}-shape`,
      ...xfrm,
      zIndex,
      content: {
        type: 'shape',
        svgPath: path,
        ...(appearance.fill !== undefined ? { fill: appearance.fill } : {}),
        ...(appearance.stroke !== undefined ? { stroke: appearance.stroke } : {}),
      },
    });
  }

  if (textBodyHasContent(txBody)) {
    const blocks = parseTextBody(txBody, textCtx);
    if (phType === 'title' || phType === 'ctrTitle') {
      const t = blocksPlainText(blocks);
      if (t !== '') titleOut.value = t;
    }
    elements.push({
      id: `${id}-text`,
      ...xfrm,
      zIndex: zIndex + 1,
      content: { type: 'text', blocks },
    });
  }

  return elements;
}

function parsePicture(
  pic: XmlElement,
  ctx: PptxContext,
  zIndex: number,
  group: GroupTransformEmu | undefined,
): SlideElement | undefined {
  const spPr = childElements(pic, PML_NS, 'spPr')[0];
  const xfrm = applyGroupToXfrm(readXfrm(spPr), group);
  const blip = findDescendant(pic, NS.a, 'blip');
  const embed = getAttr(blip, NS.r, 'embed');
  if (embed === undefined) return undefined;
  const assetId = loadImageAsset(ctx, embed);
  if (assetId === undefined) return undefined;
  const cNvPr = findDescendant(pic, PML_NS, 'cNvPr');
  const descr = getAttr(cNvPr, null, 'descr');
  const name = getAttr(cNvPr, null, 'name');
  const alt = descr !== undefined && descr !== '' ? descr : (name ?? '');
  const id = shapeId(pic, ctx);
  return {
    id,
    ...xfrm,
    zIndex,
    content: {
      type: 'image',
      image: {
        kind: 'image',
        assetId,
        alt,
        ...(xfrm.widthPt > 0 ? { widthPt: xfrm.widthPt } : {}),
        ...(xfrm.heightPt > 0 ? { heightPt: xfrm.heightPt } : {}),
        ...(xfrm.rotationDeg !== undefined ? { rotationDeg: xfrm.rotationDeg } : {}),
      },
    },
  };
}

function parseGraphicFrame(
  frame: XmlElement,
  ctx: PptxContext,
  zIndex: number,
  group: GroupTransformEmu | undefined,
): SlideElement | undefined {
  const spPr = childElements(frame, PML_NS, 'xfrm')[0] ?? childElements(frame, PML_NS, 'spPr')[0];
  const xfrmParent = spPr ?? frame;
  const off = findDescendant(xfrmParent, NS.a, 'off');
  const ext = findDescendant(xfrmParent, NS.a, 'ext');
  const x = Number(getAttr(off, null, 'x'));
  const y = Number(getAttr(off, null, 'y'));
  const cx = Number(getAttr(ext, null, 'cx'));
  const cy = Number(getAttr(ext, null, 'cy'));
  const rawXfrm = {
    xPt: Number.isFinite(x) ? emuToPt(x) : 0,
    yPt: Number.isFinite(y) ? emuToPt(y) : 0,
    widthPt: Number.isFinite(cx) && cx > 0 ? emuToPt(cx) : 0,
    heightPt: Number.isFinite(cy) && cy > 0 ? emuToPt(cy) : 0,
  };
  const xfrm = applyGroupToXfrm(rawXfrm, group);
  const tbl = findDescendant(frame, NS.a, 'tbl');
  if (tbl === undefined) return undefined;
  const textCtx: TextParseContext = {
    theme: ctx.theme,
    rels: ctx.rels,
    partPath: ctx.partPath,
    diagnostics: ctx.diagnostics,
    fonts: ctx.fontNames,
  };
  const table = parseDrawingTable(tbl, ctx.theme, textCtx);
  return {
    id: shapeId(frame, ctx),
    ...xfrm,
    zIndex,
    content: { type: 'table', table },
  };
}

function walkSpTree(
  spTree: XmlElement,
  ctx: PptxContext,
  zCounter: { n: number },
  group: GroupTransformEmu | undefined,
  titleOut: { value?: string },
): SlideElement[] {
  const out: SlideElement[] = [];
  for (const child of spTree.children) {
    if (child.type !== 'element' || child.ns !== PML_NS) continue;
    const z = zCounter.n++;
    switch (child.localName) {
      case 'sp':
        out.push(...parseShape(child, ctx, z, group, titleOut));
        break;
      case 'pic': {
        const el = parsePicture(child, ctx, z, group);
        if (el !== undefined) out.push(el);
        break;
      }
      case 'graphicFrame': {
        const el = parseGraphicFrame(child, ctx, z, group);
        if (el !== undefined) out.push(el);
        break;
      }
      case 'grpSp': {
        const grpSpPr = childElements(child, PML_NS, 'grpSpPr')[0];
        const frame = readGroupTransformEmu(grpSpPr);
        const inner = childElements(child, PML_NS, 'spTree')[0] ?? child;
        out.push(...walkSpTree(inner, ctx, zCounter, frame, titleOut));
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function parseSlide(path: string, archive: Archive, theme: Theme | undefined, index: number, ctxBase: Pick<PptxContext, 'archive' | 'diagnostics' | 'assets' | 'fontNames'>): SlideNode {
  const rels = readRelationships(archive, path);
  const ctx: PptxContext = {
    ...ctxBase,
    theme,
    partPath: path,
    rels,
    elementCounter: 0,
  };
  const root = parseXml(getPartText(archive, path), path);
  const cSld = childElements(root, PML_NS, 'cSld')[0];
  const bgColor = parseBackground(cSld, ctx);
  const spTree = cSld === undefined ? undefined : childElements(cSld, PML_NS, 'spTree')[0];
  const titleOut: { value?: string } = {};
  const elements = spTree === undefined ? [] : walkSpTree(spTree, ctx, { n: 0 }, undefined, titleOut);

  let speakerNotes: BlockNode[] | undefined;
  const notesRel = rels.all.find((r) => r.type.endsWith('/notesSlide'));
  if (notesRel?.partPath !== undefined && hasPart(archive, notesRel.partPath)) {
    const notesRoot = parseXml(getPartText(archive, notesRel.partPath), notesRel.partPath);
    const notesBody = findDescendant(notesRoot, PML_NS, 'txBody');
    const textCtx: TextParseContext = {
      theme,
      rels: readRelationships(archive, notesRel.partPath),
      partPath: notesRel.partPath,
      diagnostics: ctx.diagnostics,
      fonts: ctx.fontNames,
    };
    const blocks = parseTextBody(notesBody, textCtx);
    if (blocks.length > 0) speakerNotes = blocks;
  }

  return {
    index,
    elements,
    ...(titleOut.value !== undefined ? { title: titleOut.value } : {}),
    ...(bgColor !== undefined ? { backgroundColor: bgColor } : {}),
    ...(speakerNotes !== undefined ? { speakerNotes } : {}),
  };
}

function readMetadata(archive: Archive, rootRels: RelationshipSet, diagnostics: DiagnosticCollector): DocumentMetadata {
  const path = partOf(archive, rootRels, '/core-properties', 'docProps/core.xml');
  const meta: { -readonly [K in keyof DocumentMetadata]: DocumentMetadata[K] } = {};
  if (path === undefined) return meta;
  try {
    const root = parseXml(getPartText(archive, path), path);
    const read = (ns: string, name: string): string | undefined => {
      const el = firstChild(root, ns, name);
      const v = el === undefined ? undefined : textContent(el).trim();
      return v === undefined || v === '' ? undefined : v;
    };
    const title = read(NS.dc, 'title');
    const author = read(NS.dc, 'creator');
    const subject = read(NS.dc, 'subject');
    const createdAt = read(NS.dcterms, 'created');
    const modifiedAt = read(NS.dcterms, 'modified');
    const language = read(NS.dc, 'language');
    if (title !== undefined) meta.title = title;
    if (author !== undefined) meta.author = author;
    if (subject !== undefined) meta.subject = subject;
    if (createdAt !== undefined) meta.createdAt = createdAt;
    if (modifiedAt !== undefined) meta.modifiedAt = modifiedAt;
    if (language !== undefined) meta.language = language;
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    diagnostics.warn(error.code, path, `Document properties could not be parsed: ${error.message}`);
  }
  return meta;
}

function buildFonts(names: Set<string>, theme: Theme | undefined): FontDescriptor[] {
  const list: FontDescriptor[] = [];
  const add = (name: string, generic?: FontGenericFamily): void => {
    if (name === '' || list.some((f) => f.name === name)) return;
    list.push({ name, ...(generic !== undefined ? { genericFamily: generic } : {}) });
  };
  if (theme?.majorFont.latin !== undefined) add(theme.majorFont.latin);
  if (theme?.minorFont.latin !== undefined) add(theme.minorFont.latin);
  for (const n of names) add(n);
  return list;
}

function collectText(blocks: readonly BlockNode[] | undefined, detector: ScriptDetector): void {
  if (blocks === undefined) return;
  for (const b of blocks) {
    if (b.kind === 'paragraph') {
      for (const n of b.children) {
        if (n.kind === 'text') detector.add(n.text);
        else if (n.kind === 'hyperlink') {
          for (const c of n.children) if (c.kind === 'text') detector.add(c.text);
        } else if (n.kind === 'field') {
          detector.add(n.fallbackText);
        }
      }
    } else if (b.kind === 'table') {
      for (const row of b.rows) {
        for (const cell of row.cells) collectText(cell.blocks, detector);
      }
    }
  }
}

export function parsePptx(bytes: Uint8Array, options: ParseOptions = {}): PresentationIR {
  return parsePptxArchive(readArchive(bytes, options.limits), options);
}

export function parsePptxArchive(archive: Archive, options: ParseOptions = {}): PresentationIR {
  const diagnostics = new DiagnosticCollector();
  const rootRels = readRelationships(archive, '');
  const mainPath = firstRelOfType(rootRels, '/officeDocument')?.partPath ?? PRESENTATION_FALLBACK;
  if (!hasPart(archive, mainPath)) {
    throw new DocumentParseError('MISSING_PART', `Missing presentation part: ${mainPath}`, { part: mainPath });
  }
  if (hasPart(archive, '[Content_Types].xml')) {
    const type = parseContentTypes(archive).contentTypeOf(mainPath);
    if (type !== undefined && !type.includes('presentationml') && !type.includes('ms-powerpoint')) {
      throw new DocumentParseError('UNSUPPORTED_FORMAT', `Main part ${mainPath} is not PresentationML (${type})`, {
        part: mainPath,
      });
    }
  }

  const presRels = readRelationships(archive, mainPath);
  const themePath = partOf(archive, presRels, '/theme', 'ppt/theme/theme1.xml');
  let theme: Theme | undefined;
  if (themePath !== undefined) {
    try {
      theme = parseTheme(getPartText(archive, themePath), themePath);
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
      diagnostics.warn(error.code, themePath, `Theme could not be parsed: ${error.message}`);
    }
  }

  const root = parseXml(getPartText(archive, mainPath), mainPath);
  const sldSz = childElements(root, PML_NS, 'sldSz')[0];
  const cx = parseIntAttr(sldSz, 'cx', null);
  const cy = parseIntAttr(sldSz, 'cy', null);
  const slideWidthPt = cx !== undefined && cx > 0 ? emuToPt(cx) : DEFAULT_SLIDE_WIDTH_PT;
  const slideHeightPt = cy !== undefined && cy > 0 ? emuToPt(cy) : DEFAULT_SLIDE_HEIGHT_PT;

  const slideIds: string[] = [];
  const sldIdLst = childElements(root, PML_NS, 'sldIdLst')[0];
  if (sldIdLst !== undefined) {
    for (const sldId of childElements(sldIdLst, PML_NS, 'sldId')) {
      const rid = getAttr(sldId, NS.r, 'id');
      if (rid === undefined) continue;
      const rel = presRels.byId.get(rid);
      if (rel?.partPath !== undefined) slideIds.push(rel.partPath);
    }
  }

  const assets: Record<string, AssetEntry> = {};
  const fontNames = new Set<string>();
  const ctxBase = { archive, diagnostics, assets, fontNames };

  const slides: SlideNode[] = slideIds.map((path, index) => parseSlide(path, archive, theme, index, ctxBase));

  const metadata = readMetadata(archive, rootRels, diagnostics);
  const fonts = buildFonts(fontNames, theme);

  const detector = new ScriptDetector();
  for (const slide of slides) {
    for (const el of slide.elements) {
      const c = el.content;
      if (c.type === 'text') collectText(c.blocks, detector);
      else if (c.type === 'table') collectText(c.table.rows.flatMap((r) => r.cells.flatMap((cell) => cell.blocks)), detector);
    }
    collectText(slide.speakerNotes, detector);
  }

  const draft: PresentationIR = {
    kind: 'presentation',
    format: 'pptx',
    metadata,
    fonts,
    detectedScripts: detector.result(),
    assets,
    diagnostics: [],
    slideWidthPt,
    slideHeightPt,
    slides,
  };

  const violations = collectIRViolations(draft);
  if (violations.length > 0) {
    if (options.strict) throw new IRValidationError(violations);
    for (const v of violations) diagnostics.error('IR_INVARIANT', mainPath, v);
  }

  return { ...draft, diagnostics: diagnostics.toArray() };
}