# Architecture & Security

## Workspace packages

| Package | Path | Responsibility |
|---------|------|----------------|
| `@office-document-viewer/core` | `packages/core` | DOM-free ZIP/OPC archive reader, namespace-aware XML parser, OOXML (`.docx`, `.pptx`) and ODF (`.odt`, `.odp`) parsers, WMF/EMF → SVG transcoder, MathML → LaTeX / speech, table-aware document diff, and shared IR |
| `@office-document-viewer/paginator` | `packages/paginator` | Flow → paginated layout engine with injectable DOM or heuristic measurement and incremental page streaming (`paginateDocumentIncremental`) |
| `@office-document-viewer/renderer` | `packages/renderer` | Semantic HTML/CSS/SVG/MathML renderer (`reflow`, `page-sheet`, `paginated`, print), self-contained archival HTML export, and `<office-document-viewer>` Web Component |
| `@office-document-viewer/viewer` | `apps/viewer` | Vite + React 19 academic reading workspace with Web Worker parsing, annotations, compare dialog, and theme controls |
| `@office-document-viewer/validation` | `tools/validation` | Executable ECMA-376/ODF conformance harness, `office-format-facts` oracle, corpus integrity/recall telemetry, LibreOffice oracle, SSIM visual diff, and change-aware CI planner |

## Parsing & rendering pipeline

1. **Archive & OPC (`packages/core/src/archive/`)** — Inflates ZIP containers with entry-count, decompressed-byte, and compression-ratio limits; validates OPC part names and resolves `.rels` targets safely.
2. **Format parsers (`packages/core/src/formats/`)** — Translates OOXML / ODF parts into a strict, validated Intermediate Representation (`OfficeDocumentIR`), resolving theme colors, style cascades, numbering, OMML equations, ChartML charts, and WMF/EMF metafiles.
3. **Pagination (`packages/paginator/`)** — Optional pagination pass that slices sections into physical pages with continuous multi-column support, widow/orphan control, and header/footer parity.
4. **Rendering (`packages/renderer/`)** — Emits escaped HTML, scoped CSS custom properties, native MathML, inline SVG charts, WAI-ARIA table header associations, and blob/data URLs for embedded assets.

## Web Component API

Register once via `registerOfficeDocumentViewer()` from `@office-document-viewer/renderer/web-component`.

- **Attributes:** `src`, `mode` (`reflow` | `page-sheet` | `paginated`), `theme`, `show-markup`, `dyslexia`
- **Slots:** `toolbar`, `empty`
- **Events:** `odv-load` (`{ doc, integrity }`), `odv-error` (`{ error }`)
- **Methods:** `loadDocument(ir)`, `loadBytes(bytes)`, `loadUrl(url)`, `getOutline()`, `exportArchivalHtml(options)`

## Security posture

Office Document Viewer is a strictly **read-only client**:

- Macros, VBA projects, and ActiveX controls are ignored.
- Dangerous hyperlink schemes (`javascript:`, `vbscript:`, `data:`) and control-character obfuscations are stripped by `sanitizeHref`.
- Archive paths are checked against traversal (`..`) and zip-bomb thresholds.
- Embedded XML parsers guard against billion-laughs entity expansion and excessive nesting depth.
- WMF/EMF → SVG transcoding enforces record/element caps and emits sanitized SVG with no `<script>` or external references.
- Exported archival HTML and redline diff reports embed strict `Content-Security-Policy` meta tags with zero script execution.

## Subpath hosting (GitHub Pages)

The reference viewer builds for root hosting (`/`) by default. Set `VITE_BASE_PATH` at build time for subpath deployments:

```sh
VITE_BASE_PATH=/office-document-viewer/ pnpm --filter @office-document-viewer/viewer build
```

Both Vite asset URLs and built-in `/test-documents/...` sample links automatically resolve against `import.meta.env.BASE_URL`.
