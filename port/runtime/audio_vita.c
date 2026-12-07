/*
 * PS Vita audio backend: one sceAudioOut port (44.1 kHz, stereo, 16-bit) fed by a mixer thread.
 *
 * The game plays 25 Ogg effects and 7 MP3 tracks. Effects are decoded once with stb_vorbis and
 * kept as 16-bit PCM (the whole set is a few MB); music is streamed because a decoded track would
 * be 10-20 MB.
 *
 * Two real-hardware reports shaped this file:
 *
 *  - "background music is silent": the shim passed a Phaser volume (0..1) as if it were 0..255, so
 *    the gain rounded to 0. The volume scale is now documented per entry point and every path
 *    clamps explicitly.
 *  - "the music buzzes / hums on the device" while the emulator sounded fine. The mixer was
 *    correct (a captured grain stream is bit-identical to an offline resample), but every 8192
 *    frames of output it decoded a whole 186 ms chunk inside one 11.6 ms grain, so the audio thread
 *    overran its deadline about five times a second. On a 3 GHz host that burst is 0.1 ms; on a
 *    444 MHz A9 it is several milliseconds, and the port repeats or gaps the buffer, which is heard
 *    as a buzz. Decoding is now bounded per grain (a small ring is topped up every grain), the
 *    thread runs above the frame loop instead of below it, and grain overruns are counted so a
 *    device log can prove the fix.
 *
 * The device also has no hardware integer divider, so the mixer is integer-only from end to end:
 * positions are 12.12 fixed point and the final gain is a shift, not a division by 255.
 */
#include "rf3_audio.h"

#include <psp2/audioout.h>
#include <psp2/kernel/threadmgr.h>
#include <psp2/rtc.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "minimp3_ex.h"

/* Declared here instead of including stb_vorbis.c: the two decoders define helpers with the same
 * names (get_bits), so each lives in its own translation unit. */
extern int stb_vorbis_decode_filename(const char *filename, int *channels, int *sample_rate,
                                      short **output);

#define SAMPLE_RATE 44100 /* real hardware accepts 44.1k; the emulator only allows 48k */
#define OUT_RATE_ALT 48000
#define CHANNELS 2
#define GRAIN 512 /* frames per sceAudioOutOutput call (~11.6 ms at 44.1k) */
#define MAX_VOICES 16
#define MAX_KEYS 96

/* 12.12 fixed point: 32767 * 4096 still fits an int, so a lerp never needs 64-bit maths and the
 * Cortex-A9 (which has no integer divider) never sees a divide in the sample loop. */
#define FIXBITS 12
#define FIXONE (1 << FIXBITS)

/* Music ring: about 93 ms of audio held at a time, topped up a little every grain. */
#define MUSIC_CHUNK 4096
#define MUSIC_LOW 1024
#define MUSIC_STEP 512

typedef struct {
	char key[64];
	char path[192];
	short *pcm; /* decoded interleaved stereo at the source rate, owned */
	int frames;
	unsigned step; /* source frames per output frame, 12.12 */
} sfx_t;

typedef struct {
	int sfx;       /* index into g_sfx, -1 = free */
	unsigned pos;  /* 12.12 frame position */
	int loop;
	int volume;    /* 0..255 */
} voice_t;

static sfx_t g_sfx[MAX_KEYS];
static int g_sfx_count;
static voice_t g_voices[MAX_VOICES];

static mp3dec_ex_t g_music;
static int g_music_open;
static int g_music_volume = 180;
static int g_music_count;
static int g_music_dbg;

static int g_port = -1;
static SceUID g_thread = -1;
static volatile int g_running;
static volatile int g_play_count;
static volatile int g_peak; /* loudest sample since the last query, proves the mixer is live */
static int g_out_rate = SAMPLE_RATE;
static unsigned g_sfx_step = FIXONE; /* 44100 -> out rate, 12.12 */

/* Two grains so a driver that is still copying the previous one can never see it rewritten. */
static short g_mix[2][GRAIN * 2];
static int g_mix_idx;

/* Grain health, logged every couple of seconds and exposed in the frame log. */
static volatile int g_grain_count;
static volatile int g_grain_late;   /* grain took longer than one grain period */
static volatile int g_out_errors;   /* sceAudioOutOutput returned an error */
static volatile unsigned g_grain_max_us;
static const char *g_last_out_error;

