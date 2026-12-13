import type { FieldNode, InlineNode, RunStyle } from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import type { DocxContext, DocumentProperties, FieldFrame } from './context.js';
import { toLetters, toRoman } from './numbering.js';

/** `\* ARABIC|ROMAN|roman|ALPHABETIC|alphabetic` number format of a `SEQ` field (§17.16.5.57). */
export type SeqFormat = 'arabic' | 'ROMAN' | 'roman' | 'ALPHABETIC' | 'alphabetic';

/** A parsed `SEQ <identifier> [\r N] [\c] [\n] [\h] [\* format]` instruction. */
export interface SeqSpec {
  readonly id: string;
  /** `\r N`: restart the sequence at N. */
  readonly reset?: number;
  /** `\c`: repeat the closest preceding number. */
  readonly repeat: boolean;
  /** `\h`: hide the field result. */
  readonly hide: boolean;
  readonly format: SeqFormat;
}

export type DocPropKey = 'title' | 'author' | 'subject' | 'keywords';

export interface ParsedInstruction {
  readonly kind: FieldFrame['kind'];
  readonly fieldType: FieldNode['fieldType'];
  readonly href?: string;
  /** `TITLE` / `AUTHOR` / `SUBJECT` / `KEYWORDS`: the core property displayed. */
  readonly docProp?: DocPropKey;
  /** Replacement value given inline (`TITLE "New title"`), displayed instead of the stored property. */
  readonly docPropArg?: string;
  /** `DOCPROPERTY <name>`: the (case-insensitive) name of a built-in or custom property to display. */
  readonly docPropName?: string;
  /** `CREATEDATE` / `SAVEDATE`: the core date property shown when Word cached no result. */
  readonly dateProp?: 'createdAt' | 'modifiedAt';
  /** `\* Upper|Lower|FirstCap|Caps` text-case switch of a document-property field. */
  readonly textCase?: 'upper' | 'lower' | 'firstCap' | 'caps';
  readonly seq?: SeqSpec;
}

const DOC_PROPS: Readonly<Record<string, DocPropKey>> = {
  TITLE: 'title',
  AUTHOR: 'author',
  SUBJECT: 'subject',
  KEYWORDS: 'keywords',
};

function parseSeq(tokens: readonly string[]): SeqSpec | undefined {
  let id: string | undefined;
  let reset: number | undefined;
  let repeat = false;
  let hide = false;
  let format: SeqFormat = 'arabic';
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (!t.startsWith('\\')) {
      if (id === undefined) id = t;
      continue;
    }
    const sw = t[1]?.toLowerCase();
    // A switch argument may be glued to it (`\r5`, `\*ROMAN`) or be the next token.
    const glued = t.slice(2);
    const arg = (): string | undefined => (glued !== '' ? glued : tokens[++i]);
    if (sw === 'r') {
      const n = Number.parseInt(arg() ?? '', 10);
      if (Number.isFinite(n)) reset = n;
    } else if (sw === 's') {
      arg(); // `\s <level>` restarts at a heading level; heading numbers are not tracked here.
    } else if (sw === 'c') repeat = true;
    else if (sw === 'h') hide = true;
    else if (sw === '*') {
      const f = arg() ?? '';
      if (f.toUpperCase() === 'ROMAN') format = f === f.toLowerCase() ? 'roman' : 'ROMAN';
      else if (f.toUpperCase() === 'ALPHABETIC') format = f === f.toLowerCase() ? 'alphabetic' : 'ALPHABETIC';
      else if (f.toUpperCase() === 'ARABIC') format = 'arabic';
    }
  }
  if (id === undefined) return undefined;
  return { id, repeat, hide, format, ...(reset !== undefined ? { reset } : {}) };
}

