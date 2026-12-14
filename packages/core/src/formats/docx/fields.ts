import type { FieldNode, InlineNode, RunStyle } from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import type { DocxContext, DocumentProperties, FieldFrame } from './context.js';
import { toLetters, toRoman } from './numbering.js';
import { symbolText } from './run.js';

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
  /** `DOCVARIABLE <name>`: a `w:settings/w:docVars/w:docVar` name (case-insensitive). */
  readonly docVarName?: string;
  /** `CREATEDATE` / `SAVEDATE`: the core date property shown when Word cached no result. */
  readonly dateProp?: 'createdAt' | 'modifiedAt';
  /** `\* Upper|Lower|FirstCap|Caps` text-case switch of a document-property field. */
  readonly textCase?: 'upper' | 'lower' | 'firstCap' | 'caps';
  readonly seq?: SeqSpec;
  /** `HYPERLINK ... \o "Tooltip"` screen tip (§17.16.5.25). */
  readonly tooltip?: string;
  /** `SYMBOL <code> [\f "font"]` (§17.16.5.62). */
  readonly symbol?: SymbolSpec;
  /** `IF <lhs> <op> <rhs> <true> [<false>]` (§17.16.5.28). */
  readonly condition?: IfSpec;
  /** Per-field `\* roman|ROMAN|alphabetic|ALPHABETIC|arabic` format switch on `PAGE` / `NUMPAGES` / `SECTIONPAGES` (§17.16.4.3). */
  readonly numberFormat?: string;
}

/** A parsed `SYMBOL` instruction: the character code and the optional `\f` font. */
export interface SymbolSpec {
  readonly code: number;
  readonly font?: string;
}

export type IfOperator = '=' | '==' | '<>' | '!=' | '<' | '>' | '<=' | '>=';

/** A parsed simple `IF` instruction; `whenFalse` is `''` when omitted. */
export interface IfSpec {
  readonly lhs: string;
  readonly op: IfOperator;
  readonly rhs: string;
  readonly whenTrue: string;
  readonly whenFalse: string;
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

const IF_OPERATORS: ReadonlySet<string> = new Set(['=', '==', '<>', '!=', '<', '>', '<=', '>=']);

/** Strips one pair of surrounding double quotes left on a switch argument glued to its switch (`\f"Symbol"`). */
function unquote(v: string): string {
  return v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v;
}

/** `SYMBOL 169 \f "Symbol" \s 12` / `SYMBOL 0x3b1`: decimal or `0x` hex code plus optional font; `undefined` when malformed. */
function parseSymbol(tokens: readonly string[]): SymbolSpec | undefined {
  let code: number | undefined;
  let font: string | undefined;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (t.startsWith('\\')) {
      const sw = t[1]?.toLowerCase();
      const glued = t.slice(2);
      if (sw === 'f' || sw === 's' || sw === '*') {
        const arg = glued !== '' ? unquote(glued) : tokens[++i];
        if (sw === 'f' && arg !== undefined && arg !== '') font = arg;
      }
      continue;
    }
    if (code !== undefined) continue;
    if (/^0x[0-9a-f]{1,8}$/i.test(t)) code = Number.parseInt(t.slice(2), 16);
    else if (/^[0-9]{1,10}$/.test(t)) code = Number.parseInt(t, 10);
    else return undefined;
  }
  return code === undefined ? undefined : { code, ...(font !== undefined ? { font } : {}) };
}

/** `IF` needs `<lhs> <op> <rhs> <true>` (and optionally `<false>`); switches (`\* MERGEFORMAT`) are ignored. */
function parseIf(tokens: readonly string[]): IfSpec | undefined {
  const args: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (t.startsWith('\\')) {
      if (t === '\\*' || t === '\\#' || t === '\\@') i++;
      continue;
    }
    args.push(t);
  }
  const [lhs, op, rhs, whenTrue, whenFalse] = args;
  if (lhs === undefined || op === undefined || rhs === undefined || whenTrue === undefined || !IF_OPERATORS.has(op)) return undefined;
  return { lhs, op: op as IfOperator, rhs, whenTrue, whenFalse: whenFalse ?? '' };
}

