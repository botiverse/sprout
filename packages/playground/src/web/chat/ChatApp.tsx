import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { ConfigProvider, Modal, SegmentedControl, Split, SplitHandle, SplitPanel, Toaster, toast } from "@pika-lab/react";
import type { AnonymityMode } from "@sprout/protocol";
import { CHAT_ROLE, DESIGN_SYSTEM_ID, MESSAGE_STATUS, STORAGE_KEY, UI_MODE } from "../../shared/constants";
import { parseMessageSegments } from "../../shared/parseMessage";
import { DebugInspector } from "../debug/DebugInspector";
import type { InspectedChatCard } from "../debug/DebugInspector";
import type { DesignSystemId } from "../hostRegistries";
import { usePikaAppearance } from "../usePikaAppearance";
import { ChannelPane } from "./ChannelPane";
import {
  COMPACT_DEBUG_PANE_OPTIONS,
  MEDIA_DESKTOP,
  MEDIA_WIDE,
  conciseModelLabel,
  readInitialStreaming,
  statusMeta,
  useMedia,
} from "./chatAppConstants";
import type { ModelSelectOption } from "./chatAppConstants";
import { ChatSidebar, MobileNavDrawer } from "./ChatSidebar";
import { formatModelBadge } from "./chatSync";
import { ChatDebugBar, ChatTopBar, TeammateViewer } from "./ChatTopBar";
import { usePlaygroundClient } from "./usePlaygroundClient";
import "./chat.css";

