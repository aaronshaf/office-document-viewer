import fc from 'fast-check';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import { DiagnosticCollector } from '../../src/diagnostics.js';
import type { DocumentProperties, DocxContext } from '../../src/formats/docx/context.js';
import {
  addInstruction,
  beginField,
  computedDateText,
  emitInline,
  endField,
  evaluateIf,
  evaluateSymbol,
  flushSwallowingFields,
  lookupDocumentProperty,
  parseFieldInstruction,
  resolveComputedField,
  separateField,
  textOfNodes,
  unwrapNestedLinks,
} from '../../src/formats/docx/fields.js';
import { symbolText } from '../../src/formats/docx/run.js';
import { emptyStyleSheet, EMPTY_NUMBERING, NumberingState } from '../../src/index.js';
import { EMPTY_RELATIONSHIPS } from '../../src/archive/opc.js';
import type { InlineNode, RunStyle } from '../../src/ir/types.js';

function makeContext(): DocxContext {
  return {
    archive: { parts: new Map(), totalBytes: 0, lowerIndex: new Map() },
    theme: undefined,
    styles: emptyStyleSheet(),
    numbering: new NumberingState(EMPTY_NUMBERING),
    diagnostics: new DiagnosticCollector(),
    assets: {},
    counters: { footnote: 0, endnote: 0, paragraph: 0, section: 0, footnoteInSection: 0, endnoteInSection: 0 },
    headerFooterCache: new Map(),
    partPath: 'word/document.xml',
    rels: EMPTY_RELATIONSHIPS,
    table: undefined,
    fieldStack: [],
    activeCommentIds: new Set<string>(),
  };
}

const byCheckpoint = (observations: ReadonlyArray<Observation>): Map<string, unknown> => new Map(observations.map((o) => [o.checkpoint, o.value]));

/** Key-order independent rendering that keeps `undefined` / `NaN` members visible (a present-but-undefined key is a difference). */
function canon(value: unknown): string {
  if (value === undefined) return '<undefined>';
  if (typeof value === 'number' && Number.isNaN(value)) return '<NaN>';
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(record[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Runs `fn`, turning a thrown error into an observable string so a crash is a difference, not an aborted run. */
function attempt<T>(fn: () => T): T | string {
  try {
    return fn();
  } catch (error) {
    return `<threw ${(error as Error).message}>`;
  }
}

type CaseMode = 'upper' | 'lower' | 'firstCap' | 'caps';

/** Word's `\* Upper|Lower|FirstCap|Caps` text-case formatting, spelled out independently of `applyTextCase`. */
function refCase(text: string, mode: CaseMode | undefined): string {
  if (mode === 'upper') return text.toUpperCase();
  if (mode === 'lower') return text.toLowerCase();
  if (mode === 'firstCap') return text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1).toLowerCase();
  if (mode === 'caps') return text.toLowerCase().split(/(\s+)/).map((w) => (w.length === 0 ? w : w[0]!.toUpperCase() + w.slice(1))).join('');
  return text;
}

/** `YYYY-MM-DD` of an ISO 8601 date or date-time (the stored `dcterms` value); any other text is shown unchanged. */
function refIsoDay(value: string): string {
  const t = value.trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(t.slice(0, 10)) && t.length >= 10;
  if (dateOnly && (t.length === 10 || /^[T\s]$/.test(t[10] as string))) return t.slice(0, 10);
  return value;
}

/** Plain text of inline nodes, per the IR: runs, link children, field fallbacks, tabs and ruby bases. */
function refText(nodes: readonly InlineNode[]): string {
  return nodes
    .map((n) => {
      switch (n.kind) {
        case 'text':
          return n.text;
        case 'hyperlink':
          return refText(n.children);
        case 'field':
          return n.fallbackText;
        case 'tab':
          return '\t';
        case 'ruby':
          return refText(n.base);
        default:
          return '';
      }
    })
    .join('');
}

const text = (t: string, style: RunStyle = {}): InlineNode => ({ kind: 'text', text: t, style });

// ---------------------------------------------------------------------------
// fields.hyperlink-sanitization
// ---------------------------------------------------------------------------

interface LinkPlan {
  readonly safe: boolean;
  /** Instruction text, ready for `addInstruction`. */
  readonly instr: string;
  readonly href?: string;
  readonly tooltip?: string;
}

const arbTipText = fc.stringMatching(/^[A-Za-z0-9]+( [A-Za-z0-9]+){0,3}$/).filter((s) => s.length > 0 && s.length <= 40);
const arbBookmark = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,15}$/);
const arbHost = fc.stringMatching(/^[a-z][a-z0-9]{0,9}(\.[a-z]{2,5}){1,2}$/);
const arbPath = fc.stringMatching(/^(\/[A-Za-z0-9_.-]{1,8}){0,3}(\?[a-z]=[0-9]{1,3})?$/);

/** Scheme spelled with random casing and (optionally) an embedded tab / newline / zero-width space. */
const arbHostileScheme = fc
  .tuple(
    fc.constantFrom('javascript', 'vbscript', 'data'),
    fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }),
    fc.constantFrom('', '\t', '\n', '​', ' '),
    fc.integer({ min: 1, max: 5 }),
  )
  .map(([name, flips, junk, at]) => {
    const cased = [...name].map((ch, i) => (flips[i % flips.length] === true ? ch.toUpperCase() : ch)).join('');
    return `${cased.slice(0, at)}${junk}${cased.slice(at)}:`;
  });

const arbHostile: fc.Arbitrary<LinkPlan> = fc
  .tuple(
    arbHostileScheme,
    fc.constantFrom('alert(1)', 'text/html,<b>x</b>', '//evil.example', ''),
    fc.option(arbBookmark, { nil: undefined }),
    fc.option(arbTipText, { nil: undefined }),
    fc.boolean(),
  )
  .map(([scheme, payload, anchor, tip, tipFirst]) => {
    const target = `"${scheme}${payload.replace(/"/g, '')}"`;
    const parts = [target, ...(anchor !== undefined ? [`\\l "${anchor}"`] : [])];
    const tipPart = tip !== undefined ? `\\o "${tip}"` : undefined;
    const ordered = tipPart === undefined ? parts : tipFirst ? [tipPart, ...parts] : [...parts, tipPart];
    return { safe: false, instr: `HYPERLINK ${ordered.join(' ')}` };
  });

const arbSafe: fc.Arbitrary<LinkPlan> = fc
  .tuple(
    fc.oneof(
      fc.tuple(fc.constantFrom('https', 'http'), arbHost, arbPath).map(([sch, host, path]) => `${sch}://${host}${path}`),
      fc.tuple(fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/), arbHost).map(([user, host]) => `mailto:${user}@${host}`),
      fc.constant<string | undefined>(undefined),
    ),
    fc.option(arbBookmark, { nil: undefined }),
    fc.option(arbTipText, { nil: undefined }),
    fc.boolean(),
  )
  .filter(([target, anchor]) => target !== undefined || anchor !== undefined)
  .map(([target, anchor, tip, tipFirst]) => {
    const parts = [...(target !== undefined ? [`"${target}"`] : []), ...(anchor !== undefined ? [`\\l "${anchor}"`] : [])];
    const tipPart = tip !== undefined ? `\\o "${tip}"` : undefined;
    const ordered = tipPart === undefined ? parts : tipFirst ? [tipPart, ...parts] : [...parts, tipPart];
    const href = target !== undefined ? (anchor !== undefined ? `${target}#${anchor}` : target) : `#${anchor}`;
    return { safe: true, instr: `HYPERLINK ${ordered.join(' ')}`, href, ...(tip !== undefined ? { tooltip: tip } : {}) };
  });

const arbLinkPlans = fc.array(fc.oneof(arbHostile, arbSafe), { minLength: 1, maxLength: 8 });

interface LinkView {
  readonly hyperlinks: ReadonlyArray<{ readonly href: string; readonly external: boolean; readonly tooltip: string | null }>;
  readonly text: string;
  /** Number of `UNSAFE_HREF` warnings: one per removed link. */
  readonly warnings: number;
}

oracleProperty({
  id: 'fields.hyperlink-sanitization',
  owns: [
    'packages/core/src/formats/docx/fields.ts#parseFieldInstruction',
    'packages/core/src/formats/docx/fields.ts#buildFieldNodes',
    'packages/core/src/formats/docx/fields.ts#endField',
    'packages/core/src/formats/docx/fields.ts#classifyFrame',
    'packages/core/src/formats/docx/fields.ts#unwrapNestedLinks',
  ],
  law: {
    statement:
      'A complex HYPERLINK field whose target uses a javascript:, vbscript: or data: scheme (in any casing, even with embedded tabs, newlines or zero-width spaces) never produces a hyperlink node, keeps its cached text as plain content and reports exactly one UNSAFE_HREF warning; a safe https:, http:, mailto: or \\l bookmark target always produces exactly one hyperlink with the exact URL (target#bookmark when both are given), external = not a fragment, and the \\o tooltip preserved verbatim.',
    authority: 'ECMA-376 §17.16.5.25 (HYPERLINK, \\l \\o switches) & core/src/security/sanitize.ts#sanitizeHref',
    limits: 'Quoted instruction arguments only; tooltips are alphanumeric words; one field per instruction, no nesting.',
  },
  histories: { arbitrary: arbLinkPlans, runs: 120, fixedSeeds: [5, 55] },
  model(plans): readonly LinkView[] {
    return plans.map((plan) => ({
      hyperlinks: plan.safe ? [{ href: plan.href as string, external: !(plan.href as string).startsWith('#'), tooltip: plan.tooltip ?? null }] : [],
      text: 'cached',
      warnings: plan.safe ? 0 : 1,
    }));
  },
  driver(plans, observe) {
    const views = plans.map((plan): LinkView | string => {
      try {
        const ctx = makeContext();
        const out: InlineNode[] = [];
        beginField(ctx);
        addInstruction(ctx, plan.instr);
        separateField(ctx);
        emitInline(ctx, out, { kind: 'text', text: 'cached', style: {} });
        endField(ctx, out);
        const hyperlinks: Array<{ href: string; external: boolean; tooltip: string | null }> = [];
        for (const n of out) if (n.kind === 'hyperlink') hyperlinks.push({ href: n.href, external: n.external, tooltip: n.tooltip ?? null });
        const warnings = ctx.diagnostics.toArray().filter((d) => d.code === 'UNSAFE_HREF').reduce((n, d) => n + d.count, 0);
        return { hyperlinks, text: textOfNodes(out), warnings };
      } catch (error) {
        return `<threw ${(error as Error).message}>`;
      }
    });
    observe('links', views);
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    return differs('links', 'hyperlink sanitization and tooltip preservation', byCheckpoint(observations).get('links'), expected) ?? pass;
  },
});


