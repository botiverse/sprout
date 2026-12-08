/*
 * Sprout V2 Native QuickJS-ng C99 Engine Wrapper & Isolated-Runtime LRU Pool.
 */
#define _POSIX_C_SOURCE 200809L

#include "sprout_qjs.h"

#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef SPROUT_HAVE_QUICKJS_NG
#include "quickjs.h"
#endif

static uint64_t sprout_now_monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0u;
    }
    return ((uint64_t)ts.tv_sec * 1000u) + ((uint64_t)ts.tv_nsec / 1000000u);
}

static uint8_t sprout_is_little_endian(void) {
    const uint16_t probe = 0x0102u;
    const uint8_t *bytes = (const uint8_t *)&probe;
    return bytes[0] == 0x02u ? 1u : 0u;
}

static void sprout_copy_str(char *dst, size_t dst_len, const char *src) {
    if (!dst || dst_len == 0u) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t n = strlen(src);
    if (n >= dst_len) n = dst_len - 1u;
    memcpy(dst, src, n);
    dst[n] = '\0';
}

static char *sprout_strdup_safe(const char *src) {
    if (!src) return NULL;
    size_t len = strlen(src);
    char *copy = (char *)malloc(len + 1u);
    if (!copy) return NULL;
    memcpy(copy, src, len + 1u);
    return copy;
}

sprout_qjs_limits_t sprout_qjs_default_limits(void) {
    sprout_qjs_limits_t lim;
    lim.memory_limit_bytes = SPROUT_QJS_DEFAULT_MEMORY_LIMIT_BYTES;
    lim.max_stack_bytes = SPROUT_QJS_DEFAULT_MAX_STACK_BYTES;
    lim.max_interrupt_ticks = SPROUT_QJS_DEFAULT_MAX_INTERRUPT_TICKS;
    lim.wall_timeout_ms = SPROUT_QJS_DEFAULT_WALL_TIMEOUT_MS;
    return lim;
}

void sprout_qjs_step_guard_reset(
    sprout_qjs_step_guard_t *guard,
    uint32_t max_ticks,
    uint32_t wall_timeout_ms,
    uint64_t now_monotonic_ms
) {
    if (!guard) return;
    guard->ticks = 0u;
    guard->max_ticks = max_ticks;
    guard->start_monotonic_ms = now_monotonic_ms;
    guard->wall_timeout_ms = wall_timeout_ms;
    guard->trip_reason = SPROUT_QJS_OK;
}

int sprout_qjs_interrupt_handler(sprout_qjs_step_guard_t *guard, uint64_t now_monotonic_ms) {
    if (!guard) return 1;
    guard->ticks += 1u;
    if (guard->max_ticks > 0u && guard->ticks > guard->max_ticks) {
        guard->trip_reason = SPROUT_QJS_ERR_TIMEOUT_STEPS;
        return 1;
    }
    if (guard->wall_timeout_ms > 0u && now_monotonic_ms >= guard->start_monotonic_ms) {
        uint64_t elapsed = now_monotonic_ms - guard->start_monotonic_ms;
        if (elapsed >= (uint64_t)guard->wall_timeout_ms) {
            guard->trip_reason = SPROUT_QJS_ERR_TIMEOUT_WALL;
            return 1;
        }
    }
    return 0;
}

void sprout_qjs_alloc_init(sprout_qjs_alloc_tracker_t *tracker, size_t limit_bytes) {
    if (!tracker) return;
    tracker->limit_bytes = limit_bytes;
    tracker->used_bytes = 0u;
    tracker->peak_bytes = 0u;
    tracker->oom_count = 0u;
}

void *sprout_qjs_tracked_malloc(sprout_qjs_alloc_tracker_t *tracker, size_t bytes) {
    if (!tracker || bytes == 0u) return NULL;
    if (tracker->limit_bytes > 0u) {
        if (bytes > tracker->limit_bytes || tracker->used_bytes > tracker->limit_bytes - bytes) {
            tracker->oom_count += 1u;
            return NULL;
        }
    }
    void *ptr = malloc(bytes);
    if (!ptr) {
        tracker->oom_count += 1u;
        return NULL;
    }
    tracker->used_bytes += bytes;
    if (tracker->used_bytes > tracker->peak_bytes) {
        tracker->peak_bytes = tracker->used_bytes;
    }
    return ptr;
}

