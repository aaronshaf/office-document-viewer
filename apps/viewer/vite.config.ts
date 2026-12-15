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
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: true,
    chunkSizeWarningLimit: 900,
  },
}));
