import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';
import { trapFocusKeyDown } from '../../lib/a11y';
import {
  ANNOTATION_COLORS,
  type AnnotationColor,
  type ReaderAnnotation,
} from '../../lib/annotations';
import {
  ANNOTATION_COLOR_KEYS,
  ANNOTATION_POPOVER_MAX_HEIGHT_PX,
  POPOVER_MAX_HEIGHT_PX,
  XREF_PREVIEW_MAX_HEIGHT_PX,
  type AnnotationPopover,
  type MathPopover,
  type NotePopover,
  type XrefPreview,
} from './viewerHelpers';

export interface StagePopoversProps {
  readonly xrefPreview: XrefPreview | null;
  readonly xrefPreviewRef: RefObject<HTMLDivElement | null>;
  readonly notePopover: NotePopover | null;
  readonly noteCopyState: 'idle' | 'copied';
  readonly popoverRef: RefObject<HTMLDivElement | null>;
  readonly closeNotePopover: (restoreFocus: boolean) => void;
  readonly stepNotePopover: (direction: 'prev' | 'next') => void;
  readonly copyNotePopoverText: () => void;
  readonly jumpToNote: (noteId: string) => void;
  readonly annPopover: AnnotationPopover | null;
  readonly activeAnnotation: ReaderAnnotation | null;
  readonly annPopNote: string;
  readonly annPopCopyState: 'idle' | 'copied';
  readonly annPopoverRef: RefObject<HTMLDivElement | null>;
  readonly setAnnPopNote: Dispatch<SetStateAction<string>>;
  readonly closeAnnotationPopover: (restoreFocus: boolean, saveDraft?: boolean) => void;
  readonly recolorActiveAnnotation: (color: AnnotationColor) => void;
  readonly saveActiveAnnotationNote: () => void;
  readonly copyActiveAnnotationQuote: () => void;
  readonly deleteActiveAnnotation: () => void;
  readonly mathPopover: MathPopover | null;
  readonly mathCopyStatus: string;
  readonly mathPopoverRef: RefObject<HTMLDivElement | null>;
  readonly closeMathPopover: (restoreFocus: boolean) => void;
  readonly copyMathAction: (kind: 'mathml' | 'latex' | 'text' | 'link') => void;
}

