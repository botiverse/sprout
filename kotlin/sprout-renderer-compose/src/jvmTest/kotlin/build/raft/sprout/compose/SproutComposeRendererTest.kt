package build.raft.sprout.compose

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.ImageComposeScene
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.runComposeUiTest
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.Density
import androidx.compose.ui.use
import build.raft.sprout.protocol.Catalog
import build.raft.sprout.protocol.ComponentSpec
import build.raft.sprout.protocol.GENUI_TREE_PROTOCOL_V1
import build.raft.sprout.protocol.OpenPolicy
import build.raft.sprout.protocol.PropSchema
import build.raft.sprout.protocol.ProtocolDiagnostic
import build.raft.sprout.protocol.SproutFrameValidator
import build.raft.sprout.protocol.TreeNode
import build.raft.sprout.protocol.ValidateFrameOptions
import build.raft.sprout.protocol.ValidationProfile
import build.raft.sprout.runtime.OutboundEffect
import build.raft.sprout.runtime.SproutEngine
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.jetbrains.skia.Bitmap
import org.jetbrains.skia.EncodedImageFormat
import org.jetbrains.skia.Image
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@OptIn(ExperimentalTestApi::class, ExperimentalComposeUiApi::class)
class SproutComposeRendererTest {
    private val catalog = Catalog(
        catalogId = "compose-test",
        catalogVersion = "1.0.0",
        components = mapOf(
            "Card" to ComponentSpec(props = mapOf("title" to PropSchema.Str(120))),
            "Stack" to ComponentSpec(props = mapOf("gap" to PropSchema.EnumVal(setOf("none", "xs", "sm", "md", "lg")))),
            "Row" to ComponentSpec(props = mapOf("gap" to PropSchema.EnumVal(setOf("none", "xs", "sm", "md", "lg")))),
            "Text" to ComponentSpec(props = mapOf("size" to PropSchema.EnumVal(setOf("small", "body", "title")))),
            "Badge" to ComponentSpec(props = mapOf("variant" to PropSchema.EnumVal(setOf("default", "success", "warning", "danger")))),
            "Checkbox" to ComponentSpec(
                props = mapOf("checked" to PropSchema.Bool, "label" to PropSchema.Str(200)),
                events = setOf("checkedChange"),
                acceptsChildren = false,
            ),
            "Button" to ComponentSpec(
                props = mapOf("label" to PropSchema.Str(120), "variant" to PropSchema.EnumVal(setOf("default", "primary"))),
                events = setOf("click"),
            ),
            "Input" to ComponentSpec(
                props = mapOf("label" to PropSchema.Str(120), "value" to PropSchema.Str(200)),
                events = setOf("change", "valueChange"),
                acceptsChildren = false,
            ),
        ),
    )

