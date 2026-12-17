import type { BlockNode, BorderEdge, FormControlState, InlineNode, ParagraphBlock, RunRevision, RunStyle } from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, getAttrLocal, type XmlElement, type XmlNode } from '../../xml/parser.js';
import { resolveSdtLock } from '../ooxml/formControls.js';
import { wAttr, wChild, wChildren, wVal } from '../ooxml/wml.js';
import { isIgnorableNamespace, type DocxContext } from './context.js';
import { computedDateText, emitInline, flushSwallowingFields, parseFieldInstruction, resolveComputedField, textOfNodes, unwrapNestedLinks } from './fields.js';
import { convertMathElement } from './math.js';
import { type ParagraphState, parseRun, pickAlternateContent } from './run.js';
import { markerRunStyle } from './numbering.js';
import { isValidW14ParaId } from './modern.js';
import { headingLevelOf, mergeRunProps, parseParagraphProps, parseRunProps, resolveParagraphProps, resolveRunStyle, resolveStyleChain, toParagraphStyle, type NumPr } from './styles.js';

const SILENT_SKIP: ReadonlySet<string> = new Set([
  'pPr',
  'proofErr',
  'permStart',
  'permEnd',
  'bookmarkEnd',
  'sdtPr',
  'sdtEndPr',
  'moveFromRangeStart',
  'moveFromRangeEnd',
  'moveToRangeStart',
  'moveToRangeEnd',
  'customXmlPr',
  'smartTagPr',
  'rPr',
]);

const RECURSE: ReadonlySet<string> = new Set(['smartTag', 'customXml']);

function sdtLockFields(sdtPr: XmlElement): Pick<FormControlState, 'canEdit' | 'canDelete'> | undefined {
  const lockVal = wAttr(wChild(sdtPr, 'lock'), 'val');
  if (lockVal === undefined) return undefined;
  const lock = resolveSdtLock(lockVal);
  return { canEdit: lock.editable, canDelete: lock.deletable };
}

function w14Checked(checkbox: XmlElement): boolean {
  const checked = childElements(checkbox, NS.w14, 'checked')[0];
  if (checked === undefined) return false;
  const val = getAttr(checked, NS.w14, 'val') ?? getAttr(checked, null, 'val');
  return val !== '0' && val !== 'false' && val !== 'off';
}

/** `w:sdtPr` checkbox / dropdown / plain-text controls plus optional `w:lock` permissions. */
function parseSdtFormControl(sdtPr: XmlElement): FormControlState | undefined {
  const lockFields = sdtLockFields(sdtPr);

  const w14Cb = findDescendant(sdtPr, NS.w14, 'checkbox');
  if (w14Cb !== undefined) {
    return {
      kind: 'checkbox',
      checked: w14Checked(w14Cb),
      ...(lockFields ?? {}),
    };
  }

  const dropDown = wChild(sdtPr, 'dropDownList');
  if (dropDown !== undefined) {
    const options = wChildren(dropDown, 'listItem')
      .map((item) => wAttr(item, 'displayText') ?? wVal(item) ?? '')
      .filter((s) => s !== '');
    return {
      kind: 'dropdown',
      ...(options.length > 0 ? { options } : {}),
      ...(lockFields ?? {}),
    };
  }

  if (lockFields !== undefined) {
    return { kind: 'text', ...lockFields };
  }
  return undefined;
}

/**
 * `w:control` (ActiveX anchor, directly in `w:r` or inside `w:object`) links a VML fallback shape to
 * `word/activeX/activeX*.xml`. ActiveX/COM controls are never loaded or executed: the anchor is dropped, the sibling
 * fallback picture still renders, and an `info` diagnostic records the skip.
 */
function withoutActiveXControls(run: XmlElement, ctx: DocxContext): XmlElement {
  const isControl = (c: XmlNode): c is XmlElement => c.type === 'element' && c.ns === NS.w && c.localName === 'control';
  const holdsControl = (el: XmlElement): boolean => el.children.some(isControl);
  const needsStrip = holdsControl(run) || run.children.some((c) => c.type === 'element' && c.ns === NS.w && c.localName === 'object' && holdsControl(c));
  if (!needsStrip) return run;
  const strip = (el: XmlElement): XmlElement => {
    const children: XmlNode[] = [];
    for (const child of el.children) {
      if (isControl(child)) {
        const rid = getAttr(child, NS.r, 'id');
        const target = rid === undefined ? undefined : ctx.rels.byId.get(rid)?.target;
        ctx.diagnostics.info(
          'ACTIVEX_CONTROL_IGNORED',
          ctx.partPath,
          `ActiveX control${target === undefined ? '' : ` (${target})`} is never loaded or executed; its fallback picture is shown when present`,
          child.qname,
        );
      } else {
        const nested = child as XmlNode;
        children.push(nested.type === 'element' && nested.ns === NS.w && nested.localName === 'object' ? strip(nested) : nested);
      }
    }
    return { ...el, children };
  };
  return strip(run);
}

