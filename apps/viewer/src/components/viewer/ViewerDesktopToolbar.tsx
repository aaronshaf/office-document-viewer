import {
  useEffect,
  useRef,
  type Dispatch,
  type KeyboardEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { FlowDocumentIR, OfficeDocumentIR, RevisionViewMode } from '@office-document-viewer/core';
import type { RenderMode } from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';
import type { AnnotationColor, ReaderAnnotation } from '../../lib/annotations';
import type { PdfFormValues } from '../../lib/pdfForms';
import type { IntelligentPdfSelection } from '../../lib/pdfSelection';
import { slideSequence } from '../../lib/playback';
import type { ReadAloudApi } from '../StructureView';
import { FormatIcon } from '../FormatIcon';
import {
  DEFAULT_ZOOM,
  DOCUMENT_MENUS,
  MAX_ZOOM,
  MENU_WIDTH,
  MIN_ZOOM,
  SEGMENT_BUTTON_STYLE,
  type DocumentMenuEntry,
  type DocumentMenuId,
  type SelectionCopyKind,
  type SelectionStats,
  type SlideView,
} from './viewerHelpers';

export interface ViewerDesktopToolbarProps {
  readonly doc: OfficeDocumentIR;
  readonly flowDoc: FlowDocumentIR | null;
  readonly isPdf: boolean;
  readonly isPresentation: boolean;
  readonly title: string;
  readonly headerCollapsed: boolean;
  readonly setHeaderCollapsed: Dispatch<SetStateAction<boolean>>;
  readonly mode: RenderMode;
  readonly pagesMode: RenderMode;
  readonly structureOpen: boolean;
  readonly setStructureOpen: Dispatch<SetStateAction<boolean>>;
  readonly canSplit: boolean;
  readonly splitActive: boolean;
  readonly toggleSplitView: () => void;
  readonly outlineOpen: boolean;
  readonly onToggleOutline: () => void;
  readonly zoom: number;
  readonly fitToWidth: boolean;
  readonly effectiveFitToWidth: boolean;
  readonly manualZoom: number;
  readonly stepZoom: (direction: -1 | 1) => void;
  readonly setFitToWidth: Dispatch<SetStateAction<boolean>>;
  readonly setManualZoom: Dispatch<SetStateAction<number>>;
  readonly slideView: SlideView;
  readonly setSlideView: Dispatch<SetStateAction<SlideView>>;
  readonly presentationOpen: boolean;
  readonly customShowName: string | null;
  readonly setCustomShowName: Dispatch<SetStateAction<string | null>>;
  readonly jumpToSlide: (index: number) => void;
  readonly enterPresentation: () => void;
  readonly docHasMarkup: boolean;
  readonly revisionMode: RevisionViewMode;
  readonly setRevisionMode: Dispatch<SetStateAction<RevisionViewMode>>;
  readonly hasEditablePdfForms: boolean;
  readonly hasFillablePdf: boolean;
  readonly pdfFormValues: PdfFormValues;
  readonly downloadFilledPdf: () => void;
  readonly resetPdfForm: () => void;
  readonly exportPdfFormData: () => void;
  readonly supportsNotesPanel: boolean;
  readonly totalNotesCount: number;
  readonly commentsOpen: boolean;
  readonly toggleNotesPanel: () => void;
  readonly inspectorOpen: boolean;
  readonly toggleInspectorPanel: () => void;
  readonly showAnnotations: boolean;
  readonly onToggleShowAnnotations: () => void;
  readonly rulerVisible: boolean;
  readonly setRulerVisible: Dispatch<SetStateAction<boolean>>;
  readonly readAloud: ReadAloudApi;
  readonly readerAnnotations: readonly ReaderAnnotation[];
  readonly selectionStats: SelectionStats | null;
  readonly pdfSelection: IntelligentPdfSelection | null;
  readonly highlightSelection: (color: AnnotationColor) => void;
  readonly openAnnotationComposer: () => void;
  readonly copySelectionAsMarkdown: () => Promise<void>;
  readonly handleCopySelection: (kind: SelectionCopyKind) => Promise<void>;
  readonly findSelectedPdfText: () => void;
  readonly exportAnnotationsW3c: () => void;
  readonly exportAnnotationsMarkdownFile: () => void;
  readonly copyDocumentAsMarkdown: () => Promise<void>;
  readonly downloadHtmlExport: () => void;
  readonly downloadMarkdownExport: () => void;
  readonly downloadAccessibleHtmlExport: () => void;
  readonly downloadEpubExport: () => void;
  readonly compareOpen: boolean;
  readonly setCompareOpen: Dispatch<SetStateAction<boolean>>;
  readonly setShortcutsOpen: Dispatch<SetStateAction<boolean>>;
  readonly displayMenuOpen: boolean;
  readonly highContrast: boolean;
  readonly dyslexiaMode: boolean;
  readonly openDisplayMenu: () => void;
  readonly toggleDisplayMenu: () => void;
  readonly findQuery: string;
  readonly setFindQuery: (query: string) => void;
  readonly findMatchCase: boolean;
  readonly setFindMatchCase: Dispatch<SetStateAction<boolean>>;
  readonly findWholeWord: boolean;
  readonly setFindWholeWord: Dispatch<SetStateAction<boolean>>;
  readonly matchCount: number;
  readonly countLabel: string;
  readonly handleFindKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  readonly jumpToMatch: (direction: 1 | -1) => void;
  readonly selectRenderMode: (nextMode: RenderMode) => void;
  readonly selectStructureView: () => void;
  readonly openMenu: { readonly id: DocumentMenuId; readonly top: number; readonly left: number } | null;
  readonly setOpenMenu: Dispatch<SetStateAction<{ readonly id: DocumentMenuId; readonly top: number; readonly left: number } | null>>;
  readonly menuTriggerRefs: { current: Partial<Record<DocumentMenuId, HTMLButtonElement | null>> };
  readonly importInputRef: RefObject<HTMLInputElement | null>;
  readonly notesTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly displayMenuButtonRef: RefObject<HTMLButtonElement | null>;
  readonly presentButtonRef: RefObject<HTMLButtonElement | null>;
  readonly outlineButtonRef: RefObject<HTMLButtonElement | null>;
  readonly findInputRef: RefObject<HTMLInputElement | null>;
  readonly workspaceRef: RefObject<HTMLElement | null>;
  readonly onClose: () => void;
}

export function ViewerDesktopToolbar({
  doc,
  flowDoc,
  isPdf,
  isPresentation,
  title,
  headerCollapsed,
  setHeaderCollapsed,
  mode,
  pagesMode,
  structureOpen,
  setStructureOpen,
  canSplit,
  splitActive,
  toggleSplitView,
  outlineOpen,
  onToggleOutline,
  zoom,
  fitToWidth,
  effectiveFitToWidth,
  manualZoom,
  stepZoom,
  setFitToWidth,
  setManualZoom,
  slideView,
  setSlideView,
  presentationOpen,
  customShowName,
  setCustomShowName,
  jumpToSlide,
  enterPresentation,
  docHasMarkup,
  revisionMode,
  setRevisionMode,
  hasEditablePdfForms,
  hasFillablePdf,
  pdfFormValues,
  downloadFilledPdf,
  resetPdfForm,
  exportPdfFormData,
  supportsNotesPanel,
  totalNotesCount,
  commentsOpen,
  toggleNotesPanel,
  inspectorOpen,
  toggleInspectorPanel,
  showAnnotations,
  onToggleShowAnnotations,
  rulerVisible,
  setRulerVisible,
  readAloud,
  readerAnnotations,
  selectionStats,
  pdfSelection,
  highlightSelection,
  openAnnotationComposer,
  copySelectionAsMarkdown,
  handleCopySelection,
  findSelectedPdfText,
  exportAnnotationsW3c,
  exportAnnotationsMarkdownFile,
  copyDocumentAsMarkdown,
  downloadHtmlExport,
  downloadMarkdownExport,
  downloadAccessibleHtmlExport,
  downloadEpubExport,
  compareOpen,
  setCompareOpen,
  setShortcutsOpen,
  displayMenuOpen,
  highContrast,
  dyslexiaMode,
  openDisplayMenu,
  toggleDisplayMenu,
  findQuery,
  setFindQuery,
  findMatchCase,
  setFindMatchCase,
  findWholeWord,
  setFindWholeWord,
  matchCount,
  countLabel,
  handleFindKeyDown,
  jumpToMatch,
  selectRenderMode,
  selectStructureView,
  openMenu,
  setOpenMenu,
  menuTriggerRefs,
  importInputRef,
  notesTriggerRef,
  displayMenuButtonRef,
  presentButtonRef,
  outlineButtonRef,
  findInputRef,
  workspaceRef,
  onClose,
}: ViewerDesktopToolbarProps) {
  const { t } = useTranslation();
  const menuPopoverRef = useRef<HTMLDivElement>(null);

  // Document menu strip: outside click / resize dismiss; focus lands on the first item when opened.
  const openMenuId = openMenu?.id ?? null;
  useEffect(() => {
    if (openMenuId === null) {
      return undefined;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (menuPopoverRef.current?.contains(target)) {
        return;
      }
      for (const trigger of Object.values(menuTriggerRefs.current)) {
        if (trigger?.contains(target)) {
          return;
        }
      }
      setOpenMenu(null);
    };
    const onResize = () => setOpenMenu(null);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    const frame = requestAnimationFrame(() => {
      menuPopoverRef.current
        ?.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')
        ?.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [menuTriggerRefs, openMenuId, setOpenMenu]);

  useEffect(() => {
    if (headerCollapsed) {
      setOpenMenu(null);
    }
  }, [headerCollapsed, setOpenMenu]);

  function showDocumentMenu(id: DocumentMenuId): void {
    const trigger = menuTriggerRefs.current[id];
    if (!trigger) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    setOpenMenu({
      id,
      top: Math.round(rect.bottom + 4),
      left: Math.max(8, Math.min(Math.round(rect.left - 4), window.innerWidth - MENU_WIDTH - 8)),
    });
  }

  function closeDocumentMenu(restoreFocus: boolean): void {
    const current = openMenu;
    setOpenMenu(null);
    if (restoreFocus && current !== null) {
      menuTriggerRefs.current[current.id]?.focus();
    }
  }

  function documentMenuEntries(id: DocumentMenuId): readonly DocumentMenuEntry[] {
    const sep = (key: string): DocumentMenuEntry => ({ kind: 'separator', key });
    const entries: DocumentMenuEntry[] = [];
    if (id === 'file') {
      entries.push(
        { kind: 'item', key: 'open', label: t('viewer.menuItems.openAnother'), onSelect: onClose },
        sep('s1'),
        {
          kind: 'item',
          key: 'print',
          label: t('viewer.menuItems.printSave'),
          hint: 'Ctrl+P',
          onSelect: () => window.print(),
        },
      );
      if (hasEditablePdfForms) {
        entries.push({
          kind: 'item',
          key: 'save-filled-pdf',
          label: t('viewer.menuItems.saveFilledPdf'),
          onSelect: downloadFilledPdf,
        });
        if (Object.keys(pdfFormValues).length > 0) {
          entries.push({
            kind: 'item',
            key: 'reset-pdf-form',
            label: t('viewer.menuItems.resetForm'),
            onSelect: resetPdfForm,
          });
        }
      }
      if (hasFillablePdf) {
        entries.push({
          kind: 'item',
          key: 'export-form-data',
          label: t('viewer.menuItems.exportFormData'),
          testId: 'export-form-data',
          onSelect: exportPdfFormData,
        });
      }
      if (supportsNotesPanel) {
        entries.push(sep('s-annotations'));
        if (readerAnnotations.length > 0) {
          entries.push(
            {
              kind: 'item',
              key: 'export-annotations-w3c',
              label: t('viewer.menuItems.exportAnnotationsW3c'),
              testId: 'export-annotations-w3c',
              onSelect: exportAnnotationsW3c,
            },
            {
              kind: 'item',
              key: 'export-annotations-md',
              label: t('viewer.menuItems.exportAnnotationsMarkdown'),
              testId: 'export-annotations-markdown',
              onSelect: exportAnnotationsMarkdownFile,
            },
          );
        }
        entries.push({
          kind: 'item',
          key: 'import-annotations',
          label: t('viewer.menuItems.importAnnotations'),
          testId: 'import-annotations-menu',
          onSelect: () => importInputRef.current?.click(),
        });
      }
      if (flowDoc !== null || isPdf) {
        entries.push(
          sep('s2'),
          {
            kind: 'item',
            key: 'copy-doc-md',
            label: t('viewer.menuItems.copyMarkdown'),
            testId: 'copy-document-markdown',
            onSelect: () => void copyDocumentAsMarkdown(),
          },
          {
            kind: 'item',
            key: 'export-html',
            label: t('viewer.menuItems.exportHtml'),
            onSelect: downloadHtmlExport,
          },
          {
            kind: 'item',
            key: 'export-md',
            label: t('viewer.menuItems.exportMarkdown'),
            onSelect: downloadMarkdownExport,
          },
          {
            kind: 'item',
            key: 'export-accessible-html',
            label: t('viewer.menuItems.exportAccessibleHtml'),
            testId: 'export-accessible-html',
            onSelect: downloadAccessibleHtmlExport,
          },
          {
            kind: 'item',
            key: 'export-epub',
            label: t('viewer.menuItems.exportEpub'),
            testId: 'export-epub',
            onSelect: downloadEpubExport,
          },
        );
      } else {
        entries.push(
          sep('s2'),
          {
            kind: 'item',
            key: 'copy-doc-md',
            label: t('viewer.menuItems.copyMarkdown'),
            testId: 'copy-document-markdown',
            onSelect: () => void copyDocumentAsMarkdown(),
          },
          {
            kind: 'item',
            key: 'export-accessible-html',
            label: t('viewer.menuItems.exportAccessibleHtml'),
            testId: 'export-accessible-html',
            onSelect: downloadAccessibleHtmlExport,
          },
          {
            kind: 'item',
            key: 'export-epub',
            label: t('viewer.menuItems.exportEpub'),
            testId: 'export-epub',
            onSelect: downloadEpubExport,
          },
        );
      }
    } else if (id === 'view') {
      if (!isPresentation) {
        entries.push(
          {
            kind: 'item',
            key: 'layout-pages',
            label: t('viewer.menuItems.pages'),
            role: 'menuitemradio',
            checked: !structureOpen && mode !== 'reflow',
            hint: '1',
            onSelect: () => selectRenderMode(pagesMode),
          },
          {
            kind: 'item',
            key: 'layout-reflow',
            label: t('viewer.menuItems.reader'),
            role: 'menuitemradio',
            checked: !structureOpen && mode === 'reflow',
            hint: '2',
            onSelect: () => selectRenderMode('reflow'),
          },
          {
            kind: 'item',
            key: 'layout-structure',
            label: t('viewer.menuItems.structure'),
            role: 'menuitemradio',
            checked: structureOpen,
            hint: '3',
            onSelect: () => selectStructureView(),
          },
          sep('s1'),
        );
      } else {
        entries.push(
          {
            kind: 'item',
            key: 'present',
            label: t('viewer.menuItems.present'),
            disabled: doc.kind !== 'presentation' || doc.slides.length === 0,
            onSelect: () => enterPresentation(),
          },
          {
            kind: 'item',
            key: 'layout-slides',
            label: t('viewer.menuItems.slides'),
            role: 'menuitemradio',
            checked: !structureOpen,
            onSelect: () => setStructureOpen(false),
          },
          {
            kind: 'item',
            key: 'layout-structure',
            label: t('viewer.menuItems.structure'),
            role: 'menuitemradio',
            checked: structureOpen,
            onSelect: () => selectStructureView(),
          },
          sep('s1'),
        );
      }
      entries.push({
        kind: 'item',
        key: 'outline',
        label: t('viewer.menuItems.outline'),
        role: 'menuitemcheckbox',
        checked: outlineOpen,
        onSelect: onToggleOutline,
      });
      if (canSplit) {
        entries.push({
          kind: 'item',
          key: 'split-view',
          label: t('viewer.menuItems.splitView'),
          role: 'menuitemcheckbox',
          checked: splitActive,
          onSelect: toggleSplitView,
        });
      }
      entries.push({
        kind: 'item',
        key: 'read-aloud',
        label: t('viewer.menuItems.readAloud'),
        role: 'menuitemcheckbox',
        checked: readAloud.state === 'playing' || readAloud.state === 'paused',
        disabled: !readAloud.supported,
        hint: 'R',
        onSelect: () => readAloud.toggle(),
      });
      if (!isPresentation && mode !== 'reflow') {
        entries.push({
          kind: 'item',
          key: 'ruler',
          label: t('viewer.menuItems.ruler'),
          role: 'menuitemcheckbox',
          checked: rulerVisible,
          onSelect: () => setRulerVisible((on) => !on),
        });
      }
      if (supportsNotesPanel) {
        entries.push({
          kind: 'item',
          key: 'show-annotations',
          label: t('viewer.menuItems.showComments'),
          role: 'menuitemcheckbox',
          checked: showAnnotations,
          onSelect: onToggleShowAnnotations,
        });
      }
      entries.push({
        kind: 'item',
        key: 'view-inspector',
        label: t('viewer.menuItems.inspector'),
        role: 'menuitemcheckbox',
        checked: inspectorOpen,
        hint: 'I',
        onSelect: toggleInspectorPanel,
      });
      entries.push(
        sep('s2'),
        ...(mode !== 'reflow'
          ? [
              {
                kind: 'item' as const,
                key: 'fit',
                label: t('viewer.menuItems.fitWidth'),
                role: 'menuitemcheckbox' as const,
                checked: fitToWidth,
                onSelect: () => setFitToWidth((on) => !on),
              },
            ]
          : []),
        {
          kind: 'item',
          key: 'reset-zoom',
          label: mode === 'reflow' ? t('viewer.menuItems.resetTextSize') : t('viewer.menuItems.resetZoom'),
          hint: '0',
          onSelect: () => {
            setFitToWidth(false);
            setManualZoom(DEFAULT_ZOOM);
          },
        },
        sep('s3'),
        {
          kind: 'item',
          key: 'display',
          label: t('viewer.menuItems.displaySettings'),
          onSelect: openDisplayMenu,
        },
      );
    } else if (id === 'tools') {
      if (selectionStats !== null) {
        if (flowDoc !== null || isPdf) {
          entries.push(
            {
              kind: 'item',
              key: 'selection-highlight',
              label: t('viewer.menuItems.highlightSelection'),
              testId: 'highlight-selection',
              onSelect: () => highlightSelection('amber'),
            },
            {
              kind: 'item',
              key: 'selection-note',
              label: t('viewer.menuItems.addNote'),
              testId: 'annotate-selection',
              onSelect: openAnnotationComposer,
            },
            {
              kind: 'item',
              key: 'selection-copy-md',
              label: t('viewer.menuItems.copySelectionMarkdown'),
              testId: 'copy-selection-markdown',
              onSelect: () => void copySelectionAsMarkdown(),
            },
          );
        }
        if (pdfSelection !== null) {
          entries.push(
            {
              kind: 'item',
              key: 'selection-copy-quote',
              label: t('viewer.menuItems.copyQuote'),
              testId: 'copy-pdf-quote',
              onSelect: () => void handleCopySelection('quote'),
            },
            {
              kind: 'item',
              key: 'selection-copy-lines',
              label: t('viewer.menuItems.copyLines'),
              testId: 'copy-pdf-lines',
              onSelect: () => void handleCopySelection('lines'),
            },
          );
          if (
            pdfSelection.cleanText.length >= 2 &&
            pdfSelection.cleanText.length <= 60 &&
            !pdfSelection.cleanText.includes('\n')
          ) {
            entries.push({
              kind: 'item',
              key: 'selection-find',
              label: t('viewer.menuItems.findSelected'),
              testId: 'find-selection',
              onSelect: findSelectedPdfText,
            });
          }
        }
        if (entries.length > 0) {
          entries.push(sep('s-selection'));
        }
      }
      if (flowDoc !== null) {
        entries.push({
          kind: 'item',
          key: 'compare',
          label: t('viewer.menuItems.compare'),
          onSelect: () => setCompareOpen(true),
        });
      }
      if (supportsNotesPanel) {
        entries.push({
          kind: 'item',
          key: 'notes',
          label: t('viewer.menuItems.comments'),
          role: 'menuitemcheckbox',
          checked: commentsOpen,
          onSelect: toggleNotesPanel,
        });
      }
      entries.push({
        kind: 'item',
        key: 'inspector',
        label: t('viewer.menuItems.inspector'),
        role: 'menuitemcheckbox',
        checked: inspectorOpen,
        hint: 'I',
        onSelect: toggleInspectorPanel,
      });
    } else {
      entries.push({
        kind: 'item',
        key: 'shortcuts',
        label: t('viewer.menuItems.shortcuts'),
        hint: '?',
        onSelect: () => setShortcutsOpen(true),
      });
    }
    return entries;
  }

  function selectMenuEntry(entry: Extract<DocumentMenuEntry, { kind: 'item' }>): void {
    if (entry.disabled === true) {
      return;
    }
    // Return focus to the trigger first so dialogs opened by the action restore it correctly.
    closeDocumentMenu(true);
    entry.onSelect();
  }

  function handleMenuTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>, id: DocumentMenuId): void {
    const index = DOCUMENT_MENUS.findIndex((menu) => menu.id === id);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      showDocumentMenu(id);
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const step = event.key === 'ArrowRight' ? 1 : -1;
      const next = DOCUMENT_MENUS[(index + step + DOCUMENT_MENUS.length) % DOCUMENT_MENUS.length];
      if (next !== undefined) {
        menuTriggerRefs.current[next.id]?.focus();
        if (openMenu !== null) {
          showDocumentMenu(next.id);
        }
      }
    }
  }

  function handleMenuPopoverKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const root = menuPopoverRef.current;
    if (root === null || openMenu === null) {
      return;
    }
    const items = Array.from(
      root.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not([aria-disabled="true"])'),
    );
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const focusAt = (next: number) => {
      event.preventDefault();
      items[(next + items.length) % items.length]?.focus();
    };
    if (event.key === 'ArrowDown') {
      focusAt(current + 1);
    } else if (event.key === 'ArrowUp') {
      focusAt(current < 0 ? items.length - 1 : current - 1);
    } else if (event.key === 'Home') {
      focusAt(0);
    } else if (event.key === 'End') {
      focusAt(items.length - 1);
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const index = DOCUMENT_MENUS.findIndex((menu) => menu.id === openMenu.id);
      const step = event.key === 'ArrowRight' ? 1 : -1;
      const next = DOCUMENT_MENUS[(index + step + DOCUMENT_MENUS.length) % DOCUMENT_MENUS.length];
      if (next !== undefined) {
        menuTriggerRefs.current[next.id]?.focus();
        showDocumentMenu(next.id);
      }
    } else if (event.key === 'Tab') {
      closeDocumentMenu(true);
    }
  }

  return (
    <>
      <header className={`${styles.toolbar} ${styles.toolbarDesktop} no-print`}>
        <div
          className={styles.toolbarPrimaryWrap}
          data-collapsed={headerCollapsed ? 'true' : undefined}
        >
          <div className={styles.toolbarPrimaryClip} inert={headerCollapsed}>
            <div className={styles.toolbarPrimary}>
              <button
                type="button"
                className={styles.toolbarDocButton}
                aria-label={t('viewer.menuItems.openAnother')}
                title={t('viewer.menuItems.openAnotherTitle')}
                onClick={onClose}
              >
                <FormatIcon format={doc.format} size={28} />
              </button>

              <div className={styles.toolbarTitleStack}>
                <div className={styles.toolbarTitleRow}>
                  <h1 className={styles.toolbarTitle} title={title}>
                    {title}
                  </h1>
                </div>
                <div className={styles.toolbarMenuBar} role="group" aria-label={t('viewer.menu.menus')}>
                  {DOCUMENT_MENUS.map((menu) => (
                    <button
                      key={menu.id}
                      ref={(node) => {
                        menuTriggerRefs.current[menu.id] = node;
                      }}
                      type="button"
                      className={styles.toolbarMenuTrigger}
                      aria-haspopup="menu"
                      aria-expanded={openMenu?.id === menu.id}
                      aria-controls={openMenu?.id === menu.id ? 'document-menu-popover' : undefined}
                      onMouseDown={(event) => {
                        if (selectionStats !== null) {
                          event.preventDefault();
                        }
                      }}
                      onClick={() => {
                        if (openMenu?.id === menu.id) {
                          closeDocumentMenu(true);
                        } else {
                          showDocumentMenu(menu.id);
                        }
                      }}
                      onPointerEnter={() => {
                        if (openMenu !== null && openMenu.id !== menu.id) {
                          showDocumentMenu(menu.id);
                        }
                      }}
                      onKeyDown={(event) => handleMenuTriggerKeyDown(event, menu.id)}
                    >
                      {t(menu.labelKey)}
                    </button>
                  ))}
                </div>
              </div>

              <div className={styles.toolbarPrimaryActions}>
                {hasEditablePdfForms && Object.keys(pdfFormValues).length > 0 && (
                  <button
                    type="button"
                    className={`${styles.button} ${styles.compareTrigger}`}
                    data-testid="save-filled-pdf"
                    title={t('viewer.toolbar.savePdfTitle')}
                    onClick={downloadFilledPdf}
                  >
                    {t('viewer.toolbar.savePdf')}
                  </button>
                )}

                {flowDoc !== null && (
                  <button
                    type="button"
                    className={`${styles.button} ${styles.compareTrigger}`}
                    aria-pressed={compareOpen}
                    onClick={() => setCompareOpen((open) => !open)}
                  >
                    {t('viewer.toolbar.compare')}
                  </button>
                )}

                {supportsNotesPanel && (
                  <button
                    ref={notesTriggerRef}
                    type="button"
                    className={styles.notesTrigger}
                    data-testid="notes-trigger"
                    aria-pressed={commentsOpen}
                    aria-label={totalNotesCount > 0 ? t('viewer.comments.withCount', { n: totalNotesCount }) : t('viewer.toolbar.comments')}
                    title={totalNotesCount > 0 ? t('viewer.comments.withCount', { n: totalNotesCount }) : t('viewer.toolbar.comments')}
                    onMouseDown={(event) => {
                      if (selectionStats !== null) {
                        event.preventDefault();
                      }
                    }}
                    onClick={toggleNotesPanel}
                  >
                    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                      <path
                        d="M4 4.5h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H9.5L6 16.5v-3H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z"
                        stroke="currentColor"
                        strokeWidth="1.45"
                        strokeLinejoin="round"
                      />
                      <path
                        d="M6.5 7.75h7M6.5 10.25h4.5"
                        stroke="currentColor"
                        strokeWidth="1.45"
                        strokeLinecap="round"
                      />
                    </svg>
                    {totalNotesCount > 0 && (
                      <span className={styles.notesTriggerDot} aria-hidden="true" />
                    )}
                  </button>
                )}

                <button
                  ref={displayMenuButtonRef}
                  type="button"
                  className={`${styles.button} ${styles.displayTrigger}`}
                  data-testid="display-menu-button"
                  aria-expanded={displayMenuOpen}
                  aria-haspopup="dialog"
                  aria-controls={displayMenuOpen ? 'display-popover' : undefined}
                  title={t('viewer.display.triggerTitle')}
                  onClick={toggleDisplayMenu}
                >
                  {t('viewer.toolbar.display')}
                  {(highContrast || dyslexiaMode) && (
                    <span className={styles.displayDot} aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className={styles.toolbarSecondary}>
          {!isPresentation && (
            <div className={styles.segmentedControl ?? ''} role="group" aria-label={t('viewer.toolbar.layout')}>
              <button
                type="button"
                className={styles.button}
                style={SEGMENT_BUTTON_STYLE}
                aria-pressed={!structureOpen && mode !== 'reflow'}
                onClick={() => selectRenderMode(pagesMode)}
              >
                {t('viewer.toolbar.pages')}
              </button>
              <button
                type="button"
                className={styles.button}
                style={SEGMENT_BUTTON_STYLE}
                aria-pressed={!structureOpen && mode === 'reflow'}
                onClick={() => selectRenderMode('reflow')}
              >
                {t('viewer.toolbar.reader')}
              </button>
              <button
                type="button"
                className={styles.button}
                style={SEGMENT_BUTTON_STYLE}
                aria-pressed={structureOpen}
                onClick={() => selectStructureView()}
              >
                {t('viewer.toolbar.structure')}
              </button>
            </div>
          )}
          {canSplit && (
            <button
              type="button"
              className={styles.button}
              data-testid="split-view-toggle"
              aria-pressed={splitActive}
              title={t('viewer.toolbar.splitViewTitle')}
              onClick={toggleSplitView}
            >
              {t('viewer.toolbar.splitView')}
            </button>
          )}

          {isPresentation && doc.kind === 'presentation' && (
            <div className={styles.segmentedControl ?? ''} role="group" aria-label={t('viewer.toolbar.slideView')}>
              <button
                type="button"
                className={styles.button}
                aria-pressed={!structureOpen && slideView === 'scroll'}
                onClick={() => {
                  setStructureOpen(false);
                  setSlideView('scroll');
                }}
              >
                {t('viewer.toolbar.scroll')}
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={!structureOpen && slideView === 'single'}
                onClick={() => {
                  setStructureOpen(false);
                  setSlideView('single');
                  workspaceRef.current?.scrollTo({ top: 0, behavior: 'auto' });
                }}
              >
                {t('viewer.toolbar.singleSlide')}
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={structureOpen}
                onClick={() => selectStructureView()}
              >
                {t('viewer.toolbar.structure')}
              </button>
              <button
                ref={presentButtonRef}
                type="button"
                className={styles.button}
                aria-pressed={presentationOpen}
                disabled={doc.slides.length === 0}
                onClick={() => enterPresentation()}
              >
                {t('viewer.toolbar.present')}
              </button>
              {doc.customShows !== undefined && doc.customShows.length > 0 && (
                <select
                  className={styles.showSelect}
                  data-testid="custom-show-select"
                  aria-label={t('viewer.toolbar.slideShow')}
                  value={customShowName ?? ''}
                  onChange={(event) => {
                    const name = event.target.value === '' ? null : event.target.value;
                    setCustomShowName(name);
                    const first = slideSequence(doc, name)[0];
                    if (first !== undefined) {
                      jumpToSlide(first);
                    }
                  }}
                >
                  <option value="">{t('viewer.toolbar.allSlides')}</option>
                  {doc.customShows.map((show) => (
                    <option key={show.name} value={show.name}>
                      {show.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          <span className={styles.toolbarDivider ?? ''} aria-hidden="true" />

          <button
            type="button"
            className={`${styles.button} ${styles.printTrigger}`}
            data-testid="print-button"
            title={t('viewer.toolbar.printTitle')}
            onClick={() => window.print()}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M4.5 6V2.5h7V6M4.5 11.5h-1a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v3.5a1 1 0 0 1-1 1h-1"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <rect
                x="4.5"
                y="9.5"
                width="7"
                height="4"
                rx="0.75"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
            </svg>
            {t('viewer.toolbar.print')}
          </button>

          <button
            ref={outlineButtonRef}
            type="button"
            className={`${styles.button} ${styles.outlineTrigger}`}
            aria-pressed={outlineOpen}
            onClick={onToggleOutline}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect
                x="2"
                y="2.5"
                width="12"
                height="11"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.3"
              />
              <path d="M6 2.75v10.5" stroke="currentColor" strokeWidth="1.3" />
              <path d="M3.4 5.5h1.2M3.4 8h1.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
            {t('viewer.toolbar.outline')}
          </button>

          <span className={styles.toolbarDivider ?? ''} aria-hidden="true" />

          {!structureOpen && (
            <div className={styles.toolbarZoom} role="group" aria-label={mode === 'reflow' ? t('viewer.display.textSize') : t('viewer.toolbar.zoom')}>
              <button
                type="button"
                className={`${styles.button} ${styles.iconButton ?? ''}`}
                aria-label={mode === 'reflow' ? t('viewer.display.decreaseText') : t('viewer.toolbar.zoomOut')}
                disabled={!effectiveFitToWidth && manualZoom <= MIN_ZOOM}
                onClick={() => stepZoom(-1)}
              >
                −
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.zoomReadout}`}
                aria-label={
                  mode === 'reflow'
                    ? t('viewer.zoom.resetText', { zoom })
                    : t('viewer.zoom.resetZoom', { zoom })
                }
                onClick={() => {
                  setFitToWidth(false);
                  setManualZoom(DEFAULT_ZOOM);
                }}
              >
                {zoom}%
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.iconButton ?? ''}`}
                aria-label={mode === 'reflow' ? t('viewer.display.increaseText') : t('viewer.toolbar.zoomIn')}
                disabled={!effectiveFitToWidth && manualZoom >= MAX_ZOOM}
                onClick={() => stepZoom(1)}
              >
                +
              </button>
              {mode !== 'reflow' && (
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={fitToWidth}
                  onClick={() => setFitToWidth((on) => !on)}
                >
                  {t('viewer.toolbar.fit')}
                </button>
              )}
            </div>
          )}

          <div
            className={styles.findGroup ?? ''}
            data-has-query={findQuery !== '' ? 'true' : undefined}
          >
            <svg
              className={styles.findIcon}
              width="15"
              height="15"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
            >
              <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.4" />
              <path d="m10.4 10.4 3.6 3.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
            <input
              ref={findInputRef}
              type="search"
              className={styles.findInput}
              placeholder={t('viewer.find.placeholder')}
              aria-label={t('viewer.find.label')}
              value={findQuery}
              onChange={(event) => setFindQuery(event.currentTarget.value)}
              onKeyDown={handleFindKeyDown}
            />
            <span className={styles.findCount} aria-live="polite">
              {countLabel}
            </span>
            <button
              type="button"
              className={`${styles.button} ${styles.findOptionButton ?? ''}`}
              aria-label={t('viewer.find.matchCase')}
              title={t('viewer.find.matchCase')}
              aria-pressed={findMatchCase}
              onClick={() => setFindMatchCase((on) => !on)}
            >
              Aa
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.findOptionButton ?? ''}`}
              aria-label={t('viewer.find.wholeWord')}
              title={t('viewer.find.wholeWord')}
              aria-pressed={findWholeWord}
              onClick={() => setFindWholeWord((on) => !on)}
            >
              W
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={t('viewer.find.previous')}
              disabled={matchCount === 0}
              onClick={() => jumpToMatch(-1)}
            >
              ↑
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={t('viewer.find.next')}
              disabled={matchCount === 0}
              onClick={() => jumpToMatch(1)}
            >
              ↓
            </button>
          </div>

          {flowDoc !== null && docHasMarkup && (
            <>
              <span className={styles.toolbarDivider ?? ''} aria-hidden="true" />
              <div
                className={`${styles.segmentedControl ?? ''} ${styles.revisionGroup}`}
                role="group"
                aria-label={t('viewer.revision.group')}
              >
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={revisionMode === 'final'}
                  onClick={() => setRevisionMode('final')}
                >
                  {t('viewer.revision.final')}
                </button>
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={revisionMode === 'all-markup'}
                  onClick={() =>
                    setRevisionMode((current) => (current === 'all-markup' ? 'final' : 'all-markup'))
                  }
                >
                  {t('viewer.revision.markup')}
                </button>
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={revisionMode === 'original'}
                  onClick={() => setRevisionMode('original')}
                >
                  {t('viewer.revision.original')}
                </button>
              </div>
            </>
          )}

          <button
            type="button"
            className={styles.headerToggle}
            aria-label={headerCollapsed ? t('viewer.toolbar.showHeader') : t('viewer.toolbar.hideHeader')}
            title={headerCollapsed ? t('viewer.toolbar.showHeader') : t('viewer.toolbar.collapseHeader')}
            aria-expanded={!headerCollapsed}
            onClick={() => setHeaderCollapsed((collapsed) => !collapsed)}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d={headerCollapsed ? 'm4 6 4 4 4-4' : 'm4 10 4-4 4 4'}
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </header>

      {openMenu !== null && (
        <div
          ref={menuPopoverRef}
          id="document-menu-popover"
          className={`${styles.documentMenu} no-print`}
          role="menu"
          aria-label={t(DOCUMENT_MENUS.find((menu) => menu.id === openMenu.id)?.labelKey ?? 'viewer.menu.label')}
          style={{ top: openMenu.top, left: openMenu.left }}
          onKeyDown={handleMenuPopoverKeyDown}
        >
          {documentMenuEntries(openMenu.id).map((entry) =>
            entry.kind === 'separator' ? (
              <div key={entry.key} className={styles.documentMenuSeparator} role="separator" />
            ) : (
              <button
                key={entry.key}
                type="button"
                className={styles.documentMenuItem}
                role={entry.role ?? 'menuitem'}
                aria-checked={entry.role !== undefined ? entry.checked === true : undefined}
                aria-disabled={entry.disabled === true ? true : undefined}
                data-testid={entry.testId}
                tabIndex={-1}
                onMouseDown={(event) => {
                  if (selectionStats !== null) {
                    event.preventDefault();
                  }
                }}
                onClick={() => selectMenuEntry(entry)}
              >
                <span className={styles.documentMenuCheck} aria-hidden="true">
                  {entry.checked === true ? '✓' : ''}
                </span>
                <span className={styles.documentMenuLabel}>{entry.label}</span>
                {entry.hint !== undefined && (
                  <kbd className={styles.documentMenuHint}>{entry.hint}</kbd>
                )}
              </button>
            ),
          )}
        </div>
      )}
    </>
  );
}
