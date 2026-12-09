import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  AttentionDot,
  Button,
  ConfigProvider,
  Drawer,
  DrawerContent,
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
import { DESIGN_SYSTEM_META } from "../pikaCatalog";
import type { DesignSystemId } from "../pikaCatalog";
import { PIKA_THEME_PRESETS, usePikaAppearance } from "../usePikaAppearance";
import type { PlaygroundUiMode } from "../usePikaAppearance";
import { ChannelPane } from "./ChannelPane";
import { formatModelBadge } from "./chatSync";
import {
  ChatIcon,
  DebugIcon,
  EditIcon,
  InspectorIcon,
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

const DESKTOP = "(min-width: 768px)";
const WIDE = "(min-width: 1080px)";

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
      token={token}
      client={mateClient}
      chat={mateChat}
      split
      streaming={streaming}
      onStreaming={onStreaming}
    />
  );
}

export function ChatApp({ token, devHref }: { token: string; devHref: string }): ReactNode {
  const client = usePlaygroundClient(token);
  const { themeName, pikaTheme, themeMode, uiMode, setThemeName, toggleThemeMode, setUiMode } = usePikaAppearance();
  const [selectedChatId, setSelectedChatId] = useState<string>("");
  const [streaming, setStreaming] = useState(true);
  const [focusSeq, setFocusSeq] = useState(0);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [matePreset, setMatePreset] = useState<"member" | "guest" | "agent">("member");
  const [anonymityMode, setAnonymityMode] = useState<AnonymityMode>("hmac_persistent");
  const isDesktop = useMedia(DESKTOP);
  const wide = useMedia(WIDE);
  const [second, setSecond] = useState(false);

  const isDebug = uiMode === "debug";
  const split = isDebug && second && wide;

  const activeChat = useMemo(() => {
    if (client.chats.length === 0) return null;
    return client.chats.find((c) => c.id === selectedChatId) ?? client.chats[0]!;
  }, [client.chats, selectedChatId]);

  const activeChatId = activeChat?.id ?? "";
  const activeChatTitle = activeChat?.title ?? "New chat";
  const activeChatModel = activeChat?.model;
  const activeDs: DesignSystemId = activeChat?.designSystem ?? "pika";
  const dsMeta = DESIGN_SYSTEM_META[activeDs];
  const connModels = client.conn.models;
  const connProvider = client.conn.provider;
  const connModel = client.conn.model;
  const connLink = client.conn.link;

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

      <div className="chat-sidebar-body">
        <div className="chat-sidebar-group">Conversations</div>
        {renderChatList(false)}
      </div>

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
          {isDebug ? (
            <a className="chat-inspector-link" href={devHref} data-testid="dev-link" title="Open Sprout V2 Developer Inspector">
              <InspectorIcon size={13} />
              <span>Inspector</span>
            </a>
          ) : null}
        </div>
      </div>
    </aside>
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

      {isDebug ? (
        <div className="chat-debug-bar" data-testid="debug-toolbar">
          <div className="chat-debug-group">
            <span className="chat-debug-label">
              <DebugIcon size={13} />
              Host DS
            </span>
            <SegmentedControl
              size="small"
              itemWidth="content"
              aria-label="Host Design System"
              options={DS_SEGMENT_OPTIONS}
              value={activeDs}
              disabled={!activeChatId || !token}
              onUpdateValue={handleChangeDesignSystem}
            />
          </div>

          <div className="chat-debug-group">
            <label
              className="chat-switch"
              data-disabled={wide ? undefined : ""}
              title={
                wide
                  ? "Show two side-by-side live viewers with separate identities to verify shared V2 state sync."
                  : "Needs a wider window (>= 1080px) to show two viewers side by side."
              }
            >
              <SplitViewIcon size={13} />
              <Switch
                size="small"
                value={split}
                disabled={!wide}
                onUpdateValue={setSecond}
                aria-label="Show a second viewer"
                data-testid="second-viewer-switch"
              />
              <span className="chat-switch-text">Second viewer</span>
            </label>

            {split ? (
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

          <div className="chat-debug-spacer" />

          <a className="chat-inspector-pill" href={devHref} data-testid="debug-inspector-link">
            <InspectorIcon size={13} />
            <span>DevLab Inspector</span>
          </a>
        </div>
      ) : null}

      {isDebug && second && !wide ? (
        <div className="chat-hint">The second viewer needs a wider window (≥ 1080px); it returns automatically when there is room.</div>
      ) : null}

      <div className="chat-panes" data-split={split ? "" : undefined}>
        {split && activeChatId ? (
          <Split direction="horizontal" autoSaveId="sprout-playground-viewers-split" className="chat-viewers-split">
            <SplitPanel id="viewer-you" defaultSize="50%" minSize="30%">
              <ChannelPane
                role="you"
                anonymityMode={anonymityMode}
                pikaTheme={pikaTheme}
                themeMode={themeMode}
                debugMode={isDebug}
                token={token}
                client={client}
                chat={activeChat}
                split
                streaming={streaming}
                focusSeq={focusSeq}
                onStreaming={setStreaming}
                onChangeDesignSystem={handleChangeDesignSystem}
              />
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
                debugMode={isDebug}
                onStreaming={setStreaming}
              />
            </SplitPanel>
          </Split>
        ) : (
          <ChannelPane
            role="you"
            anonymityMode={anonymityMode}
            pikaTheme={pikaTheme}
            themeMode={themeMode}
            debugMode={isDebug}
            token={token}
            client={client}
            chat={activeChat}
            split={false}
            streaming={streaming}
            focusSeq={focusSeq}
            onStreaming={setStreaming}
            onChangeDesignSystem={handleChangeDesignSystem}
          />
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

                  {isDebug ? (
                    <div className="chat-mobile-section">
                      <div className="chat-mobile-label">Host Design System</div>
                      <SegmentedControl
                        size="small"
                        block
                        options={DS_SEGMENT_OPTIONS}
                        value={activeDs}
                        disabled={!activeChatId || !token}
                        onUpdateValue={handleChangeDesignSystem}
                      />
                    </div>
                  ) : null}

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

                  <div className="chat-mobile-section chat-mobile-chats">
                    <div className="chat-mobile-label">Conversations ({client.chats.length})</div>
                    {renderChatList(true)}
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
                      {isDebug ? (
                        <a
                          className="chat-inspector-link"
                          href={devHref}
                          onClick={() => setMobileMenuOpen(false)}
                        >
                          <InspectorIcon size={13} />
                          <span>Inspector</span>
                        </a>
                      ) : null}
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
