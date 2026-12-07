// render_sw.c -- software rasterizer backend (desktop verification, no GPU needed).
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "rf3_runtime.h"
#include "rf3_profile.h"

/* Match the Vita backends: the 48-entry deferred-destroy text cache plus
 * game sheets/light bitmaps can exceed 64 live textures in the character menu.
 * A smaller desktop-only table silently omitted labels from verification frames. */
#define MAX_TEX 256

typedef struct {
	int used, w, h;
	int gen;
	int linear;
	uint8_t *px;
} tex_t;

static struct {
	float vs, vox, voy;
	int w, h;
	uint32_t *fb;
	tex_t tex[MAX_TEX];
	uint32_t clear;
	int draws;
	int set_ortho;
	int clip_on, clip_x0, clip_y0, clip_x1, clip_y1;
	int blend_add;
} R;

void rf3r_init(int w, int h)
{
	R.w = w;
	R.h = h;
	R.vs = 1.0f;
	R.vox = R.voy = 0.0f;
	R.fb = calloc((size_t)w * h, 4);
}

void rf3r_shutdown(void)
{
	free(R.fb);
	R.fb = NULL;
}

void rf3r_ortho(int w, int h)
{
	(void)w; (void)h;
	R.set_ortho = 1;
}

void rf3r_begin_frame(uint32_t clear)
{
	rf3p_render_begin();
	R.clear = clear;
	R.draws = 0; R.clip_on = 0; R.blend_add = 0;
	uint32_t c = clear;
	for (size_t i = 0, n = (size_t)R.w * R.h; i < n; i++)
		R.fb[i] = c;
}

void rf3r_end_frame(void) { rf3p_render_submitted(); rf3p_render_completed(); }
void rf3r_abort_frame(void) { if (rf3p_resources()->render_open) rf3r_end_frame(); }
int rf3r_wait_for_gpu(void) { rf3p_render_completed(); return 1; }

uint32_t *rf3r_framebuffer(void) { return R.fb; }
int rf3r_draw_calls(void) { return R.draws; }
float rf3r_draw_ms(void) { return 0.0f; }
int rf3r_width(void) { return R.w; }
int rf3r_height(void) { return R.h; }


/* Texture ids are (generation << 8) | slot so a released id is never handed out again. The shim
 * caches texture sizes by id and BitmapData sprites keep the id they were born with; recycling a
 * slot used to repoint old sprites at a different image (the minimap then sampled the wrong part
 * of another atlas and rendered black). */
static int g_tex_gen = 1;

static inline int tex_slot(int id)
{
	int slot = id & 0xff;
	if (slot <= 0 || slot >= MAX_TEX || id <= 0)
		return 0;
	if (!R.tex[slot].used || R.tex[slot].gen != (id >> 8))
		return 0;
	return slot;
}

int rf3r_texture_create(const uint8_t *rgba, int w, int h, int linear)
{
	for (int i = 1; i < MAX_TEX; i++) {
		if (!R.tex[i].used) {
			R.tex[i].used = 1;
			R.tex[i].w = w;
			R.tex[i].h = h;
			R.tex[i].linear = linear;
			R.tex[i].px = malloc((size_t)w * h * 4);
			if (!R.tex[i].px) { R.tex[i].used = 0; rf3p_texture_failed(); return 0; }
			memcpy(R.tex[i].px, rgba, (size_t)w * h * 4);
			R.tex[i].gen = g_tex_gen++;
			int id = (R.tex[i].gen << 8) | i;
			rf3p_texture_created(id, w, h, (size_t)w * h * 4, R.tex[i].px);
			return id;
		}
	}
	rf3p_texture_failed();
	static int warned = 0;
	if (!warned) {
		rf3_log("software renderer: texture slots exhausted (%d)", MAX_TEX - 1);
		warned = 1;
	}
	return 0;
}

void rf3r_texture_update(int tex, const uint8_t *rgba)
{
	int id = tex;
	tex = tex_slot(tex);
	if (!tex || !R.tex[tex].px)
		return;
	rf3p_texture_updated(id);
	memcpy(R.tex[tex].px, rgba, (size_t)R.tex[tex].w * R.tex[tex].h * 4);
}

