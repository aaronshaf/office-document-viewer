/**
 * Standalone Accessible HTML and EPUB 3 export.
 *
 * Unlike `exportSelfContainedHtml` (which archives the *visual* rendering), these exporters emit a clean,
 * semantic reading-order document for every format — Flow (DOCX/ODT), Presentation (PPTX/ODP) and PDF (using the
 * reading-order `page.blocks` that `@office-document-viewer/pdf-a11y` reconstructs, so even untagged PDFs
 * become navigable by heading / table / footnote / figure).
 *
 * Design rules:
 *  - zero external dependencies, zero scripts, zero network references (images are inline `data:` URIs in HTML
 *    and packaged files in EPUB);
 *  - markup is simultaneously valid HTML5 and well-formed XHTML5 (void elements self-closed, attributes quoted,
 *    only the five predefined XML entities), so one renderer feeds both outputs;
 *  - author colours are intentionally dropped in favour of a high-contrast (WCAG AAA) palette with automatic dark
 *    mode, `prefers-contrast` and reduced-motion support.
 */
import type {
  BlockNode,
  ChartNode,
  FlowDocumentIR,
  ImageNode,
  InlineNode,
  MathNode,
  OfficeDocumentIR,
  ParagraphBlock,
  PdfDocumentIR,
  PdfOutlineItem,
  PdfPage,
  PresentationIR,
  SlideNode,
  TableBlock,
  TableCell,
  TextRunNode,
} from '@office-document-viewer/core';
import { mathMlToSpeech } from '@office-document-viewer/core';

/* -------------------------------------------------------------------------------------------------
 * Public API types
 * ----------------------------------------------------------------------------------------------- */

/** Localizable UI strings emitted into the exported document (defaults are English). */
export interface AccessibleExportLabels {
  readonly skipToMain: string;
  readonly tableOfContents: string;
  readonly notes: string;
  readonly backToReference: string;
  readonly page: string;
  readonly slide: string;
  readonly speakerNotes: string;
  readonly untitled: string;
  readonly category: string;
  readonly pageList: string;
  readonly hiddenSlide: string;
}

export interface AccessibleHtmlOptions {
  /** Overrides `doc.metadata.title`. */
  readonly title?: string;
  /** BCP-47 language tag; defaults to `doc.metadata.language`, then `en`. */
  readonly lang?: string;
  /** Overrides individual UI strings (e.g. translated `Skip to main content`). */
  readonly labels?: Partial<AccessibleExportLabels>;
}

export interface AccessibleEpubOptions extends AccessibleHtmlOptions {
  readonly author?: string;
  /** `dcterms:modified` (`CCYY-MM-DDThh:mm:ssZ`); defaults to the document's modified date, then now. */
  readonly modified?: string;
  /** `dc:identifier`; defaults to a deterministic `urn:uuid:` derived from the content. */
  readonly identifier?: string;
}

const DEFAULT_LABELS: AccessibleExportLabels = {
  skipToMain: 'Skip to main content',
  tableOfContents: 'Table of contents',
  notes: 'Notes',
  backToReference: 'Back to reference',
  page: 'Page',
  slide: 'Slide',
  speakerNotes: 'Speaker notes',
  untitled: 'Untitled document',
  category: 'Category',
  pageList: 'Pages',
  hiddenSlide: 'hidden',
};

/* -------------------------------------------------------------------------------------------------
 * Escaping / small helpers
 * ----------------------------------------------------------------------------------------------- */

// eslint-disable-next-line no-control-regex
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

function esc(value: string): string {
  return String(value ?? '')
    .replace(XML_INVALID, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function idSafe(value: string): string {
  const cleaned = String(value).replace(/[^A-Za-z0-9_-]+/g, '_');
  return cleaned === '' ? 'x' : cleaned;
}

function safeHref(href: string): string | undefined {
  const h = href.trim();
  if (h.startsWith('#')) return h;
  if (/^(https?:|mailto:|tel:)/i.test(h)) return h;
  return undefined;
}

const RTL_LANGS = new Set(['ar', 'he', 'fa', 'ur', 'yi', 'ps', 'sd', 'ug', 'dv', 'ckb', 'iw']);

function primaryLang(lang: string): string {
  return lang.toLowerCase().split(/[-_]/)[0] ?? '';
}

function resolveDirection(lang: string | undefined, scripts: readonly string[]): 'ltr' | 'rtl' {
  if (lang !== undefined && lang !== '') {
    return RTL_LANGS.has(primaryLang(lang)) ? 'rtl' : 'ltr';
  }
  return scripts.some((s) => /arab|hebr|syri|thaa/i.test(s)) ? 'rtl' : 'ltr';
}

const HTML_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/bmp',
  'image/avif',
]);
/** EPUB 3 core media types for images (no fallback chain required). */
const EPUB_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
]);
const MIME_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const len = bytes.length;
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    parts.push(B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + B64[n & 63]!);
  }
  const rest = len - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    parts.push(`${B64[(n >> 18) & 63]!}${B64[(n >> 12) & 63]!}==`);
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    parts.push(`${B64[(n >> 18) & 63]!}${B64[(n >> 12) & 63]!}${B64[(n >> 6) & 63]!}=`);
  }
  return parts.join('');
}

