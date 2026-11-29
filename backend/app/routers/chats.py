"""Chats router (§3.3): list, history, read receipts, assignment, typing.

The chat list is assembled with a constant number of set-based queries (chats,
then last-message ids via one window function, then messages / open incidents /
operator names by id) instead of a per-chat ``N+1`` loop.

``GET /chats`` owns the canonical ``ChatListItem`` serializer helpers that
``messages.py`` re-uses when it attaches the refreshed chat to a
``NEW_MESSAGE`` broadcast.
"""

from __future__ import annotations

import logging
import re
from types import SimpleNamespace
from typing import Annotated, Any, Literal, Sequence

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.enums import MessageSenderType
from app.models import (
    ChatNote,
    GroupChat,
    GroupMessage,
    InternalChatMember,
    Operator,
    OperatorRole,
    SLAIncident,
    SlaIncidentStatus,
)
from app.routers._common import (
    _seconds_until,
    assert_chat_access,
    assert_internal_chat_membership,
    chat_list_item,
    message_out,
    messages_out_with_reactions,
    not_found,
    operator_may_see_merchant_chat,
    safe_broadcast,
)
from app.routers.envelopes import ChatListResponse
from app.schemas import (
    AssignRequest,
    ChatBotOut,
    ChatBotsOut,
    ChatListItem,
    ChatListOut,
    ChatNoteCreateRequest,
    ChatNoteListOut,
    ChatNoteOut,
    MessageListOut,
    PartyTypeRequest,
    ReadOut,
    TypingRequest,
)
from app.security import get_current_operator
from app.services.queue import claim_chat
from app.services.typing import handle_typing_event
from app.utils import utcnow

logger = logging.getLogger("app.routers.chats")

router = APIRouter(prefix="/chats", tags=["chats"])

ChatFilter = Literal["all", "mine", "burning", "colleagues"]

#: Default / maximum page size for the message history.
DEFAULT_MESSAGE_LIMIT = 100
MAX_MESSAGE_LIMIT = 500
#: Default / maximum number of chats returned.
DEFAULT_CHAT_LIMIT = 200
MAX_CHAT_LIMIT = 500
#: AT-MENTION §2.1: the @-mention panel caps the bot list at this many entries.
MAX_CHAT_BOTS = 50
#: AT-MENTION §2.1 (roster extension): a Telegram ``@username`` as it appears
#: inside a message's text — 3..63 letters/digits/underscores after the ``@``.
#: The lookbehind keeps ``mail@example.com`` (an e-mail) from contributing
#: ``example``: a mention must start at a word boundary, exactly as Telegram
#: itself highlights one.
_MENTION_USERNAME_RE: re.Pattern[str] = re.compile(r"(?<![\w@])@([A-Za-z0-9_]{3,63})")


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------


def is_supervisor(operator: Operator) -> bool:
    """True when ``operator`` may perform supervisor desk actions.

    ADMIN is included on purpose (N-11): ``Operator.is_supervisor`` is
    SUPERVISOR-only by role name, but assignment / note override / broadcast
    gates must treat administrators as privileged too — otherwise ADMIN is
    locked out of actions a SUPERVISOR can take.
    """
    if bool(getattr(operator, "is_privileged", False)):
        return True
    role = str(getattr(operator.role, "value", operator.role) or "")
    return role in (OperatorRole.SUPERVISOR.value, OperatorRole.ADMIN.value)


async def get_chat(db: AsyncSession, chat_id: int) -> GroupChat:
    """Load one chat or raise ``404`` (shared by every chat/message route)."""
    chat = (await db.execute(select(GroupChat).where(GroupChat.id == chat_id))).scalar_one_or_none()
    if chat is None:
        raise not_found(f"Chat {chat_id} not found")
    return chat


async def operator_display_names(db: AsyncSession, operator_ids: set[int | None]) -> dict[int, str]:
    """Resolve ``{operator_id: display_name}`` with a single query."""
    clean = {int(value) for value in operator_ids if value}
    if not clean:
        return {}
    rows = (await db.execute(select(Operator.id, Operator.display_name).where(Operator.id.in_(clean)))).all()
    return {int(row[0]): str(row[1]) for row in rows}


async def open_incidents_for(db: AsyncSession, chat_ids: list[int]) -> dict[int, SLAIncident]:
    """Return ``{chat_id: most urgent PENDING incident}`` for the given chats.

    ``sla_engine`` guarantees at most one PENDING incident per chat; the extra
    ``setdefault`` keeps the badge deterministic if legacy data breaks that.
    """
    if not chat_ids:
        return {}
    rows = (
        await db.execute(
            select(SLAIncident)
            .where(
                SLAIncident.chat_id.in_(chat_ids),
                SLAIncident.status == SlaIncidentStatus.PENDING.value,
            )
            .order_by(SLAIncident.deadline_at.asc(), SLAIncident.id.desc())
        )
    ).scalars().all()
    latest: dict[int, SLAIncident] = {}
    for incident in rows:
        latest.setdefault(int(incident.chat_id), incident)
    return latest


