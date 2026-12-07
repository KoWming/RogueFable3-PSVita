// game_main.c -- runs the real Rogue Fable III game code (114 scripts, unmodified) on
// QuickJS with a Phaser 2 subset that draws through the native renderer.
//
// Frame flow: C calls rf3_frame() in JS -> the shim updates the scene, writes an int32
// command buffer (texture quads, rects, text runs) -> rf3_flush() walks that buffer and
// issues rf3r_* calls -> the platform presents.
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "quickjs.h"
#include "rf3_audio.h"
#include "rf3_runtime.h"
#include "rf3_profile.h"
#include "rf3_retained.h"
#include "rf3_floor.h"
#include "rf3_walk.h"
#include "rf3_search.h"
#include "rf3_world.h"
#include "rf3_stick.h"

#define STB_IMAGE_IMPLEMENTATION
#include "stb_image.h"

#ifdef __vita__
#include <psp2/kernel/processmgr.h>
#else
#include <time.h>
#endif

#include "game_scripts.h" /* rf3_scripts[], RF3_SCRIPT_COUNT */
#ifdef __vita__
/* The Vita text+rodata segment is at its size limit (M28b precedent: the glyph tables
   already had to move to a file container). Ship the two shim JS files in the VPK and
   load them at startup instead of embedding ~125 KB of string literals in .rodata. */
static const char *prelude_js; static size_t prelude_js_len;
static const char *zh83_catalog_js; static size_t zh83_catalog_js_len;
static const char *zh83_messages_js; static size_t zh83_messages_js_len;
static const char *phaser_js;  static size_t phaser_js_len;
static const char *resolve(const char *path, char *out, size_t n);
/* NUL-terminate both files: QuickJS's lexer peeks one byte past the end of the
   source, and rf3_read_file() mallocs exactly n bytes, so without the terminator
   the peek reads heap garbage and eval dies with
   "SyntaxError: invalid UTF-8 sequence at prelude.js:194:1" (the line just past
   the real end of the file). Embedded literals always had their terminating NUL. */
static int load_js_file(const char *name, const char **out, size_t *out_len)
{
	char full[600];
	size_t n;
	uint8_t *raw = (uint8_t *)rf3_read_file(resolve(name, full, sizeof full), &n);
	if (!raw) { rf3_log("missing %s", name); return -1; }
	uint8_t *buf = (uint8_t *)realloc(raw, n + 1);
	if (!buf) { free(raw); return -1; }
	buf[n] = 0;
	*out = (const char *)buf;
	*out_len = n;
	return 0;
}

static int load_shim_js(void)
{
	if (load_js_file("assets/prelude.js", &prelude_js, &prelude_js_len) < 0)
		return -1;
	if (load_js_file("assets/zh83_catalog.js", &zh83_catalog_js, &zh83_catalog_js_len) < 0 ||
	    load_js_file("assets/zh83_messages.js", &zh83_messages_js, &zh83_messages_js_len) < 0)
		return -1;
	if (load_js_file("assets/phaser.js", &phaser_js, &phaser_js_len) < 0)
		return -1;
	return 0;
}
#else
#include "js_includes.h"  /* prelude_js, phaser_js */
static int load_shim_js(void) { return 0; }
#endif

#define MAX_TEXTURES 256
#define CMD_CAPACITY 40000 /* must match CMD_MAX in runtime/js/phaser.js */
#define CMD_STRIDE 13
#define MAX_BMPS 128

typedef struct {
	int used, w, h, tex;
	char path[192]; // source file: bitmap blits re-decode instead of reading back from the GPU
} rf3_tex_t;

static rf3_tex_t g_tex[MAX_TEXTURES];
/* File (pre-prescale) dims per texture slot, for the shim's layout math. */
static int g_file_w[MAX_TEXTURES], g_file_h[MAX_TEXTURES];

/* Renderer texture ids are (generation << 8) | slot; the host mirrors that so a stale id can never
 * read another texture's metadata. */
static rf3_tex_t *host_tex_register(int id, int w, int h, const char *path)
{
	int slot = id & 0xff;
	if (slot <= 0 || slot >= MAX_TEXTURES)
		return NULL;
	rf3_tex_t *t = &g_tex[slot];
	t->used = 1;
	t->w = w;
	t->h = h;
	g_file_w[slot] = w;
	g_file_h[slot] = h;
	t->tex = id;
	if (path)
		snprintf(t->path, sizeof t->path, "%s", path);
	else
		t->path[0] = '\0';
	return t;
}

static rf3_tex_t *host_tex(int id)
{
	int slot = id & 0xff;
	if (slot <= 0 || slot >= MAX_TEXTURES)
		return NULL;
	if (!g_tex[slot].used || g_tex[slot].tex != id)
		return NULL;
	return &g_tex[slot];
}

static void host_tex_unregister(int id)
{
	int slot = id & 0xff;
	if (slot <= 0 || slot >= MAX_TEXTURES)
		return;
	if (g_tex[slot].used && g_tex[slot].tex == id) {
		g_tex[slot].used = 0;
		g_tex[slot].tex = 0;
		g_tex[slot].w = 0;
		g_tex[slot].h = 0;
		g_tex[slot].path[0] = '\0';
		g_file_w[slot] = 0;
		g_file_h[slot] = 0;
	}
}

typedef struct {
	int used, w, h, tex;
	uint8_t *px;
	uint8_t *dirty_rows;
	int has_native_dirty;
} rf3_bmp_t;

static rf3_bmp_t g_bmp[MAX_BMPS];
static struct {
	uint32_t used, peak, creates, frees, detaches, failures;
} g_bmp_stats;
static int32_t *g_cmds = NULL;
static int32_t g_input_buf[18]; /* M88: shared zero-crossing Int32Array for per-frame input flags */
static int g_perf_phase_active = 0; /* M88: skip syscalls & 30-frame JS_Eval when profiling/scripts off */
static JSContext *g_ctx = NULL;
static rf3_floor_t *g_floor44 = NULL; /* context-bound CPU-only numeric mirror */
static double g_map_zoom71=1.0, g_map_width71=950.0, g_map_height71=720.0;
static rf3_walk_t *g_walk52 = NULL;   /* M52 whole-stage native walker + stable Y-sort */
static rf3_search_t *g_search55 = NULL; /* M55 native A* findPath + explore BFS */
static rf3_world_t *g_world56 = NULL;   /* M56 native LoS + minimap + UTMS */
static uint32_t g_auto_gc_count = 0;  /* counts auto-GC threshold resets observed on Vita */
#define RF3_VITA_GC_THRESH (64u * 1024u * 1024u)
static rf3_platform_t g_plat;
static double g_last_ms = 0;
static int g_frames = 300; /* 0 = run forever */
#ifdef __vita__
/* The game's own asset paths are relative ("./assets/images/..."); inside the VPK they live next
   to eboot.bin, i.e. on app0:. */
static char g_root[512] = "app0:";
#else
static char g_root[512] = ".";
#endif
static float g_view_scale = 1.0f;
/* Text is rendered ~25% larger than the layout size: at 960x544 the game's own 14/16 px styles
   become 10-12 device px of CJK, which is not readable on a 5" panel. The atlas is baked at
   g_view_total * g_text_scale device pixels and drawn 1:1, so the glyphs stay pixel-exact. */
static float g_text_scale = 1.0f;
/* Target simulation rate. 60 costs twice the JS of 30 and, in a pixel-art turn-based game, is
 * not visible: pokerogue-vita shipped a 30 fps lock for the same reason. */
/* Present rate cap. The game is turn based, so 30 was enough for correctness, but
   animation and camera pans look much better at 60 and a frame only costs a few ms. */
static int g_target_fps = 60;
static double g_next_frame_ms = 0.0;
#ifdef __vita__
static char g_bc_cache[512] = "ux0:data/RogueFable3/jsbc.bin";
#else
static char g_bc_cache[512] = "jsbc.bin";
#endif
static float g_view_total = 0.75f; /* 1280x720 game space -> 960x540 panel, incl. --scale */

// The game asks for "assets/images/Tileset.png" exactly as a browser would; on disk that
// lives under the checkout's src/ directory.
static const char *resolve(const char *path, char *out, size_t n)
{
	if (!path || !path[0] || path[0] == '/' || !strncmp(path, "app0:", 5) || !strncmp(path, "ux0:", 4)) {
		snprintf(out, n, "%s", path ? path : "");
		return out;
	}
	while (path[0] == '.' && path[1] == '/')
		path += 2; /* "./assets/..." -> "assets/..." ; "app0:/./assets" upsets the fuzzy loader */
	snprintf(out, n, "%s/%s", g_root, path);
	return out;
}

// ---------------------------------------------------------------------------------------
// helpers
static void js_log(const char *fmt, ...)
{
	char buf[1024];
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(buf, sizeof buf, fmt, ap);
	va_end(ap);
	rf3_log("%s", buf);
}

static char *read_whole_file(const char *path, size_t *size)
{
	void *buf = rf3_read_file(path, size);
	if (!buf)
		return NULL;
	if (size)
		*size = *(size_t *)size;
	return (char *)buf;
}

// ---------------------------------------------------------------------------------------
// native functions exposed to JS as __rf3.*

static char g_last_tex_path[192];

static JSValue js_tex_load(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	const char *path = JS_ToCString(ctx, argv[0]);
	if (!path)
		return JS_NewInt32(ctx, 0);
	/* argv[1]: linear filtering. UI chrome (buttons/bars/menu frames) is drawn at 1.5x
	 * device scale -- point sampling there rasterises a 1px source border as 1px on one
	 * edge and 2px on the other (device pixel centers land at 1/3 and 2/3 of the border),
	 * which the user reported as "按钮四边白边不一样". Linear makes every side an even
	 * 1.5px (one solid + one 50% texel). World tile art keeps point sampling. */
	uint32_t linear = 0;
	if (argc > 1)
		JS_ToUint32(ctx, &linear, argv[1]);
	char full[768];
	resolve(path, full, sizeof full);
	snprintf(g_last_tex_path, sizeof g_last_tex_path, "%s", full);
	size_t n = 0;
	uint8_t *file = (uint8_t *)rf3_read_file(full, &n);
	JS_FreeCString(ctx, path);
	if (!file)
		return JS_NewInt32(ctx, 0);
	int w = 0, h = 0, comp = 0;
	uint8_t *px = stbi_load_from_memory(file, (int)n, &w, &h, &comp, 4);
	free(file);
	if (!px)
		return JS_NewInt32(ctx, 0);
	int id = rf3r_texture_create(px, w, h, (int)linear);
	free(px);
	if (id <= 0)
		return JS_NewInt32(ctx, 0);
	host_tex_register(id, w, h, g_last_tex_path);
	return JS_NewInt32(ctx, id);
}

/* --- UI chrome prescale --------------------------------------------------------------
 * Chrome sprites are drawn at sprite scale 2 (the game's SCALE_FACTOR) through a 0.75
 * view = 1.5 device px per source px. A 1 px border then falls on a fractional device pixel
 * and the sampler's edge handling makes the four borders of one button render differently:
 * the left border blends toward the in-texture interior, the right border clamps at the
 * texture edge (full-intensity bleed), and the top/bottom borders blend into the adjacent
 * frame's border -- the user's "按钮四边白边不一样". Resampling each frame ONCE here, with
 * mirrored edges, bakes the same 1.5 px border on all four sides; the quad then draws 1:1
 * with point sampling, exactly like the font atlas after M30. */
static float prescale_mirror(float v, float maxv)
{
	if (v < 0.0f)
		v = -v;
	if (v > maxv)
		v = 2.0f * maxv - v;
	return v < 0.0f ? 0.0f : v;
}

static uint8_t *prescale_frames(const uint8_t *src, int w, int h, int fw, int fh,
                                float factor, int *out_w, int *out_h)
{
	int cols = fw > 0 ? w / fw : 1, rows = fh > 0 ? h / fh : 1;
	if (cols < 1 || rows < 1 || fw <= 0 || fh <= 0)
		return NULL;
	int dw = (int)((float)fw * factor + 0.5f), dh = (int)((float)fh * factor + 0.5f);
	if (dw < 1 || dh < 1)
		return NULL;
	int nw = dw * cols, nh = dh * rows;
	uint8_t *dst = (uint8_t *)calloc((size_t)nw * (size_t)nh, 4);
	if (!dst)
		return NULL;
	for (int r = 0; r < rows; r++) {
		for (int c = 0; c < cols; c++) {
			for (int y = 0; y < dh; y++) {
				float sy = ((float)y + 0.5f) / factor - 0.5f;
				sy = prescale_mirror(sy, (float)(fh - 1));
				int iy = (int)sy;
				float fyv = sy - (float)iy;
				if (iy > fh - 2) { iy = fh - 2; fyv = 1.0f; }
				if (iy < 0) { iy = 0; fyv = 0.0f; }
				int iy1 = iy + 1 < fh ? iy + 1 : iy;
				for (int x = 0; x < dw; x++) {
					float sx = ((float)x + 0.5f) / factor - 0.5f;
					sx = prescale_mirror(sx, (float)(fw - 1));
					int ix = (int)sx;
					float fxv = sx - (float)ix;
					if (ix > fw - 2) { ix = fw - 2; fxv = 1.0f; }
					if (ix < 0) { ix = 0; fxv = 0.0f; }
					int ix1 = ix + 1 < fw ? ix + 1 : ix;
					const uint8_t *s00 = &src[((size_t)(r * fh + iy) * w + (c * fw + ix)) * 4];
					const uint8_t *s10 = &src[((size_t)(r * fh + iy) * w + (c * fw + ix1)) * 4];
					const uint8_t *s01 = &src[((size_t)(r * fh + iy1) * w + (c * fw + ix)) * 4];
					const uint8_t *s11 = &src[((size_t)(r * fh + iy1) * w + (c * fw + ix1)) * 4];
					uint8_t *d = &dst[((size_t)(r * dh + y) * nw + (c * dw + x)) * 4];
					float w00 = (1.0f - fxv) * (1.0f - fyv), w10 = fxv * (1.0f - fyv);
					float w01 = (1.0f - fxv) * fyv, w11 = fxv * fyv;
					for (int k = 0; k < 4; k++)
						d[k] = (uint8_t)(s00[k] * w00 + s10[k] * w10 + s01[k] * w01 + s11[k] * w11 + 0.5f);
				}
			}
		}
	}
	*out_w = nw;
	*out_h = nh;
	return dst;
}

static JSValue js_tex_prescale(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t id = 0, fw = 0, fh = 0;
	JS_ToInt32(ctx, &id, argv[0]);
	if (argc > 1)
		JS_ToInt32(ctx, &fw, argv[1]);
	if (argc > 2)
		JS_ToInt32(ctx, &fh, argv[2]);
	(void)this_val;
	rf3_tex_t *t = host_tex(id);
	if (!t || !t->path[0])
		return JS_NewInt32(ctx, 0);
	char path[768];
	snprintf(path, sizeof path, "%s", t->path);
	size_t n = 0;
	uint8_t *file = (uint8_t *)rf3_read_file(path, &n);
	if (!file)
		return JS_NewInt32(ctx, 0);
	int w = 0, h = 0, comp = 0;
	uint8_t *px = stbi_load_from_memory(file, (int)n, &w, &h, &comp, 4);
	free(file);
	if (!px)
		return JS_NewInt32(ctx, 0);
	if (w != t->w || h != t->h) { /* registry/file mismatch: stale id, keep the original */
		free(px);
		return JS_NewInt32(ctx, 0);
	}
	if (fw <= 0)
		fw = w;
	if (fh <= 0)
		fh = h;
	float factor = 2.0f * g_view_total; /* game SCALE_FACTOR 2 * view 0.75 = 1.5 */
	int nw = 0, nh = 0;
	uint8_t *dst = prescale_frames(px, w, h, fw, fh, factor, &nw, &nh);
	free(px);
	if (!dst)
		return JS_NewInt32(ctx, 0);
	int nid = rf3r_texture_create(dst, nw, nh, 0);
	free(dst);
	if (nid <= 0)
		return JS_NewInt32(ctx, 0);
	host_tex_unregister(id);
	rf3r_texture_destroy(id);
	host_tex_register(nid, nw, nh, path);
	int slot = nid & 0xff;
	g_file_w[slot] = w;
	g_file_h[slot] = h;
	rf3_log("prescale %s %dx%d (%dx%d frames) -> %dx%d", path, w, h, fw, fh, nw, nh);
	return JS_NewInt32(ctx, nid);
}

static JSValue js_tex_file_w(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t v = 0;
	JS_ToInt32(ctx, &v, argv[0]);
	(void)this_val; (void)argc;
	rf3_tex_t *t = host_tex(v);
	return JS_NewInt32(ctx, t ? g_file_w[v & 0xff] : 0);
}

static JSValue js_tex_file_h(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t v = 0;
	JS_ToInt32(ctx, &v, argv[0]);
	(void)this_val; (void)argc;
	rf3_tex_t *t = host_tex(v);
	return JS_NewInt32(ctx, t ? g_file_h[v & 0xff] : 0);
}

static JSValue js_view_scale(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val; (void)argc; (void)argv;
	return JS_NewFloat64(ctx, (double)g_view_total);
}

static JSValue js_tex_w(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t v = 0;
	JS_ToInt32(ctx, &v, argv[0]);
	{ rf3_tex_t *t = host_tex(v); return JS_NewInt32(ctx, t ? t->w : 0); }
}

static JSValue js_tex_h(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t v = 0;
	JS_ToInt32(ctx, &v, argv[0]);
	{ rf3_tex_t *t = host_tex(v); return JS_NewInt32(ctx, t ? t->h : 0); }
}

static JSValue js_read_text(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	const char *path = JS_ToCString(ctx, argv[0]);
	if (!path)
		return JS_NULL;
	char full[768];
	resolve(path, full, sizeof full);
	JS_FreeCString(ctx, path);
	size_t n = 0;
	char *data = (char *)rf3_read_file(full, &n);
	if (!data)
		return JS_NULL;
	char *tmp = realloc(data, n + 1);
	if (!tmp) {
		free(data);
		return JS_NULL;
	}
	tmp[n] = 0;
	JSValue v = JS_NewString(ctx, tmp);
	free(tmp);
	return v;
}

static JSValue js_text_make(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	const char *s = JS_ToCString(ctx, argv[0]);
	int32_t px = 14, stroke = 0;
	JS_ToInt32(ctx, &px, argv[1]);
	if (argc > 2)
		JS_ToInt32(ctx, &stroke, argv[2]);
	double line_spacing = 0.0;
	if (argc > 3)
		JS_ToFloat64(ctx, &line_spacing, argv[3]);
	if (!isfinite(line_spacing))
		line_spacing = 0.0;
	int h = rf3_text_alloc_layout(s ? s : "", px, (int)stroke, (float)line_spacing);
	if (s)
		JS_FreeCString(ctx, s);
	return JS_NewInt32(ctx, h);
}

static JSValue js_text_w(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t h = 0;
	JS_ToInt32(ctx, &h, argv[0]);
	return JS_NewFloat64(ctx, rf3_text_width(h));
}

static JSValue js_text_h(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t h = 0;
	JS_ToInt32(ctx, &h, argv[0]);
	return JS_NewFloat64(ctx, rf3_text_height(h));
}

/* M74: pure font measurement; never allocates a text handle or GPU texture. */
static JSValue js_text_bounds(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	if (argc < 2)
		return JS_ThrowTypeError(ctx, "text_bounds expects text and font size");
	const char *s = JS_ToCString(ctx, argv[0]);
	if (!s) return JS_EXCEPTION;
	int32_t px = 14, stroke = 0;
	double spacing = 0.0;
	if (JS_ToInt32(ctx, &px, argv[1]) < 0 ||
	    (argc > 2 && JS_ToInt32(ctx, &stroke, argv[2]) < 0) ||
	    (argc > 3 && JS_ToFloat64(ctx, &spacing, argv[3]) < 0)) {
		JS_FreeCString(ctx, s);
		return JS_EXCEPTION;
	}
	if (!isfinite(spacing)) spacing = 0.0;
	float w = 0.0f, h = 0.0f;
	rf3_text_measure_bounds(s, px, stroke, (float)spacing, &w, &h);
	JS_FreeCString(ctx, s);
	JSValue a = JS_NewArray(ctx);
	if (JS_IsException(a)) return a;
	if (JS_SetPropertyUint32(ctx, a, 0, JS_NewFloat64(ctx, w)) < 0 ||
	    JS_SetPropertyUint32(ctx, a, 1, JS_NewFloat64(ctx, h)) < 0) {
		JS_FreeValue(ctx, a);
		return JS_EXCEPTION;
	}
	return a;
}

