import { parseXml, type XmlElement, type XmlNode } from '../../xml/parser.js';

/**
 * Presentation-MathML -> LaTeX and -> concise spoken English (screen-reader verbalization).
 * Both entry points are total: malformed, empty or hostile input yields `''` and never throws.
 */

// ---------------------------------------------------------------------------
// Symbol tables
// ---------------------------------------------------------------------------

const GREEK: Readonly<Record<string, { readonly tex: string; readonly name: string }>> = {
  α: { tex: '\\alpha', name: 'alpha' },
  β: { tex: '\\beta', name: 'beta' },
  γ: { tex: '\\gamma', name: 'gamma' },
  δ: { tex: '\\delta', name: 'delta' },
  ε: { tex: '\\epsilon', name: 'epsilon' },
  ϵ: { tex: '\\epsilon', name: 'epsilon' },
  ζ: { tex: '\\zeta', name: 'zeta' },
  η: { tex: '\\eta', name: 'eta' },
  θ: { tex: '\\theta', name: 'theta' },
  ϑ: { tex: '\\vartheta', name: 'theta' },
  ι: { tex: '\\iota', name: 'iota' },
  κ: { tex: '\\kappa', name: 'kappa' },
  λ: { tex: '\\lambda', name: 'lambda' },
  μ: { tex: '\\mu', name: 'mu' },
  ν: { tex: '\\nu', name: 'nu' },
  ξ: { tex: '\\xi', name: 'xi' },
  ο: { tex: 'o', name: 'omicron' },
  π: { tex: '\\pi', name: 'pi' },
  ϖ: { tex: '\\varpi', name: 'pi' },
  ρ: { tex: '\\rho', name: 'rho' },
  ϱ: { tex: '\\varrho', name: 'rho' },
  σ: { tex: '\\sigma', name: 'sigma' },
  ς: { tex: '\\varsigma', name: 'sigma' },
  τ: { tex: '\\tau', name: 'tau' },
  υ: { tex: '\\upsilon', name: 'upsilon' },
  φ: { tex: '\\phi', name: 'phi' },
  ϕ: { tex: '\\varphi', name: 'phi' },
  χ: { tex: '\\chi', name: 'chi' },
  ψ: { tex: '\\psi', name: 'psi' },
  ω: { tex: '\\omega', name: 'omega' },
  Γ: { tex: '\\Gamma', name: 'capital gamma' },
  Δ: { tex: '\\Delta', name: 'capital delta' },
  Θ: { tex: '\\Theta', name: 'capital theta' },
  Λ: { tex: '\\Lambda', name: 'capital lambda' },
  Ξ: { tex: '\\Xi', name: 'capital xi' },
  Π: { tex: '\\Pi', name: 'capital pi' },
  Σ: { tex: '\\Sigma', name: 'capital sigma' },
  Υ: { tex: '\\Upsilon', name: 'capital upsilon' },
  Φ: { tex: '\\Phi', name: 'capital phi' },
  Ψ: { tex: '\\Psi', name: 'capital psi' },
  Ω: { tex: '\\Omega', name: 'capital omega' },
};

interface OperatorInfo {
  readonly tex: string;
  readonly speech: string;
  /** Large operator that takes limits (`\sum_{a}^{b}`). */
  readonly large?: boolean;
}