static unsigned rate_to_step(int src_rate, int out_rate)
{
	if (src_rate <= 0 || out_rate <= 0)
		return FIXONE;
	/* Round to nearest so 22050 -> 44100 is exactly 2048 (ratio 0.5, no drift). */
	unsigned long long v = ((unsigned long long)src_rate << FIXBITS) + (unsigned)out_rate / 2;
	return (unsigned)(v / (unsigned long long)out_rate);
}

static int16_t *decode_ogg(const char *path, int *frames_out, unsigned *step_out)
{
	int channels = 0, rate = 0;
	short *out = NULL;
	int frames = stb_vorbis_decode_filename(path, &channels, &rate, &out);
	if (frames <= 0 || !out) {
		if (out)
			free(out);
		return NULL;
	}
	if (channels <= 0)
		channels = 1;
	/* Convert to interleaved stereo. The source rate is kept and resampled by the voice's own
	 * step, because the effects are a mix of 44.1 kHz stereo, 44.1 kHz mono and 22.05 kHz mono —
	 * treating every file as 44.1 kHz stereo played the 22.05 kHz ones at double speed. */
	short *stereo = malloc((size_t)frames * 2 * sizeof(short));
	if (!stereo) {
		free(out);
		return NULL;
	}
	for (int i = 0; i < frames; i++) {
		short l = out[i * channels];
		short r = channels > 1 ? out[(i * channels) + 1] : l;
		stereo[i * 2] = l;
		stereo[i * 2 + 1] = r;
	}
	free(out);
	*frames_out = frames;
	*step_out = rate_to_step(rate, g_out_rate);
	return (int16_t *)stereo;
}

void rf3_audio_register(const char *key, const char *path)
{
	if (g_sfx_count >= MAX_KEYS || !key || !path)
		return;
	snprintf(g_sfx[g_sfx_count].key, sizeof g_sfx[g_sfx_count].key, "%s", key);
	snprintf(g_sfx[g_sfx_count].path, sizeof g_sfx[g_sfx_count].path, "%s", path);
	g_sfx[g_sfx_count].pcm = NULL;
	g_sfx[g_sfx_count].frames = 0;
	g_sfx[g_sfx_count].step = g_sfx_step;
	g_sfx_count++;
}

static sfx_t *find_sfx(const char *key)
{
	for (int i = 0; i < g_sfx_count; i++)
		if (!strcmp(g_sfx[i].key, key))
			return &g_sfx[i];
	return NULL;
}

static sfx_t *ensure_decoded(const char *key)
{
	sfx_t *s = find_sfx(key);
	if (!s)
		return NULL;
	if (!__atomic_load_n(&s->pcm, __ATOMIC_ACQUIRE)) {
		int frames = 0;
		unsigned step = g_sfx_step;
		int16_t *pcm = decode_ogg(s->path, &frames, &step);
		if (!pcm)
			return NULL;
		s->frames = frames;
		s->step = step;
		__atomic_store_n(&s->pcm, pcm, __ATOMIC_RELEASE);
	}
	return s;
}

/* volume and key are the mixer's native units: 0..255. The shim converts Phaser's 0..1. */
int rf3_audio_play(const char *key, int loop, int volume)
{
	sfx_t *s = ensure_decoded(key);
	if (!s) {
		/* A missing key or an undecodable file was silent before: say so once. */
		if (!find_sfx(key))
			rf3_audio_log("sound: no route registered for '%s'", key);
		else
			rf3_audio_log("sound: cannot decode '%s'", key);
		return 0;
	}
	for (int i = 0; i < MAX_VOICES; i++) {
		if (__atomic_load_n(&g_voices[i].sfx, __ATOMIC_ACQUIRE) < 0) {
			/* M87: Initialize payload fields BEFORE release-publishing sfx index so the
			 * audio thread on another Cortex-A9 core never observes stale pos/loop/vol. */
			g_voices[i].pos = 0;
			g_voices[i].loop = loop;
			g_voices[i].volume = volume < 0 ? 180 : (volume > 255 ? 255 : volume);
			__atomic_store_n(&g_voices[i].sfx, (int)(s - g_sfx), __ATOMIC_RELEASE);
			g_play_count++;
			return i + 1;
		}
	}
	return 0;
}

void rf3_audio_stop(const char *key)
{
	sfx_t *s = find_sfx(key);
	if (!s)
		return;
	int idx = (int)(s - g_sfx);
	for (int i = 0; i < MAX_VOICES; i++)
		if (__atomic_load_n(&g_voices[i].sfx, __ATOMIC_ACQUIRE) == idx)
			__atomic_store_n(&g_voices[i].sfx, -1, __ATOMIC_RELEASE);
}