static JSValue js_text_free(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t h = 0;
	JS_ToInt32(ctx, &h, argv[0]);
	rf3_text_free(h);
	return JS_UNDEFINED;
}

// Keep the first balanced top-level JSON value in place; drop any trailing
// garbage left by an old, longer save file (see js_storage_get).
static void json_trim_tail(char *s)
{
	char *p = s;
	while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')
		p++;
	if (*p != '{' && *p != '[')
		return;
	int depth = 0, instr = 0, esc = 0;
	for (; *p; p++) {
		if (instr) {
			if (esc)
				esc = 0;
			else if (*p == '\\')
				esc = 1;
			else if (*p == '"')
				instr = 0;
			continue;
		}
		if (*p == '"')
			instr = 1;
		else if (*p == '{' || *p == '[')
			depth++;
		else if (*p == '}' || *p == ']') {
			if (--depth == 0) {
				p[1] = 0;
				return;
			}
		}
	}
}

static int storage_path(JSContext *ctx, JSValueConst value, char *path, size_t capacity)
{
	size_t length = 0;
	const char *key = JS_ToCStringLen(ctx, &length, value);
	if (!key) return -1;
	// Preserve the legacy flat-file format, never truncate or escape its directory.
	int invalid = strlen(key) != length || strchr(key, '/') || strchr(key, '\\');
	int written = invalid ? -1 : snprintf(path, capacity, "ux0:data/RogueFable3/save_%s.dat", key);
	JS_FreeCString(ctx, key);
	if (written < 0 || (size_t)written >= capacity) {
		JS_ThrowTypeError(ctx, "Unsupported saved-data key");
		return -1;
	}
	return 0;
}

// QuickJS-ng InternalError is uncatchable. Ordinary persistence failures must
// remain catchable so callers can retry without changing their cached value.
static JSValue storage_error(JSContext *ctx, const char *message)
{
	JSValue error = JS_NewError(ctx);
	if (JS_IsException(error)) return JS_EXCEPTION;
	if (JS_SetPropertyStr(ctx, error, "name", JS_NewString(ctx, "StorageError")) < 0 ||
	    JS_SetPropertyStr(ctx, error, "message", JS_NewString(ctx, message)) < 0) {
		JS_FreeValue(ctx, error);
		return JS_EXCEPTION;
	}
	return JS_Throw(ctx, error);
}

typedef struct { JSContext *ctx; JSValue keys; uint32_t count; } storage_keys_t;

static int storage_key_file(const char *name, void *opaque)
{
	storage_keys_t *out = (storage_keys_t *)opaque;
	size_t n = strlen(name);
	if (n < 9 || strncmp(name, "save_", 5) || strcmp(name + n - 4, ".dat")) return 0;
	if (out->count == UINT32_MAX) {
		JS_ThrowRangeError(out->ctx, "Too many saved-data keys");
		return -1;
	}
	JSValue key = JS_NewStringLen(out->ctx, name + 5, n - 9);
	if (JS_IsException(key)) return -1;
	if (JS_SetPropertyUint32(out->ctx, out->keys, out->count, key) < 0) return -1;
	out->count++;
	return 0;
}

static JSValue js_storage_keys(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val; (void)argc; (void)argv;
	storage_keys_t out = {ctx, JS_NewArray(ctx), 0};
	if (JS_IsException(out.keys)) return JS_EXCEPTION;
	if (rf3_visit_files("ux0:data/RogueFable3", storage_key_file, &out) != 0) {
		JS_FreeValue(ctx, out.keys);
		if (JS_HasException(ctx)) return JS_EXCEPTION;
		return storage_error(ctx, "Cannot enumerate saved-data directory");
	}
	return out.keys;
}

static JSValue js_storage_get(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	if (argc < 1) return JS_ThrowTypeError(ctx, "storage_get requires a key");
	char path[256];
	if (storage_path(ctx, argv[0], path, sizeof path) < 0) return JS_EXCEPTION;
	size_t n = 0;
	char *data = (char *)rf3_read_file(path, &n);
	if (!data) return JS_NULL;
	char *tmp = realloc(data, n + 1);
	if (!tmp) {
		free(data);
		return JS_ThrowOutOfMemory(ctx);
	}
	tmp[n] = 0;
	// Keep the M15 repair for legacy JSON files with stale trailing bytes.
	json_trim_tail(tmp);
	JSValue v = JS_NewString(ctx, tmp);
	free(tmp);
	return v;
}

static JSValue js_storage_set(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	if (argc < 2) return JS_ThrowTypeError(ctx, "storage_set requires a key and value");
	char path[256];
	if (storage_path(ctx, argv[0], path, sizeof path) < 0) return JS_EXCEPTION;
	int result;
	if (JS_IsNull(argv[1]) || JS_IsUndefined(argv[1])) {
		result = rf3_delete_file(path);
	} else {
		const char *val = JS_ToCString(ctx, argv[1]);
		if (!val) return JS_EXCEPTION; // conversion failure must not delete the old value
		result = rf3_write_file(path, val, strlen(val));
		JS_FreeCString(ctx, val);
	}
	if (result != 0) {
		char message[320];
		snprintf(message, sizeof message, "Cannot persist saved data: %s", path);
		return storage_error(ctx, message);
	}
	return JS_UNDEFINED;
}

// Audio: the shim registers each loaded sound key with its file path, then plays by key. The
// backend (runtime/audio_vita.c) decodes Ogg with stb_vorbis and streams MP3 with minimp3.
void rf3_audio_log(const char *fmt, ...)
{
	char buf[512];
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(buf, sizeof buf, fmt, ap);
	va_end(ap);
	js_log("%s", buf);
}

// Kept next to the registration table so js_sound can route MP3s to the streaming music channel.
#define AUDIO_ROUTES 48
static struct {
	char key[64];
	char path[192];
} g_audio_route[AUDIO_ROUTES];
static int g_audio_routes;

static char *audio_path_for(const char *key)
{
	for (int i = 0; i < g_audio_routes; i++)
		if (!strcmp(g_audio_route[i].key, key))
			return g_audio_route[i].path;
	return NULL;
}

static void audio_path_set(const char *key, const char *path)
{
	for (int i = 0; i < g_audio_routes; i++)
		if (!strcmp(g_audio_route[i].key, key)) {
			snprintf(g_audio_route[i].path, sizeof g_audio_route[i].path, "%s", path);
			return;
		}
	if (g_audio_routes >= AUDIO_ROUTES)
		return;
	snprintf(g_audio_route[g_audio_routes].key, sizeof g_audio_route[0].key, "%s", key);
	snprintf(g_audio_route[g_audio_routes].path, sizeof g_audio_route[0].path, "%s", path);
	g_audio_routes++;
}

static JSValue js_sound_reg(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	if (argc < 2)
		return JS_UNDEFINED;
	const char *key = JS_ToCString(ctx, argv[0]);
	const char *path = JS_ToCString(ctx, argv[1]);
	if (key && path) {
		char resolved[768];
		resolve(path, resolved, sizeof resolved);
		rf3_audio_register(key, resolved);
		audio_path_set(key, resolved);
	}
	if (key)
		JS_FreeCString(ctx, key);
	if (path)
		JS_FreeCString(ctx, path);
	return JS_UNDEFINED;
}

static JSValue js_sound(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	if (argc < 1)
		return JS_UNDEFINED;
	const char *key = JS_ToCString(ctx, argv[0]);
	int32_t loop = 0, vol = 200;
	if (argc > 1)
		JS_ToInt32(ctx, &loop, argv[1]);
	if (argc > 2)
		JS_ToInt32(ctx, &vol, argv[2]);
	if (key) {
		const char *path = audio_path_for(key);
		size_t plen = path ? strlen(path) : 0;
		if (plen > 4 && !strcmp(path + plen - 4, ".mp3")) {
			rf3_audio_log("sound: music key='%s' vol=%d", key, vol);
			rf3_audio_music_play(path, vol);
		} else {
			rf3_audio_play(key, loop, vol);
		}
	}
	if (key)
		JS_FreeCString(ctx, key);
	return JS_UNDEFINED;
}

static JSValue js_sound_stop(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	if (argc > 0) {
		const char *key = JS_ToCString(ctx, argv[0]);
		if (key) {
			/* Music tracks live on the stream channel, not in the effect voice pool, so
			 * gs.stopAllMusic() and the HUD music toggle have to reach it explicitly. */
			const char *path = audio_path_for(key);
			size_t plen = path ? strlen(path) : 0;
			if (plen > 4 && !strcmp(path + plen - 4, ".mp3"))
				rf3_audio_music_stop();
			else
				rf3_audio_stop(key);
			JS_FreeCString(ctx, key);
		}
	} else {
		rf3_audio_stop_all();
		rf3_audio_music_stop();
	}
	return JS_UNDEFINED;
}

static JSValue js_music_play(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	if (argc < 1)
		return JS_UNDEFINED;
	const char *path = JS_ToCString(ctx, argv[0]);
	int32_t vol = 170;
	if (argc > 1)
		JS_ToInt32(ctx, &vol, argv[1]);
	if (path) {
		char resolved[768];
		resolve(path, resolved, sizeof resolved);
		rf3_audio_music_play(resolved, vol);
		JS_FreeCString(ctx, path);
	}
	return JS_UNDEFINED;
}

static JSValue js_music_set_volume(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	(void)ctx;
	if (argc < 1)
		return JS_UNDEFINED;
	int32_t vol = 0;
	JS_ToInt32(ctx, &vol, argv[0]);
	rf3_audio_music_set_volume(vol);
	return JS_UNDEFINED;
}

static JSValue js_music_stop(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	(void)argc;
	(void)argv;
	(void)ctx;
	rf3_audio_music_stop();
	return JS_UNDEFINED;
}

static JSValue js_audio_stats(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	(void)argc;
	(void)argv;
	char buf[128];
	snprintf(buf, sizeof buf, "audio keys=%d plays=%d music=%d voices=%d", rf3_audio_key_count(),
	         rf3_audio_play_count(), rf3_audio_music_count(), rf3_audio_voice_count());
	return JS_NewString(ctx, buf);
}

static JSValue js_bmp_new(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t w = 0, h = 0;
	JS_ToInt32(ctx, &w, argv[0]);
	JS_ToInt32(ctx, &h, argv[1]);
	if (w <= 0 || h <= 0 || w > 4096 || h > 4096) {
		g_bmp_stats.failures++;
		return JS_NewInt32(ctx, 0);
	}
	for (int i = 1; i < MAX_BMPS; i++) {
		if (g_bmp[i].used)
			continue;
		uint8_t *px = calloc((size_t)w * h, 4);
		if (!px) {
			g_bmp_stats.failures++;
			return JS_NewInt32(ctx, 0);
		}
		g_bmp[i].used = 1;
		g_bmp[i].w = w;
		g_bmp[i].h = h;
		g_bmp[i].px = px;
		g_bmp[i].dirty_rows = NULL;
		g_bmp[i].has_native_dirty = 0;
		g_bmp[i].tex = 0;
		g_bmp_stats.creates++;
		g_bmp_stats.used++;
		if (g_bmp_stats.used > g_bmp_stats.peak)
			g_bmp_stats.peak = g_bmp_stats.used;
		return JS_NewInt32(ctx, i);
	}
	g_bmp_stats.failures++;
	if (g_bmp_stats.failures <= 8)
		rf3_log("bitmap slots exhausted (%d/%d) for %dx%d",
		        (int)g_bmp_stats.used, MAX_BMPS - 1, (int)w, (int)h);
	return JS_NewInt32(ctx, 0);
}

static JSValue js_bmp_draw(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t bh = 0, tex = 0;
	JS_ToInt32(ctx, &bh, argv[0]);
	JS_ToInt32(ctx, &tex, argv[1]);
	if (bh <= 0 || bh >= MAX_BMPS || !g_bmp[bh].used || !host_tex(tex))
		return JS_UNDEFINED;
	/* The shim only blits a cached image into a blank bitmap (loader.js builds the dark
	 * tilesets this way). Textures live in GPU memory, so rather than a readback we decode
	 * the source file again -- it happens twice at boot and never again. */
	rf3_tex_t *t = host_tex(tex);
	if (!t->path[0])
		return JS_UNDEFINED;
	size_t n = 0;
	uint8_t *file = (uint8_t *)rf3_read_file(t->path, &n);
	if (!file)
		return JS_UNDEFINED;
	int sw = 0, sh = 0, comp = 0;
	uint8_t *px = stbi_load_from_memory(file, (int)n, &sw, &sh, &comp, 4);
	free(file);
	if (!px)
		return JS_UNDEFINED;
	int cw = sw < g_bmp[bh].w ? sw : g_bmp[bh].w;
	int ch = sh < g_bmp[bh].h ? sh : g_bmp[bh].h;
	for (int y = 0; y < ch; y++)
		memcpy(g_bmp[bh].px + (size_t)y * g_bmp[bh].w * 4, px + (size_t)y * sw * 4, (size_t)cw * 4);
	free(px);
	return JS_UNDEFINED;
}

// Recognised idiom: loader.js halves RGB on every non-transparent pixel to build the
// "dark" tilesets. Running that callback per pixel through QuickJS would take seconds, so
// the shim specialises it.
/* Source-over blend of one RGBA colour into a bitmap rectangle. This is the whole canvas API the
 * game's shadow mask and minimap actually use; everything else was gradients (below). */
static void bmp_blend_rect(rf3_bmp_t *b, int x, int y, int w, int h, uint32_t rgba)
{
	uint32_t sa = (rgba >> 24) & 0xff;
	if (!sa)
		return;
	if (w <= 0 || h <= 0)
		return;
	if (x < 0) { if (w <= -x) return; w += x; x = 0; }
	if (y < 0) { if (h <= -y) return; h += y; y = 0; }
	if (x >= b->w || y >= b->h)
		return;
	if (w > b->w - x) w = b->w - x;
	if (h > b->h - y) h = b->h - y;
	if (w <= 0 || h <= 0)
		return;
	uint8_t sr = (rgba >> 16) & 0xff, sg = (rgba >> 8) & 0xff, sb = rgba & 0xff;
	for (int j = 0; j < h; j++) {
		uint8_t *row = b->px + ((size_t)(y + j) * b->w + x) * 4;
		for (int i = 0; i < w; i++) {
			uint8_t *d = row + i * 4;
			uint32_t da = d[3];
			if (sa == 255 || da == 0) {
				d[0] = sr; d[1] = sg; d[2] = sb; d[3] = (uint8_t)sa;
			} else {
				uint32_t out_a = sa + da * (255 - sa) / 255;
				d[0] = (uint8_t)((sr * sa + d[0] * da * (255 - sa) / 255) / out_a);
				d[1] = (uint8_t)((sg * sa + d[1] * da * (255 - sa) / 255) / out_a);
				d[2] = (uint8_t)((sb * sa + d[2] * da * (255 - sa) / 255) / out_a);
				d[3] = (uint8_t)out_a;
			}
		}
	}
}

static JSValue js_bmp_fill(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t bh = 0, x = 0, y = 0, w = 0, h = 0;
	uint32_t color = 0;
	(void)this_val;
	if (argc < 6)
		return JS_UNDEFINED;
	JS_ToInt32(ctx, &bh, argv[0]);
	JS_ToInt32(ctx, &x, argv[1]);
	JS_ToInt32(ctx, &y, argv[2]);
	JS_ToInt32(ctx, &w, argv[3]);
	JS_ToInt32(ctx, &h, argv[4]);
	JS_ToUint32(ctx, &color, argv[5]);
	if (bh <= 0 || bh >= MAX_BMPS || !g_bmp[bh].used)
		return JS_UNDEFINED;
	bmp_blend_rect(&g_bmp[bh], x, y, w, h, color);
	return JS_UNDEFINED;
}

/* Radial gradient fill: the shadow mask and every light are exactly this shape, and doing it in C
 * beats running a million JS callbacks through the interpreter. */
static JSValue js_bmp_upload(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t bh = 0;
	(void)this_val;
	JS_ToInt32(ctx, &bh, argv[0]);
	if (bh <= 0 || bh >= MAX_BMPS || !g_bmp[bh].used)
		return JS_NewInt32(ctx, 0);
	if (!g_bmp[bh].tex || !host_tex(g_bmp[bh].tex)) {
		g_bmp[bh].tex = rf3r_texture_create(g_bmp[bh].px, g_bmp[bh].w, g_bmp[bh].h, 0);
		if (g_bmp[bh].tex > 0)
			host_tex_register(g_bmp[bh].tex, g_bmp[bh].w, g_bmp[bh].h, NULL);
		if (g_bmp[bh].dirty_rows)
			memset(g_bmp[bh].dirty_rows, 0, (size_t)g_bmp[bh].h);
		g_bmp[bh].has_native_dirty = 0;
	} else if (argc >= 2 && JS_IsArray(argv[1])) {
		/* M46: JS passes merged dirty bands [[x,y,w,h],...] for rect-tracked bitmaps.
		 * We upload whole-row slices of those bands (row granularity is exact because a
		 * band always spans whole rows of the minimap cells). Regions outside the bitmap
		 * or a malformed list fall back to the full update. */
		int64_t n = 0;
		JSValue len_v = JS_GetPropertyStr(ctx, argv[1], "length");
		JS_ToInt64(ctx, &n, len_v);
		JS_FreeValue(ctx, len_v);
		if (n <= 0 || n > 4096) {
			rf3r_texture_update(g_bmp[bh].tex, g_bmp[bh].px);
			return JS_NewInt32(ctx, g_bmp[bh].tex);
		}
		int w = g_bmp[bh].w, h = g_bmp[bh].h;
		/* Collect row bands: for each row mark touched, then emit merged [y0,y1) runs. */
		uint8_t *rows = (uint8_t *)malloc((size_t)h);
		if (!rows) {
			rf3r_texture_update(g_bmp[bh].tex, g_bmp[bh].px);
			return JS_NewInt32(ctx, g_bmp[bh].tex);
		}
		memset(rows, 0, (size_t)h);
		int ok = 1;
		for (int i = 0; i < n && ok; i++) {
			JSValue e = JS_GetPropertyUint32(ctx, argv[1], (uint32_t)i);
			if (!JS_IsArray(e)) {
				JS_FreeValue(ctx, e);
				ok = 0;
				break;
			}
			/* parse [x,y,w,h] ints */
			int32_t rx = 0, ry = 0, rw = 0, rh = 0;
			for (int k = 0; k < 4; k++) {
				JSValue f = JS_GetPropertyUint32(ctx, e, (uint32_t)k);
				int32_t v = 0;
				if (JS_ToInt32(ctx, &v, f) < 0) ok = 0;
				if (k == 0) rx = v; else if (k == 1) ry = v; else if (k == 2) rw = v; else rh = v;
				JS_FreeValue(ctx, f);
			}
			JS_FreeValue(ctx, e);
			if (!ok) break;
			if (rw <= 0 || rh <= 0) continue;
			if (rx < 0) { if (rw <= -rx) continue; rw += rx; rx = 0; }
			if (ry < 0) { if (rh <= -ry) continue; rh += ry; ry = 0; }
			if (rx >= w || ry >= h) continue;
			if (rw > w - rx) rw = w - rx;
			if (rh > h - ry) rh = h - ry;
			if (rw <= 0 || rh <= 0) continue;
			memset(rows + ry, 1, (size_t)rh);
		}
		if (!ok) {
			free(rows);
			if (JS_HasException(ctx))
				JS_FreeValue(ctx, JS_GetException(ctx));
			rf3r_texture_update(g_bmp[bh].tex, g_bmp[bh].px);
			return JS_NewInt32(ctx, g_bmp[bh].tex);
		}
		/* Emit contiguous row runs; upload directly from the contiguous CPU bitmap rows (no 313KB malloc/copy). */
		size_t row_bytes = (size_t)w * 4;
		int y = 0;
		while (y < h) {
			if (!rows[y]) { y++; continue; }
			int y0 = y;
			while (y < h && rows[y]) y++;
			int rh = y - y0;
			rf3r_texture_update_region(g_bmp[bh].tex, g_bmp[bh].px + (size_t)y0 * row_bytes, y0, rh);
		}
		free(rows);
		if (g_bmp[bh].dirty_rows) {
			memset(g_bmp[bh].dirty_rows, 0, (size_t)h);
			g_bmp[bh].has_native_dirty = 0;
		}
	} else if (g_bmp[bh].has_native_dirty && g_bmp[bh].dirty_rows && (argc < 2 || JS_IsNull(argv[1]) || JS_IsUndefined(argv[1]))) {
		/* M56: upload native-tracked dirty rows directly with zero JS rect allocations. */
		int w = g_bmp[bh].w, h = g_bmp[bh].h;
		size_t row_bytes = (size_t)w * 4;
		uint8_t *rows = g_bmp[bh].dirty_rows;
		int y = 0;
		while (y < h) {
			if (!rows[y]) { y++; continue; }
			int y0 = y;
			while (y < h && rows[y]) y++;
			int rh = y - y0;
			rf3r_texture_update_region(g_bmp[bh].tex, g_bmp[bh].px + (size_t)y0 * row_bytes, y0, rh);
		}
		memset(rows, 0, (size_t)h);
		g_bmp[bh].has_native_dirty = 0;
	} else {
		rf3r_texture_update(g_bmp[bh].tex, g_bmp[bh].px);
		if (g_bmp[bh].dirty_rows) {
			memset(g_bmp[bh].dirty_rows, 0, (size_t)g_bmp[bh].h);
			g_bmp[bh].has_native_dirty = 0;
		}
	}
	return JS_NewInt32(ctx, g_bmp[bh].tex);
}

