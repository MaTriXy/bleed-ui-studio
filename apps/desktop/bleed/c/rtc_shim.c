// Optional libdatachannel 0.25 C ABI, loaded only from the application directory.
// Each handle has one Blood owner. Foreign callbacks only publish channel IDs
// and state under the lock; rtcReceiveMessage drains the native queues.
#if defined(__linux__)
#define _POSIX_C_SOURCE 200809L
#endif
#include "rtc_shim.h"
#include <stdbool.h>
#include <string.h>
#include <stdlib.h>
#include <limits.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
static SRWLOCK mutex = SRWLOCK_INIT;
static void lock(void) { AcquireSRWLockExclusive(&mutex); }
static void unlock(void) { ReleaseSRWLockExclusive(&mutex); }
static HMODULE library(void) {
    wchar_t path[32768];
    DWORD n = GetModuleFileNameW(NULL, path, 32768);
    if (!n || n > 32700) return NULL;
    wchar_t *tail = wcsrchr(path, L'\\');
    if (!tail) return NULL;
    DWORD flags = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32;
    wcscpy(tail + 1, L"datachannel.dll");
    HMODULE h = LoadLibraryExW(path, NULL, flags);
    if (h) return h;
    wcscpy(tail + 1, L"third_party\\datachannel.dll");
    return LoadLibraryExW(path, NULL, flags);
}
#define SYMBOL(lib, name) (void *)GetProcAddress(lib, #name)
#else
#include <dlfcn.h>
#include <pthread.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#define FILENAME "libdatachannel.dylib"
#else
#define FILENAME "libdatachannel.so"
#endif
static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static void lock(void) { pthread_mutex_lock(&mutex); }
static void unlock(void) { pthread_mutex_unlock(&mutex); }
static void *library(void) {
    char path[PATH_MAX + 64];
#ifdef __APPLE__
    char raw[PATH_MAX];
    uint32_t len = sizeof raw;
    if (_NSGetExecutablePath(raw, &len) || !realpath(raw, path)) return NULL;
#else
    ssize_t n = readlink("/proc/self/exe", path, PATH_MAX);
    if (n <= 0 || n == PATH_MAX) return NULL;
    path[n] = 0;
#endif
    char *tail = strrchr(path, '/');
    if (!tail) return NULL;
    strcpy(tail + 1, FILENAME);
    void *h = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (h) return h;
    strcpy(tail + 1, "third_party/" FILENAME);
    return dlopen(path, RTLD_NOW | RTLD_LOCAL);
}
#define SYMBOL(lib, name) dlsym(lib, #name)
#endif

typedef struct {
    const char **iceServers;
    int iceServersCount;
    const char *proxyServer, *bindAddress;
    int certificateType;
    const char *certificatePemFile, *keyPemFile, *keyPemPass;
    int iceTransportPolicy;
    bool enableIceTcp, enableIceUdpMux, disableAutoNegotiation, forceMediaTransport;
    uint16_t portRangeBegin, portRangeEnd;
    int mtu, maxMessageSize;
    bool disableFingerprintVerification;
} Config;

typedef struct {
    struct { bool unordered, unreliable; unsigned int maxPacketLifeTime, maxRetransmits; } reliability;
    const char *protocol;
    bool negotiated, manualStream;
    uint16_t stream;
} ChannelOptions;

typedef void (*Callback)(int, int, void *);
static int (*rtcCreatePeerConnection)(const Config *);
static int (*rtcDeletePeerConnection)(int);
static void (*rtcSetUserPointer)(int, void *);
static int (*rtcSetGatheringStateChangeCallback)(int, Callback);
static int (*rtcSetStateChangeCallback)(int, Callback);
static int (*rtcSetDataChannelCallback)(int, Callback);
static int (*rtcSetLocalDescription)(int, const char *);
static int (*rtcGetLocalDescription)(int, char *, int);
static int (*rtcSetRemoteDescription)(int, const char *, const char *);
static int (*rtcCreateDataChannelEx)(int, const char *, const ChannelOptions *);
static int (*rtcGetDataChannelLabel)(int, char *, int);
static int (*rtcDeleteDataChannel)(int);
static int (*rtcSendMessage)(int, const char *, int);
static int (*rtcReceiveMessage)(int, char *, int *);
static bool (*rtcIsOpen)(int);
static bool (*rtcIsClosed)(int);

static bool load(void) {
    static bool tried, ready;
    if (tried) return ready;
    tried = true;
    void *lib = library();
    if (!lib) return false;
#define LOAD(name) if (!(name = SYMBOL(lib, name))) return false
    LOAD(rtcCreatePeerConnection);
    LOAD(rtcDeletePeerConnection);
    LOAD(rtcSetUserPointer);
    LOAD(rtcSetGatheringStateChangeCallback);
    LOAD(rtcSetStateChangeCallback);
    LOAD(rtcSetDataChannelCallback);
    LOAD(rtcSetLocalDescription);
    LOAD(rtcGetLocalDescription);
    LOAD(rtcSetRemoteDescription);
    LOAD(rtcCreateDataChannelEx);
    LOAD(rtcGetDataChannelLabel);
    LOAD(rtcDeleteDataChannel);
    LOAD(rtcSendMessage);
    LOAD(rtcReceiveMessage);
    LOAD(rtcIsOpen);
    LOAD(rtcIsClosed);
#undef LOAD
    ready = true;
    return true;
}

// Permanent slots keep callback storage valid even during concurrent teardown.
// Peer IDs disambiguate callbacks from a previous tenant of the same slot.
typedef struct { int pc, dc[2]; bool used, gathered, failed; } Peer;
enum { MAX_PEERS = 64 };
static Peer peers[MAX_PEERS];

