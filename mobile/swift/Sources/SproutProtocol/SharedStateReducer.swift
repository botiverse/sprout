import Foundation

public struct SharedStateSchema: Sendable {
    public let name: String
    public let kind: String // "scalar" | "counter" | "set" | "list" | "stage"
    public let perUser: Bool
    public let writers: String
    public let maxItems: Int
    public let minValue: Int64?
    public let maxValue: Int64?
    public let stages: [String]
    public let lockedInStages: [String: Set<String>]

    public init(
        name: String,
        kind: String,
        perUser: Bool = false,
        writers: String = "anyone",
        maxItems: Int = SproutConstants.defaultMaxCollectionItems,
        minValue: Int64? = nil,
        maxValue: Int64? = nil,
        stages: [String] = [],
        lockedInStages: [String: Set<String>] = [:]
    ) {
        self.name = name
        self.kind = kind
        self.perUser = perUser
        self.writers = writers
        self.maxItems = maxItems
        self.minValue = minValue
        self.maxValue = maxValue
        self.stages = stages
        self.lockedInStages = lockedInStages
    }
}

public struct SharedSnapshot: Equatable, Sendable {
    public let seq: Int64
    public let stateSeqs: [String: Int64]
    public let values: [String: SproutJsonValue]

    public init(seq: Int64 = 0, stateSeqs: [String: Int64] = [:], values: [String: SproutJsonValue] = [:]) {
        self.seq = seq
        self.stateSeqs = stateSeqs
        self.values = values
    }
}

public struct WireOp: Equatable, Sendable {
    public let messageId: String
    public let state: String
    public let opType: String
    public let value: SproutJsonValue
    public let itemId: String?
    public let opId: String
    public let ifSeq: Int64?

    public init(
        messageId: String,
        state: String,
        opType: String,
        value: SproutJsonValue = .null,
        itemId: String? = nil,
        opId: String,
        ifSeq: Int64? = nil
    ) {
        self.messageId = messageId
        self.state = state
        self.opType = opType
        self.value = value
        self.itemId = itemId
        self.opId = opId
        self.ifSeq = ifSeq
    }
}

public struct OpActor: Sendable {
    public let actorId: String
    public let isCreator: Bool
    public let isOwner: Bool

    public init(actorId: String, isCreator: Bool = false, isOwner: Bool = false) {
        self.actorId = actorId
        self.isCreator = isCreator
        self.isOwner = isOwner
    }
}

public enum ReduceOutcome: Equatable, Sendable {
    case accepted(SharedSnapshot)
    case rejected(code: String, message: String, currentSeq: Int64)
}

