import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { FlowDocumentIR, OfficeDocumentIR, RevisionViewMode } from '@office-document-viewer/core';
import type { RenderMode } from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';
import { focusFirstFocusable, trapFocusKeyDown } from '../../lib/a11y';
import type { AnnotationColor } from '../../lib/annotations';
import { slideSequence } from '../../lib/playback';
import { TextSizeGlyph } from './TextSizeGlyph';
import {
  DEFAULT_ZOOM,
  MAX_ZOOM,
  MIN_ZOOM,
  SEGMENT_BUTTON_STYLE,
  type SelectionStats,
  type SlideView,
} from './viewerHelpers';

export interface MobileMoreSheetProps {
  readonly doc: OfficeDocumentIR;
  readonly flowDoc: FlowDocumentIR | null;
  readonly isPdf: boolean;
  readonly isPresentation: boolean;
  readonly mode: RenderMode;
  readonly pagesMode: RenderMode;
  readonly structureOpen: boolean;
  readonly zoom: number;
  readonly fitToWidth: boolean;
  readonly manualZoom: number;
  readonly slideView: SlideView;
  readonly presentationOpen: boolean;
  readonly customShowName: string | null;
  readonly docHasMarkup: boolean;
  readonly revisionMode: RevisionViewMode;
  readonly selectionStats: SelectionStats | null;
  readonly highContrast: boolean;
  readonly dyslexiaMode: boolean;
  readonly supportsNotesPanel: boolean;
  readonly totalNotesCount: number;
  readonly mobileSheetRef: RefObject<HTMLDivElement | null>;
  readonly mobileMoreButtonRef: RefObject<HTMLButtonElement | null>;
  readonly presentButtonRef: RefObject<HTMLButtonElement | null>;
  readonly workspaceRef: RefObject<HTMLElement | null>;
  readonly setMobileMenuOpen: Dispatch<SetStateAction<boolean>>;
  readonly selectRenderMode: (nextMode: RenderMode) => void;
  readonly selectStructureView: () => void;
  readonly setStructureOpen: Dispatch<SetStateAction<boolean>>;
  readonly stepZoom: (direction: -1 | 1) => void;
  readonly setFitToWidth: Dispatch<SetStateAction<boolean>>;
  readonly setManualZoom: Dispatch<SetStateAction<number>>;
  readonly setSlideView: Dispatch<SetStateAction<SlideView>>;
  readonly enterPresentation: () => void;
  readonly setCustomShowName: Dispatch<SetStateAction<string | null>>;
  readonly jumpToSlide: (index: number) => void;
  readonly setRevisionMode: Dispatch<SetStateAction<RevisionViewMode>>;
  readonly highlightSelection: (color: AnnotationColor) => void;
  readonly openAnnotationComposer: () => void;
  readonly setDisplayMenuOpen: Dispatch<SetStateAction<boolean>>;
  readonly openNotesPanel: () => void;
  readonly setCompareOpen: Dispatch<SetStateAction<boolean>>;
}

