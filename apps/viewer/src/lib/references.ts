import type {
  BlockNode,
  InlineNode,
  OfficeDocumentIR,
} from '@office-document-viewer/core';

/**
 * Academic reference extraction for the Inspector's References ledger. Walks the document IR
 * (flow sections, footnotes/endnotes, slides and speaker notes) and collects external links that
 * look like scholarly citations, plus bare DOIs typed into visible text.
 */

export interface ExtractedReference {
  /** Normalized dedupe key: `doi:<lowercased doi>` or `url:<normalized url>`. */
  readonly id: string;
  /** Canonical display title: link text, surrounding citation text, or the identifier itself. */
  readonly title: string;
  /** Resolvable URL (`https://doi.org/<doi>` for DOIs). */
  readonly url: string;
  /** Bare DOI such as `10.1038/nature12373`, when one was found. */
  readonly doi?: string;
  /** Where the reference was first seen. */
  readonly source: 'body' | 'footnote' | 'slide';
}

const ACADEMIC_HOST_PATTERNS: readonly RegExp[] = [
  /doi\.org\//i,
  /arxiv\.org\//i,
  /pubmed/i,
  /ncbi\.nlm\.nih\.gov/i,
  /jstor\.org/i,
  /ieee\.org/i,
  /acm\.org/i,
  /springer\.com/i,
  /nature\.com/i,
  /sciencedirect\.com/i,
  /plos\.org/i,
  /cran\.r-project\.org/i,
  /scholar\.google/i,
  /semanticscholar/i,
  /orcid\.org/i,
];