def is_burning(incident: SLAIncident | None) -> bool:
    """True when the chat has an OPEN PENDING SLA incident — the client is
    waiting for an answer right now.

    Bugfix (SLA-burning tab): the old ``remaining <= 60`` rule hid every chat
    with more than a minute left, so a chat whose client had been waiting with
    3 minutes on the clock never appeared in "SLA Burning" — exactly the chats
    the tab exists to surface. The tab now shows EVERY chat with a PENDING
    incident, sorted by remaining time ascending (most overdue first).
    """
    if incident is None:
        return False
    status = getattr(incident, "status", None)
    if status is None:
        return True
    return str(getattr(status, "value", status)) == SlaIncidentStatus.PENDING.value


async def pending_sla_chat_ids(db: AsyncSession, *, limit: int) -> list[int]:
    """Chat ids with an open PENDING SLA, most overdue first.

    Used by ``filter=burning`` so hot chats are found by incident, not by
    ``last_message_at`` page window (a quiet overdue chat must still appear).
    """
    stmt = (
        select(SLAIncident.chat_id)
        .where(SLAIncident.status == SlaIncidentStatus.PENDING.value)
        .order_by(SLAIncident.deadline_at.asc(), SLAIncident.id.desc())
        .limit(limit)
    )
    seen: list[int] = []
    for value in (await db.execute(stmt)).scalars().all():
        chat_id = int(value)
        if chat_id not in seen:
            seen.append(chat_id)
    return seen


def build_chat_list_items(
    chats: list[GroupChat],
    last_messages: dict[int, GroupMessage],
    incidents: dict[int, SLAIncident],
    names: dict[int, str],
) -> list[Any]:
    """Serialise ``ChatListItem`` objects from pre-fetched join data."""
    return [
        chat_list_item(
            chat,
            last_message=last_messages.get(int(chat.id)),
            incident=incidents.get(int(chat.id)),
            assigned_operator_name=names.get(int(chat.assigned_operator_id)) if chat.assigned_operator_id else None,
        )
        for chat in chats
    ]


async def last_message_for(db: AsyncSession, chat_id: int) -> GroupMessage | None:
    """Return the newest message of ``chat_id`` (or ``None``)."""
    return (
        await db.execute(
            select(GroupMessage)
            .where(GroupMessage.chat_id == chat_id)
            .order_by(GroupMessage.created_at.desc(), GroupMessage.id.desc())
            .limit(1)
        )
    ).scalar_one_or_none()


async def last_message_ids(db: AsyncSession, chat_ids: list[int]) -> dict[int, int]:
    """Return ``{chat_id: newest message id}`` in one windowed query."""
    if not chat_ids:
        return {}
    ranked = (
        select(
            GroupMessage.chat_id.label("chat_id"),
            GroupMessage.id.label("message_id"),
            func.row_number()
            .over(
                partition_by=GroupMessage.chat_id,
                order_by=(GroupMessage.created_at.desc(), GroupMessage.id.desc()),
            )
            .label("rn"),
        )
        .where(GroupMessage.chat_id.in_(chat_ids))
        .subquery()
    )
    rows = (await db.execute(select(ranked.c.chat_id, ranked.c.message_id).where(ranked.c.rn == 1))).all()
    return {int(row[0]): int(row[1]) for row in rows}


async def messages_by_ids(db: AsyncSession, message_ids: set[int]) -> dict[int, GroupMessage]:
    """Load the given messages by primary key."""
    clean = {int(value) for value in message_ids if value}
    if not clean:
        return {}
    rows = (await db.execute(select(GroupMessage).where(GroupMessage.id.in_(clean)))).scalars().all()
    return {int(row.id): row for row in rows}


async def load_chat_list_item(db: AsyncSession, chat_id: int) -> Any:
    """Load a single chat as a fully populated ``ChatListItem``.

    Re-used by ``POST /chats/{chat_id}/assign`` and by ``messages.py`` when it
    attaches the refreshed chat to the ``NEW_MESSAGE`` broadcast.
    """
    chat = await get_chat(db, chat_id)
    last_message = await last_message_for(db, chat_id)
    incidents = await open_incidents_for(db, [chat_id])
    names = await operator_display_names(db, {chat.assigned_operator_id})
    return build_chat_list_items(
        [chat], {chat_id: last_message} if last_message else {}, incidents, names
    )[0]


def _sort_key_remaining(incidents: dict[int, SLAIncident], item: Any) -> int:
    """Sorting key: remaining seconds of the chat's open incident (last when none)."""
    chat_id = item.get("id") if isinstance(item, dict) else getattr(item, "id", None)
    incident = incidents.get(int(chat_id)) if chat_id is not None else None
    remaining = _seconds_until(incident.deadline_at) if incident is not None else None
    return remaining if remaining is not None else 10**9


def _clean_bot_username(raw: Any) -> str | None:
    """The stored Telegram username, trimmed and without a leading ``@``."""
    if raw is None:
        return None
    cleaned = str(raw).strip().lstrip("@")
    return cleaned or None


def _clean_bot_name(raw: Any) -> str | None:
    """The stored ``sender_name`` trimmed, or ``None`` when blank."""
    if raw is None:
        return None
    cleaned = str(raw).strip()
    return cleaned or None


