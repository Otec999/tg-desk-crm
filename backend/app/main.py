"""TG-Desk CRM backend entrypoint.

Run with::

    cd backend
    python -m uvicorn app.main:app --reload --port 8000

or ``python backend/app/main.py`` for the plain uvicorn runner.

Startup is deliberately forgiving: PostgreSQL and Redis may be down and the API still serves
``/health`` with ``status: degraded``. Routers written by other agents are mounted behind
per-router import guards so one broken module never prevents the process from booting.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from app.log_redact import RedactingFilter

from app import background
from app.services import presence_mirror as presence_mirror_service
from app.services import tg_bot as tg_bot_service
from app.config import settings
from app.database import dispose_engine, init_models, ping_db
from app.redis_bus import (
    CH_WS_FANOUT,
    TYPING_LOCK_DEFAULT_TTL,
    clear_typing_lock,
    close_redis,
    get_redis,
    ping_redis,
    publish,
    set_typing_lock,
)
from app.utils import iso_z, utcnow
from app.ws_manager import (
    EVT_CHAT_VIEWERS,
    EVT_CONNECTED,
    EVT_INTERNAL_ERROR,
    EVT_OPERATOR_PRESENCE,
    EVT_PONG,
    EVT_SUBSCRIBED,
    EVT_TYPING_LOCK,
    EVT_TYPING_UNLOCK,
    WS_CLOSE_TOKEN_INVALID,
    encode_envelope,
    envelope,
    manager,
)

APP_NAME = "TG-Desk CRM API"
APP_VERSION = "1.0.0"
API_PREFIX = "/api"

logger = logging.getLogger(__name__)

#: router module -> URL prefix relative to /api. The table is empty on purpose: every router the
#: API agent writes already declares its own ``APIRouter(prefix="/auth")`` etc., so mounting with
#: a second prefix would produce duplicated paths such as ``/api/auth/auth/login``.
ROUTER_MOUNTS: tuple[str, ...] = (
    "auth",
    "chats",
    "messages",
    "shift",
    "sla",
    "tx",
    "internal",
    "media",
    "reactions",
    "quick_replies",
    "admin",
    "admin_embed",
    "admin_embed_reports",
    "admin_embed_notifications",
    "admin_embed_tgbot",
    "admin_embed_accounts",
    # Reverse path (ECOSYSTEM_CONTRACT_V3 §4/C1–C2a): the primary router (C1 receiver)
    # mounts under ``/admin/embed/`` so nginx's ``return 404`` for /crm-api/admin/embed/
    # keeps it unreachable from a browser. The module's secondary ``source_router``
    # (C2a webhook, Lead rev. 2026-11-03) is auto-mounted under ``/api/internal/cw`` —
    # a prefix outside nginx's whitelist, so it is equally 404'ed publicly, while
    # container-to-container deliveries authenticate with the HMAC alone.
    "internal_cw",
    "search",
    "reports",
    "tg_bot",
    "crm",
    # «Коллеги» (contract V4 §12): внутренние переписки, дружба и звонки между
    # операторами. Живут внутри CRM — не Telegram, не Chatwoot.
    "internal_chat",
    "calls",
    "translate",
)
#: Every router declares bare paths (``/admin/...``, ``/media/...``) and is mounted under
#: the shared ``/api`` prefix, so the public surface is ``/api/admin/...`` etc.
ROOT_MOUNTS: tuple[str, ...] = ()


# =============================================================================== configuration
def configure_logging() -> None:
    """Configure ``logging.basicConfig`` exactly once for the whole process."""
    root = logging.getLogger()
    if root.handlers:
        # Still attach the redactor if a prior basicConfig skipped us (tests).
        if not any(isinstance(f, RedactingFilter) for h in root.handlers for f in h.filters):
            redactor = RedactingFilter()
            for handler in root.handlers:
                handler.addFilter(redactor)
            root.addFilter(redactor)
        return
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s | %(levelname)-8s | %(name)s | %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )
    redactor = RedactingFilter()
    root.addFilter(redactor)
    for handler in root.handlers:
        handler.addFilter(redactor)
    logging.getLogger("redis").setLevel(logging.WARNING)
    logging.getLogger("sqlalchemy.engine").setLevel(logging.WARNING)


def _log_config() -> None:
    """Log the effective (secret-free) configuration."""
    logger.info("Starting %s v%s", APP_NAME, APP_VERSION)
    logger.info("app_env=%s", settings.app_env)
    logger.info("database: %s", settings.database_url_safe)
    logger.info("redis: %s", settings.redis_url_safe)
    logger.info("cors origins: %s", ", ".join(settings.cors_origins) or "<none>")
    logger.info(
        "sla_seconds=%s ws_heartbeat_timeout=%ss ws_tick=%ss",
        settings.backend_sla_seconds,
        settings.backend_ws_heartbeat_timeout_seconds,
        settings.backend_ws_tick_seconds,
    )


def enum_value(value: Any) -> str:
    """String value of an enum member / plain string (``ShiftStatus.ONLINE`` -> ``"ONLINE"``)."""
    raw = getattr(value, "value", value)
    return raw if isinstance(raw, str) else str(raw)


# =================================================================================== lifespan
@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Boot: logging, schema, Redis, background tasks. Shutdown: tasks, Redis, engine."""
    configure_logging()
    _log_config()

    # N-7: refuse to serve production with documented default secrets. Soft
    # SECRET_BOX_KEY / Redis-AUTH findings are logged as errors but do not abort
    # boot (existing deploys may still be rotating); hard JWT/password defaults do.
    prod_problems = settings.production_security_problems()
    hard = [
        item
        for item in prod_problems
        if item.startswith("BACKEND_SECRET_KEY")
        or item.startswith("BACKEND_SUPERVISOR_PASSWORD")
        or item.startswith("BACKEND_SEED_OPERATOR_PASSWORD")
        or item.startswith("POSTGRES_PASSWORD")
        or item.startswith("CW_SECRET_KEY")
        or item.startswith("Redis has no AUTH")
        or item.startswith("REDIS_BUS_SECRET")
    ]
    soft = [item for item in prod_problems if item not in hard]
    for item in soft:
        logger.error("production security warning: %s", item)
    if hard:
        joined = "; ".join(hard)
        logger.critical("refusing to start in production: %s", joined)
        raise RuntimeError(f"Insecure production configuration: {joined}")

    try:
        await init_models()
        logger.info("Database schema ready")
    except Exception as exc:  # noqa: BLE001 - degraded start beats a crash loop
        logger.warning(
            "Database unreachable at startup (%s: %s). Serving /health with status=degraded.",
            type(exc).__name__,
            exc,
        )

    if await get_redis() is None:
        logger.warning("Redis unreachable at startup; pub/sub and typing locks degrade gracefully.")

    # TG-BOT-UI (task-12): republish the UI-managed Telegram credentials so the
    # worker finds them in Redis instead of falling back to .env. Idempotent, and
    # deliberately placed *before* background.start_all so the key is warm by the
    # time anything can talk to the worker.
    try:
        from app.database import get_session_factory  # noqa: PLC0415 - lazy, keeps boot resilient

        async with get_session_factory()() as session:
            await tg_bot_service.sync_credentials_to_redis(session)
    except Exception as exc:  # noqa: BLE001 - a sync failure must not block startup
        logger.warning(
            "tg-bot credentials sync skipped (%s: %s); the worker will use .env defaults.",
            type(exc).__name__,
            exc,
        )

    await background.start_all(app)

    # Reverse-path source (ECOSYSTEM_CONTRACT_V2 §5.2 C2). Both halves are OFF BY DEFAULT
    # and both are deliberately non-fatal: the reverse path is an enhancement, and a
    # Chatwoot-side problem must never keep the CRM from serving requests (I1/I4).
    #
    #  * C2a inbox autoconfigure changes a LIVE EXTERNAL SYSTEM (it registers our receiver
    #    as the inbox's webhook_url, which is what starts delivering real operator replies
    #    to real merchants). It runs only when CHATWOOT_WEBHOOK_AUTOCONFIGURE=true AND an
    #    HMAC secret is configured; otherwise it logs and does nothing at all.
    #  * C2b polling is the documented degradation/backfill mode.
    try:
        from app.services import cw_inbox_config  # noqa: PLC0415 - lazy, keeps boot resilient

        status = await cw_inbox_config.configure_inbox_webhook()
        logger.info("Reverse-path source (C2a) status: %s", status)
    except Exception as exc:  # noqa: BLE001 - source config must not block startup
        logger.warning("Reverse-path source (C2a) skipped (%s: %s)", type(exc).__name__, exc)

    try:
        from app.services import cw_poller  # noqa: PLC0415 - lazy, keeps boot resilient

        await cw_poller.start_poller()
    except Exception as exc:  # noqa: BLE001 - polling must not block startup
        logger.warning("Reverse-path poller (C2b) skipped (%s: %s)", type(exc).__name__, exc)

    logger.info("Startup complete")

    try:
        yield
    finally:
        logger.info("Shutting down %s", APP_NAME)
        try:
            from app.services import cw_poller  # noqa: PLC0415 - lazy

            await cw_poller.stop_poller()
        except Exception as exc:  # noqa: BLE001 - shutdown is best-effort
            logger.warning("poller shutdown skipped (%s)", type(exc).__name__)
        await manager.close_all()
        await background.stop_all(app)
        await close_redis()
        await dispose_engine()
        logger.info("Shutdown complete")


