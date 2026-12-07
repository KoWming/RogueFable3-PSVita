/* Coarse, exclusive CPU phases and renderer resource accounting (M43).
 * These are CPU elapsed times / logical or mapped texture bytes, NOT GPU timings,
 * process RSS or a proof of GPU completion. No per-quad logging/allocation. */
#pragma once
#include <stdint.h>
#include <stddef.h>

enum {
 RF3P_OTHER=0, RF3P_INPUT, RF3P_STATE, RF3P_STEP, RF3P_BEGIN,
 RF3P_WALK, RF3P_FLUSH, RF3P_PRESENT, RF3P_TIMERS, RF3P_RETIRE,
 RF3P_GPU_WAIT, RF3P_PHASES
};
#define RF3P_WINDOW 120

typedef struct {
 uint32_t frame, samples, failed_frames;
 uint32_t windows; /* M51: completed 120-frame windows; aggregates change only when this does */
 double total_ms, phase_ms[RF3P_PHASES]; /* most recently finished frame */
 double mean_ms, p95_ms, max_ms, phase_mean[RF3P_PHASES];
 uint32_t over_16ms, over_33ms;
} rf3p_frame_stats_t;

typedef struct {
 uint32_t serial, submitted, completed, live, peak_live;
 uint32_t creates, updates, destroys, failures, invalid_ids;
 uint32_t retire_unconfirmed, update_unconfirmed, same_frame_retire;
 uint32_t completion_observations, sync_waits;
 uint64_t logical_bytes, peak_logical_bytes, mapped_bytes, peak_mapped_bytes;
 uint64_t upload_bytes;
 double sync_wait_ms;
 int completion_known, render_open, sync_mode;
} rf3p_resource_stats_t;

void rf3p_reset(void);
void rf3p_frame_begin(uint32_t frame);
void rf3p_mark(int phase);
int rf3p_current_phase(void);
void rf3p_frame_end(int failed);
const rf3p_frame_stats_t *rf3p_frames(void);
const rf3p_resource_stats_t *rf3p_resources(void);
/* Once every 120 actual calls; caller chooses state / logging context. */
void rf3p_log_window(void);

void rf3p_render_begin(void);
void rf3p_render_submitted(void);
void rf3p_render_completed(void); /* call ONLY after a real completion primitive, or CPU-only backend */
void rf3p_render_completed_to(uint32_t serial); /* M89: advance completed serial from hardware GXM notification */
void rf3p_sync_mode(int enabled);
int rf3p_need_sync(int id); /* optional force-sync diagnostic predicate */
int rf3p_resource_pending(int id); /* used after last observed completion */
void rf3p_sync_wait(double elapsed_ms);
void rf3p_texture_created(int id, int w, int h, size_t mapped_bytes, const void *address);
void rf3p_texture_used(int id);
void rf3p_texture_updated(int id);
void rf3p_texture_updated_async(int id); /* M89: ring-buffered update into an idle backing */
void rf3p_texture_destroyed(int id);
void rf3p_texture_destroyed_deferred(int id); /* M89: logical destroy with deferred GPU free */
void rf3p_texture_failed(void);
void rf3p_texture_invalid(void);
/* Opt-in lifecycle events include exact id, last-use serial and mapped address.
 * Disabled by default; intended for short diagnostic runs, never per draw. */
void rf3p_resource_trace(int enabled);