def aggregate_chat_bots(rows: Sequence[Any]) -> list[ChatBotOut]:
    """Collapse BOT message rows of one chat into per-bot entries (AT-MENTION §2.1).

    ``rows`` must already be ordered ``created_at DESC, id DESC`` (newest first),
    which the route query guarantees. Bot identity is the lower-cased
    ``sender_username`` when the row carries one, otherwise the lower-cased
    ``sender_name`` — seeded bots without a Telegram username therefore group
    by display name. Because the newest row of a group is visited first, it
    supplies ``last_message_at``; the newest row with a non-``NULL``
    ``sender_username`` / ``sender_name`` supplies the bot's ``username`` /
    ``display_name``.

    A row carrying neither username nor name is bucketed per message (the
    fallback key below) so two unidentified senders can never merge, and the
    mention degrades to the defensive ``"Bot "`` rather than an empty token.

    The result is sorted by ``last_message_at`` DESC (nulls last), then
    ``count`` DESC, and truncated to :data:`MAX_CHAT_BOTS` entries.
    """
    groups: dict[str, dict[str, Any]] = {}
    for row in rows:
        username = _clean_bot_username(getattr(row, "sender_username", None))
        name = _clean_bot_name(getattr(row, "sender_name", None))
        key = (username or name or f"message-{row.id}").lower()
        group = groups.get(key)
        if group is None:
            group = groups[key] = {
                "count": 0,
                "username": None,
                "display_name": None,
                "last_message_at": getattr(row, "created_at", None),
            }
        group["count"] += 1
        if group["username"] is None:
            group["username"] = username
        if group["display_name"] is None:
            group["display_name"] = name

    bots: list[ChatBotOut] = []
    for group in groups.values():
        username = group["username"]
        display_name = group["display_name"]
        if username:
            mention = f"@{username} "
        elif display_name:
            mention = f"{display_name} "
        else:  # defensive: a row with no username and no name at all
            mention = "Bot "
        bots.append(
            ChatBotOut(
                username=username,
                display_name=display_name,
                mention=mention,
                last_message_at=group["last_message_at"],
                count=int(group["count"]),
            )
        )

    # ``last_message_at`` DESC with unknowns last (legacy rows may lack a
    # timestamp), then ``count`` DESC; a stable final key keeps the order
    # deterministic for equal values.
    bots.sort(
        key=lambda bot: (
            bot.last_message_at is None,
            0 if bot.last_message_at is None else -bot.last_message_at.timestamp(),
            -bot.count,
            bot.display_name or "",
        )
    )
    return bots[:MAX_CHAT_BOTS]


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.get(
    "",
    response_model=ChatListOut,
    status_code=status.HTTP_200_OK,
    summary="List group chats (all | mine | burning)",
)
async def list_chats(
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
    chat_filter: Annotated[
        ChatFilter,
        Query(alias="filter", description="all = every chat, mine = assigned to me, burning = SLA at risk"),
    ] = "all",
    limit: Annotated[int, Query(ge=1, le=MAX_CHAT_LIMIT, description="Maximum chats returned")] = DEFAULT_CHAT_LIMIT,
    offset: Annotated[int, Query(ge=0, description="Skip this many chats (has_more pagination)")] = 0,
) -> ChatListOut:
    """Return chats ordered by ``last_message_at`` desc; ``burning`` floats urgent ones first.

    The INTERNAL conversations (contract V4 §12) are visible only to their members —
    they are a private conversation between colleagues, not a merchant queue. The
    ``colleagues`` filter narrows the list to them; every other filter shows the
    merchant chats.

    H12: plain operators never enumerate colleagues' Active chats via ``filter=all``.
    That filter is ACL-scoped to the open queue (unassigned) plus ``mine``.
    Supervisors/admins retain the true global list. Takeover of a colleague's
    chat is supervisor-only (see :func:`assign_chat`).

    Clients must honour ``has_more`` and request the next page with ``offset``
    (audit M1) until exhausted.
    """
    privileged = is_supervisor(operator)

    stmt = select(GroupChat)
    if chat_filter == "colleagues":
        stmt = stmt.where(
            GroupChat.kind == "INTERNAL",
            GroupChat.id.in_(
                select(InternalChatMember.chat_id).where(
                    InternalChatMember.operator_id == int(operator.id)
                )
            ),
        )
    else:
        stmt = stmt.where(GroupChat.kind != "INTERNAL")
    if chat_filter == "mine":
        stmt = stmt.where(GroupChat.assigned_operator_id == operator.id)
    elif chat_filter == "all" and not privileged:
        stmt = stmt.where(
            or_(
                GroupChat.assigned_operator_id.is_(None),
                GroupChat.assigned_operator_id == operator.id,
            )
        )

    has_more = False
    if chat_filter == "burning":
        # Query by PENDING incidents first — do not take the last_message_at
        # page and hope the hot chats are inside it.
        burning_ids = await pending_sla_chat_ids(db, limit=offset + limit + 1)
        if not burning_ids or offset >= len(burning_ids):
            return ChatListOut.model_validate({"items": [], "has_more": False})
        has_more = len(burning_ids) > offset + limit
        burning_ids = burning_ids[offset : offset + limit]
        burning_rows = list(
            (
                await db.execute(
                    select(GroupChat).where(
                        GroupChat.id.in_(burning_ids),
                        GroupChat.kind != "INTERNAL",
                    )
                )
            ).scalars().all()
        )
        by_id = {int(chat.id): chat for chat in burning_rows}
        chats = [by_id[chat_id] for chat_id in burning_ids if chat_id in by_id]
        if not privileged:
            chats = [chat for chat in chats if operator_may_see_merchant_chat(chat, operator)]
    else:
        rows = list(
            (
                await db.execute(
                    stmt.order_by(
                        GroupChat.last_message_at.desc().nullslast(),
                        GroupChat.id.desc(),
                    )
                    .offset(offset)
                    .limit(limit + 1)
                )
            ).scalars().all()
        )
        has_more = len(rows) > limit
        chats = rows[:limit]

    chat_ids = [int(chat.id) for chat in chats]
    incidents = await open_incidents_for(db, chat_ids)
    if chat_filter == "burning":
        # Drop rows whose incident resolved between the id query and this fetch.
        chats = [chat for chat in chats if is_burning(incidents.get(int(chat.id)))]
        chat_ids = [int(chat.id) for chat in chats]

    last_ids = await last_message_ids(db, chat_ids)
    last_messages = await messages_by_ids(db, set(last_ids.values()))
    ordered_last = {chat_id: last_messages[msg_id] for chat_id, msg_id in last_ids.items() if msg_id in last_messages}

    names = await operator_display_names(db, {chat.assigned_operator_id for chat in chats})
    items = build_chat_list_items(chats, ordered_last, incidents, names)
    if chat_filter == "burning":
        items.sort(key=lambda item: _sort_key_remaining(incidents, item))

    logger.debug("chat list (%s) by operator %s: %s items", chat_filter, operator.id, len(items))
    return ChatListOut.model_validate({"items": items, "has_more": has_more})


