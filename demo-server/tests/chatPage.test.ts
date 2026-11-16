// The chat page's own logic (demo/src/chat/*.ts), without a DOM: the message log reducer,
// the split of an agent message around its fences, how a message's interface gets its
// source in the two delivery modes, the composer's rules, the scroll rule, the wording of
// failures. (They live here because this package has the test runner; see adapter.test.ts.)
import { describe, expect, it } from "vitest";
import { createSourceStream } from "../../packages/renderer-react/src/sourceStream";
import type { SourceStreamEvent } from "../../packages/renderer-react/src/sourceStream";
import { EMPTY_CHAT, agentActivity, applySent, authorOf, reduceChat, repliesTo } from "../../demo/src/chat/chatStore";
import type { ChatState } from "../../demo/src/chat/chatStore";
import { MAX_MESSAGE_CHARS, composerKey, composerStatus, deliveryOf, newClientMessageId, readStreaming, writeStreaming } from "../../demo/src/chat/composer";
import { sendFailure } from "../../demo/src/chat/errors";
import { parseInline, parseProse, splitMessage } from "../../demo/src/chat/prose";
import { StickToEnd, atEnd } from "../../demo/src/chat/scrollStick";
import { FeedRegistry, SurfaceFeed } from "../../demo/src/chat/surfaceFeed";
import type { ChatAgentMessage, ChatMessage, ChatUserMessage, ServerEvent } from "../src/wire";
import { cleanDirs, makeApp, tempDir } from "./helpers";

const SCOPE = "channel";
const user = (seq: number, text = "hi"): ChatUserMessage => ({ kind: "user", id: `u_${seq}`, seq, version: 1, at: 1000 + seq, actorId: "viewer:you-abc", clientMessageId: `client-${seq}`, text });
const agent = (seq: number, more: Partial<ChatAgentMessage> = {}): ChatAgentMessage => ({ kind: "agent", id: `a_${seq}`, seq, version: 1, at: 1000 + seq, turnId: `gen_${seq}`, cause: { kind: "generate", userMessageId: `u_${seq - 1}` }, status: "running", text: "", tools: [], delivery: "stream", provider: "scripted", surface: { scopeId: SCOPE, surfaceId: `ui-${seq}`, surfaceGeneration: 1, stateSchemaVersion: 1 }, sourceRevision: 0, ...more });
const run = (events: ServerEvent[], from: ChatState = EMPTY_CHAT) => events.reduce(reduceChat, from);
const hello: ServerEvent = { type: "hello", scopeId: SCOPE, provider: "scripted" };
const whole = (message: ChatMessage): ServerEvent => ({ type: "message", scopeId: SCOPE, message });
const delta = (messageId: string, offset: number, text: string): ServerEvent => ({ type: "message-text", scopeId: SCOPE, messageId, offset, text });

