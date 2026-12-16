/**
 * Minimalist format-specific document icons (Apache-2.0 original geometry).
 * Distinct silhouettes & monograms for MS Office (DOCX `W`, PPTX `P`),
 * OpenDocument (ODT, ODP), PDF, OpenXPS/XPS (`oxps`), and Apple iWork (Pages, Keynote) — no filled Google-Docs lookalike squares.
 */
export type DocumentFormatIconKind = 'docx' | 'odt' | 'pptx' | 'odp' | 'pdf' | 'oxps' | 'pages' | 'key';

export function normalizeFormatIconKind(raw: string): DocumentFormatIconKind {
  const lower = raw.trim().toLowerCase();
  if (lower === 'odt') return 'odt';
  if (lower === 'pptx') return 'pptx';
  if (lower === 'odp') return 'odp';
  if (lower === 'pdf') return 'pdf';
  if (lower === 'oxps' || lower === 'xps') return 'oxps';
  if (lower === 'pages') return 'pages';
  if (lower === 'key' || lower === 'keynote') return 'key';
  return 'docx';
}

export function FormatIcon({
  format,
  size = 18,
  className,
}: {
  readonly format: string;
  readonly size?: number;
  readonly className?: string | undefined;
}) {
  const kind = normalizeFormatIconKind(format);
  if (kind === 'docx') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M4.5 2.5h7.25L16 6.75v10.75a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1Z"
          stroke="#185abd"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <path d="M11.5 2.5V7H16" stroke="#185abd" strokeWidth="1.3" strokeLinejoin="round" />
        <path
          d="M6.4 10.2 7.6 15l1.65-3.6L10.9 15l1.2-4.8"
          stroke="#185abd"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === 'pptx') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        <rect
          x="2.25"
          y="3.5"
          width="15.5"
          height="11.5"
          rx="1.75"
          stroke="#c43e1c"
          strokeWidth="1.4"
        />
        <path
          d="M7 17.25h6M10 15v2.25"
          stroke="#c43e1c"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
        <path
          d="M8.1 12.2V6.6h2.25a1.85 1.85 0 0 1 0 3.7H8.1"
          stroke="#c43e1c"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === 'odt') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M4.5 2.25h5.65L16.25 8.35v8.4a1.25 1.25 0 0 1-1.25 1.25H4.5a1.25 1.25 0 0 1-1.25-1.25V3.5A1.25 1.25 0 0 1 4.5 2.25Z"
          fill="#0d7490"
          fillOpacity="0.07"
          stroke="#0d7490"
          strokeWidth="1.35"
          strokeLinejoin="round"
        />
        <path
          d="M13.1 1.65h2.85a.9.9 0 0 1 .9.9V5.4L13.1 1.65Z"
          fill="#0d7490"
        />
        <rect x="5.75" y="6.85" width="4.4" height="1.65" rx="0.825" fill="#0d7490" />
        <path
          d="M6.1 10.65h7.3M6.1 12.9h7.3M6.1 15.15h4.7"
          stroke="#0d7490"
          strokeWidth="1.25"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (kind === 'odp') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        <rect
          x="2.25"
          y="3.5"
          width="15.5"
          height="11.5"
          rx="1.75"
          stroke="#b45309"
          strokeWidth="1.4"
        />
        <path
          d="M7 17.25h6M10 15v2.25"
          stroke="#b45309"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
        <path
          d="M6.25 11.75V9.5M9.5 11.75V7.5M12.75 11.75V8.75"
          stroke="#b45309"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (kind === 'pages') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M4.5 2.5h7.25L16 6.75v10.75a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1Z"
          stroke="#d97706"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <path d="M11.5 2.5V7H16" stroke="#d97706" strokeWidth="1.3" strokeLinejoin="round" />
        <path
          d="M12.6 9.6 8.2 14.2l-.5 1.9 1.9-.5 4.4-4.6-1.4-1.4Z"
          stroke="#d97706"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === 'key') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        <rect
          x="2.25"
          y="3.5"
          width="15.5"
          height="11.5"
          rx="1.75"
          stroke="#0284c7"
          strokeWidth="1.4"
        />
        <path
          d="M7 17.25h6M10 15v2.25"
          stroke="#0284c7"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
        <path
          d="M7.75 12.25h4.5M8.5 12.25 8 8h4l-.5 4.25"
          stroke="#0284c7"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === 'oxps') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M4.5 2.5h7.25L16 6.75v10.75a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1Z"
          stroke="#6d28d9"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <path d="M11.5 2.5V7H16" stroke="#6d28d9" strokeWidth="1.3" strokeLinejoin="round" />
        <path
          d="M7 10.25l5.5 5.5M12.5 10.25 7 15.75"
          stroke="#7c3aed"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4.5 2.5h7.25L16 6.75v10.75a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1Z"
        stroke="#b91c1c"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M11.5 2.5V7H16" stroke="#b91c1c" strokeWidth="1.3" strokeLinejoin="round" />
      <path
        d="M6.75 14.25c1.6-3.1 2.5-5.6 2.85-6.6.35 2.1 1.6 4.2 3.65 5.05-2.3.1-4.65.65-6.5 1.55Z"
        stroke="#b91c1c"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
