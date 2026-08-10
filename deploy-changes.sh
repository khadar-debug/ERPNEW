#!/usr/bin/env bash
# ============================================================
#  Deploy the working tree to the live sahana-erp instance.
#
#  Usage:  ./deploy-changes.sh              # deploy everything that differs
#          DRY=1 ./deploy-changes.sh        # report differences, change nothing
#          CHECK=1 ./deploy-changes.sh      # validate locally, never touch the network
#
#  CHECK=1 exists for CI. DRY=1 still connects (it needs the remote md5s to say
#  what differs), so it cannot run on a GitHub runner that has no key to the
#  instance. CHECK=1 validates only what is knowable locally — the MAP is
#  well-formed, every local source exists, and every FLAT_SED substitution still
#  matches — then exits before the first ssh. Those are the same assertions that
#  would otherwise abort a real deploy halfway through.
# ============================================================
#
#  WHY THIS IS CONTENT-BASED, NOT PATCH-BASED
#  A `git diff HEAD` patch breaks as soon as part of it is already deployed
#  (hunks come back "already applied"/FAILED). So instead we build the exact
#  desired content for every remote file and upload only the ones whose md5
#  differs. That is idempotent and independent of what is already out there.
#
#  THE TWO-COPY TRAP
#  /home/ubuntu/rooman-erp holds TWO copies of the app:
#     routes/ + public/            <- what pm2 actually runs (server.js)
#     backend/ + frontend/legacy/  <- newer restructured copy, NOT running
#  Deploying only to backend/ or frontend/ changes nothing visible, so both
#  copies are written and kept in sync.
#
#  PATH CONSTANTS: NOW ONE REWRITE, NOT FOUR
#  The flat copies used to differ from the nested ones in four upload-path
#  constants, each needing a sed rewrite here. Those are now resolved at runtime
#  by lib/paths.js, which is shipped to both copies as identical text and derives
#  its own root from __dirname (<root>/lib vs backend/lib). So auth.js, users.js,
#  students.js and pdf-docs.js are plain copies — identical in both layouts.
#
#  ONE rewrite remains, for leads.js:
#     routes/leads.js  CF_DIR : public/uploads/... (not uploads/public/...)
#  It is NOT in lib/paths.js on purpose. Lead custom-field files are served by
#  `app.use('/uploads', express.static(...))`, so their directory is coupled to
#  the static root, and the flat copy mounts static differently. Unifying it
#  without first diffing the live root server.js would break lead attachments —
#  see Phase 0/1 in CUTOVER.md. The script still aborts if the substitution
#  stops matching.
#
#  Instance: sahana-erp, i-0fd5c7f32fc4bf271, ap-south-1, served at hub.rooman.com.
#  Public IP is not elastic (changes on stop/start) — always use the hostname.
#  Key: ~/.ssh/sahana-erp-ci2 (the AWS key pair "sahana" is not on this machine).
#  Two earlier keys — ~/.ssh/sahana-erp ("sahana-erp-deploy") and
#  ~/.ssh/sahana-erp-ci — were exposed and have been removed from the instance's
#  authorized_keys. Neither authenticates any more, so neither is a fallback.
#
#  NB: `ssh -i <key>` does not guarantee that key is what authenticates — a loaded
#  ssh-agent identity can satisfy the server instead, which makes a revoked key
#  look like it still works. Add -o IdentitiesOnly=yes when testing a specific key.
#  Fallback if SSH breaks: ./scripts/ssm-run.sh -f <script>   (AWS SSM)
# ============================================================
set -euo pipefail

