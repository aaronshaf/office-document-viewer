import {
  firstRelOfType,
  parseContentTypes,
  readRelationships,
  type RelationshipSet,
} from '../../archive/opc.js';
import { getPartText, hasPart, readArchive, type Archive, type ZipLimits } from '../../archive/zip.js';
import { detectMacroEnabled } from '../../detect.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import type {
  AssetEntry,
  BlockNode,
  CommentEntry,
  DocumentMetadata,
  DocumentSection,
  FlowDocumentIR,
  FontDescriptor,
  FootnoteEntry,
  HeaderFooterSet,
  InlineNode,
  ParagraphBlock,
} from '../../ir/types.js';
import { ScriptDetector } from '../../text/scripts.js';
import { NS } from '../../xml/namespaces.js';
import { canonicalNamespace, childElements, firstChild, getAttr, getAttrLocal, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import { parseFontTable } from '../ooxml/fonts.js';
import { preprocessMce } from '../ooxml/mce.js';
import { isCfbfEncryptedContainer, parseWmlProtection } from '../ooxml/security.js';
import { parseTheme, type Theme } from '../ooxml/theme.js';
import { wAttr, wChild } from '../ooxml/wml.js';
import { parseToggleAttr } from '../ooxml/units.js';
import { applyBetweenBorders, applyContextualSpacing, parseBlockChildren, parseCellBlocks, type BlockSink } from './blocks.js';
import type { DocxContext, NoteProps } from './context.js';
import { setDocumentVariables } from './fields.js';
import { withPart } from './context.js';
import { EMPTY_NUMBERING, NumberingState, parseNumbering } from './numbering.js';
import {
  loadHeaderFooter,
  parseDefaultTabStop,
  parseDocumentBackground,
  parseNoteProps,
  parseSectPr,
  parseSettingsToggle,
  type HeaderFooterRefs,
} from './sections.js';
import { emptyStyleSheet, parseStyles, resolveStyleChain, type StyleSheet } from './styles.js';

export interface ParseOptions {
  /** Overrides for ZIP safety limits. */
  readonly limits?: Partial<ZipLimits>;
  /** Throw `IRValidationError` instead of recording invariant violations as diagnostics. */
  readonly strict?: boolean;
  /** Extract embedded `.odttf` fonts into `assets` (default `true`). */
  readonly extractEmbeddedFonts?: boolean;
}

const WORD_MAIN_FALLBACK = 'word/document.xml';

/** `ST_WmlColorSchemeIndex` value → theme color name present in `Theme.colors`. */
const WML_SCHEME_INDEX_TO_COLOR: Readonly<Record<string, string>> = {
  dark1: 'dk1',
  light1: 'lt1',
  dark2: 'dk2',
  light2: 'lt2',
  accent1: 'accent1',
  accent2: 'accent2',
  accent3: 'accent3',
  accent4: 'accent4',
  accent5: 'accent5',
  accent6: 'accent6',
  hyperlink: 'hlink',
  followedHyperlink: 'folHlink',
};

/** `w:clrSchemeMapping` attribute → the `w:themeColor` token it controls. */
const CLR_SCHEME_ATTRS: readonly (readonly [string, string])[] = [
  ['bg1', 'background1'],
  ['t1', 'text1'],
  ['bg2', 'background2'],
  ['t2', 'text2'],
  ['accent1', 'accent1'],
  ['accent2', 'accent2'],
  ['accent3', 'accent3'],
  ['accent4', 'accent4'],
  ['accent5', 'accent5'],
  ['accent6', 'accent6'],
  ['hyperlink', 'hyperlink'],
  ['followedHyperlink', 'followedHyperlink'],
];

/**
 * Applies `w:settings/w:clrSchemeMapping` (e.g. `w:t1="light1"` for a dark-background document) so the
 * `text1`/`background1`/`text2`/`background2`/accent/hyperlink `w:themeColor` tokens resolve through the document's
 * mapping. Unknown values and absent attributes keep the theme's default alias. The input theme is not mutated.
 */
export function applyClrSchemeMapping(theme: Theme, settingsRoot: XmlElement | undefined): Theme {
  const mapping = settingsRoot === undefined ? undefined : wChild(settingsRoot, 'clrSchemeMapping');
  if (mapping === undefined) return theme;
  const colors: Record<string, string> = { ...theme.colors };
  let changed = false;
  for (const [attr, token] of CLR_SCHEME_ATTRS) {
    const target = WML_SCHEME_INDEX_TO_COLOR[wAttr(mapping, attr) ?? ''];
    const hex = target === undefined ? undefined : theme.colors[target];
    if (hex !== undefined && colors[token] !== hex) {
      colors[token] = hex;
      changed = true;
    }
  }
  return changed ? { ...theme, colors } : theme;
}

/** `w:settings/w:docVars/w:docVar[@w:name, @w:val]` as a lower-cased-name → value map. */
export function parseDocVars(settingsRoot: XmlElement | undefined): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const docVars = settingsRoot === undefined ? undefined : wChild(settingsRoot, 'docVars');
  if (docVars === undefined) return out;
  for (const v of childElements(docVars, NS.w, 'docVar')) {
    const name = wAttr(v, 'name');
    if (name === undefined || name === '') continue;
    const key = name.toLowerCase();
    if (!out.has(key)) out.set(key, wAttr(v, 'val') ?? '');
  }
  return out;
}

