/**
 * Multi-chat persistence store (debounced atomic writes + legacy migration),
 * surface lookup, and Same-Source Semantic View history projection.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { extractSproutDeclaration } from "@sprout-build/compiler/extract";
import { extractSemanticView, formatSemanticView } from "@sprout-build/core/ax";
import { createInitialSnapshot, projectSnapshotForViewer } from "@sprout-build/protocol";
import type { SharedSnapshot } from "@sprout-build/protocol";
import { CHAT_ROLE, DESIGN_SYSTEM_ID, MESSAGE_STATUS } from "../shared/constants";
import { extractSproutSegment, parseMessageSegments } from "../shared/parseMessage";
import { normalizeDesignSystem } from "./providers";
import type { DesignSystemId, ProviderMessage } from "./providers";
import { DEFAULT_CHAT_TITLE, SAFE_SURFACE_ID_RE } from "./types";
import type { ChatMessage, ChatThread } from "./types";

const PERSIST_DEBOUNCE_MS = 80;

export function deriveChatTitle(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return DEFAULT_CHAT_TITLE;
  const chars = [...clean];
  return chars.length > 36 ? `${chars.slice(0, 36).join("")}…` : clean;
}

export function findSurfaceSource(chat: ChatThread, surfaceId: string): string | null {
  if (!SAFE_SURFACE_ID_RE.test(surfaceId)) return null;
  const dash = surfaceId.lastIndexOf("-");
  if (dash <= 0) return null;
  const msgId = surfaceId.slice(0, dash);
  const segIdx = Number(surfaceId.slice(dash + 1));
  if (!Number.isInteger(segIdx) || segIdx < 0) return null;
  const msg = chat.messages.find((m) => m.id === msgId && m.role === CHAT_ROLE.ASSISTANT);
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
    if (msg.role !== CHAT_ROLE.ASSISTANT) {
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
        const ds = msg.designSystem ?? chat.designSystem;
        parts.push(`[Interactive UI card ${surfaceId} (${ds})]`);
      }
    }
    return {
      role: msg.role,
      content: parts.join("\n\n").trim() || "[Interactive UI card]",
    };
  });
}

export function createEmptySnapshotsMap(): Record<string, SharedSnapshot> {
  return Object.create(null) as Record<string, SharedSnapshot>;
}

function sanitizeMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((m: ChatMessage) => {
    const rest = { ...m };
    delete rest.streamSeq;
    return {
      ...rest,
      streaming: false,
      status: m.status === MESSAGE_STATUS.STREAMING ? MESSAGE_STATUS.DONE : m.status,
    };
  });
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

export interface ChatStore {
  readonly chats: Map<string, ChatThread>;
  readonly nextMessageId: () => string;
  readonly createEmptyChat: (opts?: {
    title?: string;
    designSystem?: DesignSystemId;
    model?: string;
  }) => ChatThread;
  readonly sortedChats: () => ChatThread[];
  readonly persist: () => void;
  readonly flushPersist: () => Promise<void>;
}

export function createChatStore(options: {
  dataDir?: string;
  resolveRequestedModel: (
    requested?: string | null,
  ) => { id: string; provider: string; model: string | null } | null;
}): ChatStore {
  const chats = new Map<string, ChatThread>();
  let nextChatSeq = 1;
  let nextMsgSeq = 1;

  const createEmptyChat = (
    opts: { title?: string; designSystem?: DesignSystemId; model?: string } = {},
  ): ChatThread => {
    const now = Date.now();
    const chat: ChatThread = {
      id: `c${nextChatSeq++}`,
      title: opts.title?.trim() || DEFAULT_CHAT_TITLE,
      designSystem: opts.designSystem ?? DESIGN_SYSTEM_ID.PIKA,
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
            typeof c.model === "string" &&
            c.model.trim() &&
            options.resolveRequestedModel(c.model.trim())
              ? options.resolveRequestedModel(c.model.trim())!.id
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
      if (typeof saved.nextChatSeq === "number" && saved.nextChatSeq > nextChatSeq) {
        nextChatSeq = saved.nextChatSeq;
      }
      if (typeof saved.nextMsgSeq === "number" && saved.nextMsgSeq > nextMsgSeq) {
        nextMsgSeq = saved.nextMsgSeq;
      }
    } catch {
      // Ignore corrupt snapshot and start fresh.
    }
  } else if (legacyFile && existsSync(legacyFile)) {
    try {
      const saved = JSON.parse(readFileSync(legacyFile, "utf8")) as {
        messages?: ChatMessage[];
        cardSnapshots?: Record<string, SharedSnapshot>;
        nextId?: number;
      };
      const migrated = sanitizeMessages(saved.messages);
      const firstUser = migrated.find((m) => m.role === CHAT_ROLE.USER);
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
      if (typeof saved.nextId === "number" && saved.nextId > nextMsgSeq) {
        nextMsgSeq = saved.nextId;
      }
    } catch {
      // Ignore corrupt legacy file.
    }
  }

  if (chats.size === 0) {
    createEmptyChat();
  }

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
        console.error(
          "[sprout/playground] persist failed:",
          err instanceof Error ? err.message : String(err),
        );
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

  return {
    chats,
    nextMessageId: () => `m${nextMsgSeq++}`,
    createEmptyChat,
    sortedChats,
    persist,
    flushPersist,
  };
}