@router.get(
    "/{chat_id}/messages",
    response_model=MessageListOut,
    status_code=status.HTTP_200_OK,
    summary="Message history for one chat (ascending, cursor paginated)",
)
async def list_messages(
    chat_id: int,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
    limit: Annotated[int, Query(ge=1, le=MAX_MESSAGE_LIMIT, description="Page size")] = DEFAULT_MESSAGE_LIMIT,
    before_id: Annotated[
        int | None,
        Query(ge=1, description="Return messages older than this CRM message id"),
    ] = None,
) -> MessageListOut:
    """Return ``{"items": [MessageOut], "has_more": bool}`` ascending by ``created_at``."""
    chat = await get_chat(db, chat_id)
    # H12: internal membership + merchant assignee ACL.
    await assert_chat_access(db, chat, operator)

    stmt = select(GroupMessage).where(GroupMessage.chat_id == chat_id)
    if before_id is not None:
        # Keyset on (created_at, id): before_id is the pivot, not a pure id cutoff,
        # so out-of-order ids still page chronologically (audit M2).
        pivot = (
            await db.execute(
                select(GroupMessage.created_at, GroupMessage.id).where(
                    GroupMessage.chat_id == chat_id,
                    GroupMessage.id == before_id,
                )
            )
        ).one_or_none()
        if pivot is None:
            return MessageListOut.model_validate({"items": [], "has_more": False})
        pivot_created_at, pivot_id = pivot
        stmt = stmt.where(
            or_(
                GroupMessage.created_at < pivot_created_at,
                and_(
                    GroupMessage.created_at == pivot_created_at,
                    GroupMessage.id < pivot_id,
                ),
            )
        )

    # Fetch limit+1 newest rows: the extra row only proves another page exists.
    # Order by created_at (id tie-break) — never id-only (audit M2).
    rows = list(
        (
            await db.execute(
                stmt.order_by(GroupMessage.created_at.desc(), GroupMessage.id.desc()).limit(limit + 1)
            )
        )
        .scalars()
        .all()
    )
    has_more = len(rows) > limit
    page = rows[:limit]
    page.reverse()  # ascending chronological for the desk timeline

    logger.debug("message page for chat %s: %s rows (has_more=%s)", chat_id, len(page), has_more)
    # ``reactions`` / ``attachments`` are filled for the whole page with a fixed
    # number of queries (2 for reactions + the selectin loads), never per message.
    items = await messages_out_with_reactions(db, page, viewer_operator_id=operator.id)
    return MessageListOut.model_validate({"items": items, "has_more": has_more})


def _mention_usernames(text: Any) -> list[str]:
    """Every ``@username`` (3..63 Telegram username chars) mentioned in ``text``.

    Used by the AT-MENTION panel's third source: a bot or participant that was
    *tagged* in the chat belongs to the completion list even when it never
    spoke there.
    """
    if not isinstance(text, str) or not text:
        return []
    return _MENTION_USERNAME_RE.findall(text)


