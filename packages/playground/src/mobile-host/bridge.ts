/**
 * Native JSB Bridge for Sprout Mobile Card Host (Android WebViewCompat & iOS WKWebView).
 *
 * Security invariants:
 * - Zero legacy `@JavascriptInterface`; exclusively uses `window.__sproutBridge.postMessage`
 *   (Android `WebViewCompat.addWebMessageListener`) and `window.webkit.messageHandlers.__sproutBridge`
 *   (iOS `WKScriptMessageHandlerWithReply`).
 * - Replies from native arrive via `window.__sproutBridge.onmessage` (Android `JavaScriptReplyProxy`)
 *   or `window.__sproutHostReceive(msg)` (iOS).
 * - External module fetches are proxied via native Ktor (`fetchModule`) so the WebView itself
 *   remains strictly zero-egress (`connect-src 'self'`, `shouldInterceptRequest` default-deny 403).
 */
import type { ThemeMode, ThemeName } from "@pika-lab/react";
import type { ActorIdentity, AnonymityMode, SharedOpRequest, SharedSnapshot } from "@sprout-build/protocol";
import type { DesignSystemId } from "../shared/hostConfig";
import type { SubmitOpResponse } from "../web/chat/usePlaygroundClient";

export interface RectBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface RenderCardCommand {
  readonly type: "render";
  readonly mountEpoch: number;
  readonly cardId: string;
  readonly surfaceId: string;
  readonly source: string;
  readonly designSystem: DesignSystemId;
  readonly themeName: ThemeName;
  readonly themeMode: ThemeMode;
  readonly streaming?: boolean;
  readonly readOnly?: boolean;
  readonly actor: ActorIdentity;
  readonly anonymityMode?: AnonymityMode;
  readonly snapshot?: SharedSnapshot | null;
}

export interface UpdateThemeCommand {
  readonly type: "theme";
  readonly themeName: ThemeName;
  readonly themeMode: ThemeMode;
}

export interface UpdateSnapshotCommand {
  readonly type: "snapshot";
  readonly mountEpoch: number;
  readonly cardId: string;
  readonly snapshot: SharedSnapshot;
}

export interface OpResultCommand {
  readonly type: "opResult";
  readonly requestId: string;
  readonly response: SubmitOpResponse;
}

export interface ModuleFetchResultCommand {
  readonly type: "moduleFetchResult";
  readonly requestId: string;
  readonly ok: boolean;
  readonly status: number;
  readonly contentType?: string;
  readonly body?: string;
  readonly finalUrl?: string;
  readonly error?: string;
}

export interface SecretResultCommand {
  readonly type: "secretResult";
  readonly requestId: string;
  readonly fieldName: string;
  readonly submitted: boolean;
  readonly keyHint?: string;
}

export type HostCommand =
  | RenderCardCommand
  | UpdateThemeCommand
  | UpdateSnapshotCommand
  | OpResultCommand
  | ModuleFetchResultCommand
  | SecretResultCommand;

export type BridgeOutgoingMessage =
  | { readonly type: "ready"; readonly version: string }
  | {
      readonly type: "resize";
      readonly mountEpoch: number;
      readonly heightCssPx: number;
      readonly scrollableRects: readonly RectBox[];
      readonly touchCaptureRects: readonly RectBox[];
    }
  | {
      readonly type: "sharedOp";
      readonly mountEpoch: number;
      readonly requestId: string;
      readonly cardId: string;
      readonly surfaceId: string;
      readonly op: SharedOpRequest;
      readonly localReduced?: SubmitOpResponse;
    }
  | {
      readonly type: "fetchModule";
      readonly mountEpoch: number;
      readonly requestId: string;
      readonly url: string;
    }
  | {
      readonly type: "secretInput";
      readonly mountEpoch: number;
      readonly requestId: string;
      readonly fieldName: string;
      readonly label?: string;
      readonly placeholder?: string;
    }
  | {
      readonly type: "hostAction";
      readonly mountEpoch: number;
      readonly action: string;
      readonly params: Record<string, unknown>;
    }
  | {
      readonly type: "openUrl";
      readonly mountEpoch: number;
      readonly url: string;
    }
  | {
      readonly type: "draftReply";
      readonly mountEpoch: number;
      readonly text: string;
    }
  | {
      readonly type: "diagnostics";
      readonly mountEpoch: number;
      readonly cardId: string;
      readonly status: "rendering" | "ready" | "error";
      readonly nodeCount: number;
      readonly revision: number;
      readonly renderMs: number;
      readonly errors: readonly string[];
    };