function parseCompatibilityMode(settingsRoot: XmlElement): number | undefined {
  const compat = wChild(settingsRoot, 'compat');
  if (compat === undefined) return undefined;
  for (const setting of childElements(compat, NS.w, 'compatSetting')) {
    if (wAttr(setting, 'name') !== 'compatibilityMode') continue;
    const n = Number.parseInt(wAttr(setting, 'val') ?? '', 10);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return undefined;
}

function parseCompatFlags(settingsRoot: XmlElement): FlowDocumentIR['compat'] {
  const compat = wChild(settingsRoot, 'compat');
  if (compat === undefined) return undefined;
  const flag = (name: string): boolean => parseToggleAttr(wChild(compat, name)) === 'on';
  const noLeading = flag('noLeading');
  const suppressTopSpacing = flag('suppressTopSpacing');
  const suppressTopSpacingWP = flag('suppressTopSpacingWP');
  if (!noLeading && !suppressTopSpacing && !suppressTopSpacingWP) return undefined;
  return {
    ...(noLeading ? { noLeading } : {}),
    ...(suppressTopSpacing ? { suppressTopSpacing } : {}),
    ...(suppressTopSpacingWP ? { suppressTopSpacingWP } : {}),
  };
}

function parseDocumentZoomPercent(settingsRoot: XmlElement): number | undefined {
  const zoom = wChild(settingsRoot, 'zoom');
  if (zoom === undefined) return undefined;
  const n = Number.parseInt(wAttr(zoom, 'percent') ?? '', 10);
  if (!Number.isInteger(n)) return undefined;
  return Math.min(500, Math.max(10, n));
}

export function parseDocx(bytes: Uint8Array, options: ParseOptions = {}): FlowDocumentIR {
  // Encrypted OOXML is an OLE container, not a ZIP: report it before any archive work.
  if (isCfbfEncryptedContainer(bytes)) {
    throw new DocumentParseError(
      'ENCRYPTED_DOCUMENT',
      'Document is an OLE compound file: encrypted OOXML or a legacy binary Office format, not a readable package',
    );
  }
  return parseDocxArchive(readArchive(bytes, options.limits), options);
}

function partOf(archive: Archive, rels: RelationshipSet, typeSuffix: string, fallback: string): string | undefined {
  const rel = firstRelOfType(rels, typeSuffix);
  if (rel?.partPath !== undefined && hasPart(archive, rel.partPath)) return rel.partPath;
  return hasPart(archive, fallback) ? fallback : undefined;
}

export function parseDocxArchive(archive: Archive, options: ParseOptions = {}): FlowDocumentIR {
  const diagnostics = new DiagnosticCollector();

  const rootRels = readRelationships(archive, '');
  const mainPath = firstRelOfType(rootRels, '/officeDocument')?.partPath ?? WORD_MAIN_FALLBACK;
  if (!hasPart(archive, mainPath)) {
    throw new DocumentParseError('MISSING_PART', `Missing main document part: ${mainPath}`, { part: mainPath });
  }
  if (hasPart(archive, '[Content_Types].xml')) {
    const type = parseContentTypes(archive).contentTypeOf(mainPath);
    if (type !== undefined && !type.includes('wordprocessingml') && !type.includes('ms-word')) {
      throw new DocumentParseError('UNSUPPORTED_FORMAT', `Main part ${mainPath} is not a WordprocessingML document (${type})`, { part: mainPath });
    }
  }
  const mainRels = readRelationships(archive, mainPath);

  /** Parses an optional part; a failure is recorded as a warning instead of aborting the load. */
  const optional = <T>(path: string | undefined, fn: (xml: string, path: string) => T): T | undefined => {
    if (path === undefined) return undefined;
    try {
      return fn(getPartText(archive, path), path);
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
      diagnostics.warn(error.code, path, `Optional part could not be parsed: ${error.message}`);
      return undefined;
    }
  };

  const settingsPart = partOf(archive, mainRels, '/settings', 'word/settings.xml');
  const settingsRoot = optional(settingsPart, parseXml);
  const baseTheme: Theme | undefined = optional(partOf(archive, mainRels, '/theme', 'word/theme/theme1.xml'), parseTheme);
  // `w:clrSchemeMapping` remaps `w:themeColor` tokens onto theme slots before any style or run color is resolved.
  const theme: Theme | undefined = baseTheme === undefined ? undefined : applyClrSchemeMapping(baseTheme, settingsRoot);
  setDocumentVariables(archive, parseDocVars(settingsRoot));
  const styles: StyleSheet =
    optional(partOf(archive, mainRels, '/styles', 'word/styles.xml'), (xml, p) => parseStyles(xml, theme, p)) ?? emptyStyleSheet();
  const numberingDefs =
    optional(partOf(archive, mainRels, '/numbering', 'word/numbering.xml'), (xml, p) => parseNumbering(xml, theme, p)) ?? EMPTY_NUMBERING;

  const settings = optional(settingsRoot === undefined ? undefined : settingsPart, (_xml, p) => {
    const root = settingsRoot as XmlElement;
    const el = wChild(root, 'evenAndOddHeaders');
    const v = wAttr(el, 'val');
    const evenAndOdd = el !== undefined && !(v === '0' || v === 'false' || v === 'off');
    const compatibilityMode = parseCompatibilityMode(root);
    const compatFlags = parseCompatFlags(root);
    const zoomPercent = parseDocumentZoomPercent(root);
    const protection = parseWmlProtection(root);
    // `w:attachedTemplate` names a .dotx/.dotm by relationship. The viewer never fetches it: it only reports it.
    const attachedTemplate = wChild(root, 'attachedTemplate');
    if (attachedTemplate !== undefined) {
      const rid = getAttr(attachedTemplate, NS.r, 'id');
      const rel = rid === undefined ? undefined : readRelationships(archive, p).byId.get(rid);
      if (rel?.targetMode === 'External') {
        diagnostics.info('EXTERNAL_TEMPLATE_BLOCKED', p, 'External attached template was not fetched (offline viewer)');
      }
    }
    return {
      evenAndOdd,
      notes: parseNoteProps(root),
      defaultTabStopPt: parseDefaultTabStop(root),
      autoHyphenation: parseSettingsToggle(root, 'autoHyphenation'),
      mirrorMargins: parseSettingsToggle(root, 'mirrorMargins'),
      ...(compatibilityMode !== undefined ? { compatibilityMode } : {}),
      ...(compatFlags !== undefined ? { compat: compatFlags } : {}),
      ...(zoomPercent !== undefined ? { zoomPercent } : {}),
      ...(protection !== undefined ? { protection } : {}),
    };
  });
  const evenAndOddHeaders = settings?.evenAndOdd ?? false;
  const defaultTabStopPt = settings?.defaultTabStopPt;
  const autoHyphenation = settings?.autoHyphenation;
  const mirrorMargins = settings?.mirrorMargins;

  // Core properties are read before the body so `TITLE` / `AUTHOR` / `SUBJECT` / `KEYWORDS` fields can resolve against them.
  const core = readCoreProperties(archive, rootRels, diagnostics);
  const app = readAppProperties(archive, rootRels, diagnostics);
  const macroEnabled = detectMacroEnabled(archive);
  if (macroEnabled) {
    diagnostics.info(
      'MACRO_CONTENT_IGNORED',
      mainPath,
      'Macro-enabled package: VBA project content is never executed or rendered',
    );
  }
  const metadata: DocumentMetadata = {
    ...buildMetadata(core, styles),
    ...(app.application !== undefined ? { application: app.application } : {}),
    ...(app.statistics !== undefined ? { statistics: app.statistics } : {}),
    ...(macroEnabled ? { macroEnabled: true } : {}),
    ...(settings?.protection !== undefined ? { protection: settings.protection } : {}),
  };

  const assets: Record<string, AssetEntry> = {};
  let fonts: FontDescriptor[] = [];
  const fontPart = partOf(archive, mainRels, '/fontTable', 'word/fontTable.xml');
  const fontResult = optional(fontPart, (xml, p) =>
    parseFontTable(xml, readRelationships(archive, p), archive, {
      part: p,
      extractEmbedded: options.extractEmbeddedFonts !== false,
    }),
  );
  if (fontResult) {
    fonts = fontResult.fonts;
    for (const a of fontResult.assets) assets[a.id] = a;
    for (const issue of fontResult.issues) diagnostics.warn('EMBEDDED_FONT', fontPart ?? 'word/fontTable.xml', issue);
  }

  const ctx: DocxContext = {
    archive,
    theme,
    styles,
    numbering: new NumberingState(numberingDefs),
    diagnostics,
    assets,
    counters: { footnote: 0, endnote: 0, paragraph: 0, section: 0, footnoteInSection: 0, endnoteInSection: 0 },
    headerFooterCache: new Map(),
    partPath: mainPath,
    rels: mainRels,
    table: undefined,
    fieldStack: [],
    activeCommentIds: new Set<string>(),
    documentProperties: {
      title: core.title,
      author: core.author,
      subject: core.subject,
      keywords: core.keywords,
      comments: core.comments,
      createdAt: core.createdAt,
      modifiedAt: core.modifiedAt,
      custom: readCustomProperties(archive, rootRels, diagnostics),
    },
    seqCounters: new Map<string, number>(),
  };

  // ---- body -----------------------------------------------------------
  const documentRoot = parseXml(getPartText(archive, mainPath), mainPath);
  // MCE gate: a selected branch with an unsupported mc:MustUnderstand prefix fails the load. The body is still read from
  // the original tree, because the run/paragraph readers choose AlternateContent branches with their own rendering rules.
  try {
    preprocessMce(documentRoot, { strictIgnorable: false });
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    throw new DocumentParseError(error.code, error.message, { part: mainPath });
  }
  const body = wChild(documentRoot, 'body');
  if (body === undefined) {
    throw new DocumentParseError('MALFORMED_XML', 'w:document has no w:body', { part: mainPath });
  }

  const pageBackground = parseDocumentBackground(documentRoot, theme);
  ctx.ignorableNamespaces = collectIgnorableNamespaces(documentRoot);

  const finalSectPr = wChild(body, 'sectPr');
  const noteDefaults: NoteProps = settings?.notes ?? { footnote: {}, endnote: {} };
  ctx.noteSettings = {
    document: noteDefaults,
    sections: [...collectParagraphSectPrs(body), finalSectPr].map((sp) => parseNoteProps(sp)),
  };

  const breaks: Array<{ end: number; sectPr: XmlElement }> = [];
  const allBlocks: BlockNode[] = [];
  const sink: BlockSink = {
    blocks: allBlocks,
    onSectionBreak: (sectPr) => {
      breaks.push({ end: allBlocks.length, sectPr });
      ctx.counters.section += 1;
      ctx.counters.footnoteInSection = 0;
      ctx.counters.endnoteInSection = 0;
    },
  };
  parseBlockChildren(body, ctx, sink);
  applyContextualSpacing(allBlocks);
  applyBetweenBorders(allBlocks);

  const slices: Array<{ blocks: BlockNode[]; sectPr: XmlElement | undefined }> = [];
  let start = 0;
  for (const b of breaks) {
    slices.push({ blocks: allBlocks.slice(start, b.end), sectPr: b.sectPr });
    start = b.end;
  }
  const tail = allBlocks.slice(start);
  if (tail.length > 0 || slices.length === 0) slices.push({ blocks: tail, sectPr: finalSectPr });

  const sections: DocumentSection[] = [];
  let prevHeader: HeaderFooterSet | undefined;
  let prevFooter: HeaderFooterSet | undefined;
  const inherit = (loaded: HeaderFooterSet | undefined, prev: HeaderFooterSet | undefined): HeaderFooterSet | undefined => {
    if (loaded === undefined) return prev;
    if (prev === undefined) return loaded;
    const dBlocks = loaded.defaultBlocks ?? prev.defaultBlocks;
    const fBlocks = loaded.firstBlocks ?? prev.firstBlocks;
    const eBlocks = loaded.evenBlocks ?? prev.evenBlocks;
    return {
      ...(dBlocks !== undefined ? { defaultBlocks: dBlocks } : {}),
      ...(fBlocks !== undefined ? { firstBlocks: fBlocks } : {}),
      ...(eBlocks !== undefined ? { evenBlocks: eBlocks } : {}),
    };
  };

  slices.forEach((slice, i) => {
    const parsed = parseSectPr(slice.sectPr, evenAndOddHeaders, {
      theme,
      backgroundColor: pageBackground,
      defaultTabStopPt,
      autoHyphenation,
      mirrorMargins,
      footnoteProps: settings?.notes.footnote,
    });
    const headerRefs: HeaderFooterRefs = parsed.headerRefs;
    const footerRefs: HeaderFooterRefs = parsed.footerRefs;
    const header = inherit(loadHeaderFooter(headerRefs, ctx, parseCellBlocks), prevHeader);
    const footer = inherit(loadHeaderFooter(footerRefs, ctx, parseCellBlocks), prevFooter);
    prevHeader = header;
    prevFooter = footer;
    sections.push({
      id: `section-${i + 1}`,
      pageSetup: parsed.pageSetup,
      blocks: slice.blocks,
      ...(header !== undefined ? { header } : {}),
      ...(footer !== undefined ? { footer } : {}),
    });
  });

  // ---- footnotes / endnotes ------------------------------------------
  const stripLeadingNoteTabs = (blocks: readonly BlockNode[]): readonly BlockNode[] => {
    const idx = blocks.findIndex(
      (b) =>
        b.kind === 'paragraph' &&
        b.children.some((c) => c.kind !== 'text' || c.text.trim() !== ''),
    );
    if (idx < 0) return blocks;
    const para = blocks[idx]!;
    if (para.kind !== 'paragraph') return blocks;
    let cut = 0;
    let sawTab = false;
    while (cut < para.children.length) {
      const c = para.children[cut]!;
      if (c.kind === 'tab') {
        sawTab = true;
        cut++;
      } else if (c.kind === 'text' && c.text.trim() === '') {
        cut++;
      } else {
        break;
      }
    }
    if (!sawTab || cut === 0) return blocks;
    const next = [...blocks];
    next[idx] = { ...para, children: para.children.slice(cut) };
    return next;
  };

  const footnotes: Record<string, FootnoteEntry> = {};
  const loadNotes = (typeSuffix: string, fallback: string, elementName: 'footnote' | 'endnote'): void => {
    const path = partOf(archive, mainRels, typeSuffix, fallback);
    optional(path, (xml, p) => {
      const root = parseXml(xml, p);
      const noteCtx = withPart(ctx, p, readRelationships(archive, p));
      for (const note of childElements(root, NS.w, elementName)) {
        const id = wAttr(note, 'id');
        const type = wAttr(note, 'type');
        if (id === undefined || (type !== undefined && type !== 'normal')) continue;
        const key = `${elementName === 'footnote' ? 'fn' : 'en'}${id}`;
        const refName = elementName === 'footnote' ? 'footnoteRef' : 'endnoteRef';
        footnotes[key] = {
          id: key,
          kind: elementName,
          blocks: stripLeadingNoteTabs(applyPreMarkerNoteIndent(note, parseCellBlocks(note, noteCtx), refName)),
        };
      }
      return undefined;
    });
  };
  loadNotes('/footnotes', 'word/footnotes.xml', 'footnote');
  loadNotes('/endnotes', 'word/endnotes.xml', 'endnote');

  // ---- comments -------------------------------------------------------
  const comments: Record<string, CommentEntry> = {};
  /** Normalized (uppercase) `w14:paraId` of any comment paragraph → comment id. */
  const paraIdToCommentId = new Map<string, string>();
  optional(partOf(archive, mainRels, '/comments', 'word/comments.xml'), (xml, p) => {
    const root = parseXml(xml, p);
    for (const c of childElements(root, NS.w, 'comment')) {
      const id = wAttr(c, 'id');
      if (id === undefined) continue;
      const author = wAttr(c, 'author');
      const initials = wAttr(c, 'initials');
      const date = wAttr(c, 'date');
      const text = childElements(c, NS.w, 'p')
        .map((para) => wText(para))
        .join('\n')
        .trim();
      comments[id] = {
        id,
        text,
        ...(author !== undefined && author !== '' ? { author } : {}),
        ...(initials !== undefined && initials !== '' ? { initials } : {}),
        ...(date !== undefined && date !== '' ? { date } : {}),
      };
      for (const paraId of collectCommentParaIds(c)) {
        if (!paraIdToCommentId.has(paraId)) paraIdToCommentId.set(paraId, id);
      }
    }
    return undefined;
  });

  // Threading and resolution live in word/commentsExtended.xml (Word 2012+), keyed by paraId.
  optional(partOf(archive, mainRels, '/commentsExtended', 'word/commentsExtended.xml'), (xml, p) => {
    const root = parseXml(xml, p);
    /** True when following `parentId` links from `from` reaches `target` (would form a cycle). */
    const reaches = (from: string, target: string): boolean => {
      const seen = new Set<string>();
      let cur: string | undefined = from;
      while (cur !== undefined && !seen.has(cur)) {
        if (cur === target) return true;
        seen.add(cur);
        cur = comments[cur]?.parentId;
      }
      return false;
    };
    for (const ex of childElements(root, undefined, 'commentEx')) {
      const paraId = getAttrLocal(ex, 'paraId')?.toUpperCase();
      if (paraId === undefined) continue;
      const commentId = paraIdToCommentId.get(paraId);
      const current = commentId === undefined ? undefined : comments[commentId];
      if (commentId === undefined || current === undefined) continue;

      const parentParaId = getAttrLocal(ex, 'paraIdParent')?.toUpperCase();
      const parentCommentId = parentParaId === undefined ? undefined : paraIdToCommentId.get(parentParaId);
      const parentId =
        parentCommentId !== undefined && parentCommentId !== commentId && !reaches(parentCommentId, commentId)
          ? parentCommentId
          : undefined;

      const done = getAttrLocal(ex, 'done');
      const resolved = done === '1' || done === 'true';

      if (parentId === undefined && !resolved) continue;
      comments[commentId] = {
        ...current,
        ...(parentId !== undefined ? { parentId } : {}),
        ...(resolved ? { resolved: true } : {}),
      };
    }
    return undefined;
  });

  // ---- scripts --------------------------------------------------------
  const detector = new ScriptDetector();
  for (const s of sections) {
    collectText(s.blocks, detector);
    for (const set of [s.header, s.footer]) {
      if (!set) continue;
      collectText(set.defaultBlocks, detector);
      collectText(set.firstBlocks, detector);
      collectText(set.evenBlocks, detector);
    }
  }
  for (const note of Object.values(footnotes)) collectText(note.blocks, detector);

  for (const id of styles.styles.keys()) resolveStyleChain(styles, id); // surfaces basedOn cycles
  if (styles.cycleIds.size > 0) {
    diagnostics.warn('STYLE_CYCLE', 'word/styles.xml', `Style inheritance cycle detected: ${[...styles.cycleIds].join(', ')}`);
  }

  const draft: FlowDocumentIR = {
    kind: 'flow',
    format: 'docx',
    metadata,
    fonts,
    detectedScripts: detector.result(),
    assets,
    diagnostics: [],
    sections,
    footnotes,
    ...(Object.keys(comments).length > 0 ? { comments } : {}),
    ...(settings?.compatibilityMode !== undefined ? { compatibilityMode: settings.compatibilityMode } : {}),
    ...(settings?.compat !== undefined ? { compat: settings.compat } : {}),
    ...(settings?.zoomPercent !== undefined ? { zoomPercent: settings.zoomPercent } : {}),
  };

  const violations = collectIRViolations(draft);
  if (violations.length > 0) {
    if (options.strict) throw new IRValidationError(violations);
    for (const v of violations) diagnostics.error('IR_INVARIANT', mainPath, v);
  }
  return { ...draft, diagnostics: diagnostics.toArray() };
}

const SECTION_WRAPPERS: ReadonlySet<string> = new Set(['sdt', 'sdtContent', 'ins', 'moveTo', 'customXml', 'smartTag']);

/** `w:sectPr` elements of section-ending body paragraphs (`w:p/w:pPr/w:sectPr`), in document order. */
function collectParagraphSectPrs(container: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of container.children) {
    if (child.type !== 'element' || child.ns !== NS.w) continue;
    if (child.localName === 'p') {
      const sectPr = wChild(wChild(child, 'pPr'), 'sectPr');
      if (sectPr !== undefined) out.push(sectPr);
    } else if (SECTION_WRAPPERS.has(child.localName)) {
      out.push(...collectParagraphSectPrs(child));
    }
  }
  return out;
}

