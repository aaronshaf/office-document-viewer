/**
 * Conservative geometry + Unicode math-cluster inference for untagged PDFs.
 *
 * A cluster is emitted only when an operator (or a fraction bar) sits with
 * variables, Greek letters, or superscript/subscript offsets. Ordinary prose,
 * citations, and headings produce nothing. The paragraph text is never rewritten;
 * callers attach the MathML beside it.
 */
import type { PdfA11yBBox, PdfA11yMathExpression, PdfA11yRuleOrRect, PdfA11ySpanInput } from './types.js';

const OP_SPEECH: Readonly<Record<string, string>> = {
  '=': 'equals',
  '+': 'plus',
  '-': 'minus',
  '−': 'minus',
  '×': 'times',
  '⋅': 'times',
  '·': 'times',
  '÷': 'divided by',
  '±': 'plus or minus',
  '≤': 'less than or equal to',
  '≥': 'greater than or equal to',
  '≠': 'not equal to',
  '≈': 'approximately equal to',
  '∈': 'element of',
  '∉': 'not an element of',
  '→': 'right arrow',
  '←': 'left arrow',
  '↔': 'left right arrow',
  '∑': 'sum',
  '∫': 'integral',
  '∏': 'product',
  '√': 'square root',
  '∞': 'infinity',
  '∂': 'partial',
  '∇': 'del',
};

const LARGE_OPS = new Set(['∑', '∫', '∏', '√']);

const GREEK_SPEECH: Readonly<Record<string, string>> = {
  α: 'alpha',
  β: 'beta',
  γ: 'gamma',
  δ: 'delta',
  ε: 'epsilon',
  θ: 'theta',
  λ: 'lambda',
  μ: 'mu',
  π: 'pi',
  σ: 'sigma',
  φ: 'phi',
  ω: 'omega',
  Δ: 'delta',
  Σ: 'sigma',
  Ω: 'omega',
  Π: 'pi',
};

interface Atom {
  readonly text: string;
  readonly kind: 'op' | 'num' | 'var' | 'word';
  readonly x0: number;
  readonly x1: number;
  readonly y: number;
  readonly size: number;
  readonly spanId?: string;
}

interface Scripted {
  readonly base: Atom;
  readonly sup?: Atom;
  readonly sub?: Atom;
}

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    if (ch === '>') return '&gt;';
    if (ch === '"') return '&quot;';
    return '&#39;';
  });
}

function isOperatorChar(ch: string): boolean {
  return Object.prototype.hasOwnProperty.call(OP_SPEECH, ch);
}

function spanWidth(span: PdfA11ySpanInput): number {
  if (span.widthPt !== undefined && span.widthPt > 0) return span.widthPt;
  const n = Math.max(1, [...span.text].length);
  return Math.max(span.fontSizePt * 0.45, n * span.fontSizePt * 0.5);
}

function usable(span: PdfA11ySpanInput): boolean {
  if (span.hidden === true || span.isArtifact === true) return false;
  if (span.opacity !== undefined && span.opacity <= 0) return false;
  return span.text.trim() !== '';
}

/** Splits a short glyph run (`E=mc`) into operator and identifier pieces. */
function tokenizeSpan(span: PdfA11ySpanInput): Atom[] {
  const raw = span.text.trim();
  if (raw === '') return [];
  const width = spanWidth(span);
  const pieces = raw.length <= 18 ? splitPieces(raw) : [raw];
  const unit = pieces.length > 0 ? width / pieces.length : width;
  return pieces.map((text, i) => ({
    text,
    kind: tokenKind(text, span.italic === true),
    x0: span.xPt + i * unit,
    x1: span.xPt + (i + 1) * unit,
    y: span.yPt,
    size: span.fontSizePt > 0 ? span.fontSizePt : 10,
    ...(i === 0 ? { spanId: span.id } : { spanId: span.id }),
  }));
}

function splitPieces(text: string): string[] {
  const out: string[] = [];
  let buf = '';
  const flush = (): void => {
    if (buf !== '') out.push(buf);
    buf = '';
  };
  for (const ch of text) {
    if (isOperatorChar(ch)) {
      flush();
      out.push(ch);
    } else if (ch === ' ') {
      flush();
    } else {
      buf += ch;
    }
  }
  flush();
  return out.length > 0 ? out : [text];
}

function tokenKind(text: string, italic: boolean): Atom['kind'] {
  const t = text.trim();
  if (t !== '' && [...t].every((ch) => isOperatorChar(ch))) return 'op';
  if (/^\d+(?:\.\d+)?$/.test(t)) return 'num';
  if (/^\p{Script=Greek}$/u.test(t)) return 'var';
  if ([...t].length <= 2 && (/^[A-Za-z]+$/.test(t) || italic)) return 'var';
  if (/^[A-Za-z]\d$/.test(t)) return 'var';
  // A short italic fragment may carry an operator character (`a<b`) and is still an identifier.
  if (italic && t.length <= 6 && !/\s/.test(t) && !/^\p{L}{4,}$/u.test(t)) return 'var';
  return 'word';
}

