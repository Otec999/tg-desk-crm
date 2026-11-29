import {
  ArrowDown,
  ArrowUp,
  Check,
  Flame,
  Hash,
  MessageSquare,
  Phone,
  RefreshCw,
  Search,
  Trash2,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { t, useLocale } from "../i18n";
import { avatarColor, formatClock, initials, parseDate, secondsUntil } from "../lib/format";
import { displayPagoChatTitle, isPagoPayoutsDesk } from "../lib/pagoAmigo";
import { collectReplyChain, indexRepliesByParent, replyCountLabel, REPLY_CHAIN_NODE_CAP } from "../lib/replyChain";
import type { Attachment, ChatNote, Message, PartyType } from "../lib/types";
import {
  selectSelectedChat,
  selectSelectedMessages,
  useCRMStore,
} from "../store/useCRMStore";
import { ImageLightbox } from "./ImageLightbox";
import { InternalNoteBubble } from "./InternalNoteBubble";
import { MessageBubble, TypingLockBanner } from "./MessageBubble";
import { MessageInput } from "./MessageInput";
import { SlaBadge } from "./SlaBadge";
import { ForwardDialog } from "./ForwardDialog";
import { ReplyChainSheet } from "./ReplyChainSheet";

/** CONTRACTS_V2 §3.1 — full-screen viewer target (one message's attachments + cursor). */
interface LightboxState {
  attachments: Attachment[];
  index: number;
}

/**
 * Per-chat scroll memory — where the operator left the timeline.
 *
 * `bottom` → re-open pins to the newest message (default messenger behaviour).
 * `anchor` → re-open restores the same message + pixel offset, so switching
 * away (e.g. to forward a «Успех») and back does not fling the pane down.
 */
type ScrollMemory =
  | { kind: "bottom" }
  | { kind: "anchor"; messageId: number; offsetFromTop: number };

const SCROLL_BOTTOM_EPS_PX = 80;

/** Snapshot the timeline position into a restore token. */
function captureScrollMemory(container: HTMLElement): ScrollMemory {
  const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
  if (distance < SCROLL_BOTTOM_EPS_PX) return { kind: "bottom" };

  const containerTop = container.getBoundingClientRect().top;
  const nodes = container.querySelectorAll<HTMLElement>('[id^="msg-"]');
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    /* First bubble whose bottom edge is still below the viewport top. */
    if (rect.bottom > containerTop + 8) {
      const messageId = Number(node.id.slice(4));
      if (Number.isFinite(messageId) && messageId !== 0) {
        return {
          kind: "anchor",
          messageId,
          offsetFromTop: rect.top - containerTop,
        };
      }
    }
  }
  return { kind: "bottom" };
}

/** Apply a previously captured anchor without touching outer scroll parents. */
function restoreScrollMemory(container: HTMLElement, memory: Extract<ScrollMemory, { kind: "anchor" }>): boolean {
  const element = document.getElementById(`msg-${memory.messageId}`);
  if (!element) return false;
  const containerRect = container.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();
  container.scrollTop += elementRect.top - containerRect.top - memory.offsetFromTop;
  return true;
}

/**
 * Human-readable SLA countdown for the reply-queue strip (SLA-0 bugfix).
 *
 * `45 s` under a minute, `4 мин 12 с` above; a NEGATIVE input (overdue)
 * formats its absolute value the same way, so the strip reads
 * «просрочка 2 мин 25 с» instead of the old `Math.max(0, …)` clamp that
 * rendered every overdue clock as «просрочка 0 с».
 */
export function formatSlaHuman(seconds: number): string {
  const absolute = Math.abs(Math.round(seconds));
  if (absolute < 60) return `${absolute} с`;
  return `${Math.floor(absolute / 60)} мин ${absolute % 60} с`;
}

const EMPTY_CHAT_NOTES: ChatNote[] = [];

