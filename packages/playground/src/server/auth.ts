/**
 * Bearer/query token validation, single-use WebSocket tickets, Origin policy,
 * HTTP JSON responses, and bounded request body reading.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export const WS_TICKET_TTL_MS = 30_000;
const MAX_WS_TICKETS = 512;

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

export function readBody(req: IncomingMessage, maxBytes = 131_072): Promise<string> {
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

export function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function isAllowedWsOrigin(
  req: IncomingMessage,
  allowedOrigins?: readonly string[],
): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser clients (CLI, tests, Node ws) omit Origin.
  if (allowedOrigins && allowedOrigins.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return true;
    }
    const reqHost = req.headers.host?.toLowerCase();
    if (reqHost && parsed.host.toLowerCase() === reqHost) return true;
    return false;
  } catch {
    return false;
  }
}

export interface PlaygroundAuth {
  readonly accessToken: string;
  readonly issueWsTicket: () => string;
  readonly isAuthorized: (req: IncomingMessage) => boolean;
  readonly isWsAuthorized: (req: IncomingMessage, url: URL) => boolean;
}

export function createPlaygroundAuth(accessToken?: string): PlaygroundAuth {
  const token = accessToken ?? randomBytes(24).toString("hex");
  const tokenBuf = Buffer.from(token);
  const wsTickets = new Map<string, number>();

  const matchesMasterToken = (provided: string): boolean => {
    if (!provided) return false;
    const buf = Buffer.from(provided);
    return buf.length === tokenBuf.length && timingSafeEqual(buf, tokenBuf);
  };

  const pruneWsTickets = (now: number) => {
    for (const [k, exp] of wsTickets.entries()) {
      if (exp <= now) wsTickets.delete(k);
    }
  };

  const issueWsTicket = (): string => {
    const now = Date.now();
    pruneWsTickets(now);
    while (wsTickets.size >= MAX_WS_TICKETS) {
      const oldest = wsTickets.keys().next().value;
      if (oldest === undefined) break;
      wsTickets.delete(oldest);
    }
    const ticket = randomBytes(24).toString("hex");
    wsTickets.set(ticket, now + WS_TICKET_TTL_MS);
    return ticket;
  };

  const consumeWsTicket = (ticket: string): boolean => {
    if (!ticket) return false;
    const now = Date.now();
    pruneWsTickets(now);
    const exp = wsTickets.get(ticket);
    if (exp === undefined || exp <= now) return false;
    wsTickets.delete(ticket);
    return true;
  };

  const isAuthorized = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization;
    const provided = auth?.startsWith("Bearer ")
      ? auth.slice(7).trim()
      : new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("token") ?? "";
    return matchesMasterToken(provided);
  };

  const isWsAuthorized = (req: IncomingMessage, url: URL): boolean => {
    const auth = req.headers.authorization;
    if (auth?.startsWith("Bearer ") && matchesMasterToken(auth.slice(7).trim())) return true;
    const ticketParam = url.searchParams.get("ticket");
    if (ticketParam && consumeWsTicket(ticketParam)) return true;
    const protoHeader = req.headers["sec-websocket-protocol"];
    if (typeof protoHeader === "string") {
      for (const part of protoHeader.split(",")) {
        const item = part.trim();
        if (item.startsWith("ticket.")) {
          if (consumeWsTicket(item.slice(7))) return true;
        } else if (item.startsWith("token.")) {
          if (matchesMasterToken(item.slice(6))) return true;
        }
      }
    }
    const tokenParam = url.searchParams.get("token");
    if (tokenParam && matchesMasterToken(tokenParam)) return true;
    return false;
  };

  return {
    accessToken: token,
    issueWsTicket,
    isAuthorized,
    isWsAuthorized,
  };
}
