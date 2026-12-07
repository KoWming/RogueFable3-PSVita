// render_vita2d.c -- PS Vita renderer on top of vita2d (GXM with prebuilt shaders).
//
// vita2d ships its shader binaries inside libvita2d.a, so unlike vitaGL this path never
// needs Sony's libshacccg.suprx: it runs on a plain HENkaku Vita and inside Vita3K.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

#include <psp2/display.h>
#include <psp2/gxm.h>
#ifdef __vita__
#include <psp2/appmgr.h>
#include <psp2/kernel/sysmem.h>
#include <psp2/kernel/threadmgr.h>
#endif
#include <vita2d.h>

#include "rf3_runtime.h"
#include "rf3_profile.h"

#define MAX_TEX 256
/* 3072 vertices is below vita2d's 65536-entry u16 linear-index limit. */
#define BATCH_QUADS 512
#define HELPER_POOL_BYTES 128u /* 80-byte vertices + 16-byte tint + alignment/slack */

#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
/* M88: 4-frame rotating GPU-mapped vertex ring buffer (4 x 256 KiB = 1 MiB).
 * vita2d uses 3 display buffers with DISPLAY_MAX_PENDING_SWAPS = 2, so at most
 * 2 prior frames can be in-flight in GXM when rf3r_begin_frame() runs; a 4-slot
 * ring keeps 2 full frames of safety margin without per-frame sceGxmFinish(). */
#define VTX_RING_SLOTS 4u
#define VTX_RING_SLICE (256u * 1024u)
#define VTX_RING_TOTAL (VTX_RING_SLOTS * VTX_RING_SLICE)
/* M89: 4-slot ring backing for dynamically updated textures (e.g. minimap during Auto-Explore)
 * and deferred safe free queue backed by SceGxmNotification hardware fragment completion. */
#define TEX_RING_MAX 4
#define DEFERRED_FREE_MAX 64
#endif

typedef struct {
	/* Exact arguments to the reference helper, NOT a GPU vertex buffer. */
	float x, y, tx, ty, tw, th, xs, ys;
} quad_part_t;

typedef struct {
	int used, w, h;
	int gen;
	int linear;
	vita2d_texture *t;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	vita2d_texture *ring[TEX_RING_MAX];
	uint32_t ring_used[TEX_RING_MAX];
	void *ring_map_base[TEX_RING_MAX];
	size_t ring_map_size[TEX_RING_MAX];
	uint8_t ring_mapped[TEX_RING_MAX];
	int ring_idx;
#endif
} tex_t;

static struct {
	float vs, vox, voy;
	int w, h;
	int clip_on, stencil_dirty, clip_x0, clip_y0, clip_x1, clip_y1;
	int blend_add;
	tex_t tex[MAX_TEX];
	int draws;
	int in_frame;
	int batching, batch_frame, pool_pending, vblank;
	int batch_count, batch_id;
	uint32_t batch_color;
	quad_part_t pending[BATCH_QUADS];
	int batch_calls, batch_quads, batch_fallbacks, batch_alloc_failures;
	int batch_pool_restarts, batch_pool_waits;
	long bytes;
} R;

/* Round-robin vertex ring: GPU-visible memory we own, independent of vita2d's per-frame pool. */
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
static struct {
#ifdef __vita__
	SceUID uid;
#endif
	uint8_t *base;
	unsigned int slot;
	unsigned int used;
	int mapped;
} g_vtx_ring;

static int g_gxm_prog = 0; /* 0 = unknown/clear, 1 = textureTint, 2 = color */
static const vita2d_texture *g_gxm_last_tex = NULL;
static uint32_t g_gxm_last_tint = 0;
static int g_gxm_tint_valid = 0;
static int g_gxm_back_poly_set = 0;
/* M89: Non-blocking GPU fragment completion via SceGxmNotification + deferred texture free queue. */
static volatile unsigned int *g_gxm_notif = NULL;
static struct {
	vita2d_texture *t;
	uint32_t used_serial;
} g_deferred_free[DEFERRED_FREE_MAX];
static int g_deferred_free_n = 0;

static void gxm_notif_init(void)
{
	volatile unsigned int *reg = sceGxmGetNotificationRegion();
	g_gxm_notif = reg ? &reg[64] : NULL;
	if (g_gxm_notif) *g_gxm_notif = rf3p_resources()->completed;
}

static void gxm_poll_completed(void)
{
	if (!g_gxm_notif) return;
	uint32_t done = (uint32_t)(*g_gxm_notif);
	const rf3p_resource_stats_t *rs = rf3p_resources();
	if (done > rs->completed && done <= rs->submitted)
		rf3p_render_completed_to(done);
}

static void gxm_drain_deferred_frees(int force_all)
{
	if (!g_deferred_free_n) return;
	uint32_t done = rf3p_resources()->completed;
	int keep = 0;
	for (int i = 0; i < g_deferred_free_n; i++) {
		if (force_all || g_deferred_free[i].used_serial <= done) {
			if (g_deferred_free[i].t) vita2d_free_texture(g_deferred_free[i].t);
		} else {
			g_deferred_free[keep++] = g_deferred_free[i];
		}
	}
	g_deferred_free_n = keep;
}

static void gxm_reset_state_cache(void)
{
	g_gxm_prog = 0;
	g_gxm_last_tex = NULL;
	g_gxm_tint_valid = 0;
	g_gxm_back_poly_set = 0;
}

static void vtx_ring_init(void)
{
	if (g_vtx_ring.base) return;
#ifdef __vita__
	SceUID uid = sceKernelAllocMemBlock("rf3_vtx_ring", SCE_KERNEL_MEMBLOCK_TYPE_USER_RW,
	                                    VTX_RING_TOTAL, NULL);
	if (uid < 0) return;
	void *base = NULL;
	if (sceKernelGetMemBlockBase(uid, &base) < 0 || !base) {
		sceKernelFreeMemBlock(uid);
		return;
	}
	if (sceGxmMapMemory(base, VTX_RING_TOTAL, SCE_GXM_MEMORY_ATTRIB_READ) < 0) {
		sceKernelFreeMemBlock(uid);
		return;
	}
	g_vtx_ring.uid = uid;
	g_vtx_ring.base = (uint8_t *)base;
	g_vtx_ring.slot = 0;
	g_vtx_ring.used = 0;
	g_vtx_ring.mapped = 1;
#else
	uint8_t *base = (uint8_t *)calloc(1, VTX_RING_TOTAL);
	if (!base) return;
	if (sceGxmMapMemory(base, VTX_RING_TOTAL, SCE_GXM_MEMORY_ATTRIB_READ) < 0) {
		free(base);
		return;
	}
	g_vtx_ring.base = base;
	g_vtx_ring.slot = 0;
	g_vtx_ring.used = 0;
	g_vtx_ring.mapped = 1;
#endif
}

static void vtx_ring_shutdown(void)
{
	if (!g_vtx_ring.base) return;
	if (g_vtx_ring.mapped) {
		sceGxmUnmapMemory(g_vtx_ring.base);
		g_vtx_ring.mapped = 0;
	}
#ifdef __vita__
	if (g_vtx_ring.uid >= 0) {
		sceKernelFreeMemBlock(g_vtx_ring.uid);
		g_vtx_ring.uid = -1;
	}
#else
	free(g_vtx_ring.base);
#endif
	g_vtx_ring.base = NULL;
	g_vtx_ring.slot = 0;
	g_vtx_ring.used = 0;
}

static void *vtx_ring_alloc(unsigned int bytes, unsigned int align)
{
	if (!g_vtx_ring.mapped || !g_vtx_ring.base) return NULL;
	unsigned int mask = align - 1u;
	unsigned int off = (g_vtx_ring.used + mask) & ~mask;
	if (off > VTX_RING_SLICE || bytes > VTX_RING_SLICE - off) return NULL;
	g_vtx_ring.used = off + bytes;
	return g_vtx_ring.base + g_vtx_ring.slot * VTX_RING_SLICE + off;
}
#endif

// rf3 colors are 0xAARRGGBB; vita2d wants 0xAABBGGRR.
static uint32_t to_v2d(uint32_t c)
{
	uint32_t a = (c >> 24) & 0xff, r = (c >> 16) & 0xff, g = (c >> 8) & 0xff, b = c & 0xff;
	return (a << 24) | (b << 16) | (g << 8) | r;
}

// Under R.blend_add, libvita2d uses (ONE, ONE) so solid color vertices must
// premultiply RGB by alpha to match render_sw.c and upstream additive fade.
static uint32_t to_v2d_premul_if_add(uint32_t c)
{
	uint32_t a = (c >> 24) & 0xff, r = (c >> 16) & 0xff, g = (c >> 8) & 0xff, b = c & 0xff;
	if (R.blend_add) {
		r = (r * a + 127u) / 255u;
		g = (g * a + 127u) / 255u;
		b = (b * a + 127u) / 255u;
	}
	return (a << 24) | (b << 16) | (g << 8) | r;
}

