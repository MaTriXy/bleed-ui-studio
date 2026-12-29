// Creates a Dawn WGPUInstance on Windows with System32 registered in
// additionalRuntimeSearchPaths so Dawn loads d3dcompiler_47.dll and
// vulkan-1.dll cleanly without copying system DLLs next to Bleed.exe.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <dawn/native/DawnNative.h>
#include <webgpu/webgpu.h>

#include <string_view>

extern "C" WGPUInstance bd_dawn_create_instance_win(const WGPUInstanceDescriptor *desc) {
    char sys_dir[MAX_PATH + 2] = {};
    UINT n = GetSystemDirectoryA(sys_dir, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) {
        return wgpuCreateInstance(desc);
    }
    if (sys_dir[n - 1] != '\\') {
        sys_dir[n++] = '\\';
        sys_dir[n] = '\0';
    }
    std::string_view paths[1] = { std::string_view(sys_dir, n) };
    dawn::native::DawnInstanceDescriptor dawn_desc;
    dawn_desc.additionalRuntimeSearchPaths = paths;
    dawn_desc.nextInChain = desc ? reinterpret_cast<wgpu::ChainedStruct *>(
                                       const_cast<WGPUChainedStruct *>(desc->nextInChain))
                                 : nullptr;
    WGPUInstanceDescriptor copy = desc ? *desc : WGPUInstanceDescriptor{};
    copy.nextInChain = reinterpret_cast<WGPUChainedStruct *>(&dawn_desc);
    return wgpuCreateInstance(&copy);
}