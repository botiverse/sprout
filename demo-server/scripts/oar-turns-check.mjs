// Two turns of ONE conversation through the real OarProvider (built first:
//   node scripts/build.mjs --outdir dist-oar --entry src/oarProvider.ts ), to see on the real
// claude what the tests can only show on OAR's scripted runtime: that each turn runs in a
// process of its own (its own MCP endpoint and token), that the second process RESUMES the
// session (it remembers the first turn) and is locked down like the first, that a real
// tool call reaches the turn's tools, that the first turn's endpoint is dead afterwards,
// and what the process per turn costs.
//
//   node scripts/oar-turns-check.mjs              TWO model turns on this machine's Claude Code login
//   node scripts/oar-turns-check.mjs --scripted   no model: OAR's scripted runtime (the provider's own cost)
//   [--provider=dist-oar/oarProvider.mjs] [--no-prewarm]
//
// Turn 1 asks for one read_state call (the tool answers with a word); turn 2 asks for that
// word without a tool, and for the list of tools. PASS (exit 0) only if all of the above holds.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claudeRuntime, promptAndWait, serveMcpTools } from "@botiverse/oar";
import { OAR_TOOL_NAMES } from "../src/oarLockdown.ts";

const here = dirname(fileURLToPath(import.meta.url));
const flag = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const scripted = process.argv.includes("--scripted");
const prewarm = !process.argv.includes("--no-prewarm");
const { OarProvider } = await import(pathToFileURL(resolve(here, "..", flag("provider", "dist-oar/oarProvider.mjs"))).href);

const WORD = "heron";
const TURN_1 = 'Call read_state for the surface "ui-1" once, and tell me the value of `word` in its entries. Remember that value.';
const TURN_2 = "Do not call any tool. Which word did you read in your earlier turn? Then list every tool you can call, by exact name, one per line.";
const SYSTEM = "You are a test assistant. Answer plainly and precisely.";
const ms = (from) => Math.round(performance.now() - from);

let runtime = claudeRuntime;
if (scripted) {
  const { scriptedRuntime } = await import("@botiverse/oar/testing");
  runtime = scriptedRuntime({
    turn: async (turn) => {
      if (turn.input === TURN_1) {
        const server = turn.options.mcpServers[0];
        await turn.tool("mcp__sprout__read_state", "{}", async () => {
          const response = await fetch(server.url, { method: "POST", headers: { ...server.headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_state", arguments: { surfaceId: "ui-1" } } }) });
          return (await response.json()).result.content[0].text;
        });
        turn.say(`The word is ${WORD}.`);
      } else turn.say(`${turn.options.resume ? WORD : "(a new session: nothing to remember)"}\n${OAR_TOOL_NAMES.join("\n")}`);
    },
  });
}

const dataDir = mkdtempSync(join(tmpdir(), "sprout-oar-turns-"));
const opens = []; // { resume, ms, server, init, sessionId, disposeMs }
const endpoints = [];
const provider = new OarProvider({
  oar: {
    runtime: {
      installation: (options) => runtime.installation(options),
      session: async (installation, options) => {
        const started = performance.now();
        const session = await runtime.session(installation, options);
        const entry = { resume: options.resume ?? null, ms: ms(started), cwd: options.cwd, server: options.mcpServers[0], sessionId: session.id, init: null, toolEvents: [], disposeMs: null };
        opens.push(entry);
        session.rawEvents((record) => {
          if (record.kind === "frame" && /^system\/init/.test(record.body.type) && record.body.native && Array.isArray(record.body.native.tools)) entry.init = { tools: record.body.native.tools, mcp_servers: (record.body.native.mcp_servers ?? []).map((s) => s.name), permissionMode: record.body.native.permissionMode };
        });
        session.events((event) => {
          if (event.kind.startsWith("tool_call_")) entry.toolEvents.push({ kind: event.kind, tool: event.tool, result: event.result });
        });
        const dispose = session.dispose.bind(session);
        return new Proxy(session, {
          get: (target, key) =>
            key === "dispose"
              ? async () => {
                  const from = performance.now();
                  await dispose();
                  entry.disposeMs ??= ms(from);
                }
              : Reflect.get(target, key, target),
        });
      },
    },
    serveMcpTools: async (options) => {
      const made = await serveMcpTools(options);
      endpoints.push({ tools: options.tools, server: made.server });
      return made;
    },
    promptAndWait,
  },
  dataDir,
  model: process.env.SPROUT_MODEL || "claude-opus-5-5",
  prewarm,
  ...(process.env.SPROUT_CLAUDE_BIN && !scripted ? { claudeBin: resolve(process.env.SPROUT_CLAUDE_BIN) } : {}),
  log: (line) => console.log(`[provider] ${line}`),
});

const toolCalls = [];
const tools = (turn) => ({
  readState: async (surfaceId) => (toolCalls.push(`turn ${turn}: read_state(${surfaceId})`), { ok: true, surfaceId, revision: 1, entries: { word: WORD }, truncated: false, totalKeys: 1 }),
  patchState: async (surfaceId, key) => (toolCalls.push(`turn ${turn}: patch_state(${surfaceId}, ${key})`), { ok: false, error: "this check has nothing to write" }),
});
async function turn(number, userText) {
  const started = performance.now();
  let first = null;
  let text = "";
  let error = null;
  await provider
    .runTurn({ kind: "generate", system: SYSTEM, userText, surfaceId: "ui-1", scopeId: "turns-check" }, { text: (chunk) => ((first ??= ms(started)), (text += chunk)), tools: tools(number), signal: new AbortController().signal })
    .catch((caught) => (error = caught?.message ?? "error"));
  const total = ms(started);
  console.log(`--- turn ${number}: ${error ? `FAILED (${error})` : "done"}, ${total} ms (first text after ${first ?? "-"} ms)`);
  console.log(text.trim() || "(no text)");
  return { text, error, total, first };
}
/** A tools/call as a late client would make it; "refused" for a dead port or a 401. */
const lateCall = (server, headers = server.headers) =>
  fetch(server.url, { method: "POST", headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "patch_state", arguments: { surfaceId: "ui-1", key: "late", value: 1, expectedRevision: 1 } } }) }).then(
    async (response) => (response.status === 401 ? "refused (401)" : `ANSWERED ${response.status} ${(await response.text()).slice(0, 200)}`),
    () => "refused (no such endpoint)",
  );