describe("the message log reducer", () => {
  it("is not loaded until hello; a hello without a log before it is an empty channel", () => {
    expect(EMPTY_CHAT.loaded).toBe(false);
    expect(run([hello])).toEqual({ loaded: true, fresh: false, messages: [], logId: null, epoch: 0 });
  });

  it("the log sent before hello is the channel, oldest first", () => {
    const state = run([{ type: "messages", scopeId: SCOPE, messages: [agent(2), user(1)] }]);
    expect(state.loaded).toBe(false);
    const loaded = reduceChat(state, hello);
    expect(loaded.loaded).toBe(true);
    expect(loaded.messages.map((m) => m.id)).toEqual(["u_1", "a_2"]);
  });

  it("a reconnect to a server that has no log any more empties the channel; one that has it keeps unchanged rows the same objects", () => {
    const first = run([{ type: "messages", scopeId: SCOPE, messages: [user(1), agent(2, { status: "done", text: "x" })] }, hello]);
    const again = run([{ type: "messages", scopeId: SCOPE, messages: [user(1), agent(2, { status: "done", text: "x" })] }, hello], first);
    expect(again.messages[0]).toBe(first.messages[0]);
    expect(again.messages[1]).toBe(first.messages[1]);
    expect(run([hello], again).messages).toEqual([]);
  });

  it("text deltas append at their offset; a repeat adds nothing, an overlap adds its new part, a hole and a conflict are not taken", () => {
    let state = run([hello, whole(user(1)), whole(agent(2))]);
    state = run([delta("a_2", 0, "Hello"), delta("a_2", 5, ", wor")], state);
    expect(state.messages[1]!.text).toBe("Hello, wor");
    const same = reduceChat(state, delta("a_2", 0, "Hello"));
    expect(same).toBe(state);
    expect(reduceChat(state, delta("a_2", 7, "world")).messages[1]!.text).toBe("Hello, world");
    expect(reduceChat(state, delta("a_2", 12, "late"))).toBe(state);
    expect(reduceChat(state, delta("a_2", 0, "Howdy, partner"))).toBe(state);
    expect(reduceChat(state, delta("nobody", 0, "x"))).toBe(state);
    // Untouched rows keep their identity.
    expect(reduceChat(state, delta("a_2", 10, "ld")).messages[0]).toBe(state.messages[0]);
  });

  it("a whole message replaces an older copy and never a newer one; a finished message takes no more deltas", () => {
    let state = run([hello, whole(agent(2)), delta("a_2", 0, "abc")]);
    const done = agent(2, { status: "done", text: "abcdef", version: 2, source: "x", sourceRevision: 1 });
    state = reduceChat(state, whole(done));
    expect(state.messages[0]).toBe(done);
    expect(reduceChat(state, whole(agent(2)))).toBe(state);
    expect(reduceChat(state, delta("a_2", 6, "ghi"))).toBe(state);
    // The same version with less text (an event that was read later than the deltas) does not take text away.
    const running = run([hello, whole(agent(2)), delta("a_2", 0, "abc")]);
    expect(reduceChat(running, whole(agent(2, { text: "a" }))).messages[0]!.text).toBe("abc");
  });

  it("the send's answer shows both messages before their events arrive, and the events then change nothing", () => {
    const sent = { userMessage: user(1), agentMessage: agent(2), duplicate: false };
    const state = applySent(run([hello]), sent);
    expect(state.messages.map((m) => m.id)).toEqual(["u_1", "a_2"]);
    expect(run([whole(user(1)), whole(agent(2))], state)).toBe(state);
  });

  it("says what the agent is doing, which replies belong to a message, and who wrote a message", () => {
    const reply = agent(4, { id: "r_1", surface: null, status: "queued", cause: { kind: "action", actionId: "act_1", action: "reply", label: "summarize", actorId: "viewer:mate-abc", messageId: "a_2", surfaceId: "ui-2" } });
    const state = run([hello, whole(user(1)), whole(agent(2, { status: "done" })), whole(reply)]);
    expect(agentActivity(state)).toEqual({ busy: true, stoppable: null });
    expect(repliesTo(state.messages, "a_2")).toEqual([reply]);
    expect(repliesTo(state.messages, "a_9")).toEqual([]);
    const writing = run([whole(agent(6))], state);
    expect(agentActivity(writing).stoppable?.id).toBe("a_6");
    expect(agentActivity(run([hello, whole(agent(2, { status: "cancelled" }))]))).toEqual({ busy: false, stoppable: null });
    expect(authorOf("viewer:you-abc")).toMatchObject({ name: "You", teammate: false });
    expect(authorOf("viewer:mate-abc")).toMatchObject({ name: "Teammate", teammate: true });
  });
});

