#ifndef BD_OS_ABI_H
#define BD_OS_ABI_H
#include <stdint.h>
#include <stddef.h>

// All buffers are borrowed for one call only. One native panel at a time.
// kind: open = 0, folder = 1, save = 2. next_path: -1 pending, 0 end.
uint32_t bd_os_dialog(uint32_t kind, uint32_t multiple, const uint8_t *name, size_t n, const uint8_t *accept, size_t a);
int32_t bd_os_next_path(uint8_t *out, size_t cap);
uint32_t bd_os_open_url(const uint8_t *url, size_t n);
uint32_t bd_os_clip_write(const uint8_t *text, size_t t, const uint8_t *html, size_t h,
                          const uint8_t *svg, size_t s, const uint8_t *png, size_t p);
// kind: plain text = 0, HTML = 1, SVG = 2, PNG = 3. Returns required byte count.
uint32_t bd_os_clip_read(uint32_t kind, uint8_t *out, size_t cap);
void bd_os_pump(void);
#ifdef _WIN32
uint32_t bd_os_replace(uint64_t root, uint64_t source, const uint8_t *leaf, size_t n);
#endif
#endif
