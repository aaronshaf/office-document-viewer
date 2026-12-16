import { useEffect, type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction } from 'react';
import type { DocumentIntegrityReport } from '@office-document-viewer/core';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';
import type { SelectionStats } from './viewerHelpers';

export interface ViewerMobileHeaderProps {
  readonly title: string;
  readonly workspaceScrolled: boolean;
  readonly integrity: DocumentIntegrityReport;
  readonly integrityLabel: string;
  readonly selectionStats: SelectionStats | null;
  readonly outlineOpen: boolean;
  readonly inspectorOpen: boolean;
  readonly mobileFindOpen: boolean;
  readonly mobileMenuOpen: boolean;
  readonly findQuery: string;
  readonly countLabel: string;
  readonly findMatchCase: boolean;
  readonly findWholeWord: boolean;
  readonly matchCount: number;
  readonly mobileFindToggleRef: RefObject<HTMLButtonElement | null>;
  readonly outlineButtonRef: RefObject<HTMLButtonElement | null>;
  readonly inspectorButtonRef: RefObject<HTMLButtonElement | null>;
  readonly mobileMoreButtonRef: RefObject<HTMLButtonElement | null>;
  readonly findInputRef: RefObject<HTMLInputElement | null>;
  readonly onClose: () => void;
  readonly setMobileFindOpen: Dispatch<SetStateAction<boolean>>;
  readonly setOutlineOpen: Dispatch<SetStateAction<boolean>>;
  readonly toggleInspectorPanel: () => void;
  readonly setMobileMenuOpen: Dispatch<SetStateAction<boolean>>;
  readonly setFindQuery: (query: string) => void;
  readonly handleFindKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  readonly setFindMatchCase: Dispatch<SetStateAction<boolean>>;
  readonly setFindWholeWord: Dispatch<SetStateAction<boolean>>;
  readonly jumpToMatch: (direction: 1 | -1) => void;
}

