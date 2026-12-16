/**
 * Content-stream interpreter (ISO 32000 §8–§9). Produces top-down page-point geometry: positioned text spans,
 * SVG-path painting operations and image placements. Form XObjects are interpreted recursively (depth ≤ 16).
 * Clipping, Type 2/3 shadings (`sh`), PatternType 1/2 paints, tiling patterns, and Type 3 glyph procedures.
 */
import type { AssetEntry, PdfImagePlacement, PdfPathOp, PdfTextSpan } from '../../ir/types.js';
import { CMYK, GRAY, PATTERN, RGB, resolveColorSpace, rgbToHex, type ColorSpace } from './colors.js';
import { fallbackFont, resolveFont, type PdfFont } from './fonts.js';
import { extractImage, readImageInterpolate } from './images.js';
import {
  decodePdfTextString,
  indexOfBytes,
  isDict,
  isKeyword,
  isName,
  isRef,
  isStream,
  PdfLexer,
  type PdfDict,
  type PdfObj,
  type PdfStream,
} from './lexer.js';
import type { OcgState } from './ocg.js';
import {
  classifyTjAdjustment,
  isDelimitedInlineImageEi,
  isValidBlendMode,
  lineCapName,
  lineJoinName,
  multiplyMatrix,
  shadingUsesBackground,
  type Matrix,
} from './specHelpers.js';
import {
  resolveShadingDict,
  radialShadingNeedsRaster,
  rasterizeFunctionShadingType1,
  rasterizeRadialShadingType3,
  sampleAxialShadingType2,
  sampleRadialShadingType3,
  shadingColorSpace,
  transformShadingRadius,
} from './shading.js';
import type { PdfLinearGradient, PdfRadialGradient } from '../../ir/types.js';
import type { PdfReader } from './xref.js';

export const MAX_FORM_DEPTH = 16;
const MAX_OPERATORS = 4_000_000;
const MAX_SPANS = 250_000;
/** A `TJ` word space deviating from the span's mean space by more than this many page points starts a new span. */
const SPACE_SPLIT_PT = 1.5;

function resetSpaces(s: SpaceStats): void {
  s.count = 0;
  s.delta = 0;
  s.glyphAdv = 0;
  s.tjSpaceAdv = 0;
}

/**
 * Running ASCII-space tally for one emitted span (text-space units, `Th` included):
 * - `count` / `delta`: spaces in the text and their summed advance beyond the font's nominal space width
 *   (§9.3.3 `Tw`, §9.4.3 `TJ` word-space gaps); `delta` drives the outlier split.
 * - `glyphAdv`: nominal advance of every decoded glyph; `tjSpaceAdv`: nominal width of each `TJ`-inserted space.
 *   `adv - glyphAdv - tjSpaceAdv` is everything a browser would not reproduce from the text alone (word-space stretch,
 *   `TJ` kerns, `Tc`), which is pooled into the span's per-space `wordSpacingPt`.
 */
interface SpaceStats {
  count: number;
  delta: number;
  glyphAdv: number;
  tjSpaceAdv: number;
}
const MAX_PATHS = 250_000;
const MAX_IMAGES = 10_000;
const MAX_PATH_SEGMENTS = 1_000_000;

/** A text span with extra (non-serialized) hints for block reconstruction. */
export interface InternalSpan {
  readonly span: PdfTextSpan;
  readonly mcid?: number;
  readonly tag?: string;
  readonly hidden: boolean;
  /** Letter-spacing (em) detected inside the span's `TJ` (tracked headings); lets line assembly keep tracked fragments together. */
  readonly trackEm?: number;
  /** ISO 32000-1 §14.8.2.2 `/Artifact` marked content (authoritative decoration). */
  readonly isArtifact?: boolean;
  /** ISO 32000-1 §14.9.4 replacement text from `BDC` properties. */
  readonly actualText?: string;
  /** ISO 32000-1 §14.9.3 alternate description from `BDC` properties. */
  readonly altText?: string;
}

export interface InterpretedPage {
  readonly spans: InternalSpan[];
  readonly paths: PdfPathOp[];
  readonly images: PdfImagePlacement[];
  readonly mcids: Set<number>;
}

export interface InterpretShared {
  readonly reader: PdfReader;
  readonly ocg: OcgState;
  readonly assets: Record<string, AssetEntry>;
  readonly fonts: Map<string, {
    family: string;
    embedded: boolean;
    metrics: 'mono' | 'serif' | 'sans';
    embeddedAssetId?: string;
  }>;
  readonly fontCache: WeakMap<object, PdfFont>;
  readonly imageIds: Map<number, string | null>;
}

interface ClipRect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function intersectClipRect(a: ClipRect | undefined, b: ClipRect): ClipRect {
  if (a === undefined) return b;
  return {
    x0: Math.max(a.x0, b.x0),
    y0: Math.max(a.y0, b.y0),
    x1: Math.min(a.x1, b.x1),
    y1: Math.min(a.y1, b.y1),
  };
}

function isAxisAlignedRect(xs: readonly number[], ys: readonly number[]): ClipRect | undefined {
  if (xs.length < 4 || ys.length < 4) return undefined;
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);
  if (x1 - x0 < 1e-4 || y1 - y0 < 1e-4) return undefined;
  for (let i = 0; i < xs.length; i += 1) {
    const x = xs[i] as number;
    const y = ys[i] as number;
    if ((Math.abs(x - x0) > 1e-2 && Math.abs(x - x1) > 1e-2) || (Math.abs(y - y0) > 1e-2 && Math.abs(y - y1) > 1e-2)) {
      return undefined;
    }
  }
  return { x0, y0, x1, y1 };
}

interface PatternPaint {
  readonly stream: PdfStream;
  readonly uncoloredComps?: readonly number[];
  readonly uncoloredCs?: ColorSpace;
}

type ClipTextState = NonNullable<PdfPathOp['clipText']>;

interface GState {
  ctm: Matrix;
  clipRect?: ClipRect;
  clipPathD?: string;
  clipRule?: 'nonzero' | 'evenodd';
  clipText?: ClipTextState;
  fillCs: ColorSpace;
  strokeCs: ColorSpace;
  fill: string;
  stroke: string;
  fillPattern?: PatternPaint | undefined;
  fillGradient?: PdfLinearGradient | undefined;
  fillRadialGradient?: PdfRadialGradient | undefined;
  patternShadingType1?: { readonly shading: PdfDict; readonly paintMatrix: Matrix };
  patternShadingType3Raster?: { readonly shading: PdfDict; readonly paintMatrix: Matrix; readonly useBackground: boolean };
  lineWidth: number;
  cap: number;
  join: number;
  miter: number;
  dash: number[];
  ca: number;
  CA: number;
  bm: string;
  font: PdfFont;
  fontSize: number;
  Tc: number;
  Tw: number;
  Th: number;
  TL: number;
  Tr: number;
  Ts: number;
}

interface MarkedEntry {
  readonly tag: string;
  readonly ocId?: string;
  readonly hidden: boolean;
  readonly mcid?: number;
  readonly isArtifact?: boolean;
  readonly actualText?: string;
  readonly altText?: string;
}

const r3 = (n: number): number => Math.round(n * 1000) / 1000;

const f = (n: number): string => {
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};

/**
 * `true` when the numeric adjustment at `idx` separates two single uppercase glyphs (`[(O)-200(R)-200(I)-200(G)]`): letter-spaced
 * (tracked) capitals, not word spacing, even though the magnitude falls in the word-space band.
 */
function isTrackedCapitalGap(font: PdfFont, items: readonly PdfObj[], idx: number): boolean {
  const cap = (o: PdfObj | undefined): boolean => {
    if (typeof o !== 'object' || o === null || Array.isArray(o) || o.t !== 'str' || o.b.length !== 1) return false;
    return /^[A-Z]$/.test(font.decode(o.b)[0]?.text ?? '');
  };
  // The capitals must stand alone: a following/preceding kerning adjustment (`(P)21(erfect)`) means the glyph is part of a word.
  const open = (o: PdfObj | undefined): boolean => o === undefined || (typeof o === 'number' && -o >= 100);
  return cap(items[idx - 1]) && cap(items[idx + 1]) && open(items[idx - 2]) && open(items[idx + 2]);
}

const det = (m: Matrix): number => Math.abs(m[0] * m[3] - m[1] * m[2]);

function invertMatrix(m: Matrix): Matrix | undefined {
  const d = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(d) || Math.abs(d) < 1e-12) return undefined;
  return [
    m[3] / d,
    -m[1] / d,
    -m[2] / d,
    m[0] / d,
    (m[2] * m[5] - m[3] * m[4]) / d,
    (m[1] * m[4] - m[0] * m[5]) / d,
  ];
}

function initialState(base: Matrix): GState {
  return {
    ctm: base,
    fillCs: GRAY,
    strokeCs: GRAY,
    fill: '#000000',
    stroke: '#000000',
    lineWidth: 1,
    cap: 0,
    join: 0,
    miter: 10,
    dash: [],
    ca: 1,
    CA: 1,
    bm: 'Normal',
    font: fallbackFont(),
    fontSize: 12,
    Tc: 0,
    Tw: 0,
    Th: 1,
    TL: 0,
    Tr: 0,
    Ts: 0,
  };
}

const clone = (g: GState): GState => ({ ...g, dash: [...g.dash] });

export class ContentInterpreter {
  readonly out: InterpretedPage = { spans: [], paths: [], images: [], mcids: new Set() };
  private gs: GState;
  private stack: GState[] = [];
  private tm: Matrix = [1, 0, 0, 1, 0, 0];
  private tlm: Matrix = [1, 0, 0, 1, 0, 0];
  private path: string[] = [];
  private pathXs: number[] = [];
  private pathYs: number[] = [];
  private pathHasCurve = false;
  private pendingClip: 'nonzero' | 'evenodd' | null = null;
  private segs = 0;
  private cx = 0;
  private cy = 0;
  private sx = 0;
  private sy = 0;
  private marked: MarkedEntry[] = [];
  private ops = 0;
  private paintSeq = 0;
  private patternBaseCtm: Matrix;
  private readonly activeForms = new Set<number>();
  private readonly activePatterns = new Set<PdfStream>();
  /** Depth of `paintPatternTiles` recursion; tile paths must not inherit transient `clipRect`. */
  private patternTileDepth = 0;
  private textClipBlock: ClipTextState | undefined;
  private readonly warned = new Set<string>();
  private readonly pageWidthPt: number;
  private readonly pageHeightPt: number;
  private readonly resourceStack: PdfDict[] = [];

