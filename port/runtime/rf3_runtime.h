// rf3_runtime.h -- shared runtime interfaces for the Rogue Fable III Vita port.
#pragma once

#include <stdint.h>
#include <stddef.h>

// ---------------------------------------------------------------- platform --
typedef struct {
	int quit;          // set by the platform when the app should exit
	int width, height; // framebuffer size in pixels
	double now_ms;     // monotonic clock
} rf3_platform_t;

// Input is a plain snapshot; the JS side reads it through the shim.
typedef struct {
	float lx, ly, rx, ry; // sticks, -1..1
	uint32_t held;        // rf3_btn_* bitmask
	uint32_t pressed;     // newly pressed this frame
	uint32_t released;    // newly released this frame
	int touch_active;
	int touch_x, touch_y;
} rf3_input_t;

enum {
	RF3_BTN_CROSS = 1u << 0,
	RF3_BTN_CIRCLE = 1u << 1,
	RF3_BTN_SQUARE = 1u << 2,
	RF3_BTN_TRIANGLE = 1u << 3,
	RF3_BTN_UP = 1u << 4,
	RF3_BTN_DOWN = 1u << 5,
	RF3_BTN_LEFT = 1u << 6,
	RF3_BTN_RIGHT = 1u << 7,
	RF3_BTN_L = 1u << 8,
	RF3_BTN_R = 1u << 9,
	RF3_BTN_START = 1u << 10,
	RF3_BTN_SELECT = 1u << 11,
};

int rf3_platform_init(rf3_platform_t *p, const char *title, int w, int h);
void rf3_platform_poll(rf3_platform_t *p, rf3_input_t *in);
void rf3_platform_swap(rf3_platform_t *p);
void rf3_platform_delay(int ms);
void rf3_platform_shutdown(rf3_platform_t *p);

void rf3_log(const char *fmt, ...);
double rf3_now_ms(void);

// Reads a whole file; returns a malloc'ed buffer or NULL. Caller frees.
void *rf3_read_file(const char *path, size_t *size);
int rf3_write_file(const char *path, const void *data, size_t size);
int rf3_delete_file(const char *path); // success also when the file is already absent
// Visit regular, non-symlink files only. Callback names are borrowed until return.
// Empty/missing directory is success; I/O or callback failure is nonzero.
typedef int (*rf3_file_visitor)(const char *name, void *opaque);
int rf3_visit_files(const char *directory, rf3_file_visitor visitor, void *opaque);

// ------------------------------------------------------------------ render --
void rf3r_init(int w, int h);
void rf3r_shutdown(void);
void rf3r_begin_frame(uint32_t clear_rgba);
void rf3r_end_frame(void); // flush + present
void rf3r_abort_frame(void); // close an exceptional open scene without presenting it
void rf3r_ortho(int w, int h); // set up a 2D pixel-space projection

// Texture handle; rf3r_texture_create copies the pixels (RGBA8).
int rf3r_texture_create(const uint8_t *rgba, int w, int h, int linear_filter);
void rf3r_texture_destroy(int tex);
// Re-upload pixels into an existing texture of the same size (BitmapData redraws).
void rf3r_texture_update(int tex, const uint8_t *rgba);
/* M46: update only a horizontal band of rows [y, y+h) from `rgba` (full-width, tightly
 * packed, same layout as rf3r_texture_update). Falls back to a full update when the
 * region is empty or out of bounds. Same completion-boundary rules as _update. */
void rf3r_texture_update_region(int tex, const uint8_t *rgba, int y, int h);

// A quad in pixel space; uv in 0..1 of the texture; color is 0xAARRGGBB (premultiply-free).
// Global view transform: the game runs at 1280x720 in its own coordinates while the Vita
// screen is 960x544, so every primitive is scaled here instead of in the game.
void rf3r_set_view(float scale, float ox, float oy);
/* M71: clip subsequent primitives to a design-space viewport. Off is the legacy path. */
void rf3r_set_clip(int enabled, float x, float y, float w, float h);
/* M89: toggle hardware additive blending (PIXI.blendModes.ADD) for LightCircle/VFX quads. */
void rf3r_set_blend_add(int enabled);
void rf3r_quad(int tex, float x, float y, float w, float h,
               float u0, float v0, float u1, float v1, uint32_t color);
