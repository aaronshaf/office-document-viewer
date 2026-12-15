export type DocumentParseErrorCode =
  | 'INVALID_ZIP'
  | 'ZIP_LIMIT_EXCEEDED'
  | 'UNSAFE_PATH'
  | 'MISSING_PART'
  | 'MALFORMED_XML'
  | 'UNSUPPORTED_FORMAT'
  | 'ENCRYPTED_DOCUMENT'
  | 'CORRUPT_ARCHIVE';

/**
 * Typed error thrown for every recoverable-by-the-caller failure in the parsing pipeline.
 */
export class DocumentParseError extends Error {
  readonly code: DocumentParseErrorCode;
  readonly part: string | undefined;

  constructor(
    code: DocumentParseErrorCode,
    message: string,
    options?: { readonly part?: string; readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DocumentParseError';
    this.code = code;
    this.part = options?.part;
  }
}
