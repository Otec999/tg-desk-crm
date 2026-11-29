/**
 * Global CRM store (Zustand + immer-free immutable updates).
 *
 * Responsibilities
 * - Session lifecycle (login, token persistence, mock fallback).
 * - Chat list, message timelines, unread counters, assignment.
 * - SLA countdowns: a single 1s ticker interpolates every chat badge locally so
 *   the UI never depends on network cadence; `SLA_UPDATE` events re-anchor it.
 * - Collision lock (`TYPING_LOCK`) state per chat.
 * - Dual admin transaction lookup results + audit trail.
 * - CONTRACTS_V2 §3.1/§3.2/§4: media attachments, reactions (optimistic with
 *   rollback) and the `MESSAGE_MEDIA` / `MESSAGE_REACTION*` WebSocket frames.
 */

import { create } from "zustand";

import { ApiError, api, defaultMessageFlags, WS_BASE_URL } from "../lib/api";
import { callMedia } from "../lib/callMedia";
import { secondsUntil, uuid } from "../lib/format";
import {
  playIncomingChime,
  prime as primeChime,
  setChimeEnabled,
} from "../lib/notificationSound";
import {
  MOCK_CURRENT_OPERATOR,
  MOCK_OPERATORS,
  MOCK_SLA_STATS,
  createMockDataset,
} from "../lib/mockData";
import type {
  Attachment,
  CallSignalData,
  ChatBot,
  ChatFilter,
  ChatListItem,
  ChatNote,
  ConnectionState,
  DeskView,
  InternalCall,
  InternalChat,
  Message,
  MessageEdit,
  MessageKind,
  Operator,
  PersonalSlaStats,
  QuickReply,
  QuickReplyCreatePayload,
  QuickReplyUpdatePayload,
  ReactionSummary,
  RosterItem,
  SearchHit,
  SearchResponse,
  SearchSenderFilter,
  ShiftStatus,
  UiChatItem,
  ChatViewer,
  WsChatAssignedData,
  WsChatViewersData,
  WsEnvelope,
  WsMessageClientReadersData,
  WsMessageDeletedData,
  WsMessageEditedData,
  WsMessageForwardedData,
  WsMessageMediaData,
  WsMessageReactionData,
  WsMessageStatusData,
  WsNewMessageData,
  WsQuickRepliesUpdatedData,
  WsShiftChangedData,
  WsSlaResolvedData,
  WsSlaUpdateData,
  WsTypingLockData,
  WsTypingUnlockData,
  WebSearchRow,
} from "../lib/types";
import { MESSAGE_KINDS } from "../lib/types";
import { readPinnedChatIds, togglePinnedChatId } from "../lib/pinnedChats";
import { currentChatwootUid } from "../lib/session";
import { parseChatDeepLink } from "../lib/webChat";
import {
  QUICK_REPLY_BODY_MAX_LENGTH,
  QUICK_REPLY_CATEGORY_MAX_LENGTH,
  QUICK_REPLY_DEFAULT_CATEGORY,
  QUICK_REPLY_SHORTCUT_MAX_LENGTH,
  QUICK_REPLY_SHORTCUT_PATTERN,
  QUICK_REPLY_TITLE_MAX_LENGTH,
} from "../lib/types";
import type { WsClient } from "../lib/ws";
import { WsClient as WsClientImpl } from "../lib/ws";
import { useWebChatStore } from "./useWebChatStore";

const TOKEN_KEY = "tgdesk.token";
const OPERATOR_KEY = "tgdesk.operator";
/** task-20 — chime preference, `"1"` / `"0"`. Absent → enabled. */
const SOUND_KEY = "tgdesk.sound";
/** Mock is a build-time demo facility — never honour it in a production bundle. */
const FORCED_MOCK = import.meta.env.VITE_MOCK_MODE === "true" && !import.meta.env.PROD;

/** Mirrors the server-side typing lock TTL (CONTRACTS.md §5). */
const TYPING_LOCK_TTL_SECONDS = 15;

/** Telegram caption limit for a media message (CONTRACTS_V2 §3.1 → §2.1 `caption`). */
const MAX_MEDIA_CAPTION_LENGTH = 1024;

/* ------------------------------------------------- task-20 — sound chime */

/**
 * Read the persisted chime preference.
 *
 * Anything other than an explicit `"0"` counts as enabled: a missing key, a
 * cleared storage, or a corrupt value must not silently mute a dispatcher who
 * relies on the chime to notice an incoming message.
 *
 * Guarded because `localStorage` throws in private-mode Safari and in sandboxed
 * iframes — a preference read must never take down store initialisation.
 */
function readStoredSound(): boolean {
  try {
    const stored = window.localStorage.getItem(SOUND_KEY) !== "0";
    /* Синхронизируем модуль звука с сохранённым выбором при инициализации стора:
       иначе после перезагрузки страницы с выключенным звуком модуль остался бы
       в дефолтном `enabled = true` и звенел бы вопреки настройке. */
    setChimeEnabled(stored);
    return stored;
  } catch {
    return true;
  }
}

/**
 * Persist the chime preference and mirror it into the audio module.
 *
 * The module owns no persistence of its own — the store is the single source of
 * truth — so the two are written together here to keep them from drifting.
 */
function persistSound(value: boolean): void {
  setChimeEnabled(value);
  try {
    window.localStorage.setItem(SOUND_KEY, value ? "1" : "0");
  } catch {
    /* Storage unavailable: the toggle still works for this session. */
  }
}

/** Telegram plain-text limit — an edit cannot exceed what `edit_message` accepts. */
const MAX_EDIT_LENGTH = 4096;

/* ------------------------------------------------ CONTRACTS_V5 §5 — helpers */

/** Optimistic quick-reply ids are negative, mirroring the optimistic message convention. */
let optimisticQuickReplySeq = -1;

function nextOptimisticQuickReplyId(): number {
  const id = optimisticQuickReplySeq;
  optimisticQuickReplySeq -= 1;
  return id;
}

/** Server ordering (§5.1 `INDEX (is_active, sort_order)`): sort_order, then id. */
function sortQuickReplies(items: readonly QuickReply[]): QuickReply[] {
  return [...items].sort((left, right) => {
    if (left.sort_order !== right.sort_order) return left.sort_order - right.sort_order;
    return left.id - right.id;
  });
}

/** Deep-ish equality for two reply lists, used to skip needless store writes. */
function sameQuickReplies(left: readonly QuickReply[], right: readonly QuickReply[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      a.id !== b.id ||
      a.shortcut !== b.shortcut ||
      a.title !== b.title ||
      a.body !== b.body ||
      a.category !== b.category ||
      a.sort_order !== b.sort_order ||
      a.is_active !== b.is_active ||
      a.created_by !== b.created_by ||
      a.created_at !== b.created_at ||
      a.updated_at !== b.updated_at
    ) {
      return false;
    }
  }
  return true;
}

/** Coerce an untrusted `QUICK_REPLIES_UPDATED` frame into a clean reply list. */
function asQuickReplies(input: unknown): QuickReply[] | null {
  if (!Array.isArray(input)) return null;
  const items: QuickReply[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const source = raw as Record<string, unknown>;
    const id = Number(source.id);
    if (!Number.isFinite(id)) continue;
    const body = typeof source.body === "string" ? source.body : "";
    if (!body.trim()) continue;
    const sortOrder = Number(source.sort_order);
    const category = typeof source.category === "string" && source.category.trim() ? source.category.trim() : "";
    items.push({
      id,
      shortcut: typeof source.shortcut === "string" ? source.shortcut : "",
      title: typeof source.title === "string" ? source.title : "",
      body,
      category: category || QUICK_REPLY_DEFAULT_CATEGORY,
      sort_order: Number.isFinite(sortOrder) ? sortOrder : 0,
      is_active: source.is_active !== false,
      created_by: typeof source.created_by === "string" ? source.created_by : null,
      created_at: typeof source.created_at === "string" ? source.created_at : "",
      updated_at: typeof source.updated_at === "string" ? source.updated_at : "",
    });
  }
  return sortQuickReplies(items);
}

/**
 * Coerce a `GET /api/chats/{id}/bots` list into a clean `ChatBot[]`
 * (AT-MENTION-WAVE segment 2.1).
 *
 * Deliberately lenient: one malformed row degrades to a skipped row, never to a
 * crashed composer. The server keeps the ordering (recency, then count), so no
 * client-side sort is applied — mirroring the wire is the whole point.
 */
function asChatBots(input: unknown): ChatBot[] | null {
  if (!Array.isArray(input)) return null;
  const items: ChatBot[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const source = raw as Record<string, unknown>;
    if (typeof source.display_name !== "string" || source.display_name.trim().length === 0) continue;
    const displayName = source.display_name.trim();
    const count = Number(source.count);
    items.push({
      username: typeof source.username === "string" && source.username.trim() ? source.username.trim() : null,
      display_name: displayName,
      /* The server prepares the insert string; fall back to `displayName + " "`
         (the documented no-username form) rather than insert an empty token. */
      mention: typeof source.mention === "string" && source.mention.trim() ? source.mention : `${displayName} `,
      last_message_at: typeof source.last_message_at === "string" ? source.last_message_at : null,
      count: Number.isFinite(count) && count > 0 ? Math.floor(count) : 0,
    });
  }
  return items;
}

/** Validation verdict for one reply. `null` means "valid". */
type QuickReplyValidationError = string | null;

/**
 * Client-side mirror of the backend normalisers (`app/schemas.py`, §5.2).
 *
 * Checking locally gives an instant, field-precise message instead of a generic
 * `422` round trip, but the backend stays authoritative: a body that is only
 * whitespace is rejected here for the same reason the DB `CHECK` rejects it.
 */
function validateQuickReplyFields(
  fields: { shortcut: string; title: string; body: string; category: string },
  siblings: readonly QuickReply[],
  selfId: number | null,
): QuickReplyValidationError {
  const shortcut = fields.shortcut.trim().toLowerCase();
  const title = fields.title.trim();
  const category = fields.category.trim();

  if (!shortcut) return "Короткий код не может быть пустым.";
  if (shortcut.length > QUICK_REPLY_SHORTCUT_MAX_LENGTH) {
    return `Короткий код длиннее ${QUICK_REPLY_SHORTCUT_MAX_LENGTH} символов.`;
  }
  if (!QUICK_REPLY_SHORTCUT_PATTERN.test(shortcut)) {
    return "Короткий код: только латинские буквы, цифры, «-» и «_».";
  }
  if (!title) return "Подпись не может быть пустой.";
  if (title.length > QUICK_REPLY_TITLE_MAX_LENGTH) {
    return `Подпись длиннее ${QUICK_REPLY_TITLE_MAX_LENGTH} символов.`;
  }
  if (!fields.body.trim()) return "Текст быстрого ответа не может быть пустым.";
  if (fields.body.length > QUICK_REPLY_BODY_MAX_LENGTH) {
    return `Текст длиннее ${QUICK_REPLY_BODY_MAX_LENGTH} символов — Telegram не примет такое сообщение.`;
  }
  if (category.length > QUICK_REPLY_CATEGORY_MAX_LENGTH) {
    return `Категория длиннее ${QUICK_REPLY_CATEGORY_MAX_LENGTH} символов.`;
  }
  const collision = siblings.find(
    (item) => item.id !== selfId && item.shortcut.trim().toLowerCase() === shortcut,
  );
  if (collision) return `Короткий код «${shortcut}» уже занят: «${collision.title || collision.shortcut}».`;
  return null;
}

/**
 * Human-readable message for a failed quick-reply request.
 *
 * The backend answers `409` for a duplicate shortcut, `404` for a vanished row
 * and `422` for a blank body (§5.2); each gets its own wording instead of a raw
 * `detail`, which for `422` is an array of validator objects.
 */
function quickReplyErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return "Такой короткий код уже используется — выберите другой.";
    if (error.status === 404) return "Быстрый ответ не найден — возможно, его уже удалили.";
    if (error.status === 422) {
      return error.message && error.message !== "Validation error"
        ? `Проверьте поля: ${error.message}`
        : "Проверьте поля: пустой текст или код недопустимого формата.";
    }
    return error.message;
  }
  return fallback;
}

/* ----------------------------------------------- CONTRACTS_V5 §1 — helpers */

/**
 * Human-readable message for a failed `DELETE /api/messages/{id}` (§1.3).
 *
 * `403` / `404` / `409` are the three documented domain answers; anything else
 * falls back to the transport message so a `500` is never swallowed.
 */
function deleteMessageErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return "Недостаточно прав: удаление сообщений запрещено для вашей учётной записи.";
    if (error.status === 404) return "Сообщение не найдено — возможно, история была перезагружена.";
    if (error.status === 409) return "Сообщение уже удалено — обновите чат, чтобы увидеть актуальное состояние.";
    if (error.status === 0) return "Нет связи с сервером — сообщение не удалено.";
    return error.message;
  }
  return "Не удалось удалить сообщение.";
}

/**
 * Two reactions in flight for one message would race (a `finally` could clear the
 * newer request's lock), so the store keeps one pending promise per message id.
 */
const reactionInFlight = new Map<number, Promise<void>>();

/**
 * Last confirmed server state per message, i.e. the aggregate that a rollback must
 * restore.
 *
 * The optimistic slice captured *before* a click is not a valid rollback target:
 * two clicks in a row (👍 then 🔥) each snapshot the already-painted optimistic
 * value, so a failing second `PUT` would "roll back" to the first optimistic guess
 * and leave the UI showing a vote the server never accepted. Remembering the last
 * confirmed aggregate keeps *other operators'* counters — and our own real vote —
 * exactly as the server reported them.
 */
const confirmedReactions = new Map<number, ReactionSummary[]>();

/** Cap the confirmation cache so a long session cannot grow it without bound. */
const CONFIRMED_REACTIONS_LIMIT = 500;

function rememberConfirmed(messageId: number, items: readonly ReactionSummary[]): void {
  if (confirmedReactions.size >= CONFIRMED_REACTIONS_LIMIT) {
    const oldest = confirmedReactions.keys().next();
    if (!oldest.done) confirmedReactions.delete(oldest.value);
  }
  confirmedReactions.set(
    messageId,
    items.map((item) => ({ ...item })),
  );
}

/** Baseline for an optimistic vote: the confirmed state, else what is on screen. */
function reactionBaseline(messageId: number, current: readonly ReactionSummary[]): ReactionSummary[] {
  const confirmed = confirmedReactions.get(messageId);
  return confirmed ? confirmed.map((item) => ({ ...item })) : [...current];
}

export type ToastKind = "info" | "success" | "warning" | "error";

export interface Toast {
  id: string;
  kind: ToastKind;
  message: string;
  at: number;
}

export interface TypingLockView {
  chat_id: number;
  operator_id: number;
  operator_name: string;
  until: string;
  /** Remaining ms, refreshed by the local ticker. */
  remaining_ms: number;
}

/**
 * CONTRACTS_V5 §6.3 — `selectChat` must not always wipe the timeline.
 *
 * `preserveContext` is used when the operator arrives from a global-search hit:
 * the target chat already has a window of messages loaded around the found one,
 * so the unconditional `loadMessages(chatId)` would replace it with the newest
 * page and the highlighted message would simply not be there.
 */
export interface SelectChatOptions {
  /** Skip the "load the latest page" step and keep `messagesByChat[chatId]` as-is. */
  preserveContext?: boolean;
}

/**
 * Full store shape (state + actions).
 *
 * Exported so components can read a dynamic key of it in a typed way
 * (the search overlay reads the flat hit list inside its key handler).
 */
export interface CRMState {
  /* session */
  mode: "live" | "mock";
  connection: ConnectionState;
  wsLatencyMs: number | null;
  authLoading: boolean;
  authError: string | null;
  operator: Operator | null;
  /**
   * SUPERADMIN-WAVE (regression-fix) — `true` once `bootstrap()` has finished
   * any of its exits (forced mock / no token / success / catch). Embedded
   * consumers (App.tsx) use it to distinguish "bootstrap still in flight"
   * from "bootstrap finished without an operator" — the first used to render
   * the embedded auth screen (which then reloaded on the stored token in a
   * hot SSO session).
   */
  bootstrapped: boolean;
  operators: Operator[];
  slaStats: PersonalSlaStats | null;

  /* chats */
  chats: UiChatItem[];
  filter: ChatFilter;
  selectedChatId: number | null;
  loadingChats: boolean;
  /** Operator preference — pinned group ids (top of list). */
  pinnedChatIds: number[];

  /* «Коллеги» (contract V4 §12) */
  /** The colleague roster (every operator except me). */
  colleagues: RosterItem[];
  /** My internal conversations (direct + groups). */
  internalChats: InternalChat[];
  /** The call I am in, or the one that is ringing for me (contract V4 §13). */
  activeCall: InternalCall | null;
  /** Main pane: ordinary chat vs dedicated «Звонки» surface. */
  deskView: DeskView;

  /* messages */
  messagesByChat: Record<number, Message[]>;
  /** Per-chat flag from the last history page (`has_more`); drives older-page loads (M1). */
  messagesHasMoreByChat: Record<number, boolean>;
  loadingMessages: boolean;
  /** Message id the user is replying to (native reply). */
  replyTargetId: number | null;
  /** CR-7 — the quoted fragment selected on the source message (Telegram "Quote"). */
  replyQuote: string | null;
  /** Composer text for the *selected* chat (lifted so the sidebar can inject tx summaries). */
  draft: string;
  /** Per-chat drafts — switching chats restores the previous text instead of wiping it. */
  draftsByChat: Record<number, string>;
  /** CR-12 — internal per-chat comments, keyed by chat id. */
  notesByChat: Record<number, ChatNote[]>;
  notesLoading: Record<number, boolean>;
  /** Message id to flash/scroll to. */
  highlightMessageId: number | null;
  /** Sprint 30.10 wave 2: monotonically-increasing stamp bumped on every jump, so a
      re-jump to the *same* message still restarts the flash (the id alone is
      not enough when the highlight is already on that message). */
  highlightTick: number;
  sending: boolean;

  /* typing collision lock */
  typingLocks: Record<number, TypingLockView>;
  myLockChatId: number | null;
  /** Operators currently looking at each chat (CHAT_VIEWERS). */
  chatViewersByChat: Record<number, ChatViewer[]>;

  /* ------------------------------------- CONTRACTS_V3 §2/§3.2 — edits */
  /** Message id currently being edited in the composer, `null` = normal mode. */
  editingMessageId: number | null;
  /** Text shown in the textarea while editing (draft is untouched, see §3.2). */
  editingDraft: string;
  /** Per-message Telegram edit history, keyed by message id. */
  editHistory: Record<number, MessageEdit[]>;
  /** In-flight flag of the `GET /edits` request per message id. */
  editHistoryLoading: Record<number, boolean>;
  /** Last load error per message id (`null` = fine). */
  editHistoryError: Record<number, string | null>;
  /** Whether the `EditHistory` block is expanded per message id. */
  editHistoryOpen: Record<number, boolean>;

  /* --------------------------------- CONTRACTS_V3 §1 — forward dialog */
  /** Message being forwarded, `null` closes the dialog. */
  forwardSource: Message | null;
  forwardSubmitting: boolean;
  forwardError: string | null;

  /* ------------------------------- CONTRACTS_V5 §5 — editable quick replies */
  /** Replies sorted by `sort_order` then `id`, mirroring the server order (§5.2). */
  quickReplies: QuickReply[];
  /** `true` while the first `GET /api/quick-replies` is in flight. */
  quickRepliesLoading: boolean;
  /** Last load/save error, rendered by the editor instead of a silent empty list. */
  quickRepliesError: string | null;
  /** Id of the reply whose request is in flight (`null` = idle). */
  quickReplyPendingId: number | null;
  /** `true` while a create/update/delete request is on the wire. */
  quickReplyMutating: boolean;

  /* -------------------------------- AT-MENTION-WAVE §2.2 — group bot roster */
  /** Per-chat `GET /api/chats/{id}/bots` cache; `undefined` = never loaded (retryable). */
  chatBots: Record<number, ChatBot[]>;
  /** `true` while that chat's roster request is in flight. */
  chatBotsLoading: Record<number, boolean>;

  /* --------------------------------------- CONTRACTS_V5 §6 — global search */
  /** `true` while the Telegram-style search overlay is mounted. */
  searchOpen: boolean;
  /** Raw input value (debounced 250 ms before it reaches `runSearch`). */
  searchQuery: string;
  searchResults: SearchHit[];
  searchLoading: boolean;
  searchError: string | null;
  /** Sender filter forwarded to `GET /api/search` (§6.2). */
  searchSender: SearchSenderFilter;
  /* --------------------------------------- E4a — Ctrl+K «Веб (Chatwoot)» segment */
  /** Rows of the parallel web segment (`GET /api/crm/web-search`); `[]` while the
   *  term is too short, in mock mode, or on any backend degradation. */
  webSearchRows: WebSearchRow[];
  /** `true` while the web-segment request is in flight (its own loader). */
  webSearchLoading: boolean;

  /**
   * task-20 — звук уведомления о новом входящем сообщении.
   *
   * Стабильная примитивная ссылка (проектная конвенция: никаких объектов в
   * селекторах). По умолчанию `true`; персистится в `localStorage`.
   */
  soundEnabled: boolean;

  /* ui */
  toasts: Toast[];

