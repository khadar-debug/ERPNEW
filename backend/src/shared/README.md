# src/shared/ — what every module needs and none may own

**Empty — nothing has moved.** The in-repo equivalent of the target diagram's
`packages/http-kit`, `packages/db-kit`, `packages/auth-kit` and friends. They
are folders here rather than published workspace packages because there is one
deployable; when a module is extracted into a real service, these become the
packages the diagram describes, unchanged in shape.

The test for whether something belongs here: **more than one module needs it,
and no single module can own it without the others importing that module's
internals.** Everything else stays in its module. This directory is not a
junk drawer for "generic" code.

## `http/`

Replaces the copy-pasted express setup and the per-route try/catch.

- `create-app.js` — the standard factory: helmet, cors, body limits, morgan
- `error-handler.js` — **the fix for 211 `error: e.message` responses.** Every
  router currently does `catch(e) { res.status(500).json({ error: e.message }) }`,
  which returns raw Postgres text to the client: constraint names, column names,
  and on a syntax error, fragments of the query. `server.js` already has a
  correct handler at L209-214 that redacts in production — but it only fires for
  errors that reach it, and 211 sites swallow theirs first. Deleting those 211
  catch blocks is what makes the existing handler work.
- `async-handler.js` — removes the try/catch from every route entirely
- `request-context.js` — AsyncLocalStorage: correlation id, actor, centre scope
- `health.js` — `/health/live` and `/health/ready`, currently absent

## `db/`

Replaces `db-adapter.js` (134 lines) — but note that file is genuinely well
built and should be ported, not rewritten. Its `AsyncLocalStorage` request
scoping is correct, and the comment explaining why `run()` beats `enterWith()`
for concurrent requests is the kind of thing that gets lost in a rewrite.

- `pool.js` — from `db-adapter.js`, plus **`ssl.ca` pointed at the RDS CA
  bundle.** Today the pool sets `rejectUnauthorized: false`, so the RDS
  certificate is not verified. The `global-bundle.pem` that used to sit in the
  repo root was loaded by nothing and has been deleted; re-download it from
  `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem` at deploy
  time when the pool is changed to actually verify.
- `unit-of-work.js` — the BEGIN/COMMIT/ROLLBACK scoping, ported
- `base-repository.js`
- `migrator.js` — **replaces `database.js` (947 lines).** See below.
- `outbox.js` — event and row commit in one transaction

## `auth/`

- `verify-identity.js` — from `middleware/auth.js` + `lib/secret.js`
- `require-permission.js` — from `middleware/perm.js` (227 lines), calling
  `identity`'s policies rather than reimplementing them
- `center-scope.guard.js` — from `middleware/center-scope.js`
- `trainer-scope.guard.js` — from `middleware/trainer-scope.js`

All four are mounted across every module, which is exactly why none of them can
live in `identity`.

## `config/`

- `env.js` — zod-validated, fails at boot on bad config. Today `process.env` is
  read directly in at least eight files with no validation, so a missing
  variable surfaces as a runtime error on the first request that needs it.
- `secret.js` — from `lib/secret.js`, extended to all secrets

## `events/`

Publisher, consumer with idempotency keys, retry, dead-letter, and an in-memory
adapter for tests. Not needed until `notification` stops being called
synchronously — which is the first thing that should drive building it.

## `observability/`

Structured logging with secret redaction, OpenTelemetry tracing, RED metrics.
Currently: `morgan` and `console.error`.

---

## On `database.js` and migrations

`migrator.js` above is the one item here that contradicts an instruction given
earlier — you asked not to touch migrations. Stating it plainly rather than
burying it: **there are no migrations to preserve.** The schema is 46
`CREATE TABLE IF NOT EXISTS` blocks in `database.js`, executed at every boot,
plus five more created inside request handlers at runtime, plus `email_tracking`
which is created nowhere and exists in production only because someone made it
by hand.

That is not a migration system, and it cannot express a change: there is no way
to add a column, rename one, or backfill data. Every schema change so far has
been made directly against the live database, which is why the file and the
production schema have diverged.

Nothing in this directory requires you to act on that today, and moving a single
module does not depend on it. But the first module that lands here will need a
`db/migrations/0001_*.sql`, and at that point `database.js` becomes the thing
that fights it. Worth deciding deliberately rather than discovering.
