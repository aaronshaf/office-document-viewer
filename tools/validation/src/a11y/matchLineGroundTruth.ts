/**
 * Map visual PDF lines to closed-loop ground-truth line roles (DOCX/ODT IR).
 */
import { headingLevelToLineRole, type LineRoleLabel } from '../../../../packages/pdf-a11y/src/model/lineRoleLabels.js';
import { normalizeA11yText, stripListMarker, type A11yGroundTruth } from './extractGroundTruth.js';
import { stripSectionNumber, tokenIoU } from './metrics.js';

const MATCH_IOU = 0.55;

export interface GtLabeledText {
  readonly text: string;
  readonly label: LineRoleLabel;
}

export function expandGroundTruthLabeledTexts(gt: A11yGroundTruth): readonly GtLabeledText[] {
  const out: GtLabeledText[] = [];
  for (const h of gt.headings) {
    if (h.text !== '') out.push({ text: h.text, label: headingLevelToLineRole(h.level) });
  }
  for (const item of gt.listItems) {
    if (item.text !== '') out.push({ text: item.text, label: 'list_item' });
  }
  for (const table of gt.tables) {
    for (const cell of table.cells) {
      if (cell.text !== '') out.push({ text: cell.text, label: 'table_cell' });
    }
  }
  for (const fn of gt.footnotes) {
    if (fn !== '') out.push({ text: fn, label: 'footnote' });
  }
  for (const code of gt.codeBlocks) {
    const norm = normalizeA11yText(code);
    if (norm !== '') out.push({ text: norm, label: 'other' });
  }
  for (const block of gt.bodyBlocks) {
    if (block.text === '') continue;
    if (block.kind === 'heading') continue;
    if (block.kind === 'list') continue;
    if (block.kind === 'table') continue;
    if (block.kind === 'code') continue;
    out.push({ text: block.text, label: block.kind === 'paragraph' ? 'body' : 'other' });
  }
  return out;
}

function scoreLineToGt(lineText: string, gtText: string): number {
  const a = normalizeA11yText(stripListMarker(lineText));
  const b = normalizeA11yText(stripListMarker(gtText));
  if (a === '' || b === '') return 0;
  return Math.max(tokenIoU(a, b), tokenIoU(stripSectionNumber(a), stripSectionNumber(b)));
}

/** Best-effort label from flow-document ground truth for one PDF visual line. */
export function labelLineFromGroundTruth(lineText: string, gt: A11yGroundTruth): LineRoleLabel {
  const n = normalizeA11yText(lineText);
  if (n === '') return 'artifact';
  const targets = expandGroundTruthLabeledTexts(gt);
  let best: LineRoleLabel = 'other';
  let bestScore = 0;
  for (const t of targets) {
    const s = scoreLineToGt(lineText, t.text);
    if (s > bestScore) {
      bestScore = s;
      best = t.label;
    }
  }
  if (bestScore >= MATCH_IOU) return best;
  for (const block of gt.bodyBlocks) {
    if (block.kind !== 'paragraph') continue;
    const s = scoreLineToGt(lineText, block.text);
    if (s >= MATCH_IOU) return 'body';
  }
  return 'other';
}