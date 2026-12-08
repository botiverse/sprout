package build.raft.sprout.compose

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.raft.sprout.protocol.RenderTier
import build.raft.sprout.protocol.TierPromotionLatch
import build.raft.sprout.protocol.VNode
import build.raft.sprout.runtime.CardHostUiState

/**
 * Hybrid Option B `SproutCard` Composable:
 * - Classifies sanitized VNode trees deterministically via `TierPromotionLatch`.
 * - Routes pure `raft-ui@1` catalog cards to **Tier A** (0 WebViews, 120fps native Compose,
 *   synchronous intrinsic measurement -> zero upward-scroll jump!).
 * - Routes HTML / `<style>` / `<svg>` / custom-CSS cards to **Tier B** (Pooled Offline Restricted
 *   WebView) with cached height reservation and sticky `A -> B` promotion.
 */
@Composable
fun SproutCard(
    messageId: String,
    sourceHash: String,
    roots: List<VNode>,
    latch: TierPromotionLatch,
    uiState: CardHostUiState,
    cardLabel: String? = null,
    stageBadge: StageBadgeModel? = null,
    transparencySummary: String? = null,
    cachedTierBHeightDp: Dp = 120.dp,
    onEvent: (nodeId: String, eventName: String, value: Any?) -> Unit,
    onSecretRequest: (HostSecretRequest) -> Unit,
    onUndoDelete: (opId: String) -> Unit = {},
    onConfirmStage: (stateName: String, targetStage: String) -> Unit = { _, _ -> },
    onDismissStageConfirm: () -> Unit = {},
    tierBWebViewContent: @Composable (reservedHeight: Dp) -> Unit,
) {
    val tier = remember(messageId, sourceHash, roots) {
        latch.resolve(messageId, sourceHash, roots, RaftUiCatalogTags.NATIVE_SUPPORTED_TAGS)
    }
    val readOnly = uiState.offlineReadOnly

    SproutHostChrome(
        cardLabel = cardLabel,
        stageBadge = stageBadge,
        uiState = uiState,
        transparencySummary = transparencySummary,
        onUndoDelete = onUndoDelete,
        onConfirmStage = onConfirmStage,
        onDismissStageConfirm = onDismissStageConfirm,
    ) {
        when (tier) {
            RenderTier.NATIVE_CATALOG -> {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (node in roots) {
                        RenderNativeCatalogNode(
                            node = node,
                            readOnly = readOnly,
                            onEvent = onEvent,
                            onSecretRequest = onSecretRequest,
                        )
                    }
                }
            }
            RenderTier.RESTRICTED_WEBVIEW -> {
                Box(modifier = Modifier.fillMaxWidth()) {
                    tierBWebViewContent(cachedTierBHeightDp)
                }
            }
        }
    }
}

