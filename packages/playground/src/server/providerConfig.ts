/**
 * Parses Playground server LLM provider env vars with fail-fast validation.
 *
 * Defaults to a real LLM (`anthropic` when `ANTHROPIC_API_KEY` is set, otherwise
 * `oar`) so the server never silently drops into `scripted` demo mode on missing
 * or misspelled `SPROUT_PROVIDER` values (such as `oar:antigravity`).
 */

export type ResolvedProviderConfig =
  | {
      readonly kind: "anthropic";
      readonly apiKey: string;
      readonly model: string;
      readonly baseUrl: string | undefined;
    }
  | {
      readonly kind: "oar";
      readonly runtimeName: "antigravity" | "claude";
      readonly model: string;
      readonly effort: string;
    }
  | {
      readonly kind: "scripted";
      readonly delayMs: number;
    };

export function resolveProviderConfig(
  env: Readonly<Record<string, string | undefined>>,
): ResolvedProviderConfig {
  const rawProvider = env.SPROUT_PROVIDER?.trim();
  const which = rawProvider || (env.ANTHROPIC_API_KEY ? "anthropic" : "oar");

  if (which === "anthropic") {
    const apiKey = env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("SPROUT_PROVIDER=anthropic requires ANTHROPIC_API_KEY");
    }
    return {
      kind: "anthropic",
      apiKey,
      model: env.SPROUT_MODEL?.trim() || "claude-sonnet-4-5",
      baseUrl: env.ANTHROPIC_BASE_URL?.trim() || undefined,
    };
  }

  if (which === "oar" || which === "oar:antigravity" || which === "oar:claude") {
    let runtimeName: "antigravity" | "claude";
    if (which === "oar:antigravity") {
      runtimeName = "antigravity";
    } else if (which === "oar:claude") {
      runtimeName = "claude";
    } else {
      const rawRt = env.SPROUT_OAR_RUNTIME?.trim();
      if (rawRt && rawRt !== "antigravity" && rawRt !== "claude") {
        throw new Error(
          `Unsupported SPROUT_OAR_RUNTIME="${rawRt}". Expected "antigravity" or "claude".`,
        );
      }
      runtimeName = rawRt === "claude" ? "claude" : "antigravity";
    }
    const defaultModel = runtimeName === "antigravity" ? "gemini-4-hydrogen" : "sonnet";
    return {
      kind: "oar",
      runtimeName,
      model: env.SPROUT_MODEL?.trim() || defaultModel,
      effort: env.SPROUT_OAR_EFFORT?.trim() || "low",
    };
  }

  if (which === "scripted") {
    const delay = Number(env.SPROUT_SCRIPTED_DELAY_MS ?? 12);
    return {
      kind: "scripted",
      delayMs: Number.isFinite(delay) && delay >= 0 ? delay : 12,
    };
  }

  throw new Error(
    `Unsupported SPROUT_PROVIDER="${which}". Expected "oar", "oar:antigravity", "oar:claude", "anthropic", or "scripted".`,
  );
}
