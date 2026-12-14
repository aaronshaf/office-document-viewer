import fc from 'fast-check';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import { DocumentParseError } from '../../src/errors.js';
import {
  canonicalNamespace,
  childElements,
  decodeXmlEntities,
  findDescendant,
  firstChild,
  getAttr,
  getAttrLocal,
  parseXml,
  textContent,
  type XmlElement,
  type XmlNode,
} from '../../src/xml/parser.js';

// ---------------------------------------------------------------------------------------------
// Shared vocabulary
//
// Expectations are written from the XML 1.0 / Namespaces in XML 1.0 rules and from the documented
// contract of the module (ISO Strict -> Transitional canonicalisation, five predefined entities only,
// depth limit 256), never from the production branches. Offsets in diagnostics are character indexes
// into the input (after a leading BOM is dropped) at which the parser gave up.
// ---------------------------------------------------------------------------------------------

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const MAX_DEPTH = 256;

/** ISO/IEC 29500 Strict URI -> ECMA-376 Transitional URI (ECMA-376 Part 4 / ISO 29500-4 Annex). */
const STRICT_PAIRS: ReadonlyArray<readonly [strict: string, transitional: string]> = [
  ['http://purl.oclc.org/ooxml/wordprocessingml/main', 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'],
  ['http://purl.oclc.org/ooxml/officeDocument/relationships', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'],
  ['http://purl.oclc.org/ooxml/drawingml/main', 'http://schemas.openxmlformats.org/drawingml/2006/main'],
  ['http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing', 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'],
  ['http://purl.oclc.org/ooxml/drawingml/chart', 'http://schemas.openxmlformats.org/drawingml/2006/chart'],
  ['http://purl.oclc.org/ooxml/drawingml/diagram', 'http://schemas.openxmlformats.org/drawingml/2006/diagram'],
  ['http://purl.oclc.org/ooxml/drawingml/picture', 'http://schemas.openxmlformats.org/drawingml/2006/picture'],
  ['http://purl.oclc.org/ooxml/officeDocument/math', 'http://schemas.openxmlformats.org/officeDocument/2006/math'],
  ['http://purl.oclc.org/ooxml/presentationml/main', 'http://schemas.openxmlformats.org/presentationml/2006/main'],
  ['http://purl.oclc.org/ooxml/spreadsheetml/main', 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'],
];

function modelCanonical(uri: string): string {
  for (const [strict, transitional] of STRICT_PAIRS) if (uri === strict) return transitional;
  return uri;
}

/** A plain, order-stable rendering of the parser's tree, written without reference to the production types. */
interface PlainAttr {
  readonly ns: string | null;
  readonly local: string;
  readonly prefix: string;
  readonly qname: string;
  readonly value: string;
}
interface PlainEl {
  readonly ns: string | null;
  readonly local: string;
  readonly prefix: string;
  readonly qname: string;
  readonly attrs: readonly PlainAttr[];
  readonly children: ReadonlyArray<PlainEl | string>;
}

function plainOf(el: XmlElement): PlainEl {
  return {
    ns: el.ns,
    local: el.localName,
    prefix: el.prefix,
    qname: el.qname,
    attrs: el.attrs.map((a) => ({ ns: a.ns, local: a.localName, prefix: a.prefix, qname: a.qname, value: a.value })),
    children: el.children.map((c: XmlNode) => (c.type === 'text' ? c.text : plainOf(c))),
  };
}

const splitName = (qname: string): [string, string] => {
  const i = qname.indexOf(':');
  return i < 0 ? ['', qname] : [qname.slice(0, i), qname.slice(i + 1)];
};

type AttrSpec = readonly [qname: string, ns: string | null, value: string];

/** Expected element: `E('p:a', 'urn:x', [['id', null, '1']], 'text', E(...))`. */
function E(qname: string, ns: string | null, attrs: readonly AttrSpec[] = [], ...children: ReadonlyArray<PlainEl | string>): PlainEl {
  const [prefix, local] = splitName(qname);
  return {
    ns,
    local,
    prefix,
    qname,
    attrs: attrs.map(([q, n, value]) => {
      const [p, l] = splitName(q);
      return { ns: n, local: l, prefix: p, qname: q, value };
    }),
    children,
  };
}

/** What an attempt produced: a tree, a string, or the typed error (code, message, part) it threw. */
type Outcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly part: string | null };

function attempt(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    if (error instanceof DocumentParseError) {
      return { ok: false, code: error.code, message: error.message, part: error.part ?? null };
    }
    return { ok: false, code: `RAW:${error instanceof Error ? error.name : typeof error}`, message: String(error), part: null };
  }
}

const returned = (value: unknown): Outcome => ({ ok: true, value });
const malformed = (message: string, part: string | null = null): Outcome => ({ ok: false, code: 'MALFORMED_XML', message, part });

function outcomeOf(observations: ReadonlyArray<Observation>, checkpoint: string): unknown {
  return observations.find((o) => o.checkpoint === checkpoint)?.value;
}

// ---------------------------------------------------------------------------------------------
// 1. decodeXmlEntities: named cases
// ---------------------------------------------------------------------------------------------

interface DecodeCase {
  readonly input: string;
  readonly expected: string;
}

const FFFD = '�';
const DECODE_CASES: readonly DecodeCase[] = [
  { input: '', expected: '' },
  { input: 'plain text', expected: 'plain text' },
  { input: '&amp;', expected: '&' },
  { input: '&lt;', expected: '<' },
  { input: '&gt;', expected: '>' },
  { input: '&quot;', expected: '"' },
  { input: '&apos;', expected: "'" },
  { input: 'a&amp;b&lt;c&gt;d&quot;e&apos;f', expected: 'a&b<c>d"e\'f' },
  { input: '&amp;&amp;', expected: '&&' },
  // No double decoding: the result of one reference is never rescanned.
  { input: '&amp;lt;', expected: '&lt;' },
  { input: '&amp;#65;', expected: '&#65;' },
  { input: '&#38;lt;', expected: '&lt;' },
  // Decimal and hexadecimal character references.
  { input: '&#65;', expected: 'A' },
  { input: '&#x41;', expected: 'A' },
  { input: '&#x4a;', expected: 'J' },
  { input: '&#x4A;', expected: 'J' },
  { input: '&#0065;', expected: 'A' },
  { input: '&#x0041;', expected: 'A' },
  { input: '&#120;', expected: 'x' },
  { input: '&#x78;', expected: 'x' },
  { input: '&#xe9;', expected: 'é' },
  { input: '&#xE9;', expected: 'é' },
  { input: '&#233;', expected: 'é' },
  { input: '&#1;', expected: '\u0001' },
  { input: '&#x1;', expected: '\u0001' },
  { input: '&#9;&#10;&#13;', expected: '\t\n\r' },
  { input: '&#65;&#x42;&#67;', expected: 'ABC' },
  { input: 'x&#65;y', expected: 'xAy' },
  // Astral code points become surrogate pairs.
  { input: '&#128512;', expected: '\u{1F600}' },
  { input: '&#x1F600;', expected: '\u{1F600}' },
  { input: '&#x1f600;', expected: '\u{1F600}' },
  { input: '&#x10000;', expected: '\u{10000}' },
  { input: '&#65536;', expected: '\u{10000}' },
  { input: '&#x10FFFF;', expected: '\u{10FFFF}' },
  { input: '&#1114111;', expected: '\u{10FFFF}' },
  // BMP boundaries around the surrogate block and the top of the BMP.
  { input: '&#xD7FF;', expected: '퟿' },
  { input: '&#55295;', expected: '퟿' },
  { input: '&#xE000;', expected: '' },
  { input: '&#57344;', expected: '' },
  { input: '&#xFFFF;', expected: '￿' },
  { input: '&#65535;', expected: '￿' },
  // Invalid numeric references become U+FFFD: zero, surrogates, out of range, absurdly long.
  { input: '&#0;', expected: FFFD },
  { input: '&#x0;', expected: FFFD },
  { input: '&#00;', expected: FFFD },
  { input: '&#xD800;', expected: FFFD },
  { input: '&#55296;', expected: FFFD },
  { input: '&#xDBFF;', expected: FFFD },
  { input: '&#xDC00;', expected: FFFD },
  { input: '&#xDFFF;', expected: FFFD },
  { input: '&#57343;', expected: FFFD },
  { input: '&#x110000;', expected: FFFD },
  { input: '&#1114112;', expected: FFFD },
  { input: '&#x7FFFFFFF;', expected: FFFD },
  { input: '&#99999999999999999999;', expected: FFFD },
  { input: `&#x${'F'.repeat(300)};`, expected: FFFD },
  { input: `&#${'9'.repeat(400)};`, expected: FFFD },
  { input: 'a&#0;b', expected: `a${FFFD}b` },
  // Unknown or malformed references pass through untouched (custom entities are never expanded).
  { input: '&foo;', expected: '&foo;' },
  { input: '&nbsp;', expected: '&nbsp;' },
  { input: '&AMP;', expected: '&AMP;' },
  { input: '&Amp;', expected: '&Amp;' },
  { input: '&LT;', expected: '&LT;' },
  { input: '&a1;', expected: '&a1;' },
  { input: '&1a;', expected: '&1a;' },
  { input: '&;', expected: '&;' },
  { input: '&', expected: '&' },
  { input: '&&', expected: '&&' },
  { input: 'a & b', expected: 'a & b' },
  { input: '&amp', expected: '&amp' },
  { input: '&amp x;', expected: '&amp x;' },
  { input: '&#;', expected: '&#;' },
  { input: '&#x;', expected: '&#x;' },
  { input: '&#X41;', expected: '&#X41;' },
  { input: '&#xZ;', expected: '&#xZ;' },
  { input: '&#12a;', expected: '&#12a;' },
  { input: '&#x1G;', expected: '&#x1G;' },
  { input: '&#-5;', expected: '&#-5;' },
  { input: '&#65', expected: '&#65' },
  { input: '&#x41', expected: '&#x41' },
  { input: '&& &amp;', expected: '&& &' },
  { input: '&unknown;&amp;&unknown;', expected: '&unknown;&&unknown;' },
  { input: 'tail &', expected: 'tail &' },
  { input: '&lt', expected: '&lt' },
];

oracleProperty({
  id: 'xml.entity-decoding-named-cases',
  owns: ['packages/core/src/xml/parser.ts#decodeXmlEntities'],
  law: {
    statement:
      'decodeXmlEntities expands exactly the five predefined entities (amp lt gt quot apos, case-sensitive) and well-formed decimal (&#N;) and hexadecimal (&#xH;, lowercase x, either digit case) character references in one left-to-right pass without rescanning; a reference to U+0000, a surrogate, a value above U+10FFFF or a non-finite value becomes U+FFFD; unknown names and malformed or unterminated references (including &#X41;) are left byte for byte.',
    authority: 'XML 1.0 (Fifth Edition) §4.1 character and entity references, §4.6 predefined entities, §2.2 Char production; core/src/xml/parser.ts contract (no custom entity expansion)',
    limits: 'A fixed corpus of boundary inputs; breadth over mixed content is the job of xml.entity-decoding-generated.',
  },
  histories: DECODE_CASES,
  work: { ratio: 1 },
  model(plan: DecodeCase) {
    return plan.expected;
  },
  driver(plan: DecodeCase, observe) {
    observe('decoded', attempt(() => decodeXmlEntities(plan.input)));
  },
  check(_plan: DecodeCase, observations: ReadonlyArray<Observation>, expected): Verdict {
    return differs('decoded', 'decodeXmlEntities result', outcomeOf(observations, 'decoded'), returned(expected)) ?? pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 2. decodeXmlEntities: generated mixed content
// ---------------------------------------------------------------------------------------------

type Piece =
  | { readonly kind: 'lit'; readonly text: string }
  | { readonly kind: 'named'; readonly ch: '&' | '<' | '>' | '"' | "'" }
  | { readonly kind: 'dec'; readonly cp: number; readonly pad: number }
  | { readonly kind: 'hex'; readonly cp: number; readonly upper: boolean; readonly pad: number }
  | { readonly kind: 'bad'; readonly ref: string }
  | { readonly kind: 'unknown'; readonly ref: string };

const NAME_OF: Readonly<Record<string, string>> = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' };

const arbCodePoint = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 1, max: 0xd7ff }) },
  { weight: 2, arbitrary: fc.integer({ min: 0xe000, max: 0xffff }) },
  { weight: 2, arbitrary: fc.integer({ min: 0x10000, max: 0x10ffff }) },
  { weight: 1, arbitrary: fc.constantFrom(1, 0xd7ff, 0xe000, 0xffff, 0x10000, 0x10ffff, 0x26, 0x3c, 0x41) },
);

const arbPiece: fc.Arbitrary<Piece> = fc.oneof(
  { weight: 3, arbitrary: fc.stringMatching(/^[A-Za-z0-9 .,;:!?#\-_\né中]{0,6}$/).map((text): Piece => ({ kind: 'lit', text })) },
  { weight: 3, arbitrary: fc.constantFrom<'&' | '<' | '>' | '"' | "'">('&', '<', '>', '"', "'").map((ch): Piece => ({ kind: 'named', ch })) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('dec' as const), cp: arbCodePoint, pad: fc.integer({ min: 0, max: 3 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('hex' as const), cp: arbCodePoint, upper: fc.boolean(), pad: fc.integer({ min: 0, max: 3 }) }) },
  { weight: 2, arbitrary: fc.constantFrom('&#0;', '&#x0;', '&#xD800;', '&#xDFFF;', '&#55296;', '&#1114112;', '&#x110000;').map((ref): Piece => ({ kind: 'bad', ref })) },
  {
    weight: 2,
    arbitrary: fc.constantFrom('&foo;', '&AMP;', '&nbsp;', '&Lt;', '& ', '&#;', '&#x;', '&#X41;', '&#xZ;', '&;', '&1;', '&amp ;').map((ref): Piece => ({ kind: 'unknown', ref })),
  },
);

function encodePiece(p: Piece): string {
  switch (p.kind) {
    case 'lit':
      return p.text;
    case 'named':
      return `&${NAME_OF[p.ch]};`;
    case 'dec':
      return `&#${'0'.repeat(p.pad)}${p.cp};`;
    case 'hex': {
      const digits = p.cp.toString(16);
      return `&#x${'0'.repeat(p.pad)}${p.upper ? digits.toUpperCase() : digits};`;
    }
    case 'bad':
    case 'unknown':
      return p.ref;
  }
}

function decodedPiece(p: Piece): string {
  switch (p.kind) {
    case 'lit':
      return p.text;
    case 'named':
      return p.ch;
    case 'dec':
    case 'hex':
      return String.fromCodePoint(p.cp);
    case 'bad':
      return FFFD;
    case 'unknown':
      return p.ref;
  }
}

oracleProperty({
  id: 'xml.entity-decoding-generated',
  owns: ['packages/core/src/xml/parser.ts#decodeXmlEntities'],
  law: {
    statement:
      'Decoding a concatenation of literal text, predefined-entity references, valid decimal and hexadecimal references (any leading zeros, either hex digit case), invalid numeric references and unknown or malformed references yields the concatenation of each piece decoded on its own: the character, U+FFFD, or the piece unchanged.',
    authority: 'XML 1.0 (Fifth Edition) §4.1, §4.6; core/src/xml/parser.ts contract',
    limits: 'Literal text avoids bare ampersands; unknown pieces are self-delimiting so neighbouring pieces cannot complete them into a valid reference.',
  },
  histories: { arbitrary: fc.array(arbPiece, { minLength: 0, maxLength: 8 }), runs: 400, fixedSeeds: [5, 99, 2026] },
  work: { ratio: 1 },
  model(plan: readonly Piece[]) {
    return plan.map(decodedPiece).join('');
  },
  driver(plan: readonly Piece[], observe) {
    observe('decoded', attempt(() => decodeXmlEntities(plan.map(encodePiece).join(''))));
  },
  check(_plan: readonly Piece[], observations: ReadonlyArray<Observation>, expected): Verdict {
    return differs('decoded', 'decodeXmlEntities on mixed content', outcomeOf(observations, 'decoded'), returned(expected)) ?? pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 3. canonicalNamespace / STRICT_NAMESPACE_MAP
// ---------------------------------------------------------------------------------------------

const TRANSITIONAL_URIS = STRICT_PAIRS.map(([, t]) => t);
const PASSTHROUGH_URIS: readonly string[] = [
  '',
  'urn:example',
  'http://www.w3.org/XML/1998/namespace',
  'http://purl.oclc.org/ooxml/unknown/thing',
  'http://purl.oclc.org/ooxml/wordprocessingml/main/',
  'http://purl.oclc.org/ooxml/wordprocessingml/main ',
  'HTTP://PURL.OCLC.ORG/OOXML/WORDPROCESSINGML/MAIN',
  'https://purl.oclc.org/ooxml/wordprocessingml/main',
  'http://purl.oclc.org/ooxml/',
  'http://schemas.microsoft.com/office/word/2010/wordml',
  'http://schemas.openxmlformats.org/markup-compatibility/2006',
  ...TRANSITIONAL_URIS,
];

const CANON_CASES: ReadonlyArray<{ readonly uri: string; readonly expected: string }> = [
  ...STRICT_PAIRS.map(([strict, transitional]) => ({ uri: strict, expected: transitional })),
  ...PASSTHROUGH_URIS.map((uri) => ({ uri, expected: uri })),
];

oracleProperty({
  id: 'xml.canonical-namespace',
  owns: [
    'packages/core/src/xml/parser.ts#canonicalNamespace',
    'packages/core/src/xml/parser.ts#canonicalNs',
  ],
  law: {
    statement:
      'canonicalNamespace maps each of the ten ISO/IEC 29500 Strict namespace URIs (wordprocessingml, officeDocument relationships and math, drawingml main/wordprocessingDrawing/chart/diagram/picture, presentationml, spreadsheetml) to its ECMA-376 Transitional URI by exact string match, and returns every other URI (Transitional, vendor, near-miss spellings, empty) unchanged.',
    authority: 'ISO/IEC 29500-4 (Transitional Migration Features) namespace table; ECMA-376 Part 1 namespaces; core/src/xml/parser.ts contract',
    limits: 'Exact-match semantics: case, trailing slash and scheme variants are deliberately not folded.',
  },
  histories: CANON_CASES,
  work: { ratio: 1 },
  model(plan: { readonly uri: string; readonly expected: string }) {
    return plan.expected;
  },
  driver(plan: { readonly uri: string; readonly expected: string }, observe) {
    observe('canonical', attempt(() => canonicalNamespace(plan.uri)));
  },
  check(_plan, observations: ReadonlyArray<Observation>, expected): Verdict {
    return differs('canonical', 'canonicalNamespace result', outcomeOf(observations, 'canonical'), returned(expected)) ?? pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 4. parseXml: well-formed documents
// ---------------------------------------------------------------------------------------------

interface ParseCase {
  readonly label: string;
  readonly input: string;
  readonly part?: string;
  readonly expected: Outcome;
}

const ok = (label: string, input: string, tree: PlainEl): ParseCase => ({ label, input, expected: returned(tree) });
const bad = (label: string, input: string, message: string, part?: string): ParseCase => ({
  label,
  input,
  ...(part === undefined ? {} : { part }),
  expected: malformed(message, part ?? null),
});

/** n nested <a> elements, optionally ending in a self-closing leaf instead of an empty pair. */
function nested(depth: number): { readonly xml: string; readonly tree: PlainEl } {
  let tree = E('a', null);
  for (let i = 1; i < depth; i++) tree = E('a', null, [], tree);
  return { xml: '<a>'.repeat(depth - 1) + '<a/>' + '</a>'.repeat(depth - 1), tree };
}
const DEEP_OK = nested(MAX_DEPTH);

const WML_S = STRICT_PAIRS[0]![0];
const WML_T = STRICT_PAIRS[0]![1];

const strictCases: ParseCase[] = STRICT_PAIRS.flatMap(([strict, transitional], i) => [
  ok(
    `strict element and prefixed attribute #${i}`,
    `<s:a xmlns:s="${strict}" s:x="1"><s:b/></s:a>`,
    E('s:a', transitional, [['xmlns:s', XMLNS_NS, strict], ['s:x', transitional, '1']], E('s:b', transitional)),
  ),
  ok(`strict default namespace #${i}`, `<a xmlns="${strict}" x="1"/>`, E('a', transitional, [['xmlns', XMLNS_NS, strict], ['x', null, '1']])),
]);

const PARSE_OK_CASES: readonly ParseCase[] = [
  ok('self-closing root', '<a/>', E('a', null)),
  ok('empty pair', '<a></a>', E('a', null)),
  ok('text child', '<a>hi</a>', E('a', null, [], 'hi')),
  ok('UTF-8 BOM is dropped', '﻿<a/>', E('a', null)),
  ok('BOM then declaration', '﻿<?xml version="1.0" encoding="UTF-8"?><a/>', E('a', null)),
  ok('XML declaration and newline', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<a/>', E('a', null)),
  ok('processing instructions around and inside the root', '<?x y?><a><?pi data?>t<?pi2?></a><?z?>', E('a', null, [], 't')),
  ok('PI containing markup characters', '<a><?pi <b> & "q" ?>t</a>', E('a', null, [], 't')),
  ok('comments around and inside the root', '<!-- c --><a><!-- <b/> -->x<!--y--></a><!--z-->', E('a', null, [], 'x')),
  ok('empty comment', '<a><!---->x</a>', E('a', null, [], 'x')),
  ok('comment with dashes and markup', '<a><!-- a - b <c> & --></a>', E('a', null)),
  ok('text merges across a comment', '<a>x<!--c-->y</a>', E('a', null, [], 'xy')),
  ok('text merges across a PI', '<a>x<?p?>y</a>', E('a', null, [], 'xy')),
  ok('text does not merge across an element', '<a>x<b/>y</a>', E('a', null, [], 'x', E('b', null), 'y')),
  ok('CDATA is literal text', '<a><![CDATA[<b>&amp;]]></a>', E('a', null, [], '<b>&amp;')),
  ok('empty CDATA adds nothing', '<a><![CDATA[]]></a>', E('a', null)),
  ok('empty CDATA between texts', '<a>x<![CDATA[]]>y</a>', E('a', null, [], 'xy')),
  ok('CDATA merges with surrounding text', '<a>x<![CDATA[y]]>z&amp;</a>', E('a', null, [], 'xyz&')),
  ok('CDATA containing ]] and ]', '<a><![CDATA[a]]b]c]]></a>', E('a', null, [], 'a]]b]c')),
  ok('two CDATA sections', '<a><![CDATA[1]]><![CDATA[2]]></a>', E('a', null, [], '12')),
  ok('CDATA line endings are normalised', '<a><![CDATA[x\r\ny\rz]]></a>', E('a', null, [], 'x\ny\nz')),
  ok('DOCTYPE without subset is skipped', '<!DOCTYPE a><a/>', E('a', null)),
  ok('DOCTYPE with nothing after the keyword', '<!DOCTYPE><a/>', E('a', null)),
  ok('DOCTYPE with external id', '<!DOCTYPE a SYSTEM "a.dtd"><a/>', E('a', null)),
  ok('DOCTYPE external id containing >', '<!DOCTYPE a SYSTEM "x>y"><a/>', E('a', null)),
  ok('DOCTYPE external id containing > in single quotes', "<!DOCTYPE a SYSTEM 'x>y'><a/>", E('a', null)),
  ok('DOCTYPE with internal subset', '<!DOCTYPE a [<!ELEMENT a (#PCDATA)>]><a>t</a>', E('a', null, [], 't')),
  ok('DOCTYPE entity is declared but never expanded', '<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>', E('a', null, [], '&x;')),
  ok('DOCTYPE entity value containing > is skipped', '<!DOCTYPE a [<!ENTITY x "a>b">]><a/>', E('a', null)),
  ok('DOCTYPE entity value containing ] is skipped', '<!DOCTYPE a [<!ENTITY x "]">]><a/>', E('a', null)),
  ok('DOCTYPE entity value containing ] in single quotes', "<!DOCTYPE a [<!ENTITY x ']'>]><a/>", E('a', null)),
  ok('DOCTYPE entity value containing [ in quotes', '<!DOCTYPE a [<!ENTITY x "[">]><a/>', E('a', null)),
  ok('DOCTYPE with nested brackets', '<!DOCTYPE a [<![IGNORE[x>y]]>]><a/>', E('a', null)),
  ok('billion laughs stays inert', '<!DOCTYPE l [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;&a;">]><l>&b;</l>', E('l', null, [], '&b;')),
  ok('whitespace around the root', '\n\t <a/> \r\n', E('a', null)),
  ok('whitespace-only text is preserved', '<a>  <b/> \n </a>', E('a', null, [], '  ', E('b', null), ' \n ')),
  ok('single space text is preserved', '<a> </a>', E('a', null, [], ' ')),
  ok('mixed content keeps document order', '<a>1<b>2</b>3<c/>4</a>', E('a', null, [], '1', E('b', null, [], '2'), '3', E('c', null), '4')),
  ok('CRLF becomes LF', '<a>x\r\ny</a>', E('a', null, [], 'x\ny')),
  ok('lone CR becomes LF', '<a>x\ry</a>', E('a', null, [], 'x\ny')),
  ok('CR CR LF becomes two LF', '<a>x\r\r\ny</a>', E('a', null, [], 'x\n\ny')),
  ok('LF is untouched', '<a>x\ny\n</a>', E('a', null, [], 'x\ny\n')),
  ok('text without CR is untouched', '<a>\t x   y\t</a>', E('a', null, [], '\t x   y\t')),
  ok('text entities are decoded', '<a>&lt;&amp;&#65;&#x42;&unknown;</a>', E('a', null, [], '<&AB&unknown;')),
  ok('decoded markup in text is not parsed', '<a>&lt;b/&gt;</a>', E('a', null, [], '<b/>')),
  ok('non-ASCII text', '<a>é中\u{1F600}</a>', E('a', null, [], 'é中\u{1F600}')),
  ok('closing tag may have trailing whitespace', '<a></a  >', E('a', null)),
  ok('closing tag may have a newline before >', '<a></a\n>', E('a', null)),
  ok('prefixed closing tag', '<p:a xmlns:p="u"></p:a>', E('p:a', 'u', [['xmlns:p', XMLNS_NS, 'u']])),
  ok('name characters', '<a.b-c_d1/>', E('a.b-c_d1', null)),
  // Attributes.
  ok('double-quoted attribute', '<a b="1"/>', E('a', null, [['b', null, '1']])),
  ok('single-quoted attribute', "<a b='1'/>", E('a', null, [['b', null, '1']])),
  ok('empty attribute value', '<a b=""/>', E('a', null, [['b', null, '']])),
  ok('quotes inside the other quote', `<a b="it's" c='say "hi"'/>`, E('a', null, [['b', null, "it's"], ['c', null, 'say "hi"']])),
  ok('attribute value containing > and /', '<a b="x>y/z"/>', E('a', null, [['b', null, 'x>y/z']])),
  ok('attribute value entities', '<a b="&lt;&amp;&#65;&quot;&apos;&bogus;"/>', E('a', null, [['b', null, '<&A"\'&bogus;']])),
  ok('whitespace around =', '<a b = "1" c\t=\n\'2\' />', E('a', null, [['b', null, '1'], ['c', null, '2']])),
  ok('no space between attributes', '<a b="1"c="2"/>', E('a', null, [['b', null, '1'], ['c', null, '2']])),
  ok('all whitespace kinds between attributes', '<a\tb="1"\nc="2"\rd="3" />', E('a', null, [['b', null, '1'], ['c', null, '2'], ['d', null, '3']])),
  ok('attribute order is preserved', '<a z="1" a="2" m="3"/>', E('a', null, [['z', null, '1'], ['a', null, '2'], ['m', null, '3']])),
  ok('same local name, different prefixes', '<a xmlns:p="u" x="1" p:x="2"/>', E('a', null, [['xmlns:p', XMLNS_NS, 'u'], ['x', null, '1'], ['p:x', 'u', '2']])),
  ok('attribute value keeps whitespace and newlines', '<a b=" x\ny\t"/>', E('a', null, [['b', null, ' x\ny\t']])),
  ok('attribute values are not line-ending normalised', '<a b="x\r\ny"/>', E('a', null, [['b', null, 'x\r\ny']])),
  ok('self-closing with space', '<a />', E('a', null)),
  ok('self-closing child', '<a><b/></a>', E('a', null, [], E('b', null))),
  ok('sibling order', '<a><b/><c/><b/></a>', E('a', null, [], E('b', null), E('c', null), E('b', null))),
  // Namespaces.
  ok('default namespace applies to descendants', '<a xmlns="u"><b><c/></b></a>', E('a', 'u', [['xmlns', XMLNS_NS, 'u']], E('b', 'u', [], E('c', 'u')))),
  ok('default namespace does not apply to attributes', '<a xmlns="u" x="1"/>', E('a', 'u', [['xmlns', XMLNS_NS, 'u'], ['x', null, '1']])),
  ok(
    'prefixed namespace',
    '<p:a xmlns:p="u"><p:b p:x="1" y="2"/><c/></p:a>',
    E('p:a', 'u', [['xmlns:p', XMLNS_NS, 'u']], E('p:b', 'u', [['p:x', 'u', '1'], ['y', null, '2']]), E('c', null)),
  ),
  ok('xmlns:p attribute is itself in the xmlns namespace', '<a xmlns:p="u"/>', E('a', null, [['xmlns:p', XMLNS_NS, 'u']])),
  ok('bare xmlns attribute is in the xmlns namespace', '<a xmlns="u"/>', E('a', 'u', [['xmlns', XMLNS_NS, 'u']])),
  ok(
    'xml prefix is predeclared',
    '<a xml:lang="en" xml:space="preserve"><xml:b/></a>',
    E('a', null, [['xml:lang', XML_NS, 'en'], ['xml:space', XML_NS, 'preserve']], E('xml:b', XML_NS)),
  ),
  ok('unbound element prefix has no namespace', '<p:a/>', E('p:a', null)),
  ok('unbound attribute prefix has no namespace', '<a p:x="1"/>', E('a', null, [['p:x', null, '1']])),
  ok('prefix declared after use on the same element', '<p:a p:x="1" xmlns:p="u"/>', E('p:a', 'u', [['p:x', 'u', '1'], ['xmlns:p', XMLNS_NS, 'u']])),
  ok('declaration is scoped to the declaring element', '<a><b xmlns:p="u"><p:c/></b><p:d/></a>', E('a', null, [], E('b', null, [['xmlns:p', XMLNS_NS, 'u']], E('p:c', 'u')), E('p:d', null))),
  ok('default declaration is scoped to the declaring element', '<a><b xmlns="u"><c/></b><d/></a>', E('a', null, [], E('b', 'u', [['xmlns', XMLNS_NS, 'u']], E('c', 'u')), E('d', null))),
  ok(
    'inner declaration shadows and the outer one returns after the close',
    '<a xmlns:p="u1"><b xmlns:p="u2"><p:c/></b><p:d/></a>',
    E('a', null, [['xmlns:p', XMLNS_NS, 'u1']], E('b', null, [['xmlns:p', XMLNS_NS, 'u2']], E('p:c', 'u2')), E('p:d', 'u1')),
  ),
  ok(
    'inner default shadows and the outer one returns after the close',
    '<a xmlns="u1"><b xmlns="u2"><c/></b><d/></a>',
    E('a', 'u1', [['xmlns', XMLNS_NS, 'u1']], E('b', 'u2', [['xmlns', XMLNS_NS, 'u2']], E('c', 'u2')), E('d', 'u1')),
  ),
  ok(
    'a descendant still sees an ancestor declaration it does not shadow',
    '<a xmlns:p="u" xmlns:q="v"><b xmlns:q="w"><c><p:x q:y="1"/></c></b></a>',
    E('a', null, [['xmlns:p', XMLNS_NS, 'u'], ['xmlns:q', XMLNS_NS, 'v']], E('b', null, [['xmlns:q', XMLNS_NS, 'w']], E('c', null, [], E('p:x', 'u', [['q:y', 'w', '1']])))),
  ),
  ok(
    'two prefixes for one namespace',
    '<a xmlns:p="u" xmlns:q="u"><p:b/><q:b/></a>',
    E('a', null, [['xmlns:p', XMLNS_NS, 'u'], ['xmlns:q', XMLNS_NS, 'u']], E('p:b', 'u'), E('q:b', 'u')),
  ),
  ok(
    'prefix and default may name different namespaces',
    '<a xmlns="d" xmlns:p="u"><p:b/><c/></a>',
    E('a', 'd', [['xmlns', XMLNS_NS, 'd'], ['xmlns:p', XMLNS_NS, 'u']], E('p:b', 'u'), E('c', 'd')),
  ),
  ok('prefixes that collide with Object.prototype names stay unbound', '<constructor:a toString:x="1" __proto__:y="2"/>', E('constructor:a', null, [['toString:x', null, '1'], ['__proto__:y', null, '2']])),
  ok('prefixed child of a Strict parent', `<a xmlns="${WML_S}" xmlns:t="${WML_T}"><t:b/><c/></a>`, E('a', WML_T, [['xmlns', XMLNS_NS, WML_S], ['xmlns:t', XMLNS_NS, WML_T]], E('t:b', WML_T), E('c', WML_T))),
  ...strictCases,
  ok(
    'Transitional and unknown namespaces pass through',
    '<a xmlns="http://purl.oclc.org/ooxml/unknown" xmlns:p="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><p:b/></a>',
    E(
      'a',
      'http://purl.oclc.org/ooxml/unknown',
      [['xmlns', XMLNS_NS, 'http://purl.oclc.org/ooxml/unknown'], ['xmlns:p', XMLNS_NS, WML_T]],
      E('p:b', WML_T),
    ),
  ),
  // Depth.
  ok(`depth exactly ${MAX_DEPTH}`, DEEP_OK.xml, DEEP_OK.tree),
  ok(
    'many siblings at depth 1 never accumulate depth',
    `<r>${'<a/>'.repeat(300)}${'<b></b>'.repeat(300)}</r>`,
    E('r', null, [], ...Array.from({ length: 300 }, () => E('a', null)), ...Array.from({ length: 300 }, () => E('b', null))),
  ),
];

const PARSE_ERROR_CASES: readonly ParseCase[] = [
  bad('empty input', '', 'Document has no root element (offset 0)'),
  bad('BOM only', '﻿', 'Document has no root element (offset 0)'),
  bad('whitespace only', '   ', 'Document has no root element (offset 3)'),
  bad('declaration only', '<?xml version="1.0"?>', 'Document has no root element (offset 21)'),
  bad('comment only', '<!-- x -->', 'Document has no root element (offset 10)'),
  bad('error carries the part name', '', 'Document has no root element (offset 0)', 'word/document.xml'),
  bad('unclosed element with part name', '<a>', 'Unclosed element <a> (offset 3)', 'xl/workbook.xml'),
  bad('unclosed root', '<a>', 'Unclosed element <a> (offset 3)'),
  bad('unclosed inner element names the innermost', '<a><b><c/>', 'Unclosed element <b> (offset 10)'),
  bad('unclosed after text', '<a>text', 'Unclosed element <a> (offset 7)'),
  bad('unterminated comment at start', '<!-- x', 'Unterminated comment (offset 0)'),
  bad('unterminated comment inside the root', '<a><!-- x</a>', 'Unterminated comment (offset 3)'),
  bad('comment opener alone', '<a><!--></a>', 'Unterminated comment (offset 3)'),
  bad('comment opener with one more dash', '<a><!---></a>', 'Unterminated comment (offset 3)'),
  bad('unterminated CDATA', '<a><![CDATA[x</a>', 'Unterminated CDATA section (offset 3)'),
  bad('unterminated CDATA outside the root', '<![CDATA[x', 'Unterminated CDATA section (offset 0)'),
  bad('CDATA outside the root (before)', '<![CDATA[x]]><a/>', 'CDATA outside the root element (offset 0)'),
  bad('CDATA outside the root (after)', '<a/><![CDATA[x]]>', 'CDATA outside the root element (offset 4)'),
  bad('ENTITY declaration outside a DOCTYPE', '<!ENTITY x "y"><a/>', 'Unsupported markup declaration (offset 0)'),
  bad('ENTITY declaration inside the root', '<a><!ENTITY x "y"></a>', 'Unsupported markup declaration (offset 3)'),
  bad('lower-case doctype', '<!doctype a><a/>', 'Unsupported markup declaration (offset 0)'),
  bad('ELEMENT declaration outside a DOCTYPE', '<!ELEMENT a ANY><a/>', 'Unsupported markup declaration (offset 0)'),
  bad('bare <!', '<a><!></a>', 'Unsupported markup declaration (offset 3)'),
  bad('unterminated DOCTYPE', '<!DOCTYPE a', 'Unterminated DOCTYPE (offset 0)'),
  bad('unterminated DOCTYPE subset', '<!DOCTYPE a [<!ELEMENT a ANY>', 'Unterminated DOCTYPE (offset 0)'),
  bad('DOCTYPE closed only inside quotes', '<!DOCTYPE a "x>', 'Unterminated DOCTYPE (offset 0)'),
  bad('DOCTYPE closed only inside brackets', '<!DOCTYPE a [>', 'Unterminated DOCTYPE (offset 0)'),
  bad('unterminated processing instruction', '<?xml ', 'Unterminated processing instruction (offset 0)'),
  bad('unterminated PI inside the root', '<a><?p x</a>', 'Unterminated processing instruction (offset 3)'),
  bad('PI closer without a body', '<?>', 'Unterminated processing instruction (offset 0)'),
  bad('unterminated closing tag', '<a></a', 'Unterminated closing tag (offset 3)'),
  bad('closing tag opener only', '<a></', 'Unterminated closing tag (offset 3)'),
  bad('closing tag with no open element', '</a>', 'Unexpected closing tag </a> (offset 0)'),
  bad('closing tag after the root', '<a/></a>', 'Unexpected closing tag </a> (offset 4)'),
  bad('closing tag after a closed root', '<a></a></a>', 'Unexpected closing tag </a> (offset 7)'),
  bad('mismatched closing tag', '<a></b>', 'Mismatched closing tag: expected </a> but found </b> (offset 3)'),
  bad('mismatched nested closing tag', '<a><b></a></b>', 'Mismatched closing tag: expected </b> but found </a> (offset 6)'),
  bad('closing tag with a different prefix', '<p:a xmlns:p="u"></a>', 'Mismatched closing tag: expected </p:a> but found </a> (offset 17)'),
  bad('closing tag with a different case', '<a></A>', 'Mismatched closing tag: expected </a> but found </A> (offset 3)'),
  bad('mismatch reports the trimmed name', '<a></b >', 'Mismatched closing tag: expected </a> but found </b> (offset 3)'),
  bad('second root element', '<a/><b/>', 'Multiple root elements (offset 4)'),
  bad('second root after a closed pair', '<a></a><b/>', 'Multiple root elements (offset 7)'),
  bad('second root after a comment', '<a/><!--c--><b/>', 'Multiple root elements (offset 12)'),
  bad('text after the root', '<a/>x', 'Text content outside the root element (offset 4)'),
  bad('text before the root', 'x<a/>', 'Text content outside the root element (offset 0)'),
  bad('entity text after the root', '<a/>&amp;', 'Text content outside the root element (offset 4)'),
  bad('text between prolog and root', '<?xml version="1.0"?>x<a/>', 'Text content outside the root element (offset 21)'),
  bad('empty tag name', '< a/>', 'Empty tag name (offset 0)'),
  bad('lone <', '<', 'Empty tag name (offset 0)'),
  bad('<> tag', '<a><></a>', 'Empty tag name (offset 3)'),
  bad('</> closing', '<a></></a>', 'Mismatched closing tag: expected </a> but found </> (offset 3)'),
  bad('unterminated opening tag', '<a', 'Unterminated tag <a> (offset 0)'),
  bad('unterminated opening tag with attribute', '<a b="1"', 'Unterminated tag <a> (offset 0)'),
  bad('unterminated opening tag with trailing space', '<a ', 'Unterminated tag <a> (offset 0)'),
  bad('/ not followed by >', '<a /x>', 'Malformed tag <a> (offset 0)'),
  bad('/ then space then >', '<a/ >', 'Malformed tag <a> (offset 0)'),
  bad('/ at the very end', '<a /', 'Malformed tag <a> (offset 0)'),
  bad('attribute with no =', '<a b>', 'Attribute b has no value in <a> (offset 0)'),
  bad('attribute at end of input', '<a b', 'Attribute b has no value in <a> (offset 0)'),
  bad('attribute then self-close', '<a b/>', 'Attribute b has no value in <a> (offset 0)'),
  bad('attribute with only whitespace after', '<a b  >', 'Attribute b has no value in <a> (offset 0)'),
  bad('attribute with = but nothing after', '<a b=', 'Attribute b is not quoted in <a> (offset 0)'),
  bad('unquoted attribute', '<a b=c>', 'Attribute b is not quoted in <a> (offset 0)'),
  bad('unquoted attribute after whitespace', '<a b= c>', 'Attribute b is not quoted in <a> (offset 0)'),
  bad('unquoted numeric attribute', '<a b=1/>', 'Attribute b is not quoted in <a> (offset 0)'),
  bad('unterminated double-quoted value', '<a b="c>', 'Unterminated attribute value in <a> (offset 0)'),
  bad('unterminated single-quoted value', "<a b='c>", 'Unterminated attribute value in <a> (offset 0)'),
  bad('quote opened with the other kind', `<a b="c'>`, 'Unterminated attribute value in <a> (offset 0)'),
  bad('lone quote at end', '<a b="', 'Unterminated attribute value in <a> (offset 0)'),
  bad('attribute with empty name', '<a =x/>', 'Malformed attribute in <a> (offset 0)'),
  bad('attribute with empty name after another', '<a b="1" ="2"/>', 'Malformed attribute in <a> (offset 0)'),
  bad('duplicate attribute', '<a b="1" b="2"/>', 'Duplicate attribute b in <a> (offset 16)'),
  bad('duplicate attribute, non-adjacent', '<a b="1" c="2" b="3">', 'Duplicate attribute b in <a> (offset 21)'),
  bad('duplicate prefixed attribute', '<a p:x="1" p:x="2"/>', 'Duplicate attribute p:x in <a> (offset 20)'),
  bad('duplicate xmlns declaration', '<a xmlns:p="1" xmlns:p="2"/>', 'Duplicate attribute xmlns:p in <a> (offset 28)'),
  bad('duplicate default declaration', '<a xmlns="1" xmlns="2"/>', 'Duplicate attribute xmlns in <a> (offset 24)'),
  bad('duplicate attribute with part', '<a b="1" b="2"/>', 'Duplicate attribute b in <a> (offset 16)', 'ppt/presentation.xml'),
  bad('malformed tag with part', '<a /x>', 'Malformed tag <a> (offset 0)', 'word/styles.xml'),
  bad('depth 257 (open tag)', '<a>'.repeat(MAX_DEPTH) + '<a>' + '</a>'.repeat(MAX_DEPTH + 1), `XML nesting exceeds the maximum depth of ${MAX_DEPTH} (offset ${3 * MAX_DEPTH})`),
  bad('depth 257 (self-closing leaf)', '<a>'.repeat(MAX_DEPTH) + '<a/>' + '</a>'.repeat(MAX_DEPTH), `XML nesting exceeds the maximum depth of ${MAX_DEPTH} (offset ${3 * MAX_DEPTH})`),
  bad('depth 257 with part', '<a>'.repeat(MAX_DEPTH + 1), `XML nesting exceeds the maximum depth of ${MAX_DEPTH} (offset ${3 * MAX_DEPTH})`, 'word/document.xml'),
];

const ALL_PARSE_CASES: readonly ParseCase[] = [...PARSE_OK_CASES, ...PARSE_ERROR_CASES];

function parseDriver(plan: ParseCase): Outcome {
  return attempt(() => plainOf(plan.part === undefined ? parseXml(plan.input) : parseXml(plan.input, plan.part)));
}

oracleProperty({
  id: 'xml.parse-named-cases',
  owns: [
    'packages/core/src/xml/parser.ts#parseXml',
    'packages/core/src/xml/parser.ts#isWs',
    'packages/core/src/xml/parser.ts#splitQName',
    'packages/core/src/xml/parser.ts#canonicalNs',
    'packages/core/src/xml/parser.ts#decodeXmlEntities',
  ],
  law: {
    statement:
      'parseXml returns the namespace-resolved tree of a well-formed document: a leading BOM, the XML declaration, processing instructions, comments and DOCTYPE (with any internal subset, never expanding entities) are skipped; CDATA is literal text; adjacent text and CDATA merge, CR/CRLF become LF in content, and whitespace-only text inside the root is kept; element prefixes resolve through nested, shadowing, popped scopes (xml predeclared, unbound prefixes and unprefixed attributes have no namespace, xmlns attributes live in the xmlns namespace, the default namespace applies to elements only); Strict URIs resolve to Transitional ones. Anything else (empty input, unclosed/mismatched/unexpected tags, unterminated constructs, bare <!ENTITY, text or CDATA outside the root, several roots, bad or duplicate attributes, nesting deeper than 256) throws DocumentParseError MALFORMED_XML with a diagnostic naming the construct and the offset, carrying the part name when one was given.',
    authority: 'XML 1.0 (Fifth Edition) §2 and §3; Namespaces in XML 1.0 (Third Edition) §6; ECMA-376 Part 2 §8.2; ISO/IEC 29500-4 namespace table; core/src/xml/parser.ts contract (depth limit 256, no entity expansion)',
    limits: 'A fixed corpus of constructed documents; breadth over generated trees is the job of xml.parse-generated-trees.',
  },
  histories: ALL_PARSE_CASES,
  work: { ratio: 1 },
  model(plan: ParseCase) {
    return plan.expected;
  },
  driver(plan: ParseCase, observe) {
    observe('parsed', parseDriver(plan));
  },
  check(plan: ParseCase, observations: ReadonlyArray<Observation>): Verdict {
    return differs('parsed', `parseXml: ${plan.label}`, outcomeOf(observations, 'parsed'), plan.expected) ?? pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 5. parseXml: generated trees (round trip through an independent serialiser and scope model)
// ---------------------------------------------------------------------------------------------

const GEN_URIS: readonly string[] = ['urn:u1', 'urn:u2', STRICT_PAIRS[0]![0], STRICT_PAIRS[0]![1], STRICT_PAIRS[2]![0], 'http://example.com/ns'];
const DECL_PREFIXES = ['', 'a', 'b', 'c'] as const;
const USE_PREFIXES = ['', 'a', 'b', 'c', 'xml'] as const;
const EL_LOCALS = ['e', 'f', 'g'] as const;
const AT_LOCALS = ['x', 'y', 'z'] as const;

interface GenAttr {
  readonly prefix: string;
  readonly local: string;
  readonly value: string;
  readonly quote: '"' | "'";
  readonly ws: string;
}
interface GenDecl {
  readonly prefix: string;
  readonly uri: string;
  readonly ws: string;
}
type GenChild =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'cdata'; readonly text: string }
  | { readonly kind: 'comment'; readonly text: string }
  | { readonly kind: 'pi'; readonly text: string }
  | { readonly kind: 'el'; readonly el: GenEl };
interface GenEl {
  readonly prefix: string;
  readonly local: string;
  readonly attrs: readonly GenAttr[];
  readonly decls: readonly GenDecl[];
  readonly declsFirst: boolean;
  readonly children: readonly GenChild[];
  readonly selfClose: boolean;
  readonly closeWs: string;
}
interface GenDoc {
  readonly bom: boolean;
  readonly prolog: ReadonlyArray<'decl' | 'comment' | 'pi' | 'ws' | 'doctype'>;
  readonly epilog: ReadonlyArray<'comment' | 'pi' | 'ws'>;
  readonly root: GenEl;
}

const arbWs = fc.constantFrom(' ', '  ', '\n', '\t', ' \r\n ');
const arbTextPiece = fc.stringMatching(/^[A-Za-z0-9 &<>"'\n\r\té中]{1,8}$/);
const arbAttrValue = fc.stringMatching(/^[A-Za-z0-9 &<>"'\n\té\u{1F600}]{0,6}$/u);
const arbCData = fc.stringMatching(/^[A-Za-z0-9 &<>"'\n\r\]é]{0,6}$/).filter((s) => !s.includes(']]>'));

const arbDecls: fc.Arbitrary<GenDecl[]> = fc.uniqueArray(
  fc.record({ prefix: fc.constantFrom(...DECL_PREFIXES), uri: fc.constantFrom(...GEN_URIS), ws: arbWs }),
  { selector: (d) => d.prefix, maxLength: 3 },
);
const arbAttrs: fc.Arbitrary<GenAttr[]> = fc.uniqueArray(
  fc.record({
    prefix: fc.constantFrom(...USE_PREFIXES),
    local: fc.constantFrom(...AT_LOCALS),
    value: arbAttrValue,
    quote: fc.constantFrom<'"' | "'">('"', "'"),
    ws: arbWs,
  }),
  { selector: (a) => `${a.prefix}:${a.local}`, maxLength: 3 },
);

function arbEl(depth: number): fc.Arbitrary<GenEl> {
  const leafChild: fc.Arbitrary<GenChild> = fc.oneof(
    { weight: 4, arbitrary: arbTextPiece.map((text): GenChild => ({ kind: 'text', text })) },
    { weight: 1, arbitrary: arbCData.map((text): GenChild => ({ kind: 'cdata', text })) },
    { weight: 1, arbitrary: fc.constantFrom('', ' c ', 'a-b <x> & y').map((text): GenChild => ({ kind: 'comment', text })) },
    { weight: 1, arbitrary: fc.constantFrom('t', 't d <x>').map((text): GenChild => ({ kind: 'pi', text })) },
  );
  const child: fc.Arbitrary<GenChild> =
    depth <= 0 ? leafChild : fc.oneof({ weight: 3, arbitrary: leafChild }, { weight: 3, arbitrary: arbEl(depth - 1).map((el): GenChild => ({ kind: 'el', el })) });
  return fc.record({
    prefix: fc.constantFrom(...USE_PREFIXES),
    local: fc.constantFrom(...EL_LOCALS),
    attrs: arbAttrs,
    decls: arbDecls,
    declsFirst: fc.boolean(),
    children: fc.array(child, { maxLength: 4 }),
    selfClose: fc.boolean(),
    closeWs: fc.constantFrom('', '', ' ', '\n'),
  });
}

const arbDoc: fc.Arbitrary<GenDoc> = fc.record({
  bom: fc.boolean(),
  prolog: fc.array(fc.constantFrom<'decl' | 'comment' | 'pi' | 'ws' | 'doctype'>('decl', 'comment', 'pi', 'ws', 'doctype'), { maxLength: 3 }),
  epilog: fc.array(fc.constantFrom<'comment' | 'pi' | 'ws'>('comment', 'pi', 'ws'), { maxLength: 2 }),
  root: arbEl(3),
});

/** Adjacent text children are one raw run in the serialisation, so merge them before serialising and modelling. */
function mergeAdjacentText(children: readonly GenChild[]): GenChild[] {
  const out: GenChild[] = [];
  for (const c of children) {
    const last = out[out.length - 1];
    if (c.kind === 'text' && last?.kind === 'text') out[out.length - 1] = { kind: 'text', text: last.text + c.text };
    else out.push(c);
  }
  return out;
}

const qn = (prefix: string, local: string): string => (prefix === '' ? local : `${prefix}:${local}`);
const escText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s: string, q: string): string => {
  const base = s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return q === '"' ? base.replace(/"/g, '&quot;') : base.replace(/'/g, '&apos;');
};

function serialiseEl(el: GenEl): string {
  const attrText = el.attrs.map((a) => `${a.ws}${qn(a.prefix, a.local)}=${a.quote}${escAttr(a.value, a.quote)}${a.quote}`).join('');
  const declText = el.decls.map((d) => `${d.ws}${d.prefix === '' ? 'xmlns' : `xmlns:${d.prefix}`}="${d.uri}"`).join('');
  const open = `<${qn(el.prefix, el.local)}${el.declsFirst ? declText + attrText : attrText + declText}`;
  const children = mergeAdjacentText(el.children);
  if (children.length === 0 && el.selfClose) return `${open}/>`;
  const body = children
    .map((c) => {
      switch (c.kind) {
        case 'text':
          return escText(c.text);
        case 'cdata':
          return `<![CDATA[${c.text}]]>`;
        case 'comment':
          return `<!--${c.text}-->`;
        case 'pi':
          return `<?${c.text}?>`;
        case 'el':
          return serialiseEl(c.el);
      }
    })
    .join('');
  return `${open}>${body}</${qn(el.prefix, el.local)}${el.closeWs}>`;
}

function serialiseDoc(doc: GenDoc): string {
  const bits: Record<string, string> = {
    decl: '<?xml version="1.0" encoding="UTF-8"?>',
    comment: '<!-- prolog -->',
    pi: '<?target data?>',
    ws: '\n  ',
    doctype: '<!DOCTYPE r [<!ENTITY x "y">]>',
  };
  return `${doc.bom ? '﻿' : ''}${doc.prolog.map((p) => bits[p]).join('')}${serialiseEl(doc.root)}${doc.epilog.map((p) => bits[p]).join('')}`;
}

const normaliseNewlines = (s: string): string => s.replace(/\r\n?/g, '\n');

function modelEl(el: GenEl, parent: ReadonlyMap<string, string>): PlainEl {
  const scope = new Map(parent);
  for (const d of el.decls) scope.set(d.prefix, d.uri);
  const resolve = (prefix: string): string | null => {
    if (prefix === 'xml') return XML_NS;
    const uri = scope.get(prefix);
    return uri === undefined ? null : modelCanonical(uri);
  };
  const declAttrs: PlainAttr[] = el.decls.map((d) => ({
    ns: XMLNS_NS,
    local: d.prefix === '' ? 'xmlns' : d.prefix,
    prefix: d.prefix === '' ? '' : 'xmlns',
    qname: d.prefix === '' ? 'xmlns' : `xmlns:${d.prefix}`,
    value: d.uri,
  }));
  const plainAttrs: PlainAttr[] = el.attrs.map((a) => ({
    ns: a.prefix === '' ? null : resolve(a.prefix),
    local: a.local,
    prefix: a.prefix,
    qname: qn(a.prefix, a.local),
    value: a.value,
  }));
  const children: Array<PlainEl | string> = [];
  const pushText = (t: string): void => {
    if (t === '') return;
    const last = children[children.length - 1];
    if (typeof last === 'string') children[children.length - 1] = last + t;
    else children.push(t);
  };
  for (const c of mergeAdjacentText(el.children)) {
    if (c.kind === 'text' || c.kind === 'cdata') pushText(normaliseNewlines(c.text));
    else if (c.kind === 'el') children.push(modelEl(c.el, scope));
  }
  return {
    ns: resolve(el.prefix),
    local: el.local,
    prefix: el.prefix,
    qname: qn(el.prefix, el.local),
    attrs: el.declsFirst ? [...declAttrs, ...plainAttrs] : [...plainAttrs, ...declAttrs],
    children,
  };
}

oracleProperty({
  id: 'xml.parse-generated-trees',
  owns: [
    'packages/core/src/xml/parser.ts#parseXml',
    'packages/core/src/xml/parser.ts#isWs',
    'packages/core/src/xml/parser.ts#splitQName',
    'packages/core/src/xml/parser.ts#canonicalNs',
    'packages/core/src/xml/parser.ts#decodeXmlEntities',
  ],
  law: {
    statement:
      'For any generated element tree serialised with random prefixes, default and prefixed declarations (before or after the attributes), quote styles, inter-attribute whitespace, CDATA, comments, PIs, entity-escaped text and attribute values, an optional BOM, prolog (declaration, comment, PI, DOCTYPE, whitespace) and epilog, parseXml returns exactly the tree whose names, namespaces (innermost binding wins, xml predeclared, unbound and unprefixed-attribute namespaces are null, Strict URIs canonicalised), attribute order and values, and merged and newline-normalised text the generator constructed.',
    authority: 'XML 1.0 (Fifth Edition) §2-§3; Namespaces in XML 1.0 (Third Edition) §6; ISO/IEC 29500-4 namespace table',
    limits: 'Depth <= 4, at most 4 children and 3 attributes per element; prefixes a, b, c, the default and xml.',
  },
  histories: { arbitrary: arbDoc, runs: 500, fixedSeeds: [11, 404, 2026] },
  work: { ratio: 1 },
  model(plan: GenDoc) {
    return returned(modelEl(plan.root, new Map()));
  },
  driver(plan: GenDoc, observe) {
    observe('parsed', attempt(() => plainOf(parseXml(serialiseDoc(plan)))));
  },
  check(_plan: GenDoc, observations: ReadonlyArray<Observation>, expected): Verdict {
    return differs('parsed', 'parseXml round trip', outcomeOf(observations, 'parsed'), expected) ?? pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 6. Tree helpers over one fixed document
// ---------------------------------------------------------------------------------------------

const U1 = 'urn:one';
const U2 = 'urn:two';
const U3 = 'urn:three';
const U9 = 'urn:nine';

/**
 * r (default U1, p=U2, q=U3)
 *   "lead"
 *   a1      x=1 p:x=2 xml:lang=en xmlns:z=U9
 *   p:a  a2
 *   b1      "t1"
 *     deep1 (a)  p:x=2 x=1
 *       c1
 *       "t2"
 *     c2 (p:c)  "t3" CDATA "t4"
 *   q:b  b2
 *     p:a  deep2
 *   u:a  n1  (u unbound -> no namespace)
 *   "tail"
 */
const QUERY_XML =
  `<r xmlns="${U1}" xmlns:p="${U2}" xmlns:q="${U3}" id="r">lead` +
  `<a id="a1" x="1" p:x="2" xml:lang="en" xmlns:z="${U9}"/>` +
  `<p:a id="a2"/>` +
  `<b id="b1">t1<a id="deep1" p:x="2" x="1"><c id="c1"/>t2</a><p:c id="c2">t3<![CDATA[t4]]></p:c></b>` +
  `<q:b id="b2"><p:a id="deep2"/></q:b>` +
  `<u:a id="n1"/>tail</r>`;

/** Sentinel for "namespace argument omitted/undefined" in a data-only history. */
const ANY = '\u0000any';
type NsArg = string | null;

type QueryPlan =
  | { readonly fn: 'childElements'; readonly target: string; readonly ns: NsArg; readonly local: string | null; readonly expected: readonly string[] }
  | { readonly fn: 'firstChild'; readonly target: string; readonly ns: NsArg; readonly local: string; readonly expected: string | null }
  | { readonly fn: 'getAttr'; readonly target: string; readonly ns: string | null; readonly local: string; readonly expected: string | null }
  | { readonly fn: 'getAttrLocal'; readonly target: string; readonly local: string; readonly expected: string | null }
  | { readonly fn: 'textContent'; readonly target: string; readonly expected: string }
  | { readonly fn: 'findDescendant'; readonly target: string; readonly ns: NsArg; readonly local: string; readonly expected: string | null };

const NONE = '(none)';
const UNDEF = '(undefined element)';

const childQ = (target: string, ns: NsArg, local: string | null, expected: readonly string[]): QueryPlan => ({ fn: 'childElements', target, ns, local, expected });
const firstQ = (target: string, ns: NsArg, local: string, expected: string | null): QueryPlan => ({ fn: 'firstChild', target, ns, local, expected });
const attrQ = (target: string, ns: string | null, local: string, expected: string | null): QueryPlan => ({ fn: 'getAttr', target, ns, local, expected });
const attrLocalQ = (target: string, local: string, expected: string | null): QueryPlan => ({ fn: 'getAttrLocal', target, local, expected });
const textQ = (target: string, expected: string): QueryPlan => ({ fn: 'textContent', target, expected });
const descQ = (target: string, ns: NsArg, local: string, expected: string | null): QueryPlan => ({ fn: 'findDescendant', target, ns, local, expected });

const QUERY_PLANS: readonly QueryPlan[] = [
  // childElements
  childQ('r', ANY, null, ['a1', 'a2', 'b1', 'b2', 'n1']),
  childQ('r', U1, null, ['a1', 'b1']),
  childQ('r', U2, null, ['a2']),
  childQ('r', U3, null, ['b2']),
  childQ('r', null, null, ['n1']),
  childQ('r', 'urn:absent', null, []),
  childQ('r', ANY, 'a', ['a1', 'a2', 'n1']),
  childQ('r', U1, 'a', ['a1']),
  childQ('r', U2, 'a', ['a2']),
  childQ('r', null, 'a', ['n1']),
  childQ('r', U2, 'b', []),
  childQ('r', U1, 'b', ['b1']),
  childQ('r', U3, 'b', ['b2']),
  childQ('r', ANY, 'zzz', []),
  childQ('r', U1, 'zzz', []),
  childQ('b1', ANY, null, ['deep1', 'c2']),
  childQ('b1', U1, null, ['deep1']),
  childQ('b1', U2, 'c', ['c2']),
  childQ('b1', ANY, 'c', ['c2']),
  childQ('a1', ANY, null, []),
  childQ('c1', U1, 'a', []),
  childQ('deep1', ANY, null, ['c1']),
  // firstChild
  firstQ('r', U1, 'a', 'a1'),
  firstQ('r', U2, 'a', 'a2'),
  firstQ('r', ANY, 'a', 'a1'),
  firstQ('r', null, 'a', 'n1'),
  firstQ('r', ANY, 'b', 'b1'),
  firstQ('r', U3, 'b', 'b2'),
  firstQ('r', U3, 'a', null),
  firstQ('r', U1, 'zzz', null),
  firstQ('r', ANY, 'zzz', null),
  firstQ('r', null, 'b', null),
  firstQ('b1', ANY, 'c', 'c2'),
  firstQ('b1', U1, 'c', null),
  firstQ('b1', ANY, 'a', 'deep1'),
  firstQ('a1', ANY, 'a', null),
  firstQ(UNDEF, U1, 'a', null),
  firstQ(UNDEF, ANY, 'a', null),
  firstQ(UNDEF, null, 'a', null),
  // getAttr
  attrQ('r', null, 'id', 'r'),
  attrQ('a1', null, 'id', 'a1'),
  attrQ('a1', null, 'x', '1'),
  attrQ('a1', U2, 'x', '2'),
  attrQ('a1', U1, 'x', null),
  attrQ('a1', XML_NS, 'lang', 'en'),
  attrQ('a1', null, 'lang', null),
  attrQ('a1', XMLNS_NS, 'z', U9),
  attrQ('a1', null, 'z', null),
  attrQ('r', XMLNS_NS, 'p', U2),
  attrQ('r', XMLNS_NS, 'xmlns', U1),
  attrQ('a1', null, 'missing', null),
  attrQ('a1', null, 'X', null),
  attrQ('deep1', null, 'x', '1'),
  attrQ('deep1', U2, 'x', '2'),
  attrQ('c1', null, 'x', null),
  attrQ(UNDEF, null, 'id', null),
  attrQ(UNDEF, U2, 'x', null),
  // getAttrLocal
  attrLocalQ('a1', 'id', 'a1'),
  attrLocalQ('a1', 'x', '1'),
  attrLocalQ('a1', 'lang', 'en'),
  attrLocalQ('a1', 'z', null),
  attrLocalQ('r', 'p', null),
  attrLocalQ('r', 'xmlns', null),
  attrLocalQ('r', 'id', 'r'),
  attrLocalQ('deep1', 'x', '2'),
  attrLocalQ('a1', 'missing', null),
  attrLocalQ('c1', 'x', null),
  attrLocalQ(UNDEF, 'id', null),
  // textContent
  textQ('r', 'leadt1t2t3t4tail'),
  textQ('b1', 't1t2t3t4'),
  textQ('deep1', 't2'),
  textQ('c2', 't3t4'),
  textQ('c1', ''),
  textQ('b2', ''),
  textQ('a1', ''),
  // findDescendant
  descQ('r', ANY, 'a', 'a1'),
  descQ('r', U1, 'a', 'a1'),
  descQ('r', U2, 'a', 'a2'),
  descQ('r', null, 'a', 'n1'),
  descQ('r', ANY, 'c', 'c1'),
  descQ('r', U1, 'c', 'c1'),
  descQ('r', U2, 'c', 'c2'),
  descQ('r', U3, 'b', 'b2'),
  descQ('r', ANY, 'b', 'b1'),
  descQ('r', ANY, 'deep1', null),
  descQ('r', ANY, 'zzz', null),
  descQ('r', null, 'zzz', null),
  descQ('r', U9, 'a', null),
  descQ('r', null, 'c', null),
  descQ('b1', U1, 'a', 'deep1'),
  descQ('b1', ANY, 'c', 'c1'),
  descQ('b1', U2, 'c', 'c2'),
  descQ('b1', U1, 'b', null),
  descQ('b2', U2, 'a', 'deep2'),
  descQ('b2', ANY, 'a', 'deep2'),
  descQ('b2', U1, 'a', null),
  descQ('deep1', U1, 'a', null),
  descQ('deep1', ANY, 'c', 'c1'),
  descQ('a1', ANY, 'a', null),
  descQ('c1', ANY, 'c', null),
];

function findById(el: XmlElement, id: string): XmlElement | undefined {
  if (el.attrs.some((a) => a.ns === null && a.localName === 'id' && a.value === id)) return el;
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    const hit = findById(child, id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

const idOf = (el: XmlElement | undefined): string => {
  if (el === undefined) return NONE;
  return el.attrs.find((a) => a.ns === null && a.localName === 'id')?.value ?? '(no id)';
};
const nsOf = (ns: NsArg): string | null | undefined => (ns === ANY ? undefined : ns);

function runQuery(plan: QueryPlan): unknown {
  const root = parseXml(QUERY_XML);
  const el = plan.target === UNDEF ? undefined : findById(root, plan.target);
  if (plan.target !== UNDEF && el === undefined) throw new Error(`fixture has no element ${plan.target}`);
  switch (plan.fn) {
    case 'childElements': {
      const ns = nsOf(plan.ns);
      const list = plan.local === null ? childElements(el as XmlElement, ns) : childElements(el as XmlElement, ns, plan.local);
      return list.map((c) => idOf(c));
    }
    case 'firstChild':
      return idOf(firstChild(el, nsOf(plan.ns), plan.local));
    case 'getAttr':
      return getAttr(el, plan.ns, plan.local) ?? NONE;
    case 'getAttrLocal':
      return getAttrLocal(el, plan.local) ?? NONE;
    case 'textContent':
      return textContent(el as XmlElement);
    case 'findDescendant':
      return idOf(findDescendant(el as XmlElement, nsOf(plan.ns), plan.local));
  }
}

const expectedQuery = (plan: QueryPlan): unknown => {
  if (plan.fn === 'childElements' || plan.fn === 'textContent') return plan.expected;
  return plan.expected ?? NONE;
};

oracleProperty({
  id: 'xml.tree-queries',
  owns: [
    'packages/core/src/xml/parser.ts#childElements',
    'packages/core/src/xml/parser.ts#firstChild',
    'packages/core/src/xml/parser.ts#getAttr',
    'packages/core/src/xml/parser.ts#getAttrLocal',
    'packages/core/src/xml/parser.ts#textContent',
    'packages/core/src/xml/parser.ts#findDescendant',
  ],
  law: {
    statement:
      'childElements lists element children in document order, skipping text, filtered by exact namespace (omitted = any, null = no namespace) and local name; firstChild is the first such child and is undefined for an undefined parent or no match; getAttr matches local name and exact namespace (null = unprefixed) and is undefined for an undefined element; getAttrLocal matches the first attribute of that local name in any namespace except xmlns declarations; textContent concatenates all descendant text in document order; findDescendant is a depth-first, document-order search that never matches its own start element, filters by namespace (omitted = any) and local name, and continues past subtrees that contain no match.',
    authority: 'Namespaces in XML 1.0 §6 (expanded names); XML 1.0 §3.3 attribute lists; core/src/xml/parser.ts contract',
    limits: 'One fixed 12-element document with default, prefixed, unbound, xml and xmlns attributes, interleaved text and CDATA.',
  },
  histories: QUERY_PLANS,
  work: { ratio: 1 },
  model(plan: QueryPlan) {
    return expectedQuery(plan);
  },
  driver(plan: QueryPlan, observe) {
    observe('result', attempt(() => runQuery(plan)));
  },
  check(_plan: QueryPlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    return differs('result', 'tree helper result', outcomeOf(observations, 'result'), returned(expected)) ?? pass;
  },
});
