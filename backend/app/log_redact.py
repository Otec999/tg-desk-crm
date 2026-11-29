"""Redact JWT / cookies / message bodies from default log records (audit M10)."""

from __future__ import annotations

import logging
import re
from typing import Any

#: Bearer / JWT-looking tokens in free text.
_BEARER_RE = re.compile(r"(?i)\b(bearer\s+)([A-Za-z0-9\-._~+/]+=*)")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\b")
_COOKIE_HEADER_RE = re.compile(r"(?i)(cookie\s*[:=]\s*)([^\r\n;]+(?:;\s*[^\r\n;]+)*)")
_SET_COOKIE_RE = re.compile(r"(?i)(set-cookie\s*[:=]\s*)([^\r\n]+)")
#: Common JSON body fields that carry chat content or secrets.
_SENSITIVE_JSON_RE = re.compile(
    r'(?i)("(?:access_token|refresh_token|token|password|authorization|cookie|'
    r'text|caption|body|message|content)"\s*:\s*)"(?:\\.|[^"\\])*"'
)


def redact_text(value: str) -> str:
    """Return ``value`` with tokens / cookies / message bodies scrubbed."""
    if not value:
        return value
    out = _BEARER_RE.sub(r"\1[REDACTED]", value)
    out = _JWT_RE.sub("[REDACTED_JWT]", out)
    out = _COOKIE_HEADER_RE.sub(r"\1[REDACTED]", out)
    out = _SET_COOKIE_RE.sub(r"\1[REDACTED]", out)
    out = _SENSITIVE_JSON_RE.sub(r'\1"[REDACTED]"', out)
    return out


def _redact_arg(arg: Any) -> Any:
    if isinstance(arg, str):
        return redact_text(arg)
    if isinstance(arg, dict):
        scrubbed: dict[Any, Any] = {}
        for key, val in arg.items():
            key_l = str(key).lower()
            if key_l in {
                "access_token",
                "refresh_token",
                "token",
                "password",
                "authorization",
                "cookie",
                "text",
                "caption",
                "body",
                "message",
                "content",
            }:
                scrubbed[key] = "[REDACTED]"
            else:
                scrubbed[key] = _redact_arg(val)
        return scrubbed
    if isinstance(arg, (list, tuple)):
        return type(arg)(_redact_arg(item) for item in arg)
    return arg


class RedactingFilter(logging.Filter):
    """Logging filter that scrubs secrets from ``LogRecord`` messages/args."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            if isinstance(record.msg, str):
                record.msg = redact_text(record.msg)
            if record.args:
                if isinstance(record.args, dict):
                    record.args = _redact_arg(record.args)
                elif isinstance(record.args, tuple):
                    record.args = tuple(_redact_arg(a) for a in record.args)
        except Exception:  # noqa: BLE001 - never break logging
            pass
        return True


__all__ = ["RedactingFilter", "redact_text"]
