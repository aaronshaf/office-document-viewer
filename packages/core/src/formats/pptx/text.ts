import type { RelationshipSet } from '../../archive/opc.js';
import type { DiagnosticCollector } from '../../diagnostics.js';
import { resolveDmlEffectiveLinePct } from '../../ir/lineHeight.js';
import type { BlockNode, BoxSpacingPt, InlineNode, ParagraphBlock, ParagraphStyle, RunStyle, TextAlignment } from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, textContent, type XmlElement } from '../../xml/parser.js';
import { parseToggleAttr } from '../ooxml/units.js';
import { clampAutofitFontScale, clampPresentationOutlineLevel } from '../ooxml/formControls.js';
import { emuToPt } from '../ooxml/units.js';
import { parseColorChild, parseEffectLst, parseFillColor, parseGradientFill, parseSolidFill, type ColorMap } from './shapes.js';
import type { Theme } from '../ooxml/theme.js';

export interface TextParseContext {
  readonly theme: Theme | undefined;
  readonly rels: RelationshipSet;
  readonly partPath: string;
  readonly diagnostics: DiagnosticCollector;
  readonly fonts: Set<string>;
  /** Logical → theme color slot mapping (`p:clrMap` / `a:overrideClrMapping`). */
  readonly colorMap?: ColorMap | undefined;
  /** Presentation-level `p:defaultTextStyle`, the bottom of every text style cascade. */
  readonly defaults?: LevelStyles | undefined;
  /** Normalized slide part path (e.g. `ppt/slides/slide2.xml`) → 1-based slide number, for internal jump links. */
  readonly slidePartToNumber?: ReadonlyMap<string, number> | undefined;
}

/** Bullet appearance overrides: `a:buClr`, `a:buFont/@typeface`, `a:buSzPct/@val` (thousandths of a percent), `a:buSzPts/@val` (hundredths of a pt). */
export interface BulletMarker {
  readonly color?: string;
  readonly fontFamily?: string;
  readonly sizePctThousandths?: number;
  readonly sizePts?: number;
}

export type BulletSpec =
  | { readonly kind: 'none' }
  | { readonly kind: 'char'; readonly char: string; readonly marker?: BulletMarker }
  | { readonly kind: 'auto'; readonly autoType?: string; readonly startAt?: number; readonly marker?: BulletMarker };

/** Text defaults for one list level (`a:lvlNpPr`): run defaults (`a:defRPr`), alignment and bullet. */
export interface LevelStyle {
  readonly run: RunStyle;
  readonly alignment?: TextAlignment;
  readonly bullet?: BulletSpec;
  /** `a:lnSpc/a:spcPct/@val`, thousandths of a percent. */
  readonly lnSpcPctThousandths?: number;
  /** `a:lnSpc/a:spcPts/@val` converted to pt. */
  readonly lnSpcPts?: number;
  /** `a:spcBef` / `a:spcAft`: either fixed pt or thousandths of a percent of the run font size. */
  readonly spcBefore?: DmlSpacing;
  readonly spcAfter?: DmlSpacing;
  /** `a:pPr/@fontAlgn`. */
  readonly fontAlgn?: NonNullable<ParagraphStyle['textVerticalAlign']>;
  /** `a:pPr/@marL` (EMU → pt): left margin of the paragraph text. */
  readonly marLPt?: number;
  /** `a:pPr/@indent` (EMU → pt): first-line indent, negative for a hanging bullet. */
  readonly indentPt?: number;
}

export type DmlSpacing = { readonly pts: number } | { readonly pctThousandths: number };

/** Nine entries, index 0 = `a:lvl1pPr`. */
export type LevelStyles = ReadonlyArray<LevelStyle | undefined>;

const LEVEL_COUNT = 9;

function alignmentOf(algn: string | undefined): TextAlignment | undefined {
  switch (algn) {
    case 'l':
      return 'left';
    case 'ctr':
      return 'center';
    case 'r':
      return 'right';
    case 'just':
      return 'justify';
    default:
      return undefined;
  }
}

