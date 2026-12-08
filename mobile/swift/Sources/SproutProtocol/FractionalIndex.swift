import Foundation

/// Deterministic base-62 ASCII-ordered Fractional Indexing.
/// Exact parity with `packages/protocol/src/fractionalIndex.ts` and `fractional-index.vectors.json`.
public enum FractionalIndex {
    private static let digits = Array("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz".utf8)
    private static let base = 62
    private static let smallestInteger = "A" + String(repeating: "0", count: 26)
    private static let integerZero = "a0"

    private static func digitIndex(_ byte: UInt8) -> Int? {
        switch byte {
        case 48...57: return Int(byte - 48)
        case 65...90: return Int(byte - 65) + 10
        case 97...122: return Int(byte - 97) + 36
        default: return nil
        }
    }

    private static func getIntegerLength(_ head: UInt8) -> Int? {
        if head >= 97 && head <= 122 { return Int(head - 97) + 2 }
        if head >= 65 && head <= 90 { return Int(90 - head) + 2 }
        return nil
    }

    public static func validateOrderKey(_ key: String) -> Bool {
        let bytes = Array(key.utf8)
        guard bytes.count >= 2, bytes.count <= 512, key != smallestInteger else { return false }
        guard let intLen = getIntegerLength(bytes[0]), bytes.count >= intLen else { return false }
        for i in 1..<bytes.count {
            if digitIndex(bytes[i]) == nil { return false }
        }
        if bytes.count > intLen && bytes.last == 48 { return false }
        return true
    }

    private static func incrementInteger(_ x: String) -> String? {
        let bytes = Array(x.utf8)
        let head = bytes[0]
        var digs = Array(bytes[1...])
        var carry = true
        var i = digs.count - 1
        while carry && i >= 0 {
            let d = (digitIndex(digs[i]) ?? 0) + 1
            if d == base {
                digs[i] = 48
            } else {
                digs[i] = digits[d]
                carry = false
            }
            i -= 1
        }
        if !carry { return String(decoding: [head] + digs, as: UTF8.self) }
        if head == 90 { return integerZero }
        if head == 122 { return nil }
        let nextHead = head + 1
        if nextHead > 97 { digs.append(48) } else { digs.removeLast() }
        return String(decoding: [nextHead] + digs, as: UTF8.self)
    }

    private static func decrementInteger(_ x: String) -> String? {
        let bytes = Array(x.utf8)
        let head = bytes[0]
        var digs = Array(bytes[1...])
        var borrow = true
        var i = digs.count - 1
        while borrow && i >= 0 {
            let d = (digitIndex(digs[i]) ?? 0) - 1
            if d == -1 {
                digs[i] = digits[base - 1]
            } else {
                digs[i] = digits[d]
                borrow = false
            }
            i -= 1
        }
        if !borrow { return String(decoding: [head] + digs, as: UTF8.self) }
        if head == 97 { return "Zz" }
        if head == 65 { return nil }
        let prevHead = head - 1
        if prevHead < 90 { digs.append(digits[base - 1]) } else { digs.removeLast() }
        return String(decoding: [prevHead] + digs, as: UTF8.self)
    }

    private static func midpoint(_ aInit: String, _ bInit: String?) -> String {
        var a = Array(aInit.utf8)
        var b = bInit.map { Array($0.utf8) }
        var prefix: [UInt8] = []
        while true {
            if let bv = b {
                var n = 0
                while n < bv.count && (n < a.count ? a[n] : 48) == bv[n] {
                    n += 1
                }
                if n > 0 {
                    prefix.append(contentsOf: bv[0..<n])
                    a = n < a.count ? Array(a[n...]) : []
                    b = Array(bv[n...])
                    continue
                }
            }
            let digitA = a.isEmpty ? 0 : (digitIndex(a[0]) ?? 0)
            let digitB = (b != nil && !b!.isEmpty) ? (digitIndex(b![0]) ?? base) : base
            if digitB - digitA > 1 {
                prefix.append(digits[(digitA + digitB) / 2])
                return String(decoding: prefix, as: UTF8.self)
            }
            if let bv = b, bv.count > 1 {
                prefix.append(bv[0])
                return String(decoding: prefix, as: UTF8.self)
            }
            prefix.append(digits[digitA])
            a = a.count > 1 ? Array(a[1...]) : []
            b = nil
        }
    }

    public static func generateOrderKey(before: String?, after: String?) throws -> String {
        if let before, !validateOrderKey(before) { throw StrictJsonError.unexpectedByte(0) }
        if let after, !validateOrderKey(after) { throw StrictJsonError.unexpectedByte(0) }
        if let before, let after, before >= after { throw StrictJsonError.unexpectedByte(0) }

        guard let before else {
            guard let after else { return integerZero }
            let intLen = getIntegerLength(Array(after.utf8)[0])!
            let ib = String(after.prefix(intLen))
            let fb = String(after.dropFirst(intLen))
            if ib == smallestInteger { return ib + midpoint("", fb) }
            if ib < after { return ib }
            if let dec = decrementInteger(ib), dec != smallestInteger { return dec }
            return smallestInteger + midpoint("", nil)
        }
        guard let after else {
            let intLen = getIntegerLength(Array(before.utf8)[0])!
            let ia = String(before.prefix(intLen))
            let fa = String(before.dropFirst(intLen))
            return incrementInteger(ia) ?? (ia + midpoint(fa, nil))
        }
        let intLenA = getIntegerLength(Array(before.utf8)[0])!
        let ia = String(before.prefix(intLenA))
        let fa = String(before.dropFirst(intLenA))
        let intLenB = getIntegerLength(Array(after.utf8)[0])!
        let ib = String(after.prefix(intLenB))
        let fb = String(after.dropFirst(intLenB))
        if ia == ib { return ia + midpoint(fa, fb) }
        if let inc = incrementInteger(ia), inc < after { return inc }
        return ia + midpoint(fa, nil)
    }
}