  /* actions */
  bootstrap: () => Promise<void>;
  login: (username: string, password: string) => Promise<boolean>;
  logout: () => void;
  setShift: (status: ShiftStatus) => Promise<void>;
  setFilter: (filter: ChatFilter) => void;
  /**
   * Fetch the chat list for the given (or current) filter from the server and
   * merge it into the local state. Superseded requests are discarded.
   *
   * `options.loading` flips `loadingChats` (the skeleton shows only while the
   * rendered list is empty); the 30 s safety-net poll passes `false` so a
   * background refresh never flickers the list.
   */
  refreshChats: (filter?: ChatFilter, options?: { loading?: boolean }) => Promise<void>;
  /* «Коллеги» (contract V4 §12/§13) */
  loadColleagues: () => Promise<void>;
  addFriend: (operatorId: number) => Promise<void>;
  removeFriend: (operatorId: number) => Promise<void>;
  startDirectChat: (operatorId: number) => Promise<void>;
  createGroupChat: (title: string, memberIds: number[]) => Promise<void>;
  setDeskView: (view: DeskView) => void;
  refreshActiveCall: () => Promise<void>;
  startCall: (chatId: number, media?: "voice" | "video") => Promise<void>;
  startCallWithOperator: (operatorId: number, media?: "voice" | "video") => Promise<void>;
  startGroupCall: (memberIds: number[], media?: "voice" | "video", title?: string) => Promise<void>;
  acceptCall: (callId: number) => Promise<void>;
  declineCall: (callId: number) => Promise<void>;
  hangupCall: (callId: number) => Promise<void>;
  /** CONTRACTS_V5 §6.3 — `preserveContext` keeps the pre-loaded timeline. */
  selectChat: (chatId: number | null, options?: SelectChatOptions) => Promise<void>;
  loadMessages: (chatId: number, before?: number) => Promise<void>;
  /**
   * SMART-CLAIM — `POST /api/chats/{id}/assign`. `operatorId` = mine takes the
   * chat («Взять себе»), `null` releases it back to the shared queue when it
   * was mine («Снять с себя»). Never throws on a network failure (toast only).
   */
  assignChat: (chatId: number, operatorId: number | null) => Promise<void>;
  /** Classify chat as MERCHANT / PROVIDER / unclassified (any operator). */
  setChatPartyType: (chatId: number, partyType: "MERCHANT" | "PROVIDER" | null) => Promise<void>;
  /**
   * Smart SLA v2 Rule 4 — `POST /api/chats/{id}/sla/dismiss` (the «✓ Отвечено»
   * button on the SLA strip). Optimistically drops the chat's open clock from
   * the local list, then asks the backend to resolve every PENDING incident of
   * that chat. Never throws (toast only).
   */
  dismissSla: (chatId: number) => Promise<void>;
  /**
   * AT-MENTION-WAVE §2.2 — warm `chatBots` for the chat. Idempotent per chat id
   * (a cached roster short-circuits) and silent on error (console warn only).
   */
  loadChatBots: (chatId: number) => Promise<void>;
  sendMessage: () => Promise<void>;
  /** Retry a failed optimistic bubble in place (does not touch the composer). */
  retryFailedMessage: (messageId: number) => Promise<void>;
  /** CONTRACTS_V2 §3.1 — send files (optionally captioned) as one CRM message. */
  uploadFile: (chatId: number, files: File[], text?: string, replyToId?: number | null) => Promise<boolean>;
  setDraft: (text: string) => void;
  appendToDraft: (text: string) => void;
  setReplyTarget: (messageId: number | null, quote?: string | null) => void;
  jumpToMessage: (messageId: number) => void;
  clearHighlight: () => void;
  /* --------------------------------------- CONTRACTS_V5 §6 — global search */
  /** Open the overlay (Ctrl/⌘+K, or the chat-list search button). */
  openSearch: () => void;
  /** Close the overlay and cancel any debounced/in-flight request. */
  closeSearch: () => void;
  /** Debounced (250 ms) query update; a superseded request is aborted. */
  setSearchQuery: (query: string) => void;
  /** Execute the pending query immediately (Enter inside the overlay). */
  runSearch: () => Promise<void>;
  /** Reset results/error/query without closing the overlay. */
  clearSearch: () => void;
  /** `sender` filter of §6.2; re-runs the search when one is active. */
  setSearchSender: (sender: SearchSenderFilter) => void;
  /**
   * Jump from a search hit into its chat *without* losing the surrounding
   * history: the timeline is loaded around the message, merged, and flashed.
   */
  openMessageInChat: (chatId: number, messageId: number) => Promise<void>;
  /** task-20 — переключить звук уведомлений и запомнить выбор. */
  toggleSound: () => void;
  /** task-20 — подготовить AudioContext к воспроизведению (жест пользователя). */
  primeSound: () => void;
  beginTyping: (chatId: number) => void;
  endTyping: (chatId: number) => void;
  /** CONTRACTS_V2 §3.2 — optimistic reaction toggle (place / replace / remove). */
  putReaction: (messageId: number, emoji: string) => Promise<void>;
  removeReaction: (messageId: number) => Promise<void>;
  /* ------------------------------------- CONTRACTS_V3 §2/§3.2 — edits */
  /** Enter edit mode: seeds `editingDraft` from the message text. */
  startEditing: (message: Message) => void;
  /** Leave edit mode and drop the draft (chat switch, Esc, X). */
  cancelEditing: () => void;
  /** `PATCH /api/messages/{id}`; keeps edit mode on failure. */
  saveEdit: (text: string) => Promise<void>;
  /** Expand/collapse the history block, loading it on first open. */
  toggleEditHistory: (messageId: number) => void;
  /** `GET /api/messages/{id}/edits` — explicit loader (used by the toggle). */
  loadEditHistory: (messageId: number) => Promise<void>;
  /* --------------------------------- CONTRACTS_V3 §1 — forward dialog */
  openForwardDialog: (message: Message) => void;
  closeForwardDialog: () => void;
  /** `POST /api/messages/{id}/forward`; keeps the dialog open on failure. */
  forwardMessage: (targetChatId: number, comment?: string) => Promise<void>;
  /* ------------------------------------------ CONTRACTS_V5 §1 — deletion */
  /**
   * `DELETE /api/messages/{id}` — soft-delete and repaint the bubble in place.
   *
   * Resolves `true` only when the CRM row really flipped to
   * `is_deleted_in_tg = true`. Every documented failure (`403` / `404` / `409`)
   * is explained by a toast and resolves to `false` — it never throws, so the
   * caller can use it directly as an `onClick` handler.
   */
  deleteMessage: (messageId: number) => Promise<boolean>;
  /* -------------------------------- CONTRACTS_V5 §5 — editable quick replies */
  /** `GET /api/quick-replies`; idempotent, the editor and composer both call it. */
  loadQuickReplies: (options?: { force?: boolean }) => Promise<void>;
  /** `POST /api/quick-replies`; optimistic insert, rolled back on failure. */
  createQuickReply: (payload: QuickReplyCreatePayload) => Promise<QuickReply | null>;
  /** `PATCH /api/quick-replies/{id}`; optimistic patch, rolled back on failure. */
  updateQuickReply: (id: number, payload: QuickReplyUpdatePayload) => Promise<QuickReply | null>;
  /** `DELETE /api/quick-replies/{id}`; optimistic removal, restored on failure. */
  deleteQuickReply: (id: number) => Promise<boolean>;
  /** CR-12 — internal per-chat notes, operators only. */
  loadNotes: (chatId: number) => Promise<void>;
  addNote: (chatId: number, text: string) => Promise<void>;
  deleteNote: (chatId: number, noteId: number) => Promise<void>;
  /** Pin / unpin a group in the chat list (local preference). */
  togglePinChat: (chatId: number) => void;
  handleWsEnvelope: (envelope: WsEnvelope<unknown>) => void;
  pushToast: (kind: ToastKind, message: string) => void;
  dismissToast: (id: string) => void;
  tick: () => void;
}

/* ------------------------------------------------------------------ utils */

function computeUiChat(chat: ChatListItem, now: number): UiChatItem {
  const remaining = chat.sla ? secondsUntil(chat.sla.deadline_at, now) : null;
  return {
    ...chat,
    sla_remaining_seconds: remaining,
    sla_local: remaining !== null,
  } as UiChatItem;
}

function matchFilter(chat: UiChatItem, filter: ChatFilter, operatorId: number | null): boolean {
  /* «Коллеги» (contract V4 §12) — the internal conversations live in their OWN
     section: a conversation between operators is not a merchant chat and must not
     pollute the operator's queue. */
  const isInternal = chat.kind === "INTERNAL";
  if (filter === "colleagues") return isInternal;
  if (isInternal) return false;
  if (filter === "mine") return operatorId !== null && chat.assigned_operator_id === operatorId;
  /* SMART-CLAIM (tab rules): "burning" is every chat with an OPEN PENDING SLA
     incident — the client is waiting for an answer. The old `<= 60` window hid
     a chat with 3 minutes left, which is exactly the case the operator needs
     to see; the remaining seconds only set the ORDER (most overdue first). */
  if (filter === "burning") {
    return chat.sla !== null && existingSlaPending(chat);
  }
  /* "all" — every merchant chat: the shared queue is ONE pool (a chat a
     colleague claimed is still visible with its owner named in the row, and
     the backend `GET /chats?filter=all` returns exactly this set now). */
  return true;
}

function existingSlaPending(chat: UiChatItem): boolean {
  return chat.sla !== null && chat.sla.status === "PENDING";
}

function lastMessagePreviewFrom(message: Message): string {
  const caption = message.caption?.trim();
  if (caption) return caption;
  const text = message.text?.trim();
  if (text) return text;
  const kind = typeof message.kind === "string" ? message.kind.toUpperCase() : "";
  if (kind === "PHOTO") return "📷";
  if (kind === "VIDEO") return "🎬";
  if (kind === "VOICE" || kind === "AUDIO") return "🎤";
  if (kind === "STICKER") return "🎨";
  if (kind === "DOCUMENT" || kind === "OTHER") return "📄";
  if (message.attachments && message.attachments.length > 0) {
    return message.attachments.length === 1 ? "📎" : `📎 ×${message.attachments.length}`;
  }
  return message.text ?? "";
}

function sortChats(
  chats: UiChatItem[],
  pinnedIds: ReadonlyArray<number> = [],
  options?: { bySlaRemaining?: boolean },
): UiChatItem[] {
  const pinRank = new Map(pinnedIds.map((id, index) => [id, index]));
  return [...chats].sort((left, right) => {
    const leftPinned = pinRank.has(left.id);
    const rightPinned = pinRank.has(right.id);
    if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
    if (leftPinned && rightPinned) {
      return (pinRank.get(left.id) ?? 0) - (pinRank.get(right.id) ?? 0);
    }
    if (options?.bySlaRemaining) {
      const leftRemaining = left.sla_remaining_seconds ?? Number.POSITIVE_INFINITY;
      const rightRemaining = right.sla_remaining_seconds ?? Number.POSITIVE_INFINITY;
      if (leftRemaining !== rightRemaining) return leftRemaining - rightRemaining;
    }
    const leftTime = left.last_message?.created_at ?? "";
    const rightTime = right.last_message?.created_at ?? "";
    return rightTime.localeCompare(leftTime);
  });
}

function patchChatListLastMessage(
  chats: readonly UiChatItem[],
  chatId: number,
  messageId: number,
  patch: Partial<NonNullable<UiChatItem["last_message"]>>,
): UiChatItem[] {
  return chats.map((chat) => {
    if (chat.id !== chatId || chat.last_message?.id !== messageId) return chat;
    return {
      ...chat,
      last_message: {
        ...chat.last_message,
        ...patch,
      },
    };
  });
}

function upsertChatFromServer(
  chats: readonly UiChatItem[],
  incoming: ChatListItem,
  now: number,
  pinnedIds: ReadonlyArray<number>,
  options?: { preserveUnread?: boolean },
): UiChatItem[] {
  let seen = false;
  const next = chats.map((chat) => {
    if (chat.id !== incoming.id) return chat;
    seen = true;
    return computeUiChat(
      {
        ...chat,
        ...incoming,
        unread_count: options?.preserveUnread ? chat.unread_count : incoming.unread_count,
      },
      now,
    );
  });
  if (!seen) {
    next.push(computeUiChat(incoming, now));
  }
  return sortChats(next, pinnedIds);
}

/**
 * Merge one server-sourced chat-list page into the local list.
 *
 * **The tab bug (fixed).** `GET /chats?filter=…` answers a *view*, not the whole
 * world: `mine` returns only my chats, `burning` only the ones inside the
 * burning window. Treating such an answer as the new complete list evicted
 * every chat the active filter hid — sit on "Assigned to me" for one 30 s poll
 * cycle and the shared queue silently vanished, so switching back to "All"
 * showed a frozen, wrong list (the reported "stuck on the previous tab").
 *
 * The merge therefore distinguishes two kinds of answers:
 *
 * - **subset filters** (`mine`, `burning`) only *upsert*: chats they did not
 *   return stay locally untouched, so the other tabs keep their data;
 * - **complete-set filters** (`all`, `colleagues`) are authoritative for the
 *   slice they describe: a merchant row gone from the `all` answer has really
 *   left my shared queue (CR-10 — a colleague claimed it), and an internal
 *   conversation gone from the `colleagues` answer is no longer mine. Rows the
 *   filter never describes (INTERNAL rows for `all`, merchant rows for
 *   `colleagues`) are retained verbatim.
 */
function mergeChatListPage(
  current: readonly UiChatItem[],
  incoming: readonly ChatListItem[],
  filter: ChatFilter,
  now: number,
): UiChatItem[] {
  const previousById = new Map(current.map((chat) => [chat.id, chat]));
  const seen = new Set<number>();
  const merged: UiChatItem[] = incoming.map((item) => {
    seen.add(item.id);
    const previous = previousById.get(item.id);
    /* The server reports the persisted `unread_count`; the local one can be
       ahead (a WS frame already bumped it), and reverting it would flash the
       old badge — exactly what the old poll did. */
    return previous
      ? computeUiChat({ ...item, unread_count: previous.unread_count }, now)
      : computeUiChat(item, now);
  });

  if (filter === "mine" || filter === "burning") {
    for (const chat of current) {
      if (!seen.has(chat.id)) merged.push(chat);
    }
    return sortChats(merged);
  }

  if (filter === "colleagues") {
    /* Internal conversations are this filter's whole answer (authoritative);
       the merchant queue is another data source and stays as-is. */
    for (const chat of current) {
      if (!seen.has(chat.id) && chat.kind !== "INTERNAL") merged.push(chat);
    }
    return sortChats(merged);
  }

  /* `all`: authoritative for merchant rows, silent about internal ones —
     except open PENDING SLA chats missing from this page (outside the
     last_message_at window). Dropping them zeroed the «Горит SLA» badge
     after switching away from the burning tab. */
  for (const chat of current) {
    if (seen.has(chat.id)) continue;
    if (chat.kind === "INTERNAL") {
      merged.push(chat);
      continue;
    }
    if (chat.sla !== null && chat.sla.status === "PENDING") merged.push(chat);
  }
  return sortChats(merged);
}

function mergeMessage(list: Message[], message: Message): Message[] {
  const index = list.findIndex((item) => item.id === message.id);
  if (index === -1) {
    return [...list, message].sort(compareMessageOrder);
  }
  const next = [...list];
  next[index] = { ...next[index], ...message };
  return next;
}

/**
 * Optimistic (pending/failed) messages carry negative ids; the sort key must
 * keep them at the **end** of the timeline (they are always the newest), not at
 * index 0 — otherwise a failed bubble teleports to the top and ChatWindow's
 * load-more trigger arms `loadMessages(chatId, messages[0].id)` with a negative
 * id, for which the server's `WHERE id < -X` page is empty and older history
 * can never load.
 */
function compareMessageOrder(left: Message, right: Message): number {
  const leftOptimistic = isOptimisticId(left.id);
  const rightOptimistic = isOptimisticId(right.id);
  if (leftOptimistic !== rightOptimistic) return leftOptimistic ? 1 : -1;
  return left.id - right.id;
}

/**
 * Merge a server-sourced message list and seed the reaction baseline.
 *
 * Every message that arrives from REST/WS carries the authoritative aggregate, so
 * this is the moment to remember it as the rollback target for later optimistic
 * votes. Optimistic ids are skipped (they have no server state to confirm).
 */
function mergeServerMessages(list: Message[], incoming: readonly Message[]): Message[] {
  let merged = list;
  for (const message of incoming) {
    merged = mergeMessage(merged, message);
    if (!isOptimisticId(message.id) && Array.isArray(message.reactions)) {
      rememberConfirmed(message.id, message.reactions);
    }
  }
  return merged;
}

/* -------------------------------------------------------- media/reactions */

/**
 * Unique optimistic (pending/failed) message id — a strictly INCREASING
 * negative number.
 *
 * The old `-Date.now()` collided whenever two messages were sent inside the
 * same millisecond (the second Enter press of a fast double send): both
 * optimistic bubbles shared ONE id, so the first send's replace discarded
 * the second bubble too and only one message stayed on screen. The counter
 * is anchored far below zero and grows towards it, so a later send always
 * sorts AFTER an earlier one (the timeline order contract) while every id
 * stays negative (the server only ever sends positive ids).
 */
const OPTIMISTIC_ID_ANCHOR = -(Date.now() - 1);
let optimisticIdSeed = OPTIMISTIC_ID_ANCHOR;

function nextOptimisticId(): number {
  optimisticIdSeed += 1;
  return optimisticIdSeed;
}

/** An optimistic message id is negative, the server never sends those. */
function isOptimisticId(messageId: number): boolean {
  return !Number.isFinite(messageId) || messageId < 0;
}

interface MessageLocation {
  chat_id: number;
  message: Message;
}

/**
 * Find a message by id across *all* loaded chats.
 *
 * The reaction frames (§4) carry `chat_id` as a hint, but a chat may have been
 * reloaded or never opened locally, so the lookup never trusts that hint alone.
 * Complexity is O(messages) with two early exits (hinted chat first, then the
 * remaining chats), and `null` is returned for unknown/optimistic ids.
 */
function findMessageById(messagesByChat: Record<number, Message[]>, messageId: number, chatHint?: number): MessageLocation | null {
  if (isOptimisticId(messageId)) return null;

  const hinted = chatHint === undefined ? undefined : messagesByChat[chatHint];
  if (hinted?.length) {
    const found = hinted.find((item) => item.id === messageId);
    if (found) return { chat_id: chatHint as number, message: found };
  }

  for (const chatId of Object.keys(messagesByChat)) {
    const numericChatId = Number(chatId);
    if (numericChatId === chatHint) continue;
    const list = messagesByChat[numericChatId];
    if (!list?.length) continue;
    const found = list.find((item) => item.id === messageId);
    if (found) return { chat_id: numericChatId, message: found };
  }
  return null;
}

/** Emoji ordering used by the reaction bar; `null` means "keep the server order". */
function reactionOrder(emoji: string, position: number): [number, number, string] {
  const index = REACTION_ORDER.indexOf(emoji);
  return [index === -1 ? REACTION_ORDER.length : index, position, emoji];
}

function sortReactions(reactions: ReactionSummary[]): ReactionSummary[] {
  return reactions
    .map((item, position) => ({ item, key: reactionOrder(item.emoji, position) }))
    .sort((left, right) => {
      if (left.key[0] !== right.key[0]) return left.key[0] - right.key[0];
      if (left.key[1] !== right.key[1]) return left.key[1] - right.key[1];
      return left.key[2].localeCompare(right.key[2]);
    })
    .map((entry) => entry.item);
}

function summaryOf(emoji: string, count: number, me: boolean, previous?: ReactionSummary): ReactionSummary {
  return {
    emoji,
    count,
    me,
    operators: previous?.operators ?? [],
    operator_ids: previous?.operator_ids ?? [],
  };
}

/**
 * Pure `PUT /reaction` simulation: drop *every* bucket the caller owns (one
 * operator — one reaction, §3.2) and bump `emoji`.
 *
 * The caller's own vote is always *moved* to `emoji`, so a bucket they held
 * before loses exactly one vote and keeps the other operators' counters.
 */
function reactionAfterPut(reactions: readonly ReactionSummary[], emoji: string): ReactionSummary[] {
  const next: ReactionSummary[] = [];
  const previous = reactions.find((item) => item.emoji === emoji);

  for (const item of reactions) {
    if (!item.me) {
      next.push(item);
      continue;
    }
    const remaining = Math.max(0, item.count - 1);
    if (remaining === 0) continue;
    next.push(summaryOf(item.emoji, remaining, false, item));
  }

  /* `next` now holds only other people's votes; add mine back on `emoji`. */
  const index = next.findIndex((item) => item.emoji === emoji);
  const base = index === -1 ? 0 : next[index].count;
  const bumped = summaryOf(emoji, base + 1, true, previous);
  if (index === -1) next.push(bumped);
  else next[index] = bumped;

  return sortReactions(next.filter((item) => item.count > 0));
}

/** Pure `DELETE /reaction` simulation: remove the caller from every bucket. */
function reactionAfterRemove(reactions: readonly ReactionSummary[]): ReactionSummary[] {
  const next: ReactionSummary[] = [];
  for (const item of reactions) {
    if (!item.me) {
      next.push(item);
      continue;
    }
    const remaining = Math.max(0, item.count - 1);
    if (remaining > 0) next.push(summaryOf(item.emoji, remaining, false, item));
  }
  return sortReactions(next);
}

/** Mirrors the six `ReactionEmoji` values of CONTRACTS_V2 §1. */
const REACTION_ORDER: readonly string[] = ["👍", "❤️", "🔥", "👀", "👏", "🙏"];

/**
 * Stable empty reaction array shared by every "no reactions yet" message.
 * Exported so components can use it as a default value without allocating.
 */
export const EMPTY_REACTIONS: ReactionSummary[] = [];

/** Stable empty attachment array (same reasoning as `EMPTY_REACTIONS`). */
export const EMPTY_ATTACHMENTS: Attachment[] = [];

/**
 * Stable empty edit history (CONTRACTS_V3 §2). Components default to this in
 * `useCRMStore(s => s.editHistory[id] ?? EMPTY_EDITS)`: a fresh `[]` would
 * change identity on every read and make `useSyncExternalStore` loop forever.
 */
export const EMPTY_EDITS: MessageEdit[] = [];

/**
 * Stable empty quick-reply list (CONTRACTS_V5 §5).
 *
 * `selectActiveQuickReplies` returns this before touching the store array so a
 * not-yet-loaded list keeps a single identity across renders.
 */
export const EMPTY_QUICK_REPLIES: QuickReply[] = [];

/**
 * Replace `reactions` of one message, looking it up by id across every chat.
 *
 * Used both by the REST confirmation path (authoritative aggregate) and by a
 * rollback (the exact slice captured before the optimistic paint).
 */
function replaceMessageReactions(
  set: SetFn,
  chatHint: number,
  messageId: number,
  items: readonly ReactionSummary[],
): void {
  set((state) => {
    const location = findMessageById(state.messagesByChat, messageId, chatHint);
    if (!location) return {};
    const list = state.messagesByChat[location.chat_id];
    if (!list) return {};
    const next = sortReactions(items.map((item) => ({ ...item })));
    return {
      messagesByChat: {
        ...state.messagesByChat,
        [location.chat_id]: list.map((message) =>
          message.id === messageId ? { ...message, reactions: next.length > 0 ? next : EMPTY_REACTIONS } : message,
        ),
      },
    };
  });
}

/**
 * Apply one `MESSAGE_REACTION` / `MESSAGE_REACTION_REMOVED` frame.
 *
 * - `upsert` uses the frame's `count` as the absolute truth for that emoji
 *   (missing `count` falls back to "keep the current value, at most +1");
 * - `remove` decrements by one, dropping the bucket at zero;
 * - `me` is recomputed from `operator_id`: our own frames (echoed by the server
 *   to every socket) keep the flag, foreign frames leave it untouched — the
 *   next `GET /reactions` or REST response reconciles it exactly.
 */
function applyReactionFrame(
  set: SetFn,
  payload: WsMessageReactionData | null | undefined,
  mode: "upsert" | "remove",
): void {
  if (!payload) return;
  const messageId = Number(payload.message_id);
  const emoji = typeof payload.emoji === "string" ? payload.emoji : "";
  if (!Number.isFinite(messageId) || !emoji) return;

  set((state) => {
    const chatHint = Number(payload.chat_id);
    const location = findMessageById(
      state.messagesByChat,
      messageId,
      Number.isFinite(chatHint) ? chatHint : undefined,
    );
    if (!location) return {};
    const list = state.messagesByChat[location.chat_id];
    if (!list) return {};

    const mine = payload.operator_id !== null && payload.operator_id !== undefined && payload.operator_id === state.operator?.id;
    const current = location.message.reactions ?? EMPTY_REACTIONS;
    const existing = current.find((item) => item.emoji === emoji);
    const next: ReactionSummary[] = [];

    for (const item of current) {
      if (item.emoji !== emoji) {
        next.push(item);
        continue;
      }
      if (mode === "remove") {
        const count = Math.max(0, item.count - 1);
        if (count === 0) continue;
        next.push(summaryOf(item.emoji, count, mine ? false : item.me, item));
        continue;
      }
      const frameCount = typeof payload.count === "number" && Number.isFinite(payload.count) ? payload.count : null;
      const count = Math.max(0, frameCount ?? item.count + 1);
      if (count === 0) continue;
      next.push(summaryOf(item.emoji, count, mine ? true : item.me, item));
    }

    if (mode === "upsert" && !existing) {
      const frameCount = typeof payload.count === "number" && Number.isFinite(payload.count) ? payload.count : null;
      const count = Math.max(1, frameCount ?? 1);
      next.push(summaryOf(emoji, count, mine, undefined));
    }

    const sorted = sortReactions(next);
    /* Skip the store write entirely when nothing observable changed: `set` would
       re-render every subscriber of the timeline for a repeated frame. */
    const signature = (list: readonly ReactionSummary[]): string =>
      [...list]
        .map((item) => `${item.emoji}:${item.count}:${item.me ? 1 : 0}`)
        .sort()
        .join("|");
    if (signature(sorted) === signature(current)) return {};

    return {
      messagesByChat: {
        ...state.messagesByChat,
        [location.chat_id]: list.map((message) =>
          message.id === messageId ? { ...message, reactions: sorted.length > 0 ? sorted : EMPTY_REACTIONS } : message,
        ),
      },
    };
  });
}

