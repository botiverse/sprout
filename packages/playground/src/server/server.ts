/**
 * Multi-chat HTTP + WebSocket playground server for Sprout V2.
 * Supports creating/switching/renaming/deleting independent chats, per-chat streaming turns,
 * authoritative V2 `@sprout/protocol` shared-state reduction (`applySharedOp`), declarative
 * `wake` triggers via zero-QuickJS `@sprout/compiler/extract`, WS keepalive heartbeats, and static file hosting.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { extractSproutDeclaration } from "@sprout/compiler/extract";
import {
  applySharedOp,
  createInitialSnapshot,
  formatSharedStateForAgent,
  projectSnapshotForViewer,
  renderPlainTextFallback,
} from "@sprout/protocol";
import type { SharedOpRequest, SharedSnapshot } from "@sprout/protocol";
import { normalizeDesignSystem } from "./providers";
import type { DesignSystemId, ModelProvider, WakeTurnContext } from "./providers";

export const DEFAULT_CHAT_TITLE = "New chat";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  author?: string;
  content: string;
  designSystem?: DesignSystemId;
  streaming?: boolean;
  status?: "streaming" | "done" | "stopped" | "error";
  delivery?: "stream" | "oneshot";
  error?: string;
  actionContext?: { surfaceId: string; action: string; actor: string };
  createdAt: number;
}

export interface ChatThread {
  id: string;
  title: string;
  designSystem: DesignSystemId;
  messages: ChatMessage[];
  cardSnapshots: Record<string, SharedSnapshot>;
  createdAt: number;
  updatedAt: number;
}

export interface PlaygroundServerOptions {
  provider: ModelProvider;
  accessToken?: string;
  staticDir?: string;
  dataDir?: string;
  /** Interval for WebSocket ping + application beat frames (keeps tunnels alive). Default 20_000 ms. */
  wsHeartbeatMs?: number;
}

export interface PlaygroundServer {
  readonly accessToken: string;
  listen(port: number): Promise<{ url: string; port: number }>;
  close(): Promise<void>;
}

export type DemoServerOptions = PlaygroundServerOptions;
export type DemoServer = PlaygroundServer;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".webp": "image/webp",
};

export function deriveChatTitle(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return DEFAULT_CHAT_TITLE;
  const chars = [...clean];
  return chars.length > 36 ? `${chars.slice(0, 36).join("")}…` : clean;
}

function extractSproutSegment(content: string, segmentIndex: number): string | null {
  const fenceOpen = /```(?:tsx\s+sprout|jsx\s+sprout|sprout|genui)[^\n]*\n/g;
  let cursor = 0;
  let idx = 0;
  for (const match of content.matchAll(fenceOpen)) {
    const start = match.index;
    if (start < cursor) continue;
    if (start > cursor) idx++;
    const codeStart = start + match[0].length;
    const closeIdx = content.indexOf("\n```", codeStart);
    const code = closeIdx >= 0 ? content.slice(codeStart, closeIdx) : content.slice(codeStart);
    if (idx === segmentIndex) return code;
    idx++;
    cursor = closeIdx >= 0 ? closeIdx + 4 : content.length;
  }
  return null;
}

function findSurfaceSource(chat: ChatThread, surfaceId: string): string | null {
  const dash = surfaceId.lastIndexOf("-");
  if (dash <= 0) return null;
  const msgId = surfaceId.slice(0, dash);
  const segIdx = Number(surfaceId.slice(dash + 1));
  if (!Number.isInteger(segIdx) || segIdx < 0) return null;
  const msg = chat.messages.find((m) => m.id === msgId);
  if (!msg) return null;
  return extractSproutSegment(msg.content, segIdx);
}

function readBody(req: IncomingMessage, maxBytes = 131072): Promise<string> {
  return new Promise((resolveBody, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on("data", (buf: Buffer) => {
      total += buf.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("Body too large"));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sanitizeMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((m: ChatMessage) => ({
    ...m,
    streaming: false,
    status: m.status === "streaming" ? "done" : m.status,
  }));
}

function sanitizeCardSnapshots(raw: unknown): Record<string, SharedSnapshot> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, SharedSnapshot> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v && typeof v === "object" && (v as SharedSnapshot).protocolVersion === 2) {
      out[k] = v as SharedSnapshot;
    }
  }
  return out;
}

