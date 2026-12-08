# syntax=docker/dockerfile:1
# Build from the repository root:  docker build -f processing/Dockerfile --target runtime -t mecon-processing .
# Observation processing service (processing/README.md). Needs a config file at /etc/mecon/processing.toml; reads the capture archive read-only.
# Hash-pinned dependencies (requirements.lock), no secrets in the image, unprivileged user 10001.
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:935c3c5b12357a7e10caa9c1e6ca5692344d97cf229832ef584be2cec9fc03df

FROM ${PYTHON_IMAGE} AS build
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /src
COPY processing/requirements.lock ./
RUN pip install --require-hashes --no-deps --target /opt/site -r requirements.lock
COPY processing/pyproject.toml ./
COPY processing/src ./src
RUN pip install --no-deps --target /opt/site .

FROM ${PYTHON_IMAGE} AS runtime
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.source="https://github.com/hoejriis/mecon-backend" \
      org.opencontainers.image.title="mecon-processing" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
ENV PYTHONPATH=/opt/site PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
COPY --from=build /opt/site /opt/site
# Unprivileged. Data lives on mounted volumes; the configuration is mounted read-only. No credential is in the image.
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin mecon \
 && mkdir -p /etc/mecon /var/lib/mecon-processing && chown 10001:10001 /var/lib/mecon-processing
USER 10001
EXPOSE 9471
# The health endpoint listens on loopback inside the container (health.bind in the config); the check runs inside it.
HEALTHCHECK --interval=30s --timeout=3s --start-period=60s --retries=3 \
  CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:9471/healthz', timeout=2).status == 200 else 1)"]
ENTRYPOINT ["python", "-m", "mecon_processing"]
CMD ["--config", "/etc/mecon/processing.toml"]
