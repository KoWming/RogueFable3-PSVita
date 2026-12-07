#include "rf3_search.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define RF3_SEARCH_MAX_DIM   128
#define RF3_SEARCH_SHIFT     7
#define RF3_SEARCH_MASK      (RF3_SEARCH_MAX_DIM - 1)
#define RF3_SEARCH_MAX_CELLS (RF3_SEARCH_MAX_DIM * RF3_SEARCH_MAX_DIM)
#define RF3_SEARCH_KEY(x, y) (((x) << RF3_SEARCH_SHIFT) | (y))
#define RF3_SEARCH_KX(k)     ((k) >> RF3_SEARCH_SHIFT)
#define RF3_SEARCH_KY(k)     ((k) & RF3_SEARCH_MASK)

/* Fast Euclidean distance for small tile deltas (|dx|, |dy| <= 128): dx*dx + dy*dy <= 32768
 * is exact in IEEE-754 double, so sqrt(dx*dx + dy*dy) matches Math.hypot/util.distance bit-for-bit
 * while compiling to a single ARM VFP vsqrt.f64 instruction instead of software bl hypot. */
static inline double tile_dist(int dx, int dy)
{
	return sqrt((double)(dx * dx + dy * dy));
}

enum {
	TF_EVALUATED       = 1u << 0,
	TF_EXPLORED        = 1u << 1,
	TF_PASSABLE        = 1u << 2,
	TF_PIT             = 1u << 3,
	TF_SAFE            = 1u << 4,
	TF_ALLY            = 1u << 5,
	TF_DOOR_PASS       = 1u << 6,  /* isDoor && (isOpen || !(isGuarded || isLocked || isSealed)) */
	TF_DOOR_FP         = 1u << 7,  /* isDoor && !isLocked && !isGuarded && !isSealed */
	TF_GOOD_BASE       = 1u << 8,  /* un-dropped item, shrooms, full bookshelf, unguarded closed container */
	TF_CRATE           = 1u << 9,  /* character.type.name === 'Crate' */
	TF_DOOR_CLOSED_NPC = 1u << 10, /* isDoor && !isOpen && !(isGuarded || isLocked || isSealed) */
	TF_SWIM_OK         = 1u << 11, /* (Water || Lava) && !(object && object.type.name === 'Ice') */
	TF_SAFE_GROUND     = 1u << 12  /* gs.isIndexSafe(idx) with character === undefined */
};

typedef struct {
	double f;
	double h;
	uint32_t seq;
	int32_t g;
	int16_t x;
	int16_t y;
	int32_t k;
} astar_node_t;

struct rf3_search {
	/* Property atoms */
	JSAtom a_explored, a_type, a_passable, a_isPit, a_name;
	JSAtom a_object, a_character, a_cloud, a_item;
	JSAtom a_interactFunc, a_isPassable, a_isDangerous;
	JSAtom a_isOpen, a_isGuarded, a_isLocked, a_isSealed, a_isFull;
	JSAtom a_faction, a_isSafe, a_wasDropped;
	JSAtom a_x, a_y;
	/* Value comparison atoms (avoid JS_ToCString / strcmp in hot loops) */
	JSAtom a_Lava, a_ToxicWaste, a_Water, a_Ice, a_HealingShroom, a_EnergyShroom, a_BookShelf, a_Crate;

	/* Reusable flat scratch buffers (zero malloc per search call; M88 generation-stamped
	 * so short combat paths are O(visited) instead of zeroing the whole grid each call). */
	uint32_t eval_gen;
	uint32_t astar_gen;
	uint32_t bfs_gen;
	uint32_t eval_stamp[RF3_SEARCH_MAX_CELLS];
	uint16_t flags[RF3_SEARCH_MAX_CELLS];
	uint32_t bfs_stamp[RF3_SEARCH_MAX_CELLS];
	int16_t  qx[RF3_SEARCH_MAX_CELLS];
	int16_t  qy[RF3_SEARCH_MAX_CELLS];

	/* A* scratch */
	uint32_t     closed_stamp[RF3_SEARCH_MAX_CELLS];
	uint32_t     open_stamp[RF3_SEARCH_MAX_CELLS];
	int32_t      open_pos[RF3_SEARCH_MAX_CELLS]; /* heap index (0..heap_len-1) when open_stamp==astar_gen */
	int32_t      parent_k[RF3_SEARCH_MAX_CELLS];
	astar_node_t heap[RF3_SEARCH_MAX_CELLS];
	int32_t      path_buf[RF3_SEARCH_MAX_CELLS];

	rf3_search_stats_t stats;
};

