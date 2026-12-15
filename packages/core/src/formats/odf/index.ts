import type { Archive } from '../../archive/zip.js';
import { DocumentParseError } from '../../errors.js';
import type { OfficeDocumentIR } from '../../ir/types.js';
import { getAttr, parseXml, type XmlElement } from '../../xml/parser.js';
import type { ParseOptions } from '../docx/index.js';
import { ODF_NS } from './ns.js';
import { parseOdp, parseOdpArchive } from './odp.js';
import { parseOdt, parseOdtArchive } from './odt.js';

export { parseOdt, parseOdtArchive } from './odt.js';
export { parseOdp, parseOdpArchive } from './odp.js';
export { parseOdfAngleDeg, parseOdfBorder, parseOdfLengthPt, rasterPixelSize } from './units.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

function escapeXmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeXmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function collectNamespaces(el: XmlElement, nsByPrefix: Map<string, string>): void {
  if (el.ns !== null && el.prefix !== '' && el.prefix !== 'xml' && !nsByPrefix.has(el.prefix)) {
    nsByPrefix.set(el.prefix, el.ns);
  }
  for (const attr of el.attrs) {
    if (attr.ns !== null && attr.prefix !== '' && attr.prefix !== 'xml' && !nsByPrefix.has(attr.prefix)) {
      nsByPrefix.set(attr.prefix, attr.ns);
    }
  }
  for (const child of el.children) {
    if (child.type === 'element') collectNamespaces(child, nsByPrefix);
  }
}

function serializeXmlElement(el: XmlElement): string {
  const attrs = el.attrs.map((a) => ` ${a.qname}="${escapeXmlAttr(a.value)}"`).join('');
  if (el.children.length === 0) return `<${el.qname}${attrs}/>`;
  const inner = el.children
    .map((c) => (c.type === 'text' ? escapeXmlText(c.text) : serializeXmlElement(c)))
    .join('');
  return `<${el.qname}${attrs}>${inner}</${el.qname}>`;
}

/**
 * Returns `true` when `bytes` looks like an uncompressed Flat ODF single-XML document
 * (`<office:document ... office:mimetype="...">`, e.g. `.fodt` or `.fodp`).
 */
export function isFlatOdfXml(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  let head = decoder.decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
  if (head.charCodeAt(0) === 0xfeff) head = head.slice(1);
  const trimmed = head.trimStart();
  if (!trimmed.startsWith('<')) return false;
  return (
    /<(?:[\w.-]+:)?document(?=[\s>])/.test(trimmed) &&
    (/office:mimetype\s*=/.test(trimmed) || trimmed.includes(ODF_NS.office))
  );
}

/**
 * Parses a Flat ODF single-XML document (`.fodt` or `.fodp`) by synthesizing an in-memory
 * virtual `Archive` and delegating directly to `parseOdtArchive` / `parseOdpArchive`.
 */
export function parseFlatOdf(xmlOrBytes: string | Uint8Array, options: ParseOptions = {}): OfficeDocumentIR {
  let xml = typeof xmlOrBytes === 'string' ? xmlOrBytes : decoder.decode(xmlOrBytes);
  if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1);

  const root = parseXml(xml, 'content.xml');
  if (root.ns !== ODF_NS.office || root.localName !== 'document') {
    throw new DocumentParseError('UNSUPPORTED_FORMAT', 'Not a Flat ODF <office:document> XML file', {
      part: 'content.xml',
    });
  }

  const mimetype = (getAttr(root, ODF_NS.office, 'mimetype') ?? '').trim();
  const officeVersion = getAttr(root, ODF_NS.office, 'version');

  const nsByPrefix = new Map<string, string>([['office', ODF_NS.office]]);
  collectNamespaces(root, nsByPrefix);
  const xmlnsDecls = [...nsByPrefix.entries()]
    .map(([prefix, uri]) => ` xmlns:${prefix}="${escapeXmlAttr(uri)}"`)
    .join('');
  const versionAttr = officeVersion !== undefined && officeVersion !== '' ? ` office:version="${escapeXmlAttr(officeVersion)}"` : '';

  const metaChildren: XmlElement[] = [];
  const settingsChildren: XmlElement[] = [];
  const stylesChildren: XmlElement[] = [];
  const contentChildren: XmlElement[] = [];

  for (const child of root.children) {
    if (child.type !== 'element' || child.ns !== ODF_NS.office) continue;
    switch (child.localName) {
      case 'meta':
        metaChildren.push(child);
        break;
      case 'settings':
        settingsChildren.push(child);
        break;
      case 'styles':
      case 'master-styles':
        stylesChildren.push(child);
        break;
      case 'font-face-decls':
        stylesChildren.push(child);
        contentChildren.push(child);
        break;
      case 'automatic-styles':
      case 'scripts':
      case 'body':
        contentChildren.push(child);
        break;
      default:
        break;
    }
  }

  const wrapPart = (localRoot: string, children: readonly XmlElement[]): string => {
    const body = children.map(serializeXmlElement).join('');
    return `<?xml version="1.0" encoding="UTF-8"?><office:${localRoot}${xmlnsDecls}${versionAttr}>${body}</office:${localRoot}>`;
  };

  const parts = new Map<string, Uint8Array>();
  const lowerIndex = new Map<string, string>();
  let totalBytes = 0;
  const addPart = (name: string, text: string): void => {
    const encoded = encoder.encode(text);
    parts.set(name, encoded);
    lowerIndex.set(name.toLowerCase(), name);
    totalBytes += encoded.byteLength;
  };

  if (mimetype !== '') addPart('mimetype', mimetype);
  addPart('content.xml', wrapPart('document-content', contentChildren));
  if (stylesChildren.length > 0) addPart('styles.xml', wrapPart('document-styles', stylesChildren));
  if (metaChildren.length > 0) addPart('meta.xml', wrapPart('document-meta', metaChildren));
  if (settingsChildren.length > 0) addPart('settings.xml', wrapPart('document-settings', settingsChildren));

  const archive: Archive = { parts, totalBytes, lowerIndex };

  if (mimetype.startsWith('application/vnd.oasis.opendocument.text')) {
    return parseOdtArchive(archive, options);
  }
  if (mimetype.startsWith('application/vnd.oasis.opendocument.presentation')) {
    return parseOdpArchive(archive, options);
  }
  throw new DocumentParseError(
    'UNSUPPORTED_FORMAT',
    `Unsupported Flat ODF mimetype (${mimetype || 'missing office:mimetype'})`,
    { part: 'mimetype' },
  );
}

// Keep unused imports referenced if needed: parseOdt/parseOdp are re-exported above.
void parseOdt;
void parseOdp;
