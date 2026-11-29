/**
 * Typed REST client for the TG-Desk CRM backend (CONTRACTS.md §3).
 *
 * - One `ApiClient` instance per session, holding the bearer token.
 * - Every call raises `ApiError` with the backend's `detail` so the store can
 *   surface precise messages ("Chat is locked by another operator", ...).
 * - `fetch` is a plain global call so a mock transport can be layered on top.
 */

import type {
  Attachment,
  ChatBot,
  ChatFilter,
  ChatListItem,
  ChatNote,
  ChatwootSyncResponse,
  DeletedMessageOut,
  InternalCall,
  InternalChat,
  LoginResponse,
  Message,
  MessageEdit,
  MessageListResponse,
  Operator,
  PersonalSlaStats,
  QuickReply,
  QuickReplyCreatePayload,
  QuickReplyListResponse,
  QuickReplyUpdatePayload,
  ReactionSummary,
  RosterItem,
  ReportRangeDays,
  ReportsSummary,
  SearchResponse,
  SearchSenderFilter,
  SendMessageRequest,
  ShiftStatus,
  SystemInfo,
  TranslateResponse,
  TranslateTargetLang,
  TxAdminPanel,
  TxLookupResponse,
  WebSearchResponse,
} from "./types";
import { currentChatwootUid } from "./session";

/** Response of `PATCH /api/messages/{id}` (CONTRACTS_V3 §2.3). */
export interface EditMessageResponse {
  /** The mutated message, exactly as stored. */
  message: Message;
  /** `true` when the edit was pushed to Telegram via `tg_outgoing.edit_tg_msg_id`. */
  edited_in_telegram: boolean;
}

/** Response of `GET /api/chats/{id}/bots` (AT-MENTION-WAVE segment 2.1). */
export interface ChatBotsResponse {
  chat_id: number;
  /** Server-pre-sorted (recency, then count), capped at 50. */
  bots: ChatBot[];
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly payload: unknown;

  constructor(status: number, message: string, payload?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }

  /**
   * True only for an expired/invalid session (`401`).
   *
   * `403` is a permission denial, not a dead session — treating it as logout
   * kicked operators out of the desk on a single refused edit/assign/reaction.
   */
  get isAuthError(): boolean {
    return this.status === 401;
  }

  /** True for 403 — show a toast; do not tear down the session. */
  get isForbidden(): boolean {
    return this.status === 403;
  }

  /** True for 409 — the caller should react to the collision lock. */
  get isConflict(): boolean {
    return this.status === 409;
  }
}

/** Same-origin relative default — matches `session.ts` and the gateway mount. */
const DEFAULT_API_URL = "/crm-api";

function resolveApiBase(): string {
  const configured = import.meta.env.VITE_API_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return DEFAULT_API_URL;
}

function resolveWsBase(): string {
  const configured = import.meta.env.VITE_WS_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  // Gateway serves the CRM socket at `/ws`, not `/crm-api/ws` (nginx 404).
  const api = resolveApiBase();
  if (api.startsWith("http://") || api.startsWith("https://")) {
    const root = api.replace(/\/crm-api\/?$/, "");
    return root.replace(/^http/, "ws") + "/ws";
  }
  return "/ws";
}

export const API_BASE_URL = resolveApiBase();
export const WS_BASE_URL = resolveWsBase();

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  /** Skip the Authorization header (login only). */
  anonymous?: boolean;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** B-7 — uploads get their own budget: slow, but not "until TCP gives up" slow. */
const UPLOAD_TIMEOUT_MS = 120_000;

/**
 * Task-26 — normalise the message-permission flags on the parsed operator.
 * Contract default is `false` for both flags, so a payload missing either one (an
 * older backend build, a stale token) is parsed as "no elevated right". The server
 * stays authoritative: a stale `true` surfaces as the documented `403` toast.
 */
export function defaultMessageFlags(operator: Operator): Operator {
  return {
    ...operator,
    can_delete_messages: operator.can_delete_messages === true,
    can_edit_messages: operator.can_edit_messages === true,
  };
}

export class ApiClient {
  private token: string | null = null;
  private tokenCwUid = "";

  constructor(private readonly baseUrl: string = API_BASE_URL) {}

  get accessToken(): string | null {
    return this.token;
  }

  get chatwootUid(): string {
    return this.tokenCwUid;
  }

