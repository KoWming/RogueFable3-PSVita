#include "rf3_retained.h"
#include <math.h>

/* ECMAScript ToInt32, including modulo/NaN/Infinity and negative zero. Keep
 * double precision and operation order; never cast an out-of-range double. */
static int32_t to_i32(double x)
{
    if (x >= -2147483648.0 && x < 2147483648.0) return (int32_t)x;
    if (!isfinite(x)) return 0;
    x = fmod(trunc(x), 4294967296.0);
    if (x < 0.0) x += 4294967296.0;
    if (x >= 2147483648.0) x -= 4294967296.0;
    return (int32_t)x;
}

static int on_screen(const double *r, double cx, double cy, double *x, double *y)
{
    /* Same strict/asymmetric comparisons and addition order as walk(). */
    *x = r[1] - (r[10] != 0.0 ? 0.0 : cx);
    *y = r[2] - (r[10] != 0.0 ? 0.0 : cy);
    return !(*x > 1280.0 + 8.0 || *y > 720.0 + 8.0 ||
             *x + r[3] < -8.0 || *y + r[4] < -8.0);
}

ptrdiff_t rf3_retained_emit(int32_t *commands, size_t capacity, size_t used,
                          const double *records, size_t count, double cx, double cy)
{
    double x, y;
    /* Preflight ALL lazy UV transitions, even when the command buffer is full:
     * the original walk warms a visible leaf's UVs before emitQuad's cap check. */
    for (size_t i = 0; i < count; ++i) {
        const double *r = records + i * RF3_RETAINED_STRIDE;
        if (r[11] != 0.0 && on_screen(r, cx, cy, &x, &y)) return -1;
    }
    if (used > capacity) used = capacity;
    for (size_t i = 0; i < count && used < capacity; ++i) {
        const double *r = records + i * RF3_RETAINED_STRIDE;
        if (!on_screen(r, cx, cy, &x, &y)) continue;
        int32_t *c = commands + used * RF3_RETAINED_COMMAND_STRIDE;
        c[0] = 0;
        c[1] = to_i32(r[0]);
        c[2] = to_i32(x * 16.0); c[3] = to_i32(y * 16.0);
        c[4] = to_i32(r[3] * 16.0); c[5] = to_i32(r[4] * 16.0);
        c[6] = to_i32(r[5]); c[7] = to_i32(r[6]);
        c[8] = to_i32(r[7]); c[9] = to_i32(r[8]);
        c[10] = to_i32(r[9]);
        ++used;
    }
    return (ptrdiff_t)used;
}