/** Resolves the `mc:Ignorable` prefixes of `root` (via its `xmlns:<prefix>` declarations) to namespace URIs. */
export function collectIgnorableNamespaces(root: XmlElement): ReadonlySet<string> {
  const out = new Set<string>();
  const ignorable = getAttr(root, NS.mc, 'Ignorable');
  if (ignorable === undefined) return out;
  const declared = new Map<string, string>();
  for (const attr of root.attrs) {
    if (attr.prefix === 'xmlns') declared.set(attr.localName, attr.value);
  }
  for (const prefix of ignorable.split(/\s+/)) {
    const uri = prefix === '' ? undefined : declared.get(prefix);
    if (uri !== undefined) out.add(canonicalNamespace(uri));
  }
  return out;
}

/**
 * Normalized paraIds of every paragraph beneath a comment. Word stamps `w14:paraId` on each
 * paragraph; `commentsExtended.xml` may reference any of them (commonly the last one).
 */
function collectCommentParaIds(comment: XmlElement): string[] {
  const out: string[] = [];
  const visit = (el: XmlElement): void => {
    for (const child of el.children) {
      if (child.type !== 'element') continue;
      if (child.localName === 'p') {
        const paraId = getAttr(child, NS.w14, 'paraId') ?? getAttrLocal(child, 'paraId');
        if (paraId !== undefined && paraId !== '') out.push(paraId.toUpperCase());
      }
      visit(child);
    }
  };
  visit(comment);
  return out;
}