rf3_search_t *rf3_search_create(JSContext *ctx)
{
	rf3_search_t *s = (rf3_search_t *)calloc(1, sizeof(*s));
	if (!s) return NULL;
#define INIT_A(field, str) do { \
	s->field = JS_NewAtom(ctx, str); \
	if (s->field == JS_ATOM_NULL) { rf3_search_destroy(s, ctx); return NULL; } \
} while (0)
	INIT_A(a_explored,     "explored");
	INIT_A(a_type,         "type");
	INIT_A(a_passable,     "passable");
	INIT_A(a_isPit,        "isPit");
	INIT_A(a_name,         "name");
	INIT_A(a_object,       "object");
	INIT_A(a_character,    "character");
	INIT_A(a_cloud,        "cloud");
	INIT_A(a_item,         "item");
	INIT_A(a_interactFunc, "interactFunc");
	INIT_A(a_isPassable,   "isPassable");
	INIT_A(a_isDangerous,  "isDangerous");
	INIT_A(a_isOpen,       "isOpen");
	INIT_A(a_isGuarded,    "isGuarded");
	INIT_A(a_isLocked,     "isLocked");
	INIT_A(a_isSealed,     "isSealed");
	INIT_A(a_isFull,       "isFull");
	INIT_A(a_faction,      "faction");
	INIT_A(a_isSafe,       "isSafe");
	INIT_A(a_wasDropped,   "wasDropped");
	INIT_A(a_x,            "x");
	INIT_A(a_y,            "y");
	INIT_A(a_Lava,         "Lava");
	INIT_A(a_ToxicWaste,   "ToxicWaste");
	INIT_A(a_Water,        "Water");
	INIT_A(a_Ice,          "Ice");
	INIT_A(a_HealingShroom,"HealingShroom");
	INIT_A(a_EnergyShroom, "EnergyShroom");
	INIT_A(a_BookShelf,    "BookShelf");
	INIT_A(a_Crate,        "Crate");
#undef INIT_A
	return s;
}

void rf3_search_destroy(rf3_search_t *s, JSContext *ctx)
{
	if (!s) return;
#define FREE_A(field) do { if (s->field != JS_ATOM_NULL) JS_FreeAtom(ctx, s->field); } while (0)
	FREE_A(a_explored); FREE_A(a_type); FREE_A(a_passable); FREE_A(a_isPit); FREE_A(a_name);
	FREE_A(a_object); FREE_A(a_character); FREE_A(a_cloud); FREE_A(a_item);
	FREE_A(a_interactFunc); FREE_A(a_isPassable); FREE_A(a_isDangerous);
	FREE_A(a_isOpen); FREE_A(a_isGuarded); FREE_A(a_isLocked); FREE_A(a_isSealed); FREE_A(a_isFull);
	FREE_A(a_faction); FREE_A(a_isSafe); FREE_A(a_wasDropped);
	FREE_A(a_x); FREE_A(a_y);
	FREE_A(a_Lava); FREE_A(a_ToxicWaste); FREE_A(a_Water); FREE_A(a_Ice); FREE_A(a_HealingShroom);
	FREE_A(a_EnergyShroom); FREE_A(a_BookShelf); FREE_A(a_Crate);
#undef FREE_A
	free(s);
}

typedef struct {
	rf3_search_t *s;
	JSContext *ctx;
	JSValueConst tile_map;
	int nx, ny;
	int is_flying;
	int32_t player_faction;
	JSValueConst use_door;
	JSValueConst use_container;
	JSValueConst meat_rack;
	int want_good;
	int want_swim;
	int want_safe_ground;
	JSValue cols[RF3_SEARCH_MAX_DIM];
	uint8_t col_loaded[RF3_SEARCH_MAX_DIM];
} grid_ctx_t;

static void grid_init(grid_ctx_t *g, rf3_search_t *s, JSContext *ctx,
                      JSValueConst tile_map, int nx, int ny, int is_flying,
                      int32_t player_faction, JSValueConst use_door,
                      JSValueConst use_container, JSValueConst meat_rack,
                      int want_good, int want_swim, int want_safe_ground)
{
	g->s = s;
	g->ctx = ctx;
	g->tile_map = tile_map;
	g->nx = nx;
	g->ny = ny;
	g->is_flying = is_flying;
	g->player_faction = player_faction;
	g->use_door = use_door;
	g->use_container = use_container;
	g->meat_rack = meat_rack;
	g->want_good = want_good;
	g->want_swim = want_swim;
	g->want_safe_ground = want_safe_ground;
	memset(g->col_loaded, 0, (size_t)nx);
	if (++s->eval_gen == 0u) {
		memset(s->eval_stamp, 0, sizeof(s->eval_stamp));
		s->eval_gen = 1u;
	}
}

static void grid_release(grid_ctx_t *g)
{
	for (int x = 0; x < g->nx; x++) {
		if (g->col_loaded[x]) {
			JS_FreeValue(g->ctx, g->cols[x]);
			g->col_loaded[x] = 0;
		}
	}
}

static int get_bool(JSContext *ctx, JSValueConst obj, JSAtom a, int *out)
{
	JSValue v = JS_GetProperty(ctx, obj, a);
	if (JS_IsException(v)) return -1;
	int b = JS_ToBool(ctx, v);
	JS_FreeValue(ctx, v);
	if (b < 0) return -1;
	*out = b;
	return 0;
}

static int strict_eq_val(JSValueConst a, JSValueConst b)
{
	/* Both are JS functions/objects compared by identity (`===`). */
	if (JS_VALUE_GET_TAG(a) != JS_VALUE_GET_TAG(b)) return 0;
	if (JS_IsObject(a)) return JS_VALUE_GET_PTR(a) == JS_VALUE_GET_PTR(b);
	return 0;
}

/* Lazily inspect tileMap[x][y] once per search call and cache its bitflags.
 * Returns >= 0 (bitmask) on success, -1 on JS exception. */
