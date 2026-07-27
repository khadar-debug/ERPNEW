# Unit tests

Empty, and **there is no runner installed yet**. `package.json` has
`@playwright/test` for e2e but no Vitest, so nothing here would execute.

To make this directory real:

```bash
npm i -D vitest @testing-library/react @testing-library/jest-dom jsdom
```

then add to `package.json`:

```json
"test": "vitest run",
"test:watch": "vitest"
```

and to `vite.config.ts`:

```ts
test: { environment: 'jsdom', globals: true, include: ['tests/unit/**/*.test.{ts,tsx}'] }
```

## What belongs here vs. in tests/e2e

Unit tests cover things with no network and no browser — `shared/lib/format.ts`,
`canSeePage()` in `shared/config/nav.ts`, reducer and hook logic. `canSeePage`
is the highest-value target: it decides which menu items each role sees, it is
a direct port of the `ROLES` map from the legacy shell, and a mistake in it is
invisible until a user reports a missing page.

Anything that needs a real login, a real API response, or a rendered route
belongs in `tests/e2e` with Playwright, where `leaves.spec.ts` already is.
