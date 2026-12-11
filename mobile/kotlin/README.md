# Sprout Mobile SDK & Native KMP Playground

Kotlin Multiplatform & Compose Multiplatform SDK + lean native Playground app aligned with Raft Native Mobile's KMP toolchain (Gradle 9.9.3, AGP 9.5.3, Kotlin 2.5.0, Compose Multiplatform 1.12.2, Ktor 3.6.2, `minSdk 26`, `compileSdk 37`, `iosArm64` / `iosSimulatorArm64`).

## Modules

1. **`:sprout-protocol`** (`commonMain`, zero platform deps)
   - Canonical JSON with explicit Unicode code-point sorting (`compareCodePoints`, fixing JVM UTF-16 `"\uE000" < "🚀"`), lone-surrogate rejection, safe-integer `±(2^53 - 1)` enforcement, fractional indexing, authoritative shared-state reducer (`SNAPSHOT_STAGE_HEADROOM_BYTES` Issue #30), optimistic projection, and linear-time VNode/CSS/SVG validation.
   - Executes all **117 cross-platform vector tests** directly against `packages/protocol/vectors/*.vectors.json`.
2. **`:sprout-runtime`** (`commonMain` + Android JNI + iOS `cinterop` -> `packages/quickjs-native`)
   - Dedicated single-threaded `SproutEngineThread` hosting the 8-slot isolated-runtime QuickJS-ng C99 LRU pool (zero JIT, 16 MiB heap cap, 256 KiB stack cap, 800-tick deterministic step interrupt).
   - Lifecycle-surviving `SproutCardController` owning 1s Pending threshold, 5s `list.remove` Undo journal (`PendingDeleteJournal` SPI surviving rotation & process death), 5s Offline Read-Only timer, irreversible Stage confirm re-validation, 350ms hardware `SproutGestureToken`, and `SproutHeightCache`.
   - Note: AGP 9's `com.android.kotlin.multiplatform.library` plugin does not expose `externalNativeBuild { cmake }`; `:sprout-playground-android` executes QuickJS-WASM inside the sandboxed offline WebView host, while consumers needing `libsprout_qjs.so` JNI packaging should build `packages/quickjs-native` via CMake/NDK into their app's `jniLibs`.
3. **`:sprout-webview`** (Tier B — Pooled Offline Restricted WebView)
   - Android (`SproutHostWebView`): serves bundled offline card-host assets strictly from `https://sprout.localhost/` via `shouldInterceptRequest` (`assets.open()` with canonical path-segment validation, `GET`/`HEAD`-only, and default-deny HTTP `403` for all external origins), HTTP-header 256-bit CSPRNG script nonce CSP (`script-src 'self' 'wasm-unsafe-eval' 'nonce-…'` — zero `'unsafe-inline'` scripts; `connect-src 'self'`, `worker-src 'none'`, `frame-ancestors 'none'`), `WebViewCompat.addWebMessageListener` (zero `@JavascriptInterface`), `allowFileAccess = false`, `domStorageEnabled = false`, `mixedContentMode = MIXED_CONTENT_NEVER_ALLOW`, `setAlgorithmicDarkeningAllowed(false)`, `onRenderProcessGone` auto-recovery, two-tier touch disambiguation inside Compose `LazyColumn` (immediate capture for `<Canvas>`/`<Slider>`, horizontal-drag capture for scrollable tables/Mermaid/tabs), and `SproutWebViewPoolHost` SPI.
   - iOS KMP: `WKWebView` with `allowsContentJavaScript = false` in `pageWorld`, trusted shell in `WKContentWorld.defaultClientWorld`, `WKContentRuleList` default-deny egress lock, and `webViewWebContentProcessDidTerminate` instant VNode recovery.
4. **`:sprout-compose`** (Tier A — 120fps Pure Catalog Compose/CMP + Hybrid `SproutCard`)
   - Deterministic O(N) `classifyVNodeTree()` + monotonic sticky `NATIVE_CATALOG -> RESTRICTED_WEBVIEW` latch.
   - Native Compose implementations for all 48 `raft-ui@1` catalog tags + `<HostSecretInput>` (`FLAG_SECURE` dialog + P-256 ECDH-ES JWE SPI) + 100% native out-of-box `SproutHostChrome` + CJK IME `composition == null` guard.
5. **`:sprout-playground-shared`** (`commonMain` + `androidMain` + `iosMain`)
   - Shared Compose Multiplatform Playground shell: built-in 12-sample switcher, live Playground server sync (isolated Ktor `serverHttp` client via `GET /api/state` and `POST /api/chats/:id/surfaces/:sid/ops`), Light/Dark & 4 theme presets (`Jade` / `Mono` / `Glow` / `Raft`), Dual-Viewer live state sync, native `FLAG_SECURE` secret dialog (zero `<input>` in WebView, hardware gesture-gated, local AES-256-GCM demo sealing vault), isolated Ktor `cdnHttp` Multi-CDN proxy (`esm.sh` & `cdn.jsdelivr.net` only, manual per-hop redirect allowlist validation, 512 KiB streamed UTF-8 cap, JS MIME enforcement, zero cookies), and per-card diagnostics HUD.
6. **`:sprout-playground-android`** (thin Android APK entrypoint)
   - Hosts `:sprout-playground-shared`, bundles offline `mobile-host` assets (generated, gitignored), enforces loopback-only cleartext network policy, and supports debug-only `am start` intent extras (`--es sample <id> --ez dark <true|false> --es theme <default|mono|glow|raft>`) for automated QA.

## Build & Run (Android)

```bash
# 1. Build & sync the offline mobile-host bundle + bundled sample manifest (gitignored)
pnpm --filter @sprout-build/playground run sync:mobile-assets

# 2. Run KMP unit tests + assemble debug APK
cd mobile/kotlin
./gradlew :sprout-protocol:jvmTest :sprout-playground-shared:testAndroidHostTest :sprout-playground-android:assembleDebug

# 3. Install on emulator / device (optional: forward local Playground server)
adb install -r sprout-playground-android/build/outputs/apk/debug/sprout-playground-android-debug.apk
adb reverse tcp:4186 tcp:4186
adb shell am start -n build.raft.sprout.playground/.MainActivity --es sample echarts-dashboard --ez dark true --es theme glow
```
