package build.raft.sprout.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.File
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class ProtocolConformanceTest {
    private val json = Json { prettyPrint = false }

    private fun protocolDir(): File {
        val prop = System.getProperty("sprout.protocol.dir")
        val dir = if (!prop.isNullOrBlank()) File(prop) else File("../../packages/protocol")
        check(dir.isDirectory) { "Missing protocol directory at ${dir.absolutePath}" }
        return dir
    }

    private fun jsonElementsSemanticallyEqual(a: JsonElement, b: JsonElement): Boolean = when {
        a is JsonNull && b is JsonNull -> true
        a is JsonPrimitive && b is JsonPrimitive -> {
            if (a.isString != b.isString) {
                false
            } else if (a.isString) {
                a.content == b.content
            } else if (a.booleanOrNull != null || b.booleanOrNull != null) {
                a.booleanOrNull == b.booleanOrNull
            } else {
                val da = a.doubleOrNull
                val db = b.doubleOrNull
                da != null && db != null && da == db
            }
        }
        a is JsonArray && b is JsonArray ->
            a.size == b.size && a.indices.all { jsonElementsSemanticallyEqual(a[it], b[it]) }
        a is JsonObject && b is JsonObject ->
            a.keys == b.keys && a.keys.all { k -> jsonElementsSemanticallyEqual(a.getValue(k), b.getValue(k)) }
        else -> false
    }

    @Test
    fun limitsAndPrimitivesSchemasMatchKotlinProtocolDefinitions() {
        val limitsFile = File(protocolDir(), "schema/genui.limits.v1.json")
        val doc = json.parseToJsonElement(limitsFile.readText()).jsonObject
        assertEquals(GENUI_TREE_PROTOCOL_V1, doc["protocol"]?.jsonPrimitive?.content)
        val schemaLimits = doc["limits"]!!.jsonObject.mapValues { it.value.jsonPrimitive.int }
        assertEquals(schemaLimits, ProtocolLimits.asMap())

        val primsFile = File(protocolDir(), "schema/genui.primitives.v1.json")
        val primsDoc = json.parseToJsonElement(primsFile.readText()).jsonObject
        val parsedPrims = Catalog.primitivesFromJson(primsDoc)
        assertEquals(PORTABLE_PRIMITIVES_V1, parsedPrims.keys)
        assertEquals(DEFAULT_PORTABLE_PRIMITIVES_SCHEMA_V1, parsedPrims)
    }

    @Test
    fun all10Step5ProtocolAndSemanticVectorFilesPassCrossLanguageConsistency() {
        val vectorsDir = File(protocolDir(), "vectors")
        val primsFromSchema = Catalog.primitivesFromJson(
            json.parseToJsonElement(File(protocolDir(), "schema/genui.primitives.v1.json").readText()).jsonObject,
        )
        val vectorFiles = listOf(
            "valid.json",
            "invalid.json",
            "references.json",
            "open.json",
            "limits.json",
            "portable.json",
            "svg-defs-gradients.json",
        )
        var totalCases = 0
        var totalSteps = 0

        for (fileName in vectorFiles) {
            val doc = json.parseToJsonElement(File(vectorsDir, fileName).readText()).jsonObject
            assertEquals("genui.vectors/1", doc["format"]?.jsonPrimitive?.content)
            assertEquals(GENUI_TREE_PROTOCOL_V1, doc["protocol"]?.jsonPrimitive?.content)

            val catalogName = doc["catalog"]!!.jsonPrimitive.content
            val fullCatalog = Catalog.fromJson(
                json.parseToJsonElement(File(vectorsDir, catalogName).readText()).jsonObject,
            ).copy(portablePrimitives = primsFromSchema)

            for (caseEl in doc["cases"]!!.jsonArray) {
                totalCases += 1
                val caseObj = caseEl.jsonObject
                val caseName = caseObj["name"]!!.jsonPrimitive.content
                val isOpen = caseObj["open"]?.jsonPrimitive?.booleanOrNull == true
                val explicitProfile = caseObj["profile"]?.jsonPrimitive?.content
                val idPrefix = caseObj["idPrefix"]?.jsonPrimitive?.content ?: "t-"
                val useReferences = caseObj["references"]?.jsonPrimitive?.booleanOrNull == true

                val validationProfile = when {
                    explicitProfile == "web-open/1" -> ValidationProfile.WEB_OPEN_V1
                    explicitProfile == "portable/1" -> ValidationProfile.PORTABLE_V1
                    isOpen -> ValidationProfile.WEB_OPEN_V1
                    else -> ValidationProfile.PORTABLE_V1
                }
                val caseCatalog = if (validationProfile == ValidationProfile.WEB_OPEN_V1 || isOpen) {
                    fullCatalog
                } else {
                    fullCatalog.copy(open = null)
                }
                val refs = if (useReferences) TreeRefs("vec:$fileName:$caseName") else null
                val priorTrees = ArrayList<Pair<Int, Pair<JsonArray, List<TreeNode>>>>()

                for ((stepIdx, stepEl) in caseObj["steps"]!!.jsonArray.withIndex()) {
                    totalSteps += 1
                    val stepObj = stepEl.jsonObject
                    val rawFrame = stepObj["frame"]!!
                    val expectObj = stepObj["expect"]!!.jsonObject
                    val label = "$fileName :: $caseName [step $stepIdx]"

                    val outcome = SproutFrameValidator.validateFrame(
                        raw = rawFrame,
                        catalog = caseCatalog,
                        options = ValidateFrameOptions(
                            profile = validationProfile,
                            portableSpecMode = PortableSpecMode.V6_STRICT,
                            strictNullItems = true,
                            idPrefix = idPrefix,
                            refs = refs,
                        ),
                    )

                    val expectedError = expectObj["error"]?.jsonPrimitive?.content
                    val expectedRejected = expectObj["rejected"]?.jsonPrimitive?.booleanOrNull == true
                    val expectedNeedsFull = expectObj["needsFullSnapshot"]?.jsonPrimitive?.booleanOrNull
                    if (expectedError != null) {
                        assertEquals(expectedError, outcome.errorCode, "Expected error mismatch in $label")
                        assertTrue(outcome.needsFullSnapshot, "Expected needsFullSnapshot in $label")
                        continue
                    }
                    assertEquals(!expectedRejected, outcome.isAccepted, "Rejected status mismatch in $label (errorCode=${outcome.errorCode})")
                    if (expectedNeedsFull != null) {
                        assertEquals(expectedNeedsFull, outcome.needsFullSnapshot, "needsFullSnapshot mismatch in $label")
                    }

                    if ("tree" in expectObj) {
                        val actualTreeJson = JsonArray(outcome.tree.map { TreeNodeSerializer.encodeNode(it) })
                        val expectedTreeJson = expectObj["tree"]!!
                        assertTrue(
                            jsonElementsSemanticallyEqual(expectedTreeJson, actualTreeJson),
                            "Tree mismatch in $label\nExpected: $expectedTreeJson\nActual:   $actualTreeJson",
                        )
                    }

                    val expectedCodes = expectObj["codes"]!!.jsonArray.map { it.jsonPrimitive.content }.sorted()
                    val actualCodes = outcome.diagnostics.map { it.code }.sorted()
                    assertEquals(expectedCodes, actualCodes, "Diagnostic codes multiset mismatch in $label")

                    if ("stats" in expectObj) {
                        val expectStats = expectObj["stats"]!!.jsonObject
                        assertEquals(expectStats["nodes"]!!.jsonPrimitive.int, outcome.stats.nodes, "stats.nodes mismatch in $label")
                        assertEquals(expectStats["droppedProps"]!!.jsonPrimitive.int, outcome.stats.droppedProps, "stats.droppedProps mismatch in $label")
                        assertEquals(expectStats["droppedEvents"]!!.jsonPrimitive.int, outcome.stats.droppedEvents, "stats.droppedEvents mismatch in $label")
                        assertEquals(expectStats["unknownComponents"]!!.jsonPrimitive.int, outcome.stats.unknownComponents, "stats.unknownComponents mismatch in $label")
                    }

                    for ((prevIdx, snapAndLive) in priorTrees) {
                        val reencoded = JsonArray(snapAndLive.second.map { TreeNodeSerializer.encodeNode(it) })
                        assertTrue(
                            jsonElementsSemanticallyEqual(snapAndLive.first, reencoded),
                            "Step $prevIdx tree was retroactively mutated after $label",
                        )
                    }
                    priorTrees.add(stepIdx to (JsonArray(outcome.tree.map { TreeNodeSerializer.encodeNode(it) }) to outcome.tree))
                }
                if (caseName == "reference-expanded shape mutated by svg root check preserves prior frame tree") {
                    assertTrue(refs?.unsafeCssAnimationSeen == true, "Expected refs.unsafeCssAnimationSeen == true on post-tree SVG mutation")
                }
            }
        }

        assertTrue(totalCases >= 40, "Must execute all cases across all 6 vector files (got $totalCases)")
        assertTrue(totalSteps >= 50, "Must execute all multi-step vectors (got $totalSteps)")

        // ---- 7. `semantic.json`: `envelopes` (10 cases) + `frames` (5 cases) + `events` (12 cases) ----
        val semanticDoc = json.parseToJsonElement(File(vectorsDir, "semantic.json").readText()).jsonObject
        assertEquals("genui.semantic-vectors/1", semanticDoc["format"]?.jsonPrimitive?.content)
        val semanticCatalog = Catalog.fromJson(
            json.parseToJsonElement(File(vectorsDir, semanticDoc["catalog"]!!.jsonPrimitive.content).readText()).jsonObject,
        ).copy(open = null, portablePrimitives = primsFromSchema)

        val envelopeCases = semanticDoc["envelopes"]!!.jsonObject["cases"]!!.jsonArray
        assertEquals(10, envelopeCases.size)
        for (envEl in envelopeCases) {
            val envCase = envEl.jsonObject
            val caseName = envCase["name"]!!.jsonPrimitive.content
            val hostObj = envCase["host"]?.jsonObject
            val hostOverride = hostObj?.let {
                HostEnvelopeOverride(
                    surfaceId = it["surfaceId"]!!.jsonPrimitive.content,
                    surfaceGeneration = it["surfaceGeneration"]?.jsonPrimitive?.longOrNull,
                    sourceRevision = it["sourceRevision"]!!.jsonPrimitive.longOrNull!!,
                    stateRevision = it["stateRevision"]!!.jsonPrimitive.longOrNull!!,
                    catalogId = it["catalogId"]?.jsonPrimitive?.content,
                    catalogVersion = it["catalogVersion"]?.jsonPrimitive?.content,
                    profile = it["profile"]?.jsonPrimitive?.content,
                )
            }
            val expectObj = envCase["expect"]!!.jsonObject
            val outcome = SproutFrameValidator.validateFrame(
                raw = envCase["frame"]!!,
                catalog = semanticCatalog,
                options = ValidateFrameOptions(
                    profile = ValidationProfile.PORTABLE_V1,
                    hostEnvelope = hostOverride,
                ),
            )
            val expectRejected = expectObj["rejected"]?.jsonPrimitive?.booleanOrNull == true
            assertEquals(!expectRejected, outcome.isAccepted, "Envelope case '$caseName' rejected mismatch")
            if (expectRejected) {
                val expectedCodes = expectObj["codes"]!!.jsonArray.map { it.jsonPrimitive.content }.sorted()
                assertEquals(expectedCodes, outcome.diagnostics.map { it.code }.sorted(), "Envelope codes mismatch in '$caseName'")
            } else {
                val expectedEnv = expectObj["envelope"]!!.jsonObject
                val actualEnv = outcome.frame!!.toEnvelopeJson()
                assertTrue(
                    jsonElementsSemanticallyEqual(expectedEnv, actualEnv),
                    "Envelope mismatch in '$caseName'\nExpected: $expectedEnv\nActual:   $actualEnv",
                )
            }
        }

        val semanticFrames = semanticDoc["frames"]!!.jsonArray
        assertEquals(5, semanticFrames.size)
        for (caseEl in semanticFrames) {
            val caseObj = caseEl.jsonObject
            val caseName = caseObj["name"]!!.jsonPrimitive.content
            val refs = if (caseObj["references"]?.jsonPrimitive?.booleanOrNull == true) TreeRefs("sem:$caseName") else null
            for ((stepIdx, stepEl) in caseObj["steps"]!!.jsonArray.withIndex()) {
                val stepObj = stepEl.jsonObject
                val expectObj = stepObj["expect"]!!.jsonObject
                val label = "semantic.json :: $caseName [step $stepIdx]"
                val outcome = SproutFrameValidator.validateFrame(
                    raw = stepObj["frame"]!!,
                    catalog = semanticCatalog,
                    options = ValidateFrameOptions(
                        profile = ValidationProfile.PORTABLE_V1,
                        strictNullItems = true,
                        refs = refs,
                    ),
                )
                val expectRejected = expectObj["rejected"]?.jsonPrimitive?.booleanOrNull == true
                assertEquals(!expectRejected, outcome.isAccepted, "Accepted mismatch in $label")
                val expectNeedsFull = expectObj["needsFullSnapshot"]?.jsonPrimitive?.booleanOrNull == true
                assertEquals(expectNeedsFull, outcome.needsFullSnapshot, "needsFullSnapshot mismatch in $label")
                val expectedCodes = expectObj["codes"]!!.jsonArray.map { it.jsonPrimitive.content }.sorted()
                val actualCodes = outcome.diagnostics.map { it.code }.sorted()
                assertEquals(expectedCodes, actualCodes, "Diagnostic codes mismatch in $label")
                if ("tree" in expectObj) {
                    val actualTreeJson = JsonArray(outcome.tree.map { TreeNodeSerializer.encodeNode(it) })
                    assertTrue(
                        jsonElementsSemanticallyEqual(expectObj["tree"]!!, actualTreeJson),
                        "Tree mismatch in $label\nExpected: ${expectObj["tree"]}\nActual:   $actualTreeJson",
                    )
                }
            }
        }

        val eventsSection = semanticDoc["events"]!!.jsonObject
        val statesMap = eventsSection["states"]!!.jsonObject
        val eventCases = eventsSection["cases"]!!.jsonArray
        assertEquals(12, eventCases.size)
        for (evCaseEl in eventCases) {
            val evCase = evCaseEl.jsonObject
            val caseName = evCase["name"]!!.jsonPrimitive.content
            val stateObj = statesMap[evCase["state"]!!.jsonPrimitive.content]!!.jsonObject
            val frameObj = stateObj["frame"]!!.jsonObject
            val tree = stateObj["tree"]!!.jsonArray.map { json.decodeFromJsonElement(TreeNodeSerializer, it) }
            val ev = evCase["event"]!!.jsonObject
            val staleReason = SproutEventValidator.staleEventReason(
                committedSurfaceId = stateObj["surfaceId"]!!.jsonPrimitive.content,
                committedRuntimeEpoch = stateObj["runtimeEpoch"]!!.jsonPrimitive.longOrNull!!,
                tableIsCurrent = stateObj["tableIsCurrent"]!!.jsonPrimitive.booleanOrNull!!,
                committedFrameRuntimeEpoch = frameObj["runtimeEpoch"]!!.jsonPrimitive.longOrNull!!,
                committedFrameRevision = frameObj["frameRevision"]!!.jsonPrimitive.longOrNull!!,
                committedTree = tree,
                eventSurfaceId = ev["surfaceId"]!!.jsonPrimitive.content,
                eventEpoch = ev["epoch"]!!.jsonPrimitive.longOrNull!!,
                eventFrameRevision = ev["frameRevision"]!!.jsonPrimitive.longOrNull!!,
                nodeId = ev["nodeId"]!!.jsonPrimitive.content,
                eventName = ev["name"]!!.jsonPrimitive.content,
                handler = ev["handler"]!!.jsonPrimitive.int,
            )
            val actualStatus = if (staleReason == null) "live" else "stale"
            assertEquals(evCase["expect"]!!.jsonPrimitive.content, actualStatus, "Event liveness mismatch in '$caseName' (reason=$staleReason)")
        }

        // ---- 8. `portable-semantic.json`: `colors`, `viewBoxes`, `fontWeights`, `fractions`, `paths`, `transforms`, and `frames` ----
        val portSemDoc = json.parseToJsonElement(File(vectorsDir, "portable-semantic.json").readText()).jsonObject
        for (cEl in portSemDoc["colors"]!!.jsonArray) {
            val cObj = cEl.jsonObject
            val expected = (cObj["out"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
            val actual = PortableV6Spec.normalizeColor(cObj["in"], allowSvgNoneAndGradient = false)
            assertEquals(expected, actual, "portable-semantic color mismatch for ${cObj["in"]}")
        }
        for (vEl in portSemDoc["viewBoxes"]!!.jsonArray) {
            val vObj = vEl.jsonObject
            val expected = (vObj["out"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
            val actual = PortableV6Spec.parseViewBox(vObj["in"])?.content
            assertEquals(expected, actual, "portable-semantic viewBox mismatch for ${vObj["in"]}")
        }
        for (fwEl in portSemDoc["fontWeights"]!!.jsonArray) {
            val fwObj = fwEl.jsonObject
            val expected = (fwObj["out"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.intOrNull
            val actual = PortableV6Spec.parseFontWeight(fwObj["in"])?.intOrNull
            assertEquals(expected, actual, "portable-semantic fontWeight mismatch for ${fwObj["in"]}")
        }
        for (frEl in portSemDoc["fractions"]!!.jsonArray) {
            val frObj = frEl.jsonObject
            val expected = (frObj["out"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.doubleOrNull
            val actual = PortableV6Spec.parseFraction(frObj["in"])
            if (expected == null) {
                assertNull(actual, "portable-semantic fraction should be null for ${frObj["in"]}")
            } else {
                assertNotNull(actual, "portable-semantic fraction should parse for ${frObj["in"]}")
                assertTrue(abs(expected - actual) < 1e-9, "portable-semantic fraction mismatch for ${frObj["in"]}")
            }
        }
        for (pEl in portSemDoc["paths"]!!.jsonArray) {
            val pObj = pEl.jsonObject
            val d = pObj["d"]!!.jsonPrimitive.content
            val expected = pObj["valid"]!!.jsonPrimitive.booleanOrNull!!
            assertEquals(expected, PortableV6Spec.isValidSvgPathData(d), "portable-semantic path mismatch for '$d'")
        }
        for (tEl in portSemDoc["transforms"]!!.jsonArray) {
            val tObj = tEl.jsonObject
            val expectedText = (tObj["text"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
            val parsed = PortableV6Spec.parseSvgTransform(tObj["in"])
            if (expectedText == null) {
                assertNull(parsed, "portable-semantic transform should be rejected for ${tObj["in"]}")
            } else {
                assertNotNull(parsed, "portable-semantic transform should parse for ${tObj["in"]}")
                assertEquals(expectedText, parsed.canonical, "portable-semantic transform text mismatch for ${tObj["in"]}")
                for (ptEl in tObj["points"]!!.jsonArray) {
                    val pt = ptEl.jsonObject
                    val fx = pt["from"]!!.jsonArray[0].jsonPrimitive.doubleOrNull!!
                    val fy = pt["from"]!!.jsonArray[1].jsonPrimitive.doubleOrNull!!
                    val tx = pt["to"]!!.jsonArray[0].jsonPrimitive.doubleOrNull!!
                    val ty = pt["to"]!!.jsonArray[1].jsonPrimitive.doubleOrNull!!
                    val (ax, ay) = parsed.matrix.mapPoint(fx, fy)
                    assertTrue(abs(ax - tx) <= 1e-9 && abs(ay - ty) <= 1e-9, "transform point mismatch for ${tObj["in"]}: ($ax,$ay) != ($tx,$ty)")
                }
            }
        }
        for (fCaseEl in portSemDoc["frames"]!!.jsonArray) {
            val fCase = fCaseEl.jsonObject
            val caseName = fCase["name"]!!.jsonPrimitive.content
            for ((stepIdx, stepEl) in fCase["steps"]!!.jsonArray.withIndex()) {
                val stepObj = stepEl.jsonObject
                val expectObj = stepObj["expect"]!!.jsonObject
                val label = "portable-semantic.json :: $caseName [step $stepIdx]"
                val outcome = SproutFrameValidator.validateFrame(
                    raw = stepObj["frame"]!!,
                    catalog = semanticCatalog,
                    options = ValidateFrameOptions(profile = ValidationProfile.PORTABLE_V1),
                )
                val expectedCodes = expectObj["codes"]!!.jsonArray.map { it.jsonPrimitive.content }.sorted()
                val actualCodes = outcome.diagnostics.map { it.code }.sorted()
                assertEquals(expectedCodes, actualCodes, "Codes mismatch in $label")
                if ("tree" in expectObj) {
                    val actualTreeJson = JsonArray(outcome.tree.map { TreeNodeSerializer.encodeNode(it) })
                    assertTrue(
                        jsonElementsSemanticallyEqual(expectObj["tree"]!!, actualTreeJson),
                        "Tree mismatch in $label\nExpected: ${expectObj["tree"]}\nActual:   $actualTreeJson",
                    )
                }
            }
        }

        // ---- 9. `resources-semantic.json`: all 11 resource-gating cases ----
        val resSemDoc = json.parseToJsonElement(File(vectorsDir, "resources-semantic.json").readText()).jsonObject
        val fullCatalogWithOpen = Catalog.fromJson(
            json.parseToJsonElement(File(vectorsDir, resSemDoc["catalog"]!!.jsonPrimitive.content).readText()).jsonObject,
        ).copy(portablePrimitives = primsFromSchema)

        for (rCaseEl in resSemDoc["cases"]!!.jsonArray) {
            val rCase = rCaseEl.jsonObject
            val caseName = rCase["name"]!!.jsonPrimitive.content
            val profileStr = rCase["profile"]!!.jsonPrimitive.content
            val resolverEl = rCase["resolver"]
            val resolverMap: Map<String, String>? = if (resolverEl is JsonObject) {
                resolverEl.mapValues { it.value.jsonPrimitive.content }
            } else {
                null
            }
            val resolverFn: ResourceResolver? = resolverMap?.let { map -> { url, _ -> map[url] } }
            val policyObj = rCase["policy"]?.jsonObject
            val resourcePolicy: ResourcePolicy? = policyObj?.let { p ->
                val blobsSet = p["blobs"]?.jsonArray?.map { it.jsonPrimitive.content }?.toSet()
                ResourcePolicy(
                    origins = p["origins"]?.jsonArray?.map { it.jsonPrimitive.content },
                    httpOrigins = p["httpOrigins"]?.jsonArray?.map { it.jsonPrimitive.content },
                    resourceBase = p["resourceBase"]?.jsonPrimitive?.content,
                    ownsBlob = blobsSet?.let { allowedBlobs -> { url -> url in allowedBlobs } },
                )
            }
            val publicClasses: Map<String, String>? = rCase["publicClasses"]?.jsonObject
                ?.mapValues { it.value.jsonPrimitive.content }
            val profile = if (profileStr == "web-open/1") ValidationProfile.WEB_OPEN_V1 else ValidationProfile.PORTABLE_V1
            val cat = if (profile == ValidationProfile.WEB_OPEN_V1) fullCatalogWithOpen else fullCatalogWithOpen.copy(open = null)

            for ((stepIdx, stepEl) in rCase["steps"]!!.jsonArray.withIndex()) {
                val stepObj = stepEl.jsonObject
                val expectObj = stepObj["expect"]!!.jsonObject
                val label = "resources-semantic.json :: $caseName [step $stepIdx]"
                val outcome = SproutFrameValidator.validateFrame(
                    raw = stepObj["frame"]!!,
                    catalog = cat,
                    options = ValidateFrameOptions(
                        profile = profile,
                        resolveResource = resolverFn,
                        resourcePolicy = resourcePolicy,
                        publicClasses = publicClasses,
                    ),
                )
                val expectedCodes = expectObj["codes"]!!.jsonArray.map { it.jsonPrimitive.content }.sorted()
                val actualCodes = outcome.diagnostics.map { it.code }.sorted()
                assertEquals(expectedCodes, actualCodes, "Codes mismatch in $label")
                if ("tree" in expectObj) {
                    val actualTreeJson = JsonArray(outcome.tree.map { TreeNodeSerializer.encodeNode(it) })
                    assertTrue(
                        jsonElementsSemanticallyEqual(expectObj["tree"]!!, actualTreeJson),
                        "Tree mismatch in $label\nExpected: ${expectObj["tree"]}\nActual:   $actualTreeJson",
                    )
                }
            }
        }

        // ---- 10. `session-semantic.json`: `eventArguments` kinds & all argument validation cases ----
        val sessSemDoc = json.parseToJsonElement(File(vectorsDir, "session-semantic.json").readText()).jsonObject
        val evArgsObj = sessSemDoc["eventArguments"]!!.jsonObject
        for ((evName, expectedKindEl) in evArgsObj["kinds"]!!.jsonObject) {
            assertEquals(
                expectedKindEl.jsonPrimitive.content,
                SproutEventValidator.eventArgumentKindFor(evName),
                "eventArgumentKind mismatch for '$evName'",
            )
        }
        for ((idx, argCaseEl) in evArgsObj["cases"]!!.jsonArray.withIndex()) {
            val argCase = argCaseEl.jsonObject
            val kind = argCase["kind"]!!.jsonPrimitive.content
            val args = argCase["args"]!!.jsonArray
            val expectedValid = argCase["valid"]!!.jsonPrimitive.booleanOrNull!!
            val err = SproutEventValidator.validateEventArgsByKind(kind, args)
            assertEquals(expectedValid, err == null, "eventArguments case #$idx ($kind, $args) mismatch: err=$err")
        }

        // ---- 11. `controlled.json`: hand-derived `controlledProps` frame & event limit vectors ----
        val controlledFile = File(vectorsDir, "controlled.json")
        if (controlledFile.isFile) {
            val ctrlDoc = json.parseToJsonElement(controlledFile.readText()).jsonObject
            assertEquals("genui.controlled-vectors/1", ctrlDoc["format"]?.jsonPrimitive?.content)
            val ctrlCatalog = Catalog.fromJson(ctrlDoc["catalog"]!!.jsonObject).copy(open = null, portablePrimitives = primsFromSchema)
            for (fEl in ctrlDoc["frames"]!!.jsonArray) {
                val fc = fEl.jsonObject
                val fcName = fc["name"]!!.jsonPrimitive.content
                val fcExp = fc["expect"]!!.jsonObject
                val res = SproutFrameValidator.validateFrame(fc["frame"]!!, ctrlCatalog)
                val expRejected = fcExp["rejected"]!!.jsonPrimitive.booleanOrNull!!
                assertEquals(!expRejected, res.isAccepted, "controlled.json frame '$fcName' rejected mismatch")
                val expCodes = fcExp["codes"]!!.jsonArray.map { it.jsonPrimitive.content }.sorted()
                assertEquals(expCodes, res.diagnostics.map { it.code }.sorted(), "controlled.json frame '$fcName' codes mismatch")
                fcExp["field"]?.jsonPrimitive?.content?.let { expField ->
                    assertEquals(expField, res.diagnostics.last().field, "controlled.json frame '$fcName' field mismatch")
                }
                fcExp["nodeId"]?.jsonPrimitive?.content?.let { expNodeId ->
                    assertEquals(expNodeId, res.diagnostics.last().nodeId, "controlled.json frame '$fcName' nodeId mismatch")
                }
                fcExp["props"]?.jsonObject?.let { expPropsMap ->
                    fun byId(nodes: List<TreeNode>, target: String): TreeNode.Element? {
                        for (n in nodes) {
                            if (n is TreeNode.Element) {
                                if (n.id == target) return n
                                byId(n.children, target)?.let { return it }
                            }
                        }
                        return null
                    }
                    for ((nid, expP) in expPropsMap) {
                        val found = assertNotNull(byId(res.tree, nid), "Missing node '$nid' in controlled.json '$fcName'")
                        assertTrue(jsonElementsSemanticallyEqual(expP, found.props), "Props mismatch for '$nid' in controlled.json '$fcName'")
                    }
                }
            }
            for ((idx, evEl) in ctrlDoc["events"]!!.jsonArray.withIndex()) {
                val evCase = evEl.jsonObject
                val comp = evCase["component"]!!.jsonPrimitive.content
                val evName = evCase["event"]!!.jsonPrimitive.content
                val expLimit = evCase["limit"]!!.jsonPrimitive.int
                val expValid = evCase["valid"]!!.jsonPrimitive.booleanOrNull!!
                val actualLimit = SproutEventValidator.eventTextLimit(ctrlCatalog, NodeKind.COMPONENT, comp)
                assertEquals(expLimit, actualLimit, "controlled.json event #$idx ($comp.$evName) limit mismatch")
                val err = SproutEventValidator.validateEventArgs(
                    eventName = evName,
                    args = evCase["args"]!!.jsonArray,
                    maxStringCodePoints = actualLimit,
                    componentEventArgs = ctrlCatalog.components[comp]?.eventArgs ?: emptyMap(),
                )
                assertEquals(expValid, err == null, "controlled.json event #$idx ($comp.$evName) valid mismatch: err=$err")
            }
        }
    }

    @Test
    fun specV8Section17ControlledPropsUnresolvedGradientNoneAndPremultipliedSrgbGradient() {
        val baseCatalog = Catalog.fromJson(
            json.parseToJsonElement(File(protocolDir(), "vectors/catalog.basic.json").readText()).jsonObject,
        )
        // Spec v8 §17 Item 4: controlled `Input.value` exceeding schema `max: 20` rejects the whole frame (`LIMIT_EXCEEDED`), and wrong type rejects (`INVALID_FRAME`)
        val controlledCatalog = baseCatalog.copy(
            open = null,
            components = baseCatalog.components.toMutableMap().apply {
                put("Input", getValue("Input").copy(controlledProps = setOf("value")))
            },
        )
        val overlimitControlledFrame = buildJsonObject {
            put("protocol", GENUI_TREE_PROTOCOL_V1)
            put("runtimeEpoch", 1)
            put("frameRevision", 1)
            put(
                "root",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("i", "/inp")
                            put("g", "c")
                            put("t", "Input")
                            put("p", buildJsonObject { put("value", "x".repeat(25)) })
                        },
                    )
                },
            )
        }
        val controlledRes = SproutFrameValidator.validateFrame(overlimitControlledFrame, controlledCatalog)
        assertFalse(controlledRes.isAccepted)
        assertEquals("LIMIT_EXCEEDED", controlledRes.errorCode)
        assertEquals("value", controlledRes.diagnostics.single().field)

        val wrongTypeControlledFrame = buildJsonObject {
            put("protocol", GENUI_TREE_PROTOCOL_V1)
            put("runtimeEpoch", 1)
            put("frameRevision", 1)
            put(
                "root",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("i", "/inp")
                            put("g", "c")
                            put("t", "Input")
                            put("p", buildJsonObject { put("value", true) })
                        },
                    )
                },
            )
        }
        val wrongTypeRes = SproutFrameValidator.validateFrame(wrongTypeControlledFrame, controlledCatalog)
        assertFalse(wrongTypeRes.isAccepted)
        assertEquals("INVALID_FRAME", wrongTypeRes.errorCode)

        // Spec v8 §17 Item 9: `unresolvedGradientPaint = "none"` records `PROP_DROPPED` AND sets `"fill": "none"` so runtime never falls back to `currentColor`
        val unresolvedGradFrame = buildJsonObject {
            put("protocol", GENUI_TREE_PROTOCOL_V1)
            put("runtimeEpoch", 1)
            put("frameRevision", 1)
            put(
                "root",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("i", "/svg")
                            put("g", "p")
                            put("t", "svg")
                            put(
                                "c",
                                buildJsonArray {
                                    add(
                                        buildJsonObject {
                                            put("i", "/svg/r")
                                            put("g", "p")
                                            put("t", "rect")
                                            put("p", buildJsonObject { put("fill", "url(#missing)") })
                                        },
                                    )
                                },
                            )
                        },
                    )
                },
            )
        }
        val nonePaintRes = SproutFrameValidator.validateFrame(
            unresolvedGradFrame,
            controlledCatalog,
            ValidateFrameOptions(unresolvedGradientPaint = "none"),
        )
        assertTrue(nonePaintRes.isAccepted)
        assertEquals(listOf("PROP_DROPPED"), nonePaintRes.diagnostics.map { it.code })
        val rectNode = (nonePaintRes.tree.single() as TreeNode.Element).children.single() as TreeNode.Element
        assertEquals("none", rectNode.props["fill"]?.jsonPrimitive?.content)

        // Premultiplied sRGB gradient interpolation + duplicate-offset right-stop boundary rule
        val premulStops = listOf(
            PortableV6Spec.ResolvedGradientStop(0.0, PortableV6Spec.SrgbRgba(255, 0, 0, 1.0)),
            PortableV6Spec.ResolvedGradientStop(1.0, PortableV6Spec.SrgbRgba(0, 0, 255, 0.0)),
        )
        val midPremul = assertNotNull(PortableV6Spec.evalGradientSrgbPremul(premulStops, 0.5))
        assertEquals(255, midPremul.r)
        assertEquals(0, midPremul.b)
        assertTrue(abs(midPremul.a - 0.5) < 1e-6)

        val stepBoundaryStops = listOf(
            PortableV6Spec.ResolvedGradientStop(0.5, PortableV6Spec.SrgbRgba(255, 0, 0, 1.0)),
            PortableV6Spec.ResolvedGradientStop(0.5, PortableV6Spec.SrgbRgba(0, 255, 0, 1.0)),
        )
        val atBoundary = assertNotNull(PortableV6Spec.evalGradientSrgbPremul(stepBoundaryStops, 0.5))
        assertEquals(255, atBoundary.g)

        // Open-mode className scoping option (`scopeOpenClassNames = true`)
        val openClassFrame = buildJsonObject {
            put("protocol", GENUI_TREE_PROTOCOL_V1)
            put("runtimeEpoch", 1)
            put("frameRevision", 1)
            put(
                "root",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("i", "/d")
                            put("g", "h")
                            put("t", "div")
                            put("p", buildJsonObject { put("className", "card active") })
                        },
                    )
                },
            )
        }
        val scopedClassRes = SproutFrameValidator.validateFrame(
            openClassFrame,
            baseCatalog,
            ValidateFrameOptions(profile = ValidationProfile.WEB_OPEN_V1, idPrefix = "b1-", scopeOpenClassNames = true),
        )
        assertEquals("b1-c-card b1-c-active", (scopedClassRes.tree.single() as TreeNode.Element).props["className"]?.jsonPrimitive?.content)
    }

    @Test
    fun v5Decisions4And9And11And13And15WholeTreeUniquenessBase0RefRejectionAndStrictNullItems() {
        val c1 = Catalog(catalogId = "a", components = mapOf("Button" to ComponentSpec(), "Text" to ComponentSpec()))
        val c2 = Catalog(catalogId = "b", components = mapOf("Button" to ComponentSpec()))
        assertFailsWith<IllegalArgumentException> { c1.mergeWith(c2) }
        val merged = c1.mergeWith(c2, aliases = mapOf("Button" to "SecondaryButton"))
        assertTrue("SecondaryButton" in merged.components)

        val dupFrame = buildJsonObject {
            put("protocol", GENUI_TREE_PROTOCOL_V1)
            put("runtimeEpoch", 1)
            put("frameRevision", 1)
            put(
                "root",
                buildJsonArray {
                    add(buildJsonObject { put("i", "/dup"); put("g", "c"); put("t", "Text") })
                    add(buildJsonObject { put("i", "/dup"); put("g", "c"); put("t", "Text") })
                },
            )
        }
        val dupOutcome = SproutFrameValidator.validateFrame(dupFrame, c1)
        assertFalse(dupOutcome.isAccepted)
        assertEquals("INVALID_FRAME", dupOutcome.errorCode)

        val refs = TreeRefs("base0-test")
        val illegalSelfRefOnBase0 = buildJsonObject {
            put("protocol", GENUI_TREE_PROTOCOL_V1)
            put("runtimeEpoch", 1)
            put("frameRevision", 1)
            put("references", buildJsonObject { put("epoch", 1); put("baseFrameRevision", 0) })
            put(
                "root",
                buildJsonArray {
                    add(buildJsonObject { put("i", "/a"); put("g", "c"); put("t", "Text"); put("d", 1); put("c", buildJsonArray { add(JsonPrimitive("x")) }) })
                    add(buildJsonObject { put("r", 1) })
                },
            )
        }
        val selfRefRes = SproutFrameValidator.validateFrame(illegalSelfRefOnBase0, c1, ValidateFrameOptions(refs = refs))
        assertFalse(selfRefRes.isAccepted)
        assertEquals("MISSING_REFERENCE", selfRefRes.errorCode)
        assertTrue(selfRefRes.needsFullSnapshot)
        assertNull(refs.getCommittedPart(1))

        val spoofFrame = buildJsonObject {
            put("protocol", GENUI_TREE_PROTOCOL_V1)
            put("runtimeEpoch", 1)
            put("frameRevision", 1)
            put(
                "root",
                buildJsonArray {
                    add(buildJsonObject { put("i", "/n:0"); put("g", "c"); put("t", "\$notice"); put("c", buildJsonArray { add(JsonPrimitive("Spoof")) }) })
                    add(buildJsonObject { put("i", "/n:1"); put("g", "c"); put("t", "Button"); put("p", JsonNull) })
                    add(JsonNull)
                },
            )
        }
        val spoofRes = SproutFrameValidator.validateFrame(spoofFrame, c1, ValidateFrameOptions(strictNullItems = true))
        assertTrue(spoofRes.isAccepted)
        assertEquals(listOf("INVALID_NODE", "INVALID_NODE", "INVALID_NODE"), spoofRes.diagnostics.map { it.code })

        val shareRes = TreeSharer.shareTree(spoofRes.tree, spoofRes.tree.map { (it as TreeNode.Element).copy() })
        assertSame(spoofRes.tree[0], shareRes.nodes[0])
        assertEquals(2, shareRes.sharedNodes)
    }

    @Test
    fun cssBackslashAndCommentEscapesCannotBypassRemoteResourceOrScriptRejection() {
        val openCat = Catalog.fromJson(
            json.parseToJsonElement(File(protocolDir(), "vectors/catalog.basic.json").readText()).jsonObject,
        )
        val bypassAttempts = listOf(
            "u\\72l(https://example.net/pixel.png)",
            "u\\72 l(https://example.net/pixel.png)",
            "\\000075\\000072\\00006c(https://example.net/pixel.png)",
            "U\\52L('https://example.net/pixel.png')",
            "u/**/rl(https://example.net/pixel.png)",
            "image-set(url(https://example.net/pixel.png) 1x)",
            "-webkit-image-set(url(https://example.net/pixel.png) 1x)",
            "i\\6dage-set(url(https://example.net/pixel.png) 1x)",
        )
        for ((idx, attempt) in bypassAttempts.withIndex()) {
            val inlineFrame = buildJsonObject {
                put("protocol", GENUI_TREE_PROTOCOL_V1)
                put("runtimeEpoch", 1)
                put("frameRevision", 1)
                put(
                    "root",
                    buildJsonArray {
                        add(
                            buildJsonObject {
                                put("i", "/div-$idx")
                                put("g", "h")
                                put("t", "div")
                                put("p", buildJsonObject { put("style", buildJsonObject { put("background", attempt) }) })
                            },
                        )
                    },
                )
            }
            val inlineOut = SproutFrameValidator.validateFrame(
                inlineFrame,
                openCat,
                ValidateFrameOptions(profile = ValidationProfile.WEB_OPEN_V1),
            )
            assertTrue(inlineOut.isAccepted, "Frame should stay accepted while dropping unsafe style #$idx")
            val divNode = inlineOut.tree.single() as TreeNode.Element
            val styleObj = divNode.props["style"]?.jsonObject ?: JsonObject(emptyMap())
            assertFalse("background" in styleObj, "Escaped remote background must never survive in inline style: $attempt")
            assertTrue(
                inlineOut.diagnostics.any { it.code == "RESOURCE_BLOCKED" },
                "Escaped remote CSS URL must emit RESOURCE_BLOCKED in inline style: $attempt (got ${inlineOut.diagnostics})",
            )

            val sheetFrame = buildJsonObject {
                put("protocol", GENUI_TREE_PROTOCOL_V1)
                put("runtimeEpoch", 1)
                put("frameRevision", 1)
                put(
                    "root",
                    buildJsonArray {
                        add(
                            buildJsonObject {
                                put("i", "/style-$idx")
                                put("g", "h")
                                put("t", "style")
                                put("c", buildJsonArray { add(JsonPrimitive(".box { background: $attempt; color: red }")) })
                            },
                        )
                    },
                )
            }
            val sheetOut = SproutFrameValidator.validateFrame(
                sheetFrame,
                openCat,
                ValidateFrameOptions(profile = ValidationProfile.WEB_OPEN_V1),
            )
            assertTrue(sheetOut.isAccepted)
            val styleEl = sheetOut.tree.single() as TreeNode.Element
            val scopedText = (styleEl.children.single() as TreeNode.Text).text
            assertFalse("example.net" in scopedText, "Escaped remote URL must never survive in <style>: $attempt -> $scopedText")
            assertTrue(
                sheetOut.diagnostics.any { it.code == "RESOURCE_BLOCKED" },
                "Escaped remote CSS URL must emit RESOURCE_BLOCKED in <style>: $attempt (got ${sheetOut.diagnostics})",
            )
        }
    }

    @Test
    fun jsSafeIntegerCounterBoundsAccept2Pow31AndMaxSafeIntReject2Pow53AndKeepSigned32BitHandler() {
        val cat = Catalog(
            catalogId = "bounds",
            components = mapOf("Button" to ComponentSpec(events = setOf("click"))),
        )
        val twoPow31 = 2_147_483_648L
        val maxSafe = MAX_JS_SAFE_INTEGER // 9_007_199_254_740_991L (2^53 - 1)

        // 1. 2^31 and 2^53 - 1 ACCEPTED across runtimeEpoch, frameRevision, surfaceGeneration, sourceRevision, stateRevision, EventBinding.epoch, and ReferencesEnvelope
        for (counter in listOf(twoPow31, maxSafe)) {
            val refs = TreeRefs("bounds-$counter")
            val raw1 = """
                {
                  "protocol": "genui.tree/1",
                  "surfaceId": "s-large",
                  "surfaceGeneration": $counter,
                  "sourceRevision": $counter,
                  "stateRevision": $counter,
                  "runtimeEpoch": $counter,
                  "frameRevision": ${counter - 1L},
                  "references": { "epoch": $counter, "baseFrameRevision": 0 },
                  "root": [
                    {
                      "i": "/btn",
                      "g": "c",
                      "t": "Button",
                      "d": $counter,
                      "p": {},
                      "e": { "click": { "h": 2147483647, "e": $counter } },
                      "c": ["ok"]
                    }
                  ]
                }
            """.trimIndent()
            val out1 = SproutFrameValidator.validateJsonString(raw1, cat, ValidateFrameOptions(refs = refs))
            assertTrue(out1.isAccepted, "Counter $counter must be accepted: ${out1.diagnostics}")
            val f1 = assertNotNull(out1.frame)
            assertEquals(counter, f1.runtimeEpoch)
            assertEquals(counter - 1L, f1.frameRevision)
            assertEquals(counter, f1.surfaceGeneration)
            assertEquals(counter, f1.sourceRevision)
            assertEquals(counter, f1.stateRevision)
            val btn = f1.root.single() as TreeNode.Element
            assertEquals(counter, btn.events["click"]?.epoch)
            assertEquals(Int.MAX_VALUE, btn.events["click"]?.handler)

            // Reference frame at `frameRevision = counter` reusing `d = counter` from `baseFrameRevision = counter - 1`
            val raw2 = """
                {
                  "protocol": "genui.tree/1",
                  "runtimeEpoch": $counter,
                  "frameRevision": $counter,
                  "references": { "epoch": $counter, "baseFrameRevision": ${counter - 1L} },
                  "root": [{ "r": $counter }]
                }
            """.trimIndent()
            val out2 = SproutFrameValidator.validateJsonString(raw2, cat, ValidateFrameOptions(refs = refs))
            assertTrue(out2.isAccepted, "Reference frame at $counter must be accepted: ${out2.diagnostics}")
            assertEquals(counter, out2.frame?.frameRevision)

            val stale = SproutEventValidator.staleEventReason(
                committedSurfaceId = "s-large",
                committedSurfaceGeneration = counter,
                committedRuntimeEpoch = counter,
                tableIsCurrent = true,
                committedFrameRuntimeEpoch = counter,
                committedFrameRevision = counter,
                committedTree = out2.tree,
                eventSurfaceId = "s-large",
                eventSurfaceGeneration = counter,
                eventEpoch = counter,
                eventFrameRevision = counter,
                nodeId = "/btn",
                eventName = "click",
                handler = Int.MAX_VALUE,
            )
            assertNull(stale, "Event at $counter must be live")
        }

        // 2. 2^53 (9007199254740992) REJECTED with INVALID_FRAME on every envelope counter
        val twoPow53Str = "9007199254740992"
        for (field in listOf("runtimeEpoch", "frameRevision", "surfaceGeneration", "sourceRevision", "stateRevision")) {
            val baseEpoch = if (field == "runtimeEpoch") twoPow53Str else "1"
            val baseFrame = if (field == "frameRevision") twoPow53Str else "1"
            val extra = if (field != "runtimeEpoch" && field != "frameRevision") """, "$field": $twoPow53Str""" else ""
            val badJson = """{"protocol":"genui.tree/1","runtimeEpoch":$baseEpoch,"frameRevision":$baseFrame$extra,"root":[]}"""
            val rejected = SproutFrameValidator.validateJsonString(badJson, cat)
            assertFalse(rejected.isAccepted, "2^53 on '$field' must be rejected")
            assertEquals("INVALID_FRAME", rejected.errorCode, "2^53 on '$field' must emit INVALID_FRAME")
        }

        // 3. Handler `h = 2^31` (2147483648) is outside signed 32-bit Int and MUST be dropped as EVENT_DROPPED
        val badHandlerJson = """
            {
              "protocol": "genui.tree/1",
              "runtimeEpoch": 2147483648,
              "frameRevision": 1,
              "root": [
                {
                  "i": "/b",
                  "g": "c",
                  "t": "Button",
                  "p": {},
                  "e": { "click": { "h": 2147483648, "e": 2147483648 } },
                  "c": []
                }
              ]
            }
        """.trimIndent()
        val badHandlerOut = SproutFrameValidator.validateJsonString(badHandlerJson, cat)
        assertTrue(badHandlerOut.isAccepted)
        assertEquals(listOf("EVENT_DROPPED"), badHandlerOut.diagnostics.map { it.code })

        // 4. Out-of-domain HostEnvelopeOverride counters (2^53 or negative) are rejected BEFORE mutating TreeRefs
        val refDefiningJson = """
            {
              "protocol": "genui.tree/1",
              "runtimeEpoch": 1,
              "frameRevision": 1,
              "references": { "epoch": 1, "baseFrameRevision": 0 },
              "root": [
                {
                  "i": "/part",
                  "g": "c",
                  "t": "Button",
                  "d": 1,
                  "p": { "label": "kept" },
                  "c": []
                }
              ]
            }
        """.trimIndent()
        val guardedRefs = TreeRefs("override-atomic")
        val twoPow53 = MAX_JS_SAFE_INTEGER + 1L
        val badOverrides = listOf(
            HostEnvelopeOverride(surfaceId = "s1", sourceRevision = twoPow53, stateRevision = 0L),
            HostEnvelopeOverride(surfaceId = "s1", sourceRevision = -1L, stateRevision = 0L),
            HostEnvelopeOverride(surfaceId = "s1", sourceRevision = 1L, stateRevision = twoPow53),
            HostEnvelopeOverride(surfaceId = "s1", sourceRevision = 1L, stateRevision = -1L),
            HostEnvelopeOverride(surfaceId = "s1", surfaceGeneration = twoPow53, sourceRevision = 1L, stateRevision = 0L),
            HostEnvelopeOverride(surfaceId = "s1", surfaceGeneration = -1L, sourceRevision = 1L, stateRevision = 0L),
            HostEnvelopeOverride(surfaceId = "", sourceRevision = 1L, stateRevision = 0L),
        )
        for (badEnv in badOverrides) {
            val res = SproutFrameValidator.validateJsonString(
                refDefiningJson,
                cat,
                ValidateFrameOptions(refs = guardedRefs, hostEnvelope = badEnv),
            )
            assertFalse(res.isAccepted, "Invalid hostEnvelope $badEnv must be rejected")
            assertEquals("INVALID_FRAME", res.errorCode)
            assertEquals(-1L, guardedRefs.epoch, "Rejected hostEnvelope must NEVER mutate refs.epoch")
            assertEquals(0L, guardedRefs.lastCommittedFrameRevision, "Rejected hostEnvelope must NEVER mutate refs.lastCommittedFrameRevision")
            assertNull(guardedRefs.getCommittedPart(1L), "Rejected hostEnvelope must NEVER commit defined parts")
        }

        val validMaxEnv = HostEnvelopeOverride(
            surfaceId = "s1",
            surfaceGeneration = MAX_JS_SAFE_INTEGER,
            sourceRevision = MAX_JS_SAFE_INTEGER,
            stateRevision = MAX_JS_SAFE_INTEGER,
        )
        val okOverride = SproutFrameValidator.validateJsonString(
            refDefiningJson,
            cat,
            ValidateFrameOptions(refs = guardedRefs, hostEnvelope = validMaxEnv),
        )
        assertTrue(okOverride.isAccepted)
        assertEquals(MAX_JS_SAFE_INTEGER, okOverride.frame?.sourceRevision)
        assertEquals(MAX_JS_SAFE_INTEGER, okOverride.frame?.stateRevision)
        assertEquals(MAX_JS_SAFE_INTEGER, okOverride.frame?.surfaceGeneration)
        assertEquals(1L, guardedRefs.epoch)
        assertNotNull(guardedRefs.getCommittedPart(1L))
    }

    @Test
    fun raftUiCatalogAndDenialCodesStayInLockstepWithTypeScriptPackages() {
        val packagesDir = protocolDir().parentFile
        val tsCatalogFile = File(packagesDir, "catalog-raft-ui/src/catalog.ts")
        check(tsCatalogFile.isFile) { "Missing TS catalog file at ${tsCatalogFile.absolutePath}" }
        val tsCatalogText = tsCatalogFile.readText()

        val idMatch = Regex("""export const RAFT_UI_CATALOG_ID\s*=\s*"([^"]+)"""").find(tsCatalogText)
        assertEquals(RAFT_UI_CATALOG_ID, idMatch?.groupValues?.get(1))

        val verBase = Regex("""export const RAFT_UI_VERSION\s*=\s*"([^"]+)"""").find(tsCatalogText)!!.groupValues[1]
        val verRev = Regex("""export const RAFT_UI_CATALOG_VERSION\s*=\s*`\$\{RAFT_UI_VERSION\}\+(\d+)`""").find(tsCatalogText)!!.groupValues[1]
        assertEquals("$verBase+$verRev", RAFT_UI_CATALOG_VERSION)
        assertEquals(RAFT_UI_CATALOG_VERSION, RAFT_UI_CATALOG.catalogVersion)

        val compBlock = Regex(
            """export const RAFT_UI_COMPONENTS:\s*Record<string,\s*ComponentSpec>\s*=\s*\{([\s\S]*?)\n\};""",
        ).find(tsCatalogText)!!.groupValues[1]
        val tsComponentEntries = Regex("""^\s{2}([A-Za-z][A-Za-z0-9]*):\s*\{(.*)$""", RegexOption.MULTILINE)
            .findAll(compBlock)
            .map { it.groupValues[1] to it.groupValues[2] }
            .toList()
        assertEquals(32, tsComponentEntries.size, "Expected 32 RAFT_UI_COMPONENTS in catalog.ts")
        assertEquals(tsComponentEntries.map { it.first }, RAFT_UI_COMPONENTS.keys.toList(), "Ordered RAFT_UI_COMPONENTS keys must match catalog.ts")

        for ((name, rhs) in tsComponentEntries) {
            val ktSpec = RAFT_UI_COMPONENTS.getValue(name)
            val tsChildrenFalse = rhs.contains("children: false")
            assertEquals(!tsChildrenFalse, ktSpec.acceptsChildren, "acceptsChildren mismatch on $name")
            assertNull(ktSpec.svg, "UI component $name must not be SVG-only")

            val tsControlled = Regex("""controlledProps:\s*\[([^\]]*)]""").find(rhs)
                ?.groupValues?.get(1)
                ?.let { inner -> Regex(""""([^"]+)"""").findAll(inner).map { m -> m.groupValues[1] }.toSet() }
                ?: emptySet()
            assertEquals(tsControlled, ktSpec.controlledProps, "controlledProps mismatch on $name")

            val tsEvents = when {
                rhs.contains("events: CLICK") -> setOf("click")
                else -> Regex("""events:\s*\[([^\]]*)]""").find(rhs)
                    ?.groupValues?.get(1)
                    ?.let { inner -> Regex(""""([^"]+)"""").findAll(inner).map { m -> m.groupValues[1] }.toSet() }
                    ?: emptySet()
            }
            assertEquals(tsEvents, ktSpec.events, "events mismatch on $name")
        }

        val svgBlock = Regex(
            """export const RAFT_UI_SVG_EXTRAS:\s*Record<string,\s*ComponentSpec>\s*=\s*\{([\s\S]*?)\n\};""",
        ).find(tsCatalogText)!!.groupValues[1]
        val tsSvgEntries = Regex("""^\s{2}([a-z][A-Za-z0-9]*):\s*(shape|child)\(""", RegexOption.MULTILINE)
            .findAll(svgBlock)
            .map { it.groupValues[1] to it.groupValues[2] }
            .toList()
        assertEquals(10, tsSvgEntries.size, "Expected 10 RAFT_UI_SVG_EXTRAS in catalog.ts")
        assertEquals(tsSvgEntries.map { it.first }, RAFT_UI_SVG_EXTRAS.keys.toList(), "Ordered RAFT_UI_SVG_EXTRAS keys must match catalog.ts")
        for ((tag, helperKind) in tsSvgEntries) {
            val ktSpec = RAFT_UI_SVG_EXTRAS.getValue(tag)
            assertEquals(SvgPlacement.CHILD, ktSpec.svg, "SVG extra $tag must have svg=CHILD")
            val expectedEvents = if (helperKind == "shape") setOf("click") else emptySet()
            assertEquals(expectedEvents, ktSpec.events, "SVG extra $tag events mismatch")
        }
        assertEquals(42, RAFT_UI_CATALOG.components.size)

        // Lockstep check against `packages/state-action/src/types.ts` denial codes
        val stateActionTypes = File(packagesDir, "state-action/src/types.ts").readText()
        val tsStateDenials = Regex("""export const STATE_DENIAL_CODES\s*=\s*\[([\s\S]*?)]\s*as const;""")
            .find(stateActionTypes)!!.groupValues[1]
            .let { block -> Regex(""""([A-Z0-9_]+)"""").findAll(block).map { it.groupValues[1] }.toSet() }
        assertEquals(tsStateDenials, STATE_DENIAL_CODES, "STATE_DENIAL_CODES must match packages/state-action/src/types.ts")

        val tsActionExtras = Regex("""export const ACTION_DENIAL_CODES\s*=\s*\[([\s\S]*?)]\s*as const;""")
            .find(stateActionTypes)!!.groupValues[1]
            .let { block -> Regex(""""([A-Z0-9_]+)"""").findAll(block).map { it.groupValues[1] }.toSet() }
        assertEquals(tsStateDenials + tsActionExtras, ACTION_DENIAL_CODES, "ACTION_DENIAL_CODES must match packages/state-action/src/types.ts")

        assertTrue("RESULT_UNCONFIRMED" in KNOWN_DIAGNOSTIC_CODES)
        assertTrue("SOURCE_UNBOUND" in KNOWN_DIAGNOSTIC_CODES)

        // DroppedOperationReason wire mapping + neutral fallback
        assertEquals(
            setOf("source-switched", "source-unbound", "concurrent-state", "conflict", "denied"),
            DroppedOperationReason.WIRE_NAMES,
        )
        assertEquals("source-unbound", DroppedOperationReason.normalizeDroppedReason("source-unbound"))
        assertEquals("custom-host-word", DroppedOperationReason.normalizeDroppedReason("custom-host-word"))
        assertEquals("unspecified", DroppedOperationReason.normalizeDroppedReason(""))
        assertEquals("unspecified", DroppedOperationReason.normalizeDroppedReason("x".repeat(65)))
        assertEquals(DroppedOperationReason.NEUTRAL_WITHDRAWN_MESSAGE, DroppedOperationReason.describeForUser(null))
        assertEquals(DroppedOperationReason.NEUTRAL_WITHDRAWN_MESSAGE, DroppedOperationReason.describeForUser("future-unknown-reason"))
        assertFalse(DroppedOperationReason.describeForUser("future-unknown-reason").contains("version", ignoreCase = true))
    }

    @Test
    fun rejectsUnsupportedPortablePrimitivesVersionsAndReservesDataSproutAttributes() {
        val v2VecFile = File(protocolDir(), "vectors/portable-semantic.v2.json")
        val v2Doc = json.parseToJsonElement(v2VecFile.readText()).jsonObject
        val unknownVerObj = v2Doc["unknownVersion"]!!.jsonObject
        val unknownVerName = unknownVerObj["primitivesVersion"]!!.jsonPrimitive.content
        val rawFrame = unknownVerObj["frame"]!!

        val primsV1 = Catalog.primitivesFromJson(
            json.parseToJsonElement(File(protocolDir(), "schema/genui.primitives.v1.json").readText()).jsonObject,
        )
        val cat = RAFT_UI_CATALOG.copy(portablePrimitives = primsV1)
        val refs = TreeRefs("primitives-ver-guard")

        // Both unknown `portable-primitives/3` AND unsupported `portable-primitives/2` are explicitly refused on Kotlin
        for (unsupported in listOf(unknownVerName, "portable-primitives/2", "")) {
            val res = SproutFrameValidator.validateFrame(
                raw = rawFrame,
                catalog = cat,
                options = ValidateFrameOptions(
                    profile = ValidationProfile.PORTABLE_V1,
                    primitivesVersion = unsupported,
                    refs = refs,
                ),
            )
            assertFalse(res.isAccepted, "primitivesVersion '$unsupported' must be rejected on Kotlin")
            assertEquals("UNSUPPORTED_CAPABILITY", res.errorCode)
            assertTrue(res.tree.isEmpty())
            assertEquals(listOf("UNSUPPORTED_CAPABILITY"), res.diagnostics.map { it.code })
            assertEquals(-1L, refs.epoch)
        }

        // `portable-primitives/1` remains supported: span style `opacity` is dropped as `PROP_DROPPED` per `/1` contract
        val v1Res = SproutFrameValidator.validateFrame(
            raw = rawFrame,
            catalog = cat,
            options = ValidateFrameOptions(
                profile = ValidationProfile.PORTABLE_V1,
                primitivesVersion = DEFAULT_PORTABLE_PRIMITIVES_VERSION,
            ),
        )
        assertTrue(v1Res.isAccepted)
        assertEquals(listOf("PROP_DROPPED"), v1Res.diagnostics.map { it.code })

        // Source-compatibility guard (P11-5): legacy positional constructor, destructuring, and positional `.copy(...)`
        val legacyPositionalOpts = ValidateFrameOptions(
            ValidationProfile.PORTABLE_V1,
            PortableSpecMode.V6_STRICT,
            false,
            "legacy-",
        )
        val (pProfile, pSpecMode, pStrictNull, pPrefix) = legacyPositionalOpts
        assertEquals(ValidationProfile.PORTABLE_V1, pProfile)
        assertEquals(PortableSpecMode.V6_STRICT, pSpecMode)
        assertFalse(pStrictNull)
        assertEquals("legacy-", pPrefix)
        assertEquals(DEFAULT_PORTABLE_PRIMITIVES_VERSION, legacyPositionalOpts.primitivesVersion)

        val copiedLegacyOpts = legacyPositionalOpts.copy(ValidationProfile.WEB_OPEN_V1, PortableSpecMode.SCHEMA_COMPAT)
        assertEquals(ValidationProfile.WEB_OPEN_V1, copiedLegacyOpts.profile)
        assertEquals(PortableSpecMode.SCHEMA_COMPAT, copiedLegacyOpts.portableSpecMode)
        val copiedNamedPrimitives = legacyPositionalOpts.copy(primitivesVersion = "portable-primitives/2")
        assertEquals("portable-primitives/2", copiedNamedPrimitives.primitivesVersion)
    }
}
