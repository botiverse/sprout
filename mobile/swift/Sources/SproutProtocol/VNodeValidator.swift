import Foundation

public indirect enum VNode: Equatable, Sendable {
    case text(String)
    case element(VElement)
}

public struct VElement: Equatable, Sendable {
    public let tag: String
    public let id: String?
    public let props: [String: SproutJsonValue]?
    public let events: [String: String]?
    public let children: [VNode]?
    public let slots: [String: [VNode]]?

    public init(
        tag: String,
        id: String? = nil,
        props: [String: SproutJsonValue]? = nil,
        events: [String: String]? = nil,
        children: [VNode]? = nil,
        slots: [String: [VNode]]? = nil
    ) {
        self.tag = tag
        self.id = id
        self.props = props
        self.events = events
        self.children = children
        self.slots = slots
    }
}

public enum RenderTier: String, Equatable, Sendable {
    case nativeCatalog
    case restrictedWebView
}

/// Sticky monotonic tier promotion latch keyed by `(messageId, sourceHash)`.
public final class TierPromotionLatch {
    private var latched: [String: RenderTier] = [:]

    public init() {}

    public func resolve(
        messageId: String,
        sourceHash: String,
        roots: [VNode],
        nativeSupportedTags: Set<String>
    ) -> RenderTier {
        let key = "\(messageId):\(sourceHash)"
        if latched[key] == .restrictedWebView {
            return .restrictedWebView
        }
        let computed = classifyVNodeTree(roots: roots, nativeSupportedTags: nativeSupportedTags)
        if computed == .restrictedWebView {
            latched[key] = .restrictedWebView
        }
        return computed
    }

    public func seedHint(messageId: String, sourceHash: String, tier: RenderTier) {
        if tier == .restrictedWebView {
            latched["\(messageId):\(sourceHash)"] = tier
        }
    }
}

public func classifyVNodeTree(roots: [VNode], nativeSupportedTags: Set<String>) -> RenderTier {
    var stack = roots
    while let node = stack.popLast() {
        guard case let .element(el) = node else { continue }
        if !nativeSupportedTags.contains(el.tag) {
            return .restrictedWebView
        }
        if let props = el.props, props["style"] != nil || props["className"] != nil {
            return .restrictedWebView
        }
        if let children = el.children {
            stack.append(contentsOf: children)
        }
        if let slots = el.slots {
            for slotNodes in slots.values {
                stack.append(contentsOf: slotNodes)
            }
        }
    }
    return .nativeCatalog
}

public struct VNodeValidationResult: Equatable, Sendable {
    public let ok: Bool
    public let errors: [String]
    public let nodeCount: Int
    public let totalTextChars: Int
}

public enum VNodeValidator {
    private static let blockedTags: Set<String> = [
        "script", "iframe", "frame", "frameset", "object", "embed", "applet",
        "link", "meta", "base", "style", "title", "template", "portal", "dialog",
        "foreignobject", "animate", "animatetransform", "animatemotion", "set",
    ]

    private static let forbiddenProps: Set<String> = [
        "dangerouslysetinnerhtml", "innerhtml", "outerhtml", "srcdoc", "formaction", "autofocus",
    ]

    public static func isSafeUrl(attrName: String, raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if trimmed.hasPrefix("#") { return true }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("javascript:") || lower.hasPrefix("vbscript:") || lower.hasPrefix("file:") || lower.hasPrefix("blob:") {
            return false
        }
        if attrName == "src" && lower.hasPrefix("data:image/") {
            let validPrefix = lower.hasPrefix("data:image/png;base64,")
                || lower.hasPrefix("data:image/jpeg;base64,")
                || lower.hasPrefix("data:image/webp;base64,")
                || lower.hasPrefix("data:image/gif;base64,")
            return validPrefix
        }
        if lower.hasPrefix("data:") { return false }
        return lower.hasPrefix("https://") || lower.hasPrefix("http://") || (attrName == "href" && lower.hasPrefix("mailto:"))
    }

    public static func isSafeSvgPaintValue(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= SproutConstants.maxSvgPaintLength else { return false }
        let lower = trimmed.lowercased()
        if lower.contains("javascript:") || lower.contains("expression(") || lower.contains("/*") {
            return false
        }
        if lower.hasPrefix("url(") {
            guard lower.hasSuffix(")") else { return false }
            let start = trimmed.index(trimmed.startIndex, offsetBy: 4)
            let end = trimmed.index(before: trimmed.endIndex)
            let inner = String(trimmed[start..<end]).trimmingCharacters(in: CharacterSet(charactersIn: " '\""))
            return inner.hasPrefix("#") && inner.count > 1 && !inner.contains(where: { $0.isWhitespace || $0 == "(" || $0 == ")" })
        }
        return true
    }

    public static func validateTree(_ roots: [VNode]) -> VNodeValidationResult {
        var errors: [String] = []
        var count = 0
        var totalText = 0
        var totalSvgGeometry = 0

        func visit(_ node: VNode, depth: Int) {
            count += 1
            if count > SproutConstants.maxVNodeCount {
                errors.append("vnode_count_exceeded")
                return
            }
            if depth > SproutConstants.maxVNodeDepth {
                errors.append("vnode_depth_exceeded")
                return
            }
            switch node {
            case let .text(s):
                let chars = s.unicodeScalars.count
                if chars > SproutConstants.maxTextNodeChars { errors.append("text_node_too_long") }
                totalText += chars
                if totalText > SproutConstants.maxFrameTextChars { errors.append("frame_text_too_long") }
            case let .element(el):
                let lowerTag = el.tag.lowercased()
                if blockedTags.contains(lowerTag) {
                    errors.append("blocked_tag:\(lowerTag)")
                    return
                }
                if let props = el.props {
                    for (k, v) in props {
                        let lk = k.lowercased()
                        if forbiddenProps.contains(lk) || lk.hasPrefix("on") {
                            errors.append("forbidden_prop:\(k)")
                        }
                        if case let .string(str) = v {
                            if (lk == "href" || lk == "src" || lk == "action") && !isSafeUrl(attrName: lk, raw: str) {
                                errors.append("unsafe_url:\(k)")
                            }
                            if (lk == "fill" || lk == "stroke") && !isSafeSvgPaintValue(str) {
                                errors.append("unsafe_svg_paint:\(k)")
                            }
                            if lk == "d" || lk == "points" {
                                if str.count > SproutConstants.maxSvgPathDChars { errors.append("svg_path_too_long") }
                                totalSvgGeometry += str.count
                                if totalSvgGeometry > SproutConstants.maxSvgTotalGeometryChars {
                                    errors.append("svg_geometry_budget_exceeded")
                                }
                            }
                        }
                    }
                }
                el.children?.forEach { visit($0, depth: depth + 1) }
                el.slots?.values.forEach { slotList in slotList.forEach { visit($0, depth: depth + 1) } }
            }
        }

        roots.forEach { visit($0, depth: 1) }
        return VNodeValidationResult(ok: errors.isEmpty, errors: errors, nodeCount: count, totalTextChars: totalText)
    }
}