app = FastAPI(
    title=APP_NAME,
    version=APP_VERSION,
    description="Telegram-based merchant support desk with SLA tracking (CONTRACTS.md).",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
    max_age=600,
)
app.add_middleware(GZipMiddleware, minimum_size=1024)
# H9: trust nginx X-Real-IP / X-Forwarded-For so login/SSO rate limits key on the
# real client, not the docker-bridge IP of the gateway. The API is unpublished
# (compose reaches it only via nginx on the internal network), so trusting the
# peer is safe for the lab/prod hub topology.
app.add_middleware(ProxyHeadersMiddleware, trusted_hosts="*")


# ================================================================================== routers
def _extra_router_attrs(module: Any) -> list[str]:
    """Names of secondary ``APIRouter`` objects declared by a router module.

    Matches the ``<something>_router`` convention and skips the module's primary
    ``router``. Ordering is alphabetical so mounting is deterministic.
    """
    from fastapi import APIRouter  # noqa: PLC0415 - avoids a circular import at module load

    names: list[str] = []
    for attr in dir(module):
        if attr == "router" or not attr.endswith("_router"):
            continue
        if attr.startswith("_"):
            continue
        if isinstance(getattr(module, attr, None), APIRouter):
            names.append(attr)
    return sorted(names)


def mount_router(module_name: str, prefix: str = API_PREFIX) -> bool:
    """Import ``app.routers.<module_name>`` and mount its ``router`` under ``prefix`` (/api).

    A missing or broken router is logged loudly but never blocks the boot. The router modules
    already declare their own sub-prefix (``/auth``, ``/chats``, ...), so only ``/api`` is added
    here; anything else would duplicate segments (``/api/auth/auth/login``).
    """
    import importlib

    try:
        module = importlib.import_module(f"app.routers.{module_name}")
    except ImportError as exc:
        logger.error("Router '%s' unavailable, skipping: %s", module_name, exc)
        return False
    except Exception as exc:  # noqa: BLE001 - syntax error / failure inside the module
        logger.exception("Router '%s' failed to import (%s), skipping", module_name, type(exc).__name__)
        return False

    router = getattr(module, "router", None)
    if router is None:
        logger.error("Router module '%s' exposes no `router`, skipping", module_name)
        return False

    try:
        app.include_router(router, prefix=prefix)
    except Exception as exc:  # noqa: BLE001 - duplicate operation ids and similar
        logger.exception("Router '%s' failed to mount (%s), skipping", module_name, type(exc).__name__)
        return False

    # A module may expose extra top-level routers whose paths are NOT relative to the
    # module's own prefix — e.g. ``app.routers.messages.message_router`` serves
    # ``/messages/{id}`` while ``router`` serves ``/chats``. They are discovered by
    # convention (``<name>_router``), so CONTRACTS_V3 §2.3 routes land on
    # ``/api/messages/...`` instead of the nested ``/api/chats/messages/...``.
    for attr in _extra_router_attrs(module):
        extra = getattr(module, attr)
        try:
            app.include_router(extra, prefix=API_PREFIX)
        except Exception as exc:  # noqa: BLE001 - never block the boot
            logger.exception(
                "Router '%s.%s' failed to mount (%s), skipping", module_name, attr, type(exc).__name__
            )

    logger.info("Router mounted: %s (%s)", module_name, ", ".join(sorted({r.path for r in router.routes})))
    return True


