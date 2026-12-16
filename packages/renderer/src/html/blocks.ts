import type {
  BlockNode,
  DocumentSection,
  FlowDocumentIR,
  PageSetup,
  ParagraphBlock,
  TextboxFrameStyle,
} from '@office-document-viewer/core';

import type { RenderContext, RenderMode } from './context.js';
import {
  bordersToCss,
  cssDeclAttr,
  cssDeclToRecord,
  dirAttr,
  escapeAttr,
  escapeHtml,
  pt,
  spacingToCssPadding,
  styleAttr,
} from './escape.js';
import {
  allocateHeadingId,
  extractPlainText,
  paragraphHasTabLeader,
  paragraphUsesHangingTabSlot,
  renderParagraphInlines,
  resolveTabLeaderHangingLayout,
} from './inlines.js';
import { paragraphStyleCss, runStyleCss, sectionColumnsStyle, sectionPageBoxStyle } from './styles.js';
import { renderTable } from './tables.js';

function isDropCapFrameParagraph(block: BlockNode): block is ParagraphBlock {
  if (block.kind !== 'paragraph') {
    return false;
  }
  if (block.style.dropCapLines === undefined || block.style.dropCapLines <= 0) {
    return false;
  }
  const plain = extractPlainText(block.children).trim();
  return plain.length > 0 && plain.length <= 3;
}

function paragraphClassAttr(paragraph: ParagraphBlock): string {
  const classes = ['odv-paragraph'];
  if (paragraphHasTabLeader(paragraph) || paragraphUsesHangingTabSlot(paragraph)) {
    classes.push('odv-has-tab-leader');
  }
  if (paragraph.style.dropCapLines !== undefined && paragraph.style.dropCapLines > 0) {
    const plain = extractPlainText(paragraph.children).trim();
    classes.push(plain.length > 0 && plain.length <= 3 ? 'odv-drop-cap-frame' : 'odv-drop-cap');
  }
  return classes.join(' ');
}

function shouldShowMarginLineNumber(ln: NonNullable<PageSetup['lineNumbering']>, n: number): boolean {
  return ln.countBy === 1 || (n > 0 && n % ln.countBy === 0);
}

function paragraphLineNumberAttrs(p: ParagraphBlock, ctx: RenderContext): { classSuffix: string; dataAttr: string } {
  if (
    !ctx.lineNumbersEnabled ||
    !ctx.bodyLineNumbersActive ||
    ctx.inHeaderFooter ||
    ctx.tableCellDepth > 0 ||
    ctx.lineNumbering === undefined ||
    p.style.suppressLineNumbers === true
  ) {
    return { classSuffix: '', dataAttr: '' };
  }
  const ln = ctx.lineNumbering;
  const n = ctx.lineNumberCounter;
  ctx.lineNumberCounter += 1;
  if (!shouldShowMarginLineNumber(ln, n)) {
    return { classSuffix: '', dataAttr: '' };
  }
  return {
    classSuffix: ' odv-line-numbered',
    dataAttr: ` data-line-number="${n}"`,
  };
}

function syncLineNumberingState(
  ctx: RenderContext,
  pageSetup: PageSetup,
  event: 'section' | 'page',
): void {
  const ln = pageSetup.lineNumbering;
  if (ln === undefined) {
    ctx.lineNumbering = undefined;
    ctx.lineNumbersEnabled = false;
    return;
  }
  const hadActiveLn = ctx.lineNumbering !== undefined;
  ctx.lineNumbering = ln;
  ctx.lineNumbersEnabled = true;
  const restart = ln.restart;
  if (event === 'page' && restart === 'newPage') {
    ctx.lineNumberCounter = ln.start;
    return;
  }
  if (event === 'section') {
    if (restart === 'continuous' && hadActiveLn) {
      return;
    }
    if (restart === 'newSection' || restart === 'newPage' || !hadActiveLn) {
      ctx.lineNumberCounter = ln.start;
    }
  }
}

