#include "rf3_world.h"
#include "rf3_walk.h"
#include <ctype.h>
#include <stdlib.h>
#include <string.h>

#define RF3_WORLD_MAX_DIM   64
#define RF3_WORLD_SHIFT     6
#define RF3_WORLD_MASK      (RF3_WORLD_MAX_DIM - 1)
#define RF3_WORLD_MAX_TILES (RF3_WORLD_MAX_DIM * RF3_WORLD_MAX_DIM)
#define RF3_WORLD_KEY(x, y) (((x) << RF3_WORLD_SHIFT) | (y))
#define RF3_WORLD_KX(k)     ((k) >> RF3_WORLD_SHIFT)
#define RF3_WORLD_KY(k)     ((k) & RF3_WORLD_MASK)
#define RF3_MM_STR_COUNT    23

struct rf3_world {
	/* Cached JSAtoms (all freed in rf3_world_destroy). */
	JSAtom a_tileMap, a_tileMapSprites, a_numTilesX, a_numTilesY;
	JSAtom a_pc, a_tileIndex, a_x, a_y, a_debugProperties, a_mapVisible;
	JSAtom a_losRays, a_length, a_objectFuncs, a_useDoor;
	JSAtom a_visible, a_explored, a_type, a_transparent, a_isTransparent;
	JSAtom a_cloud, a_object, a_item, a_character, a_isOpen, a_interactFunc;
	JSAtom a_color, a_colorMap, a_faction, a_showCharactersOnMap, a_isTelepathic;
	JSAtom a_hasKeenHearing, a_keenHearingRange, a_friendlyNPCNames;
	JSAtom a_tileTypes, a_objectTypes, a_crystalChestGroupIsOpen;
	JSAtom a_Water, a_Lava, a_ToxicWaste, a_Wall, a_CaveWall, a_HalfWall;
	JSAtom a_StoneDoor, a_UpStairs, a_DownStairs, a_CampFire;
	JSAtom a_HealthFountain, a_EnergyFountain, a_ExperienceFountain;
	JSAtom a_WellOfWishing, a_AttributeFountain, a_EnchantmentTable, a_TransferanceTable;
	JSAtom a_Portal, a_Chest, a_CrystalChest;
	JSAtom a_passable, a_isPassable, a_isPit, a_isFull, a_religion, a_groupId, a_name;
	JSAtom a_frame, a_isSolidWall, a_isClosed, a_area, a_isHidden;
	JSAtom a_sprite, a_parent, a_key, a_objectSpritesGroup, a_tileMapSpritesGroup;

	/* Pre-baked flat LoS rays (re-baked if rays array identity/length changes). */
	const void *rays_ptr;
	const void *ray0_ptr;
	uint32_t rays_len;
	int8_t *ray_dx;
	int8_t *ray_dy;
	int32_t *ray_off;
	int16_t *ray_cnt;
	uint32_t ray_total_pts;

	/* Per-call LoS scratch arrays (all JSValues freed before rf3_world_los returns). */
	JSValue los_tiles[RF3_WORLD_MAX_TILES];
	uint8_t los_loaded[RF3_WORLD_MAX_TILES];
	uint8_t los_old_vis[RF3_WORLD_MAX_TILES];
	uint8_t los_new_vis[RF3_WORLD_MAX_TILES];
	uint8_t los_transp[RF3_WORLD_MAX_TILES];   /* 0=unknown, 1=opaque, 2=transparent */
	uint8_t los_exp[RF3_WORLD_MAX_TILES];      /* 0=unknown, 1=unexplored, 2=explored/queued */
	uint16_t los_touched[RF3_WORLD_MAX_TILES];
	int32_t los_new_exp_xy[RF3_WORLD_MAX_TILES * 2];

	/* Minimap per-cell diff cache (pure C values, zero retained JSValues). */
	const void *mm_uimap_ptr;
	const void *mm_cm_ptr;
	int mm_max_x;
	int mm_max_y;
	int mm_valid;
	uint8_t mm_code[RF3_WORLD_MAX_TILES];
	uint32_t mm_rgba[RF3_WORLD_MAX_TILES];
	uint8_t mm_outline[RF3_WORLD_MAX_TILES];

	/* M88: Pre-interned immutable JS strings (avoid per-cell JS_NewString heap churn). */
	JSValue mm_str_vals[RF3_MM_STR_COUNT];
	JSValue s_MapTileset;
	JSValue s_DarkMapTileset;

	rf3_world_stats_t stats;
};

static int same_js_obj(JSValueConst a, JSValueConst b)
{
	return JS_IsObject(a) && JS_IsObject(b) && JS_VALUE_GET_PTR(a) == JS_VALUE_GET_PTR(b);
}

static int get_i32_prop(JSContext *ctx, JSValueConst obj, JSAtom atom, int32_t *out)
{
	JSValue v = JS_GetProperty(ctx, obj, atom);
	if (JS_IsException(v)) return -1;
	int r = JS_ToInt32(ctx, out, v);
	JS_FreeValue(ctx, v);
	return r < 0 ? -1 : 0;
}

static int get_bool_prop(JSContext *ctx, JSValueConst obj, JSAtom atom, int *out)
{
	JSValue v = JS_GetProperty(ctx, obj, atom);
	if (JS_IsException(v)) return -1;
	int b = JS_ToBool(ctx, v);
	JS_FreeValue(ctx, v);
	if (b < 0) return -1;
	*out = b;
	return 0;
}

static const char *const k_mm_str[RF3_MM_STR_COUNT] = {
	"rgb(0,0,0)",        /* MM_BLACK */
	"rgb(0,255,0)",      /* MM_PC */
	"rgb(255,0,0)",      /* MM_HOSTILE */
	"rgb(96,96,96)",     /* MM_WALL */
	"rgb(255,110,20)",   /* MM_FRIENDLY */
	"rgb(65,40,200)",    /* MM_WATER */
	"rgb(200, 24, 24)",  /* MM_LAVA */
	"#51af12",           /* MM_TOXIC */
	"#b62828",           /* MM_STONE_DOOR */
	"rgb(140,90,34)",    /* MM_DOOR */
	"rgb(0,255,255)",    /* MM_UP_STAIRS */
	"rgb(255,0,255)",    /* MM_DOWN_STAIRS */
	"rgb(255,0,0)",      /* MM_CAMPFIRE */
	"rgb(100,243,4)",    /* MM_HEALTH_F */
	"rgb(166,40,214)",   /* MM_ENERGY_F */
	"rgb(255,255,0)",    /* MM_YELLOW */
	"#639bff",           /* MM_WELL */
	"#ea323c",           /* MM_ATTR_F */
	"#8b9bb4",           /* MM_ENCH */
	"#feae34",           /* MM_TRANS */
	"#8be9ff",           /* MM_PORTAL */
	"rgb(32,32,32)",     /* MM_PIT */
	"rgb(180,180,180)"   /* MM_FLOOR */
};

rf3_world_t *rf3_world_create(JSContext *ctx)
{
	rf3_world_t *w = (rf3_world_t *)calloc(1, sizeof(*w));
	if (!w) return NULL;
	for (int i = 0; i < RF3_MM_STR_COUNT; i++) w->mm_str_vals[i] = JS_UNDEFINED;
	w->s_MapTileset = JS_UNDEFINED;
	w->s_DarkMapTileset = JS_UNDEFINED;
#define INIT_A(f, s) do { \
	w->f = JS_NewAtom(ctx, s); \
	if (w->f == JS_ATOM_NULL) { rf3_world_destroy(w, ctx); return NULL; } \
} while (0)
	INIT_A(a_tileMap, "tileMap");
	INIT_A(a_tileMapSprites, "tileMapSprites");
	INIT_A(a_numTilesX, "numTilesX");
	INIT_A(a_numTilesY, "numTilesY");
	INIT_A(a_pc, "pc");
	INIT_A(a_tileIndex, "tileIndex");
	INIT_A(a_x, "x");
	INIT_A(a_y, "y");
	INIT_A(a_debugProperties, "debugProperties");
	INIT_A(a_mapVisible, "mapVisible");
	INIT_A(a_losRays, "losRays");
	INIT_A(a_length, "length");
	INIT_A(a_objectFuncs, "objectFuncs");
	INIT_A(a_useDoor, "useDoor");
	INIT_A(a_visible, "visible");
	INIT_A(a_explored, "explored");
	INIT_A(a_type, "type");
	INIT_A(a_transparent, "transparent");
	INIT_A(a_isTransparent, "isTransparent");
	INIT_A(a_cloud, "cloud");
	INIT_A(a_object, "object");
	INIT_A(a_item, "item");
	INIT_A(a_character, "character");
	INIT_A(a_isOpen, "isOpen");
	INIT_A(a_interactFunc, "interactFunc");
	INIT_A(a_color, "color");
	INIT_A(a_colorMap, "colorMap");
	INIT_A(a_faction, "faction");
	INIT_A(a_showCharactersOnMap, "showCharactersOnMap");
	INIT_A(a_isTelepathic, "isTelepathic");
	INIT_A(a_hasKeenHearing, "hasKeenHearing");
	INIT_A(a_keenHearingRange, "keenHearingRange");
	INIT_A(a_friendlyNPCNames, "friendlyNPCNames");
	INIT_A(a_tileTypes, "tileTypes");
	INIT_A(a_objectTypes, "objectTypes");
	INIT_A(a_crystalChestGroupIsOpen, "crystalChestGroupIsOpen");
	INIT_A(a_Water, "Water");
	INIT_A(a_Lava, "Lava");
	INIT_A(a_ToxicWaste, "ToxicWaste");
	INIT_A(a_Wall, "Wall");
	INIT_A(a_CaveWall, "CaveWall");
	INIT_A(a_HalfWall, "HalfWall");
	INIT_A(a_StoneDoor, "StoneDoor");
	INIT_A(a_UpStairs, "UpStairs");
	INIT_A(a_DownStairs, "DownStairs");
	INIT_A(a_CampFire, "CampFire");
	INIT_A(a_HealthFountain, "HealthFountain");
	INIT_A(a_EnergyFountain, "EnergyFountain");
	INIT_A(a_ExperienceFountain, "ExperienceFountain");
	INIT_A(a_WellOfWishing, "WellOfWishing");
	INIT_A(a_AttributeFountain, "AttributeFountain");
	INIT_A(a_EnchantmentTable, "EnchantmentTable");
	INIT_A(a_TransferanceTable, "TransferanceTable");
	INIT_A(a_Portal, "Portal");
	INIT_A(a_Chest, "Chest");
	INIT_A(a_CrystalChest, "CrystalChest");
	INIT_A(a_passable, "passable");
	INIT_A(a_isPassable, "isPassable");
	INIT_A(a_isPit, "isPit");
	INIT_A(a_isFull, "isFull");
	INIT_A(a_religion, "religion");
	INIT_A(a_groupId, "groupId");
	INIT_A(a_name, "name");
	INIT_A(a_frame, "frame");
	INIT_A(a_isSolidWall, "isSolidWall");
	INIT_A(a_isClosed, "isClosed");
	INIT_A(a_area, "area");
	INIT_A(a_isHidden, "isHidden");
	INIT_A(a_sprite, "sprite");
	INIT_A(a_parent, "parent");
	INIT_A(a_key, "key");
	INIT_A(a_objectSpritesGroup, "objectSpritesGroup");
	INIT_A(a_tileMapSpritesGroup, "tileMapSpritesGroup");
