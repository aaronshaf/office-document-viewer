import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { DocumentIntegrityReport, OfficeDocumentIR } from '@office-document-viewer/core';
import type { FontPlanEntry, RenderMode } from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';
import {
  DEFAULT_ZOOM,
  MAX_ZOOM,
  MIN_ZOOM,
  stepZoomValue,
} from './viewerHelpers';

export interface ViewerStatusBarProps {
  readonly doc: OfficeDocumentIR;
  readonly isMobile: boolean;
  readonly isPresentation: boolean;
  readonly mode: RenderMode;
  readonly structureOpen: boolean;
  readonly activeSlideIndex: number;
  readonly pageTelemetry: { readonly current: number; readonly total: number } | null;
  readonly zoom: number;
  readonly fitToWidth: boolean;
  readonly manualZoom: number;
  readonly integrity: DocumentIntegrityReport;
  readonly integrityLabel: string;
  readonly inspectorOpen: boolean;
  readonly fontSubstitutions: readonly FontPlanEntry[];
  readonly inspectorButtonRef: RefObject<HTMLButtonElement | null>;
  readonly setFitToWidth: Dispatch<SetStateAction<boolean>>;
  readonly setManualZoom: Dispatch<SetStateAction<number>>;
  readonly jumpToSlide: (index: number) => void;
  readonly jumpToDocumentPage: (pageNumber: number) => void;
  readonly openFontsInInspector: () => void;
  readonly toggleInspectorPanel: () => void;
  readonly setShortcutsOpen: Dispatch<SetStateAction<boolean>>;
}

