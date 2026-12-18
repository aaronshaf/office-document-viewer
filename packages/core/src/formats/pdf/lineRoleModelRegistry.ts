/**
 * Process-wide slot for the validated PDF line-role model. The host (viewer parse worker, CLI, tests) loads and
 * verifies a released model, then registers it here; {@link applyPdfA11yInference} consults it synchronously.
 * Nothing is registered by default, so library consumers keep the pure heuristic behaviour.
 */
import type { UsableLineRoleModel } from '@office-document-viewer/pdf-a11y';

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
