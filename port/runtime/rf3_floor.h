/* M44 prototype: live-descriptor, pure CPU floor mirror. No JS watchers or GPU data. */
#ifndef RF3_FLOOR_H
#define RF3_FLOOR_H
#include <stddef.h>
#include <stdint.h>
#include "quickjs.h"

typedef struct rf3_floor rf3_floor_t;
typedef struct {
    uint64_t calls, scans, reuses, prepared, cold, unknown, exceptions, emitted;
    size_t slots, capacity;
    /* Actual allocated slot/record buffers, including spare capacity. */
    size_t payload_bytes;
    /* payload + handle; excludes QuickJS's internal interned-atom allocation. */
    size_t owned_bytes;
    size_t atoms;
} rf3_floor_stats_t;

#define RF3_FLOOR_MAX_SLOTS 40000u
#define RF3_FLOOR_FALLBACK ((ptrdiff_t)-1)
#define RF3_FLOOR_EXCEPTION ((ptrdiff_t)-2)

/* Context-bound, single-threaded. Destroy BEFORE freeing this context/runtime.
 * Keeps atom references and pure numeric slot/geometry/record buffers only:
 * NO JSValue, retained object pointer, watcher, accessor or JS mutation. */
rf3_floor_t *rf3_floor_create(JSContext *ctx);
void rf3_floor_destroy(rf3_floor_t *floor);

/* Validate only: 0 for an ordinary, non-Proxy camera with OWN DATA numeric x/y;
 * -1 for unknown/accessor/inherited/non-numeric values; -2 for pending/new
 * exceptions (including a mismatched context). No prototype lookup, getter,
 * Proxy trap, coercion, retained value or emit-stat mutation. Parent passes the
 * root walk's ALREADY READ coordinates to emit and skips this guard when that
 * root is fixed to camera, since the original then never reads camera fields. */
int rf3_floor_camera_guard(rf3_floor_t *floor, JSContext *ctx, JSValueConst camera);

/* Parent supplies the ACTUAL ordinary children array and validates zero parent
 * offsets, inherited fixed-camera handling, alpha multiplier 1, and camera data
 * descriptors. Every visited leaf field is read LIVE using own DATA descriptors;
 * missing inherited properties, accessors, Proxy/exotic objects, holes, nested
 * groups, bitmap sources and visible rotation use original-walk fallback.
 * Unknown or visible cold lazy UV => -1; pending exception => -2.
 * BOTH failures happen BEFORE ANY command writes. This does NOT warm UVs.
 * Offscreen cull precedes frame/UV reads, even when capacity is already full.
 * Success preserves actual slot order/duplicates, live warm UVs, double math,
 * and kind-0 command words 0..10 only (stride 13, scratch words 11/12 untouched).
 * used > capacity is clamped, as in rf3_retained_emit. No command pointer kept.
 * Build WITHOUT fast-math/contraction; target validation/performance is pending. */
ptrdiff_t rf3_floor_emit(rf3_floor_t *floor, JSContext *ctx, JSValueConst children,
                         int32_t *commands, size_t capacity, size_t used,
                         double camera_x, double camera_y);

/* Explicit invalidation is optional, never required for ordinary JS assignments.
 * Counters are cumulative; prepared/reuses count geometry-key recomputation/hits,
 * scans counts inspected array slots, emitted counts successful appended commands. */
void rf3_floor_invalidate(rf3_floor_t *floor);
const rf3_floor_stats_t *rf3_floor_stats(const rf3_floor_t *floor);
#endif
