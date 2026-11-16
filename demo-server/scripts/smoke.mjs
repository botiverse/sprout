#!/usr/bin/env node
// Starts the built server as a child process on a free loopback port with a temporary
// data directory, runs the whole loop through HTTP, restarts the server, and prints a
// pass / fail line per step. Exit code 0 only when every step passed.
//   node scripts/smoke.mjs                 scripted provider (no model, no network)
//   node scripts/smoke.mjs claude-cli      ONE real generate turn and ONE real action turn
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "./build.mjs";

const provider = process.argv[2] ?? "scripted";
const real = provider !== "scripted";
const dataDir = mkdtempSync(join(tmpdir(), "sprout-smoke-"));
const bundle = await buildServer();
const identity = { scopeId: "smoke-message", surfaceId: "todos", surfaceGeneration: 1, stateSchemaVersion: 1 };
const results = [];
let child = null;

function startServer() {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, SPROUT_PROVIDER: provider, SPROUT_PORT: "0", SPROUT_DATA_DIR: dataDir, SPROUT_SCRIPTED_DELAY_MS: "0" };
    delete env.ANTHROPIC_API_KEY;
    child = spawn(process.execPath, [bundle], { env, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    const timer = setTimeout(() => reject(new Error("the server did not start in 10 s")), 10_000);
    child.stdout.on("data", (chunk) => {
      out += chunk;
      const url = /on (http:\/\/127\.0\.0\.1:\d+)/.exec(out)?.[1];
      const token = /demo access token: ([0-9a-f]+)/.exec(out)?.[1];
      if (url && token) {
        clearTimeout(timer);
        resolve({ url, token });
      }
    });
    child.on("exit", (code) => reject(new Error(`the server exited (${code})`)));
  });
}
const stopServer = () =>
  new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.removeAllListeners("exit");
    child.on("exit", resolve);
    child.kill("SIGKILL"); // as a crash: the restart below must not depend on a clean shutdown
  });

async function sse(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const data = buffer.slice(0, end).split("\n").find((l) => l.startsWith("data:"));
      buffer = buffer.slice(end + 2);
      if (data && onEvent(JSON.parse(data.slice(5))) === false) return void reader.cancel();
    }
  }
}

