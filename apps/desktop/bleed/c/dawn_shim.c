// Flat C11 bridge over Dawn (webgpu.h) for Bleed's pure-Blood BDGP v1 executor.
#if defined(__linux__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include "dawn_shim.h"

#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <webgpu/webgpu.h>

#if defined(__APPLE__)
#include <CoreFoundation/CoreFoundation.h>
#include <CoreVideo/CVPixelBuffer.h>
#include <IOSurface/IOSurface.h>
extern uint64_t blood_mac_set_external_texture(
    uint64_t host, uint64_t slot, uint64_t kind, uint64_t object, uint64_t flags);
#elif defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef COBJMACROS
#define COBJMACROS
#endif
#include <windows.h>
#include <d3d12.h>
#include <dxgi1_6.h>
extern WGPUInstance bd_dawn_create_instance_win(const WGPUInstanceDescriptor *desc);
extern uint64_t blood_win_d3d12_device(uint64_t host);
extern uint64_t blood_win_set_external_d3d12_handle_synced(
    uint64_t host, uint64_t slot, uint64_t shared_handle,
    uint64_t w, uint64_t h, uint64_t flags,
    uint64_t fence_handle, uint64_t fence_value);
#elif defined(__linux__)
extern uint64_t blood_linux_wgpu_instance(uint64_t host);
extern uint64_t blood_linux_wgpu_device(uint64_t host);
extern uint32_t blood_linux_wgpu_errors(uint64_t host);
extern uint64_t blood_linux_set_external_wgpu_texture(
    uint64_t host, uint64_t slot, uint64_t wgpu_tex_view,
    uint64_t w, uint64_t h, uint64_t flags);
#endif

#define BD_UI_EXT_PREMULTIPLIED 1u
#define BD_UI_EXT_SOURCE_SURFACE 2u
#define BD_PRESENT_RING 3u

#define H(p) ((uint64_t)(uintptr_t)(p))
#define P(T, h) ((T)(uintptr_t)(h))
#define SV(lit) ((WGPUStringView){ .data = (lit), .length = sizeof(lit) - 1u })

typedef struct PresentSlot {
    WGPUTexture             tex;
    WGPUTextureView         view;
    WGPUTextureView         srgb_view; // Linux shared-device sRGB view
    WGPUSharedTextureMemory shared;
    int                     initialized;
#if defined(__APPLE__)
    IOSurfaceRef            iosurface;
#elif defined(_WIN32)
    ID3D12Resource         *d3d_res;
    HANDLE                  shared_handle;
#endif
} PresentSlot;

typedef struct BdDawn {
    WGPUInstance    instance;
    WGPUAdapter     adapter;
    WGPUDevice      device;
    WGPUQueue       queue;
    int             owns_device;
    uint32_t        present_mode;
    uint32_t        max_tex_dim;
    uint64_t        max_buf_size;
    uint64_t        max_storage_size;
    atomic_uint     lost;
    atomic_uint     err_count;
    char            adapter_name[128];

    uint64_t        ui_host;
    uint32_t        pres_w;
    uint32_t        pres_h;
    uint32_t        pres_cursor;
    int             pres_active; // index into ring, or -1
    PresentSlot     ring[BD_PRESENT_RING];
    WGPUBuffer      readback_buf;
    uint64_t        readback_cap;
    uint32_t        readback_bpr;
} BdDawn;

static WGPUTextureFormat map_fmt(uint32_t fmt) {
    switch (fmt) {
        case BD_DAWN_FMT_R8:    return WGPUTextureFormat_R8Unorm;
        case BD_DAWN_FMT_BGRA8: return WGPUTextureFormat_BGRA8Unorm;
        default:                return WGPUTextureFormat_RGBA8Unorm;
    }
}

static int wait_future(WGPUInstance inst, WGPUFuture f) {
    if (!inst || f.id == 0) return 0;
    WGPUFutureWaitInfo info = { .future = f, .completed = 0 };
    while (!info.completed) {
        WGPUWaitStatus st = wgpuInstanceWaitAny(inst, 1, &info, 5000000000uLL);
        if (st == WGPUWaitStatus_Error) return 0;
    }
    return 1;
}

static void on_adapter(WGPURequestAdapterStatus status, WGPUAdapter adapter, WGPUStringView msg,
                       void *u1, void *u2) {
    if (status != WGPURequestAdapterStatus_Success && !u2) {
        fprintf(stderr, "bleed-dawn: adapter request failed (%d): %.*s\n",
                (int)status, (int)msg.length, msg.data ? msg.data : "");
    }
    *(WGPUAdapter *)u1 = (status == WGPURequestAdapterStatus_Success) ? adapter : NULL;
}

static void on_device(WGPURequestDeviceStatus status, WGPUDevice device, WGPUStringView msg,
                      void *u1, void *u2) {
    if (status != WGPURequestDeviceStatus_Success && !u2) {
        fprintf(stderr, "bleed-dawn: device request failed (%d): %.*s\n",
                (int)status, (int)msg.length, msg.data ? msg.data : "");
    }
    *(WGPUDevice *)u1 = (status == WGPURequestDeviceStatus_Success) ? device : NULL;
}

static void on_error(WGPUDevice const *d, WGPUErrorType type, WGPUStringView msg, void *u1, void *u2) {
    (void)d; (void)u2;
    BdDawn *g = (BdDawn *)u1;
    if (g) atomic_fetch_add_explicit(&g->err_count, 1u, memory_order_relaxed);
    fprintf(stderr, "bleed-dawn: uncaptured error (%d): %.*s\n",
            (int)type, (int)msg.length, msg.data ? msg.data : "");
}

static void on_lost(WGPUDevice const *d, WGPUDeviceLostReason reason, WGPUStringView msg, void *u1, void *u2) {
    (void)d; (void)u2;
    if (reason == WGPUDeviceLostReason_Destroyed || reason == WGPUDeviceLostReason_CallbackCancelled) return;
    BdDawn *g = (BdDawn *)u1;
    if (g) atomic_store_explicit(&g->lost, 1u, memory_order_release);
    fprintf(stderr, "bleed-dawn: device lost (%d): %.*s\n",
            (int)reason, (int)msg.length, msg.data ? msg.data : "");
}

static void on_work_done(WGPUQueueWorkDoneStatus status, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    *(uint32_t *)u1 = (status == WGPUQueueWorkDoneStatus_Success) ? 1u : 0u;
}

static void on_mapped(WGPUMapAsyncStatus status, WGPUStringView msg, void *u1, void *u2) {
    (void)u2;
    if (status != WGPUMapAsyncStatus_Success) {
        fprintf(stderr, "bleed-dawn: map failed (%d): %.*s\n",
                (int)status, (int)msg.length, msg.data ? msg.data : "");
    }
    *(uint32_t *)u1 = (status == WGPUMapAsyncStatus_Success) ? 1u : 0u;
}

