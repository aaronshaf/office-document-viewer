/**
 * ODF 1.4 package audit: version tokens, manifest encryption (AES-GCM / Argon2id),
 * XML-DSig summaries, package RDF, master-document links, and XForms presence.
 * Static only — linked targets and database connectors are never opened.
 */
import { getPartText, hasPart, type Archive } from '../../archive/zip.js';
import { DocumentParseError } from '../../errors.js';
import { childElements, getAttr, getAttrLocal, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';

const MANIFEST_NS = 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0';
const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const PKG_MARK = 'meta/pkg';

export interface Odf14LinkedSection {
  /** `text:section/@text:name` when the source sits inside a named section. */
  readonly name?: string;
  /** `text:section-source/@xlink:href` (recorded, never fetched). */
  readonly href?: string;
  /** `text:section-source/@text:section-name`. */
  readonly sectionName?: string;
}

export interface Odf14EncryptionAudit {
  readonly aesGcm: boolean;
  readonly argon2id: boolean;
  readonly algorithms: readonly string[];
  readonly keyDerivations: readonly string[];
}

export interface Odf14SignatureSummary {
  /** Count of `ds:Signature` elements in `META-INF/documentsignatures.xml`. */
  readonly count: number;
  readonly digestMethods: readonly string[];
  readonly signingDates: readonly string[];
}

export interface Odf14RdfPart {
  readonly subject: string;
  readonly resource: string;
}

export interface Odf14RdfGraph {
  /** `rdf:about` of each `pkg:Document` (empty string when the subject is blank). */
  readonly documents: readonly string[];
  readonly metadataFiles: readonly string[];
  readonly hasPart: readonly Odf14RdfPart[];
}

export interface Odf14PackageAudit {
  /** `office:version` from content, then meta, then styles. */
  readonly officeVersion?: string;
  /** `manifest:version` from `META-INF/manifest.xml`. */
  readonly manifestVersion?: string;
  /** True when any discovered version token is `1.4`. */
  readonly isOdf14: boolean;
  /** `.odm` / `.otm` or `application/vnd.oasis.opendocument.text-master`. */
  readonly masterDocument: boolean;
  /** A `<xforms:model>` element is present. */
  readonly xformsModel: boolean;
  readonly encryption?: Odf14EncryptionAudit;
  readonly signatures: Odf14SignatureSummary;
  readonly rdf: Odf14RdfGraph;
  readonly linkedSections: readonly Odf14LinkedSection[];
}

function tryParse(archive: Archive, path: string): XmlElement | undefined {
  if (!hasPart(archive, path)) return undefined;
  try {
    return parseXml(getPartText(archive, path), path);
  } catch (error) {
    if (error instanceof DocumentParseError) return undefined;
    throw error;
  }
}

function attr(el: XmlElement | undefined, name: string): string | undefined {
  if (el === undefined) return undefined;
  return getAttr(el, null, name) ?? getAttrLocal(el, name);
}

function namedAttr(el: XmlElement, ns: string, name: string): string | undefined {
  return getAttr(el, ns, name) ?? getAttr(el, null, name);
}

function walk(el: XmlElement, parent: XmlElement | undefined, visit: (el: XmlElement, parent: XmlElement | undefined) => void): void {
  visit(el, parent);
  for (const child of el.children) {
    if (child.type === 'element') walk(child, el, visit);
  }
}

function pushUnique(list: string[], value: string): void {
  const trimmed = value.trim();
  if (trimmed !== '' && !list.includes(trimmed)) list.push(trimmed);
}

function isPkgNs(ns: string | null): boolean {
  return ns !== null && (ns.includes(PKG_MARK) || ns.endsWith('pkg#'));
}

function rdfAbout(el: XmlElement): string | undefined {
  return getAttr(el, RDF_NS, 'about') ?? getAttr(el, null, 'about');
}

function rdfResource(el: XmlElement): string | undefined {
  return getAttr(el, RDF_NS, 'resource') ?? getAttr(el, null, 'resource');
}

function officeVersionOf(root: XmlElement): string | undefined {
  const version = namedAttr(root, ODF_NS.office, 'version')?.trim();
  return version === undefined || version === '' ? undefined : version;
}

function isOfficeRoot(root: XmlElement): boolean {
  return root.localName === 'document-content' || root.localName === 'document-styles' || root.localName === 'document-meta' || root.localName === 'document';
}

function looksLikeAesGcm(value: string): boolean {
  const n = value.toLowerCase();
  return n.includes('gcm') && (n.includes('aes') || n.includes('xmlenc11'));
}

function looksLikeArgon2id(value: string): boolean {
  return value.toLowerCase().includes('argon2id');
}

function partKind(path: string): 'content' | 'meta' | 'styles' | 'manifest' | 'signatures' | 'rdf' | 'other' {
  const lower = path.toLowerCase();
  if (lower === 'meta-inf/manifest.xml' || lower.endsWith('/manifest.xml') && lower.includes('meta-inf/')) return 'manifest';
  if (lower.endsWith('documentsignatures.xml')) return 'signatures';
  if (lower === 'manifest.rdf' || lower.endsWith('/manifest.rdf') || lower.endsWith('.rdf')) return 'rdf';
  if (lower === 'content.xml' || lower.endsWith('/content.xml')) return 'content';
  if (lower === 'meta.xml' || lower.endsWith('/meta.xml')) return 'meta';
  if (lower === 'styles.xml' || lower.endsWith('/styles.xml')) return 'styles';
  return 'other';
}

function childAbout(el: XmlElement): string | undefined {
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    const about = rdfAbout(child);
    if (about !== undefined && about !== '') return about;
  }
  return undefined;
}

