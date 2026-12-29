# syntax=docker/dockerfile:1
# Build from the repository root:  docker build -f coverage/Dockerfile --target runtime -t mecon-coverage .
# Off by default: with no config file at MECON_COVERAGE_CONFIG naming an authority, no coverage route answers and
# /healthz is 503 (coverage/README.md, "Running it"). Pure-Python dependencies only.
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:935c3c5b12357a7e10caa9c1e6ca5692344d97cf229832ef584be2cec9fc03df

FROM ${PYTHON_IMAGE} AS build
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /src
COPY coverage/requirements.lock ./
RUN pip install --require-hashes --no-deps --target /opt/site -r requirements.lock
COPY coverage/pyproject.toml ./
COPY coverage/src ./src
RUN pip install --no-deps --target /opt/site .

FROM ${PYTHON_IMAGE} AS runtime
ARG VERSION=dev
ARG REVISION=unknown
ARG BUILT_AT=unknown
LABEL org.opencontainers.image.title="mecon-coverage" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
# GET /version answers these.
ENV MECON_BUILD_VERSION=${VERSION} MECON_BUILD_COMMIT=${REVISION} MECON_BUILD_AT=${BUILT_AT}
ENV PYTHONPATH=/opt/site PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    MECON_COVERAGE_CONFIG=/etc/mecon-coverage/config.json
COPY --from=build /opt/site /opt/site
# Unprivileged. The store lives on a volume at /data; the config and the authority file are mounted read-only.
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin coverage \
 && mkdir -p /data /etc/mecon-coverage && chown 10001:10001 /data
USER 10001
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=2).status == 200 else 1)"]
ENTRYPOINT ["python", "-m", "mecon_coverage"]
