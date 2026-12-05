/**
 * Live multi-chat client hook for @sprout/playground (Sprout V2).
 * Manages initial /api/state hydration, WebSocket keepalive watchdog + reconnect,
 * foreground/online ping probes, streaming fallback polling, chat CRUD mutations,
 * and authoritative V2 `SharedOpRequest` submission + broadcast snapshot reconciliation.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ActorIdentity,
  OpConflictDetail,
  SharedOpRequest,
  SharedSnapshot,
  SproutOpRejectCode,
} from "@sprout/protocol";
import {
  applyChatCardSnapshot,
  applyChatChunk,
  applyChatDone,
  mergeChatsSnapshot,
  removeChat,
  upsertChat,
  upsertChatMessage,
} from "./chatSync";
import type { ChatDesignSystemId, ServerSnapshot, WireChat, WireMessage } from "./chatSync";

const WS_IDLE_TIMEOUT_MS = 45_000;
const WS_PING_TIMEOUT_MS = 5_000;
const FALLBACK_POLL_INTERVAL_MS = 1000;
const FALLBACK_STALE_WS_MS = 1500;

export interface ConnectionInfo {
  link: "connecting" | "live" | "offline" | "no-token";
  provider: string | null;
  model: string | null;
  hasToken: boolean;
}

export type SubmitOpResponse =
  | { readonly ok: true; readonly snapshot: SharedSnapshot; readonly wakeMessage?: WireMessage }
  | { readonly ok: false; readonly code: SproutOpRejectCode; readonly message?: string; readonly conflict?: OpConflictDetail };

export interface PlaygroundClient {
  chats: WireChat[];
  loaded: boolean;
  conn: ConnectionInfo;
  createChat(opts?: { title?: string; designSystem?: ChatDesignSystemId }): Promise<WireChat | null>;
  updateChat(chatId: string, patch: { title?: string; designSystem?: ChatDesignSystemId }): Promise<WireChat | null>;
  deleteChat(chatId: string): Promise<{ ok: boolean; replacementChat?: WireChat }>;
  sendMessage(
    chatId: string,
    body: { text: string; author: string; delivery: "stream" | "oneshot"; designSystem: ChatDesignSystemId },
  ): Promise<{ chatTitle?: string; userMessage?: WireMessage; assistantMessage?: WireMessage }>;
  stopTurn(chatId: string): Promise<void>;
  submitSurfaceOp(
    chatId: string,
    surfaceId: string,
    payload: {
      op: SharedOpRequest;
      actor: ActorIdentity & { name: string };
      designSystem: ChatDesignSystemId;
      source?: string;
    },
  ): Promise<SubmitOpResponse>;
}

export function usePlaygroundClient(token: string): PlaygroundClient {
  const [chats, setChats] = useState<WireChat[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [conn, setConn] = useState<ConnectionInfo>({
    link: token ? "connecting" : "no-token",
    provider: null,
    model: null,
    hasToken: Boolean(token),
  });
  const lastWsEventRef = useRef(0);

  const authHeaders = useMemo(
    () => ({ "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }),
    [token],
  );

  useEffect(() => {
    if (!token) {
      setConn({ link: "no-token", provider: null, model: null, hasToken: false });
      setLoaded(true);
      return;
    }
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let pongTimer: ReturnType<typeof setTimeout> | null = null;

    const clearSocketTimers = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (pongTimer !== null) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
    };

    const scheduleReconnect = (delayMs: number) => {
      if (closed || retryTimer !== null) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delayMs);
    };

    const armIdleWatchdog = (socket: WebSocket) => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (closed || ws !== socket) return;
        socket.close();
      }, WS_IDLE_TIMEOUT_MS);
    };

    const applySnapshot = (data: ServerSnapshot) => {
      setChats((prev) => mergeChatsSnapshot(prev, data.chats));
      setLoaded(true);
      setConn({ link: "live", provider: data.provider, model: data.model, hasToken: true });
    };

    const openSocket = () => {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${proto}//${window.location.host}/api/ws?token=${encodeURIComponent(token)}`);
      ws = socket;

      socket.onopen = () => {
        if (closed || ws !== socket) {
          socket.close();
          return;
        }
        lastWsEventRef.current = Date.now();
        armIdleWatchdog(socket);
      };

      socket.onmessage = (ev) => {
        if (closed || ws !== socket) return;
        lastWsEventRef.current = Date.now();
        if (pongTimer !== null) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
        armIdleWatchdog(socket);

        const event = JSON.parse(String(ev.data)) as {
          type: string;
          chats?: WireChat[];
          chat?: WireChat;
          chatId?: string;
          replacementChat?: WireChat;
          provider?: string;
          model?: string | null;
          message?: WireMessage;
          id?: string;
          delta?: string;
          offset?: number;
          content?: string;
          status?: WireMessage["status"];
          error?: string;
          surfaceId?: string;
          snapshot?: SharedSnapshot;
        };
        if (event.type === "hello" && Array.isArray(event.chats)) {
          applySnapshot({
            chats: event.chats,
            provider: event.provider ?? "live",
            model: event.model ?? null,
          });
        } else if (event.type === "beat" || event.type === "pong") {
          // Keepalive acknowledged; idle watchdog already refreshed above.
        } else if ((event.type === "chat_created" || event.type === "chat_updated") && event.chat) {
          setChats((prev) => upsertChat(prev, event.chat!));
        } else if (event.type === "chat_deleted" && event.chatId) {
          setChats((prev) => removeChat(prev, event.chatId!, event.replacementChat));
        } else if (event.type === "message" && event.chatId && event.message) {
          setChats((prev) => upsertChatMessage(prev, event.chatId!, event.message!));
        } else if (event.type === "chunk" && event.chatId && event.id && event.delta) {
          setChats((prev) => applyChatChunk(prev, event.chatId!, event.id!, event.delta!, event.offset));
        } else if (event.type === "done" && event.chatId && event.id) {
          setChats((prev) => applyChatDone(prev, event.chatId!, event.id!, event.status, event.error, event.content));
        } else if (event.type === "surface_snapshot" && event.chatId && event.surfaceId && event.snapshot) {
          setChats((prev) => applyChatCardSnapshot(prev, event.chatId!, event.surfaceId!, event.snapshot!));
        }
      };

      socket.onerror = () => {
        if (closed || ws !== socket) return;
        socket.close();
      };

      socket.onclose = () => {
        if (ws === socket) {
          clearSocketTimers();
          ws = null;
        }
        if (closed) return;
        setConn((prev) => ({ ...prev, link: "offline" }));
        scheduleReconnect(1500);
      };
    };

    const connect = () => {
      if (closed) return;
      if (ws) {
        const prevWs = ws;
        ws = null;
        clearSocketTimers();
        prevWs.close();
      }
      setConn((prev) => (prev.link === "live" ? prev : { ...prev, link: "connecting", hasToken: true }));
      void fetch("/api/state", { headers: { Authorization: `Bearer ${token}` } })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((data: ServerSnapshot) => {
          if (closed) return;
          applySnapshot(data);
          openSocket();
        })
        .catch(() => {
          if (closed) return;
          setConn((prev) => ({ ...prev, link: "offline" }));
          scheduleReconnect(2000);
        });
    };

    const probeConnection = () => {
      if (closed) return;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (retryTimer !== null) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        connect();
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        const socket = ws;
        try {
          socket.send(JSON.stringify({ type: "ping" }));
          if (pongTimer !== null) clearTimeout(pongTimer);
          pongTimer = setTimeout(() => {
            if (closed || ws !== socket) return;
            socket.close();
          }, WS_PING_TIMEOUT_MS);
        } catch {
          socket.close();
        }
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") probeConnection();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", probeConnection);

    connect();
    return () => {
      closed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", probeConnection);
      if (retryTimer !== null) clearTimeout(retryTimer);
      clearSocketTimers();
      ws?.close();
    };
  }, [token]);

  const anyStreaming = useMemo(
    () => chats.some((c) => c.messages.some((m) => m.role === "assistant" && m.streaming)),
    [chats],
  );

  // Fallback sync while any chat is streaming and WS traffic has stalled.
  useEffect(() => {
    if (!token || !anyStreaming) return;
    let cancelled = false;
    const poll = setInterval(() => {
      if (cancelled || Date.now() - lastWsEventRef.current < FALLBACK_STALE_WS_MS) return;
      void fetch("/api/state", { headers: { Authorization: `Bearer ${token}` } })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: ServerSnapshot | null) => {
          if (cancelled || !data) return;
          setChats((prev) => mergeChatsSnapshot(prev, data.chats));
        })
        .catch(() => {});
    }, FALLBACK_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(poll);
    };
  }, [token, anyStreaming]);

  const createChat = useCallback(
    async (opts: { title?: string; designSystem?: ChatDesignSystemId } = {}): Promise<WireChat | null> => {
      if (!token) return null;
      const res = await fetch("/api/chats", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(opts),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { chat?: WireChat };
      if (data.chat) {
        setChats((prev) => upsertChat(prev, data.chat!));
        return data.chat;
      }
      return null;
    },
    [authHeaders, token],
  );

  const updateChat = useCallback(
    async (chatId: string, patch: { title?: string; designSystem?: ChatDesignSystemId }): Promise<WireChat | null> => {
      if (!token) return null;
      const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify(patch),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { chat?: WireChat };
      if (data.chat) {
        setChats((prev) => upsertChat(prev, data.chat!));
        return data.chat;
      }
      return null;
    },
    [authHeaders, token],
  );

  const deleteChat = useCallback(
    async (chatId: string): Promise<{ ok: boolean; replacementChat?: WireChat }> => {
      if (!token) return { ok: false };
      const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      if (!res.ok) return { ok: false };
      const data = (await res.json()) as { ok: boolean; replacementChat?: WireChat };
      setChats((prev) => removeChat(prev, chatId, data.replacementChat));
      return data;
    },
    [authHeaders, token],
  );

  const sendMessage = useCallback(
    async (
      chatId: string,
      body: { text: string; author: string; delivery: "stream" | "oneshot"; designSystem: ChatDesignSystemId },
    ) => {
      const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/messages`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as {
        chatTitle?: string;
        userMessage?: WireMessage;
        assistantMessage?: WireMessage;
      };
      setChats((prev) => {
        let next = prev;
        if (payload.userMessage) next = upsertChatMessage(next, chatId, payload.userMessage, payload.chatTitle);
        if (payload.assistantMessage) next = upsertChatMessage(next, chatId, payload.assistantMessage, payload.chatTitle);
        return next;
      });
      return payload;
    },
    [authHeaders],
  );

  const stopTurn = useCallback(
    async (chatId: string) => {
      await fetch(`/api/chats/${encodeURIComponent(chatId)}/stop`, { method: "POST", headers: authHeaders }).catch(() => {});
    },
    [authHeaders],
  );

  const submitSurfaceOp = useCallback(
    async (
      chatId: string,
      surfaceId: string,
      payload: {
        op: SharedOpRequest;
        actor: ActorIdentity & { name: string };
        designSystem: ChatDesignSystemId;
        source?: string;
      },
    ): Promise<SubmitOpResponse> => {
      const res = await fetch(
        `/api/chats/${encodeURIComponent(chatId)}/surfaces/${encodeURIComponent(surfaceId)}/op`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as SubmitOpResponse;
      if (data.ok) {
        setChats((prev) => {
          let next = applyChatCardSnapshot(prev, chatId, surfaceId, data.snapshot);
          if (data.wakeMessage) next = upsertChatMessage(next, chatId, data.wakeMessage);
          return next;
        });
      }
      return data;
    },
    [authHeaders],
  );

  return {
    chats,
    loaded,
    conn,
    createChat,
    updateChat,
    deleteChat,
    sendMessage,
    stopTurn,
    submitSurfaceOp,
  };
}
