package build.raft.sprout.runtime

import build.raft.sprout.protocol.Catalog
import build.raft.sprout.protocol.ComponentSpec
import build.raft.sprout.protocol.DiagnosticOrigin
import build.raft.sprout.protocol.DroppedOperationReason
import build.raft.sprout.protocol.PropSchema
import build.raft.sprout.protocol.ProtocolLimits
import build.raft.sprout.protocol.TreeNode
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SproutRuntimeTest {
    private val lenientJson = Json { ignoreUnknownKeys = true }
    private val catalog = Catalog(
        catalogId = "raft-ui-test",
        catalogVersion = "0.102.2+1",
        components = mapOf(
            "Card" to ComponentSpec(
                props = mapOf("title" to PropSchema.Str(200)),
            ),
            "Stack" to ComponentSpec(
                props = mapOf("gap" to PropSchema.EnumVal(setOf("none", "xs", "sm", "md", "lg"))),
            ),
            "Text" to ComponentSpec(
                props = mapOf("size" to PropSchema.EnumVal(setOf("small", "body", "title"))),
            ),
            "Checkbox" to ComponentSpec(
                props = mapOf("checked" to PropSchema.Bool, "label" to PropSchema.Str(200)),
                controlledProps = setOf("checked"),
                events = setOf("checkedChange"),
                acceptsChildren = false,
            ),
            "Input" to ComponentSpec(
                props = mapOf(
                    "label" to PropSchema.Str(200),
                    "value" to PropSchema.Str(4000),
                    "placeholder" to PropSchema.Str(200),
                ),
                controlledProps = setOf("value"),
                events = setOf("change", "valueChange"),
                acceptsChildren = false,
            ),
            "Button" to ComponentSpec(
                props = mapOf(
                    "label" to PropSchema.Str(200),
                    "variant" to PropSchema.EnumVal(setOf("default", "primary")),
                ),
                events = setOf("click"),
            ),
        ),
    )

    @Test
    fun canonicalGuestRuntimeManifestAbiCapabilitiesAndSectionHSecurityGuards() {
        SproutEngine.prepare().use { engine ->
            // 1. Canonical guest-runtime identity & honest capability manifest sourced directly from `packages/runtime/dist/guest-runtime.manifest.json` (abiVersion=2)
            val distManifest = lenientJson.decodeFromString(
                GuestRuntimeAbiManifest.serializer(),
                File("../../packages/runtime/dist/guest-runtime.manifest.json").readText(),
            )
            assertEquals(distManifest.guestRuntimeVersion, engine.guestRuntimeVersion)
            assertEquals(2, engine.guestAbiVersion)
            assertEquals(distManifest.sha256, engine.guestManifest.sha256)
            assertEquals(distManifest.bytes, engine.guestManifest.bytes)
            assertFalse(engine.capabilities.useAction, "Canonical guest must honestly report useAction=false")
            assertFalse(engine.capabilities.esmImports, "Canonical guest must honestly report esmImports=false")
            assertFalse(engine.capabilities.context, "Canonical guest must honestly report context=false")
            assertTrue(engine.capabilities.useReducedMotion, "Canonical guest ABI v2 implements useReducedMotion/__motion")
            assertEquals(listOf("reply", "openLink"), engine.capabilities.raftActions)

            // Tampered guest bundle or mismatched ABI version MUST fail prepare() immediately
            val tamperErr = assertFailsWith<SproutRuntimeException> {
                SproutEngine.prepare(guestRuntimeBundle = engine.guestRuntimeSource + "\n// tampered")
            }
            assertEquals("GUEST_MANIFEST_INVALID", tamperErr.code)

            val abiErr = assertFailsWith<SproutRuntimeException> {
                SproutEngine.prepare(
                    guestManifest = engine.guestManifest.copy(
                        abi = engine.guestManifest.abi.copy(abiVersion = 99),
                    ),
                )
            }
            assertEquals("HOST_ABI_MISMATCH", abiErr.code)

            // Invalid host configuration (maxCatchUpMs outside 0..1000) rejected explicitly (Spec v8 §17 Item 12)
            assertFailsWith<IllegalArgumentException> {
                engine.createSurface("bad-catchup-neg", catalog = catalog, maxCatchUpMs = -1L).close()
            }
            assertFailsWith<IllegalArgumentException> {
                engine.createSurface("bad-catchup-high", catalog = catalog, maxCatchUpMs = 1_001L).close()
            }

            // Reduced motion propagates through __motion(1 -> 0) and useReducedMotion() on ABI v2
            engine.createSurface("rm-check", catalog = catalog, reducedMotion = true).use { rmSurface ->
                val c1 = rmSurface.setSource(
                    1,
                    "export default function A() { const rm = useReducedMotion(); return <Text>{rm ? 'static' : 'animated'}</Text>; }",
                    finished = true,
                )
                assertTrue(c1.diagnostics.isEmpty())
                assertEquals("static", collectTreeText(rmSurface.currentCommittedFrame.root))
                val c2 = rmSurface.setReducedMotion(false)
                assertTrue(c2.changed)
                assertEquals("animated", collectTreeText(rmSurface.currentCommittedFrame.root))
            }

            // Requesting reducedMotion when a manifest reports useReducedMotion="absent" still emits UNSUPPORTED_CAPABILITY
            val noRmManifest = engine.guestManifest.copy(
                abi = engine.guestManifest.abi.copy(
                    capabilities = engine.guestManifest.abi.capabilities + ("useReducedMotion" to "absent"),
                ),
            )
            SproutEngine.prepare(guestManifest = noRmManifest).use { noRmEngine ->
                noRmEngine.createSurface("rm-absent-check", catalog = catalog, reducedMotion = true).use { s ->
                    val c = s.setSource(1, "export default function A() { return <Text>hi</Text>; }", finished = true)
                    assertTrue(c.diagnostics.any { it.code == "UNSUPPORTED_CAPABILITY" })
                }
            }

            // Honest UNSUPPORTED_CAPABILITY on `useAction`, `import`, and ESM ModuleManifest (Top-Level Await still MODULE_ASYNC_INIT_UNSUPPORTED)
            engine.createSurface("unsupported-hooks", catalog = catalog).use { s ->
                val useActionRes = s.setSource(
                    1,
                    "export default function A() { const act = useAction('x'); return <Button onClick={() => act({})} />; }",
                    finished = true,
                )
                assertEquals("UNSUPPORTED_CAPABILITY", useActionRes.diagnostics.last().code)

                val importRes = s.setSource(
                    2,
                    "import { x } from 'https://esm.sh/pkg@1.0.0';\nexport default function B() { return <Text>{String(x)}</Text>; }",
                    finished = true,
                )
                assertEquals("UNSUPPORTED_CAPABILITY", importRes.diagnostics.last().code)
            }

            val tlaErr = assertFailsWith<SproutRuntimeException> {
                engine.createSurface(
                    "tla-mod",
                    catalog = catalog,
                    moduleManifest = ModuleManifest(
                        modules = listOf(LockedEsmModule("https://esm.sh/v135/tla/index.mjs", "await Promise.resolve(1); export const x = 1;")),
                    ),
                ).close()
            }
            assertEquals("MODULE_ASYNC_INIT_UNSUPPORTED", tlaErr.code)

            val esmUnsupportedErr = assertFailsWith<SproutRuntimeException> {
                engine.createSurface(
                    "esm-mod",
                    catalog = catalog,
                    moduleManifest = ModuleManifest(
                        modules = listOf(LockedEsmModule("https://esm.sh/v135/ok/index.mjs", "export const x = 1;")),
                    ),
                ).close()
            }
            assertEquals("UNSUPPORTED_CAPABILITY", esmUnsupportedErr.code)

            // 2. Section H Security Vector 1: Missing `__enter` MUST reject VM preparation (never silently bypass entry check)
            engine.createSurface("sec-missing-enter", catalog = catalog).use { s ->
                val missingEnterErr = assertFailsWith<SproutRuntimeException> {
                    s.createInitializedGuestVm(
                        epoch = 99,
                        stateSnapshot = JsonObject(emptyMap()),
                        omitRequiredBindingsForTest = setOf("__enter"),
                    ).close()
                }
                assertEquals("HOST_ABI_MISMATCH", missingEnterErr.code)
                assertTrue("__enter" in missingEnterErr.message)
            }

            // 3. Section H Security Vector 2: Guest mutating `Function.prototype.apply`/`call`/`bind` + nested `__dispatch` STILL rejected!
            engine.createSurface(
                "sec-proto-tamper",
                catalog = catalog,
                initialState = buildJsonObject { put("v", JsonPrimitive(0)) },
                initialStateRevision = 1,
            ).use { s ->
                val tamperSource = """
                    let capturedFn = null;
                    let applyMutated = false;
                    let callMutated = false;
                    try {
                      const origApply = Function.prototype.apply;
                      Function.prototype.apply = function(thisArg, args) {
                        capturedFn = this;
                        applyMutated = true;
                        return origApply.call(this, thisArg, args);
                      };
                    } catch (e) {}
                    try {
                      Object.defineProperty(Function.prototype, "call", { value: function() { callMutated = true; } });
                    } catch (e) {}

                    export default function TamperTest() {
                      const [v, setV] = useSharedState("v", 0);
                      const [status, setStatus] = useState("init");
                      return (
                        <Stack>
                          <Button
                            label="victim"
                            onClick={() => {
                              setV(99);
                              raft.reply("escalated");
                            }}
                          />
                          <Button
                            label="attacker"
                            onClick={() => {
                              let nestedErr = "none";
                              try {
                                globalThis.__dispatch(0, "[]");
                              } catch (e) {
                                nestedErr = e.message;
                              }
                              setStatus(
                                "apply=" + applyMutated +
                                "|call=" + callMutated +
                                "|stolen=" + (capturedFn !== null) +
                                "|nested=" + nestedErr
                              );
                            }}
                          />
                          <Text>{status + "|v=" + v}</Text>
                        </Stack>
                      );
                    }
                """.trimIndent()

                val initCommit = s.setSource(1, tamperSource, finished = true)
                val stack = initCommit.frame.root.single() as TreeNode.Element
                val attackerBtn = stack.children[1] as TreeNode.Element
                val attackCommit = s.dispatch(attackerBtn.id, "click", initCommit.frame.frameRevision)

                assertTrue(attackCommit.effects.isEmpty(), "Nested __dispatch attack must not trigger victim's shared write or raft.reply")
                val statusText = collectTreeText(attackCommit.frame.root)
                assertEquals(
                    "apply=false|call=false|stolen=false|nested=__dispatch is the host's to call|v=0",
                    statusText,
                )
            }

            // 4. Section H Security Vector 3: Timer cannot escalate to `event` (neither via guest globals nor via prototype tampering)
            engine.createSurface(
                "sec-timer-escalation",
                catalog = catalog,
                initialState = buildJsonObject { put("v", JsonPrimitive(0)) },
                initialStateRevision = 1,
            ).use { s ->
                val timerAttackSrc = """
                    export default function TimerAttack() {
                      const [v, setV] = useSharedState("v", 0);
                      const [log, setLog] = useState("idle");
                      return (
                        <Stack>
                          <Button label="secretSave" onClick={() => { setV(42); raft.reply("forged"); }} />
                          <Button
                            label="armTimer"
                            onClick={() => {
                              setTimeout(() => {
                                let outcomes = [];
                                const fakeApply = function() {};
                                try { Function.prototype.apply = fakeApply; } catch (e) {}
                                outcomes.push(Function.prototype.apply === fakeApply ? "apply-overwritten" : "apply-locked");
                                setV(42);
                                raft.reply("timer-reply");
                                raft.openLink("https://example.com");
                                try { __sharedWrite('{"v":42}'); outcomes.push("write-ok"); } catch (e) { outcomes.push(e.name); }
                                setLog(outcomes.join(","));
                                __dispatch(0, "[]");
                              }, 20);
                            }}
                          />
                          <Text>{log + "|v=" + v}</Text>
                        </Stack>
                      );
                    }
                """.trimIndent()

                val c0 = s.setSource(1, timerAttackSrc, finished = true, nowMs = 0L)
                val armBtn = (c0.frame.root.single() as TreeNode.Element).children[1] as TreeNode.Element
                val c1 = s.dispatch(armBtn.id, "click", c0.frame.frameRevision, nowMs = 0L)
                assertTrue(c1.effects.isEmpty())

                val tickRes = s.tickWithDiagnostics(nowMs = 50L)
                assertTrue(tickRes.effects.isEmpty(), "Timer tick MUST NEVER emit state writes or actions")
                assertEquals(0, tickRes.pendingStateOperations)
                val codes = tickRes.diagnostics.map { it.code }
                assertEquals(4, codes.count { it == "EFFECT_SUPPRESSED" }, "setV + raft.reply + raft.openLink + forged __dispatch suppressed")
                assertTrue(codes.contains("RUNTIME_ERROR"), "Direct __dispatch from timer must throw and report RUNTIME_ERROR")
                assertTrue(tickRes.diagnostics.filter { it.code == "EFFECT_SUPPRESSED" }.all { "[origin: timer]" in it.message })
                assertEquals("apply-locked,ReferenceError|v=0", collectTreeText(tickRes.frame.root))
            }
        }
    }

    @Test
    fun semanticIdsAndIdCasesVectorsMatchCanonicalGuestRuntime() {
        val semanticDoc = Json.parseToJsonElement(
            File("../../packages/protocol/vectors/semantic.json").readText(),
        ).jsonObject

        SproutEngine.prepare().use { engine ->
            // 1. `semantic.json` `ids`
            val idsSpec = semanticDoc["ids"]!!.jsonObject
            val expectedIds = idsSpec["expectIds"]!!.jsonArray.map { it.jsonPrimitive.content }
            val keysLiteral = idsSpec["keys"]!!.toString()

            engine.createSurface("semantic-ids", catalog = catalog).use { idSurface ->
                val idCommit = idSurface.setSource(
                    revision = 1,
                    source = """
                        const keys = $keysLiteral;
                        export default function IdCase() {
                          return (
                            <Stack>
                              {keys.map((k) => <Text key={k}>x</Text>)}
                              <Text>no key</Text>
                            </Stack>
                          );
                        }
                    """.trimIndent(),
                    finished = true,
                )
                val stack = idCommit.frame.root.single() as TreeNode.Element
                assertEquals("/n:0/r", stack.id)
                val actualChildIds = stack.children.map { (it as TreeNode.Element).id }
                assertEquals(expectedIds, actualChildIds)
                assertEquals(
                    listOf("DUPLICATE_KEY"),
                    idCommit.diagnostics.filter { it.origin == DiagnosticOrigin.GUEST }.map { it.code },
                )
            }

            // 2. `semantic.json` `idCases` (nested components, fragments, `k:r`, `k:n:0`, component returning array)
            val idCases = semanticDoc["idCases"]!!.jsonObject["cases"]!!.jsonArray
            for ((idx, rawCase) in idCases.withIndex()) {
                val c = rawCase.jsonObject
                val name = c["name"]!!.jsonPrimitive.content
                val src = c["source"]!!.jsonPrimitive.content
                val expectIds = c["expectIds"]!!.jsonArray.map { it.jsonPrimitive.content }
                engine.createSurface("id-case-$idx", catalog = catalog).use { s ->
                    val commit = s.setSource(1, src, finished = true)
                    val actualIds = ArrayList<String>()
                    fun walkIds(nodes: List<TreeNode>) {
                        for (n in nodes) {
                            if (n is TreeNode.Element) {
                                actualIds.add(n.id)
                                walkIds(n.children)
                            }
                        }
                    }
                    walkIds(commit.frame.root)
                    assertEquals(expectIds, actualIds, "idCases mismatch in '$name'")
                }
            }
        }
    }

    @Test
    fun allHandDerivedSessionSemanticScenariosPassOnKotlinQuickJs() {
        val doc = Json.parseToJsonElement(
            File("../../packages/protocol/vectors/session-semantic.json").readText(),
        ).jsonObject
        val scenarios = doc["scenarios"]!!.jsonArray
        assertTrue(scenarios.size >= 14, "Expected hand-derived session scenarios")

        SproutEngine.prepare().use { engine ->
            for (rawScenario in scenarios) {
                val sc = rawScenario.jsonObject
                val scenarioName = sc["name"]!!.jsonPrimitive.content
                val options = sc["options"]?.jsonObject

                val optInitialStateObj = options?.get("initialState")?.jsonObject
                val initRev = optInitialStateObj?.get("revision")?.jsonPrimitive?.longOrNull ?: 0L
                val initState = optInitialStateObj?.get("state")?.jsonObject ?: JsonObject(emptyMap())
                val hasExplicitGeneration = options != null && "surfaceGeneration" in options
                val optGeneration: Long? = if (hasExplicitGeneration) {
                    options["surfaceGeneration"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.longOrNull
                } else {
                    null
                }
                val maxFrameBytes = options?.get("limits")?.jsonObject?.get("maxFrameBytes")?.jsonPrimitive?.intOrNull
                    ?: ProtocolLimits.MAX_FRAME_BYTES
                val revisionFence = options?.get("stateGuarantees")?.jsonObject?.get("revisionFence")?.jsonPrimitive?.booleanOrNull == true
                val sourcesMap = sc["sources"]?.jsonObject

                fun stepSource(step: JsonObject): String =
                    step["source"]?.jsonPrimitive?.content
                        ?: sourcesMap?.get(step["sourceName"]!!.jsonPrimitive.content)!!.jsonPrimitive.content

                var clockMs = 0L
                val emittedOpIds = ArrayList<String>()
                val emittedRequestIds = ArrayList<String>()
                val allEmittedIds = ArrayList<String>()

                fun makeScenarioSurface(): SproutSurface = engine.createSurface(
                    surfaceId = "s1",
                    catalog = catalog,
                    surfaceGeneration = optGeneration,
                    initialState = initState,
                    initialStateRevision = initRev,
                    maxFrameBytes = maxFrameBytes,
                    revisionFence = revisionFence,
                )

                var surface = makeScenarioSurface()
                try {
                    val steps = sc["steps"]!!.jsonArray
                    for ((stepIdx, rawStep) in steps.withIndex()) {
                        val step = rawStep.jsonObject
                        val action = step["do"]!!.jsonPrimitive.content
                        val advance = step["advance"]?.jsonPrimitive?.longOrNull ?: 0L
                        clockMs += advance

                        if (action == "remount") {
                            surface.close()
                            surface = makeScenarioSurface()
                            continue
                        }

                        val commit: FrameCommit? = when (action) {
                            "setSource" -> {
                                val rev = step["revision"]!!.jsonPrimitive.longOrNull!!
                                val src = stepSource(step)
                                val finished = step["finished"]?.jsonPrimitive?.booleanOrNull == true
                                surface.setSource(revision = rev, source = src, nowMs = clockMs, finished = finished)
                            }
                            "feed" -> {
                                val rev = step["revision"]!!.jsonPrimitive.longOrNull!!
                                val chunk = step["chunk"]!!.jsonPrimitive.int
                                val src = stepSource(step)
                                var offset = 0
                                var lastChunkCommit: FrameCommit? = null
                                while (offset < src.length) {
                                    val end = minOf(offset + chunk, src.length)
                                    val c = surface.appendSource(rev, offset, src.substring(offset, end), nowMs = clockMs)
                                    assertTrue(c.effects.isEmpty(), "Streaming chunk must never emit outbound effects ($scenarioName step $stepIdx)")
                                    lastChunkCommit = c
                                    offset = end
                                }
                                lastChunkCommit
                            }
                            "append" -> {
                                val rev = step["revision"]!!.jsonPrimitive.longOrNull!!
                                val offset = step["offset"]!!.jsonPrimitive.int
                                val text = step["text"]!!.jsonPrimitive.content
                                surface.appendSource(revision = rev, offset = offset, text = text, nowMs = clockMs)
                            }
                            "abandon" -> {
                                val rev = step["revision"]!!.jsonPrimitive.longOrNull!!
                                val st = step["state"]!!.jsonPrimitive.content
                                val msg = step["message"]?.jsonPrimitive?.content
                                surface.abandonSource(revision = rev, state = st, message = msg)
                            }
                            "finish" -> {
                                val rev = step["revision"]!!.jsonPrimitive.longOrNull!!
                                surface.finishSource(revision = rev, nowMs = clockMs)
                            }
                            "click", "dispatch" -> {
                                val label = step["label"]!!.jsonPrimitive.content
                                val evName = if (action == "click") "click" else step["name"]!!.jsonPrimitive.content
                                val args = step["args"]?.jsonArray ?: JsonArray(emptyList())
                                val stale = step["stale"]?.jsonObject
                                val targetEl = findElementByLabelOrText(surface.currentCommittedFrame.root, label)
                                    ?: error("Could not find element with label/text '$label' in '$scenarioName' step $stepIdx")
                                val targetSurfId = stale?.get("surfaceId")?.jsonPrimitive?.content ?: surface.surfaceId
                                val targetGen = if (stale != null && "surfaceGeneration" in stale) {
                                    stale["surfaceGeneration"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.longOrNull
                                } else {
                                    surface.surfaceGeneration
                                }
                                val targetEpoch = stale?.get("epoch")?.jsonPrimitive?.longOrNull ?: surface.runtimeEpoch
                                val targetFrameRev = stale?.get("frameRevision")?.jsonPrimitive?.longOrNull
                                    ?: surface.currentCommittedFrame.frameRevision
                                val targetHandler = stale?.get("handler")?.jsonPrimitive?.intOrNull
                                surface.dispatch(
                                    nodeId = targetEl.id,
                                    eventName = evName,
                                    targetFrameRevision = targetFrameRev,
                                    targetRuntimeEpoch = targetEpoch,
                                    arguments = args,
                                    nowMs = clockMs,
                                    targetSurfaceId = targetSurfId,
                                    targetSurfaceGeneration = targetGen,
                                    targetHandler = targetHandler,
                                )
                            }
                            "tick" -> surface.tickWithDiagnostics(clockMs)
                            "retry" -> surface.retryState()
                            "visibility" -> {
                                val visObj = step["visibility"]!!.jsonObject
                                val vis = visObj["visible"]?.jsonPrimitive?.booleanOrNull ?: true
                                val fg = visObj["foreground"]?.jsonPrimitive?.booleanOrNull ?: true
                                val rm = visObj["reducedMotion"]?.jsonPrimitive?.booleanOrNull
                                if (rm != null) {
                                    surface.setVisibility(isVisible = vis, isForeground = fg, reducedMotion = rm, nowMs = clockMs)
                                } else {
                                    surface.setVisibility(isVisible = vis, isForeground = fg, nowMs = clockMs)
                                }
                            }
                            "state" -> {
                                val recObj = step["receipt"]!!.jsonObject
                                fun resolveOpRef(raw: String): String {
                                    if (raw.startsWith("\$op:")) {
                                        val idx = raw.removePrefix("\$op:").toInt()
                                        return emittedOpIds[idx]
                                    }
                                    return raw
                                }
                                val recSurfId = recObj["surfaceId"]?.jsonPrimitive?.content
                                val recGen = recObj["surfaceGeneration"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.longOrNull
                                val receipt: StateReceipt = when (val t = recObj["type"]!!.jsonPrimitive.content) {
                                    "accepted" -> StateReceipt.Accepted(
                                        operationId = resolveOpRef(recObj["operationId"]!!.jsonPrimitive.content),
                                        revision = recObj["revision"]!!.jsonPrimitive.longOrNull!!,
                                        state = recObj["state"]!!.jsonObject,
                                        surfaceId = recSurfId,
                                        surfaceGeneration = recGen,
                                    )
                                    "conflict" -> StateReceipt.Conflict(
                                        operationId = resolveOpRef(recObj["operationId"]!!.jsonPrimitive.content),
                                        revision = recObj["revision"]!!.jsonPrimitive.longOrNull!!,
                                        state = recObj["state"]!!.jsonObject,
                                        surfaceId = recSurfId,
                                        surfaceGeneration = recGen,
                                    )
                                    "denied" -> StateReceipt.Denied(
                                        operationId = resolveOpRef(recObj["operationId"]!!.jsonPrimitive.content),
                                        code = recObj["code"]!!.jsonPrimitive.content,
                                        local = recObj["local"]?.jsonPrimitive?.booleanOrNull,
                                        surfaceId = recSurfId,
                                        surfaceGeneration = recGen,
                                    )
                                    "uncertain" -> StateReceipt.Uncertain(
                                        operationId = resolveOpRef(recObj["operationId"]!!.jsonPrimitive.content),
                                        reason = recObj["reason"]?.jsonPrimitive?.content,
                                        surfaceId = recSurfId,
                                        surfaceGeneration = recGen,
                                    )
                                    "snapshot" -> StateReceipt.Snapshot(
                                        revision = recObj["revision"]!!.jsonPrimitive.longOrNull!!,
                                        state = recObj["state"]!!.jsonObject,
                                        operationId = recObj["operationId"]?.jsonPrimitive?.content?.let(::resolveOpRef),
                                        surfaceId = recSurfId,
                                        surfaceGeneration = recGen,
                                    )
                                    "withdrawn" -> {
                                        val draftOps = recObj["draftOperations"]?.jsonArray?.map { rawOp ->
                                            val opObj = rawOp.jsonObject
                                            when (opObj["op"]!!.jsonPrimitive.content) {
                                                "set" -> SharedStateOp.Set(
                                                    key = opObj["key"]!!.jsonPrimitive.content,
                                                    value = opObj["value"]!!,
                                                )
                                                "delete" -> SharedStateOp.Delete(
                                                    key = opObj["key"]!!.jsonPrimitive.content,
                                                )
                                                else -> error("Unknown draft op")
                                            }
                                        }
                                        StateReceipt.Withdrawn(
                                            operationId = resolveOpRef(recObj["operationId"]!!.jsonPrimitive.content),
                                            reason = recObj["reason"]?.jsonPrimitive?.content,
                                            draftOperations = draftOps,
                                            revision = recObj["revision"]!!.jsonPrimitive.longOrNull!!,
                                            state = recObj["state"]!!.jsonObject,
                                            surfaceId = recSurfId,
                                            surfaceGeneration = recGen,
                                        )
                                    }
                                    else -> error("Unsupported receipt type '$t'")
                                }
                                surface.applyStateReceipt(receipt, nowMs = clockMs)
                            }
                            "result" -> {
                                val recObj = step["receipt"]!!.jsonObject
                                val rawReq = recObj["requestId"]!!.jsonPrimitive.content
                                val resolvedReq = if (rawReq.startsWith("\$request:")) {
                                    emittedRequestIds[rawReq.removePrefix("\$request:").toInt()]
                                } else {
                                    rawReq
                                }
                                surface.applyActionResult(
                                    ActionResultReceipt(
                                        requestId = resolvedReq,
                                        status = recObj["status"]!!.jsonPrimitive.content,
                                        committedStateRevision = recObj["committedStateRevision"]?.jsonPrimitive?.longOrNull,
                                        state = recObj["state"]?.jsonObject,
                                        surfaceId = recObj["surfaceId"]?.jsonPrimitive?.content,
                                        surfaceGeneration = recObj["surfaceGeneration"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.longOrNull,
                                    ),
                                    nowMs = clockMs,
                                )
                            }
                            else -> error("Unsupported scenario step '$action' in '$scenarioName'")
                        }

                        val c = assertNotNull(commit, "Missing commit in '$scenarioName' step $stepIdx")
                        for (eff in c.effects) {
                            when (eff) {
                                is OutboundEffect.ProposeState -> {
                                    emittedOpIds.add(eff.operationId)
                                    allEmittedIds.add(eff.operationId)
                                }
                                is OutboundEffect.ActionRequest -> {
                                    emittedRequestIds.add(eff.requestId)
                                    allEmittedIds.add(eff.requestId)
                                }
                                is OutboundEffect.InitState -> {}
                                is OutboundEffect.SharedStateSet -> {}
                                is OutboundEffect.Navigate -> {}
                            }
                        }

                        val expect = step["expect"]?.jsonObject ?: continue
                        val ctx = "Scenario '$scenarioName' step $stepIdx ($action)"

                        expect["status"]?.jsonPrimitive?.content?.let { expStatus ->
                            assertEquals(expStatus, c.status.wireName, "$ctx status")
                        }
                        expect["inert"]?.jsonPrimitive?.booleanOrNull?.let { expInert ->
                            assertEquals(expInert, !c.interactionEnabled, "$ctx inert")
                        }
                        expect["inertReason"]?.jsonPrimitive?.content?.let { expInertReason ->
                            assertEquals(expInertReason, c.inertReason.wireName, "$ctx inertReason")
                        }
                        expect["stalePreview"]?.jsonPrimitive?.booleanOrNull?.let { expStalePrev ->
                            assertEquals(expStalePrev, c.stalePreview, "$ctx stalePreview")
                        }
                        expect["uncertain"]?.jsonPrimitive?.booleanOrNull?.let { expUncertain ->
                            assertEquals(expUncertain, surface.uncertainOperation() != null, "$ctx uncertain")
                        }
                        expect["changed"]?.jsonPrimitive?.booleanOrNull?.let { expChanged ->
                            assertEquals(expChanged, c.changed, "$ctx changed")
                        }
                        expect["codes"]?.jsonArray?.let { expCodesArr ->
                            val expCodes = expCodesArr.map { it.jsonPrimitive.content }.sorted()
                            val actCodes = c.diagnostics.map { it.code }.sorted()
                            assertEquals(expCodes, actCodes, "$ctx codes (${c.diagnostics})")
                        }
                        expect["codesInclude"]?.jsonArray?.let { incArr ->
                            val actCodes = c.diagnostics.map { it.code }.toSet()
                            for (codeEl in incArr) {
                                val req = codeEl.jsonPrimitive.content
                                assertTrue(req in actCodes, "$ctx expected code '$req' in $actCodes")
                            }
                        }
                        expect["codesExclude"]?.jsonArray?.let { excArr ->
                            val actCodes = c.diagnostics.map { it.code }.toSet()
                            for (codeEl in excArr) {
                                val forbidden = codeEl.jsonPrimitive.content
                                assertFalse(forbidden in actCodes, "$ctx unexpected code '$forbidden' in $actCodes")
                            }
                        }
                        expect["messagesInclude"]?.jsonArray?.let { msgArr ->
                            val allMsgs = c.diagnostics.map { it.message }
                            for (subEl in msgArr) {
                                val sub = subEl.jsonPrimitive.content
                                assertTrue(allMsgs.any { sub in it }, "$ctx expected '$sub' in $allMsgs")
                            }
                        }
                        expect["text"]?.jsonPrimitive?.content?.let { expText ->
                            assertEquals(expText, collectTreeText(surface.currentCommittedFrame.root), "$ctx text")
                        }
                        expect["emptyTree"]?.jsonPrimitive?.booleanOrNull?.let { expEmpty ->
                            assertEquals(expEmpty, surface.currentOrNull()?.root?.isEmpty() == true, "$ctx emptyTree")
                        }
                        expect["epoch"]?.jsonPrimitive?.longOrNull?.let { expEpoch ->
                            assertEquals(expEpoch, surface.currentCommittedFrame.runtimeEpoch, "$ctx epoch")
                        }
                        expect["stateRevision"]?.jsonPrimitive?.longOrNull?.let { expStateRev ->
                            assertEquals(expStateRev, surface.currentCommittedFrame.stateRevision, "$ctx stateRevision")
                        }
                        if ("generation" in expect) {
                            val expGen = expect["generation"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.longOrNull
                            assertEquals(expGen, surface.currentCommittedFrame.surfaceGeneration, "$ctx generation")
                        }
                        expect["pending"]?.jsonPrimitive?.intOrNull?.let { expPending ->
                            assertEquals(expPending, c.pendingStateOperations, "$ctx pending")
                        }
                        expect["droppedCount"]?.jsonPrimitive?.intOrNull?.let { expDropped ->
                            assertEquals(expDropped, c.droppedOperations.size, "$ctx droppedCount")
                        }
                        expect["droppedReasons"]?.jsonArray?.let { expReasonsArr ->
                            val expReasons = expReasonsArr.map { it.jsonPrimitive.content }
                            assertEquals(expReasons, c.droppedOperations.map { it.reason }, "$ctx droppedReasons")
                        }
                        expect["droppedDraftLengths"]?.jsonArray?.let { expLensArr ->
                            val expLens = expLensArr.map { if (it is JsonNull) null else it.jsonPrimitive.int }
                            assertEquals(expLens, c.droppedOperations.map { it.draftOperations?.size }, "$ctx droppedDraftLengths")
                        }
                        expect["allIdsDistinct"]?.jsonPrimitive?.intOrNull?.let { expDistinct ->
                            assertEquals(expDistinct, allEmittedIds.size, "$ctx total emitted IDs")
                            assertEquals(expDistinct, allEmittedIds.toSet().size, "$ctx distinct emitted IDs ($allEmittedIds)")
                        }
                        expect["effects"]?.jsonArray?.let { expEffects ->
                            assertEquals(expEffects.size, c.effects.size, "$ctx effects count (${c.effects})")
                            for (i in expEffects.indices) {
                                assertEffectSubset(expEffects[i].jsonObject, c.effects[i], emittedOpIds, "$ctx effect[$i]")
                            }
                        }
                    }
                } finally {
                    surface.close()
                }
            }
        }
    }

    @Test
    fun nativeQuickJsCellCachingAndBenchmark() {
        SproutEngine.prepare().use { engine ->
            println("BENCH_KOTLIN coldPrepareMs=${"%.2f".format(engine.coldPrepareMs)} guestVersion=${engine.guestRuntimeVersion}")

            val benchSrc = buildString {
                appendLine("export default function PerfBoard() {")
                appendLine("  const [selected, setSelected] = useSharedState('sel', 0);")
                appendLine("  return (<Card title='Sprint Metrics'>")
                for (i in 0 until 95) {
                    appendLine("    <div key='row-$i' style={{ flexDirection: 'row', gap: 8 }}><span>Metric #$i: Latency check</span><Checkbox checked={selected === $i} label='Pin #$i' onCheckedChange={() => setSelected($i)} /></div>")
                }
                appendLine("  </Card>);")
                appendLine("}")
            }
            engine.createSurface("bench", catalog = catalog, initialStateRevision = 1L, useCells = true).use { s ->
                val compileTimes = DoubleArray(20)
                val execTimes = DoubleArray(20)
                val valTimes = DoubleArray(20)
                var lastFrame = s.currentCommittedFrame
                for (i in 0 until 20) {
                    val fc = s.setSource(revision = 1, source = benchSrc + "\n// chunk-$i")
                    compileTimes[i] = fc.compileMs
                    execTimes[i] = fc.executeMs
                    valTimes[i] = fc.validateMs
                    lastFrame = fc.frame
                }
                lastFrame = s.finishSource(revision = 1).frame
                val card = lastFrame.root.single() as TreeNode.Element
                val firstRow = card.children.first() as TreeNode.Element
                val firstCb = firstRow.children[1] as TreeNode.Element

                val dispatchTimes = DoubleArray(20)
                for (i in 0 until 20) {
                    val nextTarget = (i + 1) % 95
                    val targetRow = card.children[nextTarget] as TreeNode.Element
                    val targetCb = targetRow.children[1] as TreeNode.Element
                    val dc = s.dispatch(
                        nodeId = targetCb.id,
                        eventName = "checkedChange",
                        targetFrameRevision = lastFrame.frameRevision,
                        arguments = buildJsonArray { add(JsonPrimitive(true)) },
                    )
                    dispatchTimes[i] = dc.executeMs
                    lastFrame = dc.frame
                    // Settle in-flight op so all 20 benchmark dispatches commit without hitting queue cap
                    val prop = dc.effects.filterIsInstance<OutboundEffect.ProposeState>().firstOrNull()
                    if (prop != null) {
                        lastFrame = s.applyStateReceipt(
                            StateReceipt.Accepted(
                                operationId = prop.operationId,
                                revision = (i + 2).toLong(),
                                state = buildJsonObject { put("sel", JsonPrimitive(nextTarget)) },
                            ),
                        ).frame
                    }
                }
                compileTimes.sort()
                execTimes.sort()
                valTimes.sort()
                dispatchTimes.sort()
                println(
                    "BENCH_KOTLIN_X64_NATIVE_QUICKJS (len=${benchSrc.length} chars, ~${card.children.size * 3 + 1} nodes, cells=true, guest=${engine.guestRuntimeVersion}, 20 runs, Linux x64 JVM/JNI — NOT Android handset): " +
                        "compile p50=${"%.2f".format(compileTimes[10])}ms p95=${"%.2f".format(compileTimes[18])}ms | " +
                        "exec p50=${"%.2f".format(execTimes[10])}ms p95=${"%.2f".format(execTimes[18])}ms | " +
                        "validate p50=${"%.2f".format(valTimes[10])}ms p95=${"%.2f".format(valTimes[18])}ms | " +
                        "dispatch p50=${"%.2f".format(dispatchTimes[10])}ms p95=${"%.2f".format(dispatchTimes[18])}ms | " +
                        "surfaceHeapBytes=${s.memoryUsageBytes()}",
                )
            }
        }
    }

    private fun collectTreeText(nodes: List<TreeNode>): String = buildString {
        fun walk(list: List<TreeNode>) {
            for (n in list) {
                when (n) {
                    is TreeNode.Text -> append(n.text)
                    is TreeNode.Element -> walk(n.children)
                }
            }
        }
        walk(nodes)
    }

    private fun findElementByLabelOrText(nodes: List<TreeNode>, target: String): TreeNode.Element? {
        for (n in nodes) {
            if (n is TreeNode.Element) {
                val propLabel = (n.props["label"] as? JsonPrimitive)?.content
                val directText = n.children.filterIsInstance<TreeNode.Text>().joinToString("") { it.text }
                if (propLabel == target || directText == target) return n
                findElementByLabelOrText(n.children, target)?.let { return it }
            }
        }
        return null
    }

    private fun assertEffectSubset(expected: JsonObject, actual: OutboundEffect, emittedOpIds: List<String>, ctx: String) {
        val expType = expected["type"]!!.jsonPrimitive.content
        when (expType) {
            "initState" -> {
                assertTrue(actual is OutboundEffect.InitState, "$ctx expected InitState, got $actual")
                assertTrue(actual.operationId.isNotBlank(), "$ctx InitState must carry non-empty operationId")
                expected["expectedRevision"]?.jsonPrimitive?.longOrNull?.let {
                    assertEquals(it, actual.expectedRevision, "$ctx expectedRevision")
                }
                expected["sourceRevision"]?.jsonPrimitive?.longOrNull?.let {
                    assertEquals(it, actual.sourceRevision, "$ctx sourceRevision")
                }
                expected["defaults"]?.jsonObject?.let {
                    assertEquals(it, actual.defaults, "$ctx defaults")
                }
                expected["schemaVersion"]?.jsonPrimitive?.intOrNull?.let {
                    assertEquals(it, actual.schemaVersion, "$ctx schemaVersion")
                }
                expected["surfaceId"]?.jsonPrimitive?.content?.let {
                    assertEquals(it, actual.surfaceId, "$ctx surfaceId")
                }
            }
            "proposeState" -> {
                assertTrue(actual is OutboundEffect.ProposeState, "$ctx expected ProposeState, got $actual")
                expected["operationId"]?.jsonPrimitive?.content?.let { rawExpOp ->
                    val resolvedExp = if (rawExpOp.startsWith("\$op:")) {
                        emittedOpIds[rawExpOp.removePrefix("\$op:").toInt()]
                    } else {
                        rawExpOp
                    }
                    assertEquals(resolvedExp, actual.operationId, "$ctx operationId")
                }
                expected["baseRevision"]?.jsonPrimitive?.longOrNull?.let {
                    assertEquals(it, actual.baseRevision, "$ctx baseRevision")
                }
                expected["sourceRevision"]?.jsonPrimitive?.longOrNull?.let {
                    assertEquals(it, actual.sourceRevision, "$ctx sourceRevision")
                }
                expected["surfaceGeneration"]?.jsonPrimitive?.longOrNull?.let {
                    assertEquals(it, actual.surfaceGeneration, "$ctx surfaceGeneration")
                }
                expected["operations"]?.jsonArray?.let { expOps ->
                    assertEquals(expOps.size, actual.operations.size, "$ctx operations count")
                    for (i in expOps.indices) {
                        val eo = expOps[i].jsonObject
                        val ao = actual.operations[i]
                        when (eo["op"]!!.jsonPrimitive.content) {
                            "set" -> {
                                assertTrue(ao is SharedStateOp.Set)
                                assertEquals(eo["key"]!!.jsonPrimitive.content, ao.key)
                                assertEquals(eo["value"] as JsonElement, ao.value)
                            }
                            "delete" -> {
                                assertTrue(ao is SharedStateOp.Delete)
                                assertEquals(eo["key"]!!.jsonPrimitive.content, ao.key)
                            }
                        }
                    }
                }
            }
            "emitAction" -> {
                assertTrue(actual is OutboundEffect.ActionRequest, "$ctx expected ActionRequest, got $actual")
                expected["action"]?.jsonPrimitive?.content?.let {
                    assertEquals(it, actual.action, "$ctx action")
                }
                expected["expectedStateRevision"]?.jsonPrimitive?.longOrNull?.let {
                    assertEquals(it, actual.expectedStateRevision, "$ctx expectedStateRevision")
                }
            }
            else -> error("Unknown expected effect type '$expType'")
        }
    }
    @Test
    fun interruptedEventHandlerResetsJvmPermitAndBlocksSubsequentToJsonSpoof() {
        SproutEngine.prepare(
            limits = RuntimeLimits(dispatchBudgetMs = 25L, tickBudgetMs = 80L),
        ).use { engine ->
            engine.createSurface("interrupt-origin-guard", catalog = catalog).use { s ->
                val src = """
                    let setterRef = null;
                    export default function App() {
                      const [shared, setShared] = useSharedState("safe", 1);
                      setterRef = setShared;
                      useEffect(() => {
                        const id = setTimeout(() => {
                          // After an interrupted event handler, timer callback attempts to write shared state & reply:
                          if (setterRef) setterRef(999);
                          raft.reply("spoofed-after-interrupt");
                        }, 10);
                        return () => clearTimeout(id);
                      }, []);
                      return (
                        <Button
                          label="spin"
                          onClick={() => {
                            // Spin past dispatchBudgetMs so QuickJS interrupts mid-handler (skipping JS finally if unguarded!)
                            while (true) {}
                          }}
                        />
                      );
                    }
                """.trimIndent()
                val ready = s.setSource(1, src, finished = true, nowMs = 0L)
                val btn = assertNotNull(findElementByLabelOrText(ready.frame.root, "spin"))

                val interrupted = s.dispatch(
                    nodeId = btn.id,
                    eventName = "click",
                    targetFrameRevision = ready.frame.frameRevision,
                    nowMs = 5L,
                )
                assertTrue(interrupted.diagnostics.any { it.code == "INTERRUPTED" })
                assertTrue(interrupted.effects.isEmpty(), "Interrupted handler must emit zero effects")

                // Subsequent timer tick MUST NOT inherit any leftover "event" origin in Kotlin JVM!
                val ticked = s.tickWithDiagnostics(nowMs = 20L)
                assertTrue(ticked.effects.isEmpty(), "Post-interrupt timer must NEVER emit shared-state write or raft.reply (${ticked.effects})")
            }
        }
    }

    @Test
    fun sourceRevisionSafeIntegerBoundsPreserveActiveSurfaceQueueAndFrame() {
        val twoPow53 = build.raft.sprout.protocol.MAX_JS_SAFE_INTEGER + 1L
        val srcV1 = """
            export default function App() {
              const [n, setN] = useSharedState("n", 0);
              return (
                <Stack>
                  <Text>v1:{n}</Text>
                  <Button label="inc" onClick={() => setN((x) => x + 1)} />
                </Stack>
              );
            }
        """.trimIndent()
        val srcV2 = """
            export default function App() {
              const [n] = useSharedState("n", 0);
              return <Text>v2:{n}</Text>;
            }
        """.trimIndent()

        SproutEngine.prepare().use { engine ->
            engine.createSurface("bounds-surface", catalog = catalog).use { s ->
                // 1. Fresh surface rejects 2^53 and negative source revisions before any mutation
                for (badRev in listOf(twoPow53, -1L, Long.MAX_VALUE, Long.MIN_VALUE)) {
                    val badSet = s.setSource(badRev, srcV1, finished = true)
                    assertFalse(badSet.changed)
                    assertEquals(listOf("SOURCE_CONFLICT"), badSet.diagnostics.map { it.code })
                    assertNull(s.currentOrNull(), "Fresh surface must stay uncommitted after invalid setSource($badRev)")
                    assertEquals(1L, s.runtimeEpoch)

                    val badAppend = s.appendSource(badRev, 0, srcV1)
                    assertFalse(badAppend.changed)
                    assertEquals(listOf("SOURCE_CONFLICT"), badAppend.diagnostics.map { it.code })
                    assertNull(s.currentOrNull(), "Fresh surface must stay uncommitted after invalid appendSource($badRev)")
                    assertEquals(1L, s.runtimeEpoch)
                }

                // 2. Valid revision 1 commits cleanly and enqueues 2 pending state operations (1 activeOut + 1 queued)
                val ready1 = s.setSource(1L, srcV1, finished = true)
                assertTrue(ready1.changed)
                assertEquals(1L, ready1.frame.sourceRevision)
                assertEquals(1L, ready1.frame.runtimeEpoch)

                val incBtn1 = assertNotNull(findElementByLabelOrText(ready1.frame.root, "inc"))
                val d1 = s.dispatch(incBtn1.id, "click", targetFrameRevision = ready1.frame.frameRevision)
                val firstProp = d1.effects.filterIsInstance<OutboundEffect.ProposeState>().single()
                val incBtn2 = assertNotNull(findElementByLabelOrText(d1.frame.root, "inc"))
                val d2 = s.dispatch(incBtn2.id, "click", targetFrameRevision = d1.frame.frameRevision)
                assertTrue(d2.effects.isEmpty(), "Second operation queues behind in-flight first operation")
                assertEquals(2, d2.pendingStateOperations)
                assertEquals("v1:2", collectTreeText(d2.frame.root))

                // 3. Invalid setSource / appendSource (2^53, negative, negative offset) preserve original source, VM, frame, and queue
                val invalidCalls = listOf(
                    s.setSource(twoPow53, srcV2, finished = true),
                    s.setSource(-1L, srcV2, finished = true),
                    s.appendSource(twoPow53, 0, srcV2),
                    s.appendSource(-1L, 0, srcV2),
                    s.appendSource(1L, -1, "// bad"),
                )
                for (res in invalidCalls) {
                    assertFalse(res.changed)
                    assertEquals(listOf("SOURCE_CONFLICT"), res.diagnostics.map { it.code })
                    assertTrue(res.droppedOperations.isEmpty(), "Invalid call must NEVER drop pending operations")
                    assertTrue(res.effects.isEmpty())
                    assertEquals(2, res.pendingStateOperations, "Pending queue must remain intact")
                    assertEquals(1L, res.frame.sourceRevision, "Committed frame sourceRevision must remain 1")
                    assertEquals(1L, s.runtimeEpoch, "runtimeEpoch must remain 1")
                    assertTrue(s.interactionEnabled, "Original frame must remain interactive")
                    assertEquals("v1:2", collectTreeText(res.frame.root))
                }

                // 4. Surviving queue still reconciles cleanly, and a subsequent valid revision 2 (and MAX_SAFE_INTEGER) succeeds
                val r1 = s.applyStateReceipt(
                    StateReceipt.Accepted(
                        operationId = firstProp.operationId,
                        revision = 1L,
                        state = buildJsonObject { put("n", 1) },
                    ),
                )
                val secondProp = r1.effects.filterIsInstance<OutboundEffect.ProposeState>().single()
                assertEquals(1L, secondProp.sourceRevision)
                val r2 = s.applyStateReceipt(
                    StateReceipt.Accepted(
                        operationId = secondProp.operationId,
                        revision = 2L,
                        state = buildJsonObject { put("n", 2) },
                    ),
                )
                assertEquals(0, r2.pendingStateOperations)
                assertEquals(2L, r2.frame.stateRevision)

                val ready2 = s.setSource(2L, srcV2, finished = true)
                assertTrue(ready2.changed)
                assertEquals(2L, ready2.frame.sourceRevision)
                assertEquals(2L, ready2.frame.runtimeEpoch)
                assertEquals("v2:2", collectTreeText(ready2.frame.root))

                val readyMax = s.setSource(build.raft.sprout.protocol.MAX_JS_SAFE_INTEGER, srcV2, finished = true)
                assertTrue(readyMax.changed)
                assertEquals(build.raft.sprout.protocol.MAX_JS_SAFE_INTEGER, readyMax.frame.sourceRevision)
            }
        }
    }

    @Test
    fun runtimeEpochExhaustionAtMaxSafeIntegerRefusesOutOfRangeVmAllocation() {
        val maxSafe = build.raft.sprout.protocol.MAX_JS_SAFE_INTEGER
        val srcA = """
            export default function App() {
              const [n, setN] = useSharedState("n", 0);
              return <Button label="save" onClick={() => setN(n + 1)} />;
            }
        """.trimIndent()
        val srcB = """
            export default function App() {
              return <Text>next</Text>;
            }
        """.trimIndent()

        SproutEngine.prepare().use { engine ->
            // 1. Fresh whole-program load at MAX_JS_SAFE_INTEGER succeeds; subsequent source switch is refused without mutating state/queue
            engine.createSurface(
                surfaceId = "max-epoch-switch",
                catalog = catalog,
                initialRuntimeEpoch = maxSafe,
            ).use { s ->
                val ready = s.setSource(1L, srcA, finished = true)
                assertTrue(ready.changed)
                assertEquals(maxSafe, ready.frame.runtimeEpoch)
                assertEquals(maxSafe, s.runtimeEpoch)

                val btn = assertNotNull(findElementByLabelOrText(ready.frame.root, "save"))
                val clicked = s.dispatch(btn.id, "click", targetFrameRevision = ready.frame.frameRevision)
                assertEquals(1, clicked.pendingStateOperations)

                val switchSet = s.setSource(2L, srcB, finished = true)
                assertFalse(switchSet.changed)
                assertEquals(listOf("LIMIT_EXCEEDED"), switchSet.diagnostics.map { it.code })
                assertEquals("engine", switchSet.diagnostics.single().phase)
                assertTrue(switchSet.droppedOperations.isEmpty())
                assertEquals(1, switchSet.pendingStateOperations)
                assertEquals(maxSafe, s.runtimeEpoch)
                assertEquals(1L, switchSet.frame.sourceRevision)
                assertTrue(s.interactionEnabled)

                val switchAppend = s.appendSource(2L, 0, srcB)
                assertFalse(switchAppend.changed)
                assertEquals(listOf("LIMIT_EXCEEDED"), switchAppend.diagnostics.map { it.code })
                assertTrue(switchAppend.droppedOperations.isEmpty())
                assertEquals(1, switchAppend.pendingStateOperations)
                assertEquals(maxSafe, s.runtimeEpoch)
            }

            // 2. Streaming preview at MAX_JS_SAFE_INTEGER works, and finishSource refuses installing an out-of-range candidate VM
            engine.createSurface(
                surfaceId = "max-epoch-finish",
                catalog = catalog,
                initialRuntimeEpoch = maxSafe,
            ).use { s ->
                val preview = s.appendSource(1L, 0, srcB)
                assertTrue(preview.changed)
                assertEquals(maxSafe, preview.frame.runtimeEpoch)

                val finished = s.finishSource(1L)
                assertFalse(finished.changed)
                assertEquals(SurfaceStatus.FINAL_INVALID, finished.status)
                assertEquals(InertReason.FINAL_INVALID, finished.inertReason)
                assertFalse(finished.interactionEnabled)
                assertEquals(listOf("LIMIT_EXCEEDED"), finished.diagnostics.map { it.code })
                assertEquals("engine", finished.diagnostics.single().phase)
                assertEquals(maxSafe, s.runtimeEpoch, "runtimeEpoch must NOT advance past MAX_SAFE_INTEGER")
                assertEquals(maxSafe, finished.frame.runtimeEpoch)
            }
        }
    }

    @Test
    fun `StateReceipt Denied preserves legacy positional constructor and supports named local flag`() {
        val positional = StateReceipt.Denied("op-pos-1", "FORBIDDEN", "surf-pos", 2L)
        assertEquals("op-pos-1", positional.operationId)
        assertEquals("FORBIDDEN", positional.code)
        assertEquals("surf-pos", positional.surfaceId)
        assertEquals(2L, positional.surfaceGeneration)
        assertEquals(null, positional.local)

        val copiedPositional = positional.copy("op-pos-2", "STALE_EVENT", "surf-pos", 3L)
        assertEquals("op-pos-2", copiedPositional.operationId)
        assertEquals("STALE_EVENT", copiedPositional.code)
        assertEquals("surf-pos", copiedPositional.surfaceId)
        assertEquals(3L, copiedPositional.surfaceGeneration)
        assertEquals(null, copiedPositional.local)

        val localNamed = StateReceipt.Denied(
            operationId = "op-local-1",
            code = "SOURCE_UNBOUND",
            local = true,
        )
        assertEquals("op-local-1", localNamed.operationId)
        assertEquals("SOURCE_UNBOUND", localNamed.code)
        assertEquals(null, localNamed.surfaceId)
        assertEquals(null, localNamed.surfaceGeneration)
        assertEquals(true, localNamed.local)

        SproutEngine.prepare().use { engine ->
            engine.createSurface(surfaceId = "surf-denied", surfaceGeneration = 2L, catalog = catalog).use { s ->
                val init = s.setSource(
                    revision = 1,
                    source = """
                        export default function App() {
                          const [n, setN] = useSharedState("n", 0);
                          return <Button label="save" onClick={() => setN(n + 1)} />;
                        }
                    """.trimIndent(),
                    finished = true,
                )
                assertTrue(init.changed)
                val btn = assertNotNull(findElementByLabelOrText(init.frame.root, "save"))
                val disp = s.dispatch(btn.id, "click", targetFrameRevision = init.frame.frameRevision)
                val prop = disp.effects.filterIsInstance<OutboundEffect.ProposeState>().single()
                val deniedCommit = s.applyStateReceipt(
                    StateReceipt.Denied(prop.operationId, "FORBIDDEN", "surf-denied", 2L, local = true),
                )
                assertEquals(listOf("STATE_DENIED"), deniedCommit.diagnostics.map { it.code })
                assertEquals(1, deniedCommit.droppedOperations.size)
                assertEquals("denied", deniedCommit.droppedOperations.single().reason)
            }
        }
    }

    @Test
    fun abi2ReportsTimersDroppedPreviewIncompleteAdaptersOpenLinkAndPrimitivesVersionParity() {
        SproutEngine.prepare(
            limits = RuntimeLimits(maxPendingRequests = 2),
        ).use { engine ->
            // 1. Unknown primitivesVersion ("portable-primitives/2") refused at createSurface with UNSUPPORTED_CAPABILITY
            val unsupportedPrim = assertFailsWith<SproutRuntimeException> {
                engine.createSurface("bad-prim", catalog = catalog, primitivesVersion = "portable-primitives/2").close()
            }
            assertEquals("UNSUPPORTED_CAPABILITY", unsupportedPrim.code)

            // 2. ABI 2 `__reports` (`repeatedDiagnostics()`) + `TIMERS_DROPPED` (>16 timers)
            engine.createSurface("abi2-reports", catalog = catalog).use { s ->
                val timerSpamSrc = """
                    export default function TimerSpam() {
                      const [ready, setReady] = useState(false);
                      useEffect(() => {
                        for (let i = 0; i < 70; i++) {
                          setTimeout(() => {}, 500 + i);
                        }
                        const id = setInterval(() => {
                          throw new Error("boom-interval");
                        }, 10);
                        return () => clearInterval(id);
                      }, []);
                      return <Text>{ready ? "y" : "n"}</Text>;
                    }
                """.trimIndent()
                val loaded = s.setSource(1, timerSpamSrc, finished = true, nowMs = 0L)
                assertTrue(loaded.diagnostics.any { it.code == "TIMERS_DROPPED" && it.phase == "timer" })

                val t1 = s.tickWithDiagnostics(nowMs = 15L)
                assertTrue(t1.diagnostics.any { it.code == "RUNTIME_ERROR" && it.phase == "timer" })
                val t2 = s.tickWithDiagnostics(nowMs = 30L)
                // Second identical timer error is deduplicated into `__reports()` by ABI 2 guest-runtime!
                assertTrue(t2.diagnostics.none { it.code == "RUNTIME_ERROR" })

                val rep = s.repeatedDiagnostics()
                assertTrue(rep.available)
                assertTrue(rep.entries.any { it.code == "RUNTIME_ERROR" && it.count >= 1 })
                assertTrue(rep.entries.any { it.code == "TIMERS_DROPPED" && it.count >= 1 })
            }

            // 3. `incomplete = true` on streaming preview diagnostics vs unmarked on complete strict program / finishSource
            engine.createSurface("preview-incomplete", catalog = catalog).use { s ->
                // Incomplete prefix with NO_ROOT_COMPONENT / COMPILE_ERROR -> incomplete = true
                val p1 = s.appendSource(1, 0, "const x = 1;")
                assertTrue(p1.diagnostics.isNotEmpty())
                assertTrue(p1.diagnostics.all { it.incomplete == true })

                // Valid initial preview frame, then incomplete prefix rendering empty tree -> EMPTY_TREE with incomplete = true
                val validPrefix = "export default function A() { return <Text>hello</Text>; }\n"
                val p2 = s.setSource(2, validPrefix, finished = false)
                assertTrue(p2.changed)
                val incompleteRuntime = s.setSource(3, "const [a, b] = ", finished = false)
                assertTrue(incompleteRuntime.diagnostics.any { it.incomplete == true })

                // Complete strict program throwing at runtime -> RUNTIME_ERROR has incomplete == null (program bug, not truncation!)
                val completeThrow = s.setSource(
                    4,
                    "export default function Bad() { throw new Error('real-bug'); }",
                    finished = false,
                )
                val rtDiag = completeThrow.diagnostics.single { it.code == "RUNTIME_ERROR" }
                assertNull(rtDiag.incomplete)

                // finishSource on broken syntax -> COMPILE_ERROR has incomplete == null
                val brokenFinish = s.setSource(5, "export default function (", finished = false)
                assertTrue(brokenFinish.diagnostics.any { it.incomplete == true })
                val finDiag = s.finishSource(5).diagnostics.single()
                assertEquals("COMPILE_ERROR", finDiag.code)
                assertNull(finDiag.incomplete)
            }

            // 4. `SurfaceAdapters(state = false, action = false, navigation = false)` enforcement & rollback
            engine.createSurface(
                "no-adapters",
                catalog = catalog,
                adapters = SurfaceAdapters(state = false, action = false, navigation = false),
            ).use { s ->
                val src = """
                    export default function Isolated() {
                      const [v, setV] = useSharedState("v", 0);
                      return (
                        <Stack>
                          <Text>v:{v}</Text>
                          <Button label="write" onClick={() => setV(v + 1)} />
                          <Button label="reply" onClick={() => raft.reply("hi")} />
                          <Button label="link" onClick={() => raft.openLink("https://example.com/a")} />
                        </Stack>
                      );
                    }
                """.trimIndent()
                val ready = s.setSource(1, src, finished = true)
                assertTrue(ready.effects.isEmpty(), "initState must NOT emit when adapters.state == false")
                assertEquals(listOf("UNSUPPORTED_CAPABILITY"), ready.diagnostics.map { it.code })

                val writeBtn = assertNotNull(findElementByLabelOrText(ready.frame.root, "write"))
                val wRes = s.dispatch(writeBtn.id, "click", ready.frame.frameRevision)
                assertTrue(wRes.effects.isEmpty())
                assertEquals(listOf("UNSUPPORTED_CAPABILITY"), wRes.diagnostics.map { it.code })
                assertEquals("v:0", collectTreeText(wRes.frame.root), "Rejected shared write must roll back guest state")

                val replyBtn = assertNotNull(findElementByLabelOrText(wRes.frame.root, "reply"))
                val rRes = s.dispatch(replyBtn.id, "click", wRes.frame.frameRevision)
                assertTrue(rRes.effects.isEmpty())
                assertEquals(listOf("UNSUPPORTED_CAPABILITY"), rRes.diagnostics.map { it.code })

                val linkBtn = assertNotNull(findElementByLabelOrText(rRes.frame.root, "link"))
                val lRes = s.dispatch(linkBtn.id, "click", rRes.frame.frameRevision)
                assertTrue(lRes.effects.isEmpty())
                assertEquals(listOf("UNSUPPORTED_CAPABILITY"), lRes.diagnostics.map { it.code })
            }

            // 5. `raft.openLink` (`Navigate` vs `LINK_BLOCKED`) & `maxPendingRequests` + `applyActionResult`
            engine.createSurface("nav-and-requests", catalog = catalog).use { s ->
                val src = """
                    export default function Actions() {
                      return (
                        <Stack>
                          <Button label="goodLink" onClick={() => raft.openLink("https://raft.build/docs")} />
                          <Button label="badLink" onClick={() => raft.openLink("javascript:alert(1)")} />
                          <Button label="ask" onClick={() => raft.reply("q")} />
                        </Stack>
                      );
                    }
                """.trimIndent()
                val ready = s.setSource(1, src, finished = true)

                val goodBtn = assertNotNull(findElementByLabelOrText(ready.frame.root, "goodLink"))
                val navCommit = s.dispatch(goodBtn.id, "click", ready.frame.frameRevision)
                assertEquals(
                    listOf(OutboundEffect.Navigate(surfaceId = "nav-and-requests", url = "https://raft.build/docs")),
                    navCommit.effects,
                )

                val badBtn = assertNotNull(findElementByLabelOrText(ready.frame.root, "badLink"))
                val blockedCommit = s.dispatch(badBtn.id, "click", ready.frame.frameRevision)
                assertTrue(blockedCommit.effects.isEmpty())
                assertEquals(listOf("LINK_BLOCKED"), blockedCommit.diagnostics.map { it.code })

                val askBtn = assertNotNull(findElementByLabelOrText(ready.frame.root, "ask"))
                val a1 = s.dispatch(askBtn.id, "click", ready.frame.frameRevision)
                val req1 = (a1.effects.single() as OutboundEffect.ActionRequest).requestId
                val a2 = s.dispatch(askBtn.id, "click", ready.frame.frameRevision)
                assertEquals(1, a2.effects.size)
                // 3rd concurrent request exceeds maxPendingRequests = 2 -> EFFECT_SUPPRESSED!
                val a3 = s.dispatch(askBtn.id, "click", ready.frame.frameRevision)
                assertTrue(a3.effects.isEmpty())
                assertEquals(listOf("EFFECT_SUPPRESSED"), a3.diagnostics.map { it.code })

                // Settling req1 frees capacity!
                val settled = s.applyActionResult(ActionResultReceipt(requestId = req1, status = "done"))
                assertTrue(settled.diagnostics.isEmpty())
                val a4 = s.dispatch(askBtn.id, "click", ready.frame.frameRevision)
                assertEquals(1, a4.effects.size)
            }

            // 6. `DroppedOperationReason` contract (`source-unbound`, `normalizeDroppedReason`, `describeForUser`)
            assertEquals("source-unbound", DroppedOperationReason.SOURCE_UNBOUND.wireName)
            assertEquals("source-unbound", DroppedOperationReason.normalizeDroppedReason("source-unbound"))
            assertEquals("custom-host-reason", DroppedOperationReason.normalizeDroppedReason("custom-host-reason"))
            assertEquals("unspecified", DroppedOperationReason.normalizeDroppedReason(""))
            assertEquals("unspecified", DroppedOperationReason.normalizeDroppedReason("x".repeat(65)))
            assertEquals(
                "This interface cannot save right now; your change was not sent.",
                DroppedOperationReason.describeForUser("source-unbound"),
            )
            assertEquals(
                DroppedOperationReason.NEUTRAL_WITHDRAWN_MESSAGE,
                DroppedOperationReason.describeForUser("custom-host-reason"),
            )

            // 7. Full prop-schema equivalence between TS `packages/catalog-raft-ui/dist/catalog.js` and Kotlin `RAFT_UI_CATALOG`
            val tsCatalogDist = File(System.getProperty("user.dir") ?: ".")
                .let { cwd ->
                    listOf(
                        File(cwd, "../packages/catalog-raft-ui/dist/catalog.js"),
                        File(cwd, "../../packages/catalog-raft-ui/dist/catalog.js"),
                    ).first { it.isFile }
                }
            val iifeScript = tsCatalogDist.readText().substringBefore("\nexport {") + "\nJSON.stringify(RAFT_UI_CATALOG);"
            val tsCatalogJson = com.dokar.quickjs.QuickJs.create(kotlinx.coroutines.Dispatchers.Unconfined).use { vm ->
                SyncQuickJs.evalSync<String>(vm, 500L, "test", iifeScript)
            }
            val parsedTsCatalog = Catalog.fromJson(Json.parseToJsonElement(tsCatalogJson).jsonObject)
            assertEquals(
                parsedTsCatalog,
                build.raft.sprout.protocol.RAFT_UI_CATALOG,
                "Kotlin RAFT_UI_CATALOG must equal TS RAFT_UI_CATALOG across every component, prop schema, event, and constraint",
            )
        }
    }

    @Test
    fun p13WholeTreeFallbackContainsGuestThrowAndBudgetExhaustionAcrossSourceDispatchAndCandidateFinish() {
        val limits = RuntimeLimits(
            sourceUpdateBudgetMs = 80L,
            dispatchBudgetMs = 80L,
            tickBudgetMs = 40L,
            compilerBudgetMs = 400L,
        )
        SproutEngine.prepare(limits = limits).use { engine ->
            val cat = build.raft.sprout.protocol.RAFT_UI_CATALOG

            fun findButtonId(commit: FrameCommit): String {
                fun walk(nodes: List<build.raft.sprout.protocol.TreeNode>): String? {
                    for (n in nodes) {
                        if (n is build.raft.sprout.protocol.TreeNode.Element) {
                            if (n.type == "Button") return n.id
                            walk(n.children)?.let { return it }
                        }
                    }
                    return null
                }
                return checkNotNull(walk(commit.frame.root)) { "Expected Button in frame ${commit.frame}" }
            }

            // 1. Positive control: wholeTreesOnly fallback succeeds when post-SVG check mutates unresolved fill="url(#missing)" under useCells = true
            engine.createSurface("p13-control", catalog = cat, useCells = true).use { surface ->
                assertEquals(1, surface.liveGuestVmCountForTest)
                val okSrc = """
                    export default function ControlApp() {
                      const [n, setN] = useState(0);
                      return (
                        <Stack gap="sm">
                          <svg width={40} height={40}><rect width={10} height={10} fill="url(#missing)" /></svg>
                          <Button onClick={() => setN(n + 1)}>{"clicks:" + String(n)}</Button>
                        </Stack>
                      );
                    }
                """.trimIndent()
                val c1 = surface.setSource(1, okSrc, finished = true)
                assertTrue(c1.interactionEnabled, "Fallback whole-tree render must commit interactive frame")
                assertEquals(SurfaceStatus.READY, c1.status)
                assertTrue(c1.diagnostics.any { it.code == "PROP_DROPPED" })
                val btnId = findButtonId(c1)
                val c2 = surface.dispatch(btnId, "click", c1.frame.frameRevision, c1.frame.runtimeEpoch)
                assertTrue(c2.interactionEnabled)
                assertTrue(c2.frame.toString().contains("clicks:1"))
                assertEquals(1, surface.liveGuestVmCountForTest)
            }

            // 2. setSource & dispatch fallback failures (both guest throw and budget exhaustion):
            for (failureMode in listOf("throw", "budget")) {
                val failExpr = if (failureMode == "throw") {
                    """throw new Error("boom-on-whole-tree-fallback");"""
                } else {
                    """while (true) {}"""
                }
                val expectedErrCode = if (failureMode == "throw") "RUNTIME_ERROR" else "INTERRUPTED"

                // 2a. Dispatch triggers post-SVG correction on render #1, then fallback render #2 fails -> inert FRAME_REJECTED, no effects, old handlers disabled, later valid source recovers!
                engine.createSurface("p13-dispatch-$failureMode", catalog = cat, useCells = true).use { surface ->
                    val interactiveThenFailOnFallbackSrc = """
                        let fallbackCounter = 0;
                        export default function DispatchTrap() {
                          const [armed, setArmed] = useState(false);
                          if (!armed) {
                            return <Button onClick={() => { raft.openLink("https://example.com"); setArmed(true); }}>arm</Button>;
                          }
                          fallbackCounter += 1;
                          if (fallbackCounter >= 2) {
                            $failExpr
                          }
                          return <svg width={20} height={20}><rect width={10} height={10} fill="url(#missing)" /></svg>;
                        }
                    """.trimIndent()

                    val ready = surface.setSource(1, interactiveThenFailOnFallbackSrc, finished = true)
                    assertTrue(ready.interactionEnabled)
                    val btnId = findButtonId(ready)

                    val failedDispatch = surface.dispatch(btnId, "click", ready.frame.frameRevision, ready.frame.runtimeEpoch)
                    assertFalse(failedDispatch.interactionEnabled, "Fallback failure on dispatch ($failureMode) must mark frame read-only")
                    assertEquals(InertReason.FRAME_REJECTED, failedDispatch.inertReason)
                    assertTrue(failedDispatch.effects.isEmpty(), "Failed fallback render must emit zero effects")
                    assertTrue(
                        failedDispatch.diagnostics.any { it.code == expectedErrCode && it.phase == "render" },
                        "Expected $expectedErrCode render diagnostic in ${failedDispatch.diagnostics}",
                    )
                    assertEquals(1, surface.liveGuestVmCountForTest)

                    // Old handler on screen must NOT dispatch while inert:
                    val staleAttempt = surface.dispatch(btnId, "click", ready.frame.frameRevision, ready.frame.runtimeEpoch)
                    assertTrue(staleAttempt.diagnostics.any { it.code == "STALE_EVENT" })

                    // Later valid source revision recovers interactivity cleanly:
                    val recovered = surface.setSource(
                        2,
                        """export default function Recovered() { const [k, setK] = useState(0); return <Button onClick={() => setK(k + 1)}>{"ok:" + String(k)}</Button>; }""",
                        finished = true,
                    )
                    assertTrue(recovered.interactionEnabled, "Later valid source must recover after $failureMode")
                    assertEquals(InertReason.NONE, recovered.inertReason)
                    val recBtn = findButtonId(recovered)
                    val recClick = surface.dispatch(recBtn, "click", recovered.frame.frameRevision, recovered.frame.runtimeEpoch)
                    assertTrue(recClick.frame.toString().contains("ok:1"))
                    assertEquals(1, surface.liveGuestVmCountForTest)
                }

                // 2a-bis. Normal setSource (preview & strict finished=true) after an interactive frame: render #1 triggers post-SVG correction, fallback render #2 fails -> no exception escapes setSource, old handlers disabled, later valid source recovers!
                engine.createSurface("p13-setsource-$failureMode", catalog = cat, useCells = true).use { surface ->
                    val baseInteractive = surface.setSource(
                        1,
                        """export default function Base() { const [c, setC] = useState(0); return <Button onClick={() => setC(c + 1)}>base:{String(c)}</Button>; }""",
                        finished = true,
                    )
                    assertTrue(baseInteractive.interactionEnabled)
                    val oldBtn = findButtonId(baseInteractive)

                    val setSourceTrap = """
                        let n = 0;
                        export default function SourceTrap() {
                          n += 1;
                          if (n >= 2) {
                            $failExpr
                          }
                          return <svg width={20} height={20}><rect width={10} height={10} fill="url(#missing)" /></svg>;
                        }
                    """.trimIndent()

                    val failedSetSource = surface.setSource(2, setSourceTrap, finished = true)
                    assertFalse(failedSetSource.interactionEnabled, "Failed setSource fallback ($failureMode) must leave surface non-interactive")
                    assertEquals(SurfaceStatus.FINAL_INVALID, failedSetSource.status)
                    assertEquals(InertReason.FINAL_INVALID, failedSetSource.inertReason)
                    assertTrue(failedSetSource.effects.isEmpty())
                    assertTrue(failedSetSource.diagnostics.any { it.code == expectedErrCode && it.phase == "render" })
                    assertEquals(1, surface.liveGuestVmCountForTest)

                    // Old handler from revision 1 must be rejected:
                    val oldClick = surface.dispatch(oldBtn, "click", baseInteractive.frame.frameRevision, baseInteractive.frame.runtimeEpoch)
                    assertTrue(oldClick.diagnostics.any { it.code == "STALE_EVENT" })

                    // Later valid source recovers:
                    val recovered = surface.setSource(
                        3,
                        """export default function RecoveredSource() { const [c, setC] = useState(0); return <Button onClick={() => setC(c + 1)}>rec:{String(c)}</Button>; }""",
                        finished = true,
                    )
                    assertTrue(recovered.interactionEnabled)
                    assertEquals(SurfaceStatus.READY, recovered.status)
                    assertEquals(1, surface.liveGuestVmCountForTest)
                }

                // 2b. Fresh-candidate finishSource (after incremental preview at nowMs=0, finalized at nowMs=5000 so wholeTreesOnly is still false on entry to finishSource!) triggers post-SVG correction on candidate render #1, then fallback render #2 fails -> FINAL_INVALID, candidateGuest closed (liveGuestVmCountForTest == 1), old handlers disabled, later source recovers!
                engine.createSurface("p13-finish-$failureMode", catalog = cat, useCells = true).use { surface ->
                    val candidateSrc = """
                        let renders = 0;
                        export default function CandidateTrap() {
                          const [x, setX] = useState(0);
                          if (performance.now() < 1000) {
                            return <Button onClick={() => setX(x + 1)}>preview</Button>;
                          }
                          renders += 1;
                          if (renders >= 2) {
                            $failExpr
                          }
                          return <svg width={20} height={20}><rect width={10} height={10} fill="url(#missing)" /></svg>;
                        }
                    """.trimIndent()
                    val previewCommit = surface.appendSource(1, 0, candidateSrc, nowMs = 0L)
                    assertTrue(previewCommit.interactionEnabled, "Preview before finishSource must be interactive")
                    val oldBtn = findButtonId(previewCommit)
                    assertEquals(1, surface.liveGuestVmCountForTest)

                    val finished = surface.finishSource(1, nowMs = 5000L)
                    assertFalse(finished.interactionEnabled, "Failed candidate fallback ($failureMode) must be non-interactive")
                    assertEquals(SurfaceStatus.FINAL_INVALID, finished.status)
                    assertEquals(InertReason.FINAL_INVALID, finished.inertReason)
                    assertTrue(finished.effects.isEmpty(), "Failed candidate finishSource must return empty effects")
                    assertTrue(
                        finished.diagnostics.any { it.code == expectedErrCode && it.phase == "render" },
                        "Expected $expectedErrCode diagnostic in ${finished.diagnostics}",
                    )
                    assertEquals(
                        1,
                        surface.liveGuestVmCountForTest,
                        "Uninstalled candidateGuest VM MUST be closed when fallback render fails ($failureMode)",
                    )

                    val rejectedClick = surface.dispatch(oldBtn, "click", previewCommit.frame.frameRevision, previewCommit.frame.runtimeEpoch)
                    assertTrue(rejectedClick.diagnostics.any { it.code == "STALE_EVENT" })

                    // Subsequent valid sourceRevision 2 recovers cleanly with exactly 1 live VM:
                    val recovered = surface.setSource(
                        2,
                        """export default function Clean2() { const [v, setV] = useState(0); return <Button onClick={() => setV(v + 1)}>{"v:" + String(v)}</Button>; }""",
                        finished = true,
                    )
                    assertTrue(recovered.interactionEnabled)
                    assertEquals(SurfaceStatus.READY, recovered.status)
                    assertEquals(1, surface.liveGuestVmCountForTest)
                }
            }
        }
    }

    @Test
    fun p13bFallbackFailureRollsBackCurrentCallSharedWriteWhilePreservingPreExistingInFlightOperations() {
        val limits = RuntimeLimits(
            sourceUpdateBudgetMs = 80L,
            dispatchBudgetMs = 80L,
            tickBudgetMs = 40L,
            compilerBudgetMs = 400L,
        )
        SproutEngine.prepare(limits = limits).use { engine ->
            val cat = build.raft.sprout.protocol.RAFT_UI_CATALOG

            fun findButtonId(commit: FrameCommit): String {
                fun walk(nodes: List<build.raft.sprout.protocol.TreeNode>): String? {
                    for (n in nodes) {
                        if (n is build.raft.sprout.protocol.TreeNode.Element) {
                            if (n.type == "Button") return n.id
                            walk(n.children)?.let { return it }
                        }
                    }
                    return null
                }
                return checkNotNull(walk(commit.frame.root)) { "Expected Button in frame ${commit.frame}" }
            }

            for (failureMode in listOf("throw", "budget")) {
                val failExpr = if (failureMode == "throw") {
                    """throw new Error("p13b-fallback-failure");"""
                } else {
                    """while (true) {}"""
                }
                val expectedErrCode = if (failureMode == "throw") "RUNTIME_ERROR" else "INTERRUPTED"

                // Part A: Idle ledger + shared write + action + openLink on fallback failure ->
                // zero phantom pending operation, zero phantom guest overlay, and later valid source shared write emits real ProposeState and settles!
                engine.createSurface(
                    surfaceId = "p13b-idle-$failureMode",
                    catalog = cat,
                    initialState = buildJsonObject { put("n", 0) },
                    initialStateRevision = 1L,
                    useCells = true,
                ).use { surface ->
                    val dispatchSharedTrapSrc = """
                        let fallbackCounter = 0;
                        export default function DispatchSharedTrap() {
                          const [n, setN] = useSharedState("n", 0);
                          const [armed, setArmed] = useState(false);
                          if (!armed) {
                            return (
                              <Button
                                onClick={() => {
                                  setN(n + 1);
                                  raft.reply("suppressed-reply");
                                  raft.openLink("https://example.com");
                                  setArmed(true);
                                  setTimeout(() => setArmed(false), 100);
                                }}
                              >
                                {"shared:" + String(n)}
                              </Button>
                            );
                          }
                          fallbackCounter += 1;
                          if (fallbackCounter >= 2) {
                            $failExpr
                          }
                          return <svg width={20} height={20}><rect width={10} height={10} fill="url(#missing)" /></svg>;
                        }
                    """.trimIndent()

                    val ready = surface.setSource(1, dispatchSharedTrapSrc, nowMs = 0L, finished = true)
                    assertTrue(ready.interactionEnabled)
                    assertTrue(ready.frame.toString().contains("shared:0"))
                    assertTrue(surface.pendingOperations().isEmpty())

                    // 1) First failing dispatch: assert zero effects, zero phantom pending batch, AND no phantom guest overlay when same-VM timer recovers:
                    val btn1 = findButtonId(ready)
                    val failed1 = surface.dispatch(btn1, "click", ready.frame.frameRevision, ready.frame.runtimeEpoch, nowMs = 10L)
                    assertFalse(failed1.interactionEnabled)
                    assertEquals(InertReason.FRAME_REJECTED, failed1.inertReason)
                    assertTrue(failed1.effects.isEmpty(), "Failed fallback dispatch ($failureMode) must emit zero effects")
                    assertEquals(0, failed1.pendingStateOperations)
                    assertTrue(surface.pendingOperations().isEmpty(), "Failed fallback dispatch ($failureMode) must leave zero phantom pending operations")
                    assertEquals(null, surface.uncertainOperation())
                    assertTrue(surface.retryState().effects.isEmpty())
                    assertTrue(failed1.diagnostics.any { it.code == expectedErrCode && it.phase == "render" })

                    val tickRecovered = surface.tickWithDiagnostics(nowMs = 200L)
                    assertTrue(tickRecovered.changed, "Same-VM timer recovery must commit valid frame")
                    assertTrue(tickRecovered.interactionEnabled)
                    assertTrue(
                        tickRecovered.frame.toString().contains("shared:0"),
                        "Guest shared overlay must be rolled back to 0 (no phantom shared:1) on fallback failure ($failureMode): ${tickRecovered.frame}",
                    )
                }

                // 2) Exact source-switch persistence sequence without timer recovery (wholeTreesOnly is false on fresh surface):
                engine.createSurface(
                    surfaceId = "p13b-switch-$failureMode",
                    catalog = cat,
                    initialState = buildJsonObject { put("n", 0) },
                    initialStateRevision = 1L,
                    useCells = true,
                ).use { surface ->
                    val trapSrc = """
                        let fallbackCounter = 0;
                        export default function DispatchSwitchTrap() {
                          const [n, setN] = useSharedState("n", 0);
                          const [armed, setArmed] = useState(false);
                          if (!armed) {
                            return (
                              <Button
                                onClick={() => {
                                  setN(n + 1);
                                  raft.reply("suppressed");
                                  setArmed(true);
                                }}
                              >
                                {"shared:" + String(n)}
                              </Button>
                            );
                          }
                          fallbackCounter += 1;
                          if (fallbackCounter >= 2) {
                            $failExpr
                          }
                          return <svg width={20} height={20}><rect width={10} height={10} fill="url(#missing)" /></svg>;
                        }
                    """.trimIndent()

                    val ready = surface.setSource(1, trapSrc, finished = true)
                    val btnId = findButtonId(ready)
                    val failedDispatch = surface.dispatch(btnId, "click", ready.frame.frameRevision, ready.frame.runtimeEpoch)
                    assertFalse(failedDispatch.interactionEnabled)
                    assertEquals(InertReason.FRAME_REJECTED, failedDispatch.inertReason)
                    assertTrue(failedDispatch.effects.isEmpty())
                    assertEquals(0, failedDispatch.pendingStateOperations)
                    assertTrue(surface.pendingOperations().isEmpty())
                    assertTrue(surface.retryState().effects.isEmpty())

                    // Switch directly to valid sourceRevision 2: must NOT carry a phantom withdrawn activeOut!
                    val recoveredSrc = """
                        export default function RecoveredShared() {
                          const [n, setN] = useSharedState("n", 0);
                          return <Button onClick={() => setN(n + 1)}>{"saved:" + String(n)}</Button>;
                        }
                    """.trimIndent()
                    val recovered = surface.setSource(2, recoveredSrc, finished = true)
                    assertTrue(recovered.interactionEnabled)
                    assertTrue(recovered.droppedOperations.isEmpty(), "No phantom dropped operations on source switch")
                    assertTrue(recovered.diagnostics.none { it.code == "STATE_CONFLICT" })
                    assertTrue(recovered.frame.toString().contains("saved:0"))

                    val recBtn = findButtonId(recovered)
                    val saveClick = surface.dispatch(recBtn, "click", recovered.frame.frameRevision, recovered.frame.runtimeEpoch)
                    assertTrue(saveClick.interactionEnabled)
                    val realPropose = saveClick.effects.filterIsInstance<OutboundEffect.ProposeState>().singleOrNull()
                    checkNotNull(realPropose) {
                        "Shared write after fallback failure ($failureMode) must promote and emit ProposeState, got effects=${saveClick.effects}"
                    }
                    assertEquals(1L, realPropose.baseRevision)
                    assertEquals(listOf(SharedStateOp.Set("n", JsonPrimitive(1))), realPropose.operations)
                    assertEquals(1, saveClick.pendingStateOperations)

                    val settled = surface.applyStateReceipt(
                        StateReceipt.Accepted(
                            operationId = realPropose.operationId,
                            revision = 2L,
                            state = buildJsonObject { put("n", 1) },
                        ),
                    )
                    assertTrue(settled.diagnostics.isEmpty(), "Expected clean Accepted settlement, got ${settled.diagnostics}")
                    assertEquals(0, settled.pendingStateOperations)
                    assertTrue(surface.pendingOperations().isEmpty())
                    assertEquals(2L, settled.frame.stateRevision)
                    assertTrue(settled.frame.toString().contains("saved:1"))
                }

                // Part B: Pre-existing genuine in-flight ProposeState + ActionRequest control (both Accepted & Conflict receipts):
                for (receiptMode in listOf("accepted", "conflict")) {
                    engine.createSurface(
                        surfaceId = "p13b-inflight-$failureMode-$receiptMode",
                        catalog = cat,
                        initialState = buildJsonObject {
                            put("n", 0)
                            put("tag", "init")
                        },
                        initialStateRevision = 1L,
                        useCells = true,
                    ).use { surface ->
                        val inFlightTrapSrc = """
                            let fallbackCounter = 0;
                            export default function InFlightControlTrap() {
                              const [n, setN] = useSharedState("n", 0);
                              const [step, setStep] = useState(0);
                              const [armed, setArmed] = useState(false);
                              if (!armed) {
                                return (
                                  <Button
                                    onClick={() => {
                                      if (step === 0) {
                                        setN(1);
                                        raft.reply("genuine-first");
                                        setStep(1);
                                      } else {
                                        setN(2);
                                        raft.reply("suppressed-second");
                                        raft.openLink("https://example.com");
                                        setArmed(true);
                                      }
                                    }}
                                  >
                                    {"step:" + String(step) + ":n:" + String(n)}
                                  </Button>
                                );
                              }
                              fallbackCounter += 1;
                              if (fallbackCounter >= 2) {
                                $failExpr
                              }
                              return <svg width={20} height={20}><rect width={10} height={10} fill="url(#missing)" /></svg>;
                            }
                        """.trimIndent()

                        val ready = surface.setSource(1, inFlightTrapSrc, finished = true)
                        val btn0 = findButtonId(ready)

                        // Click 1: Genuine in-flight shared write (n -> 1) and genuine ActionRequest ("genuine-first")
                        val genuineCommit = surface.dispatch(btn0, "click", ready.frame.frameRevision, ready.frame.runtimeEpoch)
                        assertTrue(genuineCommit.interactionEnabled)
                        val genuineProp = genuineCommit.effects.filterIsInstance<OutboundEffect.ProposeState>().single()
                        val genuineAct = genuineCommit.effects.filterIsInstance<OutboundEffect.ActionRequest>().single()
                        assertEquals(1L, genuineProp.baseRevision)
                        assertEquals(listOf(SharedStateOp.Set("n", JsonPrimitive(1))), genuineProp.operations)
                        assertEquals(1, surface.pendingOperations().size)

                        // Click 2: Writes n -> 2 + second reply + openLink, then fails in whole-tree fallback!
                        val btn1 = findButtonId(genuineCommit)
                        val failedSecond = surface.dispatch(btn1, "click", genuineCommit.frame.frameRevision, genuineCommit.frame.runtimeEpoch)
                        assertFalse(failedSecond.interactionEnabled)
                        assertEquals(InertReason.FRAME_REJECTED, failedSecond.inertReason)
                        assertTrue(failedSecond.effects.isEmpty())
                        assertTrue(failedSecond.diagnostics.any { it.code == expectedErrCode && it.phase == "render" })

                        // Genuine Click 1 operation MUST remain intact with its original ID, baseRevision, and operations body:
                        assertEquals(1, failedSecond.pendingStateOperations)
                        val preservedPending = surface.pendingOperations().single()
                        assertEquals(genuineProp.operationId, preservedPending.operationId)
                        assertEquals(genuineProp.baseRevision, preservedPending.baseRevision)
                        assertEquals(genuineProp.operations, preservedPending.operations)
                        assertTrue(preservedPending.sent)

                        // Uncertain + retryState must replay the exact original Click 1 request:
                        val uncCommit = surface.applyStateReceipt(
                            StateReceipt.Uncertain(operationId = genuineProp.operationId, reason = "timeout"),
                        )
                        assertTrue(uncCommit.diagnostics.any { it.code == "STATE_UNCERTAIN" })
                        val retried = surface.retryState().effects.filterIsInstance<OutboundEffect.ProposeState>().single()
                        assertEquals(genuineProp.operationId, retried.operationId)
                        assertEquals(genuineProp.baseRevision, retried.baseRevision)
                        assertEquals(genuineProp.operations, retried.operations)

                        // Genuine Click 1 ActionRequest receipt must settle cleanly, while any unreturned request ID is STALE_RECEIPT:
                        val actSettled = surface.applyActionResult(
                            ActionResultReceipt(requestId = genuineAct.requestId, status = "ok"),
                        )
                        assertTrue(actSettled.diagnostics.none { it.code == "STALE_RECEIPT" })
                        val bogusAct = surface.applyActionResult(
                            ActionResultReceipt(requestId = "never-sent-req-id", status = "ok"),
                        )
                        assertTrue(bogusAct.diagnostics.any { it.code == "STALE_RECEIPT" })

                        // Settle the genuine Click 1 state operation:
                        if (receiptMode == "accepted") {
                            val settled1 = surface.applyStateReceipt(
                                StateReceipt.Accepted(
                                    operationId = genuineProp.operationId,
                                    revision = 2L,
                                    state = buildJsonObject {
                                        put("n", 1)
                                        put("tag", "init")
                                    },
                                ),
                            )
                            assertTrue(
                                settled1.diagnostics.none { it.code == "STALE_RECEIPT" || it.code == "STATE_CONFLICT" },
                                "Genuine in-flight Accepted receipt must succeed cleanly ($failureMode): ${settled1.diagnostics}",
                            )
                            assertEquals(0, settled1.pendingStateOperations)
                            assertTrue(surface.pendingOperations().isEmpty())
                            assertEquals(2L, settled1.frame.stateRevision)

                            val rec = surface.setSource(
                                2,
                                """export default function Next() { const [n, setN] = useSharedState("n", 0); return <Button onClick={() => setN(n + 1)}>{"saved:" + String(n)}</Button>; }""",
                                finished = true,
                            )
                            assertTrue(rec.frame.toString().contains("saved:1"))
                            val nextClick = surface.dispatch(findButtonId(rec), "click", rec.frame.frameRevision, rec.frame.runtimeEpoch)
                            val nextProp = nextClick.effects.filterIsInstance<OutboundEffect.ProposeState>().single()
                            assertEquals(2L, nextProp.baseRevision)
                            assertEquals(listOf(SharedStateOp.Set("n", JsonPrimitive(2))), nextProp.operations)
                            val settled2 = surface.applyStateReceipt(
                                StateReceipt.Accepted(
                                    operationId = nextProp.operationId,
                                    revision = 3L,
                                    state = buildJsonObject {
                                        put("n", 2)
                                        put("tag", "init")
                                    },
                                ),
                            )
                            assertEquals(3L, settled2.frame.stateRevision)
                            assertTrue(settled2.frame.toString().contains("saved:2"))
                        } else {
                            val conflicted1 = surface.applyStateReceipt(
                                StateReceipt.Conflict(
                                    operationId = genuineProp.operationId,
                                    revision = 2L,
                                    state = buildJsonObject {
                                        put("n", 99)
                                        put("tag", "server")
                                    },
                                ),
                            )
                            assertTrue(
                                conflicted1.diagnostics.none { it.code == "STALE_RECEIPT" },
                                "Genuine in-flight Conflict receipt must not be treated as stale ($failureMode): ${conflicted1.diagnostics}",
                            )
                            assertEquals(genuineProp.operationId, conflicted1.droppedOperations.single().operationId)
                            assertEquals(0, conflicted1.pendingStateOperations)
                            assertTrue(surface.pendingOperations().isEmpty())
                            assertEquals(2L, conflicted1.frame.stateRevision)

                            val rec = surface.setSource(
                                2,
                                """export default function NextConflict() { const [n, setN] = useSharedState("n", 0); return <Button onClick={() => setN(n + 1)}>{"saved:" + String(n)}</Button>; }""",
                                finished = true,
                            )
                            assertTrue(rec.frame.toString().contains("saved:99"))
                            val nextClick = surface.dispatch(findButtonId(rec), "click", rec.frame.frameRevision, rec.frame.runtimeEpoch)
                            val nextProp = nextClick.effects.filterIsInstance<OutboundEffect.ProposeState>().single()
                            assertEquals(2L, nextProp.baseRevision)
                            assertEquals(listOf(SharedStateOp.Set("n", JsonPrimitive(100))), nextProp.operations)
                            val settled2 = surface.applyStateReceipt(
                                StateReceipt.Accepted(
                                    operationId = nextProp.operationId,
                                    revision = 3L,
                                    state = buildJsonObject {
                                        put("n", 100)
                                        put("tag", "server")
                                    },
                                ),
                            )
                            assertEquals(3L, settled2.frame.stateRevision)
                            assertTrue(settled2.frame.toString().contains("saved:100"))
                        }
                    }
                }
            }
        }
    }
}
