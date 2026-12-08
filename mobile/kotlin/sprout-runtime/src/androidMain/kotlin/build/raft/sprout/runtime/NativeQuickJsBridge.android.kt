package build.raft.sprout.runtime

actual class NativeQuickJsBridge actual constructor(limits: QuickJsLimits) : AutoCloseable {
    private var poolHandle: Long = nativeCreatePool(
        maxSlots = limits.maxSlots,
        memoryLimitBytes = limits.memoryLimitBytes,
        maxStackBytes = limits.maxStackBytes,
        maxInterruptTicks = limits.maxInterruptTicks,
        wallTimeoutMs = limits.wallTimeoutMs,
    )

    actual fun acquireEpoch(cardKey: String): Long =
        if (poolHandle == 0L) 0L else nativeAcquireEpoch(poolHandle, cardKey)

    actual fun setPinned(cardKey: String, hasActiveDraft: Boolean): Boolean =
        poolHandle != 0L && nativeSetPinned(poolHandle, cardKey, hasActiveDraft)

    actual fun trimMemory(targetSlots: Int): Int =
        if (poolHandle == 0L) 0 else nativeTrimMemory(poolHandle, targetSlots)

    actual fun evalJson(cardKey: String, expectedEpoch: Long, jsCode: String, inputJson: String?): String =
        if (poolHandle == 0L) {
            """{"ok":false,"code":"pool_closed"}"""
        } else {
            nativeEvalJson(poolHandle, cardKey, expectedEpoch, jsCode, inputJson)
        }

    actual override fun close() {
        val h = poolHandle
        if (h != 0L) {
            poolHandle = 0L
            nativeDestroyPool(h)
        }
    }

    private external fun nativeCreatePool(
        maxSlots: Int,
        memoryLimitBytes: Long,
        maxStackBytes: Long,
        maxInterruptTicks: Int,
        wallTimeoutMs: Int,
    ): Long

    private external fun nativeDestroyPool(poolHandle: Long)
    private external fun nativeAcquireEpoch(poolHandle: Long, cardKey: String): Long
    private external fun nativeSetPinned(poolHandle: Long, cardKey: String, pinned: Boolean): Boolean
    private external fun nativeTrimMemory(poolHandle: Long, targetSlots: Int): Int
    private external fun nativeEvalJson(
        poolHandle: Long,
        cardKey: String,
        expectedEpoch: Long,
        jsCode: String,
        inputJson: String?,
    ): String

    companion object {
        init {
            System.loadLibrary("sprout_qjs")
        }
    }
}
