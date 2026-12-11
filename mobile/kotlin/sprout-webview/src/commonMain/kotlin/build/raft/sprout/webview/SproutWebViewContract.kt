package build.raft.sprout.webview

/**
 * Integration SPI allowing `botiverse/mobile`'s existing `:web-container`
 * (`RaftAndroidWebViewWarmup`, `RaftWebViewRendererGone`, `WebContainerIosWarmSpare`)
 * to share a single warm-up instance and memory-trim lifecycle with Sprout Tier B cards.
 */
interface SproutWebViewPoolHost {
    fun isWarmupLoadInFlight(): Boolean
    fun onRendererProcessGone(cardKey: String)
    fun onTrimMemory(targetPoolSize: Int)
}

data class HorizontalScrollRect(
    val x: Int,
    val y: Int,
    val width: Int,
    val height: Int,
)

/**
 * Direct touch-capture rect (e.g., `<Canvas>` drawing surfaces or `<Slider>` tracks with
 * `touch-action: none`) where parent vertical containers (`LazyColumn` / `RecyclerView`)
 * must yield touch ownership immediately on `ACTION_DOWN`.
 */
data class TouchCaptureRect(
    val x: Int,
    val y: Int,
    val width: Int,
    val height: Int,
)

object SproutWebViewSecurity {
    const val ANDROID_SHELL_ORIGIN: String = "https://sprout.localhost"
    const val ANDROID_SHELL_URL: String = "https://sprout.localhost/shell/sprout-shell.html"
    const val ANDROID_CARD_HOST_URL: String = "https://sprout.localhost/mobile-host.html"
    const val IOS_SHELL_SCHEME: String = "sprout-local"
    const val IOS_SHELL_URL: String = "sprout-local://app/shell.html"
    const val BRIDGE_NAME: String = "__sproutBridge"

    /** Strict HTTP-header CSP matching `@sprout-build/mobile-shell`'s `buildStrictShellCsp`. */
    fun buildStrictCsp(nonce: String): String = listOf(
        "default-src 'none'",
        "script-src 'nonce-$nonce'",
        "style-src 'nonce-$nonce'",
        "img-src data: $ANDROID_SHELL_ORIGIN $IOS_SHELL_SCHEME:",
        "font-src 'self'",
        "connect-src 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "media-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ).joinToString("; ")

    /**
     * Strict zero-egress HTTP-header CSP for the offline Sprout V2 Card Host WebView.
     *
     * - Allows only same-origin (`https://sprout.localhost`) bundled ES modules + QuickJS WASM
     *   (`'wasm-unsafe-eval'`, never JS `'unsafe-eval'`) and per-instance nonce-signed entry script.
     * - `connect-src 'self'` permits only same-origin asset loads (such as QuickJS WASM) and
     *   blocks all external hosts; allow-listed Multi-CDN imports route through the native host JSB.
     */
    fun buildCardHostCsp(nonce: String): String = listOf(
        "default-src 'none'",
        "script-src 'self' 'wasm-unsafe-eval' 'nonce-$nonce'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "worker-src 'none'",
        "frame-src 'none'",
        "frame-ancestors 'none'",
        "object-src 'none'",
        "media-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ).joinToString("; ")
}