/** True when the payload carries a usable attachment array (`null` when absent/invalid). */
function asAttachments(value: unknown): Attachment[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.filter(
    (item): item is Attachment =>
      typeof item === "object" && item !== null && typeof (item as { id?: unknown }).id === "number",
  );
  return items.map((item) => ({ ...item, url: item.url ?? "" }));
}

/** Derive the `kind` of a freshly uploaded message from its attachments. */
function kindOfAttachments(attachments: readonly Attachment[]): MessageKind {
  const first = attachments[0];
  if (!first) return "TEXT";
  const candidate = first.kind as MessageKind;
  return MESSAGE_KINDS.includes(candidate) ? candidate : "OTHER";
}

/** Guess the attachment kind from the browser's `File` (no backend round trip). */
function guessKind(file: File): MessageKind {
  const mime = file.type.toLowerCase();
  const name = file.name.toLowerCase();
  if (mime.startsWith("image/")) {
    if (name.endsWith(".webp") && mime === "image/webp" && /sticker|аниме/.test(name)) return "STICKER";
    return "PHOTO";
  }
  if (mime.startsWith("video/")) return "VIDEO";
  if (mime.startsWith("audio/")) return mime.includes("ogg") || mime.includes("opus") ? "VOICE" : "AUDIO";
  return "DOCUMENT";
}

/**
 * Locally fabricated media message for the mock/demo mode.
 *
 * `URL.createObjectURL` is used so the picked file is actually previewable. Every
 * blob URL is tracked so it can be revoked in *three* situations:
 *
 * 1. after `MOCK_BLOB_TTL_MS` (the preview had its minute even if the message is
 *    still on screen),
 * 2. when the page unloads (`pagehide`/`beforeunload`), so a closed tab does not
 *    pin the `File` handle forever,
 * 3. eagerly, when the demo dataset is reset (`revokeAllMockBlobs`).
 *
 * The previous implementation only covered (1) and — worse — scheduled one timer
 * per picked file while never cancelling it, so repeated picks stacked timers that
 * outlived the component tree.
 */
const MOCK_BLOB_TTL_MS = 60_000;
const mockBlobTimers = new Map<string, number>();
const mockBlobUrls = new Set<string>();

function revokeMockBlob(url: string): void {
  const timer = mockBlobTimers.get(url);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    mockBlobTimers.delete(url);
  }
  if (mockBlobUrls.delete(url)) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* some browsers throw on an already-revoked URL */
    }
  }
}

/** Revoke every live mock blob URL (called on logout and on page unload). */
export function revokeAllMockBlobs(): void {
  for (const url of [...mockBlobUrls]) revokeMockBlob(url);
}

let unloadGuardInstalled = false;

/** Install the page-unload guard exactly once, lazily, on the first mock upload. */
function installMockBlobUnloadGuard(): void {
  if (unloadGuardInstalled || typeof window === "undefined") return;
  unloadGuardInstalled = true;
  const release = (): void => revokeAllMockBlobs();
  window.addEventListener("pagehide", release);
  window.addEventListener("beforeunload", release);
}

function trackMockBlob(url: string): void {
  if (!url.startsWith("blob:")) return;
  mockBlobUrls.add(url);
  const timer = window.setTimeout(() => revokeMockBlob(url), MOCK_BLOB_TTL_MS);
  mockBlobTimers.set(url, timer);
  installMockBlobUnloadGuard();
}

function buildLocalMediaMessage(args: {
  chatId: number;
  operator: Operator;
  caption: string;
  replyToId: number | null;
  replyToTgMsgId: number | null;
  files: readonly File[];
}): Message {
  const { chatId, operator, caption, replyToId, replyToTgMsgId, files } = args;
  /* One id for the message *and* its attachments: two independent
     `-Math.abs(Date.now())` calls in the same millisecond used to disagree, so the
     attachment rows pointed at a message id that did not exist. */
  const messageId = -Math.abs(Date.now());
  const token = uuid();
  const attachments: Attachment[] = files.map((file, index) => {
    const url = typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : "";
    trackMockBlob(url);
    return {
      id: index + 1,
      message_id: messageId,
      kind: guessKind(file),
      file_name: file.name,
      mime_type: file.type || null,
      size_bytes: file.size,
      width: null,
      height: null,
      duration_seconds: null,
      url,
      thumbnail_url: null,
    };
  });

  return {
    id: messageId,
    chat_id: chatId,
    tg_msg_id: null,
    sender_type: "OPERATOR",
    sender_operator_id: operator.id,
    sender_name: operator.display_name,
    sender_tg_id: null,
    text: caption,
    reply_to_id: replyToId,
    reply_to_tg_msg_id: replyToTgMsgId,
    phone: null,
    is_deleted_in_tg: false,
    deleted_at: null,
    sla_incident_id: null,
    delivery_status: "sent",
    is_outgoing: true,
    client_nonce: token,
    created_at: new Date().toISOString(),
    kind: kindOfAttachments(attachments),
    caption: caption || null,
    attachments,
    reactions: [],
  };
}

/**
 * Serialize reaction writes per message.
 *
 * `next()` runs only after the previous request for the same message settled, so
 * two rapid clicks cannot interleave (last-write-wins on the server) and the
 * helper returns the *final* settled state to the caller.
 */
function enqueueReaction(messageId: number, task: () => Promise<void>): Promise<void> {
  const previous = reactionInFlight.get(messageId) ?? Promise.resolve();
  const chained = previous.then(task, task).finally(() => {
    if (reactionInFlight.get(messageId) === chained) reactionInFlight.delete(messageId);
  });
  reactionInFlight.set(messageId, chained);
  return chained;
}

/** Debounced REST refresh so WS reaction frames pick up Telegram display names. */
const reactionNameRefreshAt = new Map<number, number>();
const REACTION_NAME_REFRESH_MS = 400;

async function refreshReactionNames(messageId: number): Promise<void> {
  if (!Number.isFinite(messageId) || messageId <= 0) return;
  const now = Date.now();
  const previous = reactionNameRefreshAt.get(messageId) ?? 0;
  if (now - previous < REACTION_NAME_REFRESH_MS) return;
  reactionNameRefreshAt.set(messageId, now);
  try {
    const response = await api.getReactions(messageId);
    const items = Array.isArray(response?.items) ? response.items : [];
    rememberConfirmed(messageId, items);
    useCRMStore.setState((state) => {
      const location = findMessageById(state.messagesByChat, messageId);
      if (!location) return {};
      const list = state.messagesByChat[location.chat_id];
      if (!list) return {};
      const sorted = sortReactions(items.map((item) => ({ ...item })));
      return {
        messagesByChat: {
          ...state.messagesByChat,
          [location.chat_id]: list.map((message) =>
            message.id === messageId
              ? { ...message, reactions: sorted.length > 0 ? sorted : EMPTY_REACTIONS }
              : message,
          ),
        },
      };
    });
  } catch {
    /* best-effort: counter from the WS frame stays visible */
  }
}

/* -------------------------------------------------- CONTRACTS_V3 §2 — edits */

/**
 * Coerce an arbitrary WS/`GET` payload into a `MessageEdit`, or `null`.
 *
 * The backend is the single source of truth, but a socket frame is untrusted
 * input: a malformed edit must never reach `editHistory` and break the list.
 */
function asMessageEdit(value: unknown): MessageEdit | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Partial<MessageEdit>;
  if (typeof candidate.id !== "number" || !Number.isFinite(candidate.id)) return null;
  if (typeof candidate.message_id !== "number" || !Number.isFinite(candidate.message_id)) return null;
  if (typeof candidate.created_at !== "string") return null;
  const source = candidate.source === "CRM" ? "CRM" : "TELEGRAM";
  return {
    id: candidate.id,
    message_id: candidate.message_id,
    source,
    old_text: typeof candidate.old_text === "string" ? candidate.old_text : "",
    new_text: typeof candidate.new_text === "string" ? candidate.new_text : "",
    operator_id: typeof candidate.operator_id === "number" ? candidate.operator_id : null,
    actor_name: typeof candidate.actor_name === "string" ? candidate.actor_name : null,
    created_at: candidate.created_at,
  };
}

/** Sanitize a `GET /edits` response; `null` when the shape is not an array. */
function asMessageEdits(value: unknown): MessageEdit[] | null {
  if (!Array.isArray(value)) return null;
  const items: MessageEdit[] = [];
  for (const raw of value) {
    const edit = asMessageEdit(raw);
    if (edit) items.push(edit);
  }
  return items;
}

/**
 * Append `edit` unless an entry with the same `id` is already known.
 *
 * `MESSAGE_EDITED` is broadcast to *every* socket and may be re-delivered after
 * a reconnect, so the history must be idempotent by `id` (§2.6).
 */
function withEdit(history: Record<number, MessageEdit[]>, edit: MessageEdit): Record<number, MessageEdit[]> {
  const current = history[edit.message_id] ?? EMPTY_EDITS;
  if (current.some((item) => item.id === edit.id)) return history;
  const next = [...current, edit].sort((left, right) => left.id - right.id);
  return { ...history, [edit.message_id]: next };
}

/* ------------------------------------------- CONTRACTS_V3 §1 — forwarding */

/**
 * Merge a forwarded copy into the target timeline — only when that chat is
 * already loaded. Loading it on demand would fabricate a busy state for a chat
 * the operator is not looking at; the next `loadMessages` picks it up anyway.
 */
function mergeIntoLoadedChat(
  messagesByChat: Record<number, Message[]>,
  chatId: number,
  message: Message,
): Record<number, Message[]> {
  if (!Array.isArray(messagesByChat[chatId])) return messagesByChat;
  return { ...messagesByChat, [chatId]: mergeMessage(messagesByChat[chatId], message) };
}

let wsClient: WsClient | null = null;
let heartbeatTimer: number | null = null;

/* --------------------------------------------- CONTRACTS_V5 §6 — search */

/** Debounce window before a keystroke turns into a request (§6.3). */
const SEARCH_DEBOUNCE_MS = 250;
/** `limit=20` — exactly what the backend contract documents (§6.2). */
const SEARCH_PAGE_LIMIT = 20;
/** Server-side cap of `q` (§6.2: 1..200). */
const MAX_SEARCH_QUERY_LENGTH = 200;
/** Messages fetched on each side of the hit when the chat is cold. */
const SEARCH_CONTEXT_LIMIT = 50;

let searchTimer: number | null = null;
let searchAbort: AbortController | null = null;
/** Monotonic stamp: only the newest request is allowed to write its results. */
let searchRequestSeq = 0;
/* ---------------------------------------------- E4a — the parallel «Веб» segment */
/** Shorter than this, the backend answers `[]` by contract — skip the round-trip.
 *  Exported so the overlay can gate its web segment on the same threshold. */
export const WEB_SEARCH_MIN_LEN = 2;
let webSearchAbort: AbortController | null = null;
/** Monotonic stamp for the web segment (its own stale guard, not the TG one). */
let webSearchSeq = 0;

/** Sprint 30.10 wave 2: pending flash auto-clear, so a re-jump can reset it. */
let highlightTimer: number | null = null;

/** B-3 — upload batch → client_nonce, reused until the upload succeeds. */
const pendingUploadNonces = new Map<string, string>();

function cancelPendingSearch(): void {
  if (searchTimer !== null) {
    window.clearTimeout(searchTimer);
    searchTimer = null;
  }
  if (searchAbort !== null) {
    searchAbort.abort();
    searchAbort = null;
  }
  searchRequestSeq += 1;
  /* E4a: the parallel «Веб» segment dies with its query — otherwise a keystroke
     that was fired 200 ms ago would repopulate the segment after the close. */
  if (webSearchAbort !== null) {
    webSearchAbort.abort();
    webSearchAbort = null;
  }
  webSearchSeq += 1;
}

/** Coerce an untrusted `match_spans` payload into sorted, in-range pairs. */
function asMatchSpans(value: unknown, length: number): [number, number][] {
  if (!Array.isArray(value)) return [];
  const spans: [number, number][] = [];
  for (const raw of value) {
    if (!Array.isArray(raw) || raw.length < 2) continue;
    const start = Number(raw[0]);
    const end = Number(raw[1]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const from = Math.max(0, Math.min(length, Math.trunc(start)));
    const to = Math.max(from, Math.min(length, Math.trunc(end)));
    if (to > from) spans.push([from, to]);
  }
  return spans.sort((left, right) => left[0] - right[0]);
}

/** Sanitize one `SearchHitOut`; `null` when it cannot be rendered. */
function asSearchHit(value: unknown): SearchHit | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Partial<SearchHit> & { message?: unknown };
  const chatId = Number(candidate.chat_id);
  const message = candidate.message as Message | undefined;
  if (!Number.isFinite(chatId)) return null;
  if (!message || typeof message !== "object") return null;
  const messageId = Number(message.id);
  if (!Number.isFinite(messageId)) return null;

  const text = typeof message.text === "string" ? message.text : "";
  const caption = typeof message.caption === "string" ? message.caption : "";
  const snippet =
    typeof candidate.snippet === "string" && candidate.snippet.length > 0
      ? candidate.snippet
      : (caption || text || "(без текста)").slice(0, 160);

  return {
    chat_id: chatId,
    chat_title: typeof candidate.chat_title === "string" ? candidate.chat_title : "",
    chat_merchant_code: typeof candidate.chat_merchant_code === "string" ? candidate.chat_merchant_code : null,
    message: { ...message, chat_id: chatId },
    snippet,
    match_spans: asMatchSpans(candidate.match_spans, snippet.length),
    score: Number.isFinite(candidate.score) ? Number(candidate.score) : 0,
  };
}

/**
 * Sanitize one E4a `WebSearchRow` (defensive: the wire is untrusted); `null`
 * when the row cannot be rendered (a junk id must never navigate the top frame
 * to a junk URL). Exported as a test seam (pure function).
 */
export function isWebSearchRow(value: unknown): WebSearchRow | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  const conversationId = Number(candidate.chatwoot_conversation_id);
  if (!Number.isFinite(conversationId) || !Number.isInteger(conversationId) || conversationId <= 0) {
    return null;
  }
  const crmChatId = candidate.crm_chat_id;
  const lastActivity = candidate.last_activity_at;
  const unread = candidate.unread_count;
  return {
    chatwoot_conversation_id: conversationId,
    crm_chat_id:
      typeof crmChatId === "number" && Number.isInteger(crmChatId) && crmChatId > 0 ? crmChatId : null,
    title: typeof candidate.title === "string" ? candidate.title : "",
    contact_name: typeof candidate.contact_name === "string" ? candidate.contact_name : null,
    status: typeof candidate.status === "string" && candidate.status ? candidate.status : null,
    unread_count:
      typeof unread === "number" && Number.isInteger(unread) && unread >= 0 ? unread : null,
    last_activity_at:
      typeof lastActivity === "number" && Number.isFinite(lastActivity) && lastActivity > 0
        ? lastActivity
        : null,
    preview: typeof candidate.preview === "string" && candidate.preview ? candidate.preview : null,
  };
}

/**
 * Local substring scan used in demo mode, where there is no `/api/search`.
 *
 * `toLowerCase` on both sides gives the same case-insensitive behaviour the
 * backend gets from `pg_trgm` (invariant §8.8: substring, not word matching).
 */
function searchMockMessages(
  messagesByChat: Record<number, Message[]>,
  chats: readonly UiChatItem[],
  query: string,
): SearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const titles = new Map(chats.map((chat) => [chat.id, chat]));
  const hits: SearchHit[] = [];

  for (const [key, list] of Object.entries(messagesByChat)) {
    const chatId = Number(key);
    const chat = titles.get(chatId);
    for (const message of list) {
      const body = message.caption?.trim() || message.text || "";
      const index = body.toLowerCase().indexOf(needle);
      if (index === -1) continue;
      const from = Math.max(0, index - 40);
      const to = Math.min(body.length, index + needle.length + 60);
      const prefix = from > 0 ? "…" : "";
      const snippet = `${prefix}${body.slice(from, to)}${to < body.length ? "…" : ""}`;
      const start = prefix.length + (index - from);
      hits.push({
        chat_id: chatId,
        chat_title: chat?.title ?? `Chat ${chatId}`,
        chat_merchant_code: chat?.merchant_code ?? null,
        message,
        snippet,
        match_spans: [[start, start + needle.length]],
        score: 1,
      });
    }
  }

  return hits.sort((left, right) => right.message.created_at.localeCompare(left.message.created_at));
}

/**
 * Load a window of history around `messageId` and stitch it into the timeline.
 *
 * `GET /messages?before_id=N` answers "the newest `limit` messages older than
 * N", so one call *below* the id and one from the newest page cover the window
 * from both sides. Everything is merged through `mergeServerMessages`, which is
 * idempotent by id — the operator's already-loaded messages (and optimistic
 * ones) are never lost, they are only enriched.
 */
async function loadContextAround(chatId: number, messageId: number): Promise<void> {
  const [below, above] = await Promise.allSettled([
    api.listMessages(chatId, SEARCH_CONTEXT_LIMIT, messageId + 1),
    api.listMessages(chatId, SEARCH_CONTEXT_LIMIT),
  ]);

  const collected: Message[] = [];
  if (below.status === "fulfilled" && Array.isArray(below.value.items)) collected.push(...below.value.items);
  if (above.status === "fulfilled" && Array.isArray(above.value.items)) collected.push(...above.value.items);

  const failure = below.status === "rejected" ? below.reason : above.status === "rejected" ? above.reason : null;
  if (collected.length === 0 && failure) throw failure;

  useCRMStore.setState((state) => ({
    messagesByChat: {
      ...state.messagesByChat,
      [chatId]: mergeServerMessages(state.messagesByChat[chatId] ?? [], collected),
    },
  }));
}

/** Wait (briefly) for `#msg-<id>` to exist so the flash lands on a real node. */
function waitForMessageNode(messageId: number, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = (): void => {
      if (document.getElementById(`msg-${messageId}`)) {
        resolve(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      window.setTimeout(check, 60);
    };
    check();
  });
}


/* ------------------------------------------------------------------ store */

