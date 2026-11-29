"""Application configuration.

Load precedence (highest wins):

1. Real process environment variables.
2. `<repo-root>/.env` — resolved relative to this file, so it works from any CWD.
3. `<repo-root>/backend/.env` — per-service override / legacy fallback.
4. The defaults declared on :class:`Settings`, which mirror ``.env.example`` so the whole
   stack boots with zero editing (see CONTRACTS.md §1).

The module never raises when no ``.env`` file exists: every field has a default.

Downstream agents must import ``settings`` from here — never rebuild a URL or read
``os.environ`` directly.
"""

from __future__ import annotations

import base64
import functools
import hashlib
import logging
import os
from pathlib import Path
from typing import Any
from urllib.parse import quote

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

logger = logging.getLogger(__name__)

# backend/app/config.py -> parents[0]=app, [1]=backend, [2]=<repo-root>
BACKEND_DIR: Path = Path(__file__).resolve().parents[1]
ROOT_DIR: Path = Path(__file__).resolve().parents[2]

#: Replacement used for passwords in log output.
REDACTED_PASSWORD: str = "***"

#: Default media tree, relative to :data:`ROOT_DIR` (CONTRACTS_V2.md §7).
DEFAULT_MEDIA_SUBDIR: Path = Path("storage/media")


class Settings(BaseSettings):
    """Typed view over the repo-root ``.env`` (CONTRACTS.md §1)."""

    model_config = SettingsConfigDict(
        # Later files win over earlier ones; real env vars and init kwargs win over all files.
        env_file=(ROOT_DIR / ".env", BACKEND_DIR / ".env"),
        env_file_encoding="utf-8",
        env_prefix="",
        case_sensitive=False,
        extra="ignore",
    )

    # ---------------------------------------------------------------- PostgreSQL
    postgres_user: str = "tgcrm"
    postgres_password: str = "REPLACE_WITH_STRONG_POSTGRES_PASSWORD"
    postgres_db: str = "tgcrm"
    postgres_host: str = "localhost"
    postgres_port: int = 5433

    # --------------------------------------------------------------------- Redis
    redis_url: str = "redis://localhost:6380/0"

    # ------------------------------------------------------------------- Backend
    backend_secret_key: str = "REPLACE_WITH_DISTINCT_JWT_SIGNING_KEY_NOT_CW_SECRET"
    #: JWT lifetime in minutes. Prefer short TTL (audit H10); default 60.
    backend_access_token_expire_minutes: int = 60
    backend_cors_origins: str = "http://localhost:5173,http://127.0.0.1:5173"
    backend_sla_seconds: int = 300
    backend_ws_heartbeat_timeout_seconds: int = 45
    backend_ws_tick_seconds: int = 2
    #: Turn Lock — sticky grace after claim/send before idle-release to the pool.
    backend_turn_grace_seconds: int = 90
    #: How often the idle sweeper looks for expired ``turn_grace_until`` rows.
    backend_turn_grace_sweep_seconds: int = 15
    backend_supervisor_username: str = "admin"
    backend_supervisor_password: str = "REPLACE_WITH_STRONG_SUPERVISOR_PASSWORD"
    backend_seed_operator_password: str = "REPLACE_WITH_STRONG_OPERATOR_PASSWORD"
    app_env: str = "dev"

    # ------------------------------------------------------- Admin adapters (mock)
    admin_one_base_url: str = "https://admin-one.internal.example/api"
    admin_one_api_key: str = "mock-admin-one-key"
    admin_two_base_url: str = "https://admin-two.internal.example/api"
    admin_two_api_key: str = "mock-admin-two-key"

    # ------------------------------------------------------------ Telethon worker
    tg_api_id: int = 123456
    tg_api_hash: str = "0123456789abcdef0123456789abcdef"
    tg_session_string: str = ""
    tg_string_session: str = ""
    tg_session_file: str = "./telethon_worker/tg_desk.session"
    # Comma separated list of TG chat ids (or @usernames) monitored by the worker.
    tg_monitored_chat_ids: str = ""
    telegram_chat_id: str = ""
    telegram_admin_chat_id: str = ""
    telegram_admin_chat_ids: str = ""

    # ---------------------------------------------------------------------- Media
    #: Root of the attachment tree (CONTRACTS_V2.md §7). Relative values are
    #: resolved against ``ROOT_DIR`` — never against CWD — by
    #: :meth:`_resolve_media_root`, so the API, the worker and the tests all point
    #: at the same directory no matter where they were started from.
    media_root: Path = Path("storage/media")
    #: Hard cap for an operator upload (25 MiB, Telegram's own bot limit).
    max_upload_bytes: int = 25 * 1024 * 1024
    #: Fernet key used to encrypt ``telegram_accounts`` secrets. ``None`` means
    #: "derive it from ``backend_secret_key``" (see :attr:`fern_key`).
    secret_box_key: str | None = None
    #: Optional dedicated HMAC key for Redis bus commands (N-1). Empty → use
    #: ``backend_secret_key``. The Telethon worker reads the same value from
    #: ``REDIS_BUS_SECRET`` / ``BACKEND_SECRET_KEY``.
    redis_bus_secret: str = ""
    #: Optional Redis AUTH password. Empty keeps the historical no-auth URL;
    #: production boot refuses empty when ``REDIS_URL`` has no password either.
    redis_password: str = ""

    # ------------------------------- Chatwoot bridge (one-way telemetry) ----
    # Frozen by INTEGRATION_CONTRACT.md §2. The bridge mirrors CRM traffic into
    # Chatwoot (CRM -> Chatwoot only): it never reads business state back, never
    # changes a conversation status and never assigns a conversation. When
    # ``CHATWOOT_ENABLED`` is false, or no API token is configured, every bridge
    # function is a no-op and the CRM runs standalone exactly as before.
    #
    #: Master kill-switch. Parsed tolerantly (see :meth:`_parse_bool`) so that
    #: ``false``/``0``/``no``/``off``/``""`` all disable the bridge while a typo such
    #: as ``ture`` fails *closed* instead of silently enabling outbound traffic.
    chatwoot_enabled: bool = True
    #: In-network URL of the Chatwoot web service.
    chatwoot_base_url: str = "http://chatwoot-web:3000"
    #: Chatwoot **user/platform API access token** (``api_access_token``).
    chatwoot_api_token: str = ""
    #: Back-compat alias of :attr:`chatwoot_api_token`. Kept as its own field so the
    #: legacy ``CHATWOOT_ADMIN_TOKEN`` env var keeps working; read it through
    #: :attr:`chatwoot_api_token_effective`, never directly.
    chatwoot_admin_token: str = ""
    #: Chatwoot account that receives all mirrored traffic.
    chatwoot_account_id: int = 1
    #: Inbox that receives all mirrored traffic. ``None`` means "resolve by name, then
    #: create" — see ``chatwoot_bridge._ensure_inbox``.
    chatwoot_analytics_inbox_id: int | None = 1
    #: Per-request timeout for a Chatwoot call, in seconds.
    chatwoot_api_timeout_seconds: float = 5.0
    #: Bound of the in-process event queue; a full queue drops the oldest event.
    chatwoot_queue_maxsize: int = 2000
    #: Exponential retry attempts per event before it is counted as failed.
    chatwoot_max_attempts: int = 3
    #: Durable outbox (ECOSYSTEM_CONTRACT_V2 §6 D4). When on, every mirror event is
    #: written to ``chatwoot_outbox`` before it is queued, so a container recreate
    #: cannot lose the in-flight window. Disabling it restores the pre-D4 behaviour
    #: (queue only) and is intended for narrow debugging, not production.
    chatwoot_outbox_enabled: bool = True
    #: Hard bound, in seconds, on the enqueue-time outbox INSERT. The caller is a CRM
    #: request handler, so a wedged database must never be able to slow it down
    #: (invariant I1); a write that misses this budget is abandoned, and a cooldown
    #: keeps the next ones from even trying.
    chatwoot_outbox_write_timeout_seconds: float = 1.0
    #: Replay attempts per outbox row before it is treated as terminally failed.
    chatwoot_outbox_max_attempts: int = 8
    #: Rows fetched per replay batch (bounded work per pass at startup).
    chatwoot_outbox_batch_size: int = 200
    #: How many days a **delivered** outbox row is retained before pruning.
    chatwoot_outbox_retention_days: int = 7
    #: Ceiling on terminally failed rows kept for diagnosis.
    chatwoot_outbox_failed_max_rows: int = 5000
    #: Name of the inbox the bridge creates when ``*_INBOX_ID`` is unusable.
    chatwoot_inbox_name: str = "Telegram"
    #: SSO kill-switch (SG-2). ``False`` makes ``POST /api/auth/chatwoot-sso`` answer
    #: ``404`` so the endpoint can be switched off without a deploy. It is independent
    #: of ``chatwoot_enabled``: the telemetry bridge and operator SSO are separate
    #: concerns, and an operator may legitimately want one without the other.
    chatwoot_sso_enabled: bool = True

    # ------------------------------------------------- Chatwoot reverse-path source (C2)
    #: ECOSYSTEM_CONTRACT_V2 §5.2 **C2a**: HMAC secret shared with the Chatwoot inbound
    #: inbox (``Channel::Api#secret``). Chatwoot signs every API-inbox webhook as
    #: ``sha256=HMAC_SHA256(secret, "{X-Chatwoot-Timestamp}.{raw body}")``.
    #:
    #: **Empty disables the source**: with nothing to verify against, every delivery is
    #: refused with the uniform ``404``. Fails closed, exactly like
    #: ``backend_admin_embed_secret``.
    chatwoot_webhook_secret: str = ""
    #: **OFF BY DEFAULT.** When true, the CRM pushes its own receiver URL into the inbound
    #: inbox's ``webhook_url`` through the Chatwoot API. That is a change to a *live
    #: external system*, and it is what actually switches the reverse path on: with it
    #: enabled, the first real operator reply reaches a real merchant. Deliberately a
    #: separate, explicit switch from ``chatwoot_webhook_secret`` so that "we can verify a
    #: signature" and "we are now receiving traffic" stay two distinct decisions.
    chatwoot_webhook_autoconfigure: bool = False
    #: ECOSYSTEM_CONTRACT_V2 §5.2 **C2b**: API-polling degradation/backfill.
    #: **OFF BY DEFAULT** — the webhook (C2a) is the primary source. Enable only while the
    #: webhook is known-broken, or once after downtime to backfill missed messages. Safe
    #: alongside C2a: the C3 barrier dedups on ``cw_message_id``.
    chatwoot_poll_enabled: bool = False
    #: Seconds between polling passes (bounded rate).
    chatwoot_poll_interval_seconds: float = 60.0
    #: How far back the first polling pass looks, in minutes.
    chatwoot_poll_lookback_minutes: int = 30
    #: Conversations examined per polling pass (bounded work per tick).
    chatwoot_poll_batch_size: int = 50

    # ------------------------------------------------- Chatwoot SuperAdmin embed
    #: Shared secret for the internal, server-to-server ``/api/admin/embed/...``
    #: endpoints the Chatwoot SuperAdmin console calls (INTEGRATION_CONTRACT.md
    #: "Admin embed internal endpoints"). Delivered to the console out of band.
    #:
    #: **Empty disables the whole surface**: every embed route then answers ``404``
    #: exactly like an unknown path, so an unconfigured deployment does not even
    #: reveal that the endpoints exist. The value is never logged.
    backend_admin_embed_secret: str = ""

    # ------------------------------------------------ Composer draft translator
    #: Free MyMemory GET endpoint used by ``POST /api/translate``. Override only
    #: when pointing at a self-hosted mirror; empty falls back to the public URL
    #: inside ``app.services.translate``.
    translate_api_url: str = "https://api.mymemory.translated.net/get"

    # --------------------------------------------------------------- Validators
    @field_validator("chatwoot_enabled", mode="before")
    @classmethod
    def _parse_bool(cls, value: Any) -> Any:
        """Parse a truthy/falsy env string without pydantic's strict 0/1-only rule.

        ``pydantic`` accepts ``true``/``false``/``0``/``1`` for a ``bool`` field but
        rejects ``yes``/``no``/``on``/``off`` — exactly the spellings an operator is
        likely to write in ``.env``, where a rejection would abort the whole boot.
        Unrecognised text fails **closed** (``False``) rather than raising or
        defaulting to enabled, so a typo can never start outbound traffic.
        """
        if isinstance(value, bool) or value is None:
            return value
        text = str(value).strip().lower()
        if text in {"1", "true", "yes", "on", "y", "t", "enabled"}:
            return True
        if text in {"0", "false", "no", "off", "n", "f", "disabled", ""}:
            return False
        logger.warning("CHATWOOT_ENABLED=%r is not a recognised boolean; bridge disabled", value)
        return False

    @field_validator("media_root", mode="before")
    @classmethod
    def _resolve_media_root(cls, value: str | Path | None) -> Path:
        """Make ``MEDIA_ROOT`` an absolute path anchored at the repository root."""
        if value is None or (isinstance(value, str) and not value.strip()):
            return ROOT_DIR / DEFAULT_MEDIA_SUBDIR
        candidate = Path(value).expanduser()
        if candidate.is_absolute():
            return candidate
        return ROOT_DIR / candidate

    # --------------------------------------------------------------- Derived data
    @property
    def chatwoot_sso_available(self) -> bool:
        """``True`` when Chatwoot SSO can be attempted at all.

        Requires both the kill-switch and a base URL: without a URL there is nothing to
        verify a session cookie against, and answering ``401`` for every request would
        be misleading. Deliberately does **not** require an API token — SSO verifies the
        *browser* session cookie via ``PUT /api/v1/profile``, which is a user-context
        call and needs no platform token.
        """
        return bool(self.chatwoot_sso_enabled) and bool(str(self.chatwoot_base_url or "").strip())

    @property
    def chatwoot_api_token_effective(self) -> str:
        """The Chatwoot token to use: ``CHATWOOT_API_TOKEN``, else the legacy alias.

        ``CHATWOOT_ADMIN_TOKEN`` predates the contract and is still honoured as a
        back-compat alias (INTEGRATION_CONTRACT.md §2). The bridge reads **only** this
        property, so the alias is resolved in exactly one place.
        """
        return self.chatwoot_api_token or self.chatwoot_admin_token

    @property
    def database_url(self) -> str:
        """Async DSN used by SQLAlchemy/asyncpg (CONTRACTS.md §1)."""
        return (
            f"postgresql+asyncpg://{quote(self.postgres_user, safe='')}"
            f":{quote(self.postgres_password, safe='')}"
            f"@{self.postgres_host}:{self.postgres_port}"
            f"/{quote(self.postgres_db, safe='')}"
        )

    @property
    def sync_database_url(self) -> str:
        """Blocking DSN (Alembic / scripts) — no async driver, no psycopg dependency."""
        return (
            f"postgresql://{quote(self.postgres_user, safe='')}"
            f":{quote(self.postgres_password, safe='')}"
            f"@{self.postgres_host}:{self.postgres_port}"
            f"/{quote(self.postgres_db, safe='')}"
        )

    @property
    def database_url_safe(self) -> str:
        """DSN with the password redacted — the only form that may be logged."""
        return (
            f"postgresql+asyncpg://{quote(self.postgres_user, safe='')}:***"
            f"@{self.postgres_host}:{self.postgres_port}"
            f"/{quote(self.postgres_db, safe='')}"
        )

    @property
    def redis_url_safe(self) -> str:
        """Redis URL with any embedded password redacted, for log output."""
        return redact_url_password(self.redis_url)

    @property
    def cors_origins(self) -> list[str]:
        """``BACKEND_CORS_ORIGINS`` string -> de-duplicated list, order preserved.

        H19: ephemeral tunnel hosts (``*.trycloudflare.com`` and friends) are
        stripped even if someone pastes them into ``.env`` — credentials + CORS
        must never allow an attacker-controlled origin.
        """
        blocked_suffixes = (
            ".trycloudflare.com",
            ".loca.lt",
            ".ngrok.io",
            ".ngrok-free.app",
            ".ngrok.app",
        )
        seen: set[str] = set()
        origins: list[str] = []
        for raw in self.backend_cors_origins.replace(";", ",").split(","):
            origin = raw.strip().rstrip("/")
            if not origin or origin in seen:
                continue
            host = origin.split("://", 1)[-1].split("/", 1)[0].lower()
            if any(host == suffix.lstrip(".") or host.endswith(suffix) for suffix in blocked_suffixes):
                continue
            seen.add(origin)
            origins.append(origin)
        return origins

    @property
    def monitored_chat_ids(self) -> list[str]:
        """``TG_MONITORED_CHAT_IDS`` string -> list of ids/usernames."""
        return [part.strip() for part in self.tg_monitored_chat_ids.split(",") if part.strip()]

    @property
    def admin_chat_ids(self) -> list[str]:
        """Union of ``TELEGRAM_ADMIN_CHAT_IDS`` and ``TELEGRAM_ADMIN_CHAT_ID`` (de-duplicated)."""
        ids: list[str] = [
            part.strip() for part in self.telegram_admin_chat_ids.split(",") if part.strip()
        ]
        single = self.telegram_admin_chat_id.strip()
        if single and single not in ids:
            ids.append(single)
        return ids

    @property
    def tg_session(self) -> str:
        """Telethon StringSession value: ``TG_SESSION_STRING`` preferred, ``TG_STRING_SESSION`` fallback."""
        return self.tg_session_string or self.tg_string_session

    @property
    def access_token_expire_seconds(self) -> int:
        """Token lifetime in seconds (what ``/api/auth/login`` returns as ``expires_in``)."""
        return self.backend_access_token_expire_minutes * 60

    @property
    def is_production(self) -> bool:
        return self.app_env.strip().lower() in {"prod", "production"}

    def production_security_problems(self) -> list[str]:
        """Human-readable reasons this process must not serve production traffic.

        Empty list = OK. Used at boot so a mis-copied ``.env.example`` cannot
        mint forgeable JWTs or seed ``admin123`` into a live desk (N-7).
        """
        if not self.is_production:
            return []
        problems: list[str] = []
        insecure_secrets = {
            "",
            "change-me-in-production-please-use-a-long-random-string",
            "REPLACE_WITH_DISTINCT_JWT_SIGNING_KEY_NOT_CW_SECRET",
            "tg-desk-dev-only-insecure-secret-change-me",
            "changeme",
            "changeme_generate_64_chars_with_rails_secret",
        }
        weak_passwords = {
            "",
            "admin123",
            "operator123",
            "password",
            "changeme",
            "REPLACE_WITH_STRONG_SUPERVISOR_PASSWORD",
            "REPLACE_WITH_STRONG_OPERATOR_PASSWORD",
            "CrmHub!Admin2026",
            "CrmHub!Op2026",
        }
        weak_postgres = {
            "",
            "crmhub_pass",
            "tgcrm_pass",
            "postgres",
            "password",
            "changeme",
            "REPLACE_WITH_STRONG_POSTGRES_PASSWORD",
        }
        if self.backend_secret_key.strip() in insecure_secrets:
            problems.append("BACKEND_SECRET_KEY is missing or still a documented default")
        if self.backend_supervisor_password.strip() in weak_passwords:
            problems.append("BACKEND_SUPERVISOR_PASSWORD is missing or still a documented default")
        if self.backend_seed_operator_password.strip() in weak_passwords:
            problems.append("BACKEND_SEED_OPERATOR_PASSWORD is missing or still a documented default")
        if self.postgres_password.strip() in weak_postgres:
            problems.append("POSTGRES_PASSWORD is missing or still a documented default")
        # Audit C6: Chatwoot SECRET_KEY_BASE must not equal the JWT signing key.
        cw_secret = (os.environ.get("CW_SECRET_KEY") or os.environ.get("SECRET_KEY_BASE") or "").strip()
        be_secret = self.backend_secret_key.strip()
        if cw_secret and be_secret and cw_secret == be_secret:
            problems.append("CW_SECRET_KEY must differ from BACKEND_SECRET_KEY (key reuse)")
        if not (self.secret_box_key or "").strip():
            # Soft: derived Fernet still works, but flag the single-key domain (N-14).
            problems.append(
                "SECRET_BOX_KEY is unset (Fernet falls back to BACKEND_SECRET_KEY — set a dedicated key)"
            )
        redis_url = (self.redis_url or "").strip()
        has_redis_password = bool((self.redis_password or "").strip()) or (
            "://" in redis_url and "@" in redis_url.split("://", 1)[1].split("/", 1)[0]
        )
        if not has_redis_password:
            problems.append("Redis has no AUTH password (set REDIS_PASSWORD or embed it in REDIS_URL)")
        # Dedicated bus HMAC key preferred; falling back to BACKEND_SECRET_KEY is OK
        # only when that key itself is strong (already checked above).
        if not (self.redis_bus_secret or "").strip() and not self.backend_secret_key.strip():
            problems.append("REDIS_BUS_SECRET / BACKEND_SECRET_KEY missing for Redis bus HMAC")
        return problems

    @property
    def fern_key(self) -> str:
        """URL-safe base64 Fernet key for the secret box (CONTRACTS_V2.md §7).

        When ``SECRET_BOX_KEY`` is set it is returned as-is (it must already be a
        valid 32-byte url-safe base64 key); otherwise the key is derived from
        ``BACKEND_SECRET_KEY`` with ``base64.urlsafe_b64encode(sha256(secret).digest())``,
        which yields exactly the shape Fernet expects.
        """
        configured = (self.secret_box_key or "").strip()
        if configured:
            return configured
        digest = hashlib.sha256(self.backend_secret_key.encode("utf-8")).digest()
        return base64.urlsafe_b64encode(digest).decode("ascii")


def redact_url_password(url: str) -> str:
    """Replace the ``user:password@`` fragment of a URL with ``user:***@``."""
    scheme_sep = "://"
    if scheme_sep not in url:
        return url
    scheme, _, rest = url.partition(scheme_sep)
    authority, at, tail = rest.rpartition("@")
    if not at:
        return url
    user, sep, password = authority.partition(":")
    if not sep or not password:
        return url
    return f"{scheme}{scheme_sep}{user}:{REDACTED_PASSWORD}{at}{tail}"


@functools.lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Cached process-wide settings instance (also available as the ``settings`` singleton)."""
    return Settings()


settings: Settings = get_settings()

__all__ = [
    "BACKEND_DIR",
    "DEFAULT_MEDIA_SUBDIR",
    "ROOT_DIR",
    "Settings",
    "get_settings",
    "redact_url_password",
    "settings",
]
