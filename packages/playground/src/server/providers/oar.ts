/**
 * `@botiverse/oar` provider (Claude Code / Antigravity runtimes) with warm-standby
 * session pooling, per-chat continuation reuse, model discovery, and strict text-only
 * tool-call blocking.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESIGN_SYSTEM_ID, PROVIDER_ID } from "../../shared/constants";
import { buildSystemPrompt } from "./prompts";
import { ScriptedProvider } from "./scripted";
import {
  OAR_ANTIGRAVITY_SANDBOX_LAUNCH_ARGS,
  OAR_CLAUDE_LOCKED_LAUNCH_ARGS,
} from "./types";
import type { DesignSystemId, ModelOption, ModelProvider, TurnContext } from "./types";

const OAR_NO_TOOLS_GUARD_TEXT =
  "STRICT PLAYGROUND RULE: You are a pure text and Sprout UI generator. Never call any tools, shell commands, file operations, or web searches. Reply directly with prose and optional ```sprout blocks only.";
const OAR_SESSION_IDLE_TTL_MS = 5 * 60_000;
const OAR_MAX_POOLED_CHAT_SESSIONS = 4;

interface PooledOarSession {
  readonly key: string;
  readonly model: string;
  readonly designSystem: DesignSystemId;
  readonly cwd: string;
  readonly session: import("@botiverse/oar").Session;
  reportedModel: string | null;
  lastSnapshotDigest: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastUsedAt: number;
  inUse: boolean;
}

export interface OarProviderOptions {
  readonly model: string;
  readonly runtimeName?: "claude" | "antigravity";
  readonly effort?: string;
  /** Include a `scripted` mock entry in `listModels()` so users can switch to deterministic canned output. Default true. */
  readonly includeScriptedFallback?: boolean;
}

export class OarProvider implements ModelProvider {
  readonly name: string;
  private activeDefaultModel: string;
  private readonly runtimeName: "claude" | "antigravity";
  private readonly effort: string | undefined;
  private readonly includeScriptedFallback: boolean;
  private readonly scriptedFallback = new ScriptedProvider(12);
  private models: ModelOption[];
  private discovered = false;
  private readonly effortLevelsByModel = new Map<string, readonly string[]>();
  private readonly effortUnsupportedModels = new Set<string>();
  private cachedOarPromise: Promise<typeof import("@botiverse/oar")> | null = null;
  private cachedInstallPromise: Promise<import("@botiverse/oar").AvailableInstallation> | null = null;
  private readonly chatSessions = new Map<string, PooledOarSession>();
  private warmStandby: PooledOarSession | null = null;
  private warmingKey: string | null = null;
  private closed = false;

  constructor(
    modelOrOptions: string | OarProviderOptions,
    runtimeName: "claude" | "antigravity" = "claude",
  ) {
    const opts: OarProviderOptions =
      typeof modelOrOptions === "string" ? { model: modelOrOptions, runtimeName } : modelOrOptions;
    this.runtimeName = opts.runtimeName ?? "claude";
    this.name = `oar:${this.runtimeName}`;
    this.activeDefaultModel = opts.model;
    this.effort = opts.effort;
    this.includeScriptedFallback = opts.includeScriptedFallback !== false;
    this.models = this.buildFallbackModels();
  }

  get model(): string {
    return this.activeDefaultModel;
  }

  private async loadOar(): Promise<typeof import("@botiverse/oar")> {
    if (!this.cachedOarPromise) {
      this.cachedOarPromise = import("@botiverse/oar");
    }
    return this.cachedOarPromise;
  }

  private async getInstallation(): Promise<import("@botiverse/oar").AvailableInstallation> {
    if (!this.cachedInstallPromise) {
      this.cachedInstallPromise = (async () => {
        const oar = await this.loadOar();
        const runtime =
          this.runtimeName === "antigravity" ? oar.antigravityRuntime : oar.claudeRuntime;
        const install = await runtime.installation();
        if (install.kind !== "available") {
          this.cachedInstallPromise = null;
          throw new Error(`OAR runtime "${this.runtimeName}" unavailable`);
        }
        return install;
      })();
    }
    return this.cachedInstallPromise;
  }

  private sessionKey(model: string, designSystem: DesignSystemId): string {
    return `${this.runtimeName}:${model}:${designSystem}`;
  }

  private async disposePooled(pooled: PooledOarSession): Promise<void> {
    if (pooled.idleTimer !== null) {
      clearTimeout(pooled.idleTimer);
      pooled.idleTimer = null;
    }
    await pooled.session.dispose().catch(() => {});
    rmSync(pooled.cwd, { recursive: true, force: true });
  }

