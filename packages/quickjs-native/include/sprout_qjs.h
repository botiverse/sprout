/*
 * Sprout V2 Native QuickJS-ng Zero-JIT C99 Engine ABI
 *
 * Shared across:
 * - Android NDK (JNI via jni/sprout_qjs_jni.c, 16 KiB page-size aligned)
 * - iOS Pure Swift (SwiftPM CSproutQuickJS via include/module.modulemap)
 * - iOS Kotlin Multiplatform (Kotlin/Native cinterop)
 *
 * Security & Determinism Guarantees:
 * - Pure bytecode interpretation: zero JIT, zero MAP_JIT, 100% iOS App Store & Lockdown Mode safe.
 * - Isolated JSRuntime per pooled card slot: zero cross-card heap leakage; single-card OOM or
 *   interrupt tears down only that slot without harming sibling cards or host app.
 * - Deterministic bytecode-step interrupt counter (`max_interrupt_ticks`) plus hard wall-clock
 *   safety backstop (`wall_timeout_ms`).
 * - Getter-free fixed-buffer error extraction (never triggers untrusted JS getters on throw).
 */
#ifndef SPROUT_QJS_H
#define SPROUT_QJS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SPROUT_QJS_ABI_VERSION 2u
#define SPROUT_QJS_BC_MAGIC 0x53505142u /* "SPQB" */
#define SPROUT_QJS_DEFAULT_MEMORY_LIMIT_BYTES (16u * 1024u * 1024u)
#define SPROUT_QJS_DEFAULT_MAX_STACK_BYTES (256u * 1024u)
#define SPROUT_QJS_DEFAULT_MAX_INTERRUPT_TICKS 800u
#define SPROUT_QJS_DEFAULT_WALL_TIMEOUT_MS 150u
#define SPROUT_QJS_DEFAULT_POOL_CAPACITY 8u
#define SPROUT_QJS_ERR_CODE_LEN 48u
#define SPROUT_QJS_ERR_MSG_LEN 256u

typedef enum sprout_qjs_status {
    SPROUT_QJS_OK = 0,
    SPROUT_QJS_ERR_BAD_ARG = 1,
    SPROUT_QJS_ERR_OOM = 2,
    SPROUT_QJS_ERR_TIMEOUT_STEPS = 3,
    SPROUT_QJS_ERR_TIMEOUT_WALL = 4,
    SPROUT_QJS_ERR_EXCEPTION = 5,
    SPROUT_QJS_ERR_POOL_EVICTED = 6,
    SPROUT_QJS_ERR_INVALID_BYTECODE = 7,
    SPROUT_QJS_ERR_NO_BACKEND = 8
} sprout_qjs_status_t;

typedef struct sprout_qjs_limits {
    size_t memory_limit_bytes;
    size_t max_stack_bytes;
    uint32_t max_interrupt_ticks;
    uint32_t wall_timeout_ms;
} sprout_qjs_limits_t;

typedef struct sprout_qjs_error {
    sprout_qjs_status_t status;
    char code[SPROUT_QJS_ERR_CODE_LEN];
    char message[SPROUT_QJS_ERR_MSG_LEN];
} sprout_qjs_error_t;

typedef struct sprout_qjs_step_guard {
    uint32_t ticks;
    uint32_t max_ticks;
    uint64_t start_monotonic_ms;
    uint32_t wall_timeout_ms;
    sprout_qjs_status_t trip_reason;
} sprout_qjs_step_guard_t;

typedef struct sprout_qjs_alloc_tracker {
    size_t limit_bytes;
    size_t used_bytes;
    size_t peak_bytes;
    uint64_t oom_count;
} sprout_qjs_alloc_tracker_t;

typedef struct sprout_qjs_bytecode_header {
    uint32_t magic;
    uint16_t abi_version;
    uint8_t word_size;
    uint8_t little_endian;
    uint32_t runtime_fingerprint;
    uint32_t payload_len;
    uint32_t payload_fnv1a;
} sprout_qjs_bytecode_header_t;

typedef struct sprout_qjs_eval_result {
    sprout_qjs_status_t status;
    char *json_output;
    size_t json_output_len;
    uint32_t ticks_used;
    size_t peak_memory_bytes;
    sprout_qjs_error_t error;
} sprout_qjs_eval_result_t;

typedef struct sprout_qjs_isolate sprout_qjs_isolate_t;
typedef struct sprout_qjs_pool sprout_qjs_pool_t;