#undef INIT_A
	for (int i = 0; i < RF3_MM_STR_COUNT; i++) {
		w->mm_str_vals[i] = JS_NewString(ctx, k_mm_str[i]);
		if (JS_IsException(w->mm_str_vals[i])) {
			w->mm_str_vals[i] = JS_UNDEFINED;
			rf3_world_destroy(w, ctx);
			return NULL;
		}
	}
	w->s_MapTileset = JS_NewString(ctx, "MapTileset");
	w->s_DarkMapTileset = JS_NewString(ctx, "DarkMapTileset");
	if (JS_IsException(w->s_MapTileset) || JS_IsException(w->s_DarkMapTileset)) {
		if (JS_IsException(w->s_MapTileset)) w->s_MapTileset = JS_UNDEFINED;
		if (JS_IsException(w->s_DarkMapTileset)) w->s_DarkMapTileset = JS_UNDEFINED;
		rf3_world_destroy(w, ctx);
		return NULL;
	}
	return w;
}

void rf3_world_destroy(rf3_world_t *w, JSContext *ctx)
{
	if (!w) return;
	for (int i = 0; i < RF3_MM_STR_COUNT; i++) JS_FreeValue(ctx, w->mm_str_vals[i]);
	JS_FreeValue(ctx, w->s_MapTileset);
	JS_FreeValue(ctx, w->s_DarkMapTileset);
#define FREE_A(f) do { if (w->f != JS_ATOM_NULL) JS_FreeAtom(ctx, w->f); } while (0)
	FREE_A(a_tileMap); FREE_A(a_tileMapSprites); FREE_A(a_numTilesX); FREE_A(a_numTilesY);
	FREE_A(a_pc); FREE_A(a_tileIndex); FREE_A(a_x); FREE_A(a_y);
	FREE_A(a_debugProperties); FREE_A(a_mapVisible);
	FREE_A(a_losRays); FREE_A(a_length); FREE_A(a_objectFuncs); FREE_A(a_useDoor);
	FREE_A(a_visible); FREE_A(a_explored); FREE_A(a_type); FREE_A(a_transparent); FREE_A(a_isTransparent);
	FREE_A(a_cloud); FREE_A(a_object); FREE_A(a_item); FREE_A(a_character);
	FREE_A(a_isOpen); FREE_A(a_interactFunc);
	FREE_A(a_color); FREE_A(a_colorMap); FREE_A(a_faction); FREE_A(a_showCharactersOnMap); FREE_A(a_isTelepathic);
	FREE_A(a_hasKeenHearing); FREE_A(a_keenHearingRange); FREE_A(a_friendlyNPCNames);
	FREE_A(a_tileTypes); FREE_A(a_objectTypes); FREE_A(a_crystalChestGroupIsOpen);
	FREE_A(a_Water); FREE_A(a_Lava); FREE_A(a_ToxicWaste); FREE_A(a_Wall); FREE_A(a_CaveWall); FREE_A(a_HalfWall);
	FREE_A(a_StoneDoor); FREE_A(a_UpStairs); FREE_A(a_DownStairs); FREE_A(a_CampFire);
	FREE_A(a_HealthFountain); FREE_A(a_EnergyFountain); FREE_A(a_ExperienceFountain);
	FREE_A(a_WellOfWishing); FREE_A(a_AttributeFountain); FREE_A(a_EnchantmentTable); FREE_A(a_TransferanceTable);
	FREE_A(a_Portal); FREE_A(a_Chest); FREE_A(a_CrystalChest);
	FREE_A(a_passable); FREE_A(a_isPassable); FREE_A(a_isPit); FREE_A(a_isFull);
	FREE_A(a_religion); FREE_A(a_groupId); FREE_A(a_name);
	FREE_A(a_frame); FREE_A(a_isSolidWall); FREE_A(a_isClosed); FREE_A(a_area); FREE_A(a_isHidden);
	FREE_A(a_sprite); FREE_A(a_parent); FREE_A(a_key);
	FREE_A(a_objectSpritesGroup); FREE_A(a_tileMapSpritesGroup);
#undef FREE_A
	free(w->ray_dx);
	free(w->ray_dy);
	free(w->ray_off);
	free(w->ray_cnt);
	free(w);
}

const rf3_world_stats_t *rf3_world_stats(const rf3_world_t *w)
{
	return w ? &w->stats : NULL;
}

/* ============================================================================
 * KERNEL 1: Native C Line-of-Sight (`rf3_world_los`)
 * ============================================================================ */

static int bake_rays(rf3_world_t *w, JSContext *ctx, JSValueConst rays)
{
	if (!JS_IsArray(rays)) return RF3_WORLD_FALLBACK;
	int32_t nr = 0;
	if (get_i32_prop(ctx, rays, w->a_length, &nr) < 0) return RF3_WORLD_EXCEPTION;
	if (nr <= 0 || nr > 4096) return RF3_WORLD_FALLBACK;

	JSValue r0 = JS_GetPropertyUint32(ctx, rays, 0);
	if (JS_IsException(r0)) return RF3_WORLD_EXCEPTION;
	const void *r0p = JS_IsObject(r0) ? JS_VALUE_GET_PTR(r0) : NULL;
	JS_FreeValue(ctx, r0);

	const void *rp = JS_VALUE_GET_PTR(rays);
	if (w->ray_dx && w->rays_ptr == rp && w->ray0_ptr == r0p && w->rays_len == (uint32_t)nr)
		return 0;

	/* First pass: count total ray steps */
	uint32_t total = 0;
	int32_t *off = (int32_t *)malloc((size_t)nr * sizeof(int32_t));
	int16_t *cnt = (int16_t *)malloc((size_t)nr * sizeof(int16_t));
	if (!off || !cnt) { free(off); free(cnt); return RF3_WORLD_FALLBACK; }

	for (int32_t r = 0; r < nr; r++) {
		JSValue ray = JS_GetPropertyUint32(ctx, rays, (uint32_t)r);
		if (JS_IsException(ray)) { free(off); free(cnt); return RF3_WORLD_EXCEPTION; }
		int32_t rl = 0;
		if (!JS_IsArray(ray) || get_i32_prop(ctx, ray, w->a_length, &rl) < 0) {
			JS_FreeValue(ctx, ray); free(off); free(cnt);
			return JS_HasException(ctx) ? RF3_WORLD_EXCEPTION : RF3_WORLD_FALLBACK;
		}
		JS_FreeValue(ctx, ray);
		if (rl < 0 || rl > 1024 || total + (uint32_t)rl > 65536u) {
			free(off); free(cnt); return RF3_WORLD_FALLBACK;
		}
		off[r] = (int32_t)total;
		cnt[r] = (int16_t)rl;
		total += (uint32_t)rl;
	}

	int8_t *dx = (int8_t *)malloc(total > 0 ? total : 1);
	int8_t *dy = (int8_t *)malloc(total > 0 ? total : 1);
	if (!dx || !dy) { free(off); free(cnt); free(dx); free(dy); return RF3_WORLD_FALLBACK; }

	uint32_t pos = 0;
	for (int32_t r = 0; r < nr; r++) {
		JSValue ray = JS_GetPropertyUint32(ctx, rays, (uint32_t)r);
		if (JS_IsException(ray)) { free(off); free(cnt); free(dx); free(dy); return RF3_WORLD_EXCEPTION; }
		int32_t rl = cnt[r];
		for (int32_t i = 0; i < rl; i++) {
			JSValue pt = JS_GetPropertyUint32(ctx, ray, (uint32_t)i);
			if (JS_IsException(pt)) { JS_FreeValue(ctx, ray); free(off); free(cnt); free(dx); free(dy); return RF3_WORLD_EXCEPTION; }
			int32_t vx = 0, vy = 0;
			int err = (!JS_IsObject(pt) || get_i32_prop(ctx, pt, w->a_x, &vx) < 0 || get_i32_prop(ctx, pt, w->a_y, &vy) < 0);
			JS_FreeValue(ctx, pt);
			if (err || vx < -127 || vx > 127 || vy < -127 || vy > 127) {
				JS_FreeValue(ctx, ray); free(off); free(cnt); free(dx); free(dy);
				return JS_HasException(ctx) ? RF3_WORLD_EXCEPTION : RF3_WORLD_FALLBACK;
			}
			dx[pos] = (int8_t)vx;
			dy[pos] = (int8_t)vy;
			pos++;
		}
		JS_FreeValue(ctx, ray);
	}

	free(w->ray_dx); free(w->ray_dy); free(w->ray_off); free(w->ray_cnt);
	w->ray_dx = dx;
	w->ray_dy = dy;
	w->ray_off = off;
	w->ray_cnt = cnt;
	w->rays_ptr = rp;
	w->ray0_ptr = r0p;
	w->rays_len = (uint32_t)nr;
	w->ray_total_pts = total;
	return 0;
}

typedef struct {
	rf3_world_t *w;
	JSContext *ctx;
	JSValueConst tm;
	JSValue *cols;
	uint8_t *col_loaded;
	JSValueConst use_door;
	int nx, ny;
	size_t touched_n;
	size_t new_exp_n;
	int status; /* 0=ok, RF3_WORLD_FALLBACK, RF3_WORLD_EXCEPTION */
} los_run_t;

static int los_load_tile(los_run_t *lr, int x, int y)
{
	rf3_world_t *w = lr->w;
	int idx = RF3_WORLD_KEY(x, y);
	if (w->los_loaded[idx]) return 0;
	if (!lr->col_loaded[x]) {
		JSValue c = JS_GetPropertyUint32(lr->ctx, lr->tm, (uint32_t)x);
		if (JS_IsException(c)) { lr->status = RF3_WORLD_EXCEPTION; return -1; }
		if (!JS_IsArray(c)) { JS_FreeValue(lr->ctx, c); lr->status = RF3_WORLD_FALLBACK; return -1; }
		lr->cols[x] = c;
		lr->col_loaded[x] = 1;
	}
	JSValue tile = JS_GetPropertyUint32(lr->ctx, lr->cols[x], (uint32_t)y);
	if (JS_IsException(tile)) { lr->status = RF3_WORLD_EXCEPTION; return -1; }
	if (!JS_IsObject(tile)) { JS_FreeValue(lr->ctx, tile); lr->status = RF3_WORLD_FALLBACK; return -1; }
	int vis = 0;
	if (get_bool_prop(lr->ctx, tile, w->a_visible, &vis) < 0) {
		JS_FreeValue(lr->ctx, tile); lr->status = RF3_WORLD_EXCEPTION; return -1;
	}
	w->los_tiles[idx] = tile;
	w->los_loaded[idx] = 1;
	w->los_old_vis[idx] = (uint8_t)(vis ? 1 : 0);
	w->los_new_vis[idx] = w->los_old_vis[idx];
	w->los_touched[lr->touched_n++] = (uint16_t)idx;
	w->stats.los_tiles_loaded++;
	return 0;
}