export function createPlaygroundServer(options: PlaygroundServerOptions): PlaygroundServer {
  const token = options.accessToken ?? randomBytes(24).toString("hex");
  const tokenBuf = Buffer.from(token);
  const chats = new Map<string, ChatThread>();
  const clients = new Set<WebSocket>();
  const alive = new WeakMap<WebSocket, boolean>();
  const activeAborts = new Map<string, AbortController>();
  const wsHeartbeatMs = options.wsHeartbeatMs ?? 20_000;
  let nextChatSeq = 1;
  let nextMsgSeq = 1;

  const createEmptyChat = (opts: { title?: string; designSystem?: DesignSystemId } = {}): ChatThread => {
    const now = Date.now();
    const chat: ChatThread = {
      id: `c${nextChatSeq++}`,
      title: opts.title?.trim() || DEFAULT_CHAT_TITLE,
      designSystem: opts.designSystem ?? "raft-ui",
      messages: [],
      cardSnapshots: {},
      createdAt: now,
      updatedAt: now,
    };
    chats.set(chat.id, chat);
    return chat;
  };

  const sortedChats = (): ChatThread[] =>
    [...chats.values()].sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);

  const dataRoot = options.dataDir ? resolve(options.dataDir) : null;
  const storeFile = dataRoot ? join(dataRoot, "chats.json") : null;
  const legacyFile = dataRoot ? join(dataRoot, "chat.json") : null;

  if (storeFile && existsSync(storeFile)) {
    try {
      const saved = JSON.parse(readFileSync(storeFile, "utf8")) as {
        chats?: ChatThread[];
        nextChatSeq?: number;
        nextMsgSeq?: number;
      };
      if (Array.isArray(saved.chats)) {
        for (const c of saved.chats) {
          if (!c || typeof c.id !== "string") continue;
          chats.set(c.id, {
            id: c.id,
            title: typeof c.title === "string" && c.title.trim() ? c.title : DEFAULT_CHAT_TITLE,
            designSystem: normalizeDesignSystem(c.designSystem),
            messages: sanitizeMessages(c.messages),
            cardSnapshots: sanitizeCardSnapshots(c.cardSnapshots),
            createdAt: typeof c.createdAt === "number" ? c.createdAt : Date.now(),
            updatedAt: typeof c.updatedAt === "number" ? c.updatedAt : Date.now(),
          });
        }
      }
      if (typeof saved.nextChatSeq === "number" && saved.nextChatSeq > nextChatSeq) nextChatSeq = saved.nextChatSeq;
      if (typeof saved.nextMsgSeq === "number" && saved.nextMsgSeq > nextMsgSeq) nextMsgSeq = saved.nextMsgSeq;
    } catch {
      // Ignore corrupt snapshot and start fresh.
    }
  } else if (legacyFile && existsSync(legacyFile)) {
    // Seamless one-time migration from legacy single-chat data/chat.json.
    try {
      const saved = JSON.parse(readFileSync(legacyFile, "utf8")) as {
        messages?: ChatMessage[];
        cardSnapshots?: Record<string, SharedSnapshot>;
        nextId?: number;
      };
      const migrated = sanitizeMessages(saved.messages);
      const firstUser = migrated.find((m) => m.role === "user");
      const lastMsg = migrated.at(-1);
      const chat: ChatThread = {
        id: `c${nextChatSeq++}`,
        title: firstUser ? deriveChatTitle(firstUser.content) : DEFAULT_CHAT_TITLE,
        designSystem: normalizeDesignSystem(lastMsg?.designSystem),
        messages: migrated,
        cardSnapshots: sanitizeCardSnapshots(saved.cardSnapshots),
        createdAt: migrated[0]?.createdAt ?? Date.now(),
        updatedAt: lastMsg?.createdAt ?? Date.now(),
      };
      chats.set(chat.id, chat);
      if (typeof saved.nextId === "number" && saved.nextId > nextMsgSeq) nextMsgSeq = saved.nextId;
    } catch {
      // Ignore corrupt legacy file.
    }
  }

  if (chats.size === 0) {
    createEmptyChat();
  }

  const persist = () => {
    if (!storeFile || !dataRoot) return;
    try {
      mkdirSync(dataRoot, { recursive: true });
      const tmp = `${storeFile}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({ chats: sortedChats(), nextChatSeq, nextMsgSeq }),
        "utf8",
      );
      renameSync(tmp, storeFile);
    } catch {
      // Best-effort persistence for playground restarts.
    }
  };

  if (storeFile && !existsSync(storeFile)) persist();

  const isAuthorized = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization;
    const provided = auth?.startsWith("Bearer ")
      ? auth.slice(7).trim()
      : new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("token") ?? "";
    const buf = Buffer.from(provided);
    return buf.length === tokenBuf.length && timingSafeEqual(buf, tokenBuf);
  };

  const broadcast = (event: Record<string, unknown>) => {
    const raw = JSON.stringify(event);
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(raw);
    }
  };

  const startAssistantTurn = (
    chat: ChatThread,
    opts: {
      wake?: WakeTurnContext;
      delivery?: "stream" | "oneshot";
      designSystem?: DesignSystemId;
    } = {},
  ): ChatMessage => {
    activeAborts.get(chat.id)?.abort();
    const ac = new AbortController();
    activeAborts.set(chat.id, ac);
    const delivery = opts.delivery === "oneshot" ? "oneshot" : "stream";
    const designSystem = opts.designSystem ?? chat.designSystem;
    const now = Date.now();
    const msg: ChatMessage = {
      id: `m${nextMsgSeq++}`,
      role: "assistant",
      content: "",
      designSystem,
      streaming: true,
      status: "streaming",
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
    broadcast({ type: "message", chatId: chat.id, message: msg });
    const historySnapshot = chat.messages.slice(0, -1).map((m) => ({ role: m.role, content: m.content }));
    const snapshotsCopy = { ...chat.cardSnapshots };

    void (async () => {
      try {
        await options.provider.runTurn({
          messages: historySnapshot,
          cardSnapshots: snapshotsCopy,
          designSystem,
          wake: opts.wake,
          signal: ac.signal,
          onChunk: (chunk) => {
            if (!chats.has(chat.id)) return;
            const offset = msg.content.length;
            msg.content += chunk;
            if (delivery === "stream") {
              broadcast({ type: "chunk", chatId: chat.id, id: msg.id, offset, delta: chunk });
            }
          },
        });
        if (delivery === "oneshot" && msg.content && chats.has(chat.id)) {
          broadcast({ type: "chunk", chatId: chat.id, id: msg.id, offset: 0, delta: msg.content });
        }
        msg.status = ac.signal.aborted ? "stopped" : "done";
      } catch (err) {
        if (ac.signal.aborted) {
          msg.status = "stopped";
        } else {
          const text = err instanceof Error ? err.message : String(err);
          msg.status = "error";
          msg.error = text;
          if (!msg.content) {
            msg.content = `> Error: ${text}`;
            if (chats.has(chat.id)) {
              broadcast({ type: "chunk", chatId: chat.id, id: msg.id, offset: 0, delta: msg.content });
            }
          }
        }
      } finally {
        msg.streaming = false;
        chat.updatedAt = Date.now();
        if (chats.has(chat.id)) {
          broadcast({
            type: "done",
            chatId: chat.id,
            id: msg.id,
            status: msg.status,
            error: msg.error,
            content: msg.content,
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
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/api/health") {
      return json(res, 200, { ok: true, provider: options.provider.name, model: options.provider.model });
    }

    if (url.pathname.startsWith("/api/")) {
      if (!isAuthorized(req)) return json(res, 401, { error: "Unauthorized" });

      if (req.method === "GET" && url.pathname === "/api/state") {
        return json(res, 200, {
          chats: sortedChats(),
          provider: options.provider.name,
          model: options.provider.model,
        });
      }

      if (req.method === "POST" && url.pathname === "/api/chats") {
        try {
          const raw = await readBody(req);
          const body = raw.trim()
            ? (JSON.parse(raw) as { title?: string; designSystem?: unknown })
            : {};
          const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 60) : DEFAULT_CHAT_TITLE;
          const designSystem = normalizeDesignSystem(body.designSystem);
          const chat = createEmptyChat({ title, designSystem });
          broadcast({ type: "chat_created", chat });
          persist();
          return json(res, 201, { chat });
        } catch {
          return json(res, 400, { error: "Invalid JSON" });
        }
      }

      const chatMetaMatch = /^\/api\/chats\/([^/]+)$/.exec(url.pathname);
      if (chatMetaMatch) {
        const chatId = decodeURIComponent(chatMetaMatch[1]!);
        const chat = chats.get(chatId);
        if (!chat) return json(res, 404, { error: "Chat not found" });

        if (req.method === "PATCH") {
          try {
            const body = JSON.parse(await readBody(req)) as { title?: string; designSystem?: unknown };
            if (typeof body.title === "string" && body.title.trim()) {
              chat.title = body.title.trim().slice(0, 60);
            }
            if (body.designSystem !== undefined) {
              chat.designSystem = normalizeDesignSystem(body.designSystem);
            }
            chat.updatedAt = Date.now();
            broadcast({ type: "chat_updated", chat });
            persist();
            return json(res, 200, { chat });
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
        }

        if (req.method === "DELETE") {
          activeAborts.get(chatId)?.abort();
          activeAborts.delete(chatId);
          chats.delete(chatId);
          const replacementChat = chats.size === 0 ? createEmptyChat({ designSystem: chat.designSystem }) : undefined;
          broadcast({ type: "chat_deleted", chatId, replacementChat });
          persist();
          return json(res, 200, { ok: true, chatId, replacementChat });
        }
      }

      const chatMessagesMatch = /^\/api\/chats\/([^/]+)\/messages$/.exec(url.pathname);
      if (req.method === "POST" && chatMessagesMatch) {
        const chatId = decodeURIComponent(chatMessagesMatch[1]!);
        const chat = chats.get(chatId);
        if (!chat) return json(res, 404, { error: "Chat not found" });
        try {
          const body = JSON.parse(await readBody(req)) as {
            text?: string;
            author?: string;
            delivery?: "stream" | "oneshot";
            designSystem?: unknown;
          };
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) return json(res, 400, { error: "Missing text" });
          const author = typeof body.author === "string" && body.author.trim() ? body.author.trim().slice(0, 40) : "You";
          const designSystem = body.designSystem !== undefined ? normalizeDesignSystem(body.designSystem) : chat.designSystem;
          chat.designSystem = designSystem;
          const now = Date.now();
          let titleChanged = false;
          if (chat.title === DEFAULT_CHAT_TITLE && chat.messages.length === 0) {
            chat.title = deriveChatTitle(text);
            titleChanged = true;
          }
          const userMsg: ChatMessage = {
            id: `m${nextMsgSeq++}`,
            role: "user",
            author,
            designSystem,
            content: text,
            createdAt: now,
          };
          chat.messages.push(userMsg);
          chat.updatedAt = now;
          if (titleChanged) broadcast({ type: "chat_updated", chat });
          broadcast({ type: "message", chatId: chat.id, message: userMsg });
          persist();
          const assistantMsg = startAssistantTurn(chat, { delivery: body.delivery, designSystem });
          return json(res, 202, {
            ok: true,
            chatId: chat.id,
            chatTitle: chat.title,
            userMessage: userMsg,
            assistantMessage: assistantMsg,
          });
        } catch {
          return json(res, 400, { error: "Invalid JSON" });
        }
      }

      const chatStopMatch = /^\/api\/chats\/([^/]+)\/stop$/.exec(url.pathname);
      if (req.method === "POST" && chatStopMatch) {
        const chatId = decodeURIComponent(chatStopMatch[1]!);
        activeAborts.get(chatId)?.abort();
        return json(res, 200, { ok: true });
      }

      const chatSurfaceOpMatch = /^\/api\/chats\/([^/]+)\/surfaces\/([^/]+)\/op$/.exec(url.pathname);
      if (req.method === "POST" && chatSurfaceOpMatch) {
        const chatId = decodeURIComponent(chatSurfaceOpMatch[1]!);
        const surfaceId = decodeURIComponent(chatSurfaceOpMatch[2]!);
        const chat = chats.get(chatId);
        if (!chat) return json(res, 404, { error: "Chat not found" });
        try {
          const body = JSON.parse(await readBody(req)) as {
            op?: SharedOpRequest;
            source?: string;
            actor?: { actorId?: string; isAuthor?: boolean; isChannelMember?: boolean; isAgent?: boolean; name?: string };
            designSystem?: unknown;
          };
          if (!body.op || typeof body.op !== "object") {
            return json(res, 400, { error: "Missing op" });
          }
          const source = findSurfaceSource(chat, surfaceId) ?? (typeof body.source === "string" ? body.source : null);
          if (!source) return json(res, 404, { error: "Surface source not found" });

          const extracted = extractSproutDeclaration(source);
          if (!extracted.ok) {
            return json(res, 400, { ok: false, code: "invalid_op", message: extracted.diagnostics[0]?.message ?? "Invalid schema" });
          }
          const { shared, wake } = extracted.declaration;
          const current = chat.cardSnapshots[surfaceId] ?? createInitialSnapshot(shared);
          const actorId = typeof body.actor?.actorId === "string" && body.actor.actorId.trim() ? body.actor.actorId.trim() : "u_you";
          const actorName = typeof body.actor?.name === "string" && body.actor.name.trim() ? body.actor.name.trim() : actorId;
          const result = applySharedOp(shared, current, body.op, {
            actorId,
            isAuthor: body.actor?.isAuthor !== false,
            isChannelMember: body.actor?.isChannelMember !== false,
            isAgent: Boolean(body.actor?.isAgent),
            timestamp: Date.now(),
            wakeRules: wake,
          });
          if (!result.ok) {
            return json(res, 200, {
              ok: false,
              code: result.code,
              message: result.message,
              conflict: result.conflict,
            });
          }

          chat.cardSnapshots[surfaceId] = result.snapshot;
          broadcast({ type: "surface_snapshot", chatId: chat.id, surfaceId, snapshot: result.snapshot });
          persist();

          let wakeMessage: ChatMessage | undefined;
          if (result.triggeredWakes.length > 0) {
            const agentView = projectSnapshotForViewer(shared, result.snapshot, {
              viewerId: "agent",
              isAuthor: true,
              isAgent: true,
            });
            const summary = renderPlainTextFallback(shared, agentView, {
              template: extracted.declaration.fallbackTemplate,
            });
            const inboundText = formatSharedStateForAgent(shared, agentView, { messageId: surfaceId });
            const designSystem = body.designSystem !== undefined ? normalizeDesignSystem(body.designSystem) : chat.designSystem;
            wakeMessage = startAssistantTurn(chat, {
              designSystem,
              wake: {
                surfaceId,
                state: body.op.state,
                summary,
                inboundText,
                actor: actorName,
              },
            });
          }

          return json(res, 200, {
            ok: true,
            snapshot: result.snapshot,
            triggeredWakes: result.triggeredWakes,
            ...(wakeMessage ? { wakeMessage } : {}),
          });
        } catch {
          return json(res, 400, { error: "Invalid JSON" });
        }
      }

      return json(res, 404, { error: "Not found" });
    }

    // Optional static file serving for built dist/web
    if (staticRoot) {
      const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      const candidate = resolve(staticRoot, rel);
      const target =
        candidate.startsWith(staticRoot) && existsSync(candidate) && statSync(candidate).isFile()
          ? candidate
          : join(staticRoot, "index.html");
      if (existsSync(target)) {
        const data = readFileSync(target);
        res.writeHead(200, {
          "Content-Type": MIME[extname(target)] ?? "application/octet-stream",
          "Content-Length": data.length,
        });
        res.end(data);
        return;
      }
    }

    res.writeHead(404).end("Not found");
  });

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/api/ws" || !isAuthorized(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws);
      alive.set(ws, true);
      ws.on("pong", () => alive.set(ws, true));
      ws.on("message", (raw) => {
        alive.set(ws, true);
        try {
          const ev = JSON.parse(String(raw)) as { type?: string };
          if (ev.type === "ping" && ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: "pong", t: Date.now() }));
          }
        } catch {
          // Ignore malformed client frames.
        }
      });
      ws.on("close", () => clients.delete(ws));
      ws.on("error", () => clients.delete(ws));
      if (ws.readyState === ws.OPEN) {
        ws.send(
          JSON.stringify({
            type: "hello",
            chats: sortedChats(),
            provider: options.provider.name,
            model: options.provider.model,
          }),
        );
      }
    });
  });

  const heartbeatTimer =
    wsHeartbeatMs > 0
      ? setInterval(() => {
          const beat = JSON.stringify({ type: "beat", t: Date.now() });
          for (const ws of clients) {
            if (alive.get(ws) === false) {
              clients.delete(ws);
              ws.terminate();
              continue;
            }
            alive.set(ws, false);
            if (ws.readyState === ws.OPEN) {
              try {
                ws.ping();
                ws.send(beat);
              } catch {
                clients.delete(ws);
                ws.terminate();
              }
            }
          }
        }, wsHeartbeatMs)
      : null;
  heartbeatTimer?.unref();

  return {
    accessToken: token,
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
    close() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      for (const ac of activeAborts.values()) ac.abort();
      activeAborts.clear();
      for (const ws of clients) ws.close();
      return new Promise((resolveClose) => httpServer.close(() => resolveClose()));
    },
  };
}

export const createDemoServer = createPlaygroundServer;
