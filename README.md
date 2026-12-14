# Office Document Viewer

Client-side browser viewer that unzips `.docx` (deep ECMA-376 / ISO 29500), `.odt`, `.pptx`, and `.odp` directly into semantic, accessible HTML, CSS, SVG, and MathML. Parsing, layout, and rendering run entirely in the browser—no upload pipeline, no server-side conversion, and no document bytes leave the client unless you explicitly fetch them yourself.

## Key capabilities

### Academic and scholarly fidelity

- **OMML → native MathML** — equations, boxed layouts (`m:borderBox`), and phantoms (`m:phant`)
- **ChartML → SVG** — column, bar, stacked, 100% stacked, line, area, pie, doughnut, scatter, combo, error bars, and data labels
- **Layout** — IEEE-style continuous multi-column sections, footnotes and endnotes with hover preview, tight float wrap, copy-safe margin line numbers
- **Markup** — threaded and resolved comments, styled DrawingML / VML text boxes, tracked changes
- **International text** — Hebrew / Arabic RTL, Japanese / Chinese CJK, numbering formats (`hebrew1` / `hebrew2`, `arabicAbjad` / `arabicAlpha`, `aiueo`, `iroha`, Korean and CJK lists)

### Academic reader workspace

The standalone app (`apps/viewer`) layers a reading workspace on the same engine:

| Feature | Description |
|--------|-------------|
| Document integrity | Grades each open: **Verified**, **Advisory**, or **Degraded** |
| Academic index | Outline plus references / DOI export (BibTeX, RIS, CSL-JSON) |
| Export | Markdown; merged-cell CSV / TSV from tables |
| Annotations | Client-side, non-destructive highlights and notes (CSS Custom Highlight API) |
| Compare | Two-version `.docx` diff in a native `<dialog>` |
| Reader UX | Equation click-to-copy, keyboard shortcuts (`?`), archival Light / Dark / High-Contrast themes (21:1 in light and dark high-contrast modes), locally bundled OpenDyslexic reading mode |

## Verification and formal assurance

| Layer | What runs | Current gate |
|-------|-----------|--------------|
| **ECMA-376 clauses** | **68+** executable conformance checks | `pnpm validate:spec` — matrix in [research/ecma376-docx-compliance.md](research/ecma376-docx-compliance.md) |
| **Validation corpus** | **126** documents (**109** real academic / multilingual fixtures + **17** synthetic); **103/103** academic docs at **Verified** integrity; **95** `.docx` files ≥ **98%** XML→HTML word recall | `pnpm validate:coverage` |
| **Mutation-audited oracles** | **12** core + renderer modules at **~97.8%+** kill rate (`@tanstack/oracles`, oracle-gap runs), including `xml/parser.ts` **99.8%**, `opc.ts` **100%**, `sections.ts` **100%**, `sanitize.ts` **100%**, `numbering.ts` **100%**, `chart.ts` **99.6%**, `escape.ts` **99.0%**, `zip.ts` **98.2%**, `math.ts` **97.8%**, `fields.ts` **97.3%** | `pnpm validate:oracle` (nightly / validation area) |
| **Spock TLA+ models** | **7/7** state machines under `specs/` | `pnpm test:spock` |
| **Tear concurrency** | **80/80** stress passes @ 40 runs (pre-commit) | `pnpm test:tear` |
| **Browser E2E** | Playwright + `axe-core` (desktop and mobile; zero critical / serious violations) | `pnpm test:e2e` |
| **Performance** | Parse + render benchmark gate | `pnpm validate:bench` |

Fast local workflow: `pnpm validate:precommit` runs affected typecheck, Vitest, oracles, Tear, and related checks via `tools/validation/src/ci/runAffected.ts`.

## Workspace layout

| Package | Role |
|---------|------|
| `@office-document-viewer/core` (`packages/core`) | DOM-free archive, OPC/XML, OOXML parsers, shared document IR |
| `@office-document-viewer/paginator` (`packages/paginator`) | Flow → paginated layout with injectable measurement |
| `@office-document-viewer/renderer` (`packages/renderer`) | Semantic HTML/CSS/SVG/MathML renderer (reflow, page-sheet, paginated, print) |
| `@office-document-viewer/viewer` (`apps/viewer`) | Vite + React 19 reference application |
| `tools/validation` | Corpus telemetry, spec runner, oracle diff, benchmarks, synthetic fixtures |

Requires **Node ≥ 22** and **pnpm 10** (`packageManager` in root `package.json`).

## Quick start

```sh
pnpm install
pnpm hooks:install   # optional: fast pre-commit via .githooks
pnpm dev             # reference viewer
```

### Library API

```ts
import { parseDocument } from '@office-document-viewer/core';
import { mountDocument } from '@office-document-viewer/renderer';

const bytes = new Uint8Array(await (await fetch('/paper.docx')).arrayBuffer());
const doc = parseDocument(bytes);
const mount = document.getElementById('stage')!;
const handle = mountDocument(mount, doc, { mode: 'page-sheet', theme: 'light' });
// handle.outline — heading outline
// handle.dispose() — release blob URLs and tear down DOM
```

### Zero-framework Web Component

```html
<script type="module">
  import { registerOfficeDocumentViewer } from '@office-document-viewer/renderer/web-component';
  registerOfficeDocumentViewer();
</script>

<office-document-viewer
  src="/paper.docx"
  mode="page-sheet"
  theme="light"
></office-document-viewer>
```

Attributes: `src` (URL), `mode` (`reflow` | `page-sheet` | `paginated`), `theme`, `show-markup`, `dyslexia`. Events: `odv-load` (detail: `{ doc, integrity }`), `odv-error` (detail: `{ error }`).

Programmatic API on the element: `loadDocument(ir)`, `loadBytes(bytes)`, `loadUrl(url)`.

## Command reference

| Command | Purpose |
|---------|---------|
| `pnpm dev` | Viewer dev server |
| `pnpm build` | Production build for all workspace packages |
| `pnpm validate:precommit` | Affected fast gate (typecheck, unit tests, oracles, Tear) |
| `pnpm validate:spec` | ECMA-376 executable clause suite |
| `pnpm validate:coverage` | Corpus parse + integrity telemetry vs baseline |
| `pnpm validate:bench` | Performance benchmarks |
| `pnpm validate:oracle` | LibreOffice text-order oracle (validation tooling) |
| `pnpm test:e2e` | Playwright + axe accessibility E2E |

## Security posture (read-only client)

Active content (macros, ActiveX), dangerous hyperlink schemes (`javascript:`, `vbscript:`, `data:`), and unsafe MathML/script paths are rejected or stripped. See [research/ecma376-docx-compliance.md](research/ecma376-docx-compliance.md) for intentional non-goals and hardening notes.

## License

See repository license files per package; validation corpus provenance is documented under `tools/validation/corpus/`.