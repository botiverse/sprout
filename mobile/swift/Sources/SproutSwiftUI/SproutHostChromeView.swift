#if canImport(SwiftUI)
import SproutRuntime
import SwiftUI

public struct StageBadgeModel: Equatable, Sendable {
    public let label: String
    public let isSuccess: Bool

    public init(label: String, isSuccess: Bool = false) {
        self.label = label
        self.isSuccess = isSuccess
    }
}

/// 100% Native Out-of-Box Host Chrome rendered OUTSIDE card content & OUTSIDE Tier B WKWebView.
public struct SproutHostChromeView<Content: View>: View {
    @Environment(\.sproutTheme) private var theme
    @ObservedObject private var store: SproutCardStore

    private let cardLabel: String?
    private let stageBadge: StageBadgeModel?
    private let transparencySummary: String?
    private let onConfirmStage: (String, String) -> Void
    private let content: () -> Content

    public init(
        store: SproutCardStore,
        cardLabel: String? = nil,
        stageBadge: StageBadgeModel? = nil,
        transparencySummary: String? = nil,
        onConfirmStage: @escaping (String, String) -> Void = { _, _ in },
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.store = store
        self.cardLabel = cardLabel
        self.stageBadge = stageBadge
        self.transparencySummary = transparencySummary
        self.onConfirmStage = onConfirmStage
        self.content = content
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if cardLabel != nil || stageBadge != nil {
                HStack {
                    Text(cardLabel ?? "")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Color(sproutHex: theme.fgMutedHex))
                    Spacer()
                    if let badge = stageBadge {
                        Text(badge.label)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Color(sproutHex: badge.isSuccess ? theme.successHex : theme.fgMutedHex))
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color(sproutHex: theme.bgRaisedHex))
            }

            if store.offlineReadOnly {
                Text("Offline — viewing read-only snapshot")
                    .font(.caption)
                    .foregroundStyle(Color(sproutHex: theme.warningHex))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
            } else if store.showPendingIndicator {
                Text("Saving changes…")
                    .font(.caption)
                    .foregroundStyle(Color(sproutHex: theme.fgMutedHex))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
            }

            if let rejection = store.lastRejectionMessage {
                Text(rejection)
                    .font(.caption)
                    .foregroundStyle(Color(sproutHex: theme.dangerHex))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
            }

            content()

            ForEach(store.pendingDeletes) { entry in
                HStack {
                    Text("Removed \"\(entry.itemLabel)\"")
                        .font(.caption)
                        .foregroundStyle(Color(sproutHex: theme.fgHex))
                    Spacer()
                    Button("Undo") {
                        store.undoListRemove(opId: entry.opId)
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color(sproutHex: theme.accentHex))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color(sproutHex: theme.bgRaisedHex))
            }

            if let transparencySummary {
                Text(transparencySummary)
                    .font(.caption2)
                    .foregroundStyle(Color(sproutHex: theme.fgMutedHex))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Color(sproutHex: theme.bgRaisedHex))
            }
        }
        .background(Color(sproutHex: theme.bgHex))
        .clipShape(RoundedRectangle(cornerRadius: theme.radiusPt))
        .overlay(
            RoundedRectangle(cornerRadius: theme.radiusPt)
                .stroke(Color(sproutHex: theme.borderHex), lineWidth: 1)
        )
        .alert(
            "Confirm stage change",
            isPresented: Binding(
                get: { store.pendingStageConfirm != nil },
                set: { if !$0 { store.dismissStageConfirm() } }
            ),
            presenting: store.pendingStageConfirm
        ) { confirm in
            Button("Confirm", role: .destructive) {
                onConfirmStage(confirm.stateName, confirm.targetStage)
                store.dismissStageConfirm()
            }
            Button("Cancel", role: .cancel) {
                store.dismissStageConfirm()
            }
        } message: { confirm in
            Text("Advance \"\(confirm.stateName)\" to \"\(confirm.label)\"? This cannot be undone.")
        }
    }
}
#endif
