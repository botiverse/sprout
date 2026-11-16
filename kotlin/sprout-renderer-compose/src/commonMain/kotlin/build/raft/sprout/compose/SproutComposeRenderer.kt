package build.raft.sprout.compose

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.raft.sprout.protocol.DiagnosticOrigin
import build.raft.sprout.protocol.NOTICE_TYPE
import build.raft.sprout.protocol.NodeKind
import build.raft.sprout.protocol.PortableV6Spec
import build.raft.sprout.protocol.ProtocolDiagnostic
import build.raft.sprout.protocol.SurfaceFrame
import build.raft.sprout.protocol.TreeNode
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlin.math.min

/**
 * Unforgeable host-minted user-gesture token (v5 §6 & §7).
 * Minted ONLY inside authentic Compose pointer/keyboard/input callbacks; guest JS cannot construct one.
 */
class SproutGestureToken internal constructor(
    val surfaceId: String?,
    val runtimeEpoch: Long,
    val frameRevision: Long,
    val nodeId: String,
    val eventName: String,
)

data class SproutDispatchedEvent(
    val surfaceId: String?,
    val runtimeEpoch: Long,
    val frameRevision: Long,
    val nodeId: String,
    val eventName: String,
    val arguments: JsonArray,
    val gestureToken: SproutGestureToken,
)

private val LocalSproutTextStyle = compositionLocalOf {
    TextStyle(fontSize = 14.sp, color = Color(0xFF1F2933))
}

private val LocalSproutInteractionEnabled = compositionLocalOf { true }

class SproutComponentScope(
    val element: TreeNode.Element,
    val frame: SurfaceFrame,
    val interactionEnabled: Boolean,
    private val onEvent: (SproutDispatchedEvent) -> Unit,
    val onOpenLinkRequest: ((String) -> Unit)?,
    val onDiagnostic: (ProtocolDiagnostic) -> Unit = {},
    val renderChildren: @Composable () -> Unit,
) {
    val props: JsonObject get() = element.props

    fun stringProp(name: String, default: String = ""): String =
        (props[name] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: default

    fun boolProp(name: String, default: Boolean = false): Boolean =
        (props[name] as? JsonPrimitive)?.booleanOrNull ?: default

    fun doubleProp(name: String, default: Double = 0.0): Double =
        (props[name] as? JsonPrimitive)?.doubleOrNull ?: default

    fun textChildrenJoined(): String =
        element.children.filterIsInstance<TreeNode.Text>().joinToString("") { it.text }

    fun hasEvent(eventName: String): Boolean = interactionEnabled && eventName in element.events

    fun emitUserEvent(eventName: String, arguments: JsonArray = JsonArray(emptyList())) {
        if (!interactionEnabled || eventName !in element.events) return
        val token = SproutGestureToken(
            surfaceId = frame.surfaceId,
            runtimeEpoch = frame.runtimeEpoch,
            frameRevision = frame.frameRevision,
            nodeId = element.id,
            eventName = eventName,
        )
        onEvent(
            SproutDispatchedEvent(
                surfaceId = frame.surfaceId,
                runtimeEpoch = frame.runtimeEpoch,
                frameRevision = frame.frameRevision,
                nodeId = element.id,
                eventName = eventName,
                arguments = arguments,
                gestureToken = token,
            ),
        )
    }
}

typealias SproutComposableRenderer = @Composable SproutComponentScope.() -> Unit

class SproutComponentRegistry(
    val entries: Map<String, SproutComposableRenderer>,
) {
    operator fun get(type: String): SproutComposableRenderer? = entries[type]

    operator fun plus(other: SproutComponentRegistry): SproutComponentRegistry =
        SproutComponentRegistry(entries + other.entries)
}

class SproutRegistryBuilder {
    private val map = LinkedHashMap<String, SproutComposableRenderer>()

    fun component(name: String, render: SproutComposableRenderer) {
        require(name !in map) { "Duplicate component '$name' in SproutComponentRegistry" }
        map[name] = render
    }

    internal fun build(): SproutComponentRegistry = SproutComponentRegistry(map.toMap())
}

fun sproutComponentRegistry(block: SproutRegistryBuilder.() -> Unit): SproutComponentRegistry =
    SproutRegistryBuilder().apply(block).build()

/**
 * Trusted host provenance frame (v5 §7 & §9):
 * - Enforces `Modifier.clipToBounds()` layout containment so guest trees cannot overflow or spoof surrounding chat UI.
 * - Renders host-owned provenance header & streaming indicator outside guest control.
 */
@Composable
fun SproutHostFrame(
    frame: SurfaceFrame,
    registry: SproutComponentRegistry = defaultSproutComposeRegistry,
    provenanceLabel: String = "Interactive UI",
    isStreaming: Boolean = false,
    interactionEnabled: Boolean = true,
    maxContentHeight: Dp? = null,
    onEvent: (SproutDispatchedEvent) -> Unit = {},
    onOpenLinkRequest: ((String) -> Unit)? = null,
    onDiagnostic: (ProtocolDiagnostic) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val scrollState = rememberScrollState()
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .border(1.dp, Color(0xFFD6DCE5), RoundedCornerShape(12.dp))
            .background(Color(0xFFFFFFFF))
            .clipToBounds()
            .testTag("sprout-host-frame:${frame.surfaceId ?: "anonymous"}"),
    ) {
        // Trusted host provenance bar (guest cannot hide or overwrite)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(Color(0xFFF5F7FA))
                .padding(horizontal = 12.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BasicText(
                text = provenanceLabel,
                style = TextStyle(fontSize = 11.sp, fontWeight = FontWeight.Medium, color = Color(0xFF52606D)),
                modifier = Modifier.testTag("sprout-provenance-label"),
            )
            if (!interactionEnabled) {
                BasicText(
                    text = "Read-only (paused)",
                    style = TextStyle(fontSize = 11.sp, fontWeight = FontWeight.Medium, color = Color(0xFFB45309)),
                    modifier = Modifier.testTag("sprout-paused-badge"),
                )
            } else if (isStreaming) {
                BasicText(
                    text = "Generating preview (local state only)…",
                    style = TextStyle(fontSize = 11.sp, color = Color(0xFF2563EB)),
                    modifier = Modifier.testTag("sprout-streaming-badge"),
                )
            }
        }

        val contentModifier = Modifier
            .fillMaxWidth()
            .let { base ->
                if (maxContentHeight != null) {
                    base.heightIn(max = maxContentHeight).verticalScroll(scrollState)
                } else {
                    base
                }
            }
            .clipToBounds()
            .padding(12.dp)

        Box(modifier = contentModifier) {
            SproutComposeRenderer(
                frame = frame,
                registry = registry,
                interactionEnabled = interactionEnabled,
                onEvent = onEvent,
                onOpenLinkRequest = onOpenLinkRequest,
                onDiagnostic = onDiagnostic,
            )
        }
    }
}

/**
 * Core Compose renderer over a validated `SurfaceFrame` (`compose.runtime` + `compose.foundation` + `compose.ui`, zero Material coupling).
 */
@Composable
fun SproutComposeRenderer(
    frame: SurfaceFrame,
    registry: SproutComponentRegistry = defaultSproutComposeRegistry,
    interactionEnabled: Boolean = true,
    onEvent: (SproutDispatchedEvent) -> Unit = {},
    onOpenLinkRequest: ((String) -> Unit)? = null,
    onDiagnostic: (ProtocolDiagnostic) -> Unit = {},
) {
    val gatedOnEvent: (SproutDispatchedEvent) -> Unit = { ev ->
        if (interactionEnabled) onEvent(ev)
    }
    CompositionLocalProvider(LocalSproutInteractionEnabled provides interactionEnabled) {
        Column(
            modifier = Modifier.fillMaxWidth().clipToBounds(),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            RenderNodeList(
                nodes = frame.root,
                frame = frame,
                registry = registry,
                onEvent = gatedOnEvent,
                onOpenLinkRequest = if (interactionEnabled) onOpenLinkRequest else null,
                onDiagnostic = onDiagnostic,
            )
        }
    }
}

private fun isInlineTextRunNode(node: TreeNode): Boolean = when (node) {
    is TreeNode.Text -> true
    is TreeNode.Element -> node.kind == NodeKind.PRIMITIVE && node.type == "span" && "click" !in node.events
}

@Composable
private fun RenderNodeList(
    nodes: List<TreeNode>,
    frame: SurfaceFrame,
    registry: SproutComponentRegistry,
    onEvent: (SproutDispatchedEvent) -> Unit,
    onOpenLinkRequest: ((String) -> Unit)?,
    onDiagnostic: (ProtocolDiagnostic) -> Unit,
) {
    val inheritedTextStyle = LocalSproutTextStyle.current
    var i = 0
    while (i < nodes.size) {
        val node = nodes[i]
        if (isInlineTextRunNode(node)) {
            val runStart = i
            val runNodes = ArrayList<TreeNode>()
            while (i < nodes.size && isInlineTextRunNode(nodes[i])) {
                runNodes.add(nodes[i])
                i++
            }
            val annotated = buildInlineAnnotatedRun(runNodes, inheritedTextStyle)
            if (annotated.isNotEmpty()) {
                key("inline-run:$runStart:${annotated.text.hashCode()}") {
                    BasicText(
                        text = annotated,
                        style = inheritedTextStyle,
                    )
                }
            }
            continue
        }
        if (node is TreeNode.Element) {
            key(node.id) {
                RenderElement(
                    element = node,
                    frame = frame,
                    registry = registry,
                    onEvent = onEvent,
                    onOpenLinkRequest = onOpenLinkRequest,
                    onDiagnostic = onDiagnostic,
                )
            }
        }
        i++
    }
}