export const useCRMStore = create<CRMState>((set, get) => ({
  mode: FORCED_MOCK ? "mock" : "live",
  connection: "connecting",
  wsLatencyMs: null,
  authLoading: false,
  authError: null,
  operator: null,
  /* SUPERADMIN-WAVE (regression-fix): bootstrap() flips it in every exit. */
  bootstrapped: false,
  operators: [],
  slaStats: null,

  chats: [],
  filter: "all",
  selectedChatId: null,
  loadingChats: false,
  pinnedChatIds: readPinnedChatIds(null),

  colleagues: [],
  internalChats: [],
  activeCall: null,
  deskView: "chats",

  messagesByChat: {},
  messagesHasMoreByChat: {},
  loadingMessages: false,
  replyTargetId: null,
  replyQuote: null,
  draft: "",
  draftsByChat: {},
  highlightMessageId: null,
  highlightTick: 0,
  sending: false,
  /* CR-12 — internal per-chat notes, loaded once per chat on first open. */
  notesByChat: {},
  notesLoading: {},

  typingLocks: {},
  myLockChatId: null,
  chatViewersByChat: {},

  /* CONTRACTS_V3 §3.2 — edit mode (one message at a time across the whole app) */
  editingMessageId: null,
  editingDraft: "",
  editHistory: {},
  editHistoryLoading: {},
  editHistoryError: {},
  editHistoryOpen: {},

  /* CONTRACTS_V3 §1 — forward dialog */
  forwardSource: null,
  forwardSubmitting: false,
  forwardError: null,

  /* CONTRACTS_V5 §5 — editable quick replies */
  quickReplies: [],
  quickRepliesLoading: false,
  quickRepliesError: null,
  quickReplyPendingId: null,
  quickReplyMutating: false,

  /* AT-MENTION-WAVE §2.2 — group bot roster cache */
  chatBots: {},
  chatBotsLoading: {},



  /* CONTRACTS_V5 §6 — global search */
  searchOpen: false,
  searchQuery: "",
  searchResults: [],
  searchLoading: false,
  searchError: null,
  searchSender: "all",

  /* E4a — Ctrl+K «Веб (Chatwoot)» segment */
  webSearchRows: [],
  webSearchLoading: false,

  /* task-20 — звук уведомлений. Значение приходит из localStorage (см. ниже). */
  soundEnabled: readStoredSound(),

  toasts: [],

  /* ------------------------------------------------------------ bootstrap */

  bootstrap: async () => {
    const storedToken = window.localStorage.getItem(TOKEN_KEY);
    const storedOperator = window.localStorage.getItem(OPERATOR_KEY);
    const hasCookieSession = (() => {
      try {
        return document.cookie.split(";").some((p) => p.trim().startsWith("tgdesk_auth="));
      } catch {
        return false;
      }
    })();

    if (FORCED_MOCK || (!storedToken && !hasCookieSession)) {
      if (FORCED_MOCK) {
        activateMock(set, get);
        get().pushToast("info", "Mock mode — running on the bundled demo dataset.");
        /* SUPERADMIN-WAVE (regression-fix): bootstrap verdict reached. */
        set({ bootstrapped: true });
        return;
      }
      set({ connection: "closed", bootstrapped: true });
      return;
    }

    if (storedToken) api.setToken(storedToken);
    try {
      const me = await api.me();
      set({ operator: me, mode: "live", pinnedChatIds: readPinnedChatIds(me.id) });
      /* Prefer cookie session: drop any leftover JWT from shared localStorage. */
      try {
        window.localStorage.removeItem(TOKEN_KEY);
      } catch {
        /* ignore */
      }
      await hydrate(set, get);
      connectWs(get, set);
      /* SUPERADMIN-WAVE (regression-fix): bootstrap verdict reached. */
      set({ bootstrapped: true });
    } catch (error) {
      const authDead = error instanceof ApiError && error.isAuthError;
      if (authDead) {
        /* Expired / foreign session — drop the durable JWT so the next boot
           does not keep retrying a dead bearer. Cookie marker is cleared by
           the logout endpoint when the operator explicitly signs out. */
        try {
          window.localStorage.removeItem(TOKEN_KEY);
        } catch {
          /* ignore */
        }
        api.setToken(null);
      }
      /* Network / 5xx: KEEP the token. Wiping it on a blip forced JWT-only
         desks onto EmbeddedAuthScreen with no way to recover without SSO. */
      set({ operator: null, connection: "closed" });
      /* FSD-1 — mock is a build-time demo facility: only a build with
         `VITE_MOCK_MODE="true"` may ever activate it. A live build keeps the
         (empty) live state and shows the login surface instead of flashing
         the demo dataset while the network recovers. */
      if (FORCED_MOCK && !storedOperator) activateMock(set, get);
      /* SUPERADMIN-WAVE (regression-fix): bootstrap verdict reached. */
      set({ bootstrapped: true });
      if (!authDead && !FORCED_MOCK) {
        get().pushToast(
          "error",
          error instanceof Error
            ? error.message
            : "Не удалось восстановить сессию — проверьте сеть и обновите страницу.",
        );
      }
    }
  },

  /* ---------------------------------------------------------------- auth */

  login: async (username, password) => {
    set({ authLoading: true, authError: null });
    try {
      const response = await api.login(username, password);
      const operator = defaultMessageFlags(response.operator);
      /* Keep JWT in memory for WS AUTH; the durable session is the HttpOnly cookie. */
      api.setToken(response.access_token);
      try {
        window.localStorage.removeItem(TOKEN_KEY);
        window.localStorage.setItem(OPERATOR_KEY, JSON.stringify(operator));
      } catch {
        /* Private mode: in-memory + cookie still authenticate. */
      }
      set({
        operator,
        mode: "live",
        authLoading: false,
        authError: null,
        bootstrapped: true,
        pinnedChatIds: readPinnedChatIds(operator.id),
      });
      try {
        await hydrate(set, get);
        connectWs(get, set);
      } catch (hydrateError) {
        /* Credentials already accepted — do not bounce back to the login form
           with a misleading "Login failed". Surface the data-plane error and
           still open WS so presence/realtime can recover. */
        if (hydrateError instanceof ApiError && hydrateError.isAuthError) {
          get().logout();
          set({ authLoading: false, authError: hydrateError.message });
          return false;
        }
        get().pushToast(
          "error",
          hydrateError instanceof Error
            ? hydrateError.message
            : "Вход выполнен, но не удалось загрузить чаты.",
        );
        connectWs(get, set);
      }
      return true;
    } catch (error) {
      const message = error instanceof ApiError ? error.message : "Login failed";
      set({ authLoading: false, authError: message });
      return false;
    }
  },

  logout: () => {
    const { mode, myLockChatId } = get();
    if (mode === "live") {
      if (myLockChatId !== null) wsClient?.unlockChat(myLockChatId);
      void api.logout().catch(() => undefined);
    }
    wsClient?.disconnect();
    wsClient = null;
    if (heartbeatTimer !== null) {
      window.clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    window.localStorage.removeItem(TOKEN_KEY);
    window.localStorage.removeItem(OPERATOR_KEY);
    api.setToken(null);
    /* Demo blob URLs and cached reaction baselines belong to the session that is
       ending — releasing them here keeps a logout from leaking `File` handles. */
    revokeAllMockBlobs();
    confirmedReactions.clear();
    reactionInFlight.clear();
    pendingUploadNonces.clear();
    cancelPendingSearch();
    /* FSD-1 (Flash of Stale Data) — the operator switch: NOTHING of the previous
       session may survive into the next render. The old store kept the notes,
       the bot rosters, the quick replies and the web segment, so the next
       operator's very first frames were painted from the previous operator's
       data (and a logged-out user could still see chat content for a moment).
       These keys reset the whole working set; `slaStats` too, so the TopBar
       never shows the previous operator's AVG REPLY / SLA. */
    /* Sequence guards: a new session supersedes every in-flight load, so any
       straggler response is dropped instead of writing the old session's data. */
    chatListRequestSeq += 1;
    messageLoadSeq += 1;
    notesLoadSeq += 1;
    useWebChatStore.getState().resetWebChats();
    set({
      operator: null,
      chats: [],
      operators: [],
      messagesByChat: {},
      messagesHasMoreByChat: {},
      selectedChatId: null,
      pinnedChatIds: [],
      typingLocks: {},
      myLockChatId: null,
      chatViewersByChat: {},
      draft: "",
      draftsByChat: {},
      replyTargetId: null,
      replyQuote: null,
      slaStats: null,
      connection: "closed",
      authLoading: false,
      authError: null,
      /* FSD-1 — the dictionaries the old logout forgot. */
      notesByChat: {},
      notesLoading: {},
      chatBots: {},
      chatBotsLoading: {},
      quickReplies: [],
      quickRepliesLoading: false,
      quickRepliesError: null,
      quickReplyPendingId: null,
      quickReplyMutating: false,
      colleagues: [],
      internalChats: [],
      activeCall: null,
      deskView: "chats",
      highlightMessageId: null,
      highlightTick: 0,
      forwardSource: null,
      forwardSubmitting: false,
      forwardError: null,
      webSearchRows: [],
      webSearchLoading: false,
      loadingChats: false,
      loadingMessages: false,
      /* CONTRACTS_V3 — no editor/dialog/history may survive the session. */
      editingMessageId: null,
      editingDraft: "",
      editHistory: {},
      editHistoryLoading: {},
      editHistoryError: {},
      editHistoryOpen: {},
      /* CONTRACTS_V5 §6 — no search session may outlive the operator. */
      searchOpen: false,
      searchQuery: "",
      searchResults: [],
      searchLoading: false,
      searchError: null,
    });
  },

  /* --------------------------------------------------------------- shift */

  setShift: async (status) => {
    const { operator, mode } = get();
    if (!operator) return;
    if (mode === "mock") {
      set({ operator: { ...operator, shift_status: status } });
      get().pushToast("warning", `Mock mode: shift set to ${status} (not persisted).`);
      return;
    }
    try {
      const updated = await api.setShiftStatus(status);
      set({ operator: updated });
      get().pushToast(
        status === "ONLINE" ? "success" : "warning",
        status === "ONLINE"
          ? "You are ONLINE — SLA incidents will be round-robin assigned to you."
          : `Shift set to ${status}. New incidents will skip you.`,
      );
      const stats = await api.slaStats().catch(() => null);
      if (stats) set({ slaStats: stats });
    } catch (error) {
      get().pushToast("error", error instanceof ApiError ? error.message : "Could not update shift status");
    }
  },

  /* --------------------------------------------------------------- chats */

  setFilter: (filter) => {
    set({ filter });
    wsClient?.setFilter(filter);
    /* «Коллеги» needs its own data source: the internal conversations live behind
       /api/internal/chats, not in the merchant list. */
    if (filter === "colleagues") void get().loadColleagues();
    /* THE TAB BUG (fixed): switching tabs must load the correct, FRESH list for
       the selected tab. The list used to be purely local — the tabs rendered
       whatever happened to be in memory, which after a subset-filter poll (or a
       stale load) meant the wrong group's conversations or a frozen list. */
    void get().refreshChats(filter, { loading: true });
  },

  /**
   * One server-sourced chat-list refresh for the active view.
   *
   * Race guard: rapid tab switches start several requests; only the newest one
   * is allowed to write its result (`chatListRequestSeq`), so a slow answer can
   * never overwrite the list of the tab the operator actually selected. A
   * failure keeps the previous list (degrade, don't blank) — same policy as the
   * safety-net poll.
   */
  refreshChats: async (filter, options) => {
    const { mode, operator } = get();
    if (mode !== "live" || !operator) return;
    const target = filter ?? get().filter;
    const seq = (chatListRequestSeq += 1);
    const withLoading = options?.loading !== false;
    if (withLoading) set({ loadingChats: true });
    try {
      const [items, stats] = await Promise.all([
        api.listAllChats(target),
        api.slaStats().catch(() => null),
      ]);
      if (seq !== chatListRequestSeq) return; // superseded by a newer request
      const now = Date.now();
      set((current) => ({
        chats: mergeChatListPage(current.chats, items, target, now),
        ...(stats ? { slaStats: stats } : {}),
      }));
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError) {
        get().logout();
        return;
      }
      /* offline — the WS updates and the next poll keep the list alive */
    } finally {
      if (seq === chatListRequestSeq && withLoading) set({ loadingChats: false });
    }
  },

  /* ------------------------------------------- «Коллеги» (contract V4 §12/§13) */

  loadColleagues: async () => {
    try {
      const [roster, chats] = await Promise.all([api.roster(), api.internalChats()]);
      const internal = chats.items ?? [];
      const mapped = internal.map(
        (chat) =>
          ({
            id: chat.id,
            tg_chat_id: null,
            title: chat.title,
            username: null,
            merchant_code: null,
            unread_count: chat.unread_count ?? 0,
            assigned_operator_id: null,
            assigned_operator_name: null,
            last_message: null,
            sla: null,
            kind: "INTERNAL" as const,
            members: chat.members,
          }) as unknown as UiChatItem,
      );
      set((state) => {
        const keep = state.chats.filter((chat) => chat.kind !== "INTERNAL");
        return {
          colleagues: roster.items ?? [],
          internalChats: internal,
          chats: sortChats([...keep, ...mapped]),
        };
      });
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError) get().logout();
      else get().pushToast("error", error instanceof Error ? error.message : "Не удалось загрузить коллег");
    }
  },

  addFriend: async (operatorId) => {
    try {
      await api.addFriend(operatorId);
      await get().loadColleagues();
      get().pushToast("success", "Коллега добавлен в друзья");
    } catch (error) {
      get().pushToast("error", error instanceof Error ? error.message : "Не удалось добавить");
    }
  },

  removeFriend: async (operatorId) => {
    try {
      await api.removeFriend(operatorId);
      await get().loadColleagues();
    } catch (error) {
      get().pushToast("error", error instanceof Error ? error.message : "Не удалось убрать");
    }
  },

  startDirectChat: async (operatorId) => {
    try {
      const chat = await api.createDirectChat(operatorId);
      await get().loadColleagues();
      const existing = get().chats.find((item) => item.id === chat.id);
      if (!existing) {
        set((state) => ({
          chats: [
            ...state.chats,
            {
              id: chat.id,
              tg_chat_id: null,
              title: chat.title,
              username: null,
              merchant_code: null,
              unread_count: 0,
              assigned_operator_id: null,
              assigned_operator_name: null,
              last_message: null,
              sla: null,
              kind: "INTERNAL",
              members: chat.members,
            } as unknown as UiChatItem,
          ],
        }));
      }
      await get().selectChat(chat.id);
    } catch (error) {
      get().pushToast("error", error instanceof Error ? error.message : "Не удалось открыть диалог");
    }
  },

  createGroupChat: async (title, memberIds) => {
    try {
      const chat = await api.createGroupChat(title, memberIds);
      await get().loadColleagues();
      set((state) => ({
        chats: [
          ...state.chats,
          {
            id: chat.id,
            tg_chat_id: null,
            title: chat.title,
            username: null,
            merchant_code: null,
            unread_count: 0,
            assigned_operator_id: null,
            assigned_operator_name: null,
            last_message: null,
            sla: null,
            kind: "INTERNAL",
            members: chat.members,
          } as unknown as UiChatItem,
        ],
      }));
      await get().selectChat(chat.id);
      get().pushToast("success", "Группа создана");
    } catch (error) {
      get().pushToast("error", error instanceof Error ? error.message : "Не удалось создать группу");
    }
  },

  setDeskView: (view) => {
    set({ deskView: view });
    if (view === "calls") void get().loadColleagues();
  },

  refreshActiveCall: async () => {
    if (get().mode !== "live" || !get().operator) return;
    try {
      const call = await api.activeCall();
      const next = call?.id ? call : null;
      set({ activeCall: next });
      callMedia.setMyOperatorId(get().operator?.id ?? null);
      callMedia.sync(next);
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError) get().logout();
    }
  },

  startCall: async (chatId, media = "voice") => {
    try {
      callMedia.setMyOperatorId(get().operator?.id ?? null);
      await callMedia.armLocal(media);
      const call = await api.startCall(chatId, media);
      set({ activeCall: call, deskView: "chats" });
      callMedia.sync(call);
    } catch (error) {
      get().pushToast("error", error instanceof Error ? error.message : "Не удалось начать звонок");
    }
  },

  startCallWithOperator: async (operatorId, media = "voice") => {
    try {
      const chat = await api.createDirectChat(operatorId);
      await get().loadColleagues();
      await get().startCall(chat.id, media);
    } catch (error) {
      get().pushToast("error", error instanceof Error ? error.message : "Не удалось начать звонок");
    }
  },

  startGroupCall: async (memberIds, media = "voice", title) => {
    try {
      if (!memberIds.length) {
        get().pushToast("warning", "Выберите участников группового звонка");
        return;
      }
      const existing = findInternalChatByMembers(get().internalChats, memberIds, get().operator?.id ?? null);
      const chat =
        existing ??
        (await api.createGroupChat(
          title?.trim() || defaultGroupTitle(get().colleagues, memberIds),
          memberIds,
        ));
      await get().loadColleagues();
      await get().startCall(chat.id, media);
    } catch (error) {
      get().pushToast("error", error instanceof Error ? error.message : "Не удалось начать групповой звонок");
    }
  },

  acceptCall: async (callId) => {
    try {
      callMedia.setMyOperatorId(get().operator?.id ?? null);
      const media = get().activeCall?.media === "video" ? "video" : "voice";
      await callMedia.armLocal(media);
      const call = await api.acceptCall(callId);
      set({ activeCall: call });
      await callMedia.start(call, true);
    } catch (error) {
      get().pushToast("error", error instanceof Error ? error.message : "Не удалось принять звонок");
    }
  },

  declineCall: async (callId) => {
    try {
      await api.declineCall(callId);
      set({ activeCall: null });
      callMedia.stop();
    } catch (error) {
      get().pushToast("error", error instanceof Error ? error.message : "Не удалось отклонить звонок");
    }
  },

  hangupCall: async (callId) => {
    try {
      await api.hangupCall(callId);
      set({ activeCall: null });
      callMedia.stop();
    } catch (error) {
      get().pushToast("error", error instanceof Error ? error.message : "Не удалось завершить звонок");
    }
  },

  selectChat: async (chatId, options) => {
    /* CONTRACTS_V5 §6.3 — `preserveContext` is set when we arrive from a search
       hit whose window of history is already stitched into `messagesByChat`.
       Without it the unconditional `loadMessages` below replaces that window
       with the newest page, and the message we just jumped to disappears. */
    const preserveContext = options?.preserveContext === true;
    const previous = get().selectedChatId;
    if (previous !== null && previous !== chatId) {
      get().endTyping(previous);
    }
    /* Edit mode is scoped to the message's chat: leaving the chat must not leave
       the composer stuck in "editing" for a message that is no longer visible. */
    if (previous !== chatId && get().editingMessageId !== null) get().cancelEditing();
    /* Per-chat draft: `setDraft` already mirrors into `draftsByChat`; restore the
       saved text for the chat we are entering (empty string when none). */
    const restoredDraft = chatId === null ? "" : (get().draftsByChat[chatId] ?? "");
    set({
      selectedChatId: chatId,
      replyTargetId: null,
      replyQuote: null,
      draft: restoredDraft,
    });
    /* CHAT_VIEWERS — tell the bus which conversation this tab is looking at
       (or none), so colleagues in the same chat can see each other. */
    wsClient?.subscribe(chatId);
    if (chatId === null) return;
    /* CR-12 — warm the internal notes alongside the timeline (fire-and-forget,
       idempotent per chat: a failure simply leaves the panel empty). */
    void get().loadNotes(chatId);
    /* AT-MENTION-WAVE §2.2 — warm the @-mention roster fire-and-forget. The
       contract (V5 §6.3-wipe context) is untouched: the roster is a detached
       side-channel read, never awaited on the switch path, and its failure
       (404 on an old API build, unknown chat) can neither delay nor break the
       chat switch. */
    void get().loadChatBots(chatId);
    const priorUnread =
      get().chats.find((chat) => chat.id === chatId)?.unread_count ?? 0;
    set((state) => ({
      chats: state.chats.map((chat) => (chat.id === chatId ? { ...chat, unread_count: 0 } : chat)),
    }));

    /* A chat we are entering for the first time must still get a timeline; only
       a *cold* preserved chat is left alone (the caller is loading its own window). */
    const loaded = (get().messagesByChat[chatId] ?? []).length > 0;
    if (!preserveContext || !loaded) {
      await get().loadMessages(chatId);
    }

    if (get().mode === "live") {
      /* SMART-CLAIM — reading only clears the server-side unread badge; the
         chat stays in the shared queue until the operator acts on it
         (send / reaction / note / «Взять себе»). No local claim update.
         Confirm with the API: a failed markRead must not leave a sticky 0 that
         poll-merge then prefers over the real server count. */
      void api
        .markRead(chatId)
        .then((result) => {
          const next =
            typeof result.unread_count === "number" && Number.isFinite(result.unread_count)
              ? Math.max(0, result.unread_count)
              : 0;
          set((state) => ({
            chats: state.chats.map((chat) =>
              chat.id === chatId ? { ...chat, unread_count: next } : chat,
            ),
          }));
        })
        .catch(() => {
          set((state) => ({
            chats: state.chats.map((chat) =>
              chat.id === chatId && chat.unread_count === 0
                ? { ...chat, unread_count: priorUnread }
                : chat,
            ),
          }));
        });
    }
  },

  /**
   * SMART-CLAIM — `POST /api/chats/{id}/assign` (`operatorId` = mine takes
   * the chat, `null` releases it back to the shared queue when it was mine).
   *
   * The local chat row is updated from the server answer, so the header
   * button and the «Assigned to Me» tab follow immediately; the CHAT_ASSIGNED
   * WS frame keeps the colleagues' desks in sync. Failures are a toast only.
   */
  assignChat: async (chatId, operatorId) => {
    const { mode } = get();
    const me = get().operator;
    const optimisticName =
      operatorId === null ? null : me?.display_name ?? me?.username ?? null;
    // Optimistic UI so «Взять себе» / «Снять с себя» flip immediately; colleagues
    // still sync via CHAT_ASSIGNED. Roll back on API failure.
    const previous = get().chats.find((chat) => chat.id === chatId);
    set((state) => ({
      chats: state.chats.map((chat) =>
        chat.id === chatId
          ? {
              ...chat,
              assigned_operator_id: operatorId,
              assigned_operator_name: optimisticName,
              turn_grace_until: operatorId === null ? null : chat.turn_grace_until,
            }
          : chat,
      ),
      // Taking the chat clears a stale colleague typing lock on this desk.
      typingLocks:
        operatorId !== null && me && Number(operatorId) === Number(me.id)
          ? Object.fromEntries(
              Object.entries(state.typingLocks).filter(([key]) => Number(key) !== chatId),
            )
          : state.typingLocks,
    }));
    if (mode === "mock") return;
    try {
      const updated = await api.assignChat(chatId, operatorId);
      set((state) => ({
        chats: state.chats.map((chat) =>
          chat.id === chatId
            ? {
                ...chat,
                assigned_operator_id:
                  updated.assigned_operator_id !== undefined
                    ? updated.assigned_operator_id
                    : operatorId,
                assigned_operator_name:
                  updated.assigned_operator_name !== undefined
                    ? updated.assigned_operator_name
                    : optimisticName,
                turn_grace_until:
                  updated.turn_grace_until !== undefined
                    ? updated.turn_grace_until
                    : chat.turn_grace_until,
              }
            : chat,
        ),
      }));
    } catch (error) {
      if (previous) {
        set((state) => ({
          chats: state.chats.map((chat) => (chat.id === chatId ? { ...chat, ...previous } : chat)),
        }));
      }
      if (error instanceof ApiError && error.isAuthError) get().logout();
      get().pushToast(
        "error",
        error instanceof ApiError ? error.message : "Не удалось изменить назначение чата",
      );
    }
  },

  setChatPartyType: async (chatId, partyType) => {
    const { mode } = get();
    const previous = get().chats.find((chat) => chat.id === chatId)?.party_type ?? null;
    set((state) => ({
      chats: state.chats.map((chat) =>
        chat.id === chatId ? { ...chat, party_type: partyType } : chat,
      ),
    }));
    if (mode === "mock") return;
    try {
      const updated = await api.setChatPartyType(chatId, partyType);
      set((state) => ({
        chats: state.chats.map((chat) =>
          chat.id === chatId
            ? { ...chat, party_type: updated.party_type ?? partyType }
            : chat,
        ),
      }));
    } catch (error) {
      set((state) => ({
        chats: state.chats.map((chat) =>
          chat.id === chatId ? { ...chat, party_type: previous } : chat,
        ),
      }));
      if (error instanceof ApiError && error.isAuthError) get().logout();
      get().pushToast(
        "error",
        error instanceof ApiError ? error.message : "Не удалось изменить тип чата",
      );
    }
  },

  /**
   * Smart SLA v2 Rule 4 — the «✓ Отвечено» button.
   *
   * The local chat row loses its clock immediately (the strip disappears in the
   * same frame as the click), then the backend resolves every PENDING incident
   * of the chat, invalidates the shell caches and broadcasts `SLA_RESOLVED`
   * (which every other desk handles too). A failure rolls nothing back visibly
   * — the next chat-list poll restores the true state — and is a toast only.
   */
  dismissSla: async (chatId) => {
    const { mode } = get();
    if (mode === "mock") {
      set((state) => ({
        chats: state.chats.map((chat) =>
          chat.id === chatId ? { ...chat, sla: null, sla_remaining_seconds: null } : chat,
        ),
      }));
      get().pushToast("info", "Mock mode: SLA закрыт только локально (демо-режим).");
      return;
    }
    /* Optimistic: the strip must vanish in the click frame, not after a round trip. */
    const previous = get().chats.find((chat) => chat.id === chatId) ?? null;
    set((state) => ({
      chats: state.chats.map((chat) =>
        chat.id === chatId ? { ...chat, sla: null, sla_remaining_seconds: null } : chat,
      ),
    }));
    try {
      await api.dismissSla(chatId);
    } catch (error) {
      /* Restore the clock we just hid — the server is authoritative. */
      if (previous && previous.sla) {
        set((state) => ({
          chats: state.chats.map((chat) =>
            chat.id === chatId
              ? { ...chat, sla: previous.sla, sla_remaining_seconds: previous.sla_remaining_seconds }
              : chat,
          ),
        }));
      }
      if (error instanceof ApiError && error.isAuthError) {
        get().logout();
        return;
      }
      get().pushToast(
        "error",
        error instanceof ApiError ? error.message : "Не удалось закрыть SLA — попробуйте ещё раз.",
      );
    }
  },

  loadMessages: async (chatId, before) => {
    const { mode } = get();
    /* AT-MENTION-WAVE §2.2 — a bootstrap session restore lands in an already-open
       chat through `loadMessages` without ever passing `selectChat`, so the roster
       is warmed here too; `loadChatBots` is idempotent per chat id. */
    if (mode !== "mock") void get().loadChatBots(chatId);
    /* FSD-1 — only the newest timeline load may write; a slow GET for the chat
       the operator just left is dropped on arrival. */
    const seq = (messageLoadSeq += 1);
    set({ loadingMessages: true });
    try {
      if (mode === "mock") {
        const dataset = createMockDataset();
        const existing = get().messagesByChat[chatId] ?? [];
        const incoming = dataset.messagesByChat[chatId] ?? [];
        const merged = existing.reduce<Message[]>((acc, message) => mergeMessage(acc, message), incoming);
        set((state) => ({ messagesByChat: { ...state.messagesByChat, [chatId]: merged } }));
        return;
      }
      const response = await api.listMessages(chatId, 100, before);
      if (seq !== messageLoadSeq) return; // superseded: chat switch / deletion
      /* Always MERGE into the cached timeline. The previous wipe on a fresh
         page load (`before === undefined ? []`) discarded older rows the
         operator had scrolled up to — so returning to a chat after a quick
         switch (or a search jump racing an in-flight load) dropped the
         anchor message and the pane fell to the newest page. mergeServerMessages
         is idempotent by id, so a newest-page refresh only enriches the cache.
         Honour ``has_more`` so ChatWindow stops paging when history is exhausted (M1). */
      set((state) => {
        const existing = state.messagesByChat[chatId] ?? [];
        const merged = mergeServerMessages(existing, response.items);
        return {
          messagesByChat: { ...state.messagesByChat, [chatId]: merged },
          messagesHasMoreByChat: {
            ...state.messagesHasMoreByChat,
            [chatId]: Boolean(response.has_more),
          },
        };
      });
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError) get().logout();
      get().pushToast("error", error instanceof ApiError ? error.message : "Could not load messages");
    } finally {
      if (seq === messageLoadSeq) set({ loadingMessages: false });
    }
  },

  /* ----------------------------------------- AT-MENTION-WAVE §2.2 — bots */

  /**
   * AT-MENTION-WAVE §2.2 — `GET /api/chats/{id}/bots` into the per-chat cache.
   *
   * Idempotent by design: a chat with a cached roster is skipped, and a chat
   * already in flight is skipped, so the two warm-up call sites (`selectChat` and
   * `loadMessages`) can overlap freely. The roster is written once per session —
   * there is no invalidation because a chat's bot set changes on days, not
   * keystrokes, and the menu re-reads the same cache.
   *
   * Errors are **quiet** on purpose: the roster is decorative. A `404` (unknown
   * chat, or the endpoint not deployed yet) or a network failure must not toast
   * over the desk or mark the chat as bot-less — the failure path simply leaves
   * `chatBots[chatId]` undefined, so the @-menu stays closed and a later
   * re-entry retries.
   */
  loadChatBots: async (chatId) => {
    const { mode, chatBots, chatBotsLoading } = get();
    if (mode === "mock") return;
    if (chatBots[chatId] !== undefined) return;
    if (chatBotsLoading[chatId] === true) return;

    set((state) => ({ chatBotsLoading: { ...state.chatBotsLoading, [chatId]: true } }));
    try {
      const response = await api.getChatBots(chatId);
      const items = asChatBots(response) ?? [];
      set((state) => ({
        chatBots: { ...state.chatBots, [chatId]: items },
        chatBotsLoading: { ...state.chatBotsLoading, [chatId]: false },
      }));
    } catch (error) {
      set((state) => ({ chatBotsLoading: { ...state.chatBotsLoading, [chatId]: false } }));
      /* A dead session is never a quiet error: consistent with the rest of the
         store, a 401 still logs the operator out of the desk. */
      if (error instanceof ApiError && error.status === 401) {
        get().logout();
        return;
      }
      console.warn(`[crm] chat ${chatId}: bot roster unavailable`, error);
    }
  },

  /* ------------------------------------------------------------ messaging */

  setDraft: (text) =>
    set((state) => {
      const chatId = state.selectedChatId;
      if (chatId === null) return { draft: text };
      const draftsByChat = { ...state.draftsByChat };
      if (text.length === 0) delete draftsByChat[chatId];
      else draftsByChat[chatId] = text;
      return { draft: text, draftsByChat };
    }),

  appendToDraft: (text) =>
    set((state) => {
      const trimmed = state.draft.trimEnd();
      const next = trimmed ? `${trimmed}\n${text}` : text;
      const chatId = state.selectedChatId;
      if (chatId === null) return { draft: next };
      const draftsByChat = { ...state.draftsByChat };
      if (next.length === 0) delete draftsByChat[chatId];
      else draftsByChat[chatId] = next;
      return { draft: next, draftsByChat };
    }),

  setReplyTarget: (messageId, quote) =>
    set({ replyTargetId: messageId, replyQuote: messageId === null ? null : quote ?? null }),

  jumpToMessage: (messageId) => {
    /* Sprint 30.10 wave 2: a re-jump to the *same* message must restart the flash.
       `highlightTick` is the view-observable "something new happened" signal when
       the id itself does not change; the stale auto-clear is reset so the fresh
       3.2 s window applies to the re-jump, not to the first one. */
    if (highlightTimer !== null) window.clearTimeout(highlightTimer);
    set((state) => ({ highlightMessageId: messageId, highlightTick: state.highlightTick + 1 }));
    /* Sprint 30.10: 3200 ms — the flash animation is 3s ease-out, so the class
       is removed only after it has fully faded (2000 ms used to cut it short). */
    highlightTimer = window.setTimeout(() => {
      highlightTimer = null;
      if (get().highlightMessageId === messageId) set({ highlightMessageId: null });
    }, 3200);
  },

  clearHighlight: () => {
    if (highlightTimer !== null) window.clearTimeout(highlightTimer);
    highlightTimer = null;
    set({ highlightMessageId: null });
  },

  /* --------------------------------------- CONTRACTS_V5 §6 — global search */

  openSearch: () => set({ searchOpen: true }),

  closeSearch: () => {
    /* Dropping the timer *and* aborting the socket call: a request fired 200 ms
       ago would otherwise resolve after the overlay is gone and repopulate the
       store with results nobody can see. */
    cancelPendingSearch();
    set({ searchOpen: false, searchLoading: false });
  },

  setSearchQuery: (query) => {
    const next = query.slice(0, MAX_SEARCH_QUERY_LENGTH);
    set({ searchQuery: next });
    cancelPendingSearch();

    const trimmed = next.trim();
    if (!trimmed) {
      /* An emptied box clears the list immediately — no request, no spinner. */
      set({ searchResults: [], searchLoading: false, searchError: null });
      return;
    }

    /* Optimistic spinner: the box reacts before the debounce elapses instead of
       showing a 250 ms dead gap. */
    set({ searchLoading: true, searchError: null });
    searchTimer = window.setTimeout(() => {
      searchTimer = null;
      void useCRMStore.getState().runSearch();
    }, SEARCH_DEBOUNCE_MS);
  },

  runSearch: async () => {
    /* An explicit `runSearch` (Enter / sender toggle) supersedes a pending debounce. */
    if (searchTimer !== null) {
      window.clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (searchAbort !== null) searchAbort.abort();

    const { searchQuery, searchSender, mode } = get();
    const query = searchQuery.trim();
    if (!query) {
      set({ searchResults: [], searchLoading: false, searchError: null });
      set({ webSearchRows: [], webSearchLoading: false });
      return;
    }

    /* E4a: the parallel «Веб» segment fires on the same debounce, with its own
       abort/seq and its own 5 s budget. Mock mode has no web backend; a term
       shorter than two characters would answer `[]` anyway, so both cases skip
       the round-trip. A web failure DOWNGRADES the segment to `[]` — it never
       surfaces an error on the TG-side results. */
    if (mode !== "mock" && query.length >= WEB_SEARCH_MIN_LEN) {
      const webSeq = (webSearchSeq += 1);
      const webController = new AbortController();
      webSearchAbort = webController;
      set({ webSearchLoading: true });
      void api
        .webSearch({ q: query, signal: webController.signal })
        .then((response) => {
          if (webSeq !== webSearchSeq) return;
          const rows = Array.isArray(response?.rows)
            ? response.rows.filter(isWebSearchRow)
            : [];
          set({ webSearchRows: rows, webSearchLoading: false });
        })
        .catch(() => {
          if (webSeq !== webSearchSeq) return;
          set({ webSearchRows: [], webSearchLoading: false });
        });
    } else {
      set({ webSearchRows: [], webSearchLoading: false });
    }

    const seq = (searchRequestSeq += 1);
    const controller = new AbortController();
    searchAbort = controller;
    set({ searchLoading: true, searchError: null });

    try {
      if (mode === "mock") {
        const { messagesByChat, chats } = get();
        const items = searchMockMessages(messagesByChat, chats, query);
        if (seq !== searchRequestSeq) return;
        set({ searchResults: items, searchLoading: false, searchError: null });
        return;
      }

      const response: SearchResponse = await api.searchMessages({
        q: query,
        limit: SEARCH_PAGE_LIMIT,
        sender: searchSender,
        signal: controller.signal,
      });

      /* Stale-request guard: a newer keystroke already owns the screen. */
      if (seq !== searchRequestSeq) return;

      const items = Array.isArray(response?.items)
        ? response.items.map(asSearchHit).filter((hit): hit is SearchHit => hit !== null)
        : [];
      set({ searchResults: items, searchLoading: false, searchError: null });
    } catch (error) {
      if (seq !== searchRequestSeq) return;
      if (error instanceof ApiError && error.status === 408) {
        /* Our own AbortController fired — a newer query is in flight. */
        return;
      }
      if (error instanceof ApiError && error.isAuthError) {
        get().logout();
        set({ searchResults: [], searchLoading: false, searchError: null });
        return;
      }
      const detail =
        error instanceof ApiError
          ? error.status === 404
            ? "Поиск ещё не подключён на сервере (/api/search недоступен)."
            : error.message
          : "Не удалось выполнить поиск.";
      set({ searchResults: [], searchLoading: false, searchError: detail });
    } finally {
      if (searchAbort === controller) searchAbort = null;
    }
  },

  clearSearch: () => {
    cancelPendingSearch();
    set({ searchQuery: "", searchResults: [], searchLoading: false, searchError: null });
  },

  setSearchSender: (sender) => {
    if (get().searchSender === sender) return;
    set({ searchSender: sender });
    if (get().searchQuery.trim()) void get().runSearch();
  },

  /* ------------------------------------------------- task-20 — звук */

  /**
   * Переключить звук уведомлений.
   *
   * При включении сразу «праймим» AudioContext: клик по иконке — это жест
   * пользователя, и без него браузер оставил бы контекст в `suspended`, так что
   * первый же реальный звук не прозвучал бы. При выключении праймить нечего.
   */
  toggleSound: () => {
    const next = !get().soundEnabled;
    persistSound(next);
    set({ soundEnabled: next });
    if (next) primeChime();
  },

  primeSound: () => {
    primeChime();
  },

  /**
   * CONTRACTS_V5 §6.3 — "click a result -> the chat opens and the message flashes".
   *
   * The order matters: the overlay closes first (it traps focus), then the
   * context window is stitched in *before* the chat is selected, and only then is
   * `selectChat(..., { preserveContext: true })` allowed to switch the pane — so
   * the timeline already contains `messageId` when `ChatWindow` mounts and its
   * `#msg-<id>` / `flash-target` effect can find the node.
   */
  openMessageInChat: async (chatId, messageId) => {
    get().closeSearch();

    /* Sprint 30.10: arm the highlight BEFORE the chat switch, so every
       pin-to-bottom effect (all guarded by `highlightMessageId !== null`) stays
       dormant while the context page loads and the row centers. */
    set({ highlightMessageId: messageId });

    /* Already on screen -> a plain flash is enough (and instant). */
    const cached = (get().messagesByChat[chatId] ?? []).some((message) => message.id === messageId);
    const target = get().selectedChatId;

    if (!cached && get().mode === "live") {
      try {
        await loadContextAround(chatId, messageId);
      } catch (error) {
        /* Still worth landing in the chat: the operator can scroll by hand. */
        get().pushToast(
          "warning",
          error instanceof ApiError
            ? `Не удалось загрузить контекст: ${error.message}`
            : "Не удалось загрузить контекст — сообщение может быть выше на странице.",
        );
      }
    }

    if (target !== chatId) {
      await get().selectChat(chatId, { preserveContext: true });
    }

    /* Re-affirm: a fresh auto-clear timer runs from here (jumpToMessage resets it). */
    get().jumpToMessage(messageId);
    const found = await waitForMessageNode(messageId);
    if (!found) {
      get().clearHighlight();
      get().pushToast("warning", "Сообщение вне загруженного окна — прокрутите историю вверх.");
    }
  },


  sendMessage: async () => {
    const { selectedChatId, draft, replyTargetId, replyQuote, operator, mode } = get();
    if (selectedChatId === null) return;
    const text = draft.trim();
    if (!text) return;
    if (!operator) return;

    const chatId = selectedChatId;
    /* NON-BLOCKING SEND (the double-send bug): the composer clears instantly
       and the request runs in the background — the operator can type the
       second message and hit Enter BEFORE the first request completes. Every
       in-flight send keeps its OWN optimistic bubble (a unique `nextOptimisticId`)
       and its OWN `client_nonce`, so a response or a NEW_MESSAGE echo replaces
       EXACTLY its bubble and never touches the other pending ones. `sending`
       stays untouched here — it gates file uploads only. */
    set((state) => {
      const draftsByChat = { ...state.draftsByChat };
      delete draftsByChat[chatId];
      return { draft: "", draftsByChat, replyTargetId: null, replyQuote: null };
    });
    get().endTyping(chatId);

    const nonce = uuid();
    const optimistic: Message = {
      id: nextOptimisticId(),
      chat_id: chatId,
      tg_msg_id: null,
      sender_type: "OPERATOR",
      sender_operator_id: operator.id,
      sender_name: operator.display_name,
      sender_tg_id: null,
      text,
      reply_to_id: replyTargetId,
      reply_to_tg_msg_id:
        get().messagesByChat[chatId]?.find((message) => message.id === replyTargetId)?.tg_msg_id ?? null,
      reply_quote: replyQuote,
      phone: null,
      is_deleted_in_tg: false,
      deleted_at: null,
      sla_incident_id: null,
      delivery_status: "pending",
      is_outgoing: true,
      created_at: new Date().toISOString(),
      /* B-1: the optimistic bubble MUST carry the nonce. The server broadcasts
         NEW_MESSAGE *before* answering REST, so the WS echo can arrive while
         the pending bubble is still in the list; without the nonce the twin-drop
         in the NEW_MESSAGE handler cannot match it and the message ends up
         rendered twice (once sorted to the top by its negative id). */
      client_nonce: nonce,
    };

    set((state) => ({
      messagesByChat: {
        ...state.messagesByChat,
        [chatId]: [...(state.messagesByChat[chatId] ?? []), optimistic],
      },
      chats: state.chats.map((chat) =>
        chat.id === chatId
          ? {
              ...chat,
              unread_count: 0,
              last_message: {
                id: optimistic.id,
                text,
                sender_name: operator.display_name,
                is_outgoing: true,
                created_at: optimistic.created_at,
                sender_operator_id: operator.id,
              },
            }
          : chat,
      ),
    }));

    if (mode === "mock") {
      window.setTimeout(() => {
        set((state) => ({
          messagesByChat: {
            ...state.messagesByChat,
            [chatId]: (state.messagesByChat[chatId] ?? []).map((message) =>
              message.id === optimistic.id ? { ...message, delivery_status: "sent" } : message,
            ),
          },
        }));
      }, 350);
      return;
    }

    try {
      const created = await api.sendMessage(chatId, {
        text,
        reply_to_msg_id: replyTargetId,
        reply_quote: replyQuote,
        client_nonce: nonce,
      });
      set((state) => ({
        messagesByChat: {
          ...state.messagesByChat,
          [chatId]: mergeMessage(
            /* B-1: the WS echo of this send may already have inserted the server
               copy (same id). Replacing only the optimistic bubble would then
               leave two rows with `created.id`; drop any such row first — and
               only THIS send's own bubble (`optimistic.id`), never a sibling
               pending bubble of a concurrent send. `mergeMessage` re-sorts
               (optimistic last, ids ascending) so two interleaved sends land
               in the right order. */
            (state.messagesByChat[chatId] ?? []).filter(
              (message) => message.id !== optimistic.id && message.id !== created.id,
            ),
            created,
          ),
        },
        slaStats: get().slaStats,
      }));
      if (replyTargetId !== null) {
        void api.slaStats().then((stats) => set({ slaStats: stats })).catch(() => undefined);
      }
    } catch (error) {
      if (error instanceof ApiError && error.isConflict) {
        const payload = error.payload as { locked_by?: string } | null;
        get().pushToast("warning", `Locked: ${payload?.locked_by ?? "another operator"} is replying to this chat.`);
        set((state) => {
          /* Give the text (and the reply target) back only when the composer is
             free — a concurrent send may already be filling the draft. */
          const restoreComposer = state.selectedChatId === chatId && state.draft === "";
          const restored = restoreComposer ? text : state.draft;
          const draftsByChat = { ...state.draftsByChat };
          if (restoreComposer) {
            draftsByChat[chatId] = text;
          } else if (!draftsByChat[chatId]) {
            draftsByChat[chatId] = text;
          }
          return {
            messagesByChat: {
              ...state.messagesByChat,
              [chatId]: (state.messagesByChat[chatId] ?? []).filter((message) => message.id !== optimistic.id),
            },
            draft: restored,
            draftsByChat,
            replyTargetId: restoreComposer ? (state.replyTargetId ?? replyTargetId) : state.replyTargetId,
            replyQuote: restoreComposer ? (state.replyQuote ?? replyQuote) : state.replyQuote,
          };
        });
      } else {
        set((state) => ({
          messagesByChat: {
            ...state.messagesByChat,
            [chatId]: (state.messagesByChat[chatId] ?? []).map((message) =>
              message.id === optimistic.id ? { ...message, delivery_status: "failed" } : message,
            ),
          },
        }));
        if (error instanceof ApiError && error.isAuthError) get().logout();
        get().pushToast("error", error instanceof ApiError ? error.message : "Message failed");
      }
    }
  },

  retryFailedMessage: async (messageId) => {
    const { selectedChatId, operator, mode } = get();
    if (selectedChatId === null || !operator) return;
    const failed = (get().messagesByChat[selectedChatId] ?? []).find((message) => message.id === messageId);
    if (!failed || failed.delivery_status !== "failed" || !isOptimisticId(failed.id)) return;
    const text = failed.text.trim();
    if (!text) return;

    const chatId = selectedChatId;
    const nonce = uuid();
    set((state) => ({
      messagesByChat: {
        ...state.messagesByChat,
        [chatId]: (state.messagesByChat[chatId] ?? []).map((message) =>
          message.id === messageId
            ? { ...message, delivery_status: "pending", client_nonce: nonce }
            : message,
        ),
      },
    }));

    if (mode === "mock") {
      set((state) => ({
        messagesByChat: {
          ...state.messagesByChat,
          [chatId]: (state.messagesByChat[chatId] ?? []).map((message) =>
            message.id === messageId ? { ...message, delivery_status: "sent" } : message,
          ),
        },
      }));
      return;
    }

    try {
      const created = await api.sendMessage(chatId, {
        text,
        reply_to_msg_id: failed.reply_to_id,
        reply_quote: failed.reply_quote,
        client_nonce: nonce,
      });
      set((state) => ({
        messagesByChat: {
          ...state.messagesByChat,
          [chatId]: mergeMessage(
            (state.messagesByChat[chatId] ?? []).filter(
              (message) => message.id !== messageId && message.id !== created.id,
            ),
            created,
          ),
        },
      }));
    } catch (error) {
      set((state) => ({
        messagesByChat: {
          ...state.messagesByChat,
          [chatId]: (state.messagesByChat[chatId] ?? []).map((message) =>
            message.id === messageId ? { ...message, delivery_status: "failed" } : message,
          ),
        },
      }));
      if (error instanceof ApiError && error.isAuthError) get().logout();
      get().pushToast("error", error instanceof ApiError ? error.message : "Message failed");
    }
  },

  /* ---------------------------------------------------------------- media */

  /**
   * CONTRACTS_V2 §3.1 — `POST /api/chats/{chat_id}/attachments` (multipart).
   *
   * One request produces exactly one CRM message: the composer clears the
   * caption and the picked files only after the backend confirmed the upload,
   * so a failed send never loses the operator's selection. `MESSAGE_MEDIA` and
   * `NEW_MESSAGE` arrive over WS and seed the timeline; the response is merged
   * as well so a socket hiccup cannot leave the message invisible.
   */
  uploadFile: async (chatId, files, text, replyToId) => {
    const { operator, mode, sending } = get();
    if (sending || !operator) return false;
    const picked = files.filter((file) => file.size > 0);
    if (picked.length === 0) return false;

    const caption = (text ?? "").trim().slice(0, MAX_MEDIA_CAPTION_LENGTH);
    const replyTarget = replyToId ?? get().replyTargetId;
    const replyQuote = get().replyQuote;
    const quoted =
      replyTarget === null ? undefined : get().messagesByChat[chatId]?.find((item) => item.id === replyTarget);

    set({ sending: true });
    get().endTyping(chatId);

    if (mode === "mock") {
      const created = buildLocalMediaMessage({
        chatId,
        operator,
        caption,
        replyToId: replyTarget ?? null,
        replyToTgMsgId: quoted?.tg_msg_id ?? null,
        files: picked,
      });
      set((state) => {
        const draftsByChat = { ...state.draftsByChat };
        delete draftsByChat[chatId];
        return {
          messagesByChat: { ...state.messagesByChat, [chatId]: mergeMessage(state.messagesByChat[chatId] ?? [], created) },
          draft: state.selectedChatId === chatId ? "" : state.draft,
          draftsByChat,
          replyTargetId: state.selectedChatId === chatId ? null : state.replyTargetId,
          replyQuote: state.selectedChatId === chatId ? null : state.replyQuote,
          sending: false,
          chats: state.chats.map((chat) =>
            chat.id === chatId
              ? {
                  ...chat,
                  ...computeUiChat(
                    {
                      ...chat,
                      last_message: {
                        id: created.id,
                        text: caption || `[${picked.length} file(s)]`,
                        sender_name: operator.display_name,
                        is_outgoing: true,
                        created_at: created.created_at,
                        sender_operator_id: operator.id,
                      },
                    },
                    Date.now(),
                  ),
                }
              : chat,
          ),
        };
      });
      get().pushToast("info", "Mock mode: файл не отправлен на сервер (демо-режим).");
      return true;
    }

    try {
      /* B-3 — reuse the same client_nonce across retries of the same file batch
         so a lost response does not double-send to the merchant. */
      const uploadKey = `${chatId}:${picked.map((file) => `${file.name}:${file.size}:${file.lastModified}`).join("|")}`;
      if (!pendingUploadNonces.has(uploadKey)) {
        pendingUploadNonces.set(uploadKey, uuid());
      }
      const clientNonce = pendingUploadNonces.get(uploadKey) as string;
      const created = await api.uploadAttachment(
        chatId,
        picked,
        caption || undefined,
        replyTarget ?? undefined,
        clientNonce,
        replyQuote,
      );
      pendingUploadNonces.delete(uploadKey);
      const primary = created[created.length - 1];
      if (!primary) {
        get().pushToast("error", "Сервер не вернул созданное сообщение.");
        return false;
      }
      set((state) => {
        const draftsByChat = { ...state.draftsByChat };
        delete draftsByChat[chatId];
        return {
          messagesByChat: {
            ...state.messagesByChat,
            [chatId]: mergeMessage(state.messagesByChat[chatId] ?? [], primary),
          },
          draft: state.selectedChatId === chatId ? "" : state.draft,
          draftsByChat,
          replyTargetId: state.selectedChatId === chatId ? null : state.replyTargetId,
          replyQuote: state.selectedChatId === chatId ? null : state.replyQuote,
        };
      });
      if (replyTarget !== null) {
        void api.slaStats().then((stats) => set({ slaStats: stats })).catch(() => undefined);
      }
      get().pushToast("success", `Отправлено: ${picked.length} файл(ов).`);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError) {
        get().logout();
        return false;
      }
      if (error instanceof ApiError && error.isConflict) {
        const payload = error.payload as { locked_by?: string } | null;
        get().pushToast("warning", `Чат заблокирован: ${payload?.locked_by ?? "другой оператор"} отвечает.`);
      } else {
        get().pushToast(
          "error",
          error instanceof ApiError ? error.message : "Не удалось загрузить файл. Попробуйте ещё раз.",
        );
      }
      return false;
    } finally {
      set({ sending: false });
    }
  },

  /* ----------------------------------------------------------- reactions */

  /**
   * CONTRACTS_V2 §3.2 — `PUT /api/messages/{id}/reaction`.
   *
   * Optimistic: the bubble paints the new counter on the very next frame, the
   * API confirms with the authoritative aggregate, and a failure restores the
   * exact pre-click slice plus a toast. Requests for one message are serialized
   * (see `enqueueReaction`) so rapid clicking cannot interleave.
   */
  putReaction: (messageId, emoji) => {
    const value = emoji.trim();
    if (!value || isOptimisticId(messageId)) return Promise.resolve();

    const snapshot = findMessageById(get().messagesByChat, messageId);
    if (!snapshot) return Promise.resolve();

    const chatId = snapshot.chat_id;
    const current = snapshot.message.reactions ?? EMPTY_REACTIONS;
    const before = reactionBaseline(messageId, current);
    /* Already holding this emoji → the click is a toggle-off, never a `PUT`. */
    if (before.find((item) => item.emoji === value)?.me) {
      return get().removeReaction(messageId);
    }

    set((state) => {
      const list = state.messagesByChat[chatId];
      if (!list) return {};
      const optimistic = reactionAfterPut(before, value);
      return {
        messagesByChat: {
          ...state.messagesByChat,
          [chatId]: list.map((message) =>
            message.id === messageId ? { ...message, reactions: optimistic } : message,
          ),
        },
      };
    });

    if (get().mode === "mock") {
      /* No server to confirm, so the optimistic paint *is* the confirmed state. */
      rememberConfirmed(messageId, reactionAfterPut(before, value));
      return Promise.resolve();
    }

    return enqueueReaction(messageId, async () => {
      try {
        const response = await api.putReaction(messageId, value);
        if (Array.isArray(response.items)) replaceMessageReactions(set, chatId, messageId, response.items);
        else rememberConfirmed(messageId, reactionAfterPut(before, value));
      } catch (error) {
        replaceMessageReactions(set, chatId, messageId, before);
        if (error instanceof ApiError && error.isAuthError) get().logout();
        else get().pushToast("error", error instanceof ApiError ? error.message : "Не удалось поставить реакцию.");
      }
    });
  },

  /**
   * CONTRACTS_V2 §3.2 — `DELETE /api/messages/{id}/reaction` (removes *every*
   * reaction the caller holds on that message). Same optimistic/rollback rules.
   */
  removeReaction: (messageId) => {
    if (isOptimisticId(messageId)) return Promise.resolve();

    const snapshot = findMessageById(get().messagesByChat, messageId);
    if (!snapshot) return Promise.resolve();

    const chatId = snapshot.chat_id;
    const current = snapshot.message.reactions ?? EMPTY_REACTIONS;
    const before = reactionBaseline(messageId, current);
    if (!before.some((item) => item.me)) return Promise.resolve();

    set((state) => {
      const list = state.messagesByChat[chatId];
      if (!list) return {};
      const optimistic = reactionAfterRemove(before);
      return {
        messagesByChat: {
          ...state.messagesByChat,
          [chatId]: list.map((message) =>
            message.id === messageId ? { ...message, reactions: optimistic } : message,
          ),
        },
      };
    });

    if (get().mode === "mock") {
      rememberConfirmed(messageId, reactionAfterRemove(before));
      return Promise.resolve();
    }

    return enqueueReaction(messageId, async () => {
      try {
        const response = await api.deleteReaction(messageId);
        if (Array.isArray(response.items)) replaceMessageReactions(set, chatId, messageId, response.items);
        else rememberConfirmed(messageId, reactionAfterRemove(before));
      } catch (error) {
        replaceMessageReactions(set, chatId, messageId, before);
        if (error instanceof ApiError && error.isAuthError) get().logout();
        else get().pushToast("error", error instanceof ApiError ? error.message : "Не удалось снять реакцию.");
      }
    });
  },

  /* --------------------------------------- CONTRACTS_V3 §2/§3.2 — editing */

  startEditing: (message) => {
    if (isOptimisticId(message.id)) {
      get().pushToast("warning", "Сообщение ещё отправляется — редактирование недоступно.");
      return;
    }
    if (message.is_deleted_in_tg) {
      get().pushToast("warning", "Сообщение удалено в Telegram — редактирование недоступно.");
      return;
    }
    /* One editor at a time: an edit target from another chat would write into the
       wrong timeline, and switching chats already clears the mode. */
    set({ editingMessageId: message.id, editingDraft: message.text });
  },

  cancelEditing: () => {
    if (get().editingMessageId === null && get().editingDraft === "") return;
    set({ editingMessageId: null, editingDraft: "" });
  },

  /**
   * CONTRACTS_V3 §2.3 — `PATCH /api/messages/{id}`.
   *
   * On success the message text and `edited_at` are patched in place. Edit mode is
   * only left on success: on any failure the operator keeps their text and the
   * banner (a lost draft would have to be retyped), and a toast explains why —
   * `409` for a message deleted in Telegram (§5.5), `403` for a missing right.
   */
  saveEdit: async (text) => {
    const { editingMessageId, messagesByChat, mode } = get();
    if (editingMessageId === null) return;
    if (isOptimisticId(editingMessageId)) {
      get().cancelEditing();
      return;
    }

    const next = text.trim();
    if (!next) {
      get().pushToast("warning", "Текст сообщения не может быть пустым.");
      return;
    }
    if (next.length > MAX_EDIT_LENGTH) {
      get().pushToast("warning", `Текст длиннее ${MAX_EDIT_LENGTH} символов — Telegram не примет правку.`);
      return;
    }

    const location = findMessageById(messagesByChat, editingMessageId);
    if (!location) {
      get().pushToast("error", "Сообщение не найдено в загруженной истории.");
      return;
    }

    /* Nothing changed → close the mode without a pointless round trip (a Telegram
       `edit_message` with identical text is rejected by the worker). */
    if (location.message.text === next) {
      get().cancelEditing();
      return;
    }

    const patch = (values: Partial<Message>): void => {
      set((state) => {
        const list = state.messagesByChat[location.chat_id];
        if (!list) return {};
        return {
          messagesByChat: {
            ...state.messagesByChat,
            [location.chat_id]: list.map((item) =>
              item.id === editingMessageId ? { ...item, ...values } : item,
            ),
          },
        };
      });
    };

    if (mode === "mock") {
      patch({ text: next, edited_at: new Date().toISOString(), delivery_status: "sent" });
      set({ editingMessageId: null, editingDraft: "" });
      get().pushToast("info", "Mock mode: правка не отправлена на сервер (демо-режим).");
      return;
    }

    try {
      const response = await api.editMessage(editingMessageId, next);
      const updated = response?.message;
      patch({
        ...(updated && typeof updated === "object" ? updated : {}),
        text: updated?.text ?? next,
        edited_at: updated?.edited_at ?? new Date().toISOString(),
      });
      set({ editingMessageId: null, editingDraft: "" });
      get().pushToast(
        "success",
        response?.edited_in_telegram === false
          ? "Сохранено в CRM — Telegram не подтвердил правку, повторите позже."
          : "Сообщение изменено.",
      );
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError) {
        get().logout();
        return;
      }
      if (error instanceof ApiError && error.isConflict) {
        get().pushToast("warning", `Правка отклонена: ${error.message}`);
      } else {
        get().pushToast("error", error instanceof ApiError ? error.message : "Не удалось изменить сообщение.");
      }
    }
  },

  /* ----------------------------------------- CONTRACTS_V3 §2 — edit history */

  toggleEditHistory: (messageId) => {
    const open = get().editHistoryOpen[messageId] === true;
    set((state) => ({ editHistoryOpen: { ...state.editHistoryOpen, [messageId]: !open } }));
    /* First open loads the list; a reopen reuses what is already cached. */
    if (!open && get().editHistory[messageId] === undefined && !get().editHistoryLoading[messageId]) {
      void get().loadEditHistory(messageId);
    }
  },

  loadEditHistory: async (messageId) => {
    if (get().mode === "mock") {
      set((state) => ({
        editHistory: state.editHistory[messageId] ? state.editHistory : { ...state.editHistory, [messageId]: EMPTY_EDITS },
        editHistoryLoading: { ...state.editHistoryLoading, [messageId]: false },
        editHistoryError: { ...state.editHistoryError, [messageId]: null },
      }));
      return;
    }

    set((state) => ({
      editHistoryLoading: { ...state.editHistoryLoading, [messageId]: true },
      editHistoryError: { ...state.editHistoryError, [messageId]: null },
    }));

    try {
      const response = await api.getMessageEdits(messageId);
      const items = asMessageEdits(response?.items);
      set((state) => ({
        editHistory: { ...state.editHistory, [messageId]: items ?? EMPTY_EDITS },
        editHistoryLoading: { ...state.editHistoryLoading, [messageId]: false },
        editHistoryError: { ...state.editHistoryError, [messageId]: null },
      }));
    } catch (error) {
      const message = error instanceof ApiError ? error.message : "Не удалось загрузить историю правок.";
      set((state) => ({
        editHistoryLoading: { ...state.editHistoryLoading, [messageId]: false },
        editHistoryError: { ...state.editHistoryError, [messageId]: message },
      }));
    }
  },

  /* ---------------------------------------- CONTRACTS_V3 §1 — forward dialog */

  openForwardDialog: (message) => {
    if (isOptimisticId(message.id)) {
      get().pushToast("warning", "Сообщение ещё отправляется — пересылка недоступна.");
      return;
    }
    if (message.is_deleted_in_tg) {
      get().pushToast("warning", "Сообщение удалено в Telegram — пересылка недоступна.");
      return;
    }
    set({ forwardSource: message, forwardError: null, forwardSubmitting: false });
  },

  closeForwardDialog: () => {
    if (get().forwardSubmitting) return;
    set({ forwardSource: null, forwardError: null, forwardSubmitting: false });
  },

  /**
   * CONTRACTS_V3 §1.2 — `POST /api/messages/{id}/forward`.
   *
   * The copy is created by the backend in the *target* chat as our own message
   * (`forwarded_from = NULL`, §5.1) and the call answers with that `MessageOut`.
   * The dialog stays open with `forwardError` on failure so the operator can
   * retry or pick another chat; `409` means the target is locked by another
   * operator's typing lock, `422` means the target is the source chat.
   */
  forwardMessage: async (targetChatId, comment) => {
    const { forwardSource, forwardSubmitting, mode } = get();
    if (!forwardSource || forwardSubmitting) return;

    if (targetChatId === forwardSource.chat_id) {
      set({ forwardError: "Исходный и целевой чат совпадают — выберите другой чат." });
      return;
    }

    if (mode === "mock") {
      get().pushToast("info", "Mock mode: пересылка не отправлена на сервер (демо-режим).");
      set({ forwardSource: null, forwardError: null, forwardSubmitting: false });
      return;
    }

    set({ forwardSubmitting: true, forwardError: null });
    try {
      const created = await api.forwardMessage(forwardSource.id, targetChatId, comment);
      if (created && typeof created === "object") {
        set((state) => ({ messagesByChat: mergeIntoLoadedChat(state.messagesByChat, targetChatId, created) }));
      }
      set({ forwardSource: null, forwardSubmitting: false, forwardError: null });
      get().pushToast("success", "Сообщение переслано.");
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError) {
        get().logout();
        return;
      }
      const detail = error instanceof ApiError ? error.message : "Не удалось переслать сообщение.";
      set({ forwardSubmitting: false, forwardError: detail });
      get().pushToast("error", detail);
    }
  },

  /* ------------------------------------------ CONTRACTS_V5 §1 — deletion */

  /**
   * §1.3 — `DELETE /api/messages/{id}`.
   *
   * The row is never removed (§1.2, invariant §8.1): the server answers with the
   * full updated `MessageOut` and the timeline entry is replaced **in place**, so
   * the bubble turns into a grey trace without a re-fetch and without losing the
   * operator's scroll position. Falling back to the local fields keeps the UI
   * honest when the payload somehow omits the flags.
   *
   * A Telegram mirror failure (`telegram.delivered === false`) is deliberately not
   * an error — the CRM commit already happened (§8.3) — but it is surfaced as a
   * warning toast, because the operator should know the client may still see it.
   */
  deleteMessage: async (messageId) => {
    const { messagesByChat, mode } = get();

    if (isOptimisticId(messageId)) {
      get().pushToast("warning", "Сообщение ещё отправляется — удаление недоступно.");
      return false;
    }

    const location = findMessageById(messagesByChat, messageId);
    if (location?.message.is_deleted_in_tg) {
      get().pushToast("warning", "Сообщение уже удалено.");
      return false;
    }

    if (mode === "mock") {
      const deletedAt = new Date().toISOString();
      if (location) {
        set((state) => ({
          messagesByChat: {
            ...state.messagesByChat,
            [location.chat_id]: state.messagesByChat[location.chat_id]?.map((message) =>
              message.id === messageId
                ? { ...message, is_deleted_in_tg: true, deleted_at: deletedAt, deleted_source: "CRM" }
                : message,
            ) ?? [],
          },
        }));
      }
      get().pushToast("info", "Mock mode: удаление не отправлено на сервер (демо-режим).");
      if (get().editingMessageId === messageId) get().cancelEditing();
      return true;
    }

    try {
      const response = await api.deleteMessage(messageId);
      const updated = response?.message;
      const fallbackChatId = location?.chat_id ?? Number(response?.chat_id);

      /** Replace the message object in place — order and identity of neighbours stay. */
      const replaceInPlace = (chatId: number, replacement: Message): void => {
        set((state) => {
          const list = state.messagesByChat[chatId];
          if (!list) return {};
          let touched = false;
          const next = list.map((message) => {
            if (message.id !== messageId) return message;
            touched = true;
            return replacement;
          });
          return touched ? { messagesByChat: { ...state.messagesByChat, [chatId]: next } } : {};
        });
      };

      if (updated && typeof updated === "object") {
        const chatId = Number.isFinite(Number(updated.chat_id)) ? Number(updated.chat_id) : fallbackChatId;
        if (Number.isFinite(chatId)) {
          const source = location?.message;
          const merged: Message = {
            ...(source ?? {}),
            ...updated,
            /* The response is authoritative, but never let a partial payload undo a
               deletion the server just confirmed. */
            is_deleted_in_tg: updated.is_deleted_in_tg !== false,
            deleted_at: updated.deleted_at ?? response?.deleted_at ?? new Date().toISOString(),
            deleted_source: updated.deleted_source ?? response?.deleted_source ?? "CRM",
          };
          replaceInPlace(chatId, merged);
        }
      } else if (Number.isFinite(fallbackChatId)) {
        set((state) => {
          const list = state.messagesByChat[fallbackChatId];
          if (!list) return {};
          return {
            messagesByChat: {
              ...state.messagesByChat,
              [fallbackChatId]: list.map((message) =>
                message.id === messageId
                  ? {
                      ...message,
                      is_deleted_in_tg: true,
                      deleted_at: response?.deleted_at ?? new Date().toISOString(),
                      deleted_source: "CRM",
                    }
                  : message,
              ),
            },
          };
        });
      }

      const telegram = response?.telegram;
      if (telegram && telegram.requested && telegram.delivered === false) {
        get().pushToast(
          "warning",
          telegram.error
            ? `В CRM удалено, но Telegram не подтвердил удаление: ${telegram.error}`
            : "В CRM удалено, но Telegram не подтвердил удаление.",
        );
      } else if (telegram && telegram.requested === false) {
        get().pushToast("success", "Сообщение удалено в CRM (в Telegram его не было).");
      } else {
        get().pushToast("success", "Сообщение удалено.");
      }
      /* FSD-1 — the deletion supersedes every in-flight timeline load: a slow
         GET that started BEFORE the delete must not resurrect the bubble. */
      messageLoadSeq += 1;
      if (get().editingMessageId === messageId) get().cancelEditing();
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError && error.status === 401) {
        get().logout();
        return false;
      }
      get().pushToast("error", deleteMessageErrorMessage(error));
      return false;
    }
  },

  /* -------------------------------- CONTRACTS_V5 §5 — editable quick replies */

  /**
   * §5.2 — `GET /api/quick-replies`.
   *
   * Called by both the composer (on mount) and the editor (on open). Without
   * `force` a non-empty list is reused, so opening the editor does not flicker
   * the composer's chips; `force` re-reads after a failure or a WS reconnect.
   */
  loadQuickReplies: async (options) => {
    if (get().quickRepliesLoading) return;

    if (get().mode === "mock") {
      const now = new Date().toISOString();
      const seeded: QuickReply[] = [
        {
          id: 1,
          shortcut: "hi",
          title: "Приветствие",
          body: "Здравствуйте! Чем можем помочь?",
          category: "general",
          sort_order: 10,
          is_active: true,
          created_by: "mock",
          created_at: now,
          updated_at: now,
        },
        {
          id: 2,
          shortcut: "tx",
          title: "Запрос TX",
          body: "Пришлите, пожалуйста, номер транзакции (TX).",
          category: "ops",
          sort_order: 20,
          is_active: true,
          created_by: "mock",
          created_at: now,
          updated_at: now,
        },
        {
          id: 3,
          shortcut: "wait",
          title: "Ожидание",
          body: "Проверяем информацию, ответим в ближайшее время.",
          category: "ops",
          sort_order: 30,
          is_active: true,
          created_by: "mock",
          created_at: now,
          updated_at: now,
        },
      ];
      set({
        quickReplies: get().quickReplies.length > 0 ? get().quickReplies : seeded,
        quickRepliesLoading: false,
        quickRepliesError: null,
      });
      return;
    }

    if (!options?.force && get().quickReplies.length > 0) return;

    set({ quickRepliesLoading: true, quickRepliesError: null });
    try {
      /* `?all=true` (retired replies included) is administrator-only on the backend,
         so the variant is chosen *before* the call instead of probing and absorbing a
         `403`: a refused request is a failed request in the network panel and in the
         console, and the composer only ever renders active replies anyway. The editor
         asks for the full list because it must be able to reactivate a retired one. */
      const operator = get().operator;
      const includeInactive = operator?.role === "ADMIN";
      const response = await api.listQuickReplies(includeInactive);
      const items = asQuickReplies(response?.items) ?? [];
      set((state) => ({
        quickRepliesLoading: false,
        quickRepliesError: null,
        /* Never clobber a fresher optimistic list with a stale response. */
        quickReplies: state.quickReplyMutating ? state.quickReplies : items,
      }));
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError && error.status === 401) {
        get().logout();
        return;
      }
      const detail = quickReplyErrorMessage(error, "Не удалось загрузить быстрые ответы.");
      set({ quickRepliesLoading: false, quickRepliesError: detail });
    }
  },

  /**
   * §5.2 — `POST /api/quick-replies`.
   *
   * Optimistic: the row is appended immediately under a negative id so the editor
   * and the composer chip list react without waiting for the round trip. On any
   * failure the slice is restored to the exact pre-click snapshot (not a filtered
   * version of the optimistic list) and the reason is toasted.
   */
  createQuickReply: async (payload) => {
    const { quickReplies, quickReplyMutating, operator, mode } = get();
    if (quickReplyMutating) return null;

    const fields = {
      shortcut: payload.shortcut ?? "",
      title: payload.title ?? "",
      body: payload.body ?? "",
      category: payload.category ?? QUICK_REPLY_DEFAULT_CATEGORY,
    };
    const invalid = validateQuickReplyFields(fields, quickReplies, null);
    if (invalid) {
      get().pushToast("warning", invalid);
      set({ quickRepliesError: invalid });
      return null;
    }

    const now = new Date().toISOString();
    const draft: QuickReply = {
      id: nextOptimisticQuickReplyId(),
      shortcut: fields.shortcut.trim().toLowerCase(),
      title: fields.title.trim(),
      body: fields.body,
      category: fields.category.trim() || QUICK_REPLY_DEFAULT_CATEGORY,
      sort_order: payload.sort_order ?? (quickReplies.length === 0 ? 0 : Math.max(...quickReplies.map((item) => item.sort_order)) + 10),
      is_active: payload.is_active ?? true,
      created_by: operator?.display_name || operator?.username || null,
      created_at: now,
      updated_at: now,
    };

    if (mode === "mock") {
      set((state) => ({
        quickReplies: sortQuickReplies([...state.quickReplies, draft]),
        quickRepliesError: null,
        quickReplyPendingId: null,
      }));
      get().pushToast("info", "Mock mode: быстрый ответ сохранён только локально (демо-режим).");
      return draft;
    }

    const snapshot = quickReplies;
    set({
      quickReplies: sortQuickReplies([...quickReplies, draft]),
      quickReplyMutating: true,
      quickReplyPendingId: draft.id,
      quickRepliesError: null,
    });

    try {
      const created = await api.createQuickReply({
        shortcut: draft.shortcut,
        title: draft.title,
        body: draft.body,
        category: draft.category,
        sort_order: draft.sort_order,
        is_active: draft.is_active,
      });
      set((state) => {
        /* Swap the optimistic row for the server one; a concurrent WS broadcast may
           already contain it, in which case the duplicate is dropped. */
        const withoutDraft = state.quickReplies.filter((item) => item.id !== draft.id && item.id !== created?.id);
        const next = created && typeof created === "object" ? [...withoutDraft, created] : withoutDraft;
        return {
          quickReplies: sortQuickReplies(next),
          quickReplyMutating: false,
          quickReplyPendingId: null,
          quickRepliesError: null,
        };
      });
      get().pushToast("success", `Быстрый ответ «${draft.title}» создан.`);
      return created ?? draft;
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError && error.status === 401) {
        get().logout();
        return null;
      }
      const detail = quickReplyErrorMessage(error, "Не удалось создать быстрый ответ.");
      set({ quickReplies: snapshot, quickReplyMutating: false, quickReplyPendingId: null, quickRepliesError: detail });
      get().pushToast("error", detail);
      return null;
    }
  },

  /**
   * §5.2 — `PATCH /api/quick-replies/{id}`.
   *
   * Only the keys the caller supplies are sent (the backend rejects an empty
   * patch with `422`), the local row is patched optimistically, and a failure
   * restores the pre-click snapshot.
   */
  updateQuickReply: async (id, payload) => {
    const { quickReplies, quickReplyMutating, mode } = get();
    if (quickReplyMutating) return null;

    const current = quickReplies.find((item) => item.id === id);
    if (!current) {
      get().pushToast("error", "Быстрый ответ не найден — список мог обновиться. Откройте редактор заново.");
      return null;
    }

    const fields = {
      shortcut: payload.shortcut ?? current.shortcut,
      title: payload.title ?? current.title,
      body: payload.body ?? current.body,
      category: payload.category ?? current.category,
    };
    const invalid = validateQuickReplyFields(fields, quickReplies, id);
    if (invalid) {
      get().pushToast("warning", invalid);
      set({ quickRepliesError: invalid });
      return null;
    }

    /* A `PATCH` with no field set is a backend `422`: bail out instead of sending it. */
    const changes: QuickReplyUpdatePayload = {};
    if (payload.shortcut !== undefined && fields.shortcut.trim().toLowerCase() !== current.shortcut) {
      changes.shortcut = fields.shortcut.trim().toLowerCase();
    }
    if (payload.title !== undefined && fields.title.trim() !== current.title) {
      changes.title = fields.title.trim();
    }
    if (payload.body !== undefined && fields.body !== current.body) {
      changes.body = fields.body;
    }
    if (payload.category !== undefined && fields.category.trim() !== current.category) {
      changes.category = fields.category.trim() || QUICK_REPLY_DEFAULT_CATEGORY;
    }
    if (payload.sort_order !== undefined && payload.sort_order !== current.sort_order) {
      changes.sort_order = payload.sort_order;
    }
    if (payload.is_active !== undefined && payload.is_active !== current.is_active) {
      changes.is_active = payload.is_active;
    }

    if (Object.keys(changes).length === 0) {
      /* Nothing to persist: report success so the editor closes without an error. */
      set({ quickRepliesError: null });
      return current;
    }

    const optimistic: QuickReply = {
      ...current,
      ...changes,
      updated_at: new Date().toISOString(),
    };

    if (mode === "mock") {
      set((state) => ({
        quickReplies: sortQuickReplies(state.quickReplies.map((item) => (item.id === id ? optimistic : item))),
        quickRepliesError: null,
        quickReplyPendingId: null,
      }));
      get().pushToast("info", "Mock mode: изменения сохранены только локально (демо-режим).");
      return optimistic;
    }

    const snapshot = quickReplies;
    set({
      quickReplies: sortQuickReplies(quickReplies.map((item) => (item.id === id ? optimistic : item))),
      quickReplyMutating: true,
      quickReplyPendingId: id,
      quickRepliesError: null,
    });

    try {
      const updated = await api.updateQuickReply(id, changes);
      set((state) => ({
        quickReplies: sortQuickReplies(
          state.quickReplies.map((item) =>
            item.id === id ? (updated && typeof updated === "object" ? updated : optimistic) : item,
          ),
        ),
        quickReplyMutating: false,
        quickReplyPendingId: null,
        quickRepliesError: null,
      }));
      get().pushToast("success", "Быстрый ответ сохранён.");
      return updated ?? optimistic;
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError && error.status === 401) {
        get().logout();
        return null;
      }
      const detail = quickReplyErrorMessage(error, "Не удалось сохранить быстрый ответ.");
      set({ quickReplies: snapshot, quickReplyMutating: false, quickReplyPendingId: null, quickRepliesError: detail });
      get().pushToast("error", detail);
      return null;
    }
  },

  /**
   * §5.2 — `DELETE /api/quick-replies/{id}`.
   *
   * Optimistic removal with a full-snapshot rollback: the removed row is restored
   * at its previous position on failure, so the list order never drifts.
   */
  deleteQuickReply: async (id) => {
    const { quickReplies, quickReplyMutating, mode } = get();
    if (quickReplyMutating) return false;

    const current = quickReplies.find((item) => item.id === id);
    if (!current) {
      set({ quickRepliesError: "Быстрый ответ не найден — список мог обновиться." });
      return false;
    }

    if (mode === "mock") {
      set((state) => ({
        quickReplies: state.quickReplies.filter((item) => item.id !== id),
        quickRepliesError: null,
        quickReplyPendingId: null,
      }));
      get().pushToast("info", "Mock mode: удалено только локально (демо-режим).");
      return true;
    }

    const snapshot = quickReplies;
    set({
      quickReplies: quickReplies.filter((item) => item.id !== id),
      quickReplyMutating: true,
      quickReplyPendingId: id,
      quickRepliesError: null,
    });

    try {
      await api.deleteQuickReply(id);
      set({ quickReplyMutating: false, quickReplyPendingId: null, quickRepliesError: null });
      get().pushToast("success", `Быстрый ответ «${current.title}» удалён.`);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError && error.status === 401) {
        get().logout();
        return false;
      }
      /* `404` means the row is already gone: the optimistic removal was right. */
      if (error instanceof ApiError && error.status === 404) {
        set({ quickReplyMutating: false, quickReplyPendingId: null, quickRepliesError: null });
        get().pushToast("warning", "Быстрый ответ уже удалён.");
        return true;
      }
      const detail = quickReplyErrorMessage(error, "Не удалось удалить быстрый ответ.");
      set({ quickReplies: snapshot, quickReplyMutating: false, quickReplyPendingId: null, quickRepliesError: detail });
      get().pushToast("error", detail);
      return false;
    }
  },

  /* -------------------------------------------- CR-12 — internal chat notes */

  loadNotes: async (chatId) => {
    const { mode, notesByChat, notesLoading } = get();
    if (mode === "mock") return;
    if (notesByChat[chatId] !== undefined) return;
    if (notesLoading[chatId] === true) return;
    /* FSD-1 — sequence guard: a note deletion or an operator switch bumps the
       counter, and a straggler GET answer is dropped on arrival. */
    const seq = (notesLoadSeq += 1);
    set((state) => ({ notesLoading: { ...state.notesLoading, [chatId]: true } }));
    try {
      const items = await api.listChatNotes(chatId);
      if (seq !== notesLoadSeq) return; // superseded by a deletion / session change
      set((state) => ({
        notesByChat: { ...state.notesByChat, [chatId]: items },
        notesLoading: { ...state.notesLoading, [chatId]: false },
      }));
    } catch (error) {
      set((state) => ({ notesLoading: { ...state.notesLoading, [chatId]: false } }));
      if (error instanceof ApiError && error.isAuthError) {
        get().logout();
        return;
      }
      /* Notes are context, not the primary surface: never toast over the desk. */
      console.warn(`[crm] chat ${chatId}: notes unavailable`, error);
    }
  },

  addNote: async (chatId, text) => {
    const { mode } = get();
    const body = text.trim();
    if (!body) return;
    if (mode === "mock") {
      const me = get().operator;
      const placeholder: ChatNote = {
        id: -Date.now(),
        chat_id: chatId,
        operator_id: me?.id ?? null,
        author_name: me?.display_name ?? "operator",
        text: body,
        created_at: new Date().toISOString(),
      };
      set((state) => ({
        notesByChat: { ...state.notesByChat, [chatId]: [...(state.notesByChat[chatId] ?? []), placeholder] },
      }));
      get().pushToast("info", "Mock mode: комментарий сохранён только локально (демо-режим).");
      return;
    }
    try {
      const created = await api.createChatNote(chatId, body);
      /* The WS frame updates the list too; make it idempotent. */
      set((state) => {
        const current = state.notesByChat[chatId] ?? [];
        if (current.some((note) => note.id === created.id)) return {};
        return { notesByChat: { ...state.notesByChat, [chatId]: [...current, created] } };
      });
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError) {
        get().logout();
        return;
      }
      get().pushToast("error", error instanceof ApiError ? error.message : "Не удалось сохранить комментарий.");
    }
  },

  deleteNote: async (chatId, noteId) => {
    const { mode } = get();
    const snapshot = get().notesByChat[chatId] ?? [];
    set((state) => ({
      notesByChat: {
        ...state.notesByChat,
        [chatId]: (state.notesByChat[chatId] ?? []).filter((note) => note.id !== noteId),
      },
    }));
    if (mode === "mock") return;
    try {
      await api.deleteChatNote(chatId, noteId);
      /* FSD-1 — the deletion supersedes any in-flight notes load, so a straggler
         GET cannot put the note back. */
      notesLoadSeq += 1;
    } catch (error) {
      if (error instanceof ApiError && error.isAuthError) {
        get().logout();
        return;
      }
      /* 404 means it is already gone — the optimistic removal was correct. */
      if (error instanceof ApiError && error.status !== 404) {
        set((state) => ({ notesByChat: { ...state.notesByChat, [chatId]: snapshot } }));
        get().pushToast("error", error instanceof ApiError ? error.message : "Не удалось удалить комментарий.");
      }
    }
  },

  togglePinChat: (chatId) => {
    const operatorId = get().operator?.id ?? null;
    const next = togglePinnedChatId(chatId, get().pinnedChatIds, operatorId);
    set({ pinnedChatIds: next });
  },

  /* ----------------------------------------------------- typing collision */

  beginTyping: (chatId) => {
    const { typingLocks, operator, mode, myLockChatId, chats } = get();
    const myId = operator?.id != null ? Number(operator.id) : null;
    const lock = typingLocks[chatId];
    if (
      lock &&
      myId !== null &&
      Number(lock.operator_id) !== myId &&
      lock.remaining_ms > 0
    ) {
      return;
    }
    // Turn Lock — never grab Redis typing lock on a colleague's Active chat
    // (that was freezing the owner's composer via TYPING_LOCK broadcast).
    const chat = chats.find((item) => item.id === chatId);
    if (
      chat &&
      chat.kind !== "INTERNAL" &&
      chat.assigned_operator_id != null &&
      myId !== null &&
      Number(chat.assigned_operator_id) !== myId
    ) {
      return;
    }

    // Only touch the store when ownership actually changes: a no-op ``set`` still
    // notifies every subscriber, which re-renders the controlled textarea mid-keystroke
    // and drops characters/caret position.
    if (myLockChatId !== chatId) set({ myLockChatId: chatId });
    if (mode === "mock") return;
    wsClient?.lockChat(chatId);
    void api.sendTyping(chatId, "start").catch(() => undefined);
  },

  endTyping: (chatId) => {
    const { myLockChatId, mode } = get();
    if (myLockChatId !== chatId) return;
    set({ myLockChatId: null });
    if (mode === "mock") return;
    wsClient?.unlockChat(chatId);
    void api.sendTyping(chatId, "stop").catch(() => undefined);
  },

  /* ------------------------------------------------------------- ws inflow */

  handleWsEnvelope: (envelope) => {
    const { type, data } = envelope;
    const operator = get().operator;

    switch (type) {
      case "NEW_MESSAGE": {
        const payload = data as WsNewMessageData;
        const message: Message = payload;

        /*
         * task-20 — решение о звуке принимается ДО обновления стейта.
         *
         * `mergeMessage` ниже делает upsert и не сообщает, был ли id новым,
         * поэтому «первая встреча» вычисляется здесь. Проверять внутри
         * `set`-апдейтера нельзя: React в StrictMode вызывает апдейтер дважды, и
         * счётчик/побочный эффект внутри привёл бы к двойному звуку (или к его
         * потере) в зависимости от режима.
         */
        const knownIds = get().messagesByChat[message.chat_id] ?? [];
        const alreadySeen = knownIds.some((item) => item.id === message.id);
        const hasOptimisticTwin =
          message.client_nonce !== undefined &&
          message.client_nonce !== null &&
          knownIds.some((item) => item.client_nonce === message.client_nonce);

        set((state) => {
          const existing = state.messagesByChat[message.chat_id] ?? [];
          /* Drop the optimistic twin of this message — matched by its idempotency
             key or by id. The predicate must be `id !== incoming && nonce === incoming`,
             not `id !== incoming && nonce !== undefined`: the latter also discards
             *other* pending local messages, which then flicker out and back. */
          const filtered = existing.filter(
            (item) =>
              item.id !== message.id &&
              !(message.client_nonce !== undefined && message.client_nonce !== null && item.client_nonce === message.client_nonce),
          );
          const isOpen = state.selectedChatId === message.chat_id;
          const seenInList =
            existing.some((item) => item.id === message.id) ||
            (message.client_nonce !== undefined &&
              message.client_nonce !== null &&
              existing.some((item) => item.client_nonce === message.client_nonce));
          const nextList = mergeMessage(filtered, message);
          if (!isOptimisticId(message.id) && Array.isArray(message.reactions)) {
            rememberConfirmed(message.id, message.reactions);
          }
          return {
            messagesByChat: { ...state.messagesByChat, [message.chat_id]: nextList },
            chats: sortChats(
              state.chats.map((chat) =>
                chat.id === message.chat_id
                  ? {
                      ...chat,
                      unread_count:
                        isOpen || message.is_outgoing || seenInList
                          ? chat.unread_count
                          : chat.unread_count + 1,
                      last_message: {
                        id: message.id,
                        text: lastMessagePreviewFrom(message),
                        sender_name: message.sender_name,
                        is_outgoing: message.is_outgoing,
                        created_at: message.created_at,
                        sender_operator_id: message.sender_operator_id,
                      },
                    }
                  : chat,
              ),
            ),
          };
        });
        const incomingChat = payload.chat;
        if (incomingChat) {
          set((state) => ({
            chats: upsertChatFromServer(state.chats, incomingChat, Date.now(), state.pinnedChatIds, {
              preserveUnread: true,
            }),
          }));
        }

        /*
         * task-20 — звук уведомления для оператора.
         *
         * Условия (все обязательны):
         *  1. `!message.is_outgoing` — ТОЛЬКО чужие входящие. Свои исходящие
         *     приходят этим же кадром (эхо собственной отправки), и звенеть на
         *     собственное сообщение оператору бессмысленно. Именно `is_outgoing`
         *     с бэкенда, а не сравнение с `operator.id`: эхо собственного
         *     сообщения приходит с `is_outgoing: true` даже когда локальный
         *     `operator` ещё не загружен/сменился, и тогда сравнение по id дало бы
         *     ложный звонок на свою же отправку.
         *  2. `!alreadySeen` — не звонить на повтор. После реконнекта WS
         *     переигрывает последние кадры, и без этой проверки оператор получал
         *     бы «старый» звонок при каждом обрыве связи.
         *  3. `!hasOptimisticTwin` — оптимистичная копия уже показана локально
         *     (отправка с другого устройства того же оператора либо наш собственный
         *     оптимистичный пузырь), значит для оператора это не новость.
         */
        if (get().soundEnabled && !message.is_outgoing && !alreadySeen && !hasOptimisticTwin) {
          playIncomingChime();
        }
        break;
      }

      case "MESSAGE_DELETED": {
        const payload = data as WsMessageDeletedData;
        /* CONTRACTS_V5 §1.2 — `deleted_source` arrives with the frame (the CHECK
           constraint guarantees it is non-null once the flag is set). It defaults to
           `TELEGRAM` here: this inbound event is the Telegram-side deletion path. */
        const source = payload.message?.deleted_source ?? null;
        set((state) => ({
          chats:
            payload.message && typeof payload.message === "object"
              ? patchChatListLastMessage(state.chats, payload.chat_id, payload.message_id, {
                  text: payload.message.text,
                  sender_name: payload.message.sender_name,
                  is_outgoing: payload.message.is_outgoing,
                  created_at: payload.message.created_at,
                  sender_operator_id: payload.message.sender_operator_id,
                })
              : state.chats,
          messagesByChat: {
            ...state.messagesByChat,
            [payload.chat_id]: (state.messagesByChat[payload.chat_id] ?? []).map((message) =>
              message.id === payload.message_id
                ? {
                    ...message,
                    ...(payload.message ?? {}),
                    is_deleted_in_tg: true,
                    deleted_at: payload.deleted_at,
                    deleted_source: source ?? message.deleted_source ?? "TELEGRAM",
                    text: payload.message?.text ?? message.text,
                  }
                : message,
            ),
          },
        }));
        break;
      }

      case "MESSAGE_EDITED": {
        /* CONTRACTS_V3 §2.6 — `{message_id, chat_id, text, edited_at, source, edit}`.
           `edit` is a `MessageEditOut` for Telegram edits and `null` for our own
           CRM edits (§2.1: CRM edits leave no history). */
        const payload = data as WsMessageEditedData;
        const messageId = Number(payload?.message_id);
        if (!payload || !Number.isFinite(messageId)) break;
        const editedAt = typeof payload.edited_at === "string" && payload.edited_at ? payload.edited_at : new Date().toISOString();
        const nextText = typeof payload.text === "string" ? payload.text : "";
        const edit = asMessageEdit(payload.edit);
        set((state) => {
          const chatHint = Number(payload.chat_id);
          const location = findMessageById(
            state.messagesByChat,
            messageId,
            Number.isFinite(chatHint) ? chatHint : undefined,
          );
          /* The history is worth recording even when the message is not loaded
             (another chat, older page) — the block appears once it is opened. */
          const editHistory = edit ? withEdit(state.editHistory, edit) : state.editHistory;
          if (!location) return edit ? { editHistory } : {};
          const list = state.messagesByChat[location.chat_id];
          if (!list) return edit ? { editHistory } : {};
          return {
            ...(edit ? { editHistory } : {}),
            chats: patchChatListLastMessage(state.chats, location.chat_id, messageId, {
              text: nextText,
            }),
            messagesByChat: {
              ...state.messagesByChat,
              [location.chat_id]: list.map((message) =>
                message.id === messageId ? { ...message, text: nextText, edited_at: editedAt } : message,
              ),
            },
          };
        });
        break;
      }

      case "MESSAGE_FORWARDED": {
        /* CONTRACTS_V3 §2.6 — `{source_message_id, source_chat_id, message, chat}`.
           Only the *target* timeline is touched: the copy is a brand-new message
           in `data.chat.id`. `forwarded_from` is deliberately `NULL` (§5.1). */
        const payload = data as WsMessageForwardedData;
        const forwarded = payload?.message;
        if (!payload || !forwarded || typeof forwarded !== "object") break;
        const targetChatId = Number(forwarded.chat_id);
        if (!Number.isFinite(targetChatId)) break;
        set((state) => {
          const merged = mergeIntoLoadedChat(state.messagesByChat, targetChatId, forwarded);
          const incomingChat = payload.chat;
          const chats = incomingChat
            ? upsertChatFromServer(state.chats, incomingChat, Date.now(), state.pinnedChatIds, {
                preserveUnread: true,
              })
            : state.chats;
          /* Keep the object identity when neither side changed — a no-op `set` would
             still re-render every subscriber of the timeline. */
          if (merged === state.messagesByChat && chats === state.chats) return {};
          return { messagesByChat: merged, chats };
        });
        break;
      }

      case "MESSAGE_STATUS": {
        const payload = data as WsMessageStatusData;
        set((state) => ({
          messagesByChat: {
            ...state.messagesByChat,
            [payload.chat_id]: (state.messagesByChat[payload.chat_id] ?? []).map((message) =>
              message.id === payload.message_id
                ? { ...message, delivery_status: payload.delivery_status, tg_msg_id: payload.tg_msg_id }
                : message,
            ),
          },
        }));
        break;
      }

      /* ------------------------------------------- CONTRACTS_V2 §4 — media */

      case "MESSAGE_MEDIA": {
        const payload = data as WsMessageMediaData;
        const attachments = asAttachments(payload?.attachments);
        if (!payload || attachments === null) break;
        const messageId = Number(payload.message_id);
        if (!Number.isFinite(messageId)) break;
        set((state) => {
          const location = findMessageById(state.messagesByChat, messageId, Number(payload.chat_id) || undefined);
          if (!location) return {};
          const list = state.messagesByChat[location.chat_id];
          if (!list) return {};
          return {
            messagesByChat: {
              ...state.messagesByChat,
              [location.chat_id]: list.map((message) =>
                message.id === messageId
                  ? {
                      ...message,
                      attachments,
                      kind: message.kind && message.kind !== "TEXT" ? message.kind : kindOfAttachments(attachments),
                    }
                  : message,
              ),
            },
          };
        });
        break;
      }

      /* --------------------------------------- CONTRACTS_V2 §4 — reactions */

      case "MESSAGE_REACTION": {
        // Aggregated counter from the server: `{message_id, chat_id, emoji, count, operator_id}`.
        // It is applied verbatim (never incremented locally) so two tabs of the same
        // operator, or a Telegram-side reaction, cannot skew the number.
        // Names are not on the frame — refresh the REST summary so «Поставили: …» fills in.
        const payload = data as WsMessageReactionData;
        applyReactionFrame(set, payload, "upsert");
        void refreshReactionNames(Number(payload?.message_id));
        break;
      }

      case "MESSAGE_REACTION_REMOVED": {
        const payload = data as WsMessageReactionData;
        applyReactionFrame(set, payload, "remove");
        void refreshReactionNames(Number(payload?.message_id));
        break;
      }

      case "MESSAGE_CLIENT_READERS": {
        const payload = data as WsMessageClientReadersData;
        const messageId = Number(payload?.message_id);
        const chatId = Number(payload?.chat_id);
        if (!Number.isFinite(messageId) || !Number.isFinite(chatId)) break;
        const readers = Array.isArray(payload.readers)
          ? payload.readers
              .filter((item) => item && typeof item === "object")
              .map((item) => ({
                tg_user_id: Number(item.tg_user_id),
                display_name: String(item.display_name || "").trim() || `Telegram #${item.tg_user_id}`,
                read_at: item.read_at ?? null,
              }))
              .filter((item) => Number.isFinite(item.tg_user_id))
          : [];
        set((state) => {
          const existing = state.messagesByChat[chatId];
          if (!existing) return {};
          return {
            messagesByChat: {
              ...state.messagesByChat,
              [chatId]: existing.map((message) =>
                message.id === messageId ? { ...message, client_readers: readers } : message,
              ),
            },
          };
        });
        break;
      }

      case "QUICK_REPLIES_UPDATED": {
        /* CONTRACTS_V5 §5.3 — `{items: QuickReplyOut[]}`, fanned out to every
           operator after any create/update/delete, so an editor open in one tab
           (or on another machine) refreshes without a reload. The payload is the
           whole authoritative list: replace, never merge, so a deleted reply
           actually disappears. */
        const payload = data as WsQuickRepliesUpdatedData;
        const items = asQuickReplies(payload?.items);
        if (items === null) break;
        set((state) => {
          /* An in-flight local mutation will reconcile with its own response; a
             frame that predates the click must not resurrect a deleted row. */
          if (state.quickReplyMutating) return {};
          return sameQuickReplies(state.quickReplies, items)
            ? {}
            : { quickReplies: items, quickRepliesError: null };
        });
        break;
      }

      case "SLA_UPDATE": {
        const payload = data as WsSlaUpdateData;
        const now = Date.now();
        set((state) => ({
          chats: state.chats.map((chat) =>
            chat.id === payload.chat_id
              ? {
                  ...chat,
                  sla: {
                    status: payload.status,
                    deadline_at: payload.deadline_at,
                    remaining_seconds: payload.remaining_seconds,
                    is_overdue: payload.is_overdue,
                  },
                  sla_remaining_seconds: secondsUntil(payload.deadline_at, now),
                  sla_local: true,
                  assigned_operator_id: payload.assigned_operator_id ?? chat.assigned_operator_id,
                  assigned_operator_name: payload.assigned_operator_name ?? chat.assigned_operator_name,
                }
              : chat,
          ),
        }));
        break;
      }

      case "SLA_RESOLVED": {
        const payload = data as WsSlaResolvedData;
        set((state) => ({
          chats: state.chats.map((chat) =>
            chat.id === payload.chat_id ? { ...chat, sla: null, sla_remaining_seconds: null } : chat,
          ),
          slaStats: payload.stats ? payload.stats : state.slaStats,
        }));
        if (payload.operator_id === operator?.id) {
          get().pushToast("success", `SLA resolved in ${Math.max(1, Math.round(payload.response_time_seconds))}s.`);
        }
        break;
      }

      case "TYPING_LOCK": {
        const payload = data as WsTypingLockData;
        // A lock event without a holder is either a command acknowledgement or a
        // malformed frame — treating it as a lock would freeze the composer for the
        // operator who is actually typing.
        if (payload.operator_id === null || payload.operator_id === undefined) break;
        // Number() — WS payloads sometimes stringify ids; strict === locked the owner out.
        if (operator && Number(payload.operator_id) === Number(operator.id)) break;
        // Ignore colleague typing noise on a chat *I* already own (Turn Lock).
        {
          const owned = get().chats.find((chat) => chat.id === payload.chat_id);
          if (
            owned &&
            operator &&
            owned.assigned_operator_id != null &&
            Number(owned.assigned_operator_id) === Number(operator.id)
          ) {
            break;
          }
        }
        // Never fall back to a fixed 15 s: a malformed ``until`` would then freeze the
        // input with no way to recover. Clamp to the server TTL instead, and ignore a
        // frame whose deadline has already passed.
        const seconds = secondsUntil(payload.until);
        const remainingMs = Math.max(0, Math.min(seconds ?? TYPING_LOCK_TTL_SECONDS, TYPING_LOCK_TTL_SECONDS) * 1000);
        if (remainingMs <= 0) break;
        set((state) => ({
          typingLocks: {
            ...state.typingLocks,
            [payload.chat_id]: {
              chat_id: payload.chat_id,
              operator_id: Number(payload.operator_id),
              operator_name: payload.operator_name ?? "another operator",
              until: payload.until,
              remaining_ms: remainingMs,
            },
          },
        }));
        break;
      }

      case "TYPING_UNLOCK": {
        const payload = data as WsTypingUnlockData;
        set((state) => {
          const current = state.typingLocks[payload.chat_id];
          // ``operator_id === null`` means a forced release (the server sends it when a
          // socket disconnects or after a successful send), so it must clear the entry
          // regardless of who held it. A non-null id only clears its own lock.
          // Number() — WS payloads sometimes stringify ids; strict === left sticky locks.
          const ownerMatches =
            payload.operator_id === null ||
            payload.operator_id === undefined ||
            (current != null && Number(current.operator_id) === Number(payload.operator_id));
          if (!current || !ownerMatches) return {};
          const next = { ...state.typingLocks };
          delete next[payload.chat_id];
          return { typingLocks: next };
        });
        break;
      }

      case "CHAT_ASSIGNED": {
        const payload = data as WsChatAssignedData;
        set((state) => {
          const nextLocks = { ...state.typingLocks };
          // New owner (or Free) — drop stale typing collision for this chat so the
          // owner is never stuck behind a colleague's leftover TYPING_LOCK.
          delete nextLocks[payload.chat_id];
          return {
            typingLocks: nextLocks,
            chats: state.chats.map((chat) =>
              chat.id === payload.chat_id
                ? {
                    ...chat,
                    assigned_operator_id:
                      payload.assigned_operator_id === undefined
                        ? chat.assigned_operator_id
                        : payload.assigned_operator_id,
                    assigned_operator_name:
                      payload.assigned_operator_name === undefined
                        ? chat.assigned_operator_name
                        : payload.assigned_operator_name,
                    turn_grace_until:
                      payload.assigned_operator_id == null
                        ? null
                        : payload.turn_grace_until !== undefined
                          ? payload.turn_grace_until
                          : chat.turn_grace_until,
                  }
                : chat,
            ),
          };
        });
        break;
      }

      case "CHAT_PARTY_TYPE": {
        const payload = data as { chat_id: number; party_type: "MERCHANT" | "PROVIDER" | null };
        set((state) => ({
          chats: state.chats.map((chat) =>
            chat.id === payload.chat_id
              ? { ...chat, party_type: payload.party_type ?? null }
              : chat,
          ),
        }));
        break;
      }

      /* CR-12 — internal notes arrive live so every desk sees a colleague's
         comment the moment it lands. */
      case "CHAT_NOTE": {
        const payload = data as ChatNote;
        set((state) => {
          const current = state.notesByChat[payload.chat_id] ?? [];
          if (current.some((note) => note.id === payload.id)) return {};
          return { notesByChat: { ...state.notesByChat, [payload.chat_id]: [...current, payload] } };
        });
        break;
      }

      case "CHAT_NOTE_DELETED": {
        const payload = data as { chat_id: number; id: number };
        set((state) => ({
          notesByChat: {
            ...state.notesByChat,
            [payload.chat_id]: (state.notesByChat[payload.chat_id] ?? []).filter(
              (note) => note.id !== payload.id,
            ),
          },
        }));
        break;
      }

      case "SHIFT_CHANGED": {
        const payload = data as WsShiftChangedData;
        set((state) => {
          const mergeOperator = (item: Operator): Operator =>
            defaultMessageFlags({ ...item, ...payload } as Operator);
          const id = Number(payload.id);
          return {
            operators: state.operators.map((item) => (Number(item.id) === id ? mergeOperator(item) : item)),
            /* Roster «Коллеги» / CallsPanel read `colleagues`, not `operators`. */
            colleagues: state.colleagues.map((item) =>
              Number(item.id) === id
                ? {
                    ...item,
                    shift_status: payload.shift_status ?? item.shift_status,
                    is_online_ws:
                      payload.is_online_ws !== undefined ? Boolean(payload.is_online_ws) : item.is_online_ws,
                  }
                : item,
            ),
            operator:
              state.operator && Number(state.operator.id) === id
                ? mergeOperator(state.operator)
                : state.operator,
          };
        });
        break;
      }

      case "OPERATOR_PRESENCE": {
        const payload = data as { operator_id: number; is_online_ws: boolean; shift_status: ShiftStatus };
        const presenceId = Number(payload.operator_id);
        set((state) => ({
          operators: state.operators.map((item) =>
            Number(item.id) === presenceId
              ? { ...item, is_online_ws: payload.is_online_ws, shift_status: payload.shift_status }
              : item,
          ),
          /* Presence used to update only `operators` — ColleaguesRoster stayed stale. */
          colleagues: state.colleagues.map((item) =>
            Number(item.id) === presenceId
              ? { ...item, is_online_ws: payload.is_online_ws, shift_status: payload.shift_status }
              : item,
          ),
          /* Keep the signed-in chip in sync when the heartbeat fallback pauses us. */
          operator:
            state.operator && Number(state.operator.id) === presenceId && payload.shift_status
              ? { ...state.operator, is_online_ws: payload.is_online_ws, shift_status: payload.shift_status }
              : state.operator,
        }));
        break;
      }

      case "CHAT_VIEWERS": {
        const payload = data as WsChatViewersData;
        if (payload?.chat_id == null) break;
        const viewers = Array.isArray(payload.viewers) ? payload.viewers : [];
        set((state) => ({
          chatViewersByChat: {
            ...state.chatViewersByChat,
            [payload.chat_id]: viewers.map((viewer) => ({
              operator_id: Number(viewer.operator_id),
              display_name: viewer.display_name || `#${viewer.operator_id}`,
            })),
          },
        }));
        break;
      }

      case "CONNECTED":
        set({ connection: "open" });
        /* Re-announce the open chat after a reconnect so CHAT_VIEWERS stays accurate. */
        {
          const openChatId = get().selectedChatId;
          if (openChatId !== null) wsClient?.subscribe(openChatId);
          /*
           * Re-sync after any drop: WS frames are not replay-guaranteed, so a reconnect
           * must refresh both the list and the currently open timeline. Without this,
           * missed CHAT_ASSIGNED / unread / MESSAGE_STATUS updates kept the UI stale
           * until the next 30 s poll, and a send that succeeded while the socket was
           * down could remain a failed optimistic bubble locally.
           */
          void get().refreshChats(get().filter, { loading: false });
          if (openChatId !== null) void get().loadMessages(openChatId);
        }
        void get().refreshActiveCall();
        break;

      case "CALL_STARTED":
      case "CALL_ACCEPTED": {
        const payload = data as { call?: InternalCall };
        const call = payload?.call;
        if (!call?.id) break;
        set({ activeCall: call });
        callMedia.setMyOperatorId(get().operator?.id ?? null);
        callMedia.sync(call);
        if (type === "CALL_STARTED" && call.direction === "incoming" && get().soundEnabled) {
          playIncomingChime();
        }
        break;
      }

      case "CALL_ENDED": {
        const payload = data as { call?: InternalCall };
        const endedId = payload?.call?.id;
        const current = get().activeCall;
        if (!current || (endedId != null && Number(current.id) !== Number(endedId))) break;
        set({ activeCall: null });
        callMedia.stop();
        break;
      }

      case "CALL_SIGNAL": {
        callMedia.onSignal(data as CallSignalData);
        break;
      }

      case "ERROR": {
        const payload = data as { detail?: string };
        get().pushToast("error", payload.detail ?? "Server error");
        break;
      }

      default:
        break;
    }
  },

  /* --------------------------------------------------------------- toasts */

  pushToast: (kind, message) => {
    const id = uuid();
    set((state) => ({ toasts: [...state.toasts.slice(-3), { id, kind, message, at: Date.now() }] }));
    window.setTimeout(() => get().dismissToast(id), kind === "error" ? 7000 : 4500);
  },

  dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),

  /* ---------------------------------------------------------------- ticker */

  tick: () => {
    const now = Date.now();
    set((state) => {
      let changed = false;
      const chats = state.chats.map((chat) => {
        if (!chat.sla && chat.sla_remaining_seconds === null) return chat;
        const remaining = chat.sla ? secondsUntil(chat.sla.deadline_at, now) : null;
        if (remaining === chat.sla_remaining_seconds) return chat;
        changed = true;
        return { ...chat, sla_remaining_seconds: remaining };
      });

      const locks: Record<number, TypingLockView> = {};
      let locksChanged = false;
      for (const [key, lock] of Object.entries(state.typingLocks)) {
        const remainingMs = Math.max(0, (secondsUntil(lock.until, now) ?? 0) * 1000);
        if (remainingMs <= 0) {
          locksChanged = true;
          continue;
        }
        if (remainingMs !== lock.remaining_ms) locksChanged = true;
        locks[Number(key)] = { ...lock, remaining_ms: remainingMs };
      }
      // Also detect when the last lock expired (map shrank).
      if (Object.keys(locks).length !== Object.keys(state.typingLocks).length) {
        locksChanged = true;
      }

      if (!changed && !locksChanged) return {};
      return locksChanged ? { chats, typingLocks: locks } : { chats };
    });
  },
}));

