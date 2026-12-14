import fc from 'fast-check';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { convertMathElement, convertOMath, escapeXml } from '../../src/formats/docx/math.js';
import { parseXml } from '../../src/xml/parser.js';

const M_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

// ---------------------------------------------------------------------------
// OMML history generator
// ---------------------------------------------------------------------------

type Arg = readonly Node[];
type Flag = 'absent' | 'bare' | '1' | '0' | 'true' | 'on' | 'off' | 'false';

/** `m:borderBoxPr` edge flags (ECMA-376 §22.1.2.11) and `m:phantPr/m:show` (§22.1.2.98); only read for their own element kind. */
interface BoxPr {
  readonly hideTop: Flag;
  readonly hideBot: Flag;
  readonly hideLeft: Flag;
  readonly hideRight: Flag;
  readonly show: Flag;
}
const NO_BOX_PR: BoxPr = { hideTop: 'absent', hideBot: 'absent', hideLeft: 'absent', hideRight: 'absent', show: 'absent' };
type Node =
  | { readonly t: 'r'; readonly text: string; readonly sty: string | undefined; readonly nor: boolean | undefined }
  | { readonly t: 'f'; readonly type: string | undefined; readonly num: Arg; readonly den: Arg }
  | { readonly t: 'script'; readonly kind: 'sSup' | 'sSub' | 'sSubSup' | 'sPre'; readonly e: Arg; readonly sub: Arg; readonly sup: Arg }
  | { readonly t: 'rad'; readonly deg: Arg; readonly e: Arg; readonly degHide: Flag }
  | {
      readonly t: 'nary';
      readonly chr: string | undefined;
      readonly limLoc: string | undefined;
      readonly subHide: Flag;
      readonly supHide: Flag;
      readonly sub: Arg;
      readonly sup: Arg;
      readonly e: Arg;
    }
  | { readonly t: 'd'; readonly beg: string | undefined; readonly end: string | undefined; readonly sep: string | undefined; readonly items: readonly Arg[] }
  | { readonly t: 'm'; readonly rows: readonly (readonly Arg[])[] }
  | { readonly t: 'eqArr'; readonly rows: readonly Arg[] }
  | { readonly t: 'acc'; readonly chr: string | undefined; readonly e: Arg }
  | { readonly t: 'bar'; readonly pos: string | undefined; readonly e: Arg }
  | { readonly t: 'groupChr'; readonly chr: string | undefined; readonly pos: string | undefined; readonly e: Arg }
  | { readonly t: 'func'; readonly name: Arg; readonly e: Arg }
  | { readonly t: 'lim'; readonly low: boolean; readonly e: Arg; readonly lim: Arg }
  | { readonly t: 'box'; readonly kind: 'box' | 'borderBox' | 'phant'; readonly e: Arg; readonly pr: BoxPr }
  | { readonly t: 'oMath'; readonly content: Arg }
  | { readonly t: 'unknown'; readonly content: Arg }
  | { readonly t: 'pr'; readonly content: Arg }
  /** A known OMML element with no children at all (missing arguments / properties). */
  | { readonly t: 'bare'; readonly of: BareKind }
  /** An argument element (`m:e`, `m:num`, …) appearing directly as content instead of as a named child. */
  | { readonly t: 'stray'; readonly name: StrayName; readonly content: Arg };

const BARE_KINDS = ['f', 'sSup', 'sSub', 'sSubSup', 'sPre', 'rad', 'nary', 'd', 'm', 'eqArr', 'acc', 'bar', 'groupChr', 'func', 'limLow', 'limUpp', 'box', 'borderBox', 'phant'] as const;
type BareKind = (typeof BARE_KINDS)[number];
const STRAY_NAMES = ['e', 'num', 'den', 'sub', 'sup', 'deg', 'lim', 'fName'] as const;
type StrayName = (typeof STRAY_NAMES)[number];

interface MathPlan {
  /** One tree per `m:oMath`; the first is converted for a plain `m:oMath`, all of them inside an `m:oMathPara`. */
  readonly maths: readonly Arg[];
  readonly para: boolean;
  /** Emit `val=` instead of `m:val=` (the converter accepts both). */
  readonly bareAttrs: boolean;
  /** Extra `m:box` levels wrapped around the first tree. */
  readonly wrap: number;
  /** Interleave foreign-namespace decoys (same local names, hostile text) and whitespace text nodes. */
  readonly noise: boolean;
}

const HOSTILE: readonly string[] = [
  '<script>alert(1)</script>',
  '" onmouseover="alert(1)',
  "'><img src=x onerror=alert(1)>",
  '</mi><script>boom()</script><mi>',
  '<math onload=x>q</math>',
  ']]>&amp;&lt;',
  'javascript:alert(document.cookie)',
  'x" onclick="y" z="',
  '&',
  '‮⁦zz',
];

const arbWord = fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,5}$/);
const arbText = fc.oneof(
  { weight: 5, arbitrary: arbWord },
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 99999 }).map(String) },
  { weight: 3, arbitrary: fc.constantFrom(...HOSTILE) },
  { weight: 3, arbitrary: fc.constantFrom('', '', ' ', '1.5', '3.', 'a b', '(x)', 'x)(', '((a)(b))', '-1', '+', '−', '=', '≤', '∑', 'α', 'β', 'שלום', 'مرحبا', '٣٤', 'ab12cd', '2n') },
  { weight: 3, arbitrary: fc.constantFrom('2', '(2)', '(n)', '-1', '=', '+(1)', '−2', 'n', 'i', '(i+1)', '=(0)', '-(n)') },
);
const arbChr = fc.option(
  fc.oneof(
    { weight: 3, arbitrary: fc.constantFrom('', '∑', '∫', '∬', '∏', '(', ')', '[', ']', '|', '‖', '̂', '̃', '̄', '̇', '̈', '̌', '⃗', '⏟', '⏞', '→') },
    { weight: 2, arbitrary: fc.constantFrom(...HOSTILE) },
  ),
  { nil: undefined },
);
const arbFlag = fc.constantFrom<Flag>('absent', 'absent', 'bare', '1', '0', 'true', 'on', 'off', 'false');
const arbBoxPr: fc.Arbitrary<BoxPr> = fc.record({ hideTop: arbFlag, hideBot: arbFlag, hideLeft: arbFlag, hideRight: arbFlag, show: arbFlag });
const arbPos = fc.constantFrom<string | undefined>(undefined, 'top', 'bot');

