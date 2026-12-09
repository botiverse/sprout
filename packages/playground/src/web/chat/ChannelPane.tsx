import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { ThemeProvider as RaftThemeProvider, TooltipProvider as RaftTooltipProvider } from "@botiverse/raft-ui";
import {
  AttentionDot,
  Avatar,
  Banner,
  Button,
  Empty,
  Outline,
  ScrollArea,
  ScrollAreaGutters,
  ScrollAreaTextarea,
  Separator,
  Switch,
  Tag,
  VirtualList,
  toast,
  useScrollAreaContainer,
} from "@pika-lab/react";
import type { OutlineItem, PikaTheme, ThemeMode, VirtualListApi, VirtualListItemRenderProps } from "@pika-lab/react";
import { extractSproutDeclaration } from "@sprout/compiler/extract";
import type { Diagnostic, V2SurfaceFrame } from "@sprout/core";
import { createInitialSnapshot, projectSnapshotForViewer } from "@sprout/protocol";
import type {
  ActorIdentity,
  AnonymityMode,
  SharedOpRequest,
  SharedSnapshot,
} from "@sprout/protocol";
import { SproutSecretVaultProvider, createSproutSecretVault } from "@sprout/react/registry";
import { SproutView } from "@sprout/react/view";
import type { SproutViewHandle } from "@sprout/react/view";
import { getPlaygroundHostManifest, getPlaygroundModulePolicy } from "../../shared/hostConfig";
import { parseMessageSegments } from "../../shared/parseMessage";
import { DESIGN_SYSTEM_META, PikaSurfaceHost, registryForDesignSystem } from "../hostRegistries";
import type { DesignSystemId } from "../hostRegistries";
import { StickToEnd, formatModelBadge } from "./chatSync";
import type { ModelBadgeInfo, WireChat, WireMessage, WireMessageTiming } from "./chatSync";
import {
  AlertIcon,
  ArrowDownIcon,
  ChevronIcon,
  InspectorIcon,
  ModelBrandIcon,
  ReplyIcon,
  SendIcon,
  SparklesIcon,
  SproutIcon,
  StopIcon,
} from "./icons";
import { CopyButton, Markdown } from "./Markdown";
import { plainText, toMarkdownAst } from "./markdown";
import type { PlaygroundClient, SubmitOpResponse } from "./usePlaygroundClient";

const SUGGESTION_CARDS: readonly { title: string; subtitle: string; prompt: string }[] = [
  {
    title: "ECharts 交互式图表",
    subtitle: "宿主直通 Apache ECharts：多指标切换、暗色自适应与一键复制结论",
    prompt: "用图表库画一个各季度营收、成本与利润率对比交互图，支持切换产品线并可一键复制摘要",
  },
  {
    title: "Canvas 互动涂鸦画板",
    subtitle: "受控 HTML5 <Canvas>：拖拽绘制、画笔粗细颜色与尾迹粒子",
    prompt: "拿 canvas 随便画点，支持点击拖拽画画、调画笔粗细颜色和粒子尾迹模式",
  },
  {
    title: "Mermaid 架构图浏览器",
    subtitle: "宿主直通 <Mermaid>：流程图与时序图切换、明暗主题实时联动",
    prompt: "用 Mermaid 画一个微服务网关与异步任务队列架构图，支持切换架构流程图和调用时序图",
  },
  {
    title: "Multi-CDN 数据工具",
    subtitle: "动态 import dayjs + d3-scale/d3-shape 沙箱纯计算与 SVG 折线图",
    prompt: "用 dayjs 和 d3-scale、d3-shape 做一个交互式项目里程碑倒计时与燃尽曲线工具",
  },
  {
    title: "Team Lunch Poll",
    subtitle: "多人共享状态协议、实时票数条、关闸确认与自动唤醒汇总",
    prompt: "A lunch poll for the team",
  },
  {
    title: "斐波那契交互课堂",
    subtitle: "自由 HTML/CSS/SVG：滑块递推、黄金比例收敛与几何螺旋可视化",
    prompt: "给我生成一个交互式学习斐波那契数列的东西",
  },
];