static int los_is_transparent(los_run_t *lr, int x, int y)
{
	rf3_world_t *w = lr->w;
	int idx = RF3_WORLD_KEY(x, y);
	if (w->los_transp[idx] != 0) return w->los_transp[idx] == 2;
	if (los_load_tile(lr, x, y) < 0) return 0;
	JSValueConst tile = w->los_tiles[idx];

	JSValue type = JS_GetProperty(lr->ctx, tile, w->a_type);
	if (JS_IsException(type)) { lr->status = RF3_WORLD_EXCEPTION; return 0; }
	if (!JS_IsObject(type)) { JS_FreeValue(lr->ctx, type); lr->status = RF3_WORLD_FALLBACK; return 0; }
	int t_tr = 0;
	if (get_bool_prop(lr->ctx, type, w->a_transparent, &t_tr) < 0) {
		JS_FreeValue(lr->ctx, type); lr->status = RF3_WORLD_EXCEPTION; return 0;
	}
	JS_FreeValue(lr->ctx, type);
	if (!t_tr) { w->los_transp[idx] = 1; return 0; }

	JSValue cloud = JS_GetProperty(lr->ctx, tile, w->a_cloud);
	if (JS_IsException(cloud)) { lr->status = RF3_WORLD_EXCEPTION; return 0; }
	if (JS_IsObject(cloud)) {
		int c_tr = 0;
		if (get_bool_prop(lr->ctx, cloud, w->a_isTransparent, &c_tr) < 0) {
			JS_FreeValue(lr->ctx, cloud); lr->status = RF3_WORLD_EXCEPTION; return 0;
		}
		JS_FreeValue(lr->ctx, cloud);
		if (!c_tr) { w->los_transp[idx] = 1; return 0; }
	} else {
		JS_FreeValue(lr->ctx, cloud);
	}

	JSValue obj = JS_GetProperty(lr->ctx, tile, w->a_object);
	if (JS_IsException(obj)) { lr->status = RF3_WORLD_EXCEPTION; return 0; }
	if (JS_IsObject(obj)) {
		JSValue otype = JS_GetProperty(lr->ctx, obj, w->a_type);
		if (JS_IsException(otype)) { JS_FreeValue(lr->ctx, obj); lr->status = RF3_WORLD_EXCEPTION; return 0; }
		int o_tr = 0;
		if (JS_IsObject(otype)) {
			if (get_bool_prop(lr->ctx, otype, w->a_isTransparent, &o_tr) < 0) {
				JS_FreeValue(lr->ctx, otype); JS_FreeValue(lr->ctx, obj);
				lr->status = RF3_WORLD_EXCEPTION; return 0;
			}
			if (!o_tr) {
				int is_open = 0;
				if (get_bool_prop(lr->ctx, obj, w->a_isOpen, &is_open) < 0) {
					JS_FreeValue(lr->ctx, otype); JS_FreeValue(lr->ctx, obj);
					lr->status = RF3_WORLD_EXCEPTION; return 0;
				}
				if (is_open) {
					JSValue ifn = JS_GetProperty(lr->ctx, otype, w->a_interactFunc);
					if (JS_IsException(ifn)) {
						JS_FreeValue(lr->ctx, otype); JS_FreeValue(lr->ctx, obj);
						lr->status = RF3_WORLD_EXCEPTION; return 0;
					}
					if (same_js_obj(ifn, lr->use_door)) o_tr = 1;
					JS_FreeValue(lr->ctx, ifn);
				}
			}
		}
		JS_FreeValue(lr->ctx, otype);
		JS_FreeValue(lr->ctx, obj);
		if (!o_tr) { w->los_transp[idx] = 1; return 0; }
	} else {
		JS_FreeValue(lr->ctx, obj);
	}

	w->los_transp[idx] = 2;
	return 1;
}

static void los_mark_vis(los_run_t *lr, int x, int y)
{
	rf3_world_t *w = lr->w;
	int idx = RF3_WORLD_KEY(x, y);
	if (los_load_tile(lr, x, y) < 0) return;
	w->los_new_vis[idx] = 1;
	if (w->los_exp[idx] == 0) {
		int exp = 0;
		if (get_bool_prop(lr->ctx, w->los_tiles[idx], w->a_explored, &exp) < 0) {
			lr->status = RF3_WORLD_EXCEPTION;
			return;
		}
		w->los_exp[idx] = (uint8_t)(exp ? 2 : 1);
	}
	if (w->los_exp[idx] == 1) {
		w->los_exp[idx] = 2;
		w->los_new_exp_xy[lr->new_exp_n * 2] = x;
		w->los_new_exp_xy[lr->new_exp_n * 2 + 1] = y;
		lr->new_exp_n++;
	}
}

JSValue rf3_world_los(rf3_world_t *w, JSContext *ctx, JSValueConst gs,
                      int los_distance, int force_refresh, int32_t box_out[4])
{
	if (box_out) { box_out[0] = 9999; box_out[1] = 9999; box_out[2] = -1; box_out[3] = -1; }
	if (!w || !ctx || !JS_IsObject(gs)) return JS_UNDEFINED;
	w->stats.los_calls++;

	int32_t nx = 0, ny = 0;
	if (get_i32_prop(ctx, gs, w->a_numTilesX, &nx) < 0 ||
	    get_i32_prop(ctx, gs, w->a_numTilesY, &ny) < 0)
		return JS_EXCEPTION;
	if (nx <= 0 || ny <= 0 || nx > RF3_WORLD_MAX_DIM || ny > RF3_WORLD_MAX_DIM) {
		w->stats.los_fallbacks++;
		return JS_UNDEFINED;
	}

	JSValue tm = JS_GetProperty(ctx, gs, w->a_tileMap);
	JSValue pc = JS_GetProperty(ctx, gs, w->a_pc);
	JSValue dbg = JS_GetProperty(ctx, gs, w->a_debugProperties);
	JSValue rays = JS_GetProperty(ctx, gs, w->a_losRays);
	JSValue ofuncs = JS_GetProperty(ctx, gs, w->a_objectFuncs);
	JSValue pc_ti = JS_UNDEFINED, use_door = JS_UNDEFINED;
	JSValue cols[RF3_WORLD_MAX_DIM];
	uint8_t col_loaded[RF3_WORLD_MAX_DIM];
	memset(col_loaded, 0, sizeof(col_loaded));
	JSValue ret = JS_UNDEFINED;

	if (JS_IsException(tm) || JS_IsException(pc) || JS_IsException(dbg) ||
	    JS_IsException(rays) || JS_IsException(ofuncs)) {
		ret = JS_EXCEPTION;
		goto cleanup_outer;
	}
	if (!JS_IsArray(tm) || !JS_IsObject(pc) || !JS_IsObject(dbg) || !JS_IsObject(ofuncs)) {
		w->stats.los_fallbacks++;
		goto cleanup_outer;
	}

	{
		int br = bake_rays(w, ctx, rays);
		if (br == RF3_WORLD_EXCEPTION) { ret = JS_EXCEPTION; goto cleanup_outer; }
		if (br != 0) { w->stats.los_fallbacks++; goto cleanup_outer; }
	}

	pc_ti = JS_GetProperty(ctx, pc, w->a_tileIndex);
	use_door = JS_GetProperty(ctx, ofuncs, w->a_useDoor);
	if (JS_IsException(pc_ti) || JS_IsException(use_door)) { ret = JS_EXCEPTION; goto cleanup_outer; }
	if (!JS_IsObject(pc_ti)) { w->stats.los_fallbacks++; goto cleanup_outer; }

	int32_t px = 0, py = 0;
	int pv = 0;
	if (get_i32_prop(ctx, pc_ti, w->a_x, &px) < 0 ||
	    get_i32_prop(ctx, pc_ti, w->a_y, &py) < 0 ||
	    get_bool_prop(ctx, dbg, w->a_mapVisible, &pv) < 0) {
		ret = JS_EXCEPTION;
		goto cleanup_outer;
	}

	los_run_t lr;
	lr.w = w;
	lr.ctx = ctx;
	lr.tm = tm;
	lr.cols = cols;
	lr.col_loaded = col_loaded;
	lr.use_door = use_door;
	lr.nx = nx;
	lr.ny = ny;
	lr.touched_n = 0;
	lr.new_exp_n = 0;
	lr.status = 0;

	/* 1. Clear box */
	int x0 = 0, x1 = nx, y0 = 0, y1 = ny;
	if (!force_refresh) {
		x0 = px - los_distance - 3; if (x0 < 0) x0 = 0;
		x1 = px + los_distance + 4; if (x1 > nx) x1 = nx;
		y0 = py - los_distance - 1; if (y0 < 0) y0 = 0;
		y1 = py + los_distance + 2; if (y1 > ny) y1 = ny;
	}
	uint8_t pv_u = (uint8_t)(pv ? 1 : 0);
	for (int x = x0; x < x1 && lr.status == 0; x++) {
		for (int y = y0; y < y1; y++) {
			if (los_load_tile(&lr, x, y) < 0) break;
			w->los_new_vis[RF3_WORLD_KEY(x, y)] = pv_u;
		}
	}

	/* 2. 3x3 around player */
	for (int i = px - 1; i <= px + 1 && lr.status == 0; i++) {
		if (i < 0 || i >= nx) continue;
		for (int j = py - 1; j <= py + 1 && lr.status == 0; j++) {
			if (j < 0 || j >= ny) continue;
			los_mark_vis(&lr, i, j);
		}
	}

	/* 3. Rays */
	for (uint32_t r = 0; r < w->rays_len && lr.status == 0; r++) {
		int32_t off = w->ray_off[r];
		int32_t end = off + w->ray_cnt[r];
		for (int32_t s = off; s < end && lr.status == 0; s++) {
			int x = px + (int)w->ray_dx[s];
			int y = py + (int)w->ray_dy[s];
			if (x < 0 || x >= nx || y < 0 || y >= ny) break;
			if (!los_is_transparent(&lr, x, y)) break;
			los_mark_vis(&lr, x, y);
			for (int kx = x - 1; kx <= x + 1 && lr.status == 0; kx++) {
				if (kx < 0 || kx >= nx) continue;
				for (int ky = y - 1; ky <= y + 1 && lr.status == 0; ky++) {
					if (ky < 0 || ky >= ny) continue;
					if (!los_is_transparent(&lr, kx, ky)) {
						if (lr.status != 0) break;
						los_mark_vis(&lr, kx, ky);
					}
				}
			}
		}
	}

	/* 4. Commit changed tile.visible + compute tight dirty box + free temporary tiles */
	int bmin_x = 9999, bmin_y = 9999, bmax_x = -1, bmax_y = -1;
	if (lr.status == 0) {
		for (size_t k = 0; k < lr.touched_n; k++) {
			int idx = (int)w->los_touched[k];
			if (w->los_new_vis[idx] != w->los_old_vis[idx]) {
				if (JS_SetProperty(ctx, w->los_tiles[idx], w->a_visible,
				                   JS_NewBool(ctx, w->los_new_vis[idx])) < 0) {
					lr.status = RF3_WORLD_EXCEPTION;
					break;
				}
				w->stats.los_vis_writes++;
				int tx = RF3_WORLD_KX(idx), ty = RF3_WORLD_KY(idx);
				if (tx < bmin_x) bmin_x = tx;
				if (tx > bmax_x) bmax_x = tx;
				if (ty < bmin_y) bmin_y = ty;
				if (ty > bmax_y) bmax_y = ty;
			}
		}
		for (size_t k = 0; k < lr.new_exp_n; k++) {
			int tx = w->los_new_exp_xy[k * 2];
			int ty = w->los_new_exp_xy[k * 2 + 1];
			if (tx < bmin_x) bmin_x = tx;
			if (tx > bmax_x) bmax_x = tx;
			if (ty < bmin_y) bmin_y = ty;
			if (ty > bmax_y) bmax_y = ty;
		}
	}

	for (size_t k = 0; k < lr.touched_n; k++) {
		int idx = (int)w->los_touched[k];
		JS_FreeValue(ctx, w->los_tiles[idx]);
		w->los_tiles[idx] = JS_UNDEFINED;
		w->los_loaded[idx] = 0;
		w->los_transp[idx] = 0;
		w->los_exp[idx] = 0;
	}

	if (lr.status == RF3_WORLD_EXCEPTION) {
		ret = JS_EXCEPTION;
	} else if (lr.status == RF3_WORLD_FALLBACK) {
		w->stats.los_fallbacks++;
		ret = JS_UNDEFINED;
	} else {
		if (box_out) {
			if (force_refresh) {
				box_out[0] = 0; box_out[1] = 0; box_out[2] = nx - 1; box_out[3] = ny - 1;
			} else {
				box_out[0] = bmin_x; box_out[1] = bmin_y; box_out[2] = bmax_x; box_out[3] = bmax_y;
			}
		}
		w->stats.los_new_explored += lr.new_exp_n;
		if (lr.new_exp_n == 0) {
			ret = JS_NULL;
		} else {
			JSValue arr = JS_NewArray(ctx);
			if (JS_IsException(arr)) {
				ret = JS_EXCEPTION;
			} else {
				int err = 0;
				for (size_t k = 0; k < lr.new_exp_n * 2; k++) {
					if (JS_SetPropertyUint32(ctx, arr, (uint32_t)k,
					                         JS_NewInt32(ctx, w->los_new_exp_xy[k])) < 0) {
						err = 1;
						break;
					}
				}
				if (err) { JS_FreeValue(ctx, arr); ret = JS_EXCEPTION; }
				else ret = arr;
			}
		}
	}

cleanup_outer:
	for (int x = 0; x < nx; x++) {
		if (col_loaded[x]) JS_FreeValue(ctx, cols[x]);
	}
	JS_FreeValue(ctx, use_door);
	JS_FreeValue(ctx, pc_ti);
	JS_FreeValue(ctx, ofuncs);
	JS_FreeValue(ctx, rays);
	JS_FreeValue(ctx, dbg);
	JS_FreeValue(ctx, pc);
	JS_FreeValue(ctx, tm);
	return ret;
}

