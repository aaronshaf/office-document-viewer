import type {
  BlockNode,
  InlineNode,
  OfficeDocumentIR,
  ParagraphBlock,
  TableBlock,
} from './types.js';
import { collectIRViolations } from './validate.js';

/** Overall trust level of a parsed document. */
export type IntegrityGrade = 'verified' | 'advisory' | 'degraded';

/** Structural tallies over the whole document (body, headers/footers, notes, slides, speaker notes). */
export interface DocumentCounts {
  readonly sections: number;
  readonly paragraphs: number;
  readonly headings: number;
  readonly tables: number;
  /** Inline images and native charts, plus picture elements on slides. */
  readonly figures: number;
  readonly equations: number;
  readonly footnotes: number;
  readonly endnotes: number;
  readonly comments: number;
  /** Text runs inside tracked insertions (`w:ins` / `w:moveTo`). */
  readonly trackedInsertions: number;
  /** Text runs inside tracked deletions (`w:del` / `w:moveFrom`). */
  readonly trackedDeletions: number;
  readonly hyperlinks: number;
  readonly slides: number;
  /** PDF page count; only present for `kind: 'pdf'` documents. */
  readonly pages?: number;
}

export interface FontIntegritySummary {
  /** Fonts declared by the document. */
  readonly total: number;
  /** Declared fonts that ship embedded font data. */
  readonly embedded: number;
}

export interface DocumentIntegrityReport {
  readonly grade: IntegrityGrade;
  /** Words (`/[\p{L}\p{N}]+/gu`) of the final text; deleted revisions are excluded. */
  readonly wordCount: number;
  /** Characters (Unicode code points) of the final text; deleted revisions are excluded. */
  readonly characterCount: number;
  /** `0` for empty documents, otherwise at least one minute at 225 words per minute. */
  readonly readingTimeMinutes: number;
  readonly counts: DocumentCounts;
  /** Number of distinct warning diagnostics. */
  readonly warningCount: number;
  /** Number of distinct error diagnostics. */
  readonly errorCount: number;
  /** Number of distinct info diagnostics. */
  readonly infoCount: number;
  /** Structural IR invariant violations (`collectIRViolations`). */
  readonly irViolationCount: number;
  readonly fonts: FontIntegritySummary;
}

const WORDS_PER_MINUTE = 225;
const WORD_RE = /[\p{L}\p{N}]+/gu;

interface Tally {
  paragraphs: number;
  headings: number;
  tables: number;
  figures: number;
  equations: number;
  trackedInsertions: number;
  trackedDeletions: number;
  hyperlinks: number;
  words: number;
  characters: number;
}

class Walker {
  readonly tally: Tally = {
    paragraphs: 0,
    headings: 0,
    tables: 0,
    figures: 0,
    equations: 0,
    trackedInsertions: 0,
    trackedDeletions: 0,
    hyperlinks: 0,
    words: 0,
    characters: 0,
  };

  /** Headers/footers are inherited by reference across sections; each block list is walked once. */
  private readonly seen = new Set<readonly BlockNode[]>();

  blocks(list: readonly BlockNode[] | undefined): void {
    if (list === undefined || this.seen.has(list)) return;
    this.seen.add(list);
    for (const block of list) {
      if (block.kind === 'paragraph') this.paragraph(block);
      else if (block.kind === 'table') this.table(block);
    }
  }

  private table(table: TableBlock): void {
    this.tally.tables += 1;
    for (const row of table.rows) {
      for (const cell of row.cells) this.blocks(cell.blocks);
    }
  }

  private paragraph(p: ParagraphBlock): void {
    this.tally.paragraphs += 1;
    if (p.headingLevel !== undefined) this.tally.headings += 1;
    const text = this.inline(p.children);
    if (text === '') return;
    this.tally.characters += countCodePoints(text.replace(/\s+/g, ' ').trim());
    const words = text.match(WORD_RE);
    if (words !== null) this.tally.words += words.length;
  }

