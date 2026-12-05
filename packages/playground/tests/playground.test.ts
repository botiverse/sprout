import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { SharedSnapshot } from "@sprout/protocol";
import { ScriptedProvider } from "../src/server/providers";
import { createPlaygroundServer, deriveChatTitle } from "../src/server/server";
import type { ChatThread } from "../src/server/server";
import {
  StickToEnd,
  applyChatCardSnapshot,
  applyChatChunk,
  applyChatDone,
  mergeChatsSnapshot,
  removeChat,
  upsertChat,
  upsertChatMessage,
} from "../src/web/chat/chatSync";
import type { WireChat } from "../src/web/chat/chatSync";

describe("@sprout/playground server (V2)", () => {
  it("supports creating, renaming, switching DS, authoritative V2 shared ops + wake, isolating chats, and deleting", async () => {
    const server = createPlaygroundServer({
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
      const init = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as {
        chats: ChatThread[];
      };
      expect(init.chats).toHaveLength(1);
      const firstId = init.chats[0]!.id;
      expect(init.chats[0]!.title).toBe("New chat");

      // Create a second chat with Pika design system.
      const createdRes = await fetch(`${url}/api/chats`, {
        method: "POST",
        headers,
        body: JSON.stringify({ designSystem: "pika" }),
      });
      expect(createdRes.status).toBe(201);
      const { chat: pikaChat } = (await createdRes.json()) as { chat: ChatThread };
      expect(pikaChat.designSystem).toBe("pika");
      expect(pikaChat.id).not.toBe(firstId);

      // Send a message in the Pika chat -> auto-titles and streams a V2 poll card.
      const sendRes = await fetch(`${url}/api/chats/${pikaChat.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "build a poll" }),
      });
      expect(sendRes.status).toBe(202);
      const sendBody = (await sendRes.json()) as {
        ok: boolean;
        chatTitle: string;
        userMessage: { id: string; role: string; content: string };
        assistantMessage: { id: string; role: string; streaming: boolean };
      };
      expect(sendBody.ok).toBe(true);
      expect(sendBody.chatTitle).toBe("build a poll");
      expect(sendBody.userMessage.content).toBe("build a poll");
      expect(sendBody.assistantMessage.streaming).toBe(true);

      await new Promise((r) => setTimeout(r, 80));

      // Rename chat and submit a real V2 SharedOpRequest (`vote.set("Ramen")`) on segment 1 (`${assistantId}-1`).
      const patchRes = await fetch(`${url}/api/chats/${pikaChat.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ title: "Team Poll" }),
      });
      expect(patchRes.status).toBe(200);

      const surfaceId = `${sendBody.assistantMessage.id}-1`;
      const voteRes = (await fetch(`${url}/api/chats/${pikaChat.id}/surfaces/${surfaceId}/op`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          op: {
            messageId: surfaceId,
            state: "vote",
            op: { type: "set", value: "Ramen" },
            opId: "op_vote_1",
          },
          actor: { actorId: "u_you", isAuthor: true, isChannelMember: true, name: "You" },
        }),
      }).then((r) => r.json())) as { ok: boolean; snapshot?: SharedSnapshot; triggeredWakes?: unknown[] };
      expect(voteRes.ok).toBe(true);
      expect(voteRes.snapshot?.seq).toBe(1);
      expect(voteRes.triggeredWakes).toEqual([]);

      // Advancing `phase` to `closed` as author triggers the declared V2 wake rule and locks `vote`.
      const closeRes = (await fetch(`${url}/api/chats/${pikaChat.id}/surfaces/${surfaceId}/op`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          op: {
            messageId: surfaceId,
            state: "phase",
            op: { type: "advance", to: "closed" },
            opId: "op_close_1",
          },
          actor: { actorId: "u_you", isAuthor: true, isChannelMember: true, name: "You" },
        }),
      }).then((r) => r.json())) as { ok: boolean; snapshot?: SharedSnapshot; wakeMessage?: { id: string } };
      expect(closeRes.ok).toBe(true);
      expect(closeRes.snapshot?.seq).toBe(2);
      expect(closeRes.wakeMessage?.id).toBeDefined();

      // Voting after stage lock is rejected by @sprout/protocol reducer.
      const lockedVote = (await fetch(`${url}/api/chats/${pikaChat.id}/surfaces/${surfaceId}/op`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          op: {
            messageId: surfaceId,
            state: "vote",
            op: { type: "set", value: "Sushi" },
            opId: "op_vote_locked",
          },
          actor: { actorId: "u_mate", isAuthor: false, isChannelMember: true, name: "Teammate" },
        }),
      }).then((r) => r.json())) as { ok: boolean; code?: string };
      expect(lockedVote.ok).toBe(false);
      expect(lockedVote.code).toBe("stage_locked");

      await new Promise((r) => setTimeout(r, 80));

      const snapshot = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as {
        chats: ChatThread[];
      };
      expect(snapshot.chats).toHaveLength(2);
      const savedPika = snapshot.chats.find((c) => c.id === pikaChat.id)!;
      const savedFirst = snapshot.chats.find((c) => c.id === firstId)!;
      expect(savedPika.title).toBe("Team Poll");
      expect(savedPika.messages).toHaveLength(3); // user + poll + wake summary
      expect(savedPika.messages[1]!.content).toContain("LinearProgress");
      expect(savedPika.messages[1]!.content).toContain("export const shared");
      expect(savedPika.cardSnapshots[surfaceId]?.seq).toBe(2);
      // First chat remains completely isolated and empty.
      expect(savedFirst.messages).toHaveLength(0);
      expect(savedFirst.cardSnapshots).toEqual({});

      // Deleting both chats leaves a fresh replacement chat so workspace is never empty.
      await fetch(`${url}/api/chats/${pikaChat.id}`, { method: "DELETE", headers });
      const delLast = (await fetch(`${url}/api/chats/${firstId}`, { method: "DELETE", headers }).then((r) =>
        r.json(),
      )) as { ok: boolean; replacementChat?: ChatThread };
      expect(delLast.ok).toBe(true);
      expect(delLast.replacementChat?.title).toBe("New chat");
    } finally {
      await server.close();
    }
  });

  it("migrates legacy single-chat data/chat.json seamlessly into multi-chat data/chats.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sprout-play-migrate-"));
    try {
      writeFileSync(
        join(dir, "chat.json"),
        JSON.stringify({
          messages: [
            { id: "m1", role: "user", content: "raft 风格报表", designSystem: "raft-ui", createdAt: 1000 },
            { id: "m2", role: "assistant", content: "done", status: "done", designSystem: "raft-ui", createdAt: 1001 },
          ],
          nextId: 3,
        }),
        "utf8",
      );
      const server = createPlaygroundServer({
        provider: new ScriptedProvider(0, 64),
        accessToken: "mig-token",
        dataDir: dir,
        wsHeartbeatMs: 0,
      });
      const { url } = await server.listen(0);
      try {
        const snap = (await fetch(`${url}/api/state`, {
          headers: { Authorization: "Bearer mig-token" },
        }).then((r) => r.json())) as { chats: ChatThread[] };
        expect(snap.chats).toHaveLength(1);
        expect(snap.chats[0]!.title).toBe("raft 风格报表");
        expect(snap.chats[0]!.messages).toHaveLength(2);
        expect(snap.chats[0]!.cardSnapshots).toEqual({});
      } finally {
        await server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams WS hello, heartbeat beat, ping/pong, chat events, offset chunks, and authoritative done", async () => {
    const server = createPlaygroundServer({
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
      const hello = events.find((e) => e.type === "hello") as { chats?: ChatThread[] } | undefined;
      expect(hello?.chats).toHaveLength(1);
      expect(events.some((e) => e.type === "pong")).toBe(true);
      expect(events.some((e) => e.type === "beat")).toBe(true);

      const chatId = hello!.chats![0]!.id;
      const res = await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers: { Authorization: "Bearer ws-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "lunch poll", delivery: "stream" }),
      });
      expect(res.status).toBe(202);

      await new Promise((r) => setTimeout(r, 260));
      const chunks = events.filter((e) => e.type === "chunk" && e.chatId === chatId) as { offset: number }[];
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks[0]!.offset).toBe(0);
      const done = events.find((e) => e.type === "done" && e.chatId === chatId) as {
        status: string;
        content: string;
      };
      expect(done.status).toBe("done");
      expect(done.content).toContain("```sprout");
      expect(done.content).toContain("useShared(");
    } finally {
      ws.close();
      await server.close();
    }
  });
});