const DS_OPTIONS: readonly DesignSystemId[] = ["pika", "raft-ui", "open"];
const EMPTY_MESSAGES: readonly WireMessage[] = [];
const EMPTY_CARD_SNAPSHOTS: Record<string, SharedSnapshot> = {};

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "medium" });
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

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

function summarizeOutlineText(msg: WireMessage): string {
  if (msg.role === "user") {
    const clean = msg.content.replace(/\s+/g, " ").trim();
    const chars = [...clean];
    return chars.length > 26 ? `${chars.slice(0, 26).join("")}…` : clean || "Prompt";
  }
  const segs = parseMessageSegments(msg.content);
  const prose = segs
    .filter((s) => s.kind === "text")
    .map((s) => s.content)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const hasCard = segs.some((s) => s.kind === "sprout");
  if (prose) {
    const chars = [...prose];
    const head = chars.length > 24 ? `${chars.slice(0, 24).join("")}…` : prose;
    return hasCard ? `✦ ${head}` : head;
  }
  return hasCard ? "✦ Interactive UI card" : "Assistant reply";
}

function CardTargetHost({
  designSystem,
  pikaTheme,
  themeMode,
  children,
}: {
  designSystem: DesignSystemId;
  pikaTheme?: PikaTheme;
  themeMode: ThemeMode;
  children: ReactNode;
}): ReactNode {
  if (designSystem === "pika") {
    return (
      <PikaSurfaceHost theme={pikaTheme} themeMode={themeMode}>
        {children}
      </PikaSurfaceHost>
    );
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

function LiveThinkingBlock({
  reasoning,
  streaming,
  delivery,
  hasAnswer,
  timing,
  startedAt,
}: {
  reasoning?: string;
  streaming: boolean;
  delivery?: "stream" | "oneshot";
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
    const waitLabel =
      delivery === "oneshot"
        ? `Generating complete response… ${formatSeconds(elapsedMs)}`
        : `Thinking… ${formatSeconds(elapsedMs)}`;
    return (
      <div className="chat-typing" role="status">
        <span className="chat-typing-dots" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        <span className="chat-typing-label">{waitLabel}</span>
      </div>
    );
  }

  const label = activelyThinking
    ? `Thinking… ${formatSeconds(elapsedMs)}`
    : typeof timing?.firstTokenMs === "number"
      ? `Thought · ${formatSeconds(timing.firstTokenMs)}`
      : "Thought process";

  return (
    <details className="chat-reasoning" open={activelyThinking} data-active={activelyThinking ? "" : undefined}>
      <summary>
        <ChevronIcon size={12} className="chat-details-chevron" />
        <span className={activelyThinking ? "chat-typing-label" : undefined}>{label}</span>
      </summary>
      <ScrollArea
        className="chat-reasoning-scroll"
        contentClassName="chat-reasoning-body"
        size="small"
        orientation="vertical"
      >
        {thoughtText}
      </ScrollArea>
    </details>
  );
}

function SproutCardBlock({
  cardKey,
  surfaceId,
  source,
  designSystem,
  modelBadge,
  pikaTheme,
  themeMode,
  debugMode,
  isInspected,
  building,
  truncatedStopped,
  canRepair,
  repairing,
  tolerantStreaming,
  actor,
  anonymityMode,
  storedSnapshot,
  onInspect,
  onRepair,
  onSubmitOp,
  onDraft,
  onOpenLink,
}: {
  cardKey: string;
  surfaceId: string;
  source: string;
  designSystem: DesignSystemId;
  modelBadge: ModelBadgeInfo | null;
  pikaTheme?: PikaTheme;
  themeMode: ThemeMode;
  debugMode: boolean;
  isInspected: boolean;
  building: boolean;
  truncatedStopped: boolean;
  canRepair: boolean;
  repairing: boolean;
  tolerantStreaming: boolean;
  actor: ActorIdentity;
  anonymityMode: AnonymityMode;
  storedSnapshot?: SharedSnapshot;
  onInspect?(key: string): void;
  onRepair?(): void;
  onSubmitOp(op: SharedOpRequest): Promise<SubmitOpResponse>;
  onDraft(text: string): void;
  onOpenLink(url: string): void;
}): ReactNode {
  const [frame, setFrame] = useState<V2SurfaceFrame | null>(null);
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const viewRef = useRef<SproutViewHandle | null>(null);
  const vault = useMemo(() => createSproutSecretVault(), []);
  const components = registryForDesignSystem(designSystem);
  const modulePolicy = getPlaygroundModulePolicy(designSystem);
  const manifest = getPlaygroundHostManifest(designSystem);
  const dsMeta = DESIGN_SYSTEM_META[designSystem];

  const handleHostAction = useCallback(
    (action: string, params: unknown) => {
      const rec = params && typeof params === "object" && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : {};
      if (action === "copy_text") {
        const text = typeof rec.text === "string" ? rec.text : "";
        if (!text) return;
        void navigator.clipboard
          ?.writeText(text)
          .then(() => {
            toast.success("Copied to clipboard", { description: text.length > 72 ? `${text.slice(0, 72)}…` : text });
          })
          .catch(() => {
            toast.error("Could not copy to clipboard");
          });
        return;
      }
      if (action === "draft_reply") {
        const text = typeof rec.text === "string" ? rec.text : "";
        if (text) onDraft(text);
        return;
      }
      if (action === "open_url") {
        const url = typeof rec.url === "string" ? rec.url : "";
        if (url) onOpenLink(url);
        return;
      }
      if (action === "notify") {
        const message = typeof rec.message === "string" ? rec.message.trim() : "";
        if (!message) return;
        const kind = rec.type;
        if (kind === "success") toast.success(message);
        else if (kind === "warning") toast.warning(message);
        else if (kind === "error") toast.error(message);
        else toast.info(message);
        return;
      }
      if (action === "seal_secret") {
        const fieldName = typeof rec.field === "string" && rec.field.trim() ? rec.field.trim() : "api_key";
        const meta = vault.getFieldMeta(fieldName);
        if (!meta.filled) {
          toast.warning("Secret field is empty", { description: `Enter a value in "${fieldName}" first.` });
          return;
        }
        void (async () => {
          try {
            const pair = await globalThis.crypto.subtle.generateKey(
              { name: "ECDH", namedCurve: "P-256" },
              true,
              ["deriveBits"],
            );
            const pubJwk = await globalThis.crypto.subtle.exportKey("jwk", pair.publicKey);
            const env = await vault.sealSecret(fieldName, pubJwk);
            vault.clearSecret(fieldName);
            toast.success(`Sealed "${fieldName}" via ECDH-ES+A256GCM`, {
              description: `Ciphertext (${env.ciphertext.length} chars) — plaintext never entered QuickJS.`,
            });
          } catch (err) {
            toast.error("Failed to seal secret", {
              description: err instanceof Error ? err.message : String(err),
            });
          }
        })();
      }
    },
    [onDraft, onOpenLink, vault],
  );

  const extracted = useMemo(() => extractSproutDeclaration(source), [source]);
  const rawDeclaration = extracted.ok ? extracted.declaration : null;
  const declarationKey = useMemo(
    () => (rawDeclaration ? JSON.stringify(rawDeclaration) : ""),
    [rawDeclaration],
  );
  // Stabilize declaration reference across streaming chunks once header settles so
  // `viewerSnapshot` does not trigger redundant QuickJS `setViewerSnapshot` re-renders on every token.
  const declarationRef = useRef<{ key: string; value: typeof rawDeclaration }>({ key: "", value: null });
  if (declarationRef.current.key !== declarationKey) {
    declarationRef.current = { key: declarationKey, value: rawDeclaration };
  }
  const declaration = declarationRef.current.value;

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

  const hasVisibleNodes = Boolean(frame && frame.root.length > 0);
  const cardNode = (
    <SproutSecretVaultProvider vault={vault}>
      <SproutView
        ref={viewRef}
        messageId={surfaceId}
        source={source}
        streaming={tolerantStreaming}
        components={components}
        manifest={manifest}
        modulePolicy={modulePolicy}
        actor={actor}
        anonymityMode={anonymityMode}
        snapshot={viewerSnapshot}
        declaration={declaration}
        hydrateMode="eager"
        sourceName="Sprout Agent"
        onSharedOp={(wireOp) => {
          void handleSharedOp(wireOp);
        }}
        onHostAction={handleHostAction}
        onDraft={onDraft}
        onOpenLink={onOpenLink}
        theme={themeMode}
        label={
          debugMode ? (
            <span className="chat-frame-label">
              <span>Generated interface</span>
              <span>{dsMeta.badge}</span>
              {building ? (
                <span className="chat-building">
                  {hasVisibleNodes
                    ? `Streaming live · ${frame!.stats.nodes} nodes · ${(source.length / 1024).toFixed(1)} KB`
                    : `Streaming live… ${(source.length / 1024).toFixed(1)} KB`}
                </span>
              ) : null}
            </span>
          ) : building ? (
            <span className="chat-frame-label">
              <span className="chat-building">
                {hasVisibleNodes
                  ? `Streaming live · ${frame!.stats.nodes} nodes`
                  : `Streaming live… ${(source.length / 1024).toFixed(1)} KB`}
              </span>
            </span>
          ) : null
        }
        onFrame={setFrame}
        onDiagnostics={setDiagnostics}
      />
    </SproutSecretVaultProvider>
  );

  const renderFailed = !building && !tolerantStreaming && !frame && diagnostics.length > 0;

  return (
    <div
      className="chat-block"
      data-mode={debugMode ? "debug" : "normal"}
      data-building={building ? "" : undefined}
      data-inspected={debugMode && isInspected ? "" : undefined}
      data-design-system={designSystem}
      data-testid="sprout-block"
    >
      {truncatedStopped ? (
        <Banner
          type="warning"
          bordered
          title="Card generation was stopped before completion"
          action={
            canRepair && onRepair ? (
              <Button
                attrType="button"
                size="tiny"
                type="primary"
                secondary
                loading={repairing}
                icon={<SparklesIcon size={12} />}
                onClick={onRepair}
              >
                Auto-fix
              </Button>
            ) : undefined
          }
        >
          The fenced Sprout component was cut off before closing. Click Auto-fix or switch to Debug to inspect it.
        </Banner>
      ) : (
        <CardTargetHost designSystem={designSystem} pikaTheme={pikaTheme} themeMode={themeMode}>
          {cardNode}
        </CardTargetHost>
      )}
      {!truncatedStopped && renderFailed && canRepair && onRepair ? (
        <div className="chat-card-repair-bar" data-testid="card-repair-bar">
          <span className="chat-card-repair-text">
            {diagnostics[0]?.code ?? "RENDER_ERROR"}: {diagnostics[0]?.message}
          </span>
          <Button
            attrType="button"
            size="tiny"
            type="primary"
            secondary
            loading={repairing}
            icon={<SparklesIcon size={12} />}
            data-testid="auto-fix-card-btn"
            onClick={onRepair}
          >
            Auto-fix card
          </Button>
        </div>
      ) : null}
      {debugMode ? (
        <div className="chat-card-debug-strip">
          <div className="chat-card-debug-meta">
            <span>{dsMeta.badge}</span>
            {modelBadge ? <span>· {modelBadge.label}</span> : null}
            {frame ? (
              <span>
                · {frame.stats.nodes} nodes · rev {frame.revision}
              </span>
            ) : null}
            {frame?.semanticValues && Object.keys(frame.semanticValues).length > 0 ? (
              <Tag size="tiny" type="info" bordered={false}>
                Semantic: {Object.keys(frame.semanticValues).length}
              </Tag>
            ) : null}
            {diagnostics.length > 0 ? (
              <Tag size="tiny" type="warning" bordered={false}>
                {diagnostics.length} notice{diagnostics.length === 1 ? "" : "s"}
              </Tag>
            ) : null}
          </div>
          {onInspect ? (
            <Button
              attrType="button"
              size="tiny"
              type={isInspected ? "primary" : "default"}
              secondary={isInspected}
              quaternary={!isInspected}
              icon={<InspectorIcon size={12} />}
              data-testid="inspect-card-btn"
              onClick={() => onInspect(cardKey)}
            >
              {isInspected ? "Inspecting" : "Inspect"}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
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
  pikaTheme,
  themeMode,
  debugMode,
  inspectedCardKey,
  onInspectCard,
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
  const chatTitle = chat?.title ?? "New chat";
  const chatModel = chat?.model;
  const designSystem: DesignSystemId = chat?.designSystem ?? "pika";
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

  const outlineItems = useMemo<readonly OutlineItem[]>(() => {
    let turnNum = 0;
    return displayedMessages.map((m) => {
      if (m.role === "user") turnNum += 1;
      const summary = summarizeOutlineText(m);
      const badge = m.role === "assistant" ? formatModelBadge(m.provider, m.model) : null;
      return {
        key: m.id,
        label: summary,
        textValue: summary,
        meta: m.role === "user" ? `#${turnNum}` : (badge?.label ?? clock.format(m.createdAt)),
        emphasized: m.role === "user",
        depth: m.role === "assistant" ? 1 : 0,
        tooltip:
          m.role === "user"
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

  const handleTimelinePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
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
          provider: activeModelEntry?.provider ?? connProvider ?? undefined,
          model: activeModelEntry ? activeModelEntry.model : connModel,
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

  const disabled = !token || !chatId || connLink !== "live";
  const canSend = !disabled && !busy && !sending && draft.trim().length > 0;
  const firstMsg = displayedMessages[0];

  const renderMessageRow = useCallback(
    ({ item: m, domRef, style }: VirtualListItemRenderProps<WireMessage> & { key: string | undefined }) => {
      if (m.role === "user") {
        const name = m.author ?? "You";
        const initials = name.slice(0, 2).toUpperCase();
        return (
          <div ref={domRef} style={style} className="chat-vrow">
            <div className="chat-column">
              <article className="chat-msg chat-msg--user" data-testid="message" data-kind="user">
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
            </div>
          </div>
        );
      }

      const open = Boolean(m.streaming);
      const msgModelBadge = formatModelBadge(m.provider, m.model);
      const segments = parseMessageSegments(m.content);
      const proseAll = segments
        .filter((s) => s.kind === "text")
        .map((s) => s.content)
        .join("\n")
        .trim();
      const statusWord = open
        ? m.delivery === "oneshot"
          ? "Generating (one-shot)…"
          : "Streaming live…"
        : m.status === "stopped"
          ? "Stopped"
          : m.status === "error"
            ? "Failed"
            : null;

      return (
        <div ref={domRef} style={style} className="chat-vrow">
          <div className="chat-column">
            <article className="chat-msg chat-msg--agent" data-testid="message" data-kind="agent">
              <div className="chat-msg-avatar">
                {open ? (
                  <AttentionDot type="warning" size="small" label="Working">
                    <Avatar round size="medium" className="chat-agent-avatar" aria-label="Sprout">
                      <SproutIcon size={16} />
                    </Avatar>
                  </AttentionDot>
                ) : (
                  <Avatar round size="medium" className="chat-agent-avatar" aria-label="Sprout">
                    <SproutIcon size={16} />
                  </Avatar>
                )}
              </div>
              <div className="chat-msg-content">
                <div className="chat-msg-head">
                  <span className="chat-msg-sender">Sprout</span>
                  {debugMode ? (
                    <Tag size="tiny" bordered type="default">
                      agent
                    </Tag>
                  ) : null}
                  {msgModelBadge ? (
                    <Tag
                      size="tiny"
                      bordered
                      type={msgModelBadge.isMock ? "default" : "primary"}
                      icon={<ModelBrandIcon provider={m.provider} model={m.model} size={11} />}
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
                  {debugMode && m.autoRepaired ? (
                    <Tag size="tiny" bordered={false} type="success" title="Verified and auto-repaired by server selfCheckSprout">
                      auto-fixed
                    </Tag>
                  ) : null}
                  {debugMode && !open && typeof m.timing?.firstTokenMs === "number" ? (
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
                        <ReplyIcon size={13} />
                        <span>
                          Reply to <q>{m.actionContext.action}</q>, triggered by {m.actionContext.actor}
                        </span>
                      </div>
                    ) : null}

                    <LiveThinkingBlock
                      reasoning={m.reasoning}
                      streaming={open}
                      delivery={m.delivery}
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
                          cardKey={`card:${chatId}:${m.id}-${idx}`}
                          surfaceId={`${m.id}-${idx}`}
                          source={seg.content}
                          designSystem={m.designSystem ?? "pika"}
                          modelBadge={msgModelBadge}
                          pikaTheme={pikaTheme}
                          themeMode={themeMode}
                          debugMode={debugMode}
                          isInspected={inspectedCardKey === `card:${chatId}:${m.id}-${idx}`}
                          building={open && !seg.closed}
                          truncatedStopped={!open && !seg.closed && m.status === "stopped"}
                          canRepair={Boolean(token) && connLink === "live" && !busy && !msgModelBadge?.isMock}
                          repairing={open}
                          tolerantStreaming={open}
                          actor={actor}
                          anonymityMode={anonymityMode}
                          storedSnapshot={cardSnapshots[`${m.id}-${idx}`]}
                          onInspect={onInspectCard}
                          onRepair={() => {
                            void client.repairMessage(chatId, m.id).catch((err) => {
                              toast.error("Auto-fix failed", {
                                description: err instanceof Error ? err.message : "Could not repair card",
                              });
                            });
                          }}
                          onSubmitOp={async (op) => {
                            const res = await client.submitSurfaceOp(chatId, `${m.id}-${idx}`, {
                              op,
                              actor: { ...actor, name: actorName },
                              designSystem: m.designSystem ?? "pika",
                            });
                            if (res.ok && res.wakeMessage) {
                              stickRef.current.stuck = true;
                              setAtBottom(true);
                              virtualListRef.current?.scrollTo({ position: "bottom", behavior: "instant" });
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
                        <AlertIcon size={14} />
                        Stopped before the answer was finished.
                      </div>
                    ) : null}
                    {m.status === "error" && m.error ? (
                      <div className="chat-notice" role="status">
                        <AlertIcon size={14} />
                        The agent could not finish this answer: {m.error}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            </article>
          </div>
        </div>
      );
    },
    [
      actor,
      actorName,
      anonymityMode,
      busy,
      cardSnapshots,
      chatId,
      client,
      connLink,
      debugMode,
      handleDraftFromSurface,
      inspectedCardKey,
      onInspectCard,
      pikaTheme,
      themeMode,
      token,
    ],
  );

  const listHeader = useMemo(() => {
    if (displayedMessages.length === 0) return null;
    return (
      <div className="chat-column">
        <div className="chat-start">Beginning of {chatTitle}</div>
        {firstMsg ? (
          <div className="chat-date-divider">
            <Separator />
            <time dateTime={new Date(firstMsg.createdAt).toISOString().slice(0, 10)}>
              {dayFormat.format(firstMsg.createdAt)}
            </time>
            <Separator />
          </div>
        ) : null}
      </div>
    );
  }, [chatTitle, displayedMessages.length, firstMsg]);

  const emptyState = useMemo(
    () => (
      <div className="chat-column">
        <div className="chat-empty">
          <Empty
            size="large"
            icon={
              <div className="chat-empty-emblem">
                <SproutIcon size={26} />
              </div>
            }
            title={chatTitle !== "New chat" ? chatTitle : "What should we build?"}
            description="Describe any interactive tool, explainer, poll, or dashboard — Sprout streams a live component directly inside the conversation."
            extra={
              <div className="chat-empty-extra">
                {token && chatId ? (
                  <div className="chat-suggestion-grid" data-testid="suggestions">
                    {SUGGESTION_CARDS.map((card) => (
                      <button
                        key={card.prompt}
                        type="button"
                        className="chat-suggestion-card"
                        disabled={disabled || busy}
                        onClick={() => void sendText(card.prompt)}
                      >
                        <span className="chat-suggestion-title">
                          <SparklesIcon size={13} />
                          {card.title}
                        </span>
                        <span className="chat-suggestion-sub">{card.subtitle}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
                {debugMode && onChangeDesignSystem ? (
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
                ) : null}
              </div>
            }
          />
        </div>
      </div>
    ),
    [busy, chatId, chatTitle, debugMode, designSystem, disabled, onChangeDesignSystem, sendText, token],
  );

  return (
    <section className="chat-pane" aria-label={actorName} data-testid={`channel-pane-${role}`}>
      {split ? (
        <div className="chat-pane-title">
          <b>{actorName}</b>
          <span>Separate live client — shared V2 ops and messages stay in sync</span>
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
          getKey={(m) => m.id}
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

        {outlineItems.length >= 2 ? (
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
                virtualListRef.current?.scrollTo({ key, align: "start", behavior: "smooth", scrollMarginTop: 12 });
              }}
            />
          </div>
        ) : null}

        {!atBottom ? (
          <div className="chat-jump">
            <Button
              attrType="button"
              round
              size="small"
              icon={<ArrowDownIcon size={14} />}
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

          <form
            className="chat-composer"
            onSubmit={(e) => {
              e.preventDefault();
              void sendText(draft);
            }}
          >
            <ScrollAreaTextarea
              ref={inputRef}
              size="small"
              wrapperClassName="chat-composer-input-wrap"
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
              <div className="chat-composer-left">
                <label
                  className="chat-switch"
                  data-testid="streaming-toggle"
                  title={
                    streaming
                      ? "Live streaming: render prose and Sprout UI progressively as real model tokens arrive."
                      : "One-shot: wait for the full model response before rendering the card."
                  }
                >
                  <Switch
                    size="small"
                    value={streaming}
                    onUpdateValue={onStreaming}
                    aria-label="Streaming"
                    data-testid="streaming-switch"
                  />
                  <span>Streaming</span>
                </label>
                <span className="chat-composer-hint">Enter to send · Shift+Enter for newline</span>
              </div>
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
                    icon={<StopIcon size={13} />}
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
                    icon={<SendIcon size={15} />}
                  />
                )}
              </div>
            </div>
          </form>

          {!token || connLink === "offline" || debugMode ? (
            <div className="chat-reason" aria-live="polite">
              {!token ? (
                <>
                  <AlertIcon size={12} />
                  Open this page with the #token=… access link printed by the server to send messages.
                </>
              ) : connLink === "offline" ? (
                <>
                  <AlertIcon size={12} />
                  Reconnecting to playground server…
                </>
              ) : activeModelBadge?.isMock ? (
                <span>Scripted V2 mock (no LLM): try asking for a lunch poll, checklist, skills, or latency dashboard.</span>
              ) : (
                <span>
                  Debug · {DESIGN_SYSTEM_META[designSystem].label}
                  {activeModelBadge ? ` · ${activeModelBadge.detail}` : ""}
                  {streaming ? " · streaming" : " · one-shot"}
                </span>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