  private armIdleTimer(pooled: PooledOarSession, onExpire: () => void): void {
    if (pooled.idleTimer !== null) clearTimeout(pooled.idleTimer);
    pooled.idleTimer = setTimeout(() => {
      if (pooled.inUse) return;
      onExpire();
      void this.disposePooled(pooled);
    }, OAR_SESSION_IDLE_TTL_MS);
    pooled.idleTimer.unref?.();
  }

  private async openFreshSession(
    model: string,
    designSystem: DesignSystemId,
  ): Promise<PooledOarSession> {
    const oar = await this.loadOar();
    const install = await this.getInstallation();
    const systemPrompt = buildSystemPrompt(designSystem);
    const isolatedCwd = mkdtempSync(join(tmpdir(), "sprout-oar-"));

    const shouldTryEffort = (): string | undefined => {
      if (!this.effort || this.effortUnsupportedModels.has(model)) return undefined;
      if (this.runtimeName === "antigravity") {
        return this.effort;
      }
      const supportedEfforts = this.effortLevelsByModel.get(model);
      return !this.discovered || supportedEfforts?.includes(this.effort) ? this.effort : undefined;
    };

    const launchWithEffort = async (effort: string | undefined) =>
      this.runtimeName === "claude"
        ? oar.claudeRuntime.session(install, {
            model,
            cwd: isolatedCwd,
            userConfiguration: "exclude",
            systemPrompt,
            launchArgs: [...OAR_CLAUDE_LOCKED_LAUNCH_ARGS],
            ...(effort ? { effort } : {}),
          })
        : oar.antigravityRuntime.session(install, {
            model,
            cwd: isolatedCwd,
            appendSystemPrompt: `${systemPrompt}\n\n${OAR_NO_TOOLS_GUARD_TEXT}`,
            launchArgs: [...OAR_ANTIGRAVITY_SANDBOX_LAUNCH_ARGS],
            ...(effort ? { effort } : {}),
          });

    const requestedEffort = shouldTryEffort();
    let session: import("@botiverse/oar").Session;
    try {
      session = await launchWithEffort(requestedEffort);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (requestedEffort && /effort|thought_level|Thinking level|UnsupportedOption/i.test(msg)) {
        this.effortUnsupportedModels.add(model);
        try {
          session = await launchWithEffort(undefined);
        } catch (retryErr) {
          rmSync(isolatedCwd, { recursive: true, force: true });
          throw retryErr;
        }
      } else {
        rmSync(isolatedCwd, { recursive: true, force: true });
        throw err;
      }
    }

    return {
      key: this.sessionKey(model, designSystem),
      model,
      designSystem,
      cwd: isolatedCwd,
      session,
      reportedModel: session.model()?.value ?? model,
      lastSnapshotDigest: "",
      idleTimer: null,
      lastUsedAt: Date.now(),
      inUse: false,
    };
  }

  /**
   * Pre-warms one standby OAR session in the background so the next new chat gets 0ms spawn overhead.
   */
  warmup(
    designSystem: DesignSystemId = DESIGN_SYSTEM_ID.PIKA,
    model: string = this.activeDefaultModel,
  ): void {
    if (this.closed || !model || model === PROVIDER_ID.SCRIPTED) return;
    const key = this.sessionKey(model, designSystem);
    if (this.warmStandby?.key === key || this.warmingKey === key) return;
    this.warmingKey = key;
    void this.openFreshSession(model, designSystem)
      .then((fresh) => {
        if (this.warmingKey === key) this.warmingKey = null;
        if (this.closed) {
          void this.disposePooled(fresh);
          return;
        }
        const previous = this.warmStandby;
        this.warmStandby = fresh;
        this.armIdleTimer(fresh, () => {
          if (this.warmStandby === fresh) this.warmStandby = null;
        });
        if (previous && !previous.inUse) {
          void this.disposePooled(previous);
        }
      })
      .catch(() => {
        if (this.warmingKey === key) this.warmingKey = null;
      });
  }

