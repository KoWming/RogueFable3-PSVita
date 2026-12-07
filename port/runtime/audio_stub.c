#include "rf3_audio.h"

#include <stdio.h>
#include <string.h>

#define MAX_KEYS 96

typedef struct {
	char key[64];
	char path[192];
} entry_t;

static entry_t g_entries[MAX_KEYS];
static int g_entry_count;
static int g_play_count;
static int g_voice_count;
static int g_music_count;

int rf3_audio_init(void) { return 0; }
void rf3_audio_shutdown(void) {}

void rf3_audio_register(const char *key, const char *path)
{
	if (g_entry_count >= MAX_KEYS || !key || !path)
		return;
	snprintf(g_entries[g_entry_count].key, 64, "%s", key);
	snprintf(g_entries[g_entry_count].path, 192, "%s", path);
	g_entry_count++;
}

int rf3_audio_play(const char *key, int loop, int volume)
{
	(void)loop;
	(void)volume;
	for (int i = 0; i < g_entry_count; i++) {
		if (!strcmp(g_entries[i].key, key)) {
			g_play_count++;
			g_voice_count++;
			return i + 1;
		}
	}
	return 0;
}

void rf3_audio_stop(const char *key)
{
	(void)key;
	if (g_voice_count > 0)
		g_voice_count--;
}

void rf3_audio_stop_all(void) { g_voice_count = 0; }

int rf3_audio_music_play(const char *path, int volume)
{
	(void)volume;
	if (path) g_music_count++;
	return 1;
}

void rf3_audio_music_stop(void) {}
void rf3_audio_music_set_volume(int volume) { (void)volume; }

int rf3_audio_play_count(void) { return g_play_count; }
int rf3_audio_voice_count(void) { return g_voice_count; }
int rf3_audio_key_count(void) { return g_entry_count; }
int rf3_audio_peak(void) { return 0; }
int rf3_audio_music_count(void) { return g_music_count; }
int rf3_audio_late_grains(void) { return 0; }
int rf3_audio_out_errors(void) { return 0; }
