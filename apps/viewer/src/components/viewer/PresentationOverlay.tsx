import type {
  Dispatch,
  KeyboardEvent,
  MouseEvent as ReactMouseEvent,
  RefObject,
  SetStateAction,
  TouchEvent as ReactTouchEvent,
} from 'react';
import type { PresentationIR, SlideNode } from '@office-document-viewer/core';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';
import { trapFocusKeyDown } from '../../lib/a11y';
import type { buildStepGroups } from '../../lib/playback';

export interface PresentationOverlayProps {
  readonly doc: PresentationIR;
  readonly sequence: readonly number[];
  readonly sequencePos: number;
  readonly buildStep: number;
  readonly activeBuildGroups: ReturnType<typeof buildStepGroups>;
  readonly presentationNotesOpen: boolean;
  readonly activeSlideHasSpeakerNotes: boolean;
  readonly activeSlideSpeakerNotesText: string;
  readonly nextSlideInSequence: SlideNode | undefined;
  readonly presentationOverlayRef: RefObject<HTMLDivElement | null>;
  readonly presentationHostRef: RefObject<HTMLDivElement | null>;
  readonly handlePresentationTouchStart: (event: ReactTouchEvent<HTMLElement>) => void;
  readonly handlePresentationTouchEnd: (event: ReactTouchEvent<HTMLElement>, stepsEnabled: boolean) => void;
  readonly handleSlideJump: (event: ReactMouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => void;
  readonly stepPlayback: (direction: 1 | -1, stepsEnabled: boolean) => void;
  readonly setPresentationNotesOpen: Dispatch<SetStateAction<boolean>>;
  readonly exitPresentation: () => void;
}

export function PresentationOverlay({
  doc,
  sequence,
  sequencePos,
  buildStep,
  activeBuildGroups,
  presentationNotesOpen,
  activeSlideHasSpeakerNotes,
  activeSlideSpeakerNotesText,
  nextSlideInSequence,
  presentationOverlayRef,
  presentationHostRef,
  handlePresentationTouchStart,
  handlePresentationTouchEnd,
  handleSlideJump,
  stepPlayback,
  setPresentationNotesOpen,
  exitPresentation,
}: PresentationOverlayProps) {
  const { t } = useTranslation();

  return (
    <div
      ref={presentationOverlayRef}
      className={`${styles.presentationOverlay} no-print`}
      role="dialog"
      aria-modal="true"
      aria-label={t('viewer.present.mode')}
      data-testid="presentation-overlay"
      tabIndex={-1}
      onKeyDown={(event) => trapFocusKeyDown(presentationOverlayRef.current, event)}
      onTouchStart={handlePresentationTouchStart}
      onTouchEnd={(event) => handlePresentationTouchEnd(event, true)}
    >
      <div className={styles.presentationSlideRegion}>
        <div
          ref={presentationHostRef}
          className={styles.presentationSlideHost}
          onClick={handleSlideJump}
          onKeyDown={handleSlideJump}
        />
      </div>
      {presentationNotesOpen && (
        <aside
          className={styles.presentationNotesDrawer}
          aria-label={t('viewer.present.speakerNotes')}
          data-testid="presenter-notes-panel"
        >
          <h2 className={styles.presentationNotesTitle}>{t('viewer.present.speakerNotes')}</h2>
          <p>{activeSlideHasSpeakerNotes ? activeSlideSpeakerNotesText : t('viewer.present.noNotes')}</p>
          <p className={styles.presentationNextPreview} data-testid="presenter-next-slide">
            <span>{t('viewer.present.nextLabel')}</span>
            {nextSlideInSequence === undefined
              ? t('viewer.present.endOfShow')
              : nextSlideInSequence.title ?? t('viewer.outline.slideNumber', { n: (sequence[sequencePos + 1] ?? 0) + 1 })}
          </p>
        </aside>
      )}
      <div className={styles.presentationBar} role="toolbar" aria-label={t('viewer.present.controls')}>
        <button
          type="button"
          className={styles.button}
          disabled={!(doc.showSettings?.loop === true && sequence.length > 1) && sequencePos <= 0 && buildStep <= 0}
          onClick={() => stepPlayback(-1, true)}
        >
          {t('viewer.present.previous')}
        </button>
        <span className={styles.slideCounter} aria-live="polite">
          {t('viewer.present.slideOf', { current: sequencePos + 1, total: sequence.length })}
        </span>
        {activeBuildGroups.length > 0 && (
          <span className={styles.stepBadge} data-testid="build-step-badge">
            {t('viewer.present.step', { current: buildStep, total: activeBuildGroups.length })}
          </span>
        )}
        <button
          type="button"
          className={styles.button}
          disabled={
            !(doc.showSettings?.loop === true && sequence.length > 1) &&
            sequencePos >= sequence.length - 1 &&
            buildStep >= activeBuildGroups.length
          }
          onClick={() => stepPlayback(1, true)}
        >
          {t('viewer.present.next')}
        </button>
        <button
          type="button"
          className={styles.button}
          data-testid="presenter-notes-toggle"
          aria-pressed={presentationNotesOpen}
          onClick={() => setPresentationNotesOpen((open) => !open)}
        >
          {t('viewer.present.notes')}
        </button>
        <button type="button" className={styles.button} onClick={() => exitPresentation()}>
          {t('viewer.present.exit')}
        </button>
      </div>
    </div>
  );
}
