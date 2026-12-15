/**
 * Clean GitHub Flavored Markdown (GFM) serializer for OfficeDocumentIR (DOCX, ODT, PPTX, ODP, PDF).
 */
import type {
  BlockNode,
  ChartNode,
  FlowDocumentIR,
  InlineNode,
  OfficeDocumentIR,
  ParagraphBlock,
  PdfDocumentIR,
  PresentationIR,
  TableBlock,
} from '@office-document-viewer/core';

function escapeMdPipe(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function renderChartMarkdown(chart: ChartNode): string {
  const title = chart.title ? `**Chart: ${chart.title}**` : '**Chart**';
  if (chart.series.length === 0) return title;
  const cats = chart.categories;
  const header = ['Category', ...chart.series.map((s) => s.name || 'Series')];
  const rows: string[] = [
    `| ${header.map(escapeMdPipe).join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
  ];
  const len = Math.max(cats.length, ...chart.series.map((s) => s.values.length));
  for (let i = 0; i < len; i += 1) {
    const cells = [cats[i] ?? `${i + 1}`, ...chart.series.map((s) => String(s.values[i] ?? ''))];
    rows.push(`| ${cells.map(escapeMdPipe).join(' | ')} |`);
  }
  return `${title}\n\n${rows.join('\n')}`;
}

function renderInlineMarkdown(node: InlineNode): string {
  switch (node.kind) {
    case 'text': {
      const raw = node.text;
      if (raw === '') return '';
      const lead = /^\s+/.exec(raw)?.[0] ?? '';
      const trail = /\s+$/.exec(raw)?.[0] ?? '';
      const core = raw.trim();
      if (core === '') return raw;
      const st = node.style as Partial<typeof node.style> | undefined;
      let out = core;
      if (st?.bold === true && st?.italic === true) {
        out = `***${out}***`;
      } else if (st?.bold === true) {
        out = `**${out}**`;
      } else if (st?.italic === true) {
        out = `*${out}*`;
      }
      if (st?.strikethrough !== undefined && st.strikethrough !== 'none') {
        out = `~~${out}~~`;
      }
      return `${lead}${out}${trail}`;
    }
    case 'hyperlink': {
      const label = node.children.map(renderInlineMarkdown).join('').trim();
      if (label === '') return '';
      const href = node.href.trim();
      if (/^(?:https?:|mailto:|#)/i.test(href)) {
        return `[${label}](${href})`;
      }
      return label;
    }
    case 'field':
      return node.fallbackText;
    case 'tab':
      return ' ';
    case 'break':
      return node.breakType === 'line' ? '  \n' : '\n\n';
    case 'footnoteRef':
      return node.noteKind === 'endnote' ? `[^end-${node.marker}]` : `[^${node.marker}]`;
    case 'math': {
      const text = node.fallbackText?.trim();
      if (!text) return '';
      return node.display === 'block' ? `\n\n$$\n${text}\n$$\n\n` : `$${text}$`;
    }
    case 'image':
      return node.alt.trim() !== '' ? `![${node.alt.trim()}](image)` : '';
    case 'chart':
      return `\n\n${renderChartMarkdown(node)}\n\n`;
    case 'ruby':
      return node.base.map(renderInlineMarkdown).join('');
    case 'bookmark':
      return '';
  }
}

function renderParagraphContent(block: ParagraphBlock): string {
  return block.children
    .map(renderInlineMarkdown)
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function renderTableMarkdown(table: TableBlock): string {
  if (table.rows.length === 0) return '';
  const grid: string[][] = table.rows.map((row) =>
    row.cells.map((cell) => {
      const text = cell.blocks
        .map((b) => (b.kind === 'paragraph' ? renderParagraphContent(b) : renderBlockMarkdown(b)))
        .filter(Boolean)
        .join(' ');
      return escapeMdPipe(text);
    }),
  );
  const colCount = Math.max(...grid.map((r) => r.length), 0);
  if (colCount === 0) return '';
  const padRow = (row: string[]) => {
    const padded = [...row];
    while (padded.length < colCount) padded.push('');
    return `| ${padded.join(' | ')} |`;
  };
  const header = padRow(grid[0]!);
  const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = grid.slice(1).map(padRow);
  return [header, sep, ...body].join('\n');
}

function isCodeParagraph(block: ParagraphBlock): boolean {
  return block.styleId === 'Code' || block.styleId === 'CodeBlock';
}

function renderBlockMarkdown(block: BlockNode): string {
  switch (block.kind) {
    case 'paragraph': {
      const content = renderParagraphContent(block);
      if (content === '') return '';
      if (block.headingLevel !== undefined && block.headingLevel >= 1 && block.headingLevel <= 6) {
        const prefix = block.list?.markerText ? `${block.list.markerText} ` : '';
        return `${'#'.repeat(block.headingLevel)} ${prefix}${content}`;
      }
      if (block.list !== undefined) {
        const indent = '  '.repeat(Math.max(0, block.list.level));
        const marker = block.list.ordered
          ? block.list.markerText && /^\d+[.)]?$/.test(block.list.markerText.trim())
            ? `${block.list.markerText.trim().replace(/[.)]$/, '')}.`
            : '1.'
          : '-';
        return `${indent}${marker} ${content}`;
      }
      return content;
    }
    case 'table':
      return renderTableMarkdown(block);
    case 'pageBreak':
      return '';
  }
}

function renderBlocksMarkdown(blocks: readonly BlockNode[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < blocks.length) {
    const block = blocks[i]!;
    if (block.kind === 'paragraph' && isCodeParagraph(block)) {
      const codeLines: string[] = [];
      while (i < blocks.length) {
        const cur = blocks[i]!;
        if (cur.kind !== 'paragraph' || !isCodeParagraph(cur)) break;
        codeLines.push(cur.children.map((c) => (c.kind === 'text' ? c.text : '')).join(''));
        i += 1;
      }
      out.push(`\`\`\`\n${codeLines.join('\n')}\n\`\`\``);
      continue;
    }
    if (block.kind === 'paragraph' && block.list !== undefined && block.headingLevel === undefined) {
      const listLines: string[] = [];
      while (i < blocks.length) {
        const cur = blocks[i]!;
        if (cur.kind !== 'paragraph' || cur.list === undefined || cur.headingLevel !== undefined) {
          break;
        }
        const rendered = renderBlockMarkdown(cur);
        if (rendered !== '') listLines.push(rendered);
        i += 1;
      }
      if (listLines.length > 0) out.push(listLines.join('\n'));
      continue;
    }
    const rendered = renderBlockMarkdown(block);
    if (rendered !== '') out.push(rendered);
    i += 1;
  }
  return out.join('\n\n');
}

