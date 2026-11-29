"""SSRF-safe fetch of external PDF links for desk inline preview.

Providers send receipts as bare ``https://…/file.pdf`` URLs. Chrome's PDF
viewer works inside an ``<iframe>`` only for same-origin / ``blob:`` sources
(and refuses sandboxed frames). The desk therefore pulls the bytes through
this service and the SPA mounts them as a ``blob:`` URL.

Audit M6: resolve once, pin the peer IP for the TCP connect, re-check the
peer is still public immediately before reading the body, and reject private
ranges on every redirect hop (TOCTOU-safe).
"""

from __future__ import annotations

import ipaddress
import logging
import socket
from urllib.parse import urljoin, urlparse, urlunparse

import httpx

logger = logging.getLogger("tgdesk.link_preview")

MAX_PDF_BYTES = 25 * 1024 * 1024
MAX_REDIRECTS = 5
FETCH_TIMEOUT = httpx.Timeout(12.0, connect=5.0)
PDF_MAGIC = b"%PDF"


class LinkPreviewError(ValueError):
    """Caller-facing validation / fetch failure (mapped to 4xx)."""


def _is_blocked_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return bool(
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
        or (ip.version == 4 and ip in ipaddress.ip_network("169.254.0.0/16"))
        or (ip.version == 6 and ip in ipaddress.ip_network("fd00::/8"))
    )


def _resolve_public_ips(hostname: str) -> list[str]:
    """Resolve ``hostname`` and return only public addresses (SSRF guard)."""
    try:
        infos = socket.getaddrinfo(hostname, None)
    except socket.gaierror as exc:
        raise LinkPreviewError("Не удалось разрешить хост PDF") from exc
    if not infos:
        raise LinkPreviewError("Не удалось разрешить хост PDF")
    public: list[str] = []
    seen: set[str] = set()
    for info in infos:
        raw = info[4][0]
        try:
            ip = ipaddress.ip_address(raw)
        except ValueError:
            continue
        if _is_blocked_ip(ip):
            raise LinkPreviewError("PDF-ссылка указывает на закрытый адрес")
        key = str(ip)
        if key not in seen:
            seen.add(key)
            public.append(key)
    if not public:
        raise LinkPreviewError("Не удалось разрешить хост PDF")
    return public


def _assert_public_hostname(hostname: str) -> None:
    """Resolve ``hostname`` and reject any non-public address (SSRF guard)."""
    _resolve_public_ips(hostname)


def validate_pdf_url(url: str) -> str:
    """Return a normalised http(s) URL or raise :class:`LinkPreviewError`."""
    raw = (url or "").strip()
    if not raw or len(raw) > 2048:
        raise LinkPreviewError("Некорректный URL PDF")
    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https"):
        raise LinkPreviewError("Разрешены только http/https ссылки")
    if not parsed.hostname:
        raise LinkPreviewError("В URL нет хоста")
    if parsed.username or parsed.password:
        raise LinkPreviewError("URL с учётными данными запрещён")
    host = parsed.hostname.lower()
    if host in {"localhost"} or host.endswith(".localhost") or host.endswith(".local"):
        raise LinkPreviewError("PDF-ссылка указывает на закрытый адрес")
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None and _is_blocked_ip(literal):
        raise LinkPreviewError("PDF-ссылка указывает на закрытый адрес")
    if literal is None:
        _assert_public_hostname(host)
    return raw


def _pin_url(url: str) -> tuple[str, str, str]:
    """Validate ``url``, resolve once, return ``(pinned_url, hostname, pinned_ip)``.

    ``pinned_url`` replaces the hostname with the first public IP so httpx
    connects to that peer; the original hostname is kept for the Host header.
    """
    current = validate_pdf_url(url)
    parsed = urlparse(current)
    host = (parsed.hostname or "").lower()
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        pinned_ip = str(literal)
    else:
        pinned_ip = _resolve_public_ips(host)[0]
    # Bracket IPv6 literals for URL netloc.
    netloc_ip = f"[{pinned_ip}]" if ":" in pinned_ip else pinned_ip
    if parsed.port:
        netloc_ip = f"{netloc_ip}:{parsed.port}"
    pinned = urlunparse(
        (parsed.scheme, netloc_ip, parsed.path, parsed.params, parsed.query, parsed.fragment)
    )
    return pinned, host, pinned_ip


def _recheck_pinned_ip(pinned_ip: str) -> None:
    """Deny private ranges at fetch time (closes DNS rebinding TOCTOU)."""
    try:
        ip = ipaddress.ip_address(pinned_ip)
    except ValueError as exc:
        raise LinkPreviewError("PDF-ссылка указывает на закрытый адрес") from exc
    if _is_blocked_ip(ip):
        raise LinkPreviewError("PDF-ссылка указывает на закрытый адрес")


def _looks_like_pdf(content_type: str | None, body: bytes, url: str) -> bool:
    if body.lstrip().startswith(PDF_MAGIC):
        return True
    ct = (content_type or "").split(";")[0].strip().lower()
    if ct in {"application/pdf", "application/x-pdf"}:
        return True
    path = urlparse(url).path.lower()
    return path.endswith(".pdf") and body[:1] not in {b"<", b"{"}


async def fetch_pdf_bytes(url: str) -> tuple[bytes, str]:
    """Download a public PDF; return ``(bytes, filename_hint)``.

    Follows redirects manually so every hop is re-validated and IP-pinned
    against SSRF rules (audit M6).
    """
    current = validate_pdf_url(url)
    headers_base = {
        "User-Agent": "tg-desk-crm-link-preview/1.0",
        "Accept": "application/pdf,*/*;q=0.8",
    }

    async with httpx.AsyncClient(follow_redirects=False, timeout=FETCH_TIMEOUT) as client:
        for _ in range(MAX_REDIRECTS + 1):
            pinned_url, hostname, pinned_ip = _pin_url(current)
            _recheck_pinned_ip(pinned_ip)
            headers = {**headers_base, "Host": hostname}
            try:
                async with client.stream("GET", pinned_url, headers=headers) as response:
                    # Re-check after connect: peer must still be public.
                    _recheck_pinned_ip(pinned_ip)

                    if response.is_redirect:
                        location = response.headers.get("location")
                        if not location:
                            raise LinkPreviewError("Пустой redirect у PDF-ссылки")
                        current = urljoin(current, location)
                        continue

                    if response.status_code >= 400:
                        raise LinkPreviewError(f"PDF недоступен (HTTP {response.status_code})")

                    content_type = response.headers.get("content-type")
                    chunks: list[bytes] = []
                    total = 0
                    async for chunk in response.aiter_bytes():
                        total += len(chunk)
                        if total > MAX_PDF_BYTES:
                            raise LinkPreviewError("PDF слишком большой для предпросмотра")
                        chunks.append(chunk)
                    body = b"".join(chunks)
                    if not body:
                        raise LinkPreviewError("Пустой ответ PDF")
                    if not _looks_like_pdf(content_type, body, current):
                        raise LinkPreviewError("Ссылка не является PDF")

                    name = urlparse(current).path.rsplit("/", 1)[-1] or "document.pdf"
                    return body, name
            except LinkPreviewError:
                raise
            except httpx.HTTPError as exc:
                logger.info("pdf preview fetch failed host=%s err=%s", hostname, type(exc).__name__)
                raise LinkPreviewError("Не удалось скачать PDF") from exc

    raise LinkPreviewError("Слишком много redirect у PDF-ссылки")


__all__ = [
    "LinkPreviewError",
    "MAX_PDF_BYTES",
    "fetch_pdf_bytes",
    "validate_pdf_url",
]
