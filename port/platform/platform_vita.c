// platform_vita.c -- PS Vita platform: vitaGL, sceCtrl, sceIo.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <math.h>
#include <malloc.h>
#include <psp2/io/dirent.h>

#include <psp2/kernel/processmgr.h>
#include <psp2/kernel/threadmgr.h>
#include <psp2/kernel/clib.h>
#include <psp2/ctrl.h>
#include <psp2/touch.h>
#include <psp2/io/fcntl.h>
#include <psp2/io/stat.h>
#include <psp2/power.h>

#include "rf3_runtime.h"

void vita_runtime_init(void);

/* Wall clock, not process time. M51: the device overlay measured 45 ms per frame while the
 * real rate was 8-11 fps. sceKernelGetProcessTimeWide() is the CPU time charged to this
 * process, so time the main thread spends blocked (vblank wait, I/O, pre-emption) does not
 * advance it: every dt, FPS value and profile phase was under-reported on hardware. */
double rf3_now_ms(void) { return (double)sceKernelGetSystemTimeWide() / 1000.0; }

void rf3_log(const char *fmt, ...)
{
	char buf[1024];
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(buf, sizeof buf, fmt, ap);
	va_end(ap);
	sceClibPrintf("%s\n", buf);
}

int rf3_platform_init(rf3_platform_t *p, const char *title, int w, int h)
{
	(void)title;
	memset(p, 0, sizeof *p);
	p->width = w;
	p->height = h;
	vita_runtime_init();
	scePowerSetArmClockFrequency(444);
	sceCtrlSetSamplingMode(SCE_CTRL_MODE_ANALOG_WIDE);
	sceTouchSetSamplingState(SCE_TOUCH_PORT_FRONT, SCE_TOUCH_SAMPLING_STATE_START);
	rf3r_init(w, h);
	rf3r_ortho(w, h);
	p->now_ms = rf3_now_ms();
	return 0;
}

static uint32_t map_buttons(unsigned int b)
{
	uint32_t r = 0;
	if (b & SCE_CTRL_CROSS) r |= RF3_BTN_CROSS;
	if (b & SCE_CTRL_CIRCLE) r |= RF3_BTN_CIRCLE;
	if (b & SCE_CTRL_SQUARE) r |= RF3_BTN_SQUARE;
	if (b & SCE_CTRL_TRIANGLE) r |= RF3_BTN_TRIANGLE;
	if (b & SCE_CTRL_UP) r |= RF3_BTN_UP;
	if (b & SCE_CTRL_DOWN) r |= RF3_BTN_DOWN;
	if (b & SCE_CTRL_LEFT) r |= RF3_BTN_LEFT;
	if (b & SCE_CTRL_RIGHT) r |= RF3_BTN_RIGHT;
	if (b & SCE_CTRL_LTRIGGER) r |= RF3_BTN_L;
	if (b & SCE_CTRL_RTRIGGER) r |= RF3_BTN_R;
	if (b & SCE_CTRL_START) r |= RF3_BTN_START;
	if (b & SCE_CTRL_SELECT) r |= RF3_BTN_SELECT;
	return r;
}

static uint32_t g_held = 0;
static uint32_t g_power_tick_cnt = 0;

void rf3_platform_poll(rf3_platform_t *p, rf3_input_t *in)
{
	SceCtrlData pad;
	memset(in, 0, sizeof *in);
	if (sceCtrlPeekBufferPositive(0, &pad, 1) > 0) {
		uint32_t held = map_buttons(pad.buttons);
		in->held = held;
		in->pressed = held & ~g_held;
		in->released = g_held & ~held;
		g_held = held;
		in->lx = (pad.lx - 128) / 127.0f;
		in->ly = (pad.ly - 128) / 127.0f;
		in->rx = (pad.rx - 128) / 127.0f;
		in->ry = (pad.ry - 128) / 127.0f;
		if (in->lx < -1.0f) in->lx = -1.0f; else if (in->lx > 1.0f) in->lx = 1.0f;
		if (in->ly < -1.0f) in->ly = -1.0f; else if (in->ly > 1.0f) in->ly = 1.0f;
		if (in->rx < -1.0f) in->rx = -1.0f; else if (in->rx > 1.0f) in->rx = 1.0f;
		if (in->ry < -1.0f) in->ry = -1.0f; else if (in->ry > 1.0f) in->ry = 1.0f;
	}
	SceTouchData td;
	if (sceTouchPeek(SCE_TOUCH_PORT_FRONT, &td, 1) > 0 && td.reportNum > 0) {
		in->touch_active = 1;
		int tx = td.report[0].x * 960 / 1920;
		int ty = td.report[0].y * 544 / 1088;
		in->touch_x = tx < 0 ? 0 : (tx > 959 ? 959 : tx);
		in->touch_y = ty < 0 ? 0 : (ty > 543 ? 543 : ty);
	}
	/* M58/M76: keep Vita display/suspend timer alive during touch/stick-only play or auto-explore. */
	if (in->held || in->touch_active ||
	    fabsf(in->lx) > 0.35f || fabsf(in->ly) > 0.35f ||
	    fabsf(in->rx) > 0.35f || fabsf(in->ry) > 0.35f ||
	    (++g_power_tick_cnt % 60u) == 0u)
		sceKernelPowerTick(SCE_KERNEL_POWER_TICK_DISABLE_AUTO_SUSPEND);
	p->now_ms = rf3_now_ms();
}

