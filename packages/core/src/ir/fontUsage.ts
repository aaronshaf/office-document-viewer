import type {
  BlockNode,
  FlowDocumentIR,
  FontDescriptor,
  InlineNode,
  OfficeDocumentIR,
  PdfDocumentIR,
  PresentationIR,
  RunStyle,
} from './types.js';

export interface DocumentFontUsageEntry {
  readonly family: string;
  readonly normalizedFamily: string;
  readonly weights: readonly number[];
  readonly styles: readonly ('normal' | 'italic')[];
  readonly sampleCodepoints: readonly number[];
  readonly declaredOnly: boolean;
}

export interface DocumentFontUsage {
  readonly entries: readonly DocumentFontUsageEntry[];
  readonly activelyUsed: readonly DocumentFontUsageEntry[];
  readonly declaredOnly: readonly DocumentFontUsageEntry[];
}

const MAX_SAMPLE_CODEPOINTS = 512;
const MAX_EXTENDED_SAMPLE_CODEPOINTS = 2048;

interface ActiveFamilyAccumulator {
  readonly family: string;
  readonly normalizedFamily: string;
  readonly weights: Set<number>;
  readonly styles: Set<'normal' | 'italic'>;
  readonly codepoints: Set<number>;
}

/** Extracts and normalizes the primary font family token from a CSS or Office family string. */
function cleanFontFamily(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const primary = trimmed.split(',')[0]?.trim() ?? trimmed;
  return primary.replace(/^['"]+|['"]+$/g, '').trim();
}

function normalizeFontFamily(raw: string): string {
  return cleanFontFamily(raw).toLowerCase();
}

function addSampleCodepoints(target: Set<number>, text: string | undefined): void {
  if (text === undefined || text === '') return;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20) continue;
    if (target.size < MAX_SAMPLE_CODEPOINTS || (cp > 0xff && target.size < MAX_EXTENDED_SAMPLE_CODEPOINTS)) {
      target.add(cp);
    }
  }
}

function resolveMathFontFamily(fonts: readonly FontDescriptor[]): string {
  for (const font of fonts) {
    const norm = normalizeFontFamily(font.name);
    if (norm === 'cambria math' || norm === 'stix two math' || norm.endsWith(' math')) {
      return cleanFontFamily(font.name);
    }
  }
  return 'Cambria Math';
}