describe("an agent message around its fences", () => {
  const SOURCE = "export default function A() {\n  return <Text>hi</Text>;\n}\n";
  const TEXT = `Here is a list.\n\n\`\`\`genui id=ui-2\n${SOURCE}\`\`\`\n\nTick what is done.\n`;

  it("prose, the block where the fence was, prose", () => {
    expect(splitMessage(TEXT)).toEqual([
      { kind: "prose", text: "Here is a list.\n\n" },
      { kind: "block", index: 0, id: "ui-2", source: SOURCE, complete: true },
      { kind: "prose", text: "\nTick what is done.\n" },
    ]);
  });

  it("while it streams, at every cut: the unfinished source is never prose, and the block is not complete before its closing fence", () => {
    const close = TEXT.indexOf("```\n\nTick");
    for (let cut = 0; cut <= TEXT.length; cut++) {
      const segments = splitMessage(TEXT.slice(0, cut));
      const prose = segments.filter((s) => s.kind === "prose").map((s) => s.text).join("");
      expect(prose).not.toContain("export default");
      const block = segments.find((s) => s.kind === "block");
      if (block?.kind === "block") expect(block.complete).toBe(cut >= close + 3);
    }
  });

  it("no block, and two blocks", () => {
    expect(splitMessage("Just words.\n")).toEqual([{ kind: "prose", text: "Just words.\n" }]);
    expect(splitMessage("").length).toBe(0);
    const two = splitMessage("```genui id=a\nA\n```\n\n\n```genui id=b\nB\n```\n");
    expect(two.map((s) => (s.kind === "block" ? [s.index, s.id] : "prose"))).toEqual([[0, "a"], [1, "b"]]);
  });

  it("prose is paragraphs, lists, inline code and bold; nothing else becomes markup", () => {
    expect(parseProse("Hello **there**, use `npm run x`.\nSame paragraph.\n\nNext one.")).toEqual([
      { kind: "paragraph", inlines: [{ kind: "text", text: "Hello " }, { kind: "strong", text: "there" }, { kind: "text", text: ", use " }, { kind: "code", text: "npm run x" }, { kind: "text", text: ". Same paragraph." }] },
      { kind: "paragraph", inlines: [{ kind: "text", text: "Next one." }] },
    ]);
    expect(parseProse("Steps:\n- one\n- `two`\n1. first\n2) second\n")).toEqual([
      { kind: "paragraph", inlines: [{ kind: "text", text: "Steps:" }] },
      { kind: "list", ordered: false, items: [[{ kind: "text", text: "one" }], [{ kind: "code", text: "two" }]] },
      { kind: "list", ordered: true, items: [[{ kind: "text", text: "first" }], [{ kind: "text", text: "second" }]] },
    ]);
    expect(parseProse("## Title\n```js\nconst a = `x`;\n```\n")).toEqual([
      { kind: "paragraph", inlines: [{ kind: "strong", text: "Title" }] },
      { kind: "code", text: "const a = `x`;" },
    ]);
    expect(parseInline('<img src=x onerror=1> [a](javascript:1) *em*')).toEqual([{ kind: "text", text: '<img src=x onerror=1> [a](javascript:1) *em*' }]);
    expect(parseInline("an unclosed `tick and ** stars")).toEqual([{ kind: "text", text: "an unclosed `tick and ** stars" }]);
  });
});

