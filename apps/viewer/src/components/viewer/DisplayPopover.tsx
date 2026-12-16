import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { FlowDocumentIR } from '@office-document-viewer/core';
import type { RenderMode } from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';
import { focusFirstFocusable, trapFocusKeyDown } from '../../lib/a11y';
import type { UseDisplayPreferences } from '../../lib/theme';
import { LanguageSelector } from '../LanguageSelector';
import { ThemeSegmented } from '../ThemeSegmented';
import { TextSizeGlyph } from './TextSizeGlyph';
import { DEFAULT_ZOOM, MAX_ZOOM, MIN_ZOOM } from './viewerHelpers';

export interface DisplayPopoverProps {
  readonly isMobile: boolean;
  readonly displayMenuPlacement: { readonly top: number; readonly right: number };
  readonly displayPopoverRef: RefObject<HTMLDivElement | null>;
  readonly displayMenuButtonRef: RefObject<HTMLButtonElement | null>;
  readonly display: UseDisplayPreferences;
  readonly zoom: number;
  readonly effectiveFitToWidth: boolean;
  readonly manualZoom: number;
  readonly isPresentation: boolean;
  readonly rulerVisible: boolean;
  readonly flowDoc: FlowDocumentIR | null;
  readonly isPdf: boolean;
  readonly mode: RenderMode;
  readonly focusedWidth: boolean;
  readonly computeDisplayMenuPlacement: () => void;
  readonly setDisplayMenuOpen: Dispatch<SetStateAction<boolean>>;
  readonly stepZoom: (direction: -1 | 1) => void;
  readonly setFitToWidth: Dispatch<SetStateAction<boolean>>;
  readonly setManualZoom: Dispatch<SetStateAction<number>>;
  readonly setRulerVisible: Dispatch<SetStateAction<boolean>>;
  readonly setFocusedWidth: Dispatch<SetStateAction<boolean>>;
  readonly setShortcutsOpen: Dispatch<SetStateAction<boolean>>;
}

