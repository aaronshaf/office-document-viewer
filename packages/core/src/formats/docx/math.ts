import type { MathNode } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { getAttr, textContent, type XmlElement } from '../../xml/parser.js';

/**
 * OMML (`m:oMath`) -> MathML converter.
 *
 * Output is built exclusively from a fixed set of MathML element names with no attributes taken from the
 * source; all source text is XML-escaped (and stripped of XML-illegal control characters), so the result is
 * safe to inject as markup.
 */

const MAX_DEPTH = 48;
const MAX_NODES = 20000;
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

interface Out {
  readonly ml: string;
  readonly tx: string;
}

interface Budget {
  nodes: number;
}

const EMPTY: Out = { ml: '', tx: '' };

// eslint-disable-next-line no-control-regex
const ILLEGAL_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

export function escapeXml(text: string): string {
  return text
    .replace(ILLEGAL_XML_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function mAttr(el: XmlElement | undefined, name: string): string | undefined {
  return getAttr(el, NS.m, name) ?? getAttr(el, null, name);
}

function mChild(el: XmlElement | undefined, name: string): XmlElement | undefined {
  if (el === undefined) return undefined;
  for (const c of el.children) {
    if (c.type === 'element' && c.ns === NS.m && c.localName === name) return c;
  }
  return undefined;
}

function mChildren(el: XmlElement | undefined, name: string): XmlElement[] {
  const out: XmlElement[] = [];
  if (el === undefined) return out;
  for (const c of el.children) {
    if (c.type === 'element' && c.ns === NS.m && c.localName === name) out.push(c);
  }
  return out;
}

/** `m:val` of a property child, e.g. `<m:chr m:val="∑"/>`. `undefined` when the property is absent. */
function prop(pr: XmlElement | undefined, name: string): string | undefined {
  const el = mChild(pr, name);
  if (el === undefined) return undefined;
  return mAttr(el, 'val') ?? '';
}

function onOff(pr: XmlElement | undefined, name: string): boolean {
  const el = mChild(pr, name);
  if (el === undefined) return false;
  const v = mAttr(el, 'val');
  return v === undefined || v === '1' || v === 'true' || v === 'on';
}

const tag = (name: string, inner: string, attrs = ''): string => `<${name}${attrs}>${inner}</${name}>`;
const row = (inner: string): string => tag('mrow', inner);
const mo = (c: string, attrs = ''): string => tag('mo', escapeXml(c), attrs);

const SUP_MAP: Readonly<Record<string, string>> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '−': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ',
};
const SUB_MAP: Readonly<Record<string, string>> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '−': '₋', '=': '₌', '(': '₍', ')': '₎',
};

function script(text: string, map: Readonly<Record<string, string>>, marker: '^' | '_'): string {
  if (text === '') return '';
  let out = '';
  for (const ch of text) {
    const m = map[ch];
    if (m === undefined) return `${marker}${wrap(text)}`;
    out += m;
  }
  return out;
}

/** Parenthesizes fallback text unless it is a single "atom". */
function wrap(text: string): string {
  const t = text.trim();
  if (/^[\p{L}\p{N}.]$/u.test(t) || /^[\p{L}\p{N}.]+$/u.test(t) || /^\(.*\)$/u.test(t) && balanced(t)) return t;
  return `(${t})`;
}