/* Optional pluggable execution backend (QuickJS-ng C API by default when compiled with SPROUT_HAVE_QUICKJS_NG). */
typedef struct sprout_qjs_backend {
    void *user_data;
    void *(*create_runtime)(const sprout_qjs_limits_t *limits, sprout_qjs_alloc_tracker_t *alloc, void *user_data);
    void (*destroy_runtime)(void *rt_handle, void *user_data);
    sprout_qjs_status_t (*eval_json)(
        void *rt_handle,
        const char *js_code,
        size_t js_len,
        const char *input_json,
        size_t input_len,
        sprout_qjs_step_guard_t *guard,
        sprout_qjs_alloc_tracker_t *alloc,
        char **out_json,
        size_t *out_len,
        sprout_qjs_error_t *err,
        void *user_data
    );
} sprout_qjs_backend_t;

/* 1. Default safety limits matching Sprout V2 workload budgets. */
sprout_qjs_limits_t sprout_qjs_default_limits(void);

/* 2. Deterministic step-counter + wall-clock interrupt guard API (bound to JS_SetInterruptHandler). */
void sprout_qjs_step_guard_reset(
    sprout_qjs_step_guard_t *guard,
    uint32_t max_ticks,
    uint32_t wall_timeout_ms,
    uint64_t now_monotonic_ms
);
int sprout_qjs_interrupt_handler(sprout_qjs_step_guard_t *guard, uint64_t now_monotonic_ms);

/* 3. Bounded memory allocator accounting enforcing hard per-isolate heap caps. */
void sprout_qjs_alloc_init(sprout_qjs_alloc_tracker_t *tracker, size_t limit_bytes);
void *sprout_qjs_tracked_malloc(sprout_qjs_alloc_tracker_t *tracker, size_t bytes);
void sprout_qjs_tracked_free(sprout_qjs_alloc_tracker_t *tracker, void *ptr, size_t bytes);

/* 4. Getter-free error formatter writing bounded ASCII into sprout_qjs_error_t. */
void sprout_qjs_error_set(
    sprout_qjs_error_t *err,
    sprout_qjs_status_t status,
    const char *code,
    const char *message
);

/* 5. ABI-stamped bytecode cache header encoder & validator (prevents cross-ABI/stale crashes). */
uint32_t sprout_qjs_fnv1a32(const uint8_t *data, size_t len);
sprout_qjs_status_t sprout_qjs_pack_bytecode(
    const uint8_t *payload,
    size_t payload_len,
    uint32_t runtime_fingerprint,
    uint8_t **out_blob,
    size_t *out_blob_len
);
sprout_qjs_status_t sprout_qjs_validate_bytecode(
    const uint8_t *blob,
    size_t blob_len,
    uint32_t expected_runtime_fingerprint,
    const uint8_t **out_payload,
    size_t *out_payload_len
);

/* 6. Single isolated QuickJS runtime lifecycle. */
sprout_qjs_isolate_t *sprout_qjs_isolate_create(
    const sprout_qjs_limits_t *limits,
    const sprout_qjs_backend_t *backend
);
void sprout_qjs_isolate_destroy(sprout_qjs_isolate_t *isolate);
sprout_qjs_eval_result_t sprout_qjs_isolate_eval(
    sprout_qjs_isolate_t *isolate,
    const char *js_code,
    size_t js_len,
    const char *input_json,
    size_t input_len
);
void sprout_qjs_eval_result_free(sprout_qjs_eval_result_t *result);

/* 7. 8-slot Isolated-Runtime LRU Sandbox Pool with active-draft pin protection & memory trim. */
sprout_qjs_pool_t *sprout_qjs_pool_create(
    size_t max_slots,
    const sprout_qjs_limits_t *limits,
    const sprout_qjs_backend_t *backend
);
void sprout_qjs_pool_destroy(sprout_qjs_pool_t *pool);
sprout_qjs_status_t sprout_qjs_pool_acquire(
    sprout_qjs_pool_t *pool,
    const char *card_key,
    uint64_t *out_epoch,
    sprout_qjs_isolate_t **out_isolate
);
sprout_qjs_status_t sprout_qjs_pool_set_pinned(
    sprout_qjs_pool_t *pool,
    const char *card_key,
    bool pinned_has_draft
);
bool sprout_qjs_pool_is_epoch_live(
    const sprout_qjs_pool_t *pool,
    const char *card_key,
    uint64_t epoch
);
size_t sprout_qjs_pool_active_count(const sprout_qjs_pool_t *pool);
/* Trims idle unpinned slots down to `target_slots` (for Android onTrimMemory / iOS memoryWarning). */
size_t sprout_qjs_pool_trim_memory(sprout_qjs_pool_t *pool, size_t target_slots);
void sprout_qjs_pool_evict(sprout_qjs_pool_t *pool, const char *card_key);

#ifdef __cplusplus
}
#endif

#endif /* SPROUT_QJS_H */
