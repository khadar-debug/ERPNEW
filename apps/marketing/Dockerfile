# Static marketing site → nginx. See README.md: this will not build until the
# cutover moves the four HTML pages into src/pages/.

# ── build ────────────────────────────────────────────────────────────────────
FROM node:24-slim AS build

WORKDIR /app
COPY package.json ./
RUN npm install

COPY . .
RUN npm run build

# ── runtime ──────────────────────────────────────────────────────────────────
FROM nginx:1.27-alpine AS runtime

COPY --from=build /app/dist /usr/share/nginx/html

# Clean URLs: / serves landing, /programs serves programs.html, and so on —
# matching the routes server.js exposes today so no public link breaks.
RUN printf '%s\n' \
  'server {' \
  '  listen 80;' \
  '  root /usr/share/nginx/html;' \
  '  location = / { try_files /landing.html =404; }' \
  '  location = /home { try_files /landing.html =404; }' \
  '  location = /landing { try_files /landing.html =404; }' \
  '  location = /programs { try_files /programs.html =404; }' \
  '  location = /enquiry { try_files /contact.html =404; }' \
  '  location = /referral-program { try_files /referral.html =404; }' \
  '  location /assets/ {' \
  '    add_header Cache-Control "public, max-age=31536000, immutable";' \
  '  }' \
  '  location / { try_files $uri $uri.html =404; }' \
  '}' > /etc/nginx/conf.d/default.conf

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
