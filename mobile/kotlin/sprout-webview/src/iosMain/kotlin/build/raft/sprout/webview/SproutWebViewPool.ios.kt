package build.raft.sprout.webview

/**
 * iOS KMP Tier B Restricted WKWebView configuration constants & dual-world contract.
 *
 * Security breakthrough on iOS 14+:
 * - `defaultWebpagePreferences.allowsContentJavaScript = false` completely disables JS in
 *   `WKContentWorld.pageWorld` (zero untrusted page-world execution under any parser bug).
 * - The signed offline `@sprout-build/mobile-shell` bundle runs strictly in
 *   `WKContentWorld.defaultClientWorld` via `WKUserScript` + `WKScriptMessageHandlerWithReply`.
 * - A compiled `WKContentRuleList` blocks all network loads (`.*`) except `^sprout-local://app/`.
 */
object SproutIosWebViewConfig {
    const val ALLOWS_PAGE_WORLD_JS: Boolean = false
    const val ALLOWS_LINK_PREVIEW: Boolean = false
    const val SCROLL_VIEW_ENABLED: Boolean = false
    const val FRAUDULENT_WARNING_ENABLED: Boolean = false
    const val MAX_WARM_POOL_ENTRIES: Int = 3

    val CONTENT_RULE_LIST_JSON: String = """
        [
          {
            "trigger": { "url-filter": ".*" },
            "action": { "type": "block" }
          },
          {
            "trigger": { "url-filter": "^sprout-local://app/" },
            "action": { "type": "ignore-previous-rules" }
          }
        ]
    """.trimIndent()
}
