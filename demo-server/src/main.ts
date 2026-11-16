/**
 * Starts the demo server from the process environment.
 *
 *   SPROUT_PORT              default 8787 (always on 127.0.0.1)
 *   SPROUT_DATA_DIR          default ./data next to this package
 *   SPROUT_PUBLIC_HOST       one extra accepted Host/Origin (a tunnel's host name); default none
 *   SPROUT_STATIC_DIR        a directory to serve as the page (the built demo: demo/dist); default none
 *   SPROUT_PROVIDER          scripted | claude-cli | oar | anthropic. Default: anthropic when
 *                            ANTHROPIC_API_KEY is set, else scripted. `oar`: one long-lived
 *                            claude session per conversation, through @botiverse/oar
 *                            (oarProvider.ts), on this machine's Claude Code login.
 *   SPROUT_MODEL             default claude-opus-5-5 (claude-cli, oar, anthropic)
 *   SPROUT_CLAUDE_BIN        default /home/ubuntu/.local/bin/claude (claude-cli). oar: the
 *                            binary to use; unset, OAR finds it (OAR_CLAUDE_BIN, PATH,
 *                            ~/.local/bin/claude)
 *   SPROUT_OAR_IDLE_MS       default 600000 (oar): the process that waits for a conversation's
 *                            next turn is ended after this long; that turn then opens its own
 *   SPROUT_OAR_PREWARM       default 1 (oar): open the process of a conversation's next turn
 *                            when a turn has ended. 0: each turn opens its own first
 *   ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL   (anthropic) read here, given to the SDK, never printed
 *   SPROUT_MAX_TURNS_PER_HOUR default 30;  SPROUT_MAX_PROMPT_CHARS default 4000;
 *   SPROUT_TURN_DEADLINE_MS  default 120000
 *   SPROUT_SCRIPTED_CADENCE  how the scripted provider cuts its answers: "<min>-<max>:<min>-<max>"
 *                            = characters per piece : ms between pieces, jittered. Default
 *                            "2-6:15-40" (about a model's tokens). Not used when
 *                            SPROUT_SCRIPTED_DELAY_MS is set: then 24 characters every that many ms.
 *   SPROUT_TRACE_FILE        a file that gets one JSON line per text piece at each hop inside
 *                            the server (the claude child's stdout, the provider's delta, the
 *                            publish), with the server's clock. Sizes and times only, no text.
 *   SPROUT_MAX_RECORDS       default 20000: idempotency records kept; at the quota NEW
 *                            requests are refused (nothing is ever evicted)
 *   SPROUT_MAX_MESSAGES      default 400: messages one chat channel keeps; at the cap a new
 *                            message is refused (nothing is evicted)
 *   SPROUT_ACCESS_TOKEN_FILE a file that holds the access token, so that it is the same
 *                            after a restart. It must be a regular file of mode 0600
 *                            (made with a fresh token when it does not exist). The token
 *                            is then NOT printed: read it from the file.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { accessTokenFromFile } from "./accessToken";
import { ClaudeCliProvider } from "./claudeCliProvider";
import { legacyEngineMigration } from "./legacyMigration";
import { appendFileSync } from "node:fs";
import { ScriptedProvider, TOKEN_CADENCE, parseCadence } from "./provider";
import type { ModelProvider } from "./provider";
import { createDemoServer } from "./server";
import type { DemoServer } from "./server";

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const int = (name: string, fallback: number): number => {
  const value = env[name] === undefined || env[name] === "" ? fallback : Number(env[name]);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
};

async function main(): Promise<void> {
  const model = env.SPROUT_MODEL || "claude-opus-5-5";
  const which = env.SPROUT_PROVIDER || (env.ANTHROPIC_API_KEY ? "anthropic" : "scripted");
  let server: DemoServer | null = null;
  let provider: ModelProvider;
  const dataDir = env.SPROUT_DATA_DIR ? resolve(env.SPROUT_DATA_DIR) : join(here, "../data");
  const traceFile = env.SPROUT_TRACE_FILE ? resolve(env.SPROUT_TRACE_FILE) : null;
  const trace = traceFile ? (entry: Record<string, unknown>) => appendFileSync(traceFile, `${JSON.stringify({ t: Date.now(), ...entry })}\n`) : undefined;
  if (which === "scripted") {
    if (env.SPROUT_SCRIPTED_DELAY_MS) provider = new ScriptedProvider({ delayMs: int("SPROUT_SCRIPTED_DELAY_MS", 15) });
    else {
      const cadence = env.SPROUT_SCRIPTED_CADENCE ? parseCadence(env.SPROUT_SCRIPTED_CADENCE) : TOKEN_CADENCE;
      if (!cadence) throw new Error("SPROUT_SCRIPTED_CADENCE must look like 2-6:15-40 (characters per piece : ms between pieces)");
      provider = new ScriptedProvider({ cadence: { ...cadence, seed: Date.now() } });
    }
  } else if (which === "claude-cli") provider = new ClaudeCliProvider({ command: env.SPROUT_CLAUDE_BIN || "/home/ubuntu/.local/bin/claude", model, mcpScript: resolve(here, "../scripts/mcp-tools.mjs"), serverUrl: () => server!.url(), ...(trace ? { trace } : {}) });
  else if (which === "oar") {
    // Loaded only here: the package brings every runtime it knows (about 0.8 s, 160 MB).
    const [oar, { OarProvider }] = await Promise.all([import("@botiverse/oar"), import("./oarProvider")]);
    provider = new OarProvider({
      oar: { runtime: oar.claudeRuntime, serveMcpTools: oar.serveMcpTools, promptAndWait: oar.promptAndWait },
      dataDir,
      model,
      idleMs: int("SPROUT_OAR_IDLE_MS", 600_000),
      prewarm: int("SPROUT_OAR_PREWARM", 1) !== 0,
      ...(env.SPROUT_CLAUDE_BIN ? { claudeBin: resolve(env.SPROUT_CLAUDE_BIN) } : {}),
      log: (line) => console.log(line),
    });
  } else if (which === "anthropic") {
    if (!env.ANTHROPIC_API_KEY) throw new Error("SPROUT_PROVIDER=anthropic needs ANTHROPIC_API_KEY in the server's environment");
    // Loaded only here, so the other providers run without the SDK being touched.
    const { AnthropicProvider } = await import("./anthropicProvider");
    provider = new AnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}), model });
  } else throw new Error(`SPROUT_PROVIDER must be scripted, claude-cli, oar or anthropic (got ${which.slice(0, 40)})`);

  // Read before anything listens; a file that is not private stops the start.
  const tokenFile = env.SPROUT_ACCESS_TOKEN_FILE ? resolve(env.SPROUT_ACCESS_TOKEN_FILE) : null;
  const stableToken = tokenFile ? accessTokenFromFile(tokenFile) : null;
  const migrate = legacyEngineMigration();
  server = createDemoServer({
    ...(stableToken ? { accessToken: stableToken.token } : {}),
    maxRecords: int("SPROUT_MAX_RECORDS", 20_000),
    maxMessages: int("SPROUT_MAX_MESSAGES", 400),
    dataDir,
    provider,
    maxTurnsPerHour: int("SPROUT_MAX_TURNS_PER_HOUR", 30),
    maxPromptChars: int("SPROUT_MAX_PROMPT_CHARS", 4000),
    turnDeadlineMs: int("SPROUT_TURN_DEADLINE_MS", 120_000),
    ...(env.SPROUT_STATIC_DIR ? { staticDir: resolve(env.SPROUT_STATIC_DIR) } : {}),
    ...(env.SPROUT_PUBLIC_HOST ? { publicHost: env.SPROUT_PUBLIC_HOST.toLowerCase() } : {}),
    log: (line) => console.log(line),
    ...(trace ? { trace } : {}),
    // A data file from before the engine's snapshot format V2 (dataFile.ts). undefined
    // until the engine's package has the conversion: such a file is then refused, and kept.
    ...(migrate ? { migrateLegacyEngineSnapshot: migrate } : {}),
  });
  const { url } = await server.listen(int("SPROUT_PORT", 8787));
  // The data file could not be loaded (the reason was logged, once, when the server was
  // made): the process stays up, not ready, so that the reason can be read at /api/health
  // instead of scrolling by in a restart loop. Nothing is written to the data directory.
  console.log(`sprout demo server on ${url} (provider ${provider.name}${provider.model ? `, model ${provider.model}` : ""})${server.notReady ? " — NOT READY, see above" : ""}`);
  if (stableToken) {
    // A token from a file is never written to the log, in any form.
    console.log(`demo access token: in ${tokenFile} (${stableToken.created ? "made now" : "kept"}, mode 0600; not printed)`);
    console.log(`open the page as  ${env.SPROUT_STATIC_DIR ? url : "http://localhost:5173"}/#token=<the content of that file>`);
  } else {
    // Printed once, here only. The page takes it from the URL fragment.
    console.log(`demo access token: ${server.accessToken}`);
    console.log(`open the page as  ${env.SPROUT_STATIC_DIR ? url : "http://localhost:5173"}/#token=${server.accessToken}`);
  }
  // The server first (it waits for the turns that run), then what the provider keeps
  // running between turns (the oar provider's sessions): no claude process outlives us.
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void server!
      .close()
      .then(() => provider.dispose?.())
      .then(() => process.exit(0), () => process.exit(1));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "the server could not start");
  process.exit(1);
});
