package build.raft.sprout.playground

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.view.WindowCompat
import kotlinx.serialization.json.Json

class MainActivity : ComponentActivity() {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }
    private var launchConfig by mutableStateOf(PlaygroundLaunchConfig())
    private var launchGeneration by mutableIntStateOf(0)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val isDebuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        WebView.setWebContentsDebuggingEnabled(isDebuggable)

        val samples = loadBundledSamples()
        launchConfig = parseLaunchConfig(intent)

        setContent {
            val currentConfig = launchConfig
            val currentGen = launchGeneration
            key(currentGen) {
                SproutPlaygroundApp(
                    builtInSamples = samples,
                    launchConfig = currentConfig,
                    onDarkModeChange = { isDark ->
                        val controller = WindowCompat.getInsetsController(window, window.decorView)
                        controller.isAppearanceLightStatusBars = !isDark
                        controller.isAppearanceLightNavigationBars = !isDark
                    },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val isDebuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        if (!isDebuggable) return
        setIntent(intent)
        launchConfig = parseLaunchConfig(intent)
        launchGeneration += 1
    }

    private fun loadBundledSamples(): List<DemoSampleItem> = runCatching {
        assets.open("sprout-samples.json").bufferedReader(Charsets.UTF_8).use { reader ->
            json.decodeFromString<List<DemoSampleItem>>(reader.readText())
        }
    }.getOrElse { emptyList() }

    private fun parseLaunchConfig(intent: Intent?): PlaygroundLaunchConfig {
        if (intent == null) return PlaygroundLaunchConfig()
        val isDebuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        if (!isDebuggable) return PlaygroundLaunchConfig()
        val server = intent.getStringExtra("server")?.takeIf { it.isNotBlank() }
            ?: PlaygroundLaunchConfig.DEFAULT_SERVER_URL
        val token = intent.getStringExtra("token").orEmpty()
        val sampleId = intent.getStringExtra("sample")?.takeIf { it.isNotBlank() }
        val chatId = intent.getStringExtra("chat")?.takeIf { it.isNotBlank() }
        val theme = PlaygroundThemePreset.fromId(intent.getStringExtra("theme"))
        val dark = intent.getBooleanExtra("dark", false)
        val dual = intent.getBooleanExtra("dual", false)
        val stream = intent.getBooleanExtra("stream", false)
        val diag = intent.getBooleanExtra("diag", true)
        return PlaygroundLaunchConfig(
            sampleId = sampleId,
            chatId = chatId,
            serverUrl = server,
            authToken = token,
            themePreset = theme,
            isDark = dark,
            dualViewer = dual,
            autoStreamReplay = stream,
            showDiagnostics = diag,
        )
    }
}