void rf3_audio_stop_all(void)
{
	for (int i = 0; i < MAX_VOICES; i++)
		__atomic_store_n(&g_voices[i].sfx, -1, __ATOMIC_RELEASE);
}

/* The decoder is not thread-safe and opening a 200 KB track takes milliseconds, so the frame
 * loop only posts a request: the audio thread applies it at the start of a grain. States are
 * IDLE (nothing pending), REQUEST (posted, not yet taken) and APPLYING (the thread owns the
 * decoder). The poster waits for IDLE before rewriting the path, so the copy cannot tear. */
enum { MUSIC_IDLE = 0, MUSIC_REQUEST = 1, MUSIC_APPLYING = 2 };
static volatile int g_music_req;
static char g_music_req_path[256];
static int g_music_req_vol;

/* Chunk state: written only by the audio thread (music_fill/next_frame), reset on open.
 *
 * The seven tracks are 22.05 kHz MONO mp3s (checked with mp3dec_ex: hz=22050 channels=1), while
 * the device port runs at 44.1 or 48 kHz stereo. Two bugs came from assuming otherwise:
 *   - treating the decoder output as interleaved stereo pairs halved the frame count and played
 *     two consecutive mono samples as L/R, i.e. roughly double speed;
 *   - stretching by 44100/out_rate instead of the track's own rate transposed the music.
 * The decoder output is converted explicitly by channel count into a stereo chunk, and the
 * per-track step comes from mp3dec's own header. */
static short g_music_raw[MUSIC_CHUNK * 2];  /* decoder output at info.channels */
static short g_music_chunk[MUSIC_CHUNK * 2]; /* resampled interleaved stereo */
static int g_music_frames;                  /* frames in g_music_chunk */
static unsigned g_music_pos;                /* 12.12 play position inside the chunk */
static unsigned g_music_step = FIXONE;      /* source frames per output frame for this track */

/* Appends at most max_frames decoded frames. Bounded on purpose: the audio thread calls this once
 * per grain, so the work per grain is a few hundred samples instead of a whole 8192-frame chunk. */
static int music_fill(int max_frames)
{
	if (!g_music_open || max_frames <= 0)
		return 0;
	/* Compact once past the half-way mark so the append always has a tail of room. */
	if (g_music_pos > (unsigned)((MUSIC_CHUNK / 2) << FIXBITS)) {
		int i0 = (int)(g_music_pos >> FIXBITS);
		int keep = g_music_frames - i0;
		if (keep < 0)
			keep = 0;
		if (keep > 0)
			memmove(g_music_chunk, g_music_chunk + i0 * 2, (size_t)keep * 2 * sizeof(short));
		g_music_frames = keep;
		g_music_pos = (unsigned)((int)g_music_pos - (i0 << FIXBITS));
	}
	int room = MUSIC_CHUNK - g_music_frames;
	if (room <= 0)
		return 0;
	int want_frames = room < max_frames ? room : max_frames;
	if (want_frames > MUSIC_CHUNK)
		want_frames = MUSIC_CHUNK;
	int ch = g_music.info.channels > 0 ? g_music.info.channels : 2;
	if (ch > 2)
		ch = 2;
	size_t want = (size_t)want_frames * (size_t)ch;
	size_t got = 0;
	int rewound = 0;
	while (got < want) {
		/* A single read may legitimately return fewer samples than asked for. */
		size_t r = mp3dec_ex_read(&g_music, g_music_raw + got, want - got);
		if (r == 0) {
			if (rewound)
				break;
			if (mp3dec_ex_seek(&g_music, 0) != 0)
				break;
			rewound = 1;
			continue;
		}
		got += r;
	}
	int frames = (int)(got / (size_t)ch);
	for (int i = 0; i < frames; i++) {
		short l = g_music_raw[i * ch];
		short r = ch > 1 ? g_music_raw[(i * ch) + 1] : l;
		g_music_chunk[(g_music_frames + i) * 2] = l;
		g_music_chunk[((g_music_frames + i) * 2) + 1] = r;
	}
	g_music_frames += frames;
	return frames;
}