private fun buildInlineAnnotatedRun(nodes: List<TreeNode>, baseStyle: TextStyle) = buildAnnotatedString {
    fun appendInline(list: List<TreeNode>, activeColor: Color) {
        for (item in list) {
            when (item) {
                is TreeNode.Text -> append(item.text)
                is TreeNode.Element -> {
                    val hidden = (item.props["hidden"] as? JsonPrimitive)?.booleanOrNull == true
                    val styleObj = item.props["style"] as? JsonObject
                    val displayNone = (styleObj?.get("display") as? JsonPrimitive)?.content == "none"
                    if (hidden || displayNone) continue
                    val spanColor = parsePaintColor((styleObj?.get("color") as? JsonPrimitive)?.content, activeColor) ?: activeColor
                    val spanStyle = extractSpanStyle(styleObj, activeColor)
                    if (spanStyle != null) {
                        withStyle(spanStyle) {
                            appendInline(item.children, spanColor)
                        }
                    } else {
                        appendInline(item.children, spanColor)
                    }
                }
            }
        }
    }
    appendInline(nodes, baseStyle.color)
}

private fun extractSpanStyle(styleObj: JsonObject?, currentColor: Color): SpanStyle? {
    if (styleObj == null || styleObj.isEmpty()) return null
    val color = parsePaintColor((styleObj["color"] as? JsonPrimitive)?.content, currentColor)
    val fontSize = (styleObj["fontSize"] as? JsonPrimitive)?.doubleOrNull?.sp
    val fontWeight = parseFontWeight(styleObj["fontWeight"])
    val fontStyle = when ((styleObj["fontStyle"] as? JsonPrimitive)?.content) {
        "italic" -> FontStyle.Italic
        "normal" -> FontStyle.Normal
        else -> null
    }
    val textDeco = when ((styleObj["textDecoration"] as? JsonPrimitive)?.content) {
        "underline" -> TextDecoration.Underline
        "line-through" -> TextDecoration.LineThrough
        "none" -> TextDecoration.None
        else -> null
    }
    return SpanStyle(
        color = color ?: Color.Unspecified,
        fontSize = fontSize ?: androidx.compose.ui.unit.TextUnit.Unspecified,
        fontWeight = fontWeight,
        fontStyle = fontStyle,
        textDecoration = textDeco,
    )
}

private fun mergeBoxTextStyle(base: TextStyle, styleObj: JsonObject?): TextStyle {
    if (styleObj == null || styleObj.isEmpty()) return base
    val nextColor = parsePaintColor((styleObj["color"] as? JsonPrimitive)?.content, base.color) ?: base.color
    val fontSize = (styleObj["fontSize"] as? JsonPrimitive)?.doubleOrNull?.sp ?: base.fontSize
    val lineHeight = (styleObj["lineHeight"] as? JsonPrimitive)?.doubleOrNull?.sp ?: base.lineHeight
    val fontWeight = parseFontWeight(styleObj["fontWeight"]) ?: base.fontWeight
    val fontStyle = when ((styleObj["fontStyle"] as? JsonPrimitive)?.content) {
        "italic" -> FontStyle.Italic
        "normal" -> FontStyle.Normal
        else -> base.fontStyle
    }
    val textDeco = when ((styleObj["textDecoration"] as? JsonPrimitive)?.content) {
        "underline" -> TextDecoration.Underline
        "line-through" -> TextDecoration.LineThrough
        "none" -> TextDecoration.None
        else -> base.textDecoration
    }
    val textAlign = when ((styleObj["textAlign"] as? JsonPrimitive)?.content) {
        "start" -> TextAlign.Start
        "center" -> TextAlign.Center
        "end" -> TextAlign.End
        else -> base.textAlign
    }
    return base.copy(
        color = nextColor,
        fontSize = fontSize,
        lineHeight = lineHeight,
        fontWeight = fontWeight,
        fontStyle = fontStyle,
        textDecoration = textDeco,
        textAlign = textAlign,
    )
}

private fun parseFontWeight(el: JsonElement?): FontWeight? {
    val prim = el as? JsonPrimitive ?: return null
    if (prim.isString) {
        return when (prim.content) {
            "bold" -> FontWeight.Bold
            "normal" -> FontWeight.Normal
            else -> prim.content.toIntOrNull()?.takeIf { it in 100..900 }?.let { FontWeight(it) }
        }
    }
    return prim.intOrNull?.takeIf { it in 100..900 }?.let { FontWeight(it) }
}

@Composable
private fun RenderElement(
    element: TreeNode.Element,
    frame: SurfaceFrame,
    registry: SproutComponentRegistry,
    onEvent: (SproutDispatchedEvent) -> Unit,
    onOpenLinkRequest: ((String) -> Unit)?,
    onDiagnostic: (ProtocolDiagnostic) -> Unit,
) {
    // 1. Validator/session reserved `$notice` node (v5 §14 Decision 11)
    if (element.type == NOTICE_TYPE) {
        val code = (element.props["code"] as? JsonPrimitive)?.content ?: "UNSUPPORTED_CAPABILITY"
        val fallback = element.children.filterIsInstance<TreeNode.Text>().joinToString("") { it.text }
            .ifBlank { "Unsupported UI element ($code)" }
        NoticeFallbackBox(nodeId = element.id, code = code, message = fallback)
        return
    }

    when (element.kind) {
        NodeKind.HTML -> {
            // Kotlin native renderer does NOT guess or silently drop Web-only `h` elements (v5 §14 Decision 2 & 11)!
            val msg = "<${element.type}> requires Web HTML extension (web-open/1) and is not supported on native Compose"
            LaunchedEffect(element.id, element.type, frame.frameRevision) {
                onDiagnostic(
                    ProtocolDiagnostic(
                        code = "UNSUPPORTED_CAPABILITY",
                        phase = "render",
                        message = msg,
                        nodeId = element.id,
                        origin = DiagnosticOrigin.HOST,
                    ),
                )
            }
            NoticeFallbackBox(nodeId = element.id, code = "UNSUPPORTED_CAPABILITY", message = msg)
        }

        NodeKind.PRIMITIVE -> {
            RenderPortablePrimitive(
                element = element,
                frame = frame,
                registry = registry,
                onEvent = onEvent,
                onOpenLinkRequest = onOpenLinkRequest,
                onDiagnostic = onDiagnostic,
            )
        }

        NodeKind.COMPONENT -> {
            val comp = registry[element.type]
            if (comp == null) {
                val msg = "Component <${element.type}> is not implemented in this host registry"
                LaunchedEffect(element.id, element.type, frame.frameRevision) {
                    onDiagnostic(
                        ProtocolDiagnostic(
                            code = "UNSUPPORTED_CAPABILITY",
                            phase = "render",
                            message = msg,
                            nodeId = element.id,
                            origin = DiagnosticOrigin.HOST,
                        ),
                    )
                }
                NoticeFallbackBox(nodeId = element.id, code = "UNSUPPORTED_CAPABILITY", message = msg)
                return
            }
            val scope = SproutComponentScope(
                element = element,
                frame = frame,
                interactionEnabled = LocalSproutInteractionEnabled.current,
                onEvent = onEvent,
                onOpenLinkRequest = onOpenLinkRequest,
                onDiagnostic = onDiagnostic,
                renderChildren = {
                    RenderNodeList(
                        nodes = element.children,
                        frame = frame,
                        registry = registry,
                        onEvent = onEvent,
                        onOpenLinkRequest = onOpenLinkRequest,
                        onDiagnostic = onDiagnostic,
                    )
                },
            )
            comp.invoke(scope)
        }
    }
}

@Composable
private fun NoticeFallbackBox(nodeId: String, code: String, message: String) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .border(1.dp, Color(0xFFF59E0B), RoundedCornerShape(8.dp))
            .background(Color(0xFFFFFBEB))
            .padding(horizontal = 10.dp, vertical = 8.dp)
            .testTag("sprout-notice:$nodeId"),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        BasicText(
            text = "[$code]",
            style = TextStyle(fontSize = 11.sp, fontWeight = FontWeight.Bold, color = Color(0xFFB45309)),
        )
        BasicText(
            text = message,
            style = TextStyle(fontSize = 12.sp, color = Color(0xFF92400E)),
        )
    }
}

/**
 * IME-safe controlled text field (v5 §7 & §12):
 * - Preserves active native IME `composition` (`value.composition != null`) and cursor selection across
 *   synchronous guest re-renders; only reconciles external controlled `value` when IME composition finishes!
 */
