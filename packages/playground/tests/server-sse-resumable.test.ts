import { describe, expect, it } from "vitest";
import { SseLineParser, decodeSseSproutEvent } from "@sprout/protocol/stream";
import type { SproutStreamEvent } from "@sprout/protocol/stream";
import type { ModelProvider } from "../src/server/providers";
import { createPlaygroundServer } from "../src/server/server";
import type { ChatThread } from "../src/server/server";
import { applyChatStreamEvent, mergeChatsSnapshot, upsertChatMessage } from "../src/web/chat/chatSync";
import type { WireChat } from "../src/web/chat/chatSync";

function decodeAllSse(text: string): SproutStreamEvent[] {
  const parser = new SseLineParser();
  const out: SproutStreamEvent[] = [];
  for (const frame of [...parser.push(text), ...parser.finish()]) {
    const ev = decodeSseSproutEvent(frame);
    if (ev) out.push(ev);
  }
  return out;
}

describe("@sprout/playground resumable HTTP SSE + typed parts", () => {
  it("supports mid-stream Last-Event-ID cursor resumption with zero lost or duplicated deltas, typed sprout separation, and mid-stream stop", async () => {
    let releasePhase2!: () => void;
    let phase1Ready!: () => void;
    const phase1Wait = new Promise<void>((r) => {
      phase1Ready = r;
    });
    const phase2Wait = new Promise<void>((r) => {
      releasePhase2 = r;
    });

    const phasedProvider: ModelProvider = {
      name: "oar:antigravity",
      model: "gemini-4-neon",
      async runTurn(ctx) {
        ctx.onReasoning?.("Designing layout...");
        ctx.onChunk("Here is your live card:\n```sprout\n");
        ctx.onChunk('export default function LiveCard() {\n  return <Card title="');
        phase1Ready();
        await phase2Wait;
        if (ctx.signal.aborted) return;
        ctx.onChunk('Resumed Card">Synced!</Card>;\n}\n```');
      },
    };

    const server = createPlaygroundServer({
      provider: phasedProvider,
      accessToken: "sse-secret",
      wsHeartbeatMs: 0,
      autoRepair: false,
    });
    const { url } = await server.listen(0);
    const headers = { Authorization: "Bearer sse-secret", "Content-Type": "application/json" };

    try {
      // Unauthenticated SSE must be rejected with 401.
      const unauth = await fetch(`${url}/api/chats/c1/messages/m1/stream`);
      expect(unauth.status).toBe(401);

      const state0 = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as { chats: ChatThread[] };
      const chatId = state0.chats[0]!.id;

      const sendBody = (await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "stream a card", delivery: "stream", designSystem: "pika" }),
      }).then((r) => r.json())) as {
        streamUrl: string;
        userMessage: ChatThread["messages"][number];
        assistantMessage: ChatThread["messages"][number];
      };

      await phase1Wait;
      await new Promise((r) => setTimeout(r, 20));

      // Client 1 connects mid-turn, reads Phase 1 events, then disconnects (simulating page reload / network drop).
      const ac1 = new AbortController();
      const res1 = await fetch(`${url}${sendBody.streamUrl}`, {
        headers: { Authorization: "Bearer sse-secret", Accept: "text/event-stream" },
        signal: ac1.signal,
      });
      expect(res1.status).toBe(200);
      expect(res1.headers.get("content-type")).toContain("text/event-stream");
      expect(res1.headers.get("x-accel-buffering")).toBe("no");

      const reader1 = res1.body!.getReader();
      const dec1 = new TextDecoder();
      const parser1 = new SseLineParser();
      const firstBatch: SproutStreamEvent[] = [];
      while (true) {
        const { done, value } = await reader1.read();
        if (done) break;
        for (const frame of parser1.push(dec1.decode(value, { stream: true }))) {
          const ev = decodeSseSproutEvent(frame);
          if (ev) firstBatch.push(ev);
        }
        if (firstBatch.some((e) => e.type === "part.delta" && e.kind === "sprout")) {
          ac1.abort();
          break;
        }
      }
      reader1.releaseLock();

      const cursorAfterDrop = firstBatch.at(-1)!.seq;
      expect(cursorAfterDrop).toBeGreaterThanOrEqual(4);

      // Build client state from Phase 1 events.
      let clientChats: WireChat[] = [
        {
          id: chatId,
          title: "stream a card",
          designSystem: "pika",
          messages: [sendBody.userMessage, sendBody.assistantMessage],
          cardSnapshots: {},
          createdAt: 1,
          updatedAt: 1,
        },
      ];
      for (const ev of firstBatch) {
        clientChats = applyChatStreamEvent(clientChats, chatId, sendBody.assistantMessage.id, ev);
      }

      // Release Phase 2 while client is disconnected, then reconnect with Last-Event-ID.
      releasePhase2();
      await new Promise((r) => setTimeout(r, 30));

      const res2 = await fetch(`${url}${sendBody.streamUrl}`, {
        headers: {
          Authorization: "Bearer sse-secret",
          Accept: "text/event-stream",
          "Last-Event-ID": String(cursorAfterDrop),
        },
      });
      expect(res2.status).toBe(200);
      const secondBatch = decodeAllSse(await res2.text());
      expect(secondBatch.length).toBeGreaterThan(0);
      expect(secondBatch.every((e) => e.seq > cursorAfterDrop)).toBe(true);
      expect(secondBatch.at(-1)?.type).toBe("turn.done");

      for (const ev of secondBatch) {
        clientChats = applyChatStreamEvent(clientChats, chatId, sendBody.assistantMessage.id, ev);
      }

      const finalMsg = clientChats[0]!.messages.find((m) => m.id === sendBody.assistantMessage.id)!;
      expect(finalMsg.streaming).toBe(false);
      expect(finalMsg.status).toBe("done");
      expect(finalMsg.reasoning).toBe("Designing layout...");
      const sproutPart = finalMsg.parts?.find((p) => p.kind === "sprout");
      expect(sproutPart).toMatchObject({
        kind: "sprout",
        surfaceId: `${sendBody.assistantMessage.id}-1`,
        closed: true,
      });
      expect(sproutPart?.content).toBe('export default function LiveCard() {\n  return <Card title="Resumed Card">Synced!</Card>;\n}');

      // Verify upsertChatMessage does not regress ahead streamSeq or resurrect streaming.
      const staleUpsert = upsertChatMessage(clientChats, chatId, {
        ...sendBody.assistantMessage,
        content: "",
        streaming: true,
        status: "streaming",
        streamSeq: 1,
        streamEpoch: 1,
      });
      expect(staleUpsert[0]!.messages.find((m) => m.id === sendBody.assistantMessage.id)?.streaming).toBe(false);

      // Verify mergeChatsSnapshot also preserves terminal SSE state against a stale snapshot.
      const staleSnapshot = mergeChatsSnapshot(clientChats, [
        {
          ...clientChats[0]!,
          messages: [
            sendBody.userMessage,
            {
              ...sendBody.assistantMessage,
              content: "",
              streaming: true,
              status: "streaming",
              streamSeq: 1,
              streamEpoch: 1,
            },
          ],
        },
      ]);
      expect(staleSnapshot[0]!.messages.find((m) => m.id === sendBody.assistantMessage.id)?.streaming).toBe(false);

      // Verify a newer streamEpoch (manual repair) cleanly transitions back to streaming.
      const repairUpsert = upsertChatMessage(clientChats, chatId, {
        ...finalMsg,
        streaming: true,
        status: "streaming",
        streamSeq: 1,
        streamEpoch: 2,
      });
      const repairedMsg = repairUpsert[0]!.messages.find((m) => m.id === sendBody.assistantMessage.id)!;
      expect(repairedMsg.streaming).toBe(true);
      expect(repairedMsg.streamEpoch).toBe(2);
      expect(repairedMsg.streamSeq).toBe(1);

      // Reconnecting with Last-Event-ID >= turn.done seq must still emit a clean turn.done
      // so SSE clients terminate instead of looping on an empty EOF.
      const doneSeq = secondBatch.at(-1)!.seq;
      const res3 = await fetch(`${url}${sendBody.streamUrl}`, {
        headers: {
          Authorization: "Bearer sse-secret",
          Accept: "text/event-stream",
          "Last-Event-ID": String(doneSeq),
        },
      });
      expect(res3.status).toBe(200);
      const thirdBatch = decodeAllSse(await res3.text());
      expect(thirdBatch.at(-1)?.type).toBe("turn.done");
    } finally {
      await server.close();
    }
  });

  it("emits atomic part.replace over SSE during silent auto-repair and isolates delivery=oneshot SSE", async () => {
    let call = 0;
    const provider: ModelProvider = {
      name: "oar:antigravity",
      model: "gemini-4-neon",
      async runTurn(ctx) {
        call += 1;
        if (call === 1) {
          ctx.onChunk('Intro\n```sprout\nexport const shared = { x: { kind: "list", initial: ["bad"] } };\nexport default function Bad() { return <div />; }\n```');
        } else if (call === 2) {
          ctx.onChunk('```sprout\nexport default function Good() { return <Card title="Fixed">OK</Card>; }\n```');
        } else {
          ctx.onChunk("Oneshot full text");
        }
      },
    };

    const server = createPlaygroundServer({
      provider,
      accessToken: "repair-sse",
      wsHeartbeatMs: 0,
      autoRepair: true,
    });
    const { url } = await server.listen(0);
    const headers = { Authorization: "Bearer repair-sse", "Content-Type": "application/json" };

    try {
      const state = (await fetch(`${url}/api/state`, { headers }).then((r) => r.json())) as { chats: ChatThread[] };
      const chatId = state.chats[0]!.id;

      const send = (await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "repair me", delivery: "stream", designSystem: "pika" }),
      }).then((r) => r.json())) as { streamUrl: string };

      const events = decodeAllSse(
        await fetch(`${url}${send.streamUrl}`, {
          headers: { Authorization: "Bearer repair-sse", Accept: "text/event-stream" },
        }).then((r) => r.text()),
      );

      expect(events.some((e) => e.type === "part.replace" && e.kind === "sprout" && e.content.includes("Good()"))).toBe(true);
      const done = events.at(-1);
      expect(done?.type).toBe("turn.done");
      if (done?.type === "turn.done") {
        expect(done.autoRepaired).toBe(true);
        expect(done.content).toContain("Good()");
        expect(done.content).not.toContain("Bad()");
      }

      // Oneshot delivery: SSE must emit ONLY turn.start + turn.done (zero mid-turn part.* deltas).
      const sendOneshot = (await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "oneshot me", delivery: "oneshot", designSystem: "pika" }),
      }).then((r) => r.json())) as { streamUrl: string };

      const oneshotEvents = decodeAllSse(
        await fetch(`${url}${sendOneshot.streamUrl}`, {
          headers: { Authorization: "Bearer repair-sse", Accept: "text/event-stream" },
        }).then((r) => r.text()),
      );
      expect(oneshotEvents.map((e) => e.type)).toEqual(["turn.start", "turn.done"]);
      expect(oneshotEvents[1]?.type === "turn.done" ? oneshotEvents[1].content : "").toBe("Oneshot full text");
    } finally {
      await server.close();
    }
  });
});