/* ============================================================================
 * KERNEL 2: Native C Minimap Refresh + Direct RGBA Pixel Fill (`rf3_world_minimap`)
 * ============================================================================ */

enum {
	MM_BLACK = 0,
	MM_PC,
	MM_HOSTILE,
	MM_WALL,
	MM_FRIENDLY,
	MM_WATER,
	MM_LAVA,
	MM_TOXIC,
	MM_STONE_DOOR,
	MM_DOOR,
	MM_UP_STAIRS,
	MM_DOWN_STAIRS,
	MM_CAMPFIRE,
	MM_HEALTH_F,
	MM_ENERGY_F,
	MM_YELLOW,
	MM_WELL,
	MM_ATTR_F,
	MM_ENCH,
	MM_TRANS,
	MM_PORTAL,
	MM_PIT,
	MM_FLOOR,
	MM_CUSTOM = 255
};

/* Packed RGBA bytes in little-endian memory order (p[0]=R, p[1]=G, p[2]=B, p[3]=255). */
#define MM_RGBA(r, g, b) ((uint32_t)(r) | ((uint32_t)(g) << 8) | ((uint32_t)(b) << 16) | (0xffu << 24))

static const uint32_t k_mm_rgba[] = {
	MM_RGBA(0, 0, 0),
	MM_RGBA(0, 255, 0),
	MM_RGBA(255, 0, 0),
	MM_RGBA(96, 96, 96),
	MM_RGBA(255, 110, 20),
	MM_RGBA(65, 40, 200),
	MM_RGBA(200, 24, 24),
	MM_RGBA(0x51, 0xaf, 0x12),
	MM_RGBA(0xb6, 0x28, 0x28),
	MM_RGBA(140, 90, 34),
	MM_RGBA(0, 255, 255),
	MM_RGBA(255, 0, 255),
	MM_RGBA(255, 0, 0),
	MM_RGBA(100, 243, 4),
	MM_RGBA(166, 40, 214),
	MM_RGBA(255, 255, 0),
	MM_RGBA(0x63, 0x9b, 0xff),
	MM_RGBA(0xea, 0x32, 0x3c),
	MM_RGBA(0x8b, 0x9b, 0xb4),
	MM_RGBA(0xfe, 0xae, 0x34),
	MM_RGBA(0x8b, 0xe9, 0xff),
	MM_RGBA(32, 32, 32),
	MM_RGBA(180, 180, 180)
};

static int hex_nibble(char c)
{
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'a' && c <= 'f') return c - 'a' + 10;
	if (c >= 'A' && c <= 'F') return c - 'A' + 10;
	return -1;
}

static int parse_css_color(const char *s, uint32_t *out_rgba)
{
	if (!s || !s[0]) return 0;
	while (*s == ' ') s++;
	if (s[0] == '#' && strlen(s) >= 7) {
		int h0 = hex_nibble(s[1]), h1 = hex_nibble(s[2]);
		int h2 = hex_nibble(s[3]), h3 = hex_nibble(s[4]);
		int h4 = hex_nibble(s[5]), h5 = hex_nibble(s[6]);
		if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0 || h4 < 0 || h5 < 0) return 0;
		*out_rgba = MM_RGBA((h0 << 4) | h1, (h2 << 4) | h3, (h4 << 4) | h5);
		return 1;
	}
	if (s[0] == 'r' && s[1] == 'g' && s[2] == 'b' && s[3] == '(') {
		int vals[3] = {0, 0, 0};
		const char *p = s + 4;
		for (int k = 0; k < 3; k++) {
			while (*p == ' ') p++;
			if (!isdigit((unsigned char)*p)) return 0;
			int v = 0;
			while (isdigit((unsigned char)*p)) { v = v * 10 + (*p - '0'); p++; }
			if (v < 0) v = 0;
			if (v > 255) v = 255;
			vals[k] = v;
			while (*p == ' ') p++;
			if (k < 2) { if (*p != ',') return 0; p++; }
		}
		if (*p != ')') return 0;
		*out_rgba = MM_RGBA(vals[0], vals[1], vals[2]);
		return 1;
	}
	return 0;
}

static void mm_fill_cell(uint8_t *bmp_px, int bmp_w, int bmp_h,
                         int px, int py, int tile_size,
                         uint32_t rgba, int outline, uint8_t *dirty_rows)
{
	uint8_t r = (uint8_t)(rgba & 0xffu);
	uint8_t g = (uint8_t)((rgba >> 8) & 0xffu);
	uint8_t b = (uint8_t)((rgba >> 16) & 0xffu);
	uint8_t a = (uint8_t)((rgba >> 24) & 0xffu);
	int y_end = py + tile_size;
	int x_end = px + tile_size;
	if (py < 0) py = 0;
	if (y_end > bmp_h) y_end = bmp_h;
	if (px < 0) px = 0;
	if (x_end > bmp_w) x_end = bmp_w;
	if (py >= y_end || px >= x_end) return;

	if (!outline || tile_size <= 2) {
		for (int y = py; y < y_end; y++) {
			uint8_t *row = bmp_px + ((size_t)y * (size_t)bmp_w + (size_t)px) * 4;
			for (int x = px; x < x_end; x++, row += 4) {
				row[0] = r; row[1] = g; row[2] = b; row[3] = a;
			}
			if (dirty_rows) dirty_rows[y] = 1;
		}
	} else {
		int y_inner0 = py + 1, y_inner1 = y_end - 1;
		int x_inner0 = px + 1, x_inner1 = x_end - 1;
		for (int y = py; y < y_end; y++) {
			uint8_t *row = bmp_px + ((size_t)y * (size_t)bmp_w + (size_t)px) * 4;
			if (y < y_inner0 || y >= y_inner1) {
				for (int x = px; x < x_end; x++, row += 4) {
					row[0] = 0; row[1] = 0; row[2] = 0; row[3] = 255;
				}
			} else {
				for (int x = px; x < x_end; x++, row += 4) {
					if (x < x_inner0 || x >= x_inner1) {
						row[0] = 0; row[1] = 0; row[2] = 0; row[3] = 255;
					} else {
						row[0] = r; row[1] = g; row[2] = b; row[3] = a;
					}
				}
			}
			if (dirty_rows) dirty_rows[y] = 1;
		}
	}
}

