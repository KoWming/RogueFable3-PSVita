#pragma once

/*
 * Audio for the port: 25 Ogg Vorbis sound effects and 7 MP3 music tracks from the original game.
 *
 * Both formats are decoded on the device (stb_vorbis / minimp3). Effects are decoded whole and
 * cached (the set is small), music is streamed because one track decoded to 16-bit stereo PCM is
 * 10-20 MB. The mixer runs on its own thread so the frame loop never blocks on audio.
 *
 * The desktop backend keeps the same API but produces no sound: it counts plays so the scripted
 * tests can assert that the game asked for them.
 */

/* Provided by the host so the backend can log into the same stream as the rest. */
void rf3_audio_log(const char *fmt, ...);

int rf3_audio_init(void);
void rf3_audio_shutdown(void);

/* Registers a sound key -> file path mapping; the game loads sounds by key. */
void rf3_audio_register(const char *key, const char *path);

int rf3_audio_play(const char *key, int loop, int volume);
void rf3_audio_stop(const char *key);
void rf3_audio_stop_all(void);

int rf3_audio_music_play(const char *path, int volume);
void rf3_audio_music_stop(void);
void rf3_audio_music_set_volume(int volume);

/* Diagnostics (logged at exit, also visible to JS through __rf3.audio_stats). */
int rf3_audio_play_count(void);
int rf3_audio_voice_count(void);
int rf3_audio_key_count(void);
int rf3_audio_music_count(void);
int rf3_audio_peak(void);

/* Grain health of the audio thread (0 on backends without a real mixer). "late" counts grains that
 * took longer than one grain period, i.e. deadlines the hardware could hear as a stutter/buzz. */
int rf3_audio_late_grains(void);
int rf3_audio_out_errors(void);