void rf3r_texture_update_region(int tex, const uint8_t *rgba, int y, int h)
{
	int id = tex;
	tex = tex_slot(tex);
	if (!tex || !R.tex[tex].px || !rgba)
		return;
	if (y < 0) { h += y; y = 0; }
	if (h <= 0 || y + h > R.tex[tex].h) {
		rf3r_texture_update(id, rgba);
		return;
	}
	rf3p_texture_updated(id);
	memcpy(R.tex[tex].px + (size_t)y * R.tex[tex].w * 4, rgba, (size_t)h * R.tex[tex].w * 4);
}

void rf3r_texture_destroy(int tex)
{
	int id = tex;
	tex = tex_slot(tex);
	if (tex) {
		rf3p_texture_destroyed(id);
		R.tex[tex].used = 0;
		free(R.tex[tex].px);
		R.tex[tex].px = NULL;
	}
}

static inline void blend(uint32_t *dst, const uint8_t *src, float cov)
{
	if (R.blend_add) {
		/* Match libvita2d's (ONE, ONE) premultiplied additive blend contract:
		 * callers premultiply RGB by tint alpha (and additive textures hold premultiplied RGB),
		 * so Desktop render_sw.c and real PS Vita SGX543 produce identical additive output. */
		if (cov <= 0.001f || (src[0] == 0 && src[1] == 0 && src[2] == 0))
			return;
		uint32_t d = *dst;
		float dr = ((d >> 16) & 0xff), dg = ((d >> 8) & 0xff), db = (d & 0xff), da = ((d >> 24) & 0xff);
		float r = dr + src[0] * cov; if (r > 255.0f) r = 255.0f;
		float g = dg + src[1] * cov; if (g > 255.0f) g = 255.0f;
		float b = db + src[2] * cov; if (b > 255.0f) b = 255.0f;
		*dst = ((uint32_t)da << 24) | ((uint32_t)r << 16) | ((uint32_t)g << 8) | (uint32_t)b;
		return;
	}
	// src is non-premultiplied RGBA; cov is the coverage (0..1)
	float a = (src[3] / 255.0f) * cov;
	if (a <= 0.001f)
		return;
	uint32_t d = *dst;
	float dr = ((d >> 16) & 0xff), dg = ((d >> 8) & 0xff), db = (d & 0xff), da = ((d >> 24) & 0xff);
	float ia = 1.0f - a;
	float r = src[0] * a + dr * ia;
	float g = src[1] * a + dg * ia;
	float b = src[2] * a + db * ia;
	float al = a * 255.0f + da * ia;
	*dst = ((uint32_t)(al > 255 ? 255 : al) << 24) | ((uint32_t)r << 16) | ((uint32_t)g << 8) |
	       (uint32_t)b;
}

void rf3r_set_blend_add(int enabled)
{
	R.blend_add = enabled != 0;
}

void rf3r_set_view(float scale, float ox, float oy)
{
	R.vs = scale;
	R.vox = ox;
	R.voy = oy;
}

/* M71 exact pixel scissor; sampling coordinates remain the original quad's. */
void rf3r_set_clip(int enabled, float x, float y, float w, float h)
{
 R.clip_on = enabled != 0;
 R.clip_x0 = (int)floorf(x*R.vs+R.vox+0.5f);
 R.clip_y0 = (int)floorf(y*R.vs+R.voy+0.5f);
 R.clip_x1 = (int)floorf((x+w)*R.vs+R.vox+0.5f);
 R.clip_y1 = (int)floorf((y+h)*R.vs+R.voy+0.5f);
}
static void clip_bounds71(int *x0, int *y0, int *x1, int *y1)
{
 if (!R.clip_on) return;
 if (*x0 < R.clip_x0) *x0 = R.clip_x0;
 if (*y0 < R.clip_y0) *y0 = R.clip_y0;
 if (*x1 > R.clip_x1) *x1 = R.clip_x1;
 if (*y1 > R.clip_y1) *y1 = R.clip_y1;
}

