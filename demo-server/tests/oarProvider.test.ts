// The OAR provider against OAR's own scripted runtime (@botiverse/oar/testing): a real
// Session (the same records, events and controls as the claude runtime) without a binary,
// a login or a model. A process's MCP server is OAR's real one, called over loopback.
//
// The scripted runtime keeps a session's memory in no file, so "the same session" is read
// here from what the runtime was asked for: an open with `resume: <the session's id>`.
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionNotFoundError, promptAndWait, serveMcpTools } from "@botiverse/oar";
import type { HostTool, HostToolResult, McpServer, SessionOptions } from "@botiverse/oar";
import { scriptedRuntime } from "@botiverse/oar/testing";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import { TODO_SOURCE, TODO_SOURCE_REVISED } from "../src/cannedSources";
import { OAR_LAUNCH_ARGS, OAR_RETAINED_BYTES, OAR_TOOL_NOTE, lockedEnv, lockedSessionOptions } from "../src/oarLockdown";
import { OarProvider, TurnCapability, capabilityTools } from "../src/oarProvider";
import type { OarOptions } from "../src/oarProvider";
import type { AgentTools, ToolResult, TurnIo, TurnMemory, TurnRequest } from "../src/provider";
import type { ChatAgentMessage } from "../src/wire";
import { A, GESTURE, act, cleanDirs, init, makeApp, tempDir } from "./helpers";

type HttpServer = Extract<McpServer, { type: "http" }>;

/** One MCP `tools/call` as a client of the session's server would make it. */
async function mcpCall(server: HttpServer, name: string, args: Record<string, unknown>, headers: Record<string, string> = server.headers ?? {}): Promise<{ status: number; isError?: boolean; body?: ToolResult }> {
  const post = (body: unknown, session?: string) => fetch(server.url, { method: "POST", headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(body) });
  const opened = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  if (opened.status !== 200) return { status: opened.status };
  const called = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, opened.headers.get("mcp-session-id") ?? undefined);
  const reply = (await called.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  return { status: called.status, isError: reply.result.isError === true, body: JSON.parse(reply.result.content[0]!.text) as ToolResult };
}

/**
 * A `tools/call` whose bytes are only partly sent: the request exists (the connection, the
 * credential, most of the body) and is HELD until `release` sends the rest. `outcome` is
 * what became of it, whenever that was.
 */
