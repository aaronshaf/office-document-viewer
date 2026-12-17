/**
 * PDF `/Outlines` (bookmarks) as a heading signal.
 *
 * Authors (and word processors) build the bookmark tree from their heading styles, so a visual line whose
 * text equals a bookmark title, on the page the bookmark points to, is a heading at the bookmark's depth —
 * whatever its font size or weight. Matching is by exact normalised text (letters and digits only), so a
 * table-of-contents row (`2.1 Methods ....... 14`) or a body sentence that merely mentions the title never
 * matches. A title wrapped over several lines matches the run of consecutive lines that spell it.
 */

import type { VisualLine } from './layout.js';
import type { PdfA11yOutlineEntry } from './types.js';

export interface OutlineLineMatch {
  /** Depth of the bookmark in the tree (1 = top level). */
  readonly level: number;
  /** Index of the bookmark in the flattened outline: lines of one bookmark form one heading. */
  readonly entry: number;
}

/** Letters and digits only, case-folded and NFKC-normalised: `"2.1  Wireless Networks"` → `"21wirelessnetworks"`. */
export function normalizeOutlineText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Same, with a leading section number (`2.1`, `3.`, `Chapter 4`) removed: `"2.1 Methods"` → `"methods"`. */
function withoutNumbering(text: string): string {
  return normalizeOutlineText(
    text
      .normalize('NFKC')
      .replace(/^\s*(?:(?:chapter|appendix|part|section|kapitel|chapitre|cap[ií]tulo)\s+)?(?:\d+(?:\.\d+)*|[IVXLC]+|[A-Z])[.):]?\s+/iu, ''),
  );
}

const MAX_WRAP_LINES = 4;

/**
 * Maps `"pageIndex:lineIndex"` → outline match for every content line that spells a bookmark title.
 * `pageLines[i]` belongs to `pages[i]` (`pageNumber` is 1-based, as the bookmark targets are).
 */
export function matchOutlineToLines(
  outline: readonly PdfA11yOutlineEntry[] | undefined,
  pageNumbers: readonly number[],
  pageLines: readonly (readonly VisualLine[])[],
): ReadonlyMap<string, OutlineLineMatch> {
  const out = new Map<string, OutlineLineMatch>();
  if (outline === undefined || outline.length === 0) return out;

  const pageIndexByNumber = new Map<number, number>();
  pageNumbers.forEach((n, i) => pageIndexByNumber.set(n, i));

  const rawText = (p: number, i: number): string => {
    const l = (pageLines[p] as readonly VisualLine[])[i] as VisualLine;
    return l.rotated ? '' : l.text.replace(/\s+/g, ' ').trim();
  };

  // Document-order cursor: bookmarks are listed in reading order, so each one is looked for at or after
  // the previous match (and never inside lines another bookmark already claimed).
  let cursorPage = 0;
  let cursorLine = 0;
  outline.forEach((entry, entryIndex) => {
    const titleForms = new Set([normalizeOutlineText(entry.title), withoutNumbering(entry.title)]);
    titleForms.delete('');
    if (titleForms.size === 0 || [...titleForms].every((f) => f.length < 3)) return;
    const maxLen = Math.max(...[...titleForms].map((f) => f.length));
    const targetIdx = entry.pageNumber !== undefined ? pageIndexByNumber.get(entry.pageNumber) : undefined;
    const pagesToTry: number[] = [];
    if (targetIdx !== undefined) {
      pagesToTry.push(targetIdx);
      // A destination may sit on the page before the first glyph of a heading that starts at the bottom.
      if (targetIdx + 1 < pageLines.length) pagesToTry.push(targetIdx + 1);
    } else {
      for (let p = cursorPage; p < pageLines.length; p++) pagesToTry.push(p);
    }

    for (const p of pagesToTry) {
      const lines = pageLines[p] ?? [];
      const startLine = p === cursorPage ? cursorLine : 0;
      for (let i = startLine; i < lines.length; i++) {
        if (out.has(`${p}:${i}`)) continue;
        let acc = '';
        for (let k = 0; k < MAX_WRAP_LINES && i + k < lines.length; k++) {
          if (out.has(`${p}:${i + k}`)) break;
          acc = acc === '' ? rawText(p, i + k) : `${acc} ${rawText(p, i + k)}`;
          const forms = [normalizeOutlineText(acc), withoutNumbering(acc)].filter((f) => f.length >= 2);
          if (forms.length === 0 || forms[0]!.length > maxLen + 12) break;
          if (forms.some((f) => titleForms.has(f) && f.length >= 3)) {
            for (let m = 0; m <= k; m++) out.set(`${p}:${i + m}`, { level: entry.level, entry: entryIndex });
            cursorPage = p;
            cursorLine = i + k + 1;
            return;
          }
          const stillPrefix = forms.some((f) => [...titleForms].some((t) => t.startsWith(f)));
          if (!stillPrefix) break;
        }
      }
    }
  });
  return out;
}