/* --------------------------------------------------------------- helpers */

type SetFn = (partial: Partial<CRMState> | ((state: CRMState) => Partial<CRMState>)) => void;
type GetFn = () => CRMState;

function activateMock(set: SetFn, get: GetFn): void {
  /* FSD-1 (Flash of Stale Data) — mock data must NEVER render in a live build.
     `VITE_MOCK_MODE="false"` (the production default) compiles to `false` and
     this guard makes every entry point a no-op: a network hiccup, a failed
     `GET /api/auth/me`, a missing operator row — none of these may paint the
     bundled demo dataset (with its long-deleted messages and stale chats) for
     the fraction of a second before the real data arrives. */
  if (!FORCED_MOCK) return;
  const dataset = createMockDataset();
  const operator = MOCK_CURRENT_OPERATOR;
  window.localStorage.setItem(OPERATOR_KEY, JSON.stringify(operator));
  set({
    mode: "mock",
    connection: "mock",
    operator,
    operators: MOCK_OPERATORS,
    slaStats: MOCK_SLA_STATS,
    chats: dataset.chats.map((chat) => computeUiChat(chat, Date.now())),
    messagesByChat: dataset.messagesByChat,
    selectedChatId: dataset.chats[0]?.id ?? null,
  });
  void get();
}

