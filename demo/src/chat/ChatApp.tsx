/**
 * The demo's main page: a chat channel. A slim left column (the workspace, the one
 * channel, the connection), the channel's header, and one or two viewers of the channel
 * (ChannelView). The engine (QuickJS) is made once for the page, with ONE budget of guest
 * instances for every surface of every viewer.
 */
import { useCallback, useEffect, useState } from "react";
import wasmUrl from "@jitl/quickjs-wasmfile-release-sync/wasm?url";
import {
  AppShellMainSlot,
  AppShellRoot,
  AppShellSidebarSlot,
  Avatar,
  AvatarFallback,
  Banner,
  BannerDescription,
  BannerTitle,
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
import { prepare } from "@genui/session";
import type { Prepared } from "@genui/session";
import { holdWords } from "../durability";
import { CHANNEL_NAME, ChannelView } from "./ChannelView";
import type { ServerInfo } from "./ChannelView";
import { readStreaming, writeStreaming } from "./composer";
import { HashIcon } from "./icons";
import "./chat.css";

/** Guest instances alive on the page, all viewers together (each interface is one; a
 *  finish needs a second for a moment). Past it a block says so instead of being drawn. */
const MAX_GUESTS = 40;
const WIDE = "(min-width: 1080px)";

function useEngine(): { engine: Prepared | null; error: string | null } {
  const [state, setState] = useState<{ engine: Prepared | null; error: string | null }>({ engine: null, error: null });
  useEffect(() => {
    let alive = true;
    prepare({ engine: { wasmUrl }, budget: { maxGuests: MAX_GUESTS } }).then(
      (engine) => alive && setState({ engine, error: null }),
      (e: unknown) => alive && setState({ engine: null, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      alive = false;
    };
  }, []);
  return state;
}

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

const storage = (): Storage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

function statusLine(server: ServerInfo | null): { presence: "online" | "busy" | "error" | "offline"; text: string } {
  if (!server || !server.hasToken) return { presence: "offline", text: "no access token" };
  // Up, and taking no changes: said before "connected" and instead of "not reachable".
  if (server.hold) return { presence: "error", text: holdWords(server.hold).status };
  if (server.link === "live") return { presence: "online", text: `connected · ${server.provider === "scripted" ? "scripted" : (server.model ?? server.provider ?? "…")}` };
  if (server.link === "connecting") return { presence: "busy", text: "connecting…" };
  return { presence: "error", text: "server not reachable" };
}

export function ChatApp({ devHref }: { devHref: string }) {
  const { engine, error } = useEngine();
  const [server, setServer] = useState<ServerInfo | null>(null);
  const [streaming, setStreaming] = useState(() => readStreaming(storage()));
  const onStreaming = useCallback((on: boolean) => {
    setStreaming(on);
    writeStreaming(storage(), on);
  }, []);
  const wide = useMedia(WIDE);
  const [second, setSecond] = useState(false);
  const split = second && wide;
  const line = statusLine(server);
  const polling = server?.transport === "poll" && server.hasToken;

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
                  </SidebarContent>
                </SidebarBody>
                <div className="chat-sidebar-foot">
                  <div className="chat-status" data-testid="server-status" data-link={server?.link ?? "none"} data-transport={server?.transport ?? "stream"}>
                    <Status presence={line.presence} size="sm" aria-hidden />
                    <span className="chat-status-text">{line.text}</span>
                    {/* "live": the server pushes (a WebSocket, or a streamed response); "polling": the page asks in long polls. Never cut off by a long model name. */}
                    {server?.link === "live" ? <span className="chat-status-transport" data-testid="transport-word" title={server.transport === "ws" ? "live over a WebSocket: every piece of an answer arrives as it is written" : server.transport === "stream" ? "live over a streamed response" : "polling: the page asks the server in long polls"}>· {server.transport === "poll" ? "polling" : "live"}</span> : null}
                  </div>
                  {server?.link === "live" && server.provider === "scripted" ? <div className="chat-status-note">no model: canned answers only</div> : null}
                  {polling ? <div className="chat-status-note" data-testid="transport-note" title="Streamed responses did not arrive (or #transport=poll was asked for): the page asks the server in long polls instead.">polling: the page asks the server in long polls</div> : null}
                  <a className="chat-link" href={devHref} data-testid="dev-link">Developer tools</a>
                </div>
              </SidebarRoot>
            </AppShellSidebarSlot>
            <AppShellMainSlot className="chat-main">
              <PanelHeader className="chat-header">
                <PanelHeaderIcon><HashIcon /></PanelHeaderIcon>
                <PanelHeaderContent className="chat-header-content">
                  <PanelHeading><PanelTitle>{CHANNEL_NAME}</PanelTitle></PanelHeading>
                  <PanelMeta><span className="truncate">You and Sprout agent · interfaces are generated, saved and shared</span></PanelMeta>
                </PanelHeaderContent>
                <div className="chat-header-tools">
                  <span className="chat-header-status" title={line.text}><Status presence={line.presence} size="sm" role="img" aria-label={line.text} /></span>
                  <label className="chat-switch" data-disabled={wide ? undefined : ""} title={wide ? "Two side-by-side viewers of this channel with separate identities, to watch shared state stay in sync." : "Needs a wider window: the two viewers are shown side by side."}>
                    <Switch checked={split} disabled={!wide} onCheckedChange={(on) => setSecond(on)} aria-label="Show a second viewer" data-testid="second-viewer-switch" />
                    <span className="chat-switch-text">Show a second viewer</span>
                  </label>
                </div>
              </PanelHeader>
              {error ? (
                <Banner status="destructive" size="sm" className="chat-banner" data-testid="banner-engine">
                  <BannerTitle>The engine that runs generated interfaces could not start</BannerTitle>
                  <BannerDescription>Messages still arrive, but their interfaces cannot be drawn in this browser ({error}).</BannerDescription>
                </Banner>
              ) : null}
              {second && !wide ? <div className="chat-hint" data-testid="second-viewer-hint">The second viewer needs a wider window; it comes back when there is room.</div> : null}
              <div className="chat-panes" data-split={split ? "" : undefined}>
                <ChannelView role="you" engine={engine} split={split} streaming={streaming} onStreaming={onStreaming} onServer={setServer} />
                {split ? <ChannelView role="mate" engine={engine} split streaming={streaming} onStreaming={onStreaming} /> : null}
              </div>
            </AppShellMainSlot>
          </AppShellRoot>
        </ToastProvider>
      </TooltipProvider>
    </ThemeProvider>
  );
}