const NOTE_RUN_SKIP = new Set(['rPr', 'lastRenderedPageBreak']);

/** First `w:p` in a footnote/endnote that actually contains runs. */
function firstNonEmptyNoteParagraph(note: XmlElement): XmlElement | undefined {
  for (const p of childElements(note, NS.w, 'p')) {
    if (childElements(p, NS.w, 'r').length > 0) return p;
  }
  return undefined;
}

/**
 * Authors sometimes pad footnote markers with literal spaces/tabs before `<w:footnoteRef/>`
 * instead of `w:ind`. Count that padding so it can be converted to a first-line indent.
 * Returns `undefined` when the marker is absent or any pre-marker run has real content.
 */
function measurePreMarkerWhitespace(
  para: XmlElement,
  refName: 'footnoteRef' | 'endnoteRef',
): { leadingSpaces: number; leadingTabs: number } | undefined {
  const runs = childElements(para, NS.w, 'r');
  const refIdx = runs.findIndex((run) =>
    run.children.some((c) => c.type === 'element' && c.ns === NS.w && c.localName === refName),
  );
  if (refIdx < 0) return undefined;
  let leadingSpaces = 0;
  let leadingTabs = 0;
  for (let i = 0; i < refIdx; i++) {
    for (const child of runs[i]!.children) {
      if (child.type !== 'element') continue;
      if (child.ns !== NS.w || NOTE_RUN_SKIP.has(child.localName)) continue;
      if (child.localName === 'tab') {
        leadingTabs++;
        continue;
      }
      if (child.localName === 't' || child.localName === 'delText') {
        const text = textContent(child);
        if (text.trim() !== '') return undefined;
        for (const ch of text) {
          if (ch === ' ' || ch === '\u00A0') leadingSpaces++;
        }
        continue;
      }
      return undefined;
    }
  }
  return { leadingSpaces, leadingTabs };
}