KEY="${KEY:-$HOME/.ssh/sahana-erp-ci2}"
HOST="${HOST:-ubuntu@hub.rooman.com}"
APP_DIR="${APP_DIR:-/home/ubuntu/rooman-erp}"
DRY="${DRY:-0}"
CHECK="${CHECK:-0}"
# Remote paths to hold back from THIS deploy, space-separated.
#
# This script is content-based on the WORKING TREE, so every MAP entry whose local
# file differs from the remote goes out — including work that merely happens to be
# sitting uncommitted next to yours. When the tree holds more than one person's
# changes and only part of it is ready, name the rest here rather than reverting
# files or hand-editing the MAP. Held-back files are reported, not silently skipped.
#
#   HOLD="pdf-docs.js backend/pdf-docs.js" ./deploy-changes.sh
#
# NB: hold back a file and its DEPENDENTS keep whatever the remote already has, so
# check that what you are shipping does not require something you are holding.
HOLD="${HOLD:-}"
STAMP="$(date +%Y%m%d-%H%M%S)"
SSH="ssh -i $KEY -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o BatchMode=yes"

cd "$(dirname "$0")"

# remote_path <TAB> local_source <TAB> flat?  (flat => apply FLAT_SED)
#
# lib/base-url.js is a DEPENDENCY of the flat routes/{trainers,users,students}.js
# (they `require('../lib/base-url')`, which from routes/ resolves to <root>/lib/).
# It has no upload-path constants, so it is a plain copy. All changed files are
# swapped in before the single pm2 restart, so listing order does not affect
# runtime module resolution — but it MUST be present or the welcome-email path
# throws MODULE_NOT_FOUND when first exercised.
#
# lib/doc-sends.js is the same shape of dependency: required by the flat
# routes/students.js (and routes/fees.js) as '../lib/doc-sends'. It answers "has this
# invoice reached the customer", which is what separates a still-editable draft from an
# issued document, so a missing copy does not degrade gracefully — pressing Send throws.
#
# approvals, leaves, syllabus, tickets and track were the five routes the CHECK soft
# warning kept naming: mounted in server.js, tracked in git, but absent from this MAP,
# so an edit to any of them would have deployed nothing and reported success. They are
# listed now. None has changed since the f577a53 restructure — they were moved, not
# edited — so the live flat copies should already match and these rows should read
# "up to date" on the next run. Confirm that with DRY=1 before trusting it: a
# WILL UPDATE on one of these means the box holds something this repo does not, and
# that difference deserves reading before it is overwritten.
MAP="
routes/auth.js	backend/routes/auth.js	-
backend/routes/auth.js	backend/routes/auth.js	-
routes/leads.js	backend/routes/leads.js	flat
backend/routes/leads.js	backend/routes/leads.js	-
lib/base-url.js	backend/lib/base-url.js	-
backend/lib/base-url.js	backend/lib/base-url.js	-
lib/doc-sends.js	backend/lib/doc-sends.js	-
backend/lib/doc-sends.js	backend/lib/doc-sends.js	-
lib/paths.js	backend/lib/paths.js	-
backend/lib/paths.js	backend/lib/paths.js	-
middleware/center-scope.js	backend/middleware/center-scope.js	-
backend/middleware/center-scope.js	backend/middleware/center-scope.js	-
middleware/perm.js	backend/middleware/perm.js	-
backend/middleware/perm.js	backend/middleware/perm.js	-
middleware/audit.js	backend/middleware/audit.js	-
backend/middleware/audit.js	backend/middleware/audit.js	-
routes/audit.js	backend/routes/audit.js	-
backend/routes/audit.js	backend/routes/audit.js	-
routes/trainers.js	backend/routes/trainers.js	-
backend/routes/trainers.js	backend/routes/trainers.js	-
routes/assessments.js	backend/routes/assessments.js	-
backend/routes/assessments.js	backend/routes/assessments.js	-
routes/attendance.js	backend/routes/attendance.js	-
backend/routes/attendance.js	backend/routes/attendance.js	-
routes/sessions.js	backend/routes/sessions.js	-
backend/routes/sessions.js	backend/routes/sessions.js	-
routes/batches.js	backend/routes/batches.js	-
backend/routes/batches.js	backend/routes/batches.js	-
routes/users.js	backend/routes/users.js	-
backend/routes/users.js	backend/routes/users.js	-
routes/students.js	backend/routes/students.js	-
backend/routes/students.js	backend/routes/students.js	-
routes/fees.js	backend/routes/fees.js	-
backend/routes/fees.js	backend/routes/fees.js	-
routes/reports.js	backend/routes/reports.js	-
backend/routes/reports.js	backend/routes/reports.js	-
routes/external-tickets.js	backend/routes/external-tickets.js	-
backend/routes/external-tickets.js	backend/routes/external-tickets.js	-
routes/sent-emails.js	backend/routes/sent-emails.js	-
backend/routes/sent-emails.js	backend/routes/sent-emails.js	-
routes/approvals.js	backend/routes/approvals.js	-
backend/routes/approvals.js	backend/routes/approvals.js	-
routes/leaves.js	backend/routes/leaves.js	-
backend/routes/leaves.js	backend/routes/leaves.js	-
routes/syllabus.js	backend/routes/syllabus.js	-
backend/routes/syllabus.js	backend/routes/syllabus.js	-
routes/tickets.js	backend/routes/tickets.js	-
backend/routes/tickets.js	backend/routes/tickets.js	-
routes/track.js	backend/routes/track.js	-
backend/routes/track.js	backend/routes/track.js	-
notifications.js	backend/notifications.js	-
backend/notifications.js	backend/notifications.js	-
pdf-docs.js	backend/pdf-docs.js	-
backend/pdf-docs.js	backend/pdf-docs.js	-
public/index.html	frontend/legacy/index.html	-
frontend/legacy/index.html	frontend/legacy/index.html	-
public/qrcodegen.js	frontend/legacy/qrcodegen.js	-
frontend/legacy/qrcodegen.js	frontend/legacy/qrcodegen.js	-
db-adapter.js	backend/db-adapter.js	-
backend/db-adapter.js	backend/db-adapter.js	-
lib/ist.js	backend/lib/ist.js	-
backend/lib/ist.js	backend/lib/ist.js	-
lib/attendance-stats.js	backend/lib/attendance-stats.js	-
backend/lib/attendance-stats.js	backend/lib/attendance-stats.js	-
routes/certificates.js	backend/routes/certificates.js	-
backend/routes/certificates.js	backend/routes/certificates.js	-
routes/email-templates.js	backend/routes/email-templates.js	-
backend/routes/email-templates.js	backend/routes/email-templates.js	-
routes/enquiry.js	backend/routes/enquiry.js	-
backend/routes/enquiry.js	backend/routes/enquiry.js	-
routes/settings.js	backend/routes/settings.js	-
backend/routes/settings.js	backend/routes/settings.js	-
public/invoice-view.html	frontend/legacy/invoice-view.html	-
frontend/legacy/invoice-view.html	frontend/legacy/invoice-view.html	-
public/styles.css	frontend/legacy/styles.css	-
frontend/legacy/styles.css	frontend/legacy/styles.css	-
"