describe("how a message's interface gets its source", () => {
  const SOURCE = "export default function A() {\n  return <Text>hi</Text>;\n}\n";
  const TEXT = `Here.\n\n\`\`\`genui id=ui-2\n${SOURCE}\`\`\`\nDone.\n`;
  const watched = () => {
    const events: SourceStreamEvent[] = [];
    const feed = new SurfaceFeed(() => {
      const stream = createSourceStream();
      stream.subscribe((event) => void events.push(event));
      return stream;
    });
    return { feed, events };
  };

  it("streamed and watched: nothing until the fence opens, then the stream handle, appended in order and finished only by the done message", () => {
    const { feed, events } = watched();
    expect(feed.sync(agent(2, { text: "Here.\n\n" }))).toEqual({ kind: "none" });
    let last = feed.sync(agent(2, { text: TEXT.slice(0, 40) }));
    expect(last.kind).toBe("stream");
    for (let cut = 41; cut <= TEXT.length; cut += 7) {
      const next = feed.sync(agent(2, { text: TEXT.slice(0, cut) }));
      expect(next).toBe(last);
      last = next;
    }
    feed.sync(agent(2, { text: TEXT }));
    const stream = last.kind === "stream" ? last.stream : null;
    expect(stream!.text).toBe(SOURCE);
    expect(stream!.state).toBe("open");
    const done = agent(2, { text: TEXT, status: "done", version: 2, source: SOURCE, sourceRevision: 1 });
    expect(feed.sync(done)).toBe(last);
    expect(stream!.state).toBe("finished");
    expect(events.filter((e) => e.type === "append").length).toBeGreaterThan(3);
    // Finished twice, by the done message alone: the run this viewer watched (it had no source
    // revision: a preview), and then the same text published as the message's revision 1.
    expect(events.filter((e) => e.type === "finish")).toEqual([{ type: "finish", length: SOURCE.length }, { type: "finish", length: SOURCE.length }]);
    expect(events.filter((e) => e.type === "reset").at(-1)).toEqual({ type: "reset", sourceRevision: 1 });
    expect(stream!.sourceRevision).toBe(1);
    // Again: nothing more.
    const count = events.length;
    feed.sync(done);
    expect(events.length).toBe(count);
  });

  it("one-shot: nothing while it is written, whatever text is known; then the whole source, once, and no stream at all", () => {
    const { feed, events } = watched();
    expect(feed.sync(agent(2, { delivery: "oneshot", text: TEXT.slice(0, 60) }))).toEqual({ kind: "none" });
    const input = feed.sync(agent(2, { delivery: "oneshot", text: TEXT, status: "done", source: SOURCE, sourceRevision: 1 }));
    expect(input).toEqual({ kind: "source", source: SOURCE, sourceRevision: 1 });
    expect(feed.sync(agent(2, { delivery: "oneshot", text: TEXT, status: "done", source: SOURCE, sourceRevision: 1 }))).toBe(input);
    expect(events).toEqual([]);
    expect(new SurfaceFeed(createSourceStream).sync(agent(2, { delivery: "oneshot", text: TEXT.slice(0, 60), status: "cancelled" }))).toEqual({ kind: "none" });
  });

  it("a finished message met later (a reload) is drawn from its stored source; a new version replaces the stream with the new source", () => {
    const { feed, events } = watched();
    const done = agent(2, { text: TEXT, status: "done", source: SOURCE, sourceRevision: 1 });
    expect(feed.sync(done)).toEqual({ kind: "source", source: SOURCE, sourceRevision: 1 });
    expect(events).toEqual([]);

    const live = watched();
    live.feed.sync(agent(2, { text: TEXT }));
    expect(live.feed.sync(done).kind).toBe("stream");
    const revised = live.feed.sync({ ...done, source: `${SOURCE}// v2\n`, sourceRevision: 2, version: 3 });
    expect(revised).toEqual({ kind: "source", source: `${SOURCE}// v2\n`, sourceRevision: 2 });
  });

  it("stopped or failed before the end: the unfinished text as a cancelled / failed stream, never finished", () => {
    const stopped = watched();
    stopped.feed.sync(agent(2, { text: TEXT.slice(0, 50) }));
    const input = stopped.feed.sync(agent(2, { text: TEXT.slice(0, 50), status: "cancelled", error: "stopped", version: 2 }));
    expect(input.kind === "stream" && input.stream.state).toBe("cancelled");
    stopped.feed.sync(agent(2, { text: TEXT, status: "done", source: SOURCE, sourceRevision: 1, version: 3 }));
    expect(input.kind === "stream" && input.stream.state).toBe("cancelled");

    // After a reload the same message is drawn the same way.
    const reloaded = watched();
    const failed = reloaded.feed.sync(agent(2, { text: TEXT.slice(0, 50), status: "failed", error: "the server restarted while this answer was being written", version: 2 }));
    expect(failed.kind === "stream" && [failed.stream.state, failed.stream.message]).toEqual(["error", "the server restarted while this answer was being written"]);
    expect(reloaded.events.some((e) => e.type === "finish")).toBe(false);

    // The turn ended "done" but the block was never closed: not finished either.
    const open = watched();
    const unclosed = open.feed.sync(agent(2, { text: TEXT.slice(0, 50), status: "done", version: 2 }));
    expect(unclosed.kind === "stream" && unclosed.stream.state).toBe("error");
  });

  it("a reply to an action has no surface of its own; the registry keeps one feed per message", () => {
    const registry = new FeedRegistry(createSourceStream);
    const reply = agent(4, { id: "r_1", surface: null, text: TEXT, status: "done" });
    registry.sync([user(1), agent(2, { text: TEXT }), reply]);
    expect(registry.input("r_1")).toEqual({ kind: "none" });
    const first = registry.input("a_2");
    expect(first.kind).toBe("stream");
    registry.sync([user(1), agent(2, { text: TEXT, status: "done", source: SOURCE, sourceRevision: 1, version: 2 }), reply]);
    expect(registry.input("a_2")).toBe(first);
    expect(registry.input("unknown")).toEqual({ kind: "none" });
  });

  // The reducer and the registry together, as ChannelView's `put` uses them.
  const page = () => {
    const made: { stream: ReturnType<typeof createSourceStream>; events: SourceStreamEvent[] }[] = [];
    const registry = new FeedRegistry(() => {
      const stream = createSourceStream();
      const events: SourceStreamEvent[] = [];
      stream.subscribe((event) => void events.push(event));
      made.push({ stream, events });
      return stream;
    });
    let state = EMPTY_CHAT;
    const take = (...events: ServerEvent[]) => {
      for (const event of events) {
        state = reduceChat(state, event);
        registry.sync(state.messages, state.epoch);
      }
      return state;
    };
    return { registry, made, take, state: () => state };
  };
  const OTHER = "export default function B() {\n  return <Button>other</Button>;\n}\n";
  const OTHER_TEXT = `Another.\n\n\`\`\`genui id=ui-2\n${OTHER}\`\`\`\n`;

  it("the log emptied (a server started on an empty directory), then the SAME message id with another source: a new feed, nothing of the old one", () => {
    const p = page();
    p.take(hello, whole(user(1)), whole(agent(2)), delta("a_2", 0, TEXT), whole(agent(2, { text: TEXT, status: "done", version: 2, source: SOURCE, sourceRevision: 1 })));
    const old = p.registry.input("a_2");
    expect(old.kind === "stream" && [old.stream.text, old.stream.state]).toEqual([SOURCE, "finished"]);
    const epoch = p.state().epoch;

    // The reconnect: hello with no log before it.
    p.take(hello);
    expect(p.state().messages).toEqual([]);
    expect(p.state().epoch).toBe(epoch + 1);
    expect(p.registry.input("a_2")).toEqual({ kind: "none" });

    // The new server's first answer has the old one's ids.
    p.take(whole(user(1, "again")), whole(agent(2)), delta("a_2", 0, OTHER_TEXT.slice(0, 40)));
    const fresh = p.registry.input("a_2");
    expect(fresh.kind).toBe("stream");
    expect(fresh).not.toBe(old);
    expect(fresh.kind === "stream" && old.kind === "stream" && fresh.stream !== old.stream).toBe(true);
    expect(p.made).toHaveLength(2);
    p.take(delta("a_2", 40, OTHER_TEXT.slice(40)));
    expect(fresh.kind === "stream" && [fresh.stream.text, fresh.stream.state]).toEqual([OTHER, "open"]);
    p.take(whole(agent(2, { text: OTHER_TEXT, status: "done", version: 2, source: OTHER, sourceRevision: 1 })));
    expect(p.registry.input("a_2")).toBe(fresh);
    expect(fresh.kind === "stream" && [fresh.stream.text, fresh.stream.state]).toEqual([OTHER, "finished"]);
    // (The watched run's end, then the published run's: surfaceFeed.ts.)
    expect(p.made[1]!.events.filter((e) => e.type === "finish")).toEqual([{ type: "finish", length: OTHER.length }, { type: "finish", length: OTHER.length }]);
    expect(fresh.kind === "stream" && fresh.stream.sourceRevision).toBe(1);
    // The old handle got nothing after its own end.
    expect(p.made[0]!.stream.text).toBe(SOURCE);
    // (Its own two: the watched run's end and its publication, both at its own done message.)
    expect(p.made[0]!.events.filter((e) => e.type === "finish")).toHaveLength(2);
  });

  it("another log identity with messages in it (no empty hello in between): the held log and every feed are dropped; the same identity keeps them", () => {
    const hi = (logId: string): ServerEvent => ({ type: "hello", scopeId: SCOPE, provider: "scripted", logId });
    const log = (logId: string, messages: ChatMessage[]): ServerEvent => ({ type: "messages", scopeId: SCOPE, messages, logId });
    const p = page();
    // Watched while it was written, still running when the connection is lost.
    p.take(hi("log-A"), whole(user(1)), whole(agent(2)), delta("a_2", 0, TEXT.slice(0, 50)));
    const old = p.registry.input("a_2");
    expect(old.kind).toBe("stream");
    const row = p.state().messages[1];

    // A reconnect to the SAME log: same objects, same feed, same epoch.
    p.take(log("log-A", [user(1), agent(2, { text: TEXT.slice(0, 50) })]), hi("log-A"));
    expect(p.state().epoch).toBe(0);
    expect(p.state().messages[1]).toBe(row);
    expect(p.registry.input("a_2")).toBe(old);

    // Another log whose a_2 is running too, with the same version and another text.
    p.take(log("log-B", [user(1, "other"), agent(2, { text: OTHER_TEXT.slice(0, 50) })]), hi("log-B"));
    expect(p.state()).toMatchObject({ logId: "log-B", epoch: 1, loaded: true });
    expect(p.state().messages[1]).not.toBe(row);
    expect(p.state().messages[1]!.text).toBe(OTHER_TEXT.slice(0, 50));
    const fresh = p.registry.input("a_2");
    expect(fresh.kind === "stream" && old.kind === "stream" && fresh.stream !== old.stream).toBe(true);
    // The old run was ended (cancelled), never finished, and takes nothing more.
    expect(old.kind === "stream" && old.stream.state).toBe("cancelled");
    p.take(delta("a_2", 50, OTHER_TEXT.slice(50)), whole(agent(2, { text: OTHER_TEXT, status: "done", version: 2, source: OTHER, sourceRevision: 1 })));
    expect(fresh.kind === "stream" && [fresh.stream.text, fresh.stream.state]).toEqual([OTHER, "finished"]);
    expect(old.kind === "stream" && old.stream.text).toBe(TEXT.slice(0, 50).split("\n").slice(3).join("\n"));
  });

  it("a message that is no longer in the log loses its feed", () => {
    const registry = new FeedRegistry(createSourceStream);
    registry.sync([user(1), agent(2, { text: TEXT }), user(3), agent(4, { text: TEXT })]);
    const kept = registry.input("a_4");
    const gone = registry.input("a_2");
    registry.sync([user(3), agent(4, { text: TEXT })]);
    expect(registry.input("a_2")).toEqual({ kind: "none" });
    expect(gone.kind === "stream" && gone.stream.state).toBe("cancelled");
    expect(registry.input("a_4")).toBe(kept);
  });

  it("the server says its log's identity: the same after a restart on the same directory, another on an empty one", () => {
    const idOf = (dir: string): string => {
      const app = makeApp(dir);
      const events: ServerEvent[] = [];
      app.subscribe(SCOPE, (event) => void events.push(event));
      // Something durable, so the file (and the identity in it) exists.
      void app.generate("viewer:a", { viewerId: "a", prompt: "a to-do list" }, () => undefined, new AbortController().signal, { scopeId: SCOPE, clientMessageId: "c1", delivery: "stream" });
      app.kill();
      const said = events.filter((e) => e.type === "hello" || e.type === "messages").map((e) => (e.type === "hello" || e.type === "messages" ? e.logId : undefined));
      // The log (when there is one) and the hello say the same identity.
      expect(new Set(said).size).toBe(1);
      return said[0] ?? "";
    };
    const dir = tempDir();
    const a = idOf(dir);
    expect(a).toMatch(/^[0-9a-f]{24}$/);
    expect(idOf(dir)).toBe(a);
    expect(idOf(tempDir())).not.toBe(a);
    cleanDirs();
  });
});