int rf3_world_minimap(rf3_world_t *w, JSContext *ctx, JSValueConst gs, JSValueConst uimap,
                      int max_x, int max_y, int tile_size, int hostile_faction,
                      uint8_t *bmp_px, int bmp_w, int bmp_h,
                      int full_refresh, uint8_t *dirty_rows)
{
	if (!w || !ctx || !bmp_px || !JS_IsObject(gs) || !JS_IsObject(uimap))
		return RF3_WORLD_FALLBACK;
	if (max_x <= 0 || max_y <= 0 || max_x > RF3_WORLD_MAX_DIM || max_y > RF3_WORLD_MAX_DIM || tile_size <= 0)
		return RF3_WORLD_FALLBACK;
	w->stats.mm_calls++;
	if (full_refresh) w->stats.mm_full_refreshes++;

	int ret = RF3_WORLD_FALLBACK;
	JSValue tm = JS_GetProperty(ctx, gs, w->a_tileMap);
	JSValue cm = JS_GetProperty(ctx, uimap, w->a_colorMap);
	JSValue pc = JS_GetProperty(ctx, gs, w->a_pc);
	JSValue dbg = JS_GetProperty(ctx, gs, w->a_debugProperties);
	JSValue tt = JS_GetProperty(ctx, gs, w->a_tileTypes);
	JSValue ot = JS_GetProperty(ctx, gs, w->a_objectTypes);
	JSValue ofuncs = JS_GetProperty(ctx, gs, w->a_objectFuncs);
	JSValue friendly = JS_GetProperty(ctx, uimap, w->a_friendlyNPCNames);
	JSValue cc_open = JS_GetProperty(ctx, gs, w->a_crystalChestGroupIsOpen);

	JSValue pc_ti = JS_UNDEFINED, use_door = JS_UNDEFINED;
	JSValue t_water = JS_UNDEFINED, t_lava = JS_UNDEFINED, t_toxic = JS_UNDEFINED;
	JSValue o_stone = JS_UNDEFINED, o_up = JS_UNDEFINED, o_down = JS_UNDEFINED, o_camp = JS_UNDEFINED;
	JSValue o_hf = JS_UNDEFINED, o_ef = JS_UNDEFINED, o_xf = JS_UNDEFINED, o_well = JS_UNDEFINED;
	JSValue o_af = JS_UNDEFINED, o_ench = JS_UNDEFINED, o_trans = JS_UNDEFINED;
	JSValue o_portal = JS_UNDEFINED, o_chest = JS_UNDEFINED, o_cchest = JS_UNDEFINED;

	JSAtom friendly_atoms[16];
	int friendly_n = 0;

	if (JS_IsException(tm) || JS_IsException(cm) || JS_IsException(pc) || JS_IsException(dbg) ||
	    JS_IsException(tt) || JS_IsException(ot) || JS_IsException(ofuncs) ||
	    JS_IsException(friendly) || JS_IsException(cc_open)) {
		ret = RF3_WORLD_EXCEPTION;
		goto cleanup;
	}
	if (!JS_IsArray(tm) || !JS_IsArray(cm) || !JS_IsObject(pc) || !JS_IsObject(dbg) ||
	    !JS_IsObject(tt) || !JS_IsObject(ot) || !JS_IsObject(ofuncs) || !JS_IsArray(friendly)) {
		w->stats.mm_fallbacks++;
		goto cleanup;
	}

	pc_ti = JS_GetProperty(ctx, pc, w->a_tileIndex);
	use_door = JS_GetProperty(ctx, ofuncs, w->a_useDoor);
	t_water = JS_GetProperty(ctx, tt, w->a_Water);
	t_lava = JS_GetProperty(ctx, tt, w->a_Lava);
	t_toxic = JS_GetProperty(ctx, tt, w->a_ToxicWaste);
	o_stone = JS_GetProperty(ctx, ot, w->a_StoneDoor);
	o_up = JS_GetProperty(ctx, ot, w->a_UpStairs);
	o_down = JS_GetProperty(ctx, ot, w->a_DownStairs);
	o_camp = JS_GetProperty(ctx, ot, w->a_CampFire);
	o_hf = JS_GetProperty(ctx, ot, w->a_HealthFountain);
	o_ef = JS_GetProperty(ctx, ot, w->a_EnergyFountain);
	o_xf = JS_GetProperty(ctx, ot, w->a_ExperienceFountain);
	o_well = JS_GetProperty(ctx, ot, w->a_WellOfWishing);
	o_af = JS_GetProperty(ctx, ot, w->a_AttributeFountain);
	o_ench = JS_GetProperty(ctx, ot, w->a_EnchantmentTable);
	o_trans = JS_GetProperty(ctx, ot, w->a_TransferanceTable);
	o_portal = JS_GetProperty(ctx, ot, w->a_Portal);
	o_chest = JS_GetProperty(ctx, ot, w->a_Chest);
	o_cchest = JS_GetProperty(ctx, ot, w->a_CrystalChest);

	if (JS_IsException(pc_ti) || JS_IsException(use_door) || !JS_IsObject(pc_ti)) {
		ret = JS_HasException(ctx) ? RF3_WORLD_EXCEPTION : RF3_WORLD_FALLBACK;
		if (ret == RF3_WORLD_FALLBACK) w->stats.mm_fallbacks++;
		goto cleanup;
	}

	int32_t pcx = 0, pcy = 0, keen_range = 0, flen = 0;
	int show_chars = 0, is_tele = 0, keen = 0;
	if (get_i32_prop(ctx, pc_ti, w->a_x, &pcx) < 0 ||
	    get_i32_prop(ctx, pc_ti, w->a_y, &pcy) < 0 ||
	    get_bool_prop(ctx, dbg, w->a_showCharactersOnMap, &show_chars) < 0 ||
	    get_bool_prop(ctx, pc, w->a_isTelepathic, &is_tele) < 0 ||
	    get_bool_prop(ctx, pc, w->a_hasKeenHearing, &keen) < 0 ||
	    get_i32_prop(ctx, uimap, w->a_keenHearingRange, &keen_range) < 0 ||
	    get_i32_prop(ctx, friendly, w->a_length, &flen) < 0) {
		ret = RF3_WORLD_EXCEPTION;
		goto cleanup;
	}
	int show_hostile = (show_chars || is_tele) ? 1 : 0;
	int keen_r2 = keen_range * keen_range;

	if (flen > 16) { w->stats.mm_fallbacks++; goto cleanup; }
	for (int fi = 0; fi < flen; fi++) {
		JSValue fn = JS_GetPropertyUint32(ctx, friendly, (uint32_t)fi);
		if (JS_IsException(fn)) { ret = RF3_WORLD_EXCEPTION; goto cleanup; }
		JSAtom a = JS_ValueToAtom(ctx, fn);
		JS_FreeValue(ctx, fn);
		if (a == JS_ATOM_NULL) { ret = RF3_WORLD_EXCEPTION; goto cleanup; }
		friendly_atoms[friendly_n++] = a;
	}

	const void *uimap_ptr = JS_VALUE_GET_PTR(uimap);
	const void *cm_ptr = JS_VALUE_GET_PTR(cm);
	int cache_ok = (!full_refresh && w->mm_valid && w->mm_uimap_ptr == uimap_ptr &&
	                w->mm_cm_ptr == cm_ptr && w->mm_max_x == max_x && w->mm_max_y == max_y);
	int changed = 0;

	for (int x = 0; x < max_x; x++) {
		JSValue tm_col = JS_GetPropertyUint32(ctx, tm, (uint32_t)x);
		JSValue cm_col = JS_GetPropertyUint32(ctx, cm, (uint32_t)x);
		if (JS_IsException(tm_col) || JS_IsException(cm_col) || !JS_IsArray(tm_col) || !JS_IsArray(cm_col)) {
			JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
			ret = JS_HasException(ctx) ? RF3_WORLD_EXCEPTION : RF3_WORLD_FALLBACK;
			if (ret == RF3_WORLD_FALLBACK) w->stats.mm_fallbacks++;
			goto cleanup;
		}
		int dx = pcx - x;
		int dx2 = dx * dx;
		int px = x * tile_size;

		for (int y = 0; y < max_y; y++) {
			JSValue tile = JS_GetPropertyUint32(ctx, tm_col, (uint32_t)y);
			if (JS_IsException(tile) || !JS_IsObject(tile)) {
				JS_FreeValue(ctx, tile); JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
				ret = JS_HasException(ctx) ? RF3_WORLD_EXCEPTION : RF3_WORLD_FALLBACK;
				if (ret == RF3_WORLD_FALLBACK) w->stats.mm_fallbacks++;
				goto cleanup;
			}

			int explored = 0;
			if (get_bool_prop(ctx, tile, w->a_explored, &explored) < 0) {
				JS_FreeValue(ctx, tile); JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
				ret = RF3_WORLD_EXCEPTION; goto cleanup;
			}
			JSValue ch = JS_GetProperty(ctx, tile, w->a_character);
			JSValue tcol = JS_GetProperty(ctx, tile, w->a_color);
			if (JS_IsException(ch) || JS_IsException(tcol)) {
				JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tcol);
				JS_FreeValue(ctx, tile); JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
				ret = RF3_WORLD_EXCEPTION; goto cleanup;
			}

			uint8_t code = MM_BLACK;
			uint32_t rgba = k_mm_rgba[MM_BLACK];
			uint8_t outline = 0;
			int has_ch = JS_IsObject(ch);
			int has_tcol = JS_IsUndefined(tcol) ? 0 : JS_ToBool(ctx, tcol);
			if (has_tcol < 0) {
				JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tcol);
				JS_FreeValue(ctx, tile); JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
				ret = RF3_WORLD_EXCEPTION; goto cleanup;
			}

			if (!explored && !has_ch && !has_tcol) {
				code = MM_BLACK; rgba = k_mm_rgba[MM_BLACK];
			} else if (has_ch && same_js_obj(ch, pc)) {
				code = MM_PC; rgba = k_mm_rgba[MM_PC]; outline = 1;
			} else if (has_tcol) {
				const char *cs = JS_ToCString(ctx, tcol);
				if (!cs || !parse_css_color(cs, &rgba)) {
					if (cs) JS_FreeCString(ctx, cs);
					JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tcol);
					JS_FreeValue(ctx, tile); JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
					w->mm_valid = 0;
					w->stats.mm_fallbacks++;
					ret = RF3_WORLD_FALLBACK; goto cleanup;
				}
				JS_FreeCString(ctx, cs);
				code = MM_CUSTOM;
			} else {
				int hostile_hit = 0;
				if (has_ch && (show_hostile || keen)) {
					int32_t fac = -999;
					if (get_i32_prop(ctx, ch, w->a_faction, &fac) < 0) {
						JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tcol);
						JS_FreeValue(ctx, tile); JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
						ret = RF3_WORLD_EXCEPTION; goto cleanup;
					}
					if (fac == hostile_faction) {
						if (show_hostile) hostile_hit = 1;
						else {
							int dy = pcy - y;
							if (dx2 + dy * dy < keen_r2) hostile_hit = 1;
						}
					}
				}
				if (hostile_hit) {
					code = MM_HOSTILE; rgba = k_mm_rgba[MM_HOSTILE];
				} else if (!explored) {
					code = MM_BLACK; rgba = k_mm_rgba[MM_BLACK];
				} else {
					JSValue ttype = JS_GetProperty(ctx, tile, w->a_type);
					if (JS_IsException(ttype) || !JS_IsObject(ttype)) {
						JS_FreeValue(ctx, ttype); JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tcol);
						JS_FreeValue(ctx, tile); JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
						ret = JS_HasException(ctx) ? RF3_WORLD_EXCEPTION : RF3_WORLD_FALLBACK;
						goto cleanup;
					}
					int t_pass = 0;
					if (get_bool_prop(ctx, ttype, w->a_passable, &t_pass) < 0) {
						JS_FreeValue(ctx, ttype); JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tcol);
						JS_FreeValue(ctx, tile); JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
						ret = RF3_WORLD_EXCEPTION; goto cleanup;
					}
					if (!t_pass) {
						code = MM_WALL; rgba = k_mm_rgba[MM_WALL];
					} else {
						int matched = 0;
						if (has_ch && friendly_n > 0) {
							JSValue ctype = JS_GetProperty(ctx, ch, w->a_type);
							if (JS_IsObject(ctype)) {
								JSValue cname = JS_GetProperty(ctx, ctype, w->a_name);
								JSAtom ca = JS_ValueToAtom(ctx, cname);
								JS_FreeValue(ctx, cname);
								if (ca != JS_ATOM_NULL) {
									for (int fi = 0; fi < friendly_n; fi++) {
										if (friendly_atoms[fi] == ca) {
											code = MM_FRIENDLY; rgba = k_mm_rgba[MM_FRIENDLY]; matched = 1;
											break;
										}
									}
									JS_FreeAtom(ctx, ca);
								}
							}
							JS_FreeValue(ctx, ctype);
						}
						if (!matched) {
							if (same_js_obj(ttype, t_water)) { code = MM_WATER; rgba = k_mm_rgba[MM_WATER]; matched = 1; }
							else if (same_js_obj(ttype, t_lava)) { code = MM_LAVA; rgba = k_mm_rgba[MM_LAVA]; matched = 1; }
							else if (same_js_obj(ttype, t_toxic)) { code = MM_TOXIC; rgba = k_mm_rgba[MM_TOXIC]; matched = 1; }
						}
						if (!matched) {
							JSValue obj = JS_GetProperty(ctx, tile, w->a_object);
							if (JS_IsException(obj)) {
								JS_FreeValue(ctx, ttype); JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tcol);
								JS_FreeValue(ctx, tile); JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
								ret = RF3_WORLD_EXCEPTION; goto cleanup;
							}
							int has_obj = JS_IsObject(obj);
							int obj_pass = 1;
							if (has_obj) {
								JSValue otype = JS_GetProperty(ctx, obj, w->a_type);
								if (JS_IsObject(otype)) {
									if (same_js_obj(otype, o_stone)) { code = MM_STONE_DOOR; rgba = k_mm_rgba[MM_STONE_DOOR]; matched = 1; }
									else {
										JSValue ifn = JS_GetProperty(ctx, otype, w->a_interactFunc);
										int is_door = same_js_obj(ifn, use_door);
										JS_FreeValue(ctx, ifn);
										if (is_door) { code = MM_DOOR; rgba = k_mm_rgba[MM_DOOR]; matched = 1; }
										else if (same_js_obj(otype, o_up)) { code = MM_UP_STAIRS; rgba = k_mm_rgba[MM_UP_STAIRS]; outline = 1; matched = 1; }
										else if (same_js_obj(otype, o_down)) { code = MM_DOWN_STAIRS; rgba = k_mm_rgba[MM_DOWN_STAIRS]; outline = 1; matched = 1; }
										else if (same_js_obj(otype, o_camp)) { code = MM_CAMPFIRE; rgba = k_mm_rgba[MM_CAMPFIRE]; matched = 1; }
										else {
											int rel = 0;
											if (get_bool_prop(ctx, otype, w->a_religion, &rel) == 0 && rel) {
												code = MM_FRIENDLY; rgba = k_mm_rgba[MM_FRIENDLY]; matched = 1;
											}
										}
									}
									if (!matched) {
										int is_full = 0;
										if (get_bool_prop(ctx, obj, w->a_isFull, &is_full) == 0 && is_full) {
											if (same_js_obj(otype, o_hf)) { code = MM_HEALTH_F; rgba = k_mm_rgba[MM_HEALTH_F]; matched = 1; }
											else if (same_js_obj(otype, o_ef)) { code = MM_ENERGY_F; rgba = k_mm_rgba[MM_ENERGY_F]; matched = 1; }
											else if (same_js_obj(otype, o_xf)) { code = MM_YELLOW; rgba = k_mm_rgba[MM_YELLOW]; matched = 1; }
											else if (same_js_obj(otype, o_well)) { code = MM_WELL; rgba = k_mm_rgba[MM_WELL]; matched = 1; }
											else if (same_js_obj(otype, o_af)) { code = MM_ATTR_F; rgba = k_mm_rgba[MM_ATTR_F]; matched = 1; }
											else if (same_js_obj(otype, o_ench)) { code = MM_ENCH; rgba = k_mm_rgba[MM_ENCH]; matched = 1; }
											else if (same_js_obj(otype, o_trans)) { code = MM_TRANS; rgba = k_mm_rgba[MM_TRANS]; matched = 1; }
										}
									}
									if (!matched) {
										if (same_js_obj(otype, o_portal)) { code = MM_PORTAL; rgba = k_mm_rgba[MM_PORTAL]; matched = 1; }
										else if (same_js_obj(otype, o_chest)) {
											int op = 0;
											if (get_bool_prop(ctx, obj, w->a_isOpen, &op) == 0 && !op) {
												code = MM_YELLOW; rgba = k_mm_rgba[MM_YELLOW]; matched = 1;
											}
										} else if (same_js_obj(otype, o_cchest)) {
											int32_t gid = 0;
											if (get_i32_prop(ctx, obj, w->a_groupId, &gid) == 0) {
												JSValue ov = JS_GetPropertyUint32(ctx, cc_open, (uint32_t)gid);
												int op = JS_ToBool(ctx, ov);
												JS_FreeValue(ctx, ov);
												if (!op) { code = MM_YELLOW; rgba = k_mm_rgba[MM_YELLOW]; matched = 1; }
											}
										}
									}
									if (!matched) {
										get_bool_prop(ctx, otype, w->a_isPassable, &obj_pass);
									}
								}
								JS_FreeValue(ctx, otype);
							}
							JS_FreeValue(ctx, obj);

							if (!matched) {
								JSValue item = JS_GetProperty(ctx, tile, w->a_item);
								int has_item = JS_IsObject(item);
								JS_FreeValue(ctx, item);
								if (has_item) {
									code = MM_YELLOW; rgba = k_mm_rgba[MM_YELLOW];
								} else {
									int is_pit = 0;
									get_bool_prop(ctx, ttype, w->a_isPit, &is_pit);
									if (is_pit) { code = MM_PIT; rgba = k_mm_rgba[MM_PIT]; }
									else if (!has_obj || obj_pass) { code = MM_FLOOR; rgba = k_mm_rgba[MM_FLOOR]; }
									else { code = MM_WALL; rgba = k_mm_rgba[MM_WALL]; }
								}
							}
						}
					}
					JS_FreeValue(ctx, ttype);
				}
			}

			int idx = RF3_WORLD_KEY(x, y);
			int need_draw = 0;
			if (full_refresh) {
				need_draw = 1;
			} else if (cache_ok && code != MM_CUSTOM && w->mm_code[idx] != MM_CUSTOM) {
				/* M88: Fast integer short-circuit skips strcmp for the ~99% unchanged cells. */
				if (w->mm_code[idx] != code || w->mm_outline[idx] != outline) {
					if (w->mm_rgba[idx] != rgba || w->mm_outline[idx] != outline ||
					    strcmp(k_mm_str[w->mm_code[idx]], k_mm_str[code]) != 0)
						need_draw = 1;
				}
			} else {
				/* Cold cache or custom tile.color: compare against uimap.colorMap[x][y]. */
				JSValue prev = JS_GetPropertyUint32(ctx, cm_col, (uint32_t)y);
				const char *ps = JS_IsString(prev) ? JS_ToCString(ctx, prev) : NULL;
				const char *ns = (code == MM_CUSTOM) ? JS_ToCString(ctx, tcol) : k_mm_str[code];
				if (!ps || !ns || strcmp(ps, ns) != 0) need_draw = 1;
				if (ps) JS_FreeCString(ctx, ps);
				if (code == MM_CUSTOM && ns) JS_FreeCString(ctx, ns);
				JS_FreeValue(ctx, prev);
			}

			w->mm_code[idx] = code;
			w->mm_rgba[idx] = rgba;
			w->mm_outline[idx] = outline;

			if (need_draw) {
				mm_fill_cell(bmp_px, bmp_w, bmp_h, px, y * tile_size, tile_size, rgba, outline, dirty_rows);
				JSValue cstr = (code == MM_CUSTOM) ? JS_DupValue(ctx, tcol) : JS_DupValue(ctx, w->mm_str_vals[code]);
				if (JS_IsException(cstr) || JS_SetPropertyUint32(ctx, cm_col, (uint32_t)y, cstr) < 0) {
					JS_FreeValue(ctx, ch); JS_FreeValue(ctx, tcol);
					JS_FreeValue(ctx, tile); JS_FreeValue(ctx, tm_col); JS_FreeValue(ctx, cm_col);
					ret = RF3_WORLD_EXCEPTION; goto cleanup;
				}
				changed++;
			}

			JS_FreeValue(ctx, ch);
			JS_FreeValue(ctx, tcol);
			JS_FreeValue(ctx, tile);
		}
		JS_FreeValue(ctx, tm_col);
		JS_FreeValue(ctx, cm_col);
	}

	w->mm_uimap_ptr = uimap_ptr;
	w->mm_cm_ptr = cm_ptr;
	w->mm_max_x = max_x;
	w->mm_max_y = max_y;
	w->mm_valid = 1;
	w->stats.mm_cells_changed += (uint64_t)changed;
	ret = changed;

