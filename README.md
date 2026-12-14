# Office Document Viewer

[![CI](https://github.com/aaronshaf/office-document-viewer/actions/workflows/ci.yml/badge.svg)](https://github.com/aaronshaf/office-document-viewer/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)

Client-side browser viewer that parses `.docx` (deep ECMA-376 / ISO 29500), `.odt`, `.pptx`, and `.odp` directly into semantic, accessible HTML, CSS, SVG, and MathML. Parsing, layout, and rendering run entirely in the browser—no upload pipeline, no server-side conversion, and no document bytes leave the client unless you explicitly fetch them yourself.

## Key capabilities

### Academic and scholarly fidelity

- **OMML → native MathML, LaTeX & speech** — equations, boxed layouts (`m:borderBox`), phantoms (`m:phant`), clean LaTeX conversion (`mathMlToLatex`), and spoken English ARIA labels (`mathMlToSpeech`)
- **Client-side WMF / EMF → SVG transcoder** — zero-dependency, fuzz-hardened binary metafile renderer turning legacy Word vector figures into crisp inline SVGs (with graceful fallback on malformed binaries)
- **ChartML → SVG** — column, bar, stacked, 100% stacked, line, area, pie, doughnut, scatter, combo, error bars, and data labels
- **Layout & pagination** — IEEE-style continuous multi-column sections, footnotes and endnotes with hover preview, tight float wrap, copy-safe margin line numbers, calibrated thesis pagination, and incremental page streaming (`paginateDocumentIncremental`)
- **Markup & accessibility** — threaded and resolved comments, styled DrawingML / VML text boxes, 3-mode tracked-changes review (`Final | Markup | Original`), and WAI-ARIA table `scope` / `id` / `headers` associations
- **International text** — Hebrew / Arabic RTL, Japanese / Chinese CJK, and international numbering formats (`hebrew1` / `hebrew2`, `arabicAbjad` / `arabicAlpha`, `aiueo`, `iroha`, Korean, and CJK lists)

### Academic reader workspace

The standalone app (`apps/viewer`) layers a reading workspace on the same engine:

| Feature | Description |
|---------|-------------|
| Document integrity | Grades each open: **Verified**, **Advisory**, or **Degraded** |
| Academic index & citations | Heading outline, figure/table/equation index, cross-reference hover/focus preview popovers, and References / DOI export (BibTeX, RIS, CSL-JSON) |
| Export | Single-file self-contained **Archival HTML** (inlined base64 assets + strict CSP), Markdown, and merged-cell CSV / TSV from tables |
| Annotations | Client-side, non-destructive highlights and notes (CSS Custom Highlight API) |
| Compare & Redline | Unified or synchronized **Split-pane** `.docx` diff with table-row diffing, `Alt+P` / `Alt+N` change navigation, and standalone **Redline HTML** export |
| Reader UX | Equation click-to-copy (**LaTeX**, MathML, Plain Text, Deep Link), progressive Web Worker parse bar, keyboard shortcuts (`?`), archival Light / Dark / High-Contrast themes (21:1 in high-contrast modes), and locally bundled OpenDyslexic reading mode |

## Verification and formal assurance

| Layer | What runs | Gate command |
|-------|-----------|--------------|
| **ECMA-376 / ODF spec clauses** | **96/96** executable conformance clauses (OPC, WordprocessingML, DrawingML, ChartML, OMML, ODF 1.3, WAI-ARIA, security) | `pnpm validate:spec` — [research/ecma376-docx-compliance.md](research/ecma376-docx-compliance.md) |
| **Formal facts conformance** | **25/25** Lean-backed suites (**190/190** vectors) & **76/76** cross-format fixtures (`DOCX↔ODT`, `PPTX↔ODP`, Alloy counterexamples) synced from [`office-format-facts`](https://github.com/aaronshaf/office-format-facts) | `pnpm validate:facts` — [research/facts-compliance-matrix.md](research/facts-compliance-matrix.md) |
| **Validation corpus** | **126** documents (**109** real academic / multilingual fixtures + **17** synthetic); **103/103** academic docs at **Verified** integrity; **95** `.docx` files ≥ **98%** XML→HTML word recall | `pnpm validate:coverage` |
| **Visual parity & text oracle** | LibreOffice text-order recall (`validate:oracle`) and pure-TypeScript 8×8 windowed SSIM pixel diffing (`validate:visual`) | `pnpm validate:oracle` / `pnpm validate:visual` |
| **Mutation-audited oracles** | **12** core + renderer modules audited with `@tanstack/oracles` (`xml/parser.ts` 99.8%, `opc.ts` 100%, `sections.ts` 100%, `sanitize.ts` 100%, `numbering.ts` 100%, `chart.ts` 99.6%, `escape.ts` 99.0%, `zip.ts` 98.2%, `math.ts` 97.8%, `fields.ts` 97.3%) | `pnpm test:oracles` |
| **Spock TLA+ models** | State-machine verification under `specs/` (`load_coordinator`, `paginator`, `asset_registry`) | `pnpm test:spock` |
| **Tear concurrency** | Deterministic async race-condition stress tests (`coordinator`, `assets`) | `pnpm test:tear` |
| **Browser E2E** | Playwright + `axe-core` (desktop and mobile; zero critical / serious violations) | `pnpm test:e2e` |
| **Performance** | Parse + render latency benchmark gate | `pnpm validate:bench` |

Fast local workflow: `pnpm validate:precommit` runs affected typecheck, Vitest, spec clauses, Lean facts conformance, Tear, Spock, and coverage gates via `tools/validation/src/ci/runAffected.ts`.

## Workspace layout

| Package | Role |
|---------|------|
| `@office-document-viewer/core` (`packages/core`) | DOM-free archive, OPC/XML, OOXML/ODF parsers, WMF/EMF→SVG, MathML→LaTeX/speech, table diff, shared IR |
| `@office-document-viewer/paginator` (`packages/paginator`) | Calibrated flow → paginated layout with injectable DOM/heuristic measurement & incremental streaming |
| `@office-document-viewer/renderer` (`packages/renderer`) | Semantic HTML/CSS/SVG/MathML renderer, archival HTML export, and `<office-document-viewer>` Web Component |
| `@office-document-viewer/viewer` (`apps/viewer`) | Vite + React 19 academic reader reference application |
| `tools/validation` | Corpus telemetry, 96-clause spec runner, Lean facts oracle, SSIM visual diff, benchmarks, synthetic fixtures |

Requires **Node ≥ 22** and **pnpm 10** (`packageManager` in root `package.json`).

## Quick start

```sh
pnpm install
pnpm hooks:install   # optional: fast pre-commit via .githooks
pnpm dev             # reference viewer
```

### Library API

```ts
import { parseDocumentWithProgress } from '@office-document-viewer/core';
import { exportSelfContainedHtml, mountDocument } from '@office-document-viewer/renderer';

const bytes = new Uint8Array(await (await fetch('/paper.docx')).arrayBuffer());
const doc = parseDocumentWithProgress(bytes, {}, ({ phase, fraction }) => {
  console.log(phase, Math.round(fraction * 100) + '%');
});
const mount = document.getElementById('stage')!;
const handle = mountDocument(mount, doc, { mode: 'page-sheet', theme: 'light' });
// handle.outline — heading outline
// handle.dispose() — release blob URLs and tear down DOM

// Single-file offline archival export (base64 images/fonts + strict CSP):
const archivalHtml = exportSelfContainedHtml(doc, { theme: 'light' });
```

### Zero-framework Web Component

```html
<script type="module">
  import { registerOfficeDocumentViewer } from '@office-document-viewer/renderer/web-component';
  registerOfficeDocumentViewer();
</script>

<office-document-viewer src="/paper.docx" mode="page-sheet" theme="light">
  <div slot="toolbar">Custom toolbar controls</div>
  <p slot="empty">Drop a .docx, .odt, .pptx, or .odp file to begin.</p>
</office-document-viewer>
```

Attributes: `src` (URL), `mode` (`reflow` | `page-sheet` | `paginated`), `theme`, `show-markup`, `dyslexia`. Events: `odv-load` (detail: `{ doc, integrity }`), `odv-error` (detail: `{ error }`).

Programmatic API on the element: `loadDocument(ir)`, `loadBytes(bytes)`, `loadUrl(url)`, `getOutline()`, `exportArchivalHtml(options)`.

## Command reference

| Command | Purpose |
|---------|---------|
| `pnpm dev` | Viewer dev server |
| `pnpm build` | Production build for all workspace packages |
| `pnpm validate:precommit` | Affected fast gate (typecheck, unit tests, spec, facts, Tear, Spock, coverage) |
| `pnpm validate:spec` | 96-clause ECMA-376 / ODF executable suite |
| `pnpm validate:facts` | 25-suite / 190-vector Lean conformance harness |
| `pnpm validate:coverage` | 126-document corpus integrity & recall telemetry |
| `pnpm validate:bench` | Performance benchmarks |
| `pnpm validate:oracle` | LibreOffice text-order oracle |
| `pnpm validate:visual` | Pure-TS SSIM visual-parity comparison |
| `pnpm test:e2e` | Playwright + axe accessibility E2E |

## Security posture (read-only client)

Active content (macros, ActiveX), dangerous hyperlink schemes (`javascript:`, `vbscript:`, `data:`), zip-bomb / path-traversal archive entries, and unsafe MathML/SVG/script paths are rejected or stripped. See [research/ecma376-docx-compliance.md](research/ecma376-docx-compliance.md) for intentional non-goals and hardening notes.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Third-party validation corpus provenance and upstream licenses are documented in [tools/validation/corpus/academic/SOURCES.md](tools/validation/corpus/academic/SOURCES.md), and vendored specification fixtures under `tools/validation/vendor/office-format-facts/` are CC0-1.0.
