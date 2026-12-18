import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.PW_PORT ?? 4173);
// Set ODV_BASE_URL (with trailing slash) to run the specs against a deployed site instead of `pnpm preview`.
const LIVE_BASE_URL = process.env.ODV_BASE_URL;
const BASE_URL = LIVE_BASE_URL ?? `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  timeout: process.env.CI ? 60_000 : 30_000,
  workers: 2,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
  },
  ...(LIVE_BASE_URL !== undefined
    ? {}
    : {
        webServer: {
          command: `pnpm exec vite preview --port ${PORT} --strictPort`,
          url: BASE_URL,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
        },
      }),
  projects: [
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'mobile',
      // Chromium at a 390×844 phone viewport (no WebKit/Firefox needed in CI).
      use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 } },
      testMatch: /(?:mobile-and-multilingual|accessibility)\.spec\.ts/,
    },
  ],
});
