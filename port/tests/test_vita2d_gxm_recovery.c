/* M58 host unit test for render_vita2d.c GXM --wrap scene recovery, checked draws,
 * and pre-scene text texture preparation (strict C99 + ASan/UBSan). */
#include <math.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <psp2/gxm.h>
#include <vita2d.h>
#include "rf3_runtime.h"
#include "rf3_profile.h"

static int g_checks = 0;
#define CHECK(cond) do { \
	g_checks++; \
	if (!(cond)) { \
		fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
		exit(1); \
	} \
} while (0)

/* Exported libvita2d globals mocked for checked GXM helpers */
static SceGxmVertexProgram g_col_vp = {1}, g_tex_vp = {2};
static SceGxmFragmentProgram g_col_fp = {3}, g_tex_fp = {4};
static SceGxmProgramParameter g_col_wvp = {5}, g_tex_wvp = {6}, g_tex_tint = {7};
SceGxmVertexProgram *_vita2d_colorVertexProgram = &g_col_vp;
SceGxmFragmentProgram *_vita2d_colorFragmentProgram = &g_col_fp;
const SceGxmProgramParameter *_vita2d_colorWvpParam = &g_col_wvp;
SceGxmVertexProgram *_vita2d_textureVertexProgram = &g_tex_vp;
SceGxmFragmentProgram *_vita2d_textureTintFragmentProgram = &g_tex_fp;
const SceGxmProgramParameter *_vita2d_textureWvpParam = &g_tex_wvp;
const SceGxmProgramParameter *_vita2d_textureTintColorParam = &g_tex_tint;
float _vita2d_ortho_matrix[16] = {
	1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1
};

static SceGxmContext g_ctx = {42};
static SceGxmRenderTarget g_rt = {1};
static SceGxmSyncObject g_sync[3] = {{10},{11},{12}};
static SceGxmColorSurface g_surf[3] = {{20},{21},{22}};
static SceGxmDepthStencilSurface g_dsurf = {30};
static uint16_t g_indices[4096];
static uint8_t g_pool[65536];
static unsigned int g_pool_pos = 0, g_pool_size = sizeof(g_pool);
static float g_ubuf_v[32], g_ubuf_f[32];

/* Mock GXM driver state & fault injection */
static struct {
	int vita2d_drawing;
	int real_in_scene;
	int begin_calls, end_calls, finish_calls, dispq_finish_calls, swap_calls;
	int clear_calls, draw_calls, tex_creates_midscene;
	int unmap_calls, map_calls, map_fail_once, null_ctx_after_init;
	int set_vp_calls, set_fp_calls, set_tex_calls, vub_calls, fub_calls;
	int blend_add, blend_add_calls, last_draw_blend_add;
	float last_tint[4];
	int notif_auto_complete; /* 0 = manual/stalled, 1 = simulate 1-frame GPU latency */
	volatile unsigned int *pending_notif_addr;
	unsigned int pending_notif_val;
	int free_tex_calls;
	int inject_begin_err[4];
	int inject_begin_idx, inject_begin_cnt;
	int inject_swap_err_once;
	int inject_vub_err_once;
	int inject_pool_null_once;
	int fail_begin_always;
	int init_calls, fini_calls;
	int stencil_calls, stencil_front, stencil_back, last_draw_stencil_front, last_draw_stencil_back;
	unsigned stencil_front_ref, stencil_back_ref;
	int last_prim;
	unsigned int last_count;
	const void *last_stream;
	vita2d_texture_vertex last_verts[6];
	vita2d_color_vertex last_rect[4];
} M;

double rf3_now_ms(void) { static double t = 1000.0; t += 1.0; return t; }
void rf3_log(const char *fmt, ...) { (void)fmt; }
int rf3_write_file(const char *p, const void *d, size_t n) { (void)p; (void)d; (void)n; return 0; }
void *rf3_read_file(const char *p, size_t *out_len)
{
	FILE *f = fopen(p, "rb");
	if (!f) return NULL;
	fseek(f, 0, SEEK_END);
	long sz = ftell(f);
	fseek(f, 0, SEEK_SET);
	if (sz < 0) { fclose(f); return NULL; }
	void *b = malloc((size_t)sz + 1u);
	if (!b) { fclose(f); return NULL; }
	size_t r = fread(b, 1, (size_t)sz, f);
	fclose(f);
	((uint8_t *)b)[r] = 0;
	if (out_len) *out_len = r;
	return b;
}

int __real_sceGxmBeginScene(SceGxmContext *ctx, unsigned int flags,
                            const SceGxmRenderTarget *rt, const SceGxmValidRegion *vr,
                            SceGxmSyncObject *vs, SceGxmSyncObject *fs,
                            const SceGxmColorSurface *cs, const SceGxmDepthStencilSurface *ds)
{
	(void)ctx; (void)flags; (void)rt; (void)vr; (void)vs; (void)fs; (void)cs; (void)ds;
	M.begin_calls++;
	if (M.fail_begin_always) return SCE_GXM_ERROR_DRIVER;
	if (M.inject_begin_idx < M.inject_begin_cnt) {
		int err = M.inject_begin_err[M.inject_begin_idx++];
		if (err < 0) return err;
	}
	if (M.real_in_scene) return SCE_GXM_ERROR_WITHIN_SCENE;
	M.real_in_scene = 1;
	return 0;
}

static volatile unsigned int g_fake_notif_region[128];