static int eval_cell(grid_ctx_t *g, int x, int y)
{
	rf3_search_t *s = g->s;
	int k = RF3_SEARCH_KEY(x, y);
	if (s->eval_stamp[k] == s->eval_gen) return (int)s->flags[k];

	JSContext *ctx = g->ctx;
	s->stats.cells_evaluated++;

	if (!g->col_loaded[x]) {
		JSValue c = JS_GetPropertyUint32(ctx, g->tile_map, (uint32_t)x);
		if (JS_IsException(c)) return -1;
		g->cols[x] = c;
		g->col_loaded[x] = 1;
	}
	JSValue tile = JS_GetPropertyUint32(ctx, g->cols[x], (uint32_t)y);
	if (JS_IsException(tile)) return -1;
	if (!JS_IsObject(tile)) {
		JS_FreeValue(ctx, tile);
		s->flags[k] = TF_EVALUATED;
		s->eval_stamp[k] = s->eval_gen;
		return TF_EVALUATED;
	}

	uint16_t fl = TF_EVALUATED;
	int b = 0;

	/* tile.explored */
	if (get_bool(ctx, tile, s->a_explored, &b) < 0) { JS_FreeValue(ctx, tile); return -1; }
	if (b) fl |= TF_EXPLORED;

	/* tile.type */
	int type_passable = 0;
	int safe = 1;
	int safe_ground = 1;
	int swim_tile = 0;
	JSValue ttype = JS_GetProperty(ctx, tile, s->a_type);
	if (JS_IsException(ttype)) { JS_FreeValue(ctx, tile); return -1; }
	if (JS_IsObject(ttype)) {
		if (get_bool(ctx, ttype, s->a_passable, &type_passable) < 0) {
			JS_FreeValue(ctx, ttype); JS_FreeValue(ctx, tile); return -1;
		}
		if (get_bool(ctx, ttype, s->a_isPit, &b) < 0) {
			JS_FreeValue(ctx, ttype); JS_FreeValue(ctx, tile); return -1;
		}
		if (b) fl |= TF_PIT;
		if (!g->is_flying || g->want_swim || g->want_safe_ground) {
			JSValue nm = JS_GetProperty(ctx, ttype, s->a_name);
			if (JS_IsException(nm)) { JS_FreeValue(ctx, ttype); JS_FreeValue(ctx, tile); return -1; }
			if (JS_IsString(nm)) {
				JSAtom na = JS_ValueToAtom(ctx, nm);
				if (na == s->a_Lava || na == s->a_ToxicWaste) {
					safe_ground = 0;
					if (!g->is_flying) safe = 0;
				}
				if (na == s->a_Water || na == s->a_Lava) swim_tile = 1;
				JS_FreeAtom(ctx, na);
			}
			JS_FreeValue(ctx, nm);
		}
	}
	JS_FreeValue(ctx, ttype);

	int passable = type_passable;

	/* tile.object */
	JSValue obj = JS_GetProperty(ctx, tile, s->a_object);
	if (JS_IsException(obj)) { JS_FreeValue(ctx, tile); return -1; }
	if (JS_IsObject(obj)) {
		JSValue otype = JS_GetProperty(ctx, obj, s->a_type);
		if (JS_IsException(otype)) { JS_FreeValue(ctx, obj); JS_FreeValue(ctx, tile); return -1; }
		int is_door = 0, is_cont = 0, otype_pass = 0, otype_dang = 0;
		JSAtom oname = JS_ATOM_NULL;
		if (JS_IsObject(otype)) {
			JSValue ifn = JS_GetProperty(ctx, otype, s->a_interactFunc);
			if (JS_IsException(ifn)) {
				JS_FreeValue(ctx, otype); JS_FreeValue(ctx, obj); JS_FreeValue(ctx, tile); return -1;
			}
			if (strict_eq_val(ifn, g->use_door)) is_door = 1;
			if (g->want_good && (strict_eq_val(ifn, g->use_container) || strict_eq_val(ifn, g->meat_rack)))
				is_cont = 1;
			JS_FreeValue(ctx, ifn);

			if (!is_door) {
				if (get_bool(ctx, otype, s->a_isPassable, &otype_pass) < 0) {
					JS_FreeValue(ctx, otype); JS_FreeValue(ctx, obj); JS_FreeValue(ctx, tile); return -1;
				}
			}
			if (safe || safe_ground) {
				if (get_bool(ctx, otype, s->a_isDangerous, &otype_dang) < 0) {
					JS_FreeValue(ctx, otype); JS_FreeValue(ctx, obj); JS_FreeValue(ctx, tile); return -1;
				}
				if (otype_dang) { safe = 0; safe_ground = 0; }
			}
			if (g->want_good || (g->want_swim && swim_tile)) {
				JSValue nm = JS_GetProperty(ctx, otype, s->a_name);
				if (JS_IsException(nm)) {
					JS_FreeValue(ctx, otype); JS_FreeValue(ctx, obj); JS_FreeValue(ctx, tile); return -1;
				}
				if (JS_IsString(nm)) oname = JS_ValueToAtom(ctx, nm);
				JS_FreeValue(ctx, nm);
			}
		}
		JS_FreeValue(ctx, otype);

		if (g->want_swim && oname == s->a_Ice) swim_tile = 0;

		int is_open = 0;
		if (is_door || is_cont) {
			if (get_bool(ctx, obj, s->a_isOpen, &is_open) < 0) {
				if (oname != JS_ATOM_NULL) JS_FreeAtom(ctx, oname);
				JS_FreeValue(ctx, obj); JS_FreeValue(ctx, tile); return -1;
			}
		}
		if (is_door) {
			if (!is_open) passable = 0;
			int guarded = 0, locked = 0, sealed = 0;
			if (get_bool(ctx, obj, s->a_isGuarded, &guarded) < 0 ||
			    get_bool(ctx, obj, s->a_isLocked, &locked) < 0 ||
			    get_bool(ctx, obj, s->a_isSealed, &sealed) < 0) {
				if (oname != JS_ATOM_NULL) JS_FreeAtom(ctx, oname);
				JS_FreeValue(ctx, obj); JS_FreeValue(ctx, tile); return -1;
			}
			if (!locked && !guarded && !sealed) {
				fl |= TF_DOOR_FP;
				if (!is_open) fl |= TF_DOOR_CLOSED_NPC;
			}
			if (is_open || (!guarded && !locked && !sealed)) fl |= TF_DOOR_PASS;
		} else {
			if (!otype_pass) passable = 0;
		}

		if (g->want_good) {
			if (oname == s->a_HealingShroom || oname == s->a_EnergyShroom) {
				fl |= TF_GOOD_BASE;
			} else if (oname == s->a_BookShelf) {
				int full = 0;
				if (get_bool(ctx, obj, s->a_isFull, &full) < 0) {
					JS_FreeAtom(ctx, oname); JS_FreeValue(ctx, obj); JS_FreeValue(ctx, tile); return -1;
				}
				if (full) fl |= TF_GOOD_BASE;
			} else if (is_cont && !is_open) {
				int guarded = 0;
				if (get_bool(ctx, obj, s->a_isGuarded, &guarded) < 0) {
					if (oname != JS_ATOM_NULL) JS_FreeAtom(ctx, oname);
					JS_FreeValue(ctx, obj); JS_FreeValue(ctx, tile); return -1;
				}
				if (!guarded) fl |= TF_GOOD_BASE;
			}
		}
		if (oname != JS_ATOM_NULL) JS_FreeAtom(ctx, oname);
	}
	JS_FreeValue(ctx, obj);

	/* tile.character */
	JSValue ch = JS_GetProperty(ctx, tile, s->a_character);
	if (JS_IsException(ch)) { JS_FreeValue(ctx, tile); return -1; }
	if (JS_IsObject(ch)) {
		passable = 0;
		JSValue fv = JS_GetProperty(ctx, ch, s->a_faction);
		if (JS_IsException(fv)) { JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tile); return -1; }
		int32_t fac = -99999;
		if (JS_IsNumber(fv)) JS_ToInt32(ctx, &fac, fv);
		JS_FreeValue(ctx, fv);
		if (fac == g->player_faction) fl |= TF_ALLY;

		if (g->want_good) {
			JSValue ct = JS_GetProperty(ctx, ch, s->a_type);
			if (JS_IsException(ct)) { JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tile); return -1; }
			if (JS_IsObject(ct)) {
				JSValue nm = JS_GetProperty(ctx, ct, s->a_name);
				if (JS_IsException(nm)) { JS_FreeValue(ctx, ct); JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tile); return -1; }
				if (JS_IsString(nm)) {
					JSAtom na = JS_ValueToAtom(ctx, nm);
					if (na == s->a_Crate) fl |= TF_CRATE;
					JS_FreeAtom(ctx, na);
				}
				JS_FreeValue(ctx, nm);
			}
			JS_FreeValue(ctx, ct);
		}
	}
	JS_FreeValue(ctx, ch);

	/* tile.cloud */
	JSValue cl = JS_GetProperty(ctx, tile, s->a_cloud);
	if (JS_IsException(cl)) { JS_FreeValue(ctx, tile); return -1; }
	if (JS_IsObject(cl)) {
		int cpass = 0, csafe = 0;
		if (get_bool(ctx, cl, s->a_isPassable, &cpass) < 0 ||
		    get_bool(ctx, cl, s->a_isSafe, &csafe) < 0) {
			JS_FreeValue(ctx, cl); JS_FreeValue(ctx, tile); return -1;
		}
		if (!cpass) passable = 0;
		if (!csafe) { safe = 0; safe_ground = 0; }
	}
	JS_FreeValue(ctx, cl);

	/* tile.item (only needed for explore isGoodTile) */
	if (g->want_good && !(fl & TF_GOOD_BASE)) {
		JSValue it = JS_GetProperty(ctx, tile, s->a_item);
		if (JS_IsException(it)) { JS_FreeValue(ctx, tile); return -1; }
		if (JS_IsObject(it)) {
			int dropped = 0;
			if (get_bool(ctx, it, s->a_wasDropped, &dropped) < 0) {
				JS_FreeValue(ctx, it); JS_FreeValue(ctx, tile); return -1;
			}
			if (!dropped) fl |= TF_GOOD_BASE;
		}
		JS_FreeValue(ctx, it);
	}

	JS_FreeValue(ctx, tile);
	if (passable) fl |= TF_PASSABLE;
	if (safe) fl |= TF_SAFE;
	if (safe_ground) fl |= TF_SAFE_GROUND;
	if (swim_tile) fl |= TF_SWIM_OK;
	s->flags[k] = fl;
	s->eval_stamp[k] = s->eval_gen;
	return (int)fl;
}

