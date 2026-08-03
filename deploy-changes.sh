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
#  The flat copies are NOT byte-identical to the nested ones — they differ only
#  in upload-path constants, which MUST be preserved or photos/documents/lead
#  custom-field files break:
#     routes/auth.js   PHOTO_DIR/DOC_DIR : uploads/...        (not uploads/private/...)
#     routes/leads.js  CF_DIR            : public/uploads/... (not uploads/public/...)
#     pdf-docs.js      logo              : public/logo.png    (not ../frontend/legacy/logo.png)
#  FLAT_SED below reproduces those, and the script aborts if a substitution
#  stops matching (i.e. someone moved the constants upstream).
#
#  Instance: sahana-erp, i-0fd5c7f32fc4bf271, ap-south-1, served at hub.rooman.com.
#  Public IP is not elastic (changes on stop/start) — always use the hostname.
#  Key: ~/.ssh/sahana-erp (the AWS key pair "sahana" is not on this machine).
#  Fallback if SSH breaks: ./scripts/ssm-run.sh -f <script>   (AWS SSM)
# ============================================================
set -euo pipefail

KEY="${KEY:-$HOME/.ssh/sahana-erp}"
HOST="${HOST:-ubuntu@hub.rooman.com}"
APP_DIR="${APP_DIR:-/home/ubuntu/rooman-erp}"
DRY="${DRY:-0}"
CHECK="${CHECK:-0}"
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
MAP="
routes/auth.js	backend/routes/auth.js	flat
backend/routes/auth.js	backend/routes/auth.js	-
routes/leads.js	backend/routes/leads.js	flat
backend/routes/leads.js	backend/routes/leads.js	-
lib/base-url.js	backend/lib/base-url.js	-
backend/lib/base-url.js	backend/lib/base-url.js	-
middleware/center-scope.js	backend/middleware/center-scope.js	-
backend/middleware/center-scope.js	backend/middleware/center-scope.js	-
middleware/perm.js	backend/middleware/perm.js	-
backend/middleware/perm.js	backend/middleware/perm.js	-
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
routes/users.js	backend/routes/users.js	flat
backend/routes/users.js	backend/routes/users.js	-
routes/students.js	backend/routes/students.js	flat
backend/routes/students.js	backend/routes/students.js	-
routes/fees.js	backend/routes/fees.js	-
backend/routes/fees.js	backend/routes/fees.js	-
routes/reports.js	backend/routes/reports.js	-
backend/routes/reports.js	backend/routes/reports.js	-
routes/external-tickets.js	backend/routes/external-tickets.js	-
backend/routes/external-tickets.js	backend/routes/external-tickets.js	-
routes/sent-emails.js	backend/routes/sent-emails.js	-
backend/routes/sent-emails.js	backend/routes/sent-emails.js	-
notifications.js	backend/notifications.js	-
backend/notifications.js	backend/notifications.js	-
pdf-docs.js	backend/pdf-docs.js	flat
backend/pdf-docs.js	backend/pdf-docs.js	-
public/index.html	frontend/legacy/index.html	-
frontend/legacy/index.html	frontend/legacy/index.html	-
public/qrcodegen.js	frontend/legacy/qrcodegen.js	-
frontend/legacy/qrcodegen.js	frontend/legacy/qrcodegen.js	-
"

flatten() {  # flatten <src> <dst> — rewrite nested upload paths to the flat layout
  sed -e "s|'uploads', 'private', 'user-photos'|'uploads', 'user-photos'|" \
      -e "s|'uploads', 'private', 'user-docs'|'uploads', 'user-docs'|" \
      -e "s|'uploads', 'public', 'lead-fields'|'public', 'uploads', 'lead-fields'|" \
      -e "s|'\.\.', 'frontend', 'legacy', 'logo\.png'|'public', 'logo.png'|" \
      "$1" > "$2"
  # If the source no longer contains a nested constant, the flat copy would
  # silently inherit the wrong path — fail loudly instead.
  case "$1" in
    *auth.js)  grep -q "'uploads', 'user-photos'" "$2" || { echo "ERROR: PHOTO_DIR substitution failed in $1" >&2; return 1; } ;;
    *leads.js) grep -q "'public', 'uploads', 'lead-fields'" "$2" || { echo "ERROR: CF_DIR substitution failed in $1" >&2; return 1; } ;;
    *users.js|*students.js) grep -q "'uploads', 'user-docs'" "$2" || { echo "ERROR: DOC_DIR substitution failed in $1" >&2; return 1; } ;;
    *pdf-docs.js) grep -q "'public', 'logo.png'" "$2" || { echo "ERROR: logo path substitution failed in $1" >&2; return 1; } ;;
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
code=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:3000/api/auth/me)
leads=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:3000/api/leads)
echo "   /api/auth/me -> $code   /api/leads -> $leads   (401 = alive, needs auth)"
if [ "$code" = "000" ] || [ "$leads" = "000" ]; then
  echo "   APP DOWN — ROLLING BACK"; restore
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