int __real_sceGxmEndScene(SceGxmContext *ctx,
                          const SceGxmNotification *vn, const SceGxmNotification *fn)
{
	(void)ctx; (void)vn;
	M.end_calls++;
	if (!M.real_in_scene) return SCE_GXM_ERROR_NOT_WITHIN_SCENE;
	M.real_in_scene = 0;
	if (fn && fn->address) {
		if (M.notif_auto_complete) {
			/* Simulate 1-frame GPU pipeline latency: complete the PREVIOUS frame now! */
			if (M.pending_notif_addr) *M.pending_notif_addr = M.pending_notif_val;
			M.pending_notif_addr = fn->address;
			M.pending_notif_val = fn->value;
		}
	}
	return 0;
}

int __real_sceGxmDisplayQueueAddEntry(SceGxmSyncObject *oldB, SceGxmSyncObject *newB, const void *cb)
{
	(void)oldB; (void)newB; (void)cb;
	M.swap_calls++;
	if (M.inject_swap_err_once < 0) {
		int e = M.inject_swap_err_once;
		M.inject_swap_err_once = 0;
		return e;
	}
	return 0;
}

extern void rf3r_test_set_ui_overlaid(int overlaid);

/* M96: Faithful hardware GXM MMU page-table simulation.
 * On real PS Vita hardware:
 *  - gpu_alloc maps texture memory into the current GXM context.
 *  - vita2d_fini() calls sceGxmTerminate(), wiping all GXM MMU mappings.
 *  - sceGxmUnmapMemory() returns < 0 (SCE_GXM_ERROR_UNINITIALIZED / INVALID_POINTER)
 *    if GXM is terminated or the address is not currently mapped!
 *  - Binding an unmapped texture in sceGxmSetFragmentTexture samples black/faults on SGX543! */
#define MMU_CAP 512
static struct {
	int gxm_alive;
	const void *addr[MMU_CAP];
} g_mmu;

static int mmu_is_mapped(const void *p)
{
	if (!g_mmu.gxm_alive || !p) return 0;
	for (int i = 0; i < MMU_CAP; i++) {
		if (g_mmu.addr[i] == p) return 1;
	}
	return 0;
}
static void mmu_map(const void *p)
{
	CHECK(g_mmu.gxm_alive && p != NULL);
	if (mmu_is_mapped(p)) return;
	for (int i = 0; i < MMU_CAP; i++) {
		if (!g_mmu.addr[i]) { g_mmu.addr[i] = p; return; }
	}
	CHECK(0 && "MMU_CAP exhausted in test");
}
static int mmu_unmap(const void *p)
{
	if (!g_mmu.gxm_alive || !p) return (int)SCE_GXM_ERROR_UNINITIALIZED;
	for (int i = 0; i < MMU_CAP; i++) {
		if (g_mmu.addr[i] == p) { g_mmu.addr[i] = NULL; return 0; }
	}
	return (int)SCE_GXM_ERROR_INVALID_POINTER;
}