flatten() {  # flatten <src> <dst> — rewrite the one remaining nested upload path
  # Only CF_DIR is left. The photo, doc and logo rules that used to live here are
  # gone because lib/paths.js resolves those at runtime instead — deleted rather
  # than kept "just in case", since a stale rule that silently matches nothing is
  # exactly how the flat copy would inherit a wrong path unnoticed.
  sed -e "s|'uploads', 'public', 'lead-fields'|'public', 'uploads', 'lead-fields'|" \
      "$1" > "$2"
  # If the source no longer contains the nested constant, the flat copy would
  # silently inherit the wrong path — fail loudly instead.
  case "$1" in
    *leads.js) grep -q "'public', 'uploads', 'lead-fields'" "$2" || { echo "ERROR: CF_DIR substitution failed in $1" >&2; return 1; } ;;
    *) echo "ERROR: $1 is marked 'flat' but flatten() has no rule for it" >&2; return 1 ;;
  esac
}

if [ "$CHECK" = "1" ]; then
  echo "==> CHECK=1: local validation only, no network"
  # Every row must be exactly three tab-separated fields, or the read loop below
  # would silently treat a malformed line as a path with an empty source.
  printf '%s' "$MAP" | awk -F'\t' 'NF && NF!=3 {
    printf "ERROR: MAP line %d has %d fields, expected 3: %s\n", NR, NF, $0 > "/dev/stderr"; bad=1
  } END { exit bad }' || exit 1
