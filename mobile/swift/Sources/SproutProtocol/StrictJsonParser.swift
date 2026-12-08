import Foundation

/// Strict Sprout V2 JSON AST explicitly separating Bool from Int64 (eliminating Foundation `NSNumber` ambiguity).
public enum SproutJsonValue: Equatable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case string(String)
    case array([SproutJsonValue])
    case object([String: SproutJsonValue])
}

public enum StrictJsonError: Error, Equatable, Sendable {
    case unexpectedEOF
    case unexpectedByte(UInt8)
    case loneSurrogateEscape
    case invalidEscape
    case unescapedControlChar
    case floatRejected(String)
    case unsafeInteger(String)
    case maxDepthExceeded
    case trailingGarbage
}

/// Custom RFC 8259 Strict UTF-8 JSON Parser for Swift.
///
/// Solves Cross-Language Traps #2 & #3:
/// - Foundation's `JSONSerialization` / `JSONDecoder` silently replaces unpaired `\uD800..\uDFFF`
///   with `U+FFFD` before validators can reject them, AND conflates JSON `true`/`1` via `NSNumber`.
/// - This recursive-descent parser inspects raw UTF-8 bytes, rejects unpaired surrogates,
///   rejects non-integer numbers (`0.3`, `1.5`, `1e5`), enforces `±(2^53 - 1)`, and normalizes `-0 -> 0`.
public struct StrictJsonParser {
    private let bytes: [UInt8]
    private var idx: Int = 0
    private let maxDepth: Int

    public static func parse(_ text: String, maxDepth: Int = 64) throws -> SproutJsonValue {
        var parser = StrictJsonParser(bytes: Array(text.utf8), maxDepth: maxDepth)
        parser.skipWhitespace()
        let val = try parser.parseValue(depth: 0)
        parser.skipWhitespace()
        if parser.idx < parser.bytes.count {
            throw StrictJsonError.trailingGarbage
        }
        return val
    }

    private mutating func skipWhitespace() {
        while idx < bytes.count {
            let b = bytes[idx]
            if b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D {
                idx += 1
            } else {
                break
            }
        }
    }

    private mutating func parseValue(depth: Int) throws -> SproutJsonValue {
        if depth > maxDepth { throw StrictJsonError.maxDepthExceeded }
        guard idx < bytes.count else { throw StrictJsonError.unexpectedEOF }
        switch bytes[idx] {
        case 0x6E: // 'n'
            try expectLiteral([0x6E, 0x75, 0x6C, 0x6C])
            return .null
        case 0x74: // 't'
            try expectLiteral([0x74, 0x72, 0x75, 0x65])
            return .bool(true)
        case 0x66: // 'f'
            try expectLiteral([0x66, 0x61, 0x6C, 0x73, 0x65])
            return .bool(false)
        case 0x22: // '"'
            return .string(try parseString())
        case 0x5B: // '['
            return .array(try parseArray(depth: depth + 1))
        case 0x7B: // '{'
            return .object(try parseObject(depth: depth + 1))
        case 0x2D, 0x30...0x39:
            return try parseStrictInteger()
        default:
            throw StrictJsonError.unexpectedByte(bytes[idx])
        }
    }

    private mutating func expectLiteral(_ lit: [UInt8]) throws {
        guard idx + lit.count <= bytes.count else { throw StrictJsonError.unexpectedEOF }
        for offset in 0..<lit.count {
            if bytes[idx + offset] != lit[offset] {
                throw StrictJsonError.unexpectedByte(bytes[idx + offset])
            }
        }
        idx += lit.count
    }

    private mutating func parseHex4() throws -> UInt32 {
        guard idx + 4 <= bytes.count else { throw StrictJsonError.unexpectedEOF }
        var acc: UInt32 = 0
        for _ in 0..<4 {
            let b = bytes[idx]
            idx += 1
            let digit: UInt32
            switch b {
            case 0x30...0x39: digit = UInt32(b - 0x30)
            case 0x41...0x46: digit = UInt32(b - 0x41 + 10)
            case 0x61...0x66: digit = UInt32(b - 0x61 + 10)
            default: throw StrictJsonError.invalidEscape
            }
            acc = (acc << 4) | digit
        }
        return acc
    }