void rf3r_init(int w, int h)
{
	R.w = w;
	R.h = h;
	R.batching = 0; /* Reference remains the release default until target validation. */
	R.batch_count = R.pool_pending = 0;
	R.clip_on = R.stencil_dirty = 0;
	R.blend_add = 0;
	R.vs = 1.0f;
	R.vox = R.voy = 0.0f;
	// 1 MiB temp pool instead of vita2d's default 53344 B. Every draw_texture* call takes
	// 80 B verts + 16 B tint from that pool, so the default caps a frame at ~555 draws and
	// vita2d_pool_memalign then silently returns NULL -- menu/title frames measured 651 draws
	// lost their tail. 1 MiB = ~5500 draws/frame, far above anything the game emits.
	vita2d_init_advanced(1u << 20);
	// vblank wait ON. It was 0 to keep headless runs fast, but that lets the swap land mid-scanout:
	// on a slow renderer (Vita3K+OpenGL software GL runs this at ~6 fps) the user sees the top of one
	// frame composited over the bottom of the next -- horizontal stripes plus black bands wherever the
	// new frame had been cleared but not yet drawn (reported as "黑条" during map panning, and tearing
	// on the OpenGL backend). Real hardware needs this too: without it the Vita LCD tears the same way.
	// Keep the accepted 60 Hz presentation path; CPU phase logs account for any wait.
	vita2d_set_vblank_wait(1);
	R.vblank = 1;
	// The game's art is 20 px pixel art drawn at 2x; point sampling keeps it crisp.
	// Textures go to LPDDR2 (USER_RW) rather than CDRAM: the atlas + all game art is ~45 MiB and
	// CDRAM is only 112 MiB shared with the display surface, so a big allocation there showed up
	// as corrupted texture reads inside the emulator.
	vita2d_texture_set_alloc_memblock_type(SCE_KERNEL_MEMBLOCK_TYPE_USER_RW);
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	gxm_reset_state_cache();
	vtx_ring_init();
	gxm_notif_init();
	g_deferred_free_n = 0;
	vita2d_set_blend_mode_add(0);
#endif

}

void rf3r_ortho(int w, int h)
{
	R.w = w;
	R.h = h;
}

int rf3r_wait_for_gpu(void)
{
	if (R.in_frame) return 0; /* Finish cannot complete an unsubmitted open scene. */
	int phase = rf3p_current_phase();
	rf3p_mark(RF3P_GPU_WAIT);
	double start = rf3_now_ms();
	vita2d_wait_rendering_done();
	rf3p_render_completed();
	R.pool_pending = 0;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	gxm_drain_deferred_frees(1);
#endif
	rf3p_sync_wait(rf3_now_ms() - start);
	rf3p_mark(phase);
	return 1;
}

/* Default safety boundary: only a texture last used after the observed completion
 * needs a wait before mapped-data rewrite/free. A single wait covers all previously
 * submitted uses, not one wait per quad or per texture. Unchanged frames add none.
 * The command walk now uploads dirty bitmaps before begin_frame. Never pretend an
 * open scene's pending use was completed; refuse that invalid mutation instead. */
static int sync_resource(int id)
{
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	gxm_poll_completed();
#endif
	if (!rf3p_resource_pending(id)) return 1;
	if (R.in_frame) {
		rf3_log("renderer: refused pending texture mutation inside open scene id=%d", id);
		return 0;
	}
	return rf3r_wait_for_gpu();
}

void rf3r_shutdown(void)
{
	/* An exceptional caller may exit between begin/end. Close that scene without
	 * presenting a partial frame, then observe completion before releasing data. */
	rf3r_abort_frame();
	if (!rf3r_wait_for_gpu()) {
		rf3_log("renderer: shutdown deferred because GPU completion was not observed");
		return;
	}
	for (int i = 0; i < MAX_TEX; i++)
		if (R.tex[i].used) {
			rf3p_texture_destroyed((R.tex[i].gen << 8) | i);
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
			for (int k = 0; k < TEX_RING_MAX; k++) {
				if (R.tex[i].ring[k]) {
					vita2d_free_texture(R.tex[i].ring[k]);
					R.tex[i].ring[k] = NULL;
				}
				R.tex[i].ring_used[k] = 0;
				R.tex[i].ring_map_base[k] = NULL;
				R.tex[i].ring_map_size[k] = 0;
				R.tex[i].ring_mapped[k] = 0;
			}
			R.tex[i].t = NULL;
			R.tex[i].ring_idx = 0;
#else
			vita2d_free_texture(R.tex[i].t);
			R.tex[i].t = NULL;
#endif
			R.tex[i].used = 0;
		}
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	gxm_drain_deferred_frees(1);
	g_gxm_notif = NULL;
	R.blend_add = 0;
	vita2d_set_blend_mode_add(0);
	gxm_reset_state_cache();
	vtx_ring_shutdown();
#endif
	vita2d_fini();
}


/* Texture ids are (generation << 8) | slot so a released id is never handed out again. The shim
 * caches texture sizes by id and BitmapData sprites keep the id they were born with; recycling a
 * slot used to repoint old sprites at a different image (the minimap then sampled the wrong part
 * of another atlas and rendered black). */
static int g_tex_gen = 1;

static int next_tex_gen(int slot)
{
	/* Keep (gen << 8) | slot strictly positive in 32-bit signed int (1..0x7fffff). */
	int g = g_tex_gen++;
	if (g_tex_gen > 0x7fffff || g_tex_gen <= 0)
		g_tex_gen = 1;
	if (g == R.tex[slot].gen) {
		g = g_tex_gen++;
		if (g_tex_gen > 0x7fffff || g_tex_gen <= 0)
			g_tex_gen = 1;
	}
	return g;
}

#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
static void tex_record_mapping(tex_t *tx, int k, vita2d_texture *rt)
{
	void *datap = rt ? vita2d_texture_get_datap(rt) : NULL;
	if (!datap || tx->h <= 0) {
		tx->ring_map_base[k] = NULL;
		tx->ring_map_size[k] = 0;
		tx->ring_mapped[k] = 0;
		return;
	}
	void *mbase = datap;
	size_t msize = (size_t)vita2d_texture_get_stride(rt) * (size_t)tx->h;
#ifdef __vita__
	SceKernelMemBlockInfo info;
	memset(&info, 0, sizeof info);
	info.size = sizeof info;
	if (sceKernelGetMemBlockInfoByAddr(datap, &info) >= 0 && info.mappedBase && info.mappedSize) {
		mbase = info.mappedBase;
		msize = (size_t)info.mappedSize;
	} else {
		msize = (msize + 4095u) & ~(size_t)4095u;
	}
#endif
	tx->ring_map_base[k] = mbase;
	tx->ring_map_size[k] = msize;
	tx->ring_mapped[k] = 1;
}
#endif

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
	if (!rgba || w <= 0 || h <= 0) {
		rf3p_texture_failed();
		return 0;
	}
	static int midscene_warns = 0;
	if (R.in_frame && ++midscene_warns <= 8)
		rf3_log("renderer: warning texture_create inside open scene (%dx%d)", w, h);
	for (int i = 1; i < MAX_TEX; i++) {
		if (R.tex[i].used)
			continue;
		vita2d_texture *t = vita2d_create_empty_texture_format(
		    (unsigned)w, (unsigned)h, SCE_GXM_TEXTURE_FORMAT_U8U8U8U8_ABGR);
		if (!t) {
			rf3p_texture_failed();
			return 0;
		}
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
		/* M87: Installed libvita2d.a allocates vita2d_texture with malloc(100) without
		 * zeroing gxm_rtgt (+24) or depth_UID (+96), while vita2d_free_texture() passes
		 * non-zero values to sceGxmDestroyRenderTarget() / gpu_free(). Always clear both. */
		t->gxm_rtgt = NULL;
		t->depth_UID = 0;
#endif
		{
			// this vitasdk's vita2d has no set_data(); copy row by row into the mapped texture
			const uint8_t *src = rgba;
			uint8_t *base = (uint8_t *)vita2d_texture_get_datap(t);
			unsigned int stride = vita2d_texture_get_stride(t);
			if (stride == (unsigned int)w * 4u) {
				memcpy(base, src, (size_t)w * (size_t)h * 4u);
			} else {
				for (int y = 0; y < h; y++) {
					memcpy(base + (size_t)y * stride, src, (size_t)w * 4u);
					src += (size_t)w * 4u;
				}
			}
		}
		vita2d_texture_set_filters(t, linear ? SCE_GXM_TEXTURE_FILTER_LINEAR : SCE_GXM_TEXTURE_FILTER_POINT,
		                           linear ? SCE_GXM_TEXTURE_FILTER_LINEAR : SCE_GXM_TEXTURE_FILTER_POINT);
		R.tex[i].used = 1;
		R.tex[i].w = w;
		R.tex[i].h = h;
		R.tex[i].linear = linear;
		R.tex[i].t = t;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
		R.tex[i].ring[0] = t;
		R.tex[i].ring_used[0] = 0;
		tex_record_mapping(&R.tex[i], 0, t);
		for (int k = 1; k < TEX_RING_MAX; k++) {
			R.tex[i].ring[k] = NULL;
			R.tex[i].ring_used[k] = 0;
			R.tex[i].ring_map_base[k] = NULL;
			R.tex[i].ring_map_size[k] = 0;
			R.tex[i].ring_mapped[k] = 0;
		}
		R.tex[i].ring_idx = 0;
#endif
		R.bytes += (long)w * h * 4;
		R.tex[i].gen = next_tex_gen(i);
		rf3_log("tex %d: %dx%d (%ld KiB, total %ld KiB)", i, w, h, (long)w * h * 4 / 1024, R.bytes / 1024);
		int id = (R.tex[i].gen << 8) | i;
		rf3p_texture_created(id, w, h, (size_t)vita2d_texture_get_stride(t) * h, vita2d_texture_get_datap(t));
		return id;
	}
	rf3p_texture_failed();
	return 0;
}

#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
/* M89: Acquire an idle backing texture for update without blocking on sceGxmFinish().
 * Returns 0 = refused/failed, 1 = active backing is idle (update in-place, sync path),
 * 2 = switched to a different idle/new ring backing (caller writes pixels + async profile). */