else
  echo "==> Target: $HOST:$APP_DIR"
  $SSH "$HOST" "test -f $APP_DIR/server.js" || {
    echo "ERROR: cannot reach $HOST or $APP_DIR/server.js missing." >&2
    echo "       Try:  $SSH $HOST 'ls ~'" >&2; exit 1; }
fi

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# ---- 1. build desired content + collect remote md5s --------------------------
REMOTE_PATHS="$(printf '%s' "$MAP" | awk 'NF{printf "%s ", $1}')"
# NB: md5sum exits non-zero if any listed file is absent (e.g. a brand-new file
# like lib/base-url.js on first deploy). Tolerate that with `|| true` — a missing
# remote file simply yields no md5, so it is correctly flagged as WILL UPDATE.
# Under CHECK=1 there are no remote md5s, so every file reads as "not deployed";
# that is fine because CHECK exits before anything is uploaded.
if [ "$CHECK" = "1" ]; then REMOTE_MD5=""
else REMOTE_MD5="$($SSH "$HOST" "cd $APP_DIR && md5sum $REMOTE_PATHS 2>/dev/null" || true)"; fi

CHANGED=""
while IFS=$'\t' read -r rpath lsrc flat; do
  [ -z "${rpath:-}" ] && continue
  case " $HOLD " in
    *" $rpath "*) printf '   HELD BACK  : %s  (HOLD)\n' "$rpath"; continue ;;
  esac
  [ -f "$lsrc" ] || { echo "ERROR: local $lsrc missing" >&2; exit 1; }
  mkdir -p "$TMP/$(dirname "$rpath")"
  if [ "$flat" = "flat" ]; then flatten "$lsrc" "$TMP/$rpath"; else cp "$lsrc" "$TMP/$rpath"; fi
  want="$(md5sum "$TMP/$rpath" | cut -d' ' -f1)"
  have="$(printf '%s\n' "$REMOTE_MD5" | awk -v p="$rpath" '$2==p{print $1}')"
  if [ "$CHECK" = "1" ]; then
    # flatten() has already asserted its substitutions; reaching here means the
    # source exists and the flat copy still carries the required constants.
    printf '   ok : %-30s <- %s%s\n' "$rpath" "$lsrc" \
      "$([ "$flat" = "flat" ] && echo '  (flattened)' || true)"
  elif [ "$want" = "$have" ]; then
    printf '   up to date : %s\n' "$rpath"
  else
    printf '   WILL UPDATE: %-30s %s -> %s\n' "$rpath" "${have:0:8}" "${want:0:8}"
    CHANGED="$CHANGED $rpath"
  fi
done <<< "$(printf '%s' "$MAP")"

if [ "$CHECK" = "1" ]; then
  # Soft check, deliberately non-fatal. Adding a route to backend/ and forgetting
  # the MAP entry means the deploy silently skips it — that has happened. But the
  # set of files the running flat copy actually has is only knowable on the box,
  # so an unlisted route is not provably a bug and must not fail the build.
  # Once the flat layout is retired (see CUTOVER.md) this whole concern goes away.
  unlisted=""
  for f in $(git ls-files 'backend/routes/*.js' 2>/dev/null); do
    printf '%s' "$MAP" | grep -qF "	$f	" || unlisted="$unlisted $(basename "$f")"
  done
  if [ -n "$unlisted" ]; then
    echo
    echo "NOTE: backend/routes files with no MAP entry — they will NOT be deployed:"
    echo "     $unlisted"
    echo "     Add a MAP row for any of these you have changed."
  fi
  echo
  echo "==> CHECK passed: MAP well-formed, all sources present, all substitutions matched."
  exit 0
fi

if [ -z "$CHANGED" ]; then echo "==> Already up to date — nothing to do."; exit 0; fi
if [ "$DRY" = "1" ]; then echo "==> DRY=1, stopping without changes."; exit 0; fi