export function ViewerMobileHeader({
  title,
  workspaceScrolled,
  integrity,
  integrityLabel,
  selectionStats,
  outlineOpen,
  inspectorOpen,
  mobileFindOpen,
  mobileMenuOpen,
  findQuery,
  countLabel,
  findMatchCase,
  findWholeWord,
  matchCount,
  mobileFindToggleRef,
  outlineButtonRef,
  inspectorButtonRef,
  mobileMoreButtonRef,
  findInputRef,
  onClose,
  setMobileFindOpen,
  setOutlineOpen,
  toggleInspectorPanel,
  setMobileMenuOpen,
  setFindQuery,
  handleFindKeyDown,
  setFindMatchCase,
  setFindWholeWord,
  jumpToMatch,
}: ViewerMobileHeaderProps) {
  const { t } = useTranslation();

  // Auto-focus the mobile find input when the slide-in find bar opens.
  useEffect(() => {
    if (!mobileFindOpen) {
      return undefined;
    }
    const id = requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [findInputRef, mobileFindOpen]);

  return (
    <header
      className={`${styles.toolbar} ${styles.mobileToolbar} no-print`}
      data-scrolled={workspaceScrolled ? 'true' : undefined}
    >
      <div className={styles.mobileAppBar}>
        <button
          type="button"
          className={`${styles.button} ${styles.mobileIconButton}`}
          aria-label={t('viewer.menuItems.openAnother')}
          onClick={onClose}
        >
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path
              d="M12.5 4.5 7 10l5.5 5.5"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>

        <h1 className={styles.mobileToolbarTitle} title={title}>
          {title}
        </h1>

        <div className={styles.mobileToolbarActions}>
          <button
            ref={mobileFindToggleRef}
            type="button"
            className={`${styles.button} ${styles.mobileIconButton}`}
            data-testid="mobile-find-toggle"
            aria-label={t('viewer.find.label')}
            aria-expanded={mobileFindOpen}
            onClick={() => setMobileFindOpen((open) => !open)}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <circle cx="9" cy="9" r="5.5" stroke="currentColor" strokeWidth="1.65" />
              <path
                d="m13.2 13.2 3.5 3.5"
                stroke="currentColor"
                strokeWidth="1.65"
                strokeLinecap="round"
              />
            </svg>
          </button>

          <button
            ref={outlineButtonRef}
            type="button"
            className={`${styles.button} ${styles.mobileIconButton}`}
            aria-label={t('viewer.toolbar.outline')}
            aria-pressed={outlineOpen}
            onClick={() => setOutlineOpen((open) => !open)}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path
                d="M3.5 5.5h13M3.5 10h13M3.5 14.5h9"
                stroke="currentColor"
                strokeWidth="1.65"
                strokeLinecap="round"
              />
            </svg>
          </button>

          <button
            ref={inspectorButtonRef}
            type="button"
            className={`${styles.button} ${styles.mobileIconButton}`}
            data-testid="inspector-trigger"
            aria-label={t('viewer.toolbar.inspector')}
            aria-pressed={inspectorOpen}
            title={t('viewer.toolbar.inspectorTitle', { status: integrityLabel })}
            data-integrity-grade={integrity.grade}
            onClick={toggleInspectorPanel}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <circle cx="10" cy="10" r="7" stroke="currentColor" strokeWidth="1.65" />
              <path
                d="M10 9.2v4.3M10 6.5h.01"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </svg>
            <span className={`${styles.integrityDot} ${styles.mobileIntegrityDot}`} aria-hidden="true" />
          </button>

          <button
            ref={mobileMoreButtonRef}
            type="button"
            className={`${styles.button} ${styles.mobileIconButton}`}
            data-testid="mobile-more-button"
            aria-label={t('viewer.toolbar.moreOptions')}
            aria-expanded={mobileMenuOpen}
            aria-haspopup="dialog"
            onMouseDown={(event) => {
              if (selectionStats !== null) {
                event.preventDefault();
              }
            }}
            onClick={() => setMobileMenuOpen((open) => !open)}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <circle cx="10" cy="4.5" r="1.4" />
              <circle cx="10" cy="10" r="1.4" />
              <circle cx="10" cy="15.5" r="1.4" />
            </svg>
          </button>
        </div>
      </div>

      {mobileFindOpen && (
        <div className={styles.mobileFindOverlay} role="search" aria-label={t('viewer.find.label')}>
          <input
            ref={findInputRef}
            type="search"
            className={styles.mobileFindInput}
            placeholder={t('viewer.find.placeholder')}
            aria-label={t('viewer.find.label')}
            value={findQuery}
            onChange={(event) => setFindQuery(event.currentTarget.value)}
            onKeyDown={handleFindKeyDown}
          />
          <span className={styles.findCount} aria-live="polite">
            {countLabel}
          </span>
          <button
            type="button"
            className={`${styles.button} ${styles.findOptionButton ?? ''}`}
            aria-label={t('viewer.find.matchCase')}
            title={t('viewer.find.matchCase')}
            aria-pressed={findMatchCase}
            onClick={() => setFindMatchCase((on) => !on)}
          >
            Aa
          </button>
          <button
            type="button"
            className={`${styles.button} ${styles.findOptionButton ?? ''}`}
            aria-label={t('viewer.find.wholeWord')}
            title={t('viewer.find.wholeWord')}
            aria-pressed={findWholeWord}
            onClick={() => setFindWholeWord((on) => !on)}
          >
            W
          </button>
          <button
            type="button"
            className={`${styles.button} ${styles.mobileFindNavButton}`}
            aria-label={t('viewer.find.previous')}
            disabled={matchCount === 0}
            onClick={() => jumpToMatch(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className={`${styles.button} ${styles.mobileFindNavButton}`}
            aria-label={t('viewer.find.next')}
            disabled={matchCount === 0}
            onClick={() => jumpToMatch(1)}
          >
            ↓
          </button>
          <button
            type="button"
            className={`${styles.button} ${styles.mobileFindNavButton}`}
            aria-label={t('viewer.find.close')}
            onClick={() => {
              setMobileFindOpen(false);
              requestAnimationFrame(() => {
                mobileFindToggleRef.current?.focus();
              });
            }}
          >
            ×
          </button>
        </div>
      )}
    </header>
  );
}
