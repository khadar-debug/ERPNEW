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
| Process manager | pm2, app name `rooman-erp` |
| Entry point | **`server.js` at the root of `/home/ubuntu/rooman-erp`** |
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

```bash
DRY=1 ./deploy-changes.sh     # show what differs, change nothing
./deploy-changes.sh           # deploy
CHECK=1 ./deploy-changes.sh   # validate locally, no network (this is what CI runs)
```

The script is content-based, not patch-based: it builds the desired content for
every mapped file, compares md5s, and uploads only what differs — so it is safe
to re-run. It backs up to `backups/deploy-<timestamp>/`, runs `node --check` on
every changed `.js`, restarts pm2, health-checks, and **rolls back automatically**
if the app fails to come up.

After deploying `index.html`, hard-refresh the browser (`Ctrl+Shift+R`) — it is
cached client-side.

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

[.github/workflows/ci.yml](.github/workflows/ci.yml) runs on every branch and PR:
backend syntax, web lint/typecheck/build, the `deploy-changes.sh` invariants, and
a Docker image build.

[.github/workflows/deploy.yml](.github/workflows/deploy.yml) builds and publishes
the image on pushes to `main`. Its **deploy** job is behind a manual switch on
purpose — production runs pm2, not this image, so `docker compose up -d` there
would fight pm2 for port 3000. [CUTOVER.md](CUTOVER.md) is how that gets fixed.