cleanup:
	for (int fi = 0; fi < friendly_n; fi++) JS_FreeAtom(ctx, friendly_atoms[fi]);
	JS_FreeValue(ctx, o_cchest); JS_FreeValue(ctx, o_chest); JS_FreeValue(ctx, o_portal);
	JS_FreeValue(ctx, o_trans); JS_FreeValue(ctx, o_ench); JS_FreeValue(ctx, o_af);
	JS_FreeValue(ctx, o_well); JS_FreeValue(ctx, o_xf); JS_FreeValue(ctx, o_ef); JS_FreeValue(ctx, o_hf);
	JS_FreeValue(ctx, o_camp); JS_FreeValue(ctx, o_down); JS_FreeValue(ctx, o_up); JS_FreeValue(ctx, o_stone);
	JS_FreeValue(ctx, t_toxic); JS_FreeValue(ctx, t_lava); JS_FreeValue(ctx, t_water);
	JS_FreeValue(ctx, use_door); JS_FreeValue(ctx, pc_ti);
	JS_FreeValue(ctx, cc_open); JS_FreeValue(ctx, friendly); JS_FreeValue(ctx, ofuncs);
	JS_FreeValue(ctx, ot); JS_FreeValue(ctx, tt); JS_FreeValue(ctx, dbg);
	JS_FreeValue(ctx, pc); JS_FreeValue(ctx, cm); JS_FreeValue(ctx, tm);
	return ret;
}

