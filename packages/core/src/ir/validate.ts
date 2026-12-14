import { sanitizeHref } from '../security/sanitize.js';
import type { BlockNode, InlineNode, OfficeDocumentIR, TableBlock } from './types.js';

export class IRValidationError extends Error {
  readonly violations: readonly string[];

  constructor(violations: readonly string[]) {
    super(`Invalid document IR (${violations.length} violation${violations.length === 1 ? '' : 's'}): ${violations.slice(0, 5).join('; ')}`);
    this.name = 'IRValidationError';
    this.violations = violations;
  }
}

/** Collects every structural invariant violation without throwing. */
export function collectIRViolations(doc: OfficeDocumentIR): string[] {
  const out: string[] = [];
  const assets = doc.assets;

  const inline = (nodes: readonly InlineNode[], path: string): void => {
    nodes.forEach((n, i) => {
      const p = `${path}.children[${i}]`;
      switch (n.kind) {
        case 'image':
          if (assets[n.assetId] === undefined) out.push(`${p}: image references missing asset ${JSON.stringify(n.assetId)}`);
          break;
        case 'hyperlink':
          if (sanitizeHref(n.href) === null) out.push(`${p}: hyperlink href ${JSON.stringify(n.href)} is not allowed`);
          inline(n.children, p);
          break;
        case 'ruby':
          inline(n.base, `${p}.base`);
          break;
        case 'chart':
          n.series.forEach((s, j) => {
            if (s.values.some((v) => !Number.isFinite(v))) out.push(`${p}.series[${j}]: chart series values must be finite numbers`);
          });
          break;
        default:
          break;
      }
    });
  };

  const table = (t: TableBlock, path: string): void => {
    t.rows.forEach((row, r) => {
      row.cells.forEach((cell, c) => {
        const p = `${path}.rows[${r}].cells[${c}]`;
        if (!Number.isInteger(cell.colSpan) || cell.colSpan < 1) out.push(`${p}: colSpan must be an integer >= 1`);
        if (!Number.isInteger(cell.rowSpan) || cell.rowSpan < 1) out.push(`${p}: rowSpan must be an integer >= 1`);
        blocks(cell.blocks, `${p}.blocks`);
      });
    });
  };

  const blocks = (list: readonly BlockNode[] | undefined, path: string): void => {
    list?.forEach((b, i) => {
      const p = `${path}[${i}]`;
      if (b.kind === 'paragraph') {
        if (b.headingLevel !== undefined && !(Number.isInteger(b.headingLevel) && b.headingLevel >= 1 && b.headingLevel <= 6)) {
          out.push(`${p}: headingLevel must be 1..6`);
        }
        inline(b.children, p);
      } else if (b.kind === 'table') {
        table(b, p);
      }
    });
  };

  if (doc.kind === 'flow') {
    const ids = new Set<string>();
    doc.sections.forEach((s, i) => {
      const p = `sections[${i}]`;
      if (typeof s.id !== 'string' || s.id === '') out.push(`${p}: section id must be non-empty`);
      else if (ids.has(s.id)) out.push(`${p}: duplicate section id ${JSON.stringify(s.id)}`);
      else ids.add(s.id);
      blocks(s.blocks, `${p}.blocks`);
      for (const [name, set] of [['header', s.header], ['footer', s.footer]] as const) {
        if (!set) continue;
        blocks(set.defaultBlocks, `${p}.${name}.defaultBlocks`);
        blocks(set.firstBlocks, `${p}.${name}.firstBlocks`);
        blocks(set.evenBlocks, `${p}.${name}.evenBlocks`);
      }
    });
    for (const [id, note] of Object.entries(doc.footnotes)) blocks(note.blocks, `footnotes[${id}].blocks`);
  } else {
    doc.slides.forEach((slide, i) => {
      slide.elements.forEach((el, j) => {
        const p = `slides[${i}].elements[${j}]`;
        const c = el.content;
        if (c.type === 'image') {
          if (assets[c.image.assetId] === undefined) out.push(`${p}: image references missing asset ${JSON.stringify(c.image.assetId)}`);
        } else if (c.type === 'text') blocks(c.blocks, `${p}.blocks`);
        else if (c.type === 'table') table(c.table, `${p}.table`);
        else if (c.type === 'chart') {
          c.chart.series.forEach((s, k) => {
            if (s.values.some((v) => !Number.isFinite(v))) out.push(`${p}.chart.series[${k}]: chart series values must be finite numbers`);
          });
        }
      });
      blocks(slide.speakerNotes, `slides[${i}].speakerNotes`);
    });
    doc.customShows?.forEach((show, i) => {
      show.slideIndices.forEach((idx, j) => {
        if (!Number.isInteger(idx) || idx < 0 || idx >= doc.slides.length) {
          out.push(`customShows[${i}].slideIndices[${j}]: index ${idx} out of bounds for ${doc.slides.length} slides`);
        }
      });
    });
  }
  return out;
}

/** Asserts IR invariants; throws `IRValidationError` listing all violations. */
export function validateDocumentIR(doc: OfficeDocumentIR): void {
  const violations = collectIRViolations(doc);
  if (violations.length > 0) throw new IRValidationError(violations);
}
