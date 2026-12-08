# syntax=docker/dockerfile:1
# Build from the repository root:  docker build -f reader-backend/Dockerfile --target runtime -t mecon-public-map .
# Anonymous public map feed only (reader-backend/README.md, "Public map feed"), not the Reader facade. Off until MECON_PUBLIC_MAP_ENABLED is true: both operations answer 404.
# Hash-pinned dependencies (requirements.lock), no secrets in the image, unprivileged user 10001.
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:935c3c5b12357a7e10caa9c1e6ca5692344d97cf229832ef584be2cec9fc03df

FROM ${PYTHON_IMAGE} AS build
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /src
COPY reader-backend/requirements.lock ./
RUN pip install --require-hashes --no-deps --target /opt/site -r requirements.lock
COPY reader-backend/pyproject.toml ./
COPY reader-backend/src ./src
RUN pip install --no-deps --target /opt/site .

FROM ${PYTHON_IMAGE} AS runtime
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.source="https://github.com/hoejriis/mecon-backend" \
      org.opencontainers.image.title="mecon-public-map" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
ENV PYTHONPATH=/opt/site PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
COPY --from=build /opt/site /opt/site
# Unprivileged. Data lives on mounted volumes; the configuration is mounted read-only. No credential is in the image.
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin mecon \
 && mkdir -p /etc/mecon
USER 10001
ENV MECON_PUBLIC_MAP_HOST=0.0.0.0 MECON_PUBLIC_MAP_PORT=8788
EXPOSE 8788
# Any HTTP answer (the 404 of the off switch included) means the process is serving; a refused connection fails.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["python", "-c", "import urllib.request,urllib.error,sys\ntry:\n urllib.request.urlopen('http://127.0.0.1:8788/api/public/v1/nodes', timeout=2)\nexcept urllib.error.HTTPError:\n pass\nexcept Exception:\n sys.exit(1)"]
ENTRYPOINT ["python", "-m", "mecon_reader_backend.public_map"]
