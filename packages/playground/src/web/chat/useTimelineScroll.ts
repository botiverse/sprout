import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import type { VirtualListApi } from "@pika-lab/react";
import { StickToEnd } from "./chatSync";
import type { WireMessage } from "./chatSync";

const CHAT_SETTLE_MS = 550;
const TURN_SETTLE_MS = 650;
const READER_SCROLL_HOLD_MS = 700;
const INTERACTION_HOLD_MS = 1200;

export interface UseTimelineScrollOptions {
  readonly chatId: string;
  readonly displayedMessages: readonly WireMessage[];
  readonly busy: boolean;
  readonly measureScrollArea: () => void;
}

export function useTimelineScroll({
  chatId,
  displayedMessages,
  busy,
  measureScrollArea,
}: UseTimelineScrollOptions) {
  const [atBottom, setAtBottom] = useState(true);
  const [activeOutlineKey, setActiveOutlineKey] = useState<string | null>(null);
  const virtualListRef = useRef<VirtualListApi | null>(null);
  const stickRef = useRef(new StickToEnd());
  const handRef = useRef(0);
  const busyRef = useRef(busy);
  const prevBusyRef = useRef(busy);
  const cardInteractedRef = useRef(false);
  const settleUntilRef = useRef(0);
  const lastMsgIdRef = useRef<string | null>(null);

  const lastMsgId = displayedMessages.at(-1)?.id ?? null;
  busyRef.current = busy;
  lastMsgIdRef.current = lastMsgId;

  const reportStick = useCallback(() => {
    const stuck = stickRef.current.stuck;
    setAtBottom((prev) => (prev === stuck ? prev : stuck));
  }, []);

  const syncOutlineFromScroll = useCallback(() => {
    const api = virtualListRef.current;
    const scroller = api?.listElRef.current;
    if (!api || !scroller || displayedMessages.length === 0) return;
    const threshold = scroller.scrollTop + 48;
    let current = displayedMessages[0]!.id;
    for (const m of displayedMessages) {
      const top = api.getOffsetTopOfKey(m.id);
      if (typeof top === "number" && top <= threshold) {
        current = m.id;
      }
    }
    setActiveOutlineKey((prev) => (prev === current ? prev : current));
  }, [displayedMessages]);

  const alignTallLastMessageOrBottom = useCallback(() => {
    const api = virtualListRef.current;
    const scroller = api?.listElRef.current;
    const targetId = lastMsgIdRef.current;
    if (!api || !scroller || !targetId) {
      api?.scrollTo({ position: "bottom", behavior: "instant" });
      return;
    }
    const lastTop = api.getOffsetTopOfKey(targetId);
    const totalH = scroller.scrollHeight;
    const viewH = scroller.clientHeight;
    if (
      !busyRef.current &&
      typeof lastTop === "number" &&
      viewH > 0 &&
      totalH - lastTop > viewH - 32
    ) {
      // Last message is taller than the viewport: land cleanly on its top edge so card
      // titles and tabs start in view rather than clipped off the top edge.
      stickRef.current.stuck = false;
      setAtBottom(false);
      api.scrollTo({ key: targetId, align: "start", scrollMarginTop: 12, behavior: "instant" });
      return;
    }
    api.scrollTo({ position: "bottom", behavior: "instant" });
  }, []);

  const follow = useCallback(() => {
    const el = virtualListRef.current?.listElRef.current;
    if (!el) return;
    if (!busyRef.current && cardInteractedRef.current) {
      syncOutlineFromScroll();
      return;
    }
    if (!busyRef.current && performance.now() < settleUntilRef.current) {
      alignTallLastMessageOrBottom();
      reportStick();
      syncOutlineFromScroll();
      return;
    }
    const to = stickRef.current.onContent(el);
    if (to !== null && Math.abs(el.scrollTop - to) > 1) {
      virtualListRef.current?.scrollTo({ position: "bottom", behavior: "instant" });
    }
    reportStick();
    syncOutlineFromScroll();
  }, [alignTallLastMessageOrBottom, reportStick, syncOutlineFromScroll]);

  // Reset scroll & settle tracking BEFORE the follow layout effect whenever switching chats.
  useLayoutEffect(() => {
    cardInteractedRef.current = false;
    handRef.current = 0;
    settleUntilRef.current = performance.now() + CHAT_SETTLE_MS;
    stickRef.current.stuck = true;
    setAtBottom(true);
    setActiveOutlineKey(null);
    alignTallLastMessageOrBottom();
  }, [alignTallLastMessageOrBottom, chatId]);

  // Follow live streaming growth, initial chat settle, and post-turn completion (one-shot
  // replies, newly mounted cards, auto-repairs, async ECharts/Mermaid expansion).
  useLayoutEffect(() => {
    const justFinishedTurn = prevBusyRef.current && !busy;
    prevBusyRef.current = busy;
    if (justFinishedTurn && !cardInteractedRef.current) {
      settleUntilRef.current = Math.max(settleUntilRef.current, performance.now() + TURN_SETTLE_MS);
    }
    if (busy || (!cardInteractedRef.current && performance.now() < settleUntilRef.current)) {
      follow();
    }
  }, [busy, chatId, displayedMessages, follow]);

  const prepareForTurn = useCallback((instantScroll = false) => {
    cardInteractedRef.current = false;
    handRef.current = 0;
    settleUntilRef.current = performance.now() + TURN_SETTLE_MS;
    stickRef.current.stuck = true;
    setAtBottom(true);
    if (instantScroll) {
      virtualListRef.current?.scrollTo({ position: "bottom", behavior: "instant" });
    }
  }, []);

  const scrollToEnd = useCallback(() => {
    const el = virtualListRef.current?.listElRef.current;
    if (!el) return;
    cardInteractedRef.current = false;
    handRef.current = 0;
    stickRef.current.toEnd(el);
    virtualListRef.current?.scrollTo({ position: "bottom", behavior: "smooth" });
    reportStick();
  }, [reportStick]);

  const markReaderScroll = useCallback(() => {
    cardInteractedRef.current = true;
    handRef.current = Math.max(handRef.current, performance.now() + READER_SCROLL_HOLD_MS);
  }, []);

  const disengageOnCardTarget = useCallback((target: HTMLElement | null): boolean => {
    if (!target?.closest('[data-testid="sprout-block"]')) return false;
    // Any interaction inside a rendered Sprout card (tabs, controls, inputs) disengages
    // bottom-sticking so card resizes never yank scrollTop away from the clicked control.
    cardInteractedRef.current = true;
    stickRef.current.stuck = false;
    handRef.current = Math.max(handRef.current, performance.now() + INTERACTION_HOLD_MS);
    return true;
  }, []);

  const handleTimelinePointerDown = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (disengageOnCardTarget(e.target as HTMLElement | null)) return;
      const el = virtualListRef.current?.listElRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (e.clientX >= rect.right - 20) {
        cardInteractedRef.current = true;
        handRef.current = Math.max(handRef.current, performance.now() + INTERACTION_HOLD_MS);
      }
    },
    [disengageOnCardTarget],
  );

  const handleTimelineKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      disengageOnCardTarget(e.target as HTMLElement | null);
    },
    [disengageOnCardTarget],
  );

  const handleListScroll = useCallback(
    (ev: Event) => {
      const target = ev.currentTarget as HTMLDivElement | null;
      if (target) {
        stickRef.current.onScroll(target, performance.now() < handRef.current);
        reportStick();
      }
      syncOutlineFromScroll();
    },
    [reportStick, syncOutlineFromScroll],
  );

  const handleContentResize = useCallback(() => {
    measureScrollArea();
    if (busyRef.current || (!cardInteractedRef.current && performance.now() < settleUntilRef.current)) {
      follow();
    }
  }, [follow, measureScrollArea]);

  const selectOutlineKey = useCallback((key: string) => {
    cardInteractedRef.current = true;
    stickRef.current.stuck = false;
    handRef.current = Math.max(handRef.current, performance.now() + INTERACTION_HOLD_MS);
    setAtBottom(false);
    setActiveOutlineKey(key);
    virtualListRef.current?.scrollTo({
      key,
      align: "start",
      behavior: "smooth",
      scrollMarginTop: 12,
    });
  }, []);

  const showBackToBottom =
    !atBottom && (busy || (activeOutlineKey !== null && activeOutlineKey !== lastMsgId));

  return {
    virtualListRef,
    activeOutlineKey,
    showBackToBottom,
    prepareForTurn,
    scrollToEnd,
    markReaderScroll,
    handleTimelinePointerDown,
    handleTimelineKeyDown,
    handleListScroll,
    handleContentResize,
    selectOutlineKey,
  };
}
