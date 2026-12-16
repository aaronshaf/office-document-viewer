import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import type { OfficeDocumentIR } from '@office-document-viewer/core';
import type { RenderMode, RenderOptions } from '@office-document-viewer/renderer';
import { focusFirstFocusable } from '../lib/a11y';
import {
  advancePlayback,
  buildStepGroups,
  hiddenBuildElementIds,
  retreatPlayback,
  slideSequence,
  type PlaybackContext,
} from '../lib/playback';
import {
  PRESENTATION_SWIPE_HORIZONTAL_RATIO,
  PRESENTATION_SWIPE_MIN_PX,
  initialSlideIndex,
  plainTextFromBlocks,
  truncateNoteLabel,
  type SlideView,
  type ViewerUrlViewState,
} from '../components/viewer/viewerHelpers';

export interface UseViewerPresentationOptions {
  readonly doc: OfficeDocumentIR;
  readonly mode: RenderMode;
  readonly renderTheme: NonNullable<RenderOptions['theme']>;
  readonly showMarkup: boolean;
  readonly initialViewState: ViewerUrlViewState | undefined;
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly workspaceRef: RefObject<HTMLElement | null>;
}

export function useViewerPresentation({
  doc,
  mode,
  renderTheme,
  showMarkup,
  initialViewState,
  stageRef,
  workspaceRef,
}: UseViewerPresentationOptions) {
  const [activeSlideIndex, setActiveSlideIndex] = useState(() =>
    initialSlideIndex(doc, initialViewState),
  );
  const activeSlideRef = useRef(activeSlideIndex);
  const [slideView, setSlideView] = useState<SlideView>('scroll');
  const slideViewRef = useRef<SlideView>('scroll');
  slideViewRef.current = slideView;

  const [presentationOpen, setPresentationOpen] = useState(false);
  const [presentationNotesOpen, setPresentationNotesOpen] = useState(false);
  const [customShowName, setCustomShowName] = useState<string | null>(null);
  const [buildStep, setBuildStep] = useState(0);
  const buildStepRef = useRef(0);
  buildStepRef.current = buildStep;

  const presentationOverlayRef = useRef<HTMLDivElement>(null);
  const presentationHostRef = useRef<HTMLDivElement>(null);
  const presentationFullscreenRef = useRef(false);
  const presentationTouchStartRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const presentButtonRef = useRef<HTMLButtonElement>(null);

  const initialViewStateRef = useRef(initialViewState);
  initialViewStateRef.current = initialViewState;

  const resetPresentationForDoc = useCallback(
    (nextDoc: OfficeDocumentIR, seededFromUrl: boolean): void => {
      if (!seededFromUrl) {
        activeSlideRef.current = 0;
        setActiveSlideIndex(0);
      } else {
        activeSlideRef.current = initialSlideIndex(nextDoc, initialViewStateRef.current);
      }
      setSlideView('scroll');
      setPresentationOpen(false);
      setPresentationNotesOpen(false);
      setCustomShowName(null);
      setBuildStep(0);
      presentationFullscreenRef.current = false;
    },
    [],
  );

  const activePresentationSlide =
    doc.kind === 'presentation' ? doc.slides[activeSlideIndex] : undefined;
  const sequence = useMemo(
    () => (doc.kind === 'presentation' ? slideSequence(doc, customShowName) : []),
    [doc, customShowName],
  );
  const sequencePos = Math.max(0, sequence.indexOf(activeSlideIndex));
  const activeBuildGroups = useMemo(
    () => buildStepGroups(activePresentationSlide),
    [activePresentationSlide],
  );
  const nextSlideInSequence =
    doc.kind === 'presentation' ? doc.slides[sequence[sequencePos + 1] ?? -1] : undefined;
  const activeSlideHasSpeakerNotes =
    activePresentationSlide?.speakerNotes !== undefined &&
    activePresentationSlide.speakerNotes.length > 0;
  const activeSlideSpeakerNotesText =
    activePresentationSlide?.speakerNotes === undefined
      ? ''
      : truncateNoteLabel(plainTextFromBlocks(activePresentationSlide.speakerNotes), 2000);

  // Single-slide focus mode: show only the active slide frame. Re-applies after every re-mount.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'presentation') {
      return;
    }
    if (slideView === 'single') {
      stage.dataset.slideView = 'single';
      stage.dataset.activeSlide = String(activeSlideIndex);
    } else {
      delete stage.dataset.slideView;
      delete stage.dataset.activeSlide;
    }
    const frames = stage.querySelectorAll<HTMLElement>('.odv-slide-frame');
    frames.forEach((frame) => {
      const index = Number(
        frame.querySelector<HTMLElement>('section.odv-slide')?.dataset.slideIndex ?? '-1',
      );
      const hide =
        (slideView === 'single' && index !== activeSlideIndex) ||
        (customShowName !== null && !sequence.includes(index));
      frame.style.display = hide ? 'none' : '';
      if (hide) {
        frame.setAttribute('aria-hidden', 'true');
      } else {
        frame.removeAttribute('aria-hidden');
      }
    });
    return () => {
      delete stage.dataset.slideView;
      delete stage.dataset.activeSlide;
    };
  }, [doc, mode, renderTheme, showMarkup, slideView, activeSlideIndex, customShowName, sequence, stageRef]);

  const jumpToSlide = useCallback(
    (index: number) => {
      if (doc.kind !== 'presentation' || doc.slides.length === 0) {
        return;
      }
      const clamped = Math.max(0, Math.min(doc.slides.length - 1, index));
      activeSlideRef.current = clamped;
      setActiveSlideIndex(clamped);
      setBuildStep(0);
      if (slideViewRef.current === 'single') {
        workspaceRef.current?.scrollTo({ top: 0, behavior: 'auto' });
        return;
      }
      const target = stageRef.current?.querySelector<HTMLElement>(
        `section.odv-slide[data-slide-index="${clamped}"]`,
      );
      target?.scrollIntoView({ block: 'start', behavior: 'auto' });
    },
    [doc, stageRef, workspaceRef],
  );

  /** Delegated handler for `[data-slide-jump]` targets inside rendered slides (click, Enter, Space). */
  const handleSlideJump = useCallback(
    (event: ReactMouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => {
      if (doc.kind !== 'presentation' || !(event.target instanceof Element)) {
        return;
      }
      if ('key' in event && event.key !== 'Enter' && event.key !== ' ') {
        return;
      }
      const el = event.target.closest<HTMLElement>('[data-slide-jump]');
      if (el === null || !event.currentTarget.contains(el)) {
        return;
      }
      const index = Number(el.dataset.slideJump);
      if (!Number.isInteger(index) || index < 0 || index >= doc.slides.length) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      jumpToSlide(index);
    },
    [doc, jumpToSlide],
  );

  /** Moves one click forward/back: a build step first (when presenting), otherwise a slide in the active show. */
  const stepPlayback = useCallback(
    (direction: 1 | -1, stepsEnabled: boolean) => {
      if (doc.kind !== 'presentation' || doc.slides.length === 0) {
        return;
      }
      const ctx: PlaybackContext = {
        sequence,
        slides: doc.slides,
        loop: doc.showSettings?.loop === true,
        stepsEnabled,
      };
      const current = {
        slideIndex: activeSlideRef.current,
        step: stepsEnabled ? buildStepRef.current : 0,
      };
      const next = direction === 1 ? advancePlayback(ctx, current) : retreatPlayback(ctx, current);
      if (next.slideIndex !== current.slideIndex) {
        jumpToSlide(next.slideIndex);
      }
      setBuildStep(next.step);
    },
    [doc, sequence, jumpToSlide],
  );

  const handlePresentationTouchStart = useCallback((event: ReactTouchEvent<HTMLElement>) => {
    if (event.touches.length !== 1) {
      presentationTouchStartRef.current = null;
      return;
    }
    const touch = event.touches[0];
    if (!touch) {
      return;
    }
    presentationTouchStartRef.current = { x: touch.clientX, y: touch.clientY };
  }, []);

  const handlePresentationTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLElement>, stepsEnabled: boolean) => {
      const start = presentationTouchStartRef.current;
      presentationTouchStartRef.current = null;
      if (start === null || event.changedTouches.length !== 1) {
        return;
      }
      const touch = event.changedTouches[0];
      if (!touch) {
        return;
      }
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (
        Math.abs(dx) < PRESENTATION_SWIPE_MIN_PX ||
        Math.abs(dx) <= Math.abs(dy) * PRESENTATION_SWIPE_HORIZONTAL_RATIO
      ) {
        return;
      }
      stepPlayback(dx < 0 ? 1 : -1, stepsEnabled);
    },
    [stepPlayback],
  );

  const restorePresentButtonFocus = useCallback(() => {
    requestAnimationFrame(() => {
      presentButtonRef.current?.focus();
    });
  }, []);

  const exitPresentation = useCallback(() => {
    if (presentationFullscreenRef.current && document.fullscreenElement !== null) {
      void document.exitFullscreen().catch(() => undefined);
    }
    presentationFullscreenRef.current = false;
    setPresentationOpen(false);
    setPresentationNotesOpen(false);
    restorePresentButtonFocus();
  }, [restorePresentButtonFocus]);

  const enterPresentation = useCallback(() => {
    if (doc.kind !== 'presentation' || doc.slides.length === 0) {
      return;
    }
    setSlideView('single');
    setPresentationOpen(true);
    setPresentationNotesOpen(false);
    window.requestAnimationFrame(() => {
      const overlay = presentationOverlayRef.current;
      focusFirstFocusable(overlay);
      if (overlay?.requestFullscreen) {
        void overlay.requestFullscreen().then(
          () => {
            presentationFullscreenRef.current = true;
          },
          () => {
            presentationFullscreenRef.current = false;
          },
        );
      }
    });
  }, [doc]);

  // Mirror the active slide into the presentation overlay host.
  useEffect(() => {
    if (!presentationOpen) {
      return;
    }
    const stage = stageRef.current;
    const host = presentationHostRef.current;
    if (!stage || !host || doc.kind !== 'presentation') {
      return;
    }
    const presentationDoc = doc;
    const slide = stage.querySelector<HTMLElement>(
      `section.odv-slide[data-slide-index="${activeSlideIndex}"]`,
    );
    const frame = slide?.closest<HTMLElement>('.odv-slide-frame');
    host.replaceChildren();
    if (!frame) {
      return;
    }
    const clone = frame.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.odv-slide-speaker-notes, .odv-slide-comments').forEach((node) => node.remove());
    clone.style.display = '';
    clone.removeAttribute('aria-hidden');
    const hiddenIds = hiddenBuildElementIds(
      buildStepGroups(presentationDoc.slides[activeSlideIndex]),
      buildStep,
    );
    if (hiddenIds.size > 0) {
      clone.querySelectorAll<HTMLElement>('[data-element-id]').forEach((el) => {
        if (hiddenIds.has(el.dataset.elementId ?? '')) {
          el.setAttribute('data-odv-build-hidden', 'true');
        }
      });
    }
    host.appendChild(clone);

    const slideSection = clone.querySelector<HTMLElement>('section.odv-slide');
    const widthPt = presentationDoc.slideWidthPt;
    const heightPt = presentationDoc.slideHeightPt;
    if (!slideSection || widthPt <= 0 || heightPt <= 0) {
      return;
    }
    const fit = () => {
      const region = host.parentElement;
      if (!region) {
        return;
      }
      const maxW = region.clientWidth;
      const maxH = region.clientHeight;
      if (maxW <= 0 || maxH <= 0) {
        return;
      }
      const slideW = (widthPt * 96) / 72;
      const slideH = (heightPt * 96) / 72;
      const scale = Math.min(maxW / slideW, maxH / slideH, 1);
      host.style.width = `${slideW}px`;
      host.style.height = `${slideH}px`;
      host.style.transform = `scale(${scale})`;
      host.style.transformOrigin = 'center center';
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(host.parentElement ?? host);
    return () => {
      observer.disconnect();
      host.style.width = '';
      host.style.height = '';
      host.style.transform = '';
    };
  }, [presentationOpen, activeSlideIndex, buildStep, doc, mode, renderTheme, showMarkup, stageRef]);

  useEffect(() => {
    if (!presentationOpen) {
      return undefined;
    }
    const onFullscreenChange = () => {
      if (presentationFullscreenRef.current && document.fullscreenElement === null) {
        setPresentationOpen(false);
        setPresentationNotesOpen(false);
        presentationFullscreenRef.current = false;
        restorePresentButtonFocus();
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
    };
  }, [presentationOpen, restorePresentButtonFocus]);

  return {
    activeSlideIndex,
    activeSlideRef,
    slideView,
    setSlideView,
    presentationOpen,
    presentationNotesOpen,
    setPresentationNotesOpen,
    customShowName,
    setCustomShowName,
    buildStep,
    presentationOverlayRef,
    presentationHostRef,
    presentButtonRef,
    sequence,
    sequencePos,
    activeBuildGroups,
    nextSlideInSequence,
    activeSlideHasSpeakerNotes,
    activeSlideSpeakerNotesText,
    jumpToSlide,
    handleSlideJump,
    stepPlayback,
    handlePresentationTouchStart,
    handlePresentationTouchEnd,
    enterPresentation,
    exitPresentation,
    resetPresentationForDoc,
  };
}
