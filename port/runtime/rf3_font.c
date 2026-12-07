// rf3_font.c -- baked font atlas: UTF-8 text layout and drawing.
//
// The bake (scripts/bake_font.py) rasterises every glyph at the DEVICE pixel size for the
// target panel and stores the result in a self-describing container, so nothing here is
// resampled: a 16 px game style becomes a 12 px device raster and is drawn 1:1.
//
// Container layout (little endian):
//   char magic[4] "RFTA"; int32 version, num_sizes, num_glyphs, atlas_w, atlas_h;
//   num_sizes  x int32[5]  = px, stroke, ascent, descent, lineh   (device px)
//   num_glyphs x int32[9]  = cp, size_index, x, y, w, h, xoff, yoff, advance (1/4 game px)
//   atlas_w*atlas_h*4 bytes RGBA
//
// The tables live in the asset instead of .rodata because the Vita text segment is a fixed
// 2,949,120-byte region: with the tables compiled in, the binary overflowed it by 184 bytes
// and vita-elf-create refused to build the VELF ("Cannot allocate N bytes for SCE data").
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <math.h>
#include <limits.h>

#include "rf3_runtime.h"
#include "font_atlas.h"

#define FONT_MAX_SIZES 16
#define FONT_HANDLES 8192
#define FONT_HT_SIZE 16384 /* M88: power-of-2 open-addressing table for O(1) interned handles */
#define FONT_HT_MASK (FONT_HT_SIZE - 1)

typedef struct {
	int px, stroke, ascent, descent, lineh; /* device px */
} font_size_t;

static font_size_t g_sizes[FONT_MAX_SIZES];
static int g_nsizes = 0;
static rf3_glyph_t *g_glyphs = NULL;
static int g_nglyphs = 0;
static const rf3_glyph_t *g_ascii_glyph[FONT_MAX_SIZES][128]; /* M88: O(1) ASCII glyph LUT */
static const rf3_glyph_t g_nl_sentinel; /* sentinel pointer representing a newline in cached runs */
static int g_atlas_w = 0, g_atlas_h = 0;
static const uint8_t *g_atlas_px = NULL; /* RGBA pixels, kept for CPU compositing */
static int g_tex = 0;
static int g_init = 0;
static float g_scale = 1.0f; /* device px per game px (0.75 on the Vita panel) */
static float g_text = 1.0f;  /* extra text enlargement on top of the view scale */

/* One interned string: layout is recomputed while drawing, the measurements are cached. */
typedef struct {
	int used;
	int refs; /* several display objects can share one interned string */
	int px;
	int stroke;
	float line_spacing; /* Phaser design pixels, clamped like Text.updateText */
	uint32_t hash;
	char *s;
	float w, h;
	uint8_t *buf; /* composited run bitmap, device pixels (RGBA) */
	int bw, bh;
	int tex;      /* pooled texture, 0 = not uploaded yet */
	int tt_slot;  /* M88: O(1) index into g_tt[] + 1 (0 = not resident) */
} handle_t;

static handle_t *g_handles = NULL;
static int16_t g_ht[FONT_HT_SIZE];      /* 0=empty, -1=tombstone, >0=handle index */
static int16_t g_free_stk[FONT_HANDLES];
static int g_free_top = 0;
static int g_ht_used = 0;               /* live + tombstones; rehash when > FONT_HT_SIZE * 3 / 4 */

static int ensure_handles(void)
{
	if (!g_handles) {
		g_handles = (handle_t *)calloc(FONT_HANDLES, sizeof(handle_t));
		if (!g_handles) return 0;
		memset(g_ht, 0, sizeof(g_ht));
		g_ht_used = 0;
		g_free_top = 0;
		for (int i = FONT_HANDLES - 1; i >= 1; i--)
			g_free_stk[g_free_top++] = (int16_t)i;
	}
	return 1;
}

static void ht_rehash(void)
{
	memset(g_ht, 0, FONT_HT_SIZE * sizeof(int16_t));
	g_ht_used = 0;
	for (int i = 1; i < FONT_HANDLES; i++) {
		if (!g_handles[i].used) continue;
		uint32_t pos = g_handles[i].hash & FONT_HT_MASK;
		while (g_ht[pos] > 0) pos = (pos + 1u) & FONT_HT_MASK;
		g_ht[pos] = (int16_t)i;
		g_ht_used++;
	}
}