#if defined(_WIN32)
static int has_local_dxc(void) {
    wchar_t path[MAX_PATH + 32];
    DWORD n = GetModuleFileNameW(NULL, path, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return 0;
    while (n > 0 && path[n - 1] != L'\\' && path[n - 1] != L'/') n--;
    wcscpy(path + n, L"dxcompiler.dll");
    DWORD attrs = GetFileAttributesW(path);
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}
#endif

static void free_present_slot(PresentSlot *s) {
    if (s->srgb_view) { wgpuTextureViewRelease(s->srgb_view); s->srgb_view = NULL; }
    if (s->view) { wgpuTextureViewRelease(s->view); s->view = NULL; }
    if (s->tex) { wgpuTextureRelease(s->tex); s->tex = NULL; }
    if (s->shared) { wgpuSharedTextureMemoryRelease(s->shared); s->shared = NULL; }
#if defined(__APPLE__)
    if (s->iosurface) { CFRelease(s->iosurface); s->iosurface = NULL; }
#elif defined(_WIN32)
    if (s->shared_handle) { CloseHandle(s->shared_handle); s->shared_handle = NULL; }
    if (s->d3d_res) { ID3D12Resource_Release(s->d3d_res); s->d3d_res = NULL; }
#endif
    s->initialized = 0;
}

static void free_present_ring(BdDawn *g) {
    for (uint32_t i = 0; i < BD_PRESENT_RING; i++) free_present_slot(&g->ring[i]);
    if (g->readback_buf) { wgpuBufferRelease(g->readback_buf); g->readback_buf = NULL; }
    g->readback_cap = 0;
    g->readback_bpr = 0;
    g->pres_active = -1;
    g->pres_w = 0;
    g->pres_h = 0;
}

static void fill_limits(BdDawn *g) {
    WGPULimits lim = WGPU_LIMITS_INIT;
    if (wgpuDeviceGetLimits(g->device, &lim) == WGPUStatus_Success) {
        g->max_tex_dim = lim.maxTextureDimension2D ? lim.maxTextureDimension2D : 8192u;
        g->max_buf_size = lim.maxBufferSize ? lim.maxBufferSize : 268435456uLL;
        uint64_t ms = lim.maxStorageBufferBindingSize ? lim.maxStorageBufferBindingSize : 134217728uLL;
        g->max_storage_size = ms < g->max_buf_size ? ms : g->max_buf_size;
    } else {
        g->max_tex_dim = 8192u;
        g->max_buf_size = 268435456uLL;
        g->max_storage_size = 134217728uLL;
    }
}

uint64_t bd_dawn_create(uint64_t ui_host) {
    BdDawn *g = (BdDawn *)calloc(1, sizeof(BdDawn));
    if (!g) return 0;
    g->ui_host = ui_host;
    g->pres_active = -1;
    atomic_init(&g->lost, 0u);
    atomic_init(&g->err_count, 0u);

#if defined(__linux__)
    if (ui_host != 0) {
        WGPUInstance inst = P(WGPUInstance, blood_linux_wgpu_instance(ui_host));
        WGPUDevice dev = P(WGPUDevice, blood_linux_wgpu_device(ui_host));
        if (inst && dev) {
            wgpuInstanceAddRef(inst);
            wgpuDeviceAddRef(dev);
            g->instance = inst;
            g->device = dev;
            g->queue = wgpuDeviceGetQueue(dev);
            g->owns_device = 0;
            g->present_mode = BD_DAWN_PRESENT_WGPU_VIEW;
            WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
            if (wgpuDeviceGetAdapterInfo(dev, &info) == WGPUStatus_Success) {
                WGPUStringView name = info.device.length ? info.device : info.description;
                if (name.data && name.length) {
                    size_t n = name.length < sizeof(g->adapter_name) ? name.length : sizeof(g->adapter_name) - 1;
                    memcpy(g->adapter_name, name.data, n);
                    g->adapter_name[n] = '\0';
                }
                wgpuAdapterInfoFreeMembers(info);
            }
            fill_limits(g);
            return H(g);
        }
    }
#endif

    WGPUInstanceFeatureName inst_feats[1] = { WGPUInstanceFeatureName_TimedWaitAny };
    WGPUInstanceDescriptor idesc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    idesc.requiredFeatureCount = 1;
    idesc.requiredFeatures = inst_feats;
#if defined(_WIN32)
    g->instance = bd_dawn_create_instance_win(&idesc);
#else
    g->instance = wgpuCreateInstance(&idesc);
#endif
    if (!g->instance) goto fail;

    WGPURequestAdapterOptions ao = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
    ao.powerPreference = WGPUPowerPreference_HighPerformance;
#if defined(_WIN32)
    const char *disabled_toggles[1] = { "use_dxc" };
    WGPUDawnTogglesDescriptor toggles = {
        .chain = { .sType = WGPUSType_DawnTogglesDescriptor },
        .disabledToggleCount = 1,
        .disabledToggles = disabled_toggles,
    };
    if (ui_host != 0) {
        int quiet = 1;
        ao.backendType = WGPUBackendType_D3D12;
        if (!has_local_dxc()) ao.nextInChain = &toggles.chain;
        WGPURequestAdapterCallbackInfo dcb0 = {
            .mode = WGPUCallbackMode_WaitAnyOnly,
            .callback = on_adapter,
            .userdata1 = &g->adapter,
            .userdata2 = &quiet,
        };
        wait_future(g->instance, wgpuInstanceRequestAdapter(g->instance, &ao, dcb0));
    }
    if (!g->adapter) {
        ao.backendType = WGPUBackendType_Undefined;
        ao.nextInChain = has_local_dxc() ? NULL : &toggles.chain;
        WGPURequestAdapterCallbackInfo acb = {
            .mode = WGPUCallbackMode_WaitAnyOnly,
            .callback = on_adapter,
            .userdata1 = &g->adapter,
        };
        wait_future(g->instance, wgpuInstanceRequestAdapter(g->instance, &ao, acb));
    }
#else
    {
        WGPURequestAdapterCallbackInfo acb = {
            .mode = WGPUCallbackMode_WaitAnyOnly,
            .callback = on_adapter,
            .userdata1 = &g->adapter,
        };
        wait_future(g->instance, wgpuInstanceRequestAdapter(g->instance, &ao, acb));
    }
#endif
    if (!g->adapter) goto fail;

    {
        WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
        if (wgpuAdapterGetInfo(g->adapter, &info) == WGPUStatus_Success) {
            WGPUStringView nm = info.device.length ? info.device : info.description;
            if (nm.data && nm.length > 0) {
                size_t n = nm.length < sizeof(g->adapter_name) - 1 ? nm.length : sizeof(g->adapter_name) - 1;
                memcpy(g->adapter_name, nm.data, n);
                g->adapter_name[n] = '\0';
            }
            wgpuAdapterInfoFreeMembers(info);
        }
    }

    WGPUFeatureName req_feats[4];
    size_t req_feat_count = 0;
    g->present_mode = BD_DAWN_PRESENT_READBACK;
#if defined(__APPLE__)
    if (wgpuAdapterHasFeature(g->adapter, WGPUFeatureName_SharedTextureMemoryIOSurface) &&
        wgpuAdapterHasFeature(g->adapter, WGPUFeatureName_SharedFenceMTLSharedEvent)) {
        req_feats[req_feat_count++] = WGPUFeatureName_SharedTextureMemoryIOSurface;
        req_feats[req_feat_count++] = WGPUFeatureName_SharedFenceMTLSharedEvent;
        g->present_mode = BD_DAWN_PRESENT_IOSURFACE;
    }
#elif defined(_WIN32)
    if (ui_host != 0 &&
        wgpuAdapterHasFeature(g->adapter, WGPUFeatureName_SharedTextureMemoryDXGISharedHandle) &&
        wgpuAdapterHasFeature(g->adapter, WGPUFeatureName_SharedFenceDXGISharedHandle)) {
        req_feats[req_feat_count++] = WGPUFeatureName_SharedTextureMemoryDXGISharedHandle;
        req_feats[req_feat_count++] = WGPUFeatureName_SharedFenceDXGISharedHandle;
        g->present_mode = BD_DAWN_PRESENT_DXGI;
    }
#endif

    WGPULimits alim = WGPU_LIMITS_INIT;
    WGPULimits rlim = WGPU_LIMITS_INIT;
    int have_limits = 0;
    if (wgpuAdapterGetLimits(g->adapter, &alim) == WGPUStatus_Success) {
        if (alim.maxTextureDimension2D > 0)
            rlim.maxTextureDimension2D = alim.maxTextureDimension2D < 16384u ? alim.maxTextureDimension2D : 16384u;
        if (alim.maxBufferSize > 0)
            rlim.maxBufferSize = alim.maxBufferSize < 1073741824uLL ? alim.maxBufferSize : 1073741824uLL;
        if (alim.maxStorageBufferBindingSize > 0)
            rlim.maxStorageBufferBindingSize = alim.maxStorageBufferBindingSize < 536870912uLL ? alim.maxStorageBufferBindingSize : 536870912uLL;
        have_limits = 1;
    }

    WGPUDeviceDescriptor dd = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd.label = SV("bleed-dawn");
    dd.requiredFeatureCount = req_feat_count;
    dd.requiredFeatures = req_feat_count ? req_feats : NULL;
    dd.requiredLimits = have_limits ? &rlim : NULL;
    dd.deviceLostCallbackInfo = (WGPUDeviceLostCallbackInfo){
        .mode = WGPUCallbackMode_AllowSpontaneous,
        .callback = on_lost,
        .userdata1 = g,
    };
    dd.uncapturedErrorCallbackInfo = (WGPUUncapturedErrorCallbackInfo){
        .callback = on_error,
        .userdata1 = g,
    };
    {
        int quiet = 1;
        WGPURequestDeviceCallbackInfo dcb = {
            .mode = WGPUCallbackMode_WaitAnyOnly,
            .callback = on_device,
            .userdata1 = &g->device,
            .userdata2 = &quiet,
        };
        wait_future(g->instance, wgpuAdapterRequestDevice(g->adapter, &dd, dcb));
    }
    if (!g->device && have_limits) {
        dd.requiredLimits = NULL;
        WGPURequestDeviceCallbackInfo dcb = {
            .mode = WGPUCallbackMode_WaitAnyOnly,
            .callback = on_device,
            .userdata1 = &g->device,
        };
        wait_future(g->instance, wgpuAdapterRequestDevice(g->adapter, &dd, dcb));
    }
    if (!g->device) goto fail;

    g->queue = wgpuDeviceGetQueue(g->device);
    if (!g->queue) goto fail;
    g->owns_device = 1;
    fill_limits(g);
    return H(g);

fail:
    bd_dawn_destroy(H(g));
    return 0;
}

void bd_dawn_destroy(uint64_t ctx) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g) return;
    if (g->queue && g->instance && !atomic_load_explicit(&g->lost, memory_order_acquire)) {
        (void)bd_dawn_wait_idle(ctx);
    }
    free_present_ring(g);
    if (g->queue) wgpuQueueRelease(g->queue);
    if (g->device) {
        if (g->owns_device) wgpuDeviceDestroy(g->device);
        wgpuDeviceRelease(g->device);
    }
    if (g->adapter) wgpuAdapterRelease(g->adapter);
    if (g->instance) wgpuInstanceRelease(g->instance);
    free(g);
}

