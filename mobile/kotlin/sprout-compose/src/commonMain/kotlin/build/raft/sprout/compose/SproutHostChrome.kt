package build.raft.sprout.compose

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.raft.sprout.runtime.CardHostUiState

data class StageBadgeModel(
    val label: String,
    val isSuccess: Boolean = false,
)

/**
 * 100% Native Out-of-Box Host Chrome rendered OUTSIDE card content and OUTSIDE Tier B WebView.
 * Guarantees stage badges, 1s pending notices, 5s list.remove Undo rows, offline read-only banners,
 * irreversible stage confirm modals, and transparency rows cannot be spoofed by guest CSS/HTML
 * and survive WebView crashes and configuration changes.
 */
@Composable
fun SproutHostChrome(
    cardLabel: String?,
    stageBadge: StageBadgeModel?,
    uiState: CardHostUiState,
    transparencySummary: String?,
    onUndoDelete: (opId: String) -> Unit,
    onConfirmStage: (stateName: String, targetStage: String) -> Unit,
    onDismissStageConfirm: () -> Unit,
    content: @Composable () -> Unit,
) {
    val theme = LocalSproutTheme.current
    Surface(
        shape = RoundedCornerShape(theme.radiusDp),
        color = theme.bg,
        border = BorderStroke(1.dp, theme.border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            if (cardLabel != null || stageBadge != null) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(theme.bgRaised)
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = cardLabel.orEmpty(),
                        color = theme.fgMuted,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    if (stageBadge != null) {
                        val badgeColor = if (stageBadge.isSuccess) theme.success else theme.fgMuted
                        Text(
                            text = stageBadge.label,
                            color = badgeColor,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }

            if (uiState.offlineReadOnly) {
                HostStatusRow(
                    text = "Offline — viewing read-only snapshot",
                    color = theme.warning,
                )
            } else if (uiState.showPendingIndicator) {
                HostStatusRow(
                    text = "Saving changes…",
                    color = theme.fgMuted,
                )
            }

            uiState.lastRejectionMessage?.let { msg ->
                HostStatusRow(text = msg, color = theme.danger)
            }

            // Card content area (Tier A Compose or Tier B Restricted WebView)
            content()

            // 5s delayed list.remove Undo rows rendered natively outside card box
            for (del in uiState.pendingDeletes) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(theme.bgRaised)
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "Removed \"${del.itemLabel}\"",
                        color = theme.fg,
                        fontSize = 12.sp,
                    )
                    TextButton(onClick = { onUndoDelete(del.opId) }) {
                        Text("Undo", color = theme.accent, fontSize = 12.sp)
                    }
                }
            }

            if (transparencySummary != null) {
                Text(
                    text = transparencySummary,
                    color = theme.fgMuted,
                    fontSize = 11.sp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(theme.bgRaised)
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                )
            }
        }
    }

    val confirm = uiState.pendingStageConfirm
    if (confirm != null) {
        AlertDialog(
            onDismissRequest = onDismissStageConfirm,
            title = { Text("Confirm stage change") },
            text = { Text("Advance \"${confirm.stateName}\" to \"${confirm.label}\"? This cannot be undone.") },
            confirmButton = {
                Button(
                    onClick = { onConfirmStage(confirm.stateName, confirm.targetStage) },
                    colors = ButtonDefaults.buttonColors(containerColor = theme.accent, contentColor = theme.accentFg),
                ) {
                    Text("Confirm")
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissStageConfirm) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun HostStatusRow(text: String, color: androidx.compose.ui.graphics.Color) {
    Text(
        text = text,
        color = color,
        fontSize = 12.sp,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 6.dp),
    )
}
