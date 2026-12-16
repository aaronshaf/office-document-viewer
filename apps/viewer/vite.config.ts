import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vite';

/** GitHub Pages: deep links under `/status/` and `/404.html` need a copy of the SPA shell. */
function githubPagesSpaFallbacks(): Plugin {
  return {
    name: 'odv-github-pages-spa-fallbacks',
    apply: 'build',
    closeBundle() {
      const distDir = join(dirname(fileURLToPath(import.meta.url)), 'dist');
      const indexHtml = join(distDir, 'index.html');
      const statusDir = join(distDir, 'status');
      mkdirSync(statusDir, { recursive: true });
      copyFileSync(indexHtml, join(statusDir, 'index.html'));
      copyFileSync(indexHtml, join(distDir, '404.html'));
    },
  };
}

const fromHere = (relativePath: string): string =>
  fileURLToPath(new URL(relativePath, import.meta.url));

/** Force format- and vendor-level code-splitting so the app shell stays small on first paint. */
function manualChunkForId(id: string): string | undefined {
  const idNorm = id.replace(/\\/g, '/');

  if (idNorm.includes('/node_modules/')) {
    if (
      /\/node_modules\/(react\/|react-dom\/|scheduler\/)/.test(idNorm) ||
      idNorm.includes('/node_modules/@tanstack/react-router')
    ) {
      return 'vendor-react';
    }
    if (/\/node_modules\/(i18next\/|react-i18next\/)/.test(idNorm)) {
      return 'vendor-i18n';
    }
    if (idNorm.includes('/node_modules/@fontsource/')) {
      return 'vendor-fonts';
    }
    return undefined;
  }

  if (idNorm.includes('/packages/wasm-crypto/')) return 'wasm-crypto';
  if (idNorm.includes('/packages/wasm-media/')) return 'wasm-media';
  if (idNorm.includes('/packages/wasm-jpx/')) return 'wasm-jpx';
  if (idNorm.includes('/packages/wasm-shaper/')) return 'wasm-shaper';

  if (idNorm.includes('/packages/pdf-a11y/')) return 'odv-pdf';
  if (idNorm.includes('/packages/core/dist/formats/pdf/')) return 'odv-pdf';
  if (idNorm.includes('/packages/core/src/formats/pdf/')) return 'odv-pdf';
  if (idNorm.includes('/packages/renderer/dist/pdfHtml')) return 'odv-pdf';
  if (idNorm.includes('/packages/renderer/src/pdfHtml')) return 'odv-pdf';

  if (
    idNorm.includes('/packages/core/dist/formats/docx/') ||
    idNorm.includes('/packages/core/dist/formats/pptx/') ||
    idNorm.includes('/packages/core/dist/formats/ooxml/') ||
    idNorm.includes('/packages/core/src/formats/docx/') ||
    idNorm.includes('/packages/core/src/formats/pptx/') ||
    idNorm.includes('/packages/core/src/formats/ooxml/')
  ) {
    return 'odv-ooxml';
  }

  if (
    idNorm.includes('/packages/core/dist/formats/odf/') ||
    idNorm.includes('/packages/core/src/formats/odf/')
  ) {
    return 'odv-odf';
  }

  if (idNorm.includes('/packages/paginator/')) return 'odv-paginator';
  if (idNorm.includes('/packages/renderer/')) return 'odv-renderer';

  if (idNorm.includes('/apps/viewer/src/components/Viewer.')) return 'app-viewer';
  if (
    idNorm.includes('/apps/viewer/src/lib/structureTree') ||
    idNorm.includes('/apps/viewer/src/lib/pdfSelection') ||
    idNorm.includes('/apps/viewer/src/lib/documentCopy')
  ) {
    return 'app-viewer';
  }
  if (idNorm.includes('/apps/viewer/src/components/StatusPage.')) return 'app-status';

  return undefined;
}

const rollupManualChunks = { manualChunks: manualChunkForId };

export default defineConfig(({ command }) => ({
  base: process.env.VITE_BASE_PATH ?? '/',
  plugins: [react(), githubPagesSpaFallbacks()],
  resolve: {
    dedupe: ['react', 'react-dom'],
    // Dev server: point workspace packages at their TypeScript sources so edits
    // in packages/* hot-reload without a build step. Build and preview use the
    // packages' built dist/ output, matching what would be published.
    alias: [
      // Core loads the crypto WASM lazily and only for password-protected files; the host app resolves it.
      {
        find: /^@office-document-viewer\/wasm-crypto$/,
        replacement: fromHere('../../packages/wasm-crypto/dist/index.js'),
      },
      {
        find: /^@office-document-viewer\/wasm-media$/,
        replacement: fromHere('../../packages/wasm-media/dist/index.js'),
      },
      {
        find: /^@office-document-viewer\/wasm-shaper$/,
        replacement: fromHere('../../packages/wasm-shaper/dist/index.js'),
      },
      ...(command === 'serve'
        ? [
            {
              find: /^@office-document-viewer\/core$/,
              replacement: fromHere('../../packages/core/src/index.ts'),
            },
            {
              find: /^@office-document-viewer\/renderer$/,
              replacement: fromHere('../../packages/renderer/src/index.ts'),
            },
          ]
        : []),
    ],
  },
  server: {
    port: 5173,
  },
  preview: {
    // Bind IPv4 loopback so Playwright's webServer probe on 127.0.0.1 succeeds.
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
  worker: {
    format: 'es',
    rollupOptions: {
      output: rollupManualChunks,
    },
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: true,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: rollupManualChunks,
    },
  },
}));
