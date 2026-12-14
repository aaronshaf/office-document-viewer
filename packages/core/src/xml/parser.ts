import { DocumentParseError } from '../errors.js';
import { NS } from './namespaces.js';

export interface XmlAttr {
  /** Resolved namespace URI, or `null` for unprefixed attributes. */
  readonly ns: string | null;
  readonly localName: string;
  readonly prefix: string;
  readonly qname: string;
  readonly value: string;
}

export interface XmlElement {
  readonly type: 'element';
  readonly ns: string | null;
  readonly localName: string;
  readonly prefix: string;
  readonly qname: string;
  readonly attrs: readonly XmlAttr[];
  readonly children: readonly XmlNode[];
}

export interface XmlText {
  readonly type: 'text';
  readonly text: string;
}

export type XmlNode = XmlElement | XmlText;

export const MAX_XML_DEPTH = 256;

/**
 * ISO/IEC 29500 Strict OOXML namespaces -> their canonical ECMA-376 Transitional URIs.
 * Applied to every resolved element and attribute namespace so the rest of the pipeline only ever sees Transitional URIs.
 */
export const STRICT_NAMESPACE_MAP: Readonly<Record<string, string>> = {
  'http://purl.oclc.org/ooxml/wordprocessingml/main': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/officeDocument/relationships': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/drawingml/main': 'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing': 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  'http://purl.oclc.org/ooxml/drawingml/chart': 'http://schemas.openxmlformats.org/drawingml/2006/chart',
  'http://purl.oclc.org/ooxml/drawingml/diagram': 'http://schemas.openxmlformats.org/drawingml/2006/diagram',
  'http://purl.oclc.org/ooxml/drawingml/picture': 'http://schemas.openxmlformats.org/drawingml/2006/picture',
  'http://purl.oclc.org/ooxml/officeDocument/math': 'http://schemas.openxmlformats.org/officeDocument/2006/math',
  'http://purl.oclc.org/ooxml/presentationml/main': 'http://schemas.openxmlformats.org/presentationml/2006/main',
  'http://purl.oclc.org/ooxml/spreadsheetml/main': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
};

/** Canonical (Transitional) spelling of a namespace URI; unknown URIs pass through unchanged. */
export function canonicalNamespace(uri: string): string {
  return Object.hasOwn(STRICT_NAMESPACE_MAP, uri) ? (STRICT_NAMESPACE_MAP[uri] as string) : uri;
}

interface MutableElement {
  type: 'element';
  ns: string | null;
  localName: string;
  prefix: string;
  qname: string;
  attrs: XmlAttr[];
  children: XmlNode[];
}

type Scope = Record<string, string>;

interface Frame {
  readonly element: MutableElement;
  readonly scope: Scope;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const ENTITY_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g;

export function decodeXmlEntities(value: string): string {
  if (value.indexOf('&') === -1) return value;
  return value.replace(ENTITY_RE, (match: string, body: string) => {
    if (body.charCodeAt(0) === 35 /* # */) {
      const code = body.charCodeAt(1) === 120 /* x */ ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return '\uFFFD';
      }
      return String.fromCodePoint(code);
    }
    // Only the five predefined entities are expanded: custom entities are never resolved,
    // which makes entity-expansion ("billion laughs") attacks impossible.
    return NAMED_ENTITIES[body] ?? match;
  });
}

function canonicalNs(uri: string | undefined): string | null {
  return uri === undefined ? null : canonicalNamespace(uri);
}

function isWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function splitQName(qname: string): [prefix: string, local: string] {
  const i = qname.indexOf(':');
  return i === -1 ? ['', qname] : [qname.slice(0, i), qname.slice(i + 1)];
}

/**
 * Parses an XML document into a namespace-aware AST. Pure ES2022; no DOM.
 * Throws `DocumentParseError('MALFORMED_XML')` on structural errors or depth > 256.
 */