  releaseChat(chatId: string): void {
    const existing = this.chatSessions.get(chatId);
    if (!existing) return;
    this.chatSessions.delete(chatId);
    if (!existing.inUse) {
      void this.disposePooled(existing);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const tasks: Promise<void>[] = [];
    if (this.warmStandby) {
      const s = this.warmStandby;
      this.warmStandby = null;
      tasks.push(this.disposePooled(s));
    }
    for (const s of this.chatSessions.values()) {
      tasks.push(this.disposePooled(s));
    }
    this.chatSessions.clear();
    await Promise.allSettled(tasks);
  }

  private buildFallbackModels(): ModelOption[] {
    const out: ModelOption[] = [
      {
        id: this.activeDefaultModel,
        label: this.activeDefaultModel,
        provider: this.name,
        model: this.activeDefaultModel,
      },
    ];
    if (this.includeScriptedFallback) {
      out.push({
        id: PROVIDER_ID.SCRIPTED,
        label: "Scripted (mock)",
        provider: PROVIDER_ID.SCRIPTED,
        model: null,
        mock: true,
      });
    }
    return out;
  }

  async discoverModels(): Promise<readonly ModelOption[]> {
    const oar = await this.loadOar();
    const runtime =
      this.runtimeName === "antigravity" ? oar.antigravityRuntime : oar.claudeRuntime;
    const install = await this.getInstallation();
    const listed = await runtime.listModels(install);
    if (listed.kind !== "ok" || !Array.isArray(listed.models) || listed.models.length === 0) {
      this.models = this.buildFallbackModels();
      return this.models;
    }

    const byResolved = new Map<string, { option: ModelOption; effortLevels?: readonly string[] }>();
    let resolvedDefault: string | null = null;
    for (const entry of listed.models as readonly {
      id: string;
      resolvedId?: string;
      displayName?: string;
      effortLevels?: readonly string[];
    }[]) {
      const canonical = entry.resolvedId ?? entry.id;
      if (entry.id === this.activeDefaultModel || canonical === this.activeDefaultModel) {
        resolvedDefault = canonical;
      }
      if (entry.id === "default" && byResolved.has(canonical)) continue;
      const existing = byResolved.get(canonical);
      const label =
        entry.displayName && entry.displayName !== "Default (recommended)"
          ? `${entry.displayName} (${canonical})`
          : canonical;
      if (!existing || entry.id !== "default") {
        byResolved.set(canonical, {
          option: { id: canonical, label, provider: this.name, model: canonical },
          effortLevels: entry.effortLevels,
        });
      }
    }

    if (resolvedDefault) {
      this.activeDefaultModel = resolvedDefault;
    } else if (!byResolved.has(this.activeDefaultModel)) {
      const first = byResolved.keys().next().value;
      if (first) this.activeDefaultModel = first;
    }

    this.effortLevelsByModel.clear();
    const options: ModelOption[] = [];
    const defaultEntry = byResolved.get(this.activeDefaultModel);
    if (defaultEntry) {
      options.push(defaultEntry.option);
      if (defaultEntry.effortLevels) {
        this.effortLevelsByModel.set(defaultEntry.option.id, defaultEntry.effortLevels);
      }
    }
    for (const [id, item] of byResolved.entries()) {
      if (id === this.activeDefaultModel) continue;
      options.push(item.option);
      if (item.effortLevels) this.effortLevelsByModel.set(id, item.effortLevels);
    }
    if (this.includeScriptedFallback) {
      options.push({
        id: PROVIDER_ID.SCRIPTED,
        label: "Scripted (mock)",
        provider: PROVIDER_ID.SCRIPTED,
        model: null,
        mock: true,
      });
    }
    this.models = options;
    this.discovered = true;
    return this.models;
  }

  listModels(): readonly ModelOption[] {
    return this.models;
  }

  resolveModel(
    requestedId?: string | null,
  ): { provider: string; model: string | null; id: string } | null {
    if (!requestedId) {
      return { id: this.activeDefaultModel, provider: this.name, model: this.activeDefaultModel };
    }
    const found = this.models.find(
      (m) => m.id === requestedId || (m.model !== null && m.model === requestedId),
    );
    if (!found) return null;
    return { id: found.id, provider: found.provider, model: found.model };
  }

  private evictExcessChatSessions(): void {
    if (this.chatSessions.size <= OAR_MAX_POOLED_CHAT_SESSIONS) return;
    const idleEntries = [...this.chatSessions.entries()]
      .filter(([, s]) => !s.inUse)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    while (this.chatSessions.size > OAR_MAX_POOLED_CHAT_SESSIONS && idleEntries.length > 0) {
      const [id, s] = idleEntries.shift()!;
      this.chatSessions.delete(id);
      void this.disposePooled(s);
    }
  }

  async runTurn(ctx: TurnContext): Promise<void> {
    const resolved = this.resolveModel(ctx.requestedModel);
    if (!resolved) {
      throw new Error(`Unsupported model "${ctx.requestedModel ?? ""}"`);
    }
    if (resolved.provider === PROVIDER_ID.SCRIPTED) {
      ctx.onModelResolved?.({ provider: PROVIDER_ID.SCRIPTED, model: null });
      return this.scriptedFallback.runTurn(ctx);
    }

    const effectiveModel = resolved.model ?? this.activeDefaultModel;
    const oar = await this.loadOar();
    const expectedKey = this.sessionKey(effectiveModel, ctx.designSystem);
    const chatId = ctx.chatId;

    let pooled: PooledOarSession | null = null;
    let isContinuation = false;

    if (chatId) {
      const existing = this.chatSessions.get(chatId);
      if (existing) {
        if (!existing.inUse && existing.key === expectedKey) {
          pooled = existing;
          isContinuation = true;
          if (pooled.idleTimer !== null) {
            clearTimeout(pooled.idleTimer);
            pooled.idleTimer = null;
          }
        } else {
          this.chatSessions.delete(chatId);
          if (!existing.inUse) void this.disposePooled(existing);
        }
      }
    }

    if (
      !pooled &&
      this.warmStandby &&
      !this.warmStandby.inUse &&
      this.warmStandby.key === expectedKey
    ) {
      pooled = this.warmStandby;
      this.warmStandby = null;
      if (pooled.idleTimer !== null) {
        clearTimeout(pooled.idleTimer);
        pooled.idleTimer = null;
      }
      this.warmup(ctx.designSystem, effectiveModel);
    }

    if (!pooled) {
      pooled = await this.openFreshSession(effectiveModel, ctx.designSystem);
    }

    pooled.inUse = true;
    pooled.lastUsedAt = Date.now();
    if (chatId) {
      this.chatSessions.set(chatId, pooled);
    }

    const recent = ctx.messages.slice(-8);
    const snapshotDigest = JSON.stringify(ctx.cardSnapshots);
    let promptText: string;
    if (isContinuation) {
      const parts: string[] = [];
      if (ctx.wake) {
        parts.push(ctx.wake.inboundText);
      } else {
        if (
          snapshotDigest !== pooled.lastSnapshotDigest &&
          Object.keys(ctx.cardSnapshots).length > 0
        ) {
          const lastAssistant = [...recent].reverse().find((m) => m.role === "assistant");
          if (lastAssistant?.content) {
            parts.push(`[Current interactive card state]\n${lastAssistant.content}`);
          }
        }
        const latestUser = recent.at(-1);
        parts.push(latestUser ? latestUser.content : "");
      }
      promptText = parts.filter(Boolean).join("\n\n");
    } else {
      const historyLines = recent.map((m) => `${m.role}: ${m.content}`);
      if (ctx.wake) historyLines.push(ctx.wake.inboundText);
      promptText =
        recent.length === 1 && recent[0]!.role === "user" && !ctx.wake
          ? recent[0]!.content
          : ["--- Conversation ---", ...historyLines].join("\n");
    }

    const initialReported = pooled.session.model()?.value ?? pooled.reportedModel ?? effectiveModel;
    pooled.reportedModel = initialReported;
    ctx.onModelResolved?.({ provider: this.name, model: initialReported });

    const turnAbort = new AbortController();
    const onParentAbort = () => turnAbort.abort();
    ctx.signal.addEventListener("abort", onParentAbort, { once: true });
    let blockedToolAttempt = false;
    let healthy = false;

    const unsub = pooled.session.events((ev) => {
      const isRoot = !("agentPath" in ev) || ev.agentPath.length === 0;
      if (!isRoot) return;
      if (ev.kind === "text_delta") {
        ctx.onChunk(ev.text);
      } else if (ev.kind === "reasoning") {
        const content = (ev as { content?: { kind?: string; text?: string } }).content;
        if (content?.kind === "text" && content.text) {
          ctx.onReasoning?.(content.text);
        }
      } else if (ev.kind === "tool_call_started") {
        blockedToolAttempt = true;
        turnAbort.abort();
      }
    });

    try {
      await oar.promptAndWait(pooled.session, promptText, { signal: turnAbort.signal });
      const finalReported = pooled.session.model()?.value;
      if (finalReported && finalReported !== initialReported) {
        pooled.reportedModel = finalReported;
        ctx.onModelResolved?.({ provider: this.name, model: finalReported });
      }
      pooled.lastSnapshotDigest = snapshotDigest;
      healthy = !turnAbort.signal.aborted && !blockedToolAttempt;
    } catch (err) {
      if (blockedToolAttempt) {
        throw new Error("Blocked tool execution attempt in text-only playground session");
      }
      throw err;
    } finally {
      ctx.signal.removeEventListener("abort", onParentAbort);
      unsub();
      pooled.inUse = false;
      pooled.lastUsedAt = Date.now();
      if (healthy && chatId && this.chatSessions.get(chatId) === pooled && !this.closed) {
        const keep = pooled;
        this.armIdleTimer(keep, () => {
          if (this.chatSessions.get(chatId) === keep) this.chatSessions.delete(chatId);
        });
        this.evictExcessChatSessions();
      } else {
        if (chatId && this.chatSessions.get(chatId) === pooled) {
          this.chatSessions.delete(chatId);
        }
        void this.disposePooled(pooled);
      }
    }
  }
}
