/**
 * SproutSurface: legacy V1 controller retained temporarily while `@sprout/react`,
 * `@sprout/catalog-raft-ui`, and `evals/ax` migrate to Tier 1 V2 (`SproutRuntime`).
 *
 * Uses the new TypeScript-compiled Guest Runtime (in `mode: "v1"`) and routes strict
 * compilation through `compileSprout` so `DECLARATION_AFTER_HEADER` and
 * `SHARED_SCHEMA_ERROR` diagnostics are surfaced immediately in previews.
 *
 * @deprecated Migrate callers to `SproutRuntime` (Tier 1 V2); legacy HTML/CSS sanitizer
 * and V1 `SproutSurface` will be removed after Phase 1C/1D.
 */
import { StreamCompiler, compileSprout, sourcePositionOf } from "@sprout/compiler";
import { SandboxError, createSandbox } from "./sandbox";
import type { RawLegacyGuestFrame, Sandbox, ScheduleInfo } from "./sandbox";
import { sanitizeFrame } from "./sanitize";
import type { ResourcePolicy } from "./resources";
import type {
  ChatSendPayload,
  Diagnostic,
  HostCallbacks,
  JsonValue,
  ResolveResource,
  SurfaceFrame,
} from "./types";
import { isSafeHttpUrl } from "./types";

export interface SurfaceOptions {
  /** Unique per-surface prefix for CSS/ID scoping (default auto-generated). */
  scopeId?: string;
  /** Allowed host React component names (PascalCase). */
  components?: readonly string[];
  /** Optional host class allowlist. */
  publicClasses?: Readonly<Record<string, string>>;
  /** Optional resource resolver & policy for remote images/media. */
  resolveResource?: ResolveResource;
  resourcePolicy?: ResourcePolicy;
  /** Host action & state callbacks. */
  callbacks?: HostCallbacks;
  /** Initial opt-in read-only chat context string (default null = disabled). */
  chatContext?: string | null;
  /** Initial shared state object managed by host. */
  sharedState?: Record<string, JsonValue>;
  /** Initial reduced-motion preference. */
  reducedMotion?: boolean;
  /** Use isolated QuickJS runtime for this surface (default false = shared runtime, separate context). */
  isolated?: boolean;
  /** CPU budget per call in ms (default 50). */
  budgetMs?: number;
  /** Custom clock for deterministic timer testing. */
  now?: () => number;
  /** Max `host.chat.send` calls per minute (default 6). */
  maxSendsPerMinute?: number;
}

export interface SurfaceUpdateResult {
  frame: SurfaceFrame | null;
  error?: { code: Diagnostic["code"]; message: string; line?: number; column?: number };
  diagnostics: Diagnostic[];
}

let nextScopeNum = 1;

export class SproutSurface {
  readonly scopeId: string;
  readonly scopeClass: string;

  private readonly compiler: StreamCompiler;
  private readonly sandbox: Sandbox;
  private readonly componentList: readonly string[];
  private readonly options: SurfaceOptions;
  private readonly sendTimestamps: number[] = [];
  private readonly now: () => number;
  private readonly maxSendsPerMinute: number;

  private streaming = false;
  private sentInDispatch = false;
  private compileDiagnostics: Diagnostic[] = [];
  private pendingDiagnostics: Diagnostic[] = [];
  private lastFrame: SurfaceFrame | null = null;
  private disposed = false;

