#include "rf3_floor.h"
#include "rf3_retained.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

/* This module deliberately uses public QuickJS APIs only. Named and numeric
 * atoms belong to the creating context; the retained payload contains NO JSValue
 * or object address. Class IDs are copied integers from fresh ordinary objects. */
enum {
    A_LENGTH, A_KIND, A_CHILDREN, A_BITMAP, A_VISIBLE, A_EXISTS, A_FIXED,
    A_TEX, A_X, A_Y, A_FW, A_FH, A_SCALE, A_ANCHOR, A_FRAME, A_UVT, A_UVF,
    A_UFW, A_UFH, A_COLS, A_U0, A_V0, A_U1, A_V1, A_ALPHA, A_TINT,
    A_ROTATION, A_ANGLE, A_COUNT
};
static const char *const names[A_COUNT] = {
    "length", "_kind", "children", "_bmpSrc", "visible", "exists", "fixedToCamera",
    "_tex", "x", "y", "_fw", "_fh", "scale", "anchor", "_frame", "_uvt", "_uvf",
    "_ufw", "_ufh", "_cols", "_u0", "_v0", "_u1", "_v1", "alpha", "tint",
    "rotation", "angle"
};
typedef struct {
    /* x, y, fw, fh, scale.x/y, anchor.x/y; bitwise compare preserves -0/NaN. */
    double key[8], geometry[4]; /* zero-parent x0/y0, unquantized w/h */
    JSAtom index;
    int valid;
} slot_t;
struct rf3_floor {
    JSContext *ctx; /* borrowed; destroy this handle before destroying ctx */
    JSClassID object_class;
    JSAtom atoms[A_COUNT];
    slot_t *slot;
    double *records;
    rf3_floor_stats_t stats;
};
typedef struct {
    rf3_floor_t *floor;
    JSValueConst object; /* ephemeral, owned by this call's descriptor */
    int prototypes_checked;
} reader_t;

static void release(JSContext *ctx, JSValue value)
{
    if (JS_VALUE_HAS_REF_COUNT(value)) JS_FreeValue(ctx, value);
}
static int ordinary(const rf3_floor_t *floor, JSValueConst value)
{
    return JS_IsObject(value) && !JS_IsProxy(value) &&
           JS_GetClassID(value) == floor->object_class;
}
static double number_value(JSValueConst value)
{
    return JS_VALUE_GET_TAG(value) == JS_TAG_INT ?
           (double)JS_VALUE_GET_INT(value) : JS_VALUE_GET_FLOAT64(value);
}
static int32_t to_i32(double x)
{
    if (x >= -2147483648.0 && x < 2147483648.0) return (int32_t)x;
    if (!isfinite(x)) return 0;
    x = fmod(trunc(x), 4294967296.0);
    if (x < 0.0) x += 4294967296.0;
    if (x >= 2147483648.0) x -= 4294967296.0;
    return (int32_t)x;
}
static double alpha_floor(double alpha)
{
    return floor(255.0 * alpha * 1.0);
}
static int plain_prototypes(reader_t *reader)
{
    /* HasProperty never invokes a getter, but a Proxy in the prototype chain
     * could run a 'has' trap. Reject such chains BEFORE calling HasProperty. */
    JSContext *ctx = reader->floor->ctx;
    JSValue p = JS_GetPrototype(ctx, reader->object);
    for (unsigned int depth = 0; ; depth++) {
        if (JS_IsException(p)) return -2;
        if (JS_IsNull(p)) { release(ctx, p); reader->prototypes_checked = 1; return 0; }
        if (depth == 64 || !ordinary(reader->floor, p)) { release(ctx, p); return -1; }
        JSValue next = JS_GetPrototype(ctx, p);
        release(ctx, p); p = next;
    }
}
/* 0 = own data or genuinely absent (undefined), -1 = unknown, -2 = exception.
 * require_own makes array holes/inherited slots unknown without prototype reads. */
