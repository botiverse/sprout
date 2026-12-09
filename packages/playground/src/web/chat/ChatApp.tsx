import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  AttentionDot,
  Button,
  ConfigProvider,
  Drawer,
  DrawerContent,
  ScrollArea,
  SegmentedControl,
  Select,
  Split,
  SplitHandle,
  SplitPanel,
  Switch,
  Tag,
  Toaster,
  Tooltip,
} from "@pika-lab/react";
import type {
  AttentionDotType,
  PikaTheme,
  SegmentedControlOption,
  SelectOption,
  ThemeMode,
  ThemeName,
} from "@pika-lab/react";
import type { AnonymityMode } from "@sprout/protocol";
import { parseMessageSegments } from "../../shared/parseMessage";
import { DebugInspector } from "../debug/DebugInspector";
import type { InspectedChatCard } from "../debug/DebugInspector";
import { DESIGN_SYSTEM_META } from "../hostRegistries";
import type { DesignSystemId } from "../hostRegistries";
import { PIKA_THEME_PRESETS, usePikaAppearance } from "../usePikaAppearance";
import type { PlaygroundUiMode } from "../usePikaAppearance";
import { ChannelPane } from "./ChannelPane";
import { formatModelBadge } from "./chatSync";
import {
  ChatIcon,
  DebugIcon,
  EditIcon,
  MenuIcon,
  ModelBrandIcon,
  MoonIcon,
  PlusIcon,
  SidebarCloseIcon,
  SidebarOpenIcon,
  SplitViewIcon,
  SproutIcon,
  SunIcon,
  TrashIcon,
} from "./icons";
import { usePlaygroundClient } from "./usePlaygroundClient";
import type { ConnectionInfo } from "./usePlaygroundClient";
import "./chat.css";

interface ModelSelectOption extends SelectOption<string> {
  readonly provider: string;
  readonly model: string | null;
}

const DS_SHORT: Record<DesignSystemId, string> = {
  pika: "Pika",
  "raft-ui": "Raft",
  open: "HTML",
};

const DS_SEGMENT_OPTIONS: readonly SegmentedControlOption<DesignSystemId>[] = [
  { label: "Pika", value: "pika" },
  { label: "Raft", value: "raft-ui" },
  { label: "HTML", value: "open" },
];

const UI_MODE_OPTIONS: readonly SegmentedControlOption<PlaygroundUiMode>[] = [
  { label: "Normal", value: "normal" },
  { label: "Debug", value: "debug" },
];

const COMPACT_DEBUG_PANE_OPTIONS: readonly SegmentedControlOption<"chat" | "inspector">[] = [
  { label: "Chat", value: "chat" },
  { label: "Inspector", value: "inspector" },
];

const VIEWER_ROLE_OPTIONS: readonly SelectOption<"member" | "guest" | "agent">[] = [
  { label: "Viewer 2: Member", value: "member" },
  { label: "Viewer 2: Guest (RO)", value: "guest" },
  { label: "Viewer 2: Agent", value: "agent" },
];

const ANONYMITY_OPTIONS: readonly SelectOption<AnonymityMode>[] = [
  { label: "Tier A: HMAC", value: "hmac_persistent" },
  { label: "Tier B: Until Lock", value: "hmac_until_lock" },
  { label: "Tier C: One-Way", value: "one_way" },
];

const STREAMING_KEY = "sprout_playground_streaming";

function readInitialStreaming(): boolean {
  try {
    const saved = sessionStorage.getItem(STREAMING_KEY);
    if (saved === "0" || saved === "false") return false;
    if (saved === "1" || saved === "true") return true;
  } catch {
    // Ignore storage restrictions.
  }
  return true;
}

const DESKTOP = "(min-width: 768px)";
const WIDE = "(min-width: 1120px)";

function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const change = () => setMatches(media.matches);
    media.addEventListener("change", change);
    change();
    return () => media.removeEventListener("change", change);
  }, [query]);
  return matches;
}

function conciseModelLabel(label: string, model: string | null): string {
  if (!model) return label;
  const suffix = ` (${model})`;
  return label.endsWith(suffix) ? label.slice(0, -suffix.length) : label;
}