function isScriptOf(host: Atom, script: Atom, above: boolean): boolean {
  if (script.size > host.size * 0.78) return false;
  if (script.x0 > host.x1 + host.size * 0.45) return false;
  if (script.x1 < host.x0 - host.size * 0.15) return false;
  const dy = above ? host.y - script.y : script.y - host.y;
  return dy >= host.size * 0.1 && dy <= host.size * 0.72;
}

function speechOf(atom: Atom): string {
  if (atom.kind === 'op') {
    const ch = [...atom.text][0] ?? atom.text;
    return OP_SPEECH[ch] ?? atom.text;
  }
  if (atom.kind === 'var') {
    const name = GREEK_SPEECH[atom.text];
    if (name !== undefined) return name;
  }
  return atom.text;
}

function scriptSpeech(script: Atom | undefined, which: 'sup' | 'sub'): string {
  if (script === undefined) return '';
  const spoken = speechOf(script);
  if (which === 'sup') {
    if (script.text === '2') return 'squared';
    if (script.text === '3') return 'cubed';
    return `to the ${spoken}`;
  }
  return `sub ${spoken}`;
}

function mlAtom(atom: Atom): string {
  const body = escapeXml(atom.text);
  if (atom.kind === 'op') return `<mo>${body}</mo>`;
  if (atom.kind === 'num') return `<mn>${body}</mn>`;
  if (atom.kind === 'word') return `<mtext>${body}</mtext>`;
  return `<mi>${body}</mi>`;
}

function mlScripted(node: Scripted): string {
  const base = mlAtom(node.base);
  if (node.sup !== undefined && node.sub !== undefined) {
    return `<msubsup>${base}${mlAtom(node.sub)}${mlAtom(node.sup)}</msubsup>`;
  }
  if (node.sup !== undefined) return `<msup>${base}${mlAtom(node.sup)}</msup>`;
  if (node.sub !== undefined) return `<msub>${base}${mlAtom(node.sub)}</msub>`;
  return base;
}

function speechScripted(node: Scripted): string {
  const parts = [speechOf(node.base), scriptSpeech(node.sup, 'sup'), scriptSpeech(node.sub, 'sub')].filter((p) => p !== '');
  return parts.join(' ');
}

function attachScripts(baseline: readonly Atom[], scripts: readonly Atom[]): Scripted[] {
  const used = new Set<Atom>();
  return baseline.map((base) => {
    let sup: Atom | undefined;
    let sub: Atom | undefined;
    for (const script of scripts) {
      if (used.has(script)) continue;
      if (isScriptOf(base, script, true)) {
        sup = script;
        used.add(script);
      } else if (isScriptOf(base, script, false)) {
        sub = script;
        used.add(script);
      }
    }
    return { base, ...(sup !== undefined ? { sup } : {}), ...(sub !== undefined ? { sub } : {}) };
  });
}

function proseWordCount(atoms: readonly Atom[]): number {
  let n = 0;
  for (const atom of atoms) {
    if (atom.kind !== 'word') continue;
    if ([...atom.text].length >= 4 && /^\p{L}/u.test(atom.text)) n += 1;
  }
  return n;
}

function hasVariable(atoms: readonly Atom[]): boolean {
  return atoms.some((a) => a.kind === 'var');
}

function hasOperator(atoms: readonly Atom[]): boolean {
  return atoms.some((a) => a.kind === 'op');
}

function hasLargeOperator(atoms: readonly Atom[]): boolean {
  return atoms.some((a) => a.kind === 'op' && [...a.text].some((ch) => LARGE_OPS.has(ch)));
}

function clusterOk(atoms: readonly Atom[], fraction: boolean): boolean {
  if (atoms.length === 0 && !fraction) return false;
  if (proseWordCount(atoms) >= 1) return false;
  if (fraction) return atoms.every((a) => a.kind !== 'word');
  if (!hasOperator(atoms)) return false;
  if (!hasVariable(atoms) && !hasLargeOperator(atoms)) return false;
  const mathish = atoms.filter((a) => a.kind !== 'word').length;
  return mathish >= 2 && mathish / atoms.length >= 0.75;
}

function unionAtoms(atoms: readonly Atom[], extra?: PdfA11yBBox): PdfA11yBBox {
  let x0 = extra?.x0 ?? Infinity;
  let y0 = extra?.y0 ?? Infinity;
  let x1 = extra?.x1 ?? -Infinity;
  let y1 = extra?.y1 ?? -Infinity;
  for (const a of atoms) {
    x0 = Math.min(x0, a.x0);
    x1 = Math.max(x1, a.x1);
    y0 = Math.min(y0, a.y - a.size);
    y1 = Math.max(y1, a.y + a.size * 0.25);
  }
  return { x0, y0, x1, y1 };
}

