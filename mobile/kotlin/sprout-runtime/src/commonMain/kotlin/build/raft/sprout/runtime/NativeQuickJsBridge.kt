package build.raft.sprout.runtime

/**
 * Platform-native QuickJS-ng Zero-JIT Engine Bridge (`packages/quickjs-native`).
 *
 * - Android/JVM: binds via JNI (`jni/sprout_qjs_jni.c`) with 16 KiB ELF alignment.
 * - iOS KMP: binds via Kotlin/Native `cinterop` directly to `include/sprout_qjs.h`.
 * - MUST be invoked exclusively from the dedicated single-threaded `SproutEngineThread`.
 */
data class QuickJsLimits(
    val maxSlots: Int = 8,
    val memoryLimitBytes: Long = 16L * 1024L * 1024L,
    val maxStackBytes: Long = 256L * 1024L,
    val maxInterruptTicks: Int = 800,
    val wallTimeoutMs: Int = 150,
)

expect class NativeQuickJsBridge(limits: QuickJsLimits = QuickJsLimits()) : AutoCloseable {
    fun acquireEpoch(cardKey: String): Long
    fun setPinned(cardKey: String, hasActiveDraft: Boolean): Boolean
    fun trimMemory(targetSlots: Int): Int
    fun evalJson(cardKey: String, expectedEpoch: Long, jsCode: String, inputJson: String?): String
    override fun close()
}
