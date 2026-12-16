import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { mathMlToLatex, type OfficeDocumentIR } from '@office-document-viewer/core';
import { useTranslation } from 'react-i18next';
import { preferredScrollBehavior } from '../lib/a11y';
import { copyTextToClipboard } from '../lib/browserIO';
import {
  MATH_POPOVER_HEIGHT_PX,
  MATH_POPOVER_WIDTH_PX,
  NOTE_COPY_FEEDBACK_MS,
  XREF_OPEN_DELAY_MS,
  XREF_PREVIEW_MAX_HEIGHT_PX,
  XREF_PREVIEW_WIDTH_PX,
  buildNotePopoverFields,
  isInternalXrefLink,
  placePopover,
  readRenderedNote,
  replaceLocationHash,
  resolveXrefTarget,
  type MathPopover,
  type NoteKind,
  type NotePopover,
  type XrefPreview,
} from '../components/viewer/viewerHelpers';

export interface UseViewerPopoversOptions {
  readonly doc: OfficeDocumentIR;
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly workspaceRef: RefObject<HTMLElement | null>;
}

export function useViewerPopovers({ doc, stageRef, workspaceRef }: UseViewerPopoversOptions) {
  const { t } = useTranslation();
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverAnchorRef = useRef<HTMLElement | null>(null);
  const [notePopover, setNotePopover] = useState<NotePopover | null>(null);
  const [noteCopyState, setNoteCopyState] = useState<'idle' | 'copied'>('idle');

  const mathPopoverRef = useRef<HTMLDivElement>(null);
  const mathAnchorRef = useRef<HTMLElement | null>(null);
  const [mathPopover, setMathPopover] = useState<MathPopover | null>(null);
  const [mathCopyStatus, setMathCopyStatus] = useState('');

  const xrefAnchorRef = useRef<HTMLAnchorElement | null>(null);
  const xrefPreviewRef = useRef<HTMLDivElement>(null);
  const xrefOpenTimerRef = useRef<number | null>(null);
  const [xrefPreview, setXrefPreview] = useState<XrefPreview | null>(null);

  const resetPopovers = useCallback((): void => {
    popoverAnchorRef.current = null;
    setNotePopover(null);
    mathAnchorRef.current = null;
    setMathPopover(null);
    setMathCopyStatus('');
  }, []);

  // Footnote / endnote reference links open a preview popover instead of jumping.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'flow') {
      return undefined;
    }
    const onClick = (event: globalThis.MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const link = target.closest<HTMLAnchorElement>('a[href^="#odv-fn-"], a.odv-fnref');
      if (!link || !stage.contains(link) || link.closest('li[id^="odv-fn-"]') !== null) {
        return;
      }
      const href = link.getAttribute('href') ?? '';
      const noteId = link.dataset.noteId ?? href.replace(/^#odv-fn-/, '');
      if (noteId === '') {
        return;
      }
      const content = readRenderedNote(stage, noteId);
      if (content === null) {
        return;
      }
      event.preventDefault();
      const entry = doc.footnotes[noteId];
      const kind = (entry?.kind ?? 'footnote') as NoteKind;
      const bounds =
        workspaceRef.current?.getBoundingClientRect() ??
        new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      popoverAnchorRef.current = link;
      setNoteCopyState('idle');
      setNotePopover({
        ...buildNotePopoverFields(stage, noteId, kind, doc.footnotes, content, t),
        ...placePopover(link, bounds),
      });
    };
    stage.addEventListener('click', onClick);
    return () => {
      stage.removeEventListener('click', onClick);
    };
  }, [doc, stageRef, t, workspaceRef]);

  const closeXrefPreview = useCallback(() => {
    if (xrefOpenTimerRef.current !== null) {
      window.clearTimeout(xrefOpenTimerRef.current);
      xrefOpenTimerRef.current = null;
    }
    xrefAnchorRef.current = null;
    setXrefPreview(null);
  }, []);

  // Internal hash links: hover/focus preview of the jump target (footnote refs keep their own popover).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'flow') {
      return undefined;
    }

    const openForLink = (link: HTMLAnchorElement) => {
      if (!isInternalXrefLink(link)) {
        return;
      }
      const hash = link.getAttribute('href')?.slice(1) ?? '';
      let hashId: string;
      try {
        hashId = decodeURIComponent(hash);
      } catch {
        hashId = hash;
      }
      const resolved = resolveXrefTarget(stage, hashId, t);
      if (resolved === null) {
        return;
      }
      const bounds =
        workspaceRef.current?.getBoundingClientRect() ??
        new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      xrefAnchorRef.current = link;
      setXrefPreview({
        ...resolved,
        ...placePopover(link, bounds, XREF_PREVIEW_MAX_HEIGHT_PX, XREF_PREVIEW_WIDTH_PX),
      });
    };

    const scheduleOpen = (link: HTMLAnchorElement) => {
      if (xrefOpenTimerRef.current !== null) {
        window.clearTimeout(xrefOpenTimerRef.current);
      }
      xrefOpenTimerRef.current = window.setTimeout(() => {
        xrefOpenTimerRef.current = null;
        openForLink(link);
      }, XREF_OPEN_DELAY_MS);
    };

    const onPointerOver = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const link = target.closest<HTMLAnchorElement>('a[href^="#"]');
      if (!link || !stage.contains(link) || !isInternalXrefLink(link)) {
        return;
      }
      scheduleOpen(link);
    };

    const onPointerOut = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const link = target.closest<HTMLAnchorElement>('a[href^="#"]');
      if (!link || link !== xrefAnchorRef.current) {
        return;
      }
      const related = event.relatedTarget;
      if (related instanceof Node && xrefPreviewRef.current?.contains(related)) {
        return;
      }
      closeXrefPreview();
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLAnchorElement) || !stage.contains(target)) {
        return;
      }
      if (!isInternalXrefLink(target)) {
        return;
      }
      openForLink(target);
    };

    const onFocusOut = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLAnchorElement) || target !== xrefAnchorRef.current) {
        return;
      }
      const related = event.relatedTarget;
      if (related instanceof Node && xrefPreviewRef.current?.contains(related)) {
        return;
      }
      closeXrefPreview();
    };

    const onScroll = () => {
      closeXrefPreview();
    };

    const workspace = workspaceRef.current;
    stage.addEventListener('pointerover', onPointerOver);
    stage.addEventListener('pointerout', onPointerOut);
    stage.addEventListener('focusin', onFocusIn);
    stage.addEventListener('focusout', onFocusOut);
    workspace?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      stage.removeEventListener('pointerover', onPointerOver);
      stage.removeEventListener('pointerout', onPointerOut);
      stage.removeEventListener('focusin', onFocusIn);
      stage.removeEventListener('focusout', onFocusOut);
      workspace?.removeEventListener('scroll', onScroll);
      closeXrefPreview();
    };
  }, [doc, closeXrefPreview, stageRef, t, workspaceRef]);

  const closeNotePopover = useCallback((restoreFocus: boolean) => {
    const anchor = popoverAnchorRef.current;
    popoverAnchorRef.current = null;
    setNotePopover(null);
    setNoteCopyState('idle');
    if (restoreFocus && anchor?.isConnected) {
      anchor.focus({ preventScroll: true });
    }
  }, []);

  // While the popover is open: focus it, follow its anchor on scroll/resize, dismiss on outside click.
  const popoverOpen = notePopover !== null;
  useEffect(() => {
    if (!popoverOpen) {
      return undefined;
    }
    popoverRef.current?.focus({ preventScroll: true });
    const reposition = () => {
      const anchor = popoverAnchorRef.current;
      const workspace = workspaceRef.current;
      if (!anchor?.isConnected || !workspace) {
        return;
      }
      const placed = placePopover(anchor, workspace.getBoundingClientRect());
      setNotePopover((current) => (current === null ? current : { ...current, ...placed }));
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (popoverRef.current?.contains(target) || popoverAnchorRef.current?.contains(target)) {
        return;
      }
      closeNotePopover(false);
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
  }, [popoverOpen, closeNotePopover, workspaceRef]);

  const jumpToNote = useCallback(
    (noteId: string): void => {
      closeNotePopover(false);
      const target = stageRef.current?.querySelector<HTMLElement>(
        `li[id="odv-fn-${CSS.escape(noteId)}"]`,
      );
      target?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
    },
    [closeNotePopover, stageRef],
  );

  const stepNotePopover = useCallback(
    (direction: 'prev' | 'next'): void => {
      if (notePopover === null || doc.kind !== 'flow') {
        return;
      }
      const targetId = direction === 'prev' ? notePopover.prevNoteId : notePopover.nextNoteId;
      if (targetId === null) {
        return;
      }
      const stage = stageRef.current;
      if (!stage) {
        return;
      }
      const content = readRenderedNote(stage, targetId);
      if (content === null) {
        return;
      }
      const kind = (doc.footnotes[targetId]?.kind ?? 'footnote') as NoteKind;
      setNoteCopyState('idle');
      setNotePopover((current) =>
        current === null
          ? current
          : {
              ...current,
              ...buildNotePopoverFields(stage, targetId, kind, doc.footnotes, content, t),
            },
      );
    },
    [doc, notePopover, stageRef, t],
  );

  const copyNotePopoverText = useCallback((): void => {
    if (notePopover === null) {
      return;
    }
    void copyTextToClipboard(notePopover.text).then((copied) => {
      if (!copied) {
        return;
      }
      setNoteCopyState('copied');
      window.setTimeout(() => setNoteCopyState('idle'), NOTE_COPY_FEEDBACK_MS);
    });
  }, [notePopover]);

  const closeMathPopover = useCallback((restoreFocus: boolean) => {
    const anchor = mathAnchorRef.current;
    mathAnchorRef.current = null;
    setMathPopover(null);
    setMathCopyStatus('');
    if (restoreFocus && anchor?.isConnected) {
      anchor.focus({ preventScroll: true });
    }
  }, []);

  // Clicking (or Enter/Space on) an equation opens a compact copy / deep-link popover.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return undefined;
    }
    const open = (math: HTMLElement) => {
      if (math.id === '') {
        return;
      }
      const bounds =
        workspaceRef.current?.getBoundingClientRect() ??
        new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      mathAnchorRef.current = math;
      setMathCopyStatus('');
      setMathPopover({
        id: math.id,
        title: math.dataset.odvEquationIndex
          ? t('viewer.math.equationTitle', { n: math.dataset.odvEquationIndex })
          : t('viewer.xref.equation'),
        ...placePopover(math, bounds, MATH_POPOVER_HEIGHT_PX, MATH_POPOVER_WIDTH_PX),
      });
    };
    const onClick = (event: globalThis.MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const math = target.closest<HTMLElement>('.odv-math');
      if (!math || !stage.contains(math)) {
        return;
      }
      // A drag-selection that ends on an equation is text selection, not a request for actions.
      const selection = window.getSelection();
      if (selection !== null && !selection.isCollapsed && selection.toString().trim() !== '') {
        return;
      }
      // Links inside an equation (rare) keep their own behaviour.
      if (target.closest('a[href]') !== null) {
        return;
      }
      open(math);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') {
        return;
      }
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.classList.contains('odv-math')) {
        return;
      }
      event.preventDefault();
      open(target);
    };
    stage.addEventListener('click', onClick);
    stage.addEventListener('keydown', onKeyDown);
    return () => {
      stage.removeEventListener('click', onClick);
      stage.removeEventListener('keydown', onKeyDown);
    };
  }, [doc, stageRef, t, workspaceRef]);

  const mathPopoverOpen = mathPopover !== null;
  useEffect(() => {
    if (!mathPopoverOpen) {
      return undefined;
    }
    mathPopoverRef.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    const reposition = () => {
      const anchor = mathAnchorRef.current;
      const workspace = workspaceRef.current;
      if (!anchor?.isConnected || !workspace) {
        return;
      }
      const placed = placePopover(
        anchor,
        workspace.getBoundingClientRect(),
        MATH_POPOVER_HEIGHT_PX,
        MATH_POPOVER_WIDTH_PX,
      );
      setMathPopover((current) => (current === null ? current : { ...current, ...placed }));
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (mathPopoverRef.current?.contains(target)) {
        return;
      }
      // Clicking another equation re-opens for that one via the stage click handler.
      closeMathPopover(false);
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
  }, [mathPopoverOpen, closeMathPopover, workspaceRef]);

  const copyMathAction = useCallback(
    (kind: 'mathml' | 'latex' | 'text' | 'link'): void => {
      const anchor = mathAnchorRef.current;
      if (!anchor?.isConnected || mathPopover === null) {
        return;
      }
      let payload: string;
      let label: string;
      if (kind === 'mathml') {
        const mathElement = anchor.querySelector('math');
        payload = (mathElement?.outerHTML ?? anchor.innerHTML).trim();
        label = t('viewer.math.copiedMathML');
      } else if (kind === 'latex') {
        const mathElement = anchor.querySelector('math');
        payload = mathMlToLatex((mathElement?.outerHTML ?? anchor.innerHTML).trim());
        label = t('viewer.math.copiedLatex');
      } else if (kind === 'text') {
        payload = (anchor.getAttribute('aria-label') ?? anchor.textContent ?? '').trim();
        label = t('viewer.math.copiedText');
      } else {
        const url = new URL(window.location.href);
        url.hash = mathPopover.id;
        payload = url.toString();
        label = t('viewer.math.copiedLink');
        replaceLocationHash(mathPopover.id);
      }
      void copyTextToClipboard(payload).then((copied) => {
        setMathCopyStatus(copied ? label : t('viewer.copy.failed'));
      });
    },
    [mathPopover, t],
  );

  return {
    popoverRef,
    popoverAnchorRef,
    notePopover,
    noteCopyState,
    closeNotePopover,
    jumpToNote,
    stepNotePopover,
    copyNotePopoverText,
    mathPopoverRef,
    mathAnchorRef,
    mathPopover,
    mathCopyStatus,
    closeMathPopover,
    copyMathAction,
    xrefPreviewRef,
    xrefPreview,
    closeXrefPreview,
    resetPopovers,
  };
}