function parseRunProps(rPr: XmlElement | undefined, ctx: TextParseContext): RunStyle {
  const style: { -readonly [K in keyof RunStyle]: RunStyle[K] } = {};
  if (rPr === undefined) return style;
  const sz = getAttr(rPr, null, 'sz');
  if (sz !== undefined) {
    const n = Number(sz);
    if (Number.isFinite(n)) style.fontSizePt = n / 100;
  }
  const boldEl = childElements(rPr, NS.a, 'b')[0];
  const italicEl = childElements(rPr, NS.a, 'i')[0];
  const boldAttr = getAttr(rPr, null, 'b');
  const italicAttr = getAttr(rPr, null, 'i');
  if (parseToggleAttr(boldEl) === 'on' || boldAttr === '1' || boldAttr === 'true') style.bold = true;
  else if (boldAttr === '0' || boldAttr === 'false' || parseToggleAttr(boldEl) === 'off') style.bold = false;
  if (parseToggleAttr(italicEl) === 'on' || italicAttr === '1' || italicAttr === 'true') style.italic = true;
  else if (italicAttr === '0' || italicAttr === 'false' || parseToggleAttr(italicEl) === 'off') style.italic = false;
  const uAttr = getAttr(rPr, null, 'u');
  if (uAttr !== undefined && uAttr !== 'none') {
    if (uAttr === 'dbl') style.underline = 'double';
    else if (uAttr === 'dotted' || uAttr === 'dottedHeavy') style.underline = 'dotted';
    else if (uAttr.startsWith('dash')) style.underline = 'dashed';
    else if (uAttr.startsWith('wavy')) style.underline = 'wave';
    else style.underline = 'single';
  } else {
    const u = childElements(rPr, NS.a, 'u')[0];
    if (u !== undefined && getAttr(u, null, 'val') !== 'none') style.underline = 'single';
  }
  const strikeAttr = getAttr(rPr, null, 'strike');
  if (strikeAttr !== undefined && strikeAttr !== 'noStrike') {
    style.strikethrough = strikeAttr === 'dblStrike' ? 'double' : 'single';
  } else {
    const strike = childElements(rPr, NS.a, 'strike')[0];
    if (strike !== undefined && getAttr(strike, null, 'val') !== 'noStrike') style.strikethrough = 'single';
  }
  const color = parseFillColor(rPr, ctx.theme, ctx.colorMap);
  if (color !== undefined) style.color = color;
  const textFillGradient = parseGradientFill(rPr, ctx.theme, ctx.colorMap);
  if (textFillGradient !== undefined) style.textFillGradient = textFillGradient;
  // ECMA-376 CT_TextCharacterProperties: `a:ln` is an outline; `a:effectLst/a:outerShdw` is a shadow.
  // IR `textEffect` is a single slot: a *solid* line fill is `outline` (same precedence as `w:outline` /
  // `w:shadow`). A gradient `a:ln` still has a paint — `parseFillColor` takes the last `a:gs` stop —
  // but must not occupy the slot as `outline`, or Chromium `-webkit-text-stroke: currentColor` would
  // stroke with the run fill. Store that stop on `textOutlineColor` and keep `shadow` when `a:outerShdw`
  // is present.
  const ln = childElements(rPr, NS.a, 'ln')[0];
  const hasLnPaint = ln !== undefined && childElements(ln, NS.a, 'noFill')[0] === undefined;
  const solidOutline = hasLnPaint ? parseSolidFill(ln, ctx.theme, ctx.colorMap) : undefined;
  const outlineColor = hasLnPaint ? (solidOutline ?? parseFillColor(ln, ctx.theme, ctx.colorMap)) : undefined;
  const lnW = ln === undefined ? Number.NaN : Number(getAttr(ln, null, 'w'));
  const outlineWidthPt = Number.isFinite(lnW) && lnW > 0 ? emuToPt(lnW) : undefined;
  const effectLst = childElements(rPr, NS.a, 'effectLst')[0];
  const textShadowCss = parseEffectLst(rPr, ctx.theme, ctx.colorMap);
  const hasShadow =
    textShadowCss !== undefined ||
    (effectLst !== undefined && childElements(effectLst, NS.a, 'outerShdw')[0] !== undefined);
  if (solidOutline !== undefined) {
    style.textEffect = 'outline';
  } else if (hasShadow) {
    style.textEffect = 'shadow';
  }
  if (outlineColor !== undefined) {
    style.textOutlineColor = outlineColor;
    if (outlineWidthPt !== undefined) style.textOutlineWidthPt = outlineWidthPt;
  }
  if (textShadowCss !== undefined) style.textShadowCss = textShadowCss;
  const latin = childElements(rPr, NS.a, 'latin')[0];
  const face = resolveDmlTypeface(getAttr(latin, null, 'typeface'), ctx.theme);
  if (face !== undefined) {
    style.fontFamily = face;
    ctx.fonts.add(face);
  }
  return style;
}