function flowToMarkdown(doc: FlowDocumentIR): string {
  const parts: string[] = [];
  for (const section of doc.sections) {
    const body = renderBlocksMarkdown(section.blocks);
    if (body !== '') parts.push(body);
  }
  const allNotes = Object.values(doc.footnotes);
  const fnEntries = allNotes.filter((n) => n.kind !== 'endnote');
  const endEntries = allNotes.filter((n) => n.kind === 'endnote');
  if (fnEntries.length > 0) {
    const fnLines = fnEntries
      .map((fn, idx) => {
        const marker = fn.id.replace(/^fn/i, '') || String(idx + 1);
        const text = renderBlocksMarkdown(fn.blocks).replace(/\n+/g, ' ').trim();
        return text !== '' ? `[^${marker}]: ${text}` : '';
      })
      .filter(Boolean);
    if (fnLines.length > 0) parts.push(fnLines.join('\n'));
  }
  if (endEntries.length > 0) {
    const endLines = endEntries
      .map((en, idx) => {
        const marker = en.id.replace(/^en/i, '') || String(idx + 1);
        const text = renderBlocksMarkdown(en.blocks).replace(/\n+/g, ' ').trim();
        return text !== '' ? `[^end-${marker}]: ${text}` : '';
      })
      .filter(Boolean);
    if (endLines.length > 0) parts.push(endLines.join('\n'));
  }
  return parts.join('\n\n');
}

function presentationToMarkdown(doc: PresentationIR): string {
  const slides: string[] = [];
  for (const slide of doc.slides) {
    const parts: string[] = [`## Slide ${slide.index + 1}`];
    for (const el of slide.elements) {
      if (el.content.type === 'text') {
        const text = renderBlocksMarkdown(el.content.blocks);
        if (text !== '') parts.push(text);
      } else if (el.content.type === 'table') {
        const tbl = renderTableMarkdown(el.content.table);
        if (tbl !== '') parts.push(tbl);
      } else if (el.content.type === 'chart') {
        const chartMd = renderChartMarkdown(el.content.chart);
        if (chartMd !== '') parts.push(chartMd);
      }
    }
    if (slide.speakerNotes !== undefined && slide.speakerNotes.length > 0) {
      const notesText = renderBlocksMarkdown(slide.speakerNotes);
      if (notesText !== '') {
        parts.push(
          notesText
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n'),
        );
      }
    }
    slides.push(parts.join('\n\n'));
  }
  return slides.join('\n\n---\n\n');
}

