/**
 * Element-chrome message catalogue for `<office-document-viewer>`.
 *
 * Only the element's own chrome strings live here (landmarks, status, view
 * modes, errors, reader navigation, export, structure). Document content is
 * never translated by this catalogue. English is inlined so the default bundle
 * has no network cost; the other built-in locales are lazy ESM chunks under
 * `./locales/`.
 *
 * Placeholders use `{{name}}` syntax and must be identical across every
 * locale for a given key (enforced by the i18n-and-a11y test suite).
 */

export type BuiltinLocaleCode = 'en' | 'de' | 'es' | 'fr' | 'ja' | 'zh' | 'ar';

/**
 * Value accepted by the `locale` option. `'auto'` resolves from the nearest
 * composed-tree `[lang]` ancestor. Any other BCP-47 tag is used as-is.
 */
export type OdvLocale = 'auto' | BuiltinLocaleCode | (string & Record<never, never>);

/**
 * Flat dot-keyed dictionary. Every non-custom key is required in every
 * built-in locale; `custom.*` keys are host-defined extension points.
 */
export interface OdvElementMessages {
  // Landmarks / regions
  'region.document': string;
  'region.toolbar': string;
  'region.viewport': string;
  'region.structure': string;

  // Status line and live status text
  'status.label': string;
  'status.loading': string;
  'status.ready': string;
  'status.pageOf': string;
  'status.localOnly': string;
  /** Arabic plural categories. Other languages repeat the closest form. */
  'status.loaded_zero': string;
  'status.loaded_one': string;
  'status.loaded_two': string;
  'status.loaded_few': string;
  'status.loaded_many': string;
  'status.loaded_other': string;

  // View modes (`mode="pages|reader|structure"`)
  'mode.pages': string;
  'mode.reader': string;
  'mode.structure': string;

  // Errors surfaced inside the element
  'error.generic': string;
  'error.unsupported': string;
  'error.password': string;
  'error.render': string;
  'error.corrupt': string;

  // Reader-mode navigation announcements. `{{noun}}` is a localized
  // `readerNav.noun.*` value.
  'readerNav.found': string;
  'readerNav.none': string;
  'readerNav.noNext': string;
  'readerNav.noPrev': string;
  'readerNav.noun.heading': string;
  'readerNav.noun.table': string;
  'readerNav.noun.footnote': string;
  'readerNav.noun.figure': string;
  'readerNav.noun.math': string;

  // Export actions
  'export.label': string;
  'export.accessibleHtml': string;
  'export.epub': string;
  'export.done': string;
  'export.failed': string;

  // Structure pane
  'structure.title': string;
  'structure.filter': string;
  'structure.noMatches': string;
  'structure.treeLabel': string;
  'structure.issues': string;

  // Keyboard / focus affordances
  'a11y.skipToContent': string;
  'a11y.footnoteOpen': string;
  'a11y.footnoteClose': string;

  // Polite live-region announcements
  'announce.pageChange': string;
  'announce.modeChange': string;

  'common.close': string;

  [customKey: `custom.${string}`]: string;
}

export const EN_MESSAGES: OdvElementMessages = {
  'region.document': 'Document',
  'region.toolbar': 'Document toolbar',
  'region.viewport': 'Document content',
  'region.structure': 'Document structure',

  'status.label': 'Document status',
  'status.loading': 'Opening document…',
  'status.ready': 'Document ready',
  'status.pageOf': 'Page {{current}} of {{total}}',
  'status.localOnly': 'Local only',
  'status.loaded_zero': '{{count}} pages loaded',
  'status.loaded_one': '{{count}} page loaded',
  'status.loaded_two': '{{count}} pages loaded',
  'status.loaded_few': '{{count}} pages loaded',
  'status.loaded_many': '{{count}} pages loaded',
  'status.loaded_other': '{{count}} pages loaded',

  'mode.pages': 'Pages',
  'mode.reader': 'Reader',
  'mode.structure': 'Structure',

  'error.generic': 'This document could not be opened. Try another file.',
  'error.unsupported': 'This file type is not supported.',
  'error.password': 'This document is password-protected. Enter the password to open it.',
  'error.render': 'This document could not be rendered.',
  'error.corrupt': 'This file may be corrupt.',

  'readerNav.found': '{{noun}} {{index}} of {{total}}',
  'readerNav.none': 'No {{noun}} in this document',
  'readerNav.noNext': 'No next {{noun}}',
  'readerNav.noPrev': 'No previous {{noun}}',
  'readerNav.noun.heading': 'Heading',
  'readerNav.noun.table': 'Table',
  'readerNav.noun.footnote': 'Footnote',
  'readerNav.noun.figure': 'Figure',
  'readerNav.noun.math': 'Equation',

  'export.label': 'Export',
  'export.accessibleHtml': 'Export accessible HTML',
  'export.epub': 'Export EPUB 3',
  'export.done': 'Export complete',
  'export.failed': 'Export failed',

  'structure.title': 'Document structure',
  'structure.filter': 'Filter structure…',
  'structure.noMatches': 'No structure matches this filter.',
  'structure.treeLabel': 'Accessibility structure tree',
  'structure.issues': 'Structure issues detected',

  'a11y.skipToContent': 'Skip to document content',
  'a11y.footnoteOpen': 'Open note {{n}}',
  'a11y.footnoteClose': 'Close note',

  'announce.pageChange': 'Now on page {{current}} of {{total}}',
  'announce.modeChange': '{{mode}} view',

  'common.close': 'Close',
};
