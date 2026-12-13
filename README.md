# Office Document Viewer

Client-side web viewer that unzips and renders Office documents (deep `.docx` first, designed around a multi-kind IR to expand to `.pptx` and `.odt`/`.odp`) directly into semantic, styled HTML/CSS in the browser with no server-side conversion required.

## Workspace Layout

- `packages/core` (`@office-document-viewer/core`) — DOM-free, framework-free archive, OPC/XML, shared OOXML, and document IR engine
- `packages/paginator` (`@office-document-viewer/paginator`) — Pure layout & auto-pagination engine (`FlowDocumentIR → PaginatedDocumentIR`) with injectable measurement
- `packages/renderer` (`@office-document-viewer/renderer`) — Framework-free semantic HTML/CSS renderer (Reflow, Page-Sheet, Paginated, `@media print`)
- `apps/viewer` (`@office-document-viewer/viewer`) — Vite + React 19 standalone viewer application
- `tools/validation` — Synthetic `.docx` builder, corpus coverage telemetry, and LibreOffice reference-oracle comparison tools

## Quick Commands

```sh
pnpm install
pnpm hooks:install          # enable fast local pre-commit checks
pnpm dev                    # start viewer dev server
pnpm validate:precommit     # fast local check (typecheck + Vitest + Oracles + Tear)
pnpm test:e2e               # Playwright + axe-core browser E2E
```