export function MobileMoreSheet({
  doc,
  flowDoc,
  isPdf,
  isPresentation,
  mode,
  pagesMode,
  structureOpen,
  zoom,
  fitToWidth,
  manualZoom,
  slideView,
  presentationOpen,
  customShowName,
  docHasMarkup,
  revisionMode,
  selectionStats,
  highContrast,
  dyslexiaMode,
  supportsNotesPanel,
  totalNotesCount,
  mobileSheetRef,
  mobileMoreButtonRef,
  presentButtonRef,
  workspaceRef,
  setMobileMenuOpen,
  selectRenderMode,
  selectStructureView,
  setStructureOpen,
  stepZoom,
  setFitToWidth,
  setManualZoom,
  setSlideView,
  enterPresentation,
  setCustomShowName,
  jumpToSlide,
  setRevisionMode,
  highlightSelection,
  openAnnotationComposer,
  setDisplayMenuOpen,
  openNotesPanel,
  setCompareOpen,
}: MobileMoreSheetProps) {
  const { t } = useTranslation();

  // Focus the mobile More sheet when opened so keyboard and screen-reader users land inside it.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      focusFirstFocusable(mobileSheetRef.current);
    });
    return () => cancelAnimationFrame(id);
  }, [mobileSheetRef]);

  return (
    <>
      <div
        className={`${styles.mobileSheetBackdrop} no-print`}
        aria-hidden="true"
        onClick={() => {
          setMobileMenuOpen(false);
          requestAnimationFrame(() => {
            mobileMoreButtonRef.current?.focus();
          });
        }}
      />
      <div
        ref={mobileSheetRef}
        className={`${styles.mobileSheet} no-print`}
        role="dialog"
        aria-modal="true"
        aria-label={t('viewer.mobile.options')}
        data-testid="mobile-more-sheet"
        tabIndex={-1}
        onKeyDown={(event) => trapFocusKeyDown(mobileSheetRef.current, event)}
      >
        <div className={styles.mobileSheetHandle} aria-hidden="true" />

        {!isPresentation && (
          <section className={styles.mobileSheetSection}>
            <span className={styles.mobileSheetLabel}>{t('viewer.toolbar.layout')}</span>
            <div
              className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
              role="group"
              aria-label={t('viewer.toolbar.layout')}
            >
              <button
                type="button"
                className={styles.button}
                style={SEGMENT_BUTTON_STYLE}
                aria-pressed={!structureOpen && mode !== 'reflow'}
                onClick={() => {
                  selectRenderMode(pagesMode);
                  setMobileMenuOpen(false);
                }}
              >
                {t('viewer.toolbar.pages')}
              </button>
              <button
                type="button"
                className={styles.button}
                style={SEGMENT_BUTTON_STYLE}
                aria-pressed={!structureOpen && mode === 'reflow'}
                onClick={() => {
                  selectRenderMode('reflow');
                  setMobileMenuOpen(false);
                }}
              >
                {t('viewer.toolbar.reader')}
              </button>
              <button
                type="button"
                className={styles.button}
                style={SEGMENT_BUTTON_STYLE}
                aria-pressed={structureOpen}
                onClick={() => {
                  selectStructureView();
                  setMobileMenuOpen(false);
                }}
              >
                {t('viewer.toolbar.structure')}
              </button>
            </div>
          </section>
        )}
        {isPresentation && (
          <section className={styles.mobileSheetSection}>
            <span className={styles.mobileSheetLabel}>{t('viewer.toolbar.layout')}</span>
            <div
              className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
              role="group"
              aria-label={t('viewer.toolbar.layout')}
            >
              <button
                type="button"
                className={styles.button}
                aria-pressed={!structureOpen}
                onClick={() => {
                  setStructureOpen(false);
                  setMobileMenuOpen(false);
                }}
              >
                {t('viewer.toolbar.slides')}
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={structureOpen}
                onClick={() => {
                  selectStructureView();
                  setMobileMenuOpen(false);
                }}
              >
                {t('viewer.toolbar.structure')}
              </button>
            </div>
          </section>
        )}

        {!isPresentation && (
          <section className={styles.mobileSheetSection} data-testid="mobile-text-size">
            <span className={styles.mobileSheetLabel}>
              {mode === 'reflow' ? t('viewer.display.textSize') : t('viewer.toolbar.zoom')}
            </span>
            <div
              className={styles.mobileSheetStepper}
              role="group"
              aria-label={mode === 'reflow' ? t('viewer.display.textSize') : t('viewer.toolbar.zoom')}
            >
              <button
                type="button"
                className={styles.button}
                aria-label={mode === 'reflow' ? t('viewer.display.decreaseText') : t('viewer.toolbar.zoomOut')}
                disabled={!fitToWidth && manualZoom <= MIN_ZOOM}
                onClick={() => stepZoom(-1)}
              >
                {mode === 'reflow' ? (
                  <TextSizeGlyph sign="minus" />
                ) : (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M3.5 8h9" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
                  </svg>
                )}
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.mobileSheetStepperReadout}`}
                data-testid="mobile-zoom-readout"
                aria-label={
                  mode === 'reflow'
                    ? t('viewer.zoom.resetText', { zoom })
                    : t('viewer.zoom.toggleFit', { zoom })
                }
                onClick={() => {
                  if (mode === 'reflow') {
                    setFitToWidth(false);
                    setManualZoom(DEFAULT_ZOOM);
                  } else {
                    setFitToWidth((on) => !on);
                  }
                }}
              >
                {zoom}%
              </button>
              <button
                type="button"
                className={styles.button}
                aria-label={mode === 'reflow' ? t('viewer.display.increaseText') : t('viewer.toolbar.zoomIn')}
                disabled={!fitToWidth && manualZoom >= MAX_ZOOM}
                onClick={() => stepZoom(1)}
              >
                {mode === 'reflow' ? (
                  <TextSizeGlyph sign="plus" />
                ) : (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M3.5 8h9M8 3.5v9" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
                  </svg>
                )}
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
          </section>
        )}

        {isPresentation && doc.kind === 'presentation' && (
          <section className={styles.mobileSheetSection}>
            <span className={styles.mobileSheetLabel}>{t('viewer.toolbar.slideView')}</span>
            <div
              className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
              role="group"
              aria-label={t('viewer.toolbar.slideView')}
            >
              <button
                type="button"
                className={styles.button}
                aria-pressed={slideView === 'scroll'}
                onClick={() => {
                  setSlideView('scroll');
                  setMobileMenuOpen(false);
                }}
              >
                {t('viewer.toolbar.scroll')}
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={slideView === 'single'}
                onClick={() => {
                  setSlideView('single');
                  workspaceRef.current?.scrollTo({ top: 0, behavior: 'auto' });
                  setMobileMenuOpen(false);
                }}
              >
                {t('viewer.toolbar.singleSlide')}
              </button>
              <button
                ref={presentButtonRef}
                type="button"
                className={styles.button}
                aria-pressed={presentationOpen}
                disabled={doc.slides.length === 0}
                onClick={() => {
                  setMobileMenuOpen(false);
                  enterPresentation();
                }}
              >
                {t('viewer.toolbar.present')}
              </button>
            </div>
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
                  setMobileMenuOpen(false);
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
          </section>
        )}

        {flowDoc !== null && docHasMarkup && (
          <section className={styles.mobileSheetSection}>
            <span className={styles.mobileSheetLabel}>{t('viewer.revision.group')}</span>
            <div
              className={`${styles.segmentedControl ?? ''} ${styles.mobileSheetSegmented}`}
              role="group"
              aria-label={t('viewer.revision.group')}
            >
              <button
                type="button"
                className={styles.button}
                aria-pressed={revisionMode === 'final'}
                onClick={() => {
                  setRevisionMode('final');
                  setMobileMenuOpen(false);
                }}
              >
                {t('viewer.revision.final')}
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={revisionMode === 'all-markup'}
                onClick={() => {
                  setRevisionMode((current) =>
                    current === 'all-markup' ? 'final' : 'all-markup',
                  );
                  setMobileMenuOpen(false);
                }}
              >
                {t('viewer.revision.markup')}
              </button>
              <button
                type="button"
                className={styles.button}
                aria-pressed={revisionMode === 'original'}
                onClick={() => {
                  setRevisionMode('original');
                  setMobileMenuOpen(false);
                }}
              >
                {t('viewer.revision.original')}
              </button>
            </div>
          </section>
        )}

        <div className={styles.mobileSheetActions}>
          {selectionStats !== null && (flowDoc !== null || isPdf) && (
            <>
              <button
                type="button"
                className={styles.mobileSheetActionRow}
                data-testid="highlight-selection"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  highlightSelection('amber');
                  setMobileMenuOpen(false);
                }}
              >
                <span className={styles.mobileSheetActionLabel}>{t('viewer.menuItems.highlightSelection')}</span>
              </button>
              <button
                type="button"
                className={styles.mobileSheetActionRow}
                data-testid="annotate-selection"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setMobileMenuOpen(false);
                  openAnnotationComposer();
                }}
              >
                <span className={styles.mobileSheetActionLabel}>{t('viewer.menuItems.addNote')}</span>
              </button>
            </>
          )}

          <button
            type="button"
            className={styles.mobileSheetActionRow}
            data-testid="display-menu-button"
            onClick={() => {
              setMobileMenuOpen(false);
              setDisplayMenuOpen(true);
            }}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true" className={styles.mobileSheetActionIcon}><circle cx="10" cy="10" r="6.5" stroke="currentColor" strokeWidth="1.6" /><path d="M10 3.5v13a6.5 6.5 0 0 1 0-13Z" fill="currentColor" /></svg>
            <span className={styles.mobileSheetActionLabel}>{t('viewer.mobile.displayTheme')}</span>
            {(highContrast || dyslexiaMode) && (
              <span className={styles.displayDot} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className={styles.mobileSheetActionRow}
            data-testid="print-button"
            onClick={() => {
              setMobileMenuOpen(false);
              window.print();
            }}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true" className={styles.mobileSheetActionIcon}><path d="M6 7V3.5h8V7M6 14H4.5a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H14M6 11.5h8v5H6z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" /></svg>
            <span className={styles.mobileSheetActionLabel}>{t('viewer.mobile.printSavePdf')}</span>
          </button>

          {supportsNotesPanel && (
            <button
              type="button"
              className={styles.mobileSheetActionRow}
              onClick={() => {
                setMobileMenuOpen(false);
                openNotesPanel();
              }}
            >
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true" className={styles.mobileSheetActionIcon}><path d="M4 4.5h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H9.5L6 16.5v-3H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /><path d="M6.5 7.75h7M6.5 10.25h4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
              <span className={styles.mobileSheetActionLabel}>
                {totalNotesCount > 0 ? t('viewer.comments.withCount', { n: totalNotesCount }) : t('viewer.toolbar.comments')}
              </span>
            </button>
          )}

          {flowDoc !== null && (
            <button
              type="button"
              className={styles.mobileSheetActionRow}
              onClick={() => {
                setMobileMenuOpen(false);
                setCompareOpen(true);
              }}
            >
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true" className={styles.mobileSheetActionIcon}><path d="M7.5 3.5h-3v13h3M12.5 3.5h3v13h-3M10 2.5v15" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
              <span className={styles.mobileSheetActionLabel}>{t('viewer.mobile.compareVersions')}</span>
            </button>
          )}
        </div>
      </div>
    </>
  );
}