function isOnOff(el: XmlElement | undefined): boolean {
  if (el === undefined) return false;
  const v = wAttr(el, 'val')?.trim().toLowerCase();
  return v !== '0' && v !== 'false' && v !== 'off';
}

function firstTextStyle(nodes: readonly InlineNode[]): RunStyle {
  for (const n of nodes) if (n.kind === 'text') return n.style;
  return {};
}

function parseHyperlink(el: XmlElement, ctx: DocxContext, ps: ParagraphState, out: InlineNode[]): void {
  const children: InlineNode[] = [];
  parseInlineChildren(el, ctx, ps, children);

  const rid = getAttr(el, NS.r, 'id');
  const anchor = wAttr(el, 'anchor');
  const tooltip = wAttr(el, 'tooltip');
  let raw: string | undefined;
  if (rid !== undefined) {
    const rel = ctx.rels.byId.get(rid);
    if (rel !== undefined) {
      raw = rel.target;
      if (anchor !== undefined && !raw.includes('#')) raw += `#${anchor}`;
    }
  } else if (anchor !== undefined) {
    raw = `#${anchor}`;
  }

  const href = raw === undefined ? null : sanitizeHref(raw);
  if (href === null) {
    ctx.diagnostics.warn(
      raw === undefined ? 'MISSING_HYPERLINK_TARGET' : 'UNSAFE_HREF',
      ctx.partPath,
      raw === undefined ? 'Hyperlink has no resolvable target' : 'Removed a hyperlink with a disallowed target',
    );
    for (const c of children) emitInline(ctx, out, c);
    return;
  }
  emitInline(ctx, out, {
    kind: 'hyperlink',
    href,
    external: !href.startsWith('#'),
    children: unwrapNestedLinks(children),
    ...(tooltip !== undefined && tooltip !== '' ? { tooltip } : {}),
  });
}

function parseSimpleField(el: XmlElement, ctx: DocxContext, ps: ParagraphState, out: InlineNode[]): void {
  const instr = wAttr(el, 'instr') ?? '';
  const parsed = parseFieldInstruction(instr);
  const children: InlineNode[] = [];
  parseInlineChildren(el, ctx, ps, children);

  if (parsed.kind === 'page' || parsed.kind === 'numpages' || parsed.kind === 'date') {
    const cachedText = textOfNodes(children);
    const text = cachedText !== '' || parsed.kind !== 'date' ? cachedText : computedDateText(ctx, instr);
    const first = children.find((c) => c.kind === 'text');
    emitInline(ctx, out, {
      kind: 'field',
      fieldType: parsed.fieldType,
      fallbackText: text !== '' ? text : parsed.kind === 'date' ? '' : '1',
      style: first?.kind === 'text' ? first.style : {},
      ...(parsed.numberFormat !== undefined ? { numberFormat: parsed.numberFormat } : {}),
    });
    return;
  }
  if (parsed.kind === 'docprop' || parsed.kind === 'seq' || parsed.kind === 'symbol' || parsed.kind === 'if') {
    // No cached runs: synthesise the value (document property / sequence number) in the paragraph's style.
    const first = children.find((c) => c.kind === 'text');
    const style = first?.kind === 'text' ? first.style : resolveRunStyle(ctx.styles, { paragraphStyleId: ps.styleId, table: ctx.table }).style;
    for (const node of resolveComputedField(ctx, instr, children, style)) emitInline(ctx, out, node);
    return;
  }
  if (parsed.kind === 'xref') {
    const href = parsed.href === undefined ? null : sanitizeHref(parsed.href);
    const enclosed = ctx.fieldStack.some((f) => f.phase === 'result' && (f.kind === 'hyperlink' || f.kind === 'xref'));
    if (href !== null && !enclosed && children.length > 0) {
      emitInline(ctx, out, { kind: 'hyperlink', href, external: false, children: unwrapNestedLinks(children) });
      return;
    }
  } else if (parsed.kind === 'hyperlink') {
    const href = parsed.href === undefined ? null : sanitizeHref(parsed.href);
    if (href !== null) {
      emitInline(ctx, out, {
        kind: 'hyperlink',
        href,
        external: !href.startsWith('#'),
        children: unwrapNestedLinks(children),
        ...(parsed.tooltip !== undefined ? { tooltip: parsed.tooltip } : {}),
      });
      return;
    }
    ctx.diagnostics.warn('UNSAFE_HREF', ctx.partPath, 'Removed a hyperlink with a disallowed target');
  }
  for (const c of children) emitInline(ctx, out, c);
}

