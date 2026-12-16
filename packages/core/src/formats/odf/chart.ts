import type { ChartKind, ChartNode, ChartSeries } from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { childElements, getAttr, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';

const CHART_NS = 'urn:oasis:names:tc:opendocument:xmlns:chart:1.0';
const MAX_REPEAT = 10000;

const ch = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, CHART_NS, name);
const st = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.style, name);
const dr = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.draw, name);
const tb = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.table, name);

interface ChartStyleInfo {
  readonly stacked?: boolean;
  readonly percentage?: boolean;
  readonly vertical?: boolean;
  readonly logarithmic?: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly reverseDirection?: boolean;
  readonly angleOffset?: number;
  readonly treatEmptyCells?: 'gap' | 'zero' | 'span';
  readonly dataLabelNumber?: string;
  readonly fillColor?: string;
}

function parseBool(v: string | undefined): boolean | undefined {
  if (v === 'true') return true;
  if (v === 'false') return false;
  return undefined;
}

function parseFinite(v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : undefined;
}

function collectChartStyles(root: XmlElement): Map<string, ChartStyleInfo> {
  const map = new Map<string, ChartStyleInfo>();
  for (const container of childElements(root, ODF_NS.office)) {
    if (container.localName !== 'styles' && container.localName !== 'automatic-styles') continue;
    for (const style of childElements(container, ODF_NS.style, 'style')) {
      const name = st(style, 'name');
      if (name === undefined || name === '') continue;
      const chartProps = childElements(style, ODF_NS.style, 'chart-properties')[0];
      const graphicProps = childElements(style, ODF_NS.style, 'graphic-properties')[0];

      const stacked = parseBool(ch(chartProps, 'stacked'));
      const percentage = parseBool(ch(chartProps, 'percentage'));
      const vertical = parseBool(ch(chartProps, 'vertical'));
      const logarithmic = parseBool(ch(chartProps, 'logarithmic'));
      const minimum = parseFinite(ch(chartProps, 'minimum'));
      const maximum = parseFinite(ch(chartProps, 'maximum'));
      const reverseDirection = parseBool(ch(chartProps, 'reverse-direction'));
      const angleOffset = parseFinite(ch(chartProps, 'angle-offset'));
      const emptyRaw = ch(chartProps, 'treat-empty-cells');
      const treatEmptyCells: ChartStyleInfo['treatEmptyCells'] =
        emptyRaw === 'leave-gap' ? 'gap' : emptyRaw === 'use-zero' ? 'zero' : emptyRaw === 'ignore' ? 'span' : undefined;
      const dataLabelNumber = ch(chartProps, 'data-label-number');

      const fill = dr(graphicProps, 'fill');
      const fillColor = fill === 'none' ? undefined : sanitizeCssColor(dr(graphicProps, 'fill-color'));

      map.set(name, {
        ...(stacked !== undefined ? { stacked } : {}),
        ...(percentage !== undefined ? { percentage } : {}),
        ...(vertical !== undefined ? { vertical } : {}),
        ...(logarithmic !== undefined ? { logarithmic } : {}),
        ...(minimum !== undefined ? { minimum } : {}),
        ...(maximum !== undefined ? { maximum } : {}),
        ...(reverseDirection !== undefined ? { reverseDirection } : {}),
        ...(angleOffset !== undefined ? { angleOffset } : {}),
        ...(treatEmptyCells !== undefined ? { treatEmptyCells } : {}),
        ...(dataLabelNumber !== undefined ? { dataLabelNumber } : {}),
        ...(fillColor !== undefined ? { fillColor } : {}),
      });
    }
  }
  return map;
}

function mapChartClass(cls: string | undefined, vertical: boolean | undefined): ChartKind {
  switch (cls) {
    case 'chart:bar':
      return vertical === true ? 'bar' : 'column';
    case 'chart:line':
      return 'line';
    case 'chart:circle':
      return 'pie';
    case 'chart:ring':
      return 'doughnut';
    case 'chart:area':
      return 'area';
    case 'chart:scatter':
      return 'scatter';
    case 'chart:radar':
    case 'chart:filled-radar':
      return 'radar';
    case 'chart:bubble':
      return 'bubble';
    default:
      return 'column';
  }
}

