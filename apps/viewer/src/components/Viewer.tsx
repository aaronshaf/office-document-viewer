import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  computeDocumentIntegrity,
  exportDocumentToMarkdown,
  type OfficeDocumentIR,
  type RevisionViewMode,
} from '@office-document-viewer/core';
import {
  buildFontPlan,
  exportAccessibleEpub,
  exportSelfContainedHtml,
  mountDocument,
  renderAccessibleHtmlDocument,
  type AccessibleExportLabels,
  type OutlineItem,
  type RenderMode,
  type RenderOptions,
} from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import styles from '../App.module.css';
import viewerStyles from './Viewer.module.css';
import { preferredScrollBehavior } from '../lib/a11y';
import { computeDocumentKey, type SelectionAnchor } from '../lib/annotations';
import {
  copyTextToClipboard,
  downloadBlobFile,
  downloadTextFile,
  exportFileBasename,
} from '../lib/browserIO';
import { extractCleanDocumentCopy } from '../lib/documentCopy';
import { documentToMarkdown, semanticHtmlToMarkdown } from '../lib/documentMarkdown';
import { ensureMetricFontsForDocument } from '../lib/metricFonts';
import { buildPdfOutline } from '../lib/outline';
import { pdfToMarkdown } from '../lib/pdfExport';
import { extractIntelligentPdfSelection } from '../lib/pdfSelection';
import type { ReadingItem } from '../lib/readAloud';
import {
  isContainerTarget,
  locateStructureNode,
  structureScrollTarget,
} from '../lib/structureTree';
import type { UseDisplayPreferences } from '../lib/theme';
import { registerViewerWebMcpTools } from '../lib/webMcp';
import { usePdfFormState } from '../hooks/usePdfFormState';
import { useStageSelection } from '../hooks/useStageSelection';
import { useViewerAnnotations } from '../hooks/useViewerAnnotations';
import { useViewerFind } from '../hooks/useViewerFind';
import { useViewerKeyboard } from '../hooks/useViewerKeyboard';
import { useViewerNavigation } from '../hooks/useViewerNavigation';
import { useViewerPopovers } from '../hooks/useViewerPopovers';
import { useViewerPresentation } from '../hooks/useViewerPresentation';
import { CompareDialog } from './CompareDialog';
import { Inspector } from './Inspector';
import { ReadAloudStrip, StructureView, useReadAloud } from './StructureView';
import { WorkspaceRuler } from './WorkspaceRuler';
import { CommentsPanel } from './viewer/CommentsPanel';
import { DisplayPopover } from './viewer/DisplayPopover';
import { MarginAnnotationsLayer } from './viewer/MarginAnnotationsLayer';
import { MobileMoreSheet } from './viewer/MobileMoreSheet';
import { OutlineSidebar } from './viewer/OutlineSidebar';
import { PresentationOverlay } from './viewer/PresentationOverlay';
import { ShortcutsDialog } from './viewer/ShortcutsDialog';
import { StagePopovers } from './viewer/StagePopovers';
import { ViewerDesktopToolbar } from './viewer/ViewerDesktopToolbar';
import { ViewerMobileHeader } from './viewer/ViewerMobileHeader';
import { ViewerStatusBar } from './viewer/ViewerStatusBar';
import {
  MOBILE_BREAKPOINT_QUERY,
  SPLIT_PANE_DEFAULT_PX,
  SPLIT_PANE_MAX_PX,
  SPLIT_PANE_MIN_PX,
  SPLIT_VIEW_MIN_WIDTH_PX,
  assignAcademicAnchors,
  groupCommentThreads,
  hasMarkup,
  initialRenderMode,
  isMobileViewport,
  labelNamelessLinks,
  matchesWideViewport,
  readStoredRulerVisible,
  scrollToLocationHash,
  slideNumberOf,
  writeStoredRulerVisible,
  type DocumentMenuId,
  type ViewerUrlViewState,
} from './viewer/viewerHelpers';

export type { ViewerUrlViewState };

export interface ViewerProps {
  readonly doc: OfficeDocumentIR;
  readonly title: string;
  readonly onClose: () => void;
  readonly display: UseDisplayPreferences;
  /** View state from the URL, applied once when this document mounts. */
  readonly initialViewState?: ViewerUrlViewState;
  /** Called (debounced) when the visual state changes, so the URL can mirror it without new history entries. */
  readonly onViewStateChange?: (state: ViewerUrlViewState) => void;
}

