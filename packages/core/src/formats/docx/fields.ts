import type { FieldNode, InlineNode, RunStyle } from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import type { DocxContext, FieldFrame } from './context.js';

export interface ParsedInstruction {
  readonly kind: FieldFrame['kind'];
  readonly fieldType: FieldNode['fieldType'];
  readonly href?: string;
}

function tokenize(instr: string): string[] {
  const tokens: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(instr)) !== null) {
    tokens.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] as string));
  }
  return tokens;
}

/** Classifies a field instruction such as `PAGE \* MERGEFORMAT` or `HYPERLINK "https://x" \l "anchor"`. */
export function parseFieldInstruction(instr: string): ParsedInstruction {
  const tokens = tokenize(instr.trim());
  const name = (tokens[0] ?? '').toUpperCase();
  switch (name) {
    case 'PAGE':
      return { kind: 'page', fieldType: 'page' };
    case 'NUMPAGES':
    case 'SECTIONPAGES':
      return { kind: 'numpages', fieldType: 'numpages' };
    case 'DATE':
    case 'TIME':
    case 'SAVEDATE':
    case 'CREATEDATE':
    case 'PRINTDATE':
      return { kind: 'date', fieldType: 'date' };
    case 'TOC':
      return { kind: 'other', fieldType: 'toc' };
    case 'REF':
    case 'PAGEREF':
    case 'NOTEREF': {
      // `REF <bookmark> [\h ...]`: the first non-switch token names the target bookmark.
      let target: string | undefined;
      for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i] as string;
        if (t.startsWith('\\')) continue;
        target = t;
        break;
      }
      const href = target === undefined ? null : sanitizeHref(`#${target}`);
      return { kind: href === null ? 'other' : 'xref', fieldType: 'unknown', ...(href !== null ? { href } : {}) };
    }
    case 'HYPERLINK': {
      let target: string | undefined;
      let anchor: string | undefined;
      for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i] as string;
        if (t === '\\l') {
          anchor = tokens[i + 1];
          i++;
        } else if (t.startsWith('\\')) {
          if (t === '\\o' || t === '\\t' || t === '\\m') i++;
        } else if (target === undefined) {
          target = t;
        }
      }
      let href: string | undefined;
      if (target !== undefined) href = anchor !== undefined ? `${target}#${anchor}` : target;
      else if (anchor !== undefined) href = `#${anchor}`;
      return { kind: 'hyperlink', fieldType: 'unknown', ...(href !== undefined ? { href } : {}) };
    }
    default:
      return { kind: 'other', fieldType: 'unknown' };
  }
}

/** Replaces nested hyperlinks by their children (anchors must not nest, e.g. a `PAGEREF` inside a TOC link). */
export function unwrapNestedLinks(nodes: readonly InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const n of nodes) {
    if (n.kind === 'hyperlink') out.push(...unwrapNestedLinks(n.children));
    else out.push(n);
  }
  return out;
}

export function textOfNodes(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const n of nodes) {
    if (n.kind === 'text') out += n.text;
    else if (n.kind === 'hyperlink') out += textOfNodes(n.children);
    else if (n.kind === 'field') out += n.fallbackText;
    else if (n.kind === 'tab') out += '\t';
    else if (n.kind === 'ruby') out += textOfNodes(n.base);
  }
  return out;
}

function firstStyle(nodes: readonly InlineNode[]): RunStyle {
  for (const n of nodes) if (n.kind === 'text') return n.style;
  return {};
}

/** Routes an inline node: dropped in instruction phase, captured by swallowing fields, else appended to `out`. */
export function emitInline(ctx: DocxContext, out: InlineNode[], node: InlineNode): void {
  for (let i = ctx.fieldStack.length - 1; i >= 0; i--) {
    const frame = ctx.fieldStack[i] as FieldFrame;
    if (frame.phase === 'instr') return;
    if (frame.kind !== 'other') {
      frame.swallowed.push(node);
      return;
    }
  }
  out.push(node);
}

export function beginField(ctx: DocxContext): void {
  ctx.fieldStack.push({ instr: '', phase: 'instr', kind: 'other', swallowed: [] });
}

export function addInstruction(ctx: DocxContext, text: string): void {
  const top = ctx.fieldStack[ctx.fieldStack.length - 1];
  if (top !== undefined && top.phase === 'instr') top.instr += text;
}

function classifyFrame(frame: FieldFrame): void {
  const parsed = parseFieldInstruction(frame.instr);
  frame.kind = parsed.kind;
  if (parsed.href !== undefined) frame.href = parsed.href;
}

export function separateField(ctx: DocxContext): void {
  const top = ctx.fieldStack[ctx.fieldStack.length - 1];
  if (top === undefined || top.phase !== 'instr') return;
  classifyFrame(top);
  top.phase = 'result';
}

/** Builds the semantic node for a closed frame (page/numpages/date field or hyperlink). */
export function buildFieldNodes(ctx: DocxContext, frame: FieldFrame): InlineNode[] {
  if (frame.kind === 'page' || frame.kind === 'numpages' || frame.kind === 'date') {
    const text = textOfNodes(frame.swallowed);
    const fieldType = parseFieldInstruction(frame.instr).fieldType;
    return [
      {
        kind: 'field',
        fieldType,
        fallbackText: text !== '' ? text : frame.kind === 'date' ? '' : '1',
        style: firstStyle(frame.swallowed),
      },
    ];
  }
  if (frame.kind === 'xref') {
    // `REF` / `PAGEREF` / `NOTEREF` results become internal links to the bookmark. An enclosing link
    // (a TOC entry's `HYPERLINK \l`) already makes the result clickable, so it is left as plain content.
    const enclosed = ctx.fieldStack.some((f) => f.phase === 'result' && (f.kind === 'hyperlink' || f.kind === 'xref'));
    const href = frame.href === undefined ? null : sanitizeHref(frame.href);
    if (href === null || enclosed || frame.swallowed.length === 0) return unwrapNestedLinks(frame.swallowed);
    return [{ kind: 'hyperlink', href, external: false, children: unwrapNestedLinks(frame.swallowed) }];
  }
  if (frame.kind === 'hyperlink') {
    const href = frame.href === undefined ? null : sanitizeHref(frame.href);
    if (href === null) {
      if (frame.href !== undefined) {
        ctx.diagnostics.warn('UNSAFE_HREF', ctx.partPath, 'Removed a hyperlink with a disallowed target');
      }
      return frame.swallowed;
    }
    return [
      {
        kind: 'hyperlink',
        href,
        external: !href.startsWith('#'),
        children: unwrapNestedLinks(frame.swallowed),
      },
    ];
  }
  return [];
}

export function endField(ctx: DocxContext, out: InlineNode[]): void {
  const frame = ctx.fieldStack.pop();
  if (frame === undefined) return;
  if (frame.phase === 'instr') classifyFrame(frame);
  for (const node of buildFieldNodes(ctx, frame)) emitInline(ctx, out, node);
}

/** Flushes fields left open at the end of a paragraph (only swallowing ones; pass-through fields may span paragraphs). */
export function flushSwallowingFields(ctx: DocxContext, out: InlineNode[]): void {
  while (ctx.fieldStack.length > 0) {
    const top = ctx.fieldStack[ctx.fieldStack.length - 1] as FieldFrame;
    if (top.phase === 'result' && top.kind === 'other') break;
    if (top.phase === 'instr' && top.kind === 'other' && top.instr === '') break;
    ctx.fieldStack.pop();
    for (const node of top.swallowed) out.push(node);
  }
}
