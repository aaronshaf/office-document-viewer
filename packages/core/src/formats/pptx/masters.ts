import { firstRelOfType, readRelationships, type RelationshipSet } from '../../archive/opc.js';
import { getPartText, hasPart, type Archive } from '../../archive/zip.js';
import type { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import type { SlideElement } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, parseXml, type XmlElement } from '../../xml/parser.js';
import { parseTheme, type Theme } from '../ooxml/theme.js';
import {
  parseColorChild,
  parseGradientFill,
  parseShapeAppearance,
  parseSolidFill,
  PML_NS,
  readPartialXfrm,
  type ColorMap,
  type PartialXfrm,
  type ShapeAppearance,
} from './shapes.js';
import type { LevelStyles, TextParseContext } from './text.js';

/** Result of a `p:bg` element: present but possibly not representable as one solid color. */
export interface BackgroundInfo {
  readonly color: string | undefined;
  /** Safe CSS `linear-gradient(...)` from `a:gradFill`. */
  readonly gradient?: string | undefined;
  /** `r:embed` of an `a:blipFill/a:blip` picture background, resolved against the owning part's rels. */
  readonly imageRelId?: string | undefined;
}

export interface PlaceholderInfo {
  readonly type: string | undefined;
  readonly idx: string | undefined;
  readonly xfrm: PartialXfrm;
  /** Raw `a:lstStyle`, parsed in the slide's color-map context so `p:clrMapOvr` applies. */
  readonly lstStyle: XmlElement | undefined;
  readonly appearance: ShapeAppearance;
}

export interface MasterInfo {
  readonly path: string;
  readonly rels: RelationshipSet;
  readonly root: XmlElement;
  readonly theme: Theme | undefined;
  readonly colorMap: ColorMap;
  readonly background: BackgroundInfo | undefined;
  readonly placeholders: readonly PlaceholderInfo[];
  readonly titleStyle: XmlElement | undefined;
  readonly bodyStyle: XmlElement | undefined;
  readonly otherStyle: XmlElement | undefined;
  /** Non-placeholder chrome, parsed lazily by the slide walker (zIndex relative to this part). */
  decor: SlideElement[] | undefined;
}

export interface LayoutInfo {
  readonly path: string;
  readonly rels: RelationshipSet;
  readonly root: XmlElement;
  readonly master: MasterInfo | undefined;
  readonly theme: Theme | undefined;
  /** Effective color map: layout override, else the master's. */
  readonly colorMap: ColorMap;
  readonly background: BackgroundInfo | undefined;
  readonly placeholders: readonly PlaceholderInfo[];
  readonly showMasterSp: boolean;
  decor: SlideElement[] | undefined;
}

export interface InheritanceEnv {
  readonly archive: Archive;
  readonly diagnostics: DiagnosticCollector;
  readonly fontNames: Set<string>;
  readonly presentationTheme: Theme | undefined;
  readonly defaults: LevelStyles | undefined;
}

/** Per-presentation caches so each layout/master/theme part is parsed once. */
export class InheritanceCache {
  private readonly masters = new Map<string, MasterInfo | undefined>();
  private readonly layouts = new Map<string, LayoutInfo | undefined>();
  private readonly themes = new Map<string, Theme | undefined>();

  constructor(private readonly env: InheritanceEnv) {}

  private theme(path: string | undefined): Theme | undefined {
    if (path === undefined || !hasPart(this.env.archive, path)) return undefined;
    if (this.themes.has(path)) return this.themes.get(path);
    let theme: Theme | undefined;
    try {
      theme = parseTheme(getPartText(this.env.archive, path), path);
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
      this.env.diagnostics.warn(error.code, path, `Theme could not be parsed: ${error.message}`);
    }
    this.themes.set(path, theme);
    return theme;
  }

  private textCtx(path: string, rels: RelationshipSet, theme: Theme | undefined, colorMap: ColorMap): TextParseContext {
    return {
      theme,
      rels,
      partPath: path,
      diagnostics: this.env.diagnostics,
      fonts: this.env.fontNames,
      colorMap,
      defaults: undefined,
    };
  }

  private safeRoot(path: string): XmlElement | undefined {
    try {
      return parseXml(getPartText(this.env.archive, path), path);
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
      this.env.diagnostics.warn(error.code, path, `Part could not be parsed: ${error.message}`);
      return undefined;
    }
  }

