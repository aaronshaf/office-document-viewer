/**
 * OOXML shared bibliography (`b:Sources`, ECMA-376 §22.6) and Custom XML Data
 * Storage Properties / Additional Characteristics parsers (ECMA-376 §22.5 / §22.7).
 */

import { firstRelOfType, readRelationships, relsOfType } from '../../archive/opc.js';
import { hasPart, tryGetPartText, type Archive } from '../../archive/zip.js';
import type { DocumentMetadata } from '../../ir/types.js';
import { childElements, findDescendant, getAttr, getAttrLocal, parseXml, textContent, type XmlElement } from '../../xml/parser.js';

/** ECMA-376 Part 1 §22.6 bibliography vocabulary. */
export const BIBLIOGRAPHY_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/bibliography';
const DS_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/customXml';
const WORD_MAIN_FALLBACK = 'word/document.xml';
const ITEM_XML_RE = /^item(?:\d+)?\.xml$/i;

export type BibliographySource = NonNullable<DocumentMetadata['bibliographySources']>[number];

export interface CustomXmlItemProps {
  readonly itemID?: string;
  readonly schemaRefs: readonly string[];
}

export interface AdditionalCharacteristic {
  readonly name: string;
  readonly relation: string;
  readonly val: string;
  readonly vocabulary?: string;
}

function childrenByLocal(el: XmlElement, localName: string): XmlElement[] {
  return el.children.filter((c): c is XmlElement => c.type === 'element' && c.localName === localName);
}

function firstChildByLocal(el: XmlElement, localName: string): XmlElement | undefined {
  return childrenByLocal(el, localName)[0];
}

function firstChildText(el: XmlElement, localName: string): string | undefined {
  const child = firstChildByLocal(el, localName);
  if (child === undefined) return undefined;
  const text = textContent(child).trim();
  return text === '' ? undefined : text;
}

function attr(el: XmlElement, ns: string, localName: string): string | undefined {
  return getAttr(el, ns, localName) ?? getAttr(el, null, localName) ?? getAttrLocal(el, localName);
}

function isBibliographySources(el: XmlElement): boolean {
  // ECMA-376 bibliography NS, or any `Sources` root (Word/localName fallback).
  return el.localName === 'Sources';
}

function findSourcesRoot(root: XmlElement): XmlElement | undefined {
  if (isBibliographySources(root)) return root;
  return findDescendant(root, undefined, 'Sources');
}

function formatPerson(person: XmlElement): string | undefined {
  const last = firstChildText(person, 'Last');
  const first = firstChildText(person, 'First');
  const middle = firstChildText(person, 'Middle');
  const given = [first, middle].filter((s): s is string => s !== undefined && s !== '').join(' ');
  if (last !== undefined && given !== '') return `${last}, ${given}`;
  if (last !== undefined) return last;
  if (given !== '') return given;
  return undefined;
}

/** `b:Author/b:Author/b:NameList/b:Person` display names, in document order. */
function parseSourceAuthors(source: XmlElement): string[] | undefined {
  const container = firstChildByLocal(source, 'Author');
  const role = container === undefined ? undefined : firstChildByLocal(container, 'Author');
  const nameList = role === undefined ? undefined : firstChildByLocal(role, 'NameList');
  if (nameList === undefined) return undefined;
  const authors: string[] = [];
  for (const person of childrenByLocal(nameList, 'Person')) {
    const name = formatPerson(person);
    if (name !== undefined) authors.push(name);
  }
  return authors.length > 0 ? authors : undefined;
}