def _roster_rows_from_mentions(rows: Sequence[Any]) -> list[Any]:
    """Synthetic roster rows for every ``@username`` mentioned in the chat's texts.

    Each mention becomes one row carrying the mentioned ``sender_username``
    (no display name — the panel shows ``@username``) stamped with the
    message's own ``created_at``/``id``, so the aggregation counts it as one
    more appearance of that identity.
    """
    synthetic: list[SimpleNamespace] = []
    for row in rows:
        body = getattr(row, "text", None)
        caption = getattr(row, "caption", None)
        mentioned = _mention_usernames(body)
        mentioned.extend(_mention_usernames(caption))
        for username in mentioned:
            synthetic.append(
                SimpleNamespace(
                    id=getattr(row, "id", 0),
                    sender_username=username,
                    sender_name=None,
                    created_at=getattr(row, "created_at", None),
                )
            )
    return synthetic


def list_chat_bots_for_rows(rows: Sequence[Any], chat_id: int) -> ChatBotsOut:
    """Assemble the @-mention roster from every message row of one chat.

    Three sources (AT-MENTION §2.1, extended):

    1. **bots** — senders with ``sender_type='BOT'``; they lead the panel
       (Telegram shows bots first too);
    2. **mentionable participants** — every sender that carries a Telegram
       ``@username`` (including ones whose username ends in ``bot``), so the
       operator can tag a colleague or a payment bot that never spoke;
    3. **@mentions** — every ``@username`` tagged inside the messages' text or
       caption, so an account that was only ever mentioned completes too.

    Sources are de-duplicated by lower-cased username (bots win: a bot row in
    the bot section never re-appears below), then ordered by recency and
    frequency, capped at :data:`MAX_CHAT_BOTS`.
    """
    bot_rows = [
        row
        for row in rows
        if getattr(row, "sender_type", None) == MessageSenderType.BOT.value
    ]
    bots = aggregate_chat_bots(bot_rows)

    def _roster_key(row: Any) -> str | None:
        """Lower-cased cleaned username of a row — the roster's dedupe key."""
        return (getattr(row, "sender_username", None) or "").strip().lstrip("@").lower() or None

    known_usernames = {str(bot.username).lower() for bot in bots if bot.username}
    participant_rows = [
        row for row in rows if _roster_key(row) is not None and _roster_key(row) not in known_usernames
    ]
    known_usernames.update({_roster_key(row) for row in participant_rows if _roster_key(row) is not None})

    mention_rows = [
        row
        for row in _roster_rows_from_mentions(rows)
        if _roster_key(row) is not None and _roster_key(row) not in known_usernames
    ]

    others = aggregate_chat_bots(list(participant_rows) + mention_rows)
    remaining = max(0, MAX_CHAT_BOTS - len(bots))
    return ChatBotsOut(chat_id=chat_id, bots=list(bots) + others[:remaining])