const OPERATORS: Readonly<Record<string, OperatorInfo>> = {
  '∑': { tex: '\\sum', speech: 'sum', large: true },
  '∏': { tex: '\\prod', speech: 'product', large: true },
  '∐': { tex: '\\coprod', speech: 'coproduct', large: true },
  '⋃': { tex: '\\bigcup', speech: 'union', large: true },
  '⋂': { tex: '\\bigcap', speech: 'intersection', large: true },
  '∫': { tex: '\\int', speech: 'integral', large: true },
  '∬': { tex: '\\iint', speech: 'double integral', large: true },
  '∭': { tex: '\\iiint', speech: 'triple integral', large: true },
  '∮': { tex: '\\oint', speech: 'contour integral', large: true },
  '+': { tex: '+', speech: 'plus' },
  '-': { tex: '-', speech: 'minus' },
  '−': { tex: '-', speech: 'minus' },
  '±': { tex: '\\pm', speech: 'plus or minus' },
  '∓': { tex: '\\mp', speech: 'minus or plus' },
  '×': { tex: '\\times', speech: 'times' },
  '·': { tex: '\\cdot', speech: 'dot' },
  '⋅': { tex: '\\cdot', speech: 'dot' },
  '∙': { tex: '\\cdot', speech: 'dot' },
  '÷': { tex: '\\div', speech: 'divided by' },
  '∗': { tex: '*', speech: 'star' },
  '*': { tex: '*', speech: 'star' },
  '/': { tex: '/', speech: 'slash' },
  '∘': { tex: '\\circ', speech: 'composed with' },
  '⊕': { tex: '\\oplus', speech: 'circle plus' },
  '⊗': { tex: '\\otimes', speech: 'circle times' },
  '=': { tex: '=', speech: 'equals' },
  '≠': { tex: '\\neq', speech: 'does not equal' },
  '≈': { tex: '\\approx', speech: 'approximately equals' },
  '≃': { tex: '\\simeq', speech: 'is asymptotically equal to' },
  '≅': { tex: '\\cong', speech: 'is congruent to' },
  '≡': { tex: '\\equiv', speech: 'is equivalent to' },
  '∼': { tex: '\\sim', speech: 'is similar to' },
  '∝': { tex: '\\propto', speech: 'is proportional to' },
  '<': { tex: '<', speech: 'is less than' },
  '>': { tex: '>', speech: 'is greater than' },
  '≤': { tex: '\\leq', speech: 'is less than or equal to' },
  '≥': { tex: '\\geq', speech: 'is greater than or equal to' },
  '⩽': { tex: '\\leqslant', speech: 'is less than or equal to' },
  '⩾': { tex: '\\geqslant', speech: 'is greater than or equal to' },
  '≪': { tex: '\\ll', speech: 'is much less than' },
  '≫': { tex: '\\gg', speech: 'is much greater than' },
  '→': { tex: '\\to', speech: 'approaches' },
  '←': { tex: '\\leftarrow', speech: 'left arrow' },
  '↔': { tex: '\\leftrightarrow', speech: 'left right arrow' },
  '⇒': { tex: '\\Rightarrow', speech: 'implies' },
  '⇐': { tex: '\\Leftarrow', speech: 'is implied by' },
  '⇔': { tex: '\\Leftrightarrow', speech: 'if and only if' },
  '↦': { tex: '\\mapsto', speech: 'maps to' },
  '∈': { tex: '\\in', speech: 'is an element of' },
  '∉': { tex: '\\notin', speech: 'is not an element of' },
  '∋': { tex: '\\ni', speech: 'contains' },
  '⊂': { tex: '\\subset', speech: 'is a subset of' },
  '⊃': { tex: '\\supset', speech: 'is a superset of' },
  '⊆': { tex: '\\subseteq', speech: 'is a subset of or equal to' },
  '⊇': { tex: '\\supseteq', speech: 'is a superset of or equal to' },
  '∪': { tex: '\\cup', speech: 'union' },
  '∩': { tex: '\\cap', speech: 'intersection' },
  '∅': { tex: '\\emptyset', speech: 'empty set' },
  '∀': { tex: '\\forall', speech: 'for all' },
  '∃': { tex: '\\exists', speech: 'there exists' },
  '¬': { tex: '\\neg', speech: 'not' },
  '∧': { tex: '\\land', speech: 'and' },
  '∨': { tex: '\\lor', speech: 'or' },
  '∞': { tex: '\\infty', speech: 'infinity' },
  '∂': { tex: '\\partial', speech: 'partial' },
  '∇': { tex: '\\nabla', speech: 'nabla' },
  '∆': { tex: '\\Delta', speech: 'delta' },
  '√': { tex: '\\sqrt{}', speech: 'square root of' },
  '∠': { tex: '\\angle', speech: 'angle' },
  '⊥': { tex: '\\perp', speech: 'is perpendicular to' },
  '∥': { tex: '\\parallel', speech: 'is parallel to' },
  '°': { tex: '^{\\circ}', speech: 'degrees' },
  '′': { tex: "'", speech: 'prime' },
  '″': { tex: "''", speech: 'double prime' },
  '…': { tex: '\\ldots', speech: 'dot dot dot' },
  '⋯': { tex: '\\cdots', speech: 'dot dot dot' },
  '⋮': { tex: '\\vdots', speech: 'vertical dots' },
  '⋱': { tex: '\\ddots', speech: 'diagonal dots' },
  ',': { tex: ',', speech: 'comma' },
  ';': { tex: ';', speech: 'semicolon' },
  ':': { tex: ':', speech: 'colon' },
  '!': { tex: '!', speech: 'factorial' },
  '|': { tex: '|', speech: 'bar' },
  '‖': { tex: '\\|', speech: 'double bar' },
  '(': { tex: '(', speech: 'open paren' },
  ')': { tex: ')', speech: 'close paren' },
  '[': { tex: '[', speech: 'open bracket' },
  ']': { tex: ']', speech: 'close bracket' },
  '{': { tex: '\\{', speech: 'open brace' },
  '}': { tex: '\\}', speech: 'close brace' },
  '⟨': { tex: '\\langle', speech: 'open angle' },
  '⟩': { tex: '\\rangle', speech: 'close angle' },
  '⌈': { tex: '\\lceil', speech: 'open ceiling' },
  '⌉': { tex: '\\rceil', speech: 'close ceiling' },
  '⌊': { tex: '\\lfloor', speech: 'open floor' },
  '⌋': { tex: '\\rfloor', speech: 'close floor' },
};