/* Exact binary min-heap ordering: (f, h, seq) ascending */
static int astar_less(const astar_node_t *a, const astar_node_t *b)
{
	if (a->f != b->f) return a->f < b->f;
	if (a->h != b->h) return a->h < b->h;
	return a->seq < b->seq;
}

static void heap_swap(rf3_search_t *s, int i, int j)
{
	astar_node_t t = s->heap[i];
	s->heap[i] = s->heap[j];
	s->heap[j] = t;
	s->open_pos[s->heap[i].k] = i;
	s->open_pos[s->heap[j].k] = j;
}

static void heap_sift_up(rf3_search_t *s, int i)
{
	while (i > 0) {
		int p = (i - 1) >> 1;
		if (astar_less(&s->heap[i], &s->heap[p])) {
			heap_swap(s, i, p);
			i = p;
		} else break;
	}
}

static void heap_sift_down(rf3_search_t *s, int i, int len)
{
	for (;;) {
		int l = (i << 1) + 1, r = l + 1, m = i;
		if (l < len && astar_less(&s->heap[l], &s->heap[m])) m = l;
		if (r < len && astar_less(&s->heap[r], &s->heap[m])) m = r;
		if (m != i) { heap_swap(s, i, m); i = m; }
		else break;
	}
}

typedef struct {
	int allow_diag;
	int pass_doors;
	int explored_only;
	int avoid_traps;
	int check_pit;
	int allow_ally;
	int max_depth;
	int npc_mode;
	int is_swimming;
} astar_opts_t;