static JSValue js_bmp_pixel(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t bh = 0, x = 0, y = 0;
	(void)this_val;
	JS_ToInt32(ctx, &bh, argv[0]);
	JS_ToInt32(ctx, &x, argv[1]);
	JS_ToInt32(ctx, &y, argv[2]);
	if (bh <= 0 || bh >= MAX_BMPS || !g_bmp[bh].used || x < 0 || y < 0 || x >= g_bmp[bh].w || y >= g_bmp[bh].h)
		return JS_NewInt32(ctx, 0);
	uint8_t *p = g_bmp[bh].px + ((size_t)y * g_bmp[bh].w + x) * 4;
	uint32_t px = ((uint32_t)p[3] << 24) | ((uint32_t)p[0] << 16) | ((uint32_t)p[1] << 8) | (uint32_t)p[2];
	return JS_NewInt32(ctx, (int32_t)px);
}

static JSValue js_bmp_gradient(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t bh = 0, x = 0, y = 0, w = 0, h = 0;
	double cx = 0, cy = 0, r0 = 0, r1 = 1;
	uint32_t c0 = 0, c1 = 0;
	double power = 1.0;
	(void)this_val;
	if (argc < 11)
		return JS_UNDEFINED;
	JS_ToInt32(ctx, &bh, argv[0]);
	JS_ToInt32(ctx, &x, argv[1]);
	JS_ToInt32(ctx, &y, argv[2]);
	JS_ToInt32(ctx, &w, argv[3]);
	JS_ToInt32(ctx, &h, argv[4]);
	JS_ToFloat64(ctx, &cx, argv[5]);
	JS_ToFloat64(ctx, &cy, argv[6]);
	JS_ToFloat64(ctx, &r0, argv[7]);
	JS_ToFloat64(ctx, &r1, argv[8]);
	JS_ToUint32(ctx, &c0, argv[9]);
	JS_ToUint32(ctx, &c1, argv[10]);
	if (argc >= 12) {
		JS_ToFloat64(ctx, &power, argv[11]);
		if (!(power > 0.0) || !isfinite(power))
			power = 1.0;
	}
	if (bh <= 0 || bh >= MAX_BMPS || !g_bmp[bh].used)
		return JS_UNDEFINED;
	rf3_bmp_t *b = &g_bmp[bh];
	if (w <= 0 || h <= 0)
		return JS_UNDEFINED;
	if (x < 0) { if (w <= -x) return JS_UNDEFINED; w += x; x = 0; }
	if (y < 0) { if (h <= -y) return JS_UNDEFINED; h += y; y = 0; }
	if (x >= b->w || y >= b->h)
		return JS_UNDEFINED;
	if (w > b->w - x) w = b->w - x;
	if (h > b->h - y) h = b->h - y;
	if (w <= 0 || h <= 0)
		return JS_UNDEFINED;
	double span = r1 - r0;
	if (span <= 0)
		span = 1;
	uint8_t a0 = (c0 >> 24) & 0xff, a1 = (c1 >> 24) & 0xff;
	uint8_t r0c = (c0 >> 16) & 0xff, g0c = (c0 >> 8) & 0xff, b0c = c0 & 0xff;
	uint8_t r1c = (c1 >> 16) & 0xff, g1c = (c1 >> 8) & 0xff, b1c = c1 & 0xff;
	for (int j = 0; j < h; j++) {
		uint8_t *row = b->px + ((size_t)(y + j) * b->w + x) * 4;
		for (int i = 0; i < w; i++) {
			double dx = (x + i) + 0.5 - cx, dy = (y + j) + 0.5 - cy;
			double t = (sqrt(dx * dx + dy * dy) - r0) / span;
			if (t < 0) t = 0;
			if (t > 1) t = 1;
			if (power != 1.0) {
				double u = 1.0 - t;
				double wv = (power == 2.0) ? (u * u) : pow(u, power);
				t = 1.0 - wv;
			}
			uint8_t *d = row + i * 4;
			uint32_t sa = (uint32_t)(a0 + (a1 - a0) * t);
			if (!sa)
				continue;
			uint32_t sr = (uint32_t)(r0c + (r1c - r0c) * t);
			uint32_t sg = (uint32_t)(g0c + (g1c - g0c) * t);
			uint32_t sb = (uint32_t)(b0c + (b1c - b0c) * t);
			uint32_t da = d[3];
			if (da == 0) {
				d[0] = (uint8_t)sr; d[1] = (uint8_t)sg; d[2] = (uint8_t)sb; d[3] = (uint8_t)sa;
			} else {
				uint32_t out_a = sa + da * (255 - sa) / 255;
				d[0] = (uint8_t)((sr * sa + d[0] * da * (255 - sa) / 255) / out_a);
				d[1] = (uint8_t)((sg * sa + d[1] * da * (255 - sa) / 255) / out_a);
				d[2] = (uint8_t)((sb * sa + d[2] * da * (255 - sa) / 255) / out_a);
				d[3] = (uint8_t)out_a;
			}
		}
	}
	return JS_UNDEFINED;
}

static JSValue js_bmp_darken(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t bh = 0;
	JS_ToInt32(ctx, &bh, argv[0]);
	if (bh <= 0 || bh >= MAX_BMPS || !g_bmp[bh].used)
		return JS_UNDEFINED;
	uint8_t *p = g_bmp[bh].px;
	size_t n = (size_t)g_bmp[bh].w * g_bmp[bh].h;
	for (size_t i = 0; i < n; i++, p += 4) {
		if (p[3] > 0 || p[1] > 0 || p[2] > 0) {
			p[0] = (uint8_t)((p[0] + 1) >> 1);
			p[1] = (uint8_t)((p[1] + 1) >> 1);
			p[2] = (uint8_t)((p[2] + 1) >> 1);
		}
	}
	return JS_UNDEFINED;
}

static JSValue js_bmp_tex(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t bh = 0;
	JS_ToInt32(ctx, &bh, argv[0]);
	if (bh <= 0 || bh >= MAX_BMPS || !g_bmp[bh].used)
		return JS_NewInt32(ctx, 0);
	if (g_bmp[bh].tex)
		return JS_NewInt32(ctx, g_bmp[bh].tex);
	int id = rf3r_texture_create(g_bmp[bh].px, g_bmp[bh].w, g_bmp[bh].h, 0);
	if (id <= 0)
		return JS_NewInt32(ctx, 0);
	host_tex_register(id, g_bmp[bh].w, g_bmp[bh].h, NULL);
	g_bmp[bh].tex = id;
	return JS_NewInt32(ctx, id);
}

static JSValue js_bmp_free(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t bh = 0;
	JS_ToInt32(ctx, &bh, argv[0]);
	if (bh > 0 && bh < MAX_BMPS && g_bmp[bh].used) {
		free(g_bmp[bh].px);
		g_bmp[bh].px = NULL;
		free(g_bmp[bh].dirty_rows);
		g_bmp[bh].dirty_rows = NULL;
		g_bmp[bh].has_native_dirty = 0;
		g_bmp[bh].w = 0;
		g_bmp[bh].h = 0;
		g_bmp[bh].used = 0;
		if (g_bmp_stats.used > 0)
			g_bmp_stats.used--;
		g_bmp_stats.frees++;
		if (g_bmp[bh].tex) {
			int tid = g_bmp[bh].tex;
			g_bmp[bh].tex = 0;
			host_tex_unregister(tid);
			rf3r_texture_destroy(tid);
		}
	}
	return JS_UNDEFINED;
}

/* M75: Release CPU pixel storage and g_bmp slot for an already-uploaded static UI BitmapData
 * while keeping the GPU texture and host_tex metadata alive until process shutdown. */
static JSValue js_bmp_detach_tex(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	int32_t bh = 0;
	if (argc < 1 || JS_ToInt32(ctx, &bh, argv[0]) < 0)
		return JS_NewInt32(ctx, 0);
	if (bh <= 0 || bh >= MAX_BMPS || !g_bmp[bh].used)
		return JS_NewInt32(ctx, 0);
	int tid = g_bmp[bh].tex;
	if (tid <= 0 || !host_tex(tid))
		return JS_NewInt32(ctx, 0);
	free(g_bmp[bh].px);
	g_bmp[bh].px = NULL;
	free(g_bmp[bh].dirty_rows);
	g_bmp[bh].dirty_rows = NULL;
	g_bmp[bh].has_native_dirty = 0;
	g_bmp[bh].w = 0;
	g_bmp[bh].h = 0;
	g_bmp[bh].tex = 0;
	g_bmp[bh].used = 0;
	if (g_bmp_stats.used > 0)
		g_bmp_stats.used--;
	g_bmp_stats.detaches++;
	return JS_NewInt32(ctx, tid);
}

static JSValue js_bmp_stats(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val; (void)argc; (void)argv;
	JSValue o = JS_NewObject(ctx);
	if (JS_IsException(o)) return o;
	JS_SetPropertyStr(ctx, o, "used", JS_NewUint32(ctx, g_bmp_stats.used));
	JS_SetPropertyStr(ctx, o, "max", JS_NewUint32(ctx, MAX_BMPS - 1));
	JS_SetPropertyStr(ctx, o, "peak", JS_NewUint32(ctx, g_bmp_stats.peak));
	JS_SetPropertyStr(ctx, o, "creates", JS_NewUint32(ctx, g_bmp_stats.creates));
	JS_SetPropertyStr(ctx, o, "frees", JS_NewUint32(ctx, g_bmp_stats.frees));
	JS_SetPropertyStr(ctx, o, "detaches", JS_NewUint32(ctx, g_bmp_stats.detaches));
	JS_SetPropertyStr(ctx, o, "failures", JS_NewUint32(ctx, g_bmp_stats.failures));
	return o;
}

static uint32_t g_input_flags = 0;  /* held buttons, see rf3_btn_* */
static uint32_t g_input_pressed = 0;
static uint32_t g_input_released = 0;
static rf3_stick_state_t g_lstick_st = { 0 }, g_rstick_st = { 0 };
static uint32_t g_lstick_held = 0, g_lstick_pressed = 0, g_lstick_released = 0;
static uint32_t g_rstick_held = 0, g_rstick_pressed = 0, g_rstick_released = 0;
static int32_t g_lx_milli = 0, g_ly_milli = 0, g_rx_milli = 0, g_ry_milli = 0;
static int g_ptr_x = -1, g_ptr_y = -1;
static int g_ptr_down = 0, g_ptr_pressed = 0, g_ptr_released = 0;

/* Idle frames: a turn-based game changes nothing until the player acts. The shim sets this flag
 * at the end of every frame; when it stays set and no input arrived, the whole JS step (and the
 * present) is skipped, which is most of the frames in a real session. */
static int g_idle_flag = 0;

/* On-device diagnostics overlay. The Vita has no console, and the three questions that matter --
 * is it CPU (step/walk), GPU (gpuWait), or transport (present)? -- can only be answered on the
 * device. L+R+SELECT toggles it (SELECT alone triggers quick-rest); "overlay=1" in renderer44.cfg
 * enables it from boot. */
static int g_dbg_overlay = 0;

/* M51: wall-clock frame interval (begin to begin). The overlay's TOT only covers the
 * profiled window; on the device it read 45 ms while the real rate was 8-11 fps, so the
 * time OUTSIDE the window has to be visible too. */
static double g_last_begin_ms = 0.0, g_last_total_ms = 0.0;
static double g_iv_sum = 0.0, g_iv_max = 0.0, g_real_mean = 0.0;
static uint32_t g_iv_n = 0, g_ov_window = 0xffffffffu, g_log_window = 0;

/* M51/M54: on-device perf log, ux0:data/RogueFable3/perf.txt, rewritten from scratch each run.
 * M54: default OFF so normal gameplay has zero periodic SD-card write stutters (in M53,
 * flushing 27 KiB atomically on every 120-frame WIN line caused 40-75 ms realMax spikes
 * every ~2 s on real PS Vita hardware). Enable via "perf_log=1" in renderer44.cfg or
 * "--perf-log" on desktop; when enabled, flush on LONG/GC_HINT, every 15 s, or at exit. */
static int g_perf_log_file = 0;
#ifdef __vita__
static int g_boot_ui = 1;
#else
static int g_boot_ui = 0;
#endif
static int g_boot_last_h = 0;
static double g_boot_last_ms = 0.0;
static char g_boot_last_msg[64] = "";
static int g_boot_presents = 0;
static char g_perf_log[65536];
static size_t g_perf_len = 0;
static int g_perf_dirty = 0;
static double g_perf_last_flush = -1e9;
static void perf_log_flush(void)
{
	if (!g_perf_log_file || !g_perf_dirty || g_perf_len == 0) return;
	rf3_write_file("ux0:data/RogueFable3/perf.txt", g_perf_log, g_perf_len);
	g_perf_dirty = 0;
	g_perf_last_flush = rf3_now_ms();
}
static void perf_log(const char *fmt, ...)
{
	if (!g_perf_log_file) return;
	char line[320];
	va_list ap;
	va_start(ap, fmt);
	int n = vsnprintf(line, sizeof line, fmt, ap);
	va_end(ap);
	if (n <= 0) return;
	if ((size_t)n >= sizeof line) n = (int)sizeof line - 1;
	if (g_perf_len + (size_t)n + 1 >= sizeof g_perf_log) return; /* full: keep the first 64 KiB */
	memcpy(g_perf_log + g_perf_len, line, (size_t)n);
	g_perf_len += (size_t)n;
	g_perf_log[g_perf_len++] = '\n';
	g_perf_dirty = 1;
	double now = rf3_now_ms();
	if (line[0] == 'L' || line[0] == 'G' || g_perf_len >= 49152 || now - g_perf_last_flush > 15000.0) {
		perf_log_flush();
	}
}
/* M51: frame-time histogram over each 120-frame window. A mean hides the bimodal shape of a
 * turn-based game (cheap idle frames + expensive step frames) and any blocked time. */
static uint32_t g_hist[200];
static int hist_bucket(double ms)
{
	int b = (int)(ms / 10.0);
	if (b < 0) b = 0;
	if (b > 199) b = 199;
	return b;
}
static void hist_line(char *out, size_t cap)
{
	/* Compact: "H <10ms=%u <20=%u <40=%u <80=%u <160=%u >=160=%u step=%ums max=%ums" */
	uint32_t c[6] = { 0, 0, 0, 0, 0, 0 };
	for (int b = 0; b < 200; b++) {
		int k = b < 1 ? 0 : b < 2 ? 1 : b < 4 ? 2 : b < 8 ? 3 : b < 16 ? 4 : 5;
		c[k] += g_hist[b];
	}
	uint32_t n = c[0] + c[1] + c[2] + c[3] + c[4] + c[5];
	double mean = 0.0;
	for (int b = 0; b < 200; b++) mean += (double)g_hist[b] * ((double)b * 10.0 + 5.0);
	snprintf(out, cap, "H <10=%u <20=%u <40=%u <80=%u <160=%u >=160=%u", c[0], c[1], c[2], c[3], c[4], c[5]);
	if (n) snprintf(out + strlen(out), cap - strlen(out), " mean=%.0fms", mean / (double)n);
	memset(g_hist, 0, sizeof g_hist);
}

static void perf_state(JSContext *ctx, char *out, size_t cap)
{
	static const char code[] =
		"(typeof gs !== 'undefined' && gs) ? (gs.state + ' ' + (gs.zoneName || '-') + (gs.zoneLevel | 0)) : '-'";
	JSValue v = JS_Eval(ctx, code, sizeof code - 1, "pstate", JS_EVAL_TYPE_GLOBAL);
	const char *s = NULL;
	if (JS_IsException(v)) JS_FreeValue(ctx, JS_GetException(ctx));
	else s = JS_ToCString(ctx, v);
	snprintf(out, cap, "%s", s ? s : "-");
	if (s) JS_FreeCString(ctx, s);
	JS_FreeValue(ctx, v);
}
static void perf_phases(const double *ph, char *out, size_t cap)
{
	snprintf(out, cap, "in=%.0f state=%.0f step=%.0f begin=%.0f walk=%.0f flush=%.0f present=%.0f timers=%.0f retire=%.0f gpu=%.0f other=%.0f",
	         ph[RF3P_INPUT], ph[RF3P_STATE], ph[RF3P_STEP], ph[RF3P_BEGIN], ph[RF3P_WALK], ph[RF3P_FLUSH],
	         ph[RF3P_PRESENT], ph[RF3P_TIMERS], ph[RF3P_RETIRE], ph[RF3P_GPU_WAIT], ph[RF3P_OTHER]);
}

static int g_ov_handle[3] = { -1, -1, -1 };
static char g_ov_text[3][64];

/* 0,5,10,...,95 (99 clamps): a bounded number of distinct overlay strings. */
static int q5(double ms)
{
	int v = (int)(ms / 5.0 + 0.5) * 5;
	return v > 99 ? 99 : v;
}
static int g_frame_serial = 0; /* current frame index, for the overlay refresh cadence */
static int g_ov_serial = -1000;

