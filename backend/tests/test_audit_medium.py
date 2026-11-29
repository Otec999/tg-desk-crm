"""Regression tests for audit Medium items M2/M6/M7/M8/M10."""

from __future__ import annotations

import logging

import pytest
from pydantic import ValidationError

from app.log_redact import RedactingFilter, redact_text
from app.schemas import BroadcastRequest, MessageListOut
from app.services.link_preview import LinkPreviewError, validate_pdf_url


def test_message_list_out_exposes_has_more() -> None:
    out = MessageListOut.model_validate({"items": [], "has_more": True})
    assert out.has_more is True


@pytest.mark.parametrize(
    "bad",
    [
        "https://127.0.0.1/a.pdf",
        "http://localhost/a.pdf",
        "https://169.254.169.254/latest/meta-data",
        "https://user:pass@example.com/a.pdf",
    ],
)
def test_link_preview_rejects_private_and_credential_urls(bad: str) -> None:
    with pytest.raises(LinkPreviewError):
        validate_pdf_url(bad)


def test_supervisor_broadcast_request_shape() -> None:
    payload = BroadcastRequest.model_validate(
        {"event": {"type": "NEW_MESSAGE", "data": {"chat_id": 1}}, "target": "ALL"}
    )
    assert payload.target == "ALL"
    with pytest.raises(ValidationError):
        BroadcastRequest.model_validate({"event": {}, "target": "ALL"})


def test_log_redact_scrubs_jwt_cookie_and_body() -> None:
    raw = (
        'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature '
        'Cookie: session=abc; path=/ '
        '{"text":"secret chat body","access_token":"tok"}'
    )
    scrubbed = redact_text(raw)
    assert "eyJ" not in scrubbed
    assert "session=abc" not in scrubbed
    assert "secret chat body" not in scrubbed
    assert "[REDACTED]" in scrubbed or "[REDACTED_JWT]" in scrubbed


def test_redacting_filter_mutates_log_record() -> None:
    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="token=%s",
        args=("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature",),
        exc_info=None,
    )
    assert RedactingFilter().filter(record) is True
    formatted = record.getMessage()
    assert "eyJ" not in formatted