function withBodyLineNumbers<T>(ctx: RenderContext, run: () => T): T {
  const prev = ctx.bodyLineNumbersActive;
  ctx.bodyLineNumbersActive = ctx.lineNumbersEnabled;
  const result = run();
  ctx.bodyLineNumbersActive = prev;
  return result;
}

function renderedHtmlHasVisibleFlow(html: string): boolean {
  if (/<(?:img|svg|math|br|hr|input|canvas|object|iframe)\b/i.test(html)) {
    return true;
  }
  return html.replace(/<[^>]+>/g, '').trim().length > 0;
}

/**
 * ECMA-376 §17.3.1.24 `w:pBdr`: a paragraph border is drawn outside the text column by `w:space` plus the line width, so
 * the text keeps its indent and the border (and any `w:shd` fill, which runs to the outer border edge) extends past the
 * margins. The distances are exposed as custom properties that the DOCX stylesheet turns into negative inline margins.
 */
function paragraphBorderOutsetCss(p: ParagraphBlock): string {
  if (p.textboxFrame !== undefined) return '';
  const borders = p.style.borders;
  if (borders === undefined) return '';
  const outset = (edge: { readonly style: string; readonly widthPt: number; readonly spacePt?: number } | undefined): number =>
    edge === undefined || edge.style === 'none' ? 0 : Math.round(((edge.spacePt ?? 0) + edge.widthPt) * 100) / 100;
  const left = outset(borders.left);
  const right = outset(borders.right);
  const parts: string[] = [];
  if (left > 0) parts.push(`--odv-bdr-out-l: ${pt(left)}`);
  if (right > 0) parts.push(`--odv-bdr-out-r: ${pt(right)}`);
  return parts.join('; ');
}

function withParagraphBorderOutset(css: string, p: ParagraphBlock): string {
  const outset = paragraphBorderOutsetCss(p);
  return outset === '' ? css : css === '' ? outset : `${css}; ${outset}`;
}

function renderParagraph(p: ParagraphBlock, ctx: RenderContext): string {
  const { paragraphStyle, hangingTabLeaderPt } = resolveTabLeaderHangingLayout(p);
  const styleSource: ParagraphBlock = { ...p, style: paragraphStyle };
  const inner = renderParagraphInlines(p, ctx, hangingTabLeaderPt);
  // ECMA-376 §17.3.1 / ODF 1.3: a paragraph containing only whitespace or hidden note anchors
  // still occupies one line box in Word/Writer, whereas HTML collapses a plain space to 0px.
  const body =
    inner.length === 0
      ? '<br />'
      : !renderedHtmlHasVisibleFlow(inner)
        ? `${inner}<br />`
        : inner;
  const className = paragraphClassAttr(p);
  const { classSuffix: lineClassSuffix, dataAttr: lineDataAttr } = paragraphLineNumberAttrs(p, ctx);
  const fullClassName = `${className}${lineClassSuffix}`;

  if (p.headingLevel !== undefined) {
    const plain = extractPlainText(p.children);
    const marker = p.list?.markerText?.trim();
    const outlineText =
      marker !== undefined && marker.length > 0 && plain.trim().length > 0
        ? `${marker} ${plain.trim()}`
        : plain.trim();
    const id = allocateHeadingId(ctx, outlineText || plain, p.id);
    if (outlineText.length > 0) {
      ctx.outline.push({ id, level: p.headingLevel, text: outlineText });
    }
    const level = p.headingLevel;
    const layout = paragraphStyleCss(paragraphStyle, p.pagination, ctx, styleSource);
    const headingMarkerStyle = p.list?.markerStyle;
    const headingMarkerCss =
      headingMarkerStyle !== undefined && Object.keys(headingMarkerStyle).length > 0
        ? runStyleCss(headingMarkerStyle, ctx.fonts, ctx)
        : '';
    const markerHtml =
      marker !== undefined && marker.length > 0
        ? `<span class="odv-heading-marker" aria-hidden="true"${cssDeclAttr(headingMarkerCss)}>${escapeHtml(marker)} </span>`
        : '';
    return `<h${level} id="${escapeAttr(id)}" class="${fullClassName}${layout.classSuffix}"${lineDataAttr}${layout.dataAttrs}${dirAttr(p.style.direction)}${styleAttr(cssDeclToRecord(withParagraphBorderOutset(layout.css, p)))}>${markerHtml}${body}</h${level}>`;
  }

  const layout = paragraphStyleCss(paragraphStyle, p.pagination, ctx, styleSource);
  return `<p class="${fullClassName}${layout.classSuffix}"${lineDataAttr}${layout.dataAttrs}${dirAttr(p.style.direction)}${styleAttr(cssDeclToRecord(withParagraphBorderOutset(layout.css, p)))}>${body}</p>`;
}
function renderBlock(block: BlockNode, ctx: RenderContext): string {
  switch (block.kind) {
    case 'paragraph':
      return renderParagraph(block, ctx);
    case 'table':
      return renderTable(block, ctx);
    case 'pageBreak':
      return '<div class="odv-page-break" role="separator" aria-label="Page break"></div>';
    default: {
      const _exhaustive: never = block;
      return _exhaustive;
    }
  }
}

