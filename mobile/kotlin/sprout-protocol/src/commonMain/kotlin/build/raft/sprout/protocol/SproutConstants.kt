package build.raft.sprout.protocol

/**
 * Sprout V2 Protocol Constants & Hard Limits.
 * Kept in exact 1:1 parity with `packages/protocol/src/constants.ts`.
 */
object SproutConstants {
    const val PROTOCOL_VERSION: Int = 2
    const val DEFAULT_CATALOG_VERSION: String = "raft-ui@1"

    const val MAX_SHARED_STATES: Int = 16
    const val MAX_SNAPSHOT_BYTES: Int = 65_536
    const val SNAPSHOT_STAGE_HEADROOM_BYTES: Int = 2_048

    const val MAX_TEXT_NODE_CHARS: Int = 16_384
    const val MAX_FRAME_TEXT_CHARS: Int = 131_072
    const val MAX_JSON_PROP_DEPTH: Int = 6
    const val MAX_JSON_PROP_NODES: Int = 256

    const val MAX_FALLBACK_TEMPLATE_CHARS: Int = 1_000
    const val MAX_FALLBACK_TEMPLATE_PLACEHOLDERS: Int = 16

    const val MAX_OPS_PER_MINUTE_PER_ACTOR: Int = 60
    const val MAX_LOG_ENTRIES_BEFORE_COMPACT: Int = 10_000
    const val MAX_ORDER_KEY_LENGTH: Int = 128

    const val MIN_SAFE_INT: Long = -9_007_199_254_740_991L
    const val MAX_SAFE_INT: Long = 9_007_199_254_740_991L

    const val DEFAULT_MAX_STRING_LENGTH: Int = 2_000
    const val MAX_DECLARED_STRING_LENGTH: Int = 4_000
    const val DEFAULT_MAX_COLLECTION_ITEMS: Int = 200
    const val MAX_DECLARED_COLLECTION_ITEMS: Int = 500

    const val MAX_ENUM_VALUES: Int = 64
    const val MAX_STAGES: Int = 16
    const val MAX_OBJECT_FIELDS: Int = 16
    const val MAX_RECENT_ENTRIES: Int = 20

    const val MAX_VNODE_DEPTH: Int = 32
    const val MAX_VNODE_COUNT: Int = 2_000
    const val MAX_SVG_PAINT_LENGTH: Int = 128
    const val MAX_SVG_PATH_D_CHARS: Int = 16_384
    const val MAX_SVG_TOTAL_GEOMETRY_CHARS: Int = 65_536
    const val MAX_SVG_USE_EXPANDED: Int = 4_000

    const val PENDING_INDICATOR_DELAY_MS: Long = 1_000L
    const val LIST_REMOVE_UNDO_DELAY_MS: Long = 5_000L
    const val OFFLINE_READONLY_DELAY_MS: Long = 5_000L
    const val GESTURE_FRESHNESS_WINDOW_MS: Long = 350L

    val IDENTIFIER_REGEX: Regex = Regex("^[a-zA-Z_][a-zA-Z0-9_]{0,47}$")

    val FORBIDDEN_IDENTIFIER_NAMES: Set<String> = setOf(
        "__proto__",
        "constructor",
        "prototype",
        "toString",
        "valueOf",
        "hasOwnProperty",
        "isPrototypeOf",
        "propertyIsEnumerable",
        "toLocaleString",
    )

    val REJECT_CODES: Set<String> = setOf(
        "stage_locked",
        "not_writer",
        "over_max",
        "under_min",
        "conflict",
        "not_found",
        "validation_failed",
        "rate_limited",
        "snapshot_too_large",
    )
}
