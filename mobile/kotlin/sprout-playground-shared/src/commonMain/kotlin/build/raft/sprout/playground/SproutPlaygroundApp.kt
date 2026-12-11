package build.raft.sprout.playground

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

private enum class SourceTab { SAMPLES, LIVE }

@Composable
fun SproutPlaygroundApp(
    builtInSamples: List<DemoSampleItem>,
    launchConfig: PlaygroundLaunchConfig = PlaygroundLaunchConfig(),
    onDarkModeChange: (Boolean) -> Unit = {},
) {
    val scope = rememberCoroutineScope()
    val serverClient = remember { PlaygroundServerClient() }
    DisposableEffect(Unit) {
        onDispose { serverClient.close() }
    }

    var isDark by remember { mutableStateOf(launchConfig.isDark) }
    LaunchedEffect(isDark) {
        onDarkModeChange(isDark)
    }
    var themePreset by remember { mutableStateOf(launchConfig.themePreset) }
    var dualViewer by remember { mutableStateOf(launchConfig.dualViewer) }
    var showDiagnostics by remember { mutableStateOf(launchConfig.showDiagnostics) }

    var serverUrl by remember { mutableStateOf(launchConfig.serverUrl) }
    var authToken by remember { mutableStateOf(launchConfig.authToken) }
    var showServerDialog by remember { mutableStateOf(false) }
    var showCasePicker by remember { mutableStateOf(false) }

    var activeTab by remember {
        mutableStateOf(if (!launchConfig.chatId.isNullOrBlank()) SourceTab.LIVE else SourceTab.SAMPLES)
    }
    var selectedSampleId by remember {
        mutableStateOf(launchConfig.sampleId ?: builtInSamples.firstOrNull()?.id.orEmpty())
    }
    var liveChats by remember { mutableStateOf<List<ServerChatThread>>(emptyList()) }
    var selectedChatId by remember { mutableStateOf(launchConfig.chatId.orEmpty()) }
    var liveLoadError by remember { mutableStateOf<String?>(null) }
    var liveLoading by remember { mutableStateOf(false) }

    // Shared snapshots map keyed by surfaceId for both Offline Samples & Live Server chats
    val snapshots = remember { mutableStateMapOf<String, JsonObject>() }
    val diagnosticsByCard = remember { mutableStateMapOf<String, CardDiagnostics>() }

    // Streaming replay state (replays card source chunk-by-chunk to stress-test tolerant streaming on mobile)
    var replayProgressRatio by remember { mutableStateOf<Float?>(null) }
    var replayTrigger by remember { mutableIntStateOf(0) }
    var draftedReply by remember { mutableStateOf<String?>(null) }

    val snackbarHostState = remember { SnackbarHostState() }

    fun notify(msg: String) {
        scope.launch { snackbarHostState.showSnackbar(msg) }
    }

    fun loadLiveChats(selectChatId: String? = null) {
        scope.launch {
            liveLoading = true
            liveLoadError = null
            val res = serverClient.fetchLiveChats(serverUrl, authToken)
            liveLoading = false
            res.onSuccess { state ->
                val chatsWithCards = state.chats
                liveChats = chatsWithCards
                for (chat in chatsWithCards) {
                    for ((sid, snap) in chat.cardSnapshots) {
                        snapshots["${chat.id}:$sid"] = snap
                    }
                }
                val targetId = selectChatId?.takeIf { id -> chatsWithCards.any { it.id == id } }
                    ?: selectedChatId.takeIf { id -> chatsWithCards.any { it.id == id } }
                    ?: state.activeChatId?.takeIf { id -> chatsWithCards.any { it.id == id } }
                    ?: chatsWithCards.firstOrNull()?.id.orEmpty()
                selectedChatId = targetId
                platformLogInfo(
                    "SproutMobileQA",
                    "LIVE_LOADED chats=${chatsWithCards.size} selected=$targetId",
                )
            }.onFailure { err ->
                liveLoadError = err.message ?: "Unable to connect to $serverUrl"
                platformLogInfo("SproutMobileQA", "LIVE_ERROR url=$serverUrl msg=${liveLoadError}")
            }
        }
    }

    // Auto-connect if launched with a live chatId or non-empty token
    LaunchedEffect(launchConfig.chatId, launchConfig.serverUrl) {
        if (!launchConfig.chatId.isNullOrBlank() || launchConfig.authToken.isNotBlank()) {
            loadLiveChats(launchConfig.chatId)
        }
    }

    // Streaming replay driver
    LaunchedEffect(replayTrigger) {
        if (replayTrigger == 0) return@LaunchedEffect
        val steps = 16
        for (i in 1..steps) {
            replayProgressRatio = i.toFloat() / steps.toFloat()
            delay(140)
        }
        replayProgressRatio = null
    }

    LaunchedEffect(launchConfig.autoStreamReplay) {
        if (launchConfig.autoStreamReplay) {
            delay(500)
            replayTrigger += 1
        }
    }

    val colorScheme = if (isDark) {
        darkColorScheme(
            primary = Color(0xFF63E2B7),
            background = Color(0xFF101014),
            surface = Color(0xFF18181C),
            surfaceVariant = Color(0xFF232329),
            onBackground = Color(0xFFF4F4F5),
            onSurface = Color(0xFFF4F4F5),
            onSurfaceVariant = Color(0xFFA1A1AA),
        )
    } else {
        lightColorScheme(
            primary = Color(0xFF18A058),
            background = Color(0xFFF7F7F8),
            surface = Color(0xFFFFFFFF),
            surfaceVariant = Color(0xFFF1F1F4),
            onBackground = Color(0xFF18181B),
            onSurface = Color(0xFF18181B),
            onSurfaceVariant = Color(0xFF52525B),
        )
    }

    val activeSample = builtInSamples.firstOrNull { it.id == selectedSampleId } ?: builtInSamples.firstOrNull()
    val activeChat = liveChats.firstOrNull { it.id == selectedChatId } ?: liveChats.firstOrNull()
    val headerTitle = when (activeTab) {
        SourceTab.SAMPLES -> activeSample?.title ?: "Sprout KMP Playground"
        SourceTab.LIVE -> activeChat?.title ?: "Live Server"
    }

    MaterialTheme(colorScheme = colorScheme) {
        Scaffold(
            modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background),
            snackbarHost = { SnackbarHost(snackbarHostState) },
            topBar = {
                Surface(
                    color = MaterialTheme.colorScheme.surface,
                    shadowElevation = 1.dp,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .statusBarsPadding()
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(
                                modifier = Modifier
                                    .weight(1f)
                                    .clickable { showCasePicker = true },
                            ) {
                                Text(
                                    text = "Sprout KMP",
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                                Text(
                                    text = "$headerTitle ▾",
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    color = MaterialTheme.colorScheme.onSurface,
                                )
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                OutlinedButton(
                                    onClick = { showCasePicker = true },
                                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                ) {
                                    Text("Cases", fontSize = 12.sp)
                                }
                                OutlinedButton(
                                    onClick = { showServerDialog = true },
                                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                ) {
                                    Text(if (liveChats.isNotEmpty()) "Live(${liveChats.size})" else "Server", fontSize = 12.sp)
                                }
                            }
                        }

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            FilterChip(
                                selected = activeTab == SourceTab.SAMPLES,
                                onClick = { activeTab = SourceTab.SAMPLES },
                                label = { Text("Samples (${builtInSamples.size})", fontSize = 11.sp) },
                            )
                            FilterChip(
                                selected = activeTab == SourceTab.LIVE,
                                onClick = {
                                    activeTab = SourceTab.LIVE
                                    if (liveChats.isEmpty() && !liveLoading) {
                                        loadLiveChats()
                                    }
                                },
                                label = { Text("Live (${liveChats.size})", fontSize = 11.sp) },
                            )
                            FilterChip(
                                selected = false,
                                onClick = {
                                    val all = PlaygroundThemePreset.entries
                                    themePreset = all[(all.indexOf(themePreset) + 1) % all.size]
                                },
                                label = { Text("Theme: ${themePreset.label}", fontSize = 11.sp) },
                            )
                            FilterChip(
                                selected = isDark,
                                onClick = { isDark = !isDark },
                                label = { Text(if (isDark) "Dark" else "Light", fontSize = 11.sp) },
                            )
                            FilterChip(
                                selected = dualViewer,
                                onClick = { dualViewer = !dualViewer },
                                label = { Text(if (dualViewer) "Dual A+B" else "Single", fontSize = 11.sp) },
                            )
                            FilterChip(
                                selected = replayProgressRatio != null,
                                onClick = { replayTrigger += 1 },
                                label = { Text("Replay", fontSize = 11.sp) },
                            )
                            FilterChip(
                                selected = showDiagnostics,
                                onClick = { showDiagnostics = !showDiagnostics },
                                label = { Text("Diag", fontSize = 11.sp) },
                            )
                        }
                    }
                }
            },
        ) { innerPadding ->
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .navigationBarsPadding(),
            ) {
                if (draftedReply != null) {
                    Surface(
                        color = MaterialTheme.colorScheme.surfaceVariant,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                        shape = RoundedCornerShape(8.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = "Draft reply: ${draftedReply.orEmpty()}",
                                fontSize = 12.sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(onClick = { draftedReply = null }) {
                                Text("Clear", fontSize = 11.sp)
                            }
                        }
                    }
                }

                when (activeTab) {
                    SourceTab.SAMPLES -> {
                        if (activeSample == null) {
                            EmptyBanner("No built-in samples bundled. Run sync:mobile-assets first.")
                        } else {
                            val surfaceId = "sample-${activeSample.id}"
                            val effectiveSource = applyStreamSlice(activeSample.source, replayProgressRatio)
                            val isStreaming = replayProgressRatio != null
                            val snapKey = "sample:$surfaceId"
                            val currentSnap = snapshots[snapKey]

                            LazyColumn(
                                modifier = Modifier.fillMaxSize(),
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                item(key = "sample-header-${activeSample.id}") {
                                    UserPromptBubble(
                                        text = activeSample.title +
                                            if (activeSample.description.isNotBlank()) "\n${activeSample.description}" else "",
                                    )
                                }
                                item(key = "sample-card-a-${activeSample.id}") {
                                    val cardKey = "sample:${activeSample.id}:a"
                                    CardTimelineContainer(
                                        title = if (dualViewer) "Viewer A · Alice (Author)" else "Sprout Card (${activeSample.designSystem})",
                                        diagnostics = if (showDiagnostics) diagnosticsByCard[cardKey] else null,
                                    ) {
                                        NativeSproutCardView(
                                            cardKey = cardKey,
                                            surfaceId = surfaceId,
                                            source = effectiveSource,
                                            designSystem = activeSample.designSystem,
                                            themePreset = themePreset,
                                            isDark = isDark,
                                            streaming = isStreaming,
                                            actor = ViewerActor.VIEWER_A,
                                            snapshot = currentSnap,
                                            onSubmitSharedOp = { _, localReduced ->
                                                commitOfflineReducedOp(snapKey, snapshots, localReduced)
                                            },
                                            onFetchCdnModule = { url -> serverClient.fetchAllowedCdnModule(url) },
                                            onHostNotify = ::notify,
                                            onOpenUrl = { url -> notify("Blocked direct navigation; safe URL: $url") },
                                            onDraftReply = { text -> draftedReply = text },
                                            onDiagnosticsChanged = { diagnosticsByCard[cardKey] = it },
                                        )
                                    }
                                }
                                if (dualViewer) {
                                    item(key = "sample-card-b-${activeSample.id}") {
                                        val cardKey = "sample:${activeSample.id}:b"
                                        CardTimelineContainer(
                                            title = "Viewer B · Bob (Synced Peer)",
                                            diagnostics = if (showDiagnostics) diagnosticsByCard[cardKey] else null,
                                        ) {
                                            NativeSproutCardView(
                                                cardKey = cardKey,
                                                surfaceId = surfaceId,
                                                source = effectiveSource,
                                                designSystem = activeSample.designSystem,
                                                themePreset = themePreset,
                                                isDark = isDark,
                                                streaming = isStreaming,
                                                actor = ViewerActor.VIEWER_B,
                                                snapshot = currentSnap,
                                                onSubmitSharedOp = { _, localReduced ->
                                                    commitOfflineReducedOp(snapKey, snapshots, localReduced)
                                                },
                                                onFetchCdnModule = { url -> serverClient.fetchAllowedCdnModule(url) },
                                                onHostNotify = ::notify,
                                                onOpenUrl = { url -> notify("Blocked direct navigation; safe URL: $url") },
                                                onDraftReply = { text -> draftedReply = text },
                                                onDiagnosticsChanged = { diagnosticsByCard[cardKey] = it },
                                            )
                                        }
                                    }
                                }
                                item(key = "scroll-spacer") {
                                    Spacer(modifier = Modifier.height(64.dp))
                                }
                            }
                        }
                    }
                    SourceTab.LIVE -> {
                        if (liveLoading) {
                            EmptyBanner("Connecting to $serverUrl...")
                        } else if (liveLoadError != null) {
                            Column(
                                modifier = Modifier.fillMaxWidth().padding(20.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Text(
                                    "Could not load live server chats",
                                    fontWeight = FontWeight.SemiBold,
                                    color = MaterialTheme.colorScheme.error,
                                )
                                Text(liveLoadError.orEmpty(), fontSize = 12.sp)
                                Button(onClick = { showServerDialog = true }) {
                                    Text("Configure Server")
                                }
                            }
                        } else if (activeChat == null) {
                            EmptyBanner("No chats found on $serverUrl")
                        } else {
                            LazyColumn(
                                modifier = Modifier.fillMaxSize(),
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                for (msg in activeChat.messages) {
                                    if (msg.role == "user") {
                                        item(key = "live-user-${activeChat.id}-${msg.id}") {
                                            UserPromptBubble(text = msg.content)
                                        }
                                    } else {
                                        val segments = parseMessageSegments(msg.content)
                                        val msgDs = msg.designSystem ?: activeChat.designSystem
                                        for (seg in segments) {
                                            when (seg) {
                                                is MessageSegment.MarkdownText -> {
                                                    val trimmed = seg.text.trim()
                                                    if (trimmed.isNotEmpty()) {
                                                        item(key = "live-text-${activeChat.id}-${msg.id}-${seg.index}") {
                                                            AssistantTextBubble(trimmed)
                                                        }
                                                    }
                                                }
                                                is MessageSegment.SproutCard -> {
                                                    val surfaceId = "${msg.id}-${seg.index}"
                                                    val snapKey = "${activeChat.id}:$surfaceId"
                                                    val currentSnap = snapshots[snapKey]
                                                    val cardSource = applyStreamSlice(seg.source, replayProgressRatio)
                                                    val isStreaming = replayProgressRatio != null

                                                    item(key = "live-card-a-${activeChat.id}-$surfaceId") {
                                                        val cardKey = "${activeChat.id}:$surfaceId:a"
                                                        CardTimelineContainer(
                                                            title = if (dualViewer) "Viewer A · Alice ($msgDs)" else "Sprout Card · $surfaceId ($msgDs)",
                                                            diagnostics = if (showDiagnostics) diagnosticsByCard[cardKey] else null,
                                                        ) {
                                                            NativeSproutCardView(
                                                                cardKey = cardKey,
                                                                surfaceId = surfaceId,
                                                                source = cardSource,
                                                                designSystem = msgDs,
                                                                themePreset = themePreset,
                                                                isDark = isDark,
                                                                streaming = isStreaming,
                                                                actor = ViewerActor.VIEWER_A,
                                                                snapshot = currentSnap,
                                                                onSubmitSharedOp = { op, localReduced ->
                                                                    submitLiveOrFallbackOp(
                                                                        serverClient = serverClient,
                                                                        serverUrl = serverUrl,
                                                                        authToken = authToken,
                                                                        chatId = activeChat.id,
                                                                        surfaceId = surfaceId,
                                                                        snapKey = snapKey,
                                                                        designSystem = msgDs,
                                                                        actor = ViewerActor.VIEWER_A,
                                                                        op = op,
                                                                        localReduced = localReduced,
                                                                        snapshots = snapshots,
                                                                    )
                                                                },
                                                                onFetchCdnModule = { url -> serverClient.fetchAllowedCdnModule(url) },
                                                                onHostNotify = ::notify,
                                                                onOpenUrl = { url -> notify("Blocked direct navigation; safe URL: $url") },
                                                                onDraftReply = { text -> draftedReply = text },
                                                                onDiagnosticsChanged = { diagnosticsByCard[cardKey] = it },
                                                            )
                                                        }
                                                    }

                                                    if (dualViewer) {
                                                        item(key = "live-card-b-${activeChat.id}-$surfaceId") {
                                                            val cardKey = "${activeChat.id}:$surfaceId:b"
                                                            CardTimelineContainer(
                                                                title = "Viewer B · Bob (Synced Live)",
                                                                diagnostics = if (showDiagnostics) diagnosticsByCard[cardKey] else null,
                                                            ) {
                                                                NativeSproutCardView(
                                                                    cardKey = cardKey,
                                                                    surfaceId = surfaceId,
                                                                    source = cardSource,
                                                                    designSystem = msgDs,
                                                                    themePreset = themePreset,
                                                                    isDark = isDark,
                                                                    streaming = isStreaming,
                                                                    actor = ViewerActor.VIEWER_B,
                                                                    snapshot = currentSnap,
                                                                    onSubmitSharedOp = { op, localReduced ->
                                                                        submitLiveOrFallbackOp(
                                                                            serverClient = serverClient,
                                                                            serverUrl = serverUrl,
                                                                            authToken = authToken,
                                                                            chatId = activeChat.id,
                                                                            surfaceId = surfaceId,
                                                                            snapKey = snapKey,
                                                                            designSystem = msgDs,
                                                                            actor = ViewerActor.VIEWER_B,
                                                                            op = op,
                                                                            localReduced = localReduced,
                                                                            snapshots = snapshots,
                                                                        )
                                                                    },
                                                                    onFetchCdnModule = { url -> serverClient.fetchAllowedCdnModule(url) },
                                                                    onHostNotify = ::notify,
                                                                    onOpenUrl = { url -> notify("Blocked direct navigation; safe URL: $url") },
                                                                    onDraftReply = { text -> draftedReply = text },
                                                                    onDiagnosticsChanged = { diagnosticsByCard[cardKey] = it },
                                                                )
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                                item(key = "live-scroll-spacer") {
                                    Spacer(modifier = Modifier.height(64.dp))
                                }
                            }
                        }
                    }
                }
            }
        }

        if (showCasePicker) {
            AlertDialog(
                onDismissRequest = { showCasePicker = false },
                title = {
                    Text(
                        if (activeTab == SourceTab.SAMPLES) "Built-in Samples (${builtInSamples.size})"
                        else "Live Server Chats (${liveChats.size})",
                    )
                },
                text = {
                    LazyColumn(
                        modifier = Modifier.fillMaxWidth().height(380.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (activeTab == SourceTab.SAMPLES) {
                            items(builtInSamples, key = { it.id }) { sample ->
                                val selected = sample.id == selectedSampleId
                                Surface(
                                    shape = RoundedCornerShape(8.dp),
                                    color = if (selected) MaterialTheme.colorScheme.primary.copy(alpha = 0.14f)
                                    else MaterialTheme.colorScheme.surfaceVariant,
                                    modifier = Modifier.fillMaxWidth().clickable {
                                        selectedSampleId = sample.id
                                        replayProgressRatio = null
                                        showCasePicker = false
                                    },
                                ) {
                                    Column(modifier = Modifier.padding(10.dp)) {
                                        Text(sample.title, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                                        Text(
                                            "${sample.id} · ${sample.designSystem}",
                                            fontSize = 11.sp,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            }
                        } else {
                            items(liveChats, key = { it.id }) { chat ->
                                val selected = chat.id == selectedChatId
                                val cardCount = chat.messages.sumOf { msg ->
                                    parseMessageSegments(msg.content).count { it is MessageSegment.SproutCard }
                                }
                                Surface(
                                    shape = RoundedCornerShape(8.dp),
                                    color = if (selected) MaterialTheme.colorScheme.primary.copy(alpha = 0.14f)
                                    else MaterialTheme.colorScheme.surfaceVariant,
                                    modifier = Modifier.fillMaxWidth().clickable {
                                        selectedChatId = chat.id
                                        replayProgressRatio = null
                                        showCasePicker = false
                                    },
                                ) {
                                    Column(modifier = Modifier.padding(10.dp)) {
                                        Text(
                                            chat.title,
                                            fontSize = 13.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            "${chat.id} · ${chat.designSystem} · $cardCount card(s)",
                                            fontSize = 11.sp,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            }
                        }
                    }
                },
                confirmButton = {
                    TextButton(onClick = { showCasePicker = false }) { Text("Close") }
                },
            )
        }

        if (showServerDialog) {
            var draftUrl by remember(showServerDialog) { mutableStateOf(serverUrl) }
            var draftToken by remember(showServerDialog) { mutableStateOf(authToken) }
            AlertDialog(
                onDismissRequest = { showServerDialog = false },
                title = { Text("Playground Server Connection") },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            "Connect via adb reverse tcp:4186 tcp:4186 (127.0.0.1:4186) or any Playground HTTPS URL.",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        OutlinedTextField(
                            value = draftUrl,
                            onValueChange = { draftUrl = it },
                            label = { Text("Server URL") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        OutlinedTextField(
                            value = draftToken,
                            onValueChange = { draftToken = it },
                            label = { Text("Bearer Token (optional)") },
                            singleLine = true,
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Password,
                                autoCorrectEnabled = false,
                            ),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                },
                confirmButton = {
                    Button(
                        onClick = {
                            serverUrl = draftUrl.trim()
                            authToken = draftToken.trim()
                            activeTab = SourceTab.LIVE
                            showServerDialog = false
                            loadLiveChats()
                        },
                    ) {
                        Text("Connect")
                    }
                },
                dismissButton = {
                    TextButton(onClick = { showServerDialog = false }) { Text("Cancel") }
                },
            )
        }
    }
}

@Composable
private fun CardTimelineContainer(
    title: String,
    diagnostics: CardDiagnostics?,
    content: @Composable () -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (diagnostics != null) {
            val statusBadge = when (diagnostics.status) {
                "ready" -> "OK"
                "error" -> "ERR"
                else -> "..."
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = title,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Text(
                    text = "  $statusBadge · ${diagnostics.nodeCount}n · ${diagnostics.heightDp}dp · ${diagnostics.renderMs}ms · sc:${diagnostics.scrollableRectCount} tc:${diagnostics.touchCaptureRectCount}",
                    fontSize = 10.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    color = if (diagnostics.status == "error" || diagnostics.consoleErrors.isNotEmpty()) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.primary
                    },
                )
            }
        }
        content()
        if (diagnostics != null && (diagnostics.errors.isNotEmpty() || diagnostics.consoleErrors.isNotEmpty())) {
            Surface(
                shape = RoundedCornerShape(8.dp),
                color = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.35f),
                modifier = Modifier.fillMaxWidth(),
            ) {
                val summary = (diagnostics.errors + diagnostics.consoleErrors).take(3).joinToString("\n")
                Text(
                    text = summary,
                    fontSize = 10.sp,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
                )
            }
        }
    }
}

@Composable
private fun UserPromptBubble(text: String) {
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = MaterialTheme.colorScheme.primary.copy(alpha = 0.14f),
            modifier = Modifier.fillMaxWidth(0.90f),
        ) {
            Text(
                text = text.trim(),
                fontSize = 13.sp,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            )
        }
    }
}

@Composable
private fun AssistantTextBubble(text: String) {
    val codeBg = MaterialTheme.colorScheme.surfaceVariant
    val formatted = remember(text, codeBg) {
        buildAnnotatedString {
            var i = 0
            while (i < text.length) {
                if (i + 1 < text.length && text[i] == '*' && text[i + 1] == '*') {
                    val end = text.indexOf("**", i + 2)
                    if (end > i + 2) {
                        withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                            append(text.substring(i + 2, end))
                        }
                        i = end + 2
                        continue
                    }
                }
                if (text[i] == '`') {
                    val end = text.indexOf('`', i + 1)
                    if (end > i + 1) {
                        withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = codeBg)) {
                            append(" ${text.substring(i + 1, end)} ")
                        }
                        i = end + 1
                        continue
                    }
                }
                append(text[i])
                i += 1
            }
        }
    }
    Text(
        text = formatted,
        fontSize = 13.sp,
        lineHeight = 19.sp,
        color = MaterialTheme.colorScheme.onSurface,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp),
    )
}

@Composable
private fun EmptyBanner(text: String) {
    Box(
        modifier = Modifier.fillMaxSize().padding(24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text = text, color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 13.sp)
    }
}

private fun applyStreamSlice(fullSource: String, ratio: Float?): String {
    if (ratio == null || ratio >= 1f) return fullSource
    val cut = (fullSource.length * ratio).toInt().coerceIn(32, fullSource.length)
    return fullSource.substring(0, cut)
}

private fun commitOfflineReducedOp(
    snapKey: String,
    snapshots: MutableMap<String, JsonObject>,
    localReduced: JsonObject?,
): JsonObject {
    if (localReduced == null) {
        return buildJsonObject {
            put("ok", false)
            put("code", "offline_no_schema")
            put("message", "No shared declaration extracted for offline op")
        }
    }
    val ok = localReduced["ok"]?.jsonPrimitive?.booleanOrNull == true
    if (ok) {
        val nextSnap = localReduced["snapshot"] as? JsonObject
        if (nextSnap != null) {
            snapshots[snapKey] = nextSnap
        }
    }
    return localReduced
}

private suspend fun submitLiveOrFallbackOp(
    serverClient: PlaygroundServerClient,
    serverUrl: String,
    authToken: String,
    chatId: String,
    surfaceId: String,
    snapKey: String,
    designSystem: String,
    actor: ViewerActor,
    op: JsonObject,
    localReduced: JsonObject?,
    snapshots: MutableMap<String, JsonObject>,
): JsonObject {
    val live = serverClient.submitSharedOp(
        serverUrl = serverUrl,
        authToken = authToken,
        chatId = chatId,
        surfaceId = surfaceId,
        op = op,
        actor = actor,
        designSystem = designSystem,
    )
    return live.fold(
        onSuccess = { obj ->
            val ok = obj["ok"]?.jsonPrimitive?.booleanOrNull == true
            if (ok) {
                val nextSnap = obj["snapshot"] as? JsonObject
                if (nextSnap != null) snapshots[snapKey] = nextSnap
            }
            obj
        },
        onFailure = {
            commitOfflineReducedOp(snapKey, snapshots, localReduced)
        },
    )
}
