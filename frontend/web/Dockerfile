# Multi-stage build for the React app. The runtime image is nginx serving
# static files — no Node, no npm, nothing from devDependencies.
#
# NOTE: this image is only needed once apps/web is deployed independently.
# Today server.js serves apps/web/dist at /app from the monolith's own
# container, so `npm run build` is all the deploy pipeline requires.

# ── build ────────────────────────────────────────────────────────────────────
FROM node:24-slim AS build

WORKDIR /app

# Copy manifests first so the dependency layer caches independently of source.
COPY package.json package-lock.json ./
RUN npm ci

COPY . .
# tsc -b then vite build — a type error fails the image, not production.
RUN npm run build

# ── runtime ──────────────────────────────────────────────────────────────────
FROM nginx:1.27-alpine AS runtime

COPY --from=build /app/dist /usr/share/nginx/html

# SPA history fallback: /app/leaves is a client route, not a file on disk.
# Hashed assets are immutable and cached hard; the HTML shell never is, so a
# deploy is picked up on the next navigation instead of after a cache purge.
RUN printf '%s\n' \
  'server {' \
  '  listen 80;' \
  '  root /usr/share/nginx/html;' \
  '  location /assets/ {' \
  '    add_header Cache-Control "public, max-age=31536000, immutable";' \
  '  }' \
  '  location / {' \
  '    try_files $uri $uri/ /index.html;' \
  '    add_header Cache-Control "no-cache";' \
  '  }' \
  '}' > /etc/nginx/conf.d/default.conf

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
