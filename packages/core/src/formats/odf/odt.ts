import { parseOdfManifestVersion } from '../../archive/opc.js';
import { getPartBytes, getPartText, hasPart, normalizeEntryName, readArchive, type Archive } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import type {
  AssetEntry,
  BlockNode,
  BoxBorders,
  ChartNode,
  CommentEntry,
  DocumentMetadata,
  DocumentSection,
  FlowDocumentIR,
  FootnoteEntry,
  FormControlState,
  HeaderFooterSet,
  ImageNode,
  InlineNode,
  ListItemMeta,
  MathNode,
  ParagraphBlock,
  RunRevision,
  RunStyle,
  TableBlock,
  TableCell,
  TableRow,
  TextRunNode,
} from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import { ScriptDetector } from '../../text/scripts.js';
import { childElements, getAttr, getAttrLocal, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import type { ParseOptions } from '../docx/index.js';
import { detectImageMime } from '../docx/drawing.js';
import { parseOdfChart } from './chart.js';
import { extractOdfEmbeddedFonts, mergeFontDescriptors } from './fonts.js';
import { sanitizeOdfMathMl } from './mathml.js';
import { ODF_NS } from './ns.js';
import {
  OdfStyleSheet,
  applyTextLayer,
  buildPageSetup,
  paragraphStyleOf,
  type GraphicLayer,
  type ListLevelDef,
  type MasterPageDef,
  type StyleScope,
} from './styles.js';
import { parseOdfLengthPt, rasterPixelSize } from './units.js';
import {
  resolveFormDropdown,
  resolveFormTextValue,
  resolveOdfCheckboxState,
  type OdfCheckboxState,
} from '../ooxml/formControls.js';

const LOEXT_NS = 'urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0';

type OdfFormDef =
  | {
      readonly kind: 'checkbox';
      readonly tristate: boolean;
      readonly currentState: OdfCheckboxState | null;
      readonly defaultState: OdfCheckboxState | null;
      readonly label?: string;
    }
  | {
      readonly kind: 'radio';
      readonly checked: boolean;
      readonly label?: string;
    }
  | {
      readonly kind: 'listbox';
      readonly options: readonly string[];
      readonly resultIdx: number | null | undefined;
      readonly defaultIdx: number | null | undefined;
    }
  | {
      readonly kind: 'combobox';
      readonly options: readonly string[];
      readonly selectedText?: string;
    }
  | {
      readonly kind: 'text';
      readonly currentValue: string | null;
      readonly defaultValue: string | null;
      readonly maxLength?: number | null;
    };

function manifestHasEncryption(root: XmlElement): boolean {
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const el = stack.pop() as XmlElement;
    if (el.localName === 'encryption-data' || el.localName === 'encrypted-key' || el.localName === 'PGPData') {
      return true;
    }
    for (const child of el.children) {
      if (child.type === 'element') stack.push(child);
    }
  }
  return false;
}

function assertNotEncryptedOdt(archive: Archive): void {
  if (!hasPart(archive, 'META-INF/manifest.xml')) return;
  const root = parseXml(getPartText(archive, 'META-INF/manifest.xml'), 'META-INF/manifest.xml');
  if (manifestHasEncryption(root)) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Encrypted OpenDocument files are not supported', {
      part: 'META-INF/manifest.xml',
    });
  }
}

function formAttr(el: XmlElement | undefined, name: string): string | undefined {
  return getAttr(el, ODF_NS.form, name);
}

function odfCheckboxState(raw: string | undefined): OdfCheckboxState | null {
  if (raw === undefined) return null;
  const norm = raw.trim().toLowerCase();
  if (norm === 'checked') return 'checked';
  if (norm === 'unchecked') return 'unchecked';
  if (norm === 'unknown') return 'unknown';
  return null;
}

function registerFormControl(map: Map<string, OdfFormDef>, el: XmlElement): void {
  const kind = el.localName;
  const id = formAttr(el, 'id') ?? getAttr(el, ODF_NS.xml, 'id');
  if (id === undefined || id === '') return;

  if (kind === 'checkbox') {
    const label = formAttr(el, 'label');
    const entry: OdfFormDef = {
      kind: 'checkbox',
      tristate: formAttr(el, 'is-tristate') === 'true',
      currentState: odfCheckboxState(formAttr(el, 'current-state')),
      defaultState: odfCheckboxState(formAttr(el, 'state')),
      ...(label !== undefined ? { label } : {}),
    };
    map.set(id, entry);
    return;
  }
  if (kind === 'radio') {
    const curr = formAttr(el, 'current-selected');
    const def = formAttr(el, 'selected');
    const checked = curr !== undefined ? curr === 'true' : def === 'true';
    const label = formAttr(el, 'label') ?? formAttr(el, 'value');
    map.set(id, {
      kind: 'radio',
      checked,
      ...(label !== undefined ? { label } : {}),
    });
    return;
  }
  if (kind === 'combobox') {
    const options: string[] = [];
    for (const item of childElements(el, ODF_NS.form, 'item')) {
      const label = formAttr(item, 'label') ?? '';
      if (label !== '') options.push(label);
    }
    const selectedText = formAttr(el, 'current-value') ?? formAttr(el, 'value');
    map.set(id, {
      kind: 'combobox',
      options,
      ...(selectedText !== undefined ? { selectedText } : {}),
    });
    return;
  }
  if (kind === 'listbox') {
    const options: string[] = [];
    let resultIdx: number | null | undefined;
    let defaultIdx: number | null | undefined;
    for (const opt of childElements(el, ODF_NS.form, 'option')) {
      const label = formAttr(opt, 'label') ?? '';
      if (label !== '') options.push(label);
      const idx = options.length - 1;
      if (formAttr(opt, 'current-selected') === 'true') resultIdx = idx;
      if (formAttr(opt, 'selected') === 'true') defaultIdx = idx;
    }
    map.set(id, { kind: 'listbox', options, resultIdx, defaultIdx });
    return;
  }
  if (kind === 'text') {
    const maxRaw = formAttr(el, 'max-length');
    const maxParsed = maxRaw === undefined ? undefined : Number.parseInt(maxRaw, 10);
    if (maxParsed !== undefined && Number.isInteger(maxParsed)) {
      map.set(id, {
        kind: 'text',
        currentValue: formAttr(el, 'current-value') ?? null,
        defaultValue: formAttr(el, 'value') ?? null,
        maxLength: maxParsed,
      });
    } else {
      map.set(id, {
        kind: 'text',
        currentValue: formAttr(el, 'current-value') ?? null,
        defaultValue: formAttr(el, 'value') ?? null,
      });
    }
  }
}

function collectOfficeForms(root: XmlElement | undefined, map: Map<string, OdfFormDef>): void {
  if (root === undefined) return;
  const walk = (el: XmlElement): void => {
    if (el.ns === ODF_NS.office && el.localName === 'forms') {
      for (const form of childElements(el, ODF_NS.form, 'form')) {
        for (const child of form.children) {
          if (child.type !== 'element' || child.ns !== ODF_NS.form) continue;
          registerFormControl(map, child);
        }
      }
    }
    for (const child of el.children) {
      if (child.type === 'element') walk(child);
    }
  };
  walk(root);
}

/** Safety caps against hostile repeat counts / nesting. */
const MAX_REPEAT = 1000;
const MAX_SPACES = 10_000;
const MAX_TABLE_CELLS = 200_000;
const MAX_BLOCK_DEPTH = 64;

export interface OdfTrackedChange {
  readonly kind: 'ins' | 'del';
  readonly author?: string;
  readonly date?: string;
  readonly deletedText?: string;
}

export interface OdtCtx {
  readonly archive: Archive;
  readonly styles: OdfStyleSheet;
  readonly diag: DiagnosticCollector;
  readonly assets: Record<string, AssetEntry>;
  readonly footnotes: Record<string, FootnoteEntry>;
  readonly comments: Record<string, CommentEntry>;
  readonly trackedChanges: Map<string, OdfTrackedChange>;
  readonly activeChanges: string[];
  readonly activeAnnotations: string[];
  readonly annotationEndNames: ReadonlySet<string>;
  readonly formControls: ReadonlyMap<string, OdfFormDef>;
  readonly counters: { footnote: number; endnote: number; list: number; comment: number; inlineImage: number };
  readonly lists: Map<string, number[]>;
  readonly lastListByStyle: Map<string, string>;
  readonly outlineCounters: number[];
  readonly variables: Map<string, string>;
  tableCellBudget: number;
  part: string;
  scope: StyleScope;
  /** Blocks that must follow the paragraph currently being built (text boxes, shapes). */
  hoist: BlockNode[] | undefined;
  noteDepth: number;
  depth: number;
  /** `fo:break-after="page"` from the previous block; consumed by the next block or flushed as a page break. */
  pendingPageBreak: boolean;
  /** TOC, index, and bibliography metadata captured while the cached index body is rendered. */
  readonly indexCatalog: OdfIndexCatalogMutable;
}

export interface OdfTocEntryTemplate {
  readonly outlineLevel?: number;
  readonly styleName?: string;
  readonly tokens: readonly string[];
}

export interface OdfIndexSourceMeta {
  readonly outlineLevel?: number;
  readonly useOutlineLevel?: boolean;
  readonly useIndexMarks?: boolean;
  readonly useIndexSourceStyles?: boolean;
  readonly indexScope?: string;
  readonly titleTemplate?: string;
  readonly entryTemplates?: readonly OdfTocEntryTemplate[];
  readonly ignoreCase?: boolean;
  readonly combineEntries?: boolean;
  readonly combineEntriesWithDash?: boolean;
  readonly combineEntriesWithPp?: boolean;
  readonly alphabeticalSeparators?: boolean;
  readonly sortByPosition?: boolean;
}

export interface OdfIndexRecord {
  readonly kind: string;
  readonly name?: string;
  readonly protected: boolean;
  readonly hasIndexBody: boolean;
  readonly indexBodyEmpty: boolean;
  readonly source?: OdfIndexSourceMeta;
}

export interface OdfBibliographyMarkMeta {
  readonly type?: string;
  readonly identifier?: string;
  readonly author?: string;
  readonly title?: string;
  readonly year?: string;
  readonly isbn?: string;
  readonly url?: string;
  readonly text: string;
}

export interface OdfBibliographyConfiguration {
  readonly prefix?: string;
  readonly suffix?: string;
  readonly numberedEntries?: boolean;
  readonly sortByPosition?: boolean;
  readonly language?: string;
  readonly country?: string;
  readonly sortKeys: readonly { readonly key: string; readonly ascending: boolean }[];
}

export interface OdfIndexCatalog {
  readonly indexes: readonly OdfIndexRecord[];
  readonly bibliographyMarks: readonly OdfBibliographyMarkMeta[];
  readonly bibliographyConfiguration?: OdfBibliographyConfiguration;
}

interface OdfIndexCatalogMutable {
  indexes: OdfIndexRecord[];
  bibliographyMarks: OdfBibliographyMarkMeta[];
  bibliographyConfiguration?: OdfBibliographyConfiguration;
}

function emptyIndexCatalog(): OdfIndexCatalogMutable {
  return { indexes: [], bibliographyMarks: [] };
}

interface ListFrame {
  readonly listId: string;
  readonly styleName: string | undefined;
  readonly level: number;
}

const tx = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.text, name);
const tb = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.table, name);
const dr = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.draw, name);
const sv = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.svg, name);

function repeatCount(v: string | undefined, cap = MAX_REPEAT): number {
  const n = Number.parseInt(v ?? '1', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, cap) : 1;
}