void sprout_qjs_tracked_free(sprout_qjs_alloc_tracker_t *tracker, void *ptr, size_t bytes) {
    if (!ptr) return;
    free(ptr);
    if (tracker) {
        if (bytes >= tracker->used_bytes) {
            tracker->used_bytes = 0u;
        } else {
            tracker->used_bytes -= bytes;
        }
    }
}

void sprout_qjs_error_set(
    sprout_qjs_error_t *err,
    sprout_qjs_status_t status,
    const char *code,
    const char *message
) {
    if (!err) return;
    err->status = status;
    sprout_copy_str(err->code, sizeof(err->code), code ? code : "error");
    sprout_copy_str(err->message, sizeof(err->message), message ? message : "");
}

uint32_t sprout_qjs_fnv1a32(const uint8_t *data, size_t len) {
    uint32_t hash = 2166136261u;
    if (!data) return hash;
    for (size_t i = 0u; i < len; ++i) {
        hash ^= (uint32_t)data[i];
        hash *= 16777619u;
    }
    return hash;
}

sprout_qjs_status_t sprout_qjs_pack_bytecode(
    const uint8_t *payload,
    size_t payload_len,
    uint32_t runtime_fingerprint,
    uint8_t **out_blob,
    size_t *out_blob_len
) {
    if (!payload || payload_len == 0u || !out_blob || !out_blob_len) {
        return SPROUT_QJS_ERR_BAD_ARG;
    }
    if (payload_len > (size_t)UINT32_MAX - sizeof(sprout_qjs_bytecode_header_t)) {
        return SPROUT_QJS_ERR_BAD_ARG;
    }
    size_t total = sizeof(sprout_qjs_bytecode_header_t) + payload_len;
    uint8_t *buf = (uint8_t *)malloc(total);
    if (!buf) return SPROUT_QJS_ERR_OOM;

    sprout_qjs_bytecode_header_t hdr;
    hdr.magic = SPROUT_QJS_BC_MAGIC;
    hdr.abi_version = (uint16_t)SPROUT_QJS_ABI_VERSION;
    hdr.word_size = (uint8_t)sizeof(void *);
    hdr.little_endian = sprout_is_little_endian();
    hdr.runtime_fingerprint = runtime_fingerprint;
    hdr.payload_len = (uint32_t)payload_len;
    hdr.payload_fnv1a = sprout_qjs_fnv1a32(payload, payload_len);

    memcpy(buf, &hdr, sizeof(hdr));
    memcpy(buf + sizeof(hdr), payload, payload_len);
    *out_blob = buf;
    *out_blob_len = total;
    return SPROUT_QJS_OK;
}

sprout_qjs_status_t sprout_qjs_validate_bytecode(
    const uint8_t *blob,
    size_t blob_len,
    uint32_t expected_runtime_fingerprint,
    const uint8_t **out_payload,
    size_t *out_payload_len
) {
    if (!blob || blob_len < sizeof(sprout_qjs_bytecode_header_t) || !out_payload || !out_payload_len) {
        return SPROUT_QJS_ERR_INVALID_BYTECODE;
    }
    sprout_qjs_bytecode_header_t hdr;
    memcpy(&hdr, blob, sizeof(hdr));
    if (hdr.magic != SPROUT_QJS_BC_MAGIC) return SPROUT_QJS_ERR_INVALID_BYTECODE;
    if (hdr.abi_version != (uint16_t)SPROUT_QJS_ABI_VERSION) return SPROUT_QJS_ERR_INVALID_BYTECODE;
    if (hdr.word_size != (uint8_t)sizeof(void *)) return SPROUT_QJS_ERR_INVALID_BYTECODE;
    if (hdr.little_endian != sprout_is_little_endian()) return SPROUT_QJS_ERR_INVALID_BYTECODE;
    if (hdr.runtime_fingerprint != expected_runtime_fingerprint) return SPROUT_QJS_ERR_INVALID_BYTECODE;
    if ((size_t)hdr.payload_len != blob_len - sizeof(hdr) || hdr.payload_len == 0u) {
        return SPROUT_QJS_ERR_INVALID_BYTECODE;
    }
    const uint8_t *payload = blob + sizeof(hdr);
    if (sprout_qjs_fnv1a32(payload, hdr.payload_len) != hdr.payload_fnv1a) {
        return SPROUT_QJS_ERR_INVALID_BYTECODE;
    }
    *out_payload = payload;
    *out_payload_len = (size_t)hdr.payload_len;
    return SPROUT_QJS_OK;
}

