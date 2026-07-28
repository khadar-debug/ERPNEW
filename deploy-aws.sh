#!/usr/bin/env bash
# ============================================================
#  Rooman ERP — AWS EC2 deployment script
#  Run this ON the EC2 instance, from inside the rooman-erp folder.
#  Works on Ubuntu (apt) and Amazon Linux 2023 (dnf).
#
#  Usage:
#     cd ~/rooman-erp
#     chmod +x deploy-aws.sh
#     ./deploy-aws.sh
# ============================================================
set -euo pipefail

APP_NAME="rooman-erp"
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_MAJOR=24            # Node 24 — required for the built-in node:sqlite module
PROXY_PORT=80            # public port nginx listens on
APP_PORT="${PORT:-3000}" # port the Node app listens on

echo "==> Rooman ERP deployment starting"
echo "    App directory: $APP_DIR"

# ---- 0. sanity checks --------------------------------------------------------
if [ ! -f "$APP_DIR/backend/server.js" ] || [ ! -f "$APP_DIR/package.json" ]; then
  echo "ERROR: run this script from inside the rooman-erp folder (backend/server.js not found)." >&2
  exit 1
fi

# ---- 1. detect package manager ----------------------------------------------
if command -v apt-get >/dev/null 2>&1; then
  PKG="apt"; SUDO="sudo"
elif command -v dnf >/dev/null 2>&1; then
  PKG="dnf"; SUDO="sudo"
else
  echo "ERROR: neither apt-get nor dnf found. Unsupported OS." >&2
  exit 1
fi
echo "==> Package manager: $PKG"

# ---- 2. install Node.js 24 ---------------------------------------------------
need_node=1
if command -v node >/dev/null 2>&1; then
  cur="$(node -v | sed 's/v//' | cut -d. -f1)"
  if [ "$cur" -ge "$NODE_MAJOR" ]; then need_node=0; echo "==> Node $(node -v) already installed"; fi
fi
if [ "$need_node" -eq 1 ]; then
  echo "==> Installing Node.js ${NODE_MAJOR}.x"
  if [ "$PKG" = "apt" ]; then
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | $SUDO -E bash -
    $SUDO apt-get install -y nodejs
  else
    curl -fsSL "https://rpm.nodesource.com/setup_${NODE_MAJOR}.x" | $SUDO bash -
    $SUDO dnf install -y nodejs
  fi
fi

# ---- 3. verify node:sqlite works (the app depends on it) --------------------
echo "==> Verifying node:sqlite is available"
if ! node -e "require('node:sqlite'); console.log('node:sqlite OK')" 2>/dev/null; then
  echo "ERROR: this Node build cannot load node:sqlite. Need Node >= 23.4 / 24." >&2
  node -v; exit 1
fi

# ---- 4. install nginx + pm2 --------------------------------------------------
echo "==> Installing nginx"
if [ "$PKG" = "apt" ]; then
  $SUDO apt-get install -y nginx
else
  $SUDO dnf install -y nginx
fi
$SUDO systemctl enable nginx >/dev/null 2>&1 || true
$SUDO systemctl start nginx  || true

echo "==> Installing PM2 (process manager)"
$SUDO npm install -g pm2

# ---- 5. install app dependencies --------------------------------------------
echo "==> Installing app dependencies (npm install)"
cd "$APP_DIR"
npm install --omit=dev || npm install

# ---- 5b. build the React app (frontend/web) ---------------------------------
# server.js serves frontend/web/dist at /app, but only when that directory
# exists. Without this step the migrated screens are in the repo but reachable
# by nobody.
#
# Deliberately non-fatal: this script runs against a live server under
# `set -e`, so a frontend build error must not abort the deploy and leave the
# app down. If the build fails we keep the previous dist (or none at all) and
# server.js falls through to the legacy shell — exactly today's behaviour.
echo "==> Building web app (frontend/web)"
if [ -f "$APP_DIR/frontend/web/package.json" ]; then
  if ( cd "$APP_DIR/frontend/web" && npm ci && npm run build ); then
    echo "==> Web app built — /app will serve the migrated screens"
  else
    echo "WARNING: web build failed — /app stays disabled and every screen is" >&2
    echo "         served by frontend/legacy, which is the pre-existing state." >&2
    echo "         The backend deploy continues; fix the build and re-run." >&2
  fi
