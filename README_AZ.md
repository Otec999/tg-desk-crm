<img src="./assets/banner.svg" width="100%" alt="tg-desk-crm">

[English](README_EN.md) · [Русский](README.md) · **Azərbaycan**

<div align="center">

# 💬 TG-Desk CRM

**Tacir dəstək komandası üçün daxili B2B əməliyyat Telegram CRM-i**

Bir korporativ Telegram hesabı → bir idarə olunan operator iş yeri

[![Python](https://img.shields.io/badge/Python-3.12-3776AB?style=for-the-badge&logo=python&logoColor=white)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115-009688?style=for-the-badge&logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![React](https://img.shields.io/badge/React-18-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?style=for-the-badge&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Redis](https://img.shields.io/badge/Redis-7-DC382D?style=for-the-badge&logo=redis&logoColor=white)](https://redis.io/)
[![Telethon](https://img.shields.io/badge/Telethon-MTProto-2CA5E0?style=for-the-badge&logo=telegram&logoColor=white)](https://docs.telethon.dev/)

[![Tests](https://img.shields.io/badge/tests-189_passing-3fb950?style=for-the-badge)](#-keyfiyyət-yoxlaması)
[![Status](https://img.shields.io/badge/status-production_ready-3fb950?style=for-the-badge)](#)
[![License](https://img.shields.io/badge/license-internal-blue?style=for-the-badge)](#)

</div>

---

## 🎯 Bu nə üçün lazımdır

Tacirlər Telegramda yazır, dəstək isə bir ümumi hesabın içində itib: kimin çatı götürdüyü, kimin cavab yazdığı, kimin SLA-nı pozduğu bilinmir. Müştəri mesajı öz tərəfində sildikdən sonra onun itib-itmədiyi də aydın olmur.

**TG-Desk CRM** bir Telegram hesabını idarə olunan iş yerinə çevirir:

- 👥 operatorlar **ümumi növbəni** görür və bir-birinə mane olmur;
- ⏱️ rəhbər **cavab sürətini** SLA mühərriki ilə izləyir;
- 🔍 istənilən mesaj qlobal axtarışla **saniyələr içində** tapılır;
- 🛡️ yazışma **itmir**, hətta müştəri onu öz tərəfində silsə belə.

---

## 📸 İnterfeys

<div align="center">

### 🔐 Sistemə giriş

![Giriş ekranı](docs/screenshots/01-login.png)

### 💻 Operatorun iş yeri

![Operatorun iş yeri](docs/screenshots/02-operator-desk.png)

</div>

<table>
<tr>
<td width="50%">

### 😂 Real vaxtda reaksiyalar

![Reaksiyalar](docs/screenshots/03-reactions.png)

</td>
<td width="50%">

### 🔍 Qlobal axtarış (Ctrl+K)

![Axtarış](docs/screenshots/04-search.png)

</td>
</tr>
<tr>
<td width="50%">

### ⬆️⬇️ Tarixçə üzrə naviqasiya

![Sürüşdürmə](docs/screenshots/05-scroll.png)

</td>
<td width="50%">

### ⏱️ SLA ayarları

![SLA ayarları](docs/screenshots/06-sla-settings.png)

</td>
</tr>
</table>

---

## ✨ İmkanlar

### 💻 Operatorun iş yeri

| | İmkan | Nə verir |
|:---:|---|---|
| 📋 | **Çatların ümumi növbəsi** | Qruplar, müştərilər və botlar bir siyahıda; «Hamısı / Mənimkilər / Yananlar» filtrləri |
| ⏱️ | **Hər çatda SLA taymeri** | Pozuntu baş verməmişdən əvvəl nə qədər vaxt qaldığı görünür |
| 🔒 | **İkiqat cavabdan qorunma** | `TYPING_LOCK` — həmkarınız çatda artıq yazırsa, bunu görürsünüz |
| 🏷️ | **«Sent by: op» aidiyyəti** | Hər gedən mesajın altında kimin cavab yazdığı görünür |
| 💬 | **Sitatla cavablar** | Telegramın öz sitatı və ilkin mesaja keçid |
| 🖼️ | **Hər iki istiqamətdə media** | Foto, sənəd və video — önbaxışla göndərmə və qəbul |
| 😂 | **Real vaxtda reaksiyalar** | 6 emoji, təxminən 40 ms-də çəkilir və Telegramda əks olunur |
| 🗑️ | **Mesajların silinməsi** | CRM-dən silinmə Telegramda da əks olunur; CRM-də boz iz qalır |
| ✏️ | **Redaktə** | Öz mesajlarınızı düzəldirsiniz, dəyişikliklərin asimmetrik tarixçəsi ilə |
| ↪️ | **Yönləndirmə** | Mesajlar müəllif saxlanılmaqla çatlar arasında köçürülür |
| ⚡ | **Sürətli cavablar** | Şablonları birbaşa interfeysdən yaratmaq, düzəltmək və sıralamaq olur |
| 🔍 | **Qlobal axtarış** | `Ctrl+K` — bütün çatlar üzrə axtarış, vurğu və mesaja keçid |
| ⬆️ | **Tarixçə üzrə naviqasiya** | Yuxarı/aşağı düymələri və çat açılarkən yeni mesajlara avtomatik sürüşdürmə |

### 👔 Rəhbər paneli

- ⏱️ **SLA ayarları** — qoşma, cavab hədəfi saniyələrlə, operator cavab verdikdə sayğacın sıfırlanması
- 👥 **Operatorların idarə edilməsi** — rollar, iş növbələri, hüquqlar, fərdi SLA hədəfləri
- 🔑 **Telegram hesabları** — sessiyalar şifrələnmiş halda hesabların qoşulması
- 📜 **Audit jurnalı** — ayarlar və operatorlarla bağlı hər əməliyyat

### 🎭 Rollar

| Rol | Hüquqlar |
|:---:|---|
| 👤 `OPERATOR` | Öz çatları, cavablar, reaksiyalar, sürətli cavablar |
| 👀 `SUPERVISOR` | Hamını və SLA ayarlarını oxu rejimində görür, növbəni idarə edir |
| 👑 `ADMIN` | Ayarlar və hesablar daxil olmaqla tam giriş |

---

## ⏱️ SLA mühərriki

Əsas qayda: **sayma müştərinin son mesajından gedir, operatorun cavabı onu sıfırlayır**.

```text
Müştəri yazdı ──► taymer başladı ──► operator cavab verdi ──► taymer bağlandı
                        │                                      │
                        │ müştərinin təkrar mesajı             │
                        └──► son tarixi UZATMIR               │
                                                               ▼
                                        müştərinin növbəti mesajı
                                             yeni saymanı başladır
```

Cavab hədəfi üç səviyyədə qurulur. Daha konkret olan üstün gəlir:

| Prioritet | Mənbə | Harada dəyişdirilir |
|:---:|---|---|
| 1️⃣ | Operatorun fərdi hədəfi | `operators.sla_target_seconds` |
| 2️⃣ | Qlobal hədəf | `app_settings.sla_target_seconds` |
| 3️⃣ | Konfiqurasiyadakı dəyər | `BACKEND_SLA_SECONDS` |

---

## 🏗️ Arxitektura

```text
┌──────────────────────────────────────────────────────────────────┐
│  🎨 Frontend · React 18 + TypeScript strict + Zustand + Vite     │
│  Operator iş yeri və rəhbər paneli                               │
└────────────────────────────┬─────────────────────────────────────┘
                             │  REST /api  +  WebSocket /ws
┌────────────────────────────▼─────────────────────────────────────┐
│  ⚙️ Backend API · FastAPI + SQLAlchemy 2.0 (async)               │
│  Autentifikasiya · SLA mühərriki · axtarış · audit · WebSocket   │
└───────┬──────────────────────────────────┬───────────────────────┘
        │                                  │
┌───────▼────────┐              ┌──────────▼──────────────────────┐
│  🐘 PostgreSQL │              │  ⚡ Redis Pub/Sub               │
│  Çatlar, mesajlar│            │  Qatlar arasında hadisə kanalları│
│  SLA, audit    │              └──────────┬──────────────────────┘
└────────────────┘                         │
                             ┌─────────────▼───────────────────────┐
                             │  📡 Telethon Worker · MTProto       │
                             │  Canlı Telegram sessiyası, media,   │
                             │  reaksiyalar, silmə, yönləndirmə    │
                             └─────────────┬───────────────────────┘
                                           │
                                    ┌──────▼──────┐
                                    │ ✈️ Telegram │
                                    └─────────────┘
```

> 💡 **Niyə belədir.** Backend və worker yalnız Redis vasitəsilə danışır: onları ayrı-ayrılıqda yenidən başlatmaq olur, birinin dayanması digərini aparmır. Telegram çatdırılma üçün həqiqət mənbəyi olaraq qalır, verilənlər üçün yox. Worker əlçatan olmayanda CRM işləməyə davam edir.

### 📡 Hadisə kanalları

| İstiqamət | Kanal | Təyinat |
|:---:|---|---|
| Worker → Backend | `tg_incoming` | Telegramdan yeni mesaj |
| Worker → Backend | `tg_deleted` | Müştəri mesajı silib |
| Worker → Backend | `tg_edits` | Mesaj redaktə olunub |
| Worker → Backend | `tg_reactions` | Reaksiyalar dəyişib |
| Worker → Backend | `tg_outgoing_ack` | Göndərmənin təsdiqi |
| Backend → Worker | `tg_outgoing` | Mesaj göndərmək |
| Backend → Worker | `tg_forward` | Mesajı yönləndirmək |
| Backend → Worker | `tg_reaction_out` | Reaksiya qoymaq |
| Backend → Worker | `tg_delete_out` | Mesajı silmək |

---

## 🛠️ Texnologiyalar

| Qat | Texnologiyalar |
|:---:|---|
| 🎨 **Frontend** | React 18 · TypeScript (strict) · Zustand · Vite · Tailwind CSS · lucide-react |
| ⚙️ **Backend** | Python 3.12 · FastAPI · SQLAlchemy 2.0 async · asyncpg · Pydantic v2 · WebSocket |
| 🗄️ **Baza** | PostgreSQL 16 (axtarış üçün `pg_trgm`) · Redis 7 (Pub/Sub) |
| ✈️ **Telegram** | Telethon 1.37 (MTProto) · StringSession |
| 📦 **İnfrastruktur** | Docker Compose · Makefile + PowerShell skriptləri |

---

## 🚀 Tez başlanğıc

**1️⃣ Konfiqurasiya**

```bash
cp .env.example .env
```

**2️⃣ Baza və Redis**

```bash
docker compose -f docker-compose.dev.yml up -d
```

**3️⃣ Asılılıqlar**

```bash
python -m venv .venv
.venv/Scripts/pip install -r backend/requirements.txt
cd frontend && npm install && cd ..
```

**4️⃣ Sxem və demo verilənlər**

```bash
python backend/migrate_v4.py
python backend/migrate_v5_delete_permission.py
python backend/seed.py
```

**5️⃣ İşə salma (üç terminal)**

```bash
# Terminal 1 — API
cd backend && python -m uvicorn app.main:app --port 8000

# Terminal 2 — Telegram worker
cd telethon_worker && python worker.py

# Terminal 3 — interfeys
cd frontend && npm run dev
```

🎉 **http://localhost:5173** ünvanını açın

### 🔑 Giriş hesabları

| Login | Şifrə | Rol | Giriş |
|:---:|:---:|:---:|---|
| `op1` … `op10` | `operator123` | 👤 Operator | İş yeri |
| `supervisor` | `admin123` | 👀 Supervayzer | Növbə + SLA (oxu) |
| `admin` | `admin123` | 👑 Administrator | Hər şey, `/admin` paneli |

> ⚠️ **İctimai yerləşdirmədən əvvəl** `BACKEND_SECRET_KEY`-i və şifrələri dəyişin, [my.telegram.org](https://my.telegram.org) ünvanından real `TG_API_ID` / `TG_API_HASH` yazın.

---

## ✅ Keyfiyyət yoxlaması

Layihə icra olunan yoxlama dəstləri ilə gəlir. Onlar **canlı API-yə və bazaya** gedir, onları moklarla əvəz etmir.

```bash
# Modul testləri
cd backend         && pytest -q      # 86 test
cd telethon_worker && pytest -q      # 103 test

# İşlək stenddə ucdan-uca yoxlamalar
python backend/verify_e2e.py              # əsas ssenarilər
python backend/verify_v3.py               # yönləndirmə və düzəliş tarixçəsi
python backend/verify_v5_search_sla.py    # axtarış və SLA ayarları
python backend/verify_v5_sla_rule.py      # SLA-nın sıfırlanma qaydası
python backend/verify_v5_delete_live.py   # mesajların silinməsi
python backend/verify_quick_replies_live.py
```

| Dəst | Əhatə | Status |
|---|---|:---:|
| `backend` · `pytest` | API, sxemlər, təhlükəsizlik, SLA | ✅ 86 |
| `telethon_worker` · `pytest` | MTProto, media, reaksiyalar, silmə | ✅ 103 |
| Ucdan-uca ssenarilər | Mesajın tam yolu | ✅ 28/28 |
| Yönləndirmə və düzəlişlər | V3 | ✅ 26/26 |
| Axtarış və SLA | V5 | ✅ 19/19 |
| SLA-nın sıfırlanma qaydası | V5 | ✅ 11/11 |
| Mesajların silinməsi | V5 | ✅ 26/26 |
| Sürətli cavablar | V5 | ✅ 35/35 |
| UI (Playwright) | Silmə, axtarış, SLA, sürüşdürmə | ✅ 99/99 |

---

## 📁 Struktur

```text
📦 tg-desk-crm
├── ⚙️ backend/
│   ├── app/
│   │   ├── models.py          modellər və verilənlər bazası məhdudiyyətləri
│   │   ├── schemas.py         API müqavilələri
│   │   ├── routers/           HTTP endpoint-ləri
│   │   ├── services/          domen məntiqi (SLA, axtarış, silmə…)
│   │   └── background.py      fon tapşırıqları və hadisə şini
│   ├── tests/                 modul testləri
│   ├── migrate_*.py           idempotent miqrasiyalar
│   └── seed.py                demo verilənlər
├── 🎨 frontend/
│   └── src/
│       ├── components/        operator interfeysi
│       ├── pages/             rəhbər paneli
│       ├── store/             vəziyyət (Zustand)
│       └── lib/               API müştərisi və tiplər
├── 📡 telethon_worker/
│   └── worker.py              MTProto ilə Telegram körpüsü
├── 📸 docs/screenshots/       bu fayl üçün şəkillər
├── 📜 CONTRACTS*.md           layihə müqavilələri
└── 🐳 docker-compose.dev.yml
```

---

## 📜 Layihə müqavilələri

İşlənmə dəyişməz müqavilələrin ardıcıllığı ilə aparılıb. Onlar repozitoriyadadır və API, verilənlər və invariantlar üçün dəqiq tələbləri təsvir edir:

| Fayl | Məzmun |
|---|---|
| 📄 [`CONTRACTS.md`](CONTRACTS.md) | Nüvə: çatlar, mesajlar, SLA, autentifikasiya |
| 📄 [`CONTRACTS_V2.md`](CONTRACTS_V2.md) | Media, reaksiyalar, botlar, idarəetmə |
| 📄 [`CONTRACTS_V3.md`](CONTRACTS_V3.md) | Yönləndirmə və redaktə tarixçəsi |
| 📄 [`CONTRACTS_V4.md`](CONTRACTS_V4.md) | İkitərəfli reaksiyalar |
| 📄 [`CONTRACTS_V5.md`](CONTRACTS_V5.md) | Silmə, SLA ayarları, sürətli cavablar, axtarış |

---

## ⚠️ Məhdudiyyətlər

- 🏢 **Bir korporativ Telegram hesabı** üçün nəzərdə tutulub. Çoxhesablı rejim qoyulub, amma production mühitində yoxlanılmayıb
- 🔍 Axtarış yüklənmiş mesajlar üzrə `pg_trgm` indeksləri ilə işləyir. Səhifələmə limitindən dərin arxiv indekslənmir
- 💾 Media lokal diskdə saxlanılır — klaster üçün obyekt saxlancı lazımdır
- 🗃️ Verilənlər bazasının sxemi Alembic olmadan `migrate_*.py` idempotent skriptləri ilə yenilənir

---

## 🔒 Təhlükəsizlik

- 🔐 Şifrələr bcrypt-dir, tokenlər isə ömrü məhdud JWT-dir
- 🛡️ Telegram sessiyaları saxlanılan vəziyyətdə şifrələnir (Fernet)
- 👮 Rollar yalnız interfeysdə yox, endpoint səviyyəsində yoxlanılır
- 📜 Ayarlar və operatorlarla bağlı bütün əməliyyatlar audit jurnalına düşür
- 🙈 `.env`, sessiyalar və media `.gitignore` ilə repozitoriyadan kənarda qalır

---

<div align="center">

**Tacir dəstək komandası üçün hazırlanıb** 💙

<sub>Daxili alətdir. Telegramın rəsmi məhsulu deyil.</sub>

</div>