static void overlay_prepare(void)
{
	if (!g_dbg_overlay) {
		if (g_ov_handle[0] >= 0) {
			for (int i = 0; i < 3; i++) { rf3_text_free(g_ov_handle[i]); g_ov_handle[i] = -1; }
			g_ov_serial = -1000;
			memset(g_ov_text, 0, sizeof g_ov_text);
		}
		return;
	}
	/* Values are rounded so the strings repeat: the text cache is a 127-slot LRU and a new
	 * string every frame would evict the game's own labels. Refreshed every 15 frames. */
	if (g_frame_serial - g_ov_serial >= 15) {
		const rf3p_frame_stats_t *fs = rf3p_frames();
		const rf3p_resource_stats_t *rs = rf3p_resources();
		char line[3][64];
		/* Quantised to 5 ms and clamped to 2 digits: the string set stays under ~70, so the
		 * 127-slot text cache never has to evict the game's own labels. */
		if (fs->samples > 0) {
			snprintf(line[0], sizeof line[0], "总计 %2d 图形等待 %2d 显示 %2d", q5(fs->mean_ms),
			         q5(fs->phase_mean[RF3P_GPU_WAIT]), q5(fs->phase_mean[RF3P_PRESENT]));
			snprintf(line[1], sizeof line[1], "逻辑 %2d 遍历 %2d 输入 %2d", q5(fs->phase_mean[RF3P_STEP]),
			         q5(fs->phase_mean[RF3P_WALK]), q5(fs->phase_mean[RF3P_INPUT]));
		} else {
			snprintf(line[0], sizeof line[0], "正在采样");
			snprintf(line[1], sizeof line[1], "总计 %2d", q5(fs->mean_ms));
		}
		(void)rs;
		/* M49/M51: line 3 shows REAL frame interval + in-window p95/max. */
		{
			int p95 = (int)(fs->p95_ms / 10.0 + 0.5) * 10, mx = (int)(fs->max_ms / 10.0 + 0.5) * 10;
			if (p95 > 990) p95 = 990;
			if (mx > 990) mx = 990;
			int real = (int)(g_real_mean / 5.0 + 0.5) * 5;
			if (real > 995) real = 995;
			snprintf(line[2], sizeof line[2], "帧间隔 %d  95分位 %d  最大 %d", real, p95, mx);
		}
		for (int i = 0; i < 3; i++) {
			if (g_ov_text[i][0] && !strcmp(g_ov_text[i], line[i]))
				continue; /* same text: the interned handle is still valid */
			int nh = rf3_text_alloc(line[i], 14);
			if (nh <= 0)
				continue; /* keep showing the previous value rather than nothing */
			if (g_ov_handle[i] >= 0)
				rf3_text_free(g_ov_handle[i]);
			g_ov_handle[i] = nh;
			snprintf(g_ov_text[i], sizeof g_ov_text[i], "%s", line[i]);
		}
		g_ov_serial = g_frame_serial;
	}
	for (int i = 0; i < 3; i++)
		if (g_ov_handle[i] >= 0)
			rf3_text_prepare_handle(g_ov_handle[i]);
}

static JSValue js_overlay(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)ctx; (void)this_val; (void)argc; (void)argv;
	if (!g_dbg_overlay) {
		overlay_prepare();
		return JS_UNDEFINED;
	}
	if (g_ov_handle[0] < 0)
		overlay_prepare();
	rf3r_rect(2.0f, 2.0f, 340.0f, 68.0f, 0xE0000000u);
	for (int i = 0; i < 3; i++)
		if (g_ov_handle[i] >= 0)
			rf3_text_draw_handle(g_ov_handle[i], 8.0f, 6.0f + 20.0f * (float)i, 0xFFFFFFFFu);
	return JS_UNDEFINED;
}

static JSValue js_set_idle(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t v = 0;
	(void)this_val;
	if (argc > 0)
		JS_ToInt32(ctx, &v, argv[0]);
	g_idle_flag = v;
	return JS_UNDEFINED;
}

static JSValue js_poll_input(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	(void)argc;
	(void)argv;
	uint32_t packed = ((uint32_t)(g_ptr_y & 0xffff) << 16) | (uint32_t)(g_ptr_x & 0xffff);
	return JS_NewFloat64(ctx, (double)packed);
}

static JSValue js_input_flags(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t which = 0;
	(void)this_val;
	if (argc > 0)
		JS_ToInt32(ctx, &which, argv[0]);
	switch (which) {
	case 0: return JS_NewInt32(ctx, (int32_t)g_input_flags);
	case 1: return JS_NewInt32(ctx, (int32_t)g_input_pressed);
	case 2: return JS_NewInt32(ctx, (int32_t)g_input_released);
	case 3: return JS_NewInt32(ctx, g_ptr_down);
	case 4: return JS_NewInt32(ctx, g_ptr_pressed);
	case 5: return JS_NewInt32(ctx, g_ptr_released);
	case 6: return JS_NewFloat64(ctx, (double)g_ptr_x);
	case 7: return JS_NewFloat64(ctx, (double)g_ptr_y);
	case 8: return JS_NewInt32(ctx, (int32_t)g_lstick_held);
	case 9: return JS_NewInt32(ctx, (int32_t)g_lstick_pressed);
	case 10: return JS_NewInt32(ctx, (int32_t)g_lstick_released);
	case 11: return JS_NewInt32(ctx, (int32_t)g_rstick_held);
	case 12: return JS_NewInt32(ctx, (int32_t)g_rstick_pressed);
	case 13: return JS_NewInt32(ctx, (int32_t)g_rstick_released);
	case 14: return JS_NewInt32(ctx, g_lx_milli);
	case 15: return JS_NewInt32(ctx, g_ly_milli);
	case 16: return JS_NewInt32(ctx, g_rx_milli);
	case 17: return JS_NewInt32(ctx, g_ry_milli);
	default: return JS_NewInt32(ctx, 0);
	}
}

/* ---------------------------------------------------------------------------------------
 * scripted input: "--script FILE" replays a few synthetic events, so the same navigation test
 * runs on the desktop build and inside the emulator (the emulator has no input injection).
 *   frame  btn   cross|circle|square|triangle|up|down|left|right|l|r|start|select   (1-frame press)
 *   frame  hold  <btn>       frame  release <btn>
 *   frame  down  x y         frame  up                     (touch at panel coordinates)
 *   frame  when <gs.state> down x y | btn <name>           (wait for a game state, then tap)
 */
enum { EV_BTN, EV_HOLD, EV_REL, EV_TDOWN, EV_TUP, EV_EVAL, EV_WDOWN, EV_WBTN, EV_TMOVE, EV_STICK, EV_RSTICK };
typedef struct { int frame, type, a, b, done, cnt; char *src; char *cond; } ev_t;
static ev_t *g_ev;
static int g_evn, g_evcap;
static uint32_t g_script_held;
static float g_script_lx, g_script_ly, g_script_rx, g_script_ry;
static int g_script_lstick_on, g_script_rstick_on;

static uint32_t btn_bit(const char *n)
{
	static const struct { const char *n; uint32_t b; } map[] = {
		{ "cross", RF3_BTN_CROSS }, { "circle", RF3_BTN_CIRCLE }, { "square", RF3_BTN_SQUARE },
		{ "triangle", RF3_BTN_TRIANGLE }, { "up", RF3_BTN_UP }, { "down", RF3_BTN_DOWN },
		{ "left", RF3_BTN_LEFT }, { "right", RF3_BTN_RIGHT }, { "l", RF3_BTN_L },
		{ "r", RF3_BTN_R }, { "start", RF3_BTN_START }, { "select", RF3_BTN_SELECT },
	};
	for (size_t i = 0; i < sizeof map / sizeof map[0]; i++)
		if (!strcmp(map[i].n, n))
			return map[i].b;
	return 0;
}

static void script_load(const char *path)
{
	FILE *f = fopen(path, "r");
	if (!f) {
		rf3_log("script: cannot open %s", path);
		return;
	}
	char line[4096];
	while (fgets(line, sizeof line, f)) {
		char kind[32], arg[64];
		int frame = -1, x = 0, y = 0;
		if (line[0] == '#' || line[0] == '\n')
			continue;
		int n = sscanf(line, "%d %31s", &frame, kind);
		if (n < 2 || frame < 0)
			continue;
		ev_t e = { frame, EV_BTN, 0, 0, 0, 0, NULL, NULL };
		if (!strcmp(kind, "when")) {
			/* "frame when <gs.state> down x y" / "frame when <gs.state> btn cross": wait for the
			 * game to reach a state instead of guessing frame numbers -- the emulator's frame rate
			 * is 5-20x slower than the desktop's, so fixed frames are useless there. */
			char state[64], act[32];
			if (sscanf(line, "%*d %*s %63s %31s", state, act) != 2)
				continue;
			e.cond = strdup(state);
			if (!strcmp(act, "down")) {
				if (sscanf(line, "%*d %*s %*s %*s %d %d", &x, &y) != 2) continue;
				e.type = EV_WDOWN; e.a = x; e.b = y;
			} else if (!strcmp(act, "btn")) {
				if (sscanf(line, "%*d %*s %*s %*s %63s", arg) != 1) continue;
				e.type = EV_WBTN; e.a = (int)btn_bit(arg);
				if (!e.a) continue;
			} else {
				continue;
			}
		} else
		if (!strcmp(kind, "eval")) {
			/* "frame eval <javascript>" -- lets one nav file drive the same scripted setup on
			 * the desktop build and inside the emulator (which has no argv and no input). */
			const char *code = strchr(line, ' ');
			if (!code) continue;
			code = strchr(code + 1, ' ');
			if (!code) continue;
			while (*code == ' ') code++;
			e.type = EV_EVAL;
			e.src = strdup(code);
			if (e.src) {
				size_t L = strlen(e.src);
				while (L && (e.src[L-1] == '\n' || e.src[L-1] == '\r')) e.src[--L] = 0;
			}
		} else
		if (!strcmp(kind, "down")) {
			if (sscanf(line, "%*d %*s %d %d", &x, &y) != 2)
				continue;
			e.type = EV_TDOWN; e.a = x; e.b = y;
		} else if (!strcmp(kind, "move")) {
			/* Hover: reposition the pointer without a press. The Vita panel has no mouse, but
			 * Vita3K maps the real mouse onto touch coordinates, so this is exactly how the
			 * hover/focus effects have to be exercised on the device. */
			if (sscanf(line, "%*d %*s %d %d", &x, &y) != 2)
				continue;
			e.type = EV_TMOVE; e.a = x; e.b = y;
		} else if (!strcmp(kind, "up")) {
			e.type = EV_TUP;
		} else if (!strcmp(kind, "stick") || !strcmp(kind, "rstick")) {
			if (sscanf(line, "%*d %*s %d %d", &x, &y) != 2)
				continue;
			e.type = !strcmp(kind, "stick") ? EV_STICK : EV_RSTICK;
			e.a = x; e.b = y;
		} else if (!strcmp(kind, "hold") || !strcmp(kind, "release") || !strcmp(kind, "btn")) {
			if (sscanf(line, "%*d %*s %63s", arg) != 1)
				continue;
			e.type = !strcmp(kind, "hold") ? EV_HOLD : !strcmp(kind, "release") ? EV_REL : EV_BTN;
			e.a = (int)btn_bit(arg);
			if (!e.a) {
				rf3_log("script: unknown button '%s'", arg);
				continue;
			}
		} else {
			continue;
		}
		if (g_evn == g_evcap) {
			g_evcap = g_evcap ? g_evcap * 2 : 64;
			g_ev = realloc(g_ev, (size_t)g_evcap * sizeof *g_ev);
		}
		g_ev[g_evn++] = e;
	}
	fclose(f);
	rf3_log("script: %d events from %s", g_evn, path);
}

static int g_release_touch;   /* release the touch injected by a "when" press next frame */
static int g_release_btn;     /* same for a "when" button press */
static char g_state_cache[64];

static void rf3_script_apply(rf3_input_t *in, int frame, JSContext *ctx)
{
	uint32_t prev = g_script_held;
	uint32_t now = g_script_held;
	int need_state = 0;

	for (int i = 0; i < g_evn; i++) {
		if (g_ev[i].type == EV_WDOWN || g_ev[i].type == EV_WBTN) {
			if (g_ev[i].done || g_ev[i].frame > frame)
				continue;
			need_state = 1;
		}
	}

	if (need_state && ctx) {
		/* One eval per frame while a "when" is pending: gs.state is a plain string compare and
		 * costs a few microseconds, which is nothing next to a frame. */
		JSValue v = JS_Eval(ctx, "gs.state", 8, "state", JS_EVAL_TYPE_GLOBAL);
		if (!JS_IsException(v)) {
			const char *st = JS_ToCString(ctx, v);
			if (st) {
				snprintf(g_state_cache, sizeof g_state_cache, "%s", st);
				JS_FreeCString(ctx, st);
			}
		}
		JS_FreeValue(ctx, v);
	}

	for (int i = 0; i < g_evn; i++) {
		if (g_ev[i].type == EV_WDOWN || g_ev[i].type == EV_WBTN) {
			if (g_ev[i].done || g_ev[i].frame > frame || !g_ev[i].cond)
				continue;
			if (strcmp(g_ev[i].cond, g_state_cache))
				continue;
			/* Let the new state settle for a couple of frames: the click that opened a menu is
			 * processed on frame N, and the menu's widgets only exist from N+1. */
			if (++g_ev[i].cnt < 3)
				continue;
			if (g_ev[i].type == EV_WDOWN) {
				in->touch_active = 1;
				in->touch_x = g_ev[i].a;
				in->touch_y = g_ev[i].b;
				g_release_touch = 1;
			} else {
				now |= (uint32_t)g_ev[i].a;
				g_release_btn = g_ev[i].a;
			}
			rf3_log("script: fired '%s' at frame %d", g_ev[i].cond, frame);
			g_ev[i].done = 1;
			break;
		}
		if (g_ev[i].frame != frame)
			continue;
		switch (g_ev[i].type) {
		case EV_BTN: now |= (uint32_t)g_ev[i].a; break;
		case EV_HOLD: now |= (uint32_t)g_ev[i].a; break;
		case EV_REL: now &= ~(uint32_t)g_ev[i].a; break;
		case EV_TDOWN:
			in->touch_active = 1;
			in->touch_x = g_ev[i].a;
			in->touch_y = g_ev[i].b;
			break;
		case EV_TUP: in->touch_active = 0; break;
		case EV_TMOVE: {
			float inv = g_view_total > 0 ? 1.0f / g_view_total : 1.0f;
			g_ptr_x = (int)(g_ev[i].a * inv);
			g_ptr_y = (int)((g_ev[i].b - 2.0f) * inv);
			break;
		}
		case EV_STICK:
			g_script_lx = (float)g_ev[i].a / 1000.0f;
			g_script_ly = (float)g_ev[i].b / 1000.0f;
			g_script_lstick_on = (g_ev[i].a != 0 || g_ev[i].b != 0);
			break;
		case EV_RSTICK:
			g_script_rx = (float)g_ev[i].a / 1000.0f;
			g_script_ry = (float)g_ev[i].b / 1000.0f;
			g_script_rstick_on = (g_ev[i].a != 0 || g_ev[i].b != 0);
			break;
		default: break;
		}
	}
	if (g_script_lstick_on) {
		in->lx = g_script_lx;
		in->ly = g_script_ly;
	}
	if (g_script_rstick_on) {
		in->rx = g_script_rx;
		in->ry = g_script_ry;
	}
	g_script_held = now;
	in->held |= now;
	in->pressed |= (now & ~prev);
	in->released |= (prev & ~now);
	/* a 1-frame "btn" press is released again on the next frame */
	for (int i = 0; i < g_evn; i++)
		if (g_ev[i].frame == frame && g_ev[i].type == EV_BTN) {
			g_script_held &= ~(uint32_t)g_ev[i].a;
			in->released |= (uint32_t)g_ev[i].a;
		}
	/* a "when" press is also a one-frame tap */
	g_release_touch = 0; /* the injected touch lasts exactly this frame */
	if (g_release_btn) {
		g_script_held &= ~(uint32_t)g_release_btn;
		in->released |= (uint32_t)g_release_btn;
		in->pressed &= ~(uint32_t)g_release_btn;
		g_release_btn = 0;
	}
}

static JSValue js_shot(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	const char *path = NULL;
	(void)this_val;
	if (argc > 0)
		path = JS_ToCString(ctx, argv[0]);
	if (path) {
		rf3_capture_ppm(path);
		JS_FreeCString(ctx, path);
	}
	return JS_UNDEFINED;
}

static JSValue js_quit(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)ctx; (void)this_val; (void)argc; (void)argv;
	rf3_log("app: quit requested from JS");
	g_plat.quit = 1;
	return JS_UNDEFINED;
}


/* Snapshot is explicit diagnostics, not a hot-path JSON serialization. Observing
 * font state must NOT call rf3_font_texture(), which materializes the lazy atlas. */
static JSValue js_perf_phase(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
 int32_t phase=0;(void)self;
 if(!g_perf_phase_active)return JS_UNDEFINED;
 if(argc>0)JS_ToInt32(ctx,&phase,argv[0]);
 rf3p_mark(phase);return JS_UNDEFINED;
}
static JSValue js_batch_mode(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self;
#ifdef RF3_RENDERER_HAS_BATCH
	if (argc > 0) {
		int value = JS_ToBool(ctx, argv[0]);
		if (value < 0) return JS_EXCEPTION;
		rf3r_set_batching(value);
	}
	return JS_NewBool(ctx, rf3r_batching());
#else
	(void)argc; (void)argv;
	return JS_FALSE;
#endif
}
static JSValue js_render_stats(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self; (void)argc; (void)argv;
	JSValue o = JS_NewObject(ctx);
#ifdef RF3_RENDERER_HAS_BATCH
	JS_SetPropertyStr(ctx, o, "available", JS_TRUE);
	JS_SetPropertyStr(ctx, o, "enabled", JS_NewBool(ctx, rf3r_batching()));
	#define RN(key, value) JS_SetPropertyStr(ctx, o, key, JS_NewInt32(ctx, (value)))
	RN("logicalPrimitives", rf3r_draw_calls()); RN("arrayCalls", rf3r_batch_calls());
	RN("batchedQuads", rf3r_batch_quads()); RN("fallbacks", rf3r_batch_fallbacks());
	RN("allocFailures", rf3r_batch_alloc_failures()); RN("poolRestarts", rf3r_batch_pool_restarts());
	RN("poolWaits", rf3r_batch_pool_waits());
	/* Normal completed frame only: rotation/rect/reference draws are not arrays. */
	RN("submittedDraws", rf3r_draw_calls() - rf3r_batch_quads() + rf3r_batch_calls());
	#undef RN
#else
	JS_SetPropertyStr(ctx, o, "available", JS_FALSE);
	JS_SetPropertyStr(ctx, o, "enabled", JS_FALSE);
#endif
	return o;
}
/* M44 numeric mirror: unlike the rejected JS observer prototype, this reads
 * ordinary fields live without adding accessors or rebuilding the JS scene. */