static int music_open_now(const char *path, int volume)
{
	if (g_music_open) {
		mp3dec_ex_close(&g_music);
		g_music_open = 0;
	}
	g_music_frames = 0;
	g_music_pos = 0;
	if (!path || !path[0])
		return 0;
	/* M87: Only ever seek to 0 on loop, so skip full-MP3 frame scanning on open. */
	if (mp3dec_ex_open(&g_music, path, MP3D_DO_NOT_SCAN) != 0) {
		rf3_audio_log("music: cannot open %s", path);
		return 0;
	}
	g_music_open = 1;
	g_music_count++;
	g_music_step = rate_to_step(g_music.info.hz, g_out_rate);
	/* The caller always states the volume now (0..255, 0 = muted). The old "only assign when
	 * > 0" rule kept a stale gain and made a bad 0..1 caller silently stay quiet. */
	__atomic_store_n(&g_music_volume, volume < 0 ? 0 : (volume > 255 ? 255 : volume), __ATOMIC_RELEASE);
	g_music_dbg = 0;
	/* Prefill only the low-water mark: a track change then costs one bounded fill instead of a
	 * full chunk, and the steady-state top-up keeps the ring above MUSIC_LOW anyway. */
	music_fill(MUSIC_LOW);
	g_grain_max_us = 0; /* report steady-state grains, not the open burst */
	rf3_audio_log("music: open '%s' samples=%lu rate=%d ch=%d vol=%d step=%.3f", path,
	              (unsigned long)g_music.samples, g_music.info.hz, g_music.info.channels,
	              g_music_volume, (double)g_music_step / (double)FIXONE);
	if (g_music_dbg < 1) {
		int pk = 0;
		for (int i = 0; i < g_music_frames * 2; i++) {
			int a = g_music_chunk[i] < 0 ? -g_music_chunk[i] : g_music_chunk[i];
			if (a > pk)
				pk = a;
		}
		rf3_audio_log("music: chunk frames=%d peak=%d", g_music_frames, pk);
		g_music_dbg++;
	}
	return 1;
}

static void music_apply_request(void)
{
	if (__atomic_load_n(&g_music_req, __ATOMIC_ACQUIRE) != MUSIC_REQUEST)
		return;
	__atomic_store_n(&g_music_req, MUSIC_APPLYING, __ATOMIC_RELAXED);
	music_open_now(g_music_req_path, g_music_req_vol);
	__atomic_store_n(&g_music_req, MUSIC_IDLE, __ATOMIC_RELEASE);
}

static void music_post(const char *path, int volume)
{
	if (!__atomic_load_n(&g_running, __ATOMIC_ACQUIRE)) {
		music_open_now(path, volume);
		return;
	}
	/* M87: Yield instead of pure CPU spin, with a bounded timeout so a stalled audio thread
	 * cannot deadlock the frame loop. */
	int waited_ms = 0;
	while (__atomic_load_n(&g_music_req, __ATOMIC_ACQUIRE) != MUSIC_IDLE) {
		if (!__atomic_load_n(&g_running, __ATOMIC_ACQUIRE) || waited_ms >= 200)
			return;
		sceKernelDelayThread(1000);
		waited_ms++;
	}
	snprintf(g_music_req_path, sizeof g_music_req_path, "%s", path ? path : "");
	g_music_req_vol = volume;
	__atomic_store_n(&g_music_req, MUSIC_REQUEST, __ATOMIC_RELEASE);
}

int rf3_audio_music_play(const char *path, int volume)
{
	if (!path)
		return 0;
	music_post(path, volume);
	return 1;
}

void rf3_audio_music_stop(void) { music_post(NULL, 0); }

void rf3_audio_music_set_volume(int volume)
{
	__atomic_store_n(&g_music_volume, volume < 0 ? 0 : (volume > 255 ? 255 : volume), __ATOMIC_RELEASE);
}

static inline int clamp16(int v) { return v > 32767 ? 32767 : (v < -32768 ? -32768 : v); }

