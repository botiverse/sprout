// The timeline's rows (demo/src/chat/chatStore.ts, timeline): the log's messages and the
// local echo of what this viewer has just sent. From the send to the finished answer there
// is no state in which the person's row or the answer's row is missing, and each keeps
// its key, so the echo's rows become the log's rows (an update, not a remount). Checked
// over every order the server's events and the send's answer can come in, and over the
// real order of a real server. Also: the composer's hold when the log is replaced (target.ts).
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_CHAT, applySent, pendingSend, reduceChat, timeline } from "../../demo/src/chat/chatStore";
import type { ChatState, PendingSend, TimelineRow } from "../../demo/src/chat/chatStore";
import { choiceAfterSend, holdAfterLogChange, resolveChoice, sendAttempt } from "../../demo/src/chat/target";
import { ServerConnection } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import type { ChatAgentMessage, ChatSendResponse, ChatUserMessage, ServerEvent } from "../src/wire";
import { cleanDirs, tempDir } from "./helpers";

const SCOPE = "channel-generative-ui";
const ME = "you-abc";
const user = (seq: number, clientMessageId: string, actorId = `viewer:${ME}`): ChatUserMessage => ({ kind: "user", id: `u_${seq}`, seq, version: 1, at: 1000 + seq, actorId, clientMessageId, text: "a to-do list" });
const agent = (seq: number, userMessageId: string, more: Partial<ChatAgentMessage> = {}): ChatAgentMessage => ({ kind: "agent", id: `a_${seq}`, seq, version: 1, at: 1000 + seq, turnId: `gen_${seq}`, cause: { kind: "generate", userMessageId }, status: "running", text: "", tools: [], delivery: "stream", provider: "scripted", surface: { scopeId: SCOPE, surfaceId: `ui-${seq}`, surfaceGeneration: 1, stateSchemaVersion: 1 }, sourceRevision: 0, ...more });
const hello: ServerEvent = { type: "hello", scopeId: SCOPE, provider: "scripted", logId: "one" };
const whole = (message: ChatUserMessage | ChatAgentMessage): ServerEvent => ({ type: "message", scopeId: SCOPE, message });
const show = (rows: readonly TimelineRow[]) => rows.map((row) => `${row.message.kind}:${row.message.id}${row.echo ? ":echo" : ""}`);
const keys = (rows: readonly TimelineRow[]) => rows.map((row) => row.key);