const DECIMAL_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function asNumber(v: string): number | undefined {
  const t = v.trim();
  if (!DECIMAL_NUMBER.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/** Evaluates an `IF` comparison: numerically when both sides are finite decimal numbers, lexically (UTF-16 order) otherwise. */
export function evaluateIf(spec: IfSpec): string {
  const a = asNumber(spec.lhs);
  const b = asNumber(spec.rhs);
  const [l, r]: [number | string, number | string] = a !== undefined && b !== undefined ? [a, b] : [spec.lhs, spec.rhs];
  let holds: boolean;
  switch (spec.op) {
    case '=':
    case '==':
      holds = l === r;
      break;
    case '<>':
    case '!=':
      holds = l !== r;
      break;
    case '<':
      holds = l < r;
      break;
    case '>':
      holds = l > r;
      break;
    case '<=':
      holds = l <= r;
      break;
    default:
      holds = l >= r;
  }
  return holds ? spec.whenTrue : spec.whenFalse;
}

/** `true` for a code point that may be shown: not a C0/C1 control, surrogate or out-of-range value. */
function isDisplayableCodePoint(code: number): boolean {
  if (!Number.isInteger(code) || code <= 0x1f || code > 0x10ffff) return false;
  if (code >= 0x7f && code <= 0x9f) return false;
  return code < 0xd800 || code > 0xdfff;
}

const SYMBOL_FONTS = /^(symbol|wingdings\b.*|webdings)$/i;

/** Text of a `SYMBOL` field: `symbolText` for Symbol / Wingdings / Webdings fonts, the plain code point otherwise; `''` when not displayable. */
export function evaluateSymbol(spec: SymbolSpec): string {
  if (!isDisplayableCodePoint(spec.code)) return '';
  if (spec.font !== undefined && SYMBOL_FONTS.test(spec.font.trim())) return symbolText(spec.code.toString(16), spec.font);
  return String.fromCodePoint(spec.code);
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

const docVariablesByArchive = new WeakMap<object, ReadonlyMap<string, string>>();

/** Registers a package's `w:settings/w:docVars` (keys lower-cased) for `DOCVARIABLE` fields; call before parsing parts. */
export function setDocumentVariables(archive: object, vars: ReadonlyMap<string, string>): void {
  docVariablesByArchive.set(archive, vars);
}

/** The `w:docVar/@w:val` named `name` (case-insensitive), or `undefined`. */
export function lookupDocumentVariable(ctx: DocxContext, name: string): string | undefined {
  return docVariablesByArchive.get(ctx.archive)?.get(name.trim().toLowerCase());
}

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
  } else if (parsed.symbol !== undefined) {
    computed = evaluateSymbol(parsed.symbol);
  } else if (parsed.condition !== undefined) {
    computed = evaluateIf(parsed.condition);
  } else if (parsed.docVarName !== undefined) {
    const raw = lookupDocumentVariable(ctx, parsed.docVarName);
    computed = raw === undefined ? undefined : applyTextCase(raw, parsed.textCase);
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

/** Reads `\* roman|ROMAN|alphabetic|ALPHABETIC|arabic` number format switches on `PAGE` / `NUMPAGES` (§17.16.4.3). */
function parseFieldNumberFormat(tokens: readonly string[]): string | undefined {
  let fmt: string | undefined;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (!t.startsWith('\\*')) continue;
    const raw = t.length > 2 ? t.slice(2) : (tokens[++i] ?? '');
    const upper = raw.toUpperCase();
    if (upper === 'ROMAN') fmt = raw === raw.toLowerCase() ? 'lowerRoman' : 'upperRoman';
    else if (upper === 'ALPHABETIC') fmt = raw === raw.toLowerCase() ? 'lowerLetter' : 'upperLetter';
    else if (upper === 'ARABIC') fmt = 'decimal';
  }
  return fmt;
}

/** Classifies a field instruction such as `PAGE \* MERGEFORMAT` or `HYPERLINK "https://x" \l "anchor"`. */
export function parseFieldInstruction(instr: string): ParsedInstruction {
  const tokens = tokenize(instr.trim());
  const name = (tokens[0] ?? '').toUpperCase();
  switch (name) {
    case 'PAGE': {
      const numberFormat = parseFieldNumberFormat(tokens);
      return { kind: 'page', fieldType: 'page', ...(numberFormat !== undefined ? { numberFormat } : {}) };
    }
    case 'NUMPAGES':
    case 'SECTIONPAGES': {
      const numberFormat = parseFieldNumberFormat(tokens);
      return { kind: 'numpages', fieldType: 'numpages', ...(numberFormat !== undefined ? { numberFormat } : {}) };
    }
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
    case 'DOCVARIABLE': {
      // `DOCVARIABLE <name>` / `DOCVARIABLE "Some name"`: the first non-switch token is the document variable name.
      let varName: string | undefined;
      for (let i = 1; i < tokens.length && varName === undefined; i++) {
        const t = tokens[i] as string;
        if (t === '\\*') i++;
        else if (!t.startsWith('\\')) varName = t;
      }
      if (varName === undefined) return { kind: 'other', fieldType: 'unknown' };
      const textCase = parseTextCase(tokens);
      return { kind: 'docprop', fieldType: 'unknown', docVarName: varName, ...(textCase !== undefined ? { textCase } : {}) };
    }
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
    case 'SYMBOL': {
      const symbol = parseSymbol(tokens);
      return symbol === undefined ? { kind: 'other', fieldType: 'unknown' } : { kind: 'symbol', fieldType: 'unknown', symbol };
    }
    case 'IF': {
      const condition = parseIf(tokens);
      return condition === undefined ? { kind: 'other', fieldType: 'unknown' } : { kind: 'if', fieldType: 'unknown', condition };
    }
    case 'HYPERLINK': {
      let target: string | undefined;
      let anchor: string | undefined;
      let tooltip: string | undefined;
      for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i] as string;
        if (t === '\\l') {
          anchor = tokens[i + 1];
          i++;
        } else if (t.toLowerCase().startsWith('\\o')) {
          // `\o "Tooltip"`, `\o Tooltip` or the glued `\o"Tooltip"`.
          const arg = t.length > 2 ? unquote(t.slice(2)) : tokens[++i];
          if (arg !== undefined && arg !== '') tooltip = arg;
        } else if (t.startsWith('\\')) {
          if (t === '\\t' || t === '\\m') i++;
        } else if (target === undefined) {
          target = t;
        }
      }
      let href: string | undefined;
      if (target !== undefined) href = anchor !== undefined ? `${target}#${anchor}` : target;
      else if (anchor !== undefined) href = `#${anchor}`;
      return { kind: 'hyperlink', fieldType: 'unknown', ...(href !== undefined ? { href } : {}), ...(tooltip !== undefined ? { tooltip } : {}) };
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
  if (parsed.tooltip !== undefined) frame.tooltip = parsed.tooltip;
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
    const parsed = parseFieldInstruction(frame.instr);
    return [
      {
        kind: 'field',
        fieldType: parsed.fieldType,
        fallbackText: text !== '' ? text : frame.kind === 'date' ? '' : '1',
        style: firstStyle(frame.swallowed),
        ...(parsed.numberFormat !== undefined ? { numberFormat: parsed.numberFormat } : {}),
      },
    ];
  }
  if (frame.kind === 'docprop' || frame.kind === 'seq' || frame.kind === 'symbol' || frame.kind === 'if') {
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
        ...(frame.tooltip !== undefined ? { tooltip: frame.tooltip } : {}),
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
