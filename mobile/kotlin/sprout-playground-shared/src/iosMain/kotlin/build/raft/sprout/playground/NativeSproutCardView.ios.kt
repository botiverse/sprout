package build.raft.sprout.playground

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.ktor.client.HttpClient
import io.ktor.client.engine.darwin.Darwin
import kotlinx.serialization.json.JsonObject

actual fun createPlatformServerHttpClient(): HttpClient = HttpClient(Darwin) {
    engine {
        configureSession {
            HTTPCookieStorage = null
            HTTPShouldSetCookies = false
            URLCredentialStorage = null
        }
    }
}

actual fun createPlatformCdnHttpClient(): HttpClient = HttpClient(Darwin) {
    followRedirects = false
    engine {
        configureSession {
            HTTPCookieStorage = null
            HTTPShouldSetCookies = false
            URLCredentialStorage = null
            URLCache = null
        }
    }
}

actual fun platformLogInfo(tag: String, message: String) {
    println("[$tag] $message")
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
    Box(modifier = modifier.fillMaxWidth().padding(12.dp)) {
        Text("iOS WKWebView host ready for $cardKey ($designSystem)")
    }
}
