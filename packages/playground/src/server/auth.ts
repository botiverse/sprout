/**
 * Bearer/cookie/query token validation, HttpOnly SameSite=Lax session cookies,
 * single-use WebSocket tickets, Origin/CSRF policy, HTTP JSON responses, and
 * bounded request body reading.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export const WS_TICKET_TTL_MS = 30_000;
const MAX_WS_TICKETS = 512;
export const SESSION_COOKIE_NAME = "sprout_playground_session";
export const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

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

export function jsonResponse(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Extract a raw access token from either a bare token string or a pasted
 * Playground access link (`https://.../#token=...`, `#/dev&token=...`, `?token=...`).
 */
export function extractAccessTokenInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const tokenParamMatch = /(?:^|[#?&])token=([^&#\s]+)/.exec(trimmed);
  if (tokenParamMatch?.[1]) {
    try {
      return decodeURIComponent(tokenParamMatch[1]).trim();
    } catch {
      return tokenParamMatch[1].trim();
    }
  }
  return trimmed;
}

function isAllowedOriginString(
  originValue: string,
  reqHost: string | undefined,
  allowedOrigins?: readonly string[],
): boolean {
  if (allowedOrigins && allowedOrigins.includes(originValue)) return true;
  try {
    const parsed = new URL(originValue);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return true;
    }
    const normalizedReqHost = reqHost?.toLowerCase();
    if (normalizedReqHost && parsed.host.toLowerCase() === normalizedReqHost) return true;
    return false;
  } catch {
    return false;
  }
}

export function isAllowedWsOrigin(
  req: IncomingMessage,
  allowedOrigins?: readonly string[],
): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser clients (CLI, tests, Node ws) omit Origin.
  return isAllowedOriginString(origin, req.headers.host, allowedOrigins);
}

export function isAllowedRequestOrigin(
  req: IncomingMessage,
  allowedOrigins?: readonly string[],
): boolean {
  const fetchSite = req.headers["sec-fetch-site"];
  if (typeof fetchSite === "string" && fetchSite.toLowerCase() === "cross-site") {
    return false;
  }
  if (req.headers.origin) {
    return isAllowedOriginString(req.headers.origin, req.headers.host, allowedOrigins);
  }
  const referer = req.headers.referer;
  if (typeof referer === "string" && referer) {
    try {
      const refOrigin = new URL(referer).origin;
      return isAllowedOriginString(refOrigin, req.headers.host, allowedOrigins);
    } catch {
      return false;
    }
  }
  return true;
}

function readCookieValue(req: IncomingMessage, name: string): string {
  const header = req.headers.cookie;
  if (typeof header !== "string" || !header) return "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return "";
}

function isSecureRequest(req: IncomingMessage): boolean {
  const forwardedProto = req.headers["x-forwarded-proto"];
  if (typeof forwardedProto === "string") {
    const first = forwardedProto.split(",")[0]?.trim().toLowerCase();
    if (first === "https") return true;
  }
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

export interface PlaygroundAuth {
  readonly accessToken: string;
  readonly matchesMasterToken: (provided: string) => boolean;
  readonly issueWsTicket: () => string;
  readonly isAuthorized: (req: IncomingMessage) => boolean;
  readonly isWsAuthorized: (req: IncomingMessage, url: URL) => boolean;
  readonly buildSetSessionCookieHeader: (req: IncomingMessage) => string;
  readonly buildClearSessionCookieHeader: (req: IncomingMessage) => string;
}

export function createPlaygroundAuth(
  accessToken?: string,
  allowedOrigins?: readonly string[],
): PlaygroundAuth {
  const token = accessToken ?? randomBytes(24).toString("hex");
  const tokenBuf = Buffer.from(token);
  const sessionCookieValue = createHmac("sha256", token)
    .update("sprout-playground-session-v1")
    .digest("hex");
  const sessionCookieBuf = Buffer.from(sessionCookieValue);
  const wsTickets = new Map<string, number>();

  const matchesMasterToken = (provided: string): boolean => {
    if (!provided) return false;
    const buf = Buffer.from(provided);
    return buf.length === tokenBuf.length && timingSafeEqual(buf, tokenBuf);
  };

  const matchesSessionCookie = (provided: string): boolean => {
    if (!provided) return false;
    const buf = Buffer.from(provided);
    return buf.length === sessionCookieBuf.length && timingSafeEqual(buf, sessionCookieBuf);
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
    if (auth?.startsWith("Bearer ")) {
      return matchesMasterToken(auth.slice(7).trim());
    }
    const queryToken = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("token") ?? "";
    if (queryToken) {
      return matchesMasterToken(queryToken);
    }
    const cookieVal = readCookieValue(req, SESSION_COOKIE_NAME);
    if (!matchesSessionCookie(cookieVal)) return false;
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "GET" || method === "HEAD") return true;
    return isAllowedRequestOrigin(req, allowedOrigins);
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
    const cookieVal = readCookieValue(req, SESSION_COOKIE_NAME);
    if (matchesSessionCookie(cookieVal)) return true;
    return false;
  };

  const buildSetSessionCookieHeader = (req: IncomingMessage): string => {
    const secure = isSecureRequest(req) ? "; Secure" : "";
    return `${SESSION_COOKIE_NAME}=${sessionCookieValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}${secure}`;
  };

  const buildClearSessionCookieHeader = (req: IncomingMessage): string => {
    const secure = isSecureRequest(req) ? "; Secure" : "";
    return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
  };

  return {
    accessToken: token,
    matchesMasterToken,
    issueWsTicket,
    isAuthorized,
    isWsAuthorized,
    buildSetSessionCookieHeader,
    buildClearSessionCookieHeader,
  };
}
