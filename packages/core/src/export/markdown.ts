import type {
  BlockNode,
  CommentEntry,
  FlowDocumentIR,
  FootnoteEntry,
  InlineNode,
  ParagraphBlock,
  PresentationIR,
  RunStyle,
  TableBlock,
  TableRow,
} from '../ir/types.js';

export type RevisionViewMode = 'final' | 'all-markup' | 'original';

export interface MarkdownExportOptions {
  readonly showMarkup?: boolean;
  readonly revisionMode?: RevisionViewMode;
  readonly includeFrontmatter?: boolean;
}

function resolveRevisionMode(options: MarkdownExportOptions): RevisionViewMode {
  return options.revisionMode ?? (options.showMarkup ? 'all-markup' : 'final');
}

const HEADING_MARKS = ['#', '##', '###', '####', '#####', '######'] as const;

function isMonospaceRun(style: RunStyle, fontFamilies: ReadonlySet<string>): boolean {
  const fam = style.fontFamily;
  if (fam === undefined) return false;
  const lower = fam.toLowerCase();
  if (lower.includes('courier') || lower.includes('mono') || lower.includes('consolas') || lower.includes('menlo')) {
    return true;
  }
  return fontFamilies.has(fam);
}

function escapeTableCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

export function exportGridToMarkdownTable(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return '';
  const colCount = Math.max(...rows.map((r) => r.length), 0);
  if (colCount === 0) return '';

  const normalized = rows.map((row) => {
    const cells = [...row];
    while (cells.length < colCount) cells.push('');
    return cells.map((c) => escapeTableCell(c));
  });

  const header = normalized[0]!;
  const lines: string[] = [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
  ];
  for (let i = 1; i < normalized.length; i++) {
    lines.push(`| ${normalized[i]!.join(' | ')} |`);
  }
  return lines.join('\n');
}

class MarkdownWriter {
  private readonly lines: string[] = [];
  private readonly revisionMode: RevisionViewMode;
  private readonly monospaceFonts: ReadonlySet<string>;

  constructor(
    revisionMode: RevisionViewMode,
    fonts: readonly { readonly name: string; readonly genericFamily?: string }[],
  ) {
    this.revisionMode = revisionMode;
    this.monospaceFonts = new Set(
      fonts.filter((f) => f.genericFamily === 'monospace').map((f) => f.name),
    );
  }

  private shouldIncludeRow(row: TableRow): boolean {
    if (row.revision?.kind === 'del' && this.revisionMode === 'final') return false;
    if (row.revision?.kind === 'ins' && this.revisionMode === 'original') return false;
    return true;
  }

  push(line: string): void {
    this.lines.push(line);
  }

  blank(): void {
    if (this.lines.length > 0 && this.lines[this.lines.length - 1] !== '') this.lines.push('');
  }

  join(sep = '\n'): string {
    return this.lines.join(sep);
  }

  exportBlocks(blocks: readonly BlockNode[]): void {
    for (const block of blocks) {
      if (block.kind === 'paragraph') this.exportParagraph(block);
      else if (block.kind === 'table') this.exportTable(block);
      else if (block.kind === 'pageBreak') this.blank();
    }
  }

  private exportParagraph(p: ParagraphBlock): void {
    if (p.headingLevel !== undefined) {
      const marks = HEADING_MARKS[p.headingLevel - 1] ?? '######';
      const prefix =
        p.list !== undefined && p.list.markerText !== '' ? `${p.list.markerText} ` : '';
      const body = this.inline(p.children, p.style);
      this.push(`${marks} ${prefix}${body}`.trimEnd());
      return;
    }

    if (p.list !== undefined) {
      const indent = '  '.repeat(Math.max(0, p.list.level));
      const marker = p.list.ordered ? '1. ' : '- ';
      const body = this.inline(p.children, p.style);
      this.push(`${indent}${marker}${body}`);
      return;
    }

    const body = this.inline(p.children, p.style);
    if (body === '' && p.children.every((c) => c.kind !== 'image')) return;
    this.push(body);
  }

  private exportTable(table: TableBlock): void {
    const grid = tableToGrid(
      table,
      (blocks) => this.blocksPlain(blocks),
      (row) => this.shouldIncludeRow(row),
    );
    if (grid.length === 0) return;
    this.blank();
    this.push(exportGridToMarkdownTable(grid));
    this.blank();
  }

