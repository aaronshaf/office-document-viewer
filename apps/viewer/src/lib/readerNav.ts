/**
 * Reader-mode structural navigation: single-key jumps between headings, tables, footnotes, figures and
 * equations inside the rendered document surface (the same model screen-reader users know from browse mode).
 *
 * The DOM helper is pure with respect to React: it finds the next/previous landmark relative to an anchor,
 * focuses it (adding `tabindex="-1"` when it is not natively focusable), scrolls it into view respecting
 * `prefers-reduced-motion`, and returns a concise label for an `aria-live="polite"` announcement.
 */
import { preferredScrollBehavior } from './a11y';

export type ReaderNavKind = 'heading' | 'table' | 'footnote' | 'figure' | 'math';
export type ReaderNavDirection = 1 | -1;

export const READER_NAV_SELECTORS: Readonly<Record<ReaderNavKind, string>> = {
  heading: 'h1,h2,h3,h4,h5,h6,[role="heading"]',
  table: 'table',
  // Reference marks, plus footnote bodies (the reflow renderer emits them as `.odv-footnotes li`).
  footnote: '[role="doc-noteref"],[role="doc-footnote"],.odv-footnotes li[id]',
  figure: 'figure,img[alt]:not([alt=""])',
  math: 'math,.odv-math',
};

/** Message templates; `{{index}}`, `{{total}}` and `{{text}}` are substituted. */
export interface ReaderNavKindMessages {
  readonly found: string;
  readonly foundText: string;
  readonly none: string;
  readonly noNext: string;
  readonly noPrev: string;
}

export type ReaderNavMessages = Readonly<Record<ReaderNavKind, ReaderNavKindMessages>>;

export const DEFAULT_READER_NAV_MESSAGES: ReaderNavMessages = {
  heading: {
    found: 'Heading {{index}} of {{total}}',
    foundText: 'Heading {{index}} of {{total}}: {{text}}',
    none: 'No headings in this document',
    noNext: 'No next heading',
    noPrev: 'No previous heading',
  },
  table: {
    found: 'Table {{index}} of {{total}}',
    foundText: 'Table {{index}} of {{total}}: {{text}}',
    none: 'No tables in this document',
    noNext: 'No next table',
    noPrev: 'No previous table',
  },
  footnote: {
    found: 'Note {{index}} of {{total}}',
    foundText: 'Note {{index}} of {{total}}: {{text}}',
    none: 'No footnotes in this document',
    noNext: 'No next footnote',
    noPrev: 'No previous footnote',
  },
  figure: {
    found: 'Figure {{index}} of {{total}}',
    foundText: 'Figure {{index}} of {{total}}: {{text}}',
    none: 'No figures in this document',
    noNext: 'No next figure',
    noPrev: 'No previous figure',
  },
  math: {
    found: 'Equation {{index}} of {{total}}',
    foundText: 'Equation {{index}} of {{total}}: {{text}}',
    none: 'No equations in this document',
    noNext: 'No next equation',
    noPrev: 'No previous equation',
  },
};

const KEY_TO_KIND: Readonly<Record<string, ReaderNavKind>> = {
  h: 'heading',
  t: 'table',
  f: 'footnote',
  g: 'figure',
  m: 'math',
};

export interface ReaderNavKeyEvent {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

/**
 * Maps a keydown to a structural jump: `h` / `Shift+H`, `t`, `f`, `g`, `m`.
 * Returns `null` for anything with Ctrl / Meta / Alt held, or for any other key.
 */
export function resolveReaderNavKey(
  event: ReaderNavKeyEvent,
): { readonly kind: ReaderNavKind; readonly direction: ReaderNavDirection } | null {
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return null;
  }
  if (event.key.length !== 1) {
    return null;
  }
  const kind = KEY_TO_KIND[event.key.toLowerCase()];
  if (kind === undefined) {
    return null;
  }
  return { kind, direction: event.shiftKey ? -1 : 1 };
}

/** True when the key event target is a text-entry control (single-key shortcuts must not fire there). */
export function isReaderNavEditableTarget(target: EventTarget | null): boolean {
  if (target === null || typeof (target as Element).tagName !== 'string') {
    return false;
  }
  const el = target as HTMLElement;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (el.isContentEditable === true) {
    return true;
  }
  const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
  return role === 'textbox' || role === 'searchbox' || role === 'combobox';
}

function isExcluded(el: Element): boolean {
  return el.closest('[hidden],[aria-hidden="true"],[inert]') !== null;
}

/** All landmarks of `kind` inside `container`, in document order, without double-counting wrappers. */
export function collectStructuralTargets(container: HTMLElement, kind: ReaderNavKind): Element[] {
  const all = Array.from(container.querySelectorAll(READER_NAV_SELECTORS[kind]));
  return all.filter((el) => {
    if (isExcluded(el)) {
      return false;
    }
    if (kind === 'figure' && el.tagName === 'IMG' && el.closest('figure') !== null) {
      return false; // the enclosing <figure> is the target
    }
    if (kind === 'math' && el.tagName.toLowerCase() === 'math' && el.parentElement?.closest('.odv-math') != null) {
      return false; // the .odv-math wrapper is the target
    }
    if (kind === 'footnote' && el.classList.contains('odv-fnref-empty')) {
      return false;
    }
    return true;
  });
}