uint32_t bd_dawn_max_tex_dim(uint64_t ctx) { return ctx ? P(BdDawn *, ctx)->max_tex_dim : 0u; }
uint64_t bd_dawn_max_buf_size(uint64_t ctx) { return ctx ? P(BdDawn *, ctx)->max_buf_size : 0u; }
uint64_t bd_dawn_max_storage_size(uint64_t ctx) { return ctx ? P(BdDawn *, ctx)->max_storage_size : 0u; }
uint32_t bd_dawn_is_lost(uint64_t ctx) {
#if defined(__linux__)
    if (ctx && !P(BdDawn *, ctx)->owns_device) {
        BdDawn *g = P(BdDawn *, ctx);
        return blood_linux_wgpu_device(g->ui_host) != H(g->device);
    }
#endif
    return ctx ? atomic_load_explicit(&P(BdDawn *, ctx)->lost, memory_order_acquire) : 1u;
}
uint32_t bd_dawn_error_count(uint64_t ctx) {
    if (!ctx) return 0u;
    BdDawn *g = P(BdDawn *, ctx);
#if defined(__linux__)
    if (!g->owns_device) return blood_linux_wgpu_errors(g->ui_host);
#endif
    return atomic_load_explicit(&g->err_count, memory_order_relaxed);
}
uint32_t bd_dawn_present_mode(uint64_t ctx) { return ctx ? P(BdDawn *, ctx)->present_mode : 0u; }
uint32_t bd_dawn_swap_format(uint64_t ctx) { (void)ctx; return BD_DAWN_FMT_RGBA8; }
uint64_t bd_dawn_instance(uint64_t ctx) { return ctx ? H(P(BdDawn *, ctx)->instance) : 0u; }
uint64_t bd_dawn_device(uint64_t ctx) { return ctx ? H(P(BdDawn *, ctx)->device) : 0u; }
uint64_t bd_dawn_queue(uint64_t ctx) { return ctx ? H(P(BdDawn *, ctx)->queue) : 0u; }

uint32_t bd_dawn_adapter_name(uint64_t ctx, uint8_t *out, size_t out_len) {
    if (!ctx || !out || out_len == 0) return 0u;
    const char *s = P(BdDawn *, ctx)->adapter_name;
    size_t n = strlen(s);
    if (n > out_len) n = out_len;
    memcpy(out, s, n);
    return (uint32_t)n;
}

uint32_t bd_dawn_wait_idle(uint64_t ctx) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->queue || !g->instance) return 0u;
    uint32_t ok = 0u;
    WGPUQueueWorkDoneCallbackInfo cb = {
        .mode = WGPUCallbackMode_WaitAnyOnly,
        .callback = on_work_done,
        .userdata1 = &ok,
    };
    if (!wait_future(g->instance, wgpuQueueOnSubmittedWorkDone(g->queue, cb))) return 0u;
    wgpuInstanceProcessEvents(g->instance);
    return ok;
}

void bd_dawn_tick(uint64_t ctx) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g) return;
    if (g->device) wgpuDeviceTick(g->device);
    if (g->instance) wgpuInstanceProcessEvents(g->instance);
}

// ---- Buffers ----------------------------------------------------------------

uint64_t bd_dawn_buf_create(uint64_t ctx, uint64_t size, uint32_t usage) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device || size == 0) return 0;
    WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd.size = (size + 3uLL) & ~3uLL;
    bd.usage = (WGPUBufferUsage)usage;
    return H(wgpuDeviceCreateBuffer(g->device, &bd));
}

void bd_dawn_buf_write(uint64_t ctx, uint64_t buf, uint64_t offset, const uint8_t *data, size_t len) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->queue || !buf || !data || len == 0) return;
    WGPUBuffer b = P(WGPUBuffer, buf);
    size_t aligned = len & ~(size_t)3u;
    if (aligned > 0) wgpuQueueWriteBuffer(g->queue, b, offset, data, aligned);
    if (aligned < len) {
        uint8_t tail[4] = { 0, 0, 0, 0 };
        memcpy(tail, data + aligned, len - aligned);
        wgpuQueueWriteBuffer(g->queue, b, offset + aligned, tail, 4);
    }
}

void bd_dawn_buf_release(uint64_t buf) {
    if (buf) wgpuBufferRelease(P(WGPUBuffer, buf));
}

uint32_t bd_dawn_buf_read_sync(uint64_t ctx, uint64_t buf, uint8_t *out, size_t out_len) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->instance || !buf || !out || out_len == 0) return 0u;
    WGPUBuffer b = P(WGPUBuffer, buf);
    uint64_t bsz = wgpuBufferGetSize(b);
    size_t map_len = (out_len + 3u) & ~(size_t)3u;
    if ((uint64_t)map_len > bsz) return 0u;
    uint32_t ok = 0u;
    WGPUBufferMapCallbackInfo cb = {
        .mode = WGPUCallbackMode_WaitAnyOnly,
        .callback = on_mapped,
        .userdata1 = &ok,
    };
    if (!wait_future(g->instance, wgpuBufferMapAsync(b, WGPUMapMode_Read, 0, map_len, cb)) || !ok) {
        return 0u;
    }
    const void *ptr = wgpuBufferGetConstMappedRange(b, 0, map_len);
    if (!ptr) {
        wgpuBufferUnmap(b);
        return 0u;
    }
    memcpy(out, ptr, out_len);
    wgpuBufferUnmap(b);
    return 1u;
}

// ---- Samplers & Textures ----------------------------------------------------

uint64_t bd_dawn_sampler_create(uint64_t ctx, uint32_t linear, uint32_t repeat) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device) return 0;
    WGPUSamplerDescriptor sd = WGPU_SAMPLER_DESCRIPTOR_INIT;
    WGPUFilterMode fm = linear ? WGPUFilterMode_Linear : WGPUFilterMode_Nearest;
    WGPUAddressMode am = repeat ? WGPUAddressMode_Repeat : WGPUAddressMode_ClampToEdge;
    sd.minFilter = fm;
    sd.magFilter = fm;
    sd.mipmapFilter = WGPUMipmapFilterMode_Nearest;
    sd.addressModeU = am;
    sd.addressModeV = am;
    sd.addressModeW = am;
    sd.maxAnisotropy = 1;
    return H(wgpuDeviceCreateSampler(g->device, &sd));
}

void bd_dawn_sampler_release(uint64_t samp) {
    if (samp) wgpuSamplerRelease(P(WGPUSampler, samp));
}

uint64_t bd_dawn_tex_create(uint64_t ctx, uint32_t w, uint32_t h, uint32_t fmt, uint32_t usage) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device || w == 0 || h == 0) return 0;
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.usage = (WGPUTextureUsage)usage;
    td.dimension = WGPUTextureDimension_2D;
    td.size = (WGPUExtent3D){ w, h, 1 };
    td.format = map_fmt(fmt);
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    return H(wgpuDeviceCreateTexture(g->device, &td));
}

uint64_t bd_dawn_tex_view_create(uint64_t tex) {
    return tex ? H(wgpuTextureCreateView(P(WGPUTexture, tex), NULL)) : 0;
}