MOUNTED_ROUTERS: dict[str, bool] = {
    module_name: mount_router(module_name) for module_name in ROUTER_MOUNTS
}
# V2 routers own their absolute paths, so they are mounted without the ``/api`` prefix.
MOUNTED_ROUTERS.update(
    {module_name: mount_router(module_name, prefix="") for module_name in ROOT_MOUNTS}
)


# ========================================================================== admin console
#: ECOSYSTEM_CONTRACT_V3 §4.5: the static admin-console micro-SPA lives in an
#: ``admin_console/`` directory next to the ``app`` package — one file-relative
#: expression covers both layouts:
#:
#:   * dev:  ``backend/app/main.py``  -> ``backend/admin_console``
#:   * image: ``/app/app/main.py``   -> ``/app/admin_console`` (WORKDIR=/app, and
#:     the Dockerfile copies ``backend/`` wholesale into ``/app/``).
#:
#: ``html=True`` makes ``GET /admin-console/`` answer ``index.html``, so the
#: Dashboard App iframe URL (``/crm-api/admin-console/`` through nginx's existing
#: whitelist, gateway/nginx.conf) resolves without anyIndex rewriting. Guarded
#: like every mount above: a missing (partial checkout) or unreadable asset
#: directory logs loudly but never prevents the process from booting.
ADMIN_CONSOLE_DIR: Path = Path(__file__).resolve().parents[1] / "admin_console"

