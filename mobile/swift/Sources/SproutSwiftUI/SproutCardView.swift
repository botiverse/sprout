#if canImport(SwiftUI)
import SproutProtocol
import SproutRuntime
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Hybrid Option B `SproutCardView`:
/// - Routes pure `raft-ui@1` catalog trees to **Tier A** (0 WKWebViews, 120fps native SwiftUI).
/// - Routes HTML / `<style>` / `<svg>` / custom-CSS trees to **Tier B** (Pooled Dual-World
///   `WKWebView`) with monotonic `A -> B` promotion latch and cached height reservation.
public struct SproutCardView<TierBView: View>: View {
    @Environment(\.sproutTheme) private var theme
    @ObservedObject private var store: SproutCardStore

    private let messageId: String
    private let sourceHash: String
    private let roots: [VNode]
    private let latch: TierPromotionLatch
    private let cardLabel: String?
    private let stageBadge: StageBadgeModel?
    private let transparencySummary: String?
    private let cachedTierBHeightPt: CGFloat
    private let onEvent: (String, String, SproutJsonValue?) -> Void
    private let onSecretTap: (String, String, String, String?) -> Void
    private let tierBContent: (CGFloat) -> TierBView

    public init(
        messageId: String,
        sourceHash: String,
        roots: [VNode],
        latch: TierPromotionLatch,
        store: SproutCardStore,
        cardLabel: String? = nil,
        stageBadge: StageBadgeModel? = nil,
        transparencySummary: String? = nil,
        cachedTierBHeightPt: CGFloat = 120,
        onEvent: @escaping (String, String, SproutJsonValue?) -> Void,
        onSecretTap: @escaping (String, String, String, String?) -> Void,
        @ViewBuilder tierBContent: @escaping (CGFloat) -> TierBView
    ) {
        self.messageId = messageId
        self.sourceHash = sourceHash
        self.roots = roots
        self.latch = latch
        self.store = store
        self.cardLabel = cardLabel
        self.stageBadge = stageBadge
        self.transparencySummary = transparencySummary
        self.cachedTierBHeightPt = cachedTierBHeightPt
        self.onEvent = onEvent
        self.onSecretTap = onSecretTap
        self.tierBContent = tierBContent
    }

    public var body: some View {
        let tier = latch.resolve(
            messageId: messageId,
            sourceHash: sourceHash,
            roots: roots,
            nativeSupportedTags: SproutCatalogTags.nativeSupportedTags
        )
        SproutHostChromeView(
            store: store,
            cardLabel: cardLabel,
            stageBadge: stageBadge,
            transparencySummary: transparencySummary
        ) {
            switch tier {
            case .nativeCatalog:
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(roots.enumerated()), id: \.offset) { _, node in
                        NativeCatalogNodeView(
                            node: node,
                            readOnly: store.offlineReadOnly,
                            onEvent: onEvent,
                            onSecretTap: onSecretTap
                        )
                    }
                }
                .padding(12)
            case .restrictedWebView:
                tierBContent(cachedTierBHeightPt)
            }
        }
    }
}

private struct NativeCatalogNodeView: View {
    @Environment(\.sproutTheme) private var theme
    let node: VNode
    let readOnly: Bool
    let onEvent: (String, String, SproutJsonValue?) -> Void
    let onSecretTap: (String, String, String, String?) -> Void

    var body: some View {
        switch node {
        case let .text(str):
            Text(str).foregroundStyle(Color(sproutHex: theme.fgHex))
        case let .element(el):
            renderElement(el)
        }
    }

