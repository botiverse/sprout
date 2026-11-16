// Asks the REAL model (the claude-cli provider) for interfaces and saves each answer's
// program as a fixture, for packages/session/tests/modelSources.test.ts. Every prompt is
// one model turn on this machine's Claude Code login: use it sparingly.
//
//   node scripts/sample-model.mjs [--server=dist-next/server.mjs] [--out=<dir>] name="prompt" [name="prompt" ...]
//
// It starts the built server on a free loopback port with a temporary data directory and
// a token file (0600), sends each prompt through POST /api/chat/send, polls
// GET /api/chat/messages until the answer is done, writes <out>/<name>.jsx (and the whole
// message log as <out>/<name>.messages.json when --log is given), and stops the server
// (its own child, by pid). Default --out: test-fixtures/model-sources.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const serverFile = resolve(here, "..", flag("server", "dist-next/server.mjs"));
const out = resolve(flag("out", join(here, "../../test-fixtures/model-sources")));
const keepLog = args.includes("--log");
const prompts = args.filter((a) => !a.startsWith("--")).map((a) => {
  const at = a.indexOf("=");
  if (at < 1 || !/^[a-z0-9-]+$/.test(a.slice(0, at))) throw new Error(`expected name="prompt", got ${a.slice(0, 40)}`);
  return { name: a.slice(0, at), text: a.slice(at + 1) };
});
if (prompts.length === 0) throw new Error('nothing to ask: give name="prompt" arguments');

const freePort = () => new Promise((done, fail) => {
  const probe = createServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const dir = mkdtempSync(join(tmpdir(), "sprout-sample-"));
const tokenFile = join(dir, "token");
const port = await freePort();
const child = spawn(process.execPath, [serverFile], {
  stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, SPROUT_PORT: String(port), SPROUT_DATA_DIR: join(dir, "data"), SPROUT_PROVIDER: "claude-cli", SPROUT_ACCESS_TOKEN_FILE: tokenFile, SPROUT_TURN_DEADLINE_MS: "240000", SPROUT_MAX_TURNS_PER_HOUR: String(prompts.length) },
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
  mkdirSync(out, { recursive: true });
  for (const [index, prompt] of prompts.entries()) {
    const started = Date.now();
    const sent = await fetch(`${base}/api/chat/send`, { method: "POST", headers, body: JSON.stringify({ viewerId: "sampler", scopeId: "samples", clientMessageId: `sample-${Date.now()}-${index}`, text: prompt.text }) });
    if (!sent.ok) throw new Error(`send refused: ${sent.status} ${(await sent.text()).slice(0, 200)}`);
    const { agentMessage } = await sent.json();
    let message = agentMessage;
    while (message.status === "queued" || message.status === "running") {
      await sleep(1000);
      const log = await (await fetch(`${base}/api/chat/messages?scopeId=samples`, { headers })).json();
      message = log.messages.find((m) => m.id === agentMessage.id);
      if (keepLog) writeFileSync(join(out, `${prompt.name}.messages.json`), JSON.stringify(log, null, 1));
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    if (message.status === "done" && typeof message.source === "string") {
      writeFileSync(join(out, `${prompt.name}.jsx`), message.source);
      console.log(`${prompt.name}: ${message.source.length} characters of source, ${message.text.length} of text, ${seconds} s`);
    } else {
      failed = true;
      console.log(`${prompt.name}: ${message.status}, no source (${String(message.error ?? "the answer has no block").slice(0, 200)}), ${seconds} s`);
      if (typeof message.text === "string" && message.text) writeFileSync(join(out, `${prompt.name}.answer.txt`), message.text);
    }
  }
} finally {
  child.kill("SIGTERM");
  await new Promise((done) => (child.exitCode === null ? child.once("exit", done) : done()));
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
