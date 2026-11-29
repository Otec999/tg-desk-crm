"""Tests for the Chatwoot SSO endpoint (SG-2) — ``POST /api/auth/chatwoot-sso``.

Runs the real FastAPI app through ``httpx.ASGITransport`` with a **stubbed database** and
a **mocked Chatwoot**: no PostgreSQL, no Redis, no network. ``asyncio_mode = "auto"`` in
``pyproject.toml``, so async tests need no decorator.

The mechanism under test is Chatwoot's ``devise_token_auth`` transport: the five headers
``access-token`` / ``client`` / ``expiry`` / ``token-type`` / ``uid`` — **not** the
``_chatwoot_session`` cookie, which only authenticates Chatwoot's Rails HTML app.
"""

from __future__ import annotations

import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")
pytest.importorskip("sqlalchemy")
pytest.importorskip("pydantic_settings")

_BACKEND = Path(__file__).resolve().parents[1]
if str(_BACKEND) not in sys.path:
    sys.path.insert(0, str(_BACKEND))

import httpx  # noqa: E402
from fastapi import FastAPI  # noqa: E402

from app.config import settings  # noqa: E402
from app.database import get_db  # noqa: E402
from app.models import Operator  # noqa: E402
from app.routers import auth as auth_router  # noqa: E402

SSO_URL = "/api/auth/chatwoot-sso"

#: A well-formed token payload, mirroring what ``POST /users/sign_in`` hands the browser.
VALID_BODY: dict[str, Any] = {
    "access_token": "TokEnValue1234567890ab",
    "client": "ClientIdValue12345678ab",
    "expiry": "1799999999",
    "token_type": "Bearer",
    "uid": "op1@tgdesk.local",
}


# --------------------------------------------------------------------------- fakes
def _make_operator(
    *,
    id: int = 7,
    username: str = "op1",
    display_name: str = "Operator One",
    role: str = "operator",
    is_active: bool = True,
) -> Operator:
    """Build a **real** ``Operator`` ORM instance that is never added to a session.

    Using the genuine model (rather than a duck-typed stand-in) keeps the test honest:
    ``operator_out`` validates ``isinstance(obj, Operator)``, and the response schema
    reads the real columns, so anything that makes this pass would also pass with a row
    loaded from PostgreSQL.
    """
    operator = Operator(
        id=id,
        username=username,
        display_name=display_name,
        role=role,
        is_active=is_active,
        shift_status="offline",
        is_online_ws=False,
        last_seen_at=None,
        sla_target_seconds=300,
        created_at=datetime(2024, 1, 1, tzinfo=UTC),
    )
    # ``password_hash`` is NOT NULL in the schema; set it directly so no hashing (and no
    # bcrypt cost) is paid by the test.
    operator.password_hash = "x" * 60
    return operator


class FakeResult:
    """``Result`` stand-in exposing just ``scalar_one_or_none``."""

    def __init__(self, value: Any) -> None:
        self._value = value

    def scalar_one_or_none(self) -> Any:
        return self._value


class FakeSession:
    """``AsyncSession`` stand-in: the SSO path only executes one SELECT and a commit."""

    def __init__(self, operator: Operator | None) -> None:
        self._operator = operator
        self.statements: list[str] = []
        self.commits = 0

    async def execute(self, statement: Any, *args: Any, **kwargs: Any) -> FakeResult:
        try:
            self.statements.append(
                str(statement.compile(compile_kwargs={"literal_binds": True}))
            )
        except Exception:  # noqa: BLE001 - literal rendering is best-effort in tests
            self.statements.append(str(statement))
        return FakeResult(self._operator)

    async def commit(self) -> None:
        self.commits += 1

    async def refresh(self, instance: Any, *args: Any, **kwargs: Any) -> None:
        return None

    async def close(self) -> None:
        return None

    async def rollback(self) -> None:
        return None


