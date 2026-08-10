# Retiring the flat copy — the plan for real CD

## The problem in one paragraph

Production runs `server.js` from the root of `/home/ubuntu/rooman-erp`, serving
`routes/` and `public/`. **Those files are not in this repo.** Nothing under
`routes/`, `public/`, or a root `server.js` is tracked in git — they exist only on
the instance. The repo holds the restructured copy (`backend/`,
`frontend/legacy/`), and [deploy-changes.sh](deploy-changes.sh) bridges the two
with a hand-maintained `MAP` table plus `sed` rewrites for four upload-path
constants that legitimately differ.

That means **no pipeline can validate a deploy**, because the artifact CI builds
is not the artifact production executes. It also means every new backend file
reaches production only if someone remembers to add a `MAP` row. That has already
been missed once.

The fix is to delete the flat copy and run what the repo contains.

## Why not just wire up the existing Docker workflow

Because `docker compose up -d` on that box does not replace the running app — it
starts a *second* one. `docker-compose.yml` maps host port `3000`, which pm2
already owns. Best case the container crash-loops on `EADDRINUSE`; worse, it
half-starts and two processes contend for the same RDS database.

This is why the deploy job in [deploy.yml](.github/workflows/deploy.yml) is behind
a manual `workflow_dispatch` switch rather than firing on every push to `main`.
Do not remove that guard until step 5 below is done.

## Two code fixes are already in the repo but NOT in production

Both landed in `backend/`, which is **not** what pm2 runs, and neither file is in
the `MAP` — so neither has reached hub.rooman.com:

| Fix | File | Why it matters |
|---|---|---|
| `pool.on('error')` handler | [backend/db-adapter.js](backend/db-adapter.js) | Without it, an idle RDS connection dropping (failover, maintenance reboot, admin terminate) emits an unhandled `error` event and **kills the process**. Verified: reproduced the crash, then confirmed the handler recovers cleanly. pm2 restarts it, which is why this looked like an unexplained blip rather than a crash. |
| `/api/health` | [backend/server.js](backend/server.js) | Gives deploys and monitors a real up/down signal. `deploy-changes.sh` currently approximates it by checking that `/api/auth/me` returns 401, which proves only that Express is listening. |

**Do not just add these two files to `MAP`.** The flat and nested copies have
diverged before — `routes/auth.js` differs from `backend/routes/auth.js` in
`PHOTO_DIR`/`DOC_DIR`. Diff the live `db-adapter.js` and `server.js` against the
`backend/` versions first, and port the change rather than copying the file:

```bash
ssh -i ~/.ssh/sahana-erp ubuntu@hub.rooman.com \
  'cd ~/rooman-erp && diff -u db-adapter.js backend/db-adapter.js; diff -u server.js backend/server.js'
```

The pool fix is worth porting by hand **now**, ahead of the cutover — it prevents
a crash loop and is four lines.

## Blockers to clear before cutting over

1. **A migration runner.** This is the real blocker. `backend/database.js` is ~963
   lines of `CREATE TABLE IF NOT EXISTS` run at every boot; it cannot add a
   column, rename one, or backfill. Every schema change so far has been made by
   hand against production, so the live schema and `database.js` have already
   diverged — five tables are created inside request handlers, not at boot.
   `backend/src/shared/db/migrator.js` is the noted home for it. Until it exists,
   no pipeline is truly automatic: a deploy carrying a schema change still needs a
   manual `psql`.
2. **Confirm the divergence set.** Diff every flat file against its nested
   counterpart, not just the four known constants. `CHECK=1 ./deploy-changes.sh`
   validates the substitutions still match, but it cannot see drift that was
   hand-edited into the flat copy on the box.
3. **Confirm Docker is installed on the instance** and that `~/rooman-erp/.env`
   is complete — `docker-compose.yml` uses `env_file: .env`, and compose fails
   outright if it is missing.
4. **GHCR package access.** The image path follows the repo owner, so it is now
   `ghcr.io/rooman-itsd/rooman-erp`. That is a brand-new org-owned package:
   confirm org settings let `GITHUB_TOKEN` create packages, and grant the instance
   read access (new packages are private by default).