int sceGxmFinish(SceGxmContext *ctx) { (void)ctx; M.finish_calls++; return 0; }
int sceGxmDisplayQueueFinish(void) { M.dispq_finish_calls++; return 0; }
volatile unsigned int *sceGxmGetNotificationRegion(void) { return g_fake_notif_region; }
int sceGxmUnmapMemory(void *base)
{
	CHECK(base != NULL);
	M.unmap_calls++;
	return mmu_unmap(base);
}
int sceGxmMapMemory(void *base, size_t size, int attr)
{
	CHECK(base != NULL && size > 0 && (attr == SCE_GXM_MEMORY_ATTRIB_RW || attr == SCE_GXM_MEMORY_ATTRIB_READ));
	M.map_calls++;
	if (!g_mmu.gxm_alive) return (int)SCE_GXM_ERROR_UNINITIALIZED;
	if (M.map_fail_once) { M.map_fail_once = 0; return -1; }
	mmu_map(base);
	return 0;
}
void sceGxmSetVertexProgram(SceGxmContext *c, const SceGxmVertexProgram *p) { (void)c; (void)p; M.set_vp_calls++; }
void sceGxmSetFragmentProgram(SceGxmContext *c, const SceGxmFragmentProgram *p) { (void)c; (void)p; M.set_fp_calls++; }
int sceGxmReserveVertexDefaultUniformBuffer(SceGxmContext *c, void **ub)
{
	(void)c;
	if (!M.real_in_scene) return SCE_GXM_ERROR_NOT_WITHIN_SCENE;
	if (M.inject_vub_err_once < 0) {
		int e = M.inject_vub_err_once;
		M.inject_vub_err_once = 0;
		return e;
	}
	M.vub_calls++;
	*ub = g_ubuf_v;
	return 0;
}
int sceGxmReserveFragmentDefaultUniformBuffer(SceGxmContext *c, void **ub)
{
	(void)c;
	if (!M.real_in_scene) return SCE_GXM_ERROR_NOT_WITHIN_SCENE;
	M.fub_calls++;
	*ub = g_ubuf_f;
	return 0;
}
int sceGxmSetUniformDataF(void *ub, const SceGxmProgramParameter *param,
                          unsigned int off, unsigned int cnt, const float *src)
{
	CHECK(ub != NULL); /* Catch any NULL/uninit uniform buffer write! */
	CHECK(param != NULL && src != NULL && cnt > 0);
	memcpy((float *)ub + off, src, cnt * sizeof(float));
	if (param == _vita2d_textureTintColorParam && cnt == 4)
		memcpy(M.last_tint, src, 4 * sizeof(float));
	return 0;
}
void sceGxmSetFrontStencilRef(SceGxmContext *c,unsigned v) { CHECK(c==&g_ctx && M.real_in_scene); M.stencil_front_ref=v; }
void sceGxmSetBackStencilRef(SceGxmContext *c,unsigned v) { CHECK(c==&g_ctx && M.real_in_scene); M.stencil_back_ref=v; }
void sceGxmSetFrontStencilFunc(SceGxmContext *c,SceGxmStencilFunc f,SceGxmStencilOp a,SceGxmStencilOp b,SceGxmStencilOp d,unsigned char cm,unsigned char wm)
{ CHECK(c==&g_ctx && M.real_in_scene);(void)a;(void)b;(void)d;(void)cm;(void)wm;M.stencil_calls++;M.stencil_front=f; }
void sceGxmSetBackStencilFunc(SceGxmContext *c,SceGxmStencilFunc f,SceGxmStencilOp a,SceGxmStencilOp b,SceGxmStencilOp d,unsigned char cm,unsigned char wm)
{ CHECK(c==&g_ctx && M.real_in_scene);(void)a;(void)b;(void)d;(void)cm;(void)wm;M.stencil_calls++;M.stencil_back=f; }
void sceGxmSetBackPolygonMode(SceGxmContext *c, SceGxmPolygonMode m) { (void)c; (void)m; }
int sceGxmSetFragmentTexture(SceGxmContext *c, unsigned int i, const SceGxmTexture *t)
{
	(void)c; (void)i;
	CHECK(t != NULL);
	const vita2d_texture *vt = (const vita2d_texture *)t;
	CHECK(mmu_is_mapped(vt->datap)); /* M96: Every bound texture MUST be mapped in the active GXM MMU! */
	M.set_tex_calls++;
	return 0;
}
int sceGxmSetVertexStream(SceGxmContext *c, unsigned int i, const void *d)
{
	(void)c; (void)i;
	CHECK(d != NULL);
	M.last_stream = d;
	return 0;
}
int sceGxmDraw(SceGxmContext *c, SceGxmPrimitiveType pt, SceGxmIndexFormat it,
               const void *idx, unsigned int cnt)
{
	(void)c; (void)it; (void)idx;
	CHECK(M.real_in_scene);
	M.draw_calls++;
	M.last_draw_stencil_front=M.stencil_front; M.last_draw_stencil_back=M.stencil_back;
	M.last_draw_blend_add = M.blend_add;
	M.last_prim = pt;
	M.last_count = cnt;
	if (pt == SCE_GXM_PRIMITIVE_TRIANGLES && cnt == 6 && M.last_stream)
		memcpy(M.last_verts, M.last_stream, sizeof(M.last_verts));
	if (pt == SCE_GXM_PRIMITIVE_TRIANGLE_STRIP && cnt == 4 && M.last_stream)
		memcpy(M.last_rect, M.last_stream, sizeof(M.last_rect));
	return 0;
}

