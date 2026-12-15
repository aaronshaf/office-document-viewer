import type { PdfA11yBBox, PdfA11yPageInput, PdfA11yRuleOrRect, PdfA11ySpanInput, PdfA11yWidgetInput } from '../types.js';

/** Structural subset of PDF.js `page.getTextContent()` items (no import from `pdfjs-dist`). */
export interface PdfJsTextContentLike {
  readonly items: readonly PdfJsTextItemLike[];
}

export interface PdfJsTextItemLike {
  readonly str: string;
  /** PDF user-space transform `[a, b, c, d, tx, ty]` (bottom-up Y). */
  readonly transform: readonly [number, number, number, number, number, number];
  readonly width?: number;
  readonly height?: number;
  readonly fontName?: string;
  readonly dir?: 'ltr' | 'rtl' | string;
  readonly hasEOL?: boolean;
}

/** Structural subset of PDF.js `page.getAnnotations()`. */
export interface PdfJsAnnotationLike {
  readonly annotationType?: number;
  readonly subtype?: string;
  readonly rect?: readonly [number, number, number, number];
  readonly fieldType?: string;
  readonly fieldName?: string;
  readonly fieldValue?: string | boolean;
  readonly alternativeText?: string;
  readonly contentsObj?: { readonly str?: string };
  readonly checkBox?: boolean;
  readonly radioButton?: boolean;
  readonly readOnly?: boolean;
  readonly id?: string;
}

/** Structural subset of PDF.js `page.getViewport({ scale: 1 })`. */
export interface PdfJsViewportLike {
  readonly width: number;
  readonly height: number;
}

const r3 = (n: number): number => Math.round(n * 1000) / 1000;

function bottomUpRectToTopDown(rect: readonly [number, number, number, number], heightPt: number): PdfA11yBBox {
  const x0 = Math.min(rect[0], rect[2]);
  const x1 = Math.max(rect[0], rect[2]);
  const yLow = Math.min(rect[1], rect[3]);
  const yHigh = Math.max(rect[1], rect[3]);
  return {
    x0: r3(x0),
    y0: r3(heightPt - yHigh),
    x1: r3(x1),
    y1: r3(heightPt - yLow),
  };
}

function widgetFieldType(annot: PdfJsAnnotationLike): PdfA11yWidgetInput['fieldType'] {
  if (annot.checkBox === true) return 'checkbox';
  if (annot.radioButton === true) return 'radio';
  const ft = annot.fieldType ?? '';
  if (ft === 'Tx') return 'text';
  if (ft === 'Btn') return 'button';
  if (ft === 'Ch') return 'choice';
  if (ft === 'Sig') return 'signature';
  return 'text';
}

let spanSeq = 0;

/**
 * Maps a PDF.js page snapshot into canonical top-down `PdfA11yPageInput` (no `pdfjs-dist` import).
 */
export function fromPdfJsPage(args: {
  readonly pageNumber: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly textContent: PdfJsTextContentLike;
  readonly annotations?: readonly PdfJsAnnotationLike[];
  readonly graphics?: readonly PdfA11yRuleOrRect[];
}): PdfA11yPageInput {
  const { pageNumber, widthPt, heightPt, textContent, annotations, graphics } = args;
  const spans: PdfA11ySpanInput[] = [];

  for (const item of textContent.items) {
    const text = item.str;
    if (text === '') continue;
    const [a, b, , , tx, ty] = item.transform;
    const fontSizePt = r3(Math.hypot(a, b));
    let rotationDeg = (Math.atan2(b, a) * 180) / Math.PI;
    if (Math.abs(rotationDeg) < 0.01) rotationDeg = 0;
    spanSeq += 1;
    spans.push({
      id: `pdfjs-span-${pageNumber}-${spanSeq}`,
      text,
      xPt: r3(tx),
      yPt: r3(heightPt - ty),
      fontSizePt,
      ...(item.width !== undefined ? { widthPt: r3(item.width) } : {}),
      ...(item.fontName !== undefined ? { fontFamily: item.fontName } : {}),
      ...(rotationDeg !== 0 ? { rotationDeg: r3(rotationDeg) } : {}),
      ...(item.dir === 'rtl' ? { lang: 'und' } : {}),
    });
  }

  const widgets: PdfA11yWidgetInput[] = [];
  for (const annot of annotations ?? []) {
    if (annot.rect === undefined) continue;
    const isWidget =
      annot.subtype === 'Widget' ||
      annot.fieldType !== undefined ||
      annot.checkBox === true ||
      annot.radioButton === true;
    if (!isWidget) continue;
    const id = annot.id ?? `pdfjs-widget-${pageNumber}-${widgets.length + 1}`;
    const rect = bottomUpRectToTopDown(annot.rect, heightPt);
    const tu =
      annot.alternativeText ??
      (annot.contentsObj?.str !== undefined && annot.contentsObj.str !== '' ? annot.contentsObj.str : undefined);
    widgets.push({
      id,
      rect,
      fieldType: widgetFieldType(annot),
      ...(annot.fieldName !== undefined ? { fieldName: annot.fieldName } : {}),
      ...(tu !== undefined ? { tuLabel: tu } : {}),
      ...(annot.contentsObj?.str !== undefined ? { contents: annot.contentsObj.str } : {}),
      ...(typeof annot.fieldValue === 'string' ? { value: annot.fieldValue } : {}),
      ...(typeof annot.fieldValue === 'boolean' ? { checked: annot.fieldValue } : {}),
      ...(annot.readOnly === true ? { readOnly: true } : {}),
    });
  }

  return {
    pageNumber,
    widthPt,
    heightPt,
    spans,
    ...(graphics !== undefined && graphics.length > 0 ? { graphics } : {}),
    ...(widgets.length > 0 ? { widgets } : {}),
  };
}