function inlinePlainText(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
        out += node.text;
        break;
      case 'hyperlink':
        out += inlinePlainText(node.children);
        break;
      case 'field':
        out += node.fallbackText;
        break;
      case 'math':
        out += node.fallbackText;
        break;
      case 'ruby':
        out += inlinePlainText(node.base);
        break;
      case 'break':
        out += ' ';
        break;
      case 'tab':
        out += ' ';
        break;
      default:
        break;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function blocksPlainText(blocks: readonly BlockNode[]): string {
  return blocks
    .map((b) => (b.kind === 'paragraph' ? inlinePlainText(b.children) : ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* -------------------------------------------------------------------------------------------------
 * Render context
 * ----------------------------------------------------------------------------------------------- */

type ExportMode = 'html' | 'epub';

interface HeadingEntry {
  readonly level: number;
  readonly id: string;
  readonly text: string;
}

interface NoteState {
  readonly id: string;
  readonly refIds: string[];
  readonly marker: string;
}

interface EpubImageFile {
  readonly href: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
}

class Ctx {
  readonly headings: HeadingEntry[] = [];
  readonly notes = new Map<string, NoteState>();
  readonly epubImages = new Map<string, EpubImageFile>();
  /** PDF: noteId/marker → footnote element id for the page currently being rendered. */
  pageNoteTargets: Map<string, string> | undefined;
  pageNoteRefs = new Map<string, string[]>();
  inNote = false;
  headingOffset = 0;
  headingCounter = 0;
  features = { math: false, images: false, altText: false, tables: false, charts: false, pageBreaks: false };

  constructor(
    readonly mode: ExportMode,
    readonly doc: OfficeDocumentIR,
    readonly labels: AccessibleExportLabels,
    readonly docLang: string,
    readonly flowFootnotes: FlowDocumentIR['footnotes'] | undefined,
  ) {}

  et(type: string): string {
    return this.mode === 'epub' ? ` epub:type="${type}"` : '';
  }

  nextHeadingId(): string {
    this.headingCounter += 1;
    return `h-${this.headingCounter}`;
  }

  /** Resolves an asset to an `img` `src` (data URI for HTML, packaged path for EPUB). */
  imageSrc(assetId: string): string | undefined {
    const asset = this.doc.assets[assetId];
    if (asset === undefined) return undefined;
    const mime = asset.mimeType.trim().toLowerCase();
    if (this.mode === 'html') {
      if (!HTML_IMAGE_MIMES.has(mime)) return undefined;
      return `data:${mime};base64,${bytesToBase64(asset.bytes)}`;
    }
    if (!EPUB_IMAGE_MIMES.has(mime)) return undefined;
    const existing = this.epubImages.get(assetId);
    if (existing !== undefined) return existing.href;
    const href = `images/img-${this.epubImages.size + 1}.${MIME_EXT[mime] ?? 'bin'}`;
    this.epubImages.set(assetId, { href, mime, bytes: asset.bytes });
    return href;
  }
}

/* -------------------------------------------------------------------------------------------------
 * Inline rendering
 * ----------------------------------------------------------------------------------------------- */

function renderRun(node: TextRunNode, ctx: Ctx): string {
  let out = esc(node.text);
  if (out === '') return '';
  const s = node.style;
  if (s.verticalAlign === 'superscript') out = `<sup>${out}</sup>`;
  else if (s.verticalAlign === 'subscript') out = `<sub>${out}</sub>`;
  if (s.bold === true) out = `<strong>${out}</strong>`;
  if (s.italic === true) out = `<em>${out}</em>`;
  if (s.underline !== undefined && s.underline !== 'none') out = `<u>${out}</u>`;
  if (s.strikethrough !== undefined && s.strikethrough !== 'none') out = `<s>${out}</s>`;
  if (s.highlight !== undefined && s.highlight !== '' && s.highlight !== 'none') out = `<mark>${out}</mark>`;
  if (node.revision?.kind === 'ins') out = `<ins>${out}</ins>`;
  else if (node.revision?.kind === 'del') out = `<del>${out}</del>`;
  const attrs: string[] = [];
  if (s.language !== undefined && s.language !== '' && s.language.toLowerCase() !== ctx.docLang.toLowerCase()) {
    attrs.push(`lang="${esc(s.language)}"`, ctx.mode === 'epub' ? `xml:lang="${esc(s.language)}"` : '');
  }
  if (s.direction === 'rtl') attrs.push('dir="rtl"');
  const attrText = attrs.filter((a) => a !== '').join(' ');
  if (attrText !== '') out = `<span ${attrText}>${out}</span>`;
  return out;
}

const DANGEROUS_MATH = /<\s*(script|iframe|object|embed|foreignObject|style)\b|\son[a-z]+\s*=|javascript\s*:/i;

function renderMath(node: MathNode, ctx: Ctx): string {
  const raw = node.mathml.trim();
  if (!/^<math[\s>]/.test(raw) || DANGEROUS_MATH.test(raw)) {
    return `<span class="math-fallback" role="math" aria-label="${esc(node.fallbackText)}">${esc(node.fallbackText)}</span>`;
  }
  ctx.features.math = true;
  // Keep XHTML well-formed: only the five predefined XML entities (and numeric references) are legal.
  let math = raw.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
  math = math.replace(XML_INVALID, '');
  const openEnd = math.indexOf('>');
  const open = math.slice(0, openEnd + 1);
  let patched = open;
  if (!/\sxmlns\s*=/.test(patched)) {
    patched = patched.replace(/^<math/, '<math xmlns="http://www.w3.org/1998/Math/MathML"');
  }
  if (!/\salttext\s*=/.test(patched)) {
    let speech = '';
    try {
      speech = mathMlToSpeech(raw).trim();
    } catch {
      speech = '';
    }
    const alt = speech !== '' ? speech : node.fallbackText;
    patched = patched.replace(/^<math/, `<math alttext="${esc(alt)}"`);
  }
  return `${patched}${math.slice(openEnd + 1)}`;
}

function renderImage(node: ImageNode, ctx: Ctx): string {
  const alt = node.alt.trim() !== '' ? node.alt : (node.altList ?? []).join('; ');
  if (node.anchor !== undefined && alt === '') return ''; // decorative watermark / background shape
  const src = ctx.imageSrc(node.assetId);
  if (src === undefined) {
    return alt === '' ? '' : `<span class="missing-image" role="img" aria-label="${esc(alt)}">[${esc(alt)}]</span>`;
  }
  ctx.features.images = true;
  if (alt !== '') ctx.features.altText = true;
  const title = node.title !== undefined && node.title !== '' ? ` title="${esc(node.title)}"` : '';
  return `<img src="${esc(src)}" alt="${esc(alt)}"${title} />`;
}

function renderChart(chart: ChartNode, ctx: Ctx): string {
  ctx.features.charts = true;
  ctx.features.tables = true;
  const cats =
    chart.categories.length > 0
      ? chart.categories
      : Array.from({ length: Math.max(0, ...chart.series.map((s) => s.values.length)) }, (_, i) => String(i + 1));
  const title = chart.title !== undefined && chart.title !== '' ? chart.title : chart.alt;
  const allSeries = [...chart.series, ...(chart.secondarySeries ?? [])];
  const head = allSeries.map((s) => `<th scope="col">${esc(s.name)}</th>`).join('');
  const rows = cats
    .map((c, i) => {
      const cells = allSeries
        .map((s) => {
          const v = s.values[i];
          return `<td>${v === undefined || Number.isNaN(v) ? '' : esc(String(v))}</td>`;
        })
        .join('');
      return `<tr><th scope="row">${esc(c)}</th>${cells}</tr>`;
    })
    .join('');
  const axis = [chart.xAxisTitle, chart.yAxisTitle].filter((x): x is string => x !== undefined && x !== '');
  const desc = chart.alt !== '' && chart.alt !== title ? `<p class="chart-desc">${esc(chart.alt)}</p>` : '';
  const axisNote = axis.length > 0 ? `<p class="chart-axes">${esc(axis.join(' / '))}</p>` : '';
  return (
    `<figure class="chart"><figcaption>${esc(title === '' ? `${chart.chartKind} chart` : title)}</figcaption>${desc}${axisNote}` +
    `<table role="table"><thead><tr><th scope="col">${esc(ctx.labels.category)}</th>${head}</tr></thead><tbody>${rows}</tbody></table></figure>`
  );
}

function renderInlines(nodes: readonly InlineNode[], ctx: Ctx): string {
  let out = '';
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
        out += renderRun(node, ctx);
        break;
      case 'break':
        if (node.breakType === 'line') out += '<br />';
        break;
      case 'tab':
        out += ' ';
        break;
      case 'hyperlink': {
        const inner = renderInlines(node.children, ctx);
        const href = safeHref(node.href);
        if (href === undefined) {
          out += inner;
        } else if (href.startsWith('#')) {
          out += `<a href="#bm-${esc(idSafe(href.slice(1)))}">${inner}</a>`;
        } else {
          const title = node.tooltip !== undefined && node.tooltip !== '' ? ` title="${esc(node.tooltip)}"` : '';
          out += `<a href="${esc(href)}"${title} rel="noopener noreferrer">${inner}</a>`;
        }
        break;
      }
      case 'image':
        out += renderImage(node, ctx);
        break;
      case 'field':
        out += esc(node.fallbackText);
        break;
      case 'footnoteRef':
        out += renderNoteRef(node.noteId, node.noteKind, node.marker, ctx);
        break;
      case 'bookmark':
        out += `<span id="bm-${esc(idSafe(node.name))}"></span>`;
        break;
      case 'math':
        out += renderMath(node, ctx);
        break;
      case 'ruby':
        out += `<ruby>${renderInlines(node.base, ctx)}<rp>(</rp><rt>${esc(node.annotation)}</rt><rp>)</rp></ruby>`;
        break;
      case 'chart':
        // Charts normally surface as figures at paragraph level; an embedded one degrades to its description.
        out += esc(node.alt);
        break;
      default:
        break;
    }
  }
  return out;
}

function renderNoteRef(noteId: string, noteKind: 'footnote' | 'endnote', marker: string, ctx: Ctx): string {
  const label = `${noteKind === 'endnote' ? 'Endnote' : 'Footnote'} ${marker}`;
  if (marker === '') return '';
  if (ctx.inNote) return `<sup>${esc(marker)}</sup>`;

  if (ctx.pageNoteTargets !== undefined) {
    // PDF: link only to a footnote found on the same page.
    const targetId = ctx.pageNoteTargets.get(noteId) ?? ctx.pageNoteTargets.get(marker.trim());
    if (targetId === undefined) return `<sup>${esc(marker)}</sup>`;
    const list = ctx.pageNoteRefs.get(targetId) ?? [];
    const refId = `${targetId.replace(/^fn-/, 'fnref-')}${list.length === 0 ? '' : `-${list.length + 1}`}`;
    list.push(refId);
    ctx.pageNoteRefs.set(targetId, list);
    return `<a href="#${esc(targetId)}" id="${esc(refId)}" role="doc-noteref"${ctx.et('noteref')} aria-label="${esc(label)}"><sup>${esc(marker)}</sup></a>`;
  }

  if (ctx.flowFootnotes === undefined || ctx.flowFootnotes[noteId] === undefined) {
    return `<sup>${esc(marker)}</sup>`;
  }
  let state = ctx.notes.get(noteId);
  if (state === undefined) {
    state = { id: `fn-${idSafe(noteId)}`, refIds: [], marker };
    ctx.notes.set(noteId, state);
  }
  const refId = `fnref-${idSafe(noteId)}${state.refIds.length === 0 ? '' : `-${state.refIds.length + 1}`}`;
  state.refIds.push(refId);
  return `<a href="#${esc(state.id)}" id="${esc(refId)}" role="doc-noteref"${ctx.et('noteref')} aria-label="${esc(label)}"><sup>${esc(marker)}</sup></a>`;
}

/* -------------------------------------------------------------------------------------------------
 * Block rendering
 * ----------------------------------------------------------------------------------------------- */

function dirAttr(block: ParagraphBlock, ctx: Ctx, docDir: 'ltr' | 'rtl'): string {
  const d = block.style.direction;
  if (d === undefined || d === docDir) return '';
  return ` dir="${d}"`;
}

function isBlankInline(node: InlineNode): boolean {
  return (node.kind === 'text' && node.text.trim() === '') || node.kind === 'bookmark' || node.kind === 'tab';
}

function isFigureParagraph(block: ParagraphBlock): boolean {
  const meaningful = block.children.filter((c) => !isBlankInline(c));
  return meaningful.length > 0 && meaningful.every((c) => c.kind === 'image' || c.kind === 'chart');
}

function isCaptionParagraph(block: BlockNode | undefined): block is ParagraphBlock {
  return (
    block !== undefined &&
    block.kind === 'paragraph' &&
    block.styleId !== undefined &&
    /caption/i.test(block.styleId) &&
    inlinePlainText(block.children) !== ''
  );
}

interface BlockRenderState {
  docDir: 'ltr' | 'rtl';
}

function renderHeading(block: ParagraphBlock, ctx: Ctx, st: BlockRenderState): string {
  const text = inlinePlainText(block.children);
  const level = Math.min(6, Math.max(1, (block.headingLevel ?? 1) + ctx.headingOffset));
  const id = ctx.nextHeadingId();
  ctx.headings.push({ level, id, text });
  return `<h${level} id="${id}"${dirAttr(block, ctx, st.docDir)}>${renderInlines(block.children, ctx)}</h${level}>`;
}

function renderFigureParagraph(block: ParagraphBlock, caption: ParagraphBlock | undefined, ctx: Ctx): string {
  const parts: string[] = [];
  let fallbackCaption = '';
  for (const child of block.children) {
    if (child.kind === 'image') {
      const html = renderImage(child, ctx);
      if (html !== '') parts.push(html);
      if (fallbackCaption === '' && child.title !== undefined) fallbackCaption = child.title;
    } else if (child.kind === 'chart') {
      parts.push(renderChart(child, ctx));
    }
  }
  if (parts.length === 0) return '';
  // Chart figures are self-contained figures already.
  if (parts.length === 1 && parts[0]!.startsWith('<figure')) return parts[0]!;
  const cap =
    caption !== undefined
      ? `<figcaption>${renderInlines(caption.children, ctx)}</figcaption>`
      : fallbackCaption !== ''
        ? `<figcaption>${esc(fallbackCaption)}</figcaption>`
        : '';
  return `<figure>${parts.join('')}${cap}</figure>`;
}

function renderCell(cell: TableCell, tag: 'th' | 'td', scope: string | undefined, ctx: Ctx, st: BlockRenderState): string {
  const attrs: string[] = [];
  if (cell.colSpan > 1) attrs.push(`colspan="${cell.colSpan}"`);
  if (cell.rowSpan > 1) attrs.push(`rowspan="${cell.rowSpan}"`);
  if (tag === 'th' && scope !== undefined) {
    let s = scope;
    if (s === 'col' && cell.colSpan > 1) s = 'colgroup';
    if (s === 'row' && cell.rowSpan > 1) s = 'rowgroup';
    attrs.push(`scope="${s}"`);
  }
  const only = cell.blocks.length === 1 ? cell.blocks[0] : undefined;
  const inner =
    only !== undefined && only.kind === 'paragraph' && only.headingLevel === undefined && only.list === undefined
      ? renderInlines(only.children, ctx)
      : renderBlocks(cell.blocks, ctx, st);
  return `<${tag}${attrs.length > 0 ? ` ${attrs.join(' ')}` : ''}>${inner}</${tag}>`;
}

let tableCounter = 0;

function renderTable(table: TableBlock, ctx: Ctx, st: BlockRenderState): string {
  ctx.features.tables = true;
  const headerRows = table.rows.filter((r) => r.isHeader);
  const bodyRows = table.rows.filter((r) => !r.isHeader);
  // A blank top-left header cell is the classic "row header column" pattern.
  const firstHeader = headerRows[0]?.cells[0];
  const rowHeaderColumn =
    headerRows.length > 0 && firstHeader !== undefined && blocksPlainText(firstHeader.blocks) === '';
  tableCounter += 1;
  const descId = `tbl-desc-${tableCounter}`;
  const hasDesc = table.description !== undefined && table.description.trim() !== '';
  const bidi = table.bidiVisual === true ? ' dir="rtl"' : '';
  const describedBy = hasDesc ? ` aria-describedby="${descId}"` : '';
  const caption = table.caption !== undefined && table.caption.trim() !== '' ? `<caption>${esc(table.caption)}</caption>` : '';
  const thead =
    headerRows.length > 0
      ? `<thead>${headerRows
          .map((r) => `<tr>${r.cells.map((c) => renderCell(c, 'th', 'col', ctx, st)).join('')}</tr>`)
          .join('')}</thead>`
      : '';
  const tbody = `<tbody>${bodyRows
    .map(
      (r) =>
        `<tr>${r.cells
          .map((c, i) => (rowHeaderColumn && i === 0 ? renderCell(c, 'th', 'row', ctx, st) : renderCell(c, 'td', undefined, ctx, st)))
          .join('')}</tr>`,
    )
    .join('')}</tbody>`;
  const desc = hasDesc ? `<p id="${descId}" class="table-desc">${esc(table.description ?? '')}</p>` : '';
  return `${desc}<table role="table"${describedBy}${bidi}>${caption}${thead}${tbody}</table>`;
}

function renderBlocks(blocks: readonly BlockNode[], ctx: Ctx, st: BlockRenderState): string {
  let out = '';
  // Open list stack: one entry per nesting depth.
  const listStack: boolean[] = [];
  const closeLists = (toDepth: number): void => {
    while (listStack.length > toDepth) {
      const ordered = listStack.pop();
      out += ordered === true ? '</li></ol>' : '</li></ul>';
    }
  };

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.kind === 'paragraph' && block.list !== undefined) {
      const item = block.list;
      const depth = Math.min(Math.max(0, item.level) + 1, listStack.length + 1);
      closeLists(depth);
      if (listStack.length === depth) {
        if (listStack[depth - 1] !== item.ordered) {
          closeLists(depth - 1);
        } else {
          out += '</li>';
        }
      }
      if (listStack.length < depth) {
        const start = item.ordered && item.start !== undefined && item.start > 1 ? ` start="${item.start}"` : '';
        out += item.ordered ? `<ol${start}>` : '<ul>';
        listStack.push(item.ordered);
      }
      const body = renderInlines(block.children, ctx);
      out += `<li${dirAttr(block, ctx, st.docDir)}>${body === '' ? '&#160;' : body}`;
      continue;
    }
    closeLists(0);

    switch (block.kind) {
      case 'pageBreak':
        break;
      case 'table':
        out += renderTable(block, ctx, st);
        break;
      case 'paragraph': {
        if (block.headingLevel !== undefined && inlinePlainText(block.children) !== '') {
          out += renderHeading(block, ctx, st);
          break;
        }
        if (isFigureParagraph(block)) {
          const next = blocks[i + 1];
          const caption = isCaptionParagraph(next) ? next : undefined;
          const fig = renderFigureParagraph(block, caption, ctx);
          if (fig !== '') {
            out += fig;
            if (caption !== undefined) i += 1;
          }
          break;
        }
        const inner = renderInlines(block.children, ctx);
        if (inner.trim() === '') break;
        const cls = block.styleId !== undefined && /caption/i.test(block.styleId) ? ' class="caption"' : '';
        out += `<p${cls}${dirAttr(block, ctx, st.docDir)}>${inner}</p>`;
        break;
      }
      default:
        break;
    }
  }
  closeLists(0);
  return out;
}

