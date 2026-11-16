// "Change this interface" on the page (demo/src/chat/target.ts and what uses it): the
// composer's target and when it is let go, the send's body, and, against a real server
// with the page's real connection, log reducer, feeds and host adapter: the owner's block
// gets the new source revision on the same surface with its saved state, and the answer
// never gets a surface (a second live interface) of its own.
import type { FrameResult, StateReceipt } from "@genui/session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSourceStream } from "../../packages/renderer-react/src/sourceStream";
import { EMPTY_CHAT, reduceChat, applySent } from "../../demo/src/chat/chatStore";
import type { ChatState } from "../../demo/src/chat/chatStore";
import { sendFailure } from "../../demo/src/chat/errors";
import { splitMessage } from "../../demo/src/chat/prose";
import { FeedRegistry } from "../../demo/src/chat/surfaceFeed";
import { aboutIndex, attemptAfterSend, blockDraw, canChange, chatSendBody, escapeClearsTarget, resolveTarget, sameAttempt, sendAttempt, targetAfterSend, targetGone, targetOf } from "../../demo/src/chat/target";
import type { BlockDraw, SendAttempt } from "../../demo/src/chat/target";
import { createPaneHost } from "../../demo/src/hostAdapter";
import { ServerConnection, ServerError } from "../../demo/src/serverClient";
import { TODO_SOURCE, TODO_SOURCE_REVISED } from "../src/cannedSources";
import type { ModelProvider } from "../src/provider";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import type { ChatAgentMessage, ChatMessage, ChatSendResponse, ChatUserMessage } from "../src/wire";
import { cleanDirs, tempDir } from "./helpers";

const SCOPE = "channel-generative-ui";
const user = (seq: number, text = "hi"): ChatUserMessage => ({ kind: "user", id: `u_${seq}`, seq, version: 1, at: 1000 + seq, actorId: "viewer:you-abc", clientMessageId: `client-${seq}`, text });
const agent = (seq: number, more: Partial<ChatAgentMessage> = {}): ChatAgentMessage => ({ kind: "agent", id: `a_${seq}`, seq, version: 1, at: 1000 + seq, turnId: `gen_${seq}`, cause: { kind: "generate", userMessageId: `u_${seq - 1}` }, status: "done", text: "", tools: [], delivery: "stream", provider: "scripted", surface: { scopeId: SCOPE, surfaceId: `ui-${seq}`, surfaceGeneration: 1, stateSchemaVersion: 1 }, source: "x", sourceRevision: 1, ...more });
const without = <T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> => {
  const { [key]: _gone, ...rest } = value;
  return rest;
};
/** What each block's place in a message is drawn as, in order. */
const draws = (message: ChatAgentMessage): BlockDraw[] => {
  const open = message.status === "running" || message.status === "queued";
  return splitMessage(message.text, !open).flatMap((segment) => (segment.kind === "block" ? [blockDraw(message, segment)] : []));
};