function parseSource(source: XmlElement): BibliographySource | undefined {
  const tag = firstChildText(source, 'Tag');
  if (tag === undefined) return undefined;
  const sourceType = firstChildText(source, 'SourceType');
  const title = firstChildText(source, 'Title');
  const year = firstChildText(source, 'Year');
  const authors = parseSourceAuthors(source);
  return {
    tag,
    ...(sourceType !== undefined ? { sourceType } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(authors !== undefined ? { authors } : {}),
    ...(year !== undefined ? { year } : {}),
  };
}

function parseSourcesXml(xml: string, part: string): BibliographySource[] {
  const root = parseXml(xml, part);
  const sourcesEl = findSourcesRoot(root);
  if (sourcesEl === undefined || !isBibliographySources(sourcesEl)) return [];
  const out: BibliographySource[] = [];
  for (const source of childrenByLocal(sourcesEl, 'Source')) {
    const parsed = parseSource(source);
    if (parsed !== undefined) out.push(parsed);
  }
  return out;
}

function addCustomXmlItemPaths(archive: Archive, into: Set<string>): void {
  for (const path of archive.parts.keys()) {
    const base = path.replace(/\\/g, '/').split('/').pop() ?? '';
    if (!ITEM_XML_RE.test(base)) continue;
    if (!path.replace(/\\/g, '/').toLowerCase().includes('customxml/')) continue;
    into.add(path);
  }
  const rootRels = readRelationships(archive, '');
  const mainPath = firstRelOfType(rootRels, '/officeDocument')?.partPath ?? WORD_MAIN_FALLBACK;
  const mainRels = readRelationships(archive, mainPath);
  for (const rel of relsOfType(mainRels, '/customXml')) {
    if (rel.partPath !== undefined && hasPart(archive, rel.partPath)) into.add(rel.partPath);
  }
}

/**
 * Scans `customXml/item*.xml` (by path convention and document relationships) for an
 * OOXML Bibliography `b:Sources` part and returns the tagged `b:Source` entries.
 */
export function parseBibliographySources(archive: Archive): BibliographySource[] {
  const paths = new Set<string>();
  addCustomXmlItemPaths(archive, paths);
  const out: BibliographySource[] = [];
  for (const path of paths) {
    const xml = tryGetPartText(archive, path);
    if (xml === undefined) continue;
    try {
      out.push(...parseSourcesXml(xml, path));
    } catch {
      // Malformed customXml payloads must not fail the document.
    }
  }
  return out;
}

/**
 * ECMA-376 §22.5 Custom XML Data Storage Properties:
 * `ds:datastoreItem/@ds:itemID` and `ds:schemaRefs/ds:schemaRef/@ds:uri`.
 */
export function parseCustomXmlItemProps(xml: string): CustomXmlItemProps {
  const root = parseXml(xml);
  const item = root.localName === 'datastoreItem' ? root : firstChildByLocal(root, 'datastoreItem');
  if (item === undefined) return { schemaRefs: [] };
  const itemID = attr(item, DS_NS, 'itemID');
  const schemaRefsEl = firstChildByLocal(item, 'schemaRefs');
  const schemaRefs: string[] = [];
  if (schemaRefsEl !== undefined) {
    for (const ref of childElements(schemaRefsEl, undefined, 'schemaRef')) {
      const uri = attr(ref, DS_NS, 'uri');
      if (uri !== undefined && uri !== '') schemaRefs.push(uri);
    }
  }
  return {
    ...(itemID !== undefined && itemID !== '' ? { itemID } : {}),
    schemaRefs,
  };
}

/**
 * ECMA-376 §22.7 Additional Characteristics:
 * `ac:characteristic/@name`, `@relation`, `@val`, `@vocabulary`.
 */
export function parseAdditionalCharacteristics(xml: string): AdditionalCharacteristic[] {
  const root = parseXml(xml);
  const container =
    root.localName === 'additionalCharacteristics' ? root : firstChildByLocal(root, 'additionalCharacteristics');
  if (container === undefined) return [];
  const out: AdditionalCharacteristic[] = [];
  for (const el of childrenByLocal(container, 'characteristic')) {
    const name = attr(el, el.ns ?? '', 'name');
    const relation = attr(el, el.ns ?? '', 'relation');
    const val = attr(el, el.ns ?? '', 'val');
    if (name === undefined || name === '' || relation === undefined || val === undefined) continue;
    const vocabulary = attr(el, el.ns ?? '', 'vocabulary');
    out.push({
      name,
      relation,
      val,
      ...(vocabulary !== undefined && vocabulary !== '' ? { vocabulary } : {}),
    });
  }
  return out;
}
