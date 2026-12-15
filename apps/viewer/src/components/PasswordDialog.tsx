import { useEffect, useId, useRef, useState, type FormEvent, type SyntheticEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import styles from '../App.module.css';

export interface PasswordDialogProps {
  readonly fileName: string;
  readonly error: string | null;
  readonly busy: boolean;
  readonly onSubmit: (password: string) => void;
  readonly onCancel: () => void;
}

/** Modal prompt for a password-protected document. The password lives only in this component's state. */
export function PasswordDialog({ fileName, error, busy, onSubmit, onCancel }: PasswordDialogProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [password, setPassword] = useState('');
  const titleId = useId();
  const descriptionId = useId();
  const errorId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return undefined;
    }
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    }
    inputRef.current?.focus();
    return () => {
      if (dialog.open) {
        dialog.close();
      }
      requestAnimationFrame(() => {
        if (previouslyFocused?.isConnected) {
          previouslyFocused.focus();
        }
      });
    };
  }, []);

  // After a failed attempt, clear the field and put the cursor back for a retry.
  useEffect(() => {
    if (error !== null) {
      setPassword('');
      inputRef.current?.focus();
    }
  }, [error]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || password === '') {
      return;
    }
    onSubmit(password);
  };

  const handleCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    onCancel();
  };

  return (
    <dialog
      ref={dialogRef}
      className={styles.passwordDialog}
      data-testid="password-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={handleCancel}
    >
      <form className={styles.passwordDialogInner} onSubmit={submit}>
        <h2 id={titleId} className={styles.passwordDialogTitle}>
          {t('password.title')}
        </h2>
        <p id={descriptionId} className={styles.passwordDialogText}>
          <Trans
            i18nKey="password.description"
            values={{ fileName }}
            components={{ strong: <strong /> }}
          />
        </p>
        <label className={styles.passwordLabel}>
          <span>{t('password.label')}</span>
          <input
            ref={inputRef}
            className={styles.passwordInput}
            data-testid="password-input"
            type="password"
            autoComplete="off"
            autoFocus
            value={password}
            disabled={busy}
            aria-invalid={error !== null}
            aria-describedby={error !== null ? errorId : undefined}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        {error !== null && (
          <p id={errorId} role="alert" className={styles.passwordError} data-testid="password-error">
            {error}
          </p>
        )}
        <div className={styles.passwordActions}>
          <button type="button" className={styles.button} data-testid="password-cancel" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            className={`${styles.button} ${styles.passwordSubmit}`}
            data-testid="password-submit"
            disabled={busy || password === ''}
          >
            {busy ? t('password.unlocking') : t('password.unlock')}
          </button>
        </div>
      </form>
    </dialog>
  );
}
