package build.raft.sprout.protocol

/**
 * VNode AST, Hybrid Dual-Tier Classifier (`Tier A` Native Catalog vs `Tier B` Restricted WebView),
 * Monotonic Promotion Latch, and Fail-Closed VNode/URL/SVG Boundary Validator.
 */
sealed class VNode {
    data class Text(val text: String) : VNode()
    data class Element(
        val tag: String,
        val id: String? = null,
        val props: Map<String, Any?>? = null,
        val events: Map<String, String>? = null,
        val children: List<VNode>? = null,
        val slots: Map<String, List<VNode>>? = null,
    ) : VNode()
}

enum class RenderTier {
    NATIVE_CATALOG,
    RESTRICTED_WEBVIEW,
}

/**
 * Sticky one-way tier promotion latch keyed by `(messageId, sourceHash)`.
 * Prevents Tier A <-> Tier B visual thrashing when a stateful tab or streaming chunk
 * introduces HTML, `<style>`, `<svg>`, or custom CSS midway through a card's lifetime.
 */
class TierPromotionLatch {
    private val latched = LinkedHashMap<String, RenderTier>()

    fun resolve(messageId: String, sourceHash: String, roots: List<VNode>, nativeSupportedTags: Set<String>): RenderTier {
        val key = "$messageId:$sourceHash"
        if (latched[key] == RenderTier.RESTRICTED_WEBVIEW) {
            return RenderTier.RESTRICTED_WEBVIEW
        }
        val computed = classifyVNodeTree(roots, nativeSupportedTags)
        if (computed == RenderTier.RESTRICTED_WEBVIEW) {
            latched[key] = RenderTier.RESTRICTED_WEBVIEW
        }
        return computed
    }

    fun seedHint(messageId: String, sourceHash: String, tier: RenderTier) {
        if (tier == RenderTier.RESTRICTED_WEBVIEW) {
            latched["$messageId:$sourceHash"] = tier
        }
    }

    fun clearMessage(messageId: String) {
        val prefix = "$messageId:"
        val iter = latched.keys.iterator()
        while (iter.hasNext()) {
            if (iter.next().startsWith(prefix)) iter.remove()
        }
    }
}

/**
 * Deterministic O(N) classifier:
 * - Pure catalog trees (all tags in `nativeSupportedTags`, zero `style`/`className` overrides) -> `NATIVE_CATALOG` (Tier A).
 * - Any HTML tag, `<svg>`, `<style>`, custom `style`/`className`, or unknown tag -> `RESTRICTED_WEBVIEW` (Tier B).
 */
fun classifyVNodeTree(roots: List<VNode>, nativeSupportedTags: Set<String>): RenderTier {
    val stack = ArrayDeque<VNode>()
    for (r in roots) stack.addLast(r)
    while (stack.isNotEmpty()) {
        val node = stack.removeLast()
        if (node !is VNode.Element) continue
        if (node.tag !in nativeSupportedTags) return RenderTier.RESTRICTED_WEBVIEW
        val props = node.props
        if (props != null && (props.containsKey("style") || props.containsKey("className"))) {
            return RenderTier.RESTRICTED_WEBVIEW
        }
        node.children?.forEach { stack.addLast(it) }
        node.slots?.values?.forEach { list -> list.forEach { stack.addLast(it) } }
    }
    return RenderTier.NATIVE_CATALOG
}

data class VNodeValidationResult(
    val ok: Boolean,
    val errors: List<String> = emptyList(),
    val nodeCount: Int = 0,
    val totalTextChars: Int = 0,
)

object VNodeValidator {
    private val BLOCKED_TAGS = setOf(
        "script", "iframe", "frame", "frameset", "object", "embed", "applet",
        "link", "meta", "base", "style", "title", "template", "portal", "dialog",
        "foreignobject", "animate", "animatetransform", "animatemotion", "set",
    )

    private val FORBIDDEN_PROPS = setOf(
        "dangerouslysetinnerhtml", "innerhtml", "outerhtml", "srcdoc", "formaction", "autofocus",
    )

    private val SAFE_DATA_IMAGE_REGEX = Regex("^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$", RegexOption.IGNORE_CASE)

