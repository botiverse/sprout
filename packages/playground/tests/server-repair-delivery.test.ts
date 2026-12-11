import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { SharedSnapshot } from "@sprout-build/protocol";
import { OAR_CLAUDE_LOCKED_LAUNCH_ARGS } from "../src/server/providers";
import type { ModelOption, ModelProvider, TurnContext } from "../src/server/providers";
import { createPlaygroundServer, deriveChatTitle } from "../src/server/server";
import type { ChatThread } from "../src/server/server";
import { replaceSproutSegment } from "../src/shared/parseMessage";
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
          ctx.onChunk("Intro prose\n\n```sprout\n");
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

      // 2. Real streaming turn: emits sequenced typed reasoning + text part deltas over HTTP SSE.
      wsEvents.length = 0;
      mode = "stream";
      const streamSend = (await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "stream test", delivery: "stream", designSystem: "pika" }),
      }).then((r) => r.json())) as { streamUrl: string };
      const sseBody = await fetch(`${url}${streamSend.streamUrl}`, {
        headers: { Authorization: "Bearer delivery-secret", Accept: "text/event-stream" },
      }).then((r) => r.text());

      const ssePayloads = sseBody
        .split("\n\n")
        .map((block) => block.split("\n").find((l) => l.startsWith("data: "))?.slice(6))
        .filter((d): d is string => Boolean(d))
        .map((d) => JSON.parse(d) as Record<string, unknown>);
      const reasoningDeltas = ssePayloads.filter((e) => e.type === "part.delta" && e.kind === "reasoning");
      const textDeltas = ssePayloads.filter((e) => e.type === "part.delta" && e.kind === "text");
      expect(reasoningDeltas).toHaveLength(1);
      expect(reasoningDeltas[0]!.delta).toBe("Thinking live...");
      expect(textDeltas.map((c) => c.delta)).toEqual(["Part 1 ", "Part 2 ", "Part 3"]);
      expect(textDeltas.map((c) => c.offset)).toEqual([0, 7, 14]);
      expect(ssePayloads.at(-1)?.type).toBe("turn.done");
      expect(wsEvents.filter((e) => e.type === "chunk" || e.type === "reasoning")).toHaveLength(0);
    } finally {
      ws.close();
      await server.close();
    }
  });
});