/** Resolves DrawingML theme font tokens (`+mj-lt`/`+mn-lt`/`+mj-ea`/`+mn-ea`/`+mj-cs`/`+mn-cs`); literal names pass through; unresolvable tokens yield `undefined`. */
export function resolveDmlTypeface(face: string | undefined, theme: Theme | undefined): string | undefined {
  if (face === undefined || face === '') return undefined;
  if (face.startsWith('+')) {
    const m = /^\+(mj|mn)-(lt|ea|cs)$/.exec(face);
    if (m === null || theme === undefined) return undefined;
    const set = m[1] === 'mj' ? theme.majorFont : theme.minorFont;
    const v = m[2] === 'lt' ? set.latin : m[2] === 'ea' ? set.ea : set.cs;
    return v === undefined || v === '' ? undefined : v;
  }
  return face;
}

const ROMAN_LC = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'];
const ROMAN_UC = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

function toAlpha(n: number, upper: boolean): string {
  let num = Math.max(1, Math.min(26, n));
  const base = upper ? 65 : 97;
  return String.fromCharCode(base + num - 1);
}

export function formatAutoNum(type: string, n: number): string {
  const v = Math.max(1, Math.min(32_767, Math.trunc(n)));
  switch (type) {
    case 'arabicParenR':
      return `${v})`;
    case 'arabicParenBoth':
      return `(${v})`;
    case 'alphaLcParenR':
      return `${toAlpha(v, false)})`;
    case 'alphaLcPeriod':
      return `${toAlpha(v, false)}.`;
    case 'alphaUcParenR':
      return `${toAlpha(v, true)})`;
    case 'alphaUcPeriod':
      return `${toAlpha(v, true)}.`;
    case 'romanLcPeriod':
      return `${ROMAN_LC[v] ?? String(v)}.`;
    case 'romanUcPeriod':
      return `${ROMAN_UC[v] ?? String(v)}.`;
    case 'arabicPeriod':
    default:
      return `${v}.`;
  }
}

function bulletMarkerOf(pPr: XmlElement, ctx: TextParseContext): BulletMarker | undefined {
  const out: { -readonly [K in keyof BulletMarker]: BulletMarker[K] } = {};
  const color = parseColorChild(childElements(pPr, NS.a, 'buClr')[0], ctx.theme, ctx.colorMap);
  if (color !== undefined) out.color = color;
  const face = getAttr(childElements(pPr, NS.a, 'buFont')[0], null, 'typeface');
  if (face !== undefined && face !== '') out.fontFamily = face;
  const pct = Number(getAttr(childElements(pPr, NS.a, 'buSzPct')[0], null, 'val'));
  if (Number.isFinite(pct) && pct > 0) out.sizePctThousandths = pct;
  const pts = Number(getAttr(childElements(pPr, NS.a, 'buSzPts')[0], null, 'val'));
  if (Number.isFinite(pts) && pts > 0) out.sizePts = pts / 100;
  return Object.keys(out).length > 0 ? out : undefined;
}

function bulletOf(pPr: XmlElement | undefined, ctx: TextParseContext): BulletSpec | undefined {
  if (pPr === undefined) return undefined;
  if (childElements(pPr, NS.a, 'buNone')[0] !== undefined) return { kind: 'none' };
  const marker = bulletMarkerOf(pPr, ctx);
  const withMarker = marker !== undefined ? { marker } : {};
  const buChar = childElements(pPr, NS.a, 'buChar')[0];
  if (buChar !== undefined) return { kind: 'char', char: getAttr(buChar, null, 'char') ?? '•', ...withMarker };
  const buAuto = childElements(pPr, NS.a, 'buAutoNum')[0];
  if (buAuto !== undefined) {
    const autoType = getAttr(buAuto, null, 'type') ?? 'arabicPeriod';
    const startRaw = Number(getAttr(buAuto, null, 'startAt'));
    const startAt = Number.isFinite(startRaw) ? Math.max(1, Math.trunc(startRaw)) : 1;
    return { kind: 'auto', autoType, startAt, ...withMarker };
  }
  return undefined;
}

