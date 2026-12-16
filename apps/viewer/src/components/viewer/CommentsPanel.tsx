import type {
  ChangeEvent,
  Dispatch,
  FormEvent,
  KeyboardEvent,
  RefObject,
  SetStateAction,
} from 'react';
import type { CommentEntry } from '@office-document-viewer/core';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';
import {
  ANNOTATION_COLORS,
  type AnnotationColor,
  type ReaderAnnotation,
  type SelectionAnchor,
} from '../../lib/annotations';
import {
  ANNOTATION_COLOR_KEYS,
  commentAvatarInitial,
  commentAvatarTone,
  formatCommentDate,
  truncateNoteLabel,
  type SelectionStats,
} from './viewerHelpers';

export interface CommentsPanelProps {
  readonly totalNotesCount: number;
  readonly showAnnotations: boolean;
  readonly readerAnnotations: readonly ReaderAnnotation[];
  readonly visibleCommentAnnotations: readonly ReaderAnnotation[];
  readonly documentComments: readonly CommentEntry[];
  readonly commentThreads: {
    readonly roots: readonly CommentEntry[];
    readonly replies: ReadonlyMap<string, readonly CommentEntry[]>;
  };
  readonly selectionStats: SelectionStats | null;
  readonly draftAnchor: SelectionAnchor | null;
  readonly draftColor: AnnotationColor;
  readonly draftNote: string;
  readonly editingAnnotationId: string | null;
  readonly editColor: AnnotationColor;
  readonly editNote: string;
  readonly annotationStatus: string;
  readonly composerTextareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly importInputRef: RefObject<HTMLInputElement | null>;
  readonly notesTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly onToggleShowAnnotations: () => void;
  readonly onClose: () => void;
  readonly setDraftColor: Dispatch<SetStateAction<AnnotationColor>>;
  readonly setDraftNote: Dispatch<SetStateAction<string>>;
  readonly saveDraftAnnotation: () => void;
  readonly closeComposer: () => void;
  readonly highlightSelection: (color: AnnotationColor) => void;
  readonly openAnnotationComposer: () => void;
  readonly startEditingAnnotation: (annotation: ReaderAnnotation) => void;
  readonly setEditColor: Dispatch<SetStateAction<AnnotationColor>>;
  readonly setEditNote: Dispatch<SetStateAction<string>>;
  readonly saveEditedAnnotation: () => void;
  readonly setEditingAnnotationId: Dispatch<SetStateAction<string | null>>;
  readonly deleteAnnotation: (id: string) => void;
  readonly jumpToAnnotation: (annotation: ReaderAnnotation) => void;
  readonly jumpToComment: (commentId: string) => void;
  readonly exportAnnotations: () => void;
  readonly exportAnnotationsW3c: () => void;
  readonly copyAnnotationsMarkdown: () => Promise<void>;
  readonly importAnnotations: (event: ChangeEvent<HTMLInputElement>) => Promise<void>;
}

function handleNoteKeyDown(
  event: KeyboardEvent<HTMLTextAreaElement>,
  onSubmit: () => void,
  onCancel: () => void,
): void {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    onSubmit();
  } else if (event.key === 'Escape') {
    // Cancel the draft only; the window-level Escape handler must not also close the Inspector.
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  }
}