function normalizeText(value: string | null | undefined, max = 90): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function labelTextFor(kind: ReaderNavKind, el: Element): string {
  switch (kind) {
    case 'heading':
      return normalizeText(el.textContent);
    case 'table': {
      const caption = el.querySelector('caption');
      return normalizeText(caption?.textContent ?? el.getAttribute('aria-label'));
    }
    case 'footnote': {
      if (el.getAttribute('role') === 'doc-noteref') {
        const href = el.getAttribute('href');
        if (href !== null && href.startsWith('#') && href.length > 1) {
          const note = el.ownerDocument.getElementById(href.slice(1));
          if (note !== null) {
            return normalizeText(note.textContent);
          }
        }
        return normalizeText(el.getAttribute('aria-label') ?? el.textContent);
      }
      return normalizeText(el.textContent);
    }
    case 'figure': {
      const caption = el.querySelector('figcaption');
      if (caption !== null && normalizeText(caption.textContent) !== '') {
        return normalizeText(caption.textContent);
      }
      const img = el.tagName === 'IMG' ? el : el.querySelector('img[alt]');
      return normalizeText(img?.getAttribute('alt') ?? el.getAttribute('aria-label'));
    }
    case 'math': {
      const nested = el.tagName.toLowerCase() === 'math' ? el : el.querySelector('math');
      return normalizeText(
        el.getAttribute('aria-label') ?? nested?.getAttribute('alttext') ?? el.textContent,
      );
    }
  }
}

function fill(template: string, values: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => String(values[key] ?? ''));
}

const NATIVELY_FOCUSABLE = 'a[href],button,input,select,textarea,summary,[tabindex],[contenteditable="true"]';

function focusAndReveal(el: Element): void {
  const html = el as HTMLElement;
  if (typeof html.focus === 'function') {
    if (!el.matches(NATIVELY_FOCUSABLE)) {
      html.setAttribute('tabindex', '-1');
    }
    try {
      html.focus({ preventScroll: true });
    } catch {
      html.focus();
    }
  }
  if (typeof html.scrollIntoView === 'function') {
    html.scrollIntoView({ behavior: preferredScrollBehavior(), block: 'center', inline: 'nearest' });
  }
}

function followsAnchor(anchor: Element, target: Element): boolean {
  // DOCUMENT_POSITION_FOLLOWING (4) is also set for descendants (CONTAINED_BY|FOLLOWING); an ancestor sets
  // CONTAINS|PRECEDING and therefore counts as "before" the anchor.
  return (anchor.compareDocumentPosition(target) & 4) !== 0;
}

function precedesAnchor(anchor: Element, target: Element): boolean {
  return (anchor.compareDocumentPosition(target) & 2) !== 0;
}

/**
 * Picks the target following/preceding `anchor` (or, without an anchor, the first target below / last target
 * above the top of the viewport; `null` degenerate layouts fall back to the first / last target).
 */
function pickTarget(
  targets: readonly Element[],
  direction: ReaderNavDirection,
  container: HTMLElement,
  anchor: Element | null | undefined,
): Element | undefined {
  if (anchor !== null && anchor !== undefined && container.contains(anchor)) {
    if (direction === 1) {
      return targets.find((t) => followsAnchor(anchor, t));
    }
    for (let i = targets.length - 1; i >= 0; i -= 1) {
      if (precedesAnchor(anchor, targets[i]!)) {
        return targets[i];
      }
    }
    return undefined;
  }
  const rects = targets.map((t) => t.getBoundingClientRect());
  const degenerate = rects.every((r) => r.top === 0 && r.height === 0 && r.bottom === 0);
  if (degenerate) {
    return direction === 1 ? targets[0] : targets[targets.length - 1];
  }
  if (direction === 1) {
    const i = rects.findIndex((r) => r.top > 1);
    return i === -1 ? undefined : targets[i];
  }
  for (let i = rects.length - 1; i >= 0; i -= 1) {
    if (rects[i]!.top < -1) {
      return targets[i];
    }
  }
  return undefined;
}

/**
 * Finds the next (`1`) or previous (`-1`) structural landmark of `kind` relative to `activeEl`, focuses and
 * scrolls to it, and returns a concise announcement, e.g. `"Heading 2 of 14: Methodology"` or
 * `"No tables in this document"`. When there is nothing further in that direction, focus stays put and the
 * label says so (`"No next heading"`).
 */
export function findNextStructuralTarget(
  container: HTMLElement,
  kind: ReaderNavKind,
  direction: ReaderNavDirection,
  activeEl?: Element | null,
  messages: ReaderNavMessages = DEFAULT_READER_NAV_MESSAGES,
): string {
  const msg = messages[kind];
  const targets = collectStructuralTargets(container, kind);
  if (targets.length === 0) {
    return msg.none;
  }
  const target = pickTarget(targets, direction, container, activeEl);
  if (target === undefined) {
    return direction === 1 ? msg.noNext : msg.noPrev;
  }
  focusAndReveal(target);
  const index = targets.indexOf(target) + 1;
  const text = labelTextFor(kind, target);
  const values = { index, total: targets.length, text };
  return text === '' ? fill(msg.found, values) : fill(msg.foundText, values);
}
