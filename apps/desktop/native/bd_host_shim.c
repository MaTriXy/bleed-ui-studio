#if defined(__linux__)
#define _POSIX_C_SOURCE 200809L
#endif

#include "bd_host_shim.h"
#include <stdlib.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#else
#include <time.h>
#if defined(__linux__)
#include <errno.h>
#include <sys/random.h>
#endif
#endif

_Static_assert(sizeof(size_t) == 8 && sizeof(void *) == 8, "64-bit host required");

static _Thread_local BdHostCallbacks host;
static _Thread_local void *context;

/* Called by the native-only @export in bd_host.blood. */
void bd_host_install(const void *callbacks, void *userdata) {
    const BdHostCallbacks *cb = callbacks;
    host = cb ? *cb : (BdHostCallbacks){0};
    context = cb ? userdata : NULL;
}

void bd_rhi_submit(const uint8_t *cmds, size_t cmds_len,
                   const uint8_t *ubo_ring, size_t ubo_len) {
    if (host.rhi_submit) host.rhi_submit(context, cmds, cmds_len, ubo_ring, ubo_len);
}

void bd_rhi_upload_buf(uint32_t slot, const uint8_t *data, size_t len) {
    if (host.rhi_upload_buf) host.rhi_upload_buf(context, slot, data, len);
}

void bd_rhi_upload_tex(uint32_t tex_id, uint32_t fmt,
                       uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                       const uint8_t *data, size_t len) {
    if (host.rhi_upload_tex) host.rhi_upload_tex(context, tex_id, fmt, x, y, w, h, data, len);
}

void bd_c2d_present(uint32_t target_id, const uint8_t *bwc2, size_t len) {
    if (host.c2d_present) host.c2d_present(context, target_id, bwc2, len);
}

uint32_t bd_measure_run(const uint8_t *font_css, size_t font_len, const uint8_t *text,
                        size_t text_len, float letter_spacing, uint8_t *out, size_t out_len) {
    if (!host.measure_run) return 0;
    return host.measure_run(context, font_css, font_len, text, text_len, letter_spacing, out, out_len);
}

double bd_now_ms(void) {
    if (host.now_ms) return host.now_ms(context);
#if defined(_WIN32)
    LARGE_INTEGER counter, freq;
    if (!QueryPerformanceFrequency(&freq) || !QueryPerformanceCounter(&counter)) return 0;
    return 1000.0 * (double)counter.QuadPart / (double)freq.QuadPart;
#else
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return 1000.0 * (double)ts.tv_sec + 1e-6 * (double)ts.tv_nsec;
#endif
}

uint64_t bd_rand_u64(void) {
    if (host.rand_u64) return host.rand_u64(context);
    uint64_t value;
    /* The host ABI has no error return. Never substitute predictable bytes. */
#if defined(_WIN32)
    if (BCryptGenRandom(NULL, (PUCHAR)&value, sizeof(value), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
        abort();
#elif defined(__APPLE__)
    arc4random_buf(&value, sizeof(value));
#elif defined(__linux__)
    size_t done = 0;
    while (done < sizeof(value)) {
        ssize_t n = getrandom((uint8_t *)&value + done, sizeof(value) - done, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) abort();
        done += (size_t)n;
    }
#else
#error Unsupported random source
#endif
    return value;
}
