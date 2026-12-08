import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ChatApp } from "./chat/ChatApp";
import { DevLab } from "./DevLab";

function parseHash(): { route: "chat" | "dev"; token: string } {
  const raw = window.location.hash.replace(/^#/, "");
  const isDev = raw === "/dev" || raw.startsWith("/dev&") || raw.startsWith("/dev?");
  const queryPart = raw.includes("&")
    ? raw.slice(raw.indexOf("&") + 1)
    : raw.includes("?")
      ? raw.slice(raw.indexOf("?") + 1)
      : raw.startsWith("/")
        ? ""
        : raw;
  const params = new URLSearchParams(queryPart);
  const fromHash = params.get("token");
  if (fromHash) {
    sessionStorage.setItem("sprout_token", fromHash);
    // P0-16: immediately scrub access token from browser URL bar / history.
    const cleanHash = isDev ? "#/dev" : "#";
    try {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${cleanHash}`);
    } catch {
      // Ignore history API restrictions in sandboxed iframes.
    }
    return { route: isDev ? "dev" : "chat", token: fromHash };
  }
  return { route: isDev ? "dev" : "chat", token: sessionStorage.getItem("sprout_token") ?? "" };
}

export function App(): ReactNode {
  const [state, setState] = useState(parseHash);

  useEffect(() => {
    const onHash = () => setState(parseHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Never put the access token back into navigation links; it lives strictly in sessionStorage.
  return state.route === "dev" ? (
    <DevLab chatHref="#" />
  ) : (
    <ChatApp token={state.token} devHref="#/dev" />
  );
}
