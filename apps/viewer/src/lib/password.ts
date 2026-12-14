/** A document whose bytes are kept in memory while the user supplies a password. Nothing is uploaded. */
export interface PendingEncryptedDocument {
  readonly bytes: Uint8Array;
  readonly name: string;
}

export interface PasswordPromptState {
  readonly pending: PendingEncryptedDocument | null;
  readonly error: string | null;
  readonly busy: boolean;
}

export const INITIAL_PASSWORD_PROMPT: PasswordPromptState = { pending: null, error: null, busy: false };

export const WRONG_PASSWORD_MESSAGE =
  'That password did not unlock this document. Check it and try again.';

export function promptForPassword(pending: PendingEncryptedDocument): PasswordPromptState {
  return { pending, error: null, busy: false };
}

export function beginUnlock(state: PasswordPromptState): PasswordPromptState {
  return state.pending === null ? state : { ...state, error: null, busy: true };
}

/** A failed attempt keeps the dialog (and the bytes) so the user can retry. */
export function unlockFailed(state: PasswordPromptState, message: string): PasswordPromptState {
  return state.pending === null ? state : { ...state, error: message, busy: false };
}

/** Success and cancel both drop the pending bytes. */
export function clearPrompt(): PasswordPromptState {
  return INITIAL_PASSWORD_PROMPT;
}

/**
 * Decrypting with a wrong password surfaces as an `ENCRYPTED_DOCUMENT` parse error; other parse failures mean the
 * decrypted package itself is unreadable.
 */
export function unlockErrorMessage(code: string | null, fileName: string): string {
  if (code === 'ENCRYPTED_DOCUMENT' || code === null) {
    return WRONG_PASSWORD_MESSAGE;
  }
  return `"${fileName}" was unlocked but could not be opened. It may be corrupt or unsupported.`;
}