/* Faithful libvita2d mocks (matching libvita2d.a disassembly: start_drawing always sets drawing=1!) */
int vita2d_init_advanced(unsigned int sz)
{
	(void)sz;
	M.init_calls++;
	for (unsigned int i = 0; i < 4096; i++) g_indices[i] = (uint16_t)i;
	g_pool_pos = 0; M.stencil_front=M.stencil_back=SCE_GXM_STENCIL_FUNC_ALWAYS;
	g_mmu.gxm_alive = !M.null_ctx_after_init;
	return 1;
}
void vita2d_set_vblank_wait(int e) { (void)e; }
void vita2d_set_blend_mode_add(int e)
{
	M.blend_add = e != 0;
	M.blend_add_calls++;
}
void vita2d_texture_set_alloc_memblock_type(int t) { (void)t; }
void vita2d_wait_rendering_done(void) { sceGxmFinish(&g_ctx); }
int vita2d_fini(void)
{
	M.fini_calls++;
	memset(g_mmu.addr, 0, sizeof g_mmu.addr);
	g_mmu.gxm_alive = 0;
	return 1;
}
vita2d_texture *vita2d_create_empty_texture_format(unsigned int w, unsigned int h, unsigned int fmt)
{
	(void)fmt;
	if (M.real_in_scene) M.tex_creates_midscene++;
	/* M87: Mirror installed libvita2d.a which uses uninitialized malloc(100) without zeroing
	 * gxm_rtgt or depth_UID, so render_vita2d.c MUST clear both before vita2d_free_texture(). */
	vita2d_texture *t = malloc(sizeof *t);
	CHECK(t != NULL);
	memset(t, 0xA5, sizeof *t);
	t->gxm_tex.id = 1;
	t->w = w; t->h = h; t->stride = w * 4u;
	t->datap = calloc(1, (size_t)t->stride * h);
	mmu_map(t->datap);
	return t;
}
void *vita2d_texture_get_datap(const vita2d_texture *t) { return t->datap; }
unsigned int vita2d_texture_get_stride(const vita2d_texture *t) { return t->stride; }
void vita2d_texture_set_filters(vita2d_texture *t, int a, int b) { (void)t; (void)a; (void)b; }
void vita2d_free_texture(vita2d_texture *t)
{
	if (t) {
		/* M87: Installed libvita2d.a passes non-zero gxm_rtgt/depth_UID to sceGxmDestroyRenderTarget/gpu_free! */
		CHECK(t->gxm_rtgt == NULL && t->depth_UID == 0);
		M.free_tex_calls++;
		(void)mmu_unmap(t->datap);
		free(t->datap);
		free(t);
	}
}
void vita2d_set_clear_color(uint32_t c) { (void)c; }
void vita2d_start_drawing(void)
{
	if (M.vita2d_drawing) return;
	g_pool_pos = 0;
	(void)__wrap_sceGxmBeginScene(&g_ctx, 0, &g_rt, NULL, NULL, &g_sync[0], &g_surf[0], &g_dsurf);
	M.vita2d_drawing = 1; /* Exact libvita2d behavior: unconditionally sets drawing=1! */
}
void vita2d_clear_screen(void)
{
	CHECK(M.real_in_scene); /* If beginScene failed, clear_screen MUST NOT be called! */
	M.clear_calls++;
}
void vita2d_end_drawing(void)
{
	if (!M.vita2d_drawing) return;
	(void)__wrap_sceGxmEndScene(&g_ctx, NULL, NULL);
	M.vita2d_drawing = 0;
}
void vita2d_swap_buffers(void)
{
	(void)__wrap_sceGxmDisplayQueueAddEntry(&g_sync[0], &g_sync[1], NULL);
}
void *vita2d_pool_memalign(unsigned int size, unsigned int align)
{
	if (M.inject_pool_null_once) { M.inject_pool_null_once = 0; return NULL; }
	unsigned int p = (g_pool_pos + align - 1u) & ~(align - 1u);
	if (p + size >= g_pool_size) return NULL;
	g_pool_pos = p + size;
	return g_pool + p;
}
unsigned int vita2d_pool_free_space(void) { return g_pool_size - g_pool_pos; }
SceGxmContext *vita2d_get_context(void) { return g_mmu.gxm_alive ? &g_ctx : NULL; }
uint16_t *vita2d_get_linear_indices(void) { return g_indices; }
void vita2d_draw_rectangle(float x, float y, float w, float h, uint32_t c)
{
	(void)x; (void)y; (void)w; (void)h; (void)c;
	CHECK(0 && "unchecked vita2d_draw_rectangle must not be called in checked mode");
}
void vita2d_draw_texture_tint_part_scale(const vita2d_texture *t, float x, float y,
                                         float tx, float ty, float tw, float th,
                                         float xs, float ys, uint32_t c)
{
	(void)t; (void)x; (void)y; (void)tx; (void)ty; (void)tw; (void)th; (void)xs; (void)ys; (void)c;
	CHECK(0 && "unchecked vita2d_draw_texture_tint_part_scale must not be called in checked mode");
}
void vita2d_draw_texture_part_tint_scale_rotate(const vita2d_texture *t, float x, float y,
                                                float tx, float ty, float tw, float th,
                                                float xs, float ys, float r, uint32_t c)
{
	(void)t; (void)x; (void)y; (void)tx; (void)ty; (void)tw; (void)th; (void)xs; (void)ys; (void)r; (void)c;
	CHECK(0 && "unchecked vita2d_draw_texture_part_tint_scale_rotate must not be called in checked mode");
}
void vita2d_draw_array_textured(const vita2d_texture *t, SceGxmPrimitiveType m,
                                const vita2d_texture_vertex *v, size_t cnt, unsigned int c)
{
	(void)t; (void)m; (void)v; (void)cnt; (void)c;
	CHECK(0 && "unchecked vita2d_draw_array_textured must not be called in checked mode");
}

static void reset_inject(void)
{
	M.inject_begin_idx = 0;
	M.inject_begin_cnt = 0;
	M.inject_swap_err_once = 0;
	M.inject_vub_err_once = 0;
	M.inject_pool_null_once = 0;
}

