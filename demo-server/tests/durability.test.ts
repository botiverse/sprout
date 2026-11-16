// What the page knows and says about a server that is up but takes no changes
// (demo/src/durability.ts, chatStore's sendStates, the composer and the failure words), and,
// against real servers with a file fault: the page's connection numbers its attempts, a
// `halted` reaches a reader live and in the greeting, and the old page's stream reader says a
// coded stream end in its own words.
import { afterEach, describe, expect, it } from "vitest";
import { applySent, EMPTY_CHAT, pendingSend, reduceChat, sendStates, timeline } from "../../demo/src/chat/chatStore";
import type { PendingSend } from "../../demo/src/chat/chatStore";
import { composerStatus } from "../../demo/src/chat/composer";
import { sendFailure } from "../../demo/src/chat/errors";
import { NO_HOLD, blockHoldWords, holdWords, isUnconfirmed, reduceHold, saysNotTakingChanges, streamEndWords } from "../../demo/src/durability";
import type { HoldEvent, HoldState } from "../../demo/src/durability";
import { ServerModelStream } from "../../demo/src/modelStream";
import { ServerConnection, ServerError } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import type { ModelProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import type { ChatAgentMessage, ChatSendResponse, ChatUserMessage, ServerEvent } from "../src/wire";
import { faultFs, fileError } from "./faultFs";
import type { Faults } from "./faultFs";
import { cleanDirs, ident, tempDir } from "./helpers";

const SCOPE = "channel-generative-ui";
const ME = "you-abc";
const run = (...events: HoldEvent[]): HoldState => events.reduce(reduceHold, NO_HOLD);
const halted = (generation: number, reason = "a change could not be confirmed"): HoldEvent => ({ type: "halted", generation, code: "DURABILITY_UNCONFIRMED", reason });
/** A health answer asked NOW (after everything in `state`), on connection attempt `generation`. */
const health = (state: HoldState, generation: number, afterHello: boolean, notReady: { code: string; reason: string } | null = null): HoldEvent => ({ type: "health", generation, asked: state.clock, afterHello, notReady });

describe("the hold: a server that is up and takes no changes", () => {
  it("`halted` sets it; only a ready health answer asked after a hello ends it, and counts as a confirmation", () => {
    let state = run(halted(1));
    expect(state.hold).toEqual({ kind: "halted", code: "DURABILITY_UNCONFIRMED", reason: "a change could not be confirmed" });
    // Ready, but nothing was read again on this connection (no hello): nothing resumes.
    state = reduceHold(state, health(state, 2, false));
    expect(state.hold).not.toBeNull();
    expect(state.readyCount).toBe(0);
    // A hello on attempt 2, then its health says ready.
    state = reduceHold(state, health(state, 2, true));
    expect(state).toMatchObject({ hold: null, readyGeneration: 2, readyCount: 1 });
  });

  it("a restart that keeps the same log is still another connection: the hold ends by that connection's ready answer, whatever the logId", () => {
    // Attempt 1: live, then halted. Attempts 2 and 3 fail while the server is down (nothing is heard). Attempt 4 greets.
    let state = run(halted(1));
    // Still halted in its greeting (a reconnect to the SAME halted server): the hold stays.
    state = reduceHold(state, halted(4));
    state = reduceHold(state, health(state, 4, true, { code: "DURABILITY_UNCONFIRMED", reason: "still halted" }));
    expect(state.hold).toMatchObject({ kind: "halted", reason: "still halted" });
    expect(state.readyCount).toBe(0);
    // Attempt 5: the restarted server greets and says ready.
    state = reduceHold(state, health(state, 5, true));
    expect(state).toMatchObject({ hold: null, readyGeneration: 5, readyCount: 1 });
  });

  it("a late `halted` from a superseded connection attempt does not lock the recovered one; the present attempt's is taken", () => {
    let state = run(halted(1));
    state = reduceHold(state, health(state, 3, true));
    expect(state.hold).toBeNull();
    // From attempt 1 or 2 (an old socket, an old poll that answered late): not this server's word.
    for (const generation of [1, 2]) {
      const after = reduceHold(state, halted(generation, "late"));
      expect(after.hold).toBeNull();
      expect(after.readyCount).toBe(1);
    }
    // From the attempt that is ready, or a newer one: the server halted again.
    expect(reduceHold(state, halted(3, "again")).hold).toMatchObject({ kind: "halted", reason: "again" });
    expect(reduceHold(state, halted(4, "again")).hold).not.toBeNull();
  });

  it("a health answer is judged by when it was asked: 'ready' asked before the halt does not clear it", () => {
    const live = run();
    // Asked on a hello while all was well; the server halts; then the answer (computed before the halt) arrives.
    const asked = health(live, 1, true);
    const state = reduceHold(reduceHold(live, halted(1)), asked);
    expect(state.hold).not.toBeNull();
    expect(state.readyCount).toBe(0);
    // An answer asked after the halt is the server's present word.
    expect(reduceHold(state, health(state, 1, true)).hold).toBeNull();
  });

  it("a server that never got ready says so at its health only: that is a hold too, of another kind, with its code and reason", () => {
    const state = run(health(NO_HOLD, 1, false, { code: "ENGINE_SNAPSHOT_REFUSED", reason: "the engine refused the snapshot in the data file" }));
    expect(state.hold).toEqual({ kind: "not-ready", code: "ENGINE_SNAPSHOT_REFUSED", reason: "the engine refused the snapshot in the data file" });
    expect(reduceHold(state, health(state, 2, false)).hold).not.toBeNull();
    expect(reduceHold(state, health(state, 2, true)).hold).toBeNull();
  });

  it("the words: what stopped, what waits, what may be unconfirmed; and the two answers that say it", () => {
    const stopped = holdWords({ kind: "halted", code: "DURABILITY_UNCONFIRMED", reason: "x" });
    expect(`${stopped.title}: ${stopped.description[0]!.toLowerCase()}${stopped.description.slice(1)}`).toBe("The server stopped taking changes: it could not confirm that the last one was saved. Nothing new is accepted until it is restarted. What you see may include a change that is not confirmed.");
    expect(stopped.status).toBe("stopped taking changes");
    const notReady = holdWords({ kind: "not-ready", code: "LEGACY_MIGRATION_UNAVAILABLE", reason: "x" });
    expect(notReady.title).toBe("The server is running, but it is not ready");
    expect(notReady.status).toBe("not ready: its data could not be loaded");
    expect(isUnconfirmed({ status: 503, code: "RESULT_UNCONFIRMED" })).toBe(true);
    expect(isUnconfirmed({ status: 503, code: "NOT_READY" })).toBe(false);
    expect(isUnconfirmed({ status: 503, code: "DURABILITY_FAILED" })).toBe(false);
    expect(saysNotTakingChanges({ status: 503, code: "NOT_READY" })).toBe(true);
    expect(saysNotTakingChanges({ status: 503, code: "DURABILITY_FAILED" })).toBe(false);
    expect(saysNotTakingChanges({ status: 0, code: "UNREACHABLE" })).toBe(false);
  });

  it("the composer says the hold before anything else it could say; a send refused by a halted server is 'not sent', an unconfirmed one is never called that", () => {
    const base = { hasToken: true, link: "live" as const, agentBusy: false, sending: false, text: "hi" };
    const words = holdWords({ kind: "halted", code: "DURABILITY_UNCONFIRMED", reason: "x" }).composer;
    expect(composerStatus({ ...base, hold: words })).toEqual({ disabled: true, canSend: false, reason: words });
    expect(composerStatus({ ...base, link: "unreachable", hold: words }).reason).toBe(words);
    expect(composerStatus({ ...base, agentBusy: true, hold: words }).reason).toBe(words);
    expect(composerStatus({ ...base, hold: null })).toEqual({ disabled: false, canSend: true, reason: null });
    expect(sendFailure({ status: 503, code: "NOT_READY" })).toMatchObject({ place: "toast", tone: "warning", title: "Not sent: the server is not taking changes" });
    const unconfirmed = sendFailure({ status: 503, code: "RESULT_UNCONFIRMED" });
    expect(unconfirmed.title).toBe("Unconfirmed");
    expect(`${unconfirmed.title} ${unconfirmed.description}`).not.toMatch(/not sent|failed/i);
    // What it was before for "the disk did not take it": unchanged.
    expect(sendFailure({ status: 503, code: "DURABILITY_FAILED" })).toMatchObject({ title: "Not sent: the server could not save it" });
  });

  it("an interface under a hold: unconfirmed for a request made before it, paused for one made during it, paused when nothing is out; nothing without a hold", () => {
    const hold = { kind: "halted" as const, code: "DURABILITY_UNCONFIRMED", reason: "x" };
    expect(blockHoldWords(null, { before: 1, during: 1 })).toBeNull();
    expect(blockHoldWords(hold, { before: 1, during: 0 })).toMatch(/^Unconfirmed: the server stopped before it confirmed your last change here\. It may or may not be saved\./);
    expect(blockHoldWords(hold, { before: 1, during: 2 })).toMatch(/^Unconfirmed/);
    expect(blockHoldWords(hold, { before: 0, during: 1 })).toMatch(/^Paused: the server is not taking changes\. What you did here just now is not saved/);
    expect(blockHoldWords(hold, { before: 0, during: 0 })).toBe("Paused: the server is not taking changes, so nothing you do here is saved for now.");
    for (const waiting of [{ before: 1, during: 0 }, { before: 0, during: 1 }, { before: 0, during: 0 }]) expect(blockHoldWords(hold, waiting)).not.toMatch(/refused|failed|[A-Z]{2,}_[A-Z]/);
  });

  it("a coded stream end has its own words; an ordinary failure keeps the server's", () => {
    expect(streamEndWords("RESULT_UNCONFIRMED")).toMatch(/^Unconfirmed: the answer was written, but the server could not confirm that it was saved\./);
    expect(streamEndWords("NOT_READY")).toMatch(/^Stopped: the server is not taking changes until it is restarted\./);
    expect(streamEndWords(undefined)).toBeNull();
    expect(streamEndWords("SOMETHING_ELSE")).toBeNull();
  });
});

describe("a send that went unconfirmed, against the log", () => {
  const user = (seq: number, clientMessageId: string): ChatUserMessage => ({ kind: "user", id: `u_${seq}`, seq, version: 1, at: 1000 + seq, actorId: `viewer:${ME}`, clientMessageId, text: "a to-do list" });
  const agent = (seq: number, userMessageId: string, status: ChatAgentMessage["status"] = "running"): ChatAgentMessage => ({ kind: "agent", id: `a_${seq}`, seq, version: 1, at: 1000 + seq, turnId: `gen_${seq}`, cause: { kind: "generate", userMessageId }, status, text: "", tools: [], delivery: "stream", provider: "scripted", surface: null, sourceRevision: 0 });
  const echo: PendingSend = { ...pendingSend("m-1", "a to-do list", ME, "stream", null, 5000), unconfirmed: { readyCount: 0 } };
  const hello: ServerEvent = { type: "hello", scopeId: SCOPE, provider: "scripted", logId: "one" };
  const confirmed = [user(1, "m-0"), agent(2, "u_1", "done")];
  const withIt = [...confirmed, user(3, "m-1"), agent(4, "u_3")];
  const show = (rows: ReturnType<typeof timeline>) => rows.map((row) => `${row.message.kind}:${row.message.id}${row.echo ? ":echo" : ""}`);

  it("it is 'unconfirmed' while the server holds and until one is confirmed ready, whatever a log read meanwhile shows (a halted server's memory has the pair)", () => {
    for (const messages of [confirmed, withIt]) {
      expect(sendStates(messages, [echo], 0, true)).toEqual({ states: new Map([["m-1", "unconfirmed"]]), settled: [] });
      // The connection was lost and made again, nobody said "ready": still unconfirmed.
      expect(sendStates(messages, [echo], 0, false).states.get("m-1")).toBe("unconfirmed");
      // A confirmation came, and the server halted again since: unconfirmed again.
      expect(sendStates(messages, [echo], 1, true).states.get("m-1")).toBe("unconfirmed");
    }
    // Its two rows are there all along, the echo's or (read from a halted server) the log's, under the same keys.
    expect(show(timeline({ messages: confirmed, epoch: 0 }, [echo]))).toEqual(["user:u_1", "agent:a_2", "user:pending-u-m-1:echo", "agent:pending-a-m-1:echo"]);
    expect(timeline({ messages: withIt, epoch: 0 }, [echo]).map((row) => row.key).slice(2)).toEqual(timeline({ messages: confirmed, epoch: 0 }, [echo]).map((row) => row.key).slice(2));
  });

  it("after a confirmation the re-read log decides: in it, it is an ordinary message (settled); not in it, it was not kept and only its own row stays", () => {
    expect(sendStates(withIt, [echo], 1, false)).toEqual({ states: new Map(), settled: ["m-1"] });
    const lost = sendStates(confirmed, [echo], 1, false);
    expect(lost).toEqual({ states: new Map([["m-1", "not-kept"]]), settled: [] });
    expect(show(timeline({ messages: confirmed, epoch: 0 }, [echo], new Set(["m-1"])))).toEqual(["user:u_1", "agent:a_2", "user:pending-u-m-1:echo"]);
    // A send that is simply out (no unconfirmed answer) has no state here.
    expect(sendStates(confirmed, [pendingSend("m-2", "x", ME, "stream", null, 5000)], 1, false)).toEqual({ states: new Map(), settled: [] });
    // Sent again and answered: the log has it, nothing is left to say.
    const state = applySent([{ type: "messages" as const, scopeId: SCOPE, messages: confirmed, logId: "one" }, hello].reduce(reduceChat, EMPTY_CHAT), { userMessage: user(3, "m-1"), agentMessage: agent(4, "u_3"), duplicate: false } satisfies ChatSendResponse);
    expect(sendStates(state.messages, [echo], 1, false).settled).toEqual(["m-1"]);
  });
});

// ---- real servers ------------------------------------------------------------------------------

const servers: DemoServer[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 10_000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};
const directorySyncFails = (_path: string, directory: boolean) => {
  if (directory) throw fileError("EIO");
};
async function serverOn(dataDir: string, more: Partial<ServerOptions> = {}, port = 0) {
  const server = createDemoServer({ dataDir, provider: new ScriptedProvider({ chunkSize: 40, delayMs: 1 }), ...more });
  servers.push(server);
  return { server, ...(await server.listen(port)) };
}

describe("the page's connection across a halt and a restart (real servers, a file fault)", () => {
  it("every event comes with its connection attempt; `halted` arrives live and in a halted server's greeting; after a restart on the same log the attempt is another and the greeting has no `halted`", async () => {
    const dir = tempDir();
    const faults: Faults = {};
    const a = await serverOn(dir, { fs: faultFs(faults) });
    const connection = new ServerConnection(a.url, a.server.accessToken);
    const heard: { type: string; generation: number; logId?: string }[] = [];
    let state = NO_HOLD;
    const askHealth = (generation: number, afterHello: boolean) => {
      const asked = state.clock;
      void connection.request<{ notReady?: { code: string; reason: string } | null }>("GET", "/api/health", undefined, [200, 503]).then((answer) => void (state = reduceHold(state, { type: "health", generation, asked, afterHello, notReady: answer.notReady ?? null })), () => undefined);
    };
    stops.push(connection.connect(SCOPE, ME, (event, generation) => {
      heard.push({ type: event.type, generation, ...(event.type === "hello" && event.logId ? { logId: event.logId } : {}) });
      if (event.type === "hello") askHealth(generation, true);
      if (event.type === "halted") state = reduceHold(state, { type: "halted", generation, code: event.code, reason: event.message });
    }, () => undefined));
    await until(() => heard.some((e) => e.type === "hello") && state.readyCount === 1, "the first greeting and its ready answer");
    const first = heard.find((e) => e.type === "hello")!;
    expect(first.generation).toBe(connection.connectionGeneration);

    // A confirmed message, then one whose commit cannot be confirmed: the host halts.
    const send = (clientMessageId: string) => connection.request<ChatSendResponse>("POST", "/api/chat/send", { viewerId: ME, scopeId: SCOPE, clientMessageId, text: "hello there" });
    await send("m-test-durability-1");
    await until(() => a.server.app.messages(SCOPE).some((m) => m.kind === "agent" && m.status === "done"), "the first answer");
    await a.server.app.idle();
    faults.fsync = directorySyncFails;
    const refused = await send("m-test-durability-2").then(() => null, (error: unknown) => error);
    faults.fsync = undefined;
    expect(refused).toBeInstanceOf(ServerError);
    expect([(refused as ServerError).status, (refused as ServerError).code]).toEqual([503, "RESULT_UNCONFIRMED"]);
    await until(() => state.hold !== null, "the live `halted`");
    expect(heard.filter((e) => e.type === "halted")).toEqual([{ type: "halted", generation: first.generation }]);
    expect(state.hold).toMatchObject({ kind: "halted", code: "DURABILITY_UNCONFIRMED" });
    // The same id again is not confirmed from memory, and not sent under another id by anyone.
    expect(await send("m-test-durability-2").then(() => null, (error: ServerError) => [error.status, error.code])).toEqual([503, "NOT_READY"]);

    // A second reader connects to the halted server: `halted` is the end of its greeting.
    const late = new ServerConnection(a.url, a.server.accessToken);
    const greeting: string[] = [];
    stops.push(late.connect(SCOPE, "you-late", (event) => void greeting.push(event.type), () => undefined));
    await until(() => greeting.includes("halted"), "the greeting's `halted`");
    expect(greeting.indexOf("halted")).toBeGreaterThan(greeting.indexOf("hello"));

    // Started again on the same data: the same log, another connection attempt, ready.
    servers.splice(servers.indexOf(a.server), 1);
    await a.server.close();
    expect(state.hold).not.toBeNull();
    await serverOn(dir, { fs: faultFs({}), accessToken: a.server.accessToken }, a.port);
    await until(() => state.hold === null, "the restarted server's ready answer");
    const hellos = heard.filter((e) => e.type === "hello");
    expect(hellos).toHaveLength(2);
    expect(hellos[1]!.logId).toBe(hellos[0]!.logId);
    expect(connection.logEpoch).toBe(0);
    expect(hellos[1]!.generation).toBeGreaterThan(hellos[0]!.generation);
    expect(state).toMatchObject({ readyGeneration: hellos[1]!.generation, readyCount: 2 });
    // The new greeting did not say `halted`, and the log was sent again before its hello.
    const again = heard.slice(heard.lastIndexOf(hellos[1]!) - 1);
    expect(again.map((e) => e.type).slice(0, 2)).toEqual(["messages", "hello"]);
    expect(again.some((e) => e.type === "halted")).toBe(false);
  });
});

describe("the old page's stream reader and a stream that ends with a code (real server)", () => {
  const identity = ident("ui", "generate-scope");
  const read = (connection: ServerConnection) =>
    new Promise<{ error: string | null; done: boolean; source: string }>((resolve) => {
      const seen = { error: null as string | null, done: false, source: "" };
      new ServerModelStream(connection, "page").start({ prompt: "a counter", surface: { identity } }, {
        onChunk: (text) => void (seen.source += text),
        onProse: () => undefined,
        onDone: () => (seen.done = true, resolve(seen)),
        onError: (error) => (seen.error = error.message, resolve(seen)),
      });
    });

  for (const transport of ["stream", "poll", "ws"] as const) {
    it(`${transport}: its own end unconfirmed is said as 'Unconfirmed: ...', never finished and not the generic failure; a start refused by the halted server says 'Stopped: ...'`, async () => {
      const dir = tempDir();
      const faults: Faults = {};
      const scripted = new ScriptedProvider({ chunkSize: 40, delayMs: 1 });
      // The answer runs whole; the commit of its END is the one that cannot be confirmed.
      const provider: ModelProvider = { name: "scripted", model: null, runTurn: async (turn, io) => {
        await scripted.runTurn(turn, io);
        faults.fsync = directorySyncFails;
      } };
      const a = await serverOn(dir, { fs: faultFs(faults), provider });
      const connection = new ServerConnection(a.url, a.server.accessToken, { transport });
      let live = false;
      stops.push(connection.connect(identity.scopeId, "page", () => undefined, (status) => void (live = status === "live")));
      await until(() => live, "the connection");
      const first = await read(connection);
      expect(first.done).toBe(false);
      expect(first.error).toBe(streamEndWords("RESULT_UNCONFIRMED"));
      expect(first.source.length).toBeGreaterThan(0);
      expect(a.server.notReady).toMatchObject({ code: "DURABILITY_UNCONFIRMED" });
      // Asked again while the server is halted: refused at its start, said in the same family of words.
      const second = await read(connection);
      expect(second).toMatchObject({ done: false, error: streamEndWords("NOT_READY") });
    });
  }
});
