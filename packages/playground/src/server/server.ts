/**
 * Multi-chat HTTP + WebSocket playground server for Sprout V2.
 * Orchestrates auth, atomic chat store, streaming/oneshot turns, V2 shared-state
 * ops + wake triggers, silent self-check auto-repair, WebSocket hub, and static hosting.
 */
import { createServer } from "node:http";
import { resolve } from "node:path";
import type { SharedSnapshot } from "@sprout-build/protocol";
import {
  API_ROUTE,
  CHAT_ROLE,
  DELIVERY_MODE,
  MESSAGE_STATUS,
  PROVIDER_ID,
  WS_FRAME_TYPE,
  messageStreamRoute,
} from "../shared/constants";
import type { DeliveryMode } from "../shared/constants";
import {
  SECURITY_HEADERS,
  WS_TICKET_TTL_MS,
  createPlaygroundAuth,
  extractAccessTokenInput,
  isAllowedRequestOrigin,
  jsonResponse,
  readBody,
} from "./auth";
import { normalizeDesignSystem } from "./providers";
import type { DesignSystemId, ModelOption, WakeTurnContext } from "./providers";
import { runSelfCheckAndRepair } from "./repair";
import { serveStaticFile } from "./staticFiles";
import {
  createChatStore,
  createEmptySnapshotsMap,
  deriveChatTitle,
  projectHistoryForAgent,
} from "./store";
import { createStreamHub, createTurnStreamDriver } from "./streamHub";
import { handleSurfaceOpRoute } from "./surfaceOp";
import { DEFAULT_CHAT_TITLE } from "./types";
import type {
  ChatMessage,
  ChatThread,
  DemoServer,
  DemoServerOptions,
  MessageTiming,
  PlaygroundServer,
  PlaygroundServerOptions,
} from "./types";
import { createWsHub } from "./wsHub";

export { DEFAULT_CHAT_TITLE, deriveChatTitle, projectHistoryForAgent };
export type {
  ChatMessage,
  ChatThread,
  DemoServer,
  DemoServerOptions,
  MessageTiming,
  PlaygroundServer,
  PlaygroundServerOptions,
};

function safeDecodeUriSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function createPlaygroundServer(options: PlaygroundServerOptions): PlaygroundServer {
  const auth = createPlaygroundAuth(options.accessToken, options.allowedOrigins);
  const activeAborts = new Map<string, AbortController>();
  const wsHeartbeatMs = options.wsHeartbeatMs ?? 20_000;
  const autoRepairEnabled = options.autoRepair !== false;

  const availableModels = (): readonly ModelOption[] => {
    const listed = options.provider.listModels?.();
    if (listed && listed.length > 0) return listed;
    return [
      {
        id: options.provider.model ?? options.provider.name,
        label:
          options.provider.name === PROVIDER_ID.SCRIPTED
            ? "Scripted (mock)"
            : (options.provider.model ?? options.provider.name),
        provider: options.provider.name,
        model: options.provider.model,
        ...(options.provider.name === PROVIDER_ID.SCRIPTED ? { mock: true } : {}),
      },
    ];
  };

  const resolveRequestedModel = (
    requested?: string | null,
  ): { id: string; provider: string; model: string | null } | null => {
    if (options.provider.resolveModel) {
      return options.provider.resolveModel(requested);
    }
    const models = availableModels();
    if (!requested) {
      const def = models[0]!;
      return { id: def.id, provider: def.provider, model: def.model };
    }
    const found = models.find(
      (m) => m.id === requested || (m.model !== null && m.model === requested),
    );
    if (!found) return null;
    return { id: found.id, provider: found.provider, model: found.model };
  };

  const store = createChatStore({ dataDir: options.dataDir, resolveRequestedModel });
  const { chats, nextMessageId, createEmptyChat, sortedChats, persist, flushPersist } = store;
  const streamHub = createStreamHub({ heartbeatMs: wsHeartbeatMs });

  let broadcast: (event: Record<string, unknown>) => void = () => {};

  const startAssistantTurn = (
    chat: ChatThread,
    opts: {
      wake?: WakeTurnContext;
      delivery?: DeliveryMode;
      designSystem?: DesignSystemId;
      model?: string;
    } = {},
  ): ChatMessage => {
    activeAborts.get(chat.id)?.abort();
    const ac = new AbortController();
    activeAborts.set(chat.id, ac);
    const delivery: DeliveryMode =
      opts.delivery === DELIVERY_MODE.ONESHOT ? DELIVERY_MODE.ONESHOT : DELIVERY_MODE.STREAM;
    const designSystem = opts.designSystem ?? chat.designSystem;
    const requestedModel = opts.model ?? chat.model ?? null;
    const initialModel = resolveRequestedModel(requestedModel) ?? {
      id: options.provider.model ?? options.provider.name,
      provider: options.provider.name,
      model: options.provider.model,
    };
    const now = Date.now();
    const msg: ChatMessage = {
      id: nextMessageId(),
      role: CHAT_ROLE.ASSISTANT,
      content: "",
      designSystem,
      provider: initialModel.provider,
      model: initialModel.model,
      streaming: true,
      status: MESSAGE_STATUS.STREAMING,
      streamEpoch: 1,
      delivery,
      ...(opts.wake
        ? {
            actionContext: {
              surfaceId: opts.wake.surfaceId,
              action: `wake:${opts.wake.state}`,
              actor: opts.wake.actor,
            },
          }
        : {}),
      createdAt: now,
    };
    chat.messages.push(msg);
    chat.updatedAt = now;
    const turnStream = createTurnStreamDriver(streamHub, chat.id, msg, delivery);
    broadcast({ type: WS_FRAME_TYPE.MESSAGE, chatId: chat.id, message: msg });
    const historySnapshot = projectHistoryForAgent(chat, chat.messages.slice(0, -1));
    const snapshotsCopy: Record<string, SharedSnapshot> = Object.assign(
      createEmptySnapshotsMap(),
      chat.cardSnapshots,
    );
    const turnStartMs = Date.now();
    const draftTarget: { content: string; reasoning?: string } =
      delivery === DELIVERY_MODE.ONESHOT ? { content: "" } : msg;

    void (async () => {
      try {
        await options.provider.runTurn({
          chatId: chat.id,
          messages: historySnapshot,
          cardSnapshots: snapshotsCopy,
          designSystem,
          requestedModel: initialModel.id,
          wake: opts.wake,
          signal: ac.signal,
          onModelResolved: (info) => {
            if (!chats.has(chat.id)) return;
            if (msg.provider !== info.provider || msg.model !== info.model) {
              msg.provider = info.provider;
              msg.model = info.model;
              broadcast({ type: WS_FRAME_TYPE.MESSAGE, chatId: chat.id, message: msg });
              persist();
            }
          },
          onReasoning: (delta) => {
            if (!delta || !chats.has(chat.id)) return;
            if (!msg.timing) msg.timing = {};
            if (msg.timing.firstReasoningMs === undefined) {
              msg.timing.firstReasoningMs = Date.now() - turnStartMs;
            }
            draftTarget.reasoning = (draftTarget.reasoning ?? "") + delta;
            if (delivery === DELIVERY_MODE.STREAM) {
              turnStream.pushReasoning(delta);
            }
          },
          onChunk: (chunk) => {
            if (!chats.has(chat.id)) return;
            if (!msg.timing) msg.timing = {};
            if (msg.timing.firstTokenMs === undefined) {
              msg.timing.firstTokenMs = Date.now() - turnStartMs;
            }
            draftTarget.content += chunk;
            if (delivery === DELIVERY_MODE.STREAM) {
              turnStream.pushText(chunk);
            }
          },
        });
        if (delivery === DELIVERY_MODE.STREAM && chats.has(chat.id)) {
          turnStream.finishLiveContent();
        }
        if (autoRepairEnabled && !ac.signal.aborted && chats.has(chat.id)) {
          await runSelfCheckAndRepair(
            {
              chats,
              provider: options.provider,
              broadcast,
              onEmitReasoning: (delta) => turnStream.emitRepairReasoning(delta),
              onEmitSproutReplace: (segIdx, nextSource) => turnStream.emitSproutReplace(segIdx, nextSource),
            },
            chat,
            msg,
            {
              designSystem,
              requestedModelId: initialModel.id,
              historyBeforeMsg: historySnapshot,
              snapshotsCopy,
              signal: ac.signal,
              includeSourceInPrompt: false,
              broadcastUpdates: delivery === DELIVERY_MODE.STREAM,
              draftTarget,
            },
          );
        }
        if (delivery === DELIVERY_MODE.ONESHOT && !ac.signal.aborted && chats.has(chat.id)) {
          msg.content = draftTarget.content;
          if (draftTarget.reasoning) {
            msg.reasoning = draftTarget.reasoning;
          }
        }
        msg.status = ac.signal.aborted ? MESSAGE_STATUS.STOPPED : MESSAGE_STATUS.DONE;
      } catch (err) {
        if (ac.signal.aborted) {
          msg.status = MESSAGE_STATUS.STOPPED;
        } else {
          const text = err instanceof Error ? err.message : String(err);
          msg.status = MESSAGE_STATUS.ERROR;
          msg.error = text;
          if (!msg.content) {
            msg.content = `> Error: ${text}`;
            if (delivery === DELIVERY_MODE.STREAM && chats.has(chat.id)) {
              turnStream.pushText(msg.content);
            }
          }
        }
      } finally {
        msg.streaming = false;
        msg.timing = { ...(msg.timing ?? {}), totalMs: Date.now() - turnStartMs };
        chat.updatedAt = Date.now();
        turnStream.complete();
        if (chats.has(chat.id)) {
          broadcast({
            type: WS_FRAME_TYPE.DONE,
            chatId: chat.id,
            id: msg.id,
            status: msg.status,
            error: msg.error,
            content: msg.content,
            reasoning: msg.reasoning,
            parts: msg.parts,
            streamSeq: msg.streamSeq,
            streamEpoch: msg.streamEpoch,
            timing: msg.timing,
            autoRepaired: msg.autoRepaired,
          });
          persist();
        }
        if (activeAborts.get(chat.id) === ac) activeAborts.delete(chat.id);
      }
    })();

    return msg;
  };

  const staticRoot = options.staticDir ? resolve(options.staticDir) : null;

  const httpServer = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === API_ROUTE.HEALTH) {
      return jsonResponse(res, 200, {
        ok: true,
        provider: options.provider.name,
        model: options.provider.model,
      });
    }

    if (url.pathname === API_ROUTE.AUTH_SESSION) {
      if (req.method === "GET") {
        return jsonResponse(
          res,
          200,
          { authenticated: auth.isAuthorized(req) },
          { "Cache-Control": "no-store" },
        );
      }
      if (req.method === "POST") {
        if (!isAllowedRequestOrigin(req, options.allowedOrigins)) {
          return jsonResponse(res, 403, { error: "Forbidden origin" }, { "Cache-Control": "no-store" });
        }
        try {
          const authHeader = req.headers.authorization;
          let candidate = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
          if (!candidate) {
            const raw = await readBody(req, 4_096);
            const parsed = raw.trim() ? (JSON.parse(raw) as { token?: unknown }) : {};
            if (typeof parsed.token === "string") {
              candidate = extractAccessTokenInput(parsed.token);
            }
          }
          if (!auth.matchesMasterToken(candidate)) {
            return jsonResponse(
              res,
              401,
              { ok: false, authenticated: false, error: "Invalid access token" },
              { "Cache-Control": "no-store" },
            );
          }
          return jsonResponse(
            res,
            200,
            { ok: true, authenticated: true },
            {
              "Cache-Control": "no-store",
              "Set-Cookie": auth.buildSetSessionCookieHeader(req),
            },
          );
        } catch {
          return jsonResponse(res, 400, { error: "Invalid JSON" }, { "Cache-Control": "no-store" });
        }
      }
      if (req.method === "DELETE") {
        if (!isAllowedRequestOrigin(req, options.allowedOrigins)) {
          return jsonResponse(res, 403, { error: "Forbidden origin" }, { "Cache-Control": "no-store" });
        }
        return jsonResponse(
          res,
          200,
          { ok: true, authenticated: false },
          {
            "Cache-Control": "no-store",
            "Set-Cookie": auth.buildClearSessionCookieHeader(req),
          },
        );
      }
      return jsonResponse(res, 405, { error: "Method not allowed" }, { "Cache-Control": "no-store" });
    }

    if (url.pathname.startsWith("/api/")) {
      if (!auth.isAuthorized(req)) return jsonResponse(res, 401, { error: "Unauthorized" });

      if (req.method === "POST" && url.pathname === API_ROUTE.WS_TICKET) {
        return jsonResponse(res, 200, {
          ticket: auth.issueWsTicket(),
          expiresInMs: WS_TICKET_TTL_MS,
        });
      }

      if (req.method === "GET" && url.pathname === API_ROUTE.STATE) {
        return jsonResponse(res, 200, {
          chats: sortedChats(),
          provider: options.provider.name,
          model: options.provider.model,
          models: availableModels(),
        });
      }

      if (req.method === "POST" && url.pathname === API_ROUTE.CHATS) {
        try {
          const raw = await readBody(req);
          const body = raw.trim()
            ? (JSON.parse(raw) as { title?: string; designSystem?: unknown; model?: unknown })
            : {};
          const title =
            typeof body.title === "string" && body.title.trim()
              ? body.title.trim().slice(0, 60)
              : DEFAULT_CHAT_TITLE;
          const designSystem = normalizeDesignSystem(body.designSystem);
          let selectedModel: string | undefined;
          if (typeof body.model === "string" && body.model.trim()) {
            const resolved = resolveRequestedModel(body.model.trim());
            if (!resolved) return jsonResponse(res, 400, { error: "Unsupported model" });
            selectedModel = resolved.id;
          }
          const chat = createEmptyChat({ title, designSystem, model: selectedModel });
          broadcast({ type: WS_FRAME_TYPE.CHAT_CREATED, chat });
          persist();
          return jsonResponse(res, 201, { chat });
        } catch {
          return jsonResponse(res, 400, { error: "Invalid JSON" });
        }
      }

      const chatMetaMatch = /^\/api\/chats\/([^/]+)$/.exec(url.pathname);
      if (chatMetaMatch) {
        const chatId = safeDecodeUriSegment(chatMetaMatch[1]!);
        if (chatId === null) return jsonResponse(res, 400, { error: "Invalid URL encoding" });
        const chat = chats.get(chatId);
        if (!chat) return jsonResponse(res, 404, { error: "Chat not found" });

        if (req.method === "PATCH") {
          try {
            const body = JSON.parse(await readBody(req)) as {
              title?: string;
              designSystem?: unknown;
              model?: unknown;
            };
            if (typeof body.title === "string" && body.title.trim()) {
              chat.title = body.title.trim().slice(0, 60);
            }
            if (body.designSystem !== undefined) {
              chat.designSystem = normalizeDesignSystem(body.designSystem);
            }
            if (body.model !== undefined) {
              if (body.model === null || body.model === "") {
                delete chat.model;
              } else if (typeof body.model === "string") {
                const resolved = resolveRequestedModel(body.model.trim());
                if (!resolved) return jsonResponse(res, 400, { error: "Unsupported model" });
                chat.model = resolved.id;
              } else {
                return jsonResponse(res, 400, { error: "Unsupported model" });
              }
            }
            chat.updatedAt = Date.now();
            broadcast({ type: WS_FRAME_TYPE.CHAT_UPDATED, chat });
            persist();
            return jsonResponse(res, 200, { chat });
          } catch {
            return jsonResponse(res, 400, { error: "Invalid JSON" });
          }
        }

        if (req.method === "DELETE") {
          activeAborts.get(chatId)?.abort();
          activeAborts.delete(chatId);
          streamHub.deleteChat(chatId);
          options.provider.releaseChat?.(chatId);
          chats.delete(chatId);
          const replacementChat =
            chats.size === 0 ? createEmptyChat({ designSystem: chat.designSystem }) : undefined;
          broadcast({ type: WS_FRAME_TYPE.CHAT_DELETED, chatId, replacementChat });
          persist();
          return jsonResponse(res, 200, { ok: true, chatId, replacementChat });
        }
      }

      const chatMessagesMatch = /^\/api\/chats\/([^/]+)\/messages$/.exec(url.pathname);
      if (req.method === "POST" && chatMessagesMatch) {
        const chatId = safeDecodeUriSegment(chatMessagesMatch[1]!);
        if (chatId === null) return jsonResponse(res, 400, { error: "Invalid URL encoding" });
        const chat = chats.get(chatId);
        if (!chat) return jsonResponse(res, 404, { error: "Chat not found" });
        try {
          const body = JSON.parse(await readBody(req)) as {
            text?: string;
            author?: string;
            delivery?: DeliveryMode;
            designSystem?: unknown;
            model?: unknown;
          };
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) return jsonResponse(res, 400, { error: "Missing text" });
          let selectedModel = chat.model;
          if (typeof body.model === "string" && body.model.trim()) {
            const resolved = resolveRequestedModel(body.model.trim());
            if (!resolved) return jsonResponse(res, 400, { error: "Unsupported model" });
            selectedModel = resolved.id;
            chat.model = resolved.id;
          }
          const author =
            typeof body.author === "string" && body.author.trim()
              ? body.author.trim().slice(0, 40)
              : "You";
          const designSystem =
            body.designSystem !== undefined
              ? normalizeDesignSystem(body.designSystem)
              : chat.designSystem;
          chat.designSystem = designSystem;
          const now = Date.now();
          let titleChanged = false;
          if (chat.title === DEFAULT_CHAT_TITLE && chat.messages.length === 0) {
            chat.title = deriveChatTitle(text);
            titleChanged = true;
          }
          const userMsg: ChatMessage = {
            id: nextMessageId(),
            role: CHAT_ROLE.USER,
            author,
            designSystem,
            content: text,
            createdAt: now,
          };
          chat.messages.push(userMsg);
          chat.updatedAt = now;
          if (titleChanged) broadcast({ type: WS_FRAME_TYPE.CHAT_UPDATED, chat });
          broadcast({ type: WS_FRAME_TYPE.MESSAGE, chatId: chat.id, message: userMsg });
          persist();
          const assistantMsg = startAssistantTurn(chat, {
            delivery: body.delivery,
            designSystem,
            model: selectedModel,
          });
          return jsonResponse(res, 202, {
            ok: true,
            chatId: chat.id,
            chatTitle: chat.title,
            userMessage: userMsg,
            assistantMessage: assistantMsg,
            streamUrl: messageStreamRoute(chat.id, assistantMsg.id),
          });
        } catch {
          return jsonResponse(res, 400, { error: "Invalid JSON" });
        }
      }

      const chatStopMatch = /^\/api\/chats\/([^/]+)\/stop$/.exec(url.pathname);
      if (req.method === "POST" && chatStopMatch) {
        const chatId = safeDecodeUriSegment(chatStopMatch[1]!);
        if (chatId === null) return jsonResponse(res, 400, { error: "Invalid URL encoding" });
        activeAborts.get(chatId)?.abort();
        return jsonResponse(res, 200, { ok: true });
      }

      const chatStreamMatch = /^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/stream$/.exec(
        url.pathname,
      );
      if (req.method === "GET" && chatStreamMatch) {
        const chatId = safeDecodeUriSegment(chatStreamMatch[1]!);
        const msgId = safeDecodeUriSegment(chatStreamMatch[2]!);
        if (chatId === null || msgId === null) {
          return jsonResponse(res, 400, { error: "Invalid URL encoding" });
        }
        const chat = chats.get(chatId);
        if (!chat) return jsonResponse(res, 404, { error: "Chat not found" });
        const targetMsg = chat.messages.find((m) => m.id === msgId && m.role === CHAT_ROLE.ASSISTANT);
        if (!targetMsg) return jsonResponse(res, 404, { error: "Assistant message not found" });
        streamHub.serveSseStream(req, res, {
          chatId,
          messageId: msgId,
          message: targetMsg,
          afterParam: url.searchParams.get("after"),
        });
        return;
      }

      const chatRepairMatch = /^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/repair$/.exec(
        url.pathname,
      );
      if (req.method === "POST" && chatRepairMatch) {
        const chatId = safeDecodeUriSegment(chatRepairMatch[1]!);
        const msgId = safeDecodeUriSegment(chatRepairMatch[2]!);
        if (chatId === null || msgId === null) {
          return jsonResponse(res, 400, { error: "Invalid URL encoding" });
        }
        const chat = chats.get(chatId);
        if (!chat) return jsonResponse(res, 404, { error: "Chat not found" });
        if (activeAborts.has(chat.id)) {
          return jsonResponse(res, 409, { error: "Chat is currently generating" });
        }
        const msgIndex = chat.messages.findIndex(
          (m) => m.id === msgId && m.role === CHAT_ROLE.ASSISTANT,
        );
        if (msgIndex === -1) return jsonResponse(res, 404, { error: "Assistant message not found" });
        const targetMsg = chat.messages[msgIndex]!;
        if (
          targetMsg.provider === PROVIDER_ID.SCRIPTED ||
          options.provider.name === PROVIDER_ID.SCRIPTED
        ) {
          return jsonResponse(res, 400, { error: "Auto-repair requires a live LLM provider" });
        }
        const resolved = resolveRequestedModel(chat.model ?? targetMsg.model ?? undefined) ?? {
          id: options.provider.model ?? options.provider.name,
          provider: options.provider.name,
          model: options.provider.model,
        };
        const designSystem = targetMsg.designSystem ?? chat.designSystem;
        const prevStatus = targetMsg.status;
        const ac = new AbortController();
        activeAborts.set(chat.id, ac);
        targetMsg.streaming = true;
        targetMsg.status = MESSAGE_STATUS.STREAMING;
        targetMsg.streamEpoch = (targetMsg.streamEpoch ?? 1) + 1;
        targetMsg.error = undefined;
        const repairStream = createTurnStreamDriver(streamHub, chat.id, targetMsg, DELIVERY_MODE.STREAM, true);
        broadcast({ type: WS_FRAME_TYPE.MESSAGE, chatId: chat.id, message: targetMsg });

        const historyBeforeMsg = projectHistoryForAgent(chat, chat.messages.slice(0, msgIndex));
        const snapshotsCopy: Record<string, SharedSnapshot> = Object.assign(
          createEmptySnapshotsMap(),
          chat.cardSnapshots,
        );

        void (async () => {
          try {
            const repaired = await runSelfCheckAndRepair(
              {
                chats,
                provider: options.provider,
                broadcast,
                onEmitReasoning: (delta) => repairStream.emitRepairReasoning(delta),
                onEmitSproutReplace: (segIdx, nextSource) => repairStream.emitSproutReplace(segIdx, nextSource),
              },
              chat,
              targetMsg,
              {
                designSystem,
                requestedModelId: resolved.id,
                historyBeforeMsg,
                snapshotsCopy,
                signal: ac.signal,
                includeSourceInPrompt: true,
              },
            );
            targetMsg.status = ac.signal.aborted
              ? MESSAGE_STATUS.STOPPED
              : !repaired && prevStatus === MESSAGE_STATUS.STOPPED
                ? MESSAGE_STATUS.STOPPED
                : MESSAGE_STATUS.DONE;
          } catch (err) {
            targetMsg.status = ac.signal.aborted ? MESSAGE_STATUS.STOPPED : MESSAGE_STATUS.ERROR;
            targetMsg.error = err instanceof Error ? err.message : String(err);
          } finally {
            targetMsg.streaming = false;
            chat.updatedAt = Date.now();
            repairStream.complete();
            if (chats.has(chat.id)) {
              broadcast({
                type: WS_FRAME_TYPE.DONE,
                chatId: chat.id,
                id: targetMsg.id,
                status: targetMsg.status,
                error: targetMsg.error,
                content: targetMsg.content,
                reasoning: targetMsg.reasoning,
                parts: targetMsg.parts,
                streamSeq: targetMsg.streamSeq,
                streamEpoch: targetMsg.streamEpoch,
                timing: targetMsg.timing,
                autoRepaired: targetMsg.autoRepaired,
              });
              persist();
            }
            if (activeAborts.get(chat.id) === ac) activeAborts.delete(chat.id);
          }
        })();

        return jsonResponse(res, 202, {
          ok: true,
          message: targetMsg,
          streamUrl: messageStreamRoute(chat.id, targetMsg.id),
        });
      }

      const chatSurfaceOpMatch = /^\/api\/chats\/([^/]+)\/surfaces\/([^/]+)\/op$/.exec(
        url.pathname,
      );
      if (req.method === "POST" && chatSurfaceOpMatch) {
        return handleSurfaceOpRoute(req, res, chatSurfaceOpMatch[1]!, chatSurfaceOpMatch[2]!, {
          chats,
          broadcast,
          persist,
          startAssistantTurn,
        });
      }

      return jsonResponse(res, 404, { error: "Not found" });
    }

    if (staticRoot && serveStaticFile(staticRoot, url.pathname, res)) {
      return;
    }

      res.writeHead(404, SECURITY_HEADERS).end("Not found");
    } catch {
      if (!res.headersSent && !res.writableEnded) {
        jsonResponse(res, 500, { error: "Internal server error" });
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  });

  const wsHub = createWsHub({
    httpServer,
    auth,
    allowedOrigins: options.allowedOrigins,
    wsHeartbeatMs,
    buildHelloPayload: () => ({
      chats: sortedChats(),
      provider: options.provider.name,
      model: options.provider.model,
      models: availableModels(),
    }),
  });
  broadcast = wsHub.broadcast;

  return {
    accessToken: auth.accessToken,
    listen(port) {
      return new Promise((resolveListen, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(port, "127.0.0.1", () => {
          const addr = httpServer.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : port;
          resolveListen({ url: `http://127.0.0.1:${actualPort}`, port: actualPort });
        });
      });
    },
    async close() {
      wsHub.close();
      streamHub.close();
      for (const ac of activeAborts.values()) ac.abort();
      activeAborts.clear();
      await options.provider.close?.().catch(() => {});
      await flushPersist();
      await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
    },
  };
}

export const createDemoServer = createPlaygroundServer;