    @Test
    fun interactiveQuickJsSurfaceStreamsClicksMintsGestureTokensAndHonorsReadOnlyPause() = runComposeUiTest {
        SproutEngine.prepare().use { engine ->
            engine.createSurface("todo-card", catalog = catalog).use { surface ->
                val fullSource = """
                    export default function Checklist() {
                      const [done, setDone] = useSharedState("done", false);
                      return (
                        <Card title="Sprint Checklist">
                          <Checkbox key="c1" checked={done} label="Verify Compose Renderer" onCheckedChange={(checked) => setDone(checked)} />
                          <Button key="b1" label={done ? "Ready to Ship" : "Pending"} variant="primary" onClick={() => raft.reply({ done })} />
                        </Card>
                      );
                    }
                """.trimIndent()

                val halfSource = fullSource.substring(0, fullSource.indexOf("<Button") + "<Button key=\"b1\" onCl".length)
                var currentFrame by mutableStateOf(surface.appendSource(1, 0, halfSource).frame)
                var streaming by mutableStateOf(true)
                var interactive by mutableStateOf(true)
                val recordedEffects = ArrayList<OutboundEffect>()
                val recordedTokens = ArrayList<SproutGestureToken>()

                setContent {
                    SproutHostFrame(
                        frame = currentFrame,
                        provenanceLabel = "GenUI · Sprint",
                        isStreaming = streaming,
                        interactionEnabled = interactive,
                        onEvent = { ev ->
                            recordedTokens.add(ev.gestureToken)
                            val commit = surface.dispatch(
                                nodeId = ev.nodeId,
                                eventName = ev.eventName,
                                targetFrameRevision = ev.frameRevision,
                                targetRuntimeEpoch = ev.runtimeEpoch,
                                arguments = ev.arguments,
                            )
                            recordedEffects.addAll(commit.effects)
                            currentFrame = commit.frame
                        },
                    )
                }

                // 1. Mid-stream partial JSX: provenance bar + preview badge + Checkbox exist; broken Button is absent
                onNodeWithText("GenUI · Sprint").assertExists()
                onNodeWithTag("sprout-streaming-badge").assertExists()
                onNodeWithText("Verify Compose Renderer").assertExists()
                onNodeWithText("Pending").assertDoesNotExist()

                // 2. Append remainder & finishSource (swaps to clean VM epoch=2)
                surface.appendSource(1, halfSource.length, fullSource.substring(halfSource.length))
                val finished = surface.finishSource(1)
                currentFrame = finished.frame
                streaming = false
                interactive = finished.interactionEnabled
                waitForIdle()

                onNodeWithTag("sprout-streaming-badge").assertDoesNotExist()
                onNodeWithText("Pending").assertExists()

                // 3. Click Checkbox -> passes `[true]` (`checkedChange`), toggles shared state & updates Button label synchronously!
                val cardEl = currentFrame.root.single() as TreeNode.Element
                val cbEl = cardEl.children[0] as TreeNode.Element
                onNodeWithTag("sprout-checkbox:${cbEl.id}").performClick()
                waitForIdle()

                onNodeWithText("✓").assertExists()
                onNodeWithText("Ready to Ship").assertExists()
                assertEquals(1, recordedTokens.size)
                assertTrue(
                    recordedEffects.any { eff ->
                        eff is OutboundEffect.ProposeState && eff.operations.any { it is build.raft.sprout.runtime.SharedStateOp.Set && it.key == "done" }
                    },
                )

                // 4. Click Button -> emits ActionRequest("reply") via canonical `raft.reply(...)` with authentic gesture token!
                val updatedCard = currentFrame.root.single() as TreeNode.Element
                val btnEl = updatedCard.children[1] as TreeNode.Element
                onNodeWithTag("sprout-button:${btnEl.id}").performClick()
                waitForIdle()

                assertEquals(2, recordedTokens.size)
                assertTrue(recordedEffects.any { it is OutboundEffect.ActionRequest && it.action == "reply" })

                // 5. Read-only paused mode (`interactionEnabled = false`) shows paused badge and blocks further clicks!
                interactive = false
                waitForIdle()
                onNodeWithTag("sprout-paused-badge").assertExists()
                val latestCard = currentFrame.root.single() as TreeNode.Element
                val latestBtn = latestCard.children[1] as TreeNode.Element
                onNodeWithTag("sprout-button:${latestBtn.id}").performClick()
                waitForIdle()
                assertEquals(2, recordedTokens.size, "Paused read-only frame must not emit gesture events")
            }
        }
    }

    @Test
    fun imeSafeTextFieldPreservesActiveCompositionAcrossGuestControlledRerenders() = runComposeUiTest {
        var controlled by mutableStateOf("init")
        val committedValues = ArrayList<String>()
        val rawState = mutableStateOf(TextFieldValue("init", selection = TextRange(4)))

        setContent {
            ImeSafeTextField(
                controlledValue = controlled,
                nodeId = "/n:0/input",
                onValueCommitted = { committedValues.add(it) },
                externalValueState = rawState,
            )
        }
        waitForIdle()

        rawState.value = TextFieldValue(
            text = "initzhongwen",
            selection = TextRange(12),
            composition = TextRange(4, 12),
        )
        controlled = "server-override"
        waitForIdle()

        assertEquals("initzhongwen", rawState.value.text)
        assertEquals(TextRange(4, 12), rawState.value.composition)
        assertTrue(committedValues.isEmpty())

        rawState.value = TextFieldValue(text = "init中文", selection = TextRange(6), composition = null)
        controlled = "synced-final"
        waitForIdle()
        assertEquals("synced-final", rawState.value.text)
    }