  private blocksPlain(blocks: readonly BlockNode[]): string {
    const parts: string[] = [];
    for (const b of blocks) {
      if (b.kind === 'paragraph') parts.push(this.plainInline(b.children));
      else if (b.kind === 'table') {
        for (const row of b.rows) {
          if (!this.shouldIncludeRow(row)) continue;
          for (const cell of row.cells) parts.push(this.blocksPlain(cell.blocks));
        }
      }
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  private plainInline(nodes: readonly InlineNode[]): string {
    let out = '';
    for (const n of nodes) {
      if (n.kind === 'text') {
        if (n.revision?.kind === 'del') {
          if (this.revisionMode === 'final') continue;
          out += this.revisionMode === 'all-markup' ? `~~${escapeTilde(n.text)}~~` : n.text;
          continue;
        }
        if (n.revision?.kind === 'ins') {
          if (this.revisionMode === 'original') continue;
          out += this.revisionMode === 'all-markup' ? `<ins>${escapeAngle(n.text)}</ins>` : n.text;
          continue;
        }
        out += n.text;
      } else if (n.kind === 'hyperlink') out += this.plainInline(n.children);
      else if (n.kind === 'ruby') out += this.plainInline(n.base);
      else if (n.kind === 'math') out += n.fallbackText;
      else if (n.kind === 'field') out += n.fallbackText;
      else if (n.kind === 'break' || n.kind === 'tab') out += ' ';
    }
    return out;
  }

  inline(nodes: readonly InlineNode[], paraStyle?: { readonly direction?: string }): string {
    let out = '';
    for (const n of nodes) {
      const piece = this.inlineNode(n, paraStyle);
      if (piece !== '') out += piece;
    }
    return out;
  }

  private inlineNode(n: InlineNode, paraStyle?: { readonly direction?: string }): string {
    switch (n.kind) {
      case 'text': {
        if (n.revision?.kind === 'del') {
          if (this.revisionMode === 'final') return '';
          if (this.revisionMode === 'all-markup') return `~~${escapeTilde(n.text)}~~`;
          return this.formatRun(n.text, n.style);
        }
        if (n.revision?.kind === 'ins') {
          if (this.revisionMode === 'original') return '';
          if (this.revisionMode === 'all-markup') return `<ins>${escapeAngle(n.text)}</ins>`;
          return this.formatRun(n.text, n.style);
        }
        return this.formatRun(n.text, n.style);
      }
      case 'break':
        return n.breakType === 'line' ? '\n' : '\n\n';
      case 'tab':
        return ' ';
      case 'hyperlink': {
        const label = this.inline(n.children, paraStyle);
        return `[${label}](${n.href})`;
      }
      case 'image':
        return `![${n.alt}](${n.assetId})`;
      case 'field':
        return this.formatRun(n.fallbackText, n.style);
      case 'footnoteRef':
        return `[^${n.noteId}]`;
      case 'math':
        if (n.display === 'block') return `\n$$\n${n.fallbackText}\n$$\n`;
        return `$${n.fallbackText}$`;
      case 'ruby': {
        const base = this.inline(n.base, paraStyle);
        return `${base}(${n.annotation})`;
      }
      case 'bookmark':
        return '';
      case 'chart': {
        const heading = n.title ? `**Chart: ${n.title}**\n\n` : '';
        if (n.series.length === 0) return heading || `[Chart: ${n.alt}]`;
        const maxLen = Math.max(n.categories.length, ...n.series.map((s) => s.values.length));
        const header = ['Category', ...n.series.map((s) => s.name)];
        const rows: string[][] = [header];
        for (let i = 0; i < maxLen; i += 1) {
          rows.push([
            n.categories[i] ?? String(i + 1),
            ...n.series.map((s) => (s.values[i] !== undefined ? String(s.values[i]) : '')),
          ]);
        }
        return `\n\n${heading}${exportGridToMarkdownTable(rows)}\n\n`;
      }
      default:
        return '';
    }
  }

  private formatRun(text: string, style: RunStyle): string {
    if (text === '') return '';
    let t = text;
    if (style.strikethrough !== undefined && style.strikethrough !== 'none') {
      t = `~~${escapeTilde(t)}~~`;
    }
    if (style.bold === true) t = `**${t}**`;
    if (style.italic === true) t = `*${t}*`;
    if (isMonospaceRun(style, this.monospaceFonts)) t = `\`${t.replace(/`/g, '\\`')}\``;
    return t;
  }
}

function escapeTilde(s: string): string {
  return s.replace(/~/g, '\\~');
}

