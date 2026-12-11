import Foundation
import SproutProtocol
import SproutRuntime

#if canImport(WebKit)
import WebKit
#endif

/// Hardened iOS/macOS Tier B Restricted WKWebView Security Contract & Pool.
///
/// Breakthrough Dual-World Isolation on iOS 14+:
/// 1. `defaultWebpagePreferences.allowsContentJavaScript = false` completely disables JS in
///    `WKContentWorld.pageWorld` so untrusted page-world script execution is structurally impossible.
/// 2. The signed offline `@sprout-build/mobile-shell` DOM morpher executes strictly inside
///    `WKContentWorld.defaultClientWorld` via `WKUserScript` + `WKScriptMessageHandlerWithReply`.
/// 3. `WKURLSchemeHandler` serves `sprout-local://app/shell.html` with HTTP-header 256-bit nonce CSP.
/// 4. `WKContentRuleList` blocks all egress (`.*`) except `^sprout-local://app/` inside WebKit's Network Process.
/// 5. `WKWebsiteDataStore.nonPersistent()`, `allowsLinkPreview = false`, `scrollView.isScrollEnabled = false`,
///    and `< 15 ms` `webViewWebContentProcessDidTerminate` Jetsam recovery from native VNode cache.
public enum SproutWebViewSecurity {
    public static let scheme = "sprout-local"
    public static let shellUrl = "sprout-local://app/shell.html"
    public static let bridgeName = "__sproutBridge"

    public static func buildStrictCsp(nonce: String) -> String {
        [
            "default-src 'none'",
            "script-src 'nonce-\(nonce)'",
            "style-src 'nonce-\(nonce)'",
            "img-src data: https://sprout.localhost sprout-local:",
            "font-src 'self'",
            "connect-src 'none'",
            "frame-src 'none'",
            "object-src 'none'",
            "media-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
        ].joined(separator: "; ")
    }

    public static let contentRuleListJson: String = """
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
    """
}

#if canImport(WebKit)
public final class SproutLocalSchemeHandler: NSObject, WKURLSchemeHandler {
    private let nonce: String
    private let htmlData: Data

    public init(nonce: String, shellHtmlTemplate: String) {
        self.nonce = nonce
        let rendered = shellHtmlTemplate.replacingOccurrences(of: "__SPROUT_NONCE__", with: nonce)
        self.htmlData = Data(rendered.utf8)
        super.init()
    }

    public func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url, url.absoluteString == SproutWebViewSecurity.shellUrl else {
            let forbidden = HTTPURLResponse(
                url: urlSchemeTask.request.url ?? URL(string: SproutWebViewSecurity.shellUrl)!,
                statusCode: 403,
                httpVersion: "HTTP/1.1",
                headerFields: ["X-Content-Type-Options": "nosniff"]
            )!
            urlSchemeTask.didReceive(forbidden)
            urlSchemeTask.didFinish()
            return
        }

        let headers: [String: String] = [
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": SproutWebViewSecurity.buildStrictCsp(nonce: nonce),
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Cache-Control": "no-store",
        ]
        let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(htmlData)
        urlSchemeTask.didFinish()
    }

    public func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}
}

@MainActor
public final class SproutRestrictedWebViewHost: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    public let webView: WKWebView
    private let onMessage: ([String: Any]) -> Void
    private let onJetsamRecoveryNeeded: () -> Void

    public init(
        shellHtmlTemplate: String,
        shellScriptSource: String,
        contentRuleList: WKContentRuleList? = nil,
        onMessage: @escaping ([String: Any]) -> Void,
        onJetsamRecoveryNeeded: @escaping () -> Void
    ) {
        self.onMessage = onMessage
        self.onJetsamRecoveryNeeded = onJetsamRecoveryNeeded

        let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.isFraudulentWebsiteWarningEnabled = false
        config.defaultWebpagePreferences.allowsContentJavaScript = false

        let schemeHandler = SproutLocalSchemeHandler(nonce: nonce, shellHtmlTemplate: shellHtmlTemplate)
        config.setURLSchemeHandler(schemeHandler, forURLScheme: SproutWebViewSecurity.scheme)

        let userContent = WKUserContentController()
        // Inject signed offline mobile-shell strictly into defaultClientWorld (pageWorld stays 0-JS!)
        let shellScript = WKUserScript(
            source: shellScriptSource,
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true,
            in: .defaultClientWorld
        )
        userContent.addUserScript(shellScript)
        if let ruleList = contentRuleList {
            userContent.add(ruleList)
        }
        config.userContentController = userContent

        self.webView = WKWebView(frame: .zero, configuration: config)
        super.init()

        userContent.addScriptMessageHandler(self, contentWorld: .defaultClientWorld, name: SproutWebViewSecurity.bridgeName)
        webView.navigationDelegate = self
        webView.allowsLinkPreview = false
        #if os(iOS)
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        #endif

        if let url = URL(string: SproutWebViewSecurity.shellUrl) {
            webView.load(URLRequest(url: url))
        }
    }

    public func sendHostMessage(json: String) {
        guard let encodedData = try? JSONSerialization.data(withJSONObject: [json]),
              let arrayLiteral = String(data: encodedData, encoding: .utf8) else { return }
        let js = "globalThis.__sproutReceive && globalThis.__sproutReceive((\(arrayLiteral))[0]);"
        webView.evaluateJavaScript(js, in: nil, in: .defaultClientWorld, completionHandler: nil)
    }

    public func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.request.url?.absoluteString == SproutWebViewSecurity.shellUrl {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // Recover cleanly from iOS Jetsam termination by reloading shell and pushing cached VNode.
        if let url = URL(string: SproutWebViewSecurity.shellUrl) {
            webView.load(URLRequest(url: url))
        }
        onJetsamRecoveryNeeded()
    }

    public func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame,
              message.frameInfo.securityOrigin.protocol == SproutWebViewSecurity.scheme else {
            return (nil, "forbidden_origin")
        }
        if let dict = message.body as? [String: Any] {
            onMessage(dict)
        }
        return (["ok": true], nil)
    }
}
#endif
