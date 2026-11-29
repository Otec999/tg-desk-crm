"""Media router (§3.1): read-only access to stored attachments.

=============================================  ==================================
method + path                                   behaviour
=============================================  ==================================
``GET /api/messages/{message_id}/attachments``  ``200 AttachmentListOut`` / ``404``
``GET /api/media/{attachment_id}``              binary stream, ``Range`` support
``GET /api/media/{attachment_id}?variant=thumb``  the ``320 px`` JPEG preview
=============================================  ==================================

``POST /api/chats/{chat_id}/attachments`` deliberately lives in the messages
router: it creates a message *and* its attachment, so the transaction belongs
there. This module only reads.

Authentication
--------------
Every route requires a valid access token via ``Authorization: Bearer`` or the
HttpOnly ``tgdesk_session`` cookie. Query ``?token=`` is intentionally rejected
(JWT must not appear in URLs / proxy logs). The SPA loads media with
``fetch`` + blob URLs (``authMedia.ts``).
"""

from __future__ import annotations

import logging
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, status, Request
from fastapi.responses import FileResponse, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.models import GroupMessage, MediaAttachment, Operator
from app.routers._common import not_found
from app.schemas import AttachmentListOut
from app.security import get_current_operator, is_active_operator
from app.services import media as media_service
from app.services.link_preview import LinkPreviewError, fetch_pdf_bytes

logger = logging.getLogger("tgdesk.media")

router = APIRouter(tags=["media"])

#: Query values that select the generated preview instead of the original file.
THUMBNAIL_VARIANTS: frozenset[str] = frozenset({"thumb", "thumbnail"})

#: Caching policy for attachment bytes: private, must be revalidated.
MEDIA_CACHE_CONTROL: str = "private, max-age=0, must-revalidate"


# ---------------------------------------------------------------------------
# Authentication: Bearer header or HttpOnly cookie only
# ---------------------------------------------------------------------------


async def current_operator_for_media(
    request: Request,
    db: AsyncSession = Depends(get_db),
) -> Operator:
    """Resolve the operator from Bearer or the HttpOnly session cookie."""
    from fastapi.security import HTTPAuthorizationCredentials  # noqa: PLC0415 - local import

    from app.security import extract_request_token, get_token_payload  # noqa: PLC0415

    header = request.headers.get("authorization")
    credentials: HTTPAuthorizationCredentials | None = None
    if header:
        scheme, _, value = header.partition(" ")
        candidate = value.strip() if scheme.lower() == "bearer" else header.strip()
        if candidate:
            credentials = HTTPAuthorizationCredentials(scheme="Bearer", credentials=candidate)

    raw_credential = extract_request_token(request, credentials)
    if not raw_credential:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Не авторизован: требуется access-токен",
            headers={"WWW-Authenticate": "Bearer"},
        )

    bearer_creds = HTTPAuthorizationCredentials(scheme="Bearer", credentials=raw_credential)
    payload = await get_token_payload(request, bearer_creds)
    resolved: Operator = await get_current_operator(request, payload, db)
    if not is_active_operator(resolved):
        logger.info(
            "media access refused for deactivated operator id=%s", getattr(resolved, "id", "?")
        )
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Учётная запись деактивирована",
        )
    return resolved


# ---------------------------------------------------------------------------
# Query helpers
# ---------------------------------------------------------------------------


async def _ensure_message_exists(db: AsyncSession, message_id: int) -> None:
    """Raise ``404`` when ``message_id`` is unknown (avoids an empty 200)."""
    exists = (
        await db.execute(select(GroupMessage.id).where(GroupMessage.id == int(message_id)).limit(1))
    ).scalar_one_or_none()
    if exists is None:
        raise not_found(f"Сообщение {message_id} не найдено")


async def _ensure_chat_access(
    db: AsyncSession, *, message_id: int | None = None, attachment: MediaAttachment | None = None, operator: Any
) -> None:
    """S-5: attachment bytes/rows of a private «Коллеги» chat belong to its members.

    ``GET /messages/{id}/attachments`` and ``GET /media/{id}`` used to prove only
    that the caller was authenticated; attachment ids are sequential, so any
    operator could enumerate and download files of colleague conversations they
    were not a member of. Merchant chat media stays open to every operator.
    """
    from app.routers._common import assert_chat_access
    from app.routers.chats import get_chat

    resolved_message_id = int(message_id) if message_id is not None else int(getattr(attachment, "message_id", 0))
    message = await db.get(GroupMessage, resolved_message_id)
    if message is None:
        raise not_found(f"Сообщение {resolved_message_id} не найдено")
    chat = await get_chat(db, int(message.chat_id))
    await assert_chat_access(db, chat, operator)


