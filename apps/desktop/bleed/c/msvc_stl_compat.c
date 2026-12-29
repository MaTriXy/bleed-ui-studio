// Weak fallbacks for MSVC STL 14.50+ vectorized-algorithm helpers referenced by
// the prebuilt Dawn Windows archive (v20261208.191541) when linking against an
// older VS 2022 msvcprt.lib. On newer msvcprt.lib, /alternatename lets the real
// STL symbols win with no duplicate-symbol error.
#if defined(_WIN32) && (defined(_M_X64) || defined(__x86_64__))
#include <stddef.h>
#include <stdint.h>

size_t bd_compat_std_find_first_not_of_trivial_pos_1(
    const void *haystack, size_t haystack_len, const void *needle, size_t needle_len) {
    if (haystack_len == 0) return (size_t)-1;
    if (needle_len == 0) return 0;
    uint8_t present[256] = { 0 };
    const uint8_t *n = (const uint8_t *)needle;
    for (size_t i = 0; i < needle_len; i++) present[n[i]] = 1;
    const uint8_t *h = (const uint8_t *)haystack;
    for (size_t i = 0; i < haystack_len; i++) {
        if (!present[h[i]]) return i;
    }
    return (size_t)-1;
}

const void *bd_compat_std_min_element_1u(const void *first, const void *last) {
    const uint8_t *p = (const uint8_t *)first, *end = (const uint8_t *)last;
    if (p == end) return first;
    const uint8_t *best = p;
    for (++p; p != end; ++p) if (*p < *best) best = p;
    return best;
}

const void *bd_compat_std_min_element_4u(const void *first, const void *last) {
    const uint32_t *p = (const uint32_t *)first, *end = (const uint32_t *)last;
    if (p == end) return first;
    const uint32_t *best = p;
    for (++p; p != end; ++p) if (*p < *best) best = p;
    return best;
}

const void *bd_compat_std_min_element_8u(const void *first, const void *last) {
    const uint64_t *p = (const uint64_t *)first, *end = (const uint64_t *)last;
    if (p == end) return first;
    const uint64_t *best = p;
    for (++p; p != end; ++p) if (*p < *best) best = p;
    return best;
}

const void *bd_compat_std_max_element_4u(const void *first, const void *last) {
    const uint32_t *p = (const uint32_t *)first, *end = (const uint32_t *)last;
    if (p == end) return first;
    const uint32_t *best = p;
    for (++p; p != end; ++p) if (*p > *best) best = p;
    return best;
}

void *bd_compat_std_unique_4(void *first, void *last) {
    uint32_t *p = (uint32_t *)first, *end = (uint32_t *)last;
    if (p == end) return last;
    uint32_t *dst = p;
    for (++p; p != end; ++p) {
        if (*p != *dst) { ++dst; if (dst != p) *dst = *p; }
    }
    return dst + 1;
}

void *bd_compat_std_unique_8(void *first, void *last) {
    uint64_t *p = (uint64_t *)first, *end = (uint64_t *)last;
    if (p == end) return last;
    uint64_t *dst = p;
    for (++p; p != end; ++p) {
        if (*p != *dst) { ++dst; if (dst != p) *dst = *p; }
    }
    return dst + 1;
}

static void bd_reverse_bytes(uint8_t *lo, uint8_t *hi) {
    while (lo < hi) { --hi; uint8_t t = *lo; *lo = *hi; *hi = t; ++lo; }
}

void bd_compat_std_rotate(void *first, void *mid, void *last) {
    uint8_t *f = (uint8_t *)first, *m = (uint8_t *)mid, *l = (uint8_t *)last;
    if (f == m || m == l) return;
    bd_reverse_bytes(f, m);
    bd_reverse_bytes(m, l);
    bd_reverse_bytes(f, l);
}

#pragma comment(linker, "/alternatename:__std_find_first_not_of_trivial_pos_1=bd_compat_std_find_first_not_of_trivial_pos_1")
#pragma comment(linker, "/alternatename:__std_min_element_1u=bd_compat_std_min_element_1u")
#pragma comment(linker, "/alternatename:__std_min_element_4u=bd_compat_std_min_element_4u")
#pragma comment(linker, "/alternatename:__std_min_element_8u=bd_compat_std_min_element_8u")
#pragma comment(linker, "/alternatename:__std_max_element_4u=bd_compat_std_max_element_4u")
#pragma comment(linker, "/alternatename:__std_unique_4=bd_compat_std_unique_4")
#pragma comment(linker, "/alternatename:__std_unique_8=bd_compat_std_unique_8")
#pragma comment(linker, "/alternatename:__std_rotate=bd_compat_std_rotate")
#endif