#ifdef SPROUT_HAVE_QUICKJS_NG
typedef struct sprout_qjs_ng_rt {
    JSRuntime *rt;
    JSContext *ctx;
    sprout_qjs_step_guard_t *active_guard;
} sprout_qjs_ng_rt_t;

static int sprout_qjs_ng_interrupt_cb(JSRuntime *rt, void *opaque) {
    (void)rt;
    sprout_qjs_ng_rt_t *wrap = (sprout_qjs_ng_rt_t *)opaque;
    if (!wrap || !wrap->active_guard) return 0;
    return sprout_qjs_interrupt_handler(wrap->active_guard, sprout_now_monotonic_ms());
}

static void *sprout_qjs_ng_create(const sprout_qjs_limits_t *limits, sprout_qjs_alloc_tracker_t *alloc, void *ud) {
    (void)alloc;
    (void)ud;
    sprout_qjs_ng_rt_t *wrap = (sprout_qjs_ng_rt_t *)calloc(1u, sizeof(sprout_qjs_ng_rt_t));
    if (!wrap) return NULL;
    wrap->rt = JS_NewRuntime();
    if (!wrap->rt) {
        free(wrap);
        return NULL;
    }
    JS_SetMemoryLimit(wrap->rt, limits->memory_limit_bytes);
    JS_SetMaxStackSize(wrap->rt, limits->max_stack_bytes);
    JS_SetInterruptHandler(wrap->rt, sprout_qjs_ng_interrupt_cb, wrap);
    wrap->ctx = JS_NewContext(wrap->rt);
    if (!wrap->ctx) {
        JS_FreeRuntime(wrap->rt);
        free(wrap);
        return NULL;
    }
    return wrap;
}

static void sprout_qjs_ng_destroy(void *rt_handle, void *ud) {
    (void)ud;
    sprout_qjs_ng_rt_t *wrap = (sprout_qjs_ng_rt_t *)rt_handle;
    if (!wrap) return;
    if (wrap->ctx) JS_FreeContext(wrap->ctx);
    if (wrap->rt) JS_FreeRuntime(wrap->rt);
    free(wrap);
}

