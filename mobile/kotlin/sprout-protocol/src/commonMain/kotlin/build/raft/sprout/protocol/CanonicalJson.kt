package build.raft.sprout.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Strict Sprout V2 Canonical JSON AST & Serializer.
 *
 * Enforces:
 * - Explicit distinction between Bool, Safe Integer (`±(2^53 - 1)`), String, Array, Object, Null.
 * - Rejects floats (`0.3`, `1.5`), `NaN`/`Infinity`, out-of-range integers, and lone surrogates.
 * - Normalizes `-0` -> `0`.
 * - Sorts object keys by Unicode code-point order (`UnicodeCodePoints.CODE_POINT_COMPARATOR`).
 * - Single-line canonical string escaping (`UnicodeCodePoints.escapeCanonicalJsonString`).
 */
sealed class SproutValue {
    data object Null : SproutValue()
    data class Bool(val value: Boolean) : SproutValue()
    data class IntValue(val value: Long) : SproutValue()
    data class Str(val value: String) : SproutValue()
    data class Arr(val items: List<SproutValue>) : SproutValue()
    data class Obj(val entries: Map<String, SproutValue>) : SproutValue()
}

object CanonicalJson {
    private val jsonParser = Json { isLenient = false; ignoreUnknownKeys = false }
    private val INT_TOKEN_REGEX = Regex("^-?(0|[1-9][0-9]*)$")

    fun parseStrict(raw: String): SproutValue {
        if (UnicodeCodePoints.hasLoneSurrogate(raw)) {
            throw IllegalArgumentException("Lone UTF-16 surrogate rejected")
        }
        val el = jsonParser.parseToJsonElement(raw)
        return fromJsonElement(el)
    }

    fun fromJsonElement(el: JsonElement): SproutValue = when (el) {
        is JsonNull -> SproutValue.Null
        is JsonPrimitive -> {
            if (el.isString) {
                val s = el.content
                if (UnicodeCodePoints.hasLoneSurrogate(s)) {
                    throw IllegalArgumentException("Lone UTF-16 surrogate in string")
                }
                SproutValue.Str(s)
            } else {
                val raw = el.content
                when (raw) {
                    "true" -> SproutValue.Bool(true)
                    "false" -> SproutValue.Bool(false)
                    "null" -> SproutValue.Null
                    else -> {
                        if (!INT_TOKEN_REGEX.matches(raw)) {
                            throw IllegalArgumentException("Non-integer numeric token rejected: $raw")
                        }
                        val parsed = if (raw == "-0") 0L else raw.toLongOrNull()
                            ?: throw IllegalArgumentException("Integer out of range: $raw")
                        if (parsed < SproutConstants.MIN_SAFE_INT || parsed > SproutConstants.MAX_SAFE_INT) {
                            throw IllegalArgumentException("Unsafe IEEE-754 integer rejected: $parsed")
                        }
                        SproutValue.IntValue(parsed)
                    }
                }
            }
        }
        is JsonArray -> SproutValue.Arr(el.map { fromJsonElement(it) })
        is JsonObject -> {
            val map = LinkedHashMap<String, SproutValue>(el.size)
            for ((k, v) in el) {
                if (UnicodeCodePoints.hasLoneSurrogate(k)) {
                    throw IllegalArgumentException("Lone surrogate in object key")
                }
                map[k] = fromJsonElement(v)
            }
            SproutValue.Obj(map)
        }
    }

    fun stringify(value: SproutValue): String {
        val sb = StringBuilder()
        writeTo(value, sb)
        return sb.toString()
    }

    fun utf8ByteLength(value: SproutValue): Int = stringify(value).encodeToByteArray().size

    private fun writeTo(value: SproutValue, sb: StringBuilder) {
        when (value) {
            SproutValue.Null -> sb.append("null")
            is SproutValue.Bool -> sb.append(if (value.value) "true" else "false")
            is SproutValue.IntValue -> sb.append(if (value.value == 0L) 0L else value.value)
            is SproutValue.Str -> sb.append(UnicodeCodePoints.escapeCanonicalJsonString(value.value))
            is SproutValue.Arr -> {
                sb.append('[')
                for (i in value.items.indices) {
                    if (i > 0) sb.append(',')
                    writeTo(value.items[i], sb)
                }
                sb.append(']')
            }
            is SproutValue.Obj -> {
                sb.append('{')
                val sortedKeys = value.entries.keys.sortedWith(UnicodeCodePoints.CODE_POINT_COMPARATOR)
                for (i in sortedKeys.indices) {
                    if (i > 0) sb.append(',')
                    val k = sortedKeys[i]
                    sb.append(UnicodeCodePoints.escapeCanonicalJsonString(k))
                    sb.append(':')
                    writeTo(value.entries.getValue(k), sb)
                }
                sb.append('}')
            }
        }
    }
}
