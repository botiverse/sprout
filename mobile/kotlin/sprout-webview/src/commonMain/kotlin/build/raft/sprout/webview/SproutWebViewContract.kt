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

object SproutWebViewSecurity {
    const val ANDROID_SHELL_ORIGIN: String = "https://sprout.localhost"
    const val ANDROID_SHELL_URL: String = "https://sprout.localhost/shell/sprout-shell.html"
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
}
