/**
 * Accessibility preference model for `<office-document-viewer>`.
 *
 * Theme and contrast are orthogonal: `theme` picks the light/dark palette,
 * `contrast` independently picks normal or high contrast, giving four palettes
 * (`light`, `dark`, `high-contrast-light`, `high-contrast-dark`). Host-supplied
 * `system` values defer to `prefers-color-scheme`, `prefers-contrast`,
 * `forced-colors` and `prefers-reduced-motion` through
 * {@link createA11yMediaWatcher}.
 *
 * Everything here is pure except the media watcher, which only reads
 * `matchMedia` and never touches the document.
 */

export type OdvViewMode = 'pages' | 'reader' | 'structure';
/** Pre-2.0 `mode` values still accepted by the element: `paginated` → `pages`, `reflow` → `reader`. */
export type LegacyElementRenderMode = 'paginated' | 'reflow';
export type OdvThemePreference = 'system' | 'light' | 'dark';
export type OdvContrastPreference = 'system' | 'normal' | 'high';
/** Legacy single-attribute theme value, normalized to `{ theme: 'dark', contrast: 'high' }`. */
export type OdvLegacyTheme = 'high-contrast';
export type OdvReducedMotionPreference = 'system' | 'reduce' | 'no-preference';
export type OdvPdfA11yMode = 'auto' | 'always' | 'off';
export type OdvLivePoliteness = 'polite' | 'assertive' | 'off';
export type OdvKeyboardScope = 'element' | 'document' | 'none';
/** `auto` shows the ring for keyboard focus only; `always` shows it for any focus. */
export type OdvFocusRingMode = 'auto' | 'always' | 'high-contrast';
export type OdvLineSpacingPreference = 'document' | 'comfortable' | 'loose';
export type OdvInitialFocus = 'none' | 'region' | 'first-heading' | 'toolbar';
export type OdvReadingWidth = 'focused' | 'full';
export type OdvPalette = 'light' | 'dark' | 'high-contrast-light' | 'high-contrast-dark';

export interface OdvA11yConfig {
  /** Alias of {@link OdvA11yConfig.viewMode} for Carbon's `mode` property name. */
  mode?: OdvViewMode | LegacyElementRenderMode | 'page-sheet';
  viewMode?: OdvViewMode | LegacyElementRenderMode | 'page-sheet';
  theme?: OdvThemePreference | OdvLegacyTheme;
  contrast?: OdvContrastPreference;
  dyslexiaFont?: boolean;
  reducedMotion?: OdvReducedMotionPreference;
  /** Number (`1.25`) or percentage string (`"125%"`). Clamped to `0.5..3`. */
  textScale?: number | string;
  /** Named presets or a number / percentage string. Clamped to `1..3`. */
  lineSpacing?: OdvLineSpacingPreference | number | string;
  readingWidth?: OdvReadingWidth;
  pdfA11y?: OdvPdfA11yMode;
  announcePageChanges?: OdvLivePoliteness;
  keyboardShortcuts?: OdvKeyboardScope;
  focusRing?: OdvFocusRingMode;
  initialFocus?: OdvInitialFocus;
  ariaLabel?: string | null;
}

/** Snapshot of the OS/browser media preferences the `system` values defer to. */
export interface MediaQueryState {
  readonly prefersDark: boolean;
  readonly prefersHighContrast: boolean;
  readonly forcedColors: boolean;
  readonly prefersReducedMotion: boolean;
}

export interface ResolvedA11yState {
  readonly viewMode: OdvViewMode;
  readonly themePreference: OdvThemePreference;
  readonly contrastPreference: OdvContrastPreference;
  /** Effective light/dark after resolving `system`. */
  readonly theme: 'light' | 'dark';
  /** Effective contrast after resolving `system` (forced-colors counts as high). */
  readonly contrast: 'normal' | 'high';
  readonly palette: OdvPalette;
  readonly forcedColors: boolean;
  readonly dyslexiaFont: boolean;
  readonly reducedMotion: boolean;
  readonly textScale: number;
  readonly lineSpacing: number;
  readonly readingWidth: OdvReadingWidth;
  readonly pdfA11y: OdvPdfA11yMode;
  readonly announcePageChanges: OdvLivePoliteness;
  readonly keyboardShortcuts: OdvKeyboardScope;
  readonly focusRing: OdvFocusRingMode;
  readonly initialFocus: OdvInitialFocus;
  readonly ariaLabel: string | null;
}