static int astar_cell_valid(grid_ctx_t *g, const astar_opts_t *o, int x, int y, int *out_valid)
{
	int fl = eval_cell(g, x, y);
	if (fl < 0) return -1;
	int ok;
	if (o->npc_mode) {
		ok = ((fl & TF_PASSABLE) != 0) ||
		     (o->pass_doors && ((fl & TF_DOOR_CLOSED_NPC) != 0));
		if (ok && o->explored_only && !(fl & TF_EXPLORED)) ok = 0;
		if (ok && o->is_swimming && !(fl & TF_SWIM_OK)) ok = 0;
		if (ok && o->check_pit && (fl & TF_PIT) && !g->is_flying) ok = 0;
		if (ok && o->avoid_traps && !(fl & TF_SAFE_GROUND)) ok = 0;
	} else {
		ok = ((fl & TF_PASSABLE) != 0) ||
		     (o->allow_ally && ((fl & TF_ALLY) != 0)) ||
		     (o->pass_doors && ((fl & TF_DOOR_FP) != 0));
		if (ok && o->explored_only && !(fl & TF_EXPLORED)) ok = 0;
		if (ok && o->avoid_traps && !(fl & TF_SAFE)) ok = 0;
		if (ok && o->check_pit && (fl & TF_PIT) && !g->is_flying) ok = 0;
	}
	*out_valid = ok;
	return 0;
}

/* Internal A* writing goal-to-start cell keys into s->path_buf[0..out_len-1].
 * Returns 1 if path found, 0 if no path, -1 on JS exception. */
static int run_astar(grid_ctx_t *g, const astar_opts_t *o,
                     int from_x, int from_y, int to_x, int to_y, int *out_len)
{
	rf3_search_t *s = g->s;
	int nx = g->nx, ny = g->ny, total = nx * ny;
	*out_len = 0;

	/* Quick return if destination radius 1.5 (3x3 square) has zero valid tiles. */
	int any_near = 0;
	for (int dx = -1; dx <= 1 && !any_near; dx++) {
		int tx = to_x + dx;
		if (tx < 0 || tx >= nx) continue;
		for (int dy = -1; dy <= 1; dy++) {
			int ty = to_y + dy;
			if (ty < 0 || ty >= ny) continue;
			int valid = 0;
			if (astar_cell_valid(g, o, tx, ty, &valid) < 0) return -1;
			if (valid) { any_near = 1; break; }
		}
	}
	if (!any_near) return 0;

	if (++s->astar_gen == 0u) {
		memset(s->closed_stamp, 0, sizeof(s->closed_stamp));
		memset(s->open_stamp, 0, sizeof(s->open_stamp));
		s->astar_gen = 1u;
	}
	uint32_t agen = s->astar_gen;

	int heap_len = 0;
	uint32_t seq = 0;
	int fk = RF3_SEARCH_KEY(from_x, from_y);
	double h0 = tile_dist(from_x - to_x, from_y - to_y);
	s->heap[0].f = h0;
	s->heap[0].h = h0;
	s->heap[0].seq = seq++;
	s->heap[0].g = 0;
	s->heap[0].x = (int16_t)from_x;
	s->heap[0].y = (int16_t)from_y;
	s->heap[0].k = fk;
	s->parent_k[fk] = -1;
	s->open_stamp[fk] = agen;
	s->open_pos[fk] = 0;
	heap_len = 1;

	static const int dx8[8] = { 1, -1, 0, 0, 1, -1, 1, -1 };
	static const int dy8[8] = { 0, 0, 1, -1, -1, -1, 1, 1 };
	int ndirs = o->allow_diag ? 8 : 4;
	int loop_count = 0;
	int goal_k = -1;

	while (heap_len > 0) {
		if (loop_count > o->max_depth) break;
		astar_node_t cur = s->heap[0];
		s->open_stamp[cur.k] = 0u;
		heap_len--;
		if (heap_len > 0) {
			s->heap[0] = s->heap[heap_len];
			s->open_pos[s->heap[0].k] = 0;
			heap_sift_down(s, 0, heap_len);
		}
		if (cur.x == to_x && cur.y == to_y) {
			goal_k = cur.k;
			break;
		}
		int ng = cur.g + 1;
		for (int d = 0; d < ndirs; d++) {
			int tx = cur.x + dx8[d], ty = cur.y + dy8[d];
			int add = 0;
			if (tx >= 0 && tx < nx && ty >= 0 && ty < ny) {
				int tk = RF3_SEARCH_KEY(tx, ty);
				int valid = 0;
				if (s->closed_stamp[tk] != agen) {
					if (astar_cell_valid(g, o, tx, ty, &valid) < 0) return -1;
					if (valid) add = 1;
				}
				if (!add && tx == to_x && ty == to_y) add = 1;
				if (add) {
					double h = tile_dist(tx - to_x, ty - to_y);
					double nf = (double)ng + h;
					int pos = (s->open_stamp[tk] == agen) ? s->open_pos[tk] : -1;
					if (pos < 0) {
						astar_node_t *nn = &s->heap[heap_len];
						nn->f = nf;
						nn->h = h;
						nn->seq = seq++;
						nn->g = ng;
						nn->x = (int16_t)tx;
						nn->y = (int16_t)ty;
						nn->k = tk;
						s->parent_k[tk] = cur.k;
						s->open_stamp[tk] = agen;
						s->open_pos[tk] = heap_len;
						heap_sift_up(s, heap_len);
						heap_len++;
					} else if (nf < s->heap[pos].f) {
						s->heap[pos].g = ng;
						s->heap[pos].f = nf;
						s->parent_k[tk] = cur.k;
						heap_sift_up(s, pos);
					}
				}
			}
		}
		s->closed_stamp[cur.k] = agen;
		loop_count++;
	}

	if (goal_k < 0) return 0;

	int len = 0;
	int cur_k = goal_k;
	while (s->parent_k[cur_k] >= 0 && len < total) {
		s->path_buf[len++] = cur_k;
		cur_k = s->parent_k[cur_k];
	}
	*out_len = len;
	return 1;
}