@Composable
private fun RenderNativeCatalogNode(
    node: VNode,
    readOnly: Boolean,
    onEvent: (nodeId: String, eventName: String, value: Any?) -> Unit,
    onSecretRequest: (HostSecretRequest) -> Unit,
) {
    val theme = LocalSproutTheme.current
    when (node) {
        is VNode.Text -> Text(text = node.text, color = theme.fg, fontSize = 14.sp)
        is VNode.Element -> {
            val props = node.props.orEmpty()
            val nodeId = node.id ?: node.tag
            val children = node.children.orEmpty()
            val disabled = readOnly || (props["disabled"] as? Boolean == true)

            when (node.tag) {
                "Stack", "Box", "CardContent", "Tabs", "TabsPanel", "RadioGroup", "DescriptionList" -> {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(gapToDp(props["gap"] as? String)),
                    ) {
                        for (c in children) RenderNativeCatalogNode(c, readOnly, onEvent, onSecretRequest)
                    }
                }
                "Row", "TabsList", "SegmentedControl", "CardHeader", "CardFooter", "DescriptionItem" -> {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(gapToDp(props["gap"] as? String)),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        for (c in children) RenderNativeCatalogNode(c, readOnly, onEvent, onSecretRequest)
                    }
                }
                "Card", "Banner", "EmptyState" -> {
                    Surface(
                        shape = RoundedCornerShape(theme.radiusDp),
                        color = theme.bgRaised,
                        border = BorderStroke(1.dp, theme.border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            for (c in children) RenderNativeCatalogNode(c, readOnly, onEvent, onSecretRequest)
                        }
                    }
                }
                "Heading", "CardTitle" -> {
                    val text = extractPlainText(children)
                    Text(text = text, color = theme.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                }
                "Text", "CardDescription", "Badge", "Status", "Avatar", "Link" -> {
                    val text = extractPlainText(children)
                    val muted = node.tag == "CardDescription" || props["muted"] == true
                    Text(
                        text = text,
                        color = if (node.tag == "Link") theme.accent else if (muted) theme.fgMuted else theme.fg,
                        fontSize = if (node.tag == "Badge") 12.sp else 14.sp,
                    )
                }
                "Divider", "Separator" -> HorizontalDivider(color = theme.border)
                "Progress" -> {
                    val rawVal = (props["value"] as? Number)?.toFloat() ?: 0f
                    val rawMax = (props["max"] as? Number)?.toFloat() ?: 100f
                    val frac = if (rawVal.isFinite() && rawMax.isFinite() && rawMax > 0f) {
                        (rawVal / rawMax).coerceIn(0f, 1f)
                    } else 0f
                    LinearProgressIndicator(
                        progress = { frac },
                        color = theme.accent,
                        trackColor = theme.border,
                        modifier = Modifier.fillMaxWidth().height(6.dp),
                    )
                }
                "Button", "TabsTab", "SegmentedItem", "RadioItem" -> {
                    val label = extractPlainText(children)
                    val variant = props["variant"] as? String ?: "default"
                    if (variant == "primary" || variant == "accent") {
                        Button(
                            enabled = !disabled,
                            onClick = { onEvent(nodeId, "onClick", null) },
                            colors = ButtonDefaults.buttonColors(containerColor = theme.accent, contentColor = theme.accentFg),
                        ) { Text(label) }
                    } else {
                        OutlinedButton(
                            enabled = !disabled,
                            onClick = { onEvent(nodeId, "onClick", null) },
                        ) { Text(label, color = theme.fg) }
                    }
                }
                "Input", "Textarea" -> {
                    val external = props["value"] as? String ?: ""
                    val placeholder = props["placeholder"] as? String ?: ""
                    // CJK IME composition guard: only emit onValueChange when composition == null!
                    var fieldState by remember(nodeId) { mutableStateOf(TextFieldValue(external)) }
                    if (fieldState.composition == null && fieldState.text != external) {
                        fieldState = fieldState.copy(text = external)
                    }
                    OutlinedTextField(
                        value = fieldState,
                        enabled = !disabled,
                        singleLine = node.tag == "Input",
                        placeholder = { Text(placeholder, color = theme.fgMuted) },
                        onValueChange = { next ->
                            fieldState = next
                            if (next.composition == null) {
                                onEvent(nodeId, "onChange", next.text)
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                "Checkbox" -> {
                    val checked = props["checked"] as? Boolean ?: false
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(
                            checked = checked,
                            enabled = !disabled,
                            onCheckedChange = { onEvent(nodeId, "onChange", it) },
                        )
                        val label = extractPlainText(children)
                        if (label.isNotEmpty()) Text(label, color = theme.fg, fontSize = 14.sp)
                    }
                }
                "Switch" -> {
                    val checked = props["checked"] as? Boolean ?: false
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Switch(
                            checked = checked,
                            enabled = !disabled,
                            onCheckedChange = { onEvent(nodeId, "onChange", it) },
                        )
                        val label = extractPlainText(children)
                        if (label.isNotEmpty()) Text(label, color = theme.fg, fontSize = 14.sp)
                    }
                }
                "HostSecretInput" -> {
                    val fieldName = props["name"] as? String ?: nodeId
                    val label = props["label"] as? String ?: "Enter secret securely…"
                    val keyId = props["keyId"] as? String
                    val submitted = props["submitted"] as? Boolean == true
                    OutlinedButton(
                        enabled = !disabled,
                        onClick = {
                            onSecretRequest(
                                HostSecretRequest(
                                    nodeId = nodeId,
                                    fieldName = fieldName,
                                    label = label,
                                    keyId = keyId,
                                ),
                            )
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(if (submitted) "$label (sealed)" else label, color = theme.fg)
                    }
                }
                else -> {
                    // Remaining pure catalog container/structural nodes render children safely
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        for (c in children) RenderNativeCatalogNode(c, readOnly, onEvent, onSecretRequest)
                    }
                }
            }
        }
    }
}

private fun gapToDp(gap: String?): Dp = when (gap) {
    "none" -> 0.dp
    "xs" -> 4.dp
    "sm" -> 8.dp
    "lg" -> 16.dp
    else -> 12.dp
}

private fun extractPlainText(nodes: List<VNode>): String = buildString {
    for (n in nodes) {
        when (n) {
            is VNode.Text -> append(n.text)
            is VNode.Element -> append(extractPlainText(n.children.orEmpty()))
        }
    }
}