const { arg } = fc.letrec<{ arg: Arg; node: Node }>((tie) => ({
  arg: fc.array(tie('node'), { maxLength: 3 }),
  node: fc.oneof(
    { depthSize: 'small', maxDepth: 4 },
    fc.record({ t: fc.constant('r' as const), text: arbText, sty: fc.constantFrom<string | undefined>(undefined, undefined, 'p', 'b', 'bi', 'i'), nor: fc.constantFrom<boolean | undefined>(undefined, undefined, true, false) }),
    fc.record({ t: fc.constant('f' as const), type: fc.constantFrom<string | undefined>(undefined, 'bar', 'lin', 'skw', 'noBar', 'xyz'), num: tie('arg'), den: tie('arg') }),
    fc.record({
      t: fc.constant('script' as const),
      kind: fc.constantFrom('sSup' as const, 'sSub' as const, 'sSubSup' as const, 'sPre' as const),
      e: tie('arg'),
      sub: tie('arg'),
      sup: tie('arg'),
    }),
    fc.record({ t: fc.constant('rad' as const), deg: tie('arg'), e: tie('arg'), degHide: arbFlag }),
    fc.record({
      t: fc.constant('nary' as const),
      chr: arbChr,
      limLoc: fc.constantFrom<string | undefined>(undefined, 'subSup', 'undOvr'),
      subHide: arbFlag,
      supHide: arbFlag,
      sub: tie('arg'),
      sup: tie('arg'),
      e: tie('arg'),
    }),
    fc.record({ t: fc.constant('d' as const), beg: arbChr, end: arbChr, sep: arbChr, items: fc.array(tie('arg'), { maxLength: 3 }) }),
    fc.record({ t: fc.constant('m' as const), rows: fc.array(fc.array(tie('arg'), { maxLength: 3 }), { maxLength: 3 }) }),
    fc.record({ t: fc.constant('eqArr' as const), rows: fc.array(tie('arg'), { maxLength: 3 }) }),
    fc.record({ t: fc.constant('acc' as const), chr: arbChr, e: tie('arg') }),
    fc.record({ t: fc.constant('bar' as const), pos: arbPos, e: tie('arg') }),
    fc.record({ t: fc.constant('groupChr' as const), chr: arbChr, pos: arbPos, e: tie('arg') }),
    fc.record({ t: fc.constant('func' as const), name: tie('arg'), e: tie('arg') }),
    fc.record({ t: fc.constant('lim' as const), low: fc.boolean(), e: tie('arg'), lim: tie('arg') }),
    fc.record({ t: fc.constant('box' as const), kind: fc.constantFrom('box' as const, 'borderBox' as const, 'phant' as const), e: tie('arg'), pr: arbBoxPr }),
    fc.record({ t: fc.constant('oMath' as const), content: tie('arg') }),
    fc.record({ t: fc.constant('unknown' as const), content: tie('arg') }),
    fc.record({ t: fc.constant('pr' as const), content: tie('arg') }),
    fc.record({ t: fc.constant('bare' as const), of: fc.constantFrom(...BARE_KINDS) }),
    fc.record({ t: fc.constant('stray' as const), name: fc.constantFrom(...STRAY_NAMES), content: tie('arg') }),
  ),
}));

const arbPlan: fc.Arbitrary<MathPlan> = fc.record({
  maths: fc.array(arg, { minLength: 1, maxLength: 2 }),
  para: fc.boolean(),
  bareAttrs: fc.boolean(),
  wrap: fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, { weight: 2, arbitrary: fc.integer({ min: 1, max: 6 }) }),
  noise: fc.boolean(),
});

// ---------------------------------------------------------------------------
// OMML serialisation (the test's own escaping; the converter must not trust any of it)
// ---------------------------------------------------------------------------

const xesc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function serialise(bare: boolean, noise: boolean) {
  const X = 'xmlns:x="urn:decoy"';
  /** Foreign-namespace look-alike of `name`; the converter must never read it. */
  const decoy = (name: string): string => (noise ? `<x:${name} ${X} val="DECOY" m:val="DECOY"><m:r><m:t>DECOY</m:t></m:r></x:${name}>` : '');
  const junk = (): string => (noise ? ` <x:junk ${X}><m:r><m:t>JUNK</m:t></m:r></x:junk>\n` : '');
  const val = (name: string, v: string | undefined): string => (v === undefined ? '' : `${decoy(name)}<m:${name} ${bare ? '' : 'm:'}val="${xesc(v)}"/>`);
  const flag = (name: string, f: Flag): string =>
    f === 'absent' ? '' : `${decoy(name)}${f === 'bare' ? `<m:${name}/>` : `<m:${name} ${bare ? '' : 'm:'}val="${f}"/>`}`;
  const el = (name: string, pr: string, inner: string): string => `${decoy(name)}<m:${name}>${junk()}${pr}${inner}</m:${name}>`;
  const pr = (name: string, inner: string): string => (inner === '' ? '' : `${decoy(name)}<m:${name}>${inner}</m:${name}>`);
  const seqXml = (a: Arg): string => a.map((n) => junk() + nodeXml(n)).join('');
  const argXml = (name: string, a: Arg): string => `${decoy(name)}<m:${name}>${seqXml(a)}</m:${name}>`;

  function nodeXml(n: Node): string {
    switch (n.t) {
      case 'r': {
        const norXml = n.nor === undefined ? '' : n.nor ? '<m:nor/>' : `<m:nor ${bare ? '' : 'm:'}val="0"/>`;
        const fake = noise ? `<x:t ${X}>FAKE</x:t><x:rPr ${X}><x:sty val="bi"/></x:rPr>` : '';
        return `<m:r>${fake}${pr('rPr', val('sty', n.sty) + norXml)} <m:t>${xesc(n.text)}</m:t>${noise ? `<x:t ${X}>FAKE</x:t>` : ''}</m:r>`;
      }
      case 'f':
        return el('f', pr('fPr', val('type', n.type)), argXml('num', n.num) + argXml('den', n.den));
      case 'script':
        return n.kind === 'sSup'
          ? el('sSup', '', argXml('e', n.e) + argXml('sup', n.sup))
          : n.kind === 'sSub'
            ? el('sSub', '', argXml('e', n.e) + argXml('sub', n.sub))
            : el(n.kind, '', argXml('e', n.e) + argXml('sub', n.sub) + argXml('sup', n.sup));
      case 'rad':
        return el('rad', pr('radPr', flag('degHide', n.degHide)), argXml('deg', n.deg) + argXml('e', n.e));
      case 'nary':
        return el(
          'nary',
          pr('naryPr', val('chr', n.chr) + val('limLoc', n.limLoc) + flag('subHide', n.subHide) + flag('supHide', n.supHide)),
          argXml('sub', n.sub) + argXml('sup', n.sup) + argXml('e', n.e),
        );
      case 'd':
        return el('d', pr('dPr', val('begChr', n.beg) + val('endChr', n.end) + val('sepChr', n.sep)), n.items.map((i) => argXml('e', i)).join(''));
      case 'm':
        return el('m', '', n.rows.map((r) => el('mr', '', r.map((c) => argXml('e', c)).join(''))).join(''));
      case 'eqArr':
        return el('eqArr', '', n.rows.map((r) => argXml('e', r)).join(''));
      case 'acc':
        return el('acc', pr('accPr', val('chr', n.chr)), argXml('e', n.e));
      case 'bar':
        return el('bar', pr('barPr', val('pos', n.pos)), argXml('e', n.e));
      case 'groupChr':
        return el('groupChr', pr('groupChrPr', val('chr', n.chr) + val('pos', n.pos)), argXml('e', n.e));
      case 'func':
        return el('func', '', argXml('fName', n.name) + argXml('e', n.e));
      case 'lim':
        return el(n.low ? 'limLow' : 'limUpp', '', argXml('e', n.e) + argXml('lim', n.lim));
      case 'box': {
        const boxPr =
          n.kind === 'borderBox'
            ? pr('borderBoxPr', flag('hideTop', n.pr.hideTop) + flag('hideBot', n.pr.hideBot) + flag('hideLeft', n.pr.hideLeft) + flag('hideRight', n.pr.hideRight))
            : n.kind === 'phant'
              ? pr('phantPr', flag('show', n.pr.show))
              : '';
        return el(n.kind, boxPr, argXml('e', n.e));
      }
      case 'oMath':
        return el('oMath', '', seqXml(n.content));
      case 'unknown':
        return el('zzUnknown', '', seqXml(n.content));
      case 'pr':
        return el('zzPr', '', seqXml(n.content));
      case 'bare':
        return `<m:${n.of}/>`;
      case 'stray':
        return `<m:${n.name}>${seqXml(n.content)}</m:${n.name}>`;
    }
  }
  return { nodeXml, el, seqXml };
}

