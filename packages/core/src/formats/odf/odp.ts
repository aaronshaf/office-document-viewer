import { getPartText, hasPart, readArchive, type Archive } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import type {
  BlockNode,
  InlineNode,
  MathNode,
  ParagraphBlock,
  PresentationIR,
  SlideElement,
  SlideNode,
  TableBlock,
} from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { ScriptDetector } from '../../text/scripts.js';
import { childElements, getAttr, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import type { ParseOptions } from '../docx/index.js';
import { ODF_NS } from './ns.js';
import { collectText, createOdfContext, parseBlockElement, parseFrame, parseTable, readMetadata, type OdtCtx } from './odt.js';
import { OdfStyleSheet } from './styles.js';
import { parseOdfLengthPt } from './units.js';

/** Default canvas when the page layout declares no size: 16:9 at 10in x 5.625in. */
const DEFAULT_SLIDE_WIDTH_PT = 720;
const DEFAULT_SLIDE_HEIGHT_PT = 405;
const MAX_SLIDES = 5000;
const MAX_ELEMENTS_PER_SLIDE = 5000;

const dr = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.draw, name);
const sv = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.svg, name);
const pres = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.presentation, name);
const st = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.style, name);

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function parseOdp(bytes: Uint8Array, options: ParseOptions = {}): PresentationIR {
  return parseOdpArchive(readArchive(bytes, options.limits), options);
}

