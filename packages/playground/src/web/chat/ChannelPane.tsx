import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";
import {
  Button,
  Outline,
  ScrollAreaGutters,
  Select,
  Separator,
  Tag,
  VirtualList,
  toast,
  useScrollAreaContainer,
} from "@pika-lab/react";
import type { OutlineItem, PikaTheme, ThemeMode, VirtualListApi, VirtualListItemRenderProps } from "@pika-lab/react";
import type { ActorIdentity, AnonymityMode, SharedOpRequest } from "@sprout/protocol";
import { CHAT_ROLE, DELIVERY_MODE, DESIGN_SYSTEM_ID, MESSAGE_STATUS } from "../../shared/constants";
import type { DesignSystemId } from "../hostRegistries";
import { ChannelComposer } from "./ChannelComposer";
import { ChannelEmptyState } from "./ChannelEmptyState";
import {
  EMPTY_CARD_SNAPSHOTS,
  EMPTY_MESSAGES,
  clock,
  dayFormat,
  summarizeOutlineText,
} from "./channelConstants";
import { VIEWER_ROLE_OPTIONS } from "./chatAppConstants";
import { StickToEnd, formatModelBadge } from "./chatSync";
import type { WireChat, WireMessage } from "./chatSync";
import { ArrowDownIcon } from "./icons";
import { MessageRow } from "./MessageRow";
import type { PlaygroundClient, SubmitOpResponse } from "./usePlaygroundClient";

const getMessageKey = (m: WireMessage): string => m.id;

