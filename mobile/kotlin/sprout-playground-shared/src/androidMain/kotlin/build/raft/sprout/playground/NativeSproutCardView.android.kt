package build.raft.sprout.playground

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import android.view.ViewGroup
import android.view.WindowManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.compose.ui.window.SecureFlagPolicy
import build.raft.sprout.runtime.SproutGestureToken
import build.raft.sprout.webview.HorizontalScrollRect
import build.raft.sprout.webview.SproutHostWebView
import build.raft.sprout.webview.TouchCaptureRect
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.security.SecureRandom
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.CookieJar

actual fun createPlatformServerHttpClient(): HttpClient = HttpClient(OkHttp) {
    engine {
        config {
            connectTimeout(10, TimeUnit.SECONDS)
            readTimeout(15, TimeUnit.SECONDS)
            cookieJar(CookieJar.NO_COOKIES)
        }
    }
}

actual fun createPlatformCdnHttpClient(): HttpClient = HttpClient(OkHttp) {
    followRedirects = false
    engine {
        config {
            connectTimeout(10, TimeUnit.SECONDS)
            readTimeout(15, TimeUnit.SECONDS)
            followRedirects(false)
            followSslRedirects(false)
            cookieJar(CookieJar.NO_COOKIES)
        }
    }
}

actual fun platformLogInfo(tag: String, message: String) {
    Log.i(tag, message)
}

private const val MAX_HEIGHT_CACHE_ENTRIES = 128
private const val WEBVIEW_GESTURE_FRESHNESS_MS = 1_500L
private val bridgeJson = Json { ignoreUnknownKeys = true; isLenient = true }
private val cardHeightMemoryCache = LinkedHashMap<String, Int>()

private fun putCachedHeight(key: String, heightDp: Int) {
    if (cardHeightMemoryCache.size >= MAX_HEIGHT_CACHE_ENTRIES && !cardHeightMemoryCache.containsKey(key)) {
        val oldest = cardHeightMemoryCache.keys.firstOrNull()
        if (oldest != null) cardHeightMemoryCache.remove(oldest)
    }
    cardHeightMemoryCache[key] = heightDp
}

private fun isFreshWebViewGesture(token: SproutGestureToken?): Boolean {
    if (token == null) return false
    val delta = SystemClock.uptimeMillis() - token.monotonicMs
    return delta in 0L..WEBVIEW_GESTURE_FRESHNESS_MS
}

private fun isSafeHttpsUrl(raw: String): Boolean {
    val trimmed = raw.trim()
    if (!trimmed.startsWith("https://", ignoreCase = true)) return false
    return trimmed.none { it.code <= 0x1F || it.code == 0x7F }
}

