import Foundation
#if canImport(SwiftUI)
import SwiftUI
#endif

/// Exact 12 WCAG-AA theme tokens aligned 1:1 with Web `SproutFrame.tsx`,
/// `@sprout-build/mobile-shell` `style.ts`, and Android `SproutTheme.kt`.
public struct SproutThemeTokens: Equatable, Sendable {
    public let mode: String
    public let fgHex: String
    public let fgMutedHex: String
    public let bgHex: String
    public let bgRaisedHex: String
    public let borderHex: String
    public let accentHex: String
    public let accentFgHex: String
    public let successHex: String
    public let warningHex: String
    public let dangerHex: String
    public let radiusPt: Double

    public static let light = SproutThemeTokens(
        mode: "light",
        fgHex: "#0f172a",
        fgMutedHex: "#475569",
        bgHex: "#ffffff",
        bgRaisedHex: "#f8fafc",
        borderHex: "#e2e8f0",
        accentHex: "#2563eb",
        accentFgHex: "#ffffff",
        successHex: "#047857",
        warningHex: "#b45309",
        dangerHex: "#dc2626",
        radiusPt: 10.0
    )

    public static let dark = SproutThemeTokens(
        mode: "dark",
        fgHex: "#f1f5f9",
        fgMutedHex: "#94a3b8",
        bgHex: "#0f172a",
        bgRaisedHex: "#1e293b",
        borderHex: "#334155",
        accentHex: "#60a5fa",
        accentFgHex: "#0f172a",
        successHex: "#34d399",
        warningHex: "#fbbf24",
        dangerHex: "#f87171",
        radiusPt: 10.0
    )
}

#if canImport(SwiftUI)
extension Color {
    init(sproutHex: String) {
        let clean = sproutHex.hasPrefix("#") ? String(sproutHex.dropFirst()) : sproutHex
        var rgb: UInt64 = 0
        Scanner(string: clean).scanHexInt64(&rgb)
        let r = Double((rgb >> 16) & 0xFF) / 255.0
        let g = Double((rgb >> 8) & 0xFF) / 255.0
        let b = Double(rgb & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: 1.0)
    }
}

private struct SproutThemeKey: EnvironmentKey {
    static let defaultValue: SproutThemeTokens = .light
}

public extension EnvironmentValues {
    var sproutTheme: SproutThemeTokens {
        get { self[SproutThemeKey.self] }
        set { self[SproutThemeKey.self] = newValue }
    }
}
#endif
