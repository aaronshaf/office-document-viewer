/**
 * Default US Letter page setup in points (8.5in x 11in, 1in margins).
 */
export const DEFAULT_PAGE_SETUP = {
  widthPt: 612,
  heightPt: 792,
  orientation: 'portrait',
  marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
  headerDistancePt: 36,
  footerDistancePt: 36,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
} as const;
