<img src="./assets/banner.svg" width="100%" alt="tg-desk-crm">

**English** · [Русский](README.md) · [Azərbaycan](README_AZ.md)

<div align="center">

# 💬 TG-Desk CRM

**Internal B2B operations Telegram CRM for a merchant support team**

One corporate Telegram account → one managed operator workstation

[![Python](https://img.shields.io/badge/Python-3.12-3776AB?style=for-the-badge&logo=python&logoColor=white)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115-009688?style=for-the-badge&logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![React](https://img.shields.io/badge/React-18-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?style=for-the-badge&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Redis](https://img.shields.io/badge/Redis-7-DC382D?style=for-the-badge&logo=redis&logoColor=white)](https://redis.io/)
[![Telethon](https://img.shields.io/badge/Telethon-MTProto-2CA5E0?style=for-the-badge&logo=telegram&logoColor=white)](https://docs.telethon.dev/)

[![Tests](https://img.shields.io/badge/tests-189_passing-3fb950?style=for-the-badge)](#-quality-checks)
[![Status](https://img.shields.io/badge/status-production_ready-3fb950?style=for-the-badge)](#)
[![License](https://img.shields.io/badge/license-internal-blue?style=for-the-badge)](#)

</div>

---

## 🎯 Why this exists

Merchants write in Telegram, and support drowns in one shared account: it is unclear who took a chat, who replied, who breached SLA, and whether a message was lost after the customer deleted it on their side.

**TG-Desk CRM** turns one Telegram account into a workstation you can run:

- 👥 operators see a **shared queue** and do not get in each other's way;
- ⏱️ a supervisor **watches response time** through the SLA engine;
- 🔍 any message is found **in seconds** with global search;
- 🛡️ the conversation **is not lost**, even if the customer deleted it on their side.

---

## 📸 Interface

<div align="center">

### 🔐 Sign-in

![Sign-in screen](docs/screenshots/01-login.png)

### 💻 Operator workstation

![Operator workstation](docs/screenshots/02-operator-desk.png)

</div>

<table>
<tr>
<td width="50%">

### 😂 Live reactions

![Reactions](docs/screenshots/03-reactions.png)

</td>
<td width="50%">

### 🔍 Global search (Ctrl+K)

![Search](docs/screenshots/04-search.png)

</td>
</tr>
<tr>
<td width="50%">

### ⬆️⬇️ History navigation

![Scroll](docs/screenshots/05-scroll.png)

</td>
<td width="50%">

### ⏱️ SLA settings

![SLA settings](docs/screenshots/06-sla-settings.png)

</td>
</tr>
</table>

---

## ✨ Features

### 💻 Operator workstation

| | Feature | What you get |
|:---:|---|---|
| 📋 | **Shared chat queue** | Groups, customers, and bots in one list, with All / Mine / On fire filters |
| ⏱️ | **SLA timer on every chat** | You can see how long is left before a breach, before it happens |
| 🔒 | **Double-reply protection** | `TYPING_LOCK` — if a colleague is already typing in the chat, you will know |
| 🏷️ | **“Sent by: op” attribution** | Every outgoing message shows who actually replied |
| 💬 | **Quoted replies** | Native Telegram quoting, with a jump to the original message |
| 🖼️ | **Media both ways** | Photos, documents, and video — send and receive, with previews |
| 😂 | **Live reactions** | 6 emoji, drawn in ~40 ms and mirrored to Telegram |
| 🗑️ | **Message deletion** | Delete in the CRM and mirror it to Telegram; a grey trace stays in the CRM |
| ✏️ | **Editing** | Edit your own messages, with an asymmetric change history |
| ↪️ | **Forwarding** | Move messages between chats and keep the author |
| ⚡ | **Quick replies** | Editable templates: create, edit, and reorder them from the interface |
| 🔍 | **Global search** | `Ctrl+K` — search every chat at once, with highlighting and a jump to the message |
| ⬆️ | **History navigation** | Up/down buttons, and auto-scroll to new messages when a chat opens |

### 👔 Supervisor panel

- ⏱️ **SLA settings** — enable it, set the response target in seconds, reset the counter when an operator replies
- 👥 **Operator management** — roles, shifts, permissions, personal SLA targets
- 🔑 **Telegram accounts** — connect accounts with session encryption
- 📜 **Audit log** — every action on settings and operators

### 🎭 Roles

| Role | Permissions |
|:---:|---|
| 👤 `OPERATOR` | Own chats, replies, reactions, quick replies |
| 👀 `SUPERVISOR` | Sees everyone and SLA settings in read-only mode, manages the queue |
| 👑 `ADMIN` | Full access, including settings and accounts |

---

## ⏱️ SLA engine

The core rule: **the clock runs from the customer's latest message, and an operator reply clears it**.

```text
Customer wrote ──► timer started ──► operator replied ──► timer closed
                        │                                      │
                        │ another message from the customer    │
                        └──► does NOT extend the deadline     │
                                                               ▼
                                        the next customer message
                                             starts a new countdown
```

The response target is set at three levels. The more specific one wins:

| Priority | Source | Where it is changed |
|:---:|---|---|
| 1️⃣ | Operator's personal target | `operators.sla_target_seconds` |
| 2️⃣ | Global target | `app_settings.sla_target_seconds` |
| 3️⃣ | Value from configuration | `BACKEND_SLA_SECONDS` |

---

## 🏗️ Architecture

```text
┌──────────────────────────────────────────────────────────────────┐
│  🎨 Frontend · React 18 + TypeScript strict + Zustand + Vite     │
│  Operator workstation and supervisor panel                       │
└────────────────────────────┬─────────────────────────────────────┘
                             │  REST /api  +  WebSocket /ws
┌────────────────────────────▼─────────────────────────────────────┐
│  ⚙️ Backend API · FastAPI + SQLAlchemy 2.0 (async)               │
│  Authentication · SLA engine · search · audit · WebSocket hub    │
└───────┬──────────────────────────────────┬───────────────────────┘
        │                                  │
┌───────▼────────┐              ┌──────────▼──────────────────────┐
│  🐘 PostgreSQL │              │  ⚡ Redis Pub/Sub               │
│  Chats, messages│             │  Event channels between layers  │
│  SLA, audit    │              └──────────┬──────────────────────┘
└────────────────┘                         │
                             ┌─────────────▼───────────────────────┐
                             │  📡 Telethon Worker · MTProto       │
                             │  Live Telegram session, media,      │
                             │  reactions, deletion, forwarding    │
                             └─────────────┬───────────────────────┘
                                           │
                                    ┌──────▼──────┐
                                    │ ✈️ Telegram │
                                    └─────────────┘
```

> 💡 **Why it is shaped this way.** The backend and the worker talk only through Redis, so they can be restarted independently, and if one goes down it does not take the other with it. Telegram stays the source of truth for delivery, but not for the data: if the worker is unavailable, the CRM keeps working.

### 📡 Event channels

| Direction | Channel | Purpose |
|:---:|---|---|
| Worker → Backend | `tg_incoming` | New message from Telegram |
| Worker → Backend | `tg_deleted` | The customer deleted a message |
| Worker → Backend | `tg_edits` | A message was edited |
| Worker → Backend | `tg_reactions` | Reactions changed |
| Worker → Backend | `tg_outgoing_ack` | Send acknowledgement |
| Backend → Worker | `tg_outgoing` | Send a message |
| Backend → Worker | `tg_forward` | Forward a message |
| Backend → Worker | `tg_reaction_out` | Add a reaction |
| Backend → Worker | `tg_delete_out` | Delete a message |

---

## 🛠️ Stack

| Layer | Technologies |
|:---:|---|
| 🎨 **Frontend** | React 18 · TypeScript (strict) · Zustand · Vite · Tailwind CSS · lucide-react |
| ⚙️ **Backend** | Python 3.12 · FastAPI · SQLAlchemy 2.0 async · asyncpg · Pydantic v2 · WebSocket |
| 🗄️ **Database** | PostgreSQL 16 (`pg_trgm` for search) · Redis 7 (Pub/Sub) |
| ✈️ **Telegram** | Telethon 1.37 (MTProto) · StringSession |
| 📦 **Infrastructure** | Docker Compose · Makefile + PowerShell scripts |

---

## 🚀 Quick start

**1️⃣ Configuration**

```bash
cp .env.example .env
```

**2️⃣ Database and Redis**

```bash
docker compose -f docker-compose.dev.yml up -d
```

**3️⃣ Dependencies**

```bash
python -m venv .venv
.venv/Scripts/pip install -r backend/requirements.txt
cd frontend && npm install && cd ..
```

**4️⃣ Schema and demo data**

```bash
python backend/migrate_v4.py
python backend/migrate_v5_delete_permission.py
python backend/seed.py
```

**5️⃣ Run it (three terminals)**

```bash
# Terminal 1 — API
cd backend && python -m uvicorn app.main:app --port 8000

# Terminal 2 — Telegram worker
cd telethon_worker && python worker.py

# Terminal 3 — interface
cd frontend && npm run dev
```

🎉 Open **http://localhost:5173**

### 🔑 Sign-in accounts

| Login | Password | Role | Access |
|:---:|:---:|:---:|---|
| `op1` … `op10` | `operator123` | 👤 Operator | Workstation |
| `supervisor` | `admin123` | 👀 Supervisor | Queue + SLA (read-only) |
| `admin` | `admin123` | 👑 Administrator | Everything, `/admin` panel |

> ⚠️ **Before a public deployment**, change `BACKEND_SECRET_KEY` and the passwords, and set real `TG_API_ID` / `TG_API_HASH` from [my.telegram.org](https://my.telegram.org).

---

## ✅ Quality checks

The project ships with checks you can run. They call the **live API and the database** instead of replacing them with mocks.

```bash
# Unit tests
cd backend         && pytest -q      # 86 tests
cd telethon_worker && pytest -q      # 103 tests

# End-to-end checks on a running stand
python backend/verify_e2e.py              # core scenarios
python backend/verify_v3.py               # forwarding and edit history
python backend/verify_v5_search_sla.py    # search and SLA settings
python backend/verify_v5_sla_rule.py      # SLA reset rule
python backend/verify_v5_delete_live.py   # message deletion
python backend/verify_quick_replies_live.py
```

| Suite | Coverage | Status |
|---|---|:---:|
| `backend` · `pytest` | API, schemas, security, SLA | ✅ 86 |
| `telethon_worker` · `pytest` | MTProto, media, reactions, deletion | ✅ 103 |
| End-to-end scenarios | The full path of a message | ✅ 28/28 |
| Forwarding and edits | V3 | ✅ 26/26 |
| Search and SLA | V5 | ✅ 19/19 |
| SLA reset rule | V5 | ✅ 11/11 |
| Message deletion | V5 | ✅ 26/26 |
| Quick replies | V5 | ✅ 35/35 |
| UI (Playwright) | Deletion, search, SLA, scrolling | ✅ 99/99 |

---

## 📁 Structure

```text
📦 tg-desk-crm
├── ⚙️ backend/
│   ├── app/
│   │   ├── models.py          models and database constraints
│   │   ├── schemas.py         API contracts
│   │   ├── routers/           HTTP endpoints
│   │   ├── services/          domain logic (SLA, search, deletion…)
│   │   └── background.py      background tasks and the event bus
│   ├── tests/                 unit tests
│   ├── migrate_*.py           idempotent migrations
│   └── seed.py                demo data
├── 🎨 frontend/
│   └── src/
│       ├── components/        operator interface
│       ├── pages/             supervisor panel
│       ├── store/             state (Zustand)
│       └── lib/               API client and types
├── 📡 telethon_worker/
│   └── worker.py              bridge to Telegram over MTProto
├── 📸 docs/screenshots/       images for this file
├── 📜 CONTRACTS*.md           project contracts
└── 🐳 docker-compose.dev.yml
```

---

## 📜 Project contracts

Development followed a sequence of fixed contracts. They live in the repository and describe the exact requirements for the API, the data, and the invariants:

| File | Contents |
|---|---|
| 📄 [`CONTRACTS.md`](CONTRACTS.md) | Core: chats, messages, SLA, authentication |
| 📄 [`CONTRACTS_V2.md`](CONTRACTS_V2.md) | Media, reactions, bots, administration |
| 📄 [`CONTRACTS_V3.md`](CONTRACTS_V3.md) | Forwarding and edit history |
| 📄 [`CONTRACTS_V4.md`](CONTRACTS_V4.md) | Two-way reactions |
| 📄 [`CONTRACTS_V5.md`](CONTRACTS_V5.md) | Deletion, SLA settings, quick replies, search |

---

## ⚠️ Limitations

- 🏢 Built for **one corporate Telegram account**. Multi-account support is designed in, but it has not been tested in production
- 🔍 Search runs over loaded messages with `pg_trgm` indexes. An archive deeper than the pagination limit is not indexed
- 💾 Media is stored on the local disk — a cluster needs object storage
- 🗃️ The database schema is updated by idempotent `migrate_*.py` scripts, without Alembic

---

## 🔒 Security

- 🔐 Passwords are bcrypt. Tokens are JWTs with a limited lifetime
- 🛡️ Telegram sessions are encrypted at rest (Fernet)
- 👮 Roles are checked at the endpoint level, not only in the interface
- 📜 Every action on settings and operators goes into the audit log
- 🙈 `.env`, sessions, and media are kept out of the repository by `.gitignore`

---

<div align="center">

**Built for a merchant support team** 💙

<sub>Internal tool. Not an official Telegram product.</sub>

</div>
