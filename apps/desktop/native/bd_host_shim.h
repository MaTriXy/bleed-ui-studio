#ifndef BD_HOST_SHIM_H
#define BD_HOST_SHIM_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Input slices are borrowed for this call only. Copy before scheduling work.
 * Never re-enter the editor from a callback. Missing callbacks are allowed. */
typedef struct BdHostCallbacks {
    void (*rhi_submit)(void *userdata, const uint8_t *cmds, size_t cmds_len,
                       const uint8_t *ubo_ring, size_t ubo_len);
    void (*rhi_upload_buf)(void *userdata, uint32_t slot, const uint8_t *data, size_t len);
    void (*rhi_upload_tex)(void *userdata, uint32_t tex_id, uint32_t fmt,
                           uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                           const uint8_t *data, size_t len);
    void (*c2d_present)(void *userdata, uint32_t target_id, const uint8_t *bwc2, size_t len);
    /* Write width, ascent and descent as three little-endian floats. Return
     * 12 on success or 0 to use the editor's text metric estimator. */
    uint32_t (*measure_run)(void *userdata, const uint8_t *font_css, size_t font_len,
                            const uint8_t *text, size_t text_len, float letter_spacing,
                            uint8_t *out, size_t out_len);
    double (*now_ms)(void *userdata);
    uint64_t (*rand_u64)(void *userdata);
} BdHostCallbacks;

/* Copies cb for this thread. Keep userdata alive until replaced or cleared.
 * NULL restores no-op rendering, estimated metrics, monotonic time and OS RNG. */
#if defined(_WIN32)
#define BD_EXPORT __declspec(dllimport)
#else
#define BD_EXPORT __attribute__((visibility("default")))
#endif
BD_EXPORT void bd_host_set_callbacks(const BdHostCallbacks *cb, void *userdata);

#ifdef __cplusplus
}
#endif
#endif