describe("the composer's target", () => {
  const finished = agent(2);
  const log: ChatMessage[] = [user(1), finished, user(3), agent(4, { status: "running", source: undefined as never, sourceRevision: 0 })];

  it("only a finished interface can be chosen: an agent message with a surface whose source is saved", () => {
    expect(canChange(finished)).toBe(true);
    expect(canChange(agent(2, { status: "cancelled" }))).toBe(true);
    expect(canChange(user(1))).toBe(false);
    expect(canChange(agent(2, { status: "running" }))).toBe(false);
    expect(canChange(without(agent(2), "source") as ChatAgentMessage)).toBe(false);
    // An answer that speaks about another message's interface has none of its own.
    expect(canChange(agent(2, { surface: null }))).toBe(false);
    expect(canChange(undefined)).toBe(false);
  });

  it("is set by a message id and stands for that message while it is a finished interface of this log", () => {
    expect(resolveTarget(log, null)).toBeNull();
    expect(resolveTarget(log, "a_2")).toBe(finished);
    // Still being written, a person's message, an id of no message: no target.
    expect(resolveTarget(log, "a_4")).toBeNull();
    expect(resolveTarget(log, "u_1")).toBeNull();
    expect(resolveTarget(log, "a_9")).toBeNull();
    // The log was replaced by another one (a server started on an empty directory): the id means nothing there.
    let state: ChatState = [{ type: "messages" as const, scopeId: SCOPE, messages: log, logId: "one" }, { type: "hello" as const, scopeId: SCOPE, provider: "scripted", logId: "one" }].reduce(reduceChat, EMPTY_CHAT);
    expect(resolveTarget(state.messages, "a_2")).toBe(finished);
    state = reduceChat(state, { type: "hello", scopeId: SCOPE, provider: "scripted", logId: "two" });
    expect(resolveTarget(state.messages, "a_2")).toBeNull();
  });

  it("is cleared by Escape in the empty textbox only", () => {
    expect(escapeClearsTarget({ key: "Escape" }, "", true)).toBe(true);
    expect(escapeClearsTarget({ key: "Escape" }, "make it blue", true)).toBe(false);
    expect(escapeClearsTarget({ key: "Escape" }, " ", true)).toBe(false);
    expect(escapeClearsTarget({ key: "Escape" }, "", false)).toBe(false);
    expect(escapeClearsTarget({ key: "Escape", isComposing: true }, "", true)).toBe(false);
    expect(escapeClearsTarget({ key: "Enter" }, "", true)).toBe(false);
  });

  it("is let go when its message was sent, kept with the words when the send failed, and dropped when the server says it is gone", () => {
    expect(targetAfterSend("a_2", "a_2", { ok: true })).toBeNull();
    expect(targetAfterSend("a_2", "a_2", { ok: false, status: 0, code: "UNREACHABLE" })).toBe("a_2");
    expect(targetAfterSend("a_2", "a_2", { ok: false, status: 429, code: "LIMIT_EXCEEDED" })).toBe("a_2");
    expect(targetAfterSend("a_2", "a_2", { ok: false })).toBe("a_2");
    expect(targetAfterSend("a_2", "a_2", { ok: false, status: 404, code: "NOT_FOUND" })).toBeNull();
    expect(targetGone("a_2", { ok: false, status: 404, code: "NOT_FOUND" })).toBe(true);
    // A 404 of a send that had no target is not about a target.
    expect(targetGone(null, { ok: false, status: 404, code: "NOT_FOUND" })).toBe(false);
    // Another interface was chosen while the send was out: that choice is the person's and stays.
    expect(targetAfterSend("a_6", "a_2", { ok: true })).toBe("a_6");
    expect(targetAfterSend("a_6", null, { ok: true })).toBe("a_6");
    expect(targetAfterSend(null, null, { ok: true })).toBeNull();
  });

  it("the send's body carries `target` exactly when one is set; the same words about another interface are another message", () => {
    const base = { viewerId: "you-abc", scopeId: SCOPE, clientMessageId: "m-1", text: "make it blue", delivery: "stream" as const };
    expect(chatSendBody({ ...base, targetId: "a_2" })).toEqual({ ...base, target: { messageId: "a_2" } });
    const plain = chatSendBody({ ...base, targetId: null });
    expect(plain).toEqual(base);
    expect("target" in plain).toBe(false);
    expect("targetId" in chatSendBody({ ...base, targetId: "a_2" })).toBe(false);
    expect(sameAttempt({ text: "make it blue", targetId: "a_2" }, "make it blue", "a_2")).toBe(true);
    expect(sameAttempt({ text: "make it blue", targetId: "a_2" }, "make it blue", null)).toBe(false);
    expect(sameAttempt({ text: "make it blue", targetId: "a_2" }, "make it red", "a_2")).toBe(false);
    expect(sameAttempt(null, "make it blue", null)).toBe(false);
  });

  it("a refused target is a toast in plain words", () => {
    expect(sendFailure({ status: 404, code: "NOT_FOUND", message: "target: no message with an interface has this id in this channel" })).toMatchObject({ place: "toast", tone: "warning", title: "Not sent: that interface is not there any more", description: expect.stringContaining("still in the box") });
  });
});