export function parseOdpArchive(archive: Archive, options: ParseOptions = {}): PresentationIR {
  const diag = new DiagnosticCollector();

  if (hasPart(archive, 'mimetype')) {
    const mime = getPartText(archive, 'mimetype').trim();
    if (mime !== '' && !mime.startsWith('application/vnd.oasis.opendocument.presentation')) {
      throw new DocumentParseError('UNSUPPORTED_FORMAT', `Not an OpenDocument presentation (${mime})`, { part: 'mimetype' });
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
  const presentation = body === undefined ? undefined : childElements(body, ODF_NS.office, 'presentation')[0];
  if (presentation === undefined) {
    throw new DocumentParseError('UNSUPPORTED_FORMAT', 'content.xml has no office:body/office:presentation', { part: 'content.xml' });
  }

  const pageProps = new Map<string, DrawingPageStyle>();
  for (const root of [stylesRoot, contentRoot]) if (root !== undefined) collectDrawingPageStyles(root, pageProps);
  const footerDecls = new Map<string, string>();
  for (const ftr of childElements(presentation, ODF_NS.presentation, 'footer-decl')) {
    const name = pres(ftr, 'name');
    const text = textContent(ftr).trim();
    if (name !== undefined && text !== '') footerDecls.set(name, text);
  }
  const masters = stylesRoot === undefined ? new Map<string, MasterInfo>() : collectMasters(stylesRoot);

  const ctx = createOdfContext(archive, sheet, diag);

  // ---- slides -------------------------------------------------------------
  const slides: SlideNode[] = [];
  const pages = childElements(presentation, ODF_NS.draw, 'page');
  if (pages.length > MAX_SLIDES) {
    diag.warn('SLIDE_LIMIT', 'content.xml', `Presentation has ${pages.length} slides; only the first ${MAX_SLIDES} are read`);
  }
  for (const page of pages.slice(0, MAX_SLIDES)) {
    slides.push(parseSlide(page, slides.length, ctx, pageProps, masters, footerDecls));
  }

  // ---- slide size -----------------------------------------------------------
  let slideWidthPt = DEFAULT_SLIDE_WIDTH_PT;
  let slideHeightPt = DEFAULT_SLIDE_HEIGHT_PT;
  const firstMasterName = pages[0] === undefined ? undefined : dr(pages[0], 'master-page-name');
  const master = (firstMasterName === undefined ? undefined : masters.get(firstMasterName)) ?? masters.values().next().value;
  const layout = master?.layoutName === undefined ? undefined : sheet.pageLayouts.get(master.layoutName);
  if (layout?.widthPt !== undefined && layout.widthPt > 0) slideWidthPt = layout.widthPt;
  if (layout?.heightPt !== undefined && layout.heightPt > 0) slideHeightPt = layout.heightPt;

  // ---- metadata / scripts ---------------------------------------------------
  const metadata = readMetadata(archive, sheet, diag);
  const detector = new ScriptDetector();
  for (const slide of slides) {
    for (const el of slide.elements) {
      if (el.content.type === 'text') collectText(el.content.blocks, detector);
      else if (el.content.type === 'table') collectText([el.content.table], detector);
    }
    collectText(slide.speakerNotes, detector);
  }

  if (sheet.cycleIds.size > 0) {
    diag.warn('STYLE_CYCLE', 'content.xml', `Style inheritance cycle detected: ${[...sheet.cycleIds].join(', ')}`);
  }

  const draft: PresentationIR = {
    kind: 'presentation',
    format: 'odp',
    metadata,
    fonts: sheet.fonts,
    detectedScripts: detector.result(),
    assets: ctx.assets,
    diagnostics: [],
    slideWidthPt,
    slideHeightPt,
    slides,
  };

  const violations = collectIRViolations(draft);
  if (violations.length > 0) {
    if (options.strict) throw new IRValidationError(violations);
    for (const v of violations) diag.error('IR_INVARIANT', 'content.xml', v);
  }
  return { ...draft, diagnostics: diag.toArray() };
}

// ---------------------------------------------------------------------------
// Page (slide) styles and master pages
// ---------------------------------------------------------------------------

interface MasterInfo {
  readonly name: string;
  readonly layoutName?: string;
  readonly styleName?: string;
}

interface DrawingPageStyle {
  readonly backgroundColor?: string;
  readonly hidden?: boolean;
  readonly displayFooter?: boolean;
}

/** Reads `drawing-page` styles (backgrounds, visibility, header/footer display) from `office:styles` / `office:automatic-styles`. */
function collectDrawingPageStyles(root: XmlElement, out: Map<string, DrawingPageStyle>): void {
  for (const container of childElements(root, ODF_NS.office)) {
    if (container.localName !== 'styles' && container.localName !== 'automatic-styles') continue;
    for (const style of childElements(container, ODF_NS.style, 'style')) {
      if (st(style, 'family') !== 'drawing-page') continue;
      const name = st(style, 'name');
      const props = childElements(style, ODF_NS.style, 'drawing-page-properties')[0];
      if (name === undefined || props === undefined) continue;
      const backgroundColor = pageBackgroundColor(props);
      const vis = pres(props, 'visibility');
      const hidden = vis === 'hidden' ? true : vis === 'visible' ? false : undefined;
      const dispFtr = pres(props, 'display-footer');
      const displayFooter = dispFtr === 'false' ? false : dispFtr === 'true' ? true : undefined;
      out.set(name, {
        ...(backgroundColor !== undefined ? { backgroundColor } : {}),
        ...(hidden !== undefined ? { hidden } : {}),
        ...(displayFooter !== undefined ? { displayFooter } : {}),
      });
    }
  }
}

function pageBackgroundColor(props: XmlElement): string | undefined {
  const fill = getAttr(props, ODF_NS.draw, 'fill');
  if (fill === 'none') return undefined;
  const solid = sanitizeCssColor(getAttr(props, ODF_NS.draw, 'fill-color'));
  if (solid !== undefined && (fill === undefined || fill === 'solid')) return solid;
  const bg = getAttr(props, ODF_NS.fo, 'background-color');
  return bg === undefined || bg === 'transparent' ? undefined : sanitizeCssColor(bg);
}

function collectMasters(stylesRoot: XmlElement): Map<string, MasterInfo> {
  const out = new Map<string, MasterInfo>();
  for (const container of childElements(stylesRoot, ODF_NS.office, 'master-styles')) {
    for (const mp of childElements(container, ODF_NS.style, 'master-page')) {
      const name = st(mp, 'name');
      if (name === undefined) continue;
      const layoutName = st(mp, 'page-layout-name');
      const styleName = dr(mp, 'style-name');
      out.set(name, {
        name,
        ...(layoutName !== undefined ? { layoutName } : {}),
        ...(styleName !== undefined ? { styleName } : {}),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Slides
// ---------------------------------------------------------------------------

function plainText(blocks: readonly BlockNode[]): string {
  const parts: string[] = [];
  const inline = (nodes: readonly InlineNode[]): string => {
    let s = '';
    for (const n of nodes) {
      if (n.kind === 'text') s += n.text;
      else if (n.kind === 'hyperlink') s += inline(n.children);
      else if (n.kind === 'field') s += n.fallbackText;
      else if (n.kind === 'tab') s += ' ';
      else if (n.kind === 'break') s += ' ';
    }
    return s;
  };
  for (const b of blocks) {
    if (b.kind === 'paragraph') {
      const t = inline(b.children).replace(/\s+/g, ' ').trim();
      if (t !== '') parts.push(t);
    }
  }
  return parts.join(' ');
}

function parseSlide(
  page: XmlElement,
  index: number,
  ctx: OdtCtx,
  pageProps: ReadonlyMap<string, DrawingPageStyle>,
  masters: ReadonlyMap<string, MasterInfo>,
  footerDecls: ReadonlyMap<string, string>,
): SlideNode {
  const elements: SlideElement[] = [];
  let titleText: string | undefined;
  let speakerNotes: BlockNode[] | undefined;
  let z = 0;
  let warnedLimit = false;

  const visitChildren = (container: XmlElement, depth: number): void => {
    if (depth > 32) return;
    for (const el of container.children) {
      if (el.type !== 'element') continue;
      if (depth === 0 && el.ns === ODF_NS.presentation && el.localName === 'notes') {
        const blocks = parseNotes(el, ctx);
        if (blocks.length > 0) speakerNotes = [...(speakerNotes ?? []), ...blocks];
        continue;
      }
      if (el.ns !== ODF_NS.draw) continue;
      if (pres(el, 'placeholder') === 'true') continue;
      if (el.localName === 'g') {
        visitChildren(el, depth + 1);
        continue;
      }
      if (el.localName !== 'frame' && el.localName !== 'custom-shape') continue;
      if (elements.length >= MAX_ELEMENTS_PER_SLIDE) {
        if (!warnedLimit) {
          warnedLimit = true;
          ctx.diag.warn('ELEMENT_LIMIT', ctx.part, `Slide ${index + 1} exceeds ${MAX_ELEMENTS_PER_SLIDE} elements; the rest are skipped`);
        }
        return;
      }
      const content = parseFrameContent(el, ctx);
      if (content === undefined) continue;
      const rawZ = dr(el, 'z-index');
      const parsedZ = rawZ !== undefined && /^-?\d+$/.test(rawZ.trim()) ? Number.parseInt(rawZ.trim(), 10) : undefined;
      const zIndex = parsedZ !== undefined && Number.isSafeInteger(parsedZ) ? parsedZ : z;
      z++;
      elements.push({
        id: `slide${index + 1}-el${elements.length + 1}`,
        xPt: parseOdfLengthPt(sv(el, 'x')) ?? 0,
        yPt: parseOdfLengthPt(sv(el, 'y')) ?? 0,
        widthPt: Math.max(0, parseOdfLengthPt(sv(el, 'width')) ?? 0),
        heightPt: Math.max(0, parseOdfLengthPt(sv(el, 'height')) ?? 0),
        zIndex,
        content,
      });
      if (titleText === undefined && pres(el, 'class') === 'title' && content.type === 'text') {
        const t = plainText(content.blocks);
        if (t !== '') titleText = t;
      }
    }
  };

  visitChildren(page, 0);

  const drawName = dr(page, 'name');
  const title = titleText ?? (drawName !== undefined && drawName.trim() !== '' ? drawName.trim() : undefined);

  const styleName = dr(page, 'style-name');
  const masterName = dr(page, 'master-page-name');
  const masterStyle = masterName === undefined ? undefined : masters.get(masterName)?.styleName;
  const pageStyle = styleName === undefined ? undefined : pageProps.get(styleName);
  const masterPageStyle = masterStyle === undefined ? undefined : pageProps.get(masterStyle);
  const backgroundColor = pageStyle?.backgroundColor ?? masterPageStyle?.backgroundColor;
  const hidden = pageStyle?.hidden ?? masterPageStyle?.hidden;
  const displayFooter = pageStyle?.displayFooter ?? masterPageStyle?.displayFooter ?? true;
  const useFooterName = pres(page, 'use-footer-name');
  if (displayFooter && useFooterName !== undefined) {
    const footerText = footerDecls.get(useFooterName);
    if (footerText !== undefined) {
      elements.push({
        id: `slide${index + 1}-footer`,
        xPt: 36,
        yPt: DEFAULT_SLIDE_HEIGHT_PT - 36,
        widthPt: DEFAULT_SLIDE_WIDTH_PT - 72,
        heightPt: 24,
        zIndex: z++,
        content: {
          type: 'text',
          blocks: [paragraphOf({ kind: 'text', text: footerText, style: { fontSizePt: 10 } })],
        },
      });
    }
  }

  return {
    index,
    ...(hidden === true ? { hidden: true } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    elements,
    ...(speakerNotes !== undefined ? { speakerNotes } : {}),
  };
}

function paragraphOf(inline: InlineNode): ParagraphBlock {
  return { kind: 'paragraph', style: {}, pagination: {}, children: [inline] };
}

/** Converts one `draw:frame` / `draw:custom-shape` into a slide element's content. */
function parseFrameContent(frame: XmlElement, ctx: OdtCtx): SlideElement['content'] | undefined {
  const tableEl = childElements(frame, ODF_NS.table, 'table')[0];
  if (tableEl !== undefined) {
    const out: BlockNode[] = [];
    parseTable(tableEl, ctx, out);
    const table = out.find((b): b is TableBlock => b.kind === 'table');
    return table === undefined ? undefined : { type: 'table', table };
  }

  const textBox = childElements(frame, ODF_NS.draw, 'text-box')[0];
  if (textBox !== undefined) {
    const blocks = parseTextBlocks(textBox, ctx);
    return blocks.length === 0 ? undefined : { type: 'text', blocks };
  }

  if (frame.localName === 'custom-shape') {
    const blocks = parseTextBlocks(frame, ctx);
    return blocks.length === 0 ? undefined : { type: 'text', blocks };
  }

  // Embedded formula object (MathML) or picture; a formula takes precedence over its bitmap replacement.
  const node = parseFrame(frame, ctx);
  if (node === undefined) return undefined;
  if (node.kind === 'image') return { type: 'image', image: node };
  const math: MathNode = node;
  return { type: 'text', blocks: [paragraphOf(math)] };
}

function parseTextBlocks(container: XmlElement, ctx: OdtCtx): BlockNode[] {
  const out: BlockNode[] = [];
  const savedHoist = ctx.hoist;
  ctx.hoist = undefined;
  for (const child of container.children) {
    if (child.type === 'element') parseBlockElement(child, ctx, out, undefined);
  }
  ctx.hoist = savedHoist;
  return out;
}

/** `presentation:notes`: the text boxes of the notes page, skipping the slide thumbnail frame. */
function parseNotes(notes: XmlElement, ctx: OdtCtx): BlockNode[] {
  const out: BlockNode[] = [];
  for (const frame of childElements(notes, ODF_NS.draw, 'frame')) {
    if (pres(frame, 'placeholder') === 'true') continue;
    const cls = pres(frame, 'class');
    if (cls !== undefined && cls !== 'notes') continue;
    const textBox = childElements(frame, ODF_NS.draw, 'text-box')[0];
    if (textBox === undefined) continue;
    for (const b of parseTextBlocks(textBox, ctx)) {
      // Drop blank paragraphs so empty notes pages yield no speaker notes.
      if (b.kind === 'paragraph' && b.children.length === 0) continue;
      out.push(b);
    }
  }
  return plainText(out) === '' && !out.some((b) => b.kind === 'table') ? [] : out;
}
