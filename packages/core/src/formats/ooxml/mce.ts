import { DocumentParseError } from '../../errors.js';
import { NS } from '../../xml/namespaces.js';
import { canonicalNamespace, getAttr, type XmlElement, type XmlNode } from '../../xml/parser.js';

/**
 * Markup Compatibility and Extensibility (ECMA-376 Part 3 §10). The preprocessor resolves `mc:AlternateContent`,
 * drops ignorable content the viewer does not understand, and enforces `mc:MustUnderstand` on the selected branches.
 */

/** Markup-compatibility namespace (`mc:`). */
export const MCE_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

/**
 * Namespace URIs this viewer implements: the standard OOXML vocabularies plus the Office extension namespaces it
 * renders (Word 2010–2018 extensions, WordprocessingShape/Group, DrawingML 2010 and PowerPoint 2010 extensions).
 */
export const UNDERSTOOD_EXTENSION_NAMESPACES: ReadonlySet<string> = new Set<string>([
  // Standard OOXML (transitional)
  NS.xml,
  NS.xmlns,
  MCE_NS,
  NS.w,
  NS.m,
  NS.r,
  NS.rel,
  NS.ct,
  NS.a,
  NS.pic,
  NS.wp,
  NS.c,
  NS.dgm,
  NS.v,
  NS.o,
  NS.w10,
  NS.cp,
  NS.dc,
  NS.dcterms,
  'http://www.w3.org/2001/XMLSchema-instance',
  'http://schemas.openxmlformats.org/presentationml/2006/main',
  'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  // Office extension namespaces
  NS.w14,
  'http://schemas.microsoft.com/office/word/2012/wordml', // w15
  'http://schemas.microsoft.com/office/word/2018/wordml', // w16
  'http://schemas.microsoft.com/office/word/2015/wordml/symex', // w16se
  'http://schemas.microsoft.com/office/word/2016/wordml/cid', // w16cid
  'http://schemas.microsoft.com/office/word/2018/wordml/cex', // w16cex
  NS.wps,
  NS.wpg,
  'http://schemas.microsoft.com/office/drawing/2010/main', // a14
  'http://schemas.microsoft.com/office/powerpoint/2010/main', // p14
]);

export interface MceOptions {
  /** Namespace URIs the viewer understands; defaults to {@link UNDERSTOOD_EXTENSION_NAMESPACES}. */
  readonly understoodUris?: ReadonlySet<string>;
  /** When `true` (default), unbound prefixes in `mc:Ignorable` throw `MALFORMED_XML`. Set `false` for lenient real-world DOCX loading (active `mc:MustUnderstand` still aborts). */
  readonly strictIgnorable?: boolean;
}

/** One `mc:ProcessContent` token: a QName (`localName`) or a namespace wildcard (`'*'`), resolved to its URI. */
interface ProcessRule {
  readonly uri: string;
  readonly localName: string | '*';
}

/** Namespace state inherited downward through the element tree. */
interface MceScope {
  /** In-scope `xmlns:<prefix>` bindings, keyed by prefix, valued by canonical namespace URI. */
  readonly bindings: ReadonlyMap<string, string>;
  /** Namespace URIs declared ignorable (resolved from prefixes at their declaring element). */
  readonly ignorable: ReadonlySet<string>;
  readonly processContent: readonly ProcessRule[];
}

const EMPTY_SCOPE: MceScope = { bindings: new Map(), ignorable: new Set(), processContent: [] };

function tokens(value: string): string[] {
  return value.split(/\s+/).filter((t) => t !== '');
}

/** MCE is a Part 3 processing error; it surfaces through the same typed error as other malformed XML. */
function mceError(message: string): DocumentParseError {
  return new DocumentParseError('MALFORMED_XML', message);
}