/*
 * Ecosystem E1 / contract A5 (dev-shell 1.3.7): the shell's "crm-badge" chip
 * top-navigates the frame to **`/crm/?chat=<crm_chat_id>`** ("chat 8 open"). The
 * SPA must honour that on its first load — open the requested chat instead of
 * the default first row. Pure parsing lives in `lib/webChat.ts`
 * (`parseChatDeepLink`); this wrapper adds the only store-level guard that
 * matters: the id must be a real chat in the freshly loaded list, or a junk /
 * stale deep link degrades to the default selection (never to a crash).
 */
function readChatDeepLink(chats: readonly UiChatItem[]): number | null {
  if (typeof window === "undefined") return null;
  const id = parseChatDeepLink(window.location.search);
  if (id === null) return null;
  return chats.some((chat) => chat.id === id) ? id : null;
}

async function hydrate(set: SetFn, get: GetFn): Promise<void> {
  const [chatsResponse, statsResponse, operatorsResponse] = await Promise.allSettled([
    api.listChats("all"),
    api.getShiftStatus(),
    api.listOperators(),
  ]);

  const now = Date.now();
  if (chatsResponse.status === "fulfilled") {
    const chats = chatsResponse.value.items.map((chat) => computeUiChat(chat, now));
    /* First-load selection: an honoured `?chat=` deep link wins over the
       default first row; any existing selection (re-hydrate) wins over both. */
    const deepLinkChatId = readChatDeepLink(chats);
    set((state) => ({
      chats: sortChats(chats),
      selectedChatId:
        state.selectedChatId ?? (deepLinkChatId !== null ? deepLinkChatId : chats[0]?.id ?? null),
    }));
  }
  if (statsResponse.status === "fulfilled") set({ slaStats: statsResponse.value });
  if (operatorsResponse.status === "fulfilled") set({ operators: operatorsResponse.value.items });

  const selected = get().selectedChatId;
  if (selected !== null) await get().loadMessages(selected);
}

