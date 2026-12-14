import type { MathNode } from '../../ir/types.js';
import { textContent, type XmlElement } from '../../xml/parser.js';
import { escapeXml } from '../docx/math.js';

const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';
const MAX_DEPTH = 64;
const MAX_NODES = 20000;

/** Standard presentation MathML elements that survive sanitization. */
const ALLOWED_TAGS: ReadonlySet<string> = new Set([
  'math',
  'mrow',
  'mi',
  'mn',
  'mo',
  'mtext',
  'mspace',
  'mfrac',
  'msqrt',
  'mroot',
  'msup',
  'msub',
  'msubsup',
  'munder',
  'mover',
  'munderover',
  'mtable',
  'mtr',
  'mlabeledtr',
  'mtd',
  'mfenced',
  'mstyle',
  'mpadded',
  'mphantom',
  'menclose',
  'semantics',
  // Harmless structural companions of the tags above.
  'mmultiscripts',
  'mprescripts',
  'none',
]);

/** Attributes that may be copied through (all values are XML-escaped on output). */
const ALLOWED_ATTRS: ReadonlySet<string> = new Set([
  'display',
  'mathvariant',
  'stretchy',
  'fence',
  'separator',
  'lspace',
  'rspace',
  'linethickness',
  'columnalign',
  'rowalign',
  'columnspan',
  'rowspan',
  'open',
  'close',
  'separators',
  'notation',
  'accent',
  'accentunder',
  'width',
  'height',
  'depth',
]);

/** Elements removed together with all of their content (never unwrapped). */
const DROP_WITH_CONTENT: ReadonlySet<string> = new Set([
  'annotation',
  'annotation-xml',
  'script',
  'style',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'link',
  'meta',
]);

interface Walk {
  nodes: number;
  overflow: boolean;
}

function serialize(el: XmlElement, state: Walk, depth: number): string {
  if (state.overflow) return '';
  if (++state.nodes > MAX_NODES || depth > MAX_DEPTH) {
    state.overflow = true;
    return '';
  }
  const name = el.localName.toLowerCase();
  if (DROP_WITH_CONTENT.has(name)) return '';
  if (el.ns !== null && el.ns !== MATHML_NS) return ''; // foreign markup (svg, html, …)

  let inner = '';
  for (const child of el.children) {
    if (child.type === 'text') {
      const text = child.text.trim();
      if (text !== '') inner += escapeXml(text);
    } else {
      inner += serialize(child, state, depth + 1);
    }
  }
  if (!ALLOWED_TAGS.has(name)) return inner; // unknown but harmless wrapper: keep its (re-filtered) content

  let attrs = '';
  for (const a of el.attrs) {
    if (a.ns !== null) continue;
    const key = a.localName;
    if (!ALLOWED_ATTRS.has(key)) continue;
    if (/[\u0000-\u001F]/.test(a.value)) continue;
    attrs += ` ${key}="${escapeXml(a.value)}"`;
  }
  return `<${name}${attrs}>${inner}</${name}>`;
}

function leafText(el: XmlElement, out: string[], depth: number): void {
  if (depth > MAX_DEPTH) return;
  const name = el.localName.toLowerCase();
  if (DROP_WITH_CONTENT.has(name)) return;
  for (const child of el.children) {
    if (child.type === 'text') {
      const t = child.text.trim();
      if (t !== '') out.push(t);
    } else {
      leafText(child, out, depth + 1);
    }
  }
}

function annotationText(el: XmlElement, depth = 0): string | undefined {
  if (depth > MAX_DEPTH) return undefined;
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    if (child.localName === 'annotation') {
      const t = textContent(child).trim();
      if (t !== '') return t;
    } else {
      const nested = annotationText(child, depth + 1);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

/** True for a MathML root (`<math>`), regardless of namespace declaration quirks. */
export function isMathMlRoot(el: XmlElement): boolean {
  return el.localName === 'math' && (el.ns === MATHML_NS || el.ns === null || el.ns === undefined);
}

/**
 * Converts an embedded ODF formula object (MathML `<math>` root) into a sanitized `MathNode`:
 * only allowlisted tags/attributes survive, `<annotation>`/`<annotation-xml>` are removed from the
 * rendered markup (the first `<annotation>` text becomes `fallbackText`).
 */
export function sanitizeOdfMathMl(root: XmlElement): MathNode | undefined {
  if (!isMathMlRoot(root)) return undefined;
  const state: Walk = { nodes: 0, overflow: false };
  let inner = '';
  for (const child of root.children) {
    if (child.type === 'text') {
      const t = child.text.trim();
      if (t !== '') inner += escapeXml(t);
    } else {
      inner += serialize(child, state, 1);
    }
  }
  if (state.overflow) return undefined;

  let fallbackText = annotationText(root) ?? '';
  if (fallbackText === '') {
    const leaves: string[] = [];
    leafText(root, leaves, 0);
    fallbackText = leaves.join(' ');
  }
  return {
    kind: 'math',
    display: 'inline',
    mathml: `<math xmlns="${MATHML_NS}" display="inline">${inner}</math>`,
    // eslint-disable-next-line no-control-regex
    fallbackText: fallbackText.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ''),
  };
}