public enum SharedStateReducer {
    public static func applyOp(
        schemas: [String: SharedStateSchema],
        snapshot: SharedSnapshot,
        op: WireOp,
        actor: OpActor
    ) -> ReduceOutcome {
        guard let schema = schemas[op.state] else {
            return .rejected(code: "not_found", message: "Unknown state: \(op.state)", currentSeq: snapshot.seq)
        }

        let allowed: Bool
        switch schema.writers {
        case "creator": allowed = actor.isCreator
        case "owner": allowed = actor.isOwner
        default: allowed = true
        }
        if !allowed {
            return .rejected(code: "not_writer", message: "Actor cannot write \(op.state)", currentSeq: snapshot.seq)
        }

        for (stageName, stageSchema) in schemas where stageSchema.kind == "stage" {
            if case let .string(curStage) = snapshot.values[stageName],
               let locked = stageSchema.lockedInStages[curStage],
               locked.contains(op.state) {
                return .rejected(code: "stage_locked", message: "State \(op.state) is locked in \(curStage)", currentSeq: snapshot.seq)
            }
        }

        let currentStateSeq = snapshot.stateSeqs[op.state] ?? 0
        if let expected = op.ifSeq, expected != currentStateSeq {
            return .rejected(code: "conflict", message: "Expected seq \(expected), got \(currentStateSeq)", currentSeq: snapshot.seq)
        }

        let currentVal = snapshot.values[op.state]
        let nextVal: SproutJsonValue

        switch schema.kind {
        case "scalar":
            if op.opType == "set" {
                nextVal = op.value
            } else if op.opType == "clear" {
                nextVal = .null
            } else {
                return .rejected(code: "validation_failed", message: "Unsupported scalar op", currentSeq: snapshot.seq)
            }
        case "counter":
            let base: Int64
            if case let .int(n) = currentVal { base = n } else { base = 0 }
            guard case let .int(delta) = op.value else {
                return .rejected(code: "validation_failed", message: "Counter delta must be int", currentSeq: snapshot.seq)
            }
            let updated = base &+ delta
            if updated < SproutConstants.minSafeInt || updated > SproutConstants.maxSafeInt {
                return .rejected(code: "validation_failed", message: "Safe int overflow", currentSeq: snapshot.seq)
            }
            if let maxV = schema.maxValue, updated > maxV {
                return .rejected(code: "over_max", message: "Counter over max", currentSeq: snapshot.seq)
            }
            if let minV = schema.minValue, updated < minV {
                return .rejected(code: "under_min", message: "Counter under min", currentSeq: snapshot.seq)
            }
            nextVal = .int(updated)
        case "set":
            var items: [SproutJsonValue]
            if case let .array(arr) = currentVal { items = arr } else { items = [] }
            let targetKey = CanonicalJson.stringify(op.value)
            let existingIdx = items.firstIndex { CanonicalJson.stringify($0) == targetKey }
            switch op.opType {
            case "add":
                if existingIdx == nil {
                    if items.count >= schema.maxItems {
                        return .rejected(code: "over_max", message: "Set over max", currentSeq: snapshot.seq)
                    }
                    items.append(op.value)
                }
            case "remove":
                if let idx = existingIdx { items.remove(at: idx) }
            case "toggle":
                if let idx = existingIdx {
                    items.remove(at: idx)
                } else {
                    if items.count >= schema.maxItems {
                        return .rejected(code: "over_max", message: "Set over max", currentSeq: snapshot.seq)
                    }
                    items.append(op.value)
                }
            default:
                return .rejected(code: "validation_failed", message: "Unsupported set op", currentSeq: snapshot.seq)
            }
            items.sort {
                CanonicalJson.compareCodePoints(CanonicalJson.stringify($0), CanonicalJson.stringify($1)) == .orderedAscending
            }
            nextVal = .array(items)
        case "list":
            var items: [SproutJsonValue]
            if case let .array(arr) = currentVal { items = arr } else { items = [] }
            switch op.opType {
            case "append":
                if items.count >= schema.maxItems {
                    return .rejected(code: "over_max", message: "List over max", currentSeq: snapshot.seq)
                }
                items.append(op.value)
            case "remove":
                guard let targetId = op.itemId else {
                    return .rejected(code: "validation_failed", message: "list.remove needs itemId", currentSeq: snapshot.seq)
                }
                let prevCount = items.count
                items.removeAll { item in
                    if case let .object(dict) = item, case let .string(id) = dict["id"] {
                        return id == targetId
                    }
                    return false
                }
                if items.count == prevCount {
                    return .rejected(code: "not_found", message: "Item not found", currentSeq: snapshot.seq)
                }
            default:
                return .rejected(code: "validation_failed", message: "Unsupported list op", currentSeq: snapshot.seq)
            }
            nextVal = .array(items)
        case "stage":
            guard op.opType == "advance", case let .string(target) = op.value else {
                return .rejected(code: "validation_failed", message: "Stage only supports advance", currentSeq: snapshot.seq)
            }
            guard let targetIdx = schema.stages.firstIndex(of: target) else {
                return .rejected(code: "validation_failed", message: "Unknown stage", currentSeq: snapshot.seq)
            }
            let curStage: String?
            if case let .string(s) = currentVal { curStage = s } else { curStage = schema.stages.first }
            let curIdx = curStage.flatMap { schema.stages.firstIndex(of: $0) } ?? -1
            if targetIdx <= curIdx {
                return .rejected(code: "validation_failed", message: "Stage must advance forward", currentSeq: snapshot.seq)
            }
            nextVal = .string(target)
        default:
            return .rejected(code: "validation_failed", message: "Unknown kind", currentSeq: snapshot.seq)
        }

        var nextValues = snapshot.values
        nextValues[op.state] = nextVal
        var nextStateSeqs = snapshot.stateSeqs
        nextStateSeqs[op.state] = currentStateSeq + 1

        let prevBytes = CanonicalJson.utf8ByteLength(.object(snapshot.values))
        let nextBytes = CanonicalJson.utf8ByteLength(.object(nextValues))
        let isHeadroomEligible = (schema.kind == "stage" && op.opType == "advance")
            || op.opType == "remove" || op.opType == "clear" || nextBytes <= prevBytes
        let cap = isHeadroomEligible
            ? SproutConstants.maxSnapshotBytes + SproutConstants.snapshotStageHeadroomBytes
            : SproutConstants.maxSnapshotBytes

        if nextBytes > cap {
            return .rejected(code: "snapshot_too_large", message: "Snapshot exceeds byte cap", currentSeq: snapshot.seq)
        }
        return .accepted(SharedSnapshot(seq: snapshot.seq + 1, stateSeqs: nextStateSeqs, values: nextValues))
    }
}