export function DisplayPopover({
  isMobile,
  displayMenuPlacement,
  displayPopoverRef,
  displayMenuButtonRef,
  display,
  zoom,
  effectiveFitToWidth,
  manualZoom,
  isPresentation,
  rulerVisible,
  flowDoc,
  isPdf,
  mode,
  focusedWidth,
  computeDisplayMenuPlacement,
  setDisplayMenuOpen,
  stepZoom,
  setFitToWidth,
  setManualZoom,
  setRulerVisible,
  setFocusedWidth,
  setShortcutsOpen,
}: DisplayPopoverProps) {
  const { t } = useTranslation();
  const {
    themePreference,
    systemDark,
    contrastPreference,
    highContrast,
    systemHighContrast,
    dyslexiaMode,
    setThemePreference,
    setContrastPreference,
    toggleHighContrast,
    toggleDyslexiaMode,
  } = display;

  // Display settings popover: anchored under the Display button, dismissed by outside click or Escape.
  useEffect(() => {
    const focusId = requestAnimationFrame(() => {
      focusFirstFocusable(displayPopoverRef.current);
    });
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        displayPopoverRef.current?.contains(target) ||
        displayMenuButtonRef.current?.contains(target)
      ) {
        return;
      }
      setDisplayMenuOpen(false);
    };
    computeDisplayMenuPlacement();
    window.addEventListener('resize', computeDisplayMenuPlacement);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      cancelAnimationFrame(focusId);
      window.removeEventListener('resize', computeDisplayMenuPlacement);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [computeDisplayMenuPlacement, displayMenuButtonRef, displayPopoverRef, setDisplayMenuOpen]);

  return (
    <div
      ref={displayPopoverRef}
      id="display-popover"
      className={`${styles.displayPopover} no-print`}
      data-testid="display-popover"
      role="dialog"
      aria-label={t('viewer.display.dialog')}
      tabIndex={-1}
      onKeyDown={(event) => trapFocusKeyDown(displayPopoverRef.current, event)}
      style={isMobile ? undefined : { top: displayMenuPlacement.top, right: displayMenuPlacement.right }}
    >
      <section className={styles.displaySection} aria-labelledby="display-theme-heading">
        <h2 id="display-theme-heading" className={styles.displayHeading}>
          {t('viewer.display.theme')}
        </h2>
        <ThemeSegmented themePreference={themePreference} onChange={setThemePreference} />
        {themePreference === 'system' && (
          <p className={styles.displayNote}>
            {t('viewer.display.followingOs', { mode: systemDark ? t('viewer.display.dark') : t('viewer.display.light') })}
          </p>
        )}
      </section>
      <section className={styles.displaySection} aria-labelledby="display-language-heading">
        <h2 id="display-language-heading" className={styles.displayHeading}>
          {t('viewer.display.language')}
        </h2>
        <LanguageSelector />
      </section>
      <section className={styles.displaySection} aria-labelledby="display-textsize-heading">
        <h2 id="display-textsize-heading" className={styles.displayHeading}>
          {t('viewer.display.textSize')}
        </h2>
        <div className={styles.displayStepper} role="group" aria-label={t('viewer.display.textSize')}>
          <button
            type="button"
            className={styles.button}
            data-testid="display-text-decrease"
            aria-label={t('viewer.display.decreaseText')}
            disabled={!effectiveFitToWidth && manualZoom <= MIN_ZOOM}
            onClick={() => stepZoom(-1)}
          >
            <TextSizeGlyph sign="minus" />
          </button>
          <button
            type="button"
            className={`${styles.button} ${styles.displayStepperReadout}`}
            data-testid="display-text-readout"
            aria-label={t('viewer.zoom.resetText', { zoom })}
            onClick={() => {
              setFitToWidth(false);
              setManualZoom(DEFAULT_ZOOM);
            }}
          >
            {zoom}%
          </button>
          <button
            type="button"
            className={styles.button}
            data-testid="display-text-increase"
            aria-label={t('viewer.display.increaseText')}
            disabled={!effectiveFitToWidth && manualZoom >= MAX_ZOOM}
            onClick={() => stepZoom(1)}
          >
            <TextSizeGlyph sign="plus" />
          </button>
        </div>
      </section>
      <section className={styles.displaySection} aria-labelledby="display-contrast-heading">
        <h2 id="display-contrast-heading" className={styles.displayHeading}>
          {t('viewer.display.contrast')}
        </h2>
        <button
          type="button"
          className={`${styles.button} ${styles.displayToggle}`}
          data-testid="high-contrast-toggle"
          aria-pressed={highContrast}
          onClick={toggleHighContrast}
        >
          {t('viewer.display.highContrast')}
        </button>
        <p className={styles.displayNote}>
          {contrastPreference === 'system' && systemHighContrast
            ? t('viewer.display.highContrastFollowing')
            : t('viewer.display.worksInBoth')}
          {contrastPreference !== 'system' && (
            <>
              {' · '}
              <button
                type="button"
                className={styles.displayLink}
                onClick={() => setContrastPreference('system')}
              >
                {t('viewer.display.resetToOs')}
              </button>
            </>
          )}
        </p>
      </section>
      <section className={styles.displaySection} aria-labelledby="display-reading-heading">
        <h2 id="display-reading-heading" className={styles.displayHeading}>
          {t('viewer.display.reading')}
        </h2>
        <button
          type="button"
          className={`${styles.button} ${styles.displayToggle}`}
          data-testid="dyslexia-toggle"
          aria-pressed={dyslexiaMode}
          onClick={toggleDyslexiaMode}
        >
          {t('viewer.display.dyslexia')}
        </button>
        <p className={styles.displayNote}>{t('viewer.display.dyslexiaNote')}</p>
        {!isPresentation && (
          <>
            <button
              type="button"
              className={`${styles.button} ${styles.displayToggle}`}
              data-testid="ruler-toggle"
              aria-pressed={rulerVisible}
              onClick={() => setRulerVisible((on) => !on)}
            >
              {t('viewer.display.showRuler')}
            </button>
            <p className={styles.displayNote}>{t('viewer.display.rulerNote')}</p>
          </>
        )}
        {(flowDoc !== null || isPdf) && mode === 'reflow' && (
          <>
            <button
              type="button"
              className={`${styles.button} ${styles.displayToggle}`}
              data-testid="focused-width-toggle"
              aria-pressed={focusedWidth}
              onClick={() => setFocusedWidth((on) => !on)}
            >
              {t('viewer.display.focusedWidth')}
            </button>
            <p className={styles.displayNote}>{t('viewer.display.readerNote')}</p>
          </>
        )}
      </section>
      <section className={styles.displaySection} aria-labelledby="display-shortcuts-heading">
        <h2 id="display-shortcuts-heading" className={styles.displayHeading}>
          {t('viewer.menu.help')}
        </h2>
        <button
          type="button"
          className={`${styles.button} ${styles.displayToggle} ${styles.displayShortcutsButton}`}
          data-testid="display-shortcuts-button"
          onClick={() => {
            setDisplayMenuOpen(false);
            setShortcutsOpen(true);
          }}
        >
          <span>{t('viewer.menuItems.shortcuts')}</span>
          <kbd className={styles.shortcutsKeyBadge}>?</kbd>
        </button>
      </section>
    </div>
  );
}