// ---------------------------------------------------------------------------
// fields.seq-counter-laws
// ---------------------------------------------------------------------------

type SeqFmt = 'arabic' | 'ROMAN' | 'roman' | 'ALPHABETIC' | 'alphabetic';

/** Every spelling Word accepts for a `\* format` argument, with the format it selects. */
const FMT_SPELLINGS: ReadonlyArray<readonly [string, SeqFmt]> = [
  ['ARABIC', 'arabic'],
  ['arabic', 'arabic'],
  ['Arabic', 'arabic'],
  ['ROMAN', 'ROMAN'],
  ['Roman', 'ROMAN'],
  ['roman', 'roman'],
  ['ALPHABETIC', 'ALPHABETIC'],
  ['Alphabetic', 'ALPHABETIC'],
  ['alphabetic', 'alphabetic'],
];

interface SeqStep {
  readonly id: string;
  /** `undefined` = no `\r`; a number = `\r N`; `'bad'` = `\r` with a non-numeric argument (ignored). */
  readonly reset: number | undefined | 'bad';
  readonly repeat: boolean;
  readonly hide: boolean;
  /** `\* format` switches in order: the last recognised one wins. */
  readonly formats: ReadonlyArray<readonly [string, SeqFmt]>;
  /** Switch argument glued to its switch (`\r5`, `\*ROMAN`) rather than separated by a space. */
  readonly glued: boolean;
  /** Trailing `\* MERGEFORMAT` noise. */
  readonly mergeFormat: boolean;
  /** Word cached a result (`7`): shown as-is, yet the counter still advances. */
  readonly cached: boolean;
  /** No sequence identifier at all: not a SEQ field. */
  readonly noId: boolean;
  /** `\s <level>` heading-level restart written before the identifier. */
  readonly leadLevel: boolean;
  /** A second positional word after the identifier (ignored). */
  readonly extraWord: boolean;
  /** A lone `\` token. */
  readonly lone: boolean;
  /** An unknown switch (`\z`) followed by a stray word that must not be read as a format. */
  readonly strayFormatWord: boolean;
}

const arbSeqStep: fc.Arbitrary<SeqStep> = fc.record({
  id: fc.constantFrom('Figure', 'figure', 'Table', 'TABLE', 'Eq'),
  reset: fc.oneof(
    { arbitrary: fc.constant<undefined>(undefined), weight: 4 },
    { arbitrary: fc.integer({ min: -2, max: 30 }), weight: 4 },
    { arbitrary: fc.constant<'bad'>('bad'), weight: 1 },
  ),
  repeat: fc.boolean(),
  hide: fc.boolean(),
  formats: fc.array(fc.constantFrom(...FMT_SPELLINGS), { maxLength: 3 }),
  glued: fc.boolean(),
  mergeFormat: fc.boolean(),
  cached: fc.boolean(),
  noId: fc.constantFrom(false, false, false, false, true),
  leadLevel: fc.boolean(),
  extraWord: fc.boolean(),
  lone: fc.boolean(),
  strayFormatWord: fc.boolean(),
});

function seqInstruction(s: SeqStep): string {
  const sw = (letter: string, arg: string): string => (s.glued ? `\\${letter}${arg}` : `\\${letter} ${arg}`);
  const parts = ['SEQ'];
  if (!s.noId) {
    if (s.leadLevel) parts.push(sw('s', '1'));
    parts.push(s.id);
    if (s.extraWord) parts.push('Appendix');
  }
  if (s.reset === 'bad') parts.push(sw('r', 'abc'));
  else if (s.reset !== undefined) parts.push(sw('r', String(s.reset)));
  if (s.repeat) parts.push('\\c');
  if (s.lone) parts.push('\\');
  if (s.hide) parts.push('\\h');
  for (const [word] of s.formats) parts.push(sw('*', word));
  if (s.mergeFormat) parts.push('\\* MERGEFORMAT');
  if (s.strayFormatWord && !s.noId) parts.push('\\z', 'ROMAN');
  return parts.join(' ');
}

function referenceRoman(n: number, upper: boolean): string {
  const table: ReadonlyArray<readonly [number, string]> = [
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
  ];
  let rest = n;
  let out = '';
  for (const [value, glyph] of table) {
    const times = Math.floor(rest / value);
    out += glyph.repeat(times);
    rest -= times * value;
  }
  return upper ? out : out.toLowerCase();
}

function referenceSeqText(n: number, fmt: SeqFmt): string {
  if (fmt === 'arabic' || n <= 0) return String(n);
  if (fmt === 'ROMAN' || fmt === 'roman') return n >= 4000 ? String(n) : referenceRoman(n, fmt === 'ROMAN');
  const base = fmt === 'ALPHABETIC' ? 65 : 97;
  return String.fromCharCode(base + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1);
}

const CACHED_SEVEN: InlineNode[] = [text('7', { bold: true })];

oracleProperty({
  id: 'fields.seq-counter-laws',
  owns: [
    'packages/core/src/formats/docx/fields.ts#advanceSeq',
    'packages/core/src/formats/docx/fields.ts#formatSeq',
    'packages/core/src/formats/docx/fields.ts#parseSeq',
    'packages/core/src/formats/docx/fields.ts#resolveComputedField',
    'packages/core/src/formats/docx/fields.ts#parseFieldInstruction',
    'packages/core/src/formats/docx/fields.ts#tokenize',
  ],
  law: {
    statement:
      'Every SEQ field advances the document-wide counter of its case-insensitive identifier, even when Word cached a result (which is then shown unchanged): \\r N restarts the sequence at N (a non-numeric \\r argument is ignored), \\c repeats the current number (1 when the sequence has not started), otherwise the number grows by one; \\h hides the result; the last recognised \\* ARABIC|ROMAN|roman|ALPHABETIC|alphabetic switch (any casing of ARABIC) formats it (Roman up to 3999, letters repeated past z, plain decimal for n <= 0 or Roman >= 4000); \\s <level>, lone backslashes, unknown switches and extra positional words never change the identifier or format; an instruction without an identifier is not a sequence at all. Counters of different identifiers are independent.',
    authority: 'ECMA-376 §17.16.5.57 (SEQ) & core/src/formats/docx/fields.ts#advanceSeq',
    limits: 'Switch arguments are integers within -2..30; heading-level restarts (\\s) are accepted but not tracked; \\n is not exercised.',
  },
  histories: { arbitrary: fc.array(arbSeqStep, { minLength: 1, maxLength: 40 }), runs: 150, fixedSeeds: [12, 34] },
  model(steps): { readonly parse: readonly string[]; readonly seq: readonly string[] } {
    const counters = new Map<string, number>();
    const parse = steps.map((s) => {
      if (s.noId) return canon({ kind: 'other', fieldType: 'unknown' });
      const format = s.formats.length > 0 ? (s.formats[s.formats.length - 1] as readonly [string, SeqFmt])[1] : 'arabic';
      return canon({
        kind: 'seq',
        fieldType: 'unknown',
        seq: { id: s.id, repeat: s.repeat, hide: s.hide, format, ...(typeof s.reset === 'number' ? { reset: s.reset } : {}) },
      });
    });
    const seq = steps.map((s) => {
      if (s.noId) return s.cached ? '7' : '';
      const key = s.id.toLowerCase();
      const current = counters.get(key);
      const value = typeof s.reset === 'number' ? s.reset : s.repeat ? (current ?? 1) : (current ?? 0) + 1;
      counters.set(key, value);
      const format = s.formats.length > 0 ? (s.formats[s.formats.length - 1] as readonly [string, SeqFmt])[1] : 'arabic';
      if (s.cached) return '7';
      return s.hide ? '' : referenceSeqText(value, format);
    });
    return { parse, seq };
  },
  driver(steps, observe) {
    const ctx = makeContext();
    observe(
      'parse',
      steps.map((s) => attempt(() => canon(parseFieldInstruction(seqInstruction(s))))),
    );
    observe(
      'seq',
      steps.map((s) => attempt(() => textOfNodes(resolveComputedField(ctx, seqInstruction(s), s.cached ? CACHED_SEVEN : [], {})))),
    );
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const seen = byCheckpoint(observations);
    return (
      differs('parse', 'SEQ instruction parsing (identifier, \\r, \\c, \\h, format)', seen.get('parse'), expected.parse) ??
      differs('seq', 'SEQ field results against the reference counter model', seen.get('seq'), expected.seq) ??
      pass
    );
  },
});

// ---------------------------------------------------------------------------
// fields.if-and-symbol-laws
// ---------------------------------------------------------------------------

type CompareOp = '=' | '==' | '<>' | '!=' | '<' | '>' | '<=' | '>=';

type SymbolFontMode = 'quoted' | 'bare' | 'gluedQuoted' | 'gluedBare' | 'empty' | 'gluedEmpty' | 'gluedLoneQuote' | 'gluedHalfOpen' | 'gluedHalfClosed';
type BadSymbolCode = 'word' | 'digitsThenWord' | 'tooManyDigits' | 'badHex' | 'tooManyHexDigits' | 'missing';

interface SymbolFont {
  readonly name: string;
  readonly mode: SymbolFontMode;
}

type ExprPlan =
  | {
      readonly kind: 'if';
      readonly lhs: string;
      readonly op: CompareOp;
      readonly quoteOp: boolean;
      readonly rhs: string;
      readonly whenTrue: string;
      readonly whenFalse: string | undefined;
      /** A switch (with its argument) or bare switch written at `switchAt` among the arguments. */
      readonly switchText: string | undefined;
      readonly switchAt: number;
    }
  | { readonly kind: 'ifShort'; readonly arity: number }
  | { readonly kind: 'ifBadOp'; readonly op: string }
  | {
      readonly kind: 'symbol';
      readonly code: number;
      readonly form: 'dec' | 'hexLower' | 'hexUpper' | 'hexBigX';
      readonly fonts: readonly SymbolFont[];
      /** Switches (`\s 12`, `\* MERGEFORMAT`, `\u` …) and where the code token sits among them. */
      readonly switches: readonly string[];
      readonly codeAt: number;
      /** Positional tokens after the code, which must be ignored. */
      readonly extras: readonly string[];
    }
  | { readonly kind: 'symbolBad'; readonly bad: BadSymbolCode; readonly trailingCode: boolean }
  | { readonly kind: 'garbage'; readonly head: 'IF' | 'SYMBOL'; readonly tail: string };