function textboxFrameId(paragraph: ParagraphBlock): string | undefined {
  const id = paragraph.textboxFrame?.id;
  return id !== undefined && id.length > 0 ? id : undefined;
}

function textboxHasVisibleContent(paragraphs: readonly ParagraphBlock[]): boolean {
  for (const p of paragraphs) {
    if (extractPlainText(p.children).trim().length > 0) return true;
    for (const child of p.children) {
      if (
        child.kind === 'image' ||
        child.kind === 'math' ||
        child.kind === 'chart' ||
        child.kind === 'footnoteRef' ||
        child.kind === 'field' ||
        child.kind === 'ruby'
      ) {
        return true;
      }
      if (child.kind === 'hyperlink' && child.children.some((c) => c.kind === 'image' || c.kind === 'math' || c.kind === 'chart')) {
        return true;
      }
    }
  }
  return false;
}

function textboxHasExplicitChrome(frame: TextboxFrameStyle): boolean {
  const hasBg = frame.backgroundColor !== undefined && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(frame.backgroundColor);
  const hasBorder = bordersToCss(frame.borders).length > 0;
  return hasBg || hasBorder;
}

const DEFAULT_TEXTBOX_PADDING = { top: 6, right: 10, bottom: 6, left: 10 } as const;

function textboxAsideStyle(frame: TextboxFrameStyle, ctx: RenderContext): string {
  void ctx;
  const decls: string[] = [];
  const bg = frame.backgroundColor;
  if (bg !== undefined && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(bg)) {
    decls.push(`background-color: ${bg}`);
  } else {
    decls.push('background-color: var(--odv-surface-bg)');
  }
  const borderCss = bordersToCss(frame.borders);
  if (borderCss.length > 0) {
    decls.push(borderCss);
  } else {
    decls.push('border: 1px solid var(--odv-border-color)');
  }
  decls.push(spacingToCssPadding(frame.paddingPt ?? DEFAULT_TEXTBOX_PADDING));
  if (frame.widthPt !== undefined && frame.widthPt > 0) {
    decls.push(`max-width: ${pt(frame.widthPt)}`);
  }
  if (frame.borderRadiusPt !== undefined && frame.borderRadiusPt > 0) {
    decls.push(`border-radius: ${pt(frame.borderRadiusPt)}`);
  }
  if (frame.align === 'center') {
    decls.push('margin-left: auto', 'margin-right: auto');
  } else if (frame.align === 'right') {
    decls.push('margin-left: auto');
  }
  return decls.join('; ');
}