function wrapMath(inner: string, aria: string, display: 'inline' | 'block', bbox: PdfA11yBBox, spanIds: readonly string[], confidence: number): PdfA11yMathExpression {
  const displayAttr = display === 'block' ? ' display="block"' : '';
  return {
    mathml: `<math xmlns="http://www.w3.org/1998/Math/MathML"${displayAttr} aria-label="${escapeXml(aria)}"><mrow>${inner}</mrow></math>`,
    ariaLabel: aria,
    display,
    bbox,
    spanIds,
    confidence,
  };
}

function idsOf(atoms: readonly Atom[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const a of atoms) {
    if (a.spanId === undefined || seen.has(a.spanId)) continue;
    seen.add(a.spanId);
    ids.push(a.spanId);
  }
  return ids;
}

function fromScripted(nodes: readonly Scripted[], display: 'inline' | 'block', confidence: number, extraBBox?: PdfA11yBBox): PdfA11yMathExpression | undefined {
  if (nodes.length === 0) return undefined;
  const atoms = nodes.flatMap((n) => [n.base, n.sup, n.sub].filter((a): a is Atom => a !== undefined));
  const inner = nodes.map(mlScripted).join('');
  const aria = nodes.map(speechScripted).join(' ').replace(/\s+/g, ' ').trim();
  if (aria === '' || inner === '') return undefined;
  return wrapMath(inner, aria, display, unionAtoms(atoms, extraBBox), idsOf(atoms), confidence);
}

interface Bar {
  readonly bbox: PdfA11yBBox;
  readonly y: number;
}

function fractionBars(paths: readonly PdfA11yRuleOrRect[]): Bar[] {
  const bars: Bar[] = [];
  for (const g of paths) {
    const w = g.bbox.x1 - g.bbox.x0;
    const h = g.bbox.y1 - g.bbox.y0;
    const thin = (g.kind === 'h-line' && h <= 3) || (g.kind === 'rect' && h <= 2.2 && w >= 8);
    if (!thin || w < 8 || w > 240) continue;
    bars.push({ bbox: g.bbox, y: (g.bbox.y0 + g.bbox.y1) / 2 });
  }
  return bars;
}

function atomsNearBar(atoms: readonly Atom[], bar: Bar, side: 'above' | 'below'): Atom[] {
  const y = bar.y;
  return atoms.filter((a) => {
    if (a.x1 < bar.bbox.x0 - 4 || a.x0 > bar.bbox.x1 + 4) return false;
    if (side === 'above') return a.y < y - 0.5 && a.y > y - a.size * 1.6;
    return a.y > y + 0.5 && a.y < y + a.size * 1.6;
  });
}

function sideAtoms(atoms: readonly Atom[], bar: Bar, used: ReadonlySet<Atom>): Atom[] {
  return atoms.filter((a) => {
    if (used.has(a)) return false;
    if (Math.abs(a.y - bar.y) > Math.max(3, a.size * 0.45)) return false;
    const gapLeft = bar.bbox.x0 - a.x1;
    const gapRight = a.x0 - bar.bbox.x1;
    return (gapLeft >= -2 && gapLeft < a.size * 1.4) || (gapRight >= -2 && gapRight < a.size * 1.4);
  });
}

function buildFraction(
  bar: Bar,
  above: readonly Atom[],
  below: readonly Atom[],
  sides: readonly Atom[],
): PdfA11yMathExpression | undefined {
  const num = above.slice().sort((a, b) => a.x0 - b.x0);
  const den = below.slice().sort((a, b) => a.x0 - b.x0);
  if (!clusterOk(num, true) || !clusterOk(den, true)) return undefined;
  if (num.length === 0 || den.length === 0) return undefined;
  const numMl = num.map(mlAtom).join('');
  const denMl = den.map(mlAtom).join('');
  const numSpeech = num.map(speechOf).join(' ');
  const denSpeech = den.map(speechOf).join(' ');
  const fracMl = `<mfrac><mrow>${numMl}</mrow><mrow>${denMl}</mrow></mfrac>`;
  const fracSpeech = `fraction ${numSpeech} over ${denSpeech}`;
  const left = sides.filter((a) => a.x1 <= bar.bbox.x0 + 2).sort((a, b) => a.x0 - b.x0);
  const right = sides.filter((a) => a.x0 >= bar.bbox.x1 - 2).sort((a, b) => a.x0 - b.x0);
  const sideList = [...left, ...right];
  if (proseWordCount(sideList) >= 1) return undefined;
  if (sideList.length > 0 && !hasOperator(sideList) && !hasVariable(sideList)) return undefined;
  const leftMl = left.map(mlAtom).join('');
  const rightMl = right.map(mlAtom).join('');
  const leftSpeech = left.map(speechOf).join(' ');
  const rightSpeech = right.map(speechOf).join(' ');
  const aria = [leftSpeech, fracSpeech, rightSpeech].filter((s) => s !== '').join(' ');
  const all = [...left, ...num, ...den, ...right];
  return wrapMath(
    `${leftMl}${fracMl}${rightMl}`,
    aria,
    'block',
    unionAtoms(all, bar.bbox),
    idsOf(all),
    0.84,
  );
}