function noteParaFontSizePt(para: ParagraphBlock): number {
  for (const c of para.children) {
    if (c.kind === 'text' && c.style.fontSizePt !== undefined) return c.style.fontSizePt;
  }
  return 10;
}

/** Remove the pre-marker spaces/tabs that were converted into `firstLineIndentPt`. */
function stripPreMarkerInlines(
  children: readonly InlineNode[],
  leadingSpaces: number,
  leadingTabs: number,
): readonly InlineNode[] {
  let remainingSpaces = leadingSpaces;
  let remainingTabs = leadingTabs;
  const out: InlineNode[] = [];
  let i = 0;
  for (; i < children.length && (remainingSpaces > 0 || remainingTabs > 0); i++) {
    const c = children[i]!;
    if (c.kind === 'tab' && remainingTabs > 0) {
      remainingTabs--;
      continue;
    }
    if (c.kind === 'text') {
      let j = 0;
      while (j < c.text.length && remainingSpaces > 0) {
        const ch = c.text[j]!;
        if (ch === ' ' || ch === '\u00A0') {
          remainingSpaces--;
          j++;
        } else {
          break;
        }
      }
      if (j < c.text.length) {
        out.push(j === 0 ? c : { ...c, text: c.text.slice(j) });
        i++;
        break;
      }
      continue;
    }
    out.push(c);
    i++;
    break;
  }
  for (; i < children.length; i++) out.push(children[i]!);
  return out;
}