try:
    from fastapi.staticfiles import StaticFiles  # noqa: PLC0415 - keeps boot resilient

    if ADMIN_CONSOLE_DIR.is_dir():
        app.mount(
            "/admin-console",
            StaticFiles(directory=ADMIN_CONSOLE_DIR, html=True),
            name="admin_console",
        )
        logger.info("Admin console mounted: %s", ADMIN_CONSOLE_DIR)
    else:
        logger.warning("Admin console directory missing, skipping: %s", ADMIN_CONSOLE_DIR)
except Exception as exc:  # noqa: BLE001 - one broken asset directory never blocks the boot
    logger.exception("Admin console failed to mount (%s), skipping", type(exc).__name__)


# ================================================================================== handlers
def _json_error_envelope(*, status_code: int, detail: Any, error: str | None = None) -> dict[str, Any]:
    """Consistent JSON error body for every secondary API path (audit M8).

    Never include raw HTML / stack traces — callers must pass already-safe
    ``detail`` values. Shape: ``{"detail": ..., "error": "<code>", "status": N}``.
    """
    code = error or (
        "validation_error"
        if status_code == 422
        else "http_error"
        if 400 <= status_code < 500
        else "internal_error"
    )
    return {"detail": detail, "error": code, "status": int(status_code)}


def _safe_http_detail(detail: Any) -> Any:
    """Coerce Starlette/FastAPI ``detail`` into a JSON-safe, non-HTML value."""
    if detail is None:
        return "Request failed"
    if isinstance(detail, (dict, list, int, float, bool)):
        return detail
    text = str(detail)
    lowered = text.lower()
    if "<html" in lowered or "<!doctype" in lowered or "<body" in lowered:
        return "Upstream returned an HTML error page"
    if len(text) > 500:
        return text[:500]
    return text


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
    """422 responses keep the documented ``{"detail": ...}`` envelope.

    pydantic v2 stores the raised exception object in ``ctx["error"]`` for
    ``value_error`` entries, which plain ``json.dumps`` cannot serialise — that
    used to turn every domain-level validation failure into a 500. The errors are
    therefore reduced to their JSON-safe parts (``type``/``loc``/``msg``/``input``)
    and ``ctx``/``url`` are dropped so the payload is stable across pydantic
    releases and actually serialisable.
    """
    safe_errors: list[dict[str, Any]] = []
    for error in exc.errors():
        entry: dict[str, Any] = {
            "type": str(error.get("type", "value_error")),
            "loc": [str(part) for part in error.get("loc", ())],
            "msg": str(error.get("msg", "Invalid value")),
        }
        if "input" in error and isinstance(error["input"], (str, int, float, bool, type(None))):
            entry["input"] = error["input"]
        safe_errors.append(entry)
    logger.info("Validation error on %s %s: %s", request.method, request.url.path, safe_errors)
    return JSONResponse(
        status_code=422,
        content=_json_error_envelope(status_code=422, detail=safe_errors, error="validation_error"),
    )


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(request: Request, exc: StarletteHTTPException) -> JSONResponse:
    """Force JSON for HTTPException / Starlette 4xx–5xx (never raw HTML)."""
    return JSONResponse(
        status_code=exc.status_code,
        content=_json_error_envelope(
            status_code=exc.status_code,
            detail=_safe_http_detail(exc.detail),
            error="http_error" if exc.status_code < 500 else "internal_error",
        ),
        headers=getattr(exc, "headers", None),
    )


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    """Catch-all 500: logged with traceback, never leaking internals to the client."""
    logger.exception("Unhandled error on %s %s", request.method, request.url.path)
    return JSONResponse(
        status_code=500,
        content=_json_error_envelope(
            status_code=500,
            detail="Internal server error",
            error="internal_error",
        ),
    )


# ==================================================================================== health
@app.get("/health", tags=["ops"])
async def health() -> dict[str, Any]:
    """Liveness/readiness probe: reports dependency status, never raises."""
    db_ok = await ping_db()
    redis_ok = await ping_redis()
    return {
        "status": "ok" if (db_ok and redis_ok) else "degraded",
        "db": db_ok,
        "redis": redis_ok,
        "app_env": settings.app_env,
        "version": APP_VERSION,
    }