  constructor(
    private readonly shared: InterpretShared,
    base: Matrix,
    pageSize?: { readonly widthPt: number; readonly heightPt: number },
  ) {
    this.gs = initialState(base);
    this.patternBaseCtm = base;
    this.pageWidthPt = pageSize?.widthPt ?? 612;
    this.pageHeightPt = pageSize?.heightPt ?? 792;
  }

  private warnOnce(code: string, message: string, severity: 'info' | 'warn' = 'warn'): void {
    if (this.warned.has(code)) return;
    this.warned.add(code);
    if (severity === 'info') this.shared.reader.diag.info(code, 'pdf', message);
    else this.shared.reader.diag.warn(code, 'pdf', message);
  }

  // ------------------------------------------------------------ entry points

  run(data: Uint8Array, resources: PdfDict | undefined, depth = 0): void {
    const reader = this.shared.reader;
    const lx = new PdfLexer(data, 0, { refs: false });
    let operands: PdfObj[] = [];
    while (this.ops < MAX_OPERATORS) {
      const o = lx.next();
      if (o === undefined) break;
      if (!isKeyword(o)) {
        operands.push(o);
        if (operands.length > 512) operands = operands.slice(-64);
        continue;
      }
      this.ops += 1;
      if (o.v === 'BI') {
        this.inlineImage(lx, resources);
        operands = [];
        continue;
      }
      try {
        this.operator(o.v, operands, resources, depth);
      } catch (e) {
        if (e instanceof RangeError) throw e;
        reader.diag.warn('PDF_CONTENT_OP', 'pdf', `Operator ${o.v} failed: ${e instanceof Error ? e.message : 'error'}`);
      }
      operands = [];
    }
    if (this.ops >= MAX_OPERATORS) this.warnOnce('PDF_CONTENT_LIMIT', 'Content stream exceeds the operator limit; remaining operators ignored');
  }

  // ------------------------------------------------------------ helpers

  private num(o: PdfObj | undefined): number {
    return typeof o === 'number' && Number.isFinite(o) ? o : 0;
  }

  private nums(ops: PdfObj[], count: number): number[] | undefined {
    if (ops.length < count) return undefined;
    const out: number[] = [];
    for (let i = ops.length - count; i < ops.length; i += 1) out.push(this.num(ops[i]));
    return out;
  }

  private currentOc(): { id?: string; hidden: boolean } {
    let id: string | undefined;
    let hidden = false;
    for (const m of this.marked) {
      if (m.ocId !== undefined) id = m.ocId;
      if (m.hidden) hidden = true;
    }
    return id === undefined ? { hidden } : { id, hidden };
  }

  private currentMcid(): { mcid?: number; tag?: string; isArtifact?: boolean; actualText?: string; altText?: string } {
    let mcid: number | undefined;
    let tag: string | undefined;
    let isArtifact = false;
    let actualText: string | undefined;
    let altText: string | undefined;
    for (let i = this.marked.length - 1; i >= 0; i -= 1) {
      const m = this.marked[i] as MarkedEntry;
      if (m.isArtifact === true || m.tag === 'Artifact') isArtifact = true;
      if (actualText === undefined && m.actualText !== undefined) actualText = m.actualText;
      if (altText === undefined && m.altText !== undefined) altText = m.altText;
      if (mcid === undefined && m.mcid !== undefined) {
        mcid = m.mcid;
        tag = m.tag;
      }
    }
    if (tag === undefined && this.marked.length > 0) {
      tag = this.marked[this.marked.length - 1]!.tag;
    }
    const out: { mcid?: number; tag?: string; isArtifact?: boolean; actualText?: string; altText?: string } = {};
    if (mcid !== undefined) out.mcid = mcid;
    if (tag !== undefined) out.tag = tag;
    if (isArtifact) out.isArtifact = true;
    if (actualText !== undefined) out.actualText = actualText;
    if (altText !== undefined) out.altText = altText;
    return out;
  }

