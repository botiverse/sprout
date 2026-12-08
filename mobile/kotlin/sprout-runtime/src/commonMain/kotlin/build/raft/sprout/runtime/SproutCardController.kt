package build.raft.sprout.runtime

import build.raft.sprout.protocol.RenderTier
import build.raft.sprout.protocol.SharedSnapshot
import build.raft.sprout.protocol.SproutConstants
import build.raft.sprout.protocol.WireOp

/**
 * Unforgeable host-minted hardware gesture token.
 * Native touch interception (`MotionEvent.ACTION_DOWN`/`ACTION_UP` or `UITouch`) records
 * `monotonicMs`; WebView or QuickJS intents arriving outside `GESTURE_FRESHNESS_WINDOW_MS` (350ms)
 * are rejected fail-closed.
 */
data class SproutGestureToken(
    val monotonicMs: Long,
    val source: String, // "touch" | "key" | "a11y"
) {
    fun isFresh(nowMonotonicMs: Long): Boolean {
        val delta = nowMonotonicMs - monotonicMs
        return delta in 0L..SproutConstants.GESTURE_FRESHNESS_WINDOW_MS
    }
}

/**
 * Persistent exact height cache key preventing upward-scroll jumps in reverseLayout chat lists.
 */
data class SproutHeightKey(
    val messageId: String,
    val sourceHash: String,
    val stateSeq: Long,
    val widthBucketDp: Int,
    val fontScaleBucket: Int,
    val isDark: Boolean,
) {
    companion object {
        fun of(
            messageId: String,
            sourceHash: String,
            stateSeq: Long,
            widthDp: Float,
            fontScale: Float,
            isDark: Boolean,
        ): SproutHeightKey = SproutHeightKey(
            messageId = messageId,
            sourceHash = sourceHash,
            stateSeq = stateSeq,
            widthBucketDp = ((widthDp / 2f).toInt()) * 2,
            fontScaleBucket = (fontScale * 20f).toInt(),
            isDark = isDark,
        )
    }
}

data class CachedCardMetrics(
    val heightDp: Float,
    val renderTier: RenderTier,
)

interface SproutHeightCache {
    fun get(key: SproutHeightKey): CachedCardMetrics?
    fun put(key: SproutHeightKey, metrics: CachedCardMetrics)
}

class InMemorySproutHeightCache(private val maxEntries: Int = 512) : SproutHeightCache {
    private val map = LinkedHashMap<SproutHeightKey, CachedCardMetrics>()

    override fun get(key: SproutHeightKey): CachedCardMetrics? = map[key]

    override fun put(key: SproutHeightKey, metrics: CachedCardMetrics) {
        if (map.size >= maxEntries && !map.containsKey(key)) {
            val eldest = map.keys.firstOrNull()
            if (eldest != null) map.remove(eldest)
        }
        map[key] = metrics
    }
}

/**
 * Durable journal for 5-second `list.remove` delayed Undo operations.
 * Survives screen rotation, backgrounding, and OS process death; on relaunch after process death,
 * expired entries surface an explicit Undo/Confirm prompt instead of silently deleting behind the user.
 */
data class PendingDeleteEntry(
    val opId: String,
    val messageId: String,
    val stateName: String,
    val itemId: String,
    val itemLabel: String,
    val wireOp: WireOp,
    val sendAtEpochMs: Long,
)

interface PendingDeleteJournal {
    fun record(entry: PendingDeleteEntry)
    fun remove(opId: String)
    fun loadForMessage(messageId: String): List<PendingDeleteEntry>
}

data class PendingStageConfirm(
    val stateName: String,
    val targetStage: String,
    val label: String,
    val expectedCurrentStage: String,
)

data class CardHostUiState(
    val showPendingIndicator: Boolean = false,
    val offlineReadOnly: Boolean = false,
    val pendingDeletes: List<PendingDeleteEntry> = emptyList(),
    val pendingStageConfirm: PendingStageConfirm? = null,
    val lastRejectionCode: String? = null,
    val lastRejectionMessage: String? = null,
)

/**
 * Lifecycle-surviving per-card host UX state machine (ephemeral views own ZERO state).
 * Owns 1s Pending threshold, 5s `list.remove` Undo delay, 5s Offline Read-Only switch,
 * irreversible stage confirm re-validation, and gesture verification.
 */
class SproutCardController(
    val messageId: String,
    private val deleteJournal: PendingDeleteJournal,
) {
    private var inFlightStartMonotonicMs: Long? = null
    private var offlineStartMonotonicMs: Long? = null
    private var stageConfirm: PendingStageConfirm? = null
    private var lastRejection: Pair<String, String>? = null

    fun markOpInFlight(nowMonotonicMs: Long) {
        if (inFlightStartMonotonicMs == null) {
            inFlightStartMonotonicMs = nowMonotonicMs
        }
    }

    fun markOpsSettled() {
        inFlightStartMonotonicMs = null
    }

    fun onConnectivityChanged(isOnline: Boolean, nowMonotonicMs: Long) {
        offlineStartMonotonicMs = if (isOnline) null else (offlineStartMonotonicMs ?: nowMonotonicMs)
    }

    fun scheduleListRemoveUndo(
        op: WireOp,
        itemId: String,
        itemLabel: String,
        nowEpochMs: Long,
        gesture: SproutGestureToken,
        nowMonotonicMs: Long,
    ): PendingDeleteEntry? {
        if (!gesture.isFresh(nowMonotonicMs)) return null
        val entry = PendingDeleteEntry(
            opId = op.opId,
            messageId = messageId,
            stateName = op.state,
            itemId = itemId,
            itemLabel = itemLabel,
            wireOp = op,
            sendAtEpochMs = nowEpochMs + SproutConstants.LIST_REMOVE_UNDO_DELAY_MS,
        )
        deleteJournal.record(entry)
        return entry
    }

    fun undoListRemove(opId: String) {
        deleteJournal.remove(opId)
    }

    fun requestStageConfirm(confirm: PendingStageConfirm) {
        stageConfirm = confirm
    }

    fun dismissStageConfirm() {
        stageConfirm = null
    }

    /** Re-validates open irreversible stage modal on incoming WebSocket snapshot updates. */
    fun reconcileSnapshot(snapshot: SharedSnapshot, currentStageByState: Map<String, String>) {
        val pending = stageConfirm ?: return
        val liveStage = currentStageByState[pending.stateName]
        if (liveStage != null && liveStage != pending.expectedCurrentStage) {
            stageConfirm = null
            lastRejection = "stage_locked" to "Stage already advanced to $liveStage"
        }
    }

    fun recordRejection(code: String, message: String) {
        lastRejection = code to message
    }

    fun snapshotUiState(nowMonotonicMs: Long): CardHostUiState {
        val showPending = inFlightStartMonotonicMs?.let {
            nowMonotonicMs - it >= SproutConstants.PENDING_INDICATOR_DELAY_MS
        } ?: false
        val offlineReadOnly = offlineStartMonotonicMs?.let {
            nowMonotonicMs - it >= SproutConstants.OFFLINE_READONLY_DELAY_MS
        } ?: false
        return CardHostUiState(
            showPendingIndicator = showPending,
            offlineReadOnly = offlineReadOnly,
            pendingDeletes = deleteJournal.loadForMessage(messageId),
            pendingStageConfirm = stageConfirm,
            lastRejectionCode = lastRejection?.first,
            lastRejectionMessage = lastRejection?.second,
        )
    }
}
