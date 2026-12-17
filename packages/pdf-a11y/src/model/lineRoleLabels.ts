/** Fixed multiclass order (must match tools/validation/ml/classes.py). */
export const LINE_ROLE_LABELS = [
  'body',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'list_item',
  'caption',
  'footnote',
  'artifact',
  'table_cell',
  'formula',
  'other',
  /** Added in label-set v2: monospace / code-block lines. Must stay LAST (class ids are positional). */
  'code',
] as const;

export type LineRoleLabel = (typeof LINE_ROLE_LABELS)[number];

export function isLineRoleLabel(value: string): value is LineRoleLabel {
  return (LINE_ROLE_LABELS as readonly string[]).includes(value);
}

export function headingLevelToLineRole(level: number): LineRoleLabel {
  const clamped = Math.max(1, Math.min(6, Math.round(level)));
  return `h${clamped}` as LineRoleLabel;
}