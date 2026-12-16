import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type RefObject,
} from 'react';
import type { OfficeDocumentIR, RevisionViewMode } from '@office-document-viewer/core';
import type { RenderMode, RenderOptions } from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import { preferredScrollBehavior } from '../lib/a11y';
import {
  annotationRectsAtPoint,
  captureSelectionAnchor,
  clearAnnotationHighlights,
  createAnnotationId,
  findAnnotationAtPoint,
  formatAnnotationsMarkdown,
  loadAnnotations,
  mergeAnnotations,
  paintAnnotationHighlights,
  parseAnnotationsJson,
  resolveAnnotationRange,
  saveAnnotations,
  serializeAnnotationsJson,
  type AnnotationColor,
  type ReaderAnnotation,
  type SelectionAnchor,
} from '../lib/annotations';
import {
  exportAnnotationsAsMarkdown,
  exportAnnotationsAsW3cJson,
  looksLikeW3cAnnotations,
  parseW3cAnnotations,
} from '../lib/annotationsExport';
import {
  annotationFileBase,
  copyTextToClipboard,
  downloadTextFile,
} from '../lib/browserIO';
import {
  ANNOTATION_COLOR_KEYS,
  ANNOTATION_POPOVER_MAX_HEIGHT_PX,
  ANNOTATION_POPOVER_WIDTH_PX,
  ANNOTATION_STATUS_MS,
  EMPTY_ANNOTATIONS,
  MARGIN_PILL_GAP_PX,
  MARGIN_PILL_GROUP_PX,
  MARGIN_PILL_HEIGHT_PX,
  MARGIN_PILL_MIN_GUTTER_PX,
  NOTE_COPY_FEEDBACK_MS,
  PAGE_SURFACE_SELECTOR,
  flashJumpTarget,
  isMobileViewport,
  isReactionOnlyAnnotation,
  placePopover,
  truncateNoteLabel,
  type AnnotationPopover,
  type MarginNoteItem,
  type MarginReactionPill,
} from '../components/viewer/viewerHelpers';

export interface UseViewerAnnotationsOptions {
  readonly doc: OfficeDocumentIR;
  readonly docKey: string;
  readonly title: string;
  readonly mode: RenderMode;
  readonly zoom: number;
  readonly revisionMode: RevisionViewMode;
  readonly renderTheme: NonNullable<RenderOptions['theme']>;
  readonly dyslexiaMode: boolean;
  readonly isMobile: boolean;
  readonly outlineOpen: boolean;
  readonly setOutlineOpen: (open: boolean) => void;
  readonly commentsOpen: boolean;
  readonly inspectorOpen: boolean;
  readonly openNotesPanel: () => void;
  readonly selectionAnchorRef: { current: SelectionAnchor | null };
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly workspaceRef: RefObject<HTMLElement | null>;
  readonly notesTriggerRef: RefObject<HTMLButtonElement | null>;
}