function fontAlgnOf(v: string | undefined): LevelStyle['fontAlgn'] {
  switch (v) {
    case 't':
      return 'top';
    case 'ctr':
      return 'center';
    case 'base':
      return 'baseline';
    case 'b':
      return 'bottom';
    case 'auto':
      return 'auto';
    default:
      return undefined;
  }
}

function spacingOf(pPr: XmlElement, name: 'spcBef' | 'spcAft'): DmlSpacing | undefined {
  const el = childElements(pPr, NS.a, name)[0];
  if (el === undefined) return undefined;
  const pts = Number(getAttr(childElements(el, NS.a, 'spcPts')[0], null, 'val'));
  if (childElements(el, NS.a, 'spcPts')[0] !== undefined && Number.isFinite(pts) && pts >= 0) return { pts: pts / 100 };
  const pct = Number(getAttr(childElements(el, NS.a, 'spcPct')[0], null, 'val'));
  if (childElements(el, NS.a, 'spcPct')[0] !== undefined && Number.isFinite(pct) && pct >= 0) return { pctThousandths: pct };
  return undefined;
}

type ParaLayout = Omit<LevelStyle, 'run' | 'alignment' | 'bullet'>;

/** Paragraph-level properties shared by `a:lvlNpPr` / `a:defPPr` and `a:p/a:pPr` (everything but run defaults and bullets). */
function layoutOf(pPr: XmlElement | undefined): ParaLayout {
  if (pPr === undefined) return {};
  const out: { -readonly [K in keyof ParaLayout]: ParaLayout[K] } = {};
  const lnSpc = childElements(pPr, NS.a, 'lnSpc')[0];
  if (lnSpc !== undefined) {
    const pctEl = childElements(lnSpc, NS.a, 'spcPct')[0];
    const ptsEl = childElements(lnSpc, NS.a, 'spcPts')[0];
    if (ptsEl !== undefined) {
      const v = Number(getAttr(ptsEl, null, 'val'));
      if (Number.isFinite(v) && v > 0) out.lnSpcPts = v / 100;
    } else if (pctEl !== undefined) {
      const v = Number(getAttr(pctEl, null, 'val'));
      if (Number.isFinite(v) && v >= 0) out.lnSpcPctThousandths = v;
    }
  }
  const before = spacingOf(pPr, 'spcBef');
  if (before !== undefined) out.spcBefore = before;
  const after = spacingOf(pPr, 'spcAft');
  if (after !== undefined) out.spcAfter = after;
  const fontAlgn = fontAlgnOf(getAttr(pPr, null, 'fontAlgn'));
  if (fontAlgn !== undefined) out.fontAlgn = fontAlgn;
  const marL = Number(getAttr(pPr, null, 'marL'));
  if (getAttr(pPr, null, 'marL') !== undefined && Number.isFinite(marL)) out.marLPt = emuToPt(marL);
  const indent = Number(getAttr(pPr, null, 'indent'));
  if (getAttr(pPr, null, 'indent') !== undefined && Number.isFinite(indent)) out.indentPt = emuToPt(indent);
  return out;
}

function levelStyleOf(pPr: XmlElement, ctx: TextParseContext): LevelStyle {
  const defRPr = childElements(pPr, NS.a, 'defRPr')[0];
  const alignment = alignmentOf(getAttr(pPr, null, 'algn'));
  const bullet = bulletOf(pPr, ctx);
  return {
    run: parseRunProps(defRPr, ctx),
    ...(alignment !== undefined ? { alignment } : {}),
    ...(bullet !== undefined ? { bullet } : {}),
    ...layoutOf(pPr),
  };
}

