import { defineConfig, devices } from '@playwright/test';

/**
 * These tests run against the REAL monolith on :3000 with the Vite dev server
 * proxying /api to it. That is deliberate — the point of the safety net is to
 * prove the migrated screen behaves like the legacy one against the same
 * backend, not against a mock.
 *
 * Set E2E_BASE_URL to point at a deployed environment instead.
 */
export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'line' : 'html',
  use: {
    baseURL: process.env.E2E_BASE_URL || 'http://localhost:5173',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