# ================================================================================= WebSocket
async def load_operator_from_token(token: str) -> Any:
    """Decode the JWT and load the operator row; raises on any failure.

    Depends on (security agent): ``decode_access_token(token) -> TokenPayload`` — a validated
    claims object exposing ``.id`` — raising ``InvalidTokenError`` on any failure. A bare int
    return is also tolerated so either implementation shape keeps working.

    The session is opened with the shared session **factory** (an explicit
    ``async with`` context manager) rather than by iterating the FastAPI
    dependency generator: ``async for session in get_db()`` defers the generator
    finalisation to GC, so a socket authentication loop used to leak one
    SQLAlchemy session per connection until the next collection.
    """
    from app import models as models_module  # lazy: models agent owns this module
    from app.database import get_session_factory  # lazy: keeps the import graph acyclic
    from app.security import (  # lazy: security agent owns this module
        OPERATOR_SCOPE,
        decode_access_token,
        is_active_operator,
    )

    claims: Any = decode_access_token(token)
    # S-11: the admin panel and the desk are separate permission domains. An
    # admin-scope token must never hold an operator websocket — it would stream
    # the whole desk (chats, messages, presence) to the admin surface.
    if getattr(claims, "scope", OPERATOR_SCOPE) != OPERATOR_SCOPE:
        raise ValueError("admin-scope token is not allowed on the operator websocket")
    operator_id = int(claims.id if hasattr(claims, "id") else claims)

    async with get_session_factory()() as session:
        operator = await session.get(getattr(models_module, "Operator"), operator_id)
        if operator is None:
            raise ValueError(f"operator {operator_id} not found")
        # S-10: a deactivated account may not hold a live socket either —
        # without this the WS layer keeps feeding desk data (and presence) to an
        # account the admin already turned off.
        if not is_active_operator(operator):
            raise ValueError(f"operator {operator_id} is deactivated")
        return operator


def operator_out_payload(operator: Any) -> dict[str, Any]:
    """Serialise ``OperatorOut`` via the schemas agent's model, with a minimal fallback."""
    try:
        from app import schemas as schemas_module  # lazy

        payload = (
            getattr(schemas_module, "OperatorOut")
            .model_validate(operator, from_attributes=True)
            .model_dump(mode="json")
        )
        if isinstance(payload, dict) and payload:
            return payload
    except Exception as exc:  # noqa: BLE001 - partial checkout / schema not written yet
        logger.debug("OperatorOut unavailable (%s); using minimal payload", type(exc).__name__)

    return {
        "id": int(getattr(operator, "id")),
        "username": str(getattr(operator, "username", "")),
        "display_name": str(getattr(operator, "display_name", "")),
        "role": enum_value(getattr(operator, "role", "OPERATOR")),
        "shift_status": enum_value(getattr(operator, "shift_status", "OFFLINE")),
        "is_online_ws": bool(getattr(operator, "is_online_ws", False)),
        "last_seen_at": None,
        "sla_target_seconds": int(getattr(operator, "sla_target_seconds", settings.backend_sla_seconds)),
        "created_at": None,
    }


async def set_presence(operator_id: int, is_online_ws: bool) -> None:
    """Persist socket presence; a DB outage must not break the socket loop.

    The session comes from the shared **factory** (an explicit ``async with``
    block) — iterating the FastAPI dependency generator defers its cleanup to
    garbage collection, and the websocket loop calls this on every connect,
    disconnect and heartbeat.
    """
    try:
        from app import models as models_module  # lazy
        from app.database import get_session_factory  # lazy

        async with get_session_factory()() as session:
            operator = await session.get(getattr(models_module, "Operator"), int(operator_id))
            if operator is None:
                return
            operator.is_online_ws = is_online_ws
            if is_online_ws:
                operator.last_seen_at = datetime.now(UTC)
            await session.commit()
    except Exception as exc:  # noqa: BLE001
        logger.warning("presence update failed operator_id=%s: %s: %s", operator_id, type(exc).__name__, exc)


async def broadcast_presence(operator: Any, is_online_ws: bool) -> None:
    """Tell every client that ``operator``'s socket presence changed."""
    await manager.broadcast(
        envelope(
            EVT_OPERATOR_PRESENCE,
            {
                "operator_id": int(getattr(operator, "id")),
                "is_online_ws": is_online_ws,
                "shift_status": enum_value(getattr(operator, "shift_status", "OFFLINE")),
            },
        )
    )


