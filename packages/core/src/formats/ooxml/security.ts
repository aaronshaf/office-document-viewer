import type { XmlElement } from '../../xml/parser.js';
import { wAttr, wChild } from './wml.js';
import { parseOnOffToken } from './units.js';

/**
 * Security and protection helpers for OOXML packages. Read-only viewers never execute macros, DDE, or external
 * includes; these helpers only classify content so callers can report it.
 */

/** The 8-byte OLE Compound File (CFBF) signature. */
const CFBF_MAGIC: readonly number[] = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/**
 * `true` when `bytes` begin with the CFBF signature. Encrypted OOXML packages are CFBF containers holding
 * `EncryptionInfo` and `EncryptedPackage` streams, so a CFBF header is checked before attempting ZIP extraction.
 * The signature alone does not prove encryption: legacy binary Office files also use CFBF.
 */
export function isCfbfEncryptedContainer(bytes: Uint8Array): boolean {
  if (bytes.length < CFBF_MAGIC.length) return false;
  return CFBF_MAGIC.every((byte, i) => bytes[i] === byte);
}

/**
 * `true` for macro-enabled main content types (`…macroEnabled.main+xml`, `…macroEnabledTemplate.main+xml`) and for
 * VBA project parts (`application/vnd.ms-office.vbaProject`). Matching is case-insensitive.
 */
export function isMacroEnabledContentType(contentType: string): boolean {
  return /macroenabled(?:template)?\.main\+xml|vbaproject/i.test(contentType);
}

/** Field instructions that reach outside the document (DDE, include-from-file, linked data). Viewers never evaluate these. */
export const DANGEROUS_FIELD_INSTRUCTIONS: ReadonlySet<string> = new Set([
  'DDE',
  'DDEAUTO',
  'INCLUDETEXT',
  'INCLUDEPICTURE',
  'LINK',
  'DATABASE',
]);

/** `true` when the leading keyword of a field instruction (for example `DDEAUTO`) is a dangerous external field. */
export function isExternalOrDdeField(instruction: string): boolean {
  const head = instruction.trim().split(/\s+/)[0];
  return head !== undefined && head !== '' && DANGEROUS_FIELD_INSTRUCTIONS.has(head.toUpperCase());
}

/** Advisory protection metadata from `word/settings.xml`. It never blocks rendering. */
export interface WmlProtection {
  /** Edit restriction from `w:documentProtection/@w:edit` (`none`, `readOnly`, `comments`, `trackedChanges`, `forms`). */
  readonly editMode?: string;
  /** `true` when `w:documentProtection/@w:enforcement` is on; the restriction is only active then. */
  readonly enforced?: boolean;
  /** `true` when a `w:writeProtection` record is present and not marked `recommended="0"`. */
  readonly writeProtected?: boolean;
}

const EDIT_MODES: ReadonlySet<string> = new Set(['none', 'readOnly', 'comments', 'trackedChanges', 'forms']);

/**
 * Reads `w:documentProtection` and `w:writeProtection` from a parsed `word/settings.xml` root.
 * Returns `undefined` when neither element is present. Password verifier attributes are not retained.
 */
export function parseWmlProtection(settingsRoot: XmlElement): WmlProtection | undefined {
  const documentProtection = wChild(settingsRoot, 'documentProtection');
  const writeProtection = wChild(settingsRoot, 'writeProtection');
  if (documentProtection === undefined && writeProtection === undefined) return undefined;

  const out: { editMode?: string; enforced?: boolean; writeProtected?: boolean } = {};
  if (documentProtection !== undefined) {
    const edit = wAttr(documentProtection, 'edit');
    if (edit !== undefined && EDIT_MODES.has(edit)) out.editMode = edit;
    const enforcement = wAttr(documentProtection, 'enforcement');
    out.enforced = enforcement !== undefined && parseOnOffToken(enforcement) === true;
  }
  if (writeProtection !== undefined) {
    const recommended = wAttr(writeProtection, 'recommended');
    out.writeProtected = recommended === undefined || parseOnOffToken(recommended) !== false;
  }
  return out;
}
