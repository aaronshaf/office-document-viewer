import type { DiagnosticCollector } from '../../diagnostics.js';
import type { PdfRect, PdfTextSpan } from '../../ir/types.js';
import { getAttrLocal, type XmlElement } from '../../xml/parser.js';
import { resolveOxpsBrush, type OxpsImageRegistry, type OxpsResourceScope } from './brushes.js';
import type { OxpsFontRegistry } from './odttf.js';
import { XPS_TO_PT } from './parts.js';
import { matrixScale, transformPointPt, type Matrix } from './pathData.js';

export interface OxpsGlyphIndexEntry {
  readonly codeUnitCount: number;
  readonly glyphCount: number;
  readonly glyphIndex?: number;
  /** Advance width in 1/100 em (`FontRenderingEmSize`). */
  readonly advanceWidth?: number;
  /** Horizontal offset along baseline in 1/100 em. */
  readonly uOffset: number;
  /** Vertical offset upward (-Y) in 1/100 em. */
  readonly vOffset: number;
}

/**
 * Unescapes a `Glyphs/@UnicodeString` value per ECMA-388 §12.1.4:
 * strips a leading `{}` escape prefix without performing Unicode normalization.
 */
export function unescapeOxpsUnicodeString(raw: string | undefined): string {
  if (raw === undefined) return '';
  return raw.startsWith('{}') ? raw.slice(2) : raw;
}

/**
 * Parses `Glyphs/@Indices` grammar (ECMA-388 §12.1.1–12.1.3):
 * `[(ClusterCodeUnitCount[:ClusterGlyphCount])][GlyphIndex][,[AdvanceWidth][,[uOffset][,[vOffset]]]]`
 * separated by semicolons.
 */
export function parseOxpsGlyphIndices(raw: string | undefined): OxpsGlyphIndexEntry[] {
  if (raw === undefined) return [];
  const trimmed = raw.trim();
  if (trimmed === '') return [];

  const parts = trimmed.split(';');
  if (parts.length > 1 && (parts[parts.length - 1] as string).trim() === '') {
    parts.pop();
  }

  const out: OxpsGlyphIndexEntry[] = [];
  for (const part of parts) {
    const entry = part.trim();
    const commaParts = entry.split(',');
    let head = (commaParts[0] ?? '').trim();

    let codeUnitCount = 1;
    let glyphCount = 1;
    if (head.startsWith('(')) {
      const close = head.indexOf(')');
      if (close !== -1) {
        const clusterSpec = head.slice(1, close).trim();
        head = head.slice(close + 1).trim();
        const colon = clusterSpec.indexOf(':');
        if (colon === -1) {
          const cu = Number.parseInt(clusterSpec, 10);
          if (Number.isInteger(cu) && cu >= 1) codeUnitCount = cu;
        } else {
          const cu = Number.parseInt(clusterSpec.slice(0, colon), 10);
          const gc = Number.parseInt(clusterSpec.slice(colon + 1), 10);
          if (Number.isInteger(cu) && cu >= 1) codeUnitCount = cu;
          if (Number.isInteger(gc) && gc >= 1) glyphCount = gc;
        }
      }
    }

    let glyphIndex: number | undefined;
    if (head !== '') {
      const gid = Number.parseInt(head, 10);
      if (Number.isInteger(gid) && gid >= 0) glyphIndex = gid;
    }

    const parseOptFloat = (s: string | undefined): number | undefined => {
      if (s === undefined) return undefined;
      const t = s.trim();
      if (t === '') return undefined;
      const n = Number(t);
      return Number.isFinite(n) ? n : undefined;
    };

    const advanceWidth = parseOptFloat(commaParts[1]);
    const uOffset = parseOptFloat(commaParts[2]) ?? 0;
    const vOffset = parseOptFloat(commaParts[3]) ?? 0;

    out.push({
      codeUnitCount,
      glyphCount,
      ...(glyphIndex !== undefined ? { glyphIndex } : {}),
      ...(advanceWidth !== undefined ? { advanceWidth } : {}),
      uOffset,
      vOffset,
    });
  }

  return out;
}

export interface ExtractedGlyphRun {
  readonly span: PdfTextSpan;
  readonly bounds: PdfRect;
}

/**
 * Extracts a `<Glyphs>` element into a positioned `PdfTextSpan` and bounding `PdfRect`.
 */