    @ViewBuilder
    private func renderElement(_ el: VElement) -> some View {
        let props = el.props ?? [:]
        let nodeId = el.id ?? el.tag
        let children = el.children ?? []
        let disabled = readOnly || (props["disabled"] == .bool(true))

        switch el.tag {
        case "Stack", "Box", "CardContent", "Tabs", "TabsPanel", "RadioGroup", "DescriptionList":
            VStack(alignment: .leading, spacing: gapPt(props["gap"])) {
                ForEach(Array(children.enumerated()), id: \.offset) { _, c in
                    NativeCatalogNodeView(node: c, readOnly: readOnly, onEvent: onEvent, onSecretTap: onSecretTap)
                }
            }
        case "Row", "TabsList", "SegmentedControl", "CardHeader", "CardFooter", "DescriptionItem":
            HStack(spacing: gapPt(props["gap"])) {
                ForEach(Array(children.enumerated()), id: \.offset) { _, c in
                    NativeCatalogNodeView(node: c, readOnly: readOnly, onEvent: onEvent, onSecretTap: onSecretTap)
                }
            }
        case "Card", "Banner", "EmptyState":
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(children.enumerated()), id: \.offset) { _, c in
                    NativeCatalogNodeView(node: c, readOnly: readOnly, onEvent: onEvent, onSecretTap: onSecretTap)
                }
            }
            .padding(12)
            .background(Color(sproutHex: theme.bgRaisedHex))
            .clipShape(RoundedRectangle(cornerRadius: theme.radiusPt))
            .overlay(RoundedRectangle(cornerRadius: theme.radiusPt).stroke(Color(sproutHex: theme.borderHex), lineWidth: 1))
        case "Heading", "CardTitle":
            Text(plainText(children))
                .font(.headline)
                .foregroundStyle(Color(sproutHex: theme.fgHex))
        case "Text", "CardDescription", "Badge", "Status", "Avatar", "Link":
            Text(plainText(children))
                .font(el.tag == "Badge" ? .caption : .body)
                .foregroundStyle(Color(sproutHex: el.tag == "Link" ? theme.accentHex : theme.fgHex))
        case "Divider", "Separator":
            Divider()
        case "Progress":
            let val: Double = {
                if case let .int(n) = props["value"] { return Double(n) }
                return 0
            }()
            let maxV: Double = {
                if case let .int(n) = props["max"], n > 0 { return Double(n) }
                return 100
            }()
            ProgressView(value: min(max(val / maxV, 0), 1))
                .tint(Color(sproutHex: theme.accentHex))
        case "Button", "TabsTab", "SegmentedItem", "RadioItem":
            Button(plainText(children)) {
                onEvent(nodeId, "onClick", nil)
            }
            .disabled(disabled)
            .buttonStyle(.borderedProminent)
            .tint(Color(sproutHex: theme.accentHex))
        case "Checkbox", "Switch":
            let isOn = props["checked"] == .bool(true)
            Toggle(plainText(children), isOn: Binding(
                get: { isOn },
                set: { onEvent(nodeId, "onChange", .bool($0)) }
            ))
            .disabled(disabled)
        case "HostSecretInput":
            let fieldName: String = {
                if case let .string(s) = props["name"] { return s }
                return nodeId
            }()
            let label: String = {
                if case let .string(s) = props["label"] { return s }
                return "Enter secret securely…"
            }()
            let keyId: String? = {
                if case let .string(s) = props["keyId"] { return s }
                return nil
            }()
            let submitted = props["submitted"] == .bool(true)
            Button(submitted ? "\(label) (sealed)" : label) {
                onSecretTap(nodeId, fieldName, label, keyId)
            }
            .disabled(disabled)
            .buttonStyle(.bordered)
        default:
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(children.enumerated()), id: \.offset) { _, c in
                    NativeCatalogNodeView(node: c, readOnly: readOnly, onEvent: onEvent, onSecretTap: onSecretTap)
                }
            }
        }
    }

    private func gapPt(_ val: SproutJsonValue?) -> CGFloat {
        guard case let .string(s) = val else { return 12 }
        switch s {
        case "none": return 0
        case "xs": return 4
        case "sm": return 8
        case "lg": return 16
        default: return 12
        }
    }

    private func plainText(_ nodes: [VNode]) -> String {
        nodes.map { node in
            switch node {
            case let .text(s): return s
            case let .element(el): return plainText(el.children ?? [])
            }
        }.joined()
    }
}

#if canImport(UIKit)
/// Upward-scroll delta compensation helper for `UICollectionView` chat timelines:
/// adjusts `contentOffset.y` synchronously without animation whenever an above-viewport
/// Tier B card resizes from placeholder height to measured height.
@MainActor
public enum SproutCollectionScrollCompensator {
    public static func applyHeightDelta(
        in collectionView: UICollectionView,
        deltaPt: CGFloat,
        isAboveReadingAnchor: Bool,
        updateConstraint: () -> Void
    ) {
        UIView.performWithoutAnimation {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            updateConstraint()
            collectionView.collectionViewLayout.invalidateLayout()
            collectionView.layoutIfNeeded()
            if isAboveReadingAnchor && abs(deltaPt) >= 1.0 {
                var offset = collectionView.contentOffset
                offset.y += deltaPt
                collectionView.setContentOffset(offset, animated: false)
            }
            CATransaction.commit()
        }
    }
}
#endif
#endif