@Composable
actual fun NativeSproutCardView(
    cardKey: String,
    surfaceId: String,
    source: String,
    designSystem: String,
    themePreset: PlaygroundThemePreset,
    isDark: Boolean,
    streaming: Boolean,
    actor: ViewerActor,
    snapshot: JsonObject?,
    onSubmitSharedOp: suspend (op: JsonObject, localReduced: JsonObject?) -> JsonObject,
    onFetchCdnModule: suspend (url: String) -> ModuleFetchResponse,
    onHostNotify: (message: String) -> Unit,
    onOpenUrl: (url: String) -> Unit,
    onDraftReply: (text: String) -> Unit,
    onDiagnosticsChanged: (CardDiagnostics) -> Unit,
    modifier: Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val initialHeight = remember(cardKey) { cardHeightMemoryCache[cardKey] ?: 160 }
    var heightDp by remember(cardKey) { mutableIntStateOf(initialHeight) }
    var mountEpoch by remember(cardKey) { mutableIntStateOf(1) }
    var webViewReady by remember(cardKey, mountEpoch) { mutableStateOf(false) }
    var webViewRef by remember(cardKey, mountEpoch) { mutableStateOf<SproutHostWebView?>(null) }
    var diagnostics by remember(cardKey) { mutableStateOf(CardDiagnostics(cardId = cardKey, heightDp = initialHeight)) }
    var activeSecretPrompt by remember { mutableStateOf<NativeSecretPrompt?>(null) }
    val nativeSealedVault = remember(cardKey) { LinkedHashMap<String, String>() }

    val latestSubmitOp by rememberUpdatedState(onSubmitSharedOp)
    val latestFetchModule by rememberUpdatedState(onFetchCdnModule)
    val latestNotify by rememberUpdatedState(onHostNotify)
    val latestOpenUrl by rememberUpdatedState(onOpenUrl)
    val latestDraft by rememberUpdatedState(onDraftReply)
    val latestDiagCallback by rememberUpdatedState(onDiagnosticsChanged)

    fun updateDiag(transform: (CardDiagnostics) -> CardDiagnostics) {
        val next = transform(diagnostics)
        diagnostics = next
        latestDiagCallback(next)
    }

    fun sendRender(wv: SproutHostWebView) {
        val cmd = buildJsonObject {
            put("type", "render")
            put("mountEpoch", mountEpoch)
            put("cardId", cardKey)
            put("surfaceId", surfaceId)
            put("source", source)
            put("designSystem", designSystem)
            put("themeName", themePreset.id)
            put("themeMode", if (isDark) "dark" else "light")
            put("streaming", streaming)
            put("readOnly", false)
            put(
                "actor",
                buildJsonObject {
                    put("actorId", actor.actorId)
                    put("name", actor.displayName)
                    put("isAuthor", actor.isAuthor)
                    put("isChannelMember", actor.isChannelMember)
                    put("isAgent", actor.isAgent)
                },
            )
            if (snapshot != null) {
                put("snapshot", snapshot)
            }
        }
        wv.postHostMessage(cmd.toString())
    }

    // Push full render payload when WebView becomes ready or card source/actor/streaming changes
    LaunchedEffect(webViewReady, webViewRef, mountEpoch, cardKey, source, designSystem, streaming, actor.actorId) {
        val wv = webViewRef ?: return@LaunchedEffect
        if (!webViewReady) return@LaunchedEffect
        sendRender(wv)
    }

    // Instant zero-remount theme & light/dark updates
    LaunchedEffect(webViewReady, webViewRef, themePreset, isDark) {
        val wv = webViewRef ?: return@LaunchedEffect
        if (!webViewReady) return@LaunchedEffect
        val cmd = buildJsonObject {
            put("type", "theme")
            put("themeName", themePreset.id)
            put("themeMode", if (isDark) "dark" else "light")
        }
        wv.postHostMessage(cmd.toString())
    }

    // Push authoritative shared-state snapshots (e.g. Dual-Viewer A -> B sync)
    LaunchedEffect(webViewReady, webViewRef, snapshot) {
        val wv = webViewRef ?: return@LaunchedEffect
        if (!webViewReady || snapshot == null) return@LaunchedEffect
        val cmd = buildJsonObject {
            put("type", "snapshot")
            put("mountEpoch", mountEpoch)
            put("cardId", cardKey)
            put("snapshot", snapshot)
        }
        wv.postHostMessage(cmd.toString())
    }

    Box(modifier = modifier.fillMaxWidth()) {
        key(cardKey, mountEpoch) {
            val activeEpoch = mountEpoch
            AndroidView(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(heightDp.dp),
                factory = { ctx ->
                    SproutHostWebView(
                        context = ctx,
                        onBridgeMessage = { rawJson, gestureToken ->
                            if (activeEpoch != mountEpoch) return@SproutHostWebView
                            val obj = runCatching { bridgeJson.parseToJsonElement(rawJson).jsonObject }.getOrNull()
                                ?: return@SproutHostWebView
                            val msgType = obj["type"]?.jsonPrimitive?.content ?: return@SproutHostWebView
                            if (msgType != "ready") {
                                val msgEpoch = obj["mountEpoch"]?.jsonPrimitive?.intOrNull ?: 0
                                if (msgEpoch != activeEpoch) return@SproutHostWebView
                            }
                            when (msgType) {
                                "ready" -> {
                                    webViewReady = true
                                }
                                "resize" -> {
                                    val nextH = (obj["heightCssPx"]?.jsonPrimitive?.intOrNull ?: 160).coerceIn(56, 3600)
                                    val scrollRects = parseHorizontalRects(obj["scrollableRects"] as? JsonArray)
                                    val captureRects = parseTouchCaptureRects(obj["touchCaptureRects"] as? JsonArray)
                                    webViewRef?.updateInteractiveRects(scrollRects, captureRects)
                                    // Hysteresis (+/-2dp) avoids subtle CSS subpixel resize loops
                                    if (kotlin.math.abs(nextH - heightDp) >= 2) {
                                        heightDp = nextH
                                        putCachedHeight(cardKey, nextH)
                                    }
                                    updateDiag {
                                        it.copy(
                                            heightDp = heightDp,
                                            scrollableRectCount = scrollRects.size,
                                            touchCaptureRectCount = captureRects.size,
                                        )
                                    }
                                }
                                "diagnostics" -> {
                                    val status = obj["status"]?.jsonPrimitive?.content ?: "rendering"
                                    val nodes = obj["nodeCount"]?.jsonPrimitive?.intOrNull ?: 0
                                    val rev = obj["revision"]?.jsonPrimitive?.intOrNull ?: 0
                                    val ms = obj["renderMs"]?.jsonPrimitive?.intOrNull ?: 0
                                    val errs = (obj["errors"] as? JsonArray)?.mapNotNull {
                                        (it as? JsonPrimitive)?.content
                                    }.orEmpty()
                                    updateDiag {
                                        it.copy(
                                            status = status,
                                            nodeCount = nodes,
                                            revision = rev,
                                            renderMs = ms,
                                            errors = errs,
                                        )
                                    }
                                    Log.i(
                                        "SproutMobileQA",
                                        "DIAG card=$cardKey ds=$designSystem status=$status nodes=$nodes rev=$rev ms=$ms heightDp=$heightDp scrollRects=${diagnostics.scrollableRectCount} captureRects=${diagnostics.touchCaptureRectCount} blockedEgress=${diagnostics.blockedEgressCount} errors=${errs.size}",
                                    )
                                }
                                "sharedOp" -> {
                                    val requestId = obj["requestId"]?.jsonPrimitive?.content ?: return@SproutHostWebView
                                    val op = obj["op"]?.jsonObject ?: return@SproutHostWebView
                                    val localReduced = obj["localReduced"] as? JsonObject
                                    scope.launch {
                                        val result = latestSubmitOp(op, localReduced)
                                        if (activeEpoch != mountEpoch) return@launch
                                        val reply = buildJsonObject {
                                            put("type", "opResult")
                                            put("requestId", requestId)
                                            put("response", result)
                                        }
                                        webViewRef?.postHostMessage(reply.toString())
                                    }
                                }
                                "fetchModule" -> {
                                    val requestId = obj["requestId"]?.jsonPrimitive?.content ?: return@SproutHostWebView
                                    val url = obj["url"]?.jsonPrimitive?.content ?: return@SproutHostWebView
                                    scope.launch {
                                        val fetched = withContext(Dispatchers.IO) { latestFetchModule(url) }
                                        if (activeEpoch != mountEpoch) return@launch
                                        val reply = buildJsonObject {
                                            put("type", "moduleFetchResult")
                                            put("requestId", requestId)
                                            put("ok", fetched.ok)
                                            put("status", fetched.status)
                                            put("contentType", fetched.contentType)
                                            put("body", fetched.body)
                                            if (fetched.finalUrl.isNotEmpty()) put("finalUrl", fetched.finalUrl)
                                            if (fetched.error != null) put("error", fetched.error)
                                        }
                                        webViewRef?.postHostMessage(reply.toString())
                                    }
                                }
                                "secretInput" -> {
                                    val requestId = obj["requestId"]?.jsonPrimitive?.content ?: return@SproutHostWebView
                                    val fieldName = obj["fieldName"]?.jsonPrimitive?.content ?: "secret"
                                    val label = obj["label"]?.jsonPrimitive?.content ?: fieldName
                                    val placeholder = obj["placeholder"]?.jsonPrimitive?.content ?: "Enter secret"
                                    if (!isFreshWebViewGesture(gestureToken)) {
                                        val reply = buildJsonObject {
                                            put("type", "secretResult")
                                            put("requestId", requestId)
                                            put("fieldName", fieldName)
                                            put("submitted", false)
                                        }
                                        webViewRef?.postHostMessage(reply.toString())
                                        return@SproutHostWebView
                                    }
                                    activeSecretPrompt = NativeSecretPrompt(
                                        requestId = requestId,
                                        fieldName = fieldName,
                                        label = label,
                                        placeholder = placeholder,
                                        onSubmit = { plaintext ->
                                            activeSecretPrompt = null
                                            val (hint, sealedToken) = sealSecretNatively(plaintext)
                                            nativeSealedVault[fieldName] = sealedToken
                                            val reply = buildJsonObject {
                                                put("type", "secretResult")
                                                put("requestId", requestId)
                                                put("fieldName", fieldName)
                                                put("submitted", true)
                                                put("keyHint", hint)
                                            }
                                            webViewRef?.postHostMessage(reply.toString())
                                            latestNotify("Sealed \"$fieldName\" in native FLAG_SECURE sheet ($hint)")
                                        },
                                        onCancel = {
                                            activeSecretPrompt = null
                                            val reply = buildJsonObject {
                                                put("type", "secretResult")
                                                put("requestId", requestId)
                                                put("fieldName", fieldName)
                                                put("submitted", false)
                                            }
                                            webViewRef?.postHostMessage(reply.toString())
                                        },
                                    )
                                }
                                "hostAction" -> {
                                    val action = obj["action"]?.jsonPrimitive?.content ?: return@SproutHostWebView
                                    val params = obj["params"] as? JsonObject
                                    when (action) {
                                        "copy_text" -> {
                                            if (!isFreshWebViewGesture(gestureToken)) return@SproutHostWebView
                                            val text = params?.get("text")?.jsonPrimitive?.content.orEmpty()
                                            if (text.isNotEmpty()) {
                                                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                                cm?.setPrimaryClip(ClipData.newPlainText("Sprout Card", text))
                                                val preview = if (text.length > 48) "${text.take(48)}..." else text
                                                latestNotify("Copied natively: $preview")
                                            }
                                        }
                                        "notify" -> {
                                            val message = params?.get("message")?.jsonPrimitive?.content.orEmpty()
                                            if (message.isNotEmpty()) latestNotify(message)
                                        }
                                        "open_url" -> {
                                            if (!isFreshWebViewGesture(gestureToken)) return@SproutHostWebView
                                            val url = params?.get("url")?.jsonPrimitive?.content.orEmpty()
                                            if (isSafeHttpsUrl(url)) latestOpenUrl(url)
                                        }
                                        "draft_reply" -> {
                                            val text = params?.get("text")?.jsonPrimitive?.content.orEmpty()
                                            if (text.isNotEmpty()) latestDraft(text)
                                        }
                                        "seal_secret" -> {
                                            val field = params?.get("field")?.jsonPrimitive?.content ?: "secret"
                                            val hint = params?.get("keyHint")?.jsonPrimitive?.content ?: "••••"
                                            val sealedPresent = nativeSealedVault.remove(field) != null
                                            if (sealedPresent) {
                                                latestNotify("Encrypted \"$field\" natively ($hint) — plaintext never entered WebView")
                                            }
                                        }
                                    }
                                }
                                "openUrl" -> {
                                    if (!isFreshWebViewGesture(gestureToken)) return@SproutHostWebView
                                    val url = obj["url"]?.jsonPrimitive?.content.orEmpty()
                                    if (isSafeHttpsUrl(url)) latestOpenUrl(url)
                                }
                                "draftReply" -> {
                                    val text = obj["text"]?.jsonPrimitive?.content.orEmpty()
                                    if (text.isNotEmpty()) latestDraft(text)
                                }
                            }
                        },
                        onBlockedEgress = { url ->
                            Log.w("SproutMobileQA", "BLOCKED_EGRESS card=$cardKey url=$url")
                            updateDiag { it.copy(blockedEgressCount = it.blockedEgressCount + 1) }
                        },
                        onConsoleLog = { level, message ->
                            if (level == "ERROR") {
                                updateDiag {
                                    it.copy(consoleErrors = (it.consoleErrors + message).takeLast(10))
                                }
                            }
                        },
                        onRendererGone = {
                            if (activeEpoch != mountEpoch) return@SproutHostWebView
                            Log.w("SproutMobileQA", "RENDERER_GONE card=$cardKey — recovering cleanly")
                            updateDiag { it.copy(rendererRecoveries = it.rendererRecoveries + 1, status = "recovering") }
                            webViewReady = false
                            webViewRef = null
                            mountEpoch += 1
                        },
                    ).also { wv ->
                        wv.layoutParams = ViewGroup.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT,
                        )
                        webViewRef = wv
                    }
                },
                update = { wv ->
                    wv.applyFontScale(context.resources.configuration.fontScale)
                },
                onRelease = { wv ->
                    if (webViewRef === wv) {
                        webViewRef = null
                    }
                    nativeSealedVault.clear()
                    wv.destroySafely()
                },
            )
        }
    }

    activeSecretPrompt?.let { prompt ->
        FlagSecureSecretDialog(prompt = prompt)
    }
}

