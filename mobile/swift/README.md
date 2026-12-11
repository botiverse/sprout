# Sprout Mobile SDK — Swift (`SproutKit`)

First-class pure SwiftPM SDK for iOS 17+ and macOS 14+ (zero Kotlin or CocoaPods dependency).

## Modules
- **`CSproutQuickJS`**: Direct C interop target compiling `packages/quickjs-native/src/sprout_qjs_core.c` (zero JIT, 100% App Store & iOS Lockdown Mode compliant).
- **`SproutProtocol`**: Pure Swift Sprout V2 protocol with a custom strict RFC 8259 UTF-8 JSON parser (rejecting lone surrogates before Foundation/Swift `String` can corrupt them into `U+FFFD`, and eliminating `NSNumber` Bool/Int ambiguity), Unicode scalar sorting, fractional indexing, authoritative reducer, and Option B tier classifier + sticky latch.
- **`SproutRuntime`**: Swift `actor` (`SproutEngineActor`) isolating QuickJS-ng C calls off the main thread + `@MainActor` `SproutCardStore` owning 1s Pending / 5s Undo / 5s Offline Read-Only / 350ms `UITouch` gesture verification / `SproutHeightCache`.
- **`SproutWebView`**: Dual-world hardened `WKWebView` pool — `allowsContentJavaScript = false` disables ALL script execution in `WKContentWorld.pageWorld`, while the signed `@sprout-build/mobile-shell` bundle runs strictly in `WKContentWorld.defaultClientWorld` behind `WKURLSchemeHandler` (`sprout-local://app/`, HTTP-header 256-bit nonce CSP) and `WKContentRuleList` default-deny egress lock, with `< 15 ms` `webViewWebContentProcessDidTerminate` Jetsam recovery.
- **`SproutSwiftUI`**: Tier A 120fps native SwiftUI renderer for all 48 `raft-ui@1` catalog tags, 100% native `SproutHostChromeView`, real `CryptoKit` P-256 ECDH-ES + HKDF-SHA256 + AES-GCM `<HostSecretInput>` biometric sheet (`SproutSecretSheetView`), and `UICollectionView` upward-scroll `contentOffset.y` delta compensation.