function balanced(t: string): boolean {
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '(') depth++;
    else if (t[i] === ')') {
      depth--;
      if (depth === 0 && i < t.length - 1) return false;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

const ACCENT_MAP: Readonly<Record<string, string>> = {
  '̂': '^',
  '̃': '~',
  '̄': '¯',
  '̇': '˙',
  '̈': '¨',
  '̌': 'ˇ',
  '⃗': '→',
};

const INTEGRALS = new Set(['∫', '∬', '∭', '∮', '∯', '∰']);

/** Infix binary operators that must be a standalone `<mo>` (MathML operator dictionary spacing). */
const INFIX_OPS = new Set(['+', '-', '−', '=', '×', '·', '*', '÷', '±', '∓']);

/** Tokenizes the text of a math run into `mi` / `mn` / `mo` elements. */
function tokenizeRun(text: string, plain: boolean): string {
  let out = '';
  const chars = [...text];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i] as string;
    if (ch === '\u2003') {
      // OMML `m:t` em-space (e.g. before an equation number) is real width; dropping it
      // collides `(3)` with the fraction bar. Kept as a character in `mtext` (allowed MathML).
      out += tag('mtext', '\u2003');
      i++;
    } else if (/\s/u.test(ch)) {
      i++;
    } else if (/\p{Nd}/u.test(ch)) {
      let num = ch;
      i++;
      while (i < chars.length) {
        const c = chars[i] as string;
        const next = chars[i + 1];
        if (/\p{Nd}/u.test(c) || (c === '.' && next !== undefined && /\p{Nd}/u.test(next))) {
          num += c;
          i++;
        } else break;
      }
      out += tag('mn', escapeXml(num));
    } else if (/\p{L}/u.test(ch)) {
      if (plain) {
        let word = ch;
        i++;
        while (i < chars.length && /\p{L}/u.test(chars[i] as string)) word += chars[i++];
        out += tag('mi', escapeXml(word), word.length > 1 ? ' mathvariant="normal"' : '');
      } else {
        out += tag('mi', escapeXml(ch));
        i++;
      }
    } else if (INFIX_OPS.has(ch)) {
      // Always a lone infix operator, never glued into an identifier (`+c` → `<mo>+</mo><mi>c</mi>`).
      out += mo(ch);
      i++;
    } else {
      out += mo(ch);
      i++;
    }
  }
  return out;
}

class Converter {
  private readonly budget: Budget = { nodes: 0 };

  /** Converts the content of `el` (all children except property elements). */
  content(el: XmlElement | undefined, depth: number): Out {
    if (el === undefined) return EMPTY;
    let ml = '';
    let tx = '';
    for (const c of el.children) {
      if (c.type !== 'element' || c.ns !== NS.m) continue;
      const r = this.node(c, depth + 1);
      ml += r.ml;
      tx += r.tx;
    }
    return { ml, tx };
  }

  /** An argument element (`m:e`, `m:num`, …) as a single `mrow`. */
  arg(el: XmlElement | undefined, depth: number): Out {
    const c = this.content(el, depth);
    return { ml: row(c.ml), tx: c.tx };
  }

  private run(el: XmlElement): Out {
    const rPr = mChild(el, 'rPr');
    let text = '';
    for (const c of el.children) {
      if (c.type === 'element' && c.ns === NS.m && c.localName === 't') text += textContent(c);
    }
    if (text === '') return EMPTY;
    const sty = prop(rPr, 'sty');
    const scr = prop(rPr, 'scr');
    const normal = onOff(rPr, 'nor');
    if (normal) return { ml: tag('mtext', escapeXml(text)), tx: text };
    const plain = sty === 'p' || sty === 'b';
    const bold = sty === 'b' || sty === 'bi';
    let ml = tokenizeRun(text, plain);
    let variant: string | undefined;
    if (bold) variant = 'bold';
    else if (scr === 'script' || scr === 'fraktur' || scr === 'double-struck' || scr === 'sans-serif' || scr === 'monospace') {
      variant = scr;
    }
    if (variant !== undefined && ml !== '') ml = tag('mstyle', ml, ` mathvariant="${variant}"`);
    return { ml, tx: text };
  }