/* -------------------------------------------------------------------------------------------------
 * Per-format body rendering
 * ----------------------------------------------------------------------------------------------- */

function renderFlowBody(doc: FlowDocumentIR, ctx: Ctx, st: BlockRenderState): string {
  const blocks: BlockNode[] = [];
  for (const section of doc.sections) blocks.push(...section.blocks);
  return renderBlocks(blocks, ctx, st);
}

function renderNotesSection(ctx: Ctx, st: BlockRenderState): string {
  const doc = ctx.doc;
  if (doc.kind !== 'flow') return '';
  const footnotes = doc.footnotes;
  const ordered: string[] = [...ctx.notes.keys()];
  // Never drop content: notes that are never referenced are appended in document order.
  for (const id of Object.keys(footnotes)) if (!ctx.notes.has(id)) ordered.push(id);
  if (ordered.length === 0) return '';

  const headingId = ctx.nextHeadingId();
  ctx.headings.push({ level: 2, id: headingId, text: ctx.labels.notes });
  const items: string[] = [];
  ctx.inNote = true;
  for (const noteId of ordered) {
    const entry = footnotes[noteId];
    if (entry === undefined) continue;
    const state = ctx.notes.get(noteId);
    const elId = state?.id ?? `fn-${idSafe(noteId)}`;
    const back =
      state !== undefined && state.refIds.length > 0
        ? state.refIds
            .map(
              (r, n) =>
                `<a href="#${esc(r)}" role="doc-backlink"${ctx.et('backlink')} class="backlink" aria-label="${esc(ctx.labels.backToReference)}${state.refIds.length > 1 ? ` ${n + 1}` : ''}">&#8617;</a>`,
            )
            .join(' ')
        : '';
    const body = renderBlocks(entry.blocks, ctx, st);
    items.push(
      `<li id="${esc(elId)}" role="doc-footnote"${ctx.et('footnote')}>${body}${back === '' ? '' : `<p class="backlinks">${back}</p>`}</li>`,
    );
  }
  ctx.inNote = false;
  return `<section role="doc-endnotes"${ctx.et('endnotes')} aria-labelledby="${headingId}"><h2 id="${headingId}">${esc(ctx.labels.notes)}</h2><ol class="notes">${items.join('')}</ol></section>`;
}