export function ChatApp({
  authenticated,
  bearerToken = "",
  onUnauthorized,
  initialDebug = false,
}: {
  authenticated: boolean;
  bearerToken?: string;
  onUnauthorized?: () => void;
  initialDebug?: boolean;
}): ReactNode {
  const client = usePlaygroundClient({ authenticated, bearerToken, onUnauthorized });
  const { themeName, pikaTheme, themeMode, uiMode, setThemeName, toggleThemeMode, setUiMode } =
    usePikaAppearance();
  const [selectedChatId, setSelectedChatId] = useState<string>("");
  const [streaming, setStreamingState] = useState<boolean>(readInitialStreaming);
  const setStreaming = (next: boolean) => {
    setStreamingState(next);
    try {
      sessionStorage.setItem(STORAGE_KEY.STREAMING, next ? "1" : "0");
    } catch {
      // Ignore storage restrictions.
    }
  };
  const [focusSeq, setFocusSeq] = useState(0);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return sessionStorage.getItem(STORAGE_KEY.SIDEBAR_COLLAPSED) === "1";
    } catch {
      return false;
    }
  });
  const updateSidebarCollapsed = (next: boolean | ((prev: boolean) => boolean)) => {
    setSidebarCollapsed((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      try {
        sessionStorage.setItem(STORAGE_KEY.SIDEBAR_COLLAPSED, resolved ? "1" : "0");
      } catch {
        // Ignore storage restrictions.
      }
      return resolved;
    });
  };
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [pendingDeleteChat, setPendingDeleteChat] = useState<{ id: string; title: string } | null>(null);
  const [inspectorFullscreen, setInspectorFullscreen] = useState(false);
  const [compactDebugPane, setCompactDebugPane] = useState<"chat" | "inspector">("chat");
  const [inspectedTargetKey, setInspectedTargetKey] = useState<string | null>(null);
  const [dualViewer, setDualViewer] = useState(false);
  const [matePreset, setMatePreset] = useState<"member" | "guest" | "agent">("member");
  const [anonymityMode, setAnonymityMode] = useState<AnonymityMode>("hmac_persistent");
  const isDesktop = useMedia(MEDIA_DESKTOP);
  const wide = useMedia(MEDIA_WIDE);

  useEffect(() => {
    if (initialDebug) setUiMode(UI_MODE.DEBUG);
  }, [initialDebug, setUiMode]);

  const isDebug = uiMode === UI_MODE.DEBUG;
  const splitViewers = isDebug && dualViewer && wide && !inspectorFullscreen;

  const activeChat = useMemo(() => {
    if (client.chats.length === 0) return null;
    return client.chats.find((c) => c.id === selectedChatId) ?? client.chats[0]!;
  }, [client.chats, selectedChatId]);

  const activeChatId = activeChat?.id ?? "";
  const activeChatTitle = activeChat?.title ?? "New chat";
  const activeChatModel = activeChat?.model;
  const activeDs: DesignSystemId = activeChat?.designSystem ?? DESIGN_SYSTEM_ID.PIKA;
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
      if (m.role !== CHAT_ROLE.ASSISTANT) continue;
      const badge = formatModelBadge(m.provider, m.model);
      const sproutItems =
        Array.isArray(m.parts) && m.parts.some((p) => p.kind === "sprout")
          ? m.parts
              .filter((p) => p.kind === "sprout")
              .map((p) => ({ surfaceId: p.surfaceId, content: p.content }))
          : parseMessageSegments(m.content)
              .map((seg, idx) => (seg.kind === "sprout" ? { surfaceId: `${m.id}-${idx}`, content: seg.content } : null))
              .filter((x): x is { surfaceId: string; content: string } => x !== null);
      for (const item of sproutItems) {
        cardNum += 1;
        const { surfaceId } = item;
        const fnMatch = item.content.match(/export\s+default\s+function\s+([A-Za-z0-9_]+)/);
        const name = fnMatch?.[1] ?? `Card #${cardNum}`;
        out.push({
          key: `card:${activeChatId}:${surfaceId}`,
          surfaceId,
          label: `#${cardNum} ${name}`,
          designSystem: m.designSystem ?? activeDs,
          source: item.content,
          streaming: Boolean(m.streaming) || m.status === MESSAGE_STATUS.STREAMING,
          modelLabel: badge?.label ?? null,
          snapshot: activeCardSnapshots?.[surfaceId],
        });
      }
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
  const statusLine = statusMeta(client.conn, activeModelBadge?.label);

  useEffect(() => {
    setEditingTitle(false);
  }, [activeChatId]);

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (isDesktop && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === "b" || key === "\\") {
          e.preventDefault();
          updateSidebarCollapsed((prev) => !prev);
          return;
        }
      }
      if (
        e.key === "Escape" &&
        inspectorFullscreen &&
        !editingTitle &&
        !pendingDeleteChat &&
        !mobileMenuOpen &&
        !e.defaultPrevented
      ) {
        setInspectorFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editingTitle, inspectorFullscreen, isDesktop, mobileMenuOpen, pendingDeleteChat]);

  const handleNewChat = async () => {
    const inheritModelId =
      activeModelOption && !activeModelOption.mock ? activeModelOption.id : undefined;
    const created = await client.createChat({
      designSystem: DESIGN_SYSTEM_ID.PIKA,
      ...(inheritModelId ? { model: inheritModelId } : {}),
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

  const requestDeleteChat = (chatId: string) => {
    const target = client.chats.find((c) => c.id === chatId);
    setPendingDeleteChat({ id: chatId, title: target?.title ?? "this chat" });
  };

  const handleDeleteChat = async (chatId: string): Promise<boolean> => {
    const remaining = client.chats.filter((c) => c.id !== chatId);
    const res = await client.deleteChat(chatId);
    if (!res.ok) return false;
    if (chatId === activeChatId) {
      const next = remaining[0]?.id ?? res.replacementChat?.id ?? "";
      setSelectedChatId(next);
    }
    return true;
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

  const activeInspectedCardKey = splitViewers ? null : effectiveInspectedKey;

  const primaryChatPane = (
    <div className="chat-column-pane">
      <ChannelPane
        role="you"
        anonymityMode={anonymityMode}
        pikaTheme={pikaTheme}
        themeMode={themeMode}
        debugMode={isDebug}
        inspectedCardKey={activeInspectedCardKey}
        onInspectCard={handleInspectCard}
        authenticated={authenticated}
        client={client}
        chat={activeChat}
        split={splitViewers}
        streaming={isDebug ? streaming : true}
        focusSeq={focusSeq}
      />
    </div>
  );

  const inspectorNode = (
    <DebugInspector
      chatCards={chatCards}
      selectedTargetKey={effectiveInspectedKey}
      onSelectTargetKey={setInspectedTargetKey}
      onSubmitChatCardOp={
        activeChatId
          ? (surfaceId, op, actorWithName, ds) =>
              client.submitSurfaceOp(activeChatId, surfaceId, {
                op,
                actor: actorWithName,
                designSystem: ds,
              })
          : undefined
      }
      pikaTheme={pikaTheme}
      themeMode={themeMode}
      fullscreen={inspectorFullscreen && wide}
      compact={!wide}
      onToggleFullscreen={wide ? () => setInspectorFullscreen((v) => !v) : undefined}
    />
  );

  const mainContent = (
    <main className="chat-main" data-ui-mode={uiMode}>
      <ChatTopBar
        isDesktop={isDesktop}
        sidebarCollapsed={sidebarCollapsed}
        onOpenMobileMenu={() => setMobileMenuOpen(true)}
        onExpandSidebar={() => updateSidebarCollapsed(false)}
        activeChat={activeChat}
        activeChatTitle={activeChatTitle}
        authenticated={authenticated}
        editingTitle={editingTitle}
        titleInput={titleInput}
        onChangeTitleInput={setTitleInput}
        onStartEditTitle={() => {
          if (activeChat) {
            setTitleInput(activeChat.title);
            setEditingTitle(true);
          }
        }}
        onCancelEditTitle={() => setEditingTitle(false)}
        onCommitTitle={commitTitle}
        modelSelectOptions={modelSelectOptions}
        activeModelId={activeModelId}
        activeModelOption={activeModelOption}
        activeModelBadge={activeModelBadge}
        connLink={connLink}
        connProvider={connProvider}
        connModel={connModel}
        statusLine={statusLine}
        onChangeModel={handleChangeModel}
        uiMode={uiMode}
        onChangeUiMode={setUiMode}
      />

      {isDebug ? (
        <ChatDebugBar
          wide={wide}
          inspectorFullscreen={inspectorFullscreen}
          dualViewer={dualViewer}
          splitViewers={splitViewers}
          streaming={streaming}
          anonymityMode={anonymityMode}
          onChangeDualViewer={setDualViewer}
          onChangeStreaming={setStreaming}
          onChangeAnonymityMode={setAnonymityMode}
        />
      ) : null}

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
          primaryChatPane
        ) : !wide ? (
          compactDebugPane === "chat" ? primaryChatPane : inspectorNode
        ) : inspectorFullscreen ? (
          inspectorNode
        ) : splitViewers && activeChatId ? (
          <Split direction="horizontal" autoSaveId="sprout-playground-viewers-split" className="chat-viewers-split">
            <SplitPanel id="viewer-you" defaultSize="50%" minSize="30%">
              {primaryChatPane}
            </SplitPanel>
            <SplitHandle indicator aria-label="Resize viewers" />
            <SplitPanel id="viewer-mate" defaultSize="50%" minSize="30%">
              <TeammateViewer
                authenticated={authenticated}
                bearerToken={bearerToken}
                onUnauthorized={onUnauthorized}
                activeChatId={activeChatId}
                streaming={streaming}
                actorPreset={matePreset}
                anonymityMode={anonymityMode}
                pikaTheme={pikaTheme}
                themeMode={themeMode}
                debugMode
                inspectedCardKey={activeInspectedCardKey}
                onInspectCard={handleInspectCard}
                onChangeActorPreset={setMatePreset}
              />
            </SplitPanel>
          </Split>
        ) : (
          <Split direction="horizontal" autoSaveId="sprout-playground-debug-split" className="chat-viewers-split">
            <SplitPanel id="debug-chat" defaultSize="50%" minSize="32%">
              {primaryChatPane}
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
              defaultSize={240}
              minSize={200}
              maxSize={360}
              resizePolicy="fixed"
              collapsible
              collapsedSize={0}
              collapseThreshold={48}
              collapsed={sidebarCollapsed}
              onUpdateCollapsed={updateSidebarCollapsed}
              className="chat-split-sidebar"
            >
              <ChatSidebar
                chats={client.chats}
                activeChatId={activeChatId}
                isDebug={isDebug}
                authenticated={authenticated}
                connLink={connLink}
                statusLine={statusLine}
                statusDetail={activeModelBadge?.detail}
                themeName={themeName}
                themeMode={themeMode}
                onSelectTheme={setThemeName}
                onToggleThemeMode={toggleThemeMode}
                onCollapseSidebar={() => updateSidebarCollapsed(true)}
                onNewChat={() => void handleNewChat()}
                onSelectChat={handleSelectChat}
                onDeleteChat={requestDeleteChat}
              />
            </SplitPanel>
            <SplitHandle indicator={false} aria-label="Resize sidebar" className="chat-split-handle" />
            <SplitPanel id="main" minSize="55%" className="chat-split-main">
              {mainContent}
            </SplitPanel>
          </Split>
        ) : (
          <>
            {mainContent}
            <MobileNavDrawer
              open={mobileMenuOpen}
              onUpdateOpen={setMobileMenuOpen}
              chats={client.chats}
              activeChatId={activeChatId}
              uiMode={uiMode}
              onChangeUiMode={setUiMode}
              modelSelectOptions={modelSelectOptions}
              activeModelId={activeModelId}
              onChangeModel={handleChangeModel}
              authenticated={authenticated}
              connLink={connLink}
              statusLine={statusLine}
              themeName={themeName}
              themeMode={themeMode}
              onSelectTheme={setThemeName}
              onToggleThemeMode={toggleThemeMode}
              onNewChat={() => void handleNewChat()}
              onSelectChat={handleSelectChat}
              onDeleteChat={requestDeleteChat}
            />
          </>
        )}
      </div>
      <Modal
        preset="alertdialog"
        type="error"
        show={pendingDeleteChat !== null}
        onUpdateShow={(open) => {
          if (!open) setPendingDeleteChat(null);
        }}
        title="Delete chat?"
        positiveText="Delete chat"
        negativeText="Cancel"
        onPositiveClick={async () => {
          if (!pendingDeleteChat) return;
          try {
            const ok = await handleDeleteChat(pendingDeleteChat.id);
            if (!ok) {
              toast.error("Could not delete chat");
              return false;
            }
            setPendingDeleteChat(null);
            return true;
          } catch (err) {
            toast.error("Could not delete chat", {
              description: err instanceof Error ? err.message : "Server unreachable",
            });
            return false;
          }
        }}
        onNegativeClick={() => {
          setPendingDeleteChat(null);
        }}
      >
        {pendingDeleteChat
          ? `Delete "${pendingDeleteChat.title}" and all of its messages? This cannot be undone.`
          : null}
      </Modal>
    </ConfigProvider>
  );
}
