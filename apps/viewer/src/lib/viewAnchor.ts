/**
 * Semantic reading-position anchors.
 *
 * A fraction of the scroll range is meaningless across Pages and Reader mode (the two layouts have different
 * heights), so the viewer remembers *which text* sits at the top of the viewport instead. The anchor is mode
 * independent: a squashed (case, punctuation, whitespace and hyphen insensitive) snippet of the text that starts
 * at the top of the viewport, the page it was on (fixed-page documents), and where that block sat in the
 * document so duplicates can be told apart. This module is pure (no DOM) so the mapping can be unit-tested.
 */

/** Characters of squashed text kept in a snippet; long enough to be unique, short enough to survive re-wrapping. */
export const ANCHOR_SNIPPET_CHARS = 40;

/** Smallest snippet still trusted for an exact match. */
const MIN_EXACT_SNIPPET = 12;

/** One text probe: where the anchor text starts and how far below the viewport top it was. */
export interface AnchorPoint {
  /** Squashed text beginning at the probe position. */
  readonly snippet: string;
  /** Vertical offset of the probe from the viewport top, as a fraction of the viewport height (0 = top edge). */
  readonly screen: number;
}

export interface ViewAnchor {
  /** Probes in priority order; later ones only matter when earlier ones are missing from the other mode
   *  (running headers, page numbers and other artifacts exist in Pages but not in Reader). */
  readonly points: readonly AnchorPoint[];
  /** 1-based page of the first probe (fixed-page documents). */
  readonly page?: number;
  /** Position of the first probe's block in document order, 0..1 (tie-break for repeated text). */
  readonly ordinal: number;
  /** Squashed text of the nearest preceding heading (fallback when no probe can be matched). */
  readonly heading?: string;
  /** Scroll fraction at capture time (last-resort fallback). */
  readonly fraction: number;
}

/** A text block of a rendered document, in document order. */
export interface AnchorBlock {
  /** Squashed text of the block. */
  readonly text: string;
  /** 1-based page, when the layout has pages. */
  readonly page?: number;
  readonly isHeading?: boolean;
}

export type AnchorMatchKind = 'exact' | 'alternate' | 'prefix' | 'fuzzy' | 'heading' | 'fraction';

export interface AnchorMatch {
  readonly kind: AnchorMatchKind;
  /** Index into the block list (undefined for `fraction`). */
  readonly blockIndex?: number;
  /** Offset into the block's squashed text where the anchor text starts. */
  readonly offset: number;
  /** Which probe matched. */
  readonly pointIndex: number;
  /** Where on screen the matched text should land (fraction of viewport height). */
  readonly screen: number;
}

const SQUASH_RE = /[\p{L}\p{N}]/u;

/**
 * Case-, punctuation-, whitespace- and ligature-insensitive text key. Works per character so that
 * `squash(a) + squash(b) === squash(a + b)`, which lets callers compute squashed offsets piecewise.
 */
export function squash(text: string): string {
  let out = '';
  for (const ch of text) {
    const folded = ch.length === 1 && ch < '\u0080' ? ch : ch.normalize('NFKC');
    for (const c of folded) {
      if (SQUASH_RE.test(c)) {
        out += c.toLowerCase();
      }
    }
  }
  return out;
}

/** Document-order position of block `index` among `count` blocks, 0..1. */
export function ordinalOf(index: number, count: number): number {
  return count <= 1 ? 0 : Math.min(1, Math.max(0, index / (count - 1)));
}

function scopeToPage(blocks: readonly AnchorBlock[], page: number | undefined): readonly number[] {
  const all = blocks.map((_, i) => i);
  if (page === undefined) {
    return all;
  }
  const onPage = all.filter((i) => blocks[i]?.page === page);
  return onPage.length > 0 ? onPage : all;
}

interface Hit {
  readonly blockIndex: number;
  readonly offset: number;
}

function findAll(blocks: readonly AnchorBlock[], scope: readonly number[], needle: string): readonly Hit[] {
  const hits: Hit[] = [];
  for (const i of scope) {
    const text = blocks[i]?.text ?? '';
    let from = 0;
    for (;;) {
      const at = text.indexOf(needle, from);
      if (at < 0) {
        break;
      }
      hits.push({ blockIndex: i, offset: at });
      from = at + 1;
    }
  }
  return hits;
}

function pickNearest(hits: readonly Hit[], blocks: readonly AnchorBlock[], ordinal: number): Hit | undefined {
  let best: Hit | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const hit of hits) {
    const distance = Math.abs(ordinalOf(hit.blockIndex, blocks.length) - ordinal);
    if (distance < bestDistance) {
      best = hit;
      bestDistance = distance;
    }
  }
  return best;
}

function gramSet(text: string, n: number): Set<string> {
  const grams = new Set<string>();
  for (let i = 0; i + n <= text.length; i += 1) {
    grams.add(text.slice(i, i + n));
  }
  return grams;
}