static int tex_ring_acquire_for_update(tex_t *tx, int id, int full_overwrite)
{
	gxm_poll_completed();
	uint32_t done = rf3p_resources()->completed;
	int cur = tx->ring_idx;
	if (tx->ring_used[cur] <= done)
		return 1;
	if (R.in_frame) {
		rf3_log("renderer: refused pending texture mutation inside open scene id=%d", id);
		return 0;
	}
	int pick = -1;
	for (int k = 0; k < TEX_RING_MAX; k++) {
		if (tx->ring[k] && tx->ring_used[k] <= done) { pick = k; break; }
	}
	if (pick < 0) {
		for (int k = 0; k < TEX_RING_MAX; k++) {
			if (!tx->ring[k]) {
				vita2d_texture *nt = vita2d_create_empty_texture_format(
				    (unsigned)tx->w, (unsigned)tx->h, SCE_GXM_TEXTURE_FORMAT_U8U8U8U8_ABGR);
				if (!nt) break;
				nt->gxm_rtgt = NULL;
				nt->depth_UID = 0;
				vita2d_texture_set_filters(nt,
				    tx->linear ? SCE_GXM_TEXTURE_FILTER_LINEAR : SCE_GXM_TEXTURE_FILTER_POINT,
				    tx->linear ? SCE_GXM_TEXTURE_FILTER_LINEAR : SCE_GXM_TEXTURE_FILTER_POINT);
				tx->ring[k] = nt;
				tx->ring_used[k] = 0;
				tex_record_mapping(tx, k, nt);
				pick = k;
				break;
			}
		}
	}
	if (pick >= 0) {
		if (!full_overwrite && pick != cur) {
			/* Copy untouched rows from the GPU-read-only previous backing (read-read safe). */
			const uint8_t *old_base = (const uint8_t *)vita2d_texture_get_datap(tx->ring[cur]);
			uint8_t *new_base = (uint8_t *)vita2d_texture_get_datap(tx->ring[pick]);
			unsigned int old_stride = vita2d_texture_get_stride(tx->ring[cur]);
			unsigned int new_stride = vita2d_texture_get_stride(tx->ring[pick]);
			if (old_stride == new_stride) {
				memcpy(new_base, old_base, (size_t)old_stride * (size_t)tx->h);
			} else {
				size_t row_b = (size_t)tx->w * 4u;
				for (int ry = 0; ry < tx->h; ry++)
					memcpy(new_base + (size_t)ry * new_stride, old_base + (size_t)ry * old_stride, row_b);
			}
		}
		tx->ring_idx = pick;
		tx->t = tx->ring[pick];
		tx->ring_used[pick] = 0;
		return 2;
	}
	return sync_resource(id) ? 1 : 0;
}
#endif

void rf3r_texture_update(int tex, const uint8_t *rgba)
{
	int id = tex;
	tex = tex_slot(tex);
	if (!tex || !R.tex[tex].t || !rgba) { rf3p_texture_invalid(); return; }
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	int acq = tex_ring_acquire_for_update(&R.tex[tex], id, 1);
	if (!acq) return;
	if (acq == 2) rf3p_texture_updated_async(id);
	else rf3p_texture_updated(id);
#else
	if (!sync_resource(id)) return;
	rf3p_texture_updated(id);
#endif
	int w = R.tex[tex].w, h = R.tex[tex].h;
	const uint8_t *src = rgba;
	uint8_t *base = (uint8_t *)vita2d_texture_get_datap(R.tex[tex].t);
	unsigned int stride = vita2d_texture_get_stride(R.tex[tex].t);
	if (stride == (unsigned int)w * 4u) {
		memcpy(base, src, (size_t)w * (size_t)h * 4u);
	} else {
		for (int y = 0; y < h; y++) {
			memcpy(base + (size_t)y * stride, src, (size_t)w * 4u);
			src += (size_t)w * 4u;
		}
	}
}

void rf3r_texture_update_region(int tex, const uint8_t *rgba, int y, int h)
{
	int id = tex;
	tex = tex_slot(tex);
	if (!tex || !R.tex[tex].t || !rgba) { rf3p_texture_invalid(); return; }
	if (y < 0) { h += y; y = 0; }
	if (h <= 0 || y + h > R.tex[tex].h) { /* out of bounds: full update is the safe path */
		rf3r_texture_update(id, rgba);
		return;
	}
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	int acq = tex_ring_acquire_for_update(&R.tex[tex], id, 0);
	if (!acq) return;
	if (acq == 2) rf3p_texture_updated_async(id);
	else rf3p_texture_updated(id);
#else
	if (!sync_resource(id)) return;
	rf3p_texture_updated(id);
#endif
	int w = R.tex[tex].w;
	const uint8_t *src = rgba;
	uint8_t *base = (uint8_t *)vita2d_texture_get_datap(R.tex[tex].t);
	unsigned int stride = vita2d_texture_get_stride(R.tex[tex].t);
	if (stride == (unsigned int)w * 4u) {
		memcpy(base + (size_t)y * stride, src, (size_t)w * (size_t)h * 4u);
	} else {
		for (int r = y; r < y + h; r++) {
			memcpy(base + (size_t)r * stride, src, (size_t)w * 4u);
			src += (size_t)w * 4u;
		}
	}
}

void rf3r_texture_destroy(int tex)
{
	int id = tex;
	tex = tex_slot(tex);
	if (tex) {
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
		gxm_poll_completed();
		gxm_drain_deferred_frees(0);
		uint32_t done = rf3p_resources()->completed;
		int in_flight = 0;
		for (int k = 0; k < TEX_RING_MAX; k++) {
			if (R.tex[tex].ring[k] && R.tex[tex].ring_used[k] > done) in_flight++;
		}
		if (in_flight > 0 && !R.in_frame && g_gxm_notif && g_deferred_free_n + in_flight <= DEFERRED_FREE_MAX) {
			for (int k = 0; k < TEX_RING_MAX; k++) {
				vita2d_texture *rt = R.tex[tex].ring[k];
				if (!rt) continue;
				if (R.tex[tex].ring_used[k] > done) {
					g_deferred_free[g_deferred_free_n].t = rt;
					g_deferred_free[g_deferred_free_n].used_serial = R.tex[tex].ring_used[k];
					g_deferred_free_n++;
				} else {
					vita2d_free_texture(rt);
				}
				R.tex[tex].ring[k] = NULL;
				R.tex[tex].ring_used[k] = 0;
				R.tex[tex].ring_map_base[k] = NULL;
				R.tex[tex].ring_map_size[k] = 0;
				R.tex[tex].ring_mapped[k] = 0;
			}
			rf3p_texture_destroyed_deferred(id);
			R.bytes -= (long)R.tex[tex].w * R.tex[tex].h * 4;
			R.tex[tex].used = 0;
			R.tex[tex].t = NULL;
			R.tex[tex].ring_idx = 0;
			return;
		}
		if (in_flight > 0 && !sync_resource(id)) return;
		rf3p_texture_destroyed(id);
		R.bytes -= (long)R.tex[tex].w * R.tex[tex].h * 4;
		for (int k = 0; k < TEX_RING_MAX; k++) {
			if (R.tex[tex].ring[k]) {
				vita2d_free_texture(R.tex[tex].ring[k]);
				R.tex[tex].ring[k] = NULL;
			}
			R.tex[tex].ring_used[k] = 0;
			R.tex[tex].ring_map_base[k] = NULL;
			R.tex[tex].ring_map_size[k] = 0;
			R.tex[tex].ring_mapped[k] = 0;
		}
		R.tex[tex].used = 0;
		R.tex[tex].t = NULL;
		R.tex[tex].ring_idx = 0;
#else
		if (!sync_resource(id)) return;
		rf3p_texture_destroyed(id);
		R.bytes -= (long)R.tex[tex].w * R.tex[tex].h * 4;
		vita2d_free_texture(R.tex[tex].t);
		R.tex[tex].used = 0;
		R.tex[tex].t = NULL;
#endif
	}
}

/* M44: merge only adjacent unrotated quads with the SAME generation-bearing
 * texture id AND tint. No sorting, per-vertex tint, or raw-GXM backend is used.
 * CPU staging retains the original helper arguments for an allocation fallback.
 * Only fresh vita2d_pool_memalign blocks are ever passed to the GPU; once drawn,
 * no block is written again until completion has been observed before pool reset. */
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
static int g_gxm_scene_open = 0;
#endif

/* M71: exact viewport clipping uses stencil rather than tile-granular region
 * clipping. Never call vita2d's unchecked clipping rectangle draw helpers. */
static void stencil_test71(int enabled)
{
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
 SceGxmContext *ctx = vita2d_get_context();
 if (!ctx) return;
 sceGxmSetFrontStencilRef(ctx,1); sceGxmSetBackStencilRef(ctx,1);
 SceGxmStencilFunc f = enabled ? SCE_GXM_STENCIL_FUNC_EQUAL : SCE_GXM_STENCIL_FUNC_ALWAYS;
 sceGxmSetFrontStencilFunc(ctx,f,SCE_GXM_STENCIL_OP_KEEP,SCE_GXM_STENCIL_OP_KEEP,SCE_GXM_STENCIL_OP_KEEP,255,0);
 sceGxmSetBackStencilFunc(ctx,f,SCE_GXM_STENCIL_OP_KEEP,SCE_GXM_STENCIL_OP_KEEP,SCE_GXM_STENCIL_OP_KEEP,255,0);
#else
 (void)enabled; /* Non-GXM host tests do not simulate stencil rasterization. */
#endif
}