describe("what a block's place in an answer is drawn as", () => {
  const FENCE = (id: string, closed = true) => `Here.\n\n\`\`\`genui id=${id}\nexport default function A() {\n  return <Text>hi</Text>;\n}\n${closed ? "```\nDone.\n" : ""}`;
  const about = (more: Partial<ChatAgentMessage>) => without(agent(6, { cause: { kind: "generate", userMessageId: "u_5", targetMessageId: "a_2" }, surface: null, sourceRevision: 0, ...more }), "source") as ChatAgentMessage;

  it("the message's own interface is its first block, and only that is a live surface", () => {
    expect(draws(agent(2, { text: FENCE("ui-2") }))).toEqual(["surface"]);
    expect(draws(agent(2, { text: FENCE("ui-2", false), status: "running" }))).toEqual(["surface"]);
    expect(draws(agent(2, { text: FENCE("ui-2") + FENCE("ui-2b") }))).toEqual(["surface", "extra"]);
    expect(draws(agent(2, { text: FENCE("ui-2") + FENCE("ui-2b", false), status: "running" }))).toEqual(["surface", "none"]);
  });

  it("an answer to a message sent about an interface: a line while its block is written, the version note when it replaced it, never a surface", () => {
    expect(targetOf(about({}))).toBe("a_2");
    expect(draws(about({ status: "running", text: "On it.\n" }))).toEqual([]);
    expect(draws(about({ status: "running", text: FENCE("ui-2", false) }))).toEqual(["revising"]);
    expect(draws(about({ status: "running", text: FENCE("ui-2") }))).toEqual(["revising"]);
    expect(draws(about({ text: FENCE("ui-2"), revises: { messageId: "a_2", sourceRevision: 2 } }))).toEqual(["revision"]);
    // One note for the answer, whichever of its blocks the server took.
    expect(draws(about({ text: FENCE("ui-7") + FENCE("ui-2"), revises: { messageId: "a_2", sourceRevision: 2 } }))).toEqual(["revision", "none"]);
  });

  it("an answer that ended with a block that did not replace the interface says so; one with words only says nothing", () => {
    expect(draws(about({ text: FENCE("ui-99") }))).toEqual(["unchanged"]);
    expect(draws(about({ text: FENCE("ui-2", false), status: "cancelled" }))).toEqual(["unchanged"]);
    expect(draws(about({ text: FENCE("ui-2", false), status: "failed" }))).toEqual(["unchanged"]);
    expect(draws(about({ text: "It already does that.\n" }))).toEqual([]);
  });

  it("a reply to an action is drawn by the same rule", () => {
    const reply = (more: Partial<ChatAgentMessage>) => without(agent(6, { cause: { kind: "action", actionId: "act_1", action: "reply", label: "Summarize", actorId: "viewer:you-abc", messageId: "a_2", surfaceId: "ui-2" }, surface: null, sourceRevision: 0, ...more }), "source") as ChatAgentMessage;
    expect(draws(reply({ status: "running", text: FENCE("ui-2", false) }))).toEqual(["revising"]);
    expect(draws(reply({ text: FENCE("ui-2"), revises: { messageId: "a_2", sourceRevision: 2 } }))).toEqual(["revision"]);
    expect(draws(reply({ text: FENCE("ui-2") }))).toEqual(["extra"]);
  });

  it("a person's message is about the interface its answer was bound to; before the answer exists, the local echo says it", () => {
    const messages: ChatMessage[] = [user(1), agent(2), user(5), about({ status: "running" }), user(7), agent(8)];
    expect([...aboutIndex(messages)]).toEqual([["u_5", "a_2"]]);
    expect(aboutIndex([user(1), agent(2)]).size).toBe(0);
  });
});

// ---- against a real server ----------------------------------------------------------------

const servers: DemoServer[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of stops.splice(0)) stop();
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 10_000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};
const frame = (frameRevision: number) => ({ status: "ready", frame: { envelope: { sourceRevision: 1, runtimeEpoch: 1, frameRevision } } }) as unknown as FrameResult;