function formatLocalIsoDate(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export interface ChannelPaneProps {
  role: "you" | "mate";
  actorPreset?: "author" | "member" | "guest" | "agent";
  anonymityMode?: AnonymityMode;
  pikaTheme?: PikaTheme;
  themeMode: ThemeMode;
  debugMode: boolean;
  inspectedCardKey?: string | null;
  onInspectCard?(key: string): void;
  onChangeActorPreset?(preset: "member" | "guest" | "agent"): void;
  authenticated: boolean;
  client: PlaygroundClient;
  chat: WireChat | null;
  split: boolean;
  streaming: boolean;
  focusSeq?: number;
}

export function ChannelPane({
  role,
  actorPreset,
  anonymityMode = "hmac_persistent",
  pikaTheme,
  themeMode,
  debugMode,
  inspectedCardKey,
  onInspectCard,
  onChangeActorPreset,
  authenticated,
  client,
  chat,
  split,
  streaming,
  focusSeq,
}: ChannelPaneProps): ReactNode {
  const effectivePreset = actorPreset ?? (role === "you" ? "author" : "member");
  const actorName =
    effectivePreset === "author"
      ? "You"
      : effectivePreset === "guest"
        ? "Guest"
        : effectivePreset === "agent"
          ? "Agent"
          : "Teammate";
  const actor = useMemo<ActorIdentity>(
    () => ({
      actorId:
        effectivePreset === "author"
          ? "u_you"
          : effectivePreset === "guest"
            ? "u_guest"
            : effectivePreset === "agent"
              ? "u_agent"
              : "u_mate",
      isAuthor: effectivePreset === "author",
      isChannelMember: effectivePreset !== "guest",
      isAgent: effectivePreset === "agent",
    }),
    [effectivePreset],
  );

  const chatId = chat?.id ?? "";
  const chatTitle = chat?.title ?? "New chat";
  const chatModel = chat?.model;
  const designSystem: DesignSystemId = chat?.designSystem ?? DESIGN_SYSTEM_ID.PIKA;
  const connModels = client.conn.models;
  const connProvider = client.conn.provider;
  const connModel = client.conn.model;
  const connLink = client.conn.link;

  const activeModelEntry = useMemo(() => {
    if (chatModel) {
      const found = connModels.find((opt) => opt.id === chatModel || opt.model === chatModel);
      if (found) return found;
    }
    return connModels[0] ?? null;
  }, [chatModel, connModels]);

  const activeModelBadge = useMemo(
    () =>
      formatModelBadge(
        activeModelEntry ? activeModelEntry.provider : connProvider,
        activeModelEntry ? activeModelEntry.model : connModel,
      ),
    [activeModelEntry, connModel, connProvider],
  );

  const messages = chat?.messages ?? EMPTY_MESSAGES;
  const cardSnapshots = chat?.cardSnapshots ?? EMPTY_CARD_SNAPSHOTS;

  const [optimistic, setOptimistic] = useState<{
    chatId: string;
    priorCount: number;
    user: WireMessage;
    assistant: WireMessage;
  } | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [pendingLink, setPendingLink] = useState<{ url: string; from: "message" | "guest" } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [activeOutlineKey, setActiveOutlineKey] = useState<string | null>(null);
  const virtualListRef = useRef<VirtualListApi | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const stickRef = useRef(new StickToEnd());
  const handRef = useRef(0);
  const timelineScroll = useScrollAreaContainer<HTMLDivElement>({
    guttersPosition: "absolute",
    orientation: "vertical",
    size: "small",
  });

  useEffect(() => {
    stickRef.current.stuck = true;
    setAtBottom(true);
    setPendingLink(null);
    setActiveOutlineKey(null);
    virtualListRef.current?.scrollTo({ position: "bottom", behavior: "instant" });
  }, [chatId]);

  useEffect(() => {
    if (
      focusSeq &&
      role === "you" &&
      typeof window !== "undefined" &&
      window.matchMedia?.("(hover: hover) and (pointer: fine)").matches
    ) {
      inputRef.current?.focus();
    }
  }, [focusSeq, role]);

  const displayedMessages = useMemo(() => {
    if (!optimistic || optimistic.chatId !== chatId) return messages;
    const echoed = messages
      .slice(optimistic.priorCount)
      .some((m) => m.role === CHAT_ROLE.USER && m.content === optimistic.user.content);
    return echoed ? messages : [...messages, optimistic.user, optimistic.assistant];
  }, [chatId, messages, optimistic]);

  const busy = useMemo(
    () => displayedMessages.some((m) => m.role === CHAT_ROLE.ASSISTANT && m.streaming),
    [displayedMessages],
  );

  const outlineItems = useMemo<readonly OutlineItem[]>(() => {
    let turnNum = 0;
    return displayedMessages.map((m) => {
      if (m.role === CHAT_ROLE.USER) turnNum += 1;
      const summary = summarizeOutlineText(m);
      const badge = m.role === CHAT_ROLE.ASSISTANT ? formatModelBadge(m.provider, m.model) : null;
      return {
        key: m.id,
        label: summary,
        textValue: summary,
        meta: m.role === CHAT_ROLE.USER ? `#${turnNum}` : (badge?.label ?? clock.format(m.createdAt)),
        emphasized: m.role === CHAT_ROLE.USER,
        depth: m.role === CHAT_ROLE.ASSISTANT ? 1 : 0,
        tooltip:
          m.role === CHAT_ROLE.USER
            ? m.content.slice(0, 140)
            : `${badge ? `${badge.label} · ` : ""}${clock.format(m.createdAt)}`,
      };
    });
  }, [displayedMessages]);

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

  const reportStick = useCallback(() => {
    const stuck = stickRef.current.stuck;
    setAtBottom((prev) => (prev === stuck ? prev : stuck));
  }, []);

  const follow = useCallback(() => {
    const el = virtualListRef.current?.listElRef.current;
    if (!el) return;
    const to = stickRef.current.onContent(el);
    if (to !== null && Math.abs(el.scrollTop - to) > 1) {
      virtualListRef.current?.scrollTo({ position: "bottom", behavior: "instant" });
    }
    reportStick();
    syncOutlineFromScroll();
  }, [reportStick, syncOutlineFromScroll]);

  const scrollToEnd = useCallback(() => {
    const el = virtualListRef.current?.listElRef.current;
    if (!el) return;
    stickRef.current.toEnd(el);
    virtualListRef.current?.scrollTo({ position: "bottom", behavior: "smooth" });
    reportStick();
  }, [reportStick]);

  useLayoutEffect(follow, [follow, displayedMessages, chatId]);

  const markReaderScroll = useCallback(() => {
    handRef.current = Math.max(handRef.current, performance.now() + 700);
  }, []);

  const handleTimelinePointerDown = useCallback((e: PointerEvent<HTMLDivElement>) => {
    const el = virtualListRef.current?.listElRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (e.clientX >= rect.right - 20) {
      handRef.current = Math.max(handRef.current, performance.now() + 1200);
    }
  }, []);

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

  const sendText = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || !authenticated || !chatId || busy || sending) return;
      const now = Date.now();
      const echoId = `pending-${now}-${Math.random().toString(36).slice(2, 7)}`;
      const delivery = streaming ? DELIVERY_MODE.STREAM : DELIVERY_MODE.ONESHOT;
      setSending(true);
      setDraft("");
      stickRef.current.stuck = true;
      setAtBottom(true);
      setOptimistic({
        chatId,
        priorCount: messages.length,
        user: {
          id: `${echoId}-u`,
          role: CHAT_ROLE.USER,
          author: actorName,
          designSystem,
          content: text,
          createdAt: now,
        },
        assistant: {
          id: `${echoId}-a`,
          role: CHAT_ROLE.ASSISTANT,
          content: "",
          designSystem,
          provider: activeModelEntry?.provider ?? connProvider ?? undefined,
          model: activeModelEntry ? activeModelEntry.model : connModel,
          streaming: true,
          status: MESSAGE_STATUS.STREAMING,
          delivery,
          createdAt: now,
        },
      });
      try {
        await client.sendMessage(chatId, {
          text,
          author: actorName,
          delivery,
          designSystem,
          ...(chatModel ? { model: chatModel } : {}),
        });
        setOptimistic((prev) => (prev?.chatId === chatId ? null : prev));
        virtualListRef.current?.scrollTo({ position: "bottom", behavior: "instant" });
      } catch (err) {
        setOptimistic((prev) => (prev?.chatId === chatId ? null : prev));
        setDraft((prev) => (prev === "" ? text : prev));
        toast.error("Could not send message", {
          description: err instanceof Error ? err.message : "Server unreachable",
        });
      } finally {
        setSending(false);
      }
    },
    [
      activeModelEntry,
      actorName,
      busy,
      chatId,
      chatModel,
      client,
      connModel,
      connProvider,
      designSystem,
      messages.length,
      sending,
      streaming,
      authenticated,
    ],
  );

  const handleDraftFromSurface = useCallback((text: string) => {
    setDraft(text);
    inputRef.current?.focus();
    toast.info("Draft placed in composer", { description: "Edit it or press Enter to send." });
  }, []);

  const handleSubmitCardOp = useCallback(
    async (
      surfaceId: string,
      op: SharedOpRequest,
      msgDs: WireMessage["designSystem"],
    ): Promise<SubmitOpResponse> => {
      const res = await client.submitSurfaceOp(chatId, surfaceId, {
        op,
        actor: { ...actor, name: actorName },
        designSystem: msgDs ?? DESIGN_SYSTEM_ID.PIKA,
      });
      if (res.ok && res.wakeMessage) {
        stickRef.current.stuck = true;
        setAtBottom(true);
        virtualListRef.current?.scrollTo({ position: "bottom", behavior: "instant" });
      }
      return res;
    },
    [actor, actorName, chatId, client],
  );

  const disabled = !authenticated || !chatId || connLink !== "live";
  const canSend = !disabled && !busy && !sending && draft.trim().length > 0;

  const formatDayDivider = useCallback((ts: number): string => {
    const d = new Date(ts);
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const msgDayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((todayStart - msgDayStart) / 86_400_000);
    if (diffDays === 0) return "Today";
    if (diffDays === 1) return "Yesterday";
    return dayFormat.format(ts);
  }, []);

  const dayDividerCacheRef = useRef<{ sig: string; ids: ReadonlySet<string> }>({
    sig: "",
    ids: new Set(),
  });
  const dayDividerIds = useMemo<ReadonlySet<string>>(() => {
    const ids: string[] = [];
    let prevDay = "";
    for (let i = 0; i < displayedMessages.length; i += 1) {
      const m = displayedMessages[i]!;
      const curDay = formatLocalIsoDate(m.createdAt);
      if (i === 0 || curDay !== prevDay) {
        ids.push(m.id);
        prevDay = curDay;
      }
    }
    const sig = ids.join("\0");
    if (dayDividerCacheRef.current.sig === sig) {
      return dayDividerCacheRef.current.ids;
    }
    const next = new Set(ids);
    dayDividerCacheRef.current = { sig, ids: next };
    return next;
  }, [displayedMessages]);

  const renderMessageRow = useCallback(
    ({ item: m, domRef, style }: VirtualListItemRenderProps<WireMessage> & { key: string | undefined }) => {
      const showDayDivider = dayDividerIds.has(m.id);
      return (
        <div ref={domRef} style={style} className="chat-vrow">
          <div className="chat-column">
            {showDayDivider ? (
              <div className="chat-date-divider">
                <Separator />
                <time dateTime={formatLocalIsoDate(m.createdAt)}>
                  {formatDayDivider(m.createdAt)}
                </time>
                <Separator />
              </div>
            ) : null}
            <MessageRow
              message={m}
              chatId={chatId}
              actor={actor}
              actorName={actorName}
              anonymityMode={anonymityMode}
              pikaTheme={pikaTheme}
              themeMode={themeMode}
              debugMode={debugMode}
              inspectedCardKey={inspectedCardKey}
              onInspectCard={onInspectCard}
              authenticated={authenticated}
              connLink={connLink}
              busy={busy}
              cardSnapshots={cardSnapshots}
              client={client}
              onSubmitCardOp={handleSubmitCardOp}
              onDraft={handleDraftFromSurface}
              onPendingLink={setPendingLink}
            />
          </div>
        </div>
      );
    },
    [
      actor,
      actorName,
      anonymityMode,
      authenticated,
      busy,
      cardSnapshots,
      chatId,
      client,
      connLink,
      dayDividerIds,
      debugMode,
      formatDayDivider,
      handleDraftFromSurface,
      handleSubmitCardOp,
      inspectedCardKey,
      onInspectCard,
      pikaTheme,
      themeMode,
    ],
  );

  const listHeader = useMemo(() => {
    if (displayedMessages.length === 0) return null;
    return (
      <div className="chat-column">
        <div className="chat-start">Beginning of {chatTitle}</div>
      </div>
    );
  }, [chatTitle, displayedMessages.length]);

  const emptyState = useMemo(
    () => (
      <ChannelEmptyState
        chatTitle={chatTitle}
        authenticated={authenticated}
        chatId={chatId}
        disabled={disabled}
        busy={busy}
        onSendPrompt={(prompt) => void sendText(prompt)}
      />
    ),
    [busy, chatId, chatTitle, disabled, sendText, authenticated],
  );

  return (
    <section className="chat-pane" data-role={role} aria-label={actorName} data-testid={`channel-pane-${role}`}>
      {split ? (
        <div className="chat-pane-title">
          {role === "you" ? (
            <>
              <strong>You</strong>
              <Tag size="tiny" type="primary" bordered={false}>
                Creator
              </Tag>
              <span className="chat-pane-subtitle">Full access · can end polls and edit</span>
            </>
          ) : (
            <>
              <strong>Second viewer</strong>
              {onChangeActorPreset ? (
                <Select<"member" | "guest" | "agent">
                  aria-label="Second viewer role"
                  size="small"
                  consistentMenuWidth={false}
                  className="chat-viewer-role-select"
                  options={VIEWER_ROLE_OPTIONS}
                  value={effectivePreset === "guest" || effectivePreset === "agent" ? effectivePreset : "member"}
                  onUpdateValue={(val) => {
                    if (val === "member" || val === "guest" || val === "agent") onChangeActorPreset(val);
                  }}
                />
              ) : null}
              <span className="chat-pane-subtitle">Synced in real time</span>
            </>
          )}
        </div>
      ) : null}

      <div
        {...timelineScroll.frameProps}
        className={`${timelineScroll.frameProps.className} chat-timeline`}
        onPointerDown={handleTimelinePointerDown}
      >
        <VirtualList<WireMessage>
          componentRef={virtualListRef}
          domRef={timelineScroll.containerProps.ref}
          className={`${timelineScroll.containerProps.className} chat-vlist`}
          style={timelineScroll.containerProps.style}
          sessionId={chatId || "empty"}
          items={displayedMessages}
          getKey={getMessageKey}
          itemMinSize={72}
          itemEstimatedSize={220}
          itemResizable
          showScrollbar={false}
          paddingTop={8}
          paddingBottom={24}
          keepAnchorOnItemsChange
          header={listHeader}
          empty={emptyState}
          emptyAlign="center"
          onContentResize={() => {
            timelineScroll.measure();
            follow();
          }}
          onScroll={handleListScroll}
          onWheel={markReaderScroll}
          onTouchMove={markReaderScroll}
          onKeyDown={markReaderScroll}
        >
          {renderMessageRow}
        </VirtualList>
        <ScrollAreaGutters {...timelineScroll.guttersProps} />

        {!debugMode && !split && outlineItems.length >= 2 ? (
          <div className="chat-outline-dock">
            <Outline
              items={outlineItems}
              value={activeOutlineKey ?? outlineItems.at(-1)?.key ?? null}
              placement="right"
              maxVisibleItems={10}
              onSelect={(key) => {
                setActiveOutlineKey(key);
                stickRef.current.stuck = false;
                setAtBottom(false);
                virtualListRef.current?.scrollTo({
                  key,
                  align: "start",
                  behavior: "smooth",
                  scrollMarginTop: 12,
                });
              }}
            />
          </div>
        ) : null}

        {!atBottom ? (
          <div className="chat-jump">
            <Button
              attrType="button"
              size="small"
              icon={<ArrowDownIcon size={14} />}
              onClick={scrollToEnd}
            >
              Back to bottom
            </Button>
          </div>
        ) : null}
      </div>

      <ChannelComposer
        inputRef={inputRef}
        connLink={connLink}
        activeModelBadge={activeModelBadge}
        draft={draft}
        onChangeDraft={setDraft}
        disabled={disabled}
        busy={busy}
        canSend={canSend}
        pendingLink={pendingLink}
        onDismissPendingLink={() => setPendingLink(null)}
        onSubmit={() => void sendText(draft)}
        onStop={() => void client.stopTurn(chatId)}
      />
    </section>
  );
}
