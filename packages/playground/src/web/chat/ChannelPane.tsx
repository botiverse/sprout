import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { ThemeProvider as RaftThemeProvider, TooltipProvider as RaftTooltipProvider } from "@botiverse/raft-ui";
import { AttentionDot, Avatar, Banner, Button, Empty, Separator, Switch, Tag, toast } from "@pika-lab/react";
import type { ThemeMode } from "@pika-lab/react";
import { RaftUiHostChrome } from "@sprout/catalog-raft-ui";
import { extractSproutDeclaration } from "@sprout/compiler/extract";
import type { Diagnostic, V2SurfaceFrame } from "@sprout/core";
import { createInitialSnapshot, projectSnapshotForViewer } from "@sprout/protocol";
import type {
  ActorIdentity,
  AnonymityMode,
  SharedOpRequest,
  SharedSnapshot,
  StaticTreeSnapshot,
} from "@sprout/protocol";
import { SproutSecretVaultProvider } from "@sprout/react/registry";
import { SproutStaticView } from "@sprout/react/static";
import { SproutView } from "@sprout/react/view";
import type { SproutViewHandle } from "@sprout/react/view";
import { parseMessageSegments } from "../../shared/parseMessage";
import { DESIGN_SYSTEM_META, PikaSurfaceHost, catalogForDesignSystem } from "../pikaCatalog";
import type { DesignSystemId } from "../pikaCatalog";
import { StickToEnd, formatModelBadge } from "./chatSync";
import type { ModelBadgeInfo, WireChat, WireMessage, WireMessageTiming } from "./chatSync";
import { AGENT_AVATAR, AlertIcon, ArrowDownIcon, ChevronIcon, ReplyIcon, SendIcon, SproutIcon, StopIcon } from "./icons";
import { CopyButton, Markdown } from "./Markdown";
import { plainText, toMarkdownAst } from "./markdown";
import type { PlaygroundClient, SubmitOpResponse } from "./usePlaygroundClient";

const SUGGESTIONS = [
  "给我生成一个交互式学习斐波那契数列的东西",
  "来个今天要做的事情的事务卡片",
  "A lunch poll for the team",
  "Recommend useful Kaze skills",
] as const;

const DS_OPTIONS: readonly DesignSystemId[] = ["pika", "raft-ui", "open"];
const EMPTY_MESSAGES: readonly WireMessage[] = [];
const EMPTY_CARD_SNAPSHOTS: Record<string, SharedSnapshot> = {};

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "medium" });
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

function CardTargetHost({
  designSystem,
  themeMode,
  children,
}: {
  designSystem: DesignSystemId;
  themeMode: ThemeMode;
  children: ReactNode;
}): ReactNode {
  if (designSystem === "pika") {
    return <PikaSurfaceHost themeMode={themeMode}>{children}</PikaSurfaceHost>;
  }
  if (designSystem === "raft-ui") {
    return (
      <RaftThemeProvider defaultMode={themeMode}>
        <RaftTooltipProvider delay={400}>{children}</RaftTooltipProvider>
      </RaftThemeProvider>
    );
  }
  return <>{children}</>;
}

function formatSeconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatTimingSummary(timing?: WireMessageTiming): string | null {
  if (!timing) return null;
  const parts: string[] = [];
  if (typeof timing.firstTokenMs === "number") parts.push(`TTFT ${formatSeconds(timing.firstTokenMs)}`);
  if (typeof timing.firstReasoningMs === "number") parts.push(`thought ${formatSeconds(timing.firstReasoningMs)}`);
  if (typeof timing.totalMs === "number") parts.push(`total ${formatSeconds(timing.totalMs)}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function LiveThinkingBlock({
  reasoning,
  streaming,
  hasAnswer,
  timing,
  startedAt,
}: {
  reasoning?: string;
  streaming: boolean;
  hasAnswer: boolean;
  timing?: WireMessageTiming;
  startedAt: number;
}): ReactNode {
  const [now, setNow] = useState(() => Date.now());
  const activelyThinking = streaming && !hasAnswer;

  useEffect(() => {
    if (!activelyThinking) return;
    const id = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(id);
  }, [activelyThinking]);

  if (!activelyThinking && !reasoning) return null;

  const elapsedMs = Math.max(0, now - startedAt);
  const thoughtText = reasoning?.trim() ?? "";

  if (!thoughtText && activelyThinking) {
    return (
      <div className="chat-typing" role="status">
        <span className="chat-typing-dots" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        <span className="chat-typing-label">Thinking… {formatSeconds(elapsedMs)}</span>
      </div>
    );
  }

  const label = activelyThinking
    ? `Thinking… ${formatSeconds(elapsedMs)}`
    : typeof timing?.firstTokenMs === "number"
      ? `Thought · TTFT ${formatSeconds(timing.firstTokenMs)}`
      : "Thought process";

  return (
    <details className="chat-reasoning" open={activelyThinking} data-active={activelyThinking ? "" : undefined}>
      <summary>
        <ChevronIcon width={12} height={12} className="chat-details-chevron" />
        <span className={activelyThinking ? "chat-typing-label" : undefined}>{label}</span>
      </summary>
      <div className="chat-reasoning-body">{thoughtText}</div>
    </details>
  );
}

function SproutCardBlock({
  surfaceId,
  source,
  designSystem,
  modelBadge,
  timing,
  themeMode,
  building,
  tolerantStreaming,
  actor,
  anonymityMode,
  storedSnapshot,
  onSubmitOp,
  onDraft,
  onOpenLink,
}: {
  surfaceId: string;
  source: string;
  designSystem: DesignSystemId;
  modelBadge: ModelBadgeInfo | null;
  timing?: WireMessageTiming;
  themeMode: ThemeMode;
  building: boolean;
  tolerantStreaming: boolean;
  actor: ActorIdentity;
  anonymityMode: AnonymityMode;
  storedSnapshot?: SharedSnapshot;
  onSubmitOp(op: SharedOpRequest): Promise<SubmitOpResponse>;
  onDraft(text: string): void;
  onOpenLink(url: string): void;
}): ReactNode {
  const [frame, setFrame] = useState<V2SurfaceFrame | null>(null);
  const [staticSnap, setStaticSnap] = useState<StaticTreeSnapshot | null>(null);
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [showSnapshot, setShowSnapshot] = useState(false);
  const viewRef = useRef<SproutViewHandle | null>(null);
  const catalog = catalogForDesignSystem(designSystem);
  const dsMeta = DESIGN_SYSTEM_META[designSystem];

  const extracted = useMemo(() => extractSproutDeclaration(source), [source]);
  const declaration = extracted.ok ? extracted.declaration : null;

  const viewerSnapshot = useMemo(() => {
    if (!declaration) return undefined;
    const base = storedSnapshot ?? createInitialSnapshot(declaration.shared);
    return projectSnapshotForViewer(declaration.shared, base, {
      viewerId: actor.actorId,
      isAuthor: actor.isAuthor,
      isAgent: actor.isAgent,
    });
  }, [actor, declaration, storedSnapshot]);

  const handleSharedOp = useCallback(
    async (wireOp: SharedOpRequest) => {
      try {
        const res = await onSubmitOp(wireOp);
        if (res.ok) {
          const nextViewer = declaration
            ? projectSnapshotForViewer(declaration.shared, res.snapshot, {
                viewerId: actor.actorId,
                isAuthor: actor.isAuthor,
                isAgent: actor.isAgent,
              })
            : undefined;
          viewRef.current?.confirmSharedOp(wireOp.opId, nextViewer);
        } else {
          viewRef.current?.rejectSharedOp(wireOp.opId, res.code, res.message, res.conflict);
        }
      } catch (err) {
        viewRef.current?.failSharedOpTransport(
          wireOp.opId,
          err instanceof Error ? err.message : "Network error",
        );
      }
    },
    [actor, declaration, onSubmitOp],
  );

  const cardNode = (
    <SproutSecretVaultProvider>
      <SproutView
        ref={viewRef}
        messageId={surfaceId}
        source={source}
        streaming={tolerantStreaming}
        catalog={catalog}
        actor={actor}
        anonymityMode={anonymityMode}
        snapshot={viewerSnapshot}
        declaration={declaration}
        hydrateMode="eager"
        renderHostChrome={designSystem === "raft-ui" ? (p) => <RaftUiHostChrome {...p} /> : undefined}
        sourceName="Sprout Agent"
        onSharedOp={(wireOp) => {
          void handleSharedOp(wireOp);
        }}
        onDraft={onDraft}
        onOpenLink={onOpenLink}
        theme={themeMode}
        label={
          <span className="chat-frame-label">
            <span>Generated interface</span>
            <span>{dsMeta.badge}</span>
            {building ? (
              <span className="chat-building">
                {frame ? "Updating…" : `Streaming… ${(source.length / 1024).toFixed(1)} KB`}
              </span>
            ) : null}
          </span>
        }
        onFrame={setFrame}
        onStaticSnapshot={setStaticSnap}
        onDiagnostics={setDiagnostics}
      />
    </SproutSecretVaultProvider>
  );

  const snapshotNode =
    showSnapshot && (staticSnap || frame) ? (
      <SproutStaticView
        snapshot={staticSnap}
        frame={staticSnap ? null : frame}
        catalog={catalog}
        readOnly
        theme={themeMode}
        label={`Static read-only snapshot · ${dsMeta.badge} (@sprout/react/static)`}
      />
    ) : null;

  return (
    <div
      className="chat-block"
      data-building={building ? "" : undefined}
      data-design-system={designSystem}
      data-testid="sprout-block"
    >
      <CardTargetHost designSystem={designSystem} themeMode={themeMode}>
        {cardNode}
      </CardTargetHost>
      <div className="chat-block-foot">
        <details className="chat-details">
          <summary>
            <ChevronIcon width={12} height={12} className="chat-details-chevron" />
            <span>
              Details · {dsMeta.badge}
              {modelBadge ? ` · ${modelBadge.label}` : ""}
              {frame ? ` · ${frame.stats.nodes} nodes · rev ${frame.revision}` : ""}
              {diagnostics.length > 0 ? ` · ${diagnostics.length} notice${diagnostics.length === 1 ? "" : "s"}` : ""}
            </span>
          </summary>
          <div className="chat-details-body">
            <dl>
              <div>
                <dt>Host DS</dt>
                <dd>
                  {dsMeta.label} ({dsMeta.subtitle})
                </dd>
              </div>
              {modelBadge ? (
                <div>
                  <dt>Model</dt>
                  <dd>{modelBadge.detail}</dd>
                </div>
              ) : null}
              {formatTimingSummary(timing) ? (
                <div>
                  <dt>Latency</dt>
                  <dd>{formatTimingSummary(timing)}</dd>
                </div>
              ) : null}
              <div>
                <dt>Surface</dt>
                <dd>{surfaceId}</dd>
              </div>
              {frame ? (
                <div>
                  <dt>Tree</dt>
                  <dd>
                    {frame.stats.nodes} nodes, max depth {frame.stats.maxDepth}, revision {frame.revision}
                  </dd>
                </div>
              ) : null}
            </dl>
            {diagnostics.length > 0 ? (
              <div className="chat-details-log">
                <b>Diagnostics</b>
                {diagnostics.map((d, i) => (
                  // oxlint-disable-next-line react/no-array-index-key -- Static diagnostic list for current frame.
                  <div key={i}>
                    [{d.code}] {d.message}
                  </div>
                ))}
              </div>
            ) : null}
            {frame ? (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <Button attrType="button" secondary size="small" onClick={() => setShowSnapshot((v) => !v)}>
                  {showSnapshot ? "Hide read-only snapshot" : "Preview zero-QuickJS snapshot"}
                </Button>
                <Button
                  attrType="button"
                  quaternary
                  size="small"
                  onClick={() => {
                    try {
                      sessionStorage.setItem(
                        "sprout_devlab_handoff",
                        JSON.stringify({ source, designSystem, surfaceId }),
                      );
                    } catch {
                      // Ignore storage restrictions.
                    }
                    window.location.hash = "#/dev";
                  }}
                >
                  Open in Inspector
                </Button>
              </div>
            ) : null}
            {snapshotNode ? (
              <CardTargetHost designSystem={designSystem} themeMode={themeMode}>
                {snapshotNode}
              </CardTargetHost>
            ) : null}
            <div className="chat-codeblock">
              <div className="chat-codeblock-head">
                <span>tsx sprout</span>
                <CopyButton text={() => source} />
              </div>
              <pre className="chat-code">
                <code>{source}</code>
              </pre>
            </div>
          </div>
        </details>
      </div>
    </div>
  );
}

export interface ChannelPaneProps {
  role: "you" | "mate";
  actorPreset?: "author" | "member" | "guest" | "agent";
  anonymityMode?: AnonymityMode;
  themeMode: ThemeMode;
  token: string;
  client: PlaygroundClient;
  chat: WireChat | null;
  split: boolean;
  streaming: boolean;
  focusSeq?: number;
  onStreaming(on: boolean): void;
  onChangeDesignSystem?(ds: DesignSystemId): void;
}

export function ChannelPane({
  role,
  actorPreset,
  anonymityMode = "hmac_persistent",
  themeMode,
  token,
  client,
  chat,
  split,
  streaming,
  focusSeq,
  onStreaming,
  onChangeDesignSystem,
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
  const designSystem: DesignSystemId = chat?.designSystem ?? "pika";
  const activeModelEntry = useMemo(() => {
    const models = client.conn.models;
    if (chat?.model) {
      const found = models.find((opt) => opt.id === chat.model || opt.model === chat.model);
      if (found) return found;
    }
    return models[0] ?? null;
  }, [chat?.model, client.conn.models]);
  const activeModelBadge = useMemo(
    () =>
      formatModelBadge(
        activeModelEntry ? activeModelEntry.provider : client.conn.provider,
        activeModelEntry ? activeModelEntry.model : client.conn.model,
      ),
    [activeModelEntry, client.conn.model, client.conn.provider],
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
  const listRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const stickRef = useRef(new StickToEnd());
  const handRef = useRef(0);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  useEffect(() => {
    stickRef.current.stuck = true;
    setAtBottom(true);
    setPendingLink(null);
    const el = listRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
  }, [chatId]);

  useEffect(() => {
    if (focusSeq && role === "you") {
      inputRef.current?.focus();
    }
  }, [focusSeq, role]);

  const displayedMessages = useMemo(() => {
    if (!optimistic || optimistic.chatId !== chatId) return messages;
    const echoed = messages
      .slice(optimistic.priorCount)
      .some((m) => m.role === "user" && m.content === optimistic.user.content);
    return echoed ? messages : [...messages, optimistic.user, optimistic.assistant];
  }, [chatId, messages, optimistic]);

  const busy = useMemo(
    () => displayedMessages.some((m) => m.role === "assistant" && m.streaming),
    [displayedMessages],
  );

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

  useLayoutEffect(follow, [follow, displayedMessages, chatId]);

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

  const handleTimelinePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const el = listRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (e.clientX >= rect.right - 20) {
      handRef.current = Math.max(handRef.current, performance.now() + 1200);
    }
  }, []);

  const sendText = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || !token || !chatId || busy || sending) return;
      const now = Date.now();
      const echoId = `pending-${now}-${Math.random().toString(36).slice(2, 7)}`;
      setSending(true);
      setDraft("");
      stickRef.current.stuck = true;
      setAtBottom(true);
      setOptimistic({
        chatId,
        priorCount: messages.length,
        user: { id: `${echoId}-u`, role: "user", author: actorName, designSystem, content: text, createdAt: now },
        assistant: {
          id: `${echoId}-a`,
          role: "assistant",
          content: "",
          designSystem,
          provider: activeModelEntry?.provider ?? client.conn.provider ?? undefined,
          model: activeModelEntry ? activeModelEntry.model : client.conn.model,
          streaming: true,
          status: "streaming",
          delivery: streaming ? "stream" : "oneshot",
          createdAt: now,
        },
      });
      try {
        await client.sendMessage(chatId, {
          text,
          author: actorName,
          delivery: streaming ? "stream" : "oneshot",
          designSystem,
          ...(chat?.model ? { model: chat.model } : {}),
        });
        setOptimistic((prev) => (prev?.chatId === chatId ? null : prev));
        scrollToEnd();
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
      chat?.model,
      chatId,
      client,
      designSystem,
      messages.length,
      scrollToEnd,
      sending,
      streaming,
      token,
    ],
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

  const disabled = !token || !chatId || client.conn.link !== "live";
  const canSend = !disabled && !busy && !sending && draft.trim().length > 0;
  const firstMsg = displayedMessages[0];

  return (
    <section className="chat-pane" aria-label={actorName} data-testid={`channel-pane-${role}`}>
      {split ? (
        <div className="chat-pane-title">
          <b>{actorName}</b>
          <span>Separate live client — shared V2 ops and messages stay in sync</span>
        </div>
      ) : null}

      <div className="chat-timeline" onPointerDown={handleTimelinePointerDown}>
        <div
          ref={setList}
          className="chat-scroll"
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
              <div className="chat-empty">
                <Empty
                  size="large"
                  icon={<SproutIcon width={28} height={28} />}
                  title={chat?.title && chat.title !== "New chat" ? chat.title : "Start a new chat"}
                  description="Ask for any interactive card, dashboard, or mini-tool — Sprout V2 renders safe HTML/CSS/SVG + your chosen host design system right inside the reply."
                  extra={
                    onChangeDesignSystem ? (
                      <div className="chat-empty-ds" role="group" aria-label="Host Design System">
                        {DS_OPTIONS.map((id) => (
                          <Button
                            key={id}
                            attrType="button"
                            size="small"
                            type={designSystem === id ? "primary" : "default"}
                            secondary={designSystem !== id}
                            data-testid={`empty-ds-${id}`}
                            onClick={() => onChangeDesignSystem(id)}
                          >
                            {DESIGN_SYSTEM_META[id].label}
                          </Button>
                        ))}
                      </div>
                    ) : undefined
                  }
                />
              </div>
            ) : (
              <>
                <div className="chat-start">Beginning of {chat?.title ?? "chat"}</div>
                {firstMsg ? (
                  <div className="chat-date-divider">
                    <Separator />
                    <time dateTime={new Date(firstMsg.createdAt).toISOString().slice(0, 10)}>
                      {dayFormat.format(firstMsg.createdAt)}
                    </time>
                    <Separator />
                  </div>
                ) : null}
              </>
            )}

            {displayedMessages.map((m) => {
              if (m.role === "user") {
                const name = m.author ?? "You";
                const initials = name.slice(0, 2).toUpperCase();
                return (
                  <article key={m.id} className="chat-msg" data-testid="message" data-kind="user">
                    <div className="chat-msg-avatar">
                      <Avatar round size="medium" className="chat-user-avatar">
                        {initials}
                      </Avatar>
                    </div>
                    <div className="chat-msg-content">
                      <div className="chat-msg-head">
                        <span className="chat-msg-sender">{name}</span>
                        <time
                          className="chat-msg-time"
                          dateTime={new Date(m.createdAt).toISOString()}
                          title={fullDate.format(m.createdAt)}
                        >
                          {clock.format(m.createdAt)}
                        </time>
                      </div>
                      <div className="chat-msg-body" style={{ whiteSpace: "pre-wrap" }}>
                        {m.content}
                      </div>
                    </div>
                  </article>
                );
              }

              const open = Boolean(m.streaming);
              const msgModelBadge = formatModelBadge(m.provider, m.model);
              const segments = parseMessageSegments(m.content);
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
                <article key={m.id} className="chat-msg" data-testid="message" data-kind="agent">
                  <div className="chat-msg-avatar">
                    {open ? (
                      <AttentionDot type="warning" size="small" label="Working">
                        <Avatar round size="medium" src={AGENT_AVATAR} alt="Sprout agent">
                          S
                        </Avatar>
                      </AttentionDot>
                    ) : (
                      <Avatar round size="medium" src={AGENT_AVATAR} alt="Sprout agent">
                        S
                      </Avatar>
                    )}
                  </div>
                  <div className="chat-msg-content">
                    <div className="chat-msg-head">
                      <span className="chat-msg-sender">Sprout agent</span>
                      <Tag size="tiny" bordered type="default">
                        agent
                      </Tag>
                      {msgModelBadge ? (
                        <Tag
                          size="tiny"
                          bordered
                          type={msgModelBadge.isMock ? "default" : "primary"}
                          className={
                            msgModelBadge.isMock
                              ? "chat-model-badge chat-model-badge--mock"
                              : "chat-model-badge"
                          }
                          title={msgModelBadge.detail}
                          data-testid="message-model-badge"
                        >
                          {msgModelBadge.label}
                        </Tag>
                      ) : null}
                      <time
                        className="chat-msg-time"
                        dateTime={new Date(m.createdAt).toISOString()}
                        title={fullDate.format(m.createdAt)}
                      >
                        {clock.format(m.createdAt)}
                      </time>
                      {!open && typeof m.timing?.firstTokenMs === "number" ? (
                        <span className="chat-msg-timing" title={formatTimingSummary(m.timing) ?? undefined}>
                          TTFT {formatSeconds(m.timing.firstTokenMs)}
                        </span>
                      ) : null}
                      {statusWord ? <span className="chat-msg-status">{statusWord}</span> : null}
                    </div>
                    <div className="chat-msg-body">
                      <div className="chat-agent-body">
                        {m.actionContext ? (
                          <div className="chat-context">
                            <ReplyIcon width={13} height={13} />
                            <span>
                              Reply to <q>{m.actionContext.action}</q>, triggered by {m.actionContext.actor}
                            </span>
                          </div>
                        ) : null}

                        <LiveThinkingBlock
                          reasoning={m.reasoning}
                          streaming={open}
                          hasAnswer={segments.length > 0}
                          timing={m.timing}
                          startedAt={m.createdAt}
                        />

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
                              key={`${chatId}-${m.id}-${idx}`}
                              surfaceId={`${m.id}-${idx}`}
                              source={seg.content}
                              designSystem={m.designSystem ?? "pika"}
                              modelBadge={msgModelBadge}
                              timing={m.timing}
                              themeMode={themeMode}
                              building={open && !seg.closed}
                              tolerantStreaming={open}
                              actor={actor}
                              anonymityMode={anonymityMode}
                              storedSnapshot={cardSnapshots[`${m.id}-${idx}`]}
                              onSubmitOp={async (op) => {
                                const res = await client.submitSurfaceOp(chatId, `${m.id}-${idx}`, {
                                  op,
                                  actor: { ...actor, name: actorName },
                                  designSystem: m.designSystem ?? "pika",
                                });
                                if (res.ok && res.wakeMessage) {
                                  stickRef.current.stuck = true;
                                  setAtBottom(true);
                                  scrollToEnd();
                                }
                                return res;
                              }}
                              onDraft={handleDraftFromSurface}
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
                    </div>
                  </div>
                </article>
              );
            })}
            <div className="chat-end" aria-hidden />
          </div>
        </div>

        {!atBottom ? (
          <div className="chat-jump">
            <Button
              attrType="button"
              round
              size="small"
              icon={<ArrowDownIcon width={14} height={14} />}
              onClick={scrollToEnd}
            >
              Jump to latest
            </Button>
          </div>
        ) : null}
      </div>

      <div className="chat-footer">
        <div className="chat-column">
          {pendingLink ? (
            <Banner
              type="info"
              className="chat-linkbar"
              title={
                pendingLink.from === "message"
                  ? "Open this link from the agent's message?"
                  : "An interface wants to open a link"
              }
              action={
                <div style={{ display: "flex", gap: 6 }}>
                  <Button attrType="button" quaternary size="small" onClick={() => setPendingLink(null)}>
                    Cancel
                  </Button>
                  <Button
                    attrType="button"
                    type="primary"
                    size="small"
                    onClick={() => {
                      window.open(pendingLink.url, "_blank", "noopener,noreferrer");
                      setPendingLink(null);
                    }}
                  >
                    Open in new tab
                  </Button>
                </div>
              }
            >
              <code>{pendingLink.url}</code>
            </Banner>
          ) : null}

          {displayedMessages.length === 0 && token && chatId ? (
            <div className="chat-suggestions" data-testid="suggestions">
              {SUGGESTIONS.map((text) => (
                <Button
                  key={text}
                  attrType="button"
                  secondary
                  size="small"
                  disabled={disabled || busy}
                  onClick={() => void sendText(text)}
                >
                  {text}
                </Button>
              ))}
            </div>
          ) : null}

          <form
            className="chat-composer"
            onSubmit={(e) => {
              e.preventDefault();
              void sendText(draft);
            }}
          >
            <textarea
              ref={inputRef}
              className="chat-composer-input"
              aria-label="Message Sprout"
              placeholder={
                !token ? "Open the page with its #token=… access link to write here" : "Message Sprout…"
              }
              data-testid="composer-input"
              value={draft}
              disabled={disabled}
              rows={1}
              onChange={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={handleKeyDown}
            />
            <div className="chat-composer-bar">
              <label
                className="chat-switch"
                title="Stream tokens progressively as the model writes, or wait for the full answer."
              >
                <Switch size="small" value={streaming} onUpdateValue={onStreaming} aria-label="Streaming" />
                <span>Streaming</span>
              </label>
              <div className="chat-composer-send">
                {busy ? (
                  <Button
                    attrType="button"
                    type="error"
                    secondary
                    circle
                    size="small"
                    aria-label="Stop the answer"
                    title="Stop the answer"
                    icon={<StopIcon width={14} height={14} />}
                    onClick={() => void client.stopTurn(chatId)}
                  />
                ) : (
                  <Button
                    attrType="submit"
                    type="primary"
                    circle
                    size="small"
                    aria-label="Send"
                    disabled={!canSend}
                    icon={<SendIcon width={14} height={14} />}
                  />
                )}
              </div>
            </div>
          </form>

          <div className="chat-reason" aria-live="polite">
            {!token ? (
              <>
                <AlertIcon width={12} height={12} />
                Open this page with the #token=… access link printed by the server to send messages.
              </>
            ) : client.conn.link === "offline" ? (
              <>
                <AlertIcon width={12} height={12} />
                Reconnecting to playground server…
              </>
            ) : activeModelBadge?.isMock ? (
              <span>Scripted V2 mock (no LLM): try asking for a lunch poll, checklist, skills, or latency dashboard.</span>
            ) : (
              <span>
                Enter to send · Shift+Enter for a new line · {DESIGN_SYSTEM_META[designSystem].label}
                {activeModelBadge ? ` · ${activeModelBadge.label}` : ""}
                {streaming ? "" : " · one-shot"}
              </span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