  setToken(token: string | null): void {
    this.token = token;
    this.tokenCwUid = token ? jwtClaimString(token, "cw_uid") : "";
  }

  /** Auth headers + cookie session (HttpOnly ``tgdesk_session`` + E2 ``X-Chatwoot-Uid``). */
  private authHeaders(extra?: Record<string, string>, anonymous = false): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (anonymous) return headers;
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const uid = currentChatwootUid() || this.tokenCwUid;
    if (uid) headers["X-Chatwoot-Uid"] = uid;
    return headers;
  }

  /** Low-level request helper with timeout, JSON handling and typed errors. */
  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const { method = "GET", body, signal, anonymous = false, timeoutMs = DEFAULT_TIMEOUT_MS } = options;

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    if (signal) {
      signal.addEventListener("abort", () => controller.abort(), { once: true });
    }

    const headers = this.authHeaders({ Accept: "application/json" }, anonymous);
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        mode: "cors",
        credentials: "include",
      });
    } catch (error) {
      window.clearTimeout(timer);
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new ApiError(408, "Request timed out — the backend did not answer.");
      }
      throw new ApiError(0, "Cannot reach the backend. Is uvicorn running on :8000?");
    } finally {
      window.clearTimeout(timer);
    }

    const rawText = await response.text();
    const data: unknown = rawText ? safeJsonParse(rawText) : null;

    if (!response.ok) {
      const detail = extractDetail(data) ?? `HTTP ${response.status}`;
      throw new ApiError(response.status, detail, data);
    }

    return data as T;
  }

  /* ------------------------------------------------------------- auth */
  login(username: string, password: string): Promise<LoginResponse> {
    return this.request<LoginResponse>("/api/auth/login", {
      method: "POST",
      body: { username, password },
      anonymous: true,
    });
  }

  me(): Promise<Operator> {
    return this.request<Operator>("/api/auth/me").then(defaultMessageFlags);
  }

  logout(): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
  }

  /* ------------------------------------------------------------ shift */
  getShiftStatus(): Promise<PersonalSlaStats> {
    return this.request<PersonalSlaStats>("/api/shift/status");
  }

  setShiftStatus(status: ShiftStatus): Promise<Operator> {
    return this.request<Operator>("/api/shift/status", { method: "POST", body: { status } });
  }

  listOperators(): Promise<{ items: Operator[] }> {
    return this.request<{ items: Operator[] }>("/api/shift/operators");
  }

  heartbeat(): Promise<{ ok: boolean; server_time: string }> {
    return this.request<{ ok: boolean; server_time: string }>("/api/shift/heartbeat", { method: "POST" });
  }

  slaStats(): Promise<PersonalSlaStats> {
    return this.request<PersonalSlaStats>("/api/sla/stats/me");
  }

  /* ------------------------------------------------------------ chats */
  listChats(
    filter: ChatFilter = "all",
    options?: { limit?: number; offset?: number },
  ): Promise<{ items: ChatListItem[]; has_more: boolean }> {
    const query = new URLSearchParams({ filter });
    if (options?.limit != null) query.set("limit", String(options.limit));
    if (options?.offset != null) query.set("offset", String(options.offset));
    return this.request<{ items: ChatListItem[]; has_more: boolean }>(`/api/chats?${query.toString()}`);
  }

  /** Fetch every chat page until ``has_more`` is false (audit M1). */
  async listAllChats(filter: ChatFilter = "all", pageSize = 200): Promise<ChatListItem[]> {
    const items: ChatListItem[] = [];
    let offset = 0;
    for (let page = 0; page < 50; page += 1) {
      const response = await this.listChats(filter, { limit: pageSize, offset });
      items.push(...(response.items ?? []));
      if (!response.has_more) break;
      offset += response.items?.length ?? pageSize;
      if (!response.items?.length) break;
    }
    return items;
  }

  /* ------------------------------------------- «Коллеги» (contract V4 §12) */

  /** Every colleague (the roster of the «Коллеги» section). */
  roster(): Promise<{ items: RosterItem[] }> {
    return this.request<{ items: RosterItem[] }>("/api/internal/roster");
  }

  /** My friend list. */
  friends(): Promise<{ items: RosterItem[] }> {
    return this.request<{ items: RosterItem[] }>("/api/internal/friends");
  }

  /** Add a colleague to my friend list. */
  addFriend(operatorId: number): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/api/internal/friends/${operatorId}`, { method: "POST" });
  }

  /** Remove a colleague from my friend list. */
  removeFriend(operatorId: number): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/api/internal/friends/${operatorId}`, { method: "DELETE" });
  }

  /** My internal conversations (direct + groups). */
  internalChats(): Promise<{ items: InternalChat[] }> {
    return this.request<{ items: InternalChat[] }>("/api/internal/chats");
  }

  /** Start (or reuse) a direct chat with a colleague. */
  createDirectChat(operatorId: number): Promise<InternalChat> {
    return this.request<InternalChat>("/api/internal/chats/direct", {
      method: "POST",
      body: { operator_id: operatorId },
    });
  }

  /** Create a work group and add colleagues to it. */
  createGroupChat(title: string, memberIds: number[]): Promise<InternalChat> {
    return this.request<InternalChat>("/api/internal/chats", {
      method: "POST",
      body: { title, member_ids: memberIds },
    });
  }

  /* ------------------------------------ внутренние звонки (contract V4 §13) */

  /** Start a call inside an internal conversation. */
  startCall(chatId: number, media: "voice" | "video" = "voice"): Promise<InternalCall> {
    return this.request<InternalCall>("/api/calls", {
      method: "POST",
      body: { chat_id: chatId, media },
    });
  }

  /** My current call (the incoming-call banner). */
  activeCall(): Promise<InternalCall> {
    return this.request<InternalCall>("/api/calls/active");
  }

  acceptCall(callId: number): Promise<InternalCall> {
    return this.request<InternalCall>(`/api/calls/${callId}/accept`, { method: "POST" });
  }

  declineCall(callId: number): Promise<InternalCall> {
    return this.request<InternalCall>(`/api/calls/${callId}/decline`, { method: "POST" });
  }

  hangupCall(callId: number): Promise<InternalCall> {
    return this.request<InternalCall>(`/api/calls/${callId}/hangup`, { method: "POST" });
  }

  /** Claim exclusive media ownership for this browser tab (one tab per operator). */
  claimCallMedia(callId: number, sessionId: string): Promise<{ granted: boolean; call_id: number; session_id: string }> {
    return this.request<{ granted: boolean; call_id: number; session_id: string }>(`/api/calls/${callId}/media`, {
      method: "POST",
      body: { session_id: sessionId },
    });
  }

  /** Relay one WebRTC signalling message (offer / answer / ICE / media / bye). */
  signalCall(
    callId: number,
    kind: "offer" | "answer" | "ice" | "media" | "bye",
    payload: Record<string, unknown> = {},
    toOperatorId?: number | null,
  ): Promise<{ ok: boolean; delivered?: number }> {
    return this.request<{ ok: boolean; delivered?: number }>(`/api/calls/${callId}/signal`, {
      method: "POST",
      body: {
        kind,
        payload,
        ...(toOperatorId != null ? { to_operator_id: toOperatorId } : {}),
      },
    });
  }

  /**
   * A1 consumer (contract v2 §4 A1) — the conversation↔chat mapping.
   *
   * The shell publishes the open Chatwoot conversation id on our iframe
   * (`data-cw-active-chat`), but `selectChat` needs a CRM `chat_id`. This
   * endpoint already carries both (`chatwoot_conversation_id` is resolved
   * server-side from `chatwoot_bindings`), so NO new endpoint is introduced and
   * the backend is untouched.
   *
   * Read-only, and the same call the shell already makes: the server caches it
   * for ~20 s, so the SPA following the operator costs no extra backend work.
   */
  chatwootSync(): Promise<ChatwootSyncResponse> {
    return this.request<ChatwootSyncResponse>("/api/crm/chatwoot-sync", { timeoutMs: 8000 });
  }

  listMessages(chatId: number, limit = 100, beforeId?: number): Promise<MessageListResponse> {
    const query = new URLSearchParams({ limit: String(limit) });
    if (beforeId !== undefined) query.set("before_id", String(beforeId));
    return this.request<MessageListResponse>(`/api/chats/${chatId}/messages?${query.toString()}`);
  }

  markRead(chatId: number): Promise<{ ok: boolean; unread_count: number; claimed?: boolean }> {
    return this.request<{ ok: boolean; unread_count: number; claimed?: boolean }>(`/api/chats/${chatId}/read`, {
      method: "POST",
    });
  }

  assignChat(chatId: number, operatorId: number | null): Promise<ChatListItem> {
    return this.request<ChatListItem>(`/api/chats/${chatId}/assign`, {
      method: "POST",
      body: { operator_id: operatorId },
    });
  }

  /** Classify a TELEGRAM chat as MERCHANT / PROVIDER / unclassified (any operator). */
  setChatPartyType(
    chatId: number,
    partyType: "MERCHANT" | "PROVIDER" | null,
  ): Promise<ChatListItem> {
    return this.request<ChatListItem>(`/api/chats/${chatId}/party-type`, {
      method: "PATCH",
      body: { party_type: partyType },
    });
  }

  /**
   * Smart SLA v2 Rule 4 — the «✓ Отвечено» button: resolve every PENDING SLA
   * incident of the chat without a response time (a manual acknowledge).
   */
  dismissSla(chatId: number): Promise<{ ok: boolean; chat_id: number; resolved_count: number }> {
    return this.request<{ ok: boolean; chat_id: number; resolved_count: number }>(
      `/api/chats/${chatId}/sla/dismiss`,
      { method: "POST" },
    );
  }

  /* CR-12 — internal per-chat comments (operators only). */
  listChatNotes(chatId: number): Promise<ChatNote[]> {
    return this.request<{ items: ChatNote[] }>(`/api/chats/${chatId}/notes`).then((r) => r.items ?? []);
  }

  createChatNote(chatId: number, text: string): Promise<ChatNote> {
    return this.request<ChatNote>(`/api/chats/${chatId}/notes`, {
      method: "POST",
      body: { text },
    });
  }

  deleteChatNote(chatId: number, noteId: number): Promise<void> {
    return this.request<{ ok: boolean }>(`/api/chats/${chatId}/notes/${noteId}`, {
      method: "DELETE",
    }).then(() => undefined);
  }

  sendTyping(chatId: number, action: "start" | "stop"): Promise<{ ok: boolean; locked_by: string | null }> {
    return this.request<{ ok: boolean; locked_by: string | null }>(`/api/chats/${chatId}/typing`, {
      method: "POST",
      body: { action },
      timeoutMs: 8000,
    });
  }

  /**
   * AT-MENTION-WAVE segment 2.1 — the bots present in a group chat.
   *
   * `GET /api/chats/{chat_id}/bots` answers `{"chat_id", "bots": [...]}` with a
   * server-pre-sorted roster (recency, then count) and a `mention` string the
   * composer can insert verbatim. A chat with no bot traffic is a **200 with an
   * empty `bots` array** (not a 404); the only 404 is an unknown `chat_id`.
   */
  getChatBots(chatId: number): Promise<ChatBot[]> {
    return this.request<ChatBotsResponse>(`/api/chats/${chatId}/bots`).then((response) => {
      return Array.isArray(response?.bots) ? response.bots : [];
    });
  }

  /* --------------------------------------------------------- messages */
  sendMessage(chatId: number, payload: SendMessageRequest): Promise<Message> {
    return this.request<Message>(`/api/chats/${chatId}/messages`, {
      method: "POST",
      body: payload,
      timeoutMs: 15_000,
    });
  }

  /* ------------------------------------------------------ tx lookups */
  lookupTx(txId: string, panel?: TxAdminPanel | null): Promise<TxLookupResponse> {
    return this.request<TxLookupResponse>("/api/tx/lookup", {
      method: "POST",
      body: panel ? { tx_id: txId, panel } : { tx_id: txId },
      timeoutMs: 15_000,
    });
  }

  /* ----------------------------------------------------------- system */
  health(): Promise<{ status: string; db: boolean; redis: boolean }> {
    return this.request<{ status: string; db: boolean; redis: boolean }>("/health", { anonymous: true });
  }

  systemInfo(): Promise<SystemInfo> {
    return this.request<SystemInfo>("/api/system/info");
  }

  /* ------------------------------------------------- CONTRACTS_V2 — media */

  getAttachments(messageId: number): Promise<{ items: Attachment[] }> {
    return this.request<{ items: Attachment[] }>(`/api/messages/${messageId}/attachments`);
  }

  /**
   * Uploads files to `chatId` as multipart/form-data.
   *
   * The Content-Type header is deliberately left unset so the browser appends its own
   * multipart boundary; setting it manually corrupts the request body.
   *
   * B-7 — the request carries a generous but *bounded* timeout (every other call
   * goes through `request()`, which defaults to 20 s): a stalled upload used to
   * keep `sending: true` — disabling the composer — until the browser's own
   * multi-minute TCP timeout.
   *
   * B-3 — `clientNonce` makes the upload idempotent: a client retry after a lost
   * response replays the original message instead of re-uploading and
   * re-sending every file to the merchant a second time (the text path has had
   * this since §3.4).
   */
  async uploadAttachment(
    chatId: number,
    files: File[],
    text?: string,
    replyToId?: number | null,
    clientNonce?: string,
    replyQuote?: string | null,
  ): Promise<Message[]> {
    if (files.length === 0) throw new ApiError(400, "Не выбран ни один файл");

    const form = new FormData();
    for (const file of files) form.append("files", file, file.name);
    if (text && text.trim().length > 0) form.append("text", text);
    if (replyToId != null) form.append("reply_to_id", String(replyToId));
    if (replyQuote && replyQuote.trim().length > 0) form.append("reply_quote", replyQuote.trim().slice(0, 512));
    if (clientNonce) form.append("client_nonce", clientNonce);

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/chats/${chatId}/attachments`, {
        method: "POST",
        headers: this.authHeaders(),
        body: form,
        mode: "cors",
        credentials: "include",
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new ApiError(408, "Загрузка не завершилась вовремя — сервер не ответил.");
      }
      throw new ApiError(0, "Нет связи с сервером. Запущен ли uvicorn на :8000?");
    } finally {
      window.clearTimeout(timer);
    }

    const rawText = await response.text();
    const data: unknown = rawText ? safeJsonParse(rawText) : null;
    if (!response.ok) {
      throw new ApiError(response.status, extractDetail(data) ?? `HTTP ${response.status}`, data);
    }

    // The endpoint returns a single MessageOut today; accept an `{items: []}` shape too
    // so a future multi-file response needs no client change.
    if (data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items)) {
      return (data as { items: Message[] }).items;
    }
    return [data as Message];
  }

  /**
   * Absolute media URL **without** embedding the JWT.
   *
   * Audit fix: long-lived session tokens must not appear in `?token=` (history,
   * proxy logs, screen captures). Same-origin media is loaded via
   * {@link fetchMediaBlob} with an `Authorization` header; the backend still
   * accepts `?token=` as a legacy fallback but the SPA no longer emits it.
   *
   * Third-party absolute URLs (CDN / provider hotlinks) are returned verbatim —
   * never receive our bearer.
   */
  mediaUrl(url: string): string {
    if (!url) return url;
    const isRelative = /^https?:\/\//i.test(url) === false;
    if (isRelative) {
      return `${this.baseUrl}${url.startsWith("/") ? url : `/${url}`}`;
    }
    return url;
  }

  /** True when `url` targets our API base (needs the bearer header). */
  isApiMediaUrl(url: string): boolean {
    if (!url) return false;
    if (url.startsWith("blob:") || url.startsWith("data:")) return false;
    const absolute = this.mediaUrl(url);
    return absolute.startsWith(this.baseUrl);
  }

  /**
   * Same absolute URL plus `download=1` (no JWT in the query string).
   * Prefer {@link fetchMediaBlob} + a local object-URL for the actual download.
   */
  mediaDownloadUrl(url: string): string {
    const absolute = this.mediaUrl(url);
    if (!absolute) return absolute;
    const separator = absolute.includes("?") ? "&" : "?";
    return `${absolute}${separator}download=1`;
  }

  /**
   * Fetch a media body with `Authorization: Bearer` (never `?token=`).
   * Third-party / blob / data URLs are fetched without credentials.
   */
  async fetchMediaBlob(url: string, options?: { download?: boolean }): Promise<Blob> {
    if (!url) throw new ApiError(400, "Пустой URL вложения");
    if (url.startsWith("blob:") || url.startsWith("data:")) {
      const response = await fetch(url);
      if (!response.ok) throw new ApiError(response.status, `HTTP ${response.status}`);
      return response.blob();
    }

    const absolute = options?.download ? this.mediaDownloadUrl(url) : this.mediaUrl(url);
    const headers =
      this.isApiMediaUrl(url) ? this.authHeaders() : ({} as Record<string, string>);

    let response: Response;
    try {
      response = await fetch(absolute, {
        method: "GET",
        headers,
        mode: "cors",
        credentials: this.isApiMediaUrl(url) ? "include" : "omit",
      });
    } catch {
      throw new ApiError(0, "Нет связи с сервером при загрузке вложения.");
    }

    if (!response.ok) {
      throw new ApiError(response.status, `HTTP ${response.status}`);
    }
    return response.blob();
  }

  /**
   * Pull an external PDF through the CRM proxy and return a typed blob for
   * Chrome's iframe PDF viewer (`blob:` is same-origin and not XFO-blocked).
   */
  async fetchExternalPdfBlob(pdfUrl: string): Promise<Blob> {
    const trimmed = pdfUrl.trim();
    if (!trimmed) throw new ApiError(400, "Пустой URL PDF");
    const path = `/api/media/link-preview/pdf?url=${encodeURIComponent(trimmed)}`;
    const blob = await this.fetchMediaBlob(path);
    if (blob.type && !/pdf/i.test(blob.type) && blob.type !== "application/octet-stream") {
      // Some stacks omit mime; still accept empty type when the proxy succeeded.
      if (blob.type) throw new ApiError(400, "Ответ не является PDF");
    }
    return blob.type ? blob : new Blob([blob], { type: "application/pdf" });
  }

  /* --------------------------------------------- CONTRACTS_V2 — reactions */

  getReactions(messageId: number): Promise<{ items: ReactionSummary[] }> {
    return this.request<{ items: ReactionSummary[] }>(`/api/messages/${messageId}/reactions`);
  }

  putReaction(messageId: number, emoji: string): Promise<{ items: ReactionSummary[] }> {
    return this.request<{ items: ReactionSummary[] }>(`/api/messages/${messageId}/reaction`, {
      method: "PUT",
      body: { emoji },
    });
  }

  deleteReaction(messageId: number): Promise<{ items: ReactionSummary[] }> {
    return this.request<{ items: ReactionSummary[] }>(`/api/messages/${messageId}/reaction`, {
      method: "DELETE",
    });
  }

  /* ------------------------------------- CONTRACTS_V3 — edits / forwarding */

  /**
   * `PATCH /api/messages/{id}` — edit an existing message (CONTRACTS_V3 §2.3).
   *
   * The backend also queues the Telegram-side `edit_message` call, so the
   * response reports whether it succeeded (`edited_in_telegram`) while the CRM
   * text is already stored. `409` is returned for a message deleted in
   * Telegram (invariant §5.5), `403` when the operator may not edit it.
   */
  editMessage(messageId: number, text: string): Promise<EditMessageResponse> {
    return this.request<EditMessageResponse>(`/api/messages/${messageId}`, {
      method: "PATCH",
      body: { text },
      timeoutMs: 15_000,
    });
  }

  /** `GET /api/messages/{id}/edits` — append-only Telegram edit history (§2.3). */
  getMessageEdits(messageId: number): Promise<{ items: MessageEdit[] }> {
    return this.request<{ items: MessageEdit[] }>(`/api/messages/${messageId}/edits`);
  }

  /**
   * `POST /api/messages/{id}/forward` — copy a message into another chat (§1.2).
   *
   * The backend never calls Telegram's `forward_messages`: the text and media are
   * re-sent as our own message, so `forwarded_from` stays `NULL` in the target
   * chat (invariant §5.1). `comment`, when given, is prepended above the copy.
   */
  forwardMessage(messageId: number, targetChatId: number, comment?: string): Promise<Message> {
    const trimmed = comment?.trim() ?? "";
    return this.request<Message>(`/api/messages/${messageId}/forward`, {
      method: "POST",
      body: trimmed ? { target_chat_id: targetChatId, comment: trimmed } : { target_chat_id: targetChatId },
      timeoutMs: 30_000,
    });
  }

  /* ------------------------------------------- CONTRACTS_V5 §6 — search */

  /**
   * `GET /api/search` — case-insensitive *substring* search across every chat
   * (CONTRACTS_V5 §6.2, invariant §8.8: `pg_trgm`, not `tsvector`).
   *
   * `q` is always percent-encoded (it may contain `#`, `&`, `+`, spaces or
   * Cyrillic), and non-actionable parameters are omitted so the URL stays a
   * clean cache key. `signal` lets the caller abandon a superseded keystroke.
   */
  searchMessages(params: {
    q: string;
    chat_id?: number;
    sender?: SearchSenderFilter;
    limit?: number;
    offset?: number;
    signal?: AbortSignal;
  }): Promise<SearchResponse> {
    const query = new URLSearchParams({ q: params.q });
    if (params.chat_id !== undefined) query.set("chat_id", String(params.chat_id));
    if (params.sender !== undefined && params.sender !== "all") query.set("sender", params.sender);
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.offset !== undefined) query.set("offset", String(params.offset));
    return this.request<SearchResponse>(`/api/search?${query.toString()}`, { signal: params.signal });
  }

  /**
   * Ecosystem E4a — `GET /api/crm/web-search?q=<term>`: the read-only
   * entity-level web-conversation feed for the Ctrl+K «Веб» segment (title /
   * contact-name match, cap 25, backend degrades to `[]` — never a 5xx).
   *
   * `q` goes through `URLSearchParams` (percent-encoding, same contract as
   * `searchMessages`); the 5 s budget matches the backend's CW call budget and
   * is independent of the SPA's debounce (250 ms). A short term must never be
   * sent (the backend answers `[]` anyway — the client skips the round-trip).
   */
  webSearch(params: { q: string; signal?: AbortSignal }): Promise<WebSearchResponse> {
    const query = new URLSearchParams({ q: params.q });
    return this.request<WebSearchResponse>(`/api/crm/web-search?${query.toString()}`, {
      signal: params.signal,
      timeoutMs: 5_000,
    });
  }

  /* ---------------------------------------- CONTRACTS_V5 §1 — deletion */

  /**
   * `DELETE /api/messages/{id}` — soft-delete a message from the CRM (§1.3).
   *
   * The row is **never** removed from `group_messages` (invariant §8.1); it is
   * flagged `is_deleted_in_tg = true` with `deleted_at` / `deleted_source = 'CRM'`
   * and the response carries the full updated `MessageOut`, so the caller can
   * repaint the bubble without re-fetching the timeline.
   *
   * Error contract (§1.3): `404` unknown message, `409` already deleted,
   * `403` operator lacks `can_delete_messages`. A Telegram mirror failure is
   * reported in `telegram.delivered` / `telegram.error` and is **not** an HTTP
   * error — the CRM state is committed regardless (invariant §8.3).
   *
   * The timeout is generous: the handler publishes `tg_delete_out` and waits for
   * the worker ACK path before answering.
   */
  deleteMessage(messageId: number): Promise<DeletedMessageOut> {
    return this.request<DeletedMessageOut>(`/api/messages/${messageId}`, {
      method: "DELETE",
      timeoutMs: 30_000,
    });
  }

  /* ------------------------------------ CONTRACTS_V5 §5 — quick replies */

  /**
   * `GET /api/quick-replies` — canned replies, sorted server-side (§5.2).
   *
   * Only active replies are returned unless `all` is set, which additionally
   * lists the inactive ones and is therefore administrator-only on the backend.
   */
  listQuickReplies(all = false): Promise<QuickReplyListResponse> {
    const query = all ? "?all=true" : "";
    return this.request<QuickReplyListResponse>(`/api/quick-replies${query}`);
  }

  /** `POST /api/quick-replies` — create a reply; `201 QuickReplyOut` (§5.2). */
  createQuickReply(payload: QuickReplyCreatePayload): Promise<QuickReply> {
    return this.request<QuickReply>("/api/quick-replies", {
      method: "POST",
      body: payload,
      timeoutMs: 15_000,
    });
  }

  /**
   * `PATCH /api/quick-replies/{id}` — partial update (§5.2).
   *
   * The backend refuses an empty patch with `422`, so callers must send at least
   * one field; `409` means the new `shortcut` collides with another row.
   */
  updateQuickReply(id: number, payload: QuickReplyUpdatePayload): Promise<QuickReply> {
    return this.request<QuickReply>(`/api/quick-replies/${id}`, {
      method: "PATCH",
      body: payload,
      timeoutMs: 15_000,
    });
  }

  /**
   * `DELETE /api/quick-replies/{id}` — hard delete, answering `204 No Content`.
   *
   * `request<T>` already tolerates an empty body (it parses `""` as `null`), so
   * the void result is correct rather than a parsing hazard.
   */
  deleteQuickReply(id: number): Promise<void> {
    return this.request<void>(`/api/quick-replies/${id}`, {
      method: "DELETE",
      timeoutMs: 15_000,
    });
  }

  /* ---------------------------------------------- SG-7c — reports (§reports) */

  /**
   * `GET /api/reports/summary` — KPI dashboard payload for the «Отчёты» page.
   *
   * `days` is one of 1 | 7 | 30 (the backend answers `422` otherwise) and
   * `operator_id`, when given, narrows every aggregate to that operator. The
   * bearer header is attached by `request()`, exactly like the other CRM calls.
   */
  reportsSummary(days: ReportRangeDays, operatorId?: number): Promise<ReportsSummary> {
    const query = new URLSearchParams({ days: String(days) });
    if (operatorId !== undefined) query.set("operator_id", String(operatorId));
    return this.request<ReportsSummary>(`/api/reports/summary?${query.toString()}`, {
      timeoutMs: 30_000,
    });
  }

  /**
   * `GET /api/reports/export` — CSV download as a `Blob` (ADMIN/SUPERVISOR only).
   *
   * Deliberately does **not** go through `request()`: that helper parses the body
   * as text/JSON, which would corrupt the binary payload and swallow the
   * `Content-Type`/`Content-Disposition` headers the caller needs. Auth and the
   * error contract (`403` for an OPERATOR, `401` for an expired token) are kept
   * identical, so `ApiError.isAuthError` still drives the session redirect.
   */
  /** `POST /api/translate` — MyMemory proxy for the composer draft translator. */
  translateDraft(payload: {
    text: string;
    targetLang: TranslateTargetLang;
    sourceLang?: string;
  }): Promise<TranslateResponse> {
    return this.request<TranslateResponse>("/api/translate", {
      method: "POST",
      body: {
        text: payload.text,
        target_lang: payload.targetLang,
        ...(payload.sourceLang ? { source_lang: payload.sourceLang } : {}),
      },
      timeoutMs: 12_000,
    });
  }

  async reportsExportCsv(days: ReportRangeDays, operatorId?: number): Promise<Blob> {
    const query = new URLSearchParams({ days: String(days) });
    if (operatorId !== undefined) query.set("operator_id", String(operatorId));

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 60_000);

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/reports/export?${query.toString()}`, {
        method: "GET",
        headers: this.authHeaders({ Accept: "text/csv" }),
        signal: controller.signal,
        mode: "cors",
        credentials: "include",
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new ApiError(408, "Экспорт не завершился вовремя — сервер не ответил.");
      }
      throw new ApiError(0, "Нет связи с сервером. Запущен ли uvicorn на :8000?");
    } finally {
      window.clearTimeout(timer);
    }

    if (!response.ok) {
      // Error bodies are JSON even though the success body is CSV.
      const raw = await response.text();
      const data: unknown = raw ? safeJsonParse(raw) : null;
      if (response.status === 403) {
        throw new ApiError(403, extractDetail(data) ?? "Недостаточно прав для экспорта отчёта.");
      }
      throw new ApiError(response.status, extractDetail(data) ?? `HTTP ${response.status}`, data);
    }

    return response.blob();
  }
}

/** Unverified JWT payload read — used only to echo our own ``cw_uid`` claim. */
function jwtClaimString(jwt: string, claim: string): string {
  try {
    const parts = jwt.split(".");
    if (parts.length < 2) return "";
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
    const json = JSON.parse(atob(padded + pad)) as Record<string, unknown>;
    const value = json[claim];
    return typeof value === "string" ? value.trim().toLowerCase() : "";
  } catch {
    return "";
  }
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Strip HTML / truncate so secondary API errors never render raw markup (audit M8). */
function sanitizeClientDetail(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower.includes("<html") || lower.includes("<!doctype") || lower.includes("<body")) {
    return "Server returned an HTML error page";
  }
  if (trimmed.length > 240) return `${trimmed.slice(0, 240)}…`;
  return trimmed;
}

function extractDetail(data: unknown): string | null {
  if (typeof data === "string") return sanitizeClientDetail(data);
  if (data && typeof data === "object" && "detail" in data) {
    const detail = (data as { detail: unknown }).detail;
    if (typeof detail === "string") return sanitizeClientDetail(detail);
    if (Array.isArray(detail)) {
      const first = detail[0] as { msg?: string } | undefined;
      return sanitizeClientDetail(first?.msg ?? "Validation error");
    }
  }
  return null;
}

/** Shared singleton used by the Zustand store. */
export const api = new ApiClient();