static JSValue make_xy_obj(JSContext *ctx, rf3_search_t *s, int x, int y)
{
	JSValue o = JS_NewObject(ctx);
	if (JS_IsException(o)) return JS_EXCEPTION;
	if (JS_SetProperty(ctx, o, s->a_x, JS_NewInt32(ctx, x)) < 0 ||
	    JS_SetProperty(ctx, o, s->a_y, JS_NewInt32(ctx, y)) < 0) {
		JS_FreeValue(ctx, o);
		return JS_EXCEPTION;
	}
	return o;
}

JSValue rf3_search_find_path(rf3_search_t *s, JSContext *ctx, int argc, JSValueConst *argv)
{
	if (!s || argc < 17) return JS_UNDEFINED;
	s->stats.path_calls++;

	int32_t nx = 0, ny = 0, fx = 0, fy = 0, tx = 0, ty = 0;
	int32_t allow_diag = 0, pass_doors = 0, explored_only = 0, avoid_traps = 0;
	int32_t is_flying = 0, check_pit = 0, allow_ally = 0, player_fac = 0, max_depth = 1000;
	int32_t npc_mode = 0, is_swimming = 0;
	if (JS_ToInt32(ctx, &nx, argv[1]) < 0 || JS_ToInt32(ctx, &ny, argv[2]) < 0 ||
	    JS_ToInt32(ctx, &fx, argv[3]) < 0 || JS_ToInt32(ctx, &fy, argv[4]) < 0 ||
	    JS_ToInt32(ctx, &tx, argv[5]) < 0 || JS_ToInt32(ctx, &ty, argv[6]) < 0 ||
	    JS_ToInt32(ctx, &allow_diag, argv[7]) < 0 || JS_ToInt32(ctx, &pass_doors, argv[8]) < 0 ||
	    JS_ToInt32(ctx, &explored_only, argv[9]) < 0 || JS_ToInt32(ctx, &avoid_traps, argv[10]) < 0 ||
	    JS_ToInt32(ctx, &is_flying, argv[11]) < 0 || JS_ToInt32(ctx, &check_pit, argv[12]) < 0 ||
	    JS_ToInt32(ctx, &allow_ally, argv[13]) < 0 || JS_ToInt32(ctx, &player_fac, argv[14]) < 0 ||
	    JS_ToInt32(ctx, &max_depth, argv[15]) < 0)
		return JS_EXCEPTION;
	if (argc >= 18 && JS_ToInt32(ctx, &npc_mode, argv[17]) < 0) return JS_EXCEPTION;
	if (argc >= 19 && JS_ToInt32(ctx, &is_swimming, argv[18]) < 0) return JS_EXCEPTION;

	if (nx <= 0 || ny <= 0 || nx > RF3_SEARCH_MAX_DIM || ny > RF3_SEARCH_MAX_DIM ||
	    fx < 0 || fx >= nx || fy < 0 || fy >= ny ||
	    tx < 0 || tx >= nx || ty < 0 || ty >= ny) {
		s->stats.path_fallbacks++;
		return JS_UNDEFINED;
	}

	grid_ctx_t g;
	grid_init(&g, s, ctx, argv[0], nx, ny, is_flying != 0, player_fac,
	          argv[16], JS_UNDEFINED, JS_UNDEFINED, 0,
	          npc_mode != 0 && is_swimming != 0,
	          npc_mode != 0 && avoid_traps != 0);

	astar_opts_t o;
	o.allow_diag = allow_diag != 0;
	o.pass_doors = pass_doors != 0;
	o.explored_only = explored_only != 0;
	o.avoid_traps = avoid_traps != 0;
	o.check_pit = check_pit != 0;
	o.allow_ally = allow_ally != 0;
	o.max_depth = max_depth;
	o.npc_mode = npc_mode != 0;
	o.is_swimming = is_swimming != 0;

	int plen = 0;
	int found = run_astar(&g, &o, fx, fy, tx, ty, &plen);
	grid_release(&g);

	if (found < 0) return JS_EXCEPTION;
	if (found == 0) {
		s->stats.path_none++;
		return JS_NULL;
	}
	s->stats.path_found++;

	JSValue arr = JS_NewArray(ctx);
	if (JS_IsException(arr)) return JS_EXCEPTION;
	for (int i = 0; i < plen; i++) {
		int k = s->path_buf[i];
		JSValue pt = make_xy_obj(ctx, s, RF3_SEARCH_KX(k), RF3_SEARCH_KY(k));
		if (JS_IsException(pt)) { JS_FreeValue(ctx, arr); return JS_EXCEPTION; }
		if (JS_SetPropertyUint32(ctx, arr, (uint32_t)i, pt) < 0) {
			JS_FreeValue(ctx, arr);
			return JS_EXCEPTION;
		}
	}
	return arr;
}