  /** Tallies structure and returns the final (non-deleted) text of `nodes`. */
  private inline(nodes: readonly InlineNode[]): string {
    let text = '';
    for (const n of nodes) {
      switch (n.kind) {
        case 'text':
          if (n.revision?.kind === 'ins') this.tally.trackedInsertions += 1;
          else if (n.revision?.kind === 'del') {
            this.tally.trackedDeletions += 1;
            break; // deleted text is not part of the final document
          }
          text += n.text;
          break;
        case 'tab':
        case 'break':
          text += ' ';
          break;
        case 'hyperlink':
          this.tally.hyperlinks += 1;
          text += this.inline(n.children);
          break;
        case 'image':
          this.tally.figures += 1;
          break;
        case 'chart':
          this.tally.figures += 1;
          text += ` ${[n.title ?? '', ...n.categories, ...n.series.map((s) => s.name)].join(' ')} `;
          break;
        case 'math':
          this.tally.equations += 1;
          break;
        case 'field':
          if (n.fieldType !== 'page' && n.fieldType !== 'numpages' && n.fieldType !== 'date') text += n.fallbackText;
          break;
        case 'ruby':
          text += this.inline(n.base);
          break;
        default:
          break; // footnoteRef, bookmark
      }
    }
    return text;
  }
}

function countCodePoints(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

/**
 * Walks the entire IR once and reports how trustworthy and how large the parsed document is.
 *
 * Grade: `degraded` on any error diagnostic or IR violation, else `advisory` on any warning,
 * else `verified`. Info diagnostics never lower the grade.
 */
export function computeDocumentIntegrity(doc: OfficeDocumentIR): DocumentIntegrityReport {
  const walker = new Walker();
  let sections = 0;
  let footnotes = 0;
  let endnotes = 0;
  let comments = 0;
  let slides = 0;
  let pages = 0;

  if (doc.kind === 'flow') {
    sections = doc.sections.length;
    for (const section of doc.sections) {
      walker.blocks(section.blocks);
      for (const set of [section.header, section.footer]) {
        if (set === undefined) continue;
        walker.blocks(set.defaultBlocks);
        walker.blocks(set.firstBlocks);
        walker.blocks(set.evenBlocks);
      }
    }
    for (const note of Object.values(doc.footnotes)) {
      if (note.kind === 'endnote') endnotes += 1;
      else footnotes += 1;
      walker.blocks(note.blocks);
    }
    comments = doc.comments === undefined ? 0 : Object.keys(doc.comments).length;
  } else if (doc.kind === 'pdf') {
    pages = doc.pages.length;
    for (const page of doc.pages) {
      if (page.blocks.length > 0) walker.blocks(page.blocks);
      else {
        const text = page.textSpans.filter((s) => (s.opacity ?? 1) > 0).map((s) => s.text).join(' ');
        walker.blocks([{ kind: 'paragraph', style: {}, pagination: {}, children: [{ kind: 'text', text, style: {} }] }]);
      }
      walker.tally.figures += page.images.length;
      walker.tally.hyperlinks += page.annotations.filter((a) => a.href !== undefined).length;
    }
  } else {
    slides = doc.slides.length;
    for (const slide of doc.slides) {
      for (const el of slide.elements) {
        const c = el.content;
        if (c.type === 'text') walker.blocks(c.blocks);
        else if (c.type === 'table') walker.blocks([c.table]);
        else if (c.type === 'image') walker.tally.figures += 1;
      }
      walker.blocks(slide.speakerNotes);
    }
  }

  let warningCount = 0;
  let errorCount = 0;
  let infoCount = 0;
  for (const d of doc.diagnostics) {
    if (d.severity === 'error') errorCount += 1;
    else if (d.severity === 'warning') warningCount += 1;
    else infoCount += 1;
  }
  const irViolationCount = collectIRViolations(doc).length;

  const t = walker.tally;
  const grade: IntegrityGrade = errorCount > 0 || irViolationCount > 0 ? 'degraded' : warningCount > 0 ? 'advisory' : 'verified';

  return {
    grade,
    wordCount: t.words,
    characterCount: t.characters,
    readingTimeMinutes: t.words === 0 ? 0 : Math.max(1, Math.ceil(t.words / WORDS_PER_MINUTE)),
    counts: {
      sections,
      paragraphs: t.paragraphs,
      headings: t.headings,
      tables: t.tables,
      figures: t.figures,
      equations: t.equations,
      footnotes,
      endnotes,
      comments,
      trackedInsertions: t.trackedInsertions,
      trackedDeletions: t.trackedDeletions,
      hyperlinks: t.hyperlinks,
      slides,
      ...(doc.kind === 'pdf' ? { pages } : {}),
    },
    warningCount,
    errorCount,
    infoCount,
    irViolationCount,
    fonts: {
      total: doc.fonts.length,
      embedded: doc.fonts.filter((f) => f.embedded !== undefined).length,
    },
  };
}
