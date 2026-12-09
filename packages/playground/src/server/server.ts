/**
 * Multi-chat HTTP + WebSocket playground server for Sprout V2.
 * Supports creating/switching/renaming/deleting independent chats, per-chat streaming turns,
 * authoritative V2 `@sprout/protocol` shared-state reduction (`applySharedOp`), declarative
 * `wake` triggers via zero-QuickJS `@sprout/compiler/extract`, Same-Source Semantic View
 * history projection (zero raw JSX fed back to LLMs), WS ticket + Origin validation,
 * coalesced async atomic persistence, and hardened static file hosting.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { extractSproutDeclaration } from "@sprout/compiler/extract";
import { selfCheckSprout } from "@sprout/core";
import { extractSemanticView, formatSemanticView } from "@sprout/core/ax";
import {
  applySharedOp,
  createInitialSnapshot,
  formatSharedStateForAgent,
  projectSnapshotForViewer,
  renderPlainTextFallback,
} from "@sprout/protocol";
import type { SharedOpRequest, SharedSnapshot } from "@sprout/protocol";
import {
  getPlaygroundHostManifest,
  getPlaygroundModulePolicy,
  getSelfCheckCatalogForDs,
} from "../shared/hostConfig";
import { extractSproutSegment, parseMessageSegments, replaceSproutSegment } from "../shared/parseMessage";
import { normalizeDesignSystem } from "./providers";
import type { DesignSystemId, ModelOption, ModelProvider, ProviderMessage, WakeTurnContext } from "./providers";

export const DEFAULT_CHAT_TITLE = "New chat";

const SAFE_SURFACE_ID_RE = /^m\d+-\d+$/;
const WS_TICKET_TTL_MS = 30_000;
const MAX_WS_TICKETS = 512;
const PERSIST_DEBOUNCE_MS = 80;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

export interface MessageTiming {
  firstReasoningMs?: number;
  firstTokenMs?: number;
  totalMs?: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  author?: string;
  content: string;
  reasoning?: string;
  timing?: MessageTiming;
  designSystem?: DesignSystemId;
  provider?: string;
  model?: string | null;
  streaming?: boolean;
  status?: "streaming" | "done" | "stopped" | "error";
  delivery?: "stream" | "oneshot";
  autoRepaired?: boolean;
  error?: string;
  actionContext?: { surfaceId: string; action: string; actor: string };
  createdAt: number;
}

export interface ChatThread {
  id: string;
  title: string;
  designSystem: DesignSystemId;
  /** Optional selected model option id for this chat (defaults to server default). */
  model?: string;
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
  /** Optional explicit allowlist of WebSocket `Origin` headers (loopback & same-host are always allowed). */
  allowedOrigins?: readonly string[];
  /**
   * When true (default), automatically runs `selfCheckSprout()` after live LLM turns containing a
   * ` ```sprout ` block and triggers up to 1 silent self-repair turn if rendering or schema checks fail.
   */
  autoRepair?: boolean;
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

function findSurfaceSource(chat: ChatThread, surfaceId: string): string | null {
  if (!SAFE_SURFACE_ID_RE.test(surfaceId)) return null;
  const dash = surfaceId.lastIndexOf("-");
  if (dash <= 0) return null;
  const msgId = surfaceId.slice(0, dash);
  const segIdx = Number(surfaceId.slice(dash + 1));
  if (!Number.isInteger(segIdx) || segIdx < 0) return null;
  const msg = chat.messages.find((m) => m.id === msgId && m.role === "assistant");
  if (!msg) return null;
  return extractSproutSegment(msg.content, segIdx);
}

/**
 * Projects conversation history for the LLM strictly using Same-Source Semantic Views:
 * raw ```sprout JSX blocks are NEVER fed back into LLM context. Stateful cards project
 * their live shared snapshot via `formatSemanticView(extractSemanticView(...))`; stateless
 * cards collapse to a 1-line compact summary marker.
 */
