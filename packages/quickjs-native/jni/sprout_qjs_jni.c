/*
 * Android NDK JNI Bridge for Sprout Native QuickJS-ng C99 Engine.
 *
 * Package: build.raft.sprout.runtime.NativeQuickJsBridge
 * Built with Android 15+ 16 KiB ELF page alignment (-Wl,-z,max-page-size=16384).
 * All pool handles MUST be called from the dedicated single-threaded SproutEngineThread.
 */
#include "sprout_qjs.h"

#ifdef __ANDROID__
#include <jni.h>
#else
#include <stdint.h>
#endif

#include <stdlib.h>
#include <string.h>

#ifdef __ANDROID__

static jlong ptr_to_jlong(void *ptr) {
    return (jlong)(intptr_t)ptr;
}

static void *jlong_to_ptr(jlong handle) {
    return (void *)(intptr_t)handle;
}

JNIEXPORT jlong JNICALL
Java_build_raft_sprout_runtime_NativeQuickJsBridge_nativeCreatePool(
    JNIEnv *env,
    jobject thiz,
    jint maxSlots,
    jlong memoryLimitBytes,
    jlong maxStackBytes,
    jint maxInterruptTicks,
    jint wallTimeoutMs
) {
    (void)env;
    (void)thiz;
    sprout_qjs_limits_t lim = sprout_qjs_default_limits();
    if (memoryLimitBytes > 0) lim.memory_limit_bytes = (size_t)memoryLimitBytes;
    if (maxStackBytes > 0) lim.max_stack_bytes = (size_t)maxStackBytes;
    if (maxInterruptTicks > 0) lim.max_interrupt_ticks = (uint32_t)maxInterruptTicks;
    if (wallTimeoutMs > 0) lim.wall_timeout_ms = (uint32_t)wallTimeoutMs;

    sprout_qjs_pool_t *pool = sprout_qjs_pool_create(
        maxSlots > 0 ? (size_t)maxSlots : SPROUT_QJS_DEFAULT_POOL_CAPACITY,
        &lim,
        NULL
    );
    return ptr_to_jlong(pool);
}

JNIEXPORT void JNICALL
Java_build_raft_sprout_runtime_NativeQuickJsBridge_nativeDestroyPool(
    JNIEnv *env,
    jobject thiz,
    jlong poolHandle
) {
    (void)env;
    (void)thiz;
    sprout_qjs_pool_t *pool = (sprout_qjs_pool_t *)jlong_to_ptr(poolHandle);
    if (pool) sprout_qjs_pool_destroy(pool);
}

JNIEXPORT jlong JNICALL
Java_build_raft_sprout_runtime_NativeQuickJsBridge_nativeAcquireEpoch(
    JNIEnv *env,
    jobject thiz,
    jlong poolHandle,
    jstring cardKey
) {
    (void)thiz;
    sprout_qjs_pool_t *pool = (sprout_qjs_pool_t *)jlong_to_ptr(poolHandle);
    if (!pool || !cardKey) return 0;
    const char *key = (*env)->GetStringUTFChars(env, cardKey, NULL);
    if (!key) return 0;
    uint64_t epoch = 0u;
    sprout_qjs_isolate_t *iso = NULL;
    sprout_qjs_status_t st = sprout_qjs_pool_acquire(pool, key, &epoch, &iso);
    (*env)->ReleaseStringUTFChars(env, cardKey, key);
    return st == SPROUT_QJS_OK ? (jlong)epoch : 0;
}

JNIEXPORT jboolean JNICALL
Java_build_raft_sprout_runtime_NativeQuickJsBridge_nativeSetPinned(
    JNIEnv *env,
    jobject thiz,
    jlong poolHandle,
    jstring cardKey,
    jboolean pinned
) {
    (void)thiz;
    sprout_qjs_pool_t *pool = (sprout_qjs_pool_t *)jlong_to_ptr(poolHandle);
    if (!pool || !cardKey) return JNI_FALSE;
    const char *key = (*env)->GetStringUTFChars(env, cardKey, NULL);
    if (!key) return JNI_FALSE;
    sprout_qjs_status_t st = sprout_qjs_pool_set_pinned(pool, key, pinned == JNI_TRUE);
    (*env)->ReleaseStringUTFChars(env, cardKey, key);
    return st == SPROUT_QJS_OK ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_build_raft_sprout_runtime_NativeQuickJsBridge_nativeTrimMemory(
    JNIEnv *env,
    jobject thiz,
    jlong poolHandle,
    jint targetSlots
) {
    (void)env;
    (void)thiz;
    sprout_qjs_pool_t *pool = (sprout_qjs_pool_t *)jlong_to_ptr(poolHandle);
    if (!pool) return 0;
    return (jint)sprout_qjs_pool_trim_memory(pool, targetSlots > 0 ? (size_t)targetSlots : 0u);
}

JNIEXPORT jstring JNICALL
Java_build_raft_sprout_runtime_NativeQuickJsBridge_nativeEvalJson(
    JNIEnv *env,
    jobject thiz,
    jlong poolHandle,
    jstring cardKey,
    jlong expectedEpoch,
    jstring jsCode,
    jstring inputJson
) {
    (void)thiz;
    sprout_qjs_pool_t *pool = (sprout_qjs_pool_t *)jlong_to_ptr(poolHandle);
    if (!pool || !cardKey || !jsCode) return NULL;
    const char *key = (*env)->GetStringUTFChars(env, cardKey, NULL);
    if (!key) return NULL;
    if (!sprout_qjs_pool_is_epoch_live(pool, key, (uint64_t)expectedEpoch)) {
        (*env)->ReleaseStringUTFChars(env, cardKey, key);
        return (*env)->NewStringUTF(env, "{\"ok\":false,\"code\":\"pool_evicted\"}");
    }
    uint64_t epoch = 0u;
    sprout_qjs_isolate_t *iso = NULL;
    sprout_qjs_status_t acq = sprout_qjs_pool_acquire(pool, key, &epoch, &iso);
    (*env)->ReleaseStringUTFChars(env, cardKey, key);
    if (acq != SPROUT_QJS_OK || !iso) {
        return (*env)->NewStringUTF(env, "{\"ok\":false,\"code\":\"pool_acquire_failed\"}");
    }

    const char *code = (*env)->GetStringUTFChars(env, jsCode, NULL);
    const char *in_str = inputJson ? (*env)->GetStringUTFChars(env, inputJson, NULL) : NULL;
    sprout_qjs_eval_result_t res = sprout_qjs_isolate_eval(
        iso,
        code,
        code ? strlen(code) : 0u,
        in_str,
        in_str ? strlen(in_str) : 0u
    );
    if (code) (*env)->ReleaseStringUTFChars(env, jsCode, code);
    if (in_str) (*env)->ReleaseStringUTFChars(env, inputJson, in_str);

    jstring out = NULL;
    if (res.status == SPROUT_QJS_OK && res.json_output) {
        out = (*env)->NewStringUTF(env, res.json_output);
    } else {
        out = (*env)->NewStringUTF(env, "{\"ok\":false,\"code\":\"eval_failed\"}");
    }
    sprout_qjs_eval_result_free(&res);
    return out;
}

#endif /* __ANDROID__ */
