package build.raft.sprout.compose

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.ImageComposeScene
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.runComposeUiTest
import androidx.compose.ui.test.runDesktopComposeUiTest
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.Density
import androidx.compose.ui.use
import build.raft.sprout.protocol.Catalog
import build.raft.sprout.protocol.ComponentSpec
import build.raft.sprout.protocol.DiagnosticOrigin
import build.raft.sprout.protocol.DroppedOperationReason
import build.raft.sprout.protocol.GENUI_TREE_PROTOCOL_V1
import build.raft.sprout.protocol.OpenPolicy
import build.raft.sprout.protocol.PortableV6Spec
import build.raft.sprout.protocol.PropSchema
import build.raft.sprout.protocol.ProtocolDiagnostic
import build.raft.sprout.protocol.RAFT_UI_CATALOG
import build.raft.sprout.protocol.RAFT_UI_COMPONENTS
import build.raft.sprout.protocol.RAFT_UI_SVG_EXTRAS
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

    @Test
    fun fullRaftUiCatalogComponentsAndSvgExtrasRenderOnOffscreenSkiaAndInteractiveCompose() = runComposeUiTest {
        // 1. Exact registry lockstep: every component & SVG extra in RAFT_UI_CATALOG is registered
        assertEquals(32, RAFT_UI_COMPONENTS.size)
        assertEquals(10, RAFT_UI_SVG_EXTRAS.size)
        assertTrue(
            defaultSproutComposeRegistry.entries.keys.containsAll(RAFT_UI_CATALOG.components.keys),
            "defaultSproutComposeRegistry missing: ${RAFT_UI_CATALOG.components.keys - defaultSproutComposeRegistry.entries.keys}",
        )

        val fullCatalogJsx = """
            export default function FullCatalogShowcase() {
              const [tab, setTab] = useSharedState("tab", "overview");
              const [gridClicks, setGridClicks] = useSharedState("gridClicks", 0);
              const [secret, setSecret] = useSharedState("secret", "hunter2");
              const [flag, setFlag] = useSharedState("flag", true);
              return (
                <Card>
                  <CardHeader>
                    <Row justify="between" align="center" wrap={true}>
                      <Row gap="sm" align="center">
                        <Avatar name="Kate Agent" size="md" type="agent" />
                        <Stack gap="xs">
                          <CardTitle><Heading level={2}>Catalog Parity</Heading></CardTitle>
                          <CardDescription><Text size="small" tone="muted">32 components + 22 SVG elements</Text></CardDescription>
                        </Stack>
                      </Row>
                      <Badge variant="primary" appearance="solid">ABI v2</Badge>
                    </Row>
                  </CardHeader>
                  <Divider />
                  <CardContent>
                    <Grid columns={2} gap="sm">
                      <Box clip={true} minHeight={28}>
                        <Progress label="Coverage" value={100} max={100} showValue={true} variant="success" size="md" />
                      </Box>
                      <Button variant="accent" size="sm" onClick={() => setGridClicks(gridClicks + 1)}>
                        Grid Action ({String(gridClicks)})
                      </Button>
                    </Grid>
                    <Tabs value={tab} onValueChange={(next) => setTab(next)}>
                      <TabsList variant="underline">
                        <TabsTab value="overview">Overview</TabsTab>
                        <TabsTab value="metrics">Metrics</TabsTab>
                      </TabsList>
                      <TabsPanel value="overview">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>Module</TableHead>
                              <TableHead align="right">Status</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            <TableRow>
                              <TableCell>Compose</TableCell>
                              <TableCell align="right">Verified</TableCell>
                            </TableRow>
                          </TableBody>
                        </Table>
                      </TabsPanel>
                      <TabsPanel value="metrics">
                        <Text tone="success" weight="bold">Metrics Panel Active</Text>
                      </TabsPanel>
                    </Tabs>
                    <Input label="API Token" type="password" value={secret} placeholder="secret" onChange={(e) => setSecret(e.value)} />
                    <Row gap="sm" align="center">
                      <Checkbox label="Enable Fence" checked={flag} onCheckedChange={(v) => setFlag(v)} />
                      <Separator orientation="vertical" />
                      <Switch label="Live Sync" checked={flag} onCheckedChange={(v) => setFlag(v)} />
                    </Row>
                    <svg width={260} height={90} viewBox="0 0 260 90">
                      <title>Chart Overview</title>
                      <defs>
                        <radialGradient id="glow" cx="50%" cy="50%" r="50%">
                          <stop offset="0%" stopColor="#7c3aed" />
                          <stop offset="100%" stopColor="#2563eb" stopOpacity={0.2} />
                        </radialGradient>
                        <clipPath id="badgeClip">
                          <rect x={0} y={0} width={250} height={85} rx={8} />
                        </clipPath>
                        <mask id="chartMask" x={0} y={0} width={260} height={90}>
                          <rect x={0} y={0} width={260} height={90} fill="#ffffff" />
                        </mask>
                      </defs>
                      <g>
                        <ellipse cx={45} cy={45} rx={34} ry={24} fill="url(#glow)" clipPath="url(#badgeClip)" mask="url(#chartMask)" />
                        <line x1={90} y1={70} x2={240} y2={20} stroke="#0284c7" strokeWidth={2} strokeDasharray="4 3" />
                        <polyline points="90,65 130,45 170,55 235,25" fill="none" stroke="#16a34a" strokeWidth={2.5} />
                        <polygon points="210,60 230,60 220,42" fill="#d97706" />
                        <text x={95} y={82} fontSize={11} fill="#0f172a">p95</text>
                        <tspan x={122} y={82} fontSize={11} fontWeight="bold" fill="#2563eb">1.8ms</tspan>
                      </g>
                    </svg>
                  </CardContent>
                  <Separator orientation="horizontal" />
                  <CardFooter>
                    <Link href="https://raft.build/sprout" variant="strong">Spec Reference</Link>
                  </CardFooter>
                </Card>
              );
            }
        """.trimIndent()

        SproutEngine.prepare().use { engine ->
            engine.createSurface("full-raft-ui", catalog = RAFT_UI_CATALOG).use { surface ->
                val ready = surface.setSource(1, fullCatalogJsx, finished = true)
                assertTrue(ready.changed)
                assertTrue(ready.diagnostics.isEmpty(), "Expected zero validation/compile diagnostics: ${ready.diagnostics}")

                // 2. Offscreen Skia render produces non-blank PNG with zero renderer diagnostics
                val offscreenDiags = ArrayList<ProtocolDiagnostic>()
                val renderedImage = ImageComposeScene(800, 960, Density(2f)) {
                    SproutHostFrame(
                        frame = ready.frame,
                        provenanceLabel = "RAFT_UI Full Catalog",
                        onDiagnostic = { offscreenDiags.add(it) },
                    )
                }.use { scene ->
                    scene.render()
                }
                assertTrue(offscreenDiags.isEmpty(), "Expected zero Compose renderer diagnostics, got: $offscreenDiags")
                assertTrue(renderedImage.nonWhiteInkRatio() > 0.02, "Expected substantial Skia ink across 32 components + SVG extras")

                // 3. Interactive Compose UI verification: Tabs switching, Grid child Button dispatch, and SproutWithdrawnNotice
                var liveFrame by mutableStateOf(ready.frame)
                setContent {
                    androidx.compose.foundation.layout.Column {
                        SproutWithdrawnNotice(reasonWire = "source-unbound")
                        SproutHostFrame(
                            frame = liveFrame,
                            onEvent = { ev ->
                                liveFrame = surface.dispatch(
                                    nodeId = ev.nodeId,
                                    eventName = ev.eventName,
                                    targetFrameRevision = ev.frameRevision,
                                    targetRuntimeEpoch = ev.runtimeEpoch,
                                    arguments = ev.arguments,
                                ).frame
                            },
                        )
                    }
                }
                waitForIdle()

                onNodeWithText(DroppedOperationReason.describeForUser("source-unbound")).assertExists()
                onNodeWithText("KA").assertExists() // Avatar initials for "Kate Agent"
                onNodeWithText("Compose").assertExists() // Overview table cell
                onNodeWithText("Metrics Panel Active").assertDoesNotExist()

                // Click Grid child Button -> increments gridClicks (`0` -> `1`) via Grid's `renderNode`!
                onNodeWithText("Grid Action (0)").performClick()
                waitForIdle()
                onNodeWithText("Grid Action (1)").assertExists()

                // Click "Metrics" TabsTab -> dispatches `valueChange("metrics")` on parent `Tabs` and switches active panel!
                onNodeWithText("Metrics").performClick()
                waitForIdle()
                onNodeWithText("Metrics Panel Active").assertExists()
            }
        }
    }

    @Test
    fun svgMaskLuminanceCompositingHidesEmptyAndBlackMasksAndAttenuatesPartialAndTranslucentMasks() {
        SproutEngine.prepare().use { engine ->
            fun renderMaskedBitmap(maskInnerJsx: String): Bitmap {
                val jsx = """
                    export default function MaskedSvg() {
                      return (
                        <svg width={100} height={60} viewBox="0 0 100 60">
                          <defs>
                            <mask id="m" x={0} y={0} width={100} height={60}>
                              $maskInnerJsx
                            </mask>
                          </defs>
                          <polygon points="0,0 100,0 100,60 0,60" fill="#ff0000" mask="url(#m)" />
                        </svg>
                      );
                    }
                """.trimIndent()
                return engine.createSurface("mask-test", catalog = RAFT_UI_CATALOG).use { surface ->
                    val commit = surface.setSource(1, jsx, finished = true)
                    assertTrue(commit.diagnostics.isEmpty(), "Unexpected diagnostics: ${commit.diagnostics}")
                    val img = ImageComposeScene(100, 60, Density(1f)) {
                        SproutComposeRenderer(frame = commit.frame)
                    }.use { scene -> scene.render() }
                    Bitmap.makeFromImage(img)
                }
            }

            fun argbComponents(bmp: Bitmap, x: Int, y: Int): IntArray {
                val c = bmp.getColor(x, y)
                return intArrayOf((c ushr 24) and 0xFF, (c ushr 16) and 0xFF, (c ushr 8) and 0xFF, c and 0xFF)
            }

            // 1. Empty `<mask>` -> luminance 0 everywhere -> target red rect is completely hidden (alpha == 0)
            val emptyBmp = renderMaskedBitmap("")
            assertEquals(0, argbComponents(emptyBmp, 25, 30)[0], "Empty mask must hide left half")
            assertEquals(0, argbComponents(emptyBmp, 75, 30)[0], "Empty mask must hide right half")

            // 2. Opaque black `<mask>` -> luminance 0 -> target red rect is completely hidden
            val blackBmp = renderMaskedBitmap("""<rect x={0} y={0} width={100} height={60} fill="#000000" />""")
            assertEquals(0, argbComponents(blackBmp, 25, 30)[0], "Black mask must hide left half")
            assertEquals(0, argbComponents(blackBmp, 75, 30)[0], "Black mask must hide right half")

            // 3. Opaque white `<mask>` -> luminance 1 -> target red rect is fully visible on both halves
            val whiteBmp = renderMaskedBitmap("""<rect x={0} y={0} width={100} height={60} fill="#ffffff" />""")
            val whiteLeft = argbComponents(whiteBmp, 25, 30)
            val whiteRight = argbComponents(whiteBmp, 75, 30)
            assertTrue(whiteLeft[0] >= 250 && whiteLeft[1] >= 250 && whiteLeft[2] == 0 && whiteLeft[3] == 0, "Expected opaque red at left, got ${whiteLeft.toList()}")
            assertTrue(whiteRight[0] >= 250 && whiteRight[1] >= 250 && whiteRight[2] == 0 && whiteRight[3] == 0, "Expected opaque red at right, got ${whiteRight.toList()}")

            // 4. Half-width white `<mask>` (`x=0..50`) -> left half is opaque red, right half (`x=75`) is completely hidden
            val halfBmp = renderMaskedBitmap("""<rect x={0} y={0} width={50} height={60} fill="#ffffff" />""")
            val halfLeft = argbComponents(halfBmp, 25, 30)
            val halfRight = argbComponents(halfBmp, 75, 30)
            assertTrue(halfLeft[0] >= 250 && halfLeft[1] >= 250, "Left half under white mask must be red, got ${halfLeft.toList()}")
            assertEquals(0, halfRight[0], "Right half outside white mask shape must be hidden, got ${halfRight.toList()}")

            // 5. Semi-transparent white `<mask>` (`opacity={0.5}`) -> target alpha attenuated to ~50% (`alpha * luminance`)
            val semiBmp = renderMaskedBitmap("""<rect x={0} y={0} width={100} height={60} fill="#ffffff" opacity={0.5} />""")
            val semiMid = argbComponents(semiBmp, 50, 30)
            assertTrue(semiMid[0] in 110..145 && semiMid[1] >= 240, "50% white mask must attenuate alpha to ~128, got ${semiMid.toList()}")
        }
    }

    @Test
    fun svgCatalogChildShapesDispatchNodeAwareClicksAndEnforceDisabledAndStaleGuards() = runComposeUiTest {
        val jsx = """
            export default function InteractiveSvg() {
              const [ellipseHits, setEllipseHits] = useSharedState("ellipseHits", 0);
              const [polyHits, setPolyHits] = useSharedState("polyHits", 0);
              return (
                <Stack>
                  <Text>e:{ellipseHits} p:{polyHits}</Text>
                  <svg width={160} height={80} viewBox="0 0 160 80">
                    <ellipse cx={45} cy={40} rx={25} ry={20} fill="#2563eb" onClick={() => setEllipseHits(ellipseHits + 1)} />
                    <polygon points="110,15 150,15 130,65" fill="#16a34a" onClick={() => setPolyHits(polyHits + 1)} />
                  </svg>
                </Stack>
              );
            }
        """.trimIndent()

        SproutEngine.prepare().use { engine ->
            engine.createSurface("svg-clicks", catalog = RAFT_UI_CATALOG).use { surface ->
                val ready = surface.setSource(1, jsx, finished = true)
                assertTrue(ready.diagnostics.isEmpty())

                var liveFrame by mutableStateOf(ready.frame)
                var liveInteractive by mutableStateOf(true)
                val dispatchedEvents = ArrayList<SproutDispatchedEvent>()

                fun findSvgTag(): String {
                    fun scan(nodes: List<TreeNode>): String? {
                        for (n in nodes) {
                            if (n is TreeNode.Element) {
                                if (n.type == "svg") return "sprout-svg:${n.id}"
                                scan(n.children)?.let { return it }
                            }
                        }
                        return null
                    }
                    return assertNotNull(scan(liveFrame.root))
                }

                setContent {
                    SproutHostFrame(
                        frame = liveFrame,
                        interactionEnabled = liveInteractive,
                        onEvent = { ev ->
                            dispatchedEvents.add(ev)
                            liveFrame = surface.dispatch(
                                nodeId = ev.nodeId,
                                eventName = ev.eventName,
                                targetFrameRevision = ev.frameRevision,
                                targetRuntimeEpoch = ev.runtimeEpoch,
                                arguments = ev.arguments,
                            ).frame
                        },
                    )
                }
                waitForIdle()
                onNodeWithText("e:0 p:0").assertExists()

                // 1. Tap empty corner `(5, 5)` outside both catalog shapes -> no handler fires
                onNodeWithTag(findSvgTag()).performTouchInput {
                    click(Offset(width * (5f / 160f), height * (5f / 80f)))
                }
                waitForIdle()
                assertEquals(0, dispatchedEvents.size)
                onNodeWithText("e:0 p:0").assertExists()

                // 2. Tap inside `<ellipse>` `(45, 40)` -> dispatches `<ellipse>` child click (`e:1 p:0`)
                onNodeWithTag(findSvgTag()).performTouchInput {
                    click(Offset(width * (45f / 160f), height * (40f / 80f)))
                }
                waitForIdle()
                assertEquals(1, dispatchedEvents.size)
                val firstEllipseEvent = dispatchedEvents.first()
                onNodeWithText("e:1 p:0").assertExists()

                // 3. Tap inside `<polygon>` `(130, 35)` -> dispatches `<polygon>` child click (`e:1 p:1`)
                onNodeWithTag(findSvgTag()).performTouchInput {
                    click(Offset(width * (130f / 160f), height * (35f / 80f)))
                }
                waitForIdle()
                assertEquals(2, dispatchedEvents.size)
                assertTrue(dispatchedEvents[0].nodeId != dispatchedEvents[1].nodeId, "Ellipse and polygon must dispatch distinct child nodeIds")
                onNodeWithText("e:1 p:1").assertExists()

                // 4. Interaction disabled (`interactionEnabled = false`) -> taps emit zero events
                liveInteractive = false
                waitForIdle()
                onNodeWithTag(findSvgTag()).performTouchInput {
                    click(Offset(width * (45f / 160f), height * (40f / 80f)))
                }
                waitForIdle()
                assertEquals(2, dispatchedEvents.size)
                onNodeWithText("e:1 p:1").assertExists()

                // 5. Replaying the earlier child SVG event against the newer committed frameRevision is refused with `STALE_EVENT`
                val staleReplay = surface.dispatch(
                    nodeId = firstEllipseEvent.nodeId,
                    eventName = firstEllipseEvent.eventName,
                    targetFrameRevision = firstEllipseEvent.frameRevision,
                    targetRuntimeEpoch = firstEllipseEvent.runtimeEpoch,
                    arguments = firstEllipseEvent.arguments,
                )
                assertFalse(staleReplay.changed)
                assertEquals(listOf("STALE_EVENT"), staleReplay.diagnostics.map { it.code })
            }
        }
    }

    @Test
    fun catalogCssTransformPreservesNonCommutingScaleTranslateAndRotateTranslateOrder() {
        // 1. Algebraic coordinate check around default CSS 50% 50% center `(10, 10)` on a `20x20` box
        val scaleThenTranslate = evaluateCssTransformMatrix(
            parseCssTransformSteps("scale(2, 2) translate(30px, 0px)"),
            widthPx = 20.0,
            heightPx = 20.0,
            density = 1.0,
        )
        val translateThenScale = evaluateCssTransformMatrix(
            parseCssTransformSteps("translate(30px, 0px) scale(2, 2)"),
            widthPx = 20.0,
            heightPx = 20.0,
            density = 1.0,
        )
        val (stX, stY) = scaleThenTranslate.mapPoint(10.0, 10.0)
        val (tsX, tsY) = translateThenScale.mapPoint(10.0, 10.0)
        assertTrue(kotlin.math.abs(stX - 70.0) < 1e-4 && kotlin.math.abs(stY - 10.0) < 1e-4, "scale(2) translate(30px,0) must shift center by +60px to (70,10), got ($stX,$stY)")
        assertTrue(kotlin.math.abs(tsX - 40.0) < 1e-4 && kotlin.math.abs(tsY - 10.0) < 1e-4, "translate(30px,0) scale(2) must shift center by +30px to (40,10), got ($tsX,$tsY)")

        val rotateThenTranslate = evaluateCssTransformMatrix(
            parseCssTransformSteps("rotate(90deg) translate(30px, 0px)"),
            widthPx = 20.0,
            heightPx = 20.0,
            density = 1.0,
        )
        val translateThenRotate = evaluateCssTransformMatrix(
            parseCssTransformSteps("translate(30px, 0px) rotate(90deg)"),
            widthPx = 20.0,
            heightPx = 20.0,
            density = 1.0,
        )
        val (rtX, rtY) = rotateThenTranslate.mapPoint(10.0, 10.0)
        val (trX, trY) = translateThenRotate.mapPoint(10.0, 10.0)
        assertTrue(kotlin.math.abs(rtX - 10.0) < 1e-4 && kotlin.math.abs(rtY - 40.0) < 1e-4, "rotate(90deg) translate(30px,0) must move center down to (10,40), got ($rtX,$rtY)")
        assertTrue(kotlin.math.abs(trX - 40.0) < 1e-4 && kotlin.math.abs(trY - 10.0) < 1e-4, "translate(30px,0) rotate(90deg) must move center right to (40,10), got ($trX,$trY)")

        // 2. Real Skia `ImageComposeScene` pixel assertions for non-commuting scale+translate and rotate+translate
        SproutEngine.prepare().use { engine ->
            fun renderTransformedBox(transformExpr: String): Bitmap {
                val jsx = """
                    export default function MotionBox() {
                      return (
                        <Box width={120} height={80}>
                          <Box width={20} height={20} transform="$transformExpr">
                            <div style={{ width: 20, height: 20, backgroundColor: "#ff0000" }} />
                          </Box>
                        </Box>
                      );
                    }
                """.trimIndent()
                return engine.createSurface("transform-order", catalog = RAFT_UI_CATALOG).use { surface ->
                    val commit = surface.setSource(1, jsx, finished = true)
                    assertTrue(commit.diagnostics.isEmpty(), "Unexpected diagnostics: ${commit.diagnostics}")
                    val img = ImageComposeScene(120, 80, Density(1f)) {
                        SproutComposeRenderer(frame = commit.frame)
                    }.use { scene -> scene.render() }
                    Bitmap.makeFromImage(img)
                }
            }

            fun isRed(bmp: Bitmap, x: Int, y: Int): Boolean {
                val c = bmp.getColor(x, y)
                val a = (c ushr 24) and 0xFF
                val r = (c ushr 16) and 0xFF
                val g = (c ushr 8) and 0xFF
                val b = c and 0xFF
                return a >= 240 && r >= 240 && g < 20 && b < 20
            }

            // `scale(2) translate(30px, 0px)` spans x=[50..90], y=[-10..30] -> `(80, 10)` is red, `(30, 10)` is unpainted
            val bmpScaleTranslate = renderTransformedBox("scale(2) translate(30px, 0px)")
            assertTrue(isRed(bmpScaleTranslate, 80, 10), "scale(2) translate(30px,0) must paint red at x=80")
            assertFalse(isRed(bmpScaleTranslate, 30, 10), "scale(2) translate(30px,0) must NOT paint at x=30")

            // `translate(30px, 0px) scale(2)` spans x=[20..60], y=[-10..30] -> `(30, 10)` is red, `(80, 10)` is unpainted
            val bmpTranslateScale = renderTransformedBox("translate(30px, 0px) scale(2)")
            assertTrue(isRed(bmpTranslateScale, 30, 10), "translate(30px,0) scale(2) must paint red at x=30")
            assertFalse(isRed(bmpTranslateScale, 80, 10), "translate(30px,0) scale(2) must NOT paint at x=80")

            // `rotate(90deg) translate(30px, 0px)` moves box center to `(10, 40)` vs `translate(30px, 0px) rotate(90deg)` at `(40, 10)`
            val bmpRotateTranslate = renderTransformedBox("rotate(90deg) translate(30px, 0px)")
            assertTrue(isRed(bmpRotateTranslate, 10, 40), "rotate(90deg) translate(30px,0) must paint red at (10,40)")
            assertFalse(isRed(bmpRotateTranslate, 40, 10), "rotate(90deg) translate(30px,0) must NOT paint at (40,10)")

            val bmpTranslateRotate = renderTransformedBox("translate(30px, 0px) rotate(90deg)")
            assertTrue(isRed(bmpTranslateRotate, 40, 10), "translate(30px,0) rotate(90deg) must paint red at (40,10)")
            assertFalse(isRed(bmpTranslateRotate, 10, 40), "translate(30px,0) rotate(90deg) must NOT paint at (10,40)")
        }
    }

    @Test
    fun imeSafeTextFieldPreservesLegacyPositionalSignatureAndSupportsNamedInputType() = runComposeUiTest {
        val committed = ArrayList<String>()
        val injectedState = mutableStateOf(TextFieldValue("custom", TextRange(6)))

        setContent {
            androidx.compose.foundation.layout.Column {
                // Legacy 5-arg positional call (before `inputType` existed)
                ImeSafeTextField("seed-1", "legacy-pos-5", true, "hint-1", { committed.add("p5:$it") })
                // Legacy 6-arg positional call with `externalValueState`
                ImeSafeTextField("custom", "legacy-pos-6", true, "hint-2", { committed.add("p6:$it") }, injectedState)
                // New named `inputType` + `isControlled` call
                ImeSafeTextField(
                    controlledValue = "",
                    nodeId = "named-password",
                    onValueCommitted = { committed.add("pwd:$it") },
                    inputType = "password",
                    isControlled = false,
                )
            }
        }
        waitForIdle()

        onNodeWithTag("sprout-input:legacy-pos-5").performTextReplacement("alpha")
        onNodeWithTag("sprout-input:named-password").performTextReplacement("s3cr3t")
        waitForIdle()

        assertTrue("p5:alpha" in committed, "Expected legacy 5-arg positional callback to fire, got $committed")
        assertTrue("pwd:s3cr3t" in committed, "Expected named password callback to fire, got $committed")
    }

    @Test
    fun catalogCssTransformAlignsParentCoordinateTouchAndFocusForButtonAndInputDescendants() = runComposeUiTest {
        SproutEngine.prepare().use { engine ->
            // 1. Translated Button (`translate(100px, 0px)` on a `60x36` Box inside a `240x80` parent Box):
            //    old layout center `(30, 18)` must miss; visible center `(130, 18)` must dispatch click!
            val translatedBtnJsx = """
                export default function TranslatedButtonStage() {
                  const [hits, setHits] = useSharedState("hits", 0);
                  return (
                    <Stack gap="none">
                      <Text>hits:{hits}</Text>
                      <Box width={240} height={80}>
                        <Box width={60} height={36} transform="translate(100px, 0px)">
                          <Button variant="primary" size="sm" onClick={() => setHits(hits + 1)}>Tap</Button>
                        </Box>
                      </Box>
                    </Stack>
                  );
                }
            """.trimIndent()

            engine.createSurface("touch-translate", catalog = RAFT_UI_CATALOG).use { surface ->
                var liveFrame by mutableStateOf(surface.setSource(1, translatedBtnJsx, finished = true).frame)
                fun outerStageTag(): String {
                    fun findFirstBox(nodes: List<TreeNode>): String? {
                        for (n in nodes) {
                            if (n is TreeNode.Element) {
                                if (n.type == "Box") return "sprout-box:${n.id}"
                                findFirstBox(n.children)?.let { return it }
                            }
                        }
                        return null
                    }
                    return assertNotNull(findFirstBox(liveFrame.root))
                }

                setContent {
                    SproutComposeRenderer(
                        frame = liveFrame,
                        onEvent = { ev ->
                            liveFrame = surface.dispatch(
                                nodeId = ev.nodeId,
                                eventName = ev.eventName,
                                targetFrameRevision = ev.frameRevision,
                                targetRuntimeEpoch = ev.runtimeEpoch,
                                arguments = ev.arguments,
                            ).frame
                        },
                    )
                }
                waitForIdle()
                onNodeWithText("hits:0").assertExists()

                // Old layout center `(30, 18)` inside `240x80` parent stage -> misses!
                onNodeWithTag(outerStageTag()).performTouchInput {
                    click(Offset(width * (30f / 240f), height * (18f / 80f)))
                }
                waitForIdle()
                onNodeWithText("hits:0").assertExists()

                // Visible translated center `(130, 18)` -> hits!
                onNodeWithTag(outerStageTag()).performTouchInput {
                    click(Offset(width * (130f / 240f), height * (18f / 80f)))
                }
                waitForIdle()
                onNodeWithText("hits:1").assertExists()
            }

            // 2. Non-commuting `scale(2) translate(50px, 0px)` Button + `rotate(90deg) translate(60px, 0px)` Input:
            //    - `50x32` Box with `scale(2) translate(50px, 0px)`: center `(25, 16)` moves to `(125, 16)` (`x=[75..175]`),
            //      NOT old `(25, 16)` and NOT commutative `(75-ish)`/`(55, 16)`.
            //    - `80x36` Box with `rotate(90deg) translate(60px, 0px)`: center `(40, 18)` moves DOWN to `(40, 78)` (`x=[22..58], y=[38..118]`),
            //      NOT old `(40, 18)` and NOT reversed-order `(100, 18)`.
            val nonCommutingInteractiveJsx = """
                export default function NonCommutingInteractiveStage() {
                  const [scaledHits, setScaledHits] = useSharedState("scaledHits", 0);
                  const [text, setText] = useSharedState("text", "");
                  return (
                    <Stack gap="sm">
                      <Text>scaled:{scaledHits} val:{text}</Text>
                      <Box width={240} height={64}>
                        <Box width={50} height={32} transform="scale(2) translate(50px, 0px)">
                          <Button variant="accent" size="sm" onClick={() => setScaledHits(scaledHits + 1)}>Go</Button>
                        </Box>
                      </Box>
                      <Box width={240} height={150}>
                        <Box width={80} height={36} transform="rotate(90deg) translate(60px, 0px)">
                          <Input value={text} placeholder="rot" onChange={(e) => setText(e.value)} />
                        </Box>
                      </Box>
                    </Stack>
                  );
                }
            """.trimIndent()

            engine.createSurface("touch-noncommuting", catalog = RAFT_UI_CATALOG).use { surface ->
                var liveFrame by mutableStateOf(surface.setSource(1, nonCommutingInteractiveJsx, finished = true).frame)
                fun topBoxes(): List<String> {
                    val stack = liveFrame.root.single() as TreeNode.Element
                    return stack.children.filterIsInstance<TreeNode.Element>().filter { it.type == "Box" }.map { "sprout-box:${it.id}" }
                }
                fun inputTag(): String {
                    fun scan(nodes: List<TreeNode>): String? {
                        for (n in nodes) {
                            if (n is TreeNode.Element) {
                                if (n.type == "Input") return "sprout-input:${n.id}"
                                scan(n.children)?.let { return it }
                            }
                        }
                        return null
                    }
                    return assertNotNull(scan(liveFrame.root))
                }

                setContent {
                    SproutComposeRenderer(
                        frame = liveFrame,
                        onEvent = { ev ->
                            liveFrame = surface.dispatch(
                                nodeId = ev.nodeId,
                                eventName = ev.eventName,
                                targetFrameRevision = ev.frameRevision,
                                targetRuntimeEpoch = ev.runtimeEpoch,
                                arguments = ev.arguments,
                            ).frame
                        },
                    )
                }
                waitForIdle()

                val (btnStageTag, inputStageTag) = topBoxes()

                // Scale+translate Button: old `(25, 16)` and unscaled-translate `(60, 16)` both miss; true `(125, 16)` hits!
                onNodeWithTag(btnStageTag).performTouchInput {
                    click(Offset(width * (25f / 240f), height * (16f / 64f)))
                }
                waitForIdle()
                onNodeWithText("scaled:0 val:").assertExists()

                onNodeWithTag(btnStageTag).performTouchInput {
                    click(Offset(width * (60f / 240f), height * (16f / 64f)))
                }
                waitForIdle()
                onNodeWithText("scaled:0 val:").assertExists()

                onNodeWithTag(btnStageTag).performTouchInput {
                    click(Offset(width * (125f / 240f), height * (16f / 64f)))
                }
                waitForIdle()
                onNodeWithText("scaled:1 val:").assertExists()

                // Rotate+translate Input: old `(40, 18)` and reversed `(100, 18)` do NOT focus Input; true `(40, 78)` focuses Input!
                val curInputTag = inputTag()
                onNodeWithTag(curInputTag).assertIsNotFocused()

                onNodeWithTag(inputStageTag).performTouchInput {
                    click(Offset(width * (40f / 240f), height * (18f / 150f)))
                }
                waitForIdle()
                onNodeWithTag(curInputTag).assertIsNotFocused()

                onNodeWithTag(inputStageTag).performTouchInput {
                    click(Offset(width * (100f / 240f), height * (18f / 150f)))
                }
                waitForIdle()
                onNodeWithTag(curInputTag).assertIsNotFocused()

                onNodeWithTag(inputStageTag).performTouchInput {
                    click(Offset(width * (40f / 240f), height * (78f / 150f)))
                }
                waitForIdle()
                onNodeWithTag(curInputTag).assertIsFocused()
                onNodeWithTag(curInputTag).performTextReplacement("ok")
                waitForIdle()
                onNodeWithText("scaled:1 val:ok").assertExists()
            }
        }
    }

    @Test
    fun svgStrokeOnlyClosedShapesRejectHollowInteriorAndHitOutlineAcrossEllipseRectCircleAndPath() = runComposeUiTest {
        val jsx = """
            export default function HollowStrokeSvg() {
              const [e, setE] = useSharedState("e", 0);
              const [r, setR] = useSharedState("r", 0);
              const [c, setC] = useSharedState("c", 0);
              const [p, setP] = useSharedState("p", 0);
              const [s, setS] = useSharedState("s", 0);
              return (
                <Stack>
                  <Text>e:{e} r:{r} c:{c} p:{p} s:{s}</Text>
                  <svg width={240} height={140} viewBox="0 0 240 140">
                    <ellipse cx={45} cy={35} rx={28} ry={22} fill="none" stroke="#2563eb" strokeWidth={2} onClick={() => setE(e + 1)} />
                    <rect x={95} y={13} width={60} height={44} fill="none" stroke="#16a34a" strokeWidth={2} onClick={() => setR(r + 1)} />
                    <circle cx={200} cy={35} r={22} fill="none" stroke="#d97706" strokeWidth={2} onClick={() => setC(c + 1)} />
                    <path d="M 15 80 L 75 80 L 75 124 L 15 124 Z" fill="none" stroke="#dc2626" strokeWidth={2} onClick={() => setP(p + 1)} />
                    <ellipse cx={145} cy={102} rx={28} ry={20} fill="#7c3aed" onClick={() => setS(s + 1)} />
                  </svg>
                </Stack>
              );
            }
        """.trimIndent()

        SproutEngine.prepare().use { engine ->
            engine.createSurface("hollow-svg", catalog = RAFT_UI_CATALOG).use { surface ->
                var liveFrame by mutableStateOf(surface.setSource(1, jsx, finished = true).frame)
                var liveInteractive by mutableStateOf(true)
                val dispatched = ArrayList<SproutDispatchedEvent>()

                fun svgTag(): String {
                    fun scan(nodes: List<TreeNode>): String? {
                        for (n in nodes) {
                            if (n is TreeNode.Element) {
                                if (n.type == "svg") return "sprout-svg:${n.id}"
                                scan(n.children)?.let { return it }
                            }
                        }
                        return null
                    }
                    return assertNotNull(scan(liveFrame.root))
                }

                setContent {
                    SproutHostFrame(
                        frame = liveFrame,
                        interactionEnabled = liveInteractive,
                        onEvent = { ev ->
                            dispatched.add(ev)
                            liveFrame = surface.dispatch(
                                nodeId = ev.nodeId,
                                eventName = ev.eventName,
                                targetFrameRevision = ev.frameRevision,
                                targetRuntimeEpoch = ev.runtimeEpoch,
                                arguments = ev.arguments,
                            ).frame
                        },
                    )
                }
                waitForIdle()
                onNodeWithText("e:0 r:0 c:0 p:0 s:0").assertExists()

                fun tapSvg(ux: Float, uy: Float) {
                    onNodeWithTag(svgTag()).performTouchInput {
                        click(Offset(width * (ux / 240f), height * (uy / 140f)))
                    }
                    waitForIdle()
                }

                // 1. Hollow centers of ellipse `(45, 35)`, rect `(125, 35)`, circle `(200, 35)`, and closed path `(45, 102)` MUST NOT trigger!
                tapSvg(45f, 35f)
                tapSvg(125f, 35f)
                tapSvg(200f, 35f)
                tapSvg(45f, 102f)
                assertEquals(0, dispatched.size, "Hollow centers of fill=\"none\" shapes must not fire click")
                onNodeWithText("e:0 r:0 c:0 p:0 s:0").assertExists()

                // 2. Rendered stroke outlines DO trigger each respective shape!
                tapSvg(45f, 13f) // top stroke of hollow ellipse (`cy - ry = 35 - 22 = 13`)
                onNodeWithText("e:1 r:0 c:0 p:0 s:0").assertExists()

                tapSvg(95f, 35f) // left stroke of hollow rect (`x = 95`)
                onNodeWithText("e:1 r:1 c:0 p:0 s:0").assertExists()

                tapSvg(222f, 35f) // right stroke of hollow circle (`cx + r = 200 + 22 = 222`)
                onNodeWithText("e:1 r:1 c:1 p:0 s:0").assertExists()

                tapSvg(45f, 124f) // bottom stroke of hollow closed path (`y = 124`)
                onNodeWithText("e:1 r:1 c:1 p:1 s:0").assertExists()

                // 3. Filled control `<ellipse>` DOES trigger at its interior center `(145, 102)`!
                tapSvg(145f, 102f)
                onNodeWithText("e:1 r:1 c:1 p:1 s:1").assertExists()

                // 4. Disabled & stale-event guards remain enforced on stroke-only shapes
                val staleStrokeEvent = dispatched.first()
                liveInteractive = false
                waitForIdle()
                tapSvg(45f, 13f)
                assertEquals(5, dispatched.size)

                val staleRes = surface.dispatch(
                    nodeId = staleStrokeEvent.nodeId,
                    eventName = staleStrokeEvent.eventName,
                    targetFrameRevision = staleStrokeEvent.frameRevision,
                    targetRuntimeEpoch = staleStrokeEvent.runtimeEpoch,
                    arguments = staleStrokeEvent.arguments,
                )
                assertFalse(staleRes.changed)
                assertEquals(listOf("STALE_EVENT"), staleRes.diagnostics.map { it.code })
            }
        }
    }

    @Test
    fun adaptiveCurveStrokeHitTestingHitsNonSubdivisionPointsOnLargeAndScaledCurvesAndRejectsNearbyEmptySpace() {
        SproutEngine.prepare().use { engine ->
            // Part A (`1400x1200` desktop viewport, Density 1f):
            // - Exact P11-3c 1000x1000 cubic `M 0 0 C 0 1000 1000 1000 1000 0` (`strokeWidth={2}`):
            //   hits at t=15/32 `(453.18604f, 747.0703f)`, t=1/32 `(2.8686523f, 90.820312f)`, and non-dyadic t=1/3 `(259.25925f, 666.6667f)`
            //   (which is never a binary De Casteljau split endpoint at any depth!), while rejecting nearby off-stroke `(453.18604f, 740f)`.
            // - Quadratic control `M 0 0 Q 500 900 1000 0` (`strokeWidth={2}`) at non-dyadic t=1/3 `(333.33334f, 400f)` vs off-stroke `(333.33334f, 408f)`.
            // - Multi-subpath open + closed control `M 40 920 L 180 920 M 760 880 L 920 880 L 920 960 L 760 960 Z`:
            //   gap `(450, 920)` and hollow interior `(840, 920)` miss, while open segment `(110, 920)` and closing `Z` edge `(760, 920)` hit!
            runDesktopComposeUiTest(width = 1400, height = 1200) {
                val largeCurvesJsx = """
                    export default function LargeCurveStage() {
                      const [cubic, setCubic] = useSharedState("cubic", 0);
                      const [quad, setQuad] = useSharedState("quad", 0);
                      const [multi, setMulti] = useSharedState("multi", 0);
                      return (
                        <Stack gap="none">
                          <Text>cubic:{cubic} quad:{quad} multi:{multi}</Text>
                          <svg width={1000} height={1000} viewBox="0 0 1000 1000">
                            <path d="M 0 0 C 0 1000 1000 1000 1000 0" fill="none" stroke="#2563eb" strokeWidth={2} onClick={() => setCubic(cubic + 1)} />
                            <path d="M 0 0 Q 500 900 1000 0" fill="none" stroke="#16a34a" strokeWidth={2} onClick={() => setQuad(quad + 1)} />
                            <path d="M 40 920 L 180 920 M 760 880 L 920 880 L 920 960 L 760 960 Z" fill="none" stroke="#d97706" strokeWidth={2} onClick={() => setMulti(multi + 1)} />
                          </svg>
                        </Stack>
                      );
                    }
                """.trimIndent()

                engine.createSurface("adaptive-curves-1000", catalog = RAFT_UI_CATALOG).use { surface ->
                    var liveFrame by mutableStateOf(surface.setSource(1, largeCurvesJsx, finished = true).frame)
                    fun svgTag(): String {
                        val stack = liveFrame.root.single() as TreeNode.Element
                        val svg = stack.children.filterIsInstance<TreeNode.Element>().single { it.type == "svg" }
                        return "sprout-svg:${svg.id}"
                    }

                    setContent {
                        SproutComposeRenderer(
                            frame = liveFrame,
                            onEvent = { ev ->
                                liveFrame = surface.dispatch(
                                    nodeId = ev.nodeId,
                                    eventName = ev.eventName,
                                    targetFrameRevision = ev.frameRevision,
                                    targetRuntimeEpoch = ev.runtimeEpoch,
                                    arguments = ev.arguments,
                                ).frame
                            },
                        )
                    }
                    waitForIdle()

                    fun tapAt(ux: Float, uy: Float) {
                        onNodeWithTag(svgTag()).performTouchInput {
                            click(Offset(width * (ux / 1000f), height * (uy / 1000f)))
                        }
                        waitForIdle()
                    }

                    // 1. Exact P11-3c cubic centerline points:
                    //    - t=15/32 -> (453.18604, 747.0703)
                    //    - t=1/32  -> (94000/32768, 2976000/32768) = (2.86865234375, 90.8203125)
                    //    - t=1/3   -> (7000/27, 18000/27) = (259.25925, 666.6667) (non-dyadic!)
                    tapAt(453.18604f, 747.0703f) // t = 15/32 (missed 16-segment chords by 2.93px!)
                    onNodeWithText("cubic:1 quad:0 multi:0").assertExists()

                    tapAt(10.0f, 90.820312f) // ~7.13px horizontally off t=1/32 -> MUST miss!
                    onNodeWithText("cubic:1 quad:0 multi:0").assertExists()
                    tapAt(2.8686523f, 90.820312f) // exact t = 1/32 (missed 16-segment chords by 2.928px!)
                    onNodeWithText("cubic:2 quad:0 multi:0").assertExists()

                    tapAt(259.25925f, 666.6667f) // t = 1/3 (never a 2^-k binary split endpoint!)
                    onNodeWithText("cubic:3 quad:0 multi:0").assertExists()

                    // Nearby off-stroke negatives (~6.5px away from strokeWidth=2 centerline) MUST miss!
                    tapAt(453.18604f, 740.5f)
                    tapAt(259.25925f, 673.5f)
                    onNodeWithText("cubic:3 quad:0 multi:0").assertExists()

                    // 2. Quadratic curve at non-dyadic t=1/3 `(333.33334f, 400f)` hits; nearby `(333.33334f, 407f)` misses
                    tapAt(333.33334f, 407f)
                    onNodeWithText("cubic:3 quad:0 multi:0").assertExists()
                    tapAt(333.33334f, 400f)
                    onNodeWithText("cubic:3 quad:1 multi:0").assertExists()

                    // 3. Multi-subpath control: jump gap `(450, 920)` and hollow interior `(840, 920)` miss; open & Z-close edges hit
                    tapAt(450f, 920f)
                    tapAt(840f, 920f)
                    onNodeWithText("cubic:3 quad:1 multi:0").assertExists()

                    tapAt(110f, 920f)
                    onNodeWithText("cubic:3 quad:1 multi:1").assertExists()

                    tapAt(760f, 920f)
                    onNodeWithText("cubic:3 quad:1 multi:2").assertExists()
                }
            }

            // Part B (`1800x1600` physical px at HiDPI `Density(2f)` + `<g transform="scale(4)">` magnification):
            // Small user-space cubic `M 0 0 C 0 200 200 200 200 0` magnified 4x inside `800x700` viewBox (= 1600px physical span!):
            // non-dyadic t=1/3 in SVG space `(200 * 7/27 * 4, 200 * 18/27 * 4) = (207.40741f, 533.3333f)` hits, while `5px` away misses.
            runDesktopComposeUiTest(width = 1800, height = 1600) {
                val scaledDenseJsx = """
                    export default function ScaledDenseCurveStage() {
                      const [hits, setHits] = useSharedState("hits", 0);
                      return (
                        <Stack gap="none">
                          <Text>denseHits:{hits}</Text>
                          <svg width={800} height={700} viewBox="0 0 800 700">
                            <g transform="scale(4)">
                              <path d="M 0 0 C 0 200 200 200 200 0" fill="none" stroke="#7c3aed" strokeWidth={0.5} onClick={() => setHits(hits + 1)} />
                            </g>
                          </svg>
                        </Stack>
                      );
                    }
                """.trimIndent()

                engine.createSurface("adaptive-curves-dense-scaled", catalog = RAFT_UI_CATALOG).use { surface ->
                    var liveFrame by mutableStateOf(surface.setSource(1, scaledDenseJsx, finished = true).frame)
                    fun svgTag(): String {
                        val stack = liveFrame.root.single() as TreeNode.Element
                        val svg = stack.children.filterIsInstance<TreeNode.Element>().single { it.type == "svg" }
                        return "sprout-svg:${svg.id}"
                    }

                    setContent {
                        androidx.compose.runtime.CompositionLocalProvider(
                            androidx.compose.ui.platform.LocalDensity provides Density(2f),
                        ) {
                            SproutComposeRenderer(
                                frame = liveFrame,
                                onEvent = { ev ->
                                    liveFrame = surface.dispatch(
                                        nodeId = ev.nodeId,
                                        eventName = ev.eventName,
                                        targetFrameRevision = ev.frameRevision,
                                        targetRuntimeEpoch = ev.runtimeEpoch,
                                        arguments = ev.arguments,
                                    ).frame
                                },
                            )
                        }
                    }
                    waitForIdle()

                    // Off-stroke by 5 user units (= 10 physical px at 2x density) -> misses!
                    onNodeWithTag(svgTag()).performTouchInput {
                        click(Offset(width * (207.40741f / 800f), height * ((533.3333f + 5f) / 700f)))
                    }
                    waitForIdle()
                    onNodeWithText("denseHits:0").assertExists()

                    // Non-dyadic t=1/3 centerline on 4x-scaled + 2x-HiDPI curve -> hits!
                    onNodeWithTag(svgTag()).performTouchInput {
                        click(Offset(width * (207.40741f / 800f), height * (533.3333f / 700f)))
                    }
                    waitForIdle()
                    onNodeWithText("denseHits:1").assertExists()
                }
            }
        }
    }

    @Test
    fun svgExtremeTransformsAndCurveBudgetsFailClosedWithDiagnosticsWhilePreservingNormalSiblings() {
        // 1. Direct white-box budget & invariant checks on `parseSvgPathWithMatrix`:
        // (a) 8 nested `scale(1000000)` (`1e48` scale, valid under validator!) aborts BEFORE subdividing (`visitedSteps == 1` for `M 0 0`).
        var extremeMatrix = PortableV6Spec.Affine2D.IDENTITY
        repeat(8) { extremeMatrix = extremeMatrix.times(PortableV6Spec.Affine2D.scale(1_000_000.0)) }
        val overflowBudget = SvgGeometryBudget()
        val overflowParsed = parseSvgPathWithMatrix(
            d = "M 0 0 C 0 10 10 10 10 0",
            matrix = extremeMatrix,
            fillType = PathFillType.NonZero,
            budget = overflowBudget,
        )
        assertTrue(overflowParsed.failureReason != null, "1e48 scaled curve must fail closed")
        assertTrue(overflowParsed.strokeSegments.isEmpty(), "overflowed curve must not emit NaN/unverified segments")
        assertEquals(1, overflowBudget.visitedSteps, "overflow must be rejected before De Casteljau recursion")
        assertEquals(0, overflowBudget.emittedSegments)

        // (b) Finite screen-space curve (`12,000,000px <= MAX_SAFE_SCREEN_COORD_PX`) that reaches `DEFAULT_MAX_SUBDIV_DEPTH` (12)
        //     with residual chord deviation `0.536px > 0.20px` fails closed instead of accepting the coarse chord.
        val depthBudget = SvgGeometryBudget()
        val depthParsed = parseSvgPathWithMatrix(
            d = "M 0 0 C 0 1000000 1000000 1000000 1000000 0",
            matrix = PortableV6Spec.Affine2D.scale(12.0),
            fillType = PathFillType.NonZero,
            budget = depthBudget,
        )
        assertTrue(
            depthParsed.failureReason?.contains("max subdivision depth") == true,
            "Expected subdivision-depth failure, got: ${depthParsed.failureReason}",
        )
        assertTrue(depthParsed.strokeSegments.isEmpty(), "depth-exhausted curve must not emit unverified coarse chords")
        assertEquals(0, depthBudget.emittedSegments)
        assertTrue(depthBudget.visitedSteps <= DEFAULT_MAX_SUBDIV_DEPTH + 2)

        // (c) Finite curve `900,000px` individually converges below `maxSubdivDepth`, while multiple such curves share
        //     one `SvgGeometryBudget` and fail closed once `DEFAULT_MAX_SVG_FLATTEN_STEPS` / `DEFAULT_MAX_SVG_STROKE_SEGMENTS` is reached.
        val singleLarge = parseSvgPathWithMatrix(
            d = "M 0 0 C 0 900000 900000 900000 900000 0",
            matrix = PortableV6Spec.Affine2D.IDENTITY,
            fillType = PathFillType.NonZero,
            budget = SvgGeometryBudget(),
        )
        assertEquals(null, singleLarge.failureReason, "Single 900,000px cubic should converge cleanly within depth 11")
        assertTrue(singleLarge.strokeSegments.isNotEmpty())

        val sharedBudget = SvgGeometryBudget()
        var sawBudgetFailure = false
        repeat(10) {
            val res = parseSvgPathWithMatrix(
                d = "M 0 0 C 0 900000 900000 900000 900000 0",
                matrix = PortableV6Spec.Affine2D.IDENTITY,
                fillType = PathFillType.NonZero,
                budget = sharedBudget,
            )
            if (res.failureReason != null) sawBudgetFailure = true
        }
        assertTrue(sawBudgetFailure, "Shared SVG budget must reject excess cumulative curve flattening")
        assertTrue(sharedBudget.visitedSteps <= DEFAULT_MAX_SVG_FLATTEN_STEPS)
        assertTrue(sharedBudget.emittedSegments <= DEFAULT_MAX_SVG_STROKE_SEGMENTS)

        // 2. End-to-end validator-accepted guest JSX through `SproutEngine.prepare()` + `SproutComposeRenderer`:
        SproutEngine.prepare().use { engine ->
            // Case A: 8 nested `<g transform="scale(1000000)">` + normal sibling curve
            runDesktopComposeUiTest(width = 1000, height = 1000) {
                val extremeTransformJsx = """
                    export default function ExtremeTransformSvg() {
                      const [bad, setBad] = useSharedState("bad", 0);
                      const [ok, setOk] = useSharedState("ok", 0);
                      return (
                        <Stack gap="none">
                          <Text>extremeBad:{bad} extremeOk:{ok}</Text>
                          <svg width={1000} height={1000} viewBox="0 0 1000 1000">
                            <g transform="scale(1000000)">
                              <g transform="scale(1000000)">
                                <g transform="scale(1000000)">
                                  <g transform="scale(1000000)">
                                    <g transform="scale(1000000)">
                                      <g transform="scale(1000000)">
                                        <g transform="scale(1000000)">
                                          <g transform="scale(1000000)">
                                            <path d="M 0 0 C 0 10 10 10 10 0" fill="none" stroke="#dc2626" strokeWidth={2} onClick={() => setBad(bad + 1)} />
                                          </g>
                                        </g>
                                      </g>
                                    </g>
                                  </g>
                                </g>
                              </g>
                            </g>
                            <path d="M 100 100 Q 500 700 900 100" fill="none" stroke="#16a34a" strokeWidth={2} onClick={() => setOk(ok + 1)} />
                          </svg>
                        </Stack>
                      );
                    }
                """.trimIndent()

                engine.createSurface("p11-3d-extreme-scale", catalog = RAFT_UI_CATALOG).use { surface ->
                    val ready = surface.setSource(1, extremeTransformJsx, finished = true)
                    assertTrue(ready.diagnostics.isEmpty(), "Validator accepts 8 nested scale(1000000) groups: ${ready.diagnostics}")
                    var liveFrame by mutableStateOf(ready.frame)
                    val renderDiagnostics = ArrayList<ProtocolDiagnostic>()
                    fun svgTag(): String {
                        val stack = liveFrame.root.single() as TreeNode.Element
                        val svg = stack.children.filterIsInstance<TreeNode.Element>().single { it.type == "svg" }
                        return "sprout-svg:${svg.id}"
                    }

                    setContent {
                        SproutComposeRenderer(
                            frame = liveFrame,
                            onEvent = { ev ->
                                liveFrame = surface.dispatch(
                                    nodeId = ev.nodeId,
                                    eventName = ev.eventName,
                                    targetFrameRevision = ev.frameRevision,
                                    targetRuntimeEpoch = ev.runtimeEpoch,
                                    arguments = ev.arguments,
                                ).frame
                            },
                            onDiagnostic = { renderDiagnostics.add(it) },
                        )
                    }
                    waitForIdle()

                    assertTrue(
                        renderDiagnostics.any {
                            it.code == "LIMIT_EXCEEDED" && it.phase == "render" && it.origin == DiagnosticOrigin.HOST
                        },
                        "Renderer must emit host LIMIT_EXCEEDED render diagnostic for overflowed <path>, got: $renderDiagnostics",
                    )

                    // Tapping `(1, 1)` near the overflowed path's `(0, 0)` origin must NOT fire `bad`;
                    // tapping `t = 0.5` `(500, 400)` on the normal sibling quadratic MUST fire `ok`!
                    onNodeWithTag(svgTag()).performTouchInput { click(Offset(1f, 1f)) }
                    waitForIdle()
                    onNodeWithText("extremeBad:0 extremeOk:0").assertExists()

                    onNodeWithTag(svgTag()).performTouchInput {
                        click(Offset(width * (500f / 1000f), height * (400f / 1000f)))
                    }
                    waitForIdle()
                    onNodeWithText("extremeBad:0 extremeOk:1").assertExists()
                }
            }

            // Case B: Finite geometry (`scale(12)` * `1,000,000` = `12,000,000px`) hitting `maxSubdivDepth` before `0.25px` flatness,
            //         AND Case C: multiple finite `900,000px` curves exhausting the shared `<svg>` `SvgGeometryBudget`.
            runDesktopComposeUiTest(width = 1000, height = 1000) {
                val depthAndBudgetJsx = """
                    export default function DepthAndBudgetSvg() {
                      const [earlyOk, setEarlyOk] = useSharedState("earlyOk", 0);
                      const [depthBad, setDepthBad] = useSharedState("depthBad", 0);
                      const [lateBad, setLateBad] = useSharedState("lateBad", 0);
                      return (
                        <Stack gap="none">
                          <Text>earlyOk:{earlyOk} depthBad:{depthBad} lateBad:{lateBad}</Text>
                          <svg width={1000} height={1000} viewBox="0 0 1000 1000">
                            <path d="M 100 100 Q 500 700 900 100" fill="none" stroke="#2563eb" strokeWidth={2} onClick={() => setEarlyOk(earlyOk + 1)} />
                            <g transform="scale(12)">
                              <path d="M 0 0 C 0 1000000 1000000 1000000 1000000 0" fill="none" stroke="#dc2626" strokeWidth={0.2} onClick={() => setDepthBad(depthBad + 1)} />
                            </g>
                            <path d="M 0 20 C 0 900000 900000 900000 900000 20 C 900000 900000 0 900000 0 20" fill="none" stroke="#7c3aed" strokeWidth={2} />
                            <path d="M 0 30 C 0 900000 900000 900000 900000 30 C 900000 900000 0 900000 0 30" fill="none" stroke="#7c3aed" strokeWidth={2} />
                            <path d="M 0 40 C 0 900000 900000 900000 900000 40 C 900000 900000 0 900000 0 40" fill="none" stroke="#7c3aed" strokeWidth={2} />
                            <path d="M 0 50 C 0 900000 900000 900000 900000 50 C 900000 900000 0 900000 0 50" fill="none" stroke="#7c3aed" strokeWidth={2} />
                            <path d="M 200 850 Q 500 950 800 850" fill="none" stroke="#d97706" strokeWidth={2} onClick={() => setLateBad(lateBad + 1)} />
                          </svg>
                        </Stack>
                      );
                    }
                """.trimIndent()

                engine.createSurface("p11-3d-depth-and-budget", catalog = RAFT_UI_CATALOG).use { surface ->
                    val ready = surface.setSource(1, depthAndBudgetJsx, finished = true)
                    assertTrue(ready.diagnostics.isEmpty(), "Validator accepts finite large curves: ${ready.diagnostics}")
                    var liveFrame by mutableStateOf(ready.frame)
                    val renderDiagnostics = ArrayList<ProtocolDiagnostic>()
                    fun svgTag(): String {
                        val stack = liveFrame.root.single() as TreeNode.Element
                        val svg = stack.children.filterIsInstance<TreeNode.Element>().single { it.type == "svg" }
                        return "sprout-svg:${svg.id}"
                    }

                    setContent {
                        SproutComposeRenderer(
                            frame = liveFrame,
                            onEvent = { ev ->
                                liveFrame = surface.dispatch(
                                    nodeId = ev.nodeId,
                                    eventName = ev.eventName,
                                    targetFrameRevision = ev.frameRevision,
                                    targetRuntimeEpoch = ev.runtimeEpoch,
                                    arguments = ev.arguments,
                                ).frame
                            },
                            onDiagnostic = { renderDiagnostics.add(it) },
                        )
                    }
                    waitForIdle()

                    assertTrue(
                        renderDiagnostics.any { it.code == "LIMIT_EXCEEDED" && it.message.contains("max subdivision depth") },
                        "Expected LIMIT_EXCEEDED diagnostic for depth-limit curve, got: $renderDiagnostics",
                    )
                    assertTrue(
                        renderDiagnostics.any { it.code == "LIMIT_EXCEEDED" && it.message.contains("budget") },
                        "Expected LIMIT_EXCEEDED diagnostic for shared SVG curve budget exhaustion, got: $renderDiagnostics",
                    )

                    // Depth-exceeded path at `(0, 0)` and post-budget path apex at `(500, 900)` must BOTH fail closed!
                    onNodeWithTag(svgTag()).performTouchInput {
                        click(Offset(1f, 1f))
                    }
                    waitForIdle()
                    onNodeWithTag(svgTag()).performTouchInput {
                        click(Offset(width * (500f / 1000f), height * (900f / 1000f)))
                    }
                    waitForIdle()
                    onNodeWithText("earlyOk:0 depthBad:0 lateBad:0").assertExists()

                    // Early sibling curve rendered before budget exhaustion remains interactive at `(500, 400)`!
                    onNodeWithTag(svgTag()).performTouchInput {
                        click(Offset(width * (500f / 1000f), height * (400f / 1000f)))
                    }
                    waitForIdle()
                    onNodeWithText("earlyOk:1 depthBad:0 lateBad:0").assertExists()
                }
            }
        }
    }

    @Test
    fun multiSvgSurfaceFrameEnforcesAggregateBudgetPreservesRedrawAndRecompositionAndResetsOnNewFrame() {
        // Accepted-input regression for P11-3d frame-wide budget:
        // - SVG #0: normal interactive curve (`M 100 500 Q 500 900 900 500`, apex at `(500, 700)`) with `<clipPath>` & `<mask>`
        // - SVGs #1..#299: 299 sibling `1000x1000` `<svg>`s inside `<Box>`, each containing 10 copies of
        //   `M 0 0 C 0 900000 900000 900000 900000 0`
        // - SVG #300: `1000x400` sibling `<svg>` (top band `y in 0..400`, non-overlapping `(500, 700)`) with 9 `900,000px`
        //   curves + clickable curve `M 100 100 Q 500 300 900 100` (apex at `(500, 200)`).
        // Total > 3,300 element nodes, accepted by `SproutFrameValidator` (`ready.diagnostics.isEmpty()`).
        val multiSvgJsx = """
            export default function MultiSvgBudgetFrame() {
              const [kept, setKept] = useSharedState("kept", 0);
              const [exhausted, setExhausted] = useSharedState("exhausted", 0);
              const heavy299 = Array.from({ length: 299 }, (_, s) => (
                <svg key={"h-" + s} width={1000} height={1000} viewBox="0 0 1000 1000">
                  {Array.from({ length: 10 }, (__, p) => (
                    <path key={p} d="M 0 0 C 0 900000 900000 900000 900000 0" fill="none" stroke="#7c3aed" strokeWidth={2} />
                  ))}
                </svg>
              ));
              return (
                <Box width={1000} height={1000}>
                  <svg width={1000} height={1000} viewBox="0 0 1000 1000">
                    <defs>
                      <clipPath id="keepClip"><rect x={0} y={0} width={1000} height={1000} /></clipPath>
                      <mask id="keepMask"><rect x={0} y={0} width={1000} height={1000} fill="#ffffff" /></mask>
                    </defs>
                    <ellipse
                      cx={500}
                      cy={700}
                      rx={200}
                      ry={60}
                      fill="none"
                      stroke="#16a34a"
                      strokeWidth={3}
                      clipPath="url(#keepClip)"
                      mask="url(#keepMask)"
                      onClick={() => setKept(kept + 1)}
                    />
                  </svg>
                  {heavy299}
                  <svg width={1000} height={400} viewBox="0 0 1000 400">
                    {Array.from({ length: 9 }, (__, p) => (
                      <path key={p} d="M 0 0 C 0 900000 900000 900000 900000 0" fill="none" stroke="#7c3aed" strokeWidth={2} />
                    ))}
                    <path d="M 100 100 Q 500 300 900 100" fill="none" stroke="#dc2626" strokeWidth={3} onClick={() => setExhausted(exhausted + 1)} />
                  </svg>
                </Box>
              );
            }
        """.trimIndent()

        val freshNormalJsx = """
            export default function FreshNormalSvgFrame() {
              const [freshHits, setFreshHits] = useSharedState("freshHits", 0);
              return (
                <Stack gap="none">
                  <Text>freshHits:{freshHits}</Text>
                  <svg width={1000} height={400} viewBox="0 0 1000 400">
                    <path d="M 100 100 Q 500 300 900 100" fill="none" stroke="#2563eb" strokeWidth={3} onClick={() => setFreshHits(freshHits + 1)} />
                  </svg>
                </Stack>
              );
            }
        """.trimIndent()

        SproutEngine.prepare().use { engine ->
            runDesktopComposeUiTest(width = 1200, height = 1200) {
                engine.createSurface("p11-3d-multi-svg-frame", catalog = RAFT_UI_CATALOG).use { surface ->
                    val ready = surface.setSource(1, multiSvgJsx, finished = true)
                    assertTrue(ready.diagnostics.isEmpty(), "Validator must accept 301-SVG Box frame: ${ready.diagnostics}")

                    val boxEl = ready.frame.root.single() as TreeNode.Element
                    val svgNodes = boxEl.children.filterIsInstance<TreeNode.Element>().filter { it.type == "svg" }
                    assertEquals(301, svgNodes.size)
                    val firstSvgId = svgNodes.first().id
                    val lastSvgId = svgNodes.last().id
                    val lastClickablePathId = svgNodes.last().children.filterIsInstance<TreeNode.Element>().last().id

                    var liveFrame by mutableStateOf(ready.frame)
                    var hostTick by mutableStateOf(0)
                    var hostInteractive by mutableStateOf(true)
                    var hostTextColor by mutableStateOf(Color(0xFF1F2933))
                    var containerWidthDp by mutableStateOf(1040)
                    var forwardToGuest by mutableStateOf(false)
                    val dispatchedNodeIds = ArrayList<String>()
                    val renderDiagnostics = ArrayList<ProtocolDiagnostic>()
                    var observedLedger: FrameSvgGeometryLedger? = null

                    setContent {
                        androidx.compose.runtime.CompositionLocalProvider(
                            LocalSproutFrameSvgLedgerObserver provides { observedLedger = it },
                            LocalSproutTextStyle provides androidx.compose.ui.text.TextStyle(color = hostTextColor),
                        ) {
                            androidx.compose.foundation.layout.Box(
                                modifier = androidx.compose.ui.Modifier.width(androidx.compose.ui.unit.Dp(containerWidthDp.toFloat())),
                            ) {
                                SproutHostFrame(
                                    frame = liveFrame,
                                    provenanceLabel = "Host tick $hostTick",
                                    interactionEnabled = hostInteractive,
                                    onEvent = { ev ->
                                        dispatchedNodeIds.add(ev.nodeId)
                                        if (forwardToGuest) {
                                            liveFrame = surface.dispatch(
                                                nodeId = ev.nodeId,
                                                eventName = ev.eventName,
                                                targetFrameRevision = ev.frameRevision,
                                                targetRuntimeEpoch = ev.runtimeEpoch,
                                                arguments = ev.arguments,
                                            ).frame
                                        }
                                    },
                                    onDiagnostic = { renderDiagnostics.add(it) },
                                )
                            }
                        }
                    }
                    waitForIdle()

                    val frame1Ledger = checkNotNull(observedLedger)
                    val stepsAfterInitialDraw = frame1Ledger.cumulativeStepsExecuted
                    // 1. Aggregate bound across all 301 SVGs (3,000+ curves + clipPath + mask):
                    assertTrue(
                        stepsAfterInitialDraw <= DEFAULT_MAX_SVG_FLATTEN_STEPS,
                        "Expected frame steps <= $DEFAULT_MAX_SVG_FLATTEN_STEPS across 301 SVGs, got $stepsAfterInitialDraw",
                    )
                    assertTrue(
                        frame1Ledger.activeRetainedSegments <= DEFAULT_MAX_SVG_STROKE_SEGMENTS,
                        "Expected retained frame segments <= $DEFAULT_MAX_SVG_STROKE_SEGMENTS, got ${frame1Ledger.activeRetainedSegments}",
                    )
                    assertTrue(
                        renderDiagnostics.any {
                            it.code == "LIMIT_EXCEEDED" && it.phase == "render" && it.nodeId == lastClickablePathId
                        },
                        "Exhausted SVG #300 path ($lastClickablePathId) must emit host LIMIT_EXCEEDED render diagnostic",
                    )

                    // Exhausted SVG #300 curve at `(500, 200)` must NOT dispatch; retained SVG #0 ellipse outline at `(500, 760)` MUST dispatch!
                    onNodeWithTag("sprout-svg:$lastSvgId").performTouchInput {
                        click(Offset(width * (500f / 1000f), height * (200f / 400f)))
                    }
                    waitForIdle()
                    assertEquals(0, dispatchedNodeIds.size, "Exhausted SVG #300 must skip hit registration")

                    onNodeWithTag("sprout-svg:$firstSvgId").performTouchInput {
                        val u = kotlin.math.min(width / 1000f, height / 1000f)
                        val ox = (width - 1000f * u) * 0.5f
                        val oy = (height - 1000f * u) * 0.5f
                        click(Offset(ox + 500f * u, oy + 760f * u))
                    }
                    waitForIdle()
                    assertEquals(1, dispatchedNodeIds.size, "Retained SVG #0 target must remain interactive")

                    // 2. Unrelated parent recomposition (`provenanceLabel` changes while `liveFrame` is unchanged):
                    hostTick = 1
                    waitForIdle()
                    hostTick = 2
                    waitForIdle()
                    assertTrue(observedLedger === frame1Ledger, "Unrelated recomposition must keep the same frame ledger")
                    assertEquals(stepsAfterInitialDraw, frame1Ledger.cumulativeStepsExecuted)

                    onNodeWithTag("sprout-svg:$firstSvgId").performTouchInput {
                        val u = kotlin.math.min(width / 1000f, height / 1000f)
                        val ox = (width - 1000f * u) * 0.5f
                        val oy = (height - 1000f * u) * 0.5f
                        click(Offset(ox + 500f * u, oy + 760f * u))
                    }
                    waitForIdle()
                    assertEquals(2, dispatchedNodeIds.size, "Retained SVG #0 must stay interactive after unrelated recompositions")

                    // 3. Unchanged-frame Canvas redraw (toggling `interactionEnabled` + changing ambient `LocalSproutTextStyle`
                    //    forces all 301 `RenderPortableSvg` `Canvas` `onDraw` blocks to re-execute on the exact same
                    //    `SurfaceFrame` and viewport size):
                    hostInteractive = false
                    waitForIdle()
                    hostInteractive = true
                    hostTextColor = Color(0xFF0F172A)
                    waitForIdle()
                    assertEquals(301, frame1Ledger.cacheHitCount, "All 301 unchanged-frame Canvas repaints must replay cached SVG geometry")
                    assertEquals(
                        stepsAfterInitialDraw,
                        frame1Ledger.cumulativeStepsExecuted,
                        "Unchanged-frame Canvas repaint must not consume additional frame flatten steps",
                    )

                    onNodeWithTag("sprout-svg:$lastSvgId").performTouchInput {
                        click(Offset(width * (500f / 1000f), height * (200f / 400f)))
                    }
                    waitForIdle()
                    assertEquals(2, dispatchedNodeIds.size, "Exhausted SVG #300 must remain non-clickable after unchanged-frame redraw")

                    onNodeWithTag("sprout-svg:$firstSvgId").performTouchInput {
                        val u = kotlin.math.min(width / 1000f, height / 1000f)
                        val ox = (width - 1000f * u) * 0.5f
                        val oy = (height - 1000f * u) * 0.5f
                        click(Offset(ox + 500f * u, oy + 760f * u))
                    }
                    waitForIdle()
                    assertEquals(3, dispatchedNodeIds.size, "Retained SVG #0 must NOT lose valid content on unchanged-frame redraw!")

                    // 4. Same-frame container resize (`1040.dp -> 920.dp` shrinks `<svg>` Canvas width while `frameRevision` stays 1):
                    containerWidthDp = 920
                    waitForIdle()
                    assertTrue(
                        frame1Ledger.activeConsumedSteps <= DEFAULT_MAX_SVG_FLATTEN_STEPS,
                        "Same-frame resize must preserve aggregate consumed step cap, got ${frame1Ledger.activeConsumedSteps}",
                    )
                    assertTrue(
                        frame1Ledger.cumulativeStepsExecuted <= 2 * DEFAULT_MAX_SVG_FLATTEN_STEPS,
                        "Same-frame resize across 301 SVGs must not re-open budget for exhausted SVGs, got ${frame1Ledger.cumulativeStepsExecuted}",
                    )
                    assertTrue(
                        frame1Ledger.activeRetainedSegments <= DEFAULT_MAX_SVG_STROKE_SEGMENTS,
                        "Same-frame resize must preserve aggregate retained segment cap",
                    )
                    onNodeWithTag("sprout-svg:$firstSvgId").performTouchInput {
                        val u = kotlin.math.min(width / 1000f, height / 1000f)
                        val ox = (width - 1000f * u) * 0.5f
                        val oy = (height - 1000f * u) * 0.5f
                        click(Offset(ox + 500f * u, oy + 760f * u))
                    }
                    waitForIdle()
                    assertEquals(4, dispatchedNodeIds.size, "Retained SVG #0 must remain interactive after same-frame resize")

                    // 5. New-frame reset (`setSource(2, ...)` advances `frameRevision` and resets the frame geometry ledger):
                    renderDiagnostics.clear()
                    dispatchedNodeIds.clear()
                    containerWidthDp = 1040
                    forwardToGuest = true
                    val freshReady = surface.setSource(2, freshNormalJsx, finished = true)
                    assertTrue(freshReady.diagnostics.isEmpty())
                    liveFrame = freshReady.frame
                    waitForIdle()

                    val frame2Ledger = checkNotNull(observedLedger)
                    assertTrue(frame2Ledger !== frame1Ledger, "Advancing to a new SurfaceFrame must create a fresh ledger")
                    assertTrue(renderDiagnostics.isEmpty(), "New frame must have a fresh budget with zero LIMIT_EXCEEDED diagnostics: $renderDiagnostics")

                    val freshStack = liveFrame.root.single() as TreeNode.Element
                    val freshSvgId = freshStack.children.filterIsInstance<TreeNode.Element>().single { it.type == "svg" }.id
                    onNodeWithTag("sprout-svg:$freshSvgId").performTouchInput {
                        click(Offset(width * (500f / 1000f), height * (200f / 400f)))
                    }
                    waitForIdle()
                    onNodeWithText("freshHits:1").assertExists()
                }
            }
        }
    }

    @Test
    fun svgDefsLinearAndRadialGradientsPaintAndHitTestHollowEvenOddRing() {
        val defsGradientJsx = """
            export default function CloudPhoneSvgDefsRepro() {
              const [hit, setHit] = useState("none");
              return (
                <Stack gap="sm">
                  <svg width={260} height={120} viewBox="0 0 260 120">
                    <defs>
                      <linearGradient id="ringGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                        <stop offset="0%" stopColor="#2563eb" />
                        <stop offset="100%" stopColor="#7c3aed" />
                      </linearGradient>
                      <radialGradient id="radGrad" cx="50%" cy="50%" r="50%">
                        <stop offset={0} stopColor="#10b981" />
                        <stop offset={1} stopColor="#047857" />
                      </radialGradient>
                    </defs>
                    <rect
                      x={4}
                      y={4}
                      width={252}
                      height={112}
                      fill="#ffffff"
                      onClick={() => setHit("backdrop-hole")}
                    />
                    <path
                      d="M 70 15 A 45 45 0 1 0 70 105 A 45 45 0 1 0 70 15 Z M 70 38 A 22 22 0 1 1 70 82 A 22 22 0 1 1 70 38 Z"
                      fill="url(#ringGrad)"
                      fillRule="evenodd"
                      onClick={() => setHit("hollow-ring")}
                    />
                    <circle
                      cx={195}
                      cy={60}
                      r={28}
                      fill="url(#radGrad)"
                      onClick={() => setHit("radial-circle")}
                    />
                  </svg>
                  <Text>hit:{hit}</Text>
                </Stack>
              );
            }
        """.trimIndent()

        SproutEngine.prepare().use { engine ->
            runDesktopComposeUiTest(width = 600, height = 400) {
                engine.createSurface("defs-grad-repro", catalog = RAFT_UI_CATALOG).use { surface ->
                    val ready = surface.setSource(1, defsGradientJsx, finished = true)
                    assertTrue(ready.diagnostics.isEmpty(), "Expected zero diagnostics for <defs> linearGradient + radialGradient, got ${ready.diagnostics}")
                    var liveFrame by mutableStateOf(ready.frame)
                    setContent {
                        SproutHostFrame(
                            frame = liveFrame,
                            onEvent = { ev ->
                                liveFrame = surface.dispatch(
                                    nodeId = ev.nodeId,
                                    eventName = ev.eventName,
                                    targetFrameRevision = ev.frameRevision,
                                    targetRuntimeEpoch = ev.runtimeEpoch,
                                    arguments = ev.arguments,
                                ).frame
                            },
                        )
                    }
                    waitForIdle()

                    val stackEl = liveFrame.root.single() as TreeNode.Element
                    val svgId = stackEl.children.filterIsInstance<TreeNode.Element>().single { it.type == "svg" }.id

                    // 0. Pixel-level proof that <defs><linearGradient> and <defs><radialGradient> actually paint interpolated colors (not white/fallback):
                    val svgPixels = onNodeWithTag("sprout-svg:$svgId").captureToImage().toPixelMap()
                    fun sampleRgb(vx: Float, vy: Float): Triple<Int, Int, Int> {
                        val px = ((vx / 260f) * svgPixels.width).toInt().coerceIn(0, svgPixels.width - 1)
                        val py = ((vy / 120f) * svgPixels.height).toInt().coerceIn(0, svgPixels.height - 1)
                        val c = svgPixels[px, py]
                        return Triple((c.red * 255f).toInt(), (c.green * 255f).toInt(), (c.blue * 255f).toInt())
                    }
                    val (holeR, holeG, holeB) = sampleRgb(70f, 60f)
                    assertTrue(holeR > 245 && holeG > 245 && holeB > 245, "Center hole (70,60) must show white backdrop, got rgb($holeR,$holeG,$holeB)")
                    val (ringTopLeftR, ringTopLeftG, ringTopLeftB) = sampleRgb(45f, 35f)
                    val (ringBottomRightR, ringBottomRightG, ringBottomRightB) = sampleRgb(95f, 85f)
                    assertTrue(ringTopLeftB > 180 && ringBottomRightB > 180, "Ring body must paint blue/purple linearGradient (#2563eb -> #7c3aed), got topLeft=($ringTopLeftR,$ringTopLeftG,$ringTopLeftB) bottomRight=($ringBottomRightR,$ringBottomRightG,$ringBottomRightB)")
                    assertTrue(
                        ringBottomRightR > ringTopLeftR && ringTopLeftG > ringBottomRightG,
                        "Linear gradient must interpolate diagonally from #2563eb (lower R, higher G) at (45,35) to #7c3aed (higher R, lower G) at (95,85), got topLeft=($ringTopLeftR,$ringTopLeftG,$ringTopLeftB) bottomRight=($ringBottomRightR,$ringBottomRightG,$ringBottomRightB)",
                    )
                    val (radCenterR, radCenterG, radCenterB) = sampleRgb(195f, 60f)
                    val (radEdgeR, radEdgeG, radEdgeB) = sampleRgb(218f, 60f)
                    assertTrue(radCenterG > radCenterR && radCenterG > 140, "Radial gradient center must paint bright emerald (#10b981), got rgb($radCenterR,$radCenterG,$radCenterB)")
                    assertTrue(radEdgeG > radEdgeR && radCenterG > radEdgeG, "Radial gradient must interpolate from brighter center (#10b981) to darker edge (#047857), centerG=$radCenterG edgeG=$radEdgeG")

                    // 1. Center hole (70, 60) falls through the evenodd hole to backdrop-hole:
                    onNodeWithTag("sprout-svg:$svgId").performTouchInput {
                        click(Offset(width * (70f / 260f), height * (60f / 120f)))
                    }
                    waitForIdle()
                    onNodeWithText("hit:backdrop-hole").assertExists()

                    // 2. Ring body (70, 26) — painted via <defs><linearGradient id="ringGrad"> — hits hollow-ring!
                    onNodeWithTag("sprout-svg:$svgId").performTouchInput {
                        click(Offset(width * (70f / 260f), height * (26f / 120f)))
                    }
                    waitForIdle()
                    onNodeWithText("hit:hollow-ring").assertExists()

                    // 3. Portable <circle fill="url(#radGrad)"> — painted via <defs><radialGradient id="radGrad"> — hits radial-circle!
                    onNodeWithTag("sprout-svg:$svgId").performTouchInput {
                        click(Offset(width * (195f / 260f), height * (60f / 120f)))
                    }
                    waitForIdle()
                    onNodeWithText("hit:radial-circle").assertExists()
                }
            }
        }
    }

    @Test
    fun localSproutThemeSwitchesLightAndDarkWithoutRerunningGuestSurface() {
        SproutEngine.prepare().use { engine ->
            val jsx = """
                export default function ThemedCard() {
                  return (
                    <Card>
                      <CardHeader><CardTitle>Theme Parity</CardTitle></CardHeader>
                      <CardContent>
                        <Text>Body copy</Text>
                        <Button variant="outline">Allow access</Button>
                      </CardContent>
                    </Card>
                  );
                }
            """.trimIndent()
            engine.createSurface("theme-switch", catalog = RAFT_UI_CATALOG).use { surface ->
                val ready = surface.setSource(1, jsx, finished = true)
                assertTrue(ready.diagnostics.isEmpty(), "Unexpected diagnostics: ${ready.diagnostics}")
                val frozenFrame = ready.frame

                var currentTheme by mutableStateOf(lightSproutTheme())
                val (lightImg, darkImg) = ImageComposeScene(400, 240, Density(1f)) {
                    CompositionLocalProvider(LocalSproutTheme provides currentTheme) {
                        SproutHostFrame(frame = frozenFrame, provenanceLabel = "Theme Check")
                    }
                }.use { scene ->
                    val light = scene.render()
                    currentTheme = darkSproutTheme()
                    Snapshot.sendApplyNotifications()
                    val dark = scene.render()
                    light to dark
                }

                // Sample a top host provenance bar pixel: light slate in light theme, dark slate in dark theme,
                // using the exact same `frozenFrame` (zero QuickJS re-execution).
                val lightBmp = Bitmap.makeFromImage(lightImg)
                val darkBmp = Bitmap.makeFromImage(darkImg)
                val lightPx = lightBmp.getColor(200, 12)
                val darkPx = darkBmp.getColor(200, 12)
                val lightLuma = ((lightPx ushr 16) and 0xFF) + ((lightPx ushr 8) and 0xFF) + (lightPx and 0xFF)
                val darkLuma = ((darkPx ushr 16) and 0xFF) + ((darkPx ushr 8) and 0xFF) + (darkPx and 0xFF)
                assertTrue(lightLuma > 650, "Expected bright light provenance pixel, got luma=$lightLuma")
                assertTrue(darkLuma < 180, "Expected dark provenance pixel after switching LocalSproutTheme, got luma=$darkLuma")
                assertEquals(ready.frame.frameRevision, frozenFrame.frameRevision)
                assertEquals(ready.frame.runtimeEpoch, frozenFrame.runtimeEpoch)
            }
        }
    }

    @Test
    fun sproutReadOnlyRendererDisablesAllInteractionsAndLinks() = runComposeUiTest {
        SproutEngine.prepare().use { engine ->
            val jsx = """
                export default function ActionCard() {
                  const [n, setN] = useSharedState("n", 0);
                  return (
                    <Card>
                      <CardHeader><CardTitle>Frozen Snapshot</CardTitle></CardHeader>
                      <CardContent>
                        <Text>count:{n}</Text>
                        <Button key="b1" variant="outline" onClick={() => setN(n + 1)}>Approve</Button>
                        <Checkbox key="c1" checked={false} label="Confirm" onCheckedChange={() => setN(n + 1)} />
                        <Input key="i1" value="locked" onChange={() => setN(n + 1)} />
                        <Link href="https://raft.build/docs">Open docs</Link>
                      </CardContent>
                    </Card>
                  );
                }
            """.trimIndent()
            engine.createSurface("readonly-card", catalog = RAFT_UI_CATALOG).use { surface ->
                val ready = surface.setSource(1, jsx, finished = true)
                assertTrue(ready.diagnostics.isEmpty(), "Unexpected diagnostics: ${ready.diagnostics}")
                val frame = ready.frame

                setContent {
                    SproutReadOnlyRenderer(frame = frame)
                }
                waitForIdle()

                onNodeWithTag("sprout-readonly-renderer:readonly-card").assertExists()
                onNodeWithText("Frozen Snapshot").assertExists()
                onNodeWithText("Approve").performClick()
                onNodeWithText("Confirm").performClick()
                onNodeWithText("Open docs").performClick()
                waitForIdle()
                onNodeWithText("count:0").assertExists()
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