    @Test
    fun webOpenHtmlElementRendersExplicitUnsupportedCapabilityFallbackAndEmitsDiagnosticOnCompose() = runComposeUiTest {
        val openCatalog = catalog.copy(
            open = OpenPolicy(
                neverElements = setOf("script", "iframe"),
                neverAttributes = setOf("dangerouslySetInnerHTML"),
                urlAttributes = setOf("href", "src"),
                fragmentRefElements = emptySet(),
                smilElements = emptySet(),
                idListAttributes = emptySet(),
            ),
        )
        val rawWebFrame = buildJsonObject {
            put("protocol", GENUI_TREE_PROTOCOL_V1)
            put("surfaceId", "web-only")
            put("sourceRevision", 1)
            put("stateRevision", 0)
            put("runtimeEpoch", 1)
            put("frameRevision", 1)
            put(
                "root",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("i", "/n:0")
                            put("g", "h")
                            put("t", "section")
                            put("c", buildJsonArray { add(JsonPrimitive("Web section")) })
                        },
                    )
                },
            )
        }
        val validated = SproutFrameValidator.validateFrame(
            raw = rawWebFrame,
            catalog = openCatalog,
            options = ValidateFrameOptions(profile = ValidationProfile.WEB_OPEN_V1),
        )
        assertTrue(validated.isAccepted)

        val rendererDiags = ArrayList<ProtocolDiagnostic>()
        setContent {
            SproutHostFrame(
                frame = validated.frame!!,
                onDiagnostic = { rendererDiags.add(it) },
            )
        }
        waitForIdle()

        onNodeWithTag("sprout-notice:/n:0").assertExists()
        onNodeWithText("[UNSUPPORTED_CAPABILITY]").assertExists()
        assertFalse(rendererDiags.isEmpty())
        assertEquals("UNSUPPORTED_CAPABILITY", rendererDiags.first().code)
    }

    @Test
    fun offscreenImageComposeSceneDrawsV6StrictFlexInlineRunsAndPremultipliedSvgToPng() {
        SproutEngine.prepare().use { engine ->
            engine.createSurface("svg-scene", catalog = catalog).use { surface ->
                val jsx = """
                    export default function MetricsCard() {
                      return (
                        <Card title="Quarterly Velocity">
                          <div style={{ flexDirection: "row", gap: 12, padding: 8, backgroundColor: "#f1f5f9", borderRadius: 8, color: "#0f172a" }}>
                            <Badge variant="success">On Track</Badge>
                            <div>SLA <span style={{ fontWeight: "bold", color: "#2563eb" }}>98.4%</span> verified</div>
                          </div>
                          <svg width={240} height={80} viewBox="0 0 240 80">
                            <linearGradient id="barGrad">
                              <stop offset="0%" stopColor="#2563eb" />
                              <stop offset="100%" stopColor="#0d9488" />
                            </linearGradient>
                            <g transform="translate(8, 12)">
                              <rect x={0} y={0} width={180} height={24} rx={6} fill="url(#barGrad)" />
                            </g>
                            <circle cx={212} cy={24} r={14} fill="#16a34a" />
                            <path d="M 8 64 C 60 44, 120 68, 220 42" stroke="#2563eb" strokeWidth={3} strokeLinecap="round" fill="none" />
                          </svg>
                          <Button label="Acknowledge" variant="primary" />
                        </Card>
                      );
                    }
                """.trimIndent()

                val cut1 = jsx.indexOf("<svg")
                val f1 = surface.appendSource(1, 0, jsx.substring(0, cut1)).frame
                var activeFrame by mutableStateOf(f1)

                val sceneWidthPx = 720
                val sceneHeightPx = 560
                val (img1, img2) = ImageComposeScene(sceneWidthPx, sceneHeightPx, Density(2f)) {
                    SproutHostFrame(frame = activeFrame, provenanceLabel = "Sprout Offscreen Compose")
                }.use { scene ->
                    val firstRender = scene.render()
                    surface.appendSource(1, cut1, jsx.substring(cut1))
                    activeFrame = surface.finishSource(1).frame
                    Snapshot.sendApplyNotifications()
                    val secondRender = scene.render()
                    firstRender to secondRender
                }

                val outDir = File(System.getProperty("java.io.tmpdir"), "sprout-compose-snapshots").apply { mkdirs() }
                val pngFile = File(outDir, "metrics-card-svg.png")
                pngFile.writeBytes(assertNotNull(img2.encodeToData(EncodedImageFormat.PNG)).bytes)
                assertTrue(pngFile.length() > 1500L, "Rendered PNG must contain real offscreen Skia pixels (${pngFile.length()} bytes)")

                val ink1 = img1.nonWhiteInkRatio()
                val ink2 = img2.nonWhiteInkRatio()
                println("COMPOSE_OFFSCREEN_PNG path=${pngFile.absolutePath} bytes=${pngFile.length()} inkBeforeSvg=${"%.4f".format(ink1)} inkFull=${"%.4f".format(ink2)}")
                assertTrue(ink1 > 0.01 && ink2 > ink1, "Full frame with SVG + Button must draw more pixels than partial prefix ($ink1 -> $ink2)")
            }
        }
    }

    private fun Image.nonWhiteInkRatio(): Double {
        val bitmap = Bitmap.makeFromImage(this)
        val white = Color.White.toArgb()
        val cardSurface = Color(0xFFFAFBFD).toArgb()
        var ink = 0
        var sampled = 0
        for (y in 0 until height step 2) {
            for (x in 0 until width step 2) {
                sampled += 1
                val c = bitmap.getColor(x, y)
                if (c != 0 && c != white && c != cardSurface) ink += 1
            }
        }
        return ink.toDouble() / sampled.toDouble()
    }
}