export const TEXT_SCALE_RANGE = { min: 0.5, max: 3 } as const;
export const LINE_SPACING_RANGE = { min: 1, max: 3 } as const;

export const DEFAULT_MEDIA_STATE: MediaQueryState = Object.freeze({
  prefersDark: false,
  prefersHighContrast: false,
  forcedColors: false,
  prefersReducedMotion: false,
});

/** Media queries observed by {@link createA11yMediaWatcher}. */
export const A11Y_MEDIA_QUERIES = Object.freeze({
  prefersDark: '(prefers-color-scheme: dark)',
  prefersHighContrast: '(prefers-contrast: more)',
  forcedColors: '(forced-colors: active)',
  prefersReducedMotion: '(prefers-reduced-motion: reduce)',
} as const);

const VIEW_MODES: readonly OdvViewMode[] = ['pages', 'reader', 'structure'];
const THEMES: readonly OdvThemePreference[] = ['system', 'light', 'dark'];
const CONTRASTS: readonly OdvContrastPreference[] = ['system', 'normal', 'high'];
const REDUCED_MOTION: readonly OdvReducedMotionPreference[] = [
  'system',
  'reduce',
  'no-preference',
];
const PDF_A11Y: readonly OdvPdfA11yMode[] = ['auto', 'always', 'off'];
const POLITENESS: readonly OdvLivePoliteness[] = ['polite', 'assertive', 'off'];
const KEYBOARD: readonly OdvKeyboardScope[] = ['element', 'document', 'none'];
const FOCUS_RING: readonly OdvFocusRingMode[] = ['auto', 'always', 'high-contrast'];
const LINE_SPACING_PRESETS: Record<OdvLineSpacingPreference, number> = {
  document: 1,
  comfortable: 1.5,
  loose: 2,
};
const INITIAL_FOCUS: readonly OdvInitialFocus[] = ['none', 'region', 'first-heading', 'toolbar'];
const READING_WIDTH: readonly OdvReadingWidth[] = ['focused', 'full'];

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function clamp(value: number, range: { readonly min: number; readonly max: number }): number {
  return Math.min(range.max, Math.max(range.min, value));
}

/**
 * Parse `1.25`, `"1.25"`, or `"125%"` into a plain multiplier. Returns `null`
 * for anything that is not a finite number in that form.
 */
function parseMultiplier(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*(%?)$/.exec(value.trim());
  if (!match) return null;
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric)) return null;
  return match[2] === '%' ? numeric / 100 : numeric;
}

/** Normalize the `mode` value (including the legacy `paginated`/`reflow` names). */
export function normalizeViewMode(value: unknown): OdvViewMode {
  switch (value) {
    case 'pages':
    case 'paginated':
    case 'page-sheet':
      return 'pages';
    case 'reader':
    case 'reflow':
      return 'reader';
    case 'structure':
      return 'structure';
    default:
      return 'pages';
  }
}

/**
 * Normalize the `theme`/`contrast` pair. A legacy `theme="high-contrast"` maps to
 * `{ theme: 'dark', contrast: 'high' }` and overrides any explicit `contrast`.
 */
export function normalizeThemeAndContrast(
  theme: unknown,
  contrast?: unknown,
): { theme: OdvThemePreference; contrast: OdvContrastPreference } {
  if (theme === 'high-contrast') {
    return { theme: 'dark', contrast: 'high' };
  }
  return {
    theme: pick(theme, THEMES, 'system'),
    contrast: pick(contrast, CONTRASTS, 'system'),
  };
}

/** Normalize `1.25`, `"1.25"`, or `"125%"` to a multiplier clamped to `0.5..3.0`. */
export function normalizeTextScale(value: unknown): number {
  const parsed = parseMultiplier(value);
  return clamp(parsed ?? 1, TEXT_SCALE_RANGE);
}

/** Normalize presets, `1.5`, `"1.5"`, or `"150%"` to a multiplier clamped to `1.0..3.0`. */
export function normalizeLineSpacing(value: unknown): number {
  if (typeof value === 'string' && value in LINE_SPACING_PRESETS) {
    return LINE_SPACING_PRESETS[value as OdvLineSpacingPreference];
  }
  const parsed = parseMultiplier(value);
  return clamp(parsed ?? 1, LINE_SPACING_RANGE);
}

/** Effective palette for an orthogonal theme × contrast pair. */
export function paletteFor(theme: 'light' | 'dark', contrast: 'normal' | 'high'): OdvPalette {
  if (contrast === 'high') {
    return theme === 'dark' ? 'high-contrast-dark' : 'high-contrast-light';
  }
  return theme;
}