else
  echo "==> No frontend/web/package.json — skipping web build"
fi

# ---- 6. .env check -----------------------------------------------------------
if [ ! -f "$APP_DIR/.env" ]; then
  echo "==> No .env found — creating from .env.example (EDIT IT before real use)"
  cp .env.example .env 2>/dev/null || true
fi

# ---- 7. seed database only if it does not exist yet -------------------------
# DB lives in $ERP_DATA_DIR or ~/.rooman-erp/rooman.db
DATA_DIR="${ERP_DATA_DIR:-$HOME/.rooman-erp}"
DB_FILE="$DATA_DIR/rooman.db"
if [ -f "$DB_FILE" ]; then
  echo "==> Existing database found at $DB_FILE — skipping seed (data preserved)"
else
  echo "==> No database found — seeding sample data (node backend/scripts/seed.js)"
  node backend/scripts/seed.js
fi

# ---- 8. start / restart the app under PM2 -----------------------------------
echo "==> Starting app under PM2"
pm2 delete "$APP_NAME" >/dev/null 2>&1 || true
pm2 start backend/server.js --name "$APP_NAME" --update-env
pm2 save
# configure PM2 to start on boot
STARTUP_CMD="$(pm2 startup 2>/dev/null | grep -E '^sudo' || true)"
if [ -n "$STARTUP_CMD" ]; then eval "$STARTUP_CMD" || true; fi

# ---- 9. configure nginx reverse proxy 80 -> APP_PORT ------------------------
echo "==> Configuring nginx reverse proxy :$PROXY_PORT -> :$APP_PORT"
NGINX_CONF_CONTENT="server {
    listen ${PROXY_PORT};
    server_name _;
    client_max_body_size 10m;
    location / {
        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_cache_bypass \$http_upgrade;
    }
}"

if [ -d /etc/nginx/sites-available ]; then
  # Ubuntu layout
  echo "$NGINX_CONF_CONTENT" | $SUDO tee /etc/nginx/sites-available/${APP_NAME} >/dev/null
  $SUDO ln -sf /etc/nginx/sites-available/${APP_NAME} /etc/nginx/sites-enabled/${APP_NAME}
  $SUDO rm -f /etc/nginx/sites-enabled/default
else
  # Amazon Linux / RHEL layout
  echo "$NGINX_CONF_CONTENT" | $SUDO tee /etc/nginx/conf.d/${APP_NAME}.conf >/dev/null
  # neutralise the default server block if present
  if grep -q "server {" /etc/nginx/nginx.conf 2>/dev/null; then
    $SUDO sed -i.bak '/^\s*server\s*{/,/^\s*}/d' /etc/nginx/nginx.conf || true
  fi
fi

$SUDO nginx -t
$SUDO systemctl reload nginx

# ---- 10. done ----------------------------------------------------------------
IP="$(curl -fsS --max-time 5 http://169.254.169.254/latest/meta-data/public-ipv4 2>/dev/null || echo 'YOUR_EC2_PUBLIC_IP')"
echo ""
echo "============================================================"
echo " Rooman ERP is deployed."
echo " Open:  http://${IP}"
echo ""
echo " REMINDER: in the AWS Console, the instance Security Group"
echo " must allow inbound HTTP (port 80) from 0.0.0.0/0."
echo ""
echo " Useful commands:"
echo "   pm2 status            # is it running?"
echo "   pm2 logs $APP_NAME    # view logs"
echo "   pm2 restart $APP_NAME # restart after changes"
echo "============================================================"