void bd_dawn_tex_view_release(uint64_t view) {
    if (view) wgpuTextureViewRelease(P(WGPUTextureView, view));
}

void bd_dawn_tex_release(uint64_t tex) {
    if (tex) wgpuTextureRelease(P(WGPUTexture, tex));
}

void bd_dawn_tex_write(uint64_t ctx, uint64_t tex, uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                       uint32_t bytes_per_row, const uint8_t *data, size_t len) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->queue || !tex || !data || w == 0 || h == 0 || len == 0) return;
    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = P(WGPUTexture, tex);
    dst.origin = (WGPUOrigin3D){ x, y, 0 };
    dst.aspect = WGPUTextureAspect_All;
    WGPUTexelCopyBufferLayout lay = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    lay.bytesPerRow = bytes_per_row;
    lay.rowsPerImage = h;
    WGPUExtent3D ext = { w, h, 1 };
    wgpuQueueWriteTexture(g->queue, &dst, data, len, &lay, &ext);
}

void bd_dawn_tex_write_ptr(uint64_t ctx, uint64_t tex, uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                           uint32_t bytes_per_row, uint64_t data_ptr, uint64_t len) {
    if (!data_ptr) return;
    bd_dawn_tex_write(ctx, tex, x, y, w, h, bytes_per_row, P(const uint8_t *, data_ptr), (size_t)len);
}

// ---- Layouts & Bind Groups --------------------------------------------------

uint64_t bd_dawn_scene_bgl_create(uint64_t ctx, uint32_t frame_ubo_size) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device) return 0;
    WGPUShaderStage vfs = WGPUShaderStage_Vertex | WGPUShaderStage_Fragment;
    WGPUShaderStage fs = WGPUShaderStage_Fragment;
    WGPUBindGroupLayoutEntry e[4];
    memset(e, 0, sizeof(e));
    e[0].binding = 0; e[0].visibility = vfs;
    e[0].buffer.type = WGPUBufferBindingType_Uniform;
    e[0].buffer.hasDynamicOffset = 1;
    e[0].buffer.minBindingSize = frame_ubo_size;
    e[1].binding = 1; e[1].visibility = vfs;
    e[1].buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
    e[1].buffer.minBindingSize = 16;
    e[2].binding = 2; e[2].visibility = fs;
    e[2].buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
    e[2].buffer.minBindingSize = 16;
    e[3].binding = 3; e[3].visibility = fs;
    e[3].buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
    e[3].buffer.minBindingSize = 16;
    WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
    d.entryCount = 4;
    d.entries = e;
    return H(wgpuDeviceCreateBindGroupLayout(g->device, &d));
}

uint64_t bd_dawn_draw_bgl_create(uint64_t ctx, uint32_t ubo_size, uint32_t vert_vis,
                                 uint32_t tex_count, uint32_t tb0, uint32_t tb1, uint32_t tb2,
                                 int32_t samp_bind) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device) return 0;
    WGPUBindGroupLayoutEntry e[5];
    memset(e, 0, sizeof(e));
    size_t n = 0;
    if (ubo_size > 0) {
        e[n].binding = 0;
        e[n].visibility = vert_vis ? (WGPUShaderStage_Vertex | WGPUShaderStage_Fragment) : WGPUShaderStage_Fragment;
        e[n].buffer.type = WGPUBufferBindingType_Uniform;
        e[n].buffer.hasDynamicOffset = 1;
        e[n].buffer.minBindingSize = ubo_size;
        n++;
    }
    uint32_t tbs[3] = { tb0, tb1, tb2 };
    if (tex_count > 3) tex_count = 3;
    for (uint32_t i = 0; i < tex_count; i++) {
        e[n].binding = tbs[i];
        e[n].visibility = WGPUShaderStage_Fragment;
        e[n].texture.sampleType = WGPUTextureSampleType_Float;
        e[n].texture.viewDimension = WGPUTextureViewDimension_2D;
        n++;
    }
    if (samp_bind >= 0) {
        e[n].binding = (uint32_t)samp_bind;
        e[n].visibility = WGPUShaderStage_Fragment;
        e[n].sampler.type = WGPUSamplerBindingType_Filtering;
        n++;
    }
    WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
    d.entryCount = n;
    d.entries = e;
    return H(wgpuDeviceCreateBindGroupLayout(g->device, &d));
}

void bd_dawn_bgl_release(uint64_t bgl) {
    if (bgl) wgpuBindGroupLayoutRelease(P(WGPUBindGroupLayout, bgl));
}

uint64_t bd_dawn_pl_create(uint64_t ctx, uint64_t bgl0, uint64_t bgl1) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device || !bgl0) return 0;
    WGPUBindGroupLayout arr[2] = { P(WGPUBindGroupLayout, bgl0), P(WGPUBindGroupLayout, bgl1) };
    WGPUPipelineLayoutDescriptor d = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
    d.bindGroupLayoutCount = bgl1 ? 2 : 1;
    d.bindGroupLayouts = arr;
    return H(wgpuDeviceCreatePipelineLayout(g->device, &d));
}

void bd_dawn_pl_release(uint64_t pl) {
    if (pl) wgpuPipelineLayoutRelease(P(WGPUPipelineLayout, pl));
}

uint64_t bd_dawn_scene_bg_create(uint64_t ctx, uint64_t bgl, uint64_t ubo_buf, uint32_t ubo_size,
                                 uint64_t b0, uint64_t b1, uint64_t b2) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device || !bgl) return 0;
    WGPUBindGroupEntry e[4];
    memset(e, 0, sizeof(e));
    e[0].binding = 0; e[0].buffer = P(WGPUBuffer, ubo_buf); e[0].offset = 0; e[0].size = ubo_size;
    e[1].binding = 1; e[1].buffer = P(WGPUBuffer, b0); e[1].offset = 0; e[1].size = WGPU_WHOLE_SIZE;
    e[2].binding = 2; e[2].buffer = P(WGPUBuffer, b1); e[2].offset = 0; e[2].size = WGPU_WHOLE_SIZE;
    e[3].binding = 3; e[3].buffer = P(WGPUBuffer, b2); e[3].offset = 0; e[3].size = WGPU_WHOLE_SIZE;
    WGPUBindGroupDescriptor d = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    d.layout = P(WGPUBindGroupLayout, bgl);
    d.entryCount = 4;
    d.entries = e;
    return H(wgpuDeviceCreateBindGroup(g->device, &d));
}

uint64_t bd_dawn_draw_bg_create(uint64_t ctx, uint64_t bgl, uint64_t ubo_buf, uint32_t ubo_size,
                                uint32_t tex_count,
                                uint32_t tb0, uint64_t v0,
                                uint32_t tb1, uint64_t v1,
                                uint32_t tb2, uint64_t v2,
                                int32_t samp_bind, uint64_t samp) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device || !bgl) return 0;
    WGPUBindGroupEntry e[5];
    memset(e, 0, sizeof(e));
    size_t n = 0;
    if (ubo_size > 0 && ubo_buf) {
        e[n].binding = 0;
        e[n].buffer = P(WGPUBuffer, ubo_buf);
        e[n].offset = 0;
        e[n].size = ubo_size;
        n++;
    }
    uint32_t tbs[3] = { tb0, tb1, tb2 };
    uint64_t vs[3] = { v0, v1, v2 };
    if (tex_count > 3) tex_count = 3;
    for (uint32_t i = 0; i < tex_count; i++) {
        e[n].binding = tbs[i];
        e[n].textureView = P(WGPUTextureView, vs[i]);
        n++;
    }
    if (samp_bind >= 0 && samp) {
        e[n].binding = (uint32_t)samp_bind;
        e[n].sampler = P(WGPUSampler, samp);
        n++;
    }
    WGPUBindGroupDescriptor d = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    d.layout = P(WGPUBindGroupLayout, bgl);
    d.entryCount = n;
    d.entries = e;
    return H(wgpuDeviceCreateBindGroup(g->device, &d));
}

void bd_dawn_bg_release(uint64_t bg) {
    if (bg) wgpuBindGroupRelease(P(WGPUBindGroup, bg));
}

// ---- Shaders & Pipelines ----------------------------------------------------

typedef struct ErrBuf {
    int    has_err;
    char   buf[2048];
    size_t len;
} ErrBuf;

