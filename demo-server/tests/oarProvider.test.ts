// The OAR provider against OAR's own scripted runtime (@botiverse/oar/testing): a real
// Session (the same records, events and controls as the claude runtime) without a binary,
// a login or a model. The session's MCP server is OAR's real one, called over loopback.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionNotFoundError, promptAndWait, serveMcpTools } from "@botiverse/oar";
import type { McpServer, SessionOptions } from "@botiverse/oar";
import { scriptedRuntime } from "@botiverse/oar/testing";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import { TODO_SOURCE } from "../src/cannedSources";
import { OAR_LAUNCH_ARGS, OAR_RETAINED_BYTES, OAR_TOOL_NOTE, lockedEnv, lockedSessionOptions } from "../src/oarLockdown";
import { OarProvider } from "../src/oarProvider";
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

const INHERITED = { HOME: "/home/someone", PATH: "/usr/bin", USER: "someone", LOGNAME: "someone", LANG: "C.UTF-8", ANTHROPIC_API_KEY: "sk-not-for-the-agent", SPROUT_ACCESS_TOKEN_FILE: "/secret/file", CLAUDECODE: "1", SSH_AUTH_SOCK: "/tmp/agent.sock" };
const SYSTEM = "SYSTEM PROMPT OF THE TEST";

interface Rig {
  provider: OarProvider;
  dataDir: string;
  /** The options of every open the runtime was asked for, in order. */
  opens: SessionOptions[];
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
          return scripted.session(installation, sessionOptions);
        },
      },
      serveMcpTools,
      promptAndWait,
    },
    dataDir,
    model: "test-model",
    inheritedEnv: INHERITED,
    now: () => clock.now,
    ...options,
  });
  const made = { provider, dataDir, opens, inputs, script, gone, fail, clock };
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

  it("a tool call during a turn reaches THAT turn's tools; outside a turn it is refused", async () => {
    const { provider, script, opens } = rig();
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
      turn.say("done");
    };
    await provider.runTurn(request("first"), io({ tools: tools("t1") }));
    expect(calls).toEqual(["t1:read:ui-1", 't1:patch:ui-1:note:{"a":1}:3']);
    expect(seen).toEqual([
      { status: 200, isError: false, body: { ok: true, surfaceId: "ui-1", revision: 3, entries: { votes: { amy: "tea" } } } },
      { status: 200, isError: true, body: { ok: false, kind: "conflict", error: "the surface is at revision 4" } },
    ]);

    // The turn has ended: the same server, the same token, and nothing is reached.
    const server = serverOf(opens[0]!);
    const late = await mcpCall(server, "patch_state", { surfaceId: "ui-1", key: "note", value: "late", expectedRevision: 4 });
    expect(late.isError).toBe(true);
    expect(late.body).toEqual({ ok: false, error: "no turn of this conversation is running: the call was refused" });
    expect((await mcpCall(server, "read_state", { surfaceId: "ui-1" })).body!.ok).toBe(false);
    expect(calls).toHaveLength(2);
    // Without the session's token there is no answer at all.
    expect((await mcpCall(server, "read_state", { surfaceId: "ui-1" }, {})).status).toBe(401);
    expect((await mcpCall(server, "read_state", { surfaceId: "ui-1" }, { Authorization: "Bearer wrong" })).status).toBe(401);

    // The next turn's calls go to the next turn's tools, not to the first one's.
    script.turn = async (turn) => {
      await turn.tool("mcp__sprout__read_state", "{}", async () => void (await mcpCall(serverOf(turn.options), "read_state", { surfaceId: "ui-2" })));
    };
    await provider.runTurn(request("second"), io({ tools: tools("t2") }));
    expect(calls.slice(2)).toEqual(["t2:read:ui-2"]);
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

  it("an abort ends the turn as cancelled, closes the slot, and the session goes on", async () => {
    const { provider, script, opens } = rig();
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
    expect((await mcpCall(serverOf(opens[0]!), "read_state", { surfaceId: "ui-1" })).body!.ok).toBe(false);

    script.turn = (turn) => turn.say("still here");
    const next = io();
    await provider.runTurn(request("again"), next);
    expect(next.chunks).toEqual(["still here"]);
    expect(opens).toHaveLength(1);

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
    // The session was ended; the next turn opens it again by its id.
    expect(provider.open).toBe(0);
    script.turn = (turn) => turn.say("back");
    await provider.runTurn(request("y"), io());
    expect(opens).toHaveLength(2);
    expect(opens[1]!.resume).toBe(provider.sessionId("channel-1"));
  });
});