int rf3_font_init(const char *bin_path)
{
	/* Font state is process-lifetime: live handles and pending draws depend on it.
	 * Repeated init must not replace their metrics/pixels or leak a fallback atlas. */
	if (g_init)
		return 0;
	size_t n = 0;
	uint8_t *buf = rf3_read_file(bin_path, &n);
	if (!buf) {
		rf3_log("font: cannot read %s", bin_path);
		return -1;
	}
	if (n < 24) {
		rf3_log("font: %s too small (%lu bytes)", bin_path, (unsigned long)n);
		free(buf);
		return -1;
	}
	int32_t hdr[5];
	uint32_t magic = 0;
	memcpy(&magic, buf, 4);
	memcpy(hdr, buf + 4, sizeof hdr);
	if (magic != RF3_FONT_ATLAS_MAGIC || hdr[0] != RF3_FONT_ATLAS_VERSION) {
		rf3_log("font: %s bad header (magic %08lx ver %d)", bin_path, (unsigned long)magic, hdr[0]);
		free(buf);
		return -1;
	}
	int nsizes = hdr[1];
	int nglyphs = hdr[2];
	int atlas_w = hdr[3], atlas_h = hdr[4];
	if (nsizes < 1 || nsizes > FONT_MAX_SIZES || nglyphs < 1 || atlas_w < 1 || atlas_h < 1) {
		rf3_log("font: %s bad counts %d/%d/%dx%d", bin_path, nsizes, nglyphs, atlas_w, atlas_h);
		free(buf);
		return -1;
	}
	size_t off = 24;
	size_t need = off + (size_t)nsizes * 20;
	if ((size_t)nglyphs > (SIZE_MAX - need) / 36 ||
	    (size_t)nglyphs > SIZE_MAX / sizeof(rf3_glyph_t) ||
	    (size_t)atlas_w > SIZE_MAX / 4 / (size_t)atlas_h) {
		rf3_log("font: %s counts overflow", bin_path);
		free(buf);
		return -1;
	}
	need += (size_t)nglyphs * 36;
	size_t pix = (size_t)atlas_w * (size_t)atlas_h * 4;
	if (pix > SIZE_MAX - need) {
		rf3_log("font: %s counts overflow", bin_path);
		free(buf);
		return -1;
	}
	need += pix;
	if (n < need) {
		rf3_log("font: %s truncated (%lu < %lu)", bin_path, (unsigned long)n, (unsigned long)need);
		free(buf);
		return -1;
	}
	font_size_t sizes[FONT_MAX_SIZES];
	for (int i = 0; i < nsizes; i++) {
		int32_t rec[5];
		memcpy(rec, buf + off, sizeof rec);
		off += sizeof rec;
		sizes[i].px = rec[0];
		sizes[i].stroke = rec[1];
		sizes[i].ascent = rec[2];
		sizes[i].descent = rec[3];
		sizes[i].lineh = rec[4];
	}
	rf3_glyph_t *glyphs = (rf3_glyph_t *)malloc((size_t)nglyphs * sizeof(rf3_glyph_t));
	if (!glyphs) {
		rf3_log("font: cannot allocate glyphs for %s", bin_path);
		free(buf);
		return -1;
	}
	for (int i = 0; i < nglyphs; i++) {
		int32_t rec[9];
		memcpy(rec, buf + off, sizeof rec);
		off += sizeof rec;
		rf3_glyph_t *g = &glyphs[i];
		g->cp = (uint32_t)rec[0];
		g->size = (uint8_t)rec[1];
		g->x = (int16_t)rec[2];
		g->y = (int16_t)rec[3];
		g->w = (uint16_t)rec[4];
		g->h = (uint16_t)rec[5];
		g->xoff = (int16_t)rec[6];
		g->yoff = (int16_t)rec[7];
		g->advance = (int16_t)rec[8];
	}
	/* Whole-run drawing needs only this CPU copy; the optional GPU atlas is created
	 * by rf3_font_texture(). Publish no font state until all CPU allocations succeed. */
	uint8_t *keep = (uint8_t *)malloc(pix);
	if (!keep || !ensure_handles()) {
		rf3_log("font: cannot allocate compositor state for %s", bin_path);
		free(keep);
		free(glyphs);
		free(buf);
		return -1;
	}
	memcpy(keep, buf + off, pix);
	free(buf);
	memcpy(g_sizes, sizes, (size_t)nsizes * sizeof(font_size_t));
	g_nsizes = nsizes;
	g_glyphs = glyphs;
	g_nglyphs = nglyphs;
	g_atlas_w = atlas_w;
	g_atlas_h = atlas_h;
	g_atlas_px = keep;
	memset(g_ascii_glyph, 0, sizeof(g_ascii_glyph));
	for (int i = 0; i < nglyphs; i++) {
		if (g_glyphs[i].cp < 128u && g_glyphs[i].size < FONT_MAX_SIZES)
			g_ascii_glyph[g_glyphs[i].size][g_glyphs[i].cp] = &g_glyphs[i];
	}
	g_init = 1;
	rf3_log("font: atlas %dx%d, %d glyphs, %d sizes, tex %d", g_atlas_w, g_atlas_h, g_nglyphs, g_nsizes,
	        g_tex);
	return 0;
}

int rf3_font_texture(void)
{
	if (!g_init)
		return 0;
	/* Preserve the fallback atlas's original linear filter: half-texel cell-edge
	 * drift can drop strokes with point filtering. Failed uploads remain retryable. */
	if (!g_tex)
		g_tex = rf3r_texture_create(g_atlas_px, g_atlas_w, g_atlas_h, 1);
	return g_tex;
}