5. ~~**`uploads/` must survive.**~~ **DONE** — `docker-compose.yml` now bind-mounts
   `./uploads:/app/backend/uploads`. Verified against the built image: `paths.js`
   resolves `PHOTO_DIR` to `/app/backend/uploads/user-photos` and `DOC_DIR` to
   `.../user-docs`, and `server.js` serves `/uploads` statically from
   `/app/backend/uploads/public` — all three inside the mount. Confirmed by test
   that a file written in one container survives the container being destroyed and
   replaced, and that without the mount it does not. The host side is
   `/home/ubuntu/rooman-erp/uploads`, which is where the flat copy already keeps
   these files, so the container inherits them and step 4 migrates nothing.

## Cutover, in order

Run in a maintenance window. Each step is reversible until step 4.

1. **Port the pool fix by hand** to the live root `db-adapter.js`; restart pm2.
   Independent of everything else and strictly a bug fix.
2. **Build the migration baseline.** Dump the live schema, diff it against
   `database.js`, reconcile deliberately, and write `0000_baseline.sql`. Add the
   runner and make it idempotent.
3. **Prove the image against a copy.** Restore an RDS snapshot to a scratch
   instance, run the container against it on a non-3000 port, and run
   `run_uat.js` at it. This is the step that tells you whether the nested copy is
   actually equivalent to the flat one — nothing before it does.
4. **Cut over.** `pm2 stop rooman-erp` → start the container on 3000 (the
   `uploads/` volume is already in `docker-compose.yml`, blocker 5) → verify
   `/api/health` → verify a login, a photo, a document download, and a receipt PDF
   (the four things the flat/nested divergence would break) →
   `pm2 delete rooman-erp`.
   Rollback: stop the container, `pm2 start rooman-erp`.

   Note this is the ONE deploy with no automatic safety net. `deploy.yml` rolls
   back by restoring the previously-running *container image*, and at this point
   there isn't one — the thing being replaced is pm2. Every deploy after the
   cutover is covered; this one is manual, which is why it wants a maintenance
   window.
5. **Simplify.** Delete the flat copy from the box. Then in this repo: delete
   `MAP`, `flatten()`, and `FLAT_SED` from `deploy-changes.sh` (or delete the
   script entirely), drop the `deploy-map` job from `ci.yml`, and change
   `deploy.yml`'s deploy job to fire on push to `main` instead of manual dispatch.

## GitHub settings — these cannot be done from the repo

Code changes cannot configure these; they need someone with admin on
`rooman-itsd/rooman-hub`.

- **Add the deploy secrets** under Settings → Secrets and variables → Actions:
  `EC2_HOST` (`hub.rooman.com`), `EC2_USER` (`ubuntu`), `EC2_SSH_KEY` (the
  **private** key contents of `~/.ssh/sahana-erp`). Secrets do not travel with
  code — moving the repo to a new remote starts with none. `deploy.yml` has a
  preflight step that names any that are missing instead of failing obscurely.
- **Create the `production` environment** and attach required reviewers, so a
  deploy cannot be triggered by anyone with push access.
- **Protect `main`**: require the `CI` checks to pass before merge. `main` is the
  deploy trigger, so an unprotected push publishes an unvalidated image.
- **Set the default branch.** The repo was empty at first push, so whichever
  branch GitHub picked may not be the one you want people landing on.
- **Consider rotating the deploy key.** `~/.ssh/sahana-erp` was generated for one
  laptop; putting it in a shared org repo's secrets widens who can reach
  production. A dedicated CI key, appended to `authorized_keys` separately, can be
  revoked without locking anyone else out.

## Worth doing but out of scope here

- **Backend tests.** There are none. `run_uat.js` is the closest thing and it
  needs a disposable database (it creates records) before CI can run it.
- **Playwright in CI.** The specs in `frontend/web/tests/e2e/` exist and run
  nowhere. They need a server plus a seeded scratch database.
- **Pool timeouts.** The pool sets no `connectionTimeoutMillis`, so a host that
  accepts TCP but never completes a handshake leaves queries pending forever.
  `/api/health` bounds its own probe at 5s to stay answerable, but that is
  deliberately scoped to the probe — raising it pool-wide would turn slow periods
  into failed writes, so it needs load testing, not a guess.
- **`trust proxy` is unset.** nginx proxies to the app, so express-rate-limit
  logs `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` and rate-limits by the proxy's IP
  rather than the client's. Pre-existing, unrelated to the cutover.