export function parseXml(input: string, part?: string): XmlElement {
  const s = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const len = s.length;
  let pos = 0;

  const fail = (message: string): never => {
    throw new DocumentParseError('MALFORMED_XML', `${message} (offset ${pos})`, part === undefined ? undefined : { part });
  };

  const rootScope: Scope = Object.create(null) as Scope;
  rootScope['xml'] = NS.xml;
  rootScope['xmlns'] = NS.xmlns;

  const stack: Frame[] = [];
  let root: MutableElement | undefined;

  const addText = (raw: string, decode: boolean): void => {
    const top = stack[stack.length - 1];
    if (top === undefined) {
      if (raw.trim() !== '') fail('Text content outside the root element');
      return;
    }
    if (raw === '') return;
    let text = raw.indexOf('\r') === -1 ? raw : raw.replace(/\r\n?/g, '\n');
    if (decode) text = decodeXmlEntities(text);
    const children = top.element.children;
    const last = children[children.length - 1];
    if (last !== undefined && last.type === 'text') {
      children[children.length - 1] = { type: 'text', text: last.text + text };
    } else {
      children.push({ type: 'text', text });
    }
  };

  while (pos < len) {
    const lt = s.indexOf('<', pos);
    if (lt === -1) {
      addText(s.slice(pos), true);
      pos = len;
      break;
    }
    if (lt > pos) addText(s.slice(pos, lt), true);
    pos = lt;

    const next = s.charCodeAt(pos + 1);

    if (next === 33 /* ! */) {
      if (s.startsWith('<!--', pos)) {
        const end = s.indexOf('-->', pos + 4);
        if (end === -1) fail('Unterminated comment');
        pos = end + 3;
      } else if (s.startsWith('<![CDATA[', pos)) {
        const end = s.indexOf(']]>', pos + 9);
        if (end === -1) fail('Unterminated CDATA section');
        if (stack.length === 0) fail('CDATA outside the root element');
        addText(s.slice(pos + 9, end), false);
        pos = end + 3;
      } else if (s.startsWith('<!DOCTYPE', pos)) {
        // Skip the DOCTYPE, including any internal subset. Entities declared there are ignored.
        let i = pos + 9;
        let bracket = 0;
        let quote = 0;
        for (; i < len; i++) {
          const c = s.charCodeAt(i);
          if (quote !== 0) {
            if (c === quote) quote = 0;
          } else if (c === 34 || c === 39) quote = c;
          else if (c === 91) bracket++;
          else if (c === 93) bracket--;
          else if (c === 62 && bracket <= 0) break;
        }
        if (i >= len) fail('Unterminated DOCTYPE');
        pos = i + 1;
      } else {
        fail('Unsupported markup declaration');
      }
      continue;
    }

    if (next === 63 /* ? */) {
      const end = s.indexOf('?>', pos + 2);
      if (end === -1) fail('Unterminated processing instruction');
      pos = end + 2;
      continue;
    }

    if (next === 47 /* / */) {
      const end = s.indexOf('>', pos + 2);
      if (end === -1) fail('Unterminated closing tag');
      const name = s.slice(pos + 2, end).trim();
      const top = stack.pop();
      if (top === undefined) fail(`Unexpected closing tag </${name}>`);
      else if (top.element.qname !== name) {
        fail(`Mismatched closing tag: expected </${top.element.qname}> but found </${name}>`);
      }
      pos = end + 1;
      continue;
    }

    // Opening tag.
    let i = pos + 1;
    const nameStart = i;
    while (i < len) {
      const c = s.charCodeAt(i);
      if (isWs(c) || c === 47 || c === 62) break;
      i++;
    }
    const qname = s.slice(nameStart, i);
    if (qname === '') fail('Empty tag name');
    if (stack.length >= MAX_XML_DEPTH) fail(`XML nesting exceeds the maximum depth of ${MAX_XML_DEPTH}`);
    if (stack.length === 0 && root !== undefined) fail('Multiple root elements');

    const rawAttrs: Array<[string, string]> = [];
    let selfClosing = false;
    for (;;) {
      while (i < len && isWs(s.charCodeAt(i))) i++;
      if (i >= len) fail(`Unterminated tag <${qname}>`);
      const c = s.charCodeAt(i);
      if (c === 62) {
        i++;
        break;
      }
      if (c === 47) {
        if (s.charCodeAt(i + 1) !== 62) fail(`Malformed tag <${qname}>`);
        selfClosing = true;
        i += 2;
        break;
      }
      const attrStart = i;
      while (i < len) {
        const ac = s.charCodeAt(i);
        if (isWs(ac) || ac === 61 || ac === 62 || ac === 47) break;
        i++;
      }
      const attrName = s.slice(attrStart, i);
      if (attrName === '') fail(`Malformed attribute in <${qname}>`);
      while (i < len && isWs(s.charCodeAt(i))) i++;
      if (s.charCodeAt(i) !== 61) fail(`Attribute ${attrName} has no value in <${qname}>`);
      i++;
      while (i < len && isWs(s.charCodeAt(i))) i++;
      const quote = s.charCodeAt(i);
      if (quote !== 34 && quote !== 39) fail(`Attribute ${attrName} is not quoted in <${qname}>`);
      const valueEnd = s.indexOf(quote === 34 ? '"' : "'", i + 1);
      if (valueEnd === -1) fail(`Unterminated attribute value in <${qname}>`);
      rawAttrs.push([attrName, decodeXmlEntities(s.slice(i + 1, valueEnd))]);
      i = valueEnd + 1;
    }
    pos = i;

    const parentScope = stack.length > 0 ? (stack[stack.length - 1] as Frame).scope : rootScope;
    let scope = parentScope;
    for (const [name, value] of rawAttrs) {
      if (name === 'xmlns') {
        if (scope === parentScope) scope = Object.create(parentScope) as Scope;
        scope[''] = value;
      } else if (name.startsWith('xmlns:')) {
        if (scope === parentScope) scope = Object.create(parentScope) as Scope;
        scope[name.slice(6)] = value;
      }
    }

    const attrs: XmlAttr[] = [];
    const seen = new Set<string>();
    for (const [name, value] of rawAttrs) {
      if (seen.has(name)) fail(`Duplicate attribute ${name} in <${qname}>`);
      seen.add(name);
      const [prefix, localName] = splitQName(name);
      let ns: string | null;
      if (name === 'xmlns' || prefix === 'xmlns') ns = NS.xmlns;
      else if (prefix === '') ns = null;
      else ns = canonicalNs(scope[prefix]);
      attrs.push({ ns, localName, prefix, qname: name, value });
    }

    const [prefix, localName] = splitQName(qname);
    const element: MutableElement = {
      type: 'element',
      ns: canonicalNs(scope[prefix]),
      localName,
      prefix,
      qname,
      attrs,
      children: [],
    };

    const parent = stack[stack.length - 1];
    if (parent !== undefined) parent.element.children.push(element);
    else root = element;

    if (!selfClosing) stack.push({ element, scope });
  }

  if (stack.length > 0) {
    const top = stack[stack.length - 1] as Frame;
    fail(`Unclosed element <${top.element.qname}>`);
  }
  if (root === undefined) fail('Document has no root element');
  return root as XmlElement;
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

/**
 * Child elements, optionally filtered by namespace and local name.
 * `ns === undefined` matches any namespace; `ns === null` matches no-namespace elements.
 */
export function childElements(el: XmlElement, ns?: string | null, localName?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    if (ns !== undefined && child.ns !== ns) continue;
    if (localName !== undefined && child.localName !== localName) continue;
    out.push(child);
  }
  return out;
}

