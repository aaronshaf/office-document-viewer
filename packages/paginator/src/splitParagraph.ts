import type { InlineNode, ParagraphBlock, ParagraphStyle } from '@office-document-viewer/core';

function plainTextOf(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const n of nodes) {
    switch (n.kind) {
      case 'text':
        out += n.text;
        break;
      case 'field':
        out += n.fallbackText;
        break;
      case 'footnoteRef':
        out += n.marker;
        break;
      case 'hyperlink':
        out += plainTextOf(n.children);
        break;
      default:
        break;
    }
  }
  return out;
}

function isWhitespaceAt(text: string, index: number): boolean {
  const ch = text[index];
  return ch !== undefined && /\s/.test(ch);
}

/** Prefer splitting after whitespace near `target` without emptying either side. */
function wordBoundaryIndex(text: string, target: number): number {
  const len = text.length;
  if (len <= 1) return target;
  let at = Math.max(1, Math.min(target, len - 1));
  for (let i = at; i > 0; i--) {
    if (isWhitespaceAt(text, i - 1)) return i;
  }
  for (let i = at; i < len; i++) {
    if (isWhitespaceAt(text, i)) return i + 1;
  }
  return at;
}

type Walk =
  | { readonly k: 'text'; readonly head: string; readonly tail: string; readonly node: InlineNode & { kind: 'text' } }
  | { readonly k: 'field'; readonly head: string; readonly tail: string; readonly node: InlineNode & { kind: 'field' } }
  | { readonly k: 'footnote'; readonly node: InlineNode & { kind: 'footnoteRef' } }
  | { readonly k: 'link'; readonly head: readonly InlineNode[]; readonly tail: readonly InlineNode[]; readonly node: InlineNode & { kind: 'hyperlink' } }
  | { readonly k: 'atomic'; readonly node: InlineNode };

function walkPlainLen(node: InlineNode): number {
  switch (node.kind) {
    case 'text':
      return node.text.length;
    case 'field':
      return node.fallbackText.length;
    case 'footnoteRef':
      return node.marker.length;
    case 'hyperlink':
      return plainTextOf(node.children).length;
    default:
      return 0;
  }
}

/**
 * Split inline content at a plain-text character offset. Returns null when the offset would
 * orphan an unsplittable node (e.g. image straddling the cut) or yield an empty text half.
 */
function splitInlinesAt(
  nodes: readonly InlineNode[],
  offset: number,
): [readonly InlineNode[], readonly InlineNode[]] | null {
  if (offset <= 0) return null;
  const left: InlineNode[] = [];
  const right: InlineNode[] = [];
  let pos = 0;

  const flush = (entry: Walk): boolean => {
    switch (entry.k) {
      case 'text':
        if (entry.head.length === 0 || entry.tail.length === 0) return false;
        left.push({ ...entry.node, text: entry.head });
        right.push({ ...entry.node, text: entry.tail });
        return true;
      case 'field':
        if (entry.head.length === 0 || entry.tail.length === 0) return false;
        left.push({ ...entry.node, fallbackText: entry.head });
        right.push({ ...entry.node, fallbackText: entry.tail });
        return true;
      case 'footnote':
        return false;
      case 'link': {
        if (entry.head.length === 0 || entry.tail.length === 0) return false;
        left.push({ ...entry.node, children: entry.head });
        right.push({ ...entry.node, children: entry.tail });
        return true;
      }
      case 'atomic':
        return false;
    }
  };

  for (const node of nodes) {
    if (pos >= offset) {
      right.push(node);
      continue;
    }
    const len = walkPlainLen(node);
    if (len === 0) {
      left.push(node);
      continue;
    }
    const end = pos + len;
    if (offset >= end) {
      left.push(node);
      pos = end;
      continue;
    }
    const rel = offset - pos;
    let entry: Walk;
    switch (node.kind) {
      case 'text':
        entry = { k: 'text', head: node.text.slice(0, rel), tail: node.text.slice(rel), node };
        break;
      case 'field':
        entry = {
          k: 'field',
          head: node.fallbackText.slice(0, rel),
          tail: node.fallbackText.slice(rel),
          node,
        };
        break;
      case 'footnoteRef':
        entry = { k: 'footnote', node };
        break;
      case 'hyperlink': {
        const parts = splitInlinesAt(node.children, rel);
        if (parts === null) entry = { k: 'atomic', node };
        else entry = { k: 'link', head: parts[0], tail: parts[1], node };
        break;
      }
      default:
        entry = { k: 'atomic', node };
    }
    if (!flush(entry)) return null;
    const nodeIndex = nodes.indexOf(node);
    for (let j = nodeIndex + 1; j < nodes.length; j++) right.push(nodes[j]!);
    break;
  }

  if (plainTextOf(left).length === 0 || plainTextOf(right).length === 0) return null;
  if (plainTextOf(left) + plainTextOf(right) !== plainTextOf(nodes)) return null;
  return [left, right];
}