int main(void)
{
	rf3p_reset();
	rf3r_init(960, 544);
	rf3r_set_batching(1);

	uint8_t px[16 * 16 * 4];
	memset(px, 0xff, sizeof px);
	int tex = rf3r_texture_create(px, 16, 16, 0);
	CHECK(tex > 0);

	/* 1. Transient SCE_GXM_ERROR_WITHIN_SCENE: wrap calls EndScene + Finish + retries -> SAME frame succeeds */
	reset_inject();
	M.real_in_scene = 1; /* Simulate stale open scene left behind */
	int fin0 = M.finish_calls, end0 = M.end_calls, sw0 = M.swap_calls, dr0 = M.draw_calls;
	rf3r_begin_frame(0xff000000u);
	rf3r_quad(tex, 10, 20, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_end_frame();
	CHECK(M.end_calls == end0 + 2);    /* 1 recovery EndScene + 1 normal EndScene */
	CHECK(M.finish_calls >= fin0 + 1); /* Finish drained during recovery */
	CHECK(M.clear_calls == 1);
	CHECK(M.draw_calls == dr0 + 1);
	CHECK(M.swap_calls == sw0 + 1);
	CHECK(M.real_in_scene == 0 && M.vita2d_drawing == 0);

	/* 2. Transient SCE_GXM_ERROR_DRIVER on BeginScene: wrap calls Finish + DisplayQueueFinish + retries */
	reset_inject();
	M.inject_begin_err[0] = SCE_GXM_ERROR_DRIVER;
	M.inject_begin_cnt = 1;
	int dq0 = M.dispq_finish_calls;
	sw0 = M.swap_calls; dr0 = M.draw_calls;
	rf3r_begin_frame(0xff000000u);
	rf3r_quad(tex, 10, 20, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_end_frame();
	CHECK(M.dispq_finish_calls == dq0 + 1);
	CHECK(M.draw_calls == dr0 + 1);
	CHECK(M.swap_calls == sw0 + 1);
	CHECK(M.real_in_scene == 0 && M.vita2d_drawing == 0);

	/* 2b. A permanently wedged driver (every beginScene fails): the watchdog unmaps live textures,
	 *     rebuilds the GXM context after RF3_GXM_RESTART_STREAK frames, remaps all live textures,
	 *     and resumes drawing on the next frame. */
	reset_inject();
	M.fail_begin_always = 1;
	int rest0 = rf3r_renderer_restarts(), init0 = M.init_calls, fini0 = M.fini_calls;
	int clb = M.clear_calls, drb = M.draw_calls;
	int unmap0 = M.unmap_calls, map0 = M.map_calls;
	for (int i = 0; i < 30; i++) rf3r_begin_frame(0xff000000u);
	/* 29 wedged frames only accumulate; the 30th trips the watchdog and resets the streak. */
	CHECK(rf3r_renderer_restarts() == rest0 + 1);
	CHECK(rf3r_renderer_fail_streak() == 0);
	CHECK(M.fini_calls == fini0 + 1 && M.init_calls == init0 + 1);
	CHECK(M.unmap_calls == unmap0 + 2 && M.map_calls == map0 + 2); /* live texture + vertex ring unmapped & remapped */
	CHECK(M.clear_calls == clb && M.draw_calls == drb); /* nothing presented while wedged */
	M.fail_begin_always = 0;
	rf3r_begin_frame(0xff000000u);
	rf3r_quad(tex, 10, 20, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_end_frame();
	CHECK(rf3r_renderer_fail_streak() == 0);
	CHECK(M.draw_calls == drb + 1 && M.swap_calls >= sw0);
	CHECK(rf3r_renderer_restarts() == rest0 + 1); /* exactly one rebuild, not a loop */

	/* 2c. M87: Detect failed vita2d_init_advanced() via vita2d_get_context() == NULL (libvita2d always returns 1). */
	M.null_ctx_after_init = 1;
	int rc_fail = rf3r_restart_renderer();
	M.null_ctx_after_init = 0;
	CHECK(rc_fail == 0);
	CHECK(rf3r_renderer_restarts() == rest0 + 1); /* failed restart did not count as success */
	/* Restore valid GXM state + texture mapping for subsequent tests. */
	CHECK(rf3r_restart_renderer() == 1);
	CHECK(rf3r_renderer_restarts() == rest0 + 2);

	/* 3. Persistent BeginScene failure (both attempts fail): NO clear_screen, NO real EndScene, NO draws,
	 *    vita2d_drawing reset to 0 cleanly, and NEXT frame recovers seamlessly! */
	reset_inject();
	M.inject_begin_err[0] = SCE_GXM_ERROR_DRIVER;
	M.inject_begin_err[1] = SCE_GXM_ERROR_DRIVER;
	M.inject_begin_cnt = 2;
	int cl0 = M.clear_calls; end0 = M.end_calls; sw0 = M.swap_calls; dr0 = M.draw_calls;
	rf3r_begin_frame(0xff000000u);
	CHECK(M.vita2d_drawing == 0); /* Critical: vita2d private drawing flag reset! */
	CHECK(M.clear_calls == cl0);  /* Critical: clear_screen skipped! */
	CHECK(M.end_calls == end0);   /* Critical: __wrap_sceGxmEndScene did NOT call __real_sceGxmEndScene! */
	rf3r_quad(tex, 10, 20, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_rect(0, 0, 100, 100, 0xff112233u);
	rf3r_quad_rot(tex, 50, 50, 16, 16, 0, 0, 1, 1, 0xffffffffu, 0.0f, 1.0f);
	rf3r_end_frame();
	CHECK(M.draw_calls == dr0);
	CHECK(M.swap_calls == sw0);
	/* Next frame succeeds cleanly! */
	reset_inject();
	rf3r_begin_frame(0xff000000u);
	rf3r_quad(tex, 10, 20, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_end_frame();
	CHECK(M.clear_calls == cl0 + 1);
	CHECK(M.draw_calls == dr0 + 1);
	CHECK(M.swap_calls == sw0 + 1);

	/* 4. Transient sceGxmDisplayQueueAddEntry failure -> DisplayQueueFinish + retry */
	reset_inject();
	M.inject_swap_err_once = SCE_GXM_ERROR_DRIVER;
	dq0 = M.dispq_finish_calls; sw0 = M.swap_calls;
	rf3r_begin_frame(0xff000000u);
	rf3r_rect(5, 6, 20, 30, 0x80112233u);
	rf3r_end_frame();
	CHECK(M.dispq_finish_calls == dq0 + 1);
	CHECK(M.swap_calls == sw0 + 2);
	/* Check rect geometry (TRIANGLE_STRIP 4 verts) */
	CHECK(M.last_prim == SCE_GXM_PRIMITIVE_TRIANGLE_STRIP && M.last_count == 4);
	CHECK(fabsf(M.last_rect[0].x - 5.0f) < 1e-4f && fabsf(M.last_rect[0].y - 6.0f) < 1e-4f);
	CHECK(fabsf(M.last_rect[3].x - 25.0f) < 1e-4f && fabsf(M.last_rect[3].y - 36.0f) < 1e-4f);

	/* 5. Checked rotated quad math (+90 deg: cs=0, sn=1) + injected uniform reserve failure abort */
	reset_inject();
	rf3r_begin_frame(0xff000000u);
	rf3r_quad_rot(tex, 100.0f, 200.0f, 20.0f, 10.0f, 0, 0, 1, 1, 0xffffffffu, 0.0f, 1.0f);
	rf3r_end_frame();
	/* hw=10, hh=5, cs=0, sn=1: tl=(100+5, 200-10)=(105,190), tr=(105,210), bl=(95,190), br=(95,210) */
	CHECK(M.last_prim == SCE_GXM_PRIMITIVE_TRIANGLES && M.last_count == 6);
	CHECK(fabsf(M.last_verts[0].x - 105.0f) < 1e-4f && fabsf(M.last_verts[0].y - 190.0f) < 1e-4f);
	CHECK(fabsf(M.last_verts[1].x - 105.0f) < 1e-4f && fabsf(M.last_verts[1].y - 210.0f) < 1e-4f);
	CHECK(fabsf(M.last_verts[2].x -  95.0f) < 1e-4f && fabsf(M.last_verts[2].y - 190.0f) < 1e-4f);
	CHECK(fabsf(M.last_verts[4].x -  95.0f) < 1e-4f && fabsf(M.last_verts[4].y - 210.0f) < 1e-4f);

	/* Injected ReserveVertexDefaultUniformBuffer failure during rect -> clean abort, no swap */
	reset_inject();
	M.inject_vub_err_once = SCE_GXM_ERROR_RESERVE_FAILED;
	sw0 = M.swap_calls;
	rf3r_begin_frame(0xff000000u);
	rf3r_rect(0, 0, 10, 10, 0xffffffffu);
	rf3r_end_frame();
	CHECK(M.swap_calls == sw0);
	CHECK(M.real_in_scene == 0 && M.vita2d_drawing == 0);

	/* Injected pool NULL during non-batch quad -> clean abort, no swap */
	reset_inject();
	rf3r_set_batching(0);
	M.inject_pool_null_once = 1;
	sw0 = M.swap_calls;
	rf3r_begin_frame(0xff000000u);
	rf3r_quad(tex, 0, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_end_frame();
	CHECK(M.swap_calls == sw0);
	CHECK(M.real_in_scene == 0 && M.vita2d_drawing == 0);
	rf3r_set_batching(1);

	/* 6. Pre-scene rf3_text_prepare_handle(): ZERO mid-scene texture creations, including
	 *    an 80-string Character Menu workload (M87: TEXTEX_SLOTS=128 prevents the old 48-slot
	 *    LRU thrash that created ~60 textures mid-scene every frame!). */
	CHECK(rf3_font_init("port/assets/font_atlas.bin") == 0);
	rf3_font_set_scale(0.75f);
	int cm_h[80];
	for (int i = 0; i < 80; i++) {
		char s[64];
		snprintf(s, sizeof s, "角色属性项 #%d: +%d", i, i * 3);
		cm_h[i] = rf3_text_alloc(s, 16);
		CHECK(cm_h[i] > 0);
	}
	M.tex_creates_midscene = 0;
	for (int f = 0; f < 3; f++) {
		for (int i = 0; i < 80; i++) rf3_text_prepare_handle(cm_h[i]);
		rf3r_begin_frame(0xff000000u);
		for (int i = 0; i < 80; i++) rf3_text_draw_handle(cm_h[i], 10.0f, (float)(i * 6), 0xffffffffu);
		rf3r_end_frame();
		rf3_font_begin_frame();
	}
	CHECK(M.tex_creates_midscene == 0);
	/* M87: Truncated UTF-8 sequence must never read past NUL (caught by ASan). */
	char trunc_utf8[4] = { (char)0xE4, (char)0xB8, 0, 0 }; /* truncated 3-byte Chinese char */
	float tw_bad = 0.0f, th_bad = 0.0f;
	rf3_text_measure_bounds(trunc_utf8, 16, 0, 0.0f, &tw_bad, &th_bad);
	CHECK(tw_bad > 0.0f && th_bad > 0.0f);
	for (int i = 0; i < 80; i++) rf3_text_free(cm_h[i]);
	rf3_font_begin_frame();

	/* Invalid texture create arguments must fail cleanly without touching vita2d. */
	CHECK(rf3r_texture_create(NULL, 16, 16, 0) == 0);
	CHECK(rf3r_texture_create(px, 0, 16, 0) == 0);
	CHECK(rf3r_texture_create(px, 16, -4, 0) == 0);

	/* 7. M88: 4-frame rotating GPU-mapped vertex ring eliminates per-frame sceGxmFinish()
	 *    stalls on steady batched frames AND GXM state caching eliminates redundant shader,
	 *    WVP uniform, tint uniform, and fragment-texture rebinds inside a scene. */
	reset_inject();
	rf3r_set_batching(1);
	int tex2 = rf3r_texture_create(px, 16, 16, 0);
	CHECK(tex2 > 0);
	/* Warm one frame so any prior pool_pending is cleared. */
	rf3r_begin_frame(0xff000000u);
	rf3r_quad(tex, 0, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_end_frame();
	int fin_steady0 = M.finish_calls;
	const void *streams[4] = { NULL, NULL, NULL, NULL };
	for (int f = 0; f < 4; f++) {
		int vp0 = M.set_vp_calls, fp0 = M.set_fp_calls, st0 = M.set_tex_calls;
		int vub0 = M.vub_calls, fub0 = M.fub_calls;
		rf3r_begin_frame(0xff000000u);
		CHECK(rf3r_batch_pool_waits() == 0);
		/* 3 separate draws using same texture/tint (split by flush) + 1 draw using tex2 */
		rf3r_quad(tex, 0, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
		rf3r_flush();
		streams[f] = M.last_stream;
		rf3r_quad(tex, 20, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
		rf3r_flush();
		rf3r_quad(tex2, 40, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
		rf3r_flush();
		rf3r_quad_rot(tex2, 60, 10, 16, 16, 0, 0, 1, 1, 0xffffffffu, 1.0f, 0.0f);
		rf3r_end_frame();
		/* All 4 draws share textureTint shader & white tint -> only 1 VP/FP/VUB/FUB, 2 tex binds! */
		CHECK(M.set_vp_calls == vp0 + 1 && M.set_fp_calls == fp0 + 1);
		CHECK(M.vub_calls == vub0 + 1 && M.fub_calls == fub0 + 1);
		CHECK(M.set_tex_calls == st0 + 2);
	}
	CHECK(M.finish_calls == fin_steady0); /* ZERO sceGxmFinish() stalls across all 4 frames! */
	/* All 4 frames used 4 distinct non-overlapping slices of the rotating ring! */
	for (int i = 0; i < 4; i++) {
		CHECK(streams[i] != NULL);
		for (int j = i + 1; j < 4; j++) CHECK(streams[i] != streams[j]);
	}
	/* 8. M89: Additive blend mode (PIXI.blendModes.ADD), 4-slot async texture ring,
	 *    SceGxmNotification non-blocking completion, and deferred texture destruction. */
	/* 8a. Without GPU notification advancing: 3 consecutive in-flight updates use ring slots
	 *     1..3 with ZERO sceGxmFinish() stalls; 4th in-flight update safely falls back to sync! */
	uint8_t px2[16 * 16 * 4];
	memset(px2, 0x77, sizeof px2);
	int fin_ring0 = M.finish_calls;
	for (int k = 0; k < 3; k++) {
		rf3r_texture_update(tex2, px2);
		CHECK(M.finish_calls == fin_ring0); /* zero waits while acquiring ring slots 1..3 */
		rf3r_begin_frame(0xff000000u);
		rf3r_quad(tex2, 0, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
		rf3r_end_frame();
	}
	/* All 4 ring slots are now in-flight with no notification completion -> MUST sync cleanly! */
	rf3r_texture_update(tex2, px2);
	CHECK(M.finish_calls == fin_ring0 + 1);
	CHECK(rf3p_resources()->update_unconfirmed == 0);

	/* 8b. With SceGxmNotification (1-frame GPU latency): 16 consecutive frames updating minimap
	 *     (both full update and partial row region) + creating/destroying dynamic text textures
	 *     MUST incur ZERO sceGxmFinish() stalls and ZERO unconfirmed mutations! */
	M.notif_auto_complete = 1;
	M.pending_notif_addr = NULL;
	int fin_auto0 = M.finish_calls;
	int frees_before = M.free_tex_calls;
	for (int f = 0; f < 16; f++) {
		int dyn_txt = rf3r_texture_create(px, 8, 8, 0);
		CHECK(dyn_txt > 0);
		if (f & 1) {
			/* Multi-band dirty update in one frame (mirrors js_bmp_upload minimap bands):
			 * band 1 switches to an idle ring backing, band 2 writes the same fresh backing -> 0 unconfirmed! */
			rf3r_texture_update_region(tex2, px2, 0, 4);
			rf3r_texture_update_region(tex2, px2, 4, 4);
		} else {
			rf3r_texture_update(tex2, px2);
		}
		rf3r_begin_frame(0xff000000u);
		rf3r_quad(tex2, 0, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
		rf3r_quad(dyn_txt, 20, 0, 8, 8, 0, 0, 1, 1, 0xffffffffu);
		rf3r_set_blend_add(1);
		rf3r_quad(tex, 40, 0, 16, 16, 0, 0, 1, 1, 0x80ff8040u);
		rf3r_flush();
		CHECK(M.last_draw_blend_add == 1);
		/* M90: libvita2d blend_info_add uses (ONE, ONE); tint RGB MUST be premultiplied by alpha! */
		{
			float a = 128.0f / 255.0f;
			CHECK(fabsf(M.last_tint[0] - (255.0f / 255.0f) * a) < 1e-4f);
			CHECK(fabsf(M.last_tint[1] - (128.0f / 255.0f) * a) < 1e-4f);
			CHECK(fabsf(M.last_tint[2] - ( 64.0f / 255.0f) * a) < 1e-4f);
			CHECK(fabsf(M.last_tint[3] - a) < 1e-4f);
		}
		rf3r_rect(10, 10, 8, 8, 0x80ff8040u);
		/* Color rect under ONE,ONE also premultiplies RGB into 0xAABBGGRR! */
		CHECK((M.last_rect[0].color & 0xffu) == 128u);
		CHECK(((M.last_rect[0].color >> 8) & 0xffu) == 64u);
		CHECK(((M.last_rect[0].color >> 16) & 0xffu) == 32u);
		rf3r_set_blend_add(0);
		/* Same color immediately after disabling blend_add MUST re-upload un-premultiplied tint! */
		rf3r_quad(tex, 60, 0, 16, 16, 0, 0, 1, 1, 0x80ff8040u);
		rf3r_flush();
		CHECK(M.last_draw_blend_add == 0);
		{
			float a = 128.0f / 255.0f;
			CHECK(fabsf(M.last_tint[0] - 1.0f) < 1e-4f);
			CHECK(fabsf(M.last_tint[1] - (128.0f / 255.0f)) < 1e-4f);
			CHECK(fabsf(M.last_tint[2] - ( 64.0f / 255.0f)) < 1e-4f);
			CHECK(fabsf(M.last_tint[3] - a) < 1e-4f);
		}
		rf3r_end_frame();
		/* Destroy the text texture right after the frame that drew it -> deferred cleanly! */
		rf3r_texture_destroy(dyn_txt);
	}
	CHECK(M.finish_calls == fin_auto0); /* ZERO sceGxmFinish() across 16 Auto-Explore frames! */
	CHECK(M.free_tex_calls > frees_before + 10); /* Deferred frees actually drained as notif advanced! */
	CHECK(rf3p_resources()->update_unconfirmed == 0 && rf3p_resources()->retire_unconfirmed == 0);
	/* Restarting GXM cleanly unmaps/remaps multi-ring tex2 and drains any remaining deferred frees! */
	int unmap_r0 = M.unmap_calls, map_r0 = M.map_calls;
	CHECK(rf3r_restart_renderer() == 1);
	CHECK(M.unmap_calls - unmap_r0 >= 6); /* tex(1) + tex2(4 rings) + vtx_ring(1) */
	CHECK(M.map_calls - map_r0 >= 6);
	M.notif_auto_complete = 0;

	/* 9. M96: PS Vita LiveArea / background -> foreground recovery & MMU mapping survival! */
	/* 9a. LiveArea overlay (isSystemUiOverlaid == 1 while sceGxmBeginScene fails):
	 *     MUST pause cleanly without tearing down GXM or incrementing fail_streak, and
	 *     emit resume_refresh == 1 on the very first foreground frame! */
	reset_inject();
	(void)rf3r_consume_resume_refresh();
	int rest_bg0 = rf3r_renderer_restarts();
	rf3r_test_set_ui_overlaid(1);
	M.fail_begin_always = 1;
	for (int f = 0; f < 120; f++) {
		rf3r_begin_frame(0xff000000u);
		CHECK(rf3r_is_background_paused() == 1);
		CHECK(rf3r_renderer_fail_streak() == 0);
	}
	CHECK(rf3r_renderer_restarts() == rest_bg0); /* ZERO GXM teardowns during 120 LiveArea frames! */
	rf3r_test_set_ui_overlaid(0);
	M.fail_begin_always = 0;
	rf3r_begin_frame(0xff000000u);
	CHECK(rf3r_is_background_paused() == 0);
	CHECK(rf3r_consume_resume_refresh() == 1);
	CHECK(rf3r_consume_resume_refresh() == 0); /* one-shot consume */
	rf3r_quad(tex, 0, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_quad(tex2, 20, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_end_frame();

	/* 9b. Multi-failure background GXM restart (vita2d_init_advanced fails while backgrounded,
	 *     so sceGxmUnmapMemory returns < 0 on retries!) followed by foreground return:
	 *     ALL textures (MapTileset, multi-ring minimap) MUST still be remapped into GXM MMU,
	 *     and rf3r_begin_frame MUST recover on the VERY FIRST foreground frame! */
	reset_inject();
	M.fail_begin_always = 1;
	M.null_ctx_after_init = 1;
	for (int f = 0; f < 65; f++) {
		rf3r_begin_frame(0xff000000u);
	}
	CHECK(vita2d_get_context() == NULL);
	/* User returns from background to foreground: very first begin_frame rebuilds & remaps! */
	M.null_ctx_after_init = 0;
	M.fail_begin_always = 0;
	int dr_resume0 = M.draw_calls;
	rf3r_begin_frame(0xff000000u);
	CHECK(vita2d_get_context() != NULL);
	CHECK(rf3r_consume_resume_refresh() == 1);
	/* Both single-slot tex and 4-slot ring tex2 MUST pass strict mmu_is_mapped() check! */
	rf3r_quad(tex, 0, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_quad(tex2, 20, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_end_frame();
	CHECK(M.draw_calls >= dr_resume0 + 2);

	/* 9c. Mid-pass failure inside rf3r_set_clip (while SCE_GXM_STENCIL_FUNC_NEVER is active
	 *     and R.clip_on is still 0) MUST reset stencil back to ALWAYS on the next frame! */
	reset_inject();
	rf3r_begin_frame(0xff000000u);
	M.inject_vub_err_once = SCE_GXM_ERROR_RESERVE_FAILED;
	rf3r_set_clip(1, 0.0f, 0.0f, 400.0f, 300.0f); /* fails in pass 0 after setting NEVER! */
	CHECK(M.real_in_scene == 0); /* frame cleanly aborted */
	rf3r_begin_frame(0xff000000u);
	CHECK(M.stencil_front == SCE_GXM_STENCIL_FUNC_ALWAYS && M.stencil_back == SCE_GXM_STENCIL_FUNC_ALWAYS);
	rf3r_quad(tex, 0, 0, 16, 16, 0, 0, 1, 1, 0xffffffffu);
	rf3r_end_frame();

	rf3r_texture_destroy(tex2);

	rf3r_texture_destroy(tex);
	rf3r_shutdown();
	printf("M58/M87/M88/M89/M96 vita2d GXM wrap/recovery/ring/add/notif/resume: %d checks passed (0 failed)\n", g_checks);
	return 0;
}
