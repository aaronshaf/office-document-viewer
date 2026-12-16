import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { OfficeDocumentIR, RevisionViewMode } from '@office-document-viewer/core';
import type { RenderMode } from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import type { ReadAloudApi } from '../components/StructureView';
import { findNextStructuralTarget, resolveReaderNavKey } from '../lib/readerNav';
import {
  DEFAULT_ZOOM,
  MAX_ZOOM,
  MIN_ZOOM,
  ZOOM_STEPS,
  readerNavMessages,
  type DocumentMenuId,
  type XrefPreview,
} from '../components/viewer/viewerHelpers';

export interface UseViewerKeyboardOptions {
  readonly doc: OfficeDocumentIR;
  readonly docHasMarkup: boolean;
  readonly mode: RenderMode;
  readonly zoom: number;
  readonly structureOpen: boolean;
  readonly isMobile: boolean;
  readonly mobileFindOpen: boolean;
  readonly mobileMenuOpen: boolean;
  readonly openMenu: { readonly id: DocumentMenuId } | null;
  readonly displayMenuOpen: boolean;
  readonly reactionPickerOpen: boolean;
  readonly xrefPreview: XrefPreview | null;
  readonly compareOpen: boolean;
  readonly shortcutsOpen: boolean;
  readonly presentationOpen: boolean;
  readonly commentsOpen: boolean;
  readonly inspectorOpen: boolean;
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly findInputRef: RefObject<HTMLInputElement | null>;
  readonly mobileMoreButtonRef: RefObject<HTMLButtonElement | null>;
  readonly mobileFindToggleRef: RefObject<HTMLButtonElement | null>;
  readonly menuTriggerRefs: { current: Partial<Record<DocumentMenuId, HTMLButtonElement | null>> };
  readonly displayMenuButtonRef: RefObject<HTMLButtonElement | null>;
  readonly addReactionButtonRef: RefObject<HTMLButtonElement | null>;
  readonly annPopAnchorRef: { current: { id: string; clientX: number; clientY: number } | null };
  readonly mathAnchorRef: RefObject<HTMLElement | null>;
  readonly popoverAnchorRef: RefObject<HTMLElement | null>;
  readonly notesTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly inspectorButtonRef: RefObject<HTMLButtonElement | null>;
  readonly readAloud: ReadAloudApi;
  readonly focusFindBar: () => void;
  readonly setMobileFindOpen: Dispatch<SetStateAction<boolean>>;
  readonly setMobileMenuOpen: Dispatch<SetStateAction<boolean>>;
  readonly setShortcutsOpen: Dispatch<SetStateAction<boolean>>;
  readonly setOpenMenu: Dispatch<SetStateAction<{ readonly id: DocumentMenuId; readonly top: number; readonly left: number } | null>>;
  readonly setDisplayMenuOpen: Dispatch<SetStateAction<boolean>>;
  readonly setReactionPickerOpen: Dispatch<SetStateAction<boolean>>;
  readonly setRevisionMode: Dispatch<SetStateAction<RevisionViewMode>>;
  readonly setStructureOpen: Dispatch<SetStateAction<boolean>>;
  readonly setFitToWidth: Dispatch<SetStateAction<boolean>>;
  readonly setManualZoom: Dispatch<SetStateAction<number>>;
  readonly setCommentsOpen: Dispatch<SetStateAction<boolean>>;
  readonly setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  readonly announceViewer: (message: string) => void;
  readonly toggleInspectorPanel: () => void;
  readonly selectRenderMode: (nextMode: RenderMode) => void;
  readonly selectStructureView: () => void;
  readonly stepPlayback: (direction: 1 | -1, stepsEnabled: boolean) => void;
  readonly exitPresentation: () => void;
  readonly closeAnnotationPopover: (restoreFocus: boolean, saveDraft?: boolean) => void;
  readonly closeMathPopover: (restoreFocus: boolean) => void;
  readonly closeXrefPreview: () => void;
  readonly closeNotePopover: (restoreFocus: boolean) => void;
}