export function useViewerAnnotations({
  doc,
  docKey,
  title,
  mode,
  zoom,
  revisionMode,
  renderTheme,
  dyslexiaMode,
  isMobile,
  outlineOpen,
  setOutlineOpen,
  commentsOpen,
  inspectorOpen,
  openNotesPanel,
  selectionAnchorRef,
  stageRef,
  workspaceRef,
  notesTriggerRef,
}: UseViewerAnnotationsOptions) {
  const { t } = useTranslation();
  const [showAnnotations, setShowAnnotations] = useState(true);
  const [annotationState, setAnnotationState] = useState(() => ({
    key: docKey,
    items: loadAnnotations(docKey),
  }));
  const readerAnnotations =
    annotationState.key === docKey ? annotationState.items : EMPTY_ANNOTATIONS;
  const readerAnnotationsRef = useRef<readonly ReaderAnnotation[]>(readerAnnotations);
  readerAnnotationsRef.current = readerAnnotations;

  const archivalReaderNotes = useMemo(
    () =>
      readerAnnotations.map((item) => ({
        quote: item.quote,
        note: item.note,
        color: item.color,
      })),
    [readerAnnotations],
  );
  const visibleCommentAnnotations = useMemo(
    () => readerAnnotations.filter((annotation) => !isReactionOnlyAnnotation(annotation)),
    [readerAnnotations],
  );

  const annotationRangesRef = useRef<ReadonlyMap<string, Range>>(new Map());
  const importInputRef = useRef<HTMLInputElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const annotationStatusTimerRef = useRef<number | null>(null);
  const [annotationStatus, setAnnotationStatus] = useState('');
  const [draftAnchor, setDraftAnchor] = useState<SelectionAnchor | null>(null);
  const [draftColor, setDraftColor] = useState<AnnotationColor>('amber');
  const [draftNote, setDraftNote] = useState('');
  const [editingAnnotationId, setEditingAnnotationId] = useState<string | null>(null);
  const [editColor, setEditColor] = useState<AnnotationColor>('amber');
  const [editNote, setEditNote] = useState('');

  const [annPopover, setAnnPopover] = useState<AnnotationPopover | null>(null);
  const [annPopNote, setAnnPopNote] = useState('');
  const [annPopCopyState, setAnnPopCopyState] = useState<'idle' | 'copied'>('idle');
  const annPopoverRef = useRef<HTMLDivElement>(null);
  const annPopAnchorRef = useRef<{ id: string; clientX: number; clientY: number } | null>(null);
  const annPopReturnFocusRef = useRef<HTMLElement | null>(null);
  const annPopNoteRef = useRef('');
  annPopNoteRef.current = annPopNote;

  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const addReactionButtonRef = useRef<HTMLButtonElement>(null);
  const [marginItems, setMarginItems] = useState<readonly MarginNoteItem[]>([]);
  const [reactionPills, setReactionPills] = useState<readonly MarginReactionPill[]>([]);

  const resetAnnotationUiState = useCallback((): void => {
    setReactionPickerOpen(false);
    setMarginItems([]);
    setDraftAnchor(null);
    setDraftNote('');
    setEditingAnnotationId(null);
  }, []);

  // Load the persisted annotations that belong to the current document fingerprint.
  useEffect(() => {
    setAnnotationState((previous) =>
      previous.key === docKey ? previous : { key: docKey, items: loadAnnotations(docKey) },
    );
  }, [docKey]);

  useEffect(() => {
    return () => {
      clearAnnotationHighlights();
      if (annotationStatusTimerRef.current !== null) {
        window.clearTimeout(annotationStatusTimerRef.current);
      }
    };
  }, []);

  // Focus the note textarea whenever a new annotation draft opens.
  useEffect(() => {
    if (draftAnchor !== null) {
      composerTextareaRef.current?.focus();
    }
  }, [draftAnchor]);

  // Re-anchor reader highlights after every (re)mount: they survive Page-Sheet / Paginated / Reflow.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    if (!showAnnotations) {
      clearAnnotationHighlights();
      annotationRangesRef.current = new Map();
      return;
    }
    annotationRangesRef.current = paintAnnotationHighlights(stage, readerAnnotations);
  }, [doc, mode, revisionMode, renderTheme, dyslexiaMode, readerAnnotations, showAnnotations, stageRef]);

  // Position quiet right-margin note cards in workspace scroll coordinates (position: absolute
  // inside .workspace) so they scroll at native compositor frame rate with zero lag.
  useEffect(() => {
    const visible = readerAnnotations.filter((ann) => ann.note.trim() !== '');
    if (isMobile || !showAnnotations || commentsOpen || inspectorOpen || visible.length === 0) {
      setMarginItems([]);
      return undefined;
    }
    const workspace = workspaceRef.current;
    const stage = stageRef.current;
    if (!workspace || !stage) {
      setMarginItems([]);
      return undefined;
    }
    const reposition = () => {
      const wsRect = workspace.getBoundingClientRect();
      const scrollTop = workspace.scrollTop;
      const scrollLeft = workspace.scrollLeft;
      const contentRight = Math.max(workspace.clientWidth, workspace.scrollWidth);
      const next: MarginNoteItem[] = [];
      let lastBottom = -Infinity;
      for (const ann of visible) {
        const range = annotationRangesRef.current.get(ann.id);
        if (range === undefined) continue;
        const rect = range.getBoundingClientRect();
        if (rect.height <= 0) continue;
        const anchorEl =
          range.commonAncestorContainer instanceof Element
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement;
        const pageEl =
          anchorEl?.closest('.odv-page, .odv-pdf-page, .odv-page-sheet') ?? stage;
        const pageRect = pageEl.getBoundingClientRect();
        const rawLeft = pageRect.right - wsRect.left + scrollLeft + 16;
        const gutter = contentRight - rawLeft;
        const hasNote = ann.note.trim() !== '';
        if (hasNote && gutter >= 224) {
          const docTop = rect.top - wsRect.top + scrollTop;
          const top = Math.max(8, Math.max(docTop - 4, lastBottom + 8));
          lastBottom = top + 72;
          next.push({
            id: ann.id,
            color: ann.color,
            note: ann.note.trim(),
            top,
            left: rawLeft,
          });
        }
      }
      setMarginItems(next);
    };
    const raf = requestAnimationFrame(reposition);
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => reposition());
    observer?.observe(workspace);
    if (stage !== workspace) observer?.observe(stage);
    window.addEventListener('resize', reposition, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener('resize', reposition);
    };
  }, [isMobile, showAnnotations, commentsOpen, inspectorOpen, readerAnnotations, zoom, mode, outlineOpen, stageRef, workspaceRef]);

  // Right-margin emoji pills (e.g. "😄 1") sit in workspace scroll coordinates (position: absolute
  // inside .workspace) so scrolling stays 100% locked to the reacted line with zero lag.
  // Identical emoji close together merge into one pill; pills never overlap.
  useEffect(() => {
    const reacted = readerAnnotations.filter(
      (ann) => ann.reaction !== undefined && ann.reaction !== '',
    );
    if (isMobile || !showAnnotations || reacted.length === 0) {
      setReactionPills([]);
      return undefined;
    }
    const workspace = workspaceRef.current;
    const stage = stageRef.current;
    if (!workspace || !stage) {
      setReactionPills([]);
      return undefined;
    }
    const reposition = () => {
      const wsRect = workspace.getBoundingClientRect();
      const scrollTop = workspace.scrollTop;
      const scrollLeft = workspace.scrollLeft;
      const contentWidth = Math.max(workspace.clientWidth, workspace.scrollWidth);
      const points: { readonly ann: ReaderAnnotation; readonly top: number; readonly left: number }[] = [];
      for (const ann of reacted) {
        const range = annotationRangesRef.current.get(ann.id) ?? resolveAnnotationRange(stage, ann);
        if (range === null) continue;
        const rect = range.getBoundingClientRect();
        if (rect.height <= 0) continue;
        const anchorEl =
          range.commonAncestorContainer instanceof Element
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement;
        const pageRect = (anchorEl?.closest(PAGE_SURFACE_SELECTOR) ?? stage).getBoundingClientRect();
        const pageRight = pageRect.right - wsRect.left + scrollLeft;
        // Sit just outside the page; tuck inside its right edge when the margin is too narrow.
        let left = pageRight + 12;
        if (contentWidth - left < MARGIN_PILL_MIN_GUTTER_PX) {
          left = pageRight - MARGIN_PILL_MIN_GUTTER_PX;
        }
        left = Math.max(4, Math.min(left, contentWidth - MARGIN_PILL_MIN_GUTTER_PX));
        points.push({ ann, top: rect.top - wsRect.top + scrollTop, left });
      }
      points.sort((a, b) => a.top - b.top);
      const groups: { emoji: string; anns: ReaderAnnotation[]; top: number; left: number }[] = [];
      for (const point of points) {
        const emoji = point.ann.reaction ?? '';
        const group = groups.find(
          (g) => g.emoji === emoji && Math.abs(g.top - point.top) <= MARGIN_PILL_GROUP_PX,
        );
        if (group !== undefined) {
          group.anns.push(point.ann);
        } else {
          groups.push({ emoji, anns: [point.ann], top: point.top, left: point.left });
        }
      }
      const next: MarginReactionPill[] = [];
      let prevBottom = -Infinity;
      for (const group of groups) {
        const top = Math.max(group.top, prevBottom + MARGIN_PILL_GAP_PX);
        prevBottom = top + MARGIN_PILL_HEIGHT_PX;
        const noteIds = group.anns.filter((ann) => ann.note.trim() !== '').map((ann) => ann.id);
        const hasNote = noteIds.length > 0;
        const quote = truncateNoteLabel(group.anns[0]?.quote ?? '', 48);
        const count = group.anns.length;
        next.push({
          key: group.anns.map((ann) => ann.id).join(','),
          emoji: group.emoji,
          count,
          ids: group.anns.map((ann) => ann.id),
          noteIds,
          hasNote,
          label: t('viewer.reactions.pill', {
            emoji: group.emoji,
            n: count,
            quote,
            action: hasNote ? t('viewer.reactions.openComment') : t('viewer.reactions.clickToRemove'),
          }),
          top,
          left: group.left,
        });
      }
      setReactionPills(next);
    };
    const raf = requestAnimationFrame(reposition);
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => reposition());
    observer?.observe(workspace);
    if (stage !== workspace) observer?.observe(stage);
    window.addEventListener('resize', reposition, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener('resize', reposition);
    };
  }, [isMobile, showAnnotations, readerAnnotations, zoom, mode, doc, commentsOpen, inspectorOpen, outlineOpen, stageRef, t, workspaceRef]);

  const closeAnnotationPopover = useCallback(
    (restoreFocus: boolean, saveDraft = true) => {
      const anchor = annPopAnchorRef.current;
      if (anchor !== null && saveDraft) {
        const current = readerAnnotationsRef.current.find((item) => item.id === anchor.id);
        const draft = annPopNoteRef.current.trim();
        if (current !== undefined && draft !== current.note) {
          const now = new Date().toISOString();
          const sorted = readerAnnotationsRef.current
            .map((item) => (item.id === anchor.id ? { ...item, note: draft, updatedAt: now } : item))
            .sort((a, b) => a.startOffset - b.startOffset);
          readerAnnotationsRef.current = sorted;
          setAnnotationState({ key: docKey, items: sorted });
          saveAnnotations(docKey, sorted);
        }
      }
      annPopAnchorRef.current = null;
      setAnnPopover(null);
      setAnnPopCopyState('idle');
      const returnTo = annPopReturnFocusRef.current;
      annPopReturnFocusRef.current = null;
      if (restoreFocus && returnTo?.isConnected) {
        returnTo.focus({ preventScroll: true });
      }
    },
    [docKey],
  );

  /** Anchor rect for the clicked line box of a highlight, so the card sits next to what was tapped. */
  const annotationAnchorRect = useCallback((): DOMRect | null => {
    const anchor = annPopAnchorRef.current;
    if (anchor === null) {
      return null;
    }
    const range = annotationRangesRef.current.get(anchor.id);
    if (range === undefined) {
      return null;
    }
    const lines = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
    const hit = annotationRectsAtPoint(range, anchor.clientX, anchor.clientY, 4)[0];
    return hit ?? lines[0] ?? range.getBoundingClientRect();
  }, []);

  // Tapping or clicking a painted highlight (no DOM element of its own) opens its card.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || (doc.kind !== 'flow' && doc.kind !== 'pdf')) {
      return undefined;
    }
    const onClick = (event: globalThis.MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      if (
        target.closest(
          'a, button, input, textarea, select, summary, [role="button"], .odv-fnref, .odv-math, math, [data-slide-jump]',
        ) !== null
      ) {
        return;
      }
      if (window.getSelection()?.isCollapsed === false) {
        return;
      }
      const id = findAnnotationAtPoint(event.clientX, event.clientY, annotationRangesRef.current);
      if (id === null) {
        return;
      }
      const annotation = readerAnnotationsRef.current.find((item) => item.id === id);
      if (annotation === undefined) {
        return;
      }
      if (annPopAnchorRef.current?.id === id) {
        return;
      }
      if (annPopAnchorRef.current !== null) {
        closeAnnotationPopover(false);
      }
      annPopAnchorRef.current = { id, clientX: event.clientX, clientY: event.clientY };
      const active = document.activeElement;
      annPopReturnFocusRef.current =
        active instanceof HTMLElement && active !== document.body ? active : workspaceRef.current;
      const rect = annotationAnchorRect();
      const bounds =
        workspaceRef.current?.getBoundingClientRect() ??
        new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      const placed =
        rect === null
          ? { top: 80, left: 16, width: ANNOTATION_POPOVER_WIDTH_PX }
          : placePopover(
              { getBoundingClientRect: () => rect },
              bounds,
              ANNOTATION_POPOVER_MAX_HEIGHT_PX,
              ANNOTATION_POPOVER_WIDTH_PX,
            );
      setAnnPopNote(annotation.note);
      setAnnPopCopyState('idle');
      setAnnPopover({ id, ...placed });
    };
    stage.addEventListener('click', onClick);
    return () => {
      stage.removeEventListener('click', onClick);
    };
  }, [doc, closeAnnotationPopover, annotationAnchorRect, stageRef, workspaceRef]);

  const annPopoverOpen = annPopover !== null;
  useEffect(() => {
    if (!annPopoverOpen) {
      return undefined;
    }
    annPopoverRef.current?.focus({ preventScroll: true });
    const reposition = () => {
      const rect = annotationAnchorRect();
      const workspace = workspaceRef.current;
      if (rect === null || !workspace) {
        return;
      }
      const placed = placePopover(
        { getBoundingClientRect: () => rect },
        workspace.getBoundingClientRect(),
        ANNOTATION_POPOVER_MAX_HEIGHT_PX,
        ANNOTATION_POPOVER_WIDTH_PX,
      );
      setAnnPopover((current) => (current === null ? current : { ...current, ...placed }));
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (annPopoverRef.current?.contains(target)) {
        return;
      }
      // Tapping another highlight swaps cards through the stage click handler.
      closeAnnotationPopover(false);
    };
    const workspace = workspaceRef.current;
    workspace?.addEventListener('scroll', reposition, { passive: true });
    window.addEventListener('resize', reposition);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      workspace?.removeEventListener('scroll', reposition);
      window.removeEventListener('resize', reposition);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [annPopoverOpen, closeAnnotationPopover, annotationAnchorRect, workspaceRef]);

  // The card disappears if its highlight is deleted elsewhere (sidebar, import, other tab).
  useEffect(() => {
    if (annPopover !== null && !readerAnnotations.some((item) => item.id === annPopover.id)) {
      annPopAnchorRef.current = null;
      setAnnPopover(null);
    }
  }, [annPopover, readerAnnotations]);

  const announceAnnotation = useCallback((message: string): void => {
    setAnnotationStatus(message);
    if (annotationStatusTimerRef.current !== null) {
      window.clearTimeout(annotationStatusTimerRef.current);
    }
    annotationStatusTimerRef.current = window.setTimeout(() => {
      annotationStatusTimerRef.current = null;
      setAnnotationStatus('');
    }, ANNOTATION_STATUS_MS);
  }, []);

  const commitAnnotations = useCallback(
    (next: readonly ReaderAnnotation[]): void => {
      const sorted = [...next].sort((a, b) => a.startOffset - b.startOffset);
      readerAnnotationsRef.current = sorted;
      setAnnotationState({ key: docKey, items: sorted });
      saveAnnotations(docKey, sorted);
    },
    [docKey],
  );

  const buildAnnotation = (
    anchor: SelectionAnchor,
    color: AnnotationColor,
    note: string,
    reaction?: string,
  ): ReaderAnnotation => {
    const now = new Date().toISOString();
    return {
      id: createAnnotationId(),
      color,
      ...anchor,
      note,
      ...(reaction !== undefined ? { reaction } : {}),
      createdAt: now,
      updatedAt: now,
    };
  };

  const activeAnnotation =
    annPopover === null ? null : (readerAnnotations.find((item) => item.id === annPopover.id) ?? null);

  const recolorActiveAnnotation = (color: AnnotationColor): void => {
    if (activeAnnotation === null || activeAnnotation.color === color) {
      return;
    }
    const now = new Date().toISOString();
    commitAnnotations(
      readerAnnotationsRef.current.map((item) =>
        item.id === activeAnnotation.id ? { ...item, color, updatedAt: now } : item,
      ),
    );
    announceAnnotation(t('viewer.announce.highlightColor', { color: t(ANNOTATION_COLOR_KEYS[color]) }));
  };

  const saveActiveAnnotationNote = (): void => {
    if (activeAnnotation === null) {
      return;
    }
    const draft = annPopNote.trim();
    if (draft === activeAnnotation.note) {
      return;
    }
    const now = new Date().toISOString();
    commitAnnotations(
      readerAnnotationsRef.current.map((item) =>
        item.id === activeAnnotation.id ? { ...item, note: draft, updatedAt: now } : item,
      ),
    );
    announceAnnotation(t('viewer.announce.savedNote'));
  };

  const deleteAnnotation = (id: string): void => {
    commitAnnotations(readerAnnotationsRef.current.filter((item) => item.id !== id));
    if (editingAnnotationId === id) {
      setEditingAnnotationId(null);
    }
    announceAnnotation(t('viewer.announce.deletedAnnotation'));
  };

  const deleteActiveAnnotation = (): void => {
    if (activeAnnotation === null) {
      return;
    }
    const id = activeAnnotation.id;
    closeAnnotationPopover(true, false);
    deleteAnnotation(id);
  };

  const copyActiveAnnotationQuote = (): void => {
    if (activeAnnotation === null) {
      return;
    }
    void copyTextToClipboard(activeAnnotation.quote).then((copied) => {
      if (!copied) {
        return;
      }
      setAnnPopCopyState('copied');
      window.setTimeout(() => setAnnPopCopyState('idle'), NOTE_COPY_FEEDBACK_MS);
    });
  };

  const highlightSelection = (color: AnnotationColor): void => {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    const anchor = captureSelectionAnchor(stage, window.getSelection()) ?? selectionAnchorRef.current;
    if (anchor === null) {
      announceAnnotation(t('viewer.announce.couldNotHighlight'));
      return;
    }
    setShowAnnotations(true);
    commitAnnotations([...readerAnnotationsRef.current, buildAnnotation(anchor, color, '')]);
    selectionAnchorRef.current = null;
    setReactionPickerOpen(false);
    window.getSelection()?.removeAllRanges();
    announceAnnotation(t('viewer.announce.highlighted'));
  };

  const reactToSelection = (emoji: string): void => {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    const anchor = captureSelectionAnchor(stage, window.getSelection()) ?? selectionAnchorRef.current;
    if (anchor === null) {
      announceAnnotation(t('viewer.announce.couldNotReact'));
      return;
    }
    setShowAnnotations(true);
    commitAnnotations([...readerAnnotationsRef.current, buildAnnotation(anchor, 'amber', '', emoji)]);
    selectionAnchorRef.current = null;
    setReactionPickerOpen(false);
    window.getSelection()?.removeAllRanges();
    announceAnnotation(t('viewer.announce.addedReaction', { emoji }));
  };

  const openMarginAnnotationCard = (id: string, trigger: HTMLElement): void => {
    const annotation = readerAnnotationsRef.current.find((item) => item.id === id);
    if (annotation === undefined) {
      return;
    }
    if (annPopAnchorRef.current !== null) {
      closeAnnotationPopover(false);
    }
    const triggerRect = trigger.getBoundingClientRect();
    annPopAnchorRef.current = {
      id,
      clientX: triggerRect.left,
      clientY: triggerRect.top + triggerRect.height / 2,
    };
    annPopReturnFocusRef.current = trigger;
    const bounds =
      workspaceRef.current?.getBoundingClientRect() ??
      new DOMRect(0, 0, window.innerWidth, window.innerHeight);
    const placed = placePopover(
      { getBoundingClientRect: () => triggerRect },
      bounds,
      ANNOTATION_POPOVER_MAX_HEIGHT_PX,
      ANNOTATION_POPOVER_WIDTH_PX,
    );
    setAnnPopNote(annotation.note);
    setAnnPopCopyState('idle');
    setAnnPopover({ id, ...placed });
  };

  const openAnnotationComposer = (): void => {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    const anchor = captureSelectionAnchor(stage, window.getSelection()) ?? selectionAnchorRef.current;
    if (anchor === null) {
      announceAnnotation(t('viewer.announce.couldNotAnnotate'));
      return;
    }
    setShowAnnotations(true);
    setDraftAnchor(anchor);
    setDraftColor('amber');
    setDraftNote('');
    setEditingAnnotationId(null);
    openNotesPanel();
    selectionAnchorRef.current = null;
    setReactionPickerOpen(false);
    window.getSelection()?.removeAllRanges();
  };

  const closeComposer = (): void => {
    setDraftAnchor(null);
    setDraftNote('');
    requestAnimationFrame(() => {
      notesTriggerRef.current?.focus();
    });
  };

  const saveDraftAnnotation = (): void => {
    if (draftAnchor === null) {
      return;
    }
    commitAnnotations([
      ...readerAnnotationsRef.current,
      buildAnnotation(draftAnchor, draftColor, draftNote.trim()),
    ]);
    announceAnnotation(t('viewer.announce.savedAnnotation'));
    closeComposer();
  };

  const startEditingAnnotation = (annotation: ReaderAnnotation): void => {
    setDraftAnchor(null);
    setEditingAnnotationId(annotation.id);
    setEditColor(annotation.color);
    setEditNote(annotation.note);
  };

  const saveEditedAnnotation = (): void => {
    const id = editingAnnotationId;
    if (id === null) {
      return;
    }
    const now = new Date().toISOString();
    commitAnnotations(
      readerAnnotationsRef.current.map((item) =>
        item.id === id ? { ...item, color: editColor, note: editNote.trim(), updatedAt: now } : item,
      ),
    );
    setEditingAnnotationId(null);
    announceAnnotation(t('viewer.announce.updatedAnnotation'));
  };

  /** A pill with a written comment opens that comment; a reaction-only pill removes its newest reaction. */
  const activateReactionPill = (pill: MarginReactionPill): void => {
    const commentId = pill.noteIds[0];
    if (commentId !== undefined) {
      openNotesPanel();
      requestAnimationFrame(() => {
        const card = document.querySelector<HTMLElement>(
          `[data-annotation-id="${CSS.escape(commentId)}"]`,
        );
        card?.scrollIntoView({ block: 'nearest', behavior: preferredScrollBehavior() });
        card?.focus({ preventScroll: true });
      });
      return;
    }
    const removeId = pill.ids[pill.ids.length - 1];
    if (removeId === undefined) {
      return;
    }
    commitAnnotations(readerAnnotationsRef.current.filter((item) => item.id !== removeId));
    announceAnnotation(t('viewer.announce.removedReaction', { emoji: pill.emoji }));
  };

  const jumpToAnnotation = (annotation: ReaderAnnotation): void => {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    const range =
      annotationRangesRef.current.get(annotation.id) ?? resolveAnnotationRange(stage, annotation);
    const target = range?.startContainer.parentElement ?? null;
    if (target === null) {
      announceAnnotation(t('viewer.announce.passageNotFound'));
      return;
    }
    if (isMobileViewport()) {
      setOutlineOpen(false);
    }
    target.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
    flashJumpTarget(target);
  };

  const exportAnnotations = (): void => {
    if (readerAnnotations.length === 0) {
      return;
    }
    downloadTextFile(
      `${annotationFileBase(title)}-annotations.json`,
      serializeAnnotationsJson(title, docKey, readerAnnotations),
      'application/json',
    );
    announceAnnotation(t('viewer.announce.exportedAnnotations'));
  };

  const importAnnotations = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (file === undefined) {
      return;
    }
    try {
      const text = await file.text();
      if (looksLikeW3cAnnotations(text)) {
        const w3c = parseW3cAnnotations(text, docKey);
        if (!w3c.ok) {
          announceAnnotation(
            w3c.error === 'too-large' || w3c.error === 'too-many-items'
              ? t('viewer.announce.importTooLarge')
              : t('viewer.announce.importInvalid'),
          );
        } else {
          commitAnnotations(mergeAnnotations(readerAnnotationsRef.current, w3c.annotations));
          announceAnnotation(t('viewer.announce.imported', { count: w3c.annotations.length }));
        }
        return;
      }
      const parsed = parseAnnotationsJson(text);
      if (!parsed.ok) {
        announceAnnotation(parsed.error);
      } else {
        commitAnnotations(mergeAnnotations(readerAnnotationsRef.current, parsed.annotations));
        const count = parsed.annotations.length;
        announceAnnotation(t('viewer.announce.imported', { count }));
      }
    } catch {
      announceAnnotation(t('viewer.announce.couldNotRead'));
    } finally {
      input.value = '';
    }
  };

  /** 1-based page number per annotation (PDF pages / paginated sheets); empty in Reader mode. */
  const annotationPageMap = (): ReadonlyMap<string, number> => {
    const pages = new Map<string, number>();
    const stage = stageRef.current;
    if (stage === null || mode === 'reflow') {
      return pages;
    }
    const pageEls = Array.from(stage.querySelectorAll<HTMLElement>('.odv-pdf-page, .odv-page'));
    if (pageEls.length === 0) {
      return pages;
    }
    for (const ann of readerAnnotationsRef.current) {
      const range = resolveAnnotationRange(stage, ann);
      const node = range?.startContainer;
      const element = node instanceof Element ? node : (node?.parentElement ?? null);
      const index = pageEls.indexOf(element?.closest<HTMLElement>('.odv-pdf-page, .odv-page') ?? stage);
      if (index >= 0) {
        pages.set(ann.id, index + 1);
      }
    }
    return pages;
  };

  const exportAnnotationsW3c = (): void => {
    if (readerAnnotations.length === 0) {
      return;
    }
    downloadTextFile(
      `${annotationFileBase(title)}-annotations.w3c.json`,
      exportAnnotationsAsW3cJson(readerAnnotations, { fileName: title, title, pages: annotationPageMap() }),
      'application/ld+json;charset=utf-8',
    );
    announceAnnotation(t('viewer.announce.exportedAnnotationsW3c'));
  };

  const exportAnnotationsMarkdownFile = (): void => {
    if (readerAnnotations.length === 0) {
      return;
    }
    downloadTextFile(
      `${annotationFileBase(title)}-annotations.md`,
      exportAnnotationsAsMarkdown(readerAnnotations, title, { pages: annotationPageMap() }),
      'text/markdown;charset=utf-8',
    );
    announceAnnotation(t('viewer.announce.exportedAnnotationsMarkdown'));
  };

  const copyAnnotationsMarkdown = async (): Promise<void> => {
    if (readerAnnotations.length === 0) {
      return;
    }
    const copied = await copyTextToClipboard(formatAnnotationsMarkdown(title, readerAnnotations));
    announceAnnotation(copied ? t('viewer.announce.copiedNotes') : t('viewer.copy.failed'));
  };

  return {
    showAnnotations,
    setShowAnnotations,
    readerAnnotations,
    archivalReaderNotes,
    visibleCommentAnnotations,
    importInputRef,
    composerTextareaRef,
    annotationStatus,
    draftAnchor,
    draftColor,
    setDraftColor,
    draftNote,
    setDraftNote,
    editingAnnotationId,
    setEditingAnnotationId,
    editColor,
    setEditColor,
    editNote,
    setEditNote,
    annPopover,
    setAnnPopover,
    annPopNote,
    setAnnPopNote,
    annPopCopyState,
    annPopoverRef,
    annPopAnchorRef,
    activeAnnotation,
    closeAnnotationPopover,
    recolorActiveAnnotation,
    saveActiveAnnotationNote,
    deleteActiveAnnotation,
    copyActiveAnnotationQuote,
    reactionPickerOpen,
    setReactionPickerOpen,
    addReactionButtonRef,
    marginItems,
    reactionPills,
    announceAnnotation,
    highlightSelection,
    reactToSelection,
    openMarginAnnotationCard,
    openAnnotationComposer,
    closeComposer,
    saveDraftAnnotation,
    startEditingAnnotation,
    saveEditedAnnotation,
    deleteAnnotation,
    activateReactionPill,
    jumpToAnnotation,
    exportAnnotations,
    importAnnotations,
    exportAnnotationsW3c,
    exportAnnotationsMarkdownFile,
    copyAnnotationsMarkdown,
    resetAnnotationUiState,
  };
}