  master(path: string): MasterInfo | undefined {
    if (this.masters.has(path)) return this.masters.get(path);
    const info = this.loadMaster(path);
    this.masters.set(path, info);
    return info;
  }

  layout(path: string): LayoutInfo | undefined {
    if (this.layouts.has(path)) return this.layouts.get(path);
    const info = this.loadLayout(path);
    this.layouts.set(path, info);
    return info;
  }

  private loadMaster(path: string): MasterInfo | undefined {
    if (!hasPart(this.env.archive, path)) return undefined;
    const root = this.safeRoot(path);
    if (root === undefined) return undefined;
    const rels = readRelationships(this.env.archive, path);
    const themePath = firstRelOfType(rels, '/theme')?.partPath;
    const theme = this.theme(themePath) ?? this.env.presentationTheme;
    const colorMap = readColorMap(childElements(root, PML_NS, 'clrMap')[0]) ?? {};
    const ctx = this.textCtx(path, rels, theme, colorMap);
    const cSld = childElements(root, PML_NS, 'cSld')[0];
    const txStyles = childElements(root, PML_NS, 'txStyles')[0];
    const style = (name: string): XmlElement | undefined =>
      txStyles === undefined ? undefined : childElements(txStyles, PML_NS, name)[0];
    return {
      path,
      rels,
      root,
      theme,
      colorMap,
      background: parseBackgroundInfo(cSld, theme, colorMap),
      placeholders: collectPlaceholders(cSld, ctx),
      titleStyle: style('titleStyle'),
      bodyStyle: style('bodyStyle'),
      otherStyle: style('otherStyle'),
      decor: undefined,
    };
  }

  private loadLayout(path: string): LayoutInfo | undefined {
    if (!hasPart(this.env.archive, path)) return undefined;
    const root = this.safeRoot(path);
    if (root === undefined) return undefined;
    const rels = readRelationships(this.env.archive, path);
    const masterPath = firstRelOfType(rels, '/slideMaster')?.partPath;
    const master = masterPath === undefined ? undefined : this.master(masterPath);
    const colorMap = readColorMapOverride(root) ?? master?.colorMap ?? {};
    const theme = master?.theme ?? this.env.presentationTheme;
    const ctx = this.textCtx(path, rels, theme, colorMap);
    const cSld = childElements(root, PML_NS, 'cSld')[0];
    return {
      path,
      rels,
      root,
      master,
      theme,
      colorMap,
      background: parseBackgroundInfo(cSld, theme, colorMap),
      placeholders: collectPlaceholders(cSld, ctx),
      showMasterSp: getAttr(root, null, 'showMasterSp') !== '0' && getAttr(root, null, 'showMasterSp') !== 'false',
      decor: undefined,
    };
  }
}

/** `p:clrMap` attributes (`bg1="lt1" tx1="dk1" …`) as a name → slot map. */
export function readColorMap(el: XmlElement | undefined): ColorMap | undefined {
  if (el === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const name of ['bg1', 'tx1', 'bg2', 'tx2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']) {
    const v = getAttr(el, null, name);
    if (v !== undefined && v !== '') out[name] = v;
  }
  return out;
}

/** `p:clrMapOvr/a:overrideClrMapping` on a layout or slide; `undefined` for `a:masterClrMapping` or absence. */
export function readColorMapOverride(root: XmlElement): ColorMap | undefined {
  const ovr = childElements(root, PML_NS, 'clrMapOvr')[0];
  if (ovr === undefined) return undefined;
  return readColorMap(childElements(ovr, NS.a, 'overrideClrMapping')[0]);
}

/**
 * `p:bg`: `p:bgPr` solid fill, or `p:bgRef` (its color child stands in for `phClr` of the theme's
 * background fill style; gradient/picture fill styles are approximated by that base color).
 * Returns `undefined` when the part has no `p:bg` at all so the cascade continues.
 */