function escapeAngle(s: string): string {
  return s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function tableToGrid(
  table: TableBlock,
  cellText: (blocks: readonly BlockNode[]) => string,
  includeRow: (row: TableRow) => boolean,
): string[][] {
  const grid: string[][] = [];
  for (const row of table.rows) {
    if (!includeRow(row)) continue;
    grid.push(row.cells.map((cell) => cellText(cell.blocks)));
  }
  return grid;
}

function footnotePlain(blocks: readonly BlockNode[], revisionMode: RevisionViewMode): string {
  const w = new MarkdownWriter(revisionMode, []);
  w.exportBlocks(blocks);
  return w.join('\n').replace(/\n+/g, ' ').trim();
}

function emitFootnotes(
  writer: MarkdownWriter,
  footnotes: Readonly<Record<string, FootnoteEntry>>,
  kind: 'footnote' | 'endnote',
  revisionMode: RevisionViewMode,
): void {
  const entries = Object.values(footnotes)
    .filter((e) => e.kind === kind)
    .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  for (const entry of entries) {
    writer.push(`[^${entry.id}]: ${footnotePlain(entry.blocks, revisionMode)}`);
  }
}

function emitComments(writer: MarkdownWriter, comments: Readonly<Record<string, CommentEntry>>): void {
  writer.blank();
  writer.push('## Comments');

  const all = Object.values(comments);
  const ids = new Set(all.map((c) => c.id));
  // Replies are attached only to a parent that exists and is not the comment itself.
  const parentOf = (c: CommentEntry): string | undefined =>
    c.parentId !== undefined && c.parentId !== c.id && ids.has(c.parentId) ? c.parentId : undefined;
  const repliesOf = new Map<string, CommentEntry[]>();
  for (const c of all) {
    const parent = parentOf(c);
    if (parent === undefined) continue;
    const list = repliesOf.get(parent) ?? [];
    list.push(c);
    repliesOf.set(parent, list);
  }

  const emitted = new Set<string>();
  const emit = (c: CommentEntry, depth: number): void => {
    if (emitted.has(c.id)) return;
    emitted.add(c.id);
    const author = c.author ?? 'Unknown';
    const date = c.date !== undefined ? ` (${c.date})` : '';
    const resolved = c.resolved === true ? ' [Resolved]' : '';
    if (depth === 0) {
      writer.push(`- **${author}**${resolved}${date}: ${c.text}`);
    } else {
      writer.push(`${'  '.repeat(depth)}- Reply by **${author}**${resolved}${date}: ${c.text}`);
    }
    for (const reply of repliesOf.get(c.id) ?? []) emit(reply, depth + 1);
  };

  // Roots first, in source order; then anything left (e.g. a reply whose parent chain loops) as top level.
  for (const c of all) if (parentOf(c) === undefined) emit(c, 0);
  for (const c of all) emit(c, 0);
}

function yamlEscape(value: string): string {
  if (/[:#{}[\],&*?]|^[\s-]/.test(value) || value.includes('\n')) {
    return JSON.stringify(value);
  }
  return value;
}

function frontmatter(metadata: { readonly title?: string; readonly author?: string }): string | undefined {
  const lines: string[] = [];
  if (metadata.title !== undefined) lines.push(`title: ${yamlEscape(metadata.title)}`);
  if (metadata.author !== undefined) lines.push(`author: ${yamlEscape(metadata.author)}`);
  if (lines.length === 0) return undefined;
  return `---\n${lines.join('\n')}\n---`;
}

function exportFlow(doc: FlowDocumentIR, options: MarkdownExportOptions): string {
  const mode = resolveRevisionMode(options);
  const writer = new MarkdownWriter(mode, doc.fonts);

  const fm =
    options.includeFrontmatter === true ? frontmatter(doc.metadata) : undefined;
  if (fm !== undefined) {
    writer.push(fm);
    writer.blank();
  }

  for (const section of doc.sections) {
    writer.exportBlocks(section.blocks);
  }

  const hasFootnotes = Object.keys(doc.footnotes).length > 0;
  if (hasFootnotes) {
    writer.blank();
    emitFootnotes(writer, doc.footnotes, 'footnote', mode);
    emitFootnotes(writer, doc.footnotes, 'endnote', mode);
  }

  if (mode === 'all-markup' && doc.comments !== undefined && Object.keys(doc.comments).length > 0) {
    emitComments(writer, doc.comments);
  }

  return writer.join('\n').trimEnd();
}

function exportPresentation(doc: PresentationIR, options: MarkdownExportOptions): string {
  const mode = resolveRevisionMode(options);
  const writer = new MarkdownWriter(mode, doc.fonts);

  const fm =
    options.includeFrontmatter === true ? frontmatter(doc.metadata) : undefined;
  if (fm !== undefined) {
    writer.push(fm);
    writer.blank();
  }

  for (let i = 0; i < doc.slides.length; i++) {
    const slide = doc.slides[i]!;
    if (i > 0) {
      writer.blank();
      writer.push('---');
      writer.blank();
    }
    const title = slide.title ?? '';
    writer.push(`## Slide ${slide.index + 1}: ${title}`.trimEnd());

    const sorted = [...slide.elements].sort((a, b) => a.zIndex - b.zIndex);
    for (const el of sorted) {
      if (el.content.type === 'text') writer.exportBlocks(el.content.blocks);
      else if (el.content.type === 'table') writer.exportBlocks([el.content.table]);
    }

    if (slide.speakerNotes !== undefined && slide.speakerNotes.length > 0) {
      const notes = new MarkdownWriter(mode, doc.fonts);
      notes.exportBlocks(slide.speakerNotes);
      const noteText = notes.join('\n').trim();
      if (noteText !== '') writer.push(`> **Speaker Notes:** ${noteText.replace(/\n/g, ' ')}`);
    }
  }

  return writer.join('\n').trimEnd();
}

export function exportDocumentToMarkdown(
  doc: FlowDocumentIR | PresentationIR,
  options: MarkdownExportOptions = {},
): string {
  if (doc.kind === 'flow') return exportFlow(doc, options);
  return exportPresentation(doc, options);
}