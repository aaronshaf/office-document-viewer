# UI Design & Modern Web Guidance References

When applying a design pass (`"apply design pass"`) or building/refining UI in `apps/viewer/`, follow these four reference repositories and their core principles:

## 1. Core Design Guidance — [`nutlope/hallmark`](https://github.com/nutlope/hallmark)
- **Built from the job:** Every control and layout element exists to serve the reader's task (reading, inspecting, comparing, citing Office documents), never decorative chrome.
- **Refuse AI-generated tells (Reflex gates):** Avoid reflexive eyebrow-above-every-heading patterns, excessive uppercase tracked-capital micro-labels everywhere, gratuitous colored words in headlines, empty decorative frames, or generic SaaS card grids.
- **Material & paper discipline:** Treat the document canvas as real paper with quiet, tactile surrounding chrome so typography, margins, equations, charts, and tables take center stage.
- **Hard Floor (never ship regressions):** WCAG AA+ contrast, visible keyboard focus rings (`:focus-visible`), `prefers-reduced-motion: reduce`, honest UI states (no fake/dead controls), and clean responsive layouts.

## 2. Polish & Detail — [`pbakaus/impeccable`](https://github.com/pbakaus/impeccable)
- **Spacing, rhythm & alignment:** Consistent typographic scale, optical alignment in toolbars/sidebars, tight control groupings with clear visual hierarchy.
- **Clarify copy & states:** Direct, concise labels; clean empty, loading, and error states; hardened overflow/truncation/i18n behavior.
- **Intentional micro-feedback:** Crisp, fast state transitions (`aria-pressed`, copy confirmations, jump-to-element highlights) without visual noise.

## 3. Accessible React 19+ Behaviors — [`vercel-labs/ui`](https://github.com/vercel-labs/ui) (`@ui-sdk/core` / `@ui-sdk/react`)
- **Behavior-driven UI primitives:** Separate state/behavior (focus recovery, Escape dismissal, outside-click dismissal, roving tabindex, popup positioning, selection, ARIA attributes) cleanly from styling.
- **Strict keyboard & screen-reader ergonomics:** Every modal, popover, tablist, and menu supports full keyboard navigation, restores focus on dismiss, and preserves exact accessible names.

## 4. Current Web Platform Patterns — [`GoogleChrome/modern-web-guidance`](https://github.com/GoogleChrome/modern-web-guidance)
- **Prefer native web platform APIs over heavy JS:** `<dialog>`, Popover API, CSS Custom Highlight API (`CSS.highlights`), CSS Container Queries, `oklch()` / `color-mix()`, `text-wrap: balance` / `pretty`, `scrollbar-gutter: stable`, native MathML, and clean progressive enhancement with lightweight fallbacks.
- **Performance & accessibility first:** Use browser-optimized primitives with built-in accessibility affordances and zero unnecessary polyfills.