function slideTitleText(slide: SlideNode): string {
  return (slide.title ?? '').replace(/\s+/g, ' ').trim();
}

function renderSlide(slide: SlideNode, ctx: Ctx, st: BlockRenderState): string {
  const n = slide.index + 1;
  const title = slideTitleText(slide);
  const headingId = `slide-${n}-title`;
  const hiddenNote = slide.hidden === true ? ` (${ctx.labels.hiddenSlide})` : '';
  const headingText = `${ctx.labels.slide} ${n}${title !== '' ? `: ${title}` : ''}${hiddenNote}`;
  ctx.headings.push({ level: 2, id: headingId, text: headingText });
  const parts: string[] = [`<h2 id="${headingId}">${esc(headingText)}</h2>`];
  let titleConsumed = title === '';
  const savedOffset = ctx.headingOffset;
  ctx.headingOffset = 2;
  for (const el of [...slide.elements]) {
    const c = el.content;
    if (c.type === 'text') {
      let blocks = c.blocks;
      if (!titleConsumed && blocksPlainText(blocks) === title) {
        titleConsumed = true;
        blocks = [];
      }
      parts.push(renderBlocks(blocks, ctx, st));
    } else if (c.type === 'image') {
      const fig = renderFigureParagraph(
        { kind: 'paragraph', style: {}, pagination: {}, children: [c.image] },
        undefined,
        ctx,
      );
      parts.push(fig);
    } else if (c.type === 'table') {
      parts.push(renderTable(c.table, ctx, st));
    } else if (c.type === 'chart') {
      parts.push(renderChart(c.chart, ctx));
    }
  }
  ctx.headingOffset = savedOffset;
  if (slide.speakerNotes !== undefined && slide.speakerNotes.length > 0) {
    const notes = renderBlocks(slide.speakerNotes, ctx, st);
    if (notes !== '') {
      parts.push(`<aside class="speaker-notes" aria-label="${esc(ctx.labels.speakerNotes)}">${notes}</aside>`);
    }
  }
  return `<section id="slide-${n}" aria-labelledby="${headingId}"${ctx.et('chapter')}>${parts.join('')}</section>`;
}