/** Best block by 4-gram overlap with `snippet` (for text that changed slightly between modes). */
function bestFuzzy(
  blocks: readonly AnchorBlock[],
  scope: readonly number[],
  snippet: string,
  ordinal: number,
): number | undefined {
  const wanted = gramSet(snippet, 4);
  if (wanted.size === 0) {
    return undefined;
  }
  let best: number | undefined;
  let bestScore = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const i of scope) {
    const text = blocks[i]?.text ?? '';
    if (text.length < 4) {
      continue;
    }
    const have = gramSet(text.slice(0, snippet.length * 3), 4);
    let shared = 0;
    for (const gram of wanted) {
      if (have.has(gram)) {
        shared += 1;
      }
    }
    const score = shared / wanted.size;
    const distance = Math.abs(ordinalOf(i, blocks.length) - ordinal);
    if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && score > 0 && distance < bestDistance)) {
      best = i;
      bestScore = score;
      bestDistance = distance;
    }
  }
  return bestScore >= 0.6 ? best : undefined;
}

/**
 * Maps an anchor onto the blocks of another rendering of the same document.
 *
 * Order of attempts: exact probe text within the same page, the same probe anywhere, the alternates, shorter
 * prefixes, fuzzy block similarity, the nearest preceding heading, and finally the raw fraction.
 */
export function locateAnchor(anchor: ViewAnchor, blocks: readonly AnchorBlock[]): AnchorMatch {
  const pageScope = scopeToPage(blocks, anchor.page);
  const wideScope = blocks.map((_, i) => i);
  const scopes = pageScope.length === wideScope.length ? [wideScope] : [pageScope, wideScope];

  for (const scope of scopes) {
    for (let p = 0; p < anchor.points.length; p += 1) {
      const point = anchor.points[p];
      if (point === undefined || point.snippet.length < MIN_EXACT_SNIPPET) {
        continue;
      }
      const hit = pickNearest(findAll(blocks, scope, point.snippet), blocks, anchor.ordinal);
      if (hit !== undefined) {
        return {
          kind: p === 0 ? 'exact' : 'alternate',
          blockIndex: hit.blockIndex,
          offset: hit.offset,
          pointIndex: p,
          screen: p === 0 ? point.screen : 0,
        };
      }
    }
  }

  // Short snippets (tiny blocks) and prefixes of longer ones.
  for (const scope of scopes) {
    for (let p = 0; p < anchor.points.length; p += 1) {
      const point = anchor.points[p];
      if (point === undefined || point.snippet.length === 0) {
        continue;
      }
      for (const len of [point.snippet.length, 24, 16, 8]) {
        if (len > point.snippet.length || len < 4) {
          continue;
        }
        const needle = point.snippet.slice(0, len);
        const hits = findAll(blocks, scope, needle);
        // A short needle only counts when it starts a block (a heading or tiny paragraph), is long enough, or is
        // rare enough (a code line that the other layout groups with its neighbours).
        const usable =
          len >= 16 || (len >= 8 && hits.length <= 3) ? hits : hits.filter((h) => h.offset === 0);
        const hit = pickNearest(usable, blocks, anchor.ordinal);
        if (hit !== undefined) {
          return {
            kind: 'prefix',
            blockIndex: hit.blockIndex,
            offset: hit.offset,
            pointIndex: p,
            screen: p === 0 ? point.screen : 0,
          };
        }
      }
    }
  }

  for (const scope of scopes) {
    for (let p = 0; p < anchor.points.length; p += 1) {
      const point = anchor.points[p];
      const idx = point === undefined ? undefined : bestFuzzy(blocks, scope, point.snippet, anchor.ordinal);
      if (idx !== undefined) {
        return { kind: 'fuzzy', blockIndex: idx, offset: 0, pointIndex: p, screen: p === 0 ? (point?.screen ?? 0) : 0 };
      }
    }
  }

  if (anchor.heading !== undefined && anchor.heading.length >= 3) {
    const headingNeedle = anchor.heading;
    const candidates = wideScope.filter((i) => {
      const block = blocks[i];
      return block !== undefined && block.isHeading === true && block.text.startsWith(headingNeedle.slice(0, 24));
    });
    const hit = pickNearest(
      candidates.map((i) => ({ blockIndex: i, offset: 0 })),
      blocks,
      anchor.ordinal,
    );
    if (hit !== undefined) {
      return { kind: 'heading', blockIndex: hit.blockIndex, offset: 0, pointIndex: 0, screen: 0 };
    }
  }

  return { kind: 'fraction', offset: 0, pointIndex: 0, screen: 0 };
}

// ---------------------------------------------------------------------------------------------------------
// URL form: `b=<snippet>` (readable squashed text, URL-safe by construction) next to `page=` and the legacy `pos=`.

/** Characters of the first probe written to the URL. */
const URL_SNIPPET_CHARS = 32;

/** Encodes the first probe as the `b` URL parameter. */
export function encodeAnchorParam(anchor: ViewAnchor): string | undefined {
  const first = anchor.points[0]?.snippet;
  if (first === undefined || first.length < 4) {
    return undefined;
  }
  return first.slice(0, URL_SNIPPET_CHARS);
}

/** Reads a `b` URL parameter back into an anchor (page and fraction come from the sibling params). */
export function decodeAnchorParam(
  raw: string | undefined,
  hints: { readonly page?: number; readonly pos?: number },
): ViewAnchor | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const snippet = squash(raw).slice(0, ANCHOR_SNIPPET_CHARS);
  if (snippet.length < 4) {
    return undefined;
  }
  return {
    points: [{ snippet, screen: 0 }],
    ...(hints.page !== undefined ? { page: hints.page } : {}),
    ordinal: hints.pos ?? 0,
    fraction: hints.pos ?? 0,
  };
}