void rf3_font_set_scale(float s)
{
	if (s < 0.05f)
		s = 0.05f;
	if (s > 8.0f)
		s = 8.0f;
	g_scale = s;
}

void rf3_font_set_text_scale(float s)
{
	if (s < 0.25f)
		s = 0.25f;
	if (s > 4.0f)
		s = 4.0f;
	g_text = s;
}

static int dev_px(int px)
{
	if (px < 1)
		px = 1;
	return (int)((float)px * g_scale + 0.5f);
}

/* The bake stores exactly one stroke flag per size (0 = plain, 1 = outlined), independent of
 * the game's strokeThickness: 2-3 device px of black would eat a 12 px glyph. */
static int rf3_font_stroke_size(int stroke) { return stroke > 0 ? 1 : 0; }

static int dev_stroke(int stroke) { return rf3_font_stroke_size(stroke); }

/* Nearest baked variant for a requested device size; prefers the exact stroke flag. */
static int size_index_stroke(int px, int stroke)
{
	int dpx = dev_px(px);
	int want = dev_stroke(stroke);
	for (int i = 0; i < g_nsizes; i++)
		if (g_sizes[i].px == dpx && g_sizes[i].stroke == want)
			return i;
	int best = -1;
	for (int i = 0; i < g_nsizes; i++) {
		if (g_sizes[i].stroke != want)
			continue;
		if (best < 0 || abs(g_sizes[i].px - dpx) < abs(g_sizes[best].px - dpx))
			best = i;
	}
	if (best < 0) {
		for (int i = 0; i < g_nsizes; i++)
			if (g_sizes[i].stroke == 0 && (best < 0 || abs(g_sizes[i].px - dpx) < abs(g_sizes[best].px - dpx)))
				best = i;
	}
	return best < 0 ? 0 : best;
}

static int size_index(int px) { return size_index_stroke(px, 0); }

int rf3_font_size_for(int px) { return g_sizes[size_index(px)].px; }

/* Line advance in game units (the bake stores it in device px). */
float rf3_font_line_height(int px)
{
	int si = size_index(px);
	return (float)g_sizes[si].lineh / g_scale;
}

/* Scale factor from atlas pixels to game units for this variant. */
static float glyph_scale(int si, int req_dev)
{
	int baked = g_sizes[si].px;
	if (baked < 1)
		baked = 1;
	return (1.0f / g_scale) * (float)req_dev / (float)baked;
}

static int line_height_idx(int si) { return g_sizes[si].lineh; }

/* Glyph lookup: table is sorted by (cp, size), so binary search the codepoint then scan for the
 * variant. */
static const rf3_glyph_t *find_glyph(uint32_t cp, int size_idx)
{
	if (cp < 128u && (unsigned int)size_idx < FONT_MAX_SIZES)
		return g_ascii_glyph[size_idx][cp];
	int lo = 0, hi = g_nglyphs - 1, mid;
	while (lo <= hi) {
		mid = (lo + hi) / 2;
		uint32_t c = g_glyphs[mid].cp;
		if (c < cp)
			lo = mid + 1;
		else if (c > cp)
			hi = mid - 1;
		else {
			for (int i = mid; i >= 0 && g_glyphs[i].cp == cp; i--)
				if (g_glyphs[i].size == size_idx)
					return &g_glyphs[i];
			for (int i = mid; i < g_nglyphs && g_glyphs[i].cp == cp; i++)
				if (g_glyphs[i].size == size_idx)
					return &g_glyphs[i];
			return NULL;
		}
	}
	return NULL;
}

/* UTF-8 decoder: returns the codepoint and advances *p safely without reading past NUL. */
static uint32_t utf8_next(const char **p)
{
	const unsigned char *s = (const unsigned char *)*p;
	if (!*s)
		return 0;
	uint32_t cp;
	int n;
	if (s[0] < 0x80) {
		cp = s[0];
		n = 1;
	} else if ((s[0] & 0xE0) == 0xC0 && (s[1] & 0xC0) == 0x80) {
		cp = (uint32_t)(s[0] & 0x1F) << 6;
		cp |= s[1] & 0x3F;
		n = 2;
	} else if ((s[0] & 0xF0) == 0xE0 && (s[1] & 0xC0) == 0x80 && (s[2] & 0xC0) == 0x80) {
		cp = (uint32_t)(s[0] & 0x0F) << 12;
		cp |= (uint32_t)(s[1] & 0x3F) << 6;
		cp |= s[2] & 0x3F;
		n = 3;
	} else if ((s[0] & 0xF8) == 0xF0 && (s[1] & 0xC0) == 0x80 && (s[2] & 0xC0) == 0x80 && (s[3] & 0xC0) == 0x80) {
		cp = (uint32_t)(s[0] & 0x07) << 18;
		cp |= (uint32_t)(s[1] & 0x3F) << 12;
		cp |= (uint32_t)(s[2] & 0x3F) << 6;
		cp |= s[3] & 0x3F;
		n = 4;
	} else {
		cp = '?';
		n = 1;
	}
	*p += n;
	return cp;
}