function renderPresentationBody(doc: PresentationIR, ctx: Ctx, st: BlockRenderState): string {
  return doc.slides.map((s) => renderSlide(s, ctx, st)).join('');
}

/** Fallback for pages with no reconstructed blocks: group ordered spans into lines and paragraphs. */
function pageTextFallback(page: PdfPage): string[] {
  const order =
    page.spanOrder !== undefined && page.spanOrder.length > 0
      ? page.spanOrder
      : page.textSpans.map((_, i) => i);
  const paragraphs: string[] = [];
  let current: string[] = [];
  let prevY: number | undefined;
  for (const idx of order) {
    const span = page.textSpans[idx];
    if (span === undefined || span.text.trim() === '') continue;
    if (prevY !== undefined) {
      const gap = Math.abs(span.yPt - prevY);
      if (gap > Math.max(1, span.fontSizePt) * 1.8) {
        paragraphs.push(current.join(' '));
        current = [];
      }
    }
    current.push(span.text.trim());
    prevY = span.yPt;
  }
  if (current.length > 0) paragraphs.push(current.join(' '));
  return paragraphs.map((p) => p.replace(/\s+/g, ' ').trim()).filter((p) => p !== '');
}

function leadingMarker(block: ParagraphBlock): string {
  const first = block.children[0];
  if (first !== undefined && first.kind === 'text') {
    const m = /^\s*(\S{1,4})\s/.exec(first.text);
    if (m?.[1] !== undefined) return m[1];
  }
  return '';
}

function renderPdfPage(page: PdfPage, ctx: Ctx, st: BlockRenderState): string {
  const n = page.pageNumber;
  const label = page.label !== undefined && page.label !== '' ? page.label : `${ctx.labels.page} ${n}`;
  ctx.features.pageBreaks = true;
  const parts: string[] = [
    `<span id="page-${n}" role="doc-pagebreak"${ctx.et('pagebreak')} aria-label="${esc(label)}"></span>`,
  ];

  // Footnotes on this page get ids so `noteRef` marks can link to them.
  const targets = new Map<string, string>();
  const footnoteBlocks = new Map<number, string>(); // block index → element id
  page.blocks.forEach((b, i) => {
    if (b.kind === 'paragraph' && b.styleId === 'FootnoteText') {
      const marker = leadingMarker(b);
      const elId = `fn-p${n}-${idSafe(marker === '' ? String(i) : marker)}`;
      footnoteBlocks.set(i, elId);
      if (marker !== '') targets.set(marker, elId);
    }
  });
  ctx.pageNoteTargets = targets;
  ctx.pageNoteRefs = new Map();

  // Render each block separately so inferred figures can be spliced at their reading-order slot.
  const figures = [...(page.inferredFigures ?? [])];
  const emitFiguresAt = (slot: number): void => {
    for (const fig of figures) {
      if (fig.blockIndex === slot) parts.push(renderInferredFigure(fig.caption, fig.summary, ctx));
    }
  };

  // First pass: render non-footnote blocks in order; footnote blocks are collected for the page end.
  const pageNotes: Array<{ id: string; body: string }> = [];
  const bodyBlocks: BlockNode[] = [];
  const flushBody = (): void => {
    if (bodyBlocks.length > 0) {
      parts.push(renderBlocks(bodyBlocks, ctx, st));
      bodyBlocks.length = 0;
    }
  };
  for (let i = 0; i < page.blocks.length; i += 1) {
    const block = page.blocks[i]!;
    if (figures.some((f) => f.blockIndex === i)) {
      flushBody();
      emitFiguresAt(i);
    }
    const noteId = footnoteBlocks.get(i);
    if (noteId !== undefined && block.kind === 'paragraph') {
      ctx.inNote = false;
      const body = renderInlines(block.children, ctx);
      pageNotes.push({ id: noteId, body });
      continue;
    }
    bodyBlocks.push(block);
  }
  flushBody();
  emitFiguresAt(page.blocks.length);
  for (const fig of figures) {
    if (fig.blockIndex === undefined || fig.blockIndex > page.blocks.length) {
      parts.push(renderInferredFigure(fig.caption, fig.summary, ctx));
    }
  }

  if (page.blocks.length === 0) {
    for (const p of pageTextFallback(page)) parts.push(`<p>${esc(p)}</p>`);
  }

  const hasText = page.blocks.length > 0 || page.textSpans.some((s) => s.text.trim() !== '');
  for (const img of page.images) {
    const alt = img.alt ?? '';
    const effectiveAlt = alt === '' && !hasText ? `${label}` : alt;
    const html = renderImage(
      { kind: 'image', assetId: img.assetId, alt: effectiveAlt, widthPt: img.widthPt, heightPt: img.heightPt },
      ctx,
    );
    if (html !== '') parts.push(alt !== '' || !hasText ? `<figure>${html}</figure>` : html.replace(/^<img /, '<img role="presentation" '));
  }

  // Footnotes collected for this page, with backlinks to their (same-page) references.
  if (pageNotes.length > 0) {
    const lis = pageNotes
      .map(({ id, body }) => {
        const refs = ctx.pageNoteRefs.get(id) ?? [];
        const back = refs
          .map(
            (r, k) =>
              `<a href="#${esc(r)}" role="doc-backlink"${ctx.et('backlink')} class="backlink" aria-label="${esc(ctx.labels.backToReference)}${refs.length > 1 ? ` ${k + 1}` : ''}">&#8617;</a>`,
          )
          .join(' ');
        return `<aside id="${esc(id)}" role="doc-footnote"${ctx.et('footnote')} class="pdf-footnote"><p>${body}${back === '' ? '' : ` ${back}`}</p></aside>`;
      })
      .join('');
    parts.push(lis);
  }
  ctx.pageNoteTargets = undefined;
  return parts.join('');
}