function extractMathMlFontFamily(mathml: string): string | undefined {
  const attrMatch = /\bfontfamily\s*=\s*["']([^"']+)["']/i.exec(mathml);
  if (attrMatch?.[1] !== undefined && attrMatch[1].trim() !== '') {
    return attrMatch[1];
  }
  const styleMatch = /\bfont-family\s*:\s*([^;"']+)/i.exec(mathml);
  if (styleMatch?.[1] !== undefined && styleMatch[1].trim() !== '') {
    return styleMatch[1];
  }
  return undefined;
}

class FontUsageCollector {
  private readonly active = new Map<string, ActiveFamilyAccumulator>();
  private readonly seenBlockLists = new Set<readonly BlockNode[]>();
  private readonly defaultMathFamily: string;

  constructor(fonts: readonly FontDescriptor[]) {
    this.defaultMathFamily = resolveMathFontFamily(fonts);
  }

  record(
    rawFamily: string | undefined,
    bold: boolean | undefined,
    italic: boolean | undefined,
    text: string | undefined,
  ): void {
    if (rawFamily === undefined) return;
    const clean = cleanFontFamily(rawFamily);
    if (clean === '') return;
    const norm = clean.toLowerCase();

    let acc = this.active.get(norm);
    if (acc === undefined) {
      acc = {
        family: clean,
        normalizedFamily: norm,
        weights: new Set<number>(),
        styles: new Set<'normal' | 'italic'>(),
        codepoints: new Set<number>(),
      };
      this.active.set(norm, acc);
    }

    acc.weights.add(bold === true ? 700 : 400);
    acc.styles.add(italic === true ? 'italic' : 'normal');
    addSampleCodepoints(acc.codepoints, text);
  }

  private recordRunStyle(style: RunStyle | undefined, text: string | undefined): void {
    if (style === undefined) return;
    this.record(style.fontFamily, style.bold, style.italic, text);
  }

  walkBlocks(blocks: readonly BlockNode[] | undefined): void {
    if (blocks === undefined || this.seenBlockLists.has(blocks)) return;
    this.seenBlockLists.add(blocks);

    for (const block of blocks) {
      if (block.kind === 'paragraph') {
        if (block.list?.markerStyle !== undefined) {
          this.recordRunStyle(block.list.markerStyle, block.list.markerText);
        }
        if (block.children.length === 0 && block.style.emptyLineFontFamily !== undefined) {
          this.record(block.style.emptyLineFontFamily, false, false, '');
        }
        this.walkInlines(block.children);
      } else if (block.kind === 'table') {
        for (const row of block.rows) {
          for (const cell of row.cells) {
            this.walkBlocks(cell.blocks);
          }
        }
      }
    }
  }

  private walkInlines(nodes: readonly InlineNode[]): void {
    for (const node of nodes) {
      switch (node.kind) {
        case 'text':
          this.recordRunStyle(node.style, node.text);
          break;
        case 'field':
          this.recordRunStyle(node.style, node.fallbackText);
          break;
        case 'hyperlink':
          this.walkInlines(node.children);
          break;
        case 'ruby':
          this.walkInlines(node.base);
          break;
        case 'math': {
          const maybeStyled = node as { readonly style?: RunStyle };
          if (maybeStyled.style?.fontFamily !== undefined) {
            this.recordRunStyle(maybeStyled.style, node.fallbackText);
          } else {
            const mathMlFamily = extractMathMlFontFamily(node.mathml);
            this.record(mathMlFamily ?? this.defaultMathFamily, false, false, node.fallbackText);
          }
          break;
        }
        default:
          break;
      }
    }
  }

  walkFlow(doc: FlowDocumentIR): void {
    for (const section of doc.sections) {
      this.walkBlocks(section.blocks);
      for (const set of [section.header, section.footer]) {
        if (set === undefined) continue;
        this.walkBlocks(set.defaultBlocks);
        this.walkBlocks(set.firstBlocks);
        this.walkBlocks(set.evenBlocks);
      }
    }
    for (const note of Object.values(doc.footnotes)) {
      this.walkBlocks(note.blocks);
    }
  }

  walkPdf(doc: PdfDocumentIR): void {
    for (const page of doc.pages) {
      for (const span of page.textSpans) {
        this.record(span.fontFamily, span.bold, span.italic, span.text);
      }
      for (const path of page.paths) {
        if (path.clipText !== undefined) {
          this.record(
            path.clipText.fontFamily,
            path.clipText.bold,
            path.clipText.italic,
            path.clipText.text,
          );
        }
      }
      for (const img of page.images) {
        if (img.clipText !== undefined) {
          this.record(
            img.clipText.fontFamily,
            img.clipText.bold,
            img.clipText.italic,
            img.clipText.text,
          );
        }
      }
    }
  }

  walkPresentation(doc: PresentationIR): void {
    for (const slide of doc.slides) {
      for (const element of slide.elements) {
        if (element.content.type === 'text') {
          this.walkBlocks(element.content.blocks);
        } else if (element.content.type === 'table') {
          this.walkBlocks([element.content.table]);
        }
      }
      this.walkBlocks(slide.speakerNotes);
    }
  }

  build(declaredFonts: readonly FontDescriptor[]): DocumentFontUsage {
    const activelyUsed: DocumentFontUsageEntry[] = [];
    for (const acc of this.active.values()) {
      const weights = [...acc.weights].sort((a, b) => a - b);
      const styles: ('normal' | 'italic')[] = [];
      if (acc.styles.has('normal')) styles.push('normal');
      if (acc.styles.has('italic')) styles.push('italic');
      const sampleCodepoints = [...acc.codepoints].sort((a, b) => a - b);
      activelyUsed.push({
        family: acc.family,
        normalizedFamily: acc.normalizedFamily,
        weights,
        styles,
        sampleCodepoints,
        declaredOnly: false,
      });
    }

    const declaredOnly: DocumentFontUsageEntry[] = [];
    const seenDeclared = new Set<string>();
    for (const font of declaredFonts) {
      const clean = cleanFontFamily(font.name);
      if (clean === '') continue;
      const norm = clean.toLowerCase();
      if (this.active.has(norm) || seenDeclared.has(norm)) continue;
      seenDeclared.add(norm);
      declaredOnly.push({
        family: clean,
        normalizedFamily: norm,
        weights: [],
        styles: [],
        sampleCodepoints: [],
        declaredOnly: true,
      });
    }

    return {
      entries: [...activelyUsed, ...declaredOnly],
      activelyUsed,
      declaredOnly,
    };
  }
}

/**
 * Walks active runs across a parsed `OfficeDocumentIR` (Flow, PDF, or Presentation)
 * and distinguishes actively rendered families, weights, styles, and sample codepoints
 * from unused `doc.fonts` declarations (`declaredOnly: true`).
 */
export function collectDocumentFontUsage(doc: OfficeDocumentIR): DocumentFontUsage {
  const collector = new FontUsageCollector(doc.fonts);
  if (doc.kind === 'flow') {
    collector.walkFlow(doc);
  } else if (doc.kind === 'pdf') {
    collector.walkPdf(doc);
  } else {
    collector.walkPresentation(doc);
  }
  return collector.build(doc.fonts);
}
