/* M58 host vita2d stub exposing checked GXM draw structures and context accessors. */
#ifndef RF3_M58_STUB_VITA2D_H
#define RF3_M58_STUB_VITA2D_H
#include <stddef.h>
#include <stdint.h>
#include <psp2/gxm.h>

typedef struct vita2d_texture {
	SceGxmTexture gxm_tex;
	SceGxmRenderTarget *gxm_rtgt;
	int depth_UID;
	unsigned int w, h, stride;
	uint8_t *datap;
} vita2d_texture;

typedef struct vita2d_texture_vertex {
	float x, y, z, u, v;
} vita2d_texture_vertex;

typedef struct vita2d_color_vertex {
	float x, y, z;
	unsigned int color;
} vita2d_color_vertex;

int vita2d_init_advanced(unsigned int temp_pool_size);
void vita2d_set_vblank_wait(int enabled);
void vita2d_set_blend_mode_add(int enable);
void vita2d_texture_set_alloc_memblock_type(int type);
void vita2d_wait_rendering_done(void);
int vita2d_fini(void);
vita2d_texture *vita2d_create_empty_texture_format(unsigned int w, unsigned int h, unsigned int format);
void *vita2d_texture_get_datap(const vita2d_texture *texture);
unsigned int vita2d_texture_get_stride(const vita2d_texture *texture);
void vita2d_texture_set_filters(vita2d_texture *texture, int min_filter, int mag_filter);
void vita2d_free_texture(vita2d_texture *texture);
void vita2d_set_clear_color(uint32_t color);
void vita2d_start_drawing(void);
void vita2d_clear_screen(void);
void vita2d_end_drawing(void);
void vita2d_swap_buffers(void);
void *vita2d_pool_memalign(unsigned int size, unsigned int alignment);
unsigned int vita2d_pool_free_space(void);
SceGxmContext *vita2d_get_context(void);
uint16_t *vita2d_get_linear_indices(void);
void vita2d_draw_rectangle(float x, float y, float w, float h, uint32_t color);
void vita2d_draw_texture_tint_part_scale(const vita2d_texture *texture, float x, float y,
                                         float tx, float ty, float tw, float th,
                                         float xs, float ys, uint32_t color);
void vita2d_draw_texture_part_tint_scale_rotate(const vita2d_texture *texture, float x, float y,
                                                float tx, float ty, float tw, float th,
                                                float xs, float ys, float radians, uint32_t color);
void vita2d_draw_array_textured(const vita2d_texture *texture, SceGxmPrimitiveType mode,
                                const vita2d_texture_vertex *vertices, size_t count, unsigned int color);
#endif
