import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { API_ROUTE } from "../shared/constants";
import { PlaygroundAuthGate, PlaygroundAuthLoading } from "./PlaygroundAuthGate";
import { ChatApp } from "./chat/ChatApp";

function bootstrapUrlState(): { initialToken: string; initialDebug: boolean } {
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
  const fromHash = params.get("token")?.trim() ?? "";
  // Scrub access token (and legacy #/dev hash) from browser URL bar / history immediately.
  if (fromHash || initialDebug) {
    try {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    } catch {
      // Ignore history API restrictions in sandboxed iframes.
    }
  }
  return {
    initialToken: fromHash,
    initialDebug,
  };
}

type AuthState = "checking" | "authenticated" | "unauthenticated";

async function exchangeTokenForSession(rawInput: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(API_ROUTE.AUTH_SESSION, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: rawInput }),
    });
    if (res.ok) return { ok: true };
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: body.error ?? "Invalid access token." };
  } catch {
    return { ok: false, error: "Could not reach the playground server. Check that it is running and try again." };
  }
}

export function App(): ReactNode {
  const [initial] = useState(bootstrapUrlState);
  const [authState, setAuthState] = useState<AuthState>("checking");
  const [authError, setAuthError] = useState<string | null>(null);
  const [bearerFallback, setBearerFallback] = useState<string>("");

  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      if (initial.initialToken) {
        const res = await exchangeTokenForSession(initial.initialToken);
        if (cancelled) return;
        if (res.ok) {
          setAuthError(null);
          setAuthState("authenticated");
        } else {
          setAuthError(res.error ?? "Invalid or expired access link.");
          setAuthState("unauthenticated");
        }
        return;
      }

      try {
        const res = await fetch(API_ROUTE.AUTH_SESSION, { credentials: "same-origin" });
        if (cancelled) return;
        if (res.ok) {
          const data = (await res.json()) as { authenticated?: boolean };
          if (data.authenticated) {
            setAuthError(null);
            setAuthState("authenticated");
            return;
          }
        }
      } catch {
        // Fall through to unauthenticated gate if session probe fails.
      }
      if (!cancelled) setAuthState("unauthenticated");
    };
    void init();
    return () => {
      cancelled = true;
    };
  }, [initial.initialToken]);

  const handleSubmitToken = useCallback(async (rawInput: string): Promise<string | null> => {
    const res = await exchangeTokenForSession(rawInput);
    if (res.ok) {
      setAuthError(null);
      setBearerFallback("");
      setAuthState("authenticated");
      return null;
    }
    return res.error ?? "Invalid access token.";
  }, []);

  const handleUnauthorized = useCallback(() => {
    setBearerFallback("");
    setAuthError("Your session expired. Paste your access token or invite link to continue.");
    setAuthState("unauthenticated");
  }, []);

  if (authState === "checking") {
    return <PlaygroundAuthLoading />;
  }

  if (authState === "unauthenticated") {
    return <PlaygroundAuthGate initialError={authError} onSubmitToken={handleSubmitToken} />;
  }

  return (
    <ChatApp
      authenticated
      bearerToken={bearerFallback}
      onUnauthorized={handleUnauthorized}
      initialDebug={initial.initialDebug}
    />
  );
}