describe("the timeline: the log and the local echo", () => {
  const echo = pendingSend("m-1", "a to-do list", ME, "stream", null, 5000);
  const U = user(1, "m-1");
  const A = agent(2, "u_1");
  const KEYS = [`0:u:viewer:${ME}:m-1`, `0:a:viewer:${ME}:m-1`];

  it("the echo's two rows are there at once, keyed by the sender's own id of the message", () => {
    const rows = timeline(reduceChat(EMPTY_CHAT, hello), [echo]);
    expect(show(rows)).toEqual(["user:pending-u-m-1:echo", "agent:pending-a-m-1:echo"]);
    expect(keys(rows)).toEqual(KEYS);
  });

  it("the person's message arrives before the answer: the answer's row is still the echo's, under the same key; then the log's", () => {
    let chat = reduceChat(EMPTY_CHAT, hello);
    chat = reduceChat(chat, whole(U));
    // The moment that used to have no agent row at all.
    let rows = timeline(chat, [echo]);
    expect(show(rows)).toEqual(["user:u_1", "agent:pending-a-m-1:echo"]);
    expect(keys(rows)).toEqual(KEYS);
    chat = reduceChat(chat, whole(A));
    rows = timeline(chat, [echo]);
    expect(show(rows)).toEqual(["user:u_1", "agent:a_2"]);
    expect(keys(rows)).toEqual(KEYS);
    // The send's answer ends the echo: nothing changes any more.
    expect(keys(timeline(chat, []))).toEqual(KEYS);
    expect(show(timeline(chat, []))).toEqual(["user:u_1", "agent:a_2"]);
  });

  it("in every order of the two events, the send's answer and the end of the echo: always exactly the pair, always the same two keys", () => {
    const sent: ChatSendResponse = { userMessage: U, agentMessage: A, duplicate: false };
    type Step = (state: { chat: ChatState; pending: PendingSend[] }) => { chat: ChatState; pending: PendingSend[] };
    const steps: Record<string, Step> = {
      user: (s) => ({ ...s, chat: reduceChat(s.chat, whole(U)) }),
      agent: (s) => ({ ...s, chat: reduceChat(s.chat, whole(A)) }),
      text: (s) => ({ ...s, chat: reduceChat(s.chat, { type: "message-text", scopeId: SCOPE, messageId: "a_2", offset: 0, text: "Here." }) }),
      // As ChannelView's send does when the request is answered: the two messages, and the echo is over (one update).
      answer: (s) => ({ chat: applySent(s.chat, sent), pending: [] }),
    };
    // The server publishes the person's message before the answer; the HTTP answer may come anywhere.
    const orders = [["user", "agent", "text", "answer"], ["user", "agent", "answer", "text"], ["user", "answer", "agent", "text"], ["answer", "user", "agent", "text"]];
    for (const order of orders) {
      let state = { chat: reduceChat(EMPTY_CHAT, hello), pending: [echo] };
      expect(keys(timeline(state.chat, state.pending))).toEqual(KEYS);
      for (const name of order) {
        state = steps[name]!(state);
        const rows = timeline(state.chat, state.pending);
        expect(keys(rows), `${order.join(" > ")} at ${name}`).toEqual(KEYS);
        expect(rows.map((row) => row.message.kind)).toEqual(["user", "agent"]);
      }
      expect(show(timeline(state.chat, state.pending))).toEqual(["user:u_1", "agent:a_2"]);
    }
  });

  it("earlier messages keep their place; another viewer's message with the same client id is not this echo's; a failed send takes the echo away", () => {
    let chat = [hello, whole(user(1, "m-0")), whole(agent(2, "u_1", { status: "done" }))].reduce(reduceChat, EMPTY_CHAT);
    const next = pendingSend("m-1", "again", ME, "stream", "a_2", 5000);
    expect(show(timeline(chat, [next]))).toEqual(["user:u_1", "agent:a_2", "user:pending-u-m-1:echo", "agent:pending-a-m-1:echo"]);
    // The echo says what it is about before the answer exists.
    expect(next.agent.cause).toEqual({ kind: "generate", userMessageId: "pending-u-m-1", targetMessageId: "a_2" });
    chat = reduceChat(chat, whole(user(3, "m-1", "viewer:mate-xyz")));
    expect(show(timeline(chat, [next]))).toEqual(["user:u_1", "agent:a_2", "user:u_3", "user:pending-u-m-1:echo", "agent:pending-a-m-1:echo"]);
    expect(new Set(keys(timeline(chat, [next]))).size).toBe(5);
    expect(show(timeline(chat, []))).toEqual(["user:u_1", "agent:a_2", "user:u_3"]);
  });

  it("another log is other rows: the epoch is in every key", () => {
    const one = [{ type: "messages" as const, scopeId: SCOPE, messages: [U, A], logId: "one" }, hello].reduce(reduceChat, EMPTY_CHAT);
    const two = [{ type: "messages" as const, scopeId: SCOPE, messages: [U, A], logId: "two" }, { ...hello, logId: "two" }].reduce(reduceChat, one);
    expect(two.epoch).toBe(one.epoch + 1);
    for (const key of keys(timeline(two, []))) expect(keys(timeline(one, []))).not.toContain(key);
    // A reply to an action is keyed by its own id.
    const reply = agent(3, "", { cause: { kind: "action", actionId: "act_1", action: "reply", label: "Summarize", actorId: "viewer:x", messageId: "a_2", surfaceId: "ui-2" }, surface: null });
    expect(keys(timeline(reduceChat(one, whole(reply)), [])).at(-1)).toBe("0:a_3");
  });
});

