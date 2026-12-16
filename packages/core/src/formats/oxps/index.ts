import { firstRelOfType, type RelationshipSet } from '../../archive/opc.js';
import { hasPart, readArchive, type Archive, type ZipLimits } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import type {
  BlockNode,
  DocumentMetadata,
  PdfAnnotation,
  PdfDocumentIR,
  PdfImagePlacement,
  PdfOutlineItem,
  PdfPage,
  PdfPathOp,
  PdfRect,
  PdfTextSpan,
} from '../../ir/types.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import { ScriptDetector } from '../../text/scripts.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, firstChild, getAttr, getAttrLocal, type XmlElement } from '../../xml/parser.js';
import {
  OxpsImageRegistry,
  buildOxpsResourceScope,
  extractStaticResourceKey,
  resolveOxpsBrush,
  resolveOxpsMatrixProperty,
  resolveStaticResource,
  type OxpsResourceScope,
} from './brushes.js';
import { extractOxpsGlyphsRun, parseOxpsGlyphIndices } from './glyphs.js';
import { OxpsFontRegistry, deobfuscateOdttf } from './odttf.js';
import {
  XPS_TO_PT,
  detectOxpsVariant,
  findFixedDocumentSequencePath,
  materializeInterleavedArchive,
  parseOxpsXmlPart,
  readDiscardControlSafe,
  readOxpsCoreProperties,
  readOxpsRelationshipsSafe,
  resolveOxpsUri,
  tryParseContentTypes,
} from './parts.js';
import {
  IDENTITY_MATRIX,
  isSingularMatrix,
  multiplyOxpsMatrix,
  parseOxpsColor,
  parseOxpsMatrix,
  parseOxpsPathData,
  parseOxpsPathGeometryElement,
  parseOxpsStrokeProps,
  type Matrix,
  type ParsedOxpsPathData,
} from './pathData.js';
import {
  parseOxpsDocumentStructure,
  parseOxpsStoryFragments,
  resolveOxpsTarget,
  synthesizeOxpsPageBlocks,
  type OxpsNamedVisual,
  type OxpsTargetResolver,
} from './structure.js';

export { deobfuscateOdttf } from './odttf.js';
export {
  parseOxpsColor,
  parseOxpsMatrix,
  parseOxpsPathData,
  type Matrix,
  type OxpsColor,
  type ParsedOxpsPathData,
} from './pathData.js';
export { parseOxpsGlyphIndices, type OxpsGlyphIndexEntry } from './glyphs.js';

export interface ParseOxpsOptions {
  /** Overrides for ZIP safety limits. */
  readonly limits?: Partial<ZipLimits>;
  /** Throw `IRValidationError` instead of recording invariant violations as diagnostics. */
  readonly strict?: boolean;
  /** Extract embedded `.odttf` / `.ttf` / `.otf` fonts into `assets` (default `true`). */
  readonly extractEmbeddedFonts?: boolean;
}

interface PageDescriptor {
  readonly docIndex: number;
  readonly docPath: string;
  readonly pageNumber: number;
  readonly pagePath: string;
  readonly pageContentEl: XmlElement;
}

interface PendingLink {
  readonly rawUri: string;
  readonly basePartPath: string;
  readonly rect: PdfRect;
}

interface ActiveClip {
  readonly d: string;
  readonly fillRule: 'evenodd' | 'nonzero';
}

interface PageBuildState {
  readonly archive: Archive;
  readonly pagePath: string;
  readonly textSpans: PdfTextSpan[];
  readonly paths: PdfPathOp[];
  readonly images: PdfImagePlacement[];
  readonly pendingLinks: PendingLink[];
  readonly namedVisuals: Map<string, OxpsNamedVisual>;
  readonly activeNamedStack: string[];
  readonly linkTargets: Map<string, number>;
  readonly pageNumber: number;
  readonly fontRegistry: OxpsFontRegistry;
  readonly imageRegistry: OxpsImageRegistry;
  readonly diagnostics: DiagnosticCollector;
  readonly scriptDetector: ScriptDetector;
}

