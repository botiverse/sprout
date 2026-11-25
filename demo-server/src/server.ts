/**
 * Minimal HTTP + WebSocket playground server for Sprout.
 * Handles streaming chat turns (SSE + WS broadcast), shared-state sync across tabs,
 * and optional static file hosting for demo/dist.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import type { ChatSendPayload, JsonValue } from "@sprout/core/types";
import type { ModelProvider } from "./providers";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  streaming?: boolean;
  createdAt: number;
}

export interface DemoServerOptions {
  provider: ModelProvider;
  accessToken?: string;
  staticDir?: string;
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
  let nextId = 1;
  let activeAbort: AbortController | null = null;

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

  const runAssistantTurn = async (action?: { surfaceId: string; payload: ChatSendPayload }): Promise<ChatMessage> => {
    activeAbort?.abort();
    const ac = new AbortController();
    activeAbort = ac;
    const msg: ChatMessage = { id: `m${nextId++}`, role: "assistant", content: "", streaming: true, createdAt: Date.now() };
    messages.push(msg);
    broadcast({ type: "message", message: msg });
    try {
      await options.provider.runTurn({
        messages: messages.slice(0, -1).map((m) => ({ role: m.role, content: m.content })),
        surfaceStates,
        action,
        signal: ac.signal,
        onChunk: (chunk) => {
          msg.content += chunk;
          broadcast({ type: "chunk", id: msg.id, delta: chunk });
        },
      });
    } catch (err) {
      if (!ac.signal.aborted) {
        const text = err instanceof Error ? err.message : String(err);
        msg.content += `\n\n> Error: ${text}`;
        broadcast({ type: "chunk", id: msg.id, delta: `\n\n> Error: ${text}` });
      }
    } finally {
      msg.streaming = false;
      broadcast({ type: "done", id: msg.id });
      if (activeAbort === ac) activeAbort = null;
    }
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
          const body = JSON.parse(await readBody(req)) as { text?: string };
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) return json(res, 400, { error: "Missing text" });
          const userMsg: ChatMessage = { id: `m${nextId++}`, role: "user", content: text, createdAt: Date.now() };
          messages.push(userMsg);
          broadcast({ type: "message", message: userMsg });
          void runAssistantTurn();
          return json(res, 202, { ok: true, id: userMsg.id });
        } catch {
          return json(res, 400, { error: "Invalid JSON" });
        }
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
          return json(res, 200, { ok: true });
        } catch {
          return json(res, 400, { error: "Invalid JSON" });
        }
      }

      const sendMatch = /^\/api\/surfaces\/([^/]+)\/send$/.exec(url.pathname);
      if (req.method === "POST" && sendMatch) {
        try {
          const surfaceId = decodeURIComponent(sendMatch[1]!);
          const payload = JSON.parse(await readBody(req)) as ChatSendPayload;
          if (payload.text && payload.text.trim()) {
            const userMsg: ChatMessage = { id: `m${nextId++}`, role: "user", content: payload.text.trim(), createdAt: Date.now() };
            messages.push(userMsg);
            broadcast({ type: "message", message: userMsg });
          }
          void runAssistantTurn({ surfaceId, payload });
          return json(res, 202, { ok: true });
        } catch {
          return json(res, 400, { error: "Invalid JSON" });
        }
      }

      if (req.method === "POST" && url.pathname === "/api/reset") {
        activeAbort?.abort();
        messages.length = 0;
        for (const key of Object.keys(surfaceStates)) delete surfaceStates[key];
        broadcast({ type: "reset" });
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

  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/api/ws" || !isAuthorized(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws);
      ws.on("close", () => clients.delete(ws));
    });
  });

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
      activeAbort?.abort();
      for (const ws of clients) ws.close();
      return new Promise((resolveClose) => httpServer.close(() => resolveClose()));
    },
  };
}
