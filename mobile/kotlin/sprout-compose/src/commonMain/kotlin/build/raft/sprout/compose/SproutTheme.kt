package build.raft.sprout.compose

import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Exact 12 WCAG-AA theme tokens aligned 1:1 with Web `SproutFrame.tsx`,
 * `@sprout-build/mobile-shell` `style.ts`, and iOS `SproutTheme.swift`.
 * Zero QuickJS reruns on dark/light switch!
 */
data class SproutThemeTokens(
    val mode: String,
    val fgHex: String,
    val fgMutedHex: String,
    val bgHex: String,
    val bgRaisedHex: String,
    val borderHex: String,
    val accentHex: String,
    val accentFgHex: String,
    val successHex: String,
    val warningHex: String,
    val dangerHex: String,
    val radiusDp: Dp = 10.dp,
) {
    val fg: Color get() = parseHexColor(fgHex)
    val fgMuted: Color get() = parseHexColor(fgMutedHex)
    val bg: Color get() = parseHexColor(bgHex)
    val bgRaised: Color get() = parseHexColor(bgRaisedHex)
    val border: Color get() = parseHexColor(borderHex)
    val accent: Color get() = parseHexColor(accentHex)
    val accentFg: Color get() = parseHexColor(accentFgHex)
    val success: Color get() = parseHexColor(successHex)
    val warning: Color get() = parseHexColor(warningHex)
    val danger: Color get() = parseHexColor(dangerHex)
    val isDark: Boolean get() = mode == "dark"
}

val SproutLightTheme = SproutThemeTokens(
    mode = "light",
    fgHex = "#0f172a",
    fgMutedHex = "#475569",
    bgHex = "#ffffff",
    bgRaisedHex = "#f8fafc",
    borderHex = "#e2e8f0",
    accentHex = "#2563eb",
    accentFgHex = "#ffffff",
    successHex = "#047857",
    warningHex = "#b45309",
    dangerHex = "#dc2626",
    radiusDp = 10.dp,
)

val SproutDarkTheme = SproutThemeTokens(
    mode = "dark",
    fgHex = "#f1f5f9",
    fgMutedHex = "#94a3b8",
    bgHex = "#0f172a",
    bgRaisedHex = "#1e293b",
    borderHex = "#334155",
    accentHex = "#60a5fa",
    accentFgHex = "#0f172a",
    successHex = "#34d399",
    warningHex = "#fbbf24",
    dangerHex = "#f87171",
    radiusDp = 10.dp,
)

val LocalSproutTheme = staticCompositionLocalOf { SproutLightTheme }

private fun parseHexColor(hex: String): Color {
    val clean = hex.removePrefix("#")
    val rgb = clean.toLong(16)
    return Color(0xFF000000L or rgb)
}