function unionRect(a: PdfRect | undefined, b: PdfRect | undefined): PdfRect | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

function parseOpacityAttr(el: XmlElement): number {
  const raw = getAttrLocal(el, 'Opacity');
  if (raw === undefined) return 1;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return n <= 0 ? 0 : n >= 1 ? 1 : n;
}

function resolveClipProperty(
  el: XmlElement,
  ctm: Matrix,
  scope: OxpsResourceScope | undefined,
): ActiveClip | undefined {
  const clipAttr = getAttrLocal(el, 'Clip');
  if (clipAttr !== undefined && clipAttr.trim() !== '') {
    const resKey = extractStaticResourceKey(clipAttr);
    if (resKey !== undefined) {
      const entry = resolveStaticResource(resKey, scope);
      if (entry !== undefined && entry.element.localName === 'PathGeometry') {
        const parsed = parseOxpsPathGeometryElement(entry.element, ctm, XPS_TO_PT, (child) =>
          parseOxpsMatrix(getAttrLocal(child, 'Matrix')),
        );
        return parsed.d !== '' ? { d: parsed.d, fillRule: parsed.fillRule } : undefined;
      }
      return undefined;
    }
    const parsed = parseOxpsPathData(clipAttr, ctm, XPS_TO_PT);
    return parsed.d !== '' ? { d: parsed.d, fillRule: parsed.fillRule } : undefined;
  }

  const clipProp = firstChild(el, undefined, `${el.localName}.Clip`);
  if (clipProp !== undefined) {
    const geom = firstChild(clipProp, undefined, 'PathGeometry');
    if (geom !== undefined) {
      const parsed = parseOxpsPathGeometryElement(geom, ctm, XPS_TO_PT, (child) =>
        parseOxpsMatrix(getAttrLocal(child, 'Matrix')),
      );
      return parsed.d !== '' ? { d: parsed.d, fillRule: parsed.fillRule } : undefined;
    }
  }
  return undefined;
}

function resolvePathDataProperty(
  el: XmlElement,
  ctm: Matrix,
  scope: OxpsResourceScope | undefined,
): ParsedOxpsPathData | undefined {
  const dataAttr = getAttrLocal(el, 'Data');
  if (dataAttr !== undefined && dataAttr.trim() !== '') {
    const resKey = extractStaticResourceKey(dataAttr);
    if (resKey !== undefined) {
      const entry = resolveStaticResource(resKey, scope);
      if (entry !== undefined && entry.element.localName === 'PathGeometry') {
        return parseOxpsPathGeometryElement(entry.element, ctm, XPS_TO_PT, (child) =>
          parseOxpsMatrix(getAttrLocal(child, 'Matrix')),
        );
      }
      return undefined;
    }
    return parseOxpsPathData(dataAttr, ctm, XPS_TO_PT);
  }

  const dataProp = firstChild(el, undefined, 'Path.Data');
  if (dataProp !== undefined) {
    const geom = firstChild(dataProp, undefined, 'PathGeometry');
    if (geom !== undefined) {
      return parseOxpsPathGeometryElement(geom, ctm, XPS_TO_PT, (child) =>
        parseOxpsMatrix(getAttrLocal(child, 'Matrix')),
      );
    }
  }
  return undefined;
}

function getAutomationAlt(el: XmlElement): string | undefined {
  const name = getAttrLocal(el, 'AutomationProperties.Name')?.trim();
  if (name !== undefined && name !== '') return name;
  const help = getAttrLocal(el, 'AutomationProperties.HelpText')?.trim();
  if (help !== undefined && help !== '') return help;
  return undefined;
}

function registerNamedVisualEntry(
  state: PageBuildState,
  name: string,
  altText?: string,
): OxpsNamedVisual {
  let existing = state.namedVisuals.get(name);
  if (existing === undefined) {
    existing = {
      spans: [],
      images: [],
      ...(altText !== undefined ? { altText } : {}),
    };
    state.namedVisuals.set(name, existing);
  }
  return existing;
}

