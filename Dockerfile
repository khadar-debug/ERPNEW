# ── stage 1: build the React app ─────────────────────────────────────────────
# server.js serves frontend/web/dist at /app, but only if that directory exists
# (see the fs.existsSync guard in backend/server.js). Nothing built it, so the
# check always failed in the image and every screen fell through to the legacy
# shell. This stage is what makes the migrated screens actually reachable.
#
# It runs in its own stage so the web toolchain never reaches the runtime image:
# devDependencies, TypeScript and Vite are all discarded with this layer.
# `npm run build` is `tsc -b && vite build`, so a type error fails the image
# rather than shipping a broken bundle.
FROM node:24-slim AS web

WORKDIR /web

# Manifests first so the dependency layer caches independently of source edits.
COPY frontend/web/package.json frontend/web/package-lock.json ./
RUN npm ci

COPY frontend/web/ ./
RUN npm run build

# ── stage 2: runtime ─────────────────────────────────────────────────────────
FROM node:24-slim

WORKDIR /app

# Chrome, for PDF generation. backend/pdf-docs.js renders invoices and receipts
# through puppeteer-core, which ships NO browser of its own — it probes a list of
# paths and throws "PDF generation is unavailable: no Chrome installed on the
# server" when none exists. On the EC2 host that probe currently finds
# /opt/google/chrome/chrome (415 MB, installed out of band). Nothing installed it
# in this image, so without this layer the container starts clean, passes its
# health check, serves every screen — and fails the moment anyone downloads or
# emails an invoice or receipt. A silent break in exactly one feature is the
# worst shape for a cutover to have.
#
# /usr/bin/chromium is already the sixth CHROME_CANDIDATE, so the probe would
# find it unaided; CHROME_PATH is set anyway to make the choice explicit and skip
# the probe. getBrowser() already passes --no-sandbox, --disable-setuid-sandbox
# and --disable-dev-shm-usage, so no application change is needed to run headless
# as root in a container.
#
# COSTS ~500 MB of image. That is the single biggest layer here, and it matters:
# the target instance has an 8 GB root volume that is already 88% full. Grow the
# volume before deploying this.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV CHROME_PATH=/usr/bin/chromium

COPY package.json package-lock.json ./
RUN npm install --omit=dev

COPY . .

# After `COPY . .`, never before — otherwise the source copy clobbers the build.
# frontend/*/dist is gitignored, so this is the only way dist enters the image.
COPY --from=web /web/dist ./frontend/web/dist

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "--no-warnings", "backend/server.js"]