static float adv_of(const rf3_glyph_t *g) { return (float)g->advance * 0.25f * g_text; }

/* These are Phaser's measured font line boxes, not its CSS fontSize accessor.
 * Keep the accepted single-line raster box below, but do not derive multiline
 * pitch from a rounded device metric (23 * .75 was baked as 17, not 17.25). */
static float design_line_height(int px, int stroke, int si)
{
	float base;
	switch (px) {
	case 14: base = 21.0f; break;
	case 16: base = 23.0f; break;
	case 24: base = 35.0f; break;
	default: return (float)line_height_idx(si) / g_scale;
	}
	return base + (stroke > 0 ? (float)stroke : 0.0f);
}

static float normalize_line_spacing(float spacing, float line_height)
{
	if (!isfinite(spacing) || spacing == 0.0f)
		return 0.0f; /* also canonicalise -0 for the intern key */
	return spacing < -line_height ? -line_height : spacing;
}

/* Phaser splits CRLF as one newline, and also accepts lone CR and LF. */
static int text_newline(uint32_t cp, const char **p)
{
	if (cp != '\r' && cp != '\n')
		return 0;
	if (cp == '\r' && **p == '\n')
		(*p)++;
	return 1;
}

/* Measures one line (no newline handling). */
static float line_width(const char *s, int si, float k)
{
	float w = 0.0f;
	while (*s) {
		uint32_t cp = utf8_next(&s);
		if (cp == '\r' || cp == '\n')
			break;
		const rf3_glyph_t *g = find_glyph(cp, si);
		if (g)
			w += adv_of(g);
		else
			w += (float)g_sizes[si].px * k * 0.5f;
	}
	return w;
}

typedef struct {
	float w, h, line_height, line_spacing;
	int lines;
} text_layout_t;

/* Metadata and composition use exactly the same line count and spacing. A final
 * newline opens one empty line, not two; there is no separate 32-line cutoff. */
static text_layout_t layout_text(const char *s, int px, int stroke, float line_spacing)
{
	int si = size_index_stroke(px, stroke);
	float k = glyph_scale(si, dev_px(px));
	text_layout_t layout = {0.0f, 0.0f, design_line_height(px, stroke, si), 0.0f, 1};
	layout.line_spacing = normalize_line_spacing(line_spacing, layout.line_height);
	const char *p = s;
	while (1) {
		float w = line_width(p, si, k);
		if (w > layout.w)
			layout.w = w;
		while (*p && *p != '\n' && *p != '\r')
			utf8_next(&p);
		if (!*p)
			break;
		uint32_t cp = (uint8_t)*p++;
		text_newline(cp, &p);
		layout.lines++;
	}
	if (layout.lines == 1 && layout.line_spacing == 0.0f)
		layout.line_height = (float)line_height_idx(si) / g_scale;
	layout.h = layout.line_height * (float)layout.lines;
	/* Phaser adds positive spacing after the final line too; negative spacing
	 * only removes the gaps between lines (src/phaser.js:60661-60674). */
	layout.h += layout.line_spacing * (float)(layout.line_spacing > 0.0f ? layout.lines : layout.lines - 1);
	return layout;
}

float rf3_text_measure(const char *utf8, int px)
{
	if (!g_init || !utf8)
		return 0.0f;
	return layout_text(utf8, px, 0, 0.0f).w;
}

void rf3_text_measure_bounds(const char *utf8, int px, int stroke, float line_spacing, float *out_w, float *out_h)
{
	if (out_w)
		*out_w = 0.0f;
	if (out_h)
		*out_h = 0.0f;
	if (!g_init || !utf8)
		return;

	int si = size_index_stroke(px, stroke);
	float k = glyph_scale(si, dev_px(px));
	float gs = g_scale > 0.0001f ? g_scale : 1.0f;
	float lh = design_line_height(px, stroke, si);
	float ls = normalize_line_spacing(line_spacing, lh);
	float fallback_meta = (float)g_sizes[si].px * k * 0.5f;
	float fallback_dev = floorf((float)g_sizes[si].px * 0.5f + 0.5f);

	/* M88: Single pass computes both exact float metadata width/lines (matching layout_text)
	 * and exact double device-rounded raster width (matching compose_run pass 1). */
	float meta_cur = 0.0f, meta_max = 0.0f;
	double dev_cur = 0.0, dev_max = 0.0;
	int lines = 1;
	const char *p = utf8;
	while (*p) {
		uint32_t cp = utf8_next(&p);
		if (text_newline(cp, &p)) {
			if (meta_cur > meta_max) meta_max = meta_cur;
			if (dev_cur > dev_max) dev_max = dev_cur;
			meta_cur = 0.0f;
			dev_cur = 0.0;
			lines++;
			continue;
		}
		const rf3_glyph_t *g = find_glyph(cp, si);
		if (g) {
			float a = adv_of(g);
			meta_cur += a;
			dev_cur += floorf(a * gs + 0.5f);
		} else {
			meta_cur += fallback_meta;
			dev_cur += fallback_dev;
		}
	}
	if (meta_cur > meta_max) meta_max = meta_cur;
	if (dev_cur > dev_max) dev_max = dev_cur;

	if (lines == 1 && ls == 0.0f)
		lh = (float)line_height_idx(si) / g_scale;
	float layout_h = lh * (float)lines + ls * (float)(ls > 0.0f ? lines : lines - 1);
	float w = meta_max, h = layout_h;
	if (*utf8) {
		float raster_w = (float)(dev_max > 0.0 ? dev_max : 1.0) / gs;
		if (raster_w > w)
			w = raster_w;

		float device_height = ceilf(layout_h * gs);
		if (isfinite(device_height) && device_height >= 1.0f && device_height < (float)INT_MAX) {
			float raster_h = (lines == 1 && ls == 0.0f
			                  ? (float)line_height_idx(si) : device_height) / gs;
			if (raster_h > h)
				h = raster_h;
		}
	}
	if (out_w)
		*out_w = w;
	if (out_h)
		*out_h = h;
}