static void mix_grain(short *out, int frames)
{
	memset(out, 0, (size_t)frames * 2 * sizeof(short));
	for (int v = 0; v < MAX_VOICES; v++) {
		voice_t *vo = &g_voices[v];
		int sfx_idx = __atomic_load_n(&vo->sfx, __ATOMIC_ACQUIRE);
		if (sfx_idx < 0 || sfx_idx >= g_sfx_count)
			continue;
		sfx_t *s = &g_sfx[sfx_idx];
		const short *pcm = __atomic_load_n(&s->pcm, __ATOMIC_ACQUIRE);
		if (!pcm || s->frames < 2) {
			__atomic_store_n(&vo->sfx, -1, __ATOMIC_RELEASE);
			continue;
		}
		const int vol = vo->volume;
		const unsigned step = s->step;
		unsigned pos = vo->pos;
		for (int i = 0; i < frames; i++) {
			unsigned i0 = pos >> FIXBITS;
			if ((int)i0 >= s->frames - 1) {
				if (vo->loop) {
					pos = 0;
					i0 = 0;
				} else {
					__atomic_store_n(&vo->sfx, -1, __ATOMIC_RELEASE);
					break;
				}
			}
			const unsigned fr = pos & (FIXONE - 1);
			const short *p = pcm + (int)i0 * 2;
			const int sl = ((int)p[0] * (int)(FIXONE - fr) + (int)p[2] * (int)fr) >> FIXBITS;
			const int sr = ((int)p[1] * (int)(FIXONE - fr) + (int)p[3] * (int)fr) >> FIXBITS;
			/* vol is 0..255: >>8 is 255/256 of unity, i.e. no audible change and no divide. */
			out[i * 2] = (short)clamp16(out[i * 2] + ((sl * vol) >> 8));
			out[i * 2 + 1] = (short)clamp16(out[i * 2 + 1] + ((sr * vol) >> 8));
			pos += step;
		}
		vo->pos = pos;
	}
	int mvol = __atomic_load_n(&g_music_volume, __ATOMIC_ACQUIRE);
	if (g_music_open && mvol > 0) {
		const int vol = mvol;
		for (int i = 0; i < frames; i++) {
			unsigned i0 = g_music_pos >> FIXBITS;
			if ((int)i0 >= g_music_frames - 1) {
				if (music_fill(MUSIC_STEP) <= 0)
					break;
				i0 = g_music_pos >> FIXBITS;
				if ((int)i0 >= g_music_frames - 1)
					break;
			}
			const unsigned fr = g_music_pos & (FIXONE - 1);
			const short *p = g_music_chunk + (int)i0 * 2;
			const int ml = ((int)p[0] * (int)(FIXONE - fr) + (int)p[2] * (int)fr) >> FIXBITS;
			const int mr = ((int)p[1] * (int)(FIXONE - fr) + (int)p[3] * (int)fr) >> FIXBITS;
			out[i * 2] = (short)clamp16(out[i * 2] + ((ml * vol) >> 8));
			out[i * 2 + 1] = (short)clamp16(out[i * 2 + 1] + ((mr * vol) >> 8));
			g_music_pos += g_music_step;
		}
	}
}

static int audio_thread(unsigned int argc, void *argv)
{
	(void)argc;
	(void)argv;
	/* One grain in microseconds; anything longer than this is a missed deadline. */
	const unsigned grain_us = (unsigned)((GRAIN * 1000000ull) / (unsigned)g_out_rate);
	while (__atomic_load_n(&g_running, __ATOMIC_ACQUIRE)) {
		unsigned t0 = (unsigned)sceKernelGetSystemTimeWide();
		music_apply_request();
		/* Top the ring up every grain, so decoding is spread instead of bursting once per
		 * chunk (that burst is what made the device buzz). */
		if (g_music_open && __atomic_load_n(&g_music_volume, __ATOMIC_ACQUIRE) > 0 &&
		    g_music_frames - (int)(g_music_pos >> FIXBITS) < MUSIC_LOW)
			music_fill(MUSIC_STEP);
		short *buf = g_mix[g_mix_idx];
		mix_grain(buf, GRAIN);
		for (int i = 0; i < GRAIN * 2; i++) {
			int a = buf[i] < 0 ? -buf[i] : buf[i];
			if (a > g_peak)
				g_peak = a;
		}
		/* Only OUR work counts against the deadline: sceAudioOutOutput blocks on purpose (that is
		 * how the port paces the thread), so charging its wait time would report every grain
		 * late. */
		unsigned dt = (unsigned)sceKernelGetSystemTimeWide() - t0;
		if (dt > g_grain_max_us)
			g_grain_max_us = dt;
		if (dt > grain_us)
			g_grain_late++;
		int rc = sceAudioOutOutput(g_port, buf);
		if (rc < 0) {
			g_out_errors++;
			if (!g_last_out_error)
				g_last_out_error = "sceAudioOutOutput";
			/* M87: Prevent 100% CPU spin storm when output fails (e.g. during suspend). */
			sceKernelDelayThread(grain_us);
		}
		g_grain_count++;
		if ((g_grain_count & 0xFF) == 0 && (g_grain_late || g_out_errors))
			rf3_audio_log("audio: grains=%d late=%d max=%.1fms out_err=%d", g_grain_count,
			              g_grain_late, (double)g_grain_max_us / 1000.0, g_out_errors);
		g_mix_idx ^= 1;
	}
	return sceKernelExitDeleteThread(0);
}