export function CommentsPanel({
  totalNotesCount,
  showAnnotations,
  readerAnnotations,
  visibleCommentAnnotations,
  documentComments,
  commentThreads,
  selectionStats,
  draftAnchor,
  draftColor,
  draftNote,
  editingAnnotationId,
  editColor,
  editNote,
  annotationStatus,
  composerTextareaRef,
  importInputRef,
  notesTriggerRef,
  onToggleShowAnnotations,
  onClose,
  setDraftColor,
  setDraftNote,
  saveDraftAnnotation,
  closeComposer,
  highlightSelection,
  openAnnotationComposer,
  startEditingAnnotation,
  setEditColor,
  setEditNote,
  saveEditedAnnotation,
  setEditingAnnotationId,
  deleteAnnotation,
  jumpToAnnotation,
  jumpToComment,
  exportAnnotations,
  exportAnnotationsW3c,
  copyAnnotationsMarkdown,
  importAnnotations,
}: CommentsPanelProps) {
  const { t } = useTranslation();

  function renderColorChoice(
    groupName: string,
    value: AnnotationColor,
    onChange: (color: AnnotationColor) => void,
  ) {
    return (
      <div className={styles.annColorChoice} role="radiogroup" aria-label={t('viewer.annotations.highlightColor')}>
        {ANNOTATION_COLORS.map((c) => (
          <label key={c.id} className={styles.annColorOption}>
            <input
              type="radio"
              name={groupName}
              value={c.id}
              checked={value === c.id}
              onChange={() => onChange(c.id)}
              className={styles.annColorInput}
            />
            <span className={styles.annColorDot} data-annotation-color={c.id} aria-hidden="true" />
            <span className={styles.annColorLabel}>{t(ANNOTATION_COLOR_KEYS[c.id])}</span>
          </label>
        ))}
      </div>
    );
  }

  function renderCommentThread(entry: CommentEntry, depth: number, seen: Set<string>) {
    seen.add(entry.id);
    const author = entry.author?.trim() || t('viewer.comments.unknownAuthor');
    const excerpt = truncateNoteLabel(entry.text.trim() || t('viewer.comments.emptyText'));
    const dateLabel = formatCommentDate(entry.date);
    const children = (commentThreads.replies.get(entry.id) ?? []).filter((c) => !seen.has(c.id));
    return (
      <li key={entry.id} className={depth > 0 ? styles.commentReply : undefined}>
        <button
          type="button"
          className={`${styles.notesItemButton} ${styles.commentCard}`}
          onClick={() => jumpToComment(entry.id)}
        >
          <span className={styles.commentHead}>
            <span
              className={styles.commentAvatar}
              data-tone={commentAvatarTone(author)}
              aria-hidden="true"
            >
              {commentAvatarInitial(author, entry.initials)}
            </span>
            <span className={styles.commentWho}>
              <span className={styles.notesItemMeta}>
                {depth > 0 ? t('viewer.comments.reply') : t('viewer.comments.comment')} · {author}
                {entry.resolved === true && <span className={styles.resolvedPill}>{t('viewer.comments.resolved')}</span>}
              </span>
              {dateLabel !== null && <span className={styles.commentDate}>{dateLabel}</span>}
            </span>
          </span>
          <span className={styles.commentBody}>{excerpt}</span>
        </button>
        {children.length > 0 && (
          <ul className={`${styles.commentReplies} ${styles.commentList}`}>
            {children.map((child) => renderCommentThread(child, depth + 1, seen))}
          </ul>
        )}
      </li>
    );
  }

  return (
    <aside
      className={`${styles.inspector} ${styles.commentsPanel ?? ''} no-print`}
      aria-label={t('viewer.toolbar.comments')}
      data-testid="comments-panel"
    >
      <div className={styles.panelHeader}>
        <h2 className={styles.panelTitle}>
          {t('viewer.toolbar.comments')}
          {totalNotesCount > 0 && <span className={styles.panelCount}> ({totalNotesCount})</span>}
        </h2>
        <div className={styles.panelActions}>
          <button
            type="button"
            className={styles.panelTextButton}
            data-testid="toggle-annotations-visibility"
            title={
              showAnnotations
                ? t('viewer.comments.hideHighlightsTitle')
                : t('viewer.comments.showHighlightsTitle')
            }
            aria-label={showAnnotations ? t('viewer.comments.hideHighlights') : t('viewer.comments.showHighlights')}
            onClick={onToggleShowAnnotations}
          >
            {showAnnotations ? t('viewer.comments.hide') : t('viewer.comments.show')}
          </button>
          <button
            type="button"
            className={`${styles.button} ${styles.iconButton ?? ''} ${styles.panelCloseButton ?? ''}`}
            aria-label={t('viewer.comments.close')}
            onClick={() => {
              onClose();
              requestAnimationFrame(() => {
                notesTriggerRef.current?.focus();
              });
            }}
          >
            ×
          </button>
        </div>
      </div>
      <div className={styles.notesPanel}>
        {draftAnchor !== null && (
          <form
            className={styles.annComposer}
            data-annotation-color={draftColor}
            data-testid="annotation-composer"
            aria-label={t('viewer.comments.newAnnotation')}
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              saveDraftAnnotation();
            }}
          >
            <blockquote className={styles.annQuote}>
              {`“${truncateNoteLabel(draftAnchor.quote, 140)}”`}
            </blockquote>
            <textarea
              ref={composerTextareaRef}
              className={styles.annTextarea}
              data-testid="annotation-note-input"
              aria-label={t('viewer.comments.annotationNote')}
              placeholder={t('viewer.comments.placeholder')}
              rows={3}
              value={draftNote}
              onChange={(event) => setDraftNote(event.target.value)}
              onKeyDown={(event) => handleNoteKeyDown(event, saveDraftAnnotation, closeComposer)}
            />
            <div className={styles.annFormFooter}>
              {renderColorChoice('annotation-draft-color', draftColor, setDraftColor)}
              <div className={styles.annFormActions}>
                <button
                  type="button"
                  className={`${styles.annActionButton} ${styles.annCancelButton}`}
                  onClick={closeComposer}
                >
                  {t('viewer.common.cancel')}
                </button>
                <button
                  type="submit"
                  className={`${styles.annActionButton} ${styles.annPrimaryButton}`}
                  data-testid="save-annotation"
                >
                  {t('viewer.common.save')}
                </button>
              </div>
            </div>
          </form>
        )}
        {selectionStats !== null && draftAnchor === null && (
          <div className={styles.annActions}>
            <button
              type="button"
              className={styles.annActionButton}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => highlightSelection('amber')}
            >
              {t('viewer.menuItems.highlightSelection')}
            </button>
            <button
              type="button"
              className={styles.annActionButton}
              onMouseDown={(event) => event.preventDefault()}
              onClick={openAnnotationComposer}
            >
              {t('viewer.comments.addNote')}
            </button>
          </div>
        )}
        {totalNotesCount === 0 && draftAnchor === null && (
          <p className={styles.muted} data-testid="comments-empty">
            {t('viewer.comments.empty')}
          </p>
        )}
        {visibleCommentAnnotations.length > 0 && (
          <ul className={styles.annList} data-testid="annotations-list" aria-label={t('viewer.comments.listLabel')}>
            {visibleCommentAnnotations.map((ann) => (
              <li
                key={ann.id}
                className={styles.annItem}
                data-annotation-color={ann.color}
                data-annotation-id={ann.id}
                data-testid="annotation-item"
                tabIndex={-1}
              >
                {editingAnnotationId === ann.id ? (
                  <form
                    className={styles.annEditForm}
                    data-annotation-color={editColor}
                    aria-label={t('viewer.comments.editAnnotation')}
                    onSubmit={(event: FormEvent<HTMLFormElement>) => {
                      event.preventDefault();
                      saveEditedAnnotation();
                    }}
                  >
                    <blockquote className={styles.annQuote}>
                      {`“${truncateNoteLabel(ann.quote, 96)}”`}
                    </blockquote>
                    <textarea
                      className={styles.annTextarea}
                      aria-label={t('viewer.comments.annotationNote')}
                      placeholder={t('viewer.comments.placeholder')}
                      rows={2}
                      value={editNote}
                      // eslint-disable-next-line jsx-a11y/no-autofocus
                      autoFocus
                      onChange={(event) => setEditNote(event.target.value)}
                      onKeyDown={(event) =>
                        handleNoteKeyDown(event, saveEditedAnnotation, () =>
                          setEditingAnnotationId(null),
                        )
                      }
                    />
                    <div className={styles.annFormFooter}>
                      {renderColorChoice(`annotation-edit-color-${ann.id}`, editColor, setEditColor)}
                      <div className={styles.annFormActions}>
                        <button
                          type="button"
                          className={`${styles.annActionButton} ${styles.annCancelButton}`}
                          onClick={() => setEditingAnnotationId(null)}
                        >
                          {t('viewer.common.cancel')}
                        </button>
                        <button
                          type="submit"
                          className={`${styles.annActionButton} ${styles.annPrimaryButton}`}
                        >
                          {t('viewer.common.save')}
                        </button>
                      </div>
                    </div>
                  </form>
                ) : (
                  <>
                    <button
                      type="button"
                      className={styles.annQuoteButton}
                      title={t('viewer.comments.jumpToPassage')}
                      onClick={() => jumpToAnnotation(ann)}
                    >
                      {truncateNoteLabel(ann.quote, 96)}
                    </button>
                    {ann.note !== '' ? (
                      <p className={styles.annNote}>{ann.note}</p>
                    ) : (
                      <p className={styles.annKind}>{t('viewer.comments.highlight')}</p>
                    )}
                    <div className={styles.annCardFooter}>
                      {ann.reaction !== undefined && (
                        <span className={styles.annReactionBadge} aria-label={`Reaction ${ann.reaction}`}>
                          {ann.reaction}
                        </span>
                      )}
                      <div className={styles.annCardActions}>
                        <button
                          type="button"
                          className={styles.annLinkButton}
                          aria-label={t('viewer.comments.editAnnotation')}
                          onClick={() => startEditingAnnotation(ann)}
                        >
                          {t('viewer.common.edit')}
                        </button>
                        <span className={styles.annLinkSep} aria-hidden="true">
                          ·
                        </span>
                        <button
                          type="button"
                          className={`${styles.annLinkButton} ${styles.annDeleteButton}`}
                          aria-label={t('viewer.comments.deleteAnnotation')}
                          onClick={() => deleteAnnotation(ann.id)}
                        >
                          {t('viewer.common.delete')}
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        {documentComments.length > 0 && (
          <section aria-labelledby="sidebar-comments-heading">
            <h3 className={styles.notesGroupTitle} id="sidebar-comments-heading">
              {t('viewer.comments.documentComments')}
            </h3>
            <ul className={`${styles.notesList} ${styles.commentList}`}>
              {documentComments.map((entry) => renderCommentThread(entry, 0, new Set()))}
            </ul>
          </section>
        )}
      </div>
      <footer className={styles.commentsFooter} data-testid="comments-footer">
        {readerAnnotations.length > 0 && (
          <>
            <button
              type="button"
              className={styles.footerLink}
              data-testid="export-annotations"
              title={t('viewer.comments.exportJsonTitle')}
              onClick={exportAnnotations}
            >
              {t('viewer.comments.export')}
            </button>
            <button
              type="button"
              className={styles.footerLink}
              data-testid="export-annotations-w3c-button"
              title={t('viewer.comments.exportW3cTitle')}
              onClick={exportAnnotationsW3c}
            >
              W3C
            </button>
            <button
              type="button"
              className={styles.footerLink}
              data-testid="copy-annotations-md"
              title={t('viewer.comments.exportMarkdownTitle')}
              onClick={() => void copyAnnotationsMarkdown()}
            >
              Markdown
            </button>
          </>
        )}
        <button
          type="button"
          className={styles.footerLink}
          title={t('viewer.comments.importTitle')}
          onClick={() => importInputRef.current?.click()}
        >
          {t('viewer.comments.import')}
        </button>
        <input
          ref={importInputRef}
          type="file"
          hidden
          accept=".json,application/json"
          aria-label={t('viewer.comments.importLabel')}
          data-testid="import-annotations-input"
          onChange={(event) => void importAnnotations(event)}
        />
        {annotationStatus !== '' && (
          <span className={styles.footerStatus} aria-hidden="true">
            {annotationStatus}
          </span>
        )}
      </footer>
    </aside>
  );
}