class FakeChatwoot:
    """Scripted Chatwoot profile endpoint: records requests, answers from a table."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, str, dict[str, str], bytes]] = []
        self.status = 200
        self.body: Any = {
            "id": 1,
            "email": "op1@tgdesk.local",
            "name": "Operator One",
            "role": "agent",
        }
        self.raise_transport = False

    def handler(self, request: httpx.Request) -> httpx.Response:
        headers = {k.lower(): v for k, v in request.headers.items()}
        self.requests.append((request.method, request.url.path, headers, request.content))
        if self.raise_transport:
            raise httpx.ConnectError("chatwoot is down")
        return httpx.Response(self.status, json=self.body)


@pytest.fixture
def chatwoot(monkeypatch: pytest.MonkeyPatch) -> FakeChatwoot:
    """Point the router's Chatwoot probe at a mocked transport.

    ``_fetch_chatwoot_profile`` calls ``httpx.AsyncClient`` through the module-level
    ``httpx`` name in ``app.routers.auth``. The patch therefore replaces **only that
    module's** ``httpx`` reference with a shim whose ``AsyncClient`` returns a
    MockTransport-backed client — the real ``httpx`` module used by the test itself
    (``ASGITransport``) stays untouched. Patching the real ``httpx.AsyncClient`` instead
    would hijack the test's own ASGI client.
    """
    server = FakeChatwoot()
    real_client = httpx.AsyncClient

    class _Shim:
        """Stand-in for the ``httpx`` module inside the auth router."""

        Timeout = httpx.Timeout
        HTTPError = httpx.HTTPError

        @staticmethod
        def AsyncClient(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
            return real_client(
                transport=httpx.MockTransport(server.handler),
                base_url="http://chatwoot.test",
            )

    monkeypatch.setattr(auth_router, "httpx", _Shim)
    monkeypatch.setattr(settings, "chatwoot_base_url", "http://chatwoot.test", raising=False)
    monkeypatch.setattr(settings, "chatwoot_api_timeout_seconds", 5.0, raising=False)
    monkeypatch.setattr(settings, "chatwoot_sso_enabled", True, raising=False)
    return server


@pytest.fixture(autouse=True)
def _reset_limiter() -> None:
    """Each test starts with an empty SSO failure budget (process-global by design)."""
    auth_router._sso_limiter._failures.clear()


def build_app(operator: Operator | None) -> tuple[FastAPI, FakeSession]:
    """Mount only the auth router on a bare app with a stubbed DB dependency."""
    session = FakeSession(operator)
    app = FastAPI()
    app.include_router(auth_router.router, prefix="/api")
    app.dependency_overrides[get_db] = lambda: session
    return app, session


async def call_sso(
    app: FastAPI,
    *,
    body: Any = None,
    client_ip: str = "10.0.0.9",
) -> httpx.Response:
    """Issue the SSO request through the ASGI transport (no sockets are opened)."""
    transport = httpx.ASGITransport(app=app, client=(client_ip, 12345))
    async with httpx.AsyncClient(transport=transport, base_url="http://crm.test") as client:
        if body is None:
            return await client.post(SSO_URL, json=VALID_BODY)
        if body is ...:
            return await client.post(SSO_URL)
        return await client.post(SSO_URL, json=body)


# --------------------------------------------------------------------------- 200 mapping
async def test_sso_maps_chatwoot_user_to_operator(chatwoot: FakeChatwoot) -> None:
    """A valid token triple returns the standard login payload (SG-2 happy path)."""
    operator = _make_operator(id=7, username="op1", display_name="Operator One")
    app, session = build_app(operator)

    response = await call_sso(app)

    assert response.status_code == 200, response.text
    payload = response.json()
    assert set(payload) == {"access_token", "token_type", "expires_in", "operator"}
    assert payload["token_type"] == "bearer"
    assert payload["access_token"]
    assert payload["expires_in"] == settings.backend_access_token_expire_minutes * 60
    assert payload["operator"]["id"] == 7
    assert payload["operator"]["username"] == "op1"

    # The token must be a usable CRM operator bearer token.
    from app.security import decode_access_token

    claims = decode_access_token(payload["access_token"])
    assert claims.id == 7
    assert claims.username == "op1"
    assert claims.scope == "operator"
    assert claims.cw_uid == VALID_BODY["uid"].casefold()
    # HttpOnly session cookie must accompany the JSON token (desk JWT not JS-only).
    cookie_headers = getattr(response.headers, "get_list", None)
    set_cookies = (
        cookie_headers("set-cookie")
        if callable(cookie_headers)
        else [response.headers.get("set-cookie") or ""]
    )
    joined = "\n".join(set_cookies)
    assert "tgdesk_session=" in joined
    assert "tgdesk_auth=" in joined

    # Chatwoot was probed exactly once, with the devise_token_auth headers — no cookie.
    assert len(chatwoot.requests) == 1
    method, path, headers, body = chatwoot.requests[0]
    assert method == "PUT"
    assert path == "/api/v1/profile"
    assert headers.get("access-token") == VALID_BODY["access_token"]
    assert headers.get("client") == VALID_BODY["client"]
    assert headers.get("expiry") == VALID_BODY["expiry"]
    assert headers.get("token-type") == "Bearer"
    assert headers.get("uid") == VALID_BODY["uid"]
    assert headers.get("accept") == "application/json"
    assert headers.get("content-type") == "application/json"
    assert "cookie" not in headers, "the cookie transport is dead; no Cookie may be sent"
    assert body == b'{"profile":{"ui_settings":{}}}'

    # The operator's presence was touched and the limiter cleared.
    assert session.commits == 1
    assert operator.last_seen_at is not None
    assert auth_router._sso_limiter.failure_count("10.0.0.9:op1@tgdesk.local") == 0


async def test_sso_mapping_is_case_insensitive(chatwoot: FakeChatwoot) -> None:
    """The full e-mail is matched case-insensitively against ``username@tgdesk.local``."""
    chatwoot.body = {"id": 1, "email": "OP1@TgDesk.Local", "name": "Operator One"}
    app, session = build_app(_make_operator(username="op1"))

    response = await call_sso(app)

    assert response.status_code == 200, response.text
    assert session.statements and "op1" in session.statements[0].casefold()


async def test_sso_rejects_foreign_email_domain(chatwoot: FakeChatwoot) -> None:
    """C5: matching local-part on an attacker domain must NOT map to a CRM operator."""
    chatwoot.body = {"id": 1, "email": "op1@evil.example", "name": "Operator One"}
    body = {**VALID_BODY, "uid": "op1@evil.example"}
    app, _session = build_app(_make_operator(username="op1"))

    response = await call_sso(app, body=body)

    assert response.status_code == 404, response.text
    assert response.json()["detail"] == auth_router.SSO_UNMAPPED


async def test_sso_accepts_integer_expiry(chatwoot: FakeChatwoot) -> None:
    """``expiry`` may arrive as a JSON number; it is echoed back as a string header."""
    body = {**VALID_BODY, "expiry": 1799999999}
    app, _session = build_app(_make_operator())

    response = await call_sso(app, body=body)

    assert response.status_code == 200, response.text
    assert chatwoot.requests[0][2].get("expiry") == "1799999999"


async def test_sso_ignores_unknown_extra_fields(chatwoot: FakeChatwoot) -> None:
    """Extra keys beyond the documented five are ignored, not rejected."""
    body = {**VALID_BODY, "extra": "ignored", "another": 42}
    app, _session = build_app(_make_operator())

    response = await call_sso(app, body=body)

    assert response.status_code == 200, response.text


# --------------------------------------------------------------------------- 404 unmapped
async def test_sso_unmapped_chatwoot_user_is_404(chatwoot: FakeChatwoot) -> None:
    """A real Chatwoot user with no CRM operator row is a clear 404, not a 401."""
    app, _session = build_app(None)

    response = await call_sso(app)

    assert response.status_code == 404
    assert response.json()["detail"] == "This Chatwoot user is not mapped to a CRM operator."


# --------------------------------------------------------------------------- 401 rejected
@pytest.mark.parametrize("status_code", [401, 403, 410])
async def test_sso_rejected_token_is_401(chatwoot: FakeChatwoot, status_code: int) -> None:
    """Chatwoot refusing the token yields 401 (410 Gone included: expired token)."""
    chatwoot.status = status_code
    chatwoot.body = {"errors": ["Invalid login credentials"]}
    app, _session = build_app(_make_operator())

    response = await call_sso(app)

    assert response.status_code == 401
    assert response.json()["detail"] == "Chatwoot session invalid"


async def test_sso_uid_mismatch_is_401(chatwoot: FakeChatwoot) -> None:
    """A profile answering for a different account than the claimed ``uid`` is refused."""
    chatwoot.body = {"id": 2, "email": "someone.else@tgdesk.local", "name": "Someone Else"}
    app, _session = build_app(_make_operator())

    response = await call_sso(app)

    assert response.status_code == 401
    assert response.json()["detail"] == "Chatwoot session invalid"


async def test_sso_uid_mismatch_ignores_case(chatwoot: FakeChatwoot) -> None:
    """The uid/email cross-check is case-insensitive, so casing alone is not a mismatch."""
    chatwoot.body = {"id": 1, "email": "OP1@TGDESK.LOCAL", "name": "Operator One"}
    app, _session = build_app(_make_operator(username="op1"))

    response = await call_sso(app)

    assert response.status_code == 200, response.text


async def test_sso_profile_without_email_is_401(chatwoot: FakeChatwoot) -> None:
    """A profile with no e-mail carries no identity to map, so it is refused."""
    chatwoot.body = {"id": 1, "name": "No Email"}
    app, _session = build_app(_make_operator())

    response = await call_sso(app)

    assert response.status_code == 401
    assert response.json()["detail"] == "Chatwoot session invalid"


async def test_sso_chatwoot_unreachable_is_401_not_500(chatwoot: FakeChatwoot) -> None:
    """A dead Chatwoot degrades to 401; it must never surface as a 500."""
    chatwoot.raise_transport = True
    app, _session = build_app(_make_operator())

    response = await call_sso(app)

    assert response.status_code == 401
    assert response.json()["detail"] == "Chatwoot session invalid"


# --------------------------------------------------------------------------- 422 incomplete
@pytest.mark.parametrize(
    "body",
    [
        {},
        {"access_token": "x"},
        {"access_token": "x", "client": "y", "token_type": "Bearer", "uid": "op1@tgdesk.local"},
        {"access_token": "", "client": "y", "expiry": "1", "token_type": "Bearer", "uid": "u"},
        {**VALID_BODY, "uid": ""},
        {**VALID_BODY, "access_token": "   "},
    ],
)
async def test_sso_incomplete_body_is_422(chatwoot: FakeChatwoot, body: dict[str, Any]) -> None:
    """A missing or blank field is a FastAPI field-validation 422, with no outbound call."""
    app, _session = build_app(_make_operator())

    response = await call_sso(app, body=body)

    assert response.status_code == 422, response.text
    assert chatwoot.requests == [], "an invalid body must never reach Chatwoot"


async def test_sso_no_body_at_all_is_422(chatwoot: FakeChatwoot) -> None:
    """Sending no JSON body at all is also a 422."""
    app, _session = build_app(_make_operator())

    response = await call_sso(app, body=...)

    assert response.status_code == 422
    assert chatwoot.requests == []


# --------------------------------------------------------------------------- 403 inactive
async def test_sso_inactive_operator_is_403(chatwoot: FakeChatwoot) -> None:
    """A mapped operator with ``is_active = False`` is refused with 403."""
    app, session = build_app(_make_operator(is_active=False))

    response = await call_sso(app)

    assert response.status_code == 403
    assert response.json()["detail"] == "This operator is deactivated."
    assert session.commits == 0, "a deactivated operator must not be written to"


# --------------------------------------------------------------------------- kill switch
async def test_sso_disabled_returns_404(
    chatwoot: FakeChatwoot, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The kill-switch makes the endpoint look undeployed, before any validation."""
    monkeypatch.setattr(settings, "chatwoot_sso_enabled", False, raising=False)
    app, _session = build_app(_make_operator())

    response = await call_sso(app)

    assert response.status_code == 404
    assert chatwoot.requests == []