function pdfToMarkdown(doc: PdfDocumentIR): string {
  const pages: string[] = [];
  for (const page of doc.pages) {
    const content =
      page.blocks.length > 0
        ? renderBlocksMarkdown(page.blocks)
        : page.textSpans.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim();
    if (content !== '') {
      pages.push(content);
    }
  }
  return pages.join('\n\n');
}

/** Converts any parsed OfficeDocumentIR (DOCX, ODT, PPTX, ODP, PDF) to clean GFM Markdown. */
export function documentToMarkdown(doc: OfficeDocumentIR): string {
  if (doc.kind === 'flow') return flowToMarkdown(doc);
  if (doc.kind === 'presentation') return presentationToMarkdown(doc);
  return pdfToMarkdown(doc);
}

/**
 * Converts clean semantic HTML (such as clipboard HTML from `extractCleanDocumentCopy` or
 * `extractIntelligentPdfSelection`) into GitHub Flavored Markdown.
 */
export function semanticHtmlToMarkdown(html: string): string {
  if (typeof DOMParser === 'undefined') {
    return html.replace(/<[^>]+>/g, '').trim();
  }
  const parsed = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const renderNode = (node: Node, listDepth = 0): string => {
    if (node.nodeType === 3) {
      return (node.textContent ?? '').replace(/\u00A0/g, ' ');
    }
    if (node.nodeType !== 1) return '';
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    const children = () => Array.from(el.childNodes).map((c) => renderNode(c, listDepth)).join('');
    switch (tag) {
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6': {
        const level = Number(tag.slice(1));
        const text = children().trim();
        return text ? `${'#'.repeat(level)} ${text}\n\n` : '';
      }
      case 'p': {
        const text = children().trim();
        return text ? `${text}\n\n` : '';
      }
      case 'br':
        return '  \n';
      case 'strong':
      case 'b': {
        const text = children().trim();
        return text ? `**${text}**` : '';
      }
      case 'em':
      case 'i': {
        const text = children().trim();
        return text ? `*${text}*` : '';
      }
      case 'del':
      case 's': {
        const text = children().trim();
        return text ? `~~${text}~~` : '';
      }
      case 'code': {
        if (el.parentElement?.tagName.toLowerCase() === 'pre') {
          return el.textContent ?? '';
        }
        const text = (el.textContent ?? '').trim();
        return text ? `\`${text}\`` : '';
      }
      case 'pre': {
        const text = (el.textContent ?? '').replace(/\n$/, '');
        return text ? `\`\`\`\n${text}\n\`\`\`\n\n` : '';
      }
      case 'a': {
        const label = children().trim();
        const href = (el.getAttribute('href') ?? '').trim();
        if (!label) return '';
        return /^(?:https?:|mailto:|#)/i.test(href) ? `[${label}](${href})` : label;
      }
      case 'ul':
      case 'ol': {
        const ordered = tag === 'ol';
        const items = Array.from(el.children)
          .filter((child) => child.tagName.toLowerCase() === 'li')
          .map((li, idx) => {
            const inner = Array.from(li.childNodes)
              .map((c) => renderNode(c, listDepth + 1))
              .join('')
              .trim();
            const indent = '  '.repeat(listDepth);
            return `${indent}${ordered ? `${idx + 1}.` : '-'} ${inner}`;
          })
          .filter(Boolean);
        return items.length > 0 ? `${items.join('\n')}\n\n` : '';
      }
      case 'table': {
        const rows = Array.from(el.querySelectorAll('tr')).map((tr) =>
          Array.from(tr.children)
            .filter((c) => c.tagName.toLowerCase() === 'th' || c.tagName.toLowerCase() === 'td')
            .map((cell) => escapeMdPipe(Array.from(cell.childNodes).map((c) => renderNode(c, listDepth)).join(''))),
        );
        if (rows.length === 0) return '';
        const cols = Math.max(...rows.map((r) => r.length), 0);
        if (cols === 0) return '';
        const pad = (r: string[]) => {
          const out = [...r];
          while (out.length < cols) out.push('');
          return `| ${out.join(' | ')} |`;
        };
        const sep = `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`;
        return `${[pad(rows[0]!), sep, ...rows.slice(1).map(pad)].join('\n')}\n\n`;
      }
      case 'blockquote': {
        const text = children().trim();
        if (!text) return '';
        return `${text
          .split('\n')
          .map((l) => (l === '' ? '>' : `> ${l}`))
          .join('\n')}\n\n`;
      }
      default:
        return children();
    }
  };
  return Array.from(parsed.body.childNodes)
    .map((n) => renderNode(n))
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