@Composable
private fun FlagSecureSecretDialog(prompt: NativeSecretPrompt) {
    var secretText by remember(prompt.requestId) { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = prompt.onCancel,
        properties = DialogProperties(
            dismissOnBackPress = true,
            dismissOnClickOutside = false,
            securePolicy = SecureFlagPolicy.SecureOn,
        ),
        title = {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(prompt.label, style = MaterialTheme.typography.titleMedium)
                Text(
                    "FLAG_SECURE native dialog · plaintext never enters WebView or QuickJS",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        text = {
            val view = LocalView.current
            SideEffect {
                generateSequence(view.parent) { it.parent }
                    .filterIsInstance<DialogWindowProvider>()
                    .firstOrNull()
                    ?.window
                    ?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
            OutlinedTextField(
                value = secretText,
                onValueChange = { secretText = it },
                placeholder = { Text(prompt.placeholder) },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    autoCorrectEnabled = false,
                ),
                modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
            )
        },
        confirmButton = {
            Button(
                enabled = secretText.isNotEmpty(),
                onClick = {
                    val value = secretText
                    secretText = ""
                    prompt.onSubmit(value)
                },
            ) {
                Text("Seal Secret")
            }
        },
        dismissButton = {
            TextButton(onClick = prompt.onCancel) {
                Text("Cancel")
            }
        },
    )
}

/**
 * Playground demo local sealing stub: encrypts plaintext locally using Android JCA AES-256-GCM
 * with an ephemeral 256-bit key and 96-bit IV. Sealed ciphertext stays in native Kotlin memory
 * (`nativeSealedVault`), and only a masked hint (exposing last 4 chars only when length >= 10)
 * returns to the WebView. Production hosts swap in RFC 7516 P-256 ECDH-ES JWE via `SproutSecretHost`.
 */
private fun sealSecretNatively(plaintext: String): Pair<String, String> {
    val hint = if (plaintext.length >= 10) "••••${plaintext.takeLast(4)}" else "••••"
    val keyGen = KeyGenerator.getInstance("AES").apply { init(256) }
    val key = keyGen.generateKey()
    val iv = ByteArray(12).also { SecureRandom().nextBytes(it) }
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
    val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
    val b64Iv = Base64.encodeToString(iv, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    val b64Ct = Base64.encodeToString(ciphertext, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    return hint to "sprout-native-a256gcm.$b64Iv.$b64Ct"
}

private fun parseHorizontalRects(arr: JsonArray?): List<HorizontalScrollRect> =
    arr?.mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
        HorizontalScrollRect(
            x = obj["x"]?.jsonPrimitive?.intOrNull ?: 0,
            y = obj["y"]?.jsonPrimitive?.intOrNull ?: 0,
            width = obj["width"]?.jsonPrimitive?.intOrNull ?: 0,
            height = obj["height"]?.jsonPrimitive?.intOrNull ?: 0,
        )
    }.orEmpty()

private fun parseTouchCaptureRects(arr: JsonArray?): List<TouchCaptureRect> =
    arr?.mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
        TouchCaptureRect(
            x = obj["x"]?.jsonPrimitive?.intOrNull ?: 0,
            y = obj["y"]?.jsonPrimitive?.intOrNull ?: 0,
            width = obj["width"]?.jsonPrimitive?.intOrNull ?: 0,
            height = obj["height"]?.jsonPrimitive?.intOrNull ?: 0,
        )
    }.orEmpty()
