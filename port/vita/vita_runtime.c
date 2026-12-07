/*
 * vita_runtime.c - startup settings most Vita ports forget.
 *
 * Copy into <project>/vita/ and call vita_runtime_init() first thing in main().
 * Numbers are starting points. Budget the SUM of everything that lives in MAIN memory:
 *   newlib heap + thread stacks + sceLibc heap + vitaGL RAM pool + any AllocMemBlock arenas
 * against 256 MiB (default) or 365 MiB (param.sfo ATTRIBUTE2=12). See references/runtime.md.
 */
#include <psp2/kernel/clib.h>
#include <psp2/kernel/processmgr.h>
#include <psp2/kernel/threadmgr.h>
#include <psp2/io/stat.h>
#include <psp2/io/dirent.h>
#include <psp2/io/fcntl.h>
#include <psp2/power.h>

#include <stdio.h>
#include <string.h>

/* malloc() is backed by ONE memblock of this size taken at startup. If it exceeds free MAIN memory,
 * newlib silently ends up with an empty heap and every malloc fails (boot crash with no log).
 * M58: lowered from 192 MiB to 128 MiB. Real Vita M49 core dump MEM_BLK_INFO showed 192 MiB heap
 * + 33 MiB USER_RW textures + 8 MiB rings + 8 MiB stack + 4 MiB sceLibc + 5 MiB ELF ≈ 250 / 256 MiB
 * (< 6 MiB free MAIN RAM), while QuickJS peaks at ~26-45 MiB (GC threshold 64 MiB). Keeping 128 MiB
 * leaves > 64 MiB free MAIN RAM for SceGxm, vita2d, SceCommonDialog, and plugins. */
unsigned int _newlib_heap_size_user = 128 * 1024 * 1024;

/* Sony libc heap, used by Sony libraries (not by newlib malloc). */
unsigned int sceLibcHeapSize = 4 * 1024 * 1024;

/* Main-thread stack. The default is small and undocumented; deep recursion crashes silently. */
const unsigned int sceUserMainThreadStackSize = 8 * 1024 * 1024;

/* Lower = higher priority. 0x60 (96) is a common choice for game threads. */
const int sceUserMainThreadPriority = 0x60;

#define VITA_DATA_DIR "ux0:data/RogueFable3"
#define VITA_LEGACY_DATA_DIR "ux0:data/rf3"

/* M92: Non-destructively copy legacy save_*.dat files from ux0:data/rf3 into ux0:data/RogueFable3
 * on first boot if the new directory has no saves yet, preserving player progress across upgrades. */
static void migrate_legacy_saves(void)
{
	int has_new_save = 0;
	SceUID dfd = sceIoDopen(VITA_DATA_DIR);
	if (dfd >= 0) {
		SceIoDirent ent;
		for (;;) {
			memset(&ent, 0, sizeof ent);
			if (sceIoDread(dfd, &ent) <= 0) break;
			size_t n = strlen(ent.d_name);
			if (SCE_S_ISREG(ent.d_stat.st_mode) && n >= 9 &&
			    !strncmp(ent.d_name, "save_", 5) && !strcmp(ent.d_name + n - 4, ".dat")) {
				has_new_save = 1;
				break;
			}
		}
		sceIoDclose(dfd);
	}
	if (has_new_save) return;

	SceUID lfd = sceIoDopen(VITA_LEGACY_DATA_DIR);
	if (lfd < 0) return;
	int copied = 0;
	SceIoDirent ent;
	for (;;) {
		memset(&ent, 0, sizeof ent);
		if (sceIoDread(lfd, &ent) <= 0) break;
		size_t n = strlen(ent.d_name);
		if (!SCE_S_ISREG(ent.d_stat.st_mode) || n < 9 ||
		    strncmp(ent.d_name, "save_", 5) || strcmp(ent.d_name + n - 4, ".dat"))
			continue;
		char srcp[256], dstp[256];
		if (snprintf(srcp, sizeof srcp, "%s/%s", VITA_LEGACY_DATA_DIR, ent.d_name) >= (int)sizeof srcp)
			continue;
		if (snprintf(dstp, sizeof dstp, "%s/%s", VITA_DATA_DIR, ent.d_name) >= (int)sizeof dstp)
			continue;
		SceUID in = sceIoOpen(srcp, SCE_O_RDONLY, 0);
		if (in < 0) continue;
		SceUID out = sceIoOpen(dstp, SCE_O_WRONLY | SCE_O_CREAT | SCE_O_TRUNC, 0777);
		if (out >= 0) {
			unsigned char buf[4096];
			int ok = 1;
			for (;;) {
				int r = (int)sceIoRead(in, buf, sizeof buf);
				if (r == 0) break;
				if (r < 0) { ok = 0; break; }
				int w = (int)sceIoWrite(out, buf, (unsigned int)r);
				if (w != r) { ok = 0; break; }
			}
			sceIoClose(out);
			if (ok) copied++;
			else sceIoRemove(dstp);
		}
		sceIoClose(in);
	}
	sceIoDclose(lfd);
	if (copied > 0)
		sceClibPrintf("vita_runtime: migrated %d save files from %s -> %s\n",
		              copied, VITA_LEGACY_DATA_DIR, VITA_DATA_DIR);
}

/* Create the writable data directory. app0: (the bundle and default cwd) is read-only. */
static void ensure_data_dir(void)
{
	sceIoMkdir("ux0:data", 0777);
	sceIoMkdir(VITA_DATA_DIR, 0777);
	migrate_legacy_saves();
}

/* Common port clocks (Halo CE, Quake II, GTA SA, fheroes2). Return values are ignored on purpose:
 * whether a safe eboot may set these, and whether 500 MHz works, is unverified: test on hardware. */
static void set_clocks(void)
{
	scePowerSetArmClockFrequency(444);
	scePowerSetBusClockFrequency(222);
	scePowerSetGpuClockFrequency(222);
	scePowerSetGpuXbarClockFrequency(166);
}

/* Pin the calling thread to user core 0..2 (masks verified in a shipping port). */
void vita_pin_thread_to_core(int core)
{
	static const int masks[3] = { 0x10000, 0x20000, 0x40000 };
	if (core >= 0 && core < 3)
		sceKernelChangeThreadCpuAffinityMask(sceKernelGetThreadId(), masks[core]);
}

void vita_runtime_init(void)
{
	set_clocks();
	ensure_data_dir();
	sceClibPrintf("vita_runtime: heap=%u MiB stack=%u MiB\n",
	              _newlib_heap_size_user >> 20, sceUserMainThreadStackSize >> 20);
}