describe("chatSync & StickToEnd", () => {
  it("merges multi-chat updates and V2 cardSnapshots without losing streamed chunks or object identity", () => {
    expect(deriveChatTitle("  hello\nworld  ")).toBe("hello world");

    const chatA: WireChat = {
      id: "c1",
      title: "New chat",
      designSystem: "raft-ui",
      messages: [
        { id: "m1", role: "user", content: "hi", createdAt: 1 },
        { id: "m2", role: "assistant", content: "Hello ", streaming: true, status: "streaming", createdAt: 2 },
      ],
      cardSnapshots: {},
      createdAt: 1,
      updatedAt: 2,
    };

    const afterLate = upsertChatMessage(
      [chatA],
      "c1",
      { id: "m2", role: "assistant", content: "", streaming: true, status: "streaming", createdAt: 2 },
      "hi",
    );
    expect(afterLate[0]!.title).toBe("hi");
    expect(afterLate[0]!.messages[1]!.content).toBe("Hello ");

    const afterOverlap = applyChatChunk(afterLate, "c1", "m2", "lo world", 3);
    expect(afterOverlap[0]!.messages[1]!.content).toBe("Hello world");

    const afterDone = applyChatDone(afterOverlap, "c1", "m2", "done", undefined, "Hello world!");
    expect(afterDone[0]!.messages[1]!.content).toBe("Hello world!");
    expect(afterDone[0]!.messages[1]!.streaming).toBe(false);

    const cardSnap: SharedSnapshot = { protocolVersion: 2, seq: 1, states: {} };
    const afterCard = applyChatCardSnapshot(afterDone, "c1", "m2-1", cardSnap);
    expect(afterCard[0]!.cardSnapshots["m2-1"]?.seq).toBe(1);

    const snap = mergeChatsSnapshot(afterCard, [
      { ...afterCard[0]!, messages: afterCard[0]!.messages.map((m) => ({ ...m })) },
    ]);
    expect(snap[0]).toBe(afterCard[0]);

    const newer = Date.now() + 1000;
    const chatB: WireChat = {
      id: "c2",
      title: "Second",
      designSystem: "pika",
      messages: [],
      cardSnapshots: {},
      createdAt: newer,
      updatedAt: newer,
    };
    const both = upsertChat(snap, chatB);
    expect(both.map((c) => c.id)).toEqual(["c2", "c1"]);
    expect(removeChat(both, "c2").map((c) => c.id)).toEqual(["c1"]);
  });

  it("keeps timeline stuck across async card growth and unsticks only on reader scroll", () => {
    const stick = new StickToEnd();
    stick.onScroll({ scrollTop: 400, clientHeight: 600, scrollHeight: 1700 }, false);
    expect(stick.stuck).toBe(true);
    expect(stick.onContent({ scrollTop: 400, clientHeight: 600, scrollHeight: 1700 })).toBe(1100);

    stick.onScroll({ scrollTop: 300, clientHeight: 600, scrollHeight: 1700 }, true);
    expect(stick.stuck).toBe(false);
    expect(stick.onContent({ scrollTop: 300, clientHeight: 600, scrollHeight: 1900 })).toBeNull();

    expect(stick.toEnd({ scrollTop: 300, clientHeight: 600, scrollHeight: 1900 })).toBe(1300);
    expect(stick.stuck).toBe(true);
  });
});
