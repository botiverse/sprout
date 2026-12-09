import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as oar from "@botiverse/oar";
import { NEUTRAL_FENCE_NOTE } from "../stats";
import type { AblationVariant, HostKind, ModelRunner, ModelTurnResult } from "../types";

/**
 * Neutral runtime-tool lockdown instruction shared identically across every variant (including V0).
 * Deliberately scopes strictly to local host/coding tools so it never leaks B1 guidance
 * or contradicts Suite D's text-level `CALL_TOOL:` protocol.
 */
export const LOCKDOWN_RULES =
  "Do not invoke any local runtime filesystem, shell, web, or coding tools.";

export const HARNESS_WRAPPER_CHARS = NEUTRAL_FENCE_NOTE.length + LOCKDOWN_RULES.length + 3;

export const OPENED_SPROUT_COMPONENT_RE =
  /```(?:sprout|genui)\s*\n[\s\S]*?(?:export\s+default|function\s+[A-Z]\w*|const\s+[A-Z]\w*\s*=|<[A-Za-z])/i;

export interface RawRunRecord {
  suite: "A" | "B" | "C-Seed" | "C-Real" | "D";
  modelId: string;
  variant: AblationVariant;
  caseId: string;
  rep: number;
  passed: boolean;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  detail: Record<string, unknown>;
}

const QUOTA_BANNER_RE =
  /(?:individual quota reached|quota exceeded|rate limit exceeded|usage limit reached|please upgrade your subscription)/i;

const TRANSIENT_STARTUP_ERR_RE = /ACP request session\/new timed out/i;

/** Detects runtime quota/rate-limit banners emitted via text_delta instead of an ACP error event. */
export function detectQuotaBanner(text: string, inputTokens?: number): string | null {
  if ((inputTokens === undefined || inputTokens === 0) && QUOTA_BANNER_RE.test(text)) {
    return `quota_reached: ${text.trim().slice(0, 120)}`;
  }
  return null;
}

export function hostPrelude(host: HostKind): string {
  return host === "group"
    ? "Host context: You are replying inside a shared team channel with multiple participants."
    : "Host context: You are replying inside a 1:1 personal assistant chat.";
}

export async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const lanes = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await worker(items[idx]!, idx);
      }
    }),
  );
  return results;
}

/** Real multi-model runner backed by `@botiverse/oar` (Antigravity or Codex runtimes). */
export class OarModelRunner implements ModelRunner {
  readonly id: string;
  private sandboxDir: string | null = null;

  constructor(
    readonly runtime: "antigravity" | "codex",
    readonly model: string,
    private readonly effort?: string,
  ) {
    this.id = `${runtime}:${model}${effort ? `@${effort}` : ""}`;
  }

  private getSandboxDir(): string {
    if (!this.sandboxDir) {
      this.sandboxDir = mkdtempSync(join(tmpdir(), "sprout-ax-eval-"));
    }
    return this.sandboxDir;
  }

  private async runOnce(opts: {
    systemPrompt: string;
    userPrompt: string;
    timeoutMs?: number;
    stopWhen?: (accumulatedText: string) => boolean;
  }): Promise<ModelTurnResult> {
    const start = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 90_000);
    const cwd = this.getSandboxDir();
    let stoppedEarly = false;

    try {
      const rt = this.runtime === "codex" ? oar.codexRuntime : oar.antigravityRuntime;
      const install = await rt.installation();
      if (install.kind !== "available") {
        throw new Error(`OAR runtime ${this.runtime} unavailable`);
      }
      const session = await rt.session(install, {
        cwd,
        model: this.model,
        ...(this.effort ? { effort: this.effort } : {}),
        appendSystemPrompt: `${opts.systemPrompt}\n${LOCKDOWN_RULES}`,
        ...(this.runtime === "antigravity"
          ? { launchArgs: ["--sandbox", "--include-default-customizations=false"] }
          : {}),
      });

      let text = "";
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      const unsub = session.events((ev) => {
        if (ev.kind === "text_delta" && ev.agentPath.length === 0) {
          text += ev.text;
          if (!stoppedEarly && opts.stopWhen?.(text)) {
            stoppedEarly = true;
            ac.abort();
          }
        } else if (ev.kind === "usage" && ev.agentPath.length === 0) {
          if (ev.usage.tokens) {
            inputTokens = ev.usage.tokens.input;
            outputTokens = ev.usage.tokens.output;
          } else if (ev.usage.context) {
            inputTokens = ev.usage.context.tokens ?? undefined;
          }
        }
      });

      try {
        await oar.promptAndWait(session, opts.userPrompt, { signal: ac.signal });
      } catch (innerErr) {
        if (!stoppedEarly) throw innerErr;
      } finally {
        unsub();
        await session.dispose().catch(() => {});
      }

      const quotaErr = !stoppedEarly ? detectQuotaBanner(text, inputTokens) : null;
      if (quotaErr) {
        console.error(`[OarModelRunner:${this.id}] ${quotaErr}`);
        return {
          text: "",
          latencyMs: Date.now() - start,
          error: quotaErr,
        };
      }

      return {
        text,
        latencyMs: Date.now() - start,
        inputTokens,
        outputTokens,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[OarModelRunner:${this.id}] turn error: ${msg}`);
      return {
        text: "",
        latencyMs: Date.now() - start,
        error: msg,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async run(opts: {
    systemPrompt: string;
    userPrompt: string;
    timeoutMs?: number;
    stopWhen?: (accumulatedText: string) => boolean;
  }): Promise<ModelTurnResult> {
    const first = await this.runOnce(opts);
    if (first.error && TRANSIENT_STARTUP_ERR_RE.test(first.error)) {
      await new Promise((r) => setTimeout(r, 2000));
      return this.runOnce(opts);
    }
    return first;
  }

  dispose(): void {
    if (this.sandboxDir) {
      rmSync(this.sandboxDir, { recursive: true, force: true });
      this.sandboxDir = null;
    }
  }
}
