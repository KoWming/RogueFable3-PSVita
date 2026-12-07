#include "rf3_walk.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define RF3_WALK_MAX_DEPTH 64
#define RF3_DEG_TO_RAD 0.017453292519943295

/* ============================================================================
 * M55: Native C display-object (`rf3_node_t`) and 2D vector (`rf3_pt_t`) classes.
 *
 * Every Phaser display object allocates a compact C struct behind a QuickJS
 * custom class (`JS_SetOpaque`). Ordinary JS reads/writes go through direct C
 * prototype getters/setters (`JS_CGETSET_MAGIC_DEF2`), avoiding JS-closure
 * overhead, while `rf3_walk_emit` and `rf3_sort_group_key` read fields straight
 * from the C struct with ZERO `JS_GetProperty` calls.
 *
 * Soundness: if any non-primitive / exotic JS value (e.g., object with valueOf,
 * plain `{x,y}` replacing `scale`, string assigned to `x`) is written to any
 * field, its bit is set in `fallback_mask` and the exact JSValue is stored in a
 * lazily created `exotic` object (GC-marked and freed in finalizer). `walk_node`
 * sees `fallback_mask != 0` and falls back cleanly to the generic `JS_GetProperty`
 * path for that node only.
 * ============================================================================ */

static JSClassID g_pt_class_id = 0;
static JSClassID g_node_class_id = 0;
static uint32_t g_ui_geom_rev = 1;

uint32_t rf3_ui_geom_rev(void) { return g_ui_geom_rev; }
void rf3_ui_geom_bump(void) { g_ui_geom_rev++; }

typedef struct {
	int refcnt;
	uint8_t ui_watch;
	uint8_t fallback; /* bit 0: x exotic, bit 1: y exotic */
	double x, y;
} rf3_vec2_t;

typedef struct {
	rf3_vec2_t *v;
	JSValue ex_x;
	JSValue ex_y;
} rf3_pt_t;

static rf3_vec2_t *vec2_new(double x, double y)
{
	rf3_vec2_t *v = (rf3_vec2_t *)calloc(1, sizeof(*v));
	if (!v) return NULL;
	v->refcnt = 1;
	v->x = x;
	v->y = y;
	return v;
}

static void vec2_unref(rf3_vec2_t *v)
{
	if (!v) return;
	if (--v->refcnt <= 0) free(v);
}

static void pt_finalizer(JSRuntime *rt, JSValue val)
{
	rf3_pt_t *p = (rf3_pt_t *)JS_GetOpaque(val, g_pt_class_id);
	if (!p) return;
	JS_FreeValueRT(rt, p->ex_x);
	JS_FreeValueRT(rt, p->ex_y);
	vec2_unref(p->v);
	free(p);
}

static void pt_gc_mark(JSRuntime *rt, JSValueConst val, JS_MarkFunc *mark_func)
{
	rf3_pt_t *p = (rf3_pt_t *)JS_GetOpaque(val, g_pt_class_id);
	if (!p) return;
	JS_MarkValue(rt, p->ex_x, mark_func);
	JS_MarkValue(rt, p->ex_y, mark_func);
}

static const JSClassDef g_pt_class_def = {
	"RF3Point",
	pt_finalizer,
	pt_gc_mark,
	NULL,
	NULL
};

static JSValue pt_get_xy(JSContext *ctx, JSValueConst this_val, int magic)
{
	rf3_pt_t *p = (rf3_pt_t *)JS_GetOpaque(this_val, g_pt_class_id);
	if (!p || !p->v) return JS_UNDEFINED;
	if (magic == 0) {
		if (p->v->fallback & 1u) return JS_DupValue(ctx, p->ex_x);
		return JS_NewFloat64(ctx, p->v->x);
	} else {
		if (p->v->fallback & 2u) return JS_DupValue(ctx, p->ex_y);
		return JS_NewFloat64(ctx, p->v->y);
	}
}

static JSValue pt_set_xy(JSContext *ctx, JSValueConst this_val, JSValueConst val, int magic)
{
	rf3_pt_t *p = (rf3_pt_t *)JS_GetOpaque(this_val, g_pt_class_id);
	if (!p || !p->v) return JS_UNDEFINED;
	if (JS_IsNumber(val)) {
		double d = 0.0;
		if (JS_ToFloat64(ctx, &d, val) < 0) return JS_EXCEPTION;
		if (magic == 0) {
			if ((p->v->fallback & 1u) || p->v->x != d) {
				p->v->x = d;
				if (p->v->fallback & 1u) {
					JS_FreeValue(ctx, p->ex_x);
					p->ex_x = JS_UNDEFINED;
					p->v->fallback &= (uint8_t)~1u;
				}
				if (p->v->ui_watch) g_ui_geom_rev++;
			}
		} else {
			if ((p->v->fallback & 2u) || p->v->y != d) {
				p->v->y = d;
				if (p->v->fallback & 2u) {
					JS_FreeValue(ctx, p->ex_y);
					p->ex_y = JS_UNDEFINED;
					p->v->fallback &= (uint8_t)~2u;
				}
				if (p->v->ui_watch) g_ui_geom_rev++;
			}
		}
	} else {
		if (magic == 0) {
			JS_FreeValue(ctx, p->ex_x);
			p->ex_x = JS_DupValue(ctx, val);
			p->v->fallback |= 1u;
		} else {
			JS_FreeValue(ctx, p->ex_y);
			p->ex_y = JS_DupValue(ctx, val);
			p->v->fallback |= 2u;
		}
		if (p->v->ui_watch) g_ui_geom_rev++;
	}
	return JS_UNDEFINED;
}

static JSValue pt_set_to(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	rf3_pt_t *p = (rf3_pt_t *)JS_GetOpaque(this_val, g_pt_class_id);
	if (!p || !p->v) return JS_DupValue(ctx, this_val);
	JSValueConst ax = argc > 0 ? argv[0] : JS_UNDEFINED;
	JSValueConst ay = (argc > 1 && !JS_IsUndefined(argv[1])) ? argv[1] : ax;
	if (JS_IsNumber(ax) && JS_IsNumber(ay)) {
		double dx = 0.0, dy = 0.0;
		if (JS_ToFloat64(ctx, &dx, ax) < 0 || JS_ToFloat64(ctx, &dy, ay) < 0)
			return JS_EXCEPTION;
		int changed = (p->v->fallback != 0) || p->v->x != dx || p->v->y != dy;
		p->v->x = dx;
		p->v->y = dy;
		if (p->v->fallback) {
			JS_FreeValue(ctx, p->ex_x); p->ex_x = JS_UNDEFINED;
			JS_FreeValue(ctx, p->ex_y); p->ex_y = JS_UNDEFINED;
			p->v->fallback = 0;
		}
		if (changed && p->v->ui_watch) g_ui_geom_rev++;
	} else {
		JSValue r = pt_set_xy(ctx, this_val, ax, 0);
		if (JS_IsException(r)) return JS_EXCEPTION;
		JS_FreeValue(ctx, r);
		r = pt_set_xy(ctx, this_val, ay, 1);
		if (JS_IsException(r)) return JS_EXCEPTION;
		JS_FreeValue(ctx, r);
	}
	return JS_DupValue(ctx, this_val);
}

static JSValue make_pt_obj(JSContext *ctx, double x, double y, rf3_vec2_t **out_v)
{
	rf3_vec2_t *v = vec2_new(x, y);
	if (!v) return JS_ThrowOutOfMemory(ctx);
	rf3_pt_t *p = (rf3_pt_t *)calloc(1, sizeof(*p));
	if (!p) { vec2_unref(v); return JS_ThrowOutOfMemory(ctx); }
	p->v = v;
	p->ex_x = JS_UNDEFINED;
	p->ex_y = JS_UNDEFINED;
	JSValue obj = JS_NewObjectClass(ctx, (int)g_pt_class_id);
	if (JS_IsException(obj)) {
		vec2_unref(v);
		free(p);
		return JS_EXCEPTION;
	}
	JS_SetOpaque(obj, p);
	if (out_v) {
		v->refcnt++;
		*out_v = v;
	}
	return obj;
}

/* Field magic ids for rf3_node_t C getters/setters (<= 31 bits in fallback_mask). */
enum {
	NF_VISIBLE = 0,
	NF_EXISTS,
	NF_FIXED,
	NF_KIND,
	NF_X,
	NF_Y,
	NF_SCALE,
	NF_ANCHOR,
	NF_ROTATION,
	NF_ANGLE,
	NF_ALPHA,
	NF_TINT,
	NF_TEX,
	NF_FW,
	NF_FH,
	NF_UFW,
	NF_UFH,
	NF_FRAME,
	NF_COLS,
	NF_UVT,
	NF_UVF,
	NF_U0,
	NF_V0,
	NF_U1,
	NF_V1,
	NF_W,
	NF_H,
	NF_COLOR,
	NF_CHILDREN,
	NF_BMPSRC,
	NF_BLEND,
	NF_COUNT
};

static const char *const g_nf_names[NF_COUNT] = {
	"visible", "exists", "fixedToCamera", "_kind",
	"x", "y", "scale", "anchor",
	"rotation", "angle", "alpha", "tint",
	"_tex", "_fw", "_fh", "_ufw", "_ufh",
	"_frame", "_cols", "_uvt", "_uvf",
	"_u0", "_v0", "_u1", "_v1",
	"_w", "_h", "_color",
	"children", "_bmpSrc", "blendMode"
};

struct rf3_node {
	uint32_t fallback_mask; /* bit NF_* set -> read/write exact JSValue in `exotic` */
	uint32_t undef_mask;    /* bit NF_* set -> property currently JS_UNDEFINED (for _kind/_tex/etc) */
	uint8_t visible;
	uint8_t exists;
	uint8_t fixed;
	uint8_t tex_null;       /* 1 if _tex === null */
	uint8_t has_bmp;        /* 1 if _bmpSrc is truthy */
	uint8_t has_children;   /* 1 if children !== undefined */
	uint8_t has_input;      /* 1 if input handler enabled */
	uint8_t is_group;       /* 1 if Group */
	uint8_t uv_pack_state;  /* M88: 0=dirty, 1=packed zoom=1, 2=packed zoom_world */
	uint8_t blend_add;      /* M89: 1 if blendMode === PIXI.blendModes.ADD (1) */
	double kind_d;
	double x, y;
	double fw, fh, ufw, ufh;
	double frame_d, cols_d;
	double uvt_d, uvf_d;
	double u0, v0, u1, v1;
	int32_t qu0, qv0, qu1, qv1;
	double w_d, h_d, color_d;
	double tint_d, alpha, rot, angle;
	double tex_d;
	double blend_d;
	rf3_vec2_t *scale_v;
	rf3_vec2_t *anchor_v;
	JSValue scale_obj;
	JSValue anchor_obj;
	JSValue children_obj;
	JSValue bmp_obj;
	JSValue exotic;         /* lazily allocated JSObject when fallback_mask != 0 */
};

static void node_finalizer(JSRuntime *rt, JSValue val)
{
	rf3_node_t *n = (rf3_node_t *)JS_GetOpaque(val, g_node_class_id);
	if (!n) return;
	JS_FreeValueRT(rt, n->scale_obj);
	JS_FreeValueRT(rt, n->anchor_obj);
	JS_FreeValueRT(rt, n->children_obj);
	JS_FreeValueRT(rt, n->bmp_obj);
	JS_FreeValueRT(rt, n->exotic);
	vec2_unref(n->scale_v);
	vec2_unref(n->anchor_v);
	free(n);
}

