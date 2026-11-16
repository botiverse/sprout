#!/usr/bin/env node
/**
 * Makes the legacy data-file fixtures of test-fixtures/engine-snapshots/ by driving an OLD,
 * already built demo server (the pre-merge state engine) over HTTP with the scripted
 * provider: no model, synthetic inputs only.
 *
 *   node demo-server/scripts/make-legacy-fixtures.mjs --old=<path to the old checkout> --out=test-fixtures/engine-snapshots
 *
 * The old checkout is only READ and RUN: its demo-server/dist/server.mjs is started with a
 * temporary data directory, a temporary access-token file and port 0. Nothing is written
 * into it, and it is not built here (build it there first if dist/server.mjs is missing).
 *
 * For each fixture two files are written:
 *   <name>.json          the data file (sprout-demo.json) exactly as the old server left it
 *   <name>.ledger.json   how it was made: the old build, every request that was sent with
 *                        the answer the old server gave, how each server process was
 *                        stopped, what was checked in the saved file, and (for the two
 *                        killed ones) what the OLD server did when started again on a copy
 *
 * Fixed: every id this script chooses (viewers, clientMessageIds, operationIds, requestIds,
 * the gesture claim) and the order of the requests. Not fixed (they come from the old
 * server's clock and random source): every `at`, the log's `logId`, and with them the bytes
 * of the files. The access token of a run is never written: it lives in a temporary file
 * that is deleted, and the outputs are searched for it (and for anything that looks like
 * a token) before they are kept.
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((arg) => /^--([a-z-]+)=(.*)$/.exec(arg)?.slice(1) ?? [arg, true]));
if (typeof args.old !== "string" || typeof args.out !== "string") {
  console.error("usage: node demo-server/scripts/make-legacy-fixtures.mjs --old=<path to the old checkout> --out=<directory for the fixtures>");
  process.exit(2);
}
const OLD = resolve(args.old);
const OUT = resolve(args.out);
const SERVER = join(OLD, "demo-server/dist/server.mjs");
if (!existsSync(SERVER)) {
  console.error(`no built server at ${SERVER}: build the old checkout's demo-server first (this script does not)`);
  process.exit(2);
}

const SCOPE = "channel-generative-ui";
const VIEWER = "fixture-a";
const OTHER = "fixture-b";
const GESTURE = { sessionInstanceId: "fixture-session-1", runtimeEpoch: 1, frameRevision: 3 };
const FILE = "sprout-demo.json";
/** Quick answers for everything that only has to be there. */
const FAST = { SPROUT_SCRIPTED_CADENCE: "200-400:1-2" };

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const fail = (message) => {
  throw new Error(message);
};
const expect = (condition, message) => void (condition || fail(`not as expected: ${message}`));

const old = {
  commit: execFileSync("git", ["-C", OLD, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  serverBuild: { file: "demo-server/dist/server.mjs", sha256: createHash("sha256").update(readFileSync(SERVER)).digest("hex") },
  engine: (() => {
    const pkg = JSON.parse(readFileSync(join(OLD, "packages/state-action/package.json"), "utf8"));
    return { package: pkg.name, version: pkg.version, source: "packages/state-action (bundled into the server build)" };
  })(),
};

const tokens = [];
const children = new Set();
const temps = [];
function tempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `sprout-legacy-${label}-`));
  temps.push(dir);
  return dir;
}