// Solid color rect rasterized through the same path (no texture).
void rf3r_rect(float x, float y, float w, float h, uint32_t color)
{
	x = x * R.vs + R.vox; y = y * R.vs + R.voy; w *= R.vs; h *= R.vs;
	int x0 = (int)floorf(x + 0.5f), y0 = (int)floorf(y + 0.5f);
	int x1 = (int)floorf(x + w + 0.5f), y1 = (int)floorf(y + h + 0.5f);
	if (x0 < 0) x0 = 0;
	if (y0 < 0) y0 = 0;
	if (x1 > R.w) x1 = R.w;
	if (y1 > R.h) y1 = R.h;
	clip_bounds71(&x0,&y0,&x1,&y1);
	uint8_t src[4] = {(uint8_t)((color >> 16) & 0xff), (uint8_t)((color >> 8) & 0xff),
	                  (uint8_t)(color & 0xff), (uint8_t)((color >> 24) & 0xff)};
	if (R.blend_add) {
		float am = src[3] / 255.0f;
		src[0] = (uint8_t)(src[0] * am);
		src[1] = (uint8_t)(src[1] * am);
		src[2] = (uint8_t)(src[2] * am);
	}
	for (int yy = y0; yy < y1; yy++)
		for (int xx = x0; xx < x1; xx++)
			blend(&R.fb[(size_t)yy * R.w + xx], src, 1.0f);
	R.draws++;
}

void rf3r_quad(int tex, float x, float y, float w, float h,
               float u0, float v0, float u1, float v1, uint32_t color)
{
	int id = tex;
	tex = tex_slot(tex);
	if (!tex) {
		rf3p_texture_invalid();
		rf3r_rect(x, y, w, h, color);
		return;
	}
	x = x * R.vs + R.vox; y = y * R.vs + R.voy; w *= R.vs; h *= R.vs;
	x = floorf(x + 0.5f); y = floorf(y + 0.5f); // match Phaser roundPixels, same as render_vita2d
	rf3p_texture_used(id);
	tex_t *t = &R.tex[tex];
	float mul_a = ((color >> 24) & 0xff) / 255.0f;
	float add_m = R.blend_add ? mul_a : 1.0f;
	float mul_r = (((color >> 16) & 0xff) / 255.0f) * add_m;
	float mul_g = (((color >> 8) & 0xff) / 255.0f) * add_m;
	float mul_b = ((color & 0xff) / 255.0f) * add_m;

	int x0 = (int)floorf(x + 0.5f), y0 = (int)floorf(y + 0.5f);
	int x1 = (int)floorf(x + w + 0.5f), y1 = (int)floorf(y + h + 0.5f);
	int cx0 = x0 < 0 ? 0 : x0, cy0 = y0 < 0 ? 0 : y0;
	int cx1 = x1 > R.w ? R.w : x1, cy1 = y1 > R.h ? R.h : y1;
	clip_bounds71(&cx0,&cy0,&cx1,&cy1);
	if (cx1 <= cx0 || cy1 <= cy0)
		return;

	float inv_w = w != 0 ? 1.0f / w : 0.0f;
	float inv_h = h != 0 ? 1.0f / h : 0.0f;
	for (int yy = cy0; yy < cy1; yy++) {
		float fy = (yy + 0.5f - y) * inv_h;
		float v = v0 + (v1 - v0) * fy;
		int iy = (int)(v * t->h);
		if (iy < 0) iy = 0;
		if (iy >= t->h) iy = t->h - 1;
		for (int xx = cx0; xx < cx1; xx++) {
			float fx = (xx + 0.5f - x) * inv_w;
			float u = u0 + (u1 - u0) * fx;
			int ix = (int)(u * t->w);
			if (ix < 0) ix = 0;
			if (ix >= t->w) ix = t->w - 1;
			uint8_t c[4];
			if (t->linear && (ix + 1 < t->w) && (iy + 1 < t->h)) {
				/* bilinear, matching the GPU path used for UI chrome: at 1.5x a 1px
				 * source border must cover 1.5 device px symmetrically instead of
				 * point-sampling into 1px on one edge and 2px on the other */
				float fu = u * t->w - ix, fv = v * t->h - iy;
				const uint8_t *s00 = &t->px[((size_t)iy * t->w + ix) * 4];
				const uint8_t *s10 = s00 + 4, *s01 = s00 + (size_t)t->w * 4, *s11 = s01 + 4;
				for (int k = 0; k < 4; k++) {
					float a = s00[k] + (s10[k] - s00[k]) * fu;
					float b = s01[k] + (s11[k] - s01[k]) * fu;
					float val = a + (b - a) * fv;
					float mul = k == 0 ? mul_r : k == 1 ? mul_g : k == 2 ? mul_b : mul_a;
					c[k] = (uint8_t)(val * mul);
				}
			} else {
				const uint8_t *src = &t->px[((size_t)iy * t->w + ix) * 4];
				c[0] = (uint8_t)(src[0] * mul_r);
				c[1] = (uint8_t)(src[1] * mul_g);
				c[2] = (uint8_t)(src[2] * mul_b);
				c[3] = (uint8_t)(src[3] * mul_a);
			}
			blend(&R.fb[(size_t)yy * R.w + xx], c, 1.0f);
		}
	}
	R.draws++;
}

