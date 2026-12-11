/*
 * Native C99 Unit & Security Fault Tests for @sprout-build/quickjs-native.
 * Compiled with -std=c99 -Wall -Wextra -Werror and run directly on host CI.
 */
#include "sprout_qjs.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct mock_rt {
    size_t heap_limit;
    uint32_t destroyed_flag;
} mock_rt_t;

static int g_destroy_count = 0;

static void *mock_create_rt(const sprout_qjs_limits_t *limits, sprout_qjs_alloc_tracker_t *alloc, void *ud) {
    (void)alloc;
    (void)ud;
    mock_rt_t *rt = (mock_rt_t *)calloc(1u, sizeof(mock_rt_t));
    if (!rt) return NULL;
    rt->heap_limit = limits->memory_limit_bytes;
    return rt;
}

static void mock_destroy_rt(void *rt_handle, void *ud) {
    (void)ud;
    if (rt_handle) {
        g_destroy_count += 1;
        free(rt_handle);
    }
}

static sprout_qjs_status_t mock_eval_json(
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
    void *ud
) {
    (void)rt_handle;
    (void)js_len;
    (void)input_json;
    (void)input_len;
    (void)ud;

    /* Simulate infinite loop tripping deterministic bytecode step limit */
    if (strstr(js_code, "while(true)") != NULL) {
        uint64_t t = guard->start_monotonic_ms;
        for (uint32_t i = 0u; i < 10000u; ++i) {
            if (sprout_qjs_interrupt_handler(guard, t) != 0) {
                sprout_qjs_error_set(err, guard->trip_reason, "timeout_steps", "Deterministic bytecode step cap exceeded");
                return guard->trip_reason;
            }
        }
    }

    /* Simulate native builtin wall-clock stall tripping wall backstop */
    if (strstr(js_code, "SLOW_NATIVE_SORT") != NULL) {
        if (sprout_qjs_interrupt_handler(guard, guard->start_monotonic_ms + guard->wall_timeout_ms + 5u) != 0) {
            sprout_qjs_error_set(err, guard->trip_reason, "timeout_wall", "Wall-clock safety backstop exceeded");
            return guard->trip_reason;
        }
    }

    /* Simulate memory bomb tripping per-isolate hard heap cap */
    if (strstr(js_code, "OOM_BOMB") != NULL) {
        void *p = sprout_qjs_tracked_malloc(alloc, alloc->limit_bytes + 1024u);
        if (!p) {
            sprout_qjs_error_set(err, SPROUT_QJS_ERR_OOM, "oom", "Isolate memory cap exceeded");
            return SPROUT_QJS_ERR_OOM;
        }
        sprout_qjs_tracked_free(alloc, p, alloc->limit_bytes + 1024u);
    }

    /* Normal bounded execution */
    sprout_qjs_interrupt_handler(guard, guard->start_monotonic_ms);
    void *scratch = sprout_qjs_tracked_malloc(alloc, 256u);
    assert(scratch != NULL);
    sprout_qjs_tracked_free(alloc, scratch, 256u);

    const char *ok = "{\"ok\":true,\"tier\":\"native\"}";
    size_t n = strlen(ok);
    char *buf = (char *)malloc(n + 1u);
    assert(buf != NULL);
    memcpy(buf, ok, n + 1u);
    *out_json = buf;
    *out_len = n;
    return SPROUT_QJS_OK;
}

static void test_step_and_wall_interrupts(void) {
    sprout_qjs_backend_t backend = { NULL, mock_create_rt, mock_destroy_rt, mock_eval_json };
    sprout_qjs_limits_t lim = sprout_qjs_default_limits();
    lim.max_interrupt_ticks = 50u;
    lim.wall_timeout_ms = 120u;
    lim.memory_limit_bytes = 1024u * 1024u;

    sprout_qjs_isolate_t *iso = sprout_qjs_isolate_create(&lim, &backend);
    assert(iso != NULL);

    /* 1. Normal call succeeds within budget */
    sprout_qjs_eval_result_t ok = sprout_qjs_isolate_eval(iso, "render()", 8u, "{}", 2u);
    assert(ok.status == SPROUT_QJS_OK);
    assert(ok.ticks_used == 1u);
    assert(ok.peak_memory_bytes == 256u);
    assert(strcmp(ok.json_output, "{\"ok\":true,\"tier\":\"native\"}") == 0);
    sprout_qjs_eval_result_free(&ok);

    /* 2. Infinite loop deterministically trips at tick 51 */
    sprout_qjs_eval_result_t loop = sprout_qjs_isolate_eval(iso, "while(true){}", 13u, NULL, 0u);
    assert(loop.status == SPROUT_QJS_ERR_TIMEOUT_STEPS);
    assert(loop.ticks_used == 51u);
    assert(strcmp(loop.error.code, "timeout_steps") == 0);
    sprout_qjs_eval_result_free(&loop);

    /* 3. Wall-clock safety backstop trips on slow C builtin */
    sprout_qjs_eval_result_t slow = sprout_qjs_isolate_eval(iso, "SLOW_NATIVE_SORT", 16u, NULL, 0u);
    assert(slow.status == SPROUT_QJS_ERR_TIMEOUT_WALL);
    assert(strcmp(slow.error.code, "timeout_wall") == 0);
    sprout_qjs_eval_result_free(&slow);

    /* 4. OOM bomb cleanly fails without crashing host */
    sprout_qjs_eval_result_t oom = sprout_qjs_isolate_eval(iso, "OOM_BOMB", 8u, NULL, 0u);
    assert(oom.status == SPROUT_QJS_ERR_OOM);
    assert(strcmp(oom.error.code, "oom") == 0);
    sprout_qjs_eval_result_free(&oom);

    sprout_qjs_isolate_destroy(iso);
}

