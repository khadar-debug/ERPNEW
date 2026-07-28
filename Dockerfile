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

COPY package.json package-lock.json ./
RUN npm install --omit=dev

COPY . .

# After `COPY . .`, never before — otherwise the source copy clobbers the build.
# frontend/*/dist is gitignored, so this is the only way dist enters the image.
COPY --from=web /web/dist ./frontend/web/dist

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "--no-warnings", "backend/server.js"]
