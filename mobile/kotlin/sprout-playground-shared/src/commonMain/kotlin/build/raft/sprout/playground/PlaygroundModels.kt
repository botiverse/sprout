package build.raft.sprout.playground

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

@Serializable
data class DemoSampleItem(
    val id: String,
    val title: String,
    val description: String = "",
    val designSystem: String = "pika",
    val source: String,
)

@Serializable
data class ServerChatMessage(
    val id: String,
    val role: String,
    val content: String = "",
    val designSystem: String? = null,
    val model: String? = null,
    val status: String? = null,
)

@Serializable
data class ServerChatThread(
    val id: String,
    val title: String = "Chat",
    val designSystem: String = "pika",
    val model: String? = null,
    val messages: List<ServerChatMessage> = emptyList(),
    val cardSnapshots: Map<String, JsonObject> = emptyMap(),
)

@Serializable
data class ServerStateResponse(
    val chats: List<ServerChatThread> = emptyList(),
    val activeChatId: String? = null,
)

enum class PlaygroundThemePreset(val id: String, val label: String) {
    JADE("default", "Jade"),
    MONO("mono", "Mono"),
    GLOW("glow", "Glow"),
    RAFT("raft", "Raft"),
    ;

    companion object {
        fun fromId(raw: String?): PlaygroundThemePreset =
            entries.firstOrNull { it.id.equals(raw?.trim(), ignoreCase = true) } ?: JADE
    }
}

data class ViewerActor(
    val actorId: String,
    val displayName: String,
    val isAuthor: Boolean,
    val isChannelMember: Boolean = true,
    val isAgent: Boolean = false,
) {
    companion object {
        val VIEWER_A = ViewerActor(actorId = "alice", displayName = "Alice (Author)", isAuthor = true)
        val VIEWER_B = ViewerActor(actorId = "bob", displayName = "Bob (Member)", isAuthor = false)
    }
}

data class CardDiagnostics(
    val cardId: String = "",
    val status: String = "loading",
    val nodeCount: Int = 0,
    val revision: Int = 0,
    val renderMs: Int = 0,
    val heightDp: Int = 180,
    val scrollableRectCount: Int = 0,
    val touchCaptureRectCount: Int = 0,
    val blockedEgressCount: Int = 0,
    val consoleErrors: List<String> = emptyList(),
    val rendererRecoveries: Int = 0,
    val errors: List<String> = emptyList(),
)

data class NativeSecretPrompt(
    val requestId: String,
    val fieldName: String,
    val label: String,
    val placeholder: String,
    val onSubmit: (plaintext: String) -> Unit,
    val onCancel: () -> Unit,
)

data class PlaygroundLaunchConfig(
    val sampleId: String? = null,
    val chatId: String? = null,
    val serverUrl: String = DEFAULT_SERVER_URL,
    val authToken: String = "",
    val themePreset: PlaygroundThemePreset = PlaygroundThemePreset.JADE,
    val isDark: Boolean = false,
    val dualViewer: Boolean = false,
    val autoStreamReplay: Boolean = false,
    val showDiagnostics: Boolean = true,
) {
    companion object {
        const val DEFAULT_SERVER_URL = "http://127.0.0.1:4186"
    }
}

sealed class MessageSegment {
    data class MarkdownText(val index: Int, val text: String) : MessageSegment()
    data class SproutCard(val index: Int, val source: String, val closed: Boolean) : MessageSegment()
}

private val SPROUT_INFO_RE = Regex("^(?:tsx\\s+sprout|jsx\\s+sprout|sprout|genui)(?:\\s|$)", RegexOption.IGNORE_CASE)
private val FENCE_OPEN_RE = Regex("^[ ]{0,3}(`{3,}|~{3,})([^\\r\\n]*)$")
private val FENCE_CLOSE_RE = Regex("^[ ]{0,3}(`{3,}|~{3,})[ \\t]*$")

private fun isClosingFence(line: String, fenceChar: Char, fenceLen: Int): Boolean {
    val m = FENCE_CLOSE_RE.matchEntire(line) ?: return false
    val run = m.groupValues[1]
    return run.isNotEmpty() && run[0] == fenceChar && run.length >= fenceLen
}

/**
 * CommonMark-compliant fenced block splitter matching `packages/playground/src/shared/parseMessage.ts`
 * so `surfaceId` (`"${messageId}-${segment.index}"`) matches the Playground server 1:1.
 */
fun parseMessageSegments(rawText: String): List<MessageSegment> {
    val text = rawText.replace("\r\n", "\n").replace("\r", "\n")
    if (text.isEmpty()) return emptyList()

    val lines = text.split("\n")
    val segments = mutableListOf<MessageSegment>()
    val textLines = mutableListOf<String>()

    fun flushText() {
        if (textLines.isEmpty()) return
        val joined = textLines.joinToString("\n")
        if (joined.isNotEmpty()) {
            segments.add(MessageSegment.MarkdownText(segments.size, joined))
        }
        textLines.clear()
    }

    var i = 0
    while (i < lines.size) {
        val line = lines[i]
        val openMatch = FENCE_OPEN_RE.matchEntire(line)
        if (openMatch == null) {
            textLines.add(line)
            i += 1
            continue
        }

        val fenceRun = openMatch.groupValues[1]
        val fenceChar = fenceRun[0]
        val fenceLen = fenceRun.length
        val info = openMatch.groupValues[2].trim()

        if (fenceChar == '`' && info.contains('`')) {
            textLines.add(line)
            i += 1
            continue
        }

        if (SPROUT_INFO_RE.containsMatchIn(info)) {
            flushText()
            val codeLines = mutableListOf<String>()
            var closed = false
            i += 1
            while (i < lines.size) {
                val inner = lines[i]
                if (isClosingFence(inner, fenceChar, fenceLen)) {
                    closed = true
                    i += 1
                    break
                }
                codeLines.add(inner)
                i += 1
            }
            segments.add(
                MessageSegment.SproutCard(
                    index = segments.size,
                    source = codeLines.joinToString("\n"),
                    closed = closed,
                ),
            )
        } else {
            // Non-sprout code fence: keep verbatim inside Markdown text so nested ```sprout is ignored
            textLines.add(line)
            i += 1
            while (i < lines.size) {
                val inner = lines[i]
                textLines.add(inner)
                i += 1
                if (isClosingFence(inner, fenceChar, fenceLen)) {
                    break
                }
            }
        }
    }
    flushText()
    return segments
}
