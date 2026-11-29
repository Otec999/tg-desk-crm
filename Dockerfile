# =============================================================================
# TG-Desk CRM — backend API image (FastAPI / uvicorn)
# =============================================================================
# SCOPE OF THIS IMAGE — read before editing.
#
#   This image serves EXACTLY ONE process: `app.main:app` behind uvicorn.
#   It does NOT run the Telethon worker. The worker has its own dependency set
#   (`telethon_worker/requirements.txt`, which pins `telethon` and is NOT
#   present in `backend/requirements.txt`), and it is a long-lived stateful
#   session holder that needs the `*.session` file and interactive first login.
#   Bundling it here would (a) bloat the API image with a dependency the API
#   never imports, and (b) force the API container to restart whenever the
#   worker's session needs re-authorisation. Keep them separate.
#
#   Verified: `backend/requirements.txt` contains no `telethon` and every pin
#   ships a prebuilt cp312 wheel, so NO build toolchain (gcc, libpq-dev,
#   build-essential) is installed below. `psycopg` is deliberately absent too —
#   the app speaks to PostgreSQL only through asyncpg.
#
# CONFIGURATION WARNING — this is why compose must be exhaustive.
#
#   `app/config.py` computes ROOT_DIR as `Path(__file__).resolve().parents[2]`.
#   With WORKDIR=/app and the package at /app/app/, that resolves to:
#
#       /app/app/config.py -> parents[0]=/app/app, [1]=/app, [2]=/
#                                                        ^^^ ROOT_DIR == "/"
#
#   The settings model then looks for `/.env` and `/backend/.env`. Neither
#   exists in this image, so NO file-based configuration can ever take effect
#   here. Every single setting MUST arrive as a real environment variable from
#   docker-compose.yml. A `.env` baked into this image would be silently
#   ignored — do not add one.
# =============================================================================

# ------------------------------------------------------------------ stage 1: deps
# Wheels are resolved in a builder stage so the runtime layer stays free of
# pip's cache and of any transient build leftovers.
FROM python:3.12-slim AS builder

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PYTHONDONTWRITEBYTECODE=1

WORKDIR /build

# Only the requirements file is copied first, so the (slow) dependency layer is
# cached and only invalidated when the pins actually change.
COPY backend/requirements.txt ./requirements.txt

RUN python -m venv /opt/venv \
    && /opt/venv/bin/python -m pip install --upgrade pip setuptools wheel \
    && /opt/venv/bin/python -m pip install -r requirements.txt

# --------------------------------------------------------------- stage 2: runtime
FROM python:3.12-slim AS runtime

# PYTHONUNBUFFERED=1  -> logs reach `docker compose logs` immediately instead of
#                        sitting in a block buffer (a hung-looking container).
# PYTHONDONTWRITEBYTECODE=1 -> no __pycache__ churn in the read-only-ish app tree.
# PYTHONPATH=/app     -> `app.main:app` and `import app.*` resolve regardless of CWD.
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONPATH=/app \
    PATH="/opt/venv/bin:$PATH" \
    APP_ENV=production \
    MEDIA_ROOT=/app/storage/media

# `curl` is installed purely for the HEALTHCHECK below; `tini` is a real PID 1
# that forwards SIGTERM to uvicorn and reaps zombies, so `docker compose stop`
# shuts the API down cleanly inside the 15s stop_grace_period.
RUN apt-get update \
    && apt-get install --no-install-recommends --yes curl tini \
    && rm -rf /var/lib/apt/lists/*

# Non-root runtime identity. uid/gid 10001 is outside the host's usual range and
# does not collide with the distro's auto-allocated system users.
RUN groupadd --gid 10001 appuser \
    && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin appuser

WORKDIR /app

# Bring in the pre-built virtualenv from the builder stage.
COPY --from=builder /opt/venv /opt/venv

# Copy the backend package into /app so that:
#   /app/app/main.py   <- imported as `app.main`
#   /app/app/config.py <- parents[2] == "/"  (see header note)
COPY --chown=appuser:appuser backend/ /app/

# Media/attachment tree. `MEDIA_ROOT=/app/storage/media` is set in compose; this
# path is the mount point for the named `crm_media` volume. Creating it up front
# with the right owner means the volume inherits Docker-usable permissions.
RUN mkdir -p /app/storage/media \
    && chown -R appuser:appuser /app/storage

USER appuser

EXPOSE 8000

# `--start-period` is generous because the first boot runs migrations/seed logic
# and connects to PostgreSQL + Redis; failures before that are not real failures.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD curl --fail --silent --show-error http://127.0.0.1:8000/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]

# --proxy-headers: trust X-Forwarded-For / X-Real-IP from the hub nginx only
# (API port is unpublished; compose reaches this container via the bridge).
CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips", "*"]
