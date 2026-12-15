/**
 * Clipboard extraction for DOCX, ODT, PPTX, ODP, and PDF Reader mode.
 * Produces theme-neutral HTML and clean plain text from the live DOM selection.
 */

const PAGE_CHROME_SELECTORS = [
  '.odv-page-header',
  '.odv-page-footer',
  '.odv-page-footnotes',
  '.odv-page-footer-label',
  '.odv-slide-number',
  '.odv-header',
  '.odv-footer',
] as const;

const CHROME_REGION_SELECTORS = [
  '.odv-page-header',
  '.odv-page-footer',
  '.odv-page-footnotes',
  '.odv-header',
  '.odv-footer',
] as const;

const DECORATIVE_SELECTORS =
  '.odv-comment-ref-wrap, .odv-sr-only, .odv-pdf-inferred-figure, .odv-list-marker, script, style, annotation, annotation-xml';

const HIGHLIGHT_SELECTORS =
  '.odv-find-mark, .odv-find-current, mark[data-annotation-id], .odv-annotation-highlight';

const TERMINAL_PUNCT = /[.!?:"""')\]]\s*$/u;
const STARTS_LOWER = /^\p{Ll}/u;
const STARTS_CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LEADING_PUNCT = /^[\s.,;:!?'"([{\-–—]/u;

const LIGATURE_MAP: Readonly<Record<string, string>> = {
  ﬁ: 'fi',
  ﬂ: 'fl',
  ﬀ: 'ff',
  ﬃ: 'ffi',
  ﬄ: 'ffl',
};

const STRIP_STYLE_PROPS = new Set([
  'color',
  'background',
  'background-color',
  'font-family',
  'margin',
  'padding',
  'width',
  'height',
  'position',
  'top',
  'left',
  'transform',
  'box-shadow',
]);

const ALLOWED_HTML_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'pre',
  'code',
  'blockquote',
  'a',
  'strong',
  'em',
  'u',
  's',
  'sup',
  'sub',
  'br',
  'math',
]);

function nodeInStage(stage: HTMLElement, node: Node | null): boolean {
  let current = node;
  while (current !== null) {
    if (current === stage) {
      return true;
    }
    current = current.parentNode;
  }
  return false;
}

function rangeIntersectsSelector(range: Range, root: ParentNode, selector: string): boolean {
  const nodes = root.querySelectorAll(selector);
  for (const node of nodes) {
    if (range.intersectsNode(node)) {
      return true;
    }
  }
  return false;
}

function pagesIntersectingRange(stage: HTMLElement, range: Range): Element[] {
  const pages = Array.from(stage.querySelectorAll('.odv-page'));
  return pages.filter((page) => range.intersectsNode(page));
}

function chromeRegionForNode(node: Node | null): Element | null {
  if (node === null) {
    return null;
  }
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (el === null) {
    return null;
  }
  for (const selector of CHROME_REGION_SELECTORS) {
    const region = el.closest(selector);
    if (region !== null) {
      return region;
    }
  }
  return null;
}

function selectionOnlyInChromeRegion(selection: Selection): boolean {
  const region = chromeRegionForNode(selection.anchorNode);
  if (region === null) {
    return false;
  }
  return region.contains(selection.focusNode);
}

function shouldStripPageChrome(stage: HTMLElement, selection: Selection, range: Range): boolean {
  if (selectionOnlyInChromeRegion(selection)) {
    return false;
  }
  if (pagesIntersectingRange(stage, range).length > 1) {
    return true;
  }
  const hasBody = rangeIntersectsSelector(range, stage, '.odv-page-body');
  const hasChrome =
    rangeIntersectsSelector(range, stage, '.odv-page-header') ||
    rangeIntersectsSelector(range, stage, '.odv-page-footer') ||
    rangeIntersectsSelector(range, stage, '.odv-page-footnotes') ||
    rangeIntersectsSelector(range, stage, '.odv-header') ||
    rangeIntersectsSelector(range, stage, '.odv-footer');
  return hasBody && hasChrome;
}

function removeMatching(root: ParentNode, selector: string): void {
  root.querySelectorAll(selector).forEach((el) => el.remove());
}

function stripPageChrome(root: ParentNode): void {
  for (const selector of PAGE_CHROME_SELECTORS) {
    removeMatching(root, selector);
  }
}

function isMathSubtree(el: Element): boolean {
  return el.closest('math, .odv-math') !== null;
}

function stripDecorative(root: ParentNode): void {
  removeMatching(root, DECORATIVE_SELECTORS);
  root.querySelectorAll('[aria-hidden="true"]').forEach((el) => {
    if (!(el instanceof Element) || isMathSubtree(el)) {
      return;
    }
    el.remove();
  });
}

function unwrapElement(el: Element): void {
  const parent = el.parentNode;
  if (parent === null) {
    el.remove();
    return;
  }
  while (el.firstChild !== null) {
    parent.insertBefore(el.firstChild, el);
  }
  parent.removeChild(el);
}

function unwrapHighlights(root: ParentNode): void {
  const marks = Array.from(root.querySelectorAll(HIGHLIGHT_SELECTORS));
  for (const mark of marks) {
    unwrapElement(mark);
  }
}

function crossesPageBoundary(a: Element, b: Element): boolean {
  const pageA = a.closest('.odv-page');
  const pageB = b.closest('.odv-page');
  return pageA !== null && pageB !== null && pageA !== pageB;
}

function shouldMergeParagraphs(prev: HTMLParagraphElement, next: HTMLParagraphElement): boolean {
  if (next.getAttribute('data-continuation') === 'true') {
    return true;
  }
  if (!crossesPageBoundary(prev, next)) {
    return false;
  }
  const prevText = (prev.textContent ?? '').trimEnd();
  const nextText = (next.textContent ?? '').trimStart();
  if (TERMINAL_PUNCT.test(prevText)) {
    return false;
  }
  if (STARTS_LOWER.test(nextText)) {
    return true;
  }
  if (STARTS_CJK.test(nextText) && !LEADING_PUNCT.test(nextText)) {
    return true;
  }
  return false;
}

function mergeParagraphContent(prev: HTMLParagraphElement, next: HTMLParagraphElement): void {
  let tail = prev.textContent ?? '';
  const head = next.textContent ?? '';
  if (/[a-zA-Z]-$/.test(tail) && STARTS_LOWER.test(head.trimStart())) {
    tail = tail.slice(0, -1);
    while (prev.lastChild !== null) {
      const last = prev.lastChild;
      if (last.nodeType === Node.TEXT_NODE && (last.textContent ?? '').endsWith('-')) {
        last.textContent = (last.textContent ?? '').slice(0, -1);
        break;
      }
      prev.removeChild(last);
    }
  }
  while (next.firstChild !== null) {
    prev.appendChild(next.firstChild);
  }
  next.remove();
}

function collectParagraphs(root: ParentNode): HTMLParagraphElement[] {
  return Array.from(root.querySelectorAll('p'));
}

function healCrossPageParagraphs(root: ParentNode): void {
  let paragraphs = collectParagraphs(root);
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < paragraphs.length - 1; i += 1) {
      const prev = paragraphs[i];
      const next = paragraphs[i + 1];
      if (prev !== undefined && next !== undefined && shouldMergeParagraphs(prev, next)) {
        mergeParagraphContent(prev, next);
        merged = true;
        paragraphs = collectParagraphs(root);
        break;
      }
    }
  }
}

function parseStyleDeclarations(style: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of style.split(';')) {
    const idx = part.indexOf(':');
    if (idx < 0) {
      continue;
    }
    const key = part.slice(0, idx).trim().toLowerCase();
    const value = part.slice(idx + 1).trim();
    if (key !== '') {
      map.set(key, value);
    }
  }
  return map;
}

function fontWeightIsBold(value: string): boolean {
  if (value === 'bold' || value === 'bolder') {
    return true;
  }
  const num = Number(value);
  return Number.isFinite(num) && num >= 600;
}

function promoteInlineSemanticsInTree(root: ParentNode, doc: Document): void {
  const spans = Array.from(root.querySelectorAll('span[style]'));
  for (const node of spans) {
    if (!(node instanceof HTMLElement)) {
      continue;
    }
    const style = node.getAttribute('style') ?? '';
    let replacement: HTMLElement | null = null;
    if (/font-weight:\s*(bold|bolder|[6-9]\d{2})/i.test(style)) {
      replacement = doc.createElement('strong');
    } else if (/font-style:\s*(italic|oblique)/i.test(style)) {
      replacement = doc.createElement('em');
    }
    if (replacement === null) {
      continue;
    }
    replacement.append(...Array.from(node.childNodes));
    node.replaceWith(replacement);
  }
}

function promoteStyledSpan(el: HTMLElement, doc: Document): boolean {
  if (el.tagName.toLowerCase() !== 'span') {
    return false;
  }
  const rawStyle = el.getAttribute('style') ?? '';
  let weight = readInlineStyleValue(el, 'font-weight');
  let fontStyle = readInlineStyleValue(el, 'font-style');
  if (weight === '' && /font-weight:\s*([^;]+)/i.test(rawStyle)) {
    weight = (rawStyle.match(/font-weight:\s*([^;]+)/i)?.[1] ?? '').trim();
  }
  if (fontStyle === '' && /font-style:\s*([^;]+)/i.test(rawStyle)) {
    fontStyle = (rawStyle.match(/font-style:\s*([^;]+)/i)?.[1] ?? '').trim();
  }
  let replacement: HTMLElement | null = null;
  if (fontWeightIsBold(weight)) {
    replacement = doc.createElement('strong');
  } else if (fontStyle === 'italic' || fontStyle === 'oblique') {
    replacement = doc.createElement('em');
  }
  if (replacement === null) {
    return false;
  }
  replacement.append(...Array.from(el.childNodes));
  el.replaceWith(replacement);
  return true;
}

function readInlineStyleValue(el: HTMLElement, property: string): string {
  const inline = el.style.getPropertyValue(property);
  if (inline.trim() !== '') {
    return inline.trim();
  }
  return parseStyleDeclarations(el.getAttribute('style') ?? '').get(property) ?? '';
}

function applySemanticStyleWrap(el: HTMLElement, doc: Document): void {
  const wrapQueue: Array<'strong' | 'em' | 'u' | 's' | 'sup' | 'sub'> = [];
  const weight = readInlineStyleValue(el, 'font-weight');
  const fontStyle = readInlineStyleValue(el, 'font-style');
  const decoration =
    readInlineStyleValue(el, 'text-decoration-line') ||
    readInlineStyleValue(el, 'text-decoration');
  const valign = readInlineStyleValue(el, 'vertical-align');
  if (fontWeightIsBold(weight)) {
    wrapQueue.push('strong');
  }
  if (fontStyle === 'italic' || fontStyle === 'oblique') {
    wrapQueue.push('em');
  }
  if (decoration.includes('underline')) {
    wrapQueue.push('u');
  }
  if (decoration.includes('line-through')) {
    wrapQueue.push('s');
  }
  if (valign === 'super') {
    wrapQueue.push('sup');
  } else if (valign === 'sub') {
    wrapQueue.push('sub');
  }
  if (wrapQueue.length === 0 && typeof window !== 'undefined') {
    try {
      const computed = window.getComputedStyle(el);
      if (fontWeightIsBold(computed.fontWeight)) {
        wrapQueue.push('strong');
      }
      if (computed.fontStyle === 'italic' || computed.fontStyle === 'oblique') {
        wrapQueue.push('em');
      }
      const computedDecoration = computed.textDecorationLine || computed.textDecoration;
      if (computedDecoration.includes('underline')) {
        wrapQueue.push('u');
      }
      if (computedDecoration.includes('line-through')) {
        wrapQueue.push('s');
      }
      if (computed.verticalAlign === 'super') {
        wrapQueue.push('sup');
      } else if (computed.verticalAlign === 'sub') {
        wrapQueue.push('sub');
      }
    } catch {
      // Non-browser environments ignore computed styles.
    }
  }
  el.removeAttribute('style');
  if (wrapQueue.length === 0) {
    return;
  }
  const contents = Array.from(el.childNodes);
  let inner: Node = doc.createDocumentFragment();
  for (const node of contents) {
    inner.appendChild(node);
  }
  for (const tag of wrapQueue) {
    const wrapper = doc.createElement(tag);
    wrapper.appendChild(inner);
    inner = wrapper;
  }
  el.textContent = '';
  el.appendChild(inner);
}

function stripElementAttrs(el: Element): void {
  const attrs = Array.from(el.attributes);
  for (const attr of attrs) {
    const name = attr.name.toLowerCase();
    if (name === 'colspan' || name === 'rowspan') {
      if (el.tagName.toLowerCase() === 'td' || el.tagName.toLowerCase() === 'th') {
        continue;
      }
    }
    if (name === 'href' && el.tagName.toLowerCase() === 'a') {
      const href = attr.value.trim();
      if (/^(https?:|mailto:|#)/i.test(href)) {
        continue;
      }
    }
    el.removeAttribute(attr.name);
  }
}

function sanitizeHtmlTree(root: ParentNode, doc: Document): void {
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  const toProcess: Element[] = [];
  let current = walker.nextNode();
  while (current !== null) {
    if (current instanceof HTMLElement) {
      toProcess.push(current);
    }
    current = walker.nextNode();
  }
  for (const el of toProcess) {
    if (!el.isConnected) {
      continue;
    }
    let tag = el.tagName.toLowerCase();
    if (tag === 'b') {
      const strong = doc.createElement('strong');
      strong.append(...Array.from(el.childNodes));
      el.replaceWith(strong);
      continue;
    }
    if (tag === 'i') {
      const em = doc.createElement('em');
      em.append(...Array.from(el.childNodes));
      el.replaceWith(em);
      continue;
    }
  }
  for (const el of toProcess) {
    if (!el.isConnected) {
      continue;
    }
    const tag = el.tagName.toLowerCase();
    if (
      tag === 'strong' ||
      tag === 'em' ||
      tag === 'u' ||
      tag === 's' ||
      tag === 'sup' ||
      tag === 'sub'
    ) {
      stripElementAttrs(el);
      continue;
    }
    if (el instanceof HTMLElement && promoteStyledSpan(el, doc)) {
      continue;
    }
    if (el instanceof HTMLElement) {
      applySemanticStyleWrap(el, doc);
    }
    const tagAfter = el.tagName.toLowerCase();
    if (
      tagAfter === 'span' ||
      tagAfter === 'div' ||
      tagAfter === 'section' ||
      tagAfter === 'article'
    ) {
      unwrapElement(el);
      continue;
    }
    if (!ALLOWED_HTML_TAGS.has(tagAfter)) {
      unwrapElement(el);
      continue;
    }
    stripElementAttrs(el);
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function serializeNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return escapeHtml(node.textContent ?? '');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (tag === 'br') {
    return '<br>';
  }
  const inner = Array.from(el.childNodes).map(serializeNode).join('');
  if (tag === 'a') {
    const href = el.getAttribute('href');
    return href !== null && /^(https?:|mailto:|#)/i.test(href) ? `<a href="${escapeHtml(href)}">${inner}</a>` : inner;
  }
  if (tag === 'td' || tag === 'th') {
    const cs = el.getAttribute('colspan');
    const rs = el.getAttribute('rowspan');
    const extra =
      (cs !== null && cs !== '1' ? ` colspan="${escapeHtml(cs)}"` : '') +
      (rs !== null && rs !== '1' ? ` rowspan="${escapeHtml(rs)}"` : '');
    return `<${tag}${extra}>${inner}</${tag}>`;
  }
  return `<${tag}>${inner}</${tag}>`;
}

function serializeCleanHtml(root: ParentNode): string {
  const blocks: string[] = [];
  for (const child of Array.from(root.childNodes)) {
    const part = serializeNode(child).trim();
    if (part !== '') {
      blocks.push(part);
    }
  }
  return blocks.join('\n');
}

export function normalizeCopyPlainText(text: string): string {
  let out = text;
  for (const [lig, repl] of Object.entries(LIGATURE_MAP)) {
    out = out.split(lig).join(repl);
  }
  out = out.replace(/\u00AD/g, '').replace(/\u200B/g, '').replace(/\uFEFF/g, '');
  out = out.replace(/\u00A0/g, ' ');
  return out;
}

function plainFromMath(root: Element): string {
  const clone = root.cloneNode(true) as Element;
  clone.querySelectorAll('annotation, annotation-xml').forEach((el) => el.remove());
  return normalizeCopyPlainText((clone.textContent ?? '').replace(/\s+/g, ' ').trim());
}

function plainFromList(list: Element, ordered: boolean, depth: number): string {
  const indent = ' '.repeat(depth * 2);
  const lines: string[] = [];
  let index = 1;
  for (const child of Array.from(list.children)) {
    if (!(child instanceof HTMLElement) || child.tagName.toLowerCase() !== 'li') {
      continue;
    }
    const marker = ordered ? `${index}. ` : '- ';
    const nested = Array.from(child.children).filter(
      (c) => c instanceof HTMLElement && ['ul', 'ol'].includes(c.tagName.toLowerCase()),
    );
    let itemText = '';
    for (const node of Array.from(child.childNodes)) {
      if (node instanceof HTMLElement && ['ul', 'ol'].includes(node.tagName.toLowerCase())) {
        continue;
      }
      itemText += plainFromNode(node, depth);
    }
    lines.push(`${indent}${marker}${itemText.trim()}`);
    for (const nestedList of nested) {
      if (nestedList instanceof HTMLElement) {
        lines.push(
          plainFromList(nestedList, nestedList.tagName.toLowerCase() === 'ol', depth + 1),
        );
      }
    }
    index += 1;
  }
  return lines.join('\n');
}

function plainFromTable(table: Element): string {
  const rows: string[] = [];
  for (const row of table.querySelectorAll('tr')) {
    const cells = Array.from(row.querySelectorAll('th, td')).map((cell) =>
      normalizeCopyPlainText((cell.textContent ?? '').replace(/\s+/g, ' ').trim()),
    );
    if (cells.length > 0) {
      rows.push(cells.join('\t'));
    }
  }
  return rows.join('\n');
}

function plainFromPre(pre: Element): string {
  return normalizeCopyPlainText(pre.textContent ?? '');
}

function plainFromNode(node: Node, listDepth: number): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return normalizeCopyPlainText(node.textContent ?? '');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (tag === 'math' || el.classList.contains('odv-math')) {
    return plainFromMath(el);
  }
  if (tag === 'table') {
    return plainFromTable(el);
  }
  if (tag === 'pre') {
    return plainFromPre(el);
  }
  if (tag === 'ul') {
    return plainFromList(el, false, listDepth);
  }
  if (tag === 'ol') {
    return plainFromList(el, true, listDepth);
  }
  if (tag === 'br') {
    return '\n';
  }
  if (['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'li'].includes(tag)) {
    return Array.from(el.childNodes)
      .map((child) => plainFromNode(child, listDepth))
      .join('');
  }
  return Array.from(el.childNodes)
    .map((child) => plainFromNode(child, listDepth))
    .join('');
}

function isBlockPlainElement(el: HTMLElement): boolean {
  const tag = el.tagName.toLowerCase();
  return (
    tag === 'table' ||
    tag === 'ul' ||
    tag === 'ol' ||
    tag === 'pre' ||
    tag === 'p' ||
    tag === 'h1' ||
    tag === 'h2' ||
    tag === 'h3' ||
    tag === 'h4' ||
    tag === 'h5' ||
    tag === 'h6' ||
    tag === 'blockquote' ||
    tag === 'li' ||
    tag === 'math' ||
    el.classList.contains('odv-math')
  );
}

function blocksFromRoot(root: ParentNode): string[] {
  const blocks: string[] = [];
  let inlineRun = '';
  const flushInline = () => {
    const text = normalizeCopyPlainText(inlineRun).trim();
    if (text !== '') {
      blocks.push(text);
    }
    inlineRun = '';
  };
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      inlineRun += child.textContent ?? '';
      continue;
    }
    if (!(child instanceof HTMLElement)) {
      continue;
    }
    if (isBlockPlainElement(child)) {
      flushInline();
      blocks.push(plainFromNode(child, 0).trim());
      continue;
    }
    inlineRun += plainFromNode(child, 0);
  }
  flushInline();
  return blocks;
}

function finalizePlainText(blocks: readonly string[]): string {
  let text = blocks.join('\n\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.replace(/^\n+/, '').replace(/\n+$/, '');
}

function hasMeaningfulText(root: ParentNode): boolean {
  return (root.textContent ?? '').replace(/\s+/g, '').length > 0;
}

/** Reattach inline semantics when a partial DOM selection clones bare text nodes only. */
function expandFragmentSemantics(stage: HTMLElement, range: Range, wrapper: HTMLElement): void {
  const onlyText =
    wrapper.childNodes.length > 0 &&
    Array.from(wrapper.childNodes).every(
      (node) => node.nodeType === Node.TEXT_NODE || (node.nodeType === Node.ELEMENT_NODE && (node as Element).children.length === 0),
    );
  if (!onlyText) {
    return;
  }
  const anchor =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  const styled = anchor?.closest(
    'strong, em, b, i, u, s, sup, sub, span, p, h1, h2, h3, h4, h5, h6',
  );
  if (!(styled instanceof HTMLElement) || !stage.contains(styled)) {
    return;
  }
  const text = wrapper.textContent ?? '';
  if (text.trim() === '') {
    return;
  }
  const semanticShell = styled.cloneNode(false) as HTMLElement;
  semanticShell.textContent = text;
  wrapper.textContent = '';
  wrapper.appendChild(semanticShell);
}

export function extractCleanDocumentCopy(
  stage: HTMLElement,
  selection: Selection | null,
): { readonly text: string; readonly html: string } | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  if (!nodeInStage(stage, selection.anchorNode) || !nodeInStage(stage, selection.focusNode)) {
    return null;
  }
  const range = selection.getRangeAt(0);
  const fragment = range.cloneContents();
  if (!hasMeaningfulText(fragment)) {
    return null;
  }
  if (shouldStripPageChrome(stage, selection, range)) {
    stripPageChrome(fragment);
  }
  const doc = stage.ownerDocument;
  const wrapper = doc.createElement('div');
  wrapper.appendChild(fragment);
  expandFragmentSemantics(stage, range, wrapper);
  stripDecorative(wrapper);
  unwrapHighlights(wrapper);
  healCrossPageParagraphs(wrapper);
  promoteInlineSemanticsInTree(wrapper, doc);

  sanitizeHtmlTree(wrapper, doc);
  const html = serializeCleanHtml(wrapper);
  const text = finalizePlainText(blocksFromRoot(wrapper));
  if (text === '') {
    return null;
  }
  return { text, html };
}