const arbOperand = fc.oneof(
  fc.integer({ min: -20, max: 20 }).map(String),
  fc.constantFrom('2.50', '2.5', '-0', '0', '1e1', '10', '9', '.5', '5.', '+3', '007', '7', '-1.5E+1', '1e-2', '+.5', '1e999', '-1e999', '12.', '1.2.3'),
  fc.constantFrom('apple', 'Apple', 'banana', '10a', '9a', 'five', 'foo bar', 'zeta', '', ' 4 ', '0x10', 'Infinity', '1e', '--1', '1 2', 'NaN', '-', '+'),
);
const arbOp = fc.constantFrom<CompareOp>('=', '==', '<>', '!=', '<', '>', '<=', '>=');
const arbBranch = fc.constantFrom('yes', 'no', 'Alpha beta', '', '0', '42');
const IF_SWITCHES = ['\\* MERGEFORMAT', '\\# "0.00"', '\\@ "d MMMM"', '\\h', '\\# 0', '\\z', '\\'] as const;

const arbCodePoint = fc.oneof(
  fc.integer({ min: 0x20, max: 0x7e }),
  fc.integer({ min: 0xa0, max: 0xff }),
  fc.integer({ min: 0x370, max: 0x3ff }),
  fc.integer({ min: 0x2000, max: 0x2bff }),
  fc.integer({ min: 0xf000, max: 0xf0ff }),
  fc.integer({ min: 0x1f300, max: 0x1f5ff }),
  fc.integer({ min: 0, max: 0x1f }),
  fc.integer({ min: 0x7f, max: 0x9f }),
  fc.integer({ min: 0xd800, max: 0xdfff }),
  fc.integer({ min: 0x110000, max: 0x300000 }),
  fc.constantFrom(0, 1, 0x1f, 0x20, 0x7e, 0x7f, 0x80, 0x9f, 0xa0, 0xd7ff, 0xd800, 0xdfff, 0xe000, 0xffff, 0x10000, 0x10ffff, 0x110000, 0xffffffff),
);

const SYMBOL_FONT_NAMES = ['Arial', 'Symbol', 'symbol', 'SYMBOL', 'Wingdings', 'Wingdings 2', 'Wingdings2', 'Webdings', 'Webdings 2', 'Symbol Std', 'Times New Roman', ' Symbol '];

const arbSymbolFont: fc.Arbitrary<SymbolFont> = fc
  .tuple(
    fc.constantFrom(...SYMBOL_FONT_NAMES),
    fc.constantFrom<SymbolFontMode>('quoted', 'bare', 'gluedQuoted', 'gluedBare', 'empty', 'gluedEmpty', 'gluedLoneQuote', 'gluedHalfOpen', 'gluedHalfClosed'),
  )
  .map(([name, mode]) => {
    const plain = /^\S+$/.test(name);
    // A font with spaces can only be written quoted and separated from its switch.
    const effective: SymbolFontMode = plain || mode === 'quoted' || mode === 'empty' || mode === 'gluedEmpty' || mode === 'gluedLoneQuote' ? mode : 'quoted';
    return { name, mode: effective };
  });

/** Tokens of one `\f` switch, and the font it selects (`undefined` when it selects none). */
function renderSymbolFont(f: SymbolFont): { readonly tokens: readonly string[]; readonly font: string | undefined } {
  switch (f.mode) {
    case 'quoted':
      return { tokens: ['\\f', `"${f.name}"`], font: f.name };
    case 'bare':
      return { tokens: ['\\f', f.name], font: f.name };
    case 'gluedQuoted':
      return { tokens: [`\\f"${f.name}"`], font: f.name };
    case 'gluedBare':
      return { tokens: [`\\f${f.name}`], font: f.name };
    case 'empty':
      return { tokens: ['\\f', '""'], font: undefined };
    case 'gluedEmpty':
      return { tokens: ['\\f""'], font: undefined };
    case 'gluedLoneQuote':
      return { tokens: ['\\f"'], font: '"' };
    case 'gluedHalfOpen':
      return { tokens: [`\\f"${f.name}`], font: `"${f.name}` };
    default:
      return { tokens: [`\\f${f.name}"`], font: `${f.name}"` };
  }
}

const SYMBOL_SWITCHES = ['\\s 12', '\\s12', '\\* MERGEFORMAT', '\\*MERGEFORMAT', '\\u', '\\a', '\\j', '\\h', '\\'] as const;

const arbExpr: fc.Arbitrary<ExprPlan> = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constant<'if'>('if'),
      lhs: arbOperand,
      op: arbOp,
      quoteOp: fc.boolean(),
      rhs: arbOperand,
      whenTrue: arbBranch,
      whenFalse: fc.option(arbBranch, { nil: undefined }),
      switchText: fc.option(fc.constantFrom(...IF_SWITCHES), { nil: undefined, freq: 3 }),
      switchAt: fc.nat(5),
    }),
    weight: 6,
  },
  { arbitrary: fc.record({ kind: fc.constant<'ifShort'>('ifShort'), arity: fc.nat(3) }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant<'ifBadOp'>('ifBadOp'), op: fc.constantFrom('~', '=>', '=<', '===', '<<', 'is', '==>', '') }), weight: 1 },
  {
    arbitrary: fc.record({
      kind: fc.constant<'symbol'>('symbol'),
      code: arbCodePoint,
      form: fc.constantFrom<'dec' | 'hexLower' | 'hexUpper' | 'hexBigX'>('dec', 'hexLower', 'hexUpper', 'hexBigX'),
      fonts: fc.array(arbSymbolFont, { maxLength: 2 }),
      switches: fc.array(fc.constantFrom(...SYMBOL_SWITCHES), { maxLength: 3 }),
      codeAt: fc.nat(6),
      extras: fc.array(fc.constantFrom('66', 'foo', '0x42', '\\', 'bar'), { maxLength: 2 }),
    }),
    weight: 6,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant<'symbolBad'>('symbolBad'),
      bad: fc.constantFrom<BadSymbolCode>('word', 'digitsThenWord', 'tooManyDigits', 'badHex', 'tooManyHexDigits', 'missing'),
      trailingCode: fc.boolean(),
    }),
    weight: 1,
  },
  { arbitrary: fc.record({ kind: fc.constant<'garbage'>('garbage'), head: fc.constantFrom<'IF' | 'SYMBOL'>('IF', 'SYMBOL'), tail: fc.string({ maxLength: 40 }) }), weight: 1 },
);

const quote = (v: string): string => `"${v}"`;

const BAD_CODE_TOKEN: Record<Exclude<BadSymbolCode, 'missing'>, string> = {
  word: 'abc',
  digitsThenWord: '12x',
  tooManyDigits: '12345678901',
  badHex: '0xZZ',
  tooManyHexDigits: '0x123456789',
};

function symbolCodeToken(plan: Extract<ExprPlan, { kind: 'symbol' }>): string {
  switch (plan.form) {
    case 'dec':
      return String(plan.code);
    case 'hexLower':
      return `0x${plan.code.toString(16)}`;
    case 'hexUpper':
      return `0x${plan.code.toString(16).toUpperCase()}`;
    default:
      return `0X${plan.code.toString(16)}`;
  }
}

function exprInstruction(plan: ExprPlan): string {
  switch (plan.kind) {
    case 'garbage':
      return `${plan.head} ${plan.tail}`;
    case 'ifShort':
      return ['IF', ...['"a"', '=', '"b"'].slice(0, plan.arity)].join(' ');
    case 'ifBadOp':
      return ['IF', '"a"', plan.op, '"b"', '"yes"', '"no"'].join(' ');
    case 'if': {
      const args = [quote(plan.lhs), plan.quoteOp ? quote(plan.op) : plan.op, quote(plan.rhs), quote(plan.whenTrue), ...(plan.whenFalse !== undefined ? [quote(plan.whenFalse)] : [])];
      if (plan.switchText !== undefined) args.splice(Math.min(plan.switchAt, args.length), 0, plan.switchText);
      return ['IF', ...args].join(' ');
    }
    case 'symbolBad': {
      const code = plan.bad === 'missing' ? [] : [BAD_CODE_TOKEN[plan.bad]];
      return ['SYMBOL', ...code, ...(plan.trailingCode && plan.bad !== 'missing' ? ['65'] : [])].join(' ');
    }
    default: {
      const units = [...plan.fonts.map((f) => renderSymbolFont(f).tokens.join(' ')), ...plan.switches];
      units.splice(Math.min(plan.codeAt, units.length), 0, symbolCodeToken(plan));
      return ['SYMBOL', ...units, ...plan.extras].join(' ');
    }
  }
}