export function Viewer({
  doc,
  title,
  onClose,
  display,
  initialViewState,
  onViewStateChange,
}: ViewerProps) {
  const { highContrast, resolvedTheme, dyslexiaMode } = display;
  const { t, i18n } = useTranslation();

  const stageRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  // Document whose view state was seeded from the URL (or reset on a later doc swap), used to skip the first reset.
  const viewStateDocRef = useRef<OfficeDocumentIR | null>(doc);

  const pendingCommentJumpRef = useRef<string | null>(null);
  const outlineButtonRef = useRef<HTMLButtonElement>(null);
  const inspectorButtonRef = useRef<HTMLButtonElement>(null);
  const displayMenuButtonRef = useRef<HTMLButtonElement>(null);
  const displayPopoverRef = useRef<HTMLDivElement>(null);
  const mobileFindToggleRef = useRef<HTMLButtonElement>(null);
  const mobileMoreButtonRef = useRef<HTMLButtonElement>(null);
  const mobileSheetRef = useRef<HTMLDivElement>(null);
  const notesTriggerRef = useRef<HTMLButtonElement>(null);
  const menuTriggerRefs = useRef<Partial<Record<DocumentMenuId, HTMLButtonElement | null>>>({});

  const [viewerStatus, setViewerStatus] = useState('');
  const viewerStatusTimerRef = useRef<number | null>(null);
  const announceViewer = useCallback((message: string) => {
    setViewerStatus(message);
    if (viewerStatusTimerRef.current !== null) {
      window.clearTimeout(viewerStatusTimerRef.current);
    }
    viewerStatusTimerRef.current = window.setTimeout(() => {
      viewerStatusTimerRef.current = null;
      setViewerStatus('');
    }, 1800);
  }, []);

  const isPresentation = doc.kind === 'presentation';
  const isPdf = doc.kind === 'pdf';
  const flowDoc = doc.kind === 'flow' ? doc : null;
  const [isMobile, setIsMobile] = useState<boolean>(() => isMobileViewport());
  const [mobileFindOpen, setMobileFindOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const pagesMode: RenderMode = isPdf ? 'page-sheet' : 'paginated';
  // Phones default to single-column Reader so documents are immediately readable without pinching;
  // desktop defaults to real Pages (paginated for flow docs, fixed pages for PDFs).
  const [mode, setMode] = useState<RenderMode>(() => initialRenderMode(doc, initialViewState));
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
  const [displayMenuPlacement, setDisplayMenuPlacement] = useState<{
    readonly top: number;
    readonly right: number;
  }>({ top: 0, right: 8 });
  // High Contrast is orthogonal to Light / Dark: it picks the matching high-contrast document palette.
  const renderTheme = (
    highContrast
      ? resolvedTheme === 'dark'
        ? 'high-contrast-dark'
        : 'high-contrast-light'
      : resolvedTheme
  ) as NonNullable<RenderOptions['theme']>;

  const [revisionMode, setRevisionMode] = useState<RevisionViewMode>('final');
  const showMarkup = revisionMode === 'all-markup';
  const docHasMarkup = useMemo(() => hasMarkup(doc), [doc]);
  const integrity = useMemo(() => computeDocumentIntegrity(doc), [doc]);
  const fontSubstitutions = useMemo(() => {
    return buildFontPlan(doc)
      .filter((entry) => entry.source !== 'embedded-odttf' && entry.twinName !== undefined)
      .sort((a, b) => a.requestedName.localeCompare(b.requestedName));
  }, [doc]);
  const integrityLabel =
    integrity.grade === 'verified'
      ? t('viewer.integrity.verified')
      : integrity.grade === 'advisory'
        ? t('viewer.integrity.advisory')
        : t('viewer.integrity.degraded');

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  // Two-line document header: collapsible for extra reading room, with a quiet text menu strip.
  const [headerCollapsed, setHeaderCollapsed] = useState(false);
  const [rulerVisible, setRulerVisible] = useState(readStoredRulerVisible);
  useEffect(() => {
    writeStoredRulerVisible(rulerVisible);
  }, [rulerVisible]);

  // Set document title for Save-as-PDF filename and inject a document-matched `@page` rule
  // so print preview uses the document's exact physical paper size & orientation with zero
  // browser header/footer chrome in Paginated/Slide views (and comfortable margins in Reader).
  useEffect(() => {
    const prevTitle = document.title;
    if (title) {
      document.title = title;
    }
    return () => {
      document.title = prevTitle;
    };
  }, [title]);

  const [openMenu, setOpenMenu] = useState<{
    readonly id: DocumentMenuId;
    readonly top: number;
    readonly left: number;
  } | null>(null);

  // Structure is a third view over the same document: the stage stays mounted but hidden, so Pages and
  // Slides keep their scroll position and the document is not re-parsed when switching back.
  const [structureOpen, setStructureOpen] = useState<boolean>(
    () => initialViewState?.mode === 'structure',
  );
  // Split View: Structure beside the live Pages / Reader / Slides stage (desktop only).
  const [splitOpen, setSplitOpen] = useState(false);
  const [canSplit, setCanSplit] = useState<boolean>(() => matchesWideViewport());
  const [splitWidth, setSplitWidth] = useState(SPLIT_PANE_DEFAULT_PX);
  const [splitDragging, setSplitDragging] = useState(false);
  const splitActive = splitOpen && canSplit && !structureOpen;
  const splitActiveRef = useRef(false);
  splitActiveRef.current = splitActive;
  const structureOpenRef = useRef(structureOpen);
  structureOpenRef.current = structureOpen;

  useEffect(() => {
    let pageRule = '@page { margin: 0.75in; }';
    if (!structureOpen) {
      if (doc.kind === 'presentation') {
        const w = Math.ceil(doc.slideWidthPt > 0 ? doc.slideWidthPt : 720);
        const h = Math.ceil(doc.slideHeightPt > 0 ? doc.slideHeightPt : 405);
        pageRule = `@page { size: ${w}pt ${h}pt; margin: 0; }`;
      } else if (doc.kind === 'pdf' && mode !== 'reflow') {
        const first = doc.pages[0];
        const w = Math.ceil(first && first.widthPt > 0 ? first.widthPt : 612);
        const h = Math.ceil(first && first.heightPt > 0 ? first.heightPt : 792);
        pageRule = `@page { size: ${w}pt ${h}pt; margin: 0; }`;
      } else if (doc.kind === 'flow' && mode !== 'reflow') {
        const setup = doc.sections[0]?.pageSetup;
        const w = Math.ceil(setup && setup.widthPt > 0 ? setup.widthPt : 612);
        const h = Math.ceil(setup && setup.heightPt > 0 ? setup.heightPt : 792);
        pageRule = `@page { size: ${w}pt ${h}pt; margin: 0; }`;
      }
    }
    const styleEl = document.createElement('style');
    styleEl.setAttribute('data-odv-print-page', 'true');
    styleEl.textContent = pageRule;
    document.head.appendChild(styleEl);
    return () => {
      styleEl.remove();
    };
  }, [doc, mode, structureOpen]);

  const spokenHighlightRef = useRef<HTMLElement | null>(null);
  // Last element Read Aloud landed on: keeps repeated identical paragraphs in document order.
  const spokenAfterRef = useRef<Element | null>(null);
  const highlightSpokenRef = useRef<(item: ReadingItem | null) => void>(() => undefined);
  const readAloud = useReadAloud(doc, title, (item) => highlightSpokenRef.current(item));

  const hashScrolledDocRef = useRef<unknown>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const selectionAnchorRef = useRef<SelectionAnchor | null>(null);
  const [focusedWidth, setFocusedWidth] = useState(false);

  const docKey = useMemo(() => computeDocumentKey(doc, title), [doc, title]);

  const toggleInspectorPanel = useCallback((): void => {
    setInspectorOpen((open) => {
      const next = !open;
      if (next) {
        setCommentsOpen(false);
      }
      return next;
    });
  }, []);

  const openNotesPanel = useCallback((): void => {
    setInspectorOpen(false);
    setCommentsOpen(true);
  }, []);

  const toggleNotesPanel = useCallback((): void => {
    setCommentsOpen((open) => {
      const next = !open;
      if (next) {
        setInspectorOpen(false);
      }
      return next;
    });
  }, []);

  const [formResetTick, setFormResetTick] = useState(0);
  const bumpFormResetTick = useCallback((): void => {
    setFormResetTick((tick) => tick + 1);
  }, []);
  const setOutlineRef = useRef<(items: readonly OutlineItem[]) => void>(() => undefined);

  // Mount the document DOM FIRST before first paint so downstream layout effects (fit-to-width
  // zoom, deep-link scroll restoration, PDF forms, scrollspy) see the mounted DOM with zero CLS.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return undefined;
    }
    setRenderError(null);
    try {
      const handle = mountDocument(stage, doc, {
        mode,
        highContrast,
        showMarkup,
        revisionMode,
        theme: renderTheme,
      });
      stage.dataset.docLoaded = 'true';
      setOutlineRef.current(doc.kind === 'pdf' ? buildPdfOutline(doc) : handle.outline);
      labelNamelessLinks(stage);
      assignAcademicAnchors(stage);
      scrollToLocationHash(stage, hashScrolledDocRef, doc);
      return () => {
        delete stage.dataset.docLoaded;
        handle.dispose();
      };
    } catch (error: unknown) {
      setOutlineRef.current([]);
      setRenderError(
        error instanceof Error
          ? t('viewer.render.failedWithReason', { message: error.message })
          : t('viewer.render.failed'),
      );
      return undefined;
    }
  }, [doc, mode, highContrast, renderTheme, dyslexiaMode, revisionMode, showMarkup, formResetTick, t]);

  const pdfForms = usePdfFormState({
    doc,
    docKey,
    title,
    mode,
    stageRef,
    highContrast,
    renderTheme,
    dyslexiaMode,
    formResetTick,
    bumpFormResetTick,
    announceViewer,
  });

  const popovers = useViewerPopovers({ doc, stageRef, workspaceRef });

  const presentation = useViewerPresentation({
    doc,
    mode,
    renderTheme,
    showMarkup,
    initialViewState,
    stageRef,
    workspaceRef,
  });

  const pdfOutline = useMemo(() => (doc.kind === 'pdf' ? buildPdfOutline(doc) : []), [doc]);
  const supportsNotesPanel = flowDoc !== null || isPdf;
  const commentThreads = useMemo(() => groupCommentThreads(flowDoc?.comments), [flowDoc]);
  // The Comments panel holds author comments and highlights/notes only. Footnotes and endnotes stay in the
  // page itself, and pure emoji reactions live as margin pills.
  const documentComments = commentThreads.roots;

  const navigation = useViewerNavigation({
    doc,
    mode,
    setMode,
    structureOpen,
    setStructureOpen,
    revisionMode,
    isMobile,
    isPresentation,
    pagesMode,
    splitActiveRef,
    initialViewState,
    onViewStateChange,
    activeSlideIndex: presentation.activeSlideIndex,
    activeSlideRef: presentation.activeSlideRef,
    jumpToSlide: presentation.jumpToSlide,
    pdfOutline,
    stageRef,
    workspaceRef,
    announceViewer,
  });

  const annotations = useViewerAnnotations({
    doc,
    docKey,
    title,
    mode,
    zoom: navigation.zoom,
    revisionMode,
    renderTheme,
    dyslexiaMode,
    isMobile,
    outlineOpen: navigation.outlineOpen,
    setOutlineOpen: navigation.setOutlineOpen,
    commentsOpen,
    inspectorOpen,
    openNotesPanel,
    selectionAnchorRef,
    stageRef,
    workspaceRef,
    notesTriggerRef,
  });

  const totalNotesCount = documentComments.length + annotations.visibleCommentAnnotations.length;

  const find = useViewerFind({
    doc,
    mode,
    renderTheme,
    revisionMode,
    isMobile,
    setMobileFindOpen,
    mobileFindToggleRef,
    stageRef,
  });

  const stageSelection = useStageSelection({
    doc,
    flowDoc,
    isPdf,
    mode,
    title,
    zoom: navigation.zoom,
    isMobile,
    outlineOpen: navigation.outlineOpen,
    commentsOpen,
    inspectorOpen,
    reactionPickerOpen: annotations.reactionPickerOpen,
    setReactionPickerOpen: annotations.setReactionPickerOpen,
    selectionAnchorRef,
    stageRef,
    workspaceRef,
    handleSlideJump: presentation.handleSlideJump,
    scrollToPdfPage: navigation.scrollToPdfPage,
  });

  const toggleSplitView = useCallback(() => {
    if (!canSplit) {
      return;
    }
    if (structureOpen) {
      // Moving Structure into the side pane: bring the document stage back next to it.
      setStructureOpen(false);
      setSplitOpen(true);
      announceViewer(t('viewer.announce.splitViewOn'));
      return;
    }
    setSplitOpen((open) => {
      announceViewer(open ? t('viewer.announce.splitViewOff') : t('viewer.announce.splitViewOn'));
      return !open;
    });
  }, [announceViewer, canSplit, structureOpen, t]);

  const { resetNavigationForDoc, setOutline } = navigation;
  setOutlineRef.current = setOutline;
  const { resetPopovers } = popovers;
  const { resetAnnotationUiState } = annotations;
  const { resetPresentationForDoc } = presentation;
  const { resetSelectionState } = stageSelection;

  useEffect(() => {
    // The first run for this document keeps the view state seeded from the URL; later doc swaps reset it.
    const seededFromUrl = viewStateDocRef.current === doc;
    viewStateDocRef.current = doc;
    resetNavigationForDoc(doc, seededFromUrl);
    resetPresentationForDoc(doc, seededFromUrl);
    setRevisionMode('final');
    resetPopovers();
    setCommentsOpen(false);
    pendingCommentJumpRef.current = null;
    setCompareOpen(false);
    setFocusedWidth(false);
    resetSelectionState();
    resetAnnotationUiState();
  }, [
    doc,
    resetAnnotationUiState,
    resetNavigationForDoc,
    resetPopovers,
    resetPresentationForDoc,
    resetSelectionState,
  ]);

  useEffect(() => {
    return () => {
      if (viewerStatusTimerRef.current !== null) {
        window.clearTimeout(viewerStatusTimerRef.current);
      }
    };
  }, []);

  // Reading width: constrain the reflow column to ~68ch for long-form reading. Stage attributes
  // survive re-mounts, so this only needs to track the mode and the toggle.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    if ((doc.kind === 'flow' || doc.kind === 'pdf') && mode === 'reflow' && focusedWidth) {
      stage.dataset.readingWidth = 'focused';
    } else {
      delete stage.dataset.readingWidth;
    }
  }, [doc, mode, focusedWidth]);

  function findSelectedPdfText(): void {
    find.findSelectedText(stageSelection.pdfSelection?.cleanText ?? '');
  }

  useEffect(() => {
    void ensureMetricFontsForDocument(doc);
  }, [doc]);

  useEffect(() => {
    const commentId = pendingCommentJumpRef.current;
    if (commentId === null || !showMarkup) {
      return;
    }
    pendingCommentJumpRef.current = null;
    const frame = window.requestAnimationFrame(() => {
      const stage = stageRef.current;
      if (!stage) {
        return;
      }
      const target =
        stage.querySelector<HTMLElement>(`#odv-comment-${CSS.escape(commentId)}`) ??
        stage.querySelector<HTMLElement>(`#odv-comment-ref-${CSS.escape(commentId)}`);
      target?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [showMarkup, doc, mode, renderTheme]);

  // Keep mobile shell state reactive across viewport resizes / orientation changes.
  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }
    const mql = window.matchMedia(MOBILE_BREAKPOINT_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      setIsMobile(event.matches);
      if (!event.matches) {
        setMobileFindOpen(false);
        setMobileMenuOpen(false);
      }
    };
    setIsMobile(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (isMobile) {
      setOpenMenu(null);
    }
  }, [isMobile]);

  const computeDisplayMenuPlacement = useCallback(() => {
    const button = displayMenuButtonRef.current;
    if (button === null) {
      return;
    }
    const rect = button.getBoundingClientRect();
    const maxRight = Math.max(8, window.innerWidth - 296 - 8);
    setDisplayMenuPlacement({
      top: Math.round(rect.bottom + 6),
      right: Math.min(maxRight, Math.max(8, Math.round(window.innerWidth - rect.right))),
    });
  }, []);

  const openDisplayMenu = useCallback(() => {
    computeDisplayMenuPlacement();
    setDisplayMenuOpen(true);
  }, [computeDisplayMenuPlacement]);

  const toggleDisplayMenu = useCallback(() => {
    setDisplayMenuOpen((open) => {
      if (!open) {
        computeDisplayMenuPlacement();
      }
      return !open;
    });
  }, [computeDisplayMenuPlacement]);

  function jumpToComment(commentId: string): void {
    popovers.closeNotePopover(false);
    if (isMobileViewport()) {
      navigation.setOutlineOpen(false);
    }
    if (revisionMode !== 'all-markup') {
      pendingCommentJumpRef.current = commentId;
      setRevisionMode('all-markup');
      return;
    }
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    const target =
      stage.querySelector<HTMLElement>(`#odv-comment-${CSS.escape(commentId)}`) ??
      stage.querySelector<HTMLElement>(`#odv-comment-ref-${CSS.escape(commentId)}`);
    target?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
  }

  // Read Aloud ↔ document sync: the spoken element is outlined and kept in view (no focus move, so the screen
  // reader never competes with the narration). While Structure is full-screen the tree row carries the highlight.
  highlightSpokenRef.current = (item: ReadingItem | null) => {
    const previous = spokenHighlightRef.current;
    if (previous !== null) {
      previous.removeAttribute('data-odv-read-aloud');
      spokenHighlightRef.current = null;
    }
    const stage = stageRef.current;
    if (item === null) {
      spokenAfterRef.current = null;
    }
    if (item === null || stage === null || structureOpenRef.current) {
      return;
    }
    if (isPresentation) {
      const slideNum = slideNumberOf(item.node);
      if (slideNum !== null && slideNum - 1 !== presentation.activeSlideRef.current) {
        presentation.jumpToSlide(slideNum - 1);
      }
    }
    const resolve = (attemptsLeft: number): void => {
      const el = locateStructureNode(stage, item.node, spokenAfterRef.current);
      if (el === null) {
        if (attemptsLeft > 0) {
          window.requestAnimationFrame(() => resolve(attemptsLeft - 1));
        }
        return;
      }
      const target = structureScrollTarget(el);
      target.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
      if (isContainerTarget(target)) {
        return;
      }
      target.setAttribute('data-odv-read-aloud', 'true');
      spokenHighlightRef.current = target;
      spokenAfterRef.current = target;
    };
    resolve(isPresentation ? 20 : 0);
  };

  // Announce Read Aloud outcomes (finished / unsupported / error) politely when no strip is on screen.
  useEffect(() => {
    if (readAloud.status === null || structureOpen || splitActive) {
      return;
    }
    const key =
      readAloud.status === 'unsupported'
        ? 'structure.readAloud.unsupported'
        : readAloud.status === 'ended'
          ? 'structure.readAloud.ended'
          : readAloud.status === 'empty'
            ? 'structure.readAloud.empty'
            : 'structure.readAloud.error';
    announceViewer(t(key));
  }, [announceViewer, readAloud.status, splitActive, structureOpen, t]);

  // Split View needs a wide window; fall back to the full Structure / document views below 960px.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const query = window.matchMedia(`(min-width: ${SPLIT_VIEW_MIN_WIDTH_PX}px)`);
    const update = () => setCanSplit(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  useViewerKeyboard({
    doc,
    docHasMarkup,
    mode,
    zoom: navigation.zoom,
    structureOpen,
    isMobile,
    mobileFindOpen,
    mobileMenuOpen,
    openMenu,
    displayMenuOpen,
    reactionPickerOpen: annotations.reactionPickerOpen,
    xrefPreview: popovers.xrefPreview,
    compareOpen,
    shortcutsOpen,
    presentationOpen: presentation.presentationOpen,
    commentsOpen,
    inspectorOpen,
    stageRef,
    findInputRef: find.findInputRef,
    mobileMoreButtonRef,
    mobileFindToggleRef,
    menuTriggerRefs,
    displayMenuButtonRef,
    addReactionButtonRef: annotations.addReactionButtonRef,
    annPopAnchorRef: annotations.annPopAnchorRef,
    mathAnchorRef: popovers.mathAnchorRef,
    popoverAnchorRef: popovers.popoverAnchorRef,
    notesTriggerRef,
    inspectorButtonRef,
    readAloud,
    focusFindBar: find.focusFindBar,
    setMobileFindOpen,
    setMobileMenuOpen,
    setShortcutsOpen,
    setOpenMenu,
    setDisplayMenuOpen,
    setReactionPickerOpen: annotations.setReactionPickerOpen,
    setRevisionMode,
    setStructureOpen,
    setFitToWidth: navigation.setFitToWidth,
    setManualZoom: navigation.setManualZoom,
    setCommentsOpen,
    setInspectorOpen,
    announceViewer,
    toggleInspectorPanel,
    selectRenderMode: navigation.selectRenderMode,
    selectStructureView: navigation.selectStructureView,
    stepPlayback: presentation.stepPlayback,
    exitPresentation: presentation.exitPresentation,
    closeAnnotationPopover: annotations.closeAnnotationPopover,
    closeMathPopover: popovers.closeMathPopover,
    closeXrefPreview: popovers.closeXrefPreview,
    closeNotePopover: popovers.closeNotePopover,
  });

  function downloadHtmlExport(): void {
    const html = exportSelfContainedHtml(doc, {
      title,
      mode: 'page-sheet',
      theme: 'light',
      revisionMode,
      notes: annotations.archivalReaderNotes,
    });
    downloadTextFile(`${exportFileBasename(title)}-archival.html`, html, 'text/html;charset=utf-8');
  }

  /** UI-language labels are embedded only when the UI language matches the document language (the export carries one `lang`). */
  function accessibleExportLabels(): Partial<AccessibleExportLabels> | undefined {
    const primary = (tag: string): string => tag.toLowerCase().split(/[-_]/)[0] ?? '';
    const docLang = doc.metadata.language ?? 'en';
    if (primary(docLang) !== primary(i18n.resolvedLanguage ?? i18n.language ?? 'en')) {
      return undefined;
    }
    return {
      skipToMain: t('viewer.accessibleExport.skipToMain'),
      tableOfContents: t('viewer.accessibleExport.tableOfContents'),
      notes: t('viewer.accessibleExport.notes'),
      backToReference: t('viewer.accessibleExport.backToReference'),
      page: t('viewer.accessibleExport.page'),
      slide: t('viewer.accessibleExport.slide'),
      speakerNotes: t('viewer.accessibleExport.speakerNotes'),
      untitled: t('viewer.accessibleExport.untitled'),
      category: t('viewer.accessibleExport.category'),
      pageList: t('viewer.accessibleExport.pageList'),
      hiddenSlide: t('viewer.accessibleExport.hiddenSlide'),
    };
  }

  function downloadAccessibleHtmlExport(): void {
    const labels = accessibleExportLabels();
    const html = renderAccessibleHtmlDocument(doc, {
      title,
      ...(labels !== undefined ? { labels } : {}),
    });
    downloadBlobFile(
      `${exportFileBasename(title)}-accessible.html`,
      new Blob([html], { type: 'text/html;charset=utf-8' }),
    );
    announceViewer(t('viewer.announce.accessibleHtmlExported'));
  }

  function downloadEpubExport(): void {
    const labels = accessibleExportLabels();
    const bytes = exportAccessibleEpub(doc, {
      title,
      ...(labels !== undefined ? { labels } : {}),
    });
    downloadBlobFile(
      `${exportFileBasename(title)}.epub`,
      new Blob([bytes as BlobPart], { type: 'application/epub+zip' }),
    );
    announceViewer(t('viewer.announce.epubExported'));
  }

  function downloadMarkdownExport(): void {
    const markdown =
      doc.kind === 'pdf'
        ? pdfToMarkdown(doc, { includeFrontmatter: true })
        : exportDocumentToMarkdown(doc, { revisionMode, includeFrontmatter: true });
    if (markdown === null || markdown === undefined) {
      return;
    }
    downloadTextFile(`${exportFileBasename(title)}.md`, markdown, 'text/markdown;charset=utf-8');
  }

  async function copyDocumentAsMarkdown(): Promise<void> {
    const markdown = documentToMarkdown(doc);
    if (markdown.trim() === '') {
      return;
    }
    const copied = await copyTextToClipboard(markdown);
    annotations.announceAnnotation(
      copied ? t('viewer.announce.copiedMarkdown') : t('viewer.copy.markdownFailed'),
    );
  }

  async function copySelectionAsMarkdown(): Promise<void> {
    const stage = stageRef.current;
    if (stage === null) {
      return;
    }
    let markdown = '';
    if (isPdf && mode !== 'reflow') {
      const smart = extractIntelligentPdfSelection(
        stage,
        window.getSelection(),
        doc.metadata.title ?? title,
      );
      if (smart !== null) {
        markdown = semanticHtmlToMarkdown(smart.cleanHtml) || smart.cleanText;
      }
    } else {
      const clean = extractCleanDocumentCopy(stage, window.getSelection());
      if (clean !== null) {
        markdown = semanticHtmlToMarkdown(clean.html) || clean.text;
      }
    }
    if (markdown.trim() === '') {
      markdown = stageSelection.selectionStats?.text ?? '';
    }
    if (markdown.trim() === '') {
      return;
    }
    const copied = await copyTextToClipboard(markdown);
    annotations.announceAnnotation(
      copied ? t('viewer.announce.copiedSelectionMarkdown') : t('viewer.copy.markdownFailed'),
    );
  }

  useEffect(() => {
    const totalUnits =
      doc.kind === 'presentation'
        ? doc.slides.length
        : doc.kind === 'pdf'
          ? doc.pages.length
          : (navigation.pageTelemetry?.total ?? doc.sections.length);
    const currentUnit =
      doc.kind === 'presentation'
        ? presentation.activeSlideIndex + 1
        : (navigation.pageTelemetry?.current ?? 1);
    return registerViewerWebMcpTools({
      fileName: title,
      doc,
      pageCount: Math.max(1, totalUnits),
      currentPage: currentUnit,
      mode: mode === 'reflow' ? 'reader' : 'pages',
      outline: navigation.outline.map((item) => ({ id: item.id, text: item.text, level: item.level })),
      annotations: annotations.readerAnnotations.map((a) => ({
        id: a.id,
        quote: a.quote,
        note: a.note,
        color: a.color,
        ...(a.reaction !== undefined ? { reaction: a.reaction } : {}),
      })),
      onNavigatePage: (pageNum) => {
        if (isPresentation) {
          presentation.jumpToSlide(pageNum - 1);
        } else {
          navigation.jumpToDocumentPage(pageNum);
        }
      },
      onSetMode: (nextMode) => {
        navigation.selectRenderMode(nextMode === 'reader' ? 'reflow' : pagesMode);
      },
      onJumpToHeading: (id) => {
        navigation.jumpToOutline(id);
      },
    });
  }, [
    annotations.readerAnnotations,
    doc,
    isPdf,
    isPresentation,
    mode,
    navigation.jumpToDocumentPage,
    navigation.jumpToOutline,
    navigation.outline,
    navigation.pageTelemetry,
    navigation.selectRenderMode,
    pagesMode,
    presentation.activeSlideIndex,
    presentation.jumpToSlide,
    title,
  ]);

  function openFontsInInspector(): void {
    setInspectorOpen(true);
    setCommentsOpen(false);
    requestAnimationFrame(() => {
      document.getElementById('odv-inspector-fonts')?.scrollIntoView({
        behavior: preferredScrollBehavior(),
        block: 'start',
      });
    });
  }

  const toggleShowAnnotationsFromMenu = useCallback((): void => {
    annotations.setShowAnnotations((on) => {
      const next = !on;
      if (!next) {
        setCommentsOpen(false);
        annotations.setAnnPopover(null);
      }
      return next;
    });
  }, [annotations]);

  const toggleShowAnnotationsFromPanel = useCallback((): void => {
    annotations.setShowAnnotations((on) => {
      const next = !on;
      if (!next) {
        annotations.setAnnPopover(null);
      }
      return next;
    });
  }, [annotations]);

  const showRuler =
    !isMobile && !isPresentation && !structureOpen && mode !== 'reflow' && rulerVisible;

  const singleSlideSwipeActive =
    isPresentation &&
    presentation.slideView === 'single' &&
    !presentation.presentationOpen &&
    doc.kind === 'presentation' &&
    doc.slides.length > 0;

  return (
    <div className={styles.viewer}>
      <a href="#odv-document-workspace" className="skip-link no-print">
        Skip to document
      </a>
      <div className="visually-hidden" role="status" aria-live="polite" data-testid="annotation-status">
        {annotations.annotationStatus}
      </div>
      <div className="visually-hidden" role="status" aria-live="polite" data-testid="viewer-status">
        {viewerStatus}
      </div>

      {isMobile ? (
        <ViewerMobileHeader
          title={title}
          workspaceScrolled={navigation.workspaceScrolled}
          integrity={integrity}
          integrityLabel={integrityLabel}
          selectionStats={stageSelection.selectionStats}
          outlineOpen={navigation.outlineOpen}
          inspectorOpen={inspectorOpen}
          mobileFindOpen={mobileFindOpen}
          mobileMenuOpen={mobileMenuOpen}
          findQuery={find.findQuery}
          countLabel={find.countLabel}
          findMatchCase={find.findMatchCase}
          findWholeWord={find.findWholeWord}
          matchCount={find.matchCount}
          mobileFindToggleRef={mobileFindToggleRef}
          outlineButtonRef={outlineButtonRef}
          inspectorButtonRef={inspectorButtonRef}
          mobileMoreButtonRef={mobileMoreButtonRef}
          findInputRef={find.findInputRef}
          onClose={onClose}
          setMobileFindOpen={setMobileFindOpen}
          setOutlineOpen={navigation.setOutlineOpen}
          toggleInspectorPanel={toggleInspectorPanel}
          setMobileMenuOpen={setMobileMenuOpen}
          setFindQuery={find.setFindQuery}
          handleFindKeyDown={find.handleFindKeyDown}
          setFindMatchCase={find.setFindMatchCase}
          setFindWholeWord={find.setFindWholeWord}
          jumpToMatch={find.jumpToMatch}
        />
      ) : (
        <ViewerDesktopToolbar
          doc={doc}
          flowDoc={flowDoc}
          isPdf={isPdf}
          isPresentation={isPresentation}
          title={title}
          headerCollapsed={headerCollapsed}
          setHeaderCollapsed={setHeaderCollapsed}
          mode={mode}
          pagesMode={pagesMode}
          structureOpen={structureOpen}
          setStructureOpen={setStructureOpen}
          canSplit={canSplit}
          splitActive={splitActive}
          toggleSplitView={toggleSplitView}
          outlineOpen={navigation.outlineOpen}
          onToggleOutline={navigation.toggleOutlinePanel}
          zoom={navigation.zoom}
          fitToWidth={navigation.fitToWidth}
          effectiveFitToWidth={navigation.effectiveFitToWidth}
          manualZoom={navigation.manualZoom}
          stepZoom={navigation.stepZoom}
          setFitToWidth={navigation.setFitToWidth}
          setManualZoom={navigation.setManualZoom}
          slideView={presentation.slideView}
          setSlideView={presentation.setSlideView}
          presentationOpen={presentation.presentationOpen}
          customShowName={presentation.customShowName}
          setCustomShowName={presentation.setCustomShowName}
          jumpToSlide={presentation.jumpToSlide}
          enterPresentation={presentation.enterPresentation}
          docHasMarkup={docHasMarkup}
          revisionMode={revisionMode}
          setRevisionMode={setRevisionMode}
          hasEditablePdfForms={pdfForms.hasEditablePdfForms}
          hasFillablePdf={pdfForms.hasFillablePdf}
          pdfFormValues={pdfForms.pdfFormValues}
          downloadFilledPdf={pdfForms.downloadFilledPdf}
          resetPdfForm={pdfForms.resetPdfForm}
          exportPdfFormData={pdfForms.exportPdfFormData}
          supportsNotesPanel={supportsNotesPanel}
          totalNotesCount={totalNotesCount}
          commentsOpen={commentsOpen}
          toggleNotesPanel={toggleNotesPanel}
          inspectorOpen={inspectorOpen}
          toggleInspectorPanel={toggleInspectorPanel}
          showAnnotations={annotations.showAnnotations}
          onToggleShowAnnotations={toggleShowAnnotationsFromMenu}
          rulerVisible={rulerVisible}
          setRulerVisible={setRulerVisible}
          readAloud={readAloud}
          readerAnnotations={annotations.readerAnnotations}
          selectionStats={stageSelection.selectionStats}
          pdfSelection={stageSelection.pdfSelection}
          highlightSelection={annotations.highlightSelection}
          openAnnotationComposer={annotations.openAnnotationComposer}
          copySelectionAsMarkdown={copySelectionAsMarkdown}
          handleCopySelection={stageSelection.handleCopySelection}
          findSelectedPdfText={findSelectedPdfText}
          exportAnnotationsW3c={annotations.exportAnnotationsW3c}
          exportAnnotationsMarkdownFile={annotations.exportAnnotationsMarkdownFile}
          copyDocumentAsMarkdown={copyDocumentAsMarkdown}
          downloadHtmlExport={downloadHtmlExport}
          downloadMarkdownExport={downloadMarkdownExport}
          downloadAccessibleHtmlExport={downloadAccessibleHtmlExport}
          downloadEpubExport={downloadEpubExport}
          compareOpen={compareOpen}
          setCompareOpen={setCompareOpen}
          setShortcutsOpen={setShortcutsOpen}
          displayMenuOpen={displayMenuOpen}
          highContrast={highContrast}
          dyslexiaMode={dyslexiaMode}
          openDisplayMenu={openDisplayMenu}
          toggleDisplayMenu={toggleDisplayMenu}
          findQuery={find.findQuery}
          setFindQuery={find.setFindQuery}
          findMatchCase={find.findMatchCase}
          setFindMatchCase={find.setFindMatchCase}
          findWholeWord={find.findWholeWord}
          setFindWholeWord={find.setFindWholeWord}
          matchCount={find.matchCount}
          countLabel={find.countLabel}
          handleFindKeyDown={find.handleFindKeyDown}
          jumpToMatch={find.jumpToMatch}
          selectRenderMode={navigation.selectRenderMode}
          selectStructureView={navigation.selectStructureView}
          openMenu={openMenu}
          setOpenMenu={setOpenMenu}
          menuTriggerRefs={menuTriggerRefs}
          importInputRef={annotations.importInputRef}
          notesTriggerRef={notesTriggerRef}
          displayMenuButtonRef={displayMenuButtonRef}
          presentButtonRef={presentation.presentButtonRef}
          outlineButtonRef={outlineButtonRef}
          findInputRef={find.findInputRef}
          workspaceRef={workspaceRef}
          onClose={onClose}
        />
      )}

      {isMobile && mobileMenuOpen && (
        <MobileMoreSheet
          doc={doc}
          flowDoc={flowDoc}
          isPdf={isPdf}
          isPresentation={isPresentation}
          mode={mode}
          pagesMode={pagesMode}
          structureOpen={structureOpen}
          zoom={navigation.zoom}
          fitToWidth={navigation.fitToWidth}
          manualZoom={navigation.manualZoom}
          slideView={presentation.slideView}
          presentationOpen={presentation.presentationOpen}
          customShowName={presentation.customShowName}
          docHasMarkup={docHasMarkup}
          revisionMode={revisionMode}
          selectionStats={stageSelection.selectionStats}
          highContrast={highContrast}
          dyslexiaMode={dyslexiaMode}
          supportsNotesPanel={supportsNotesPanel}
          totalNotesCount={totalNotesCount}
          mobileSheetRef={mobileSheetRef}
          mobileMoreButtonRef={mobileMoreButtonRef}
          presentButtonRef={presentation.presentButtonRef}
          workspaceRef={workspaceRef}
          setMobileMenuOpen={setMobileMenuOpen}
          selectRenderMode={navigation.selectRenderMode}
          selectStructureView={navigation.selectStructureView}
          setStructureOpen={setStructureOpen}
          stepZoom={navigation.stepZoom}
          setFitToWidth={navigation.setFitToWidth}
          setManualZoom={navigation.setManualZoom}
          setSlideView={presentation.setSlideView}
          enterPresentation={presentation.enterPresentation}
          setCustomShowName={presentation.setCustomShowName}
          jumpToSlide={presentation.jumpToSlide}
          setRevisionMode={setRevisionMode}
          highlightSelection={annotations.highlightSelection}
          openAnnotationComposer={annotations.openAnnotationComposer}
          setDisplayMenuOpen={setDisplayMenuOpen}
          openNotesPanel={openNotesPanel}
          setCompareOpen={setCompareOpen}
        />
      )}

      {displayMenuOpen && (
        <DisplayPopover
          isMobile={isMobile}
          displayMenuPlacement={displayMenuPlacement}
          displayPopoverRef={displayPopoverRef}
          displayMenuButtonRef={displayMenuButtonRef}
          display={display}
          zoom={navigation.zoom}
          effectiveFitToWidth={navigation.effectiveFitToWidth}
          manualZoom={navigation.manualZoom}
          isPresentation={isPresentation}
          rulerVisible={rulerVisible}
          flowDoc={flowDoc}
          isPdf={isPdf}
          mode={mode}
          focusedWidth={focusedWidth}
          computeDisplayMenuPlacement={computeDisplayMenuPlacement}
          setDisplayMenuOpen={setDisplayMenuOpen}
          stepZoom={navigation.stepZoom}
          setFitToWidth={navigation.setFitToWidth}
          setManualZoom={navigation.setManualZoom}
          setRulerVisible={setRulerVisible}
          setFocusedWidth={setFocusedWidth}
          setShortcutsOpen={setShortcutsOpen}
        />
      )}

      <div className={styles.body}>
        {navigation.outlineOpen && (
          <OutlineSidebar
            doc={doc}
            isPresentation={isPresentation}
            isPdf={isPdf}
            outline={navigation.outline}
            activeSlideIndex={presentation.activeSlideIndex}
            activeHeadingId={navigation.activeHeadingId}
            outlineButtonRef={outlineButtonRef}
            onCollapse={navigation.collapseOutlinePanel}
            onJumpToSlide={presentation.jumpToSlide}
            onJumpToOutline={navigation.jumpToOutline}
          />
        )}

        <div className={styles.workspaceShell}>
          {!navigation.outlineOpen && !isMobile && (
            <button
              type="button"
              className={`${styles.outlineReopenButton} no-print`}
              aria-label={t('viewer.outline.show')}
              title={t('viewer.outline.showTitle')}
              onClick={() => {
                navigation.reopenOutlinePanel();
                requestAnimationFrame(() => {
                  outlineButtonRef.current?.focus();
                });
              }}
            >
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
                <path
                  d="M3 4.5h12M3 9h12M3 13.5h7"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          )}
          {showRuler && <WorkspaceRuler scale={navigation.zoom / 100} />}
          <main
            id="odv-document-workspace"
            ref={workspaceRef}
            className={styles.workspace}
            aria-label={t('viewer.document.label')}
            tabIndex={0}
            data-fit-width={navigation.effectiveFitToWidth ? 'true' : undefined}
            data-render-mode={mode}
            data-structure-open={structureOpen ? 'true' : undefined}
            data-zoom-over={navigation.zoom > 100 ? 'true' : undefined}
            onTouchStart={singleSlideSwipeActive ? presentation.handlePresentationTouchStart : undefined}
            onTouchEnd={
              singleSlideSwipeActive
                ? (event) => presentation.handlePresentationTouchEnd(event, false)
                : undefined
            }
          >
            {renderError !== null && (
              <div role="alert" className={styles.alert}>
                {renderError}
              </div>
            )}
            {doc.kind === 'pdf' && doc.hasDynamicXfa === true && !pdfForms.xfaNoticeDismissed && (
              <div role="status" className={styles.xfaNotice} data-testid="xfa-notice">
                <div className={styles.xfaNoticeBody}>
                  <strong className={styles.xfaNoticeTitle}>{t('viewer.xfa.title')}</strong>
                  <span>{t('viewer.xfa.body')}</span>
                </div>
                <button
                  type="button"
                  className={styles.xfaNoticeDismiss}
                  data-testid="xfa-notice-dismiss"
                  aria-label={t('viewer.xfa.dismiss')}
                  onClick={() => pdfForms.setXfaNoticeDismissed(true)}
                >
                  <span aria-hidden="true">×</span>
                </button>
              </div>
            )}
            {structureOpen && (
              <StructureView
                doc={doc}
                title={title}
                onJumpToTarget={navigation.jumpToStructureNode}
                {...(isMobile ? {} : { onToggleSplit: toggleSplitView })}
                splitAvailable={canSplit}
                readAloud={readAloud}
              />
            )}
            {isPresentation &&
              !structureOpen &&
              presentation.slideView === 'single' &&
              !presentation.presentationOpen &&
              doc.kind === 'presentation' &&
              doc.slides.length > 0 && (
                <div
                  className={`${styles.slideControls} no-print`}
                  role="group"
                  aria-label={t('viewer.toolbar.slideNavigation')}
                >
                  <button
                    type="button"
                    className={styles.button}
                    disabled={presentation.sequencePos <= 0}
                    onClick={() => presentation.stepPlayback(-1, false)}
                  >
                    <span aria-hidden="true">← </span>Previous
                  </button>
                  <span className={styles.slideCounter} aria-live="polite">
                    {t('viewer.present.slideOf', {
                      current: presentation.sequencePos + 1,
                      total: presentation.sequence.length,
                    })}
                  </span>
                  <button
                    type="button"
                    className={styles.button}
                    disabled={presentation.sequencePos >= presentation.sequence.length - 1}
                    onClick={() => presentation.stepPlayback(1, false)}
                  >
                    Next<span aria-hidden="true"> →</span>
                  </button>
                </div>
              )}
            <div
              className={styles.zoomFrame}
              data-fit-width={navigation.effectiveFitToWidth ? 'true' : undefined}
              style={structureOpen ? { display: 'none' } : { zoom: navigation.zoom / 100 }}
            >
              <div
                ref={stageRef}
                className={styles.stage}
                data-testid="document-stage"
                data-hide-annotations={!annotations.showAnnotations ? 'true' : undefined}
                onClick={stageSelection.handleStageClick}
                onKeyDown={presentation.handleSlideJump}
                onCopy={stageSelection.handleStageCopy}
                onMouseMove={stageSelection.handleStageMouseMove}
              />
            </div>
            <span className="visually-hidden" role="status" aria-live="polite">
              {stageSelection.selectionCopyState === 'copied'
                ? t('viewer.common.copiedToClipboard')
                : stageSelection.selectionCopyState === 'failed'
                  ? t('viewer.copy.failed')
                  : ''}
            </span>
            <MarginAnnotationsLayer
              isMobile={isMobile}
              marginSelectionPos={stageSelection.marginSelectionPos}
              reactionPickerOpen={annotations.reactionPickerOpen}
              addReactionButtonRef={annotations.addReactionButtonRef}
              reactionPills={annotations.reactionPills}
              marginItems={annotations.marginItems}
              setReactionPickerOpen={annotations.setReactionPickerOpen}
              reactToSelection={annotations.reactToSelection}
              openAnnotationComposer={annotations.openAnnotationComposer}
              activateReactionPill={annotations.activateReactionPill}
              openMarginAnnotationCard={annotations.openMarginAnnotationCard}
            />
          </main>
          {!structureOpen && !splitActive && (readAloud.state === 'playing' || readAloud.state === 'paused') && (
            <div className={`${viewerStyles.readAloudDock} no-print`} data-testid="read-aloud-dock">
              <ReadAloudStrip api={readAloud} floating />
            </div>
          )}
        </div>

        {splitActive && (
          <aside
            className={`${viewerStyles.splitPane} no-print`}
            style={{ width: splitWidth }}
            aria-label={t('viewer.splitPane.label')}
            data-testid="split-pane"
          >
            <div
              className={viewerStyles.splitHandle}
              role="separator"
              aria-orientation="vertical"
              aria-label={t('viewer.splitPane.resize')}
              aria-valuemin={SPLIT_PANE_MIN_PX}
              aria-valuemax={SPLIT_PANE_MAX_PX}
              aria-valuenow={splitWidth}
              tabIndex={0}
              data-dragging={splitDragging ? 'true' : undefined}
              data-testid="split-resize-handle"
              onKeyDown={(event) => {
                const step = event.shiftKey ? 48 : 16;
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                  event.preventDefault();
                  event.stopPropagation();
                  // The pane is on the right edge: moving the divider left widens it.
                  const delta = event.key === 'ArrowLeft' ? step : -step;
                  setSplitWidth((w) => Math.min(SPLIT_PANE_MAX_PX, Math.max(SPLIT_PANE_MIN_PX, w + delta)));
                }
              }}
              onPointerDown={(event) => {
                event.preventDefault();
                const startX = event.clientX;
                const startWidth = splitWidth;
                const handle = event.currentTarget;
                handle.setPointerCapture?.(event.pointerId);
                setSplitDragging(true);
                const move = (ev: PointerEvent) => {
                  const next = startWidth + (startX - ev.clientX);
                  setSplitWidth(Math.min(SPLIT_PANE_MAX_PX, Math.max(SPLIT_PANE_MIN_PX, next)));
                };
                const up = () => {
                  setSplitDragging(false);
                  window.removeEventListener('pointermove', move);
                  window.removeEventListener('pointerup', up);
                  window.removeEventListener('pointercancel', up);
                };
                window.addEventListener('pointermove', move);
                window.addEventListener('pointerup', up);
                window.addEventListener('pointercancel', up);
              }}
            />
            <div className={viewerStyles.splitContent}>
              <StructureView
                doc={doc}
                title={title}
                variant="split"
                onJumpToTarget={navigation.jumpToStructureNode}
                onToggleSplit={toggleSplitView}
                splitAvailable={canSplit}
                readAloud={readAloud}
              />
            </div>
          </aside>
        )}

        {commentsOpen && supportsNotesPanel && (
          <CommentsPanel
            totalNotesCount={totalNotesCount}
            showAnnotations={annotations.showAnnotations}
            readerAnnotations={annotations.readerAnnotations}
            visibleCommentAnnotations={annotations.visibleCommentAnnotations}
            documentComments={documentComments}
            commentThreads={commentThreads}
            selectionStats={stageSelection.selectionStats}
            draftAnchor={annotations.draftAnchor}
            draftColor={annotations.draftColor}
            draftNote={annotations.draftNote}
            editingAnnotationId={annotations.editingAnnotationId}
            editColor={annotations.editColor}
            editNote={annotations.editNote}
            annotationStatus={annotations.annotationStatus}
            composerTextareaRef={annotations.composerTextareaRef}
            importInputRef={annotations.importInputRef}
            notesTriggerRef={notesTriggerRef}
            onToggleShowAnnotations={toggleShowAnnotationsFromPanel}
            onClose={() => setCommentsOpen(false)}
            setDraftColor={annotations.setDraftColor}
            setDraftNote={annotations.setDraftNote}
            saveDraftAnnotation={annotations.saveDraftAnnotation}
            closeComposer={annotations.closeComposer}
            highlightSelection={annotations.highlightSelection}
            openAnnotationComposer={annotations.openAnnotationComposer}
            startEditingAnnotation={annotations.startEditingAnnotation}
            setEditColor={annotations.setEditColor}
            setEditNote={annotations.setEditNote}
            saveEditedAnnotation={annotations.saveEditedAnnotation}
            setEditingAnnotationId={annotations.setEditingAnnotationId}
            deleteAnnotation={annotations.deleteAnnotation}
            jumpToAnnotation={annotations.jumpToAnnotation}
            jumpToComment={jumpToComment}
            exportAnnotations={annotations.exportAnnotations}
            exportAnnotationsW3c={annotations.exportAnnotationsW3c}
            copyAnnotationsMarkdown={annotations.copyAnnotationsMarkdown}
            importAnnotations={annotations.importAnnotations}
          />
        )}

        {inspectorOpen && (
          <aside className={`${styles.inspector} no-print`} aria-label={t('viewer.toolbar.inspectorPanel')}>
            <div className={styles.panelHeader}>
              <h2 className={styles.panelTitle}>{t('viewer.toolbar.inspector')}</h2>
              <button
                type="button"
                className={`${styles.button} ${styles.iconButton ?? ''}`}
                aria-label={t('viewer.inspector.hide')}
                onClick={() => {
                  setInspectorOpen(false);
                  requestAnimationFrame(() => {
                    inspectorButtonRef.current?.focus();
                  });
                }}
              >
                ×
              </button>
            </div>
            <Inspector
              doc={doc}
              documentTitle={title}
              integrity={integrity}
              revisionMode={revisionMode}
              readerNotes={annotations.archivalReaderNotes}
            />
          </aside>
        )}
      </div>

      <ViewerStatusBar
        doc={doc}
        isMobile={isMobile}
        isPresentation={isPresentation}
        mode={mode}
        structureOpen={structureOpen}
        activeSlideIndex={presentation.activeSlideIndex}
        pageTelemetry={navigation.pageTelemetry}
        zoom={navigation.zoom}
        fitToWidth={navigation.fitToWidth}
        manualZoom={navigation.manualZoom}
        integrity={integrity}
        integrityLabel={integrityLabel}
        inspectorOpen={inspectorOpen}
        fontSubstitutions={fontSubstitutions}
        inspectorButtonRef={inspectorButtonRef}
        setFitToWidth={navigation.setFitToWidth}
        setManualZoom={navigation.setManualZoom}
        jumpToSlide={presentation.jumpToSlide}
        jumpToDocumentPage={navigation.jumpToDocumentPage}
        openFontsInInspector={openFontsInInspector}
        toggleInspectorPanel={toggleInspectorPanel}
        setShortcutsOpen={setShortcutsOpen}
      />

      <StagePopovers
        xrefPreview={popovers.xrefPreview}
        xrefPreviewRef={popovers.xrefPreviewRef}
        notePopover={popovers.notePopover}
        noteCopyState={popovers.noteCopyState}
        popoverRef={popovers.popoverRef}
        closeNotePopover={popovers.closeNotePopover}
        stepNotePopover={popovers.stepNotePopover}
        copyNotePopoverText={popovers.copyNotePopoverText}
        jumpToNote={popovers.jumpToNote}
        annPopover={annotations.annPopover}
        activeAnnotation={annotations.activeAnnotation}
        annPopNote={annotations.annPopNote}
        annPopCopyState={annotations.annPopCopyState}
        annPopoverRef={annotations.annPopoverRef}
        setAnnPopNote={annotations.setAnnPopNote}
        closeAnnotationPopover={annotations.closeAnnotationPopover}
        recolorActiveAnnotation={annotations.recolorActiveAnnotation}
        saveActiveAnnotationNote={annotations.saveActiveAnnotationNote}
        copyActiveAnnotationQuote={annotations.copyActiveAnnotationQuote}
        deleteActiveAnnotation={annotations.deleteActiveAnnotation}
        mathPopover={popovers.mathPopover}
        mathCopyStatus={popovers.mathCopyStatus}
        mathPopoverRef={popovers.mathPopoverRef}
        closeMathPopover={popovers.closeMathPopover}
        copyMathAction={popovers.copyMathAction}
      />

      {flowDoc !== null && compareOpen && (
        <CompareDialog
          open={compareOpen}
          baseDoc={flowDoc}
          baseDocName={title}
          onClose={() => setCompareOpen(false)}
        />
      )}

      <ShortcutsDialog
        open={shortcutsOpen}
        isPresentation={isPresentation}
        isPdf={isPdf}
        flowDoc={flowDoc}
        docHasMarkup={docHasMarkup}
        setOpen={setShortcutsOpen}
      />

      {presentation.presentationOpen && doc.kind === 'presentation' && doc.slides.length > 0 && (
        <PresentationOverlay
          doc={doc}
          sequence={presentation.sequence}
          sequencePos={presentation.sequencePos}
          buildStep={presentation.buildStep}
          activeBuildGroups={presentation.activeBuildGroups}
          presentationNotesOpen={presentation.presentationNotesOpen}
          activeSlideHasSpeakerNotes={presentation.activeSlideHasSpeakerNotes}
          activeSlideSpeakerNotesText={presentation.activeSlideSpeakerNotesText}
          nextSlideInSequence={presentation.nextSlideInSequence}
          presentationOverlayRef={presentation.presentationOverlayRef}
          presentationHostRef={presentation.presentationHostRef}
          handlePresentationTouchStart={presentation.handlePresentationTouchStart}
          handlePresentationTouchEnd={presentation.handlePresentationTouchEnd}
          handleSlideJump={presentation.handleSlideJump}
          stepPlayback={presentation.stepPlayback}
          setPresentationNotesOpen={presentation.setPresentationNotesOpen}
          exitPresentation={presentation.exitPresentation}
        />
      )}
    </div>
  );
}
