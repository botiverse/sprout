import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { SharedSnapshot } from "@sprout-build/protocol";
import { ScriptedProvider } from "../src/server/providers";
import type { ModelProvider, TurnContext } from "../src/server/providers";
import { createPlaygroundServer, projectHistoryForAgent } from "../src/server/server";
import type { ChatThread } from "../src/server/server";
import { extractSproutSegment, parseMessageSegments } from "../src/shared/parseMessage";

describe("@sprout-build/playground server (V2)", () => {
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

      // Voting after stage lock is rejected by @sprout-build/protocol reducer.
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

  it("streams WS hello, heartbeat beat, ping/pong, room message/done sync, and resumable SSE typed parts", async () => {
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
      const sendBody = (await res.json()) as { streamUrl?: string; assistantMessage: { id: string } };
      expect(sendBody.streamUrl).toBe(`/api/chats/${chatId}/messages/${sendBody.assistantMessage.id}/stream`);

      const sseRes = await fetch(`${url}${sendBody.streamUrl}`, {
        headers: { Authorization: "Bearer ws-secret", Accept: "text/event-stream" },
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await sseRes.text();
      expect(sseText).toContain("event: turn.start");
      expect(sseText).toContain("event: part.start");
      expect(sseText).toContain("event: part.delta");
      expect(sseText).toContain("event: turn.done");

      await new Promise((r) => setTimeout(r, 40));
      // WS stays lightweight (room coordination only: no raw token chunk flood).
      expect(events.filter((e) => e.type === "chunk" || e.type === "reasoning")).toHaveLength(0);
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

  it("HttpOnly SameSite=Lax session cookie persists auth across tabs, supports WS/SSE, and blocks cross-site CSRF", async () => {
    const server = createPlaygroundServer({
      provider: new ScriptedProvider(5),
      accessToken: "session-secret-token-xyz",
    });
    const { url } = await server.listen(0);
    const wsBase = url.replace(/^http/, "ws");
    try {
      // 1. Unauthenticated probe reports false with Cache-Control: no-store
      const probe0 = await fetch(`${url}/api/auth/session`);
      expect(probe0.status).toBe(200);
      expect(probe0.headers.get("cache-control")).toBe("no-store");
      expect(await probe0.json()).toEqual({ authenticated: false });

      // 2. Bad token rejected with 401 and no cookie
      const badLogin = await fetch(`${url}/api/auth/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "wrong-token" }),
      });
      expect(badLogin.status).toBe(401);
      expect(badLogin.headers.get("set-cookie")).toBeNull();

      // 3. Cross-origin POST /api/auth/session rejected with 403
      const crossLogin = await fetch(`${url}/api/auth/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ token: "session-secret-token-xyz" }),
      });
      expect(crossLogin.status).toBe(403);

      // 4. Full pasted invite URL (#token=...) accepted & mints HttpOnly SameSite=Lax cookie
      const okLogin = await fetch(`${url}/api/auth/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-Proto": "https",
        },
        body: JSON.stringify({ token: "https://demo.trycloudflare.com/#token=session-secret-token-xyz" }),
      });
      expect(okLogin.status).toBe(200);
      expect(okLogin.headers.get("cache-control")).toBe("no-store");
      const setCookie = okLogin.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("sprout_playground_session=");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Lax");
      expect(setCookie).toContain("Secure");
      expect(setCookie).not.toContain("session-secret-token-xyz");
      const cookiePair = setCookie.split(";")[0]!;

      // 5. Cookie authenticates GET /api/auth/session, GET /api/state, POST /api/chats, POST /api/ws-ticket, and WS
      const probe1 = await fetch(`${url}/api/auth/session`, { headers: { Cookie: cookiePair } });
      expect(await probe1.json()).toEqual({ authenticated: true });

      const stateRes = await fetch(`${url}/api/state`, { headers: { Cookie: cookiePair } });
      expect(stateRes.status).toBe(200);

      const createRes = await fetch(`${url}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ title: "Cookie tab chat" }),
      });
      expect(createRes.status).toBe(201);

      const wsTicketRes = await fetch(`${url}/api/ws-ticket`, {
        method: "POST",
        headers: { Cookie: cookiePair },
      });
      expect(wsTicketRes.status).toBe(200);

      const wsCookie = await new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/api/ws`, ["sprout.v1"], {
          headers: { Cookie: cookiePair },
        });
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });
      wsCookie.close();

      // 6. Cookie-authenticated mutating requests block cross-site CSRF
      const csrfOrigin = await fetch(`${url}/api/chats`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookiePair,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ title: "CSRF" }),
      });
      expect(csrfOrigin.status).toBe(401);

      const csrfFetchSite = await fetch(`${url}/api/chats`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookiePair,
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ title: "CSRF" }),
      });
      expect(csrfFetchSite.status).toBe(401);

      // 7. DELETE /api/auth/session clears the cookie
      const logoutRes = await fetch(`${url}/api/auth/session`, {
        method: "DELETE",
        headers: { Cookie: cookiePair },
      });
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
    } finally {
      await server.close();
    }
  });
});
