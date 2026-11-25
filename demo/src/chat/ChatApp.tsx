import { useEffect, useState } from "react";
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
import { CHANNEL_NAME, ChannelPane } from "./ChannelPane";
import type { ConnectionInfo } from "./ChannelPane";
import { HashIcon, SproutIcon } from "./icons";
import "./chat.css";

const DESIGN_SYSTEMS: readonly DesignSystemId[] = ["raft-ui", "pika", "open"];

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

export function ChatApp({ token, devHref }: { token: string; devHref: string }): ReactNode {
  const [conn, setConn] = useState<ConnectionInfo | null>(null);
  const [designSystem, setDesignSystem] = useState<DesignSystemId>("raft-ui");
  const [streaming, setStreaming] = useState(true);
  const wide = useMedia(WIDE);
  const [second, setSecond] = useState(false);
  const split = second && wide;
  const line = statusMeta(conn);
  const dsMeta = DESIGN_SYSTEM_META[designSystem];

  const resetChat = async () => {
    if (!token) return;
    await fetch("/api/reset", { method: "POST", headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
  };

  return (
    <ThemeProvider defaultMode="system">
      <TooltipProvider delay={400}>
        <ToastProvider viewportClassName="[--toast-viewport-bottom:9.5rem]">
          <AppShellRoot className="chat-shell" data-testid="chat-shell">
            <AppShellSidebarSlot className="chat-sidebar-slot">
              <SidebarRoot render={<nav aria-label="Workspace" />} className="chat-sidebar">
                <SidebarHeader>
                  <Avatar type="server" size="sm"><AvatarFallback>S</AvatarFallback></Avatar>
                  <SidebarHeaderTitle>Sprout demo</SidebarHeaderTitle>
                </SidebarHeader>
                <SidebarBody>
                  <SidebarContent className="min-h-0 flex-1">
                    <SidebarGroupLabel>Channels</SidebarGroupLabel>
                    <SidebarItem active aria-current="page">
                      <SidebarItemChannelIcon aria-hidden><HashIcon /></SidebarItemChannelIcon>
                      <SidebarItemContent><SidebarItemTitle>{CHANNEL_NAME}</SidebarItemTitle></SidebarItemContent>
                    </SidebarItem>

                    <SidebarGroupLabel style={{ marginTop: 14 }}>Host Design System</SidebarGroupLabel>
                    {DESIGN_SYSTEMS.map((id) => (
                      <SidebarItem
                        key={id}
                        active={designSystem === id}
                        data-testid={`ds-${id}`}
                        onClick={() => setDesignSystem(id)}
                      >
                        <SidebarItemChannelIcon aria-hidden><SproutIcon width={14} height={14} /></SidebarItemChannelIcon>
                        <SidebarItemContent>
                          <SidebarItemTitle>{DESIGN_SYSTEM_META[id].label}</SidebarItemTitle>
                        </SidebarItemContent>
                      </SidebarItem>
                    ))}
                  </SidebarContent>
                </SidebarBody>
                <div className="chat-sidebar-foot">
                  <div className="chat-status" data-testid="server-status" data-link={conn?.link ?? "none"}>
                    <Status presence={line.presence} size="sm" aria-hidden />
                    <span className="chat-status-text">{line.text}</span>
                    {conn?.link === "live" ? <span className="chat-status-transport">· live</span> : null}
                  </div>
                  {conn?.link === "live" && conn.provider === "scripted" ? (
                    <div className="chat-status-note">no model: canned answers only</div>
                  ) : null}
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 4 }}>
                    <a className="chat-link" href={devHref} data-testid="dev-link">Developer tools</a>
                    {token ? (
                      <Button type="button" variant="ghost" size="sm" onClick={() => void resetChat()}>
                        Reset
                      </Button>
                    ) : null}
                  </div>
                </div>
              </SidebarRoot>
            </AppShellSidebarSlot>

            <AppShellMainSlot className="chat-main">
              <PanelHeader className="chat-header">
                <PanelHeaderIcon><HashIcon /></PanelHeaderIcon>
                <PanelHeaderContent className="chat-header-content">
                  <PanelHeading><PanelTitle>{CHANNEL_NAME}</PanelTitle></PanelHeading>
                  <PanelMeta>
                    <span className="truncate">Host convention: {dsMeta.label} ({dsMeta.subtitle})</span>
                  </PanelMeta>
                </PanelHeaderContent>
                <div className="chat-header-tools">
                  <span className="chat-header-status" title={line.text}>
                    <Status presence={line.presence} size="sm" role="img" aria-label={line.text} />
                  </span>
                  <label
                    className="chat-switch"
                    data-disabled={wide ? undefined : ""}
                    title={
                      wide
                        ? "Two side-by-side viewers of this channel with separate identities, to watch shared state stay in sync."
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
                    <span className="chat-switch-text">Show a second viewer</span>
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
                  designSystem={designSystem}
                  split={split}
                  streaming={streaming}
                  onStreaming={setStreaming}
                  onConnection={setConn}
                />
                {split ? (
                  <ChannelPane
                    role="mate"
                    token={token}
                    designSystem={designSystem}
                    split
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
