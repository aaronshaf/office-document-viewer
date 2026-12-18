/**
 * Opt-in loading of the PDF line-role GBDT model that the Pages build copies same-origin from a
 * GitHub Release asset (`models/line-role.manifest.json`, sha256-verified at build AND again here).
 *
 * Default OFF. Enabling it only fetches + verifies + compiles the model; it does not change inference
 * (the heuristic stays the default and `runtimeActive` stays false until a deliberate follow-up flips it).
 * Enable with `?lineRoleModel=1` (or `VITE_LINE_ROLE_MODEL=1` at build time).
 */
import { loadGbdtModelFromManifest, type GbdtModel, type LineRoleModelManifest } from '@office-document-viewer/pdf-a11y';

export function isLineRoleModelEnabled(search: string, envFlag?: string): boolean {
  const q = new URLSearchParams(search).get('lineRoleModel');
  if (q !== null) return q === '1' || q === 'true';
  return envFlag === '1' || envFlag === 'true';
}

export interface LoadedLineRoleModel {
  readonly model: GbdtModel;
  readonly manifest: LineRoleModelManifest;
}

/** Returns null when the flag is off or the site shipped no model; rejects on integrity failure. */
export async function maybeLoadLineRoleModel(
  baseUrl: string,
  search: string,
  envFlag?: string,
  fetchImpl?: (url: string) => Promise<Response>,
): Promise<LoadedLineRoleModel | null> {
  if (!isLineRoleModelEnabled(search, envFlag)) return null;
  const manifestUrl = `${baseUrl}models/line-role.manifest.json`;
  try {
    return await loadGbdtModelFromManifest(manifestUrl, fetchImpl ? { fetchImpl } : {});
  } catch (error) {
    if (error instanceof Error && /HTTP 404/.test(error.message)) return null; // no model deployed yet
    throw error;
  }
}
