import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ScriptedProvider } from "../src/providers";
import { createDemoServer } from "../src/server";
import { StickToEnd, applyChunk, applyDone, mergeSnapshot, upsertMessage } from "../../demo/src/chat/chatSync";
import type { WireMessage } from "../../demo/src/chat/chatSync";

describe("demo-server", () => {
  it("handles auth, scripted streaming chat with synchronous message echo, and shared state updates", async () => {
    const server = createDemoServer({
      provider: new ScriptedProvider(0, 64),
      accessToken: "secret-token",
      wsHeartbeatMs: 0,
    });
    const { url } = await server.listen(0);
    try {
      const health = await fetch(`${url}/api/health`).then((r) => r.json());
      expect(health).toEqual({ ok: true, provider: "scripted", model: null });

      const unauth = await fetch(`${url}/api/state`);
      expect(unauth.status).toBe(401);

      const headers = { Authorization: "Bearer secret-token", "Content-Type": "application/json" };
      const chatRes = await fetch(`${url}/api/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "build a poll", designSystem: "pika" }),
      });
      expect(chatRes.status).toBe(202);
      const chatBody = (await chatRes.json()) as {
        ok: boolean;
        id: string;
        userMessage: { id: string; role: string; content: string };
        assistantMessage: { id: string; role: string; streaming: boolean };
      };
      expect(chatBody.ok).toBe(true);
      expect(chatBody.userMessage.role).toBe("user");
      expect(chatBody.userMessage.content).toBe("build a poll");
      expect(chatBody.assistantMessage.role).toBe("assistant");
      expect(chatBody.assistantMessage.streaming).toBe(true);

      await new Promise((r) => setTimeout(r, 80));
      const state = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as {
        messages: { role: string; content: string; designSystem?: string }[];
      };
      expect(state.messages).toHaveLength(2);
      expect(state.messages[1]!.designSystem).toBe("pika");
      expect(state.messages[1]!.content).toContain("```sprout");
      expect(state.messages[1]!.content).toContain("LinearProgress");

      const saveRes = await fetch(`${url}/api/surfaces/m2-0/state`, {
        method: "POST",
        headers,
        body: JSON.stringify({ state: { votes: { Ramen: 5 } } }),
      });
      expect(saveRes.status).toBe(200);
      const after = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as {
        surfaceStates: Record<string, unknown>;
      };
      expect(after.surfaceStates["m2-0"]).toEqual({ votes: { Ramen: 5 } });
    } finally {
      await server.close();
    }
  });

  it("sends WS hello, heartbeat beat, ping/pong, offset chunks, and authoritative done content", async () => {
    const server = createDemoServer({
      provider: new ScriptedProvider(2, 32),
      accessToken: "ws-secret",
      wsHeartbeatMs: 60,
    });
    const { port, url } = await server.listen(0);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?token=ws-secret`);
    const events: Record<string, unknown>[] = [];
    ws.on("message", (raw) => {
      events.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      ws.send(JSON.stringify({ type: "ping" }));
      await new Promise((r) => setTimeout(r, 110));
      expect(events.some((e) => e.type === "hello")).toBe(true);
      expect(events.some((e) => e.type === "pong")).toBe(true);
      expect(events.some((e) => e.type === "beat")).toBe(true);

      const res = await fetch(`${url}/api/chat`, {
        method: "POST",
        headers: { Authorization: "Bearer ws-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "lunch poll", delivery: "stream" }),
      });
      expect(res.status).toBe(202);

      await new Promise((r) => setTimeout(r, 250));
      const chunks = events.filter((e) => e.type === "chunk") as { offset: number; delta: string }[];
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks[0]!.offset).toBe(0);
      const done = events.find((e) => e.type === "done") as { status: string; content: string } | undefined;
      expect(done?.status).toBe("done");
      expect(done?.content).toContain("```sprout");
    } finally {
      ws.close();
      await server.close();
    }
  });
});

describe("chatSync & StickToEnd", () => {
  it("merges messages without losing streamed content and deduplicates overlapping chunks", () => {
    const base: WireMessage[] = [
      { id: "m1", role: "user", content: "hi", createdAt: 1 },
      { id: "m2", role: "assistant", content: "Hello ", streaming: true, status: "streaming", createdAt: 2 },
    ];
    // Late HTTP response with empty assistant content must not wipe already-streamed prefix.
    const afterLate = upsertMessage(base, {
      id: "m2",
      role: "assistant",
      content: "",
      streaming: true,
      status: "streaming",
      createdAt: 2,
    });
    expect(afterLate[1]!.content).toBe("Hello ");

    // Overlapping chunk at offset 3 only appends unseen suffix.
    const afterOverlap = applyChunk(afterLate, "m2", "lo world", 3);
    expect(afterOverlap[1]!.content).toBe("Hello world");

    // Authoritative done heals any missed suffix.
    const afterDone = applyDone(afterOverlap, "m2", "done", undefined, "Hello world!");
    expect(afterDone[1]!.content).toBe("Hello world!");
    expect(afterDone[1]!.streaming).toBe(false);

    // Snapshot preserves object identity for unchanged items.
    const snap = mergeSnapshot(afterDone, [{ ...afterDone[0]! }, { ...afterDone[1]! }]);
    expect(snap).toBe(afterDone);
  });

  it("keeps timeline stuck to bottom across async card growth and unsticks only on reader scroll", () => {
    const stick = new StickToEnd();
    // Async card grows from 1000 -> 1700 while scrollTop stays at 400 (non-reader scroll event).
    stick.onScroll({ scrollTop: 400, clientHeight: 600, scrollHeight: 1700 }, false);
    expect(stick.stuck).toBe(true);
    expect(stick.onContent({ scrollTop: 400, clientHeight: 600, scrollHeight: 1700 })).toBe(1100);

    // Reader manually scrolls up.
    stick.onScroll({ scrollTop: 300, clientHeight: 600, scrollHeight: 1700 }, true);
    expect(stick.stuck).toBe(false);
    expect(stick.onContent({ scrollTop: 300, clientHeight: 600, scrollHeight: 1900 })).toBeNull();

    // Sending a message or clicking Jump to latest re-sticks to end.
    expect(stick.toEnd({ scrollTop: 300, clientHeight: 600, scrollHeight: 1900 })).toBe(1300);
    expect(stick.stuck).toBe(true);
  });
});