function mapLegendPosition(pos: string | undefined): ChartNode['legendPosition'] {
  switch (pos) {
    case 'start':
    case 'top-start':
    case 'bottom-start':
      return 'left';
    case 'end':
    case 'top-end':
    case 'bottom-end':
      return 'right';
    case 'top':
      return 'top';
    case 'bottom':
      return 'bottom';
    default:
      return 'left';
  }
}

function readTitleText(parent: XmlElement): string | undefined {
  const titleEl = childElements(parent, CHART_NS, 'title')[0];
  if (titleEl === undefined) return undefined;
  const paras = childElements(titleEl, ODF_NS.text, 'p');
  const txt = (paras.length > 0 ? paras.map((p) => textContent(p)).join(' ') : textContent(titleEl)).trim();
  return txt === '' ? undefined : txt;
}

interface LocalTableData {
  readonly headerRow: readonly string[];
  readonly rows: readonly (readonly (string | undefined)[])[];
  readonly numericRows: readonly (readonly (number | undefined)[])[];
}

function readRowCells(row: XmlElement): { texts: (string | undefined)[]; nums: (number | undefined)[] } {
  const texts: (string | undefined)[] = [];
  const nums: (number | undefined)[] = [];
  for (const cell of row.children) {
    if (cell.type !== 'element' || cell.ns !== ODF_NS.table) continue;
    if (cell.localName !== 'table-cell' && cell.localName !== 'covered-table-cell') continue;
    const repRaw = Number.parseInt(tb(cell, 'number-columns-repeated') ?? '1', 10);
    const repeat = Number.isFinite(repRaw) && repRaw >= 1 ? Math.min(repRaw, 256) : 1;

    let textVal: string | undefined;
    let numVal: number | undefined;
    if (cell.localName === 'table-cell') {
      const pTexts = childElements(cell, ODF_NS.text, 'p')
        .map((p) => textContent(p))
        .join(' ')
        .trim();
      const rawOfficeVal = getAttr(cell, ODF_NS.office, 'value');
      const rawStrVal = getAttr(cell, ODF_NS.office, 'string-value');
      const chosenText = pTexts !== '' ? pTexts : (rawStrVal ?? '');
      if (chosenText !== '') textVal = chosenText;

      if (rawOfficeVal !== undefined) {
        const n = Number.parseFloat(rawOfficeVal);
        if (Number.isFinite(n)) numVal = n;
      } else if (pTexts !== '') {
        const n = Number.parseFloat(pTexts);
        if (Number.isFinite(n) && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(pTexts)) {
          numVal = n;
        }
      }
    }

    for (let i = 0; i < repeat; i++) {
      texts.push(textVal);
      nums.push(numVal);
    }
  }
  return { texts, nums };
}

function parseLocalTable(chartEl: XmlElement): LocalTableData {
  const tableEl = childElements(chartEl, ODF_NS.table, 'table')[0];
  if (tableEl === undefined) return { headerRow: [], rows: [], numericRows: [] };

  const headerRows: XmlElement[] = [];
  const dataRowEls: XmlElement[] = [];

  for (const child of tableEl.children) {
    if (child.type !== 'element' || child.ns !== ODF_NS.table) continue;
    if (child.localName === 'table-header-rows') {
      for (const r of childElements(child, ODF_NS.table, 'table-row')) headerRows.push(r);
    } else if (child.localName === 'table-row') {
      dataRowEls.push(child);
    }
  }

  let headerRow: (string | undefined)[] = [];
  if (headerRows.length > 0) {
    headerRow = readRowCells(headerRows[0] as XmlElement).texts;
  } else if (dataRowEls.length > 0) {
    headerRow = readRowCells(dataRowEls.shift() as XmlElement).texts;
  }

  const rows: (string | undefined)[][] = [];
  const numericRows: (number | undefined)[][] = [];
  for (const rowEl of dataRowEls) {
    const { texts, nums } = readRowCells(rowEl);
    rows.push(texts);
    numericRows.push(nums);
  }

  return {
    headerRow: headerRow.map((h) => h ?? ''),
    rows,
    numericRows,
  };
}