function renderInferredFigure(caption: string | undefined, summary: string, ctx: Ctx): string {
  ctx.features.images = true;
  const cap = caption !== undefined && caption !== '' ? `<figcaption>${esc(caption)}</figcaption>` : '';
  return `<figure class="inferred-figure"><p>${esc(summary)}</p>${cap}</figure>`;
}

function renderPdfBody(doc: PdfDocumentIR, ctx: Ctx, st: BlockRenderState): string {
  return doc.pages.map((p) => renderPdfPage(p, ctx, st)).join('\n');
}

/* -------------------------------------------------------------------------------------------------
 * Navigation (TOC)
 * ----------------------------------------------------------------------------------------------- */

interface TocEntry {
  readonly level: number;
  readonly href: string;
  readonly text: string;
}

function buildTocList(entries: readonly TocEntry[]): string {
  if (entries.length === 0) return '';
  const stack: number[] = [];
  let html = '';
  for (const e of entries) {
    const link = `<a href="${esc(e.href)}">${esc(e.text === '' ? '—' : e.text)}</a>`;
    if (stack.length === 0) {
      html += `<ol><li>${link}`;
      stack.push(e.level);
    } else if (e.level > stack[stack.length - 1]!) {
      html += `<ol><li>${link}`;
      stack.push(e.level);
    } else {
      while (stack.length > 1 && stack[stack.length - 2]! >= e.level) {
        html += '</li></ol>';
        stack.pop();
      }
      html += `</li><li>${link}`;
      stack[stack.length - 1] = e.level;
    }
  }
  html += '</li>';
  for (let i = 1; i < stack.length; i += 1) html += '</ol></li>';
  html += '</ol>';
  return html;
}

function outlineEntries(items: readonly PdfOutlineItem[], depth: number, out: TocEntry[]): void {
  for (const item of items) {
    if (item.targetPage !== undefined && item.title.trim() !== '') {
      out.push({ level: Math.min(6, depth), href: `#page-${item.targetPage}`, text: item.title.trim() });
    }
    outlineEntries(item.children, depth + 1, out);
  }
}

function tocEntriesFor(doc: OfficeDocumentIR, ctx: Ctx, hrefPrefix: string): TocEntry[] {
  const fromHeadings: TocEntry[] = ctx.headings.map((h) => ({
    level: h.level,
    href: `${hrefPrefix}#${h.id}`,
    text: h.text,
  }));
  if (fromHeadings.length > 0 || doc.kind !== 'pdf') return fromHeadings;
  // PDF without any inferred headings: fall back to the document outline, then to a page list.
  const out: TocEntry[] = [];
  outlineEntries(doc.outlines ?? [], 1, out);
  return out.map((e) => ({ ...e, href: `${hrefPrefix}${e.href}` }));
}

/* -------------------------------------------------------------------------------------------------
 * Shared document assembly
 * ----------------------------------------------------------------------------------------------- */

