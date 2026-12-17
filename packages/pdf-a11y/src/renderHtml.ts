import type {
  PdfA11yBlockNode,
  PdfA11yDocument,
  PdfA11yInlineNode,
  PdfA11yLabeledWidget,
  PdfA11yListItem,
  PdfA11yPageResult,
  PdfA11yProvenance,
  PdfA11yTableRow,
  RenderAccessibleHtmlOptions,
} from './types.js';

const ENT: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ENT[c] ?? c);
}

function escapeAttr(text: string): string {
  return escapeHtml(text);
}

const SAFE_HREF = /^(?:https?:|mailto:|#)/i;

function sanitizeHref(href: string | undefined): string | undefined {
  if (href === undefined || href.trim() === '') return undefined;
  const trimmed = href.trim();
  if (SAFE_HREF.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) return undefined;
  return undefined;
}

function provAttrs(p: PdfA11yProvenance, include: boolean): string {
  if (!include) return '';
  return ` data-a11y-source="${escapeAttr(p.source)}" data-a11y-confidence="${escapeAttr(String(p.confidence))}" data-a11y-rule="${escapeAttr(p.rule)}"`;
}

function bboxStyle(bbox: PdfA11yProvenance['bbox']): string {
  const left = bbox.x0;
  const top = bbox.y0;
  const width = Math.max(0, bbox.x1 - bbox.x0);
  const height = Math.max(0, bbox.y1 - bbox.y0);
  return `position:absolute;left:${left}pt;top:${top}pt;width:${width}pt;height:${height}pt;margin:0;padding:0;border:0;overflow:hidden;`;
}

function renderInlines(inlines: readonly PdfA11yInlineNode[]): string {
  let out = '';
  for (const node of inlines) {
    switch (node.kind) {
      case 'text': {
        let inner = escapeHtml(node.text);
        if (node.mono === true) inner = `<code>${inner}</code>`;
        if (node.bold === true) inner = `<strong>${inner}</strong>`;
        if (node.italic === true) inner = `<em>${inner}</em>`;
        out += inner;
        break;
      }
      case 'link': {
        const href = sanitizeHref(node.href);
        const label = escapeHtml(node.text);
        if (href !== undefined) out += `<a href="${escapeAttr(href)}">${label}</a>`;
        else if (node.targetPage !== undefined) out += `<a href="#pdf-page-${node.targetPage}">${label}</a>`;
        else out += label;
        break;
      }
      case 'note-ref': {
        const id = node.targetFootnoteId;
        if (id !== undefined) {
          out += `<a role="doc-noteref" href="#${escapeAttr(id)}">${escapeHtml(node.marker)}</a>`;
        } else {
          out += escapeHtml(node.marker);
        }
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function meetsConfidence(p: PdfA11yProvenance, min: number): boolean {
  return p.confidence >= min;
}

function renderBlock(block: PdfA11yBlockNode, minConfidence: number, includeProv: boolean): string {
  const p = block.provenance;
  const attrs = provAttrs(p, includeProv);
  const dir = 'dir' in block && block.dir === 'rtl' ? ' dir="rtl"' : '';

  if (block.kind === 'heading' && meetsConfidence(p, minConfidence)) {
    const level = block.level;
    const tag = `h${level}`;
    return `<${tag}${attrs}${dir}>${renderInlines(block.inlines)}</${tag}>`;
  }

  if (block.kind === 'paragraph' || (block.kind === 'heading' && !meetsConfidence(p, minConfidence))) {
    const paraText = block.text;
    const inlines = block.inlines;
    const continued =
      block.kind === 'paragraph' && block.continuedFromPrevPage === true ? ' data-continued="true"' : '';
    return `<p${attrs}${dir}${continued}>${renderInlines(inlines.length > 0 ? inlines : [{ kind: 'text', text: paraText }])}</p>`;
  }

  if (block.kind === 'list' && meetsConfidence(p, minConfidence)) {
    const tag = block.ordered ? 'ol' : 'ul';
    const start = block.ordered && block.start !== undefined && block.start !== 1 ? ` start="${block.start}"` : '';
    const items = renderNestedListItems(block.items, block.ordered);
    return `<${tag}${attrs}${dir}${start}>${items}</${tag}>`;
  }

  if (block.kind === 'list' && !meetsConfidence(p, minConfidence)) {
  return `<p${attrs}${dir}>${escapeHtml(block.items.map((i) => i.text).join(' '))}</p>`;
  }

  if (block.kind === 'table' && meetsConfidence(p, minConfidence)) {
    return renderTable(block, attrs, dir);
  }

  if (block.kind === 'table' && !meetsConfidence(p, minConfidence)) {
    return `<p${attrs}${dir}>${escapeHtml(block.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' '))}</p>`;
  }

  if (block.kind === 'code-block' && meetsConfidence(p, minConfidence)) {
    const code = escapeHtml(block.lines.join('\n'));
    return `<pre${attrs}><code>${code}</code></pre>`;
  }

  if (block.kind === 'code-block' && !meetsConfidence(p, minConfidence)) {
    return `<p${attrs}>${escapeHtml(block.text)}</p>`;
  }

  if (block.kind === 'figure' && meetsConfidence(p, minConfidence)) {
    const cap = block.caption !== undefined ? `<figcaption>${escapeHtml(block.caption)}</figcaption>` : '';
    const missing = block.altMissing === true ? ' data-alt-missing="true"' : '';
    return `<figure role="figure"${attrs}${missing} aria-label="${escapeAttr(block.alt)}">${cap}</figure>`;
  }

  if (block.kind === 'formula' && meetsConfidence(p, minConfidence)) {
    const role = block.display === 'block' ? 'math' : 'math';
    return `<div role="${role}" aria-label="${escapeAttr(block.ariaLabel)}"${attrs}>${block.mathml}</div>`;
  }

  if (block.kind === 'figure' && !meetsConfidence(p, minConfidence)) {
    return `<p${attrs}>${escapeHtml(block.alt)}</p>`;
  }

  if (block.kind === 'footnote' && meetsConfidence(p, minConfidence)) {
    return `<aside role="doc-footnote" id="${escapeAttr(block.id)}"${attrs}><p>${renderInlines(block.inlines)}</p></aside>`;
  }

  if (block.kind === 'footnote' && !meetsConfidence(p, minConfidence)) {
    return `<p${attrs}>${escapeHtml(block.text)}</p>`;
  }

  return '';
}

function renderListItemBody(item: PdfA11yListItem): string {
  const marker =
    item.markerText !== undefined && item.markerText !== ''
      ? `<span class="pdf-a11y-lbl" aria-hidden="true">${escapeHtml(item.markerText)} </span>`
      : '';
  const body = renderInlines(item.inlines.length > 0 ? item.inlines : [{ kind: 'text', text: item.text }]);
  return `${marker}<span class="pdf-a11y-lbody">${body}</span>`;
}

function listTagForItems(items: readonly PdfA11yListItem[], index: number, fallbackOrdered: boolean): 'ol' | 'ul' {
  const item = items[index];
  if (item?.markerText !== undefined && item.markerText !== '') {
    const m = item.markerText.trim();
    if (/^(\d+|[ivxlcdm]+|[a-z])([.)]|$)|^\([a-z0-9]+\)/i.test(m)) return 'ol';
    return 'ul';
  }
  return fallbackOrdered ? 'ol' : 'ul';
}

function renderNestedListItemsFrom(
  items: readonly PdfA11yListItem[],
  start: number,
  baseLevel: number,
  ordered: boolean,
): { readonly html: string; readonly next: number } {
  const tag = listTagForItems(items, start, ordered);
  const parts: string[] = [];
  let i = start;
  while (i < items.length && items[i]!.level >= baseLevel) {
    const item = items[i]!;
    if (item.level > baseLevel) break;
    let inner = renderListItemBody(item);
    i += 1;
    if (i < items.length && items[i]!.level > baseLevel) {
      const nested = renderNestedListItemsFrom(items, i, baseLevel + 1, ordered);
      inner += nested.html;
      i = nested.next;
    }
    parts.push(`<li>${inner}</li>`);
  }
  return { html: parts.length > 0 ? `<${tag}>${parts.join('')}</${tag}>` : '', next: i };
}

/** Emit nested `ul`/`ol` trees from flat items with PDF-style `level` indices. */
function renderNestedListItems(items: readonly PdfA11yListItem[], ordered: boolean): string {
  if (items.length === 0) return '';
  const base = Math.min(...items.map((it) => it.level));
  return renderNestedListItemsFrom(items, 0, base, ordered).html;
}

function renderTable(
  block: Extract<PdfA11yBlockNode, { readonly kind: 'table' }>,
  attrs: string,
  dir: string,
): string {
  const caption = block.caption !== undefined ? `<caption>${escapeHtml(block.caption)}</caption>` : '';
  const headRows: string[] = [];
  const bodyRows: string[] = [];
  for (const row of block.rows) {
    const html = `<tr>${row.cells.map((cell) => renderTableCell(cell, row.isHeaderRow || cell.isHeader)).join('')}</tr>`;
    if (row.isHeaderRow) headRows.push(html);
    else bodyRows.push(html);
  }
  const thead = headRows.length > 0 ? `<thead>${headRows.join('')}</thead>` : '';
  const tbody = bodyRows.length > 0 ? `<tbody>${bodyRows.join('')}</tbody>` : '';
  return `<table${attrs}${dir}>${caption}${thead}${tbody}</table>`;
}

function renderTableCell(
  cell: PdfA11yTableRow['cells'][number],
  forceHeader: boolean,
): string {
  const isHeader = forceHeader || cell.isHeader;
  const tag = isHeader ? 'th' : 'td';
  const scope = isHeader && cell.scope !== undefined ? ` scope="${cell.scope}"` : '';
  const colspan = cell.colSpan !== undefined && cell.colSpan > 1 ? ` colspan="${cell.colSpan}"` : '';
  const rowspan = cell.rowSpan !== undefined && cell.rowSpan > 1 ? ` rowspan="${cell.rowSpan}"` : '';
  const inner = cell.inlines.length > 0 ? renderInlines(cell.inlines) : escapeHtml(cell.text);
  return `<${tag}${scope}${colspan}${rowspan}>${inner}</${tag}>`;
}

function renderSemanticPage(page: PdfA11yPageResult, minConfidence: number, includeProv: boolean): string {
  const label = page.pageNumber;
  const blocksHtml = page.blocks
    .filter((b) => b.kind !== 'footnote')
    .map((b) => renderBlock(b, minConfidence, includeProv))
    .join('');
  const mathHtml = (page.math ?? []).map((m) => m.mathml).join('');
  const footnotesHtml = page.footnotes.map((f) => renderBlock(f, minConfidence, includeProv)).join('');
  return `<section class="pdf-a11y-page" data-page="${label}" aria-label="Page ${label}">${blocksHtml}${mathHtml}${footnotesHtml}</section>`;
}

function renderOverlayWidget(w: PdfA11yLabeledWidget, includeProv: boolean): string {
  const attrs = includeProv
    ? ` data-a11y-source="${escapeAttr(w.source === 'author' ? 'author' : 'inferred')}" data-a11y-confidence="${escapeAttr(String(w.confidence))}" data-a11y-rule="${escapeAttr(w.rule)}"`
    : '';
  const style = `${bboxStyle(w.rect)}clip:rect(0,0,0,0);white-space:nowrap;`;
  return `<div role="group" aria-label="${escapeAttr(w.label)}"${attrs} style="${escapeAttr(style)}"></div>`;
}

function renderSpatialPage(page: PdfA11yPageResult, minConfidence: number, includeProv: boolean): string {
  const pieces: string[] = [];
  const pageStyle = `position:relative;width:${page.widthPt}pt;height:${page.heightPt}pt;`;
  for (const block of page.blocks) {
    if (block.kind === 'figure' && meetsConfidence(block.provenance, minConfidence)) {
      const style = `${bboxStyle(block.provenance.bbox)}clip:rect(0,0,0,0);`;
      const attrs = provAttrs(block.provenance, includeProv);
      pieces.push(
        `<figure role="figure" aria-label="${escapeAttr(block.alt)}"${attrs} style="${escapeAttr(style)}"><figcaption class="pdf-a11y-sr-only">${escapeHtml(block.alt)}</figcaption></figure>`,
      );
    }
    if (block.kind === 'table' && meetsConfidence(block.provenance, minConfidence)) {
      const style = `${bboxStyle(block.provenance.bbox)}clip:rect(0,0,0,0);`;
      const attrs = provAttrs(block.provenance, includeProv);
      const summary = block.caption ?? block.rows.flatMap((r) => r.cells.map((c) => c.text)).join(', ');
      pieces.push(`<table aria-label="${escapeAttr(summary)}"${attrs} style="${escapeAttr(style)}"></table>`);
    }
  }
  for (const expr of page.math ?? []) {
    const style = `${bboxStyle(expr.bbox)}clip:rect(0,0,0,0);`;
    pieces.push(
      `<div role="math" aria-label="${escapeAttr(expr.ariaLabel)}" style="${escapeAttr(style)}">${expr.mathml}</div>`,
    );
  }
  for (const w of page.widgets) {
    pieces.push(renderOverlayWidget(w, includeProv));
  }
  return `<section class="pdf-a11y-page pdf-a11y-overlay" data-page="${page.pageNumber}" aria-label="Page ${page.pageNumber}" style="${escapeAttr(pageStyle)}">${pieces.join('')}</section>`;
}

/** Emits XSS-safe accessible HTML5/ARIA for a semantic accessibility document. */
export function renderAccessibleHtml(doc: PdfA11yDocument, options: RenderAccessibleHtmlOptions = {}): string {
  const mode = options.mode ?? 'semantic-flow';
  const minConfidence = options.minConfidence ?? 0.6;
  const includeProv = options.includeProvenanceAttrs !== false;
  const lang = doc.lang !== undefined ? ` lang="${escapeAttr(doc.lang)}"` : '';
  const pages =
    mode === 'spatial-overlay'
      ? doc.pages.map((p) => renderSpatialPage(p, minConfidence, includeProv)).join('')
      : doc.pages.map((p) => renderSemanticPage(p, minConfidence, includeProv)).join('');
  return `<article class="pdf-a11y-doc"${lang}>${pages}</article>`;
}