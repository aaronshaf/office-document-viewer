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
      const elementDir = join(distDir, 'element');
      mkdirSync(statusDir, { recursive: true });
      mkdirSync(elementDir, { recursive: true });
      copyFileSync(indexHtml, join(statusDir, 'index.html'));
      copyFileSync(indexHtml, join(elementDir, 'index.html'));
      copyFileSync(indexHtml, join(distDir, '404.html'));
    },
  };
}

const fromHere = (relativePath: string): string =>
  fileURLToPath(new URL(relativePath, import.meta.url));

const CORE_SRC = '/packages/core/src/';
const CORE_DIST = '/packages/core/dist/';

/** OOXML modules shared with ODF parsers — kept out of both format chunks to avoid Rollup cycles. */
const CORE_OOXML_SHARED_MODULES = [
  '/formats/ooxml/decrypt.',
  '/formats/ooxml/formControls.',
  '/formats/ooxml/connectorsLines.',
  '/formats/ooxml/presentationShows.',
];

function isCoreModule(idNorm: string): boolean {
  return idNorm.includes(CORE_SRC) || idNorm.includes(CORE_DIST);
}

function matchesAny(idNorm: string, fragments: readonly string[]): boolean {
  return fragments.some((fragment) => idNorm.includes(fragment));
}

function coreSharedChunk(idNorm: string): boolean {
  if (!isCoreModule(idNorm)) {
    return false;
  }
  if (
    idNorm.includes('/packages/core/src/archive/') ||
    idNorm.includes('/packages/core/dist/archive/') ||
    idNorm.includes('/packages/core/src/xml/') ||
    idNorm.includes('/packages/core/dist/xml/') ||
    idNorm.includes('/packages/core/src/ir/') ||
    idNorm.includes('/packages/core/dist/ir/') ||
    idNorm.includes('/packages/core/src/errors.') ||
    idNorm.includes('/packages/core/dist/errors.') ||
    idNorm.includes('/packages/core/src/defaults.') ||
    idNorm.includes('/packages/core/dist/defaults.') ||
    idNorm.includes('/packages/core/src/diagnostics.') ||
    idNorm.includes('/packages/core/dist/diagnostics.') ||
    idNorm.includes('/packages/core/src/loadCoordinator.') ||
    idNorm.includes('/packages/core/dist/loadCoordinator.') ||
    idNorm.includes('/formats/odf/decrypt.') ||
    idNorm.includes('/formats/media/')
  ) {
    return true;
  }
  if (idNorm.includes('/formats/ooxml/')) {
    return matchesAny(idNorm, CORE_OOXML_SHARED_MODULES);
  }
  return false;
}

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

  if (coreSharedChunk(idNorm)) {
    return 'odv-core-shared';
  }

  if (
    idNorm.includes('/packages/core/dist/formats/oxps/') ||
    idNorm.includes('/packages/core/src/formats/oxps/')
  ) {
    return 'odv-oxps';
  }

  if (
    idNorm.includes('/packages/core/dist/formats/iwork/') ||
    idNorm.includes('/packages/core/src/formats/iwork/')
  ) {
    return 'odv-iwork';
  }

  if (idNorm.includes('/packages/pdf-a11y/')) return 'odv-pdf';
  if (idNorm.includes('/packages/core/dist/formats/pdf/')) return 'odv-pdf';
  if (idNorm.includes('/packages/core/src/formats/pdf/')) return 'odv-pdf';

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

  if (idNorm.includes('/apps/viewer/src/i18n/locales/')) return 'app-locales';
  if (
    idNorm.includes('/apps/viewer/src/components/StructureView.') ||
    idNorm.includes('/apps/viewer/src/lib/structureTree') ||
    idNorm.includes('/apps/viewer/src/lib/readAloud') ||
    idNorm.includes('/apps/viewer/src/lib/auditExport')
  ) {
    return 'app-structure';
  }
  if (
    idNorm.includes('/apps/viewer/src/components/Viewer.') ||
    idNorm.includes('/apps/viewer/src/components/viewer/') ||
    idNorm.includes('/apps/viewer/src/hooks/') ||
    idNorm.includes('/apps/viewer/src/lib/browserIO')
  ) {
    return 'app-viewer';
  }
  if (
    idNorm.includes('/apps/viewer/src/lib/pdfSelection') ||
    idNorm.includes('/apps/viewer/src/lib/documentCopy')
  ) {
    return 'app-viewer';
  }
  if (
    idNorm.includes('/apps/viewer/src/components/StatusPage.') ||
    idNorm.includes('/apps/viewer/src/components/StatusTooltip.') ||
    idNorm.includes('/apps/viewer/src/components/status/')
  ) {
    return 'app-status';
  }
  if (idNorm.includes('/apps/viewer/src/components/ElementPlayground.')) return 'app-element';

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
            {
              find: /^@office-document-viewer\/element$/,
              replacement: fromHere('../../packages/element/src/index.ts'),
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
    chunkSizeWarningLimit: 500,
    rollupOptions: {
      output: rollupManualChunks,
    },
  },
}));