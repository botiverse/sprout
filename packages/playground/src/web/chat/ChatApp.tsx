import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  AppShellMainSlot,
  AppShellRoot,
  AppShellSidebarSlot,
  Avatar,
  AvatarFallback,
  Button,
  PanelHeader,
  PanelHeaderContent,
  PanelHeaderIcon,
  PanelHeading,
  PanelMeta,
  PanelTitle,
  SidebarBody,
  SidebarContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarHeaderTitle,
  SidebarItem,
  SidebarItemChannelIcon,
  SidebarItemContent,
  SidebarItemTitle,
  SidebarRoot,
  Status,
  Switch,
  ThemeProvider,
  ToastProvider,
  TooltipProvider,
} from "@botiverse/raft-ui";
import { DESIGN_SYSTEM_META } from "../pikaCatalog";
import type { DesignSystemId } from "../pikaCatalog";
import { ChannelPane } from "./ChannelPane";
import { ChatIcon, EditIcon, PlusIcon, TrashIcon } from "./icons";
import { usePlaygroundClient } from "./usePlaygroundClient";
import type { ConnectionInfo } from "./usePlaygroundClient";
import "./chat.css";

const DESIGN_SYSTEMS: readonly DesignSystemId[] = ["raft-ui", "pika", "open"];
const DS_SHORT: Record<DesignSystemId, string> = {
  "raft-ui": "Raft",
  pika: "Pika",
  open: "HTML",
};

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

function statusMeta(conn: ConnectionInfo | null): { presence: "online" | "busy" | "error" | "offline"; text: string } {
  if (!conn || !conn.hasToken) return { presence: "offline", text: "no access token" };
  if (conn.link === "live") {
    const label = conn.provider === "scripted" ? "scripted" : (conn.model ?? conn.provider ?? "live");
    return { presence: "online", text: `connected · ${label}` };
  }
  if (conn.link === "connecting") return { presence: "busy", text: "connecting…" };
  return { presence: "error", text: "server not reachable" };
}