describe("the OAR provider: sessions", () => {
  it("two turns of a scope use one session; another scope gets its own, with its own tools", async () => {
    const { provider, opens, inputs } = rig();
    await provider.runTurn(request("one"), io());
    await provider.runTurn(request("two"), io());
    expect(opens).toHaveLength(1);
    expect(inputs).toEqual(["one", "two"]);
    await provider.runTurn(request("three", { scopeId: "channel-2" }), io());
    expect(opens).toHaveLength(2);
    expect(provider.open).toBe(2);
    expect(provider.sessionId("channel-1")).not.toBe(provider.sessionId("channel-2"));
    expect(opens[1]!.cwd).not.toBe(opens[0]!.cwd);
    expect(serverOf(opens[1]!).url).not.toBe(serverOf(opens[0]!).url);
    expect(serverOf(opens[1]!).headers).not.toEqual(serverOf(opens[0]!).headers);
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
    const { resume, mcpServers, ...again } = second.opens[0]!;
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

  it("ends a session nobody used for the idle time and resumes it on the next turn", async () => {
    const { provider, opens, clock } = rig(tempDir(), { idleMs: 10_000 });
    await provider.runTurn(request("one"), io());
    await provider.runTurn(request("other", { scopeId: "channel-2" }), io());
    const id = provider.sessionId("channel-1")!;
    clock.now += 9_000;
    await provider.runTurn(request("keeps channel-2 fresh", { scopeId: "channel-2" }), io());
    await provider.disposeIdle();
    expect(provider.open).toBe(2);
    clock.now += 2_000;
    await provider.disposeIdle();
    expect(provider.open).toBe(1);
    // Its tools went with it.
    await expect(mcpCall(serverOf(opens[0]!), "read_state", { surfaceId: "ui-1" })).rejects.toThrow();
    await provider.runTurn(request("two"), io());
    expect(opens).toHaveLength(3);
    expect(opens[2]!.resume).toBe(id);
    expect(provider.open).toBe(2);
  });

  it("dispose ends every session and its tools; the provider then refuses turns", async () => {
    const { provider, opens } = rig();
    await provider.runTurn(request("one"), io());
    await provider.runTurn(request("two", { scopeId: "channel-2" }), io());
    expect(provider.open).toBe(2);
    await provider.dispose();
    expect(provider.open).toBe(0);
    for (const options of opens) await expect(mcpCall(serverOf(options), "read_state", { surfaceId: "ui-1" })).rejects.toThrow();
    await expect(provider.runTurn(request("three"), io())).rejects.toMatchObject({ name: "ProviderError" });
    // The ids stay for the next start.
    expect(Object.keys(savedFile(rigs[0]!.dataDir).sessions).sort()).toEqual(["channel-1", "channel-2"]);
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
    const { cwd, mcpServers, ...rest } = opens[0]!;
    const { cwd: c, mcpServers: m, ...locked } = lockedSessionOptions({ cwd: "/x", model: "test-model", systemPrompt: SYSTEM + OAR_TOOL_NOTE, server: serverOf(opens[0]!), inherited: INHERITED });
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
    expect(opens).toHaveLength(1);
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
    expect(opens.map((o) => o.resume)).toEqual([undefined, undefined]);
    // The same log, but shorter than what the session was given.
    await provider.runTurn(request("FULL 3", { memory: memory(4, 6, "log-B") }), io());
    const middle = provider.sessionId("channel-1");
    await provider.runTurn(request("FULL rewound", { memory: memory(0, 2, "log-B") }), io());
    expect(provider.sessionId("channel-1")).not.toBe(middle);
    expect(inputs).toEqual(["FULL 1", "SHORT 2->4", "FULL other log", "SHORT 4->6", "FULL rewound"]);
    expect(provider.open).toBe(1);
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

describe("the OAR provider behind the app (a chat channel)", () => {
  const SCOPE = "channel-1";
  const block = (id: string) => `Here.\n\n\`\`\`genui id=${id}\n${TODO_SOURCE.endsWith("\n") ? TODO_SOURCE : `${TODO_SOURCE}\n`}\`\`\`\n`;

  it("gives the session the history once, then only the present state of the interfaces", async () => {
    const dataDir = tempDir();
    const { provider, inputs, script, opens } = rig(dataDir);
    const app = makeApp(dataDir, { provider });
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

    expect(opens).toHaveLength(1);
    expect(opens[0]!.systemPrompt).toBe(app.system + OAR_TOOL_NOTE);
    // Turn 1: nothing came before it.
    expect(inputs[0]).not.toContain("<conversation>");
    expect(inputs[0]).toContain("Make a small poll: tea or coffee");
    // Turn 2: no message history, but the interface's state as it is now, and the instructions.
    expect(inputs[1]).not.toContain("<conversation>");
    expect(inputs[1]).not.toContain("Make a small poll");
    expect(inputs[1]).toContain("<interfaces>");
    expect(inputs[1]).toContain('"surfaceId":"ui-1"');
    expect(inputs[1]).toContain('"state":{"votes":{"amy":"tea"}}');
    expect(inputs[1]).not.toContain('"source"');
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
    expect(opens).toHaveLength(1);
    expect(inputs[2]).not.toContain("<conversation>");
    expect(inputs[2]).toContain("<interfaces>");
    expect(inputs[2]).toContain('"thisTurnIsAboutIt":true');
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
