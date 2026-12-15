import type {
  PdfA11yBBox,
  PdfA11yFieldType,
  PdfA11yLabeledWidget,
  PdfA11yPageInput,
  PdfA11yRuleOrRect,
  PdfA11ySpanInput,
} from './types.js';

interface VWall {
  readonly x: number;
  readonly y0: number;
  readonly y1: number;
}

interface HWall {
  readonly y: number;
  readonly x0: number;
  readonly x1: number;
}

interface SpanBox {
  readonly span: PdfA11ySpanInput;
  readonly text: string;
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
}

interface PhraseSegment {
  readonly id: number;
  readonly text: string;
  readonly bbox: PdfA11yBBox;
  readonly fontSizePt: number;
  readonly isRtl: boolean;
}

interface MatchCandidate {
  readonly widgetIdx: number;
  readonly phraseIdx: number;
  readonly confidence: number;
  readonly distance: number;
  readonly rule: string;
}

const PUA_RE = /[\uE000-\uF8FF\uFFF0-\uFFFF]|[\u{F0000}-\u{10FFFF}]/gu;
const RTL_CHAR_RE = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LTR_CHAR_RE = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g;
const READABLE_CHAR_RE = /[\p{L}\p{N}]/u;
const SINGLE_VALID_CHAR_RE = /^[A-Za-z0-9]$/;

function cleanPua(text: string): string {
  return text.replace(PUA_RE, '');
}

function isPredominantlyRtl(text: string): boolean {
  const rtl = text.match(RTL_CHAR_RE)?.length ?? 0;
  const ltr = text.match(LTR_CHAR_RE)?.length ?? 0;
  return rtl > 0 && rtl > ltr;
}

function estimateSpanWidth(span: PdfA11ySpanInput, text: string): number {
  if (span.widthPt !== undefined && span.widthPt > 0) {
    return span.widthPt;
  }
  return Math.max(text.length * span.fontSizePt * 0.52, span.fontSizePt * 0.5);
}

function extractWalls(graphics: readonly PdfA11yRuleOrRect[]): { hWalls: HWall[]; vWalls: VWall[] } {
  const hWalls: HWall[] = [];
  const vWalls: VWall[] = [];

  for (const g of graphics) {
    const x0 = Math.min(g.bbox.x0, g.bbox.x1);
    const x1 = Math.max(g.bbox.x0, g.bbox.x1);
    const y0 = Math.min(g.bbox.y0, g.bbox.y1);
    const y1 = Math.max(g.bbox.y0, g.bbox.y1);
    const w = x1 - x0;
    const h = y1 - y0;

    if (g.kind === 'h-line') {
      if (w >= 6) hWalls.push({ y: (y0 + y1) * 0.5, x0, x1 });
    } else if (g.kind === 'v-line') {
      if (h >= 6) vWalls.push({ x: (x0 + x1) * 0.5, y0, y1 });
    } else if (g.kind === 'rect') {
      if (h <= 3 && w >= 8) {
        hWalls.push({ y: (y0 + y1) * 0.5, x0, x1 });
      } else if (w <= 3 && h >= 8) {
        vWalls.push({ x: (x0 + x1) * 0.5, y0, y1 });
      }
    }
  }

  return { hWalls, vWalls };
}

function isValidPhraseText(text: string): boolean {
  if (text.length === 0) return false;
  if (text.length === 1) {
    return SINGLE_VALID_CHAR_RE.test(text);
  }
  return READABLE_CHAR_RE.test(text);
}