function renderBlocks(blocks: readonly BlockNode[], ctx: RenderContext): string {
  const parts: string[] = [];
  let i = 0;
  while (i < blocks.length) {
    const block = blocks[i];
    if (block === undefined) {
      i += 1;
      continue;
    }
    if (block.kind === 'paragraph') {
      const frameId = textboxFrameId(block);
      if (frameId !== undefined && block.textboxFrame !== undefined) {
        let end = i + 1;
        while (end < blocks.length) {
          const next = blocks[end];
          if (next === undefined || next.kind !== 'paragraph' || textboxFrameId(next) !== frameId) {
            break;
          }
          end += 1;
        }
        const frame = block.textboxFrame;
        const group = blocks.slice(i, end) as ParagraphBlock[];
        if (!textboxHasVisibleContent(group) && !textboxHasExplicitChrome(frame)) {
          i = end;
          continue;
        }
        const inner = group.map((b) => renderParagraph(b, ctx)).join('');
        parts.push(`<aside class="odv-textbox" data-textbox-id="${escapeAttr(frameId)}"${cssDeclAttr(textboxAsideStyle(frame, ctx))}>${inner}</aside>`);
        i = end;
        continue;
      }
    }
    if (block.kind === 'paragraph' && block.list !== undefined && block.headingLevel === undefined) {
      const listHtml = renderListGroup(blocks, i, ctx);
      parts.push(listHtml.html);
      i = listHtml.nextIndex;
      continue;
    }
    // ECMA-376 §17.3.1.11 w:framePr w:dropCap: keep a drop-cap paragraph glued to its
    // following host paragraph so CSS multi-column/page layout never tears them apart.
    if (isDropCapFrameParagraph(block)) {
      const next = blocks[i + 1];
      if (
        next !== undefined &&
        next.kind === 'paragraph' &&
        next.list === undefined &&
        next.headingLevel === undefined &&
        next.textboxFrame === undefined
      ) {
        parts.push(`<div class="odv-drop-cap-group">${renderParagraph(block, ctx)}${renderParagraph(next, ctx)}</div>`);
        i += 2;
        continue;
      }
    }
    parts.push(renderBlock(block, ctx));
    i += 1;
  }
  return parts.join('');
}

interface ListGroupResult {
  readonly html: string;
  readonly nextIndex: number;
}

function renderListGroup(
  blocks: readonly BlockNode[],
  start: number,
  ctx: RenderContext,
): ListGroupResult {
  const first = blocks[start];
  if (first === undefined || first.kind !== 'paragraph' || first.list === undefined) {
    return { html: '', nextIndex: start + 1 };
  }

  let end = start;
  while (end < blocks.length) {
    const b = blocks[end];
    if (
      b === undefined ||
      b.kind !== 'paragraph' ||
      b.list === undefined ||
      b.headingLevel !== undefined
    ) {
      break;
    }
    end += 1;
  }

  const slice = blocks.slice(start, end).filter(
    (b): b is ParagraphBlock => b.kind === 'paragraph' && b.list !== undefined,
  );

  const html = renderListForest(slice, ctx);
  return { html, nextIndex: end };
}

interface ListTreeNode {
  readonly paragraph: ParagraphBlock;
  readonly children: ListTreeNode[];
}

function buildListForest(paragraphs: readonly ParagraphBlock[]): ListTreeNode[] {
  const root: ListTreeNode[] = [];
  const stack: { level: number; node: ListTreeNode }[] = [];

  for (const paragraph of paragraphs) {
    const list = paragraph.list;
    if (list === undefined) {
      continue;
    }
    const node: ListTreeNode = { paragraph, children: [] };
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top === undefined || top.level < list.level) {
        break;
      }
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      root.push(node);
    } else {
      parent.node.children.push(node);
    }
    stack.push({ level: list.level, node });
  }

  return root;
}

function hasCustomMarkers(nodes: readonly ListTreeNode[]): boolean {
  return nodes.some((node) => {
    const list = node.paragraph.list;
    if (list === undefined) {
      return false;
    }
    if (list.markerText !== undefined && list.markerText.length > 0) {
      return true;
    }
    return list.markerStyle !== undefined && Object.keys(list.markerStyle).length > 0;
  });
}

