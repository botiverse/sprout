import type { ReactNode } from "react";
import { AttentionDot, Button, SegmentedControl, Select, Tag, Tooltip } from "@pika-lab/react";
import type { AttentionDotType, PikaTheme, ThemeMode } from "@pika-lab/react";
import type { AnonymityMode } from "@sprout/protocol";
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
import { EditIcon, MenuIcon, ModelBrandIcon, SidebarOpenIcon } from "./icons";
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
  inspectedCardKey,
  onInspectCard,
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
  inspectedCardKey?: string | null;
  onInspectCard?(key: string): void;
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
      inspectedCardKey={inspectedCardKey}
      onInspectCard={onInspectCard}
      onChangeActorPreset={onChangeActorPreset}
      authenticated={authenticated}
      client={mateClient}
      chat={mateChat}
      split
      streaming={streaming}
    />
  );
}

export interface ChatDebugBarProps {
  readonly wide: boolean;
  readonly inspectorFullscreen: boolean;
  readonly dualViewer: boolean;
  readonly splitViewers: boolean;
  readonly streaming: boolean;
  readonly anonymityMode: AnonymityMode;
  readonly onChangeDualViewer: (on: boolean) => void;
  readonly onChangeStreaming: (on: boolean) => void;
  readonly onChangeAnonymityMode: (mode: AnonymityMode) => void;
}

export function ChatDebugBar({
  wide,
  inspectorFullscreen,
  dualViewer,
  splitViewers,
  streaming,
  anonymityMode,
  onChangeDualViewer,
  onChangeStreaming,
  onChangeAnonymityMode,
}: ChatDebugBarProps): ReactNode {
  const rightPaneValue: DebugRightPane = dualViewer ? "second-viewer" : "inspector";
  const replyDeliveryValue: ReplyDeliveryOption = streaming ? "stream" : "oneshot";

  return (
    <div className="chat-debug-toolbar" data-testid="chat-debug-bar">
      {wide && !inspectorFullscreen ? (
        <div className="chat-debug-group">
          <Tooltip
            content="Switch the right pane between the code Inspector and a live 2nd user syncing shared state in real time."
            placement="bottom"
          >
            <span className="chat-debug-label">Right panel</span>
          </Tooltip>
          <SegmentedControl<DebugRightPane>
            size="small"
            itemWidth="content"
            aria-label="Debug right panel"
            data-testid="debug-right-pane-toggle"
            options={DEBUG_RIGHT_PANE_OPTIONS}
            value={rightPaneValue}
            onUpdateValue={(val) => onChangeDualViewer(val === "second-viewer")}
          />
        </div>
      ) : null}

      <div className="chat-debug-group">
        <Tooltip
          content="Streaming renders text and Sprout cards progressively as tokens arrive; One-shot waits for the full answer before rendering."
          placement="bottom"
        >
          <span className="chat-debug-label">Reply</span>
        </Tooltip>
        <SegmentedControl<ReplyDeliveryOption>
          size="small"
          itemWidth="content"
          aria-label="Reply delivery mode"
          data-testid="streaming-toggle"
          options={REPLY_DELIVERY_OPTIONS}
          value={replyDeliveryValue}
          onUpdateValue={(val) => onChangeStreaming(val === "stream")}
        />
      </div>

      {splitViewers ? (
        <div className="chat-debug-group">
          <Tooltip
            content="Controls how anonymous votes track voters without showing names: editable via HMAC, editable until locked, or strictly one-way."
            placement="bottom"
          >
            <span className="chat-debug-label">Anonymous votes</span>
          </Tooltip>
          <Select<AnonymityMode>
            aria-label="Anonymous voting mode"
            size="small"
            consistentMenuWidth={false}
            className="chat-debug-select"
            options={ANONYMITY_OPTIONS}
            value={anonymityMode}
            onUpdateValue={(val) => {
              if (val === "hmac_persistent" || val === "hmac_until_lock" || val === "one_way") {
                onChangeAnonymityMode(val);
              }
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

export interface ChatTopBarProps {
  readonly isDesktop: boolean;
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
  readonly connProvider: string | null;
  readonly connModel: string | null;
  readonly statusLine: { dot: AttentionDotType; text: string };
  readonly onChangeModel: (modelId: string) => void;
  readonly uiMode: PlaygroundUiMode;
  readonly onChangeUiMode: (mode: PlaygroundUiMode) => void;
}

export function ChatTopBar({
  isDesktop,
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
  connProvider,
  connModel,
  statusLine,
  onChangeModel,
  uiMode,
  onChangeUiMode,
}: ChatTopBarProps): ReactNode {
  const activeChatId = activeChat?.id ?? "";

  return (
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
          onClick={onOpenMobileMenu}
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
              if (e.key === "Escape") onCancelEditTitle();
            }}
          />
        ) : (
          <div className="chat-title-row">
            <h1 className="chat-title" data-testid="active-chat-title">
              {activeChatTitle}
            </h1>
            {activeChat && authenticated ? (
              <Button
                attrType="button"
                quaternary
                circle
                size="tiny"
                className="chat-title-edit"
                aria-label="Rename chat"
                title="Rename chat"
                icon={<EditIcon size={12} />}
                onClick={onStartEditTitle}
              />
            ) : null}
          </div>
        )}
      </div>

      <div className="chat-header-tools">
        {modelSelectOptions.length > 1 ? (
          <div className="chat-header-model-wrap" title={activeModelBadge?.detail ?? statusLine.text}>
            <AttentionDot type={statusLine.dot} size="small" />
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
    </header>
  );
}