function recordSpanForActiveNames(state: PageBuildState, span: PdfTextSpan): void {
  for (const name of state.activeNamedStack) {
    state.namedVisuals.get(name)?.spans.push(span);
  }
}

function recordImageForActiveNames(state: PageBuildState, img: PdfImagePlacement): void {
  for (const name of state.activeNamedStack) {
    state.namedVisuals.get(name)?.images.push(img);
  }
}

function walkVisualElement(
  el: XmlElement,
  parentCtm: Matrix,
  parentOpacity: number,
  parentClip: ActiveClip | undefined,
  parentNavUri: string | undefined,
  scope: OxpsResourceScope | undefined,
  basePartPath: string,
  inVisualBrush: boolean,
  visualBrushDepth: number,
  state: PageBuildState,
): PdfRect | undefined {
  const tag = el.localName;
  if (tag !== 'Canvas' && tag !== 'Path' && tag !== 'Glyphs') return undefined;

  const localMatrix = resolveOxpsMatrixProperty(el, 'RenderTransform', `${tag}.RenderTransform`, scope);
  const ctm = localMatrix !== undefined ? multiplyOxpsMatrix(localMatrix, parentCtm) : parentCtm;
  if (isSingularMatrix(ctm)) return undefined;

  const opacity = parentOpacity * parseOpacityAttr(el);
  if (opacity <= 0) return undefined;

  const localClip = resolveClipProperty(el, ctm, scope);
  const activeClip = localClip ?? parentClip;

  const localNavUri =
    getAttrLocal(el, 'FixedPage.NavigateUri') ?? getAttrLocal(el, 'NavigateUri');
  const navUri = localNavUri !== undefined && localNavUri.trim() !== '' ? localNavUri : parentNavUri;

  const elName = !inVisualBrush ? getAttrLocal(el, 'Name') : undefined;
  const altText = getAutomationAlt(el);
  let pushedName = false;
  if (elName !== undefined && elName !== '') {
    registerNamedVisualEntry(state, elName, altText);
    state.activeNamedStack.push(elName);
    pushedName = true;
    const anchorKey = `#${elName.toLowerCase()}`;
    if (!state.linkTargets.has(anchorKey)) {
      state.linkTargets.set(anchorKey, state.pageNumber);
    }
    const pageAnchorKey = `${state.pagePath.toLowerCase()}#${elName.toLowerCase()}`;
    if (!state.linkTargets.has(pageAnchorKey)) {
      state.linkTargets.set(pageAnchorKey, state.pageNumber);
    }
  }

  let elementBounds: PdfRect | undefined;

  try {
    if (tag === 'Canvas') {
      const resProp = firstChild(el, undefined, 'Canvas.Resources');
      const nextScope = buildOxpsResourceScope(
        resProp,
        basePartPath,
        scope,
        state.archive,
        state.diagnostics,
      );
      for (const child of childElements(el)) {
        if (child.localName.startsWith('Canvas.')) continue;
        const childBounds = walkVisualElement(
          child,
          ctm,
          opacity,
          activeClip,
          navUri,
          nextScope,
          basePartPath,
          inVisualBrush,
          visualBrushDepth,
          state,
        );
        elementBounds = unionRect(elementBounds, childBounds);
      }
      if (!inVisualBrush && localNavUri !== undefined && localNavUri.trim() !== '' && elementBounds !== undefined) {
        state.pendingLinks.push({ rawUri: localNavUri, basePartPath, rect: elementBounds });
      }
      return elementBounds;
    }

    if (tag === 'Path') {
      const geom = resolvePathDataProperty(el, ctm, scope);
      if (geom === undefined || geom.d === '') return undefined;
      elementBounds = geom.bounds;

      const fillBrush = resolveOxpsBrush(
        el,
        'Fill',
        'Path.Fill',
        scope,
        basePartPath,
        ctm,
        opacity,
        state.imageRegistry,
        altText,
      );
      const strokeBrush = resolveOxpsBrush(
        el,
        'Stroke',
        'Path.Stroke',
        scope,
        basePartPath,
        ctm,
        opacity,
        state.imageRegistry,
      );

      if (fillBrush?.kind === 'image') {
        const placement: PdfImagePlacement = {
          ...fillBrush.placement,
          ...(activeClip !== undefined
            ? { clipPathD: activeClip.d, clipRule: activeClip.fillRule }
            : {}),
        };
        state.images.push(placement);
        if (!inVisualBrush) recordImageForActiveNames(state, placement);
      } else if (fillBrush?.kind === 'visual' && visualBrushDepth < 15) {
        walkVisualElement(
          fillBrush.visualEl,
          multiplyOxpsMatrix(fillBrush.tileMatrix, ctm),
          fillBrush.opacity,
          activeClip,
          undefined,
          scope,
          fillBrush.basePartPath,
          true,
          visualBrushDepth + 1,
          state,
        );
      }

      const hasVectorFill =
        fillBrush !== undefined &&
        (fillBrush.kind === 'solid' ||
          fillBrush.kind === 'linearGradient' ||
          fillBrush.kind === 'radialGradient');

      const strokeColor = strokeBrush?.kind === 'solid' ? strokeBrush.color : undefined;
      const strokeOpacity = strokeBrush?.kind === 'solid' ? strokeBrush.opacity : undefined;
      const strokeProps = strokeColor !== undefined ? parseOxpsStrokeProps(el, ctm) : undefined;
      const hasVectorStroke = strokeColor !== undefined && strokeProps !== undefined && strokeProps.strokeWidthPt > 0;

      if (hasVectorFill || hasVectorStroke) {
        const op: PdfPathOp = {
          d: geom.d,
          fillRule: geom.fillRule,
          ...(fillBrush?.kind === 'solid' ? { fill: fillBrush.color } : {}),
          ...(fillBrush?.kind === 'linearGradient' ? { fillGradient: fillBrush.gradient } : {}),
          ...(fillBrush?.kind === 'radialGradient' ? { fillRadialGradient: fillBrush.gradient } : {}),
          ...(hasVectorFill && fillBrush.opacity < 0.999 ? { fillOpacity: fillBrush.opacity } : {}),
          ...(hasVectorStroke ? { stroke: strokeColor, strokeWidthPt: strokeProps.strokeWidthPt } : {}),
          ...(hasVectorStroke && strokeOpacity !== undefined && strokeOpacity < 0.999 ? { strokeOpacity } : {}),
          ...(hasVectorStroke && strokeProps.lineCap !== undefined ? { lineCap: strokeProps.lineCap } : {}),
          ...(hasVectorStroke && strokeProps.lineJoin !== undefined ? { lineJoin: strokeProps.lineJoin } : {}),
          ...(hasVectorStroke && strokeProps.miterLimit !== undefined ? { miterLimit: strokeProps.miterLimit } : {}),
          ...(hasVectorStroke && strokeProps.dashArray !== undefined ? { dashArray: strokeProps.dashArray } : {}),
          ...(activeClip !== undefined ? { clipPathD: activeClip.d, clipRule: activeClip.fillRule } : {}),
        };
        state.paths.push(op);
      }

      if (!inVisualBrush && navUri !== undefined && elementBounds !== undefined) {
        state.pendingLinks.push({ rawUri: navUri, basePartPath, rect: elementBounds });
      }
      return elementBounds;
    }

    if (tag === 'Glyphs') {
      const run = extractOxpsGlyphsRun(
        el,
        ctm,
        opacity,
        scope,
        basePartPath,
        state.fontRegistry,
        state.imageRegistry,
        state.diagnostics,
      );
      if (run !== undefined) {
        state.textSpans.push(run.span);
        state.scriptDetector.add(run.span.text);
        if (!inVisualBrush) recordSpanForActiveNames(state, run.span);
        elementBounds = run.bounds;
        if (!inVisualBrush && navUri !== undefined) {
          state.pendingLinks.push({ rawUri: navUri, basePartPath, rect: run.bounds });
        }
      }
      return elementBounds;
    }
  } finally {
    if (pushedName) state.activeNamedStack.pop();
  }

  return elementBounds;
}

