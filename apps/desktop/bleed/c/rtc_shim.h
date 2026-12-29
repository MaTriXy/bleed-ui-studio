#ifndef BD_RTC_SHIM_H
#define BD_RTC_SHIM_H
#include <stdint.h>
#include <stddef.h>

// Handles are local to this ABI. Zero means unavailable. The library owns
// the receive queues. No pointer into Blood survives an individual call.
uint32_t bd_rtc_create(uint32_t caller, const uint8_t *offer, size_t n);
uint32_t bd_rtc_answer(uint32_t handle, const uint8_t *sdp, size_t n);
int32_t bd_rtc_description(uint32_t handle, uint32_t force, uint8_t *dst, size_t cap);
int32_t bd_rtc_state(uint32_t handle); // -1 closed, 0 connecting, 1 ready
int32_t bd_rtc_read(uint32_t handle, uint32_t cursor, uint8_t *dst, size_t cap);
uint32_t bd_rtc_send(uint32_t handle, uint32_t cursor, const uint8_t *data, size_t n);
void bd_rtc_close(uint32_t handle);
#endif
