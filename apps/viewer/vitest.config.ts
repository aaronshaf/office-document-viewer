import { defineConfig } from 'vitest/config';

/**
 * Viewer-local unit tests. The workspace root config only discovers packages/ and tools/, so the
 * viewer's pure helpers under src/lib run through this config instead.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts'],
  },
});
