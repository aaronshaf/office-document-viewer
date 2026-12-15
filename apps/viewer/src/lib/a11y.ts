/**
 * Shared accessibility primitives for keyboard focus management and motion preferences.
 */

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function isElementVisibleForFocus(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') {
    return false;
  }
  if (el.closest('[inert], [hidden]') !== null) {
    return false;
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
  }
  return true;
}

/** Returns keyboard-focusable controls inside `container` in DOM order. */
export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    isElementVisibleForFocus,
  );
}

/** Moves focus into a newly opened dialog/sheet without scrolling the background. */
export function focusFirstFocusable(container: HTMLElement | null): boolean {
  if (container === null) {
    return false;
  }
  const focusables = getFocusableElements(container);
  const first = focusables[0];
  if (first !== undefined) {
    first.focus({ preventScroll: true });
    return true;
  }
  if (container.tabIndex >= -1) {
    container.focus({ preventScroll: true });
    return true;
  }
  return false;
}

/**
 * Traps Tab / Shift+Tab focus within a modal container (WAI-ARIA APG Dialog pattern).
 * Returns `true` when the keydown event was handled.
 */
export function trapFocusKeyDown(
  container: HTMLElement | null,
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>,
): boolean {
  if (container === null || event.key !== 'Tab') {
    return false;
  }
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus({ preventScroll: true });
    return true;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (event.shiftKey) {
    if (active === null || active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus({ preventScroll: true });
      return true;
    }
  } else if (active === null || active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus({ preventScroll: true });
    return true;
  }
  return false;
}

/** True when the OS / browser requests reduced motion. */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** Respects `prefers-reduced-motion: reduce` for programmatic scrolling. */
export function preferredScrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}