@router.get(
    "/{chat_id}/bots",
    response_model=ChatBotsOut,
    status_code=status.HTTP_200_OK,
    summary="List the bots present in one chat (AT-MENTION panel)",
    responses={404: {"description": "Unknown chat"}},
)
async def list_chat_bots(
    chat_id: int,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> ChatBotsOut:
    """Return the bots AND mentionable accounts of ``chat_id``.

    The roster is assembled from THREE sources in the chat's messages: senders
    with ``sender_type='BOT'`` (the priority section), every sender that
    carries a Telegram ``@username`` (mentionable participants), and every
    ``@username`` tagged inside the message text or caption — so typing ``@``
    offers exactly the accounts Telegram's own composer would offer.

    One set-based query fetches the whole history newest-first; the helpers
    group it by identity and return at most :data:`MAX_CHAT_BOTS` entries. A
    chat without any bot message answers ``200`` with an empty list — the panel
    simply stays closed.
    """
    # S-5 / H12: AT-mention panel + assignee ACL for merchant chats.
    chat = await get_chat(db, chat_id)
    await assert_chat_access(db, chat, operator)

    rows = (
        await db.execute(
            select(
                GroupMessage.id,
                GroupMessage.sender_type,
                GroupMessage.sender_username,
                GroupMessage.sender_name,
                GroupMessage.text,
                GroupMessage.caption,
                GroupMessage.created_at,
            )
            .where(GroupMessage.chat_id == chat_id)
            .order_by(GroupMessage.created_at.desc(), GroupMessage.id.desc())
        )
    ).all()

    logger.debug("bot list for chat %s: %s bot messages", chat_id, len(rows))
    return list_chat_bots_for_rows(rows, chat_id)


@router.post(
    "/{chat_id}/read",
    response_model=ReadOut,
    status_code=status.HTTP_200_OK,
    summary="Mark one chat as read",
)
async def mark_read(
    chat_id: int,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> ReadOut:
    """Reset ``unread_count`` to zero and return the new counter.

    SMART-CLAIM: opening a chat is a READ, not a claim — the operator is
    browsing the queue, and the chat must NOT jump into their
    ``Assigned to Me`` until they actually act on it (send a message, drop a
    reaction, add an internal note or press «Взять себе»). The claim itself
    lives in :func:`assign_chat` and the auto-claim hooks of the send /
    reaction / note paths; ``mark_read`` only clears the badge, so
    ``claimed`` is always ``False`` here.
    """
    chat = await get_chat(db, chat_id)
    await assert_chat_access(db, chat, operator)
    chat.unread_count = 0
    await db.commit()
    await db.refresh(chat)
    logger.debug("chat %s marked read by operator %s (smart-claim: read only)", chat_id, operator.id)
    return ReadOut.model_validate({"ok": True, "unread_count": int(chat.unread_count or 0), "claimed": False})


@router.post(
    "/{chat_id}/assign",
    response_model=ChatListItem,
    status_code=status.HTTP_200_OK,
    summary="Assign (or unassign) a chat to an operator",
    responses={
        403: {"description": "Only a supervisor may assign a chat to somebody else"},
        404: {"description": "Unknown chat or operator"},
    },
)
async def assign_chat(
    chat_id: int,
    payload: AssignRequest,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> Any:
    """Self-assign, self-unassign, takeover, or assign anybody when supervisor.

    SMART-CLAIM / Turn Lock rules (H12):

    * ``operator_id == caller`` and chat Free — «Взять себе»;
    * ``operator_id == caller`` and chat owned by a colleague — «Забрать чат»
      (**supervisor/admin only**; sticky grace restarts for the new owner);
    * ``operator_id is None`` and chat is mine — «Снять с себя»;
    * assigning to a third operator / releasing somebody else's chat — supervisor.
    """
    chat = await get_chat(db, chat_id)
    # N-10: INTERNAL chats are private — non-members must not mutate assignment.
    # Merchant assignee ACL is applied below so an unassigned queue chat stays
    # claimable, while a colleague's Active chat rejects plain-operator takeover.
    await assert_internal_chat_membership(db, chat, operator)
    target_id = payload.operator_id

    if target_id is not None:
        target = (await db.execute(select(Operator).where(Operator.id == int(target_id)))).scalar_one_or_none()
        if target is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Operator {target_id} not found",
            )

    takeover = (
        target_id is not None
        and int(target_id) == int(operator.id)
        and chat.assigned_operator_id is not None
        and int(chat.assigned_operator_id) != int(operator.id)
    )
    if takeover and not is_supervisor(operator):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only a supervisor can take over another operator's chat",
        )

    if not is_supervisor(operator) and target_id != operator.id:
        # The one non-supervisor exception: releasing the chat FROM MYSELF
        # (target_id is None and I am the current owner). Anything else —
        # assigning to a third operator or releasing somebody else's chat —
        # stays a supervisor action.
        if not (target_id is None and chat.assigned_operator_id == operator.id):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only a supervisor can assign a chat to another operator",
            )

    from app.services.queue import clear_turn_grace, extend_turn_grace, release_chat

    # Self-claim of an unassigned chat must be atomic (same as claim_chat on send):
    # two concurrent «Взять себе» clicks must not both succeed.
    if target_id is not None and int(target_id) == int(operator.id) and chat.assigned_operator_id is None:
        claimed = await claim_chat(db, chat, operator)
        if not claimed:
            await db.refresh(chat)
            if chat.assigned_operator_id != int(operator.id):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Chat already assigned",
                )
        await db.commit()
    elif takeover:
        # «Забрать чат» — supervisor/admin steals Active ownership (desk recovery).
        previous_owner = int(chat.assigned_operator_id)
        chat.assigned_operator_id = int(operator.id)
        extend_turn_grace(chat)
        pending = (
            await db.execute(
                select(SLAIncident).where(
                    SLAIncident.chat_id == int(chat.id),
                    SLAIncident.status == SlaIncidentStatus.PENDING.value,
                )
            )
        ).scalars().all()
        for incident in pending:
            incident.assigned_operator_id = int(operator.id)
        await db.commit()
        logger.info(
            "chat %s taken over by operator %s (was %s)",
            chat_id,
            operator.id,
            previous_owner,
        )
    elif target_id is None and chat.assigned_operator_id == int(operator.id):
        # «Снять с себя» — clear owner + Turn Lock grace via the shared helper.
        await release_chat(db, chat, reason="self release")
        await db.commit()
    else:
        chat.assigned_operator_id = int(target_id) if target_id is not None else None
        if target_id is None:
            clear_turn_grace(chat)
        else:
            extend_turn_grace(chat)
        # The open SLA clock follows the assignment (the same invariant the shared
        # queue's claim/release keeps), so the "Исполнитель" line, the personal SLA
        # counters and the supervisor board never disagree about ownership.
        pending = (
            await db.execute(
                select(SLAIncident).where(
                    SLAIncident.chat_id == int(chat.id),
                    SLAIncident.status == SlaIncidentStatus.PENDING.value,
                )
            )
        ).scalars().all()
        for incident in pending:
            incident.assigned_operator_id = int(target_id) if target_id is not None else None
        await db.commit()
    # Smart Cache v1 — the assignment (and the SLA clock owner that follows it)
    # must be visible to the next shell poll immediately.
    from app.routers.crm import invalidate_crm_caches_best_effort  # noqa: PLC0415

    invalidate_crm_caches_best_effort()
    await db.refresh(chat)

    item = await load_chat_list_item(db, chat_id)
    item_dict = item if isinstance(item, dict) else item.model_dump(mode="json")
    await safe_broadcast(
        "CHAT_ASSIGNED",
        {
            "chat_id": int(chat.id),
            "assigned_operator_id": chat.assigned_operator_id,
            "assigned_operator_name": item_dict.get("assigned_operator_name"),
            "turn_grace_until": item_dict.get("turn_grace_until"),
        },
    )
    logger.info("chat %s assigned to %s by operator %s", chat_id, chat.assigned_operator_id, operator.id)
    return item