static JSValue js_floor_emit(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self;
	int32_t used = 0; double cx = 0, cy = 0;
	if (argc < 6) return JS_ThrowTypeError(ctx, "native floor requires six arguments");
	if (JS_ToInt32(ctx, &used, argv[1]) < 0) return JS_EXCEPTION;
	if (used < 0 || used > CMD_CAPACITY) return JS_ThrowRangeError(ctx, "invalid floor command count");
	if (!g_floor44) g_floor44 = rf3_floor_create(ctx);
	if (!g_floor44) return JS_HasException(ctx) ? JS_EXCEPTION : JS_NewInt32(ctx, -1);
	int fixed = JS_ToBool(ctx, argv[5]);
	if (fixed < 0) return JS_EXCEPTION;
	if (!fixed) {
		int guard = rf3_floor_camera_guard(g_floor44, ctx, argv[4]);
		if (guard == RF3_FLOOR_EXCEPTION) return JS_EXCEPTION;
		if (guard != 0) return JS_NewInt32(ctx, RF3_FLOOR_FALLBACK);
	}
	/* Do not introduce valueOf/coercion on an unknown camera before fallback. */
	if (!JS_IsNumber(argv[2]) || !JS_IsNumber(argv[3])) return JS_NewInt32(ctx, RF3_FLOOR_FALLBACK);
	if (JS_ToFloat64(ctx, &cx, argv[2]) < 0 || JS_ToFloat64(ctx, &cy, argv[3]) < 0) return JS_EXCEPTION;
	ptrdiff_t result = rf3_floor_emit(g_floor44, ctx, argv[0], g_cmds, CMD_CAPACITY,
	                                (size_t)used, cx, cy);
	if (result == RF3_FLOOR_EXCEPTION) return JS_EXCEPTION;
	return JS_NewInt32(ctx, (int32_t)result);
}
static JSValue js_floor_invalidate(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)ctx; (void)self; (void)argc; (void)argv;
	rf3_floor_invalidate(g_floor44); return JS_UNDEFINED;
}
static JSValue js_floor_stats(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self; (void)argc; (void)argv;
	const rf3_floor_stats_t *s = rf3_floor_stats(g_floor44);
	JSValue o = JS_NewObject(ctx);
	#define FS(key, field) JS_SetPropertyStr(ctx,o,key,JS_NewFloat64(ctx,s?(double)s->field:0))
	FS("calls",calls); FS("scans",scans); FS("reuses",reuses); FS("prepared",prepared);
	FS("cold",cold); FS("unknown",unknown); FS("exceptions",exceptions); FS("emitted",emitted);
	FS("slots",slots); FS("capacity",capacity); FS("payloadBytes",payload_bytes);
	FS("ownedBytes",owned_bytes); FS("atoms",atoms);
	#undef FS
	return o;
}
static int host_tex_dim_cb(void *ud, int tex_id, int *w, int *h)
{
	(void)ud;
	rf3_tex_t *t = host_tex(tex_id);
	if (!t) { *w = 0; *h = 0; return -1; }
	*w = t->w;
	*h = t->h;
	return 0;
}
static JSValue js_map_view71(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
 (void)self;
 if (argc < 3) return JS_ThrowTypeError(ctx,"map_view71 requires zoom and viewport dimensions");
 double z,w,h;
 if (JS_ToFloat64(ctx,&z,argv[0])<0 || JS_ToFloat64(ctx,&w,argv[1])<0 || JS_ToFloat64(ctx,&h,argv[2])<0) return JS_EXCEPTION;
 g_map_zoom71 = z; g_map_width71 = w; g_map_height71 = h;
 if (g_walk52) rf3_walk_set_map_view(g_walk52,z,w,h);
 return JS_UNDEFINED;
}
static JSValue js_walk_emit(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self;
	if (argc < 4) return JS_ThrowTypeError(ctx, "walk_emit requires four arguments");
	double cx = 0.0, cy = 0.0;
	int32_t used = 0;
	if (JS_ToFloat64(ctx, &cx, argv[1]) < 0 || JS_ToFloat64(ctx, &cy, argv[2]) < 0 ||
	    JS_ToInt32(ctx, &used, argv[3]) < 0)
		return JS_EXCEPTION;
	if (used < 0 || used > CMD_CAPACITY)
		return JS_ThrowRangeError(ctx, "invalid walk command count");
	if (!g_walk52) g_walk52 = rf3_walk_create(ctx);
	if (!g_walk52) return JS_NewInt32(ctx, RF3_WALK_FALLBACK);
	rf3_walk_set_map_view(g_walk52,g_map_zoom71,g_map_width71,g_map_height71);
	ptrdiff_t r = rf3_walk_emit(g_walk52, ctx, argv[0], cx, cy,
	                            g_cmds, CMD_CAPACITY, (size_t)used,
	                            host_tex_dim_cb, NULL);
	if (r == RF3_WALK_EXCEPTION) return JS_EXCEPTION;
	return JS_NewInt32(ctx, (int32_t)r);
}
static JSValue js_sort_group_key(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self;
	if (argc < 3) return JS_NewInt32(ctx, RF3_WALK_FALLBACK);
	const char *key = JS_ToCString(ctx, argv[1]);
	if (!key) return JS_EXCEPTION;
	int desc = JS_ToBool(ctx, argv[2]);
	if (desc < 0) { JS_FreeCString(ctx, key); return JS_EXCEPTION; }
	if (!g_walk52) g_walk52 = rf3_walk_create(ctx);
	if (!g_walk52) { JS_FreeCString(ctx, key); return JS_NewInt32(ctx, RF3_WALK_FALLBACK); }
	int r = rf3_sort_group_key(g_walk52, ctx, argv[0], key, desc);
	JS_FreeCString(ctx, key);
	if (r == RF3_WALK_EXCEPTION) return JS_EXCEPTION;
	return JS_NewInt32(ctx, r);
}
static JSValue js_walk_stats(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self; (void)argc; (void)argv;
	const rf3_walk_stats_t *s = rf3_walk_stats(g_walk52);
	JSValue o = JS_NewObject(ctx);
	#define WS(key, field) JS_SetPropertyStr(ctx,o,key,JS_NewFloat64(ctx,s?(double)s->field:0))
	WS("calls",calls); WS("nodesVisited",nodes_visited); WS("nodesSkippedHidden",nodes_skipped_hidden);
	WS("quadsEmitted",quads_emitted); WS("rotEmitted",rot_emitted); WS("textsEmitted",texts_emitted);
	WS("uvRecomputes",uv_recomputes); WS("bmpSyncs",bmp_syncs);
	WS("sortCalls",sort_calls); WS("sortAlreadySorted",sort_already_sorted);
	WS("sortMoved",sort_moved); WS("sortFallbacks",sort_fallbacks);
	WS("fastNodes",fast_nodes); WS("fastHidden",fast_hidden);
	WS("slowNodes",slow_nodes); WS("sortFastReads",sort_fast_reads);
	#undef WS
	return o;
}
static JSValue js_search_find_path(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self;
	if (!g_search55) g_search55 = rf3_search_create(ctx);
	if (!g_search55) return JS_UNDEFINED;
	return rf3_search_find_path(g_search55, ctx, argc, argv);
}
static JSValue js_search_find_unexplored(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self;
	if (!g_search55) g_search55 = rf3_search_create(ctx);
	if (!g_search55) return JS_UNDEFINED;
	return rf3_search_find_unexplored(g_search55, ctx, argc, argv);
}
static JSValue js_search_stats(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self; (void)argc; (void)argv;
	const rf3_search_stats_t *s = rf3_search_stats(g_search55);
	JSValue o = JS_NewObject(ctx);
	#define SS(key, field) JS_SetPropertyStr(ctx,o,key,JS_NewFloat64(ctx,s?(double)s->field:0))
	SS("pathCalls",path_calls); SS("pathFound",path_found);
	SS("unexpCalls",unexp_calls); SS("unexpFound",unexp_found);
	SS("cellsEvaluated",cells_evaluated);
	#undef SS
	return o;
}
/* M56: Native C world turn kernels (LoS, minimap RGBA, tilemap sprite updater). */
static JSValue js_world_los(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self;
	if (argc < 4) return JS_UNDEFINED;
	int32_t los_dist = 8, force_refresh = 0;
	JS_ToInt32(ctx, &los_dist, argv[1]);
	force_refresh = JS_ToBool(ctx, argv[2]);
	if (!g_world56) g_world56 = rf3_world_create(ctx);
	if (!g_world56) return JS_UNDEFINED;
	int32_t box[4] = { 9999, 9999, -1, -1 };
	JSValue r = rf3_world_los(g_world56, ctx, argv[0], los_dist, force_refresh, box);
	if (!JS_IsException(r) && !JS_IsUndefined(r) && JS_IsObject(argv[3])) {
		JS_SetPropertyUint32(ctx, argv[3], 0, JS_NewInt32(ctx, box[0]));
		JS_SetPropertyUint32(ctx, argv[3], 1, JS_NewInt32(ctx, box[1]));
		JS_SetPropertyUint32(ctx, argv[3], 2, JS_NewInt32(ctx, box[2]));
		JS_SetPropertyUint32(ctx, argv[3], 3, JS_NewInt32(ctx, box[3]));
	}
	return r;
}
static JSValue js_world_minimap(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self;
	if (argc < 8) return JS_NewInt32(ctx, RF3_WORLD_FALLBACK);
	int32_t bh = 0, max_x = 40, max_y = 40, tile_size = 7, hostile_faction = 1, full = 0;
	JS_ToInt32(ctx, &bh, argv[2]);
	JS_ToInt32(ctx, &max_x, argv[3]);
	JS_ToInt32(ctx, &max_y, argv[4]);
	JS_ToInt32(ctx, &tile_size, argv[5]);
	JS_ToInt32(ctx, &hostile_faction, argv[6]);
	full = JS_ToBool(ctx, argv[7]);
	if (bh <= 0 || bh >= MAX_BMPS || !g_bmp[bh].used || !g_bmp[bh].px)
		return JS_NewInt32(ctx, RF3_WORLD_FALLBACK);
	if (!g_bmp[bh].dirty_rows) {
		g_bmp[bh].dirty_rows = (uint8_t *)calloc((size_t)g_bmp[bh].h, 1);
		if (!g_bmp[bh].dirty_rows) return JS_NewInt32(ctx, RF3_WORLD_FALLBACK);
	}
	if (!g_world56) g_world56 = rf3_world_create(ctx);
	if (!g_world56) return JS_NewInt32(ctx, RF3_WORLD_FALLBACK);
	int chg = rf3_world_minimap(g_world56, ctx, argv[0], argv[1], max_x, max_y, tile_size,
	                            hostile_faction, g_bmp[bh].px, g_bmp[bh].w, g_bmp[bh].h,
	                            full, g_bmp[bh].dirty_rows);
	if (chg == RF3_WORLD_EXCEPTION) return JS_EXCEPTION;
	if (chg > 0) g_bmp[bh].has_native_dirty = 1;
	return JS_NewInt32(ctx, chg);
}
static JSValue js_world_utms(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self;
	if (argc < 18) return JS_NewInt32(ctx, RF3_WORLD_FALLBACK);
	int32_t mtx = 0, mty = 0, sw = 25, sh = 20, tpx = 40, tor = 1, sa = 0, cp = 0;
	int32_t dx = 0, dy = 0, hb = 0, bx0 = 0, by0 = 0, bx1 = 0, by1 = 0;
	JS_ToInt32(ctx, &mtx, argv[1]);
	JS_ToInt32(ctx, &mty, argv[2]);
	JS_ToInt32(ctx, &sw, argv[3]);
	JS_ToInt32(ctx, &sh, argv[4]);
	JS_ToInt32(ctx, &tpx, argv[5]);
	tor = JS_ToBool(ctx, argv[6]);
	sa = JS_ToBool(ctx, argv[7]);
	cp = JS_ToBool(ctx, argv[8]);
	JS_ToInt32(ctx, &dx, argv[9]);
	JS_ToInt32(ctx, &dy, argv[10]);
	hb = JS_ToBool(ctx, argv[11]);
	JS_ToInt32(ctx, &bx0, argv[12]);
	JS_ToInt32(ctx, &by0, argv[13]);
	JS_ToInt32(ctx, &bx1, argv[14]);
	JS_ToInt32(ctx, &by1, argv[15]);
	rf3_world_sheet_t sheets[4];
	memset(sheets, 0, sizeof(sheets));
	for (int s = 0; s < 4; s++) {
		int32_t vals[6] = { 0, 0, 0, 0, 0, 0 };
		for (int k = 0; k < 6; k++) {
			JSValue fv = JS_GetPropertyUint32(ctx, argv[16], (uint32_t)(s * 6 + k));
			if (JS_IsException(fv)) return JS_EXCEPTION;
			JS_ToInt32(ctx, &vals[k], fv);
			JS_FreeValue(ctx, fv);
		}
		sheets[s].tex = vals[0];
		sheets[s].fw = vals[1];
		sheets[s].fh = vals[2];
		sheets[s].cols = vals[3];
		sheets[s].ufw = vals[4];
		sheets[s].ufh = vals[5];
	}
	if (!g_world56) g_world56 = rf3_world_create(ctx);
	if (!g_world56) return JS_NewInt32(ctx, RF3_WORLD_FALLBACK);
	JSValue rep = JS_NULL, ksw = JS_NULL;
	int flags = rf3_world_utms(g_world56, ctx, argv[0], mtx, mty, sw, sh, tpx,
	                           tor, sa, cp, dx, dy, hb, bx0, by0, bx1, by1, sheets,
	                           &rep, &ksw);
	if (flags == RF3_WORLD_EXCEPTION) return JS_EXCEPTION;
	if (flags >= 0 && JS_IsObject(argv[17])) {
		JS_SetPropertyStr(ctx, argv[17], "reparents", rep);
		JS_SetPropertyStr(ctx, argv[17], "keySwitches", ksw);
	} else {
		JS_FreeValue(ctx, rep);
		JS_FreeValue(ctx, ksw);
	}
	return JS_NewInt32(ctx, flags);
}
static JSValue js_world_stats(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self; (void)argc; (void)argv;
	const rf3_world_stats_t *s = rf3_world_stats(g_world56);
	JSValue o = JS_NewObject(ctx);
	#define WS(key, field) JS_SetPropertyStr(ctx,o,key,JS_NewFloat64(ctx,s?(double)s->field:0))
	WS("losCalls",los_calls); WS("losFallbacks",los_fallbacks); WS("losTilesLoaded",los_tiles_loaded);
	WS("losVisWrites",los_vis_writes); WS("losNewExplored",los_new_explored);
	WS("mmCalls",mm_calls); WS("mmFallbacks",mm_fallbacks); WS("mmCellsChanged",mm_cells_changed);
	WS("utmsCalls",utms_calls); WS("utmsFallbacks",utms_fallbacks); WS("utmsTilesVisited",utms_tiles_visited);
	WS("utmsReparents",utms_reparents); WS("utmsKeySwitches",utms_key_switches);
	#undef WS
	return o;
}
static JSValue js_gc_hint(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	(void)self; (void)argc; (void)argv;
#ifdef __vita__
	sceKernelPowerTick(SCE_KERNEL_POWER_TICK_DISABLE_AUTO_SUSPEND);
	JSRuntime *rt = JS_GetRuntime(ctx);
	double t0 = rf3_now_ms();
	JS_RunGC(rt);
	/* M87: With Vita malloc_usable_size enabled in QuickJS, keep the GC threshold at least
	 * max(64 MiB, live + live/2) (capped at 96 MiB under the 128 MiB newlib heap) so a
	 * large live working set never causes every subsequent allocation to trigger full GC. */
	JSMemoryUsage mu;
	JS_ComputeMemoryUsage(rt, &mu);
	size_t live = (mu.malloc_size > 0) ? (size_t)mu.malloc_size : 0u;
	size_t thresh = live + live / 2u;
	if (thresh < RF3_VITA_GC_THRESH) thresh = RF3_VITA_GC_THRESH;
	if (thresh > (96u * 1024u * 1024u)) thresh = 96u * 1024u * 1024u;
	JS_SetGCThreshold(rt, thresh);
	perf_log("GC_HINT ms=%.1f liveKiB=%lu threshKiB=%lu",
	         rf3_now_ms() - t0, (unsigned long)(live / 1024u), (unsigned long)(thresh / 1024u));
#else
	(void)ctx;
#endif
	return JS_UNDEFINED;
}
static JSValue js_mem85(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
	/* M85 diagnostics: log live QuickJS heap usage so leak regressions are visible
	   on both desktop and Vita (desktop HEAP49 only runs under #ifndef __vita__). */
	(void)self;
	int do_gc = 0;
	if (argc > 0) { int32_t v = 0; JS_ToInt32(ctx, &v, argv[0]); do_gc = v != 0; }
	JSRuntime *rt = JS_GetRuntime(ctx);
	double g0 = rf3_now_ms();
	if (do_gc) JS_RunGC(rt);
	double gms = rf3_now_ms() - g0;
	JSMemoryUsage mu;
	JS_ComputeMemoryUsage(rt, &mu);
	rf3_log("MEM85 mallocKiB=%lld objs=%lld strs=%lld arrays=%lld shapes=%lld gcMs=%.1f",
	        (long long)(mu.malloc_size / 1024), (long long)mu.obj_count,
	        (long long)mu.str_count, (long long)mu.array_count,
	        (long long)mu.shape_count, gms);
	return JS_UNDEFINED;
}
static JSValue js_perf_snapshot(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
 (void)self;(void)argc;(void)argv;
 const rf3p_frame_stats_t *f=rf3p_frames();const rf3p_resource_stats_t *r=rf3p_resources();
 JSValue o=JS_NewObject(ctx),ph=JS_NewObject(ctx),rs=JS_NewObject(ctx);
 static const char *names[]={"other","input","state","step","begin","walk","flush","present","timers","retire","gpuWait"};
 _Static_assert(sizeof(names)/sizeof(names[0])==RF3P_PHASES,"profile phase labels must match enum");
 for(int i=0;i<RF3P_PHASES;i++)JS_SetPropertyStr(ctx,ph,names[i],JS_NewFloat64(ctx,f->phase_ms[i]));
 #define NUM(obj,key,val) JS_SetPropertyStr(ctx,obj,key,JS_NewFloat64(ctx,(double)(val)))
 NUM(o,"frame",f->frame);NUM(o,"totalMs",f->total_ms);NUM(o,"windowFrames",f->samples);
 JS_SetPropertyStr(ctx,o,"windowReady",JS_NewBool(ctx,f->samples==RF3P_WINDOW));
 if(f->samples==RF3P_WINDOW) {
  NUM(o,"windowMeanMs",f->mean_ms);NUM(o,"windowP95Ms",f->p95_ms);NUM(o,"windowMaxMs",f->max_ms);
 } else {
  JS_SetPropertyStr(ctx,o,"windowMeanMs",JS_NULL);
  JS_SetPropertyStr(ctx,o,"windowP95Ms",JS_NULL);
  JS_SetPropertyStr(ctx,o,"windowMaxMs",JS_NULL);
 }
 NUM(o,"windowFailedFrames",f->failed_frames);
 NUM(rs,"serial",r->serial);NUM(rs,"submitted",r->submitted);NUM(rs,"completed",r->completed);
 JS_SetPropertyStr(ctx,rs,"completionObserved",JS_NewBool(ctx,r->completion_known));
 JS_SetPropertyStr(ctx,rs,"renderOpen",JS_NewBool(ctx,r->render_open));
 NUM(rs,"liveSlots",r->live);NUM(rs,"peakSlots",r->peak_live);
 NUM(rs,"logicalBytes",r->logical_bytes);NUM(rs,"mappedPayloadBytes",r->mapped_bytes);
 NUM(rs,"peakLogicalBytes",r->peak_logical_bytes);NUM(rs,"peakMappedPayloadBytes",r->peak_mapped_bytes);
 NUM(rs,"creates",r->creates);NUM(rs,"updates",r->updates);NUM(rs,"destroys",r->destroys);
 NUM(rs,"uploadBytes",r->upload_bytes);NUM(rs,"failures",r->failures);NUM(rs,"invalidIds",r->invalid_ids);
 NUM(rs,"retireUnconfirmed",r->retire_unconfirmed);NUM(rs,"updateUnconfirmed",r->update_unconfirmed);
 NUM(rs,"sameFrameRetire",r->same_frame_retire);NUM(rs,"syncWaits",r->sync_waits);NUM(rs,"syncWaitMs",r->sync_wait_ms);
 JS_SetPropertyStr(ctx,rs,"syncMode",JS_NewBool(ctx,r->sync_mode));
 #undef NUM
 JS_SetPropertyStr(ctx,o,"phaseMs",ph);JS_SetPropertyStr(ctx,o,"resources",rs);
 JS_SetPropertyStr(ctx,o,"renderer44",js_render_stats(ctx,JS_UNDEFINED,0,NULL));
 JS_SetPropertyStr(ctx,o,"retained44",js_floor_stats(ctx,JS_UNDEFINED,0,NULL));
 return o;
}

/* M58: pre-create cached text & overlay textures strictly BEFORE rf3r_begin_frame()
 * so sceKernelAllocMemBlock / sceGxmMapMemory never run inside an open GXM scene. */
static JSValue js_prepare_frame(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t n = 0;
	(void)this_val;
	if (argc > 0)
		JS_ToInt32(ctx, &n, argv[0]);
	if (n < 0) n = 0;
	if (n > CMD_CAPACITY) n = CMD_CAPACITY;
	for (int i = 0; i < n; i++) {
		const int32_t *c = &g_cmds[(size_t)i * CMD_STRIDE];
		if (c[0] == 2)
			rf3_text_prepare_handle(c[1]);
	}
	overlay_prepare();
	return JS_UNDEFINED;
}

