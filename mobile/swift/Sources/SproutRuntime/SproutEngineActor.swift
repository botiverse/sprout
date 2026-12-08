import CSproutQuickJS
import Foundation

/// Thread-safe Swift `actor` serializing all access to the non-reentrant QuickJS-ng C99
/// 8-slot isolated-runtime LRU pool off the MainActor.
public actor SproutEngineActor {
    private var pool: OpaquePointer?

    public init(
        maxSlots: Int = Int(SPROUT_QJS_DEFAULT_POOL_CAPACITY),
        memoryLimitBytes: Int = Int(SPROUT_QJS_DEFAULT_MEMORY_LIMIT_BYTES),
        maxStackBytes: Int = Int(SPROUT_QJS_DEFAULT_MAX_STACK_BYTES),
        maxInterruptTicks: UInt32 = SPROUT_QJS_DEFAULT_MAX_INTERRUPT_TICKS,
        wallTimeoutMs: UInt32 = SPROUT_QJS_DEFAULT_WALL_TIMEOUT_MS
    ) {
        var limits = sprout_qjs_default_limits()
        limits.memory_limit_bytes = memoryLimitBytes
        limits.max_stack_bytes = maxStackBytes
        limits.max_interrupt_ticks = maxInterruptTicks
        limits.wall_timeout_ms = wallTimeoutMs
        self.pool = sprout_qjs_pool_create(maxSlots, &limits, nil)
    }

    deinit {
        if let p = pool {
            sprout_qjs_pool_destroy(p)
        }
    }

    public func acquireEpoch(cardKey: String) -> UInt64 {
        guard let pool else { return 0 }
        var epoch: UInt64 = 0
        var iso: OpaquePointer?
        let status = cardKey.withCString { cKey in
            sprout_qjs_pool_acquire(pool, cKey, &epoch, &iso)
        }
        return status == SPROUT_QJS_OK ? epoch : 0
    }

    public func setPinned(cardKey: String, hasActiveDraft: Bool) -> Bool {
        guard let pool else { return false }
        let status = cardKey.withCString { cKey in
            sprout_qjs_pool_set_pinned(pool, cKey, hasActiveDraft)
        }
        return status == SPROUT_QJS_OK
    }

    public func isEpochLive(cardKey: String, epoch: UInt64) -> Bool {
        guard let pool else { return false }
        return cardKey.withCString { cKey in
            sprout_qjs_pool_is_epoch_live(pool, cKey, epoch)
        }
    }

    /// Trims idle unpinned runtimes on `UIApplication.didReceiveMemoryWarningNotification`.
    public func handleMemoryWarning(targetSlots: Int = 2) -> Int {
        guard let pool else { return 0 }
        return sprout_qjs_pool_trim_memory(pool, targetSlots)
    }

    public func evict(cardKey: String) {
        guard let pool else { return }
        cardKey.withCString { cKey in
            sprout_qjs_pool_evict(pool, cKey)
        }
    }
}