static int cell_is_good(int fl, int x, int y, int pc_x, int pc_y, double min_range)
{
	if (!(fl & TF_EXPLORED) && (fl & TF_PASSABLE)) return 1;
	if (fl & TF_GOOD_BASE) return 1;
	if ((fl & TF_CRATE) && tile_dist(x - pc_x, y - pc_y) >= min_range) return 1;
	return 0;
}

typedef struct {
	int x, y;
	double dist;
} near_cand_t;

JSValue rf3_search_find_unexplored(rf3_search_t *s, JSContext *ctx, int argc, JSValueConst *argv)
{
	if (!s || argc < 17) return JS_UNDEFINED;
	s->stats.unexp_calls++;

	int32_t nx = 0, ny = 0, fx = 0, fy = 0, pcx = 0, pcy = 0;
	int32_t allow_diag = 0, unsafe_move = 0, is_flying = 0;
	int32_t pc_allow_diag = 0, pc_avoid_traps = 0, player_fac = 0;
	double min_range = 0.0;
	if (JS_ToInt32(ctx, &nx, argv[1]) < 0 || JS_ToInt32(ctx, &ny, argv[2]) < 0 ||
	    JS_ToInt32(ctx, &fx, argv[3]) < 0 || JS_ToInt32(ctx, &fy, argv[4]) < 0 ||
	    JS_ToInt32(ctx, &pcx, argv[5]) < 0 || JS_ToInt32(ctx, &pcy, argv[6]) < 0 ||
	    JS_ToInt32(ctx, &allow_diag, argv[7]) < 0 || JS_ToInt32(ctx, &unsafe_move, argv[8]) < 0 ||
	    JS_ToInt32(ctx, &is_flying, argv[9]) < 0 || JS_ToInt32(ctx, &pc_allow_diag, argv[10]) < 0 ||
	    JS_ToInt32(ctx, &pc_avoid_traps, argv[11]) < 0 ||
	    JS_ToFloat64(ctx, &min_range, argv[12]) < 0 ||
	    JS_ToInt32(ctx, &player_fac, argv[13]) < 0)
		return JS_EXCEPTION;

	if (nx <= 0 || ny <= 0 || nx > RF3_SEARCH_MAX_DIM || ny > RF3_SEARCH_MAX_DIM ||
	    fx < 0 || fx >= nx || fy < 0 || fy >= ny ||
	    pcx < 0 || pcx >= nx || pcy < 0 || pcy >= ny) {
		s->stats.unexp_fallbacks++;
		return JS_UNDEFINED;
	}

	grid_ctx_t g;
	grid_init(&g, s, ctx, argv[0], nx, ny, is_flying != 0, player_fac,
	          argv[14], argv[15], argv[16], 1, 0, 0);

	/* Step A: nearby (< 10) already-explored safe good tiles (items/shrooms/chests/crates). */
	near_cand_t cands[400];
	int nc = 0;
	int x0 = pcx - 9; if (x0 < 0) x0 = 0;
	int x1 = pcx + 9; if (x1 >= nx) x1 = nx - 1;
	int y0 = pcy - 9; if (y0 < 0) y0 = 0;
	int y1 = pcy + 9; if (y1 >= ny) y1 = ny - 1;
	for (int x = x0; x <= x1; x++) {
		for (int y = y0; y <= y1; y++) {
			int dx = x - pcx, dy = y - pcy;
			if (dx * dx + dy * dy >= 100) continue;
			int fl = eval_cell(&g, x, y);
			if (fl < 0) { grid_release(&g); return JS_EXCEPTION; }
			if ((fl & TF_EXPLORED) && (fl & TF_SAFE) && cell_is_good(fl, x, y, pcx, pcy, min_range)) {
				if (nc < 400) {
					cands[nc].x = x;
					cands[nc].y = y;
					cands[nc].dist = tile_dist(dx, dy);
					nc++;
				}
			}
		}
	}
	if (nc > 0) {
		/* Stable insertion sort by distance ascending (exact match to JS sort). */
		for (int i = 1; i < nc; i++) {
			near_cand_t cur = cands[i];
			int j = i;
			while (j > 0 && cands[j - 1].dist > cur.dist) {
				cands[j] = cands[j - 1];
				j--;
			}
			cands[j] = cur;
		}
		astar_opts_t po;
		po.allow_diag = pc_allow_diag != 0;
		po.pass_doors = 1;
		po.explored_only = 0;
		po.avoid_traps = pc_avoid_traps != 0;
		po.check_pit = 1;
		po.allow_ally = 1;
		po.max_depth = 1000;
		po.npc_mode = 0;
		po.is_swimming = 0;
		for (int i = 0; i < nc; i++) {
			int plen = 0;
			int found = run_astar(&g, &po, pcx, pcy, cands[i].x, cands[i].y, &plen);
			if (found < 0) { grid_release(&g); return JS_EXCEPTION; }
			if (found > 0) {
				grid_release(&g);
				s->stats.unexp_found++;
				return make_xy_obj(ctx, s, cands[i].x, cands[i].y);
			}
		}
	}

	/* Step B: BFS from (fx, fy) in exact upstream neighbor order. */
	if (++s->bfs_gen == 0u) {
		memset(s->bfs_stamp, 0, sizeof(s->bfs_stamp));
		s->bfs_gen = 1u;
	}
	uint32_t bgen = s->bfs_gen;
	int qh = 0, qt = 0;
	int fk = RF3_SEARCH_KEY(fx, fy);
	s->bfs_stamp[fk] = bgen;
	s->qx[qt] = (int16_t)fx;
	s->qy[qt] = (int16_t)fy;
	qt++;

	static const int dx8[8] = { 1, -1, 0, 0, 1, -1, 1, -1 };
	static const int dy8[8] = { 0, 0, 1, -1, -1, -1, 1, 1 };
	int ndirs = allow_diag ? 8 : 4;
	int near_x = -1, near_y = -1;

	while (qh < qt) {
		int cx = s->qx[qh], cy = s->qy[qh];
		qh++;

		for (int d = 0; d < ndirs; d++) {
			int tx = cx + dx8[d], ty = cy + dy8[d];
			if (tx < 0 || tx >= nx || ty < 0 || ty >= ny) continue;
			int tk = RF3_SEARCH_KEY(tx, ty);
			if (s->bfs_stamp[tk] == bgen) continue;

			int fl = eval_cell(&g, tx, ty);
			if (fl < 0) { grid_release(&g); return JS_EXCEPTION; }

			/* canWalk: !(isPit && !isFlying) */
			if ((fl & TF_PIT) && !g.is_flying) continue;
			/* isSafe || unsafeMove */
			if (!unsafe_move && !(fl & TF_SAFE)) continue;
			int good = cell_is_good(fl, tx, ty, pcx, pcy, min_range);
			if (!((fl & TF_PASSABLE) || (fl & TF_ALLY) || (fl & TF_DOOR_PASS) || good))
				continue;

			s->bfs_stamp[tk] = bgen;
			s->qx[qt] = (int16_t)tx;
			s->qy[qt] = (int16_t)ty;
			qt++;
			if (good) {
				near_x = tx;
				near_y = ty;
			}
		}
		if (near_x >= 0) break;
	}

	/* Step C: unsafeMove trim (pathfinding.js:115-131) */
	if (unsafe_move && near_x >= 0) {
		astar_opts_t uo;
		uo.allow_diag = allow_diag != 0;
		uo.pass_doors = 0;
		uo.explored_only = 0;
		uo.avoid_traps = 0;
		uo.check_pit = 0;
		uo.allow_ally = 0;
		uo.max_depth = 1000;
		uo.npc_mode = 0;
		uo.is_swimming = 0;
		int plen = 0;
		int found = run_astar(&g, &uo, fx, fy, near_x, near_y, &plen);
		if (found < 0) { grid_release(&g); return JS_EXCEPTION; }
		if (found > 0 && plen > 0) {
			int idx = -1;
			for (int i = 0; i < plen; i++) {
				int pk = s->path_buf[i];
				int fl = eval_cell(&g, RF3_SEARCH_KX(pk), RF3_SEARCH_KY(pk));
				if (fl < 0) { grid_release(&g); return JS_EXCEPTION; }
				if (!(fl & TF_SAFE)) { idx = i; break; }
			}
			if (idx >= 0 && idx + 1 < plen) {
				int next_k = s->path_buf[idx + 1];
				int fl = eval_cell(&g, RF3_SEARCH_KX(next_k), RF3_SEARCH_KY(next_k));
				if (fl < 0) { grid_release(&g); return JS_EXCEPTION; }
				if (fl & TF_SAFE) {
					near_x = RF3_SEARCH_KX(next_k);
					near_y = RF3_SEARCH_KY(next_k);
				} else {
					near_x = -1;
				}
			} else {
				near_x = -1;
			}
		} else {
			near_x = -1;
		}
	}

	grid_release(&g);
	if (near_x < 0) {
		s->stats.unexp_none++;
		return JS_NULL;
	}
	s->stats.unexp_found++;
	return make_xy_obj(ctx, s, near_x, near_y);
}

const rf3_search_stats_t *rf3_search_stats(const rf3_search_t *s)
{
	return s ? &s->stats : NULL;
}