/** Computes the scope in effect on `el`: its own `xmlns` declarations and `mc:Ignorable` / `mc:ProcessContent`, layered on `parent`. */
function enterScope(el: XmlElement, parent: MceScope, strictIgnorable: boolean): MceScope {
  let bindings: ReadonlyMap<string, string> = parent.bindings;
  for (const attr of el.attrs) {
    if (attr.prefix !== 'xmlns') continue; // default-namespace declarations need no MCE binding
    if (bindings === parent.bindings) bindings = new Map(parent.bindings);
    (bindings as Map<string, string>).set(attr.localName, canonicalNamespace(attr.value));
  }

  let ignorable = parent.ignorable;
  const ignorableAttr = getAttr(el, MCE_NS, 'Ignorable');
  if (ignorableAttr !== undefined) {
    const next = new Set(parent.ignorable);
    for (const prefix of tokens(ignorableAttr)) {
      const uri = bindings.get(prefix);
      if (uri === undefined) {
        if (strictIgnorable) throw mceError(`mc:Ignorable on <${el.qname}> names unbound prefix "${prefix}"`);
        continue;
      }
      if (uri === MCE_NS) throw mceError(`mc:Ignorable on <${el.qname}> may not name the markup-compatibility namespace`);
      next.add(uri);
    }
    ignorable = next;
  }

  let processContent = parent.processContent;
  const processAttr = getAttr(el, MCE_NS, 'ProcessContent');
  if (processAttr !== undefined) {
    const rules: ProcessRule[] = [...parent.processContent];
    for (const token of tokens(processAttr)) {
      const colon = token.indexOf(':');
      if (colon <= 0 || colon === token.length - 1) continue;
      const uri = bindings.get(token.slice(0, colon));
      if (uri === undefined) continue;
      rules.push({ uri, localName: token.slice(colon + 1) });
    }
    processContent = rules;
  }

  return { bindings, ignorable, processContent };
}

/** An element in an ignorable namespace that this viewer does not understand: it is stripped (or unwrapped). */
function isUnrecognizedIgnorable(el: XmlElement, scope: MceScope, understood: ReadonlySet<string>): boolean {
  return el.ns !== null && scope.ignorable.has(el.ns) && !understood.has(el.ns);
}

function isUnrecognizedIgnorableNs(ns: string | null, scope: MceScope, understood: ReadonlySet<string>): boolean {
  return ns !== null && ns !== NS.xmlns && scope.ignorable.has(ns) && !understood.has(ns);
}

function matchesProcessContent(el: XmlElement, scope: MceScope): boolean {
  return scope.processContent.some((r) => r.uri === el.ns && (r.localName === '*' || r.localName === el.localName));
}

/** Throws when an `mc:MustUnderstand` prefix on `el` is unbound or names a namespace the viewer does not implement. */
function checkMustUnderstand(el: XmlElement, scope: MceScope, understood: ReadonlySet<string>): void {
  const mustUnderstand = getAttr(el, MCE_NS, 'MustUnderstand');
  if (mustUnderstand === undefined) return;
  for (const prefix of tokens(mustUnderstand)) {
    const uri = scope.bindings.get(prefix);
    if (uri === undefined || !understood.has(uri)) {
      throw mceError(`<${el.qname}> requires understanding of "${prefix}" (mc:MustUnderstand) but the namespace is not supported`);
    }
  }
}

/** An `mc:Choice` is selectable when every prefix in its `Requires` list binds to an understood namespace. */
function choiceSatisfied(choice: XmlElement, scope: MceScope, understood: ReadonlySet<string>, strictIgnorable: boolean): boolean {
  const requires = getAttr(choice, null, 'Requires');
  if (requires === undefined) return false;
  const prefixes = tokens(requires);
  if (prefixes.length === 0) return false;
  const choiceScope = enterScope(choice, scope, strictIgnorable);
  return prefixes.every((prefix) => {
    const uri = choiceScope.bindings.get(prefix);
    return uri !== undefined && understood.has(uri);
  });
}

/**
 * Resolves an `mc:AlternateContent` element: the first `mc:Choice` whose `Requires` is satisfied wins, otherwise the
 * first `mc:Fallback`. Sibling branches are never merged; their `mc:MustUnderstand` attributes are exempt.
 */
function selectAlternate(ac: XmlElement, scope: MceScope, understood: ReadonlySet<string>, strictIgnorable: boolean): XmlNode[] {
  let chosen: XmlElement | undefined;
  let fallback: XmlElement | undefined;
  for (const child of ac.children) {
    if (child.type !== 'element' || child.ns !== MCE_NS) continue;
    if (child.localName === 'Choice') {
      if (chosen === undefined && choiceSatisfied(child, scope, understood, strictIgnorable)) chosen = child;
    } else if (child.localName === 'Fallback' && fallback === undefined) {
      fallback = child;
    }
  }
  const branch = chosen ?? fallback;
  if (branch === undefined) return [];
  const branchScope = enterScope(branch, scope, strictIgnorable);
  checkMustUnderstand(branch, branchScope, understood);
  return branch.children.flatMap((child) => transformNode(child, branchScope, understood, strictIgnorable));
}

