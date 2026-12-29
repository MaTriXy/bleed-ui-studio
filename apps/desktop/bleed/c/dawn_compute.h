// Flat C99/C11 ABI bridge over Dawn (webgpu.h) for Bleed's pure-Blood WebGPU
// compute neural segmentation engine (ml.blood / ml_birefnet.blood).
// Reuses the caller's existing WGPUInstance, WGPUDevice, and WGPUQueue handles
// (from DawnHost.{instance,device,queue}) without modifying dawn_shim.{h,c}.
#ifndef BLEED_DAWN_COMPUTE_H
#define BLEED_DAWN_COMPUTE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Queries compute-relevant device limits. Returns 1 on success, 0 on failure.
uint32_t bd_dawn_cmp_limits(
    uint64_t dev,
    uint64_t *max_buf_out,
    uint64_t *max_storage_out,
    uint32_t *min_ubo_align_out,
    uint32_t *max_wg_storage_out,
    uint32_t *max_storage_per_stage_out);

// Buffers (size is rounded up to a multiple of 4 bytes).
uint64_t bd_dawn_cmp_buf_create(uint64_t dev, uint64_t size, uint32_t usage);
void     bd_dawn_cmp_buf_write(uint64_t queue, uint64_t buf, uint64_t offset,
                               const uint8_t *data, size_t len);
void     bd_dawn_cmp_buf_release(uint64_t buf);
void     bd_dawn_cmp_buf_destroy(uint64_t buf);
uint32_t bd_dawn_cmp_buf_read_sync(uint64_t inst, uint64_t dev, uint64_t buf,
                                   uint8_t *out, size_t out_len);

// Validation error scopes (pop returns 1 when no error occurred, 0 on error).
void     bd_dawn_cmp_push_val_scope(uint64_t dev);
uint32_t bd_dawn_cmp_pop_val_scope(uint64_t inst, uint64_t dev,
                                   uint8_t *err_out, size_t err_cap,
                                   uint32_t *err_len_out);

// WGSL shader modules and auto-layout compute pipelines (validated).
uint64_t bd_dawn_cmp_shader_create(uint64_t inst, uint64_t dev,
                                   const uint8_t *wgsl, size_t len,
                                   uint8_t *err_out, size_t err_cap,
                                   uint32_t *err_len_out);
void     bd_dawn_cmp_shader_release(uint64_t mod);

uint64_t bd_dawn_cmp_pipeline_create(uint64_t inst, uint64_t dev, uint64_t mod,
                                     const uint8_t *entry, size_t entry_len,
                                     uint8_t *err_out, size_t err_cap,
                                     uint32_t *err_len_out);
uint64_t bd_dawn_cmp_pipeline_bgl(uint64_t pipe, uint32_t group_idx);
void     bd_dawn_cmp_pipeline_release(uint64_t pipe);
void     bd_dawn_cmp_bgl_release(uint64_t bgl);

// Creates a bind group with binding 0 = uniform buffer slice (ubo_off, ubo_size)
// and bindings 1..storage_count = full storage buffers b1..b7 (max 7).
uint64_t bd_dawn_cmp_bg_create(uint64_t dev, uint64_t bgl,
                               uint64_t ubo_buf, uint64_t ubo_off, uint64_t ubo_size,
                               uint32_t storage_count,
                               uint64_t b1, uint64_t b2, uint64_t b3, uint64_t b4,
                               uint64_t b5, uint64_t b6, uint64_t b7);
void     bd_dawn_cmp_bg_release(uint64_t bg);

// Command encoding and compute pass dispatch.
uint64_t bd_dawn_cmp_enc_create(uint64_t dev);
void     bd_dawn_cmp_enc_copy_buf(uint64_t enc,
                                  uint64_t src, uint64_t src_off,
                                  uint64_t dst, uint64_t dst_off,
                                  uint64_t size);
void     bd_dawn_cmp_enc_submit(uint64_t queue, uint64_t enc);
void     bd_dawn_cmp_enc_discard(uint64_t enc);

uint64_t bd_dawn_cmp_pass_begin(uint64_t enc);
void     bd_dawn_cmp_pass_set_pipeline(uint64_t pass, uint64_t pipe);
void     bd_dawn_cmp_pass_set_bg(uint64_t pass, uint32_t group_idx, uint64_t bg);
void     bd_dawn_cmp_pass_dispatch(uint64_t pass, uint32_t gx, uint32_t gy, uint32_t gz);
void     bd_dawn_cmp_pass_end(uint64_t pass);

// Waits for all submitted queue work to finish. Returns 1 on success, 0 on error.
uint32_t bd_dawn_cmp_wait_idle(uint64_t inst, uint64_t dev, uint64_t queue);

#ifdef __cplusplus
}
#endif

#endif /* BLEED_DAWN_COMPUTE_H */