static int helper_pool_space(void)
{
	if (vita2d_pool_free_space() >= HELPER_POOL_BYTES) return 1;
	/* Exceptional pool exhaustion: submit the prefix, observe completion, then
	 * continue on the SAME backbuffer. Do not clear or swap. start_drawing does
	 * not reset the projection, depth state, or pixel contents in installed vita2d.
	 * Each segment has its own M43 serial; replay re-marks use in the new segment. */
	vita2d_end_drawing();
	rf3p_render_submitted();
	R.in_frame = 0;
	rf3r_wait_for_gpu();
	R.batch_pool_waits++;
	R.batch_pool_restarts++;
	rf3p_render_begin();
	vita2d_start_drawing();
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	if (!g_gxm_scene_open) {
		vita2d_end_drawing();
		rf3p_render_submitted();
		R.in_frame = 0;
		R.pool_pending = 1;
		return 0;
	}
#endif
	R.in_frame = 1;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	gxm_reset_state_cache();
#endif
	/* Segments reuse the same depth/stencil surface; restore its test after begin. */
	if (R.clip_on) stencil_test71(1);
	if (vita2d_pool_free_space() >= HELPER_POOL_BYTES) return 1;
	rf3_log("renderer: fresh vita2d pool cannot fit a reference draw; frame aborted without present");
	rf3r_abort_frame();
	return 0;
}

#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
/* M50/M58: Checked GXM scene lifecycle & draw helpers.
 * Real-hardware dumps (M49 psp2core & M57 gxm_errors.txt) proved libvita2d ignores the
 * return values of sceGxmBeginScene, sceGxmEndScene, sceGxmDisplayQueueAddEntry, and all
 * sceGxmReserve*DefaultUniformBuffer calls. When sceGxmBeginScene fails, vita2d still sets
 * drawing=1 and vita2d_clear_screen/draw_rectangle/draw_texture write uniforms through
 * uninitialized stack pointers (M49 0x30004 Data Abort or M57 permanent 0x805B0006 freeze).
 * We wrap BeginScene/EndScene/DisplayQueueAddEntry via -Wl,--wrap to check every return
 * code, drain+retry on transient failures, skip clear/draws if scene did not open, and
 * route all quad/rect/rotated draws through checked GXM helpers. */
extern SceGxmVertexProgram *_vita2d_colorVertexProgram;
extern SceGxmFragmentProgram *_vita2d_colorFragmentProgram;
extern const SceGxmProgramParameter *_vita2d_colorWvpParam;
extern SceGxmVertexProgram *_vita2d_textureVertexProgram;
extern SceGxmFragmentProgram *_vita2d_textureTintFragmentProgram;
extern const SceGxmProgramParameter *_vita2d_textureWvpParam;
extern const SceGxmProgramParameter *_vita2d_textureTintColorParam;
extern float _vita2d_ortho_matrix[16];

extern int __real_sceGxmBeginScene(SceGxmContext *context, unsigned int flags,
                                   const SceGxmRenderTarget *renderTarget,
                                   const SceGxmValidRegion *validRegion,
                                   SceGxmSyncObject *vertexSyncObject,
                                   SceGxmSyncObject *fragmentSyncObject,
                                   const SceGxmColorSurface *colorSurface,
                                   const SceGxmDepthStencilSurface *depthStencil);
extern int __real_sceGxmEndScene(SceGxmContext *context,
                                 const SceGxmNotification *vertexNotification,
                                 const SceGxmNotification *fragmentNotification);
extern int __real_sceGxmDisplayQueueAddEntry(SceGxmSyncObject *oldBuffer,
                                             SceGxmSyncObject *newBuffer,
                                             const void *callbackData);

static int g_last_begin_err = 0;
static int g_last_end_err = 0;
static int g_last_swap_err = 0;
static int g_gxm_begin_recoveries = 0;
static int g_gxm_swap_recoveries = 0;
static int g_gxm_failures = 0;
static char g_gxm_log[4096];
static size_t g_gxm_log_len = 0;

/* M86: a wedged GXM driver returns SCE_GXM_ERROR_DRIVER from every beginScene forever, so the
 * picture freezes while the simulation (audio, input, JS) keeps running. Count the streak and
 * rebuild the GXM context once it persists. */
static int g_gxm_fail_streak = 0;
static int g_gxm_restarts = 0;
static int g_gxm_restart_failures = 0;
static int g_gxm_bg_paused = 0;
static int g_gxm_had_rejected_scene = 0;
static int g_gxm_resume_refresh = 0;
#ifdef RF3_VITA2D_GXM_WRAP_TEST
static int g_test_ui_overlaid = 0;
void rf3r_test_set_ui_overlaid(int overlaid) { g_test_ui_overlaid = overlaid != 0; }
#endif
#define RF3_GXM_RESTART_STREAK 30

static int vita_poll_system_ui(void)
{
#ifdef __vita__
	SceAppMgrAppState st;
	memset(&st, 0, sizeof st);
	if (_sceAppMgrGetAppState(&st, sizeof st, 0) >= 0) {
		for (uint32_t i = 0; i < st.systemEventNum && i < 8u; i++) {
			SceAppMgrSystemEvent ev;
			memset(&ev, 0, sizeof ev);
			if (sceAppMgrReceiveSystemEvent(&ev) < 0) break;
			if (ev.systemEvent == SCE_APPMGR_SYSTEMEVENT_ON_RESUME)
				g_gxm_had_rejected_scene = 1;
		}
		return st.isSystemUiOverlaid != 0;
	}
	return 0;
#elif defined(RF3_VITA2D_GXM_WRAP_TEST)
	return g_test_ui_overlaid;
#else
	return 0;
#endif
}

static void gxm_log_append(const char *text)
{
	size_t n = strlen(text);
	if (g_gxm_log_len + n < sizeof g_gxm_log) {
		memcpy(g_gxm_log + g_gxm_log_len, text, n);
		g_gxm_log_len += n;
#ifdef __vita__
		rf3_write_file("ux0:data/RogueFable3/gxm_errors.txt", g_gxm_log, g_gxm_log_len);
#endif
	}
}

static void gxm_record_error(const char *where, int err, const char *note)
{
	g_gxm_failures++;
	if (g_gxm_failures <= 8 || g_gxm_failures % 300 == 0) {
		unsigned int free_main_kib = 0, free_cdram_kib = 0;
#ifdef __vita__
		SceKernelFreeMemorySizeInfo info;
		memset(&info, 0, sizeof info);
		info.size = sizeof info;
		if (sceKernelGetFreeMemorySize(&info) >= 0) {
			free_main_kib = (unsigned int)(info.size_user / 1024);
			free_cdram_kib = (unsigned int)(info.size_cdram / 1024);
		}
#endif
		const rf3p_resource_stats_t *rs = rf3p_resources();
		char line[256];
		int n = snprintf(line, sizeof line,
		                 "t=%.0fms #%d %s err=0x%08X end=0x%08X swap=0x%08X free=%u/%uKiB live=%u pool=%u %s\n",
		                 rf3_now_ms(), g_gxm_failures, where, (unsigned int)err,
		                 (unsigned int)g_last_end_err, (unsigned int)g_last_swap_err,
		                 free_main_kib, free_cdram_kib, rs ? rs->live : 0u,
		                 vita2d_pool_free_space(), note ? note : "");
		if (n > 0 && g_gxm_log_len + (size_t)n < sizeof g_gxm_log) {
			memcpy(g_gxm_log + g_gxm_log_len, line, (size_t)n);
			g_gxm_log_len += (size_t)n;
#ifdef __vita__
			rf3_write_file("ux0:data/RogueFable3/gxm_errors.txt", g_gxm_log, g_gxm_log_len);
#endif
		}
		rf3_log("renderer: GXM %s err=0x%08X end=0x%08X swap=0x%08X free=%u/%uKiB %s",
		        where, (unsigned int)err, (unsigned int)g_last_end_err,
		        (unsigned int)g_last_swap_err, free_main_kib, free_cdram_kib,
		        note ? note : "");
	}
}

int __wrap_sceGxmBeginScene(SceGxmContext *context, unsigned int flags,
                            const SceGxmRenderTarget *renderTarget,
                            const SceGxmValidRegion *validRegion,
                            SceGxmSyncObject *vertexSyncObject,
                            SceGxmSyncObject *fragmentSyncObject,
                            const SceGxmColorSurface *colorSurface,
                            const SceGxmDepthStencilSurface *depthStencil)
{
	int err = __real_sceGxmBeginScene(context, flags, renderTarget, validRegion,
	                                  vertexSyncObject, fragmentSyncObject,
	                                  colorSurface, depthStencil);
	if (err >= 0) {
		g_gxm_scene_open = 1;
		g_last_begin_err = 0;
		return err;
	}
	g_last_begin_err = err;
	int orig_err = err;
	if ((unsigned int)err == (unsigned int)SCE_GXM_ERROR_WITHIN_SCENE) {
		g_last_end_err = __real_sceGxmEndScene(context, NULL, NULL);
		if (context) sceGxmFinish(context);
		err = __real_sceGxmBeginScene(context, flags, renderTarget, validRegion,
		                              vertexSyncObject, fragmentSyncObject,
		                              colorSurface, depthStencil);
		gxm_record_error("beginScene", orig_err,
		                 err >= 0 ? "recovered(end+finish)" : "failed(end+finish)");
	} else {
		if (context) sceGxmFinish(context);
		sceGxmDisplayQueueFinish();
		err = __real_sceGxmBeginScene(context, flags, renderTarget, validRegion,
		                              vertexSyncObject, fragmentSyncObject,
		                              colorSurface, depthStencil);
		gxm_record_error("beginScene", orig_err,
		                 err >= 0 ? "recovered(finish+dispq)" : "failed(finish+dispq)");
	}
	if (err >= 0) {
		g_gxm_scene_open = 1;
		g_last_begin_err = 0;
		g_gxm_begin_recoveries++;
	} else {
		g_gxm_scene_open = 0;
		g_last_begin_err = err;
	}
	return err;
}

