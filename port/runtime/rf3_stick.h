// rf3_stick.h -- M76 analog stick -> 4-way digital direction converter with hysteresis.
// Shared verbatim by app/game_main.c and strict/ASan C unit tests.
#pragma once

#include <math.h>
#include <stdint.h>
#include "rf3_runtime.h"

#define RF3_STICK_ENTER   0.50f
#define RF3_STICK_RELEASE 0.35f

typedef struct {
	uint32_t dir; /* 0 or one of RF3_BTN_UP / DOWN / LEFT / RIGHT */
} rf3_stick_state_t;

static inline uint32_t rf3_stick_4way(rf3_stick_state_t *st, float x, float y)
{
	if (!st)
		return 0;
	if (!isfinite(x)) x = 0.0f;
	if (!isfinite(y)) y = 0.0f;

	float ax = fabsf(x);
	float ay = fabsf(y);

	/* Strong deflection (>= ENTER) picks the dominant axis cleanly, allowing smooth
	 * roll transitions (e.g. Right -> Down) without passing through center, while never
	 * emitting two orthogonal bits at once. */
	if (ax >= RF3_STICK_ENTER || ay >= RF3_STICK_ENTER) {
		if (ax >= ay)
			st->dir = (x < 0.0f) ? RF3_BTN_LEFT : RF3_BTN_RIGHT;
		else
			st->dir = (y < 0.0f) ? RF3_BTN_UP : RF3_BTN_DOWN;
		return st->dir;
	}

	/* Hysteresis hold between RELEASE and ENTER prevents chatter near the deadzone edge. */
	switch (st->dir) {
	case RF3_BTN_LEFT:
		if (x <= -RF3_STICK_RELEASE) return RF3_BTN_LEFT;
		break;
	case RF3_BTN_RIGHT:
		if (x >= RF3_STICK_RELEASE) return RF3_BTN_RIGHT;
		break;
	case RF3_BTN_UP:
		if (y <= -RF3_STICK_RELEASE) return RF3_BTN_UP;
		break;
	case RF3_BTN_DOWN:
		if (y >= RF3_STICK_RELEASE) return RF3_BTN_DOWN;
		break;
	default:
		break;
	}

	st->dir = 0;
	return 0;
}