  node(el: XmlElement, depth: number): Out {
    if (depth > MAX_DEPTH || ++this.budget.nodes > MAX_NODES) return EMPTY;
    const d = depth;
    switch (el.localName) {
      case 'r':
        return this.run(el);
      case 'e':
      case 'num':
      case 'den':
      case 'sub':
      case 'sup':
      case 'deg':
      case 'lim':
      case 'fName':
        return this.arg(el, d);
      case 'f': {
        const num = this.arg(mChild(el, 'num'), d);
        const den = this.arg(mChild(el, 'den'), d);
        const type = prop(mChild(el, 'fPr'), 'type');
        if (type === 'lin' || type === 'skw') {
          return { ml: row(num.ml + mo('/') + den.ml), tx: `${wrap(num.tx)}/${wrap(den.tx)}` };
        }
        const attrs = type === 'noBar' ? ' linethickness="0"' : '';
        return { ml: tag('mfrac', num.ml + den.ml, attrs), tx: `${wrap(num.tx)}/${wrap(den.tx)}` };
      }
      case 'rad': {
        const radPr = mChild(el, 'radPr');
        const base = this.arg(mChild(el, 'e'), d);
        const deg = this.arg(mChild(el, 'deg'), d);
        const hide = onOff(radPr, 'degHide') || deg.tx.trim() === '';
        if (hide) return { ml: tag('msqrt', base.ml), tx: `√${wrap(base.tx)}` };
        return { ml: tag('mroot', base.ml + deg.ml), tx: `${script(deg.tx, SUP_MAP, '^')}√${wrap(base.tx)}` };
      }
      case 'sSup': {
        const b = this.arg(mChild(el, 'e'), d);
        const s = this.arg(mChild(el, 'sup'), d);
        return { ml: tag('msup', b.ml + s.ml), tx: `${wrap(b.tx)}${script(s.tx, SUP_MAP, '^')}` };
      }
      case 'sSub': {
        const b = this.arg(mChild(el, 'e'), d);
        const s = this.arg(mChild(el, 'sub'), d);
        return { ml: tag('msub', b.ml + s.ml), tx: `${wrap(b.tx)}${script(s.tx, SUB_MAP, '_')}` };
      }
      case 'sSubSup': {
        const b = this.arg(mChild(el, 'e'), d);
        const lo = this.arg(mChild(el, 'sub'), d);
        const up = this.arg(mChild(el, 'sup'), d);
        return {
          ml: tag('msubsup', b.ml + lo.ml + up.ml),
          tx: `${wrap(b.tx)}${script(lo.tx, SUB_MAP, '_')}${script(up.tx, SUP_MAP, '^')}`,
        };
      }
      case 'sPre': {
        const b = this.arg(mChild(el, 'e'), d);
        const lo = this.arg(mChild(el, 'sub'), d);
        const up = this.arg(mChild(el, 'sup'), d);
        return {
          ml: tag('mmultiscripts', `${b.ml}<mprescripts/>${lo.ml}${up.ml}`),
          tx: `${script(up.tx, SUP_MAP, '^')}${script(lo.tx, SUB_MAP, '_')}${wrap(b.tx)}`,
        };
      }
      case 'nary':
        return this.nary(el, d);
      case 'd':
        return this.delimiter(el, d);
      case 'm':
        return this.matrix(el, d);
      case 'eqArr': {
        const rows = mChildren(el, 'e').map((e) => this.content(e, d));
        const ml = tag('mtable', rows.map((r) => tag('mtr', tag('mtd', row(r.ml)))).join(''));
        return { ml, tx: rows.map((r) => r.tx).join('; ') };
      }
      case 'acc': {
        const pr = mChild(el, 'accPr');
        const chr = prop(pr, 'chr') ?? '̂';
        const shown = chr === '' ? '^' : (ACCENT_MAP[chr] ?? chr);
        const b = this.arg(mChild(el, 'e'), d);
        return { ml: tag('mover', b.ml + mo(shown), ' accent="true"'), tx: `${wrap(b.tx)}${chr === '' ? '^' : chr}` };
      }
      case 'bar': {
        const top = prop(mChild(el, 'barPr'), 'pos') === 'top';
        const b = this.arg(mChild(el, 'e'), d);
        return top
          ? { ml: tag('mover', b.ml + mo('‾'), ' accent="true"'), tx: `${wrap(b.tx)}̅` }
          : { ml: tag('munder', b.ml + mo('_'), ' accentunder="true"'), tx: `${wrap(b.tx)}̲` };
      }
      case 'groupChr': {
        const pr = mChild(el, 'groupChrPr');
        const chr = prop(pr, 'chr') || '⏟';
        const top = prop(pr, 'pos') === 'top';
        const b = this.arg(mChild(el, 'e'), d);
        return { ml: tag(top ? 'mover' : 'munder', b.ml + mo(chr)), tx: b.tx };
      }
      case 'box':
        return this.arg(mChild(el, 'e'), d);
      case 'borderBox': {
        // ECMA-376 §22.1.2.11 (m:borderBox): a box whose individual edges may be hidden via m:borderBoxPr.
        const pr = mChild(el, 'borderBoxPr');
        const inner = this.arg(mChild(el, 'e'), d);
        const classes = ['odv-math-box'];
        if (onOff(pr, 'hideTop')) classes.push('odv-math-box-notop');
        if (onOff(pr, 'hideBot')) classes.push('odv-math-box-nobot');
        if (onOff(pr, 'hideLeft')) classes.push('odv-math-box-noleft');
        if (onOff(pr, 'hideRight')) classes.push('odv-math-box-noright');
        return { ml: tag('mrow', inner.ml, ` class="${classes.join(' ')}"`), tx: inner.tx };
      }
      case 'phant': {
        // ECMA-376 §22.1.2.81 (m:phant) / §22.1.2.98 (m:show): hidden unless m:show is explicitly on.
        const inner = this.arg(mChild(el, 'e'), d);
        if (onOff(mChild(el, 'phantPr'), 'show')) return inner;
        return { ml: tag('mphantom', inner.ml), tx: '' };
      }
      case 'func': {
        const name = this.arg(mChild(el, 'fName'), d);
        const arg = this.arg(mChild(el, 'e'), d);
        return { ml: row(name.ml + mo('⁡') + arg.ml), tx: `${name.tx}${wrap(arg.tx)}` };
      }
      case 'limLow':
      case 'limUpp': {
        const b = this.arg(mChild(el, 'e'), d);
        const l = this.arg(mChild(el, 'lim'), d);
        const low = el.localName === 'limLow';
        return { ml: tag(low ? 'munder' : 'mover', b.ml + l.ml), tx: `${b.tx}${low ? '_' : '^'}${wrap(l.tx)}` };
      }
      case 'oMath':
        return this.content(el, d);
      default:
        if (el.localName.endsWith('Pr')) return EMPTY;
        return this.content(el, d);
    }
  }