function mergeLevel(a: LevelStyle | undefined, b: LevelStyle | undefined): LevelStyle | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const alignment = b.alignment ?? a.alignment;
  const bullet = b.bullet ?? a.bullet;
  // `a:lnSpc` is one choice element: a child's value replaces the parent's whole line spacing.
  const lnSpc =
    b.lnSpcPctThousandths !== undefined || b.lnSpcPts !== undefined
      ? { lnSpcPctThousandths: b.lnSpcPctThousandths, lnSpcPts: b.lnSpcPts }
      : { lnSpcPctThousandths: a.lnSpcPctThousandths, lnSpcPts: a.lnSpcPts };
  const spcBefore = b.spcBefore ?? a.spcBefore;
  const spcAfter = b.spcAfter ?? a.spcAfter;
  const fontAlgn = b.fontAlgn ?? a.fontAlgn;
  const marLPt = b.marLPt ?? a.marLPt;
  const indentPt = b.indentPt ?? a.indentPt;
  return {
    run: { ...a.run, ...b.run },
    ...(alignment !== undefined ? { alignment } : {}),
    ...(bullet !== undefined ? { bullet } : {}),
    ...(lnSpc.lnSpcPctThousandths !== undefined ? { lnSpcPctThousandths: lnSpc.lnSpcPctThousandths } : {}),
    ...(lnSpc.lnSpcPts !== undefined ? { lnSpcPts: lnSpc.lnSpcPts } : {}),
    ...(spcBefore !== undefined ? { spcBefore } : {}),
    ...(spcAfter !== undefined ? { spcAfter } : {}),
    ...(fontAlgn !== undefined ? { fontAlgn } : {}),
    ...(marLPt !== undefined ? { marLPt } : {}),
    ...(indentPt !== undefined ? { indentPt } : {}),
  };
}

/**
 * Parses an `a:lstStyle`-shaped element (`a:lstStyle`, `p:titleStyle`, `p:bodyStyle`, `p:otherStyle`,
 * `p:defaultTextStyle`): `a:defPPr` applies to every level, `a:lvl1pPr`…`a:lvl9pPr` to one.
 */
export function parseLevelStyles(el: XmlElement | undefined, ctx: TextParseContext): LevelStyles {
  const out: Array<LevelStyle | undefined> = Array.from({ length: LEVEL_COUNT }, () => undefined);
  if (el === undefined) return out;
  const defPPr = childElements(el, NS.a, 'defPPr')[0];
  const base = defPPr === undefined ? undefined : levelStyleOf(defPPr, ctx);
  for (let i = 0; i < LEVEL_COUNT; i++) {
    const lvl = childElements(el, NS.a, `lvl${i + 1}pPr`)[0];
    out[i] = mergeLevel(base, lvl === undefined ? undefined : levelStyleOf(lvl, ctx));
  }
  return out;
}

/** Merges style layers, lowest priority first. */
export function mergeLevelStyles(chain: ReadonlyArray<LevelStyles | undefined>): LevelStyles {
  const out: Array<LevelStyle | undefined> = Array.from({ length: LEVEL_COUNT }, () => undefined);
  for (const layer of chain) {
    if (layer === undefined) continue;
    for (let i = 0; i < LEVEL_COUNT; i++) out[i] = mergeLevel(out[i], layer[i]);
  }
  return out;
}

function parseHyperlinkRun(rPr: XmlElement | undefined, children: InlineNode[], ctx: TextParseContext, out: InlineNode[]): void {
  const hlink = rPr === undefined ? undefined : childElements(rPr, NS.a, 'hlinkClick')[0];
  const rid = getAttr(hlink, NS.r, 'id');
  let raw: string | undefined;
  if (rid !== undefined) {
    const rel = ctx.rels.byId.get(rid);
    if (rel !== undefined) {
      const slideNum = rel.partPath === undefined ? undefined : ctx.slidePartToNumber?.get(rel.partPath);
      if (rel.targetMode !== 'External' && slideNum !== undefined) {
        out.push({ kind: 'hyperlink', href: `#odv-slide-${slideNum}`, external: false, children });
        return;
      }
      raw = rel.target;
    }
  }
  const href = raw === undefined ? null : sanitizeHref(raw);
  if (href === null) {
    if (raw !== undefined) {
      ctx.diagnostics.warn('UNSAFE_HREF', ctx.partPath, 'Removed a hyperlink with a disallowed target');
    }
    for (const c of children) out.push(c);
    return;
  }
  out.push({
    kind: 'hyperlink',
    href,
    external: !href.startsWith('#'),
    children,
  });
}

