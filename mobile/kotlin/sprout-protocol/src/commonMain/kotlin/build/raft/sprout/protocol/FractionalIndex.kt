package build.raft.sprout.protocol

/**
 * Deterministic base-62 ASCII-ordered Fractional Indexing.
 * Exact parity with `packages/protocol/src/fractionalIndex.ts` and `fractional-index.vectors.json`.
 */
object FractionalIndex {
    private const val DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
    private const val BASE = 62
    private val SMALLEST_INTEGER = "A" + "0".repeat(26)
    private const val INTEGER_ZERO = "a0"

    private fun getIntegerLength(head: Char): Int {
        val code = head.code
        if (code in 97..122) return code - 97 + 2
        if (code in 65..90) return 90 - code + 2
        throw IllegalArgumentException("Invalid order key head: $head")
    }

    private fun getIntegerPart(key: String): String {
        val len = getIntegerLength(key[0])
        if (len > key.length) throw IllegalArgumentException("Truncated order key: $key")
        return key.substring(0, len)
    }

    fun validateOrderKey(key: String): Boolean {
        if (key.length < 2 || key.length > 512) return false
        if (key == SMALLEST_INTEGER) return false
        val headCode = key[0].code
        if (headCode !in 65..90 && headCode !in 97..122) return false
        val intLen = getIntegerLength(key[0])
        if (key.length < intLen) return false
        for (i in 1 until key.length) {
            if (DIGITS.indexOf(key[i]) == -1) return false
        }
        if (key.length > intLen && key.endsWith('0')) return false
        return true
    }

    private fun incrementInteger(x: String): String? {
        val head = x[0]
        val digs = x.substring(1).toCharArray().toMutableList()
        var carry = true
        var i = digs.size - 1
        while (carry && i >= 0) {
            val d = DIGITS.indexOf(digs[i]) + 1
            if (d == BASE) {
                digs[i] = '0'
            } else {
                digs[i] = DIGITS[d]
                carry = false
            }
            i -= 1
        }
        if (!carry) return head + digs.joinToString("")
        if (head == 'Z') return INTEGER_ZERO
        if (head == 'z') return null
        val nextHead = (head.code + 1).toChar()
        if (nextHead > 'a') digs.add('0') else digs.removeAt(digs.lastIndex)
        return nextHead + digs.joinToString("")
    }

    private fun decrementInteger(x: String): String? {
        val head = x[0]
        val digs = x.substring(1).toCharArray().toMutableList()
        var borrow = true
        var i = digs.size - 1
        while (borrow && i >= 0) {
            val d = DIGITS.indexOf(digs[i]) - 1
            if (d == -1) {
                digs[i] = DIGITS[BASE - 1]
            } else {
                digs[i] = DIGITS[d]
                borrow = false
            }
            i -= 1
        }
        if (!borrow) return head + digs.joinToString("")
        if (head == 'a') return "Zz"
        if (head == 'A') return null
        val prevHead = (head.code - 1).toChar()
        if (prevHead < 'Z') digs.add(DIGITS[BASE - 1]) else digs.removeAt(digs.lastIndex)
        return prevHead + digs.joinToString("")
    }

    private fun midpoint(aInit: String, bInit: String?): String {
        var a = aInit
        var b = bInit
        val prefix = StringBuilder()
        while (true) {
            if (b != null && a >= b) {
                throw IllegalArgumentException("Invalid midpoint bounds: $a >= $b")
            }
            if (b != null) {
                var n = 0
                while (n < b.length && (if (n < a.length) a[n] else '0') == b[n]) {
                    n += 1
                }
                if (n > 0) {
                    prefix.append(b.substring(0, n))
                    a = if (n < a.length) a.substring(n) else ""
                    b = b.substring(n)
                    continue
                }
            }
            val digitA = if (a.isNotEmpty()) DIGITS.indexOf(a[0]) else 0
            val digitB = if (b != null && b.isNotEmpty()) DIGITS.indexOf(b[0]) else BASE
            if (digitB - digitA > 1) {
                val mid = (digitA + digitB) / 2
                return prefix.append(DIGITS[mid]).toString()
            }
            if (b != null && b.length > 1) {
                return prefix.append(b[0]).toString()
            }
            prefix.append(DIGITS[digitA])
            a = if (a.length > 1) a.substring(1) else ""
            b = null
        }
    }

    fun generateOrderKey(before: String?, after: String?): String {
        if (before != null && !validateOrderKey(before)) {
            throw IllegalArgumentException("Invalid before order key: $before")
        }
        if (after != null && !validateOrderKey(after)) {
            throw IllegalArgumentException("Invalid after order key: $after")
        }
        if (before != null && after != null && before >= after) {
            throw IllegalArgumentException("Order key bounds must satisfy before < after")
        }
        if (before == null) {
            if (after == null) return INTEGER_ZERO
            val ib = getIntegerPart(after)
            val fb = after.substring(ib.length)
            if (ib == SMALLEST_INTEGER) return ib + midpoint("", fb)
            if (ib < after) return ib
            val dec = decrementInteger(ib)
            if (dec == null || dec == SMALLEST_INTEGER) return SMALLEST_INTEGER + midpoint("", null)
            return dec
        }
        if (after == null) {
            val ia = getIntegerPart(before)
            val fa = before.substring(ia.length)
            return incrementInteger(ia) ?: (ia + midpoint(fa, null))
        }
        val ia = getIntegerPart(before)
        val fa = before.substring(ia.length)
        val ib = getIntegerPart(after)
        val fb = after.substring(ib.length)
        if (ia == ib) return ia + midpoint(fa, fb)
        val inc = incrementInteger(ia)
        if (inc != null && inc < after) return inc
        return ia + midpoint(fa, null)
    }

    fun generateSequentialOrderKeys(count: Int): List<String> {
        val out = ArrayList<String>(count)
        var prev: String? = null
        repeat(count) {
            val next = generateOrderKey(prev, null)
            out.add(next)
            prev = next
        }
        return out
    }

    fun compareOrderKeys(a: String, b: String): Int = a.compareTo(b)
}