/* Composite a text run into one RGBA bitmap at DEVICE resolution.
 *
 * Why a bitmap instead of one quad per glyph: the atlas cells are cropped to the advance
 * so they tile exactly, but handing per-glyph UV rects to a GPU sampler still loses the
 * first/last column at fractional pivots (the device showed 业 as fragments while the
 * desktop software path -- which samples texel centres exactly -- drew it fine). Compositing
 * on the CPU removes the whole class: the run is copied pixel-for-pixel out of the atlas,
 * then drawn as ONE 1:1 quad, so both backends render identical pixels. */
static void compose_run(const char *utf8, int px, int stroke, float line_spacing, uint8_t **out_buf, int *out_w, int *out_h)
{
	*out_buf = NULL; *out_w = 0; *out_h = 0;
	if (!utf8 || !*utf8)
		return;
	int si = size_index_stroke(px, stroke);
	int req = dev_px(px);
	float k = glyph_scale(si, req);
	float gs = g_scale > 0.0001f ? g_scale : 1.0f;
	float lh = design_line_height(px, stroke, si);
	float ls = normalize_line_spacing(line_spacing, lh);
	int miss_adv = (int)floorf((float)g_sizes[si].px * 0.5f + 0.5f);

	/* M88: Single UTF-8 decode + glyph lookup pass computes lines, maxw, and caches glyph
	 * pointers for pass 2 (replacing 3 redundant decode+bsearch passes with 1). */
	const rf3_glyph_t *stack_g[256];
	const rf3_glyph_t **run_g = stack_g;
	size_t run_cap = 256, run_n = 0;
	int cur = 0, maxw = 0, lines = 1;
	const char *p = utf8;
	while (*p) {
		uint32_t cp = utf8_next(&p);
		const rf3_glyph_t *entry;
		if (text_newline(cp, &p)) {
			if (cur > maxw) maxw = cur;
			cur = 0;
			lines++;
			entry = &g_nl_sentinel;
		} else {
			entry = find_glyph(cp, si);
			cur += entry ? (int)floorf(adv_of(entry) * gs + 0.5f) : miss_adv;
		}
		if (run_n == run_cap) {
			size_t ncap = run_cap * 2;
			const rf3_glyph_t **nb = (run_g == stack_g)
				? (const rf3_glyph_t **)malloc(ncap * sizeof(*nb))
				: (const rf3_glyph_t **)realloc(run_g, ncap * sizeof(*nb));
			if (!nb) {
				if (run_g != stack_g) free(run_g);
				return;
			}
			if (run_g == stack_g) memcpy(nb, stack_g, run_n * sizeof(*nb));
			run_g = nb;
			run_cap = ncap;
		}
		run_g[run_n++] = entry;
	}
	if (cur > maxw) maxw = cur;

	if (lines == 1 && ls == 0.0f)
		lh = (float)line_height_idx(si) / g_scale;
	float layout_h = lh * (float)lines + ls * (float)(ls > 0.0f ? lines : lines - 1);
	float device_height = ceilf(layout_h * gs);
	if (!isfinite(device_height) || device_height < 1.0f || device_height >= (float)INT_MAX) {
		if (run_g != stack_g) free(run_g);
		return;
	}
	int bw = maxw > 0 ? maxw : 1;
	int bh = lines == 1 && ls == 0.0f ? line_height_idx(si) : (int)device_height;
	if ((size_t)bw > SIZE_MAX / 4 / (size_t)bh) {
		if (run_g != stack_g) free(run_g);
		return;
	}
	uint8_t *buf = (uint8_t *)calloc((size_t)bw * (size_t)bh, 4);
	if (!buf) {
		if (run_g != stack_g) free(run_g);
		return;
	}

	/* pass 2: blit cached glyph cells (zero UTF-8 decode or bsearch) */
	int pen = 0, line_top = 0, line_index = 0;
	for (size_t ri = 0; ri < run_n; ri++) {
		const rf3_glyph_t *g = run_g[ri];
		if (g == &g_nl_sentinel) {
			pen = 0;
			line_index++;
			/* Round absolute device positions, not each advance: 18 design px
			 * is 13.5 device px, requiring alternating 14/13 px gaps. */
			line_top = (int)floorf((float)line_index * (lh + ls) * gs + 0.5f);
			continue;
		}
		if (!g) {
			pen += miss_adv;
			continue;
		}
		if (g->w > 0 && g->h > 0) {
			int dx = pen + (int)floorf((float)g->xoff * k * gs + 0.5f);
			int dy = line_top + (int)floorf((float)g->yoff * k * gs + 0.5f);
			int sw = (int)floorf((float)g->w * k * gs + 0.5f);
			int sh = (int)floorf((float)g->h * k * gs + 0.5f);
			if (sw < 1) sw = 1;
			if (sh < 1) sh = 1;
			for (int y = 0; y < sh; y++) {
				int ty = dy + y;
				if (ty < 0 || ty >= bh)
					continue;
				int sy = (sh == g->h) ? g->y + y : g->y + (y * g->h) / sh;
				if (sy < 0 || sy >= g_atlas_h)
					continue;
				const uint8_t *src_row = &g_atlas_px[(size_t)sy * g_atlas_w * 4];
				uint8_t *dst_row = &buf[(size_t)ty * bw * 4];
				for (int x = 0; x < sw; x++) {
					int tx = dx + x;
					if (tx < 0 || tx >= bw)
						continue;
					int sx = (sw == g->w) ? g->x + x : g->x + (x * g->w) / sw;
					if (sx < 0 || sx >= g_atlas_w)
						continue;
					const uint8_t *src = src_row + (size_t)sx * 4;
					uint8_t *dst = dst_row + (size_t)tx * 4;
					uint32_t a = src[3];
					if (a == 0)
						continue;
					uint32_t dstr = dst[3];
					if (a == 255 || dstr == 0) {
						/* M88: Exact identity when opaque OR empty destination (99%+ of pixels),
						 * eliminating 4 software 32-bit divisions per anti-aliased glyph pixel. */
						dst[0] = src[0]; dst[1] = src[1]; dst[2] = src[2]; dst[3] = (uint8_t)a;
					} else {
						uint32_t outa = a + (dstr * (255 - a)) / 255;
						if (outa == 0)
							continue;
						for (int c = 0; c < 3; c++) {
							uint32_t v = ((uint32_t)src[c] * a * 255 + (uint32_t)dst[c] * dstr * (255 - a)) / (outa * 255);
							dst[c] = (uint8_t)(v > 255 ? 255 : v);
						}
						dst[3] = (uint8_t)outa;
					}
				}
			}
		}
		pen += (int)floorf(adv_of(g) * gs + 0.5f);
	}
	if (run_g != stack_g) free(run_g);
	*out_buf = buf;
	*out_w = bw;
	*out_h = bh;
}