/** One viewer as ChannelView is one: connection, log, feeds; and every send's body as it left the page. */
async function viewer() {
  // The model: canned answers, and for a message about an interface a new version of it,
  // written in small pieces so that readers see it unfinished ("another id": a block that is not that interface's).
  const provider: ModelProvider = {
    name: "scripted",
    model: null,
    async runTurn(request, io) {
      const change = /restyle|another id/.exec(request.prompt ?? "");
      if (request.kind !== "generate" || !change) return new ScriptedProvider().runTurn(request, io);
      const id = change[0] === "restyle" ? request.surfaceId : "ui-99";
      const text = `Restyled.\n\n\`\`\`genui id=${id}\n${TODO_SOURCE_REVISED}\`\`\`\nThat is the new one.\n`;
      for (let i = 0; i < text.length; i += 40) {
        io.text(text.slice(i, i + 40));
        await sleep(2);
      }
    },
  };
  const server = createDemoServer({ dataDir: tempDir(), provider });
  servers.push(server);
  const { url } = await server.listen(0);
  const bodies: Record<string, unknown>[] = [];
  /** How many of the next sends reach the server and are answered, but whose answer never reaches the page. */
  const lose = { answers: 0 };
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (!String(input).endsWith("/api/chat/send")) return realFetch(input, init);
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const answer = await realFetch(input, init);
    if (lose.answers > 0) {
      lose.answers--;
      await answer.arrayBuffer();
      throw new TypeError("the connection broke before the answer arrived");
    }
    return answer;
  });

  const connection = new ServerConnection(url, server.accessToken);
  let streams = 0;
  const registry = new FeedRegistry(() => {
    streams++;
    return createSourceStream();
  });
  let chat = EMPTY_CHAT;
  /** Every copy of every agent message this viewer held, to look at afterwards. */
  const held = new Map<string, ChatAgentMessage[]>();
  const put = (next: ChatState) => {
    if (next === chat) return;
    chat = next;
    registry.sync(chat.messages, chat.epoch);
    for (const m of chat.messages) if (m.kind === "agent" && held.get(m.id)?.at(-1) !== m) held.set(m.id, [...(held.get(m.id) ?? []), m]);
  };
  let live = false;
  stops.push(connection.connect(SCOPE, "you-abc", (event) => put(reduceChat(chat, event)), (status) => void (live = status === "live")));
  await until(() => live && chat.loaded, "the connection");
  let sends = 0;
  const agentOf = (id: string) => chat.messages.find((m): m is ChatAgentMessage => m.kind === "agent" && m.id === id)!;
  /** As ChannelView sends: the body from chatSendBody, the answer into the log; resolves when the turn has ended. */
  const send = async (text: string, targetId: string | null) => {
    const sent = await connection.request<ChatSendResponse>("POST", "/api/chat/send", chatSendBody({ viewerId: "you-abc", scopeId: SCOPE, clientMessageId: `m-test-message-${++sends}`, text, delivery: "stream", targetId }));
    put(applySent(chat, sent));
    await until(() => agentOf(sent.agentMessage.id).status !== "running", `the answer to "${text}"`);
    await server.app.idle();
    return { user: sent.userMessage, answer: agentOf(sent.agentMessage.id) };
  };
  return { server, connection, registry, bodies, lose, held, send, agentOf, put: (sent: ChatSendResponse) => put(applySent(chat, sent)), chat: () => chat, streams: () => streams };
}

