package build.raft.sprout.playground

import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.prepareGet
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsChannel
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.DEFAULT_PORT
import io.ktor.http.HttpHeaders
import io.ktor.http.URLBuilder
import io.ktor.http.URLProtocol
import io.ktor.http.Url
import io.ktor.http.appendPathSegments
import io.ktor.http.contentType
import io.ktor.http.takeFrom
import io.ktor.utils.io.readBuffer
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.io.readByteArray
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

expect fun createPlatformServerHttpClient(): HttpClient

expect fun createPlatformCdnHttpClient(): HttpClient

data class ModuleFetchResponse(
    val ok: Boolean,
    val status: Int,
    val contentType: String = "application/javascript",
    val body: String = "",
    val finalUrl: String = "",
    val error: String? = null,
)

/**
 * Ktor-backed HTTP client shared across Android (OkHttp) and iOS (Darwin).
 *
 * Uses two strictly isolated HTTP client instances:
 * 1. `serverHttp`: fetches live chats (`GET /api/state`) and submits shared-state ops
 *    (`POST /api/chats/:id/surfaces/:sid/ops`) with optional Playground Bearer auth.
 * 2. `cdnHttp`: audited, origin-restricted Multi-CDN module proxy for offline zero-egress WebViews
 *    (strictly allow-listed to HTTPS `esm.sh` and `cdn.jsdelivr.net`, automatic redirects disabled
 *    with per-hop allowlist validation, 512 KiB streamed UTF-8 byte cap, JS MIME enforcement,
 *    zero cookies/credentials, in-memory cache).
 */