@router.patch(
    "/{chat_id}/party-type",
    response_model=ChatListItem,
    status_code=status.HTTP_200_OK,
    summary="Set chat counterpart type (MERCHANT / PROVIDER / unclassified)",
    responses={
        404: {"description": "Unknown chat"},
        409: {"description": "INTERNAL chats cannot be classified"},
    },
)
async def set_chat_party_type(
    chat_id: int,
    payload: PartyTypeRequest,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> Any:
    """Any authenticated operator may classify a TELEGRAM chat as merchant/provider.

    Existing rows stay ``NULL`` until explicitly set — never defaulted to MERCHANT.
    """
    chat = await get_chat(db, chat_id)
    await assert_chat_access(db, chat, operator)
    kind = str(getattr(chat, "kind", "TELEGRAM") or "TELEGRAM")
    if kind == "INTERNAL":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Internal chats cannot be classified as merchant/provider",
        )

    chat.party_type = payload.party_type
    await db.commit()
    from app.routers.crm import invalidate_crm_caches_best_effort  # noqa: PLC0415

    invalidate_crm_caches_best_effort()
    await db.refresh(chat)

    item = await load_chat_list_item(db, chat_id)
    item_dict = item if isinstance(item, dict) else item.model_dump(mode="json")
    await safe_broadcast(
        "CHAT_PARTY_TYPE",
        {
            "chat_id": int(chat.id),
            "party_type": item_dict.get("party_type"),
        },
    )
    logger.info(
        "chat %s party_type=%s by operator %s",
        chat_id,
        chat.party_type,
        operator.id,
    )
    return item