static sprout_qjs_status_t sprout_qjs_ng_eval(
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
    (void)input_json;
    (void)input_len;
    (void)alloc;
    (void)ud;
    sprout_qjs_ng_rt_t *wrap = (sprout_qjs_ng_rt_t *)rt_handle;
    if (!wrap || !wrap->ctx) {
        sprout_qjs_error_set(err, SPROUT_QJS_ERR_BAD_ARG, "bad_isolate", "Null QuickJS-ng context");
        return SPROUT_QJS_ERR_BAD_ARG;
    }
    wrap->active_guard = guard;
    JSValue val = JS_Eval(wrap->ctx, js_code, js_len, "<sprout>", JS_EVAL_TYPE_GLOBAL);
    wrap->active_guard = NULL;

    if (JS_IsException(val)) {
        JSValue exc = JS_GetException(wrap->ctx);
        sprout_qjs_status_t st = guard->trip_reason != SPROUT_QJS_OK ? guard->trip_reason : SPROUT_QJS_ERR_EXCEPTION;
        /* Getter-free extraction: inspect primitive string only; never call user getters/toString! */
        if (JS_IsString(exc)) {
            const char *s = JS_ToCString(wrap->ctx, exc);
            sprout_qjs_error_set(err, st, "guest_exception", s ? s : "Guest threw string");
            if (s) JS_FreeCString(wrap->ctx, s);
        } else {
            sprout_qjs_error_set(err, st, st == SPROUT_QJS_ERR_TIMEOUT_STEPS ? "timeout_steps" : "guest_exception", "Guest execution failed");
        }
        JS_FreeValue(wrap->ctx, exc);
        return st;
    }

    JSValue str_val = JS_JSONStringify(wrap->ctx, val, JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(wrap->ctx, val);
    if (JS_IsException(str_val)) {
        JSValue exc = JS_GetException(wrap->ctx);
        JS_FreeValue(wrap->ctx, exc);
        sprout_qjs_error_set(err, SPROUT_QJS_ERR_EXCEPTION, "json_stringify_error", "Result not JSON serializable");
        return SPROUT_QJS_ERR_EXCEPTION;
    }
    size_t len = 0u;
    const char *cstr = JS_ToCStringLen(wrap->ctx, &len, str_val);
    if (cstr) {
        char *copy = (char *)malloc(len + 1u);
        if (copy) {
            memcpy(copy, cstr, len + 1u);
            *out_json = copy;
            *out_len = len;
        }
        JS_FreeCString(wrap->ctx, cstr);
    }
    JS_FreeValue(wrap->ctx, str_val);
    return SPROUT_QJS_OK;
}

static const sprout_qjs_backend_t SPROUT_QJS_NG_BACKEND = {
    NULL,
    sprout_qjs_ng_create,
    sprout_qjs_ng_destroy,
    sprout_qjs_ng_eval
};
#endif

struct sprout_qjs_isolate {
    sprout_qjs_limits_t limits;
    sprout_qjs_backend_t backend;
    bool has_backend;
    void *rt_handle;
    sprout_qjs_alloc_tracker_t alloc;
    sprout_qjs_step_guard_t guard;
};

sprout_qjs_isolate_t *sprout_qjs_isolate_create(
    const sprout_qjs_limits_t *limits,
    const sprout_qjs_backend_t *backend
) {
    sprout_qjs_isolate_t *iso = (sprout_qjs_isolate_t *)calloc(1u, sizeof(sprout_qjs_isolate_t));
    if (!iso) return NULL;
    iso->limits = limits ? *limits : sprout_qjs_default_limits();
    sprout_qjs_alloc_init(&iso->alloc, iso->limits.memory_limit_bytes);

    if (backend && backend->eval_json) {
        iso->backend = *backend;
        iso->has_backend = true;
    }
#ifdef SPROUT_HAVE_QUICKJS_NG
    else {
        iso->backend = SPROUT_QJS_NG_BACKEND;
        iso->has_backend = true;
    }
#endif

    if (iso->has_backend && iso->backend.create_runtime) {
        iso->rt_handle = iso->backend.create_runtime(&iso->limits, &iso->alloc, iso->backend.user_data);
        if (!iso->rt_handle) {
            free(iso);
            return NULL;
        }
    }
    return iso;
}

void sprout_qjs_isolate_destroy(sprout_qjs_isolate_t *isolate) {
    if (!isolate) return;
    if (isolate->has_backend && isolate->backend.destroy_runtime && isolate->rt_handle) {
        isolate->backend.destroy_runtime(isolate->rt_handle, isolate->backend.user_data);
        isolate->rt_handle = NULL;
    }
    free(isolate);
}

sprout_qjs_eval_result_t sprout_qjs_isolate_eval(
    sprout_qjs_isolate_t *isolate,
    const char *js_code,
    size_t js_len,
    const char *input_json,
    size_t input_len
) {
    sprout_qjs_eval_result_t res;
    memset(&res, 0, sizeof(res));
    if (!isolate || !js_code || js_len == 0u) {
        res.status = SPROUT_QJS_ERR_BAD_ARG;
        sprout_qjs_error_set(&res.error, res.status, "bad_arg", "Isolate and non-empty js_code are required");
        return res;
    }
    if (!isolate->has_backend || !isolate->backend.eval_json) {
        res.status = SPROUT_QJS_ERR_NO_BACKEND;
        sprout_qjs_error_set(&res.error, res.status, "no_backend", "Compiled without QuickJS-ng backend");
        return res;
    }

    uint64_t now_ms = sprout_now_monotonic_ms();
    sprout_qjs_step_guard_reset(
        &isolate->guard,
        isolate->limits.max_interrupt_ticks,
        isolate->limits.wall_timeout_ms,
        now_ms
    );

    char *out_json = NULL;
    size_t out_len = 0u;
    sprout_qjs_status_t st = isolate->backend.eval_json(
        isolate->rt_handle,
        js_code,
        js_len,
        input_json,
        input_len,
        &isolate->guard,
        &isolate->alloc,
        &out_json,
        &out_len,
        &res.error,
        isolate->backend.user_data
    );
    res.status = st;
    res.json_output = out_json;
    res.json_output_len = out_len;
    res.ticks_used = isolate->guard.ticks;
    res.peak_memory_bytes = isolate->alloc.peak_bytes;
    return res;
}

void sprout_qjs_eval_result_free(sprout_qjs_eval_result_t *result) {
    if (!result) return;
    if (result->json_output) {
        free(result->json_output);
        result->json_output = NULL;
        result->json_output_len = 0u;
    }
}

/* ---- 8-Slot Isolated-Runtime LRU Sandbox Pool ---- */

typedef struct sprout_pool_slot {
    char *card_key;
    uint64_t epoch;
    uint64_t last_used_seq;
    bool pinned_has_draft;
    sprout_qjs_isolate_t *isolate;
} sprout_pool_slot_t;

struct sprout_qjs_pool {
    size_t max_slots;
    size_t active_slots;
    uint64_t next_epoch;
    uint64_t access_seq;
    sprout_qjs_limits_t limits;
    sprout_qjs_backend_t backend;
    bool has_backend;
    sprout_pool_slot_t *slots;
};

static void sprout_pool_clear_slot(sprout_pool_slot_t *slot) {
    if (!slot) return;
    if (slot->isolate) {
        sprout_qjs_isolate_destroy(slot->isolate);
        slot->isolate = NULL;
    }
    if (slot->card_key) {
        free(slot->card_key);
        slot->card_key = NULL;
    }
    slot->epoch = 0u;
    slot->last_used_seq = 0u;
    slot->pinned_has_draft = false;
}

sprout_qjs_pool_t *sprout_qjs_pool_create(
    size_t max_slots,
    const sprout_qjs_limits_t *limits,
    const sprout_qjs_backend_t *backend
) {
    size_t cap = max_slots > 0u ? max_slots : SPROUT_QJS_DEFAULT_POOL_CAPACITY;
    sprout_qjs_pool_t *pool = (sprout_qjs_pool_t *)calloc(1u, sizeof(sprout_qjs_pool_t));
    if (!pool) return NULL;
    pool->slots = (sprout_pool_slot_t *)calloc(cap, sizeof(sprout_pool_slot_t));
    if (!pool->slots) {
        free(pool);
        return NULL;
    }
    pool->max_slots = cap;
    pool->next_epoch = 1u;
    pool->access_seq = 1u;
    pool->limits = limits ? *limits : sprout_qjs_default_limits();
    if (backend) {
        pool->backend = *backend;
        pool->has_backend = true;
    }
    return pool;
}

void sprout_qjs_pool_destroy(sprout_qjs_pool_t *pool) {
    if (!pool) return;
    for (size_t i = 0u; i < pool->max_slots; ++i) {
        sprout_pool_clear_slot(&pool->slots[i]);
    }
    free(pool->slots);
    free(pool);
}

static int sprout_pool_find_victim(const sprout_qjs_pool_t *pool, bool allow_pinned) {
    int best = -1;
    uint64_t oldest_seq = UINT64_MAX;
    for (size_t i = 0u; i < pool->max_slots; ++i) {
        const sprout_pool_slot_t *s = &pool->slots[i];
        if (!s->card_key) continue;
        if (!allow_pinned && s->pinned_has_draft) continue;
        if (s->last_used_seq < oldest_seq) {
            oldest_seq = s->last_used_seq;
            best = (int)i;
        }
    }
    return best;
}

sprout_qjs_status_t sprout_qjs_pool_acquire(
    sprout_qjs_pool_t *pool,
    const char *card_key,
    uint64_t *out_epoch,
    sprout_qjs_isolate_t **out_isolate
) {
    if (!pool || !card_key || card_key[0] == '\0' || !out_epoch || !out_isolate) {
        return SPROUT_QJS_ERR_BAD_ARG;
    }

    int free_idx = -1;
    for (size_t i = 0u; i < pool->max_slots; ++i) {
        sprout_pool_slot_t *s = &pool->slots[i];
        if (s->card_key) {
            if (strcmp(s->card_key, card_key) == 0) {
                s->last_used_seq = ++pool->access_seq;
                *out_epoch = s->epoch;
                *out_isolate = s->isolate;
                return SPROUT_QJS_OK;
            }
        } else if (free_idx < 0) {
            free_idx = (int)i;
        }
    }

    int target_idx = free_idx;
    if (target_idx < 0) {
        /* Prefer evicting oldest unpinned slot; only evict pinned if 100% of slots are pinned. */
        target_idx = sprout_pool_find_victim(pool, false);
        if (target_idx < 0) {
            target_idx = sprout_pool_find_victim(pool, true);
        }
        if (target_idx < 0) return SPROUT_QJS_ERR_OOM;
        sprout_pool_clear_slot(&pool->slots[target_idx]);
        if (pool->active_slots > 0u) pool->active_slots -= 1u;
    }

    sprout_qjs_isolate_t *iso = sprout_qjs_isolate_create(
        &pool->limits,
        pool->has_backend ? &pool->backend : NULL
    );
    if (!iso) return SPROUT_QJS_ERR_OOM;

    char *key_copy = sprout_strdup_safe(card_key);
    if (!key_copy) {
        sprout_qjs_isolate_destroy(iso);
        return SPROUT_QJS_ERR_OOM;
    }

    sprout_pool_slot_t *slot = &pool->slots[target_idx];
    slot->card_key = key_copy;
    slot->epoch = pool->next_epoch++;
    slot->last_used_seq = ++pool->access_seq;
    slot->pinned_has_draft = false;
    slot->isolate = iso;
    pool->active_slots += 1u;

    *out_epoch = slot->epoch;
    *out_isolate = slot->isolate;
    return SPROUT_QJS_OK;
}

sprout_qjs_status_t sprout_qjs_pool_set_pinned(
    sprout_qjs_pool_t *pool,
    const char *card_key,
    bool pinned_has_draft
) {
    if (!pool || !card_key) return SPROUT_QJS_ERR_BAD_ARG;
    for (size_t i = 0u; i < pool->max_slots; ++i) {
        sprout_pool_slot_t *s = &pool->slots[i];
        if (s->card_key && strcmp(s->card_key, card_key) == 0) {
            s->pinned_has_draft = pinned_has_draft;
            return SPROUT_QJS_OK;
        }
    }
    return SPROUT_QJS_ERR_POOL_EVICTED;
}

bool sprout_qjs_pool_is_epoch_live(
    const sprout_qjs_pool_t *pool,
    const char *card_key,
    uint64_t epoch
) {
    if (!pool || !card_key || epoch == 0u) return false;
    for (size_t i = 0u; i < pool->max_slots; ++i) {
        const sprout_pool_slot_t *s = &pool->slots[i];
        if (s->card_key && strcmp(s->card_key, card_key) == 0) {
            return s->epoch == epoch;
        }
    }
    return false;
}

size_t sprout_qjs_pool_active_count(const sprout_qjs_pool_t *pool) {
    return pool ? pool->active_slots : 0u;
}

size_t sprout_qjs_pool_trim_memory(sprout_qjs_pool_t *pool, size_t target_slots) {
    if (!pool) return 0u;
    size_t evicted = 0u;
    while (pool->active_slots > target_slots) {
        int victim = sprout_pool_find_victim(pool, false);
        if (victim < 0) break; /* Never drop cards with active unsent drafts during background trim! */
        sprout_pool_clear_slot(&pool->slots[victim]);
        pool->active_slots -= 1u;
        evicted += 1u;
    }
    return evicted;
}

void sprout_qjs_pool_evict(sprout_qjs_pool_t *pool, const char *card_key) {
    if (!pool || !card_key) return;
    for (size_t i = 0u; i < pool->max_slots; ++i) {
        sprout_pool_slot_t *s = &pool->slots[i];
        if (s->card_key && strcmp(s->card_key, card_key) == 0) {
            sprout_pool_clear_slot(s);
            if (pool->active_slots > 0u) pool->active_slots -= 1u;
            return;
        }
    }
}