# ---- 2. upload changed files into a staging dir ------------------------------
RDIR="$($SSH "$HOST" 'mktemp -d /tmp/deploy-XXXXXX')"
for f in $CHANGED; do
  $SSH "$HOST" "mkdir -p '$RDIR/$(dirname "$f")'"
  scp -q -i "$KEY" -o StrictHostKeyChecking=accept-new "$TMP/$f" "$HOST:$RDIR/$f"
done
echo "==> Uploaded $(echo $CHANGED | wc -w) file(s) to staging"

# ---- 3. swap in, verify, restart (rollback on any failure) -------------------
$SSH "$HOST" "APP='$APP_DIR' STAMP='$STAMP' RDIR='$RDIR' CHANGED='$CHANGED' bash -s" <<'REMOTE'
set -u
cd "$APP" || exit 1
BK="$APP/backups/deploy-$STAMP"
# Rollback: restore files that existed before (have a backup); delete files that
# were brand-new this deploy (listed in .newfiles) so the prior state is exact.
restore() {
  for f in $CHANGED; do
    if [ -f "$BK/$f" ]; then cp -p "$BK/$f" "$f"
    elif grep -qxF "$f" "$BK/.newfiles" 2>/dev/null; then rm -f "$f"; fi
  done
}

echo "==> Backing up to $BK"
mkdir -p "$BK"
for f in $CHANGED; do
  if [ -f "$f" ]; then
    mkdir -p "$BK/$(dirname "$f")"; cp -p "$f" "$BK/$f" || exit 1
  else
    echo "$f" >> "$BK/.newfiles"          # new file — nothing to back up; note it for rollback
  fi
done

echo "==> Installing"
for f in $CHANGED; do
  mkdir -p "$(dirname "$f")"               # ensure target dir exists (new files)
  [ -f "$f" ] && cp -p "$f" "$f.perm-ref"  # keep original mode/owner where present
  cat "$RDIR/$f" > "$f" || { echo "   write failed: $f"; restore; exit 1; }
  rm -f "$f.perm-ref"
  echo "   updated $f"
done

echo "==> Verifying"
for f in $CHANGED; do
  case "$f" in *.js)
    node --check "$f" || { echo "   SYNTAX FAIL: $f — ROLLING BACK"; restore; exit 1; } ;;
  esac
done
echo "   node --check passed on all changed .js"

echo "==> Restarting pm2"
pm2 restart rooman-erp --update-env >/dev/null 2>&1
sleep 6
pm2 list | grep rooman-erp

echo "==> Health check"
# WAIT for the port, do not assume it. Boot runs the whole ALTER TABLE ... IF NOT EXISTS
# list against RDS before it listens, and on a busy instance that has taken longer than
# the fixed 6s sleep above — which produced a 000 and a rollback of perfectly good code
# while the app was, in fact, coming up fine. A false rollback is not a safe default: it
# reverts a correct deploy and restarts a live app a second time for no reason.
#
# So: poll for up to 60s and only conclude the app is dead if it never answers at all.
# Any HTTP status (401 included) means the process is listening and routing.
code=000; leads=000
for i in $(seq 1 20); do
  code=$(curl -s -m 5 -o /dev/null -w "%{http_code}" http://localhost:3000/api/auth/me)
  if [ "$code" != "000" ]; then break; fi
  sleep 3
done
leads=$(curl -s -m 5 -o /dev/null -w "%{http_code}" http://localhost:3000/api/leads)
echo "   /api/auth/me -> $code   /api/leads -> $leads   (401 = alive, needs auth)   after ${i} attempt(s)"
if [ "$code" = "000" ] || [ "$leads" = "000" ]; then
  echo "   APP DOWN after 60s — ROLLING BACK"; restore
  pm2 restart rooman-erp --update-env >/dev/null 2>&1; exit 1
fi
if pm2 list | grep -q errored; then
  echo "   pm2 reports errored — ROLLING BACK"; restore
  pm2 restart rooman-erp --update-env >/dev/null 2>&1; exit 1
fi
rm -rf "$RDIR"
echo "==> DONE. Rollback: cp -rp $BK/* $APP/ && pm2 restart rooman-erp"
REMOTE

echo
echo "Deployed. Hard-refresh the browser (Ctrl+Shift+R) — index.html is cached client-side."