function assembleRulingBoundedPhrases(
  spans: readonly PdfA11ySpanInput[],
  vWalls: readonly VWall[],
): PhraseSegment[] {
  const usable: SpanBox[] = [];
  for (const span of spans) {
    if (span.hidden === true || span.opacity === 0 || span.isArtifact === true) continue;
    const baseText =
      span.actualText !== undefined && span.actualText.length > 0 ? span.actualText : span.text;
    const cleaned = cleanPua(baseText);
    if (cleaned.trim().length === 0) continue;
    const width = estimateSpanWidth(span, cleaned);
    usable.push({
      span,
      text: cleaned,
      x0: span.xPt,
      x1: span.xPt + width,
      y0: span.yPt - span.fontSizePt * 0.85,
      y1: span.yPt + span.fontSizePt * 0.2,
    });
  }

  if (usable.length === 0) return [];

  usable.sort((a, b) => a.span.yPt - b.span.yPt || a.x0 - b.x0);

  // Group into baselines
  const baselineGroups: SpanBox[][] = [];
  for (const item of usable) {
    const lastGroup = baselineGroups[baselineGroups.length - 1];
    if (!lastGroup || !lastGroup[0]) {
      baselineGroups.push([item]);
      continue;
    }
    const anchor = lastGroup[0];
    const maxFs = Math.max(anchor.span.fontSizePt, item.span.fontSizePt);
    if (Math.abs(item.span.yPt - anchor.span.yPt) <= Math.max(1.5, 0.45 * maxFs)) {
      lastGroup.push(item);
    } else {
      baselineGroups.push([item]);
    }
  }

  const phrases: PhraseSegment[] = [];
  let nextId = 1;

  for (const group of baselineGroups) {
    const ordered = [...group].sort((a, b) => a.x0 - b.x0);
    const segments: SpanBox[][] = [];

    for (const item of ordered) {
      const currSeg = segments[segments.length - 1];
      if (!currSeg || currSeg.length === 0) {
        segments.push([item]);
        continue;
      }
      const prev = currSeg[currSeg.length - 1];
      if (!prev) {
        currSeg.push(item);
        continue;
      }
      const maxFs = Math.max(prev.span.fontSizePt, item.span.fontSizePt);
      const gap = item.x0 - prev.x1;
      const smallGap = gap <= Math.max(10, 1.2 * maxFs) && gap >= -maxFs;

      const lineY0 = Math.min(prev.y0, item.y0);
      const lineY1 = Math.max(prev.y1, item.y1);
      const crossesVWall = vWalls.some(
        (wall) =>
          wall.x >= prev.x1 - 1 &&
          wall.x <= item.x0 + 1 &&
          Math.min(lineY1, wall.y1) - Math.max(lineY0, wall.y0) > 1,
      );

      if (smallGap && !crossesVWall) {
        currSeg.push(item);
      } else {
        segments.push([item]);
      }
    }

    for (const seg of segments) {
      let joined = '';
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      let maxFs = 0;

      for (let i = 0; i < seg.length; i++) {
        const s = seg[i];
        if (!s) continue;
        x0 = Math.min(x0, s.x0);
        y0 = Math.min(y0, s.y0);
        x1 = Math.max(x1, s.x1);
        y1 = Math.max(y1, s.y1);
        maxFs = Math.max(maxFs, s.span.fontSizePt);

        const chunk = s.text.trim();
        if (chunk.length === 0) continue;
        if (joined.length === 0) {
          joined = chunk;
        } else {
          const prev = seg[i - 1];
          const gap = prev ? s.x0 - prev.x1 : 999;
          if (gap > Math.max(1.0, 0.16 * s.span.fontSizePt)) {
            joined += ` ${chunk}`;
          } else {
            joined += chunk;
          }
        }
      }

      const normalized = cleanPua(joined).replace(/\s+/g, ' ').trim();
      if (!isValidPhraseText(normalized)) continue;

      phrases.push({
        id: nextId++,
        text: normalized,
        bbox: { x0, y0, x1, y1 },
        fontSizePt: maxFs,
        isRtl: isPredominantlyRtl(normalized),
      });
    }
  }

  return phrases;
}