int __wrap_sceGxmEndScene(SceGxmContext *context,
                          const SceGxmNotification *vertexNotification,
                          const SceGxmNotification *fragmentNotification)
{
	if (!g_gxm_scene_open) {
		/* Scene never opened (or already closed); do not trigger spurious 0x805B0006. */
		return 0;
	}
	SceGxmNotification fnotif;
	const SceGxmNotification *use_fn = fragmentNotification;
	if (!use_fn && g_gxm_notif) {
		fnotif.address = g_gxm_notif;
		fnotif.value = (unsigned int)rf3p_resources()->serial;
		use_fn = &fnotif;
	}
	int err = __real_sceGxmEndScene(context, vertexNotification, use_fn);
	g_gxm_scene_open = 0;
	g_last_end_err = err;
	if (err < 0)
		gxm_record_error("endScene", err, "");
	return err;
}

int __wrap_sceGxmDisplayQueueAddEntry(SceGxmSyncObject *oldBuffer,
                                      SceGxmSyncObject *newBuffer,
                                      const void *callbackData)
{
	int err = __real_sceGxmDisplayQueueAddEntry(oldBuffer, newBuffer, callbackData);
	g_last_swap_err = err;
	if (err < 0) {
		sceGxmDisplayQueueFinish();
		int err2 = __real_sceGxmDisplayQueueAddEntry(oldBuffer, newBuffer, callbackData);
		g_last_swap_err = err2;
		gxm_record_error("swap", err, err2 >= 0 ? "recovered(dispq)" : "failed(dispq)");
		if (err2 >= 0)
			g_gxm_swap_recoveries++;
		return err2;
	}
	return err;
}

