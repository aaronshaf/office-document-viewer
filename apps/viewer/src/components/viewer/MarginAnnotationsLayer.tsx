import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';
import { QUICK_REACTIONS } from '../../lib/annotations';
import type { MarginNoteItem, MarginReactionPill } from './viewerHelpers';

export interface MarginAnnotationsLayerProps {
  readonly isMobile: boolean;
  readonly marginSelectionPos: { readonly top: number; readonly left: number } | null;
  readonly reactionPickerOpen: boolean;
  readonly addReactionButtonRef: RefObject<HTMLButtonElement | null>;
  readonly reactionPills: readonly MarginReactionPill[];
  readonly marginItems: readonly MarginNoteItem[];
  readonly setReactionPickerOpen: Dispatch<SetStateAction<boolean>>;
  readonly reactToSelection: (emoji: string) => void;
  readonly openAnnotationComposer: () => void;
  readonly activateReactionPill: (pill: MarginReactionPill) => void;
  readonly openMarginAnnotationCard: (id: string, trigger: HTMLElement) => void;
}

export function MarginAnnotationsLayer({
  isMobile,
  marginSelectionPos,
  reactionPickerOpen,
  addReactionButtonRef,
  reactionPills,
  marginItems,
  setReactionPickerOpen,
  reactToSelection,
  openAnnotationComposer,
  activateReactionPill,
  openMarginAnnotationCard,
}: MarginAnnotationsLayerProps) {
  const { t } = useTranslation();
  if (isMobile) {
    return null;
  }

  return (
    <>
      {marginSelectionPos !== null && (
        <div
          className={`${styles.marginSelectionPill} no-print`}
          role="toolbar"
          aria-label={t('viewer.selection.actions')}
          data-testid="margin-selection-pill"
          style={{ top: marginSelectionPos.top, left: marginSelectionPos.left }}
        >
          {reactionPickerOpen ? (
            <div className={styles.marginReactionTray} role="group" aria-label={t('viewer.comments.chooseReaction')}>
              {QUICK_REACTIONS.map((emoji, index) => (
                <button
                  key={emoji}
                  type="button"
                  className={styles.marginReactionOption}
                  aria-label={t('viewer.comments.reactWith', { emoji })}
                  title={t('viewer.comments.reactWith', { emoji })}
                  /* Opening the tray removes the trigger, so keyboard focus moves to the first reaction. */
                  autoFocus={index === 0}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => reactToSelection(emoji)}
                >
                  {emoji}
                </button>
              ))}
            </div>
          ) : (
            <>
              <button
                type="button"
                className={styles.marginIconButton}
                data-testid="margin-add-note"
                aria-label={t('viewer.comments.addNote')}
                title={t('viewer.comments.addNote')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={openAnnotationComposer}
              >
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    d="M4.5 4h11A1.5 1.5 0 0 1 17 5.5v8A1.5 1.5 0 0 1 15.5 15H8l-3.5 3v-3A1.5 1.5 0 0 1 3 13.5v-8A1.5 1.5 0 0 1 4.5 4Z"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M10 6.75v5.5M7.25 9.5h5.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
              <button
                ref={addReactionButtonRef}
                type="button"
                className={styles.marginIconButton}
                data-testid="margin-add-reaction"
                aria-label={t('viewer.comments.addReaction')}
                title={t('viewer.comments.addReaction')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setReactionPickerOpen(true)}
              >
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    d="M11.5 3.65A6.5 6.5 0 1 0 16.35 8.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                  <circle cx="7.75" cy="9" r="0.95" fill="currentColor" />
                  <circle cx="12.25" cy="9" r="0.95" fill="currentColor" />
                  <path
                    d="M7.5 12c.65.95 1.55 1.45 2.5 1.45s1.85-.5 2.5-1.45"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                  <path
                    d="M15.5 2.75v3.5M13.75 4.5h3.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            </>
          )}
        </div>
      )}
      {reactionPills.map((pill) => (
        <button
          key={pill.key}
          type="button"
          className={`${styles.marginReactionPill} no-print`}
          data-testid="margin-reaction-pill"
          data-reaction={pill.emoji}
          aria-label={pill.label}
          title={pill.hasNote ? t('viewer.comments.openCommentTitle') : t('viewer.comments.clickRemoveReaction')}
          style={{ top: pill.top, left: pill.left }}
          onClick={() => activateReactionPill(pill)}
        >
          <span aria-hidden="true" className={styles.marginReactionEmoji}>
            {pill.emoji}
          </span>
          <span aria-hidden="true" className={styles.marginReactionPillCount}>
            {pill.count}
          </span>
        </button>
      ))}
      {marginItems.map((item) => (
        <button
          key={item.id}
          type="button"
          className={`${styles.marginNoteCard} no-print`}
          data-testid="margin-note-card"
          aria-label={t('viewer.comments.noteLabel', { note: item.note })}
          style={{ top: item.top, left: item.left }}
          onClick={(event) => openMarginAnnotationCard(item.id, event.currentTarget)}
        >
          <span className={styles.marginNoteHead}>
            <span
              className={styles.annCardDot}
              data-annotation-color={item.color}
              aria-hidden="true"
            />
            <span className={styles.marginNoteMeta}>{t('viewer.comments.note')}</span>
          </span>
          <span className={styles.marginNoteBody}>{item.note}</span>
        </button>
      ))}
    </>
  );
}