function planXml(plan: MathPlan): string {
  const { el, seqXml } = serialise(plan.bareAttrs, plan.noise);
  const wrapped = (a: Arg): string => {
    let inner = seqXml(a);
    for (let i = 0; i < plan.wrap; i++) inner = el('box', '', `<m:e>${inner}</m:e>`);
    return inner;
  };
  const maths = plan.maths.map((a, i) => `<m:oMath>${i === 0 ? wrapped(a) : seqXml(a)}</m:oMath>`);
  const body = plan.para ? `<m:oMathPara>${maths.join('')}</m:oMathPara>` : (maths[0] as string);
  return `<m:root xmlns:m="${M_NS}">${body}</m:root>`;
}

// ---------------------------------------------------------------------------
// Output analysis
// ---------------------------------------------------------------------------

const MATHML_ELEMENTS: ReadonlySet<string> = new Set([
  'math', 'mrow', 'mi', 'mn', 'mo', 'mtext', 'mfrac', 'msqrt', 'mroot', 'msup', 'msub', 'msubsup', 'mmultiscripts', 'mprescripts',
  'mover', 'munder', 'munderover', 'mtable', 'mtr', 'mtd', 'mstyle', 'mphantom',
]);
const ALLOWED_ATTRIBUTES: ReadonlySet<string> = new Set(['xmlns', 'display', 'mathvariant', 'linethickness', 'accent', 'accentunder', 'class']);
/** The only `class` value the converter may emit: a fixed odv-math-box vocabulary, never source-controlled text. */
const BOX_CLASS = /^odv-math-box(?: odv-math-box-(?:notop|nobot|noleft|noright))*$/;
const TAG = /^<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z:][\w:.-]*="[^"<>&]*")*)\s*(\/?)>/;

/** Walks the markup token by token: balanced known tags only, no foreign attributes, no raw `<`, `>` or stray `&` in text. */
function analyseMarkup(ml: string): string[] {
  const problems: string[] = [];
  const stack: string[] = [];
  let i = 0;
  while (i < ml.length) {
    if (ml[i] === '<') {
      const m = TAG.exec(ml.slice(i, i + 400));
      if (m === null) {
        problems.push(`malformed tag at ${i}: ${ml.slice(i, i + 40)}`);
        break;
      }
      const [whole, closing, name, attrs, selfClosing] = m as unknown as [string, string, string, string, string];
      if (!MATHML_ELEMENTS.has(name)) problems.push(`unknown element <${name}>`);
      for (const a of attrs.matchAll(/\s([A-Za-z:][\w:.-]*)="([^"]*)"/g)) {
        const attr = a[1] as string;
        if (!ALLOWED_ATTRIBUTES.has(attr) || /^on/i.test(attr)) problems.push(`disallowed attribute ${attr} on <${name}>`);
        if (attr === 'class' && !(name === 'mrow' && BOX_CLASS.test(a[2] as string))) problems.push(`disallowed class ${JSON.stringify(a[2])} on <${name}>`);
      }
      if (closing === '/') {
        if (stack.pop() !== name) problems.push(`unbalanced </${name}>`);
      } else if (selfClosing !== '/') {
        stack.push(name);
      }
      i += whole.length;
    } else {
      const next = ml.indexOf('<', i);
      const text = ml.slice(i, next === -1 ? ml.length : next);
      if (text.includes('>')) problems.push(`raw '>' in text: ${text.slice(0, 40)}`);
      if (/&(?!(?:amp|lt|gt|quot|#39);)/.test(text)) problems.push(`unescaped '&' in text: ${text.slice(0, 40)}`);
      i += text.length;
    }
  }
  if (stack.length > 0) problems.push(`unclosed: ${stack.join('>')}`);
  if (/<script/i.test(ml)) problems.push('contains <script');
  return problems;
}

interface Analysis {
  readonly threw: boolean;
  readonly count: number;
  readonly startsOk: boolean;
  readonly endsOk: boolean;
  readonly kinds: readonly string[];
  readonly displays: readonly string[];
  readonly problems: readonly string[];
  readonly mathml: readonly string[];
  readonly fallback: readonly string[];
}

function convertXml(xml: string): Analysis {
  try {
    const root = parseXml(xml);
    const first = root.children.find((c) => c.type === 'element');
    const nodes = convertMathElement(first as never);
    const problems: string[] = [];
    for (const n of nodes) problems.push(...analyseMarkup(n.mathml));
    return {
      threw: false,
      count: nodes.length,
      startsOk: nodes.every((n) => n.mathml.startsWith(`<math xmlns="${MATHML_NS}" display="`)),
      endsOk: nodes.every((n) => n.mathml.endsWith('</math>') && n.mathml.indexOf('</math>') === n.mathml.length - '</math>'.length),
      kinds: nodes.map((n) => n.kind),
      displays: nodes.map((n) => n.display),
      problems,
      mathml: nodes.map((n) => n.mathml),
      fallback: nodes.map((n) => n.fallbackText),
    };
  } catch (e) {
    return { threw: true, count: 0, startsOk: false, endsOk: false, kinds: [], displays: [], problems: [String(e)], mathml: [], fallback: [] };
  }
}

const asRecord = (a: Analysis): Record<string, unknown> => a as unknown as Record<string, unknown>;
const analysisOf = (observations: ReadonlyArray<Observation>): Analysis | undefined => observations.find((o) => o.checkpoint === 'analysis')?.value as unknown as Analysis | undefined;

// ---------------------------------------------------------------------------
// Reference model: an independent OMML -> MathML / plain-text conversion over the generated tree
// ---------------------------------------------------------------------------

interface Out {
  readonly ml: string;
  readonly tx: string;
}

const SUP: Readonly<Record<string, string>> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '−': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ',
};
const SUB: Readonly<Record<string, string>> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '−': '₋', '=': '₌', '(': '₍', ')': '₎',
};
const ACCENTS: Readonly<Record<string, string>> = { '̂': '^', '̃': '~', '̄': '¯', '̇': '˙', '̈': '¨', '̌': 'ˇ', '⃗': '→' };
const INTEGRAL_CHARS = ['∫', '∬', '∭', '∮', '∯', '∰'];

// eslint-disable-next-line no-control-regex
const stripIllegal = (s: string): string => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '');
const esc = (s: string): string =>
  stripIllegal(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const t = (name: string, inner: string, attrs = ''): string => `<${name}${attrs}>${inner}</${name}>`;
const mrow = (inner: string): string => t('mrow', inner);
const mop = (c: string): string => t('mo', esc(c));

/** A string is "balanced-enclosed" when its first `(` closes only at the very last character. */
function enclosed(text: string): boolean {
  if (!(text.startsWith('(') && text.endsWith(')'))) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    if (text[i] === ')') {
      depth--;
      if (depth < 0) return false;
      if (depth === 0 && i < text.length - 1) return false;
    }
  }
  return depth === 0;
}

function parens(text: string): string {
  const trimmed = text.trim();
  const atom = trimmed !== '' && [...trimmed].every((c) => /[\p{L}\p{N}.]/u.test(c));
  return atom || (!trimmed.includes('\n') && enclosed(trimmed)) ? trimmed : `(${trimmed})`;
}