/** Transforms one node into zero or more output nodes (zero: pruned; several: unwrapped or spliced branch content). */
function transformNode(node: XmlNode, parent: MceScope, understood: ReadonlySet<string>, strictIgnorable: boolean): XmlNode[] {
  if (node.type === 'text') return [node];
  if (node.ns === MCE_NS && node.localName === 'AlternateContent') {
    return selectAlternate(node, enterScope(node, parent, strictIgnorable), understood, strictIgnorable);
  }
  const scope = enterScope(node, parent, strictIgnorable);
  if (isApplicationDefinedExtensionList(node)) return [keepExtensionList(node)];
  if (isUnrecognizedIgnorable(node, scope, understood)) {
    if (!matchesProcessContent(node, scope)) return [];
    // ProcessContent unwraps the element: its attributes are dropped and its children are processed inline.
    return node.children.flatMap((child) => transformNode(child, scope, understood, strictIgnorable));
  }
  return [keepElement(node, scope, understood, strictIgnorable)];
}

/**
 * `extLst` (`a:extLst`, `p:extLst`, `x:extLst`, ...) holds application-defined extension elements (ECMA-376 Part 3 §8):
 * MCE processing is suspended inside them. Their `ext` children are consumed only by applications that support the
 * `@uri`, so unknown content is passed through verbatim (no `mc:MustUnderstand` errors, no unwrapping or stripping).
 */
function isApplicationDefinedExtensionList(el: XmlElement): boolean {
  return el.localName === 'extLst' && el.ns !== null && el.ns !== MCE_NS;
}

function keepExtensionList(el: XmlElement): XmlElement {
  return stripExtensionText(el);
}

/**
 * Structure is preserved (consumers locate known `@uri` payloads by element name), but character data inside an
 * extension block is dropped so unknown extension content can never leak into extracted document text.
 */
function stripExtensionText(el: XmlElement): XmlElement {
  const children: XmlNode[] = [];
  for (const child of el.children) {
    if (child.type === 'element') children.push(stripExtensionText(child));
  }
  return { type: 'element', ns: el.ns, localName: el.localName, prefix: el.prefix, qname: el.qname, attrs: el.attrs, children };
}

/** Rebuilds a retained element: validates `mc:MustUnderstand`, strips unrecognized ignorable attributes, recurses into children. */
function keepElement(el: XmlElement, scope: MceScope, understood: ReadonlySet<string>, strictIgnorable: boolean): XmlElement {
  checkMustUnderstand(el, scope, understood);
  const attrs = el.attrs.filter((attr) => !isUnrecognizedIgnorableNs(attr.ns, scope, understood));
  const children = el.children.flatMap((child) => transformNode(child, scope, understood, strictIgnorable));
  return {
    type: 'element',
    ns: el.ns,
    localName: el.localName,
    prefix: el.prefix,
    qname: el.qname,
    attrs,
    children,
  };
}

/**
 * Applies Markup Compatibility processing to a parsed XML part and returns the normalized tree.
 *
 * - Tracks `xmlns` bindings and `mc:Ignorable`, inherited downward and resolved to namespace URIs.
 * - Resolves each `mc:AlternateContent` to its first satisfied `mc:Choice`, else its `mc:Fallback`.
 * - Throws `DocumentParseError` (`MALFORMED_XML`) when a `mc:MustUnderstand` prefix on a selected branch resolves to a
 *   namespace outside `understoodUris`. Unselected branches are never checked.
 * - Unwraps `mc:ProcessContent` matches (QName or `prefix:*`) and strips other unrecognized ignorable elements and attributes.
 * - Ignores `mc:PreserveElements` / `mc:PreserveAttributes`, which only guide round-trip editors.
 *
 * The input is not mutated. Callers that need the original element structure should keep using the input.
 */
export function preprocessMce(root: XmlElement, options: MceOptions = {}): XmlElement {
  const understood = options.understoodUris ?? UNDERSTOOD_EXTENSION_NAMESPACES;
  const strictIgnorable = options.strictIgnorable ?? true;
  return keepElement(root, enterScope(root, EMPTY_SCOPE, strictIgnorable), understood, strictIgnorable);
}