export function ChatWindow(): JSX.Element {
  const { t, locale } = useLocale();
  const chat = useCRMStore(selectSelectedChat);
  const messages = useCRMStore(selectSelectedMessages);
  const selectedChatId = useCRMStore((state) => state.selectedChatId);
  const notes = useCRMStore(
    (state) =>
      selectedChatId === null
        ? EMPTY_CHAT_NOTES
        : (state.notesByChat[selectedChatId] ?? EMPTY_CHAT_NOTES),
  );
  const operator = useCRMStore((state) => state.operator);
  const chatViewersByChat = useCRMStore((state) => state.chatViewersByChat);
  const loadingMessages = useCRMStore((state) => state.loadingMessages);
  const messagesHasMoreByChat = useCRMStore((state) => state.messagesHasMoreByChat);
  const replyTargetId = useCRMStore((state) => state.replyTargetId);
  const setReplyTarget = useCRMStore((state) => state.setReplyTarget);
  const jumpToMessage = useCRMStore((state) => state.jumpToMessage);
  const clearHighlight = useCRMStore((state) => state.clearHighlight);
  const highlightMessageId = useCRMStore((state) => state.highlightMessageId);
  const highlightTick = useCRMStore((state) => state.highlightTick);
  const typingLocks = useCRMStore((state) => state.typingLocks);
  const loadMessages = useCRMStore((state) => state.loadMessages);
  const startCall = useCRMStore((state) => state.startCall);
  const putReaction = useCRMStore((state) => state.putReaction);
  const removeReaction = useCRMStore((state) => state.removeReaction);
  /* SMART-CLAIM — «Взять себе» / «Снять с себя» in the chat header. */
  const assignChat = useCRMStore((state) => state.assignChat);
  const setChatPartyType = useCRMStore((state) => state.setChatPartyType);
  /* Smart SLA v2 Rule 4 — «✓ Отвечено» on the SLA strip. */
  const dismissSla = useCRMStore((state) => state.dismissSla);
  /* CONTRACTS_V3 §3.1 — edit / forward intents and the forward dialog state. */
  const startEditing = useCRMStore((state) => state.startEditing);
  const openForwardDialog = useCRMStore((state) => state.openForwardDialog);
  const forwardSource = useCRMStore((state) => state.forwardSource);
  const forwardSubmitting = useCRMStore((state) => state.forwardSubmitting);
  const forwardError = useCRMStore((state) => state.forwardError);
  const closeForwardDialog = useCRMStore((state) => state.closeForwardDialog);
  const forwardMessage = useCRMStore((state) => state.forwardMessage);
  /* The dialog offers every chat, not just the filtered visible ones. */
  const chats = useCRMStore((state) => state.chats);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [showJumpButton, setShowJumpButton] = useState(false);
  const [showTopButton, setShowTopButton] = useState(false);
  /* SCROLL-FIX — messenger-grade scroll model:
   *
   *  - `atBottomRef` is the ground truth for "the operator is reading the newest
   *    messages" (within 80 px). A ref, never state: the follow-new-message
   *    decision must read the value the *current* scroll position left, not the
   *    one React last re-rendered with.
   *  - `initializedForRef` keeps the chat_open pin to ONCE per chat: the first
   *    time a page of this chat mounts, we jump to the bottom; after that the
   *    view never moves unless the operator is at the bottom, sends a message,
   *    or presses a button.
   *  - `newSinceScroll` counts messages that arrived while the operator was
   *    scrolled up, shown as a "новые сообщения" pill on the ↓ button.
   *  - `anchorRef` freezes the scroll position while an older-history page is
   *    prepended (load-more on top), so fetching history never jumps the view.
   *  - `scrollMemoryRef` remembers where each chat was left; on re-open we
   *    restore that anchor instead of always pinning to the newest message.
   */
  const atBottomRef = useRef(true);
  const initializedForRef = useRef<number | null>(null);
  const prevMessageCountRef = useRef<number>(0);
  const [newSinceScroll, setNewSinceScroll] = useState(0);
  const anchorRef = useRef<{ height: number; top: number; firstId: number | null; pending: boolean }>({
    height: 0,
    top: 0,
    firstId: null,
    pending: false,
  });
  const scrollMemoryRef = useRef<Map<number, ScrollMemory>>(new Map());
  const lastMessageIdRef = useRef<number | null>(null);
  const lastNoteIdRef = useRef<number | null>(null);
  /** Chat id whose DOM is still reflected by `scrollRef` (updated during render). */
  const displayedChatIdRef = useRef<number | null>(null);
  /** Restore token armed for the chat we just switched into (null → pin bottom). */
  const pendingRestoreRef = useRef<ScrollMemory | null>(null);
  /* CONTRACTS_V2 §3.1 — lightbox lives here so it floats above the timeline. */
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);

  /* Capture the leaving chat's scroll BEFORE React commits the new timeline
     into `scrollRef` (during render the DOM still belongs to the previous chat). */
  const currentChatId = chat?.id ?? null;
  if (displayedChatIdRef.current !== currentChatId) {
    const leavingId = displayedChatIdRef.current;
    if (leavingId !== null && scrollRef.current) {
      scrollMemoryRef.current.set(leavingId, captureScrollMemory(scrollRef.current));
    }
    displayedChatIdRef.current = currentChatId;
    pendingRestoreRef.current =
      currentChatId !== null ? (scrollMemoryRef.current.get(currentChatId) ?? null) : null;
    /* Re-arm the open-pin / restore effect on every chat switch (including
       A → null → A). Leaving `initializedForRef` on the previous id would
       skip restore when returning to a chat whose id still matched. */
    initializedForRef.current = null;
  }

  /* The lightbox is scoped to the chat it was opened from: switching chats must
     not leave a viewer open over a different conversation's media. */
  useEffect(() => {
    setLightbox(null);
  }, [chat?.id]);

  /* Messages + internal notes, chronological — private notes render as bubbles
     in the same timeline (Chatwoot private-note UX). */
  const timelineItems = useMemo(
    () => mergeTimeline(messages, notes),
    [messages, notes],
  );

  const messagesById = useMemo(() => {
    const map = new Map<number, Message>();
    for (const message of messages) map.set(message.id, message);
    return map;
  }, [messages]);

  const messagesByTgId = useMemo(() => {
    const map = new Map<number, Message>();
    for (const message of messages) {
      if (message.tg_msg_id !== null) map.set(message.tg_msg_id, message);
    }
    return map;
  }, [messages]);

  /* Sprint 30.10 §4c — local reply chains. Root -> direct replies, built from the
     already-loaded page (`reply_to_id`), so expanding a thread costs no request. */
  const repliesByParent = useMemo(() => indexRepliesByParent(messages), [messages]);
  /* «Обсуждение» — Telegram-style цепочка одним списком. Хранит id корня;
     сам лист открывается при рендере (под Fluent API `onOpenDiscussion`). */
  const [discussionRootId, setDiscussionRootId] = useState<number | null>(null);

  /* Per-chat split state: switching chats must drop the sheet. */
  useEffect(() => {
    setDiscussionRootId(null);
  }, [chat?.id]);

  const openDiscussion = useCallback((rootId: number): void => setDiscussionRootId(rootId), []);
  const closeDiscussion = useCallback((): void => setDiscussionRootId(null), []);

  const resolveQuoted = useCallback(
    (message: Message): Message | null => {
      if (message.reply_to_id !== null) {
        const byId = messagesById.get(message.reply_to_id);
        if (byId) return byId;
      }
      if (message.reply_to_tg_msg_id !== null) {
        return messagesByTgId.get(message.reply_to_tg_msg_id) ?? null;
      }
      return null;
    },
    [messagesById, messagesByTgId],
  );

  /* ------------------------------------------------------------ scrolling */

  /**
   * Scroll the timeline to its newest message.
   *
   * SCROLL-FIX (scroll-stuck): the old `bottomRef.scrollIntoView` is unreliable
   * inside the absolutely positioned `scrollRef` container (the CRM iframe
   * page, focus hops, sub-pixel rounding), so the pin now drives `scrollRef`
   * directly: a synchronous `scrollTop` assignment for instant jumps, a
   * `scrollTo({behavior: "smooth"})` for the follow, and a rAF duplicate for
   * the instant path because images/media grow the content after this frame.
   */
  const scrollToBottom = useCallback((smooth = false) => {
    const element = scrollRef.current;
    if (!element) return;
    if (smooth && typeof element.scrollTo === "function") {
      element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
      return;
    }
    element.scrollTop = element.scrollHeight;
    window.requestAnimationFrame(() => {
      const current = scrollRef.current;
      if (current) current.scrollTop = current.scrollHeight;
    });
  }, []);

  /** Scroll back to the oldest message currently loaded. */
  const scrollToTop = useCallback((smooth = false) => {
    const element = scrollRef.current;
    if (!element) return;
    if (smooth && typeof element.scrollTo === "function") {
      element.scrollTo({ top: 0, behavior: "smooth" });
    } else {
      element.scrollTop = 0;
    }
  }, []);

  const handleScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    /* SCROLL-FIX — the pin/follow decisions read this ref; the buttons are the
       only rendering consumer of the distances. */
    atBottomRef.current = distance < SCROLL_BOTTOM_EPS_PX;
    /* Keep per-chat memory fresh so a mid-scroll switch still restores. */
    if (chat) {
      scrollMemoryRef.current.set(chat.id, captureScrollMemory(element));
    }
    /* ↓ only when the operator has actually scrolled up (more than 200 px from
       the bottom); ↑ only when more than 200 px down from the very top. */
    setShowJumpButton(distance > 200);
    setShowTopButton(element.scrollTop > 200);
    /* Load the older page when the top edge is reached, freezing the anchor so
       the prepend below cannot fling the view. */
    if (element.scrollTop < 40 && chat) {
      const first = messages[0];
      /* SCROLL-FIX: the initial mount itself crosses ``scrollTop < 40`` before
         the open pin lands — arming the load-more at that moment prepended an
         older page whose anchor restore then flung the view up (the "stuck in
         the middle" symptom). Arm ONLY when this chat is past its open pin,
         the timeline is actually taller than the viewport (there IS older
         history worth fetching), no load is running, and the first row is a
         stored (positive-id) message. */
      if (
        first &&
        first.id > 0 &&
        !loadingMessages &&
        messagesHasMoreByChat[chat.id] !== false &&
        initializedForRef.current === chat.id &&
        element.scrollHeight > element.clientHeight + 100
      ) {
        anchorRef.current = {
          height: element.scrollHeight,
          top: element.scrollTop,
          firstId: first.id,
          pending: true,
        };
        void loadMessages(chat.id, first.id);
      }
    }
  }, [chat, loadMessages, loadingMessages, messages, messagesHasMoreByChat]);

  /* Re-measure whenever the timeline content changes: new messages, a media attachment
     finishing its load, or a bubble collapsing. Without this the buttons would stay in
     their previous visibility state after the content resized. */
  useEffect(() => {
    handleScroll();
  }, [handleScroll, messages.length]);

  /* SCROLL-FIX — track `loadingMessages` per chat so the pin can fire on the
     load's COMPLETION, not on the first non-empty render (which can happen
     while `loadMessages` is still in flight — the fresher rows then arrived
     after the pin and the view stayed stuck mid-timeline). */
  const chatLoadingRef = useRef<{ chatId: number | null; loading: boolean }>({
    chatId: null,
    loading: false,
  });

  /* Pin / restore ONCE per chat open — and again when the initial page of
     this chat finishes landing (`loadingMessages` true → false with no
     older-history anchor pending).
     SCROLL-FIX: the previous code latched `initializedForRef` on the FIRST
     non-empty render; a WS-seeded row rendered before the REST page answered,
     so the pin fired early, the rest of the history then landed above it and
     the scroll stayed frozen in the middle of the timeline.
     Search/quote jump: when a highlight is armed we MUST still mark the chat
     initialised (and leave `atBottomRef` false). Skipping the whole effect
     used to leave `initializedForRef` unset, so the next messages.length /
     loading flip after the flash expired re-ran the pin and yanked to bottom.
     Chat-switch restore: when `pendingRestoreRef` holds an anchor, land on
     that message instead of the newest row (Pago → Brazino → Pago). */
  useEffect(() => {
    if (!chat) return;
    if (messages.length === 0) return; // nothing to pin to yet
    if (anchorRef.current.pending) return; // an older-history load owns the scroll

    const previous = chatLoadingRef.current;
    chatLoadingRef.current = { chatId: chat.id, loading: loadingMessages };
    const justFinishedLoading =
      previous.chatId === chat.id && previous.loading && !loadingMessages;

    if (useCRMStore.getState().highlightMessageId !== null) {
      initializedForRef.current = chat.id;
      prevMessageCountRef.current = messages.length + notes.length;
      lastMessageIdRef.current = messages[messages.length - 1]?.id ?? null;
      lastNoteIdRef.current = notes[notes.length - 1]?.id ?? null;
      atBottomRef.current = false;
      pendingRestoreRef.current = null; // search/quote owns the scroll
      return;
    }

    if (initializedForRef.current === chat.id && !justFinishedLoading) {
      return; // already initialised this chat — the follow-new-message effect owns it
    }

    const restore = pendingRestoreRef.current;
    if (restore?.kind === "anchor") {
      const target = document.getElementById(`msg-${restore.messageId}`);
      if (target) {
        initializedForRef.current = chat.id;
        prevMessageCountRef.current = messages.length + notes.length;
        lastMessageIdRef.current = messages[messages.length - 1]?.id ?? null;
        lastNoteIdRef.current = notes[notes.length - 1]?.id ?? null;
        atBottomRef.current = false;
        pendingRestoreRef.current = null;
        const frame = window.requestAnimationFrame(() => {
          const container = scrollRef.current;
          if (!container) return;
          if (restoreScrollMemory(container, restore)) {
            atBottomRef.current = false;
            scrollMemoryRef.current.set(chat.id, restore);
          }
        });
        return () => window.cancelAnimationFrame(frame);
      }
      /* Anchor row not in the DOM yet — wait for the in-flight load; if the
         load already finished, fall through to the bottom pin. */
      if (loadingMessages) return;
    }

    initializedForRef.current = chat.id;
    prevMessageCountRef.current = messages.length + notes.length;
    lastMessageIdRef.current = messages[messages.length - 1]?.id ?? null;
    lastNoteIdRef.current = notes[notes.length - 1]?.id ?? null;
    atBottomRef.current = true;
    pendingRestoreRef.current = null;
    scrollMemoryRef.current.set(chat.id, { kind: "bottom" });
    const frame = window.requestAnimationFrame(() => {
      scrollToBottom(false);
      const current = scrollRef.current;
      if (current) current.scrollTop = current.scrollHeight;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [chat, loadingMessages, messages.length, notes.length, scrollToBottom]);

  /* Stay at the bottom while the timeline grows — but ONLY while the operator is
     actually there. Images and attachments decode after the first paint and grow
     the content; the old code re-pinned unconditionally (with a wheel handler
     that only released beyond 200 px). Now the ResizeObserver and media load
     events keep the view glued to the newest message exactly when `atBottomRef`
     says the operator is reading it, and do nothing when they scrolled up. */
  useEffect(() => {
    if (!chat) return;
    const sentinel = bottomRef.current;
    const content = sentinel?.parentElement ?? null;
    if (!content) return;

    const keepAtBottom = () => {
      /* Never fight a search/quote centre — media decode must not yank to bottom. */
      if (useCRMStore.getState().highlightMessageId !== null) return;
      if (atBottomRef.current) scrollToBottom(false);
    };
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(keepAtBottom) : null;
    if (observer) observer.observe(content);
    /* Attachment thumbnails decode after their DOM node exists; re-evaluate the
       pin on those events too (still gated by `atBottomRef`). */
    const onMediaSettled = () => keepAtBottom();
    content.addEventListener("load", onMediaSettled, true);
    content.addEventListener("loadedmetadata", onMediaSettled, true);
    content.addEventListener("error", onMediaSettled, true);
    return () => {
      observer?.disconnect();
      content.removeEventListener("load", onMediaSettled, true);
      content.removeEventListener("loadedmetadata", onMediaSettled, true);
      content.removeEventListener("error", onMediaSettled, true);
    };
  }, [chat?.id, scrollToBottom]);

  /* Freeze the scroll position while an older-history page is prepended.
     `handleScroll` captured the geometry at the moment load-more fired; once the
     older rows land (the first message id changes), restore the same visual
     position. A pure append never matches the captured first id, so normal
     growth is untouched. A layout effect — the restore must land before paint,
     otherwise the prepend visibly flings the view. */
  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !chat || !anchorRef.current.pending) return;
    const firstId = messages[0]?.id ?? null;
    if (firstId === null || firstId === anchorRef.current.firstId) return; // nothing prepended
    const { height, top } = anchorRef.current;
    anchorRef.current.pending = false;
    element.scrollTop = element.scrollHeight - height + top;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat, messages.length, messages[0]?.id]);

  /* Follow new messages — the ONLY auto-scroll after the chat-open pin:
     * the operator is at/near the bottom (within 80 px) → follow smoothly;
     * scrolled up → do NOT move; count the message on the ↓ button instead;
     * the operator's OWN message → always follow (they just hit Send).

     `is_outgoing` + authorship identifies "mine"; a colleague's reply handled
     remotely behaves like any other incoming row (respects the scroll position).
     The armed-highlight check is imperative: centring a quote/search hit never
     fights the follow. */
  const lastMessage = messages[messages.length - 1] ?? null;
  const lastNote = notes[notes.length - 1] ?? null;
  const timelineCount = messages.length + notes.length;
  useEffect(() => {
    if (!chat) return;
    if (initializedForRef.current !== chat.id) return; // not initialised yet — the open pin owns this
    const previous = prevMessageCountRef.current;
    prevMessageCountRef.current = timelineCount;
    const previousLastMessageId = lastMessageIdRef.current;
    const previousLastNoteId = lastNoteIdRef.current;
    lastMessageIdRef.current = lastMessage?.id ?? null;
    lastNoteIdRef.current = lastNote?.id ?? null;
    if (timelineCount <= previous) return; // deletions / replacements: no scroll action
    /* Older-history prepend grows the count but the newest row is unchanged —
       following or incrementing "new messages" would yank the operator away. */
    if (
      (lastMessage?.id ?? null) === previousLastMessageId &&
      (lastNote?.id ?? null) === previousLastNoteId
    ) {
      return;
    }
    if (useCRMStore.getState().highlightMessageId !== null) return;
    const isOwnMessage =
      lastMessage?.is_outgoing === true &&
      operator?.id != null &&
      lastMessage?.sender_operator_id != null &&
      Number(lastMessage.sender_operator_id) === Number(operator.id);
    const isOwnNote =
      lastNote !== null &&
      lastNote.operator_id !== null &&
      operator?.id != null &&
      Number(lastNote.operator_id) === Number(operator.id) &&
      (!lastMessage ||
        (lastNote.created_at ?? "") >= (lastMessage.created_at ?? ""));
    if (isOwnMessage || isOwnNote) {
      setNewSinceScroll(0);
      scrollToBottom(true);
      return;
    }
    if (atBottomRef.current) {
      setNewSinceScroll(0);
      scrollToBottom(true);
      return;
    }
    /* Scrolled up: keep the position, just count what the operator is missing. */
    setNewSinceScroll((count) => count + 1);
  }, [chat, timelineCount, lastMessage, lastNote, operator?.id, scrollToBottom]);

  /* Clearing the pill on chat switch is not enough: the counters belong to the
     chat, so a new chat must start from zero unread-since-scroll. */
  useEffect(() => {
    setNewSinceScroll(0);
  }, [chat?.id]);

  /* scroll to a highlighted (quoted / searched) message.
     Sprint 30.10: the target row may not be in the DOM yet when this runs —
     `loadContextAround` finishes after the chat switch — so poll for the node for up
     to ~4 s. Re-assert the centering as later media loads shift the layout, and
     clear via the store auto-clear (3200 ms ≥ the 3 s flash) with a fallback here.
     SCROLL-FIX: after a successful centre, persist the hit into scroll memory and
     keep `atBottomRef` false so ResizeObserver / follow-new cannot yank to bottom. */
  useEffect(() => {
    if (highlightMessageId === null) return;
    const id = `msg-${highlightMessageId}`;
    const pinnedMessageId = highlightMessageId;
    let attempt = 0;
    const timers: number[] = [];

    const center = (element: HTMLElement) => {
      /* Scroll ONLY the chat pane. `scrollIntoView` also moves window/iframe
         ancestors — that felt like "the page jumped to the bottom" after a
         search hit. Manual scrollTop keeps the outer shell still. */
      const container = scrollRef.current;
      if (container) {
        const containerRect = container.getBoundingClientRect();
        const elementRect = element.getBoundingClientRect();
        const delta =
          elementRect.top -
          containerRect.top -
          container.clientHeight / 2 +
          elementRect.height / 2;
        container.scrollTop += delta;
        /* Remember the hit so leaving and returning to this chat lands here. */
        if (currentChatId !== null) {
          const memory: ScrollMemory = {
            kind: "anchor",
            messageId: pinnedMessageId,
            offsetFromTop: container.clientHeight / 2 - elementRect.height / 2,
          };
          scrollMemoryRef.current.set(currentChatId, memory);
        }
      } else {
        element.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
      }
      /* SCROLL-FIX — centring a search/quote hit must opt OUT of the bottom pin:
         the hit is usually far from the newest message, and a later media-load
         resize would otherwise glue the view back to the bottom. A ref, not
         state: the follow decisions read `atBottomRef` synchronously. */
      atBottomRef.current = false;
      pendingRestoreRef.current = null;
    };

    const restartFlash = (element: HTMLElement) => {
      /* Sprint 30.10 wave 2: restart the 3s CSS flash on a re-jump to the *same*
         message (the tick changed, the class is already applied, so React alone
         will not re-trigger the animation). Removing it, forcing a reflow and
         re-adding it resets the keyframe timer. */
      if (!element.classList.contains("flash-target")) {
        element.classList.add("flash-target");
        return;
      }
      element.classList.remove("flash-target");
      void element.offsetWidth; // reflow: commit the removal so the animation restarts
      element.classList.add("flash-target");
    };

    const locate = () => {
      attempt += 1;
      const element = document.getElementById(id);
      if (element) {
        center(element);
        restartFlash(element);
        /* Re-center on layout shift (thumbnails/avatars settling). */
        timers.push(
          window.setTimeout(() => {
            if (document.getElementById(id) === element) center(element);
          }, 200),
          window.setTimeout(() => {
            if (document.getElementById(id) === element) center(element);
          }, 600),
          window.setTimeout(() => {
            if (document.getElementById(id) === element) center(element);
          }, 1400),
        );
        timers.push(window.setTimeout(clearHighlight, 3200));
      } else if (attempt < 40) {
        timers.push(window.setTimeout(locate, 100));
      } else {
        /* The row is outside the loaded window: drop the highlight, the store's
           openMessageInChat toast already told the operator. */
        clearHighlight();
      }
    };

    locate();
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [highlightMessageId, highlightTick, clearHighlight, currentChatId]);

  /* CONTRACTS_V5 §4.3 п.1 — every callback handed to `memo(MessageBubble)` must keep
     its identity across renders, otherwise a single reaction click re-renders the
     whole timeline (a 54-message chat paid ~170 ms for one emoji). Zustand action
     references are stable for the lifetime of the store, so the dependency lists
     below are constant and these callbacks are created exactly once.
     They must stay *above* the `if (!chat)` early return: a hook after it would
     change the hook count between "no chat selected" and "chat selected". */
  const openMedia = useCallback((attachments: Attachment[], index: number): void => {
    if (attachments.length === 0) return;
    setLightbox({ attachments, index: Math.min(Math.max(index, 0), attachments.length - 1) });
  }, []);

  const handleReact = useCallback(
    (messageId: number, emoji: string): void => void putReaction(messageId, emoji),
    [putReaction],
  );
  const handleUnreact = useCallback(
    (messageId: number): void => void removeReaction(messageId),
    [removeReaction],
  );
  const handleForward = useCallback(
    (message: Message): void => openForwardDialog(message),
    [openForwardDialog],
  );
  const handleEdit = useCallback((message: Message): void => startEditing(message), [startEditing]);
  /* These two used to be inline arrows inside the `renderTimeline` call and
     therefore defeated `memo` on every render, not just on reaction clicks. */
  const handleReply = useCallback((message: Message): void => {
    const selected = (typeof window !== "undefined" ? window.getSelection()?.toString() : "") ?? "";
    const snippet = selected.replace(/\s+/g, " ").trim();
    const source = message.text.replace(/\s+/g, " ");
    const quote =
      snippet.length > 0 && snippet.length <= 512 && source.includes(snippet) ? snippet : null;
    setReplyTarget(message.id, quote);
  }, [setReplyTarget]);

  if (!chat) {
    return (
      <div className="chat-wallpaper flex h-full flex-col items-center justify-center gap-2 px-6 text-tg-textMuted">
        <MessageSquare size={28} className="text-tg-textFaint" />
        <p className="ui-heading text-sm text-tg-text">{t("chat.pickGroup")}</p>
        <p className="max-w-xs text-center text-2xs leading-relaxed">{t("chat.pickHint")}</p>
      </div>
    );
  }

  const replyTo = replyTargetId !== null ? (messagesById.get(replyTargetId) ?? null) : null;
  const lock = typingLocks[chat.id] ?? null;
  const myId = operator?.id != null ? Number(operator.id) : null;
  const peerViewers = (chatViewersByChat[chat.id] ?? []).filter(
    (viewer) => myId === null || Number(viewer.operator_id) !== myId,
  );
  const typingLockedBy =
    lock && myId !== null && Number(lock.operator_id) !== myId && lock.remaining_ms > 0
      ? lock
      : null;
  /* Turn Lock — assignment exclusivity (Number() — WS/API ids can arrive as strings). */
  const assigneeId =
    chat.assigned_operator_id != null ? Number(chat.assigned_operator_id) : null;
  const assigneeLockedBy =
    chat.kind !== "INTERNAL" &&
    assigneeId != null &&
    myId != null &&
    assigneeId !== myId
      ? {
          operator_id: assigneeId,
          operator_name: chat.assigned_operator_name ?? `Operator #${assigneeId}`,
          remaining_ms: 1,
        }
      : null;
  const lockedBy = assigneeLockedBy ?? typingLockedBy;
  const slaDeadline = chat.sla ? parseDate(chat.sla.deadline_at) : null;
  /* Sprint 30.10 — an amber wash on the whole conversation while the client's last
     message is still unanswered (open PENDING SLA incident = "reply queue"),
     upgrading to the stronger row tint when the clock has run overdue. The wash is
     deliberately strong enough to read as "this chat needs a reply" at a glance,
     reinforced by an inset accent bar on the top edge of the pane. */
  const slaRemaining = chat.sla_remaining_seconds ?? (chat.sla ? chat.sla.remaining_seconds : null);
  const chatInQueue = chat.sla !== null && chat.sla.status === "PENDING";
  const chatOverdue = chatInQueue && (slaRemaining ?? 1) < 0;
  const chatQueueBg = chatOverdue ? "var(--cw-flash-queue-strong)" : chatInQueue ? "var(--cw-flash-panel)" : "";

  /**
   * Human SLA countdown ("2 мин 25 с", "45 с") for the reply-queue strip.
   *
   * BUGFIX (SLA-0): the strip used `Math.max(0, secondsUntil(...))`, so an
   * OVERDUE clock (negative remaining) clamped to `0 с` — the operator saw
   * "просрочка 0 с" forever. The remaining seconds are read from the reactive
   * `sla_remaining_seconds` (updated by the 1 s ticker), and the absolute
   * value is formatted the same way in both directions.
   */
  const slaHumanRemaining =
    chat.sla_remaining_seconds ?? (chat.sla ? secondsUntil(chat.sla.deadline_at) : 0) ?? 0;
  const pagoDisplay = displayPagoChatTitle(chat.title, locale);
  const pagoPayoutsDesk = isPagoPayoutsDesk(chat.title);
  const headerTitle = pagoDisplay.isPago
    ? pagoDisplay.secondary
      ? `${pagoDisplay.primary} · ${pagoDisplay.secondary}`
      : pagoDisplay.primary
    : chat.title;

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-tg-bg"
      style={
        chatQueueBg
          ? {
              backgroundColor: chatQueueBg,
              /* Amber inset accent bar on the top edge — mirrors the accent bars the
                 chat list paints on overdue rows, so the signal is consistent
                 between list and pane. */
              boxShadow: "inset 0 3px 0 0 var(--cw-flash-accent)",
            }
          : undefined
      }
    >
      {/* header — wraps on narrow desktop so party selector + claim stay usable */}
      <div className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-tg-border bg-tg-panel px-3 py-2 sm:px-4">
        <div
          className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-xs font-semibold text-white"
          style={{ backgroundColor: avatarColor(chat.title) }}
          aria-hidden
        >
          {initials(pagoDisplay.primary)}
        </div>
        <div className="min-w-0 flex-1 basis-[12rem]">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-[13px] font-semibold text-tg-text" title={chat.title}>
              {headerTitle}
            </h1>
            {pagoDisplay.badge && (
              <span className="shrink-0 rounded border border-emerald-500/30 bg-emerald-500/10 px-1 text-[9px] font-semibold uppercase tracking-wide text-emerald-400">
                {t("list.pagoBadge")}
              </span>
            )}
            {chat.merchant_code && (
              <span className="shrink-0 rounded border border-tg-border bg-tg-elevated px-1 font-mono text-[9px] uppercase tracking-wide text-tg-textMuted">
                {chat.merchant_code}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-2xs text-tg-textMuted">
            {pagoPayoutsDesk ? (
              <span className="inline-flex items-center gap-1 text-emerald-400" title={pagoDisplay.tgTopicHint ?? undefined}>
                {t("chat.pagoSubtitle")}
                {pagoDisplay.tgTopicHint && (
                  <span className="text-tg-textFaint">· {pagoDisplay.tgTopicHint}</span>
                )}
              </span>
            ) : (
              <>
                {chat.username && (
                  <span className="inline-flex items-center gap-0.5">
                    <Hash size={9} />@{chat.username}
                  </span>
                )}
                <span className="text-tg-textFaint">·</span>
                {chat.kind === "INTERNAL" ? (
                  <span className="inline-flex items-center gap-1">
                    <Users size={9} />
                    {chat.members && chat.members.length > 0
                      ? chat.members.map((member) => member.display_name).join(", ")
                      : t("chat.internal")}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1">
                    <Users size={9} /> {t("chat.group")}
                  </span>
                )}
              </>
            )}
            {chat.assigned_operator_name && (
              <>
                <span className="text-tg-textFaint">·</span>
                <span className="inline-flex items-center gap-1">
                  <UserCheck size={9} className="text-tg-accentHover" />
                  {chat.assigned_operator_name}
                </span>
              </>
            )}
            {peerViewers.length > 0 && (
              <>
                <span className="text-tg-textFaint">·</span>
                <span
                  className="inline-flex items-center gap-1 text-tg-accentHover"
                  title={peerViewers.map((viewer) => viewer.display_name).join(", ")}
                  data-testid="chat-viewers"
                >
                  <Users size={9} />
                  {t("chat.viewers")}: {peerViewers.map((viewer) => viewer.display_name).join(", ")}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
          {chat.kind !== "INTERNAL" && (
            <PartyTypeSelector
              value={chat.party_type ?? null}
              onChange={(next) => void setChatPartyType(chat.id, next)}
            />
          )}
          {/* Внутренний звонок (contract V4 §13) — только во внутренних диалогах. */}
          {chat.kind === "INTERNAL" && (
            <button
              type="button"
              onClick={() => void startCall(chat.id, "voice")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-tg-border bg-tg-panelAlt px-2.5 py-1.5 text-2xs font-semibold text-tg-text transition hover:bg-tg-hover"
              title={t("chat.call")}
              aria-label={t("chat.call")}
              data-testid="internal-call-button"
            >
              <Phone size={13} />
              {t("chat.call")}
            </button>
          )}
          {slaDeadline && (
            <div className="hidden flex-col items-end sm:flex">
              <span className="text-[9px] uppercase tracking-wider text-tg-textFaint">SLA deadline</span>
              <span className="tabular text-2xs text-tg-textMuted">
                {slaDeadline.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} ·{" "}
                {chatOverdue
                  ? t("chat.overdue", { time: formatSlaHuman(slaHumanRemaining) })
                  : `${Math.max(0, Math.round((chat.sla_remaining_seconds ?? 0) / 60))}m`}
              </span>
            </div>
          )}
          <SlaBadge chat={chat} />
          {/* SMART-CLAIM — the chat's queue state is operator-driven: nobody is
              assigned -> «Взять себе»; it is mine -> «Снять с себя». Reading the
              chat (mark_read) never claims it — only a real action does. */}
          {chat.kind !== "INTERNAL" && chat.assigned_operator_id === null && (
            <button
              type="button"
              onClick={() => void assignChat(chat.id, operator ? operator.id : null)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-tg-accent/40 bg-tg-accent/10 px-2.5 py-1.5 text-2xs font-semibold text-tg-accentHover transition hover:bg-tg-accent/20"
              title={t("chat.claim")}
              aria-label={t("chat.claim")}
              data-testid="claim-chat-button"
            >
              <UserPlus size={13} />
              {t("chat.claim")}
            </button>
          )}
          {chat.kind !== "INTERNAL" &&
            chat.assigned_operator_id != null &&
            operator?.id != null &&
            Number(chat.assigned_operator_id) === Number(operator.id) && (
              <button
                type="button"
                onClick={() => void assignChat(chat.id, null)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-tg-border bg-tg-panelAlt px-2.5 py-1.5 text-2xs font-semibold text-tg-textMuted transition hover:bg-tg-hover hover:text-tg-text"
                title={t("chat.release")}
                aria-label={t("chat.release")}
                data-testid="release-chat-button"
              >
                <UserMinus size={13} />
                {t("chat.release")}
              </button>
            )}
          {chat.kind !== "INTERNAL" &&
            chat.assigned_operator_id != null &&
            operator?.id != null &&
            Number(chat.assigned_operator_id) !== Number(operator.id) && (
              <button
                type="button"
                onClick={() => {
                  const owner = chat.assigned_operator_name ?? "operator";
                  const ok = window.confirm(`${t("chat.takeover")} — ${owner}?`);
                  if (!ok || !operator) return;
                  void assignChat(chat.id, operator.id);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-tg-warning/40 bg-tg-warning/10 px-2.5 py-1.5 text-2xs font-semibold text-tg-warning transition hover:bg-tg-warning/20"
                title={`${t("chat.takeover")} — ${chat.assigned_operator_name ?? ""}`}
                aria-label={t("chat.takeover")}
                data-testid="takeover-chat-button"
              >
                <UserCheck size={13} />
                {t("chat.takeover")}
              </button>
            )}
          <button
            type="button"
            onClick={() => void loadMessages(chat.id)}
            className="grid h-8 w-8 place-items-center rounded-full text-tg-textMuted transition hover:bg-tg-hover hover:text-tg-text"
            title={t("chat.reload")}
            aria-label={t("chat.reload")}
          >
            <RefreshCw size={14} className={loadingMessages ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* SLA strip — the chat is in the reply queue: every second of client silence
          counts, so the strip states the obligation in plain Russian, not in SLA
          jargon. */}
      {chat.sla && (
        <div
          className={`sla-banner shrink-0 border-b ${
            chatOverdue || (chat.sla_remaining_seconds ?? 1) < 60
              ? chatOverdue
                ? "sla-banner-danger"
                : "sla-banner-warn"
              : "sla-banner-warn"
          }`}
          data-testid="sla-strip"
        >
          <Flame size={13} strokeWidth={2.5} className="shrink-0" />
          <span className="font-semibold">
            {t("chat.waiting")}
          </span>
          <span className="opacity-40">·</span>
          <span className="tabular">
            {chatOverdue ? t("chat.overdueShort") : t("chat.replyIn")}{" "}
            <span className="font-semibold">{formatSlaHuman(slaHumanRemaining)}</span>
          </span>
          <div className="ml-auto flex items-center gap-2">
            <span className="hidden text-[11px] opacity-70 sm:inline">
              {t("chat.assigneeLabel", {
                name: chat.assigned_operator_name ?? t("chat.unassigned"),
              })}
            </span>
            {/* Smart SLA v2 Rule 4 — one click acknowledges the waiting clock when
                the client's message needed no answer («спасибо», a reaction, a
                ticket already resolved by phone). The incident closes WITHOUT a
                response time, so it never pollutes the shift average. */}
            <button
              type="button"
              onClick={() => void dismissSla(chat.id)}
              className="inline-flex items-center gap-1 rounded-md border border-tg-success/35 bg-white px-2 py-0.5 text-[11px] font-semibold text-tg-success hover:bg-tg-success/10"
              title={t("chat.slaDismiss")}
              aria-label={t("chat.slaDismiss")}
              data-testid="sla-dismiss-button"
            >
              <Check size={12} strokeWidth={3} />
              {t("chat.answered")}
            </button>
          </div>
        </div>
      )}
      {/* messages + internal notes as timeline bubbles (CR-12) */}
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="chat-wallpaper scroll-area absolute inset-0 py-3"
          role="log"
          aria-live="polite"
        >
          {timelineItems.length === 0 && (
            <div className="flex h-full items-center justify-center">
              <p className="text-2xs text-tg-textMuted">
                {loadingMessages ? t("chat.loading") : t("chat.empty")}
              </p>
            </div>
          )}
          {renderTimeline(timelineItems, {
            operatorId: operator?.id ?? null,
            resolveQuoted,
            highlight: highlightMessageId,
            onReply: handleReply,
            onJump: jumpToMessage,
            onReact: handleReact,
            onUnreact: handleUnreact,
            onOpenMedia: openMedia,
            onForward: handleForward,
            onEdit: handleEdit,
            repliesByParent,
            onOpenDiscussion: openDiscussion,
          })}
          <div ref={bottomRef} className="h-1" />
        </div>

        {(showTopButton || showJumpButton) && (
          <div className="absolute bottom-4 right-4 flex flex-col items-end gap-2">
            {showTopButton && (
              <button
                type="button"
                onClick={() => scrollToTop(true)}
                className="grid h-9 w-9 animate-fade-in place-items-center rounded-full border border-tg-border bg-tg-elevated text-tg-textMuted shadow-pop transition hover:text-tg-text"
                aria-label={t("chat.scrollTop")}
                title={t("chat.scrollTop")}
                data-testid="scroll-to-top"
              >
                <ArrowUp size={16} />
              </button>
            )}
            {showJumpButton && (
              <div className="relative flex flex-col items-center">
                {/* SCROLL-FIX — "new messages" pill: appears only while the
                    operator is scrolled up AND unread rows piled up; clicking
                    the button below both scrolls down and clears it. */}
                {newSinceScroll > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      scrollToBottom(true);
                      setNewSinceScroll(0);
                    }}
                    className="mb-1 flex animate-fade-in items-center gap-1 rounded-full border border-tg-accent/40 bg-tg-accent px-2.5 py-0.5 text-[10px] font-semibold text-white shadow-pop transition hover:bg-tg-accentHover"
                    aria-label={t("chat.scrollNewCount", { n: newSinceScroll })}
                    title={t("chat.scrollNew")}
                    data-testid="scroll-to-new"
                  >
                    {newSinceScroll > 99 ? "99+" : newSinceScroll} {t("chat.new")}
                    <ArrowDown size={10} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    scrollToBottom(true);
                    setNewSinceScroll(0);
                  }}
                  className={`grid h-9 w-9 animate-fade-in place-items-center rounded-full border shadow-pop transition hover:text-tg-text ${
                    newSinceScroll > 0
                      ? "border-tg-accent/50 bg-tg-accent/15 text-tg-accentHover"
                      : "border-tg-border bg-tg-elevated text-tg-textMuted"
                  }`}
                  aria-label={t("chat.scrollBottom")}
                  title={t("chat.scrollBottom")}
                  data-testid="scroll-to-bottom"
                >
                  <ArrowDown size={16} />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* lock banner + composer */}
      {assigneeLockedBy && (
        <div className="flex items-center gap-2 border-b border-tg-warning/25 bg-tg-warning/10 px-4 py-1.5 text-2xs text-tg-warning">
          <span className="font-semibold">
            {t("chat.lockedAssignee", { name: assigneeLockedBy.operator_name })}
          </span>
        </div>
      )}
      {!assigneeLockedBy && typingLockedBy && (
        <TypingLockBanner
          operatorName={typingLockedBy.operator_name}
          remainingMs={typingLockedBy.remaining_ms}
        />
      )}

      <MessageInput
        key={chat.id}
        chatId={chat.id}
        replyTo={replyTo}
        messages={messages}
        lockedBy={lockedBy}
        lockReason={assigneeLockedBy ? "assignee" : typingLockedBy ? "typing" : null}
      />

      <span className="sr-only" aria-live="polite">
        {chat.unread_count > 0 ? t("chat.unreadAria", { n: chat.unread_count }) : ""}
      </span>
      <span className="hidden">
        <Search size={1} />
        <Trash2 size={1} />
        {formatClock(chat.last_message?.created_at ?? null)}
      </span>

      {/* CONTRACTS_V2 §3.1 — full-screen media viewer */}
      {lightbox && (
        <ImageLightbox
          attachments={lightbox.attachments}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
          onNavigate={(index) =>
            setLightbox((current) => {
              if (!current) return current;
              const total = current.attachments.length;
              if (total === 0) return current;
              const safe = Math.min(Math.max(index, 0), total - 1);
              return safe === current.index ? current : { ...current, index: safe };
            })
          }
        />
      )}

      {/* «Обсуждение» — Telegram-style цепочка одним списком */}
      {discussionRootId !== null &&
        (() => {
          const rootMessage = messagesById.get(discussionRootId) ?? null;
          if (!rootMessage) return null;
          const chain = collectReplyChain(discussionRootId, repliesByParent);
          return (
            <ReplyChainSheet
              root={rootMessage}
              chain={chain}
              truncated={chain.length >= REPLY_CHAIN_NODE_CAP}
              operatorId={operator?.id ?? null}
              resolveQuoted={resolveQuoted}
              onClose={closeDiscussion}
              onJump={(messageId) => {
                closeDiscussion();
                jumpToMessage(messageId);
              }}
              onOpenMedia={(attachments, index) => setLightbox({ attachments, index })}
            />
          );
        })()}

      {/* CONTRACTS_V3 §1 — forward dialog (rendered for whichever chat it was opened from) */}
      {forwardSource !== null && (
        <ForwardDialog
          sourceMessage={forwardSource}
          chats={chats}
          currentChatId={forwardSource.chat_id}
          onClose={closeForwardDialog}
          onConfirm={forwardMessage}
          submitting={forwardSubmitting}
          error={forwardError}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------- timeline */

type TimelineItem =
  | { kind: "message"; message: Message; createdAt: string }
  | { kind: "note"; note: ChatNote; createdAt: string };

function mergeTimeline(messages: Message[], notes: ChatNote[]): TimelineItem[] {
  const items: TimelineItem[] = [
    ...messages.map((message) => ({
      kind: "message" as const,
      message,
      createdAt: message.created_at ?? "",
    })),
    ...notes.map((note) => ({
      kind: "note" as const,
      note,
      createdAt: note.created_at ?? "",
    })),
  ];
  items.sort((left, right) => {
    const byTime = left.createdAt.localeCompare(right.createdAt);
    if (byTime !== 0) return byTime;
    /* Stable tie-break: notes after messages at the same timestamp so a note
       written right after a send still appears below that bubble. */
    if (left.kind !== right.kind) return left.kind === "message" ? -1 : 1;
    const leftId = left.kind === "message" ? left.message.id : left.note.id;
    const rightId = right.kind === "message" ? right.message.id : right.note.id;
    return leftId - rightId;
  });
  return items;
}

interface TimelineOptions {
  operatorId: number | null;
  resolveQuoted: (message: Message) => Message | null;
  highlight: number | null;
  onReply: (message: Message) => void;
  onJump: (messageId: number) => void;
  /** CONTRACTS_V2 §3.2 — reaction intents forwarded to the store. */
  onReact: (messageId: number, emoji: string) => void;
  onUnreact: (messageId: number) => void;
  /** CONTRACTS_V2 §3.1 — open the lightbox at `index` inside `attachments`. */
  onOpenMedia: (attachments: Attachment[], index: number) => void;
  /** CONTRACTS_V3 §3.1 — «Переслать» on the bubble action row. */
  onForward: (message: Message) => void;
  /** CONTRACTS_V3 §3.1 — «Изменить» on the bubble action row. */
  onEdit: (message: Message) => void;
  /* Sprint 30.10 §4c — local reply-chain data (built from the loaded page). */
  repliesByParent: ReadonlyMap<number, Message[]>;
  /** Открыть лист «Обсуждение» для этого корня. */
  onOpenDiscussion: (rootId: number) => void;
}

function renderTimeline(items: TimelineItem[], options: TimelineOptions): JSX.Element[] {
  const nodes: JSX.Element[] = [];
  let lastDateLabel = "";

  items.forEach((item, index) => {
    const createdAt = item.createdAt;
    const date = parseDate(createdAt);
    const label = date
      ? date.toLocaleDateString(undefined, { weekday: "short", day: "2-digit", month: "short" })
      : "";
    const itemKey = item.kind === "message" ? `msg-${item.message.id}` : `note-${item.note.id}`;
    if (label !== lastDateLabel) {
      lastDateLabel = label;
      nodes.push(
        <div key={`date-${itemKey}`} className="my-2 flex justify-center">
          <span className="rounded-full bg-tg-elevated/90 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-tg-textMuted shadow-bubble backdrop-blur">
            {label}
          </span>
        </div>,
      );
    }

    if (item.kind === "note") {
      nodes.push(<InternalNoteBubble key={itemKey} note={item.note} />);
    } else {
      const message = item.message;
      const quoted = options.resolveQuoted(message);
      nodes.push(
        <MessageBubble
          key={itemKey}
          message={message}
          quotedMessage={quoted}
          isCurrentUserAuthor={
            message.sender_operator_id !== null &&
            options.operatorId !== null &&
            Number(message.sender_operator_id) === Number(options.operatorId)
          }
          highlighted={options.highlight === message.id}
          onReply={options.onReply}
          onJumpTo={options.onJump}
          onReact={options.onReact}
          onUnreact={options.onUnreact}
          onOpenMedia={options.onOpenMedia}
          onForward={options.onForward}
          onEdit={options.onEdit}
        />,
      );

      /* «Обсуждение» — the «N ответов» pill under a message that has local replies.
         The whole chain opens as ONE chronological list (reply-on-reply-on-reply),
         rendered by the «Обсуждение» sheet; nothing expands inline. */
      const directReplies = options.repliesByParent.get(message.id);
      if (directReplies && directReplies.length > 0) {
        nodes.push(replyChainBlock(message, options));
      }
    }

    /* day separator for long gaps */
    const next = items[index + 1];
    if (next && date && parseDate(next.createdAt)) {
      const gapMinutes =
        ((parseDate(next.createdAt) as Date).getTime() - date.getTime()) / 60_000;
      if (gapMinutes > 90) {
        nodes.push(
          <div key={`gap-${itemKey}`} className="py-1 text-center text-[9px] uppercase tracking-widest text-tg-textFaint">
            later
          </div>,
        );
      }
    }
  });

  return nodes;
}

/**
 * «Обсуждение» — the «N ответов» pill under a root that has replies in the
 * loaded window. Clicking opens the «Обсуждение» sheet: the chain is shown as
 * ONE chronological list (reply-on-reply-on-reply) instead of a collapsed
 * compact preview.
 */
function replyChainBlock(root: Message, options: TimelineOptions): JSX.Element {
  const chain = collectReplyChain(root.id, options.repliesByParent);
  return (
    <div className="ml-4 flex flex-col items-start gap-1 px-4 sm:ml-10" data-reply-chain={root.id}>
      <button
        type="button"
        onClick={() => options.onOpenDiscussion(root.id)}
        title={t("chat.discussion")}
        className="inline-flex items-center gap-1 rounded-full border border-tg-border bg-tg-elevated/80 px-2.5 py-0.5 text-[10px] font-medium text-tg-textMuted transition hover:border-tg-accent/50 hover:text-tg-text"
      >
        <MessageSquare size={10} className="shrink-0" />
        {replyCountLabel(chain.length)} · {t("chat.discussion")}
      </button>
    </div>
  );
}

const PARTY_OPTIONS: { value: PartyType | null; labelKey: "party.merchant" | "party.provider" | "party.none" }[] = [
  { value: "MERCHANT", labelKey: "party.merchant" },
  { value: "PROVIDER", labelKey: "party.provider" },
  { value: null, labelKey: "party.none" },
];

function PartyTypeSelector({
  value,
  onChange,
}: {
  value: PartyType | null;
  onChange: (next: PartyType | null) => void;
}): JSX.Element {
  const { t } = useLocale();
  return (
    <div
      role="group"
      aria-label={t("chat.partyType")}
      className="inline-flex shrink-0 overflow-hidden rounded-lg border border-tg-border bg-tg-panelAlt"
      data-testid="party-type-selector"
    >
      {PARTY_OPTIONS.map((option) => {
        const active = value === option.value;
        return (
          <button
            key={option.labelKey}
            type="button"
            onClick={() => onChange(option.value)}
            className={`px-2 py-1.5 text-[10px] font-semibold transition ${
              active
                ? option.value === "MERCHANT"
                  ? "bg-emerald-500/20 text-emerald-300"
                  : option.value === "PROVIDER"
                    ? "bg-sky-500/20 text-sky-300"
                    : "bg-tg-hover text-tg-text"
                : "text-tg-textMuted hover:bg-tg-hover hover:text-tg-text"
            }`}
            aria-pressed={active}
          >
            {t(option.labelKey)}
          </button>
        );
      })}
    </div>
  );
}