@router.post(
    "/{chat_id}/sla/dismiss",
    response_model=None,
    status_code=status.HTTP_200_OK,
    summary="Close every open SLA incident of the chat (the «✓ Отвечено» button)",
    responses={
        404: {"description": "Unknown chat"},
    },
)
async def dismiss_chat_sla(
    chat_id: int,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> Any:
    """Smart SLA v2 Rule 4 — manually acknowledge the chat's open clock(s).

    The client's message needed no answer (a «спасибо», a reaction, a ticket
    already resolved by phone): the operator presses «✓ Отвечено» on the SLA
    strip and every ``PENDING`` incident of the chat is resolved with
    ``response_time_seconds IS NULL`` — the manual close neither inflates the
    shift's average reply time nor counts as an on-time/missed response. The
    CRM shell caches are invalidated and one ``SLA_RESOLVED`` frame per chat
    is broadcast so every desk drops the «КЛИЕНТ ЖДЁТ ОТВЕТА» strip at once.
    """
    chat = await get_chat(db, chat_id)
    await assert_chat_access(db, chat, operator)
    now = utcnow()
    result = await db.execute(
        update(SLAIncident)
        .where(
            SLAIncident.chat_id == int(chat.id),
            SLAIncident.status == SlaIncidentStatus.PENDING.value,
        )
        .values(
            status=SlaIncidentStatus.RESOLVED.value,
            resolved_at=now,
            resolved_by_message_id=None,
            response_time_seconds=None,
        )
        .execution_options(synchronize_session=False)
    )
    # ``rowcount`` is -1/None on some drivers when nothing matched; 0 is the
    # truthful answer for the caller in that case.
    resolved_count = max(0, int(getattr(result, "rowcount", 0) or 0))
    await db.commit()

    # Smart Cache v1 — the shell's sync cache must not keep serving the closed clock.
    from app.routers.crm import invalidate_crm_caches_best_effort  # noqa: PLC0415

    invalidate_crm_caches_best_effort()

    if resolved_count > 0:
        await safe_broadcast(
            "SLA_RESOLVED",
            {
                "chat_id": int(chat.id),
                "incident_id": None,
                "operator_id": int(operator.id),
                "response_time_seconds": None,
                "stats": None,
            },
        )
    logger.info(
        "sla/dismiss: operator %s closed %s pending SLA incident(s) of chat %s",
        operator.id,
        resolved_count,
        chat_id,
    )
    return {"ok": True, "chat_id": int(chat.id), "resolved_count": resolved_count}


# ---------------------------------------------------------------------------
# CR-12 — internal per-chat notes (operators only, never sent to the client)
# ---------------------------------------------------------------------------


@router.get(
    "/{chat_id}/notes",
    response_model=ChatNoteListOut,
    status_code=status.HTTP_200_OK,
    summary="List the internal comments of one chat",
)
async def list_chat_notes(
    chat_id: int,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> ChatNoteListOut:
    """Return the chat's internal notes, oldest first.

    Notes are operator-side context only: they never reach Telegram or the
    Chatwoot mirror, and every signed-in operator sees them all (merchant
    chats). A note on a private «Коллеги» conversation stays with its members.
    """
    chat = await get_chat(db, chat_id)
    await assert_chat_access(db, chat, operator)
    rows = (
        await db.execute(
            select(ChatNote).where(ChatNote.chat_id == int(chat_id)).order_by(ChatNote.id.asc())
        )
    ).scalars().all()
    return ChatNoteListOut(items=[ChatNoteOut.from_orm_note(row) for row in rows])


@router.post(
    "/{chat_id}/notes",
    response_model=ChatNoteOut,
    status_code=status.HTTP_201_CREATED,
    summary="Add one internal comment to a chat",
)
async def create_chat_note(
    chat_id: int,
    payload: ChatNoteCreateRequest,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> ChatNoteOut:
    """Store one internal note and broadcast ``CHAT_NOTE`` to every desk.

    The note never leaves the CRM: no Telegram send, no Chatwoot mirror.

    SMART-CLAIM: a note is operator work on the chat — an unassigned merchant
    chat is claimed for the author exactly like a send or a reaction would.
    """
    chat = await get_chat(db, chat_id)
    await assert_chat_access(db, chat, operator)
    # SMART-CLAIM — an internal note is real work on the case: the unassigned
    # merchant chat becomes the author's (never steals a colleague's chat).
    claimed = await claim_chat(db, chat, operator)
    note = ChatNote(
        chat_id=int(chat.id),
        operator_id=int(operator.id),
        author_name=getattr(operator, "display_name", None) or getattr(operator, "username", "") or "operator",
        text=payload.text,
    )
    db.add(note)
    await db.commit()
    await db.refresh(note)
    item = ChatNoteOut.from_orm_note(note)
    await safe_broadcast("CHAT_NOTE", item.model_dump(mode="json"))
    logger.info("internal note %s added to chat %s by operator %s", note.id, chat_id, operator.id)
    return item


@router.delete(
    "/{chat_id}/notes/{note_id}",
    response_model=ReadOut,
    status_code=status.HTTP_200_OK,
    summary="Delete one internal comment",
    responses={
        403: {"description": "Only the author or a supervisor may delete a note"},
        404: {"description": "Unknown chat or note"},
    },
)
async def delete_chat_note(
    chat_id: int,
    note_id: int,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> ReadOut:
    """Delete a note: the author or a supervisor, nobody else."""
    chat = await get_chat(db, chat_id)
    await assert_chat_access(db, chat, operator)
    note = (
        await db.execute(
            select(ChatNote).where(ChatNote.id == int(note_id), ChatNote.chat_id == int(chat_id))
        )
    ).scalar_one_or_none()
    if note is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Note not found")

    if note.operator_id != int(operator.id) and not is_supervisor(operator):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the author or a supervisor can delete a note",
        )

    await db.delete(note)
    await db.commit()
    await safe_broadcast("CHAT_NOTE_DELETED", {"chat_id": int(chat_id), "id": int(note_id)})
    logger.info("internal note %s deleted from chat %s by operator %s", note_id, chat_id, operator.id)
    return ReadOut.model_validate({"ok": True})


@router.post(
    "/{chat_id}/typing",
    response_model=dict[str, Any],
    status_code=status.HTTP_200_OK,
    summary="Acquire or release the per-chat typing lock",
)
async def set_typing(
    chat_id: int,
    payload: TypingRequest,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> dict[str, Any]:
    """Delegate to ``typing.handle_typing_event`` and report the current holder.

    The service already broadcasts ``TYPING_LOCK`` / ``TYPING_UNLOCK``; this
    route only translates its verdict into the §3.5 body.
    """
    chat = await get_chat(db, chat_id)
    # H12: non-members / non-assignees must not hold the typing lock.
    await assert_chat_access(db, chat, operator)

    action = str(getattr(payload.action, "value", payload.action)).lower()
    if action not in {"start", "stop"}:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Invalid typing action: {action!r} (expected start or stop)",
        )

    result = await handle_typing_event(operator, chat_id, action)
    locked_by = result.get("locked_by") if isinstance(result, dict) else None
    # ``ok`` must mirror the service verdict: False means a *different* operator
    # already holds the lock, and the client must not treat that as success.
    granted = bool(result.get("ok", True)) if isinstance(result, dict) else True
    logger.debug(
        "typing %s on chat %s by operator %s -> ok=%s locked_by=%s",
        action,
        chat_id,
        operator.id,
        granted,
        locked_by,
    )
    return {"ok": granted, "locked_by": locked_by}


@router.post(
    "/{chat_id}/typing/stop",
    response_model=dict[str, Any],
    status_code=status.HTTP_200_OK,
    summary="Release the per-chat typing lock (desk compatibility alias)",
)
async def stop_typing(
    chat_id: int,
    operator: Annotated[Operator, Depends(get_current_operator)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> dict[str, Any]:
    """Same as ``POST .../typing`` with ``{"action":"stop"}``; empty bodies are valid."""
    return await set_typing(chat_id, TypingRequest(action="stop"), operator, db)
