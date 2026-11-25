import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import {
  Avatar,
  AvatarBadge,
  AvatarFallback,
  AvatarImage,
  Badge,
  Banner,
  BannerAction,
  BannerDescription,
  BannerTitle,
  Button,
  Composer,
  ComposerActions,
  ComposerInput,
  ComposerMeta,
  ComposerRoot,
  ComposerSubmit,
  ComposerToolbar,
  EmptyState,
  EmptyStateContent,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
  MessageItem,
  MessageItemAvatarSlot,
  MessageItemBody,
  MessageItemContent,
  MessageItemHeader,
  MessageItemInlineStatus,
  MessageItemSender,
  MessageItemSenderBadges,
  MessageItemSenderGroup,
  MessageItemTime,
  MessageList,
  MessageListDateDivider,
  MessageListNotice,
  Switch,
  toast,
} from "@botiverse/raft-ui";
import { RAFT_UI_COMPONENTS } from "@sprout/catalog-raft-ui";
import { Sprout, SproutTree } from "@sprout/react";
import type { ChatSendPayload, ComponentMap, Diagnostic, JsonValue, SurfaceFrame } from "@sprout/react";
import { DESIGN_SYSTEM_META, PIKA_COMPONENTS, PikaSurfaceHost } from "../pikaCatalog";
import type { DesignSystemId } from "../pikaCatalog";
import { StickToEnd, applyChunk, applyDone, mergeSnapshot, upsertMessage } from "./chatSync";
import type { ServerSnapshot, WireMessage } from "./chatSync";
import { AGENT_AVATAR, AlertIcon, ArrowDownIcon, ChevronIcon, ReplyIcon, SendIcon, SproutIcon, StopIcon } from "./icons";
import { CopyButton, Markdown } from "./Markdown";
import { plainText, toMarkdownAst } from "./markdown";

export const CHANNEL_NAME = "generative-ui";
export type { WireMessage } from "./chatSync";

const WS_IDLE_TIMEOUT_MS = 45_000;
const WS_PING_TIMEOUT_MS = 5_000;
const FALLBACK_POLL_INTERVAL_MS = 1000;
const FALLBACK_STALE_WS_MS = 1500;

export interface ConnectionInfo {
  link: "connecting" | "live" | "offline" | "no-token";
  provider: string | null;
  model: string | null;
  hasToken: boolean;
}

interface ParsedSegment {
  kind: "text" | "sprout";
  content: string;
  closed: boolean;
}

const SUGGESTIONS = [
  "A lunch poll for the team",
  "A mortgage calculator with sliders for rate and term",
  "A CSS Grid & SVG latency dashboard",
  "A release checklist I can tick off",
] as const;

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "medium" });
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

function parseMessageContent(text: string): ParsedSegment[] {
  const segments: ParsedSegment[] = [];
  const fenceOpen = /```(?:tsx\s+sprout|jsx\s+sprout|sprout|genui)[^\n]*\n/g;
  let cursor = 0;
  for (const match of text.matchAll(fenceOpen)) {
    const start = match.index;
    if (start < cursor) continue;
    if (start > cursor) segments.push({ kind: "text", content: text.slice(cursor, start), closed: true });
    const codeStart = start + match[0].length;
    const closeIdx = text.indexOf("\n```", codeStart);
    if (closeIdx >= 0) {
      segments.push({ kind: "sprout", content: text.slice(codeStart, closeIdx), closed: true });
      cursor = closeIdx + 4;
    } else {
      segments.push({ kind: "sprout", content: text.slice(codeStart), closed: false });
      cursor = text.length;
    }
  }
  if (cursor < text.length) segments.push({ kind: "text", content: text.slice(cursor), closed: true });
  return segments;
}

function componentsFor(ds: DesignSystemId): ComponentMap | undefined {
  if (ds === "pika") return PIKA_COMPONENTS;
  if (ds === "open") return undefined;
  return RAFT_UI_COMPONENTS;
}

