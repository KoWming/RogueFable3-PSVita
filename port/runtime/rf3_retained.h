/* M44: pure CPU expansion of retained, unrotated floor geometry. No GPU ownership. */
#ifndef RF3_RETAINED_H
#define RF3_RETAINED_H
#include <stddef.h>
#include <stdint.h>

/* Float64 record: tex, x0, y0, unquantized w/h, quantized u0/v0/u1/v1,
 * color, fixed-to-camera, needs-original-lazy-UV. x0/y0 are the ORIGINAL
 * zero-parent-offset top-left, not rounded screen coordinates. */
#define RF3_RETAINED_STRIDE 12u
#define RF3_RETAINED_COMMAND_STRIDE 13u

/* Returns the new used count, or -1 BEFORE ANY WRITES if a truly visible record
 * still needs the original lazy UV transition. Caller then walks the original
 * group that same frame. The int32 write mask is exactly kind-0 words 0..10;
 * words 11/12 and all unrelated command history remain untouched.
 * Buffer bounds are the caller's responsibility; no pointer is retained. */
ptrdiff_t rf3_retained_emit(int32_t *commands, size_t capacity, size_t used,
                          const double *records, size_t count,
                          double camera_x, double camera_y);
#endif