static int data(reader_t *reader, JSAtom atom, int require_own, JSValue *value)
{
    JSContext *ctx = reader->floor->ctx;
    JSPropertyDescriptor d = { 0, JS_UNDEFINED, JS_UNDEFINED, JS_UNDEFINED };
    *value = JS_UNDEFINED;
    int found = JS_GetOwnProperty(ctx, &d, reader->object, atom);
    if (found < 0) {
        release(ctx, d.value); release(ctx, d.getter); release(ctx, d.setter); return -2;
    }
    if (found) {
        release(ctx, d.getter); release(ctx, d.setter);
        if ((d.flags & JS_PROP_TMASK) != JS_PROP_NORMAL) { release(ctx, d.value); return -1; }
        *value = d.value; return 0;
    }
    if (require_own) return -1;
    if (!reader->prototypes_checked) {
        int status = plain_prototypes(reader); if (status) return status;
    }
    int inherited = JS_HasProperty(ctx, reader->object, atom);
    return inherited < 0 ? -2 : inherited ? -1 : 0;
}
static int field_number(reader_t *reader, unsigned int field, int optional, double *value)
{
    JSValue v; int status = data(reader, reader->floor->atoms[field], 0, &v);
    if (status) return status;
    if (JS_IsNumber(v)) { *value = number_value(v); return 0; }
    if (optional && JS_IsUndefined(v)) { *value = NAN; return 0; }
    release(reader->floor->ctx, v); return -1;
}
static int field_truth(reader_t *reader, unsigned int field, int *value)
{
    JSValue v; int status = data(reader, reader->floor->atoms[field], 0, &v);
    if (status) return status;
    *value = JS_ToBool(reader->floor->ctx, v); /* ToBoolean: NEVER valueOf/getters. */
    release(reader->floor->ctx, v); return *value < 0 ? -2 : 0;
}
static int point(reader_t *reader, unsigned int field, double *x, double *y)
{
    JSValue v; int status = data(reader, reader->floor->atoms[field], 0, &v);
    if (status) return status;
    if (!ordinary(reader->floor, v)) { release(reader->floor->ctx, v); return -1; }
    reader_t p = { reader->floor, v, 0 };
    status = field_number(&p, A_X, 0, x);
    if (!status) status = field_number(&p, A_Y, 0, y);
    release(reader->floor->ctx, v); return status;
}
static int reserve(rf3_floor_t *floor, size_t count)
{
    if (count <= floor->stats.capacity) return 0;
    size_t capacity = floor->stats.capacity ? floor->stats.capacity : 32;
    while (capacity < count) {
        capacity = capacity > RF3_FLOOR_MAX_SLOTS / 2u ? RF3_FLOOR_MAX_SLOTS : capacity * 2u;
    }
    slot_t *slots = calloc(capacity, sizeof *slots);
    double *records = malloc(capacity * RF3_RETAINED_STRIDE * sizeof *records);
    if (!slots || !records) { free(slots); free(records); JS_ThrowOutOfMemory(floor->ctx); return -2; }
    size_t old = floor->stats.capacity;
    if (old) memcpy(slots, floor->slot, old * sizeof *slots);
    size_t i = old;
    for (; i < capacity; i++) {
        slots[i].index = JS_NewAtomUInt32(floor->ctx, (uint32_t)i);
        if (slots[i].index == JS_ATOM_NULL) break;
    }
    if (i != capacity) {
        for (size_t j = old; j < i; j++) JS_FreeAtom(floor->ctx, slots[j].index);
        free(slots); free(records); return -2;
    }
    free(floor->slot); free(floor->records); floor->slot = slots; floor->records = records;
    floor->stats.capacity = capacity;
    floor->stats.payload_bytes = capacity * (sizeof *slots + RF3_RETAINED_STRIDE * sizeof *records);
    floor->stats.owned_bytes = sizeof *floor + floor->stats.payload_bytes;
    floor->stats.atoms = A_COUNT + capacity;
    return 0;
}
/* Returns 1 only for a visible prepared record, 0 for an original early-out. */
static int prepare(rf3_floor_t *floor, JSValueConst object, size_t index,
                   double camera_x, double camera_y, double *record)
{
    if (!ordinary(floor, object)) return -1;
    reader_t r = { floor, object, 0 };
    /* Match the original visibility early-out BEFORE inspecting unused kind,
     * children/bitmap/prototype fields. Most parked floor slots are hidden. Own
     * data descriptors have no getter effects; unknowns still fall back atomically. */
    int visible, exists;
    int status = field_truth(&r, A_VISIBLE, &visible); if (status) return status;
    status = field_truth(&r, A_EXISTS, &exists); if (status) return status;
    if (!visible || !exists) return 0;
    double kind; status = field_number(&r, A_KIND, 0, &kind);
    if (status) return status;
    if (kind != 0.0) return -1;
    JSValue children; status = data(&r, floor->atoms[A_CHILDREN], 0, &children);
    if (status) return status;
    int nested = !JS_IsUndefined(children); release(floor->ctx, children);
    if (nested) return -1;
    int bitmap; status = field_truth(&r, A_BITMAP, &bitmap);
    if (status) return status;
    if (bitmap) return -1;
    double texture; status = field_number(&r, A_TEX, 0, &texture); if (status) return status;
    if (texture == 0.0 || isnan(texture)) return 0;
    double key[8];
    status = field_number(&r, A_X, 0, &key[0]); if (status) return status;
    status = field_number(&r, A_Y, 0, &key[1]); if (status) return status;
    status = field_number(&r, A_FW, 0, &key[2]); if (status) return status;
    status = field_number(&r, A_FH, 0, &key[3]); if (status) return status;
    status = point(&r, A_SCALE, &key[4], &key[5]); if (status) return status;
    status = point(&r, A_ANCHOR, &key[6], &key[7]); if (status) return status;
    int fixed; status = field_truth(&r, A_FIXED, &fixed); if (status) return status;
    slot_t *s = floor->slot + index;
    if (s->valid && !memcmp(s->key, key, sizeof key)) {
        floor->stats.reuses++;
    } else {
        memcpy(s->key, key, sizeof key);
        s->geometry[2] = key[2] * key[4]; s->geometry[3] = key[3] * key[5];
        /* Preserve 0 + x and each multiply/subtract, including signed zero. */
        s->geometry[0] = (0.0 + key[0]) - s->geometry[2] * key[6];
        s->geometry[1] = (0.0 + key[1]) - s->geometry[3] * key[7];
        s->valid = 1; floor->stats.prepared++;
    }
    double x = s->geometry[0] - (fixed ? 0.0 : camera_x);
    double y = s->geometry[1] - (fixed ? 0.0 : camera_y);
    if (x > 1280.0 + 8.0 || y > 720.0 + 8.0 ||
        x + s->geometry[2] < -8.0 || y + s->geometry[3] < -8.0) return 0;
    /* The ORIGINAL cull MUST precede all frame/lazy-UV reads. */
    double frame, uvt, uvf;
    status = field_number(&r, A_FRAME, 0, &frame); if (status) return status;
    int32_t clamped = to_i32(frame); if (clamped < 0) clamped = 0;
    status = field_number(&r, A_UVT, 1, &uvt); if (status) return status;
    status = field_number(&r, A_UVF, 1, &uvf); if (status) return status;
    if (uvt != texture || uvf != (double)clamped) { floor->stats.cold++; return -3; }
    /* The warm original branch does NOT read _cols/_ufw/_ufh at all. Their
     * getters/changes must stay unobserved; live cached UVs are authoritative. */
    double uv[4], alpha, tint, rotation, angle;
    status = field_number(&r, A_U0, 1, &uv[0]); if (status) return status;
    status = field_number(&r, A_V0, 1, &uv[1]); if (status) return status;
    status = field_number(&r, A_U1, 1, &uv[2]); if (status) return status;
    status = field_number(&r, A_V1, 1, &uv[3]); if (status) return status;
    status = field_number(&r, A_ALPHA, 0, &alpha); if (status) return status;
    status = field_number(&r, A_TINT, 0, &tint); if (status) return status;
    status = field_number(&r, A_ROTATION, 0, &rotation); if (status) return status;
    status = field_number(&r, A_ANGLE, 0, &angle); if (status) return status;
    double rot = rotation + angle * 0.017453292519943295;
    if (rot != 0.0 && !isnan(rot)) return -1;
    uint32_t color = 0xff000000u | ((uint32_t)to_i32(tint) & 0x00ffffffu);
    double aa = alpha_floor(alpha);
    color = ((uint32_t)to_i32(aa) << 24) | (color & 0x00ffffffu);
    record[0] = texture;
    memcpy(record + 1, s->geometry, sizeof s->geometry);
    for (unsigned int i = 0; i < 4; i++) record[5 + i] = (double)to_i32(uv[i] * 4096.0);
    record[9] = color >= 0x80000000u ? (double)color - 4294967296.0 : (double)color;
    record[10] = fixed ? 1.0 : 0.0; record[11] = 0.0;
    return 1;
}

