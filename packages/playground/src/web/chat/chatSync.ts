/**
 * Pure multi-chat synchronization and bottom-stick scroll helpers for @sprout/playground (Sprout V2).
 */
import type { SharedSnapshot } from "@sprout/protocol";

export type ChatDesignSystemId = "raft-ui" | "pika" | "open";

export interface ModelOption {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly model: string | null;
  readonly mock?: boolean;
}

export interface ModelBadgeInfo {
  readonly label: string;
  readonly detail: string;
  readonly isMock: boolean;
}

/**
 * Formats a concise human-readable model badge for chat headers, message author lines,
 * and card inspection panels so users can distinguish live LLM output from scripted mocks.
 */
export function formatModelBadge(provider?: string | null, model?: string | null): ModelBadgeInfo | null {
  const cleanProvider = typeof provider === "string" ? provider.trim() : "";
  const cleanModel = typeof model === "string" ? model.trim() : "";
  if (cleanModel) {
    return {
      label: cleanModel,
      detail: cleanProvider ? `${cleanProvider} · ${cleanModel}` : cleanModel,
      isMock: false,
    };
  }
  if (cleanProvider === "scripted") {
    return {
      label: "scripted (mock)",
      detail: "scripted · canned demo responses (no LLM)",
      isMock: true,
    };
  }
  if (cleanProvider) {
    return {
      label: cleanProvider,
      detail: cleanProvider,
      isMock: false,
    };
  }
  return null;
}

export interface WireMessageTiming {
  firstReasoningMs?: number;
  firstTokenMs?: number;
  totalMs?: number;
}

