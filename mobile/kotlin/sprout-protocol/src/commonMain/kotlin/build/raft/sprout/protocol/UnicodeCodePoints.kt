package build.raft.sprout.protocol

/**
 * Platform-independent Unicode scalar/code-point utilities for Kotlin Multiplatform (`commonMain`).
 *
 * Solves Cross-Language Trap #1:
 * Kotlin/JVM `String.compareTo` sorts by UTF-16 code units, putting `"🚀"` (0xD83D 0xDE80) BEFORE
 * `"\uE000"` (0xE000) and failing vector `cj-02`. `compareCodePoints` decodes UTF-16 surrogate
 * pairs to exact Unicode scalar values matching TS `compareCodePoints` and Swift `unicodeScalars`.
 */
object UnicodeCodePoints {
    private const val HIGH_SURROGATE_MIN = 0xD800
    private const val HIGH_SURROGATE_MAX = 0xDBFF
    private const val LOW_SURROGATE_MIN = 0xDC00
    private const val LOW_SURROGATE_MAX = 0xDFFF

    fun codePointAt(s: String, index: Int): Int {
        val c1 = s[index].code
        if (c1 in HIGH_SURROGATE_MIN..HIGH_SURROGATE_MAX && index + 1 < s.length) {
            val c2 = s[index + 1].code
            if (c2 in LOW_SURROGATE_MIN..LOW_SURROGATE_MAX) {
                return 0x10000 + ((c1 - HIGH_SURROGATE_MIN) shl 10) + (c2 - LOW_SURROGATE_MIN)
            }
        }
        return c1
    }

    fun charCount(cp: Int): Int = if (cp > 0xFFFF) 2 else 1

    /** Exact Unicode code-point lexicographical comparison (`"\uE000" < "🚀"`). */
    fun compareCodePoints(a: String, b: String): Int {
        var i = 0
        var j = 0
        while (i < a.length && j < b.length) {
            val cpA = codePointAt(a, i)
            val cpB = codePointAt(b, j)
            if (cpA != cpB) return cpA.compareTo(cpB)
            i += charCount(cpA)
            j += charCount(cpB)
        }
        return (a.length - i).compareTo(b.length - j)
    }

    val CODE_POINT_COMPARATOR: Comparator<String> = Comparator { a, b -> compareCodePoints(a, b) }

    /** Counts Unicode code points (each surrogate pair counts as 1). */
    fun countCodePoints(s: String): Int {
        var i = 0
        var count = 0
        while (i < s.length) {
            val cp = codePointAt(s, i)
            i += charCount(cp)
            count += 1
        }
        return count
    }

    /** Returns true if `s` contains any unpaired UTF-16 surrogate (`U+D800..U+DFFF`). */
    fun hasLoneSurrogate(s: String): Boolean {
        var i = 0
        while (i < s.length) {
            val c = s[i].code
            if (c in HIGH_SURROGATE_MIN..HIGH_SURROGATE_MAX) {
                if (i + 1 >= s.length) return true
                val next = s[i + 1].code
                if (next !in LOW_SURROGATE_MIN..LOW_SURROGATE_MAX) return true
                i += 2
            } else if (c in LOW_SURROGATE_MIN..LOW_SURROGATE_MAX) {
                return true
            } else {
                i += 1
            }
        }
        return false
    }

    /**
     * Exact canonical single-line JSON string escaping per `packages/protocol/vectors/README.md` §3:
     * Escapes `"`, `\`, `\b\t\n\f\r`, other C0 (`\u00xx`), DEL & C1 (`U+007F..U+009F`),
     * `U+2028`/`U+2029`, and all Bidi controls (`U+061C`, `U+200E..U+200F`, `U+202A..U+202E`,
     * `U+2066..U+2069`) in lowercase hex while keeping valid CJK & emoji verbatim UTF-8.
     */
    fun escapeCanonicalJsonString(s: String): String {
        val sb = StringBuilder(s.length + 8)
        sb.append('"')
        var i = 0
        while (i < s.length) {
            val cp = codePointAt(s, i)
            val step = charCount(cp)
            when (cp) {
                0x22 -> sb.append("\\\"")
                0x5C -> sb.append("\\\\")
                0x08 -> sb.append("\\b")
                0x09 -> sb.append("\\t")
                0x0A -> sb.append("\\n")
                0x0C -> sb.append("\\f")
                0x0D -> sb.append("\\r")
                else -> {
                    val mustEscape =
                        cp < 0x20 ||
                            cp in 0x7F..0x9F ||
                            cp == 0x2028 ||
                            cp == 0x2029 ||
                            cp == 0x061C ||
                            cp in 0x200E..0x200F ||
                            cp in 0x202A..0x202E ||
                            cp in 0x2066..0x2069
                    if (mustEscape) {
                        sb.append("\\u")
                        sb.append(cp.toString(16).padStart(4, '0'))
                    } else {
                        sb.append(s, i, i + step)
                    }
                }
            }
            i += step
        }
        sb.append('"')
        return sb.toString()
    }
}