  constructor(options: SurfaceOptions = {}) {
    this.options = options;
    this.scopeId = options.scopeId ?? `sp${nextScopeNum++}_`;
    this.scopeClass = `${this.scopeId}root`;
    this.componentList = options.components ?? [];
    this.now = options.now ?? (() => performance.now());
    this.maxSendsPerMinute = options.maxSendsPerMinute ?? 6;
    this.compiler = new StreamCompiler();

    const cb = options.callbacks ?? {};
    this.sandbox = createSandbox(
      {
        onLog: (level, msg) => cb.onLog?.(level, msg),
        onDraft: (text) => {
          if (this.streaming) {
            this.pushDiag("ORIGIN_DENIED", "host.chat.draft is disabled while streaming");
            return;
          }
          cb.onDraft?.(text);
        },
        onSend: (payload: ChatSendPayload) => {
          if (this.streaming) {
            this.pushDiag("ORIGIN_DENIED", "host.chat.send is disabled while streaming");
            return;
          }
          if (this.sentInDispatch) {
            this.pushDiag("RATE_LIMITED", "At most one host.chat.send per user event");
            return;
          }
          const t = this.now();
          while (this.sendTimestamps.length > 0 && t - this.sendTimestamps[0]! >= 60_000) {
            this.sendTimestamps.shift();
          }
          if (this.sendTimestamps.length >= this.maxSendsPerMinute) {
            this.pushDiag("RATE_LIMITED", `host.chat.send rate limit (${this.maxSendsPerMinute}/min) exceeded`);
            return;
          }
          this.sentInDispatch = true;
          this.sendTimestamps.push(t);
          cb.onSend?.(payload);
        },
        onOpenLink: (url) => {
          if (this.streaming) {
            this.pushDiag("ORIGIN_DENIED", "host.openLink is disabled while streaming");
            return;
          }
          if (!isSafeHttpUrl(url)) {
            this.pushDiag("RESOURCE_BLOCKED", "host.openLink requires a valid http(s) URL");
            return;
          }
          cb.onOpenLink?.(url);
        },
        onSharedWrite: (state) => {
          if (this.streaming) {
            this.pushDiag("ORIGIN_DENIED", "Shared state writes are disabled while streaming");
            return;
          }
          cb.onSharedStateChange?.(state);
        },
        onDenied: (what, origin, detail) => {
          this.pushDiag("ORIGIN_DENIED", `${what} (${detail || "action"}) denied outside user event (origin: ${origin})`);
        },
      },
      {
        mode: "v1",
        now: this.now,
        isolated: options.isolated,
        budgetMs: options.budgetMs,
      },
    );

    if (this.componentList.length > 0) this.sandbox.defineComponents(this.componentList);
    if (options.chatContext !== undefined && options.chatContext !== null) {
      this.sandbox.setChatContext(options.chatContext);
    }
    if (options.reducedMotion) this.sandbox.setReducedMotion(true);
    if (options.sharedState) this.sandbox.setSharedState(options.sharedState);
  }

  private pushDiag(code: Diagnostic["code"], message: string): void {
    if (this.pendingDiagnostics.length < 32) this.pendingDiagnostics.push({ code, message });
  }

  private flushPendingDiagnostics(): Diagnostic[] {
    const out = this.pendingDiagnostics;
    this.pendingDiagnostics = [];
    return out;
  }

  private finalizeFrame(raw: RawLegacyGuestFrame): SurfaceFrame {
    const extra = [...this.compileDiagnostics, ...this.flushPendingDiagnostics()];
    const frame = sanitizeFrame(raw, {
      components: this.componentList,
      scopeId: this.scopeId,
      publicClasses: this.options.publicClasses,
      resolveResource: this.options.resolveResource,
      resourcePolicy: this.options.resourcePolicy,
    });
    if (extra.length > 0) {
      frame.diagnostics = [...extra, ...(frame.diagnostics ?? [])];
    }
    this.lastFrame = frame;
    return frame;
  }

  /**
   * Compile and execute JSX source.
   * When `streaming` is true, uses tolerant incremental streaming compilation (`StreamCompiler`).
   * When `streaming` is false (default), compiles strictly via `compileSprout` and surfaces
   * static header diagnostics (`DECLARATION_AFTER_HEADER`, `SHARED_SCHEMA_ERROR`).
   */
  updateSource(source: string, opts: { streaming?: boolean } = {}): SurfaceUpdateResult {
    if (this.disposed) return { frame: null, diagnostics: [] };
    this.pendingDiagnostics = [];

    if (opts.streaming === true) {
      this.streaming = true;
      this.compileDiagnostics = [];
      const compiled = this.compiler.update(source);
      if (!compiled.hasDefault) return { frame: this.lastFrame, diagnostics: this.flushPendingDiagnostics() };
      try {
        this.sandbox.load(compiled.code, true);
        const frame = this.finalizeFrame(this.sandbox.render() as RawLegacyGuestFrame);
        return { frame, diagnostics: frame.diagnostics ?? [] };
      } catch (err) {
        const diag = this.errorFrom(err);
        return { frame: this.lastFrame, error: diag, diagnostics: [...this.flushPendingDiagnostics(), { code: diag.code, message: diag.message }] };
      }
    }

    // Strict complete build via `compileSprout` so header diagnostics reach authors in preview.
    // Do NOT clear `this.streaming` until strict compile + load + render succeed.
    const compiled = compileSprout(source);
    if (!compiled.ok || compiled.code === null) {
      const errInfo = compiled.error ?? { code: "COMPILE_ERROR" as const, message: "Compile failed" };
      return {
        frame: this.lastFrame,
        error: errInfo,
        diagnostics: [{ code: errInfo.code, message: errInfo.message }],
      };
    }

    this.compileDiagnostics = compiled.diagnostics.map((d) => ({
      code: d.code === "DECLARATION_AFTER_HEADER" ? "DECLARATION_AFTER_HEADER" : "SHARED_SCHEMA_ERROR",
      message: d.message,
    }));

    try {
      this.sandbox.load(compiled.code, false);
      const frame = this.finalizeFrame(this.sandbox.render() as RawLegacyGuestFrame);
      this.streaming = false;
      return { frame, diagnostics: frame.diagnostics ?? [] };
    } catch (err) {
      const error = this.errorFrom(err, source);
      return {
        frame: this.lastFrame,
        error,
        diagnostics: [
          ...this.compileDiagnostics,
          ...this.flushPendingDiagnostics(),
          { code: error.code, message: error.message },
        ],
      };
    }
  }