function renderListContainer(nodes: readonly ListTreeNode[], ctx: RenderContext): string {
  if (nodes.length === 0) {
    return '';
  }
  const ordered = nodes[0]?.paragraph.list?.ordered ?? false;
  const tag = ordered ? 'ol' : 'ul';
  const cls = hasCustomMarkers(nodes) ? 'odv-list odv-list-custom' : 'odv-list';
  const startVal = nodes[0]?.paragraph.list?.start;
  const startAttr =
    ordered && startVal !== undefined && startVal > 1 ? ` start="${startVal}"` : '';
  return `<${tag} class="${cls}"${startAttr}>${nodes.map((node) => renderListItem(node, ctx)).join('')}</${tag}>`;
}

function renderListForest(paragraphs: readonly ParagraphBlock[], ctx: RenderContext): string {
  if (paragraphs.length === 0) {
    return '';
  }
  const forest = buildListForest(paragraphs);
  return renderListContainer(forest, ctx);
}

function customListRowLayout(
  p: ParagraphBlock,
): { rowCss: string; liCss: string; markerMinWidthPt?: number; contentStyle: ParagraphBlock['style'] } {
  const leftPt = p.style.indentLeftPt;
  const firstPt = p.style.firstLineIndentPt;
  const hangingPt = firstPt !== undefined && firstPt < 0 ? -firstPt : 0;
  const level = p.list?.level ?? 0;

  let markerStartPt: number;
  if (leftPt !== undefined) {
    markerStartPt = Math.max(0, leftPt - hangingPt);
  } else {
    markerStartPt = (level + 1) * 18;
  }

  const rowDecls: string[] = [];
  if (markerStartPt > 0) {
    rowDecls.push(`padding-inline-start: ${pt(markerStartPt)}`);
  }

  // Hoist vertical paragraph margins (spaceBeforePt / spaceAfterPt) onto the enclosing <li> so
  // standard CSS block margin collapsing applies across adjacent paragraphs and list boundaries
  // (ECMA-376 §17.3.1.33 max(after, before)) instead of being trapped inside the flex .odv-list-row.
  const liDecls: string[] = [];
  if (p.style.spaceBeforePt !== undefined && p.style.spaceBeforePt > 0) {
    liDecls.push(`margin-top: ${pt(p.style.spaceBeforePt)}`);
  }
  if (p.style.spaceAfterPt !== undefined && p.style.spaceAfterPt > 0) {
    liDecls.push(`margin-bottom: ${pt(p.style.spaceAfterPt)}`);
  }

  // Strip indentLeftPt, negative hanging firstLineIndentPt, and hoisted vertical margins from the inner <p>
  // because `.odv-list-item-custom` + `.odv-list-row` + `.odv-list-marker` own them cleanly.
  const {
    indentLeftPt: _dropLeft,
    firstLineIndentPt: _dropFirst,
    spaceBeforePt: _dropBefore,
    spaceAfterPt: _dropAfter,
    ...restStyle
  } = p.style;
  const contentStyle: ParagraphBlock['style'] =
    firstPt !== undefined && firstPt > 0 ? { ...restStyle, firstLineIndentPt: firstPt } : restStyle;

  return {
    rowCss: rowDecls.join('; '),
    liCss: liDecls.join('; '),
    ...(hangingPt > 0 ? { markerMinWidthPt: hangingPt } : {}),
    contentStyle,
  };
}

function markerCustomPropertyCss(style: NonNullable<ParagraphBlock['list']>['markerStyle']): string {
  if (style === undefined) {
    return '';
  }
  const props: string[] = [];
  if (style.color !== undefined) {
    props.push(`--odv-marker-color: ${style.color}`);
  }
  if (style.fontFamily !== undefined) {
    props.push(`--odv-marker-font: ${style.fontFamily}`);
  }
  if (style.fontSizePt !== undefined) {
    props.push(`--odv-marker-size: ${pt(style.fontSizePt)}`);
  }
  if (style.bold === true) {
    props.push('--odv-marker-weight: bold');
  } else if (style.bold === false) {
    props.push('--odv-marker-weight: normal');
  }
  if (style.italic === true) {
    props.push('--odv-marker-style: italic');
  } else if (style.italic === false) {
    props.push('--odv-marker-style: normal');
  }
  return props.join('; ');
}