async def handle_typing(websocket: WebSocket, operator: Any, raw_chat_id: Any, message_type: str) -> None:
    """Delegate TYPING_LOCK / TYPING_UNLOCK to the typing service (Redis fallback if absent).

    Documented signature (services agent):
        async def handle_typing_event(operator, chat_id: int, action: str) -> dict | None
    """
    if raw_chat_id is None:
        await manager.send_error(websocket, "chat_id required")
        return
    try:
        chat_id = int(raw_chat_id)
    except (TypeError, ValueError):
        await manager.send_error(websocket, "chat_id must be an integer")
        return

    operator_id = int(getattr(operator, "id"))
    display_name = str(getattr(operator, "display_name", ""))
    action = "start" if message_type == EVT_TYPING_LOCK else "stop"
    payload: dict[str, Any]
    # ``until`` must be the lock DEADLINE, never "now": the client renders a countdown
    # from it and treats a past value as an already-expired lock.
    until = iso_z(utcnow() + timedelta(seconds=TYPING_LOCK_DEFAULT_TTL))

    try:
        from app.services.typing import handle_typing_event  # lazy: services agent owns this module

        # Turn Lock — refuse typing start on a colleague's Active merchant chat
        # so the owner is never locked out of their own composer.
        if action == "start":
            try:
                from app.database import get_session_factory
                from app.models import GroupChat, Operator as OperatorModel
                from sqlalchemy import select

                factory = get_session_factory()
                async with factory() as db:
                    chat = (
                        await db.execute(select(GroupChat).where(GroupChat.id == int(chat_id)))
                    ).scalar_one_or_none()
                    if (
                        chat is not None
                        and getattr(chat, "kind", "TELEGRAM") != "INTERNAL"
                        and chat.assigned_operator_id is not None
                        and int(chat.assigned_operator_id) != int(operator_id)
                    ):
                        holder = (
                            await db.execute(
                                select(OperatorModel).where(
                                    OperatorModel.id == int(chat.assigned_operator_id)
                                )
                            )
                        ).scalar_one_or_none()
                        holder_name = (
                            (getattr(holder, "display_name", None) or getattr(holder, "username", None))
                            if holder is not None
                            else f"Operator #{int(chat.assigned_operator_id)}"
                        )
                        payload = {"ok": False, "locked_by": holder_name, "chat_id": chat_id}
                        await websocket.send_text(
                            encode_envelope(envelope("TYPING_ACK", {**payload, "chat_id": chat_id}))
                        )
                        return
            except Exception as exc:  # noqa: BLE001 - never block typing path on lookup failure
                logger.debug("turn-lock typing precheck skipped: %s: %s", type(exc).__name__, exc)

        result = await handle_typing_event(operator, chat_id, action)
        payload = result if isinstance(result, dict) else {"ok": True, "locked_by": None}
        if action == "start":
            # ``handle_typing_event`` already broadcast the authoritative TYPING_LOCK
            # (including the holder's real name on a collision). Broadcasting a second
            # frame here would re-assert THIS operator as the owner and overwrite the
            # true holder on every client — the bug that made inputs untypeable.
            if payload.get("ok"):
                logger.debug("typing lock acquired on chat %s by operator %s", chat_id, operator_id)
        else:
            await manager.broadcast(
                envelope(EVT_TYPING_UNLOCK, {"chat_id": chat_id, "operator_id": operator_id})
            )
    except ImportError as exc:
        logger.warning("typing service unavailable (%s); using the redis lock fallback", exc)
        if action == "start":
            acquired = await set_typing_lock(chat_id, operator_id)
            payload = {"ok": bool(acquired), "locked_by": display_name if acquired else None}
            if acquired:
                await manager.broadcast(
                    envelope(
                        EVT_TYPING_LOCK,
                        {
                            "chat_id": chat_id,
                            "operator_id": operator_id,
                            "operator_name": display_name,
                            "until": until,
                        },
                    )
                )
        else:
            await clear_typing_lock(chat_id, operator_id)
            payload = {"ok": True, "locked_by": None}
            await manager.broadcast(
                envelope(EVT_TYPING_UNLOCK, {"chat_id": chat_id, "operator_id": operator_id})
            )
    except Exception as exc:  # noqa: BLE001 - a service bug must not kill the socket
        logger.exception("typing handler failed (%s)", type(exc).__name__)
        await manager.send_error(websocket, "typing handler failed")
        return

    # Command acknowledgement for the ORIGINATING socket only. It must not reuse the
    # event type: a TYPING_LOCK frame without ``operator_id`` would be read by the client
    # as "somebody else holds this chat" and lock the very operator who is typing.
    await websocket.send_text(
        encode_envelope(envelope("TYPING_ACK", {**payload, "chat_id": chat_id}))
    )

    try:
        await publish(CH_WS_FANOUT, envelope(message_type, {"chat_id": chat_id, "operator_id": operator_id}))
    except Exception as exc:  # noqa: BLE001 - Redis fan-out is optional
        logger.debug("typing fan-out publish skipped: %s", exc)