function parseBox4(raw: string | undefined): readonly [number, number, number, number] | undefined {
  if (raw === undefined) return undefined;
  const nums = raw.trim().split(/[\s,]+/).filter((s) => s !== '').map(Number);
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) return undefined;
  return [nums[0] as number, nums[1] as number, nums[2] as number, nums[3] as number];
}

function positiveDim(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

/**
 * Parses an already-unzipped OpenXPS / XPS 1.0 `Archive` into a `PdfDocumentIR`.
 */
export function parseOxpsArchive(rawArchive: Archive, options: ParseOxpsOptions = {}): PdfDocumentIR {
  const archive = materializeInterleavedArchive(rawArchive);
  const diagnostics = new DiagnosticCollector();
  const contentTypes = tryParseContentTypes(archive, diagnostics);
  const rootRels = readOxpsRelationshipsSafe(archive, '', diagnostics);

  readDiscardControlSafe(archive, rootRels, diagnostics);
  const baseMetadata = readOxpsCoreProperties(archive, rootRels, diagnostics);

  const fdseqPath = findFixedDocumentSequencePath(archive, rootRels, contentTypes);
  const fdseqRoot = parseOxpsXmlPart(archive, fdseqPath);
  const oxpsVariant = detectOxpsVariant(rootRels, contentTypes, fdseqRoot);

  // Level 1 -> Level 2 -> Level 3 spine traversal
  const pageDescriptors: PageDescriptor[] = [];
  const pagePathToNumber = new Map<string, number>();
  const linkTargets = new Map<string, number>();
  const docStructRefs: Array<{ docStructPath: string }> = [];

  const docRefs = childElements(fdseqRoot, undefined, 'DocumentReference');
  let docIndex = 0;

  for (const docRef of docRefs) {
    const rawDocSource = getAttrLocal(docRef, 'Source');
    if (rawDocSource === undefined || rawDocSource.trim() === '') continue;
    const docPath = resolveOxpsUri(archive, fdseqPath, rawDocSource);
    if (docPath === undefined || !hasPart(archive, docPath)) {
      diagnostics.warn('MISSING_DOCUMENT', fdseqPath, `FixedDocument not found: ${rawDocSource}`);
      continue;
    }

    const docRoot = parseOxpsXmlPart(archive, docPath);
    const docRels = readOxpsRelationshipsSafe(archive, docPath, diagnostics);
    const docStructRel = firstRelOfType(docRels, '/documentstructure');
    if (docStructRel?.partPath !== undefined && hasPart(archive, docStructRel.partPath)) {
      docStructRefs.push({ docStructPath: docStructRel.partPath });
    }

    for (const pageContentEl of childElements(docRoot, undefined, 'PageContent')) {
      const rawPageSource = getAttrLocal(pageContentEl, 'Source');
      if (rawPageSource === undefined || rawPageSource.trim() === '') continue;
      const pagePath = resolveOxpsUri(archive, docPath, rawPageSource);
      if (pagePath === undefined || !hasPart(archive, pagePath)) {
        diagnostics.warn('MISSING_PAGE', docPath, `FixedPage not found: ${rawPageSource}`);
        continue;
      }

      const pageNumber = pageDescriptors.length + 1;
      pageDescriptors.push({ docIndex, docPath, pageNumber, pagePath, pageContentEl });
      pagePathToNumber.set(pagePath.toLowerCase(), pageNumber);

      const ltContainer = firstChild(pageContentEl, undefined, 'PageContent.LinkTargets');
      if (ltContainer !== undefined) {
        for (const lt of childElements(ltContainer, undefined, 'LinkTarget')) {
          const anchorName = getAttrLocal(lt, 'Name')?.trim();
          if (anchorName !== undefined && anchorName !== '') {
            const lowerAnchor = anchorName.toLowerCase();
            linkTargets.set(`${docPath.toLowerCase()}#${lowerAnchor}`, pageNumber);
            linkTargets.set(`${pagePath.toLowerCase()}#${lowerAnchor}`, pageNumber);
            if (!linkTargets.has(`#${lowerAnchor}`)) {
              linkTargets.set(`#${lowerAnchor}`, pageNumber);
            }
          }
        }
      }
    }

    docIndex += 1;
  }

  const fontRegistry = new OxpsFontRegistry(
    archive,
    diagnostics,
    options.extractEmbeddedFonts !== false,
  );
  const imageRegistry = new OxpsImageRegistry(archive, diagnostics, contentTypes);
  const scriptDetector = new ScriptDetector();

  let fallbackLang: string | undefined;
  let tagged = false;

  interface ParsedPageIntermediate {
    readonly pageNumber: number;
    readonly pagePath: string;
    readonly widthPt: number;
    readonly heightPt: number;
    readonly mediaBox: PdfRect;
    readonly cropBox: PdfRect;
    readonly textSpans: PdfTextSpan[];
    readonly paths: PdfPathOp[];
    readonly images: PdfImagePlacement[];
    readonly pendingLinks: PendingLink[];
    readonly blocks: BlockNode[];
  }

  const intermediatePages: ParsedPageIntermediate[] = [];

  for (const desc of pageDescriptors) {
    const pageRoot = parseOxpsXmlPart(archive, desc.pagePath);
    const pageRels = readOxpsRelationshipsSafe(archive, desc.pagePath, diagnostics);

    const widthXps =
      positiveDim(getAttrLocal(pageRoot, 'Width')) ??
      positiveDim(getAttrLocal(desc.pageContentEl, 'Width')) ??
      816;
    const heightXps =
      positiveDim(getAttrLocal(pageRoot, 'Height')) ??
      positiveDim(getAttrLocal(desc.pageContentEl, 'Height')) ??
      1056;

    const widthPt = widthXps * XPS_TO_PT;
    const heightPt = heightXps * XPS_TO_PT;
    const mediaBox: PdfRect = { x0: 0, y0: 0, x1: widthPt, y1: heightPt };

    let cropBox: PdfRect = mediaBox;
    const cb = parseBox4(getAttrLocal(pageRoot, 'ContentBox'));
    if (
      cb !== undefined &&
      cb[0] >= 0 &&
      cb[0] < widthXps &&
      cb[1] >= 0 &&
      cb[1] < heightXps &&
      cb[2] > 0 &&
      cb[3] > 0 &&
      cb[2] <= widthXps - cb[0] &&
      cb[3] <= heightXps - cb[1]
    ) {
      cropBox = {
        x0: cb[0] * XPS_TO_PT,
        y0: cb[1] * XPS_TO_PT,
        x1: (cb[0] + cb[2]) * XPS_TO_PT,
        y1: (cb[1] + cb[3]) * XPS_TO_PT,
      };
    }

    const pageLang = getAttr(pageRoot, NS.xml, 'lang')?.trim();
    if (fallbackLang === undefined && pageLang !== undefined && pageLang !== '' && pageLang.toLowerCase() !== 'und') {
      fallbackLang = pageLang;
    }

    const pageResourcesProp = firstChild(pageRoot, undefined, 'FixedPage.Resources');
    const pageScope = buildOxpsResourceScope(pageResourcesProp, desc.pagePath, undefined, archive, diagnostics);

    const state: PageBuildState = {
      archive,
      pagePath: desc.pagePath,
      textSpans: [],
      paths: [],
      images: [],
      pendingLinks: [],
      namedVisuals: new Map(),
      activeNamedStack: [],
      linkTargets,
      pageNumber: desc.pageNumber,
      fontRegistry,
      imageRegistry,
      diagnostics,
      scriptDetector,
    };

    for (const child of childElements(pageRoot)) {
      if (child.localName.startsWith('FixedPage.')) continue;
      walkVisualElement(
        child,
        IDENTITY_MATRIX,
        1,
        undefined,
        undefined,
        pageScope,
        desc.pagePath,
        false,
        0,
        state,
      );
    }

    let blocks: BlockNode[] = [];
    const fragRel = firstRelOfType(pageRels, '/storyfragments');
    if (fragRel?.partPath !== undefined && hasPart(archive, fragRel.partPath)) {
      blocks = parseOxpsStoryFragments(archive, fragRel.partPath, state.namedVisuals, diagnostics);
      if (blocks.length > 0) tagged = true;
    }
    if (blocks.length === 0) {
      blocks = synthesizeOxpsPageBlocks(state.textSpans, widthPt, heightPt);
    }

    intermediatePages.push({
      pageNumber: desc.pageNumber,
      pagePath: desc.pagePath,
      widthPt,
      heightPt,
      mediaBox,
      cropBox,
      textSpans: state.textSpans,
      paths: state.paths,
      images: state.images,
      pendingLinks: state.pendingLinks,
      blocks,
    });
  }

  const targetResolver: OxpsTargetResolver = {
    pagePathToNumber,
    linkTargets,
    totalPages: intermediatePages.length,
  };

  const pages: PdfPage[] = intermediatePages.map((pg) => {
    const annotations: PdfAnnotation[] = [];
    for (const link of pg.pendingLinks) {
      const resolved = resolveOxpsTarget(link.rawUri, link.basePartPath, archive, targetResolver);
      if (resolved === undefined) continue;
      annotations.push({
        kind: 'link',
        rect: link.rect,
        ...(resolved.href !== undefined ? { href: resolved.href } : {}),
        ...(resolved.targetPage !== undefined ? { targetPage: resolved.targetPage } : {}),
      });
    }
    return {
      pageNumber: pg.pageNumber,
      widthPt: pg.widthPt,
      heightPt: pg.heightPt,
      mediaBox: pg.mediaBox,
      cropBox: pg.cropBox,
      rotateDeg: 0,
      userUnit: 1,
      textSpans: pg.textSpans,
      paths: pg.paths,
      images: pg.images,
      annotations,
      blocks: pg.blocks,
    };
  });

  const outlines: PdfOutlineItem[] = [];
  for (const ds of docStructRefs) {
    const parsedDs = parseOxpsDocumentStructure(archive, ds.docStructPath, targetResolver, diagnostics);
    outlines.push(...parsedDs.outlines);
  }

  const metadata: DocumentMetadata = {
    ...baseMetadata,
    ...(baseMetadata.language === undefined && fallbackLang !== undefined ? { language: fallbackLang } : {}),
  };

  const assets = {
    ...fontRegistry.assets,
    ...imageRegistry.assets,
  };

  const doc: PdfDocumentIR = {
    kind: 'pdf',
    format: 'oxps',
    oxpsVariant,
    pdfVersion: '1.0',
    ...(tagged ? { tagged: true } : {}),
    metadata,
    fonts: fontRegistry.fonts,
    detectedScripts: scriptDetector.result(),
    assets,
    diagnostics: diagnostics.toArray(),
    pages,
    ...(outlines.length > 0 ? { outlines } : {}),
  };

  const violations = collectIRViolations(doc);
  if (violations.length > 0) {
    if (options.strict === true) {
      throw new IRValidationError(violations);
    }
    for (const v of violations) {
      diagnostics.warn('IR_VIOLATION', fdseqPath, v);
    }
    return { ...doc, diagnostics: diagnostics.toArray() };
  }

  return doc;
}

/**
 * Parses raw `.oxps` (OpenXPS / ECMA-388) or `.xps` (Microsoft XPS 1.0) ZIP bytes into a `PdfDocumentIR`.
 */
export function parseOxps(bytes: Uint8Array, options: ParseOxpsOptions = {}): PdfDocumentIR {
  if (bytes.length === 0) {
    throw new DocumentParseError('INVALID_ZIP', 'Empty OXPS/XPS input');
  }
  const archive = readArchive(bytes, options.limits);
  return parseOxpsArchive(archive, options);
}