function firstFragmentStyle(style: ParagraphStyle): ParagraphStyle {
  const { spaceAfterPt: _a, ...rest } = style;
  return rest;
}

function continuationStyle(style: ParagraphStyle): ParagraphStyle {
  const { spaceBeforePt: _b, firstLineIndentPt: _f, ...rest } = style;
  return rest;
}

/**
 * Splits a paragraph into leading and continuation fragments at a proportional text offset for
 * `linesToKeep` of `totalLines` wrapped lines. Returns null when no safe text boundary exists.
 */
export function splitParagraphAtLines(
  paragraph: ParagraphBlock,
  linesToKeep: number,
  totalLines: number,
): [ParagraphBlock, ParagraphBlock] | null {
  if (linesToKeep <= 0 || linesToKeep >= totalLines) return null;
  const full = plainTextOf(paragraph.children);
  const totalTextChars = full.length;
  if (totalTextChars <= 1) return null;

  let targetChars = Math.round(totalTextChars * (linesToKeep / totalLines));
  targetChars = wordBoundaryIndex(full, Math.max(1, Math.min(targetChars, totalTextChars - 1)));

  const parts = splitInlinesAt(paragraph.children, targetChars);
  if (parts === null) return null;
  const [leftChildren, rightChildren] = parts;

  if (plainTextOf(leftChildren) + plainTextOf(rightChildren) !== full) return null;

  return fragmentPair(paragraph, leftChildren, rightChildren);
}

export function paragraphPlainText(paragraph: ParagraphBlock): string {
  return plainTextOf(paragraph.children);
}

/**
 * Table / figure labels (`TABLE I`, `Fig. 1.`) that Word keeps with the following
 * table or figure even when `w:keepNext` is absent from the caption paragraph.
 */
export function isCaptionLabelParagraph(paragraph: ParagraphBlock): boolean {
  const t = plainTextOf(paragraph.children).replace(/\s+/g, ' ').trim();
  return /^(TABLE|Table|FIG\.|Fig\.|FIGURE|Figure)(?:\s|[.:]|$)/.test(t);
}

function fragmentPair(
  paragraph: ParagraphBlock,
  leftChildren: readonly InlineNode[],
  rightChildren: readonly InlineNode[],
): [ParagraphBlock, ParagraphBlock] | null {
  if (leftChildren.length === 0 || rightChildren.length === 0) return null;
  const { id, headingLevel, list, style, pagination, styleId, kind } = paragraph;
  const first: ParagraphBlock = {
    kind,
    style: firstFragmentStyle(style),
    pagination,
    children: [...leftChildren],
    ...(styleId !== undefined ? { styleId } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(headingLevel !== undefined ? { headingLevel } : {}),
    ...(list !== undefined ? { list } : {}),
  };
  const cont: ParagraphBlock = {
    kind,
    style: continuationStyle(style),
    pagination,
    children: [...rightChildren],
    ...(styleId !== undefined ? { styleId } : {}),
  };
  return [first, cont];
}

function isSplittableInlineImage(node: InlineNode): boolean {
  return node.kind === 'image' && node.layout === undefined;
}

/** Split before the first inline (non-floating) image when leading text does not include it. */
export function splitParagraphBeforeFirstInlineImage(
  paragraph: ParagraphBlock,
): [ParagraphBlock, ParagraphBlock] | null {
  const idx = paragraph.children.findIndex(isSplittableInlineImage);
  if (idx <= 0) return null;
  return fragmentPair(paragraph, paragraph.children.slice(0, idx), paragraph.children.slice(idx));
}