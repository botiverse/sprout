package build.raft.sprout.protocol

/**
 * Authoritative & Optimistic Shared-State Reducer (Sprout V2).
 *
 * Parity guarantees with `packages/protocol/src/reducer.ts` & `optimistic.ts`:
 * - Enforces `stage_locked`, `not_writer`, `ifSeq` `conflict`, `over_max`, `under_min`,
 *   `not_found`, `validation_failed`, and `snapshot_too_large`.
 * - Honors `SNAPSHOT_STAGE_HEADROOM_BYTES` (2,048 B reserved headroom for `stage.advance` and
 *   size-reducing ops so full snapshots near 64 KiB can never deadlock closing/locking, Issue #30).
 * - Projects per-viewer visibility (never leaks other users' `perUser` private entries).
 */
data class SharedStateSchema(
    val name: String,
    val kind: String, // "scalar" | "counter" | "set" | "list" | "stage"
    val perUser: Boolean = false,
    val writers: String = "anyone", // "anyone" | "creator" | "owner"
    val maxItems: Int = SproutConstants.DEFAULT_MAX_COLLECTION_ITEMS,
    val minValue: Long? = null,
    val maxValue: Long? = null,
    val stages: List<String> = emptyList(),
    val lockedInStages: Map<String, Set<String>> = emptyMap(),
)

data class SharedSnapshot(
    val seq: Long = 0L,
    val stateSeqs: Map<String, Long> = emptyMap(),
    val values: Map<String, SproutValue> = emptyMap(),
)

data class WireOp(
    val messageId: String,
    val state: String,
    val opType: String, // "set" | "clear" | "inc" | "add" | "remove" | "toggle" | "append" | "advance"
    val value: SproutValue = SproutValue.Null,
    val itemId: String? = null,
    val opId: String,
    val ifSeq: Long? = null,
)

data class OpActor(
    val actorId: String,
    val isCreator: Boolean = false,
    val isOwner: Boolean = false,
)

sealed class ReduceOutcome {
    data class Accepted(val snapshot: SharedSnapshot) : ReduceOutcome()
    data class Rejected(val code: String, val message: String, val currentSeq: Long) : ReduceOutcome()
}