const FUNCTION_NAMES: Readonly<Record<string, string>> = {
  sin: 'sine',
  cos: 'cosine',
  tan: 'tangent',
  cot: 'cotangent',
  sec: 'secant',
  csc: 'cosecant',
  sinh: 'hyperbolic sine',
  cosh: 'hyperbolic cosine',
  tanh: 'hyperbolic tangent',
  arcsin: 'arc sine',
  arccos: 'arc cosine',
  arctan: 'arc tangent',
  log: 'log',
  ln: 'natural log',
  exp: 'exponential',
  lim: 'limit',
  max: 'max',
  min: 'min',
  sup: 'supremum',
  inf: 'infimum',
  det: 'determinant',
  dim: 'dimension',
  ker: 'kernel',
  gcd: 'greatest common divisor',
  deg: 'degree',
  arg: 'argument',
  mod: 'mod',
};

const TEX_ACCENTS: Readonly<Record<string, string>> = {
  '¯': '\\overline',
  '―': '\\overline',
  '‾': '\\overline',
  '^': '\\hat',
  'ˆ': '\\hat',
  '̂': '\\hat',
  '~': '\\tilde',
  '˜': '\\tilde',
  '̃': '\\tilde',
  '→': '\\vec',
  '⃗': '\\vec',
  '˙': '\\dot',
  '̇': '\\dot',
  '¨': '\\ddot',
  '̈': '\\ddot',
  '̄': '\\bar',
  '⏞': '\\overbrace',
};

const SPEECH_ACCENTS: Readonly<Record<string, string>> = {
  '¯': 'bar',
  '―': 'bar',
  '‾': 'bar',
  '^': 'hat',
  ˆ: 'hat',
  '~': 'tilde',
  '˜': 'tilde',
  '→': 'vector',
  '˙': 'dot',
  '¨': 'double dot',
};

const MAX_DEPTH = 96;
const MAX_INPUT = 1_000_000;

// ---------------------------------------------------------------------------
// Lightweight tree
// ---------------------------------------------------------------------------

interface MNode {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly text: string;
  readonly children: readonly MNode[];
}

function normalizeMathChar(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp >= 0x1d400 && cp <= 0x1d6a3) {
    const idx = (cp - 0x1d400) % 52;
    return String.fromCharCode(idx < 26 ? 65 + idx : 97 + idx - 26);
  }
  if (cp >= 0x1d7ce && cp <= 0x1d7ff) return String.fromCharCode(48 + ((cp - 0x1d7ce) % 10));
  if (cp === 0x210e) return 'h';
  if (cp === 0x2113) return 'l';
  if (cp === 0x211d) return 'R';
  if (cp === 0x2124) return 'Z';
  if (cp === 0x2102) return 'C';
  if (cp === 0x2115) return 'N';
  if (cp === 0x211a) return 'Q';
  return ch;
}

function normalizeMathText(text: string): string {
  let out = '';
  for (const ch of text) out += normalizeMathChar(ch);
  return out;
}

