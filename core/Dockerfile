# syntax=docker/dockerfile:1
# Build from the repository root:  docker build -f core/Dockerfile --target runtime -t mecon-core .
# The public Backend core's foundation (core/README.md): internal /healthz and /readyz only, no domain routes.
# It needs a config file at MECON_CORE_CONFIG; without one it refuses to start and says why.
# Hash-pinned dependencies (requirements.lock), no secrets in the image, unprivileged user 10001.
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:935c3c5b12357a7e10caa9c1e6ca5692344d97cf229832ef584be2cec9fc03df

FROM ${PYTHON_IMAGE} AS build
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /src
COPY core/requirements.lock ./
RUN pip install --require-hashes --no-deps --target /opt/site -r requirements.lock
COPY core/pyproject.toml ./
COPY core/src ./src
RUN pip install --no-deps --target /opt/site .

FROM ${PYTHON_IMAGE} AS runtime
ARG VERSION=dev
ARG REVISION=unknown
ARG BUILT_AT=unknown
LABEL org.opencontainers.image.source="https://github.com/hoejriis/mecon-backend" \
      org.opencontainers.image.title="mecon-core" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
# GET /version answers these.
ENV MECON_BUILD_VERSION=${VERSION} MECON_BUILD_COMMIT=${REVISION} MECON_BUILD_AT=${BUILT_AT}
ENV PYTHONPATH=/opt/site PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    MECON_CORE_CONFIG=/etc/mecon-core/config.toml
COPY --from=build /opt/site /opt/site
# Unprivileged. The database files live on a volume at /data; the config is mounted read-only.
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin mecon \
 && mkdir -p /data /etc/mecon-core && chown 10001:10001 /data \
 && chmod 700 /data
USER 10001
VOLUME /data
EXPOSE 8080
# The config's [http] port must be 8080 for this check (core/config.example.toml). Publish the port on a private
# address only: -p <private-ip>:8080:8080, never -p 8080:8080 (that binds every host interface).
HEALTHCHECK --interval=30s --timeout=6s --start-period=30s --retries=3 \
  CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=5).status == 200 else 1)"]
ENTRYPOINT ["python", "-m", "mecon_core"]
CMD ["serve"]