interface AndroidBridgeObject {
  postMessage(data: string): void;
  onmessage?: ((ev: { data: string }) => void) | null;
}

interface GlobalBridgeEnv {
  __sproutBridge?: AndroidBridgeObject;
  __sproutHostReceive?: (payload: string | HostCommand) => void;
  webkit?: {
    messageHandlers?: {
      __sproutBridge?: { postMessage(msg: unknown): void };
    };
  };
}

let reqCounter = 0;
function nextRequestId(prefix: string): string {
  reqCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${reqCounter}`;
}

export class MobileHostBridge {
  private readonly listeners = new Set<(cmd: HostCommand) => void>();
  private readonly pendingOps = new Map<
    string,
    { resolve: (res: SubmitOpResponse) => void; reject: (err: Error) => void; timer: number }
  >();
  private readonly pendingModules = new Map<
    string,
    { resolve: (res: Response) => void; reject: (err: Error) => void; timer: number }
  >();
  private readonly pendingSecrets = new Map<
    string,
    { resolve: (res: SecretResultCommand) => void; timer: number }
  >();
  private bound = false;

  bind(): void {
    if (this.bound) return;
    this.bound = true;
    const g = globalThis as unknown as GlobalBridgeEnv;

    const handleIncoming = (raw: string | HostCommand) => {
      let cmd: HostCommand;
      if (typeof raw === "string") {
        try {
          cmd = JSON.parse(raw) as HostCommand;
        } catch {
          return;
        }
      } else {
        cmd = raw;
      }
      if (!cmd || typeof cmd !== "object") return;

      if (cmd.type === "opResult") {
        const pending = this.pendingOps.get(cmd.requestId);
        if (pending) {
          window.clearTimeout(pending.timer);
          this.pendingOps.delete(cmd.requestId);
          pending.resolve(cmd.response);
        }
        return;
      }

      if (cmd.type === "moduleFetchResult") {
        const pending = this.pendingModules.get(cmd.requestId);
        if (pending) {
          window.clearTimeout(pending.timer);
          this.pendingModules.delete(cmd.requestId);
          if (!cmd.ok) {
            pending.reject(new Error(cmd.error ?? `Native module fetch failed (${cmd.status})`));
            return;
          }
          const headers = new Headers();
          if (cmd.contentType) {
            headers.set("content-type", cmd.contentType);
          }
          const resp = new Response(cmd.body ?? "", {
            status: cmd.status || 200,
            headers,
          });
          if (cmd.finalUrl) {
            Object.defineProperty(resp, "url", { value: cmd.finalUrl, configurable: true });
          }
          pending.resolve(resp);
        }
        return;
      }

      if (cmd.type === "secretResult") {
        const pending = this.pendingSecrets.get(cmd.requestId);
        if (pending) {
          window.clearTimeout(pending.timer);
          this.pendingSecrets.delete(cmd.requestId);
          pending.resolve(cmd);
        }
        return;
      }

      for (const fn of this.listeners) {
        fn(cmd);
      }
    };

    g.__sproutHostReceive = handleIncoming;
    if (g.__sproutBridge) {
      g.__sproutBridge.onmessage = (ev) => {
        if (ev && typeof ev.data === "string") {
          handleIncoming(ev.data);
        }
      };
    }
  }

  onCommand(fn: (cmd: HostCommand) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  send(msg: BridgeOutgoingMessage): void {
    const g = globalThis as unknown as GlobalBridgeEnv;
    const serialized = JSON.stringify(msg);
    if (g.__sproutBridge && typeof g.__sproutBridge.postMessage === "function") {
      g.__sproutBridge.postMessage(serialized);
      return;
    }
    if (g.webkit?.messageHandlers?.__sproutBridge) {
      g.webkit.messageHandlers.__sproutBridge.postMessage(msg);
    }
  }

  submitSharedOp(
    mountEpoch: number,
    cardId: string,
    surfaceId: string,
    op: SharedOpRequest,
    localReduced?: SubmitOpResponse,
  ): Promise<SubmitOpResponse> {
    return new Promise((resolve, reject) => {
      const requestId = nextRequestId("op");
      const timer = window.setTimeout(() => {
        this.pendingOps.delete(requestId);
        reject(new Error("Shared state op timed out waiting for native host"));
      }, 15_000);
      this.pendingOps.set(requestId, { resolve, reject, timer });
      this.send({
        type: "sharedOp",
        mountEpoch,
        requestId,
        cardId,
        surfaceId,
        op,
        ...(localReduced ? { localReduced } : {}),
      });
    });
  }

  fetchExternalModule(mountEpoch: number, url: string): Promise<Response> {
    return new Promise((resolve, reject) => {
      const requestId = nextRequestId("mod");
      const timer = window.setTimeout(() => {
        this.pendingModules.delete(requestId);
        reject(new Error(`Native module fetch timed out for ${url}`));
      }, 15_000);
      this.pendingModules.set(requestId, { resolve, reject, timer });
      this.send({
        type: "fetchModule",
        mountEpoch,
        requestId,
        url,
      });
    });
  }

  requestNativeSecret(
    mountEpoch: number,
    fieldName: string,
    label?: string,
    placeholder?: string,
  ): Promise<SecretResultCommand> {
    return new Promise((resolve) => {
      const requestId = nextRequestId("sec");
      const timer = window.setTimeout(() => {
        this.pendingSecrets.delete(requestId);
        resolve({
          type: "secretResult",
          requestId,
          fieldName,
          submitted: false,
        });
      }, 120_000);
      this.pendingSecrets.set(requestId, { resolve, timer });
      this.send({
        type: "secretInput",
        mountEpoch,
        requestId,
        fieldName,
        ...(label ? { label } : {}),
        ...(placeholder ? { placeholder } : {}),
      });
    });
  }

  hasNativeTransport(): boolean {
    const g = globalThis as unknown as GlobalBridgeEnv;
    return Boolean(g.__sproutBridge || g.webkit?.messageHandlers?.__sproutBridge);
  }
}

export function collectInteractiveRects(root: HTMLElement): {
  scrollableRects: RectBox[];
  touchCaptureRects: RectBox[];
} {
  const scrollableRects: RectBox[] = [];
  const touchCaptureRects: RectBox[] = [];
  const rootRect = root.getBoundingClientRect();

  const toLocalRect = (el: Element): RectBox | null => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Math.max(0, Math.floor(r.left - rootRect.left)),
      y: Math.max(0, Math.floor(r.top - rootRect.top)),
      width: Math.ceil(r.width),
      height: Math.ceil(r.height),
    };
  };

  // 1. Direct touch-capture zones: Canvas drawing surfaces, range sliders, and touch-action: none targets.
  const captureNodes = root.querySelectorAll(
    '[data-sprout-canvas="true"], canvas, [role="slider"], input[type="range"], [data-sprout-touch-capture="true"]',
  );
  for (const el of captureNodes) {
    if (el.tagName.toLowerCase() === "canvas" && el.closest('[data-sprout-echarts="true"]')) {
      // ECharts canvases support tap tooltips without stealing vertical list scrolling;
      // treat them as horizontal-scroll friendly rather than full-axis capture unless touchAction=none.
      const style = window.getComputedStyle(el);
      if (style.touchAction !== "none") continue;
    }
    const rect = toLocalRect(el);
    if (rect) touchCaptureRects.push(rect);
  }

  // 2. Horizontal scroll zones: wide tables, Mermaid LR stages, Pika ScrollAreas, Kanban boards, horizontal Tabs.
  const all = root.querySelectorAll("*");
  for (const el of all) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.scrollWidth > el.clientWidth + 2) {
      const overflowX = window.getComputedStyle(el).overflowX;
      if (
        overflowX === "auto" ||
        overflowX === "scroll" ||
        el.hasAttribute("data-pika-scroll-viewport") ||
        el.classList.contains("p-segmented-control")
      ) {
        const rect = toLocalRect(el);
        if (rect) scrollableRects.push(rect);
      }
    }
  }

  return { scrollableRects, touchCaptureRects };
}
