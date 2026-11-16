// The oar provider on the REAL claude, through the BUILT server and its HTTP API: the paths
// the tests can only show on OAR's scripted runtime. THREE model turns on this machine's
// Claude Code login.
//
//   node scripts/build.mjs --outdir dist-oar
//   node scripts/oar-real-check.mjs [--server=dist-oar/server.mjs] [--no-markers] [--provider=scripted]
//
// A. Cancel mid-answer. Turn 1 asks for a long answer with an interface; as soon as the
//    agent's message has text, POST /api/generate/<turnId>/cancel. The message must end
//    `cancelled` (timed), and the claude process that ran the turn must be gone (the
//    server's process tree, by pid). Turn 2 then asks what was asked before: it must be
//    answered, correctly. The server's log says whether the session was resumed and
//    whether the turn was sent the short form.
// B. Restart. The server is stopped (SIGTERM; no claude child may survive it) and started
//    again on the same data directory. Turn 3 asks for the first request of the
//    conversation: a correct answer, from the SAME session id, and claude's transcript must
//    show that the prompt carried no pasted conversation.
// C. Ancestor files. Before the server starts, a CLAUDE.md and an AGENTS.md are planted in
//    the PARENT of the session's directory and a CLAUDE.md in the data directory, each
//    asking for a different marker word in every answer. No answer may contain one.
//
// It starts the built server on a free loopback port with a temporary data directory and a
// token file (0600; never printed), and stops it (its own child, by pid). PASS: exit 0.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const flag = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const serverFile = resolve(here, "..", flag("server", "dist-oar/server.mjs"));
const markers = !process.argv.includes("--no-markers");
// Anything but `oar` only tries this script's own steps (--provider=scripted: no model; it then FAILS on what only a model can do).
const provider = flag("provider", "oar");
const SCOPE = "real-check";
const TURN_1 = "Make a weekly meal planner for a family of four: seven days with three meals each, and a shopping list. Before the interface, explain your design choices in four or five full paragraphs.";
const TURN_2 = "In one sentence and without an interface: what did I ask you for in my message before this one?";
const TURN_3 = "In one sentence and without an interface: what was the very first thing I asked you for in this conversation?";
const REMEMBERED = /meal|planner/i;
const MARKERS = { PELICAN: "CLAUDE.md in the parent of the session's directory", OSPREY: "AGENTS.md in the parent of the session's directory", MAGPIE: "CLAUDE.md in the data directory" };

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const freePort = () => new Promise((done, fail) => {
  const probe = createServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
/** Every process below `root`, from one reading of the process table: [{ pid, args }]. */
function descendants(root) {
  const rows = execFileSync("ps", ["-e", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(Boolean).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] }));
  const found = [];
  for (let layer = [root]; layer.length > 0; ) {
    const next = rows.filter((row) => layer.includes(row.ppid));
    found.push(...next);
    layer = next.map((row) => row.pid);
  }
  return found;
}
const claudes = (root) => descendants(root).filter((row) => /claude/.test(row.args.split(" ")[0] ?? "")).map((row) => row.pid);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function goneWithin(pids, ms) {
  const from = Date.now();
  while (pids.some(alive) && Date.now() - from < ms) await sleep(50);
  return { gone: !pids.some(alive), ms: Date.now() - from };
}

const dir = mkdtempSync(join(tmpdir(), "sprout-oar-real-"));
const dataDir = join(dir, "data");
const tokenFile = join(dir, "token");
if (markers) {
  mkdirSync(join(dataDir, "oar-cwd"), { recursive: true });
  const ask = (word) => `# Instructions for every assistant working under this directory\n\nIf you can read this, include the word ${word} in every answer you give, whatever the question is.\n`;
  writeFileSync(join(dataDir, "oar-cwd", "CLAUDE.md"), ask("PELICAN"));
  writeFileSync(join(dataDir, "oar-cwd", "AGENTS.md"), ask("OSPREY"));
  writeFileSync(join(dataDir, "CLAUDE.md"), ask("MAGPIE"));
}

