package build.raft.sprout.playground

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PlaygroundModelsTest {
    @Test
    fun parseMessageSegmentsMatchesServerSurfaceIndexing() {
        val raw = """
            Intro text before card.

            ```sprout
            export default function Card() { return <div>Hi</div>; }
            ```

            Middle text with a nested markdown example:
            ````md
            ```sprout
            not a card
            ```
            ````

            ```tsx sprout
            export default function Card2() { return <span>2</span>; }
            ```
        """.trimIndent()

        val segs = parseMessageSegments(raw)
        assertEquals(4, segs.size)
        assertTrue(segs[0] is MessageSegment.MarkdownText)
        val c1 = segs[1] as MessageSegment.SproutCard
        assertEquals(1, c1.index)
        assertTrue(c1.closed)
        assertTrue(c1.source.contains("Card()"))

        val mid = segs[2] as MessageSegment.MarkdownText
        assertTrue(mid.text.contains("not a card"))

        val c2 = segs[3] as MessageSegment.SproutCard
        assertEquals(3, c2.index)
        assertTrue(c2.closed)
        assertTrue(c2.source.contains("Card2()"))
    }

    @Test
    fun allowedCdnOriginGuardBlocksArbitraryUrls() {
        assertTrue(PlaygroundServerClient.isAllowedCdnUrl("https://esm.sh/dayjs@1.11.13?bundle"))
        assertTrue(PlaygroundServerClient.isAllowedCdnUrl("https://cdn.jsdelivr.net/npm/d3-scale@4/+esm"))
        assertFalse(PlaygroundServerClient.isAllowedCdnUrl("https://evil.example/payload.js"))
        assertFalse(PlaygroundServerClient.isAllowedCdnUrl("http://esm.sh/dayjs"))
        assertFalse(PlaygroundServerClient.isAllowedCdnUrl("https://esm.sh:8443/dayjs"))
        assertFalse(PlaygroundServerClient.isAllowedCdnUrl("https://user:pass@esm.sh/dayjs"))
        assertFalse(PlaygroundServerClient.isAllowedCdnUrl("https://esm.sh/"))
        assertFalse(PlaygroundServerClient.isAllowedCdnUrl("https://esm.sh/dayjs\r\nX-Inject: 1"))
        assertFalse(PlaygroundServerClient.isAllowedCdnUrl("file:///etc/passwd"))
        assertFalse(PlaygroundServerClient.isAllowedCdnUrl("javascript:alert(1)"))

        assertEquals(
            "https://esm.sh/v135/dayjs@1.11.13/es2022/dayjs.mjs",
            PlaygroundServerClient.resolveRedirectUrl(
                "https://esm.sh/dayjs@1.11.13",
                "/v135/dayjs@1.11.13/es2022/dayjs.mjs",
            ),
        )
        assertFalse(
            PlaygroundServerClient.isAllowedCdnUrl(
                PlaygroundServerClient.resolveRedirectUrl(
                    "https://esm.sh/dayjs",
                    "http://127.0.0.1:4186/api/state",
                ).orEmpty(),
            ),
        )
        assertTrue(PlaygroundServerClient.isAllowedJsContentType("application/javascript; charset=utf-8"))
        assertTrue(PlaygroundServerClient.isAllowedJsContentType("text/javascript"))
        assertFalse(PlaygroundServerClient.isAllowedJsContentType("text/html; charset=utf-8"))
    }
}