/**
 * Resolve a configuration against the current media preferences. Explicit
 * values always win over media queries; `system` defers to them.
 */
export function resolveA11yState(
  config: OdvA11yConfig = {},
  media: MediaQueryState = DEFAULT_MEDIA_STATE,
): ResolvedA11yState {
  const { theme: themePreference, contrast: contrastPreference } = normalizeThemeAndContrast(
    config.theme,
    config.contrast,
  );

  const theme: 'light' | 'dark' =
    themePreference === 'system' ? (media.prefersDark ? 'dark' : 'light') : themePreference;

  const contrast: 'normal' | 'high' =
    contrastPreference === 'system'
      ? media.prefersHighContrast || media.forcedColors
        ? 'high'
        : 'normal'
      : contrastPreference;

  const reducedMotionPreference = pick(config.reducedMotion, REDUCED_MOTION, 'system');
  const reducedMotion =
    reducedMotionPreference === 'system'
      ? media.prefersReducedMotion
      : reducedMotionPreference === 'reduce';

  const ariaLabel =
    typeof config.ariaLabel === 'string' && config.ariaLabel.trim() !== ''
      ? config.ariaLabel.trim()
      : null;

  return Object.freeze({
    viewMode: normalizeViewMode(config.mode ?? config.viewMode),
    themePreference,
    contrastPreference,
    theme,
    contrast,
    palette: paletteFor(theme, contrast),
    forcedColors: media.forcedColors,
    dyslexiaFont: config.dyslexiaFont === true,
    reducedMotion,
    textScale: normalizeTextScale(config.textScale),
    lineSpacing: normalizeLineSpacing(config.lineSpacing),
    readingWidth: pick(config.readingWidth, READING_WIDTH, 'focused'),
    pdfA11y: pick(config.pdfA11y, PDF_A11Y, 'auto'),
    announcePageChanges: pick(config.announcePageChanges, POLITENESS, 'polite'),
    keyboardShortcuts: pick(config.keyboardShortcuts, KEYBOARD, 'element'),
    focusRing: pick(config.focusRing, FOCUS_RING, 'auto'),
    initialFocus: pick(config.initialFocus, INITIAL_FOCUS, 'none'),
    ariaLabel,
  });
}

export interface A11yMediaWatcher {
  /** Current media state, read from the live `MediaQueryList`s. */
  snapshot(): MediaQueryState;
  /** Remove every listener. Safe to call more than once. */
  dispose(): void;
}

/** Minimal structural type so `window`, a worker-less shim, or a test double all fit. */
export interface MediaHost {
  matchMedia?: ((query: string) => MediaQueryList) | undefined;
}

/**
 * Observe {@link A11Y_MEDIA_QUERIES}. `onChange` fires with a fresh snapshot
 * whenever any one of them flips. With no `matchMedia` (SSR, old engines) every
 * flag is `false` and nothing is registered.
 */
export function createA11yMediaWatcher(
  host: MediaHost | null | undefined,
  onChange: (state: MediaQueryState) => void,
): A11yMediaWatcher {
  const lists = new Map<keyof MediaQueryState, MediaQueryList>();
  const matchMedia = host && typeof host.matchMedia === 'function' ? host.matchMedia.bind(host) : null;

  if (matchMedia) {
    for (const [key, query] of Object.entries(A11Y_MEDIA_QUERIES) as [
      keyof MediaQueryState,
      string,
    ][]) {
      try {
        lists.set(key, matchMedia(query));
      } catch {
        // An unsupported query leaves that flag false; the others still work.
      }
    }
  }

  const snapshot = (): MediaQueryState =>
    Object.freeze({
      prefersDark: lists.get('prefersDark')?.matches ?? false,
      prefersHighContrast: lists.get('prefersHighContrast')?.matches ?? false,
      forcedColors: lists.get('forcedColors')?.matches ?? false,
      prefersReducedMotion: lists.get('prefersReducedMotion')?.matches ?? false,
    });

  let disposed = false;
  const listener = (): void => {
    if (!disposed) onChange(snapshot());
  };

  for (const mql of lists.values()) {
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', listener);
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(listener);
    }
  }

  return {
    snapshot,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const mql of lists.values()) {
        if (typeof mql.removeEventListener === 'function') {
          mql.removeEventListener('change', listener);
        } else if (typeof mql.removeListener === 'function') {
          mql.removeListener(listener);
        }
      }
    },
  };
}