static int draw_array_textured_checked(const vita2d_texture *t, const vita2d_texture_vertex *v,
                                       unsigned int count, unsigned int color)
{
	SceGxmContext *ctx = vita2d_get_context();
	void *ub = NULL;
	int err;
	if (!ctx || !t || !v) return -1;
	if (!g_gxm_scene_open) return (int)SCE_GXM_ERROR_NOT_WITHIN_SCENE;
	if (g_gxm_prog != 1) {
		sceGxmSetVertexProgram(ctx, _vita2d_textureVertexProgram);
		sceGxmSetFragmentProgram(ctx, _vita2d_textureTintFragmentProgram);
		err = sceGxmReserveVertexDefaultUniformBuffer(ctx, &ub);
		if (err < 0) { gxm_reset_state_cache(); return err; }
		if (!ub) { gxm_reset_state_cache(); return -2; }
		err = sceGxmSetUniformDataF(ub, _vita2d_textureWvpParam, 0, 16, _vita2d_ortho_matrix);
		if (err < 0) { gxm_reset_state_cache(); return err; }
		g_gxm_prog = 1;
		g_gxm_tint_valid = 0;
		g_gxm_last_tex = NULL;
	}
	if (!g_gxm_tint_valid || g_gxm_last_tint != color) {
		float a = (float)((color >> 24) & 0xff) / 255.0f;
		/* libvita2d's blend_info_add uses (SCE_GXM_BLEND_FACTOR_ONE, SCE_GXM_BLEND_FACTOR_ONE)
		 * rather than (SRC_ALPHA, ONE), so additive quads must premultiply tint RGB by alpha
		 * (paired with premultiplied-RGB additive textures such as LightCircle) so radial
		 * falloff and alpha fade work identically on real PS Vita SGX543 hardware. */
		float m = R.blend_add ? a : 1.0f;
		float tint[4] = {
			((float)(color & 0xff) / 255.0f) * m,
			((float)((color >> 8) & 0xff) / 255.0f) * m,
			((float)((color >> 16) & 0xff) / 255.0f) * m,
			a
		};
		ub = NULL;
		err = sceGxmReserveFragmentDefaultUniformBuffer(ctx, &ub);
		if (err < 0) { gxm_reset_state_cache(); return err; }
		if (!ub) { gxm_reset_state_cache(); return -3; }
		err = sceGxmSetUniformDataF(ub, _vita2d_textureTintColorParam, 0, 4, tint);
		if (err < 0) { gxm_reset_state_cache(); return err; }
		g_gxm_last_tint = color;
		g_gxm_tint_valid = 1;
	}
	if (!g_gxm_back_poly_set) {
		sceGxmSetBackPolygonMode(ctx, SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
		g_gxm_back_poly_set = 1;
	}
	if (g_gxm_last_tex != t) {
		err = sceGxmSetFragmentTexture(ctx, 0, &t->gxm_tex);
		if (err < 0) { gxm_reset_state_cache(); return err; }
		g_gxm_last_tex = t;
	}
	err = sceGxmSetVertexStream(ctx, 0, v);
	if (err < 0) { gxm_reset_state_cache(); return err; }
	err = sceGxmDraw(ctx, SCE_GXM_PRIMITIVE_TRIANGLES, SCE_GXM_INDEX_FORMAT_U16,
	                 vita2d_get_linear_indices(), count);
	if (err < 0) gxm_reset_state_cache();
	return err;
}

static int draw_rect_checked(float x, float y, float w, float h, unsigned int color)
{
	SceGxmContext *ctx = vita2d_get_context();
	void *ub = NULL;
	int err;
	int from_pool = 0;
	if (!ctx) return -1;
	if (!g_gxm_scene_open) return (int)SCE_GXM_ERROR_NOT_WITHIN_SCENE;
	vita2d_color_vertex *v = R.batching
		? (vita2d_color_vertex *)vtx_ring_alloc(4u * sizeof(vita2d_color_vertex), 16u)
		: NULL;
	if (!v) {
		v = vita2d_pool_memalign(4u * sizeof(vita2d_color_vertex), 16u);
		if (!v) return -4;
		from_pool = 1;
	}
	v[0].x = x;     v[0].y = y;     v[0].z = 0.5f; v[0].color = color;
	v[1].x = x + w; v[1].y = y;     v[1].z = 0.5f; v[1].color = color;
	v[2].x = x;     v[2].y = y + h; v[2].z = 0.5f; v[2].color = color;
	v[3].x = x + w; v[3].y = y + h; v[3].z = 0.5f; v[3].color = color;
	if (g_gxm_prog != 2) {
		sceGxmSetVertexProgram(ctx, _vita2d_colorVertexProgram);
		sceGxmSetFragmentProgram(ctx, _vita2d_colorFragmentProgram);
		err = sceGxmReserveVertexDefaultUniformBuffer(ctx, &ub);
		if (err < 0) { gxm_reset_state_cache(); return err; }
		if (!ub) { gxm_reset_state_cache(); return -2; }
		err = sceGxmSetUniformDataF(ub, _vita2d_colorWvpParam, 0, 16, _vita2d_ortho_matrix);
		if (err < 0) { gxm_reset_state_cache(); return err; }
		g_gxm_prog = 2;
		g_gxm_tint_valid = 0;
		g_gxm_last_tex = NULL;
	}
	err = sceGxmSetVertexStream(ctx, 0, v);
	if (err < 0) { gxm_reset_state_cache(); return err; }
	err = sceGxmDraw(ctx, SCE_GXM_PRIMITIVE_TRIANGLE_STRIP, SCE_GXM_INDEX_FORMAT_U16,
	                 vita2d_get_linear_indices(), 4u);
	if (from_pool) R.pool_pending = 1;
	if (err < 0) gxm_reset_state_cache();
	return err;
}

static int draw_quad_part_checked(const tex_t *t, float x, float y, float tx, float ty,
                                  float tw, float th, float xs, float ys, unsigned int color)
{
	int from_pool = 0;
	vita2d_texture_vertex *v = R.batching
		? (vita2d_texture_vertex *)vtx_ring_alloc(6u * sizeof(vita2d_texture_vertex), 16u)
		: NULL;
	if (!v) {
		v = vita2d_pool_memalign(6u * sizeof(vita2d_texture_vertex), 16u);
		if (!v) return -4;
		from_pool = 1;
	}
	float u0 = tx / (float)t->w, v0 = ty / (float)t->h;
	float u1 = (tx + tw) / (float)t->w, v1 = (ty + th) / (float)t->h;
	float rw = tw * xs, rh = th * ys;
	float x1 = x + rw, y1 = y + rh;
	v[0].x = x;  v[0].y = y;  v[0].z = 0.5f; v[0].u = u0; v[0].v = v0;
	v[1].x = x1; v[1].y = y;  v[1].z = 0.5f; v[1].u = u1; v[1].v = v0;
	v[2].x = x;  v[2].y = y1; v[2].z = 0.5f; v[2].u = u0; v[2].v = v1;
	v[3].x = x1; v[3].y = y;  v[3].z = 0.5f; v[3].u = u1; v[3].v = v0;
	v[4].x = x1; v[4].y = y1; v[4].z = 0.5f; v[4].u = u1; v[4].v = v1;
	v[5].x = x;  v[5].y = y1; v[5].z = 0.5f; v[5].u = u0; v[5].v = v1;
	int err = draw_array_textured_checked(t->t, v, 6u, color);
	if (from_pool) R.pool_pending = 1;
	return err;
}

static int draw_quad_rot_checked(const tex_t *t, float cx, float cy, float tx, float ty,
                                 float tw, float th, float xs, float ys,
                                 float cs, float sn, unsigned int color)
{
	int from_pool = 0;
	vita2d_texture_vertex *v = R.batching
		? (vita2d_texture_vertex *)vtx_ring_alloc(6u * sizeof(vita2d_texture_vertex), 16u)
		: NULL;
	if (!v) {
		v = vita2d_pool_memalign(6u * sizeof(vita2d_texture_vertex), 16u);
		if (!v) return -4;
		from_pool = 1;
	}
	float u0 = tx / (float)t->w, v0 = ty / (float)t->h;
	float u1 = (tx + tw) / (float)t->w, v1 = (ty + th) / (float)t->h;
	float hw = (tw * xs) * 0.5f, hh = (th * ys) * 0.5f;
	float x_tl = cx - hw * cs + hh * sn, y_tl = cy - hw * sn - hh * cs;
	float x_tr = cx + hw * cs + hh * sn, y_tr = cy + hw * sn - hh * cs;
	float x_bl = cx - hw * cs - hh * sn, y_bl = cy - hw * sn + hh * cs;
	float x_br = cx + hw * cs - hh * sn, y_br = cy + hw * sn + hh * cs;
	v[0].x = x_tl; v[0].y = y_tl; v[0].z = 0.5f; v[0].u = u0; v[0].v = v0;
	v[1].x = x_tr; v[1].y = y_tr; v[1].z = 0.5f; v[1].u = u1; v[1].v = v0;
	v[2].x = x_bl; v[2].y = y_bl; v[2].z = 0.5f; v[2].u = u0; v[2].v = v1;
	v[3].x = x_tr; v[3].y = y_tr; v[3].z = 0.5f; v[3].u = u1; v[3].v = v0;
	v[4].x = x_br; v[4].y = y_br; v[4].z = 0.5f; v[4].u = u1; v[4].v = v1;
	v[5].x = x_bl; v[5].y = y_bl; v[5].z = 0.5f; v[5].u = u0; v[5].v = v1;
	int err = draw_array_textured_checked(t->t, v, 6u, color);
	if (from_pool) R.pool_pending = 1;
	return err;
}

static void gxm_failure(const char *where, int err)
{
	gxm_record_error(where, err, "abort");
	/* Never present a partial frame; the next begin waits for the GPU before reusing the pool. */
	rf3r_abort_frame();
}
#endif

static void flush_batch(void)
{
	int count = R.batch_count;
	if (!count) return;
	R.batch_count = 0;
	int id = R.batch_id, slot = tex_slot(id);
	if (!slot || !R.tex[slot].t) return;
	const tex_t *t = &R.tex[slot]; /* Pending use prevents update/free of this generation. */
	unsigned int bytes = (unsigned int)count * 6u * sizeof(vita2d_texture_vertex);
	vita2d_texture_vertex *vertices = NULL;
	int from_pool = 0;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	vertices = (vita2d_texture_vertex *)vtx_ring_alloc(bytes, 16u);
#endif
	/* Reserve the array helper's 16-byte color uniform, alignment, and strict
	 * '< pool size' allocator boundary as well as our vertices. */
	if (!vertices && vita2d_pool_free_space() >= bytes + 64u) {
		vertices = vita2d_pool_memalign(bytes, 16u);
		if (vertices) from_pool = 1;
	}
	if (!vertices) {
		R.batch_alloc_failures++;
		rf3_log("renderer: batch pool allocation failed (%u bytes); replaying %d reference quads", bytes, count);
		for (int i = 0; i < count; i++) {
			if (!helper_pool_space()) return;
			const quad_part_t *q = &R.pending[i];
			rf3p_texture_used(id);
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
			int gerr = draw_quad_part_checked(t, q->x, q->y, q->tx, q->ty,
			                                  q->tw, q->th, q->xs, q->ys, R.batch_color);
			R.pool_pending = 1;
			if (gerr < 0) {
				gxm_failure("fallback quad", gerr);
				return;
			}
#else
			vita2d_draw_texture_tint_part_scale(t->t, q->x, q->y, q->tx, q->ty,
			                                  q->tw, q->th, q->xs, q->ys, R.batch_color);
			R.pool_pending = 1;
#endif
			R.batch_fallbacks++;
		}
		return;
	}
	for (int i = 0; i < count; i++) {
		const quad_part_t *q = &R.pending[i];
		/* Match the installed helper's multiply THEN add, not x+w/y+h, and
		 * normalize the actual clamped part rectangle, not the caller's u1/v1. */
		float right = q->x + q->tw * q->xs, bottom = q->y + q->th * q->ys;
		float u0 = q->tx / t->w, v0 = q->ty / t->h;
		float u1 = (q->tx + q->tw) / t->w, v1 = (q->ty + q->th) / t->h;
		vita2d_texture_vertex tl = { q->x, q->y, 0.5f, u0, v0 };
		vita2d_texture_vertex tr = { right, q->y, 0.5f, u1, v0 };
		vita2d_texture_vertex bl = { q->x, bottom, 0.5f, u0, v1 };
		vita2d_texture_vertex br = { right, bottom, 0.5f, u1, v1 };
		vita2d_texture_vertex *v = vertices + i * 6;
		v[0] = tl; v[1] = tr; v[2] = bl;
		v[3] = tr; v[4] = br; v[5] = bl;
	}
	rf3p_texture_used(id);
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	R.tex[slot].ring_used[R.tex[slot].ring_idx] = rf3p_resources()->serial;
	int gerr = draw_array_textured_checked(t->t, vertices, (unsigned int)count * 6u, R.batch_color);
	if (from_pool) R.pool_pending = 1;
	if (gerr < 0) {
		gxm_failure("batch draw", gerr);
		return;
	}
#else
	(void)from_pool;
	vita2d_draw_array_textured(t->t, SCE_GXM_PRIMITIVE_TRIANGLES, vertices,
	                          (size_t)count * 6u, R.batch_color);
	R.pool_pending = 1;
#endif
	R.batch_calls++;
	R.batch_quads += count;
}

/* Rebuild the whole GXM context. Every texture owns its own CPU memblock, but vita2d_fini()
 * calls sceGxmTerminate(), which tears down GXM's GPU MMU page tables (or rejects terminate while
 * memory stays mapped). Unmap every live texture before vita2d_fini() and re-map it after
 * vita2d_init_advanced() so all surviving art, UI bitmaps and text textures remain GPU-readable.
 * Called from the frame loop after RF3_GXM_RESTART_STREAK failed begins. */
int rf3r_restart_renderer(void)
{
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	if (R.in_frame) return 0;
	char line[192];
	SceGxmContext *ctx = vita2d_get_context();
	if (ctx) {
		sceGxmFinish(ctx);
		sceGxmDisplayQueueFinish();
	}
	gxm_drain_deferred_frees(1);
	snprintf(line, sizeof line,
	         "t=%.0fms #%d restart after %d failed beginScene calls\n",
	         rf3_now_ms(), g_gxm_failures, g_gxm_fail_streak);
	gxm_log_append(line);
	rf3_log("renderer: GXM restart #%d after %d consecutive beginScene failures",
	        g_gxm_restarts + 1, g_gxm_fail_streak);
	/* M96: Keep per-ring base/size/mapped state persistently on R.tex[i] rather than in a
	 * stack-local array. If vita2d_init_advanced() fails while PS Vita is still in LiveArea /
	 * background, a stack-local saved[] table would be discarded, and the next retry's
	 * sceGxmUnmapMemory() would return < 0 (already unmapped) — leaving MapTileset and
	 * DarkMapTileset permanently unmapped (black map on foreground return). */
	int unmapped = 0;
	for (int i = 1; i < MAX_TEX; i++) {
		if (!R.tex[i].used) continue;
		for (int k = 0; k < TEX_RING_MAX; k++) {
			vita2d_texture *rt = R.tex[i].ring[k];
			if (!rt) continue;
			if (!R.tex[i].ring_map_base[k] || !R.tex[i].ring_map_size[k])
				tex_record_mapping(&R.tex[i], k, rt);
			if (R.tex[i].ring_mapped[k] && R.tex[i].ring_map_base[k]) {
				(void)sceGxmUnmapMemory(R.tex[i].ring_map_base[k]);
				R.tex[i].ring_mapped[k] = 0;
				unmapped++;
			}
			R.tex[i].ring_used[k] = 0;
		}
	}
	if (g_vtx_ring.base && g_vtx_ring.mapped) {
		(void)sceGxmUnmapMemory(g_vtx_ring.base);
		g_vtx_ring.mapped = 0;
	}
	gxm_reset_state_cache();
	g_gxm_notif = NULL;
	if (ctx) vita2d_fini();
	/* libvita2d's vita2d_init_advanced() ignores internal errors and returns 1, so check
	 * vita2d_get_context() != NULL as well as the return code. */
	if (vita2d_init_advanced(1u << 20) < 0 || !vita2d_get_context()) {
		g_gxm_restart_failures++;
		g_gxm_scene_open = 0;
		R.in_frame = 0;
		g_gxm_fail_streak = 0;
		g_gxm_had_rejected_scene = 1;
		rf3_log("renderer: GXM restart failed (%d so far)", g_gxm_restart_failures);
		return 0;
	}
	int remap_total = 0, remap_errs = 0;
	for (int i = 1; i < MAX_TEX; i++) {
		if (!R.tex[i].used) continue;
		for (int k = 0; k < TEX_RING_MAX; k++) {
			if (!R.tex[i].ring[k] || R.tex[i].ring_mapped[k]) continue;
			if (!R.tex[i].ring_map_base[k] || !R.tex[i].ring_map_size[k]) continue;
			remap_total++;
			if (sceGxmMapMemory(R.tex[i].ring_map_base[k], R.tex[i].ring_map_size[k],
			                    SCE_GXM_MEMORY_ATTRIB_RW) >= 0) {
				R.tex[i].ring_mapped[k] = 1;
			} else {
				remap_errs++;
			}
		}
	}
	if (g_vtx_ring.base && !g_vtx_ring.mapped) {
		if (sceGxmMapMemory(g_vtx_ring.base, VTX_RING_TOTAL, SCE_GXM_MEMORY_ATTRIB_READ) >= 0) {
			g_vtx_ring.mapped = 1;
			g_vtx_ring.slot = 0;
			g_vtx_ring.used = 0;
		} else {
			remap_errs++;
		}
	}
	(void)unmapped;
	if (remap_errs) {
		snprintf(line, sizeof line, "t=%.0fms restart remap_errs=%d/%d\n",
		         rf3_now_ms(), remap_errs, remap_total);
		gxm_log_append(line);
		rf3_log("renderer: GXM restart remapped %d/%d textures (%d errors)",
		        remap_total - remap_errs, remap_total, remap_errs);
	}
	vita2d_set_vblank_wait(R.vblank ? 1 : 0);
	vita2d_texture_set_alloc_memblock_type(SCE_KERNEL_MEMBLOCK_TYPE_USER_RW);
	R.blend_add = 0;
	vita2d_set_blend_mode_add(0);
	g_gxm_scene_open = 0;
	g_last_begin_err = 0;
	g_last_end_err = 0;
	g_last_swap_err = 0;
	R.in_frame = 0;
	R.clip_on = 0;
	R.stencil_dirty = 0;
	R.batch_count = 0;
	R.batch_frame = 0;
	R.pool_pending = 1; /* the rebuilt pool must be completed before reuse */
	rf3p_render_completed(); /* old submissions died with the destroyed context */
	gxm_notif_init();
	g_gxm_fail_streak = 0;
	g_gxm_had_rejected_scene = 1;
	g_gxm_restarts++;
	return 1;
#else
	return 0;
#endif
}

int rf3r_renderer_restarts(void)
{
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	return g_gxm_restarts;
#else
	return 0;
#endif
}
int rf3r_renderer_fail_streak(void)
{
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	return g_gxm_fail_streak;
#else
	return 0;
#endif
}
int rf3r_is_background_paused(void)
{
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	return g_gxm_bg_paused;
#else
	return 0;
#endif
}
int rf3r_consume_resume_refresh(void)
{
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	int r = g_gxm_resume_refresh;
	g_gxm_resume_refresh = 0;
	return r;
#else
	return 0;
#endif
}

void rf3r_begin_frame(uint32_t clear)
{
	if (R.in_frame) rf3r_abort_frame();
	R.draws = R.batch_count = 0;
	R.batch_calls = R.batch_quads = R.batch_fallbacks = R.batch_alloc_failures = 0;
	R.batch_pool_restarts = R.batch_pool_waits = 0;
	R.batch_frame = R.batching;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	int ui_overlaid = vita_poll_system_ui();
	if (!vita2d_get_context()) {
		g_gxm_had_rejected_scene = 1;
		if (ui_overlaid) {
			g_gxm_bg_paused = 1;
#ifdef __vita__
			sceKernelDelayThread(16000);
#endif
			return;
		}
		if (!rf3r_restart_renderer()) {
			return;
		}
	}
#endif
	const rf3p_resource_stats_t *rs = rf3p_resources();
	/* start_drawing resets vita2d's single GPU pool INLINE. Swap is NOT completion.
	 * When the 4-frame GPU-mapped vertex ring is active and the previous frame never
	 * touched vita2d's shared pool (R.pool_pending == 0), skip the per-frame finish
	 * stall so CPU and SGX543 run in parallel (bounded by vita2d's 2-pending-swap queue). */
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	gxm_poll_completed();
	gxm_drain_deferred_frees(0);
	if (g_vtx_ring.mapped) {
		g_vtx_ring.slot = (g_vtx_ring.slot + 1u) & (VTX_RING_SLOTS - 1u);
		g_vtx_ring.used = 0;
	}
	if (R.pool_pending || (!g_vtx_ring.mapped && R.batching && rs->submitted > rs->completed)) {
		rf3r_wait_for_gpu();
		R.batch_pool_waits++;
	}
#else
	if (R.pool_pending || (R.batching && rs->submitted > rs->completed)) {
		rf3r_wait_for_gpu();
		R.batch_pool_waits++;
	}
#endif
	if (rs->sync_mode && rs->submitted > rs->completed)
		rf3r_wait_for_gpu(); /* explicit diagnostic forcing; normal mutation waits are separate */
	rf3p_render_begin();
	vita2d_set_clear_color(to_v2d(clear));
	vita2d_start_drawing();
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	if (!g_gxm_scene_open) {
		/* vita2d_start_drawing() unconditionally set its private drawing=1 even when
		 * sceGxmBeginScene() failed; calling vita2d_end_drawing() resets drawing=0 while
		 * __wrap_sceGxmEndScene cleanly no-ops. Do NOT call vita2d_clear_screen() here:
		 * it ignores sceGxmReserveFragmentDefaultUniformBuffer errors and corrupts memory. */
		vita2d_end_drawing();
		rf3p_render_submitted();
		R.in_frame = 0;
		R.pool_pending = 1;
		g_gxm_had_rejected_scene = 1;
		if (ui_overlaid) {
			/* PS Vita LiveArea / System UI owns GXM: pause cleanly without tearing down GXM! */
			g_gxm_bg_paused = 1;
			g_gxm_fail_streak = 0;
#ifdef __vita__
			sceKernelDelayThread(16000);
#endif
			return;
		}
		g_gxm_bg_paused = 0;
		g_gxm_fail_streak++;
		if (g_gxm_fail_streak == 1) {
			/* First failure of a streak: record the renderer state so the next device
			 * report shows what the driver rejected, not just the error code. */
			const rf3p_resource_stats_t *st = rf3p_resources();
			char dump[224];
			snprintf(dump, sizeof dump,
			         "t=%.0fms #%d state in_frame=%d clip=%d batch=%d pool=%u draws=%d "
			         "serial=%u submitted=%u completed=%u live=%u err=0x%08X\n",
			         rf3_now_ms(), g_gxm_failures, R.in_frame, R.clip_on, R.batch_count,
			         vita2d_pool_free_space(), R.draws,
			         st ? st->serial : 0u, st ? st->submitted : 0u, st ? st->completed : 0u,
			         st ? st->live : 0u, (unsigned int)g_last_begin_err);
			gxm_log_append(dump);
		}
		if (g_gxm_fail_streak >= RF3_GXM_RESTART_STREAK)
			rf3r_restart_renderer();
		return;
	}
	g_gxm_fail_streak = 0;
	g_gxm_bg_paused = 0;
	if (g_gxm_had_rejected_scene) {
		g_gxm_had_rejected_scene = 0;
		g_gxm_resume_refresh = 1;
	}
#endif
	if (R.clip_on || R.stencil_dirty) { stencil_test71(0); R.clip_on = 0; R.stencil_dirty = 0; }
	if (R.blend_add) {
		R.blend_add = 0;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
		vita2d_set_blend_mode_add(0);
#endif
	}
	vita2d_clear_screen();
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	gxm_reset_state_cache(); /* clear_screen binds vita2d's clear shader */
#endif
	R.in_frame = 1;
}

void rf3r_abort_frame(void)
{
	if (!R.in_frame) return;
	R.batch_count = 0; /* Unsubmitted CPU work is discarded, never drawn/presented. */
	vita2d_end_drawing();
	rf3p_render_submitted();
	R.in_frame = 0;
	R.pool_pending = 1; /* No swap: next begin MUST wait before resetting this pool. */
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	if (R.blend_add) { R.blend_add = 0; vita2d_set_blend_mode_add(0); }
	gxm_reset_state_cache();
#endif
}

void rf3r_end_frame(void)
{
	if (!R.in_frame) return;
	flush_batch();
	if (!R.in_frame) return; /* Checked allocation failure may abort, never present a prefix. */
	vita2d_end_drawing();
	rf3p_render_submitted();
	R.in_frame = 0;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	if (R.blend_add) { R.blend_add = 0; vita2d_set_blend_mode_add(0); }
	gxm_reset_state_cache();
#endif
	vita2d_swap_buffers();
}

/* A mid-scene mode change is an order boundary, not a queue reinterpretation. */
void rf3r_set_vblank(int on)
{
	R.vblank = on ? 1 : 0;
	vita2d_set_vblank_wait(on ? 1 : 0);
	rf3_log("renderer: vblank wait %s", on ? "on" : "OFF (device diagnostic)");
}

void rf3r_set_batching(int enabled)
{
	enabled = enabled != 0;
	if (R.batching == enabled) return;
	flush_batch();
	R.batching = enabled;
	if (R.in_frame && enabled) R.batch_frame = 1;
}
int rf3r_batching(void) { return R.batching; }
int rf3r_draw_calls(void) { return R.draws; } /* Logical primitives, as before. */
float rf3r_draw_ms(void) { return 0.0f; }
int rf3r_batch_calls(void) { return R.batch_calls; } /* Submitted textured arrays only. */
int rf3r_batch_quads(void) { return R.batch_quads; }
int rf3r_batch_fallbacks(void) { return R.batch_fallbacks; } /* Pool-failure helper replays. */
int rf3r_batch_alloc_failures(void) { return R.batch_alloc_failures; }
int rf3r_batch_pool_restarts(void) { return R.batch_pool_restarts; }
int rf3r_batch_pool_waits(void) { return R.batch_pool_waits; } /* Not GPU timing. */
int rf3r_width(void) { return R.w; }
int rf3r_height(void) { return R.h; }

uint32_t *rf3r_framebuffer(void) { return NULL; }

void rf3r_flush(void) { flush_batch(); }

void rf3r_set_clip(int enabled, float x, float y, float w, float h)
{
 enabled = enabled != 0;
 if (!enabled && !R.clip_on) return; /* Standard zoom has zero stencil work. */
 int x0=(int)floorf(x*R.vs+R.vox+0.5f), y0=(int)floorf(y*R.vs+R.voy+0.5f);
 int x1=(int)floorf((x+w)*R.vs+R.vox+0.5f), y1=(int)floorf((y+h)*R.vs+R.voy+0.5f);
 if (enabled && R.clip_on && x0==R.clip_x0 && y0==R.clip_y0 && x1==R.clip_x1 && y1==R.clip_y1) return;
 flush_batch();
 if (!R.in_frame) return;
 R.clip_on=0;
 if (!enabled) { stencil_test71(0); R.stencil_dirty=0; return; }
 /* Checked stencil quads also consume the shared mapped pool when batching is
  * disabled: protect later helpers and the next reset just like batch vertices. */
 R.batch_frame=1;
 if (x0<0) x0=0;
 if (y0<0) y0=0;
 if (x1>R.w) x1=R.w;
 if (y1>R.h) y1=R.h;
 if (x1<x0) x1=x0;
 if (y1<y0) y1=y0;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
 SceGxmContext *ctx=vita2d_get_context();
 if (!ctx || !g_gxm_scene_open) return;
 R.stencil_dirty=1;
 /* Clear stencil to zero, then write one inside the viewport. NEVER stencil
  * test makes both checked rectangles color-invisible; back faces use the same
  * test so flipped/rotated world quads cannot escape into the HUD. */
 for (int pass=0; pass<2; pass++) {
  if (!helper_pool_space()) return;
  SceGxmStencilOp op=pass ? SCE_GXM_STENCIL_OP_REPLACE : SCE_GXM_STENCIL_OP_ZERO;
  sceGxmSetFrontStencilRef(ctx,1); sceGxmSetBackStencilRef(ctx,1);
  sceGxmSetFrontStencilFunc(ctx,SCE_GXM_STENCIL_FUNC_NEVER,op,op,op,255,255);
  sceGxmSetBackStencilFunc(ctx,SCE_GXM_STENCIL_FUNC_NEVER,op,op,op,255,255);
  int err=draw_rect_checked(pass ? (float)x0 : 0,pass ? (float)y0 : 0,
                            pass ? (float)(x1-x0) : (float)R.w,
                            pass ? (float)(y1-y0) : (float)R.h,0);
  if (err<0) { gxm_failure("clip mask",err); return; }
 }
#endif
 R.clip_x0=x0; R.clip_y0=y0; R.clip_x1=x1; R.clip_y1=y1;
 R.clip_on=1; stencil_test71(1);
}

void rf3r_set_blend_add(int enabled)
{
	enabled = enabled != 0;
	if (R.blend_add == enabled) return;
	flush_batch();
	R.blend_add = enabled;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	vita2d_set_blend_mode_add(enabled);
	g_gxm_prog = 0; /* force GXM fragment program rebind on next draw */
	g_gxm_tint_valid = 0; /* recompute tint premultiplication for ONE,ONE vs SRC_ALPHA */
#endif
}

void rf3r_set_view(float scale, float ox, float oy)
{
	flush_batch();
	R.vs = scale;
	R.vox = ox;
	R.voy = oy;
}

void rf3r_rect(float x, float y, float w, float h, uint32_t color)
{
	flush_batch();
	if (!R.in_frame || (R.batch_frame && !helper_pool_space())) return;
	x = x * R.vs + R.vox; y = y * R.vs + R.voy; w *= R.vs; h *= R.vs;
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	int gerr = draw_rect_checked(x, y, w, h, to_v2d_premul_if_add(color));
	if (gerr < 0) {
		gxm_failure("rect draw", gerr);
		return;
	}
#else
	vita2d_draw_rectangle(x, y, w, h, to_v2d_premul_if_add(color));
	if (R.batch_frame) R.pool_pending = 1;
#endif
	R.draws++;
}

void rf3r_quad(int tex, float x, float y, float w, float h, float u0, float v0, float u1, float v1,
               uint32_t color)
{
	if (!R.in_frame) return;
	int id = tex;
	tex = tex_slot(tex);
	if (!tex) {
		rf3p_texture_invalid();
		rf3r_rect(x, y, w, h, color);
		return;
	}
	x = x * R.vs + R.vox; y = y * R.vs + R.voy; w *= R.vs; h *= R.vs;
	// Phaser sets renderSession.roundPixels = true (src/loader.js:48) and the canvas renderer snaps
	// every sprite to whole screen pixels. Do the same here: during vertical camera pans the quad
	// edges land on fractional device rows, and Vita3K's GL fill convention drops the shared edge
	// row between stacked quads -- the user's black hairline once per tile row (37-38 px in their
	// 1200-wide window = 30 fb px = one MapTileset row), only while panning vertically.
	x = floorf(x + 0.5f); y = floorf(y + 0.5f);
	rf3p_texture_used(id);
	const tex_t *t = &R.tex[tex];
	float tw = u1 - u0, th = v1 - v0;
	if (!(tw > 0.0f) || !(th > 0.0f))
		return;
	float tx = u0 * t->w, ty = v0 * t->h;
	float sx = t->w * tw, sy = t->h * th;
	if (sx < 1.0f) sx = 1.0f;
	if (sy < 1.0f) sy = 1.0f;
	uint32_t tint = to_v2d(color);
	if (R.batching) {
		if (R.batch_count && (R.batch_id != id || R.batch_color != tint || R.batch_count == BATCH_QUADS))
			flush_batch();
		if (!R.in_frame) return;
		rf3p_texture_used(id); /* Flushing the previous material may have restarted the scene. */
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
		R.tex[tex].ring_used[R.tex[tex].ring_idx] = rf3p_resources()->serial;
#endif
		R.batch_id = id;
		R.batch_color = tint;
		quad_part_t *q = &R.pending[R.batch_count++];
		q->x = x; q->y = y; q->tx = tx; q->ty = ty;
		q->tw = sx; q->th = sy; q->xs = w / sx; q->ys = h / sy;
	} else {
		if (R.batch_frame && !helper_pool_space()) return;
		rf3p_texture_used(id); /* A pool restart starts a new resource-use serial. */
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
		R.tex[tex].ring_used[R.tex[tex].ring_idx] = rf3p_resources()->serial;
		int gerr = draw_quad_part_checked(t, x, y, tx, ty, sx, sy, w / sx, h / sy, tint);
		if (gerr < 0) {
			gxm_failure("quad draw", gerr);
			return;
		}
#else
		vita2d_draw_texture_tint_part_scale(t->t, x, y, tx, ty, sx, sy, w / sx, h / sy, tint);
		if (R.batch_frame) R.pool_pending = 1;
#endif
	}
	R.draws++;
}

/* Rotated quad (kind 3 from the shim's emitQuadRot). (cx, cy) is already the point where the
   sprite's own centre lands after its anchor-relative rotation -- the shim did that transform,
   so here a rotation about the centre reproduces Phaser exactly. vita2d's part+scale+rotate
   helper builds the 4 rotated corners itself (hw = tex_w*xs/2, hh = tex_h*ys/2 about (x,y)),
   which is the same geometry, so we just hand it the same part rect as the unrotated path.
   On Vita (M58), draw_quad_rot_checked emits the 6 rotated vertices directly into
   draw_array_textured_checked so every pool allocation & GXM uniform reserve is checked. */
void rf3r_quad_rot(int tex, float cx, float cy, float w, float h,
                   float u0, float v0, float u1, float v1, uint32_t color, float cs, float sn)
{
	flush_batch();
	if (!R.in_frame) return;
	int id = tex;
	tex = tex_slot(tex);
	if (!tex) {
		rf3p_texture_invalid();
		rf3r_rect(cx - w / 2, cy - h / 2, w, h, color);
		return;
	}
	cx = cx * R.vs + R.vox; cy = cy * R.vs + R.voy; w *= R.vs; h *= R.vs;
	rf3p_texture_used(id);
	const tex_t *t = &R.tex[tex];
	float tw = u1 - u0, th = v1 - v0;
	if (!(tw > 0.0f) || !(th > 0.0f))
		return;
	float tx = u0 * t->w, ty = v0 * t->h;
	float sx = t->w * tw, sy = t->h * th;
	if (sx < 1.0f) sx = 1.0f;
	if (sy < 1.0f) sy = 1.0f;
	if (R.batch_frame && !helper_pool_space()) return;
	rf3p_texture_used(id);
#if defined(__vita__) || defined(RF3_VITA2D_GXM_WRAP_TEST)
	R.tex[tex].ring_used[R.tex[tex].ring_idx] = rf3p_resources()->serial;
	int gerr = draw_quad_rot_checked(t, cx, cy, tx, ty, sx, sy, w / sx, h / sy, cs, sn, to_v2d(color));
	if (gerr < 0) {
		gxm_failure("rot quad", gerr);
		return;
	}
#else
	vita2d_draw_texture_part_tint_scale_rotate(t->t, cx, cy, tx, ty, sx, sy, w / sx, h / sy,
	                                           atan2f(sn, cs), to_v2d(color));
	if (R.batch_frame) R.pool_pending = 1;
#endif
	R.draws++;
}