function heldCall(server: HttpServer, name: string, args: Record<string, unknown>): { sent: Promise<void>; release: () => void; outcome: Promise<{ status?: number; body?: ToolResult; error?: string }> } {
  const text = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
  const cut = text.length - 10;
  const req = httpRequest(server.url, { method: "POST", headers: { ...(server.headers ?? {}), "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(text) } });
  const outcome = new Promise<{ status?: number; body?: ToolResult; error?: string }>((resolve) => {
    req.on("error", (error: NodeJS.ErrnoException) => resolve({ error: error.code ?? error.message }));
    req.on("response", (response) => {
      let got = "";
      response.on("data", (chunk) => (got += chunk));
      response.on("error", (error: NodeJS.ErrnoException) => resolve({ status: response.statusCode!, error: error.code ?? error.message }));
      response.on("end", () => {
        try {
          resolve({ status: response.statusCode!, body: JSON.parse((JSON.parse(got) as { result: { content: { text: string }[] } }).result.content[0]!.text) as ToolResult });
        } catch {
          resolve({ status: response.statusCode! });
        }
      });
    });
  });
  const sent = new Promise<void>((resolve) => void req.write(text.slice(0, cut), () => resolve()));
  return { sent, outcome, release: () => void (req.destroyed ? undefined : req.end(text.slice(cut))) };
}
const resultOf = (result: HostToolResult): { isError: boolean; body: ToolResult } => {
  if (typeof result === "string") throw new Error("a tool answered with plain text");
  return { isError: result.isError === true, body: JSON.parse((result.content[0] as { text: string }).text) as ToolResult };
};
const ENDED = { ok: false, error: "the turn this call belongs to has ended: the call was refused" };
const NOT_YET = { ok: false, error: "no turn of this conversation is running: the call was refused" };

const INHERITED = { HOME: "/home/someone", PATH: "/usr/bin", USER: "someone", LOGNAME: "someone", LANG: "C.UTF-8", ANTHROPIC_API_KEY: "sk-not-for-the-agent", SPROUT_ACCESS_TOKEN_FILE: "/secret/file", CLAUDECODE: "1", SSH_AUTH_SOCK: "/tmp/agent.sock" };
const SYSTEM = "SYSTEM PROMPT OF THE TEST";

interface Rig {
  provider: OarProvider;
  dataDir: string;
  /** The options of every open the runtime was asked for, in order. */
  opens: SessionOptions[];
  /** The id of the session of every open that succeeded, in order. */
  sessions: string[];
  /** Every served set, in order: its handlers as OAR was given them, and its address. */
  endpoints: { tools: readonly HostTool[]; server: HttpServer }[];
  /** The text of every prompt the scripted model was given, in order. */
  inputs: string[];
  /** What the scripted model does in a turn. */
  script: { turn: (turn: ScriptedTurn) => void | Promise<void> };
  /** Resume ids the runtime answers with SessionNotFoundError. */
  gone: Set<string>;
  /** Set: every open fails with this. */
  fail: { open: Error | null };
  clock: { now: number };
}
const rigs: Rig[] = [];
function rig(dataDir = tempDir(), options: Partial<OarOptions> = {}): Rig {
  const opens: SessionOptions[] = [];
  const endpoints: Rig["endpoints"] = [];
  const sessions: string[] = [];
  const inputs: string[] = [];
  const script: Rig["script"] = { turn: (turn) => turn.say("ok") };
  const gone = new Set<string>();
  const fail: Rig["fail"] = { open: null };
  const clock = { now: 1_000_000 };
  const scripted = scriptedRuntime({
    turn: (turn) => {
      inputs.push(turn.input);
      return script.turn(turn);
    },
  });
  const provider = new OarProvider({
    oar: {
      runtime: {
        installation: scripted.installation!,
        session: async (installation, sessionOptions) => {
          if (fail.open) throw fail.open;
          opens.push(sessionOptions);
          if (sessionOptions.resume !== undefined && gone.has(sessionOptions.resume)) throw new SessionNotFoundError(sessionOptions.resume, "no such session", { method: "test", native: {} });
          const opened = await scripted.session(installation, sessionOptions);
          sessions.push(opened.id);
          return opened;
        },
      },
      serveMcpTools: async (served) => {
        const made = await serveMcpTools(served);
        endpoints.push({ tools: served.tools, server: made.server });
        return made;
      },
      promptAndWait,
    },
    dataDir,
    model: "test-model",
    // A turn opens its own process, unless a test is about the one opened ahead.
    prewarm: false,
    // Never this machine's own ~/.claude: a directory of the test's.
    transcripts: join(dataDir, "transcripts"),
    inheritedEnv: INHERITED,
    now: () => clock.now,
    ...options,
  });
  const made = { provider, dataDir, opens, endpoints, sessions, inputs, script, gone, fail, clock };
  rigs.push(made);
  return made;
}
afterEach(async () => {
  for (const made of rigs.splice(0)) await made.provider.dispose();
  cleanDirs();
});

const noTools: AgentTools = {
  readState: async () => ({ ok: false, error: "not in this test" }),
  patchState: async () => ({ ok: false, error: "not in this test" }),
};
function io(more: Partial<TurnIo> = {}): TurnIo & { chunks: string[] } {
  const chunks: string[] = [];
  return { chunks, text: (chunk) => void chunks.push(chunk), tools: noTools, signal: new AbortController().signal, ...more };
}
const request = (userText: string, more: Partial<TurnRequest> = {}): TurnRequest => ({ kind: "generate", system: SYSTEM, userText, surfaceId: "ui-1", scopeId: "channel-1", ...more });
const serverOf = (options: SessionOptions): HttpServer => options.mcpServers![0] as HttpServer;
const savedFile = (dataDir: string) => JSON.parse(readFileSync(join(dataDir, "oar-sessions.json"), "utf8")) as { format: number; sessions: Record<string, { sessionId: string; logId: string | null; seen: number }> };

describe("the OAR provider: a turn", () => {
  it("hands the root agent's text deltas to io.text, in order", async () => {
    const { provider, script, inputs } = rig();
    script.turn = (turn) => {
      for (const piece of ["Here ", "is ", "a ", "poll."]) turn.say(piece);
    };
    const out = io();
    await provider.runTurn(request("make a poll"), out);
    expect(out.chunks).toEqual(["Here ", "is ", "a ", "poll."]);
    expect(inputs).toEqual(["make a poll"]);
    expect(provider.name).toBe("oar");
    expect(provider.model).toBe("test-model");
    expect(provider.remembersConversation).toBe(true);
  });

  it("a tool call during a turn reaches THAT turn's tools; after it nothing is reached", async () => {
    const { provider, script, opens, endpoints } = rig();
    const calls: string[] = [];
    const tools = (label: string): AgentTools => ({
      readState: async (surfaceId) => (calls.push(`${label}:read:${surfaceId}`), { ok: true, surfaceId, revision: 3, entries: { votes: { amy: "tea" } } }),
      patchState: async (surfaceId, key, value, expectedRevision) => (calls.push(`${label}:patch:${surfaceId}:${key}:${JSON.stringify(value)}:${expectedRevision}`), { ok: false, kind: "conflict", error: "the surface is at revision 4" }),
    });
    const seen: unknown[] = [];
    script.turn = async (turn) => {
      const server = serverOf(turn.options);
      await turn.tool("mcp__sprout__read_state", "{}", async () => void seen.push(await mcpCall(server, "read_state", { surfaceId: "ui-1" })));
      await turn.tool("mcp__sprout__patch_state", "{}", async () => void seen.push(await mcpCall(server, "patch_state", { surfaceId: "ui-1", key: "note", value: { a: 1 }, expectedRevision: 3 })));
      // Without the process's token there is no answer at all, also while its turn runs.
      unauthorized.push((await mcpCall(server, "read_state", { surfaceId: "ui-1" }, {})).status, (await mcpCall(server, "read_state", { surfaceId: "ui-1" }, { Authorization: "Bearer wrong" })).status);
      turn.say("done");
    };
    const unauthorized: number[] = [];
    await provider.runTurn(request("first"), io({ tools: tools("t1") }));
    expect(calls).toEqual(["t1:read:ui-1", 't1:patch:ui-1:note:{"a":1}:3']);
    expect(seen).toEqual([
      { status: 200, isError: false, body: { ok: true, surfaceId: "ui-1", revision: 3, entries: { votes: { amy: "tea" } } } },
      { status: 200, isError: true, body: { ok: false, kind: "conflict", error: "the surface is at revision 4" } },
    ]);

    expect(unauthorized).toEqual([401, 401]);

    // The turn has ended: its endpoint is gone (the port is closed), and its handlers, were
    // a request still to reach them, answer with an error and reach no tool.
    await provider.settled();
    const first = endpoints[0]!;
    expect(first.server).toEqual(serverOf(opens[0]!));
    await expect(mcpCall(first.server, "patch_state", { surfaceId: "ui-1", key: "note", value: "late", expectedRevision: 4 })).rejects.toThrow();
    for (const tool of first.tools) expect(resultOf(await tool.handler({ surfaceId: "ui-1", key: "note", value: "late", expectedRevision: 4 }, { signal: new AbortController().signal }))).toEqual({ isError: true, body: ENDED });
    expect(calls).toHaveLength(2);

    // The next turn has a process, an endpoint and a token of its own; its calls go to ITS tools.
    script.turn = async (turn) => {
      await turn.tool("mcp__sprout__read_state", "{}", async () => void (await mcpCall(serverOf(turn.options), "read_state", { surfaceId: "ui-2" })));
    };
    await provider.runTurn(request("second"), io({ tools: tools("t2") }));
    expect(calls.slice(2)).toEqual(["t2:read:ui-2"]);
    expect(endpoints).toHaveLength(2);
    expect(endpoints[1]!.server.headers).not.toEqual(first.server.headers);
    expect(opens.map((o) => o.resume)).toEqual([undefined, provider.sessionId("channel-1")]);
  });

  it("a capability is armed once, for one turn, and never again", async () => {
    const capability = new TurnCapability();
    const calls: string[] = [];
    const tools = (label: string): AgentTools => ({ ...noTools, readState: async (surfaceId) => (calls.push(`${label}:${surfaceId}`), { ok: true, surfaceId }) });
    const [read] = capabilityTools(capability);
    const call = async () => resultOf(await read!.handler({ surfaceId: "ui-1" }, { signal: new AbortController().signal }));
    expect(await call()).toEqual({ isError: true, body: NOT_YET });
    capability.arm(tools("a"));
    expect(await call()).toEqual({ isError: false, body: { ok: true, surfaceId: "ui-1" } });
    expect(() => capability.arm(tools("b"))).toThrow("a process runs one turn only");
    capability.end();
    expect(await call()).toEqual({ isError: true, body: ENDED });
    expect(() => capability.arm(tools("b"))).toThrow("a process runs one turn only");
    expect(await call()).toEqual({ isError: true, body: ENDED });
    expect(calls).toEqual(["a:ui-1"]);
    // Ended before it was ever armed (an open that failed, a shutdown): the same.
    const unused = new TurnCapability();
    unused.end();
    expect(() => unused.arm(tools("c"))).toThrow();
  });

  it("a tool that throws answers the model with this server's words only", async () => {
    const { provider, script } = rig();
    let reply: unknown;
    script.turn = async (turn) => {
      await turn.tool("mcp__sprout__read_state", "{}", async () => void (reply = await mcpCall(serverOf(turn.options), "read_state", { surfaceId: "ui-1" })));
    };
    await provider.runTurn(request("x"), io({ tools: { ...noTools, readState: async () => Promise.reject(new Error("/secret/path leaked")) } }));
    expect(reply).toEqual({ status: 200, isError: true, body: { ok: false, error: "the tool call failed on the server" } });
  });

  it("an abort ends the turn as cancelled, ends its tools, and the session goes on", async () => {
    const { provider, script, opens, endpoints } = rig();
    const abort = new AbortController();
    script.turn = async (turn) => {
      turn.say("starting");
      abort.abort();
      await new Promise<void>((resolve) => turn.signal.addEventListener("abort", () => resolve(), { once: true }));
      turn.say("never said");
    };
    const out = io({ signal: abort.signal });
    await expect(provider.runTurn(request("long"), out)).rejects.toMatchObject({ name: "ProviderError", message: "the turn was cancelled or ran past its deadline" });
    expect(out.chunks).toEqual(["starting"]);
    // In the step in which the turn ended, before anything else ran: its tools are dead.
    expect(resultOf(await endpoints[0]!.tools[0]!.handler({ surfaceId: "ui-1" }, { signal: new AbortController().signal }))).toEqual({ isError: true, body: ENDED });

    script.turn = (turn) => turn.say("still here");
    const next = io();
    await provider.runTurn(request("again"), next);
    expect(next.chunks).toEqual(["still here"]);
    expect(opens.map((o) => o.resume)).toEqual([undefined, provider.sessionId("channel-1")]);

    // A signal that is already aborted starts nothing.
    const dead = new AbortController();
    dead.abort();
    await expect(provider.runTurn(request("no"), io({ signal: dead.signal }))).rejects.toMatchObject({ name: "ProviderError" });
  });

  it("a failed turn is a ProviderError that names the class, not the runtime's text", async () => {
    const { provider, script, opens } = rig();
    script.turn = () => {
      throw new Error("native text with /a/private/path");
    };
    const failure = await provider.runTurn(request("x"), io()).then(() => null, (error: Error) => error);
    expect(failure).toMatchObject({ name: "ProviderError", message: "the agent session reported a failed turn (unknown)" });
    // Its process is ended like any turn's; the next turn resumes the session.
    await provider.settled();
    expect(provider.open).toBe(0);
    script.turn = (turn) => turn.say("back");
    await provider.runTurn(request("y"), io());
    expect(opens).toHaveLength(2);
    expect(opens[1]!.resume).toBe(provider.sessionId("channel-1"));
  });
});

describe("the OAR provider: sessions", () => {
  it("the turns of a scope are one session, each in a process of its own; another scope has its own session", async () => {
    const { provider, opens, inputs, endpoints } = rig();
    await provider.runTurn(request("one"), io());
    const id = provider.sessionId("channel-1")!;
    await provider.runTurn(request("two"), io());
    await provider.runTurn(request("three"), io());
    expect(provider.sessionId("channel-1")).toBe(id);
    expect(opens.map((o) => o.resume)).toEqual([undefined, id, id]);
    expect(inputs).toEqual(["one", "two", "three"]);
    // One directory, three endpoints, three tokens.
    expect(new Set(opens.map((o) => o.cwd)).size).toBe(1);
    expect(new Set(endpoints.map((e) => e.server.headers!.Authorization)).size).toBe(3);
    await provider.runTurn(request("other", { scopeId: "channel-2" }), io());
    expect(provider.sessionId("channel-2")).not.toBe(id);
    expect(opens[3]!.resume).toBeUndefined();
    expect(opens[3]!.cwd).not.toBe(opens[0]!.cwd);
    // Nothing stays open behind a turn when no process is opened ahead.
    await provider.settled();
    expect(provider.open).toBe(0);
  });

  it("keeps scopeId -> session id in a private file and a new provider resumes it, locked down again", async () => {
    const first = rig();
    await first.provider.runTurn(request("one"), io());
    const id = first.provider.sessionId("channel-1")!;
    expect(id).toBeTruthy();
    const file = join(first.dataDir, "oar-sessions.json");
    expect(savedFile(first.dataDir)).toEqual({ format: 1, sessions: { "channel-1": { sessionId: id, logId: null, seen: -1 } } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    await first.provider.dispose();

    const second = rig(first.dataDir);
    expect(second.provider.sessionId("channel-1")).toBe(id);
    await second.provider.runTurn(request("two"), io());
    expect(second.opens).toHaveLength(1);
    expect(second.opens[0]!.resume).toBe(id);
    expect(second.provider.sessionId("channel-1")).toBe(id);
    // The resume carries the whole lock-down: the same options but for `resume` and the new server.
    const { resume: _resume, mcpServers, ...again } = second.opens[0]!;
    const { mcpServers: before, ...fresh } = first.opens[0]!;
    expect(again).toEqual(fresh);
    expect(mcpServers).toHaveLength(1);
    expect(before).toHaveLength(1);
  });

  it("a session the runtime no longer knows (SessionNotFoundError) is replaced by a new one", async () => {
    const first = rig();
    await first.provider.runTurn(request("one", { memory: { logId: "L", before: 0, after: 2, userText: "short one" } }), io());
    const old = first.provider.sessionId("channel-1")!;
    await first.provider.dispose();

    const second = rig(first.dataDir);
    second.gone.add(old);
    // The marks say "the session knows the rest", but the session is new: the full text goes.
    await second.provider.runTurn(request("FULL two", { memory: { logId: "L", before: 2, after: 4, userText: "short two" } }), io());
    expect(second.opens.map((o) => o.resume)).toEqual([old, undefined]);
    expect(second.inputs).toEqual(["FULL two"]);
    expect(second.endpoints).toHaveLength(1);
    const now = second.provider.sessionId("channel-1")!;
    expect(now).not.toBe(old);
    expect(savedFile(first.dataDir).sessions["channel-1"]).toEqual({ sessionId: now, logId: "L", seen: 4 });
    // Any other failure of an open is not taken for a missing session.
    const third = rig();
    third.fail.open = new Error("spawn failed: /private/thing");
    await expect(third.provider.runTurn(request("x"), io())).rejects.toMatchObject({ name: "ProviderError", message: "the agent session could not be opened" });
  });

  it("an unreadable session file starts the sessions anew instead of stopping the server", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "oar-sessions.json"), "{not json");
    const lines: string[] = [];
    const { provider, opens } = rig(dataDir, { log: (line) => void lines.push(line) });
    await provider.runTurn(request("one"), io());
    expect(opens[0]!.resume).toBeUndefined();
    expect(lines.join("\n")).toContain("could not be read");
    expect(savedFile(dataDir).sessions["channel-1"]!.sessionId).toBe(provider.sessionId("channel-1"));
  });

  it("opens the next turn's process when a turn has ended; it waits unarmed and is used once", async () => {
    const { provider, opens, endpoints, script } = rig(tempDir(), { prewarm: true });
    await provider.runTurn(request("one"), io());
    const id = provider.sessionId("channel-1")!;
    await provider.settled();
    // The first turn's process is gone; the second turn's is there already, with its own endpoint.
    expect(provider.open).toBe(1);
    expect(opens.map((o) => o.resume)).toEqual([undefined, id]);
    const waiting = endpoints[1]!;
    expect(waiting.server.headers).not.toEqual(endpoints[0]!.server.headers);
    // Nobody's turn runs on it yet: a call is refused and reaches nothing.
    expect(await mcpCall(waiting.server, "read_state", { surfaceId: "ui-1" })).toEqual({ status: 200, isError: true, body: NOT_YET });

    const calls: string[] = [];
    let during: unknown;
    script.turn = async (turn) => {
      // The turn runs on the process that waited: no open in between.
      expect(serverOf(turn.options)).toEqual(waiting.server);
      await turn.tool("mcp__sprout__read_state", "{}", async () => void (during = await mcpCall(waiting.server, "read_state", { surfaceId: "ui-1" })));
    };
    await provider.runTurn(request("two"), io({ tools: { ...noTools, readState: async (surfaceId) => (calls.push(surfaceId), { ok: true, surfaceId }) } }));
    expect(during).toEqual({ status: 200, isError: false, body: { ok: true, surfaceId: "ui-1" } });
    expect(calls).toEqual(["ui-1"]);
    // Used once: ended with its turn, and a third process waits for the third turn.
    expect(resultOf(await waiting.tools[0]!.handler({ surfaceId: "ui-1" }, { signal: new AbortController().signal }))).toEqual({ isError: true, body: ENDED });
    await provider.settled();
    await expect(mcpCall(waiting.server, "read_state", { surfaceId: "ui-1" })).rejects.toThrow();
    expect(opens.map((o) => o.resume)).toEqual([undefined, id, id]);
    expect(provider.open).toBe(1);
    expect(calls).toEqual(["ui-1"]);
  });

  it("a waiting process that has ended meanwhile is replaced, and the turn still runs", async () => {
    const dataDir = tempDir();
    const made = rig(dataDir, { prewarm: true });
    await made.provider.runTurn(request("one"), io());
    await made.provider.settled();
    // The process that waits dies behind the provider's back (its session is disposed).
    const sessions = (made.provider as unknown as { waiting: Map<string, { session: { dispose(): Promise<void> } }> }).waiting;
    await sessions.get("channel-1")!.session.dispose();
    const out = io();
    await made.provider.runTurn(request("two"), out);
    expect(out.chunks).toEqual(["ok"]);
    expect(made.inputs).toEqual(["one", "two"]);
    // one, the one that waited and died, the one opened for the turn.
    expect(made.opens.slice(0, 3).map((o) => o.resume)).toEqual([undefined, made.provider.sessionId("channel-1"), made.provider.sessionId("channel-1")]);
  });

  it("ends a waiting process nobody used for the idle time; the next turn opens its own", async () => {
    const { provider, opens, endpoints, clock } = rig(tempDir(), { idleMs: 10_000, prewarm: true });
    await provider.runTurn(request("one"), io());
    await provider.settled();
    await provider.runTurn(request("other", { scopeId: "channel-2" }), io());
    await provider.settled();
    const id = provider.sessionId("channel-1")!;
    expect(provider.open).toBe(2);
    clock.now += 9_000;
    await provider.runTurn(request("keeps channel-2 fresh", { scopeId: "channel-2" }), io());
    await provider.settled();
    await provider.disposeIdle();
    expect(provider.open).toBe(2);
    clock.now += 2_000;
    await provider.disposeIdle();
    expect(provider.open).toBe(1);
    // Its endpoint went with it (channel-1's waiting process was the second open).
    expect(opens[1]!.resume).toBe(id);
    await expect(mcpCall(endpoints[1]!.server, "read_state", { surfaceId: "ui-1" })).rejects.toThrow();
    const before = opens.length;
    await provider.runTurn(request("two"), io());
    expect(opens[before]!.resume).toBe(id);
    await provider.settled();
    expect(provider.open).toBe(2);
  });

  it("dispose ends every process and its tools; the provider then refuses turns", async () => {
    const { provider, endpoints } = rig(tempDir(), { prewarm: true });
    await provider.runTurn(request("one"), io());
    await provider.runTurn(request("two", { scopeId: "channel-2" }), io());
    await provider.settled();
    expect(provider.open).toBe(2);
    await provider.dispose();
    expect(provider.open).toBe(0);
    expect(endpoints).toHaveLength(4);
    for (const endpoint of endpoints) {
      await expect(mcpCall(endpoint.server, "read_state", { surfaceId: "ui-1" })).rejects.toThrow();
      expect(resultOf(await endpoint.tools[0]!.handler({ surfaceId: "ui-1" }, { signal: new AbortController().signal }))).toEqual({ isError: true, body: ENDED });
    }
    await expect(provider.runTurn(request("three"), io())).rejects.toMatchObject({ name: "ProviderError" });
    // The ids stay for the next start.
    expect(Object.keys(savedFile(rigs[0]!.dataDir).sessions).sort()).toEqual(["channel-1", "channel-2"]);
  });

  it("a shutdown while a turn's process is being replaced leaves nothing open", async () => {
    const { provider } = rig(tempDir(), { prewarm: true });
    await provider.runTurn(request("one"), io());
    // Not settled: the first process is being ended and the second opened.
    await provider.dispose();
    expect(provider.open).toBe(0);
  });

  it("a turn without a scope gets a session of its own that is gone afterwards", async () => {
    const { provider, opens, dataDir } = rig();
    const out = io();
    await provider.runTurn(request("alone", { scopeId: null }), out);
    expect(out.chunks).toEqual(["ok"]);
    expect(provider.open).toBe(0);
    expect(opens).toHaveLength(1);
    expect(opens[0]!.resume).toBeUndefined();
    expect(existsSync(opens[0]!.cwd)).toBe(false);
    expect(existsSync(join(dataDir, "oar-sessions.json"))).toBe(false);
    const { cwd: _cwd, mcpServers: _mcpServers, ...rest } = opens[0]!;
    const { cwd: _c, mcpServers: _m, ...locked } = lockedSessionOptions({ cwd: "/x", model: "test-model", systemPrompt: SYSTEM + OAR_TOOL_NOTE, server: serverOf(opens[0]!), inherited: INHERITED });
    expect(rest).toEqual(locked);
  });
});

describe("the OAR provider: the lock-down", () => {
  it("opens a session with exactly the locked options, on a first open and on a resume", async () => {
    const first = rig();
    await first.provider.runTurn(request("one"), io());
    await first.provider.dispose();
    const second = rig(first.dataDir);
    await second.provider.runTurn(request("two"), io());

    for (const [options, resumed] of [[first.opens[0]!, false], [second.opens[0]!, true]] as const) {
      const server = serverOf(options);
      expect(options).toEqual({
        cwd: options.cwd,
        model: "test-model",
        systemPrompt: `${SYSTEM}\n\nIn this session the two tools are called mcp__sprout__read_state and mcp__sprout__patch_state. You have no other tools: no shell, no files, no web.\n`,
        mcpServers: [{ name: "sprout", type: "http", url: server.url, headers: { Authorization: server.headers!.Authorization } }],
        // Every variable this process had, removed, but HOME PATH USER LOGNAME LANG; two switches set.
        env: { ANTHROPIC_API_KEY: null, SPROUT_ACCESS_TOKEN_FILE: null, CLAUDECODE: null, SSH_AUTH_SOCK: null, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
        launchArgs: ["--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--permission-mode", "dontAsk", "--allowedTools", "mcp__sprout__read_state,mcp__sprout__patch_state"],
        retainedBytes: 4 * 1024 * 1024,
        ...(resumed ? { resume: first.provider.sessionId("channel-1") } : {}),
      });
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(server.headers!.Authorization).toMatch(/^Bearer [\w-]{40,}$/);
      // Not one of the options that would loosen it.
      expect(options).not.toHaveProperty("userConfiguration");
      expect(options).not.toHaveProperty("additionalDirectories");
      expect(options.launchArgs!.join(" ")).not.toMatch(/dangerously|bypass/);
    }
    // A stable directory of the conversation's own, under the data directory, and empty.
    expect(second.opens[0]!.cwd).toBe(first.opens[0]!.cwd);
    expect(first.opens[0]!.cwd.startsWith(join(first.dataDir, "oar-cwd") + "/")).toBe(true);
    expect(readdirSync(first.opens[0]!.cwd)).toEqual([]);
    expect(statSync(first.opens[0]!.cwd).mode & 0o777).toBe(0o700);
    expect(OAR_LAUNCH_ARGS).toEqual(first.opens[0]!.launchArgs);
    expect(OAR_RETAINED_BYTES).toBe(first.opens[0]!.retainedBytes);
  });

  it("the environment overlay removes whatever this process has, by name", () => {
    const env = lockedEnv({ HOME: "/h", PATH: "/p", USER: "u", LOGNAME: "u", LANG: "C", AWS_SECRET_ACCESS_KEY: "x", NODE_OPTIONS: "--inspect", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" });
    expect(env).toEqual({ AWS_SECRET_ACCESS_KEY: null, NODE_OPTIONS: null, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" });
    // The real one: nothing of this process survives but the five names.
    const real = lockedEnv();
    for (const name of Object.keys(process.env)) expect(["HOME", "PATH", "USER", "LOGNAME", "LANG"].includes(name) || real[name] === null || name in { CLAUDE_CODE_DISABLE_AUTO_MEMORY: 1, ENABLE_CLAUDEAI_MCP_SERVERS: 1 }).toBe(true);
    expect(() => lockedSessionOptions({ cwd: "/x", model: "m", systemPrompt: "s", server: { name: "other", type: "http", url: "http://127.0.0.1:1/mcp" } })).toThrow();
  });

  it("does not start an agent in a directory that has content", async () => {
    const { provider, opens } = rig();
    await provider.runTurn(request("one"), io());
    const cwd = opens[0]!.cwd;
    await provider.dispose();
    const again = rig(rigs[0]!.dataDir);
    mkdirSync(join(cwd, "planted"));
    await expect(again.provider.runTurn(request("two"), io())).rejects.toMatchObject({ name: "ProviderError", message: "the agent's working directory is not empty; the session was not started" });
    expect(again.opens).toHaveLength(0);
  });
});

describe("the OAR provider: what a turn is told (TurnMemory)", () => {
  const memory = (before: number, after: number, logId = "log-A"): TurnMemory => ({ logId, before, after, userText: `SHORT ${before}->${after}` });

  it("sends the short text only to a session that was given every turn before it", async () => {
    const { provider, inputs, opens, dataDir } = rig();
    // A new session: the full text, whatever the marks say.
    await provider.runTurn(request("FULL 1", { memory: memory(0, 2) }), io());
    // It was given the log up to 2: the short text is enough.
    await provider.runTurn(request("FULL 2", { memory: memory(2, 4) }), io());
    // A message it was never given (seq 5 and 6, another provider's turn): the full text, same session.
    await provider.runTurn(request("FULL 3", { memory: memory(6, 8) }), io());
    await provider.runTurn(request("FULL 4", { memory: memory(8, 10) }), io());
    // The same turn delivered again (an action after a restart): it was given it already.
    await provider.runTurn(request("FULL 4 again", { memory: memory(8, 10) }), io());
    // A turn without marks (not a chat): the text it has.
    await provider.runTurn(request("PLAIN"), io());
    expect(inputs).toEqual(["FULL 1", "SHORT 2->4", "FULL 3", "SHORT 8->10", "SHORT 8->10", "PLAIN"]);
    // One session all along: every open after the first resumes it.
    expect(opens.map((o) => o.resume)).toEqual([undefined, ...Array.from({ length: 5 }, () => provider.sessionId("channel-1"))]);
    expect(savedFile(dataDir).sessions["channel-1"]).toMatchObject({ logId: "log-A", seen: 10 });
  });

  it("starts a NEW session when the session knows a log the host does not show", async () => {
    const { provider, inputs, opens } = rig();
    await provider.runTurn(request("FULL 1", { memory: memory(0, 2) }), io());
    await provider.runTurn(request("FULL 2", { memory: memory(2, 4) }), io());
    const old = provider.sessionId("channel-1");
    // Another log under the same scope id (the state file was replaced).
    await provider.runTurn(request("FULL other log", { memory: memory(2, 4, "log-B") }), io());
    expect(provider.sessionId("channel-1")).not.toBe(old);
    expect(opens.map((o) => o.resume)).toEqual([undefined, old, undefined]);
    // The same log, but shorter than what the session was given.
    await provider.runTurn(request("FULL 3", { memory: memory(4, 6, "log-B") }), io());
    const middle = provider.sessionId("channel-1");
    await provider.runTurn(request("FULL rewound", { memory: memory(0, 2, "log-B") }), io());
    expect(provider.sessionId("channel-1")).not.toBe(middle);
    expect(inputs).toEqual(["FULL 1", "SHORT 2->4", "FULL other log", "SHORT 4->6", "FULL rewound"]);
    expect(opens.map((o) => o.resume)).toEqual([undefined, old, undefined, middle, undefined]);
  });

  it("the marks move when the session took the prompt, also when the turn was cancelled", async () => {
    const { provider, inputs, script } = rig();
    await provider.runTurn(request("FULL 1", { memory: memory(0, 2) }), io());
    const abort = new AbortController();
    script.turn = async (turn) => {
      abort.abort();
      await new Promise<void>((resolve) => turn.signal.addEventListener("abort", () => resolve(), { once: true }));
    };
    await expect(provider.runTurn(request("FULL 2", { memory: memory(2, 4) }), io({ signal: abort.signal }))).rejects.toMatchObject({ name: "ProviderError" });
    script.turn = (turn) => turn.say("ok");
    await provider.runTurn(request("FULL 3", { memory: memory(4, 6) }), io());
    expect(inputs).toEqual(["FULL 1", "SHORT 2->4", "SHORT 4->6"]);
  });
});

describe("the OAR provider: a request of an earlier turn (the source binding)", () => {
  const deferred = <T = void>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
  };
  const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
  const SIGNAL = { signal: new AbortController().signal };
  /** What became of a request made at an address that should be dead. A reused port answers 401. */
  const refusedAt = (server: HttpServer, name: string, args: Record<string, unknown>) =>
    mcpCall(server, name, args).then(
      (reply) => (reply.status === 401 ? "refused" : `ANSWERED ${reply.status} ${JSON.stringify(reply.body)}`),
      () => "refused",
    );

  for (const prewarm of [false, true]) {
    it(`turn A's request, held until turn B runs on the same surface, reaches nothing (${prewarm ? "B's process opened ahead" : "B's process opened by B"})`, async () => {
      const { provider, script, endpoints } = rig(tempDir(), { prewarm });
      const calls: string[] = [];
      const gate = deferred();
      const entered = deferred();
      const tools = (label: string, hold?: Promise<void>): AgentTools => ({
        readState: async (surfaceId) => (calls.push(`${label}:read:${surfaceId}`), { ok: true, surfaceId, revision: 5, entries: {} }),
        patchState: async (surfaceId, key, _value, expectedRevision) => {
          // What a tool does, it does on entry (as app.ts's tools do); `hold` only delays its answer.
          calls.push(`${label}:patch:${surfaceId}:${key}`);
          entered.resolve();
          if (hold) await hold;
          return { ok: true, kind: "accepted", revision: expectedRevision + 1 };
        },
      });
      const patch = (key: string) => ({ surfaceId: "ui-1", key, value: "from A", expectedRevision: 5 });

      // ---- turn A: three of its requests are still out when it is cancelled.
      const abortA = new AbortController();
      let serverA!: HttpServer;
      let held!: ReturnType<typeof heldCall>;
      let insideHttp!: Promise<string>;
      let insideHandler!: Promise<{ isError: boolean; body: ToolResult }>;
      script.turn = async (turn) => {
        serverA = serverOf(turn.options);
        const mine = endpoints.find((e) => e.server.url === serverA.url && e.server.headers!.Authorization === serverA.headers!.Authorization)!;
        // 1. On its way: A's endpoint, A's credential, all of the body but its last bytes.
        held = heldCall(serverA, "patch_state", patch("held-in-transit"));
        await held.sent;
        // 2. Inside A's tool when A ends: once over HTTP, once straight through A's handler.
        insideHandler = Promise.resolve(mine.tools[1]!.handler(patch("inside-the-tool"), SIGNAL)).then(resultOf);
        await entered.promise;
        insideHttp = mcpCall(serverA, "patch_state", patch("inside-the-tool-http")).then(
          (reply) => `ANSWERED ${JSON.stringify(reply.body)}`,
          () => "dropped",
        );
        while (!calls.includes("A:patch:ui-1:inside-the-tool-http")) await new Promise((resolve) => setTimeout(resolve, 5));
        abortA.abort();
        await aborted(turn.signal);
      };
      await expect(provider.runTurn(request("A"), io({ tools: tools("A", gate.promise), signal: abortA.signal }))).rejects.toMatchObject({ message: "the turn was cancelled or ran past its deadline" });
      // What A did while A ran is A's. The held request did nothing yet.
      expect(calls).toEqual(["A:patch:ui-1:inside-the-tool", "A:patch:ui-1:inside-the-tool-http"]);
      const endpointA = endpoints.find((e) => e.server.url === serverA.url && e.server.headers!.Authorization === serverA.headers!.Authorization)!;

      // ---- turn B: the same conversation, the same surface. Now A's requests are let go.
      const late: Record<string, unknown> = {};
      script.turn = async (turn) => {
        const serverB = serverOf(turn.options);
        late.sameCredential = serverB.headers!.Authorization === serverA.headers!.Authorization;
        // The held request's last bytes are sent.
        held.release();
        late.held = await held.outcome;
        // The same request, made again from the start, at A's address.
        late.again = await refusedAt(serverA, "patch_state", patch("sent-again"));
        // A's credential at B's endpoint.
        late.crossed = (await mcpCall(serverB, "patch_state", patch("crossed"), serverA.headers)).status;
        // A request that enters A's handlers only now (however it got there).
        late.handlers = [resultOf(await endpointA.tools[0]!.handler({ surfaceId: "ui-1" }, SIGNAL)), resultOf(await endpointA.tools[1]!.handler(patch("enters-the-handler-late"), SIGNAL))];
        // The calls that were inside A's tool get their answers now.
        gate.resolve();
        late.insideHandler = await insideHandler;
        late.insideHttp = await insideHttp;
        // And B's own call is B's.
        await turn.tool("mcp__sprout__read_state", "{}", async () => void (late.own = await mcpCall(serverB, "read_state", { surfaceId: "ui-1" })));
      };
      await provider.runTurn(request("B"), io({ tools: tools("B") }));

      expect(late.sameCredential).toBe(false);
      expect(late.held).not.toHaveProperty("body");
      expect(late.held).toHaveProperty("error");
      expect(late.again).toBe("refused");
      expect(late.crossed).toBe(401);
      expect(late.handlers).toEqual([{ isError: true, body: ENDED }, { isError: true, body: ENDED }]);
      // A late caller is not told what the tool found.
      expect(late.insideHandler).toEqual({ isError: true, body: ENDED });
      expect(late.insideHttp).toBe("dropped");
      expect(late.own).toEqual({ status: 200, isError: false, body: { ok: true, surfaceId: "ui-1", revision: 5, entries: {} } });
      // Nothing of A's landed in B, and nothing of A's ran after A.
      expect(calls).toEqual(["A:patch:ui-1:inside-the-tool", "A:patch:ui-1:inside-the-tool-http", "B:read:ui-1"]);
    });
  }

  it("behind the app: A's held patch passes every check of the surface (same id, right revision) and still writes nothing in B", async () => {
    const SCOPE = "channel-1";
    const block = (id: string, source: string) => `Here.\n\n\`\`\`genui id=${id}\n${source.endsWith("\n") ? source : `${source}\n`}\`\`\`\n`;
    const dataDir = tempDir();
    const { provider, script, endpoints } = rig(dataDir, { prewarm: true });
    const app = makeApp(dataDir, { provider });
    const say = (prompt: string, id: string, signal: AbortSignal, target?: string) => app.generate(A, { viewerId: "a", prompt }, () => undefined, signal, { scopeId: SCOPE, clientMessageId: id, delivery: "stream", ...(target ? { target: { messageId: target } } : {}) });
    const none = new AbortController().signal;

    script.turn = (turn) => turn.say(block("ui-1", TODO_SOURCE));
    await say("a to-do list", "m1", none);
    const owner = () => app.messages(SCOPE).find((m): m is ChatAgentMessage => m.kind === "agent" && m.source !== undefined)!;
    const identity = owner().surface!;
    expect(owner().sourceRevision).toBe(1);
    expect(app.propose(A, init(identity, "op-1", { note: "kept" })).kind).toBe("accepted");
    const state = () => app.read(A, identity)!;
    expect(state().revision).toBe(1);

    // ---- turn A, about ui-1: it starts a patch that would be accepted, and is stopped.
    const stop = new AbortController();
    let serverA!: HttpServer;
    let held!: ReturnType<typeof heldCall>;
    const fromA = { surfaceId: "ui-1", key: "fromA", value: "late", expectedRevision: 1 };
    script.turn = async (turn) => {
      serverA = serverOf(turn.options);
      held = heldCall(serverA, "patch_state", fromA);
      await held.sent;
      stop.abort();
      await aborted(turn.signal);
    };
    await say("add a field", "m2", stop.signal, owner().id);
    const messageA = app.messages(SCOPE).find((m): m is ChatAgentMessage => m.kind === "agent" && m.status === "cancelled")!;
    expect(messageA).toMatchObject({ status: "cancelled", tools: [] });
    const endpointA = endpoints.find((e) => e.server.url === serverA.url && e.server.headers!.Authorization === serverA.headers!.Authorization)!;

    // ---- turn B, about the SAME surface: it gets a new source revision. A's request is let go in it.
    const late: Record<string, unknown> = {};
    script.turn = async (turn) => {
      const serverB = serverOf(turn.options);
      held.release();
      late.held = await held.outcome;
      late.again = await refusedAt(serverA, "patch_state", fromA);
      late.crossed = (await mcpCall(serverB, "patch_state", fromA, serverA.headers)).status;
      late.handler = resultOf(await endpointA.tools[1]!.handler(fromA, SIGNAL));
      late.read = resultOf(await endpointA.tools[0]!.handler({ surfaceId: "ui-1" }, SIGNAL));
      // The surface is exactly where A's patch expected it: only its origin is wrong.
      late.stateThen = state();
      await turn.tool("mcp__sprout__patch_state", "{}", async () => void (late.own = await mcpCall(serverB, "patch_state", { surfaceId: "ui-1", key: "fromB", value: "b", expectedRevision: 1 })));
      turn.say(block("ui-1", TODO_SOURCE_REVISED));
    };
    await say("restyle it", "m3", none, owner().id);

    expect(late.held).not.toHaveProperty("body");
    expect(late.again).toBe("refused");
    expect(late.crossed).toBe(401);
    expect(late.handler).toEqual({ isError: true, body: ENDED });
    expect(late.read).toEqual({ isError: true, body: ENDED });
    expect(late.stateThen).toMatchObject({ revision: 1, state: { note: "kept" } });
    expect(late.own).toMatchObject({ status: 200, isError: false, body: { ok: true, kind: "accepted", revision: 2 } });
    // The surface: the same identity, a new source revision, and B's write alone.
    expect(owner().sourceRevision).toBe(2);
    expect(owner().surface).toEqual(identity);
    expect(state()).toMatchObject({ revision: 2, state: { note: "kept", fromB: "b" } });
    expect(state().state).not.toHaveProperty("fromA");
    // The journals: B's one call in B's message, nothing in A's.
    const messageB = app.messages(SCOPE).at(-1) as ChatAgentMessage;
    expect(messageB).toMatchObject({ status: "done", tools: ["patch_state(ui-1, fromB, expectedRevision 1) -> ok"] });
    expect((app.messages(SCOPE).find((m) => m.id === messageA.id) as ChatAgentMessage).tools).toEqual([]);

    // After B: neither turn's tools write any more, with a revision that would be right.
    await provider.settled();
    const after = { surfaceId: "ui-1", key: "after", value: 1, expectedRevision: 2 };
    for (const endpoint of endpoints.slice(0, -1)) expect(resultOf(await endpoint.tools[1]!.handler(after, SIGNAL))).toEqual({ isError: true, body: ENDED });
    // The process that waits for the next turn: not armed, so nothing either.
    expect(resultOf(await endpoints.at(-1)!.tools[1]!.handler(after, SIGNAL))).toEqual({ isError: true, body: NOT_YET });
    expect(state()).toMatchObject({ revision: 2 });
    expect(state().state).not.toHaveProperty("after");
  });
});

describe("the OAR provider: the runtime's transcripts", () => {
  const memory = (before: number, after: number, logId: string): TurnMemory => ({ logId, before, after, userText: "short" });
  const slug = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");
  /** What claude would have written for the session of an open. */
  const transcript = (made: Rig, open: SessionOptions, sessionId: string) => {
    const directory = join(made.dataDir, "transcripts", slug(realpathSync(open.cwd)));
    mkdirSync(directory, { recursive: true });
    const file = join(directory, `${sessionId}.jsonl`);
    writeFileSync(file, "{}\n");
    return file;
  };

  it("removes the transcript of a session that is replaced for good, and only that file", async () => {
    const lines: string[] = [];
    const made = rig(tempDir(), { log: (line) => void lines.push(line) });
    await made.provider.runTurn(request("one", { memory: memory(0, 2, "log-A") }), io());
    const old = made.provider.sessionId("channel-1")!;
    const file = transcript(made, made.opens[0]!, old);
    const neighbour = join(file, "..", "11111111-2222-3333-4444-555555555555.jsonl");
    writeFileSync(neighbour, "{}\n");
    // A turn on the same session: its transcript stays.
    await made.provider.runTurn(request("two", { memory: memory(2, 4, "log-A") }), io());
    expect(existsSync(file)).toBe(true);
    // The host shows another log: a new session, and the old one's transcript goes.
    await made.provider.runTurn(request("three", { memory: memory(0, 2, "log-B") }), io());
    expect(made.provider.sessionId("channel-1")).not.toBe(old);
    expect(existsSync(file)).toBe(false);
    // Not a file this provider's session wrote: it stays, and so does the directory that holds it.
    expect(existsSync(neighbour)).toBe(true);
    expect(lines).toContain("oar: the transcript of a dropped session was removed");
    // A stop of the provider removes nothing: the conversation can be resumed.
    const kept = transcript(made, made.opens.at(-1)!, made.provider.sessionId("channel-1")!);
    await made.provider.dispose();
    expect(existsSync(kept)).toBe(true);
  });

  it("removes the transcript of a turn without a conversation, with its directory", async () => {
    const made = rig();
    let file = "";
    // Written while the turn runs, as the runtime does, under the id of the session it runs in.
    made.script.turn = (turn) => {
      file = transcript(made, turn.options, made.sessions[0]!);
      turn.say("ok");
    };
    await made.provider.runTurn(request("alone", { scopeId: null }), io());
    expect(made.sessions).toHaveLength(1);
    expect(file).not.toBe("");
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(file, ".."))).toBe(false);
  });

  it("leaves alone what is not a plain file where the transcript is expected", async () => {
    const made = rig();
    await made.provider.runTurn(request("one", { memory: memory(0, 2, "log-A") }), io());
    const old = made.provider.sessionId("channel-1")!;
    const directory = join(made.dataDir, "transcripts", slug(realpathSync(made.opens[0]!.cwd)));
    mkdirSync(join(directory, `${old}.jsonl`), { recursive: true });
    await made.provider.runTurn(request("two", { memory: memory(0, 2, "log-B") }), io());
    expect(existsSync(join(directory, `${old}.jsonl`))).toBe(true);
    // And with no transcript directory at all (`transcripts: null`), nothing is looked for.
    const off = rig(tempDir(), { transcripts: null });
    await off.provider.runTurn(request("one", { scopeId: null }), io());
  });
});

describe("the OAR provider behind the app (a chat channel)", () => {
  const SCOPE = "channel-1";
  const block = (id: string) => `Here.\n\n\`\`\`genui id=${id}\n${TODO_SOURCE.endsWith("\n") ? TODO_SOURCE : `${TODO_SOURCE}\n`}\`\`\`\n`;

  it("gives the session the history once, then only the present state of the interfaces", async () => {
    const dataDir = tempDir();
    const { provider, inputs, script, opens } = rig(dataDir, { prewarm: true });
    const app = makeApp(dataDir, { provider });
    const oneSession = () => expect(opens.slice(1).map((o) => o.resume)).toEqual(opens.slice(1).map(() => provider.sessionId(SCOPE)));
    const say = (prompt: string, id: string) => app.generate(A, { viewerId: "a", prompt }, () => undefined, new AbortController().signal, { scopeId: SCOPE, clientMessageId: id, delivery: "stream" });

    script.turn = (turn) => turn.say(block("ui-1"));
    await say("Make a small poll: tea or coffee", "m1");
    const first = app.messages(SCOPE).find((m) => m.kind === "agent")!;
    expect(first).toMatchObject({ status: "done", provider: "oar" });
    // A reader fills the interface in between the turns.
    const identity = (first as ChatAgentMessage).surface!;
    expect(app.propose(A, init(identity, "op-1", { votes: { amy: "tea" } })).kind).toBe("accepted");

    script.turn = (turn) => turn.say("You asked for a poll; amy voted tea.");
    await say("What did I ask you for?", "m2");

    oneSession();
    expect(opens[0]!.resume).toBeUndefined();
    expect(opens.every((o) => o.systemPrompt === app.system + OAR_TOOL_NOTE)).toBe(true);
    // Turn 1: nothing came before it.
    expect(inputs[0]).not.toContain("<conversation>");
    expect(inputs[0]).toContain("Make a small poll: tea or coffee");
    // Turn 2: no message history, but the interface's state as it is now, and the instructions.
    expect(inputs[1]).not.toContain("<conversation>");
    expect(inputs[1]).not.toContain("Make a small poll");
    expect(inputs[1]).toContain("<interfaces>");
    expect(inputs[1]).toContain('"surfaceId":"ui-1"');
    expect(inputs[1]).toContain('"state":{"votes":{"amy":"tea"}}');
    // The short form carries no source: the session wrote it. (The state engine's view names the field, empty.)
    expect(inputs[1]).toContain('"source":null');
    expect(inputs[1]).not.toContain("useSharedState");
    expect(inputs[1]).toContain('<new_message>\n"What did I ask you for?"\n</new_message>');
    expect(inputs[1]).toContain("```genui id=ui-2");

    // An action's turn: the same session, the short form again, and the tools of the action's surface.
    let read: unknown;
    script.turn = async (turn) => {
      await turn.tool("mcp__sprout__read_state", "{}", async () => void (read = await mcpCall(serverOf(turn.options), "read_state", { surfaceId: "ui-1" })));
      turn.say("Noted.");
    };
    expect(app.action(A, act(identity, "req-1", 1, "reply", { text: "count the votes" }), GESTURE).outcome.kind).toBe("receipt");
    await app.idle();
    oneSession();
    expect(inputs[2]).not.toContain("<conversation>");
    expect(inputs[2]).toContain("<interfaces>");
    expect(inputs[2]).toContain('"isBoundTarget":true');
    expect(inputs[2]).toContain("<action_payload>");
    expect(read).toMatchObject({ isError: false, body: { ok: true, surfaceId: "ui-1", revision: 1, entries: { votes: { amy: "tea" } } } });
    const reply = app.messages(SCOPE).at(-1)!;
    expect(reply).toMatchObject({ kind: "agent", status: "done", text: "Noted.", tools: ["read_state(ui-1) -> ok"] });

    // After a restart of the server: the session is resumed and still gets the short form.
    await provider.dispose();
    const next = rig(dataDir);
    const app2 = makeApp(dataDir, { provider: next.provider });
    await app2.generate(A, { viewerId: "a", prompt: "And now?" }, () => undefined, new AbortController().signal, { scopeId: SCOPE, clientMessageId: "m3", delivery: "stream" });
    expect(next.opens[0]!.resume).toBe(provider.sessionId(SCOPE));
    expect(next.inputs[0]).not.toContain("<conversation>");
    expect(next.inputs[0]).toContain("<interfaces>");

    // A session that is gone gets the whole channel again.
    await next.provider.dispose();
    const last = rig(dataDir);
    last.gone.add(provider.sessionId(SCOPE)!);
    const app3 = makeApp(dataDir, { provider: last.provider });
    await app3.generate(A, { viewerId: "a", prompt: "Still there?" }, () => undefined, new AbortController().signal, { scopeId: SCOPE, clientMessageId: "m4", delivery: "stream" });
    expect(last.inputs[0]).toContain("<conversation>");
    expect(last.inputs[0]).toContain("Make a small poll: tea or coffee");
    expect(last.inputs[0]).not.toContain("<interfaces>");
  });

  it("a provider that does not remember gets no memory field and the whole context, as before", async () => {
    const dataDir = tempDir();
    const requests: TurnRequest[] = [];
    const app = makeApp(dataDir, {
      provider: {
        name: "scripted",
        model: null,
        runTurn: async (turn, out) => {
          requests.push(turn);
          out.text(block("ui-1"));
        },
      },
    });
    for (const id of ["m1", "m2"]) await app.generate(A, { viewerId: "a", prompt: `message ${id}` }, () => undefined, new AbortController().signal, { scopeId: SCOPE, clientMessageId: id, delivery: "stream" });
    expect(requests.map((r) => "memory" in r)).toEqual([false, false]);
    expect(requests.map((r) => r.scopeId)).toEqual([SCOPE, SCOPE]);
    expect(requests[1]!.userText).toContain("<conversation>");
    expect(requests[1]!.userText).toContain("message m1");
  });
});
