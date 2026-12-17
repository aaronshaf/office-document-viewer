import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const fromRoot = (relativePath: string): string =>
  fileURLToPath(new URL(relativePath, import.meta.url));

/**
 * Workspace packages resolve straight to their TypeScript sources so tests run
 * without a build step. Production/package builds still use each package's
 * `exports` map (dist/), so this alias is test-only.
 */
export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@office-document-viewer\/pdf-a11y$/,
        replacement: fromRoot('./packages/pdf-a11y/src/index.ts'),
      },
      {
        find: /^@office-document-viewer\/core$/,
        replacement: fromRoot('./packages/core/src/index.ts'),
      },
      {
        find: /^@office-document-viewer\/paginator$/,
        replacement: fromRoot('./packages/paginator/src/index.ts'),
      },
      {
        find: /^@office-document-viewer\/renderer$/,
        replacement: fromRoot('./packages/renderer/src/index.ts'),
      },
      {
        find: /^@office-document-viewer\/wasm-crypto$/,
        replacement: fromRoot('./packages/wasm-crypto/src/index.ts'),
      },
      {
        find: /^@office-document-viewer\/wasm-media$/,
        replacement: fromRoot('./packages/wasm-media/src/index.ts'),
      },
      {
        find: /^@office-document-viewer\/wasm-shaper$/,
        replacement: fromRoot('./packages/wasm-shaper/src/index.ts'),
      },
      {
        find: /^@office-document-viewer\/element$/,
        replacement: fromRoot('./packages/element/src/index.ts'),
      },
    ],
  },
  test: {
    pool: 'threads',
    maxWorkers: 3,
    include: [
      'packages/**/*.{test,spec}.ts',
      'tools/**/*.{test,spec}.ts',
      'apps/viewer/src/**/__tests__/*.{test,spec}.ts',
    ],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'apps/viewer/e2e/**',
      // Written against `bun:test`; run with `bun test <file>`.
      'tools/validation/tests/externalCorpusManifest.test.ts',
      'tools/validation/tests/pdfA11yBench.test.ts',
    ],
  },
});