export function firstChild(el: XmlElement | undefined, ns: string | null | undefined, localName: string): XmlElement | undefined {
  if (el === undefined) return undefined;
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    if (ns !== undefined && child.ns !== ns) continue;
    if (child.localName === localName) return child;
  }
  return undefined;
}

/** Namespaced attribute lookup. Pass `ns = null` for unprefixed attributes. */
export function getAttr(el: XmlElement | undefined, ns: string | null, localName: string): string | undefined {
  if (el === undefined) return undefined;
  for (const attr of el.attrs) {
    if (attr.localName === localName && attr.ns === ns) return attr.value;
  }
  return undefined;
}

/** Attribute lookup by local name in any namespace. */
export function getAttrLocal(el: XmlElement | undefined, localName: string): string | undefined {
  if (el === undefined) return undefined;
  for (const attr of el.attrs) {
    if (attr.localName === localName && attr.ns !== NS.xmlns) return attr.value;
  }
  return undefined;
}

/** Concatenated text of an element and all descendants. */
export function textContent(el: XmlElement): string {
  let out = '';
  for (const child of el.children) {
    out += child.type === 'text' ? child.text : textContent(child);
  }
  return out;
}

/** Depth-first search for the first descendant matching the namespace and local name. */
export function findDescendant(el: XmlElement, ns: string | null | undefined, localName: string): XmlElement | undefined {
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    if (child.localName === localName && (ns === undefined || child.ns === ns)) return child;
    const found = findDescendant(child, ns, localName);
    if (found) return found;
  }
  return undefined;
}