export function projectHistoryForAgent(
  chat: ChatThread,
  messages: readonly ChatMessage[] = chat.messages,
): ProviderMessage[] {
  return messages.map((msg) => {
    if (msg.role !== "assistant") {
      return { role: msg.role, content: msg.content };
    }
    const segments = parseMessageSegments(msg.content);
    if (!segments.some((s) => s.kind === "sprout")) {
      return { role: msg.role, content: msg.content };
    }
    const parts: string[] = [];
    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx]!;
      if (seg.kind === "text") {
        const trimmed = seg.content.trim();
        if (trimmed) parts.push(trimmed);
        continue;
      }
      const surfaceId = `${msg.id}-${idx}`;
      const extracted = extractSproutDeclaration(seg.content);
      if (extracted.ok && Object.keys(extracted.declaration.shared).length > 0) {
        const stored = Object.hasOwn(chat.cardSnapshots, surfaceId)
          ? chat.cardSnapshots[surfaceId]
          : undefined;
        const base = stored ?? createInitialSnapshot(extracted.declaration.shared);
        const agentView = projectSnapshotForViewer(extracted.declaration.shared, base, {
          viewerId: "agent",
          isAuthor: true,
          isAgent: true,
        });
        const sem = extractSemanticView(extracted.declaration, agentView, { id: surfaceId });
        parts.push(formatSemanticView(sem));
      } else {
        const ver =
          extracted.ok && extracted.declaration.catalogVersion
            ? extracted.declaration.catalogVersion
            : (msg.designSystem ?? chat.designSystem);
        parts.push(`[Interactive UI card ${surfaceId} (${ver})]`);
      }
    }
    return {
      role: msg.role,
      content: parts.join("\n\n").trim() || "[Interactive UI card]",
    };
  });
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
    ...SECURITY_HEADERS,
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

function createEmptySnapshotsMap(): Record<string, SharedSnapshot> {
  return Object.create(null) as Record<string, SharedSnapshot>;
}

function sanitizeCardSnapshots(raw: unknown): Record<string, SharedSnapshot> {
  const out = createEmptySnapshotsMap();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!SAFE_SURFACE_ID_RE.test(k)) continue;
    if (v && typeof v === "object" && (v as SharedSnapshot).protocolVersion === 2) {
      out[k] = v as SharedSnapshot;
    }
  }
  return out;
}

