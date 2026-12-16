import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type Dispatch,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { FlowDocumentIR, OfficeDocumentIR } from '@office-document-viewer/core';
import type { RenderMode } from '@office-document-viewer/renderer';
import { captureSelectionAnchor, type SelectionAnchor } from '../lib/annotations';
import { copyTextToClipboard } from '../lib/browserIO';
import { extractCleanDocumentCopy } from '../lib/documentCopy';
import {
  expandPdfSelectionToParagraph,
  expandPdfSelectionToWord,
  extractIntelligentPdfSelection,
  type IntelligentPdfSelection,
} from '../lib/pdfSelection';
import {
  SELECTION_COPY_FEEDBACK_MS,
  computeSelectionStats,
  type SelectionCopyKind,
  type SelectionCopyState,
  type SelectionStats,
} from '../components/viewer/viewerHelpers';

export interface UseStageSelectionOptions {
  readonly doc: OfficeDocumentIR;
  readonly flowDoc: FlowDocumentIR | null;
  readonly isPdf: boolean;
  readonly mode: RenderMode;
  readonly title: string;
  readonly zoom: number;
  readonly isMobile: boolean;
  readonly outlineOpen: boolean;
  readonly commentsOpen: boolean;
  readonly inspectorOpen: boolean;
  readonly reactionPickerOpen: boolean;
  readonly setReactionPickerOpen: Dispatch<SetStateAction<boolean>>;
  readonly selectionAnchorRef: { current: SelectionAnchor | null };
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly workspaceRef: RefObject<HTMLElement | null>;
  readonly handleSlideJump: (event: ReactMouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => void;
  readonly scrollToPdfPage: (pageNumber: number) => void;
}

/** Link annotation rect under the pointer, even though the text layer sits above the links. */
function pdfLinkAt(clientX: number, clientY: number): HTMLAnchorElement | null {
  const hit = document
    .elementsFromPoint(clientX, clientY)
    .find((el): el is HTMLAnchorElement => el instanceof HTMLAnchorElement && el.classList.contains('odv-pdf-annot-link'));
  return hit ?? null;
}

export function useStageSelection({
  doc,
  flowDoc,
  isPdf,
  mode,
  title,
  zoom,
  isMobile,
  outlineOpen,
  commentsOpen,
  inspectorOpen,
  reactionPickerOpen,
  setReactionPickerOpen,
  selectionAnchorRef,
  stageRef,
  workspaceRef,
  handleSlideJump,
  scrollToPdfPage,
}: UseStageSelectionOptions) {
  const [selectionStats, setSelectionStats] = useState<SelectionStats | null>(null);
  const [selectionCopyState, setSelectionCopyState] = useState<SelectionCopyState>('idle');
  const [pdfSelection, setPdfSelection] = useState<IntelligentPdfSelection | null>(null);
  const [marginSelectionPos, setMarginSelectionPos] = useState<{ top: number; left: number } | null>(null);
  const [isPointerSelecting, setIsPointerSelecting] = useState(false);
  const selectionCopyTimerRef = useRef<number | null>(null);

  const resetSelectionState = useCallback((): void => {
    setSelectionCopyState('idle');
    selectionAnchorRef.current = null;
    setMarginSelectionPos(null);
  }, [selectionAnchorRef]);

  useEffect(() => {
    return () => {
      if (selectionCopyTimerRef.current !== null) {
        window.clearTimeout(selectionCopyTimerRef.current);
      }
    };
  }, []);

  // Quiet selection tracking for Tools / Comments actions without showing any floating popover.
  useEffect(() => {
    const update = () => {
      const stage = stageRef.current;
      const selection = window.getSelection();
      const inStage =
        stage !== null &&
        selection !== null &&
        !selection.isCollapsed &&
        selection.rangeCount > 0 &&
        stage.contains(selection.anchorNode) &&
        stage.contains(selection.focusNode);
      selectionAnchorRef.current = inStage ? captureSelectionAnchor(stage, selection) : null;
      // PDF page layouts rebuild clean prose from positioned runs (spacing, de-hyphenation).
      const smart =
        inStage && isPdf && mode !== 'reflow'
          ? extractIntelligentPdfSelection(stage, selection, doc.metadata.title ?? title)
          : null;
      const next = !inStage
        ? null
        : smart !== null
          ? computeSelectionStats(smart.cleanText)
          : computeSelectionStats(selection.toString());
      // Keep the same object while the text is unchanged so drags do not re-render needlessly.
      setSelectionStats((previous) =>
        previous !== null && next !== null && previous.text === next.text ? previous : next,
      );
      if (next === null) {
        setReactionPickerOpen(false);
      }
      setPdfSelection((previous) =>
        previous !== null && smart !== null && previous.quotedText === smart.quotedText && previous.rawLinesText === smart.rawLinesText
          ? previous
          : smart,
      );
    };
    update();
    document.addEventListener('selectionchange', update);
    return () => {
      document.removeEventListener('selectionchange', update);
    };
  }, [doc, isPdf, mode, selectionAnchorRef, setReactionPickerOpen, stageRef, title]);

  // Suppress the floating margin selection pill while a pointer drag-selection is in progress
  // so it only appears once the user releases the mouse/pointer and finalizes their selection.
  useEffect(() => {
    if (isMobile) return undefined;
    const stage = stageRef.current;
    if (!stage) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      setIsPointerSelecting(true);
      setMarginSelectionPos(null);
    };
    const onPointerEnd = () => {
      setIsPointerSelecting(false);
    };
    stage.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);
    window.addEventListener('blur', onPointerEnd);
    return () => {
      stage.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      window.removeEventListener('blur', onPointerEnd);
    };
  }, [isMobile, doc, mode, stageRef]);

  // Position the quiet 2-icon right-margin pill beside the active selection on desktop.
  useEffect(() => {
    if (isMobile || isPointerSelecting || selectionStats === null || (flowDoc === null && !isPdf)) {
      setMarginSelectionPos(null);
      return undefined;
    }
    const workspace = workspaceRef.current;
    const stage = stageRef.current;
    if (!workspace || !stage) {
      setMarginSelectionPos(null);
      return undefined;
    }
    const reposition = () => {
      const selection = window.getSelection();
      if (
        selection === null ||
        selection.isCollapsed ||
        selection.rangeCount === 0 ||
        !stage.contains(selection.anchorNode) ||
        !stage.contains(selection.focusNode)
      ) {
        setMarginSelectionPos(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const selRect = range.getBoundingClientRect();
      const wsRect = workspace.getBoundingClientRect();
      if (selRect.height <= 0 || selRect.bottom < wsRect.top || selRect.top > wsRect.bottom) {
        setMarginSelectionPos(null);
        return;
      }
      const anchorEl =
        range.commonAncestorContainer instanceof Element
          ? range.commonAncestorContainer
          : range.commonAncestorContainer.parentElement;
      const pageEl =
        anchorEl?.closest('.odv-page, .odv-pdf-page, .odv-page-sheet') ?? stage;
      const pageRect = pageEl.getBoundingClientRect();
      const pillWidth = reactionPickerOpen ? 228 : 84;
      const pillHeight = 38;
      const left = Math.max(
        wsRect.left + 12,
        Math.min(pageRect.right + 14, wsRect.right - pillWidth - 12),
      );
      const top = Math.max(
        wsRect.top + 8,
        Math.min(selRect.top + selRect.height / 2 - pillHeight / 2, wsRect.bottom - pillHeight - 8),
      );
      setMarginSelectionPos((prev) =>
        prev !== null && Math.abs(prev.top - top) < 0.5 && Math.abs(prev.left - left) < 0.5
          ? prev
          : { top, left },
      );
    };
    reposition();
    workspace.addEventListener('scroll', reposition, { passive: true });
    window.addEventListener('resize', reposition, { passive: true });
    return () => {
      workspace.removeEventListener('scroll', reposition);
      window.removeEventListener('resize', reposition);
    };
  }, [
    isMobile,
    isPointerSelecting,
    selectionStats,
    flowDoc,
    isPdf,
    reactionPickerOpen,
    zoom,
    mode,
    outlineOpen,
    commentsOpen,
    inspectorOpen,
    stageRef,
    workspaceRef,
  ]);

  const handleCopySelection = useCallback(
    async (kind: SelectionCopyKind = 'copy'): Promise<void> => {
      const text =
        kind === 'quote'
          ? (pdfSelection?.quotedText ?? '')
          : kind === 'lines'
            ? (pdfSelection?.rawLinesText ?? '')
            : (selectionStats?.text ?? '');
      if (text.trim() === '') {
        return;
      }
      const copied = await copyTextToClipboard(text);
      setSelectionCopyState(copied ? 'copied' : 'failed');
      if (selectionCopyTimerRef.current !== null) {
        window.clearTimeout(selectionCopyTimerRef.current);
      }
      selectionCopyTimerRef.current = window.setTimeout(() => {
        selectionCopyTimerRef.current = null;
        setSelectionCopyState('idle');
      }, SELECTION_COPY_FEEDBACK_MS);
    },
    [pdfSelection, selectionStats],
  );

  /** Keyboard / context-menu copy yields clean plain text and theme-neutral HTML. */
  const handleStageCopy = useCallback(
    (event: ReactClipboardEvent<HTMLElement>): void => {
      const stage = stageRef.current;
      if (stage === null) {
        return;
      }
      if (isPdf && mode !== 'reflow') {
        const smart = extractIntelligentPdfSelection(stage, window.getSelection(), doc.metadata.title ?? title);
        if (smart === null || smart.cleanText.trim() === '') {
          return;
        }
        event.preventDefault();
        event.clipboardData.setData('text/plain', smart.cleanText);
        event.clipboardData.setData('text/html', smart.cleanHtml);
        return;
      }
      const docCopy = extractCleanDocumentCopy(stage, window.getSelection());
      if (docCopy === null || docCopy.text === '') {
        return;
      }
      event.preventDefault();
      event.clipboardData.setData('text/plain', docCopy.text);
      event.clipboardData.setData('text/html', docCopy.html);
    },
    [doc.metadata.title, isPdf, mode, stageRef, title],
  );

  const handleStageClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>): void => {
      handleSlideJump(event);
      const stage = stageRef.current;
      if (!isPdf || mode === 'reflow' || stage === null || !(event.target instanceof Element)) {
        return;
      }
      const selection = window.getSelection();
      if (event.detail === 3 && selection !== null) {
        expandPdfSelectionToParagraph(stage, event.target, selection);
        return;
      }
      if (event.detail === 2 && selection !== null) {
        expandPdfSelectionToWord(stage, event.target, selection);
        return;
      }
      if (event.detail !== 1 || event.button !== 0 || selection?.isCollapsed === false) {
        return;
      }
      // A real link click (links on top) is handled natively.
      if (event.target.closest('a') !== null) {
        return;
      }
      const link = pdfLinkAt(event.clientX, event.clientY);
      const href = link?.getAttribute('href') ?? '';
      if (href === '') {
        return;
      }
      const internal = /^#odv-pdf-page-(\d+)$/.exec(href);
      if (internal !== null) {
        event.preventDefault();
        scrollToPdfPage(Number(internal[1]));
      } else if (/^(https?:|mailto:)/i.test(href)) {
        event.preventDefault();
        window.open(href, '_blank', 'noopener,noreferrer');
      }
    },
    [handleSlideJump, isPdf, mode, scrollToPdfPage, stageRef],
  );

  const handleStageMouseMove = useCallback(
    (event: ReactMouseEvent<HTMLElement>): void => {
      const stage = stageRef.current;
      if (!isPdf || mode === 'reflow' || stage === null || event.buttons !== 0) {
        return;
      }
      const over = pdfLinkAt(event.clientX, event.clientY) !== null;
      if (over) {
        stage.dataset.pdfLinkHover = 'true';
      } else if (stage.dataset.pdfLinkHover !== undefined) {
        delete stage.dataset.pdfLinkHover;
      }
    },
    [isPdf, mode, stageRef],
  );

  return {
    selectionStats,
    selectionCopyState,
    pdfSelection,
    marginSelectionPos,
    handleCopySelection,
    handleStageCopy,
    handleStageClick,
    handleStageMouseMove,
    resetSelectionState,
  };
}
