import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AnthropicProvider, OarProvider, ScriptedProvider } from "./providers";
import type { ModelProvider } from "./providers";
import { createPlaygroundServer } from "./server";

async function main(): Promise<void> {
  const env = process.env;
  const which = env.SPROUT_PROVIDER ?? (env.ANTHROPIC_API_KEY ? "anthropic" : "scripted");
  const rt = env.SPROUT_OAR_RUNTIME === "antigravity" ? "antigravity" : "claude";
  const model =
    env.SPROUT_MODEL ??
    (which === "oar" ? (rt === "antigravity" ? "gemini-4-hydrogen" : "sonnet") : "claude-sonnet-4-5");

  let provider: ModelProvider;
  if (which === "anthropic") {
    if (!env.ANTHROPIC_API_KEY) throw new Error("SPROUT_PROVIDER=anthropic requires ANTHROPIC_API_KEY");
    provider = new AnthropicProvider(env.ANTHROPIC_API_KEY, model, env.ANTHROPIC_BASE_URL);
  } else if (which === "oar") {
    const oarProvider = new OarProvider({
      model,
      runtimeName: rt,
      effort: env.SPROUT_OAR_EFFORT ?? "low",
    });
    await oarProvider.discoverModels();
    oarProvider.warmup("pika");
    provider = oarProvider;
  } else {
    provider = new ScriptedProvider(Number(env.SPROUT_SCRIPTED_DELAY_MS ?? 12));
  }

  const accessToken = env.SPROUT_ACCESS_TOKEN_FILE
    ? readFileSync(resolve(env.SPROUT_ACCESS_TOKEN_FILE), "utf8").trim()
    : env.SPROUT_ACCESS_TOKEN;

  const builtWeb = join(dirname(fileURLToPath(import.meta.url)), "web");
  const staticDir = env.SPROUT_STATIC_DIR
    ? resolve(env.SPROUT_STATIC_DIR)
    : existsSync(join(builtWeb, "index.html"))
      ? builtWeb
      : undefined;

  const server = createPlaygroundServer({
    provider,
    accessToken: accessToken || undefined,
    staticDir,
    dataDir: env.SPROUT_DATA_DIR ? resolve(env.SPROUT_DATA_DIR) : undefined,
  });

  const { url } = await server.listen(Number(env.SPROUT_PORT ?? 8787));
  console.log(`Sprout playground server listening on ${url} (provider=${provider.name}${provider.model ? `, model=${provider.model}` : ""})`);
  if (!env.SPROUT_ACCESS_TOKEN_FILE) {
    console.log(`Open: ${staticDir ? url : "http://localhost:5173"}/#token=${server.accessToken}`);
  }

  const shutdown = () => {
    void server.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