static void test_bytecode_abi_cache_validation(void) {
    const uint8_t sample_bc[] = { 0x02, 0x04, 0x10, 0x20, 0x33, 0x7f, 0xaa, 0x55 };
    uint8_t *blob = NULL;
    size_t blob_len = 0u;

    assert(sprout_qjs_pack_bytecode(sample_bc, sizeof(sample_bc), 0x12345678u, &blob, &blob_len) == SPROUT_QJS_OK);
    assert(blob != NULL);

    const uint8_t *payload = NULL;
    size_t payload_len = 0u;
    assert(sprout_qjs_validate_bytecode(blob, blob_len, 0x12345678u, &payload, &payload_len) == SPROUT_QJS_OK);
    assert(payload_len == sizeof(sample_bc));
    assert(memcmp(payload, sample_bc, sizeof(sample_bc)) == 0);

    /* Wrong runtime fingerprint -> rejected */
    assert(sprout_qjs_validate_bytecode(blob, blob_len, 0xdeadbeefu, &payload, &payload_len) == SPROUT_QJS_ERR_INVALID_BYTECODE);

    /* Corrupted payload byte -> FNV-1a checksum rejects */
    blob[blob_len - 1u] ^= 0x01u;
    assert(sprout_qjs_validate_bytecode(blob, blob_len, 0x12345678u, &payload, &payload_len) == SPROUT_QJS_ERR_INVALID_BYTECODE);

    free(blob);
}

static void test_lru_pool_pinning_and_memory_trim(void) {
    sprout_qjs_backend_t backend = { NULL, mock_create_rt, mock_destroy_rt, mock_eval_json };
    sprout_qjs_limits_t lim = sprout_qjs_default_limits();
    sprout_qjs_pool_t *pool = sprout_qjs_pool_create(4u, &lim, &backend);
    assert(pool != NULL);

    uint64_t ep1 = 0u, ep2 = 0u, ep3 = 0u, ep4 = 0u, ep5 = 0u;
    sprout_qjs_isolate_t *iso = NULL;

    assert(sprout_qjs_pool_acquire(pool, "card-1", &ep1, &iso) == SPROUT_QJS_OK);
    assert(sprout_qjs_pool_acquire(pool, "card-2", &ep2, &iso) == SPROUT_QJS_OK);
    assert(sprout_qjs_pool_acquire(pool, "card-3", &ep3, &iso) == SPROUT_QJS_OK);
    assert(sprout_qjs_pool_acquire(pool, "card-4", &ep4, &iso) == SPROUT_QJS_OK);
    assert(sprout_qjs_pool_active_count(pool) == 4u);

    /* Pin card-1 (active unsent input draft) so LRU skips it and evicts card-2 instead */
    assert(sprout_qjs_pool_set_pinned(pool, "card-1", true) == SPROUT_QJS_OK);
    assert(sprout_qjs_pool_acquire(pool, "card-5", &ep5, &iso) == SPROUT_QJS_OK);

    assert(sprout_qjs_pool_is_epoch_live(pool, "card-1", ep1) == true);
    assert(sprout_qjs_pool_is_epoch_live(pool, "card-2", ep2) == false); /* evicted! */
    assert(sprout_qjs_pool_is_epoch_live(pool, "card-5", ep5) == true);

    /* Background memory trim down to 1 slot must NEVER drop pinned card-1 */
    size_t trimmed = sprout_qjs_pool_trim_memory(pool, 1u);
    assert(trimmed == 3u);
    assert(sprout_qjs_pool_active_count(pool) == 1u);
    assert(sprout_qjs_pool_is_epoch_live(pool, "card-1", ep1) == true);

    /* Re-acquiring card-2 mints a fresh monotonic epoch > ep5 */
    uint64_t ep2_new = 0u;
    assert(sprout_qjs_pool_acquire(pool, "card-2", &ep2_new, &iso) == SPROUT_QJS_OK);
    assert(ep2_new > ep5);
    assert(sprout_qjs_pool_is_epoch_live(pool, "card-2", ep2) == false);
    assert(sprout_qjs_pool_is_epoch_live(pool, "card-2", ep2_new) == true);

    sprout_qjs_pool_destroy(pool);
}

static void test_getter_free_error_clamping(void) {
    char huge[1024];
    memset(huge, 'A', sizeof(huge) - 1u);
    huge[sizeof(huge) - 1u] = '\0';

    sprout_qjs_error_t err;
    sprout_qjs_error_set(&err, SPROUT_QJS_ERR_EXCEPTION, "long_error_code_name", huge);
    assert(err.status == SPROUT_QJS_ERR_EXCEPTION);
    assert(strlen(err.message) == SPROUT_QJS_ERR_MSG_LEN - 1u);
    assert(err.message[SPROUT_QJS_ERR_MSG_LEN - 1u] == '\0');
}

int main(void) {
    g_destroy_count = 0;
    test_step_and_wall_interrupts();
    test_bytecode_abi_cache_validation();
    test_lru_pool_pinning_and_memory_trim();
    test_getter_free_error_clamping();
    assert(g_destroy_count >= 6);
    printf("PASS: @sprout-build/quickjs-native C99 suite (4/4 test groups, %d isolated runtimes cleanly freed)\n", g_destroy_count);
    return 0;
}