function pkgPathText(el: XmlElement): string | undefined {
  for (const child of childElements(el)) {
    if (child.localName !== 'path') continue;
    const text = textContent(child).trim();
    if (text !== '') return text;
  }
  return undefined;
}

/**
 * Reads ODF 1.4 / master-document / RDF / XML-DSig / XForms facts from a package.
 * Missing or malformed parts are skipped; this never throws for bad XML.
 */
export function parseOdf14PackageAudit(archive: Archive): Odf14PackageAudit {
  let contentVersion: string | undefined;
  let metaVersion: string | undefined;
  let stylesVersion: string | undefined;
  let otherVersion: string | undefined;
  let manifestVersion: string | undefined;
  let masterDocument = false;
  let xformsModel = false;
  let sawEncryption = false;
  let aesGcm = false;
  let argon2id = false;
  const algorithms: string[] = [];
  const keyDerivations: string[] = [];
  const digestMethods: string[] = [];
  const signingDates: string[] = [];
  let signatureCount = 0;
  const documents: string[] = [];
  const metadataFiles: string[] = [];
  const hasPartLinks: Odf14RdfPart[] = [];
  const linkedSections: Odf14LinkedSection[] = [];

  if (hasPart(archive, 'mimetype')) {
    const mime = getPartText(archive, 'mimetype');
    if (mime.includes('opendocument.text-master')) masterDocument = true;
  }
  for (const name of archive.parts.keys()) {
    const lower = name.toLowerCase();
    if (lower.endsWith('.odm') || lower.endsWith('.otm')) masterDocument = true;
  }

  const noteVersion = (kind: 'content' | 'meta' | 'styles' | 'other', version: string | undefined): void => {
    if (version === undefined) return;
    if (kind === 'content' && contentVersion === undefined) contentVersion = version;
    else if (kind === 'meta' && metaVersion === undefined) metaVersion = version;
    else if (kind === 'styles' && stylesVersion === undefined) stylesVersion = version;
    else if (kind === 'other' && otherVersion === undefined) otherVersion = version;
  };

  for (const path of archive.parts.keys()) {
    const kind = partKind(path);
    if (!path.toLowerCase().endsWith('.xml') && kind !== 'rdf') continue;
    const root = tryParse(archive, path);
    if (root === undefined) continue;

    if (isOfficeRoot(root)) {
      const version = officeVersionOf(root);
      if (kind === 'content' || kind === 'meta' || kind === 'styles') noteVersion(kind, version);
      else noteVersion('other', version);
      const mime = namedAttr(root, ODF_NS.office, 'mimetype');
      if (mime !== undefined && mime.includes('opendocument.text-master')) masterDocument = true;
    }

    const scanPackage = kind === 'content' || kind === 'styles' || kind === 'other' || kind === 'meta';
    walk(root, undefined, (el, parent) => {
      if (kind === 'manifest') {
        if (el === root) {
          const version = namedAttr(el, MANIFEST_NS, 'version')?.trim();
          if (version !== undefined && version !== '' && manifestVersion === undefined) manifestVersion = version;
        }
        const media = namedAttr(el, MANIFEST_NS, 'media-type');
        if (media !== undefined && media.includes('opendocument.text-master')) masterDocument = true;
        const fullPath = namedAttr(el, MANIFEST_NS, 'full-path');
        if (fullPath !== undefined && (fullPath.toLowerCase().endsWith('.odm') || fullPath.toLowerCase().endsWith('.otm'))) {
          masterDocument = true;
        }
        if (el.localName === 'encryption-data' || el.localName === 'encrypted-key' || el.localName === 'algorithm' || el.localName === 'key-derivation') {
          sawEncryption = true;
        }
        for (const attribute of el.attrs) {
          if (attribute.localName === 'algorithm-name' || attribute.localName === 'algorithm') {
            pushUnique(algorithms, attribute.value);
            if (looksLikeAesGcm(attribute.value)) aesGcm = true;
          }
          if (attribute.localName === 'key-derivation-name' || attribute.localName === 'key-derivation') {
            pushUnique(keyDerivations, attribute.value);
            if (looksLikeArgon2id(attribute.value)) argon2id = true;
          }
          if (looksLikeAesGcm(attribute.value)) aesGcm = true;
          if (looksLikeArgon2id(attribute.value)) argon2id = true;
        }
      }

      if (kind === 'signatures' && el.localName === 'Signature') signatureCount += 1;
      if (kind === 'signatures' && el.localName === 'DigestMethod') {
        const algorithm = attr(el, 'Algorithm');
        if (algorithm !== undefined) pushUnique(digestMethods, algorithm);
      }
      if (kind === 'signatures' && el.localName === 'SigningTime') {
        const when = textContent(el).trim();
        if (when !== '') signingDates.push(when);
      }

      if (kind === 'rdf') {
        if (el.localName === 'Document' && isPkgNs(el.ns)) documents.push(rdfAbout(el) ?? '');
        if (el.localName === 'MetadataFile' && isPkgNs(el.ns)) {
          const id = nonempty(rdfAbout(el)) ?? pkgPathText(el);
          if (id !== undefined) metadataFiles.push(id);
        }
        if (el.localName === 'type') {
          const resource = rdfResource(el) ?? '';
          const about = parent === undefined ? undefined : rdfAbout(parent);
          if (about !== undefined && resource.includes('pkg#Document') && parent?.localName !== 'Document') documents.push(about);
          if (about !== undefined && about !== '' && resource.includes('pkg#MetadataFile') && parent?.localName !== 'MetadataFile') {
            metadataFiles.push(about);
          }
        }
        if (el.localName === 'hasPart' && isPkgNs(el.ns)) {
          const resource = nonempty(rdfResource(el)) ?? childAbout(el);
          if (resource !== undefined) {
            hasPartLinks.push({ subject: parent === undefined ? '' : (rdfAbout(parent) ?? ''), resource });
          }
        }
      }

      if (scanPackage && el.localName === 'section-source') {
        const href = namedAttr(el, ODF_NS.xlink, 'href') ?? attr(el, 'href');
        const sectionName = namedAttr(el, ODF_NS.text, 'section-name') ?? attr(el, 'section-name');
        const name = parent !== undefined && parent.localName === 'section' ? namedAttr(parent, ODF_NS.text, 'name') ?? attr(parent, 'name') : undefined;
        linkedSections.push({
          ...(name !== undefined && name !== '' ? { name } : {}),
          ...(href !== undefined && href !== '' ? { href } : {}),
          ...(sectionName !== undefined && sectionName !== '' ? { sectionName } : {}),
        });
      }
      if (scanPackage && el.localName === 'model' && el.ns !== null && el.ns.toLowerCase().includes('xforms')) xformsModel = true;
    });
  }

  const officeVersion = contentVersion ?? metaVersion ?? stylesVersion ?? otherVersion;
  const isOdf14 = [officeVersion, manifestVersion, contentVersion, metaVersion, stylesVersion, otherVersion].includes('1.4');
  const encryption: Odf14EncryptionAudit | undefined = sawEncryption
    ? { aesGcm, argon2id, algorithms, keyDerivations }
    : undefined;

  return {
    ...(officeVersion !== undefined ? { officeVersion } : {}),
    ...(manifestVersion !== undefined ? { manifestVersion } : {}),
    isOdf14,
    masterDocument,
    xformsModel,
    ...(encryption !== undefined ? { encryption } : {}),
    signatures: { count: signatureCount, digestMethods, signingDates },
    rdf: { documents, metadataFiles, hasPart: hasPartLinks },
    linkedSections,
  };
}

function nonempty(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  return value;
}