async def get_attachment(db: AsyncSession, attachment_id: int) -> MediaAttachment:
    """Load one attachment row or raise ``404`` (shared by both routes)."""
    attachment = (
        await db.execute(
            select(MediaAttachment).where(MediaAttachment.id == int(attachment_id)).limit(1)
        )
    ).scalar_one_or_none()
    if attachment is None:
        raise not_found(f"Вложение {attachment_id} не найдено")
    return attachment


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.get(
    "/messages/{message_id}/attachments",
    response_model=AttachmentListOut,
    summary="List the media attachments of a message",
    responses={
        401: {"description": "Missing or invalid access token"},
        404: {"description": "Unknown message"},
    },
)
async def list_message_attachments(
    message_id: int,
    operator: Annotated[Operator, Depends(current_operator_for_media)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> AttachmentListOut:
    """Return ``{items: AttachmentOut[]}`` in insertion order (§3.1)."""
    await _ensure_message_exists(db, message_id)
    await _ensure_chat_access(db, message_id=message_id, operator=operator)
    rows = await media_service.list_attachments(db, message_id)
    logger.debug(
        "оператор %s запросил вложения сообщения %s (%d шт.)",
        getattr(operator, "username", "?"),
        message_id,
        len(rows),
    )
    return AttachmentListOut(items=[media_service.attachment_to_out(row) for row in rows])


@router.get(
    "/media/link-preview/pdf",
    summary="Proxy an external PDF for same-origin / blob iframe preview",
    responses={
        200: {"content": {"application/pdf": {}}, "description": "PDF bytes"},
        400: {"description": "URL rejected or body is not a PDF"},
        401: {"description": "Missing or invalid access token"},
        502: {"description": "Upstream PDF fetch failed"},
    },
)
async def preview_external_pdf(
    operator: Annotated[Operator, Depends(current_operator_for_media)],
    url: Annotated[str, Query(min_length=8, max_length=2048, description="https PDF URL")],
) -> Response:
    """Fetch a public PDF through the API so the SPA can iframe a ``blob:`` URL.

    Chrome blocks its PDF viewer in sandboxed frames and many CDNs send
    ``X-Frame-Options``, so direct embeds fail. Same-origin ``blob:`` iframes
    work. SSRF guards live in :mod:`app.services.link_preview`.
    """
    _ = operator  # auth gate only — any active desk operator may preview
    try:
        body, filename = await fetch_pdf_bytes(url)
    except LinkPreviewError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 — map unexpected upstream faults
        logger.warning("pdf link-preview failed: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Не удалось получить PDF",
        ) from exc

    safe_name = filename.replace('"', "").replace("\n", " ")[:180] or "document.pdf"
    return Response(
        content=body,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'inline; filename="{safe_name}"',
            "Cache-Control": MEDIA_CACHE_CONTROL,
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        },
    )


@router.get(
    "/media/{attachment_id}",
    response_class=FileResponse,
    summary="Download an attachment (or its thumbnail) with Range support",
    responses={
        200: {"content": {"application/octet-stream": {}}, "description": "Full file or 206 partial"},
        206: {"description": "Partial content (Range)"},
        401: {"description": "Missing or invalid access token"},
        404: {"description": "Unknown attachment or missing file on disk"},
    },
)
async def download_attachment(
    attachment_id: int,
    operator: Annotated[Operator, Depends(current_operator_for_media)],
    db: Annotated[AsyncSession, Depends(get_db)],
    variant: Annotated[str | None, Query(description="'thumb' для миниатюры")] = None,
    download: Annotated[
        bool,
        Query(
            description="Сохранить файл на диск — выставляет Content-Disposition: attachment "
            "(иначе фото/видео стримятся inline с поддержкой Range)"
        ),
    ] = False,
) -> FileResponse:
    """Stream the stored file.

    ``Range`` is handled entirely by Starlette's :class:`FileResponse`: it
    advertises ``Accept-Ranges: bytes`` and answers a ``Range`` request with
    ``206 Partial Content`` (single and multipart), which is what makes
    ``<video>``/``<audio>`` seeking work. A ``?variant=thumb`` request serves the
    ``320 px`` JPEG preview instead of the original. A ``?download=1`` request
    forces ``Content-Disposition: attachment`` so the browser stores the file
    instead of rendering it.
    """
    attachment = await get_attachment(db, attachment_id)
    await _ensure_chat_access(db, attachment=attachment, operator=operator)
    normalised_variant = (variant or "").strip().lower() or None
    if normalised_variant in THUMBNAIL_VARIANTS:
        normalised_variant = "thumb"
    elif normalised_variant == "original":
        normalised_variant = None

    try:
        response = media_service.attachment_stream(
            attachment, variant=normalised_variant, download=bool(download)
        )
    except ValueError as exc:
        if normalised_variant == "thumb" and not getattr(attachment, "thumbnail_path", None):
            raise not_found(f"Миниатюра вложения {attachment_id} не создана") from exc
        if normalised_variant == "thumb":
            raise not_found(f"Миниатюра вложения {attachment_id} отсутствует на диске") from exc
        logger.warning("вложение %s недоступно на диске: %s", attachment_id, exc)
        raise not_found(f"Файл вложения {attachment_id} отсутствует на диске") from exc

    logger.debug(
        "оператор %s скачал вложение %s (variant=%s, mime=%s)",
        getattr(operator, "username", "?"),
        attachment_id,
        normalised_variant,
        attachment.mime_type,
    )
    # Private client data — no shared cache; keep referrer off the media host.
    response.headers["Cache-Control"] = MEDIA_CACHE_CONTROL
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


__all__ = [
    "MEDIA_CACHE_CONTROL",
    "THUMBNAIL_VARIANTS",
    "current_operator_for_media",
    "download_attachment",
    "get_attachment",
    "list_message_attachments",
    "preview_external_pdf",
    "router",
]
