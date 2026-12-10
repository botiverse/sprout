import { describe, expect, it } from "vitest";
import { resolveProviderConfig } from "../src/server/providerConfig";

describe("resolveProviderConfig", () => {
  it("defaults to live OAR antigravity LLM instead of scripted mock", () => {
    expect(resolveProviderConfig({})).toEqual({
      kind: "oar",
      runtimeName: "antigravity",
      model: "gemini-4-hydrogen",
      effort: "low",
    });
  });

  it("defaults to anthropic when ANTHROPIC_API_KEY is present and SPROUT_PROVIDER is unset", () => {
    expect(resolveProviderConfig({ ANTHROPIC_API_KEY: "sk-ant-test" })).toEqual({
      kind: "anthropic",
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-5",
      baseUrl: undefined,
    });
  });

  it("accepts oar:antigravity and oar:claude shorthands as well as SPROUT_OAR_RUNTIME", () => {
    expect(resolveProviderConfig({ SPROUT_PROVIDER: "oar:antigravity" })).toEqual({
      kind: "oar",
      runtimeName: "antigravity",
      model: "gemini-4-hydrogen",
      effort: "low",
    });
    expect(resolveProviderConfig({ SPROUT_PROVIDER: "oar:claude" })).toEqual({
      kind: "oar",
      runtimeName: "claude",
      model: "sonnet",
      effort: "low",
    });
    expect(
      resolveProviderConfig({
        SPROUT_PROVIDER: "oar",
        SPROUT_OAR_RUNTIME: "claude",
        SPROUT_MODEL: "opus",
        SPROUT_OAR_EFFORT: "medium",
      }),
    ).toEqual({
      kind: "oar",
      runtimeName: "claude",
      model: "opus",
      effort: "medium",
    });
  });

  it("requires explicit SPROUT_PROVIDER=scripted for mock mode and rejects unknown values", () => {
    expect(resolveProviderConfig({ SPROUT_PROVIDER: "scripted", SPROUT_SCRIPTED_DELAY_MS: "0" })).toEqual({
      kind: "scripted",
      delayMs: 0,
    });
    expect(() => resolveProviderConfig({ SPROUT_PROVIDER: "oar:typo" })).toThrow(
      /Unsupported SPROUT_PROVIDER/,
    );
    expect(() => resolveProviderConfig({ SPROUT_PROVIDER: "oar", SPROUT_OAR_RUNTIME: "invalid" })).toThrow(
      /Unsupported SPROUT_OAR_RUNTIME/,
    );
    expect(() => resolveProviderConfig({ SPROUT_PROVIDER: "anthropic" })).toThrow(
      /requires ANTHROPIC_API_KEY/,
    );
  });
});