export function extractOxpsGlyphsRun(
  el: XmlElement,
  ctm: Matrix,
  elementOpacity: number,
  scope: OxpsResourceScope | undefined,
  basePartPath: string,
  fontRegistry: OxpsFontRegistry,
  imageRegistry: OxpsImageRegistry,
  diagnostics: DiagnosticCollector,
): ExtractedGlyphRun | undefined {
  const rawUnicode = getAttrLocal(el, 'UnicodeString');
  const text = unescapeOxpsUnicodeString(rawUnicode);
  const indices = parseOxpsGlyphIndices(getAttrLocal(el, 'Indices'));
  if (text === '' && indices.length === 0) return undefined;

  const originX = Number(getAttrLocal(el, 'OriginX') ?? '0');
  const originY = Number(getAttrLocal(el, 'OriginY') ?? '0');
  const emSizeRaw = Number(getAttrLocal(el, 'FontRenderingEmSize') ?? '0');
  if (!Number.isFinite(originX) || !Number.isFinite(originY) || !Number.isFinite(emSizeRaw) || emSizeRaw < 0) {
    return undefined;
  }

  const fontUri = getAttrLocal(el, 'FontUri');
  const deviceFontName = getAttrLocal(el, 'DeviceFontName');
  const registeredFont =
    fontUri !== undefined && fontUri.trim() !== ''
      ? fontRegistry.resolveFont(basePartPath, fontUri, deviceFontName)
      : undefined;

  const styleSim = getAttrLocal(el, 'StyleSimulations') ?? 'None';
  const simBold = styleSim === 'BoldSimulation' || styleSim === 'BoldItalicSimulation';
  const simItalic = styleSim === 'ItalicSimulation' || styleSim === 'BoldItalicSimulation';
  const bold = simBold || registeredFont?.metrics?.bold === true;
  const italic = simItalic || registeredFont?.metrics?.italic === true;

  const bidiLevel = Number.parseInt(getAttrLocal(el, 'BidiLevel') ?? '0', 10) || 0;
  const isRtl = (bidiLevel % 2) === 1;
  const isSideways = getAttrLocal(el, 'IsSideways')?.toLowerCase() === 'true';

  const resolvedFill = resolveOxpsBrush(
    el,
    'Fill',
    'Glyphs.Fill',
    scope,
    basePartPath,
    ctm,
    elementOpacity,
    imageRegistry,
  );

  let color: string | undefined;
  let effectiveOpacity = elementOpacity;
  if (resolvedFill !== undefined) {
    if (resolvedFill.kind === 'solid') {
      color = resolvedFill.color;
      effectiveOpacity = resolvedFill.opacity;
    } else if (resolvedFill.kind === 'linearGradient' || resolvedFill.kind === 'radialGradient') {
      color = resolvedFill.gradient.stops[0]?.color;
      effectiveOpacity = resolvedFill.opacity;
    }
  }

  // Compute total run advance in 1/100 em units
  const metrics = registeredFont?.metrics;
  const boldBonus = simBold ? 2 : 0;

  const fallbackAdvanceForChar = (cp: number | undefined): number => {
    if (cp === undefined) return 50 + boldBonus;
    if (cp === 0x20 || cp === 0x00a0) return 28 + boldBonus;
    if (cp < 0x20) return 0;
    return 50 + boldBonus;
  };

  const advanceForEntry = (entry: OxpsGlyphIndexEntry | undefined, cp: number | undefined): number => {
    if (entry?.advanceWidth !== undefined) return entry.advanceWidth;
    if (metrics !== undefined) {
      const gid = entry?.glyphIndex ?? (cp !== undefined ? metrics.cmap.get(cp) : undefined);
      if (gid !== undefined) {
        const hmtxAdv = metrics.advanceWidthForGid(gid);
        if (hmtxAdv !== undefined && metrics.unitsPerEm > 0) {
          return (hmtxAdv * 100) / metrics.unitsPerEm + boldBonus;
        }
      }
    }
    return fallbackAdvanceForChar(cp);
  };

  let totalAdvanceHundredths = 0;
  let cuPos = 0;
  let idxPos = 0;

  while (cuPos < text.length || idxPos < indices.length) {
    const entry = indices[idxPos];
    const cp = cuPos < text.length ? text.codePointAt(cuPos) : undefined;
    const naturalCu = cp !== undefined && cp > 0xffff ? 2 : 1;

    if (entry !== undefined) {
      totalAdvanceHundredths += advanceForEntry(entry, cp);
      idxPos += 1;
      for (let g = 1; g < entry.glyphCount && idxPos < indices.length; g += 1) {
        totalAdvanceHundredths += advanceForEntry(indices[idxPos], undefined);
        idxPos += 1;
      }
      cuPos += Math.min(entry.codeUnitCount, Math.max(0, text.length - cuPos) || entry.codeUnitCount);
    } else {
      totalAdvanceHundredths += advanceForEntry(undefined, cp);
      cuPos += naturalCu;
    }
  }

  if (text === '') {
    // Only GIDs without UnicodeString: skip emitting blank text span, though validate warning not needed
    void diagnostics;
    return undefined;
  }

  const totalAdvanceXps = (totalAdvanceHundredths / 100) * emSizeRaw;
  const { sx, sy } = matrixScale(ctm);
  const scaleY = sy > 0 ? sy : sx;
  const fontSizePt = emSizeRaw * scaleY * XPS_TO_PT;
  const widthPt = totalAdvanceXps * sx * XPS_TO_PT;

  const startLocalX = isRtl && !isSideways ? originX - totalAdvanceXps : originX;
  const [xPt, yPt] = transformPointPt(startLocalX, originY, ctm, XPS_TO_PT);

  let rotationDeg = Math.atan2(ctm[1], ctm[0]) * (180 / Math.PI);
  if (isSideways) rotationDeg -= 90;
  while (rotationDeg > 180) rotationDeg -= 360;
  while (rotationDeg <= -180) rotationDeg += 360;

  const horizontalScale = sy > 0 && sx > 0 && Math.abs(sx / sy - 1) > 0.02 ? sx / sy : undefined;
  const fontFamily = registeredFont?.fontFamily ?? deviceFontName;

  const span: PdfTextSpan = {
    text,
    xPt,
    yPt,
    fontSizePt,
    ...(fontFamily !== undefined ? { fontFamily } : {}),
    ...(bold ? { bold: true } : {}),
    ...(italic ? { italic: true } : {}),
    ...(color !== undefined ? { color } : {}),
    widthPt,
    ...(effectiveOpacity < 0.999 ? { opacity: effectiveOpacity } : {}),
    ...(Math.abs(rotationDeg) > 0.01 ? { rotationDeg } : {}),
    ...(horizontalScale !== undefined ? { horizontalScale } : {}),
  };

  const bounds: PdfRect = {
    x0: xPt,
    y0: yPt - fontSizePt * 0.85,
    x1: xPt + Math.max(widthPt, fontSizePt * 0.25),
    y1: yPt + fontSizePt * 0.2,
  };

  return { span, bounds };
}
