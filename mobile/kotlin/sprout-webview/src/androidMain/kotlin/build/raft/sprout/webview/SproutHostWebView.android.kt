package build.raft.sprout.webview

import android.annotation.SuppressLint
import android.content.Context
import android.content.res.AssetManager
import android.graphics.Color
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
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
 * Hardened Android Offline Sprout V2 Card Host WebView.
 *
 * Serves the app-bundled Vite card runtime (under `assets/sprout-card-host/`) strictly from
 * `https://sprout.localhost/` with:
 * - Zero direct network egress: every request outside `https://sprout.localhost/` returns HTTP 403
 *   in `shouldInterceptRequest`, paired with strict HTTP-header CSP (`connect-src 'self'`).
 * - Per-instance 256-bit CSPRNG script nonce injected into `mobile-host.html`.
 * - Origin-locked `WebViewCompat.addWebMessageListener("__sproutBridge")` + `JavaScriptReplyProxy`
 *   (zero `@JavascriptInterface`).
 * - Disabled Android 13+ algorithmic darkening so dark Sprout themes are never double-inverted.
 * - Mandatory `onRenderProcessGone` crash isolation returning `true` for instant host recovery.
 * - Two-tier native touch disambiguation inside Compose `LazyColumn`:
 *   1. `touchCaptureRects` (`<Canvas>`, `<Slider>`, `touch-action: none`): disallows parent vertical
 *      scroll interception immediately on `ACTION_DOWN` so drawing and slider drags never glitch.
 *   2. `scrollableRects` (wide tables, `<Mermaid>`, Kanban, horizontal `ScrollArea`): disallows
 *      parent interception only once horizontal drag exceeds `touchSlop` and `dx > dy * 1.15f`.
 */
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor")
class SproutHostWebView(
    context: Context,
    private val assetPrefix: String = "sprout-card-host",
    private val onBridgeMessage: (rawJson: String, gestureToken: SproutGestureToken?) -> Unit,
    private val onBlockedEgress: (url: String) -> Unit = {},
    private val onConsoleLog: (level: String, message: String) -> Unit = { _, _ -> },
    private val onRendererGone: () -> Unit,
) : WebView(context) {

    private val safeAssetPrefix: String = sanitizeAssetPath(assetPrefix.trim('/'))
        ?: throw IllegalArgumentException("Invalid assetPrefix: $assetPrefix")
    private val nonce: String = generateNonce()
    private val assets: AssetManager = context.assets
    private val touchSlop: Int = ViewConfiguration.get(context).scaledTouchSlop

    private var downX = 0f
    private var downY = 0f
    private var hitTouchCaptureRegion = false
    private var hitHorizontalRegion = false
    private var lastTouchToken: SproutGestureToken? = null
    private var scrollableRects: List<HorizontalScrollRect> = emptyList()
    private var touchCaptureRects: List<TouchCaptureRect> = emptyList()

    private var replyProxy: JavaScriptReplyProxy? = null
    private val pendingHostMessages = ArrayDeque<String>()
    private var isDestroyed = false

    init {
        setBackgroundColor(Color.TRANSPARENT)
        isVerticalScrollBarEnabled = false
        isHorizontalScrollBarEnabled = false
        overScrollMode = OVER_SCROLL_NEVER

        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = false
            @Suppress("DEPRECATION")
            databaseEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // Keep network stack active only so `shouldInterceptRequest` fires for
            // `https://sprout.localhost/assets/*.wasm` ES-module/fetch loads; every non-local
            // URL is unconditionally rejected with HTTP 403 below.
            blockNetworkLoads = false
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
                if (isDestroyed || !isMainFrame) return@addWebMessageListener
                if (sourceOrigin.toString() != SproutWebViewSecurity.ANDROID_SHELL_ORIGIN) {
                    return@addWebMessageListener
                }
                val firstBind = replyProxy == null
                replyProxy = proxy
                if (firstBind) {
                    flushPendingHostMessages()
                }
                val data = message.data ?: return@addWebMessageListener
                onBridgeMessage(data, lastTouchToken)
            }
        } else {
            Log.e(TAG, "WebViewFeature.WEB_MESSAGE_LISTENER is unsupported on this System WebView")
            onConsoleLog("ERROR", "System WebView does not support WebViewCompat.addWebMessageListener")
        }

        webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                if (consoleMessage != null) {
                    val level = consoleMessage.messageLevel()?.name ?: "LOG"
                    val msg = "${consoleMessage.message()} (${consoleMessage.sourceId()}:${consoleMessage.lineNumber()})"
                    onConsoleLog(level, msg)
                    if (level == "ERROR") {
                        Log.e(TAG, "WebView console error: $msg")
                    }
                }
                return true
            }
        }

        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                // Block ALL WebView navigation unconditionally; links route through JSB `openUrl`.
                return true
            }

            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?,
            ): WebResourceResponse {
                val uri = request?.url ?: return forbiddenResponse("missing-url")
                val urlStr = uri.toString()
                val method = request.method?.uppercase() ?: "GET"
                if (method != "GET" && method != "HEAD") {
                    post { if (!isDestroyed) onBlockedEgress("$method $urlStr") }
                    return forbiddenResponse(urlStr)
                }

                val isAllowedOrigin =
                    uri.scheme.equals("https", ignoreCase = true) &&
                        uri.userInfo == null &&
                        uri.host.equals("sprout.localhost", ignoreCase = true) &&
                        (uri.port == -1 || uri.port == 443)
                if (!isAllowedOrigin) {
                    post { if (!isDestroyed) onBlockedEgress(urlStr) }
                    return forbiddenResponse(urlStr)
                }

                val rawPath = (uri.path ?: "/").removePrefix("/")
                val safePath = sanitizeAssetPath(rawPath) ?: return forbiddenResponse(urlStr)
                val fullAssetPath = "$safeAssetPrefix/$safePath"
                val headers = buildAssetHeaders(nonce)

                return try {
                    if (safePath == "mobile-host.html") {
                        val rawHtml = assets.open(fullAssetPath).bufferedReader(Charsets.UTF_8).use { it.readText() }
                        val stampedHtml = injectScriptNonce(rawHtml, nonce)
                        WebResourceResponse(
                            "text/html",
                            "utf-8",
                            200,
                            "OK",
                            headers,
                            ByteArrayInputStream(stampedHtml.toByteArray(Charsets.UTF_8)),
                        )
                    } else {
                        val mime = mimeTypeForPath(safePath)
                        val encoding = if (isTextMime(mime)) "utf-8" else null
                        WebResourceResponse(
                            mime,
                            encoding,
                            200,
                            "OK",
                            headers,
                            assets.open(fullAssetPath),
                        )
                    }
                } catch (_: Throwable) {
                    notFoundResponse(safePath)
                }
            }

            override fun onRenderProcessGone(
                view: WebView?,
                detail: RenderProcessGoneDetail?,
            ): Boolean {
                replyProxy = null
                onRendererGone()
                return true
            }
        }

        loadUrl(SproutWebViewSecurity.ANDROID_CARD_HOST_URL)
    }

    fun updateInteractiveRects(
        horizontal: List<HorizontalScrollRect>,
        touchCapture: List<TouchCaptureRect>,
    ) {
        scrollableRects = horizontal
        touchCaptureRects = touchCapture
    }

    fun applyFontScale(fontScale: Float) {
        if (isDestroyed) return
        settings.textZoom = (fontScale * 100f).toInt().coerceIn(80, 200)
    }

    fun postHostMessage(json: String) {
        if (isDestroyed) return
        val proxy = replyProxy
        if (proxy != null && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            proxy.postMessage(json)
        } else {
            while (pendingHostMessages.size >= MAX_PENDING_HOST_MESSAGES) {
                pendingHostMessages.removeFirst()
            }
            pendingHostMessages.addLast(json)
        }
    }

    fun destroySafely() {
        if (isDestroyed) return
        isDestroyed = true
        replyProxy = null
        pendingHostMessages.clear()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            try {
                WebViewCompat.removeWebMessageListener(this, SproutWebViewSecurity.BRIDGE_NAME)
            } catch (_: Throwable) {
                // Ignore if already detached or WebView teardown raced
            }
        }
        webChromeClient = null
        stopLoading()
        (parent as? ViewGroup)?.removeView(this)
        destroy()
    }

    private fun flushPendingHostMessages() {
        val proxy = replyProxy ?: return
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        while (pendingHostMessages.isNotEmpty()) {
            proxy.postMessage(pendingHostMessages.removeFirst())
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN || event.action == KeyEvent.ACTION_UP) {
            lastTouchToken = SproutGestureToken(SystemClock.uptimeMillis(), "key")
        }
        return super.dispatchKeyEvent(event)
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = event.x
                downY = event.y
                lastTouchToken = SproutGestureToken(SystemClock.uptimeMillis(), "touch")
                val cssX = (event.x / density).toInt()
                val cssY = (event.y / density).toInt()
                hitTouchCaptureRegion = touchCaptureRects.any { r ->
                    cssX in r.x..(r.x + r.width) && cssY in r.y..(r.y + r.height)
                }
                hitHorizontalRegion = scrollableRects.any { r ->
                    cssX in r.x..(r.x + r.width) && cssY in r.y..(r.y + r.height)
                }
                if (hitTouchCaptureRegion) {
                    parent?.requestDisallowInterceptTouchEvent(true)
                }
            }
            MotionEvent.ACTION_MOVE -> {
                if (hitTouchCaptureRegion) {
                    parent?.requestDisallowInterceptTouchEvent(true)
                } else if (hitHorizontalRegion) {
                    val dx = abs(event.x - downX)
                    val dy = abs(event.y - downY)
                    if (dx > touchSlop && dx > dy * 1.15f) {
                        parent?.requestDisallowInterceptTouchEvent(true)
                    }
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                if (event.actionMasked == MotionEvent.ACTION_UP) {
                    lastTouchToken = SproutGestureToken(SystemClock.uptimeMillis(), "touch")
                }
                hitTouchCaptureRegion = false
                hitHorizontalRegion = false
                parent?.requestDisallowInterceptTouchEvent(false)
            }
        }
        return super.dispatchTouchEvent(event)
    }

    private fun buildAssetHeaders(cspNonce: String): Map<String, String> = mapOf(
        "Content-Security-Policy" to SproutWebViewSecurity.buildCardHostCsp(cspNonce),
        "X-Content-Type-Options" to "nosniff",
        "Referrer-Policy" to "no-referrer",
        "Cache-Control" to "no-store",
        "Access-Control-Allow-Origin" to SproutWebViewSecurity.ANDROID_SHELL_ORIGIN,
    )

    private fun forbiddenResponse(url: String): WebResourceResponse = WebResourceResponse(
        "text/plain",
        "utf-8",
        403,
        "Forbidden",
        mapOf("X-Content-Type-Options" to "nosniff"),
        ByteArrayInputStream("Blocked egress: $url".toByteArray(Charsets.UTF_8)),
    )

    private fun notFoundResponse(path: String): WebResourceResponse = WebResourceResponse(
        "text/plain",
        "utf-8",
        404,
        "Not Found",
        mapOf("X-Content-Type-Options" to "nosniff"),
        ByteArrayInputStream("Asset not found: $path".toByteArray(Charsets.UTF_8)),
    )

    companion object {
        private const val TAG = "SproutHostWebView"
        private const val MAX_PENDING_HOST_MESSAGES = 64
        private val ASSET_SEGMENT_RE = Regex("^[A-Za-z0-9._-]+$")
        private val SCRIPT_OPEN_TAG_RE = Regex("<script(?=\\s|>)", RegexOption.IGNORE_CASE)

        internal fun sanitizeAssetPath(raw: String): String? {
            if (raw.isBlank()) return null
            if (raw.any { it.code <= 0x1F || it.code == 0x7F || it == '\\' }) return null
            val segments = raw.split('/')
            if (segments.isEmpty()) return null
            for (seg in segments) {
                if (seg.isEmpty() || seg == "." || seg == ".." || !ASSET_SEGMENT_RE.matches(seg)) {
                    return null
                }
            }
            return segments.joinToString("/")
        }

        internal fun injectScriptNonce(html: String, nonce: String): String =
            SCRIPT_OPEN_TAG_RE.replace(html, "<script nonce=\"$nonce\"")

        internal fun mimeTypeForPath(path: String): String = when {
            path.endsWith(".html") -> "text/html"
            path.endsWith(".js") || path.endsWith(".mjs") -> "application/javascript"
            path.endsWith(".css") -> "text/css"
            path.endsWith(".wasm") -> "application/wasm"
            path.endsWith(".json") -> "application/json"
            path.endsWith(".svg") -> "image/svg+xml"
            path.endsWith(".webp") -> "image/webp"
            path.endsWith(".png") -> "image/png"
            path.endsWith(".woff2") -> "font/woff2"
            else -> "application/octet-stream"
        }

        private fun isTextMime(mime: String): Boolean =
            mime.startsWith("text/") || mime == "application/javascript" || mime == "application/json" || mime == "image/svg+xml"

        private fun generateNonce(): String {
            val bytes = ByteArray(32)
            SecureRandom().nextBytes(bytes)
            return Base64.encodeToString(bytes, Base64.NO_WRAP or Base64.URL_SAFE)
        }
    }
}