/* M59: progressive original-aligned boot loading screen (src/loader.js: #030006 + HUGE_WHITE_FONT).
 * Runs strictly outside any open GXM scene and pre-creates the text texture before begin_frame. */
static void boot_ui_finish(void)
{
	if (g_boot_last_h > 0) {
		rf3_text_free(g_boot_last_h);
		g_boot_last_h = 0;
	}
	g_boot_last_msg[0] = '\0';
}

static void boot_ui_present(const char *msg, int force)
{
	if (!g_boot_ui || !msg || !msg[0]) return;
	if (rf3p_resources()->render_open) return;
	if (strcmp(msg, g_boot_last_msg) == 0) return;
	double now = rf3_now_ms();
	if (!force && g_boot_last_ms > 0.0 && (now - g_boot_last_ms) < 45.0)
		return;
	int h = rf3_text_alloc_stroke(msg, 24, 4);
	if (h <= 0) return;
	rf3_text_prepare_handle(h);
	float tw = rf3_text_width(h);
	float th = rf3_text_height(h);
	float x = floorf(640.0f - tw * 0.5f + 0.5f);
	float y = floorf(360.0f - th * 0.5f + 0.5f);
	rf3r_begin_frame(0xFF030006u);
	rf3_text_draw_handle(h, x, y, 0xFFFFFFFFu);
	rf3r_end_frame();
	rf3_platform_swap(&g_plat);
	if (g_boot_last_h > 0 && g_boot_last_h != h)
		rf3_text_free(g_boot_last_h);
	g_boot_last_h = h;
	rf3_font_begin_frame();
	snprintf(g_boot_last_msg, sizeof g_boot_last_msg, "%s", msg);
	g_boot_last_ms = rf3_now_ms();
	g_boot_presents++;
#ifdef __vita__
	sceKernelPowerTick(SCE_KERNEL_POWER_TICK_DISABLE_AUTO_SUSPEND);
#endif
}

static JSValue js_boot_present(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	if (argc < 1 || JS_IsNull(argv[0]) || JS_IsUndefined(argv[0])) {
		boot_ui_finish();
		return JS_NewInt32(ctx, g_boot_presents);
	}
	const char *s = JS_ToCString(ctx, argv[0]);
	if (!s) return JS_EXCEPTION;
	int force = (argc >= 2) ? (JS_ToBool(ctx, argv[1]) > 0) : 0;
	if (s[0]) boot_ui_present(s, force);
	else boot_ui_finish();
	JS_FreeCString(ctx, s);
	return JS_NewInt32(ctx, g_boot_presents);
}

static JSValue js_begin(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t color = 0xff000000;
	if (argc > 0)
		JS_ToInt32(ctx, &color, argv[0]);
	(void)this_val;
	rf3r_begin_frame((uint32_t)color);
	return JS_UNDEFINED;
}

/* M44: expands CPU-owned retained floor records into the SAME original command
 * stream. Synchronous only: no JS buffer pointer, texture pointer or GPU work is
 * retained, and a cold-visible UV record rejects before touching the destination. */
static JSValue js_copy_retained(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t n = 0, used = 0;
	size_t bytes = 0;
	double cx = 0, cy = 0;
	(void)this_val;
	if (argc < 5) return JS_ThrowTypeError(ctx, "retained expansion requires five arguments");
	if (JS_ToInt32(ctx, &n, argv[1]) < 0 ||
	    JS_ToInt32(ctx, &used, argv[2]) < 0 || JS_ToFloat64(ctx, &cx, argv[3]) < 0 ||
	    JS_ToFloat64(ctx, &cy, argv[4]) < 0) return JS_EXCEPTION;
	uint8_t *data = JS_GetArrayBuffer(ctx, &bytes, argv[0]);
	if (!data && JS_HasException(ctx)) return JS_EXCEPTION;
	if (n < 0 || n > CMD_CAPACITY || used < 0 || used > CMD_CAPACITY ||
	    (size_t)n > bytes / (RF3_RETAINED_STRIDE * sizeof(double)))
		return JS_ThrowRangeError(ctx, "invalid retained command bounds");
	_Static_assert(CMD_STRIDE == RF3_RETAINED_COMMAND_STRIDE, "retained command stride");
	ptrdiff_t result = rf3_retained_emit(g_cmds, CMD_CAPACITY, (size_t)used,
	                                    (const double *)data, (size_t)n, cx, cy);
	return JS_NewInt32(ctx, (int32_t)result);
}

static JSValue js_flush(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	int32_t n = 0;
	JS_ToInt32(ctx, &n, argv[0]);
	(void)this_val;
	if (n > CMD_CAPACITY)
		n = CMD_CAPACITY;
	int cur_add = 0;
	for (int i = 0; i < n; i++) {
		const int32_t *c = &g_cmds[(size_t)i * CMD_STRIDE];
		int raw_kind = c[0];
		int want_add = (raw_kind & 0x100) != 0;
		int kind = raw_kind & 0xff;
		if (want_add != cur_add && (kind == 0 || kind == 3)) {
			rf3r_set_blend_add(want_add);
			cur_add = want_add;
		} else if (cur_add && kind != 0 && kind != 3) {
			rf3r_set_blend_add(0);
			cur_add = 0;
		}
		if (kind == 0) {
			rf3r_quad(c[1], c[2] / 16.0f, c[3] / 16.0f, c[4] / 16.0f, c[5] / 16.0f,
			          c[6] / 4096.0f, c[7] / 4096.0f, c[8] / 4096.0f, c[9] / 4096.0f, (uint32_t)c[10]);
		} else if (kind == 1) {
			rf3r_rect(c[2] / 16.0f, c[3] / 16.0f, c[4] / 16.0f, c[5] / 16.0f, (uint32_t)c[10]);
		} else if (kind == 2) {
			rf3_text_draw_handle(c[1], c[2] / 16.0f, c[3] / 16.0f, (uint32_t)c[10]);
		} else if (kind == 4) {
			rf3r_set_clip(c[1],c[2]/16.0f,c[3]/16.0f,c[4]/16.0f,c[5]/16.0f);
		} else if (kind == 3) {
			rf3r_quad_rot(c[1], c[2] / 16.0f, c[3] / 16.0f, c[4] / 16.0f, c[5] / 16.0f,
			              c[6] / 4096.0f, c[7] / 4096.0f, c[8] / 4096.0f, c[9] / 4096.0f,
			              (uint32_t)c[10], c[11] / 4096.0f, c[12] / 4096.0f);
		}
	}
	if (cur_add) rf3r_set_blend_add(0);
	/* Keep debug/overlay and the following frame outside the map clip. */
	rf3r_set_clip(0,0,0,0,0);
	return JS_UNDEFINED;
}

/* time inside rf3r_end_frame: flush + swap (+ vsync wait) */
static double g_end_ms = 0.0;
/* precompiled body of the per-frame JS call (JS_Eval would re-parse it every frame) */
static JSValue g_frame_fn;
static int g_frame_fn_ready = 0;

static JSValue js_end(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)ctx;
	(void)this_val;
	(void)argc;
	(void)argv;
	double t0 = rf3_now_ms();
	rf3r_end_frame();
	g_end_ms += rf3_now_ms() - t0;
	return JS_UNDEFINED;
}

static JSValue js_dt(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	(void)argc;
	(void)argv;
	double now = rf3_now_ms();
	double dt = now - g_last_ms;
	g_last_ms = now;
	return JS_NewFloat64(ctx, dt);
}

static JSValue js_now(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	(void)argc;
	(void)argv;
	return JS_NewFloat64(ctx, rf3_now_ms());
}

static JSValue js_log_fn(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
	(void)this_val;
	const char *s = argc > 0 ? JS_ToCString(ctx, argv[0]) : NULL;
	if (s) {
		js_log("%s", s);
		JS_FreeCString(ctx, s);
	}
	return JS_UNDEFINED;
}

// ---------------------------------------------------------------------------------------

static void report_exception(JSContext *ctx, const char *where)
{
	JSValue e = JS_GetException(ctx);
	const char *s = JS_ToCString(ctx, e);
	JSValue st = JS_GetPropertyStr(ctx, e, "stack");
	const char *ss = JS_IsUndefined(st) ? NULL : JS_ToCString(ctx, st);
	js_log("JS EXCEPTION in %s: %s", where, s ? s : "?");
	if (ss)
		js_log("%s", ss);
	if (s)
		JS_FreeCString(ctx, s);
	if (ss)
		JS_FreeCString(ctx, ss);
	JS_FreeValue(ctx, st);
	JS_FreeValue(ctx, e);
}


// --- QuickJS bytecode cache ------------------------------------------------------------
// Compiling the game's 1.5 MB of JS costs 1.2 s in the emulator and several seconds on a real
// Vita, every boot. QuickJS bytecode is machine specific, so the cache has to be produced by the
// device itself on first run and reused afterwards.
#define BC_MAGIC 0x42434652u /* "RFCB" */
#define BC_VERSION 1u
#define BC_MAX_ENTRIES 256

typedef struct {
	uint32_t magic, version, count, hash;
} bc_hdr_t;

static uint32_t bc_hash_step(uint32_t h, const void *data, size_t len)
{
	const uint8_t *p = (const uint8_t *)data;
	for (size_t i = 0; i < len; i++) {
		h ^= p[i];
		h *= 16777619u;
	}
	return h;
}

static void write_whole_file(const char *path, const void *data, size_t len)
{
	if (rf3_write_file(path, data, len) != 0) {
		js_log("bytecode cache: cannot write %s", path);
		return;
	}
	js_log("bytecode cache: wrote %lu bytes to %s", (unsigned long)len, path);
}

// Loads up to `max_objs` cached objects into `objs`; returns 0 on full exact read or -1.
// M87: enforces `max_objs` before writing `objs[]` and uses subtraction bounds (`n > len - off`)
// to prevent 32-bit unsigned wrap-around on corrupted bytecode lengths.
static int bc_read_all_n(JSContext *ctx, const uint8_t *buf, size_t len, uint32_t hash,
                         JSValue *objs, uint32_t max_objs, uint32_t *count)
{
	*count = 0;
	if (!buf || !objs || max_objs == 0 || len < sizeof(bc_hdr_t))
		return -1;
	const bc_hdr_t *h = (const bc_hdr_t *)buf;
	if (h->magic != BC_MAGIC || h->version != BC_VERSION || h->hash != hash)
		return -1;
	if (h->count == 0 || h->count > BC_MAX_ENTRIES || h->count > max_objs)
		return -1;
	size_t off = sizeof(bc_hdr_t);
	uint32_t loaded = 0;
	for (uint32_t i = 0; i < h->count; i++) {
		if (len - off < 4u)
			goto fail;
		uint32_t n = 0;
		memcpy(&n, buf + off, 4);
		off += 4;
		if ((size_t)n > len - off)
			goto fail;
		JSValue fn = JS_ReadObject(ctx, buf + off, n, JS_READ_OBJ_BYTECODE);
		if (JS_IsException(fn)) {
			report_exception(ctx, "bytecode read");
			JS_FreeValue(ctx, fn);
			goto fail;
		}
		objs[loaded++] = fn;
		off += n;
	}
	if (off != len)
		goto fail;
	*count = h->count;
	return 0;
fail:
	for (uint32_t j = 0; j < loaded; j++)
		JS_FreeValue(ctx, objs[j]);
	*count = 0;
	return -1;
}

static int bc_read_all(JSContext *ctx, const uint8_t *buf, size_t len, uint32_t hash, JSValue *objs, uint32_t *count)
{
	return bc_read_all_n(ctx, buf, len, hash, objs, BC_MAX_ENTRIES, count);
}

static int eval_script(JSContext *ctx, const char *src, size_t len, const char *name)
{
	JSValue v = JS_Eval(ctx, src, len, name, JS_EVAL_TYPE_GLOBAL);
	if (JS_IsException(v)) {
		report_exception(ctx, name);
		JS_FreeValue(ctx, v);
		return -1;
	}
	JS_FreeValue(ctx, v);
	return 0;
}

int main(int argc, char **argv)
{
	rf3p_reset();
	int profile_sync=0, profile_trace=0;
	/* Batch stays opt-in until target pixel/total-wait gates have passed. */
	/* Ordered batching passed the native stream/pool guards and exact 00/10/01/11
	 * target pixels. Both optimizations retain explicit independent opt-outs. */
	int retained44=1, batching44=1, bmp_rect_upload=1, explore_fast=1, vblank44=1;
	int native_walk52=1, native_sort52=1, fast_minimap52=1, fast_path52=1, toroidal_utms52=1;
	int fast_gen54=1, fast_los54=1, dirty_utms54=1, step_slim54=1;
	int native_node55=1, native_search55=1, hover_cache55=1;
	int native_los56=1, native_minimap56=1, native_utms56=1, turn_slim56=1;
	int npc_search57=1;
	const char *shot = NULL;
	const char *extra_eval = NULL;
	int eval_at = -1;
	struct { int frame; const char *code; } evals[16];
	int nevals = 0;
#ifdef __vita__
	int run_frames = 0; /* 0 = run until START or the safety timeout, so the emulator can shoot */
#else
	int run_frames = 300;
#endif
#ifdef __vita__
	const char *assets = "app0:assets";
#else
	const char *assets = "assets";
#endif
	for (int i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "--frames") && i + 1 < argc)
			run_frames = atoi(argv[++i]);
		else if (!strcmp(argv[i], "--shot") && i + 1 < argc)
			shot = argv[++i];
		else if (!strcmp(argv[i], "--assets") && i + 1 < argc)
			assets = argv[++i];
		else if (!strcmp(argv[i], "--src") && i + 1 < argc)
			snprintf(g_root, sizeof g_root, "%s", argv[++i]);
		else if (!strcmp(argv[i], "--bccache") && i + 1 < argc)
			snprintf(g_bc_cache, sizeof g_bc_cache, "%s", argv[++i]);
		else if (!strcmp(argv[i], "--no-bccache"))
			snprintf(g_bc_cache, sizeof g_bc_cache, "%s", "");
		else if (!strcmp(argv[i], "--scale") && i + 1 < argc)
			g_view_scale = (float)atof(argv[++i]);
		else if (!strcmp(argv[i], "--no-retained")) retained44=0;
		else if (!strcmp(argv[i], "--no-native-walk")) native_walk52=0;
		else if (!strcmp(argv[i], "--native-walk")) native_walk52=1;
		else if (!strcmp(argv[i], "--no-native-sort")) native_sort52=0;
		else if (!strcmp(argv[i], "--native-sort")) native_sort52=1;
		else if (!strcmp(argv[i], "--no-fast-minimap")) fast_minimap52=0;
		else if (!strcmp(argv[i], "--no-fast-path")) fast_path52=0;
		else if (!strcmp(argv[i], "--no-toroidal-utms")) toroidal_utms52=0;
		else if (!strcmp(argv[i], "--no-fast-gen")) fast_gen54=0;
		else if (!strcmp(argv[i], "--fast-gen")) fast_gen54=1;
		else if (!strcmp(argv[i], "--no-fast-los")) fast_los54=0;
		else if (!strcmp(argv[i], "--fast-los")) fast_los54=1;
		else if (!strcmp(argv[i], "--no-dirty-utms")) dirty_utms54=0;
		else if (!strcmp(argv[i], "--dirty-utms")) dirty_utms54=1;
		else if (!strcmp(argv[i], "--no-step-slim")) step_slim54=0;
		else if (!strcmp(argv[i], "--step-slim")) step_slim54=1;
		else if (!strcmp(argv[i], "--no-native-node")) native_node55=0;
		else if (!strcmp(argv[i], "--native-node")) native_node55=1;
		else if (!strcmp(argv[i], "--no-native-search")) native_search55=0;
		else if (!strcmp(argv[i], "--native-search")) native_search55=1;
		else if (!strcmp(argv[i], "--no-hover-cache")) hover_cache55=0;
		else if (!strcmp(argv[i], "--hover-cache")) hover_cache55=1;
		else if (!strcmp(argv[i], "--no-native-los")) native_los56=0;
		else if (!strcmp(argv[i], "--native-los")) native_los56=1;
		else if (!strcmp(argv[i], "--no-native-minimap")) native_minimap56=0;
		else if (!strcmp(argv[i], "--native-minimap")) native_minimap56=1;
		else if (!strcmp(argv[i], "--no-native-utms")) native_utms56=0;
		else if (!strcmp(argv[i], "--native-utms")) native_utms56=1;
		else if (!strcmp(argv[i], "--no-turn-slim")) turn_slim56=0;
		else if (!strcmp(argv[i], "--turn-slim")) turn_slim56=1;
		else if (!strcmp(argv[i], "--no-npc-search")) npc_search57=0;
		else if (!strcmp(argv[i], "--npc-search")) npc_search57=1;
		else if (!strcmp(argv[i], "--perf-log")) g_perf_log_file=1;
		else if (!strcmp(argv[i], "--no-perf-log")) g_perf_log_file=0;
		else if (!strcmp(argv[i], "--boot-ui")) g_boot_ui=1;
		else if (!strcmp(argv[i], "--no-boot-ui")) g_boot_ui=0;
		else if (!strcmp(argv[i], "--no-explore-fast")) explore_fast=0;
		else if (!strcmp(argv[i], "--explore-fast")) explore_fast=1;
		else if (!strcmp(argv[i], "--no-bmp-rect")) bmp_rect_upload=0;
		else if (!strcmp(argv[i], "--bmp-rect")) bmp_rect_upload=1;
		else if (!strcmp(argv[i], "--retained")) retained44=1;
		else if (!strcmp(argv[i], "--batching")) batching44=1;
		else if (!strcmp(argv[i], "--no-batching")) batching44=0;
		else if (!strcmp(argv[i], "--no-vblank")) vblank44=0;
		else if (!strcmp(argv[i], "--overlay")) g_dbg_overlay=1;
		else if (!strcmp(argv[i], "--profile-gpu-sync")) profile_sync=1;
		else if (!strcmp(argv[i], "--profile-resource-trace")) profile_trace=1;
		else if (!strcmp(argv[i], "--text-scale") && i + 1 < argc)
			g_text_scale = (float)atof(argv[++i]);
		else if (!strcmp(argv[i], "--eval") && i + 1 < argc)
			extra_eval = argv[++i];
		else if (!strcmp(argv[i], "--script") && i + 1 < argc)
			script_load(argv[++i]);
		else if (!strcmp(argv[i], "--eval-at") && i + 2 < argc) {
			int fr = atoi(argv[++i]);
			if (nevals < 16) {
				evals[nevals].frame = fr;
				evals[nevals].code = argv[++i];
				nevals++;
			} else {
				++i;
			}
		}
	}

#ifdef __vita__
	/* No argv on the Vita: an optional script on the memory card drives the same replay path the
	   desktop build uses, which is how menu navigation gets exercised inside the emulator. */
	{
		void *nav = rf3_read_file("ux0:data/RogueFable3/nav.txt", NULL);
		if (nav) {
			free(nav);
			script_load("ux0:data/RogueFable3/nav.txt");
		}
	}
#endif

