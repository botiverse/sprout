import Foundation
import SproutProtocol

/// Unforgeable host-minted gesture token recorded on native `UITouch` / hardware key events.
public struct SproutGestureToken: Equatable, Sendable {
    public let monotonicMs: Int64
    public let source: String

    public init(monotonicMs: Int64, source: String) {
        self.monotonicMs = monotonicMs
        self.source = source
    }

    public func isFresh(nowMonotonicMs: Int64) -> Bool {
        let delta = nowMonotonicMs - monotonicMs
        return delta >= 0 && delta <= SproutConstants.gestureFreshnessWindowMs
    }
}

public struct SproutHeightKey: Hashable, Sendable {
    public let messageId: String
    public let sourceHash: String
    public let stateSeq: Int64
    public let widthBucketPt: Int
    public let fontScaleBucket: Int
    public let isDark: Bool

    public init(
        messageId: String,
        sourceHash: String,
        stateSeq: Int64,
        widthPt: Double,
        fontScale: Double,
        isDark: Bool
    ) {
        self.messageId = messageId
        self.sourceHash = sourceHash
        self.stateSeq = stateSeq
        self.widthBucketPt = Int(widthPt / 2.0) * 2
        self.fontScaleBucket = Int(fontScale * 20.0)
        self.isDark = isDark
    }
}

public struct PendingDeleteEntry: Identifiable, Equatable, Sendable {
    public var id: String { opId }
    public let opId: String
    public let messageId: String
    public let stateName: String
    public let itemId: String
    public let itemLabel: String
    public let wireOp: WireOp
    public let sendAtEpochMs: Int64
}

public struct PendingStageConfirm: Equatable, Sendable {
    public let stateName: String
    public let targetStage: String
    public let label: String
    public let expectedCurrentStage: String
}

/// Lifecycle-surviving per-card host UX state store (views own zero protocol state).
@MainActor
public final class SproutCardStore: ObservableObject {
    public let messageId: String

    @Published public private(set) var showPendingIndicator: Bool = false
    @Published public private(set) var offlineReadOnly: Bool = false
    @Published public private(set) var pendingDeletes: [PendingDeleteEntry] = []
    @Published public private(set) var pendingStageConfirm: PendingStageConfirm?
    @Published public private(set) var lastRejectionMessage: String?

    private var inFlightStartMs: Int64?
    private var offlineStartMs: Int64?

    public init(messageId: String) {
        self.messageId = messageId
    }

    public func markOpInFlight(nowMonotonicMs: Int64) {
        if inFlightStartMs == nil { inFlightStartMs = nowMonotonicMs }
        refreshTimers(nowMonotonicMs: nowMonotonicMs)
    }

    public func markOpsSettled() {
        inFlightStartMs = nil
        showPendingIndicator = false
    }

    public func onConnectivityChanged(isOnline: Bool, nowMonotonicMs: Int64) {
        offlineStartMs = isOnline ? nil : (offlineStartMs ?? nowMonotonicMs)
        refreshTimers(nowMonotonicMs: nowMonotonicMs)
    }

    public func refreshTimers(nowMonotonicMs: Int64) {
        showPendingIndicator = inFlightStartMs.map {
            nowMonotonicMs - $0 >= SproutConstants.pendingIndicatorDelayMs
        } ?? false
        offlineReadOnly = offlineStartMs.map {
            nowMonotonicMs - $0 >= SproutConstants.offlineReadOnlyDelayMs
        } ?? false
    }

    public func scheduleListRemoveUndo(
        op: WireOp,
        itemId: String,
        itemLabel: String,
        nowEpochMs: Int64,
        gesture: SproutGestureToken,
        nowMonotonicMs: Int64
    ) -> PendingDeleteEntry? {
        guard gesture.isFresh(nowMonotonicMs: nowMonotonicMs) else { return nil }
        let entry = PendingDeleteEntry(
            opId: op.opId,
            messageId: messageId,
            stateName: op.state,
            itemId: itemId,
            itemLabel: itemLabel,
            wireOp: op,
            sendAtEpochMs: nowEpochMs + SproutConstants.listRemoveUndoDelayMs
        )
        pendingDeletes.append(entry)
        return entry
    }

    public func undoListRemove(opId: String) {
        pendingDeletes.removeAll { $0.opId == opId }
    }

    public func requestStageConfirm(_ confirm: PendingStageConfirm) {
        pendingStageConfirm = confirm
    }

    public func dismissStageConfirm() {
        pendingStageConfirm = nil
    }

    public func reconcileSnapshot(currentStageByState: [String: String]) {
        guard let confirm = pendingStageConfirm else { return }
        if let liveStage = currentStageByState[confirm.stateName], liveStage != confirm.expectedCurrentStage {
            pendingStageConfirm = nil
            lastRejectionMessage = "Stage already advanced to \(liveStage)"
        }
    }
}