/** Plain decimal literals only: digits with an optional sign, fraction and exponent. */
function referenceNumber(v: string): number | undefined {
  const t = v.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

function referenceIf(plan: Extract<ExprPlan, { kind: 'if' }>): string {
  const a = referenceNumber(plan.lhs);
  const b = referenceNumber(plan.rhs);
  const order = a !== undefined && b !== undefined ? Math.sign(a - b) : plan.lhs < plan.rhs ? -1 : plan.lhs > plan.rhs ? 1 : 0;
  const holds: Record<CompareOp, boolean> = {
    '=': order === 0,
    '==': order === 0,
    '<>': order !== 0,
    '!=': order !== 0,
    '<': order < 0,
    '>': order > 0,
    '<=': order <= 0,
    '>=': order >= 0,
  };
  return holds[plan.op] ? plan.whenTrue : (plan.whenFalse ?? '');
}

/** Code points a SYMBOL field may show: printable ASCII, then everything from U+00A0 to U+10FFFF except surrogates. */
const displayable = (c: number): boolean => (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0x10ffff && !(c >= 0xd800 && c <= 0xdfff));

/** Fonts whose code points go through the Symbol / Wingdings / Webdings glyph tables: exactly those names, ignoring case and padding. */
const SYMBOLIC_FONT = /^(symbol|webdings|wingdings(?![A-Za-z0-9_]).*)$/i;

function referenceSymbolText(code: number, font: string | undefined): string {
  if (!displayable(code)) return '';
  return font !== undefined && SYMBOLIC_FONT.test(font.trim()) ? symbolText(code.toString(16), font) : String.fromCodePoint(code);
}

function referenceSymbolFont(plan: Extract<ExprPlan, { kind: 'symbol' }>): string | undefined {
  let font: string | undefined;
  for (const f of plan.fonts) font = renderSymbolFont(f).font ?? font;
  return font;
}

const OTHER_PARSE = canon({ kind: 'other', fieldType: 'unknown' });

interface ExprExpectation {
  readonly parse: string | null;
  readonly text: string | null;
}

function expectExpr(plan: ExprPlan): ExprExpectation {
  switch (plan.kind) {
    case 'garbage':
      return { parse: null, text: null };
    case 'ifShort':
    case 'ifBadOp':
    case 'symbolBad':
      return { parse: OTHER_PARSE, text: '' };
    case 'if':
      return {
        parse: canon({
          kind: 'if',
          fieldType: 'unknown',
          condition: { lhs: plan.lhs, op: plan.op, rhs: plan.rhs, whenTrue: plan.whenTrue, whenFalse: plan.whenFalse ?? '' },
        }),
        text: referenceIf(plan),
      };
    default: {
      const font = referenceSymbolFont(plan);
      return {
        parse: canon({ kind: 'symbol', fieldType: 'unknown', symbol: { code: plan.code, ...(font !== undefined ? { font } : {}) } }),
        text: referenceSymbolText(plan.code, font),
      };
    }
  }
}

oracleProperty({
  id: 'fields.if-and-symbol-laws',
  owns: [
    'packages/core/src/formats/docx/fields.ts#evaluateIf',
    'packages/core/src/formats/docx/fields.ts#evaluateSymbol',
    'packages/core/src/formats/docx/fields.ts#parseIf',
    'packages/core/src/formats/docx/fields.ts#parseSymbol',
    'packages/core/src/formats/docx/fields.ts#parseFieldInstruction',
    'packages/core/src/formats/docx/fields.ts#resolveComputedField',
    'packages/core/src/formats/docx/fields.ts#isDisplayableCodePoint',
    'packages/core/src/formats/docx/fields.ts#asNumber',
    'packages/core/src/formats/docx/fields.ts#unquote',
  ],
  law: {
    statement:
      'An uncached IF <lhs> <op> <rhs> <true> [<false>] compares numerically when both operands are plain decimal numbers (sign, fraction, exponent; finite) and by UTF-16 code-unit order otherwise (=, ==, <>, !=, <, >, <=, >=, quoted or bare) and shows the true or false text (empty when the false text is omitted); its \\* \\# \\@ switches and their arguments, and any other switch, never become operands; fewer than four operands or an unknown operator is not an IF at all. An uncached SYMBOL <code> [\\f font] [\\s size] decodes a decimal or 0x-hex code point (at most 10 decimal / 8 hex digits, the first positional token only, later words ignored, a malformed first token makes it no SYMBOL at all), takes the last non-empty \\f font (separated, bare, or glued with matching quotes), routes Symbol / Wingdings / Webdings fonts through symbolText, and shows nothing for control characters (U+0000-U+001F, U+007F-U+009F), surrogates and codes above U+10FFFF. Neither field ever throws, whatever the instruction text.',
    authority: 'ECMA-376 §17.16.5.28 (IF), §17.16.5.62 (SYMBOL) & core/src/formats/docx/fields.ts#evaluateIf',
    limits: 'Nested fields, wildcards and case-insensitive text comparison are not modelled; random garbage instructions are only checked for not throwing.',
  },
  histories: { arbitrary: fc.array(arbExpr, { minLength: 1, maxLength: 12 }), runs: 200, fixedSeeds: [21, 43] },
  model(plans): readonly ExprExpectation[] {
    return plans.map(expectExpr);
  },
  driver(plans, observe) {
    observe(
      'results',
      plans.map((plan) =>
        attempt(() => {
          const instr = exprInstruction(plan);
          const parsed = parseFieldInstruction(instr);
          const nodes = resolveComputedField(makeContext(), instr, [], {});
          const direct =
            parsed.condition !== undefined ? evaluateIf(parsed.condition) : parsed.symbol !== undefined ? evaluateSymbol(parsed.symbol) : '';
          return { parse: canon(parsed), text: textOfNodes(nodes), nodes: canon(nodes), direct };
        }),
      ),
    );
  },
  check(plans, observations: ReadonlyArray<Observation>, expected: readonly ExprExpectation[]): Verdict {
    const actual = byCheckpoint(observations).get('results') as ReadonlyArray<{ parse: string; text: string; nodes: string; direct: string } | string>;
    const threw = actual.findIndex((r) => typeof r === 'string');
    if (threw >= 0) return differs('results', `field ${exprInstruction(plans[threw] as ExprPlan)} must not throw`, actual[threw], 'a result') ?? pass;
    const views = actual.map((r, i) => {
      const record = r as { parse: string; text: string; nodes: string; direct: string };
      const garbage = plans[i]?.kind === 'garbage';
      return garbage ? null : { parse: record.parse, text: record.text, direct: record.direct, nodes: record.nodes };
    });
    const model = expected.map((e) => {
      if (e.text === null) return null;
      return { parse: e.parse, text: e.text, direct: e.text, nodes: canon(e.text === '' ? [] : [text(e.text)]) };
    });
    return differs('results', 'IF / SYMBOL parsing and results against the reference model', views, model) ?? pass;
  },
});

// ---------------------------------------------------------------------------
// fields.instruction-and-docprop-laws
// ---------------------------------------------------------------------------

const casings = (name: string): string[] => [name, name.toLowerCase(), name[0] + name.slice(1).toLowerCase()];
const arbCasing = (name: string): fc.Arbitrary<string> => fc.constantFrom(...casings(name));

const CASE_SPELLINGS: Readonly<Record<CaseMode, readonly string[]>> = {
  upper: ['Upper', 'UPPER', 'upper'],
  lower: ['Lower', 'LOWER', 'lower'],
  firstCap: ['FirstCap', 'FIRSTCAP', 'firstcap'],
  caps: ['Caps', 'CAPS', 'caps'],
};

interface CaseSwitch {
  readonly mode: CaseMode;
  readonly word: string;
  readonly glued: boolean;
}

const arbCaseSwitch: fc.Arbitrary<CaseSwitch> = fc
  .tuple(fc.constantFrom<CaseMode>('upper', 'lower', 'firstCap', 'caps'), fc.nat(2), fc.boolean())
  .map(([mode, i, glued]) => ({ mode, word: CASE_SPELLINGS[mode][i] as string, glued }));

const renderCaseSwitch = (s: CaseSwitch): string => (s.glued ? `\\*${s.word}` : `\\* ${s.word}`);
const lastCase = (list: readonly CaseSwitch[]): CaseMode | undefined => list[list.length - 1]?.mode;
/** Format switches that are not text-case switches. */
const FORMAT_NOISE = ['\\* MERGEFORMAT', '\\*MERGEFORMAT', '\\* CHARFORMAT'] as const;

type CachedKind = 'none' | 'emptyText' | 'text' | 'tab' | 'link';

function cachedNodes(kind: CachedKind): InlineNode[] {
  switch (kind) {
    case 'none':
      return [];
    case 'emptyText':
      return [text('')];
    case 'text':
      return [text('Word cached', { bold: true })];
    case 'tab':
      return [{ kind: 'tab' }];
    default:
      return [{ kind: 'hyperlink', href: 'https://cached.example/', external: true, children: [text('cached link')] }];
  }
}

type InstrSemantic =
  | { readonly t: 'none' }
  | { readonly t: 'date'; readonly prop: 'createdAt' | 'modifiedAt' | undefined; readonly textCase: CaseMode | undefined }
  | { readonly t: 'docpropName'; readonly name: string }
  | { readonly t: 'docpropShort'; readonly prop: 'title' | 'author' | 'subject' | 'keywords'; readonly arg: string | undefined };

interface InstrSpec {
  readonly instr: string;
  readonly parse: Readonly<Record<string, unknown>>;
  readonly semantic: InstrSemantic;
  readonly textCase?: CaseMode | undefined;
}

// --- page / numpages / sectionpages ---------------------------------------------------------------

const PAGE_FORMAT_WORDS: ReadonlyArray<readonly [string, string | undefined]> = [
  ['roman', 'lowerRoman'],
  ['ROMAN', 'upperRoman'],
  ['Roman', 'upperRoman'],
  ['alphabetic', 'lowerLetter'],
  ['ALPHABETIC', 'upperLetter'],
  ['Alphabetic', 'upperLetter'],
  ['arabic', 'decimal'],
  ['ARABIC', 'decimal'],
  ['Arabic', 'decimal'],
  ['MERGEFORMAT', undefined],
  ['CHARFORMAT', undefined],
];

const arbPageSpec: fc.Arbitrary<InstrSpec> = fc
  .tuple(
    fc.constantFrom('PAGE', 'NUMPAGES', 'SECTIONPAGES'),
    fc.nat(2),
    fc.array(fc.tuple(fc.constantFrom(...PAGE_FORMAT_WORDS), fc.boolean()), { maxLength: 3 }),
    fc.boolean(),
    fc.boolean(),
  )
  .map(([base, casing, switches, trailing, noise]) => {
    const name = casings(base)[casing] as string;
    const parts = switches.map(([[word], glued]) => (glued ? `\\*${word}` : `\\* ${word}`));
    if (noise) parts.push('\\# "0"');
    if (trailing) parts.push('\\*');
    let numberFormat: string | undefined;
    for (const [[, format]] of switches) numberFormat = format ?? numberFormat;
    const kind = base === 'PAGE' ? 'page' : 'numpages';
    return {
      instr: [name, ...parts].join(' '),
      parse: { kind, fieldType: kind, ...(numberFormat !== undefined ? { numberFormat } : {}) },
      semantic: { t: 'none' },
    };
  });

// --- date and time fields -------------------------------------------------------------------------

const arbDateSpec: fc.Arbitrary<InstrSpec> = fc
  .tuple(fc.constantFrom('CREATEDATE', 'SAVEDATE', 'DATE', 'TIME', 'PRINTDATE'), fc.nat(2), fc.array(arbCaseSwitch, { maxLength: 2 }), fc.boolean(), fc.boolean())
  .map(([base, casing, cases, picture, pictureFirst]) => {
    const name = casings(base)[casing] as string;
    const pic = picture ? ['\\@ "dd MMMM yyyy"'] : [];
    const sw = cases.map(renderCaseSwitch);
    const parts = pictureFirst ? [...pic, ...sw] : [...sw, ...pic];
    const prop = base === 'CREATEDATE' ? 'createdAt' : base === 'SAVEDATE' ? 'modifiedAt' : undefined;
    const textCase = prop !== undefined ? lastCase(cases) : undefined;
    return {
      instr: [name, ...parts].join(' '),
      parse: { kind: 'date', fieldType: 'date', ...(prop !== undefined ? { dateProp: prop } : {}), ...(textCase !== undefined ? { textCase } : {}) },
      semantic: { t: 'date', prop, textCase },
    };
  });

// --- DOCPROPERTY ----------------------------------------------------------------------------------

const DOCPROPERTY_NAMES = [
  'Title', 'AUTHOR', 'subject', 'Keywords', 'Comments', 'COMMENTS', 'CreateTime', 'createtime', 'SAVETIME', 'SaveTime',
  'Thesis Advisor', 'thesis advisor', 'DEPARTMENT', 'Department', 'Missing Prop',
] as const;

const arbDocPropertySpec: fc.Arbitrary<InstrSpec> = fc
  .tuple(
    fc.nat(2),
    fc.option(fc.tuple(fc.constantFrom(...DOCPROPERTY_NAMES), fc.boolean(), fc.boolean()), { nil: undefined, freq: 6 }),
    fc.array(arbCaseSwitch, { maxLength: 2 }),
    fc.array(arbCaseSwitch, { maxLength: 2 }),
    fc.option(fc.constantFrom(...FORMAT_NOISE), { nil: undefined }),
    fc.option(fc.constantFrom(...FORMAT_NOISE), { nil: undefined }),
  )
  .map(([casing, nameChoice, before, after, noiseBefore, noiseAfter]) => {
    const keyword = casings('DOCPROPERTY')[casing] as string;
    const pre = [...(noiseBefore !== undefined ? [noiseBefore] : []), ...before.map(renderCaseSwitch)];
    const post = [...after.map(renderCaseSwitch), ...(noiseAfter !== undefined ? [noiseAfter] : [])];
    const cases = [...before, ...after];
    if (nameChoice === undefined) {
      return { instr: [keyword, ...pre, ...post].join(' '), parse: { kind: 'other', fieldType: 'unknown' }, semantic: { t: 'none' } };
    }
    const [bare, padded, forceQuote] = nameChoice;
    const written = padded ? `  ${bare} ` : bare;
    const token = padded || forceQuote || /\s/.test(written) ? `"${written}"` : written;
    const textCase = lastCase(cases);
    return {
      instr: [keyword, ...pre, token, ...post].join(' '),
      parse: { kind: 'docprop', fieldType: 'unknown', docPropName: written, ...(textCase !== undefined ? { textCase } : {}) },
      semantic: { t: 'docpropName', name: written },
      textCase,
    };
  });

// --- TITLE / AUTHOR / SUBJECT / KEYWORDS ----------------------------------------------------------

const arbDocPropShortSpec: fc.Arbitrary<InstrSpec> = fc
  .tuple(
    fc.constantFrom<'TITLE' | 'AUTHOR' | 'SUBJECT' | 'KEYWORDS'>('TITLE', 'AUTHOR', 'SUBJECT', 'KEYWORDS'),
    fc.nat(2),
    fc.option(fc.constantFrom('Inline Value', 'single', 'MiXed Case', ''), { nil: undefined }),
    fc.boolean(),
    fc.array(arbCaseSwitch, { maxLength: 2 }),
    fc.option(fc.constantFrom(...FORMAT_NOISE), { nil: undefined }),
    fc.boolean(),
  )
  .map(([base, casing, arg, switchesFirst, cases, noise, noiseFlag]) => {
    const name = casings(base)[casing] as string;
    const argToken = arg === undefined ? [] : [arg === '' || /\s/.test(arg) || noiseFlag ? `"${arg}"` : arg];
    const sw = [...cases.map(renderCaseSwitch), ...(noise !== undefined ? [noise] : [])];
    const parts = switchesFirst ? [...sw, ...argToken] : [...argToken, ...sw];
    const textCase = lastCase(cases);
    return {
      instr: [name, ...parts].join(' '),
      parse: {
        kind: 'docprop',
        fieldType: 'unknown',
        docProp: base.toLowerCase(),
        ...(arg !== undefined ? { docPropArg: arg } : {}),
        ...(textCase !== undefined ? { textCase } : {}),
      },
      semantic: { t: 'docpropShort', prop: base.toLowerCase() as 'title' | 'author' | 'subject' | 'keywords', arg },
      textCase,
    };
  });

// --- TOC and unknown fields -----------------------------------------------------------------------

const arbOtherSpec: fc.Arbitrary<InstrSpec> = fc
  .constantFrom(
    ['TOC \\o "1-3" \\h \\z', 'toc'],
    ['toc', 'toc'],
    ['  Toc  \\f C', 'toc'],
    ['XYZ foo', 'unknown'],
    ['MERGEFIELD Name', 'unknown'],
    ['', 'unknown'],
    ['   ', 'unknown'],
    ['FOOTNOTE 1', 'unknown'],
    ['PAGES', 'unknown'],
    ['TOCX', 'unknown'],
  )
  .map(([instr, fieldType]) => ({ instr, parse: { kind: 'other', fieldType }, semantic: { t: 'none' } }));

// --- REF / PAGEREF / NOTEREF ----------------------------------------------------------------------

const arbXrefSpec: fc.Arbitrary<InstrSpec> = fc
  .tuple(
    fc.constantFrom('REF', 'PAGEREF', 'NOTEREF'),
    fc.nat(2),
    fc.option(fc.constantFrom('Chapter1', '_Toc123456', 'My Bookmark', '', ' ', 'a#b'), { nil: undefined, freq: 6 }),
    fc.array(fc.constantFrom('\\h', '\\p', '\\n', '\\r'), { maxLength: 2 }),
    fc.array(fc.constantFrom('\\h', '\\* MERGEFORMAT', '\\p'), { maxLength: 2 }),
  )
  .map(([base, casing, target, before, after]) => {
    const name = casings(base)[casing] as string;
    const token = target === undefined ? [] : [target === '' || /\s/.test(target) ? `"${target}"` : target];
    // Without a target, a `\* MERGEFORMAT` would make its argument the bookmark name: only plain switches follow.
    const trailing = target === undefined ? after.filter((a) => a !== '\\* MERGEFORMAT') : after;
    const usable = target !== undefined && target.trim() !== '';
    return {
      instr: [name, ...before, ...token, ...trailing].join(' '),
      parse: usable ? { kind: 'xref', fieldType: 'unknown', href: `#${target}` } : { kind: 'other', fieldType: 'unknown' },
      semantic: { t: 'none' },
    };
  });

// --- HYPERLINK ------------------------------------------------------------------------------------

type TipMode = 'quoted' | 'bare' | 'glued' | 'gluedBare' | 'upperSwitch' | 'emptyQuoted' | 'trailing';

interface HyperlinkSpecPlan {
  readonly target: string | undefined;
  readonly extraTarget: boolean;
  readonly anchor: string | undefined;
  readonly danglingAnchor: boolean;
  readonly tip: { readonly text: string; readonly mode: TipMode } | undefined;
  readonly frame: boolean;
  readonly map: boolean;
  readonly noise: boolean;
  readonly order: readonly number[];
}

const arbHyperlinkSpec: fc.Arbitrary<InstrSpec> = fc
  .record({
    target: fc.option(fc.constantFrom('https://example.com/a', 'http://example.org', 'mailto:me@example.com', 'javascript:alert(1)', 'file name.docx', 'ftp://x.example/f'), { nil: undefined, freq: 4 }),
    extraTarget: fc.boolean(),
    anchor: fc.option(fc.constantFrom('intro', 'Section_2', 'a b'), { nil: undefined }),
    danglingAnchor: fc.boolean(),
    tip: fc.option(
      fc.record({ text: fc.constantFrom('Tip', 'A longer tip'), mode: fc.constantFrom<TipMode>('quoted', 'bare', 'glued', 'gluedBare', 'upperSwitch', 'emptyQuoted', 'trailing') }),
      { nil: undefined },
    ),
    frame: fc.boolean(),
    map: fc.boolean(),
    noise: fc.boolean(),
    order: fc.shuffledSubarray([0, 1, 2, 3, 4], { minLength: 5 }),
  })
  .map((p: HyperlinkSpecPlan): InstrSpec => {
    // Each unit's tokens stay adjacent; units are written in a random order. A dangling `\l` / `\o` ends the instruction.
    const tip = p.tip;
    const tipWord = tip !== undefined && /\s/.test(tip.text) && (tip.mode === 'bare' || tip.mode === 'gluedBare' || tip.mode === 'glued') ? { ...tip, mode: 'quoted' as TipMode } : tip;
    const units: string[][] = [
      p.target !== undefined ? [`"${p.target}"`, ...(p.extraTarget ? ['"https://second.example/"'] : [])] : [],
      p.anchor !== undefined ? ['\\l', `"${p.anchor}"`] : [],
      tipWord !== undefined && tipWord.mode !== 'trailing'
        ? tipWord.mode === 'quoted'
          ? ['\\o', `"${tipWord.text}"`]
          : tipWord.mode === 'bare'
            ? ['\\o', tipWord.text]
            : tipWord.mode === 'glued'
              ? [`\\o"${tipWord.text}"`]
              : tipWord.mode === 'gluedBare'
                ? [`\\o${tipWord.text}`]
                : tipWord.mode === 'upperSwitch'
                  ? ['\\O', `"${tipWord.text}"`]
                  : ['\\o', '""']
        : [],
      [...(p.frame ? ['\\t', '"_blank"'] : []), ...(p.map ? ['\\m', '"0,0"'] : [])],
      p.noise ? ['\\h', '\\n'] : [],
    ];
    const ordered = p.order.flatMap((i) => units[i] ?? []);
    const tail = tipWord !== undefined && tipWord.mode === 'trailing' ? ['\\o'] : p.danglingAnchor && p.anchor === undefined ? ['\\l'] : [];
    const anchor = p.anchor;
    let href: string | undefined;
    if (p.target !== undefined) href = anchor !== undefined ? `${p.target}#${anchor}` : p.target;
    else if (anchor !== undefined) href = `#${anchor}`;
    const tooltip = tipWord !== undefined && tipWord.mode !== 'trailing' && tipWord.mode !== 'emptyQuoted' ? tipWord.text : undefined;
    return {
      instr: ['HYPERLINK', ...ordered, ...tail].join(' '),
      parse: { kind: 'hyperlink', fieldType: 'unknown', ...(href !== undefined ? { href } : {}), ...(tooltip !== undefined ? { tooltip } : {}) },
      semantic: { t: 'none' },
    };
  });

const arbInstrSpec: fc.Arbitrary<InstrSpec> = fc.oneof(arbPageSpec, arbDateSpec, arbDocPropertySpec, arbDocPropShortSpec, arbOtherSpec, arbXrefSpec, arbHyperlinkSpec);

// --- stored document properties -------------------------------------------------------------------

const arbText = fc.constantFrom('Annual report', 'the quick brown FOX', '', 'x', 'dr. jane DOE', 'MIXED case Words ünï');
const arbStoredDate = fc.constantFrom('2024-03-05T10:20:30Z', '2023-12-31', '2022-01-02 08:00', '2021-07-08x', '', '2020-1-2', '  2019-04-05T00:00:00  ', 'last friday AFTERNOON', '2018-02-03\tnoon');

const arbProps: fc.Arbitrary<DocumentProperties | undefined> = fc.option(
  fc.record(
    {
      title: arbText,
      author: arbText,
      subject: arbText,
      keywords: arbText,
      comments: arbText,
      createdAt: arbStoredDate,
      modifiedAt: arbStoredDate,
      custom: fc.record({ 'Thesis Advisor': arbText, Department: arbText, Title: arbText, Comments: arbText, CREATETIME: arbStoredDate, 'Other Thing': arbText }, { requiredKeys: [] }),
    },
    { requiredKeys: [] },
  ),
  { nil: undefined, freq: 8 },
);

interface InstrPlan {
  readonly spec: InstrSpec;
  readonly props: DocumentProperties | undefined;
  readonly cached: CachedKind;
}

const arbInstrPlans: fc.Arbitrary<InstrPlan[]> = fc.array(
  fc.record({ spec: arbInstrSpec, props: arbProps, cached: fc.constantFrom<CachedKind>('none', 'none', 'emptyText', 'text', 'tab', 'link') }),
  { minLength: 1, maxLength: 14 },
);

/** Word's built-in property names (any casing) and the stored core value each one shows. */
function builtinValue(props: DocumentProperties, name: string): string | undefined {
  switch (name) {
    case 'title':
      return props.title;
    case 'author':
      return props.author;
    case 'subject':
      return props.subject;
    case 'keywords':
      return props.keywords;
    case 'comments':
      return props.comments;
    case 'createtime':
      return props.createdAt === undefined || props.createdAt === '' ? props.createdAt : refIsoDay(props.createdAt);
    case 'savetime':
      return props.modifiedAt === undefined || props.modifiedAt === '' ? props.modifiedAt : refIsoDay(props.modifiedAt);
    default:
      return undefined;
  }
}

/** A built-in property wins when it has a value; otherwise a custom property of the same name (ignoring case) is shown. */
function referenceLookup(props: DocumentProperties | undefined, name: string): string | undefined {
  if (props === undefined) return undefined;
  const wanted = name.trim().toLowerCase();
  const builtin = builtinValue(props, wanted);
  if (builtin !== undefined && builtin !== '') return builtin;
  for (const [key, value] of Object.entries(props.custom ?? {})) if (key.toLowerCase() === wanted) return value;
  return undefined;
}

interface InstrExpectation {
  readonly parse: string;
  readonly dateText: string;
  readonly lookup: string | null;
  readonly resolved: string;
}

function expectInstr(plan: InstrPlan): InstrExpectation {
  const { semantic } = plan.spec;
  let computed: string | undefined;
  let dateText = '';
  let lookup: string | undefined;
  if (semantic.t === 'date' && semantic.prop !== undefined) {
    const raw = plan.props?.[semantic.prop];
    dateText = raw === undefined || raw === '' ? '' : refCase(refIsoDay(raw), semantic.textCase);
  } else if (semantic.t === 'docpropName') {
    lookup = referenceLookup(plan.props, semantic.name);
    computed = lookup === undefined ? undefined : refCase(lookup, plan.spec.textCase);
  } else if (semantic.t === 'docpropShort') {
    const raw = semantic.arg ?? plan.props?.[semantic.prop];
    computed = raw === undefined ? undefined : refCase(raw, plan.spec.textCase);
  }
  const cached = cachedNodes(plan.cached);
  const resolved = refText(cached) !== '' ? cached : computed === undefined || computed === '' ? [] : [text(computed, STYLE_PASSED)];
  return { parse: canon(plan.spec.parse), dateText, lookup: lookup ?? null, resolved: canon(resolved) };
}

const STYLE_PASSED: RunStyle = { italic: true, fontFamily: 'Georgia' };

oracleProperty({
  id: 'fields.instruction-and-docprop-laws',
  owns: [
    'packages/core/src/formats/docx/fields.ts#parseFieldInstruction',
    'packages/core/src/formats/docx/fields.ts#parseFieldNumberFormat',
    'packages/core/src/formats/docx/fields.ts#parseTextCase',
    'packages/core/src/formats/docx/fields.ts#lookupDocumentProperty',
    'packages/core/src/formats/docx/fields.ts#computedDateText',
    'packages/core/src/formats/docx/fields.ts#applyTextCase',
    'packages/core/src/formats/docx/fields.ts#resolveComputedField',
    'packages/core/src/formats/docx/fields.ts#isoDay',
    'packages/core/src/formats/docx/fields.ts#unquote',
    'packages/core/src/formats/docx/fields.ts#tokenize',
    'packages/core/src/formats/docx/fields.ts#textOfNodes',
  ],
  law: {
    statement:
      'A field instruction is classified by its first word (any casing): PAGE / NUMPAGES / SECTIONPAGES carry the format of the last \\* roman|ROMAN|alphabetic|ALPHABETIC|arabic switch (glued or separate; lower-case = lower, otherwise upper); CREATEDATE / SAVEDATE are dates that show the stored creation / modification day (YYYY-MM-DD of the ISO value, other text unchanged) with the last \\* Upper|Lower|FirstCap|Caps switch applied, while DATE / TIME / PRINTDATE show nothing computed; DOCPROPERTY <name> shows the built-in (Title, Author, Subject, Keywords, Comments, CreateTime, SaveTime) or custom property of that name ignoring case and padding, a non-empty built-in winning over a custom property of the same name; TITLE / AUTHOR / SUBJECT / KEYWORDS show their inline argument (even an empty one) or else the stored core property, with the text-case switch applied; TOC is a table of contents; REF / PAGEREF / NOTEREF name the first non-switch token as an internal #bookmark target (no usable target = unknown field); HYPERLINK reads its target, \\l anchor (target#anchor), \\o tooltip (quoted, bare or glued, any casing; empty or missing = none) and skips \\t / \\m arguments; anything else is an unknown field. A result Word cached is always preserved as-is; only an uncached field falls back to the computed text, in the style of the field-begin run, and nothing is shown when there is nothing to compute.',
    authority: 'ECMA-376 §17.16.4.3 (formatting switches), §17.16.5.* (field definitions) & core/src/formats/docx/fields.ts#parseFieldInstruction',
    limits: 'Property values are drawn from fixed vocabularies; date pictures (\\@) and DATE / TIME evaluation are not modelled; REF targets are single tokens.',
  },
  histories: { arbitrary: arbInstrPlans, runs: 200, fixedSeeds: [8, 77] },
  model(plans): readonly InstrExpectation[] {
    return plans.map(expectInstr);
  },
  driver(plans, observe) {
    observe(
      'views',
      plans.map((plan) =>
        attempt(() => {
          const ctx = makeContext();
          if (plan.props !== undefined) ctx.documentProperties = plan.props;
          const semantic = plan.spec.semantic;
          const parsed = parseFieldInstruction(plan.spec.instr);
          return {
            parse: canon(parsed),
            dateText: computedDateText(ctx, plan.spec.instr),
            lookup: semantic.t === 'docpropName' ? (lookupDocumentProperty(plan.props, semantic.name) ?? null) : null,
            resolved: canon(resolveComputedField(ctx, plan.spec.instr, cachedNodes(plan.cached), STYLE_PASSED)),
          };
        }),
      ),
    );
  },
  check(_plans, observations: ReadonlyArray<Observation>, expected: readonly InstrExpectation[]): Verdict {
    const actual = byCheckpoint(observations).get('views') as ReadonlyArray<InstrExpectation | string>;
    return differs('views', 'instruction classification and document-property results against the reference model', actual, expected) ?? pass;
  },
});

// ---------------------------------------------------------------------------
// fields.state-machine-lifecycle
// ---------------------------------------------------------------------------

type FrameKind = 'page' | 'numpages' | 'date' | 'hyperlink' | 'xref' | 'docprop' | 'seq' | 'symbol' | 'if' | 'other';

interface SeqEntry {
  readonly id: string;
  readonly reset?: number;
  readonly repeat: boolean;
  readonly hide: boolean;
  readonly fmt: SeqFmt;
}

/** A field instruction Word writes, with what it means and what an uncached result shows (given `DOC_PROPS`). */
interface CatalogEntry {
  readonly instr: string;
  readonly kind: FrameKind;
  readonly fieldType?: 'page' | 'numpages' | 'date';
  readonly numberFormat?: string;
  /** Text of an uncached `CREATEDATE` / `SAVEDATE`. */
  readonly dateText?: string;
  /** Text an uncached docprop / symbol / if field shows (`undefined` = nothing). */
  readonly text?: string;
  readonly seq?: SeqEntry;
  readonly href?: string;
  readonly tooltip?: string;
}

const DOC_PROPS: DocumentProperties = {
  title: 'annual REPORT',
  createdAt: '2024-03-05T10:20:30Z',
  modifiedAt: 'late FRIDAY night',
  custom: { Department: 'Physics' },
};

const CATALOG: readonly CatalogEntry[] = [
  { instr: 'PAGE', kind: 'page', fieldType: 'page' },
  { instr: 'PAGE \\* roman \\* MERGEFORMAT', kind: 'page', fieldType: 'page', numberFormat: 'lowerRoman' },
  { instr: 'NUMPAGES \\*ALPHABETIC', kind: 'numpages', fieldType: 'numpages', numberFormat: 'upperLetter' },
  { instr: 'SECTIONPAGES \\* arabic', kind: 'numpages', fieldType: 'numpages', numberFormat: 'decimal' },
  { instr: 'DATE \\@ "d MMMM yyyy"', kind: 'date', fieldType: 'date' },
  { instr: 'CREATEDATE', kind: 'date', fieldType: 'date', dateText: '2024-03-05' },
  { instr: 'SAVEDATE \\* Caps', kind: 'date', fieldType: 'date', dateText: 'Late Friday Night' },
  { instr: 'TITLE \\* Caps', kind: 'docprop', text: 'Annual Report' },
  { instr: 'AUTHOR "Inline Author"', kind: 'docprop', text: 'Inline Author' },
  { instr: 'SUBJECT', kind: 'docprop' },
  { instr: 'DOCPROPERTY Department \\* Upper', kind: 'docprop', text: 'PHYSICS' },
  { instr: 'DOCPROPERTY "Missing Prop"', kind: 'docprop' },
  { instr: 'SEQ Figure \\* ARABIC', kind: 'seq', seq: { id: 'Figure', repeat: false, hide: false, fmt: 'arabic' } },
  { instr: 'SEQ Table \\* roman', kind: 'seq', seq: { id: 'Table', repeat: false, hide: false, fmt: 'roman' } },
  { instr: 'SEQ figure \\h', kind: 'seq', seq: { id: 'figure', repeat: false, hide: true, fmt: 'arabic' } },
  { instr: 'SEQ Figure \\c', kind: 'seq', seq: { id: 'Figure', repeat: true, hide: false, fmt: 'arabic' } },
  { instr: 'SEQ Table \\r 4 \\* ALPHABETIC', kind: 'seq', seq: { id: 'Table', reset: 4, repeat: false, hide: false, fmt: 'ALPHABETIC' } },
  { instr: 'SYMBOL 169', kind: 'symbol', text: '©' },
  { instr: 'SYMBOL 0x41 \\f "Arial"', kind: 'symbol', text: 'A' },
  { instr: 'SYMBOL 7', kind: 'symbol' },
  { instr: 'IF "1" < "2" "yes" "no"', kind: 'if', text: 'yes' },
  { instr: 'IF "a" = "b" "x"', kind: 'if' },
  { instr: 'IF 3 > 2 "big" "small" \\* MERGEFORMAT', kind: 'if', text: 'big' },
  { instr: 'REF Chapter1 \\h', kind: 'xref', href: '#Chapter1' },
  { instr: 'PAGEREF _Toc42 \\h', kind: 'xref', href: '#_Toc42' },
  { instr: 'HYPERLINK "https://example.com/a"', kind: 'hyperlink', href: 'https://example.com/a' },
  { instr: 'HYPERLINK "https://example.com/b" \\o "Tip b"', kind: 'hyperlink', href: 'https://example.com/b', tooltip: 'Tip b' },
  { instr: 'HYPERLINK \\l "intro"', kind: 'hyperlink', href: '#intro' },
  { instr: 'HYPERLINK "javascript:alert(1)"', kind: 'hyperlink', href: 'javascript:alert(1)' },
  { instr: 'HYPERLINK', kind: 'hyperlink' },
  { instr: 'HYPERLINK \\o "only tip"', kind: 'hyperlink', tooltip: 'only tip' },
  { instr: 'TOC \\o "1-3" \\h \\z \\u', kind: 'other' },
  { instr: 'MERGEFIELD Name', kind: 'other' },
  { instr: 'SEQ', kind: 'other' },
  { instr: 'IF "a" ~ "b" "c"', kind: 'other' },
  { instr: 'REF', kind: 'other' },
];

const BY_INSTR: ReadonlyMap<string, CatalogEntry> = new Map(CATALOG.map((e) => [e.instr, e]));
const NO_INSTRUCTION: CatalogEntry = { instr: '', kind: 'other' };

type NodeName = 'a' | 'b' | 'bold' | 'blank' | 'tab' | 'link' | 'nestedLink' | 'ruby' | 'fieldNode' | 'break';

function nodeOf(name: NodeName): InlineNode {
  switch (name) {
    case 'a':
      return text('alpha ');
    case 'b':
      return text('beta', { italic: true });
    case 'bold':
      return text('gamma', { bold: true });
    case 'blank':
      return text('', { bold: true });
    case 'tab':
      return { kind: 'tab' };
    case 'link':
      return { kind: 'hyperlink', href: 'https://inner.example/x', external: true, children: [text('delta')] };
    case 'nestedLink':
      return {
        kind: 'hyperlink',
        href: 'https://outer.example/',
        external: true,
        children: [text('eps '), { kind: 'hyperlink', href: '#deep', external: false, children: [text('zeta', { bold: true })] }, text(' eta')],
      };
    case 'ruby':
      return { kind: 'ruby', base: [text('theta'), { kind: 'tab' }], annotation: 'ι' };
    case 'fieldNode':
      return { kind: 'field', fieldType: 'page', fallbackText: '7', style: {} };
    default:
      return { kind: 'break', breakType: 'line' };
  }
}

const ALL_NODES: readonly NodeName[] = ['a', 'b', 'bold', 'blank', 'tab', 'link', 'nestedLink', 'ruby', 'fieldNode', 'break'];
const BEGIN_STYLES: ReadonlyArray<RunStyle | undefined> = [undefined, { bold: true }, { italic: true, fontFamily: 'Cambria' }];

type Event =
  | { readonly t: 'begin'; readonly style: number }
  | { readonly t: 'instr'; readonly s: string }
  | { readonly t: 'sep' }
  | { readonly t: 'node'; readonly n: NodeName }
  | { readonly t: 'end' }
  | { readonly t: 'para' };

type ItemSpec =
  | { readonly k: 'node'; readonly n: NodeName }
  | { readonly k: 'field'; readonly f: FieldSpec }
  | { readonly k: 'para' }
  | { readonly k: 'stray'; readonly s: 'end' | 'sep' | 'instr' };

interface FieldSpec {
  /** Index into `CATALOG`; negative = a field with no instruction text at all. */
  readonly entry: number;
  /** Cut points that split the instruction into several `w:instrText` runs. */
  readonly cuts: readonly number[];
  readonly style: number;
  readonly sep: boolean;
  readonly doubleSep: boolean;
  readonly lateInstr: boolean;
  /** A nested field written inside the instruction text. */
  readonly instrChild: FieldSpec | undefined;
  readonly result: readonly ItemSpec[];
  /** The `end` character is missing (the paragraph ends first). */
  readonly open: boolean;
}

const { item: arbItem } = fc.letrec<{ field: FieldSpec; item: ItemSpec }>((tie) => ({
  field: fc.record({
    entry: fc.integer({ min: -1, max: CATALOG.length - 1 }),
    cuts: fc.array(fc.nat(40), { maxLength: 3 }),
    style: fc.nat(2),
    sep: fc.constantFrom(true, true, true, false),
    doubleSep: fc.constantFrom(false, false, false, true),
    lateInstr: fc.constantFrom(false, false, false, true),
    instrChild: fc.option(tie('field'), { nil: undefined, freq: 12, maxDepth: 2, depthIdentifier: 'fieldDepth' }),
    result: fc.array(tie('item'), { maxLength: 4, depthIdentifier: 'fieldDepth' }),
    open: fc.constantFrom(false, false, true),
  }),
  item: fc.oneof(
    { maxDepth: 3, depthIdentifier: 'fieldDepth' },
    fc.record({ k: fc.constant<'node'>('node'), n: fc.constantFrom(...ALL_NODES) }),
    fc.record({ k: fc.constant<'node'>('node'), n: fc.constantFrom(...ALL_NODES) }),
    fc.record({ k: fc.constant<'field'>('field'), f: tie('field') }),
    fc.record({ k: fc.constant<'field'>('field'), f: tie('field') }),
    fc.record({ k: fc.constant<'field'>('field'), f: tie('field') }),
    fc.constant<ItemSpec>({ k: 'para' }),
    fc.record({ k: fc.constant<'stray'>('stray'), s: fc.constantFrom<'end' | 'sep' | 'instr'>('end', 'sep', 'instr') }),
  ),
}));

/**
 * Keeps scripts well-formed where the model of Word's output requires it: a field is left open only as the last thing of
 * an equally open parent, and a field nested in instruction text is complete, with no paragraph break and no stray
 * characters inside it.
 */
function normalizeItems(items: readonly ItemSpec[], mayOpen: boolean, bare: boolean): ItemSpec[] {
  const out: ItemSpec[] = [];
  items.forEach((item, i) => {
    if (item.k === 'field') {
      out.push({ k: 'field', f: normalizeField(item.f, mayOpen && i === items.length - 1, bare) });
    } else if (!bare || item.k === 'node') {
      out.push(item);
    }
  });
  return out;
}

function normalizeField(f: FieldSpec, mayOpen: boolean, bare: boolean): FieldSpec {
  const open = !bare && mayOpen && f.open;
  return {
    ...f,
    open,
    instrChild: f.instrChild === undefined ? undefined : normalizeField(f.instrChild, false, true),
    result: normalizeItems(f.result, open, bare),
  };
}

function instructionRuns(f: FieldSpec): string[] {
  const full = f.entry < 0 ? '' : (CATALOG[f.entry % CATALOG.length] as CatalogEntry).instr;
  const cuts = f.cuts.map((c) => c % (full.length + 1)).sort((a, b) => a - b);
  const runs: string[] = [];
  let from = 0;
  for (const cut of cuts) {
    runs.push(full.slice(from, cut));
    from = cut;
  }
  runs.push(full.slice(from));
  return runs;
}

function eventsOfField(f: FieldSpec): Event[] {
  const events: Event[] = [{ t: 'begin', style: f.style }];
  const runs = instructionRuns(f);
  runs.forEach((s, i) => {
    events.push({ t: 'instr', s });
    if (i === 0 && f.instrChild !== undefined) events.push(...eventsOfField(f.instrChild));
  });
  if (f.sep) {
    events.push({ t: 'sep' });
    if (f.doubleSep) events.push({ t: 'sep' });
    if (f.lateInstr) events.push({ t: 'instr', s: ' \\* MERGEFORMAT' });
  }
  for (const item of f.result) events.push(...eventsOfItem(item));
  if (!f.open) events.push({ t: 'end' });
  return events;
}

function eventsOfItem(item: ItemSpec): Event[] {
  switch (item.k) {
    case 'node':
      return [{ t: 'node', n: item.n }];
    case 'field':
      return eventsOfField(item.f);
    case 'para':
      return [{ t: 'para' }];
    default:
      return [item.s === 'instr' ? { t: 'instr', s: ' ' } : { t: item.s }];
  }
}

interface MachineObservation {
  /** Inline content of each paragraph (a final flush closes the script). */
  readonly paragraphs: readonly string[];
  /** Fields still open after the last flush: the pass-through fields that span paragraphs. */
  readonly stack: readonly string[];
  readonly counters: readonly string[];
  readonly warnings: number;
}

function runDriver(events: readonly Event[]): MachineObservation {
  const ctx = makeContext();
  ctx.documentProperties = DOC_PROPS;
  const paragraphs: string[] = [];
  let out: InlineNode[] = [];
  for (const ev of events) {
    switch (ev.t) {
      case 'begin': {
        const style = BEGIN_STYLES[ev.style];
        if (style === undefined) beginField(ctx);
        else beginField(ctx, style);
        break;
      }
      case 'instr':
        addInstruction(ctx, ev.s);
        break;
      case 'sep':
        separateField(ctx);
        break;
      case 'node':
        emitInline(ctx, out, nodeOf(ev.n));
        break;
      case 'end':
        endField(ctx, out);
        break;
      default:
        flushSwallowingFields(ctx, out);
        paragraphs.push(canon(out));
        out = [];
    }
  }
  flushSwallowingFields(ctx, out);
  paragraphs.push(canon(out));
  return {
    paragraphs,
    stack: ctx.fieldStack.map(canon),
    counters: [...(ctx.seqCounters ?? new Map<string, number>()).entries()].map(([k, v]) => `${k}=${v}`).sort(),
    warnings: ctx.diagnostics.toArray().filter((d) => d.code === 'UNSAFE_HREF').reduce((n, d) => n + d.count, 0),
  };
}

/**
 * Reference behaviour of a Word paragraph's field machinery, written from the field semantics rather than the code:
 * a field is `begin` (instruction text accumulates) -> `separate` (the instruction is classified and the result starts)
 * -> `end` (the field turns into nodes). Results of page / date / hyperlink / reference / computed fields are captured by
 * the field and rebuilt at its end; pass-through fields (TOC, unknown) let content flow to the enclosing capture; instruction
 * text is never content. At a paragraph break, captures still open are flushed (their content stays in the paragraph)
 * while pass-through fields and not-yet-instructed fields stay open for the next paragraph.
 */
function runModel(events: readonly Event[]): MachineObservation {
  interface Frame {
    instr: string;
    phase: 'instr' | 'result';
    kind: FrameKind;
    swallowed: InlineNode[];
    href?: string;
    tooltip?: string;
    style?: RunStyle;
  }
  const stack: Frame[] = [];
  const entries = new Map<Frame, CatalogEntry>();
  const counters = new Map<string, number>();
  const paragraphs: string[] = [];
  let warnings = 0;
  let out: InlineNode[] = [];

  const entryFor = (instr: string): CatalogEntry => {
    const key = instr.trim();
    if (key === '') return NO_INSTRUCTION;
    const entry = BY_INSTR.get(key);
    if (entry === undefined) throw new Error(`model: uncatalogued instruction ${JSON.stringify(instr)}`);
    return entry;
  };
  const classify = (frame: Frame): CatalogEntry => {
    const entry = entryFor(frame.instr);
    entries.set(frame, entry);
    frame.kind = entry.kind;
    if (entry.href !== undefined) frame.href = entry.href;
    if (entry.tooltip !== undefined) frame.tooltip = entry.tooltip;
    return entry;
  };
  const emit = (node: InlineNode): void => {
    for (let i = stack.length - 1; i >= 0; i--) {
      const frame = stack[i] as Frame;
      if (frame.phase === 'instr') return;
      if (frame.kind !== 'other') {
        frame.swallowed.push(node);
        return;
      }
    }
    out.push(node);
  };
  const flatten = (nodes: readonly InlineNode[]): InlineNode[] => nodes.flatMap((n) => (n.kind === 'hyperlink' ? flatten(n.children) : [n]));
  const firstTextStyle = (nodes: readonly InlineNode[]): RunStyle => {
    const first = nodes.find((n) => n.kind === 'text');
    return first !== undefined && first.kind === 'text' ? first.style : {};
  };
  const build = (entry: CatalogEntry, frame: Frame): InlineNode[] => {
    const cached = refText(frame.swallowed);
    switch (entry.kind) {
      case 'page':
      case 'numpages':
      case 'date': {
        const shown = cached !== '' ? cached : entry.kind === 'date' ? (entry.dateText ?? '') : '1';
        return [
          {
            kind: 'field',
            fieldType: entry.fieldType as 'page' | 'numpages' | 'date',
            fallbackText: shown,
            style: firstTextStyle(frame.swallowed),
            ...(entry.numberFormat !== undefined ? { numberFormat: entry.numberFormat } : {}),
          },
        ];
      }
      case 'docprop':
      case 'seq':
      case 'symbol':
      case 'if': {
        let computed = entry.text;
        if (entry.seq !== undefined) {
          const s = entry.seq;
          const key = s.id.toLowerCase();
          const current = counters.get(key);
          const value = s.reset !== undefined ? s.reset : s.repeat ? (current ?? 1) : (current ?? 0) + 1;
          counters.set(key, value);
          computed = s.hide ? '' : referenceSeqText(value, s.fmt);
        }
        if (cached !== '') return [...frame.swallowed];
        return computed === undefined || computed === '' ? [] : [text(computed, frame.style ?? {})];
      }
      case 'xref': {
        const enclosed = stack.some((f) => f.phase === 'result' && (f.kind === 'hyperlink' || f.kind === 'xref'));
        if (enclosed || frame.swallowed.length === 0) return flatten(frame.swallowed);
        return [{ kind: 'hyperlink', href: entry.href as string, external: false, children: flatten(frame.swallowed) }];
      }
      case 'hyperlink': {
        const safe = entry.href !== undefined && !entry.href.startsWith('javascript:');
        if (!safe) {
          if (entry.href !== undefined) warnings += 1;
          return frame.swallowed;
        }
        const href = entry.href as string;
        return [
          {
            kind: 'hyperlink',
            href,
            external: !href.startsWith('#'),
            children: flatten(frame.swallowed),
            ...(entry.tooltip !== undefined ? { tooltip: entry.tooltip } : {}),
          },
        ];
      }
      default:
        return [];
    }
  };

  for (const ev of events) {
    switch (ev.t) {
      case 'begin': {
        const style = BEGIN_STYLES[ev.style];
        stack.push({ instr: '', phase: 'instr', kind: 'other', swallowed: [], ...(style !== undefined ? { style } : {}) });
        break;
      }
      case 'instr': {
        const top = stack[stack.length - 1];
        if (top !== undefined && top.phase === 'instr') top.instr += ev.s;
        break;
      }
      case 'sep': {
        const top = stack[stack.length - 1];
        if (top !== undefined && top.phase === 'instr') {
          classify(top);
          top.phase = 'result';
        }
        break;
      }
      case 'node':
        emit(nodeOf(ev.n));
        break;
      case 'end': {
        const frame = stack.pop();
        if (frame === undefined) break;
        const entry = frame.phase === 'instr' ? classify(frame) : (entries.get(frame) as CatalogEntry);
        for (const node of build(entry, frame)) emit(node);
        break;
      }
      default:
        flushModel();
        paragraphs.push(canon(out));
        out = [];
    }
  }
  flushModel();
  paragraphs.push(canon(out));

  function flushModel(): void {
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as Frame;
      if (top.phase === 'result' && top.kind === 'other') break;
      if (top.phase === 'instr' && top.instr === '') break;
      stack.pop();
      out.push(...top.swallowed);
    }
  }

  return {
    paragraphs,
    stack: stack.map(canon),
    counters: [...counters.entries()].map(([k, v]) => `${k}=${v}`).sort(),
    warnings,
  };
}

