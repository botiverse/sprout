import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveProviderConfig } from "../src/server/providerConfig";
import { OarProvider } from "../src/server/providers/oar";
import { createChatStore } from "../src/server/store";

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

  it("omits scripted mock from live OarProvider models and heals persisted scripted chats on load", () => {
    const provider = new OarProvider({
      model: "gemini-4-hydrogen",
      runtimeName: "antigravity",
    });
    expect(provider.listModels().some((m) => m.id === "scripted" || m.mock)).toBe(false);
    expect(provider.resolveModel("scripted")).toBeNull();
    expect(provider.resolveModel(null)).toEqual({
      id: "gemini-4-hydrogen",
      provider: "oar:antigravity",
      model: "gemini-4-hydrogen",
    });

    const dir = mkdtempSync(join(tmpdir(), "sprout-store-heal-"));
    try {
      writeFileSync(
        join(dir, "chats.json"),
        JSON.stringify({
          chats: [
            {
              id: "c1",
              title: "Stale scripted chat",
              designSystem: "pika",
              model: "scripted",
              messages: [],
              cardSnapshots: {},
              createdAt: 1,
              updatedAt: 2,
            },
          ],
          nextChatSeq: 2,
          nextMsgSeq: 1,
        }),
      );
      const store = createChatStore({
        dataDir: dir,
        resolveRequestedModel: (req) => provider.resolveModel(req),
      });
      const restored = store.chats.get("c1");
      expect(restored?.model).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
