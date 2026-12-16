import { parseOdfManifestVersion } from '../../archive/opc.js';
import { getPartText, hasPart, type Archive } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import type { DocumentMetadata } from '../../ir/types.js';
import { childElements, getAttr, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';
import { OdfStyleSheet } from './styles.js';

export const CONFIG_NS = 'urn:oasis:names:tc:opendocument:xmlns:config:1.0';

function kebabToCamel(s: string): string {
  return s.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

export function hasTextProtection(el: XmlElement, depth = 0): boolean {
  if (depth > 32) return false;
  if (getAttr(el, ODF_NS.text, 'protected') === 'true') return true;
  for (const child of el.children) {
    if (child.type === 'element' && hasTextProtection(child, depth + 1)) return true;
  }
  return false;
}

function findConfigItem(el: XmlElement, targetName: string, depth = 0): string | undefined {
  if (depth > 16) return undefined;
  for (const child of el.children) {
    if (child.type !== 'element' || child.ns !== CONFIG_NS) continue;
    if (child.localName === 'config-item' && getAttr(child, CONFIG_NS, 'name') === targetName) {
      const v = textContent(child).trim();
      return v === '' ? undefined : v;
    }
    const nested = findConfigItem(child, targetName, depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

export function readSettings(
  archive: Archive,
  diag: DiagnosticCollector,
): { zoomPercent?: number; addParaTableSpacingAtStart?: boolean } {
  if (!hasPart(archive, 'settings.xml')) return {};
  const result: { zoomPercent?: number; addParaTableSpacingAtStart?: boolean } = {};
  try {
    const root = parseXml(getPartText(archive, 'settings.xml'), 'settings.xml');
    const settings = childElements(root, ODF_NS.office, 'settings')[0];
    if (settings === undefined) return {};
    for (const set of childElements(settings, CONFIG_NS, 'config-item-set')) {
      const name = getAttr(set, CONFIG_NS, 'name');
      if (name === 'ooo:view-settings' || name === 'view-settings') {
        const rawZoom = findConfigItem(set, 'ZoomFactor');
        if (rawZoom !== undefined) {
          const n = Number.parseFloat(rawZoom);
          if (Number.isFinite(n) && n > 0) {
            result.zoomPercent = Math.max(10, Math.min(500, Math.round(n)));
          }
        }
      } else if (name === 'ooo:configuration-settings' || name === 'configuration-settings') {
        const rawAddStart = findConfigItem(set, 'AddParaTableSpacingAtStart');
        if (rawAddStart !== undefined) {
          const lower = rawAddStart.toLowerCase();
          if (lower === 'true' || lower === '1') result.addParaTableSpacingAtStart = true;
          else if (lower === 'false' || lower === '0') result.addParaTableSpacingAtStart = false;
        }
      }
    }
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    diag.warn(error.code, 'settings.xml', `Settings could not be parsed: ${error.message}`);
  }
  return result;
}

export function readMetadata(
  archive: Archive,
  sheet: OdfStyleSheet,
  diag: DiagnosticCollector,
  contentRoot?: XmlElement,
  protectedDocument = false,
): DocumentMetadata {
  const meta: { -readonly [K in keyof DocumentMetadata]: DocumentMetadata[K] } = {};
  const officeVersion = contentRoot !== undefined ? getAttr(contentRoot, ODF_NS.office, 'version') : undefined;
  if (officeVersion !== undefined && officeVersion.trim() !== '') {
    meta.officeVersion = officeVersion.trim();
  }
  if (protectedDocument) {
    meta.protection = { editMode: 'readOnly', enforced: true };
  }
  if (hasPart(archive, 'meta.xml')) {
    try {
      const root = parseXml(getPartText(archive, 'meta.xml'), 'meta.xml');
      if (meta.officeVersion === undefined) {
        const metaVer = getAttr(root, ODF_NS.office, 'version');
        if (metaVer !== undefined && metaVer.trim() !== '') meta.officeVersion = metaVer.trim();
      }
      const office = childElements(root, ODF_NS.office, 'meta')[0];
      if (office !== undefined) {
        const read = (ns: string, name: string): string | undefined => {
          const e = childElements(office, ns, name)[0];
          const v = e === undefined ? undefined : textContent(e).trim();
          return v === undefined || v === '' ? undefined : v;
        };
        const title = read(ODF_NS.dc, 'title');
        const author = read(ODF_NS.dc, 'creator') ?? read(ODF_NS.meta, 'initial-creator');
        const subject = read(ODF_NS.dc, 'subject');
        const createdAt = read(ODF_NS.meta, 'creation-date');
        const modifiedAt = read(ODF_NS.dc, 'date');
        const language = read(ODF_NS.dc, 'language');
        const application = read(ODF_NS.meta, 'generator');
        if (title !== undefined) meta.title = title;
        if (author !== undefined) meta.author = author;
        if (subject !== undefined) meta.subject = subject;
        if (createdAt !== undefined) meta.createdAt = createdAt;
        if (modifiedAt !== undefined) meta.modifiedAt = modifiedAt;
        if (language !== undefined) meta.language = language;
        if (application !== undefined) meta.application = application;

        const statEl = childElements(office, ODF_NS.meta, 'document-statistic')[0];
        if (statEl !== undefined) {
          const stats: Record<string, number> = {};
          for (const attr of statEl.attrs) {
            if (attr.ns !== ODF_NS.meta && attr.ns !== null) continue;
            const n = Number.parseFloat(attr.value);
            if (Number.isFinite(n)) stats[kebabToCamel(attr.localName)] = n;
          }
          if (Object.keys(stats).length > 0) meta.statistics = stats;
        }

        const customProps: Record<string, string> = {};
        for (const ud of childElements(office, ODF_NS.meta, 'user-defined')) {
          const propName = getAttr(ud, ODF_NS.meta, 'name');
          if (propName !== undefined && propName !== '') {
            customProps[propName] = textContent(ud).trim();
          }
        }
        if (Object.keys(customProps).length > 0) meta.customProperties = customProps;
      }
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
      diag.warn(error.code, 'meta.xml', `Document properties could not be parsed: ${error.message}`);
    }
  }
  if (meta.officeVersion === undefined && hasPart(archive, 'META-INF/manifest.xml')) {
    const manifestVersion = parseOdfManifestVersion(getPartText(archive, 'META-INF/manifest.xml'));
    if (manifestVersion !== undefined) meta.officeVersion = manifestVersion;
  }
  if (meta.language === undefined) {
    const lang = sheet.defaultLanguage;
    if (lang !== undefined) meta.language = lang;
  }
  return meta;
}