export function useViewerKeyboard({
  doc,
  docHasMarkup,
  mode,
  zoom,
  structureOpen,
  isMobile,
  mobileFindOpen,
  mobileMenuOpen,
  openMenu,
  displayMenuOpen,
  reactionPickerOpen,
  xrefPreview,
  compareOpen,
  shortcutsOpen,
  presentationOpen,
  commentsOpen,
  inspectorOpen,
  stageRef,
  findInputRef,
  mobileMoreButtonRef,
  mobileFindToggleRef,
  menuTriggerRefs,
  displayMenuButtonRef,
  addReactionButtonRef,
  annPopAnchorRef,
  mathAnchorRef,
  popoverAnchorRef,
  notesTriggerRef,
  inspectorButtonRef,
  readAloud,
  focusFindBar,
  setMobileFindOpen,
  setMobileMenuOpen,
  setShortcutsOpen,
  setOpenMenu,
  setDisplayMenuOpen,
  setReactionPickerOpen,
  setRevisionMode,
  setStructureOpen,
  setFitToWidth,
  setManualZoom,
  setCommentsOpen,
  setInspectorOpen,
  announceViewer,
  toggleInspectorPanel,
  selectRenderMode,
  selectStructureView,
  stepPlayback,
  exitPresentation,
  closeAnnotationPopover,
  closeMathPopover,
  closeXrefPreview,
  closeNotePopover,
}: UseViewerKeyboardOptions): void {
  const { t } = useTranslation();

  // Global keyboard shortcuts: Cmd/Ctrl+F, Escape for Inspector, and presentation slide navigation.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      const isEditable =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable === true;
      const modifierActive = event.ctrlKey || event.metaKey || event.altKey;

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === 'f'
      ) {
        // Inside an open dialog, leave Ctrl/Cmd+F to the browser rather than the document find.
        const dialogTarget = event.target instanceof Element ? event.target : null;
        const inDialog =
          compareOpen ||
          presentationOpen ||
          shortcutsOpen ||
          dialogTarget?.closest('dialog') != null ||
          dialogTarget?.closest('[role="dialog"]') != null;
        if (!inDialog) {
          event.preventDefault();
          focusFindBar();
        }
        return;
      }

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'a'
      ) {
        const dialogTarget = event.target instanceof Element ? event.target : null;
        const inDialog =
          compareOpen ||
          presentationOpen ||
          shortcutsOpen ||
          dialogTarget?.closest('dialog') != null ||
          dialogTarget?.closest('[role="dialog"]') != null;
        if (!isEditable && !inDialog) {
          const stage = stageRef.current;
          const root = stage?.querySelector('.odv-root') ?? stage;
          const selection = window.getSelection();
          if (root !== null && root !== undefined && selection !== null) {
            const range = document.createRange();
            range.selectNodeContents(root);
            selection.removeAllRanges();
            selection.addRange(range);
            event.preventDefault();
          }
        }
        return;
      }

      if (event.key === '?') {
        if (compareOpen || presentationOpen || modifierActive || isEditable) {
          return;
        }
        event.preventDefault();
        setShortcutsOpen((open) => !open);
        return;
      }

      if (
        !modifierActive &&
        !isEditable &&
        !compareOpen &&
        !presentationOpen &&
        !shortcutsOpen &&
        openMenu === null
      ) {
        if (event.key === '/') {
          event.preventDefault();
          focusFindBar();
          return;
        }

        // Reader-mode structural navigation (h / t / f / g / m, Shift = backward). Only while the Reader stage is
        // on screen (not behind the full Structure view), never with Ctrl/Meta/Alt, and never while typing (all
        // guarded above). `M` / `Shift+M` therefore mean "next / previous equation" in Reader view and only
        // toggle tracked-changes markup in Pages view; the markup toggle stays in the View menu everywhere.
        if (mode === 'reflow' && doc.kind !== 'presentation' && !structureOpen) {
          const nav = resolveReaderNavKey(event);
          const surface = stageRef.current;
          if (nav !== null && surface !== null) {
            event.preventDefault();
            const root = surface.querySelector<HTMLElement>('.odv-root') ?? surface;
            // Anchor: the focused element inside the document (the previous jump target keeps focus), else the
            // caret / selection, else the viewport.
            const active = document.activeElement;
            let anchor: Element | null = null;
            if (active !== null && active !== document.body && active !== root && root.contains(active)) {
              anchor = active;
            } else {
              const sel = window.getSelection();
              const node = sel !== null && sel.rangeCount > 0 ? sel.anchorNode : null;
              const el = node instanceof Element ? node : (node?.parentElement ?? null);
              anchor = el !== null && root.contains(el) ? el : null;
            }
            const message = findNextStructuralTarget(
              root,
              nav.kind,
              nav.direction,
              anchor,
              readerNavMessages(t),
            );
            announceViewer(message);
            return;
          }
        }

        if (event.key === 'i' || event.key === 'I') {
          event.preventDefault();
          toggleInspectorPanel();
          return;
        }

        // Read aloud: R toggles play / pause (starts from the top, or from the selected Structure row).
        if (event.key === 'r' || event.key === 'R') {
          event.preventDefault();
          if (!readAloud.supported) {
            announceViewer(t('structure.readAloud.unsupported'));
          } else {
            readAloud.toggle();
          }
          return;
        }

        if (doc.kind === 'flow' || doc.kind === 'pdf') {
          // Pages view only: in Reader view `M` is already consumed by the equation jump above.
          if ((event.key === 'm' || event.key === 'M') && docHasMarkup) {
            event.preventDefault();
            setRevisionMode((current) => (current === 'all-markup' ? 'final' : 'all-markup'));
            return;
          }
        }

        // View switching: 1 = Pages / Slides, 2 = Reader (documents and PDFs), 3 = Structure (every format).
        if (event.key === '1') {
          event.preventDefault();
          if (doc.kind === 'presentation') {
            setStructureOpen(false);
            announceViewer(t('viewer.announce.slidesView'));
          } else {
            selectRenderMode(doc.kind === 'pdf' ? 'page-sheet' : 'paginated');
          }
          return;
        }
        if (event.key === '2' && doc.kind !== 'presentation') {
          event.preventDefault();
          selectRenderMode('reflow');
          return;
        }
        if (event.key === '3') {
          event.preventDefault();
          selectStructureView();
          return;
        }

        if (event.key === '-' || event.key === '+') {
          event.preventDefault();
          if (event.key === '-') {
            const next = [...ZOOM_STEPS].reverse().find((step) => step < zoom) ?? MIN_ZOOM;
            setFitToWidth(false);
            setManualZoom(next);
          } else {
            const next = ZOOM_STEPS.find((step) => step > zoom) ?? MAX_ZOOM;
            setFitToWidth(false);
            setManualZoom(next);
          }
          return;
        }
        if (event.key === '=') {
          event.preventDefault();
          const next = ZOOM_STEPS.find((step) => step > zoom) ?? MAX_ZOOM;
          setFitToWidth(false);
          setManualZoom(next);
          return;
        }
        if (event.key === '0') {
          event.preventDefault();
          setFitToWidth(false);
          setManualZoom(DEFAULT_ZOOM);
          return;
        }
      }

      if (event.key === 'Escape') {
        if (presentationOpen) {
          event.preventDefault();
          exitPresentation();
          return;
        }
        if (mobileMenuOpen) {
          event.preventDefault();
          setMobileMenuOpen(false);
          mobileMoreButtonRef.current?.focus();
          return;
        }
        if (mobileFindOpen) {
          event.preventDefault();
          setMobileFindOpen(false);
          mobileFindToggleRef.current?.focus();
          return;
        }
        if (openMenu !== null) {
          event.preventDefault();
          setOpenMenu(null);
          menuTriggerRefs.current[openMenu.id]?.focus();
          return;
        }
        if (displayMenuOpen) {
          event.preventDefault();
          setDisplayMenuOpen(false);
          displayMenuButtonRef.current?.focus();
          return;
        }
        if (reactionPickerOpen) {
          event.preventDefault();
          setReactionPickerOpen(false);
          // The tray replaced the trigger, so return focus to it once it re-mounts.
          requestAnimationFrame(() => {
            addReactionButtonRef.current?.focus();
          });
          return;
        }
        if (annPopAnchorRef.current !== null) {
          event.preventDefault();
          closeAnnotationPopover(true);
          return;
        }
        if (mathAnchorRef.current !== null) {
          event.preventDefault();
          closeMathPopover(true);
          return;
        }
        if (xrefPreview !== null) {
          event.preventDefault();
          closeXrefPreview();
          return;
        }
        if (popoverAnchorRef.current !== null) {
          closeNotePopover(true);
          return;
        }
        if (compareOpen || shortcutsOpen) {
          // Native <dialog> onCancel closes via React state.
          return;
        }
        if (document.activeElement !== findInputRef.current && commentsOpen) {
          setCommentsOpen(false);
          requestAnimationFrame(() => {
            notesTriggerRef.current?.focus();
          });
          return;
        }
        if (document.activeElement !== findInputRef.current && inspectorOpen) {
          setInspectorOpen(false);
          requestAnimationFrame(() => {
            inspectorButtonRef.current?.focus();
          });
        }
        return;
      }

      if (
        doc.kind === 'presentation' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        if (isEditable) {
          return;
        }

        const inPresentation = presentationOpen;
        const forwardKey =
          event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === 'PageDown';
        const backKey = event.key === 'ArrowLeft' || event.key === 'ArrowUp' || event.key === 'PageUp';
        if (inPresentation && (event.key === ' ' || forwardKey)) {
          event.preventDefault();
          stepPlayback(1, true);
        } else if (inPresentation && backKey) {
          event.preventDefault();
          stepPlayback(-1, true);
        } else if (!inPresentation && forwardKey) {
          event.preventDefault();
          stepPlayback(1, false);
        } else if (!inPresentation && backKey) {
          event.preventDefault();
          stepPlayback(-1, false);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [
    addReactionButtonRef,
    annPopAnchorRef,
    announceViewer,
    closeAnnotationPopover,
    closeMathPopover,
    closeNotePopover,
    closeXrefPreview,
    commentsOpen,
    compareOpen,
    displayMenuButtonRef,
    displayMenuOpen,
    doc,
    docHasMarkup,
    exitPresentation,
    findInputRef,
    focusFindBar,
    inspectorButtonRef,
    inspectorOpen,
    isMobile,
    mathAnchorRef,
    menuTriggerRefs,
    mobileFindOpen,
    mobileFindToggleRef,
    mobileMenuOpen,
    mobileMoreButtonRef,
    mode,
    notesTriggerRef,
    openMenu,
    popoverAnchorRef,
    presentationOpen,
    reactionPickerOpen,
    readAloud,
    selectRenderMode,
    selectStructureView,
    setCommentsOpen,
    setDisplayMenuOpen,
    setFitToWidth,
    setInspectorOpen,
    setManualZoom,
    setMobileFindOpen,
    setMobileMenuOpen,
    setOpenMenu,
    setReactionPickerOpen,
    setRevisionMode,
    setShortcutsOpen,
    setStructureOpen,
    shortcutsOpen,
    stageRef,
    stepPlayback,
    structureOpen,
    t,
    toggleInspectorPanel,
    xrefPreview,
    zoom,
  ]);
}
