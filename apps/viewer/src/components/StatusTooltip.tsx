import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import styles from './StatusTooltip.module.css';

interface TooltipPosition {
  readonly top: number;
  readonly left: number;
  readonly arrowLeft: number;
  readonly placement: 'top' | 'bottom';
}

const GAP_PX = 9;
const VIEWPORT_PAD_PX = 12;
const OPEN_DELAY_MS = 60;
const CLOSE_DELAY_MS = 110;

function useFloatingTooltip(tip: string | undefined) {
  const tipId = useId();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<TooltipPosition | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleOpen = useCallback(() => {
    if (!tip) return;
    clearTimers();
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      setOpen(true);
    }, OPEN_DELAY_MS);
  }, [clearTimers, tip]);

  const openImmediately = useCallback(() => {
    if (!tip) return;
    clearTimers();
    setOpen(true);
  }, [clearTimers, tip]);

  const scheduleClose = useCallback(() => {
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, CLOSE_DELAY_MS);
  }, [clearTimers]);

  const closeImmediately = useCallback(() => {
    clearTimers();
    setOpen(false);
  }, [clearTimers]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeImmediately();
      }
    };
    const onViewportChange = () => closeImmediately();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onViewportChange, true);
      window.removeEventListener('resize', onViewportChange);
    };
  }, [closeImmediately, open]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const trigger = triggerRef.current;
    const bubble = tooltipRef.current;
    if (!trigger || !bubble) return;

    const rect = trigger.getBoundingClientRect();
    const tipRect = bubble.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let placement: 'top' | 'bottom' = 'top';
    let top = rect.top - tipRect.height - GAP_PX;
    if (top < VIEWPORT_PAD_PX && rect.bottom + GAP_PX + tipRect.height <= vh - VIEWPORT_PAD_PX) {
      placement = 'bottom';
      top = rect.bottom + GAP_PX;
    } else if (top < VIEWPORT_PAD_PX) {
      placement = rect.top >= vh - rect.bottom ? 'top' : 'bottom';
      top =
        placement === 'top'
          ? Math.max(VIEWPORT_PAD_PX, rect.top - tipRect.height - GAP_PX)
          : Math.min(vh - tipRect.height - VIEWPORT_PAD_PX, rect.bottom + GAP_PX);
    }

    const triggerCenterX = rect.left + rect.width / 2;
    const rawLeft = triggerCenterX - tipRect.width / 2;
    const left = Math.max(
      VIEWPORT_PAD_PX,
      Math.min(rawLeft, vw - tipRect.width - VIEWPORT_PAD_PX),
    );
    const arrowLeft = Math.max(
      14,
      Math.min(tipRect.width - 14, triggerCenterX - left),
    );

    setPos({ top, left, arrowLeft, placement });
  }, [open, tip]);

  const portal =
    open && tip && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={tooltipRef}
            id={tipId}
            role="tooltip"
            className={styles.tooltip}
            data-placement={pos?.placement ?? 'top'}
            data-ready={pos !== null ? 'true' : 'false'}
            style={
              pos !== null
                ? ({
                    top: `${pos.top}px`,
                    left: `${pos.left}px`,
                    '--arrow-left': `${pos.arrowLeft}px`,
                  } as React.CSSProperties)
                : { top: '-9999px', left: '-9999px' }
            }
            onMouseEnter={clearTimers}
            onMouseLeave={scheduleClose}
          >
            <span className={styles.arrow} aria-hidden="true" />
            <span className={styles.body}>{tip}</span>
          </div>,
          document.body,
        )
      : null;

  return {
    tipId,
    open,
    triggerRef,
    scheduleOpen,
    openImmediately,
    scheduleClose,
    closeImmediately,
    portal,
  };
}

/**
 * Accessible glossary term with dotted underline and custom floating tooltip.
 * Supports hover (WCAG 1.4.13 hoverable), keyboard focus, and Escape dismissal.
 */
export function GlossaryTerm({
  label,
  definition,
  children,
  className,
  subtle = false,
}: {
  readonly label?: string;
  readonly definition: string;
  readonly children?: ReactNode;
  readonly className?: string;
  readonly subtle?: boolean;
}) {
  const tip = useFloatingTooltip(definition);
  const content = children ?? label;
  const triggerClass = [subtle ? styles.subtleTerm : styles.term, className].filter(Boolean).join(' ');

  return (
    <>
      <abbr
        ref={(el) => {
          tip.triggerRef.current = el;
        }}
        className={triggerClass}
        tabIndex={0}
        data-tooltip={definition}
        aria-describedby={tip.open ? tip.tipId : undefined}
        onMouseEnter={tip.scheduleOpen}
        onMouseLeave={tip.scheduleClose}
        onFocus={tip.openImmediately}
        onBlur={tip.closeImmediately}
      >
        {content}
      </abbr>
      {tip.portal}
    </>
  );
}

/**
 * Button with a custom floating tooltip attached directly via `aria-describedby`
 * (no nested interactive wrappers, no ugly OS `title` delay).
 */
export function TooltipButton({
  tooltip,
  children,
  onMouseEnter,
  onMouseLeave,
  onFocus,
  onBlur,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  readonly tooltip?: string;
}) {
  const tip = useFloatingTooltip(tooltip);

  return (
    <>
      <button
        {...rest}
        ref={(el) => {
          tip.triggerRef.current = el;
        }}
        data-tooltip={tooltip}
        aria-describedby={tip.open && tooltip ? tip.tipId : rest['aria-describedby']}
        onMouseEnter={(e) => {
          tip.scheduleOpen();
          onMouseEnter?.(e);
        }}
        onMouseLeave={(e) => {
          tip.scheduleClose();
          onMouseLeave?.(e);
        }}
        onFocus={(e) => {
          tip.openImmediately();
          onFocus?.(e);
        }}
        onBlur={(e) => {
          tip.closeImmediately();
          onBlur?.(e);
        }}
      >
        {children}
      </button>
      {tip.portal}
    </>
  );
}