function connectWs(get: GetFn, set: SetFn): void {
  /* Cookie-only sessions have no in-memory JWT; the server accepts the HttpOnly cookie. */
  const token = api.accessToken ?? "";

  wsClient?.disconnect();
  wsClient = new WsClientImpl({
    /* B-18 — derive the WS URL from the API base: a deployment that configures
       only ``VITE_API_URL`` used to fall back to a hardcoded
       ``ws://localhost:8000/ws`` here, silently losing real-time (and hitting a
       mixed-content block on an https page). */
    url: WS_BASE_URL,
    token,
    cwUid: currentChatwootUid() || api.chatwootUid,
    onMessage: (envelope) => get().handleWsEnvelope(envelope),
    onStatus: (status, meta) => {
      const connection: ConnectionState = status === "open" ? "open" : status === "connecting" ? "connecting" : "closed";
      set({ connection, wsLatencyMs: meta.latencyMs });
      /*
       * 1008 = auth reject (expired/foreign JWT or missing cookie). The client
       * deliberately does not reconnect; without a logout the TopBar sat on
       * «Переподключение» forever with a dead socket.
       */
      if (status === "closed" && meta.closeCode === 1008 && get().operator) {
        get().pushToast(
          "warning",
          "Сессия истекла или отклонена сервером. Войдите снова через Chatwoot.",
        );
        get().logout();
      }
    },
  });
  wsClient.connect();

  if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer);
  heartbeatTimer = window.setInterval(() => {
    /*
     * Cookie-only SSO sessions have no in-memory JWT (`api.accessToken` is null)
     * but still authenticate via `credentials: "include"`. Gating on the Bearer
     * skipped HTTP heartbeats and let `last_seen_at` / presence drift when the
     * WS path was briefly down.
     */
    const state = get();
    if (state.mode === "live" && state.operator) {
      void api.heartbeat().catch(() => undefined);
    }
  }, 20_000);
}