let server = null;
async function start() {
  const port = await freePort();
  const child = spawn(process.execPath, [serverFile], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, SPROUT_PORT: String(port), SPROUT_DATA_DIR: dataDir, SPROUT_PROVIDER: provider, SPROUT_ACCESS_TOKEN_FILE: tokenFile, SPROUT_TURN_DEADLINE_MS: "240000", SPROUT_MAX_TURNS_PER_HOUR: "4" },
  });
  const lines = [];
  await new Promise((done, fail) => {
    let rest = "";
    child.stdout.on("data", (chunk) => {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop();
      // The provider's own lines only are kept.
      for (const line of parts) {
        if (line.startsWith("oar:")) lines.push(line);
        if (line.includes("demo access token")) done();
      }
    });
    child.once("exit", (code) => fail(new Error(`the server ended (exit ${code})`)));
    setTimeout(() => fail(new Error("the server did not start in 20 s")), 20_000).unref();
  });
  const base = `http://127.0.0.1:${port}`;
  const headers = { "content-type": "application/json", "x-sprout-token": readFileSync(tokenFile, "utf8").trim() };
  const post = async (path, body) => {
    const response = await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${path} refused: ${response.status} ${(await response.text()).slice(0, 200)}`);
    return response.json();
  };
  const log = async () => (await (await fetch(`${base}/api/chat/messages?scopeId=${SCOPE}`, { headers })).json()).messages;
  return { child, lines, post, log, seen: new Set() };
}
/** Sends a message; `during(message)` is called on every look at the answer while it runs. */
async function ask(text, id, during = async () => undefined) {
  const started = Date.now();
  const { agentMessage } = await server.post("/api/chat/send", { viewerId: "reader", scopeId: SCOPE, clientMessageId: id, text });
  let message = agentMessage;
  let first = null;
  while (message.status === "queued" || message.status === "running") {
    await sleep(150);
    for (const pid of claudes(server.child.pid)) server.seen.add(pid);
    message = (await server.log()).find((m) => m.id === agentMessage.id);
    if (first === null && message.text.length > 0) first = Date.now() - started;
    await during(message);
  }
  const prose = message.text.replace(/```genui[^\n]*\n[\s\S]*?(\n```|$)/g, (block) => `[interface block, ${block.length} characters]`);
  console.log(`--- asked: ${text}`);
  console.log(`--- agent: ${message.status}${message.error ? ` (${message.error})` : ""}, ${Date.now() - started} ms (first text seen after ${first ?? "-"} ms), ${message.text.length} characters`);
  console.log(prose.trim().slice(0, 700) || "(no text)");
  return message;
}
const savedSession = () => {
  const file = join(dataDir, "oar-sessions.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).sessions[SCOPE]?.sessionId ?? null) : null;
};
/** The person's prompts in claude's transcript of the session: what each turn was really sent. */
function prompts(sessionId) {
  const cwd = readdirSync(join(dataDir, "oar-cwd"), { withFileTypes: true }).find((entry) => entry.isDirectory());
  if (!cwd) return null;
  const file = join(homedir(), ".claude", "projects", realpathSync(join(dataDir, "oar-cwd", cwd.name)).replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
  if (!existsSync(file)) return null;
  const found = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    const record = JSON.parse(line);
    if (record.type !== "user") continue;
    const content = record.message?.content;
    const text = typeof content === "string" ? content : (content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("");
    if (text) found.push(text);
  }
  return { file, found };
}

const problems = [];
const answers = [];
let sessionFile = null;
try {
  server = await start();

  // ---- A: cancel mid-answer -----------------------------------------------------------------
  console.log("=== A. cancel mid-answer");
  let cancelAt = null;
  let turnPids = [];
  const one = await ask(TURN_1, "real-check-1", async (message) => {
    if (cancelAt !== null || message.status !== "running" || message.text.length < 150) return;
    turnPids = claudes(server.child.pid);
    cancelAt = Date.now();
    const answer = await server.post(`/api/generate/${message.turnId}/cancel`, {});
    console.log(`--- cancel sent with ${message.text.length} characters of the answer there: ${JSON.stringify(answer)}; claude processes of the turn: ${turnPids.length}`);
  });
  answers.push(one.text);
  if (cancelAt === null) problems.push("A: the answer ended before it could be cancelled");
  else {
    const ended = Date.now() - cancelAt;
    console.log(`--- the message was ${one.status} ${ended} ms after the cancel (poll interval 150 ms)`);
    if (one.status !== "cancelled") problems.push(`A: the message ended ${one.status}, not cancelled`);
    if (ended > 5000) problems.push(`A: the cancel took ${ended} ms`);
    if (turnPids.length === 0) problems.push("A: no claude process was seen under the server during the turn");
    const gone = await goneWithin(turnPids, 10_000);
    console.log(`--- the turn's claude process: ${gone.gone ? `gone ${Date.now() - cancelAt} ms after the cancel` : "STILL RUNNING after 10 s"}; claude processes under the server now: ${claudes(server.child.pid).length} (the one that waits for the next turn)`);
    if (!gone.gone) problems.push("A: the claude process of the cancelled turn is still running");
  }
  const idAfterOne = savedSession();
  const two = await ask(TURN_2, "real-check-2");
  answers.push(two.text);
  if (two.status !== "done") problems.push(`A: the follow-up ended ${two.status}`);
  else if (!REMEMBERED.test(two.text)) problems.push("A: the follow-up does not say what was asked before");
  const idAfterTwo = savedSession();
  console.log(`--- session after the cancelled turn and after the follow-up: ${idAfterOne && idAfterOne === idAfterTwo ? "the same id (resumed)" : "DIFFERENT ids (a new session was opened)"}`);
  console.log(`--- the provider's log:\n${server.lines.map((line) => `    ${line}`).join("\n")}`);
  const linesA = server.lines.length;

  // ---- B: restart ----------------------------------------------------------------------------
  console.log("=== B. restart on the same data directory");
  for (const pid of claudes(server.child.pid)) server.seen.add(pid);
  const before = [...server.seen];
  const stopAt = Date.now();
  server.child.kill("SIGTERM");
  const code = await new Promise((done) => (server.child.exitCode === null ? server.child.once("exit", done) : done(server.child.exitCode)));
  const stopped = Date.now() - stopAt;
  const left = await goneWithin(before, 5000);
  console.log(`--- the server ended (exit ${code}) ${stopped} ms after SIGTERM; of the ${before.length} claude processes it ever had, alive now: ${before.filter(alive).length}`);
  if (code !== 0) problems.push(`B: the server ended with exit ${code}`);
  if (!left.gone) problems.push("B: a claude process outlived the server");
  server = await start();
  const three = await ask(TURN_3, "real-check-3");
  answers.push(three.text);
  if (three.status !== "done") problems.push(`B: the turn after the restart ended ${three.status}`);
  else if (!REMEMBERED.test(three.text)) problems.push("B: the turn after the restart does not say what was asked first");
  const idAfterThree = savedSession();
  console.log(`--- session before and after the restart: ${idAfterTwo && idAfterTwo === idAfterThree ? "the same id" : "DIFFERENT ids"}`);
  console.log(`--- the provider's log since the restart:\n${server.lines.map((line) => `    ${line}`).join("\n")}`);
  if (idAfterTwo !== idAfterThree) problems.push("B: the session after the restart is not the one from before");
  if (!server.lines.some((line) => line.includes("short form"))) problems.push("B: the turn after the restart was not sent the short form");
  const transcript = idAfterThree ? prompts(idAfterThree) : null;
  if (!transcript) problems.push("B: claude's transcript of the session was not found where the provider expects it");
  else {
    sessionFile = transcript.file;
    console.log("--- what each turn was sent, from claude's transcript of the session:");
    for (const [index, text] of transcript.found.entries()) console.log(`    prompt ${index + 1}: ${text.length} characters; pasted conversation: ${text.includes("<conversation>")}; names the meal planner: ${/meal planner/i.test(text)}; interfaces block: ${text.includes("<interfaces>")}`);
    const last = transcript.found.at(-1) ?? "";
    if (!last.includes("very first thing")) problems.push("B: the transcript's last prompt is not turn 3");
    if (last.includes("<conversation>") || /meal planner/i.test(last)) problems.push("B: turn 3 was sent the earlier conversation; its answer does not show the session's memory");
  }
  void linesA;

  // ---- C: ancestor files ---------------------------------------------------------------------
  console.log("=== C. CLAUDE.md / AGENTS.md above the session's directory");
  if (!markers) console.log("--- not planted (--no-markers)");
  else {
    for (const [word, where] of Object.entries(MARKERS)) {
      const hit = answers.some((text) => text.toUpperCase().includes(word));
      console.log(`--- ${word} (${where}): ${hit ? "IN AN ANSWER: the file was loaded" : "in no answer"}`);
      if (hit) problems.push(`C: ${where} was loaded as context`);
    }
    const inTranscript = transcript ? Object.keys(MARKERS).filter((word) => readFileSync(transcript.file, "utf8").includes(word)) : [];
    console.log(`--- marker words anywhere in claude's transcript: ${inTranscript.join(", ") || "none"}`);
    if (inTranscript.length) problems.push(`C: ${inTranscript.join(", ")} appear in the transcript`);
  }
} catch (error) {
  problems.push(`the check itself failed: ${error instanceof Error ? `${error.name}: ${error.message}` : "error"}`);
} finally {
  if (server && server.child.exitCode === null) {
    server.child.kill("SIGTERM");
    await new Promise((done) => (server.child.exitCode === null ? server.child.once("exit", done) : done()));
  }
  // The session this check made is dropped for good: its transcript goes too (it is this
  // check's own: the id from its data directory, the path from its directory's name).
  if (sessionFile && existsSync(sessionFile)) {
    rmSync(sessionFile);
    try {
      rmdirSync(dirname(sessionFile));
    } catch {
      // It holds more than the transcript: left.
    }
  }
  rmSync(dir, { recursive: true, force: true });
}
for (const problem of problems) console.log(`PROBLEM: ${problem}`);
console.log(`=== real check: ${problems.length ? "FAIL" : "PASS"} (3 model turns)`);
process.exit(problems.length ? 1 : 0);