int rf3_audio_init(void)
{
	for (int i = 0; i < MAX_VOICES; i++)
		g_voices[i].sfx = -1;
	g_out_rate = SAMPLE_RATE;
	g_port = sceAudioOutOpenPort(SCE_AUDIO_OUT_PORT_TYPE_MAIN, GRAIN, g_out_rate,
	                             SCE_AUDIO_OUT_MODE_STEREO);
	if (g_port < 0) {
		/* Vita3K only accepts 48 kHz; real hardware takes 44.1k and this branch never runs. */
		g_out_rate = OUT_RATE_ALT;
		g_port = sceAudioOutOpenPort(SCE_AUDIO_OUT_PORT_TYPE_MAIN, GRAIN, g_out_rate,
		                             SCE_AUDIO_OUT_MODE_STEREO);
	}
	if (g_port < 0) {
		rf3_audio_log("audio: sceAudioOutOpenPort failed 0x%08x", g_port);
		return -1;
	}
	g_sfx_step = rate_to_step(SAMPLE_RATE, g_out_rate);
	rf3_audio_log("audio: port open, %d Hz out (source 44100)", g_out_rate);
	__atomic_store_n(&g_running, 1, __ATOMIC_RELEASE);
	/* M87: Main thread runs at raw user priority 0x60 (vita_runtime.c); try raw 0x50 first
	 * so the mixer genuinely outranks the frame loop, falling back to 0x100000E0 / 0x10000100.
	 * Stack raised 32 KiB -> 64 KiB because mp3dec_decode_frame alone uses ~18.3 KiB of stack. */
	static const int prio_ladder[] = { 0x50, 0x100000E0, 0x10000100 };
	for (unsigned i = 0; i < sizeof prio_ladder / sizeof prio_ladder[0]; i++) {
		g_thread = sceKernelCreateThread("rf3_audio", audio_thread, prio_ladder[i], 0x10000, 0, 0, NULL);
		if (g_thread >= 0) {
			if (i)
				rf3_audio_log("audio: thread priority fallback 0x%08x", prio_ladder[i] | 0u);
			break;
		}
		rf3_audio_log("audio: thread priority 0x%08x rejected 0x%08x", prio_ladder[i] | 0u, g_thread);
	}
	if (g_thread < 0) {
		rf3_audio_log("audio: thread create failed 0x%08x", g_thread);
		__atomic_store_n(&g_running, 0, __ATOMIC_RELEASE);
		return -1;
	}
	sceKernelStartThread(g_thread, 0, NULL);
	return 0;
}

void rf3_audio_shutdown(void)
{
	__atomic_store_n(&g_running, 0, __ATOMIC_RELEASE);
	int thread_stopped = 1;
	if (g_thread >= 0) {
		SceUInt timeout = 500000; /* 500 ms bounded wait so a stalled driver never hangs exit */
		int wrc = sceKernelWaitThreadEnd(g_thread, NULL, &timeout);
		if (wrc == (int)0x80028005)
			thread_stopped = 0;
		g_thread = -1;
	}
	if (thread_stopped) {
		rf3_audio_music_stop();
		if (g_port >= 0) {
			sceAudioOutReleasePort(g_port);
			g_port = -1;
		}
		for (int i = 0; i < g_sfx_count; i++) {
			free(g_sfx[i].pcm);
			g_sfx[i].pcm = NULL;
		}
	}
	rf3_audio_log("audio: final grains=%d late=%d max=%.2fms out_err=%d", g_grain_count,
	              g_grain_late, (double)g_grain_max_us / 1000.0, g_out_errors);
}

int rf3_audio_play_count(void) { return g_play_count; }

int rf3_audio_peak(void)
{
	int p = g_peak;
	g_peak = 0;
	return p;
}
int rf3_audio_key_count(void) { return g_sfx_count; }
int rf3_audio_music_count(void) { return g_music_count; }

int rf3_audio_voice_count(void)
{
	int n = 0;
	for (int i = 0; i < MAX_VOICES; i++)
		if (__atomic_load_n(&g_voices[i].sfx, __ATOMIC_ACQUIRE) >= 0)
			n++;
	return n;
}

int rf3_audio_late_grains(void) { return g_grain_late; }
int rf3_audio_out_errors(void) { return g_out_errors; }
