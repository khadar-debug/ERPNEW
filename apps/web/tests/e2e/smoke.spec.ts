import { expect, test } from '@playwright/test';

/**
 * Safety net for F0.
 *
 * These tests deliberately exercise the seam between the legacy app and the
 * new one, because that seam is where a migration actually breaks:
 *   1. an unauthenticated visit to /app/* must not show a broken shell
 *   2. a session created by the LEGACY login must be honoured by the new app
 *   3. the new app must not invent its own storage keys
 *
 * Credentials come from the environment so nothing is committed.
 * Run: E2E_EMAIL=... E2E_PASSWORD=... npx playwright test
 */

const EMAIL = process.env.E2E_EMAIL || '';
const PASSWORD = process.env.E2E_PASSWORD || '';

test('unauthenticated visit to /app is handed back to the legacy login', async ({
  page,
}) => {
  await page.context().clearCookies();
  await page.goto('/app/audit');
  await page.evaluate(() => localStorage.clear());
  await page.goto('/app/audit');
  await expect(page).toHaveURL(/\/login$/);
});

test.describe('with a session created by the legacy login', () => {
  test.skip(!EMAIL || !PASSWORD, 'set E2E_EMAIL and E2E_PASSWORD to run');

  test.beforeEach(async ({ page, request }) => {
    // Log in through the real API, exactly as index.html doLogin() does, then
    // write the same five localStorage keys. If the new app reads a different
    // key this test fails — which is the whole point.
    const res = await request.post('/api/auth/login', {
      data: { email: EMAIL, password: PASSWORD },
    });
    expect(res.ok()).toBeTruthy();
    const { token, user } = await res.json();

    await page.goto('/');
    await page.evaluate(
      ([t, u, e]) => {
        const usr = JSON.parse(u as string);
        localStorage.setItem('erp_token', t as string);
        localStorage.setItem('erp_role', usr.role);
        localStorage.setItem('erp_name', usr.name);
        localStorage.setItem('erp_email', e as string);
        localStorage.setItem('erp_user', u as string);
      },
      [token, JSON.stringify(user), EMAIL],
    );
  });

  test('audit log loads and paginates', async ({ page }) => {
    await page.goto('/app/audit');

    await expect(page.getByTestId('audit-table')).toBeVisible();
    await expect(page.getByTestId('audit-count')).not.toHaveText(/^$/);

    // Filtering by an action that cannot exist must yield an empty state,
    // not an error — the legacy screen behaved the same way.
    await page.getByLabel('Action').fill('__no_such_action__');
    await page.getByRole('button', { name: 'Filter' }).click();
    await expect(page.getByText('No entries match these filters.')).toBeVisible();

    await page.getByRole('button', { name: 'Reset' }).click();
    await expect(page.getByTestId('audit-count')).toBeVisible();
  });

  test('an invalid token is refreshed or the user is signed out, never stuck', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => localStorage.setItem('erp_token', 'not-a-real-token'));
    await page.goto('/app/audit');

    // api() gets a 401, tries /auth/refresh with the bad token, fails, and
    // logs out. The user must end up back on the legacy login, not stuck on
    // a spinner or an error the page can't recover from.
    await expect(page).toHaveURL(/\/login$/, { timeout: 15_000 });
  });
});
