import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { SharedSnapshot } from "@sprout/protocol";
import { OAR_CLAUDE_LOCKED_LAUNCH_ARGS, ScriptedProvider } from "../src/server/providers";
import type { ModelOption, ModelProvider, TurnContext } from "../src/server/providers";
import { createPlaygroundServer, deriveChatTitle, projectHistoryForAgent } from "../src/server/server";
import type { ChatThread } from "../src/server/server";
import { extractSproutSegment, parseMessageSegments, replaceSproutSegment } from "../src/shared/parseMessage";
import {
  StickToEnd,
  applyChatCardSnapshot,
  applyChatChunk,
  applyChatDone,
  applyChatReasoning,
  formatModelBadge,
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

  it("enforces P0-14..P0-19 security & AX invariants: blocks /op source injection & __proto__, blocks sibling static traversal, enforces WS ticket + Origin, projects Semantic View (zero raw JSX), and persists atomically", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "sprout-play-sec-"));
    const webDir = join(tmpBase, "web");
    const siblingDir = join(tmpBase, "web-secret");
    const dataDir = join(tmpBase, "data");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(webDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<html>ok</html>", "utf8");
    writeFileSync(join(siblingDir, "leak.txt"), "TOP_SECRET_SIBLING", "utf8");

    const capturedTurns: TurnContext["messages"][] = [];
    const scripted = new ScriptedProvider(0, 256);
    const spyProvider: ModelProvider = {
      name: "spy",
      model: "test-1",
      async runTurn(ctx) {
        capturedTurns.push(ctx.messages.map((m) => ({ ...m })));
        await scripted.runTurn(ctx);
      },
    };

    const server = createPlaygroundServer({
      provider: spyProvider,
      accessToken: "sec-token",
      staticDir: webDir,
      dataDir,
      wsHeartbeatMs: 0,
    });
    const { url, port } = await server.listen(0);
    const headers = { Authorization: "Bearer sec-token", "Content-Type": "application/json" };
    try {
      // 1. P0-15: Static sibling path-traversal blocked + security headers present
      const travRes = await fetch(`${url}/..%2fweb-secret/leak.txt`);
      const travBody = await travRes.text();
      expect(travRes.status).toBe(403);
      expect(travBody).not.toContain("TOP_SECRET_SIBLING");
      expect(travRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(travRes.headers.get("x-frame-options")).toBe("DENY");
      expect(travRes.headers.get("referrer-policy")).toBe("no-referrer");

      const init = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as {
        chats: ChatThread[];
      };
      const chatId = init.chats[0]!.id;

      // 2. P0-14: Rejects __proto__ / invalid surfaceId with 400 and ignores client-supplied body.source with 404
      const protoRes = await fetch(`${url}/api/chats/${chatId}/surfaces/__proto__/op`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          op: { messageId: "__proto__", state: "x", op: { type: "set", value: "a" }, opId: "o1" },
        }),
      });
      expect(protoRes.status).toBe(400);

      const injectRes = await fetch(`${url}/api/chats/${chatId}/surfaces/m999-0/op`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          op: { messageId: "m999-0", state: "x", op: { type: "set", value: "pwn" }, opId: "o2" },
          source: `export const shared = { x: { kind: "field", value: "string", write: "channelMembers" } }; export default function A(){return <div/>}`,
        }),
      });
      expect(injectRes.status).toBe(404);

      // 3. P0-16: WS Origin validation rejects evil origin (403); single-use ticket works once then fails (401)
      const evilRejected = await new Promise<boolean>((resolve) => {
        const evilWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws?token=sec-token`, {
          headers: { Origin: "https://evil.example" },
        });
        evilWs.once("unexpected-response", (_req, res) => {
          resolve(res.statusCode === 403);
        });
        evilWs.once("open", () => {
          evilWs.close();
          resolve(false);
        });
      });
      expect(evilRejected).toBe(true);

      const ticketRes = (await fetch(`${url}/api/ws-ticket`, { method: "POST", headers }).then((r) =>
        r.json(),
      )) as { ticket: string };
      expect(typeof ticketRes.ticket).toBe("string");

      const firstTicketOk = await new Promise<boolean>((resolve) => {
        const okWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, ["sprout.v1", `ticket.${ticketRes.ticket}`]);
        okWs.once("open", () => {
          okWs.close();
          resolve(true);
        });
        okWs.once("error", () => resolve(false));
      });
      expect(firstTicketOk).toBe(true);

      const replayRejected = await new Promise<boolean>((resolve) => {
        const replayWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, ["sprout.v1", `ticket.${ticketRes.ticket}`]);
        replayWs.once("unexpected-response", (_req, res) => {
          resolve(res.statusCode === 401);
        });
        replayWs.once("open", () => {
          replayWs.close();
          resolve(false);
        });
      });
      expect(replayRejected).toBe(true);

      // 4. P0-18: Follow-up turn receives Same-Source Semantic View (ZERO raw JSX source in LLM history!)
      const msg1 = (await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "create lunch poll" }),
      }).then((r) => r.json())) as { assistantMessage: { id: string } };
      await new Promise((r) => setTimeout(r, 40));

      const surfId = `${msg1.assistantMessage.id}-1`;
      const vote = await fetch(`${url}/api/chats/${chatId}/surfaces/${surfId}/op`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          op: { messageId: surfId, state: "vote", op: { type: "set", value: "Sushi" }, opId: "op_v1" },
          actor: { actorId: "u_you", isAuthor: true, isChannelMember: true, name: "You" },
        }),
      }).then((r) => r.json());
      expect((vote as { ok: boolean }).ok).toBe(true);

      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "what is winning?" }),
      });
      await new Promise((r) => setTimeout(r, 40));

      expect(capturedTurns.length).toBeGreaterThanOrEqual(2);
      const secondTurnHistory = capturedTurns[1]!;
      const assistantHist = secondTurnHistory.find((m) => m.role === "assistant")!;
      expect(assistantHist.content).not.toContain("export default function");
      expect(assistantHist.content).not.toContain("<Button");
      expect(assistantHist.content).toContain("Sushi");

      // Direct unit check on projectHistoryForAgent for stateless cards too
      const statelessProjected = projectHistoryForAgent({
        id: "c_stateless",
        title: "t",
        designSystem: "open",
        createdAt: 1,
        updatedAt: 1,
        cardSnapshots: Object.create(null) as Record<string, SharedSnapshot>,
        messages: [
          {
            id: "m1",
            role: "assistant",
            content: "Here is your card:\n```sprout\nexport default function X(){return <div>hi</div>}\n```",
            createdAt: 1,
          },
        ],
      });
      expect(statelessProjected[0]!.content).not.toContain("export default function");
      expect(statelessProjected[0]!.content).toContain("[Interactive UI card m1-1");
    } finally {
      await server.close();
    }

    // 5. P0-19: Async atomic persistence flushed cleanly on close with zero leftover .tmp files
    const files = readdirSync(dataDir);
    expect(files).toContain("chats.json");
    expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
    const persisted = JSON.parse(readFileSync(join(dataDir, "chats.json"), "utf8")) as { chats: ChatThread[] };
    expect(persisted.chats.length).toBeGreaterThanOrEqual(1);
    rmSync(tmpBase, { recursive: true, force: true });
  });

  it("P1-8: CommonMark fence parser handles CRLF, nested fences, and quoted ```sprout inside markdown fences", () => {
    const quotedDoc = [
      "Example syntax:",
      "````markdown",
      "```sprout",
      "export default function NotLive() { return <div />; }",
      "```",
      "````",
      "Real card:",
      "````sprout\r",
      "export default function Live() {\r",
      "  const sample = `\\n```\\ncode\\n```\\n`;\r",
      "  return <pre>{sample}</pre>;\r",
      "}\r",
      "````\r",
    ].join("\n");

    const segs = parseMessageSegments(quotedDoc);
    expect(segs.filter((s) => s.kind === "sprout")).toHaveLength(1);
    const liveIdx = segs.findIndex((s) => s.kind === "sprout");
    expect(liveIdx).toBe(1);
    expect(segs[liveIdx]!.closed).toBe(true);
    expect(segs[liveIdx]!.content).not.toContain("\r");
    expect(segs[liveIdx]!.content).toContain("export default function Live()");
    expect(extractSproutSegment(quotedDoc, liveIdx)).toBe(segs[liveIdx]!.content);
    // No empty trailing newline segment emitted
    expect(segs.length).toBe(2);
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

  it("exposes allowlisted models, stamps resolved provider/model per message, defaults new chats to pika, and enforces locked OAR flags", async () => {
    const models: ModelOption[] = [
      { id: "claude-sonnet-5-5", label: "Sonnet 5.5 (claude-sonnet-5-5)", provider: "oar:claude", model: "claude-sonnet-5-5" },
      { id: "claude-opus-5-5", label: "Opus 5.5 (claude-opus-5-5)", provider: "oar:claude", model: "claude-opus-5-5" },
      { id: "scripted", label: "Scripted (mock)", provider: "scripted", model: null, mock: true },
    ];
    const requestedLog: (string | null | undefined)[] = [];
    const releasedChats: string[] = [];
    let closedCount = 0;
    const multiProvider: ModelProvider = {
      name: "oar:claude",
      model: "claude-sonnet-5-5",
      listModels: () => models,
      resolveModel: (req) => {
        if (!req) return { id: "claude-sonnet-5-5", provider: "oar:claude", model: "claude-sonnet-5-5" };
        const found = models.find((m) => m.id === req || m.model === req);
        return found ? { id: found.id, provider: found.provider, model: found.model } : null;
      },
      releaseChat: (id) => {
        releasedChats.push(id);
      },
      close: async () => {
        closedCount += 1;
      },
      async runTurn(ctx: TurnContext) {
        requestedLog.push(ctx.requestedModel);
        await new Promise((r) => setTimeout(r, 10));
        if (ctx.requestedModel === "scripted") {
          ctx.onModelResolved?.({ provider: "scripted", model: null });
          ctx.onChunk("Mock answer");
          return;
        }
        ctx.onModelResolved?.({ provider: "oar:claude", model: `${ctx.requestedModel ?? "claude-sonnet-5-5"}-resolved` });
        ctx.onReasoning?.("Planning interactive card...");
        ctx.onChunk("Live model answer");
      },
    };

    const server = createPlaygroundServer({
      provider: multiProvider,
      accessToken: "model-secret",
      wsHeartbeatMs: 0,
    });
    const { url } = await server.listen(0);
    const headers = { Authorization: "Bearer model-secret", "Content-Type": "application/json" };
    try {
      const state = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as {
        chats: ChatThread[];
        provider: string;
        model: string | null;
        models: ModelOption[];
      };
      expect(state.provider).toBe("oar:claude");
      expect(state.model).toBe("claude-sonnet-5-5");
      expect(state.models).toHaveLength(3);
      expect(state.chats[0]!.designSystem).toBe("pika");

      const chatId = state.chats[0]!.id;

      // Reject unknown/arbitrary model names (strict server allowlist).
      const badPatch = await fetch(`${url}/api/chats/${chatId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ model: "--dangerously-skip-permissions" }),
      });
      expect(badPatch.status).toBe(400);

      // Switch chat model to Opus 5.5 and send a message.
      const okPatch = await fetch(`${url}/api/chats/${chatId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ model: "claude-opus-5-5" }),
      });
      expect(okPatch.status).toBe(200);

      const send1 = (await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "hello" }),
      }).then((r) => r.json())) as { assistantMessage: { provider?: string; model?: string | null } };
      expect(send1.assistantMessage.provider).toBe("oar:claude");
      expect(send1.assistantMessage.model).toBe("claude-opus-5-5");

      await new Promise((r) => setTimeout(r, 40));

      // Switch to scripted mock on the next turn and confirm per-message history retains each reply's exact model.
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "second", model: "scripted" }),
      });
      await new Promise((r) => setTimeout(r, 40));

      const after = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as {
        chats: ChatThread[];
      };
      const assistants = after.chats[0]!.messages.filter((m) => m.role === "assistant");
      expect(assistants).toHaveLength(2);
      expect(assistants[0]!.provider).toBe("oar:claude");
      expect(assistants[0]!.model).toBe("claude-opus-5-5-resolved");
      expect(assistants[0]!.reasoning).toBe("Planning interactive card...");
      expect(typeof assistants[0]!.timing?.firstReasoningMs).toBe("number");
      expect(typeof assistants[0]!.timing?.firstTokenMs).toBe("number");
      expect(typeof assistants[0]!.timing?.totalMs).toBe("number");
      expect(assistants[1]!.provider).toBe("scripted");
      expect(assistants[1]!.model).toBeNull();
      expect(requestedLog).toEqual(["claude-opus-5-5", "scripted"]);

      // Verify reasoning offset deduplication helper.
      const baseChats: WireChat[] = [
        {
          id: "c1",
          title: "t",
          designSystem: "pika",
          messages: [{ id: "m1", role: "assistant", content: "", streaming: true, status: "streaming", createdAt: 1 }],
          cardSnapshots: {},
          createdAt: 1,
          updatedAt: 1,
        },
      ];
      const r1 = applyChatReasoning(baseChats, "c1", "m1", "Plan ", 0);
      const r2 = applyChatReasoning(r1, "c1", "m1", "an UI", 2);
      expect(r2[0]!.messages[0]!.reasoning).toBe("Plan UI");

      // Verify deleting a chat invokes provider.releaseChat(chatId).
      await fetch(`${url}/api/chats/${chatId}`, { method: "DELETE", headers });
      expect(releasedChats).toEqual([chatId]);

      // Verify OAR locked-down flags never bypass permissions and strip all built-in tools.
      expect(OAR_CLAUDE_LOCKED_LAUNCH_ARGS).toEqual(["--permission-mode", "dontAsk", "--tools", ""]);
      expect(OAR_CLAUDE_LOCKED_LAUNCH_ARGS).not.toContain("--dangerously-skip-permissions");

      // Verify badge formatting helper.
      expect(formatModelBadge("oar:claude", "claude-sonnet-5-5")).toEqual({
        label: "claude-sonnet-5-5",
        detail: "oar:claude · claude-sonnet-5-5",
        isMock: false,
      });
      expect(formatModelBadge("scripted", null)).toEqual({
        label: "scripted (mock)",
        detail: "scripted · canned demo responses (no LLM)",
        isMock: true,
      });
      expect(formatModelBadge(null, null)).toBeNull();
    } finally {
      await server.close();
      expect(closedCount).toBe(1);
    }
  });

  it("automatically runs selfCheckSprout and repairs broken shared schemas before finishing, plus supports on-demand repair", async () => {
    const brokenPoll = [
      "Here is a lunch poll:",
      "```sprout",
      'export const catalogVersion = "pika@1";',
      "export const shared = {",
      '  options: { kind: "list", initial: ["Ramen", "Sushi"] },',
      '  votes: { kind: "perUser" },',
      "};",
      "export default function BrokenPoll() {",
      '  const votes = useShared("votes");',
      "  return <Card title=\"Poll\">{votes.total}</Card>;",
      "}",
      "```",
    ].join("\n");

    const fixedPoll = [
      "```sprout",
      'export const catalogVersion = "pika@1";',
      "export const shared = {",
      '  vote: { kind: "perUser", value: { enum: ["Ramen", "Sushi"] }, aggregate: "count", write: "channelMembers", read: "all" },',
      "};",
      "export default function FixedPoll() {",
      '  const vote = useShared("vote");',
      "  return (",
      '    <Card title="Team Lunch Poll">',
      '      <Flex vertical size="small">',
      '        <Tag type="primary" size="small">{vote.total || 0} votes</Tag>',
      '        <Button type="primary" onClick={() => vote.set("Ramen")}>Vote Ramen</Button>',
      "      </Flex>",
      "    </Card>",
      "  );",
      "}",
      "```",
    ].join("\n");

    const seenPrompts: string[] = [];
    let callCount = 0;
    const healingProvider: ModelProvider = {
      name: "oar:antigravity",
      model: "gemini-4-hydrogen",
      async runTurn(ctx) {
        callCount += 1;
        seenPrompts.push(ctx.messages.at(-1)?.content ?? "");
        ctx.onChunk(callCount === 1 ? brokenPoll : fixedPoll);
      },
    };

    // 1. Verify replaceSproutSegment preserves surrounding prose cleanly.
    const spliced = replaceSproutSegment(brokenPoll, 1, 'export default function Ok() { return <div />; }');
    expect(spliced).toContain("Here is a lunch poll:");
    expect(spliced).toContain("export default function Ok()");

    // 2. Verify automatic self-check + silent 1-round repair on broken shared schema.
    const server = createPlaygroundServer({
      provider: healingProvider,
      accessToken: "heal-secret",
      wsHeartbeatMs: 0,
      autoRepair: true,
    });
    const { url } = await server.listen(0);
    const headers = { Authorization: "Bearer heal-secret", "Content-Type": "application/json" };
    try {
      const state = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as {
        chats: ChatThread[];
      };
      const chatId = state.chats[0]!.id;

      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "A lunch poll for the team", designSystem: "pika" }),
      });

      // Wait until streaming settles after QuickJS self-check + 1 repair turn.
      let assistantMsg: ChatThread["messages"][number] | undefined;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const snap = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as {
          chats: ChatThread[];
        };
        assistantMsg = snap.chats[0]!.messages.find((m) => m.role === "assistant");
        if (assistantMsg && !assistantMsg.streaming) break;
      }

      expect(callCount).toBe(2);
      expect(seenPrompts[1]).toContain("SHARED_SCHEMA_ERROR");
      expect(seenPrompts[1]).toContain("only `stage` states take `initial`");
      expect(assistantMsg?.autoRepaired).toBe(true);
      expect(assistantMsg?.content).toContain("Here is a lunch poll:");
      expect(assistantMsg?.content).toContain("FixedPoll");
      expect(assistantMsg?.content).not.toContain("BrokenPoll");
    } finally {
      await server.close();
    }
  });

  it("isolates delivery=oneshot completely (zero mid-turn WS chunks or /api/state leaks) while delivery=stream emits real incremental deltas", async () => {
    let releaseFirstChunk!: () => void;
    let releaseFinish!: () => void;
    let midTurnReady!: () => void;
    let mode: "oneshot" | "stream" = "oneshot";

    const pacedProvider: ModelProvider = {
      name: "oar:antigravity",
      model: "gemini-4-hydrogen",
      async runTurn(ctx) {
        if (mode === "oneshot") {
          ctx.onReasoning?.("Planning complete card...");
          ctx.onChunk("Intro prose\n\n```sprout\nexport const catalogVersion = \"pika@1\";\n");
          midTurnReady();
          await new Promise<void>((r) => {
            releaseFirstChunk = r;
          });
          ctx.onChunk("export default function OneshotCard() { return <Card title=\"Done\">Ready</Card>; }\n```");
          await new Promise<void>((r) => {
            releaseFinish = r;
          });
        } else {
          ctx.onReasoning?.("Thinking live...");
          ctx.onChunk("Part 1 ");
          await new Promise((r) => setTimeout(r, 15));
          ctx.onChunk("Part 2 ");
          await new Promise((r) => setTimeout(r, 15));
          ctx.onChunk("Part 3");
        }
      },
    };

    const server = createPlaygroundServer({
      provider: pacedProvider,
      accessToken: "delivery-secret",
      wsHeartbeatMs: 0,
      autoRepair: false,
    });
    const { url, port } = await server.listen(0);
    const headers = { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" };
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?token=delivery-secret`);
    const wsEvents: Record<string, unknown>[] = [];
    ws.on("message", (raw) => wsEvents.push(JSON.parse(String(raw)) as Record<string, unknown>));

    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      await new Promise((r) => setTimeout(r, 20));
      const state0 = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as { chats: ChatThread[] };
      const chatId = state0.chats[0]!.id;

      // 1. One-shot turn: must NOT emit chunk/reasoning frames or leak partial text via /api/state before done.
      const waitMid = new Promise<void>((r) => {
        midTurnReady = r;
      });
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "oneshot test", delivery: "oneshot", designSystem: "pika" }),
      });
      await waitMid;
      await new Promise((r) => setTimeout(r, 25));

      const midState = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as { chats: ChatThread[] };
      const midMsg = midState.chats[0]!.messages.find((m) => m.role === "assistant")!;
      expect(midMsg.streaming).toBe(true);
      expect(midMsg.delivery).toBe("oneshot");
      expect(midMsg.content).toBe("");
      expect(midMsg.reasoning).toBeUndefined();
      expect(wsEvents.filter((e) => e.type === "chunk" || e.type === "reasoning")).toHaveLength(0);

      // Finish oneshot turn -> complete content + reasoning arrive atomically in `done`.
      releaseFirstChunk();
      await new Promise((r) => setTimeout(r, 15));
      releaseFinish();
      await new Promise((r) => setTimeout(r, 40));

      expect(wsEvents.filter((e) => e.type === "chunk" || e.type === "reasoning")).toHaveLength(0);
      const oneshotDone = wsEvents.find((e) => e.type === "done" && e.id === midMsg.id) as {
        status?: string;
        content?: string;
        reasoning?: string;
      };
      expect(oneshotDone?.status).toBe("done");
      expect(oneshotDone?.content).toContain("OneshotCard");
      expect(oneshotDone?.reasoning).toBe("Planning complete card...");

      // 2. Real streaming turn: emits incremental reasoning + chunk events immediately as tokens arrive.
      wsEvents.length = 0;
      mode = "stream";
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "stream test", delivery: "stream", designSystem: "pika" }),
      });
      await new Promise((r) => setTimeout(r, 90));

      const streamReasonings = wsEvents.filter((e) => e.type === "reasoning");
      const streamChunks = wsEvents.filter((e) => e.type === "chunk") as { delta: string; offset: number }[];
      expect(streamReasonings).toHaveLength(1);
      expect(streamChunks.map((c) => c.delta)).toEqual(["Part 1 ", "Part 2 ", "Part 3"]);
      expect(streamChunks.map((c) => c.offset)).toEqual([0, 7, 14]);
    } finally {
      ws.close();
      await server.close();
    }
  });
});