/* Rotated quad (kind 3). (cx, cy) is the quad's centre after the anchor transform; cs/sn are
   cos/sin of the rotation. Inverse-map each pixel of the AABB back into the sprite's local frame
   (dx = cs*a + sn*b, dy = -sn*a + cs*b for a = px - cx, b = py - cy), then sample with the same
   nearest rule as rf3r_quad. Only a few sprites per frame rotate, so the per-pixel cost is fine
   on the desktop/test backend. */
void rf3r_quad_rot(int tex, float cx, float cy, float w, float h,
                   float u0, float v0, float u1, float v1, uint32_t color, float cs, float sn)
{
	int id = tex;
	tex = tex_slot(tex);
	if (!tex) {
		rf3p_texture_invalid();
		rf3r_rect(cx - w / 2, cy - h / 2, w, h, color);
		return;
	}
	cx = cx * R.vs + R.vox; cy = cy * R.vs + R.voy; w *= R.vs; h *= R.vs;
	rf3p_texture_used(id);
	tex_t *t = &R.tex[tex];
	float hw = w * 0.5f, hh = h * 0.5f;
	float ex = fabsf(cs) * hw + fabsf(sn) * hh;
	float ey = fabsf(sn) * hw + fabsf(cs) * hh;
	int x0 = (int)floorf(cx - ex), y0 = (int)floorf(cy - ey);
	int x1 = (int)ceilf(cx + ex), y1 = (int)ceilf(cy + ey);
	int cx0 = x0 < 0 ? 0 : x0, cy0 = y0 < 0 ? 0 : y0;
	int cx1 = x1 > R.w ? R.w : x1, cy1 = y1 > R.h ? R.h : y1;
	clip_bounds71(&cx0,&cy0,&cx1,&cy1);
	if (cx1 <= cx0 || cy1 <= cy0)
		return;
	float mul_a = ((color >> 24) & 0xff) / 255.0f;
	float add_m = R.blend_add ? mul_a : 1.0f;
	float mul_r = (((color >> 16) & 0xff) / 255.0f) * add_m;
	float mul_g = (((color >> 8) & 0xff) / 255.0f) * add_m;
	float mul_b = ((color & 0xff) / 255.0f) * add_m;
	float inv_w = hw > 0 ? 0.5f / hw : 0.0f;
	float inv_h = hh > 0 ? 0.5f / hh : 0.0f;
	for (int yy = cy0; yy < cy1; yy++) {
		float b = yy + 0.5f - cy;
		for (int xx = cx0; xx < cx1; xx++) {
			float a = xx + 0.5f - cx;
			float lx = (cs * a + sn * b) * inv_w;   /* -1..1 inside the sprite */
			float ly = (-sn * a + cs * b) * inv_h;
			if (lx < -1.0f || lx > 1.0f || ly < -1.0f || ly > 1.0f)
				continue;
			float u = u0 + (u1 - u0) * (lx * 0.5f + 0.5f);
			float v = v0 + (v1 - v0) * (ly * 0.5f + 0.5f);
			int ix = (int)(u * t->w), iy = (int)(v * t->h);
			if (ix < 0) ix = 0;
			if (ix >= t->w) ix = t->w - 1;
			if (iy < 0) iy = 0;
			if (iy >= t->h) iy = t->h - 1;
			const uint8_t *src = &t->px[((size_t)iy * t->w + ix) * 4];
			uint8_t c[4] = {(uint8_t)(src[0] * mul_r), (uint8_t)(src[1] * mul_g),
			                (uint8_t)(src[2] * mul_b), (uint8_t)(src[3] * mul_a)};
			blend(&R.fb[(size_t)yy * R.w + xx], c, 1.0f);
		}
	}
	R.draws++;
}

void rf3r_flush(void) {}

/* M86/M96: the software/counter backends have no GPU context or OS overlay to rebuild. */
int rf3r_restart_renderer(void) { return 0; }
int rf3r_renderer_restarts(void) { return 0; }
int rf3r_renderer_fail_streak(void) { return 0; }
int rf3r_is_background_paused(void) { return 0; }
int rf3r_consume_resume_refresh(void) { return 0; }