/* ============================================================================
 * KERNEL 3: Native C TileMapSprites Updater (`rf3_world_utms`)
 * ============================================================================ */

typedef struct {
	rf3_world_t *w;
	JSContext *ctx;
	JSValueConst tm;
	JSValueConst tms;
	JSValue *tm_cols;
	JSValue *tms_cols;
	uint8_t *tm_loaded;
	uint8_t *tms_loaded;
	JSValueConst obj_g;
	JSValueConst tile_g;
	JSValueConst tt_wall, tt_cave_wall, tt_half_wall;
	const rf3_world_sheet_t *sheets;
	int nx, ny, mtx, mty, screen_w, screen_h, tile_px;
	int toroidal, show_areas;
	int obj_moved, tile_moved;
	JSValue reparents;
	uint32_t reparent_n;
	JSValue key_switches;
	uint32_t key_switch_n;
	int status;
} utms_run_t;

static int utms_push_pair(JSContext *ctx, JSValue *arr, uint32_t *n, JSValueConst sprite, int32_t tag)
{
	if (JS_IsUndefined(*arr)) {
		*arr = JS_NewArray(ctx);
		if (JS_IsException(*arr)) return -1;
	}
	if (JS_SetPropertyUint32(ctx, *arr, (*n)++, JS_DupValue(ctx, sprite)) < 0) return -1;
	if (JS_SetPropertyUint32(ctx, *arr, (*n)++, JS_NewInt32(ctx, tag)) < 0) return -1;
	return 0;
}

static int utms_is_wall(utms_run_t *ur, JSValueConst ttype)
{
	if (same_js_obj(ttype, ur->tt_wall) ||
	    same_js_obj(ttype, ur->tt_cave_wall) ||
	    same_js_obj(ttype, ur->tt_half_wall))
		return 1;
	/* Fallback for any non-standard wall tile type whose name is Wall/CaveWall/HalfWall. */
	rf3_world_t *w = ur->w;
	JSValue nv = JS_GetProperty(ur->ctx, ttype, w->a_name);
	if (JS_IsException(nv)) { ur->status = RF3_WORLD_EXCEPTION; return 0; }
	JSAtom a = JS_ValueToAtom(ur->ctx, nv);
	JS_FreeValue(ur->ctx, nv);
	if (a == JS_ATOM_NULL) return 0;
	int hit = (a == w->a_Wall || a == w->a_CaveWall || a == w->a_HalfWall);
	JS_FreeAtom(ur->ctx, a);
	return hit;
}

static int utms_update_ent_sprite(utms_run_t *ur, JSValueConst ent, int show, int want_sheet_id)
{
	rf3_world_t *w = ur->w;
	JSValue sp = JS_GetProperty(ur->ctx, ent, w->a_sprite);
	if (JS_IsException(sp)) { ur->status = RF3_WORLD_EXCEPTION; return -1; }
	if (!JS_IsObject(sp)) { JS_FreeValue(ur->ctx, sp); return 0; }
	rf3_node_t *sn = rf3_node_from_js(sp);
	if (!rf3_node_is_plain(sn)) {
		JS_FreeValue(ur->ctx, sp);
		ur->status = RF3_WORLD_FALLBACK;
		return -1;
	}
	if (show >= 0) rf3_node_fast_set_visible(sn, show);
	if (want_sheet_id >= 0) {
		int want_tex = ur->sheets[want_sheet_id].tex;
		if (rf3_node_fast_tex(sn) != want_tex) {
			if (utms_push_pair(ur->ctx, &ur->key_switches, &ur->key_switch_n, sp, want_sheet_id) < 0) {
				JS_FreeValue(ur->ctx, sp);
				ur->status = RF3_WORLD_EXCEPTION;
				return -1;
			}
			w->stats.utms_key_switches++;
		}
	}
	JS_FreeValue(ur->ctx, sp);
	return 0;
}

static void utms_update_one(utms_run_t *ur, int tx, int ty)
{
	if (ur->status != 0) return;
	rf3_world_t *w = ur->w;
	JSContext *ctx = ur->ctx;
	w->stats.utms_tiles_visited++;

	int sx = ur->toroidal ? (tx % ur->screen_w) : (tx - ur->mtx);
	if (sx < 0) sx += ur->screen_w;
	int sy = ur->toroidal ? (ty % ur->screen_h) : (ty - ur->mty);
	if (sy < 0) sy += ur->screen_h;

	if (!ur->tms_loaded[sx]) {
		JSValue c = JS_GetPropertyUint32(ctx, ur->tms, (uint32_t)sx);
		if (JS_IsException(c)) { ur->status = RF3_WORLD_EXCEPTION; return; }
		if (!JS_IsArray(c)) { JS_FreeValue(ctx, c); ur->status = RF3_WORLD_FALLBACK; return; }
		ur->tms_cols[sx] = c;
		ur->tms_loaded[sx] = 1;
	}
	JSValue ts = JS_GetPropertyUint32(ctx, ur->tms_cols[sx], (uint32_t)sy);
	if (JS_IsException(ts)) { ur->status = RF3_WORLD_EXCEPTION; return; }
	rf3_node_t *ts_n = rf3_node_from_js(ts);
	if (!rf3_node_is_plain(ts_n)) {
		JS_FreeValue(ctx, ts);
		ur->status = RF3_WORLD_FALLBACK;
		return;
	}

	double px = ((double)tx + 0.5) * (double)ur->tile_px;
	double py = ((double)ty + 0.5) * (double)ur->tile_px;
	int pos_chg = rf3_node_fast_set_pos(ts_n, px, py);

	int inb = (tx >= 0 && tx < ur->nx && ty >= 0 && ty < ur->ny);
	if (!inb) {
		if (pos_chg & 2) {
			JSValue par = JS_GetProperty(ctx, ts, w->a_parent);
			if (same_js_obj(par, ur->obj_g)) ur->obj_moved = 1;
			else if (same_js_obj(par, ur->tile_g)) ur->tile_moved = 1;
			JS_FreeValue(ctx, par);
		}
		rf3_node_fast_set_visible(ts_n, 0);
		JS_FreeValue(ctx, ts);
		return;
	}

	if (!ur->tm_loaded[tx]) {
		JSValue c = JS_GetPropertyUint32(ctx, ur->tm, (uint32_t)tx);
		if (JS_IsException(c)) { JS_FreeValue(ctx, ts); ur->status = RF3_WORLD_EXCEPTION; return; }
		if (!JS_IsArray(c)) { JS_FreeValue(ctx, c); JS_FreeValue(ctx, ts); ur->status = RF3_WORLD_FALLBACK; return; }
		ur->tm_cols[tx] = c;
		ur->tm_loaded[tx] = 1;
	}
	JSValue tile = JS_GetPropertyUint32(ctx, ur->tm_cols[tx], (uint32_t)ty);
	if (JS_IsException(tile)) { JS_FreeValue(ctx, ts); ur->status = RF3_WORLD_EXCEPTION; return; }
	if (!JS_IsObject(tile)) {
		JS_FreeValue(ctx, tile);
		rf3_node_fast_set_visible(ts_n, 0);
		JS_FreeValue(ctx, ts);
		return;
	}

	int explored = 0;
	if (get_bool_prop(ctx, tile, w->a_explored, &explored) < 0) {
		JS_FreeValue(ctx, tile); JS_FreeValue(ctx, ts); ur->status = RF3_WORLD_EXCEPTION; return;
	}

	JSValue item = JS_GetProperty(ctx, tile, w->a_item);
	JSValue obj = JS_GetProperty(ctx, tile, w->a_object);
	JSValue cloud = JS_GetProperty(ctx, tile, w->a_cloud);
	if (JS_IsException(item) || JS_IsException(obj) || JS_IsException(cloud)) {
		JS_FreeValue(ctx, item); JS_FreeValue(ctx, obj); JS_FreeValue(ctx, cloud);
		JS_FreeValue(ctx, tile); JS_FreeValue(ctx, ts);
		ur->status = RF3_WORLD_EXCEPTION;
		return;
	}

	if (explored) {
		rf3_node_fast_set_visible(ts_n, 1);

		JSValue ttype = JS_GetProperty(ctx, tile, w->a_type);
		if (JS_IsException(ttype) || !JS_IsObject(ttype)) {
			JS_FreeValue(ctx, ttype);
			ur->status = JS_HasException(ctx) ? RF3_WORLD_EXCEPTION : RF3_WORLD_FALLBACK;
			goto done_tile;
		}
		int32_t f = 0;
		if (get_i32_prop(ctx, tile, w->a_frame, &f) < 0) { JS_FreeValue(ctx, ttype); ur->status = RF3_WORLD_EXCEPTION; goto done_tile; }
		if (f == 0) {
			if (get_i32_prop(ctx, ttype, w->a_frame, &f) < 0) { JS_FreeValue(ctx, ttype); ur->status = RF3_WORLD_EXCEPTION; goto done_tile; }
		}
		rf3_node_fast_set_frame(ts_n, f);

		int in_obj = utms_is_wall(ur, ttype);
		JS_FreeValue(ctx, ttype);
		if (ur->status != 0) goto done_tile;

		JSValue par = JS_GetProperty(ctx, ts, w->a_parent);
		if (JS_IsException(par)) { ur->status = RF3_WORLD_EXCEPTION; goto done_tile; }
		if (pos_chg & 2) {
			if (same_js_obj(par, ur->obj_g)) ur->obj_moved = 1;
			else if (same_js_obj(par, ur->tile_g)) ur->tile_moved = 1;
		}
		JSValueConst want = in_obj ? ur->obj_g : ur->tile_g;
		if (!same_js_obj(par, want)) {
			if (utms_push_pair(ctx, &ur->reparents, &ur->reparent_n, ts, in_obj) < 0) {
				JS_FreeValue(ctx, par);
				ur->status = RF3_WORLD_EXCEPTION;
				goto done_tile;
			}
			w->stats.utms_reparents++;
			if (in_obj) ur->obj_moved = 1;
			else ur->tile_moved = 1;
		}
		JS_FreeValue(ctx, par);

		if (ur->show_areas) {
			int sw = 0, cl = 0, ar = 0;
			if (get_bool_prop(ctx, tile, w->a_isSolidWall, &sw) < 0 ||
			    get_bool_prop(ctx, tile, w->a_isClosed, &cl) < 0 ||
			    get_bool_prop(ctx, tile, w->a_area, &ar) < 0) {
				ur->status = RF3_WORLD_EXCEPTION;
				goto done_tile;
			}
			rf3_node_fast_set_tint(ts_n, sw ? 0xff0000 : (cl ? 0xaa0000 : (ar ? 0x00ff00 : 0xffffff)));
		}

		int vis = 0;
		if (get_bool_prop(ctx, tile, w->a_visible, &vis) < 0) { ur->status = RF3_WORLD_EXCEPTION; goto done_tile; }
		const rf3_world_sheet_t *ts_sh = vis ? &ur->sheets[0] : &ur->sheets[1];
		if (rf3_node_fast_set_sheet(ts_n, ts_sh->tex, ts_sh->fw, ts_sh->fh, ts_sh->cols, ts_sh->ufw, ts_sh->ufh)) {
			JSValue kstr = JS_DupValue(ctx, vis ? w->s_MapTileset : w->s_DarkMapTileset);
			if (JS_SetProperty(ctx, ts, w->a_key, kstr) < 0) {
				ur->status = RF3_WORLD_EXCEPTION;
				goto done_tile;
			}
		}

		if (JS_IsObject(item)) {
			if (utms_update_ent_sprite(ur, item, 1, vis ? 2 : 3) < 0) goto done_tile;
		}
		if (JS_IsObject(obj)) {
			JSValue otype = JS_GetProperty(ctx, obj, w->a_type);
			int hid = 0;
			if (JS_IsObject(otype)) get_bool_prop(ctx, otype, w->a_isHidden, &hid);
			JS_FreeValue(ctx, otype);
			if (utms_update_ent_sprite(ur, obj, hid ? -1 : 1, vis ? 0 : 1) < 0) goto done_tile;
		}
		if (JS_IsObject(cloud)) {
			if (utms_update_ent_sprite(ur, cloud, 1, vis ? 2 : 3) < 0) goto done_tile;
		}
	} else {
		if (pos_chg & 2) {
			JSValue par = JS_GetProperty(ctx, ts, w->a_parent);
			if (same_js_obj(par, ur->obj_g)) ur->obj_moved = 1;
			else if (same_js_obj(par, ur->tile_g)) ur->tile_moved = 1;
			JS_FreeValue(ctx, par);
		}
		rf3_node_fast_set_visible(ts_n, 0);
		if (JS_IsObject(item) && utms_update_ent_sprite(ur, item, 0, -1) < 0) goto done_tile;
		if (JS_IsObject(obj) && utms_update_ent_sprite(ur, obj, 0, -1) < 0) goto done_tile;
		if (JS_IsObject(cloud) && utms_update_ent_sprite(ur, cloud, 0, -1) < 0) goto done_tile;
	}

done_tile:
	JS_FreeValue(ctx, item);
	JS_FreeValue(ctx, obj);
	JS_FreeValue(ctx, cloud);
	JS_FreeValue(ctx, tile);
	JS_FreeValue(ctx, ts);
}