function intAttr(v: string | undefined): number {
  const n = Number.parseInt(v ?? '1', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_REPEAT) : 1;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function parseOdt(bytes: Uint8Array, options: ParseOptions = {}): FlowDocumentIR {
  return parseOdtArchive(readArchive(bytes, options.limits), options);
}

export function parseOdtArchive(archive: Archive, options: ParseOptions = {}): FlowDocumentIR {
  const diag = new DiagnosticCollector();

  assertNotEncryptedOdt(archive);

  if (hasPart(archive, 'mimetype')) {
    const mime = getPartText(archive, 'mimetype').trim();
    if (mime !== '' && !mime.startsWith('application/vnd.oasis.opendocument.text')) {
      throw new DocumentParseError('UNSUPPORTED_FORMAT', `Not an OpenDocument text document (${mime})`, { part: 'mimetype' });
    }
  }
  if (!hasPart(archive, 'content.xml')) {
    throw new DocumentParseError('MISSING_PART', 'Missing package part: content.xml', { part: 'content.xml' });
  }

  const contentRoot = parseXml(getPartText(archive, 'content.xml'), 'content.xml');

  let stylesRoot: XmlElement | undefined;
  if (hasPart(archive, 'styles.xml')) {
    try {
      stylesRoot = parseXml(getPartText(archive, 'styles.xml'), 'styles.xml');
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
      diag.warn(error.code, 'styles.xml', `Optional part could not be parsed: ${error.message}`);
    }
  }

  const sheet = new OdfStyleSheet();
  if (stylesRoot !== undefined) sheet.parseFontDecls(stylesRoot);
  sheet.parseFontDecls(contentRoot);
  if (stylesRoot !== undefined) sheet.parseStyles(stylesRoot, 'styles');
  sheet.parseStyles(contentRoot, 'content');

  const body = childElements(contentRoot, ODF_NS.office, 'body')[0];
  const text = body === undefined ? undefined : childElements(body, ODF_NS.office, 'text')[0];
  if (text === undefined) {
    throw new DocumentParseError('UNSUPPORTED_FORMAT', 'content.xml has no office:body/office:text', { part: 'content.xml' });
  }

  const annotationEndNames = new Set<string>();
  collectAnnotationEndNames(text, annotationEndNames);
  collectAnnotationEndNames(stylesRoot, annotationEndNames);

  const formControls = new Map<string, OdfFormDef>();
  collectOfficeForms(text, formControls);
  collectOfficeForms(stylesRoot, formControls);

  const ctx: OdtCtx = {
    archive,
    styles: sheet,
    diag,
    assets: {},
    footnotes: {},
    comments: {},
    trackedChanges: new Map(),
    activeChanges: [],
    activeAnnotations: [],
    annotationEndNames,
    formControls,
    counters: { footnote: 0, endnote: 0, list: 0, comment: 0, inlineImage: 0 },
    lists: new Map(),
    lastListByStyle: new Map(),
    outlineCounters: [],
    variables: new Map(),
    tableCellBudget: MAX_TABLE_CELLS,
    part: 'content.xml',
    scope: 'content',
    hoist: undefined,
    noteDepth: 0,
    depth: 0,
    pendingPageBreak: false,
    indexCatalog: emptyIndexCatalog(),
  };

  const embeddedFonts =
    options.extractEmbeddedFonts === false
      ? []
      : extractOdfEmbeddedFonts(archive, [stylesRoot, contentRoot], ctx.assets, diag);

  // ---- tracked changes ----------------------------------------------------
  for (const tc of childElements(text, ODF_NS.text, 'tracked-changes')) {
    parseTrackedChanges(tc, ctx);
  }

  // ---- body ---------------------------------------------------------------
  const blocks: BlockNode[] = [];
  const breakpoints: Array<{ index: number; master: string }> = [];
  let contextualRunStart = 0;
  for (const el of text.children) {
    if (el.type !== 'element') continue;
    const isSection = el.ns === ODF_NS.text && el.localName === 'section';
    if (isSection) applyOdfContextualSpacingRange(blocks, contextualRunStart, blocks.length, ctx);
    const master = masterPageOf(el, ctx);
    if (master !== undefined) breakpoints.push({ index: blocks.length, master });
    parseBlockElement(el, ctx, blocks, undefined);
    if (isSection) contextualRunStart = blocks.length;
  }
  applyOdfContextualSpacingRange(blocks, contextualRunStart, blocks.length, ctx);
  flushPendingPageBreak(ctx, blocks);

  // ---- sections / headers / footers ---------------------------------------
  const sections = buildSections(blocks, breakpoints, ctx);

  // ---- metadata / settings ------------------------------------------------
  const hasProtection = hasTextProtection(text);
  const metadata = readMetadata(archive, sheet, diag, contentRoot, hasProtection);
  const { zoomPercent } = readSettings(archive, diag);

  // ---- scripts ------------------------------------------------------------
  const detector = new ScriptDetector();
  for (const s of sections) {
    collectText(s.blocks, detector);
    for (const set of [s.header, s.footer]) {
      if (set === undefined) continue;
      collectText(set.defaultBlocks, detector);
      collectText(set.firstBlocks, detector);
      collectText(set.evenBlocks, detector);
    }
  }
  for (const note of Object.values(ctx.footnotes)) collectText(note.blocks, detector);

  if (sheet.cycleIds.size > 0) {
    diag.warn('STYLE_CYCLE', 'content.xml', `Style inheritance cycle detected: ${[...sheet.cycleIds].join(', ')}`);
  }

  const bibConfig = readBibliographyConfiguration(stylesRoot) ?? readBibliographyConfiguration(contentRoot);
  if (bibConfig !== undefined) ctx.indexCatalog.bibliographyConfiguration = bibConfig;
  const catalog = ctx.indexCatalog;
  if (catalog.indexes.length > 0 || catalog.bibliographyMarks.length > 0) {
    diag.info('ODF_INDEX_CATALOG', 'content.xml', JSON.stringify(catalog));
  }

  const draft: FlowDocumentIR = {
    kind: 'flow',
    format: 'odt',
    metadata,
    fonts: mergeFontDescriptors(sheet.fonts, embeddedFonts),
    detectedScripts: detector.result(),
    assets: ctx.assets,
    diagnostics: [],
    sections,
    footnotes: ctx.footnotes,
    ...(Object.keys(ctx.comments).length > 0 ? { comments: ctx.comments } : {}),
    ...(zoomPercent !== undefined ? { zoomPercent } : {}),
  };

  const violations = collectIRViolations(draft);
  if (violations.length > 0) {
    if (options.strict) throw new IRValidationError(violations);
    for (const v of violations) diag.error('IR_INVARIANT', 'content.xml', v);
  }
  return { ...draft, diagnostics: diag.toArray() };
}

/** Builds the shared block/inline parsing context (used by `.odp` to reuse the ODT paragraph/table/frame parsers). */
export function createOdfContext(archive: Archive, styles: OdfStyleSheet, diag: DiagnosticCollector): OdtCtx {
  return {
    archive,
    styles,
    diag,
    assets: {},
    footnotes: {},
    comments: {},
    trackedChanges: new Map(),
    activeChanges: [],
    activeAnnotations: [],
    annotationEndNames: new Set<string>(),
    formControls: new Map<string, OdfFormDef>(),
    counters: { footnote: 0, endnote: 0, list: 0, comment: 0, inlineImage: 0 },
    lists: new Map(),
    lastListByStyle: new Map(),
    outlineCounters: [],
    variables: new Map(),
    tableCellBudget: MAX_TABLE_CELLS,
    part: 'content.xml',
    scope: 'content',
    hoist: undefined,
    noteDepth: 0,
    depth: 0,
    pendingPageBreak: false,
    indexCatalog: emptyIndexCatalog(),
  };
}

/** Collects every `<office:annotation-end office:name="..."/>` name so unclosed named annotations never leak open. */
function collectAnnotationEndNames(root: XmlElement | undefined, out: Set<string>): void {
  if (root === undefined) return;
  for (const child of root.children) {
    if (child.type !== 'element') continue;
    if (child.ns === ODF_NS.office && child.localName === 'annotation-end') {
      const name = getAttr(child, ODF_NS.office, 'name');
      if (name !== undefined && name !== '') out.add(name);
    } else {
      collectAnnotationEndNames(child, out);
    }
  }
}

/** Parses `<text:tracked-changes>` regions into `ctx.trackedChanges` (ODF 1.3 §5.5). */
function parseTrackedChanges(el: XmlElement, ctx: OdtCtx): void {
  for (const region of childElements(el, ODF_NS.text, 'changed-region')) {
    const id = getAttrLocal(region, 'id');
    if (id === undefined || id === '') continue;
    const delEl = childElements(region, ODF_NS.text, 'deletion')[0];
    const insEl = childElements(region, ODF_NS.text, 'insertion')[0];
    const changeEl = delEl ?? insEl;
    if (changeEl === undefined) continue;
    const info = childElements(changeEl, ODF_NS.office, 'change-info')[0];
    const author = info === undefined ? undefined : childElements(info, ODF_NS.dc, 'creator')[0];
    const date = info === undefined ? undefined : childElements(info, ODF_NS.dc, 'date')[0];
    const authorText = author === undefined ? undefined : textContent(author).trim();
    const dateText = date === undefined ? undefined : textContent(date).trim();
    let deletedText: string | undefined;
    if (delEl !== undefined) {
      const paras = delEl.children
        .filter((c): c is XmlElement => c.type === 'element' && c.ns === ODF_NS.text && (c.localName === 'p' || c.localName === 'h'))
        .map((p) => textContent(p));
      if (paras.length > 0) deletedText = paras.join('\n');
    }
    ctx.trackedChanges.set(id, {
      kind: delEl !== undefined ? 'del' : 'ins',
      ...(authorText !== undefined && authorText !== '' ? { author: authorText } : {}),
      ...(dateText !== undefined && dateText !== '' ? { date: dateText } : {}),
      ...(deletedText !== undefined ? { deletedText } : {}),
    });
  }
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function masterPageOf(el: XmlElement, ctx: OdtCtx): string | undefined {
  if (el.ns === ODF_NS.text && (el.localName === 'p' || el.localName === 'h')) {
    return ctx.styles.resolve('paragraph', tx(el, 'style-name'), 'content').masterPageName;
  }
  if (el.ns === ODF_NS.table && el.localName === 'table') {
    return ctx.styles.resolve('table', tb(el, 'style-name'), 'content').masterPageName;
  }
  return undefined;
}

function dropLeadingPageBreak(blocks: BlockNode[]): BlockNode[] {
  const first = blocks[0];
  if (first === undefined || first.kind !== 'paragraph' || first.pagination.pageBreakBefore !== true) return blocks;
  const { pageBreakBefore: _drop, ...rest } = first.pagination;
  return [{ ...first, pagination: rest }, ...blocks.slice(1)];
}

/**
 * ODF 1.3 §20.251 `style:contextual-spacing`: when two consecutive paragraphs in the same content
 * area both evaluate the attribute as true and share a resolved common paragraph style
 * (`style:parent-style-name` / named style), `fo:margin-top` and `fo:margin-bottom` between them
 * are ignored. Unlike OOXML, ODF otherwise *adds* adjacent margins rather than collapsing them.
 */
function applyOdfContextualSpacingRange(blocks: BlockNode[], start: number, end: number, ctx: OdtCtx): void {
  const lo = Math.max(0, start);
  const hi = Math.min(blocks.length, end);
  for (let i = lo + 1; i < hi; i++) {
    const prev = blocks[i - 1];
    const curr = blocks[i];
    if (prev?.kind !== 'paragraph' || curr?.kind !== 'paragraph') continue;
    if (prev.style.contextualSpacing !== true || curr.style.contextualSpacing !== true) continue;
    const prevKey = ctx.styles.paragraphCommonStyleName(prev.styleId, ctx.scope);
    const currKey = ctx.styles.paragraphCommonStyleName(curr.styleId, ctx.scope);
    if (prevKey === '' || prevKey !== currKey) continue;
    blocks[i - 1] = { ...prev, style: { ...prev.style, spaceAfterPt: 0 } };
    blocks[i] = { ...curr, style: { ...curr.style, spaceBeforePt: 0 } };
  }
}

/** Natural line box of a proportional serif font as a multiple of its size (about 1.15 for common serif faces). */
const NATURAL_LINE_FACTOR = 1.15;
const DEFAULT_TEXT_PT = 12;

/**
 * Estimated height of one paragraph, used only to size header / footer content for dynamic spacing.
 *
 * ODF 1.3 §19.6 `text:anchor-type`: only `as-char` frames sit in the line box and so add to the
 * paragraph height. `char`, `paragraph`, `page` and `frame` anchors float (their `layout` is set by
 * `imageLayoutFromFrame`) and take no flow height, so they are excluded here.
 */
function inlineTextStats(nodes: readonly InlineNode[]): { chars: number; lineBreaks: number; tabGroups: number; maxFontPt: number | undefined; maxImageH: number } {
  let chars = 0;
  let lineBreaks = 0;
  let tabGroups = 0;
  let inTab = false;
  let maxFontPt: number | undefined;
  let maxImageH = 0;
  for (const c of nodes) {
    if (c.kind === 'tab') {
      if (!inTab) {
        tabGroups += 1;
        inTab = true;
      }
      continue;
    }
    inTab = false;
    if (c.kind === 'text') {
      chars += c.text.length;
      if (c.style.fontSizePt !== undefined) maxFontPt = Math.max(maxFontPt ?? 0, c.style.fontSizePt);
    } else if (c.kind === 'field') {
      chars += c.fallbackText.length || 2;
      if (c.style.fontSizePt !== undefined) maxFontPt = Math.max(maxFontPt ?? 0, c.style.fontSizePt);
    } else if (c.kind === 'hyperlink') {
      const sub = inlineTextStats(c.children);
      chars += sub.chars;
      lineBreaks += sub.lineBreaks;
      tabGroups += sub.tabGroups;
      if (sub.maxFontPt !== undefined) maxFontPt = Math.max(maxFontPt ?? 0, sub.maxFontPt);
      maxImageH = Math.max(maxImageH, sub.maxImageH);
    } else if (c.kind === 'break' && c.breakType === 'line') {
      lineBreaks += 1;
    } else if (c.kind === 'image' && c.layout === undefined) {
      maxImageH = Math.max(maxImageH, c.heightPt ?? 0);
    }
  }
  return { chars, lineBreaks, tabGroups, maxFontPt, maxImageH };
}

function paragraphHeightPt(p: ParagraphBlock, contentWidthPt?: number): number {
  const stats = inlineTextStats(p.children);
  const fontPt = stats.maxFontPt ?? p.style.emptyLineFontSizePt ?? DEFAULT_TEXT_PT;
  const natural = fontPt * NATURAL_LINE_FACTOR;
  const rule = p.style.lineHeightRule ?? 'auto';
  let line: number;
  if (rule === 'exact' && p.style.lineHeightPt !== undefined) line = p.style.lineHeightPt;
  else if (rule === 'atLeast' && p.style.lineHeightPt !== undefined) line = Math.max(p.style.lineHeightPt, natural);
  else line = natural * (p.style.lineHeight ?? 1);

  let lines = 1 + stats.lineBreaks;
  if (contentWidthPt !== undefined && contentWidthPt > 0 && stats.chars > 0) {
    const effectiveWidth = Math.max(
      36,
      contentWidthPt - (p.style.indentLeftPt ?? 0) - (p.style.indentRightPt ?? 0),
    );
    const estWidthPt = stats.chars * fontPt * 0.52 + stats.tabGroups * 18;
    lines = Math.max(lines, Math.ceil(estWidthPt / effectiveWidth) + stats.lineBreaks);
  }
  const borderPad =
    (p.style.borders?.top !== undefined ? (p.style.borders.top.widthPt ?? 0.5) + 2 : 0) +
    (p.style.borders?.bottom !== undefined ? (p.style.borders.bottom.widthPt ?? 0.5) + 2 : 0);
  const textH = lines === 1 ? Math.max(line, stats.maxImageH) : line * lines;
  return (p.style.spaceBeforePt ?? 0) + textH + borderPad + (p.style.spaceAfterPt ?? 0);
}

function tableHeightPt(t: TableBlock, contentWidthPt?: number): number {
  let total = 0;
  for (const row of t.rows) {
    let rowH = 0;
    const cellW = contentWidthPt !== undefined && row.cells.length > 0 ? contentWidthPt / row.cells.length : undefined;
    for (const cell of row.cells) {
      const pad = (cell.paddingPt?.top ?? 0) + (cell.paddingPt?.bottom ?? 0);
      rowH = Math.max(rowH, blocksHeightPt(cell.blocks, cellW) + pad);
    }
    total += row.heightRule === 'exact' && row.heightPt !== undefined ? row.heightPt : Math.max(rowH, row.heightPt ?? 0);
  }
  return total;
}

function isCarrierEmptyParagraph(block: BlockNode): boolean {
  if (block.kind !== 'paragraph') return false;
  if ((block.style.spaceBeforePt ?? 0) > 0 || (block.style.spaceAfterPt ?? 0) > 0) return false;
  if (block.children.length === 0) return true;
  return block.children.every((c) => c.kind === 'text' && c.text.length === 0);
}

/**
 * ODF master-page headers/footers always end with an empty `text:p` after a `table:table`
 * (the same schema carrier as ECMA-376 §17.4.38 / §17.10.4). That paragraph is 0pt of
 * header flow height and must not inflate `style:dynamic-spacing` or paint into the body.
 */
function stripTrailingEmptyAfterTable(blocks: readonly BlockNode[]): BlockNode[] {
  if (blocks.length < 2) return [...blocks];
  const last = blocks[blocks.length - 1]!;
  const prev = blocks[blocks.length - 2]!;
  if (prev.kind === 'table' && isCarrierEmptyParagraph(last)) return blocks.slice(0, -1);
  return [...blocks];
}

function blocksHeightPt(blocks: readonly BlockNode[], contentWidthPt?: number): number {
  const measured = stripTrailingEmptyAfterTable(blocks);
  let total = 0;
  for (const b of measured) {
    if (b.kind === 'paragraph') total += paragraphHeightPt(b, contentWidthPt);
    else if (b.kind === 'table') total += tableHeightPt(b, contentWidthPt);
  }
  return total;
}

function buildSections(blocks: BlockNode[], breakpoints: Array<{ index: number; master: string }>, ctx: OdtCtx): DocumentSection[] {
  const sheet = ctx.styles;
  const slices: Array<{ master: MasterPageDef | undefined; blocks: BlockNode[] }> = [];
  let current = sheet.defaultMasterPage;
  let start = 0;
  for (const bp of breakpoints) {
    const next = sheet.masterPages.get(bp.master);
    if (next === undefined || next === current) continue;
    if (bp.index > start) {
      slices.push({ master: current, blocks: blocks.slice(start, bp.index) });
      start = bp.index;
    }
    current = next;
  }
  slices.push({ master: current, blocks: blocks.slice(start) });

  const hfCache = new Map<MasterPageDef, { header?: HeaderFooterSet; footer?: HeaderFooterSet }>();
  const loadHf = (master: MasterPageDef): { header?: HeaderFooterSet; footer?: HeaderFooterSet } => {
    const cached = hfCache.get(master);
    if (cached !== undefined) return cached;
    const build = (def: Record<'defaultBlocks' | 'firstBlocks' | 'evenBlocks', XmlElement | undefined>): HeaderFooterSet | undefined => {
      const out: { defaultBlocks?: BlockNode[]; firstBlocks?: BlockNode[]; evenBlocks?: BlockNode[] } = {};
      for (const k of ['defaultBlocks', 'firstBlocks', 'evenBlocks'] as const) {
        const el = def[k];
        if (el === undefined) continue;
        const list: BlockNode[] = [];
        parseBlocks(el, ctx, list, undefined);
        const cleaned = stripTrailingEmptyAfterTable(list);
        if (cleaned.length > 0) out[k] = cleaned;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const prevPart = ctx.part;
    const prevScope = ctx.scope;
    ctx.part = 'styles.xml';
    ctx.scope = 'styles';
    const header = build({ defaultBlocks: master.header, firstBlocks: master.headerFirst, evenBlocks: master.headerLeft });
    const footer = build({ defaultBlocks: master.footer, firstBlocks: master.footerFirst, evenBlocks: master.footerLeft });
    ctx.part = prevPart;
    ctx.scope = prevScope;
    const result = { ...(header !== undefined ? { header } : {}), ...(footer !== undefined ? { footer } : {}) };
    hfCache.set(master, result);
    return result;
  };

  return slices.map((slice, i) => {
    const layout = slice.master?.layoutName === undefined ? undefined : sheet.pageLayouts.get(slice.master.layoutName);
    const hf = slice.master === undefined ? {} : loadHf(slice.master);
    const contentWidthPt =
      (layout?.widthPt ?? 595.28) - (layout?.margins.left ?? 56.7) - (layout?.margins.right ?? 56.7);
    const contentPt = {
      ...(hf.header?.defaultBlocks !== undefined ? { header: blocksHeightPt(hf.header.defaultBlocks, contentWidthPt) } : {}),
      ...(hf.footer?.defaultBlocks !== undefined ? { footer: blocksHeightPt(hf.footer.defaultBlocks, contentWidthPt) } : {}),
    };
    return {
      id: `section-${i + 1}`,
      pageSetup: buildPageSetup(layout, slice.master, sheet.defaultTabStopPt, contentPt),
      blocks: dropLeadingPageBreak(slice.blocks),
      ...hf,
    };
  });
}

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

const SILENT_BLOCKS: ReadonlySet<string> = new Set([
  'tracked-changes',
  'sequence-decls',
  'variable-decls',
  'user-field-decls',
  'user-field-get',
  'dde-connection-decls',
  'alphabetical-index-auto-mark-file',
  'soft-page-break',
  'table-of-content-source',
  'illustration-index-source',
  'table-index-source',
  'object-index-source',
  'user-index-source',
  'alphabetical-index-source',
  'bibliography-source',
  'change',
  'change-start',
  'change-end',
]);

const BLOCK_CONTAINERS: ReadonlySet<string> = new Set([
  'index-body',
  'index-title',
  'table-of-content',
  'illustration-index',
  'table-index',
  'object-index',
  'user-index',
  'alphabetical-index',
  'bibliography',
]);

const ODF_INDEX_ROOTS: ReadonlySet<string> = new Set([
  'table-of-content',
  'illustration-index',
  'table-index',
  'object-index',
  'user-index',
  'alphabetical-index',
  'bibliography',
]);

function odfBool(value: string | undefined): boolean | undefined {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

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

function readBibliographyConfiguration(root: XmlElement | undefined): OdfBibliographyConfiguration | undefined {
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

function recordOdfIndex(el: XmlElement, ctx: OdtCtx): void {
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

function recordBibliographyMark(el: XmlElement, ctx: OdtCtx): void {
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

function flushPendingPageBreak(ctx: OdtCtx, out: BlockNode[]): void {
  if (!ctx.pendingPageBreak) return;
  ctx.pendingPageBreak = false;
  out.push({ kind: 'pageBreak' });
}

function parseBlocks(parent: XmlElement, ctx: OdtCtx, out: BlockNode[], list: ListFrame | undefined): void {
  let contextualRunStart = out.length;
  for (const el of parent.children) {
    if (el.type !== 'element') continue;
    const isSection = el.ns === ODF_NS.text && el.localName === 'section';
    if (isSection) applyOdfContextualSpacingRange(out, contextualRunStart, out.length, ctx);
    parseBlockElement(el, ctx, out, list);
    if (isSection) contextualRunStart = out.length;
  }
  applyOdfContextualSpacingRange(out, contextualRunStart, out.length, ctx);
  flushPendingPageBreak(ctx, out);
}

export function parseBlockElement(el: XmlElement, ctx: OdtCtx, out: BlockNode[], list: ListFrame | undefined): void {
  if (ctx.depth >= MAX_BLOCK_DEPTH) {
    ctx.diag.warn('DEPTH_LIMIT', ctx.part, 'Block nesting exceeds the supported depth; content skipped', el.qname);
    return;
  }
  ctx.depth += 1;
  try {
    if (el.ns === ODF_NS.text) {
      switch (el.localName) {
        case 'p':
          out.push(...buildParagraph(el, ctx, { list: undefined }));
          return;
        case 'h':
          out.push(...buildParagraph(el, ctx, { heading: true, list: headingOutlineMeta(el, ctx) }));
          return;
        case 'list':
          parseList(el, ctx, out, list);
          return;
        case 'numbered-paragraph':
          parseNumberedParagraph(el, ctx, out);
          return;
        default:
          if (el.localName === 'section') {
            if (tx(el, 'display') === 'none') return;
            const inner: BlockNode[] = [];
            parseBlocks(el, ctx, inner, list);
            out.push(...inner);
            return;
          }
          if (BLOCK_CONTAINERS.has(el.localName)) {
            if (ODF_INDEX_ROOTS.has(el.localName)) recordOdfIndex(el, ctx);
            parseBlocks(el, ctx, out, list);
            return;
          }
          if (SILENT_BLOCKS.has(el.localName)) return;
          break;
      }
    } else if (el.ns === ODF_NS.table) {
      if (el.localName === 'table') {
        flushPendingPageBreak(ctx, out);
        parseTable(el, ctx, out);
        return;
      }
      return; // content-validations etc.
    } else if (el.ns === ODF_NS.draw) {
      if (el.localName === 'frame') {
        flushPendingPageBreak(ctx, out);
        const image = parseFrame(el, ctx);
        if (image !== undefined) {
          out.push({ kind: 'paragraph', style: {}, pagination: {}, children: [image] });
        }
        return;
      }
      return;
    } else if (el.ns === ODF_NS.office) {
      return; // office:forms, office:annotation ...
    }
    // ODF 1.3 Part 3 §3.17: foreign elements with office:process-content="true" descend into children; "false" skips silently.
    const processContent = getAttr(el, ODF_NS.office, 'process-content');
    if (processContent === 'true') {
      parseBlocks(el, ctx, out, list);
      return;
    }
    if (processContent === 'false') {
      return;
    }
    ctx.diag.info('UNSUPPORTED_ELEMENT', ctx.part, 'Unsupported block element ignored', el.qname);
  } finally {
    ctx.depth -= 1;
  }
}

interface ParagraphOptions {
  readonly heading?: boolean;
  readonly list: { readonly meta: ListItemMeta; readonly level: ListLevelDef | undefined } | undefined;
}

function buildParagraph(el: XmlElement, ctx: OdtCtx, opts: ParagraphOptions): BlockNode[] {
  const styleName = tx(el, 'style-name');
  const resolved = ctx.styles.resolve('paragraph', styleName, ctx.scope);
  let paraStyle = { ...paragraphStyleOf(resolved.para) };
  const level = opts.list?.level;
  if (level !== undefined) {
    const mut = paraStyle as { indentLeftPt?: number; firstLineIndentPt?: number };
    if (level.indentLeftPt !== undefined && resolved.para.set.indentLeftPt === undefined) mut.indentLeftPt = level.indentLeftPt;
    if (level.firstLineIndentPt !== undefined && resolved.para.set.firstLineIndentPt === undefined) {
      mut.firstLineIndentPt = level.firstLineIndentPt;
    }
  }
  const baseRun = applyTextLayer({}, resolved.text);

  const savedHoist = ctx.hoist;
  const hoisted: BlockNode[] = [];
  ctx.hoist = hoisted;
  const children: InlineNode[] = [];
  parseInlineChildren(el, ctx, baseRun, children, { lastSpace: true });
  ctx.hoist = savedHoist;

  let headingLevel: ParagraphBlock['headingLevel'];
  if (opts.heading === true) {
    const n = Number.parseInt(tx(el, 'outline-level') ?? '1', 10);
    headingLevel = (Number.isFinite(n) ? Math.min(6, Math.max(1, n)) : 1) as NonNullable<ParagraphBlock['headingLevel']>;
  }

  // ODF 1.3/1.4 Part 3 §5.1.3 / §20.204: an empty text:p still reserves a line box from
  // resolved style:text-properties (fo:font-size, style:font-name / fo:font-family).
  if (children.length === 0 && (baseRun.fontSizePt !== undefined || baseRun.fontFamily !== undefined)) {
    paraStyle = {
      ...paraStyle,
      ...(baseRun.fontSizePt !== undefined ? { emptyLineFontSizePt: baseRun.fontSizePt } : {}),
      ...(baseRun.fontFamily !== undefined && baseRun.fontFamily !== '' ? { emptyLineFontFamily: baseRun.fontFamily } : {}),
    };
  }

  // ODF 1.4 Part 3 §19.501: style:master-page-name on a paragraph style forces a page break
  // and switches the master (section split happens separately in buildSections).
  const pagination = { ...resolved.para.pagination };
  if (ctx.pendingPageBreak) {
    pagination.pageBreakBefore = true;
    ctx.pendingPageBreak = false;
  }
  if (resolved.masterPageName !== undefined && resolved.masterPageName !== '') {
    pagination.pageBreakBefore = true;
  }
  const paragraph: ParagraphBlock = {
    kind: 'paragraph',
    ...(styleName !== undefined ? { styleId: styleName } : {}),
    ...(headingLevel !== undefined ? { headingLevel } : {}),
    ...(opts.list !== undefined ? { list: opts.list.meta } : {}),
    style: paraStyle,
    pagination,
    children,
  };
  if (resolved.para.breakAfterPage === true) ctx.pendingPageBreak = true;
  return [paragraph, ...hoisted];
}

// ---------------------------------------------------------------------------
// Inline content
// ---------------------------------------------------------------------------

interface InlineState {
  lastSpace: boolean;
}

function sameRunStyle(a: RunStyle, b: RunStyle): boolean {
  const ak = Object.keys(a) as Array<keyof RunStyle>;
  if (ak.length !== Object.keys(b).length) return false;
  for (const k of ak) if (a[k] !== b[k]) return false;
  return true;
}

function sameRevision(a: RunRevision | undefined, b: RunRevision | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.kind === b.kind && a.author === b.author && a.date === b.date;
}

function sameCommentIds(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  return a.every((id, i) => id === b[i]);
}

function activeRevisionOf(ctx: OdtCtx): RunRevision | undefined {
  for (let i = ctx.activeChanges.length - 1; i >= 0; i--) {
    const info = ctx.trackedChanges.get(ctx.activeChanges[i]!);
    if (info !== undefined && info.kind === 'ins') {
      return {
        kind: 'ins',
        ...(info.author !== undefined ? { author: info.author } : {}),
        ...(info.date !== undefined ? { date: info.date } : {}),
      };
    }
  }
  return undefined;
}

function pushText(
  out: InlineNode[],
  text: string,
  style: RunStyle,
  revision?: RunRevision,
  commentIds?: readonly string[],
): void {
  const cids = commentIds !== undefined && commentIds.length > 0 ? [...commentIds] : undefined;
  const last = out[out.length - 1];
  if (
    last !== undefined &&
    last.kind === 'text' &&
    sameRunStyle(last.style, style) &&
    sameRevision(last.revision, revision) &&
    sameCommentIds(last.commentIds, cids)
  ) {
    out[out.length - 1] = {
      ...last,
      text: last.text + text,
    };
  } else {
    const run: TextRunNode = {
      kind: 'text',
      text,
      style,
      ...(revision !== undefined ? { revision } : {}),
      ...(cids !== undefined ? { commentIds: cids } : {}),
    };
    out.push(run);
  }
}

function pushNode(out: InlineNode[], node: InlineNode): void {
  if (node.kind === 'text') pushText(out, node.text, node.style, node.revision, node.commentIds);
  else out.push(node);
}

function trailingPlainTextAfter(parent: XmlElement, fromIndex: number): string {
  for (let i = fromIndex + 1; i < parent.children.length; i++) {
    const node = parent.children[i];
    if (node === undefined || node.type !== 'text') break;
    const trimmed = node.text.replace(/^\s+/, '');
    if (trimmed !== '') return trimmed;
  }
  return '';
}

function inlineNodeFromFormDef(def: OdfFormDef, style: RunStyle, skipVisible: boolean): InlineNode {
  if (def.kind === 'checkbox') {
    const odfState = resolveOdfCheckboxState(def.tristate, def.currentState, def.defaultState);
    const formControl: FormControlState = {
      kind: 'checkbox',
      checked: odfState === 'checked',
      odfState,
    };
    const label = def.label ?? '';
    const fallbackText = skipVisible || label === '' ? '' : label;
    return { kind: 'field', fieldType: 'unknown', fallbackText, style, formControl };
  }
  if (def.kind === 'radio') {
    const formControl: FormControlState = {
      kind: 'checkbox',
      checked: def.checked,
      odfState: def.checked ? 'checked' : 'unchecked',
    };
    const label = def.label ?? '';
    const fallbackText = skipVisible || label === '' ? '' : label;
    return { kind: 'field', fieldType: 'unknown', fallbackText, style, formControl };
  }
  if (def.kind === 'listbox') {
    const selected = resolveFormDropdown(def.options, def.resultIdx, def.defaultIdx);
    const fallbackText = skipVisible ? '' : (selected ?? '');
    const formControl: FormControlState = {
      kind: 'dropdown',
      ...(selected !== null ? { selectedText: selected } : {}),
      ...(def.options.length > 0 ? { options: def.options } : {}),
    };
    return { kind: 'field', fieldType: 'unknown', fallbackText, style, formControl };
  }
  if (def.kind === 'combobox') {
    const selected = def.selectedText;
    const fallbackText = skipVisible ? '' : (selected ?? '');
    const formControl: FormControlState = {
      kind: 'dropdown',
      ...(selected !== undefined && selected !== '' ? { selectedText: selected } : {}),
      ...(def.options.length > 0 ? { options: def.options } : {}),
    };
    return { kind: 'field', fieldType: 'unknown', fallbackText, style, formControl };
  }
  const resolved = resolveFormTextValue(def.currentValue, def.defaultValue, def.maxLength);
  const formControl: FormControlState = {
    kind: 'text',
    ...(def.maxLength !== null && def.maxLength !== undefined ? { maxLength: def.maxLength } : {}),
  };
  const fallbackText = skipVisible ? '' : resolved;
  return { kind: 'field', fieldType: 'unknown', fallbackText, style, formControl };
}

function parseDrawControl(
  el: XmlElement,
  parent: XmlElement,
  index: number,
  ctx: OdtCtx,
  style: RunStyle,
  out: InlineNode[],
  state: InlineState,
): void {
  const ref = dr(el, 'control');
  if (ref === undefined) return;
  const def = ctx.formControls.get(ref);
  if (def === undefined) return;
  const trailing = trailingPlainTextAfter(parent, index);
  let skipVisible = false;
  if ((def.kind === 'checkbox' || def.kind === 'radio') && def.label !== undefined && def.label !== '' && trailing.startsWith(def.label)) {
    skipVisible = true;
  } else if (def.kind === 'listbox') {
    const selected = resolveFormDropdown(def.options, def.resultIdx, def.defaultIdx);
    if (selected !== null && trailing.startsWith(selected)) skipVisible = true;
  } else if (def.kind === 'combobox') {
    if (def.selectedText !== undefined && def.selectedText !== '' && trailing.startsWith(def.selectedText)) skipVisible = true;
  } else if (def.kind === 'text') {
    const resolved = resolveFormTextValue(def.currentValue, def.defaultValue, def.maxLength);
    if (resolved !== '' && trailing.startsWith(resolved)) skipVisible = true;
  }
  out.push(inlineNodeFromFormDef(def, style, skipVisible));
  state.lastSpace = false;
}

function parseInlineChildren(parent: XmlElement, ctx: OdtCtx, style: RunStyle, out: InlineNode[], state: InlineState): void {
  const kids = parent.children;
  for (let i = 0; i < kids.length; i++) {
    const node = kids[i];
    if (node === undefined) continue;
    if (node.type === 'text') {
      let t = node.text.replace(/[ \t\r\n]+/g, ' ');
      if (state.lastSpace && t.startsWith(' ')) t = t.slice(1);
      if (t === '') continue;
      state.lastSpace = t.endsWith(' ');
      pushText(out, t, style, activeRevisionOf(ctx), ctx.activeAnnotations);
      continue;
    }
    if (node.type === 'element' && node.ns === ODF_NS.draw && node.localName === 'control') {
      parseDrawControl(node, parent, i, ctx, style, out, state);
      continue;
    }
    parseInlineElement(node, ctx, style, out, state);
  }
}

const FIELD_TYPES: Readonly<Record<string, 'page' | 'numpages' | 'date'>> = {
  'page-number': 'page',
  'page-count': 'numpages',
  date: 'date',
  time: 'date',
  'creation-date': 'date',
  'modification-date': 'date',
  'print-date': 'date',
};

const SILENT_INLINE: ReadonlySet<string> = new Set([
  'soft-page-break',
  'bookmark-end',
  'reference-mark-end',
  'index-entry-bibliography',
]);

function parseInlineElement(el: XmlElement, ctx: OdtCtx, style: RunStyle, out: InlineNode[], state: InlineState): void {
  if (el.ns === ODF_NS.text) {
    const name = el.localName;
    switch (name) {
      case 's': {
        const n = repeatCount(tx(el, 'c'), MAX_SPACES);
        pushText(out, ' '.repeat(n), style, activeRevisionOf(ctx), ctx.activeAnnotations);
        state.lastSpace = false;
        return;
      }
      case 'tab':
        out.push({ kind: 'tab' });
        state.lastSpace = false;
        return;
      case 'line-break':
        out.push({ kind: 'break', breakType: 'line' });
        state.lastSpace = false;
        return;
      case 'span': {
        const spanStyle = tx(el, 'style-name');
        const next = spanStyle === undefined ? style : applyTextLayer(style, ctx.styles.resolve('text', spanStyle, ctx.scope).text);
        parseInlineChildren(el, ctx, next, out, state);
        return;
      }
      case 'a':
        parseLink(el, ctx, style, out, state);
        return;
      case 'bookmark':
      case 'bookmark-start':
      case 'reference-mark':
      case 'reference-mark-start': {
        const bm = tx(el, 'name');
        if (bm !== undefined && bm !== '') out.push({ kind: 'bookmark', name: bm });
        return;
      }
      case 'text-input': {
        const fallback = textContent(el);
        out.push({
          kind: 'field',
          fieldType: 'unknown',
          fallbackText: fallback,
          style,
          formControl: { kind: 'text' },
        });
        state.lastSpace = fallback.endsWith(' ');
        return;
      }
      case 'variable-set': {
        const varName = tx(el, 'name');
        const inlineText = textContent(el);
        const rawVal =
          inlineText !== ''
            ? inlineText
            : (getAttr(el, ODF_NS.office, 'string-value') ?? getAttr(el, ODF_NS.office, 'value') ?? '');
        if (varName !== undefined && varName !== '') ctx.variables.set(varName, rawVal);
        if (tx(el, 'display') === 'none') return;
        if (inlineText !== '') {
          parseInlineChildren(el, ctx, style, out, state);
        } else if (rawVal !== '') {
          pushText(out, rawVal, style, activeRevisionOf(ctx), ctx.activeAnnotations);
          state.lastSpace = rawVal.endsWith(' ');
        }
        return;
      }
      case 'bibliography-mark': {
        recordBibliographyMark(el, ctx);
        parseInlineChildren(el, ctx, style, out, state);
        return;
      }
      case 'variable-get': {
        const inlineText = textContent(el);
        if (inlineText !== '') {
          parseInlineChildren(el, ctx, style, out, state);
          return;
        }
        const varName = tx(el, 'name');
        const val = varName !== undefined ? ctx.variables.get(varName) : undefined;
        if (val !== undefined && val !== '') {
          pushText(out, val, style, activeRevisionOf(ctx), ctx.activeAnnotations);
          state.lastSpace = val.endsWith(' ');
        }
        return;
      }
      case 'note':
        parseNote(el, ctx, out);
        return;
      case 'change': {
        const cid = tx(el, 'change-id');
        const info = cid === undefined ? undefined : ctx.trackedChanges.get(cid);
        if (info !== undefined && info.kind === 'del' && info.deletedText !== undefined && info.deletedText !== '') {
          const rev: RunRevision = {
            kind: 'del',
            ...(info.author !== undefined ? { author: info.author } : {}),
            ...(info.date !== undefined ? { date: info.date } : {}),
          };
          pushText(out, info.deletedText, style, rev, ctx.activeAnnotations);
          state.lastSpace = info.deletedText.endsWith(' ');
        }
        return;
      }
      case 'change-start': {
        const cid = tx(el, 'change-id');
        if (cid !== undefined && cid !== '') ctx.activeChanges.push(cid);
        return;
      }
      case 'change-end': {
        const cid = tx(el, 'change-id');
        if (cid !== undefined) {
          const idx = ctx.activeChanges.lastIndexOf(cid);
          if (idx !== -1) ctx.activeChanges.splice(idx, 1);
        }
        return;
      }
      default:
        break;
    }
    const field = FIELD_TYPES[name];
    if (field !== undefined) {
      const fallback = textContent(el).trim();
      const numFormat = getAttr(el, ODF_NS.style, 'num-format');
      out.push({
        kind: 'field',
        fieldType: field,
        fallbackText: fallback === '' && field === 'page' ? '1' : fallback,
        style,
        ...(numFormat !== undefined && numFormat !== '' ? { numberFormat: numFormat } : {}),
      });
      state.lastSpace = false;
      return;
    }
    if (SILENT_INLINE.has(name)) return;
    // Everything else (text:ruby, text:meta, fields, ...) keeps its text content.
    parseInlineChildren(el, ctx, style, out, state);
    return;
  }

  if (el.ns === ODF_NS.draw) {
    switch (el.localName) {
      case 'frame': {
        const image = parseFrame(el, ctx);
        if (image !== undefined) {
          out.push(image);
          state.lastSpace = false;
        }
        return;
      }
      case 'custom-shape':
      case 'text-box':
        hoistBlocks(el, ctx);
        return;
      case 'control':
        return;
      default:
        ctx.diag.info('UNSUPPORTED_DRAWING', ctx.part, 'Unsupported drawing element ignored', el.qname);
        return;
    }
  }

  if (el.ns === ODF_NS.office) {
    if (el.localName === 'annotation') {
      parseAnnotation(el, ctx, out);
      return;
    }
    if (el.localName === 'annotation-end') {
      const name = getAttr(el, ODF_NS.office, 'name');
      if (name !== undefined) {
        const idx = ctx.activeAnnotations.lastIndexOf(name);
        if (idx !== -1) ctx.activeAnnotations.splice(idx, 1);
      }
      return;
    }
    return;
  }

  if (el.ns === LOEXT_NS && el.localName === 'content-control') {
    if (getAttr(el, LOEXT_NS, 'checkbox') === 'true') {
      const checked = getAttr(el, LOEXT_NS, 'checked') === 'true';
      const fallback = textContent(el);
      out.push({
        kind: 'field',
        fieldType: 'unknown',
        fallbackText: fallback,
        style,
        formControl: {
          kind: 'checkbox',
          checked,
          odfState: checked ? 'checked' : 'unchecked',
        },
      });
      state.lastSpace = fallback.endsWith(' ');
      return;
    }
    parseInlineChildren(el, ctx, style, out, state);
    return;
  }

  // ODF 1.3 Part 3 §3.17: inside text content, foreign elements default to office:process-content="true" unless explicitly "false".
  const processContent = getAttr(el, ODF_NS.office, 'process-content');
  if (processContent === 'false') {
    return;
  }
  if (processContent === 'true' || (processContent === undefined && !(Object.values(ODF_NS) as readonly (string | null)[]).includes(el.ns))) {
    parseInlineChildren(el, ctx, style, out, state);
    return;
  }

  ctx.diag.info('UNSUPPORTED_ELEMENT', ctx.part, 'Unsupported inline element ignored', el.qname);
}

/** Paragraphs inside text boxes / shapes become blocks that follow the host paragraph. */
function hoistBlocks(el: XmlElement, ctx: OdtCtx): void {
  if (ctx.hoist === undefined) return;
  const target = ctx.hoist;
  const saved = ctx.depth;
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    if (child.ns === ODF_NS.text) parseBlockElement(child, ctx, target, undefined);
    else if (child.ns === ODF_NS.draw && child.localName === 'text-box') hoistBlocks(child, ctx);
  }
  ctx.depth = saved;
}

function parseLink(el: XmlElement, ctx: OdtCtx, style: RunStyle, out: InlineNode[], state: InlineState): void {
  const raw = getAttr(el, ODF_NS.xlink, 'href');
  const safe = sanitizeHref(raw);
  const linkStyleName = tx(el, 'style-name');
  const linkStyle = linkStyleName === undefined ? style : applyTextLayer(style, ctx.styles.resolve('text', linkStyleName, ctx.scope).text);
  const children: InlineNode[] = [];
  parseInlineChildren(el, ctx, linkStyle, children, state);
  if (safe === null) {
    if (raw !== undefined && raw.trim() !== '') {
      ctx.diag.warn('UNSAFE_HREF', ctx.part, 'Unsafe or unsupported link target removed', 'text:a');
    }
    for (const c of children) pushNode(out, c);
    return;
  }
  if (children.length === 0) return;
  const title = getAttr(el, ODF_NS.office, 'title');
  out.push({
    kind: 'hyperlink',
    href: safe,
    external: !safe.startsWith('#'),
    ...(title !== undefined && title !== '' ? { tooltip: title } : {}),
    children,
  });
}

function parseNote(el: XmlElement, ctx: OdtCtx, out: InlineNode[]): void {
  if (ctx.noteDepth > 0) {
    ctx.diag.info('NESTED_NOTE', ctx.part, 'Nested footnote ignored', 'text:note');
    return;
  }
  const kind = tx(el, 'note-class') === 'endnote' ? 'endnote' : 'footnote';
  const n = kind === 'footnote' ? ++ctx.counters.footnote : ++ctx.counters.endnote;
  const id = `${kind === 'footnote' ? 'fn' : 'en'}${n}`;
  const citation = childElements(el, ODF_NS.text, 'note-citation')[0];
  const body = childElements(el, ODF_NS.text, 'note-body')[0];
  const labelAttr = citation === undefined ? undefined : tx(citation, 'label')?.trim();
  const labelText = citation === undefined ? '' : textContent(citation).trim();
  const label = labelAttr !== undefined && labelAttr !== '' ? labelAttr : labelText;
  const customMark = labelAttr !== undefined && labelAttr !== '' && !/^\d+$/.test(labelAttr);
  const marker = label !== '' ? label : String(n);

  const blocks: BlockNode[] = [];
  if (body !== undefined) {
    ctx.noteDepth += 1;
    const savedHoist = ctx.hoist;
    ctx.hoist = undefined;
    parseBlocks(body, ctx, blocks, undefined);
    ctx.hoist = savedHoist;
    ctx.noteDepth -= 1;
  }
  ctx.footnotes[id] = { id, kind, blocks };
  out.push({
    kind: 'footnoteRef',
    noteId: id,
    noteKind: kind,
    marker,
    ...(customMark ? { customMark: true } : {}),
  });
}

/** Parses an ODF `<office:annotation>` into `ctx.comments` and links it to range or preceding runs. */
function parseAnnotation(el: XmlElement, ctx: OdtCtx, out: InlineNode[]): void {
  const named = getAttr(el, ODF_NS.office, 'name');
  const id = named !== undefined && named !== '' ? named : `c${++ctx.counters.comment}`;
  const authorEl = childElements(el, ODF_NS.dc, 'creator')[0];
  const dateEl = childElements(el, ODF_NS.dc, 'date')[0];
  const dateStringEl = childElements(el, ODF_NS.meta, 'date-string')[0];
  const initialsEl = childElements(el, ODF_NS.meta, 'creator-initials')[0];
  const resolved = getAttr(el, LOEXT_NS, 'resolved') === 'true';
  const parentName = getAttr(el, LOEXT_NS, 'parent-name');
  const author = authorEl === undefined ? undefined : textContent(authorEl).trim();
  const rawDate = dateEl === undefined ? '' : textContent(dateEl).trim();
  const rawDateStr = dateStringEl === undefined ? '' : textContent(dateStringEl).trim();
  const date = rawDate !== '' ? rawDate : (rawDateStr !== '' ? rawDateStr : undefined);
  const initials = initialsEl === undefined ? undefined : textContent(initialsEl).trim();
  const text = childElements(el, ODF_NS.text, 'p')
    .map((p) => textContent(p))
    .join('\n')
    .trim();
  ctx.comments[id] = {
    id,
    text,
    ...(author !== undefined && author !== '' ? { author } : {}),
    ...(initials !== undefined && initials !== '' ? { initials } : {}),
    ...(date !== undefined && date !== '' ? { date } : {}),
    ...(parentName !== undefined && parentName !== '' ? { parentId: parentName } : {}),
    ...(resolved ? { resolved: true } : {}),
  };
  if (named !== undefined && named !== '' && ctx.annotationEndNames.has(named)) {
    ctx.activeAnnotations.push(id);
  } else {
    // Point annotation (or named annotation without a matching annotation-end): attach to the immediately preceding text run if one exists.
    for (let i = out.length - 1; i >= 0; i--) {
      const node = out[i];
      if (node !== undefined && node.kind === 'text') {
        const prev = node.commentIds ?? [];
        if (!prev.includes(id)) {
          out[i] = { ...node, commentIds: [...prev, id] };
        }
        break;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

const DECODABLE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/bmp',
  'image/avif',
]);

function detectOdfImageMime(bytes: Uint8Array, fileName: string, hintMime?: string): string {
  const base = detectImageMime(bytes, fileName);
  if (base !== 'application/octet-stream') return base;
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70 &&
    bytes[8] === 0x61 && bytes[9] === 0x76 && bytes[10] === 0x69 && (bytes[11] === 0x66 || bytes[11] === 0x73)
  ) {
    return 'image/avif';
  }
  const dot = fileName.lastIndexOf('.');
  if (dot !== -1 && fileName.slice(dot + 1).toLowerCase() === 'avif') return 'image/avif';
  // Detect inline SVG payloads when no filename extension is available.
  let head = '';
  const limit = Math.min(bytes.length, 256);
  for (let i = 0; i < limit; i++) head += String.fromCharCode(bytes[i] as number);
  const trimmedHead = head.trimStart();
  if (trimmedHead.startsWith('<svg') || (trimmedHead.startsWith('<?xml') && trimmedHead.includes('<svg'))) {
    return 'image/svg+xml';
  }
  if (hintMime !== undefined && DECODABLE_IMAGE_MIMES.has(hintMime)) return hintMime;
  return base;
}

function decodeBase64(raw: string): Uint8Array | undefined {
  const cleaned = raw.replace(/\s+/g, '');
  if (cleaned === '') return undefined;
  try {
    const bin = atob(cleaned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return undefined;
  }
}

interface ImageCandidate {
  readonly id?: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly fileName?: string;
}

function inspectImage(image: XmlElement, ctx: OdtCtx, deferredWarnings: Array<() => void>): ImageCandidate | undefined {
  const hintMime = dr(image, 'mime-type');
  const href = getAttr(image, ODF_NS.xlink, 'href');
  if (href !== undefined && href !== '') {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) || href.startsWith('//')) {
      deferredWarnings.push(() => ctx.diag.warn('EXTERNAL_IMAGE', ctx.part, 'Linked (external) images are not loaded', 'draw:image'));
      return undefined;
    }
    let path = href.replace(/^(\.\/)+/, '');
    try {
      path = decodeURIComponent(path);
    } catch {
      // keep the raw spelling
    }
    try {
      path = normalizeEntryName(path);
    } catch {
      deferredWarnings.push(() => ctx.diag.warn('UNSAFE_PATH', ctx.part, `Image path ${JSON.stringify(href)} is not allowed`, 'draw:image'));
      return undefined;
    }
    if (!hasPart(ctx.archive, path)) {
      deferredWarnings.push(() => ctx.diag.warn('MISSING_PART', ctx.part, `Image part ${path} is missing`, 'draw:image'));
      return undefined;
    }
    const id = `img:${path}`;
    const existing = ctx.assets[id];
    if (existing !== undefined) {
      return {
        id,
        mimeType: existing.mimeType,
        bytes: existing.bytes,
        ...(existing.fileName !== undefined ? { fileName: existing.fileName } : {}),
      };
    }
    const bytes = getPartBytes(ctx.archive, path);
    const fileName = path.slice(path.lastIndexOf('/') + 1);
    return { id, mimeType: detectOdfImageMime(bytes, fileName, hintMime), bytes, fileName };
  }

  const binEl = childElements(image, ODF_NS.office, 'binary-data')[0];
  if (binEl === undefined) return undefined;
  const bytes = decodeBase64(textContent(binEl));
  if (bytes === undefined || bytes.length === 0) return undefined;
  return { mimeType: detectOdfImageMime(bytes, '', hintMime), bytes };
}

function commitImage(candidate: ImageCandidate, ctx: OdtCtx): string {
  const id = candidate.id ?? `img:inline-${++ctx.counters.inlineImage}`;
  if (ctx.assets[id] === undefined) {
    ctx.assets[id] = {
      id,
      mimeType: candidate.mimeType,
      bytes: candidate.bytes,
      ...(candidate.fileName !== undefined ? { fileName: candidate.fileName } : {}),
    };
  }
  return id;
}

/** Loads a package `xlink:href` or inline `office:binary-data` image into `ctx.assets`. */
export function registerOdfImageAsset(ctx: OdtCtx, href: string | undefined, binaryBase64?: string): string | undefined {
  if (href !== undefined && href !== '') {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) || href.startsWith('//')) return undefined;
    let path = href.replace(/^(\.\/)+/, '');
    try {
      path = decodeURIComponent(path);
    } catch {
      // keep the raw spelling
    }
    try {
      path = normalizeEntryName(path);
    } catch {
      return undefined;
    }
    if (!hasPart(ctx.archive, path)) return undefined;
    const id = `img:${path}`;
    const existing = ctx.assets[id];
    if (existing !== undefined) return id;
    const bytes = getPartBytes(ctx.archive, path);
    const fileName = path.slice(path.lastIndexOf('/') + 1);
    ctx.assets[id] = { id, mimeType: detectOdfImageMime(bytes, fileName), bytes, fileName };
    return id;
  }
  if (binaryBase64 === undefined || binaryBase64 === '') return undefined;
  const bytes = decodeBase64(binaryBase64);
  if (bytes === undefined || bytes.length === 0) return undefined;
  const id = `img:inline-${++ctx.counters.inlineImage}`;
  ctx.assets[id] = { id, mimeType: detectOdfImageMime(bytes, ''), bytes };
  return id;
}

/** Raster print size in pt: native JFIF / PNG `pHYs` density, else CSS `px` at 96 dpi (`parseOdfLengthPt('1px')`). */
export function rasterSizePt(bytes: Uint8Array): { widthPt: number; heightPt: number } | undefined {
  const px = rasterPixelSize(bytes);
  if (px === undefined) return undefined;
  const dpiX = px.dpiX !== undefined && px.dpiX > 0 ? px.dpiX : 96;
  const dpiY = px.dpiY !== undefined && px.dpiY > 0 ? px.dpiY : 96;
  return { widthPt: (px.width * 72) / dpiX, heightPt: (px.height * 72) / dpiY };
}

/** Resolves an embedded-object `xlink:href` (`./Object 1`) to its `…/content.xml` part path inside the package. */
function objectContentPath(href: string): string | undefined {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) || href.startsWith('//')) return undefined;
  let path = href.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep the raw spelling
  }
  try {
    return `${normalizeEntryName(path)}/content.xml`;
  } catch {
    return undefined;
  }
}

/** Parses an embedded `draw:object`: MathML formula objects become `MathNode`, chart objects become `ChartNode`. */
function parseEmbeddedObject(
  obj: XmlElement,
  ctx: OdtCtx,
  frameDims: { widthPt?: number; heightPt?: number; alt?: string },
): MathNode | ChartNode | undefined {
  const href = getAttr(obj, ODF_NS.xlink, 'href');
  if (href === undefined || href === '') return undefined;
  const path = objectContentPath(href);
  if (path === undefined || !hasPart(ctx.archive, path)) return undefined;
  const xml = getPartText(ctx.archive, path);
  let root: XmlElement;
  try {
    root = parseXml(xml, path);
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    ctx.diag.warn(error.code, path, `Embedded object could not be parsed: ${error.message}`, 'draw:object');
    return undefined;
  }
  const math = sanitizeOdfMathMl(root);
  if (math !== undefined) return math;
  return parseOdfChart(xml, frameDims);
}

/**
 * Frame offsets from `svg:x` / `svg:y`. `ImageNode.layout` in types.ts has no offset fields, so
 * these travel as extra properties for the HTML renderer (ODF 1.3 §20.298 / §20.327).
 */
type OdfImageLayout = NonNullable<ImageNode['layout']> & {
  readonly offsetXPt?: number;
  readonly offsetYPt?: number;
};

function roundLayoutPt(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * ODF 1.3 §20.298: `style:horizontal-pos="from-left"|"from-inside"` uses `svg:x`.
 * ODF 1.3 §20.327: `style:vertical-pos="from-top"` uses `svg:y`.
 */
function frameOffsets(frame: XmlElement, g: GraphicLayer | undefined): { offsetXPt?: number; offsetYPt?: number } {
  const hPos = g?.horizontalPos;
  const vPos = g?.verticalPos;
  const xPt = parseOdfLengthPt(sv(frame, 'x'));
  const yPt = parseOdfLengthPt(sv(frame, 'y'));
  const offsetXPt =
    (hPos === 'from-left' || hPos === 'from-inside') && xPt !== undefined && xPt !== 0
      ? roundLayoutPt(xPt)
      : undefined;
  const offsetYPt =
    vPos === 'from-top' && yPt !== undefined && yPt !== 0 ? roundLayoutPt(yPt) : undefined;
  return {
    ...(offsetXPt !== undefined ? { offsetXPt } : {}),
    ...(offsetYPt !== undefined ? { offsetYPt } : {}),
  };
}

/**
 * ODF 1.3 §20.393 `style:wrap` + §19.6 `text:anchor-type`: `as-char` stays in the line box;
 * other anchors are floating figures whose wrap mode maps onto IR `ImageNode.layout`.
 *
 * `wrapDistancePt` is always set (0 when `fo:margin-*` is absent) so the renderer can replace
 * UA float margins with the spec wrap distance instead of the DOCX-oriented 1rem default.
 */
function imageLayoutFromFrame(frame: XmlElement, ctx: OdtCtx): OdfImageLayout | undefined {
  const anchor = getAttr(frame, ODF_NS.text, 'anchor-type');
  if (anchor === undefined || anchor === 'as-char') return undefined;
  const styleName = dr(frame, 'style-name');
  const g: GraphicLayer | undefined = ctx.styles.resolve('graphic', styleName, ctx.scope).graphic;
  const wrap = g?.wrap ?? 'parallel';
  const dist = g?.wrapDistancePt;
  const distField = { wrapDistancePt: dist !== undefined && dist > 0 ? dist : 0 };
  const offsets = frameOffsets(frame, g);
  if (wrap === 'none') {
    return { wrap: 'topAndBottom', ...wrapAlign(g?.horizontalPos), ...distField, ...offsets };
  }
  if (wrap === 'run-through') {
    return {
      wrap: 'through',
      ...wrapAlign(g?.horizontalPos),
      ...(g?.runThrough === 'background' ? { behindText: true } : {}),
      ...distField,
      ...offsets,
    };
  }
  // left / right / parallel / dynamic / biggest → square wrap (paginator floats square/tight).
  const align =
    wrap === 'right' ? ('right' as const) : wrap === 'left' ? ('left' as const) : wrapAlign(g?.horizontalPos).align;
  return { wrap: 'square', ...(align !== undefined ? { align } : {}), ...distField, ...offsets };
}

function wrapAlign(horizontalPos: string | undefined): { align?: 'left' | 'center' | 'right' } {
  if (horizontalPos === 'right' || horizontalPos === 'outside') return { align: 'right' };
  if (horizontalPos === 'center') return { align: 'center' };
  if (horizontalPos === 'left' || horizontalPos === 'inside' || horizontalPos === 'from-left' || horizontalPos === 'from-inside') {
    return { align: 'left' };
  }
  return {};
}

export function parseFrame(frame: XmlElement, ctx: OdtCtx): ImageNode | MathNode | ChartNode | undefined {
  const desc = childElements(frame, ODF_NS.svg, 'desc')[0];
  const title = childElements(frame, ODF_NS.svg, 'title')[0];
  const descText = desc === undefined ? '' : textContent(desc).trim();
  const titleText = title === undefined ? '' : textContent(title).trim();
  const widthPt = parseOdfLengthPt(sv(frame, 'width'));
  const heightPt = parseOdfLengthPt(sv(frame, 'height'));
  const alt = descText !== '' ? descText : titleText;

  // Prefer rich representation (`draw:object`: MathML formula or ODF chart) over fallback `draw:image`.
  for (const c of frame.children) {
    if (c.type === 'element' && c.ns === ODF_NS.draw && c.localName === 'object') {
      const rich = parseEmbeddedObject(c, ctx, {
        ...(widthPt !== undefined ? { widthPt } : {}),
        ...(heightPt !== undefined ? { heightPt } : {}),
        ...(alt !== '' ? { alt } : {}),
      });
      if (rich !== undefined) return rich;
    }
  }

  const images = childElements(frame, ODF_NS.draw, 'image');
  let node: ImageNode | undefined;
  if (images.length > 0) {
    const deferredWarnings: Array<() => void> = [];
    let firstValid: ImageCandidate | undefined;
    let chosen: ImageCandidate | undefined;
    for (const imageEl of images) {
      const cand = inspectImage(imageEl, ctx, deferredWarnings);
      if (cand === undefined) continue;
      if (firstValid === undefined) firstValid = cand;
      if (DECODABLE_IMAGE_MIMES.has(cand.mimeType)) {
        chosen = cand;
        break;
      }
    }
    chosen ??= firstValid;
    if (chosen !== undefined) {
      const assetId = commitImage(chosen, ctx);
      const desc = childElements(frame, ODF_NS.svg, 'desc')[0];
      const title = childElements(frame, ODF_NS.svg, 'title')[0];
      const descText = desc === undefined ? '' : textContent(desc).trim();
      const titleText = title === undefined ? '' : textContent(title).trim();
      const widthPt = parseOdfLengthPt(sv(frame, 'width'));
      const heightPt = parseOdfLengthPt(sv(frame, 'height'));
      const layout = imageLayoutFromFrame(frame, ctx);
      node = {
        kind: 'image',
        assetId,
        alt: descText !== '' ? descText : titleText,
        ...(titleText !== '' ? { title: titleText } : {}),
        ...(widthPt !== undefined ? { widthPt } : {}),
        ...(heightPt !== undefined ? { heightPt } : {}),
        ...(layout !== undefined ? { layout } : {}),
      };
      if (layout === undefined && getAttr(frame, ODF_NS.text, 'anchor-type') !== undefined && getAttr(frame, ODF_NS.text, 'anchor-type') !== 'as-char') {
        ctx.diag.info('FLOATING_IMAGE_INLINED', ctx.part, 'Floating images are rendered inline', 'draw:frame');
      }
    } else {
      for (const warn of deferredWarnings) warn();
    }
  }
  for (const c of frame.children) {
    if (c.type !== 'element' || c.ns !== ODF_NS.draw) continue;
    if (c.localName === 'text-box') hoistBlocks(c, ctx);
    else if (c.localName === 'object' || c.localName === 'object-ole' || c.localName === 'plugin') {
      ctx.diag.info('UNSUPPORTED_DRAWING', ctx.part, 'Embedded objects are not rendered', `draw:${c.localName}`);
    }
  }
  return node;
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

function alpha(n: number, upper: boolean): string {
  let s = '';
  let v = n;
  while (v > 0) {
    v -= 1;
    s = String.fromCharCode((upper ? 65 : 97) + (v % 26)) + s;
    v = Math.floor(v / 26);
  }
  return s;
}

function roman(n: number, upper: boolean): string {
  const table: Array<[number, string]> = [
    [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
  ];
  let s = '';
  let v = n;
  for (const [value, sym] of table) {
    while (v >= value) {
      s += sym;
      v -= value;
    }
  }
  return upper ? s.toUpperCase() : s;
}

function formatNumber(n: number, fmt: string): string {
  if (n < 1) return String(n);
  switch (fmt) {
    case 'a':
      return alpha(n, false);
    case 'A':
      return alpha(n, true);
    case 'i':
      return n < 4000 ? roman(n, false) : String(n);
    case 'I':
      return n < 4000 ? roman(n, true) : String(n);
    default:
      return String(n);
  }
}

function levelDefOf(ctx: OdtCtx, styleName: string | undefined, level: number): ListLevelDef | undefined {
  const style = ctx.styles.listStyle(styleName, ctx.scope);
  if (style === undefined) return undefined;
  const exact = style.levels.get(level);
  if (exact !== undefined) return exact;
  for (let l = level - 1; l >= 0; l--) {
    const d = style.levels.get(l);
    if (d !== undefined) return d;
  }
  return undefined;
}

/**
 * Run formatting of a list level's label (ODF 1.4 Part 3 §16.34 text:list-level-style-number): the named
 * text style from `text:style-name`, then the level's own `style:text-properties`. The label's font size
 * sets the height of the first line of the item, so a large chapter number (for example 96pt) is part of
 * the line box even though the heading text is small.
 */
function listLevelMarkerStyle(ctx: OdtCtx, def: ListLevelDef | undefined): RunStyle | undefined {
  if (def === undefined) return undefined;
  let style: RunStyle = {};
  if (def.textStyleName !== undefined) {
    style = applyTextLayer(style, ctx.styles.resolve('text', def.textStyleName, ctx.scope).text);
  }
  if (def.textLayer !== undefined) style = applyTextLayer(style, def.textLayer);
  return Object.keys(style).length > 0 ? style : undefined;
}

function listMetaFor(ctx: OdtCtx, frame: ListFrame, counters: number[], styleName: string | undefined): { meta: ListItemMeta; level: ListLevelDef | undefined } {
  const def = levelDefOf(ctx, styleName, frame.level);
  const markerStyle = listLevelMarkerStyle(ctx, def);
  if (def === undefined || def.kind !== 'number') {
    return {
      meta: {
        listId: frame.listId,
        level: frame.level,
        ordered: false,
        markerText: def?.kind === 'bullet' ? def.bulletChar : '•',
        ...(markerStyle !== undefined ? { markerStyle } : {}),
      },
      level: def,
    };
  }
  const parts: string[] = [];
  const from = Math.max(0, frame.level - def.displayLevels + 1);
  for (let l = from; l <= frame.level; l++) {
    const d = levelDefOf(ctx, styleName, l) ?? def;
    parts.push(formatNumber(counters[l] ?? d.startValue, l === frame.level ? def.numFormat : d.numFormat));
  }
  const ordered = def.numFormat !== '';
  const marker = ordered ? `${def.prefix}${parts.join('.')}${def.suffix}` : `${def.prefix}${def.suffix}`;
  return {
    meta: {
      listId: frame.listId,
      level: frame.level,
      ordered,
      markerText: marker,
      ...(markerStyle !== undefined ? { markerStyle } : {}),
    },
    level: def,
  };
}

function headingOutlineMeta(el: XmlElement, ctx: OdtCtx): ParagraphOptions['list'] {
  if (tx(el, 'is-list-header') === 'true') return undefined;
  const outlineStyle = ctx.styles.outlineStyle;
  if (outlineStyle === undefined) return undefined;
  const styleName = tx(el, 'style-name');
  if (styleName !== undefined && ctx.styles.resolve('paragraph', styleName, ctx.scope).listStyleName !== undefined) {
    return undefined;
  }
  const rawLvl = Number.parseInt(tx(el, 'outline-level') ?? '1', 10);
  const level = Number.isFinite(rawLvl) && rawLvl >= 1 ? Math.min(rawLvl, 10) - 1 : 0;
  const def = outlineStyle.levels.get(level);
  if (def === undefined || def.numFormat === '') return undefined;

  const restart = tx(el, 'restart-numbering') === 'true';
  const override = Number.parseInt(tx(el, 'start-value') ?? '', 10);
  const counters = ctx.outlineCounters;
  counters.length = level + 1;
  const prev = restart ? undefined : counters[level];
  const value = Number.isFinite(override) ? override : prev === undefined ? def.startValue : prev + 1;
  counters[level] = value;

  const parts: string[] = [];
  const from = Math.max(0, level - def.displayLevels + 1);
  for (let l = from; l <= level; l++) {
    const d = outlineStyle.levels.get(l) ?? def;
    parts.push(formatNumber(counters[l] ?? d.startValue, l === level ? def.numFormat : d.numFormat));
  }
  const markerText = `${def.prefix}${parts.join('.')}${def.suffix}`;
  const markerStyle = listLevelMarkerStyle(ctx, def);
  return {
    meta: {
      listId: '__outline__',
      level,
      ordered: true,
      markerText,
      start: value,
      ...(markerStyle !== undefined ? { markerStyle } : {}),
    },
    level: def,
  };
}

function parseNumberedParagraph(el: XmlElement, ctx: OdtCtx, out: BlockNode[]): void {
  const styleName = tx(el, 'style-name');
  const listId = tx(el, 'list-id') ?? styleName ?? 'numbered-para-default';
  const rawLvl = Number.parseInt(tx(el, 'level') ?? '1', 10);
  const level = Number.isFinite(rawLvl) && rawLvl >= 1 ? Math.min(rawLvl, 10) - 1 : 0;
  let counters = ctx.lists.get(listId);
  if (counters === undefined) {
    counters = [];
    ctx.lists.set(listId, counters);
  }
  const def = levelDefOf(ctx, styleName, level);
  const override = Number.parseInt(tx(el, 'start-value') ?? '', 10);
  counters.length = level + 1;
  const prev = counters[level];
  const value = Number.isFinite(override) ? override : prev === undefined ? (def?.startValue ?? 1) : prev + 1;
  counters[level] = value;

  for (const c of el.children) {
    if (c.type !== 'element' || c.ns !== ODF_NS.text) continue;
    if (c.localName === 'p' || c.localName === 'h') {
      const paraStyle = ctx.styles.resolve('paragraph', tx(c, 'style-name'), ctx.scope);
      const effectiveStyle = styleName ?? paraStyle.listStyleName;
      const frame: ListFrame = { listId, styleName: effectiveStyle, level };
      out.push(...buildParagraph(c, ctx, { ...(c.localName === 'h' ? { heading: true } : {}), list: listMetaFor(ctx, frame, counters, effectiveStyle) }));
    }
  }
}

function parseList(el: XmlElement, ctx: OdtCtx, out: BlockNode[], parent: ListFrame | undefined): void {
  const ownStyle = tx(el, 'style-name');
  let frame: ListFrame;
  if (parent === undefined) {
    const xmlId = getAttr(el, ODF_NS.xml, 'id');
    const cont = tx(el, 'continue-list');
    let id: string;
    if (cont !== undefined && ctx.lists.has(cont)) id = cont;
    else if (tx(el, 'continue-numbering') === 'true' && ownStyle !== undefined && ctx.lastListByStyle.has(ownStyle)) {
      id = ctx.lastListByStyle.get(ownStyle) as string;
    } else id = xmlId ?? `list-${++ctx.counters.list}`;
    let counters = ctx.lists.get(id);
    if (counters === undefined) {
      counters = [];
      ctx.lists.set(id, counters);
    }
    if (xmlId !== undefined && !ctx.lists.has(xmlId)) ctx.lists.set(xmlId, counters);
    if (ownStyle !== undefined) ctx.lastListByStyle.set(ownStyle, id);
    frame = { listId: id, styleName: ownStyle, level: 0 };
  } else {
    frame = { listId: parent.listId, styleName: ownStyle ?? parent.styleName, level: parent.level + 1 };
  }
  const counters = ctx.lists.get(frame.listId) as number[];

  for (const item of el.children) {
    if (item.type !== 'element' || item.ns !== ODF_NS.text) continue;
    const isHeader = item.localName === 'list-header';
    if (item.localName !== 'list-item' && !isHeader) continue;

    let value: number | undefined;
    if (!isHeader) {
      const def = levelDefOf(ctx, frame.styleName, frame.level);
      const override = Number.parseInt(tx(item, 'start-value') ?? '', 10);
      counters.length = frame.level + 1;
      const prev = counters[frame.level];
      value = Number.isFinite(override) ? override : prev === undefined ? (def?.startValue ?? 1) : prev + 1;
      counters[frame.level] = value;
    }

    let first = !isHeader;
    for (const c of item.children) {
      if (c.type !== 'element') continue;
      if (c.ns === ODF_NS.text && c.localName === 'list') {
        parseList(c, ctx, out, frame);
      } else if (c.ns === ODF_NS.text && (c.localName === 'p' || c.localName === 'h')) {
        if (first) {
          first = false;
          const paraStyle = ctx.styles.resolve('paragraph', tx(c, 'style-name'), ctx.scope);
          const styleName = frame.styleName ?? paraStyle.listStyleName;
          out.push(...buildParagraph(c, ctx, { ...(c.localName === 'h' ? { heading: true } : {}), list: listMetaFor(ctx, frame, counters, styleName) }));
        } else {
          parseBlockElement(c, ctx, out, frame);
        }
      } else {
        parseBlockElement(c, ctx, out, frame);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

function emptyParagraph(): ParagraphBlock {
  return { kind: 'paragraph', style: {}, pagination: {}, children: [] };
}

interface TableState {
  readonly columns: Array<number | undefined>;
  readonly rows: TableRow[];
}

function collectColumns(el: XmlElement, ctx: OdtCtx, state: TableState): void {
  for (const c of childElements(el, ODF_NS.table)) {
    if (c.localName === 'table-column') {
      const width = ctx.styles.resolve('table-column', tb(c, 'style-name'), ctx.scope).columnWidthPt;
      const n = Math.min(repeatCount(tb(c, 'number-columns-repeated')), Math.max(0, MAX_REPEAT - state.columns.length));
      for (let i = 0; i < n; i++) state.columns.push(width);
    } else if (c.localName === 'table-columns' || c.localName === 'table-header-columns' || c.localName === 'table-column-group') {
      collectColumns(c, ctx, state);
    }
  }
}

function collectRows(el: XmlElement, ctx: OdtCtx, state: TableState, header: boolean): void {
  for (const c of childElements(el, ODF_NS.table)) {
    if (c.localName === 'table-row') {
      const rowStyle = ctx.styles.resolve('table-row', tb(c, 'style-name'), ctx.scope);
      const cells = parseRowCells(c, ctx, state);
      const heightPt = rowStyle.rowHeightPt ?? rowStyle.minRowHeightPt;
      const heightRule = heightPt !== undefined ? (rowStyle.rowHeightPt !== undefined ? 'exact' : 'atLeast') : undefined;
      const row: TableRow = {
        isHeader: header,
        cantSplit: rowStyle.rowKeepTogether === true,
        ...(heightPt !== undefined ? { heightPt } : {}),
        ...(heightRule !== undefined ? { heightRule } : {}),
        cells,
      };
      const n = repeatCount(tb(c, 'number-rows-repeated'));
      for (let i = 0; i < n; i++) {
        if (i > 0) {
          ctx.tableCellBudget -= cells.length;
          if (ctx.tableCellBudget < 0) {
            ctx.diag.warn('TABLE_LIMIT', ctx.part, 'Table exceeds the supported size; remaining rows skipped', 'table:table-row');
            return;
          }
        }
        state.rows.push(row);
      }
    } else if (c.localName === 'table-header-rows') {
      collectRows(c, ctx, state, true);
    } else if (c.localName === 'table-rows' || c.localName === 'table-row-group') {
      collectRows(c, ctx, state, header);
    }
  }
}

function parseRowCells(row: XmlElement, ctx: OdtCtx, state: TableState): TableCell[] {
  const cells: TableCell[] = [];
  let col = 0;
  for (const c of childElements(row, ODF_NS.table)) {
    if (c.localName === 'covered-table-cell') {
      col += repeatCount(tb(c, 'number-columns-repeated'));
      continue;
    }
    if (c.localName !== 'table-cell') continue;
    const colSpan = intAttr(tb(c, 'number-columns-spanned'));
    const rowSpan = intAttr(tb(c, 'number-rows-spanned'));
    const repeat = repeatCount(tb(c, 'number-columns-repeated'));
    ctx.tableCellBudget -= 1;
    if (ctx.tableCellBudget < 0) {
      ctx.diag.warn('TABLE_LIMIT', ctx.part, 'Table exceeds the supported size; remaining cells skipped', 'table:table-cell');
      return cells;
    }

    const style = ctx.styles.resolve('table-cell', tb(c, 'style-name'), ctx.scope).cell;
    const blocks: BlockNode[] = [];
    const savedHoist = ctx.hoist;
    ctx.hoist = undefined;
    parseBlocks(c, ctx, blocks, undefined);
    ctx.hoist = savedHoist;
    if (blocks.length === 0) blocks.push(emptyParagraph());

    let widthPt: number | undefined = 0;
    for (let i = col; i < col + colSpan; i++) {
      const w = state.columns[i];
      if (w === undefined) {
        widthPt = undefined;
        break;
      }
      widthPt += w;
    }

    const borders: BoxBorders = style.borders;
    const pad = style.padding;
    const hasPad = pad.top !== undefined || pad.right !== undefined || pad.bottom !== undefined || pad.left !== undefined;
    const cell: TableCell = {
      colSpan,
      rowSpan,
      ...(widthPt !== undefined ? { widthPt } : {}),
      ...(style.backgroundColor !== undefined ? { backgroundColor: style.backgroundColor } : {}),
      ...(Object.keys(borders).length > 0 ? { borders } : {}),
      ...(hasPad ? { paddingPt: { top: pad.top ?? 0, right: pad.right ?? 0, bottom: pad.bottom ?? 0, left: pad.left ?? 0 } } : {}),
      ...(style.verticalAlign !== undefined ? { verticalAlign: style.verticalAlign } : {}),
      blocks,
    };
    for (let i = 0; i < repeat; i++) {
      cells.push(cell);
      if (i > 0) ctx.tableCellBudget -= 1;
    }
    col += colSpan * repeat;
  }
  return cells;
}

export function parseTable(el: XmlElement, ctx: OdtCtx, out: BlockNode[]): void {
  const tableStyle = ctx.styles.resolve('table', tb(el, 'style-name'), ctx.scope);
  const state: TableState = { columns: [], rows: [] };
  collectColumns(el, ctx, state);
  collectRows(el, ctx, state, false);

  const known = state.columns.filter((w): w is number => w !== undefined);
  const knownSum = known.reduce((a, b) => a + b, 0);
  const unknown = state.columns.length - known.length;
  let columnWidthsPt = state.columns.map((w) => w ?? 0);
  if (unknown > 0 && tableStyle.tableWidthPt !== undefined && tableStyle.tableWidthPt > knownSum) {
    const share = (tableStyle.tableWidthPt - knownSum) / unknown;
    columnWidthsPt = state.columns.map((w) => w ?? share);
  }
  const widthPt = tableStyle.tableWidthPt ?? (unknown === 0 && known.length > 0 ? knownSum : undefined);

  const table: TableBlock = {
    kind: 'table',
    columnWidthsPt,
    ...(widthPt !== undefined ? { widthPt } : {}),
    rows: state.rows,
  };
  out.push(table);
}

// ---------------------------------------------------------------------------
// Metadata / scripts
// ---------------------------------------------------------------------------

const CONFIG_NS = 'urn:oasis:names:tc:opendocument:xmlns:config:1.0';

function kebabToCamel(s: string): string {
  return s.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function hasTextProtection(el: XmlElement, depth = 0): boolean {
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

export function readSettings(archive: Archive, diag: DiagnosticCollector): { zoomPercent?: number } {
  if (!hasPart(archive, 'settings.xml')) return {};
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
            return { zoomPercent: Math.max(10, Math.min(500, Math.round(n))) };
          }
        }
      }
    }
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    diag.warn(error.code, 'settings.xml', `Settings could not be parsed: ${error.message}`);
  }
  return {};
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

export function collectText(blocks: readonly BlockNode[] | undefined, detector: ScriptDetector): void {
  if (blocks === undefined) return;
  const inline = (nodes: readonly InlineNode[]): void => {
    for (const n of nodes) {
      if (n.kind === 'text') detector.add(n.text);
      else if (n.kind === 'hyperlink') inline(n.children);
      else if (n.kind === 'field') detector.add(n.fallbackText);
    }
  };
  for (const b of blocks) {
    if (b.kind === 'paragraph') inline(b.children);
    else if (b.kind === 'table') {
      for (const row of b.rows) for (const cell of row.cells) collectText(cell.blocks, detector);
    }
  }
}
