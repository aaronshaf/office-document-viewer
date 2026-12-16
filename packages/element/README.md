# @office-document-viewer/element

Framework-agnostic **`<office-document-viewer>`** custom element for rendering Office documents (DOCX, ODT, PDF, PPTX, ODP) in the browser.

## Quick start (plain HTML)

```html
<script type="module">
  import '@office-document-viewer/element';
</script>

<office-document-viewer
  src="/samples/report.docx"
  mode="paginated"
  theme="light"
  lang="en"
></office-document-viewer>
```

The module self-registers the `office-document-viewer` tag. Use `registerOfficeDocumentViewer('my-viewer')` if you need a different tag name.

## Attributes

| Attribute | Values | Default | Description |
|-----------|--------|---------|-------------|
| `src` | URL | — | Fetches bytes and parses/renders the document |
| `mode` | `paginated`, `reflow` | `paginated` | Layout mode |
| `theme` | `light`, `dark`, `high-contrast` | `light` | Color theme |
| `lang` | BCP 47 tag | — | Region / UI language hint (`lang` on the viewer region) |

## Methods

- `loadBytes(bytes: Uint8Array, fileName?: string): Promise<OfficeDocumentIR>`
- `loadFile(file: File | Blob, fileName?: string): Promise<OfficeDocumentIR>`
- `getDocument(): OfficeDocumentIR | undefined`
- `getPageCount(): number`
- `goToPage(page: number): void` — scrolls to a page and emits `odv-page-change`

## Events

| Event | Detail | When |
|-------|--------|------|
| `odv-load` | `{ doc, integrity }` | Document mounted successfully |
| `odv-error` | `{ error }` | Fetch or parse failed (`loadBytes` also rejects) |
| `odv-page-change` | `{ page, pageCount }` | After `goToPage` |

Events bubble and are composed (cross shadow boundary).

## React

```tsx
import '@office-document-viewer/element';
import { useRef, useEffect } from 'react';
import type { OfficeDocumentViewerElement } from '@office-document-viewer/element';

export function Report({ url }: { url: string }) {
  const ref = useRef<OfficeDocumentViewerElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onLoad = () => console.log('pages', el.getPageCount());
    el.addEventListener('odv-load', onLoad);
    return () => el.removeEventListener('odv-load', onLoad);
  }, []);
  return <office-document-viewer ref={ref} src={url} mode="paginated" />;
}
```

## Vue

```vue
<script setup lang="ts">
import '@office-document-viewer/element';
import { ref, onMounted } from 'vue';
import type { OfficeDocumentViewerElement } from '@office-document-viewer/element';

const viewer = ref<OfficeDocumentViewerElement | null>(null);
onMounted(() => {
  viewer.value?.addEventListener('odv-load', (e) => {
    console.log((e as CustomEvent).detail);
  });
});
</script>

<template>
  <office-document-viewer ref="viewer" src="/doc.pdf" theme="dark" />
</template>
```

## Headless HTML (`renderBytesToHtml`)

For tests, SSR snippets, or static embedding without mounting the element:

```ts
import { renderBytesToHtml } from '@office-document-viewer/element';

const html = await renderBytesToHtml(bytes, { mode: 'reflow', theme: 'light' });
```

Returns a self-contained fragment: base stylesheet plus `.odv-root` markup.

## Build

```bash
pnpm --filter @office-document-viewer/element build
```