int rf3_world_utms(rf3_world_t *w, JSContext *ctx, JSValueConst gs,
                   int mtx, int mty, int screen_w, int screen_h, int tile_px,
                   int toroidal, int show_areas, int can_partial,
                   int dx, int dy, int has_box, int bx0, int by0, int bx1, int by1,
                   const rf3_world_sheet_t sheets[4],
                   JSValue *reparents_out, JSValue *key_switches_out)
{
	if (reparents_out) *reparents_out = JS_NULL;
	if (key_switches_out) *key_switches_out = JS_NULL;
	if (!w || !ctx || !JS_IsObject(gs) || !sheets) return RF3_WORLD_FALLBACK;
	if (screen_w <= 0 || screen_h <= 0 || screen_w > RF3_WORLD_MAX_DIM || screen_h > RF3_WORLD_MAX_DIM)
		return RF3_WORLD_FALLBACK;
	/* Require all 4 sheets to have valid, pairwise distinct texture ids for exact key checks. */
	for (int i = 0; i < 4; i++) {
		if (sheets[i].tex <= 0) return RF3_WORLD_FALLBACK;
		for (int j = i + 1; j < 4; j++)
			if (sheets[i].tex == sheets[j].tex) return RF3_WORLD_FALLBACK;
	}
	w->stats.utms_calls++;

	int32_t nx = 0, ny = 0;
	if (get_i32_prop(ctx, gs, w->a_numTilesX, &nx) < 0 ||
	    get_i32_prop(ctx, gs, w->a_numTilesY, &ny) < 0)
		return RF3_WORLD_EXCEPTION;
	if (nx <= 0 || ny <= 0 || nx > RF3_WORLD_MAX_DIM || ny > RF3_WORLD_MAX_DIM) {
		w->stats.utms_fallbacks++;
		return RF3_WORLD_FALLBACK;
	}

	JSValue tm = JS_GetProperty(ctx, gs, w->a_tileMap);
	JSValue tms = JS_GetProperty(ctx, gs, w->a_tileMapSprites);
	JSValue obj_g = JS_GetProperty(ctx, gs, w->a_objectSpritesGroup);
	JSValue tile_g = JS_GetProperty(ctx, gs, w->a_tileMapSpritesGroup);
	JSValue tt = JS_GetProperty(ctx, gs, w->a_tileTypes);
	JSValue tt_wall = JS_UNDEFINED, tt_cave_wall = JS_UNDEFINED, tt_half_wall = JS_UNDEFINED;
	JSValue tm_cols[RF3_WORLD_MAX_DIM], tms_cols[RF3_WORLD_MAX_DIM];
	uint8_t tm_loaded[RF3_WORLD_MAX_DIM], tms_loaded[RF3_WORLD_MAX_DIM];
	memset(tm_loaded, 0, sizeof(tm_loaded));
	memset(tms_loaded, 0, sizeof(tms_loaded));
	int ret = RF3_WORLD_FALLBACK;

	utms_run_t ur;
	memset(&ur, 0, sizeof(ur));
	ur.reparents = JS_UNDEFINED;
	ur.key_switches = JS_UNDEFINED;

	if (JS_IsException(tm) || JS_IsException(tms) || JS_IsException(obj_g) ||
	    JS_IsException(tile_g) || JS_IsException(tt)) {
		ret = RF3_WORLD_EXCEPTION;
		goto cleanup;
	}
	if (!JS_IsArray(tm) || !JS_IsArray(tms) || !JS_IsObject(obj_g) ||
	    !JS_IsObject(tile_g) || !JS_IsObject(tt)) {
		w->stats.utms_fallbacks++;
		goto cleanup;
	}

	tt_wall = JS_GetProperty(ctx, tt, w->a_Wall);
	tt_cave_wall = JS_GetProperty(ctx, tt, w->a_CaveWall);
	tt_half_wall = JS_GetProperty(ctx, tt, w->a_HalfWall);

	ur.w = w;
	ur.ctx = ctx;
	ur.tm = tm;
	ur.tms = tms;
	ur.tm_cols = tm_cols;
	ur.tms_cols = tms_cols;
	ur.tm_loaded = tm_loaded;
	ur.tms_loaded = tms_loaded;
	ur.obj_g = obj_g;
	ur.tile_g = tile_g;
	ur.tt_wall = tt_wall;
	ur.tt_cave_wall = tt_cave_wall;
	ur.tt_half_wall = tt_half_wall;
	ur.sheets = sheets;
	ur.nx = nx;
	ur.ny = ny;
	ur.mtx = mtx;
	ur.mty = mty;
	ur.screen_w = screen_w;
	ur.screen_h = screen_h;
	ur.tile_px = tile_px;
	ur.toroidal = toroidal;
	ur.show_areas = show_areas;

	if (can_partial) {
		int x_end = mtx + screen_w, y_end = mty + screen_h;
		for (int x = mtx; x < x_end && ur.status == 0; x++) {
			if ((dx > 0 && x >= x_end - dx) || (dx < 0 && x < mtx - dx)) {
				for (int y = mty; y < y_end && ur.status == 0; y++) utms_update_one(&ur, x, y);
				continue;
			}
			int in_bx = has_box && x >= bx0 && x <= bx1;
			if (dy < 0) {
				int sy1 = mty - dy - 1;
				if (in_bx) {
					if (by0 <= sy1 + 1) {
						int my1 = by1 > sy1 ? by1 : sy1;
						for (int y = mty; y <= my1 && ur.status == 0; y++) utms_update_one(&ur, x, y);
					} else {
						for (int y = mty; y <= sy1 && ur.status == 0; y++) utms_update_one(&ur, x, y);
						for (int y = by0; y <= by1 && ur.status == 0; y++) utms_update_one(&ur, x, y);
					}
				} else {
					for (int y = mty; y <= sy1 && ur.status == 0; y++) utms_update_one(&ur, x, y);
				}
			} else if (dy > 0) {
				int sy0 = y_end - dy;
				if (in_bx) {
					if (by1 >= sy0 - 1) {
						int my0 = by0 < sy0 ? by0 : sy0;
						for (int y = my0; y < y_end && ur.status == 0; y++) utms_update_one(&ur, x, y);
					} else {
						for (int y = by0; y <= by1 && ur.status == 0; y++) utms_update_one(&ur, x, y);
						for (int y = sy0; y < y_end && ur.status == 0; y++) utms_update_one(&ur, x, y);
					}
				} else {
					for (int y = sy0; y < y_end && ur.status == 0; y++) utms_update_one(&ur, x, y);
				}
			} else if (in_bx) {
				for (int y = by0; y <= by1 && ur.status == 0; y++) utms_update_one(&ur, x, y);
			}
		}
	} else {
		for (int cx = 0; cx < screen_w && ur.status == 0; cx++) {
			for (int cy = 0; cy < screen_h && ur.status == 0; cy++) {
				utms_update_one(&ur, mtx + cx, mty + cy);
			}
		}
	}

	if (ur.status == RF3_WORLD_EXCEPTION) {
		ret = RF3_WORLD_EXCEPTION;
	} else if (ur.status == RF3_WORLD_FALLBACK) {
		w->stats.utms_fallbacks++;
		ret = RF3_WORLD_FALLBACK;
	} else {
		if (reparents_out && !JS_IsUndefined(ur.reparents)) {
			*reparents_out = ur.reparents;
			ur.reparents = JS_UNDEFINED;
		}
		if (key_switches_out && !JS_IsUndefined(ur.key_switches)) {
			*key_switches_out = ur.key_switches;
			ur.key_switches = JS_UNDEFINED;
		}
		ret = (ur.obj_moved ? 1 : 0) | (ur.tile_moved ? 2 : 0);
	}

cleanup:
	JS_FreeValue(ctx, ur.reparents);
	JS_FreeValue(ctx, ur.key_switches);
	for (int x = 0; x < screen_w; x++) {
		if (tms_loaded[x]) JS_FreeValue(ctx, tms_cols[x]);
	}
	for (int x = 0; x < nx; x++) {
		if (tm_loaded[x]) JS_FreeValue(ctx, tm_cols[x]);
	}
	JS_FreeValue(ctx, tt_half_wall);
	JS_FreeValue(ctx, tt_cave_wall);
	JS_FreeValue(ctx, tt_wall);
	JS_FreeValue(ctx, tt);
	JS_FreeValue(ctx, tile_g);
	JS_FreeValue(ctx, obj_g);
	JS_FreeValue(ctx, tms);
	JS_FreeValue(ctx, tm);
	return ret;
}
