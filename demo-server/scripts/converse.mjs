// A scripted conversation with the REAL model (the claude-cli provider), for checking what
// the agent does over several messages. Every `say` is one model turn on this machine's
// Claude Code login: use it sparingly.
//
//   node scripts/converse.mjs [--server=dist-next/server.mjs] [--provider=claude-cli|oar] [--out=<file.json>] step [step ...]
//
// Steps, in order:
//   say=<text>      a person's message; waits for the agent's answer and prints it
//   about=<text>    the same, sent ABOUT the last interface (ChatSendRequest.target): the
//                   agent may then send a new version of that interface, state kept
//   fill=<json>     what a reader would save in the LAST interface: an object of
//                   useSharedState keys (the first write of a surface is its init, later
//                   ones set one key each)
// It starts the built server on a free loopback port with a temporary data directory and a
// token file (0600), and stops it (its own child, by pid). --out keeps the message log.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const serverFile = resolve(here, "..", flag("server", "dist-next/server.mjs"));
const out = flag("out", "");
const provider = flag("provider", "claude-cli");
if (provider !== "claude-cli" && provider !== "oar") throw new Error("--provider is claude-cli or oar");
const steps = args.filter((a) => !a.startsWith("--")).map((a) => {
  const at = a.indexOf("=");
  const kind = a.slice(0, at);
  if (kind !== "say" && kind !== "about" && kind !== "fill") throw new Error(`expected say=<text>, about=<text> or fill=<json>, got ${a.slice(0, 40)}`);
  return { kind, value: kind === "fill" ? JSON.parse(a.slice(at + 1)) : a.slice(at + 1) };
});
if (steps.length === 0) throw new Error("nothing to do: give say=<text> / fill=<json> steps");

const freePort = () => new Promise((done, fail) => {
  const probe = createServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const SCOPE = "converse";
const dir = mkdtempSync(join(tmpdir(), "sprout-converse-"));
const tokenFile = join(dir, "token");
const port = await freePort();
const child = spawn(process.execPath, [serverFile], {
  stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, SPROUT_PORT: String(port), SPROUT_DATA_DIR: join(dir, "data"), SPROUT_PROVIDER: provider, SPROUT_ACCESS_TOKEN_FILE: tokenFile, SPROUT_TURN_DEADLINE_MS: "240000", SPROUT_MAX_TURNS_PER_HOUR: String(steps.length) },
});
let failed = false;
try {
  await new Promise((done, fail) => {
    let seen = "";
    child.stdout.on("data", (chunk) => {
      seen += chunk;
      if (seen.includes("demo access token")) done();
    });
    child.once("exit", (code) => fail(new Error(`the server ended (exit ${code})`)));
    setTimeout(() => fail(new Error("the server did not start in 20 s")), 20_000).unref();
  });
  const token = readFileSync(tokenFile, "utf8").trim();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "content-type": "application/json", "x-sprout-token": token };
  const post = async (path, body) => {
    const response = await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${path} refused: ${response.status} ${(await response.text()).slice(0, 200)}`);
    return response.json();
  };
  const log = async () => (await (await fetch(`${base}/api/chat/messages?scopeId=${SCOPE}`, { headers })).json()).messages;
  let last = null; // the last message with an interface
  let op = 0;
  for (const [index, step] of steps.entries()) {
    if (step.kind === "fill") {
      if (!last) throw new Error("fill: no interface yet");
      const identity = last.surface;
      const read = await (await fetch(`${base}/api/state?scopeId=${SCOPE}&surfaceId=${identity.surfaceId}&surfaceGeneration=${identity.surfaceGeneration}&stateSchemaVersion=${identity.stateSchemaVersion}&viewerId=reader`, { headers })).json();
      let revision = read.snapshot?.revision ?? 0;
      const write = async (operations) => {
        const { outcome } = await post("/api/state/propose", { viewerId: "reader", input: { identity, sourceRevision: last.sourceRevision, expectedRevision: revision, operationId: `converse-op-${++op}`, operations } });
        if (outcome.kind !== "accepted") throw new Error(`fill refused: ${JSON.stringify(outcome).slice(0, 200)}`);
        revision = outcome.revision;
      };
      if (revision === 0) await write([{ op: "init", initialState: step.value }]);
      else for (const [key, value] of Object.entries(step.value)) await write([{ op: "set", key, value }]);
      console.log(`--- fill ${identity.surfaceId} -> revision ${revision}: ${JSON.stringify(step.value)}`);
      continue;
    }
    const started = Date.now();
    const { agentMessage } = await post("/api/chat/send", { viewerId: "reader", scopeId: SCOPE, clientMessageId: `converse-${Date.now()}-${index}`, text: step.value, ...(step.kind === "about" ? { target: { messageId: last.id } } : {}) });
    let message = agentMessage;
    while (message.status === "queued" || message.status === "running") {
      await sleep(1000);
      message = (await log()).find((m) => m.id === agentMessage.id);
    }
    if (message.status !== "done") failed = true;
    if (typeof message.source === "string") last = message;
    else if (message.revises) last = (await log()).find((m) => m.id === message.revises.messageId);
    const prose = message.text.replace(/```genui[^\n]*\n[\s\S]*?\n```/g, (block) => `[interface block, ${block.length} characters]`);
    console.log(`--- ${step.kind}: ${step.value}`);
    console.log(`--- agent (${message.status}${message.error ? `: ${message.error}` : ""}, ${((Date.now() - started) / 1000).toFixed(1)} s, block: ${typeof message.source === "string" ? message.surface.surfaceId : message.revises ? `new version ${message.revises.sourceRevision} of ${last.surface.surfaceId}` : "none"}, tools: ${message.tools.join(" | ") || "none"})`);
    console.log(prose.trim());
  }
  if (out) writeFileSync(resolve(out), JSON.stringify(await log(), null, 1));
} finally {
  child.kill("SIGTERM");
  await new Promise((done) => (child.exitCode === null ? child.once("exit", done) : done()));
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
