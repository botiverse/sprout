import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  AttentionDot,
  Avatar,
  Button,
  ConfigProvider,
  Drawer,
  DrawerContent,
  SegmentedControl,
  Select,
  Switch,
  Tag,
  Toaster,
  defaultTheme,
} from "@pika-lab/react";
import type { AttentionDotType, SegmentedControlOption, SelectOption, ThemeMode } from "@pika-lab/react";
import type { AnonymityMode } from "@sprout/protocol";
import { DESIGN_SYSTEM_META } from "../pikaCatalog";
import type { DesignSystemId } from "../pikaCatalog";
import { usePikaThemeMode } from "../usePikaThemeMode";
import { ChannelPane } from "./ChannelPane";
import { formatModelBadge } from "./chatSync";
import { ChatIcon, EditIcon, PlusIcon, TrashIcon } from "./icons";
import { usePlaygroundClient } from "./usePlaygroundClient";
import type { ConnectionInfo } from "./usePlaygroundClient";
import "./chat.css";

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

function statusMeta(
  conn: ConnectionInfo | null,
  activeModelLabel?: string | null,
): { dot: AttentionDotType; text: string } {
  if (!conn || !conn.hasToken) return { dot: "neutral", text: "no access token" };
  if (conn.link === "live") {
    const label = activeModelLabel ?? (conn.provider === "scripted" ? "scripted (mock)" : (conn.model ?? conn.provider ?? "live"));
    return { dot: "success", text: `connected · ${label}` };
  }
  if (conn.link === "connecting") return { dot: "warning", text: "connecting…" };
  return { dot: "error", text: "server not reachable" };
}

