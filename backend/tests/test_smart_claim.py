"""SMART-CLAIM — opening a chat never claims it; the claim follows real work.

The old CR-10 rule turned ``POST /api/chats/{id}/read`` into a queue claim:
merely CLICKING a chat to read it yanked it into the operator's
``Assigned to Me``. The desk now works the other way round:

* ``mark_read`` only clears ``unread_count`` (``claimed: false``);
* the claim lands on the first REAL action — a send, an attachment upload, a
  forward, a reaction or an internal note;
* ``POST /api/chats/{id}/assign`` lets a plain operator take the chat
  (``operator_id == me``) AND release it (``operator_id == null`` when the chat
  is theirs); assigning to a third operator is still supervisor-only.

The HTTP layer is the real FastAPI app over the sqlite shim, exactly like
``test_chat_bots.py``.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import httpx
import pytest
import pytest_asyncio

_BACKEND = Path(__file__).resolve().parents[1]
if str(_BACKEND) not in sys.path:
    sys.path.insert(0, str(_BACKEND))

from app.database import get_db  # noqa: E402
from app.main import app  # noqa: E402
from app.models import (  # noqa: E402
    AppSettings,
    ChatNote,
    GroupChat,
    GroupMessage,
    InternalChatMember,
    MediaAttachment,
    MessageEdit,
    MessageReaction,
    Operator,
    SLAIncident,
)
from app.security import create_access_token, hash_password  # noqa: E402
from tests._sqlite_session import SqliteSession  # noqa: E402

MODELS = [
    Operator,
    GroupChat,
    GroupMessage,
    InternalChatMember,
    SLAIncident,
    MessageReaction,
    MediaAttachment,
    AppSettings,
    ChatNote,
    MessageEdit,
]

OPERATOR_ID = 1
COLLEAGUE_ID = 2
CHAT_ID = 7
TS = "2026-01-01"


@pytest.fixture()
def db() -> Any:
    session = SqliteSession(MODELS)
    for operator_id, username in ((OPERATOR_ID, "op1"), (COLLEAGUE_ID, "op2")):
        session.add(
            "operators",
            id=operator_id,
            username=username,
            display_name=f"Operator {operator_id}",
            password_hash=hash_password("Operator!2026"),
            role="OPERATOR",
            shift_status="OFFLINE",
            is_active=1,
            is_online_ws=0,
            sla_target_seconds=300,
            created_at=f"{TS} 00:00:00",
            updated_at=f"{TS} 00:00:00",
        )
    session.add(
        "group_chats",
        id=CHAT_ID,
        tg_chat_id=-100999,
        title="Merchant Smart",
        unread_count=3,
        kind="TELEGRAM",
        created_at=f"{TS} 00:00:00",
        updated_at=f"{TS} 00:00:00",
    )
    session.add(
        "group_messages",
        id=101,
        chat_id=CHAT_ID,
        tg_msg_id=9001,
        sender_type="CLIENT",
        sender_operator_id=None,
        sender_name="Jane",
        sender_username=None,
        sender_tg_id=None,
        text="where is my payout?",
        is_deleted_in_tg=0,
        created_at=f"{TS} 00:01:00",
        updated_at=f"{TS} 00:01:00",
    )
    try:
        yield session
    finally:
        session.conn.close()


@pytest_asyncio.fixture()
async def client(db: Any) -> Any:
    async def _override() -> Any:
        yield db

    app.dependency_overrides[get_db] = _override
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://crm.test") as http:
        yield http
    app.dependency_overrides.pop(get_db, None)


def headers(operator_id: int = OPERATOR_ID) -> dict[str, str]:
    return {"Authorization": f"Bearer {create_access_token(operator_id, username=f'op{operator_id}', role='OPERATOR')}"}


def _assigned(db: Any) -> int | None:
    row = db.conn.execute("SELECT assigned_operator_id FROM group_chats WHERE id = ?", (CHAT_ID,)).fetchone()
    return None if row is None or row[0] is None else int(row[0])


# ------------------------------------------------------------------ mark_read


async def test_mark_read_does_not_claim_an_unassigned_chat(client: Any, db: Any) -> None:
    """Reading is browsing, not working: the chat stays in the shared queue."""
    response = await client.post(f"/api/chats/{CHAT_ID}/read", headers=headers())

    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["unread_count"] == 0
    assert body["claimed"] is False, "opening a chat must never claim it"
    assert _assigned(db) is None


async def test_mark_read_refuses_a_colleagues_chat(client: Any, db: Any) -> None:
    """H12: plain operators cannot touch a colleague's Active chat (even mark-read)."""
    db.conn.execute(
        "UPDATE group_chats SET assigned_operator_id = ? WHERE id = ?", (COLLEAGUE_ID, CHAT_ID)
    )
    response = await client.post(f"/api/chats/{CHAT_ID}/read", headers=headers())

    assert response.status_code == 403
    assert _assigned(db) == COLLEAGUE_ID


