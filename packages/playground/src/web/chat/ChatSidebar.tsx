import type { ReactNode } from "react";
import {
  AttentionDot,
  Button,
  Drawer,
  DrawerContent,
  ScrollArea,
  SegmentedControl,
  Select,
  Tag,
  Tooltip,
} from "@pika-lab/react";
import type { AttentionDotType, ThemeMode, ThemeName } from "@pika-lab/react";
import { CHAT_ROLE } from "../../shared/constants";
import { PIKA_THEME_PRESETS } from "../usePikaAppearance";
import type { PlaygroundUiMode } from "../usePikaAppearance";
import { DS_SHORT, UI_MODE_OPTIONS, renderModelOptionLabel } from "./chatAppConstants";
import type { ModelSelectOption } from "./chatAppConstants";
import type { WireChat } from "./chatSync";
import { ChatIcon, MoonIcon, PlusIcon, SidebarCloseIcon, SproutIcon, SunIcon, TrashIcon } from "./icons";

export function ThemeAppearanceBar({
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

function ChatList({
  chats,
  activeChatId,
  isDebug,
  authenticated,
  inDrawer,
  onSelectChat,
  onDeleteChat,
}: {
  chats: readonly WireChat[];
  activeChatId: string;
  isDebug: boolean;
  authenticated: boolean;
  inDrawer: boolean;
  onSelectChat: (chatId: string) => void;
  onDeleteChat: (chatId: string) => void;
}): ReactNode {
  return (
    <div className="chat-list" data-testid={inDrawer ? undefined : "chat-list"}>
      {chats.map((c) => {
        const isActive = c.id === activeChatId;
        const isStreaming = c.messages.some((m) => m.role === CHAT_ROLE.ASSISTANT && m.streaming);
        return (
          <div key={c.id} className="chat-list-row" data-active={isActive ? "" : undefined}>
            <button
              type="button"
              className="chat-list-btn"
              data-active={isActive ? "" : undefined}
              data-testid={inDrawer ? undefined : `chat-item-${c.id}`}
              aria-current={isActive ? "page" : undefined}
              onClick={() => onSelectChat(c.id)}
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
            {authenticated ? (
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
                  onDeleteChat(c.id);
                }}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export interface ChatSidebarProps {
  readonly chats: readonly WireChat[];
  readonly activeChatId: string;
  readonly isDebug: boolean;
  readonly authenticated: boolean;
  readonly connLink: string;
  readonly statusLine: { dot: AttentionDotType; text: string };
  readonly statusDetail?: string;
  readonly themeName: ThemeName;
  readonly themeMode: ThemeMode;
  readonly onSelectTheme: (name: ThemeName) => void;
  readonly onToggleThemeMode: () => void;
  readonly onCollapseSidebar: () => void;
  readonly onNewChat: () => void;
  readonly onSelectChat: (chatId: string) => void;
  readonly onDeleteChat: (chatId: string) => void;
}

export function ChatSidebar({
  chats,
  activeChatId,
  isDebug,
  authenticated,
  connLink,
  statusLine,
  statusDetail,
  themeName,
  themeMode,
  onSelectTheme,
  onToggleThemeMode,
  onCollapseSidebar,
  onNewChat,
  onSelectChat,
  onDeleteChat,
}: ChatSidebarProps): ReactNode {
  return (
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
            onClick={onCollapseSidebar}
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
          disabled={!authenticated || connLink !== "live"}
          icon={<PlusIcon size={14} />}
          onClick={onNewChat}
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
        <ChatList
          chats={chats}
          activeChatId={activeChatId}
          isDebug={isDebug}
          authenticated={authenticated}
          inDrawer={false}
          onSelectChat={onSelectChat}
          onDeleteChat={onDeleteChat}
        />
      </ScrollArea>

      <div className="chat-sidebar-foot">
        <ThemeAppearanceBar
          themeName={themeName}
          themeMode={themeMode}
          onSelectTheme={onSelectTheme}
          onToggleMode={onToggleThemeMode}
        />
        <div className="chat-foot-meta">
          <div className="chat-status" data-testid="server-status" data-link={connLink}>
            <AttentionDot type={statusLine.dot} size="small" />
            <span className="chat-status-text" title={statusDetail ?? statusLine.text}>
              {statusLine.text}
            </span>
          </div>
        </div>
      </div>
    </aside>
  );
}

export interface MobileNavDrawerProps {
  readonly open: boolean;
  readonly onUpdateOpen: (open: boolean) => void;
  readonly chats: readonly WireChat[];
  readonly activeChatId: string;
  readonly isDebug: boolean;
  readonly uiMode: PlaygroundUiMode;
  readonly onChangeUiMode: (mode: PlaygroundUiMode) => void;
  readonly modelSelectOptions: readonly ModelSelectOption[];
  readonly activeModelId: string;
  readonly onChangeModel: (modelId: string) => void;
  readonly authenticated: boolean;
  readonly connLink: string;
  readonly statusLine: { dot: AttentionDotType; text: string };
  readonly themeName: ThemeName;
  readonly themeMode: ThemeMode;
  readonly onSelectTheme: (name: ThemeName) => void;
  readonly onToggleThemeMode: () => void;
  readonly onNewChat: () => void;
  readonly onSelectChat: (chatId: string) => void;
  readonly onDeleteChat: (chatId: string) => void;
}

export function MobileNavDrawer({
  open,
  onUpdateOpen,
  chats,
  activeChatId,
  isDebug,
  uiMode,
  onChangeUiMode,
  modelSelectOptions,
  activeModelId,
  onChangeModel,
  authenticated,
  connLink,
  statusLine,
  themeName,
  themeMode,
  onSelectTheme,
  onToggleThemeMode,
  onNewChat,
  onSelectChat,
  onDeleteChat,
}: MobileNavDrawerProps): ReactNode {
  return (
    <Drawer show={open} onUpdateShow={onUpdateOpen} placement="left" width={300}>
      <DrawerContent title="Sprout Playground" closable onClose={() => onUpdateOpen(false)}>
        <div className="chat-drawer-stack" data-testid="mobile-drawer">
          <Button
            attrType="button"
            secondary
            block
            size="small"
            disabled={!authenticated || connLink !== "live"}
            icon={<PlusIcon size={14} />}
            onClick={() => {
              onUpdateOpen(false);
              onNewChat();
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
              onUpdateValue={onChangeUiMode}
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
                disabled={!activeChatId || !authenticated || modelSelectOptions.length <= 1}
                renderLabel={renderModelOptionLabel}
                onUpdateValue={(val) => {
                  if (typeof val === "string") onChangeModel(val);
                }}
              />
            </div>
          ) : null}

          <div className="chat-mobile-section chat-mobile-chats-wrap">
            <div className="chat-mobile-label">Conversations ({chats.length})</div>
            <ScrollArea className="chat-mobile-chats" size="small" orientation="vertical">
              <ChatList
                chats={chats}
                activeChatId={activeChatId}
                isDebug={isDebug}
                authenticated={authenticated}
                inDrawer
                onSelectChat={onSelectChat}
                onDeleteChat={onDeleteChat}
              />
            </ScrollArea>
          </div>

          <div className="chat-drawer-foot">
            <ThemeAppearanceBar
              themeName={themeName}
              themeMode={themeMode}
              onSelectTheme={onSelectTheme}
              onToggleMode={onToggleThemeMode}
            />
            <div className="chat-foot-meta">
              <div className="chat-status" data-link={connLink}>
                <AttentionDot type={statusLine.dot} size="small" />
                <span className="chat-status-text">{statusLine.text}</span>
              </div>
            </div>
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