  private resource(resources: PdfDict | undefined, category: string, key: string): PdfObj | undefined {
    const reader = this.shared.reader;
    const chain: (PdfDict | undefined)[] = [...this.resourceStack];
    if (resources !== undefined) chain.push(resources);
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const cat = reader.dict(chain[i]?.m.get(category));
      const hit = cat?.m.get(key);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  private colorSpaceByName(resources: PdfDict | undefined, nm: string): ColorSpace {
    const raw = this.resource(resources, 'ColorSpace', nm);
    return resolveColorSpace(this.shared.reader, raw !== undefined ? raw : { t: 'name', v: nm }, (n) => this.resource(resources, 'ColorSpace', n));
  }

  private shadingPaintMatrix(patMat: Matrix): Matrix {
    // ISO 32000-1 §8.7.4.2: Pattern `/Matrix` maps into the pattern parent's base user space.
    return multiplyMatrix(patMat, this.patternBaseCtm);
  }

  private resolvePatternType2Shading(
    patDict: PdfDict,
    resources: PdfDict | undefined,
    useBackground: boolean,
  ): { linear?: PdfLinearGradient; radial?: PdfRadialGradient } | undefined {
    const reader = this.shared.reader;
    const shading = resolveShadingDict(reader, patDict.m.get('Shading'));
    if (shading === undefined) return undefined;
    const patMatArr = reader.numbers(patDict.m.get('Matrix'));
    const patMat: Matrix = patMatArr.length === 6 ? (patMatArr as unknown as Matrix) : [1, 0, 0, 1, 0, 0];
    const shMatArr = reader.numbers(shading.m.get('Matrix'));
    const shMat: Matrix = shMatArr.length === 6 ? (shMatArr as unknown as Matrix) : [1, 0, 0, 1, 0, 0];
    const m = multiplyMatrix(this.shadingPaintMatrix(patMat), shMat);
    const mapPoint = (x: number, y: number): readonly [number, number] => [
      m[0] * x + m[2] * y + m[4],
      m[1] * x + m[3] * y + m[5],
    ];
    const mapRadius = (x: number, y: number, r: number): number => transformShadingRadius(m, x, y, r);
    const cs = shadingColorSpace(reader, shading, (n) => this.resource(resources, 'ColorSpace', n));
    const st = reader.num(shading.m.get('ShadingType'));
    if (st === 2) {
      const coords = reader.numbers(shading.m.get('Coords'));
      if (coords.length < 4) return undefined;
      const [x0, y0, x1, y1] = coords as [number, number, number, number];
      const p0 = mapPoint(x0, y0);
      const p1 = mapPoint(x1, y1);
      const axial = sampleAxialShadingType2(reader, shading, cs, p0[0], p0[1], p1[0], p1[1], useBackground);
      if (axial === undefined) return undefined;
      return { linear: axial.gradient };
    }
    if (st === 3) {
      const needsRaster = radialShadingNeedsRaster(reader, shading);
      if (needsRaster) {
        this.gs.patternShadingType3Raster = { shading, paintMatrix: m, useBackground };
      }
      if (!needsRaster) {
        const radial = sampleRadialShadingType3(reader, shading, cs, mapPoint, mapRadius, useBackground);
        if (radial === undefined) return undefined;
        return { radial: radial.gradient };
      }
      return {};
    }
    if (st === 1) {
      this.gs.patternShadingType1 = { shading, paintMatrix: m };
      return {};
    }
    return undefined;
  }

  private setColor(stroke: boolean, comps: number[], patternName: string | undefined, resources: PdfDict | undefined): void {
    const cs = stroke ? this.gs.strokeCs : this.gs.fillCs;
    let hex: string;
    if (patternName !== undefined || cs === PATTERN) {
      if (!stroke && patternName !== undefined) {
        const patObj = this.shared.reader.resolve(this.resource(resources, 'Pattern', patternName) ?? null);
        const patDict = isStream(patObj) ? patObj.dict : this.shared.reader.dict(patObj);
        if (patDict !== undefined) {
          const ptype = this.shared.reader.num(patDict.m.get('PatternType'));
          if (ptype === 1 && isStream(patObj)) {
            delete this.gs.fillGradient;
            delete this.gs.fillRadialGradient;
            this.gs.fillPattern = {
              stream: patObj,
              ...(comps.length > 0 ? { uncoloredComps: comps } : {}),
            };
            this.gs.fill = rgbToHex(PATTERN.toRgb([]));
            return;
          }
          if (ptype === 2) {
            const painted = this.resolvePatternType2Shading(patDict, resources, true);
            delete this.gs.fillPattern;
            if (painted?.linear !== undefined) this.gs.fillGradient = painted.linear;
            else delete this.gs.fillGradient;
            if (painted?.radial !== undefined) this.gs.fillRadialGradient = painted.radial;
            else delete this.gs.fillRadialGradient;
            if (
              this.gs.patternShadingType1 !== undefined
              || this.gs.patternShadingType3Raster !== undefined
              || painted?.linear !== undefined
              || painted?.radial !== undefined
            ) {
              this.gs.fill = rgbToHex(PATTERN.toRgb([]));
              return;
            }
          }
        }
      }
      if (!stroke) {
        delete this.gs.fillPattern;
        delete this.gs.fillGradient;
        delete this.gs.fillRadialGradient;
        delete this.gs.patternShadingType1;
        delete this.gs.patternShadingType3Raster;
      }
      this.warnOnce('PDF_PATTERN_UNSUPPORTED', 'Pattern paint is approximated by a neutral grey', 'info');
      hex = rgbToHex(PATTERN.toRgb([]));
    } else {
      if (!stroke) {
        delete this.gs.fillPattern;
        delete this.gs.fillGradient;
        delete this.gs.fillRadialGradient;
        delete this.gs.patternShadingType1;
        delete this.gs.patternShadingType3Raster;
      }
      hex = rgbToHex(cs.toRgb(comps));
    }
    if (stroke) this.gs.stroke = hex;
    else this.gs.fill = hex;
  }

  private setCs(stroke: boolean, cs: ColorSpace): void {
    if (stroke) {
      this.gs.strokeCs = cs;
      this.gs.stroke = cs === PATTERN ? rgbToHex(PATTERN.toRgb([])) : rgbToHex(cs.toRgb(cs.initial));
    } else {
      this.gs.fillCs = cs;
      delete this.gs.fillPattern;
      delete this.gs.fillGradient;
      delete this.gs.fillRadialGradient;
      delete this.gs.patternShadingType3Raster;
      this.gs.fill = cs === PATTERN ? rgbToHex(PATTERN.toRgb([])) : rgbToHex(cs.toRgb(cs.initial));
    }
  }

  private clipAttrs(g: GState): {
    clipRect?: readonly [number, number, number, number];
    clipPathD?: string;
    clipRule?: 'nonzero' | 'evenodd';
    clipText?: ClipTextState;
  } {
    const out: {
      clipRect?: readonly [number, number, number, number];
      clipPathD?: string;
      clipRule?: 'nonzero' | 'evenodd';
      clipText?: ClipTextState;
    } = {};
    if (g.clipRect !== undefined && g.clipRect.x1 > g.clipRect.x0 + 1e-4 && g.clipRect.y1 > g.clipRect.y0 + 1e-4) {
      out.clipRect = [r3(g.clipRect.x0), r3(g.clipRect.y0), r3(g.clipRect.x1), r3(g.clipRect.y1)];
    }
    if (g.clipPathD !== undefined && g.clipPathD !== '') {
      out.clipPathD = g.clipPathD;
      out.clipRule = g.clipRule ?? 'nonzero';
    }
    if (g.clipText !== undefined) {
      out.clipText = g.clipText;
      return out;
    }
    return out;
  }

  private pt(x: number, y: number): [number, number] {
    const m = this.gs.ctm;
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  }

  // ------------------------------------------------------------ operators

  private operator(op: string, ops: PdfObj[], resources: PdfDict | undefined, depth: number): void {
    const gs = this.gs;
    switch (op) {
      // graphics state
      case 'q':
        if (this.stack.length < 256) this.stack.push(clone(gs));
        return;
      case 'Q': {
        const prev = this.stack.pop();
        if (prev !== undefined) this.gs = prev;
        return;
      }
      case 'cm': {
        const n = this.nums(ops, 6);
        if (n !== undefined) gs.ctm = multiplyMatrix(n as unknown as Matrix, gs.ctm);
        return;
      }
      case 'w': gs.lineWidth = Math.max(0, this.num(ops[ops.length - 1])); return;
      case 'J': gs.cap = this.num(ops[ops.length - 1]); return;
      case 'j': gs.join = this.num(ops[ops.length - 1]); return;
      case 'M': gs.miter = Math.max(1, this.num(ops[ops.length - 1])); return;
      case 'd': {
        const arr = ops[ops.length - 2];
        gs.dash = Array.isArray(arr) ? arr.map((v) => this.num(v)).filter((v) => v >= 0).slice(0, 16) : [];
        if (gs.dash.every((v) => v === 0)) gs.dash = [];
        return;
      }
      case 'gs': {
        const nm = ops[ops.length - 1];
        if (isName(nm)) this.applyExtGState(this.shared.reader.dict(this.resource(resources, 'ExtGState', nm.v)));
        return;
      }
      case 'ri': case 'i': case 'MP': case 'DP': case 'BX': case 'EX': case 'd0': case 'd1':
        return;
      case 'W':
        this.pendingClip = 'nonzero';
        return;
      case 'W*':
        this.pendingClip = 'evenodd';
        return;

      // path construction
      case 'm': { const n = this.nums(ops, 2); if (n) this.moveTo(n[0] as number, n[1] as number); return; }
      case 'l': { const n = this.nums(ops, 2); if (n) this.lineTo(n[0] as number, n[1] as number); return; }
      case 'c': { const n = this.nums(ops, 6); if (n) this.curveTo(n[0] as number, n[1] as number, n[2] as number, n[3] as number, n[4] as number, n[5] as number); return; }
      case 'v': { const n = this.nums(ops, 4); if (n) this.curveTo(this.cx, this.cy, n[0] as number, n[1] as number, n[2] as number, n[3] as number); return; }
      case 'y': { const n = this.nums(ops, 4); if (n) this.curveTo(n[0] as number, n[1] as number, n[2] as number, n[3] as number, n[2] as number, n[3] as number); return; }
      case 'h': this.closePath(); return;
      case 're': {
        const n = this.nums(ops, 4);
        if (!n) return;
        const [x, y, w, h] = n as [number, number, number, number];
        this.moveTo(x, y);
        this.lineTo(x + w, y);
        this.lineTo(x + w, y + h);
        this.lineTo(x, y + h);
        this.closePath();
        return;
      }

      // path painting
      case 'S': this.paint(false, true, false, false, resources, depth); return;
      case 's': this.closePath(); this.paint(false, true, false, false, resources, depth); return;
      case 'f': case 'F': this.paint(true, false, false, false, resources, depth); return;
      case 'f*': this.paint(true, false, true, false, resources, depth); return;
      case 'B': this.paint(true, true, false, false, resources, depth); return;
      case 'B*': this.paint(true, true, true, false, resources, depth); return;
      case 'b': this.closePath(); this.paint(true, true, false, false, resources, depth); return;
      case 'b*': this.closePath(); this.paint(true, true, true, false, resources, depth); return;
      case 'n': {
        this.applyPendingClip(this.pathXs, this.pathYs, this.pathHasCurve, this.path.join(''));
        this.resetPath();
        return;
      }
      case 'sh': {
        const nm = ops[ops.length - 1];
        if (isName(nm)) this.paintShading(resources, nm.v);
        return;
      }

      // colour
      case 'g': this.setCs(false, GRAY); this.setColor(false, [this.num(ops[ops.length - 1])], undefined, resources); return;
      case 'G': this.setCs(true, GRAY); this.setColor(true, [this.num(ops[ops.length - 1])], undefined, resources); return;
      case 'rg': { const n = this.nums(ops, 3); if (n) { this.setCs(false, RGB); this.setColor(false, n, undefined, resources); } return; }
      case 'RG': { const n = this.nums(ops, 3); if (n) { this.setCs(true, RGB); this.setColor(true, n, undefined, resources); } return; }
      case 'k': { const n = this.nums(ops, 4); if (n) { this.setCs(false, CMYK); this.setColor(false, n, undefined, resources); } return; }
      case 'K': { const n = this.nums(ops, 4); if (n) { this.setCs(true, CMYK); this.setColor(true, n, undefined, resources); } return; }
      case 'cs': case 'CS': {
        const nm = ops[ops.length - 1];
        if (isName(nm)) this.setCs(op === 'CS', this.colorSpaceByName(resources, nm.v));
        return;
      }
      case 'sc': case 'scn': case 'SC': case 'SCN': {
        const stroke = op === 'SC' || op === 'SCN';
        const last = ops[ops.length - 1];
        const comps = ops.filter((o): o is number => typeof o === 'number');
        this.setColor(stroke, comps, isName(last) ? last.v : undefined, resources);
        return;
      }

      // text object & state
      case 'BT':
        this.tm = [1, 0, 0, 1, 0, 0];
        this.tlm = [1, 0, 0, 1, 0, 0];
        this.textClipBlock = undefined;
        return;
      case 'ET': {
        if (this.textClipBlock !== undefined) {
          this.gs.clipText = this.textClipBlock;
          this.textClipBlock = undefined;
        }
        return;
      }
      case 'Tc': gs.Tc = this.num(ops[ops.length - 1]); return;
      case 'Tw': gs.Tw = this.num(ops[ops.length - 1]); return;
      case 'Tz': gs.Th = this.num(ops[ops.length - 1]) / 100; return;
      case 'TL': gs.TL = this.num(ops[ops.length - 1]); return;
      case 'Tr': gs.Tr = this.num(ops[ops.length - 1]); return;
      case 'Ts': gs.Ts = this.num(ops[ops.length - 1]); return;
      case 'Tf': {
        const nm = ops[ops.length - 2];
        gs.fontSize = this.num(ops[ops.length - 1]);
        if (isName(nm)) gs.font = this.loadFont(resources, nm.v);
        return;
      }
      case 'Td': { const n = this.nums(ops, 2); if (n) this.td(n[0] as number, n[1] as number); return; }
      case 'TD': { const n = this.nums(ops, 2); if (n) { gs.TL = -(n[1] as number); this.td(n[0] as number, n[1] as number); } return; }
      case 'Tm': {
        const n = this.nums(ops, 6);
        if (n) {
          this.tm = n as unknown as Matrix;
          this.tlm = n as unknown as Matrix;
        }
        return;
      }
      case 'T*': this.td(0, -gs.TL); return;

      // text showing
      case 'Tj': this.showText([ops[ops.length - 1] as PdfObj], resources); return;
      case 'TJ': { const a = ops[ops.length - 1]; if (Array.isArray(a)) this.showText(a, resources); return; }
      case "'": this.td(0, -gs.TL); this.showText([ops[ops.length - 1] as PdfObj], resources); return;
      case '"': {
        gs.Tw = this.num(ops[ops.length - 3]);
        gs.Tc = this.num(ops[ops.length - 2]);
        this.td(0, -gs.TL);
        this.showText([ops[ops.length - 1] as PdfObj], resources);
        return;
      }

      // xobjects
      case 'Do': {
        const nm = ops[ops.length - 1];
        if (isName(nm)) this.doXObject(resources, nm.v, depth);
        return;
      }

      // marked content
      case 'BMC': {
        const tag = ops[ops.length - 1];
        const name = isName(tag) ? tag.v : '';
        this.marked.push({
          tag: name,
          hidden: false,
          ...(name === 'Artifact' ? { isArtifact: true } : {}),
        });
        return;
      }
      case 'BDC': {
        const tag = ops[ops.length - 2];
        const props = ops[ops.length - 1] as PdfObj;
        this.beginMarked(isName(tag) ? tag.v : '', props, resources);
        return;
      }
      case 'EMC': this.marked.pop(); return;
      default:
        return;
    }
  }

  private beginMarked(tag: string, props: PdfObj, resources: PdfDict | undefined): void {
    const reader = this.shared.reader;
    let raw: PdfObj | undefined = props;
    if (isName(props)) raw = this.resource(resources, 'Properties', props.v);
    const dict = reader.dict(raw);
    let mcid: number | undefined;
    let actualText: string | undefined;
    let altText: string | undefined;
    if (dict !== undefined) {
      const m = reader.num(dict.m.get('MCID'));
      if (m !== undefined) {
        mcid = Math.trunc(m);
        this.out.mcids.add(mcid);
      }
      const at = reader.str(dict.m.get('ActualText'));
      if (at !== undefined) actualText = decodePdfTextString(at);
      const alt = reader.str(dict.m.get('Alt'));
      if (alt !== undefined) altText = decodePdfTextString(alt);
    }
    if (tag === 'OC') {
      const r = this.shared.ocg.evaluate(raw);
      this.marked.push({ tag, hidden: !r.visible, ...(r.id !== undefined ? { ocId: r.id } : {}) });
      return;
    }
    this.marked.push({
      tag,
      hidden: false,
      ...(mcid !== undefined ? { mcid } : {}),
      ...(tag === 'Artifact' ? { isArtifact: true } : {}),
      ...(actualText !== undefined ? { actualText } : {}),
      ...(altText !== undefined ? { altText } : {}),
    });
  }

  private applyExtGState(d: PdfDict | undefined): void {
    if (d === undefined) return;
    const r = this.shared.reader;
    const gs = this.gs;
    const lw = r.num(d.m.get('LW'));
    if (lw !== undefined) gs.lineWidth = Math.max(0, lw);
    const lc = r.num(d.m.get('LC'));
    if (lc !== undefined) gs.cap = lc;
    const lj = r.num(d.m.get('LJ'));
    if (lj !== undefined) gs.join = lj;
    const ml = r.num(d.m.get('ML'));
    if (ml !== undefined) gs.miter = Math.max(1, ml);
    const dash = r.array(d.m.get('D'));
    if (dash !== undefined) {
      const arr = r.array(dash[0]);
      gs.dash = arr !== undefined ? arr.map((v) => r.num(v) ?? 0).filter((v) => v >= 0).slice(0, 16) : [];
      if (gs.dash.every((v) => v === 0)) gs.dash = [];
    }
    const ca = r.num(d.m.get('ca'));
    if (ca !== undefined) gs.ca = Math.min(1, Math.max(0, ca));
    const CA = r.num(d.m.get('CA'));
    if (CA !== undefined) gs.CA = Math.min(1, Math.max(0, CA));
    const bmRaw = r.resolve(d.m.get('BM') ?? null);
    const bm = isName(bmRaw) ? bmRaw.v : Array.isArray(bmRaw) ? r.name(bmRaw[0]) : undefined;
    if (bm !== undefined) {
      if (isValidBlendMode(bm)) gs.bm = bm;
      else if (bm === 'Compatible') gs.bm = 'Normal';
      else this.warnOnce('PDF_BLEND_MODE', `Unknown blend mode /${bm}; Normal used`);
    }
    const font = r.array(d.m.get('Font'));
    if (font !== undefined && font.length >= 2) {
      gs.font = this.cachedFont(font[0]);
      gs.fontSize = r.num(font[1]) ?? gs.fontSize;
    }
    const sm = r.resolve(d.m.get('SMask') ?? null);
    if (isDict(sm)) this.warnOnce('PDF_SMASK_UNSUPPORTED', 'Soft masks (SMask) are not rendered', 'info');
  }

  // ------------------------------------------------------------ paths

  private resetPath(): void {
    this.path = [];
    this.pathXs = [];
    this.pathYs = [];
    this.pathHasCurve = false;
    this.segs = 0;
  }

  private applyPendingClip(xs: readonly number[], ys: readonly number[], hasCurve: boolean, pathD: string): void {
    if (this.pendingClip === null) return;
    const rule = this.pendingClip;
    this.pendingClip = null;
    const rect = !hasCurve ? isAxisAlignedRect(xs, ys) : undefined;
    if (rect !== undefined) {
      this.gs.clipRect = intersectClipRect(this.gs.clipRect, rect);
      return;
    }
    if (pathD !== '') {
      this.gs.clipPathD = pathD;
      this.gs.clipRule = rule;
    }
  }

  private moveTo(x: number, y: number): void {
    const [dx, dy] = this.pt(x, y);
    this.path.push(`M${f(dx)} ${f(dy)}`);
    this.pathXs.push(dx);
    this.pathYs.push(dy);
    this.cx = x; this.cy = y; this.sx = x; this.sy = y;
    this.segs += 1;
  }
  private lineTo(x: number, y: number): void {
    if (this.path.length === 0) { this.moveTo(x, y); return; }
    const [dx, dy] = this.pt(x, y);
    this.path.push(`L${f(dx)} ${f(dy)}`);
    this.pathXs.push(dx);
    this.pathYs.push(dy);
    this.cx = x; this.cy = y;
    this.segs += 1;
  }
  private curveTo(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
    if (this.path.length === 0) this.moveTo(x1, y1);
    const [a, b] = this.pt(x1, y1);
    const [c, d] = this.pt(x2, y2);
    const [e, g] = this.pt(x3, y3);
    this.path.push(`C${f(a)} ${f(b)} ${f(c)} ${f(d)} ${f(e)} ${f(g)}`);
    this.pathXs.push(a, c, e);
    this.pathYs.push(b, d, g);
    this.pathHasCurve = true;
    this.cx = x3; this.cy = y3;
    this.segs += 1;
  }
  private closePath(): void {
    if (this.path.length === 0) return;
    this.path.push('Z');
    this.cx = this.sx; this.cy = this.sy;
  }

  private paintShading(resources: PdfDict | undefined, name: string): void {
    const reader = this.shared.reader;
    const raw = this.resource(resources, 'Shading', name);
    const shading = resolveShadingDict(reader, raw);
    if (shading === undefined) {
      reader.diag.warn('PDF_SHADING_MISSING', 'pdf', `Shading /${name} is missing from resources`);
      return;
    }
    const g = this.gs;
    const cs = shadingColorSpace(reader, shading, (n) => this.resource(resources, 'ColorSpace', n));
    const mapPoint = (x: number, y: number): readonly [number, number] => this.pt(x, y);
    const mapRadius = (x: number, y: number, r: number): number => transformShadingRadius(g.ctm, x, y, r);
    const useBg = shadingUsesBackground(false);
    const st = reader.num(shading.m.get('ShadingType'));
    let fillGradient: PdfLinearGradient | undefined;
    let fillRadialGradient: PdfRadialGradient | undefined;
    if (st === 2) {
      const coords = reader.numbers(shading.m.get('Coords'));
      if (coords.length < 4) return;
      const [x0, y0, x1, y1] = coords as [number, number, number, number];
      const p0 = mapPoint(x0, y0);
      const p1 = mapPoint(x1, y1);
      const sampled = sampleAxialShadingType2(reader, shading, cs, p0[0], p0[1], p1[0], p1[1], useBg);
      if (sampled === undefined) return;
      fillGradient = sampled.gradient;
    } else if (st === 3) {
      const sampled = sampleRadialShadingType3(reader, shading, cs, mapPoint, mapRadius, useBg);
      if (sampled === undefined) return;
      fillRadialGradient = sampled.gradient;
    } else if (st === 1) {
      const shMatArr = reader.numbers(shading.m.get('Matrix'));
      const shMat: Matrix = shMatArr.length === 6 ? (shMatArr as unknown as Matrix) : [1, 0, 0, 1, 0, 0];
      const paintMatrix = multiplyMatrix(g.ctm, shMat);
      const box: ClipRect = g.clipRect ?? { x0: 0, y0: 0, x1: this.pageWidthPt, y1: this.pageHeightPt };
      if (box.x1 <= box.x0 + 1e-4 || box.y1 <= box.y0 + 1e-4) return;
      this.pushFunctionShadingImage(shading, paintMatrix, [box.x0, box.y0, box.x1, box.y1], resources, g.clipPathD, g.clipRule);
      return;
    } else {
      this.warnOnce('PDF_SHADING_UNSUPPORTED', 'Shading types other than axial (Type 2) and radial (Type 3) are not rendered', 'info');
      return;
    }
    const clip = g.clipRect ?? { x0: 0, y0: 0, x1: this.pageWidthPt, y1: this.pageHeightPt };
    if (clip.x1 <= clip.x0 + 1e-4 || clip.y1 <= clip.y0 + 1e-4) return;
    let d: string;
    if (g.clipPathD !== undefined && g.clipPathD !== '') {
      d = g.clipPathD;
    } else {
      d = `M${f(clip.x0)} ${f(clip.y0)}L${f(clip.x1)} ${f(clip.y0)}L${f(clip.x1)} ${f(clip.y1)}L${f(clip.x0)} ${f(clip.y1)}Z`;
    }
    const oc = this.currentOc();
    const op: PdfPathOp & { _z?: number } = {
      d,
      ...(fillGradient !== undefined ? { fillGradient } : {}),
      ...(fillRadialGradient !== undefined ? { fillRadialGradient } : {}),
      fillRule: g.clipRule ?? 'nonzero',
      ...(g.ca < 1 ? { fillOpacity: g.ca } : {}),
      ...(g.bm !== 'Normal' ? { blendMode: g.bm } : {}),
      ...(oc.id !== undefined ? { ocgId: oc.id } : {}),
      ...this.clipAttrs(g),
      _z: this.paintSeq++,
    };
    if (this.out.paths.length >= MAX_PATHS) {
      this.warnOnce('PDF_PATH_LIMIT', 'Path count limit reached; further paths ignored');
      return;
    }
    this.out.paths.push(op);
  }

  private paint(
    fill: boolean,
    stroke: boolean,
    evenOdd: boolean,
    _clip: boolean,
    resources?: PdfDict,
    depth = 0,
  ): void {
    let d = this.path.join('');
    const segs = this.segs;
    const xs = this.pathXs;
    const ys = this.pathYs;
    const hasCurve = this.pathHasCurve;
    const clip = this.gs.clipRect;
    this.resetPath();
    try {
      if (d === '' || segs > MAX_PATH_SEGMENTS) return;
      if (this.out.paths.length >= MAX_PATHS) {
        this.warnOnce('PDF_PATH_LIMIT', 'Path count limit reached; further paths ignored');
        return;
      }
      const g = this.gs;
      const scale = Math.sqrt(det(g.ctm));
      let pathClipRect: readonly [number, number, number, number] | undefined;
      let effFill = fill;
      if (clip !== undefined && xs.length > 0) {
        if (clip.x1 <= clip.x0 + 1e-4 || clip.y1 <= clip.y0 + 1e-4) {
          return;
        }
        const pad = stroke ? (g.lineWidth * scale) / 2 : 0;
        const minX = Math.min(...xs) - pad;
        const maxX = Math.max(...xs) + pad;
        const minY = Math.min(...ys) - pad;
        const maxY = Math.max(...ys) + pad;
        if (maxX < clip.x0 - 1e-3 || minX > clip.x1 + 1e-3 || maxY < clip.y0 - 1e-3 || minY > clip.y1 + 1e-3) {
          return;
        }
        let axisAlignedFillClamped = false;
        if (!hasCurve && fill && !stroke && g.fillPattern === undefined) {
          const rect = isAxisAlignedRect(xs, ys);
          if (rect !== undefined) {
            axisAlignedFillClamped = true;
            const cx0 = Math.max(rect.x0, clip.x0);
            const cy0 = Math.max(rect.y0, clip.y0);
            const cx1 = Math.min(rect.x1, clip.x1);
            const cy1 = Math.min(rect.y1, clip.y1);
            if (cx1 <= cx0 + 1e-4 || cy1 <= cy0 + 1e-4) return;
            if (cx0 !== rect.x0 || cy0 !== rect.y0 || cx1 !== rect.x1 || cy1 !== rect.y1) {
              d = `M${f(cx0)} ${f(cy0)}L${f(cx1)} ${f(cy0)}L${f(cx1)} ${f(cy1)}L${f(cx0)} ${f(cy1)}Z`;
            }
          }
        }
        if (
          !axisAlignedFillClamped
          && g.clipPathD === undefined
          && (minX < clip.x0 - 1e-3 || maxX > clip.x1 + 1e-3 || minY < clip.y0 - 1e-3 || maxY > clip.y1 + 1e-3)
        ) {
          pathClipRect = [r3(clip.x0), r3(clip.y0), r3(clip.x1), r3(clip.y1)];
        }
      }
      const inheritedClip = this.clipAttrs(g);
      if (g.clipPathD !== undefined && inheritedClip.clipPathD !== undefined) {
        pathClipRect = undefined;
      }
      if (fill && g.patternShadingType1 !== undefined && xs.length > 0 && ys.length > 0) {
        const pathBox: ClipRect = {
          x0: Math.min(...xs),
          y0: Math.min(...ys),
          x1: Math.max(...xs),
          y1: Math.max(...ys),
        };
        const effBox = clip !== undefined ? intersectClipRect(clip, pathBox) : pathBox;
        const mesh = g.patternShadingType1;
        delete g.patternShadingType1;
        this.pushFunctionShadingImage(mesh.shading, mesh.paintMatrix, [effBox.x0, effBox.y0, effBox.x1, effBox.y1], resources, g.clipPathD, g.clipRule, d, evenOdd ? 'evenodd' : 'nonzero');
        if (!stroke) return;
        effFill = false;
      }
      if (fill && g.patternShadingType3Raster !== undefined && xs.length > 0 && ys.length > 0) {
        const pathBox: ClipRect = {
          x0: Math.min(...xs),
          y0: Math.min(...ys),
          x1: Math.max(...xs),
          y1: Math.max(...ys),
        };
        const effBox = clip !== undefined ? intersectClipRect(clip, pathBox) : pathBox;
        const mesh = g.patternShadingType3Raster;
        delete g.patternShadingType3Raster;
        const reader = this.shared.reader;
        const cs = shadingColorSpace(reader, mesh.shading, (n) => this.resource(resources, 'ColorSpace', n));
        const m = mesh.paintMatrix;
        const mapPoint = (x: number, y: number): readonly [number, number] => [
          m[0] * x + m[2] * y + m[4],
          m[1] * x + m[3] * y + m[5],
        ];
        const mapRadius = (x: number, y: number, r: number): number => transformShadingRadius(m, x, y, r);
        const sampled = sampleRadialShadingType3(reader, mesh.shading, cs, mapPoint, mapRadius, mesh.useBackground);
        if (sampled !== undefined) {
          const compat: PdfPathOp & { _z?: number } = {
            d,
            fillRadialGradient: sampled.gradient,
            fillRule: evenOdd ? 'evenodd' : 'nonzero',
            _z: this.paintSeq++,
          };
          this.out.paths.push(compat);
        }
        this.pushRadialShadingImage(
          mesh.shading,
          mesh.paintMatrix,
          mesh.useBackground,
          [effBox.x0, effBox.y0, effBox.x1, effBox.y1],
          resources,
          g.clipPathD,
          g.clipRule,
          d,
          evenOdd ? 'evenodd' : 'nonzero',
        );
        delete g.fillRadialGradient;
        if (!stroke) return;
        effFill = false;
      }
      if (fill && g.fillPattern !== undefined && xs.length > 0 && ys.length > 0) {
        const pathBox: ClipRect = {
          x0: Math.min(...xs),
          y0: Math.min(...ys),
          x1: Math.max(...xs),
          y1: Math.max(...ys),
        };
        const effBox = clip !== undefined ? intersectClipRect(clip, pathBox) : pathBox;
        if (this.paintPatternTiles(g.fillPattern, effBox, resources, depth)) {
          if (!stroke) return;
          effFill = false;
        }
      }
      const oc = this.currentOc();
      const op: PdfPathOp & { _z?: number } = {
        d,
        ...(effFill
          ? {
              ...(g.fillGradient !== undefined ? { fillGradient: g.fillGradient } : {}),
              ...(g.fillRadialGradient !== undefined ? { fillRadialGradient: g.fillRadialGradient } : {}),
              ...((g.fillGradient === undefined && g.fillRadialGradient === undefined) ? { fill: g.fill } : {}),
              fillRule: evenOdd ? 'evenodd' as const : 'nonzero' as const,
            }
          : {}),
        ...(stroke
          ? {
              stroke: g.stroke,
              strokeWidthPt: Math.round(g.lineWidth * scale * 1000) / 1000,
              lineCap: lineCapName(g.cap),
              lineJoin: lineJoinName(g.join),
              miterLimit: g.miter,
              ...(g.dash.length > 0 ? { dashArray: g.dash.map((v) => Math.round(v * scale * 1000) / 1000) } : {}),
            }
          : {}),
        ...(effFill && g.ca < 1 ? { fillOpacity: g.ca } : {}),
        ...(stroke && g.CA < 1 ? { strokeOpacity: g.CA } : {}),
        ...(g.bm !== 'Normal' ? { blendMode: g.bm } : {}),
        ...(oc.id !== undefined ? { ocgId: oc.id } : {}),
        ...(pathClipRect !== undefined ? { clipRect: pathClipRect } : (this.patternTileDepth === 0 && inheritedClip.clipRect !== undefined ? { clipRect: inheritedClip.clipRect } : {})),
        ...(this.patternTileDepth === 0 && inheritedClip.clipPathD !== undefined ? { clipPathD: inheritedClip.clipPathD, clipRule: inheritedClip.clipRule } : {}),
        ...(this.patternTileDepth === 0 && inheritedClip.clipText !== undefined ? { clipText: inheritedClip.clipText } : {}),
        _z: this.paintSeq++,
      };
      this.out.paths.push(op);
    } finally {
      this.applyPendingClip(xs, ys, hasCurve, d);
    }
  }

  /** Executes a PatternType 1 tiling pattern across the filled path bounding box (ISO 32000-1 §8.7.3). */
  private paintPatternTiles(
    pattern: PatternPaint,
    effBox: ClipRect,
    parentResources: PdfDict | undefined,
    depth: number,
  ): boolean {
    if (effBox.x1 <= effBox.x0 + 1e-4 || effBox.y1 <= effBox.y0 + 1e-4) return true;
    if (depth >= MAX_FORM_DEPTH || this.activePatterns.has(pattern.stream)) return false;
    const reader = this.shared.reader;
    const bbox = reader.numbers(pattern.stream.dict.m.get('BBox'));
    if (bbox.length < 4) return false;
    const [bx0, by0, bx1, by1] = bbox as [number, number, number, number];
    const patMatArr = reader.numbers(pattern.stream.dict.m.get('Matrix'));
    const patMat: Matrix = patMatArr.length === 6 ? (patMatArr as unknown as Matrix) : [1, 0, 0, 1, 0, 0];
    // ISO 32000-1 §8.7.2: pattern matrix maps pattern space to the parent content stream's default user space.
    const baseCtm = multiplyMatrix(patMat, this.patternBaseCtm);
    const inv = invertMatrix(baseCtm);
    if (inv === undefined) return false;
    const corners = [
      [effBox.x0, effBox.y0],
      [effBox.x1, effBox.y0],
      [effBox.x0, effBox.y1],
      [effBox.x1, effBox.y1],
    ] as const;
    const pxs = corners.map(([x, y]) => inv[0] * x + inv[2] * y + inv[4]);
    const pys = corners.map(([x, y]) => inv[1] * x + inv[3] * y + inv[5]);
    const pMinX = Math.min(...pxs);
    const pMaxX = Math.max(...pxs);
    const pMinY = Math.min(...pys);
    const pMaxY = Math.max(...pys);
    const xStep = Math.abs(reader.num(pattern.stream.dict.m.get('XStep')) ?? 0);
    const yStep = Math.abs(reader.num(pattern.stream.dict.m.get('YStep')) ?? 0);
    const ix0 = xStep > 1e-4 ? Math.floor((pMinX - Math.max(bx0, bx1)) / xStep) : 0;
    const ix1 = xStep > 1e-4 ? Math.floor((pMaxX - Math.min(bx0, bx1)) / xStep) : 0;
    const iy0 = yStep > 1e-4 ? Math.floor((pMinY - Math.max(by0, by1)) / yStep) : 0;
    const iy1 = yStep > 1e-4 ? Math.floor((pMaxY - Math.min(by0, by1)) / yStep) : 0;
    const tileCount = (ix1 - ix0 + 1) * (iy1 - iy0 + 1);
    if (tileCount <= 0 || tileCount > 256) return false;

    const paintType = reader.num(pattern.stream.dict.m.get('PaintType')) ?? 1;
    let uncoloredHex: string | undefined;
    if (paintType === 2 && pattern.uncoloredComps !== undefined) {
      const c = pattern.uncoloredComps;
      const cs = c.length === 1 ? GRAY : c.length === 4 ? CMYK : RGB;
      uncoloredHex = rgbToHex(cs.toRgb(c));
    }
    const patRes = reader.dict(pattern.stream.dict.m.get('Resources')) ?? parentResources;
    const patData = reader.decoded(pattern.stream);
    const savedGs = clone(this.gs);
    const savedStack = this.stack;
    const savedTm = this.tm;
    const savedTlm = this.tlm;
    const savedMarked = this.marked.length;
    const savedBase = this.patternBaseCtm;
    this.activePatterns.add(pattern.stream);
    this.patternTileDepth += 1;
    try {
      for (let iy = iy0; iy <= iy1; iy += 1) {
        for (let ix = ix0; ix <= ix1; ix += 1) {
          const tileCtm = multiplyMatrix([1, 0, 0, 1, ix * xStep, iy * yStep], baseCtm);
          const tc = (
            [
              [bx0, by0],
              [bx1, by0],
              [bx0, by1],
              [bx1, by1],
            ] as const
          ).map(([x, y]) => [tileCtm[0] * x + tileCtm[2] * y + tileCtm[4], tileCtm[1] * x + tileCtm[3] * y + tileCtm[5]] as const);
          const txs = tc.map((p) => p[0]);
          const tys = tc.map((p) => p[1]);
          const tileBox: ClipRect = {
            x0: Math.min(...txs),
            y0: Math.min(...tys),
            x1: Math.max(...txs),
            y1: Math.max(...tys),
          };
          const clip = intersectClipRect(effBox, tileBox);
          if (clip.x1 <= clip.x0 + 1e-4 || clip.y1 <= clip.y0 + 1e-4) continue;
          this.stack = [];
          this.tm = [1, 0, 0, 1, 0, 0];
          this.tlm = [1, 0, 0, 1, 0, 0];
          this.gs = initialState(tileCtm);
          this.gs.clipRect = clip;
          this.gs.ca = savedGs.ca;
          this.gs.CA = savedGs.CA;
          this.gs.bm = savedGs.bm;
          if (uncoloredHex !== undefined) {
            this.gs.fill = uncoloredHex;
            this.gs.stroke = uncoloredHex;
          }
          this.patternBaseCtm = tileCtm;
          this.run(patData, patRes, depth + 1);
        }
      }
      return true;
    } finally {
      this.patternTileDepth -= 1;
      this.activePatterns.delete(pattern.stream);
      this.gs = savedGs;
      this.stack = savedStack;
      this.tm = savedTm;
      this.tlm = savedTlm;
      this.marked.length = savedMarked;
      this.patternBaseCtm = savedBase;
    }
  }

  // ------------------------------------------------------------ text

  private td(tx: number, ty: number): void {
    this.tlm = multiplyMatrix([1, 0, 0, 1, tx, ty], this.tlm);
    this.tm = this.tlm;
  }

  private cachedFont(raw: PdfObj | undefined): PdfFont {
    const reader = this.shared.reader;
    const key = reader.dict(raw);
    if (key === undefined) return fallbackFont();
    const hit = this.shared.fontCache.get(key);
    if (hit !== undefined) return hit;
    const font = resolveFont(reader, raw, this.shared.assets);
    this.shared.fontCache.set(key, font);
    this.shared.fonts.set(font.baseFont, {
      family: font.family,
      embedded: font.embedded,
      metrics: font.metrics,
      ...(font.embeddedAssetId !== undefined ? { embeddedAssetId: font.embeddedAssetId } : {}),
    });
    return font;
  }

  private loadFont(resources: PdfDict | undefined, nm: string): PdfFont {
    const raw = this.resource(resources, 'Font', nm);
    if (raw === undefined || this.shared.reader.dict(raw) === undefined) {
      this.shared.reader.diag.warn('PDF_FONT_MISSING', 'pdf', 'Text selects a font that is missing from the resource dictionary; a fallback font is used');
      return fallbackFont();
    }
    return this.cachedFont(raw);
  }

  private paintType3Glyph(code: number, font: PdfFont, resources: PdfDict | undefined): number {
    const t3 = font.type3;
    if (t3 === undefined) return font.spaceWidth;
    const procName = t3.procName(code);
    if (procName === undefined) return font.spaceWidth;
    const proc = t3.procStream(procName);
    if (proc === undefined) return font.spaceWidth;
    const reader = this.shared.reader;
    const savedGs = clone(this.gs);
    const savedStack = this.stack;
    const savedTm = this.tm;
    const savedTlm = this.tlm;
    const savedMarked = this.marked.length;
    const fm = t3.fontMatrix;
    const glyphCtm = multiplyMatrix(this.gs.ctm, multiplyMatrix(this.tm, fm));
    this.stack = [];
    this.gs = clone(this.gs);
    this.gs.ctm = glyphCtm;
    const patRes = t3.resources ?? resources;
    try {
      this.run(reader.decoded(proc), patRes, 0);
    } finally {
      this.gs = savedGs;
      this.stack = savedStack;
      this.tm = savedTm;
      this.tlm = savedTlm;
      this.marked.length = savedMarked;
    }
    const widths = t3.widths;
    if (widths !== undefined && code >= t3.firstChar && code - t3.firstChar < widths.length) {
      return (widths[code - t3.firstChar] as number) * t3.widthScale;
    }
    return font.spaceWidth;
  }

  private showText(items: readonly PdfObj[], resources: PdfDict | undefined): void {
    const g = this.gs;
    let start = multiplyMatrix(this.tm, g.ctm);
    let text = '';
    let adv = 0; // text-space advance accumulated for the span
    let trackEm = 0;
    let type3Painted = false;
    // ISO 32000-1 §9.3.3 (`Tw`) / §9.4.3 (`TJ`) justified-line word spacing: ASCII spaces in `text`, and the summed
    // text-space advance they occupy beyond the font's nominal space width (so `pushSpan` can emit one CSS word-spacing).
    const spaces: SpaceStats = { count: 0, delta: 0, glyphAdv: 0, tjSpaceAdv: 0 };
    let lastGlyphItemIdx = -1;
    for (let idx = items.length - 1; idx >= 0; idx -= 1) {
      const item = items[idx] as PdfObj;
      if (typeof item === 'object' && item !== null && !Array.isArray(item) && item.t === 'str' && item.b.length > 0) {
        lastGlyphItemIdx = idx;
        break;
      }
    }
    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx] as PdfObj;
      if (typeof item === 'number') {
        const shift = (-item / 1000) * g.fontSize * g.Th;
        // ISO 32000-1 §9.4.3: numeric TJ adjustments before the first glyph or after the last glyph
        // only advance the text matrix (`Tm`) without altering the span's visual `widthPt` or `wordSpacingPt`.
        if (text === '' || idx > lastGlyphItemIdx) {
          this.tm = multiplyMatrix([1, 0, 0, 1, shift, 0], this.tm);
          if (text === '') start = multiplyMatrix(this.tm, g.ctm);
          continue;
        }
        // Four regimes relative to the font's space width (pdf.layout.tjAdjustmentRegimes): kerning and tracking keep
        // glyphs in one word, word-space inserts a space, and a tabular jump starts a new, separately positioned span.
        let regime = classifyTjAdjustment(item, g.font.spaceWidth);
        // Letter-spaced (tracked) headings such as `[(O)-200(R)-200(I)-200(G)]` repeat one adjustment between single glyphs;
        // that is tracking, not word spacing, even though the magnitude falls in the word-space band.
        if (regime === 'wordSpace' && isTrackedCapitalGap(g.font, items, idx)) regime = 'tracking';
        if (regime === 'tracking' || regime === 'tabularJump') {
          if (regime === 'tracking') trackEm = Math.max(trackEm, -item / 1000);
          // Split tracked runs (pdf.docfmt.trackedTjLetterSpacingVsScaleX) so each glyph is placed at its exact
          // PDF xPt without inflating widthPt (which would otherwise trigger horizontal scaleX distortion), while
          // keeping trackEm on the split spans so textBlocks.ts still joins them into one word.
          this.pushSpan(start, text, adv, trackEm, spaces);
          text = '';
          adv = 0;
          resetSpaces(spaces);
          if (regime === 'tabularJump') trackEm = 0;
          this.tm = multiplyMatrix([1, 0, 0, 1, shift, 0], this.tm);
          start = multiplyMatrix(this.tm, g.ctm);
          continue;
        }
        if (regime === 'wordSpace') {
          // The gap replaces one nominal space: its excess over `spaceWidth` is this line's justification stretch.
          const delta = shift - (g.font.spaceWidth / 1000) * g.fontSize * g.Th;
          if (!text.endsWith(' ')) {
            // A pdfTeX-style line repeats one (±1 rounding) space per line; a space that deviates by more than
            // SPACE_SPLIT_PT from the span's mean (e.g. a wide sentence-end gap) starts its own span instead of
            // skewing the shared word-spacing of its neighbours.
            if (spaces.count > 0 && Math.abs(delta - spaces.delta / spaces.count) * Math.hypot(start[0], start[1]) > SPACE_SPLIT_PT) {
              this.pushSpan(start, text, adv, trackEm, spaces);
              text = '';
              adv = 0;
              resetSpaces(spaces);
              this.tm = multiplyMatrix([1, 0, 0, 1, shift, 0], this.tm);
              start = multiplyMatrix(this.tm, g.ctm);
              continue;
            }
            text += ' ';
            spaces.count += 1;
            spaces.tjSpaceAdv += (g.font.spaceWidth / 1000) * g.fontSize * g.Th;
          }
          spaces.delta += delta;
        }
        adv += shift;
        this.tm = multiplyMatrix([1, 0, 0, 1, shift, 0], this.tm);
        continue;
      }
      if (typeof item !== 'object' || item === null || Array.isArray(item) || item.t !== 'str') continue;
      if (g.font.type3 !== undefined) {
        const pathsBefore = this.out.paths.length;
        const imagesBefore = this.out.images.length;
        const decoded = g.font.decode(item.b);
        for (const glyph of decoded) text += glyph.text;
        for (let bi = 0; bi < item.b.length; bi += 1) {
          const code = item.b[bi] as number;
          const w = this.paintType3Glyph(code, g.font, resources);
          const tx = ((w / 1000) * g.fontSize + g.Tc) * g.Th;
          adv += tx;
          const advance = g.font.vertical
            ? ([1, 0, 0, 1, 0, -tx] as const)
            : ([1, 0, 0, 1, tx, 0] as const);
          this.tm = multiplyMatrix(advance, this.tm);
        }
        if (this.out.paths.length > pathsBefore || this.out.images.length > imagesBefore) {
          type3Painted = true;
        }
        continue;
      }
      for (const glyph of g.font.decode(item.b)) {
        text += glyph.text;
        const tx = ((glyph.width / 1000) * g.fontSize + g.Tc + (glyph.isSpace ? g.Tw : 0)) * g.Th;
        const ty = glyph.verticalAdvance !== undefined
          ? ((glyph.verticalAdvance / 1000) * g.fontSize) * g.Th
          : g.font.vertical
            ? tx
            : 0;
        spaces.glyphAdv += (glyph.width / 1000) * g.fontSize * g.Th;
        if (glyph.isSpace && glyph.text === ' ') {
          spaces.count += 1;
          spaces.delta += (((glyph.width - g.font.spaceWidth) / 1000) * g.fontSize + g.Tw) * g.Th;
        }
        adv += g.font.vertical ? ty : tx;
        const advance = g.font.vertical
          ? ([1, 0, 0, 1, tx, -ty] as const)
          : ([1, 0, 0, 1, tx, 0] as const);
        this.tm = multiplyMatrix(advance, this.tm);
      }
    }
    this.pushSpan(start, text, adv, trackEm, spaces, type3Painted);
  }

  private addTextClipBounds(start: Matrix, adv: number): void {
    const g = this.gs;
    const x = start[2] * g.Ts + start[4];
    const y = start[3] * g.Ts + start[5];
    const sy = Math.hypot(start[2], start[3]);
    const sx = Math.hypot(start[0], start[1]);
    const size = g.fontSize * sy;
    const width = Math.abs(adv) * sx;
    const ascent = size * 0.88;
    const descent = size * 0.12;
    const x0 = Math.min(x, x + width);
    const x1 = Math.max(x, x + width);
    const y0 = y - ascent;
    const y1 = y + descent;
    const rect: ClipRect = { x0, y0, x1, y1 };
    this.gs.clipRect = intersectClipRect(this.gs.clipRect, rect);
  }

  private pushSpan(start: Matrix, text: string, adv: number, trackEm: number, spaces: SpaceStats, forceInvisible = false): void {
    const g = this.gs;
    if (g.Tr === 7) {
      if (text.trim() === '') return;
      const x = start[2] * g.Ts + start[4];
      const y = start[3] * g.Ts + start[5];
      const sy = Math.hypot(start[2], start[3]);
      const sx = Math.hypot(start[0], start[1]);
      const size = g.fontSize * sy;
      let horizontalScale: number | undefined;
      if (sy > 0) {
        const hs = (sx / sy) * g.Th;
        if (Number.isFinite(hs)) {
          const clamped = Math.min(4, Math.max(0.25, hs));
          if (Math.abs(clamped - 1) > 0.005) horizontalScale = Math.round(clamped * 10000) / 10000;
        }
      }
      const clipEntry: ClipTextState = {
        text,
        xPt: Math.round(x * 1000) / 1000,
        yPt: Math.round(y * 1000) / 1000,
        fontSizePt: Math.round(size * 1000) / 1000,
        fontFamily: g.font.family,
        ...(g.font.bold ? { bold: true } : {}),
        ...(g.font.italic ? { italic: true } : {}),
        ...(horizontalScale !== undefined ? { horizontalScale } : {}),
      };
      if (this.textClipBlock === undefined) this.textClipBlock = clipEntry;
      else {
        this.textClipBlock = {
          ...this.textClipBlock,
          text: `${this.textClipBlock.text}${text}`,
        };
      }
      return;
    }
    if (text.trim() === '' || this.out.spans.length >= MAX_SPANS) {
      if (this.out.spans.length >= MAX_SPANS) this.warnOnce('PDF_SPAN_LIMIT', 'Text span limit reached; further text ignored');
      return;
    }
    const x = start[2] * g.Ts + start[4];
    const y = start[3] * g.Ts + start[5];
    const sy = Math.hypot(start[2], start[3]);
    const sx = Math.hypot(start[0], start[1]);
    const size = g.fontSize * sy;
    const width = Math.abs(adv) * sx;
    let horizontalScale: number | undefined;
    if (sy > 0) {
      const hs = (sx / sy) * g.Th;
      if (Number.isFinite(hs)) {
        const clamped = Math.min(4, Math.max(0.25, hs));
        if (Math.abs(clamped - 1) > 0.005) horizontalScale = Math.round(clamped * 10000) / 10000;
      }
    }
    let wordSpacingPt: number | undefined;
    if (spaces.count > 0) {
      const extra = adv - spaces.glyphAdv - spaces.tjSpaceAdv;
      // Never compress a space beyond 0.14em so intra-word kerns on short lines cannot collapse inter-word gaps.
      const ws = Math.min(size * 1.5, Math.max(-size * 0.14, (extra / spaces.count) * sx));
      if (Number.isFinite(ws) && Math.abs(ws) >= 0.05) wordSpacingPt = Math.round(ws * 1000) / 1000;
    }
    let rot = (Math.atan2(start[1], start[0]) * 180) / Math.PI;
    if (Math.abs(rot) < 0.01) rot = 0;
    const oc = this.currentOc();
    const mc = this.currentMcid();
    const invisible = forceInvisible || g.Tr === 3 || g.Tr === 7;
    const strokeOnly = g.Tr === 1 || g.Tr === 5;
    const fillAndStroke = g.Tr === 2 || g.Tr === 6;
    const span: PdfTextSpan = {
      text,
      xPt: Math.round(x * 1000) / 1000,
      yPt: Math.round(y * 1000) / 1000,
      fontSizePt: Math.round(size * 1000) / 1000,
      fontFamily: g.font.family,
      ...(g.font.bold || fillAndStroke ? { bold: true } : {}),
      ...(g.font.italic ? { italic: true } : {}),
      color: strokeOnly ? g.stroke : g.fill,
      widthPt: Math.round(width * 1000) / 1000,
      ...(invisible ? { opacity: 0 } : g.ca < 1 ? { opacity: g.ca } : {}),
      ...(rot !== 0 ? { rotationDeg: Math.round(rot * 100) / 100 } : {}),
      ...(horizontalScale !== undefined ? { horizontalScale } : {}),
      ...(wordSpacingPt !== undefined ? { wordSpacingPt } : {}),
      ...(oc.id !== undefined ? { ocgId: oc.id } : {}),
    };
    this.out.spans.push({
      span,
      hidden: oc.hidden,
      ...(trackEm >= 0.1 ? { trackEm } : {}),
      ...(mc.mcid !== undefined ? { mcid: mc.mcid } : {}),
      ...(mc.tag !== undefined ? { tag: mc.tag } : {}),
      ...(mc.isArtifact === true ? { isArtifact: true } : {}),
      ...(mc.actualText !== undefined ? { actualText: mc.actualText } : {}),
      ...(mc.altText !== undefined ? { altText: mc.altText } : {}),
    });
  }

  // ------------------------------------------------------------ xobjects

  private doXObject(resources: PdfDict | undefined, nm: string, depth: number): void {
    const reader = this.shared.reader;
    const raw = this.resource(resources, 'XObject', nm);
    const obj = reader.resolve(raw ?? null);
    if (!isStream(obj)) {
      reader.diag.warn('PDF_XOBJECT_MISSING', 'pdf', 'Do operator names an XObject that is missing from the resource dictionary');
      return;
    }
    const sub = reader.name(obj.dict.m.get('Subtype'));
    const num = isRef(raw ?? null) ? (raw as { n: number }).n : undefined;
    let pushedOc = false;
    if (obj.dict.m.has('OC')) {
      const r = this.shared.ocg.evaluate(obj.dict.m.get('OC'));
      this.marked.push({ tag: 'OC', hidden: !r.visible, ...(r.id !== undefined ? { ocId: r.id } : {}) });
      pushedOc = true;
    }
    try {
      if (sub === 'Image') this.placeImage(obj, num, resources);
      else if (sub === 'Form') this.runForm(obj, num, resources, depth);
    } finally {
      if (pushedOc) this.marked.pop();
    }
  }

  private runForm(form: PdfStream, num: number | undefined, parentResources: PdfDict | undefined, depth: number): void {
    const reader = this.shared.reader;
    if (depth >= MAX_FORM_DEPTH) {
      this.warnOnce('PDF_FORM_DEPTH', 'Form XObject nesting exceeds the depth limit of 16; content ignored');
      return;
    }
    if (num !== undefined) {
      if (this.activeForms.has(num)) {
        this.warnOnce('PDF_FORM_CYCLE', 'Form XObject recursion detected; content ignored');
        return;
      }
      this.activeForms.add(num);
    }
    const savedGs = clone(this.gs);
    const savedStack = this.stack;
    const savedTm = this.tm;
    const savedTlm = this.tlm;
    const savedMarked = this.marked.length;
    const savedBase = this.patternBaseCtm;
    this.stack = [];
    const matrix = reader.numbers(form.dict.m.get('Matrix'));
    if (matrix.length === 6) this.gs.ctm = multiplyMatrix(matrix as unknown as Matrix, this.gs.ctm);
    this.patternBaseCtm = this.gs.ctm;
    const bbox = reader.numbers(form.dict.m.get('BBox'));
    if (bbox.length === 4) {
      const [bx0, by0, bx1, by1] = bbox as [number, number, number, number];
      const corners = [this.pt(bx0, by0), this.pt(bx1, by0), this.pt(bx0, by1), this.pt(bx1, by1)];
      const bxs = corners.map((c) => c[0]);
      const bys = corners.map((c) => c[1]);
      this.gs.clipRect = intersectClipRect(this.gs.clipRect, {
        x0: Math.min(...bxs),
        y0: Math.min(...bys),
        x1: Math.max(...bxs),
        y1: Math.max(...bys),
      });
    }
    const formRes = reader.dict(form.dict.m.get('Resources'));
    const savedResourceStack = this.resourceStack.length;
    if (parentResources !== undefined) this.resourceStack.push(parentResources);
    if (formRes !== undefined) this.resourceStack.push(formRes);
    try {
      this.run(reader.decoded(form), undefined, depth + 1);
    } finally {
      this.resourceStack.length = savedResourceStack;
      this.gs = savedGs;
      this.stack = savedStack;
      this.tm = savedTm;
      this.tlm = savedTlm;
      this.marked.length = savedMarked;
      this.patternBaseCtm = savedBase;
      if (num !== undefined) this.activeForms.delete(num);
    }
  }

  private pushRadialShadingImage(
    shading: PdfDict,
    paintMatrix: Matrix,
    useBackground: boolean,
    bbox: readonly [number, number, number, number],
    resources: PdfDict | undefined,
    clipPathD?: string,
    clipRule?: 'nonzero' | 'evenodd',
    pathD?: string,
    pathRule: 'nonzero' | 'evenodd' = 'nonzero',
  ): void {
    if (this.out.images.length >= MAX_IMAGES) return;
    const reader = this.shared.reader;
    const cs = shadingColorSpace(reader, shading, (n) => this.resource(resources, 'ColorSpace', n));
    const raster = rasterizeRadialShadingType3(reader, shading, cs, paintMatrix, bbox, useBackground);
    if (raster === undefined) return;
    const id = `pdf-rad-${Object.keys(this.shared.assets).length}`;
    this.shared.assets[id] = {
      id,
      mimeType: 'image/png',
      bytes: raster.pngBytes,
      fileName: `${id}.png`,
    };
    const [bx0, by0, bx1, by1] = bbox;
    const g = this.gs;
    const oc = this.currentOc();
    const inherited = this.clipAttrs(g);
    const imgPlacement: PdfImagePlacement & { _z?: number } = {
      assetId: id,
      xPt: Math.round(bx0 * 1000) / 1000,
      yPt: Math.round(by0 * 1000) / 1000,
      widthPt: Math.round((bx1 - bx0) * 1000) / 1000,
      heightPt: Math.round((by1 - by0) * 1000) / 1000,
      pixelWidth: raster.width,
      pixelHeight: raster.height,
      interpolate: true,
      ...(g.ca < 1 ? { opacity: g.ca } : {}),
      ...(g.bm !== 'Normal' ? { blendMode: g.bm } : {}),
      ...(pathD !== undefined && pathD !== '' ? { clipPathD: pathD, clipRule: pathRule } : {}),
      ...(inherited.clipRect !== undefined ? { clipRect: inherited.clipRect } : {}),
      ...(inherited.clipPathD !== undefined && pathD === undefined ? { clipPathD: inherited.clipPathD, clipRule: inherited.clipRule } : {}),
      ...(inherited.clipText !== undefined ? { clipText: inherited.clipText } : {}),
      ...(clipPathD !== undefined && pathD === undefined ? { clipPathD, clipRule: clipRule ?? 'nonzero' } : {}),
      ...(oc.id !== undefined ? { ocgId: oc.id } : {}),
      _z: this.paintSeq++,
    };
    this.out.images.push(imgPlacement);
  }

  private pushFunctionShadingImage(
    shading: PdfDict,
    paintMatrix: Matrix,
    bbox: readonly [number, number, number, number],
    resources: PdfDict | undefined,
    clipPathD?: string,
    clipRule?: 'nonzero' | 'evenodd',
    pathD?: string,
    pathRule: 'nonzero' | 'evenodd' = 'nonzero',
  ): void {
    if (this.out.images.length >= MAX_IMAGES) return;
    const reader = this.shared.reader;
    const cs = shadingColorSpace(reader, shading, (n) => this.resource(resources, 'ColorSpace', n));
    const raster = rasterizeFunctionShadingType1(reader, shading, cs, paintMatrix, bbox);
    if (raster === undefined) return;
    const id = `pdf-shade-${Object.keys(this.shared.assets).length}`;
    this.shared.assets[id] = {
      id,
      mimeType: 'image/png',
      bytes: raster.pngBytes,
      fileName: `${id}.png`,
    };
    const [bx0, by0, bx1, by1] = bbox;
    const g = this.gs;
    const oc = this.currentOc();
    const inherited = this.clipAttrs(g);
    const imgPlacement: PdfImagePlacement & { _z?: number } = {
      assetId: id,
      xPt: Math.round(bx0 * 1000) / 1000,
      yPt: Math.round(by0 * 1000) / 1000,
      widthPt: Math.round((bx1 - bx0) * 1000) / 1000,
      heightPt: Math.round((by1 - by0) * 1000) / 1000,
      pixelWidth: raster.width,
      pixelHeight: raster.height,
      interpolate: true,
      ...(g.ca < 1 ? { opacity: g.ca } : {}),
      ...(g.bm !== 'Normal' ? { blendMode: g.bm } : {}),
      ...(pathD !== undefined && pathD !== '' ? { clipPathD: pathD, clipRule: pathRule } : {}),
      ...(inherited.clipRect !== undefined ? { clipRect: inherited.clipRect } : {}),
      ...(inherited.clipPathD !== undefined && pathD === undefined ? { clipPathD: inherited.clipPathD, clipRule: inherited.clipRule } : {}),
      ...(inherited.clipText !== undefined ? { clipText: inherited.clipText } : {}),
      ...(clipPathD !== undefined && pathD === undefined ? { clipPathD, clipRule: clipRule ?? 'nonzero' } : {}),
      ...(oc.id !== undefined ? { ocgId: oc.id } : {}),
      _z: this.paintSeq++,
    };
    this.out.images.push(imgPlacement);
  }

  private placeImage(img: PdfStream, num: number | undefined, resources: PdfDict | undefined): void {
    if (this.out.images.length >= MAX_IMAGES) {
      this.warnOnce('PDF_IMAGE_LIMIT', 'Image count limit reached; further images ignored');
      return;
    }
    const id = this.assetFor(img, num, resources);
    if (id === undefined) return;
    const reader = this.shared.reader;
    const pxW = Math.trunc(reader.num(img.dict.m.get('Width') ?? img.dict.m.get('W')) ?? 0);
    const pxH = Math.trunc(reader.num(img.dict.m.get('Height') ?? img.dict.m.get('H')) ?? 0);
    const interpolate = readImageInterpolate(reader, img.dict);
    this.pushImagePlacement(id, { pixelWidth: pxW, pixelHeight: pxH, interpolate });
  }

  private assetFor(img: PdfStream, num: number | undefined, resources: PdfDict | undefined): string | undefined {
    const key = num;
    if (key !== undefined && this.shared.imageIds.has(key)) return this.shared.imageIds.get(key) ?? undefined;
    const isMask = this.shared.reader.resolve(img.dict.m.get('ImageMask') ?? null) === true;
    const fillRgb = hexToRgb(this.gs.fill);
    const asset = extractImage(this.shared.reader, img, {
      fillRgb,
      resourceCs: (n) => this.resource(resources, 'ColorSpace', n),
    });
    if (asset === undefined) {
      if (key !== undefined) this.shared.imageIds.set(key, null);
      return undefined;
    }
    const id = key !== undefined && !isMask ? `pdf-img-${key}` : `pdf-img-${key ?? 'inline'}-${Object.keys(this.shared.assets).length}`;
    const ext = asset.mimeType === 'image/jpeg' ? 'jpg' : 'png';
    this.shared.assets[id] = { id, mimeType: asset.mimeType, bytes: asset.bytes, fileName: `${id}.${ext}` };
    if (key !== undefined && !isMask) this.shared.imageIds.set(key, id);
    return id;
  }

  private pushImagePlacement(
    assetId: string,
    meta: { readonly pixelWidth: number; readonly pixelHeight: number; readonly interpolate: boolean } = {
      pixelWidth: 0,
      pixelHeight: 0,
      interpolate: false,
    },
  ): void {
    const corners = [this.pt(0, 0), this.pt(1, 0), this.pt(0, 1), this.pt(1, 1)];
    const xs = corners.map((c) => c[0]);
    const ys = corners.map((c) => c[1]);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    const x1 = Math.max(...xs);
    const y1 = Math.max(...ys);
    const clip = this.gs.clipRect;
    if (clip !== undefined) {
      if (clip.x1 <= clip.x0 + 1e-4 || clip.y1 <= clip.y0 + 1e-4) {
        return;
      }
      if (x1 < clip.x0 - 1e-3 || x > clip.x1 + 1e-3 || y1 < clip.y0 - 1e-3 || y > clip.y1 + 1e-3) {
        return;
      }
    }
    const g = this.gs;
    let imageClipRect: readonly [number, number, number, number] | undefined;
    if (
      clip !== undefined
      && (x < clip.x0 - 1e-3 || x1 > clip.x1 + 1e-3 || y < clip.y0 - 1e-3 || y1 > clip.y1 + 1e-3)
    ) {
      imageClipRect = [r3(clip.x0), r3(clip.y0), r3(clip.x1), r3(clip.y1)];
    }
    const oc = this.currentOc();
    const inherited = this.clipAttrs(g);
    const imgPlacement: PdfImagePlacement & { _z?: number } = {
      assetId,
      xPt: Math.round(x * 1000) / 1000,
      yPt: Math.round(y * 1000) / 1000,
      widthPt: Math.round((x1 - x) * 1000) / 1000,
      heightPt: Math.round((y1 - y) * 1000) / 1000,
      ...(meta.pixelWidth > 0 ? { pixelWidth: meta.pixelWidth } : {}),
      ...(meta.pixelHeight > 0 ? { pixelHeight: meta.pixelHeight } : {}),
      ...(meta.interpolate ? { interpolate: true } : {}),
      ...(g.ca < 1 ? { opacity: g.ca } : {}),
      ...(g.bm !== 'Normal' ? { blendMode: g.bm } : {}),
      ...(imageClipRect !== undefined ? { clipRect: imageClipRect } : {}),
      ...(inherited.clipPathD !== undefined ? { clipPathD: inherited.clipPathD, clipRule: inherited.clipRule } : {}),
      ...(inherited.clipText !== undefined ? { clipText: inherited.clipText } : {}),
      ...(oc.id !== undefined ? { ocgId: oc.id } : {}),
      _z: this.paintSeq++,
    };
    this.out.images.push(imgPlacement);
  }

  private inlineImage(lx: PdfLexer, resources: PdfDict | undefined): void {
    const dict = new Map<string, PdfObj>();
    for (let guard = 0; guard < 64; guard += 1) {
      const k = lx.next();
      if (k === undefined) return;
      if (isKeyword(k, 'ID')) break;
      if (!isName(k)) continue;
      const v = lx.next();
      if (v === undefined) return;
      dict.set(k.v, v);
    }
    const bytes = lx.bytes;
    let start = lx.pos;
    if (bytes[start] === 0x0d && bytes[start + 1] === 0x0a) start += 2;
    else start += 1;
    let end = -1;
    let search = start;
    for (;;) {
      const at = indexOfBytes(bytes, 'EI', search);
      if (at < 0) break;
      const before = bytes[at - 1];
      const after = bytes[at + 2];
      // `EI` must be preceded by whitespace and followed by whitespace / a delimiter / end of data; an abutting `Q`/`q` is tolerated.
      const wsBefore = at === start || isDelimitedInlineImageEi(before, 0x20);
      const wsAfter = isDelimitedInlineImageEi(0x20, after) || after === 0x51 || after === 0x71;
      if (wsBefore && wsAfter) {
        end = at;
        break;
      }
      search = at + 2;
    }
    if (end < 0) {
      lx.pos = bytes.length;
      return;
    }
    lx.pos = end + 2;
    const dictObj: PdfDict = { t: 'dict', m: dict };
    let data = bytes.subarray(start, end);
    if (data.length > 0 && (data[data.length - 1] === 0x0a || data[data.length - 1] === 0x20)) data = data.subarray(0, data.length - 1);
    if (this.out.images.length >= MAX_IMAGES) return;
    const stream: PdfStream = { t: 'stream', dict: dictObj, raw: data };
    const id = this.assetFor(stream, undefined, resources);
    if (id === undefined) return;
    const reader = this.shared.reader;
    const pxW = Math.trunc(reader.num(dictObj.m.get('Width') ?? dictObj.m.get('W')) ?? 0);
    const pxH = Math.trunc(reader.num(dictObj.m.get('Height') ?? dictObj.m.get('H')) ?? 0);
    const interpolate = readImageInterpolate(reader, dictObj);
    this.pushImagePlacement(id, { pixelWidth: pxW, pixelHeight: pxH, interpolate });
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [0, 0, 0];
}
