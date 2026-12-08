import Foundation

/// Sprout V2 Protocol Constants & Hard Limits.
/// Kept in exact 1:1 parity with `packages/protocol/src/constants.ts`.
public enum SproutConstants {
    public static let protocolVersion: Int = 2
    public static let defaultCatalogVersion: String = "raft-ui@1"

    public static let maxSharedStates: Int = 16
    public static let maxSnapshotBytes: Int = 65_536
    public static let snapshotStageHeadroomBytes: Int = 2_048

    public static let maxTextNodeChars: Int = 16_384
    public static let maxFrameTextChars: Int = 131_072
    public static let maxJsonPropDepth: Int = 6
    public static let maxJsonPropNodes: Int = 256

    public static let maxFallbackTemplateChars: Int = 1_000
    public static let maxFallbackTemplatePlaceholders: Int = 16

    public static let maxOpsPerMinutePerActor: Int = 60
    public static let maxLogEntriesBeforeCompact: Int = 10_000
    public static let maxOrderKeyLength: Int = 128

    public static let minSafeInt: Int64 = -9_007_199_254_740_991
    public static let maxSafeInt: Int64 = 9_007_199_254_740_991

    public static let defaultMaxStringLength: Int = 2_000
    public static let maxDeclaredStringLength: Int = 4_000
    public static let defaultMaxCollectionItems: Int = 200
    public static let maxDeclaredCollectionItems: Int = 500

    public static let maxEnumValues: Int = 64
    public static let maxStages: Int = 16
    public static let maxObjectFields: Int = 16
    public static let maxRecentEntries: Int = 20

    public static let maxVNodeDepth: Int = 32
    public static let maxVNodeCount: Int = 2_000
    public static let maxSvgPaintLength: Int = 128
    public static let maxSvgPathDChars: Int = 16_384
    public static let maxSvgTotalGeometryChars: Int = 65_536
    public static let maxSvgUseExpanded: Int = 4_000

    public static let pendingIndicatorDelayMs: Int64 = 1_000
    public static let listRemoveUndoDelayMs: Int64 = 5_000
    public static let offlineReadOnlyDelayMs: Int64 = 5_000
    public static let gestureFreshnessWindowMs: Int64 = 350

    public static let forbiddenIdentifierNames: Set<String> = [
        "__proto__",
        "constructor",
        "prototype",
        "toString",
        "valueOf",
        "hasOwnProperty",
        "isPrototypeOf",
        "propertyIsEnumerable",
        "toLocaleString",
    ]
}