  private nary(el: XmlElement, d: number): Out {
    const pr = mChild(el, 'naryPr');
    const chrRaw = prop(pr, 'chr');
    const chr = chrRaw === undefined ? '∫' : chrRaw;
    const limLoc = prop(pr, 'limLoc') ?? (INTEGRALS.has(chr) || chr === '' ? 'subSup' : 'undOvr');
    const subHide = onOff(pr, 'subHide');
    const supHide = onOff(pr, 'supHide');
    const lo = this.arg(mChild(el, 'sub'), d);
    const up = this.arg(mChild(el, 'sup'), d);
    const body = this.arg(mChild(el, 'e'), d);
    const showLo = !subHide && lo.tx.trim() !== '';
    const showUp = !supHide && up.tx.trim() !== '';
    const op = mo(chr === '' ? '∫' : chr);
    const under = limLoc === 'undOvr';
    let head: string;
    if (showLo && showUp) head = tag(under ? 'munderover' : 'msubsup', op + lo.ml + up.ml);
    else if (showLo) head = tag(under ? 'munder' : 'msub', op + lo.ml);
    else if (showUp) head = tag(under ? 'mover' : 'msup', op + up.ml);
    else head = op;
    let tx = chr === '' ? '∫' : chr;
    if (showLo) tx += `_${wrap(lo.tx)}`;
    if (showUp) tx += `^${wrap(up.tx)}`;
    tx += wrap(body.tx);
    return { ml: row(head + body.ml), tx };
  }

