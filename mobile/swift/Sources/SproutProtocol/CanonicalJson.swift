import Foundation

/// Canonical Sprout V2 JSON serializer using native Unicode scalar ordering
/// (`unicodeScalars.lexicographicallyPrecedes`, guaranteeing `"\u{E000}" < "🚀"`)
/// and the exact single-line escape table from `packages/protocol/vectors/README.md` §3.
public enum CanonicalJson {
    public static func compareCodePoints(_ a: String, _ b: String) -> ComparisonResult {
        var ia = a.unicodeScalars.makeIterator()
        var ib = b.unicodeScalars.makeIterator()
        while true {
            switch (ia.next(), ib.next()) {
            case let (sa?, sb?):
                if sa.value < sb.value { return .orderedAscending }
                if sa.value > sb.value { return .orderedDescending }
            case (nil, _?):
                return .orderedAscending
            case (_?, nil):
                return .orderedDescending
            case (nil, nil):
                return .orderedSame
            }
        }
    }

    public static func escapeString(_ s: String) -> String {
        var out = "\""
        out.reserveCapacity(s.count + 8)
        for scalar in s.unicodeScalars {
            let v = scalar.value
            switch v {
            case 0x22: out.append("\\\"")
            case 0x5C: out.append("\\\\")
            case 0x08: out.append("\\b")
            case 0x09: out.append("\\t")
            case 0x0A: out.append("\\n")
            case 0x0C: out.append("\\f")
            case 0x0D: out.append("\\r")
            default:
                let mustEscape =
                    v < 0x20 ||
                    (v >= 0x7F && v <= 0x9F) ||
                    v == 0x2028 ||
                    v == 0x2029 ||
                    v == 0x061C ||
                    (v >= 0x200E && v <= 0x200F) ||
                    (v >= 0x202A && v <= 0x202E) ||
                    (v >= 0x2066 && v <= 0x2069)
                if mustEscape {
                    let hex = String(v, radix: 16, uppercase: false)
                    let padded = String(repeating: "0", count: max(0, 4 - hex.count)) + hex
                    out.append("\\u\(padded)")
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        out.append("\"")
        return out
    }

    public static func stringify(_ value: SproutJsonValue) -> String {
        switch value {
        case .null:
            return "null"
        case let .bool(b):
            return b ? "true" : "false"
        case let .int(n):
            return String(n == 0 ? 0 : n)
        case let .string(s):
            return escapeString(s)
        case let .array(items):
            return "[" + items.map { stringify($0) }.joined(separator: ",") + "]"
        case let .object(dict):
            let keys = dict.keys.sorted { a, b in
                a.unicodeScalars.lexicographicallyPrecedes(b.unicodeScalars)
            }
            let pairs = keys.map { k in
                "\(escapeString(k)):\(stringify(dict[k]!))"
            }
            return "{" + pairs.joined(separator: ",") + "}"
        }
    }

    public static func utf8ByteLength(_ value: SproutJsonValue) -> Int {
        stringify(value).utf8.count
    }
}