/* M87: Raised from 48 -> 128. Character Menu + HUD display ~60-85 distinct text handles at
 * once; 48 caused 0% LRU hit rate across prepare_frame() + js_flush() (~60 mid-scene GXM
 * texture allocations and ~120 memblock map/unmap cycles per frame). MAX_TEX is 256 (M75). */
#define TEXTEX_SLOTS 128
static struct { int handle; int tex; uint32_t use; } g_tt[TEXTEX_SLOTS];
static uint32_t g_tt_use = 0;

/* Texture destruction must be DEFERRED: the renderer keeps per-texture draw ranges
 * that are only submitted in rf3r_end_frame, so destroying a texture between its
 * rf3r_quad and the end of the frame leaves a dangling pointer in the pending range
 * list -- observed as an Unhandled SIGSEGV one frame after opening the character
 * menu, whose ~60 distinct strings churn the slot pool. Textures queued here are
 * destroyed at the start of the next frame, after the previous frame was presented. */
/* M87: Raised from 128 -> 256 to match MAX_TEX=256 (M75) so a full-capacity frame can
 * never overflow g_tex_grave and leak GPU textures permanently. */
#define TEX_GRAVE_MAX 256
static int g_tex_grave[TEX_GRAVE_MAX];
static int g_tex_grave_n = 0;

static void tex_grave_push(int tex)
{
	if (tex <= 0)
		return;
	for (int i = 0; i < g_tex_grave_n; i++)
		if (g_tex_grave[i] == tex)
			return;
	if (g_tex_grave_n >= TEX_GRAVE_MAX) {
		/* Unreachable with the current 127-slot backends. If a future backend
		 * grows, leaking is safer than freeing a texture the GPU still reads. */
		rf3_log("font: deferred texture capacity exceeded; kept pending texture alive");
		return;
	}
	g_tex_grave[g_tex_grave_n++] = tex;
}