/** Run styles already stamped by a bidi container: the innermost `w:dir` / `w:bdo` wins over enclosing ones. */
const BIDI_STAMPED = new WeakSet<RunStyle>();

function applyBidi(nodes: InlineNode[], from: number, direction: 'ltr' | 'rtl', override: boolean): void {
  const restyle = (n: InlineNode): InlineNode => {
    if (n.kind === 'text') {
      if (BIDI_STAMPED.has(n.style)) return n;
      const style: RunStyle = { ...n.style, direction, ...(override ? { bidiOverride: true } : {}) };
      BIDI_STAMPED.add(style);
      return { ...n, style };
    }
    if (n.kind === 'hyperlink') return { ...n, children: n.children.map(restyle) };
    return n;
  };
  for (let i = from; i < nodes.length; i++) nodes[i] = restyle(nodes[i] as InlineNode);
}

/** `w:dir` (embedding) / `w:bdo` (override) bidirectional containers: stamp the direction on every contained run. */
function parseBidiContainer(el: XmlElement, override: boolean, ctx: DocxContext, ps: ParagraphState, out: InlineNode[]): void {
  const val = wAttr(el, 'val');
  const start = out.length;
  parseInlineChildren(el, ctx, ps, out);
  if (val === 'rtl' || val === 'ltr') applyBidi(out, start, val, override);
}

function parseInlineElement(el: XmlElement, ctx: DocxContext, ps: ParagraphState, out: InlineNode[]): void {
  if (el.ns === NS.mc && el.localName === 'AlternateContent') {
    const branch = pickAlternateContent(el);
    if (branch) parseInlineChildren(branch, ctx, ps, out);
    return;
  }
  if (el.ns === NS.m) {
    for (const math of convertMathElement(el)) emitInline(ctx, out, math);
    return;
  }
  if (el.ns !== NS.w) {
    if (!isIgnorableNamespace(ctx, el.ns)) {
      ctx.diagnostics.info('UNSUPPORTED_ELEMENT', ctx.partPath, 'Unsupported inline element was skipped', el.qname);
    }
    return;
  }
  const name = el.localName;
  if (name === 'commentRangeStart' || name === 'commentRangeEnd') {
    const id = wAttr(el, 'id');
    if (id !== undefined) {
      if (name === 'commentRangeStart') ctx.activeCommentIds.add(id);
      else ctx.activeCommentIds.delete(id);
    }
    return;
  }
  if (name === 'ins' || name === 'del' || name === 'moveTo' || name === 'moveFrom') {
    const author = wAttr(el, 'author');
    const date = wAttr(el, 'date');
    const revision: RunRevision = {
      kind: name === 'ins' || name === 'moveTo' ? 'ins' : 'del',
      ...(author !== undefined && author !== '' ? { author } : {}),
      ...(date !== undefined && date !== '' ? { date } : {}),
    };
    const saved = ps.revision;
    ps.revision = revision;
    try {
      parseInlineChildren(el, ctx, ps, out);
    } finally {
      ps.revision = saved;
    }
    return;
  }
  if (name === 'r') return parseRun(withoutActiveXControls(el, ctx), ctx, ps, out);
  if (name === 'hyperlink') return parseHyperlink(el, ctx, ps, out);
  if (name === 'fldSimple') return parseSimpleField(el, ctx, ps, out);
  if (name === 'bookmarkStart') {
    const bm = wAttr(el, 'name');
    if (bm !== undefined && bm !== '' && bm !== '_GoBack') emitInline(ctx, out, { kind: 'bookmark', name: bm });
    return;
  }
  if (name === 'sdt') {
    const sdtPr = wChild(el, 'sdtPr');
    const formControl = sdtPr === undefined ? undefined : parseSdtFormControl(sdtPr);
    const content = wChild(el, 'sdtContent');
    if (content === undefined) return;
    if (formControl === undefined) {
      parseInlineChildren(content, ctx, ps, out);
      return;
    }
    const inner: InlineNode[] = [];
    parseInlineChildren(content, ctx, ps, inner);
    const visible = textOfNodes(inner);
    let enriched: FormControlState = formControl;
    // `w:showingPlcHdr`: the visible content is unedited placeholder text, not a selection; it still renders.
    const showingPlaceholder = sdtPr !== undefined && isOnOff(wChild(sdtPr, 'showingPlcHdr'));
    if (formControl.kind === 'dropdown' && !showingPlaceholder) {
      const selectedText = visible.trim();
      enriched =
        selectedText !== ''
          ? { ...formControl, selectedText }
          : formControl;
    }
    emitInline(ctx, out, {
      kind: 'field',
      fieldType: 'unknown',
      fallbackText: visible,
      style: firstTextStyle(inner),
      formControl: enriched,
    });
    return;
  }
  if (name === 'dir' || name === 'bdo') return parseBidiContainer(el, name === 'bdo', ctx, ps, out);
  if (RECURSE.has(name)) return parseInlineChildren(el, ctx, ps, out);
  if (SILENT_SKIP.has(name)) return;
  ctx.diagnostics.info('UNSUPPORTED_ELEMENT', ctx.partPath, 'Unsupported inline element was skipped', el.qname);
}

