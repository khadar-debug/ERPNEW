import { expect, test } from '@playwright/test';

/**
 * Leaves parity checks.
 *
 * Runs against the real backend. Credentials come from the environment:
 *   E2E_EMAIL / E2E_PASSWORD          an approver (admin or coordinator)
 *   E2E_APPLICANT_EMAIL / _PASSWORD   a trainer or student (optional)
 */

const EMAIL = process.env.E2E_EMAIL || '';
const PASSWORD = process.env.E2E_PASSWORD || '';

async function signIn(page: import('@playwright/test').Page, request: import('@playwright/test').APIRequestContext, email: string, password: string) {
  const res = await request.post('/api/auth/login', { data: { email, password } });
  expect(res.ok(), 'login should succeed').toBeTruthy();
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
    [token, JSON.stringify(user), email],
  );
  return user as { role: string };
}

test.describe('leaves', () => {
  test.skip(!EMAIL || !PASSWORD, 'set E2E_EMAIL and E2E_PASSWORD to run');

  test('all three status tabs load without error', async ({ page, request }) => {
    await signIn(page, request, EMAIL, PASSWORD);
    await page.goto('/app/leaves');

    await expect(page.getByTestId('leaves-table')).toBeVisible();

    for (const tab of ['Pending', 'Approved', 'Rejected']) {
      await page.getByRole('tab', { name: tab }).click();
      await expect(page.getByTestId('leaves-table')).toBeVisible();
      // An error state renders inside the table; there should never be one
      // just from switching tabs.
      await expect(page.locator('.error-text')).toHaveCount(0);
    }
  });

  test('the rejected tab surfaces the rejection reason column', async ({ page, request }) => {
    await signIn(page, request, EMAIL, PASSWORD);
    await page.goto('/app/leaves');
    await page.getByRole('tab', { name: 'Rejected' }).click();
    await expect(
      page.getByRole('columnheader', { name: 'Rejection reason' }),
    ).toBeVisible();
  });

  test('apply form validates before it will submit', async ({ page, request }) => {
    const user = await signIn(page, request, EMAIL, PASSWORD);
    // Only trainers and students may apply; an approver has no button.
    test.skip(
      !['trainer', 'student'].includes(user.role),
      'signed-in user cannot apply for leave',
    );

    await page.goto('/app/leaves');
    await page.getByRole('button', { name: 'Apply for leave' }).click();
    await page.getByRole('button', { name: 'Submit' }).click();

    await expect(page.getByText('Pick a start date.')).toBeVisible();
    await expect(page.getByText('Give a reason for the leave.')).toBeVisible();

    // End before start must be caught client-side, as the legacy form did.
    await page.getByLabel('From').fill('2026-08-10');
    await page.getByLabel('To').fill('2026-08-01');
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(
      page.getByText('End date cannot be before the start date.'),
    ).toBeVisible();
  });
});