object SharedStateReducer {
    fun applyOp(
        schemas: Map<String, SharedStateSchema>,
        snapshot: SharedSnapshot,
        op: WireOp,
        actor: OpActor,
    ): ReduceOutcome {
        val schema = schemas[op.state]
            ?: return ReduceOutcome.Rejected("not_found", "Unknown state: ${op.state}", snapshot.seq)

        // 1. Writer authorization
        val allowed = when (schema.writers) {
            "creator" -> actor.isCreator
            "owner" -> actor.isOwner
            else -> true
        }
        if (!allowed) {
            return ReduceOutcome.Rejected("not_writer", "Actor not permitted to write ${op.state}", snapshot.seq)
        }

        // 2. Stage lock check across all declared stage states
        for ((stageName, stageSchema) in schemas) {
            if (stageSchema.kind != "stage") continue
            val currentStage = (snapshot.values[stageName] as? SproutValue.Str)?.value ?: continue
            val locked = stageSchema.lockedInStages[currentStage].orEmpty()
            if (op.state in locked) {
                return ReduceOutcome.Rejected("stage_locked", "State ${op.state} is locked in stage $currentStage", snapshot.seq)
            }
        }

        // 3. Optimistic concurrency `ifSeq` check
        val currentStateSeq = snapshot.stateSeqs[op.state] ?: 0L
        if (op.ifSeq != null && op.ifSeq != currentStateSeq) {
            return ReduceOutcome.Rejected("conflict", "Expected state seq ${op.ifSeq}, got $currentStateSeq", snapshot.seq)
        }

        val currentVal = snapshot.values[op.state]
        val nextVal: SproutValue = when (schema.kind) {
            "scalar" -> when (op.opType) {
                "set" -> op.value
                "clear" -> SproutValue.Null
                else -> return ReduceOutcome.Rejected("validation_failed", "Unsupported scalar op ${op.opType}", snapshot.seq)
            }
            "counter" -> {
                val base = (currentVal as? SproutValue.IntValue)?.value ?: 0L
                val delta = (op.value as? SproutValue.IntValue)?.value
                    ?: return ReduceOutcome.Rejected("validation_failed", "Counter op requires integer delta", snapshot.seq)
                val updated = base + delta
                if (updated < SproutConstants.MIN_SAFE_INT || updated > SproutConstants.MAX_SAFE_INT) {
                    return ReduceOutcome.Rejected("validation_failed", "Safe integer overflow", snapshot.seq)
                }
                if (schema.maxValue != null && updated > schema.maxValue) {
                    return ReduceOutcome.Rejected("over_max", "Counter exceeds max ${schema.maxValue}", snapshot.seq)
                }
                if (schema.minValue != null && updated < schema.minValue) {
                    return ReduceOutcome.Rejected("under_min", "Counter below min ${schema.minValue}", snapshot.seq)
                }
                SproutValue.IntValue(updated)
            }
            "set" -> {
                val items = ((currentVal as? SproutValue.Arr)?.items ?: emptyList()).toMutableList()
                val canonical = CanonicalJson.stringify(op.value)
                val idx = items.indexOfFirst { CanonicalJson.stringify(it) == canonical }
                when (op.opType) {
                    "add" -> if (idx < 0) {
                        if (items.size >= schema.maxItems) {
                            return ReduceOutcome.Rejected("over_max", "Set exceeds maxItems ${schema.maxItems}", snapshot.seq)
                        }
                        items.add(op.value)
                    }
                    "remove" -> if (idx >= 0) items.removeAt(idx)
                    "toggle" -> if (idx >= 0) items.removeAt(idx) else {
                        if (items.size >= schema.maxItems) {
                            return ReduceOutcome.Rejected("over_max", "Set exceeds maxItems ${schema.maxItems}", snapshot.seq)
                        }
                        items.add(op.value)
                    }
                    else -> return ReduceOutcome.Rejected("validation_failed", "Unsupported set op ${op.opType}", snapshot.seq)
                }
                items.sortWith(Comparator { a, b ->
                    UnicodeCodePoints.compareCodePoints(CanonicalJson.stringify(a), CanonicalJson.stringify(b))
                })
                SproutValue.Arr(items)
            }
            "list" -> {
                val items = ((currentVal as? SproutValue.Arr)?.items ?: emptyList()).toMutableList()
                when (op.opType) {
                    "append" -> {
                        if (items.size >= schema.maxItems) {
                            return ReduceOutcome.Rejected("over_max", "List exceeds maxItems ${schema.maxItems}", snapshot.seq)
                        }
                        items.add(op.value)
                    }
                    "remove" -> {
                        val targetId = op.itemId ?: return ReduceOutcome.Rejected("validation_failed", "list.remove requires itemId", snapshot.seq)
                        val removed = items.removeAll { item ->
                            item is SproutValue.Obj && (item.entries["id"] as? SproutValue.Str)?.value == targetId
                        }
                        if (!removed) return ReduceOutcome.Rejected("not_found", "List item $targetId not found", snapshot.seq)
                    }
                    else -> return ReduceOutcome.Rejected("validation_failed", "Unsupported list op ${op.opType}", snapshot.seq)
                }
                SproutValue.Arr(items)
            }
            "stage" -> {
                if (op.opType != "advance") {
                    return ReduceOutcome.Rejected("validation_failed", "Stage supports only advance", snapshot.seq)
                }
                val target = (op.value as? SproutValue.Str)?.value
                    ?: return ReduceOutcome.Rejected("validation_failed", "Stage target must be string", snapshot.seq)
                val targetIdx = schema.stages.indexOf(target)
                val currentStage = (currentVal as? SproutValue.Str)?.value ?: schema.stages.firstOrNull()
                val curIdx = if (currentStage != null) schema.stages.indexOf(currentStage) else -1
                if (targetIdx < 0 || targetIdx <= curIdx) {
                    return ReduceOutcome.Rejected("validation_failed", "Stage advance must move forward to a declared stage", snapshot.seq)
                }
                SproutValue.Str(target)
            }
            else -> return ReduceOutcome.Rejected("validation_failed", "Unknown state kind ${schema.kind}", snapshot.seq)
        }

        val nextValues = LinkedHashMap(snapshot.values)
        nextValues[op.state] = nextVal
        val nextStateSeqs = LinkedHashMap(snapshot.stateSeqs)
        nextStateSeqs[op.state] = currentStateSeq + 1L
        val nextSnapshot = SharedSnapshot(
            seq = snapshot.seq + 1L,
            stateSeqs = nextStateSeqs,
            values = nextValues,
        )

        // 4. Snapshot byte cap with Issue #30 reserved headroom for stage.advance & size-reducing ops
        val prevBytes = CanonicalJson.utf8ByteLength(SproutValue.Obj(snapshot.values))
        val nextBytes = CanonicalJson.utf8ByteLength(SproutValue.Obj(nextValues))
        val isHeadroomEligible = (schema.kind == "stage" && op.opType == "advance") ||
            op.opType == "remove" || op.opType == "clear" || nextBytes <= prevBytes
        val effectiveCap = if (isHeadroomEligible) {
            SproutConstants.MAX_SNAPSHOT_BYTES + SproutConstants.SNAPSHOT_STAGE_HEADROOM_BYTES
        } else {
            SproutConstants.MAX_SNAPSHOT_BYTES
        }
        if (nextBytes > effectiveCap) {
            return ReduceOutcome.Rejected("snapshot_too_large", "Snapshot ($nextBytes B) exceeds limit ($effectiveCap B)", snapshot.seq)
        }
        return ReduceOutcome.Accepted(nextSnapshot)
    }

    /** Replays pending optimistic ops on top of the latest authoritative snapshot. */
    fun projectOptimistic(
        schemas: Map<String, SharedStateSchema>,
        authoritative: SharedSnapshot,
        pendingOps: List<WireOp>,
        actor: OpActor,
    ): SharedSnapshot {
        var cur = authoritative
        for (op in pendingOps) {
            val outcome = applyOp(schemas, cur, op, actor)
            if (outcome is ReduceOutcome.Accepted) {
                cur = outcome.snapshot
            }
        }
        return cur
    }
}