describe("the composer's hold when the log is replaced", () => {
  const log = (epoch: number, source: string) => ({ epoch, messages: [user(1, "m-0"), agent(2, "u_1", { status: "done", source, sourceRevision: 1 })] });

  it("a choice is of the log it was made in: the same id in another log is not chosen", () => {
    const choice = { messageId: "a_2", epoch: 0 };
    expect(resolveChoice(log(0, "old"), choice)?.source).toBe("old");
    expect(resolveChoice(log(1, "new"), choice)).toBeNull();
    expect(resolveChoice(log(1, "new"), { messageId: "a_2", epoch: 1 })?.source).toBe("new");
    expect(resolveChoice(log(0, "old"), null)).toBeNull();
  });

  it("on a log change the choice and the retry identity go at once and the person is told; without a choice there is nothing to tell", () => {
    const attempt = sendAttempt(null, "make it blue", "a_2", "stream", () => "m-1");
    expect(holdAfterLogChange({ messageId: "a_2", epoch: 0 }, attempt, 1)).toEqual({ choice: null, attempt: null, lost: true });
    expect(holdAfterLogChange({ messageId: "a_2", epoch: 0 }, null, 1)).toEqual({ choice: null, attempt: null, lost: true });
    // A send about an interface was out (its target was already let go of, or is still held): told too.
    expect(holdAfterLogChange(null, attempt, 1)).toEqual({ choice: null, attempt: null, lost: true });
    // Plain words on their way, or nothing at all: the retry identity goes, nothing is said.
    expect(holdAfterLogChange(null, sendAttempt(null, "hello", null, "stream", () => "m-2"), 1)).toEqual({ choice: null, attempt: null, lost: false });
    expect(holdAfterLogChange(null, null, 1)).toEqual({ choice: null, attempt: null, lost: false });
  });

  it("the end of a send never puts a target back and never touches a choice made since", () => {
    const old = { messageId: "a_2", epoch: 0 };
    const fresh = { messageId: "a_2", epoch: 1 };
    // Dropped by the log change while the send was out: stays dropped, whatever the answer.
    expect(choiceAfterSend(null, old, { ok: true })).toBeNull();
    expect(choiceAfterSend(null, old, { ok: false, status: 409, code: "LOG_REPLACED" })).toBeNull();
    expect(choiceAfterSend(null, old, { ok: false, status: 0 })).toBeNull();
    // The same message id chosen again in the new log is another choice: kept.
    expect(choiceAfterSend(fresh, old, { ok: true })).toBe(fresh);
    expect(choiceAfterSend(fresh, old, { ok: false, status: 404, code: "NOT_FOUND" })).toBe(fresh);
    // The choice the send went out with: let go when sent or gone, kept when the send failed.
    expect(choiceAfterSend(old, { ...old }, { ok: true })).toBeNull();
    expect(choiceAfterSend(old, { ...old }, { ok: false, status: 404, code: "NOT_FOUND" })).toBeNull();
    expect(choiceAfterSend(old, { ...old }, { ok: false, status: 0 })).toBe(old);
  });
});

// ---- a real server's own order of events ---------------------------------------------------

const servers: DemoServer[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 8000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};

describe("the timeline over a real server's events", () => {
  for (const transport of ["ws", "poll"] as const) {
    it(`${transport}: after every single event and after the send's answer, the pair is there under the same two keys`, async () => {
      const server = createDemoServer({ dataDir: tempDir(), provider: new ScriptedProvider({ chunkSize: 30, delayMs: 2 }) });
      servers.push(server);
      const { url } = await server.listen(0);
      const connection = new ServerConnection(url, server.accessToken, { transport });
      let chat = EMPTY_CHAT;
      let pending: PendingSend[] = [];
      /** The rows after every change, one entry per state the view would draw. */
      const states: TimelineRow[][] = [];
      const draw = () => void states.push(timeline(chat, pending));
      let live = false;
      stops.push(connection.connect(SCOPE, ME, (event) => {
        const next = reduceChat(chat, event);
        if (next === chat) return;
        chat = next;
        if (pending.length || states.length) draw();
      }, (status) => void (live = status === "live")));
      await until(() => live && chat.loaded, "the connection");

      const attempt = sendAttempt(null, "a to-do list", null, "stream", () => "m-test-timeline-0001");
      pending = [pendingSend(attempt.id, attempt.text, ME, attempt.delivery, null)];
      draw();
      const sent = await connection.request<ChatSendResponse>("POST", "/api/chat/send", { viewerId: ME, scopeId: SCOPE, clientMessageId: attempt.id, text: attempt.text, delivery: attempt.delivery });
      chat = applySent(chat, sent);
      pending = [];
      draw();
      await until(() => chat.messages.some((m) => m.kind === "agent" && m.status === "done"), "the answer");
      await server.app.idle();

      const expected = [`0:u:viewer:${ME}:${attempt.id}`, `0:a:viewer:${ME}:${attempt.id}`];
      expect(states.length).toBeGreaterThan(5);
      for (const rows of states) {
        expect(keys(rows)).toEqual(expected);
        expect(rows.map((row) => row.message.kind)).toEqual(["user", "agent"]);
      }
      expect(show(states[0]!)).toEqual([`user:pending-u-${attempt.id}:echo`, `agent:pending-a-${attempt.id}:echo`]);
      expect(show(states.at(-1)!)).toEqual(["user:u_1", "agent:a_1"]);
    });
  }
});
