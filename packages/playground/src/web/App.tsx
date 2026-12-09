import { useState } from "react";
import type { ReactNode } from "react";
import { ChatApp } from "./chat/ChatApp";

function bootstrapUrlState(): { token: string; initialDebug: boolean } {
  const raw = window.location.hash.replace(/^#/, "");
  const initialDebug = raw === "/dev" || raw.startsWith("/dev&") || raw.startsWith("/dev?");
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
  }
  // P0-16: immediately scrub access token (and legacy #/dev hash) from browser URL bar / history.
  if (fromHash || initialDebug) {
    try {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#`);
    } catch {
      // Ignore history API restrictions in sandboxed iframes.
    }
  }
  return {
    token: fromHash ?? sessionStorage.getItem("sprout_token") ?? "",
    initialDebug,
  };
}

export function App(): ReactNode {
  const [initial] = useState(bootstrapUrlState);
  return <ChatApp token={initial.token} initialDebug={initial.initialDebug} />;
}