export function parseBackgroundInfo(
  cSld: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap: ColorMap | undefined,
): BackgroundInfo | undefined {
  const bg = cSld === undefined ? undefined : childElements(cSld, PML_NS, 'bg')[0];
  if (bg === undefined) return undefined;
  const bgPr = childElements(bg, PML_NS, 'bgPr')[0];
  if (bgPr !== undefined) {
    const gradient = parseGradientFill(bgPr, theme, colorMap);
    const blipFill = childElements(bgPr, NS.a, 'blipFill')[0];
    const blip = blipFill === undefined ? undefined : childElements(blipFill, NS.a, 'blip')[0];
    const imageRelId = getAttr(blip, NS.r, 'embed');
    return {
      color: parseSolidFill(bgPr, theme, colorMap),
      ...(gradient !== undefined ? { gradient } : {}),
      ...(imageRelId !== undefined && imageRelId !== '' ? { imageRelId } : {}),
    };
  }
  const bgRef = childElements(bg, PML_NS, 'bgRef')[0];
  if (bgRef !== undefined) return { color: parseColorChild(bgRef, theme, colorMap) };
  return { color: undefined };
}

export interface PlaceholderRef {
  readonly type: string | undefined;
  readonly idx: string | undefined;
}

export function readPlaceholderRef(shape: XmlElement): PlaceholderRef | undefined {
  const nvPr = findDescendant(shape, PML_NS, 'nvPr');
  const ph = nvPr === undefined ? undefined : childElements(nvPr, PML_NS, 'ph')[0];
  if (ph === undefined) return undefined;
  return { type: getAttr(ph, null, 'type'), idx: getAttr(ph, null, 'idx') };
}

function collectPlaceholders(cSld: XmlElement | undefined, ctx: TextParseContext): PlaceholderInfo[] {
  const spTree = cSld === undefined ? undefined : childElements(cSld, PML_NS, 'spTree')[0];
  if (spTree === undefined) return [];
  const out: PlaceholderInfo[] = [];
  for (const sp of childElements(spTree, PML_NS, 'sp')) {
    const ref = readPlaceholderRef(sp);
    if (ref === undefined) continue;
    const spPr = childElements(sp, PML_NS, 'spPr')[0];
    const txBody = childElements(sp, PML_NS, 'txBody')[0];
    out.push({
      type: ref.type,
      idx: ref.idx,
      xfrm: readPartialXfrm(spPr),
      lstStyle: txBody === undefined ? undefined : childElements(txBody, NS.a, 'lstStyle')[0],
      appearance: parseShapeAppearance(spPr, ctx.theme, ctx.colorMap),
    });
  }
  return out;
}

/** Placeholder family used for fallback matching: `ctrTitle`≈`title`, `subTitle`/`obj`/absent≈`body`. */
function phClass(type: string | undefined): string {
  if (type === 'title' || type === 'ctrTitle') return 'title';
  if (type === undefined || type === 'body' || type === 'subTitle' || type === 'obj') return 'body';
  return type;
}

/**
 * Finds the parent placeholder: by `idx` first (when `byIdx` and the child carries one), then by exact type,
 * then by type family.
 */
export function findPlaceholder(
  list: readonly PlaceholderInfo[],
  ref: PlaceholderRef,
  byIdx: boolean,
): PlaceholderInfo | undefined {
  if (byIdx && ref.idx !== undefined) {
    const hit = list.find((p) => p.idx === ref.idx);
    if (hit !== undefined) return hit;
  }
  const exact = list.find((p) => (p.type ?? 'obj') === (ref.type ?? 'obj'));
  if (exact !== undefined) return exact;
  const cls = phClass(ref.type);
  return list.find((p) => phClass(p.type) === cls);
}

export interface PlaceholderParents {
  readonly layout: PlaceholderInfo | undefined;
  readonly master: PlaceholderInfo | undefined;
  /** Master text style layer for this placeholder's type. */
  readonly masterTextStyle: XmlElement | undefined;
}

export function resolvePlaceholderParents(
  ref: PlaceholderRef,
  layout: LayoutInfo | undefined,
  master: MasterInfo | undefined,
): PlaceholderParents {
  const layoutPh = layout === undefined ? undefined : findPlaceholder(layout.placeholders, ref, true);
  const masterRef: PlaceholderRef = layoutPh !== undefined ? { type: layoutPh.type ?? ref.type, idx: undefined } : { type: ref.type, idx: undefined };
  const masterPh = master === undefined ? undefined : findPlaceholder(master.placeholders, masterRef, false);
  const cls = phClass(ref.type);
  const textStyle =
    master === undefined
      ? undefined
      : cls === 'title'
        ? master.titleStyle
        : cls === 'dt' || cls === 'ftr' || cls === 'sldNum'
          ? master.otherStyle
          : master.bodyStyle;
  return { layout: layoutPh, master: masterPh, masterTextStyle: textStyle };
}
