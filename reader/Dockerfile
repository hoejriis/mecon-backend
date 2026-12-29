# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f reader/Dockerfile -t mecon-reader .
FROM node:22.23.5-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS build
# The Reader typechecks against the contract fixtures, so keep the repo's
# relative layout: /src/reader next to /src/contracts.
WORKDIR /src/reader
COPY reader/package.json reader/package-lock.json ./
RUN npm ci
COPY contracts /src/contracts
COPY reader/ .
ARG RENDER_GIT_COMMIT
ENV RENDER_GIT_COMMIT=${RENDER_GIT_COMMIT}
RUN npm run build

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS runtime
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY deploy/reader-headers.caddy /etc/caddy/reader-headers.caddy
COPY --from=build /src/reader/dist /srv
# Caddy needs a writable home for its state; run as an unprivileged user.
RUN adduser -D -u 10001 reader && mkdir -p /data /config && chown -R reader /data /config
ENV XDG_DATA_HOME=/data XDG_CONFIG_HOME=/config
# The numeric uid (the user above), so a runtime that requires a non-root uid can verify it without reading /etc/passwd.
USER 10001
ARG RENDER_GIT_COMMIT=unknown
LABEL org.opencontainers.image.source="https://github.com/hoejriis/mecon-backend" \
      org.opencontainers.image.title="mecon-reader" \
      org.opencontainers.image.revision="${RENDER_GIT_COMMIT}"
EXPOSE 8080