static void on_pop_scope(WGPUPopErrorScopeStatus st, WGPUErrorType type, WGPUStringView msg,
                         void *u1, void *u2) {
    (void)u2;
    ErrBuf *eb = (ErrBuf *)u1;
    if (st != WGPUPopErrorScopeStatus_Success || type != WGPUErrorType_NoError) {
        eb->has_err = 1;
        if (eb->len == 0 && msg.data && msg.length > 0) {
            size_t n = msg.length < sizeof(eb->buf) - 1 ? msg.length : sizeof(eb->buf) - 1;
            memcpy(eb->buf, msg.data, n);
            eb->buf[n] = '\0';
            eb->len = n;
        }
    }
}

static void on_comp_info(WGPUCompilationInfoRequestStatus st, const WGPUCompilationInfo *info,
                         void *u1, void *u2) {
    (void)u2;
    ErrBuf *eb = (ErrBuf *)u1;
    if (st != WGPUCompilationInfoRequestStatus_Success || !info) return;
    int shown = 0;
    for (size_t i = 0; i < info->messageCount && shown < 4; i++) {
        const WGPUCompilationMessage *m = &info->messages[i];
        if (m->type != WGPUCompilationMessageType_Error) continue;
        eb->has_err = 1;
        size_t rem = sizeof(eb->buf) - 1 - eb->len;
        if (rem < 16) break;
        int w = snprintf(eb->buf + eb->len, rem + 1, "%s%llu:%llu: %.*s",
                         shown > 0 ? " | " : "",
                         (unsigned long long)m->lineNum,
                         (unsigned long long)m->linePos,
                         (int)m->message.length,
                         m->message.data ? m->message.data : "");
        if (w > 0) {
            size_t add = (size_t)w < rem ? (size_t)w : rem;
            eb->len += add;
        }
        shown++;
    }
}

static void copy_err(const ErrBuf *primary, const ErrBuf *fallback,
                     uint8_t *out, size_t cap, uint32_t *len_out) {
    const ErrBuf *src = (primary && primary->len > 0) ? primary : fallback;
    if (!src || src->len == 0) {
        if (len_out) *len_out = 0;
        return;
    }
    size_t n = (out && cap > 0) ? (src->len < cap ? src->len : cap) : 0;
    if (n > 0) memcpy(out, src->buf, n);
    if (len_out) *len_out = (uint32_t)n;
}

uint64_t bd_dawn_shader_create(uint64_t ctx, const uint8_t *wgsl, size_t len, uint32_t validate,
                               uint8_t *err_out, size_t err_cap, uint32_t *err_len_out) {
    if (err_len_out) *err_len_out = 0;
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device || !wgsl || len == 0) return 0;
    if (validate) wgpuDevicePushErrorScope(g->device, WGPUErrorFilter_Validation);
    WGPUShaderSourceWGSL src = WGPU_SHADER_SOURCE_WGSL_INIT;
    src.code = (WGPUStringView){ .data = (const char *)wgsl, .length = len };
    WGPUShaderModuleDescriptor md = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    md.nextInChain = &src.chain;
    WGPUShaderModule mod = wgpuDeviceCreateShaderModule(g->device, &md);
    if (!validate) return H(mod);

    ErrBuf scope_err = { 0 };
    ErrBuf info_err = { 0 };
    WGPUPopErrorScopeCallbackInfo pcb = {
        .mode = WGPUCallbackMode_WaitAnyOnly,
        .callback = on_pop_scope,
        .userdata1 = &scope_err,
    };
    WGPUFuture pf = wgpuDevicePopErrorScope(g->device, pcb);
    wait_future(g->instance, pf);
    if (mod) {
        WGPUCompilationInfoCallbackInfo icb = {
            .mode = WGPUCallbackMode_WaitAnyOnly,
            .callback = on_comp_info,
            .userdata1 = &info_err,
        };
        WGPUFuture inf = wgpuShaderModuleGetCompilationInfo(mod, icb);
        wait_future(g->instance, inf);
    }
    if (!mod || scope_err.has_err || info_err.has_err) {
        copy_err(&info_err, &scope_err, err_out, err_cap, err_len_out);
        if (mod) wgpuShaderModuleRelease(mod);
        return 0;
    }
    return H(mod);
}

void bd_dawn_shader_release(uint64_t mod) {
    if (mod) wgpuShaderModuleRelease(P(WGPUShaderModule, mod));
}

uint64_t bd_dawn_pipeline_create(uint64_t ctx, uint64_t pl, uint64_t mod,
                                 uint32_t has_tris_vb, uint32_t premul_blend, uint32_t fmt,
                                 uint32_t validate, uint8_t *err_out, size_t err_cap, uint32_t *err_len_out) {
    if (err_len_out) *err_len_out = 0;
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device || !pl || !mod) return 0;

    WGPUVertexAttribute attrs[4] = {
        { .format = WGPUVertexFormat_Float32x2, .offset = 0,  .shaderLocation = 0 },
        { .format = WGPUVertexFormat_Float32x2, .offset = 8,  .shaderLocation = 1 },
        { .format = WGPUVertexFormat_Uint32,    .offset = 16, .shaderLocation = 2 },
        { .format = WGPUVertexFormat_Float32,   .offset = 20, .shaderLocation = 3 },
    };
    WGPUVertexBufferLayout vbl = {
        .stepMode = WGPUVertexStepMode_Vertex,
        .arrayStride = 24,
        .attributeCount = 4,
        .attributes = attrs,
    };
    WGPUBlendComponent premul = {
        .operation = WGPUBlendOperation_Add,
        .srcFactor = WGPUBlendFactor_One,
        .dstFactor = WGPUBlendFactor_OneMinusSrcAlpha,
    };
    WGPUBlendState blend = { .color = premul, .alpha = premul };
    WGPUColorTargetState target = WGPU_COLOR_TARGET_STATE_INIT;
    target.format = map_fmt(fmt);
    target.blend = premul_blend ? &blend : NULL;
    target.writeMask = WGPUColorWriteMask_All;

    WGPUFragmentState fs = WGPU_FRAGMENT_STATE_INIT;
    fs.module = P(WGPUShaderModule, mod);
    fs.entryPoint = SV("fs_main");
    fs.targetCount = 1;
    fs.targets = &target;

    WGPURenderPipelineDescriptor pd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    pd.layout = P(WGPUPipelineLayout, pl);
    pd.vertex.module = P(WGPUShaderModule, mod);
    pd.vertex.entryPoint = SV("vs_main");
    pd.vertex.bufferCount = has_tris_vb ? 1 : 0;
    pd.vertex.buffers = has_tris_vb ? &vbl : NULL;
    pd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
    pd.primitive.cullMode = WGPUCullMode_None;
    pd.multisample.count = 1;
    pd.multisample.mask = 0xFFFFFFFFu;
    pd.fragment = &fs;

    if (validate) wgpuDevicePushErrorScope(g->device, WGPUErrorFilter_Validation);
    WGPURenderPipeline pipe = wgpuDeviceCreateRenderPipeline(g->device, &pd);
    if (!validate) return H(pipe);

    ErrBuf scope_err = { 0 };
    WGPUPopErrorScopeCallbackInfo pcb = {
        .mode = WGPUCallbackMode_WaitAnyOnly,
        .callback = on_pop_scope,
        .userdata1 = &scope_err,
    };
    wait_future(g->instance, wgpuDevicePopErrorScope(g->device, pcb));
    if (!pipe || scope_err.has_err) {
        copy_err(&scope_err, NULL, err_out, err_cap, err_len_out);
        if (pipe) wgpuRenderPipelineRelease(pipe);
        return 0;
    }
    return H(pipe);
}

void bd_dawn_pipeline_release(uint64_t pipe) {
    if (pipe) wgpuRenderPipelineRelease(P(WGPURenderPipeline, pipe));
}

// ---- Command Encoder & Render Pass ------------------------------------------

uint64_t bd_dawn_enc_create(uint64_t ctx) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device) return 0;
    return H(wgpuDeviceCreateCommandEncoder(g->device, NULL));
}

void bd_dawn_enc_submit(uint64_t ctx, uint64_t enc) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!enc) return;
    WGPUCommandEncoder e = P(WGPUCommandEncoder, enc);
    if (g && g->queue) {
        WGPUCommandBuffer cb = wgpuCommandEncoderFinish(e, NULL);
        if (cb) {
            wgpuQueueSubmit(g->queue, 1, &cb);
            wgpuCommandBufferRelease(cb);
        }
    }
    wgpuCommandEncoderRelease(e);
}

void bd_dawn_enc_discard(uint64_t enc) {
    if (enc) wgpuCommandEncoderRelease(P(WGPUCommandEncoder, enc));
}

