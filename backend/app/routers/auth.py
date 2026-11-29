"""Authentication router (§3.1): login, current operator, logout.

Login is protected by a small in-memory failure limiter (10 failed attempts per
username per 5 minutes -> ``429``). It is intentionally process-local: the CRM
runs a single API process in front of one PostgreSQL/Redis pair, and the limiter
is a brute-force speed bump rather than a distributed quota.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from datetime import datetime, timezone
from typing import Annotated, Any

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.database import get_db
from app.models import Operator
from app.routers._common import operator_out, safe_broadcast
from app.routers._provisioning import ensure_supervisor, sync_supervisor_password
from app.schemas import (
    ChatwootSsoRequest,
    LoginRequest,
    LoginResponse,
    OkOut,
    OperatorOut,
)
from app.security import (
    create_access_token,
    extract_request_token,
    get_current_operator,
    get_token_payload,
    verify_password,
)
from app.services import presence_mirror
from app.session_cookie import clear_session_cookies, set_session_cookies, synthetic_cw_uid

logger = logging.getLogger("app.routers.auth")

router = APIRouter(prefix="/auth", tags=["auth"])

# ---------------------------------------------------------------------------
# Naive in-memory login rate limiter
# ---------------------------------------------------------------------------

#: Failed login attempts are remembered for this window (seconds).
RATE_LIMIT_WINDOW_SECONDS = 300.0
#: A username may fail this many times inside the window before being throttled.
RATE_LIMIT_MAX_FAILURES = 10
#: Hard cap on tracked usernames so memory cannot grow without bound.
RATE_LIMIT_MAX_TRACKED = 8192

INVALID_CREDENTIALS = "Invalid username or password"
#: ``429`` is present in every modern Starlette; the literal keeps older pins working.
TOO_MANY_REQUESTS = getattr(status, "HTTP_429_TOO_MANY_REQUESTS", 429)


class FailedLoginLimiter:
    """Sliding-window failure counter, keyed by an arbitrary string.

    Extracted from the module-level functions below so several independent logins
    (the desk form and the admin form) can share one implementation while keeping
    **separate** budgets: an attack on ``/api/auth/login`` must never throttle the
    administrator out of ``/api/admin/login``. The mechanics are unchanged — a
    ``deque`` of monotonic timestamps per key, pruned lazily on access, with the
    oldest quarter of buckets evicted once ``max_tracked`` is reached.

    Not thread-safe (CPython's GIL makes the individual operations atomic, and the
    API runs one event loop per process); this is a brute-force speed bump, not a
    distributed quota.
    """

    def __init__(
        self,
        *,
        window_seconds: float = RATE_LIMIT_WINDOW_SECONDS,
        max_failures: int = RATE_LIMIT_MAX_FAILURES,
        max_tracked: int = RATE_LIMIT_MAX_TRACKED,
        namespace: str = "",
    ) -> None:
        self.window_seconds = float(window_seconds)
        self.max_failures = int(max_failures)
        self.max_tracked = int(max_tracked)
        #: Prepended to every key so two limiters never share a bucket even if a
        #: caller (or a test) were to reuse the module-level ``_failures`` dict.
        self.namespace = namespace
        self._failures: dict[str, deque[float]] = {}

    # -- internals -------------------------------------------------------
    def _key(self, key: str) -> str:
        return f"{self.namespace}:{key}" if self.namespace else key

    def _prune(self, window: deque[float], now: float) -> None:
        """Drop timestamps that fell out of the sliding window."""
        cutoff = now - self.window_seconds
        while window and window[0] <= cutoff:
            window.popleft()

    # -- public API ------------------------------------------------------
    def is_limited(self, key: str, now: float) -> bool:
        """Return ``True`` when ``key`` exhausted its failure budget."""
        tracked = self._key(key)
        window = self._failures.get(tracked)
        if window is None:
            return False
        self._prune(window, now)
        if not window:
            self._failures.pop(tracked, None)
            return False
        return len(window) >= self.max_failures

    def record_failure(self, key: str, now: float) -> int:
        """Register one failed attempt for ``key``; return the tracked count."""
        tracked = self._key(key)
        window = self._failures.get(tracked)
        if window is None:
            if len(self._failures) >= self.max_tracked:
                # Evict the oldest buckets; they are the least likely to be attacked.
                for stale_key in list(self._failures)[: self.max_tracked // 4]:
                    self._failures.pop(stale_key, None)
            window = deque()
            self._failures[tracked] = window
        self._prune(window, now)
        window.append(now)
        return len(window)

    def clear(self, key: str) -> None:
        """Reset the failure bucket (after a successful login)."""
        self._failures.pop(self._key(key), None)

    def retry_after(self, key: str, now: float) -> int:
        """Seconds until the oldest recorded failure leaves the window."""
        window = self._failures.get(self._key(key))
        if not window:
            return int(self.window_seconds)
        return max(1, int(round(window[0] + self.window_seconds - now)))

    def failure_count(self, key: str) -> int:
        """Number of currently tracked failures for ``key``."""
        window = self._failures.get(self._key(key))
        return len(window) if window else 0


#: The desk-login limiter (``POST /api/auth/login``).
_limiter = FailedLoginLimiter()
#: Backwards-compatible alias: the raw bucket store used by the module functions.
_failures: dict[str, deque[float]] = _limiter._failures


def _prune(window: deque[float], now: float) -> None:
    """Drop timestamps that fell out of the sliding window."""
    _limiter._prune(window, now)


def _is_rate_limited(key: str, now: float) -> bool:
    """Return ``True`` when ``key`` exhausted its failure budget."""
    return _limiter.is_limited(key, now)


def _record_failure(key: str, now: float) -> None:
    """Register one failed attempt for ``key``."""
    _limiter.record_failure(key, now)


def _clear_failures(key: str) -> None:
    """Reset the failure bucket after a successful login."""
    _limiter.clear(key)


def _retry_after_seconds(key: str, now: float) -> int:
    """Seconds until the oldest recorded failure leaves the window."""
    return _limiter.retry_after(key, now)


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.post(
    "/login",
    response_model=LoginResponse,
    status_code=status.HTTP_200_OK,
    summary="Exchange credentials for a JWT access token",
    responses={
        401: {"description": "Invalid username or password"},
        429: {"description": "Too many failed login attempts"},
    },
)
async def login(
    payload: LoginRequest,
    db: Annotated[AsyncSession, Depends(get_db)],
    # ``Request`` (not ``Request | None``): FastAPI only short-circuits the exact
    # type, and the ``= None`` default keeps direct unit-test calls working.
    request: Request = None,  # type: ignore[assignment]
    # Keep ``response`` AFTER ``request`` so direct calls such as
    # ``login(payload, db, fake_request)`` stay host-aware. FastAPI still injects
    # the real Response object on HTTP requests, while unit tests/internal callers
    # may omit it entirely.
    response: Response = None,  # type: ignore[assignment]
) -> LoginResponse:
    """Authenticate an operator and return a bearer token plus its profile."""
    username = (payload.username or "").strip()
    password = payload.password or ""
    # DoS guard (H9): bucket by real client IP (ProxyHeaders) **and** username so
    # one attacker cannot exhaust another operator's budget, and nginx's bridge IP
    # cannot collapse every client into a single global bucket.
    host = _client_ip(request) if request is not None else "unknown"
    rate_key = f"{host}:{username.casefold()}" if host and host != "unknown" else username.casefold()
    now = time.monotonic()

    if _is_rate_limited(rate_key, now):
        retry_after = _retry_after_seconds(rate_key, now)
        logger.warning("login throttled for %r (%ss remaining)", username, retry_after)
        raise HTTPException(
            status_code=TOO_MANY_REQUESTS,
            detail=f"Too many failed login attempts. Try again in {retry_after} seconds.",
            headers={"Retry-After": str(retry_after)},
        )

    operator = await _resolve_operator(db, username)
    if operator is None or not _verify(password, operator.password_hash):
        _record_failure(rate_key, now)
        logger.info("failed login for %r (attempt %s)", username, len(_failures.get(rate_key, ())))
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=INVALID_CREDENTIALS)

    if operator.username == str(getattr(settings, "backend_supervisor_username", "") or "").strip():
        await sync_supervisor_password(db, operator)

    operator.last_seen_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(operator)
    _clear_failures(rate_key)

    expires_in = int(getattr(settings, "backend_access_token_expire_minutes", 720) or 720) * 60
    token = create_access_token(
        operator.id,
        username=operator.username,
        role=str(getattr(operator.role, "value", operator.role)),
        cw_uid=synthetic_cw_uid(operator.username),
    )
    if response is not None:
        set_session_cookies(response, token, max_age=expires_in)

    await safe_broadcast("OPERATOR_PRESENCE", _presence_data(operator))
    logger.info("operator %r logged in (id=%s)", operator.username, operator.id)

    return LoginResponse.model_validate(
        {
            "access_token": token,
            "token_type": "bearer",
            "expires_in": expires_in,
            "operator": operator_out(operator),
        }
    )


@router.get(
    "/me",
    response_model=OperatorOut,
    status_code=status.HTTP_200_OK,
    summary="Return the authenticated operator profile",
)
async def read_me(
    operator: Annotated[Operator, Depends(get_current_operator)],
) -> OperatorOut:
    """Return the calling operator as ``OperatorOut``."""
    return operator_out(operator)


_logout_bearer = HTTPBearer(auto_error=False)


@router.post(
    "/logout",
    response_model=OkOut,
    status_code=status.HTTP_200_OK,
    summary="Discard the current session",
)
async def logout(
    request: Request,
    response: Response,
    db: Annotated[AsyncSession, Depends(get_db)],
    credentials: HTTPAuthorizationCredentials | None = Depends(_logout_bearer),
) -> OkOut:
    """Always clear session cookies; presence cleanup when the token still resolves."""
    clear_session_cookies(response)
    if extract_request_token(request, credentials) is None:
        return OkOut.model_validate({"ok": True})

    try:
        payload = await get_token_payload(request, credentials)
        operator = await get_current_operator(request, payload, db)
    except HTTPException:
        # Foreign / expired / deactivated — cookies already cleared above.
        return OkOut.model_validate({"ok": True})

    sockets_left = _connection_count(operator.id)
    operator.is_online_ws = sockets_left > 0
    operator.updated_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(operator)

    await safe_broadcast("OPERATOR_PRESENCE", _presence_data(operator))
    logger.info(
        "operator %r logged out (%s socket(s) still open)", operator.username, sockets_left
    )
    if sockets_left == 0:
        # Ecosystem E2: no socket remains → the last offline transition (deferred
        # inside the service by the 60 s grace; never raises).
        await presence_mirror.mirror_operator_offline(
            operator.id,
            username=operator.username,
            display_name=operator.display_name,
            reason="ws/logout",
        )
    return OkOut.model_validate({"ok": True})


# ---------------------------------------------------------------------------
# Internals
# ---------------------------------------------------------------------------


async def _resolve_operator(db: AsyncSession, username: str) -> Operator | None:
    """Load the operator row, provisioning the supervisor on a virgin database."""
    if not username:
        return None
    operator = (await db.execute(select(Operator).where(Operator.username == username))).scalar_one_or_none()
    if operator is not None:
        return operator

    supervisor = str(getattr(settings, "backend_supervisor_username", "") or "").strip()
    if username == supervisor:
        # Fresh database (``seed.py`` not run yet): create the configured supervisor.
        created = await ensure_supervisor(db)
        if created is not None and created.username == username:
            return created
    logger.info("login attempt for unknown username %r", username)
    return None


def _verify(password: str, stored_hash: str | None) -> bool:
    """Timing-safe password check that never raises."""
    if not stored_hash:
        return False
    try:
        return bool(verify_password(password, stored_hash))
    except Exception as exc:  # noqa: BLE001 - unreadable hashes are simply invalid
        logger.warning("password hash verification failed: %s", exc)
        return False


def _connection_count(operator_id: int) -> int:
    """Live WebSocket sockets held by ``operator_id`` (``0`` when unavailable)."""
    try:
        from app.ws_manager import manager

        return int(manager.operator_connection_count(operator_id))
    except Exception as exc:  # noqa: BLE001 - presence is cosmetic here
        logger.debug("operator_connection_count unavailable: %s", exc)
        return 0


def _presence_data(operator: Operator) -> dict[str, object]:
    """Build the ``OPERATOR_PRESENCE`` payload (§4)."""
    return {
        "operator_id": int(operator.id),
        "is_online_ws": bool(operator.is_online_ws),
        "shift_status": str(getattr(operator.shift_status, "value", operator.shift_status)),
    }


# ---------------------------------------------------------------------------
# Chatwoot SSO (SG-2): exchange a Chatwoot API token triple for a CRM JWT
# ---------------------------------------------------------------------------
#
# Single-sign-on for the embedded CRM iframe. The frontend signs in to Chatwoot once,
# keeps the five ``devise_token_auth`` values that ``POST /users/sign_in`` returns in its
# **response headers**, and posts them here. In exchange it receives a CRM bearer token,
# so the CRM never shows a second login form.
#
# Why headers and not the session cookie: Chatwoot's API v1 is a devise_token_auth
# (token-based) API. Verified live via CDP — ``PUT /api/v1/profile`` answers 200 only
# when the ``access-token`` / ``client`` / ``expiry`` / ``token-type`` / ``uid`` headers
# are present, and answers 401 for a cookie-only request. The ``_chatwoot_session``
# cookie authenticates the *Rails HTML app*, not the JSON API.
#
# One-way by construction: this endpoint only *reads* the caller's Chatwoot identity to
# map it onto a CRM operator. It never writes to Chatwoot, never touches
# conversations/labels/status, and has nothing to do with the telemetry bridge in
# ``app.services.chatwoot_bridge``.

#: Identity verification endpoint. This is the same call the Chatwoot web client makes
#: to render "current user"; a ``200`` therefore proves the token triple is a live,
#: logged-in Chatwoot session — no extra permission or platform API token is needed.
CHATWOOT_PROFILE_PATH = "/api/v1/profile"

#: Rate limiting is per client IP and independent of the desk/admin budgets: a burst
#: against SSO must not throttle the normal login form (and vice versa).
SSO_RATE_LIMIT_WINDOW_SECONDS = 300.0
SSO_RATE_LIMIT_MAX_FAILURES = 10

SSO_SESSION_INVALID = "Chatwoot session invalid"
SSO_UNMAPPED = "This Chatwoot user is not mapped to a CRM operator."
SSO_INACTIVE = "This operator is deactivated."

#: The SSO limiter (``POST /api/auth/chatwoot-sso``), separate namespace on purpose.
_sso_limiter = FailedLoginLimiter(
    window_seconds=SSO_RATE_LIMIT_WINDOW_SECONDS,
    max_failures=SSO_RATE_LIMIT_MAX_FAILURES,
    namespace="chatwoot-sso",
)


def _client_ip(request: Request | None) -> str:
    """Real client IP after ``ProxyHeadersMiddleware`` (nginx ``X-Real-IP`` / ``X-Forwarded-For``).

    The API is reached only through the hub gateway, which overwrites those headers.
    ``request.client.host`` is therefore the operator IP once proxy headers are trusted.
    Never falls back to parsing raw forwarded headers here — that would let a client
    spoof the rate-limit key when the middleware is absent.
    """
    try:
        client = getattr(request, "client", None)
        host = getattr(client, "host", None)
        if host:
            return str(host)
    except Exception:  # noqa: BLE001 - a missing client must not break the endpoint
        pass
    return "unknown"


def _sso_client_ip(request: Request) -> str:
    """Best-effort client IP for the limiter key (never raises, never logs the value)."""
    return _client_ip(request)


def _sso_rate_key(request: Request, payload: ChatwootSsoRequest) -> str:
    """Per-IP **and** per-identity bucket so one account cannot DoS another (H9)."""
    identity = str(getattr(payload, "uid", "") or "").strip().casefold() or "anonymous"
    return f"{_client_ip(request)}:{identity}"


def _sso_chatwoot_headers(payload: ChatwootSsoRequest) -> dict[str, str]:
    """Build the five ``devise_token_auth`` headers Chatwoot's API v1 expects.

    The names are lower-case and hyphenated exactly as Chatwoot emits them; HTTP header
    names are case-insensitive, so the frontend may forward them verbatim from the
    ``POST /users/sign_in`` response.
    """
    return {
        "access-token": payload.access_token,
        "client": payload.client,
        "expiry": str(payload.expiry),
        "token-type": payload.token_type,
        "uid": payload.uid,
    }


async def _fetch_chatwoot_profile(payload: ChatwootSsoRequest) -> dict[str, Any] | None:
    """Verify the Chatwoot token triple and return the current user, or ``None``.

    Mirrors the Chatwoot web client: ``PUT /api/v1/profile`` with the five auth headers,
    ``Accept``/``Content-Type: application/json`` and an empty JSON object body.

    ``None`` means "Chatwoot refused this session" — 401/403/410, any other >=400, or a
    non-JSON body. A transport failure also returns ``None``: an unreachable Chatwoot
    must degrade to a clean ``401``, never a 500 that leaks internals into the iframe.

    ``httpx`` here is the *async* client already in ``requirements.txt`` (no new
    dependency), so no ``asyncio.to_thread`` wrapper is needed. Neither the token values
    nor the profile payload are ever logged — only status codes.
    """
    base_url = str(getattr(settings, "chatwoot_base_url", "") or "").strip().rstrip("/")
    if not base_url:
        logger.warning("chatwoot-sso: CHATWOOT_BASE_URL is not configured")
        return None

    try:
        timeout = float(getattr(settings, "chatwoot_api_timeout_seconds", 5.0) or 5.0)
    except (TypeError, ValueError):
        timeout = 5.0

    url = f"{base_url}{CHATWOOT_PROFILE_PATH}"
    headers = {
        **_sso_chatwoot_headers(payload),
        "Accept": "application/json",
        "Content-Type": "application/json",
    }

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(max(0.5, timeout))) as client:
            # Body mirrors what the Chatwoot web client sends on its startup probe
            # (captured live via CDP): the controller does params.require(:profile)
            # and answers 422 to a bare "{}".
            response = await client.put(url, headers=headers, content=b'{"profile":{"ui_settings":{}}}')
    except asyncio.CancelledError:
        raise
    except httpx.HTTPError as exc:
        # Transport-level failure: indistinguishable from "no session" for the caller.
        logger.warning("chatwoot-sso: profile probe failed (%s)", type(exc).__name__)
        return None
    except Exception as exc:  # noqa: BLE001 - SSO must never 500 on an odd client error
        logger.exception("chatwoot-sso: profile probe crashed (%s)", type(exc).__name__)
        return None

    status_code = int(response.status_code)
    if status_code in (401, 403, 410):
        # 410 Gone is what devise_token_auth returns for an expired token, so it is
        # reported exactly like a rejected one rather than as a server fault.
        logger.info("chatwoot-sso: Chatwoot rejected the token (%d)", status_code)
        return None
    if status_code >= 400:
        logger.warning("chatwoot-sso: profile probe returned %d", status_code)
        return None

    try:
        body = response.json()
    except Exception as exc:  # noqa: BLE001 - a non-JSON 200 is not a usable identity
        logger.warning("chatwoot-sso: profile response is not JSON (%s)", type(exc).__name__)
        return None
    if not isinstance(body, dict):
        logger.warning("chatwoot-sso: profile response is not a JSON object")
        return None
    return body


#: Contract I5 / bridge agent domain. SSO maps the **full** address
#: ``{username}@{SSO_EMAIL_DOMAIN}`` onto ``operators.username`` — never the
#: local-part alone (audit C5: ``alice@evil.com`` must not become operator ``alice``).
SSO_EMAIL_DOMAIN = "tgdesk.local"


def _sso_username_from_full_email(email: str) -> str | None:
    """Return the CRM username only when ``email`` is exactly ``{user}@{SSO_EMAIL_DOMAIN}``.

    Rejects missing ``@``, empty local-part, and any foreign domain. Matching is
    case-insensitive on both sides.
    """
    text = str(email or "").strip()
    if not text or "@" not in text:
        return None
    local, _, domain = text.partition("@")
    local = local.strip().casefold()
    domain = domain.strip().casefold()
    if not local or domain != SSO_EMAIL_DOMAIN:
        return None
    # Defence in depth: reconstructed full address must equal the profile email.
    if f"{local}@{SSO_EMAIL_DOMAIN}" != text.casefold():
        return None
    return local


def _sso_local_part(email: str) -> str:
    """Deprecated helper kept for callers/tests that still import the name.

    Prefer :func:`_sso_username_from_full_email`. Returns ``""`` for foreign domains
    so accidental local-part-only use cannot escalate.
    """
    return _sso_username_from_full_email(email) or ""


async def _sso_operator(db: AsyncSession, email: str) -> Operator | None:
    """Find the CRM operator mapped to the Chatwoot profile **full** e-mail (C5)."""
    username = _sso_username_from_full_email(email)
    if not username:
        return None
    stmt = select(Operator).where(func.lower(Operator.username) == username)
    return (await db.execute(stmt)).scalar_one_or_none()


@router.post(
    "/chatwoot-sso",
    response_model=LoginResponse,
    status_code=status.HTTP_200_OK,
    summary="Exchange Chatwoot API token headers for a CRM operator token",
    responses={
        401: {"description": SSO_SESSION_INVALID},
        403: {"description": SSO_INACTIVE},
        404: {"description": SSO_UNMAPPED},
        422: {"description": "Incomplete or malformed token payload"},
        429: {"description": "Too many failed SSO attempts"},
    },
)
async def chatwoot_sso(
    payload: ChatwootSsoRequest,
    request: Request,
    db: Annotated[AsyncSession, Depends(get_db)],
    # Same compatibility rule as ``login()``: keep ``request`` positional before
    # the optional Response so direct/unit calls cannot accidentally pass a
    # Request into the cookie slot.
    response: Response = None,  # type: ignore[assignment]
) -> LoginResponse:
    """Verify a Chatwoot token triple and mint a CRM operator access token.

    Flow (SG-2): validate the five ``devise_token_auth`` values posted by the frontend,
    confirm them against Chatwoot's ``PUT /api/v1/profile``, cross-check the profile
    e-mail against the claimed ``uid``, map the **full** e-mail
    (``{username}@tgdesk.local``) onto ``operators``, and issue the same token shape as
    ``POST /api/auth/login`` so the frontend needs no second code path.

    The endpoint never writes to Chatwoot. Token values and the issued JWT are never
    logged.
    """
    if not getattr(settings, "chatwoot_sso_enabled", True):
        # Switched off: answer exactly like a route that was never deployed, so a stale
        # frontend build fails obviously instead of half-working.
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")

    rate_key = _sso_rate_key(request, payload)
    now = time.monotonic()
    if _sso_limiter.is_limited(rate_key, now):
        retry_after = _sso_limiter.retry_after(rate_key, now)
        logger.warning("chatwoot-sso throttled (%ss remaining)", retry_after)
        raise HTTPException(
            status_code=TOO_MANY_REQUESTS,
            detail=f"Too many failed SSO attempts. Try again in {retry_after} seconds.",
            headers={"Retry-After": str(retry_after)},
        )

    profile = await _fetch_chatwoot_profile(payload)
    if profile is None:
        _sso_limiter.record_failure(rate_key, now)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=SSO_SESSION_INVALID)

    email = str(profile.get("email") or "").strip()
    if not email:
        _sso_limiter.record_failure(rate_key, now)
        logger.info("chatwoot-sso: Chatwoot profile carried no e-mail")
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=SSO_SESSION_INVALID)

    # Cross-check: the token was issued for ``uid``, so a profile answering for a
    # different account means the triple is inconsistent (stale/forged/mixed up).
    claimed_uid = str(payload.uid or "").strip()
    if claimed_uid and email.casefold() != claimed_uid.casefold():
        _sso_limiter.record_failure(rate_key, now)
        # Neither value is logged: both are third-party identities.
        logger.warning("chatwoot-sso: profile e-mail does not match the claimed uid")
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=SSO_SESSION_INVALID)

    # C5: map by the full e-mail (``user@tgdesk.local``), never the local-part alone.
    operator = await _sso_operator(db, email)
    if operator is None:
        _sso_limiter.record_failure(rate_key, now)
        # The e-mail is not logged: it would carry personal data for every unmapped
        # visitor, and the response already tells the caller what happened.
        logger.info("chatwoot-sso: Chatwoot user is not mapped to a CRM operator")
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=SSO_UNMAPPED)

    if not bool(operator.is_active):
        _sso_limiter.record_failure(rate_key, now)
        logger.info("chatwoot-sso: operator %r is deactivated", operator.username)
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=SSO_INACTIVE)

    operator.last_seen_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(operator)
    _sso_limiter.clear(rate_key)

    expires_in = int(getattr(settings, "backend_access_token_expire_minutes", 720) or 720) * 60
    # E2: bind the JWT to the Chatwoot uid that minted it (email == uid).
    bound_uid = (claimed_uid or email).strip().lower()
    token = create_access_token(
        operator.id,
        username=operator.username,
        role=str(getattr(operator.role, "value", operator.role)),
        cw_uid=bound_uid,
    )
    if response is not None:
        set_session_cookies(response, token, max_age=expires_in)

    await safe_broadcast("OPERATOR_PRESENCE", _presence_data(operator))
    logger.info("operator %r signed in via Chatwoot SSO (id=%s)", operator.username, operator.id)

    return LoginResponse.model_validate(
        {
            "access_token": token,
            "token_type": "bearer",
            "expires_in": expires_in,
            "operator": operator_out(operator),
        }
    )
