package build.raft.sprout.webview

import android.content.Context
import android.os.SystemClock
import android.util.Base64
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import build.raft.sprout.runtime.SproutGestureToken
import java.io.ByteArrayInputStream
import java.security.SecureRandom
import kotlin.math.abs

/**
 * Hardened Android Tier B Offline Restricted WebView subclass.
 *
 * 6-Layer Security & Mobile UX Invariants:
 * 1. HTTP-header per-instance 256-bit CSPRNG nonce CSP served from `shouldInterceptRequest`.
 * 2. Engine-level zero network egress (`blockNetworkLoads = true`, `allowFileAccess = false`,
 *    `allowContentAccess = false`, default-deny `403` on non-shell requests, blocked navigation).
 * 3. Trusted `WebViewCompat.addWebMessageListener` origin-locked to `https://sprout.localhost`
 *    with `isMainFrame == true` verification (zero legacy JS interface injection).
 * 4. Disables Android 13+ algorithmic darkening so dark Sprout cards are never double-inverted.
 * 5. Mandatory `onRenderProcessGone` returning `true` to prevent host app crashes, triggering
 *    instant re-mount from native cached VNode.
 * 6. Hardware `MotionEvent` gesture timestamp capture + `scrollableRects` horizontal touch
 *    disambiguation for `LazyColumn` scroll smoothness.
 */
class SproutCardWebView(
    context: Context,
    private val shellHtmlTemplate: String,
    private val shellJsBytes: ByteArray,
    private val onBridgeMessage: (rawJson: String, gestureToken: SproutGestureToken?) -> Unit,
    private val onRendererGone: () -> Unit,
) : WebView(context) {

    private val nonce: String = generateNonce()
    private val touchSlop: Int = ViewConfiguration.get(context).scaledTouchSlop
    private var downX = 0f
    private var downY = 0f
    private var hitHorizontalRegion = false
    private var lastTouchToken: SproutGestureToken? = null
    private var scrollableRects: List<HorizontalScrollRect> = emptyList()
    private var replyProxy: JavaScriptReplyProxy? = null

    init {
        isVerticalScrollBarEnabled = false
        isHorizontalScrollBarEnabled = false
        overScrollMode = OVER_SCROLL_NEVER

        settings.apply {
            javaScriptEnabled = true // Executes ONLY signed app-bundled offline mobile-shell JS
            domStorageEnabled = false
            databaseEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            blockNetworkLoads = true
            setSupportMultipleWindows(false)
            mediaPlaybackRequiresUserGesture = true
            setGeolocationEnabled(false)
            builtInZoomControls = false
            displayZoomControls = false
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
            WebSettingsCompat.setAlgorithmicDarkeningAllowed(settings, false)
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(
                this,
                SproutWebViewSecurity.BRIDGE_NAME,
                setOf(SproutWebViewSecurity.ANDROID_SHELL_ORIGIN),
            ) { _, message, sourceOrigin, isMainFrame, proxy ->
                if (!isMainFrame) return@addWebMessageListener
                if (sourceOrigin.toString() != SproutWebViewSecurity.ANDROID_SHELL_ORIGIN) {
                    return@addWebMessageListener
                }
                replyProxy = proxy
                val data = message.data ?: return@addWebMessageListener
                onBridgeMessage(data, lastTouchToken)
            }
        }

        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                // Block ALL WebView navigation unconditionally; links route through the bridge.
                return true
            }

            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?,
            ): WebResourceResponse {
                val url = request?.url?.toString() ?: return forbiddenResponse()
                val headers = mapOf(
                    "Content-Security-Policy" to SproutWebViewSecurity.buildStrictCsp(nonce),
                    "X-Content-Type-Options" to "nosniff",
                    "Referrer-Policy" to "no-referrer",
                    "Cache-Control" to "no-store",
                )
                return when (url) {
                    SproutWebViewSecurity.ANDROID_SHELL_URL -> {
                        val html = shellHtmlTemplate.replace("__SPROUT_NONCE__", nonce)
                        WebResourceResponse(
                            "text/html",
                            "utf-8",
                            200,
                            "OK",
                            headers,
                            ByteArrayInputStream(html.toByteArray(Charsets.UTF_8)),
                        )
                    }
                    "${SproutWebViewSecurity.ANDROID_SHELL_ORIGIN}/shell/sprout-shell.js" -> {
                        WebResourceResponse(
                            "application/javascript",
                            "utf-8",
                            200,
                            "OK",
                            headers,
                            ByteArrayInputStream(shellJsBytes),
                        )
                    }
                    else -> forbiddenResponse()
                }
            }

            override fun onRenderProcessGone(
                view: WebView?,
                detail: RenderProcessGoneDetail?,
            ): Boolean {
                // Returning true prevents Chromium from crashing the entire host Android app.
                replyProxy = null
                onRendererGone()
                return true
            }
        }

        loadUrl(SproutWebViewSecurity.ANDROID_SHELL_URL)
    }

    fun updateScrollableRects(rects: List<HorizontalScrollRect>) {
        scrollableRects = rects
    }

    fun applyFontScale(fontScale: Float) {
        settings.textZoom = (fontScale * 100f).toInt().coerceIn(80, 200)
    }

    fun postHostMessage(json: String) {
        val proxy = replyProxy
        if (proxy != null && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            proxy.postMessage(json)
        }
    }

    override fun onInterceptTouchEvent(ev: MotionEvent): Boolean {
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = ev.x
                downY = ev.y
                lastTouchToken = SproutGestureToken(SystemClock.uptimeMillis(), "touch")
                val cssX = (ev.x / density).toInt()
                val cssY = (ev.y / density).toInt()
                hitHorizontalRegion = scrollableRects.any { r ->
                    cssX in r.x..(r.x + r.width) && cssY in r.y..(r.y + r.height)
                }
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = abs(ev.x - downX)
                val dy = abs(ev.y - downY)
                if (hitHorizontalRegion && dx > touchSlop && dx > dy * 1.5f) {
                    parent?.requestDisallowInterceptTouchEvent(true)
                }
            }
            MotionEvent.ACTION_UP -> {
                lastTouchToken = SproutGestureToken(SystemClock.uptimeMillis(), "touch")
                parent?.requestDisallowInterceptTouchEvent(false)
            }
            MotionEvent.ACTION_CANCEL -> {
                parent?.requestDisallowInterceptTouchEvent(false)
            }
        }
        return super.onInterceptTouchEvent(ev)
    }

    private fun forbiddenResponse(): WebResourceResponse = WebResourceResponse(
        "text/plain",
        "utf-8",
        403,
        "Forbidden",
        mapOf("X-Content-Type-Options" to "nosniff"),
        ByteArrayInputStream("Forbidden".toByteArray(Charsets.UTF_8)),
    )

    companion object {
        private fun generateNonce(): String {
            val bytes = ByteArray(32)
            SecureRandom().nextBytes(bytes)
            return Base64.encodeToString(bytes, Base64.NO_WRAP or Base64.URL_SAFE)
        }
    }
}