function TeammateViewer({
  token,
  activeChatId,
  streaming,
  actorPreset,
  anonymityMode,
  themeMode,
  onStreaming,
}: {
  token: string;
  activeChatId: string;
  streaming: boolean;
  actorPreset: "member" | "guest" | "agent";
  anonymityMode: AnonymityMode;
  themeMode: ThemeMode;
  onStreaming(on: boolean): void;
}): ReactNode {
  const mateClient = usePlaygroundClient(token);
  const mateChat = mateClient.chats.find((c) => c.id === activeChatId) ?? mateClient.chats[0] ?? null;
  return (
    <ChannelPane
      role="mate"
      actorPreset={actorPreset}
      anonymityMode={anonymityMode}
      themeMode={themeMode}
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
  const { themeMode, toggleThemeMode } = usePikaThemeMode();
  const [selectedChatId, setSelectedChatId] = useState<string>("");
  const [streaming, setStreaming] = useState(true);
  const [focusSeq, setFocusSeq] = useState(0);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState("");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [matePreset, setMatePreset] = useState<"member" | "guest" | "agent">("member");
  const [anonymityMode, setAnonymityMode] = useState<AnonymityMode>("hmac_persistent");
  const wide = useMedia(WIDE);
  const [second, setSecond] = useState(false);
  const split = second && wide;

  const activeChat = useMemo(() => {
    if (client.chats.length === 0) return null;
    return client.chats.find((c) => c.id === selectedChatId) ?? client.chats[0]!;
  }, [client.chats, selectedChatId]);

  const activeChatId = activeChat?.id ?? "";
  const activeDs: DesignSystemId = activeChat?.designSystem ?? "pika";
  const dsMeta = DESIGN_SYSTEM_META[activeDs];
  const models = client.conn.models;

  const modelSelectOptions = useMemo<readonly SelectOption<string>[]>(
    () => models.map((m) => ({ label: m.label, value: m.id })),
    [models],
  );

  const activeModelOption = useMemo(() => {
    if (activeChat?.model) {
      const found = models.find((m) => m.id === activeChat.model || m.model === activeChat.model);
      if (found) return found;
    }
    return models[0] ?? null;
  }, [activeChat?.model, models]);

  const activeModelId = activeModelOption?.id ?? activeChat?.model ?? "";
  const activeModelBadge = useMemo(
    () =>
      formatModelBadge(
        activeModelOption ? activeModelOption.provider : client.conn.provider,
        activeModelOption ? activeModelOption.model : client.conn.model,
      ),
    [activeModelOption, client.conn.model, client.conn.provider],
  );
  const line = statusMeta(client.conn, activeModelBadge?.label);

  useEffect(() => {
    setEditingTitle(false);
  }, [activeChatId]);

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
    if (!activeChatId || !trimmed || trimmed === activeChat?.title) return;
    void client.updateChat(activeChatId, { title: trimmed });
  };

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
                {isStreaming ? <span className="chat-list-pulse" title="Generating" /> : <ChatIcon width={14} height={14} />}
              </span>
              <span className="chat-list-title" title={c.title}>
                {c.title}
              </span>
              <Tag size="tiny" bordered={false} type={isActive ? "primary" : "default"} className="chat-list-ds">
                {DS_SHORT[c.designSystem]}
              </Tag>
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
                icon={<TrashIcon width={13} height={13} />}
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

  return (
    <ConfigProvider theme={defaultTheme} themeMode={themeMode}>
      <Toaster />
      <div className="chat-shell" data-testid="chat-shell">
        <aside className="chat-sidebar" aria-label="Workspace">
          <div className="chat-sidebar-head">
            <Avatar round size="small" className="chat-brand-avatar">
              S
            </Avatar>
            <span className="chat-brand-title">Sprout Playground</span>
            <Tag size="tiny" type="primary" bordered={false}>
              Pika
            </Tag>
          </div>

          <div className="chat-new-wrap">
            <Button
              attrType="button"
              secondary
              block
              size="medium"
              className="chat-new-btn"
              data-testid="new-chat-btn"
              disabled={!token || client.conn.link !== "live"}
              icon={<PlusIcon width={15} height={15} />}
              onClick={() => void handleNewChat()}
            >
              New chat
            </Button>
          </div>

          <div className="chat-sidebar-body">
            <div className="chat-sidebar-group">Chats</div>
            {renderChatList(false)}
          </div>

          <div className="chat-sidebar-foot">
            <div className="chat-status" data-testid="server-status" data-link={client.conn.link}>
              <AttentionDot type={line.dot} size="small" />
              <span className="chat-status-text" title={activeModelBadge?.detail ?? line.text}>
                {line.text}
              </span>
              {client.conn.link === "live" ? <span className="chat-status-transport">· live</span> : null}
            </div>
            {client.conn.link === "live" && activeModelBadge?.isMock ? (
              <div className="chat-status-note">no model: canned answers only</div>
            ) : null}
            <div className="chat-foot-links">
              <a className="chat-link" href={devHref} data-testid="dev-link">
                Developer tools
              </a>
              <Button attrType="button" quaternary size="tiny" onClick={toggleThemeMode}>
                {themeMode === "dark" ? "Light" : "Dark"}
              </Button>
            </div>
          </div>
        </aside>

        <Drawer show={mobileMenuOpen} onUpdateShow={setMobileMenuOpen} placement="left" width={300}>
          <DrawerContent title="Sprout Playground" closable onClose={() => setMobileMenuOpen(false)}>
            <div className="chat-drawer-stack" data-testid="mobile-drawer">
              <Button
                attrType="button"
                secondary
                block
                size="medium"
                disabled={!token || client.conn.link !== "live"}
                icon={<PlusIcon width={15} height={15} />}
                onClick={() => {
                  setMobileMenuOpen(false);
                  void handleNewChat();
                }}
              >
                New chat
              </Button>

              <div className="chat-mobile-section">
                <div className="chat-mobile-label">Card Design System</div>
                <SegmentedControl
                  size="small"
                  block
                  options={DS_SEGMENT_OPTIONS}
                  value={activeDs}
                  disabled={!activeChatId || !token}
                  onUpdateValue={(val) => handleChangeDesignSystem(val)}
                />
              </div>

              {modelSelectOptions.length > 0 ? (
                <div className="chat-mobile-section">
                  <div className="chat-mobile-label">Model</div>
                  <Select
                    aria-label="Model"
                    size="small"
                    options={modelSelectOptions}
                    value={activeModelId}
                    disabled={!activeChatId || !token || modelSelectOptions.length <= 1}
                    onUpdateValue={(val) => {
                      if (typeof val === "string") handleChangeModel(val);
                    }}
                  />
                </div>
              ) : null}

              <div className="chat-mobile-section chat-mobile-chats">
                <div className="chat-mobile-label">Chats ({client.chats.length})</div>
                {renderChatList(true)}
              </div>

              <div className="chat-drawer-foot">
                <div className="chat-status" data-link={client.conn.link}>
                  <AttentionDot type={line.dot} size="small" />
                  <span className="chat-status-text">{line.text}</span>
                </div>
                <div className="chat-foot-links">
                  <a className="chat-link" href={devHref} onClick={() => setMobileMenuOpen(false)}>
                    Developer tools
                  </a>
                  <Button attrType="button" quaternary size="tiny" onClick={toggleThemeMode}>
                    {themeMode === "dark" ? "Light" : "Dark"}
                  </Button>
                </div>
              </div>
            </div>
          </DrawerContent>
        </Drawer>

        <main className="chat-main">
          <header className="chat-header">
            <Button
              attrType="button"
              quaternary
              size="small"
              className="chat-mobile-menu-btn"
              aria-label="Open navigation menu"
              data-testid="mobile-menu-btn"
              onClick={() => setMobileMenuOpen(true)}
            >
              ☰
            </Button>

            <span className="chat-header-icon" aria-hidden>
              <ChatIcon width={16} height={16} />
            </span>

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
                    {activeChat?.title ?? "New chat"}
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
                      icon={<EditIcon width={12} height={12} />}
                      onClick={() => {
                        setTitleInput(activeChat.title);
                        setEditingTitle(true);
                      }}
                    />
                  ) : null}
                </div>
              )}
              <div className="chat-header-meta">
                {dsMeta.label} ({dsMeta.subtitle})
              </div>
            </div>

            <div className="chat-header-tools">
              <span className="chat-header-status" title={line.text}>
                <AttentionDot type={line.dot} size="small" label={line.text} />
              </span>

              {modelSelectOptions.length > 1 ? (
                <div className="chat-header-model-wrap" title={activeModelBadge?.detail ?? line.text}>
                  <AttentionDot type={line.dot} size="small" />
                  <Select
                    aria-label="Active model"
                    size="small"
                    consistentMenuWidth={false}
                    className="chat-model-select"
                    options={modelSelectOptions}
                    value={activeModelId}
                    disabled={!activeChatId || !token}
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
                  className={activeModelBadge.isMock ? "chat-header-model chat-header-model--mock" : "chat-header-model"}
                  title={activeModelBadge.detail}
                  data-testid="header-model-pill"
                >
                  <AttentionDot type={line.dot} size="small" />
                  <span>{activeModelBadge.label}</span>
                </Tag>
              ) : null}

              <div className="chat-ds-segmented">
                <SegmentedControl
                  size="small"
                  itemWidth="content"
                  aria-label="Host Design System"
                  options={DS_SEGMENT_OPTIONS}
                  value={activeDs}
                  disabled={!activeChatId || !token}
                  onUpdateValue={(val) => handleChangeDesignSystem(val)}
                />
              </div>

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

              <label
                className="chat-switch"
                data-disabled={wide ? undefined : ""}
                title={
                  wide
                    ? "Two side-by-side viewers of this chat with separate identities, to watch shared state stay in sync."
                    : "Needs a wider window: the two viewers are shown side by side."
                }
              >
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
            </div>
          </header>

          {second && !wide ? (
            <div className="chat-hint">The second viewer needs a wider window; it comes back when there is room.</div>
          ) : null}

          <div className="chat-panes" data-split={split ? "" : undefined}>
            <ChannelPane
              role="you"
              anonymityMode={anonymityMode}
              themeMode={themeMode}
              token={token}
              client={client}
              chat={activeChat}
              split={split}
              streaming={streaming}
              focusSeq={focusSeq}
              onStreaming={setStreaming}
              onChangeDesignSystem={handleChangeDesignSystem}
            />
            {split && activeChatId ? (
              <TeammateViewer
                token={token}
                activeChatId={activeChatId}
                streaming={streaming}
                actorPreset={matePreset}
                anonymityMode={anonymityMode}
                themeMode={themeMode}
                onStreaming={setStreaming}
              />
            ) : null}
          </div>
        </main>
      </div>
    </ConfigProvider>
  );
}
