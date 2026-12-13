import type { RelationshipSet } from '../../archive/opc.js';
import type { DiagnosticCollector } from '../../diagnostics.js';
import type { BlockNode, InlineNode, ParagraphBlock, RunStyle, TextAlignment } from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, textContent, type XmlElement } from '../../xml/parser.js';
import { parseToggleAttr } from '../ooxml/units.js';
import { parseSolidFill } from './shapes.js';
import type { Theme } from '../ooxml/theme.js';

export interface TextParseContext {
  readonly theme: Theme | undefined;
  readonly rels: RelationshipSet;
  readonly partPath: string;
  readonly diagnostics: DiagnosticCollector;
  readonly fonts: Set<string>;
}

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
  if (parseToggleAttr(italicEl) === 'on' || italicAttr === '1' || italicAttr === 'true') style.italic = true;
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
  const color = parseSolidFill(rPr, ctx.theme);
  if (color !== undefined) style.color = color;
  const latin = childElements(rPr, NS.a, 'latin')[0];
  const face = getAttr(latin, null, 'typeface');
  if (face !== undefined && face !== '') {
    style.fontFamily = face;
    ctx.fonts.add(face);
  }
  return style;
}

function parseHyperlinkRun(rPr: XmlElement | undefined, children: InlineNode[], ctx: TextParseContext, out: InlineNode[]): void {
  const hlink = rPr === undefined ? undefined : childElements(rPr, NS.a, 'hlinkClick')[0];
  const rid = getAttr(hlink, NS.r, 'id');
  let raw: string | undefined;
  if (rid !== undefined) {
    const rel = ctx.rels.byId.get(rid);
    if (rel !== undefined) raw = rel.target;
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

function parseRunsInParagraph(p: XmlElement, ctx: TextParseContext): InlineNode[] {
  const out: InlineNode[] = [];
  for (const child of p.children) {
    if (child.type !== 'element' || child.ns !== NS.a) continue;
    switch (child.localName) {
      case 'r': {
        const rPr = childElements(child, NS.a, 'rPr')[0];
        const t = childElements(child, NS.a, 't')[0];
        const text = t === undefined ? '' : textContent(t);
        if (text === '') break;
        const style = parseRunProps(rPr, ctx);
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
        out.push({ kind: 'field', fieldType: 'unknown', fallbackText: fallback, style: parseRunProps(rPr, ctx) });
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function listMeta(pPr: XmlElement | undefined): ParagraphBlock['list'] | undefined {
  if (pPr === undefined) return undefined;
  const lvlRaw = getAttr(pPr, null, 'lvl');
  const level = lvlRaw === undefined ? 0 : Number(lvlRaw);
  const buChar = childElements(pPr, NS.a, 'buChar')[0];
  const buAuto = childElements(pPr, NS.a, 'buAutoNum')[0];
  if (buChar === undefined && buAuto === undefined) return undefined;
  const ordered = buAuto !== undefined;
  const markerText = ordered ? '1.' : (getAttr(buChar, null, 'char') ?? '•');
  return { listId: 'ppt-bullets', level: Number.isFinite(level) ? level : 0, ordered, markerText };
}

export function parseTextBody(txBody: XmlElement | undefined, ctx: TextParseContext): BlockNode[] {
  if (txBody === undefined) return [];
  const blocks: BlockNode[] = [];
  for (const p of childElements(txBody, NS.a, 'p')) {
    const pPr = childElements(p, NS.a, 'pPr')[0];
    const children = parseRunsInParagraph(p, ctx);
    if (children.length === 0 && textContent(p).trim() === '') continue;
    const algn = getAttr(pPr, null, 'algn');
    const list = listMeta(pPr);
    const alignment = alignmentOf(algn);
    const para: ParagraphBlock = {
      kind: 'paragraph',
      style: alignment !== undefined ? { alignment } : {},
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