function scripted(text: string, map: Readonly<Record<string, string>>, marker: string): string {
  if (text === '') return '';
  const chars = [...text];
  return chars.every((c) => Object.hasOwn(map, c)) ? chars.map((c) => map[c] as string).join('') : `${marker}${parens(text)}`;
}

function tokens(text: string, plain: boolean): string {
  const chars = [...text];
  let out = '';
  let i = 0;
  while (i < chars.length) {
    const c = chars[i] as string;
    if (/\s/u.test(c)) {
      i++;
    } else if (/\p{Nd}/u.test(c)) {
      let num = c;
      i++;
      while (i < chars.length) {
        const cur = chars[i] as string;
        const nxt = chars[i + 1];
        const more = /\p{Nd}/u.test(cur) || (cur === '.' && nxt !== undefined && /\p{Nd}/u.test(nxt));
        if (!more) break;
        num += cur;
        i++;
      }
      out += t('mn', esc(num));
    } else if (/\p{L}/u.test(c)) {
      if (plain) {
        let word = c;
        i++;
        while (i < chars.length && /\p{L}/u.test(chars[i] as string)) word += chars[i++];
        out += t('mi', esc(word), [...word].length > 1 ? ' mathvariant="normal"' : '');
      } else {
        out += t('mi', esc(c));
        i++;
      }
    } else {
      out += mop(c);
      i++;
    }
  }
  return out;
}

/** CT_OnOff as read by the converter: an absent element is off; a bare element or `1` / `true` / `on` is on; anything else is off. */
const on = (f: Flag): boolean => f === 'bare' || f === '1' || f === 'true' || f === 'on';
const hidden = on;

function seq(a: Arg): Out {
  let ml = '';
  let tx = '';
  for (const n of a) {
    const r = ref(n);
    ml += r.ml;
    tx += r.tx;
  }
  return { ml, tx };
}
const argOf = (a: Arg): Out => {
  const c = seq(a);
  return { ml: mrow(c.ml), tx: c.tx };
};

function ref(n: Node): Out {
  switch (n.t) {
    case 'r': {
      if (n.text === '') return { ml: '', tx: '' };
      if (n.nor === true) return { ml: t('mtext', esc(n.text)), tx: n.text };
      let ml = tokens(n.text, n.sty === 'p' || n.sty === 'b');
      if ((n.sty === 'b' || n.sty === 'bi') && ml !== '') ml = t('mstyle', ml, ' mathvariant="bold"');
      return { ml, tx: n.text };
    }
    case 'f': {
      const num = argOf(n.num);
      const den = argOf(n.den);
      const tx = `${parens(num.tx)}/${parens(den.tx)}`;
      if (n.type === 'lin' || n.type === 'skw') return { ml: mrow(num.ml + mop('/') + den.ml), tx };
      return { ml: t('mfrac', num.ml + den.ml, n.type === 'noBar' ? ' linethickness="0"' : ''), tx };
    }
    case 'script': {
      const b = argOf(n.e);
      const lo = argOf(n.sub);
      const up = argOf(n.sup);
      switch (n.kind) {
        case 'sSup':
          return { ml: t('msup', b.ml + up.ml), tx: parens(b.tx) + scripted(up.tx, SUP, '^') };
        case 'sSub':
          return { ml: t('msub', b.ml + lo.ml), tx: parens(b.tx) + scripted(lo.tx, SUB, '_') };
        case 'sSubSup':
          return { ml: t('msubsup', b.ml + lo.ml + up.ml), tx: parens(b.tx) + scripted(lo.tx, SUB, '_') + scripted(up.tx, SUP, '^') };
        case 'sPre':
          return { ml: t('mmultiscripts', `${b.ml}<mprescripts/>${lo.ml}${up.ml}`), tx: scripted(up.tx, SUP, '^') + scripted(lo.tx, SUB, '_') + parens(b.tx) };
      }
      return { ml: '', tx: '' };
    }
    case 'rad': {
      const b = argOf(n.e);
      const deg = argOf(n.deg);
      if (hidden(n.degHide) || deg.tx.trim() === '') return { ml: t('msqrt', b.ml), tx: `√${parens(b.tx)}` };
      return { ml: t('mroot', b.ml + deg.ml), tx: `${scripted(deg.tx, SUP, '^')}√${parens(b.tx)}` };
    }
    case 'nary': {
      const chr = n.chr ?? '∫';
      const subSup = (n.limLoc ?? (INTEGRAL_CHARS.includes(chr) || chr === '' ? 'subSup' : 'undOvr')) !== 'undOvr';
      const lo = argOf(n.sub);
      const up = argOf(n.sup);
      const body = argOf(n.e);
      const showLo = !hidden(n.subHide) && lo.tx.trim() !== '';
      const showUp = !hidden(n.supHide) && up.tx.trim() !== '';
      const op = mop(chr === '' ? '∫' : chr);
      let head = op;
      if (showLo && showUp) head = t(subSup ? 'msubsup' : 'munderover', op + lo.ml + up.ml);
      else if (showLo) head = t(subSup ? 'msub' : 'munder', op + lo.ml);
      else if (showUp) head = t(subSup ? 'msup' : 'mover', op + up.ml);
      const tx = (chr === '' ? '∫' : chr) + (showLo ? `_${parens(lo.tx)}` : '') + (showUp ? `^${parens(up.tx)}` : '') + parens(body.tx);
      return { ml: mrow(head + body.ml), tx };
    }
    case 'd': {
      const beg = n.beg ?? '(';
      const end = n.end ?? ')';
      const sep = n.sep ?? '|';
      const items = n.items.map(seq);
      let ml = beg === '' ? '' : mop(beg);
      items.forEach((it, i) => {
        if (i > 0 && sep !== '') ml += mop(sep);
        ml += mrow(it.ml);
      });
      if (end !== '') ml += mop(end);
      return { ml: mrow(ml), tx: beg + items.map((i) => i.tx).join(sep) + end };
    }
    case 'm': {
      const rows = n.rows.map((r) => r.map(seq));
      return {
        ml: t('mtable', rows.map((r) => t('mtr', r.map((c) => t('mtd', mrow(c.ml))).join(''))).join('')),
        tx: `[${rows.map((r) => r.map((c) => c.tx).join(', ')).join('; ')}]`,
      };
    }
    case 'eqArr': {
      const rows = n.rows.map(seq);
      return { ml: t('mtable', rows.map((r) => t('mtr', t('mtd', mrow(r.ml)))).join('')), tx: rows.map((r) => r.tx).join('; ') };
    }
    case 'acc': {
      const chr = n.chr ?? '̂';
      const b = argOf(n.e);
      return { ml: t('mover', b.ml + mop(chr === '' ? '^' : (ACCENTS[chr] ?? chr)), ' accent="true"'), tx: parens(b.tx) + (chr === '' ? '^' : chr) };
    }
    case 'bar': {
      const b = argOf(n.e);
      return n.pos === 'top'
        ? { ml: t('mover', b.ml + mop('‾'), ' accent="true"'), tx: `${parens(b.tx)}̅` }
        : { ml: t('munder', b.ml + mop('_'), ' accentunder="true"'), tx: `${parens(b.tx)}̲` };
    }
    case 'groupChr': {
      const b = argOf(n.e);
      return { ml: t(n.pos === 'top' ? 'mover' : 'munder', b.ml + mop(n.chr === undefined || n.chr === '' ? '⏟' : n.chr)), tx: b.tx };
    }
    case 'func': {
      const name = argOf(n.name);
      const body = argOf(n.e);
      return { ml: mrow(name.ml + mop('⁡') + body.ml), tx: name.tx + parens(body.tx) };
    }
    case 'lim': {
      const b = argOf(n.e);
      const l = argOf(n.lim);
      return { ml: t(n.low ? 'munder' : 'mover', b.ml + l.ml), tx: `${b.tx}${n.low ? '_' : '^'}${parens(l.tx)}` };
    }
    case 'box': {
      const inner = argOf(n.e);
      if (n.kind === 'borderBox') {
        const classes = ['odv-math-box'];
        if (on(n.pr.hideTop)) classes.push('odv-math-box-notop');
        if (on(n.pr.hideBot)) classes.push('odv-math-box-nobot');
        if (on(n.pr.hideLeft)) classes.push('odv-math-box-noleft');
        if (on(n.pr.hideRight)) classes.push('odv-math-box-noright');
        return { ml: t('mrow', inner.ml, ` class="${classes.join(' ')}"`), tx: inner.tx };
      }
      // m:phant is hidden unless m:show is explicitly on (ECMA-376 §22.1.2.98): an invisible spacer with no text.
      if (n.kind === 'phant' && !on(n.pr.show)) return { ml: t('mphantom', inner.ml), tx: '' };
      return inner;
    }
    case 'oMath':
    case 'unknown':
      return seq(n.content);
    case 'pr':
      return { ml: '', tx: '' };
    case 'bare':
      return ref(emptyOf(n.of));
    case 'stray':
      return argOf(n.content);
  }
}

