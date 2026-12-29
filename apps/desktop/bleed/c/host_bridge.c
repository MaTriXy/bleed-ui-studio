// Thin trampoline binding apps/editor's 7 BdHost extern-service symbols directly
// to the active thread's pure-Blood HostEngine (host_hooks.blood) via its
// std.hot box handle, plus OS wall/monotonic clock and CSPRNG primitives.
#if defined(__linux__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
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

extern void bleed_hook_rhi_submit(uint64_t box, const uint8_t *cmds, uint64_t cmds_len,
                                  const uint8_t *ubo, uint64_t ubo_len);
extern void bleed_hook_rhi_upload_buf(uint64_t box, uint32_t slot, const uint8_t *data, uint64_t len);
extern void bleed_hook_rhi_upload_tex(uint64_t box, uint32_t tex_id, uint32_t fmt,
                                      uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                                      const uint8_t *data, uint64_t len);
extern void bleed_hook_c2d_present(uint64_t box, uint32_t target_id, const uint8_t *bwc2, uint64_t len);
extern uint32_t bleed_hook_measure_run(uint64_t box, const uint8_t *font_css, uint64_t font_len,
                                       const uint8_t *text, uint64_t text_len, float letter_spacing,
                                       uint8_t *out, uint64_t out_len);

static _Thread_local uint64_t g_bleed_host_box = 0;

void bd_host_set_box(uint64_t box) { g_bleed_host_box = box; }
uint64_t bd_host_get_box(void) { return g_bleed_host_box; }

uint64_t bd_host_mono_ns(void) {
#if defined(_WIN32)
    LARGE_INTEGER c, f;
    if (!QueryPerformanceFrequency(&f) || !QueryPerformanceCounter(&c) || f.QuadPart <= 0) return 0;
    uint64_t sec = (uint64_t)(c.QuadPart / f.QuadPart);
    uint64_t rem = (uint64_t)(c.QuadPart % f.QuadPart);
    return sec * 1000000000uLL + (rem * 1000000000uLL) / (uint64_t)f.QuadPart;
#else
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000000000uLL + (uint64_t)ts.tv_nsec;
#endif
}

// Unix epoch milliseconds, matching Date.now() for document timestamps and TTLs.
double bd_now_ms(void) {
#if defined(_WIN32)
    FILETIME ft;
    GetSystemTimePreciseAsFileTime(&ft);
    uint64_t ticks = ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
    const uint64_t epoch_diff = 116444736000000000uLL;
    if (ticks <= epoch_diff) return 0.0;
    return (double)(ticks - epoch_diff) / 10000.0;
#else
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0) return 0.0;
    return 1000.0 * (double)ts.tv_sec + 1e-6 * (double)ts.tv_nsec;
#endif
}

uint64_t bd_rand_u64(void) {
    uint64_t v = 0;
#if defined(_WIN32)
    if (BCryptGenRandom(NULL, (PUCHAR)&v, sizeof(v), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) abort();
#elif defined(__APPLE__)
    arc4random_buf(&v, sizeof(v));
#elif defined(__linux__)
    size_t done = 0;
    uint8_t *p = (uint8_t *)&v;
    while (done < sizeof(v)) {
        ssize_t r = getrandom(p + done, sizeof(v) - done, 0);
        if (r < 0) {
            if (errno == EINTR) continue;
            abort();
        }
        done += (size_t)r;
    }
#endif
    return v;
}

void bd_rhi_submit(const uint8_t *cmds, size_t cmds_len, const uint8_t *ubo, size_t ubo_len) {
    if (g_bleed_host_box) bleed_hook_rhi_submit(g_bleed_host_box, cmds, (uint64_t)cmds_len, ubo, (uint64_t)ubo_len);
}

void bd_rhi_upload_buf(uint32_t slot, const uint8_t *data, size_t len) {
    if (g_bleed_host_box) bleed_hook_rhi_upload_buf(g_bleed_host_box, slot, data, (uint64_t)len);
}

void bd_rhi_upload_tex(uint32_t tex_id, uint32_t fmt, uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                       const uint8_t *data, size_t len) {
    if (g_bleed_host_box) bleed_hook_rhi_upload_tex(g_bleed_host_box, tex_id, fmt, x, y, w, h, data, (uint64_t)len);
}

void bd_c2d_present(uint32_t target_id, const uint8_t *bwc2, size_t len) {
    if (g_bleed_host_box) bleed_hook_c2d_present(g_bleed_host_box, target_id, bwc2, (uint64_t)len);
}

uint32_t bd_measure_run(const uint8_t *font_css, size_t font_len, const uint8_t *text, size_t text_len,
                        float letter_spacing, uint8_t *out, size_t out_len) {
    if (!g_bleed_host_box) return 0u;
    return bleed_hook_measure_run(g_bleed_host_box, font_css, (uint64_t)font_len,
                                  text, (uint64_t)text_len, letter_spacing, out, (uint64_t)out_len);
}