# B-16 — presence write throttling for the WebSocket loop.
#
# Every connected tab sends a ``HEARTBEAT`` every 20 s, and each frame used to
# run ``set_presence`` (a ``SELECT`` + ``UPDATE`` + ``COMMIT`` on PostgreSQL).
# Ten operators with two tabs each cost 60 committed writes per minute for a
# field whose granularity is a minute anyway. The write is therefore debounced
# per operator: at most one presence flush per 60 s, with connect/disconnect
# always writing immediately (and resetting the clock) so going offline can
# never be skipped.
_last_presence_write: dict[int, float] = {}

#: Minimum gap between two presence flushes for the SAME operator (seconds).
PRESENCE_WRITE_MIN_INTERVAL_SECONDS: float = 60.0


async def _touch_presence(operator_id: int) -> None:
    """Write presence for ``operator_id`` at most once per minute."""
    now = time.monotonic()
    if now - _last_presence_write.get(operator_id, 0.0) < PRESENCE_WRITE_MIN_INTERVAL_SECONDS:
        return
    _last_presence_write[operator_id] = now
    await set_presence(operator_id, True)


async def _resolve_websocket_auth(
    websocket: WebSocket,
    *,
    auth_timeout_seconds: float = 5.0,
) -> tuple[str | None, str | None]:
    """Cookie + first-frame ``AUTH``. JWT must never live in the URL.

    Returns ``(token, presented_cw_uid)``. SSO tokens carry ``cw_uid``; the AUTH
    frame must repeat that uid so a stolen JWT cannot open a live socket without
    the matching Chatwoot identity (same rule as ``X-Chatwoot-Uid`` on REST).
    """
    from app.session_cookie import SESSION_COOKIE  # noqa: PLC0415 - keep import graph light

    cookie = (websocket.cookies.get(SESSION_COOKIE) or "").strip() or None
    presented_uid: str | None = None
    frame_token: str | None = None
    try:
        raw = await asyncio.wait_for(websocket.receive_json(), timeout=auth_timeout_seconds)
    except Exception:  # noqa: BLE001 - timeout / disconnect / bad JSON
        return cookie, None
    if isinstance(raw, dict) and str(raw.get("type", "")).upper() == "AUTH":
        candidate = raw.get("token")
        if candidate:
            frame_token = str(candidate).strip() or None
        uid = raw.get("cw_uid")
        if uid:
            presented_uid = str(uid).strip().lower() or None
    return (frame_token or cookie), presented_uid


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket) -> None:
    """Realtime channel (CONTRACTS.md §4).

    Accept-then-close is intentional: browsers only observe the close code once the handshake
    completed, so an invalid token yields a clean ``1008`` rather than an opaque handshake error.

    Auth order (security audit): first-frame ``{"type":"AUTH","token","cw_uid"}``
    with HttpOnly ``tgdesk_session`` as a fallback token source. Query ``?token=``
    is intentionally rejected. SSO JWTs also require a matching ``cw_uid``.

    Multi-tab (ecosystem E2, red fact #3): this operator may open several sockets (tabs);
    the registry is a set and there is no kick/reject policy. Presence (DB + CRM broadcast +
    the Chatwoot presence mirror) turns offline only when the *last* socket of this operator
    goes away (``fully_offline``) or the heartbeat sweep reaps the last remaining socket of a
    fully-silent operator (PH2c per-socket liveness: the sweep closes **each silently
    timed-out socket** with 1012 — a frozen background tab costs only its own socket, see
    ``ws_manager``). Server-side ``1012`` also marks an API restart (``close_all``) — the SPA
    auto-reconnects on it. Every received frame re-arms THIS socket's liveness clock
    (``touch_heartbeat(operator_id, websocket)``).
    """
    await websocket.accept()

    resolved, presented_cw_uid = await _resolve_websocket_auth(websocket)
    if not resolved:
        logger.info("WS rejected: missing token")
        await websocket.close(code=WS_CLOSE_TOKEN_INVALID)
        return

    try:
        operator = await load_operator_from_token(resolved)
        from app.security import decode_access_token  # noqa: PLC0415 - keep import graph light

        claims = decode_access_token(resolved)
        bound = (getattr(claims, "cw_uid", None) or "").strip().lower()
        if bound and (not presented_cw_uid or presented_cw_uid != bound):
            logger.info("WS rejected: cw_uid missing/mismatch for operator id=%s", getattr(claims, "id", "?"))
            await websocket.close(code=WS_CLOSE_TOKEN_INVALID)
            return
    except Exception as exc:  # noqa: BLE001 - InvalidTokenError, ValueError, DB failures
        logger.warning("WS auth rejected: %s: %s", type(exc).__name__, exc)
        await websocket.close(code=WS_CLOSE_TOKEN_INVALID)
        return

    operator_id = await manager.connect(websocket, operator)
    # Connect writes presence unconditionally and re-arms the debounce clock.
    _last_presence_write[operator_id] = time.monotonic()
    await set_presence(operator_id, True)
    await presence_mirror_service.mirror_operator_online(
        operator_id,
        username=operator.username,
        display_name=operator.display_name,
        reason="ws/connect",
    )

    try:
        await websocket.send_text(
            encode_envelope(envelope(EVT_CONNECTED, {"operator": operator_out_payload(operator)}))
        )
        await broadcast_presence(operator, True)

        while True:
            try:
                raw = await websocket.receive_json()
            except (ValueError, TypeError) as exc:
                await manager.send_error(websocket, f"expected a JSON object ({type(exc).__name__})")
                continue

            if not isinstance(raw, dict):
                await manager.send_error(websocket, "expected a JSON object")
                continue

            manager.touch_heartbeat(operator_id, websocket)
            message_type = str(raw.get("type", "")).upper()

            if message_type == "PING":
                await websocket.send_text(
                    encode_envelope(envelope(EVT_PONG, {"server_time": envelope("_")["ts"]}))
                )
            elif message_type == "HEARTBEAT":
                # B-16: debounced presence write — one ``UPDATE … COMMIT`` per
                # operator per minute at most, not one per 20 s heartbeat frame.
                await _touch_presence(operator_id)
                await presence_mirror_service.mirror_operator_online(
                    operator_id,
                    username=operator.username,
                    display_name=operator.display_name,
                    reason="ws/heartbeat",
                )
            elif message_type == "SUBSCRIBE":
                # Track which chat this socket is looking at so colleagues in the
                # same conversation can see each other (CHAT_VIEWERS).
                raw_chat_id = raw.get("chat_id")
                chat_id: int | None = None
                if raw_chat_id is not None and raw_chat_id != "":
                    try:
                        chat_id = int(raw_chat_id)
                    except (TypeError, ValueError):
                        await manager.send_error(websocket, "chat_id must be an integer")
                        continue
                changed = await manager.set_chat_viewing(
                    websocket,
                    operator_id,
                    str(getattr(operator, "display_name", "") or getattr(operator, "username", "")),
                    chat_id,
                )
                await websocket.send_text(
                    encode_envelope(envelope(EVT_SUBSCRIBED, {"chat_id": chat_id}))
                )
                for affected_chat_id in changed:
                    await manager.broadcast(
                        envelope(EVT_CHAT_VIEWERS, manager.viewers_payload(affected_chat_id))
                    )
            elif message_type in {EVT_TYPING_LOCK, EVT_TYPING_UNLOCK}:
                await handle_typing(websocket, operator, raw.get("chat_id"), message_type)
            elif message_type:
                logger.debug("WS unknown client message type=%s operator=%s", message_type, operator_id)
            else:
                await manager.send_error(websocket, "missing 'type'")

    except WebSocketDisconnect as exc:
        logger.info("WS client disconnected operator_id=%s code=%s", operator_id, exc.code)
    except Exception as exc:  # noqa: BLE001 - one socket must never take down the app
        logger.exception("WS loop error operator_id=%s (%s)", operator_id, type(exc).__name__)
        await manager.send_error(websocket, "internal error", event_type=EVT_INTERNAL_ERROR)
    finally:
        fully_offline = await manager.disconnect(websocket, operator_id)
        if fully_offline:
            # Disconnect writes presence unconditionally: going offline must
            # never be skipped by the debounce, and the clock is dropped so a
            # later reconnect starts fresh.
            _last_presence_write.pop(operator_id, None)
            await set_presence(operator_id, False)
            await broadcast_presence(operator, False)
            await presence_mirror_service.mirror_operator_offline(
                operator_id,
                username=operator.username,
                display_name=operator.display_name,
                reason="ws/disconnect",
            )
        try:
            await websocket.close()
        except Exception:  # noqa: BLE001 - already closed
            logger.debug("WS close ignored operator_id=%s", operator_id)


# ============================================================================= direct runner
if __name__ == "__main__":
    import uvicorn

    configure_logging()
    uvicorn.run("app.main:app", host="0.0.0.0", port=8000, reload=False, log_level="info")
