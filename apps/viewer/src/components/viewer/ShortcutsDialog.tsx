import {
  useCallback,
  useEffect,
  useId,
  useRef,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type SetStateAction,
  type SyntheticEvent,
} from 'react';
import type { FlowDocumentIR } from '@office-document-viewer/core';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';

export interface ShortcutsDialogProps {
  readonly open: boolean;
  readonly isPresentation: boolean;
  readonly isPdf: boolean;
  readonly flowDoc: FlowDocumentIR | null;
  readonly docHasMarkup: boolean;
  readonly setOpen: Dispatch<SetStateAction<boolean>>;
}

export function ShortcutsDialog({
  open,
  isPresentation,
  isPdf,
  flowDoc,
  docHasMarkup,
  setOpen,
}: ShortcutsDialogProps) {
  const { t } = useTranslation();
  const shortcutsDialogRef = useRef<HTMLDialogElement>(null);
  const shortcutsPreviouslyFocusedRef = useRef<HTMLElement | null>(null);
  const shortcutsDialogTitleId = useId();

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const dialog = shortcutsDialogRef.current;
    if (!dialog) {
      return undefined;
    }

    shortcutsPreviouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    }

    return () => {
      if (dialog.open) {
        dialog.close();
      }
      const previouslyFocused = shortcutsPreviouslyFocusedRef.current;
      requestAnimationFrame(() => {
        if (previouslyFocused?.isConnected) {
          previouslyFocused.focus();
        }
      });
    };
  }, [open]);

  const handleShortcutsDialogClick = useCallback(
    (event: ReactMouseEvent<HTMLDialogElement>) => {
      const dialog = shortcutsDialogRef.current;
      if (!dialog) {
        return;
      }
      if (event.target === dialog) {
        setOpen(false);
        return;
      }
      const rect = dialog.getBoundingClientRect();
      const { clientX, clientY } = event;
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        setOpen(false);
      }
    },
    [setOpen],
  );

  const handleShortcutsDialogCancel = useCallback(
    (event: SyntheticEvent<HTMLDialogElement>) => {
      event.preventDefault();
      setOpen(false);
    },
    [setOpen],
  );

  return (
    <dialog
      ref={shortcutsDialogRef}
      className={styles.shortcutsDialog}
      aria-labelledby={shortcutsDialogTitleId}
      data-testid="shortcuts-dialog"
      onClick={handleShortcutsDialogClick}
      onCancel={handleShortcutsDialogCancel}
    >
      <div className={styles.shortcutsDialogInner}>
        <header className={styles.shortcutsDialogHeader}>
          <h2 id={shortcutsDialogTitleId} className={styles.shortcutsDialogTitle}>
            {t('viewer.menuItems.shortcuts')}
          </h2>
          <button
            type="button"
            className={`${styles.button} ${styles.shortcutsCloseIcon}`}
            aria-label={t('viewer.shortcuts.close')}
            onClick={() => setOpen(false)}
          >
            ×
          </button>
        </header>

        <div className={styles.shortcutsBody}>
          <section className={styles.shortcutsGroup} aria-labelledby="shortcuts-group-view">
            <h3 id="shortcuts-group-view" className={styles.shortcutsGroupHeading}>
              {t('viewer.shortcuts.navigation')}
            </h3>
            <dl className={styles.shortcutsLedger}>
              <div className={styles.shortcutsRow}>
                <dt>{t('viewer.find.label')}</dt>
                <dd>
                  <span className={styles.shortcutsCombo}>
                    <kbd>Ctrl</kbd>
                    <span className={styles.shortcutsSep}>/</span>
                    <kbd>Cmd</kbd>
                    <span className={styles.shortcutsSep}>+</span>
                    <kbd>F</kbd>
                  </span>
                  <span className={styles.shortcutsOr}>{t('viewer.shortcuts.or')}</span>
                  <kbd>/</kbd>
                </dd>
              </div>
              <div className={styles.shortcutsRow} data-testid="shortcut-view-1">
                <dt>{isPresentation ? t('viewer.announce.slidesView') : t('viewer.announce.pagesView')}</dt>
                <dd>
                  <kbd>1</kbd>
                </dd>
              </div>
              {!isPresentation && (
                <div className={styles.shortcutsRow} data-testid="shortcut-view-2">
                  <dt>{t('viewer.announce.readerView')}</dt>
                  <dd>
                    <kbd>2</kbd>
                  </dd>
                </div>
              )}
              <div className={styles.shortcutsRow} data-testid="shortcut-view-3">
                <dt>{t('viewer.announce.structureView')}</dt>
                <dd>
                  <kbd>3</kbd>
                </dd>
              </div>
              {isPresentation && (
                <div className={styles.shortcutsRow}>
                  <dt>{t('viewer.shortcuts.previousNextSlide')}</dt>
                  <dd>
                    <span className={styles.shortcutsCombo}>
                      <kbd>←</kbd>
                      <kbd>→</kbd>
                    </span>
                    <span className={styles.shortcutsOr}>{t('viewer.shortcuts.or')}</span>
                    <span className={styles.shortcutsCombo}>
                      <kbd>PgUp</kbd>
                      <kbd>PgDn</kbd>
                    </span>
                  </dd>
                </div>
              )}
              <div className={styles.shortcutsRow}>
                <dt>{t('viewer.shortcuts.zoomInOut')}</dt>
                <dd>
                  <span className={styles.shortcutsCombo}>
                    <kbd>+</kbd>
                    <kbd>−</kbd>
                  </span>
                </dd>
              </div>
              <div className={styles.shortcutsRow}>
                <dt>{t('viewer.shortcuts.resetZoom')}</dt>
                <dd>
                  <kbd>0</kbd>
                </dd>
              </div>
            </dl>
          </section>

          {!isPresentation && (
            <section className={styles.shortcutsGroup} aria-labelledby="shortcuts-group-reader">
              <h3 id="shortcuts-group-reader" className={styles.shortcutsGroupHeading}>
                {t('viewer.shortcuts.readerNavigation')}
              </h3>
              <dl className={styles.shortcutsLedger}>
                {(
                  [
                    ['H', 'viewer.shortcuts.readerNavHeading'],
                    ['T', 'viewer.shortcuts.readerNavTable'],
                    ['F', 'viewer.shortcuts.readerNavFootnote'],
                    ['G', 'viewer.shortcuts.readerNavFigure'],
                    ['M', 'viewer.shortcuts.readerNavMath'],
                  ] as const
                ).map(([key, labelKey]) => (
                  <div className={styles.shortcutsRow} key={key} data-testid={`shortcut-reader-nav-${key.toLowerCase()}`}>
                    <dt>{t(labelKey)}</dt>
                    <dd>
                      <kbd>{key}</kbd>
                      <span className={styles.shortcutsSep}>/</span>
                      <span className={styles.shortcutsCombo}>
                        <kbd>Shift</kbd>
                        <span className={styles.shortcutsSep}>+</span>
                        <kbd>{key}</kbd>
                      </span>
                    </dd>
                  </div>
                ))}
              </dl>
              <p style={{ margin: '0.5rem 0 0', fontSize: '0.8125rem' }}>{t('viewer.shortcuts.readerNavHint')}</p>
            </section>
          )}

          <section className={styles.shortcutsGroup} aria-labelledby="shortcuts-group-workspace">
            <h3 id="shortcuts-group-workspace" className={styles.shortcutsGroupHeading}>
              {t('viewer.shortcuts.workspace')}
            </h3>
            <dl className={styles.shortcutsLedger}>
              {docHasMarkup && (
                <div className={styles.shortcutsRow} data-testid="shortcut-markup-toggle">
                  <dt>{t('viewer.shortcuts.trackedChanges')}</dt>
                  <dd>
                    <kbd>M</kbd>
                  </dd>
                </div>
              )}
              <div className={styles.shortcutsRow} data-testid="shortcut-read-aloud">
                <dt>{t('viewer.shortcuts.readAloud')}</dt>
                <dd>
                  <kbd>R</kbd>
                </dd>
              </div>
              <div className={styles.shortcutsRow}>
                <dt>{t('viewer.toolbar.inspectorPanel')}</dt>
                <dd>
                  <kbd>I</kbd>
                </dd>
              </div>
              <div className={styles.shortcutsRow}>
                <dt>{t('viewer.menuItems.shortcuts')}</dt>
                <dd>
                  <kbd>?</kbd>
                </dd>
              </div>
              <div className={styles.shortcutsRow}>
                <dt>{t('viewer.shortcuts.closePanel')}</dt>
                <dd>
                  <kbd>Esc</kbd>
                </dd>
              </div>
            </dl>
            {(flowDoc !== null || isPdf) && (
              <p
                style={{ margin: '0.5rem 0 0', fontSize: '0.8125rem' }}
                data-testid="shortcuts-m-key-note"
              >
                {t('viewer.shortcuts.mKeyNote')}
              </p>
            )}
          </section>
        </div>

        <footer className={styles.shortcutsDialogFooter}>
          <button
            type="button"
            className={`${styles.button} ${styles.shortcutsDoneButton}`}
            onClick={() => setOpen(false)}
          >
            {t('viewer.common.done')}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
