/**
 * Presentation-level show helpers shared by the PPTX (`p:custShowLst`, `p:showPr`) and
 * ODP (`presentation:show`, `presentation:settings`) parsers. Pure functions only.
 */

/** Number of playback modes: `present`, `browse`, `kiosk`. */
export const SHOW_MODE_COUNT = 3;

/** Default `p:kiosk` restart interval (ms) when the document omits one: five minutes. */
export const DEFAULT_KIOSK_RESTART_MS = 300000;

export type ShowMode = 'present' | 'browse' | 'kiosk';

/**
 * Resolves a comment author by the explicit integer `id` (`p:cmAuthor/@id`), never by array position.
 * Returns `null` when no author carries that id.
 */
export function lookupSlideCommentAuthor(
  authors: ReadonlyArray<{ readonly id: number; readonly name: string }>,
  authorId: number,
): string | null {
  for (const author of authors) {
    if (author.id === authorId) return author.name;
  }
  return null;
}

/**
 * Keeps only the custom-show slide references that exist in the deck, preserving the order of `showRefs`.
 * Unknown references are dropped silently; duplicates in `showRefs` are kept as written.
 */
export function filterCustomShowSlides(deck: readonly string[], showRefs: readonly string[]): string[] {
  const known = new Set(deck);
  return showRefs.filter((ref) => known.has(ref));
}

/** `kiosk` wins over `browse`, which wins over the default `present`. */
export function resolveShowMode(_present: boolean, browse: boolean, kiosk: boolean): ShowMode {
  if (kiosk) return 'kiosk';
  if (browse) return 'browse';
  return 'present';
}

/** Kiosk shows always loop; otherwise the document's explicit `loop` flag decides (omitted means `false`). */
export function resolveShowLoop(loopAttr: boolean | null | undefined, mode: ShowMode): boolean {
  return mode === 'kiosk' || loopAttr === true;
}

/**
 * 1-based inclusive slide range `[max(1, start ?? 1) .. min(totalSlides, end ?? totalSlides)]`.
 * Empty when there are no slides or the clamped range is inverted.
 */
export function resolveSlideRange(totalSlides: number, start: number | null | undefined, end: number | null | undefined): number[] {
  if (totalSlides <= 0) return [];
  const s = Math.max(1, start ?? 1);
  const e = Math.min(totalSlides, end ?? totalSlides);
  if (s > e) return [];
  const out: number[] = [];
  for (let i = s; i <= e; i += 1) out.push(i);
  return out;
}