/** Parses a column index (0-based) from a cell range like `local-table.$B$2:$B$5` or `B2:B5`. */
function parseRangeColumnIndex(rangeAddr: string | undefined): number | undefined {
  if (rangeAddr === undefined) return undefined;
  const first = rangeAddr.split(/[\s;]/)[0] ?? '';
  const m = /(?:^|\.)\$?([A-Za-z]+)\$?\d+/.exec(first);
  if (m === null) return undefined;
  const letters = (m[1] as string).toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

/** Symmetric error-bar magnitudes from `chart:error-indicator` (ODF 1.3 §20.43–§20.49). */
function errorBarsForSeries(serEl: XmlElement, values: readonly number[]): number[] | undefined {
  const indicator = childElements(serEl, CHART_NS, 'error-indicator')[0];
  if (indicator === undefined || values.length === 0) return undefined;
  const category = (ch(indicator, 'error-category') ?? 'constant').trim();
  if (category === 'none' || category === '') return undefined;

  let mags: number[] | undefined;
  if (category === 'percentage') {
    const pct = parseFinite(ch(indicator, 'error-percentage'));
    if (pct === undefined || pct === 0) return undefined;
    const frac = Math.abs(pct) / 100;
    mags = values.map((v) => Math.abs(v) * frac);
  } else if (category === 'constant' || category === 'error-margin') {
    const upper = parseFinite(ch(indicator, 'error-upper-limit'));
    const lower = parseFinite(ch(indicator, 'error-lower-limit'));
    const mag = upper !== undefined ? Math.abs(upper) : lower !== undefined ? Math.abs(lower) : undefined;
    if (mag === undefined || mag === 0) return undefined;
    mags = values.map(() => mag);
  } else if (category === 'standard-deviation' || category === 'variance') {
    const n = values.length;
    const mean = values.reduce((sum, v) => sum + v, 0) / n;
    const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / n;
    const mag = category === 'variance' ? variance : Math.sqrt(variance);
    if (!(mag > 0)) return undefined;
    mags = values.map(() => mag);
  }
  if (mags === undefined || !mags.some((n) => n > 0)) return undefined;
  return mags.map((n) => Number(n.toFixed(6)));
}

function formatLinearCoeff(n: number): string {
  const rounded = Math.round(n * 1000) / 1000;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

/** Linear `chart:regression-curve` overlay. The series name is the fitted equation. */
function linearRegressionSeries(serEl: XmlElement, values: readonly number[]): ChartSeries | undefined {
  const curve = childElements(serEl, CHART_NS, 'regression-curve')[0];
  if (curve === undefined) return undefined;
  const type = (ch(curve, 'regression-type') ?? 'linear').trim();
  if (type !== 'linear' || values.length < 2) return undefined;

  const n = values.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;
  for (let i = 0; i < n; i += 1) {
    const y = values[i] ?? 0;
    sumX += i;
    sumY += y;
    sumXY += i * y;
    sumX2 += i * i;
  }
  const den = n * sumX2 - sumX * sumX;
  if (den === 0) return undefined;
  const slope = (n * sumXY - sumX * sumY) / den;
  const intercept = (sumY - slope * sumX) / n;
  if (!Number.isFinite(slope) || !Number.isFinite(intercept)) return undefined;
  const points = values.map((_, i) => Number((intercept + slope * i).toFixed(6)));
  const equation =
    Math.abs(intercept) < 5e-4
      ? `y = ${formatLinearCoeff(slope)}x`
      : `y = ${formatLinearCoeff(slope)}x ${intercept < 0 ? '-' : '+'} ${formatLinearCoeff(Math.abs(intercept))}`;
  return { name: equation, values: points };
}

function findChartElement(root: XmlElement): XmlElement | undefined {
  if (root.ns === CHART_NS && root.localName === 'chart') return root;
  const body = childElements(root, ODF_NS.office, 'body')[0];
  const officeChart = body !== undefined ? childElements(body, ODF_NS.office, 'chart')[0] : childElements(root, ODF_NS.office, 'chart')[0];
  if (officeChart !== undefined) return childElements(officeChart, CHART_NS, 'chart')[0];
  return childElements(root, CHART_NS, 'chart')[0];
}

/**
 * Parses an ODF embedded chart subdocument (`Object N/content.xml`) into a `ChartNode`.
 * Returns `undefined` when the XML does not contain a `chart:chart` element.
 */
export function parseOdfChart(
  xml: string,
  options?: { readonly widthPt?: number; readonly heightPt?: number; readonly alt?: string },
): ChartNode | undefined {
  let root: XmlElement;
  try {
    root = parseXml(xml, 'chart/content.xml');
  } catch {
    return undefined;
  }

  const chartEl = findChartElement(root);
  if (chartEl === undefined) return undefined;

  const styles = collectChartStyles(root);
  const plotArea = childElements(chartEl, CHART_NS, 'plot-area')[0];
  const chartStyle = styles.get(ch(chartEl, 'style-name') ?? '');
  const plotStyle = styles.get(ch(plotArea, 'style-name') ?? '');

  const vertical = plotStyle?.vertical ?? chartStyle?.vertical;
  const stacked = plotStyle?.stacked ?? chartStyle?.stacked;
  const percentage = plotStyle?.percentage ?? chartStyle?.percentage;
  const treatEmptyCells = plotStyle?.treatEmptyCells ?? chartStyle?.treatEmptyCells;
  const angleOffset = plotStyle?.angleOffset ?? chartStyle?.angleOffset;

  const chartClass = ch(chartEl, 'class');
  const chartKind = mapChartClass(chartClass, vertical);

  let grouping: ChartNode['grouping'];
  if (percentage === true) grouping = 'percentStacked';
  else if (stacked === true) grouping = 'stacked';
  else if (stacked === false && percentage === false) grouping = 'clustered';

  const title = readTitleText(chartEl);
  const legendEl = childElements(chartEl, CHART_NS, 'legend')[0];
  const legendPosition: ChartNode['legendPosition'] =
    legendEl === undefined ? 'none' : mapLegendPosition(ch(legendEl, 'legend-position'));

  let xAxisTitle: string | undefined;
  let yAxisTitle: string | undefined;
  let logBase: number | undefined;
  let axisMin: number | undefined;
  let axisMax: number | undefined;
  let reverseAxis: boolean | undefined;

  if (plotArea !== undefined) {
    for (const axis of childElements(plotArea, CHART_NS, 'axis')) {
      const dim = ch(axis, 'dimension');
      const axStyle = styles.get(ch(axis, 'style-name') ?? '');
      if (dim === 'x') {
        xAxisTitle ??= readTitleText(axis);
      } else if (dim === 'y') {
        yAxisTitle ??= readTitleText(axis);
        if (logBase === undefined && axStyle?.logarithmic === true) logBase = 10;
        if (axisMin === undefined && axStyle?.minimum !== undefined) axisMin = axStyle.minimum;
        if (axisMax === undefined && axStyle?.maximum !== undefined) axisMax = axStyle.maximum;
        if (reverseAxis === undefined && axStyle?.reverseDirection === true) reverseAxis = true;
      }
    }
  }

  const localTable = parseLocalTable(chartEl);
  const categories = localTable.rows.map((r, idx) => r[0] ?? String(idx + 1));

  const seriesEls = plotArea === undefined ? [] : childElements(plotArea, CHART_NS, 'series');
  const primarySeries: ChartSeries[] = [];
  const secondarySeries: ChartSeries[] = [];
  const trendlines: ChartSeries[] = [];
  let secondaryChartKind: ChartKind | undefined;
  let showDataLabels = (plotStyle?.dataLabelNumber !== undefined && plotStyle.dataLabelNumber !== 'none')
    || (chartStyle?.dataLabelNumber !== undefined && chartStyle.dataLabelNumber !== 'none');

  seriesEls.forEach((serEl, idx) => {
    const serStyle = styles.get(ch(serEl, 'style-name') ?? '');
    if (serStyle?.dataLabelNumber !== undefined && serStyle.dataLabelNumber !== 'none') {
      showDataLabels = true;
    }

    const rangeCol = parseRangeColumnIndex(ch(serEl, 'values-cell-range-address'));
    const colIdx = rangeCol !== undefined && rangeCol >= 0 ? rangeCol : idx + 1;
    const labelCol = parseRangeColumnIndex(ch(serEl, 'label-cell-address'));
    const nameFromTable = localTable.headerRow[labelCol ?? colIdx];
    const name = nameFromTable !== undefined && nameFromTable !== '' ? nameFromTable : `Series ${idx + 1}`;

    const values: number[] = [];
    const blankIndices: number[] = [];
    localTable.numericRows.forEach((row, rIdx) => {
      const v = row[colIdx];
      if (v === undefined || !Number.isFinite(v)) {
        blankIndices.push(rIdx);
        values.push(0);
      } else {
        values.push(v);
      }
    });

    const pointColors: (string | undefined)[] = [];
    const pointLabels: (string | undefined)[] = [];
    let ptIdx = 0;
    for (const child of serEl.children) {
      if (child.type !== 'element' || child.ns !== CHART_NS) continue;
      if (child.localName === 'data-point') {
        const repRaw = Number.parseInt(ch(child, 'repeated') ?? '1', 10);
        const repeat = Number.isFinite(repRaw) && repRaw >= 1 ? Math.min(repRaw, MAX_REPEAT) : 1;
        const ptStyle = styles.get(ch(child, 'style-name') ?? '');
        const lblEl = childElements(child, CHART_NS, 'data-label')[0];
        const lblText = lblEl !== undefined ? textContent(lblEl).trim() : '';
        if (lblEl !== undefined) showDataLabels = true;
        for (let r = 0; r < repeat; r++) {
          if (ptStyle?.fillColor !== undefined) pointColors[ptIdx] = ptStyle.fillColor;
          if (lblText !== '') pointLabels[ptIdx] = lblText;
          ptIdx++;
        }
      } else if (child.localName === 'data-label') {
        showDataLabels = true;
      }
    }

    const errorBars = errorBarsForSeries(serEl, values);
    const trend = linearRegressionSeries(serEl, values);
    if (trend !== undefined) trendlines.push(trend);

    const serObj: ChartSeries = {
      name,
      values,
      ...(serStyle?.fillColor !== undefined ? { color: serStyle.fillColor } : {}),
      ...(pointColors.some((c) => c !== undefined) ? { pointColors } : {}),
      ...(pointLabels.some((l) => l !== undefined) ? { pointLabels } : {}),
      ...(blankIndices.length > 0 ? { blankIndices } : {}),
      ...(errorBars !== undefined ? { errorBars } : {}),
    };

    const serClass = ch(serEl, 'class');
    const serKind = serClass !== undefined ? mapChartClass(serClass, serStyle?.vertical ?? vertical) : chartKind;
    if (serKind !== chartKind) {
      secondaryChartKind ??= serKind;
      secondarySeries.push(serObj);
    } else {
      primarySeries.push(serObj);
    }
  });

  if (trendlines.length > 0) {
    if (secondaryChartKind === undefined) secondaryChartKind = 'line';
    secondarySeries.push(...trendlines);
  }

  // Fallback: if no chart:series elements were present, synthesize series from local-table columns.
  if (seriesEls.length === 0 && localTable.headerRow.length > 1) {
    for (let colIdx = 1; colIdx < localTable.headerRow.length; colIdx++) {
      const name = localTable.headerRow[colIdx] || `Series ${colIdx}`;
      const values: number[] = [];
      const blankIndices: number[] = [];
      localTable.numericRows.forEach((row, rIdx) => {
        const v = row[colIdx];
        if (v === undefined || !Number.isFinite(v)) {
          blankIndices.push(rIdx);
          values.push(0);
        } else {
          values.push(v);
        }
      });
      primarySeries.push({
        name,
        values,
        ...(blankIndices.length > 0 ? { blankIndices } : {}),
      });
    }
  }

  let firstSliceAngleDeg: number | undefined;
  if (angleOffset !== undefined && (chartKind === 'pie' || chartKind === 'doughnut')) {
    firstSliceAngleDeg = ((90 - angleOffset) % 360 + 360) % 360;
  }

  return {
    kind: 'chart',
    chartKind,
    ...(title !== undefined ? { title } : {}),
    categories,
    series: primarySeries,
    ...(options?.widthPt !== undefined ? { widthPt: options.widthPt } : {}),
    ...(options?.heightPt !== undefined ? { heightPt: options.heightPt } : {}),
    alt: options?.alt ?? title ?? 'Chart',
    ...(showDataLabels ? { showDataLabels: true } : {}),
    ...(grouping !== undefined ? { grouping } : {}),
    ...(legendPosition !== undefined ? { legendPosition } : {}),
    ...(xAxisTitle !== undefined ? { xAxisTitle } : {}),
    ...(yAxisTitle !== undefined ? { yAxisTitle } : {}),
    ...(secondarySeries.length > 0 && secondaryChartKind !== undefined ? { secondarySeries, secondaryChartKind } : {}),
    ...(reverseAxis ? { reverseAxis: true } : {}),
    ...(firstSliceAngleDeg !== undefined ? { firstSliceAngleDeg } : {}),
    ...(treatEmptyCells !== undefined ? { dispBlanksAs: treatEmptyCells } : {}),
    ...(logBase !== undefined ? { logBase } : {}),
    ...(axisMin !== undefined ? { axisMin } : {}),
    ...(axisMax !== undefined ? { axisMax } : {}),
  };
}