function parseRunsInParagraph(
  p: XmlElement,
  ctx: TextParseContext,
  inherited: RunStyle | undefined,
  fontScaleFactor = 1,
): InlineNode[] {
  const out: InlineNode[] = [];
  const applyScale = (style: RunStyle): RunStyle => {
    if (fontScaleFactor === 1 || style.fontSizePt === undefined) return style;
    return { ...style, fontSizePt: Math.floor(style.fontSizePt * 100 * fontScaleFactor) / 100 };
  };
  for (const child of p.children) {
    if (child.type !== 'element' || child.ns !== NS.a) continue;
    switch (child.localName) {
      case 'r': {
        const rPr = childElements(child, NS.a, 'rPr')[0];
        const t = childElements(child, NS.a, 't')[0];
        const text = t === undefined ? '' : textContent(t);
        if (text === '') break;
        const style: RunStyle = applyScale({ ...inherited, ...parseRunProps(rPr, ctx) });
        const nodes: InlineNode[] = [{ kind: 'text', text, style }];
        if (rPr !== undefined && childElements(rPr, NS.a, 'hlinkClick')[0] !== undefined) {
          parseHyperlinkRun(rPr, nodes, ctx, out);
        } else {
          for (const n of nodes) out.push(n);
        }
        break;
      }
      case 'br':
        out.push({ kind: 'break', breakType: 'line' });
        break;
      case 'fld': {
        const t = childElements(child, NS.a, 't')[0];
        const fallback = t === undefined ? '' : textContent(t);
        const rPr = childElements(child, NS.a, 'rPr')[0];
        out.push({ kind: 'field', fieldType: 'unknown', fallbackText: fallback, style: applyScale({ ...inherited, ...parseRunProps(rPr, ctx) }) });
        break;
      }
      default:
        break;
    }
  }
  return out;
}

export interface BodyPrInfo {
  readonly insetLeftPt: number;
  readonly insetRightPt: number;
  readonly insetTopPt: number;
  readonly insetBottomPt: number;
  readonly anchor?: 't' | 'ctr' | 'b' | 'just' | 'dist';
  readonly autofit?: 'none' | 'norm' | 'shape';
  readonly fontScaleFactor: number;
  /** `a:normAutofit/@lnSpcReduction` in thousandths of a percent, clamped to `>= 0` (0 when absent). */
  readonly lnSpcReductionThousandths: number;
}

const DEFAULT_LR_INSET_EMU = 91_440;
const DEFAULT_TB_INSET_EMU = 45_720;

export function parseBodyPr(bodyPr: XmlElement | undefined): BodyPrInfo {
  const readInset = (attr: string, fallback: number): number => {
    const raw = bodyPr === undefined ? undefined : getAttr(bodyPr, null, attr);
    const n = raw === undefined ? fallback : Number(raw);
    return emuToPt(Number.isFinite(n) ? n : fallback);
  };
  const normAutofit = bodyPr === undefined ? undefined : childElements(bodyPr, NS.a, 'normAutofit')[0];
  const rawFontScaleAttr = getAttr(normAutofit, null, 'fontScale');
  const fontScaleFactor =
    rawFontScaleAttr !== undefined && Number.isFinite(Number(rawFontScaleAttr))
      ? clampAutofitFontScale(Number(rawFontScaleAttr)) / 100_000
      : 1;
  const reductionRaw = Number(getAttr(normAutofit, null, 'lnSpcReduction'));
  const lnSpcReductionThousandths = Number.isFinite(reductionRaw) ? Math.max(0, reductionRaw) : 0;
  const autofit =
    bodyPr !== undefined && childElements(bodyPr, NS.a, 'noAutofit')[0] !== undefined
      ? 'none'
      : normAutofit !== undefined
        ? 'norm'
        : bodyPr !== undefined && childElements(bodyPr, NS.a, 'spAutoFit')[0] !== undefined
          ? 'shape'
          : undefined;
  const anchorRaw = getAttr(bodyPr, null, 'anchor');
  const anchor =
    anchorRaw === 't' || anchorRaw === 'ctr' || anchorRaw === 'b' || anchorRaw === 'just' || anchorRaw === 'dist' ? anchorRaw : undefined;
  return {
    insetLeftPt: readInset('lIns', DEFAULT_LR_INSET_EMU),
    insetRightPt: readInset('rIns', DEFAULT_LR_INSET_EMU),
    insetTopPt: readInset('tIns', DEFAULT_TB_INSET_EMU),
    insetBottomPt: readInset('bIns', DEFAULT_TB_INSET_EMU),
    ...(anchor !== undefined ? { anchor } : {}),
    ...(autofit !== undefined ? { autofit } : {}),
    fontScaleFactor,
    lnSpcReductionThousandths,
  };
}

