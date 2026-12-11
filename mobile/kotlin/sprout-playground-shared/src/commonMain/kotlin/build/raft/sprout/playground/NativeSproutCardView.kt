package build.raft.sprout.playground

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import kotlinx.serialization.json.JsonObject

@Composable
expect fun NativeSproutCardView(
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
    modifier: Modifier = Modifier,
)

expect fun platformLogInfo(tag: String, message: String)