#ifdef __vita__
 /* Optional local diagnostics. Read only; no default wait or configuration write.
  * Exact lines: gpu_sync=1 and/or resource_trace=1. Delete file after diagnosis. */
 {
  size_t n=0;char *raw=rf3_read_file("ux0:data/RogueFable3/profile43.cfg",&n);
  if(raw && n<=2048) {
   char cfg[2049];memcpy(cfg,raw,n);cfg[n]=0;
   for(char *line=strtok(cfg,"\r\n");line;line=strtok(NULL,"\r\n")) {
    if(!strcmp(line,"gpu_sync=1"))profile_sync=1;
    if(!strcmp(line,"resource_trace=1"))profile_trace=1;
   }
  }
  free(raw);
 }
 /* M44 reference toggles are local/read-only; never included in the VPK. */
 {
  size_t n=0;char *raw=rf3_read_file("ux0:data/RogueFable3/renderer44.cfg",&n);
  if(raw && n<=2048) {
   char cfg[2049];memcpy(cfg,raw,n);cfg[n]=0;
   for(char *line=strtok(cfg,"\r\n");line;line=strtok(NULL,"\r\n")) {
    if(!strcmp(line,"retained=0"))retained44=0;
    if(!strcmp(line,"native_walk=0"))native_walk52=0;
    if(!strcmp(line,"native_walk=1"))native_walk52=1;
    if(!strcmp(line,"native_sort=0"))native_sort52=0;
    if(!strcmp(line,"native_sort=1"))native_sort52=1;
    if(!strcmp(line,"fast_minimap=0"))fast_minimap52=0;
    if(!strcmp(line,"fast_minimap=1"))fast_minimap52=1;
    if(!strcmp(line,"fast_path=0"))fast_path52=0;
    if(!strcmp(line,"fast_path=1"))fast_path52=1;
    if(!strcmp(line,"toroidal_utms=0"))toroidal_utms52=0;
    if(!strcmp(line,"toroidal_utms=1"))toroidal_utms52=1;
    if(!strcmp(line,"fast_gen=0"))fast_gen54=0;
    if(!strcmp(line,"fast_gen=1"))fast_gen54=1;
    if(!strcmp(line,"fast_los=0"))fast_los54=0;
    if(!strcmp(line,"fast_los=1"))fast_los54=1;
    if(!strcmp(line,"dirty_utms=0"))dirty_utms54=0;
    if(!strcmp(line,"dirty_utms=1"))dirty_utms54=1;
    if(!strcmp(line,"step_slim=0"))step_slim54=0;
    if(!strcmp(line,"step_slim=1"))step_slim54=1;
    if(!strcmp(line,"native_node=0"))native_node55=0;
    if(!strcmp(line,"native_node=1"))native_node55=1;
    if(!strcmp(line,"native_search=0"))native_search55=0;
    if(!strcmp(line,"native_search=1"))native_search55=1;
    if(!strcmp(line,"hover_cache=0"))hover_cache55=0;
    if(!strcmp(line,"hover_cache=1"))hover_cache55=1;
    if(!strcmp(line,"native_los=0"))native_los56=0;
    if(!strcmp(line,"native_los=1"))native_los56=1;
    if(!strcmp(line,"native_minimap=0"))native_minimap56=0;
    if(!strcmp(line,"native_minimap=1"))native_minimap56=1;
    if(!strcmp(line,"native_utms=0"))native_utms56=0;
    if(!strcmp(line,"native_utms=1"))native_utms56=1;
    if(!strcmp(line,"turn_slim=0"))turn_slim56=0;
    if(!strcmp(line,"turn_slim=1"))turn_slim56=1;
    if(!strcmp(line,"npc_search=0"))npc_search57=0;
    if(!strcmp(line,"npc_search=1"))npc_search57=1;
    if(!strcmp(line,"perf_log=1"))g_perf_log_file=1;
    if(!strcmp(line,"perf_log=0"))g_perf_log_file=0;
    if(!strcmp(line,"boot_ui=1"))g_boot_ui=1;
    if(!strcmp(line,"boot_ui=0"))g_boot_ui=0;
    if(!strcmp(line,"explore_fast=0"))explore_fast=0;
    if(!strcmp(line,"explore_fast=1"))explore_fast=1;
    if(!strcmp(line,"bmp_rect=0"))bmp_rect_upload=0;
    if(!strcmp(line,"bmp_rect=1"))bmp_rect_upload=1;
    if(!strcmp(line,"retained=1"))retained44=1;
    if(!strcmp(line,"batching=0"))batching44=0;
    if(!strcmp(line,"batching=1"))batching44=1;
    /* Device diagnostic: vblank=0 removes the presentation lock so a slow GPU and a vsync
     * stall can be told apart in one run. Never shipped in the VPK. */
    if(!strcmp(line,"vblank=0"))vblank44=0;
    if(!strcmp(line,"vblank=1"))vblank44=1;
    if(!strcmp(line,"overlay=1"))g_dbg_overlay=1;
   }
  }
  free(raw);
 }
#endif
 rf3p_sync_mode(profile_sync);rf3p_resource_trace(profile_trace);
 rf3_log("PROFILE43: exclusive CPU elapsed phases; completion UNKNOWN without observation; sync=%d trace=%d",profile_sync,profile_trace);
 if (rf3_platform_init(&g_plat, "Rogue Fable III", 960, 544) < 0) {
		rf3_log("platform init failed");
		return 1;
	}
	if (rf3_audio_init() == 0)
		rf3_log("audio: port open (44100 Hz stereo)");
	else
		rf3_log("audio: disabled");

	// The game renders in its own 1280x720 coordinate space; 0.75 of that is 960x540, which
	// fits the Vita's 960x544 panel with a 2 px letterbox band top and bottom.
	g_view_total = 0.75f * (g_view_scale > 0 ? g_view_scale : 1.0f);
	rf3r_set_view(g_view_total, 0.0f, 2.0f);
	rf3_font_set_scale(g_view_total);
	rf3_font_set_text_scale(g_text_scale);

	char fpath[512];
	snprintf(fpath, sizeof fpath, "%s/font_atlas.bin", assets);
	if (rf3_font_init(fpath) < 0)
		return 1;
	rf3r_ortho(960, 544);
#ifdef RF3_RENDERER_HAS_BATCH
	rf3r_set_vblank(vblank44);
	rf3r_set_batching(batching44);
	rf3_log("RENDER44: retained=%d batching=%d bmpRect=%d walk52=%d sort52=%d mini52=%d path52=%d tor52=%d gen54=%d los54=%d dutms54=%d slim54=%d node55=%d search55=%d hover55=%d los56=%d mm56=%d utms56=%d turn56=%d npc57=%d perfLog=%d bootUI=%d",
	        retained44, rf3r_batching(), bmp_rect_upload, native_walk52, native_sort52,
	        fast_minimap52, fast_path52, toroidal_utms52, fast_gen54, fast_los54, dirty_utms54, step_slim54,
	        native_node55, native_search55, hover_cache55,
	        native_los56, native_minimap56, native_utms56, turn_slim56, npc_search57, g_perf_log_file, g_boot_ui);
#else
	(void)batching44;
	(void)vblank44;
	rf3_log("RENDER44: retained=%d batching unavailable on this backend bootUI=%d",retained44,g_boot_ui);
#endif
	boot_ui_present("加载中 ...", 1);

	JSRuntime *rt = JS_NewRuntime();
#ifdef __vita__
	JS_SetGCThreshold(rt, RF3_VITA_GC_THRESH);
#endif
	JSContext *ctx = JS_NewContext(rt);
	g_ctx = ctx;

	JSValue global = JS_GetGlobalObject(ctx);
	JS_SetPropertyStr(ctx, global, "__rf3DisableRetained44", JS_NewBool(ctx, !retained44));
	JS_SetPropertyStr(ctx, global, "__rf3DisableExploreFast", JS_NewBool(ctx, !explore_fast));
	JS_SetPropertyStr(ctx, global, "__rf3DisableBmpRectUpload", JS_NewBool(ctx, !bmp_rect_upload));
	JS_SetPropertyStr(ctx, global, "__rf3DisableNativeWalk", JS_NewBool(ctx, !native_walk52));
	JS_SetPropertyStr(ctx, global, "__rf3DisableNativeSort", JS_NewBool(ctx, !native_sort52));
	JS_SetPropertyStr(ctx, global, "__rf3DisableFastMinimap", JS_NewBool(ctx, !fast_minimap52));
	JS_SetPropertyStr(ctx, global, "__rf3DisableFastPath", JS_NewBool(ctx, !fast_path52));
	JS_SetPropertyStr(ctx, global, "__rf3DisableToroidalUTMS", JS_NewBool(ctx, !toroidal_utms52));
	JS_SetPropertyStr(ctx, global, "__rf3DisableFastGen", JS_NewBool(ctx, !fast_gen54));
	JS_SetPropertyStr(ctx, global, "__rf3DisableFastLoS", JS_NewBool(ctx, !fast_los54));
	JS_SetPropertyStr(ctx, global, "__rf3DisableDirtyUTMS", JS_NewBool(ctx, !dirty_utms54));
	JS_SetPropertyStr(ctx, global, "__rf3DisableStepSlim", JS_NewBool(ctx, !step_slim54));
	JS_SetPropertyStr(ctx, global, "__rf3DisableNativeNode", JS_NewBool(ctx, !native_node55));
	JS_SetPropertyStr(ctx, global, "__rf3DisableNativeSearch", JS_NewBool(ctx, !native_search55));
	JS_SetPropertyStr(ctx, global, "__rf3DisableInputHoverCache", JS_NewBool(ctx, !hover_cache55));
	JS_SetPropertyStr(ctx, global, "__rf3DisableNativeLoS", JS_NewBool(ctx, !native_los56));
	JS_SetPropertyStr(ctx, global, "__rf3DisableNativeMinimap", JS_NewBool(ctx, !native_minimap56));
	JS_SetPropertyStr(ctx, global, "__rf3DisableNativeUTMS", JS_NewBool(ctx, !native_utms56));
	JS_SetPropertyStr(ctx, global, "__rf3DisableTurnSlim", JS_NewBool(ctx, !turn_slim56));
	JS_SetPropertyStr(ctx, global, "__rf3DisableNpcSearch", JS_NewBool(ctx, !npc_search57));
	JS_SetPropertyStr(ctx, global, "__rf3BootUI", JS_NewBool(ctx, g_boot_ui));
