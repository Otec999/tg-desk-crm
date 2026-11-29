"""Unit tests for SSRF guards on external PDF link preview."""

from __future__ import annotations

import pytest

from app.services.link_preview import LinkPreviewError, validate_pdf_url


def test_validate_pdf_url_accepts_https() -> None:
    url = validate_pdf_url("https://example.com/receipts/a.pdf")
    assert url.startswith("https://")


@pytest.mark.parametrize(
    "bad",
    [
        "ftp://example.com/a.pdf",
        "file:///etc/passwd",
        "https://127.0.0.1/a.pdf",
        "http://localhost/a.pdf",
        "https://user:pass@example.com/a.pdf",
        "",
        "not-a-url",
    ],
)
def test_validate_pdf_url_rejects_unsafe(bad: str) -> None:
    with pytest.raises(LinkPreviewError):
        validate_pdf_url(bad)