class PlaygroundServerClient(
    private val serverHttp: HttpClient = createPlatformServerHttpClient(),
    private val cdnHttp: HttpClient = createPlatformCdnHttpClient(),
) {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }
    private val moduleCacheMutex = Mutex()
    private val moduleCache = LinkedHashMap<String, ModuleFetchResponse>()

    suspend fun fetchLiveChats(serverUrl: String, authToken: String): Result<ServerStateResponse> = runCatching {
        val url = URLBuilder(serverUrl.trimEnd('/')).apply {
            appendPathSegments("api", "state")
        }.buildString()
        val response = serverHttp.get(url) {
            if (authToken.isNotBlank()) {
                header(HttpHeaders.Authorization, "Bearer ${authToken.trim()}")
            }
        }
        val body = response.bodyAsText()
        if (response.status.value !in 200..299) {
            error("HTTP ${response.status.value}: ${body.take(180)}")
        }
        json.decodeFromString<ServerStateResponse>(body)
    }

    suspend fun submitSharedOp(
        serverUrl: String,
        authToken: String,
        chatId: String,
        surfaceId: String,
        op: JsonObject,
        actor: ViewerActor,
        designSystem: String,
    ): Result<JsonObject> = runCatching {
        val url = URLBuilder(serverUrl.trimEnd('/')).apply {
            appendPathSegments("api", "chats", chatId, "surfaces", surfaceId, "ops")
        }.buildString()
        val payload = buildJsonObject {
            put("op", op)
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
            put("designSystem", designSystem)
        }
        val response = serverHttp.post(url) {
            if (authToken.isNotBlank()) {
                header(HttpHeaders.Authorization, "Bearer ${authToken.trim()}")
            }
            contentType(ContentType.Application.Json)
            setBody(payload.toString())
        }
        val body = response.bodyAsText()
        if (response.status.value !in 200..299) {
            error("HTTP ${response.status.value}: ${body.take(180)}")
        }
        json.parseToJsonElement(body) as JsonObject
    }

    suspend fun fetchAllowedCdnModule(rawUrl: String): ModuleFetchResponse {
        val initialUrl = rawUrl.trim()
        if (!isAllowedCdnUrl(initialUrl)) {
            return ModuleFetchResponse(
                ok = false,
                status = 403,
                error = "Blocked disallowed module origin: $initialUrl",
            )
        }
        moduleCacheMutex.withLock {
            moduleCache[initialUrl]?.let { return it }
        }
        try {
            var currentUrl = initialUrl
            var hops = 0
            while (true) {
                val step: CdnFetchStep = cdnHttp.prepareGet(currentUrl) {
                    header(HttpHeaders.Accept, "application/javascript, text/javascript, */*;q=0.1")
                }.execute { response ->
                    val code = response.status.value
                    if (code in setOf(301, 302, 303, 307, 308)) {
                        if (hops >= MAX_CDN_REDIRECTS) {
                            return@execute CdnFetchStep.Done(
                                ModuleFetchResponse(
                                    ok = false,
                                    status = 403,
                                    finalUrl = currentUrl,
                                    error = "Too many CDN redirects (>$MAX_CDN_REDIRECTS)",
                                ),
                            )
                        }
                        val location = response.headers[HttpHeaders.Location]?.trim()
                        if (location.isNullOrEmpty()) {
                            return@execute CdnFetchStep.Done(
                                ModuleFetchResponse(
                                    ok = false,
                                    status = 502,
                                    finalUrl = currentUrl,
                                    error = "Redirect missing Location header",
                                ),
                            )
                        }
                        val nextUrl = resolveRedirectUrl(currentUrl, location)
                        if (nextUrl == null || !isAllowedCdnUrl(nextUrl)) {
                            return@execute CdnFetchStep.Done(
                                ModuleFetchResponse(
                                    ok = false,
                                    status = 403,
                                    finalUrl = currentUrl,
                                    error = "Blocked redirect to disallowed origin: ${nextUrl ?: location}",
                                ),
                            )
                        }
                        return@execute CdnFetchStep.Redirect(nextUrl)
                    }

                    if (code !in 200..299) {
                        return@execute CdnFetchStep.Done(
                            ModuleFetchResponse(
                                ok = false,
                                status = code,
                                finalUrl = currentUrl,
                                error = "HTTP $code",
                            ),
                        )
                    }

                    val contentTypeHeader = response.headers[HttpHeaders.ContentType] ?: ""
                    if (!isAllowedJsContentType(contentTypeHeader)) {
                        return@execute CdnFetchStep.Done(
                            ModuleFetchResponse(
                                ok = false,
                                status = 415,
                                contentType = contentTypeHeader,
                                finalUrl = currentUrl,
                                error = "Blocked non-JavaScript module Content-Type: $contentTypeHeader",
                            ),
                        )
                    }

                    val declaredLength = response.headers[HttpHeaders.ContentLength]?.toLongOrNull()
                    if (declaredLength != null && declaredLength > MAX_MODULE_BYTES) {
                        return@execute CdnFetchStep.Done(
                            ModuleFetchResponse(
                                ok = false,
                                status = 413,
                                finalUrl = currentUrl,
                                error = "Module exceeds 512 KiB limit ($declaredLength bytes)",
                            ),
                        )
                    }

                    // Stream strictly bounded UTF-8 bytes inside `prepareGet.execute` so Ktor never
                    // buffers unbounded upstream bodies into RAM before checking the 512 KiB limit.
                    val bytes = response.bodyAsChannel()
                        .readBuffer((MAX_MODULE_BYTES + 1).toLong())
                        .readByteArray()
                    if (bytes.size > MAX_MODULE_BYTES) {
                        return@execute CdnFetchStep.Done(
                            ModuleFetchResponse(
                                ok = false,
                                status = 413,
                                finalUrl = currentUrl,
                                error = "Module exceeds 512 KiB limit (>${MAX_MODULE_BYTES} bytes)",
                            ),
                        )
                    }

                    CdnFetchStep.Done(
                        ModuleFetchResponse(
                            ok = true,
                            status = code,
                            contentType = contentTypeHeader.ifBlank { "application/javascript" },
                            body = bytes.decodeToString(),
                            finalUrl = currentUrl,
                        ),
                    )
                }

                when (step) {
                    is CdnFetchStep.Redirect -> {
                        currentUrl = step.nextUrl
                        hops += 1
                    }
                    is CdnFetchStep.Done -> {
                        if (step.response.ok) {
                            moduleCacheMutex.withLock {
                                if (moduleCache.size >= 64) {
                                    val first = moduleCache.keys.firstOrNull()
                                    if (first != null) moduleCache.remove(first)
                                }
                                moduleCache[initialUrl] = step.response
                            }
                        }
                        return step.response
                    }
                }
            }
        } catch (t: Throwable) {
            return ModuleFetchResponse(
                ok = false,
                status = 0,
                error = t.message ?: "Network error fetching module",
            )
        }
    }

    fun close() {
        serverHttp.close()
        cdnHttp.close()
    }

    private sealed class CdnFetchStep {
        data class Redirect(val nextUrl: String) : CdnFetchStep()
        data class Done(val response: ModuleFetchResponse) : CdnFetchStep()
    }

    companion object {
        private const val MAX_MODULE_BYTES = 512 * 1024
        private const val MAX_CDN_REDIRECTS = 5
        private val ALLOWED_CDN_HOSTS = setOf("esm.sh", "cdn.jsdelivr.net")
        private val ALLOWED_JS_MIME_TYPES = setOf(
            "application/javascript",
            "text/javascript",
            "application/ecmascript",
            "text/ecmascript",
        )

        fun isAllowedCdnUrl(rawUrl: String): Boolean {
            if (rawUrl.isBlank()) return false
            if (rawUrl.any { it.code <= 0x1F || it.code == 0x7F || it == '\\' }) return false
            val parsed = runCatching { Url(rawUrl) }.getOrNull() ?: return false
            if (parsed.protocol != URLProtocol.HTTPS) return false
            if (parsed.user != null || parsed.password != null) return false
            if (parsed.specifiedPort != DEFAULT_PORT && parsed.specifiedPort != 443) return false
            if (parsed.host.lowercase() !in ALLOWED_CDN_HOSTS) return false
            if (parsed.encodedPath.isBlank() || parsed.encodedPath == "/") return false
            return true
        }

        internal fun isAllowedJsContentType(rawHeader: String): Boolean {
            val mime = rawHeader.substringBefore(';').trim().lowercase()
            return mime in ALLOWED_JS_MIME_TYPES
        }

        internal fun resolveRedirectUrl(baseUrl: String, location: String): String? = runCatching {
            val trimmed = location.trim()
            if (trimmed.any { it.code <= 0x1F || it.code == 0x7F || it == '\\' }) return null
            when {
                trimmed.startsWith("https://", ignoreCase = true) ||
                    trimmed.startsWith("http://", ignoreCase = true) -> Url(trimmed).toString()
                trimmed.startsWith("//") -> Url("https:$trimmed").toString()
                trimmed.startsWith("/") -> {
                    val base = Url(baseUrl)
                    URLBuilder().apply {
                        protocol = base.protocol
                        host = base.host
                        if (base.specifiedPort != DEFAULT_PORT) port = base.specifiedPort
                        takeFrom(trimmed)
                    }.buildString()
                }
                else -> {
                    val base = Url(baseUrl)
                    val dir = base.encodedPath.substringBeforeLast('/', "")
                    URLBuilder().apply {
                        protocol = base.protocol
                        host = base.host
                        if (base.specifiedPort != DEFAULT_PORT) port = base.specifiedPort
                        takeFrom("$dir/$trimmed")
                    }.buildString()
                }
            }
        }.getOrNull()
    }
}