void rf3_font_begin_frame(void)
{
	for (int i = 0; i < g_tex_grave_n; i++)
		rf3r_texture_destroy(g_tex_grave[i]);
	g_tex_grave_n = 0;
}

static int text_tex_for(int handle, uint8_t *buf, int bw, int bh)
{
	if (handle <= 0)
		return rf3r_texture_create(buf, bw, bh, 0); /* uncached one-shot, queued to the grave below */
	if (g_handles && handle < FONT_HANDLES) {
		int hs = g_handles[handle].tt_slot - 1;
		if (hs >= 0 && hs < TEXTEX_SLOTS && g_tt[hs].handle == handle && g_tt[hs].tex) {
			g_tt[hs].use = ++g_tt_use;
			return g_tt[hs].tex;
		}
	}
	int slot = -1;
	for (int i = 0; i < TEXTEX_SLOTS; i++)
		if (!g_tt[i].tex) { slot = i; break; }
	if (slot < 0) {
		uint32_t oldest = 0xffffffffu;
		for (int i = 0; i < TEXTEX_SLOTS; i++)
			if (g_tt[i].use < oldest) { oldest = g_tt[i].use; slot = i; }
	}
	int tex = rf3r_texture_create(buf, bw, bh, 0);
	if (!tex)
		return 0; /* keep the victim live AND cached if allocation failed */
	int victim_h = g_tt[slot].handle;
	if (victim_h > 0 && victim_h < FONT_HANDLES && g_handles && g_handles[victim_h].tt_slot == slot + 1)
		g_handles[victim_h].tt_slot = 0;
	tex_grave_push(g_tt[slot].tex);
	g_tt[slot].handle = handle;
	g_tt[slot].tex = tex;
	g_tt[slot].use = ++g_tt_use;
	if (g_handles && handle < FONT_HANDLES)
		g_handles[handle].tt_slot = slot + 1;
	return tex;
}

static void text_tex_drop(int handle)
{
	if (g_handles && handle > 0 && handle < FONT_HANDLES) {
		int hs = g_handles[handle].tt_slot - 1;
		g_handles[handle].tt_slot = 0;
		if (hs >= 0 && hs < TEXTEX_SLOTS && g_tt[hs].handle == handle && g_tt[hs].tex) {
			tex_grave_push(g_tt[hs].tex);
			g_tt[hs].tex = 0;
			g_tt[hs].handle = 0;
			return;
		}
	}
	for (int i = 0; i < TEXTEX_SLOTS; i++)
		if (g_tt[i].handle == handle && g_tt[i].tex) {
			tex_grave_push(g_tt[i].tex);
			g_tt[i].tex = 0;
			g_tt[i].handle = 0;
		}
}

static void draw_composed(float x, float y, uint8_t *buf, int bw, int bh, int handle, uint32_t color)
{
	if (!buf)
		return;
	float gs = g_scale > 0.0001f ? g_scale : 1.0f;
	int tex = text_tex_for(handle, buf, bw, bh);
	if (!tex)
		return;
	float dx = floorf(x * gs + 0.5f) / gs;
	float dy = floorf(y * gs + 0.5f) / gs;
	rf3r_quad(tex, dx, dy, (float)bw / gs, (float)bh / gs, 0.0f, 0.0f, 1.0f, 1.0f, color);
	if (handle <= 0)
		tex_grave_push(tex); /* one-shot texture from the direct-draw path */
}

static void draw_run_stroke(float x, float y, const char *utf8, int px, int stroke, uint32_t color)
{
	uint8_t *buf;
	int bw, bh;
	compose_run(utf8, px, stroke, 0.0f, &buf, &bw, &bh);
	if (!buf)
		return;
	draw_composed(x, y, buf, bw, bh, -1, color);
	free(buf);
}

float rf3_text_draw(float x, float y, const char *utf8, int px, uint32_t color)
{
	if (!g_init || !utf8)
		return 0.0f;
	draw_run_stroke(x, y, utf8, px, 0, color);
	return rf3_text_measure(utf8, px);
}

void rf3_text_draw_stroke(float x, float y, const char *utf8, int px, int stroke, uint32_t color)
{
	if (!g_init || !utf8)
		return;
	draw_run_stroke(x, y, utf8, px, stroke, color);
}

/* --- interned handles: the HUD asks for the same strings every frame ---------------------- */

static uint32_t str_hash(const char *s, int px, int stroke, float line_spacing)
{
	uint32_t spacing_bits;
	memcpy(&spacing_bits, &line_spacing, sizeof spacing_bits);
	uint32_t h = (2166136261u ^ (uint32_t)px ^ ((uint32_t)stroke << 16) ^ spacing_bits) * 16777619u;
	while (*s) {
		h ^= (uint8_t)*s++;
		h *= 16777619u;
	}
	return h ? h : 1u;
}