function statusMeta(
  conn: ConnectionInfo | null,
  activeModelLabel?: string | null,
): { dot: AttentionDotType; text: string } {
  if (!conn || !conn.hasToken) return { dot: "neutral", text: "no access token" };
  if (conn.link === "live") {
    const label =
      activeModelLabel ?? (conn.provider === "scripted" ? "scripted (mock)" : (conn.model ?? conn.provider ?? "live"));
    return { dot: "success", text: label };
  }
  if (conn.link === "connecting") return { dot: "warning", text: "connecting…" };
  return { dot: "error", text: "server unreachable" };
}

function ThemeAppearanceBar({
  themeName,
  themeMode,
  onSelectTheme,
  onToggleMode,
}: {
  themeName: ThemeName;
  themeMode: ThemeMode;
  onSelectTheme(name: ThemeName): void;
  onToggleMode(): void;
}): ReactNode {
  return (
    <div className="chat-theme-bar" data-testid="theme-switcher">
      <div className="chat-theme-swatches" role="group" aria-label="Pika theme">
        {PIKA_THEME_PRESETS.map((preset) => {
          const active = preset.name === themeName;
          return (
            <Tooltip key={preset.name} content={`${preset.label} theme`} placement="top">
              <button
                type="button"
                className="chat-theme-swatch"
                data-active={active ? "" : undefined}
                aria-label={`${preset.label} theme`}
                aria-pressed={active}
                onClick={() => onSelectTheme(preset.name)}
              >
                <span className="chat-theme-dot" style={{ background: preset.swatch }} />
              </button>
            </Tooltip>
          );
        })}
      </div>
      <Tooltip content={themeMode === "dark" ? "Switch to light mode" : "Switch to dark mode"} placement="top">
        <Button
          attrType="button"
          quaternary
          size="tiny"
          className="chat-mode-toggle"
          aria-label={themeMode === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          icon={themeMode === "dark" ? <SunIcon size={14} /> : <MoonIcon size={14} />}
          onClick={onToggleMode}
        >
          {themeMode === "dark" ? "Light" : "Dark"}
        </Button>
      </Tooltip>
    </div>
  );
}

function TeammateViewer({
  token,
  activeChatId,
  streaming,
  actorPreset,
  anonymityMode,
  pikaTheme,
  themeMode,
  debugMode,
  inspectedCardKey,
  onInspectCard,
  onStreaming,
}: {
  token: string;
  activeChatId: string;
  streaming: boolean;
  actorPreset: "member" | "guest" | "agent";
  anonymityMode: AnonymityMode;
  pikaTheme: PikaTheme;
  themeMode: ThemeMode;
  debugMode: boolean;
  inspectedCardKey?: string | null;
  onInspectCard?(key: string): void;
  onStreaming(on: boolean): void;
}): ReactNode {
  const mateClient = usePlaygroundClient(token);
  const mateChat = mateClient.chats.find((c) => c.id === activeChatId) ?? mateClient.chats[0] ?? null;
  return (
    <ChannelPane
      role="mate"
      actorPreset={actorPreset}
      anonymityMode={anonymityMode}
      pikaTheme={pikaTheme}
      themeMode={themeMode}
      debugMode={debugMode}
      inspectedCardKey={inspectedCardKey}
      onInspectCard={onInspectCard}
      token={token}
      client={mateClient}
      chat={mateChat}
      split
      streaming={streaming}
      onStreaming={onStreaming}
    />
  );
}

export function ChatApp({
  token,
  initialDebug = false,
}: {
  token: string;
  initialDebug?: boolean;
}): ReactNode {
  const client = usePlaygroundClient(token);
  const { themeName, pikaTheme, themeMode, uiMode, setThemeName, toggleThemeMode, setUiMode } = usePikaAppearance();
  const [selectedChatId, setSelectedChatId] = useState<string>("");
  const [streaming, setStreamingState] = useState<boolean>(readInitialStreaming);
  const setStreaming = (next: boolean) => {
    setStreamingState(next);
    try {
      sessionStorage.setItem(STREAMING_KEY, next ? "1" : "0");
    } catch {
      // Ignore storage restrictions.
    }
  };
  const [focusSeq, setFocusSeq] = useState(0);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [inspectorFullscreen, setInspectorFullscreen] = useState(false);
  const [compactDebugPane, setCompactDebugPane] = useState<"chat" | "inspector">("inspector");
  const [inspectedTargetKey, setInspectedTargetKey] = useState<string | null>(null);
  const [dualViewer, setDualViewer] = useState(false);
  const [matePreset, setMatePreset] = useState<"member" | "guest" | "agent">("member");
  const [anonymityMode, setAnonymityMode] = useState<AnonymityMode>("hmac_persistent");
  const isDesktop = useMedia(DESKTOP);
  const wide = useMedia(WIDE);

  useEffect(() => {
    if (initialDebug) setUiMode("debug");
  }, [initialDebug, setUiMode]);

  const isDebug = uiMode === "debug";
  const splitViewers = isDebug && dualViewer && wide && !inspectorFullscreen;

  const activeChat = useMemo(() => {
    if (client.chats.length === 0) return null;
    return client.chats.find((c) => c.id === selectedChatId) ?? client.chats[0]!;
  }, [client.chats, selectedChatId]);

  const activeChatId = activeChat?.id ?? "";
  const activeChatTitle = activeChat?.title ?? "New chat";
  const activeChatModel = activeChat?.model;
  const activeDs: DesignSystemId = activeChat?.designSystem ?? "pika";
  const dsMeta = DESIGN_SYSTEM_META[activeDs];
  const activeMessages = activeChat?.messages;
  const activeCardSnapshots = activeChat?.cardSnapshots;
  const connModels = client.conn.models;
  const connProvider = client.conn.provider;
  const connModel = client.conn.model;
  const connLink = client.conn.link;

  const chatCards = useMemo<readonly InspectedChatCard[]>(() => {
    if (!activeChatId || !activeMessages) return [];
    const out: InspectedChatCard[] = [];
    let cardNum = 0;
    for (const m of activeMessages) {
      if (m.role !== "assistant") continue;
      const segs = parseMessageSegments(m.content);
      const badge = formatModelBadge(m.provider, m.model);
      segs.forEach((seg, idx) => {
        if (seg.kind !== "sprout") return;
        cardNum += 1;
        const surfaceId = `${m.id}-${idx}`;
        const fnMatch = seg.content.match(/export\s+default\s+function\s+([A-Za-z0-9_]+)/);
        const name = fnMatch?.[1] ?? `Card #${cardNum}`;
        out.push({
          key: `card:${activeChatId}:${surfaceId}`,
          surfaceId,
          label: `#${cardNum} ${name}`,
          designSystem: m.designSystem ?? activeDs,
          source: seg.content,
          streaming: m.status === "streaming",
          modelLabel: badge?.label ?? null,
          snapshot: activeCardSnapshots?.[surfaceId],
        });
      });
    }
    return out;
  }, [activeCardSnapshots, activeChatId, activeDs, activeMessages]);

  const effectiveInspectedKey = useMemo(() => {
    if (inspectedTargetKey) {
      if (inspectedTargetKey.startsWith("sample:")) return inspectedTargetKey;
      if (chatCards.some((c) => c.key === inspectedTargetKey)) return inspectedTargetKey;
    }
    return chatCards.at(-1)?.key ?? null;
  }, [chatCards, inspectedTargetKey]);

  const modelSelectOptions = useMemo<readonly ModelSelectOption[]>(
    () =>
      connModels.map((m) => ({
        label: conciseModelLabel(m.label, m.model),
        value: m.id,
        provider: m.provider,
        model: m.model,
      })),
    [connModels],
  );

  const activeModelOption = useMemo(() => {
    if (activeChatModel) {
      const found = connModels.find((m) => m.id === activeChatModel || m.model === activeChatModel);
      if (found) return found;
    }
    return connModels[0] ?? null;
  }, [activeChatModel, connModels]);

  const activeModelId = activeModelOption?.id ?? activeChatModel ?? "";
  const activeModelBadge = useMemo(
    () =>
      formatModelBadge(
        activeModelOption ? activeModelOption.provider : connProvider,
        activeModelOption ? activeModelOption.model : connModel,
      ),
    [activeModelOption, connModel, connProvider],
  );
  const line = statusMeta(client.conn, activeModelBadge?.label);

  useEffect(() => {
    setEditingTitle(false);
  }, [activeChatId]);

  useEffect(() => {
    if (!isDesktop) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isDesktop]);

  const handleNewChat = async () => {
    const created = await client.createChat({
      designSystem: activeDs,
      ...(activeModelId ? { model: activeModelId } : {}),
    });
    if (created) {
      setSelectedChatId(created.id);
      setFocusSeq((n) => n + 1);
    }
  };

  const handleSelectChat = (chatId: string) => {
    setSelectedChatId(chatId);
    setMobileMenuOpen(false);
    setFocusSeq((n) => n + 1);
  };

  const handleDeleteChat = async (chatId: string) => {
    const remaining = client.chats.filter((c) => c.id !== chatId);
    const res = await client.deleteChat(chatId);
    if (chatId === activeChatId) {
      const next = remaining[0]?.id ?? res.replacementChat?.id ?? "";
      setSelectedChatId(next);
    }
  };

  const handleChangeDesignSystem = (ds: DesignSystemId) => {
    if (!activeChatId || ds === activeDs) return;
    void client.updateChat(activeChatId, { designSystem: ds });
  };

  const handleChangeModel = (modelId: string) => {
    if (!activeChatId || !modelId || modelId === activeModelId) return;
    void client.updateChat(activeChatId, { model: modelId });
  };

  const handleInspectCard = (key: string) => {
    setInspectedTargetKey(key);
    setDualViewer(false);
    if (!wide) setCompactDebugPane("inspector");
  };

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = titleInput.trim();
    if (!activeChatId || !trimmed || trimmed === activeChatTitle) return;
    void client.updateChat(activeChatId, { title: trimmed });
  };

  const renderModelOptionLabel = (opt: ModelSelectOption): ReactNode => (
    <span className="chat-model-opt">
      <ModelBrandIcon provider={opt.provider} model={opt.model} size={14} />
      <span className="chat-model-opt-text">{opt.label}</span>
    </span>
  );

  const renderChatList = (inDrawer = false) => (
    <div className="chat-list" data-testid={inDrawer ? undefined : "chat-list"}>
      {client.chats.map((c) => {
        const isActive = c.id === activeChatId;
        const isStreaming = c.messages.some((m) => m.role === "assistant" && m.streaming);
        return (
          <div key={c.id} className="chat-list-row" data-active={isActive ? "" : undefined}>
            <button
              type="button"
              className="chat-list-btn"
              data-active={isActive ? "" : undefined}
              data-testid={inDrawer ? undefined : `chat-item-${c.id}`}
              aria-current={isActive ? "page" : undefined}
              onClick={() => handleSelectChat(c.id)}
            >
              <span className="chat-list-icon" aria-hidden>
                {isStreaming ? <span className="chat-list-pulse" title="Generating" /> : <ChatIcon size={14} />}
              </span>
              <span className="chat-list-title" title={c.title}>
                {c.title}
              </span>
              {isDebug ? (
                <Tag size="tiny" bordered={false} type={isActive ? "primary" : "default"} className="chat-list-ds">
                  {DS_SHORT[c.designSystem]}
                </Tag>
              ) : null}
            </button>
            {token ? (
              <Button
                attrType="button"
                quaternary
                circle
                size="tiny"
                className="chat-list-delete"
                aria-label={`Delete ${c.title}`}
                title="Delete chat"
                data-testid={inDrawer ? undefined : `delete-chat-${c.id}`}
                icon={<TrashIcon size={13} />}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleDeleteChat(c.id);
                }}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );

  const sidebarContent = (
    <aside className="chat-sidebar" aria-label="Workspace">
      <div className="chat-sidebar-head">
        <span className="chat-brand-emblem" aria-hidden>
          <SproutIcon size={16} />
        </span>
        <span className="chat-brand-title">Sprout</span>
        {isDebug ? (
          <Tag size="tiny" type="primary" bordered={false}>
            Debug
          </Tag>
        ) : null}
        <Tooltip content="Collapse sidebar (⌘B)" placement="right">
          <Button
            attrType="button"
            quaternary
            circle
            size="tiny"
            className="chat-sidebar-collapse-btn"
            aria-label="Collapse sidebar"
            data-testid="collapse-sidebar-btn"
            icon={<SidebarCloseIcon size={15} />}
            onClick={() => setSidebarCollapsed(true)}
          />
        </Tooltip>
      </div>

      <div className="chat-new-wrap">
        <Button
          attrType="button"
          secondary
          block
          size="small"
          className="chat-new-btn"
          data-testid="new-chat-btn"
          disabled={!token || connLink !== "live"}
          icon={<PlusIcon size={14} />}
          onClick={() => void handleNewChat()}
        >
          New chat
        </Button>
      </div>

      <ScrollArea
        className="chat-sidebar-body"
        contentClassName="chat-sidebar-body-content"
        size="small"
        orientation="vertical"
      >
        <div className="chat-sidebar-group">Conversations</div>
        {renderChatList(false)}
      </ScrollArea>

      <div className="chat-sidebar-foot">
        <ThemeAppearanceBar
          themeName={themeName}
          themeMode={themeMode}
          onSelectTheme={setThemeName}
          onToggleMode={toggleThemeMode}
        />
        <div className="chat-foot-meta">
          <div className="chat-status" data-testid="server-status" data-link={connLink}>
            <AttentionDot type={line.dot} size="small" />
            <span className="chat-status-text" title={activeModelBadge?.detail ?? line.text}>
              {line.text}
            </span>
          </div>
        </div>
      </div>
    </aside>
  );

  const chatPaneWithDebugBar = (
    <div className="chat-column-pane">
      {isDebug ? (
        <div className="chat-pane-debug-bar" data-testid="chat-debug-bar">
          <span className="chat-debug-label">
            <DebugIcon size={13} />
            Chat DS
          </span>
          <SegmentedControl
            size="small"
            itemWidth="content"
            aria-label="Chat Host Design System"
            options={DS_SEGMENT_OPTIONS}
            value={activeDs}
            disabled={!activeChatId || !token}
            onUpdateValue={handleChangeDesignSystem}
          />
          {wide ? (
            <label
              className="chat-switch"
              title="Compare two side-by-side live clients syncing V2 shared state instead of the Inspector pane."
            >
              <SplitViewIcon size={13} />
              <Switch
                size="small"
                value={dualViewer}
                onUpdateValue={setDualViewer}
                aria-label="Dual live viewers"
                data-testid="second-viewer-switch"
              />
              <span>2nd viewer</span>
            </label>
          ) : null}
          {splitViewers ? (
            <>
              <Select
                aria-label="Second viewer role"
                size="small"
                consistentMenuWidth={false}
                className="chat-role-select"
                options={VIEWER_ROLE_OPTIONS}
                value={matePreset}
                onUpdateValue={(val) => {
                  if (val === "member" || val === "guest" || val === "agent") setMatePreset(val);
                }}
              />
              <Select
                aria-label="Anonymity tier"
                size="small"
                consistentMenuWidth={false}
                className="chat-role-select"
                options={ANONYMITY_OPTIONS}
                value={anonymityMode}
                onUpdateValue={(val) => {
                  if (val === "hmac_persistent" || val === "hmac_until_lock" || val === "one_way") {
                    setAnonymityMode(val);
                  }
                }}
              />
            </>
          ) : null}
        </div>
      ) : null}

      <ChannelPane
        role="you"
        anonymityMode={anonymityMode}
        pikaTheme={pikaTheme}
        themeMode={themeMode}
        debugMode={isDebug}
        inspectedCardKey={effectiveInspectedKey}
        onInspectCard={handleInspectCard}
        token={token}
        client={client}
        chat={activeChat}
        split={splitViewers}
        streaming={streaming}
        focusSeq={focusSeq}
        onStreaming={setStreaming}
        onChangeDesignSystem={handleChangeDesignSystem}
      />
    </div>
  );

  const inspectorNode = (
    <DebugInspector
      chatCards={chatCards}
      selectedTargetKey={effectiveInspectedKey}
      onSelectTargetKey={setInspectedTargetKey}
      pikaTheme={pikaTheme}
      themeMode={themeMode}
      fullscreen={inspectorFullscreen && wide}
      onToggleFullscreen={wide ? () => setInspectorFullscreen((v) => !v) : undefined}
    />
  );

  const mainContent = (
    <main className="chat-main" data-ui-mode={uiMode}>
      <header className="chat-header">
        {!isDesktop ? (
          <Button
            attrType="button"
            quaternary
            circle
            size="small"
            className="chat-mobile-menu-btn"
            aria-label="Open navigation menu"
            data-testid="mobile-menu-btn"
            icon={<MenuIcon size={16} />}
            onClick={() => setMobileMenuOpen(true)}
          />
        ) : sidebarCollapsed ? (
          <Tooltip content="Expand sidebar (⌘B)" placement="bottom">
            <Button
              attrType="button"
              quaternary
              circle
              size="small"
              aria-label="Expand sidebar"
              data-testid="expand-sidebar-btn"
              icon={<SidebarOpenIcon size={16} />}
              onClick={() => setSidebarCollapsed(false)}
            />
          </Tooltip>
        ) : null}

        <div className="chat-header-content">
          {editingTitle ? (
            <input
              className="chat-title-input"
              aria-label="Chat title"
              autoFocus
              value={titleInput}
              onChange={(e) => setTitleInput(e.currentTarget.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitTitle();
                if (e.key === "Escape") setEditingTitle(false);
              }}
            />
          ) : (
            <div className="chat-title-row">
              <h1 className="chat-title" data-testid="active-chat-title">
                {activeChatTitle}
              </h1>
              {activeChat && token ? (
                <Button
                  attrType="button"
                  quaternary
                  circle
                  size="tiny"
                  className="chat-title-edit"
                  aria-label="Rename chat"
                  title="Rename chat"
                  icon={<EditIcon size={12} />}
                  onClick={() => {
                    setTitleInput(activeChat.title);
                    setEditingTitle(true);
                  }}
                />
              ) : null}
            </div>
          )}
          {isDebug ? (
            <div className="chat-header-meta">
              {dsMeta.label} · {dsMeta.subtitle}
            </div>
          ) : null}
        </div>

        <div className="chat-header-tools">
          {modelSelectOptions.length > 1 ? (
            <div className="chat-header-model-wrap" title={activeModelBadge?.detail ?? line.text}>
              <AttentionDot type={line.dot} size="small" />
              <Select<string, ModelSelectOption>
                aria-label="Active model"
                size="small"
                consistentMenuWidth={false}
                className="chat-model-select"
                options={modelSelectOptions}
                value={activeModelId}
                disabled={!activeChatId || !token}
                renderLabel={(opt) => renderModelOptionLabel(opt)}
                onUpdateValue={(val) => {
                  if (typeof val === "string") handleChangeModel(val);
                }}
              />
            </div>
          ) : activeModelBadge ? (
            <Tag
              size="small"
              bordered
              type={activeModelBadge.isMock ? "default" : "primary"}
              icon={
                <ModelBrandIcon
                  provider={activeModelOption?.provider ?? connProvider}
                  model={activeModelOption?.model ?? connModel}
                  size={12}
                />
              }
              className={activeModelBadge.isMock ? "chat-header-model chat-header-model--mock" : "chat-header-model"}
              title={activeModelBadge.detail}
              data-testid="header-model-pill"
            >
              {activeModelBadge.label}
            </Tag>
          ) : null}

          <div className="chat-ui-mode-wrap" data-testid="ui-mode-toggle">
            <SegmentedControl<PlaygroundUiMode>
              size="small"
              itemWidth="content"
              aria-label="Playground mode"
              options={UI_MODE_OPTIONS}
              value={uiMode}
              onUpdateValue={setUiMode}
            />
          </div>
        </div>
      </header>

      {isDebug && !wide ? (
        <div className="chat-compact-debug-bar">
          <SegmentedControl<"chat" | "inspector">
            size="small"
            block
            aria-label="Debug view"
            options={COMPACT_DEBUG_PANE_OPTIONS}
            value={compactDebugPane}
            onUpdateValue={setCompactDebugPane}
          />
        </div>
      ) : null}

      <div className="chat-panes" data-split={splitViewers ? "" : undefined}>
        {!isDebug ? (
          chatPaneWithDebugBar
        ) : !wide ? (
          compactDebugPane === "chat" ? chatPaneWithDebugBar : inspectorNode
        ) : inspectorFullscreen ? (
          inspectorNode
        ) : splitViewers && activeChatId ? (
          <Split direction="horizontal" autoSaveId="sprout-playground-viewers-split" className="chat-viewers-split">
            <SplitPanel id="viewer-you" defaultSize="50%" minSize="30%">
              {chatPaneWithDebugBar}
            </SplitPanel>
            <SplitHandle indicator aria-label="Resize viewers" />
            <SplitPanel id="viewer-mate" defaultSize="50%" minSize="30%">
              <TeammateViewer
                token={token}
                activeChatId={activeChatId}
                streaming={streaming}
                actorPreset={matePreset}
                anonymityMode={anonymityMode}
                pikaTheme={pikaTheme}
                themeMode={themeMode}
                debugMode
                inspectedCardKey={effectiveInspectedKey}
                onInspectCard={handleInspectCard}
                onStreaming={setStreaming}
              />
            </SplitPanel>
          </Split>
        ) : (
          <Split direction="horizontal" autoSaveId="sprout-playground-debug-split" className="chat-viewers-split">
            <SplitPanel id="debug-chat" defaultSize="50%" minSize="32%">
              {chatPaneWithDebugBar}
            </SplitPanel>
            <SplitHandle indicator={false} aria-label="Resize chat and inspector" />
            <SplitPanel id="debug-inspector" defaultSize="50%" minSize="34%">
              {inspectorNode}
            </SplitPanel>
          </Split>
        )}
      </div>
    </main>
  );

  return (
    <ConfigProvider theme={pikaTheme} themeMode={themeMode}>
      <Toaster />
      <div className="chat-shell" data-testid="chat-shell" data-theme-name={themeName} data-ui-mode={uiMode}>
        {isDesktop ? (
          <Split direction="horizontal" autoSaveId="sprout-playground-shell-split" className="chat-split">
            <SplitPanel
              id="sidebar"
              defaultSize={264}
              minSize={204}
              maxSize={380}
              resizePolicy="fixed"
              collapsible
              collapsedSize={0}
              collapseThreshold={48}
              collapsed={sidebarCollapsed}
              onUpdateCollapsed={setSidebarCollapsed}
              className="chat-split-sidebar"
            >
              {sidebarContent}
            </SplitPanel>
            <SplitHandle indicator={false} aria-label="Resize sidebar" className="chat-split-handle" />
            <SplitPanel id="main" minSize="55%" className="chat-split-main">
              {mainContent}
            </SplitPanel>
          </Split>
        ) : (
          <>
            {mainContent}
            <Drawer show={mobileMenuOpen} onUpdateShow={setMobileMenuOpen} placement="left" width={300}>
              <DrawerContent title="Sprout Playground" closable onClose={() => setMobileMenuOpen(false)}>
                <div className="chat-drawer-stack" data-testid="mobile-drawer">
                  <Button
                    attrType="button"
                    secondary
                    block
                    size="small"
                    disabled={!token || connLink !== "live"}
                    icon={<PlusIcon size={14} />}
                    onClick={() => {
                      setMobileMenuOpen(false);
                      void handleNewChat();
                    }}
                  >
                    New chat
                  </Button>

                  <div className="chat-mobile-section">
                    <div className="chat-mobile-label">Mode</div>
                    <SegmentedControl<PlaygroundUiMode>
                      size="small"
                      block
                      options={UI_MODE_OPTIONS}
                      value={uiMode}
                      onUpdateValue={setUiMode}
                    />
                  </div>

                  {modelSelectOptions.length > 0 ? (
                    <div className="chat-mobile-section">
                      <div className="chat-mobile-label">Model</div>
                      <Select<string, ModelSelectOption>
                        aria-label="Model"
                        size="small"
                        options={modelSelectOptions}
                        value={activeModelId}
                        disabled={!activeChatId || !token || modelSelectOptions.length <= 1}
                        renderLabel={(opt) => renderModelOptionLabel(opt)}
                        onUpdateValue={(val) => {
                          if (typeof val === "string") handleChangeModel(val);
                        }}
                      />
                    </div>
                  ) : null}

                  <div className="chat-mobile-section chat-mobile-chats-wrap">
                    <div className="chat-mobile-label">Conversations ({client.chats.length})</div>
                    <ScrollArea className="chat-mobile-chats" size="small" orientation="vertical">
                      {renderChatList(true)}
                    </ScrollArea>
                  </div>

                  <div className="chat-drawer-foot">
                    <ThemeAppearanceBar
                      themeName={themeName}
                      themeMode={themeMode}
                      onSelectTheme={setThemeName}
                      onToggleMode={toggleThemeMode}
                    />
                    <div className="chat-foot-meta">
                      <div className="chat-status" data-link={connLink}>
                        <AttentionDot type={line.dot} size="small" />
                        <span className="chat-status-text">{line.text}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </DrawerContent>
            </Drawer>
          </>
        )}
      </div>
    </ConfigProvider>
  );
}
