/**
 * Pure message synchronization and bottom-stick scroll helpers for the Sprout chat playground.
 */
import type { JsonValue } from "@sprout/react";

export type ChatDesignSystemId = "raft-ui" | "pika" | "open";

export interface WireMessage {
  id: string;
  role: "user" | "assistant";
  author?: string;
  content: string;
  designSystem?: ChatDesignSystemId;
  streaming?: boolean;
  status?: "streaming" | "done" | "stopped" | "error";
  delivery?: "stream" | "oneshot";
  error?: string;
  actionContext?: { surfaceId: string; action: string; actor: string };
  createdAt: number;
}

export interface ServerSnapshot {
  messages: WireMessage[];
  surfaceStates: Record<string, Record<string, JsonValue>>;
  provider: string;
  model: string | null;
}

function isTerminal(msg: WireMessage): boolean {
  return msg.streaming === false && msg.status !== "streaming";
}

function sameMessage(a: WireMessage, b: WireMessage): boolean {
  return (
    a.id === b.id &&
    a.role === b.role &&
    a.content === b.content &&
    Boolean(a.streaming) === Boolean(b.streaming) &&
    a.status === b.status &&
    a.error === b.error &&
    a.designSystem === b.designSystem &&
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
  const nextContent =
    incomingTerminal && incoming.content.length > 0
      ? incoming.content
      : incoming.content.length >= held.content.length
        ? incoming.content
        : held.content;
  const merged: WireMessage = {
    ...held,
    ...incoming,
    content: nextContent,
    streaming: heldTerminal && !incomingTerminal ? false : incoming.streaming,
    status: heldTerminal && !incomingTerminal ? held.status : incoming.status,
    error: incoming.error ?? held.error,
  };
  if (sameMessage(held, merged)) return prev as WireMessage[];
  const out = [...prev];
  out[idx] = merged;
  return out;
}

/** Apply a streaming text delta using an optional byte/char offset to prevent duplicate or out-of-order overlap. */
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

/** Apply terminal completion event, healing any missed chunks from the authoritative final content. */
export function applyDone(
  prev: readonly WireMessage[],
  id: string,
  status: WireMessage["status"],
  error?: string,
  content?: string,
): WireMessage[] {
  const idx = prev.findIndex((m) => m.id === id);
  if (idx === -1) return prev as WireMessage[];
  const held = prev[idx]!;
  const next: WireMessage = {
    ...held,
    streaming: false,
    status: status ?? "done",
    error,
    content: typeof content === "string" && content.length >= held.content.length ? content : held.content,
  };
  if (sameMessage(held, next)) return prev as WireMessage[];
  const out = [...prev];
  out[idx] = next;
  return out;
}

/**
 * Reconcile a full server snapshot (/api/state or WS hello) while preserving object identity
 * for unchanged messages so rendered Sprout cards do not remount on reconnect.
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
