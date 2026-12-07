#ifndef RF3_WORLD_H
#define RF3_WORLD_H

#include <stddef.h>
#include <stdint.h>
#include "quickjs.h"

#define RF3_WORLD_FALLBACK  (-1)
#define RF3_WORLD_EXCEPTION (-2)

typedef struct rf3_world rf3_world_t;

typedef struct {
	uint64_t los_calls;
	uint64_t los_tiles_loaded;
	uint64_t los_vis_writes;
	uint64_t los_new_explored;
	uint64_t los_fallbacks;
	uint64_t mm_calls;
	uint64_t mm_cells_changed;
	uint64_t mm_full_refreshes;
	uint64_t mm_fallbacks;
	uint64_t utms_calls;
	uint64_t utms_tiles_visited;
	uint64_t utms_reparents;
	uint64_t utms_key_switches;
	uint64_t utms_fallbacks;
} rf3_world_stats_t;

/* Sheet descriptors for MapTileset / DarkMapTileset / Tileset / DarkTileset. */
typedef struct {
	int32_t tex;
	double fw, fh;
	int32_t cols;
	double ufw, ufh;
} rf3_world_sheet_t;

rf3_world_t *rf3_world_create(JSContext *ctx);
void rf3_world_destroy(rf3_world_t *w, JSContext *ctx);
const rf3_world_stats_t *rf3_world_stats(const rf3_world_t *w);

/* M56 Kernel 1: Native C line-of-sight calculation matching src/level/tile-map-display.js:250-320.
 * - Lazily loads tiles inside the LoS box and memoizes per-tile transparency within the call.
 * - Only writes `tile.visible` when it actually changed.
 * - Writes the tight dirty bounding box [minX, minY, maxX, maxY] to `box_out` (minX > maxX if clean).
 * - Returns:
 *     JS_NULL      -> succeeded, 0 newly explored tiles (zero JS allocations!)
 *     JSArray      -> succeeded, flat [x0, y0, x1, y1, ...] newly explored tiles in exact visit order
 *     JS_UNDEFINED -> RF3_WORLD_FALLBACK (caller runs JS fallback)
 *     JS_EXCEPTION -> JS exception thrown */
JSValue rf3_world_los(rf3_world_t *w, JSContext *ctx, JSValueConst gs,
                      int los_distance, int force_refresh, int32_t box_out[4]);

/* M56 Kernel 2: Native C minimap refresh matching src/ui/ui-map.js:69-246.
 * - Scans gs.tileMap[0..maxX-1][0..maxY-1], diffs against cached per-cell color/outline.
 * - Directly writes tile_size x tile_size RGBA pixels into `bmp_px` (w x h) and marks
 *   touched rows in `dirty_rows[0..bmp_h-1]`, syncing `uimap.colorMap[x][y]` only on changed cells.
 * - Returns number of changed cells (>= 0), RF3_WORLD_FALLBACK (-1), or RF3_WORLD_EXCEPTION (-2). */
int rf3_world_minimap(rf3_world_t *w, JSContext *ctx, JSValueConst gs, JSValueConst uimap,
                      int max_x, int max_y, int tile_size, int hostile_faction,
                      uint8_t *bmp_px, int bmp_w, int bmp_h,
                      int full_refresh, uint8_t *dirty_rows);

/* M56 Kernel 3: Native C tileMapSprites + item/object/cloud sprite updater matching
 * rf3FastUpdateTileMapSprites in exact canonical (x asc, y asc) order.
 * - Directly mutates plain `rf3_node_t` display objects (`x/y/visible/frame/tint/sheet`).
 * - Appends any required group reparents [sprite, inObj, ...] into `reparents_out` and
 *   any required animated sprite key switches [sprite, keyId, ...] (0=Map,1=DarkMap,2=Tile,3=DarkTile)
 *   into `key_switches_out` (both JS arrays created lazily only when non-empty).
 * - Returns bitmask (bit 0 = objMoved, bit 1 = tileMoved), RF3_WORLD_FALLBACK (-1), or RF3_WORLD_EXCEPTION (-2). */
int rf3_world_utms(rf3_world_t *w, JSContext *ctx, JSValueConst gs,
                   int mtx, int mty, int screen_w, int screen_h, int tile_px,
                   int toroidal, int show_areas, int can_partial,
                   int dx, int dy, int has_box, int bx0, int by0, int bx1, int by1,
                   const rf3_world_sheet_t sheets[4],
                   JSValue *reparents_out, JSValue *key_switches_out);

#endif