const EMPTY_ARG: Arg = [];
function emptyOf(kind: BareKind): Node {
  switch (kind) {
    case 'f':
      return { t: 'f', type: undefined, num: EMPTY_ARG, den: EMPTY_ARG };
    case 'sSup':
    case 'sSub':
    case 'sSubSup':
    case 'sPre':
      return { t: 'script', kind, e: EMPTY_ARG, sub: EMPTY_ARG, sup: EMPTY_ARG };
    case 'rad':
      return { t: 'rad', deg: EMPTY_ARG, e: EMPTY_ARG, degHide: 'absent' };
    case 'nary':
      return { t: 'nary', chr: undefined, limLoc: undefined, subHide: 'absent', supHide: 'absent', sub: EMPTY_ARG, sup: EMPTY_ARG, e: EMPTY_ARG };
    case 'd':
      return { t: 'd', beg: undefined, end: undefined, sep: undefined, items: [] };
    case 'm':
      return { t: 'm', rows: [] };
    case 'eqArr':
      return { t: 'eqArr', rows: [] };
    case 'acc':
      return { t: 'acc', chr: undefined, e: EMPTY_ARG };
    case 'bar':
      return { t: 'bar', pos: undefined, e: EMPTY_ARG };
    case 'groupChr':
      return { t: 'groupChr', chr: undefined, pos: undefined, e: EMPTY_ARG };
    case 'func':
      return { t: 'func', name: EMPTY_ARG, e: EMPTY_ARG };
    case 'limLow':
    case 'limUpp':
      return { t: 'lim', low: kind === 'limLow', e: EMPTY_ARG, lim: EMPTY_ARG };
    case 'box':
    case 'borderBox':
    case 'phant':
      return { t: 'box', kind, e: EMPTY_ARG, pr: NO_BOX_PR };
  }
}

const refMath = (a: Arg, display: 'inline' | 'block'): { mathml: string; fallback: string; display: string } => {
  const out = seq(a);
  return { mathml: `<math xmlns="${MATHML_NS}" display="${display}">${out.ml}</math>`, fallback: stripIllegal(out.tx), display };
};

function boxed(a: Arg, levels: number): Arg {
  let cur = a;
  for (let i = 0; i < levels; i++) cur = [{ t: 'box', kind: 'box', e: cur, pr: NO_BOX_PR }];
  return cur;
}

function expectedFor(plan: MathPlan): { mathml: string[]; fallback: string[]; displays: string[] } {
  const display = plan.para ? 'block' : 'inline';
  const trees = (plan.para ? plan.maths : plan.maths.slice(0, 1)).map((a, i) => (i === 0 ? boxed(a, plan.wrap) : a));
  const outs = trees.map((a) => refMath(a, display));
  return { mathml: outs.map((o) => o.mathml), fallback: outs.map((o) => o.fallback), displays: outs.map((o) => o.display) };
}

/** Text of every run that is visible in the plain-text rendering (hidden degrees / limits and property elements are dropped). */
function visibleRunText(a: Arg): string {
  const out: string[] = [];
  const walk = (n: Node): void => {
    switch (n.t) {
      case 'r':
        out.push(n.text);
        break;
      case 'f':
        n.num.forEach(walk);
        n.den.forEach(walk);
        break;
      case 'script':
        n.e.forEach(walk);
        if (n.kind !== 'sSup') n.sub.forEach(walk);
        if (n.kind !== 'sSub') n.sup.forEach(walk);
        break;
      case 'rad':
        n.e.forEach(walk);
        if (!hidden(n.degHide)) n.deg.forEach(walk);
        break;
      case 'nary':
        n.e.forEach(walk);
        if (!hidden(n.subHide)) n.sub.forEach(walk);
        if (!hidden(n.supHide)) n.sup.forEach(walk);
        break;
      case 'd':
        n.items.forEach((i) => i.forEach(walk));
        break;
      case 'm':
        n.rows.forEach((r) => r.forEach((c) => c.forEach(walk)));
        break;
      case 'eqArr':
        n.rows.forEach((r) => r.forEach(walk));
        break;
      case 'acc':
      case 'bar':
      case 'groupChr':
        n.e.forEach(walk);
        break;
      case 'box':
        if (n.kind !== 'phant' || on(n.pr.show)) n.e.forEach(walk);
        break;
      case 'func':
        n.name.forEach(walk);
        n.e.forEach(walk);
        break;
      case 'lim':
        n.e.forEach(walk);
        n.lim.forEach(walk);
        break;
      case 'oMath':
      case 'unknown':
        n.content.forEach(walk);
        break;
      case 'stray':
        n.content.forEach(walk);
        break;
      case 'pr':
      case 'bare':
        break;
    }
  };
  a.forEach(walk);
  return out.join('').replace(/[^A-Za-z0-9]/g, '');
}

function sortedChars(s: string): string {
  return [...s].sort().join('');
}