/**
 * Convert literal spaces/tabs typed before `<w:footnoteRef/>` / `<w:endnoteRef/>` into a first-line
 * indent. HTML collapses those spaces, so without this the marker snaps to the left margin.
 */
function applyPreMarkerNoteIndent(
  note: XmlElement,
  blocks: readonly BlockNode[],
  refName: 'footnoteRef' | 'endnoteRef',
): readonly BlockNode[] {
  const xmlPara = firstNonEmptyNoteParagraph(note);
  if (xmlPara === undefined) return blocks;
  const measured = measurePreMarkerWhitespace(xmlPara, refName);
  if (measured === undefined) return blocks;
  const { leadingSpaces, leadingTabs } = measured;
  if (leadingSpaces < 2 && leadingTabs === 0) return blocks;

  const idx = blocks.findIndex((b) => b.kind === 'paragraph' && b.children.length > 0);
  if (idx < 0) return blocks;
  const para = blocks[idx]!;
  if (para.kind !== 'paragraph') return blocks;
  // Hanging indent is encoded as a negative first-line indent; leave those paragraphs alone.
  if (para.style.firstLineIndentPt !== undefined && para.style.firstLineIndentPt < 0) return blocks;

  const fontSizePt = noteParaFontSizePt(para);
  const preMarkerIndentPt = Math.round((leadingSpaces * fontSizePt * 0.22 + leadingTabs * 36) * 10) / 10;
  const next = [...blocks];
  next[idx] = {
    ...para,
    children: stripPreMarkerInlines(para.children, leadingSpaces, leadingTabs),
    style: {
      ...para.style,
      firstLineIndentPt: (para.style.firstLineIndentPt ?? 0) + preMarkerIndentPt,
    },
  };
  return next;
}

