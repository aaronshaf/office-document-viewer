# Office Document Viewer

[![CI](https://github.com/aaronshaf/office-document-viewer/actions/workflows/ci.yml/badge.svg)](https://github.com/aaronshaf/office-document-viewer/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/demo-GitHub%20Pages-0969da)](https://aaronshaf.github.io/office-document-viewer/)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)

Office Document Viewer renders Office (`.docx`, `.odt`, `.pptx`, `.odp`), fixed-layout OpenXPS / XPS (`.oxps`, `.xps`), and `.pdf` documents in the browser with facts-based visual fidelity, native embedded fonts, and inferable semantic accessibility for blind and sighted readers alike. Everything runs locally in the browser into semantic HTML, CSS, SVG, and MathML—no server conversion, no upload pipeline, and no document bytes leave your machine.

**[Try the live viewer →](https://aaronshaf.github.io/office-document-viewer/)** · **[Visual Parity & Accessibility Status →](https://aaronshaf.github.io/office-document-viewer/status/)**

## Highlights

- **High-fidelity document rendering** — deep ECMA-376 / ISO 29500 `.docx`, ODF `.odt`/`.odp`, `.pptx`, OpenXPS / XPS `.oxps`/`.xps`, and ISO 32000-1 `.pdf` support, including multi-column academic layouts, footnotes/endnotes, headers/footers, embedded fonts, and RTL / CJK text.
- **Native equations, charts & legacy metafiles** — converts OMML to native MathML (with LaTeX copy and spoken ARIA labels), ChartML to SVG, and embedded WMF/EMF metafiles to inline SVG entirely in TypeScript.
- **Improved accessibility for untagged PDFs** — respects explicit PDF structure (`/StructTreeRoot`, `/TU`, `/ActualText`, `/Artifact`) when present, and uses the standalone, zero-dependency [`@office-document-viewer/pdf-a11y`](packages/pdf-a11y) engine to infer multi-column reading order, headings, tables, lists, footnotes, code blocks, form-field labels, and figure landmarks while filtering running headers and footers for screen readers. In **Semantic PDF Pages** mode (`page-sheet`), inferred structure is laid out with exact-bbox headings, paragraphs, lists, ARIA table grids, and math landmarks on top of the visual page canvas—tracked on the [status page](https://aaronshaf.github.io/office-document-viewer/status/).
- **Academic reading workspace** — document integrity grading, outline & figure/table/equation index, cross-reference previews, BibTeX/RIS/CSL-JSON citation export, client-side highlights & notes, side-by-side `.docx` compare with redline HTML export, and single-file archival HTML export.
- **Accessible by default** — WCAG-conscious archival Light, Dark, and High-Contrast themes, locally bundled OpenDyslexic mode, structured table header associations, and full keyboard navigation.
- **Embeddable** — use the core parser, renderer, or `@office-document-viewer/pdf-a11y` as TypeScript libraries, or drop in the zero-framework `<office-document-viewer>` Web Component.

## Quick start

### Embed in your app

Install the packages you need (all are **ESM**, ship TypeScript declarations, and render **locally**—document bytes stay on the client):

```sh
pnpm add @office-document-viewer/core @office-document-viewer/renderer
# optional: pagination, PDF accessibility inference
pnpm add @office-document-viewer/paginator @office-document-viewer/pdf-a11y
```

Supported inputs: `.docx`, `.odt`, `.pptx`, `.odp`, `.pdf`, `.oxps`, and `.xps`.

### TypeScript API

```ts
import { parseDocument, parseDocumentAsync } from '@office-document-viewer/core';
import { inferPdfAccessibility } from '@office-document-viewer/pdf-a11y';
import {
  exportSelfContainedHtml,
  mountDocument,
  renderDocumentToHtml,
  renderPdfDocumentToHtml,
} from '@office-document-viewer/renderer';
import { createHeuristicMeasureAdapter, paginateDocument } from '@office-document-viewer/paginator';

const bytes = new Uint8Array(await (await fetch('/paper.pdf')).arrayBuffer());
const doc = await parseDocumentAsync(bytes);

if (doc.kind === 'pdf') {
  const semantics = inferPdfAccessibility(doc);
  const { html } = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map());
} else if (doc.kind === 'flow') {
  const pages = paginateDocument(doc, createHeuristicMeasureAdapter());
  const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' });
}

const handle = mountDocument(document.getElementById('stage')!, doc, {
  mode: 'page-sheet',
  theme: 'light',
});

// Later: handle.dispose()
// Or export a standalone offline HTML snapshot:
const archivalHtml = exportSelfContainedHtml(doc, { theme: 'light' });
```

### Web Component

The `<office-document-viewer>` custom element accepts the same six formats via `src` or `loadBytes()`, with `mode`, `theme`, `dyslexia`, track-changes attributes, and `odv-load` / `odv-error` events.

```html
<script type="module">
  import { registerOfficeDocumentViewer } from '@office-document-viewer/renderer/web-component';
  registerOfficeDocumentViewer();
</script>

<office-document-viewer src="/paper.docx" mode="page-sheet" theme="light"></office-document-viewer>
```

### Develop the reference viewer

Requires **Node ≥ 22** and **pnpm 10**.

```sh
pnpm install
pnpm hooks:install   # optional: fast change-aware pre-commit checks
pnpm dev             # start the reference viewer app
```

## Documentation

- [`@office-document-viewer/pdf-a11y`](packages/pdf-a11y) — standalone, zero-dependency semantic accessibility inference engine for untagged PDFs
- [Architecture & Security](docs/architecture.md) — workspace packages, parsing/rendering pipeline, and read-only security posture
- [Verification & Testing](docs/verification.md) — spec conformance, formal Lean vectors, mutation oracles, concurrency checks, visual parity, and E2E commands
- [CI & Deployment](docs/ci.md) — change-aware pre-commit, selective PR / post-merge CI, manual full suite, and GitHub Pages deployment
- [ECMA-376 Compliance Matrix](research/ecma376-docx-compliance.md) & [`office-format-facts` Matrix](research/facts-compliance-matrix.md)

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Third-party validation fixtures under `tools/validation/corpus/` retain their respective upstream licenses (see [SOURCES.md](tools/validation/corpus/academic/SOURCES.md)); vendored specification vectors under `tools/validation/vendor/office-format-facts/` are Apache-2.0.