function overlap1D(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

function isOwnVerticalBorder(wall: VWall, w: PdfA11yBBox): boolean {
  const onEdge = Math.abs(wall.x - w.x0) <= 1.5 || Math.abs(wall.x - w.x1) <= 1.5;
  return onEdge && wall.y0 >= w.y0 - 2 && wall.y1 <= w.y1 + 2;
}

function isOwnHorizontalBorder(wall: HWall, w: PdfA11yBBox): boolean {
  const onEdge = Math.abs(wall.y - w.y0) <= 1.5 || Math.abs(wall.y - w.y1) <= 1.5;
  return onEdge && wall.x0 >= w.x0 - 2 && wall.x1 <= w.x1 + 2;
}

function crossesRulingWall(
  phrase: PdfA11yBBox,
  widgetRect: PdfA11yBBox,
  hWalls: readonly HWall[],
  vWalls: readonly VWall[],
): boolean {
  const corridorY0 = Math.min(phrase.y0, widgetRect.y0);
  const corridorY1 = Math.max(phrase.y1, widgetRect.y1);
  const corridorX0 = Math.min(phrase.x0, widgetRect.x0);
  const corridorX1 = Math.max(phrase.x1, widgetRect.x1);

  // Horizontal separation check against vertical walls
  let gapX0: number | null = null;
  let gapX1: number | null = null;
  if (phrase.x1 <= widgetRect.x0 + 2) {
    gapX0 = phrase.x1 - 1;
    gapX1 = widgetRect.x0 + 1;
  } else if (widgetRect.x1 <= phrase.x0 + 2) {
    gapX0 = widgetRect.x1 - 1;
    gapX1 = phrase.x0 + 1;
  }

  if (gapX0 !== null && gapX1 !== null) {
    for (const wall of vWalls) {
      if (isOwnVerticalBorder(wall, widgetRect)) continue;
      if (wall.x >= gapX0 && wall.x <= gapX1 && overlap1D(corridorY0, corridorY1, wall.y0, wall.y1) > 2) {
        return true;
      }
    }
  }

  // Vertical separation check against horizontal walls
  let gapY0: number | null = null;
  let gapY1: number | null = null;
  if (phrase.y1 <= widgetRect.y0 + 2) {
    gapY0 = phrase.y1 - 1;
    gapY1 = widgetRect.y0 + 1;
  } else if (widgetRect.y1 <= phrase.y0 + 2) {
    gapY0 = widgetRect.y1 - 1;
    gapY1 = phrase.y0 + 1;
  }

  if (gapY0 !== null && gapY1 !== null) {
    for (const wall of hWalls) {
      if (isOwnHorizontalBorder(wall, widgetRect)) continue;
      if (wall.y >= gapY0 && wall.y <= gapY1 && overlap1D(corridorX0, corridorX1, wall.x0, wall.x1) > 2) {
        return true;
      }
    }
  }

  return false;
}

function isPhraseInsideBox(phrase: PdfA11yBBox, box: PdfA11yBBox): boolean {
  const cx = (phrase.x0 + phrase.x1) * 0.5;
  const cy = (phrase.y0 + phrase.y1) * 0.5;
  return cx >= box.x0 - 2 && cx <= box.x1 + 2 && cy >= box.y0 - 2 && cy <= box.y1 + 2;
}

function scoreCandidate(
  widgetIdx: number,
  widget: NonNullable<PdfA11yPageInput['widgets']>[number],
  phraseIdx: number,
  phrase: PhraseSegment,
  isPageRtl: boolean,
  hWalls: readonly HWall[],
  vWalls: readonly VWall[],
): MatchCandidate | null {
  const w = widget.rect;
  const p = phrase.bbox;

  if (widget.value !== undefined && widget.value.trim().length > 0 && phrase.text === widget.value.trim()) {
    return null;
  }

  const isInside = isPhraseInsideBox(p, w);
  const supportsInsideBox =
    widget.fieldType === 'text' ||
    widget.fieldType === 'choice' ||
    widget.fieldType === 'signature' ||
    widget.fieldType === 'button';

  if (isInside && supportsInsideBox) {
    // Check no internal ruling wall cuts through inside the box between phrase and widget top-left
    const rtl = isPageRtl || phrase.isRtl;
    const dx = rtl ? Math.max(0, w.x1 - p.x1) : Math.max(0, p.x0 - w.x0);
    const dy = Math.max(0, p.y0 - w.y0);
    const dist = dx + dy * 1.5;
    return {
      widgetIdx,
      phraseIdx,
      confidence: 0.9,
      distance: dist,
      rule: 'spatial-inside-box',
    };
  }

  if (isInside) {
    return null;
  }

  if (crossesRulingWall(p, w, hWalls, vWalls)) {
    return null;
  }

  const rtl = isPageRtl || phrase.isRtl;
  const wCy = (w.y0 + w.y1) * 0.5;
  const pCy = (p.y0 + p.y1) * 0.5;
  const vOverlap = overlap1D(w.y0 - 4, w.y1 + 4, p.y0, p.y1);
  const hOverlap = overlap1D(w.x0 - 4, w.x1 + 4, p.x0, p.x1);

  if (widget.fieldType === 'checkbox' || widget.fieldType === 'radio') {
    if (vOverlap > 0) {
      if (!rtl) {
        // Primary: right of /Rect
        if (p.x0 >= w.x1 - 4) {
          const gap = Math.max(0, p.x0 - w.x1);
          if (gap <= 160) {
            return {
              widgetIdx,
              phraseIdx,
              confidence: 0.88,
              distance: gap + Math.abs(pCy - wCy) * 1.5,
              rule: 'spatial-checkbox-right',
            };
          }
        }
        // Fallback: left of /Rect
        if (p.x1 <= w.x0 + 4) {
          const gap = Math.max(0, w.x0 - p.x1);
          if (gap <= 100) {
            return {
              widgetIdx,
              phraseIdx,
              confidence: 0.76,
              distance: gap + Math.abs(pCy - wCy) * 1.5,
              rule: 'spatial-checkbox-left',
            };
          }
        }
      } else {
        // RTL Primary: left of /Rect (still emits rule 'spatial-checkbox-right' per spec)
        if (p.x1 <= w.x0 + 4) {
          const gap = Math.max(0, w.x0 - p.x1);
          if (gap <= 160) {
            return {
              widgetIdx,
              phraseIdx,
              confidence: 0.88,
              distance: gap + Math.abs(pCy - wCy) * 1.5,
              rule: 'spatial-checkbox-right',
            };
          }
        }
        if (p.x0 >= w.x1 - 4) {
          const gap = Math.max(0, p.x0 - w.x1);
          if (gap <= 100) {
            return {
              widgetIdx,
              phraseIdx,
              confidence: 0.76,
              distance: gap + Math.abs(pCy - wCy) * 1.5,
              rule: 'spatial-checkbox-left',
            };
          }
        }
      }
    }
  } else {
    // text / choice / signature / button
    if (vOverlap > 0) {
      if (!rtl && p.x1 <= w.x0 + 4) {
        const gap = Math.max(0, w.x0 - p.x1);
        if (gap <= 160) {
          return {
            widgetIdx,
            phraseIdx,
            confidence: 0.82,
            distance: gap + Math.abs(pCy - wCy) * 1.5,
            rule: 'spatial-left',
          };
        }
      } else if (rtl && p.x0 >= w.x1 - 4) {
        const gap = Math.max(0, p.x0 - w.x1);
        if (gap <= 160) {
          return {
            widgetIdx,
            phraseIdx,
            confidence: 0.82,
            distance: gap + Math.abs(pCy - wCy) * 1.5,
            rule: 'spatial-left',
          };
        }
      }
    }
  }

  // Immediately above /Rect (0..24pt, overlapping X)
  if (hOverlap > 0 || Math.abs(p.x0 - w.x0) <= 12) {
    if (p.y1 <= w.y0 + 3) {
      const gap = Math.max(0, w.y0 - p.y1);
      if (gap <= 24) {
        const xPenalty = hOverlap > 0 ? Math.abs(p.x0 - w.x0) * 0.25 : Math.abs(p.x0 - w.x0) + 12;
        return {
          widgetIdx,
          phraseIdx,
          confidence: 0.78,
          distance: gap + xPenalty,
          rule: 'spatial-above',
        };
      }
    }
    // Immediately below underline (0..16pt, overlapping X)
    if (p.y0 >= w.y1 - 3) {
      const gap = Math.max(0, p.y0 - w.y1);
      if (gap <= 16) {
        const xPenalty = hOverlap > 0 ? Math.abs(p.x0 - w.x0) * 0.25 : Math.abs(p.x0 - w.x0) + 12;
        return {
          widgetIdx,
          phraseIdx,
          confidence: 0.78,
          distance: gap + xPenalty,
          rule: 'spatial-below',
        };
      }
    }
  }

  return null;
}

function cleanFieldName(fieldName: string): string {
  const leaf = fieldName.split('.').pop() ?? fieldName;
  const cleaned = cleanPua(leaf)
    .replace(/\[\d+\]/g, ' ')
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned;
}

function genericFieldLabel(fieldType: PdfA11yFieldType): string {
  switch (fieldType) {
    case 'text':
      return 'Text field';
    case 'checkbox':
      return 'Checkbox';
    case 'radio':
      return 'Radio button';
    case 'choice':
      return 'Choice field';
    case 'button':
      return 'Button';
    case 'signature':
      return 'Signature field';
  }
}

export function labelPageWidgets(page: PdfA11yPageInput): readonly PdfA11yLabeledWidget[] {
  const widgets = page.widgets ?? [];
  if (widgets.length === 0) return [];

  const results = new Array<PdfA11yLabeledWidget>(widgets.length);
  const unresolvedIndices: number[] = [];

  for (let i = 0; i < widgets.length; i++) {
    const widget = widgets[i];
    if (!widget) continue;

    const tu = cleanPua(widget.tuLabel ?? '').trim();
    if (tu.length > 0) {
      results[i] = {
        id: widget.id,
        fieldType: widget.fieldType,
        rect: widget.rect,
        label: tu,
        source: 'author',
        confidence: 1,
        rule: 'tu-author',
      };
      continue;
    }

    const contents = cleanPua(widget.contents ?? '').trim();
    if (contents.length > 0) {
      results[i] = {
        id: widget.id,
        fieldType: widget.fieldType,
        rect: widget.rect,
        label: contents,
        source: 'author',
        confidence: 0.95,
        rule: 'contents-author',
      };
      continue;
    }

    unresolvedIndices.push(i);
  }

  if (unresolvedIndices.length > 0) {
    const { hWalls, vWalls } = extractWalls(page.graphics ?? []);
    const phrases = assembleRulingBoundedPhrases(page.spans, vWalls);
    const pageText = phrases.map((p) => p.text).join(' ');
    const isPageRtl = isPredominantlyRtl(pageText);

    const candidates: MatchCandidate[] = [];
    for (const wIdx of unresolvedIndices) {
      const widget = widgets[wIdx];
      if (!widget) continue;
      for (let pIdx = 0; pIdx < phrases.length; pIdx++) {
        const phrase = phrases[pIdx];
        if (!phrase) continue;
        const cand = scoreCandidate(wIdx, widget, pIdx, phrase, isPageRtl, hWalls, vWalls);
        if (cand) {
          candidates.push(cand);
        }
      }
    }

    // Strict 1-to-1 greedy assignment by highest confidence, then lowest distance
    candidates.sort(
      (a, b) =>
        b.confidence - a.confidence ||
        a.distance - b.distance ||
        a.widgetIdx - b.widgetIdx ||
        a.phraseIdx - b.phraseIdx,
    );

    const matchedWidgets = new Set<number>();
    const matchedPhrases = new Set<number>();

    for (const cand of candidates) {
      if (matchedWidgets.has(cand.widgetIdx) || matchedPhrases.has(cand.phraseIdx)) continue;
      const widget = widgets[cand.widgetIdx];
      const phrase = phrases[cand.phraseIdx];
      if (!widget || !phrase) continue;

      matchedWidgets.add(cand.widgetIdx);
      matchedPhrases.add(cand.phraseIdx);
      results[cand.widgetIdx] = {
        id: widget.id,
        fieldType: widget.fieldType,
        rect: widget.rect,
        label: phrase.text,
        source: 'inferred',
        confidence: cand.confidence,
        rule: cand.rule,
      };
    }

    // Fallback for any still-unmatched widgets
    for (const wIdx of unresolvedIndices) {
      if (matchedWidgets.has(wIdx)) continue;
      const widget = widgets[wIdx];
      if (!widget) continue;

      const cleanedName = widget.fieldName !== undefined ? cleanFieldName(widget.fieldName) : '';
      if (cleanedName.length > 0) {
        results[wIdx] = {
          id: widget.id,
          fieldType: widget.fieldType,
          rect: widget.rect,
          label: cleanedName,
          source: 'field-name',
          confidence: 0.4,
          rule: 'field-name-fallback',
        };
      } else {
        results[wIdx] = {
          id: widget.id,
          fieldType: widget.fieldType,
          rect: widget.rect,
          label: genericFieldLabel(widget.fieldType),
          source: 'generic',
          confidence: 0.2,
          rule: 'generic-fallback',
        };
      }
    }
  }

  return results;
}