rf3_floor_t *rf3_floor_create(JSContext *ctx)
{
    if (!ctx || JS_HasException(ctx)) return NULL;
    rf3_floor_t *floor = calloc(1, sizeof *floor);
    if (!floor) { JS_ThrowOutOfMemory(ctx); return NULL; }
    floor->ctx = ctx;
    JSValue plain = JS_NewObject(ctx);
    if (JS_IsException(plain)) { free(floor); return NULL; }
    floor->object_class = JS_GetClassID(plain); release(ctx, plain);
    for (unsigned int i = 0; i < A_COUNT; i++) {
        floor->atoms[i] = JS_NewAtom(ctx, names[i]);
        if (floor->atoms[i] == JS_ATOM_NULL) { rf3_floor_destroy(floor); return NULL; }
    }
    floor->stats.owned_bytes = sizeof *floor; floor->stats.atoms = A_COUNT;
    return floor;
}
void rf3_floor_destroy(rf3_floor_t *floor)
{
    if (!floor) return;
    for (unsigned int i = 0; i < A_COUNT; i++)
        if (floor->atoms[i] != JS_ATOM_NULL) JS_FreeAtom(floor->ctx, floor->atoms[i]);
    for (size_t i = 0; i < floor->stats.capacity; i++) JS_FreeAtom(floor->ctx, floor->slot[i].index);
    free(floor->slot); free(floor->records); free(floor);
}
int rf3_floor_camera_guard(rf3_floor_t *floor, JSContext *ctx, JSValueConst camera)
{
    if (!ctx || JS_HasException(ctx)) return RF3_FLOOR_EXCEPTION;
    if (!floor || ctx != floor->ctx) {
        JS_ThrowTypeError(ctx, "invalid retained-floor camera context");
        return RF3_FLOOR_EXCEPTION;
    }
    if (!ordinary(floor, camera)) return RF3_FLOOR_FALLBACK;
    reader_t reader = { floor, camera, 0 };
    const unsigned int axes[2] = { A_X, A_Y };
    for (unsigned int i = 0; i < 2; i++) {
        JSValue value;
        int status = data(&reader, floor->atoms[axes[i]], 1, &value);
        if (status) return status;
        int numeric = JS_IsNumber(value);
        release(ctx, value);
        if (!numeric) return RF3_FLOOR_FALLBACK;
    }
    return 0;
}
ptrdiff_t rf3_floor_emit(rf3_floor_t *floor, JSContext *ctx, JSValueConst children,
                         int32_t *commands, size_t capacity, size_t used, double camera_x, double camera_y)
{
    if (!floor || !ctx) return RF3_FLOOR_EXCEPTION;
    floor->stats.calls++;
    if (JS_HasException(ctx)) { floor->stats.exceptions++; return RF3_FLOOR_EXCEPTION; }
    if (ctx != floor->ctx || (capacity && !commands) ||
        capacity > (size_t)PTRDIFF_MAX / RF3_RETAINED_COMMAND_STRIDE / sizeof *commands) {
        JS_ThrowTypeError(ctx, "invalid retained-floor context or command buffer");
        floor->stats.exceptions++; return RF3_FLOOR_EXCEPTION;
    }
    int status = -1;
    if (!JS_IsArray(children) || JS_IsProxy(children)) goto failed;
    reader_t array = { floor, children, 0 };
    JSValue length; status = data(&array, floor->atoms[A_LENGTH], 1, &length);
    if (status) goto failed;
    if (!JS_IsNumber(length)) { release(ctx, length); status = -1; goto failed; }
    double n = number_value(length);
    if (!(n >= 0.0 && n <= RF3_FLOOR_MAX_SLOTS && trunc(n) == n)) { status = -1; goto failed; }
    size_t count = (size_t)n; floor->stats.slots = count;
    status = reserve(floor, count); if (status) goto failed;
    size_t records = 0;
    for (size_t i = 0; i < count; i++) {
        floor->stats.scans++;
        JSValue object; status = data(&array, floor->slot[i].index, 1, &object);
        if (status) goto failed;
        status = prepare(floor, object, i, camera_x, camera_y, floor->records + records * RF3_RETAINED_STRIDE);
        release(ctx, object);
        if (status < 0) goto failed;
        records += status != 0;
    }
    ptrdiff_t end = rf3_retained_emit(commands, capacity, used, floor->records, records, camera_x, camera_y);
    if (end < 0) { status = -1; goto failed; }
    floor->stats.emitted += (uint64_t)((size_t)end - (used < capacity ? used : capacity));
    return end;
failed:
    if (status == -2 || JS_HasException(ctx)) { floor->stats.exceptions++; return RF3_FLOOR_EXCEPTION; }
    if (status != -3) floor->stats.unknown++;
    return RF3_FLOOR_FALLBACK;
}
void rf3_floor_invalidate(rf3_floor_t *floor)
{
    if (floor) for (size_t i = 0; i < floor->stats.capacity; i++) floor->slot[i].valid = 0;
}
const rf3_floor_stats_t *rf3_floor_stats(const rf3_floor_t *floor)
{
    return floor ? &floor->stats : NULL;
}