const DEFAULT_PPT_FONT_PT = 18;

/** Vertical anchor and internal insets of a text box (`a:bodyPr`) as IR fields; insets default per ECMA-376 §21.1.2.1.1 (7.2pt L/R, 3.6pt T/B). */
export function textBoxLayout(txBody: XmlElement | undefined): {
  readonly verticalAlign?: 'top' | 'middle' | 'bottom';
  readonly insetsPt: BoxSpacingPt;
} {
  const info = parseBodyPr(txBody === undefined ? undefined : childElements(txBody, NS.a, 'bodyPr')[0]);
  const verticalAlign = info.anchor === 't' ? 'top' : info.anchor === 'ctr' ? 'middle' : info.anchor === 'b' ? 'bottom' : undefined;
  return {
    ...(verticalAlign !== undefined ? { verticalAlign } : {}),
    insetsPt: { left: info.insetLeftPt, right: info.insetRightPt, top: info.insetTopPt, bottom: info.insetBottomPt },
  };
}

/** The first explicit run font size (or level default), `undefined` when none is declared. */
function hasExplicitFontPt(children: readonly InlineNode[], fallback: number | undefined): number | undefined {
  for (const c of children) if (c.kind === 'text' && c.style.fontSizePt !== undefined) return c.style.fontSizePt;
  return fallback;
}

function dominantFontPt(children: readonly InlineNode[], fallback: number | undefined): number {
  for (const c of children) if (c.kind === 'text' && c.style.fontSizePt !== undefined) return c.style.fontSizePt;
  return fallback ?? DEFAULT_PPT_FONT_PT;
}

function dmlParagraphStyle(
  ls: LevelStyle | undefined,
  pLayout: ParaLayout,
  alignment: TextAlignment | undefined,
  body: BodyPrInfo,
  children: readonly InlineNode[],
): ParagraphStyle {
  const style: { -readonly [K in keyof ParagraphStyle]: ParagraphStyle[K] } = {};
  if (alignment !== undefined) style.alignment = alignment;
  const own = pLayout.lnSpcPctThousandths !== undefined || pLayout.lnSpcPts !== undefined;
  const pct = own ? pLayout.lnSpcPctThousandths : ls?.lnSpcPctThousandths;
  const pts = own ? pLayout.lnSpcPts : ls?.lnSpcPts;
  if (pts !== undefined) {
    style.lineHeightRule = 'exact';
    style.lineHeightPt = pts;
  } else if (pct !== undefined) {
    const effective = body.autofit === 'norm' ? resolveDmlEffectiveLinePct(pct, body.lnSpcReductionThousandths) : pct;
    style.lineHeightRule = 'auto';
    style.lineHeight = effective / 100_000;
  }
  const fontPt = dominantFontPt(children, ls?.run.fontSizePt);
  const toPt = (s: DmlSpacing): number => ('pts' in s ? s.pts : (fontPt * s.pctThousandths) / 100_000);
  const before = pLayout.spcBefore ?? ls?.spcBefore;
  if (before !== undefined) style.spaceBeforePt = toPt(before);
  const after = pLayout.spcAfter ?? ls?.spcAfter;
  if (after !== undefined) style.spaceAfterPt = toPt(after);
  const algn = pLayout.fontAlgn ?? ls?.fontAlgn;
  if (algn !== undefined) style.textVerticalAlign = algn;
  const marL = pLayout.marLPt ?? ls?.marLPt;
  if (marL !== undefined && marL !== 0) style.indentLeftPt = marL;
  const indent = pLayout.indentPt ?? ls?.indentPt;
  if (indent !== undefined && indent !== 0) style.firstLineIndentPt = indent;
  return style;
}