function ownText(el: XmlElement): string {
  let t = '';
  for (const c of el.children) {
    if (c.type === 'text') t += c.text;
    else t += ownText(c);
  }
  return t.replace(/\s+/g, ' ').trim();
}

function buildTree(el: XmlElement, depth: number): MNode {
  const attrs: Record<string, string> = {};
  for (const a of el.attrs) if (a.ns === null) attrs[a.localName] = a.value;
  const leaf = new Set(['mi', 'mn', 'mo', 'mtext', 'ms']);
  if (leaf.has(el.localName)) {
    return { name: el.localName, attrs, text: normalizeMathText(ownText(el)), children: [] };
  }
  const children: MNode[] = [];
  if (depth < MAX_DEPTH) {
    for (const c of el.children as readonly XmlNode[]) {
      if (c.type === 'element') children.push(buildTree(c, depth + 1));
    }
  }
  return { name: el.localName, attrs, text: '', children };
}

const NAMED_ENTITY_FALLBACK = /&(?!#|amp;|lt;|gt;|quot;|apos;)[A-Za-z][A-Za-z0-9]*;/g;

function parseMath(mathml: string): MNode | undefined {
  if (typeof mathml !== 'string' || mathml.trim() === '' || mathml.length > MAX_INPUT) return undefined;
  let source = mathml.trim();
  // Strip any DOCTYPE/XML declaration — MathML snippets are fragments, never full documents.
  source = source.replace(/^<\?xml[^>]*\?>\s*/i, '').replace(/<!DOCTYPE[^>]*>\s*/i, '');
  const attempt = (xml: string): MNode | undefined => {
    try {
      return buildTree(parseXml(xml), 0);
    } catch {
      return undefined;
    }
  };
  return attempt(source) ?? attempt(source.replace(NAMED_ENTITY_FALLBACK, ' '));
}

// ---------------------------------------------------------------------------
// LaTeX
// ---------------------------------------------------------------------------

const TEX_SPECIAL = /[\\{}$&#^_%~]/g;

function texEscapeText(text: string): string {
  return text.replace(TEX_SPECIAL, (c) => {
    switch (c) {
      case '\\':
        return '\\textbackslash{}';
      case '~':
        return '\\textasciitilde{}';
      case '^':
        return '\\textasciicircum{}';
      default:
        return `\\${c}`;
    }
  });
}

function texSymbol(text: string): string {
  let out = '';
  for (const ch of text) {
    const g = GREEK[ch];
    if (g !== undefined) {
      out += `${g.tex} `;
      continue;
    }
    const op = OPERATORS[ch];
    if (op !== undefined && ch !== '√') {
      out += `${op.tex} `;
      continue;
    }
    out += /[\\{}$&#^_%~]/.test(ch) ? texEscapeText(ch) : ch;
  }
  return out.trimEnd();
}

function isLargeOperator(node: MNode | undefined): boolean {
  if (node === undefined) return false;
  if (node.name === 'mo') return OPERATORS[node.text]?.large === true;
  if (node.name === 'mi') return node.text === 'lim' || node.text === 'max' || node.text === 'min' || node.text === 'sup' || node.text === 'inf';
  if (node.name === 'mrow' || node.name === 'mstyle') return node.children.length === 1 && isLargeOperator(node.children[0]);
  return false;
}

function braced(s: string): string {
  return `{${s}}`;
}

function texJoin(parts: readonly string[]): string {
  let out = '';
  for (const p of parts) {
    if (p === '') continue;
    // Keep a separating space after control words so `\alpha` + `x` never fuses into `\alphax`.
    if (/\\[A-Za-z]+$/.test(out) && /^[A-Za-z]/.test(p)) out += ' ';
    out += p;
  }
  return out;
}

function texChildren(node: MNode, depth: number): string[] {
  return node.children.map((c) => toTex(c, depth + 1));
}

function toTex(node: MNode, depth: number): string {
  if (depth > MAX_DEPTH) return '';
  const kids = (): string[] => texChildren(node, depth);
  const kid = (i: number): string => (node.children[i] === undefined ? '' : toTex(node.children[i]!, depth + 1));
  switch (node.name) {
    case 'math':
    case 'mrow':
    case 'mstyle':
    case 'mpadded':
    case 'menclose':
    case 'merror':
    case 'semantics':
      return texJoin(kids());
    case 'annotation':
    case 'annotation-xml':
      return '';
    case 'mi': {
      const t = node.text;
      if (t === '') return '';
      if (FUNCTION_NAMES[t] !== undefined && /^[a-z]+$/.test(t)) {
        return ['sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'lim', 'max', 'min', 'sup', 'inf', 'det', 'dim', 'ker', 'gcd', 'deg', 'arg'].includes(t)
          ? `\\${t}`
          : `\\operatorname{${t}}`;
      }
      if ([...t].length > 1 && /^[A-Za-z]+$/.test(t)) return `\\mathit{${t}}`;
      return texSymbol(t);
    }
    case 'mn':
      return texEscapeText(node.text);
    case 'mo': {
      const op = OPERATORS[node.text];
      if (node.text === '√') return '\\sqrt';
      if (op !== undefined) return op.tex;
      return texSymbol(node.text);
    }
    case 'mtext':
    case 'ms':
      return node.text === '' ? '' : `\\text{${texEscapeText(node.text)}}`;
    case 'mspace':
      return '\\,';
    case 'mphantom':
      return `\\phantom${braced(texJoin(kids()))}`;
    case 'mfrac':
      return `\\frac${braced(kid(0))}${braced(kid(1))}`;
    case 'msqrt':
      return `\\sqrt${braced(texJoin(kids()))}`;
    case 'mroot':
      return `\\sqrt[${kid(1)}]${braced(kid(0))}`;
    case 'msup':
      return `${texScriptBase(node.children[0], kid(0))}^${braced(kid(1))}`;
    case 'msub':
      return `${texScriptBase(node.children[0], kid(0))}_${braced(kid(1))}`;
    case 'msubsup':
      return `${texScriptBase(node.children[0], kid(0))}_${braced(kid(1))}^${braced(kid(2))}`;
    case 'mover': {
      const over = node.children[1];
      if (isLargeOperator(node.children[0])) return `${kid(0)}^${braced(kid(1))}`;
      const accent = over !== undefined && over.name === 'mo' ? TEX_ACCENTS[over.text] : undefined;
      if (accent !== undefined) return `${accent}${braced(kid(0))}`;
      return `\\overset${braced(kid(1))}${braced(kid(0))}`;
    }
    case 'munder': {
      if (isLargeOperator(node.children[0])) return `${kid(0)}_${braced(kid(1))}`;
      const under = node.children[1];
      if (under !== undefined && under.name === 'mo' && (under.text === '_' || under.text === '̲' || under.text === '¯')) {
        return `\\underline${braced(kid(0))}`;
      }
      return `\\underset${braced(kid(1))}${braced(kid(0))}`;
    }
    case 'munderover': {
      if (isLargeOperator(node.children[0])) return `${kid(0)}_${braced(kid(1))}^${braced(kid(2))}`;
      return `\\overset${braced(kid(2))}${braced(`\\underset${braced(kid(1))}${braced(kid(0))}`)}`;
    }
    case 'mmultiscripts':
      return `${kid(0)}_${braced(kid(1))}^${braced(kid(2))}`;
    case 'mfenced': {
      const open = node.attrs['open'] ?? '(';
      const close = node.attrs['close'] ?? ')';
      const sep = (node.attrs['separators'] ?? ',').charAt(0);
      const texDelim = (d: string): string => (d === '' ? '.' : d === '{' ? '\\{' : d === '}' ? '\\}' : (OPERATORS[d]?.tex ?? d));
      return `\\left${texDelim(open)}${kids().join(sep === '' ? '' : `${sep} `)}\\right${texDelim(close)}`;
    }
    case 'mtable': {
      const rows = node.children.filter((c) => c.name === 'mtr' || c.name === 'mlabeledtr').map((r) => toTex(r, depth + 1));
      return `\\begin{matrix}${rows.join(' \\\\ ')}\\end{matrix}`;
    }
    case 'mtr':
    case 'mlabeledtr':
      return node.children
        .filter((c) => c.name === 'mtd')
        .map((c) => toTex(c, depth + 1))
        .join(' & ');
    case 'mtd':
      return texJoin(kids());
    default:
      // Unknown element: keep whatever it contains rather than dropping math.
      return node.children.length > 0 ? texJoin(kids()) : node.text === '' ? '' : texSymbol(node.text);
  }
}

function texScriptBase(base: MNode | undefined, rendered: string): string {
  if (base === undefined) return '{}';
  if (base.name === 'mi' || base.name === 'mn') return [...base.text].length <= 1 ? rendered : braced(rendered);
  if (base.name === 'mo') return rendered === '' ? '{}' : rendered;
  return braced(rendered);
}

/** Converts a Presentation-MathML fragment to LaTeX. Returns `''` for empty/malformed input; never throws. */
export function mathMlToLatex(mathml: string): string {
  try {
    const tree = parseMath(mathml);
    if (tree === undefined) return '';
    return toTex(tree, 0)
      .replace(/[ \t]+/g, ' ')
      .trim();
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Speech
// ---------------------------------------------------------------------------

function leafCount(node: MNode): number {
  if (node.children.length === 0) return node.text === '' && node.name !== 'mi' && node.name !== 'mn' && node.name !== 'mo' ? 0 : 1;
  let n = 0;
  for (const c of node.children) n += leafCount(c);
  return n;
}

function isSimple(node: MNode | undefined): boolean {
  if (node === undefined) return true;
  return leafCount(node) <= 1;
}

function speakText(text: string): string {
  let out = '';
  for (const ch of text) {
    const g = GREEK[ch];
    if (g !== undefined) out += ` ${g.name} `;
    else {
      const op = OPERATORS[ch];
      out += op !== undefined ? ` ${op.speech} ` : ch;
    }
  }
  return out;
}

function squash(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function speakKids(node: MNode, depth: number): string {
  return squash(node.children.map((c) => toSpeech(c, depth + 1)).join(' '));
}

function speakScript(node: MNode | undefined, depth: number): string {
  return node === undefined ? '' : squash(toSpeech(node, depth + 1));
}

function exponentWord(node: MNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  const flat = squash(flattenText(node));
  if (flat === '2') return 'squared';
  if (flat === '3') return 'cubed';
  if (flat === 'T' || flat === '⊤') return 'transpose';
  if (flat === '−1' || flat === '-1') return 'inverse';
  return undefined;
}

function flattenText(node: MNode): string {
  if (node.children.length === 0) return node.text;
  return node.children.map(flattenText).join('');
}

function speakMatrix(node: MNode, depth: number): string {
  const rows = node.children.filter((c) => c.name === 'mtr' || c.name === 'mlabeledtr');
  if (rows.length === 0) return '';
  const cols = Math.max(...rows.map((r) => r.children.filter((c) => c.name === 'mtd').length));
  const rowTexts = rows.map((r, i) => {
    const cells = r.children.filter((c) => c.name === 'mtd').map((c) => speakKids(c, depth + 1) || 'blank');
    return `Row ${i + 1}: ${cells.join(', ')}.`;
  });
  return `matrix with ${rows.length} ${rows.length === 1 ? 'row' : 'rows'} and ${cols} ${cols === 1 ? 'column' : 'columns'}. ${rowTexts.join(' ')}`;
}

function speakLimits(base: MNode, under: MNode | undefined, over: MNode | undefined, depth: number): string {
  const baseText = speakScript(base, depth);
  const isLim = baseText === 'limit';
  let out = baseText;
  if (under !== undefined) {
    const u = speakScript(under, depth);
    out += isLim ? ` as ${u}` : ` from ${u}`;
  }
  if (over !== undefined) out += ` to ${speakScript(over, depth)}`;
  return squash(out);
}

function hasText(node: MNode): boolean {
  return node.text !== '' || node.children.some(hasText);
}

function toSpeech(node: MNode, depth: number): string {
  if (depth > MAX_DEPTH || !hasText(node)) return '';
  switch (node.name) {
    case 'math':
    case 'mrow':
    case 'mstyle':
    case 'mpadded':
    case 'menclose':
    case 'merror':
    case 'semantics':
    case 'mtd':
      return speakKids(node, depth);
    case 'annotation':
    case 'annotation-xml':
    case 'mphantom':
    case 'mspace':
      return '';
    case 'mi': {
      const t = node.text;
      if (t === '') return '';
      const fn = FUNCTION_NAMES[t];
      if (fn !== undefined) return fn;
      return squash(speakText(t));
    }
    case 'mn':
      return squash(speakText(node.text));
    case 'mo':
      return squash(speakText(node.text));
    case 'mtext':
    case 'ms':
      return squash(node.text);
    case 'mfrac': {
      const a = speakScript(node.children[0], depth);
      const b = speakScript(node.children[1], depth);
      return isSimple(node.children[0]) && isSimple(node.children[1]) ? `${a} over ${b}` : `fraction ${a} over ${b} end fraction`;
    }
    case 'msqrt': {
      const inner = speakKids(node, depth);
      return isSimple(node) ? `square root of ${inner}` : `square root of ${inner} end root`;
    }
    case 'mroot': {
      const radicand = speakScript(node.children[0], depth);
      const index = speakScript(node.children[1], depth);
      if (index === '3') return `cube root of ${radicand}`;
      if (index === '2') return `square root of ${radicand}`;
      return `root index ${index} of ${radicand} end root`;
    }
    case 'msup': {
      const [base, exp] = node.children;
      if (isLargeOperator(base)) return speakLimits(base!, undefined, exp, depth);
      const b = speakScript(base, depth);
      const word = exponentWord(exp);
      if (word !== undefined) return `${b} ${word}`;
      const e = speakScript(exp, depth);
      return isSimple(exp) ? `${b} to the power of ${e}` : `${b} to the power of ${e} end power`;
    }
    case 'msub': {
      const [base, sub] = node.children;
      if (isLargeOperator(base)) return speakLimits(base!, sub, undefined, depth);
      const b = speakScript(base, depth);
      const s = speakScript(sub, depth);
      return isSimple(sub) ? `${b} sub ${s}` : `${b} sub ${s} end sub`;
    }
    case 'msubsup': {
      const [base, sub, sup] = node.children;
      if (isLargeOperator(base)) return speakLimits(base!, sub, sup, depth);
      const b = speakScript(base, depth);
      const s = speakScript(sub, depth);
      const word = exponentWord(sup);
      const subPart = isSimple(sub) ? `${b} sub ${s}` : `${b} sub ${s} end sub`;
      if (word !== undefined) return `${subPart} ${word}`;
      const e = speakScript(sup, depth);
      return isSimple(sup) ? `${subPart} to the power of ${e}` : `${subPart} to the power of ${e} end power`;
    }
    case 'munder': {
      const [base, under] = node.children;
      if (isLargeOperator(base)) return speakLimits(base!, under, undefined, depth);
      return `${speakScript(base, depth)} under ${speakScript(under, depth)}`;
    }
    case 'mover': {
      const [base, over] = node.children;
      if (isLargeOperator(base)) return speakLimits(base!, undefined, over, depth);
      const accent = over !== undefined && over.name === 'mo' ? SPEECH_ACCENTS[over.text] : undefined;
      if (accent === 'vector') return `vector ${speakScript(base, depth)}`;
      if (accent !== undefined) return `${speakScript(base, depth)} ${accent}`;
      return `${speakScript(base, depth)} over ${speakScript(over, depth)}`;
    }
    case 'munderover': {
      const [base, under, over] = node.children;
      if (isLargeOperator(base)) return speakLimits(base!, under, over, depth);
      return `${speakScript(base, depth)} under ${speakScript(under, depth)} over ${speakScript(over, depth)}`;
    }
    case 'mtable':
      return speakMatrix(node, depth);
    case 'mtr':
    case 'mlabeledtr':
      return node.children.map((c) => toSpeech(c, depth + 1)).join(', ');
    case 'mfenced': {
      const sep = (node.attrs['separators'] ?? ',').charAt(0);
      const inner = node.children.map((c) => toSpeech(c, depth + 1)).join(sep === ',' ? ', ' : ` ${speakText(sep)} `);
      return squash(`open paren ${inner} close paren`);
    }
    default:
      return node.children.length > 0 ? speakKids(node, depth) : squash(speakText(node.text));
  }
}

/** Converts a Presentation-MathML fragment to concise English suitable for screen readers. Never throws. */
export function mathMlToSpeech(mathml: string): string {
  try {
    const tree = parseMath(mathml);
    if (tree === undefined) return '';
    return squash(toSpeech(tree, 0)).replace(/\s+([,.])/g, '$1');
  } catch {
    return '';
  }
}