int rf3_text_alloc_layout(const char *utf8, int px, int stroke, float line_spacing)
{
	if (!g_init || !utf8 || !ensure_handles())
		return 0;
	int si = size_index_stroke(px, stroke);
	line_spacing = normalize_line_spacing(line_spacing, design_line_height(px, stroke, si));
	uint32_t h = str_hash(utf8, px, stroke, line_spacing);
	if (g_ht_used > (FONT_HT_SIZE * 3) / 4)
		ht_rehash();
	uint32_t pos = h & FONT_HT_MASK;
	int first_tomb = -1;
	for (uint32_t step = 0; step < FONT_HT_SIZE; step++) {
		int16_t idx = g_ht[pos];
		if (idx == 0) break;
		if (idx < 0) {
			if (first_tomb < 0) first_tomb = (int)pos;
		} else {
			handle_t *e = &g_handles[idx];
			if (e->used && e->hash == h && e->px == px && e->stroke == stroke &&
			    e->line_spacing == line_spacing && strcmp(e->s ? e->s : "", utf8) == 0) {
				e->refs++;
				return idx;
			}
		}
		pos = (pos + 1u) & FONT_HT_MASK;
	}
	if (g_free_top <= 0)
		return 0;
	int free_slot = g_free_stk[g_free_top - 1];
	handle_t *e = &g_handles[free_slot];
	free(e->s);
	size_t n = strlen(utf8);
	e->s = (char *)malloc(n + 1);
	if (!e->s)
		return 0;
	g_free_top--;
	memcpy(e->s, utf8, n + 1);
	e->used = 1;
	e->refs = 1;
	e->px = px;
	e->stroke = stroke;
	e->line_spacing = line_spacing;
	e->hash = h;
	text_layout_t layout = layout_text(e->s, px, stroke, line_spacing);
	e->w = layout.w;
	e->h = layout.h;
	if (first_tomb >= 0) {
		g_ht[first_tomb] = (int16_t)free_slot;
	} else {
		g_ht[pos] = (int16_t)free_slot;
		g_ht_used++;
	}
	return free_slot;
}

int rf3_text_alloc_stroke(const char *utf8, int px, int stroke)
{
	return rf3_text_alloc_layout(utf8, px, stroke, 0.0f);
}

int rf3_text_alloc(const char *utf8, int px) { return rf3_text_alloc_layout(utf8, px, 0, 0.0f); }

void rf3_text_free(int handle)
{
	if (!g_handles || handle <= 0 || handle >= FONT_HANDLES)
		return;
	handle_t *e = &g_handles[handle];
	if (!e->used)
		return;
	if (--e->refs > 0)
		return;
	if (g_handles) {
		uint32_t pos = e->hash & FONT_HT_MASK;
		for (uint32_t step = 0; step < FONT_HT_SIZE; step++) {
			int16_t idx = g_ht[pos];
			if (idx == 0) break;
			if (idx == handle) {
				g_ht[pos] = -1; /* tombstone */
				break;
			}
			pos = (pos + 1u) & FONT_HT_MASK;
		}
	}
	text_tex_drop(handle);
	free(e->s);
	e->s = NULL;
	free(e->buf);
	e->buf = NULL;
	e->bw = e->bh = 0;
	e->used = 0;
	if (g_free_top < FONT_HANDLES)
		g_free_stk[g_free_top++] = (int16_t)handle;
}

static handle_t *get_handle(int handle)
{
	if (!g_handles || handle <= 0 || handle >= FONT_HANDLES)
		return NULL;
	handle_t *e = &g_handles[handle];
	return e->used ? e : NULL;
}

float rf3_text_width(int handle)
{
	handle_t *e = get_handle(handle);
	return e ? e->w : 0.0f;
}

float rf3_text_height(int handle)
{
	handle_t *e = get_handle(handle);
	return e ? e->h : 0.0f;
}

void rf3_text_prepare_handle(int handle)
{
	if (!g_init || handle <= 0)
		return;
	handle_t *e = get_handle(handle);
	if (!e || !e->s)
		return;
	/* M88: O(1) resident cache hit via handle->tt_slot. */
	int hs = e->tt_slot - 1;
	if (hs >= 0 && hs < TEXTEX_SLOTS && g_tt[hs].handle == handle && g_tt[hs].tex) {
		g_tt[hs].use = ++g_tt_use;
		return;
	}
	if (!e->buf) {
		compose_run(e->s, e->px, e->stroke, e->line_spacing, &e->buf, &e->bw, &e->bh);
		if (!e->buf)
			return;
	}
	(void)text_tex_for(handle, e->buf, e->bw, e->bh);
}

void rf3_text_draw_handle(int handle, float x, float y, uint32_t color)
{
	handle_t *e = get_handle(handle);
	if (!e || !e->s)
		return;
	if (!e->buf) {
		compose_run(e->s, e->px, e->stroke, e->line_spacing, &e->buf, &e->bw, &e->bh);
		if (!e->buf)
			return;
	}
	draw_composed(x, y, e->buf, e->bw, e->bh, handle, color);
}