const ACCESSIBLE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #111111;
  --muted: #3b3b3b;
  --link: #0033cc;
  --link-visited: #4b1f8f;
  --border: #767676;
  --surface: #f3f3f3;
  --focus: #b30000;
  --mark: #fff3a3;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #121212;
    --fg: #f2f2f2;
    --muted: #cfcfcf;
    --link: #9ec1ff;
    --link-visited: #d0b6ff;
    --border: #8a8a8a;
    --surface: #1e1e1e;
    --focus: #ffb3b3;
    --mark: #5c4d00;
  }
}
@media (prefers-contrast: more) {
  :root { --border: currentColor; --muted: var(--fg); }
  table, th, td { border-width: 2px; }
}
*, *::before, *::after { box-sizing: border-box; }
html { font-size: 100%; -webkit-text-size-adjust: 100%; }
body {
  margin: 0 auto;
  padding: 1rem 1.25rem 4rem;
  max-width: 46rem;
  background: var(--bg);
  color: var(--fg);
  font: 1.125rem/1.65 system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif;
  overflow-wrap: break-word;
}
.skip-link {
  position: absolute; left: .5rem; top: -4rem; z-index: 10;
  padding: .6rem 1rem; background: var(--fg); color: var(--bg);
  font-weight: 600; border-radius: .25rem; text-decoration: none;
}
.skip-link:focus { top: .5rem; }
a { color: var(--link); text-underline-offset: .15em; }
a:visited { color: var(--link-visited); }
a:focus-visible, [tabindex]:focus-visible, main:focus-visible, h1:focus-visible, h2:focus-visible, h3:focus-visible,
h4:focus-visible, h5:focus-visible, h6:focus-visible, table:focus-visible, figure:focus-visible {
  outline: 3px solid var(--focus); outline-offset: 2px;
}
header.doc-header { border-bottom: 2px solid var(--border); margin-bottom: 1.5rem; padding-bottom: 1rem; }
.doc-title { font-size: 2rem; line-height: 1.2; margin: 1rem 0 .5rem; font-weight: 700; }
.doc-meta { margin: 0; display: grid; grid-template-columns: max-content 1fr; gap: .15rem 1rem; color: var(--muted); font-size: 1rem; }
.doc-meta dt { font-weight: 600; }
.doc-meta dd { margin: 0; }
nav[aria-label] { background: var(--surface); border: 1px solid var(--border); border-radius: .375rem; padding: .75rem 1.25rem; margin-bottom: 2rem; }
nav ol { margin: 0; padding-inline-start: 1.25rem; }
nav li { margin: .25rem 0; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 2rem 0 .75rem; scroll-margin-top: 1rem; }
h1 { font-size: 2rem; } h2 { font-size: 1.6rem; } h3 { font-size: 1.35rem; }
h4, h5, h6 { font-size: 1.15rem; }
p, ul, ol, figure, table, math { margin: 0 0 1rem; }
ul, ol { padding-inline-start: 1.75rem; }
img { max-width: 100%; height: auto; }
figure { margin-inline: 0; }
figure.chart, figure.inferred-figure { border: 1px solid var(--border); border-radius: .375rem; padding: .75rem 1rem; }
figcaption { color: var(--muted); font-size: 1rem; margin-top: .4rem; }
figure.chart > figcaption { color: var(--fg); font-weight: 600; margin: 0 0 .5rem; }
table { border-collapse: collapse; max-width: 100%; display: block; overflow-x: auto; }
caption { font-weight: 600; text-align: start; padding-bottom: .4rem; }
th, td { border: 1px solid var(--border); padding: .4rem .65rem; vertical-align: top; text-align: start; }
th { background: var(--surface); font-weight: 600; }
.table-desc { color: var(--muted); font-size: 1rem; margin-bottom: .25rem; }
mark { background: var(--mark); color: inherit; }
ins { text-decoration: underline; } del { text-decoration: line-through; }
math[display="block"] { display: block; margin: 1rem 0; overflow-x: auto; }
.math-fallback { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
[role="doc-pagebreak"] { display: block; height: 0; scroll-margin-top: 1rem; }
section[id^="slide-"] { border-top: 2px solid var(--border); margin-top: 2rem; padding-top: .5rem; }
.speaker-notes { background: var(--surface); border-inline-start: 4px solid var(--border); padding: .5rem 1rem; margin-top: 1rem; }
.notes li { margin-bottom: .75rem; }
.notes li > p { margin-bottom: .25rem; }
.backlinks { margin: 0; font-size: 1rem; }
.pdf-footnote { border-top: 1px solid var(--border); padding-top: .4rem; font-size: 1rem; color: var(--muted); }
.caption { font-size: 1rem; color: var(--muted); }
@media (prefers-reduced-motion: no-preference) { html { scroll-behavior: smooth; } }
@media print {
  body { max-width: none; padding: 0; color: #000; background: #fff; }
  .skip-link, nav[aria-label] { display: none; }
  a { color: inherit; }
}
`.trim();

function metaRows(doc: OfficeDocumentIR, ctx: Ctx, author: string | undefined): string {
  const m = doc.metadata;
  const rows: Array<[string, string | undefined]> = [
    ['Author', author ?? m.author],
    ['Subject', m.subject],
    ['Created', m.createdAt],
    ['Modified', m.modifiedAt],
    ['Language', ctx.docLang],
    ['Format', doc.format.toUpperCase()],
  ];
  if (doc.kind === 'pdf') rows.push(['Pages', String(doc.pages.length)]);
  if (doc.kind === 'presentation') rows.push(['Slides', String(doc.slides.length)]);
  const body = rows
    .filter((r): r is [string, string] => r[1] !== undefined && r[1] !== '')
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join('');
  return body === '' ? '' : `<dl class="doc-meta">${body}</dl>`;
}

interface Assembled {
  readonly title: string;
  readonly lang: string;
  readonly dir: 'ltr' | 'rtl';
  readonly bodyHtml: string;
  readonly headerHtml: string;
  readonly ctx: Ctx;
}

function assemble(
  doc: OfficeDocumentIR,
  options: AccessibleEpubOptions,
  mode: ExportMode,
): Assembled {
  const labels: AccessibleExportLabels = { ...DEFAULT_LABELS, ...(options.labels ?? {}) };
  const lang = (options.lang ?? doc.metadata.language ?? 'en').trim() || 'en';
  const dir = resolveDirection(options.lang ?? doc.metadata.language, doc.detectedScripts);
  const rawTitle = (options.title ?? doc.metadata.title ?? '').trim();
  const title = rawTitle === '' ? labels.untitled : rawTitle;
  const ctx = new Ctx(mode, doc, labels, lang, doc.kind === 'flow' ? doc.footnotes : undefined);
  const st: BlockRenderState = { docDir: dir };
  tableCounter = 0;

  let main = '';
  if (doc.kind === 'flow') main = renderFlowBody(doc, ctx, st);
  else if (doc.kind === 'presentation') main = renderPresentationBody(doc, ctx, st);
  else main = renderPdfBody(doc, ctx, st);
  main += renderNotesSection(ctx, st);

  // Exactly one h1 whenever the body does not provide its own.
  const bodyHasH1 = ctx.headings.some((h) => h.level === 1);
  const titleEl = bodyHasH1
    ? `<p class="doc-title" id="doc-title" role="doc-title"${ctx.et('title')}>${esc(title)}</p>`
    : `<h1 class="doc-title" id="doc-title"${ctx.et('title')}>${esc(title)}</h1>`;
  const headerHtml = `<header class="doc-header">${titleEl}${metaRows(doc, ctx, options.author)}</header>`;
  return { title, lang, dir, bodyHtml: main, headerHtml, ctx };
}

/** Renders a standalone, scriptless, zero-dependency accessible HTML5 document. */
export function renderAccessibleHtmlDocument(
  doc: OfficeDocumentIR,
  options: AccessibleHtmlOptions = {},
): string {
  const a = assemble(doc, options, 'html');
  const { ctx } = a;
  const tocEntries = tocEntriesFor(doc, ctx, '');
  const nav =
    tocEntries.length > 0
      ? `<nav aria-label="${esc(ctx.labels.tableOfContents)}" id="toc">${buildTocList(tocEntries)}</nav>`
      : '';
  const csp = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  return [
    '<!doctype html>',
    `<html lang="${esc(a.lang)}" dir="${a.dir}">`,
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<meta http-equiv="Content-Security-Policy" content="${csp}" />`,
    '<meta name="color-scheme" content="light dark" />',
    '<meta name="generator" content="Office Document Viewer (accessible export)" />',
    `<title>${esc(a.title)}</title>`,
    `<style>${ACCESSIBLE_CSS}</style>`,
    '</head>',
    '<body>',
    `<a class="skip-link" href="#main">${esc(ctx.labels.skipToMain)}</a>`,
    a.headerHtml,
    nav,
    `<main id="main" tabindex="-1">${a.bodyHtml}</main>`,
    '</body>',
    '</html>',
    '',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/* -------------------------------------------------------------------------------------------------
 * Minimal stored-ZIP writer (EPUB OCF container)
 * ----------------------------------------------------------------------------------------------- */

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

/**
 * Writes an uncompressed ("stored") ZIP archive. Entry order is preserved, so a leading `mimetype` entry lands at
 * byte offset 30 exactly as EPUB 3 OCF §4.3 requires (no extra field, no compression).
 */
function zipStored(entries: readonly ZipEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const DOS_TIME = 0;
  const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01 — deterministic output
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = enc.encode(entry.name);
    const crc = crc32(entry.data);
    const size = entry.data.length;
    if (size > 0xfffffffe || offset > 0xfffffffe) throw new Error('EPUB too large for non-ZIP64 container');
    const flags = /^[\x20-\x7e]*$/.test(entry.name) ? 0 : 0x0800;

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, DOS_TIME, true);
    lv.setUint16(12, DOS_DATE, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);

    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, DOS_TIME, true);
    cv.setUint16(14, DOS_DATE, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    cd.set(name, 46);

    chunks.push(local, entry.data);
    central.push(cd);
    offset += local.length + size;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const all = [...chunks, ...central, eocd];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let pos = 0;
  for (const c of all) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/* -------------------------------------------------------------------------------------------------
 * EPUB 3
 * ----------------------------------------------------------------------------------------------- */

function fnv(seed: number, text: string): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function deterministicUuid(text: string): string {
  const hex = [0x811c9dc5, 0x1b873593, 0xcc9e2d51, 0x85ebca6b]
    .map((seed) => fnv(seed, text).toString(16).padStart(8, '0'))
    .join('');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function epubTimestamp(value: string | undefined): string {
  if (value !== undefined && value !== '') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function xhtmlPage(opts: {
  readonly lang: string;
  readonly dir: 'ltr' | 'rtl';
  readonly title: string;
  readonly body: string;
  readonly bodyAttrs?: string;
}): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE html>',
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${esc(opts.lang)}" xml:lang="${esc(opts.lang)}" dir="${opts.dir}">`,
    '<head>',
    '<meta charset="utf-8" />',
    `<title>${esc(opts.title)}</title>`,
    '<link rel="stylesheet" type="text/css" href="style.css" />',
    '</head>',
    `<body${opts.bodyAttrs ?? ''}>`,
    opts.body,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * Exports an accessible EPUB 3 publication (`application/epub+zip`) as bytes: uncompressed `mimetype` first,
 * `META-INF/container.xml`, `OEBPS/content.opf` (schema.org accessibility metadata), `OEBPS/nav.xhtml`
 * (`epub:type="toc"`), `OEBPS/content.xhtml`, `OEBPS/style.css` and packaged images.
 */
export function exportAccessibleEpub(
  doc: OfficeDocumentIR,
  options: AccessibleEpubOptions = {},
): Uint8Array {
  const a = assemble(doc, options, 'epub');
  const { ctx } = a;
  const enc = new TextEncoder();

  const content = xhtmlPage({
    lang: a.lang,
    dir: a.dir,
    title: a.title,
    body: `${a.headerHtml}\n<main id="main">${a.bodyHtml}</main>`,
  });

  // Navigation document.
  const tocEntries = tocEntriesFor(doc, ctx, 'content.xhtml');
  const entries: TocEntry[] =
    tocEntries.length > 0 ? tocEntries : [{ level: 1, href: 'content.xhtml#main', text: a.title }];
  const pageListItems =
    doc.kind === 'pdf'
      ? doc.pages
          .map(
            (p) =>
              `<li><a href="content.xhtml#page-${p.pageNumber}">${esc(p.label !== undefined && p.label !== '' ? p.label : String(p.pageNumber))}</a></li>`,
          )
          .join('')
      : '';
  const navBody = [
    `<nav epub:type="toc" role="doc-toc" id="toc" aria-label="${esc(ctx.labels.tableOfContents)}"><h1>${esc(ctx.labels.tableOfContents)}</h1>${buildTocList(entries)}</nav>`,
    `<nav epub:type="landmarks" hidden="hidden"><ol><li><a epub:type="bodymatter" href="content.xhtml#main">${esc(a.title)}</a></li></ol></nav>`,
    pageListItems === ''
      ? ''
      : `<nav epub:type="page-list" hidden="hidden" aria-label="${esc(ctx.labels.pageList)}"><ol>${pageListItems}</ol></nav>`,
  ]
    .filter((s) => s !== '')
    .join('\n');
  const nav = xhtmlPage({ lang: a.lang, dir: a.dir, title: ctx.labels.tableOfContents, body: navBody });

  // Package document.
  const identifier = options.identifier ?? `urn:uuid:${deterministicUuid(`${a.title}\u0000${content}`)}`;
  const modified = epubTimestamp(options.modified ?? doc.metadata.modifiedAt);
  const author = options.author ?? doc.metadata.author;
  const f = ctx.features;
  const accessModes = ['textual', ...(f.images || f.charts ? ['visual'] : [])];
  const features = ['structuralNavigation', 'readingOrder', 'tableOfContents'];
  if (f.math) features.push('MathML');
  if (f.altText) features.push('alternativeText');
  if (f.pageBreaks) features.push('pageBreakMarkers', 'printPageNumbers');
  const featureList = [...new Set(features)];
  const summaryParts = [
    'Reflowable EPUB with semantic headings, a table of contents and a linear reading order.',
    f.tables ? 'Data tables use header cells with scope attributes.' : '',
    f.math ? 'Equations are provided as MathML.' : '',
    f.altText ? 'Images carry text alternatives.' : '',
    doc.kind === 'pdf' ? 'Structure was inferred from an untagged or tagged PDF and may be imperfect.' : '',
  ].filter((s) => s !== '');

  const manifestItems: string[] = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />',
    `<item id="content" href="content.xhtml" media-type="application/xhtml+xml"${f.math ? ' properties="mathml"' : ''} />`,
    '<item id="css" href="style.css" media-type="text/css" />',
  ];
  let imgN = 0;
  for (const img of ctx.epubImages.values()) {
    imgN += 1;
    manifestItems.push(`<item id="img-${imgN}" href="${esc(img.href)}" media-type="${esc(img.mime)}" />`);
  }

  const opf = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="${esc(a.lang)}" dir="${a.dir}" prefix="schema: http://schema.org/">`,
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
    `<dc:identifier id="pub-id">${esc(identifier)}</dc:identifier>`,
    `<dc:title>${esc(a.title)}</dc:title>`,
    `<dc:language>${esc(a.lang)}</dc:language>`,
    author !== undefined && author !== '' ? `<dc:creator>${esc(author)}</dc:creator>` : '',
    doc.metadata.subject !== undefined && doc.metadata.subject !== ''
      ? `<dc:description>${esc(doc.metadata.subject)}</dc:description>`
      : '',
    `<meta property="dcterms:modified">${modified}</meta>`,
    ...accessModes.map((m) => `<meta property="schema:accessMode">${m}</meta>`),
    '<meta property="schema:accessModeSufficient">textual</meta>',
    ...featureList.map((x) => `<meta property="schema:accessibilityFeature">${x}</meta>`),
    '<meta property="schema:accessibilityHazard">none</meta>',
    `<meta property="schema:accessibilitySummary">${esc(summaryParts.join(' '))}</meta>`,
    '</metadata>',
    `<manifest>${manifestItems.join('')}</manifest>`,
    '<spine><itemref idref="content" /></spine>',
    '</package>',
    '',
  ]
    .filter((s) => s !== '')
    .join('\n');

  const container = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml" /></rootfiles>',
    '</container>',
    '',
  ].join('\n');

  const zipEntries: ZipEntry[] = [
    { name: 'mimetype', data: enc.encode('application/epub+zip') },
    { name: 'META-INF/container.xml', data: enc.encode(container) },
    { name: 'OEBPS/content.opf', data: enc.encode(opf) },
    { name: 'OEBPS/nav.xhtml', data: enc.encode(nav) },
    { name: 'OEBPS/content.xhtml', data: enc.encode(content) },
    { name: 'OEBPS/style.css', data: enc.encode(`${ACCESSIBLE_CSS}\n`) },
  ];
  for (const img of ctx.epubImages.values()) {
    zipEntries.push({ name: `OEBPS/${img.href}`, data: img.bytes });
  }
  return zipStored(zipEntries);
}