export function ViewerStatusBar({
  doc,
  isMobile,
  isPresentation,
  mode,
  structureOpen,
  activeSlideIndex,
  pageTelemetry,
  zoom,
  fitToWidth,
  manualZoom,
  integrity,
  integrityLabel,
  inspectorOpen,
  fontSubstitutions,
  inspectorButtonRef,
  setFitToWidth,
  setManualZoom,
  jumpToSlide,
  jumpToDocumentPage,
  openFontsInInspector,
  toggleInspectorPanel,
  setShortcutsOpen,
}: ViewerStatusBarProps) {
  const { t } = useTranslation();
  const mobilePageJumpInputRef = useRef<HTMLInputElement>(null);
  const [mobilePageJumpOpen, setMobilePageJumpOpen] = useState(false);
  const [mobilePageJumpDraft, setMobilePageJumpDraft] = useState('1');

  const mobilePageJumpMax =
    doc.kind === 'presentation' ? doc.slides.length : (pageTelemetry?.total ?? 0);
  const mobilePageJumpEnabled =
    mobilePageJumpMax > 0 && (isPresentation || pageTelemetry !== null);
  const mobilePageReadout =
    doc.kind === 'presentation'
      ? `${activeSlideIndex + 1} / ${doc.slides.length}`
      : pageTelemetry !== null
        ? `${pageTelemetry.current} / ${pageTelemetry.total}`
        : '';

  const closeMobilePageJump = useCallback(() => {
    setMobilePageJumpOpen(false);
  }, []);

  const openMobilePageJump = useCallback(() => {
    const current = isPresentation ? activeSlideIndex + 1 : (pageTelemetry?.current ?? 1);
    setMobilePageJumpDraft(String(current));
    setMobilePageJumpOpen(true);
  }, [activeSlideIndex, isPresentation, pageTelemetry?.current]);

  const submitMobilePageJump = useCallback(
    (event?: FormEvent<HTMLFormElement>) => {
      event?.preventDefault();
      const parsed = Number(mobilePageJumpDraft);
      if (!Number.isFinite(parsed)) {
        return;
      }
      const maxTotal =
        doc.kind === 'presentation' ? doc.slides.length : (pageTelemetry?.total ?? 0);
      if (maxTotal <= 0) {
        return;
      }
      const clamped = Math.max(1, Math.min(maxTotal, Math.round(parsed)));
      if (isPresentation) {
        jumpToSlide(clamped - 1);
      } else {
        jumpToDocumentPage(clamped);
      }
      setMobilePageJumpOpen(false);
    },
    [doc, isPresentation, jumpToDocumentPage, jumpToSlide, mobilePageJumpDraft, pageTelemetry?.total],
  );

  useEffect(() => {
    if (!mobilePageJumpOpen) {
      return undefined;
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMobilePageJump();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeMobilePageJump, mobilePageJumpOpen]);

  useEffect(() => {
    if (!mobilePageJumpOpen) {
      return;
    }
    requestAnimationFrame(() => {
      const input = mobilePageJumpInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    });
  }, [mobilePageJumpOpen]);

  if (isMobile) {
    if (!((isPresentation || mode !== 'reflow') && !structureOpen)) {
      return null;
    }
    return (
      <div className={styles.mobileStatusPillAnchor}>
        {mobilePageJumpOpen && (
          <button
            type="button"
            className={styles.mobilePageJumpBackdrop}
            aria-label={t('viewer.pagePicker.dismiss')}
            onClick={closeMobilePageJump}
          />
        )}
        {mobilePageJumpOpen && mobilePageJumpEnabled && (
          <div
            className={styles.mobilePageJumpPopover}
            role="dialog"
            aria-label={t('viewer.pagePicker.goTo')}
            data-testid="mobile-page-jump-popover"
          >
            <form className={styles.mobilePageJumpForm} onSubmit={submitMobilePageJump}>
              <input
                ref={mobilePageJumpInputRef}
                className={styles.mobilePageJumpInput}
                type="number"
                min={1}
                max={mobilePageJumpMax}
                inputMode="numeric"
                aria-label={t('viewer.pagePicker.number')}
                value={mobilePageJumpDraft}
                onChange={(event) => setMobilePageJumpDraft(event.currentTarget.value)}
              />
              <button type="submit" className={styles.button}>
                {t('viewer.pagePicker.go')}
              </button>
            </form>
          </div>
        )}
        <footer className={`${styles.mobileStatusPill} no-print`} aria-label={t('viewer.status.label')}>
          {mobilePageJumpEnabled ? (
            <button
              type="button"
              className={styles.mobilePillPageJump}
              data-testid="mobile-page-jump"
              aria-label={t('viewer.pagePicker.goTo')}
              aria-expanded={mobilePageJumpOpen}
              onClick={openMobilePageJump}
            >
              {mobilePageReadout}
            </button>
          ) : (
            <span className={styles.mobilePillPage}>
              {doc.kind === 'presentation'
                ? doc.slides.length === 0
                  ? t('viewer.status.noSlides')
                  : `${activeSlideIndex + 1} / ${doc.slides.length}`
                : pageTelemetry !== null
                  ? `${pageTelemetry.current} / ${pageTelemetry.total}`
                  : t('viewer.toolbar.pages')}
            </span>
          )}
          <span className={styles.mobilePillDivider} aria-hidden="true" />
          <div className={styles.mobilePillZoom} role="group" aria-label={t('viewer.toolbar.zoom')}>
            <button
              type="button"
              className={`${styles.button} ${styles.iconButton ?? ''}`}
              aria-label={t('viewer.toolbar.zoomOut')}
              disabled={!fitToWidth && manualZoom <= MIN_ZOOM}
              onClick={() => {
                setFitToWidth(false);
                setManualZoom(stepZoomValue(zoom, -1));
              }}
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M3.5 8h9" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.mobilePillZoomReadout}`}
              aria-label={t('viewer.zoom.resetZoom', { zoom })}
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
              aria-label={t('viewer.toolbar.zoomIn')}
              disabled={!fitToWidth && manualZoom >= MAX_ZOOM}
              onClick={() => {
                setFitToWidth(false);
                setManualZoom(stepZoomValue(zoom, 1));
              }}
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M3.5 8h9M8 3.5v9"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                />
              </svg>
            </button>
            <button
              type="button"
              className={styles.button}
              aria-pressed={fitToWidth}
              onClick={() => setFitToWidth((on) => !on)}
            >
              {t('viewer.toolbar.fit')}
            </button>
          </div>
        </footer>
      </div>
    );
  }

  return (
    <footer className={`${styles.statusBar} no-print`} aria-label={t('viewer.status.label')}>
      <div className={styles.statusBarLeft}>
        <span className={styles.statusFormatBadge}>{doc.format.toUpperCase()}</span>
        {doc.kind === 'presentation' ? (
          <span className={styles.statusBarItem}>
            {doc.slides.length === 0
              ? '0 slides'
              : t('viewer.status.slideCount', { current: activeSlideIndex + 1, total: doc.slides.length })}
          </span>
        ) : pageTelemetry !== null ? (
          <div className={styles.statusPageNav} role="group" aria-label={t('viewer.toolbar.pageNavigation')}>
            <button
              type="button"
              className={styles.statusNavButton}
              aria-label={t('viewer.toolbar.previousPage')}
              disabled={pageTelemetry.current <= 1}
              onClick={() => jumpToDocumentPage(pageTelemetry.current - 1)}
            >
              ‹
            </button>
            <span className={styles.statusBarItem}>
              Page {pageTelemetry.current} of {pageTelemetry.total}
            </span>
            <button
              type="button"
              className={styles.statusNavButton}
              aria-label={t('viewer.toolbar.nextPage')}
              disabled={pageTelemetry.current >= pageTelemetry.total}
              onClick={() => jumpToDocumentPage(pageTelemetry.current + 1)}
            >
              ›
            </button>
          </div>
        ) : (
          <span className={styles.statusBarItem}>
            {mode === 'reflow' ? t('viewer.announce.readerView') : t('viewer.announce.pagesView')}
          </span>
        )}
        <span className={styles.statusDot} aria-hidden="true">
          ·
        </span>
        <span className={styles.statusBarItem}>
          {integrity.wordCount.toLocaleString()}{' '}
          {integrity.wordCount === 1 ? 'word' : 'words'}
        </span>
        {integrity.readingTimeMinutes > 0 && (
          <>
            <span
              className={`${styles.statusDot} ${styles.statusBarMetaSecondary}`}
              aria-hidden="true"
            >
              ·
            </span>
            <span className={`${styles.statusBarItem} ${styles.statusBarMetaSecondary}`}>
              {integrity.readingTimeMinutes} min read
            </span>
          </>
        )}
      </div>
      <div className={styles.statusBarRight}>
        {doc.kind === 'pdf' && doc.a11yInference?.lineRoleModel !== undefined && (
          <span
            className={`${styles.statusBarItem} ${styles.statusBarMetaSecondary}`}
            data-testid="line-role-model-indicator"
            tabIndex={0}
            title={t('viewer.status.lineRoleModelTitle', {
              version: doc.a11yInference.lineRoleModel.modelVersion,
              tag: doc.a11yInference.lineRoleModel.releaseTag ?? '—',
              sha: (doc.a11yInference.lineRoleModel.sha256 ?? '').slice(0, 12),
            })}
          >
            {t('viewer.status.lineRoleModel')}
          </span>
        )}
        {fontSubstitutions.length > 0 && (
          <>
            <button
              type="button"
              className={`${styles.statusBarAction} ${styles.statusBarMetaSecondary}`}
              data-testid="font-substitutions-notice"
              title={t('viewer.status.fontSubstitutions', {
                list: fontSubstitutions.map((f) => `${f.requestedName} → ${f.twinName}`).join(' · '),
              })}
              onClick={openFontsInInspector}
            >
              {fontSubstitutions.length === 1
                ? t('viewer.status.fontsSubstituted', { count: 1 })
                : t('viewer.status.fontsSubstituted', { count: fontSubstitutions.length })}
            </button>
            <span
              className={`${styles.statusDot} ${styles.statusBarMetaSecondary}`}
              aria-hidden="true"
            >
              ·
            </span>
          </>
        )}
        <span
          className={`${styles.statusLocalBadge} ${styles.statusBarMetaSecondary}`}
          title={t('viewer.status.localTitle')}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M8 2 3 4.2v3.6c0 3.1 2.1 5.6 5 6.4 2.9-.8 5-3.3 5-6.4V4.2L8 2Z"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinejoin="round"
            />
            <path
              d="m5.8 8.1 1.5 1.5 3-3.1"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {t('viewer.status.localOnly')}
        </span>
        <span
          className={`${styles.statusDot} ${styles.statusBarMetaSecondary}`}
          aria-hidden="true"
        >
          ·
        </span>
        <button
          ref={inspectorButtonRef}
          type="button"
          className={styles.statusBarAction}
          data-testid="inspector-trigger"
          aria-label={t('viewer.toolbar.inspectorTitle', { status: integrityLabel })}
          aria-pressed={inspectorOpen}
          title={t('viewer.toolbar.inspectorTitle', { status: integrityLabel })}
          data-integrity-grade={integrity.grade}
          onClick={toggleInspectorPanel}
        >
          <span className={styles.statusIntegrityDot} aria-hidden="true" />
          <span>
            {integrity.grade === 'verified'
              ? t('viewer.status.verified')
              : integrity.grade === 'advisory'
                ? t('viewer.integrity.advisory')
                : t('viewer.integrity.degraded')}
          </span>
        </button>
        <span className={styles.statusDot} aria-hidden="true">
          ·
        </span>
        <button
          type="button"
          className={styles.statusBarAction}
          aria-label={t('viewer.shortcuts.open')}
          onClick={() => setShortcutsOpen(true)}
        >
          <span>{t('viewer.status.shortcuts')}</span>
          <kbd className={styles.statusKbd}>?</kbd>
        </button>
      </div>
    </footer>
  );
}