# --------------------------------------------------------------------------- rate limit
async def test_sso_rate_limiter_is_separate_from_login(chatwoot: FakeChatwoot) -> None:
    """The SSO budget is its own namespace and does not touch the desk-login limiter."""
    chatwoot.status = 401
    app, _session = build_app(_make_operator())

    for _ in range(auth_router.SSO_RATE_LIMIT_MAX_FAILURES):
        assert (await call_sso(app)).status_code == 401

    throttled = await call_sso(app)
    assert throttled.status_code == 429
    assert "Retry-After" in throttled.headers

    assert auth_router._limiter.failure_count("10.0.0.9") == 0
    sso_key = "10.0.0.9:op1@tgdesk.local"
    assert auth_router._sso_limiter.failure_count(sso_key) == (
        auth_router.SSO_RATE_LIMIT_MAX_FAILURES
    )


# --------------------------------------------------------------------------- no leakage
async def test_sso_never_logs_token_values_or_jwt(
    chatwoot: FakeChatwoot, caplog: pytest.LogCaptureFixture
) -> None:
    """No token value, uid or the issued JWT may appear in the logs."""
    app, _session = build_app(_make_operator())

    with caplog.at_level("DEBUG"):
        response = await call_sso(app)

    assert response.status_code == 200
    jwt_value = response.json()["access_token"]
    forbidden = (
        VALID_BODY["access_token"],
        VALID_BODY["client"],
        VALID_BODY["uid"],
        jwt_value,
    )
    for record in caplog.records:
        message = record.getMessage()
        for secret in forbidden:
            assert secret not in message, f"secret leaked into logs: {secret!r}"


async def test_sso_error_detail_never_echoes_credentials(chatwoot: FakeChatwoot) -> None:
    """Error responses carry a fixed message, never the submitted token values."""
    chatwoot.status = 401
    app, _session = build_app(_make_operator())

    response = await call_sso(app)

    assert response.status_code == 401
    text = response.text
    assert VALID_BODY["access_token"] not in text
    assert VALID_BODY["client"] not in text
