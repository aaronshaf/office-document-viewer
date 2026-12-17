export {
  OBSERVED_ATTRIBUTES,
  OfficeDocumentViewerElement,
  registerOfficeDocumentViewer,
  renderBytesToHtml,
  type ElementRenderMode,
  type ElementTheme,
  type OdvA11yChangeEvent,
  type OdvA11yChangeEventDetail,
  type OdvElementEventMap,
  type OdvErrorEvent,
  type OdvFontsResolvedEvent,
  type OdvFontsResolvedEventDetail,
  type OdvLoadEvent,
  type OdvLocaleChangeEvent,
  type OdvLocaleChangeEventDetail,
  type OdvPageChangeEvent,
  type RenderBytesToHtmlOptions,
} from './element.js';

export type { FontManifest, FontResolutionReport, OdvFontConfig } from './element.js';

export {
  A11Y_MEDIA_QUERIES,
  DEFAULT_MEDIA_STATE,
  createA11yMediaWatcher,
  normalizeLineSpacing,
  normalizeTextScale,
  normalizeThemeAndContrast,
  normalizeViewMode,
  paletteFor,
  resolveA11yState,
  TEXT_SCALE_RANGE,
  LINE_SPACING_RANGE,
  type A11yMediaWatcher,
  type MediaHost,
  type MediaQueryState,
  type OdvA11yConfig,
  type OdvContrastPreference,
  type OdvFocusRingMode,
  type OdvInitialFocus,
  type OdvKeyboardScope,
  type OdvLegacyTheme,
  type OdvLineSpacingPreference,
  type OdvLivePoliteness,
  type OdvPalette,
  type OdvPdfA11yMode,
  type OdvReadingWidth,
  type OdvReducedMotionPreference,
  type OdvThemePreference,
  type OdvViewMode,
  type ResolvedA11yState,
} from './a11y.js';

export {
  ElementI18nController,
  isRtlLocale,
  registerOdvLocale,
  resolveComposedLang,
  resolveLocaleCode,
  resolveNavigatorLocale,
  resolveUiDir,
  unregisterOdvLocale,
  type OdvI18nConfig,
  type OdvI18nDir,
  type OdvLocaleLoader,
  type ResolvedI18nState,
} from './i18n.js';

export {
  EN_MESSAGES,
  type BuiltinLocaleCode,
  type OdvElementMessages,
  type OdvLocale,
} from './messages.js';

import { registerOfficeDocumentViewer } from './element.js';

registerOfficeDocumentViewer();