#define FN(name, fn, nargs) JS_SetPropertyStr(ctx, global, name, JS_NewCFunction(ctx, fn, name, nargs))
	FN("__log", js_log_fn, 1);
	FN("__now", js_now, 0);
	FN("__perf_phase", js_perf_phase, 1);
	FN("__perf_snapshot", js_perf_snapshot, 0);
	FN("__batch_mode", js_batch_mode, 1);
	FN("__render_stats", js_render_stats, 0);
	FN("__floor_emit", js_floor_emit, 6);
	FN("__floor_stats", js_floor_stats, 0);
	FN("__floor_invalidate", js_floor_invalidate, 0);
	FN("__walk_emit", js_walk_emit, 4);
	FN("__map_view71", js_map_view71, 3);
	FN("__sort_group_key", js_sort_group_key, 3);
	FN("__walk_stats", js_walk_stats, 0);
	FN("__search_find_path", js_search_find_path, 17);
	FN("__search_find_unexplored", js_search_find_unexplored, 17);
	FN("__search_stats", js_search_stats, 0);
	FN("__world_los", js_world_los, 4);
	FN("__world_minimap", js_world_minimap, 8);
	FN("__world_utms", js_world_utms, 18);
	FN("__world_stats", js_world_stats, 0);
	FN("__gc_hint", js_gc_hint, 0);
	FN("__mem", js_mem85, 1);
	FN("__dt", js_dt, 0);
	FN("__tex_load", js_tex_load, 2);
	FN("__tex_prescale", js_tex_prescale, 3);
	FN("__tex_file_w", js_tex_file_w, 1);
	FN("__tex_file_h", js_tex_file_h, 1);
	FN("__view_scale", js_view_scale, 0);
	FN("__tex_w", js_tex_w, 1);
	FN("__tex_h", js_tex_h, 1);
	FN("__read_text", js_read_text, 1);
	FN("__text_make", js_text_make, 4);
	FN("__text_bounds", js_text_bounds, 4);
	FN("__text_w", js_text_w, 1);
	FN("__text_h", js_text_h, 1);
	FN("__text_free", js_text_free, 1);
	FN("__storage_keys", js_storage_keys, 0);
	FN("__storage_get", js_storage_get, 1);
	FN("__storage_set", js_storage_set, 2);
	FN("__sound_reg", js_sound_reg, 2);
	FN("__sound_play", js_sound, 3);
	FN("__sound_stop", js_sound_stop, 1);
	FN("__music_play", js_music_play, 2);
	FN("__music_stop", js_music_stop, 0);
	FN("__music_set_volume", js_music_set_volume, 1);
	FN("__audio_stats", js_audio_stats, 0);
	FN("__bmp_new", js_bmp_new, 2);
	FN("__bmp_draw", js_bmp_draw, 2);
	FN("__bmp_fill", js_bmp_fill, 6);
	FN("__bmp_gradient", js_bmp_gradient, 11);
	FN("__bmp_pixel", js_bmp_pixel, 3);
	FN("__bmp_upload", js_bmp_upload, 2);
	FN("__bmp_darken", js_bmp_darken, 1);
	FN("__bmp_tex", js_bmp_tex, 1);
	FN("__bmp_free", js_bmp_free, 1);
	FN("__bmp_detach_tex", js_bmp_detach_tex, 1);
	FN("__bmp_stats", js_bmp_stats, 0);
	FN("set_idle", js_set_idle, 1);
	FN("__poll_input", js_poll_input, 0);
	FN("__overlay", js_overlay, 0);
	FN("__input_flags", js_input_flags, 1);
	FN("__shot", js_shot, 1);
	FN("__quit", js_quit, 0);
	FN("__prepare_frame", js_prepare_frame, 1);
	FN("__boot_present", js_boot_present, 2);
	FN("__begin", js_begin, 1);
	FN("__copy_retained", js_copy_retained, 5);
	FN("__flush", js_flush, 1);
	FN("__end", js_end, 0);
	JS_FreeValue(ctx, global);

	// The shim keeps its whole command buffer in one native int32 array: one allocation,
	// written by JS, read by C, no per-object crossings.
	size_t bytes = (size_t)CMD_CAPACITY * CMD_STRIDE * sizeof(int32_t);
	g_cmds = calloc(1, bytes);
	if (!g_cmds) {
		rf3_log("fatal: cannot allocate command buffer (%lu bytes)", (unsigned long)bytes);
		return 1;
	}
	JSValue buf = JS_NewArrayBuffer(ctx, (uint8_t *)g_cmds, bytes, bytes, NULL, NULL, true);
	JSValue inbuf = JS_NewArrayBuffer(ctx, (uint8_t *)g_input_buf, sizeof(g_input_buf), sizeof(g_input_buf), NULL, NULL, true);
	JSValue global2 = JS_GetGlobalObject(ctx);
	JS_SetPropertyStr(ctx, global2, "__cmds_buf", buf);
	JS_SetPropertyStr(ctx, global2, "__input_buf", inbuf);
	JS_FreeValue(ctx, global2);
	// Patch: expose the native functions through a __rf3 object that the shim expects,
	// and turn the command buffer into an Int32Array.
	const char *bind =
	    "var __rf3 = {"
	    " log: __log, now: __now, dt: __dt, cmds: new Int32Array(__cmds_buf), input_buf: new Int32Array(__input_buf),"
	    " perf_phase: __perf_phase, perf_snapshot: __perf_snapshot,"
	    " batch_mode: __batch_mode, render_stats: __render_stats,"
	    " tex_load: __tex_load, tex_prescale: __tex_prescale, tex_file_w: __tex_file_w,"
	    " tex_file_h: __tex_file_h, view_scale: __view_scale, tex_w: __tex_w, tex_h: __tex_h, read_text: __read_text,"
	    " text_make: __text_make, text_w: __text_w, text_h: __text_h, text_free: __text_free, text_bounds: __text_bounds,"
	    " storage_keys: __storage_keys, storage_get: __storage_get, storage_set: __storage_set,"
	    " sound_reg: __sound_reg, sound_play: __sound_play, sound_stop: __sound_stop,"
	    " music_play: __music_play, music_stop: __music_stop, music_set_volume: __music_set_volume,"
	    " audio_stats: __audio_stats,"
	    " bmp_new: __bmp_new, bmp_draw: __bmp_draw, bmp_darken: __bmp_darken,"
	    " bmp_fill: __bmp_fill, bmp_gradient: __bmp_gradient, bmp_pixel: __bmp_pixel, bmp_upload: __bmp_upload,"
	    " bmp_tex: __bmp_tex, bmp_free: __bmp_free, bmp_detach_tex: __bmp_detach_tex, bmp_stats: __bmp_stats,"
	    " poll_input: __poll_input, input_flags: __input_flags, overlay: __overlay, prepare_frame: __prepare_frame, boot_present: __boot_present,"
	    " floor_version: 2, floor_emit: __floor_emit, floor_stats: __floor_stats, floor_invalidate: __floor_invalidate,"
	    " map_view71: __map_view71, walk_version: 1, walk_emit: __walk_emit, sort_group_key: __sort_group_key, walk_stats: __walk_stats, gc_hint: __gc_hint, mem: __mem,"
	    " search_version: 1, search_find_path: __search_find_path, search_find_unexplored: __search_find_unexplored, search_stats: __search_stats,"
	    " world_version: 1, world_los: __world_los, world_minimap: __world_minimap, world_utms: __world_utms, world_stats: __world_stats,"
	    " begin: __begin, flush: __flush, end: __end, shot: __shot, quit: __quit, set_idle: set_idle };";
	if (eval_script(ctx, bind, strlen(bind), "bind.js") < 0)
		return 1;
	{
		JSValue g3 = JS_GetGlobalObject(ctx);
		JSValue rf3o = JS_GetPropertyStr(ctx, g3, "__rf3");
		if (rf3_node_init(ctx, rf3o) < 0) {
			JS_FreeValue(ctx, rf3o);
			JS_FreeValue(ctx, g3);
			return 1;
		}
		JS_FreeValue(ctx, rf3o);
		JS_FreeValue(ctx, g3);
	}

	if (load_shim_js() < 0)
		return 1;
	if (eval_script(ctx, prelude_js, prelude_js_len, "prelude.js") < 0)
		return 1;
	if (eval_script(ctx, zh83_catalog_js, zh83_catalog_js_len, "zh83_catalog.js") < 0 ||
	    eval_script(ctx, zh83_messages_js, zh83_messages_js_len, "zh83_messages.js") < 0)
		return 1;
	if (eval_script(ctx, phaser_js, phaser_js_len, "phaser.js") < 0)
		return 1;

	// The game scripts are loaded in index.html order; the first one (translator.js) is a
	// data file, the rest reference `gs` and friends only at call time.
	double t0 = rf3_now_ms();
	uint32_t hash = 2166136261u;
	hash = bc_hash_step(hash, prelude_js, prelude_js_len);
	hash = bc_hash_step(hash, zh83_catalog_js, zh83_catalog_js_len);
	hash = bc_hash_step(hash, zh83_messages_js, zh83_messages_js_len);
	hash = bc_hash_step(hash, phaser_js, phaser_js_len);
	for (size_t i = 0; i < RF3_SCRIPT_COUNT; i++)
		hash = bc_hash_step(hash, rf3_scripts[i].src, rf3_scripts[i].len);

	// prelude.js and phaser.js are compiled together with the game scripts, but they were
	// already evaluated above (they define the shim), so only the game part is cached.
	size_t n_entries = RF3_SCRIPT_COUNT;
	int used_cache = 0;
	uint8_t *bcfile = NULL;
	size_t bcfile_len = 0;
	if (g_bc_cache[0] && (bcfile = (uint8_t *)rf3_read_file(g_bc_cache, &bcfile_len)) != NULL) {
		JSValue *objs = calloc(n_entries, sizeof(JSValue));
		uint32_t count = 0;
		if (objs && bc_read_all_n(ctx, bcfile, bcfile_len, hash, objs, (uint32_t)n_entries, &count) == 0) {
			if (count == n_entries) {
				boot_ui_present("加载中: 4%", 0);
				int ok = 1;
				for (size_t i = 0; i < count; i++) {
					JSValue r = JS_EvalFunction(ctx, objs[i]);
					if (JS_IsException(r)) {
						report_exception(ctx, "bytecode eval");
						JS_FreeValue(ctx, r);
						for (size_t j = i + 1; j < count; j++)
							JS_FreeValue(ctx, objs[j]);
						rf3_delete_file(g_bc_cache);
						ok = 0;
						break;
					}
					JS_FreeValue(ctx, r);
					if (i == count / 2) boot_ui_present("加载中: 7%", 0);
				}
				used_cache = ok;
			} else {
				for (uint32_t j = 0; j < count; j++)
					JS_FreeValue(ctx, objs[j]);
			}
		}
		free(objs);
	}
	free(bcfile);

	if (used_cache) {
		js_log("M2: %lu scripts from bytecode in %.1f ms", (unsigned long)n_entries,
		       rf3_now_ms() - t0);
	} else {
		uint8_t *acc = NULL;
		size_t acc_len = 0, acc_cap = 0;
		bc_hdr_t hdr = { BC_MAGIC, BC_VERSION, (uint32_t)n_entries, hash };
		acc_cap = sizeof(hdr) + 1024;
		acc = malloc(acc_cap);
		int acc_ok = (acc != NULL);
		if (acc_ok) {
			memcpy(acc, &hdr, sizeof(hdr));
			acc_len = sizeof(hdr);
		}
		for (size_t i = 0; i < RF3_SCRIPT_COUNT; i++) {
			JSValue fn = JS_Eval(ctx, rf3_scripts[i].src, rf3_scripts[i].len, rf3_scripts[i].name,
			                     JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
			if (JS_IsException(fn)) {
				report_exception(ctx, rf3_scripts[i].name);
				rf3_log("stopped at script %s", rf3_scripts[i].name);
				free(acc);
				return 1;
			}
			JSValue r = JS_EvalFunction(ctx, JS_DupValue(ctx, fn));
			if (JS_IsException(r)) {
				report_exception(ctx, rf3_scripts[i].name);
				rf3_log("stopped at script %s", rf3_scripts[i].name);
				JS_FreeValue(ctx, fn);
				free(acc);
				return 1;
			}
			JS_FreeValue(ctx, r);
			size_t blen = 0;
			uint8_t *b = acc_ok ? JS_WriteObject(ctx, &blen, fn, JS_WRITE_OBJ_BYTECODE) : NULL;
			JS_FreeValue(ctx, fn);
			if (acc_ok && (!b || blen == 0)) {
				if (JS_HasException(ctx)) JS_FreeValue(ctx, JS_GetException(ctx));
				acc_ok = 0;
			}
			if (acc_ok && b) {
				if (acc_len + blen + 4 > acc_cap) {
					size_t ncap = (acc_len + blen + 4) * 2;
					uint8_t *nb = realloc(acc, ncap);
					if (nb) {
						acc = nb;
						acc_cap = ncap;
					} else {
						acc_ok = 0;
					}
				}
				if (acc_ok && acc_len + blen + 4 <= acc_cap) {
					uint32_t l32 = (uint32_t)blen;
					memcpy(acc + acc_len, &l32, 4);
					memcpy(acc + acc_len + 4, b, blen);
					acc_len += 4 + blen;
				}
			}
			if (b)
				js_free(ctx, b);
			if ((i & 7) == 7 || i + 1 == RF3_SCRIPT_COUNT) {
				char bmsg[32];
				int bpct = 1 + (int)(((i + 1) * 9) / RF3_SCRIPT_COUNT);
				snprintf(bmsg, sizeof bmsg, "加载中: %d%%", bpct);
				boot_ui_present(bmsg, 0);
			}
		}
		js_log("M2: %lu scripts in %.1f ms", (unsigned long)RF3_SCRIPT_COUNT, rf3_now_ms() - t0);
		if (acc_ok && acc && g_bc_cache[0])
			write_whole_file(g_bc_cache, acc, acc_len);
		free(acc);
	}
	boot_ui_present("加载中: 10%", 1);

	// Fire the page's load handler: that is what creates Phaser.Game and starts the loader.
	if (eval_script(ctx, "__fireLoad();", 12, "onload") < 0)
		return 1;
	if (extra_eval && eval_at < 0 && eval_script(ctx, extra_eval, strlen(extra_eval), "eval") < 0)
		return 1;

	double start = rf3_now_ms();
	double g_js_ms = 0.0;
	int frames = 0;
	(void)0;
	int g_skipped = 0;
	int did_eval = 0;
	int prof_env = (getenv("RF3_PROFILE") != NULL);
	g_perf_phase_active = (g_perf_log_file || g_dbg_overlay || g_evn > 0 || nevals > 0 || prof_env);
	for (int f = 0; f < run_frames || run_frames == 0; f++) {
		did_eval = 0;
		rf3_input_t in;
		rf3_platform_poll(&g_plat, &in);
		if (g_plat.quit)
			break;
		g_frame_serial = frames;
		rf3_script_apply(&in, frames, ctx);
		/* "frame eval <js>" lines from the same nav script (used on the Vita, where the app
		   receives no argv and the emulator cannot inject input). */
		for (int i = 0; i < g_evn; i++) {
			if (g_ev[i].frame != frames || g_ev[i].type != EV_EVAL || !g_ev[i].src)
				continue;
			if (eval_script(ctx, g_ev[i].src, strlen(g_ev[i].src), "nav-eval") < 0)
				rf3_log("nav eval at %d failed", frames);
			did_eval = 1;
		}
		for (int e = 0; e < nevals; e++) {
			if (evals[e].frame != frames)
				continue;
			if (eval_script(ctx, evals[e].code, strlen(evals[e].code), "eval-at") < 0)
				rf3_log("eval-at %d failed", frames);
			did_eval = 1;
		}
		if (g_plat.quit)
			break;
		/* Publish the snapshot for the shim. Touch becomes a pointer in the game's own
		   1280x720 space (the view transform scales it onto the panel). */
		int was_down = g_ptr_down;
		g_input_flags = in.held;
		g_input_pressed = in.pressed;
		g_input_released = in.released;
		{
			uint32_t prev_ls = g_lstick_held;
			uint32_t prev_rs = g_rstick_held;
			uint32_t cur_ls = rf3_stick_4way(&g_lstick_st, in.lx, in.ly);
			uint32_t cur_rs = rf3_stick_4way(&g_rstick_st, in.rx, in.ry);
			g_lstick_held = cur_ls;
			g_lstick_pressed = cur_ls & ~prev_ls;
			g_lstick_released = prev_ls & ~cur_ls;
			g_rstick_held = cur_rs;
			g_rstick_pressed = cur_rs & ~prev_rs;
			g_rstick_released = prev_rs & ~cur_rs;
			g_lx_milli = isfinite(in.lx) ? (int32_t)lrintf(in.lx * 1000.0f) : 0;
			g_ly_milli = isfinite(in.ly) ? (int32_t)lrintf(in.ly * 1000.0f) : 0;
			g_rx_milli = isfinite(in.rx) ? (int32_t)lrintf(in.rx * 1000.0f) : 0;
			g_ry_milli = isfinite(in.ry) ? (int32_t)lrintf(in.ry * 1000.0f) : 0;
		}
		if ((in.pressed & RF3_BTN_SELECT) &&
		    (in.held & (RF3_BTN_L | RF3_BTN_R)) == (RF3_BTN_L | RF3_BTN_R)) {
			g_dbg_overlay = !g_dbg_overlay;
			g_perf_phase_active = (g_perf_log_file || g_dbg_overlay || g_evn > 0 || nevals > 0 || prof_env);
			rf3_log("overlay %s", g_dbg_overlay ? "on" : "off");
			/* Consume SELECT on the developer chord so it does not also trigger quick-rest. */
			g_input_flags &= ~RF3_BTN_SELECT;
			g_input_pressed &= ~RF3_BTN_SELECT;
		}
		if (in.touch_active) {
			float inv = g_view_total > 0 ? 1.0f / g_view_total : 1.0f;
			g_ptr_x = (int)(in.touch_x * inv);
			g_ptr_y = (int)((in.touch_y - 2.0f) * inv);
			g_ptr_down = 1;
		} else {
			g_ptr_down = 0;
		}
		g_ptr_pressed = g_ptr_down && !was_down;
		g_ptr_released = !g_ptr_down && was_down;
		g_input_buf[0]  = (int32_t)g_input_flags;
		g_input_buf[1]  = (int32_t)g_input_pressed;
		g_input_buf[2]  = (int32_t)g_input_released;
		g_input_buf[3]  = g_ptr_down;
		g_input_buf[4]  = g_ptr_pressed;
		g_input_buf[5]  = g_ptr_released;
		g_input_buf[6]  = g_ptr_x;
		g_input_buf[7]  = g_ptr_y;
		g_input_buf[8]  = (int32_t)g_lstick_held;
		g_input_buf[9]  = (int32_t)g_lstick_pressed;
		g_input_buf[10] = (int32_t)g_lstick_released;
		g_input_buf[11] = (int32_t)g_rstick_held;
		g_input_buf[12] = (int32_t)g_rstick_pressed;
		g_input_buf[13] = (int32_t)g_rstick_released;
		g_input_buf[14] = g_lx_milli;
		g_input_buf[15] = g_ly_milli;
		g_input_buf[16] = g_rx_milli;
		g_input_buf[17] = g_ry_milli;
		/* Idle frames are still rendered: the shim skips its simulation step while idle (see
		   game.__frame in phaser.js) and only walks the display list, so the panel keeps
		   updating at the display rate and the in-game FPS readout stays honest. The host no
		   longer skips frames itself — doing that made the whole app present ~8 times a second
		   and the FPS counter report single digits while play was perfectly smooth. */
		/* Frame pacing for the debug FPS cap (--fps N). At the default 60 the vsync in the
		   display callback is the only limiter. */
		if (g_target_fps > 0 && g_target_fps < 60) {
			double now = rf3_now_ms();
			if (now < g_next_frame_ms) {
				rf3_platform_delay((int)(g_next_frame_ms - now));
				now = rf3_now_ms();
			}
			g_next_frame_ms = now + 1000.0 / 60.0;
			if ((frames % (60 / g_target_fps)) != 0 && !did_eval) {
				frames++;
				g_skipped++;
				continue;
			}
		}
		int resume_refresh96 = 0;
		if (rf3r_is_background_paused()) {
			/* M96: PS Vita LiveArea / System UI owns GXM: probe scene availability without
			 * running JS simulation or advancing background menu camera while overlaid. */
			rf3r_begin_frame(0xff000000u);
			if (rf3r_is_background_paused()) {
				g_last_begin_ms = rf3_now_ms();
				g_last_ms = g_last_begin_ms;
				continue;
			}
			rf3r_abort_frame();
			rf3r_wait_for_gpu();
			resume_refresh96 = 1;
			g_last_ms = rf3_now_ms();
		}
		{
			/* M51: wall-clock interval since the previous frame began. Anything here that is
			 * not covered by the previous frame's window is time spent outside it. */
			double nb = rf3_now_ms();
			if (g_last_begin_ms > 0.0) {
				double iv = nb - g_last_begin_ms;
				if (iv - g_last_total_ms > 500.0) {
					/* OS standby / process suspend gap: clamp dt and resync map/floor caches. */
					resume_refresh96 = 1;
					g_last_ms = nb;
				}
				g_iv_sum += iv; g_iv_n++;
				g_hist[hist_bucket(iv)]++;
				if (iv > g_iv_max) g_iv_max = iv;
				if (g_perf_log_file && iv > 300.0) {
					char st[96];
					perf_state(ctx, st, sizeof st);
					perf_log("SLOW frame=%d interval=%.0fms inWindow=%.0fms outside=%.0fms state=%s",
					         frames, iv, g_last_total_ms, iv - g_last_total_ms, st);
				}
			}
			g_last_begin_ms = nb;
		}
		if (rf3r_consume_resume_refresh())
			resume_refresh96 = 1;
		if (resume_refresh96) {
			static const char res_src[] =
				"if (typeof game !== 'undefined' && game && game.__onHostResume96) game.__onHostResume96();";
			(void)eval_script(ctx, res_src, sizeof res_src - 1, "resume96");
		}
		rf3p_frame_begin((uint32_t)frames);
		double t_js = rf3_now_ms();
		/* Compile the frame body once: JS_Eval re-parses the source every frame, which
		   showed up as a measurable slice of the per-frame JS time on device. */
		if (!g_frame_fn_ready) {
			static const char frame_src[] = "(function(){ game.__frame(); })";
			g_frame_fn = JS_Eval(ctx, frame_src, sizeof frame_src - 1, "frame", JS_EVAL_TYPE_GLOBAL);
			g_frame_fn_ready = 1;
		}
		JSValue r = JS_IsException(g_frame_fn)
			? JS_EXCEPTION
			: JS_Call(ctx, g_frame_fn, JS_UNDEFINED, 0, NULL);
		g_js_ms += rf3_now_ms() - t_js;
		rf3p_mark(RF3P_OTHER);
		if (frames % 30 == 0) {
			/* Legacy call/presentPart values OVERLAP: the latter is inside JS_Call.
			 * Use the exclusive PERF43 phases for bottleneck decisions, not their sum. */
			double win_ms = g_js_ms / 30.0;
			g_js_ms = 0.0;
			double end_win = g_end_ms / 30.0;   /* of win_ms, this much was rf3r_end_frame: vertex flush + swap + vsync wait */
			g_end_ms = 0.0;
			if (g_perf_phase_active) {
				static const char st_code[] =
					"(typeof gs !== 'undefined' && gs) ? (gs.state + ' ' + (gs.zoneName || '-') + ' ' + (gs.zoneLevel | 0)) : '-'";
				JSValue st = JS_Eval(ctx, st_code, sizeof st_code - 1, "state", JS_EVAL_TYPE_GLOBAL);
				const char *sts = NULL;
				if (JS_IsException(st)) {
					JS_FreeValue(ctx, JS_GetException(ctx));
				} else {
					sts = JS_ToCString(ctx, st);
					if (!sts && JS_HasException(ctx))
						JS_FreeValue(ctx, JS_GetException(ctx));
				}
				rf3_log("frame %d t=%.0f ms draw=%d call=%.1f ms/frame legacySubmit=%.1f presentPart=%.1f snd=%d/%d peak=%d skip=%d state=%s",
				        frames, rf3_now_ms() - start, rf3r_draw_calls(),
				        win_ms, rf3r_draw_ms(), end_win, rf3_audio_play_count(),
				        rf3_audio_music_count(), rf3_audio_peak(), g_skipped, sts ? sts : "-");
				if (sts) JS_FreeCString(ctx, sts);
				JS_FreeValue(ctx, st);
			}
		}
		if (JS_IsException(r)) {
			/* The browser keeps running after a throw inside state.update (Phaser 2
			   re-arms its rAF callback outside the update try), so a JS error must not
			   kill the app. Report the first few in full, then rate-limit so a
			   per-frame throw cannot flood the log — ALWAYS draining the pending exception
			   so suppressed throws never poison subsequent native calls. */
			static int exceptions = 0;
			exceptions++;
			if (exceptions <= 5 || exceptions % 120 == 0)
				report_exception(ctx, "frame");
			else
				JS_FreeValue(ctx, JS_GetException(ctx));
			/* A renderer-stage throw must not leave a nested open GPU scene for the
			 * next frame. Close without presenting a partial frame, then retire with
			 * the same completion-aware policy as a successful frame. */
			int had_open_scene = rf3p_resources()->render_open;
			rf3r_abort_frame();
			/* The aborted scene was not swapped; finish it before the next frame
			 * can reuse the backend's temporary vertex pool. Exceptions are rare. */
			if (had_open_scene) rf3r_wait_for_gpu();
			JS_FreeValue(ctx, r);
			JSContext *jc = NULL;
			int jrc;
			while ((jrc = JS_ExecutePendingJob(rt, &jc)) != 0) {
				if (jrc < 0 && jc) JS_FreeValue(jc, JS_GetException(jc));
			}
			rf3p_mark(RF3P_RETIRE);
			rf3_font_begin_frame();
			rf3p_frame_end(1);
			rf3p_log_window();
			frames++;
			rf3_platform_swap(&g_plat);
			continue;
		}
		JS_FreeValue(ctx, r);
		JSContext *jc = NULL;
		int jrc;
		while ((jrc = JS_ExecutePendingJob(rt, &jc)) != 0) {
			if (jrc < 0 && jc) JS_FreeValue(jc, JS_GetException(jc));
		}
		frames++;
		rf3_platform_swap(&g_plat);
		/* CPU command submission has ended. The vita2d backend establishes completion
		 * before retiring a texture whose last use is still pending; swap alone is
		 * never used as proof. Optional diagnostic mode can force more observations. */
		rf3p_mark(RF3P_RETIRE);
		rf3_font_begin_frame();
		rf3p_frame_end(0);
		rf3p_log_window();
		if (g_plat.quit)
			break;
		{
			const rf3p_frame_stats_t *pf = rf3p_frames();
			g_last_total_ms = pf->total_ms;
			if (g_perf_log_file && pf->total_ms > 300.0) {
				char st[96], ph[200];
				perf_state(ctx, st, sizeof st);
				perf_phases(pf->phase_ms, ph, sizeof ph);
				perf_log("LONG frame=%d total=%.0fms %s state=%s", frames, pf->total_ms, ph, st);
			}
			if (pf->windows != g_log_window && g_iv_n > 0) {
				g_log_window = pf->windows;
				g_real_mean = g_iv_sum / g_iv_n;
#ifdef __vita__
				if (JS_GetGCThreshold(rt) < RF3_VITA_GC_THRESH) {
					g_auto_gc_count++;
					JS_SetGCThreshold(rt, RF3_VITA_GC_THRESH);
				}
#endif
				if (g_perf_log_file) {
					char st[96], ph[200], hl[160];
					perf_state(ctx, st, sizeof st);
					perf_phases(pf->phase_mean, ph, sizeof ph);
					hist_line(hl, sizeof hl);
					perf_log("WIN t=%.0fs real=%.1fms realMax=%.0fms inWindow=%.1f outside=%.1f p95=%.0f max=%.0f %s %s autoGC=%u state=%s",
					         rf3_now_ms() / 1000.0, g_real_mean, g_iv_max, pf->mean_ms,
					         g_real_mean - pf->mean_ms, pf->p95_ms, pf->max_ms, ph, hl, g_auto_gc_count, st);
				} else {
					memset(g_hist, 0, sizeof g_hist);
				}
				g_iv_sum = 0.0; g_iv_n = 0; g_iv_max = 0.0;
			}
		}
		/* M49: heap growth probe. A forced cycle collection every 1200 frames is timed so
		 * the log shows what QuickJS's own GC costs at the current heap size. Host only:
		 * a forced full collection is a 100+ ms hitch on the Vita. */
#ifndef __vita__
		if (frames % 1200 == 0) {
			JSMemoryUsage mu, mu2;
			JS_ComputeMemoryUsage(rt, &mu);
			double g0 = rf3_now_ms();
			JS_RunGC(rt);
			double gms = rf3_now_ms() - g0;
			JS_ComputeMemoryUsage(rt, &mu2);
			rf3_log("HEAP49 frame=%d mallocKiB=%lld objs=%lld strs=%lld arrays=%lld shapes=%lld gcMs=%.2f afterKiB=%lld afterObjs=%lld",
			        frames, (long long)(mu.malloc_size / 1024), (long long)mu.obj_count,
			        (long long)mu.str_count, (long long)mu.array_count,
			        (long long)mu.shape_count, gms, (long long)(mu2.malloc_size / 1024),
			        (long long)mu2.obj_count);
		}
#endif
	}

	double elapsed = rf3_now_ms() - start;
	js_log("M2: %d frames, %.2f ms/frame, %d draw calls", frames, frames ? elapsed / frames : 0,
	       rf3r_draw_calls());
	if (shot)
		rf3_capture_ppm(shot);
	perf_log_flush();
	rf3_world_destroy(g_world56, ctx); g_world56 = NULL;
	rf3_search_destroy(g_search55, ctx); g_search55 = NULL;
	boot_ui_finish();
	rf3_walk_destroy(g_walk52, ctx); g_walk52 = NULL;
	rf3_floor_destroy(g_floor44); g_floor44 = NULL;
	rf3_audio_shutdown();
	rf3_platform_shutdown(&g_plat);
#ifdef __vita__
	sceKernelExitProcess(0);
#endif
	return 0;
}
