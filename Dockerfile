# l10n web app: static files served by nginx.
#
# Stage 1 regenerates the derived files (message catalogue, web-app manifest, offline file list) with plain Node —
# there is no bundler and no dependency install. Stage 2 is nginx:alpine, published multi-arch (amd64, arm64,
# armv7 …), so the same image runs on x86 servers, Apple Silicon and Raspberry Pi class devices.
FROM node:22-alpine AS build
WORKDIR /src
COPY scripts/ scripts/
COPY i18n/ i18n/
COPY web/ web/
RUN node scripts/i18n-build.mjs && node scripts/pwa-build.mjs

FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/web/ /usr/share/nginx/html/

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s \
  CMD wget -qO- http://127.0.0.1/ >/dev/null || exit 1