async function step(name, run) {
  try {
    const detail = await run();
    results.push(true);
    console.log(`PASS  ${name}${detail ? `  (${detail})` : ""}`);
  } catch (error) {
    results.push(false);
    console.log(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
const must = (condition, message) => {
  if (!condition) throw new Error(message);
};

try {
  let { url, token } = await startServer();
  const headers = () => ({ "content-type": "application/json", "x-sprout-token": token });
  const post = async (path, body) => {
    const response = await fetch(url + path, { method: "POST", headers: headers(), body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const get = async (path) => (await fetch(url + path, { headers: headers() })).json();
  const stateUrl = "/api/state?scopeId=smoke-message&surfaceId=todos&surfaceGeneration=1&stateSchemaVersion=1&viewerId=smoke";

  await step("health, and no access without the token", async () => {
    must((await fetch(`${url}/api/health`)).status === 401, "a request without the token was not refused");
    const health = await get("/api/health");
    must(health.ok && health.provider === provider, `provider is ${health.provider}`);
    return `provider ${health.provider}${health.model ? `, model ${health.model}` : ""}`;
  });

  await step("generate: a stream that completes with done + length and holds a finished genui block", async () => {
    const response = await fetch(`${url}/api/generate`, { method: "POST", headers: headers(), body: JSON.stringify({ viewerId: "smoke", prompt: "a todo list with a summarize button", surface: { identity } }) });
    must(response.status === 200, `status ${response.status}`);
    let text = "";
    let done = null;
    let failure = null;
    let seq = 0;
    await sse(response, (event) => {
      if (event.type === "text") {
        must(event.seq === ++seq && event.offset === text.length, "segments are not in order");
        text += event.text;
      } else if (event.type === "done") done = event;
      else if (event.type === "error") failure = event.message;
    });
    must(!failure, `the stream ended with an error: ${failure}`);
    must(done && done.length === text.length, "no done event with the text's length");
    const block = /^```genui id=todos\n([\s\S]*?)^```[ \t]*$/m.exec(text);
    must(block && /export default/.test(block[1]), "no finished ```genui id=todos block with a default export");
    return `${seq} segments, ${text.length} characters, source ${block[1].length} characters`;
  });

  const pushes = [];
  const turns = [];
  const events = new AbortController();
  const stream = await fetch(`${url}/api/events?scopeId=smoke-message&viewerId=watcher`, { headers: headers(), signal: events.signal });
  void sse(stream, (event) => void (event.type === "snapshot" ? pushes.push(event) : event.type.startsWith("turn-") ? turns.push(event) : null)).catch(() => undefined);
  const until = async (test, ms, what) => {
    const deadline = Date.now() + ms;
    while (!test()) {
      must(Date.now() < deadline, `timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  await step("state: create-if-absent, compare-and-set, conflict, idempotent id", async () => {
    const init = await post("/api/state/propose", { viewerId: "smoke", input: { identity, sourceRevision: 1, expectedRevision: 0, operationId: "smoke-init", operations: [{ op: "init", initialState: { done: {}, note: "", summary: "" } }] } });
    must(init.body.outcome.kind === "accepted" && init.body.outcome.revision === 1, "init was not accepted as revision 1");
    const write = { identity, sourceRevision: 1, expectedRevision: 1, operationId: "smoke-1", operations: [{ op: "set", key: "done", value: { "Draft the spec": true, "Write the renderer": true } }] };
    const first = await post("/api/state/propose", { viewerId: "smoke", input: write });
    must(first.body.outcome.kind === "accepted" && first.body.outcome.revision === 2, "the write was not accepted as revision 2");
    const again = await post("/api/state/propose", { viewerId: "smoke", input: write });
    must(again.body.outcome.revision === 2, "the retry made another revision");
    const stale = await post("/api/state/propose", { viewerId: "other", input: { ...write, operationId: "other-1", operations: [{ op: "set", key: "note", value: "late" }] } });
    must(stale.body.outcome.kind === "conflict" && stale.body.outcome.revision === 2, "a write on an old revision was not a conflict");
    const reused = await post("/api/state/propose", { viewerId: "smoke", input: { ...write, operations: [{ op: "set", key: "done", value: {} }] } });
    must(reused.body.outcome.kind === "denied" && reused.body.outcome.code === "REQUEST_ID_CONFLICT", "an id with another body was not refused");
    await until(() => pushes.some((p) => p.revision === 2), 3000, "the push of revision 2");
    return "revision 2, pushed to the watching viewer";
  });

  await step("action: accepted, the agent is woken, reads the state, patches `summary`, replies", async () => {
    const receipt = await post("/api/action", { viewerId: "smoke", input: { identity, sourceRevision: 1, action: "reply", requestId: "smoke-req-1", expectedStateRevision: 2, payload: { text: "summarize" } }, gesture: { sessionInstanceId: "smoke", runtimeEpoch: 1, frameRevision: 1 } });
    must(receipt.body.outcome.kind === "receipt" && receipt.body.outcome.status === "queued", `the action was ${receipt.body.outcome.kind}`);
    await until(() => turns.some((t) => t.type === "turn-end"), real ? 150_000 : 5000, "the end of the agent's turn");
    const end = turns.find((t) => t.type === "turn-end");
    must(end.status === "done", `the turn ${end.status}: ${end.error ?? ""}`);
    const state = (await get(stateUrl)).snapshot;
    must(typeof state.state.summary === "string" && state.state.summary.length > 0, "the agent did not write `summary`");
    must(real || state.state.summary === "2 done (Draft the spec, Write the renderer)", `summary is ${state.state.summary}`);
    must(pushes.some((p) => p.origin?.actorId === "agent:demo" && p.state.summary === state.state.summary), "the agent's write was not pushed as the agent's");
    const said = turns.filter((t) => t.type === "turn-text").map((t) => t.text).join("");
    must(said.trim().length > 0, "the agent said nothing");
    return `revision ${state.revision}, summary ${JSON.stringify(state.state.summary)}, tools: ${turns.filter((t) => t.type === "turn-tool").length}`;
  });

  await step("restart (the process is killed): state, revision, idempotency and conversation are still there", async () => {
    const before = (await get(stateUrl)).snapshot;
    events.abort();
    await stopServer();
    ({ url, token } = await startServer());
    const after = (await get(stateUrl)).snapshot;
    must(after.revision === before.revision && JSON.stringify(after.state) === JSON.stringify(before.state), "the state changed across the restart");
    const retry = await post("/api/action", { viewerId: "smoke", input: { identity, sourceRevision: 1, action: "reply", requestId: "smoke-req-1", expectedStateRevision: 2, payload: { text: "summarize" } }, gesture: { sessionInstanceId: "smoke", runtimeEpoch: 1, frameRevision: 1 } });
    must(retry.body.outcome.status === "duplicate", "the retried action was not answered as a duplicate");
    await new Promise((r) => setTimeout(r, 300));
    const conversation = await get("/api/conversation?scopeId=smoke-message");
    must(conversation.turns.filter((t) => t.cause.kind === "action").length === 1, "the action has more than one turn");
    must((await get(stateUrl)).snapshot.revision === before.revision, "the retry changed the state");
    return `revision ${after.revision}, ${conversation.turns.length} turns kept`;
  });
} catch (error) {
  results.push(false);
  console.log(`FAIL  setup: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await stopServer();
  rmSync(dataDir, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${failed === 0 ? "SMOKE PASSED" : "SMOKE FAILED"}: ${results.length - failed} of ${results.length} steps passed (provider ${provider})`);
process.exit(failed === 0 ? 0 : 1);