function isAllowedWsOrigin(req: IncomingMessage, allowedOrigins?: readonly string[]): boolean {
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

export function createPlaygroundServer(options: PlaygroundServerOptions): PlaygroundServer {
  const token = options.accessToken ?? randomBytes(24).toString("hex");
  const tokenBuf = Buffer.from(token);
  const chats = new Map<string, ChatThread>();
  const clients = new Set<WebSocket>();
  const alive = new WeakMap<WebSocket, boolean>();
  const activeAborts = new Map<string, AbortController>();
  const wsTickets = new Map<string, number>();
  const wsHeartbeatMs = options.wsHeartbeatMs ?? 20_000;
  let nextChatSeq = 1;
  let nextMsgSeq = 1;

  const availableModels = (): readonly ModelOption[] => {
    const listed = options.provider.listModels?.();
    if (listed && listed.length > 0) return listed;
    return [
      {
        id: options.provider.model ?? options.provider.name,
        label: options.provider.name === "scripted" ? "Scripted (mock)" : (options.provider.model ?? options.provider.name),
        provider: options.provider.name,
        model: options.provider.model,
        ...(options.provider.name === "scripted" ? { mock: true } : {}),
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
    const found = models.find((m) => m.id === requested || (m.model !== null && m.model === requested));
    if (!found) return null;
    return { id: found.id, provider: found.provider, model: found.model };
  };

  const createEmptyChat = (opts: { title?: string; designSystem?: DesignSystemId; model?: string } = {}): ChatThread => {
    const now = Date.now();
    const chat: ChatThread = {
      id: `c${nextChatSeq++}`,
      title: opts.title?.trim() || DEFAULT_CHAT_TITLE,
      designSystem: opts.designSystem ?? "pika",
      ...(opts.model ? { model: opts.model } : {}),
      messages: [],
      cardSnapshots: createEmptySnapshotsMap(),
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
          const restoredModel =
            typeof c.model === "string" && c.model.trim() && resolveRequestedModel(c.model.trim())
              ? resolveRequestedModel(c.model.trim())!.id
              : undefined;
          chats.set(c.id, {
            id: c.id,
            title: typeof c.title === "string" && c.title.trim() ? c.title : DEFAULT_CHAT_TITLE,
            designSystem: normalizeDesignSystem(c.designSystem),
            ...(restoredModel ? { model: restoredModel } : {}),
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

  // Coalesced async atomic persistence (P0-19): unique temp file per write, zero event-loop blocking.
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let persistChain: Promise<void> = Promise.resolve();
  let persistSeq = 0;
  let persistDirty = false;

  const flushPersist = (): Promise<void> => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (!storeFile || !dataRoot || !persistDirty) return persistChain;
    persistDirty = false;
    const payload = JSON.stringify({ chats: sortedChats(), nextChatSeq, nextMsgSeq });
    const tmp = `${storeFile}.${process.pid}.${++persistSeq}.tmp`;
    persistChain = persistChain
      .then(async () => {
        await mkdir(dataRoot, { recursive: true });
        await writeFile(tmp, payload, "utf8");
        await rename(tmp, storeFile);
      })
      .catch(async (err) => {
        await unlink(tmp).catch(() => {});
        console.error("[sprout/playground] persist failed:", err instanceof Error ? err.message : String(err));
      });
    return persistChain;
  };

  const persist = () => {
    if (!storeFile || !dataRoot) return;
    persistDirty = true;
    if (persistTimer !== null) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void flushPersist();
    }, PERSIST_DEBOUNCE_MS);
    persistTimer.unref?.();
  };

  if (storeFile && !existsSync(storeFile)) persist();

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

  const broadcast = (event: Record<string, unknown>) => {
    const raw = JSON.stringify(event);
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(raw);
    }
  };

  const autoRepairEnabled = options.autoRepair !== false;

  async function runSelfCheckAndRepair(
    chat: ChatThread,
    msg: ChatMessage,
    opts: {
      designSystem: DesignSystemId;
      requestedModelId: string;
      historyBeforeMsg: ProviderMessage[];
      snapshotsCopy: Record<string, SharedSnapshot>;
      signal: AbortSignal;
      includeSourceInPrompt: boolean;
      broadcastUpdates?: boolean;
      draftTarget?: { content: string; reasoning?: string };
    },
  ): Promise<boolean> {
    if (opts.signal.aborted || !chats.has(chat.id)) return false;
    if (msg.provider === "scripted") return false;
    const target = opts.draftTarget ?? msg;
    const shouldBroadcast = opts.broadcastUpdates !== false;
    const segments = parseMessageSegments(target.content);
    let targetIdx = -1;
    for (let i = segments.length - 1; i >= 0; i--) {
      if (segments[i]!.kind === "sprout") {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx === -1) return false;
    const brokenSource = segments[targetIdx]!.content;
    const { catalog, catalogVersion } = getSelfCheckCatalogForDs(opts.designSystem);
    const modulePolicy = getPlaygroundModulePolicy(opts.designSystem);
    const manifest = getPlaygroundHostManifest(opts.designSystem);

    let initialCheck;
    try {
      initialCheck = await selfCheckSprout({
        source: brokenSource,
        catalog,
        catalogVersion,
        modulePolicy,
        manifest,
        probeInteractions: true,
        resubmitHint: "Output ONLY one complete, fixed ```sprout ... ``` code block with zero surrounding prose.",
      });
    } catch {
      return false;
    }

    if (initialCheck.rendered && !initialCheck.needsAction && initialCheck.interaction.errors.length === 0) {
      return false;
    }

    const diagNotice = `\n[Auto-check] Detected card issue (${initialCheck.diagnostics[0]?.code ?? "RENDER_ERROR"}) — repairing automatically…\n`;
    const rOffset = target.reasoning?.length ?? 0;
    target.reasoning = (target.reasoning ?? "") + diagNotice;
    if (shouldBroadcast) {
      broadcast({ type: "reasoning", chatId: chat.id, id: msg.id, offset: rOffset, delta: diagNotice });
    }

    const repairInstruction = [
      "Your Sprout card failed pre-render self-check. Fix every issue below and output ONLY one complete corrected ```sprout ... ``` code block (no explanation outside the fence).",
      "",
      initialCheck.diagnosticText ||
        initialCheck.diagnostics.map((d) => `- [${d.code}] ${d.message}`).join("\n"),
      ...(opts.includeSourceInPrompt
        ? ["", "Broken card source to fix:", "```sprout", brokenSource, "```"]
        : []),
    ].join("\n");

    let repairBuffer = "";
    try {
      await options.provider.runTurn({
        chatId: chat.id,
        messages: [...opts.historyBeforeMsg, { role: "user", content: repairInstruction }],
        cardSnapshots: opts.snapshotsCopy,
        designSystem: opts.designSystem,
        requestedModel: opts.requestedModelId,
        signal: opts.signal,
        onReasoning: (delta) => {
          if (!delta || !chats.has(chat.id)) return;
          const off = target.reasoning?.length ?? 0;
          target.reasoning = (target.reasoning ?? "") + delta;
          if (shouldBroadcast) {
            broadcast({ type: "reasoning", chatId: chat.id, id: msg.id, offset: off, delta });
          }
        },
        onChunk: (chunk) => {
          repairBuffer += chunk;
        },
      });
    } catch {
      return false;
    }

    if (opts.signal.aborted || !chats.has(chat.id) || !repairBuffer.trim()) return false;

    const repairedSeg = parseMessageSegments(repairBuffer).find((s) => s.kind === "sprout" && s.content.trim().length > 0);
    const candidateSource = repairedSeg?.content?.trim();
    if (!candidateSource || candidateSource === brokenSource.trim()) return false;

    let repairedCheck;
    try {
      repairedCheck = await selfCheckSprout({
        source: candidateSource,
        catalog,
        catalogVersion,
        modulePolicy,
        manifest,
        probeInteractions: true,
      });
    } catch {
      return false;
    }

    const improved =
      (repairedCheck.rendered && !initialCheck.rendered) ||
      (repairedCheck.ok && !initialCheck.ok) ||
      (repairedCheck.rendered && repairedCheck.diagnostics.length < initialCheck.diagnostics.length);

    if (!improved) return false;

    target.content = replaceSproutSegment(target.content, targetIdx, candidateSource);
    msg.autoRepaired = true;
    const doneNote = repairedCheck.ok
      ? "[Auto-check] Card repaired and verified.\n"
      : `[Auto-check] Card repaired (${repairedCheck.diagnostics.length} non-blocking notice${repairedCheck.diagnostics.length === 1 ? "" : "s"}).\n`;
    const dOff = target.reasoning?.length ?? 0;
    target.reasoning = (target.reasoning ?? "") + doneNote;
    if (shouldBroadcast) {
      broadcast({ type: "reasoning", chatId: chat.id, id: msg.id, offset: dOff, delta: doneNote });
      broadcast({ type: "message", chatId: chat.id, message: msg });
    }
    return true;
  }

  const startAssistantTurn = (
    chat: ChatThread,
    opts: {
      wake?: WakeTurnContext;
      delivery?: "stream" | "oneshot";
      designSystem?: DesignSystemId;
      model?: string;
    } = {},
  ): ChatMessage => {
    activeAborts.get(chat.id)?.abort();
    const ac = new AbortController();
    activeAborts.set(chat.id, ac);
    const delivery = opts.delivery === "oneshot" ? "oneshot" : "stream";
    const designSystem = opts.designSystem ?? chat.designSystem;
    const requestedModel = opts.model ?? chat.model ?? null;
    const initialModel = resolveRequestedModel(requestedModel) ?? {
      id: options.provider.model ?? options.provider.name,
      provider: options.provider.name,
      model: options.provider.model,
    };
    const now = Date.now();
    const msg: ChatMessage = {
      id: `m${nextMsgSeq++}`,
      role: "assistant",
      content: "",
      designSystem,
      provider: initialModel.provider,
      model: initialModel.model,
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
    // P0-18: Project history strictly via Same-Source Semantic View (ZERO raw JSX sent back to LLM).
    const historySnapshot = projectHistoryForAgent(chat, chat.messages.slice(0, -1));
    const snapshotsCopy: Record<string, SharedSnapshot> = Object.assign(
      createEmptySnapshotsMap(),
      chat.cardSnapshots,
    );
    const turnStartMs = Date.now();
    // In `oneshot` mode, buffer tokens privately off `msg` until terminal completion so neither
    // WebSocket frames nor `/api/state` fallback polls can leak partial chunks before `done`.
    const draftTarget: { content: string; reasoning?: string } =
      delivery === "oneshot" ? { content: "" } : msg;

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
              broadcast({ type: "message", chatId: chat.id, message: msg });
              persist();
            }
          },
          onReasoning: (delta) => {
            if (!delta || !chats.has(chat.id)) return;
            if (!msg.timing) msg.timing = {};
            if (msg.timing.firstReasoningMs === undefined) {
              msg.timing.firstReasoningMs = Date.now() - turnStartMs;
            }
            const offset = draftTarget.reasoning?.length ?? 0;
            draftTarget.reasoning = (draftTarget.reasoning ?? "") + delta;
            if (delivery === "stream") {
              broadcast({ type: "reasoning", chatId: chat.id, id: msg.id, offset, delta });
            }
          },
          onChunk: (chunk) => {
            if (!chats.has(chat.id)) return;
            if (!msg.timing) msg.timing = {};
            if (msg.timing.firstTokenMs === undefined) {
              msg.timing.firstTokenMs = Date.now() - turnStartMs;
            }
            const offset = draftTarget.content.length;
            draftTarget.content += chunk;
            if (delivery === "stream") {
              broadcast({ type: "chunk", chatId: chat.id, id: msg.id, offset, delta: chunk });
            }
          },
        });
        if (autoRepairEnabled && !ac.signal.aborted && chats.has(chat.id)) {
          await runSelfCheckAndRepair(chat, msg, {
            designSystem,
            requestedModelId: initialModel.id,
            historyBeforeMsg: historySnapshot,
            snapshotsCopy,
            signal: ac.signal,
            includeSourceInPrompt: false,
            broadcastUpdates: delivery === "stream",
            draftTarget,
          });
        }
        if (delivery === "oneshot" && !ac.signal.aborted && chats.has(chat.id)) {
          msg.content = draftTarget.content;
          if (draftTarget.reasoning) {
            msg.reasoning = draftTarget.reasoning;
          }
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
            if (delivery === "stream" && chats.has(chat.id)) {
              broadcast({ type: "chunk", chatId: chat.id, id: msg.id, offset: 0, delta: msg.content });
            }
          }
        }
      } finally {
        msg.streaming = false;
        msg.timing = { ...(msg.timing ?? {}), totalMs: Date.now() - turnStartMs };
        chat.updatedAt = Date.now();
        if (chats.has(chat.id)) {
          broadcast({
            type: "done",
            chatId: chat.id,
            id: msg.id,
            status: msg.status,
            error: msg.error,
            content: msg.content,
            reasoning: msg.reasoning,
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
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/api/health") {
      return json(res, 200, { ok: true, provider: options.provider.name, model: options.provider.model });
    }

    if (url.pathname.startsWith("/api/")) {
      if (!isAuthorized(req)) return json(res, 401, { error: "Unauthorized" });

      if (req.method === "POST" && url.pathname === "/api/ws-ticket") {
        return json(res, 200, { ticket: issueWsTicket(), expiresInMs: WS_TICKET_TTL_MS });
      }

      if (req.method === "GET" && url.pathname === "/api/state") {
        return json(res, 200, {
          chats: sortedChats(),
          provider: options.provider.name,
          model: options.provider.model,
          models: availableModels(),
        });
      }

      if (req.method === "POST" && url.pathname === "/api/chats") {
        try {
          const raw = await readBody(req);
          const body = raw.trim()
            ? (JSON.parse(raw) as { title?: string; designSystem?: unknown; model?: unknown })
            : {};
          const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 60) : DEFAULT_CHAT_TITLE;
          const designSystem = normalizeDesignSystem(body.designSystem);
          let selectedModel: string | undefined;
          if (typeof body.model === "string" && body.model.trim()) {
            const resolved = resolveRequestedModel(body.model.trim());
            if (!resolved) return json(res, 400, { error: "Unsupported model" });
            selectedModel = resolved.id;
          }
          const chat = createEmptyChat({ title, designSystem, model: selectedModel });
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
            const body = JSON.parse(await readBody(req)) as { title?: string; designSystem?: unknown; model?: unknown };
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
                if (!resolved) return json(res, 400, { error: "Unsupported model" });
                chat.model = resolved.id;
              } else {
                return json(res, 400, { error: "Unsupported model" });
              }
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
          options.provider.releaseChat?.(chatId);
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
            model?: unknown;
          };
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) return json(res, 400, { error: "Missing text" });
          let selectedModel = chat.model;
          if (typeof body.model === "string" && body.model.trim()) {
            const resolved = resolveRequestedModel(body.model.trim());
            if (!resolved) return json(res, 400, { error: "Unsupported model" });
            selectedModel = resolved.id;
            chat.model = resolved.id;
          }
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
          const assistantMsg = startAssistantTurn(chat, { delivery: body.delivery, designSystem, model: selectedModel });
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

      const chatRepairMatch = /^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/repair$/.exec(url.pathname);
      if (req.method === "POST" && chatRepairMatch) {
        const chatId = decodeURIComponent(chatRepairMatch[1]!);
        const msgId = decodeURIComponent(chatRepairMatch[2]!);
        const chat = chats.get(chatId);
        if (!chat) return json(res, 404, { error: "Chat not found" });
        if (activeAborts.has(chat.id)) return json(res, 409, { error: "Chat is currently generating" });
        const msgIndex = chat.messages.findIndex((m) => m.id === msgId && m.role === "assistant");
        if (msgIndex === -1) return json(res, 404, { error: "Assistant message not found" });
        const targetMsg = chat.messages[msgIndex]!;
        if (targetMsg.provider === "scripted" || options.provider.name === "scripted") {
          return json(res, 400, { error: "Auto-repair requires a live LLM provider" });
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
        targetMsg.status = "streaming";
        targetMsg.error = undefined;
        broadcast({ type: "message", chatId: chat.id, message: targetMsg });

        const historyBeforeMsg = projectHistoryForAgent(chat, chat.messages.slice(0, msgIndex));
        const snapshotsCopy: Record<string, SharedSnapshot> = Object.assign(
          createEmptySnapshotsMap(),
          chat.cardSnapshots,
        );

        void (async () => {
          try {
            const repaired = await runSelfCheckAndRepair(chat, targetMsg, {
              designSystem,
              requestedModelId: resolved.id,
              historyBeforeMsg,
              snapshotsCopy,
              signal: ac.signal,
              includeSourceInPrompt: true,
            });
            targetMsg.status = ac.signal.aborted
              ? "stopped"
              : !repaired && prevStatus === "stopped"
                ? "stopped"
                : "done";
          } catch (err) {
            targetMsg.status = ac.signal.aborted ? "stopped" : "error";
            targetMsg.error = err instanceof Error ? err.message : String(err);
          } finally {
            targetMsg.streaming = false;
            chat.updatedAt = Date.now();
            if (chats.has(chat.id)) {
              broadcast({
                type: "done",
                chatId: chat.id,
                id: targetMsg.id,
                status: targetMsg.status,
                error: targetMsg.error,
                content: targetMsg.content,
                reasoning: targetMsg.reasoning,
                timing: targetMsg.timing,
                autoRepaired: targetMsg.autoRepaired,
              });
              persist();
            }
            if (activeAborts.get(chat.id) === ac) activeAborts.delete(chat.id);
          }
        })();

        return json(res, 202, { ok: true, message: targetMsg });
      }

      const chatSurfaceOpMatch = /^\/api\/chats\/([^/]+)\/surfaces\/([^/]+)\/op$/.exec(url.pathname);
      if (req.method === "POST" && chatSurfaceOpMatch) {
        let chatId: string;
        let surfaceId: string;
        try {
          chatId = decodeURIComponent(chatSurfaceOpMatch[1]!);
          surfaceId = decodeURIComponent(chatSurfaceOpMatch[2]!);
        } catch {
          return json(res, 400, { error: "Malformed path parameter" });
        }
        // P0-14: strictly validate surfaceId format (rejects __proto__, constructor, traversal, etc.).
        if (!SAFE_SURFACE_ID_RE.test(surfaceId)) {
          return json(res, 400, { error: "Invalid surfaceId" });
        }
        const chat = chats.get(chatId);
        if (!chat) return json(res, 404, { error: "Chat not found" });
        try {
          const body = JSON.parse(await readBody(req)) as {
            op?: SharedOpRequest;
            actor?: { actorId?: string; isAuthor?: boolean; isChannelMember?: boolean; isAgent?: boolean; name?: string };
            designSystem?: unknown;
          };
          if (!body.op || typeof body.op !== "object") {
            return json(res, 400, { error: "Missing op" });
          }
          // P0-14: NEVER fall back to client-supplied `body.source`; authoritative source comes
          // strictly from the persisted assistant message in `chat.messages`.
          const source = findSurfaceSource(chat, surfaceId);
          if (!source) return json(res, 404, { error: "Surface source not found" });

          const extracted = extractSproutDeclaration(source);
          if (!extracted.ok) {
            return json(res, 400, { ok: false, code: "invalid_op", message: extracted.diagnostics[0]?.message ?? "Invalid schema" });
          }
          const { shared, wake } = extracted.declaration;
          const existing = Object.hasOwn(chat.cardSnapshots, surfaceId)
            ? chat.cardSnapshots[surfaceId]
            : undefined;
          const current = existing ?? createInitialSnapshot(shared);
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

    // Optional static file serving for built dist/web (P0-15: strict relative() containment + security headers)
    if (staticRoot) {
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch {
        res.writeHead(400, SECURITY_HEADERS).end("Bad Request");
        return;
      }
      if (decodedPath.includes("\0")) {
        res.writeHead(400, SECURITY_HEADERS).end("Bad Request");
        return;
      }
      const rel = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
      const candidate = resolve(staticRoot, rel);
      const relToRoot = relative(staticRoot, candidate);
      const inside = relToRoot !== "" && !relToRoot.startsWith("..") && !isAbsolute(relToRoot);
      if (!inside) {
        res.writeHead(403, SECURITY_HEADERS).end("Forbidden");
        return;
      }
      const target =
        existsSync(candidate) && statSync(candidate).isFile()
          ? candidate
          : join(staticRoot, "index.html");
      if (existsSync(target)) {
        const data = readFileSync(target);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "Content-Type": MIME[extname(target)] ?? "application/octet-stream",
          "Content-Length": data.length,
        });
        res.end(data);
        return;
      }
    }

    res.writeHead(404, SECURITY_HEADERS).end("Not found");
  });

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has("sprout.v1") ? "sprout.v1" : false),
  });
  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/api/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!isAllowedWsOrigin(req, options.allowedOrigins)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!isWsAuthorized(req, url)) {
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
            models: availableModels(),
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
    async close() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      for (const ac of activeAborts.values()) ac.abort();
      activeAborts.clear();
      for (const ws of clients) ws.close();
      await options.provider.close?.().catch(() => {});
      await flushPersist();
      await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
    },
  };
}

export const createDemoServer = createPlaygroundServer;
