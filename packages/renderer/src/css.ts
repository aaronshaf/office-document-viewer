import { DYSLEXIA_RULES } from './css/dyslexiaRules.js';
import { buildFlowAndTypographyRules } from './css/flowAndTypographyRules.js';
import { MEDIA_AND_ANNOTATIONS_RULES } from './css/mediaAndAnnotationsRules.js';
import { PAGINATED_AND_PRINT_RULES } from './css/paginatedAndPrintRules.js';
import { PDF_RULES } from './css/pdfRules.js';
import { resolveThemeExtras, resolveThemeVars, type OdvTheme } from './css/themes.js';

export type { OdvTheme };

/**
 * Scoped base stylesheet for Office Document Viewer rendering.
 */
export function getBaseStylesheet(theme: OdvTheme = 'light'): string {
  const vars = resolveThemeVars(theme);
  const themeExtras = resolveThemeExtras(theme);
  return `${buildFlowAndTypographyRules(vars)}

${MEDIA_AND_ANNOTATIONS_RULES}
${themeExtras}
${PDF_RULES}
${DYSLEXIA_RULES}
${PAGINATED_AND_PRINT_RULES}`.trim();
}