void bd_dawn_enc_copy_tex(uint64_t enc, uint64_t src, uint32_t sx, uint32_t sy,
                          uint64_t dst, uint32_t dx, uint32_t dy, uint32_t w, uint32_t h) {
    if (!enc || !src || !dst || w == 0 || h == 0) return;
    WGPUTexelCopyTextureInfo s = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    s.texture = P(WGPUTexture, src);
    s.origin = (WGPUOrigin3D){ sx, sy, 0 };
    s.aspect = WGPUTextureAspect_All;
    WGPUTexelCopyTextureInfo d = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    d.texture = P(WGPUTexture, dst);
    d.origin = (WGPUOrigin3D){ dx, dy, 0 };
    d.aspect = WGPUTextureAspect_All;
    WGPUExtent3D ext = { w, h, 1 };
    wgpuCommandEncoderCopyTextureToTexture(P(WGPUCommandEncoder, enc), &s, &d, &ext);
}

void bd_dawn_enc_copy_tex_to_buf(uint64_t enc, uint64_t src, uint32_t sx, uint32_t sy,
                                 uint64_t buf, uint32_t bpr, uint32_t rows, uint32_t w, uint32_t h) {
    if (!enc || !src || !buf || w == 0 || h == 0) return;
    WGPUTexelCopyTextureInfo s = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    s.texture = P(WGPUTexture, src);
    s.origin = (WGPUOrigin3D){ sx, sy, 0 };
    s.aspect = WGPUTextureAspect_All;
    WGPUTexelCopyBufferInfo d = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
    d.buffer = P(WGPUBuffer, buf);
    d.layout.bytesPerRow = bpr;
    d.layout.rowsPerImage = rows;
    WGPUExtent3D ext = { w, h, 1 };
    wgpuCommandEncoderCopyTextureToBuffer(P(WGPUCommandEncoder, enc), &s, &d, &ext);
}

uint64_t bd_dawn_pass_begin(uint64_t enc, uint64_t view, uint32_t do_clear,
                            float r, float g, float b, float a) {
    if (!enc || !view) return 0;
    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    ca.view = P(WGPUTextureView, view);
    ca.loadOp = do_clear ? WGPULoadOp_Clear : WGPULoadOp_Load;
    ca.storeOp = WGPUStoreOp_Store;
    ca.clearValue = (WGPUColor){ (double)r, (double)g, (double)b, (double)a };
    WGPURenderPassDescriptor rd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    rd.colorAttachmentCount = 1;
    rd.colorAttachments = &ca;
    return H(wgpuCommandEncoderBeginRenderPass(P(WGPUCommandEncoder, enc), &rd));
}

void bd_dawn_pass_end(uint64_t pass) {
    if (!pass) return;
    WGPURenderPassEncoder p = P(WGPURenderPassEncoder, pass);
    wgpuRenderPassEncoderEnd(p);
    wgpuRenderPassEncoderRelease(p);
}

void bd_dawn_pass_viewport(uint64_t pass, uint32_t x, uint32_t y, uint32_t w, uint32_t h) {
    if (pass) wgpuRenderPassEncoderSetViewport(P(WGPURenderPassEncoder, pass),
                                               (float)x, (float)y, (float)w, (float)h, 0.0f, 1.0f);
}

void bd_dawn_pass_scissor(uint64_t pass, uint32_t x, uint32_t y, uint32_t w, uint32_t h) {
    if (pass) wgpuRenderPassEncoderSetScissorRect(P(WGPURenderPassEncoder, pass), x, y, w, h);
}

void bd_dawn_pass_set_pipeline(uint64_t pass, uint64_t pipe) {
    if (pass && pipe) wgpuRenderPassEncoderSetPipeline(P(WGPURenderPassEncoder, pass), P(WGPURenderPipeline, pipe));
}

void bd_dawn_pass_set_vb(uint64_t pass, uint32_t slot, uint64_t buf) {
    if (pass && buf) wgpuRenderPassEncoderSetVertexBuffer(P(WGPURenderPassEncoder, pass), slot,
                                                          P(WGPUBuffer, buf), 0, WGPU_WHOLE_SIZE);
}

void bd_dawn_pass_set_ib_u32(uint64_t pass, uint64_t buf) {
    if (pass && buf) wgpuRenderPassEncoderSetIndexBuffer(P(WGPURenderPassEncoder, pass),
                                                         P(WGPUBuffer, buf), WGPUIndexFormat_Uint32,
                                                         0, WGPU_WHOLE_SIZE);
}

void bd_dawn_pass_set_bg_dyn(uint64_t pass, uint32_t group, uint64_t bg, uint32_t dyn_off) {
    if (pass && bg) wgpuRenderPassEncoderSetBindGroup(P(WGPURenderPassEncoder, pass), group,
                                                      P(WGPUBindGroup, bg), 1, &dyn_off);
}

void bd_dawn_pass_set_bg(uint64_t pass, uint32_t group, uint64_t bg) {
    if (pass && bg) wgpuRenderPassEncoderSetBindGroup(P(WGPURenderPassEncoder, pass), group,
                                                      P(WGPUBindGroup, bg), 0, NULL);
}

void bd_dawn_pass_draw(uint64_t pass, uint32_t vc, uint32_t ic, uint32_t fv, uint32_t fi) {
    if (pass) wgpuRenderPassEncoderDraw(P(WGPURenderPassEncoder, pass), vc, ic, fv, fi);
}

void bd_dawn_pass_draw_indexed(uint64_t pass, uint32_t ic, uint32_t inst, uint32_t fi,
                               int32_t bv, uint32_t f_inst) {
    if (pass) wgpuRenderPassEncoderDrawIndexed(P(WGPURenderPassEncoder, pass), ic, inst, fi, bv, f_inst);
}

// ---- Zero-Copy Present Surface Ring + Readback Fallback ---------------------

