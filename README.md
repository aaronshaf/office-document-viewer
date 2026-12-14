# Office Document Viewer

[![CI](https://github.com/aaronshaf/office-document-viewer/actions/workflows/ci.yml/badge.svg)](https://github.com/aaronshaf/office-document-viewer/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/demo-GitHub%20Pages-0969da)](https://aaronshaf.github.io/office-document-viewer/)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)

A client-side browser viewer that parses `.docx`, `.odt`, `.pptx`, and `.odp` files directly into semantic, accessible HTML, CSS, SVG, and MathML. Everything runs locally in the browser—no server conversion, no upload pipeline, and no document bytes leave your machine.

**[Try the live viewer →](https://aaronshaf.github.io/office-document-viewer/)**

## Highlights

- **High-fidelity document rendering** — deep ECMA-376 / ISO 29500 `.docx` support alongside `.odt`, `.pptx`, and `.odp`, including multi-column academic layouts, footnotes/endnotes, headers/footers, and RTL / CJK text.
- **Native equations, charts & legacy metafiles** — converts OMML to native MathML (with LaTeX copy and spoken ARIA labels), ChartML to SVG, and embedded WMF/EMF metafiles to inline SVG entirely in TypeScript.
- **Academic reading workspace** — document integrity grading, outline & figure/table/equation index, cross-reference previews, BibTeX/RIS/CSL-JSON citation export, client-side highlights & notes, side-by-side `.docx` compare with redline HTML export, and single-file archival HTML export.
- **Accessible by default** — WCAG-conscious archival Light, Dark, and High-Contrast themes, locally bundled OpenDyslexic mode, structured table header associations, and full keyboard navigation.
- **Embeddable** — use the core parser and renderer as TypeScript libraries or drop in the zero-framework `<office-document-viewer>` Web Component.

## Quick start

Requires **Node ≥ 22** and **pnpm 10**.

```sh
pnpm install
pnpm hooks:install   # optional: fast change-aware pre-commit checks
pnpm dev             # start the reference viewer app
```

### TypeScript API

```ts
import { parseDocument } from '@office-document-viewer/core';
import { exportSelfContainedHtml, mountDocument } from '@office-document-viewer/renderer';

const bytes = new Uint8Array(await (await fetch('/paper.docx')).arrayBuffer());
const doc = parseDocument(bytes);

const handle = mountDocument(document.getElementById('stage')!, doc, {
  mode: 'page-sheet',
  theme: 'light',
});

// Later: handle.dispose()
// Or export a standalone offline HTML snapshot:
const archivalHtml = exportSelfContainedHtml(doc, { theme: 'light' });
```

### Web Component

```html
<script type="module">
  import { registerOfficeDocumentViewer } from '@office-document-viewer/renderer/web-component';
  registerOfficeDocumentViewer();
</script>

<office-document-viewer src="/paper.docx" mode="page-sheet" theme="light"></office-document-viewer>
```

## Documentation

- [Architecture & Security](docs/architecture.md) — workspace packages, parsing/rendering pipeline, and read-only security posture
- [Verification & Testing](docs/verification.md) — spec conformance, formal Lean vectors, mutation oracles, concurrency checks, visual parity, and E2E commands
- [CI & Deployment](docs/ci.md) — change-aware pre-commit, selective PR / post-merge CI, manual full suite, and GitHub Pages deployment
- [ECMA-376 Compliance Matrix](research/ecma376-docx-compliance.md) & [`office-format-facts` Matrix](research/facts-compliance-matrix.md)

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Third-party validation fixtures under `tools/validation/corpus/` retain their respective upstream licenses (see [SOURCES.md](tools/validation/corpus/academic/SOURCES.md)); vendored specification vectors under `tools/validation/vendor/office-format-facts/` are CC0-1.0.