void rf3_platform_swap(rf3_platform_t *p) { (void)p; }

void rf3_platform_delay(int ms)
{
	if (ms > 0)
		sceKernelDelayThread((SceUInt32)ms * 1000);
}

void rf3_platform_shutdown(rf3_platform_t *p)
{
	(void)p;
	rf3r_shutdown();
}

// sceIo uses encoded errno values; this SDK has no named ENOENT constant.
#define RF3_IO_ENOENT UINT32_C(0x80010002)

int rf3_delete_file(const char *path)
{
	int result = sceIoRemove(path);
	return result >= 0 || (uint32_t)result == RF3_IO_ENOENT ? 0 : -1;
}

int rf3_visit_files(const char *directory, rf3_file_visitor visitor, void *opaque)
{
	if (!visitor) return -1;
	SceUID fd = sceIoDopen(directory);
	if (fd < 0) return (uint32_t)fd == RF3_IO_ENOENT ? 0 : -1;
	int result = 0;
	for (;;) {
		SceIoDirent entry;
		memset(&entry, 0, sizeof entry);
		int count = sceIoDread(fd, &entry);
		if (count <= 0) {
			if (count < 0) result = -1;
			break;
		}
		if (!SCE_S_ISREG(entry.d_stat.st_mode)) continue;
		result = visitor(entry.d_name, opaque);
		if (result) break;
	}
	if (sceIoDclose(fd) < 0 && result == 0) result = -1;
	return result;
}

int rf3_capture_ppm(const char *path)
{
	// vita2d has no readback path; emulator/hardware screenshots are taken externally.
	(void)path;
	return -1;
}

void *rf3_read_file(const char *path, size_t *size)
{
	SceUID fd = sceIoOpen(path, SCE_O_RDONLY, 0);
	if (fd < 0)
		return NULL;
	SceOff n = sceIoLseek(fd, 0, SCE_SEEK_END);
	if (n < 0 || n > (SceOff)0x40000000 || sceIoLseek(fd, 0, SCE_SEEK_SET) < 0) {
		sceIoClose(fd);
		return NULL;
	}
	size_t want = (size_t)n;
	uint8_t *buf = (uint8_t *)malloc(want ? want : 1); // do not confuse an empty value with a missing key
	if (!buf) { sceIoClose(fd); return NULL; }
	/* M87: Loop sceIoRead so multi-MB files (font_atlas.bin, jsbc.bin) survive partial reads. */
	size_t got = 0;
	while (got < want) {
		int chunk = (int)sceIoRead(fd, buf + got, (unsigned int)(want - got));
		if (chunk <= 0) {
			sceIoClose(fd);
			free(buf);
			return NULL;
		}
		got += (size_t)chunk;
	}
	sceIoClose(fd);
	if (size)
		*size = want;
	return buf;
}

int rf3_write_file(const char *path, const void *data, size_t size)
{
	// Write-and-replace, never in place. Vita3K (and some sceIo backends) ignore
	// SCE_O_TRUNC, so a shorter save written over a longer one left the previous
	// bytes at the tail: the file parsed as "JSON + trailing garbage" and
	// JSON.parse threw "unexpected data at the end" inside gs.create(), which
	// aborted state creation and left the screen black forever.
	// M75/M87: unlink stale .tmp before writing, loop writes for multi-MB files, and
	// preserve the previous file in .bak until the new rename succeeds (rolling back
	// .bak -> path if rename fails instead of destroying both copies).
	char tmp[600], bak[600];
	int tn = snprintf(tmp, sizeof tmp, "%s.tmp", path);
	int bn = snprintf(bak, sizeof bak, "%s.bak", path);
	if (tn < 0 || (size_t)tn >= sizeof tmp || bn < 0 || (size_t)bn >= sizeof bak)
		return -1;
	sceIoRemove(tmp);
	SceUID fd = sceIoOpen(tmp, SCE_O_WRONLY | SCE_O_CREAT | SCE_O_TRUNC, 0777);
	if (fd < 0)
		return -1;
	const uint8_t *p = (const uint8_t *)data;
	size_t off = 0;
	while (off < size) {
		int chunk = (int)sceIoWrite(fd, p + off, (unsigned int)(size - off));
		if (chunk <= 0) {
			sceIoClose(fd);
			sceIoRemove(tmp);
			return -1;
		}
		off += (size_t)chunk;
	}
	if (sceIoClose(fd) < 0) {
		sceIoRemove(tmp);
		return -1;
	}
	/* M95: Fast-path brand-new files (1 stat + 1 rename instead of 4 metadata syscalls),
	 * and avoid redundant sceIoRemove(bak) on normal overwrites unless a stale .bak exists. */
	SceIoStat st;
	if (sceIoGetstat(path, &st) < 0) {
		if (sceIoRename(tmp, path) >= 0)
			return 0;
	}
	int had_bak = (sceIoRename(path, bak) >= 0);
	if (!had_bak) {
		sceIoRemove(bak);
		had_bak = (sceIoRename(path, bak) >= 0);
		if (!had_bak)
			sceIoRemove(path); /* path absent or un-renamable: ensure destination is clear */
	}
	if (sceIoRename(tmp, path) < 0) {
		if (had_bak)
			sceIoRename(bak, path); /* restore previous valid save on rename error */
		sceIoRemove(tmp);
		return -1;
	}
	if (had_bak)
		sceIoRemove(bak);
	return 0;
}
