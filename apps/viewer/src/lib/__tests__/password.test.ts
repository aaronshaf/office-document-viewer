import { describe, expect, it } from 'vitest';
import {
  INITIAL_PASSWORD_PROMPT,
  beginUnlock,
  clearPrompt,
  promptForPassword,
  unlockErrorMessage,
  unlockFailed,
  wrongPasswordMessage,
} from '../password';

describe('password prompt state', () => {
  const pending = { bytes: new Uint8Array([1, 2, 3]), name: 'secret.docx' };

  it('keeps the dialog and bytes open after a wrong password so the user can retry', () => {
    let state = promptForPassword(pending);
    state = beginUnlock(state);
    expect(state.busy).toBe(true);
    state = unlockFailed(state, wrongPasswordMessage());
    expect(state).toEqual({ pending, error: wrongPasswordMessage(), busy: false });
    state = beginUnlock(state);
    expect(state.error).toBeNull();
    expect(state.pending).toBe(pending);
  });

  it('drops the pending bytes on cancel or success', () => {
    expect(clearPrompt()).toBe(INITIAL_PASSWORD_PROMPT);
    expect(clearPrompt().pending).toBeNull();
  });

  it('ignores transitions when nothing is pending', () => {
    expect(beginUnlock(INITIAL_PASSWORD_PROMPT)).toBe(INITIAL_PASSWORD_PROMPT);
    expect(unlockFailed(INITIAL_PASSWORD_PROMPT, 'x')).toBe(INITIAL_PASSWORD_PROMPT);
  });

  it('classifies unlock failures', () => {
    expect(unlockErrorMessage('ENCRYPTED_DOCUMENT', 'a.docx')).toBe(wrongPasswordMessage());
    expect(unlockErrorMessage(null, 'a.docx')).toBe(wrongPasswordMessage());
    expect(unlockErrorMessage('INVALID_ZIP', 'a.docx')).toContain('could not be opened');
  });
});