/** Advances the document-wide counter of `spec.id` (`\r` restarts, `\c` repeats, otherwise +1) and returns its new value. */
export function advanceSeq(ctx: DocxContext, spec: SeqSpec): number {
  const counters = (ctx.seqCounters ??= new Map<string, number>());
  const key = spec.id.toLowerCase();
  const current = counters.get(key);
  const next = spec.reset !== undefined ? spec.reset : spec.repeat ? (current ?? 1) : (current ?? 0) + 1;
  counters.set(key, next);
  return next;
}

export function formatSeq(n: number, format: SeqFormat): string {
  if (n <= 0 && format !== 'arabic') return String(n);
  switch (format) {
    case 'ROMAN':
      return toRoman(n, true);
    case 'roman':
      return toRoman(n, false);
    case 'ALPHABETIC':
      return toLetters(n, true);
    case 'alphabetic':
      return toLetters(n, false);
    default:
      return String(n);
  }
}

/** Reads the `\* Upper|Lower|FirstCap|Caps` switch out of a tokenized instruction. */
function parseTextCase(tokens: readonly string[]): ParsedInstruction['textCase'] {
  let textCase: ParsedInstruction['textCase'];
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (!t.startsWith('\\*')) continue;
    const f = (t.length > 2 ? t.slice(2) : (tokens[++i] ?? '')).toLowerCase();
    if (f === 'upper' || f === 'lower' || f === 'firstcap' || f === 'caps') textCase = f === 'firstcap' ? 'firstCap' : f;
  }
  return textCase;
}

/** Built-in `DOCPROPERTY` names (compared case-insensitively) mapped to the core property they display. */
const BUILTIN_DOCPROPERTIES: Readonly<Record<string, keyof DocumentProperties>> = {
  title: 'title',
  author: 'author',
  subject: 'subject',
  keywords: 'keywords',
  comments: 'comments',
  createtime: 'createdAt',
  savetime: 'modifiedAt',
};

