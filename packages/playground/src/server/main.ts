import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveProviderConfig } from "./providerConfig";
import { AnthropicProvider, OarProvider, ScriptedProvider } from "./providers";
import type { ModelProvider } from "./providers";
import { createPlaygroundServer } from "./server";

async function main(): Promise<void> {
  const env = process.env;
  const resolved = resolveProviderConfig(env);

  let provider: ModelProvider;
  if (resolved.kind === "anthropic") {
    provider = new AnthropicProvider(resolved.apiKey, resolved.model, resolved.baseUrl);
  } else if (resolved.kind === "oar") {
    const oarProvider = new OarProvider({
      model: resolved.model,
      runtimeName: resolved.runtimeName,
      effort: resolved.effort,
    });
    await oarProvider.discoverModels();
    oarProvider.warmup("pika");
    provider = oarProvider;
  } else {
    provider = new ScriptedProvider(resolved.delayMs);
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