describe("a message sent about an interface, as the page sees it (real server, connection, log, feeds, host adapter)", () => {
  it("the owner's block gets the new source revision on the same surface with its saved state; the answer never has a surface of its own", async () => {
    const v = await viewer();
    const first = await v.send("a to-do list", null);
    const owner = first.answer;
    expect(owner).toMatchObject({ status: "done", sourceRevision: 1, source: TODO_SOURCE });
    expect(canChange(owner)).toBe(true);
    expect(v.bodies[0]).not.toHaveProperty("target");
    // Watched while it was written: the stream this viewer saw, one stream handle so far.
    const before = v.registry.input(owner.id);
    expect(before.kind).toBe("stream");
    expect(v.streams()).toBe(1);

    // The owner's surface is mounted (as ChatBlock mounts it) and something is saved in it.
    const identity = owner.surface!;
    const pane = createPaneHost({ connection: v.connection, identity, viewerId: "you-abc", latency: () => 0, log: () => undefined });
    stops.push(() => pane.dispose());
    pane.onResult(frame(1), "finish", { revisionSpace: "authority", sourceRevision: 1 });
    const receipts: StateReceipt[] = [];
    const pushed: StateReceipt[] = [];
    pane.adapters.subscribeState!(identity.surfaceId, (receipt) => pushed.push(receipt));
    // `sourceRevision`: the revision of the program that writes (the session's). The server takes a NEW write only from the revision its message holds.
    const write = (operationId: string, key: string, value: unknown, sourceRevision = 1) => pane.adapters.proposeState!({ type: "proposeState", surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision, operationId, baseRevision: 0, operations: [{ op: "set" as const, key, value: value as never }] }, (r) => receipts.push(r));
    write("w.1", "done", { "Draft the spec": true });
    await until(() => receipts.length === 1, "the write");
    expect(receipts[0]).toMatchObject({ type: "accepted", revision: 1 });

    // "Change this interface" on the owner, then the message.
    expect(resolveTarget(v.chat().messages, owner.id)).toBe(owner);
    const second = await v.send("restyle it", owner.id);
    expect(v.bodies[1]).toMatchObject({ text: "restyle it", target: { messageId: owner.id } });
    expect(second.answer.cause).toEqual({ kind: "generate", userMessageId: second.user.id, targetMessageId: owner.id });
    expect(second.answer).toMatchObject({ status: "done", surface: null, revises: { messageId: owner.id, sourceRevision: 2 } });
    expect(second.answer.source).toBeUndefined();

    // The owner: version 2 of the source, the SAME surface (ChatBlock's key: no new mount, no new coordinator).
    const revised = v.agentOf(owner.id);
    expect(revised).toMatchObject({ sourceRevision: 2, source: TODO_SOURCE_REVISED });
    expect(revised.surface).toEqual(identity);
    expect(v.registry.input(owner.id)).toEqual({ kind: "source", source: TODO_SOURCE_REVISED, sourceRevision: 2 });
    expect(canChange(revised)).toBe(true);
    // What was saved in it is there, and the pane that was mounted all along goes on writing on it.
    expect(v.server.app.read("viewer:test", identity)).toMatchObject({ revision: 1, state: { done: { "Draft the spec": true } } });
    // A write the OLD program (revision 1) makes now is refused, and changes nothing...
    write("w.stale", "note", "from the old version");
    await until(() => receipts.length === 2, "a write of the old version");
    expect(receipts[1]).toMatchObject({ type: "denied", code: "STALE_EVENT" });
    expect(v.server.app.read("viewer:test", identity)).toMatchObject({ revision: 1, state: { done: { "Draft the spec": true } } });
    // ...and the new program's (revision 2, as the page's frame of the new source says) is taken.
    pane.onResult({ status: "ready", frame: { envelope: { sourceRevision: 2, runtimeEpoch: 1, frameRevision: 2 } } } as unknown as FrameResult, "finish", { revisionSpace: "authority", sourceRevision: 2 });
    write("w.2", "note", "after the new version", 2);
    await until(() => receipts.length === 3, "a write after the new version");
    expect(receipts[2]).toMatchObject({ type: "accepted", revision: 2, state: { done: { "Draft the spec": true }, note: "after the new version" } });

    // The answer's row, in every copy this viewer ever held of it: never a surface, no feed, no stream handle.
    const copies = v.held.get(second.answer.id)!;
    expect(copies.length).toBeGreaterThan(3);
    expect(copies.every((m) => m.surface === null)).toBe(true);
    const drawn = copies.flatMap(draws);
    expect(drawn).not.toContain("surface");
    expect(new Set(drawn)).toEqual(new Set(["revising", "revision"]));
    expect(draws(second.answer)).toEqual(["revision"]);
    expect(v.registry.input(second.answer.id)).toEqual({ kind: "none" });
    expect(v.streams()).toBe(1);
    // The person's message says what it was about, for every viewer of the log.
    expect([...aboutIndex(v.chat().messages)]).toEqual([[second.user.id, owner.id]]);
    // Sent: the composer lets go of the target.
    expect(targetAfterSend(owner.id, owner.id, { ok: true })).toBeNull();
  });

  it("an answer whose block is not that interface's changes nothing and says so; a target the server does not have is refused, and dropped", async () => {
    const v = await viewer();
    const owner = (await v.send("a to-do list", null)).answer;
    const other = await v.send("another id please", owner.id);
    expect(other.answer).toMatchObject({ status: "done", surface: null });
    expect(other.answer.revises).toBeUndefined();
    expect(draws(other.answer)).toEqual(["unchanged"]);
    expect(v.held.get(other.answer.id)!.flatMap(draws)).not.toContain("surface");
    expect(v.agentOf(owner.id)).toMatchObject({ sourceRevision: 1, source: TODO_SOURCE });
    expect(v.registry.input(other.answer.id)).toEqual({ kind: "none" });
    expect(v.streams()).toBe(1);

    // A target that is not an interface of this channel: the answer above (it has none), and an id of nothing.
    const count = v.chat().messages.length;
    for (const targetId of [other.answer.id, "a_404"]) {
      expect(resolveTarget(v.chat().messages, targetId)).toBeNull();
      const error = await v.connection.request("POST", "/api/chat/send", chatSendBody({ viewerId: "you-abc", scopeId: SCOPE, clientMessageId: `m-test-refused-${targetId}`, text: "change it", delivery: "stream", targetId })).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(ServerError);
      const outcome = { ok: false as const, status: (error as ServerError).status, code: (error as ServerError).code };
      expect(outcome).toEqual({ ok: false, status: 404, code: "NOT_FOUND" });
      expect(targetGone(targetId, outcome)).toBe(true);
      expect(targetAfterSend(targetId, targetId, outcome)).toBeNull();
      expect(sendFailure(error as ServerError)).toMatchObject({ place: "toast", title: "Not sent: that interface is not there any more" });
    }
    await sleep(50);
    expect(v.chat().messages.length).toBe(count);
  });
});

