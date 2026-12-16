import type { CSSProperties, RefObject } from 'react';
import type { OfficeDocumentIR } from '@office-document-viewer/core';
import type { OutlineItem } from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import styles from '../../App.module.css';

export interface OutlineSidebarProps {
  readonly doc: OfficeDocumentIR;
  readonly isPresentation: boolean;
  readonly isPdf: boolean;
  readonly outline: readonly OutlineItem[];
  readonly activeSlideIndex: number;
  readonly activeHeadingId: string | null;
  readonly outlineButtonRef: RefObject<HTMLButtonElement | null>;
  readonly onCollapse: () => void;
  readonly onJumpToSlide: (index: number) => void;
  readonly onJumpToOutline: (id: string) => void;
}

export function OutlineSidebar({
  doc,
  isPresentation,
  isPdf,
  outline,
  activeSlideIndex,
  activeHeadingId,
  outlineButtonRef,
  onCollapse,
  onJumpToSlide,
  onJumpToOutline,
}: OutlineSidebarProps) {
  const { t } = useTranslation();

  return (
    <aside className={`${styles.sidebar} no-print`} aria-label={t('viewer.menuItems.outline')}>
      <div className={`${styles.panelHeader} ${styles.sidebarHeader}`}>
        <button
          type="button"
          className={`${styles.button} ${styles.iconButton} ${styles.sidebarCollapseBtn}`}
          aria-label={t('viewer.outline.hide')}
          title={t('viewer.outline.hide')}
          onClick={() => {
            onCollapse();
            requestAnimationFrame(() => {
              outlineButtonRef.current?.focus();
            });
          }}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M13 8H3.5M7.5 3.75 3.25 8l4.25 4.25"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <h2 className={styles.panelTitle}>
          {isPresentation
            ? t('viewer.outline.slidesCount', { n: doc.kind === 'presentation' ? doc.slides.length : 0 })
            : t('viewer.menuItems.outline')}
        </h2>
      </div>
      {isPresentation && doc.kind === 'presentation' ? (
        doc.slides.length === 0 ? (
          <p className={styles.muted}>{t('viewer.outline.noSlides')}</p>
        ) : (
          <ul className={styles.outlineList}>
            {doc.slides.map((slide) => {
              const slideLabel = t('viewer.outline.slideLine', {
                n: slide.index + 1,
                title: slide.title?.trim() || t('viewer.outline.slideNumber', { n: slide.index + 1 }),
              });
              return (
                <li key={slide.index}>
                  <button
                    type="button"
                    className={styles.outlineButton}
                    aria-current={activeSlideIndex === slide.index ? 'true' : undefined}
                    title={slideLabel}
                    onClick={() => onJumpToSlide(slide.index)}
                  >
                    <span className={styles.outlineLabel}>{slideLabel}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )
      ) : outline.length === 0 ? (
        <p className={styles.muted}>
          {isPdf ? t('viewer.outline.noBookmarks') : t('viewer.outline.noHeadings')}
        </p>
      ) : (
        <ul className={styles.outlineList}>
          {outline.map((item) => (
            <li
              key={item.id}
              style={{ '--outline-depth': Math.max(0, item.level - 1) } as CSSProperties}
            >
              <button
                type="button"
                className={styles.outlineButton}
                aria-current={activeHeadingId === item.id ? 'location' : undefined}
                title={item.text}
                onClick={() => onJumpToOutline(item.id)}
              >
                <span className={styles.outlineLabel}>{item.text}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
