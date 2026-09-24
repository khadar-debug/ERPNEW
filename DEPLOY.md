# Rooman ERP — Deployment

> The previous version of this file described a DigitalOcean droplet, SQLite and
> `node seed.js`, and hardcoded a `C:\Users\Sahana\...` path. None of that is how
> this system runs. It is replaced below. For where deployment is *going*, and
> why it is shaped this awkwardly today, see [CUTOVER.md](CUTOVER.md).

## What production actually is

| | |
|---|---|
| Host | EC2 `sahana-erp` — `i-0fd5c7f32fc4bf271`, `ap-south-1` |
| URL | https://hub.rooman.com (nginx → `localhost:3000`) |
| Process manager | **Docker**, container `rooman-erp`, image `ghcr.io/rooman-itsd/rooman-erp:<git-sha>` |
| Entry point | the image's own copy of `backend/server.js` — built from this repo |
| Database | AWS RDS **PostgreSQL** (not SQLite) |
| File storage | AWS S3, plus local `uploads/` |
| Node | 24 (see [.nvmrc](.nvmrc)) |

The public IP is **not** elastic — it has changed before (`65.1.106.140` →
`3.111.103.4`). Always target the hostname, never an IP.

## The two-copy trap — read this before deploying

`/home/ubuntu/rooman-erp` contains **two copies of the application**:

```
routes/ + public/ + server.js      <- what pm2 actually runs
backend/ + frontend/legacy/        <- the restructured copy, NOT running
```

This repo contains only the second one. The flat copy exists **only on the
instance** — nothing under `routes/`, `public/`, or a root `server.js` is tracked
in git. Consequences:

- **Editing `backend/` alone changes nothing users can see.**
- The two copies are *not* byte-identical. Four upload-path constants genuinely
  differ, and overwriting the flat copy with the nested one breaks photo,
  document, and lead-attachment serving. [deploy-changes.sh](deploy-changes.sh)
  reproduces those differences with `sed` and aborts if a substitution stops
  matching.
- A new backend file reaches production **only** if it is added to that script's
  `MAP` table by hand.

## Deploying

**The pipeline is the only way to ship.** Merge to `main`, and the workflow
builds an image from that commit and replaces the container. There is no manual
step, and nothing you do on the instance by hand survives the next deploy.

### `deploy-changes.sh` no longer reaches production

It still runs, still reports success, and still copies files into
`/home/ubuntu/rooman-erp` — but the container does not read from that directory.
The only bind mount is `uploads/`. Everything else is baked into the image at
build time, so the flat copy the script maintains is now inert.

```bash
CHECK=1 ./deploy-changes.sh   # still useful — validates the MAP locally, no network
DRY=1 ./deploy-changes.sh     # show what differs on the box, change nothing
```

`CHECK=1` is what CI runs as one of the four gates, so the script and its `MAP`
table still have to stay correct even though they no longer deliver anything.
This caught someone out on 2026-08-11: the script ran cleanly, the site kept
serving the previous image, and the changes appeared to have vanished.

After a deploy that touched `frontend/legacy/index.html`, hard-refresh the
browser (`Ctrl+Shift+R`) — it is cached client-side.

### Verify what is actually live

"Merged" and "deployed" are different claims, and only one of them is visible
from the repo. Check the running site for a string from the change itself:

```bash
curl -s https://hub.rooman.com/dashboard | grep -c 'someMarkerFromYourDiff'
```

A `0` means the container is still serving an older image, whatever `main` says.

### Access

Deploys use `~/.ssh/sahana-erp`. The AWS key pair named `sahana` is a different
key and is not on the deploy machine.

If SSH is broken, the instance is SSM-managed:

```bash
./scripts/ssm-run.sh 'pm2 list'
./scripts/ssm-run.sh -f some-script.sh
```

### Schema changes

**There is no migration runner.** `backend/database.js` runs
`CREATE TABLE IF NOT EXISTS` at every boot, which cannot add a column, rename
one, or backfill data — so schema changes have been applied by hand:

```bash
psql "$DATABASE_URL" -f backend/migrations/NNNN_....sql
```

`deploy-changes.sh` ships code, never schema. Deploying a route that queries a
column which does not exist yet gives a 500, not a failed deploy. Apply the
migration **first**. See [backend/migrations/README.md](backend/migrations/README.md).

