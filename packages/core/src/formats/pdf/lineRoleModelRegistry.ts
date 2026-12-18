/**
 * Process-wide slot for the validated PDF line-role model. The host (viewer parse worker, CLI, tests) loads and
 * verifies a released model, then registers it here; {@link applyPdfA11yInference} consults it synchronously.
 * Nothing is registered by default, so library consumers keep the pure heuristic behaviour.
 */
import type { UsableLineRoleModel, UsableSeqModel } from '@office-document-viewer/pdf-a11y';

/** Provenance of the registered model, surfaced to the UI through `PdfA11yInferenceSummary.lineRoleModel`. */
export interface PdfLineRoleModelInfo {
  readonly modelVersion: string;
  readonly releaseTag?: string;
  readonly sha256?: string;
}

interface Registered {
  readonly usable: UsableLineRoleModel;
  readonly info: PdfLineRoleModelInfo;
}

let registered: Registered | null = null;

/** Registers (or, with `null`, clears) the model used for hybrid heading refinement of inferred PDF structure. */
export function setPdfLineRoleModel(usable: UsableLineRoleModel | null, info?: PdfLineRoleModelInfo): void {
  registered = usable === null || info === undefined ? null : { usable, info };
}

export function getPdfLineRoleModel(): Registered | null {
  return registered;
}

interface RegisteredSeq {
  readonly usable: UsableSeqModel;
  readonly info: PdfLineRoleModelInfo;
  /** Paragraph promotion policy for the sequence model (see applyLineRoleModel); default `'off'`. */
  readonly promote: 'off' | 'guarded' | 'all';
}

let registeredSeq: RegisteredSeq | null = null;

/**
 * Registers (or, with `null`, clears) the OPT-IN sequence (BiGRU + text) line-role model. When present it is tried
 * first; on any failure the GBDT slot above (if registered) and then the plain heuristics are the fallback.
 */
export function setPdfSeqLineRoleModel(
  usable: UsableSeqModel | null,
  info?: PdfLineRoleModelInfo,
  options: { readonly promote?: 'off' | 'guarded' | 'all' } = {},
): void {
  registeredSeq = usable === null || info === undefined ? null : { usable, info, promote: options.promote ?? 'off' };
}

export function getPdfSeqLineRoleModel(): RegisteredSeq | null {
  return registeredSeq;
}