/** One process of the old server on `dataDir`. `ledger`: where its requests are written down. */
async function startServer(dataDir, env, ledger, note) {
  const run = tempDir("run");
  const tokenFile = join(run, "token");
  // Its own small environment: nothing of this machine's (no model credentials) goes in.
  const child = spawn(process.execPath, [SERVER], {
    cwd: run,
    env: { PATH: process.env.PATH ?? "", SPROUT_PROVIDER: "scripted", SPROUT_PORT: "0", SPROUT_DATA_DIR: dataDir, SPROUT_ACCESS_TOKEN_FILE: tokenFile, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  const exited = new Promise((done) => child.on("exit", (code, signal) => (children.delete(child), done({ code, signal }))));
  const deadline = Date.now() + 15_000;
  let url = null;
  while (!url) {
    url = /sprout demo server on (http:\/\/127\.0\.0\.1:\d+)/.exec(out)?.[1] ?? null;
    if (url) break;
    if (child.exitCode !== null || Date.now() > deadline) fail(`the old server did not start:\n${out}`);
    await sleep(20);
  }
  const token = readFileSync(tokenFile, "utf8").trim();
  tokens.push(token);
  const phase = { note, server: { build: old.serverBuild.file, environment: { SPROUT_PROVIDER: "scripted", ...env } }, requests: [], stopped: null };
  ledger.phases.push(phase);
  const call = async (method, path, body) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", "x-sprout-token": token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  return {
    /** A request that is part of the fixture: written to the ledger with its answer. */
    async send(method, path, body) {
      const answer = await call(method, path, body);
      phase.requests.push({ n: ledger.phases.reduce((sum, p) => sum + p.requests.length, 0) + 1, method, path, ...(body === undefined ? {} : { body }), status: answer.status, response: answer.body });
      return answer;
    },
    /** A request this script only looks with (waiting): not in the ledger. */
    peek: call,
    async stop(signal) {
      child.kill(signal);
      const end = await exited;
      phase.stopped = { signal, exit: end };
      rmSync(run, { recursive: true, force: true });
      return end;
    },
  };
}

const readData = (dataDir) => {
  const file = JSON.parse(readFileSync(join(dataDir, FILE), "utf8"));
  return { file, engine: JSON.parse(file.engine), host: file.host };
};
async function until(test, what, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > deadline) fail(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
const messagesOf = async (server) => (await server.peek("GET", `/api/chat/messages?scopeId=${SCOPE}`)).body.messages;
const settled = (server, id) => until(async () => (await messagesOf(server)).find((m) => m.id === id && m.status !== "running" && m.status !== "queued"), `the message ${id} to be finished`);

const set = (identity, operationId, expectedRevision, key, value) => ({ identity, sourceRevision: 1, expectedRevision, operationId, operations: [{ op: "set", key, value }] });
const act = (identity, requestId, expectedStateRevision) => ({ identity, sourceRevision: 1, action: "reply", requestId, expectedStateRevision, payload: { text: "summarize" } });
/** GET /api/state answers { snapshot: { identity, revision, state } }. */
const snapshotOf = (body) => body.snapshot;
const stateQuery = (identity) => `/api/state?viewerId=${VIEWER}&scopeId=${identity.scopeId}&surfaceId=${identity.surfaceId}&surfaceGeneration=${identity.surfaceGeneration}&stateSchemaVersion=${identity.stateSchemaVersion}`;

/**
 * The conversation every fixture starts with. Two messages with interfaces; on the first
 * one's surface: init, two sets, a stale write (conflict), one write sent twice; the action
 * "reply" with "summarize", accepted, delivered and finished (the scripted agent reads the
 * state and patches `summary`), and the same action sent again.
 */
async function quietConversation(server) {
  const first = await server.send("POST", "/api/chat/send", { viewerId: VIEWER, scopeId: SCOPE, clientMessageId: "m-fixture-0001", text: "a to-do list", delivery: "stream" });
  expect(first.status === 200 && first.body.agentMessage.surface, "the first message has an interface");
  await settled(server, first.body.agentMessage.id);
  const second = await server.send("POST", "/api/chat/send", { viewerId: VIEWER, scopeId: SCOPE, clientMessageId: "m-fixture-0002", text: "a counter", delivery: "stream" });
  expect(second.status === 200 && second.body.agentMessage.surface, "the second message has an interface");
  await settled(server, second.body.agentMessage.id);
  const identity = first.body.agentMessage.surface;

  const init = await server.send("POST", "/api/state/propose", { viewerId: VIEWER, input: { identity, sourceRevision: 1, expectedRevision: 0, operationId: "op-init-1", operations: [{ op: "init", initialState: { done: {}, note: "" } }] } });
  expect(init.body.outcome.kind === "accepted" && init.body.outcome.revision === 1, "init -> revision 1");
  const one = await server.send("POST", "/api/state/propose", { viewerId: VIEWER, input: set(identity, "op-set-1", 1, "done", { "Draft the spec": true }) });
  expect(one.body.outcome.kind === "accepted" && one.body.outcome.revision === 2, "first set -> revision 2");
  const twoBody = { viewerId: VIEWER, input: set(identity, "op-set-2", 2, "note", "synthetic note") };
  const two = await server.send("POST", "/api/state/propose", twoBody);
  expect(two.body.outcome.kind === "accepted" && two.body.outcome.revision === 3, "second set -> revision 3");
  // Another viewer, on a revision that is gone.
  const stale = await server.send("POST", "/api/state/propose", { viewerId: OTHER, input: set(identity, "op-stale-1", 1, "note", "a late write") });
  expect(stale.body.outcome.kind === "conflict" && stale.body.outcome.revision === 3, "the stale write -> conflict at revision 3");
  // The second set again, same operationId and body: the stored outcome, no new revision.
  const again = await server.send("POST", "/api/state/propose", twoBody);
  expect(JSON.stringify(again.body) === JSON.stringify(two.body), "the retried write gets the same outcome");

  const actionBody = { viewerId: VIEWER, input: act(identity, "act-req-1", 3), gesture: GESTURE };
  const action = await server.send("POST", "/api/action", actionBody);
  expect(action.status === 200 && action.body.outcome.kind === "receipt" && action.body.outcome.status === "queued", "the action is accepted and queued");
  const actionId = action.body.outcome.actionId;
  const reply = await until(async () => (await messagesOf(server)).find((m) => m.kind === "agent" && m.cause.kind === "action" && m.cause.actionId === actionId && m.status === "done"), "the action's reply");
  const duplicate = await server.send("POST", "/api/action", actionBody);
  expect(duplicate.body.outcome.kind === "receipt" && duplicate.body.outcome.status === "duplicate" && duplicate.body.outcome.actionId === actionId, "the same action again is a duplicate");

  const state = await server.send("GET", stateQuery(identity));
  expect(state.status === 200 && snapshotOf(state.body).revision === 4 && typeof snapshotOf(state.body).state.summary === "string", `the agent's summary is saved at revision 4 (got ${JSON.stringify(state.body).slice(0, 300)})`);
  await server.send("GET", `/api/chat/messages?scopeId=${SCOPE}`);
  return { identity, actionId, replyId: reply.id };
}

function newLedger(fixture, about) {
  return {
    fixture,
    about,
    producedBy: { script: "demo-server/scripts/make-legacy-fixtures.mjs", arguments: "--old=<the old checkout> --out=test-fixtures/engine-snapshots", oldCommit: old.commit, oldServerBuild: old.serverBuild, oldEngine: old.engine },
    dataFile: { name: `${fixture}.json`, shape: "{ format: 1, engine: <JSON text of the engine's snapshot>, host: <the demo host's records> }", bytes: "exactly as the old server wrote sprout-demo.json" },
    notDeterministic: ["every `at` (the old server's clock)", "host.logId (random, made with the file)", "the bytes and sha256 of the data file, for those two reasons"],
    fixedByTheScript: { scopeId: SCOPE, viewers: [VIEWER, OTHER], gesture: GESTURE, ids: "clientMessageId m-fixture-000N, operationId op-*, requestId act-req-N" },
    phases: [],
    checkedInTheSavedFile: {},
  };
}

async function finishAll(server) {
  // Every turn has ended (the waits above); a clean stop waits for them once more and exits 0.
  const end = await server.stop("SIGTERM");
  expect(end.code === 0, `a clean stop exits 0 (got ${JSON.stringify(end)})`);
}

async function makeQuiet() {
  const ledger = newLedger("legacy-quiet", "Two messages with interfaces; writes, a conflict, a retried write, one finished action and its duplicate. Every turn finished; the server was stopped with SIGTERM.");
  const dataDir = tempDir("quiet");
  const server = await startServer(dataDir, FAST, ledger, "the whole conversation, then a clean stop");
  const made = await quietConversation(server);
  await finishAll(server);
  const { engine, host } = readData(dataDir);
  const delivery = host.deliveries[made.actionId];
  expect(delivery.status === "done", "the action's delivery is done in the file");
  expect(host.messages[SCOPE].every((m) => m.kind !== "agent" || m.status === "done"), "every answer is done in the file");
  ledger.checkedInTheSavedFile = {
    "host.messages[scope]": host.messages[SCOPE].map((m) => `${m.id} ${m.kind}${m.kind === "agent" ? ` ${m.status}` : ""}`),
    [`host.deliveries["${made.actionId}"]`]: { status: delivery.status, attempts: delivery.attempts, journal: delivery.journal.map((j) => j.name) },
    "engine.outbox (actionIds)": engine.outbox.map((r) => r.actionId),
    "engine.actionSeq": engine.actionSeq,
    "engine.records": engine.records.map((r) => ({ tupleKey: r.tupleKey, revision: r.revision, opResults: r.opResults.length, actionReceipts: r.actionReceipts.length })),
    note: "An outbox entry is left out of the file only by a write that comes AFTER the one that recorded its delivery as done; see engine.outbox above for what this file has.",
  };
  return { ledger, dataDir };
}

async function makeUnfinishedAction() {
  const ledger = newLedger("legacy-unfinished-action", "As legacy-quiet, then one more write, then a SECOND action that was accepted and whose agent turn had not finished when the server process was killed (SIGKILL).");
  const dataDir = tempDir("unfinished");
  let server = await startServer(dataDir, FAST, ledger, "the conversation of legacy-quiet and one more write, then a clean stop");
  const made = await quietConversation(server);
  const more = await server.send("POST", "/api/state/propose", { viewerId: VIEWER, input: set(made.identity, "op-set-3", 4, "done", { "Draft the spec": true, "Review the plan": true }) });
  expect(more.body.outcome.kind === "accepted" && more.body.outcome.revision === 5, "one more set -> revision 5");
  await finishAll(server);

  // The same old server again on the same file, now writing its answers slowly: 24
  // characters, then 5 s. The action's turn makes its two tool calls at once and then
  // takes about 15 s to say its sentence.
  const slow = { SPROUT_SCRIPTED_DELAY_MS: "5000" };
  server = await startServer(dataDir, slow, ledger, "started again, slow; the second action is accepted; the process is killed while its turn runs");
  const body = { viewerId: VIEWER, input: act(made.identity, "act-req-2", 5), gesture: GESTURE };
  const action = await server.send("POST", "/api/action", body);
  expect(action.status === 200 && action.body.outcome.kind === "receipt" && action.body.outcome.status === "queued", "the second action is accepted and queued");
  const actionId = action.body.outcome.actionId;
  // The turn has begun and its tool calls are in the file; its reply is not done.
  await until(() => {
    const delivery = readData(dataDir).host.deliveries[actionId];
    return delivery && delivery.status === "running" && delivery.journal.length >= 2;
  }, "the running delivery with its two journaled tool calls", 4000);
  await server.stop("SIGKILL");

  const { engine, host } = readData(dataDir);
  const delivery = host.deliveries[actionId];
  const reply = host.messages[SCOPE].find((m) => m.kind === "agent" && m.cause.kind === "action" && m.cause.actionId === actionId);
  const record = engine.records.find((r) => r.tupleKey === JSON.stringify([made.identity.scopeId, made.identity.surfaceId]));
  expect(delivery.status === "running" && engine.outbox.some((r) => r.actionId === actionId) && reply.status === "running", "the file shows the action accepted and not finished");
  ledger.checkedInTheSavedFile = {
    pending: `the action ${actionId} (requestId act-req-2) is accepted and NOT finished`,
    "what shows it": {
      "engine.outbox": `has the entry with actionId ${actionId} (${engine.outbox.length} entries: ${engine.outbox.map((r) => r.actionId).join(", ")})`,
      [`host.deliveries["${actionId}"].status`]: delivery.status,
      [`host.deliveries["${actionId}"].attempts`]: delivery.attempts,
      [`host.deliveries["${actionId}"].journal`]: delivery.journal.map((j) => `${j.name} ${j.input}`),
      [`host.messages[scope] ${reply.id}`]: { status: reply.status, text: reply.text, tools: reply.tools },
      [`host.turns[scope] ${actionId}`]: (host.turns[SCOPE] ?? []).filter((t) => t.turnId === actionId).map((t) => t.status),
    },
    "the surface in the file": { revision: record.revision, state: record.state },
    note: "The turn's patch of `summary` (its second tool call) is already saved: the state is at the revision above. Only the turn's end is missing.",
    "the first action, for comparison": { actionId: made.actionId, status: host.deliveries[made.actionId].status },
  };

  // CONTROL, not part of the fixture: what the OLD server does with this file.
  const copy = tempDir("unfinished-control");
  cpSync(join(dataDir, FILE), join(copy, FILE));
  const control = { phases: [] };
  const again = await startServer(copy, FAST, control, "the old server started on a copy of the fixture");
  const done = await until(async () => (await messagesOf(again)).find((m) => m.id === reply.id && (m.status === "done" || m.status === "failed")), "the reply after the restart");
  const state = snapshotOf((await again.peek("GET", stateQuery(made.identity))).body);
  const duplicate = (await again.peek("POST", "/api/action", body)).body.outcome;
  const end = await again.stop("SIGTERM");
  const after = readData(copy);
  ledger.restartControl = {
    what: "The OLD server was started on a COPY of this fixture (fast scripted provider) and left to itself. The copy is not kept.",
    observed: {
      redelivered: `the action ${actionId} was delivered to the agent again, once`,
      "delivery after": { status: after.host.deliveries[actionId].status, attempts: after.host.deliveries[actionId].attempts, journal: after.host.deliveries[actionId].journal.map((j) => j.name) },
      "reply message after": { id: done.id, status: done.status, text: done.text, tools: done.tools },
      "state after": { revision: state.revision, state: state.state },
      "state revision changed by the second run": state.revision !== record.revision,
      "the same action sent again afterwards": { kind: duplicate.kind, status: duplicate.status, actionId: duplicate.actionId },
      "turn entries for the action": (after.host.turns[SCOPE] ?? []).filter((t) => t.turnId === actionId).map((t) => t.status),
      "messages after": after.host.messages[SCOPE].map((m) => `${m.id} ${m.kind}${m.kind === "agent" ? ` ${m.status}` : ""}`),
      "clean stop": end,
    },
  };
  return { ledger, dataDir };
}

async function makeGenerateRunning() {
  const ledger = newLedger("legacy-generate-running", "As legacy-quiet, then a third chat message whose answer (a generate turn) was still being written when the server process was killed (SIGKILL).");
  const dataDir = tempDir("generating");
  let server = await startServer(dataDir, FAST, ledger, "the conversation of legacy-quiet, then a clean stop");
  await quietConversation(server);
  await finishAll(server);
  // 24 characters, then 400 ms: the canned to-do list takes most of a minute.
  server = await startServer(dataDir, { SPROUT_SCRIPTED_DELAY_MS: "400" }, ledger, "started again, slow; a third message is sent; the process is killed while its answer is written");
  const sent = await server.send("POST", "/api/chat/send", { viewerId: VIEWER, scopeId: SCOPE, clientMessageId: "m-fixture-0003", text: "a to-do list for the release", delivery: "stream" });
  expect(sent.status === 200, "the third message is accepted");
  const id = sent.body.agentMessage.id;
  // Some of the answer has been written (in the server's memory: text is saved with the turn's end).
  await until(async () => ((await messagesOf(server)).find((m) => m.id === id)?.text.length ?? 0) > 60, "some of the answer");
  const streamed = (await messagesOf(server)).find((m) => m.id === id);
  await server.stop("SIGKILL");

  const { engine, host } = readData(dataDir);
  const message = host.messages[SCOPE].find((m) => m.id === id);
  expect(message && message.status === "running", "the file has the answer as running");
  ledger.checkedInTheSavedFile = {
    running: `the answer ${id} to m-fixture-0003 was being written`,
    "what shows it": {
      [`host.messages[scope] ${id}`]: { status: message.status, text: message.text, sourceRevision: message.sourceRevision, hasSource: message.source !== undefined, surface: message.surface },
      "host.generateSeq": host.generateSeq,
      "the surface's record in engine.records": engine.records.some((r) => r.tupleKey === JSON.stringify([SCOPE, message.surface.surfaceId])) ? "present" : "absent (nothing was saved for it yet)",
      "host.surfaces has its identity": host.surfaces.some((s) => s.surfaceId === message.surface.surfaceId),
    },
    "what a reader had been sent when the process was killed (not in the file)": { status: streamed.status, characters: streamed.text.length },
    "engine.outbox (actionIds)": engine.outbox.map((r) => r.actionId),
  };

  const copy = tempDir("generating-control");
  cpSync(join(dataDir, FILE), join(copy, FILE));
  const control = { phases: [] };
  const again = await startServer(copy, FAST, control, "the old server started on a copy of the fixture");
  const after = (await messagesOf(again)).find((m) => m.id === id);
  await sleep(500);
  const later = (await messagesOf(again)).find((m) => m.id === id);
  const resend = await again.peek("POST", "/api/chat/send", { viewerId: VIEWER, scopeId: SCOPE, clientMessageId: "m-fixture-0003", text: "a to-do list for the release", delivery: "stream" });
  const end = await again.stop("SIGTERM");
  ledger.restartControl = {
    what: "The OLD server was started on a COPY of this fixture and left to itself. The copy is not kept.",
    observed: {
      "the answer after the restart": { id: after.id, status: after.status, error: after.error ?? null, text: after.text, version: after.version },
      "half a second later": { status: later.status, text: later.text },
      "the same message sent again (same clientMessageId)": { status: resend.status, duplicate: resend.body.duplicate ?? null, agentMessage: resend.body.agentMessage ? { id: resend.body.agentMessage.id, status: resend.body.agentMessage.status } : null },
      "clean stop": end,
    },
  };
  return { ledger, dataDir };
}

/** Nothing that is or looks like a secret may be in what is kept. */
function tokenCheck(name, text) {
  for (const token of tokens) if (token && text.includes(token)) fail(`${name} contains an access token of a run`);
  const like = [...new Set(text.match(/[0-9a-f]{32,}|[A-Za-z0-9+/_-]{43,}={0,2}/g) ?? [])];
  if (like.length) fail(`${name} contains token-like strings: ${like.map((s) => `${s.slice(0, 6)}… (${s.length})`).join(", ")}`);
  return /x-sprout-token|accessToken|secret/i.test(text) ? fail(`${name} mentions a token or a secret by name`) : "no run's access token, no string of 32+ hex or 43+ base64 characters, no token or secret named";
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const wanted = typeof args.only === "string" ? args.only.split(",") : ["quiet", "unfinished-action", "generate-running"];
  const makers = { quiet: makeQuiet, "unfinished-action": makeUnfinishedAction, "generate-running": makeGenerateRunning };
  const written = [];
  for (const which of wanted) {
    const make = makers[which] ?? fail(`unknown fixture "${which}" (known: ${Object.keys(makers).join(", ")})`);
    const { ledger, dataDir } = await make();
    const data = readFileSync(join(dataDir, FILE));
    ledger.dataFile.sha256 = createHash("sha256").update(data).digest("hex");
    ledger.dataFile.length = data.length;
    const ledgerText = `${JSON.stringify(ledger, null, 1)}\n`;
    // The data file's own sha256 is a hash of this fixture, written here on purpose: checked without it.
    ledger.secrets = tokenCheck(`${ledger.fixture}.json`, data.toString("utf8"));
    tokenCheck(`${ledger.fixture}.ledger.json`, ledgerText.replace(ledger.dataFile.sha256, "").replace(old.serverBuild.sha256, "").replace(old.commit, ""));
    writeFileSync(join(OUT, `${ledger.fixture}.json`), data);
    writeFileSync(join(OUT, `${ledger.fixture}.ledger.json`), `${JSON.stringify(ledger, null, 1)}\n`);
    written.push(`${ledger.fixture}.json (${data.length} bytes), ${ledger.fixture}.ledger.json (${ledger.phases.reduce((sum, p) => sum + p.requests.length, 0)} requests)`);
  }
  console.log(`old checkout at ${old.commit}, server build sha256 ${old.serverBuild.sha256.slice(0, 16)}…`);
  for (const line of written) console.log(`wrote ${line}`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(() => {
    // Only this script's own children, by their handles.
    for (const child of children) child.kill("SIGKILL");
    if (!args["keep-temp"]) for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  });
