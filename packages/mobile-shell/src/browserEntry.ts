/**
 * Standalone browser entry point bundled into `dist/sprout-shell.js`.
 *
 * Loaded inside:
 * - Android: `https://sprout.localhost/shell/sprout-shell.html` via `<script nonce="..." src="...">`
 * - iOS: `WKContentWorld.defaultClientWorld` via `WKUserScript` (while `pageWorld` JS is disabled!)
 */
import type { HostToShellMessage } from "./protocol.js";
import { createBrowserHostTransport, mountSproutShell } from "./shell.js";

function boot(): void {
  const root = document.getElementById("sprout-root");
  if (!root) return;
  const currentScript = document.currentScript as HTMLScriptElement | null;
  const nonce = currentScript?.nonce || currentScript?.getAttribute("nonce") || undefined;
  const transport = createBrowserHostTransport();
  const controller = mountSproutShell(root, transport, { nonce, requireTrustedEvents: true });

  const hostGlobal = globalThis as unknown as {
    __sproutReceive?: (raw: string | HostToShellMessage) => void;
    __sproutBridge?: { onmessage?: (ev: { data: string }) => void };
  };

  hostGlobal.__sproutReceive = (raw: string | HostToShellMessage) => {
    const parsed = typeof raw === "string" ? (JSON.parse(raw) as HostToShellMessage) : raw;
    controller.receive(parsed);
  };

  if (hostGlobal.__sproutBridge) {
    hostGlobal.__sproutBridge.onmessage = (ev: { data: string }) => {
      hostGlobal.__sproutReceive?.(ev.data);
    };
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true });
} else {
  boot();
}
