#ifndef RF3_SEARCH_H
#define RF3_SEARCH_H

#include <stdint.h>
#include "quickjs.h"

#define RF3_SEARCH_FALLBACK  (-1)
#define RF3_SEARCH_EXCEPTION (-2)

typedef struct rf3_search rf3_search_t;

typedef struct {
	uint64_t unexp_calls;
	uint64_t unexp_found;
	uint64_t unexp_none;
	uint64_t unexp_fallbacks;
	uint64_t path_calls;
	uint64_t path_found;
	uint64_t path_none;
	uint64_t path_fallbacks;
	uint64_t cells_evaluated;
} rf3_search_stats_t;

rf3_search_t *rf3_search_create(JSContext *ctx);
void rf3_search_destroy(rf3_search_t *s, JSContext *ctx);

/* M55/M57 native C replacement for standard `gs.findPath(from, to, flags)`.
 * Args from JS:
 *   tileMap, nx, ny, fromX, fromY, toX, toY,
 *   allowDiag, passDoors, exploredOnly, avoidTraps, isFlying,
 *   checkPit, allowAlly, playerFaction, maxDepth,
 *   useDoorFn [, npcMode, isSwimming]
 * When npcMode == 1, matches `NPC.prototype.canMoveTo` (including swimming Water/Lava
 * excluding Ice, non-flying pit check, closed unlockable doors only, and player-ally
 * ground-level `gs.isIndexSafe(idx)` when avoidTraps == 1).
 * Returns JS Array of `{x,y}` (goal-to-start, matching upstream), JS_NULL if no path,
 * or JS_UNDEFINED to indicate fallback to JS. Throws JS_EXCEPTION on JS error. */
JSValue rf3_search_find_path(rf3_search_t *s, JSContext *ctx, int argc, JSValueConst *argv);

/* M55 native C replacement for `gs.findUnexploredTileIndex(fromTileIndex, allowDiagonal, unsafeMove)`.
 * Args from JS:
 *   tileMap, nx, ny, fromX, fromY, pcX, pcY,
 *   allowDiag, unsafeMove, isFlying, pcAllowDiag, pcAvoidTraps,
 *   minRange, playerFaction,
 *   useDoorFn, useContainerFn, meatRackFn
 * Returns `{x,y}` or JS_NULL, or JS_UNDEFINED on fallback, or JS_EXCEPTION on error. */
JSValue rf3_search_find_unexplored(rf3_search_t *s, JSContext *ctx, int argc, JSValueConst *argv);

const rf3_search_stats_t *rf3_search_stats(const rf3_search_t *s);

#endif