function markerStyleOf(marker: BulletMarker | undefined, runFontPt: number | undefined): RunStyle | undefined {
  if (marker === undefined) return undefined;
  const style: { -readonly [K in keyof RunStyle]: RunStyle[K] } = {};
  if (marker.color !== undefined) style.color = marker.color;
  if (marker.fontFamily !== undefined) style.fontFamily = marker.fontFamily;
  if (marker.sizePts !== undefined) style.fontSizePt = marker.sizePts;
  else if (marker.sizePctThousandths !== undefined && runFontPt !== undefined) {
    style.fontSizePt = Math.round((runFontPt * marker.sizePctThousandths) / 1000) / 100;
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

function listMeta(
  pPr: XmlElement | undefined,
  level: number,
  inherited: BulletSpec | undefined,
  counters: Map<number, { type: string; n: number }>,
  ctx: TextParseContext,
  runFontPt: number | undefined,
): ParagraphBlock['list'] | undefined {
  const own = bulletOf(pPr, ctx);
  const bullet = own ?? inherited;
  if (bullet === undefined || bullet.kind === 'none') return undefined;
  // Marker overrides (`a:buClr`/`a:buFont`/`a:buSz*`) cascade independently of the bullet character.
  const markerStyle = markerStyleOf(own !== undefined && own.kind !== 'none' && own.marker !== undefined ? own.marker : bullet.marker, runFontPt);
  const styled = markerStyle !== undefined ? { markerStyle } : {};
  if (bullet.kind === 'char') return { listId: 'ppt-bullets', level, ordered: false, markerText: bullet.char, ...styled };
  const type = bullet.autoType ?? 'arabicPeriod';
  const startAt = bullet.startAt ?? 1;
  const state = counters.get(level) ?? { type, n: startAt - 1 };
  if (state.type !== type) state.type = type;
  state.n += 1;
  counters.set(level, state);
  return { listId: 'ppt-bullets', level, ordered: true, markerText: formatAutoNum(type, state.n), ...styled };
}

/**
 * Parses a `p:txBody`/`a:txBody`. `inherited` holds placeholder style layers (master text style, master/layout
 * placeholder `a:lstStyle`), lowest priority first; presentation defaults and the body's own `a:lstStyle` bracket them.
 */
export function parseTextBody(
  txBody: XmlElement | undefined,
  ctx: TextParseContext,
  inherited: ReadonlyArray<LevelStyles | undefined> = [],
): BlockNode[] {
  if (txBody === undefined) return [];
  const bodyPrInfo = parseBodyPr(childElements(txBody, NS.a, 'bodyPr')[0]);
  const levels = mergeLevelStyles([ctx.defaults, ...inherited, parseLevelStyles(childElements(txBody, NS.a, 'lstStyle')[0], ctx)]);
  const blocks: BlockNode[] = [];
  const autoCounters = new Map<number, { type: string; n: number }>();
  for (const p of childElements(txBody, NS.a, 'p')) {
    const pPr = childElements(p, NS.a, 'pPr')[0];
    const lvlRawAttr = getAttr(pPr, null, 'lvl');
    const level = lvlRawAttr !== undefined ? clampPresentationOutlineLevel(Number(lvlRawAttr)) : 0;
    const ls = levels[level];
    const children = parseRunsInParagraph(p, ctx, ls?.run, bodyPrInfo.fontScaleFactor);
    if (children.length === 0 && textContent(p).trim() === '') continue;
    const alignment = alignmentOf(getAttr(pPr, null, 'algn')) ?? ls?.alignment;
    const list = listMeta(pPr, level, ls?.bullet, autoCounters, ctx, hasExplicitFontPt(children, ls?.run.fontSizePt));
    const para: ParagraphBlock = {
      kind: 'paragraph',
      style: dmlParagraphStyle(ls, layoutOf(pPr), alignment, bodyPrInfo, children),
      pagination: {},
      children,
      ...(list !== undefined ? { list } : {}),
    };
    blocks.push(para);
  }
  return blocks;
}

export function textBodyHasContent(txBody: XmlElement | undefined): boolean {
  if (txBody === undefined) return false;
  return textContent(txBody).trim() !== '';
}

export function blocksPlainText(blocks: readonly BlockNode[]): string {
  let out = '';
  const walkInline = (nodes: readonly InlineNode[]): void => {
    for (const n of nodes) {
      if (n.kind === 'text') out += n.text;
      else if (n.kind === 'hyperlink') walkInline(n.children);
      else if (n.kind === 'field') out += n.fallbackText;
    }
  };
  for (const b of blocks) {
    if (b.kind === 'paragraph') walkInline(b.children);
  }
  return out.trim();
}