@Composable
fun ImeSafeTextField(
    controlledValue: String,
    nodeId: String,
    enabled: Boolean = true,
    placeholder: String = "",
    onValueCommitted: (String) -> Unit,
    /** Testing/platform hook allowing unit tests to inject raw `TextFieldValue` with active `composition` ranges. */
    externalValueState: androidx.compose.runtime.MutableState<TextFieldValue>? = null,
) {
    val internalState = externalValueState ?: remember(nodeId) {
        mutableStateOf(TextFieldValue(text = controlledValue, selection = TextRange(controlledValue.length)))
    }
    var tfv by internalState

    // Sync guest controlled value ONLY when no active IME preedit composition is in flight!
    if (tfv.composition == null && tfv.text != controlledValue) {
        val clampedCursor = tfv.selection.end.coerceIn(0, controlledValue.length)
        tfv = TextFieldValue(text = controlledValue, selection = TextRange(clampedCursor))
    }

    BasicTextField(
        value = tfv,
        enabled = enabled,
        onValueChange = { next ->
            tfv = next
            if (next.composition == null) {
                onValueCommitted(next.text)
            }
        },
        textStyle = TextStyle(fontSize = 14.sp, color = Color(0xFF111827)),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(6.dp))
            .border(1.dp, Color(0xFFCBD5E1), RoundedCornerShape(6.dp))
            .background(if (enabled) Color(0xFFFFFFFF) else Color(0xFFF1F5F9))
            .padding(horizontal = 10.dp, vertical = 8.dp)
            .testTag("sprout-input:$nodeId"),
        decorationBox = { innerTextField ->
            Box {
                if (tfv.text.isEmpty() && placeholder.isNotEmpty()) {
                    BasicText(placeholder, style = TextStyle(fontSize = 14.sp, color = Color(0xFF94A3B8)))
                }
                innerTextField()
            }
        },
    )
}

// ---- Portable Primitives (`portable-primitives/1`: div, span, svg, path, circle, rect, g, text, linearGradient, stop) ----