  private delimiter(el: XmlElement, d: number): Out {
    const pr = mChild(el, 'dPr');
    const beg = prop(pr, 'begChr') ?? '(';
    const end = prop(pr, 'endChr') ?? ')';
    const sep = prop(pr, 'sepChr') ?? '|';
    const items = mChildren(el, 'e').map((e) => this.content(e, d));
    let ml = beg === '' ? '' : mo(beg);
    items.forEach((it, i) => {
      if (i > 0 && sep !== '') ml += mo(sep);
      ml += row(it.ml);
    });
    if (end !== '') ml += mo(end);
    const tx = `${beg}${items.map((i) => i.tx).join(sep)}${end}`;
    return { ml: row(ml), tx };
  }

  private matrix(el: XmlElement, d: number): Out {
    const mPr = mChild(el, 'mPr');
    const mcs = mChild(mPr, 'mcs');
    const colAlign: string[] = [];
    if (mcs !== undefined) {
      for (const mc of mChildren(mcs, 'mc')) {
        const mcPr = mChild(mc, 'mcPr');
        const count = Number(prop(mcPr, 'count') ?? '1');
        const jc = prop(mcPr, 'mcJc') ?? 'center';
        const align = jc === 'left' ? 'left' : jc === 'right' ? 'right' : 'center';
        const n = Number.isFinite(count) && count > 0 ? Math.trunc(count) : 1;
        for (let i = 0; i < n; i++) colAlign.push(align);
      }
    }
    const rows = mChildren(el, 'mr').map((mr) => mChildren(mr, 'e').map((e) => this.content(e, d)));
    const ml = tag(
      'mtable',
      rows
        .map((r) =>
          tag(
            'mtr',
            r
              .map((c, i) => {
                const align = colAlign[i];
                const attrs = align !== undefined ? ` columnalign="${align}"` : '';
                return tag('mtd', row(c.ml), attrs);
              })
              .join(''),
          ),
        )
        .join(''),
    );
    const tx = `[${rows.map((r) => r.map((c) => c.tx).join(', ')).join('; ')}]`;
    return { ml, tx };
  }
}

type MathJustification = 'left' | 'right' | 'center' | 'centerGroup';

function build(display: 'inline' | 'block', inner: Out, justification?: MathJustification): MathNode {
  return {
    kind: 'math',
    display,
    mathml: `<math xmlns="${MATHML_NS}" display="${display}">${inner.ml}</math>`,
    fallbackText: inner.tx.replace(ILLEGAL_XML_CHARS, ''),
    ...(justification !== undefined ? { justification } : {}),
  };
}

function oMathParaJustification(el: XmlElement): MathJustification {
  const pr = mChild(el, 'oMathParaPr');
  const jc = prop(pr, 'jc');
  if (jc === 'left' || jc === 'right' || jc === 'center' || jc === 'centerGroup') return jc;
  return 'centerGroup';
}

/** Converts one `m:oMath` element to a `MathNode`. */
export function convertOMath(
  el: XmlElement,
  display: 'inline' | 'block' = 'inline',
  justification?: MathJustification,
): MathNode {
  return build(display, new Converter().content(el, 0), justification);
}

/** Converts `m:oMathPara` (block display, one `MathNode` per contained `m:oMath`). */
export function convertOMathPara(el: XmlElement): MathNode[] {
  const justification = oMathParaJustification(el);
  return mChildren(el, 'oMath').map((m) => convertOMath(m, 'block', justification));
}

/** Converts `m:oMath` / `m:oMathPara`; returns an empty list for other elements. */
export function convertMathElement(el: XmlElement): MathNode[] {
  if (el.ns !== NS.m) return [];
  if (el.localName === 'oMath') return [convertOMath(el, 'inline')];
  if (el.localName === 'oMathPara') return convertOMathPara(el);
  return [];
}