static void node_gc_mark(JSRuntime *rt, JSValueConst val, JS_MarkFunc *mark_func)
{
	rf3_node_t *n = (rf3_node_t *)JS_GetOpaque(val, g_node_class_id);
	if (!n) return;
	JS_MarkValue(rt, n->scale_obj, mark_func);
	JS_MarkValue(rt, n->anchor_obj, mark_func);
	JS_MarkValue(rt, n->children_obj, mark_func);
	JS_MarkValue(rt, n->bmp_obj, mark_func);
	JS_MarkValue(rt, n->exotic, mark_func);
}

static const JSClassDef g_node_class_def = {
	"RF3Node",
	node_finalizer,
	node_gc_mark,
	NULL,
	NULL
};

static int node_store_exotic(JSContext *ctx, rf3_node_t *n, int magic, JSValueConst val)
{
	if (JS_IsUndefined(n->exotic)) {
		n->exotic = JS_NewObject(ctx);
		if (JS_IsException(n->exotic)) {
			n->exotic = JS_UNDEFINED;
			return -1;
		}
	}
	if (JS_SetPropertyStr(ctx, n->exotic, g_nf_names[magic], JS_DupValue(ctx, val)) < 0)
		return -1;
	n->fallback_mask |= (1u << magic);
	n->undef_mask &= ~(1u << magic);
	return 0;
}

static int node_store_exotic_eq(JSContext *ctx, rf3_node_t *n, int magic,
                                JSValueConst val, int *changed_out)
{
	uint32_t bit = 1u << magic;
	if ((n->fallback_mask & bit) && !JS_IsUndefined(n->exotic)) {
		JSValue prev = JS_GetPropertyStr(ctx, n->exotic, g_nf_names[magic]);
		if (JS_IsException(prev)) return -1;
		bool same = JS_IsSameValue(ctx, prev, val);
		JS_FreeValue(ctx, prev);
		if (same) {
			if (changed_out) *changed_out = 0;
			return 0;
		}
	}
	if (changed_out) *changed_out = 1;
	return node_store_exotic(ctx, n, magic, val);
}

static void node_clear_exotic(JSContext *ctx, rf3_node_t *n, int magic)
{
	uint32_t bit = 1u << magic;
	int had = (n->fallback_mask & bit) != 0;
	n->fallback_mask &= ~bit;
	n->undef_mask &= ~bit;
	if (had && !JS_IsUndefined(n->exotic)) {
		if (n->fallback_mask == 0) {
			JS_FreeValue(ctx, n->exotic);
			n->exotic = JS_UNDEFINED;
		} else {
			(void)JS_SetPropertyStr(ctx, n->exotic, g_nf_names[magic], JS_UNDEFINED);
		}
	}
}

static double *node_num_ptr(rf3_node_t *n, int magic)
{
	switch (magic) {
	case NF_KIND:     return &n->kind_d;
	case NF_X:        return &n->x;
	case NF_Y:        return &n->y;
	case NF_ROTATION: return &n->rot;
	case NF_ANGLE:    return &n->angle;
	case NF_ALPHA:    return &n->alpha;
	case NF_TINT:     return &n->tint_d;
	case NF_FW:       return &n->fw;
	case NF_FH:       return &n->fh;
	case NF_UFW:      return &n->ufw;
	case NF_UFH:      return &n->ufh;
	case NF_FRAME:    return &n->frame_d;
	case NF_COLS:     return &n->cols_d;
	case NF_UVT:      return &n->uvt_d;
	case NF_UVF:      return &n->uvf_d;
	case NF_U0:       return &n->u0;
	case NF_V0:       return &n->v0;
	case NF_U1:       return &n->u1;
	case NF_V1:       return &n->v1;
	case NF_W:        return &n->w_d;
	case NF_H:        return &n->h_d;
	case NF_COLOR:    return &n->color_d;
	case NF_BLEND:    return &n->blend_d;
	default:          return NULL;
	}
}

static JSValue node_get(JSContext *ctx, JSValueConst this_val, int magic)
{
	rf3_node_t *n = (rf3_node_t *)JS_GetOpaque(this_val, g_node_class_id);
	if (!n) return JS_UNDEFINED;
	if (magic == NF_SCALE) return JS_DupValue(ctx, n->scale_obj);
	if (magic == NF_ANCHOR) return JS_DupValue(ctx, n->anchor_obj);
	if (magic == NF_CHILDREN) return JS_DupValue(ctx, n->children_obj);
	if (magic == NF_BMPSRC) return JS_DupValue(ctx, n->bmp_obj);
	uint32_t bit = 1u << magic;
	if (n->fallback_mask & bit) {
		return JS_GetPropertyStr(ctx, n->exotic, g_nf_names[magic]);
	}
	if (n->undef_mask & bit) return JS_UNDEFINED;
	switch (magic) {
	case NF_VISIBLE:
		if (n->visible == 2) return JS_NULL;
		if (n->visible == 3) return JS_UNDEFINED;
		return JS_NewBool(ctx, n->visible);
	case NF_EXISTS:   return JS_NewBool(ctx, n->exists);
	case NF_FIXED:    return JS_NewBool(ctx, n->fixed);
	case NF_TEX:
		if (n->tex_null) return JS_NULL;
		return JS_NewFloat64(ctx, n->tex_d);
	default: {
		double *p = node_num_ptr(n, magic);
		return p ? JS_NewFloat64(ctx, *p) : JS_UNDEFINED;
	}
	}
}

static JSValue node_set(JSContext *ctx, JSValueConst this_val, JSValueConst val, int magic)
{
	rf3_node_t *n = (rf3_node_t *)JS_GetOpaque(this_val, g_node_class_id);
	if (!n) return JS_UNDEFINED;
	uint32_t bit = 1u << magic;
	int ui_rel = n->has_input;

	switch (magic) {
	case NF_VISIBLE:
		if (JS_IsBool(val) || JS_IsNull(val) || JS_IsUndefined(val)) {
			uint8_t b = JS_IsBool(val) ? (uint8_t)(JS_ToBool(ctx, val) != 0)
			          : JS_IsNull(val) ? 2u : 3u;
			if ((n->fallback_mask & bit) || n->visible != b) {
				n->visible = b;
				node_clear_exotic(ctx, n, magic);
				if (ui_rel) g_ui_geom_rev++;
			}
		} else {
			int changed = 1;
			if (node_store_exotic_eq(ctx, n, magic, val, &changed) < 0) return JS_EXCEPTION;
			if (changed && ui_rel) g_ui_geom_rev++;
		}
		return JS_UNDEFINED;
	case NF_EXISTS:
		if (JS_IsBool(val)) {
			uint8_t b = (uint8_t)(JS_ToBool(ctx, val) != 0);
			if ((n->fallback_mask & bit) || n->exists != b) {
				n->exists = b;
				node_clear_exotic(ctx, n, magic);
				if (ui_rel) g_ui_geom_rev++;
			}
		} else {
			int changed = 1;
			if (node_store_exotic_eq(ctx, n, magic, val, &changed) < 0) return JS_EXCEPTION;
			if (changed && ui_rel) g_ui_geom_rev++;
		}
		return JS_UNDEFINED;
	case NF_FIXED:
		if (JS_IsBool(val)) {
			uint8_t b = (uint8_t)(JS_ToBool(ctx, val) != 0);
			if ((n->fallback_mask & bit) || n->fixed != b) {
				n->fixed = b;
				node_clear_exotic(ctx, n, magic);
				if (ui_rel) g_ui_geom_rev++;
			}
		} else {
			int changed = 1;
			if (node_store_exotic_eq(ctx, n, magic, val, &changed) < 0) return JS_EXCEPTION;
			if (changed && ui_rel) g_ui_geom_rev++;
		}
		return JS_UNDEFINED;
	case NF_SCALE:
	case NF_ANCHOR: {
		JSValue *slot_obj = (magic == NF_SCALE) ? &n->scale_obj : &n->anchor_obj;
		rf3_vec2_t **slot_v = (magic == NF_SCALE) ? &n->scale_v : &n->anchor_v;
		JS_FreeValue(ctx, *slot_obj);
		*slot_obj = JS_DupValue(ctx, val);
		vec2_unref(*slot_v);
		*slot_v = NULL;
		rf3_pt_t *pt = (rf3_pt_t *)JS_GetOpaque(val, g_pt_class_id);
		if (pt && pt->v) {
			pt->v->refcnt++;
			*slot_v = pt->v;
			if (n->has_input) pt->v->ui_watch = 1;
			node_clear_exotic(ctx, n, magic);
		} else {
			n->fallback_mask |= bit;
			n->undef_mask &= ~bit;
			if (n->has_input) g_ui_geom_rev++;
		}
		if (ui_rel) g_ui_geom_rev++;
		return JS_UNDEFINED;
	}
	case NF_CHILDREN:
		JS_FreeValue(ctx, n->children_obj);
		n->children_obj = JS_DupValue(ctx, val);
		n->has_children = (uint8_t)(!JS_IsUndefined(val));
		if (n->has_children) n->is_group = 1;
		node_clear_exotic(ctx, n, magic);
		g_ui_geom_rev++;
		return JS_UNDEFINED;
	case NF_BMPSRC: {
		JS_FreeValue(ctx, n->bmp_obj);
		n->bmp_obj = JS_DupValue(ctx, val);
		int b = JS_ToBool(ctx, val);
		if (b < 0) return JS_EXCEPTION;
		n->has_bmp = (uint8_t)(b != 0);
		node_clear_exotic(ctx, n, magic);
		return JS_UNDEFINED;
	}
	case NF_TEX:
		if (JS_IsNull(val)) {
			n->tex_null = 1;
			n->tex_d = 0.0;
			node_clear_exotic(ctx, n, magic);
		} else if (JS_IsUndefined(val)) {
			n->tex_null = 0;
			n->tex_d = 0.0;
			node_clear_exotic(ctx, n, magic);
			n->undef_mask |= bit;
		} else if (JS_IsNumber(val)) {
			double d = 0.0;
			if (JS_ToFloat64(ctx, &d, val) < 0) return JS_EXCEPTION;
			n->tex_null = 0;
			n->tex_d = d;
			node_clear_exotic(ctx, n, magic);
		} else {
			n->tex_null = 0;
			if (node_store_exotic(ctx, n, magic, val) < 0) return JS_EXCEPTION;
		}
		return JS_UNDEFINED;
	default: {
		double *p = node_num_ptr(n, magic);
		if (!p) return JS_UNDEFINED;
		int geom = (magic == NF_X || magic == NF_Y || magic == NF_ROTATION || magic == NF_ANGLE ||
		            magic == NF_FW || magic == NF_FH);
		if (JS_IsNumber(val)) {
			double d = 0.0;
			if (JS_ToFloat64(ctx, &d, val) < 0) return JS_EXCEPTION;
			int changed = ((n->fallback_mask | n->undef_mask) & bit) != 0 || *p != d;
			*p = d;
			if (magic == NF_BLEND) n->blend_add = (d == 1.0) ? 1u : 0u;
			if (changed && magic >= NF_U0 && magic <= NF_V1) n->uv_pack_state = 0;
			node_clear_exotic(ctx, n, magic);
			if (changed && geom && ui_rel) g_ui_geom_rev++;
		} else if (JS_IsUndefined(val)) {
			/* Note: `walk` uses `o._kind === 1`, `o.x || 0` etc. For fields that
			 * can legitimately be undefined (`_kind`, `blendMode`), keep fast path; for numeric
			 * render fields (`x`, `y`, `alpha`, `tint`, etc.), mark fallback so
			 * exact JS coercion runs if ever set to undefined. */
			if (magic == NF_KIND || magic == NF_BLEND) {
				*p = 0.0;
				if (magic == NF_BLEND) n->blend_add = 0;
				node_clear_exotic(ctx, n, magic);
				n->undef_mask |= bit;
			} else {
				int changed = 1;
				if (node_store_exotic_eq(ctx, n, magic, val, &changed) < 0) return JS_EXCEPTION;
				if (changed && geom && ui_rel) g_ui_geom_rev++;
			}
		} else {
			int changed = 1;
			if (node_store_exotic_eq(ctx, n, magic, val, &changed) < 0) return JS_EXCEPTION;
			if (changed && geom && ui_rel) g_ui_geom_rev++;
		}
		return JS_UNDEFINED;
	}
	}
}