oracleProperty({
  id: 'fields.state-machine-lifecycle',
  owns: [
    'packages/core/src/formats/docx/fields.ts#beginField',
    'packages/core/src/formats/docx/fields.ts#addInstruction',
    'packages/core/src/formats/docx/fields.ts#separateField',
    'packages/core/src/formats/docx/fields.ts#emitInline',
    'packages/core/src/formats/docx/fields.ts#endField',
    'packages/core/src/formats/docx/fields.ts#flushSwallowingFields',
    'packages/core/src/formats/docx/fields.ts#classifyFrame',
    'packages/core/src/formats/docx/fields.ts#buildFieldNodes',
    'packages/core/src/formats/docx/fields.ts#unwrapNestedLinks',
    'packages/core/src/formats/docx/fields.ts#textOfNodes',
    'packages/core/src/formats/docx/fields.ts#firstStyle',
    'packages/core/src/formats/docx/fields.ts#parseFieldInstruction',
    'packages/core/src/formats/docx/fields.ts#resolveComputedField',
    'packages/core/src/formats/docx/fields.ts#computedDateText',
  ],
  law: {
    statement:
      'A complex field is a begin -> instruction text (any number of runs, also nested fields) -> separate -> result -> end lifecycle. Instruction text and the results of fields still in their instruction phase are never content; the result of a page / numpages / date / hyperlink / reference / document-property / SEQ / SYMBOL / IF field is captured by the field and rebuilt at its end (page and numpages fall back to "1", dates to the stored date, the cached text and first-run style otherwise kept; hyperlinks become safe links with their tooltip, an unsafe target keeps the cached content and reports one UNSAFE_HREF warning, a missing target keeps the content silently; a reference becomes an internal link unless it already sits inside a link or has no result, and nested links are flattened); a field ended before its separator is classified at its end; TOC and unknown fields let their content flow to the enclosing capture; an end, separator or instruction text with nothing to apply to is ignored. At a paragraph end only capturing fields (and fields with instruction text but no result yet) are closed, their captured content staying in the paragraph, while TOC / unknown fields in their result and not-yet-instructed fields stay open to span paragraphs.',
    authority: 'ECMA-376 §17.16.18 (complex fields: fldChar begin/separate/end) & core/src/formats/docx/fields.ts#endField',
    limits: 'Instructions come from a fixed catalogue; nesting depth is at most 3; fields nested in instruction text are complete and never cross a paragraph break.',
  },
  histories: {
    arbitrary: fc.array(arbItem, { maxLength: 6 }).map((items) => normalizeItems(items, true, false)),
    runs: 250,
    fixedSeeds: [3, 91],
  },
  model(items): MachineObservation {
    return runModel(items.flatMap(eventsOfItem));
  },
  driver(items, observe) {
    const result = attempt(() => runDriver(items.flatMap(eventsOfItem)));
    observe('machine', result);
  },
  check(_items, observations: ReadonlyArray<Observation>, expected: MachineObservation): Verdict {
    return differs('machine', 'field lifecycle output, open fields, SEQ counters and warnings against the reference machine', byCheckpoint(observations).get('machine'), expected) ?? pass;
  },
});