/**
 * True when a list paragraph's only visible content is a native chart (ignoring whitespace-only text).
 * ECMA-376 §17.9.7 / §17.3.1.12: the numbering label is followed by a tab to the text indent; an inline object that
 * cannot fit on that first line (a 432 pt chart beside an 18 pt marker in a 451 pt column) is moved to the next
 * line while the label stays behind, exactly as Word and LibreOffice lay it out.
 */
function isChartOnlyListParagraph(p: ParagraphBlock): boolean {
  let sawChart = false;
  for (const child of p.children) {
    if (child.kind === 'chart') {
      sawChart = true;
    } else if (child.kind === 'text') {
      if (child.text.trim().length > 0) return false;
    } else if (child.kind !== 'break') {
      return false;
    }
  }
  return sawChart;
}

/** Row CSS addition letting an unfit chart wrap beneath its bullet instead of baseline-aligning the marker at its bottom edge. */
const CHART_ONLY_ROW_CSS = 'flex-wrap: wrap; align-items: flex-start';

function renderListItem(node: ListTreeNode, ctx: RenderContext): string {
  const liBody = renderParagraphInlines(node.paragraph, ctx);
  const markerText = node.paragraph.list?.markerText;
  const children = renderListContainer(node.children, ctx);
  const className = paragraphClassAttr(node.paragraph);

  if (markerText !== undefined && markerText.length > 0) {
    const layoutParts = customListRowLayout(node.paragraph);
    const { liCss, markerMinWidthPt, contentStyle } = layoutParts;
    const rowCss = isChartOnlyListParagraph(node.paragraph)
      ? [layoutParts.rowCss, CHART_ONLY_ROW_CSS].filter(Boolean).join('; ')
      : layoutParts.rowCss;
    const layout = paragraphStyleCss(contentStyle, node.paragraph.pagination, ctx, node.paragraph);
    const bodyHtml =
      layout.css || layout.dataAttrs || layout.classSuffix
        ? `<p class="${className}${layout.classSuffix}"${layout.dataAttrs}${dirAttr(node.paragraph.style.direction)}${styleAttr(cssDeclToRecord(layout.css))}>${liBody || '<br />'}</p>`
        : `<span class="odv-list-body">${liBody || '<br />'}</span>`;
    const markerStyle = node.paragraph.list?.markerStyle;
    const firstTextRun = node.paragraph.children.find((c) => c.kind === 'text');
    const inheritedMarkerStyle: typeof markerStyle = (() => {
      const base = markerStyle ?? {};
      const ff = base.fontFamily ?? firstTextRun?.style.fontFamily;
      const fs = base.fontSizePt ?? firstTextRun?.style.fontSizePt;
      if (markerStyle !== undefined && Object.keys(markerStyle).length > 0) {
        return {
          ...markerStyle,
          ...(ff !== undefined ? { fontFamily: ff } : {}),
          ...(fs !== undefined ? { fontSizePt: fs } : {}),
        };
      }
      if (ff !== undefined || fs !== undefined) {
        return {
          ...(ff !== undefined ? { fontFamily: ff } : {}),
          ...(fs !== undefined ? { fontSizePt: fs } : {}),
        };
      }
      return undefined;
    })();
    const markerRunCss =
      inheritedMarkerStyle !== undefined && Object.keys(inheritedMarkerStyle).length > 0
        ? runStyleCss(inheritedMarkerStyle, ctx.fonts, ctx)
        : '';
    const markerCss = [
      markerCustomPropertyCss(markerStyle),
      markerMinWidthPt !== undefined ? `min-width: ${pt(markerMinWidthPt)}` : '',
      markerRunCss,
    ]
      .filter(Boolean)
      .join('; ');
    const markerHtml = `<span class="odv-list-marker" aria-hidden="true"${cssDeclAttr(markerCss)}>${escapeHtml(markerText)}</span>`;
    return `<li class="odv-list-item-custom"${cssDeclAttr(liCss)}><div class="odv-list-row"${dirAttr(node.paragraph.style.direction)}${cssDeclAttr(rowCss)}>${markerHtml}<div class="odv-list-content">${bodyHtml}</div></div>${children}</li>`;
  }

  const markerStyle = node.paragraph.list?.markerStyle;
  if (markerStyle !== undefined && Object.keys(markerStyle).length > 0) {
    const { rowCss, liCss, markerMinWidthPt, contentStyle } = customListRowLayout(node.paragraph);
    const layout = paragraphStyleCss(contentStyle, node.paragraph.pagination, ctx, node.paragraph);
    const markerCss = [
      markerCustomPropertyCss(markerStyle),
      runStyleCss(markerStyle, ctx.fonts, ctx),
      markerMinWidthPt !== undefined ? `min-width: ${pt(markerMinWidthPt)}` : '',
    ]
      .filter(Boolean)
      .join('; ');
    const markerHtml = `<span class="odv-list-marker" aria-hidden="true"${cssDeclAttr(markerCss)}></span>`;
    const bodyHtml =
      layout.css || layout.dataAttrs || layout.classSuffix
        ? `<p class="${className}${layout.classSuffix}"${layout.dataAttrs}${dirAttr(node.paragraph.style.direction)}${styleAttr(cssDeclToRecord(layout.css))}>${liBody || '<br />'}</p>`
        : `<span class="odv-list-body">${liBody || '<br />'}</span>`;
    const liCombinedCss = [markerCustomPropertyCss(markerStyle), liCss].filter(Boolean).join('; ');
    return `<li class="odv-list-item-custom"${cssDeclAttr(liCombinedCss)}><div class="odv-list-row"${dirAttr(node.paragraph.style.direction)}${cssDeclAttr(rowCss)}>${markerHtml}<div class="odv-list-content">${bodyHtml}</div></div>${children}</li>`;
  }

  const layout = paragraphStyleCss(node.paragraph.style, node.paragraph.pagination, ctx, node.paragraph);
  const pWrap =
    layout.css || layout.dataAttrs || layout.classSuffix
      ? `<p class="${className}${layout.classSuffix}"${layout.dataAttrs}${dirAttr(node.paragraph.style.direction)}${styleAttr(cssDeclToRecord(layout.css))}>${liBody || '<br />'}</p>`
      : liBody || '<br />';
  return `<li>${pWrap}${children}</li>`;
}

/**
 * PDF layout inference marks monospace runs as `styleId: 'Code'` paragraphs (core `a11yInference`).
 * Only paragraphs that are plain prose lines qualify; headings and list items keep their semantics.
 */
export function isInferredCodeParagraph(block: BlockNode): block is ParagraphBlock {
  return (
    block.kind === 'paragraph' &&
    block.styleId === 'Code' &&
    block.headingLevel === undefined &&
    block.list === undefined
  );
}

/**
 * Renders a run of consecutive inferred code paragraphs as one `<pre><code>` block so assistive
 * technology announces code as code. Each paragraph becomes one line; the text inside a paragraph
 * is emitted as the IR provides it (core joins wrapped lines, so intra-paragraph breaks are not recoverable here).
 */
export function renderInferredCodeBlock(paragraphs: readonly ParagraphBlock[]): string {
  const text = paragraphs.map((p) => extractPlainText(p.children)).join('\n');
  return `<pre class="odv-code-block" data-a11y-source="inferred"><code>${escapeHtml(text)}</code></pre>`;
}

export { renderBlocks, renderParagraph, paragraphClassAttr, syncLineNumberingState, withBodyLineNumbers };