describe("the composer", () => {
  it("Enter sends, Shift+Enter is a new line, an input method's Enter is its own", () => {
    expect(composerKey({ key: "Enter" })).toBe("send");
    expect(composerKey({ key: "Enter", shiftKey: true })).toBe("newline");
    expect(composerKey({ key: "Enter", altKey: true })).toBe("newline");
    expect(composerKey({ key: "Enter", isComposing: true })).toBe("none");
    expect(composerKey({ key: "Enter", keyCode: 229 })).toBe("none");
    expect(composerKey({ key: "a" })).toBe("none");
  });

  it("says why a message cannot be sent", () => {
    const base = { hasToken: true, link: "live" as const, agentBusy: false, sending: false, text: "hello" };
    expect(composerStatus(base)).toEqual({ disabled: false, canSend: true, reason: null });
    expect(composerStatus({ ...base, text: "  \n" })).toEqual({ disabled: false, canSend: false, reason: null });
    expect(composerStatus({ ...base, hasToken: false, link: "no-token" })).toMatchObject({ disabled: true, canSend: false, reason: expect.stringContaining("#token=") });
    expect(composerStatus({ ...base, link: "connecting" })).toMatchObject({ disabled: true, reason: expect.stringContaining("Connecting") });
    expect(composerStatus({ ...base, link: "unreachable" })).toMatchObject({ disabled: true, reason: expect.stringContaining("can't be reached") });
    expect(composerStatus({ ...base, sending: true })).toMatchObject({ disabled: true, canSend: false });
    // Typing ahead while the agent works is allowed; sending is not.
    expect(composerStatus({ ...base, agentBusy: true })).toMatchObject({ disabled: false, canSend: false, reason: expect.stringContaining("answering") });
    expect(composerStatus({ ...base, text: "x".repeat(MAX_MESSAGE_CHARS + 3) })).toMatchObject({ canSend: false, reason: expect.stringContaining("3 characters over") });
  });

  it('the "Streaming" switch is on by default, remembered, and survives a store that throws', () => {
    const map = new Map<string, string>();
    const store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
    expect(readStreaming(store)).toBe(true);
    writeStreaming(store, false);
    expect(readStreaming(store)).toBe(false);
    writeStreaming(store, true);
    expect(readStreaming(store)).toBe(true);
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    expect(readStreaming(broken)).toBe(true);
    expect(() => writeStreaming(broken, false)).not.toThrow();
    expect(readStreaming(null)).toBe(true);
    expect([deliveryOf(true), deliveryOf(false)]).toEqual(["stream", "oneshot"]);
    expect(newClientMessageId(() => "0f8fad5b-d9cb-469f-a165-70867728950e")).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });
});