  dispatch(handlerId: number, args: readonly unknown[] = []): SurfaceUpdateResult {
    if (this.disposed) return { frame: null, diagnostics: [] };
    this.sentInDispatch = false;
    this.pendingDiagnostics = [];
    try {
      const raw = this.sandbox.dispatch(handlerId, args);
      if (!raw) return { frame: null, diagnostics: this.flushPendingDiagnostics() };
      const frame = this.finalizeFrame(raw as RawLegacyGuestFrame);
      return { frame, diagnostics: frame.diagnostics ?? [] };
    } catch (err) {
      const error = this.errorFrom(err);
      return { frame: this.lastFrame, error, diagnostics: [...this.flushPendingDiagnostics(), { code: error.code, message: error.message }] };
    } finally {
      this.sentInDispatch = false;
    }
  }

  setSharedState(state: Record<string, JsonValue>): SurfaceFrame | null {
    if (this.disposed) return null;
    try {
      const raw = this.sandbox.setSharedState(state);
      return raw ? this.finalizeFrame(raw as RawLegacyGuestFrame) : null;
    } catch {
      return null;
    }
  }

  setChatContext(text: string | null): SurfaceFrame | null {
    if (this.disposed) return null;
    try {
      const raw = this.sandbox.setChatContext(text);
      return raw ? this.finalizeFrame(raw as RawLegacyGuestFrame) : null;
    } catch {
      return null;
    }
  }

  setReducedMotion(reduce: boolean): SurfaceFrame | null {
    if (this.disposed) return null;
    try {
      const raw = this.sandbox.setReducedMotion(reduce);
      return raw ? this.finalizeFrame(raw as RawLegacyGuestFrame) : null;
    } catch {
      return null;
    }
  }

  tick(nowMs: number): { frame: SurfaceFrame | null; nextAt: number | null; raf: boolean } {
    if (this.disposed) return { frame: null, nextAt: null, raf: false };
    try {
      const out = this.sandbox.tick(nowMs);
      const frame = out.frame ? this.finalizeFrame(out.frame as RawLegacyGuestFrame) : null;
      return { frame, nextAt: out.nextAt, raf: out.raf };
    } catch {
      return { frame: null, nextAt: null, raf: false };
    }
  }

  schedule(): ScheduleInfo {
    if (this.disposed) return { raf: false, nextAt: null, count: 0 };
    try {
      return this.sandbox.schedule();
    } catch {
      return { raf: false, nextAt: null, count: 0 };
    }
  }

  get frame(): SurfaceFrame | null {
    return this.lastFrame;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sandbox.dispose();
  }

  private errorFrom(err: unknown, strictSource?: string): { code: Diagnostic["code"]; message: string; line?: number; column?: number } {
    if (err instanceof SandboxError) {
      const code: Diagnostic["code"] = err.interrupted ? "INTERRUPTED" : "RUNTIME_ERROR";
      if (strictSource && err.at) {
        const mapped = sourcePositionOf(strictSource, err.at.line, err.at.column);
        if (mapped) return { code, message: err.message, line: mapped.line, column: mapped.column };
      }
      return { code, message: err.message };
    }
    return { code: "RUNTIME_ERROR", message: err instanceof Error ? err.message : String(err) };
  }
}
