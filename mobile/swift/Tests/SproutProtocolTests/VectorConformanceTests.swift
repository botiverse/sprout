import SproutProtocol
import XCTest

final class VectorConformanceTests: XCTestCase {
    func testStrictJsonRejectsLoneSurrogatesFloatsAndUnsafeIntegers() throws {
        // Trap #2: Foundation JSONDecoder silently corrupts \uD800 to U+FFFD; StrictJsonParser MUST throw!
        XCTAssertThrowsError(try StrictJsonParser.parse("\"\\uD800\"")) { err in
            XCTAssertEqual(err as? StrictJsonError, .loneSurrogateEscape)
        }
        XCTAssertThrowsError(try StrictJsonParser.parse("\"\\uDC00\"")) { err in
            XCTAssertEqual(err as? StrictJsonError, .loneSurrogateEscape)
        }
        // Valid surrogate pair (🚀 = \uD83D\uDE80) parses cleanly!
        XCTAssertEqual(try StrictJsonParser.parse("\"\\uD83D\\uDE80\""), .string("🚀"))

        // Trap #3: Explicit Bool vs Int separation, -0 -> 0, floats & unsafe ints rejected
        XCTAssertEqual(try StrictJsonParser.parse("true"), .bool(true))
        XCTAssertNotEqual(try StrictJsonParser.parse("true"), .int(1))
        XCTAssertEqual(try StrictJsonParser.parse("-0"), .int(0))
        XCTAssertThrowsError(try StrictJsonParser.parse("1.5"))
        XCTAssertThrowsError(try StrictJsonParser.parse("9007199254740992"))
    }

    func testCanonicalJsonUnicodeScalarOrderAndEscapeTable() {
        // Trap #1: "\u{E000}" < "🚀" in Unicode scalar order (cj-02)
        let obj: SproutJsonValue = .object([
            "🚀": .int(1),
            "\u{E000}": .int(2),
        ])
        XCTAssertEqual(CanonicalJson.stringify(obj), "{\"\u{E000}\":2,\"🚀\":1}")

        // Escape table check: C0, C1 (U+0085), U+2028, Bidi U+202E escaped; CJK/emoji verbatim
        let escaped = CanonicalJson.escapeString("a\u{0000}b\u{0085}c\u{2028}d\u{202E}e🚀中")
        XCTAssertEqual(escaped, "\"a\\u0000b\\u0085c\\u2028d\\u202ee🚀中\"")
    }

    func testFractionalIndexAndStickyPromotionLatch() throws {
        let k0 = try FractionalIndex.generateOrderKey(before: nil, after: nil)
        let k1 = try FractionalIndex.generateOrderKey(before: k0, after: nil)
        let mid = try FractionalIndex.generateOrderKey(before: k0, after: k1)
        XCTAssertEqual(k0, "a0")
        XCTAssertEqual(k1, "a1")
        XCTAssertTrue(FractionalIndex.validateOrderKey(mid))
        XCTAssertTrue(k0 < mid && mid < k1)

        let latch = TierPromotionLatch()
        let supported: Set<String> = ["Stack", "Button", "Text"]
        let pure: [VNode] = [.element(VElement(tag: "Stack", children: [.element(VElement(tag: "Button", children: [.text("Go")]))]))]
        XCTAssertEqual(latch.resolve(messageId: "m1", sourceHash: "h1", roots: pure, nativeSupportedTags: supported), .nativeCatalog)

        let withSvg: [VNode] = [.element(VElement(tag: "svg"))]
        XCTAssertEqual(latch.resolve(messageId: "m1", sourceHash: "h1", roots: withSvg, nativeSupportedTags: supported), .restrictedWebView)
        // Sticky monotonic promotion latch holds Tier B for (m1, h1)
        XCTAssertEqual(latch.resolve(messageId: "m1", sourceHash: "h1", roots: pure, nativeSupportedTags: supported), .restrictedWebView)
    }

    func testReducerStageLockAndIssue30Headroom() {
        let schemas: [String: SharedStateSchema] = [
            "stage": SharedStateSchema(
                name: "stage",
                kind: "stage",
                stages: ["open", "closed"],
                lockedInStages: ["closed": ["votes"]]
            ),
            "votes": SharedStateSchema(name: "votes", kind: "counter", minValue: 0, maxValue: 100),
        ]
        let snap0 = SharedSnapshot(seq: 0, values: ["stage": .string("open")])
        let r1 = SharedStateReducer.applyOp(
            schemas: schemas,
            snapshot: snap0,
            op: WireOp(messageId: "m1", state: "votes", opType: "inc", value: .int(1), opId: "o1"),
            actor: OpActor(actorId: "u1")
        )
        guard case let .accepted(snap1) = r1 else { return XCTFail("expected accepted") }
        let r2 = SharedStateReducer.applyOp(
            schemas: schemas,
            snapshot: snap1,
            op: WireOp(messageId: "m1", state: "stage", opType: "advance", value: .string("closed"), opId: "o2"),
            actor: OpActor(actorId: "u1")
        )
        guard case let .accepted(snap2) = r2 else { return XCTFail("expected accepted") }
        let r3 = SharedStateReducer.applyOp(
            schemas: schemas,
            snapshot: snap2,
            op: WireOp(messageId: "m1", state: "votes", opType: "inc", value: .int(1), opId: "o3"),
            actor: OpActor(actorId: "u1")
        )
        guard case let .rejected(code, _, _) = r3 else { return XCTFail("expected rejected") }
        XCTAssertEqual(code, "stage_locked")
    }
}
