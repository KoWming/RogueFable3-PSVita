#ifndef RF3_WALK_H
#define RF3_WALK_H

#include <stddef.h>
#include <stdint.h>
#include "quickjs.h"

#define RF3_WALK_CMD_STRIDE 13
#define RF3_WALK_FALLBACK  (-1)
#define RF3_WALK_EXCEPTION (-2)

typedef int (*rf3_walk_tex_dim_fn)(void *ud, int tex, int *w, int *h);

typedef struct rf3_walk rf3_walk_t;

typedef struct {
	uint64_t calls;
	uint64_t nodes_visited;
	uint64_t nodes_skipped_hidden;
	uint64_t fast_nodes;
	uint64_t fast_hidden;
	uint64_t slow_nodes;
	uint64_t quads_emitted;
	uint64_t rot_emitted;
	uint64_t texts_emitted;
	uint64_t uv_recomputes;
	uint64_t bmp_syncs;
	uint64_t sort_calls;
	uint64_t sort_already_sorted;
	uint64_t sort_moved;
	uint64_t sort_fallbacks;
	uint64_t sort_fast_reads;
} rf3_walk_stats_t;

rf3_walk_t *rf3_walk_create(JSContext *ctx);
void rf3_walk_destroy(rf3_walk_t *w, JSContext *ctx);

/* M71: World-only projection about the map viewport center; camera inputs to
 * rf3_walk_emit remain unmodified. Defaults: zoom 1, viewport 950 x 720.
 * Supported zooms are 1, 1.2, 1.4; invalid/nonfinite values fall back to 1.
 * Invalid viewport dimensions independently fall back to their defaults.
 * Fixed-to-camera ancestry is never projected. World text keeps its glyph size.
 * At zoom > 1, kind-4 clip transitions consume command capacity but do not count
 * as primitives: words [1..5] = world_enable, 0, 0, width*16, height*16.
 * The caller starts clipping disabled and resets it after flush. */
void rf3_walk_set_map_view(rf3_walk_t *w, double zoom,
                           double viewport_width, double viewport_height);

/* M55: Register native C display-object & point classes (`rf3_node_t` / `rf3_pt_t`)
 * and attach `node_version`, `node_proto`, `pt_proto`, `node_new`, `pt_new`,
 * `node_mark_input`, `ui_geom_rev`, `ui_geom_bump` onto `rf3_obj`.
 * Returns 0 on success, -1 on error. */
int rf3_node_init(JSContext *ctx, JSValueConst rf3_obj);

/* Monotonic revision counter bumped whenever any group or input-bearing native
 * node mutates geometry or visibility (enables sound O(1) stationary hover cache). */
uint32_t rf3_ui_geom_rev(void);
void rf3_ui_geom_bump(void);

/* M56: Direct fast mutation of plain `rf3_node_t` display objects for native C world kernels.
 * Callers must check `rf3_node_is_plain(n)` (no exotic fallback properties, not UI-watched)
 * before using fast setters; otherwise fall back to normal JS property writes. */
typedef struct rf3_node rf3_node_t;
rf3_node_t *rf3_node_from_js(JSValueConst v);
int rf3_node_is_plain(const rf3_node_t *n);
int rf3_node_fast_set_pos(rf3_node_t *n, double x, double y);
void rf3_node_fast_set_visible(rf3_node_t *n, int vis);
void rf3_node_fast_set_frame(rf3_node_t *n, int32_t frame);
void rf3_node_fast_set_tint(rf3_node_t *n, int32_t tint);
int rf3_node_fast_tex(const rf3_node_t *n);
int rf3_node_fast_set_sheet(rf3_node_t *n, int32_t tex, double fw, double fh,
                            int32_t cols, double ufw, double ufh);

/* Walk the Phaser stage display list in native C and append commands to `commands`.
 * Matches `port/runtime/js/phaser.js` walk() semantics:
 *   - skips nodes where !visible || !exists
 *   - handles Text (_kind === 1), Group (children !== undefined), dirty BitmapData
 *     syncTex() BEFORE cull, and unrotated/rotated sprites (kinds 0 and 3)
 *   - lazily computes & caches sprite UVs directly using `tex_dim` (no JS fallback)
 *   - preserves exact command write-masks (quad 0..10, text 0/1/2/3/10, rot 0..12)
 *   - M55: zero-JS_GetProperty C struct fast path for `rf3_node_t` display objects
 * Returns new command count >= 0, RF3_WALK_FALLBACK (-1), or RF3_WALK_EXCEPTION (-2). */
ptrdiff_t rf3_walk_emit(rf3_walk_t *w, JSContext *ctx, JSValueConst root,
                        double cam_x, double cam_y,
                        int32_t *commands, size_t capacity, size_t used,
                        rf3_walk_tex_dim_fn tex_dim, void *tex_dim_ud);

/* Stable in-place sort of a JS array of objects by numeric property `key_name`
 * (ascending if desc==0, descending if desc!=0).
 * Returns:
 *   0  -> already sorted (no element moved; caller skips inputRevision)
 *   1  -> elements reordered (caller invokes inputRevision)
 *  -1  -> RF3_WALK_FALLBACK (non-numeric/NaN key or non-array -> caller uses JS sort)
 *  -2  -> RF3_WALK_EXCEPTION (JS exception thrown) */
int rf3_sort_group_key(rf3_walk_t *w, JSContext *ctx, JSValueConst children,
                       const char *key_name, int desc);

const rf3_walk_stats_t *rf3_walk_stats(const rf3_walk_t *w);

#endif
