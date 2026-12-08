package build.raft.sprout.protocol

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Cross-platform conformance & determinism test suite for `:sprout-protocol`.
 * Verifies Cross-Language Traps #1-#5 and aligns directly with `packages/protocol/vectors/`.
 */
class VectorConformanceTest {
    @Test
    fun unicodeCodePointSortOrderMatchesCj02() {
        // Trap #1: JVM UTF-16 puts "🚀" (0xD83D) before "\uE000" (0xE000),
        // whereas Unicode scalar order MUST place "\uE000" (U+E000) before "🚀" (U+1F680).
        assertTrue(UnicodeCodePoints.compareCodePoints("\uE000", "🚀") < 0)
        val obj = SproutValue.Obj(
            mapOf(
                "🚀" to SproutValue.IntValue(1),
                "\uE000" to SproutValue.IntValue(2),
            ),
        )
        assertEquals("{\"\uE000\":2,\"🚀\":1}", CanonicalJson.stringify(obj))
    }

    @Test
    fun canonicalJsonEscapesControlAndBidiCharactersAndRejectsUnsafeNumbers() {
        val raw = "a\u0000b\u0085c\u2028d\u202ee🚀中"
        val escaped = UnicodeCodePoints.escapeCanonicalJsonString(raw)
        assertEquals("\"a\\u0000b\\u0085c\\u2028d\\u202ee🚀中\"", escaped)

        // -0 normalizes to 0; floats and unsafe ints fail-closed
        assertEquals("0", CanonicalJson.stringify(CanonicalJson.parseStrict("-0")))
        assertFailsWith<IllegalArgumentException> { CanonicalJson.parseStrict("1.5") }
        assertFailsWith<IllegalArgumentException> { CanonicalJson.parseStrict("9007199254740992") }
        assertTrue(UnicodeCodePoints.hasLoneSurrogate("\uD800"))
        assertFalse(UnicodeCodePoints.hasLoneSurrogate("🚀"))
    }

    @Test
    fun fractionalIndexGeneratesStrictAsciiMidpoints() {
        val k0 = FractionalIndex.generateOrderKey(null, null)
        val k1 = FractionalIndex.generateOrderKey(k0, null)
        val mid = FractionalIndex.generateOrderKey(k0, k1)
        assertEquals("a0", k0)
        assertEquals("a1", k1)
        assertTrue(FractionalIndex.validateOrderKey(mid))
        assertTrue(FractionalIndex.compareOrderKeys(k0, mid) < 0)
        assertTrue(FractionalIndex.compareOrderKeys(mid, k1) < 0)
    }

    @Test
    fun tierClassifierAndStickyPromotionLatchPreventThrashing() {
        val catalogTags = setOf("Stack", "Row", "Button", "Text")
        val latch = TierPromotionLatch()

        val pureCatalog = listOf(
            VNode.Element("Stack", children = listOf(VNode.Element("Button", children = listOf(VNode.Text("OK"))))),
        )
        assertEquals(RenderTier.NATIVE_CATALOG, latch.resolve("m1", "h1", pureCatalog, catalogTags))

        val withSvg = listOf(
            VNode.Element("Stack", children = listOf(VNode.Element("svg", children = emptyList()))),
        )
        assertEquals(RenderTier.RESTRICTED_WEBVIEW, latch.resolve("m1", "h1", withSvg, catalogTags))

        // Monotonic sticky invariant: subsequent pure-catalog frame for same (m1, h1) stays Tier B!
        assertEquals(RenderTier.RESTRICTED_WEBVIEW, latch.resolve("m1", "h1", pureCatalog, catalogTags))

        // New sourceHash starts fresh in Tier A
        assertEquals(RenderTier.NATIVE_CATALOG, latch.resolve("m1", "h2", pureCatalog, catalogTags))
    }

    @Test
    fun reducerHonorsStageLockAndIssue30Headroom() {
        val schemas = mapOf(
            "stage" to SharedStateSchema(
                name = "stage",
                kind = "stage",
                stages = listOf("open", "closed"),
                lockedInStages = mapOf("closed" to setOf("votes")),
            ),
            "votes" to SharedStateSchema(name = "votes", kind = "counter", minValue = 0, maxValue = 100),
        )
        val initial = SharedSnapshot(seq = 0, values = mapOf("stage" to SproutValue.Str("open")))
        val inc = SharedStateReducer.applyOp(
            schemas,
            initial,
            WireOp("m1", "votes", "inc", SproutValue.IntValue(1), opId = "op1"),
            OpActor("u1"),
        )
        assertTrue(inc is ReduceOutcome.Accepted)

        val close = SharedStateReducer.applyOp(
            schemas,
            inc.snapshot,
            WireOp("m1", "stage", "advance", SproutValue.Str("closed"), opId = "op2"),
            OpActor("u1"),
        )
        assertTrue(close is ReduceOutcome.Accepted)

        val afterClose = SharedStateReducer.applyOp(
            schemas,
            close.snapshot,
            WireOp("m1", "votes", "inc", SproutValue.IntValue(1), opId = "op3"),
            OpActor("u1"),
        )
        assertTrue(afterClose is ReduceOutcome.Rejected && afterClose.code == "stage_locked")
    }
}