static JSValue js_pt_new(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	double x = 0.0, y = 0.0;
	if (argc > 0 && !JS_IsUndefined(argv[0]) && JS_ToFloat64(ctx, &x, argv[0]) < 0)
		return JS_EXCEPTION;
	if (argc > 1 && !JS_IsUndefined(argv[1]) && JS_ToFloat64(ctx, &y, argv[1]) < 0)
		return JS_EXCEPTION;
	return make_pt_obj(ctx, x, y, NULL);
}

static JSValue js_node_new(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	double x = 0.0, y = 0.0;
	if (argc > 0 && JS_IsNumber(argv[0]) && JS_ToFloat64(ctx, &x, argv[0]) < 0) return JS_EXCEPTION;
	if (argc > 1 && JS_IsNumber(argv[1]) && JS_ToFloat64(ctx, &y, argv[1]) < 0) return JS_EXCEPTION;

	rf3_node_t *n = (rf3_node_t *)calloc(1, sizeof(*n));
	if (!n) return JS_ThrowOutOfMemory(ctx);

	n->visible = 1;
	n->exists = 1;
	n->fixed = 0;
	n->tex_null = 0;
	n->undef_mask = (1u << NF_KIND) | (1u << NF_TEX) | (1u << NF_BLEND);
	n->x = x;
	n->y = y;
	n->alpha = 1.0;
	n->tint_d = (double)0xffffff;
	n->cols_d = 1.0;
	n->uvt_d = -1.0;
	n->uvf_d = -1.0;
	n->u1 = 1.0;
	n->v1 = 1.0;
	n->color_d = (double)0xffffffffu;
	n->scale_obj = JS_UNDEFINED;
	n->anchor_obj = JS_UNDEFINED;
	n->children_obj = JS_UNDEFINED;
	n->bmp_obj = JS_UNDEFINED;
	n->exotic = JS_UNDEFINED;

	n->scale_obj = make_pt_obj(ctx, 1.0, 1.0, &n->scale_v);
	if (JS_IsException(n->scale_obj)) {
		free(n);
		return JS_EXCEPTION;
	}
	n->anchor_obj = make_pt_obj(ctx, 0.0, 0.0, &n->anchor_v);
	if (JS_IsException(n->anchor_obj)) {
		JS_FreeValue(ctx, n->scale_obj);
		vec2_unref(n->scale_v);
		free(n);
		return JS_EXCEPTION;
	}

	JSValue obj = JS_NewObjectClass(ctx, (int)g_node_class_id);
	if (JS_IsException(obj)) {
		JS_FreeValue(ctx, n->scale_obj);
		JS_FreeValue(ctx, n->anchor_obj);
		vec2_unref(n->scale_v);
		vec2_unref(n->anchor_v);
		free(n);
		return JS_EXCEPTION;
	}
	JS_SetOpaque(obj, n);
	return obj;
}

static JSValue js_node_mark_input(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)ctx; (void)this_val;
	if (argc > 0) {
		rf3_node_t *n = (rf3_node_t *)JS_GetOpaque(argv[0], g_node_class_id);
		if (n) {
			n->has_input = 1;
			if (n->scale_v) n->scale_v->ui_watch = 1;
			if (n->anchor_v) n->anchor_v->ui_watch = 1;
		}
	}
	g_ui_geom_rev++;
	return JS_UNDEFINED;
}

static JSValue js_node_ui_watch(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	if (argc < 1) return JS_FALSE;
	rf3_node_t *n = (rf3_node_t *)JS_GetOpaque(argv[0], g_node_class_id);
	if (!n || n->fallback_mask != 0 || !n->scale_v || !n->anchor_v ||
	    n->scale_v->fallback || n->anchor_v->fallback)
		return JS_FALSE;
	int on = (argc < 2) ? 1 : (JS_ToBool(ctx, argv[1]) > 0);
	if (on) {
		n->has_input = 1;
		n->scale_v->ui_watch = 1;
		n->anchor_v->ui_watch = 1;
	}
	return JS_TRUE;
}

static JSValue js_ui_geom_rev(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val; (void)argc; (void)argv;
	return JS_NewUint32(ctx, g_ui_geom_rev);
}

static JSValue js_ui_geom_bump(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)ctx; (void)this_val; (void)argc; (void)argv;
	g_ui_geom_rev++;
	return JS_UNDEFINED;
}

#define RF3_PROP_FLAGS (JS_PROP_CONFIGURABLE | JS_PROP_ENUMERABLE)

