# Sprout Mobile SDK — Kotlin Multiplatform & Jetpack Compose

Production mobile SDK for Android (minSdk 26, compileSdk 36, 16 KiB NDK page aligned), JVM, and iOS via Kotlin Multiplatform (`iosArm64` / `iosSimulatorArm64`).

## Architecture (Option B — Hybrid Dual-Tier Renderer)

1. **`:sprout-protocol`** (`commonMain`, zero platform deps)
   - Canonical JSON with explicit Unicode code-point sorting (`compareCodePoints`, fixing JVM UTF-16 `"\uE000" < "🚀"`), lone-surrogate rejection, safe-integer `±(2^53 - 1)` enforcement, fractional indexing, authoritative shared-state reducer (`SNAPSHOT_STAGE_HEADROOM_BYTES` Issue #30), optimistic projection, and linear-time VNode/CSS/SVG validation.
   - Executes all **117 cross-platform vector tests** directly against `packages/protocol/vectors/*.vectors.json`.
2. **`:sprout-runtime`** (`commonMain` + Android JNI + iOS `cinterop` -> `packages/quickjs-native`)
   - Dedicated single-threaded `SproutEngineThread` hosting the 8-slot isolated-runtime QuickJS-ng C99 LRU pool (zero JIT, 16 MiB heap cap, 256 KiB stack cap, 800-tick deterministic step interrupt).
   - Lifecycle-surviving `SproutCardController` owning 1s Pending threshold, 5s `list.remove` Undo journal (`PendingDeleteJournal` SPI surviving rotation & process death), 5s Offline Read-Only timer, irreversible Stage confirm re-validation, 350ms hardware `SproutGestureToken`, and `SproutHeightCache`.
3. **`:sprout-webview`** (Tier B — Pooled Offline Restricted WebView)
   - Android: `WebViewAssetLoader` at `https://sprout.localhost/shell/*` serving `packages/mobile-shell/dist/sprout-shell.{html,js}` with HTTP-header 256-bit nonce CSP (zero `'unsafe-inline'`), `WebViewCompat.addWebMessageListener` (zero `@JavascriptInterface`), `blockNetworkLoads = true`, `allowFileAccess = false`, `setAlgorithmicDarkeningAllowed(false)`, default-deny `403` `shouldInterceptRequest`, mandatory `onRenderProcessGone` recovery, horizontal-scroll touch disambiguation, and `SproutWebViewPoolHost` SPI for `botiverse/mobile` `:web-container`.
   - iOS KMP: `WKWebView` with `allowsContentJavaScript = false` in `pageWorld`, trusted shell in `WKContentWorld.defaultClientWorld`, `WKContentRuleList` default-deny egress lock, and `webViewWebContentProcessDidTerminate` instant VNode recovery.
4. **`:sprout-compose`** (Tier A — 120fps Pure Catalog Compose/CMP + Hybrid `SproutCard`)
   - Deterministic O(N) `classifyVNodeTree()` + monotonic sticky `NATIVE_CATALOG -> RESTRICTED_WEBVIEW` latch.
   - Native Compose implementations for all 48 `raft-ui@1` catalog tags + `<HostSecretInput>` (`FLAG_SECURE` + Biometric + P-256 ECDH-ES JWE sheet SPI) + 100% native out-of-box `SproutHostChrome` + CJK IME `composition == null` guard.