## Running locally

```bash
cp .env.example .env      # then fill it in
npm install
npm start                 # http://localhost:3000
```

`.env` is gitignored and is **not** in the repo — a fresh clone has none, and the
app will not start without database credentials.

To work on the React app in [frontend/web/](frontend/web/) with hot reload:

```bash
cd frontend/web && npm install && npm run dev
```

It is served at `/app` in production, and only if `frontend/web/dist` exists —
[backend/server.js](backend/server.js) skips those routes when it does not, so a
missing build silently falls back to the legacy shell rather than erroring.

### Do not point `run_uat.js` at production

[backend/scripts/run_uat.js](backend/scripts/run_uat.js) is a useful end-to-end
suite, but it **creates** batches, students, and leads using admin credentials.
Run it only against a disposable database.

## Health

```bash
curl https://hub.rooman.com/api/health
# {"status":"ok","db":"up","uptime":1234}      200
# {"status":"degraded","db":"down", ...}       503
```

Unauthenticated, exempt from the rate limiter and the audit log, and it runs a
real query — so a 200 means the app can actually reach RDS, not merely that
Express is listening.

## Useful commands

| Task | Command |
|---|---|
| Status | `pm2 list` |
| Live logs | `pm2 logs rooman-erp` |
| Restart | `pm2 restart rooman-erp --update-env` |
| Roll back a deploy | `cp -rp backups/deploy-<stamp>/* . && pm2 restart rooman-erp` |
| First-time provisioning | `./deploy-aws.sh` (run **on** the instance) |

## CI/CD

One workflow, [.github/workflows/ci.yml](.github/workflows/ci.yml). It was two —
`deploy.yml` has been folded in, because both subscribed to `push` on `main` and
so every merge started two runs that built the image twice and, worse, had no
ordering between them: the deploy could finish while lint was still running, or
after it had failed.

| Event | What runs |
|---|---|
| PR, or push to `microservices`/`devops` | the four gates + `image` (builds, publishes nothing) |
| push to `main` | the four gates → build+push → **deploy to EC2** |
| `workflow_dispatch` on `main` | the four gates → build+push; deploys only if `deploy` is ticked |

The four gates are backend syntax, web lint/typecheck/build, the
`deploy-changes.sh` invariants, and `cfn-lint`. `build` declares `needs:` on all
four, so a failure in any of them stops the deploy rather than racing it.

**A push to `main` deploys to production.** The deploy pulls the image tagged
with that exact commit, hands port 3000 over from pm2 if pm2 still holds it,
health-checks the container through `docker exec` (not host port 3000 — pm2 can
answer there and a host probe cannot tell the two apart), and on failure restores
whatever was serving before: the previous container image, or pm2.

`concurrency` cancels superseded runs on every branch **except** `main`, where a
run may be mid-deploy — pm2 stopped, container not yet up — and cancelling would
abandon the box in that half-state.

### When Actions will not start at all

Since 2026-09-23 no workflow has executed. Runs are still created, but they die
immediately with **Startup failure**, zero duration, no jobs, and the name
`(Unnamed workflow)` — GitHub never gets far enough to parse `ci.yml`, which is
why the run has no name. The annotation on any of them says:

> The job was not started because recent account payments have failed or your
> spending limit needs to be increased. Please check the 'Billing & plans'
> section in your settings.

Nothing is wrong with the code; all four gates pass locally. The last run that
actually executed is **CI and Deploy #98** (`5b31946`).

Two things follow, and the second is the one that bites:

- There is no **Re-run** button on a startup failure. GitHub only offers one for
  runs that started, so a blocked run cannot simply be retried later.
- **A merge to `main` therefore ships nothing.** PRs #45 and #46 are merged —
  `main` is at `57ab2a2` — while the container still serves the image built from
  `5b31946`. Use the `curl` check above rather than trusting the branch.

Once billing is cleared, the way back is a manual run rather than an empty
commit: **Actions → CI and Deploy → Run workflow**, branch `main`, tick
**deploy**. That is what the `workflow_dispatch` input exists for. It builds the
current tip of `main` and deploys it, bringing production up to date in one run.