function TeammateViewer({
  token,
  activeChatId,
  streaming,
  onStreaming,
}: {
  token: string;
  activeChatId: string;
  streaming: boolean;
  onStreaming(on: boolean): void;
}): ReactNode {
  const mateClient = usePlaygroundClient(token);
  const mateChat = mateClient.chats.find((c) => c.id === activeChatId) ?? mateClient.chats[0] ?? null;
  return (
    <ChannelPane
      role="mate"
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
  const [selectedChatId, setSelectedChatId] = useState<string>("");
  const [streaming, setStreaming] = useState(true);
  const [focusSeq, setFocusSeq] = useState(0);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState("");
  const wide = useMedia(WIDE);
  const [second, setSecond] = useState(false);
  const split = second && wide;

  const activeChat = useMemo(() => {
    if (client.chats.length === 0) return null;
    return client.chats.find((c) => c.id === selectedChatId) ?? client.chats[0]!;
  }, [client.chats, selectedChatId]);

  const activeChatId = activeChat?.id ?? "";
  const activeDs: DesignSystemId = activeChat?.designSystem ?? "raft-ui";
  const dsMeta = DESIGN_SYSTEM_META[activeDs];
  const line = statusMeta(client.conn);

  useEffect(() => {
    setEditingTitle(false);
  }, [activeChatId]);

  const handleNewChat = async () => {
    const created = await client.createChat({ designSystem: activeDs });
    if (created) {
      setSelectedChatId(created.id);
      setFocusSeq((n) => n + 1);
    }
  };

  const handleSelectChat = (chatId: string) => {
    setSelectedChatId(chatId);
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

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = titleInput.trim();
    if (!activeChatId || !trimmed || trimmed === activeChat?.title) return;
    void client.updateChat(activeChatId, { title: trimmed });
  };

  return (
    <ThemeProvider defaultMode="system">
      <TooltipProvider delay={400}>
        <ToastProvider viewportClassName="[--toast-viewport-bottom:9.5rem]">
          <AppShellRoot className="chat-shell" data-testid="chat-shell">
            <AppShellSidebarSlot className="chat-sidebar-slot">
              <SidebarRoot render={<nav aria-label="Workspace" />} className="chat-sidebar">
                <SidebarHeader>
                  <Avatar type="server" size="sm">
                    <AvatarFallback>S</AvatarFallback>
                  </Avatar>
                  <SidebarHeaderTitle>Sprout Playground</SidebarHeaderTitle>
                </SidebarHeader>

                <div className="chat-new-wrap">
                  <Button
                    type="button"
                    variant="outline"
                    size="md"
                    className="chat-new-btn"
                    data-testid="new-chat-btn"
                    disabled={!token || client.conn.link !== "live"}
                    onClick={() => void handleNewChat()}
                  >
                    <PlusIcon width={15} height={15} />
                    <span>New chat</span>
                  </Button>
                </div>

                <SidebarBody>
                  <SidebarContent className="min-h-0 flex-1">
                    <SidebarGroupLabel>Chats</SidebarGroupLabel>
                    <div className="chat-list" data-testid="chat-list">
                      {client.chats.map((c) => {
                        const isActive = c.id === activeChatId;
                        const isStreaming = c.messages.some((m) => m.role === "assistant" && m.streaming);
                        return (
                          <div key={c.id} className="chat-list-row" data-active={isActive ? "" : undefined}>
                            <SidebarItem
                              active={isActive}
                              aria-current={isActive ? "page" : undefined}
                              data-testid={`chat-item-${c.id}`}
                              className="chat-list-item"
                              onClick={() => handleSelectChat(c.id)}
                            >
                              <SidebarItemChannelIcon aria-hidden>
                                {isStreaming ? (
                                  <span className="chat-list-pulse" title="Generating" />
                                ) : (
                                  <ChatIcon width={14} height={14} />
                                )}
                              </SidebarItemChannelIcon>
                              <SidebarItemContent>
                                <SidebarItemTitle>{c.title}</SidebarItemTitle>
                              </SidebarItemContent>
                              <span className="chat-list-ds">{DS_SHORT[c.designSystem]}</span>
                            </SidebarItem>
                            {token ? (
                              <button
                                type="button"
                                className="chat-list-delete"
                                aria-label={`Delete ${c.title}`}
                                title="Delete chat"
                                data-testid={`delete-chat-${c.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleDeleteChat(c.id);
                                }}
                              >
                                <TrashIcon width={13} height={13} />
                              </button>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </SidebarContent>
                </SidebarBody>

                <div className="chat-sidebar-foot">
                  <div className="chat-status" data-testid="server-status" data-link={client.conn.link}>
                    <Status presence={line.presence} size="sm" aria-hidden />
                    <span className="chat-status-text">{line.text}</span>
                    {client.conn.link === "live" ? <span className="chat-status-transport">· live</span> : null}
                  </div>
                  {client.conn.link === "live" && client.conn.provider === "scripted" ? (
                    <div className="chat-status-note">no model: canned answers only</div>
                  ) : null}
                  <div className="chat-foot-links">
                    <a className="chat-link" href={devHref} data-testid="dev-link">
                      Developer tools
                    </a>
                  </div>
                </div>
              </SidebarRoot>
            </AppShellSidebarSlot>

            <AppShellMainSlot className="chat-main">
              <PanelHeader className="chat-header">
                <PanelHeaderIcon>
                  <ChatIcon width={16} height={16} />
                </PanelHeaderIcon>
                <PanelHeaderContent className="chat-header-content">
                  <PanelHeading>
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
                        <PanelTitle data-testid="active-chat-title">{activeChat?.title ?? "New chat"}</PanelTitle>
                        {activeChat && token ? (
                          <button
                            type="button"
                            className="chat-title-edit"
                            aria-label="Rename chat"
                            title="Rename chat"
                            onClick={() => {
                              setTitleInput(activeChat.title);
                              setEditingTitle(true);
                            }}
                          >
                            <EditIcon width={12} height={12} />
                          </button>
                        ) : null}
                      </div>
                    )}
                  </PanelHeading>
                  <PanelMeta>
                    <span className="truncate">
                      {dsMeta.label} ({dsMeta.subtitle})
                    </span>
                  </PanelMeta>
                </PanelHeaderContent>

                <div className="chat-header-tools">
                  <span className="chat-header-status" title={line.text}>
                    <Status presence={line.presence} size="sm" role="img" aria-label={line.text} />
                  </span>

                  <div className="chat-ds-segmented" role="group" aria-label="Host Design System">
                    {DESIGN_SYSTEMS.map((id) => (
                      <button
                        key={id}
                        type="button"
                        className="chat-ds-btn"
                        data-active={activeDs === id ? "" : undefined}
                        data-testid={`ds-${id}`}
                        disabled={!activeChatId || !token}
                        onClick={() => handleChangeDesignSystem(id)}
                      >
                        {DESIGN_SYSTEM_META[id].label}
                      </button>
                    ))}
                  </div>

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
                      checked={split}
                      disabled={!wide}
                      onCheckedChange={setSecond}
                      aria-label="Show a second viewer"
                      data-testid="second-viewer-switch"
                    />
                    <span className="chat-switch-text">Second viewer</span>
                  </label>
                </div>
              </PanelHeader>

              {second && !wide ? (
                <div className="chat-hint">The second viewer needs a wider window; it comes back when there is room.</div>
              ) : null}

              <div className="chat-panes" data-split={split ? "" : undefined}>
                <ChannelPane
                  role="you"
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
                    onStreaming={setStreaming}
                  />
                ) : null}
              </div>
            </AppShellMainSlot>
          </AppShellRoot>
        </ToastProvider>
      </TooltipProvider>
    </ThemeProvider>
  );
}
