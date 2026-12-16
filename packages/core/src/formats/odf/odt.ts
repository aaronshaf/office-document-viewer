import { getPartText, hasPart, readArchive, type Archive } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import type {
  BlockNode,
  ChartNode,
  FlowDocumentIR,
  ImageNode,
  InlineNode,
  MathNode,
  ParagraphBlock,
  RunRevision,
  RunStyle,
  TextRunNode,
} from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import { ScriptDetector } from '../../text/scripts.js';
import { childElements, getAttr, getAttrLocal, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import type { ParseOptions } from '../docx/index.js';
import { extractOdfEmbeddedFonts, mergeFontDescriptors } from './fonts.js';
import { ODF_NS } from './ns.js';
import { OdfStyleSheet, applyTextLayer, paragraphStyleOf } from './styles.js';
import { assertNotEncryptedOdt, collectOfficeForms, parseDrawControl } from './forms.js';
import { parseOdfFrame, rasterSizePt, registerOdfImageAsset } from './frames.js';
import { ODF_INDEX_ROOTS, readBibliographyConfiguration, recordBibliographyMark, recordOdfIndex } from './indexes.js';
import { headingOutlineMeta, parseList, parseNumberedParagraph } from './lists.js';
import { hasTextProtection, readMetadata, readSettings } from './metadata.js';
import {
  LOEXT_NS,
  MAX_BLOCK_DEPTH,
  MAX_SPACES,
  MAX_TABLE_CELLS,
  collectText,
  emptyIndexCatalog,
  repeatCount,
  tx,
  type InlineState,
  type ListFrame,
  type OdfBibliographyConfiguration,
  type OdfBibliographyMarkMeta,
  type OdfFormDef,
  type OdfIndexCatalog,
  type OdfIndexRecord,
  type OdfIndexSourceMeta,
  type OdfTocEntryTemplate,
  type OdfTrackedChange,
  type OdtCtx,
  type ParagraphOptions,
} from './odtTypes.js';
import { applyOdfContextualSpacingRange, buildSections, masterPageOf } from './sections.js';
import { parseOdfTable } from './tables.js';

export type {
  OdfTrackedChange,
  OdtCtx,
  OdfTocEntryTemplate,
  OdfIndexSourceMeta,
  OdfIndexRecord,
  OdfBibliographyMarkMeta,
  OdfBibliographyConfiguration,
  OdfIndexCatalog,
};
export { registerOdfImageAsset, rasterSizePt, readSettings, readMetadata, collectText };

export function parseFrame(frame: XmlElement, ctx: OdtCtx): ImageNode | MathNode | ChartNode | undefined {
  return parseOdfFrame(frame, ctx, hoistBlocks);
}

export function parseTable(el: XmlElement, ctx: OdtCtx, out: BlockNode[]): void {
  parseOdfTable(el, ctx, out, parseBlocks);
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
  const sections = buildSections(blocks, breakpoints, ctx, parseBlocks);

  // ---- metadata / settings ------------------------------------------------
  const hasProtection = hasTextProtection(text);
  const metadata = readMetadata(archive, sheet, diag, contentRoot, hasProtection);
  const { zoomPercent, addParaTableSpacingAtStart } = readSettings(archive, diag);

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
    ...(addParaTableSpacingAtStart !== undefined ? { compat: { addParaTableSpacingAtStart } } : {}),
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
// Block & inline content parsing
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
          parseList(el, ctx, out, list, { buildParagraph, parseBlockElement });
          return;
        case 'numbered-paragraph':
          parseNumberedParagraph(el, ctx, out, buildParagraph);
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

