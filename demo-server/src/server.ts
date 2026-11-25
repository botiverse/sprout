/**
 * Minimal HTTP + WebSocket playground server for Sprout.
 * Handles streaming chat turns (SSE + WS broadcast), shared-state sync across tabs,
 * and optional static file hosting for demo/dist.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import type { ChatSendPayload, JsonValue } from "@sprout/core/types";
import { normalizeDesignSystem } from "./providers";
import type { DesignSystemId, ModelProvider } from "./providers";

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

export interface DemoServerOptions {
  provider: ModelProvider;
  accessToken?: string;
  staticDir?: string;
  dataDir?: string;
  /** Interval for WebSocket ping + application beat frames (keeps tunnels alive). Default 20_000 ms. */
  wsHeartbeatMs?: number;
}

export interface DemoServer {
  readonly accessToken: string;
  listen(port: number): Promise<{ url: string; port: number }>;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".png": "image/png",
};

function readBody(req: IncomingMessage, maxBytes = 65536): Promise<string> {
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
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

export function createDemoServer(options: DemoServerOptions): DemoServer {
  const token = options.accessToken ?? randomBytes(24).toString("hex");
  const tokenBuf = Buffer.from(token);
  const messages: ChatMessage[] = [];
  const surfaceStates: Record<string, Record<string, JsonValue>> = {};
  const clients = new Set<WebSocket>();
  const alive = new WeakMap<WebSocket, boolean>();
  const wsHeartbeatMs = options.wsHeartbeatMs ?? 20_000;
  let nextId = 1;
  let activeAbort: AbortController | null = null;

  const storeFile = options.dataDir ? join(resolve(options.dataDir), "chat.json") : null;
  if (storeFile && existsSync(storeFile)) {
    try {
      const saved = JSON.parse(readFileSync(storeFile, "utf8")) as {
        messages?: ChatMessage[];
        surfaceStates?: Record<string, Record<string, JsonValue>>;
        nextId?: number;
      };
      if (Array.isArray(saved.messages)) {
        for (const m of saved.messages) {
          messages.push({ ...m, streaming: false, status: m.status === "streaming" ? "done" : m.status });
        }
      }
      if (saved.surfaceStates && typeof saved.surfaceStates === "object") {
        Object.assign(surfaceStates, saved.surfaceStates);
      }
      if (typeof saved.nextId === "number" && saved.nextId > nextId) nextId = saved.nextId;
    } catch {
      // Ignore corrupt snapshot file and start fresh.
    }
  }

  const persist = () => {
    if (!storeFile) return;
    try {
      mkdirSync(resolve(options.dataDir!), { recursive: true });
      const tmp = `${storeFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ messages, surfaceStates, nextId }), "utf8");
      renameSync(tmp, storeFile);
    } catch {
      // Best-effort persistence for demo restarts.
    }
  };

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

  const startAssistantTurn = (opts: {
    action?: { surfaceId: string; payload: ChatSendPayload; actor?: string };
    delivery?: "stream" | "oneshot";
    designSystem?: DesignSystemId;
  } = {}): ChatMessage => {
    activeAbort?.abort();
    const ac = new AbortController();
    activeAbort = ac;
    const delivery = opts.delivery === "oneshot" ? "oneshot" : "stream";
    const designSystem = opts.designSystem ?? "raft-ui";
    const msg: ChatMessage = {
      id: `m${nextId++}`,
      role: "assistant",
      content: "",
      designSystem,
      streaming: true,
      status: "streaming",
      delivery,
      ...(opts.action
        ? {
            actionContext: {
              surfaceId: opts.action.surfaceId,
              action: opts.action.payload.action ?? "message",
              actor: opts.action.actor ?? "You",
            },
          }
        : {}),
      createdAt: Date.now(),
    };
    messages.push(msg);
    broadcast({ type: "message", message: msg });
    const historySnapshot = messages.slice(0, -1).map((m) => ({ role: m.role, content: m.content }));

    void (async () => {
      try {
        await options.provider.runTurn({
          messages: historySnapshot,
          surfaceStates,
          designSystem,
          action: opts.action ? { surfaceId: opts.action.surfaceId, payload: opts.action.payload } : undefined,
          signal: ac.signal,
          onChunk: (chunk) => {
            const offset = msg.content.length;
            msg.content += chunk;
            if (delivery === "stream") {
              broadcast({ type: "chunk", id: msg.id, offset, delta: chunk });
            }
          },
        });
        if (delivery === "oneshot" && msg.content) {
          broadcast({ type: "chunk", id: msg.id, offset: 0, delta: msg.content });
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
            broadcast({ type: "chunk", id: msg.id, offset: 0, delta: msg.content });
          }
        }
      } finally {
        msg.streaming = false;
        broadcast({ type: "done", id: msg.id, status: msg.status, error: msg.error, content: msg.content });
        persist();
        if (activeAbort === ac) activeAbort = null;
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
        return json(res, 200, { messages, surfaceStates, provider: options.provider.name, model: options.provider.model });
      }

      if (req.method === "POST" && url.pathname === "/api/chat") {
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
          const designSystem = normalizeDesignSystem(body.designSystem);
          const userMsg: ChatMessage = { id: `m${nextId++}`, role: "user", author, designSystem, content: text, createdAt: Date.now() };
          messages.push(userMsg);
          broadcast({ type: "message", message: userMsg });
          persist();
          const assistantMsg = startAssistantTurn({ delivery: body.delivery, designSystem });
          return json(res, 202, { ok: true, id: userMsg.id, userMessage: userMsg, assistantMessage: assistantMsg });
        } catch {
          return json(res, 400, { error: "Invalid JSON" });
        }
      }

      if (req.method === "POST" && url.pathname === "/api/stop") {
        activeAbort?.abort();
        return json(res, 200, { ok: true });
      }

      const stateMatch = /^\/api\/surfaces\/([^/]+)\/state$/.exec(url.pathname);
      if (req.method === "POST" && stateMatch) {
        try {
          const surfaceId = decodeURIComponent(stateMatch[1]!);
          const body = JSON.parse(await readBody(req)) as { state?: Record<string, JsonValue> };
          if (!body.state || typeof body.state !== "object" || Array.isArray(body.state)) {
            return json(res, 400, { error: "state must be an object" });
          }
          surfaceStates[surfaceId] = body.state;
          broadcast({ type: "state", surfaceId, state: body.state });
          persist();
          return json(res, 200, { ok: true });
        } catch {
          return json(res, 400, { error: "Invalid JSON" });
        }
      }

      const sendMatch = /^\/api\/surfaces\/([^/]+)\/send$/.exec(url.pathname);
      if (req.method === "POST" && sendMatch) {
        try {
          const surfaceId = decodeURIComponent(sendMatch[1]!);
          const raw = JSON.parse(await readBody(req)) as ChatSendPayload & { author?: string; designSystem?: unknown };
          const actor = typeof raw.author === "string" && raw.author.trim() ? raw.author.trim().slice(0, 40) : "You";
          const designSystem = normalizeDesignSystem(raw.designSystem);
          const payload: ChatSendPayload = {
            ...(raw.text !== undefined ? { text: raw.text } : {}),
            ...(raw.action !== undefined ? { action: raw.action } : {}),
            ...(raw.data !== undefined ? { data: raw.data } : {}),
          };
          let userMsg: ChatMessage | undefined;
          if (payload.text && payload.text.trim()) {
            userMsg = { id: `m${nextId++}`, role: "user", author: actor, designSystem, content: payload.text.trim(), createdAt: Date.now() };
            messages.push(userMsg);
            broadcast({ type: "message", message: userMsg });
          }
          persist();
          const assistantMsg = startAssistantTurn({ action: { surfaceId, payload, actor }, designSystem });
          return json(res, 202, { ok: true, userMessage: userMsg, assistantMessage: assistantMsg });
        } catch {
          return json(res, 400, { error: "Invalid JSON" });
        }
      }

      if (req.method === "POST" && url.pathname === "/api/reset") {
        activeAbort?.abort();
        messages.length = 0;
        for (const key of Object.keys(surfaceStates)) delete surfaceStates[key];
        broadcast({ type: "reset" });
        persist();
        return json(res, 200, { ok: true });
      }

      return json(res, 404, { error: "Not found" });
    }

    // Optional static file serving for built demo/dist
    if (staticRoot) {
      const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      const candidate = resolve(staticRoot, rel);
      const target = candidate.startsWith(staticRoot) && existsSync(candidate) && statSync(candidate).isFile()
        ? candidate
        : join(staticRoot, "index.html");
      if (existsSync(target)) {
        const data = readFileSync(target);
        res.writeHead(200, { "Content-Type": MIME[extname(target)] ?? "application/octet-stream", "Content-Length": data.length });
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
            messages,
            surfaceStates,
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
      activeAbort?.abort();
      for (const ws of clients) ws.close();
      return new Promise((resolveClose) => httpServer.close(() => resolveClose()));
    },
  };
}