/** Monotonic stamp: only the newest chat-list request may write its result. */
let chatListRequestSeq = 0;

/**
 * FSD-1 (Flash of Stale Data) — request sequence guards for the timelines and
 * the notes.
 *
 * A stale GET answer must never be able to resurrect deleted state: when the
 * operator switches the chat, deletes a message or deletes a note, the counter
 * is bumped, and any in-flight `loadMessages`/`loadNotes` response that was
 * started *before* the bump is dropped on arrival instead of overwriting the
 * post-delete state.
 */
let messageLoadSeq = 0;
let notesLoadSeq = 0;

/* Auto-refresh of the whole chat list every 30s as a safety net (WS is primary). */
let pollTimer: number | null = null;
/** Incoming-call banner poll (shell uses 3s; WS is primary, this is the safety net). */
let callPollTimer: number | null = null;

export function startPolling(): void {
  if (pollTimer !== null) return;
  pollTimer = window.setInterval(async () => {
    const state = useCRMStore.getState();
    if (state.mode !== "live" || !state.operator) return;
    /* quiet: a background refresh must never flash the skeleton; the merge is
       shared with the tab-switch refresh so it never evicts hidden chats. */
    await useCRMStore.getState().refreshChats(state.filter, { loading: false });
  }, 30_000);
  if (callPollTimer === null) {
    callPollTimer = window.setInterval(() => {
      void useCRMStore.getState().refreshActiveCall();
    }, 3_000);
    void useCRMStore.getState().refreshActiveCall();
  }
}

export function stopPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  if (callPollTimer !== null) {
    window.clearInterval(callPollTimer);
    callPollTimer = null;
  }
  callMedia.stop();
}

/** Reuse a work-group chat that already has exactly these colleagues (+ me). */
function findInternalChatByMembers(
  chats: InternalChat[],
  memberIds: number[],
  myId: number | null,
): InternalChat | null {
  const wanted = new Set(memberIds.map(String));
  if (myId != null) wanted.add(String(myId));
  for (const chat of chats) {
    const have = new Set((chat.members ?? []).map((member) => String(member.id)));
    if (have.size !== wanted.size) continue;
    let match = true;
    for (const id of wanted) {
      if (!have.has(id)) {
        match = false;
        break;
      }
    }
    if (match) return chat;
  }
  return null;
}

function defaultGroupTitle(roster: RosterItem[], memberIds: number[]): string {
  const names: string[] = [];
  for (const id of memberIds) {
    const person = roster.find((item) => item.id === id);
    if (person) names.push(person.display_name || person.username);
  }
  if (!names.length) return "Рабочая группа";
  return `Группа: ${names.slice(0, 3).join(", ")}`;
}

/* ------------------------------------------------------ stable selectors
 *
 * Zustand compares selector results by reference. A selector that derives a
 * *new* array/file resets identity — reading `messagesByChat[chatId] ?? []`
 * allocates a fresh `[]` whenever the map has no entry yet, which makes
 * `useSyncExternalStore` loop forever ("getSnapshot should be cached").
 * The module-level constants below make the empty results referentially stable,
 * and `selectVisibleChats` memoises against the source array identity.
 */

const EMPTY_MESSAGES: Message[] = [];
const EMPTY_CHATS: UiChatItem[] = [];
const EMPTY_SEARCH_HITS: SearchHit[] = [];

const visibleChatsCache = new WeakMap<
  UiChatItem[],
  { filter: ChatFilter; operatorId: number | null; pinnedKey: string; result: UiChatItem[] }
>();

/** Chats for the active filter — identity-stable until `chats`, filter, pins or user change. */
export const selectVisibleChats = (state: CRMState): UiChatItem[] => {
  if (state.chats.length === 0) return EMPTY_CHATS;
  const operatorId = state.operator?.id ?? null;
  const pinnedKey = state.pinnedChatIds.join(",");
  const cached = visibleChatsCache.get(state.chats);
  if (
    cached &&
    cached.filter === state.filter &&
    cached.operatorId === operatorId &&
    cached.pinnedKey === pinnedKey
  ) {
    return cached.result;
  }

  const filtered = state.chats.filter((chat) => matchFilter(chat, state.filter, operatorId));
  /* "burning" — the most overdue chat first (remaining seconds ascending), so
     the top of the tab is always the client waiting the longest. A chat whose
     remaining time is unreadable sinks to the bottom. Pinned groups still float
     above the rest of that ordered list. `sortChats` must keep that key: a
     later last_message sort used to hide urgency when both chats had previews. */
  const result = sortChats(filtered, state.pinnedChatIds, {
    bySlaRemaining: state.filter === "burning",
  });
  visibleChatsCache.set(state.chats, { filter: state.filter, operatorId, pinnedKey, result });
  return result;
};

export const selectSelectedChat = (state: CRMState): UiChatItem | null =>
  state.selectedChatId === null ? null : (state.chats.find((chat) => chat.id === state.selectedChatId) ?? null);

export const selectSelectedMessages = (state: CRMState): Message[] =>
  state.selectedChatId === null ? EMPTY_MESSAGES : (state.messagesByChat[state.selectedChatId] ?? EMPTY_MESSAGES);

/* -------------------------------- CONTRACTS_V3 — stable edit/forward selectors
 *
 * Same rule as above: `?? []` inside a selector allocates a new array on every
 * store read, which makes `useSyncExternalStore` spin. These helpers return the
 * shared `EMPTY_EDITS` / `null` before ever touching a map.
 */

/** Edit history of one message — identity-stable until that history changes. */
export const selectEditHistory = (messageId: number): ((state: CRMState) => MessageEdit[]) => {
  const selector = (state: CRMState): MessageEdit[] => {
    const items = state.editHistory[messageId];
    return items === undefined ? EMPTY_EDITS : items;
  };
  return selector;
};

/** `true` when the history block of that message is expanded. */
export const selectEditHistoryOpen = (messageId: number): ((state: CRMState) => boolean) => {
  const selector = (state: CRMState): boolean => state.editHistoryOpen[messageId] === true;
  return selector;
};

/** Load flag of one message's history. */
export const selectEditHistoryLoading = (messageId: number): ((state: CRMState) => boolean) => {
  const selector = (state: CRMState): boolean => state.editHistoryLoading[messageId] === true;
  return selector;
};

/** Last load error of one message's history (`null` when fine). */
export const selectEditHistoryError = (messageId: number): ((state: CRMState) => string | null) => {
  const selector = (state: CRMState): string | null => state.editHistoryError[messageId] ?? null;
  return selector;
};

export const getWsClient = (): WsClient | null => wsClient;

/* --------------------------- CONTRACTS_V5 §1/§5 — permission & quick replies
 *
 * Same referential-stability rule as above: a selector must never allocate a new
 * array on every read, otherwise `useSyncExternalStore` loops on a fresh snapshot.
 */

/**
 * Roles the backend treats as privileged for editing/deleting (§1.3 /
 * CONTRACTS_V3 §2.3): they pass the gate without `can_delete_messages`.
 */
const PRIVILEGED_ROLES: readonly Operator["role"][] = ["SUPERVISOR", "ADMIN"];

/**
 * Whether the signed-in operator may delete a message.
 *
 * The backend gate is `operator.can_delete_messages or operator.is_privileged`
 * (`services/message_delete._operator_outranks`). `OperatorOut` — what
 * `/api/auth/me` and `SHIFT_CHANGED` carry — exposes only `role`, so an explicit
 * `can_delete_messages` flag is honoured when a payload happens to include it and
 * the role is the fallback. The server remains authoritative: a stale `true` here
 * surfaces as the documented `403` toast.
 */
export const selectCanDeleteMessages = (state: CRMState): boolean => {
  const operator = state.operator;
  if (!operator) return false;
  const withFlag = operator as Operator & { can_delete_messages?: boolean };
  if (withFlag.can_delete_messages === true) return true;
  if (withFlag.can_delete_messages === false && !PRIVILEGED_ROLES.includes(operator.role)) return false;
  return PRIVILEGED_ROLES.includes(operator.role);
};

/**
 * Whether the signed-in operator may edit **another operator's** message (task-26).
 *
 * Mirrors the backend gate (`routers.messages._can_edit_message`): own and inbound
 * messages are always editable, and for a colleague's message the union applies —
 * `can_edit_messages` OR `can_delete_messages` (delete stays the second level) OR a
 * privileged role. The delete control above is deliberately left unchanged.
 */
export const selectCanEditMessage = (state: CRMState): boolean => {
  const operator = state.operator;
  if (!operator) return false;
  const withFlags = operator as Operator & {
    can_delete_messages?: boolean;
    can_edit_messages?: boolean;
  };
  if (withFlags.can_edit_messages === true || withFlags.can_delete_messages === true) return true;
  if (
    withFlags.can_edit_messages === false &&
    withFlags.can_delete_messages === false &&
    !PRIVILEGED_ROLES.includes(operator.role)
  ) {
    return false;
  }
  return PRIVILEGED_ROLES.includes(operator.role);
};

/**
 * Active replies only — what the composer renders as chips (§5.2).
 *
 * The derived array is memoised against the source-array identity (`quickReplies`
 * is only replaced when the list really changes, so `WeakMap` hits are the norm).
 * Returning a fresh `.filter()` result on every store read would change
 * `useSyncExternalStore`'s snapshot identity each time and throw
 * "The result of getSnapshot should be cached" — the same trap documented above
 * for `selectVisibleChats`.
 */
const activeQuickRepliesCache = new WeakMap<QuickReply[], QuickReply[]>();

export const selectActiveQuickReplies = (state: CRMState): QuickReply[] => {
  const source = state.quickReplies;
  if (source.length === 0) return EMPTY_QUICK_REPLIES;
  const cached = activeQuickRepliesCache.get(source);
  if (cached) return cached;
  const active = source.filter((item) => item.is_active);
  /* Every reply inactive is a real state; still return the shared empty array so
     the identity stays stable across renders. */
  const result = active.length === 0 ? EMPTY_QUICK_REPLIES : active;
  activeQuickRepliesCache.set(source, result);
  return result;
};

/** `true` while any quick-reply mutation is on the wire (disables editor controls). */
export const selectQuickReplyMutating = (state: CRMState): boolean => state.quickReplyMutating;


/* --------------------------------------- CONTRACTS_V5 §6 — search selector
 *
 * Same referential-stability rule as the selectors above: the overlay reads
 * `{items, hitCount}` from here on every keystroke, so a fresh array/object per
 * call would spin `useSyncExternalStore`. The cache is keyed by the results
 * array identity, which only changes when a search actually committed.
 */

interface SearchView {
  items: SearchHit[];
  /** `true` when a non-empty query produced zero hits. */
  isEmpty: boolean;
}

const searchViewCache = new WeakMap<SearchHit[], SearchView>();

export const selectSearchResults = (state: CRMState): SearchHit[] =>
  state.searchResults.length === 0 ? EMPTY_SEARCH_HITS : state.searchResults;

/** Search hits + a derived "nothing found" flag, identity-stable. */
export const selectSearchView = (state: CRMState): SearchView => {
  const items = selectSearchResults(state);
  if (items === EMPTY_SEARCH_HITS) return EMPTY_SEARCH_VIEW;
  const cached = searchViewCache.get(items);
  if (cached) return cached;
  const view: SearchView = { items, isEmpty: items.length === 0 };
  searchViewCache.set(items, view);
  return view;
};

const EMPTY_SEARCH_VIEW: SearchView = { items: EMPTY_SEARCH_HITS, isEmpty: true };