#if defined(__APPLE__)
static int init_iosurface_slot(BdDawn *g, PresentSlot *s, uint32_t w, uint32_t h) {
    CFMutableDictionaryRef props = CFDictionaryCreateMutable(
        NULL, 4, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    if (!props) return 0;
    CFStringRef keys[4] = {
        kIOSurfaceWidth, kIOSurfaceHeight, kIOSurfaceBytesPerElement, kIOSurfacePixelFormat
    };
    int32_t vals[4] = { (int32_t)w, (int32_t)h, 4, (int32_t)kCVPixelFormatType_32RGBA };
    for (int i = 0; i < 4; i++) {
        CFNumberRef num = CFNumberCreate(NULL, kCFNumberSInt32Type, &vals[i]);
        if (!num) { CFRelease(props); return 0; }
        CFDictionarySetValue(props, keys[i], num);
        CFRelease(num);
    }
    s->iosurface = IOSurfaceCreate(props);
    CFRelease(props);
    if (!s->iosurface) return 0;

    WGPUSharedTextureMemoryIOSurfaceDescriptor io = WGPU_SHARED_TEXTURE_MEMORY_IO_SURFACE_DESCRIPTOR_INIT;
    io.ioSurface = s->iosurface;
    WGPUSharedTextureMemoryDescriptor desc = WGPU_SHARED_TEXTURE_MEMORY_DESCRIPTOR_INIT;
    desc.nextInChain = &io.chain;
    s->shared = wgpuDeviceImportSharedTextureMemory(g->device, &desc);
    if (!s->shared) { free_present_slot(s); return 0; }

    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc | WGPUTextureUsage_CopyDst;
    td.dimension = WGPUTextureDimension_2D;
    td.size = (WGPUExtent3D){ w, h, 1 };
    td.format = WGPUTextureFormat_RGBA8Unorm;
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    s->tex = wgpuSharedTextureMemoryCreateTexture(s->shared, &td);
    if (!s->tex) { free_present_slot(s); return 0; }
    s->view = wgpuTextureCreateView(s->tex, NULL);
    if (!s->view) { free_present_slot(s); return 0; }
    s->initialized = 0;
    return 1;
}
#elif defined(_WIN32)
static int init_dxgi_slot(BdDawn *g, PresentSlot *s, uint32_t w, uint32_t h) {
    ID3D12Device *ui_dev = P(ID3D12Device *, blood_win_d3d12_device(g->ui_host));
    if (!ui_dev) return 0;
    // Dawn imports a typed UNORM texture. The UI samples it through an sRGB
    // SRV, which requires fully typed format casting on this D3D12 device.
    D3D12_FEATURE_DATA_D3D12_OPTIONS3 options = {0};
    if (FAILED(ID3D12Device_CheckFeatureSupport(ui_dev, D3D12_FEATURE_D3D12_OPTIONS3,
                                               &options, sizeof(options))) ||
        !options.CastingFullyTypedFormatSupported) return 0;
    D3D12_HEAP_PROPERTIES hp;
    memset(&hp, 0, sizeof(hp));
    hp.Type = D3D12_HEAP_TYPE_DEFAULT;
    D3D12_RESOURCE_DESC rd;
    memset(&rd, 0, sizeof(rd));
    rd.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    rd.Width = w;
    rd.Height = h;
    rd.DepthOrArraySize = 1;
    rd.MipLevels = 1;
    rd.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    rd.SampleDesc.Count = 1;
    rd.Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET | D3D12_RESOURCE_FLAG_ALLOW_SIMULTANEOUS_ACCESS;
    HRESULT hr = ID3D12Device_CreateCommittedResource(
        ui_dev, &hp, D3D12_HEAP_FLAG_SHARED, &rd,
        D3D12_RESOURCE_STATE_COMMON, NULL, &IID_ID3D12Resource, (void **)&s->d3d_res);
    if (FAILED(hr) || !s->d3d_res) return 0;
    hr = ID3D12Device_CreateSharedHandle(
        ui_dev, (ID3D12DeviceChild *)s->d3d_res, NULL, GENERIC_ALL, NULL, &s->shared_handle);
    if (FAILED(hr) || !s->shared_handle) { free_present_slot(s); return 0; }

    WGPUSharedTextureMemoryDXGISharedHandleDescriptor dx =
        WGPU_SHARED_TEXTURE_MEMORY_DXGI_SHARED_HANDLE_DESCRIPTOR_INIT;
    dx.handle = s->shared_handle;
    dx.useKeyedMutex = 0;
    WGPUSharedTextureMemoryDescriptor desc = WGPU_SHARED_TEXTURE_MEMORY_DESCRIPTOR_INIT;
    desc.nextInChain = &dx.chain;
    s->shared = wgpuDeviceImportSharedTextureMemory(g->device, &desc);
    if (!s->shared) { free_present_slot(s); return 0; }
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc | WGPUTextureUsage_CopyDst;
    td.dimension = WGPUTextureDimension_2D;
    td.size = (WGPUExtent3D){ w, h, 1 };
    td.format = WGPUTextureFormat_RGBA8Unorm;
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    s->tex = wgpuSharedTextureMemoryCreateTexture(s->shared, &td);
    if (!s->tex) { free_present_slot(s); return 0; }
    s->view = wgpuTextureCreateView(s->tex, NULL);
    if (!s->view) { free_present_slot(s); return 0; }
    s->initialized = 0;
    return 1;
}
#endif

static int init_plain_slot(BdDawn *g, PresentSlot *s, uint32_t w, uint32_t h, int with_srgb_view) {
    WGPUTextureFormat vf[1] = { WGPUTextureFormat_RGBA8UnormSrgb };
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc |
               WGPUTextureUsage_CopyDst | (with_srgb_view ? WGPUTextureUsage_TextureBinding : 0);
    td.dimension = WGPUTextureDimension_2D;
    td.size = (WGPUExtent3D){ w, h, 1 };
    td.format = WGPUTextureFormat_RGBA8Unorm;
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    if (with_srgb_view) {
        td.viewFormatCount = 1;
        td.viewFormats = vf;
    }
    s->tex = wgpuDeviceCreateTexture(g->device, &td);
    if (!s->tex) return 0;
    s->view = wgpuTextureCreateView(s->tex, NULL);
    if (!s->view) { free_present_slot(s); return 0; }
    if (with_srgb_view) {
        WGPUTextureViewDescriptor vd = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
        vd.format = WGPUTextureFormat_RGBA8UnormSrgb;
        vd.dimension = WGPUTextureViewDimension_2D;
        vd.mipLevelCount = 1;
        vd.arrayLayerCount = 1;
        s->srgb_view = wgpuTextureCreateView(s->tex, &vd);
        if (!s->srgb_view) { free_present_slot(s); return 0; }
    }
    s->initialized = 0;
    return 1;
}

uint32_t bd_dawn_present_configure(uint64_t ctx, uint32_t w, uint32_t h) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device || w == 0 || h == 0) return 0u;
    if (w > g->max_tex_dim) w = g->max_tex_dim;
    if (h > g->max_tex_dim) h = g->max_tex_dim;
    if (g->pres_w == w && g->pres_h == h && g->ring[0].tex) return 1u;
    free_present_ring(g);
    g->pres_w = w;
    g->pres_h = h;
    g->pres_cursor = 0;
    return 1u;
}

uint64_t bd_dawn_present_begin(uint64_t ctx) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device || g->pres_w == 0 || g->pres_h == 0) return 0;
    uint32_t idx = g->pres_cursor % BD_PRESENT_RING;
    if (g->present_mode == BD_DAWN_PRESENT_READBACK) {
        idx = 0;
        if (g->ring[0].shared) free_present_slot(&g->ring[0]);
    }
#if defined(__APPLE__)
    else if (g->present_mode == BD_DAWN_PRESENT_IOSURFACE) {
        // Prefer a ring slot not currently retained by pkg/ui's Metal command buffers.
        int found = -1;
        for (uint32_t k = 0; k < BD_PRESENT_RING; k++) {
            uint32_t c = (g->pres_cursor + k) % BD_PRESENT_RING;
            if (!g->ring[c].iosurface || !IOSurfaceIsInUse(g->ring[c].iosurface)) {
                found = (int)c;
                break;
            }
        }
        if (found >= 0) {
            idx = (uint32_t)found;
        } else {
            // All 3 surfaces are still in flight; replace the oldest slot (Metal retains the old one).
            free_present_slot(&g->ring[idx]);
        }
    }
#endif
    PresentSlot *s = &g->ring[idx];
    if (!s->tex) {
        int ok = 0;
#if defined(__APPLE__)
        if (g->present_mode == BD_DAWN_PRESENT_IOSURFACE) {
            ok = init_iosurface_slot(g, s, g->pres_w, g->pres_h);
            if (!ok) {
                fprintf(stderr, "bleed-dawn: IOSurface import failed; falling back to readback\n");
                g->present_mode = BD_DAWN_PRESENT_READBACK;
                idx = 0; s = &g->ring[0];
                free_present_slot(s);
            }
        }
#elif defined(_WIN32)
        if (g->present_mode == BD_DAWN_PRESENT_DXGI) {
            ok = init_dxgi_slot(g, s, g->pres_w, g->pres_h);
            if (!ok) {
                fprintf(stderr, "bleed-dawn: DXGI shared handle failed; falling back to readback\n");
                g->present_mode = BD_DAWN_PRESENT_READBACK;
                idx = 0; s = &g->ring[0];
                free_present_slot(s);
            }
        }
#endif
        if (!ok) {
            int srgb = (g->present_mode == BD_DAWN_PRESENT_WGPU_VIEW);
            ok = init_plain_slot(g, s, g->pres_w, g->pres_h, srgb);
            if (!ok) return 0;
        }
    }

    if (s->shared) {
        WGPUSharedTextureMemoryBeginAccessDescriptor ba = WGPU_SHARED_TEXTURE_MEMORY_BEGIN_ACCESS_DESCRIPTOR_INIT;
        ba.concurrentRead = 0;
        ba.initialized = 0; // Present pass always clears/overwrites the entire surface.
        if (wgpuSharedTextureMemoryBeginAccess(s->shared, s->tex, &ba) != WGPUStatus_Success) {
            fprintf(stderr, "bleed-dawn: SharedTextureMemory BeginAccess failed\n");
            free_present_slot(s);
            if (idx != 0) free_present_slot(&g->ring[0]);
            g->present_mode = BD_DAWN_PRESENT_READBACK;
            if (!init_plain_slot(g, &g->ring[0], g->pres_w, g->pres_h, 0)) return 0;
            g->pres_active = 0;
            return H(g->ring[0].view);
        }
    }

    g->pres_active = (int)idx;
    g->pres_cursor = (idx + 1u) % BD_PRESENT_RING;
    return H(s->view);
}