@Composable
private fun RenderPortablePrimitive(
    element: TreeNode.Element,
    frame: SurfaceFrame,
    registry: SproutComponentRegistry,
    onEvent: (SproutDispatchedEvent) -> Unit,
    onOpenLinkRequest: ((String) -> Unit)?,
    onDiagnostic: (ProtocolDiagnostic) -> Unit,
) {
    val interactionEnabled = LocalSproutInteractionEnabled.current
    when (element.type) {
        "div", "span" -> {
            val props = element.props
            if ((props["hidden"] as? JsonPrimitive)?.booleanOrNull == true) return
            val styleObj = props["style"] as? JsonObject
            if ((styleObj?.get("display") as? JsonPrimitive)?.content == "none") return

            val ariaLabel = (props["ariaLabel"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            val inheritedTextStyle = LocalSproutTextStyle.current
            val mergedTextStyle = mergeBoxTextStyle(inheritedTextStyle, styleObj)

            val direction = (styleObj?.get("flexDirection") as? JsonPrimitive)?.content
                ?: (props["direction"] as? JsonPrimitive)?.content
                ?: if (element.type == "span") "row" else "column"
            val alignItems = (styleObj?.get("alignItems") as? JsonPrimitive)?.content ?: "stretch"
            val justifyContent = (styleObj?.get("justifyContent") as? JsonPrimitive)?.content ?: "start"

            val gapVal = (styleObj?.get("gap") as? JsonPrimitive)?.doubleOrNull
                ?: (props["gap"] as? JsonPrimitive)?.doubleOrNull
                ?: 0.0
            val gap = gapVal.dp

            val padAll = (styleObj?.get("padding") as? JsonPrimitive)?.doubleOrNull
                ?: (props["padding"] as? JsonPrimitive)?.doubleOrNull
                ?: 0.0
            val padHFallback = (props["paddingHorizontal"] as? JsonPrimitive)?.doubleOrNull ?: padAll
            val padVFallback = (props["paddingVertical"] as? JsonPrimitive)?.doubleOrNull ?: padAll
            val padLeft = ((styleObj?.get("paddingLeft") as? JsonPrimitive)?.doubleOrNull ?: padHFallback).dp
            val padRight = ((styleObj?.get("paddingRight") as? JsonPrimitive)?.doubleOrNull ?: padHFallback).dp
            val padTop = ((styleObj?.get("paddingTop") as? JsonPrimitive)?.doubleOrNull ?: padVFallback).dp
            val padBottom = ((styleObj?.get("paddingBottom") as? JsonPrimitive)?.doubleOrNull ?: padVFallback).dp

            val radius = (
                (styleObj?.get("borderRadius") as? JsonPrimitive)?.doubleOrNull
                    ?: (props["borderRadius"] as? JsonPrimitive)?.doubleOrNull
                    ?: 0.0
                ).dp
            val opacity = (
                (styleObj?.get("opacity") as? JsonPrimitive)?.doubleOrNull
                    ?: (props["opacity"] as? JsonPrimitive)?.doubleOrNull
                    ?: 1.0
                ).toFloat().coerceIn(0f, 1f)

            val bgRaw = (styleObj?.get("backgroundColor") as? JsonPrimitive)?.content
                ?: (props["background"] as? JsonPrimitive)?.content
            val borderColRaw = (styleObj?.get("borderColor") as? JsonPrimitive)?.content
                ?: (props["borderColor"] as? JsonPrimitive)?.content
            val bg = parsePaintColor(bgRaw, mergedTextStyle.color)
            val borderCol = parsePaintColor(borderColRaw, mergedTextStyle.color)
            val borderW = (
                (styleObj?.get("borderWidth") as? JsonPrimitive)?.doubleOrNull
                    ?: (props["borderWidth"] as? JsonPrimitive)?.doubleOrNull
                    ?: 0.0
                ).dp

            val widthDp = ((styleObj?.get("width") as? JsonPrimitive)?.doubleOrNull ?: (props["width"] as? JsonPrimitive)?.doubleOrNull)?.dp
            val heightDp = ((styleObj?.get("height") as? JsonPrimitive)?.doubleOrNull ?: (props["height"] as? JsonPrimitive)?.doubleOrNull)?.dp
            val minWidthDp = (styleObj?.get("minWidth") as? JsonPrimitive)?.doubleOrNull?.dp
            val maxWidthDp = (styleObj?.get("maxWidth") as? JsonPrimitive)?.doubleOrNull?.dp
            val minHeightDp = (styleObj?.get("minHeight") as? JsonPrimitive)?.doubleOrNull?.dp
            val maxHeightDp = (styleObj?.get("maxHeight") as? JsonPrimitive)?.doubleOrNull?.dp

            var mod: Modifier = Modifier.testTag("sprout-node:${element.id}").alpha(opacity)
            if (!ariaLabel.isNullOrBlank()) {
                mod = mod.semantics { contentDescription = ariaLabel }
            }
            if (widthDp != null) mod = mod.width(widthDp)
            if (heightDp != null) mod = mod.height(heightDp)
            if (minWidthDp != null || maxWidthDp != null) {
                mod = mod.widthIn(min = minWidthDp ?: Dp.Unspecified, max = maxWidthDp ?: Dp.Unspecified)
            }
            if (minHeightDp != null || maxHeightDp != null) {
                mod = mod.heightIn(min = minHeightDp ?: Dp.Unspecified, max = maxHeightDp ?: Dp.Unspecified)
            }
            if (radius > 0.dp) mod = mod.clip(RoundedCornerShape(radius))
            if (bg != null) mod = mod.background(bg)
            if (borderCol != null && borderW > 0.dp) mod = mod.border(borderW, borderCol, RoundedCornerShape(radius))
            if (interactionEnabled && "click" in element.events) {
                mod = mod.semantics { role = Role.Button }.clickable {
                    val token = SproutGestureToken(frame.surfaceId, frame.runtimeEpoch, frame.frameRevision, element.id, "click")
                    onEvent(SproutDispatchedEvent(frame.surfaceId, frame.runtimeEpoch, frame.frameRevision, element.id, "click", JsonArray(emptyList()), token))
                }
            }
            mod = mod.padding(start = padLeft, top = padTop, end = padRight, bottom = padBottom)

            CompositionLocalProvider(LocalSproutTextStyle provides mergedTextStyle) {
                if (direction == "row") {
                    val hArrange: Arrangement.Horizontal = when (justifyContent) {
                        "space-between" -> Arrangement.SpaceBetween
                        "center" -> Arrangement.spacedBy(gap, Alignment.CenterHorizontally)
                        "end" -> Arrangement.spacedBy(gap, Alignment.End)
                        else -> Arrangement.spacedBy(gap, Alignment.Start)
                    }
                    val vAlign: Alignment.Vertical = when (alignItems) {
                        "start" -> Alignment.Top
                        "end" -> Alignment.Bottom
                        else -> Alignment.CenterVertically
                    }
                    Row(
                        modifier = mod,
                        horizontalArrangement = hArrange,
                        verticalAlignment = vAlign,
                    ) {
                        RenderNodeList(element.children, frame, registry, onEvent, onOpenLinkRequest, onDiagnostic)
                    }
                } else {
                    val vArrange: Arrangement.Vertical = when (justifyContent) {
                        "space-between" -> Arrangement.SpaceBetween
                        "center" -> Arrangement.spacedBy(gap, Alignment.CenterVertically)
                        "end" -> Arrangement.spacedBy(gap, Alignment.Bottom)
                        else -> Arrangement.spacedBy(gap, Alignment.Top)
                    }
                    val hAlign: Alignment.Horizontal = when (alignItems) {
                        "center" -> Alignment.CenterHorizontally
                        "end" -> Alignment.End
                        else -> Alignment.Start
                    }
                    Column(
                        modifier = mod,
                        verticalArrangement = vArrange,
                        horizontalAlignment = hAlign,
                    ) {
                        RenderNodeList(element.children, frame, registry, onEvent, onOpenLinkRequest, onDiagnostic)
                    }
                }
            }
        }

        "svg" -> RenderPortableSvg(element, frame, interactionEnabled, onEvent)

        else -> {
            val msg = "Primitive <${element.type}> cannot appear outside <svg> or is unsupported"
            LaunchedEffect(element.id, element.type, frame.frameRevision) {
                onDiagnostic(ProtocolDiagnostic("UNSUPPORTED_CAPABILITY", "render", msg, nodeId = element.id, origin = DiagnosticOrigin.HOST))
            }
            NoticeFallbackBox(element.id, "UNSUPPORTED_CAPABILITY", msg)
        }
    }
}

@Composable
private fun RenderPortableSvg(
    svgEl: TreeNode.Element,
    frame: SurfaceFrame,
    interactionEnabled: Boolean,
    onEvent: (SproutDispatchedEvent) -> Unit,
) {
    if ((svgEl.props["hidden"] as? JsonPrimitive)?.booleanOrNull == true) return
    val currentColor = LocalSproutTextStyle.current.color
    val widthVal = parseSvgLengthPx(svgEl.props["width"], 160f)
    val heightVal = parseSvgLengthPx(svgEl.props["height"], 100f)
    val viewBoxNums = (svgEl.props["viewBox"] as? JsonPrimitive)?.content
        ?.trim()?.split(Regex("[\\s,]+"))?.mapNotNull { it.toDoubleOrNull() }
    val vbX = viewBoxNums?.getOrNull(0) ?: 0.0
    val vbY = viewBoxNums?.getOrNull(1) ?: 0.0
    val vbW = (viewBoxNums?.getOrNull(2) ?: widthVal.toDouble()).coerceAtLeast(1e-6)
    val vbH = (viewBoxNums?.getOrNull(3) ?: heightVal.toDouble()).coerceAtLeast(1e-6)
    val preserveAspectRatio = (svgEl.props["preserveAspectRatio"] as? JsonPrimitive)?.content ?: "xMidYMid meet"
    val svgOpacity = ((svgEl.props["opacity"] as? JsonPrimitive)?.doubleOrNull ?: 1.0).toFloat().coerceIn(0f, 1f)
    val ariaLabel = (svgEl.props["ariaLabel"] as? JsonPrimitive)?.content

    val gradients = remember(svgEl, currentColor) { collectLinearGradients(svgEl.children, currentColor) }

    var mod = Modifier
        .size(widthVal.dp, heightVal.dp)
        .alpha(svgOpacity)
        .clipToBounds()
        .testTag("sprout-svg:${svgEl.id}")
    if (!ariaLabel.isNullOrBlank()) {
        mod = mod.semantics { contentDescription = ariaLabel }
    }
    if (interactionEnabled && "click" in svgEl.events) {
        mod = mod.semantics { role = Role.Button }.clickable {
            val token = SproutGestureToken(frame.surfaceId, frame.runtimeEpoch, frame.frameRevision, svgEl.id, "click")
            onEvent(SproutDispatchedEvent(frame.surfaceId, frame.runtimeEpoch, frame.frameRevision, svgEl.id, "click", JsonArray(emptyList()), token))
        }
    }

    val inheritedFill = (svgEl.props["fill"] as? JsonPrimitive)?.content
    val inheritedStroke = (svgEl.props["stroke"] as? JsonPrimitive)?.content
    val inheritedStrokeW = (svgEl.props["strokeWidth"] as? JsonPrimitive)?.doubleOrNull ?: 1.0

    Canvas(modifier = mod) {
        val coords = if (preserveAspectRatio == "none") {
            val scaleX = size.width.toDouble() / vbW
            val scaleY = size.height.toDouble() / vbH
            doubleArrayOf(scaleX, scaleY, 0.0, 0.0)
        } else {
            val uniform = min(size.width.toDouble() / vbW, size.height.toDouble() / vbH)
            val offsetX = (size.width.toDouble() - vbW * uniform) * 0.5
            val offsetY = (size.height.toDouble() - vbH * uniform) * 0.5
            doubleArrayOf(uniform, uniform, offsetX, offsetY)
        }
        val sx = coords[0]
        val sy = coords[1]
        val ox = coords[2]
        val oy = coords[3]
        val rootMatrix = PortableV6Spec.Affine2D(
            a = sx,
            d = sy,
            e = ox - vbX * sx,
            f = oy - vbY * sy,
        )
        drawSvgChildren(
            nodes = svgEl.children,
            parentMatrix = rootMatrix,
            currentColor = currentColor,
            inheritedFill = inheritedFill,
            inheritedStroke = inheritedStroke,
            inheritedStrokeWidth = inheritedStrokeW,
            inheritedOpacity = 1.0,
            gradients = gradients,
        )
    }
}

private data class GradientDef(
    val stops: List<PortableV6Spec.ResolvedGradientStop>,
    val gradientUnits: String,
    val x1: String?,
    val y1: String?,
    val x2: String?,
    val y2: String?,
    val gradientTransform: PortableV6Spec.Affine2D,
)

private fun collectLinearGradients(nodes: List<TreeNode>, currentColor: Color): Map<String, GradientDef> {
    val map = LinkedHashMap<String, GradientDef>()
    // Spec v6 §15 Item 9b: only direct `<linearGradient>` children of `<svg>` define local gradients
    for (n in nodes) {
        if (n !is TreeNode.Element || n.type != "linearGradient") continue
        val id = (n.props["id"] as? JsonPrimitive)?.content ?: continue
        if (id.isEmpty()) continue
        val stops = n.children.filterIsInstance<TreeNode.Element>()
            .filter { it.type == "stop" }
            .map { stopEl ->
                val offPrim = stopEl.props["offset"] as? JsonPrimitive
                val frac = if (offPrim != null && offPrim.isString && offPrim.content.endsWith("%")) {
                    ((offPrim.content.dropLast(1).toDoubleOrNull() ?: 0.0) / 100.0).coerceIn(0.0, 1.0)
                } else {
                    (offPrim?.doubleOrNull ?: 0.0).coerceIn(0.0, 1.0)
                }
                val stopOpacity = ((stopEl.props["stopOpacity"] as? JsonPrimitive)?.doubleOrNull ?: 1.0).coerceIn(0.0, 1.0)
                val col = parsePaintColor((stopEl.props["stopColor"] as? JsonPrimitive)?.content, currentColor) ?: Color.Black
                val srgb = PortableV6Spec.SrgbRgba(
                    r = (col.red * 255f).toInt().coerceIn(0, 255),
                    g = (col.green * 255f).toInt().coerceIn(0, 255),
                    b = (col.blue * 255f).toInt().coerceIn(0, 255),
                    a = (col.alpha.toDouble() * stopOpacity).coerceIn(0.0, 1.0),
                )
                PortableV6Spec.ResolvedGradientStop(offset = frac, color = srgb)
            }
        val gradUnits = (n.props["gradientUnits"] as? JsonPrimitive)?.content ?: "objectBoundingBox"
        val gradMatrix = PortableV6Spec.parseSvgTransform(n.props["gradientTransform"])?.matrix ?: PortableV6Spec.Affine2D.IDENTITY
        map[id] = GradientDef(
            stops = stops,
            gradientUnits = gradUnits,
            x1 = (n.props["x1"] as? JsonPrimitive)?.content,
            y1 = (n.props["y1"] as? JsonPrimitive)?.content,
            x2 = (n.props["x2"] as? JsonPrimitive)?.content,
            y2 = (n.props["y2"] as? JsonPrimitive)?.content,
            gradientTransform = gradMatrix,
        )
    }
    return map
}

private fun buildPremulGradientBrush(
    grad: GradientDef,
    bboxX: Double,
    bboxY: Double,
    bboxW: Double,
    bboxH: Double,
    matrix: PortableV6Spec.Affine2D,
    alphaMul: Double,
): Brush? {
    if (grad.stops.isEmpty()) return null
    fun resolveCoord(raw: String?, defaultFrac: Double, origin: Double, span: Double): Double {
        if (raw == null) {
            return if (grad.gradientUnits == "userSpaceOnUse") defaultFrac else origin + defaultFrac * span
        }
        val isPct = raw.endsWith("%")
        val num = (if (isPct) raw.dropLast(1) else raw).toDoubleOrNull() ?: defaultFrac
        return if (grad.gradientUnits == "userSpaceOnUse") {
            if (isPct) origin + (num / 100.0) * span else num
        } else {
            val frac = if (isPct) num / 100.0 else num
            origin + frac * span
        }
    }
    val lx1 = resolveCoord(grad.x1, 0.0, bboxX, bboxW)
    val ly1 = resolveCoord(grad.y1, 0.0, bboxY, bboxH)
    val lx2 = resolveCoord(grad.x2, 1.0, bboxX, bboxW)
    val ly2 = resolveCoord(grad.y2, 0.0, bboxY, bboxH)
    val combined = matrix.times(grad.gradientTransform)
    val (sx1, sy1) = combined.mapPoint(lx1, ly1)
    val (sx2, sy2) = combined.mapPoint(lx2, ly2)

    if (grad.stops.size == 1) {
        val c = grad.stops[0].color
        val solid = Color(c.r, c.g, c.b, ((c.a * alphaMul) * 255.0).toInt().coerceIn(0, 255))
        return Brush.linearGradient(colors = listOf(solid, solid))
    }

    val sampleCount = 32
    val sampledStops = Array(sampleCount + 1) { idx ->
        val t = idx.toDouble() / sampleCount.toDouble()
        val c = PortableV6Spec.evalGradientSrgbPremul(grad.stops, t) ?: PortableV6Spec.SrgbRgba(0, 0, 0, 0.0)
        t.toFloat() to Color(c.r, c.g, c.b, ((c.a * alphaMul) * 255.0).toInt().coerceIn(0, 255))
    }
    val endOffset = if (kotlin.math.hypot(sx2 - sx1, sy2 - sy1) < 1e-4) {
        Offset((sx1 + 1.0).toFloat(), sy1.toFloat())
    } else {
        Offset(sx2.toFloat(), sy2.toFloat())
    }
    return Brush.linearGradient(
        colorStops = sampledStops,
        start = Offset(sx1.toFloat(), sy1.toFloat()),
        end = endOffset,
    )
}

private fun DrawScope.drawSvgChildren(
    nodes: List<TreeNode>,
    parentMatrix: PortableV6Spec.Affine2D,
    currentColor: Color,
    inheritedFill: String?,
    inheritedStroke: String?,
    inheritedStrokeWidth: Double,
    inheritedOpacity: Double,
    gradients: Map<String, GradientDef>,
) {
    for (n in nodes) {
        if (n !is TreeNode.Element || n.type == "linearGradient") continue
        val localTransform = PortableV6Spec.parseSvgTransform(n.props["transform"])?.matrix ?: PortableV6Spec.Affine2D.IDENTITY
        val matrix = parentMatrix.times(localTransform)
        val nodeOpacity = (inheritedOpacity * ((n.props["opacity"] as? JsonPrimitive)?.doubleOrNull ?: 1.0)).coerceIn(0.0, 1.0)
        val fillRaw = (n.props["fill"] as? JsonPrimitive)?.content ?: inheritedFill
        val strokeRaw = (n.props["stroke"] as? JsonPrimitive)?.content ?: inheritedStroke
        val strokeWidthRaw = (n.props["strokeWidth"] as? JsonPrimitive)?.doubleOrNull ?: inheritedStrokeWidth

        if (n.type == "g") {
            drawSvgChildren(
                nodes = n.children,
                parentMatrix = matrix,
                currentColor = currentColor,
                inheritedFill = fillRaw,
                inheritedStroke = strokeRaw,
                inheritedStrokeWidth = strokeWidthRaw,
                inheritedOpacity = nodeOpacity,
                gradients = gradients,
            )
            continue
        }

        val fillOpacity = (nodeOpacity * ((n.props["fillOpacity"] as? JsonPrimitive)?.doubleOrNull ?: 1.0)).coerceIn(0.0, 1.0)
        val strokeOpacity = (nodeOpacity * ((n.props["strokeOpacity"] as? JsonPrimitive)?.doubleOrNull ?: 1.0)).coerceIn(0.0, 1.0)
        val scaleApprox = kotlin.math.hypot(matrix.a, matrix.b).takeIf { it > 1e-6 } ?: 1.0
        val strokeW = (strokeWidthRaw * scaleApprox).toFloat()
        val strokeCap = when ((n.props["strokeLinecap"] as? JsonPrimitive)?.content) {
            "round" -> StrokeCap.Round
            "square" -> StrokeCap.Square
            else -> StrokeCap.Butt
        }
        val strokeJoin = when ((n.props["strokeLinejoin"] as? JsonPrimitive)?.content) {
            "round" -> StrokeJoin.Round
            "bevel" -> StrokeJoin.Bevel
            else -> StrokeJoin.Miter
        }
        val strokeStyle = Stroke(width = strokeW, cap = strokeCap, join = strokeJoin)

        val fillGradId = fillRaw?.takeIf { it.startsWith("url(#") && it.endsWith(")") }?.removePrefix("url(#")?.removeSuffix(")")
        val fillGrad = fillGradId?.let { gradients[it] }
        val fillColor = when {
            fillGradId != null -> null
            fillRaw == "none" -> null
            fillRaw == null -> Color.Black.copy(alpha = fillOpacity.toFloat())
            else -> parsePaintColor(fillRaw, currentColor)?.let { it.copy(alpha = (it.alpha * fillOpacity.toFloat()).coerceIn(0f, 1f)) }
        }

        val strokeGradId = strokeRaw?.takeIf { it.startsWith("url(#") && it.endsWith(")") }?.removePrefix("url(#")?.removeSuffix(")")
        val strokeGrad = strokeGradId?.let { gradients[it] }
        val strokeColor = when {
            strokeGradId != null -> null
            strokeRaw == null || strokeRaw == "none" -> null
            else -> parsePaintColor(strokeRaw, currentColor)?.let { it.copy(alpha = (it.alpha * strokeOpacity.toFloat()).coerceIn(0f, 1f)) }
        }

        when (n.type) {
            "rect" -> {
                val x = (n.props["x"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
                val y = (n.props["y"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
                val w = (n.props["width"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
                val h = (n.props["height"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
                if (w > 0.0 && h > 0.0) {
                    val rx = ((n.props["rx"] as? JsonPrimitive)?.doubleOrNull ?: 0.0).coerceAtMost(w * 0.5)
                    val ry = ((n.props["ry"] as? JsonPrimitive)?.doubleOrNull ?: rx).coerceAtMost(h * 0.5)
                    val rectPath = buildTransformedRectPath(x, y, w, h, rx, ry, matrix)
                    val fillBrush = fillGrad?.let { buildPremulGradientBrush(it, x, y, w, h, matrix, fillOpacity) }
                    if (fillBrush != null) drawPath(rectPath, brush = fillBrush)
                    else if (fillColor != null) drawPath(rectPath, color = fillColor)
                    val strokeBrush = strokeGrad?.let { buildPremulGradientBrush(it, x, y, w, h, matrix, strokeOpacity) }
                    if (strokeBrush != null && strokeW > 0f) drawPath(rectPath, brush = strokeBrush, style = strokeStyle)
                    else if (strokeColor != null && strokeW > 0f) drawPath(rectPath, color = strokeColor, style = strokeStyle)
                }
            }
            "circle" -> {
                val cx = (n.props["cx"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
                val cy = (n.props["cy"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
                val r = (n.props["r"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
                if (r > 0.0) {
                    val circlePath = buildTransformedRectPath(cx - r, cy - r, r * 2.0, r * 2.0, r, r, matrix)
                    val fillBrush = fillGrad?.let { buildPremulGradientBrush(it, cx - r, cy - r, r * 2.0, r * 2.0, matrix, fillOpacity) }
                    if (fillBrush != null) drawPath(circlePath, brush = fillBrush)
                    else if (fillColor != null) drawPath(circlePath, color = fillColor)
                    val strokeBrush = strokeGrad?.let { buildPremulGradientBrush(it, cx - r, cy - r, r * 2.0, r * 2.0, matrix, strokeOpacity) }
                    if (strokeBrush != null && strokeW > 0f) drawPath(circlePath, brush = strokeBrush, style = strokeStyle)
                    else if (strokeColor != null && strokeW > 0f) drawPath(circlePath, color = strokeColor, style = strokeStyle)
                }
            }
            "path" -> {
                val d = (n.props["d"] as? JsonPrimitive)?.content.orEmpty()
                val fillRule = if ((n.props["fillRule"] as? JsonPrimitive)?.content == "evenodd") {
                    PathFillType.EvenOdd
                } else {
                    PathFillType.NonZero
                }
                val parsed = parseSvgPathWithMatrix(d, matrix, fillRule)
                if (!parsed.path.isEmpty) {
                    val bw = (parsed.maxX - parsed.minX).coerceAtLeast(1e-6)
                    val bh = (parsed.maxY - parsed.minY).coerceAtLeast(1e-6)
                    val fillBrush = fillGrad?.let { buildPremulGradientBrush(it, parsed.minX, parsed.minY, bw, bh, matrix, fillOpacity) }
                    if (fillBrush != null) drawPath(parsed.path, brush = fillBrush)
                    else if (fillColor != null) drawPath(parsed.path, color = fillColor)
                    val strokeBrush = strokeGrad?.let { buildPremulGradientBrush(it, parsed.minX, parsed.minY, bw, bh, matrix, strokeOpacity) }
                    if (strokeBrush != null && strokeW > 0f) drawPath(parsed.path, brush = strokeBrush, style = strokeStyle)
                    else if (strokeColor != null && strokeW > 0f) drawPath(parsed.path, color = strokeColor, style = strokeStyle)
                }
            }
        }
    }
}

private fun buildTransformedRectPath(
    x: Double,
    y: Double,
    w: Double,
    h: Double,
    rx: Double,
    ry: Double,
    matrix: PortableV6Spec.Affine2D,
): Path {
    if (rx <= 1e-6 || ry <= 1e-6) {
        val p = Path()
        val (x0, y0) = matrix.mapPoint(x, y)
        val (x1, y1) = matrix.mapPoint(x + w, y)
        val (x2, y2) = matrix.mapPoint(x + w, y + h)
        val (x3, y3) = matrix.mapPoint(x, y + h)
        p.moveTo(x0.toFloat(), y0.toFloat())
        p.lineTo(x1.toFloat(), y1.toFloat())
        p.lineTo(x2.toFloat(), y2.toFloat())
        p.lineTo(x3.toFloat(), y3.toFloat())
        p.close()
        return p
    }
    val d = "M ${x + rx} $y L ${x + w - rx} $y A $rx $ry 0 0 1 ${x + w} ${y + ry} " +
        "L ${x + w} ${y + h - ry} A $rx $ry 0 0 1 ${x + w - rx} ${y + h} " +
        "L ${x + rx} ${y + h} A $rx $ry 0 0 1 $x ${y + h - ry} " +
        "L $x ${y + ry} A $rx $ry 0 0 1 ${x + rx} $y Z"
    return parseSvgPathWithMatrix(d, matrix, PathFillType.NonZero).path
}

private data class ParsedCanvasPath(
    val path: Path,
    val minX: Double,
    val minY: Double,
    val maxX: Double,
    val maxY: Double,
)

private fun parseSvgPathWithMatrix(
    d: String,
    matrix: PortableV6Spec.Affine2D,
    fillType: PathFillType,
): ParsedCanvasPath {
    val path = Path().apply { this.fillType = fillType }
    var minX = Double.POSITIVE_INFINITY
    var minY = Double.POSITIVE_INFINITY
    var maxX = Double.NEGATIVE_INFINITY
    var maxY = Double.NEGATIVE_INFINITY

    fun recordLocal(lx: Double, ly: Double): Pair<Float, Float> {
        if (lx < minX) minX = lx
        if (ly < minY) minY = ly
        if (lx > maxX) maxX = lx
        if (ly > maxY) maxY = ly
        val (tx, ty) = matrix.mapPoint(lx, ly)
        return tx.toFloat() to ty.toFloat()
    }

    val s = d.trim()
    var i = 0
    val n = s.length
    fun isCmd(c: Char): Boolean = c in "MmLlHhVvCcSsQqTtAaZz"
    fun skipSep() {
        var comma = false
        while (i < n) {
            val c = s[i]
            if (c == ' ' || c == '\t' || c == '\n' || c == '\r') i++
            else if (c == ',' && !comma) { comma = true; i++ }
            else break
        }
    }
    fun skipWs() {
        while (i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++
    }
    fun readNum(): Double? {
        skipSep()
        if (i >= n) return null
        val start = i
        if (s[i] == '+' || s[i] == '-') i++
        var digits = 0
        while (i < n && s[i] in '0'..'9') { i++; digits++ }
        if (i < n && s[i] == '.') {
            i++
            while (i < n && s[i] in '0'..'9') { i++; digits++ }
        }
        if (digits == 0) { i = start; return null }
        if (i < n && (s[i] == 'e' || s[i] == 'E')) {
            val ep = i; i++
            if (i < n && (s[i] == '+' || s[i] == '-')) i++
            var ed = 0
            while (i < n && s[i] in '0'..'9') { i++; ed++ }
            if (ed == 0) { i = ep; return null }
        }
        return s.substring(start, i).toDoubleOrNull()
    }
    fun readFlag(): Int? {
        skipSep()
        if (i >= n) return null
        return when (s[i]) {
            '0' -> { i++; 0 }
            '1' -> { i++; 1 }
            else -> null
        }
    }

    var curX = 0.0
    var curY = 0.0
    var startX = 0.0
    var startY = 0.0
    var lastCtrlX = 0.0
    var lastCtrlY = 0.0
    var lastCmd = ' '

    while (i < n) {
        skipWs()
        if (i >= n) break
        val rawCmd = s[i]
        if (!isCmd(rawCmd)) break
        i++
        if (rawCmd == 'Z' || rawCmd == 'z') {
            path.close()
            curX = startX
            curY = startY
            lastCtrlX = curX
            lastCtrlY = curY
            lastCmd = rawCmd
            continue
        }
        var cmd = rawCmd
        while (true) {
            skipWs()
            if (i >= n || isCmd(s[i])) break
            if (s[i] == ',') i++
            when (cmd) {
                'M', 'm' -> {
                    val nx = readNum() ?: break
                    val ny = readNum() ?: break
                    curX = if (cmd == 'm') curX + nx else nx
                    curY = if (cmd == 'm') curY + ny else ny
                    startX = curX; startY = curY
                    val (px, py) = recordLocal(curX, curY)
                    path.moveTo(px, py)
                    lastCtrlX = curX; lastCtrlY = curY
                    lastCmd = cmd
                    cmd = if (cmd == 'm') 'l' else 'L'
                }
                'L', 'l' -> {
                    val nx = readNum() ?: break
                    val ny = readNum() ?: break
                    curX = if (cmd == 'l') curX + nx else nx
                    curY = if (cmd == 'l') curY + ny else ny
                    val (px, py) = recordLocal(curX, curY)
                    path.lineTo(px, py)
                    lastCtrlX = curX; lastCtrlY = curY
                    lastCmd = cmd
                }
                'H', 'h' -> {
                    val nx = readNum() ?: break
                    curX = if (cmd == 'h') curX + nx else nx
                    val (px, py) = recordLocal(curX, curY)
                    path.lineTo(px, py)
                    lastCtrlX = curX; lastCtrlY = curY
                    lastCmd = cmd
                }
                'V', 'v' -> {
                    val ny = readNum() ?: break
                    curY = if (cmd == 'v') curY + ny else ny
                    val (px, py) = recordLocal(curX, curY)
                    path.lineTo(px, py)
                    lastCtrlX = curX; lastCtrlY = curY
                    lastCmd = cmd
                }
                'C', 'c' -> {
                    val x1 = (readNum() ?: break).let { if (cmd == 'c') curX + it else it }
                    val y1 = (readNum() ?: break).let { if (cmd == 'c') curY + it else it }
                    val x2 = (readNum() ?: break).let { if (cmd == 'c') curX + it else it }
                    val y2 = (readNum() ?: break).let { if (cmd == 'c') curY + it else it }
                    val x = (readNum() ?: break).let { if (cmd == 'c') curX + it else it }
                    val y = (readNum() ?: break).let { if (cmd == 'c') curY + it else it }
                    val (p1x, p1y) = recordLocal(x1, y1)
                    val (p2x, p2y) = recordLocal(x2, y2)
                    val (px, py) = recordLocal(x, y)
                    path.cubicTo(p1x, p1y, p2x, p2y, px, py)
                    curX = x; curY = y
                    lastCtrlX = x2; lastCtrlY = y2
                    lastCmd = cmd
                }
                'S', 's' -> {
                    val x1 = if (lastCmd in "CcSs") 2.0 * curX - lastCtrlX else curX
                    val y1 = if (lastCmd in "CcSs") 2.0 * curY - lastCtrlY else curY
                    val x2 = (readNum() ?: break).let { if (cmd == 's') curX + it else it }
                    val y2 = (readNum() ?: break).let { if (cmd == 's') curY + it else it }
                    val x = (readNum() ?: break).let { if (cmd == 's') curX + it else it }
                    val y = (readNum() ?: break).let { if (cmd == 's') curY + it else it }
                    val (p1x, p1y) = recordLocal(x1, y1)
                    val (p2x, p2y) = recordLocal(x2, y2)
                    val (px, py) = recordLocal(x, y)
                    path.cubicTo(p1x, p1y, p2x, p2y, px, py)
                    curX = x; curY = y
                    lastCtrlX = x2; lastCtrlY = y2
                    lastCmd = cmd
                }
                'Q', 'q' -> {
                    val x1 = (readNum() ?: break).let { if (cmd == 'q') curX + it else it }
                    val y1 = (readNum() ?: break).let { if (cmd == 'q') curY + it else it }
                    val x = (readNum() ?: break).let { if (cmd == 'q') curX + it else it }
                    val y = (readNum() ?: break).let { if (cmd == 'q') curY + it else it }
                    val (p1x, p1y) = recordLocal(x1, y1)
                    val (px, py) = recordLocal(x, y)
                    path.quadraticTo(p1x, p1y, px, py)
                    curX = x; curY = y
                    lastCtrlX = x1; lastCtrlY = y1
                    lastCmd = cmd
                }
                'T', 't' -> {
                    val x1 = if (lastCmd in "QqTt") 2.0 * curX - lastCtrlX else curX
                    val y1 = if (lastCmd in "QqTt") 2.0 * curY - lastCtrlY else curY
                    val x = (readNum() ?: break).let { if (cmd == 't') curX + it else it }
                    val y = (readNum() ?: break).let { if (cmd == 't') curY + it else it }
                    val (p1x, p1y) = recordLocal(x1, y1)
                    val (px, py) = recordLocal(x, y)
                    path.quadraticTo(p1x, p1y, px, py)
                    curX = x; curY = y
                    lastCtrlX = x1; lastCtrlY = y1
                    lastCmd = cmd
                }
                'A', 'a' -> {
                    val rx = readNum() ?: break
                    val ry = readNum() ?: break
                    val xRot = readNum() ?: break
                    val largeArc = readFlag() ?: break
                    val sweep = readFlag() ?: break
                    val x = (readNum() ?: break).let { if (cmd == 'a') curX + it else it }
                    val y = (readNum() ?: break).let { if (cmd == 'a') curY + it else it }
                    appendArcAsCubics(curX, curY, rx, ry, xRot, largeArc == 1, sweep == 1, x, y) { c1x, c1y, c2x, c2y, ex, ey ->
                        val (p1x, p1y) = recordLocal(c1x, c1y)
                        val (p2x, p2y) = recordLocal(c2x, c2y)
                        val (px, py) = recordLocal(ex, ey)
                        path.cubicTo(p1x, p1y, p2x, p2y, px, py)
                    }
                    curX = x; curY = y
                    lastCtrlX = curX; lastCtrlY = curY
                    lastCmd = cmd
                }
                else -> break
            }
        }
    }
    if (!minX.isFinite()) {
        minX = 0.0; minY = 0.0; maxX = 0.0; maxY = 0.0
    }
    return ParsedCanvasPath(path, minX, minY, maxX, maxY)
}

private fun appendArcAsCubics(
    x0: Double,
    y0: Double,
    rxIn: Double,
    ryIn: Double,
    xAxisRotDeg: Double,
    largeArc: Boolean,
    sweep: Boolean,
    x1: Double,
    y1: Double,
    emitCubic: (Double, Double, Double, Double, Double, Double) -> Unit,
) {
    if ((x0 == x1 && y0 == y1)) return
    var rx = kotlin.math.abs(rxIn)
    var ry = kotlin.math.abs(ryIn)
    if (rx < 1e-9 || ry < 1e-9) {
        emitCubic(x0, y0, x1, y1, x1, y1)
        return
    }
    val phi = xAxisRotDeg * kotlin.math.PI / 180.0
    val cosPhi = kotlin.math.cos(phi)
    val sinPhi = kotlin.math.sin(phi)
    val dx2 = (x0 - x1) * 0.5
    val dy2 = (y0 - y1) * 0.5
    val x1p = cosPhi * dx2 + sinPhi * dy2
    val y1p = -sinPhi * dx2 + cosPhi * dy2

    val lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
    if (lambda > 1.0) {
        val s = kotlin.math.sqrt(lambda)
        rx *= s
        ry *= s
    }
    val rxSq = rx * rx
    val rySq = ry * ry
    val x1pSq = x1p * x1p
    val y1pSq = y1p * y1p
    val num = (rxSq * rySq - rxSq * y1pSq - rySq * x1pSq).coerceAtLeast(0.0)
    val den = (rxSq * y1pSq + rySq * x1pSq).coerceAtLeast(1e-12)
    val sign = if (largeArc == sweep) -1.0 else 1.0
    val coef = sign * kotlin.math.sqrt(num / den)
    val cxp = coef * (rx * y1p / ry)
    val cyp = coef * (-ry * x1p / rx)
    val cx = cosPhi * cxp - sinPhi * cyp + (x0 + x1) * 0.5
    val cy = sinPhi * cxp + cosPhi * cyp + (y0 + y1) * 0.5

    fun vecAngle(ux: Double, uy: Double, vx: Double, vy: Double): Double {
        val dot = ux * vx + uy * vy
        val len = (kotlin.math.hypot(ux, uy) * kotlin.math.hypot(vx, vy)).coerceAtLeast(1e-12)
        val ang = kotlin.math.acos((dot / len).coerceIn(-1.0, 1.0))
        return if (ux * vy - uy * vx < 0.0) -ang else ang
    }

    val theta1 = vecAngle(1.0, 0.0, (x1p - cxp) / rx, (y1p - cyp) / ry)
    var dTheta = vecAngle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry)
    if (!sweep && dTheta > 0.0) dTheta -= 2.0 * kotlin.math.PI
    if (sweep && dTheta < 0.0) dTheta += 2.0 * kotlin.math.PI

    val segments = kotlin.math.ceil(kotlin.math.abs(dTheta) / (kotlin.math.PI * 0.5)).toInt().coerceAtLeast(1)
    val step = dTheta / segments
    val alpha = (4.0 / 3.0) * kotlin.math.tan(step * 0.25)

    for (seg in 0 until segments) {
        val t0 = theta1 + seg * step
        val t1 = t0 + step
        val cos0 = kotlin.math.cos(t0); val sin0 = kotlin.math.sin(t0)
        val cos1 = kotlin.math.cos(t1); val sin1 = kotlin.math.sin(t1)
        val e1x = cos0 - alpha * sin0; val e1y = sin0 + alpha * cos0
        val e2x = cos1 + alpha * sin1; val e2y = sin1 - alpha * cos1
        val c1x = cx + cosPhi * rx * e1x - sinPhi * ry * e1y
        val c1y = cy + sinPhi * rx * e1x + cosPhi * ry * e1y
        val c2x = cx + cosPhi * rx * e2x - sinPhi * ry * e2y
        val c2y = cy + sinPhi * rx * e2x + cosPhi * ry * e2y
        val ex = cx + cosPhi * rx * cos1 - sinPhi * ry * sin1
        val ey = cy + sinPhi * rx * cos1 + cosPhi * ry * sin1
        emitCubic(c1x, c1y, c2x, c2y, ex, ey)
    }
}

private fun parseSvgLengthPx(el: kotlinx.serialization.json.JsonElement?, defaultPx: Float): Float {
    val prim = el as? JsonPrimitive ?: return defaultPx
    if (!prim.isString) return prim.doubleOrNull?.toFloat() ?: defaultPx
    val clean = prim.content.trim().removeSuffix("px")
    return clean.toFloatOrNull() ?: defaultPx
}

private fun parsePaintColor(raw: String?, currentColor: Color = Color(0xFF1F2933)): Color? {
    if (raw.isNullOrBlank() || raw == "none") return null
    val trimmed = raw.trim()
    val s = trimmed.lowercase()
    if (s == "currentcolor") return currentColor
    if (s.startsWith("#")) {
        val hex = s.substring(1)
        return when (hex.length) {
            3 -> {
                val r = hex[0].digitToIntOrNull(16) ?: return null
                val g = hex[1].digitToIntOrNull(16) ?: return null
                val b = hex[2].digitToIntOrNull(16) ?: return null
                Color(r * 17, g * 17, b * 17, 255)
            }
            4 -> {
                val r = hex[0].digitToIntOrNull(16) ?: return null
                val g = hex[1].digitToIntOrNull(16) ?: return null
                val b = hex[2].digitToIntOrNull(16) ?: return null
                val a = hex[3].digitToIntOrNull(16) ?: return null
                Color(r * 17, g * 17, b * 17, a * 17)
            }
            6 -> {
                val rgb = hex.toLongOrNull(16) ?: return null
                Color((0xFF000000L or rgb))
            }
            8 -> {
                val rgba = hex.toLongOrNull(16) ?: return null
                val r = ((rgba shr 24) and 0xFF).toInt()
                val g = ((rgba shr 16) and 0xFF).toInt()
                val b = ((rgba shr 8) and 0xFF).toInt()
                val a = (rgba and 0xFF).toInt()
                Color(r, g, b, a)
            }
            else -> null
        }
    }
    return when (s) {
        "black" -> Color.Black
        "white" -> Color.White
        "transparent" -> Color.Transparent
        "red", "crimson", "tomato" -> Color(0xFFDC2626)
        "green", "lime" -> Color(0xFF16A34A)
        "blue", "royalblue", "steelblue" -> Color(0xFF2563EB)
        "orange", "gold", "yellow" -> Color(0xFFD97706)
        "gray", "grey", "slategray", "dimgray" -> Color(0xFF64748B)
        "teal", "cyan" -> Color(0xFF0D9488)
        "purple", "violet", "indigo" -> Color(0xFF7C3AED)
        else -> null
    }
}

// ---- Default Pure-Foundation Catalog Registry (`Card`, `Stack`, `Row`, `Text`, `Heading`, `Badge`, `Divider`, `Button`, `Checkbox`, `Switch`, `Input`, `Progress`, `Link`) ----

val defaultSproutComposeRegistry: SproutComponentRegistry = sproutComponentRegistry {
    component("Card") {
        val title = stringProp("title")
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .border(1.dp, Color(0xFFE2E8F0), RoundedCornerShape(10.dp))
                .background(Color(0xFFFAFBFD))
                .padding(12.dp)
                .testTag("sprout-card:${element.id}"),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (title.isNotEmpty()) {
                BasicText(
                    text = title,
                    style = TextStyle(fontSize = 15.sp, fontWeight = FontWeight.Bold, color = Color(0xFF0F172A)),
                    modifier = Modifier.testTag("sprout-card-title:${element.id}"),
                )
            }
            renderChildren()
        }
    }

    component("Stack") {
        val gapDp = when (stringProp("gap", "sm")) {
            "none" -> 0.dp
            "xs" -> 4.dp
            "sm" -> 8.dp
            "md" -> 12.dp
            "lg" -> 16.dp
            else -> 8.dp
        }
        Column(
            modifier = Modifier.fillMaxWidth().testTag("sprout-stack:${element.id}"),
            verticalArrangement = Arrangement.spacedBy(gapDp),
        ) {
            renderChildren()
        }
    }

    component("Row") {
        val gapDp = when (stringProp("gap", "sm")) {
            "none" -> 0.dp
            "xs" -> 4.dp
            "sm" -> 8.dp
            "md" -> 12.dp
            "lg" -> 16.dp
            else -> 8.dp
        }
        Row(
            modifier = Modifier.fillMaxWidth().testTag("sprout-row:${element.id}"),
            horizontalArrangement = Arrangement.spacedBy(gapDp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            renderChildren()
        }
    }

    component("Text") {
        val fontSize = when (stringProp("size", "body")) {
            "small" -> 12.sp
            "title" -> 16.sp
            else -> 14.sp
        }
        val color = when (stringProp("tone", "default")) {
            "muted" -> Color(0xFF64748B)
            "danger" -> Color(0xFFDC2626)
            "success" -> Color(0xFF16A34A)
            else -> Color(0xFF1E293B)
        }
        val weight = if (stringProp("weight") == "bold") FontWeight.Bold else FontWeight.Normal
        BasicText(
            text = textChildrenJoined(),
            style = TextStyle(fontSize = fontSize, color = color, fontWeight = weight),
            modifier = Modifier.testTag("sprout-text:${element.id}"),
        )
    }

    component("Heading") {
        val level = doubleProp("level", 2.0).toInt().coerceIn(1, 3)
        val size = when (level) {
            1 -> 20.sp
            2 -> 17.sp
            else -> 15.sp
        }
        BasicText(
            text = textChildrenJoined(),
            style = TextStyle(fontSize = size, fontWeight = FontWeight.Bold, color = Color(0xFF0F172A)),
            modifier = Modifier.testTag("sprout-heading:${element.id}"),
        )
    }

    component("Badge") {
        val bg = when (stringProp("variant", "default")) {
            "success" -> Color(0xFFDCFCE7)
            "danger" -> Color(0xFFFEE2E2)
            "warning" -> Color(0xFFFEF3C7)
            else -> Color(0xFFE2E8F0)
        }
        Box(
            modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(bg)
                .padding(horizontal = 8.dp, vertical = 2.dp)
                .testTag("sprout-badge:${element.id}"),
        ) {
            BasicText(textChildrenJoined(), style = TextStyle(fontSize = 11.sp, fontWeight = FontWeight.Medium, color = Color(0xFF1E293B)))
        }
    }

    component("Divider") {
        Spacer(
            modifier = Modifier
                .fillMaxWidth()
                .height(1.dp)
                .background(Color(0xFFE2E8F0))
                .testTag("sprout-divider:${element.id}"),
        )
    }

    component("Button") {
        val label = stringProp("label").ifEmpty { textChildrenJoined().ifEmpty { "Button" } }
        val disabled = boolProp("disabled", false)
        val isPrimary = stringProp("variant", "default") == "primary"
        val bg = when {
            disabled -> Color(0xFFCBD5E1)
            isPrimary -> Color(0xFF2563EB)
            else -> Color(0xFFF1F5F9)
        }
        val fg = if (isPrimary && !disabled) Color(0xFFFFFFFF) else Color(0xFF1E293B)
        Box(
            modifier = Modifier
                .clip(RoundedCornerShape(7.dp))
                .background(bg)
                .clickable(enabled = !disabled && hasEvent("click")) {
                    emitUserEvent("click")
                }
                .padding(horizontal = 12.dp, vertical = 7.dp)
                .testTag("sprout-button:${element.id}"),
            contentAlignment = Alignment.Center,
        ) {
            BasicText(label, style = TextStyle(fontSize = 13.sp, fontWeight = FontWeight.Medium, color = fg))
        }
    }

    component("Checkbox") {
        val checked = boolProp("checked", false)
        val disabled = boolProp("disabled", false)
        val label = stringProp("label")
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(6.dp))
                .clickable(enabled = !disabled && hasEvent("checkedChange")) {
                    val next = !checked
                    emitUserEvent(
                        "checkedChange",
                        buildJsonArray {
                            add(JsonPrimitive(next))
                        },
                    )
                }
                .padding(vertical = 4.dp, horizontal = 2.dp)
                .testTag("sprout-checkbox:${element.id}"),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .size(18.dp)
                    .clip(RoundedCornerShape(4.dp))
                    .background(if (checked) Color(0xFF2563EB) else Color(0xFFFFFFFF))
                    .border(1.5.dp, if (checked) Color(0xFF2563EB) else Color(0xFF94A3B8), RoundedCornerShape(4.dp)),
                contentAlignment = Alignment.Center,
            ) {
                if (checked) {
                    BasicText("✓", style = TextStyle(fontSize = 12.sp, fontWeight = FontWeight.Bold, color = Color.White))
                }
            }
            if (label.isNotEmpty()) {
                BasicText(label, style = TextStyle(fontSize = 14.sp, color = Color(0xFF1E293B)))
            }
        }
    }

    component("Switch") {
        val checked = boolProp("checked", false)
        val disabled = boolProp("disabled", false)
        val label = stringProp("label")
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(6.dp))
                .clickable(enabled = !disabled && hasEvent("checkedChange")) {
                    val next = !checked
                    emitUserEvent(
                        "checkedChange",
                        buildJsonArray {
                            add(JsonPrimitive(next))
                        },
                    )
                }
                .padding(vertical = 4.dp, horizontal = 2.dp)
                .testTag("sprout-switch:${element.id}"),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .width(34.dp)
                    .height(20.dp)
                    .clip(RoundedCornerShape(999.dp))
                    .background(if (checked) Color(0xFF2563EB) else Color(0xFFCBD5E1))
                    .padding(2.dp),
                contentAlignment = if (checked) Alignment.CenterEnd else Alignment.CenterStart,
            ) {
                Box(
                    modifier = Modifier
                        .size(16.dp)
                        .clip(RoundedCornerShape(999.dp))
                        .background(Color.White),
                )
            }
            if (label.isNotEmpty()) {
                BasicText(label, style = TextStyle(fontSize = 14.sp, color = Color(0xFF1E293B)))
            }
        }
    }

    component("Input") {
        val label = stringProp("label")
        val value = stringProp("value")
        val placeholder = stringProp("placeholder")
        val disabled = boolProp("disabled", false)
        var overLimitCodePoints by remember(element.id) { mutableStateOf<Int?>(null) }
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (label.isNotEmpty()) {
                BasicText(label, style = TextStyle(fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Color(0xFF475569)))
            }
            ImeSafeTextField(
                controlledValue = value,
                nodeId = element.id,
                enabled = !disabled,
                placeholder = placeholder,
                onValueCommitted = { nextText ->
                    val cpLen = nextText.codePointCount(0, nextText.length)
                    if (cpLen > 4_000) {
                        overLimitCodePoints = cpLen
                        onDiagnostic(
                            ProtocolDiagnostic(
                                code = "LIMIT_EXCEEDED",
                                phase = "event",
                                message = "Input length $cpLen exceeds 4000 Unicode code points; kept as unsaved native draft",
                                nodeId = element.id,
                                origin = DiagnosticOrigin.HOST,
                            ),
                        )
                    } else {
                        overLimitCodePoints = null
                        if (hasEvent("valueChange")) {
                            emitUserEvent("valueChange", buildJsonArray { add(JsonPrimitive(nextText)) })
                        } else if (hasEvent("change")) {
                            emitUserEvent(
                                "change",
                                buildJsonArray {
                                    add(
                                        buildJsonObject {
                                            put(
                                                "\$event",
                                                buildJsonObject {
                                                    put("type", "change")
                                                    put("value", nextText)
                                                },
                                            )
                                        },
                                    )
                                },
                            )
                        }
                    }
                },
            )
            if (overLimitCodePoints != null) {
                BasicText(
                    text = "Input longer than 4000 characters ($overLimitCodePoints); draft not sent",
                    style = TextStyle(fontSize = 11.sp, color = Color(0xFFB91C1C)),
                    modifier = Modifier.testTag("sprout-input-overlimit:${element.id}"),
                )
            }
        }
    }

    component("Progress") {
        val value = doubleProp("value", 0.0)
        val max = doubleProp("max", 100.0).coerceAtLeast(1.0)
        val ratio = (value / max).toFloat().coerceIn(0f, 1f)
        val label = stringProp("label")
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (label.isNotEmpty()) {
                BasicText(label, style = TextStyle(fontSize = 12.sp, color = Color(0xFF475569)))
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(8.dp)
                    .clip(RoundedCornerShape(4.dp))
                    .background(Color(0xFFE2E8F0))
                    .testTag("sprout-progress:${element.id}"),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(ratio)
                        .fillMaxHeight()
                        .background(Color(0xFF2563EB)),
                )
            }
        }
    }

    component("Link") {
        val href = stringProp("href")
        BasicText(
            text = textChildrenJoined().ifEmpty { href },
            style = TextStyle(fontSize = 14.sp, color = Color(0xFF2563EB)),
            modifier = Modifier
                .clickable {
                    if (href.isNotEmpty() && onOpenLinkRequest != null) {
                        onOpenLinkRequest.invoke(href)
                    } else if (hasEvent("click")) {
                        emitUserEvent("click")
                    }
                }
                .testTag("sprout-link:${element.id}"),
        )
    }
}
