/**
 * WebSocket hub: Origin/ticket-authenticated upgrade, `sprout.v1` subprotocol negotiation,
 * ping/pong + application beat heartbeat, and fan-out broadcast.
 */
import type { Server as HttpServer } from "node:http";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { API_ROUTE, WS_FRAME_TYPE, WS_PROTOCOL } from "../shared/constants";
import { isAllowedWsOrigin } from "./auth";
import type { PlaygroundAuth } from "./auth";

export interface WsHub {
  readonly broadcast: (event: Record<string, unknown>) => void;
  readonly close: () => void;
}

export function createWsHub(options: {
  httpServer: HttpServer;
  auth: PlaygroundAuth;
  allowedOrigins?: readonly string[];
  wsHeartbeatMs: number;
  buildHelloPayload: () => Record<string, unknown>;
}): WsHub {
  const { httpServer, auth, allowedOrigins, wsHeartbeatMs, buildHelloPayload } = options;
  const clients = new Set<WebSocket>();
  const alive = new WeakMap<WebSocket, boolean>();

  const broadcast = (event: Record<string, unknown>) => {
    const raw = JSON.stringify(event);
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(raw);
    }
  };

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== API_ROUTE.WS) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!isAllowedWsOrigin(req, allowedOrigins)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!auth.isWsAuthorized(req, url)) {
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
          if (ev.type === WS_FRAME_TYPE.PING && ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: WS_FRAME_TYPE.PONG, t: Date.now() }));
          }
        } catch {
          // Ignore malformed client frames.
        }
      });
      ws.on("close", () => clients.delete(ws));
      ws.on("error", () => clients.delete(ws));
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: WS_FRAME_TYPE.HELLO, ...buildHelloPayload() }));
      }
    });
  });

  const heartbeatTimer =
    wsHeartbeatMs > 0
      ? setInterval(() => {
          const beat = JSON.stringify({ type: WS_FRAME_TYPE.BEAT, t: Date.now() });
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
    broadcast,
    close() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      for (const ws of clients) ws.close();
    },
  };
}
