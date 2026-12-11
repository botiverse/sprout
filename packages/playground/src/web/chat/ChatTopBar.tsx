import type { ReactNode } from "react";
import { AttentionDot, Button, Kbd, Popover, SegmentedControl, Select, Tag, Tooltip } from "@pika-lab/react";
import type { AttentionDotType, PikaTheme, ThemeMode } from "@pika-lab/react";
import type { AnonymityMode } from "@sprout-build/protocol";
import { UI_MODE } from "../../shared/constants";
import type { PlaygroundUiMode } from "../usePikaAppearance";
import { ChannelPane } from "./ChannelPane";
import {
  ANONYMITY_OPTIONS,
  DEBUG_RIGHT_PANE_OPTIONS,
  REPLY_DELIVERY_OPTIONS,
  UI_MODE_OPTIONS,
  renderModelOptionLabel,
} from "./chatAppConstants";
import type { DebugRightPane, ModelSelectOption, ReplyDeliveryOption } from "./chatAppConstants";
import type { ModelBadgeInfo, ModelOption, WireChat } from "./chatSync";
import { EditIcon, MenuIcon, ModelBrandIcon, SidebarIcon, SlidersIcon } from "./icons";
import { usePlaygroundClient } from "./usePlaygroundClient";

export function TeammateViewer({
  authenticated,
  bearerToken = "",
  onUnauthorized,
  activeChatId,
  streaming,
  actorPreset,
  anonymityMode,
  pikaTheme,
  themeMode,
  debugMode,
  onChangeActorPreset,
}: {
  authenticated: boolean;
  bearerToken?: string;
  onUnauthorized?: () => void;
  activeChatId: string;
  streaming: boolean;
  actorPreset: "member" | "guest" | "agent";
  anonymityMode: AnonymityMode;
  pikaTheme: PikaTheme;
  themeMode: ThemeMode;
  debugMode: boolean;
  onChangeActorPreset?(preset: "member" | "guest" | "agent"): void;
}): ReactNode {
  const mateClient = usePlaygroundClient({ authenticated, bearerToken, onUnauthorized });
  const mateChat = mateClient.chats.find((c) => c.id === activeChatId) ?? mateClient.chats[0] ?? null;
  return (
    <ChannelPane
      role="mate"
      actorPreset={actorPreset}
      anonymityMode={anonymityMode}
      pikaTheme={pikaTheme}
      themeMode={themeMode}
      debugMode={debugMode}
      onChangeActorPreset={onChangeActorPreset}
      authenticated={authenticated}
      client={mateClient}
      chat={mateChat}
      split
      streaming={streaming}
    />
  );
}

export interface ChatTopBarProps {
  readonly isDesktop: boolean;
  readonly wide: boolean;
  readonly sidebarCollapsed: boolean;
  readonly onOpenMobileMenu: () => void;
  readonly onExpandSidebar: () => void;
  readonly activeChat: WireChat | null;
  readonly activeChatTitle: string;
  readonly authenticated: boolean;
  readonly editingTitle: boolean;
  readonly titleInput: string;
  readonly onChangeTitleInput: (next: string) => void;
  readonly onStartEditTitle: () => void;
  readonly onCancelEditTitle: () => void;
  readonly onCommitTitle: () => void;
  readonly modelSelectOptions: readonly ModelSelectOption[];
  readonly activeModelId: string;
  readonly activeModelOption: ModelOption | null;
  readonly activeModelBadge: ModelBadgeInfo | null;
  readonly connLink: string;
  readonly connProvider: string | null;
  readonly connModel: string | null;
  readonly statusLine: { dot: AttentionDotType; text: string };
  readonly onChangeModel: (modelId: string) => void;
  readonly uiMode: PlaygroundUiMode;
  readonly onChangeUiMode: (mode: PlaygroundUiMode) => void;
  readonly inspectorFullscreen: boolean;
  readonly dualViewer: boolean;
  readonly streaming: boolean;
  readonly anonymityMode: AnonymityMode;
  readonly onChangeDualViewer: (on: boolean) => void;
  readonly onChangeStreaming: (on: boolean) => void;
  readonly onChangeAnonymityMode: (mode: AnonymityMode) => void;
}