    /** Linear-time URL safety check (zero backtracking regex on untrusted prefixes). */
    fun isSafeUrl(attrName: String, raw: String): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return false
        if (trimmed.startsWith("#")) return true
        val lower = trimmed.lowercase()
        if (lower.startsWith("javascript:") || lower.startsWith("vbscript:") || lower.startsWith("file:") || lower.startsWith("blob:")) {
            return false
        }
        if (attrName == "src" && lower.startsWith("data:")) {
            return SAFE_DATA_IMAGE_REGEX.matches(trimmed)
        }
        if (lower.startsWith("data:")) return false
        return lower.startsWith("https://") || lower.startsWith("http://") || (attrName == "href" && lower.startsWith("mailto:"))
    }

    /** Linear-time SVG paint validator (`MAX_SVG_PAINT_LENGTH = 128`, local `#id` refs only). */
    fun isSafeSvgPaintValue(raw: String): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > SproutConstants.MAX_SVG_PAINT_LENGTH) return false
        val lower = trimmed.lowercase()
        if (lower.contains("javascript:") || lower.contains("expression(") || lower.contains("/*")) return false
        if (lower.startsWith("url(")) {
            if (!lower.endsWith(")")) return false
            val inner = trimmed.substring(4, trimmed.length - 1).trim().trim('\'', '"')
            return inner.startsWith("#") && inner.length > 1 && !inner.any { it.isWhitespace() || it == '(' || it == ')' }
        }
        return true
    }

    fun validateTree(roots: List<VNode>): VNodeValidationResult {
        val errors = mutableListOf<String>()
        var count = 0
        var totalText = 0
        var totalSvgGeometry = 0

        fun visit(node: VNode, depth: Int) {
            count += 1
            if (count > SproutConstants.MAX_VNODE_COUNT) {
                errors.add("vnode_count_exceeded")
                return
            }
            if (depth > SproutConstants.MAX_VNODE_DEPTH) {
                errors.add("vnode_depth_exceeded")
                return
            }
            when (node) {
                is VNode.Text -> {
                    if (UnicodeCodePoints.hasLoneSurrogate(node.text)) {
                        errors.add("lone_surrogate_text")
                    }
                    val chars = UnicodeCodePoints.countCodePoints(node.text)
                    if (chars > SproutConstants.MAX_TEXT_NODE_CHARS) errors.add("text_node_too_long")
                    totalText += chars
                    if (totalText > SproutConstants.MAX_FRAME_TEXT_CHARS) errors.add("frame_text_too_long")
                }
                is VNode.Element -> {
                    val lowerTag = node.tag.lowercase()
                    if (lowerTag in BLOCKED_TAGS) {
                        errors.add("blocked_tag:$lowerTag")
                        return
                    }
                    node.props?.forEach { (k, v) ->
                        val lk = k.lowercase()
                        if (lk in FORBIDDEN_PROPS || lk.startsWith("on")) {
                            errors.add("forbidden_prop:$k")
                        }
                        if ((lk == "href" || lk == "src" || lk == "action") && v is String && !isSafeUrl(lk, v)) {
                            errors.add("unsafe_url:$k")
                        }
                        if ((lk == "fill" || lk == "stroke") && v is String && !isSafeSvgPaintValue(v)) {
                            errors.add("unsafe_svg_paint:$k")
                        }
                        if ((lk == "d" || lk == "points") && v is String) {
                            if (v.length > SproutConstants.MAX_SVG_PATH_D_CHARS) errors.add("svg_path_too_long")
                            totalSvgGeometry += v.length
                            if (totalSvgGeometry > SproutConstants.MAX_SVG_TOTAL_GEOMETRY_CHARS) {
                                errors.add("svg_geometry_budget_exceeded")
                            }
                        }
                    }
                    node.children?.forEach { visit(it, depth + 1) }
                    node.slots?.values?.forEach { slotList -> slotList.forEach { visit(it, depth + 1) } }
                }
            }
        }

        for (r in roots) visit(r, 1)
        return VNodeValidationResult(
            ok = errors.isEmpty(),
            errors = errors,
            nodeCount = count,
            totalTextChars = totalText,
        )
    }
}