function borderEdgesEqual(a: BorderEdge | undefined, b: BorderEdge | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.style === b.style && a.widthPt === b.widthPt && a.color === b.color && a.spacePt === b.spacePt && a.shadow === b.shadow;
}

function revisionsEqual(a: RunRevision | undefined, b: RunRevision | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.kind === b.kind && a.author === b.author && a.date === b.date;
}

function commentIdsEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function runStylesEqual(a: RunStyle, b: RunStyle): boolean {
  return (
    a.fontFamily === b.fontFamily &&
    a.fontSizePt === b.fontSizePt &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.underlineColor === b.underlineColor &&
    a.letterSpacingPt === b.letterSpacingPt &&
    a.strikethrough === b.strikethrough &&
    a.verticalAlign === b.verticalAlign &&
    a.textTransform === b.textTransform &&
    a.color === b.color &&
    a.backgroundColor === b.backgroundColor &&
    a.highlight === b.highlight &&
    a.language === b.language &&
    a.direction === b.direction &&
    a.bidiOverride === b.bidiOverride &&
    a.baselineShiftPt === b.baselineShiftPt &&
    a.textScalePct === b.textScalePct &&
    a.textEffect === b.textEffect &&
    a.webHidden === b.webHidden &&
    a.emphasisMark === b.emphasisMark &&
    a.kerningPt === b.kerningPt &&
    borderEdgesEqual(a.border, b.border)
  );
}

/**
 * Merges consecutive `TextRunNode`s with deeply equal `RunStyle` (including `border`),
 * recursing into hyperlinks. Other inline kinds keep their order unchanged.
 */
export function coalesceInlines(inlines: readonly InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const node of inlines) {
    if (node.kind === 'hyperlink') {
      out.push({ ...node, children: coalesceInlines(node.children) });
      continue;
    }
    if (node.kind !== 'text') {
      out.push(node);
      continue;
    }
    const prev = out[out.length - 1];
    if (prev?.kind === 'text' && runStylesEqual(prev.style, node.style) && revisionsEqual(prev.revision, node.revision) && commentIdsEqual(prev.commentIds, node.commentIds)) {
      out[out.length - 1] = {
        kind: 'text',
        text: prev.text + node.text,
        style: prev.style,
        ...(prev.revision !== undefined ? { revision: prev.revision } : {}),
        ...(prev.commentIds !== undefined ? { commentIds: prev.commentIds } : {}),
      };
      continue;
    }
    out.push(node);
  }
  return out;
}

/** Parses all inline-level children of `parent` (paragraph, hyperlink, sdtContent, …). */
export function parseInlineChildren(parent: XmlElement, ctx: DocxContext, ps: ParagraphState, out: InlineNode[]): void {
  for (const child of parent.children) {
    if (child.type === 'element') parseInlineElement(child, ctx, ps, out);
  }
}

export interface ParagraphResult {
  readonly block: ParagraphBlock;
  /** `w:sectPr` found in `w:pPr`, marking the end of a section. */
  readonly sectPr: XmlElement | undefined;
  /** Block content hoisted from text boxes inside this paragraph. */
  readonly hoisted: readonly BlockNode[];
}

/**
 * Effective list reference of a paragraph. When neither direct formatting nor the style cascade names a `numId`, a
 * `w:lvl/w:pStyle` (§17.9.10) binding of the paragraph style (or the nearest `basedOn` ancestor) supplies numId and ilvl.
 */