function groupLines(atoms: readonly Atom[]): Atom[][] {
  const sorted = [...atoms].sort((a, b) => a.y - b.y || a.x0 - b.x0);
  const lines: Atom[][] = [];
  for (const atom of sorted) {
    const last = lines[lines.length - 1];
    const anchor = last?.[0];
    if (last !== undefined && anchor !== undefined && Math.abs(atom.y - anchor.y) <= Math.max(1.5, 0.34 * Math.max(atom.size, anchor.size))) {
      last.push(atom);
    } else {
      lines.push([atom]);
    }
  }
  return lines;
}

function splitRuns(line: readonly Atom[]): Atom[][] {
  const sorted = [...line].sort((a, b) => a.x0 - b.x0);
  const runs: Atom[][] = [];
  let cur: Atom[] = [];
  for (const atom of sorted) {
    const prev = cur[cur.length - 1];
    const gap = prev === undefined ? 0 : atom.x0 - prev.x1;
    const limit = Math.max(18, 2.2 * Math.max(atom.size, prev?.size ?? atom.size));
    if (prev !== undefined && gap > limit) {
      runs.push(cur);
      cur = [atom];
    } else {
      cur.push(atom);
    }
  }
  if (cur.length > 0) runs.push(cur);
  return runs;
}

function scriptsFor(run: readonly Atom[], pool: readonly Atom[]): Atom[] {
  const y = run[0]?.y ?? 0;
  const x0 = Math.min(...run.map((a) => a.x0));
  const x1 = Math.max(...run.map((a) => a.x1));
  const size = Math.max(...run.map((a) => a.size));
  return pool.filter((a) => {
    if (run.includes(a)) return false;
    if (a.x1 < x0 - 2 || a.x0 > x1 + size * 0.4) return false;
    return Math.abs(a.y - y) > 0.5 && Math.abs(a.y - y) <= size * 0.75 && a.size <= size * 0.8;
  });
}

/**
 * Identifies display and inline math clusters.
 * `paths` are vector primitives (fraction rules). Prose returns an empty list.
 */
export function inferMathExpression(
  spans: readonly PdfA11ySpanInput[],
  paths: readonly PdfA11yRuleOrRect[] = [],
): readonly PdfA11yMathExpression[] {
  const atoms: Atom[] = [];
  for (const span of spans) {
    if (!usable(span)) continue;
    for (const atom of tokenizeSpan(span)) atoms.push(atom);
  }
  if (atoms.length === 0) return [];

  const used = new Set<Atom>();
  const out: PdfA11yMathExpression[] = [];

  for (const bar of fractionBars(paths)) {
    const above = atomsNearBar(atoms, bar, 'above');
    const below = atomsNearBar(atoms, bar, 'below');
    if (above.length === 0 || below.length === 0) continue;
    const claimed = new Set<Atom>([...above, ...below]);
    const sides = sideAtoms(atoms, bar, claimed);
    for (const s of sides) claimed.add(s);
    const expr = buildFraction(bar, above, below, sides);
    if (expr === undefined) continue;
    for (const a of claimed) used.add(a);
    out.push(expr);
  }

  const free = atoms.filter((a) => !used.has(a));
  for (const line of groupLines(free)) {
    for (const run of splitRuns(line)) {
      const scripts = scriptsFor(run, free);
      const scripted = attachScripts(run, scripts);
      const flat = scripted.flatMap((n) => [n.base, n.sup, n.sub].filter((a): a is Atom => a !== undefined));
      if (!clusterOk(flat, false)) continue;
      const isolated = line.length === run.length && (hasLargeOperator(flat) || run.some((a) => a.kind === 'op' && a.text === '='));
      const display = isolated && Math.max(...run.map((a) => a.x1)) - Math.min(...run.map((a) => a.x0)) >= 36 ? 'block' : 'inline';
      const expr = fromScripted(scripted, display, scripts.length > 0 ? 0.86 : 0.8);
      if (expr === undefined) continue;
      out.push(expr);
    }
  }

  out.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
  return out;
}