/* Rotated quad: (cx, cy) is the sprite's centre, cs/sn = cos/sin of the rotation in
   radians. Same contract as the shim's emitQuadRot (kind 3). */
void rf3r_quad_rot(int tex, float cx, float cy, float w, float h,
                   float u0, float v0, float u1, float v1, uint32_t color,
                   float cs, float sn);
void rf3r_rect(float x, float y, float w, float h, uint32_t color);
void rf3r_flush(void);
int rf3r_draw_calls(void);
/* M44 vita2d-only optional path. Call only under RF3_RENDERER_HAS_BATCH.
 * Stats reset at begin; array calls replace batch_quads logical primitives.
 * pool_waits are completion boundaries, NOT GPU timestamps or total waits. */
/* Presentation pacing. On by default (tearing-free). A device experiment can turn it off from
 * ux0:data/RogueFable3/renderer44.cfg ("vblank=0") to tell "GPU is slow" apart from "vsync pacing". */
void rf3r_set_vblank(int on);
void rf3r_set_batching(int enabled);
int rf3r_batching(void);
int rf3r_batch_calls(void);
int rf3r_batch_quads(void);
int rf3r_batch_fallbacks(void);
int rf3r_batch_alloc_failures(void);
int rf3r_batch_pool_restarts(void);
int rf3r_batch_pool_waits(void);
/* Milliseconds spent submitting this frame's draw calls (0 on backends that do not track it). */
float rf3r_draw_ms(void);
int rf3r_width(void);
int rf3r_height(void);
/* Diagnostic completion boundary (CPU backend: immediate). Not enabled per texture
 * by default. Return 1 only when a backend completion primitive was actually used. */
int rf3r_wait_for_gpu(void);
/* M86/M96: rebuild the GXM context after a persistent driver error and resync after OS backgrounding. */
int rf3r_restart_renderer(void);
int rf3r_renderer_restarts(void);
int rf3r_renderer_fail_streak(void);
int rf3r_is_background_paused(void);
int rf3r_consume_resume_refresh(void);
uint32_t *rf3r_framebuffer(void); // software backend only, for screenshots (NULL on GL)

// Captures the current framebuffer to a binary PPM (P6) file.
int rf3_capture_ppm(const char *path);

// Baked CJK atlas (runtime/rf3_font.c, data from scripts/bake_font.py).
int rf3_font_init(const char *bin_path);
float rf3_text_measure(const char *utf8, int px);
/* Allocation-free game-pixel bounds covering both layout metadata and the drawn
 * run bitmap. Optional outputs are zeroed for NULL text or an uninitialised font;
 * empty text retains its metadata line height. No handles, textures or state change. */
void rf3_text_measure_bounds(const char *utf8, int px, int stroke, float line_spacing, float *out_w, float *out_h);
float rf3_text_draw(float x, float y, const char *utf8, int px, uint32_t color);
int rf3_font_texture(void);
// Interned text handles: layout once, draw cheaply, reused across frames.
int rf3_text_alloc(const char *utf8, int px);
/* Tell the font code the device scale of the view (0.75 on the Vita): it then picks the
   atlas bake that lands on whole device pixels instead of downsampling the 1:1 bake. */
void rf3_font_set_scale(float s);
void rf3_font_set_text_scale(float s);
int rf3_text_alloc_stroke(const char *utf8, int px, int stroke);
/* Phaser lineSpacing is in game/design pixels. Distinct layout values intern separately;
 * the two legacy allocation helpers above keep their spacing=0 behaviour. */
int rf3_text_alloc_layout(const char *utf8, int px, int stroke, float line_spacing);
void rf3_text_free(int handle);
/* Drains the deferred-destroy queue: call once per frame after the previous frame was
 * presented (the GXM renderer submits per-texture ranges in rf3r_end_frame). */
void rf3_font_begin_frame(void);
/* M58: pre-compose and upload the cached texture for an interned text handle strictly
 * BEFORE rf3r_begin_frame(), so sceKernelAllocMemBlock/sceGxmMapMemory never run inside
 * an open GXM scene. Safe no-op if already cached or invalid. */
void rf3_text_prepare_handle(int handle);
float rf3_text_width(int handle);
float rf3_text_height(int handle);
void rf3_text_draw_handle(int handle, float x, float y, uint32_t color);