/** Concatenates `w:t` text beneath `el` (comment paragraphs). */
function wText(el: XmlElement): string {
  let out = '';
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    if (child.ns === NS.w && child.localName === 't') out += textContent(child);
    else if (child.ns === NS.w && child.localName === 'tab') out += '\t';
    else if (child.ns === NS.w && (child.localName === 'br' || child.localName === 'cr')) out += '\n';
    else if (child.ns === NS.w) out += wText(child);
  }
  return out;
}

function collectText(blocks: readonly BlockNode[] | undefined, detector: ScriptDetector): void {
  if (blocks === undefined) return;
  const inline = (nodes: readonly InlineNode[]): void => {
    for (const n of nodes) {
      if (n.kind === 'text') detector.add(n.text);
      else if (n.kind === 'hyperlink') inline(n.children);
      else if (n.kind === 'field') detector.add(n.fallbackText);
      else if (n.kind === 'math') detector.add(n.fallbackText);
      else if (n.kind === 'ruby') {
        inline(n.base);
        detector.add(n.annotation);
      } else if (n.kind === 'image') {
        detector.add(n.alt);
        if (n.title !== undefined) detector.add(n.title);
      } else if (n.kind === 'chart') {
        if (n.title !== undefined) detector.add(n.title);
        for (const c of n.categories) detector.add(c);
        for (const s of n.series) detector.add(s.name);
      }
    }
  };
  for (const b of blocks) {
    if (b.kind === 'paragraph') inline(b.children);
    else if (b.kind === 'table') {
      for (const row of b.rows) for (const cell of row.cells) collectText(cell.blocks, detector);
    }
  }
}