function SproutCardBlock({
  surfaceId,
  source,
  designSystem,
  building,
  tolerantStreaming,
  sharedState,
  onSharedStateChange,
  onDraft,
  onSend,
  onOpenLink,
}: {
  surfaceId: string;
  source: string;
  designSystem: DesignSystemId;
  building: boolean;
  tolerantStreaming: boolean;
  sharedState?: Record<string, JsonValue>;
  onSharedStateChange(next: Record<string, JsonValue>): void;
  onDraft(text: string): void;
  onSend(payload: ChatSendPayload): void;
  onOpenLink(url: string): void;
}): ReactNode {
  const [frame, setFrame] = useState<SurfaceFrame | null>(null);
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [showSnapshot, setShowSnapshot] = useState(false);
  const components = componentsFor(designSystem);
  const dsMeta = DESIGN_SYSTEM_META[designSystem];

  const cardNode = (
    <Sprout
      source={source}
      streaming={tolerantStreaming}
      components={components}
      sharedState={sharedState}
      onSharedStateChange={onSharedStateChange}
      onDraft={onDraft}
      onSend={onSend}
      onOpenLink={onOpenLink}
      label={
        <span className="chat-frame-label">
          <span>Generated interface</span>
          <span>{dsMeta.badge}</span>
          {building ? <span className="chat-building">Building…</span> : null}
        </span>
      }
      onFrame={setFrame}
      onDiagnostics={setDiagnostics}
    />
  );

  const snapshotNode = showSnapshot && frame ? (
    <SproutTree
      frame={frame}
      components={components}
      readOnly
      label={`Static read-only snapshot · ${dsMeta.badge} (@sprout/react/tree)`}
    />
  ) : null;

  return (
    <div className="chat-block" data-building={building ? "" : undefined} data-design-system={designSystem} data-testid="sprout-block">
      {designSystem === "pika" ? <PikaSurfaceHost>{cardNode}</PikaSurfaceHost> : cardNode}
      <div className="chat-block-foot">
        <details className="chat-details">
          <summary>
            <ChevronIcon width={12} height={12} className="chat-details-chevron" />
            <span>
              Details · {dsMeta.badge}
              {frame ? ` · ${frame.stats.nodes} nodes · rev ${frame.revision}` : ""}
              {diagnostics.length > 0 ? ` · ${diagnostics.length} notice${diagnostics.length === 1 ? "" : "s"}` : ""}
            </span>
          </summary>
          <div className="chat-details-body">
            <dl>
              <div>
                <dt>Host DS</dt>
                <dd>{dsMeta.label} ({dsMeta.subtitle})</dd>
              </div>
              <div>
                <dt>Surface</dt>
                <dd>{surfaceId}</dd>
              </div>
              {frame ? (
                <div>
                  <dt>Tree</dt>
                  <dd>{frame.stats.nodes} nodes, max depth {frame.stats.maxDepth}, revision {frame.revision}</dd>
                </div>
              ) : null}
            </dl>
            {diagnostics.length > 0 ? (
              <div className="chat-details-log">
                <b>Diagnostics</b>
                {diagnostics.map((d, i) => (
                  // oxlint-disable-next-line react/no-array-index-key -- Static diagnostic list for current frame.
                  <div key={i}>[{d.code}] {d.message}</div>
                ))}
              </div>
            ) : null}
            {frame ? (
              <div>
                <Button type="button" variant="outline" size="sm" onClick={() => setShowSnapshot((v) => !v)}>
                  {showSnapshot ? "Hide read-only snapshot" : "Preview zero-QuickJS snapshot"}
                </Button>
              </div>
            ) : null}
            {snapshotNode ? (designSystem === "pika" ? <PikaSurfaceHost>{snapshotNode}</PikaSurfaceHost> : snapshotNode) : null}
            <div className="chat-codeblock">
              <div className="chat-codeblock-head">
                <span>tsx sprout</span>
                <CopyButton text={() => source} />
              </div>
              <pre className="chat-code"><code>{source}</code></pre>
            </div>
          </div>
        </details>
      </div>
    </div>
  );
}