export function StagePopovers({
  xrefPreview,
  xrefPreviewRef,
  notePopover,
  noteCopyState,
  popoverRef,
  closeNotePopover,
  stepNotePopover,
  copyNotePopoverText,
  jumpToNote,
  annPopover,
  activeAnnotation,
  annPopNote,
  annPopCopyState,
  annPopoverRef,
  setAnnPopNote,
  closeAnnotationPopover,
  recolorActiveAnnotation,
  saveActiveAnnotationNote,
  copyActiveAnnotationQuote,
  deleteActiveAnnotation,
  mathPopover,
  mathCopyStatus,
  mathPopoverRef,
  closeMathPopover,
  copyMathAction,
}: StagePopoversProps) {
  const { t } = useTranslation();

  return (
    <>
      {xrefPreview !== null && (
        <div
          ref={xrefPreviewRef}
          className={`${styles.xrefPreview} no-print`}
          role="tooltip"
          data-testid="xref-preview"
          style={{
            top: xrefPreview.top,
            left: xrefPreview.left,
            width: xrefPreview.width,
            maxHeight: XREF_PREVIEW_MAX_HEIGHT_PX,
          }}
        >
          <span className={styles.xrefPreviewLabel}>{xrefPreview.label}</span>
          <p className={styles.xrefPreviewSnippet}>{xrefPreview.snippet}</p>
        </div>
      )}

      {notePopover !== null && (
        <div
          ref={popoverRef}
          className={`${styles.notePopover} no-print`}
          role="dialog"
          aria-label={t('viewer.xref.preview')}
          data-testid="footnote-popover"
          tabIndex={-1}
          onKeyDown={(event) => trapFocusKeyDown(popoverRef.current, event)}
          style={{
            top: notePopover.top,
            left: notePopover.left,
            width: notePopover.width,
            maxHeight: POPOVER_MAX_HEIGHT_PX,
          }}
        >
          <div className={styles.notePopoverHeader}>
            <h2 className={styles.notePopoverTitle}>{notePopover.title}</h2>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={t('viewer.notes.close')}
              onClick={() => closeNotePopover(true)}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="m4 4 8 8M12 4l-8 8"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
          <div className={styles.notePopoverBody}>
            {notePopover.html !== '' ? (
              <div
                className={styles.notePopoverRich}
                dangerouslySetInnerHTML={{ __html: notePopover.html }}
              />
            ) : (
              <p>{notePopover.text}</p>
            )}
          </div>
          <div className={styles.notePopoverFooter}>
            {(notePopover.prevNoteId !== null || notePopover.nextNoteId !== null) && (
              <div className={styles.notePopoverFooterNav}>
                <button
                  type="button"
                  className={`${styles.button} ${styles.buttonSecondary} ${styles.notePopoverNavButton}`}
                  aria-label={t('viewer.notes.previous')}
                  disabled={notePopover.prevNoteId === null}
                  onClick={() => stepNotePopover('prev')}
                >
                  ‹ Previous
                </button>
                <button
                  type="button"
                  className={`${styles.button} ${styles.buttonSecondary} ${styles.notePopoverNavButton}`}
                  aria-label={t('viewer.notes.next')}
                  disabled={notePopover.nextNoteId === null}
                  onClick={() => stepNotePopover('next')}
                >
                  Next ›
                </button>
              </div>
            )}
            <div className={styles.notePopoverFooterActions}>
              <button
                type="button"
                className={`${styles.button} ${styles.buttonSecondary}`}
                aria-label={t('viewer.notes.copy')}
                onClick={() => copyNotePopoverText()}
              >
                {noteCopyState === 'copied' ? t('viewer.common.copied') : t('viewer.common.copy')}
              </button>
              <button
                type="button"
                className={styles.button}
                onClick={() => jumpToNote(notePopover.noteId)}
              >
                {t('viewer.notes.jumpToNote')}
              </button>
            </div>
          </div>
        </div>
      )}

      {annPopover !== null && activeAnnotation !== null && (
        <div
          ref={annPopoverRef}
          className={`${styles.notePopover} ${styles.annPopover} no-print`}
          role="dialog"
          aria-label={activeAnnotation.note !== '' ? t('viewer.comments.note') : t('viewer.comments.highlight')}
          data-testid="annotation-popover"
          tabIndex={-1}
          onKeyDown={(event) => trapFocusKeyDown(annPopoverRef.current, event)}
          style={{
            top: annPopover.top,
            left: annPopover.left,
            width: annPopover.width,
            maxHeight: ANNOTATION_POPOVER_MAX_HEIGHT_PX,
          }}
        >
          <div className={styles.notePopoverHeader}>
            <h2 className={styles.annPopoverTitle}>
              <span
                className={styles.annColorDot}
                data-annotation-color={activeAnnotation.color}
                aria-hidden="true"
              />
              {activeAnnotation.note !== '' ? t('viewer.comments.note') : t('viewer.comments.highlight')}
              {activeAnnotation.reaction !== undefined && (
                <span className={styles.annReactionBadge} aria-label={`Reaction ${activeAnnotation.reaction}`}>
                  {activeAnnotation.reaction}
                </span>
              )}
            </h2>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={t('viewer.comments.closeHighlight')}
              onClick={() => closeAnnotationPopover(true)}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <div className={styles.annPopoverBody}>
            <blockquote className={styles.annPopoverQuote} data-testid="annotation-popover-quote">
              {activeAnnotation.quote}
            </blockquote>
            <textarea
              className={styles.annPopoverTextarea}
              aria-label={t('viewer.comments.highlightNote')}
              placeholder={t('viewer.comments.commentOrNote')}
              rows={2}
              value={annPopNote}
              onChange={(event) => setAnnPopNote(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  saveActiveAnnotationNote();
                }
              }}
            />
          </div>
          <div className={styles.annPopoverFooter}>
            <div className={styles.annSwatches} role="group" aria-label={t('viewer.annotations.highlightColor')}>
              {ANNOTATION_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={styles.annSwatch}
                  data-annotation-color={c.id}
                  aria-label={t(ANNOTATION_COLOR_KEYS[c.id])}
                  aria-pressed={activeAnnotation.color === c.id}
                  onClick={() => recolorActiveAnnotation(c.id)}
                />
              ))}
            </div>
            <div className={styles.annFormActions}>
              <button
                type="button"
                className={styles.annActionButton}
                aria-label={t('viewer.comments.copyHighlighted')}
                onClick={copyActiveAnnotationQuote}
              >
                {annPopCopyState === 'copied' ? t('viewer.common.copied') : t('viewer.common.copy')}
              </button>
              <button
                type="button"
                className={`${styles.annActionButton} ${styles.annDeleteButton}`}
                aria-label={t('viewer.comments.deleteHighlight')}
                onClick={deleteActiveAnnotation}
              >
                {t('viewer.common.delete')}
              </button>
              {annPopNote.trim() !== activeAnnotation.note ? (
                <button
                  type="button"
                  className={`${styles.annActionButton} ${styles.annPrimaryButton}`}
                  aria-label={t('viewer.comments.saveNote')}
                  onClick={saveActiveAnnotationNote}
                >
                  {t('viewer.common.save')}
                </button>
              ) : (
                <button
                  type="button"
                  className={`${styles.annActionButton} ${styles.annCancelButton}`}
                  onClick={() => closeAnnotationPopover(true)}
                >
                  {t('viewer.common.done')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {mathPopover !== null && (
        <div
          ref={mathPopoverRef}
          className={`${styles.notePopover} no-print`}
          role="dialog"
          aria-label={t('viewer.math.actions')}
          data-testid="math-copy-popover"
          tabIndex={-1}
          onKeyDown={(event) => trapFocusKeyDown(mathPopoverRef.current, event)}
          style={{
            top: mathPopover.top,
            left: mathPopover.left,
            width: mathPopover.width,
          }}
        >
          <div className={styles.notePopoverHeader}>
            <h2 className={styles.notePopoverTitle}>{mathPopover.title}</h2>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={t('viewer.common.close')}
              onClick={() => closeMathPopover(true)}
            >
              ×
            </button>
          </div>
          <div className={styles.mathPopoverActions}>
            <button type="button" className={styles.button} onClick={() => copyMathAction('mathml')}>
              {t('viewer.math.copyMathML')}
            </button>
            <button
              type="button"
              className={styles.button}
              data-testid="equation-copy-latex"
              onClick={() => copyMathAction('latex')}
            >
              {t('viewer.math.copyLatex')}
            </button>
            <button type="button" className={styles.button} onClick={() => copyMathAction('text')}>
              {t('viewer.math.copyPlainText')}
            </button>
            <button type="button" className={styles.button} onClick={() => copyMathAction('link')}>
              {t('viewer.math.copyLink')}
            </button>
          </div>
          <span className={styles.mathPopoverStatus} aria-live="polite">
            {mathCopyStatus}
          </span>
        </div>
      )}
    </>
  );
}