/** Resolves a `DOCPROPERTY` name against the core properties first, then `docProps/custom.xml`, ignoring case. */
export function lookupDocumentProperty(props: DocumentProperties | undefined, name: string): string | undefined {
  if (props === undefined) return undefined;
  const wanted = name.trim().toLowerCase();
  const builtin = BUILTIN_DOCPROPERTIES[wanted];
  if (builtin !== undefined && builtin !== 'custom') {
    const v = props[builtin];
    if (v !== undefined && v !== '') return builtin === 'createdAt' || builtin === 'modifiedAt' ? isoDay(v) : v;
  }
  for (const [key, value] of Object.entries(props.custom ?? {})) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/** `YYYY-MM-DD` of an ISO 8601 date/time; other text is returned unchanged. */
function isoDay(value: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/.exec(value.trim());
  return m === null ? value : (m[1] as string);
}

/** Text of a `CREATEDATE` / `SAVEDATE` field with no cached result; `''` for fields that have none (`DATE`, `TIME`, `PRINTDATE`). */
export function computedDateText(ctx: DocxContext, instr: string): string {
  const parsed = parseFieldInstruction(instr);
  if (parsed.dateProp === undefined) return '';
  const raw = ctx.documentProperties?.[parsed.dateProp];
  return raw === undefined || raw === '' ? '' : applyTextCase(isoDay(raw), parsed.textCase);
}

function applyTextCase(text: string, mode: ParsedInstruction['textCase']): string {
  switch (mode) {
    case 'upper':
      return text.toUpperCase();
    case 'lower':
      return text.toLowerCase();
    case 'firstCap':
      return text === '' ? text : text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
    case 'caps':
      return text.toLowerCase().replace(/(^|\s)(\S)/g, (_m, sp: string, ch: string) => sp + ch.toUpperCase());
    default:
      return text;
  }
}

/**
 * Result of a `TITLE` / `AUTHOR` / `SUBJECT` / `KEYWORDS` / `SEQ` field that carries no cached text.
 *
 * A `SEQ` field always advances its counter (even when Word cached a result, so later uncached fields stay accurate);
 * `cached` nodes are returned untouched whenever they hold visible text, preserving exactly what Word displayed.
 */
export function resolveComputedField(ctx: DocxContext, instr: string, cached: readonly InlineNode[], style: RunStyle): InlineNode[] {
  const parsed = parseFieldInstruction(instr);
  let computed: string | undefined;
  if (parsed.seq !== undefined) {
    const value = advanceSeq(ctx, parsed.seq);
    computed = parsed.seq.hide ? '' : formatSeq(value, parsed.seq.format);
  } else if (parsed.docPropName !== undefined) {
    const raw = lookupDocumentProperty(ctx.documentProperties, parsed.docPropName);
    computed = raw === undefined ? undefined : applyTextCase(raw, parsed.textCase);
  } else if (parsed.docProp !== undefined) {
    const raw = parsed.docPropArg ?? ctx.documentProperties?.[parsed.docProp];
    computed = raw === undefined ? undefined : applyTextCase(raw, parsed.textCase);
  }
  if (textOfNodes(cached) !== '') return [...cached];
  if (computed === undefined || computed === '') return [];
  return [{ kind: 'text', text: computed, style }];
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
    case 'CREATEDATE':
    case 'SAVEDATE': {
      const textCase = parseTextCase(tokens);
      return {
        kind: 'date',
        fieldType: 'date',
        dateProp: name === 'CREATEDATE' ? 'createdAt' : 'modifiedAt',
        ...(textCase !== undefined ? { textCase } : {}),
      };
    }
    case 'DATE':
    case 'TIME':
    case 'PRINTDATE':
      return { kind: 'date', fieldType: 'date' };
    case 'DOCPROPERTY': {
      // `DOCPROPERTY <name>` / `DOCPROPERTY "Thesis Advisor"`: the first non-switch token is the property name.
      let propName: string | undefined;
      for (let i = 1; i < tokens.length && propName === undefined; i++) {
        const t = tokens[i] as string;
        if (t === '\\*') i++; // `\* Upper`: the format argument is the next token
        else if (!t.startsWith('\\')) propName = t;
      }
      if (propName === undefined) return { kind: 'other', fieldType: 'unknown' };
      const textCase = parseTextCase(tokens);
      return { kind: 'docprop', fieldType: 'unknown', docPropName: propName, ...(textCase !== undefined ? { textCase } : {}) };
    }
    case 'TOC':
      return { kind: 'other', fieldType: 'toc' };
    case 'TITLE':
    case 'AUTHOR':
    case 'SUBJECT':
    case 'KEYWORDS': {
      let arg: string | undefined;
      let textCase: ParsedInstruction['textCase'];
      for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i] as string;
        if (t.startsWith('\\*')) {
          const f = (t.length > 2 ? t.slice(2) : (tokens[++i] ?? '')).toLowerCase();
          if (f === 'upper' || f === 'lower' || f === 'firstcap' || f === 'caps') textCase = f === 'firstcap' ? 'firstCap' : f;
        } else if (!t.startsWith('\\') && arg === undefined) arg = t;
      }
      return {
        kind: 'docprop',
        fieldType: 'unknown',
        docProp: DOC_PROPS[name] as DocPropKey,
        ...(arg !== undefined ? { docPropArg: arg } : {}),
        ...(textCase !== undefined ? { textCase } : {}),
      };
    }
    case 'SEQ': {
      const seq = parseSeq(tokens);
      return seq === undefined ? { kind: 'other', fieldType: 'unknown' } : { kind: 'seq', fieldType: 'unknown', seq };
    }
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

export function beginField(ctx: DocxContext, style?: RunStyle): void {
  ctx.fieldStack.push({ instr: '', phase: 'instr', kind: 'other', swallowed: [], ...(style !== undefined ? { style } : {}) });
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
    const cachedText = textOfNodes(frame.swallowed);
    const text = cachedText !== '' || frame.kind !== 'date' ? cachedText : computedDateText(ctx, frame.instr);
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
  if (frame.kind === 'docprop' || frame.kind === 'seq') {
    return resolveComputedField(ctx, frame.instr, frame.swallowed, frame.style ?? {});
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
