import type { BlockNode, ListItemMeta, RunStyle } from '../../ir/types.js';
import { getAttr, type XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';
import type { ListLevelDef } from './styles.js';
import { applyTextLayer } from './styles.js';
import {
  tx,
  type BuildParagraphFn,
  type ListFrame,
  type OdtCtx,
  type ParagraphOptions,
  type ParseBlockElementFn,
} from './odtTypes.js';

function alpha(n: number, upper: boolean): string {
  let s = '';
  let v = n;
  while (v > 0) {
    v -= 1;
    s = String.fromCharCode((upper ? 65 : 97) + (v % 26)) + s;
    v = Math.floor(v / 26);
  }
  return s;
}

function roman(n: number, upper: boolean): string {
  const table: Array<[number, string]> = [
    [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
  ];
  let s = '';
  let v = n;
  for (const [value, sym] of table) {
    while (v >= value) {
      s += sym;
      v -= value;
    }
  }
  return upper ? s.toUpperCase() : s;
}

function formatNumber(n: number, fmt: string): string {
  if (n < 1) return String(n);
  switch (fmt) {
    case 'a':
      return alpha(n, false);
    case 'A':
      return alpha(n, true);
    case 'i':
      return n < 4000 ? roman(n, false) : String(n);
    case 'I':
      return n < 4000 ? roman(n, true) : String(n);
    default:
      return String(n);
  }
}

function levelDefOf(ctx: OdtCtx, styleName: string | undefined, level: number): ListLevelDef | undefined {
  const style = ctx.styles.listStyle(styleName, ctx.scope);
  if (style === undefined) return undefined;
  const exact = style.levels.get(level);
  if (exact !== undefined) return exact;
  for (let l = level - 1; l >= 0; l--) {
    const d = style.levels.get(l);
    if (d !== undefined) return d;
  }
  return undefined;
}

/**
 * Run formatting of a list level's label (ODF 1.4 Part 3 §16.34 text:list-level-style-number): the named
 * text style from `text:style-name`, then the level's own `style:text-properties`. The label's font size
 * sets the height of the first line of the item, so a large chapter number (for example 96pt) is part of
 * the line box even though the heading text is small.
 */
function listLevelMarkerStyle(ctx: OdtCtx, def: ListLevelDef | undefined): RunStyle | undefined {
  if (def === undefined) return undefined;
  let style: RunStyle = {};
  if (def.textStyleName !== undefined) {
    style = applyTextLayer(style, ctx.styles.resolve('text', def.textStyleName, ctx.scope).text);
  }
  if (def.textLayer !== undefined) style = applyTextLayer(style, def.textLayer);
  return Object.keys(style).length > 0 ? style : undefined;
}

function listMetaFor(ctx: OdtCtx, frame: ListFrame, counters: number[], styleName: string | undefined): { meta: ListItemMeta; level: ListLevelDef | undefined } {
  const def = levelDefOf(ctx, styleName, frame.level);
  const markerStyle = listLevelMarkerStyle(ctx, def);
  if (def === undefined || def.kind !== 'number') {
    return {
      meta: {
        listId: frame.listId,
        level: frame.level,
        ordered: false,
        markerText: def?.kind === 'bullet' ? def.bulletChar : '•',
        ...(markerStyle !== undefined ? { markerStyle } : {}),
      },
      level: def,
    };
  }
  const parts: string[] = [];
  const from = Math.max(0, frame.level - def.displayLevels + 1);
  for (let l = from; l <= frame.level; l++) {
    const d = levelDefOf(ctx, styleName, l) ?? def;
    parts.push(formatNumber(counters[l] ?? d.startValue, l === frame.level ? def.numFormat : d.numFormat));
  }
  const ordered = def.numFormat !== '';
  const marker = ordered ? `${def.prefix}${parts.join('.')}${def.suffix}` : `${def.prefix}${def.suffix}`;
  return {
    meta: {
      listId: frame.listId,
      level: frame.level,
      ordered,
      markerText: marker,
      ...(markerStyle !== undefined ? { markerStyle } : {}),
    },
    level: def,
  };
}

export function headingOutlineMeta(el: XmlElement, ctx: OdtCtx): ParagraphOptions['list'] {
  if (tx(el, 'is-list-header') === 'true') return undefined;
  const outlineStyle = ctx.styles.outlineStyle;
  if (outlineStyle === undefined) return undefined;
  const styleName = tx(el, 'style-name');
  if (styleName !== undefined && ctx.styles.resolve('paragraph', styleName, ctx.scope).listStyleName !== undefined) {
    return undefined;
  }
  const rawLvl = Number.parseInt(tx(el, 'outline-level') ?? '1', 10);
  const level = Number.isFinite(rawLvl) && rawLvl >= 1 ? Math.min(rawLvl, 10) - 1 : 0;
  const def = outlineStyle.levels.get(level);
  if (def === undefined || def.numFormat === '') return undefined;

  const restart = tx(el, 'restart-numbering') === 'true';
  const override = Number.parseInt(tx(el, 'start-value') ?? '', 10);
  const counters = ctx.outlineCounters;
  counters.length = level + 1;
  const prev = restart ? undefined : counters[level];
  const value = Number.isFinite(override) ? override : prev === undefined ? def.startValue : prev + 1;
  counters[level] = value;

  const parts: string[] = [];
  const from = Math.max(0, level - def.displayLevels + 1);
  for (let l = from; l <= level; l++) {
    const d = outlineStyle.levels.get(l) ?? def;
    parts.push(formatNumber(counters[l] ?? d.startValue, l === level ? def.numFormat : d.numFormat));
  }
  const markerText = `${def.prefix}${parts.join('.')}${def.suffix}`;
  const markerStyle = listLevelMarkerStyle(ctx, def);
  return {
    meta: {
      listId: '__outline__',
      level,
      ordered: true,
      markerText,
      start: value,
      ...(markerStyle !== undefined ? { markerStyle } : {}),
    },
    level: def,
  };
}

export function parseNumberedParagraph(el: XmlElement, ctx: OdtCtx, out: BlockNode[], buildParagraph: BuildParagraphFn): void {
  const styleName = tx(el, 'style-name');
  const listId = tx(el, 'list-id') ?? styleName ?? 'numbered-para-default';
  const rawLvl = Number.parseInt(tx(el, 'level') ?? '1', 10);
  const level = Number.isFinite(rawLvl) && rawLvl >= 1 ? Math.min(rawLvl, 10) - 1 : 0;
  let counters = ctx.lists.get(listId);
  if (counters === undefined) {
    counters = [];
    ctx.lists.set(listId, counters);
  }
  const def = levelDefOf(ctx, styleName, level);
  const override = Number.parseInt(tx(el, 'start-value') ?? '', 10);
  counters.length = level + 1;
  const prev = counters[level];
  const value = Number.isFinite(override) ? override : prev === undefined ? (def?.startValue ?? 1) : prev + 1;
  counters[level] = value;

  for (const c of el.children) {
    if (c.type !== 'element' || c.ns !== ODF_NS.text) continue;
    if (c.localName === 'p' || c.localName === 'h') {
      const paraStyle = ctx.styles.resolve('paragraph', tx(c, 'style-name'), ctx.scope);
      const effectiveStyle = styleName ?? paraStyle.listStyleName;
      const frame: ListFrame = { listId, styleName: effectiveStyle, level };
      out.push(...buildParagraph(c, ctx, { ...(c.localName === 'h' ? { heading: true } : {}), list: listMetaFor(ctx, frame, counters, effectiveStyle) }));
    }
  }
}

export function parseList(el: XmlElement, ctx: OdtCtx, out: BlockNode[], parent: ListFrame | undefined, callbacks: { readonly buildParagraph: BuildParagraphFn; readonly parseBlockElement: ParseBlockElementFn }): void {
  const ownStyle = tx(el, 'style-name');
  let frame: ListFrame;
  if (parent === undefined) {
    const xmlId = getAttr(el, ODF_NS.xml, 'id');
    const cont = tx(el, 'continue-list');
    let id: string;
    if (cont !== undefined && ctx.lists.has(cont)) id = cont;
    else if (tx(el, 'continue-numbering') === 'true' && ownStyle !== undefined && ctx.lastListByStyle.has(ownStyle)) {
      id = ctx.lastListByStyle.get(ownStyle) as string;
    } else id = xmlId ?? `list-${++ctx.counters.list}`;
    let counters = ctx.lists.get(id);
    if (counters === undefined) {
      counters = [];
      ctx.lists.set(id, counters);
    }
    if (xmlId !== undefined && !ctx.lists.has(xmlId)) ctx.lists.set(xmlId, counters);
    if (ownStyle !== undefined) ctx.lastListByStyle.set(ownStyle, id);
    frame = { listId: id, styleName: ownStyle, level: 0 };
  } else {
    frame = { listId: parent.listId, styleName: ownStyle ?? parent.styleName, level: parent.level + 1 };
  }
  const counters = ctx.lists.get(frame.listId) as number[];

  for (const item of el.children) {
    if (item.type !== 'element' || item.ns !== ODF_NS.text) continue;
    const isHeader = item.localName === 'list-header';
    if (item.localName !== 'list-item' && !isHeader) continue;

    let value: number | undefined;
    if (!isHeader) {
      const def = levelDefOf(ctx, frame.styleName, frame.level);
      const override = Number.parseInt(tx(item, 'start-value') ?? '', 10);
      counters.length = frame.level + 1;
      const prev = counters[frame.level];
      value = Number.isFinite(override) ? override : prev === undefined ? (def?.startValue ?? 1) : prev + 1;
      counters[frame.level] = value;
    }

    let first = !isHeader;
    for (const c of item.children) {
      if (c.type !== 'element') continue;
      if (c.ns === ODF_NS.text && c.localName === 'list') {
        parseList(c, ctx, out, frame, callbacks);
      } else if (c.ns === ODF_NS.text && (c.localName === 'p' || c.localName === 'h')) {
        if (first) {
          first = false;
          const paraStyle = ctx.styles.resolve('paragraph', tx(c, 'style-name'), ctx.scope);
          const styleName = frame.styleName ?? paraStyle.listStyleName;
          out.push(...callbacks.buildParagraph(c, ctx, { ...(c.localName === 'h' ? { heading: true } : {}), list: listMetaFor(ctx, frame, counters, styleName) }));
        } else {
          callbacks.parseBlockElement(c, ctx, out, frame);
        }
      } else {
        callbacks.parseBlockElement(c, ctx, out, frame);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------