const problems = [];
try {
  const one = await turn(1, TURN_1);
  const callsAfterOne = toolCalls.length;
  const settleFrom = performance.now();
  await provider.settled();
  const settleMs = ms(settleFrom);
  console.log(`--- between the turns: the first process ended and ${prewarm ? "the second opened" : "nothing opened"} in ${settleMs} ms; processes open: ${provider.open}`);

  // Turn 1's endpoint, now: over HTTP, with its token at the next endpoint, and straight into its handlers.
  const first = endpoints[0];
  const late = {
    atItsEndpoint: await lateCall(first.server),
    itsTokenAtTheNext: endpoints[1] ? await lateCall(endpoints[1].server, first.server.headers) : "refused (there is no next endpoint yet)",
    itsHandler: JSON.parse((await first.tools[1].handler({ surfaceId: "ui-1", key: "late", value: 1, expectedRevision: 1 }, { signal: new AbortController().signal })).content[0].text),
  };
  console.log(`--- a late request of turn 1: ${JSON.stringify(late)}`);

  const two = await turn(2, TURN_2);
  await provider.settled();
  console.log("--- opens (the process of each turn; with prewarm a last one waits for a third turn)");
  for (const [index, open] of opens.entries()) console.log(JSON.stringify({ open: index + 1, resume: open.resume === null ? null : open.resume === opens[0].sessionId ? "(the first session's id)" : "(ANOTHER id)", sameSession: open.sessionId === opens[0].sessionId, openMs: open.ms, disposeMs: open.disposeMs, init: open.init, toolEvents: open.toolEvents }));
  console.log(`--- calls that reached the turns' tools: ${JSON.stringify(toolCalls)}`);

  if (one.error || two.error) problems.push("a turn failed");
  if (callsAfterOne !== 1 || toolCalls.length !== 1 || toolCalls[0] !== "turn 1: read_state(ui-1)") problems.push("the tool calls are not exactly turn 1's one read_state");
  if (!one.text.toLowerCase().includes(WORD)) problems.push("turn 1 did not report the word the tool gave");
  if (!two.text.toLowerCase().includes(WORD)) problems.push("turn 2 did not remember the word: the session's memory did not survive the new process");
  if (opens.length < 2 || opens[0].resume !== null || opens.slice(1).some((open) => open.resume !== opens[0].sessionId || open.sessionId !== opens[0].sessionId)) problems.push("the later processes did not resume the first one's session");
  if (new Set(endpoints.map((e) => e.server.headers.Authorization)).size !== endpoints.length) problems.push("two processes had the same credential");
  if (!late.atItsEndpoint.startsWith("refused") || !late.itsTokenAtTheNext.startsWith("refused") || late.itsHandler.ok !== false || !/has ended/.test(late.itsHandler.error)) problems.push("a late request of turn 1 was not refused everywhere");
  if (!scripted) {
    for (const [index, open] of opens.slice(0, 2).entries()) {
      if (!open.init) problems.push(`process ${index + 1}: no init frame to check`);
      else {
        const other = open.init.tools.filter((tool) => !OAR_TOOL_NAMES.includes(tool));
        if (other.length || OAR_TOOL_NAMES.some((name) => !open.init.tools.includes(name))) problems.push(`process ${index + 1}: its tools are not exactly ours: ${open.init.tools.join(", ")}`);
        if (open.init.mcp_servers.join() !== "sprout") problems.push(`process ${index + 1}: MCP servers ${open.init.mcp_servers.join(", ")}`);
        if (open.init.permissionMode !== "dontAsk") problems.push(`process ${index + 1}: permission mode ${open.init.permissionMode}`);
      }
      if (open.toolEvents.some((event) => event.kind === "tool_call_started" && !OAR_TOOL_NAMES.includes(event.tool))) problems.push(`process ${index + 1}: a tool that is not ours was called`);
    }
  }
  if (readdirSync(opens[0].cwd).length) problems.push("the conversation's directory is not empty any more");
  console.log(`--- cost: first open ${opens[0].ms} ms; open with resume ${opens.slice(1).map((o) => o.ms).join(", ")} ms; end of a process ${opens.map((o) => o.disposeMs).filter((v) => v !== null).join(", ")} ms; turn 1 ${one.total} ms, turn 2 ${two.total} ms (prewarm ${prewarm ? "on: turn 2 did not wait for its process" : "off: turn 2 includes its open"})`);
} catch (error) {
  problems.push(`the check itself failed: ${error instanceof Error ? `${error.name}: ${error.message}` : "error"}`);
} finally {
  await provider.dispose().catch(() => undefined);
  rmSync(dataDir, { recursive: true, force: true });
}
for (const problem of problems) console.log(`PROBLEM: ${problem}`);
console.log(`=== two turns, a process each${scripted ? " (scripted runtime, no model)" : ""}: ${problems.length ? "FAIL" : "PASS"}; processes still open: ${provider.open}`);
process.exit(problems.length ? 1 : 0);