/** `needle` is a sub-multiset of `haystack` (both pre-sorted). */
function isSubMultiset(needle: string, haystack: string): boolean {
  let j = 0;
  for (const ch of needle) {
    while (j < haystack.length && haystack[j] !== ch) j++;
    if (j === haystack.length) return false;
    j++;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Oracles
// ---------------------------------------------------------------------------

oracleProperty({
  id: 'math.omml-output-invariants',
  owns: [
    'packages/core/src/formats/docx/math.ts#convertMathElement',
    'packages/core/src/formats/docx/math.ts#convertOMath',
    'packages/core/src/formats/docx/math.ts#convertOMathPara',
    'packages/core/src/formats/docx/math.ts#build',
  ],
  law: {
    statement:
      'For any OMML tree (including hostile text / attribute payloads) convertMathElement never throws; each MathNode.mathml starts with `<math xmlns="…MathML" display="…">`, ends with the single closing `</math>`, is made only of balanced known MathML elements whose attributes are never source-controlled (no `on*`, no <script>), keeps all text XML-escaped, and reports display "block" for m:oMathPara (one node per m:oMath) and "inline" for a lone m:oMath.',
    authority: 'ECMA-376 §22.1 (OMML) & W3C MathML Core element set & core/src/formats/docx/math.ts security contract',
    limits: 'Trees of depth <= 4 with up to six wrapping m:box levels and text drawn from a hostile-payload pool.',
  },
  histories: { arbitrary: arbPlan, runs: 150, fixedSeeds: [3, 2026] },
  model(plan) {
    return { count: plan.para ? plan.maths.length : 1, display: plan.para ? 'block' : 'inline' };
  },
  driver(plan, observe) {
    observe('analysis', asRecord(convertXml(planXml(plan))));
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const a = analysisOf(observations);
    const want = expected as { count: number; display: string };
    if (a === undefined) return violation('analysis', 'driver produced no analysis', 'an analysis record', { actual: undefined, expected: 'analysis' });
    if (a.threw) return violation('analysis', 'convertMathElement threw', 'no exception', { actual: a.problems.join('; '), expected: 'no throw' });
    const count = differs('count', 'MathNode count', a.count, want.count);
    if (count !== undefined) return count;
    if (!a.startsOk) return violation('analysis', 'mathml does not start with the MathML root', '<math xmlns=…', { actual: false, expected: true });
    if (!a.endsOk) return violation('analysis', 'mathml does not end with a single </math>', '</math>', { actual: false, expected: true });
    if (a.problems.length > 0) return violation('analysis', 'mathml is not a safe, balanced MathML document', 'no structural problems', { actual: a.problems.slice(0, 5).join(' | '), expected: 'none' });
    if (a.kinds.some((k) => k !== 'math')) return violation('kinds', 'node kind is not math', 'math', { actual: a.kinds.join(','), expected: 'math' });
    return differs('displays', 'display modes', a.displays.join(','), Array.from({ length: want.count }, () => want.display).join(',')) ?? pass;
  },
});

function checkReference(_plan: MathPlan, observations: ReadonlyArray<Observation>, expected: unknown): Verdict {
  const a = analysisOf(observations);
  const want = expected as { mathml: string[]; fallback: string[]; displays: string[] };
  if (a === undefined || a.threw) return violation('analysis', 'conversion failed', 'a MathNode list', { actual: a?.problems.join('; '), expected: 'no throw' });
  for (let i = 0; i < want.mathml.length; i++) {
    const ml = differs(`mathml[${i}]`, 'MathML markup', a.mathml[i], want.mathml[i]);
    if (ml !== undefined) return ml;
    const tx = differs(`fallbackText[${i}]`, 'plain-text fallback', a.fallback[i], want.fallback[i]);
    if (tx !== undefined) return tx;
  }
  return differs('count', 'MathNode count', a.count, want.mathml.length) ?? pass;
}

oracleProperty({
  id: 'math.reference-conversion',
  owns: [
      'packages/core/src/formats/docx/math.ts#Converter.node',
      'packages/core/src/formats/docx/math.ts#Converter.content',
      'packages/core/src/formats/docx/math.ts#Converter.arg',
      'packages/core/src/formats/docx/math.ts#Converter.run',
      'packages/core/src/formats/docx/math.ts#Converter.nary',
      'packages/core/src/formats/docx/math.ts#Converter.delimiter',
      'packages/core/src/formats/docx/math.ts#Converter.matrix',
      'packages/core/src/formats/docx/math.ts#tokenizeRun',
      'packages/core/src/formats/docx/math.ts#script',
      'packages/core/src/formats/docx/math.ts#wrap',
      'packages/core/src/formats/docx/math.ts#balanced',
      'packages/core/src/formats/docx/math.ts#tag',
      'packages/core/src/formats/docx/math.ts#row',
      'packages/core/src/formats/docx/math.ts#mo',
      'packages/core/src/formats/docx/math.ts#mAttr',
      'packages/core/src/formats/docx/math.ts#mChild',
      'packages/core/src/formats/docx/math.ts#mChildren',
      'packages/core/src/formats/docx/math.ts#prop',
      'packages/core/src/formats/docx/math.ts#onOff',
      'packages/core/src/formats/docx/math.ts#SUP_MAP',
      'packages/core/src/formats/docx/math.ts#SUB_MAP',
  ],
  law: {
    statement:
      'Within the depth / node caps, each OMML construct converts to exactly its MathML counterpart and plain-text rendering: runs tokenise into mi / mn / mo (mtext for m:nor, bold via mstyle, multi-letter words only for plain styles), fractions become mfrac (noBar → linethickness 0, lin/skw → inline slash), radicals msqrt / mroot (hidden or empty degree), scripts msup / msub / msubsup / mmultiscripts with Unicode super/subscripts when every character has one, n-ary operators pick sub/sup vs under/over from limLoc, subHide, supHide and the operator, delimiters / matrices / equation arrays / accents / bars / group characters / functions / limits / boxes map to their elements, m:borderBox becomes an mrow whose class lists odv-math-box plus -notop / -nobot / -noleft / -noright for each hideTop / hideBot / hideLeft / hideRight that is on, m:phant becomes mphantom with no fallback text unless m:phantPr/m:show is explicitly on (ECMA-376 §22.1.2.98), property elements (…Pr) vanish and unknown elements pass their content through; property values are read from both `m:val` and bare `val`.',
    authority: 'ECMA-376 §22.1.2 (OMML elements) & W3C MathML 3 presentation markup & core/src/formats/docx/math.ts',
    limits: 'The reference model is an independent rewrite over the generated tree; depth <= 4 + 6 box wrappers, so the 48-level / 20 000-node caps are exercised by the dedicated cap oracle.',
  },
  histories: { arbitrary: arbPlan, runs: 300, fixedSeeds: [31, 4242] },
  model(plan) {
    return expectedFor(plan);
  },
  driver(plan, observe) {
    observe('analysis', asRecord(convertXml(planXml(plan))));
  },
  check: checkReference,
});

const r = (text: string, nor?: boolean, sty?: string): Node => ({ t: 'r', text, nor, sty });
const box = (kind: 'box' | 'borderBox' | 'phant', e: Arg, pr: Partial<BoxPr>): Node => ({ t: 'box', kind, e, pr: { ...NO_BOX_PR, ...pr } });
const FIXTURES: readonly MathPlan[] = [
  [[r('', true)]],
  [[r('', true), r('x')]],
  [[{ t: 'script', kind: 'sSup', e: [r('x')], sub: [], sup: [r('−1')] }]],
  [[{ t: 'script', kind: 'sSup', e: [r('x')], sub: [], sup: [r('(n)=+1')] }]],
  [[{ t: 'script', kind: 'sSub', e: [r('x')], sub: [r('−(i)=+1')], sup: [] }]],
  [[{ t: 'script', kind: 'sSubSup', e: [r('x')], sub: [r('0123456789')], sup: [r('0123456789')] }]],
  [[{ t: 'script', kind: 'sSup', e: [r('x')], sub: [], sup: [r('n'), r('i')] }]],
  // m:borderBox: every edge flag alone, all together, explicit-off spellings, and no properties at all.
  [[box('borderBox', [r('x')], {})]],
  [[box('borderBox', [r('x')], { hideTop: 'bare' })]],
  [[box('borderBox', [r('x')], { hideBot: '1' })]],
  [[box('borderBox', [r('x')], { hideLeft: 'true' })]],
  [[box('borderBox', [r('x')], { hideRight: 'on' })]],
  [[box('borderBox', [r('x')], { hideTop: 'bare', hideBot: '1', hideLeft: 'true', hideRight: 'on' })]],
  [[box('borderBox', [r('x')], { hideTop: '0', hideBot: 'off', hideLeft: 'false', hideRight: 'absent' })]],
  // m:phant: hidden by default, visible only when m:show is explicitly on.
  [[box('phant', [r('x')], {})]],
  [[box('phant', [r('x')], { show: '0' })]],
  [[box('phant', [r('x')], { show: 'off' })]],
  [[box('phant', [r('x')], { show: 'false' })]],
  [[box('phant', [r('x')], { show: 'bare' })]],
  [[box('phant', [r('x')], { show: '1' })]],
  [[box('phant', [r('x')], { show: 'true' })]],
  [[box('phant', [r('x')], { show: 'on' })]],
  [[r('a'), box('phant', [r('b')], {}), r('c')]],
  // Box flags belong to their own element: borderBox ignores m:show, phant and box ignore the edge flags.
  [[box('borderBox', [r('x')], { show: '1' })]],
  [[box('phant', [r('x')], { hideTop: '1', show: '1' })]],
  [[box('box', [r('x')], { hideTop: '1', show: '1' })]],
].map((maths) => ({ maths, para: false, bareAttrs: false, wrap: 0, noise: false }));

oracleProperty({
  id: 'math.edge-fixtures',
  owns: [
      'packages/core/src/formats/docx/math.ts#Converter.node',
      'packages/core/src/formats/docx/math.ts#Converter.content',
      'packages/core/src/formats/docx/math.ts#Converter.arg',
      'packages/core/src/formats/docx/math.ts#Converter.run',
      'packages/core/src/formats/docx/math.ts#Converter.nary',
      'packages/core/src/formats/docx/math.ts#Converter.delimiter',
      'packages/core/src/formats/docx/math.ts#Converter.matrix',
      'packages/core/src/formats/docx/math.ts#tokenizeRun',
      'packages/core/src/formats/docx/math.ts#script',
      'packages/core/src/formats/docx/math.ts#wrap',
      'packages/core/src/formats/docx/math.ts#balanced',
      'packages/core/src/formats/docx/math.ts#tag',
      'packages/core/src/formats/docx/math.ts#row',
      'packages/core/src/formats/docx/math.ts#mo',
      'packages/core/src/formats/docx/math.ts#mAttr',
      'packages/core/src/formats/docx/math.ts#mChild',
      'packages/core/src/formats/docx/math.ts#mChildren',
      'packages/core/src/formats/docx/math.ts#prop',
      'packages/core/src/formats/docx/math.ts#onOff',
      'packages/core/src/formats/docx/math.ts#SUP_MAP',
      'packages/core/src/formats/docx/math.ts#SUB_MAP',
  ],
  law: {
    statement: 'Edge-case runs, scripts and boxes convert exactly as the reference model says: an empty m:nor run vanishes (no empty mtext), every superscript / subscript character in the Unicode tables (digits, + − - = ( ) n i) is mapped, with unmapped text falling back to ^(…) / _(…), m:borderBox lists exactly its hidden edges as classes, and m:phant is an <mphantom> with no fallback text unless m:show is explicitly on.',
    authority: 'ECMA-376 §22.1.2 & core/src/formats/docx/math.ts SUP_MAP / SUB_MAP',
    limits: 'Fixed plans: runs, scripts, every m:borderBox edge flag and every m:phant m:show spelling.',
  },
  histories: { arbitrary: fc.nat(FIXTURES.length - 1).map((i) => FIXTURES[i] as MathPlan), runs: 120, fixedSeeds: [1, 2, 3] },
  model: expectedFor,
  driver(plan, observe) {
    observe('analysis', asRecord(convertXml(planXml(plan))));
  },
  check: checkReference,
});

oracleProperty({
  id: 'math.fallback-preserves-operands',
  owns: ['packages/core/src/formats/docx/math.ts#Converter.run'],
  law: {
    statement:
      'The plain-text fallbackText of an OMML tree contains every ASCII letter and digit of every visible math run: after NFKD normalisation (which undoes the super/subscript digit mapping) the multiset of run alphanumerics is contained in the multiset of fallback alphanumerics, and a flat sequence of runs reproduces them in document order.',
    authority: 'core/src/formats/docx/math.ts fallbackText contract (search / copy-as-text)',
    limits: 'Runs hidden by degHide / subHide / supHide, property elements and the unused sub/sup of sSup/sSub are excluded from the expectation.',
  },
  histories: { arbitrary: arbPlan.map((p): MathPlan => ({ ...p, para: false, wrap: 0 })), runs: 150, fixedSeeds: [5, 77] },
  model(plan) {
    return { alnum: visibleRunText(plan.maths[0] as Arg) };
  },
  driver(plan, observe) {
    observe('analysis', asRecord(convertXml(planXml(plan))));
  },
  check(plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const a = analysisOf(observations);
    const want = (expected as { alnum: string }).alnum;
    if (a === undefined || a.threw) return violation('analysis', 'conversion failed', 'a MathNode', { actual: a?.problems.join('; '), expected: 'no throw' });
    const got = (a.fallback[0] ?? '').normalize('NFKD').replace(/[^A-Za-z0-9]/g, '');
    if (!isSubMultiset(sortedChars(want), sortedChars(got))) {
      return violation('fallbackText', 'fallback dropped operand characters', 'all run alphanumerics preserved', { actual: got, expected: want });
    }
    const first = plan.maths[0] as Arg;
    if (first.length > 0 && first.every((n) => n.t === 'r' && n.nor !== true)) return differs('flat-order', 'flat run order', got, want) ?? pass;
    return pass;
  },
});

// Depth cap: m:box nesting past 48 levels is truncated to empty rows; node cap: only the first 20 000 nodes convert.
interface CapPlan {
  readonly kind: 'depth' | 'runs' | 'boxes';
  readonly n: number;
}
const arbCap: fc.Arbitrary<CapPlan> = fc.oneof(
  fc.record({ kind: fc.constant('depth' as const), n: fc.integer({ min: 40, max: 110 }) }),
  fc.record({ kind: fc.constant('runs' as const), n: fc.integer({ min: 19_990, max: 20_040 }) }),
  fc.record({ kind: fc.constant('boxes' as const), n: fc.integer({ min: 9_990, max: 10_040 }) }),
);

oracleProperty({
  id: 'math.caps-terminate-exactly',
  owns: [
    'packages/core/src/formats/docx/math.ts#Converter.node',
    'packages/core/src/formats/docx/math.ts#Converter.content',
    'packages/core/src/formats/docx/math.ts#MAX_DEPTH',
    'packages/core/src/formats/docx/math.ts#MAX_NODES',
  ],
  law: {
    statement:
      'Hostile nesting and fan-out terminate cleanly: an m:box chain of N levels yields min(N, 48) nested rows and keeps its innermost run only when N <= 47 (depth cap 48); a flat list of N runs yields min(N, 20 000) tokens and N boxed runs yield min(N, 10 000) rows (node cap 20 000, two nodes per boxed run); the output stays balanced MathML.',
    authority: 'core/src/formats/docx/math.ts MAX_DEPTH / MAX_NODES resource limits (security contract)',
    limits: 'Depth 40..110 (the XML parser itself rejects > 256 levels), run counts straddling 20 000 and box counts straddling 10 000.',
  },
  histories: { arbitrary: arbCap, runs: 40, fixedSeeds: [12, 13] },
  model(plan) {
    switch (plan.kind) {
      case 'depth':
        return { ml: `${'<mrow>'.repeat(Math.min(plan.n, 48))}${plan.n <= 47 ? '<mi>x</mi>' : ''}${'</mrow>'.repeat(Math.min(plan.n, 48))}`, tx: plan.n <= 47 ? 'x' : '' };
      case 'runs':
        return { ml: '<mi>a</mi>'.repeat(Math.min(plan.n, 20_000)), tx: 'a'.repeat(Math.min(plan.n, 20_000)) };
      case 'boxes':
        return { ml: '<mrow><mi>a</mi></mrow>'.repeat(Math.min(plan.n, 10_000)), tx: 'a'.repeat(Math.min(plan.n, 10_000)) };
    }
  },
  driver(plan, observe) {
    const run = '<m:r><m:t>a</m:t></m:r>';
    let inner: string;
    if (plan.kind === 'depth') {
      inner = '<m:r><m:t>x</m:t></m:r>';
      for (let i = 0; i < plan.n; i++) inner = `<m:box><m:e>${inner}</m:e></m:box>`;
    } else if (plan.kind === 'runs') inner = run.repeat(plan.n);
    else inner = `<m:box><m:e>${run}</m:e></m:box>`.repeat(plan.n);
    const a = convertXml(`<m:root xmlns:m="${M_NS}"><m:oMath>${inner}</m:oMath></m:root>`);
    const prefix = `<math xmlns="${MATHML_NS}" display="inline">`;
    const body = (a.mathml[0] ?? '').slice(prefix.length, -'</math>'.length);
    observe('analysis', asRecord({ ...a, mathml: [], fallback: [] }));
    observe('ml', body);
    observe('tx', a.fallback[0] ?? '');
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const a = analysisOf(observations);
    const get = (cp: string): unknown => observations.find((o) => o.checkpoint === cp)?.value;
    const want = expected as { ml: string; tx: string };
    if (a === undefined || a.threw) return violation('analysis', 'conversion threw', 'clean termination', { actual: a?.problems.join('; '), expected: 'no throw' });
    if (a.problems.length > 0) return violation('analysis', 'unbalanced output at the caps', 'balanced MathML', { actual: a.problems.slice(0, 3).join(' | '), expected: 'none' });
    return differs('ml', 'markup after caps', get('ml'), want.ml) ?? differs('tx', 'fallback after caps', get('tx'), want.tx) ?? pass;
  },
});

oracleProperty({
  id: 'math.non-math-elements',
  owns: ['packages/core/src/formats/docx/math.ts#convertMathElement'],
  law: {
    statement: 'convertMathElement returns no nodes for elements that are not m:oMath / m:oMathPara (other m: elements, foreign namespaces) and none for an m:oMathPara without m:oMath children.',
    authority: 'core/src/formats/docx/math.ts#convertMathElement',
    limits: 'Local names from a fixed set in the math and WordprocessingML namespaces.',
  },
  histories: {
    arbitrary: fc.record({ ns: fc.constantFrom(M_NS, 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'), name: fc.constantFrom('r', 'f', 'e', 'oMathParaPr', 'p', 'oMath', 'oMathPara') }),
    runs: 40,
    fixedSeeds: [21],
  },
  model(p) {
    return p.ns === M_NS && p.name === 'oMath' ? 1 : 0;
  },
  driver(p, observe) {
    // Non-oMathPara elements hold an m:oMath child that must not be picked up through the oMathPara route.
    const body = p.name === 'oMathPara' ? '' : `<x:oMath xmlns:x="${M_NS}"><x:r><x:t>q</x:t></x:r></x:oMath>`;
    const root = parseXml(`<m:${p.name} xmlns:m="${p.ns}">${body}</m:${p.name}>`);
    const out: unknown = convertMathElement(root);
    observe('count', Array.isArray(out) ? out.length : 'not-an-array');
  },
  check(_p, observations: ReadonlyArray<Observation>, expected): Verdict {
    return differs('count', 'converted nodes', observations.find((o) => o.checkpoint === 'count')?.value, expected) ?? pass;
  },
});

oracleProperty({
  id: 'math.escape-xml-contract',
  owns: ['packages/core/src/formats/docx/math.ts#escapeXml'],
  law: {
    statement:
      'escapeXml removes XML-illegal control characters and encodes & < > " \' so the result never contains a raw markup character and decoding the five entities recovers the input minus the illegal characters.',
    authority: 'XML 1.0 §2.2 (Char production) & §2.4 (character data) & core/src/formats/docx/math.ts#escapeXml',
    limits: 'Strings of up to 40 code units, biased towards markup and control characters.',
  },
  histories: {
    arbitrary: fc.array(fc.oneof(fc.constantFrom('<', '>', '&', '"', "'", 'a', '1', '\u0000', '\u0008', '\u0009', '\u000B', '\u000C', '\u000E', '\u001F', '\n', '\t', '￾', '￿', 'é'), fc.string({ maxLength: 2 })), { maxLength: 40 }).map((p) => p.join('')),
    runs: 200,
    fixedSeeds: [9, 10],
  },
  model(input) {
    return stripIllegal(input);
  },
  driver(input, observe) {
    const out = escapeXml(input);
    observe('escaped', out);
    observe('decoded', out.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
  },
  check(_input, observations: ReadonlyArray<Observation>, expected): Verdict {
    const get = (cp: string): string => String(observations.find((o) => o.checkpoint === cp)?.value ?? '');
    const escaped = get('escaped');
    if (/[<>"']/.test(escaped) || /&(?!(?:amp|lt|gt|quot|#39);)/.test(escaped)) {
      return violation('escaped', 'raw markup character survived escaping', 'only entities', { actual: escaped, expected: 'escaped' });
    }
    return differs('decoded', 'escape round trip', get('decoded'), expected as string) ?? pass;
  },
});

// A fixed hostile smoke case keeps the intent obvious when reading failures.
oracleProperty({
  id: 'math.convert-omath-hostile-fixture',
  owns: ['packages/core/src/formats/docx/math.ts#convertOMath'],
  law: {
    statement: 'A fixed hostile OMML payload converts to inert, escaped MathML with its text preserved verbatim in fallbackText.',
    authority: 'core/src/formats/docx/math.ts security contract',
    limits: 'One fixed payload; the generated oracles above cover the space.',
  },
  histories: { arbitrary: fc.constant('<script>alert(1)</script>" onload="x()'), runs: 1, fixedSeeds: [1] },
  model(payload) {
    return { fallback: payload };
  },
  driver(payload, observe) {
    const xml = `<m:oMath xmlns:m="${M_NS}"><m:r><m:t>${xesc(payload)}</m:t></m:r></m:oMath>`;
    const node = convertOMath(parseXml(xml));
    observe('fallback', node.fallbackText);
    observe('problems', analyseMarkup(node.mathml).join('; '));
    observe('escaped', !node.mathml.includes('<script') && node.mathml.includes('&lt;') && node.mathml.includes('&quot;'));
  },
  check(_p, observations: ReadonlyArray<Observation>, expected): Verdict {
    const get = (cp: string): unknown => observations.find((o) => o.checkpoint === cp)?.value;
    if (get('problems') !== '') return violation('problems', 'unsafe markup', 'none', { actual: get('problems'), expected: '' });
    if (get('escaped') !== true) return violation('escaped', 'payload not embedded escaped', 'escaped payload present', { actual: get('escaped'), expected: true });
    return differs('fallback', 'fallbackText', get('fallback'), (expected as { fallback: string }).fallback) ?? pass;
  },
});
