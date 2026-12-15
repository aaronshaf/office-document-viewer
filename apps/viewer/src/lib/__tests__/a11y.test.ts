import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  focusFirstFocusable,
  getFocusableElements,
  preferredScrollBehavior,
  prefersReducedMotion,
  trapFocusKeyDown,
} from '../a11y';

function fakeEl(id: string, opts: { hidden?: boolean; ariaHidden?: boolean; inert?: boolean; tabIndex?: number } = {}) {
  const el = {
    id,
    hidden: opts.hidden === true,
    tabIndex: opts.tabIndex ?? 0,
    focused: false,
    getAttribute(name: string) {
      if (name === 'aria-hidden' && opts.ariaHidden) return 'true';
      return null;
    },
    closest() {
      return opts.inert ? {} : null;
    },
    focus() {
      el.focused = true;
      (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement = el;
    },
  };
  return el;
}

afterEach(() => {
  delete (globalThis as unknown as { document?: unknown }).document;
  delete (globalThis as unknown as { window?: unknown }).window;
  delete (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
  vi.restoreAllMocks();
});

describe('a11y focus & motion helpers', () => {
  it('filters hidden, aria-hidden, and inert elements in DOM order', () => {
    const a = fakeEl('a');
    const b = fakeEl('b', { hidden: true });
    const c = fakeEl('c', { ariaHidden: true });
    const d = fakeEl('d', { inert: true });
    const e = fakeEl('e');
    const container = {
      querySelectorAll: () => [a, b, c, d, e],
    } as unknown as HTMLElement;
    expect(getFocusableElements(container).map((el) => el.id)).toEqual(['a', 'e']);
  });

  it('focusFirstFocusable focuses the first interactive control and traps Tab wrapping', () => {
    class MockHTMLElement {}
    const a = Object.assign(new MockHTMLElement(), fakeEl('a'));
    const b = Object.assign(new MockHTMLElement(), fakeEl('b'));
    const c = Object.assign(new MockHTMLElement(), fakeEl('c'));
    (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = MockHTMLElement;
    (globalThis as unknown as { document: { activeElement: unknown } }).document = {
      activeElement: null,
    };

    const list = [a, b, c];
    const container = {
      tabIndex: -1,
      querySelectorAll: () => list,
      contains: (node: unknown) => list.includes(node as typeof a),
      focus: vi.fn(),
    } as unknown as HTMLElement;

    const doc = (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document;
    expect(focusFirstFocusable(container)).toBe(true);
    expect(doc.activeElement?.id).toBe('a');

    // Tab from last wraps to first
    c.focus();
    const tabFwd = { key: 'Tab', shiftKey: false, preventDefault: vi.fn() };
    expect(trapFocusKeyDown(container, tabFwd)).toBe(true);
    expect(tabFwd.preventDefault).toHaveBeenCalledTimes(1);
    expect(doc.activeElement?.id).toBe('a');

    // Shift+Tab from first wraps to last
    const tabBack = { key: 'Tab', shiftKey: true, preventDefault: vi.fn() };
    expect(trapFocusKeyDown(container, tabBack)).toBe(true);
    expect(tabBack.preventDefault).toHaveBeenCalledTimes(1);
    expect(doc.activeElement?.id).toBe('c');

    // Non-Tab keys pass through untouched
    const esc = { key: 'Escape', shiftKey: false, preventDefault: vi.fn() };
    expect(trapFocusKeyDown(container, esc)).toBe(false);
    expect(esc.preventDefault).not.toHaveBeenCalled();
  });

  it('respects prefers-reduced-motion for scroll behavior', () => {
    (globalThis as unknown as { window: unknown }).window = {
      matchMedia: (query: string) => ({ matches: query.includes('prefers-reduced-motion') }),
    };
    expect(prefersReducedMotion()).toBe(true);
    expect(preferredScrollBehavior()).toBe('auto');

    (globalThis as unknown as { window: unknown }).window = {
      matchMedia: () => ({ matches: false }),
    };
    expect(prefersReducedMotion()).toBe(false);
    expect(preferredScrollBehavior()).toBe('smooth');
  });
});