describe("a send that is tried again (real server; the bodies as they left the page)", () => {
  it("accepted, the answer lost, the Streaming switch turned, sent again: the same id and the first delivery, answered as a duplicate, never 409; the switch counts for the next new message", async () => {
    const v = await viewer();
    let ids = 0;
    const newId = () => `m-test-attempt-${++ids}`;
    /** As ChannelView's send: the attempt from what is held, its body, and what is held afterwards. */
    let held: SendAttempt | null = null;
    const send = async (text: string, targetId: string | null, switchIs: "stream" | "oneshot") => {
      const attempt = sendAttempt(held, text, targetId, switchIs, newId);
      held = attempt;
      const result = await v.connection.request<ChatSendResponse>("POST", "/api/chat/send", chatSendBody({ viewerId: "you-abc", scopeId: SCOPE, clientMessageId: attempt.id, text: attempt.text, delivery: attempt.delivery, targetId: attempt.targetId })).then((sent) => ({ sent, error: null }), (error: ServerError) => ({ sent: null, error }));
      held = attemptAfterSend(attempt, result.sent ? { ok: true } : { ok: false, status: result.error.status, code: result.error.code });
      if (result.sent) v.put(result.sent);
      return { attempt, ...result };
    };

    // The server takes the message and starts its turn; the page never hears of it.
    v.lose.answers = 1;
    const first = await send("a to-do list", null, "stream");
    expect(first.error).toMatchObject({ status: 0, code: "UNREACHABLE" });
    expect(held).toBe(first.attempt);
    // The person turns "Streaming" off and sends the same words again.
    const again = await send("a to-do list", null, "oneshot");
    expect(again.error).toBeNull();
    expect(again.attempt).toBe(first.attempt);
    expect(again.sent).toMatchObject({ duplicate: true, userMessage: { text: "a to-do list", clientMessageId: "m-test-attempt-1" }, agentMessage: { delivery: "stream" } });
    expect(held).toBeNull();
    // The two bodies as they left the page: the same message in every field.
    expect(v.bodies).toHaveLength(2);
    expect(v.bodies[0]).toEqual({ viewerId: "you-abc", scopeId: SCOPE, clientMessageId: "m-test-attempt-1", text: "a to-do list", delivery: "stream" });
    expect(v.bodies[1]).toEqual(v.bodies[0]);
    // One message and one answer, one turn.
    await until(() => v.agentOf(again.sent!.agentMessage.id)?.status === "done", "the answer");
    await v.server.app.idle();
    expect(v.chat().messages.map((m) => m.kind)).toEqual(["user", "agent"]);

    // The next NEW message is sent as the switch says now, under a new id.
    const next = await send("a checklist", null, "oneshot");
    expect(next.error).toBeNull();
    expect(v.bodies[2]).toMatchObject({ clientMessageId: "m-test-attempt-2", text: "a checklist", delivery: "oneshot" });
    expect(next.sent).toMatchObject({ duplicate: false, agentMessage: { delivery: "oneshot" } });
    await until(() => v.agentOf(next.sent!.agentMessage.id)?.status === "done", "the second answer");
    await v.server.app.idle();

    // What the rule prevents: the same id with the other delivery is refused by the server.
    const refused = await v.connection.request("POST", "/api/chat/send", chatSendBody({ viewerId: "you-abc", scopeId: SCOPE, clientMessageId: "m-test-attempt-1", text: "a to-do list", delivery: "oneshot", targetId: null })).then(() => null, (e: ServerError) => e);
    expect(refused).toMatchObject({ status: 409, code: "ID_REUSED" });
    // Were it ever to happen, the attempt is given up, so the words go out as a new message.
    expect(attemptAfterSend(first.attempt, { ok: false, status: 409, code: "ID_REUSED" })).toBeNull();
    expect(v.chat().messages).toHaveLength(4);
  });

  it("the attempt's rule: same words about the same interface are a retry with the frozen delivery; other words, another interface or a known end are a new message", () => {
    let n = 0;
    const newId = () => `m-${++n}`;
    const first = sendAttempt(null, "make it blue", "a_2", "stream", newId);
    expect(first).toEqual({ id: "m-1", text: "make it blue", targetId: "a_2", delivery: "stream" });
    expect(sendAttempt(first, "make it blue", "a_2", "oneshot", newId)).toBe(first);
    expect(sendAttempt(first, "make it red", "a_2", "oneshot", newId)).toEqual({ id: "m-2", text: "make it red", targetId: "a_2", delivery: "oneshot" });
    expect(sendAttempt(first, "make it blue", null, "oneshot", newId)).toEqual({ id: "m-3", text: "make it blue", targetId: null, delivery: "oneshot" });
    // No answer, or a limit: its end is not known or not final, the next send of it is a retry.
    expect(attemptAfterSend(first, { ok: false, status: 0, code: "UNREACHABLE" })).toBe(first);
    expect(attemptAfterSend(first, { ok: false, status: 429, code: "LIMIT_EXCEEDED" })).toBe(first);
    expect(attemptAfterSend(first, { ok: false })).toBe(first);
    // Sent, or refused for good under this id: over.
    expect(attemptAfterSend(first, { ok: true })).toBeNull();
    expect(attemptAfterSend(first, { ok: false, status: 404, code: "NOT_FOUND" })).toBeNull();
    expect(attemptAfterSend(first, { ok: false, status: 409, code: "ID_REUSED" })).toBeNull();
  });
});