function effectiveNumPr(ctx: DocxContext, cascaded: NumPr | undefined, direct: NumPr | undefined, styleId: string | undefined): NumPr | undefined {
  if (cascaded?.numId !== undefined || styleId === undefined) return cascaded;
  const chain = resolveStyleChain(ctx.styles, styleId);
  for (let i = chain.length - 1; i >= 0; i--) {
    const bound = ctx.numbering.styleBinding((chain[i] as { id: string }).id);
    if (bound !== undefined) return { numId: bound.numId, ilvl: direct?.ilvl ?? bound.ilvl };
  }
  return cascaded;
}

export function parseParagraph(el: XmlElement, ctx: DocxContext): ParagraphResult {
  const pPrEl = wChild(el, 'pPr');
  const direct = parseParagraphProps(pPrEl, ctx.theme);
  const sectPr = wChild(pPrEl, 'sectPr');

  let props = resolveParagraphProps(ctx.styles, { styleId: direct.styleId, table: ctx.table, direct });
  const effectiveStyleId = direct.styleId ?? ctx.styles.defaultParagraphStyleId;

  let list: ParagraphBlock['list'];
  const numPr = effectiveNumPr(ctx, props.numPr, direct.numPr, effectiveStyleId);
  const numId = numPr?.numId;
  if (numId !== undefined && numId !== '0') {
    const marker = ctx.numbering.next(numId, numPr?.ilvl ?? 0);
    if (marker) {
      list = marker.meta;
      // §17.3.1.29: the paragraph mark's `w:pPr/w:rPr` is the base layer of the list marker; `w:lvl/w:rPr` wins where explicit.
      const markRPr = wChild(pPrEl, 'rPr');
      if (markRPr !== undefined) {
        const { styleId: _rStyle, ...markProps } = parseRunProps(markRPr, ctx.theme);
        const markerStyle = markerRunStyle(mergeRunProps(markProps, marker.rPr));
        const { markerStyle: _old, ...rest } = marker.meta;
        list = { ...rest, ...(markerStyle !== undefined ? { markerStyle } : {}) };
      }
      props = resolveParagraphProps(ctx.styles, { styleId: direct.styleId, table: ctx.table, numbering: marker.pPr, direct });
    } else {
      ctx.diagnostics.warn('UNKNOWN_NUMBERING', ctx.partPath, `Paragraph references undefined list ${numId}`);
    }
  }

  const { style, pagination } = toParagraphStyle(props);
  const ps: ParagraphState = { styleId: effectiveStyleId };
  const children: InlineNode[] = [];
  const hoisted: BlockNode[] = [];
  const savedHoist = ctx.hoist;
  ctx.hoist = hoisted;
  parseInlineChildren(el, ctx, ps, children);
  if (savedHoist !== undefined) {
    ctx.hoist = savedHoist;
  } else {
    Reflect.deleteProperty(ctx, 'hoist');
  }
  flushSwallowingFields(ctx, children);
  const coalesced = coalesceInlines(children);

  const headingLevel = headingLevelOf(ctx.styles, props, effectiveStyleId);
  const paraIdRaw = getAttrLocal(el, 'paraId');
  const paraId = paraIdRaw !== undefined && isValidW14ParaId(paraIdRaw) ? paraIdRaw.toUpperCase() : undefined;

  // ECMA-376 Part 1 §17.3.1.29 (`w:pPr/w:rPr`): an empty paragraph's vertical line box is governed
  // by its resolved paragraph-mark run properties (direct `w:pPr/w:rPr` over paragraph style & docDefaults).
  let finalStyle = style;
  if (coalesced.length === 0) {
    const markRPr = wChild(pPrEl, 'rPr');
    const directMark = markRPr !== undefined ? parseRunProps(markRPr, ctx.theme) : undefined;
    const resolvedMark = resolveRunStyle(ctx.styles, {
      paragraphStyleId: effectiveStyleId,
      table: ctx.table,
      ...(directMark !== undefined ? { direct: directMark } : {}),
    }).style;
    if (resolvedMark.fontSizePt !== undefined || resolvedMark.fontFamily !== undefined) {
      finalStyle = {
        ...style,
        ...(resolvedMark.fontSizePt !== undefined ? { emptyLineFontSizePt: resolvedMark.fontSizePt } : {}),
        ...(resolvedMark.fontFamily !== undefined ? { emptyLineFontFamily: resolvedMark.fontFamily } : {}),
      };
    }
  }

  const block: ParagraphBlock = {
    kind: 'paragraph',
    style: finalStyle,
    pagination,
    children: coalesced,
    ...(paraId !== undefined ? { id: paraId } : {}),
    ...(effectiveStyleId !== undefined ? { styleId: effectiveStyleId } : {}),
    ...(headingLevel !== undefined ? { headingLevel } : {}),
    ...(list !== undefined ? { list } : {}),
  };
  return { block, sectPr, hoisted };
}