uint32_t bd_dawn_present_end_and_bind(uint64_t ctx, uint64_t ui_host, uint32_t slot) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || g->pres_active < 0) return BD_DAWN_BIND_ERR;
    PresentSlot *s = &g->ring[g->pres_active];

    if (s->shared) {
        WGPUSharedTextureMemoryEndAccessState end = WGPU_SHARED_TEXTURE_MEMORY_END_ACCESS_STATE_INIT;
        WGPUStatus st = wgpuSharedTextureMemoryEndAccess(s->shared, s->tex, &end);
        int ok = (st == WGPUStatus_Success && end.initialized);
#if defined(_WIN32)
        uint64_t fence_handle = 0;
        uint64_t fence_val = 0;
        if (ok && end.fenceCount == 1 && end.fences && end.signaledValues) {
            WGPUSharedFenceDXGISharedHandleExportInfo dx_fi =
                WGPU_SHARED_FENCE_DXGI_SHARED_HANDLE_EXPORT_INFO_INIT;
            WGPUSharedFenceExportInfo fi = WGPU_SHARED_FENCE_EXPORT_INFO_INIT;
            fi.nextInChain = &dx_fi.chain;
            wgpuSharedFenceExportInfo(end.fences[0], &fi);
            if (dx_fi.handle) {
                fence_handle = H(dx_fi.handle);
                fence_val = end.signaledValues[0];
            }
        }
        uint32_t bound = 0;
        if (ok && ui_host && s->shared_handle && (fence_handle || bd_dawn_wait_idle(ctx))) {
            bound = (uint32_t)blood_win_set_external_d3d12_handle_synced(
                ui_host, slot, H(s->shared_handle), g->pres_w, g->pres_h,
                BD_UI_EXT_PREMULTIPLIED, fence_handle, fence_val);
        }
        wgpuSharedTextureMemoryEndAccessStateFreeMembers(end);
        s->initialized = ok;
        if (bound) {
            g->pres_active = -1;
            return BD_DAWN_BIND_ZEROCOPY;
        }
        // Keep this slot for the current frame's readback. Next frame starts
        // with a plain texture even if another shared slot was already live.
        g->present_mode = BD_DAWN_PRESENT_READBACK;
        if (!ok) {
            g->pres_active = -1;
            return BD_DAWN_BIND_ERR;
        }
        return BD_DAWN_BIND_READBACK;
#elif defined(__APPLE__)
        wgpuSharedTextureMemoryEndAccessStateFreeMembers(end);
        s->initialized = ok;
        if (!ok || !ui_host || !s->iosurface) {
            g->pres_active = -1;
            return BD_DAWN_BIND_ERR;
        }
        // pkg/ui's macOS host does not consume an MTLSharedEvent, so finish Dawn's
        // queue before handing the IOSurface to pkg/ui's Metal queue.
        if (!bd_dawn_wait_idle(ctx)) {
            g->pres_active = -1;
            return BD_DAWN_BIND_ERR;
        }
        uint64_t bound = blood_mac_set_external_texture(
            ui_host, slot, BD_UI_EXT_SOURCE_SURFACE, H(s->iosurface), BD_UI_EXT_PREMULTIPLIED);
        if (bound == 1u) {
            g->pres_active = -1;
            return BD_DAWN_BIND_ZEROCOPY;
        }
        return BD_DAWN_BIND_READBACK;
#else
        wgpuSharedTextureMemoryEndAccessStateFreeMembers(end);
        (void)ok;
#endif
    }

#if defined(__linux__)
    if (g->present_mode == BD_DAWN_PRESENT_WGPU_VIEW && s->srgb_view && ui_host) {
        uint64_t bound = blood_linux_set_external_wgpu_texture(
            ui_host, slot, H(s->srgb_view), g->pres_w, g->pres_h, BD_UI_EXT_PREMULTIPLIED);
        if (bound == 1u) {
            s->initialized = 1;
            g->pres_active = -1;
            return BD_DAWN_BIND_ZEROCOPY;
        }
    }
#endif
    return BD_DAWN_BIND_READBACK;
}

uint32_t bd_dawn_present_readback(uint64_t ctx, uint8_t *out_rgba, size_t out_len) {
    BdDawn *g = P(BdDawn *, ctx);
    if (!g || !g->device || !out_rgba || g->pres_w == 0 || g->pres_h == 0) return 0u;
    if (g->pres_active < 0) return 0u;
    PresentSlot *s = &g->ring[g->pres_active];
    g->pres_active = -1;
    if (!s->tex) return 0u;
    uint32_t w = g->pres_w, h = g->pres_h;
    if ((uint64_t)w * (uint64_t)h * 4u > (uint64_t)out_len) return 0u;
    uint32_t bpr = (w * 4u + 255u) & ~255u;
    uint64_t need = (uint64_t)bpr * (uint64_t)h;
    if (!g->readback_buf || g->readback_cap < need) {
        if (g->readback_buf) wgpuBufferRelease(g->readback_buf);
        WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
        bd.size = need;
        bd.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
        g->readback_buf = wgpuDeviceCreateBuffer(g->device, &bd);
        if (!g->readback_buf) return 0u;
        g->readback_cap = need;
        g->readback_bpr = bpr;
    }
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(g->device, NULL);
    if (!enc) return 0u;
    // A failed UI bind follows EndAccess. Obtain a new read lease before
    // copying the initialized shared image, then release it after submission.
    if (s->shared) {
        WGPUSharedTextureMemoryBeginAccessDescriptor ba = WGPU_SHARED_TEXTURE_MEMORY_BEGIN_ACCESS_DESCRIPTOR_INIT;
        ba.initialized = 1;
        if (!s->initialized || !bd_dawn_wait_idle(ctx) ||
            wgpuSharedTextureMemoryBeginAccess(s->shared, s->tex, &ba) != WGPUStatus_Success) {
            wgpuCommandEncoderRelease(enc);
            return 0u;
        }
    }
    bd_dawn_enc_copy_tex_to_buf(H(enc), H(s->tex), 0, 0, H(g->readback_buf), bpr, h, w, h);
    bd_dawn_enc_submit(ctx, H(enc));
    if (s->shared) {
        WGPUSharedTextureMemoryEndAccessState end = WGPU_SHARED_TEXTURE_MEMORY_END_ACCESS_STATE_INIT;
        WGPUStatus status = wgpuSharedTextureMemoryEndAccess(s->shared, s->tex, &end);
        wgpuSharedTextureMemoryEndAccessStateFreeMembers(end);
        if (status != WGPUStatus_Success) return 0u;
    }

    uint32_t ok = 0u;
    WGPUBufferMapCallbackInfo cb = {
        .mode = WGPUCallbackMode_WaitAnyOnly,
        .callback = on_mapped,
        .userdata1 = &ok,
    };
    if (!wait_future(g->instance, wgpuBufferMapAsync(g->readback_buf, WGPUMapMode_Read, 0, (size_t)need, cb)) || !ok) {
        return 0u;
    }
    const uint8_t *src = (const uint8_t *)wgpuBufferGetConstMappedRange(g->readback_buf, 0, (size_t)need);
    if (!src) {
        wgpuBufferUnmap(g->readback_buf);
        return 0u;
    }
    // Convert premultiplied RGBA8 to straight RGBA8 for Window.upload_external.
    for (uint32_t y = 0; y < h; y++) {
        const uint8_t *sr = src + (size_t)y * bpr;
        uint8_t *dr = out_rgba + (size_t)y * w * 4u;
        for (uint32_t x = 0; x < w; x++) {
            uint32_t a = sr[x * 4u + 3u];
            if (a == 255u) {
                dr[x * 4u + 0u] = sr[x * 4u + 0u];
                dr[x * 4u + 1u] = sr[x * 4u + 1u];
                dr[x * 4u + 2u] = sr[x * 4u + 2u];
                dr[x * 4u + 3u] = 255u;
            } else if (a == 0u) {
                dr[x * 4u + 0u] = dr[x * 4u + 1u] = dr[x * 4u + 2u] = dr[x * 4u + 3u] = 0u;
            } else {
                uint32_t r = (sr[x * 4u + 0u] * 255u + a / 2u) / a;
                uint32_t gr = (sr[x * 4u + 1u] * 255u + a / 2u) / a;
                uint32_t b = (sr[x * 4u + 2u] * 255u + a / 2u) / a;
                dr[x * 4u + 0u] = (uint8_t)(r > 255u ? 255u : r);
                dr[x * 4u + 1u] = (uint8_t)(gr > 255u ? 255u : gr);
                dr[x * 4u + 2u] = (uint8_t)(b > 255u ? 255u : b);
                dr[x * 4u + 3u] = (uint8_t)a;
            }
        }
    }
    wgpuBufferUnmap(g->readback_buf);
    return 1u;
}
