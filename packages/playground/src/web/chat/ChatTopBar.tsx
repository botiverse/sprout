import type { ReactNode } from "react";
import { AttentionDot, Button, SegmentedControl, Select, Switch, Tag, Tooltip } from "@pika-lab/react";
import type { AttentionDotType, PikaTheme, ThemeMode } from "@pika-lab/react";
import type { AnonymityMode } from "@sprout/protocol";
import { DESIGN_SYSTEM_META } from "../hostRegistries";
import type { DesignSystemId } from "../hostRegistries";
import type { PlaygroundUiMode } from "../usePikaAppearance";
import { ChannelPane } from "./ChannelPane";
import {
  ANONYMITY_OPTIONS,
  DS_SEGMENT_OPTIONS,
  UI_MODE_OPTIONS,
  VIEWER_ROLE_OPTIONS,
  renderModelOptionLabel,
} from "./chatAppConstants";
import type { ModelSelectOption } from "./chatAppConstants";
import type { ModelBadgeInfo, ModelOption, WireChat } from "./chatSync";
import { DebugIcon, EditIcon, MenuIcon, ModelBrandIcon, SidebarOpenIcon, SplitViewIcon } from "./icons";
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
  onStreaming,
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
  onStreaming(on: boolean): void;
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
      authenticated={authenticated}
      client={mateClient}
      chat={mateChat}
      split
      streaming={streaming}
      onStreaming={onStreaming}
    />
  );
}

export interface ChatDebugBarProps {
  readonly activeDs: DesignSystemId;
  readonly disabled: boolean;
  readonly wide: boolean;
  readonly dualViewer: boolean;
  readonly splitViewers: boolean;
  readonly matePreset: "member" | "guest" | "agent";
  readonly anonymityMode: AnonymityMode;
  readonly onChangeDesignSystem: (ds: DesignSystemId) => void;
  readonly onChangeDualViewer: (on: boolean) => void;
  readonly onChangeMatePreset: (preset: "member" | "guest" | "agent") => void;
  readonly onChangeAnonymityMode: (mode: AnonymityMode) => void;
}

export function ChatDebugBar({
  activeDs,
  disabled,
  wide,
  dualViewer,
  splitViewers,
  matePreset,
  anonymityMode,
  onChangeDesignSystem,
  onChangeDualViewer,
  onChangeMatePreset,
  onChangeAnonymityMode,
}: ChatDebugBarProps): ReactNode {
  return (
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
        disabled={disabled}
        onUpdateValue={onChangeDesignSystem}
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
            onUpdateValue={onChangeDualViewer}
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
              if (val === "member" || val === "guest" || val === "agent") onChangeMatePreset(val);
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
                onChangeAnonymityMode(val);
              }
            }}
          />
        </>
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
  readonly isDebug: boolean;
  readonly activeDs: DesignSystemId;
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
  isDebug,
  activeDs,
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
  const dsMeta = DESIGN_SYSTEM_META[activeDs];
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
        {isDebug ? (
          <div className="chat-header-meta">
            {dsMeta.label} · {dsMeta.subtitle}
          </div>
        ) : null}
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