    private mutating func parseString() throws -> String {
        idx += 1 // consume opening '"'
        var outBytes: [UInt8] = []
        while idx < bytes.count {
            let b = bytes[idx]
            if b == 0x22 {
                idx += 1
                guard let decoded = String(bytes: outBytes, encoding: .utf8) else {
                    throw StrictJsonError.invalidEscape
                }
                return decoded
            }
            if b < 0x20 {
                throw StrictJsonError.unescapedControlChar
            }
            if b == 0x5C {
                idx += 1
                guard idx < bytes.count else { throw StrictJsonError.unexpectedEOF }
                let esc = bytes[idx]
                idx += 1
                switch esc {
                case 0x22: outBytes.append(0x22)
                case 0x5C: outBytes.append(0x5C)
                case 0x2F: outBytes.append(0x2F)
                case 0x62: outBytes.append(0x08)
                case 0x66: outBytes.append(0x0C)
                case 0x6E: outBytes.append(0x0A)
                case 0x72: outBytes.append(0x0D)
                case 0x74: outBytes.append(0x09)
                case 0x75:
                    let u1 = try parseHex4()
                    if u1 >= 0xDC00 && u1 <= 0xDFFF {
                        throw StrictJsonError.loneSurrogateEscape
                    }
                    let scalarValue: UInt32
                    if u1 >= 0xD800 && u1 <= 0xDBFF {
                        // Must be immediately followed by valid low surrogate \uDC00..\uDFFF
                        guard idx + 6 <= bytes.count, bytes[idx] == 0x5C, bytes[idx + 1] == 0x75 else {
                            throw StrictJsonError.loneSurrogateEscape
                        }
                        idx += 2
                        let u2 = try parseHex4()
                        guard u2 >= 0xDC00 && u2 <= 0xDFFF else {
                            throw StrictJsonError.loneSurrogateEscape
                        }
                        scalarValue = 0x10000 + ((u1 - 0xD800) << 10) + (u2 - 0xDC00)
                    } else {
                        scalarValue = u1
                    }
                    guard let scalar = UnicodeScalar(scalarValue) else {
                        throw StrictJsonError.loneSurrogateEscape
                    }
                    outBytes.append(contentsOf: String(scalar).utf8)
                default:
                    throw StrictJsonError.invalidEscape
                }
            } else {
                outBytes.append(b)
                idx += 1
            }
        }
        throw StrictJsonError.unexpectedEOF
    }

    private mutating func parseStrictInteger() throws -> SproutJsonValue {
        let start = idx
        if bytes[idx] == 0x2D { idx += 1 }
        guard idx < bytes.count else { throw StrictJsonError.unexpectedEOF }
        if bytes[idx] == 0x30 {
            idx += 1
        } else if bytes[idx] >= 0x31 && bytes[idx] <= 0x39 {
            while idx < bytes.count && bytes[idx] >= 0x30 && bytes[idx] <= 0x39 {
                idx += 1
            }
        } else {
            throw StrictJsonError.unexpectedByte(bytes[idx])
        }
        // Reject fractional or exponent notation (floats forbidden in Sprout protocol values)
        if idx < bytes.count && (bytes[idx] == 0x2E || bytes[idx] == 0x65 || bytes[idx] == 0x45) {
            while idx < bytes.count {
                let c = bytes[idx]
                if (c >= 0x30 && c <= 0x39) || c == 0x2E || c == 0x65 || c == 0x45 || c == 0x2B || c == 0x2D {
                    idx += 1
                } else {
                    break
                }
            }
            let raw = String(decoding: bytes[start..<idx], as: UTF8.self)
            throw StrictJsonError.floatRejected(raw)
        }
        let token = String(decoding: bytes[start..<idx], as: UTF8.self)
        if token == "-0" { return .int(0) }
        guard let num = Int64(token),
              num >= SproutConstants.minSafeInt,
              num <= SproutConstants.maxSafeInt else {
            throw StrictJsonError.unsafeInteger(token)
        }
        return .int(num)
    }

    private mutating func parseArray(depth: Int) throws -> [SproutJsonValue] {
        idx += 1 // '['
        skipWhitespace()
        if idx < bytes.count && bytes[idx] == 0x5D {
            idx += 1
            return []
        }
        var items: [SproutJsonValue] = []
        while true {
            items.append(try parseValue(depth: depth))
            skipWhitespace()
            guard idx < bytes.count else { throw StrictJsonError.unexpectedEOF }
            if bytes[idx] == 0x5D {
                idx += 1
                return items
            }
            guard bytes[idx] == 0x2C else { throw StrictJsonError.unexpectedByte(bytes[idx]) }
            idx += 1
            skipWhitespace()
        }
    }

    private mutating func parseObject(depth: Int) throws -> [String: SproutJsonValue] {
        idx += 1 // '{'
        skipWhitespace()
        if idx < bytes.count && bytes[idx] == 0x7D {
            idx += 1
            return [:]
        }
        var dict: [String: SproutJsonValue] = [:]
        while true {
            guard idx < bytes.count, bytes[idx] == 0x22 else {
                throw idx < bytes.count ? StrictJsonError.unexpectedByte(bytes[idx]) : StrictJsonError.unexpectedEOF
            }
            let key = try parseString()
            skipWhitespace()
            guard idx < bytes.count, bytes[idx] == 0x3A else {
                throw idx < bytes.count ? StrictJsonError.unexpectedByte(bytes[idx]) : StrictJsonError.unexpectedEOF
            }
            idx += 1
            skipWhitespace()
            dict[key] = try parseValue(depth: depth)
            skipWhitespace()
            guard idx < bytes.count else { throw StrictJsonError.unexpectedEOF }
            if bytes[idx] == 0x7D {
                idx += 1
                return dict
            }
            guard bytes[idx] == 0x2C else { throw StrictJsonError.unexpectedByte(bytes[idx]) }
            idx += 1
            skipWhitespace()
        }
    }
}