static const JSCFunctionListEntry g_pt_proto_funcs[] = {
	JS_CGETSET_MAGIC_DEF2("x", pt_get_xy, pt_set_xy, 0, RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("y", pt_get_xy, pt_set_xy, 1, RF3_PROP_FLAGS),
	JS_CFUNC_DEF("setTo", 2, pt_set_to),
	JS_CFUNC_DEF("set", 2, pt_set_to),
};

static const JSCFunctionListEntry g_node_proto_funcs[] = {
	JS_CGETSET_MAGIC_DEF2("visible",       node_get, node_set, NF_VISIBLE,  RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("exists",        node_get, node_set, NF_EXISTS,   RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("fixedToCamera", node_get, node_set, NF_FIXED,    RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_kind",         node_get, node_set, NF_KIND,     RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("x",             node_get, node_set, NF_X,        RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("y",             node_get, node_set, NF_Y,        RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("scale",         node_get, node_set, NF_SCALE,    RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("anchor",        node_get, node_set, NF_ANCHOR,   RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("rotation",      node_get, node_set, NF_ROTATION, RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("angle",         node_get, node_set, NF_ANGLE,    RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("alpha",         node_get, node_set, NF_ALPHA,    RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("tint",          node_get, node_set, NF_TINT,     RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_tex",          node_get, node_set, NF_TEX,      RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_fw",           node_get, node_set, NF_FW,       RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_fh",           node_get, node_set, NF_FH,       RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_ufw",          node_get, node_set, NF_UFW,      RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_ufh",          node_get, node_set, NF_UFH,      RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_frame",        node_get, node_set, NF_FRAME,    RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_cols",         node_get, node_set, NF_COLS,     RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_uvt",          node_get, node_set, NF_UVT,      RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_uvf",          node_get, node_set, NF_UVF,      RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_u0",           node_get, node_set, NF_U0,       RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_v0",           node_get, node_set, NF_V0,       RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_u1",           node_get, node_set, NF_U1,       RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_v1",           node_get, node_set, NF_V1,       RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_w",            node_get, node_set, NF_W,        RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_h",            node_get, node_set, NF_H,        RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_color",        node_get, node_set, NF_COLOR,    RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("children",      node_get, node_set, NF_CHILDREN, RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("_bmpSrc",       node_get, node_set, NF_BMPSRC,   RF3_PROP_FLAGS),
	JS_CGETSET_MAGIC_DEF2("blendMode",     node_get, node_set, NF_BLEND,    RF3_PROP_FLAGS),
};

int rf3_node_init(JSContext *ctx, JSValueConst rf3_obj)
{
	if (!ctx || !JS_IsObject(rf3_obj)) return -1;
	JSRuntime *rt = JS_GetRuntime(ctx);
	JS_NewClassID(rt, &g_pt_class_id);
	JS_NewClassID(rt, &g_node_class_id);
	if (!JS_IsRegisteredClass(rt, g_pt_class_id)) {
		if (JS_NewClass(rt, g_pt_class_id, &g_pt_class_def) < 0) return -1;
	}
	if (!JS_IsRegisteredClass(rt, g_node_class_id)) {
		if (JS_NewClass(rt, g_node_class_id, &g_node_class_def) < 0) return -1;
	}

	JSValue pt_proto = JS_NewObject(ctx);
	if (JS_IsException(pt_proto)) return -1;
	JS_SetPropertyFunctionList(ctx, pt_proto, g_pt_proto_funcs,
	                           (int)(sizeof(g_pt_proto_funcs) / sizeof(g_pt_proto_funcs[0])));
	JS_SetClassProto(ctx, g_pt_class_id, JS_DupValue(ctx, pt_proto));

	JSValue node_proto = JS_NewObject(ctx);
	if (JS_IsException(node_proto)) { JS_FreeValue(ctx, pt_proto); return -1; }
	JS_SetPropertyFunctionList(ctx, node_proto, g_node_proto_funcs,
	                           (int)(sizeof(g_node_proto_funcs) / sizeof(g_node_proto_funcs[0])));
	JS_SetClassProto(ctx, g_node_class_id, JS_DupValue(ctx, node_proto));

	if (JS_SetPropertyStr(ctx, rf3_obj, "node_version", JS_NewInt32(ctx, 1)) < 0 ||
	    JS_SetPropertyStr(ctx, rf3_obj, "pt_proto", pt_proto) < 0 ||
	    JS_SetPropertyStr(ctx, rf3_obj, "node_proto", node_proto) < 0 ||
	    JS_SetPropertyStr(ctx, rf3_obj, "pt_new", JS_NewCFunction(ctx, js_pt_new, "pt_new", 2)) < 0 ||
	    JS_SetPropertyStr(ctx, rf3_obj, "node_new", JS_NewCFunction(ctx, js_node_new, "node_new", 2)) < 0 ||
	    JS_SetPropertyStr(ctx, rf3_obj, "node_mark_input", JS_NewCFunction(ctx, js_node_mark_input, "node_mark_input", 1)) < 0 ||
	    JS_SetPropertyStr(ctx, rf3_obj, "node_ui_watch", JS_NewCFunction(ctx, js_node_ui_watch, "node_ui_watch", 2)) < 0 ||
	    JS_SetPropertyStr(ctx, rf3_obj, "ui_geom_rev", JS_NewCFunction(ctx, js_ui_geom_rev, "ui_geom_rev", 0)) < 0 ||
	    JS_SetPropertyStr(ctx, rf3_obj, "ui_geom_bump", JS_NewCFunction(ctx, js_ui_geom_bump, "ui_geom_bump", 0)) < 0)
		return -1;
	return 0;
}

/* ============================================================================
 * Whole-stage walker & stable group sort
 * ============================================================================ */

struct rf3_walk {
	JSAtom a_visible, a_exists, a_x, a_y, a_fixedToCamera;
	JSAtom a_kind, a_children, a_length;
	JSAtom a_w, a_fh, a_fw, a_scale, a_anchor, a_color, a_alpha, a_h;
	JSAtom a_bmpSrc, a_dirty, a_syncTex, a_tex;
	JSAtom a_frame, a_uvt, a_uvf, a_u0, a_v0, a_u1, a_v1;
	JSAtom a_cols, a_ufw, a_ufh, a_tint, a_rotation, a_angle, a_blendMode;

	/* M71: Camera coordinates stay original; only world draw geometry projects. */
	double map_zoom, viewport_width, viewport_height;

	/* Reusable scratch buffers for stable group sort (never retain JSValues across calls). */
	size_t sort_cap;
	JSValue *sort_items;
	double *sort_keys;
	uint32_t *sort_order;
	uint32_t *sort_tmp;

	rf3_walk_stats_t stats;
};

/* Exact JS ToInt32 semantics (matching rf3_retained.c and QuickJS `| 0`).
 * M88: Keep the non-finite / out-of-range fmod(trunc(x)) path out-of-line so
 * walk_node_fast stays compact inside Cortex-A9's 32 KiB L1 I-Cache. */
#if defined(__GNUC__) || defined(__clang__)
__attribute__((noinline))
#endif
static int32_t to_i32_slow(double x)
{
	if (!isfinite(x)) return 0;
	double m = fmod(trunc(x), 4294967296.0);
	if (m < 0.0) m += 4294967296.0;
	if (m >= 2147483648.0) m -= 4294967296.0;
	return (int32_t)m;
}

static inline int32_t to_i32(double x)
{
	if (x >= -2147483648.0 && x <= 2147483647.0)
		return (int32_t)x;
	return to_i32_slow(x);
}

/* Match phaser.js packQuadUV. At 120/140% a truncated far edge can make
 * the first opaque map scanline sample the transparent half of the tile. */
static inline void pack_quad_uv(int32_t *b, int zoom_world,
                                double u0, double v0, double u1, double v1)
{
	double bias = zoom_world ? 0.5 : 0.0;
	b[6] = to_i32(u0 * 4096.0 + bias);
	b[7] = to_i32(v0 * 4096.0 + bias);
	b[8] = to_i32(u1 * 4096.0 + bias);
	b[9] = to_i32(v1 * 4096.0 + bias);
}

static inline void pack_node_uv(int32_t *b, rf3_node_t *n, int zoom_world)
{
	uint8_t want = zoom_world ? 2u : 1u;
	if (n->uv_pack_state != want) {
		double bias = zoom_world ? 0.5 : 0.0;
		n->qu0 = to_i32(n->u0 * 4096.0 + bias);
		n->qv0 = to_i32(n->v0 * 4096.0 + bias);
		n->qu1 = to_i32(n->u1 * 4096.0 + bias);
		n->qv1 = to_i32(n->v1 * 4096.0 + bias);
		n->uv_pack_state = want;
	}
	b[6] = n->qu0;
	b[7] = n->qv0;
	b[8] = n->qu1;
	b[9] = n->qv1;
}

static int prop_f64(JSContext *ctx, JSValueConst obj, JSAtom atom, double *out)
{
	JSValue v = JS_GetProperty(ctx, obj, atom);
	if (JS_IsException(v)) return -1;
	int r = JS_ToFloat64(ctx, out, v);
	JS_FreeValue(ctx, v);
	return r < 0 ? -1 : 0;
}

static int prop_bool(JSContext *ctx, JSValueConst obj, JSAtom atom, int *out)
{
	JSValue v = JS_GetProperty(ctx, obj, atom);
	if (JS_IsException(v)) return -1;
	int b = JS_ToBool(ctx, v);
	JS_FreeValue(ctx, v);
	if (b < 0) return -1;
	*out = b;
	return 0;
}

static int prop_point_xy(JSContext *ctx, JSValueConst obj, JSAtom point_atom,
                         JSAtom ax, JSAtom ay, double *ox, double *oy)
{
	JSValue pt = JS_GetProperty(ctx, obj, point_atom);
	if (JS_IsException(pt)) return -1;
	int r = prop_f64(ctx, pt, ax, ox);
	if (r == 0) r = prop_f64(ctx, pt, ay, oy);
	JS_FreeValue(ctx, pt);
	return r;
}

void rf3_walk_set_map_view(rf3_walk_t *w, double zoom,
                           double viewport_width, double viewport_height)
{
	if (!w) return;
	/* No shrink or unapproved intermediate zoom; NaN/infinities also select 1. */
	w->map_zoom = (zoom == 1.2 || zoom == 1.4) ? zoom : 1.0;
	/* Keep the positive 16x clip dimensions representable on the command wire. */
	w->viewport_width = (isfinite(viewport_width) && viewport_width > 0.0 &&
	                     viewport_width <= 2147483647.0 / 16.0) ? viewport_width : 950.0;
	w->viewport_height = (isfinite(viewport_height) && viewport_height > 0.0 &&
	                      viewport_height <= 2147483647.0 / 16.0) ? viewport_height : 720.0;
}

rf3_walk_t *rf3_walk_create(JSContext *ctx)
{
	rf3_walk_t *w = (rf3_walk_t *)calloc(1, sizeof(*w));
	if (!w) return NULL;
	rf3_walk_set_map_view(w, 1.0, 950.0, 720.0);
#define INIT_ATOM(field, name) do { \
	w->field = JS_NewAtom(ctx, name); \
	if (w->field == JS_ATOM_NULL) { rf3_walk_destroy(w, ctx); return NULL; } \
} while (0)
	INIT_ATOM(a_visible, "visible");
	INIT_ATOM(a_exists, "exists");
	INIT_ATOM(a_x, "x");
	INIT_ATOM(a_y, "y");
	INIT_ATOM(a_fixedToCamera, "fixedToCamera");
	INIT_ATOM(a_kind, "_kind");
	INIT_ATOM(a_children, "children");
	INIT_ATOM(a_length, "length");
	INIT_ATOM(a_w, "_w");
	INIT_ATOM(a_fh, "_fh");
	INIT_ATOM(a_fw, "_fw");
	INIT_ATOM(a_scale, "scale");
	INIT_ATOM(a_anchor, "anchor");
	INIT_ATOM(a_color, "_color");
	INIT_ATOM(a_alpha, "alpha");
	INIT_ATOM(a_h, "_h");
	INIT_ATOM(a_bmpSrc, "_bmpSrc");
	INIT_ATOM(a_dirty, "_dirty");
	INIT_ATOM(a_syncTex, "syncTex");
	INIT_ATOM(a_tex, "_tex");
	INIT_ATOM(a_frame, "_frame");
	INIT_ATOM(a_uvt, "_uvt");
	INIT_ATOM(a_uvf, "_uvf");
	INIT_ATOM(a_u0, "_u0");
	INIT_ATOM(a_v0, "_v0");
	INIT_ATOM(a_u1, "_u1");
	INIT_ATOM(a_v1, "_v1");
	INIT_ATOM(a_cols, "_cols");
	INIT_ATOM(a_ufw, "_ufw");
	INIT_ATOM(a_ufh, "_ufh");
	INIT_ATOM(a_tint, "tint");
	INIT_ATOM(a_rotation, "rotation");
	INIT_ATOM(a_angle, "angle");
	INIT_ATOM(a_blendMode, "blendMode");
#undef INIT_ATOM
	return w;
}

void rf3_walk_destroy(rf3_walk_t *w, JSContext *ctx)
{
	if (!w) return;
#define FREE_ATOM(field) do { if (w->field != JS_ATOM_NULL) JS_FreeAtom(ctx, w->field); } while (0)
	FREE_ATOM(a_visible); FREE_ATOM(a_exists); FREE_ATOM(a_x); FREE_ATOM(a_y);
	FREE_ATOM(a_fixedToCamera); FREE_ATOM(a_kind); FREE_ATOM(a_children); FREE_ATOM(a_length);
	FREE_ATOM(a_w); FREE_ATOM(a_fh); FREE_ATOM(a_fw); FREE_ATOM(a_scale); FREE_ATOM(a_anchor);
	FREE_ATOM(a_color); FREE_ATOM(a_alpha); FREE_ATOM(a_h);
	FREE_ATOM(a_bmpSrc); FREE_ATOM(a_dirty); FREE_ATOM(a_syncTex); FREE_ATOM(a_tex);
	FREE_ATOM(a_frame); FREE_ATOM(a_uvt); FREE_ATOM(a_uvf);
	FREE_ATOM(a_u0); FREE_ATOM(a_v0); FREE_ATOM(a_u1); FREE_ATOM(a_v1);
	FREE_ATOM(a_cols); FREE_ATOM(a_ufw); FREE_ATOM(a_ufh);
	FREE_ATOM(a_tint); FREE_ATOM(a_rotation); FREE_ATOM(a_angle); FREE_ATOM(a_blendMode);
#undef FREE_ATOM
	free(w->sort_items);
	free(w->sort_keys);
	free(w->sort_order);
	free(w->sort_tmp);
	free(w);
}

typedef struct {
	rf3_walk_t *w;
	JSContext *ctx;
	double cam_x, cam_y;
	double zoom, viewport_width, viewport_height;
	double center_x, center_y;
	int zoomed, clip_on;
	int32_t *cmds;
	size_t cap;
	size_t used;
	rf3_walk_tex_dim_fn tex_dim;
	void *tex_dim_ud;
} walk_ctx_t;

/* Called only immediately before an actual zoomed draw. Reserve marker + draw
 * atomically, so truncation never leaves a clip marker with no following draw.
 * Zoom 1 bypasses this helper and retains the legacy command write masks. */
static int prepare_clip_draw(walk_ctx_t *wc, int fixed)
{
	int clip_on = !fixed;
	if (clip_on != wc->clip_on) {
		if (wc->cap - wc->used < 2) return 0;
		int32_t *b = wc->cmds + wc->used * RF3_WALK_CMD_STRIDE;
		memset(b, 0, RF3_WALK_CMD_STRIDE * sizeof(*b));
		b[0] = 4;
		b[1] = clip_on;
		b[4] = to_i32(wc->viewport_width * 16.0);
		b[5] = to_i32(wc->viewport_height * 16.0);
		wc->used++;
		wc->clip_on = clip_on;
	}
	return 1;
}

static int text_in_map_view(const walk_ctx_t *wc, double x, double y, double tw, double th)
{
	double minx = x < x + tw ? x : x + tw;
	double maxx = x > x + tw ? x : x + tw;
	double miny = y < y + th ? y : y + th;
	double maxy = y > y + th ? y : y + th;
	/* Positive comparisons also retain text's legacy rejection of NaN geometry. */
	return maxx >= -8.0 && maxy >= -8.0 &&
	       minx <= wc->viewport_width + 8.0 && miny <= wc->viewport_height + 8.0;
}

static int walk_node(walk_ctx_t *wc, JSValueConst o, double ox, double oy,
                     int fixed_chain, double alpha_mul, int depth, int prechecked);

/* M55: Zero-JS_GetProperty fast path for `rf3_node_t` objects with no exotic fields. */
static int walk_node_fast(walk_ctx_t *wc, rf3_node_t *n, double ox, double oy,
                          int fixed_chain, double alpha_mul, int depth, int prechecked)
{
	rf3_walk_t *w = wc->w;
	JSContext *ctx = wc->ctx;
	w->stats.fast_nodes++;

	if (!prechecked) {
		if (n->visible != 1 || !n->exists) {
			w->stats.fast_hidden++;
			w->stats.nodes_skipped_hidden++;
			return 0;
		}
	}

	double px = ox + n->x, py = oy + n->y;
	int fixed = fixed_chain || n->fixed;
	double camx = fixed ? 0.0 : wc->cam_x;
	double camy = fixed ? 0.0 : wc->cam_y;
	int zoom_world = wc->zoomed && !fixed;

	/* Text node: _kind === 1 */
	if (!(n->undef_mask & (1u << NF_KIND)) && n->kind_d == 1.0) {
		double tw = n->w_d * n->scale_v->x;
		double th = n->fh * n->scale_v->y;
		double tx = px - tw * n->anchor_v->x - camx;
		double ty = py - th * n->anchor_v->y - camy;
		if (zoom_world) {
			/* Project the anchor point, not the already anchor-shifted text rect. */
			tx = wc->center_x + ((px - camx) - wc->center_x) * wc->zoom - tw * n->anchor_v->x;
			ty = wc->center_y + ((py - camy) - wc->center_y) * wc->zoom - th * n->anchor_v->y;
		}
		if (zoom_world ? text_in_map_view(wc, tx, ty, tw, th) :
		    (tx > -tw - 8.0 && ty > -th - 8.0 && tx < 1288.0 && ty < 728.0)) {
			uint32_t ucol = (uint32_t)to_i32(n->color_d);
			int32_t a = (n->alpha == 1.0 && alpha_mul == 1.0)
				? (int32_t)((ucol >> 24) & 0xffu)
				: to_i32(floor((double)((ucol >> 24) & 0xffu) * n->alpha * alpha_mul));
			int32_t final_col = (int32_t)(((uint32_t)a << 24) | (ucol & 0xffffffu));
			if (wc->used < wc->cap && (!wc->zoomed || prepare_clip_draw(wc, fixed))) {
				int32_t *b = wc->cmds + wc->used * RF3_WALK_CMD_STRIDE;
				b[0] = 2;
				b[1] = to_i32(n->h_d);
				b[2] = to_i32(tx * 16.0);
				b[3] = to_i32(ty * 16.0);
				b[10] = final_col;
				wc->used++;
				w->stats.texts_emitted++;
			}
		}
		return 0;
	}

	/* Group node: children !== undefined */
	if (n->has_children) {
		JSValue ch = JS_DupValue(ctx, n->children_obj);
		JSValue lv = JS_GetProperty(ctx, ch, w->a_length);
		if (JS_IsException(lv)) { JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION; }
		uint32_t len = 0;
		if (JS_ToUint32(ctx, &len, lv) < 0) { JS_FreeValue(ctx, lv); JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION; }
		JS_FreeValue(ctx, lv);
		for (uint32_t i = 0; i < len; i++) {
			JSValue k = JS_GetPropertyUint32(ctx, ch, i);
			if (JS_IsException(k)) { JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION; }
			rf3_node_t *cn = (rf3_node_t *)JS_GetOpaque(k, g_node_class_id);
			if (cn && cn->fallback_mask == 0 &&
			    cn->scale_v && cn->anchor_v &&
			    cn->scale_v->fallback == 0 && cn->anchor_v->fallback == 0) {
				if (cn->visible != 1 || !cn->exists) {
					w->stats.fast_hidden++;
					w->stats.nodes_skipped_hidden++;
					JS_FreeValue(ctx, k);
					continue;
				}
				w->stats.nodes_visited++;
				int r = (depth + 1 > RF3_WALK_MAX_DEPTH)
					? RF3_WALK_FALLBACK
					: walk_node_fast(wc, cn, px, py, fixed, alpha_mul, depth + 1, 1);
				JS_FreeValue(ctx, k);
				if (r != 0) { JS_FreeValue(ctx, ch); return r; }
				continue;
			}
			/* Mixed child (plain JS object or exotic fallback node). */
			int vis = 0, ex = 0;
			if (prop_bool(ctx, k, w->a_visible, &vis) < 0) {
				JS_FreeValue(ctx, k); JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION;
			}
			if (!vis) {
				w->stats.nodes_skipped_hidden++;
				JS_FreeValue(ctx, k);
				continue;
			}
			if (prop_bool(ctx, k, w->a_exists, &ex) < 0) {
				JS_FreeValue(ctx, k); JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION;
			}
			if (!ex) {
				w->stats.nodes_skipped_hidden++;
				JS_FreeValue(ctx, k);
				continue;
			}
			int r = walk_node(wc, k, px, py, fixed, alpha_mul, depth + 1, 1);
			JS_FreeValue(ctx, k);
			if (r != 0) { JS_FreeValue(ctx, ch); return r; }
		}
		JS_FreeValue(ctx, ch);
		return 0;
	}

	/* Dirty BitmapData sync BEFORE cull (preserves M43 GPU boundary & M46 rect upload). */
	if (n->has_bmp) {
		JSValue bmp = JS_DupValue(ctx, n->bmp_obj);
		int dirty = 0;
		if (prop_bool(ctx, bmp, w->a_dirty, &dirty) < 0) {
			JS_FreeValue(ctx, bmp);
			return RF3_WALK_EXCEPTION;
		}
		if (dirty) {
			JSValue sync_fn = JS_GetProperty(ctx, bmp, w->a_syncTex);
			if (JS_IsException(sync_fn)) {
				JS_FreeValue(ctx, bmp);
				return RF3_WALK_EXCEPTION;
			}
			JSValue nt = JS_Call(ctx, sync_fn, bmp, 0, NULL);
			JS_FreeValue(ctx, sync_fn);
			JS_FreeValue(ctx, bmp);
			if (JS_IsException(nt)) return RF3_WALK_EXCEPTION;
			if (JS_IsNumber(nt)) {
				double td = 0.0;
				if (JS_ToFloat64(ctx, &td, nt) < 0) { JS_FreeValue(ctx, nt); return RF3_WALK_EXCEPTION; }
				n->tex_null = 0;
				n->tex_d = td;
				node_clear_exotic(ctx, n, NF_TEX);
			} else if (JS_IsNull(nt)) {
				n->tex_null = 1;
				n->tex_d = 0.0;
				node_clear_exotic(ctx, n, NF_TEX);
			}
			JS_FreeValue(ctx, nt);
			w->stats.bmp_syncs++;
			/* Re-validate fast-node invariants after arbitrary JS inside syncTex(). */
			if (!n->scale_v || !n->anchor_v || n->fallback_mask != 0 ||
			    n->scale_v->fallback != 0 || n->anchor_v->fallback != 0)
				return RF3_WALK_FALLBACK;
		} else {
			JS_FreeValue(ctx, bmp);
		}
	}

	/* Texture presence */
	if (n->tex_null || (n->undef_mask & (1u << NF_TEX)) || n->tex_d == 0.0 || isnan(n->tex_d))
		return 0;

	double sw = n->fw * n->scale_v->x;
	double sh = n->fh * n->scale_v->y;
	double anx = n->anchor_v->x;
	double any = n->anchor_v->y;
	double sx = px - sw * anx - camx;
	double sy = py - sh * any - camy;
	if (zoom_world) {
		sx = wc->center_x + (sx - wc->center_x) * wc->zoom;
		sy = wc->center_y + (sy - wc->center_y) * wc->zoom;
		sw *= wc->zoom;
		sh *= wc->zoom;
	}

	/* Axis-aligned screen cull BEFORE UV computation (preserves exact lazy-UV semantics). */
	double minx = sx < sx + sw ? sx : sx + sw;
	double maxx = sx > sx + sw ? sx : sx + sw;
	double miny = sy < sy + sh ? sy : sy + sh;
	double maxy = sy > sy + sh ? sy : sy + sh;
	if (maxx < -8.0 || maxy < -8.0 ||
	    minx > (zoom_world ? wc->viewport_width + 8.0 : 1288.0) ||
	    miny > (zoom_world ? wc->viewport_height + 8.0 : 728.0)) return 0;

	int32_t tex_i = to_i32(n->tex_d);
	int32_t f = to_i32(n->frame_d);
	if (f < 0) f = 0;

	double u0, v0, u1, v1;
	if (n->uvt_d == n->tex_d && n->uvf_d == (double)f) {
		u0 = n->u0; v0 = n->v0; u1 = n->u1; v1 = n->v1;
	} else {
		int tw_i = 0, th_i = 0;
		if (wc->tex_dim) wc->tex_dim(wc->tex_dim_ud, tex_i, &tw_i, &th_i);
		double tw = tw_i ? (double)tw_i : 1.0;
		double th = th_i ? (double)th_i : 1.0;
		double cols = (n->cols_d != 0.0 && !isnan(n->cols_d)) ? n->cols_d : 1.0;
		double ufw = (n->ufw != 0.0 && !isnan(n->ufw)) ? n->ufw : n->fw;
		double ufh = (n->ufh != 0.0 && !isnan(n->ufh)) ? n->ufh : n->fh;
		double col = fmod((double)f, cols);
		double row = (double)to_i32((double)f / cols);
		double hu = 0.001 / tw, hv = 0.001 / th;
		u0 = (col * ufw) / tw;
		v0 = (row * ufh) / th;
		u1 = ((col + 1.0) * ufw) / tw - hu;
		v1 = ((row + 1.0) * ufh) / th - hv;
		if (u1 <= u0) { u0 = (col * ufw) / tw; u1 = ((col + 1.0) * ufw) / tw; }
		if (v1 <= v0) { v0 = (row * ufh) / th; v1 = ((row + 1.0) * ufh) / th; }
		/* Write back directly into C struct (zero JS_SetProperty calls!). */
		n->u0 = u0; n->v0 = v0; n->u1 = u1; n->v1 = v1;
		n->uvt_d = n->tex_d;
		n->uvf_d = (double)f;
		n->uv_pack_state = 0;
		w->stats.uv_recomputes++;
	}
	(void)u0; (void)v0; (void)u1; (void)v1;

	uint32_t ucol = (n->tint_d == (double)0xffffff)
		? 0xffffffffu
		: (0xff000000u | ((uint32_t)to_i32(n->tint_d) & 0xffffffu));
	int32_t aa = (n->alpha == 1.0 && alpha_mul == 1.0)
		? (int32_t)((ucol >> 24) & 0xffu)
		: to_i32(floor((double)((ucol >> 24) & 0xffu) * n->alpha * alpha_mul));
	int32_t color = (int32_t)(((uint32_t)aa << 24) | (ucol & 0xffffffu));

	double rot = n->rot + n->angle * RF3_DEG_TO_RAD;
	if (rot != 0.0 && !isnan(rot)) {
		double cs = cos(rot), sn = sin(rot);
		double dx = (0.5 - anx) * sw, dy = (0.5 - any) * sh;
		double ccx = px - camx + dx * cs - dy * sn;
		double ccy = py - camy + dx * sn + dy * cs;
		if (zoom_world) {
			ccx = wc->center_x + ((px - camx) - wc->center_x) * wc->zoom + dx * cs - dy * sn;
			ccy = wc->center_y + ((py - camy) - wc->center_y) * wc->zoom + dx * sn + dy * cs;
		}
		double rr = 0.5 * sqrt(sw * sw + sh * sh);
		if (ccx > -rr - 8.0 && ccy > -rr - 8.0 &&
		    ccx < (zoom_world ? wc->viewport_width + 8.0 : 1288.0) + rr &&
		    ccy < (zoom_world ? wc->viewport_height + 8.0 : 728.0) + rr) {
			if (wc->used < wc->cap && (!wc->zoomed || prepare_clip_draw(wc, fixed))) {
				int32_t *b = wc->cmds + wc->used * RF3_WALK_CMD_STRIDE;
				b[0] = n->blend_add ? (0x100 | 3) : 3;
				b[1] = tex_i;
				b[2] = to_i32(ccx * 16.0);
				b[3] = to_i32(ccy * 16.0);
				b[4] = to_i32(sw * 16.0);
				b[5] = to_i32(sh * 16.0);
				pack_node_uv(b, n, zoom_world);
				b[10] = color;
				b[11] = to_i32(cs * 4096.0);
				b[12] = to_i32(sn * 4096.0);
				wc->used++;
				w->stats.rot_emitted++;
			}
		}
		return 0;
	}

	if (wc->used < wc->cap && (!wc->zoomed || prepare_clip_draw(wc, fixed))) {
		int32_t *b = wc->cmds + wc->used * RF3_WALK_CMD_STRIDE;
		b[0] = n->blend_add ? (0x100 | 0) : 0;
		b[1] = tex_i;
		b[2] = to_i32(sx * 16.0);
		b[3] = to_i32(sy * 16.0);
		b[4] = to_i32(sw * 16.0);
		b[5] = to_i32(sh * 16.0);
		pack_node_uv(b, n, zoom_world);
		b[10] = color;
		wc->used++;
		w->stats.quads_emitted++;
	}
	return 0;
}

static int walk_node(walk_ctx_t *wc, JSValueConst o, double ox, double oy,
                     int fixed_chain, double alpha_mul, int depth, int prechecked)
{
	rf3_walk_t *w = wc->w;
	JSContext *ctx = wc->ctx;
	if (depth > RF3_WALK_MAX_DEPTH) return RF3_WALK_FALLBACK;

	w->stats.nodes_visited++;
	rf3_node_t *fn = (rf3_node_t *)JS_GetOpaque(o, g_node_class_id);
	if (fn && fn->fallback_mask == 0 &&
	    fn->scale_v && fn->anchor_v &&
	    fn->scale_v->fallback == 0 && fn->anchor_v->fallback == 0) {
		return walk_node_fast(wc, fn, ox, oy, fixed_chain, alpha_mul, depth, prechecked);
	}
	w->stats.slow_nodes++;

	if (!prechecked) {
		int vis = 0, ex = 0;
		if (prop_bool(ctx, o, w->a_visible, &vis) < 0) return RF3_WALK_EXCEPTION;
		if (!vis) { w->stats.nodes_skipped_hidden++; return 0; }
		if (prop_bool(ctx, o, w->a_exists, &ex) < 0) return RF3_WALK_EXCEPTION;
		if (!ex) { w->stats.nodes_skipped_hidden++; return 0; }
	}

	double x = 0.0, y = 0.0;
	if (prop_f64(ctx, o, w->a_x, &x) < 0 || prop_f64(ctx, o, w->a_y, &y) < 0)
		return RF3_WALK_EXCEPTION;
	double px = ox + x, py = oy + y;

	int fixed = fixed_chain;
	if (!fixed) {
		if (prop_bool(ctx, o, w->a_fixedToCamera, &fixed) < 0)
			return RF3_WALK_EXCEPTION;
	}
	double camx = fixed ? 0.0 : wc->cam_x;
	double camy = fixed ? 0.0 : wc->cam_y;
	int zoom_world = wc->zoomed && !fixed;

	/* Text node: o._kind === 1 */
	JSValue kv = JS_GetProperty(ctx, o, w->a_kind);
	if (JS_IsException(kv)) return RF3_WALK_EXCEPTION;
	int is_text = 0;
	if (JS_IsNumber(kv)) {
		double kd = 0.0;
		if (JS_ToFloat64(ctx, &kd, kv) < 0) { JS_FreeValue(ctx, kv); return RF3_WALK_EXCEPTION; }
		if (kd == 1.0) is_text = 1;
	}
	JS_FreeValue(ctx, kv);

	if (is_text) {
		double ow = 0.0, ofh = 0.0, scx = 1.0, scy = 1.0, anx = 0.0, any = 0.0;
		if (prop_f64(ctx, o, w->a_w, &ow) < 0 || prop_f64(ctx, o, w->a_fh, &ofh) < 0 ||
		    prop_point_xy(ctx, o, w->a_scale, w->a_x, w->a_y, &scx, &scy) < 0 ||
		    prop_point_xy(ctx, o, w->a_anchor, w->a_x, w->a_y, &anx, &any) < 0)
			return RF3_WALK_EXCEPTION;
		double tw = ow * scx, th = ofh * scy;
		double tx = px - tw * anx - camx;
		double ty = py - th * any - camy;
		if (zoom_world) {
			tx = wc->center_x + ((px - camx) - wc->center_x) * wc->zoom - tw * anx;
			ty = wc->center_y + ((py - camy) - wc->center_y) * wc->zoom - th * any;
		}
		if (zoom_world ? text_in_map_view(wc, tx, ty, tw, th) :
		    (tx > -tw - 8.0 && ty > -th - 8.0 && tx < 1288.0 && ty < 728.0)) {
			double col_d = 0.0, alpha = 1.0, h_d = 0.0;
			if (prop_f64(ctx, o, w->a_color, &col_d) < 0 ||
			    prop_f64(ctx, o, w->a_alpha, &alpha) < 0 ||
			    prop_f64(ctx, o, w->a_h, &h_d) < 0)
				return RF3_WALK_EXCEPTION;
			uint32_t ucol = (uint32_t)to_i32(col_d);
			int32_t a = to_i32(floor((double)((ucol >> 24) & 0xffu) * alpha * alpha_mul));
			int32_t final_col = (int32_t)(((uint32_t)a << 24) | (ucol & 0xffffffu));
			if (wc->used < wc->cap && (!wc->zoomed || prepare_clip_draw(wc, fixed))) {
				int32_t *b = wc->cmds + wc->used * RF3_WALK_CMD_STRIDE;
				b[0] = 2;
				b[1] = to_i32(h_d);
				b[2] = to_i32(tx * 16.0);
				b[3] = to_i32(ty * 16.0);
				b[10] = final_col;
				wc->used++;
				w->stats.texts_emitted++;
			}
		}
		return 0;
	}

	/* Group node: o.children !== undefined */
	JSValue ch = JS_GetProperty(ctx, o, w->a_children);
	if (JS_IsException(ch)) return RF3_WALK_EXCEPTION;
	if (!JS_IsUndefined(ch)) {
		JSValue lv = JS_GetProperty(ctx, ch, w->a_length);
		if (JS_IsException(lv)) { JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION; }
		uint32_t len = 0;
		if (JS_ToUint32(ctx, &len, lv) < 0) {
			JS_FreeValue(ctx, lv); JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION;
		}
		JS_FreeValue(ctx, lv);
		for (uint32_t i = 0; i < len; i++) {
			JSValue k = JS_GetPropertyUint32(ctx, ch, i);
			if (JS_IsException(k)) { JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION; }
			rf3_node_t *cn = (rf3_node_t *)JS_GetOpaque(k, g_node_class_id);
			if (cn && cn->fallback_mask == 0 &&
			    cn->scale_v && cn->anchor_v &&
			    cn->scale_v->fallback == 0 && cn->anchor_v->fallback == 0) {
				if (cn->visible != 1 || !cn->exists) {
					w->stats.fast_hidden++;
					w->stats.nodes_skipped_hidden++;
					JS_FreeValue(ctx, k);
					continue;
				}
				w->stats.nodes_visited++;
				int r = (depth + 1 > RF3_WALK_MAX_DEPTH)
					? RF3_WALK_FALLBACK
					: walk_node_fast(wc, cn, px, py, fixed, alpha_mul, depth + 1, 1);
				JS_FreeValue(ctx, k);
				if (r != 0) { JS_FreeValue(ctx, ch); return r; }
				continue;
			}
			int vis = 0, ex = 0;
			if (prop_bool(ctx, k, w->a_visible, &vis) < 0) {
				JS_FreeValue(ctx, k); JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION;
			}
			if (!vis) {
				w->stats.nodes_skipped_hidden++;
				JS_FreeValue(ctx, k);
				continue;
			}
			if (prop_bool(ctx, k, w->a_exists, &ex) < 0) {
				JS_FreeValue(ctx, k); JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION;
			}
			if (!ex) {
				w->stats.nodes_skipped_hidden++;
				JS_FreeValue(ctx, k);
				continue;
			}
			int r = walk_node(wc, k, px, py, fixed, alpha_mul, depth + 1, 1);
			JS_FreeValue(ctx, k);
			if (r != 0) { JS_FreeValue(ctx, ch); return r; }
		}
		JS_FreeValue(ctx, ch);
		return 0;
	}
	JS_FreeValue(ctx, ch);

	/* BitmapData dirty sync BEFORE cull (preserves M43 GPU boundary & M46 rect upload). */
	JSValue bmp = JS_GetProperty(ctx, o, w->a_bmpSrc);
	if (JS_IsException(bmp)) return RF3_WALK_EXCEPTION;
	int bmp_truthy = JS_ToBool(ctx, bmp);
	if (bmp_truthy < 0) { JS_FreeValue(ctx, bmp); return RF3_WALK_EXCEPTION; }
	if (bmp_truthy) {
		int dirty = 0;
		if (prop_bool(ctx, bmp, w->a_dirty, &dirty) < 0) {
			JS_FreeValue(ctx, bmp); return RF3_WALK_EXCEPTION;
		}
		if (dirty) {
			JSValue sync_fn = JS_GetProperty(ctx, bmp, w->a_syncTex);
			if (JS_IsException(sync_fn)) { JS_FreeValue(ctx, bmp); return RF3_WALK_EXCEPTION; }
			JSValue nt = JS_Call(ctx, sync_fn, bmp, 0, NULL);
			JS_FreeValue(ctx, sync_fn);
			if (JS_IsException(nt)) { JS_FreeValue(ctx, bmp); return RF3_WALK_EXCEPTION; }
			if (JS_SetProperty(ctx, o, w->a_tex, nt) < 0) {
				JS_FreeValue(ctx, bmp); return RF3_WALK_EXCEPTION;
			}
			w->stats.bmp_syncs++;
		}
	}
	JS_FreeValue(ctx, bmp);

	/* Texture presence */
	JSValue texv = JS_GetProperty(ctx, o, w->a_tex);
	if (JS_IsException(texv)) return RF3_WALK_EXCEPTION;
	int tex_truthy = JS_ToBool(ctx, texv);
	if (tex_truthy < 0) { JS_FreeValue(ctx, texv); return RF3_WALK_EXCEPTION; }
	if (!tex_truthy) { JS_FreeValue(ctx, texv); return 0; }
	double tex_d = 0.0;
	if (JS_ToFloat64(ctx, &tex_d, texv) < 0) { JS_FreeValue(ctx, texv); return RF3_WALK_EXCEPTION; }
	JS_FreeValue(ctx, texv);

	double ofw = 0.0, ofh = 0.0, scx = 1.0, scy = 1.0, anx = 0.0, any = 0.0;
	if (prop_f64(ctx, o, w->a_fw, &ofw) < 0 || prop_f64(ctx, o, w->a_fh, &ofh) < 0 ||
	    prop_point_xy(ctx, o, w->a_scale, w->a_x, w->a_y, &scx, &scy) < 0 ||
	    prop_point_xy(ctx, o, w->a_anchor, w->a_x, w->a_y, &anx, &any) < 0)
		return RF3_WALK_EXCEPTION;

	double sw = ofw * scx, sh = ofh * scy;
	double sx = px - sw * anx - camx;
	double sy = py - sh * any - camy;
	if (zoom_world) {
		sx = wc->center_x + (sx - wc->center_x) * wc->zoom;
		sy = wc->center_y + (sy - wc->center_y) * wc->zoom;
		sw *= wc->zoom;
		sh *= wc->zoom;
	}

	double minx = sx < sx + sw ? sx : sx + sw;
	double maxx = sx > sx + sw ? sx : sx + sw;
	double miny = sy < sy + sh ? sy : sy + sh;
	double maxy = sy > sy + sh ? sy : sy + sh;
	if (maxx < -8.0 || maxy < -8.0 ||
	    minx > (zoom_world ? wc->viewport_width + 8.0 : 1288.0) ||
	    miny > (zoom_world ? wc->viewport_height + 8.0 : 728.0)) return 0;

	double frame_d = 0.0;
	if (prop_f64(ctx, o, w->a_frame, &frame_d) < 0) return RF3_WALK_EXCEPTION;
	int32_t f = to_i32(frame_d);
	if (f < 0) f = 0;

	JSValue uvtv = JS_GetProperty(ctx, o, w->a_uvt);
	if (JS_IsException(uvtv)) return RF3_WALK_EXCEPTION;
	JSValue uvfv = JS_GetProperty(ctx, o, w->a_uvf);
	if (JS_IsException(uvfv)) { JS_FreeValue(ctx, uvtv); return RF3_WALK_EXCEPTION; }
	int uv_hit = 0;
	if (JS_IsNumber(uvtv) && JS_IsNumber(uvfv)) {
		double ut = 0.0, uf = 0.0;
		if (JS_ToFloat64(ctx, &ut, uvtv) < 0 || JS_ToFloat64(ctx, &uf, uvfv) < 0) {
			JS_FreeValue(ctx, uvtv); JS_FreeValue(ctx, uvfv); return RF3_WALK_EXCEPTION;
		}
		if (ut == tex_d && uf == (double)f) uv_hit = 1;
	}
	JS_FreeValue(ctx, uvtv);
	JS_FreeValue(ctx, uvfv);

	int32_t tex_i = to_i32(tex_d);
	double u0 = 0.0, v0 = 0.0, u1 = 1.0, v1 = 1.0;
	if (uv_hit) {
		if (prop_f64(ctx, o, w->a_u0, &u0) < 0 || prop_f64(ctx, o, w->a_v0, &v0) < 0 ||
		    prop_f64(ctx, o, w->a_u1, &u1) < 0 || prop_f64(ctx, o, w->a_v1, &v1) < 0)
			return RF3_WALK_EXCEPTION;
	} else {
		int tw_i = 0, th_i = 0;
		if (wc->tex_dim) wc->tex_dim(wc->tex_dim_ud, tex_i, &tw_i, &th_i);
		double tw = tw_i ? (double)tw_i : 1.0;
		double th = th_i ? (double)th_i : 1.0;

		double cols = 1.0, ufw = ofw, ufh = ofh;
		JSValue cv = JS_GetProperty(ctx, o, w->a_cols);
		if (JS_IsException(cv)) return RF3_WALK_EXCEPTION;
		if (JS_ToBool(ctx, cv) > 0) {
			if (JS_ToFloat64(ctx, &cols, cv) < 0) { JS_FreeValue(ctx, cv); return RF3_WALK_EXCEPTION; }
		}
		JS_FreeValue(ctx, cv);

		JSValue ufwv = JS_GetProperty(ctx, o, w->a_ufw);
		if (JS_IsException(ufwv)) return RF3_WALK_EXCEPTION;
		if (JS_ToBool(ctx, ufwv) > 0) {
			if (JS_ToFloat64(ctx, &ufw, ufwv) < 0) { JS_FreeValue(ctx, ufwv); return RF3_WALK_EXCEPTION; }
		}
		JS_FreeValue(ctx, ufwv);

		JSValue ufhv = JS_GetProperty(ctx, o, w->a_ufh);
		if (JS_IsException(ufhv)) return RF3_WALK_EXCEPTION;
		if (JS_ToBool(ctx, ufhv) > 0) {
			if (JS_ToFloat64(ctx, &ufh, ufhv) < 0) { JS_FreeValue(ctx, ufhv); return RF3_WALK_EXCEPTION; }
		}
		JS_FreeValue(ctx, ufhv);

		double col = fmod((double)f, cols);
		double row = (double)to_i32((double)f / cols);
		double hu = 0.001 / tw, hv = 0.001 / th;
		u0 = (col * ufw) / tw;
		v0 = (row * ufh) / th;
		u1 = ((col + 1.0) * ufw) / tw - hu;
		v1 = ((row + 1.0) * ufh) / th - hv;
		if (u1 <= u0) { u0 = (col * ufw) / tw; u1 = ((col + 1.0) * ufw) / tw; }
		if (v1 <= v0) { v0 = (row * ufh) / th; v1 = ((row + 1.0) * ufh) / th; }

		if (JS_SetProperty(ctx, o, w->a_u0, JS_NewFloat64(ctx, u0)) < 0 ||
		    JS_SetProperty(ctx, o, w->a_v0, JS_NewFloat64(ctx, v0)) < 0 ||
		    JS_SetProperty(ctx, o, w->a_u1, JS_NewFloat64(ctx, u1)) < 0 ||
		    JS_SetProperty(ctx, o, w->a_v1, JS_NewFloat64(ctx, v1)) < 0 ||
		    JS_SetProperty(ctx, o, w->a_uvt, ((double)tex_i == tex_d) ? JS_NewInt32(ctx, tex_i) : JS_NewFloat64(ctx, tex_d)) < 0 ||
		    JS_SetProperty(ctx, o, w->a_uvf, JS_NewInt32(ctx, f)) < 0)
			return RF3_WALK_EXCEPTION;
		w->stats.uv_recomputes++;
	}

	JSValue tintv = JS_GetProperty(ctx, o, w->a_tint);
	if (JS_IsException(tintv)) return RF3_WALK_EXCEPTION;
	int tint_is_num = JS_IsNumber(tintv);
	double tint_d = 0.0;
	if (JS_ToFloat64(ctx, &tint_d, tintv) < 0) { JS_FreeValue(ctx, tintv); return RF3_WALK_EXCEPTION; }
	JS_FreeValue(ctx, tintv);

	double alpha = 1.0, rot_d = 0.0, ang_d = 0.0;
	if (prop_f64(ctx, o, w->a_alpha, &alpha) < 0 ||
	    prop_f64(ctx, o, w->a_rotation, &rot_d) < 0 ||
	    prop_f64(ctx, o, w->a_angle, &ang_d) < 0)
		return RF3_WALK_EXCEPTION;
	int blend_add = 0;
	{
		JSValue bv = JS_GetProperty(ctx, o, w->a_blendMode);
		if (JS_IsException(bv)) return RF3_WALK_EXCEPTION;
		if (JS_IsNumber(bv)) {
			double bd = 0.0;
			if (JS_ToFloat64(ctx, &bd, bv) == 0 && bd == 1.0) blend_add = 1;
		}
		JS_FreeValue(ctx, bv);
	}

	uint32_t ucol = (tint_is_num && tint_d == (double)0xffffff)
		? 0xffffffffu
		: (0xff000000u | ((uint32_t)to_i32(tint_d) & 0xffffffu));
	int32_t aa = to_i32(floor((double)((ucol >> 24) & 0xffu) * alpha * alpha_mul));
	int32_t color = (int32_t)(((uint32_t)aa << 24) | (ucol & 0xffffffu));

	double rot = rot_d + ang_d * RF3_DEG_TO_RAD;
	if (rot != 0.0 && !isnan(rot)) {
		double cs = cos(rot), sn = sin(rot);
		double dx = (0.5 - anx) * sw, dy = (0.5 - any) * sh;
		double ccx = px - camx + dx * cs - dy * sn;
		double ccy = py - camy + dx * sn + dy * cs;
		if (zoom_world) {
			ccx = wc->center_x + ((px - camx) - wc->center_x) * wc->zoom + dx * cs - dy * sn;
			ccy = wc->center_y + ((py - camy) - wc->center_y) * wc->zoom + dx * sn + dy * cs;
		}
		double rr = 0.5 * sqrt(sw * sw + sh * sh);
		if (ccx > -rr - 8.0 && ccy > -rr - 8.0 &&
		    ccx < (zoom_world ? wc->viewport_width + 8.0 : 1288.0) + rr &&
		    ccy < (zoom_world ? wc->viewport_height + 8.0 : 728.0) + rr) {
			if (wc->used < wc->cap && (!wc->zoomed || prepare_clip_draw(wc, fixed))) {
				int32_t *b = wc->cmds + wc->used * RF3_WALK_CMD_STRIDE;
				b[0] = blend_add ? (0x100 | 3) : 3;
				b[1] = tex_i;
				b[2] = to_i32(ccx * 16.0);
				b[3] = to_i32(ccy * 16.0);
				b[4] = to_i32(sw * 16.0);
				b[5] = to_i32(sh * 16.0);
				pack_quad_uv(b, zoom_world, u0, v0, u1, v1);
				b[10] = color;
				b[11] = to_i32(cs * 4096.0);
				b[12] = to_i32(sn * 4096.0);
				wc->used++;
				w->stats.rot_emitted++;
			}
		}
		return 0;
	}

	if (wc->used < wc->cap && (!wc->zoomed || prepare_clip_draw(wc, fixed))) {
		int32_t *b = wc->cmds + wc->used * RF3_WALK_CMD_STRIDE;
		b[0] = blend_add ? (0x100 | 0) : 0;
		b[1] = tex_i;
		b[2] = to_i32(sx * 16.0);
		b[3] = to_i32(sy * 16.0);
		b[4] = to_i32(sw * 16.0);
		b[5] = to_i32(sh * 16.0);
		pack_quad_uv(b, zoom_world, u0, v0, u1, v1);
		b[10] = color;
		wc->used++;
		w->stats.quads_emitted++;
	}
	return 0;
}

ptrdiff_t rf3_walk_emit(rf3_walk_t *w, JSContext *ctx, JSValueConst root,
                        double cam_x, double cam_y,
                        int32_t *commands, size_t capacity, size_t used,
                        rf3_walk_tex_dim_fn tex_dim, void *tex_dim_ud)
{
	if (!w || !ctx || !commands || used > capacity) return RF3_WALK_FALLBACK;
	w->stats.calls++;
	walk_ctx_t wc;
	wc.w = w;
	wc.ctx = ctx;
	wc.cam_x = cam_x;
	wc.cam_y = cam_y;
	wc.zoom = w->map_zoom;
	wc.viewport_width = w->viewport_width;
	wc.viewport_height = w->viewport_height;
	wc.center_x = w->viewport_width * 0.5;
	wc.center_y = w->viewport_height * 0.5;
	wc.zoomed = w->map_zoom > 1.0;
	wc.clip_on = 0;
	wc.cmds = commands;
	wc.cap = capacity;
	wc.used = used;
	wc.tex_dim = tex_dim;
	wc.tex_dim_ud = tex_dim_ud;

	rf3_node_t *rn = (rf3_node_t *)JS_GetOpaque(root, g_node_class_id);
	JSValue ch = (rn && !(rn->fallback_mask & (1u << NF_CHILDREN)))
		? JS_DupValue(ctx, rn->children_obj)
		: JS_GetProperty(ctx, root, w->a_children);
	if (JS_IsException(ch)) return RF3_WALK_EXCEPTION;
	if (JS_IsUndefined(ch)) {
		int r = walk_node(&wc, root, 0.0, 0.0, 0, 1.0, 0, 0);
		if (r == RF3_WALK_EXCEPTION) return RF3_WALK_EXCEPTION;
		if (r == RF3_WALK_FALLBACK) return RF3_WALK_FALLBACK;
		return (ptrdiff_t)wc.used;
	}
	JSValue lv = JS_GetProperty(ctx, ch, w->a_length);
	if (JS_IsException(lv)) { JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION; }
	uint32_t len = 0;
	if (JS_ToUint32(ctx, &len, lv) < 0) {
		JS_FreeValue(ctx, lv); JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION;
	}
	JS_FreeValue(ctx, lv);
	for (uint32_t i = 0; i < len; i++) {
		JSValue child = JS_GetPropertyUint32(ctx, ch, i);
		if (JS_IsException(child)) { JS_FreeValue(ctx, ch); return RF3_WALK_EXCEPTION; }
		int r = walk_node(&wc, child, 0.0, 0.0, 0, 1.0, 0, 0);
		JS_FreeValue(ctx, child);
		if (r != 0) {
			JS_FreeValue(ctx, ch);
			return r == RF3_WALK_EXCEPTION ? RF3_WALK_EXCEPTION : RF3_WALK_FALLBACK;
		}
	}
	JS_FreeValue(ctx, ch);
	return (ptrdiff_t)wc.used;
}

/* Bottom-up stable merge sort over indices `ord[0..n-1]` using `keys[idx]`. */
static void stable_merge_sort(uint32_t *ord, uint32_t *tmp, const double *keys, uint32_t n)
{
	const uint32_t RUN = 16;
	for (uint32_t base = 0; base < n; base += RUN) {
		uint32_t end = base + RUN;
		if (end > n) end = n;
		for (uint32_t i = base + 1; i < end; i++) {
			uint32_t cur = ord[i];
			double ck = keys[cur];
			uint32_t j = i;
			while (j > base && keys[ord[j - 1]] > ck) {
				ord[j] = ord[j - 1];
				j--;
			}
			ord[j] = cur;
		}
	}
	for (uint32_t width = RUN; width < n; width <<= 1) {
		for (uint32_t left = 0; left < n; left += (width << 1)) {
			uint32_t mid = left + width;
			if (mid >= n) break;
			uint32_t right = mid + width;
			if (right > n) right = n;
			if (keys[ord[mid - 1]] <= keys[ord[mid]]) continue;
			uint32_t i = left, j = mid, k = left;
			while (i < mid && j < right) {
				if (keys[ord[i]] <= keys[ord[j]])
					tmp[k++] = ord[i++];
				else
					tmp[k++] = ord[j++];
			}
			while (i < mid) tmp[k++] = ord[i++];
			while (j < right) tmp[k++] = ord[j++];
			memcpy(ord + left, tmp + left, (size_t)(right - left) * sizeof(uint32_t));
		}
	}
}

static int ensure_sort_cap(rf3_walk_t *w, size_t need)
{
	if (need <= w->sort_cap) return 0;
	size_t cap = w->sort_cap ? w->sort_cap : 256;
	while (cap < need) {
		if (cap > ((size_t)1 << 20)) return -1;
		cap <<= 1;
	}
	JSValue *ni = (JSValue *)malloc(cap * sizeof(JSValue));
	double *nk = (double *)malloc(cap * sizeof(double));
	uint32_t *no = (uint32_t *)malloc(cap * sizeof(uint32_t));
	uint32_t *nt = (uint32_t *)malloc(cap * sizeof(uint32_t));
	if (!ni || !nk || !no || !nt) {
		free(ni); free(nk); free(no); free(nt);
		return -1;
	}
	free(w->sort_items); free(w->sort_keys); free(w->sort_order); free(w->sort_tmp);
	w->sort_items = ni;
	w->sort_keys = nk;
	w->sort_order = no;
	w->sort_tmp = nt;
	w->sort_cap = cap;
	return 0;
}

int rf3_sort_group_key(rf3_walk_t *w, JSContext *ctx, JSValueConst children,
                       const char *key_name, int desc)
{
	if (!w || !ctx || !key_name) return RF3_WALK_FALLBACK;
	w->stats.sort_calls++;
	if (!JS_IsArray(children)) { w->stats.sort_fallbacks++; return RF3_WALK_FALLBACK; }

	JSValue lv = JS_GetProperty(ctx, children, w->a_length);
	if (JS_IsException(lv)) return RF3_WALK_EXCEPTION;
	uint32_t n = 0;
	if (JS_ToUint32(ctx, &n, lv) < 0) { JS_FreeValue(ctx, lv); return RF3_WALK_EXCEPTION; }
	JS_FreeValue(ctx, lv);
	if (n <= 1) { w->stats.sort_already_sorted++; return 0; }
	if (ensure_sort_cap(w, n) < 0) { w->stats.sort_fallbacks++; return RF3_WALK_FALLBACK; }

	int is_y = (key_name[0] == 'y' && key_name[1] == '\0');
	int is_x = (key_name[0] == 'x' && key_name[1] == '\0');
	int free_atom = 0;
	JSAtom key_atom = is_y ? w->a_y : (is_x ? w->a_x : (free_atom = 1, JS_NewAtom(ctx, key_name)));
	if (key_atom == JS_ATOM_NULL) return RF3_WALK_EXCEPTION;

	int sorted = 1;
	uint32_t fetched = 0;
	int status = 0;
	for (uint32_t i = 0; i < n; i++) {
		JSValue item = JS_GetPropertyUint32(ctx, children, i);
		if (JS_IsException(item)) { status = RF3_WALK_EXCEPTION; break; }
		w->sort_items[fetched++] = item;
		if (!JS_IsObject(item)) { status = RF3_WALK_FALLBACK; break; }

		double d = 0.0;
		rf3_node_t *nd = (is_y || is_x) ? (rf3_node_t *)JS_GetOpaque(item, g_node_class_id) : NULL;
		if (nd && !(nd->fallback_mask & (1u << (is_y ? NF_Y : NF_X))) &&
		    !(nd->undef_mask & (1u << (is_y ? NF_Y : NF_X)))) {
			d = is_y ? nd->y : nd->x;
			w->stats.sort_fast_reads++;
		} else {
			JSValue kv = JS_GetProperty(ctx, item, key_atom);
			if (JS_IsException(kv)) { status = RF3_WALK_EXCEPTION; break; }
			if (!JS_IsNumber(kv)) { JS_FreeValue(ctx, kv); status = RF3_WALK_FALLBACK; break; }
			if (JS_ToFloat64(ctx, &d, kv) < 0) { JS_FreeValue(ctx, kv); status = RF3_WALK_EXCEPTION; break; }
			JS_FreeValue(ctx, kv);
		}
		if (isnan(d)) { status = RF3_WALK_FALLBACK; break; }
		double k = desc ? -d : d;
		w->sort_keys[i] = k;
		w->sort_order[i] = i;
		if (i > 0 && w->sort_keys[i - 1] > k) sorted = 0;
	}
	if (free_atom) JS_FreeAtom(ctx, key_atom);

	if (status != 0) {
		for (uint32_t i = 0; i < fetched; i++) JS_FreeValue(ctx, w->sort_items[i]);
		if (status == RF3_WALK_FALLBACK) w->stats.sort_fallbacks++;
		return status;
	}

	if (sorted) {
		for (uint32_t i = 0; i < n; i++) JS_FreeValue(ctx, w->sort_items[i]);
		w->stats.sort_already_sorted++;
		return 0;
	}

	stable_merge_sort(w->sort_order, w->sort_tmp, w->sort_keys, n);

	int write_err = 0;
	for (uint32_t i = 0; i < n; i++) {
		uint32_t src = w->sort_order[i];
		if (src != i) {
			if (JS_SetPropertyUint32(ctx, children, i, JS_DupValue(ctx, w->sort_items[src])) < 0) {
				write_err = 1;
				break;
			}
		}
	}
	for (uint32_t i = 0; i < n; i++) JS_FreeValue(ctx, w->sort_items[i]);
	if (write_err) return RF3_WALK_EXCEPTION;
	w->stats.sort_moved++;
	return 1;
}

const rf3_walk_stats_t *rf3_walk_stats(const rf3_walk_t *w)
{
	return w ? &w->stats : NULL;
}

rf3_node_t *rf3_node_from_js(JSValueConst v)
{
	if (g_node_class_id == 0) return NULL;
	return (rf3_node_t *)JS_GetOpaque(v, g_node_class_id);
}

int rf3_node_is_plain(const rf3_node_t *n)
{
	return n && n->fallback_mask == 0 && !n->has_input && !n->is_group;
}

int rf3_node_fast_set_pos(rf3_node_t *n, double x, double y)
{
	int chg = 0;
	if (n->x != x) { n->x = x; chg |= 1; }
	if (n->y != y) { n->y = y; chg |= 2; }
	return chg;
}

void rf3_node_fast_set_visible(rf3_node_t *n, int vis)
{
	n->visible = vis ? 1u : 0u;
}

void rf3_node_fast_set_frame(rf3_node_t *n, int32_t frame)
{
	n->frame_d = (double)frame;
	n->undef_mask &= ~(1u << NF_FRAME);
}

void rf3_node_fast_set_tint(rf3_node_t *n, int32_t tint)
{
	n->tint_d = (double)tint;
	n->undef_mask &= ~(1u << NF_TINT);
}

int rf3_node_fast_tex(const rf3_node_t *n)
{
	if (!n || n->tex_null || (n->undef_mask & (1u << NF_TEX))) return 0;
	return (int)n->tex_d;
}

int rf3_node_fast_set_sheet(rf3_node_t *n, int32_t tex, double fw, double fh,
                            int32_t cols, double ufw, double ufh)
{
	int changed = (n->tex_null || (n->undef_mask & (1u << NF_TEX)) || n->tex_d != (double)tex);
	n->tex_d = (double)tex;
	n->tex_null = 0;
	n->fw = fw;
	n->fh = fh;
	n->ufw = ufw;
	n->ufh = ufh;
	n->cols_d = (double)cols;
	n->undef_mask &= ~((1u << NF_TEX) | (1u << NF_FW) | (1u << NF_FH) |
	                   (1u << NF_UFW) | (1u << NF_UFH) | (1u << NF_COLS));
	return changed;
}