export function ChatTopBar({
  isDesktop,
  wide,
  sidebarCollapsed,
  onOpenMobileMenu,
  onExpandSidebar,
  activeChat,
  activeChatTitle,
  authenticated,
  editingTitle,
  titleInput,
  onChangeTitleInput,
  onStartEditTitle,
  onCancelEditTitle,
  onCommitTitle,
  modelSelectOptions,
  activeModelId,
  activeModelOption,
  activeModelBadge,
  connLink,
  connProvider,
  connModel,
  statusLine,
  onChangeModel,
  uiMode,
  onChangeUiMode,
  inspectorFullscreen,
  dualViewer,
  streaming,
  anonymityMode,
  onChangeDualViewer,
  onChangeStreaming,
  onChangeAnonymityMode,
}: ChatTopBarProps): ReactNode {
  const activeChatId = activeChat?.id ?? "";
  const isDebug = uiMode === UI_MODE.DEBUG;
  const rightPaneValue: DebugRightPane = dualViewer ? "second-viewer" : "inspector";
  const replyDeliveryValue: ReplyDeliveryOption = streaming ? "stream" : "oneshot";
  const hasCustomDebugOpts = !streaming || anonymityMode !== "hmac_persistent";

  const sessionOptionsPopover = (
    <Popover
      trigger="click"
      placement="bottom-end"
      width={272}
      showArrow={false}
      content={
        <div className="chat-popover-stack" data-testid="debug-options-popover">
          <div className="chat-popover-field">
            <span className="chat-popover-label">Reply delivery</span>
            <SegmentedControl<ReplyDeliveryOption>
              size="small"
              block
              aria-label="Reply delivery mode"
              data-testid="streaming-toggle"
              options={REPLY_DELIVERY_OPTIONS}
              value={replyDeliveryValue}
              onUpdateValue={(val) => onChangeStreaming(val === "stream")}
            />
          </div>
          <div className="chat-popover-field">
            <span className="chat-popover-label">Anonymous votes</span>
            <Select<AnonymityMode>
              aria-label="Anonymous voting mode"
              size="small"
              options={ANONYMITY_OPTIONS}
              value={anonymityMode}
              onUpdateValue={(val) => {
                if (val === "hmac_persistent" || val === "hmac_until_lock" || val === "one_way") {
                  onChangeAnonymityMode(val);
                }
              }}
            />
          </div>
        </div>
      }
    >
      <Button
        attrType="button"
        quaternary={!hasCustomDebugOpts}
        secondary={hasCustomDebugOpts}
        type={hasCustomDebugOpts ? "primary" : "default"}
        size="small"
        className="chat-header-icon-btn"
        aria-label="Debug session options"
        data-testid="debug-options-btn"
        icon={<SlidersIcon size={13} />}
      >
        {isDesktop ? "Session" : undefined}
      </Button>
    </Popover>
  );

  return (
    <header className="chat-header">
      {!isDesktop ? (
        <Button
          attrType="button"
          quaternary
          size="small"
          className="chat-mobile-menu-btn"
          aria-label="Open navigation menu"
          data-testid="mobile-menu-btn"
          icon={<MenuIcon size={16} />}
          onClick={onOpenMobileMenu}
        />
      ) : sidebarCollapsed ? (
        <Tooltip
          content={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Expand sidebar <Kbd size="small" keys={["⌘", "B"]} />
            </span>
          }
          placement="bottom"
        >
          <Button
            attrType="button"
            quaternary
            size="small"
            aria-label="Expand sidebar"
            data-testid="expand-sidebar-btn"
            icon={<SidebarIcon size={16} />}
            onClick={onExpandSidebar}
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
            onChange={(e) => onChangeTitleInput(e.currentTarget.value)}
            onBlur={onCommitTitle}
            onKeyDown={(e) => {
              if (e.key === "Enter") onCommitTitle();
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onCancelEditTitle();
              }
            }}
          />
        ) : (
          <div className="chat-title-row">
            <h1 className="chat-title" data-testid="active-chat-title">
              {activeChatTitle}
            </h1>
            {activeChat && authenticated ? (
              <Tooltip content="Rename chat" placement="bottom">
                <Button
                  attrType="button"
                  quaternary
                  size="small"
                  className="chat-title-edit"
                  aria-label="Rename chat"
                  icon={<EditIcon size={14} />}
                  onClick={onStartEditTitle}
                />
              </Tooltip>
            ) : null}
          </div>
        )}
      </div>

      {isDesktop ? (
        <div className="chat-header-tools">
          {isDebug && wide && !inspectorFullscreen ? (
            <SegmentedControl<DebugRightPane>
              size="small"
              itemWidth="content"
              aria-label="Debug panel layout"
              data-testid="debug-right-pane-toggle"
              options={DEBUG_RIGHT_PANE_OPTIONS}
              value={rightPaneValue}
              onUpdateValue={(val) => onChangeDualViewer(val === "second-viewer")}
            />
          ) : null}

          {isDebug && !inspectorFullscreen ? sessionOptionsPopover : null}

          {isDebug && !inspectorFullscreen ? <span className="chat-header-divider" aria-hidden /> : null}

          {modelSelectOptions.length > 1 ? (
            <div className="chat-header-model-wrap" title={activeModelBadge?.detail ?? statusLine.text}>
              {connLink !== "live" ? <AttentionDot type={statusLine.dot} size="small" /> : null}
              <Select<string, ModelSelectOption>
                aria-label="Active model"
                size="small"
                consistentMenuWidth={false}
                className="chat-model-select"
                options={modelSelectOptions}
                value={activeModelId}
                disabled={!activeChatId || !authenticated}
                renderLabel={renderModelOptionLabel}
                onUpdateValue={(val) => {
                  if (typeof val === "string") onChangeModel(val);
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
              onUpdateValue={onChangeUiMode}
            />
          </div>
        </div>
      ) : isDebug ? (
        <div className="chat-header-tools">{sessionOptionsPopover}</div>
      ) : null}
    </header>
  );
}
