#!/usr/bin/env bash
# ============================================================
#  Deploy the working tree to the live sahana-erp instance.
#
#  Usage:  ./deploy-changes.sh              # deploy everything that differs
#          DRY=1 ./deploy-changes.sh        # report differences, change nothing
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
STAMP="$(date +%Y%m%d-%H%M%S)"
SSH="ssh -i $KEY -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o BatchMode=yes"

cd "$(dirname "$0")"

# remote_path <TAB> local_source <TAB> flat?  (flat => apply FLAT_SED)
MAP="
routes/auth.js	backend/routes/auth.js	flat
backend/routes/auth.js	backend/routes/auth.js	-
routes/leads.js	backend/routes/leads.js	flat
backend/routes/leads.js	backend/routes/leads.js	-
public/index.html	frontend/legacy/index.html	-
frontend/legacy/index.html	frontend/legacy/index.html	-
"

flatten() {  # flatten <src> <dst> — rewrite nested upload paths to the flat layout
  sed -e "s|'uploads', 'private', 'user-photos'|'uploads', 'user-photos'|" \
      -e "s|'uploads', 'private', 'user-docs'|'uploads', 'user-docs'|" \
      -e "s|'uploads', 'public', 'lead-fields'|'public', 'uploads', 'lead-fields'|" \
      "$1" > "$2"
  # If the source no longer contains a nested constant, the flat copy would
  # silently inherit the wrong path — fail loudly instead.
  case "$1" in
    *auth.js)  grep -q "'uploads', 'user-photos'" "$2" || { echo "ERROR: PHOTO_DIR substitution failed in $1" >&2; return 1; } ;;
    *leads.js) grep -q "'public', 'uploads', 'lead-fields'" "$2" || { echo "ERROR: CF_DIR substitution failed in $1" >&2; return 1; } ;;
  esac
}

echo "==> Target: $HOST:$APP_DIR"
$SSH "$HOST" "test -f $APP_DIR/server.js" || {
  echo "ERROR: cannot reach $HOST or $APP_DIR/server.js missing." >&2
  echo "       Try:  $SSH $HOST 'ls ~'" >&2; exit 1; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# ---- 1. build desired content + collect remote md5s --------------------------
REMOTE_PATHS="$(printf '%s' "$MAP" | awk 'NF{printf "%s ", $1}')"
REMOTE_MD5="$($SSH "$HOST" "cd $APP_DIR && md5sum $REMOTE_PATHS 2>/dev/null")"

CHANGED=""
while IFS=$'\t' read -r rpath lsrc flat; do
  [ -z "${rpath:-}" ] && continue
  [ -f "$lsrc" ] || { echo "ERROR: local $lsrc missing" >&2; exit 1; }
  mkdir -p "$TMP/$(dirname "$rpath")"
  if [ "$flat" = "flat" ]; then flatten "$lsrc" "$TMP/$rpath"; else cp "$lsrc" "$TMP/$rpath"; fi
  want="$(md5sum "$TMP/$rpath" | cut -d' ' -f1)"
  have="$(printf '%s\n' "$REMOTE_MD5" | awk -v p="$rpath" '$2==p{print $1}')"
  if [ "$want" = "$have" ]; then
    printf '   up to date : %s\n' "$rpath"
  else
    printf '   WILL UPDATE: %-30s %s -> %s\n' "$rpath" "${have:0:8}" "${want:0:8}"
    CHANGED="$CHANGED $rpath"
  fi
done <<< "$(printf '%s' "$MAP")"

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
restore() { for f in $CHANGED; do [ -f "$BK/$f" ] && cp -p "$BK/$f" "$f"; done; }

echo "==> Backing up to $BK"
for f in $CHANGED; do mkdir -p "$BK/$(dirname "$f")"; cp -p "$f" "$BK/$f" || exit 1; done

echo "==> Installing"
for f in $CHANGED; do
  cp -p "$f" "$f.perm-ref"                 # keep original mode/owner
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
