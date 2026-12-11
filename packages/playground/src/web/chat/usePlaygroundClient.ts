/**
 * Live multi-chat client hook for @sprout-build/playground (Sprout V2).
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
} from "@sprout-build/protocol";
import type { SproutStreamPart } from "@sprout-build/protocol/stream";
import { API_ROUTE, CHAT_ROLE, WS_FRAME_TYPE, WS_PROTOCOL, messageStreamRoute } from "../../shared/constants";
import type { DeliveryMode } from "../../shared/constants";
import {
  applyChatCardSnapshot,
  applyChatDone,
  applyChatStreamEvent,
  mergeChatsSnapshot,
  removeChat,
  upsertChat,
  upsertChatMessage,
} from "./chatSync";
import type { ChatDesignSystemId, ModelOption, ServerSnapshot, WireChat, WireMessage, WireMessageTiming } from "./chatSync";
import { openResumableMessageStream } from "./sseStreamClient";
import type { ResumableStreamHandle } from "./sseStreamClient";

const WS_IDLE_TIMEOUT_MS = 45_000;
const WS_PING_TIMEOUT_MS = 5_000;
const WS_BACKOFF_BASE_MS = 1_000;
const WS_BACKOFF_MAX_MS = 15_000;

export interface ConnectionInfo {
  link: "connecting" | "live" | "offline" | "unauthenticated";
  provider: string | null;
  model: string | null;
  models: readonly ModelOption[];
  authenticated: boolean;
}

export type SubmitOpResponse =
  | { readonly ok: true; readonly snapshot: SharedSnapshot; readonly wakeMessage?: WireMessage }
  | { readonly ok: false; readonly code: SproutOpRejectCode; readonly message?: string; readonly conflict?: OpConflictDetail };

export interface PlaygroundClient {
  chats: WireChat[];
  loaded: boolean;
  conn: ConnectionInfo;
  createChat(opts?: { title?: string; designSystem?: ChatDesignSystemId; model?: string }): Promise<WireChat | null>;
  updateChat(
    chatId: string,
    patch: { title?: string; designSystem?: ChatDesignSystemId; model?: string | null },
  ): Promise<WireChat | null>;
  deleteChat(chatId: string): Promise<{ ok: boolean; replacementChat?: WireChat }>;
  sendMessage(
    chatId: string,
    body: {
      text: string;
      author: string;
      delivery: DeliveryMode;
      designSystem: ChatDesignSystemId;
      model?: string;
    },
  ): Promise<{ chatTitle?: string; userMessage?: WireMessage; assistantMessage?: WireMessage }>;
  stopTurn(chatId: string): Promise<void>;
  repairMessage(chatId: string, messageId: string): Promise<void>;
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

export interface PlaygroundClientAuth {
  readonly authenticated: boolean;
  readonly bearerToken?: string;
  readonly onUnauthorized?: () => void;
}

export function usePlaygroundClient(auth: PlaygroundClientAuth): PlaygroundClient {
  const { authenticated, bearerToken = "", onUnauthorized } = auth;
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  const [chats, setChats] = useState<WireChat[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [conn, setConn] = useState<ConnectionInfo>({
    link: authenticated ? "connecting" : "unauthenticated",
    provider: null,
    model: null,
    models: [],
    authenticated,
  });
  const lastWsEventRef = useRef(0);
  const sseStreamsRef = useRef<Map<string, ResumableStreamHandle>>(new Map());
  const closedSseKeysRef = useRef<Set<string>>(new Set());

  const authHeaders = useMemo(
    () => ({
      "Content-Type": "application/json",
      ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
    }),
    [bearerToken],
  );

  useEffect(() => {
    if (!authenticated) {
      setConn({ link: "unauthenticated", provider: null, model: null, models: [], authenticated: false });
      setLoaded(true);
      return;
    }
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let pongTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;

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

    const scheduleReconnect = () => {
      if (closed || retryTimer !== null) return;
      const base = Math.min(WS_BACKOFF_MAX_MS, WS_BACKOFF_BASE_MS * 2 ** Math.min(retryAttempt, 5));
      const jitter = Math.floor(Math.random() * 400);
      retryAttempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, base + jitter);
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
      setConn((prev) => ({
        link: "live",
        provider: data.provider,
        model: data.model,
        models: Array.isArray(data.models) ? data.models : prev.models,
        authenticated: true,
      }));
    };

    const openSocket = (wsTicket?: string) => {
      if (closed) return;
      // P1-7: always close any prior socket before opening a new one so concurrent probes never leak sockets.
      if (ws) {
        const prevWs = ws;
        ws = null;
        clearSocketTimers();
        prevWs.close();
      }
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${proto}//${window.location.host}${API_ROUTE.WS}`;
      const protocols = wsTicket
        ? [WS_PROTOCOL, `ticket.${wsTicket}`]
        : bearerToken
          ? [WS_PROTOCOL, `token.${bearerToken}`]
          : [WS_PROTOCOL];
      const socket = new WebSocket(wsUrl, protocols);
      ws = socket;

      socket.onopen = () => {
        if (closed || ws !== socket) {
          socket.close();
          return;
        }
        retryAttempt = 0;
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

        let event: {
          type: string;
          chats?: WireChat[];
          chat?: WireChat;
          chatId?: string;
          replacementChat?: WireChat;
          provider?: string;
          model?: string | null;
          models?: ModelOption[];
          message?: WireMessage;
          id?: string;
          content?: string;
          reasoning?: string;
          parts?: SproutStreamPart[];
          streamSeq?: number;
          streamEpoch?: number;
          timing?: WireMessageTiming;
          autoRepaired?: boolean;
          status?: WireMessage["status"];
          error?: string;
          surfaceId?: string;
          snapshot?: SharedSnapshot;
        };
        try {
          event = JSON.parse(String(ev.data)) as typeof event;
        } catch {
          return;
        }
        if (event.type === WS_FRAME_TYPE.HELLO && Array.isArray(event.chats)) {
          applySnapshot({
            chats: event.chats,
            provider: event.provider ?? "live",
            model: event.model ?? null,
            models: event.models,
          });
        } else if (event.type === WS_FRAME_TYPE.BEAT) {
          // P1-7: reply at application layer so proxies that strip RFC 6455 ping frames keep connection alive.
          if (socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ type: WS_FRAME_TYPE.PONG, t: Date.now() }));
            } catch {
              // Ignore send failures; onclose will reconnect.
            }
          }
        } else if (event.type === WS_FRAME_TYPE.PONG) {
          // Keepalive acknowledged; idle watchdog already refreshed above.
        } else if (
          (event.type === WS_FRAME_TYPE.CHAT_CREATED || event.type === WS_FRAME_TYPE.CHAT_UPDATED) &&
          event.chat
        ) {
          setChats((prev) => upsertChat(prev, event.chat!));
        } else if (event.type === WS_FRAME_TYPE.CHAT_DELETED && event.chatId) {
          setChats((prev) => removeChat(prev, event.chatId!, event.replacementChat));
        } else if (event.type === WS_FRAME_TYPE.MESSAGE && event.chatId && event.message) {
          setChats((prev) => upsertChatMessage(prev, event.chatId!, event.message!));
        } else if (event.type === WS_FRAME_TYPE.DONE && event.chatId && event.id) {
          setChats((prev) =>
            applyChatDone(
              prev,
              event.chatId!,
              event.id!,
              event.status,
              event.error,
              event.content,
              event.reasoning,
              event.timing,
              event.autoRepaired,
              event.parts,
              event.streamSeq,
              event.streamEpoch,
            ),
          );
        } else if (
          event.type === WS_FRAME_TYPE.SURFACE_SNAPSHOT &&
          event.chatId &&
          event.surfaceId &&
          event.snapshot
        ) {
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
        scheduleReconnect();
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
      setConn((prev) => (prev.link === "live" ? prev : { ...prev, link: "connecting", authenticated: true }));
      const reqHeaders: Record<string, string> = bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {};
      void fetch(API_ROUTE.STATE, { credentials: "same-origin", headers: reqHeaders })
        .then((r) => {
          if (r.status === 401) {
            onUnauthorizedRef.current?.();
            return Promise.reject(new Error("Unauthorized"));
          }
          return r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`));
        })
        .then(async (data: ServerSnapshot) => {
          if (closed) return;
          applySnapshot(data);
          let ticket: string | undefined;
          try {
            const tr = await fetch(API_ROUTE.WS_TICKET, {
              method: "POST",
              credentials: "same-origin",
              headers: reqHeaders,
            });
            if (tr.status === 401) {
              onUnauthorizedRef.current?.();
              return;
            }
            if (tr.ok) {
              const tj = (await tr.json()) as { ticket?: string };
              if (typeof tj.ticket === "string" && tj.ticket) ticket = tj.ticket;
            }
          } catch {
            // Fall back to cookie/subprotocol auth if ticket endpoint unavailable.
          }
          if (!closed) openSocket(ticket);
        })
        .catch((err) => {
          if (closed) return;
          if (err instanceof Error && err.message === "Unauthorized") return;
          setConn((prev) => ({ ...prev, link: "offline" }));
          scheduleReconnect();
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
          socket.send(JSON.stringify({ type: WS_FRAME_TYPE.PING }));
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
  }, [authenticated, bearerToken]);

  const activeStreamingTargets = useMemo(() => {
    const list: Array<{ readonly key: string; readonly chatId: string; readonly messageId: string; readonly afterSeq: number }> = [];
    for (const c of chats) {
      for (const m of c.messages) {
        if (m.role === CHAT_ROLE.ASSISTANT && m.streaming) {
          list.push({
            key: `${c.id}:${m.id}:${m.streamEpoch ?? 1}`,
            chatId: c.id,
            messageId: m.id,
            afterSeq: m.streamSeq ?? 0,
          });
        }
      }
    }
    return list;
  }, [chats]);

  // Clear closed-key tombstones whenever auth state changes so re-authentication can resume streams.
  useEffect(() => {
    closedSseKeysRef.current.clear();
  }, [authenticated, bearerToken]);

  // Attach one resumable HTTP SSE subscription per active streaming assistant message.
  useEffect(() => {
    const map = sseStreamsRef.current;
    const closedKeys = closedSseKeysRef.current;
    if (!authenticated) {
      for (const handle of map.values()) handle.close();
      map.clear();
      closedKeys.clear();
      return;
    }

    const wanted = new Set(activeStreamingTargets.map((t) => t.key));
    for (const key of [...closedKeys]) {
      if (!wanted.has(key)) closedKeys.delete(key);
    }
    for (const [key, handle] of map.entries()) {
      if (!wanted.has(key)) {
        handle.close();
        map.delete(key);
      }
    }

    for (const target of activeStreamingTargets) {
      if (map.has(target.key) || closedKeys.has(target.key)) continue;
      const handle = openResumableMessageStream({
        url: messageStreamRoute(target.chatId, target.messageId),
        ...(bearerToken ? { token: bearerToken } : {}),
        initialAfterSeq: target.afterSeq,
        onEvent: (ev) => {
          setChats((prev) => applyChatStreamEvent(prev, target.chatId, target.messageId, ev));
        },
        onUnauthorized: () => {
          onUnauthorizedRef.current?.();
        },
        onTerminal: () => {
          closedKeys.add(target.key);
          if (map.get(target.key) === handle) {
            map.delete(target.key);
          }
        },
      });
      map.set(target.key, handle);
    }
  }, [authenticated, bearerToken, activeStreamingTargets]);

  useEffect(
    () => () => {
      for (const handle of sseStreamsRef.current.values()) handle.close();
      sseStreamsRef.current.clear();
    },
    [],
  );

  const createChat = useCallback(
    async (opts: { title?: string; designSystem?: ChatDesignSystemId; model?: string } = {}): Promise<WireChat | null> => {
      if (!authenticated) return null;
      const res = await fetch(API_ROUTE.CHATS, {
        method: "POST",
        credentials: "same-origin",
        headers: authHeaders,
        body: JSON.stringify(opts),
      });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return null;
      }
      if (!res.ok) return null;
      const data = (await res.json()) as { chat?: WireChat };
      if (data.chat) {
        setChats((prev) => upsertChat(prev, data.chat!));
        return data.chat;
      }
      return null;
    },
    [authHeaders, authenticated],
  );

  const updateChat = useCallback(
    async (
      chatId: string,
      patch: { title?: string; designSystem?: ChatDesignSystemId; model?: string | null },
    ): Promise<WireChat | null> => {
      if (!authenticated) return null;
      const res = await fetch(`${API_ROUTE.CHATS}/${encodeURIComponent(chatId)}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: authHeaders,
        body: JSON.stringify(patch),
      });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return null;
      }
      if (!res.ok) return null;
      const data = (await res.json()) as { chat?: WireChat };
      if (data.chat) {
        setChats((prev) => upsertChat(prev, data.chat!));
        return data.chat;
      }
      return null;
    },
    [authHeaders, authenticated],
  );

  const deleteChat = useCallback(
    async (chatId: string): Promise<{ ok: boolean; replacementChat?: WireChat }> => {
      if (!authenticated) return { ok: false };
      const res = await fetch(`${API_ROUTE.CHATS}/${encodeURIComponent(chatId)}`, {
        method: "DELETE",
        credentials: "same-origin",
        headers: authHeaders,
      });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return { ok: false };
      }
      if (!res.ok) return { ok: false };
      const data = (await res.json()) as { ok: boolean; replacementChat?: WireChat };
      setChats((prev) => removeChat(prev, chatId, data.replacementChat));
      return data;
    },
    [authHeaders, authenticated],
  );

  const sendMessage = useCallback(
    async (
      chatId: string,
      body: {
        text: string;
        author: string;
        delivery: DeliveryMode;
        designSystem: ChatDesignSystemId;
        model?: string;
      },
    ) => {
      const res = await fetch(`${API_ROUTE.CHATS}/${encodeURIComponent(chatId)}/messages`, {
        method: "POST",
        credentials: "same-origin",
        headers: authHeaders,
        body: JSON.stringify(body),
      });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        throw new Error("Session expired");
      }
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
      await fetch(`${API_ROUTE.CHATS}/${encodeURIComponent(chatId)}/stop`, {
        method: "POST",
        credentials: "same-origin",
        headers: authHeaders,
      }).catch(() => {});
    },
    [authHeaders],
  );

  const repairMessage = useCallback(
    async (chatId: string, messageId: string) => {
      const res = await fetch(
        `${API_ROUTE.CHATS}/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/repair`,
        { method: "POST", credentials: "same-origin", headers: authHeaders },
      );
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        throw new Error("Session expired");
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error ?? `HTTP ${res.status}`);
      }
      const payload = (await res.json()) as { message?: WireMessage };
      if (payload.message) {
        setChats((prev) => upsertChatMessage(prev, chatId, payload.message!));
      }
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
      },
    ): Promise<SubmitOpResponse> => {
      const res = await fetch(
        `${API_ROUTE.CHATS}/${encodeURIComponent(chatId)}/surfaces/${encodeURIComponent(surfaceId)}/op`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: authHeaders,
          body: JSON.stringify({
            op: payload.op,
            actor: payload.actor,
            designSystem: payload.designSystem,
          }),
        },
      );
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        throw new Error("Session expired");
      }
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
    repairMessage,
    submitSurfaceOp,
  };
}