interface CoreProperties {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  comments?: string;
  createdAt?: string;
  modifiedAt?: string;
  language?: string;
}

/** Reads `docProps/core.xml` (Dublin Core + core-properties); a missing or malformed part yields no properties. */
function readCoreProperties(archive: Archive, rootRels: RelationshipSet, diagnostics: DiagnosticCollector): CoreProperties {
  const path = partOf(archive, rootRels, '/core-properties', 'docProps/core.xml');
  const props: CoreProperties = {};
  if (path === undefined) return props;
  try {
    const root = parseXml(getPartText(archive, path), path);
    const read = (ns: string, name: string): string | undefined => {
      const el = firstChild(root, ns, name);
      const v = el === undefined ? undefined : textContent(el).trim();
      return v === undefined || v === '' ? undefined : v;
    };
    const entries: ReadonlyArray<readonly [keyof CoreProperties, string | undefined]> = [
      ['title', read(NS.dc, 'title')],
      ['author', read(NS.dc, 'creator')],
      ['subject', read(NS.dc, 'subject')],
      ['keywords', read(NS.cp, 'keywords')],
      ['comments', read(NS.dc, 'description')],
      ['createdAt', read(NS.dcterms, 'created')],
      ['modifiedAt', read(NS.dcterms, 'modified')],
      ['language', read(NS.dc, 'language')],
    ];
    for (const [key, value] of entries) if (value !== undefined) props[key] = value;
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    diagnostics.warn(error.code, path, `Document properties could not be parsed: ${error.message}`);
  }
  return props;
}

/**
 * Reads `docProps/custom.xml` (`<property name="…">` holding a `vt:*` value) into a name → text map.
 * A missing or malformed part yields no properties; later duplicates of a name win.
 */
function readCustomProperties(archive: Archive, rootRels: RelationshipSet, diagnostics: DiagnosticCollector): Record<string, string> {
  const path = partOf(archive, rootRels, '/custom-properties', 'docProps/custom.xml');
  const props: Record<string, string> = {};
  if (path === undefined) return props;
  try {
    const root = parseXml(getPartText(archive, path), path);
    for (const property of childElements(root, undefined, 'property')) {
      const name = getAttr(property, null, 'name');
      if (name === undefined || name === '') continue;
      // `vt:lpwstr` / `vt:lpstr` / `vt:i4` / `vt:r8` / `vt:bool` / `vt:filetime` / …: the first value child holds the text.
      const value = property.children.find((c): c is XmlElement => c.type === 'element');
      if (value !== undefined) props[name] = textContent(value).trim();
    }
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    diagnostics.warn(error.code, path, `Custom document properties could not be parsed: ${error.message}`);
  }
  return props;
}

interface AppProperties {
  application?: string;
  statistics?: Record<string, number>;
}

/** `docProps/app.xml` element → `metadata.statistics` key. The cached counts are informational, not layout results. */
const APP_STATISTICS: ReadonlyArray<readonly [string, string]> = [
  ['Pages', 'pages'],
  ['Words', 'words'],
  ['Characters', 'characters'],
  ['CharactersWithSpaces', 'charactersWithSpaces'],
  ['Lines', 'lines'],
  ['Paragraphs', 'paragraphs'],
  ['TotalTime', 'totalTime'],
];

/**
 * Reads the extended properties part (`docProps/app.xml`, found through the root `extended-properties` relationship
 * or the fallback path). Only `Application` and the numeric statistics are kept; a missing or malformed part yields none.
 */
function readAppProperties(archive: Archive, rootRels: RelationshipSet, diagnostics: DiagnosticCollector): AppProperties {
  const path = partOf(archive, rootRels, '/extended-properties', 'docProps/app.xml');
  const props: AppProperties = {};
  if (path === undefined) return props;
  try {
    const root = parseXml(getPartText(archive, path), path);
    const application = firstChild(root, undefined, 'Application');
    const appName = application === undefined ? '' : textContent(application).trim();
    if (appName !== '') props.application = appName;
    const statistics: Record<string, number> = {};
    for (const [element, key] of APP_STATISTICS) {
      const el = firstChild(root, undefined, element);
      if (el === undefined) continue;
      const raw = textContent(el).trim();
      const n = Number(raw);
      if (raw !== '' && Number.isFinite(n)) statistics[key] = n;
    }
    if (Object.keys(statistics).length > 0) props.statistics = statistics;
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    diagnostics.warn(error.code, path, `Extended document properties could not be parsed: ${error.message}`);
  }
  return props;
}

function buildMetadata(core: CoreProperties, styles: StyleSheet): DocumentMetadata {
  const { keywords: _keywords, comments: _comments, ...rest } = core;
  const meta: { -readonly [K in keyof DocumentMetadata]: DocumentMetadata[K] } = { ...rest };
  if (meta.language === undefined && styles.docDefaults.rPr.language !== undefined) {
    meta.language = styles.docDefaults.rPr.language;
  }
  return meta;
}