export interface ChannelPaneProps {
  role: "you" | "mate";
  token: string;
  designSystem: DesignSystemId;
  split: boolean;
  streaming: boolean;
  onStreaming(on: boolean): void;
  onConnection?(info: ConnectionInfo): void;
}

export function ChannelPane({ role, token, designSystem, split, streaming, onStreaming, onConnection }: ChannelPaneProps): ReactNode {
  const actorName = role === "you" ? "You" : "Teammate";
  const [messages, setMessages] = useState<WireMessage[]>([]);
  const [optimistic, setOptimistic] = useState<{ user: WireMessage; assistant: WireMessage } | null>(null);
  const [surfaceStates, setSurfaceStates] = useState<Record<string, Record<string, JsonValue>>>({});
  const [conn, setConn] = useState<ConnectionInfo>({
    link: token ? "connecting" : "no-token",
    provider: null,
    model: null,
    hasToken: Boolean(token),
  });
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [pendingLink, setPendingLink] = useState<{ url: string; from: "message" | "guest" } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const listRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const lastWsEventRef = useRef(0);
  const stickRef = useRef(new StickToEnd());
  const handRef = useRef(0);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  useEffect(() => {
    onConnection?.(conn);
  }, [conn, onConnection]);

  useEffect(() => {
    if (!token) {
      setConn({ link: "no-token", provider: null, model: null, hasToken: false });
      return;
    }
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let pongTimer: ReturnType<typeof setTimeout> | null = null;

    const clearSocketTimers = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (pongTimer !== null) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
    };

    const scheduleReconnect = (delayMs: number) => {
      if (closed || retryTimer !== null) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delayMs);
    };

    const armIdleWatchdog = (socket: WebSocket) => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (closed || ws !== socket) return;
        socket.close();
      }, WS_IDLE_TIMEOUT_MS);
    };

    const applySnapshot = (data: ServerSnapshot) => {
      setMessages((prev) => mergeSnapshot(prev, data.messages));
      setSurfaceStates(data.surfaceStates);
      setConn({ link: "live", provider: data.provider, model: data.model, hasToken: true });
    };

    const openSocket = () => {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${proto}//${window.location.host}/api/ws?token=${encodeURIComponent(token)}`);
      ws = socket;

      socket.onopen = () => {
        if (closed || ws !== socket) {
          socket.close();
          return;
        }
        lastWsEventRef.current = Date.now();
        armIdleWatchdog(socket);
      };

      socket.onmessage = (ev) => {
        if (closed || ws !== socket) return;
        lastWsEventRef.current = Date.now();
        if (pongTimer !== null) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
        armIdleWatchdog(socket);

        const event = JSON.parse(String(ev.data)) as {
          type: string;
          message?: WireMessage;
          messages?: WireMessage[];
          surfaceStates?: Record<string, Record<string, JsonValue>>;
          provider?: string;
          model?: string | null;
          id?: string;
          delta?: string;
          offset?: number;
          content?: string;
          status?: WireMessage["status"];
          error?: string;
          surfaceId?: string;
          state?: Record<string, JsonValue>;
        };
        if (event.type === "hello" && Array.isArray(event.messages)) {
          applySnapshot({
            messages: event.messages,
            surfaceStates: event.surfaceStates ?? {},
            provider: event.provider ?? "live",
            model: event.model ?? null,
          });
        } else if (event.type === "beat" || event.type === "pong") {
          // Keepalive acknowledged; idle watchdog already refreshed above.
        } else if (event.type === "message" && event.message) {
          setMessages((prev) => upsertMessage(prev, event.message!));
        } else if (event.type === "chunk" && event.id && event.delta) {
          setMessages((prev) => applyChunk(prev, event.id!, event.delta!, event.offset));
        } else if (event.type === "done" && event.id) {
          setMessages((prev) => applyDone(prev, event.id!, event.status, event.error, event.content));
        } else if (event.type === "state" && event.surfaceId && event.state) {
          setSurfaceStates((prev) => ({ ...prev, [event.surfaceId!]: event.state! }));
        } else if (event.type === "reset") {
          setMessages([]);
          setSurfaceStates({});
          setOptimistic(null);
        }
      };

      socket.onerror = () => {
        if (closed || ws !== socket) return;
        socket.close();
      };

      socket.onclose = () => {
        if (ws === socket) {
          clearSocketTimers();
          ws = null;
        }
        if (closed) return;
        setConn((prev) => ({ ...prev, link: "offline" }));
        scheduleReconnect(1500);
      };
    };

    const connect = () => {
      if (closed) return;
      if (ws) {
        const prevWs = ws;
        ws = null;
        clearSocketTimers();
        prevWs.close();
      }
      setConn((prev) => (prev.link === "live" ? prev : { ...prev, link: "connecting", hasToken: true }));
      const headers = { Authorization: `Bearer ${token}` };
      void fetch("/api/state", { headers })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((data: ServerSnapshot) => {
          if (closed) return;
          applySnapshot(data);
          openSocket();
        })
        .catch(() => {
          if (closed) return;
          setConn((prev) => ({ ...prev, link: "offline" }));
          scheduleReconnect(2000);
        });
    };

    const probeConnection = () => {
      if (closed) return;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (retryTimer !== null) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        connect();
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        const socket = ws;
        try {
          socket.send(JSON.stringify({ type: "ping" }));
          if (pongTimer !== null) clearTimeout(pongTimer);
          pongTimer = setTimeout(() => {
            if (closed || ws !== socket) return;
            socket.close();
          }, WS_PING_TIMEOUT_MS);
        } catch {
          socket.close();
        }
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") probeConnection();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", probeConnection);

    connect();
    return () => {
      closed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", probeConnection);
      if (retryTimer !== null) clearTimeout(retryTimer);
      clearSocketTimers();
      ws?.close();
    };
  }, [token]);

  const displayedMessages = useMemo(() => {
    if (!optimistic) return messages;
    const echoed = messages.some(
      (m) => m.role === "user" && m.content === optimistic.user.content && m.createdAt >= optimistic.user.createdAt - 5000,
    );
    return echoed ? messages : [...messages, optimistic.user, optimistic.assistant];
  }, [messages, optimistic]);

  const busy = useMemo(
    () => displayedMessages.some((m) => m.role === "assistant" && m.streaming),
    [displayedMessages],
  );

  // Fallback sync while a turn is streaming: if the WebSocket dropped silently or is still upgrading,
  // poll /api/state until WS traffic resumes or the turn finishes so updates never stall.
  useEffect(() => {
    if (!token || !busy) return;
    let cancelled = false;
    const poll = setInterval(() => {
      if (cancelled || Date.now() - lastWsEventRef.current < FALLBACK_STALE_WS_MS) return;
      void fetch("/api/state", { headers: { Authorization: `Bearer ${token}` } })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: ServerSnapshot | null) => {
          if (cancelled || !data) return;
          setMessages((prev) => mergeSnapshot(prev, data.messages));
          setSurfaceStates(data.surfaceStates);
        })
        .catch(() => {});
    }, FALLBACK_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(poll);
    };
  }, [token, busy]);

  const reportStick = useCallback(() => {
    const stuck = stickRef.current.stuck;
    setAtBottom((prev) => (prev === stuck ? prev : stuck));
  }, []);

  const follow = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const to = stickRef.current.onContent(el);
    if (to !== null && Math.abs(el.scrollTop - to) > 1) {
      el.scrollTo({ top: to, behavior: "instant" });
    }
    reportStick();
  }, [reportStick]);

  const scrollToEnd = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: stickRef.current.toEnd(el), behavior: "instant" });
    reportStick();
  }, [reportStick]);

  useLayoutEffect(follow, [follow, displayedMessages]);

  const observeScrollTarget = useCallback(
    (element: HTMLDivElement | null, which: "list" | "content") => {
      if (which === "list") listRef.current = element;
      else contentRef.current = element;
      if (typeof ResizeObserver === "undefined") return;
      resizeObserverRef.current ??= new ResizeObserver(() => follow());
      resizeObserverRef.current.disconnect();
      if (listRef.current) resizeObserverRef.current.observe(listRef.current);
      if (contentRef.current) resizeObserverRef.current.observe(contentRef.current);
      follow();
    },
    [follow],
  );

  const setList = useCallback((el: HTMLDivElement | null) => observeScrollTarget(el, "list"), [observeScrollTarget]);
  const setContent = useCallback((el: HTMLDivElement | null) => observeScrollTarget(el, "content"), [observeScrollTarget]);

  useEffect(() => () => resizeObserverRef.current?.disconnect(), []);

  const markReaderScroll = useCallback(() => {
    handRef.current = Math.max(handRef.current, performance.now() + 700);
  }, []);

  const handleTimelinePointerDown = useCallback((event: { target: EventTarget | null }) => {
    if (event.target instanceof Node && contentRef.current?.contains(event.target)) return;
    handRef.current = Infinity;
    window.addEventListener("pointerup", () => { handRef.current = performance.now() + 700; }, { once: true });
  }, []);

  const authHeaders = useMemo(
    () => ({ "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }),
    [token],
  );

  const sendText = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || !token || busy || sending) return;
      const now = Date.now();
      const echoId = `pending-${now}-${Math.random().toString(36).slice(2, 7)}`;
      setSending(true);
      setDraft("");
      stickRef.current.stuck = true;
      setAtBottom(true);
      setOptimistic({
        user: { id: `${echoId}-u`, role: "user", author: actorName, designSystem, content: text, createdAt: now },
        assistant: {
          id: `${echoId}-a`,
          role: "assistant",
          content: "",
          designSystem,
          streaming: true,
          status: "streaming",
          delivery: streaming ? "stream" : "oneshot",
          createdAt: now,
        },
      });
      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ text, author: actorName, delivery: streaming ? "stream" : "oneshot", designSystem }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload = (await res.json()) as { userMessage?: WireMessage; assistantMessage?: WireMessage };
        setMessages((prev) => {
          let next = prev;
          if (payload.userMessage) next = upsertMessage(next, payload.userMessage);
          if (payload.assistantMessage) next = upsertMessage(next, payload.assistantMessage);
          return next;
        });
        setOptimistic(null);
        scrollToEnd();
      } catch (err) {
        setOptimistic(null);
        setDraft((prev) => (prev === "" ? text : prev));
        toast.error("Could not send message", {
          description: err instanceof Error ? err.message : "Server unreachable",
        });
      } finally {
        setSending(false);
      }
    },
    [actorName, authHeaders, busy, designSystem, scrollToEnd, sending, streaming, token],
  );

  const stopTurn = useCallback(async () => {
    await fetch("/api/stop", { method: "POST", headers: authHeaders }).catch(() => {});
  }, [authHeaders]);

  const syncSurfaceState = useCallback(
    (surfaceId: string, next: Record<string, JsonValue>) => {
      setSurfaceStates((prev) => ({ ...prev, [surfaceId]: next }));
      void fetch(`/api/surfaces/${encodeURIComponent(surfaceId)}/state`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ state: next }),
      });
    },
    [authHeaders],
  );

  const sendSurfaceAction = useCallback(
    (surfaceId: string, payload: ChatSendPayload, surfaceDs: DesignSystemId) => {
      stickRef.current.stuck = true;
      setAtBottom(true);
      void fetch(`/api/surfaces/${encodeURIComponent(surfaceId)}/send`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ ...payload, author: actorName, designSystem: surfaceDs }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((res: { userMessage?: WireMessage; assistantMessage?: WireMessage } | null) => {
          if (!res) return;
          setMessages((prev) => {
            let next = prev;
            if (res.userMessage) next = upsertMessage(next, res.userMessage);
            if (res.assistantMessage) next = upsertMessage(next, res.assistantMessage);
            return next;
          });
          scrollToEnd();
        })
        .catch(() => {});
    },
    [actorName, authHeaders, scrollToEnd],
  );

  const handleDraftFromSurface = useCallback((text: string) => {
    setDraft(text);
    inputRef.current?.focus();
    toast.info("Draft placed in composer", { description: "Edit it or press Enter to send." });
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void sendText(draft);
  };

  const disabled = !token || conn.link !== "live";
  const canSend = !disabled && !busy && !sending && draft.trim().length > 0;
  const firstMsg = displayedMessages[0];

  return (
    <section className="chat-pane" aria-label={actorName} data-testid={`channel-pane-${role}`}>
      {split ? (
        <div className="chat-pane-title">
          <b>{actorName}</b>
          <span>Separate live client — shared state and messages stay in sync</span>
        </div>
      ) : null}

      <div className="chat-timeline" onPointerDown={handleTimelinePointerDown}>
        <MessageList
          ref={setList}
          className="h-full"
          onWheel={markReaderScroll}
          onTouchMove={markReaderScroll}
          onKeyDown={markReaderScroll}
          onScroll={(e) => {
            stickRef.current.onScroll(e.currentTarget, performance.now() < handRef.current);
            reportStick();
          }}
        >
          <div className="chat-column" ref={setContent}>
            {displayedMessages.length === 0 ? (
              <EmptyState className="chat-empty">
                <EmptyStateContent>
                  <EmptyStateIcon><SproutIcon width={24} height={24} /></EmptyStateIcon>
                  <EmptyStateTitle>This is the start of #{CHANNEL_NAME}</EmptyStateTitle>
                  <EmptyStateDescription>
                    Ask for a small tool and the agent answers with a working interface right inside its message — full HTML/CSS/SVG + Raft UI components, synced live across viewers.
                  </EmptyStateDescription>
                </EmptyStateContent>
              </EmptyState>
            ) : (
              <>
                <div className="chat-start"><MessageListNotice>Beginning of #{CHANNEL_NAME}</MessageListNotice></div>
                {firstMsg ? (
                  <MessageListDateDivider>
                    <time dateTime={new Date(firstMsg.createdAt).toISOString().slice(0, 10)}>
                      {dayFormat.format(firstMsg.createdAt)}
                    </time>
                  </MessageListDateDivider>
                ) : null}
              </>
            )}

            {displayedMessages.map((m) => {
              if (m.role === "user") {
                const name = m.author ?? "You";
                const initials = name.slice(0, 2).toUpperCase();
                return (
                  <MessageItem key={m.id} data-testid="message" data-kind="user">
                    <MessageItemAvatarSlot>
                      <Avatar size="md" type="human"><AvatarFallback>{initials}</AvatarFallback></Avatar>
                    </MessageItemAvatarSlot>
                    <MessageItemContent>
                      <MessageItemHeader>
                        <MessageItemSenderGroup><MessageItemSender>{name}</MessageItemSender></MessageItemSenderGroup>
                        <MessageItemTime dateTime={new Date(m.createdAt).toISOString()} title={fullDate.format(m.createdAt)}>
                          {clock.format(m.createdAt)}
                        </MessageItemTime>
                      </MessageItemHeader>
                      <MessageItemBody>
                        <div style={{ whiteSpace: "pre-wrap" }}>{m.content}</div>
                      </MessageItemBody>
                    </MessageItemContent>
                  </MessageItem>
                );
              }

              const open = Boolean(m.streaming);
              const segments = parseMessageContent(m.content);
              const proseAll = segments.filter((s) => s.kind === "text").map((s) => s.content).join("\n").trim();
              const statusWord = open
                ? m.delivery === "oneshot"
                  ? "Working…"
                  : "Writing…"
                : m.status === "stopped"
                  ? "Stopped"
                  : m.status === "error"
                    ? "Failed"
                    : null;

              return (
                <MessageItem key={m.id} data-testid="message" data-kind="agent">
                  <MessageItemAvatarSlot>
                    <Avatar size="md" type="agent">
                      <AvatarImage src={AGENT_AVATAR} alt="" />
                      <AvatarFallback>S</AvatarFallback>
                      {open ? <AvatarBadge presence="busy" role="img" aria-label="Working" /> : null}
                    </Avatar>
                  </MessageItemAvatarSlot>
                  <MessageItemContent>
                    <MessageItemHeader>
                      <MessageItemSenderGroup>
                        <MessageItemSender>Sprout agent</MessageItemSender>
                        <MessageItemSenderBadges><Badge appearance="outline">agent</Badge></MessageItemSenderBadges>
                      </MessageItemSenderGroup>
                      <MessageItemTime dateTime={new Date(m.createdAt).toISOString()} title={fullDate.format(m.createdAt)}>
                        {clock.format(m.createdAt)}
                      </MessageItemTime>
                      {statusWord ? <MessageItemInlineStatus>{statusWord}</MessageItemInlineStatus> : null}
                    </MessageItemHeader>
                    <MessageItemBody>
                      <div className="chat-agent-body">
                        {m.actionContext ? (
                          <div className="chat-context">
                            <ReplyIcon width={13} height={13} />
                            <span>
                              Reply to <q>{m.actionContext.action}</q>, pressed by {m.actionContext.actor}
                            </span>
                          </div>
                        ) : null}

                        {open && segments.length === 0 ? (
                          <div className="chat-typing" role="status">
                            <span className="chat-typing-dots" aria-hidden><i /><i /><i /></span>
                            <span className="chat-typing-label">
                              {m.delivery === "oneshot" ? "Working on the whole answer" : "Thinking"}
                            </span>
                          </div>
                        ) : null}

                        {segments.map((seg, idx) =>
                          seg.kind === "text" ? (
                            <Markdown
                              // oxlint-disable-next-line react/no-array-index-key -- Ordered message segments.
                              key={idx}
                              text={seg.content}
                              open={open && idx === segments.length - 1}
                              caret={open && idx === segments.length - 1}
                              onLink={(url) => setPendingLink({ url, from: "message" })}
                            />
                          ) : (
                            <SproutCardBlock
                              key={`${m.id}-${idx}`}
                              surfaceId={`${m.id}-${idx}`}
                              source={seg.content}
                              designSystem={m.designSystem ?? "raft-ui"}
                              building={open && !seg.closed}
                              tolerantStreaming={open || !seg.closed}
                              sharedState={surfaceStates[`${m.id}-${idx}`]}
                              onSharedStateChange={(next) => syncSurfaceState(`${m.id}-${idx}`, next)}
                              onDraft={handleDraftFromSurface}
                              onSend={(payload) => sendSurfaceAction(`${m.id}-${idx}`, payload, m.designSystem ?? "raft-ui")}
                              onOpenLink={(url) => setPendingLink({ url, from: "guest" })}
                            />
                          ),
                        )}

                        {!open && proseAll ? (
                          <div className="chat-actions">
                            <CopyButton label="Copy" text={() => plainText(toMarkdownAst(proseAll)).trim()} />
                          </div>
                        ) : null}

                        {m.status === "stopped" ? (
                          <div className="chat-notice" role="status">
                            <AlertIcon width={14} height={14} />
                            Stopped before the answer was finished.
                          </div>
                        ) : null}
                        {m.status === "error" && m.error ? (
                          <div className="chat-notice" role="status">
                            <AlertIcon width={14} height={14} />
                            The agent could not finish this answer: {m.error}
                          </div>
                        ) : null}
                      </div>
                    </MessageItemBody>
                  </MessageItemContent>
                </MessageItem>
              );
            })}
            <div className="chat-end" aria-hidden />
          </div>
        </MessageList>

        {!atBottom ? (
          <div className="chat-jump">
            <Button type="button" variant="outline" size="md" onClick={scrollToEnd}>
              <ArrowDownIcon width={14} height={14} />
              Jump to latest
            </Button>
          </div>
        ) : null}
      </div>

      <div className="chat-footer">
        <div className="chat-column">
          {pendingLink ? (
            <Banner status="info" size="sm" className="chat-linkbar">
              <BannerTitle>
                {pendingLink.from === "message" ? "Open this link from the agent's message?" : "An interface wants to open a link"}
              </BannerTitle>
              <BannerDescription><code>{pendingLink.url}</code></BannerDescription>
              <BannerAction>
                <Button type="button" variant="ghost" size="md" onClick={() => setPendingLink(null)}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="default"
                  size="md"
                  onClick={() => {
                    window.open(pendingLink.url, "_blank", "noopener,noreferrer");
                    setPendingLink(null);
                  }}
                >
                  Open in new tab
                </Button>
              </BannerAction>
            </Banner>
          ) : null}

          {displayedMessages.length === 0 && token ? (
            <div className="chat-suggestions" data-testid="suggestions">
              {SUGGESTIONS.map((text) => (
                <Button
                  key={text}
                  type="button"
                  variant="outline"
                  size="md"
                  disabled={disabled || busy}
                  onClick={() => void sendText(text)}
                >
                  {text}
                </Button>
              ))}
            </div>
          ) : null}

          <ComposerRoot
            onSubmit={(e) => {
              e.preventDefault();
              void sendText(draft);
            }}
          >
            <Composer>
              <ComposerInput
                ref={inputRef}
                aria-label={`Message #${CHANNEL_NAME}`}
                placeholder={
                  !token
                    ? "Open the page with its #token=… access link to write here"
                    : `Message #${CHANNEL_NAME}`
                }
                data-testid="composer-input"
                value={draft}
                disabled={disabled}
                rows={1}
                onChange={(e) => setDraft(e.currentTarget.value)}
                onKeyDown={handleKeyDown}
              />
              <ComposerToolbar>
                <ComposerActions>
                  <label className="chat-switch" title="Stream tokens progressively as the model writes, or wait for the full answer.">
                    <Switch checked={streaming} onCheckedChange={onStreaming} aria-label="Streaming" />
                    <span>Streaming</span>
                  </label>
                </ComposerActions>
                <ComposerMeta>
                  {busy ? (
                    <Button
                      type="button"
                      variant="default"
                      size="icon-md"
                      aria-label="Stop the answer"
                      title="Stop the answer"
                      onClick={() => void stopTurn()}
                    >
                      <StopIcon width={14} height={14} />
                    </Button>
                  ) : (
                    <ComposerSubmit size="icon-md" aria-label="Send" disabled={!canSend}>
                      <SendIcon />
                    </ComposerSubmit>
                  )}
                </ComposerMeta>
              </ComposerToolbar>
            </Composer>
          </ComposerRoot>

          <div className="chat-reason" aria-live="polite">
            {!token ? (
              <>
                <AlertIcon width={12} height={12} />
                Open this page with the #token=… access link printed by the server to send messages.
              </>
            ) : conn.link === "offline" ? (
              <>
                <AlertIcon width={12} height={12} />
                Reconnecting to demo server…
              </>
            ) : conn.provider === "scripted" ? (
              <span>Scripted server (no model): try asking for a lunch poll or CSS Grid latency dashboard.</span>
            ) : (
              <span>Enter to send · Shift+Enter for a new line{streaming ? "" : " · one-shot answers"}</span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
