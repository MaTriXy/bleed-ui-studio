#ifndef BLEED_EDITOR_API_H
#define BLEED_EDITOR_API_H

/* Link bleed_editor and include this header from target/native. Blood generates
 * the exact C declarations in bleed_editor.h. Keep each handle and its host
 * callbacks on one owner thread, including setup and teardown. Register a
 * foreign thread with blood_thread_enter() and finish with blood_thread_leave().
 * Do not call the editor recursively. The callback table is shared by handles on
 * that thread. Check blood_last_trap_code() immediately after each call:
 * native exports also return zero on a trap. Stop using a trapped handle.
 *
 * bd_host_set_callbacks -> bw_open(UTF-8 init JSON) -> bw_mount (or bw_resume).
 * bw_event dispatches a binding; bw_notify delivers host responses.
 * bd_init_gpu selects the backend; bd_resize takes window width/height, stage
 * x/y/width/height in logical pixels, and device pixel ratio. Deliver bd_pointer
 * and bd_wheel input, then bd_frame and bd_sync_chrome as requested. The low
 * return bits on input and frame calls request a frame (1), chrome (2), prevent
 * default (4), animation (8), coalescing (16); bits 16..23 carry the cursor.
 * bd_img_decoded reports bitmaps; bd_load_fonts_catalog and bd_load_fonts_vibe
 * install font metadata. bd_agent_rpc accepts a trusted host's JSON envelope.
 * bd_stats_json returns diagnostics. bw_root is a build anchor, not startup.
 * Finish with bw_close, then bd_host_set_callbacks(NULL, NULL).
 *
 * Slices are (pointer, size_t byte count). Output is never NUL-terminated.
 * A return larger than capacity means grow and copy the pending bytes with
 * bw_flush (BWOP) or bd_rpc_flush (RPC) before another operation. Repeat
 * bd_stats_json itself for statistics. Never repeat a mutating request.
 */
#include "bd_host_shim.h"
#include "bleed_editor.h"

#endif
