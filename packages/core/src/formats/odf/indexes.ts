import { childElements, getAttr, textContent, type XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';
import {
  odfBool,
  tx,
  type OdfBibliographyConfiguration,
  type OdfBibliographyMarkMeta,
  type OdfIndexSourceMeta,
  type OdfTocEntryTemplate,
  type OdtCtx,
} from './odtTypes.js';

export const ODF_INDEX_ROOTS: ReadonlySet<string> = new Set([
  'table-of-content',
  'illustration-index',
  'table-index',
  'object-index',
  'user-index',
  'alphabetical-index',
  'bibliography',
]);

function findNamedElement(el: XmlElement | undefined, ns: string, name: string, depth = 0): XmlElement | undefined {
  if (el === undefined || depth > 32) return undefined;
  if (el.ns === ns && el.localName === name) return el;
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    const hit = findNamedElement(child, ns, name, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

export function readBibliographyConfiguration(root: XmlElement | undefined): OdfBibliographyConfiguration | undefined {
  const el = findNamedElement(root, ODF_NS.text, 'bibliography-configuration');
  if (el === undefined) return undefined;
  const prefix = tx(el, 'prefix');
  const suffix = tx(el, 'suffix');
  const numberedEntries = odfBool(tx(el, 'numbered-entries'));
  const sortByPosition = odfBool(tx(el, 'sort-by-position'));
  const language = getAttr(el, ODF_NS.fo, 'language');
  const country = getAttr(el, ODF_NS.fo, 'country');
  const sortKeys = childElements(el, ODF_NS.text, 'sort-key').flatMap((key) => {
    const name = tx(key, 'key');
    if (name === undefined || name === '') return [];
    return [{ key: name, ascending: tx(key, 'sort-ascending') !== 'false' }];
  });
  return {
    ...(prefix !== undefined ? { prefix } : {}),
    ...(suffix !== undefined ? { suffix } : {}),
    ...(numberedEntries !== undefined ? { numberedEntries } : {}),
    ...(sortByPosition !== undefined ? { sortByPosition } : {}),
    ...(language !== undefined && language !== '' ? { language } : {}),
    ...(country !== undefined && country !== '' ? { country } : {}),
    sortKeys,
  };
}

export function recordOdfIndex(el: XmlElement, ctx: OdtCtx): void {
  const sourceName = `${el.localName}-source`;
  const source = childElements(el, ODF_NS.text, sourceName)[0];
  const body = childElements(el, ODF_NS.text, 'index-body')[0];
  const hasIndexBody = body !== undefined;
  const indexBodyEmpty = body === undefined || !body.children.some((child) => child.type === 'element');
  let sourceMeta: OdfIndexSourceMeta | undefined;
  if (source !== undefined) {
    const outlineRaw = tx(source, 'outline-level');
    const outlineLevel = outlineRaw === undefined ? undefined : Number.parseInt(outlineRaw, 10);
    const titleEl = childElements(source, ODF_NS.text, 'index-title-template')[0];
    const titleTemplate = titleEl === undefined ? undefined : textContent(titleEl).trim();
    const entryTemplates: OdfTocEntryTemplate[] = [];
    for (const child of source.children) {
      if (child.type !== 'element' || child.ns !== ODF_NS.text || !child.localName.endsWith('entry-template')) continue;
      const levelRaw = tx(child, 'outline-level');
      const level = levelRaw === undefined ? undefined : Number.parseInt(levelRaw, 10);
      const styleName = tx(child, 'style-name');
      const tokens = child.children.flatMap((token) =>
        token.type === 'element' && token.ns === ODF_NS.text ? [token.localName] : [],
      );
      entryTemplates.push({
        ...(level !== undefined && Number.isFinite(level) ? { outlineLevel: level } : {}),
        ...(styleName !== undefined && styleName !== '' ? { styleName } : {}),
        tokens,
      });
    }
    const useOutline = odfBool(tx(source, 'use-outline-level'));
    const useMarks = odfBool(tx(source, 'use-index-marks'));
    const useStyles = odfBool(tx(source, 'use-index-source-styles'));
    const indexScope = tx(source, 'index-scope');
    const ignoreCase = odfBool(tx(source, 'ignore-case'));
    const combineEntries = odfBool(tx(source, 'combine-entries'));
    const combineEntriesWithDash = odfBool(tx(source, 'combine-entries-with-dash'));
    const combineEntriesWithPp = odfBool(tx(source, 'combine-entries-with-pp'));
    const alphabeticalSeparators = odfBool(tx(source, 'alphabetical-separators'));
    const sortByPosition = odfBool(tx(source, 'sort-by-position'));
    sourceMeta = {
      ...(outlineLevel !== undefined && Number.isFinite(outlineLevel) ? { outlineLevel } : {}),
      ...(el.localName === 'table-of-content' ? { useOutlineLevel: useOutline ?? true } : useOutline !== undefined ? { useOutlineLevel: useOutline } : {}),
      ...(useMarks !== undefined ? { useIndexMarks: useMarks } : {}),
      ...(useStyles !== undefined ? { useIndexSourceStyles: useStyles } : {}),
      ...(indexScope !== undefined && indexScope !== '' ? { indexScope } : {}),
      ...(titleTemplate !== undefined && titleTemplate !== '' ? { titleTemplate } : {}),
      ...(entryTemplates.length > 0 ? { entryTemplates } : {}),
      ...(ignoreCase !== undefined ? { ignoreCase } : {}),
      ...(combineEntries !== undefined ? { combineEntries } : {}),
      ...(combineEntriesWithDash !== undefined ? { combineEntriesWithDash } : {}),
      ...(combineEntriesWithPp !== undefined ? { combineEntriesWithPp } : {}),
      ...(alphabeticalSeparators !== undefined ? { alphabeticalSeparators } : {}),
      ...(sortByPosition !== undefined ? { sortByPosition } : {}),
    };
  }
  const name = tx(el, 'name');
  ctx.indexCatalog.indexes.push({
    kind: el.localName,
    ...(name !== undefined && name !== '' ? { name } : {}),
    protected: tx(el, 'protected') === 'true',
    hasIndexBody,
    indexBodyEmpty,
    ...(sourceMeta !== undefined ? { source: sourceMeta } : {}),
  });
}

export function recordBibliographyMark(el: XmlElement, ctx: OdtCtx): void {
  const text = textContent(el);
  const pick = (name: string): string | undefined => {
    const value = tx(el, name);
    return value === undefined || value === '' ? undefined : value;
  };
  const type = pick('bibliography-type');
  const identifier = pick('identifier');
  const author = pick('author');
  const title = pick('title');
  const year = pick('year');
  const isbn = pick('isbn');
  const url = pick('url');
  const mark: OdfBibliographyMarkMeta = {
    ...(type !== undefined ? { type } : {}),
    ...(identifier !== undefined ? { identifier } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(isbn !== undefined ? { isbn } : {}),
    ...(url !== undefined ? { url } : {}),
    text,
  };
  ctx.indexCatalog.bibliographyMarks.push(mark);
}
