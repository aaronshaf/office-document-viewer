/** "A−" / "A+" glyph drawn as an icon so the button's accessible name stays its aria-label. */
export function TextSizeGlyph({ sign }: { readonly sign: 'minus' | 'plus' }) {
  return (
    <svg width="26" height="16" viewBox="0 0 26 16" fill="none" aria-hidden="true">
      <text x="0" y="13" fontSize="14" fontWeight="700" fill="currentColor" fontFamily="system-ui, sans-serif">
        A
      </text>
      <path
        d={sign === 'minus' ? 'M14.5 8h8' : 'M14.5 8h8M18.5 4v8'}
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
    </svg>
  );
}