const DOI_PATTERN = /10\.\d{4,9}\/[^\s"<>]+/g;

/** Sentence punctuation and unbalanced closers that trail a DOI in running prose. */
function trimDoi(raw: string): string {
  let doi = raw;
  for (;;) {
    const last = doi.slice(-1);
    if (/[.,;:!?'"’”]/.test(last)) {
      doi = doi.slice(0, -1);
      continue;
    }
    const closers: Record<string, string> = { ')': '(', ']': '[', '}': '{', '>': '<' };
    const opener = closers[last];
    if (
      opener !== undefined &&
      doi.split(last).length > doi.split(opener).length
    ) {
      doi = doi.slice(0, -1);
      continue;
    }
    return doi;
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Finds every DOI in `text` (a visible string or an href), trimmed and de-prefixed. */
function findDois(text: string): string[] {
  const found: string[] = [];
  for (const candidate of [text, safeDecode(text)]) {
    for (const match of candidate.matchAll(DOI_PATTERN)) {
      const doi = trimDoi(match[0]);
      if (/^10\.\d{4,9}\/\S+$/.test(doi) && !found.some((f) => f.toLowerCase() === doi.toLowerCase())) {
        found.push(doi);
      }
    }
  }
  return found;
}

/** Lowercases scheme/host, drops `www.`, fragment and trailing slashes so `http`/`https` variants dedupe. */
function normalizeUrl(href: string): string {
  const trimmed = href.trim();
  try {
    const url = new URL(trimmed);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const path = url.pathname.replace(/\/+$/, '');
    return `${host}${path}${url.search}`;
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '').toLowerCase();
  }
}

function looksAcademic(href: string): boolean {
  return ACADEMIC_HOST_PATTERNS.some((pattern) => pattern.test(href));
}

function isHttpUrl(href: string): boolean {
  return /^https?:\/\//i.test(href.trim());
}

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncate(value: string, max = 200): string {
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
}

function inlineText(nodes: readonly InlineNode[]): string {
  const parts: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'text') {
      parts.push(node.text);
    } else if (node.kind === 'hyperlink') {
      parts.push(inlineText(node.children));
    } else if (node.kind === 'ruby') {
      parts.push(inlineText(node.base));
    }
  }
  return parts.join('');
}

class ReferenceCollector {
  private readonly byId = new Map<string, ExtractedReference>();

  list(): ExtractedReference[] {
    return [...this.byId.values()];
  }

  private add(ref: ExtractedReference): void {
    const existing = this.byId.get(ref.id);
    if (existing === undefined) {
      this.byId.set(ref.id, ref);
      return;
    }
    // Keep the first sighting, but upgrade an identifier-only title to a descriptive one.
    const existingIsBare = existing.title === (existing.doi ?? existing.url);
    const incomingIsBare = ref.title === (ref.doi ?? ref.url);
    if (existingIsBare && !incomingIsBare) {
      this.byId.set(ref.id, { ...existing, title: ref.title });
    }
  }

  private addDoi(doi: string, title: string, source: ExtractedReference['source']): void {
    this.add({
      id: `doi:${doi.toLowerCase()}`,
      title: title === '' ? doi : title,
      url: `https://doi.org/${doi}`,
      doi,
      source,
    });
  }

  private addUrl(
    href: string,
    title: string,
    source: ExtractedReference['source'],
  ): void {
    const trimmed = href.trim();
    this.add({
      id: `url:${normalizeUrl(trimmed)}`,
      title: title === '' ? trimmed : title,
      url: trimmed,
      source,
    });
  }

  private visitInlines(
    nodes: readonly InlineNode[],
    context: string,
    source: ExtractedReference['source'],
  ): void {
    for (const node of nodes) {
      if (node.kind === 'hyperlink') {
        const href = node.href.trim();
        const label = collapse(inlineText(node.children));
        const dois = findDois(href);
        if (dois.length > 0) {
          const [doi] = dois;
          if (doi !== undefined) {
            const meaningful = label !== '' && findDois(label).length === 0 && !isHttpUrl(label);
            this.addDoi(doi, meaningful ? truncate(label) : truncate(context), source);
          }
        } else if (node.external && isHttpUrl(href) && looksAcademic(href)) {
          const meaningful = label !== '' && !isHttpUrl(label);
          this.addUrl(href, meaningful ? truncate(label) : truncate(context), source);
        }
        this.visitInlines(node.children, context, source);
      }
    }
  }

  visitParagraphChildren(
    children: readonly InlineNode[],
    source: ExtractedReference['source'],
  ): void {
    const text = collapse(inlineText(children));
    // Context title: the paragraph text with its identifiers removed (typical bibliography entry).
    const context = collapse(
      text.replace(DOI_PATTERN, '').replace(/https?:\/\/\S+/g, '').replace(/\bdoi:?\s*$/i, ''),
    );
    this.visitInlines(children, context, source);
    for (const doi of findDois(text)) {
      this.addDoi(doi, truncate(context), source);
    }
  }

  visitBlocks(blocks: readonly BlockNode[], source: ExtractedReference['source']): void {
    for (const block of blocks) {
      if (block.kind === 'paragraph') {
        this.visitParagraphChildren(block.children, source);
      } else if (block.kind === 'table') {
        for (const row of block.rows) {
          for (const cell of row.cells) {
            this.visitBlocks(cell.blocks, source);
          }
        }
      }
    }
  }
}

/** Collects de-duplicated academic citations / DOIs from every part of the document. */
export function extractDocumentReferences(doc: OfficeDocumentIR): ExtractedReference[] {
  const collector = new ReferenceCollector();
  if (doc.kind === 'flow') {
    for (const section of doc.sections) {
      collector.visitBlocks(section.blocks, 'body');
    }
    for (const note of Object.values(doc.footnotes)) {
      collector.visitBlocks(note.blocks, 'footnote');
    }
  } else if (doc.kind === 'pdf') {
    for (const page of doc.pages) {
      collector.visitBlocks(page.blocks, 'body');
    }
  } else {
    for (const slide of doc.slides) {
      for (const element of slide.elements) {
        const { content } = element;
        if (content.type === 'text') {
          collector.visitBlocks(content.blocks, 'slide');
        } else if (content.type === 'table') {
          collector.visitBlocks([content.table], 'slide');
        }
      }
      if (slide.speakerNotes !== undefined) {
        collector.visitBlocks(slide.speakerNotes, 'slide');
      }
    }
  }
  return collector.list();
}

function bibtexEscape(value: string): string {
  return value
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/([&%$#_{}])/g, '\\$1')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}');
}

/** BibTeX entries: `@article` when a DOI is known, `@misc` for plain URLs. */
export function referencesToBibTeX(refs: readonly ExtractedReference[]): string {
  return refs
    .map((ref, index) => {
      const type = ref.doi === undefined ? 'misc' : 'article';
      const fields: string[] = [`  title = {${bibtexEscape(ref.title)}}`];
      if (ref.doi !== undefined) {
        fields.push(`  doi = {${ref.doi}}`);
      }
      fields.push(`  url = {${ref.url}}`);
      return `@${type}{ref${index + 1},\n${fields.join(',\n')}\n}`;
    })
    .join('\n\n');
}

/** RIS records (`TY`, `TI`, `DO`, `UR`, `ER`), one blank line between records. */
export function referencesToRIS(refs: readonly ExtractedReference[]): string {
  return refs
    .map((ref) => {
      const lines = ['TY  - ELEC', `TI  - ${ref.title.replace(/[\r\n]+/g, ' ')}`];
      if (ref.doi !== undefined) {
        lines.push(`DO  - ${ref.doi}`);
      }
      lines.push(`UR  - ${ref.url}`, 'ER  - ');
      return lines.join('\n');
    })
    .join('\n\n');
}

/** CSL-JSON array (pretty-printed) importable by Zotero, Mendeley and pandoc-citeproc. */
export function referencesToCslJson(refs: readonly ExtractedReference[]): string {
  const items = refs.map((ref, index) => ({
    id: `ref${index + 1}`,
    type: ref.doi === undefined ? 'webpage' : 'article-journal',
    title: ref.title,
    ...(ref.doi === undefined ? {} : { DOI: ref.doi }),
    URL: ref.url,
  }));
  return JSON.stringify(items, null, 2);
}