describe("the timeline's scroll rule", () => {
  it("follows the end while the reader is there, and leaves a reader who scrolled up where they are", () => {
    const stick = new StickToEnd();
    expect(atEnd({ scrollTop: 0, clientHeight: 500, scrollHeight: 400 })).toBe(true);
    expect(stick.onContent({ scrollTop: 0, clientHeight: 500, scrollHeight: 900 }, 2)).toBe(400);
    stick.onScroll({ scrollTop: 400, clientHeight: 500, scrollHeight: 900 }, false);
    // A block grows under a reader at the end: still followed.
    expect(stick.onContent({ scrollTop: 400, clientHeight: 500, scrollHeight: 1300 }, 2)).toBe(800);
    // The reader scrolls up: new content does not move them, and is counted.
    stick.onScroll({ scrollTop: 100, clientHeight: 500, scrollHeight: 1300 }, true);
    expect(stick.stuck).toBe(false);
    expect(stick.onContent({ scrollTop: 100, clientHeight: 500, scrollHeight: 1700 }, 4)).toBeNull();
    expect(stick.onContent({ scrollTop: 100, clientHeight: 500, scrollHeight: 1800 }, 4)).toBeNull();
    expect(stick.unseen).toBe(2);
    // Back near the end (within the slack): following again, nothing unseen.
    stick.onScroll({ scrollTop: 1250, clientHeight: 500, scrollHeight: 1800 }, true);
    expect([stick.stuck, stick.unseen]).toEqual([true, 0]);
    stick.onScroll({ scrollTop: 0, clientHeight: 500, scrollHeight: 1800 }, true);
    expect(stick.toEnd({ scrollTop: 0, clientHeight: 500, scrollHeight: 1800 })).toBe(1300);
    expect(stick.stuck).toBe(true);
  });

  it("a scroll event the reader did not cause never stops the following; a jump link does", () => {
    const stick = new StickToEnd();
    expect(stick.onContent({ scrollTop: 0, clientHeight: 500, scrollHeight: 1300 }, 2)).toBe(800);
    // The event of that very move, read after a block grew again; and a clamp after the
    // content shrank (a placeholder replaced by a smaller block), read after it grew back.
    stick.onScroll({ scrollTop: 800, clientHeight: 500, scrollHeight: 1900 }, false);
    stick.onScroll({ scrollTop: 600, clientHeight: 500, scrollHeight: 1900 }, false);
    expect(stick.stuck).toBe(true);
    expect(stick.onContent({ scrollTop: 600, clientHeight: 500, scrollHeight: 1900 }, 2)).toBe(1400);
    stick.leave();
    expect(stick.onContent({ scrollTop: 300, clientHeight: 500, scrollHeight: 2100 }, 3)).toBeNull();
    expect(stick.unseen).toBe(1);
  });
});

describe("what a person is told when a send fails", () => {
  it("a condition is a banner, a refused send is a toast, in plain words", () => {
    expect(sendFailure({ status: 0, code: "UNREACHABLE", message: "the demo server could not be reached" })).toMatchObject({ place: "banner", title: "Can't reach the demo server" });
    expect(sendFailure({ status: 401, code: "UNAUTHORIZED", message: "x" })).toMatchObject({ place: "banner", title: expect.stringContaining("access token") });
    expect(sendFailure({ status: 429, code: "LIMIT_EXCEEDED", message: "This server runs at most 30 model turns per hour; try again later" })).toEqual({ place: "toast", tone: "warning", title: "Not sent: the server is at a limit", description: "This server runs at most 30 model turns per hour; try again later." });
    expect(sendFailure({ status: 413, message: "the message is over 4000 characters" }).description).toBe("The message is over 4000 characters.");
    expect(sendFailure({ status: 503 })).toMatchObject({ place: "toast", tone: "error" });
    expect(sendFailure({})).toMatchObject({ place: "toast", title: "Not sent" });
  });
});