// A direct law for the flattening helper the lifecycle relies on.
oracleProperty({
  id: 'fields.nested-link-unwrapping',
  owns: [
    'packages/core/src/formats/docx/fields.ts#unwrapNestedLinks',
    'packages/core/src/formats/docx/fields.ts#textOfNodes',
  ],
  law: {
    statement:
      'Anchors never nest: unwrapping replaces every hyperlink, at any depth, by its children in order, leaving all other nodes untouched, and never changes the visible text of the content.',
    authority: 'HTML living standard (an <a> element must not contain another <a>) & core/src/formats/docx/fields.ts#unwrapNestedLinks',
    limits: 'Links wrap text, tabs and other links; ruby annotations and field nodes are leaves for this purpose.',
  },
  histories: { arbitrary: fc.array(fc.constantFrom(...ALL_NODES), { maxLength: 8 }), runs: 60, fixedSeeds: [4] },
  model(names): { readonly nodes: string; readonly text: string } {
    const flatten = (nodes: readonly InlineNode[]): InlineNode[] => nodes.flatMap((n) => (n.kind === 'hyperlink' ? flatten(n.children) : [n]));
    const nodes = names.map(nodeOf);
    return { nodes: canon(flatten(nodes)), text: refText(nodes) };
  },
  driver(names, observe) {
    const nodes = names.map(nodeOf);
    observe('unwrapped', attempt(() => ({ nodes: canon(unwrapNestedLinks(nodes)), text: textOfNodes(nodes) })));
  },
  check(_names, observations: ReadonlyArray<Observation>, expected): Verdict {
    return differs('unwrapped', 'unwrapped nodes and text', byCheckpoint(observations).get('unwrapped'), expected) ?? pass;
  },
});
