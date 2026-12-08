import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LIST_REMOVE_UNDO_DELAY_MS,
  MAX_SNAPSHOT_BYTES,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
  OFFLINE_READONLY_DELAY_MS,
  PENDING_INDICATOR_DELAY_MS,
  SNAPSHOT_STAGE_HEADROOM_BYTES,
} from "@sprout/protocol";
import { describe, expect, it } from "vitest";
import { MOBILE_DARK_THEME, MOBILE_LIGHT_THEME } from "../src/index.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function readRepoFile(relPath: string): string {
  return readFileSync(join(repoRoot, relPath), "utf8");
}

function extractQuotedIdentifiers(source: string, blockRegex: RegExp): string[] {
  const match = blockRegex.exec(source);
  if (!match) return [];
  const items: string[] = [];
  const strRegex = /"([A-Za-z][A-Za-z0-9]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = strRegex.exec(match[1]!)) !== null) {
    items.push(m[1]!);
  }
  return items.sort();
}

describe("Cross-language parity & mobile WebView security static gate (TS <-> C99 <-> Kotlin <-> Swift)", () => {
  it("keeps all 48 raft-ui@1 catalog component tags synchronized 1:1 across TypeScript, Kotlin, and Swift", () => {
    const tsPolicy = readRepoFile("packages/catalog-raft-ui/src/policy.ts");
    const policyStart = tsPolicy.indexOf("export const RAFT_UI_V1_POLICY");
    expect(policyStart).toBeGreaterThan(-1);
    const tsTags = Array.from(
      tsPolicy.slice(policyStart).matchAll(/^  ([A-Z][A-Za-z0-9]*):\s*\{/gm),
      (m) => m[1]!,
    ).sort();
    expect(tsTags).toHaveLength(48);

    const ktSource = readRepoFile(
      "mobile/kotlin/sprout-compose/src/commonMain/kotlin/build/raft/sprout/compose/RaftUiCatalogTags.kt",
    );
    const ktTags = extractQuotedIdentifiers(ktSource, /RAFT_UI_V1_TAGS: Set<String> = setOf\(([\s\S]*?)\)/);
    expect(ktTags).toEqual(tsTags);

    const swiftSource = readRepoFile("mobile/swift/Sources/SproutSwiftUI/SproutCatalogTags.swift");
    const swiftTags = extractQuotedIdentifiers(swiftSource, /raftUiV1Tags: Set<String> = \[([\s\S]*?)\]/);
    expect(swiftTags).toEqual(tsTags);
  });

  it("keeps all 12 WCAG-AA light & dark theme tokens synchronized across Web, Mobile Shell, Kotlin, and Swift", () => {
    const webFrame = readRepoFile("packages/react/src/SproutFrame.tsx");
    const ktTheme = readRepoFile(
      "mobile/kotlin/sprout-compose/src/commonMain/kotlin/build/raft/sprout/compose/SproutTheme.kt",
    );
    const swiftTheme = readRepoFile("mobile/swift/Sources/SproutSwiftUI/SproutTheme.swift");

    const lightHexes = [
      MOBILE_LIGHT_THEME.fg,
      MOBILE_LIGHT_THEME.fgMuted,
      MOBILE_LIGHT_THEME.bg,
      MOBILE_LIGHT_THEME.bgRaised,
      MOBILE_LIGHT_THEME.border,
      MOBILE_LIGHT_THEME.accent,
      MOBILE_LIGHT_THEME.accentFg,
      MOBILE_LIGHT_THEME.success,
      MOBILE_LIGHT_THEME.warning,
      MOBILE_LIGHT_THEME.danger,
    ];
    const darkHexes = [
      MOBILE_DARK_THEME.fg,
      MOBILE_DARK_THEME.fgMuted,
      MOBILE_DARK_THEME.bg,
      MOBILE_DARK_THEME.bgRaised,
      MOBILE_DARK_THEME.border,
      MOBILE_DARK_THEME.accent,
      MOBILE_DARK_THEME.accentFg,
      MOBILE_DARK_THEME.success,
      MOBILE_DARK_THEME.warning,
      MOBILE_DARK_THEME.danger,
    ];

    for (const hex of [...lightHexes, ...darkHexes]) {
      expect(webFrame).toContain(hex);
      expect(ktTheme).toContain(hex);
      expect(swiftTheme).toContain(hex);
    }
  });

  it("keeps core protocol limits & UX timers synchronized across TS, C99, Kotlin, and Swift", () => {
    const ktConst = readRepoFile(
      "mobile/kotlin/sprout-protocol/src/commonMain/kotlin/build/raft/sprout/protocol/SproutConstants.kt",
    );
    const swiftConst = readRepoFile("mobile/swift/Sources/SproutProtocol/SproutConstants.swift");
    const cHeader = readRepoFile("packages/quickjs-native/include/sprout_qjs.h");
    const ktBridge = readRepoFile(
      "mobile/kotlin/sprout-runtime/src/commonMain/kotlin/build/raft/sprout/runtime/NativeQuickJsBridge.kt",
    );

    const checks: readonly [string, number][] = [
      ["MAX_SNAPSHOT_BYTES", MAX_SNAPSHOT_BYTES],
      ["SNAPSHOT_STAGE_HEADROOM_BYTES", SNAPSHOT_STAGE_HEADROOM_BYTES],
      ["MAX_VNODE_COUNT", MAX_VNODE_COUNT],
      ["MAX_VNODE_DEPTH", MAX_VNODE_DEPTH],
      ["PENDING_INDICATOR_DELAY_MS", PENDING_INDICATOR_DELAY_MS],
      ["LIST_REMOVE_UNDO_DELAY_MS", LIST_REMOVE_UNDO_DELAY_MS],
      ["OFFLINE_READONLY_DELAY_MS", OFFLINE_READONLY_DELAY_MS],
    ];

    for (const [name, num] of checks) {
      const formatted = num.toLocaleString("en-US").replace(/,/g, "_");
      expect(ktConst).toContain(`${name}`);
      expect(ktConst).toContain(formatted);
      expect(swiftConst).toContain(formatted);
    }

    // Verify C99 QuickJS-ng defaults match Kotlin QuickJsLimits
    expect(cHeader).toContain("SPROUT_QJS_DEFAULT_MAX_INTERRUPT_TICKS 800u");
    expect(cHeader).toContain("SPROUT_QJS_DEFAULT_WALL_TIMEOUT_MS 150u");
    expect(cHeader).toContain("SPROUT_QJS_DEFAULT_POOL_CAPACITY 8u");
    expect(ktBridge).toContain("maxSlots: Int = 8");
    expect(ktBridge).toContain("maxInterruptTicks: Int = 800");
    expect(ktBridge).toContain("wallTimeoutMs: Int = 150");
  });

  it("enforces zero forbidden WebView APIs and verifies mandatory mobile isolation guards", () => {
    const androidWebView = readRepoFile(
      "mobile/kotlin/sprout-webview/src/androidMain/kotlin/build/raft/sprout/webview/SproutWebViewPool.android.kt",
    );
    const iosWebView = readRepoFile("mobile/swift/Sources/SproutWebView/SproutWebViewPool.swift");
    const iosKmpWebView = readRepoFile(
      "mobile/kotlin/sprout-webview/src/iosMain/kotlin/build/raft/sprout/webview/SproutWebViewPool.ios.kt",
    );
    const swiftSecret = readRepoFile("mobile/swift/Sources/SproutSwiftUI/SproutSecretSheetView.swift");
    const androidCmake = readRepoFile("packages/quickjs-native/CMakeLists.txt");

    for (const src of [androidWebView, iosWebView, iosKmpWebView]) {
      expect(src).not.toContain("@JavascriptInterface");
      expect(src).not.toContain("addJavascriptInterface");
      expect(src).not.toContain("allowFileAccess = true");
      expect(src).not.toContain("allowsContentJavaScript = true");
      expect(src).not.toContain("unsafe-inline");
      expect(src).not.toContain("innerHTML");
    }

    // Android mandatory hardening
    expect(androidWebView).toContain("blockNetworkLoads = true");
    expect(androidWebView).toContain("allowFileAccess = false");
    expect(androidWebView).toContain("setAlgorithmicDarkeningAllowed(settings, false)");
    expect(androidWebView).toContain("addWebMessageListener");
    expect(androidWebView).toContain("override fun onRenderProcessGone");
    expect(androidCmake).toContain("max-page-size=16384");

    // iOS mandatory dual-world hardening
    expect(iosWebView).toContain("allowsContentJavaScript = false");
    expect(iosWebView).toContain(".defaultClientWorld");
    expect(iosWebView).toContain("websiteDataStore = .nonPersistent()");
    expect(iosWebView).toContain("webViewWebContentProcessDidTerminate");
    expect(iosWebView).toContain("allowsLinkPreview = false");
    expect(swiftSecret).toContain("ECDH-ES");
    expect(swiftSecret).toContain("A256GCM");
    expect(swiftSecret).toContain(".privacySensitive()");
  });
});
