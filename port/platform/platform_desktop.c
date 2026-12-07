// platform_desktop.c -- headless host platform: software framebuffer, scripted input.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <time.h>
#include <unistd.h>
#include <errno.h>
#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>

#include "rf3_runtime.h"

static double t0 = 0;
static double now(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
}

double rf3_now_ms(void) { return now() - t0; }

void rf3_log(const char *fmt, ...)
{
	va_list ap;
	va_start(ap, fmt);
	vfprintf(stderr, fmt, ap);
	va_end(ap);
	fputc('\n', stderr);
}

int rf3_platform_init(rf3_platform_t *p, const char *title, int w, int h)
{
	(void)title;
	t0 = now();
	memset(p, 0, sizeof *p);
	p->width = w;
	p->height = h;
	rf3r_init(w, h);
	rf3r_ortho(w, h);
	return 0;
}

void rf3_platform_poll(rf3_platform_t *p, rf3_input_t *in)
{
	memset(in, 0, sizeof *in);
	p->now_ms = rf3_now_ms();
}

void rf3_platform_swap(rf3_platform_t *p) { (void)p; }

void rf3_platform_delay(int ms)
{
	if (ms > 0) {
		struct timespec ts;
		ts.tv_sec = ms / 1000;
		ts.tv_nsec = (long)(ms % 1000) * 1000000L;
		nanosleep(&ts, NULL);
	}
}

void rf3_platform_shutdown(rf3_platform_t *p) { (void)p; rf3r_shutdown(); }

void *rf3_read_file(const char *path, size_t *size)
{
	FILE *f = fopen(path, "rb");
	if (!f)
		return NULL;
	if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
	long n = ftell(f);
	if (n < 0 || fseek(f, 0, SEEK_SET) != 0) { fclose(f); return NULL; }
	void *buf = malloc(n ? (size_t)n : 1); // empty stored strings are valid
	if (!buf) { fclose(f); return NULL; }
	if (fread(buf, 1, (size_t)n, f) != (size_t)n) {
		free(buf);
		buf = NULL;
	}
	fclose(f);
	if (size)
		*size = (size_t)n;
	return buf;
}

int rf3_write_file(const char *path, const void *data, size_t size)
{
	if (!path || !path[0])
		return -1;
	/* Reject non-regular targets (e.g. directories) and unwritable existing files
	 * before creating a sibling .tmp so failed writes leave directory metadata untouched. */
	struct stat st;
	if (lstat(path, &st) == 0) {
		if (!S_ISREG(st.st_mode))
			return -1;
		if (access(path, W_OK) != 0)
			return -1;
	}
	char tmp[512];
	int tn = snprintf(tmp, sizeof tmp, "%s.tmp", path);
	if (tn < 0 || (size_t)tn >= sizeof tmp)
		return -1;
	FILE *f = fopen(tmp, "wb");
	if (!f)
		return -1;
	size_t n = size ? fwrite(data, 1, size, f) : 0;
	int closed = fclose(f);
	if (n != size || closed != 0) {
		unlink(tmp);
		return -1;
	}
	if (rename(tmp, path) != 0) {
		unlink(tmp);
		return -1;
	}
	return 0;
}

int rf3_delete_file(const char *path)
{
	return unlink(path) == 0 || errno == ENOENT ? 0 : -1;
}

int rf3_visit_files(const char *directory, rf3_file_visitor visitor, void *opaque)
{
	if (!visitor) return -1;
	DIR *dir = opendir(directory);
	if (!dir) return errno == ENOENT ? 0 : -1;
	int result = 0;
	for (;;) {
		errno = 0;
		struct dirent *entry = readdir(dir);
		if (!entry) {
			if (errno) result = -1;
			break;
		}
		struct stat st;
		if (fstatat(dirfd(dir), entry->d_name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
			if (errno == ENOENT) continue; // removed between readdir and stat
			result = -1;
			break;
		}
		if (!S_ISREG(st.st_mode)) continue;
		result = visitor(entry->d_name, opaque);
		if (result) break;
	}
	if (closedir(dir) != 0 && result == 0) result = -1;
	return result;
}

int rf3_capture_ppm(const char *path)
{
	uint32_t *fb = rf3r_framebuffer();
	if (!fb)
		return -1;
	int w = rf3r_width(), h = rf3r_height();
	FILE *f = fopen(path, "wb");
	if (!f)
		return -1;
	fprintf(f, "P6\n%d %d\n255\n", w, h);
	uint8_t *row = malloc((size_t)w * 3);
	for (int y = 0; y < h; y++) {
		for (int x = 0; x < w; x++) {
			uint32_t c = fb[(size_t)y * w + x];
			row[x * 3 + 0] = (c >> 16) & 0xff;
			row[x * 3 + 1] = (c >> 8) & 0xff;
			row[x * 3 + 2] = c & 0xff;
		}
		fwrite(row, 1, (size_t)w * 3, f);
	}
	free(row);
	fclose(f);
	return 0;
}