# ------------------------------------------------------------------ assign


async def test_plain_operator_can_self_assign(client: Any, db: Any) -> None:
    """The «Взять себе» button: a plain operator assigns the chat to themselves."""
    response = await client.post(
        f"/api/chats/{CHAT_ID}/assign", headers=headers(), json={"operator_id": OPERATOR_ID}
    )

    assert response.status_code == 200
    assert _assigned(db) == OPERATOR_ID


async def test_plain_operator_cannot_takeover_a_colleagues_chat(client: Any, db: Any) -> None:
    """H12: «Забрать чат» is supervisor/admin only — plain operators get 403."""
    db.conn.execute(
        "UPDATE group_chats SET assigned_operator_id = ? WHERE id = ?", (COLLEAGUE_ID, CHAT_ID)
    )

    response = await client.post(
        f"/api/chats/{CHAT_ID}/assign", headers=headers(), json={"operator_id": OPERATOR_ID}
    )

    assert response.status_code == 403, response.text
    assert _assigned(db) == COLLEAGUE_ID


async def test_plain_operator_can_release_their_own_chat(client: Any, db: Any) -> None:
    """The «Снять с себя» button: the owner may return the chat to the queue."""
    db.conn.execute(
        "UPDATE group_chats SET assigned_operator_id = ? WHERE id = ?", (OPERATOR_ID, CHAT_ID)
    )

    response = await client.post(
        f"/api/chats/{CHAT_ID}/assign", headers=headers(), json={"operator_id": None}
    )

    assert response.status_code == 200
    assert _assigned(db) is None, "the chat must be back in the shared queue"


async def test_plain_operator_cannot_release_a_colleagues_chat(client: Any, db: Any) -> None:
    db.conn.execute(
        "UPDATE group_chats SET assigned_operator_id = ? WHERE id = ?", (COLLEAGUE_ID, CHAT_ID)
    )

    response = await client.post(
        f"/api/chats/{CHAT_ID}/assign", headers=headers(), json={"operator_id": None}
    )

    assert response.status_code == 403
    assert _assigned(db) == COLLEAGUE_ID


async def test_plain_operator_cannot_assign_to_a_third_operator(client: Any, db: Any) -> None:
    response = await client.post(
        f"/api/chats/{CHAT_ID}/assign", headers=headers(), json={"operator_id": COLLEAGUE_ID}
    )

    assert response.status_code == 403
    assert _assigned(db) is None


# ------------------------------------------------------------------ auto-claims


async def test_send_message_claims_the_unassigned_chat(client: Any, db: Any) -> None:
    """A reply is real work: the chat becomes the sender's."""
    response = await client.post(
        f"/api/chats/{CHAT_ID}/messages",
        headers=headers(),
        json={"text": "checking now", "client_nonce": "nonce-send-1"},
    )

    assert response.status_code == 201, response.text
    assert _assigned(db) == OPERATOR_ID


async def test_send_message_does_not_steal_a_colleagues_chat(client: Any, db: Any) -> None:
    """Turn Lock S4 — a colleague's Active chat rejects send with 409."""
    db.conn.execute(
        "UPDATE group_chats SET assigned_operator_id = ? WHERE id = ?", (COLLEAGUE_ID, CHAT_ID)
    )

    response = await client.post(
        f"/api/chats/{CHAT_ID}/messages",
        headers=headers(),
        json={"text": "checking now", "client_nonce": "nonce-send-2"},
    )

    assert response.status_code == 409, response.text
    body = response.json()
    detail = body.get("detail")
    if isinstance(detail, dict):
        assert detail.get("assigned_operator_id") == COLLEAGUE_ID
        assert detail.get("locked_by")
    assert _assigned(db) == COLLEAGUE_ID


async def test_upload_claims_the_unassigned_chat(client: Any, db: Any) -> None:
    response = await client.post(
        f"/api/chats/{CHAT_ID}/attachments",
        headers=headers(),
        files={"files": ("receipt.pdf", b"%PDF-1.4 fake", "application/pdf")},
        data={"text": "receipt", "client_nonce": "nonce-upload-1"},
    )

    assert response.status_code == 201, response.text
    assert _assigned(db) == OPERATOR_ID


async def test_internal_note_claims_the_unassigned_chat(client: Any, db: Any) -> None:
    response = await client.post(
        f"/api/chats/{CHAT_ID}/notes", headers=headers(), json={"text": "duplicate payout request"}
    )

    assert response.status_code == 201, response.text
    assert _assigned(db) == OPERATOR_ID


async def test_reaction_claims_the_unassigned_chat(client: Any, db: Any) -> None:
    """Dropping 👀 on a message is taking the case into review — it claims."""
    response = await client.put(
        "/api/messages/101/reaction", headers=headers(), json={"emoji": "👀"}
    )

    assert response.status_code == 200, response.text
    assert _assigned(db) == OPERATOR_ID