export interface WireMessage {
  id: string;
  role: "user" | "assistant";
  author?: string;
  content: string;
  reasoning?: string;
  timing?: WireMessageTiming;
  designSystem?: ChatDesignSystemId;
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

export interface WireChat {
  id: string;
  title: string;
  designSystem: ChatDesignSystemId;
  model?: string;
  messages: WireMessage[];
  cardSnapshots: Record<string, SharedSnapshot>;
  createdAt: number;
  updatedAt: number;
}

export interface ServerSnapshot {
  chats: WireChat[];
  provider: string;
  model: string | null;
  models?: readonly ModelOption[];
}

function isTerminal(msg: WireMessage): boolean {
  return msg.streaming === false && msg.status !== "streaming";
}

function sameMessage(a: WireMessage, b: WireMessage): boolean {
  return (
    a.id === b.id &&
    a.role === b.role &&
    a.content === b.content &&
    a.reasoning === b.reasoning &&
    a.timing?.firstTokenMs === b.timing?.firstTokenMs &&
    a.timing?.firstReasoningMs === b.timing?.firstReasoningMs &&
    a.timing?.totalMs === b.timing?.totalMs &&
    Boolean(a.streaming) === Boolean(b.streaming) &&
    Boolean(a.autoRepaired) === Boolean(b.autoRepaired) &&
    a.status === b.status &&
    a.error === b.error &&
    a.designSystem === b.designSystem &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.author === b.author
  );
}

/** Merge a single incoming message without regressing streamed content or terminal status. */
export function upsertMessage(prev: readonly WireMessage[], incoming: WireMessage): WireMessage[] {
  const idx = prev.findIndex((m) => m.id === incoming.id);
  if (idx === -1) return [...prev, incoming];
  const held = prev[idx]!;
  if (sameMessage(held, incoming)) return prev as WireMessage[];

  const incomingTerminal = isTerminal(incoming);
  const heldTerminal = isTerminal(held);
  const isRepairTransition = Boolean(incoming.autoRepaired) || (heldTerminal && !incomingTerminal && incoming.streaming === true);
  const nextContent =
    (incomingTerminal && incoming.content.length > 0) || isRepairTransition
      ? incoming.content
      : incoming.content.length >= held.content.length
        ? incoming.content
        : held.content;
  const merged: WireMessage = {
    ...held,
    ...incoming,
    content: nextContent,
    streaming: isRepairTransition ? incoming.streaming : heldTerminal && !incomingTerminal ? false : incoming.streaming,
    status: isRepairTransition ? incoming.status : heldTerminal && !incomingTerminal ? held.status : incoming.status,
    error: incoming.error ?? held.error,
  };
  if (sameMessage(held, merged)) return prev as WireMessage[];
  const out = [...prev];
  out[idx] = merged;
  return out;
}

/** Apply a streaming text delta using an optional char offset to prevent duplicate overlap. */
export function applyChunk(
  prev: readonly WireMessage[],
  id: string,
  delta: string,
  offset?: number,
): WireMessage[] {
  if (!delta) return prev as WireMessage[];
  const idx = prev.findIndex((m) => m.id === id);
  if (idx === -1) return prev as WireMessage[];
  const held = prev[idx]!;
  let addition = delta;
  if (typeof offset === "number") {
    if (offset > held.content.length) return prev as WireMessage[];
    const overlap = held.content.length - offset;
    if (overlap > 0) {
      addition = delta.slice(overlap);
      if (!addition) return prev as WireMessage[];
    }
  }
  const out = [...prev];
  out[idx] = { ...held, content: held.content + addition };
  return out;
}

/** Apply a streaming reasoning delta using an optional char offset to prevent duplicate overlap. */
export function applyReasoning(
  prev: readonly WireMessage[],
  id: string,
  delta: string,
  offset?: number,
): WireMessage[] {
  if (!delta) return prev as WireMessage[];
  const idx = prev.findIndex((m) => m.id === id);
  if (idx === -1) return prev as WireMessage[];
  const held = prev[idx]!;
  const current = held.reasoning ?? "";
  let addition = delta;
  if (typeof offset === "number") {
    if (offset > current.length) return prev as WireMessage[];
    const overlap = current.length - offset;
    if (overlap > 0) {
      addition = delta.slice(overlap);
      if (!addition) return prev as WireMessage[];
    }
  }
  const out = [...prev];
  out[idx] = { ...held, reasoning: current + addition };
  return out;
}

/** Apply terminal completion event, healing any missed chunks from the authoritative final content. */
export function applyDone(
  prev: readonly WireMessage[],
  id: string,
  status: WireMessage["status"],
  error?: string,
  content?: string,
  reasoning?: string,
  timing?: WireMessageTiming,
  autoRepaired?: boolean,
): WireMessage[] {
  const idx = prev.findIndex((m) => m.id === id);
  if (idx === -1) return prev as WireMessage[];
  const held = prev[idx]!;
  const next: WireMessage = {
    ...held,
    streaming: false,
    status: status ?? "done",
    error,
    content: typeof content === "string" && content.length > 0 ? content : held.content,
    ...(typeof reasoning === "string" && reasoning.length >= (held.reasoning?.length ?? 0)
      ? { reasoning }
      : {}),
    ...(timing ? { timing } : {}),
    ...(autoRepaired !== undefined ? { autoRepaired } : {}),
  };
  if (sameMessage(held, next)) return prev as WireMessage[];
  const out = [...prev];
  out[idx] = next;
  return out;
}

/**
 * Reconcile a full message list while preserving object identity for unchanged messages
 * so rendered Sprout cards do not remount on reconnect or poll.
 */
export function mergeSnapshot(
  prev: readonly WireMessage[],
  snapshot: readonly WireMessage[],
): WireMessage[] {
  if (snapshot.length === 0) return prev.length === 0 ? (prev as WireMessage[]) : [];
  const byId = new Map(prev.map((m) => [m.id, m]));
  let changed = prev.length !== snapshot.length;
  const out = snapshot.map((incoming, i) => {
    const held = byId.get(incoming.id);
    if (held && sameMessage(held, incoming)) {
      if (prev[i] !== held) changed = true;
      return held;
    }
    changed = true;
    return incoming;
  });
  return changed ? out : (prev as WireMessage[]);
}

function sortChatsDesc(list: WireChat[]): WireChat[] {
  return [...list].sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
}

/** Reconcile full multi-chat server snapshot while preserving unchanged chat/message object identities. */
export function mergeChatsSnapshot(
  prev: readonly WireChat[],
  snapshot: readonly WireChat[],
): WireChat[] {
  const byId = new Map(prev.map((c) => [c.id, c]));
  const merged = snapshot.map((incoming) => {
    const held = byId.get(incoming.id);
    if (!held) return incoming;
    const nextMessages = mergeSnapshot(held.messages, incoming.messages);
    const snapsSame = JSON.stringify(held.cardSnapshots) === JSON.stringify(incoming.cardSnapshots);
    if (
      held.title === incoming.title &&
      held.designSystem === incoming.designSystem &&
      held.model === incoming.model &&
      held.updatedAt === incoming.updatedAt &&
      nextMessages === held.messages &&
      snapsSame
    ) {
      return held;
    }
    return {
      ...incoming,
      messages: nextMessages,
      cardSnapshots: snapsSame ? held.cardSnapshots : incoming.cardSnapshots,
    };
  });
  return sortChatsDesc(merged);
}

export function upsertChat(prev: readonly WireChat[], chat: WireChat): WireChat[] {
  const idx = prev.findIndex((c) => c.id === chat.id);
  if (idx === -1) return sortChatsDesc([chat, ...prev]);
  const held = prev[idx]!;
  let nextMessages = held.messages;
  for (const m of chat.messages) {
    nextMessages = upsertMessage(nextMessages, m);
  }
  const updated: WireChat = {
    ...held,
    ...chat,
    messages: nextMessages,
    cardSnapshots: { ...held.cardSnapshots, ...chat.cardSnapshots },
  };
  const out = [...prev];
  out[idx] = updated;
  return sortChatsDesc(out);
}

export function removeChat(
  prev: readonly WireChat[],
  chatId: string,
  replacementChat?: WireChat,
): WireChat[] {
  const filtered = prev.filter((c) => c.id !== chatId);
  if (replacementChat && !filtered.some((c) => c.id === replacementChat.id)) {
    return sortChatsDesc([replacementChat, ...filtered]);
  }
  return filtered;
}

export function upsertChatMessage(
  prev: readonly WireChat[],
  chatId: string,
  message: WireMessage,
  chatTitle?: string,
): WireChat[] {
  const idx = prev.findIndex((c) => c.id === chatId);
  if (idx === -1) return prev as WireChat[];
  const held = prev[idx]!;
  const nextMessages = upsertMessage(held.messages, message);
  const nextTitle = chatTitle ?? held.title;
  const nextUpdatedAt = Math.max(held.updatedAt, message.createdAt);
  if (nextMessages === held.messages && nextTitle === held.title && nextUpdatedAt === held.updatedAt) {
    return prev as WireChat[];
  }
  const out = [...prev];
  out[idx] = { ...held, title: nextTitle, messages: nextMessages, updatedAt: nextUpdatedAt };
  return sortChatsDesc(out);
}

export function applyChatChunk(
  prev: readonly WireChat[],
  chatId: string,
  messageId: string,
  delta: string,
  offset?: number,
): WireChat[] {
  const idx = prev.findIndex((c) => c.id === chatId);
  if (idx === -1) return prev as WireChat[];
  const held = prev[idx]!;
  const nextMessages = applyChunk(held.messages, messageId, delta, offset);
  if (nextMessages === held.messages) return prev as WireChat[];
  const out = [...prev];
  out[idx] = { ...held, messages: nextMessages };
  return out;
}

export function applyChatReasoning(
  prev: readonly WireChat[],
  chatId: string,
  messageId: string,
  delta: string,
  offset?: number,
): WireChat[] {
  const idx = prev.findIndex((c) => c.id === chatId);
  if (idx === -1) return prev as WireChat[];
  const held = prev[idx]!;
  const nextMessages = applyReasoning(held.messages, messageId, delta, offset);
  if (nextMessages === held.messages) return prev as WireChat[];
  const out = [...prev];
  out[idx] = { ...held, messages: nextMessages };
  return out;
}

export function applyChatDone(
  prev: readonly WireChat[],
  chatId: string,
  messageId: string,
  status: WireMessage["status"],
  error?: string,
  content?: string,
  reasoning?: string,
  timing?: WireMessageTiming,
  autoRepaired?: boolean,
): WireChat[] {
  const idx = prev.findIndex((c) => c.id === chatId);
  if (idx === -1) return prev as WireChat[];
  const held = prev[idx]!;
  const nextMessages = applyDone(held.messages, messageId, status, error, content, reasoning, timing, autoRepaired);
  if (nextMessages === held.messages) return prev as WireChat[];
  const out = [...prev];
  out[idx] = { ...held, messages: nextMessages, updatedAt: Date.now() };
  return sortChatsDesc(out);
}

export function applyChatCardSnapshot(
  prev: readonly WireChat[],
  chatId: string,
  surfaceId: string,
  snapshot: SharedSnapshot,
): WireChat[] {
  const idx = prev.findIndex((c) => c.id === chatId);
  if (idx === -1) return prev as WireChat[];
  const held = prev[idx]!;
  const existing = held.cardSnapshots[surfaceId];
  if (existing && existing.seq >= snapshot.seq && JSON.stringify(existing) === JSON.stringify(snapshot)) {
    return prev as WireChat[];
  }
  const out = [...prev];
  out[idx] = { ...held, cardSnapshots: { ...held.cardSnapshots, [surfaceId]: snapshot } };
  return out;
}

export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export function isAtEnd(metrics: ScrollMetrics, slack = 64): boolean {
  return metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop <= slack;
}

/**
 * Keeps the timeline pinned to the bottom across async card mounts and streaming growth,
 * unsticking only when the reader manually scrolls away.
 */
export class StickToEnd {
  stuck = true;

  onScroll(metrics: ScrollMetrics, byReader: boolean): void {
    if (isAtEnd(metrics)) {
      this.stuck = true;
    } else if (byReader) {
      this.stuck = false;
    }
  }

  onContent(metrics: ScrollMetrics): number | null {
    if (!this.stuck) return null;
    return Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  }

  toEnd(metrics: ScrollMetrics): number {
    this.stuck = true;
    return Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  }
}