static void gathering(int pc, int state, void *ptr) {
    Peer *p = ptr;
    lock();
    if (p && p->used && p->pc == pc && state == 2) p->gathered = true;
    unlock();
}
static void state_changed(int pc, int state, void *ptr) {
    Peer *p = ptr;
    lock();
    if (p && p->used && p->pc == pc && state >= 4) p->failed = true;
    unlock();
}
static void incoming(int pc, int dc, void *ptr) {
    Peer *p = ptr;
    char label[32] = {0};
    bool keep = false;
    if (rtcGetDataChannelLabel(dc, label, sizeof label) > 0) {
        int k = !strcmp(label, "cursors") ? 1 : !strcmp(label, "bd-sync") ? 0 : -1;
        lock();
        if (k >= 0 && p && p->used && p->pc == pc && p->dc[k] < 0) {
            p->dc[k] = dc;
            keep = true;
        }
        unlock();
    }
    if (!keep) rtcDeleteDataChannel(dc);
}

static Peer snapshot(uint32_t h, bool remove) {
    Peer p = {.pc = -1, .dc = {-1, -1}};
    if (!h || h > MAX_PEERS) return p;
    lock();
    if (peers[h-1].used) {
        p = peers[h-1];
        if (remove) peers[h-1].used = false;
    }
    unlock();
    return p;
}

void bd_rtc_close(uint32_t h) {
    Peer p = snapshot(h, true);
    if (!p.used) return;
    for (int i = 0; i < 2; i++) if (p.dc[i] >= 0) rtcDeleteDataChannel(p.dc[i]);
    rtcDeletePeerConnection(p.pc);
}

static bool remote(int pc, const uint8_t *s, size_t n, const char *type) {
    if (!n || n > 262144 || !s || memchr(s, 0, n)) return false;
    char *str = malloc(n + 1);
    if (!str) return false;
    memcpy(str, s, n);
    str[n] = 0;
    int rc = rtcSetRemoteDescription(pc, str, type);
    free(str);
    return rc == 0;
}

uint32_t bd_rtc_create(uint32_t caller, const uint8_t *offer, size_t n) {
    lock();
    bool ready = load();
    unlock();
    if (!ready) return 0;
    Config cfg = {0};
    cfg.disableAutoNegotiation = true;
    cfg.maxMessageSize = 1048576;
    int pc = rtcCreatePeerConnection(&cfg);
    if (pc < 0) return 0;
    lock();
    uint32_t i = 0;
    while (i < MAX_PEERS && peers[i].used) ++i;
    if (i == MAX_PEERS) { unlock(); rtcDeletePeerConnection(pc); return 0; }
    Peer *p = &peers[i];
    *p = (Peer){.pc = pc, .dc = {-1, -1}, .used = true};
    unlock();
    rtcSetUserPointer(pc, p);
    if (rtcSetGatheringStateChangeCallback(pc, gathering) || rtcSetStateChangeCallback(pc, state_changed)) goto fail;
    if (caller) {
        ChannelOptions opt = {0};
        int sync = rtcCreateDataChannelEx(pc, "bd-sync", &opt);
        if (sync < 0) goto fail;
        opt.reliability.unordered = opt.reliability.unreliable = true;
        int cursor = rtcCreateDataChannelEx(pc, "cursors", &opt);
        lock();
        p->dc[0] = sync;
        p->dc[1] = cursor;
        unlock();
    } else if (rtcSetDataChannelCallback(pc, incoming) || !remote(pc, offer, n, "offer")) goto fail;
    if (rtcSetLocalDescription(pc, caller ? "offer" : "answer") == 0) return i + 1;
fail:
    bd_rtc_close(i + 1);
    return 0;
}

uint32_t bd_rtc_answer(uint32_t h, const uint8_t *sdp, size_t n) {
    Peer p = snapshot(h, false);
    return p.used && remote(p.pc, sdp, n, "answer");
}

int32_t bd_rtc_description(uint32_t h, uint32_t force, uint8_t *dst, size_t cap) {
    Peer p = snapshot(h, false);
    if (!p.used || p.failed || cap > INT_MAX) return -1;
    if (!p.gathered && !force) return 0;
    int n = rtcGetLocalDescription(p.pc, (char *)dst, (int)cap);
    return n > 1 && (size_t)n <= cap ? n - 1 : -1;
}

int32_t bd_rtc_state(uint32_t h) {
    Peer p = snapshot(h, false);
    if (!p.used || p.failed) return -1;
    if (p.dc[0] < 0) return 0;
    return rtcIsClosed(p.dc[0]) ? -1 : rtcIsOpen(p.dc[0]);
}

int32_t bd_rtc_read(uint32_t h, uint32_t cursor, uint8_t *dst, size_t cap) {
    Peer p = snapshot(h, false);
    int dc = p.dc[cursor != 0];
    if (dc < 0 || cap > INT_MAX) return 0;
    int n = (int)cap;
    int rc = rtcReceiveMessage(dc, (char *)dst, &n);
    if (rc == -3) return 0;
    return rc || n < 0 ? -1 : n;
}

uint32_t bd_rtc_send(uint32_t h, uint32_t cursor, const uint8_t *data, size_t n) {
    Peer p = snapshot(h, false);
    int dc = p.dc[0];
    if (cursor && p.dc[1] >= 0 && rtcIsOpen(p.dc[1])) dc = p.dc[1];
    return dc >= 0 && rtcIsOpen(dc) && n <= 1048576 && rtcSendMessage(dc, (const char *)data, (int)n) == 0;
}
