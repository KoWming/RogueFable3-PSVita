// phaser.js -- a Phaser 2.11 subset that maps the game's display list onto the native
// renderer. It is not a general Phaser: it implements the objects this game instantiates
// (Group/Image/Sprite/Text/Button/BitmapData), the loader/cache, input and time, and turns
// every visible object into one command per draw into __rf3.cmds.
//
// Design points that matter for speed on a Cortex-A9:
//  * nothing is drawn through canvas: text becomes glyph quads from the baked CJK atlas,
//    sprites become textured quads, so no per-frame texture uploads happen at all;
//  * the whole scene is walked once per frame in JS and submitted as one int32 command
//    buffer (one JS->C call per frame instead of one per sprite);
//  * objects that are off-screen or invisible are skipped before writing any command.
(function (g) {
	var P = {};
	var CMD_MAX = 40000;
	// Host overrides both flags per configuration (game_main.c JS_SetPropertyStr).
	var __rf3DisableExploreFast = (typeof __rf3DisableExploreFast !== 'undefined') ? __rf3DisableExploreFast : false;
	var __rf3DisableBmpRectUpload = (typeof __rf3DisableBmpRectUpload !== 'undefined') ? __rf3DisableBmpRectUpload : false;
	/* must match CMD_STRIDE in app/game_main.c */
	var CMD_STRIDE = 13;
	var RF3_HAS_NODE = (typeof __rf3 !== 'undefined' && __rf3 && ('node_version' in __rf3) && __rf3.node_version === 1);
	var RF3_NODE_NEW = RF3_HAS_NODE ? __rf3.node_new : null;
	var RF3_NODE_PROTO = RF3_HAS_NODE ? __rf3.node_proto : null;
	var RF3_UI_WATCH = RF3_HAS_NODE ? __rf3.node_ui_watch : null;
	var RF3_UI_REV = RF3_HAS_NODE ? __rf3.ui_geom_rev : null;
	var RF3_UI_BUMP = RF3_HAS_NODE ? __rf3.ui_geom_bump : null;
	var RF3_HAS_SEARCH = (typeof __rf3 !== 'undefined' && __rf3 && ('search_version' in __rf3) && __rf3.search_version === 1);
	var RF3_SEARCH_FP = RF3_HAS_SEARCH ? __rf3.search_find_path : null;
	var RF3_SEARCH_FU = RF3_HAS_SEARCH ? __rf3.search_find_unexplored : null;
	var RF3_HAS_WORLD = (typeof __rf3 !== 'undefined' && __rf3 && ('world_version' in __rf3) && __rf3.world_version === 1);
	var RF3_WORLD_LOS = RF3_HAS_WORLD ? __rf3.world_los : null;
	var RF3_WORLD_MM = RF3_HAS_WORLD ? __rf3.world_minimap : null;
	var RF3_WORLD_UTMS = RF3_HAS_WORLD ? __rf3.world_utms : null;

	// ---------------------------------------------------------------- Signal
	function Signal() { this._l = []; }
	Signal.prototype.getNumListeners = function () { return this._l.length; };
	Signal.prototype.has = function (fn) { for (var i = 0; i < this._l.length; i++) if (this._l[i].fn === fn) return true; return false; };
	Signal.prototype.add = function (fn, ctx) { this._l.push({ fn: fn, ctx: ctx }); return this; };
	Signal.prototype.addOnce = function (fn, ctx) { this._l.push({ fn: fn, ctx: ctx, once: 1 }); return this; };
	Signal.prototype.remove = function (fn, ctx) {
		for (var i = this._l.length - 1; i >= 0; i--) if (this._l[i].fn === fn && this._l[i].ctx === ctx) this._l.splice(i, 1);
		return this;
	};
	Signal.prototype.removeAll = function () { this._l.length = 0; return this; };
	Signal.prototype.has = function (fn) { for (var i = 0; i < this._l.length; i++) if (this._l[i].fn === fn) return true; return false; };
	Signal.prototype.dispatch = function () {
		if (this._l.length === 0) return this;
		var a = arguments, l = this._l.slice();
		for (var i = 0; i < l.length; i++) {
			var e = l[i];
			if (e.once) this.remove(e.fn, e.ctx);
			e.fn.apply(e.ctx || null, a);
		}
		return this;
	};
	P.Signal = Signal;

	// ---------------------------------------------------------------- math / geometry
	P.Math = {
		PI2: Math.PI * 2,
		degToRad: function (d) { return d * 0.017453292519943295; },
		radToDeg: function (r) { return r * 57.29577951308232; },
		clamp: function (v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; },
		between: function (a, b) { return Math.floor(Math.random() * (b - a + 1) + a); },
		wrap: function (v, lo, hi) { return v < lo ? hi - ((lo - v) % (hi - lo)) : v > hi ? lo + ((v - hi) % (hi - lo)) : v; },
		wrapValue: function (v, lo, hi) { var r = hi - lo; return v - Math.floor((v - lo) / r) * r; },
		snapTo: function (v, s) { return Math.floor(v / s) * s; },
		snapToFloor: function (v, s) { return Math.floor(v / s) * s; },
		snapToCeil: function (v, s) { return Math.ceil(v / s) * s; },
		distance: function (x1, y1, x2, y2) { var dx = x1 - x2, dy = y1 - y2; return Math.sqrt(dx * dx + dy * dy); },
		angleBetween: function (x1, y1, x2, y2) { return Math.atan2(y2 - y1, x2 - x1); }
	};
	P.Easing = {
		Linear: { None: function (k) { return k; } },
		Quadratic: { In: function (k) { return k * k; }, Out: function (k) { return -k * (k - 2); }, InOut: function (k) { return (k *= 2) < 1 ? 0.5 * k * k : -0.5 * (--k * (k - 2) - 1); } },
		Cubic: { In: function (k) { return k * k * k; }, Out: function (k) { return --k * k * k + 1; }, InOut: function (k) { return (k *= 2) < 1 ? 0.5 * k * k * k : 0.5 * ((k -= 2) * k * k + 2); } },
		Linear2: function (k) { return k; }
	};
	P.Easing.Default = P.Easing.Linear.None;

	function Point(x, y) { this.x = x || 0; this.y = y || 0; }
	Point.prototype.set = function (x, y) { this.x = x; this.y = y; return this; };
	Point.prototype.setTo = function (x, y) { return this.set(x, y); };
	Point.prototype.copyFrom = function (p) { this.x = p.x; this.y = p.y; return this; };
	Point.prototype.copyTo = function (p) { p.x = this.x; p.y = this.y; return p; };
	Point.prototype.add = function (x, y) { this.x += x; this.y += y; return this; };
	Point.prototype.subtract = function (x, y) { this.x -= x; this.y -= y; return this; };
	Point.prototype.multiply = function (x, y) { this.x *= x; this.y *= y; return this; };
	Point.prototype.divide = function (x, y) { this.x /= x; this.y /= y; return this; };
	Point.prototype.equals = function (p) { return p.x === this.x && p.y === this.y; };
	Point.prototype.distance = function (p) { var dx = this.x - p.x, dy = this.y - p.y; return Math.sqrt(dx * dx + dy * dy); };
	Point.prototype.clone = function () { return new Point(this.x, this.y); };
	Point.prototype.normalize = function () { var l = Math.sqrt(this.x * this.x + this.y * this.y) || 1; this.x /= l; this.y /= l; return this; };
	Point.prototype.rotate = function (x, y, angle, asDegrees) {
		var cos = Math.cos(asDegrees ? angle * 0.017453292519943295 : angle);
		var sin = Math.sin(asDegrees ? angle * 0.017453292519943295 : angle);
		var dx = this.x - x, dy = this.y - y;
		this.x = x + cos * dx - sin * dy;
		this.y = y + sin * dx + cos * dy;
		return this;
	};
	Point.prototype.angle = function (p) { return Math.atan2(p ? p.y - this.y : -this.y, p ? p.x - this.x : -this.x); };
	// statics (tile-map-display.js uses Phaser.Point.rotate)
	Point.add = function (a, b, out) { out = out || new Point(); out.x = a.x + b.x; out.y = a.y + b.y; return out; };
	Point.subtract = function (a, b, out) { out = out || new Point(); out.x = a.x - b.x; out.y = a.y - b.y; return out; };
	Point.multiply = function (a, b, out) { out = out || new Point(); out.x = a.x * b.x; out.y = a.y * b.y; return out; };
	Point.distance = function (a, b) { var dx = a.x - b.x, dy = a.y - b.y; return Math.sqrt(dx * dx + dy * dy); };
	Point.angleBetween = function (a, b) { return Math.atan2(b.y - a.y, b.x - a.x); };
	Point.rotate = function (a, x, y, angle, asDegrees, distance) {
		var rad = asDegrees ? angle * 0.017453292519943295 : angle;
		var dx = a.x - x, dy = a.y - y, cos = Math.cos(rad), sin = Math.sin(rad);
		a.x = x + cos * dx - sin * dy;
		a.y = y + sin * dx + cos * dy;
		return a;
	};
	Point.centroid = function (list, out) {
		out = out || new Point();
		var sx = 0, sy = 0;
		for (var i = 0; i < list.length; i++) { sx += list[i].x; sy += list[i].y; }
		out.x = sx / list.length; out.y = sy / list.length;
		return out;
	};
	Point.interpolate = function (a, b, f, out) { out = out || new Point(); out.x = a.x + (b.x - a.x) * f; out.y = a.y + (b.y - a.y) * f; return out; };
	Point.parse = function (o, x, y) {
		if (typeof o === 'string') { var parts = o.split(','); return new Point(parseFloat(parts[0]) || x || 0, parseFloat(parts[1]) || y || 0); }
		return new Point(o && o.x !== undefined ? o.x : x || 0, o && o.y !== undefined ? o.y : y || 0);
	};
	P.Point = Point;

	function Rectangle(x, y, w, h) { this.x = x || 0; this.y = y || 0; this.width = w || 0; this.height = h || 0; }
	Object.defineProperty(Rectangle.prototype, 'right', { get: function () { return this.x + this.width; } });
	Object.defineProperty(Rectangle.prototype, 'bottom', { get: function () { return this.y + this.height; } });
	Object.defineProperty(Rectangle.prototype, 'centerX', { get: function () { return this.x + this.width / 2; } });
	Object.defineProperty(Rectangle.prototype, 'centerY', { get: function () { return this.y + this.height / 2; } });
	Rectangle.prototype.setTo = function (x, y, w, h) { this.x = x; this.y = y; this.width = w; this.height = h; return this; };
	Rectangle.prototype.contains = function (x, y) { return x >= this.x && x <= this.x + this.width && y >= this.y && y <= this.y + this.height; };
	Rectangle.prototype.intersects = function (r) { return !(r.x > this.right || r.right < this.x || r.y > this.bottom || r.bottom < this.y); };
	Rectangle.prototype.clone = function () { return new Rectangle(this.x, this.y, this.width, this.height); };
	Rectangle.prototype.copyFrom = function (r) { this.x = r.x; this.y = r.y; this.width = r.width; this.height = r.height; return this; };
	Rectangle.prototype.copyTo = function (r) { r.x = this.x; r.y = this.y; r.width = this.width; r.height = this.height; return r; };
	Rectangle.prototype.setBounds = function (x, y, w, h) { this.x = x; this.y = y; this.width = w; this.height = h; return this; };
	P.Rectangle = Rectangle;

	// ---------------------------------------------------------------- keyboard
	P.Keyboard = {
		A: 65, B: 66, C: 67, D: 68, E: 69, F: 70, G: 71, H: 72, I: 73, J: 74, K: 75, L: 76, M: 77,
		N: 78, O: 79, P: 80, Q: 81, R: 82, S: 83, T: 84, U: 85, V: 86, W: 87, X: 88, Y: 89, Z: 90,
		ZERO: 48, ONE: 49, TWO: 50, THREE: 51, FOUR: 52, FIVE: 53, SIX: 54, SEVEN: 55, EIGHT: 56, NINE: 57,
		NUMPAD_0: 96, NUMPAD_1: 97, NUMPAD_2: 98, NUMPAD_3: 99, NUMPAD_4: 100, NUMPAD_5: 101,
		NUMPAD_6: 102, NUMPAD_7: 103, NUMPAD_8: 104, NUMPAD_9: 105, NUMPAD_ADD: 107, NUMPAD_SUBTRACT: 109,
		NUMPAD_DECIMAL: 110, NUMPAD_DIVIDE: 111, NUMPAD_MULTIPLY: 106,
		UP: 38, DOWN: 40, LEFT: 37, RIGHT: 39, SPACE: 32, SPACEBAR: 32, ENTER: 13, ESC: 27, SHIFT: 16, TAB: 9,
		BACKSPACE: 8, CONTROL: 17, ALT: 18, CAPS_LOCK: 20, DELETE: 46, HOME: 36, END: 35,
		PAGE_UP: 33, PAGE_DOWN: 34, INSERT: 45, F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117,
		F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
		PERIOD: 190, COMMA: 188, SEMICOLON: 186, OPEN_BRACKET: 219, CLOSED_BRACKET: 221,
		SLASH: 191, BACKSLASH: 220, MINUS: 189, PLUS: 187, QUOTES: 222
	};
	P.Key = function (game, keycode) {
		this.game = game;
		this.keyCode = keycode;
		this.isDown = false;
		this.isUp = true;
		this.timeDown = 0;
		this.duration = 0;
		this.repeats = 0;
		this.altKey = false;
		this.ctrlKey = false;
		this.shiftKey = false;
		this.onDown = new Signal();
		this.onUp = new Signal();
	};
	P.Key.prototype.update = function () {};

	// ---------------------------------------------------------------- clock / RNG
	function RandomDataGenerator(seed) {
		this.sow = function () {};
	}
	RandomDataGenerator.prototype.frac = function () { return Math.random(); };
	RandomDataGenerator.prototype.realInRange = function (a, b) { return a + Math.random() * (b - a); };
	RandomDataGenerator.prototype.integerInRange = function (a, b) { return Math.floor(Math.random() * (b - a + 1) + a); };
	RandomDataGenerator.prototype.between = RandomDataGenerator.prototype.integerInRange;
	RandomDataGenerator.prototype.pick = function (a) { return a[Math.floor(Math.random() * a.length)]; };
	RandomDataGenerator.prototype.weightedPick = function (a) {
		var t = 0, i;
		for (i = 0; i < a.length; i++) t += 1 / (i + 1);
		t = Math.random() * t;
		for (i = 0; i < a.length; i++) { t -= 1 / (i + 1); if (t <= 0) return a[i]; }
		return a[a.length - 1];
	};
	RandomDataGenerator.prototype.uuid = function () { return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16); }); };
	P.RandomDataGenerator = RandomDataGenerator;
	var rng = new RandomDataGenerator();

	P.ArrayUtils = {
		getRandomItem: function (a, start, len) { start = start || 0; len = len || a.length; return a[start + Math.floor(Math.random() * len)]; },
		shuffle: function (a) { for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t = a[i]; a[i] = a[j]; a[j] = t; } return a; },
		numberArray: function (s, e) { var r = []; for (var i = s; i <= e; i++) r.push(i); return r; }
	};

	// ---------------------------------------------------------------- cache
	function Cache() {
		this._images = {};
		this._sheets = {};
		this._json = {};
		this._sounds = {};
		this._fonts = {};
	}
	Cache.prototype.addImage = function (key, texId) {
		var w = __rf3.tex_w(texId), h = __rf3.tex_h(texId);
		if (window.__rf3UiPrescale && window.__rf3UiPrescale[key]) {
			var nt = __rf3.tex_prescale(texId, 0, 0);
			if (nt > 0) {
				var ow = __rf3.tex_file_w(nt), oh = __rf3.tex_file_h(nt);
				var f = 2 * __rf3.view_scale();
				texId = nt;
				this._images[key] = { tex: texId, width: ow, height: oh,
					ufw: Math.ceil(ow * f), ufh: Math.ceil(oh * f) };
				return;
			}
		}
		this._images[key] = { tex: texId, width: w, height: h };
	};
	Cache.prototype.getImage = function (key, full) {
		var im = this._images[key];
		if (!im) return null;
		if (full) return im;
		return { width: im.width, height: im.height, key: key };
	};
	Cache.prototype.checkImageKey = function (key) { return !!this._images[key]; };
	// Phaser's signature is (key, url, data, frameWidth, frameHeight) and `data` may be a canvas
	// (src/loader.js:174 passes `gs.darkTileset.canvas`); our own loader passes a texture id and
	// only four arguments. Accept both, and resolve a BitmapData/canvas to its texture.
	Cache.prototype.addSpriteSheet = function (key, a, b, c, d) {
		var texId, fw, fh;
		if (d !== undefined) { texId = b || c; fw = c; fh = d; }
		else { texId = a; fw = b; fh = c; }
		if (texId && typeof texId === 'object') {
			if (texId._bmpd) texId = texId._bmpd.tex();
			else if (texId._isBmp) texId = texId.tex();
			else if (texId._tex) texId = texId._tex;
			else texId = 0;
		}
		var w = __rf3.tex_w(texId || 0), h = __rf3.tex_h(texId || 0);
		if (window.__rf3UiPrescale && window.__rf3UiPrescale[key]) {
			var nt = __rf3.tex_prescale(texId, fw, fh);
			if (nt > 0) {
				var f = 2 * __rf3.view_scale();
				texId = nt;
				w = __rf3.tex_w(texId);
				h = __rf3.tex_h(texId);
				var ufw = Math.ceil(fw * f), ufh = Math.ceil(fh * f);
				this._sheets[key] = { tex: texId, fw: fw, fh: fh, ufw: ufw, ufh: ufh,
					cols: Math.floor(w / ufw), rows: Math.floor(h / ufh), w: w, h: h };
				this._images[key] = { tex: texId, width: w, height: h };
				return;
			}
		}
		this._sheets[key] = { tex: texId, fw: fw, fh: fh, cols: Math.floor(w / fw), rows: Math.floor(h / fh), w: w, h: h };
		this._images[key] = { tex: texId, width: w, height: h };
	};
	Cache.prototype.getFrameCount = function (key) { var s = this._sheets[key]; return s ? s.cols * s.rows : 1; };
	Cache.prototype.checkSpritesheetKey = function (key) { return !!this._sheets[key]; };
	Cache.prototype.addJSON = function (key, data) { this._json[key] = data; };
	Cache.prototype.getJSON = function (key) { return this._json[key]; };
	Cache.prototype.checkJSONKey = function (key) { return !!this._json[key]; };
	Cache.prototype.addSound = function (key, data) { this._sounds[key] = data; };
	Cache.prototype.getSound = function (key) { return this._sounds[key]; };
	Cache.prototype.checkSoundKey = function (key) { return !!this._sounds[key]; };
	Cache.prototype.addBitmapFont = function (key, d) { this._fonts[key] = d; };
	Cache.prototype.getBitmapFont = function (key) { return this._fonts[key]; };
	Cache.prototype.removeImage = function (k) { delete this._images[k]; delete this._sheets[k]; };
	Cache.prototype.destroy = function () { this._images = {}; this._sheets = {}; this._json = {}; this._sounds = {}; this._fonts = {}; };
	P.Cache = Cache;

	// ---------------------------------------------------------------- display objects
	//
	// kind: 0 = plain image/sprite quad, 1 = text
	// --- animations -------------------------------------------------------
	// Phaser 2's AnimationManager: a sprite can hold several named frame sequences, one of
	// which is current. Ticking happens in the frame walk (AnimationManager.update).
	function AnimationManager(parent) {
		this.parent = parent;
		this._a = {};
		this.currentAnim = null;
		this.frame = 0;
		this.frameTotal = 0;
		this.paused = false;
		this.isPlaying = false;
	}
	AnimationManager.prototype.add = function (name, frames, fps, loop) {
		var anim = {
			name: name,
			frames: Array.isArray(frames) ? frames.slice() : [frames],
			speed: fps || 60,
			loop: !!loop,
			index: 0,
			frame: 0,
			accum: 0,
			isPlaying: false,
			isFinished: false,
			_pausedAt: -1,
			_pausedTick: 0,
			_canDefer: !!loop,
			destroy: function () {
				if (anim.isPlaying && anim.frames.length > 1) { __animActive--; animRegDel(parentManager.parent); }
				anim.isPlaying = false;
				anim.isFinished = true;
				anim._pausedAt = -1;
				delete parentManager._a[name];
				if (parentManager.currentAnim === anim) parentManager.currentAnim = null;
			},
			setFrame: function (frameOrIndex, force) {
				var idx = anim.frames.indexOf(frameOrIndex);
				anim.index = idx >= 0 ? idx : 0;
				anim.frame = anim.frames[anim.index];
				anim.isFinished = false;
				anim._pausedAt = -1;
				if (anim.isPlaying) parentManager.parent.setFrame(anim.frame);
			},
			stop: function () { if (anim.isPlaying && anim.frames.length > 1) { __animActive--; animRegDel(parentManager.parent); } anim.isPlaying = false; anim.isFinished = true; anim._pausedAt = -1; },
			play: function (rate, loop2) { if (!anim.isPlaying && anim.frames.length > 1) { __animActive++; animRegAdd(parentManager.parent); } anim.isPlaying = true; anim.isFinished = false; anim._pausedAt = -1; if (loop2 !== undefined) anim.loop = !!loop2; anim._canDefer = !!(anim.loop && !anim.killOnComplete && !anim.onComplete); return anim; }
		};
		var parentManager = this;
		this._a[name] = anim;
		this.currentAnim = anim;
		return anim;
	};
	AnimationManager.prototype.getAnimation = function (name) { return this._a[name] || null; };
	AnimationManager.prototype.play = function (name, rate, loop) {
		var a = this._a[name];
		if (!a) return null;
		var prev = this.currentAnim;
		if (prev && prev !== a && prev.isPlaying) {
			if (prev.frames && prev.frames.length > 1) __animActive--;
			prev.isPlaying = false;
			prev._pausedAt = -1;
		}
		if (!a.isPlaying && a.frames.length > 1) { __animActive++; animRegAdd(this.parent); }
		this.currentAnim = a;
		a.isPlaying = true;
		a.isFinished = false;
		a._pausedAt = -1;
		if (rate) a.speed = rate;
		if (loop !== undefined) a.loop = !!loop;
		a._canDefer = !!(a.loop && !a.killOnComplete && !a.onComplete);
		if (!a.frames.length) return a;
		a.frame = a.frames[a.index];
		if (this.parent.setFrame) this.parent.setFrame(a.frame);
		return a;
	};
	AnimationManager.prototype.stop = function (name) {
		var a = name ? this._a[name] : this.currentAnim;
		if (a && a.isPlaying && a.frames.length > 1) { __animActive--; animRegDel(this.parent); }
		if (a) { a.isPlaying = false; a.isFinished = true; a._pausedAt = -1; }
		this.isPlaying = false;
	};
	AnimationManager.prototype.update = function (dtMs) {
		var a = this.currentAnim;
		if (!a || !a.isPlaying || a.frames.length < 2) return;
		var spf = 1000 / (a.speed || 60);
		if (!a.loop) {
			/* M90: Non-looping gameplay-coupled animations (Shock frame 1638 water-spread,
			 * Fire frame 1633 vine-spread, AnimEffect setOnFrame callbacks) rely on hitting
			 * every intermediate frame within their fixed frame-count `life`. Ensure each
			 * step advances at least one 60Hz tick (~16.67ms) so fast unthrottled frames
			 * cannot expire `life` before reaching trigger frames, and at most one animation
			 * frame per step so lag spikes can never skip past a trigger frame. */
			var stepDt = dtMs < 16.67 ? 16.67 : dtMs;
			a.accum += stepDt;
			if (a.accum >= spf) {
				a.accum -= spf;
				if (a.accum >= spf) a.accum = spf - 0.01;
				a.index++;
				if (a.index >= a.frames.length) {
					a.index = a.frames.length - 1;
					a.isPlaying = false;
					a.isFinished = true;
					if (a.frames.length > 1) { __animActive--; animRegDel(this.parent); }
					return;
				}
				a.frame = a.frames[a.index];
				if (this.parent.setFrame) this.parent.setFrame(a.frame);
			}
			return;
		}
		a.accum += dtMs;
		while (a.accum >= spf) {
			a.accum -= spf;
			a.index++;
			if (a.index >= a.frames.length) {
				a.index = 0;
			}
			a.frame = a.frames[a.index];
			if (this.parent.setFrame) this.parent.setFrame(a.frame);
		}
	};

	function makeObj(game, x, y) {
		if (RF3_HAS_NODE && !window.__rf3DisableNativeNode) {
			var o = RF3_NODE_NEW(x || 0, y || 0);
			o.game = game;
			o.alive = true;
			o.world = new Point(x || 0, y || 0);
			o.scrollFactorX = 1; o.scrollFactorY = 1;
			o.z = 0;
			o.data = {};
			o.events = {};
			o.input = null;
			o._flipX = false;
			o._crop = null;
			o._name = '';
			o._visibleCache = true;
			o._dirtyPos = true;
			return o;
		}
		return {
			game: game,
			x: x || 0, y: y || 0,
			width: 20, height: 20,
			scale: new Point(1, 1),
			anchor: new Point(0, 0),
			alpha: 1,
			visible: true,
			exists: true,
			alive: true,
			angle: 0,
			rotation: 0,
			tint: 0xffffff,
			world: new Point(x || 0, y || 0),
			fixedToCamera: false,
			scrollFactorX: 1, scrollFactorY: 1,
			z: 0,
			data: {},
			events: {},
			input: null,
			_tex: 0,
			_frame: 0,
			_fw: 0, _fh: 0,
			_cols: 1,
			_kind: 0,
			_flipX: false,
			_crop: null,
			_name: '',
			_visibleCache: true,
			_dirtyPos: true
		};
	}

	function bindCommon(o, game) {
		o.events = {
			onInputDown: new Signal(), onInputUp: new Signal(),
			onInputOver: new Signal(), onInputOut: new Signal(),
			onAddedToGroup: new Signal(), onRemovedFromGroup: new Signal(),
			onKilled: new Signal(), onRevived: new Signal(), onDestroy: new Signal()
		};
		// Phaser leaves `input` null until something sets `inputEnabled`; the game does exactly
		// that for minimap-panel sprites (menu-class.js:117-131) and then calls checkPointerOver.
		if (!o._inputBound) {
		o._inputBound = true;
		// Phaser binds displayObject.position to a live Point (PIXI 2 semantics); the game
		// reads sprite.position.x/.y ~270 times (entity/projectile.js:93 crashed on it), and
		// uses .set/.setTo on it. Proxy both directions so writes to position move the sprite.
		Object.defineProperty(o, 'position', {
			configurable: true,
			get: function () {
				if (!o._pos) {
					o._pos = {
						get x() { return o.x; }, set x(v) { o.x = v; },
						get y() { return o.y; }, set y(v) { o.y = v; },
						set: function (x, y) { o.x = x; o.y = y; return this; },
						setTo: function (x, y) { o.x = x; o.y = y; return this; },
						copyFrom: function (p) { o.x = p.x; o.y = p.y; return this; },
						clone: function () { return new Point(o.x, o.y); },
						equals: function (x, y) { return o.x === x && o.y === y; }
					};
				}
				return o._pos;
			}
		});
		o.input = null;
		o.__rf52InertLeaf = true;
		Object.defineProperty(o, 'inputEnabled', {
			configurable: true,
			get: function () { return !!(o.input && o.input.enabled); },
			set: function (v) {
				if (v && !o.input) o.input = makeInputHandler(o);
				if (o.input) o.input.enabled = !!v;
			}
		});
		}
		o.animations = new AnimationManager(o);
		// Phaser 2 exposes Animation through a mixin, so images animate too (floor items do).
		o.play = function (name, rate, loop) { o.animations.play(name, rate, loop); return o; };
		o.animations.play = function (name, rate, loop) {
			AnimationManager.prototype.play.call(o.animations, name, rate, loop);
			return o;
		};
		o.setPosition = function (x, y) { o.x = x; o.y = y; return o; };
		o.reset = function (x, y) {
			o.x = x; o.y = y; o.exists = true; o.alive = true; o.visible = true; o.alpha = 1;
			if (o.setFrame) o.setFrame(o._frame);
			return o;
		};
		o.kill = function () { o.alive = false; o.exists = false; o.visible = false; o.events.onKilled.dispatch(o); return o; };
		o.revive = function (hp) { o.alive = true; o.exists = true; o.visible = true; o.alpha = 1; o.events.onRevived.dispatch(o); return o; };
		/* M85: Phaser 2's DisplayObject.destroy() removes the object from its parent group and
		 * tears its own state down; it does not merely hide it. The earlier stub only hid the
		 * object, so every sprite the game destroyed (floor items, objects, effects, lights,
		 * HUD bits) stayed reachable from gs.*Groups forever: 10 level changes leaked 1232
		 * floor sprites + 1609 object sprites, and the whole chain kept its native RF3Node
		 * alive through JS references, which is what exhausted the Vita heap and produced
		 * "InternalError: out of memory" when returning to the main menu after a death. */
		o.destroy = function () {
			if (o.__rf3Destroyed) return;
			o.__rf3Destroyed = true;
			o.exists = false; o.visible = false;
			if (o.animations) {
				var cur = o.animations.currentAnim;
				if (cur && cur.isPlaying && cur.frames && cur.frames.length > 1) __animActive--;
				animRegDel(o);
				o.animations.isPlaying = false;
				o.animations._a = {};
				o.animations.currentAnim = null;
			}
			if (o.input && o.input.destroy) { try { o.input.destroy(); } catch (e) {} }
			o.input = null;
			if (o.parent && o.parent.remove) o.parent.remove(o, false);
			o.parent = null;
			if (o.children && o.children.length) {
				var kids = o.children.slice();
				o.children.length = 0;
				for (var di = 0; di < kids.length; di++) {
					kids[di].parent = null;
					if (kids[di].destroy) kids[di].destroy();
				}
			}
			o._bmpSrc = null;
			if (o.events && o.events.onDestroy) o.events.onDestroy.dispatch(o);
			// Drop listener closures (they can hold whole scenes); keep the object shape so a
			// stray `o.events.onInputDown.add()` after destroy still works instead of throwing.
			if (o.events) {
				for (var ek in o.events) {
					var sig = o.events[ek];
					if (sig && sig._l) { sig._l.length = 0; }
				}
			}
			// M87: Also release Button-level Signal closures and callback reference.
			if (o.onInputDown && o.onInputDown._l) o.onInputDown._l.length = 0;
			if (o.onInputUp && o.onInputUp._l) o.onInputUp._l.length = 0;
			if (o.onInputOver && o.onInputOver._l) o.onInputOver._l.length = 0;
			if (o.onInputOut && o.onInputOut._l) o.onInputOut._l.length = 0;
			if (o._buttonCallback) o._buttonCallback = null;
		};
		o.bringToTop = function () { if (o.parent && o.parent.bringToTop) o.parent.bringToTop(o); return o; };
		o.sendToBack = function () { if (o.parent && o.parent.sendToBack) o.parent.sendToBack(o); return o; };
		o.moveUp = function () { if (o.parent) o.parent.moveUp(o); return o; };
		o.moveDown = function () { if (o.parent) o.parent.moveDown(o); return o; };
		o.update = function () {};
		o.postUpdate = function () {};
		o.preUpdate = function () {};
		o.inCamera = function () { return true; };
		o.overlap = function () { return false; };
		o.getBounds = function () { return new Rectangle(o.x, o.y, o.width, o.height); };
		// Phaser 2's width/height are the *scaled* frame size (ui-bar.js relies on
		// `frame.width / 2` giving the on-screen half width).
		Object.defineProperty(o, 'width', {
			get: function () { return (o._fw || 0) * o.scale.x; },
			set: function (v) { if (o._fw) o.scale.x = v / o._fw; }
		});
		Object.defineProperty(o, 'height', {
			get: function () { return (o._fh || 0) * o.scale.y; },
			set: function (v) { if (o._fh) o.scale.y = v / o._fh; }
		});
		return o;
	}

	function applyTexture(o, key, frame) {
		var game = o.game;
		if (key && key._isBmp) {
			o._bmpSrc = key;
			o._tex = key.tex();
			o._fw = key.w;
			o._fh = key.h;
			o._cols = 1;
			o._rows = 1;
			o._frame = 0;
			return;
		}
		var sh = game.cache._sheets[key];
		if (sh) {
			o._tex = sh.tex;
			o._fw = sh.fw;
			o._fh = sh.fh;
			o._ufw = sh.ufw || sh.fw;
			o._ufh = sh.ufh || sh.fh;
			o._cols = sh.cols;
			o._rows = sh.rows;
			var f = frame === undefined || frame === null ? 0 : frame;
			if (typeof f === 'string') {
				var asNum = parseInt(f, 10);
				f = isNaN(asNum) ? 0 : asNum;
			}
			o._frame = f;
			return;
		}
		var im = game.cache._images[key];
		if (im) {
			o._tex = im.tex;
			o._fw = im.width;
			o._fh = im.height;
			o._ufw = im.ufw || im.width;
			o._ufh = im.ufh || im.height;
			o._cols = 1;
			o._rows = 1;
			o._frame = 0;
			return;
		}
		// Unknown key: keep a placeholder so layout code still works.
		o._tex = 0;
		o._fw = 20;
		o._fh = 20;
		o._cols = 1;
	}

	function Image(game, x, y, key, frame) {
		var o = makeObj(game, x || 0, y || 0);
		bindCommon(o, game);
		o.key = key;
		o._frame = 0;
		applyTexture(o, key, frame);
		o.setFrame = function (f) { o.frame = f; return o; };
		// `frame` is a plain number in this subset; Phaser exposes it as a Frame object, but the
		// game only ever assigns a number (tile frames, animation frames) or reads it back.
		Object.defineProperty(o, 'frame', {
			get: function () { return o._frame; },
			set: function (v) { if (typeof v === 'string') { var n = parseInt(v, 10); v = isNaN(n) ? 0 : n; } o._frame = v | 0; },
			configurable: true, enumerable: true
		});
		o.loadTexture = function (k, fr) { o.key = k; applyTexture(o, k, fr); return o; };
		o.setTexture = o.loadTexture;
		o.crop = function () { return o; };
		o.updateCrop = function () {};
		o.smoothed = false;
		o.tint = 0xffffff;
		return o;
	}
	P.Image = Image;

	function Sprite(game, x, y, key, frame) {
		var o = Image(game, x, y, key, frame);
		o.body = null;
		return o;
	}
	P.Sprite = Sprite;

	// ---------------------------------------------------------------- text
	function fontPx(style) {
		var f = style && style.font ? String(style.font) : '14px';
		var m = /(\d+)\s*px/.exec(f);
		return m ? parseInt(m[1], 10) : 14;
	}
	function colorOf(style) {
		var c = style && style.fill ? String(style.fill) : '#ffffff';
		if (c.charAt(0) === '#') {
			if (c.length === 7) return 0xff000000 | parseInt(c.substr(1), 16);
			if (c.length === 4) {
				var r = parseInt(c.charAt(1), 16) * 17, gg = parseInt(c.charAt(2), 16) * 17, b = parseInt(c.charAt(3), 16) * 17;
				return 0xff000000 | (r << 16) | (gg << 8) | b;
			}
		}
		if (c.indexOf('rgb') === 0) {
			var p = c.replace(/[^0-9,]/g, '').split(',');
			return 0xff000000 | ((+p[0]) << 16) | ((+p[1]) << 8) | (+p[2]);
		}
		return 0xffffffff;
	}

	function display83(s) {
		return typeof translator !== 'undefined' && typeof translator.translate === 'function'
			? translator.translate(s) : s;
	}
	function installLocale83() {
		if (typeof translator === 'undefined' || !translator.translate || translator.translate.localized83 ||
		    typeof rf83Messages83 !== 'function' || typeof rf83Catalog83 !== 'function') return;
		var original = translator.translate, cache = Object.create(null), count = 0;
		function translate(s) {
			if (typeof s !== 'string') return s;
			if (!/[A-Za-z]/.test(s)) return (s.indexOf('发现楼梯后') >= 0 || s.indexOf('快捷键:') >= 0 || s.indexOf('使用 < 或 >') >= 0) ? rf83Catalog83(s) : s;
			if (cache[s] !== undefined) return cache[s];
			var out = rf83Messages83(s);
			if (/[A-Za-z]/.test(out)) out = rf83Catalog83(out);
			if (out === s && (typeof dic === 'undefined' || Object.prototype.hasOwnProperty.call(dic,s) || /^[+x-]\d/.test(s))) {
				var legacy = original.call(translator,s);
				if (typeof legacy === 'string') out = legacy;
			}
			if (count >= 512) { cache = Object.create(null); count = 0; }
			if (s.length <= 2048) { cache[s] = out; count++; }
			return out;
		}
		translate.localized83 = true;
		translator.translate = translate;
		// These callers wrap before the Phaser.Text hook. Match complete sentences first.
		var wrap = gs.wrapText;
		if (wrap) gs.wrapText = function (s,w) { return wrap.call(this,translate(s),w); };
		if (typeof Character === 'function' && Character.prototype.createSharedProperties) {
			var create = Character.prototype.createSharedProperties;
			var signs = {Berserk:'狂',Slow:'缓',Stunned:'晕',Haste:'速',Confusion:'乱',InfectiousDisease:'疫'};
			Character.prototype.createSharedProperties = function () {
				var result = create.apply(this,arguments), actor = this, label = this.statusText, set = label.setText;
				label.setText = function (s) {
					if (s === 'H' && actor.isHidden) s = '隐';
					else if (s === 'ZZZ' && actor.isAsleep) s = '眠';
					else if (s && /[A-Z]/.test(s) && actor.statusEffects) {
						var list = actor.statusEffects.list, shown = '';
						for (var i=0; i<list.length; i++) if (list[i].uiSymbol) shown += signs[list[i].name] || list[i].uiSymbol;
						s = shown || s;
					}
					return set.call(this,s);
				};
				return result;
			};
		}
	}
	function Text(game, x, y, text, style) {
		var o = makeObj(game, x || 0, y || 0);
		bindCommon(o, game);
		o._kind = 1;
		o.text = text === undefined || text === null ? '' : String(text);
		o.style = style || {};
		o._px = fontPx(o.style);
		o._stroke = (o.style && o.style.strokeThickness) | 0;
		o._color = colorOf(o.style);
		o._h = 0;
		o._w = 0;
		o._marks = [];
		o.smoothed = false;
		o.dirty = true;
		/* Phaser.Text keeps the CSS font broken into components and exposes fontSize as the
		 * pixel number extracted from it (phaser.js:61994-62026). The character menu measures
		 * its stat rows with it, so it has to exist on our Text objects. */
		o._fontComponents = {fontSize: o._px + 'px'};
		Object.defineProperty(o, 'fontSize', {
			configurable: true,
			get: function () { return o._px; },
			set: function (v) {
				var n = typeof v === 'number' ? v : parseInt(String(v), 10);
				if (!isNaN(n) && n > 0) { o._px = n; o._fontComponents.fontSize = n + 'px'; o.updateText(); }
			}
		});
		Object.defineProperty(o, 'font', {
			configurable: true,
			get: function () { return (o.style && o.style.font) || (o._px + 'px'); },
			set: function (v) { o._px = fontPx({font: v}); o._fontComponents.fontSize = o._px + 'px'; o.updateText(); }
		});

		o._lineSpacing = 0;
		Object.defineProperty(o, 'lineSpacing', {
			configurable: true,
			get: function () { return o._lineSpacing; },
			set: function (v) {
				var n = parseFloat(v);
				if (isFinite(n) && n !== o._lineSpacing) { o._lineSpacing = n; o.updateText(); }
			}
		});

		function rebuild() {
			if (o._h) { __rf3.text_free(o._h); o._h = 0; }
			o._h = __rf3.text_make(o.text, o._px, o._stroke, o._lineSpacing);
			o._w = __rf3.text_w(o._h);
			o._fw = o._w;
			o._fh = __rf3.text_h(o._h);
		}
		o._rebuild = rebuild;
		// Text objects carry Phaser.Text.prototype so i18n-render.js can wrap updateText
		// (it hooks the prototype to translate at render time; an instance-level stub made
		// that hook bail out with "Phaser.Text.updateText not found" and every string that
		// only lives in the dictionary -- floating "Already full health", shop labels,
		// tooltips -- stayed English).
		Object.setPrototypeOf(o, Text.prototype);
		// Route the first build through updateText too, otherwise text created with its
		// string in the constructor (game.add.text(...)) would skip the i18n hook and show
		// English while later setText() calls show Chinese.
		o.updateText();

		o.setText = function (s) {
			if (o.__rf3Destroyed) return o;
			s = s === undefined || s === null ? '' : String(s);
			if (s === o.text) return o;
			o.text = s;
			o.updateText();
			return o;
		};
		o.setStyle = function (s) {
			if (o.__rf3Destroyed) return o;
			if (s === o.style) return o;
			var prevPx = o._px, prevStroke = o._stroke;
			o.style = s || {};
			o._px = fontPx(o.style);
			o._fontComponents = {fontSize: o._px + 'px'};
			o._stroke = (o.style.strokeThickness) | 0;
			o._color = colorOf(o.style);
			/* M87: Color (fill) is applied as a vertex tint in emitText, not baked into the
			 * native glyph handle; skip text_free/text_make churn when only fill changed. */
			if (o._h && o._px === prevPx && o._stroke === prevStroke) return o;
			o.updateText();
			return o;
		};
		o.addColor = function (c, i) { o._marks.push({ c: c, i: i }); return o; };
		o.clearColors = function () { o._marks.length = 0; return o; };
		o.setShadow = function () { return o; };
		o.destroy = function () {
			// Text owns a native text handle; free it and leave the display list like any other
			// display object (M85: leaving destroyed texts in parent groups leaked handles).
			if (o.__rf3Destroyed) return;
			o.__rf3Destroyed = true;
			if (o._h) { __rf3.text_free(o._h); o._h = 0; }
			o.exists = false; o.visible = false;
			if (o.input && o.input.destroy) { try { o.input.destroy(); } catch (e) {} }
			o.input = null;
			if (o.parent && o.parent.remove) o.parent.remove(o, false);
			o.parent = null;
			if (o.children && o.children.length) {
				var tkids = o.children.slice();
				o.children.length = 0;
				for (var ti = 0; ti < tkids.length; ti++) {
					tkids[ti].parent = null;
					if (tkids[ti].destroy) tkids[ti].destroy();
				}
			}
			if (o.events && o.events.onDestroy) o.events.onDestroy.dispatch(o);
			if (o.events) {
				for (var tek in o.events) { var tsig = o.events[tek]; if (tsig && tsig._l) { tsig._l.length = 0; } }
			}
		};
		return o;
	}
	// The render hook of the game's own i18n layer (src/i18n-render.js) replaces this
	// method to swap in the Chinese string for the duration of the (re)build.
	if (RF3_NODE_PROTO) {
		Object.setPrototypeOf(Text.prototype, RF3_NODE_PROTO);
	}
	Text.prototype.updateText = function () { if (this._rebuild) this._rebuild(); return this; };
	P.Text = Text;

	function BitmapText(game, x, y, font, text, size) {
		var o = makeObj(game, x || 0, y || 0);
		bindCommon(o, game);
		o._kind = 1;
		o.text = String(text || '');
		o._px = size || 14;
		o._color = 0xffffffff;
		o._h = __rf3.text_make(display83(o.text), o._px);
		o._w = __rf3.text_w(o._h);
		o._fw = o._w;
		o._fh = __rf3.text_h(o._h);
		o.setText = function (s) {
			if (o.__rf3Destroyed) return o;
			s = String(s === undefined || s === null ? '' : s);
			if (s === o.text) return o;
			__rf3.text_free(o._h);
			o.text = s;
			o._h = __rf3.text_make(display83(s), o._px);
			o._w = __rf3.text_w(o._h);
			o._fw = o._w;
			o._fh = __rf3.text_h(o._h);
			return o;
		};
		o.fontSize = o._px;
		o.font = font;
		// M85/M87: BitmapText owns a native handle; detach, clear input/children/events on destroy.
		o.destroy = function () {
			if (o.__rf3Destroyed) return;
			o.__rf3Destroyed = true;
			if (o._h) { __rf3.text_free(o._h); o._h = 0; }
			o.exists = false; o.visible = false;
			if (o.input && o.input.destroy) { try { o.input.destroy(); } catch (e) {} }
			o.input = null;
			if (o.parent && o.parent.remove) o.parent.remove(o, false);
			o.parent = null;
			if (o.children && o.children.length) {
				var bkids = o.children.slice();
				o.children.length = 0;
				for (var bi = 0; bi < bkids.length; bi++) {
					bkids[bi].parent = null;
					if (bkids[bi].destroy) bkids[bi].destroy();
				}
			}
			if (o.events && o.events.onDestroy) o.events.onDestroy.dispatch(o);
			if (o.events) {
				for (var bek in o.events) { var bsig = o.events[bek]; if (bsig && bsig._l) { bsig._l.length = 0; } }
			}
		};
		return o;
	}
	P.BitmapText = BitmapText;

	// ---------------------------------------------------------------- input scene structure
	function inputRevision(game) {
		if (game) game.__inputRevision = (game.__inputRevision || 0) + 1;
	}
	function inputChildren(game, ownerGroup) {
		// Keep ordinary arrays: Proxy/index getters would tax every render-walk read.
		// Game source only READS public children (utility.js countChildren). Also observe
		// ordinary direct mutators without requiring callers to go through Group APIs.
		var children = [], methods = ['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'copyWithin', 'fill'];
		Object.defineProperty(children, '__inputChildrenGame', { value: game });
		Object.defineProperty(children, '__rf52InertDelta', { value: 0, writable: true });
		for (var i = 0; i < methods.length; i++) (function (method) {
			var mutate = Array.prototype[method];
			if (!mutate) return;
			Object.defineProperty(children, method, {
				configurable: true, writable: true,
				value: function () {
					if (ownerGroup) ownerGroup.__rf52HasNonInert = true;
					inputRevision(game);
					return mutate.apply(this, arguments);
				}
			});
		})(methods[i]);
		return children;
	}

	// ---------------------------------------------------------------- group
	function Group(game, parent, name, addToStage) {
		var o = makeObj(game, 0, 0);
		bindCommon(o, game);
		o.__rf52InertLeaf = false;
		o.__rf52HasNonInert = false;
		o.type = 1;
		o.name = name || '';
		o.children = inputChildren(game, o);
		o.cursor = 0;
		o.classType = Image;
		o.parent = null;
		o.z = 0;
		o.fixedToCamera = false;
		o.hash = [];
		// Phaser 2 gives groups a world bounds rectangle; game.js resizes it after generation.
		o.bounds = new Rectangle(-1000, -1000, 4000, 4000);

		o.add = function (child, silent) {
			/* Phaser Group.add early-returns when the child is already in THIS group:
			 * it keeps its index. The game re-adds every wall tile sprite to
			 * objectSpritesGroup each updateTileMapSprites pass; without the guard
			 * we moved them to the END (after the torch sprites) and the y-sort /
			 * draw order let the wall paint over the flame -> wall-torch flicker. */
			if (child.parent === o && !window.__rf3GroupAddMove) return child;
			if (child.parent) child.parent.remove(child, false);
			child.parent = o;
			if (child.__rf52InertLeaf === true && !child.children && o.children.__inputChildrenGame === game) {
				o.children.__rf52InertDelta++;
				Array.prototype.push.call(o.children, child);
			} else {
				o.__rf52HasNonInert = true;
				inputRevision(game);
				o.children.push(child);
			}
			if (child.events && child.events.onAddedToGroup) child.events.onAddedToGroup.dispatch(child, o);
			return child;
		};
		o.addAt = function (child, index) {
			child.parent = o;
			if (child.__rf52InertLeaf !== true || child.children) o.__rf52HasNonInert = true;
			inputRevision(game);
			o.children.splice(index, 0, child);
			return child;
		};
		o.addChild = o.add;
		o.addMultiple = function (list, silent) { for (var i = 0; i < list.length; i++) o.add(list[i], silent); return list; };
		o.remove = function (child, destroy) {
			var ch = o.children, found = false;
			for (var i = 0; i < ch.length; i++) {
				if (ch[i] === child) {
					if (child.__rf52InertLeaf === true && !child.children && ch.__inputChildrenGame === game) {
						ch.__rf52InertDelta--;
						Array.prototype.splice.call(ch, i, 1);
					} else {
						inputRevision(game);
						ch.splice(i, 1);
					}
					found = true;
					break;
				}
			}
			// M85: only detach when this group really held the child. The game calls
			// `otherGroup.remove(sprite)` right after `thisGroup.add(sprite)` (object.js
			// init) and Phaser 2 no-ops in that case; clearing `parent` unconditionally
			// orphaned live sprites so their later destroy() could never detach them.
			if (found || child.parent === o) child.parent = null;
			if (found && destroy) child.destroy();
			return child;
		};
		o.removeAll = function (destroy) {
			var c = o.children;
			o.children = inputChildren(game, o);
			o.__rf52HasNonInert = false;
			inputRevision(game);
			for (var i = 0; i < c.length; i++) { c[i].parent = null; if (destroy) c[i].destroy(); }
			return o;
		};
		o.removeChild = o.remove;
		o.getAt = function (i) { return o.children[i]; };
		o.getIndex = function (c) { return o.children.indexOf(c); };
		o.getChildIndex = o.getIndex;
		o.getFirstAlive = function () { for (var i = 0; i < o.children.length; i++) if (o.children[i].alive) return o.children[i]; return null; };
		o.getFirstExists = function (ex) {
			if (ex === undefined) ex = true;
			for (var i = 0; i < o.children.length; i++) if (!!o.children[i].exists === !!ex) return o.children[i];
			return null;
		};
		o.getFirstDead = function () { return o.getFirstExists(false); };
		o.getRandom = function (s, l) { s = s || 0; l = l || o.children.length; return o.children[s + Math.floor(Math.random() * (l - s))]; };
		o.countLiving = function () { var n = 0; for (var i = 0; i < o.children.length; i++) if (o.children[i].alive) n++; return n; };
		o.countDead = function () { var n = 0; for (var i = 0; i < o.children.length; i++) if (!o.children[i].alive) n++; return n; };
		o.forEach = function (cb, ctx, checkExists) {
			var c = o.children;
			for (var i = 0; i < c.length; i++) { if (checkExists && !c[i].exists) continue; cb.call(ctx, c[i]); }
			return o;
		};
		o.forEachExists = function (cb, ctx) { return o.forEach(cb, ctx, true); };
		o.forEachAlive = function (cb, ctx) {
			for (var i = 0; i < o.children.length; i++) if (o.children[i].alive) cb.call(ctx, o.children[i]);
			return o;
		};
		o.callAll = function (m, ctx) {
			var a = Array.prototype.slice.call(arguments, 2);
			for (var i = 0; i < o.children.length; i++) { var ch = o.children[i]; if (ch[m]) ch[m].apply(ch, a); }
			return o;
		};
		o.callAllExists = function (m, ex) {
			var a = Array.prototype.slice.call(arguments, 2);
			for (var i = 0; i < o.children.length; i++) {
				var ch = o.children[i];
				if (!!ch.exists === !!ex && ch[m]) ch[m].apply(ch, a);
			}
			return o;
		};
		o.setAll = function (key, value, checkAlive, checkVisible, operation, force) {
			var parts = key.split('.');
			for (var i = 0; i < o.children.length; i++) {
				var c = o.children[i];
				if (checkAlive && !c.alive) continue;
				if (checkVisible && !c.visible) continue;
				if (parts.length === 1) c[parts[0]] = operation ? operation(c[parts[0]], value) : value;
				else if (parts.length === 2 && c[parts[0]]) c[parts[0]][parts[1]] = operation ? operation(c[parts[0]][parts[1]], value) : value;
			}
			return o;
		};
		o.sort = function (index, order) {
			if (typeof index === 'string') {
				/* The game re-sorts objectSpritesGroup by 'y' every single frame
				   (src/game-loop.js), which is n*log(n) comparator calls with two property
				   reads each — 0.5 ms per frame on the desktop build and far more on the
				   Vita. The sort only changes anything when some child moved, so key it on
				   an order-independent signature of the children's positions and skip the
				   sort when nothing changed. Sums (not a rolling hash) so that the sorted
				   array produces the same signature as the unsorted one. */
				var ch = o.children, cn = ch.length;
				if (cn < 2) return o;
				/* Only objectSpritesGroup is y-sorted per frame (src/game-loop.js:81), and its
				   members are static scenery — their y never changes while the group keeps the
				   same size. So key the cache on (child count, game turn) and also re-sort every
				   30th frame as a safety net: any real reorder is bounded to one turn. */
				var turn = (typeof gs !== 'undefined' && gs) ? (gs.turn | 0) : 0;
				if (o.__sortSig === cn && o.__sortTurn === turn &&
				    o.__sortKey === index && o.__sortOrder === order) {
					o.__sortTick = (o.__sortTick | 0) + 1;
					if (o.__sortTick < 30) return o;
				}
				o.__sortSig = cn; o.__sortTurn = turn;
				o.__sortKey = index; o.__sortOrder = order; o.__sortTick = 0;
				var desc = order === 'DESC' || order === true;
				var moved = false;
				var nativeSortDone = false;
				if (!window.__rf3DisableNativeSort && __rf3.walk_version === 1 && __rf3.sort_group_key) {
					var sr = __rf3.sort_group_key(ch, index, desc);
					if (sr >= 0) {
						moved = sr === 1;
						nativeSortDone = true;
					}
				}
				if (!nativeSortDone) {
					var cmp = function (a, b) {
						var av = a[index], bv = b[index];
						if (typeof av === 'string') return desc ? (bv > av ? 1 : bv < av ? -1 : 0) : (av > bv ? 1 : av < bv ? -1 : 0);
						return desc ? bv - av : av - bv;
					};
					/* M49: stable in-place insertion sort with M51 shift budget fallback. */
					var numeric = true, keys = o.__sortKeys || (o.__sortKeys = []);
					for (var ki = 0; ki < cn; ki++) {
						var kv = ch[ki][index];
						if (typeof kv !== 'number') { numeric = false; break; }
						keys[ki] = desc ? -kv : kv;
					}
					if (numeric) {
						var budget = cn * 8, shifts = 0;
						for (var si = 1; si < cn; si++) {
							var cur = ch[si], ck = keys[si], sj = si - 1;
							if (!(keys[sj] > ck)) continue;
							do { ch[sj + 1] = ch[sj]; keys[sj + 1] = keys[sj]; sj--; shifts++; } while (sj >= 0 && keys[sj] > ck);
							ch[sj + 1] = cur; keys[sj + 1] = ck;
							moved = true;
							if (shifts > budget) { Array.prototype.sort.call(ch, cmp); break; }
						}
					} else {
						for (var si2 = 1; si2 < cn; si2++) {
							var cur2 = ch[si2], sj2 = si2 - 1;
							if (!(cmp(ch[sj2], cur2) > 0)) continue;
							do { ch[sj2 + 1] = ch[sj2]; sj2--; } while (sj2 >= 0 && cmp(ch[sj2], cur2) > 0);
							ch[sj2 + 1] = cur2;
							moved = true;
						}
					}
					keys.length = 0;
				}
				if (moved && (o.__rf52HasNonInert || ch.__inputChildrenGame !== game)) inputRevision(game);
			} else if (typeof index === 'function') {
				inputRevision(game);
				o.children.sort(index);
			}
			return o;
		};
		o.customSort = function (fn, ctx) { inputRevision(game); o.children.sort(function (a, b) { return fn.call(ctx, a, b); }); return o; };
		o.bringToTop = function (c) { var i = o.children.indexOf(c); if (i > 0) { if (o.__rf52HasNonInert || o.children.__inputChildrenGame !== game) { inputRevision(game); o.children.splice(i, 1); o.children.push(c); } else { Array.prototype.splice.call(o.children, i, 1); Array.prototype.push.call(o.children, c); } } return o; };
		o.sendToBack = function (c) { var i = o.children.indexOf(c); if (i > 0) { if (o.__rf52HasNonInert || o.children.__inputChildrenGame !== game) { inputRevision(game); o.children.splice(i, 1); o.children.unshift(c); } else { Array.prototype.splice.call(o.children, i, 1); Array.prototype.unshift.call(o.children, c); } } return o; };
		o.moveUp = function (c) { var i = o.children.indexOf(c); if (i < o.children.length - 1) { if (o.__rf52HasNonInert || o.children.__inputChildrenGame !== game) { inputRevision(game); o.children.splice(i, 1); o.children.splice(i + 1, 0, c); } else { Array.prototype.splice.call(o.children, i, 1); Array.prototype.splice.call(o.children, i + 1, 0, c); } } return o; };
		o.moveDown = function (c) { var i = o.children.indexOf(c); if (i > 0) { if (o.__rf52HasNonInert || o.children.__inputChildrenGame !== game) { inputRevision(game); o.children.splice(i, 1); o.children.splice(i - 1, 0, c); } else { Array.prototype.splice.call(o.children, i, 1); Array.prototype.splice.call(o.children, i - 1, 0, c); } } return o; };
		o.filter = function (pred) { var r = new Group(game); o.forEach(function (c) { if (pred(c)) r.add(c); }); return r; };
		o.destroy = function () {
			if (o.__rf3Destroyed) return;
			o.__rf3Destroyed = true;
			o.removeAll(true);
			o.exists = false;
			o.visible = false;
			if (o.input && o.input.destroy) { try { o.input.destroy(); } catch (e) {} }
			o.input = null;
			if (o.parent && o.parent.remove) o.parent.remove(o, false);
			o.parent = null;
			if (o.events && o.events.onDestroy) o.events.onDestroy.dispatch(o);
			if (o.events) {
				for (var gek in o.events) { var gsig = o.events[gek]; if (gsig && gsig._l) { gsig._l.length = 0; } }
			}
		};
		o.iterate = function (key, value, checkAlive, checkVisible, operation, force) { return o.setAll(key, value, checkAlive, checkVisible, operation, force); };

		if (parent) parent.add(o);
		return o;
	}
	P.Group = Group;

	// ---------------------------------------------------------------- button
	// All input paths share the render walk's coordinates: parent offsets, a fixed-camera
	// ancestor, own scale/anchor, and ancestor visibility. Checking a second, camera-shifted
	// rectangle as a fallback made hidden talent rows produce unrelated tooltips.
	function inputContains(o, p) {
		if (!p || !o.input || !o.input.enabled || !o.parent) return false;
		var px = 0, py = 0, fixed = false, n = o;
		while (n) {
			if (n.visible === false || n.exists === false) return false;
			px += n.x || 0; py += n.y || 0;
			fixed = fixed || n.fixedToCamera;
			n = n.parent;
		}
		var sx = o.scale ? o.scale.x : 1, sy = o.scale ? o.scale.y : 1;
		if (sx === 0 || sy === 0) return false;
		var cam = o.game && o.game.camera;
		var x = p.x - px + (!fixed && cam ? cam.x : 0);
		var y = p.y - py + (!fixed && cam ? cam.y : 0);
		if (!fixed && o.game && o.game.getMapZoom71 && o.game.getMapZoom71() !== 1) {
			if (p.x < 0 || p.x >= HUD_START_X || p.y < 0 || p.y >= SCREEN_HEIGHT) return false;
			var world71 = o.game.screenToWorld71(p.x, p.y);
			x = world71.x - px; y = world71.y - py;
		}
		var rot = (o.rotation || 0) + (o.angle || 0) * Math.PI / 180;
		if (rot) {
			var cs = Math.cos(rot), sn = Math.sin(rot), rx = x;
			x = cs * x + sn * y; y = -sn * rx + cs * y;
		}
		x /= sx; y /= sy;
		// Phaser hitArea coordinates are LOCAL to the origin, not the anchored top-left.
		if (o.hitArea && o.hitArea.contains) return !!o.hitArea.contains(x, y);
		var w = o._fw || 0, h = o._fh || 0;
		var x1 = -w * (o.anchor ? o.anchor.x : 0);
		var y1 = -h * (o.anchor ? o.anchor.y : 0);
		return x >= x1 && x < x1 + w && y >= y1 && y < y1 + h;
	}
	function makeInputHandler(o) {
		o.__rf52InertLeaf = false;
		if (o.parent) o.parent.__rf52HasNonInert = true;
		inputRevision(o.game);
		var _en = true;
		var _bump = RF3_UI_BUMP;
		var h = {
			useHandCursor: true, priorityID: 0, sprite: o, dragged: false,
			isOver: false, isDown: false, isUp: false,
			checkPointerOver: function (p) { return inputContains(o, p); },
			pointerOver: function () { return this.isOver; },
			pointerDown: function () { return this.isDown; },
			pointerUp: function () { return this.isUp; },
			destroy: function () { this.enabled = false; this.isOver = false; }
		};
		Object.defineProperty(h, 'enabled', {
			configurable: true, enumerable: true,
			get: function () { return _en; },
			set: function (v) {
				var b = !!v;
				if (b !== _en) { _en = b; if (_bump) _bump(); }
			}
		});
		return h;
	}

	function Button(game, x, y, key, callback, ctx, over, out, down, up) {
		var o = Image(game, x, y, key, out);
		o._kind = 0;
		o.frames = {};
		o.frameName = 'out';
		o.freezeFrames = false; o.forceOut = false;
		o.input = makeInputHandler(o);
		o.onInputDown = new Signal(); o.onInputUp = new Signal();
		o.onInputOver = new Signal(); o.onInputOut = new Signal();
		o.changeStateFrame = function (state) {
			if (o.freezeFrames) return false;
			var name = String(state).toLowerCase(), f = o.frames[name];
			if (typeof f !== 'number' && typeof f !== 'string') return false;
			o.frameName = name;
			o.frame = typeof f === 'string' ? parseInt(f, 10) : f;
			return true;
		};
		o.setStateFrame = function (state, frame, immediately) {
			var name = String(state).toLowerCase();
			if (arguments.length > 1) o.frames[name] = frame;
			if (arguments.length === 1 || immediately) o.changeStateFrame(name);
			return o;
		};
		o.setFrames = function (overFrame, outFrame, downFrame, upFrame) {
			// Phaser 2 applies these in this exact order, using tracked pointer state. A
			// per-frame UIItemSlot.refresh must not reset a hovered slot to its Out frame.
			var fr = o.frames, inp = o.input;
			if (!o.freezeFrames && fr.over === overFrame && fr.out === outFrame &&
			    fr.down === downFrame && fr.up === upFrame &&
			    o._sfOver === inp.isOver && o._sfDown === inp.isDown && o._sfUp === inp.isUp &&
			    o._sfFrame === o._frame) {
				return o;
			}
			o.setStateFrame('over', overFrame, inp.pointerOver());
			o.setStateFrame('out', outFrame, !inp.pointerOver());
			o.setStateFrame('down', downFrame, inp.pointerDown());
			o.setStateFrame('up', upFrame, inp.pointerUp());
			o._sfOver = inp.isOver; o._sfDown = inp.isDown; o._sfUp = inp.isUp;
			o._sfFrame = o._frame;
			return o;
		};
		o.setFrames(over, out, down, up);
		if (callback) o.onInputUp.add(callback, ctx || o);
		o.events.onInputDown.add(function (sprite, p) {
			o.changeStateFrame('down'); o.onInputDown.dispatch(o, p);
		});
		o.events.onInputUp.add(function (sprite, p, isOver) {
			// Up goes ONLY to the originally pressed target, including an outside release.
			// The callback runs before the state frame change (Phaser.Button:53185).
			o.onInputUp.dispatch(o, p, isOver);
			if (o.freezeFrames) return;
			if (o.forceOut === true || (o.forceOut && (o.forceOut & p.pointerMode) === p.pointerMode))
				o.changeStateFrame('out');
			else if (!o.changeStateFrame('up')) o.changeStateFrame(isOver ? 'over' : 'out');
		});
		o.events.onInputOver.add(function (sprite, p) { o.changeStateFrame('over'); o.onInputOver.dispatch(o, p); });
		o.events.onInputOut.add(function (sprite, p) { o.changeStateFrame('out'); o.onInputOut.dispatch(o, p); });
		o._buttonCallback = callback;
		return o;
	}
	P.Button = Button;

	// ---------------------------------------------------------------- bitmap data
	// M46: union a changed rect into the bitmap's pending-change list (clamped to the
	// bitmap; entries capped so pathological callers fall back to whole-bitmap sync).
	function bmpMarkRect(o, x, y, w, h) {
		if (w <= 0 || h <= 0) return;
		if (x < 0) { w += x; x = 0; }
		if (y < 0) { h += y; y = 0; }
		if (x + w > o.w) w = o.w - x;
		if (y + h > o.h) h = o.h - y;
		if (w <= 0 || h <= 0) return;
		if (!o._dirtyRects) o._dirtyRects = [];
		if (o._dirtyRects.length >= 512) { o._dirtyAll = true; o._dirtyRects = null; o._rectCapSticky = true; return; }
		if (o._rectCapSticky) { o._dirtyAll = true; return; }
		// Merge into an existing band with the same row span when x-ranges touch or
		// overlap (minimap fills a row of cells consecutively, so this collapses a
		// 7-cell row into one rect).
		var rs = o._dirtyRects;
		for (var i = 0; i < rs.length; i++) {
			var r = rs[i];
			if (r[1] === y && r[3] === h && r[0] + r[2] >= x && x + w >= r[0]) {
				var x0 = r[0] < x ? r[0] : x;
				var x1 = r[0] + r[2] > x + w ? r[0] + r[2] : x + w;
				r[0] = x0; r[2] = x1 - x0;
				return;
			}
		}
		rs.push([x, y, w, h]);
	}
	// The game only builds derived textures here (dark tilesets, shadow masks, minimap).
	function BitmapData(game, w, h) {
		var o = makeObj(game, 0, 0);
		o.w = w; o.h = h;
		o._bmp = __rf3.bmp_new(w, h);
		// M46: track which regions actually changed since the last upload, so an
		// explicit `bmp.dirty = true` from the game (src/ui/ui-map.js:102 sets it on
		// EVERY refresh even when no cell changed) cannot force a full-texture
		// re-upload. Gradient fills are untracked (whole-bitmap dirty) by design.
		o._dirty = false;
		o._dirtyRects = null;   // null = no tracked change; array of [x,y,w,h]
		o._dirtyAll = false;    // gradient/unknown op touched pixels somewhere
		o.canvas = { width: w, height: h };
		o.canvas._bmpd = o;   // lets cache.addSpriteSheet(key, null, bmp.canvas, fw, fh) find the texture
		// Minimal 2D canvas: the game only ever fills rectangles with a solid colour or with a
		// radial gradient (shadow mask, light circles, minimap). Both are implemented natively;
		// running the equivalent per-pixel JS over a 1000x1000 bitmap would cost seconds.
		var ctx = {
			globalAlpha: 1, fillStyle: '#000000', strokeStyle: '#000000', lineWidth: 1,
			_stops: null,
			createRadialGradient: function (x0, y0, r0, x1, y1, r1) {
				return { _grad: 1, x0: x0, y0: y0, r0: r0, x1: x1, y1: y1, r1: r1, stops: [], addColorStop: function (t, c) { this.stops.push([t, c]); } };
			},
			createLinearGradient: function () {
				return { _grad: 1, x0: 0, y0: 0, r0: 0, x1: 0, y1: 0, r1: 1, stops: [], addColorStop: function (t, c) { this.stops.push([t, c]); } };
			},
			fillRect: function (x, y, w, h) {
				o._dirty = true;
				var fs = ctx.fillStyle;
				if (fs && fs._grad) {
					o._dirtyAll = true;
					var st = fs.stops;
					var a = st.length > 0 ? parseColor(st[0][1]) : 0, b = st.length > 1 ? parseColor(st[st.length - 1][1]) : a;
					if (fs._pow && fs._pow !== 1)
						__rf3.bmp_gradient(o._bmp, x | 0, y | 0, w | 0, h | 0, fs.x1, fs.y1, fs.r0, fs.r1, a, b, fs._pow);
					else
						__rf3.bmp_gradient(o._bmp, x | 0, y | 0, w | 0, h | 0, fs.x1, fs.y1, fs.r0, fs.r1, a, b);
				} else {
					__rf3.bmp_fill(o._bmp, x | 0, y | 0, w | 0, h | 0, applyAlpha(parseColor(fs)));
					bmpMarkRect(o, x | 0, y | 0, w | 0, h | 0);
				}
			},
			clearRect: function (x, y, w, h) { o._dirty = true; __rf3.bmp_fill(o._bmp, x | 0, y | 0, w | 0, h | 0, 0); bmpMarkRect(o, x | 0, y | 0, w | 0, h | 0); },
			drawImage: function (src, dx, dy) {
				o._dirty = true;
				o._dirtyAll = true;   // source-rect geometry not tracked for image draws
				var t = 0;
				if (src) {
					if (src._isBmp) t = src.tex();
					else if (typeof src.tex === 'number') t = src.tex;
					else if (src._tex) t = src._tex;
					else if (src.key !== undefined) { var im2 = game.cache._images[src.key]; if (im2) t = im2.tex; }
				}
				if (t) __rf3.bmp_draw(o._bmp, t);
			},
			beginPath: function () {}, closePath: function () {}, moveTo: function () {}, lineTo: function () {},
			arc: function () {}, fill: function () {}, stroke: function () {}, rect: function () {},
			save: function () {}, restore: function () {}, translate: function () {}, scale: function () {},
			putImageData: function () {}, getImageData: function () { return { data: [] }; }
		};
		function parseColor(c) {
			if (typeof c !== 'string') return 0;
			if (c.charAt(0) !== '#') {
				// the minimap (ui-map.js) paints with 'rgb(r,g,b)' strings
				var m = /^rgba?\(([^)]*)\)/.exec(c);
				if (!m) return 0;
				var p = m[1].split(',');
				var r0 = parseInt(p[0], 10), g0 = parseInt(p[1], 10), b0 = parseInt(p[2], 10);
				var a0 = p.length > 3 ? Math.round(parseFloat(p[3]) * 255) : 255;
				if (isNaN(r0) || isNaN(g0) || isNaN(b0)) return 0;
				return ((a0 & 0xff) << 24) | ((r0 & 0xff) << 16) | ((g0 & 0xff) << 8) | (b0 & 0xff);
			}
			c = c.slice(1);
			var r, g, b, a = 255;
			if (c.length === 3) { r = parseInt(c.charAt(0) + c.charAt(0), 16); g = parseInt(c.charAt(1) + c.charAt(1), 16); b = parseInt(c.charAt(2) + c.charAt(2), 16); }
			else if (c.length === 4) { r = parseInt(c.charAt(0) + c.charAt(0), 16); g = parseInt(c.charAt(1) + c.charAt(1), 16); b = parseInt(c.charAt(2) + c.charAt(2), 16); a = parseInt(c.charAt(3) + c.charAt(3), 16); }
			else if (c.length === 6) { r = parseInt(c.substr(0, 2), 16); g = parseInt(c.substr(2, 2), 16); b = parseInt(c.substr(4, 2), 16); }
			else if (c.length >= 8) { r = parseInt(c.substr(0, 2), 16); g = parseInt(c.substr(2, 2), 16); b = parseInt(c.substr(4, 2), 16); a = parseInt(c.substr(6, 2), 16); }
			else return 0;
			return ((a & 0xff) << 24) | ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff);
		}
		function applyAlpha(v) {
			var a = ((v >>> 24) & 0xff) * (ctx.globalAlpha === undefined ? 1 : ctx.globalAlpha);
			return ((a & 0xff) << 24) | (v & 0xffffff);
		}
		o.context = ctx;
		o.canvas = o.canvas || {};
		o.canvas.width = w; o.canvas.height = h;
		o.draw = function (src, sx, sy, sw, sh) {
			// The game draws a cached image into a BitmapData (src/loader.js:162 `darkTileset.draw(
			// game.cache.getImage('Tileset'))`), and getImage returns {width,height,key} — not a texture.
			var t = 0;
			if (src) {
				if (src._isBmp) t = src.tex();
				else if (src._bmpd) t = src._bmpd.tex();
				else if (typeof src.tex === 'number') t = src.tex;
				else if (src._tex) t = src._tex;
				else if (src.key !== undefined) { var im = game.cache._images[src.key]; if (im) t = im.tex; }
			}
			if (t) { __rf3.bmp_draw(o._bmp, t); o._dirty = true; o._dirtyAll = true; }
			return o;
		};
		o.update = function () {};
		o.refreshBuffer = function () {};
		o.processPixelRGB = function (cb, ctx) { __rf3.bmp_darken(o._bmp); o._dirty = true; o._dirtyAll = true; o._dirtyRects = null; return o; };
		o.processPixel = function (cb, ctx) { return o; };
		o.getPixel = function () { return { r: 0, g: 0, b: 0, a: 0 }; };
		o.setPixel = function () {};
		o.clear = function () {};
		o.rect = function () { return o; };
		o.resize = function (w, h) { return o; };
		o.destroy = function () { if (o._bmp) { __rf3.bmp_free(o._bmp); o._bmp = 0; } };
		o.tex = function () {
			var t;
			// M46: rect-tracked uploads. M56: native-tracked dirty rows (_nativeDirty).
			if (!__rf3DisableBmpRectUpload && o._dirty && !o._dirtyAll && o._dirtyRects && o.canvas._tex) {
				t = __rf3.bmp_upload(o._bmp, o._dirtyRects);
			} else if (!__rf3DisableBmpRectUpload && o._dirty && !o._dirtyAll && o._nativeDirty && o.canvas._tex) {
				t = __rf3.bmp_upload(o._bmp);
			} else {
				t = __rf3.bmp_upload(o._bmp, o._dirtyAll ? true : undefined);
			}
			o._dirty = false; o._dirtyAll = false; o._dirtyRects = null; o._nativeDirty = false; o._rectCapSticky = false; o.canvas._tex = t; return t;
		};
		// M46: upload only if real pixels changed; a bare `dirty = true` with no canvas
		// op since the last upload is a no-op (saves a full 280x280 copy per HUD frame).
		o.syncTex = function () {
			// Bare `dirty = true` with no pixel change since the last upload: skip the
			// copy entirely. A bitmap with no texture yet always needs its creation
			// upload (initial state IS a change from "no texture").
			if (!o.canvas._tex) return o.tex();
			if (o._dirty && (o._dirtyAll || o._dirtyRects || o._nativeDirty)) return o.tex();
			o._dirty = false;
			return o.canvas._tex;
		};
		// Phaser's BitmapData exposes `dirty` as a plain flag the game sets after painting
		// (src/ui/ui-map.js:100); our upload path reads `_dirty`.
		Object.defineProperty(o, 'dirty', {
			get: function () { return !!o._dirty; },
			// The game writes `miniMapBMP.dirty = true` after repaints it decided not to
			// perform (ui-map.js:100-102); treat that as "sync please", not "pixels moved".
			set: function (v) { o._dirty = !!v; },
			configurable: true
		});
		o._isBmp = true;
		return o;
	}
	P.BitmapData = BitmapData;

	// ---------------------------------------------------------------- audio
	/* Key -> url, filled by the loader: the seven tracks are .mp3 and live on the streamed music
	 * channel, everything else is an .ogg effect voice. */
	var AUDIO_URL = {};
	function isMusicKey(key) {
		var u = AUDIO_URL[key];
		return typeof u === 'string' && u.length > 4 && u.slice(-4) === '.mp3';
	}
	function Sound(game, key) {
		this.game = game;
		this.key = key;
		this._isMusic = isMusicKey(key);
		this._vol = 1;
		this.volume = 1;
		this.loop = false;
		this.isPlaying = false;
		this.onDecoded = new Signal();
		this.onPlay = new Signal();
		this.onStop = new Signal();
		this.onComplete = new Signal();
	}
	Sound.prototype.play = function (marker, position, volume, loop) {
		if (volume !== undefined && volume !== null) this.volume = volume;
		this.loop = !!loop;
		this.isPlaying = true;
		__rf3.sound_play(this.key, this.loop ? 1 : 0, vol255(this.volume));
		return true;
	};
	Sound.prototype.stop = function () { this.isPlaying = false; __rf3.sound_stop(this.key); };
	// Phaser 2: loopFull(volume) falls back to the sound's own volume, so the title music keeps
	// the value gs.setMusicVolume() stored on the Sound instead of jumping to full gain.
	Sound.prototype.loopFull = function (vol) {
		this.loop = true;
		if (vol !== undefined && vol !== null) this.volume = vol;
		this.isPlaying = true;
		__rf3.sound_play(this.key, 1, vol255(this.volume));
		return this;
	};
	Sound.prototype.playLoop = Sound.prototype.loopFull;
	Sound.prototype.pause = function () { this.isPlaying = false; __rf3.sound_stop(this.key); };
	Sound.prototype.resume = function () {};
	// Phaser's fadeIn(duration, loop, marker) fades in to the sound's OWN volume: the game sets
	// that with gs.setMusicVolume(), so overwriting it with 1 made the settings slider a no-op.
	Sound.prototype.fadeIn = function (ms, loop, vol) {
		this.loop = !!loop;
		if (vol !== undefined && vol !== null) this.volume = vol;
		this.isPlaying = true;
		__rf3.sound_play(this.key, this.loop ? 1 : 0, vol255(this.volume));
		return this;
	};
	Sound.prototype.fadeOut = function (ms) { this.stop(); };
	Sound.prototype.destroy = function () {};
	/* Phaser volumes are 0..1; the mixer works in 0..255. Passing the raw fraction made
	 * loopFull() (main menu music) send 0 and quietly mute the track's gain. */
	Object.defineProperty(Sound.prototype, 'volume', {
		get: function () { return this._vol; },
		// gs.setMusicVolume() and the HUD mute write this every time; without the forward the
		// streamed track kept its old gain until the next play call.
		set: function (v) {
			this._vol = v;
			if (this._isMusic && __rf3.music_set_volume) __rf3.music_set_volume(vol255(v));
		},
		configurable: true
	});

	function vol255(v) {
		var n = (typeof v === 'number' && isFinite(v)) ? v : 1;
		n = n * 255;
		if (!(n > 0)) return 0;
		return n > 255 ? 255 : (n | 0);
	}
	P.Sound = Sound;

	function SoundManager(game) { this.game = game; this.mute = false; this.volume = 1; this.onMute = new Signal(); this.onUnMute = new Signal(); this._sounds = []; }
	SoundManager.prototype.add = function (key) { var s = game_audio(this.game, key); this._sounds.push(s); return s; };
	SoundManager.prototype.play = function (key, volume, loop) { var s = game_audio(this.game, key); return s.play('', 0, volume, loop); };
	SoundManager.prototype.stopAll = function () { for (var i = 0; i < this._sounds.length; i++) this._sounds[i].stop(); };
	SoundManager.prototype.pauseAll = SoundManager.prototype.stopAll;
	SoundManager.prototype.resumeAll = function () {};
	SoundManager.prototype.update = function () {};
	P.SoundManager = SoundManager;
	function game_audio(game, key) { return new Sound(game, key); }

	// ---------------------------------------------------------------- time / tweens
	function Timer(game, delay, cb, ctx, args) {
		this.game = game; this.delay = delay; this.cb = cb; this.ctx = ctx; this.args = args || [];
		this.running = false; this.elapsed = 0; this.repeat = false; this.onComplete = new Signal();
	}
	Timer.prototype.start = function () { this.running = true; this.elapsed = 0; return this; };
	Timer.prototype.stop = function () { this.running = false; return this; };
	Timer.prototype.update = function (dt) {
		if (!this.running) return;
		this.elapsed += dt;
		if (this.elapsed >= this.delay) {
			if (this.repeat) this.elapsed -= this.delay;
			else { this.running = false; this.onComplete.dispatch(this); }
			this.cb.apply(this.ctx || null, this.args);
		}
	};

	function Time(game) {
		this.game = game;
		this.now = 0;
		this.time = 0;
		this.timers = [];
		this._cs = 0;
		this.elapsed = 0;
		this.fps = 50;
		this.advancedTiming = false;
		this.events = {};
		Object.defineProperty(this, 'paused', { get: function () { return false; }, set: function () {} });
	}
	// game.time.create() returns a Phaser.Timer: the game reads `gs.timer.ms` for the
	// in-game clock and pauses it from the menus.
	function TimerObj(game, autoDestroy) {
		this.game = game;
		this.ms = 0;
		this.running = false;
		this.paused = false;
		this.expired = false;
		this.autoDestroy = !!autoDestroy;
		this.onComplete = new Signal();
		this._events = [];
	}
	TimerObj.prototype = {
		start: function () { this.running = true; this.paused = false; return this; },
		stop: function () { this.running = false; this.expired = true; return this; },
		reset: function () { this.ms = 0; this.running = false; this.paused = false; return this; },
		pause: function () { if (this.running) this.paused = true; return this; },
		resume: function () { this.paused = false; return this; },
		destroy: function () {
			this._events.length = 0;
			this.running = false;
			this.expired = true;
			if (this.game && this.game.time && this.game.time.remove) this.game.time.remove(this);
			return this;
		},
		add: function (delay, cb, ctx, args) {
			this._events.push({ delay: delay, cb: cb, ctx: ctx, args: args || [], elapsed: 0, loop: false, fired: 0 });
			return this;
		},
		loop: function (delay, cb, ctx, args) {
			var e = { delay: delay, cb: cb, ctx: ctx, args: args || [], elapsed: 0, loop: true, fired: 0 };
			this._events.push(e);
			return e;
		},
		remove: function (e) { var i = this._events.indexOf(e); if (i >= 0) this._events.splice(i, 1); return this; },
		update: function (dt) {
			if (!this.running || this.paused) return;
			this.ms += dt;
			for (var i = this._events.length - 1; i >= 0; i--) {
				var e = this._events[i];
				e.elapsed += dt;
				if (e.elapsed >= e.delay) {
					if (e.loop) { e.elapsed -= e.delay; } else { this._events.splice(i, 1); }
					e.cb.apply(e.ctx || null, e.args);
				}
			}
		}
	};
	P.Timer = TimerObj;

	Time.prototype.create = function (autoDestroy) {
		var t = new TimerObj(this.game, autoDestroy);
		this.timers.push(t);
		return t;
	};

	Time.prototype.add = function (t) { this.timers.push(t); return t; };
	Time.prototype.removeAll = function () { this.timers.length = 0; };
	Time.prototype.remove = function (t) { var i = this.timers.indexOf(t); if (i >= 0) this.timers.splice(i, 1); };
	Time.prototype.update = function () {
		var dt = this.game._dt;
		this.now = this.game._now;
		this.time = this.now;
		this.elapsed += dt;
		// Real frame rate, the way Phaser 2 does it when advancedTiming is on
		// (game.js:22 turns it on and ui-hud.js:229 prints game.time.fps). Counting the
		// frames we actually step and present, not the 50 Hz the logic wants: the old
		// hardcoded `this.fps = 50` made the HUD lie about a 20 fps device.
		this._fpsFrames = (this._fpsFrames || 0) + 1;
		this._fpsAcc = (this._fpsAcc || 0) + dt;
		if (this._fpsAcc >= 1000) {
			this.fps = Math.round(this._fpsFrames * 1000 / this._fpsAcc);
			this._fpsFrames = 0;
			this._fpsAcc = 0;
		}
		if (this.timers.length === 0) return;
		if (this.timers.length === 1) { this.timers[0].update(dt); return; }
		var l = this.timers.slice();
		for (var i = 0; i < l.length; i++) l[i].update(dt);
	};
	P.Time = Time;

	function TweenManager(game) { this.game = game; this._t = []; this._active = []; }
	TweenManager.prototype.create = function (obj) { return new Tween(this.game, obj, this); };
	TweenManager.prototype.add = function (t) { this._t.push(t); return t; };
	TweenManager.prototype.remove = function (t) { var i = this._t.indexOf(t); if (i >= 0) this._t.splice(i, 1); };
	TweenManager.prototype.removeAll = function () { this._t.length = 0; };
	TweenManager.prototype.update = function () {
		var dt = this.game._dt;
		for (var i = this._t.length - 1; i >= 0; i--) {
			var t = this._t[i];
			if (t.update(dt)) this._t.splice(i, 1);
		}
	};
	function Tween(game, obj, mgr) {
		this.game = game; this.obj = obj; this._steps = []; this._cur = -1; this._elapsed = 0;
		this.onComplete = new Signal(); this.onUpdate = new Signal(); this._running = false;
	}
	Tween.prototype.to = function (props, dur, easing, autoStart, delay, repeat, yoyo) {
		this._steps.push({ props: props, dur: dur || 1000, easing: easing || P.Easing.Default, delay: delay || 0, repeat: repeat || 0, yoyo: yoyo });
		if (autoStart) this.start();
		return this;
	};
	Tween.prototype.from = Tween.prototype.to;
	Tween.prototype.start = function () {
		this._running = true;
		this.game.tweens.add(this);
		this._cur = 0;
		this._elapsed = 0;
		this._from = null;
		return this;
	};
	Tween.prototype.stop = function () { this._running = false; return this; };
	Tween.prototype.update = function (dt) {
		if (!this._running) return true;
		var s = this._steps[this._cur];
		if (!s) { this._running = false; this.onComplete.dispatch(this.obj, this); return true; }
		if (this._elapsed === 0 && s.delay > 0) { this._elapsed = -s.delay; }
		this._elapsed += dt;
		if (this._elapsed < 0) return false;
		var k = this._elapsed / s.dur;
		if (k > 1) k = 1;
		if (!this._from) {
			this._from = {};
			for (var p in s.props) this._from[p] = this.obj[p];
		}
		var e = s.easing(k);
		for (var q in s.props) this.obj[q] = this._from[q] + (s.props[q] - this._from[q]) * e;
		this.onUpdate.dispatch(this.obj, this);
		if (k >= 1) {
			this._cur++;
			this._elapsed = 0;
			this._from = null;
			if (this._cur >= this._steps.length) {
				this._running = false;
				this.onComplete.dispatch(this.obj, this);
				return true;
			}
		}
		return false;
	};
	P.Tween = Tween;
	P.TweenManager = TweenManager;
	P.Timer = Timer;

	// ---------------------------------------------------------------- camera
	function Camera(game) {
		this.game = game;
		this.x = 0;
		this.y = 0;
		this.width = game.width;
		this.height = game.height;
		var self = this;
		// Phaser keeps x/y in `view` and exposes `position` as a Point view of it; the tile
		// renderer indexes tiles from game.camera.position (tile-map-display.js:60).
		Object.defineProperty(this, 'position', {
			get: function () { self._pos.set(self.view.x, self.view.y); return self._pos; },
			set: function (v) {
				if (typeof v.x !== 'undefined') self.view.x = v.x;
				if (typeof v.y !== 'undefined') self.view.y = v.y;
				if (self.bounds) self._clamp();
			}
		});
		this._pos = new Point(0, 0);
		this.bounds = new Rectangle(0, 0, game.width, game.height);
		this.deadzone = null;
		this.target = null;
		this.onFadeComplete = new Signal();
		this.onFlashComplete = new Signal();
		this.onShakeComplete = new Signal();
		this._fade = null;
		this._flash = null;
		this._shake = 0;
		this.rotation = 0;
		this.scale = new Point(1, 1);
		this._view = new Rectangle(0, 0, game.width, game.height);
		this.fadeEffect = { isRunning: false, startAlpha: 0, alpha: 0 };
		this.flashEffect = { isRunning: false, alpha: 0 };
	}
	Object.defineProperty(Camera.prototype, 'view', {
		get: function () {
			this._view.x = this.x;
			this._view.y = this.y;
			this._view.width = this.width;
			this._view.height = this.height;
			return this._view;
		},
		set: function (r) { this._view.x = r.x; this._view.y = r.y; this.x = r.x; this.y = r.y; }
	});
	Camera.prototype.setBounds = function (x, y, w, h) { this.bounds.setTo(x, y, w, h); return this; };
	Camera.prototype.setBoundsToWorld = function () { this.bounds.copyFrom(this.game.world.bounds); return this; };
	Camera.prototype.setSize = function (w, h) { this.width = w; this.height = h; return this; };
	Camera.prototype.follow = function (target) { this.target = target; return this; };
	Camera.prototype.unfollow = function () { this.target = null; return this; };
	Camera.prototype.focusOnXY = function (x, y) { this.x = x - this.width / 2; this.y = y - this.height / 2; this._clamp(); return this; };
	Camera.prototype.focusOn = function (obj) { return this.focusOnXY(obj.x, obj.y); };
	Camera.prototype._clamp = function () {
		var b = this.bounds;
		if (b.width <= 0) return;
		if (this.x < b.x) this.x = b.x;
		if (this.x + this.width > b.right) this.x = b.right - this.width;
		if (this.y < b.y) this.y = b.y;
		if (this.y + this.height > b.bottom) this.y = b.bottom - this.height;
	};
	Camera.prototype.fade = function (color, duration) {
		this._fade = { color: color, dur: duration || 1000, t: 0 };
		return this;
	};
	Camera.prototype.flash = function (color, duration) { this._flash = { color: color, dur: duration || 500, t: 0 }; return this; };
	Camera.prototype.shake = function (intensity, duration) { this._shake = duration || 500; return this; };
	Camera.prototype.reset = function () { this.x = 0; this.y = 0; this.roi = null; this.resetFX(); return this; };
	Camera.prototype.resetFX = function () { this._fade = null; this._flash = null; this._shake = 0; };
	Camera.prototype.update = function () {
		var dt = this.game._dt;
		if (this.target) {
			this.x = this.target.x - this.width / 2;
			this.y = this.target.y - this.height / 2;
			this._clamp();
		}
		if (this._fade) {
			this._fade.t += dt;
			this.fadeEffect.isRunning = true;
			this.fadeEffect.alpha = Math.min(1, this._fade.t / this._fade.dur);
			if (this._fade.t >= this._fade.dur) {
				this._fade = null;
				this.onFadeComplete.dispatch(this);
			}
		}
		if (this._flash) {
			this._flash.t += dt;
			this.flashEffect.alpha = 1 - Math.min(1, this._flash.t / this._flash.dur);
			if (this._flash.t >= this._flash.dur) { this._flash = null; this.flashEffect.alpha = 0; this.onFlashComplete.dispatch(this); }
		}
		if (this._shake > 0) this._shake -= dt;
	};
	P.Camera = Camera;

	// ---------------------------------------------------------------- input
	function DeviceButton(parent, code) {
		this.parent = parent;
		this.game = parent.game;
		this.buttonCode = code;
		this.isDown = false;
		this.isUp = true;
		this.event = null;
		this.onDown = new Signal();
		this.onUp = new Signal();
		this.onOver = new Signal();
		this.onOut = new Signal();
	}
	P.DeviceButton = DeviceButton;

	function Pointer(game) {
		this.game = game;
		this.x = 0; this.y = 0;
		this.worldX = 0; this.worldY = 0;
		this.isDown = false;
		this.isUp = true;
		this.justReleased = false;
		this.justPressed = false;
		this.button = 0;
		// Phaser 2 exposes the two mouse buttons as DeviceButtons with their own signals;
		// player-input.js binds to leftButton.onDown for click-to-move.
		this.leftButton = new DeviceButton(this, 0);
		this.rightButton = new DeviceButton(this, 2);
		this.middleButton = new DeviceButton(this, 1);
		this.leftButtonDown = function () { return this.leftButton.isDown; };
		this.leftButtonReleased = function () { return this.leftButton.isUp; };
		this.rightButtonDown = function () { return this.rightButton.isDown; };
		this.rightButtonReleased = function () { return this.rightButton.isUp; };
		this.getDistance = function () { return 0; };
		this.cameraOffset = new Point(0, 0);
	}

	// ---------------------------------------------------------------- keyboard
	// Keys are driven from the Vita pad (or a --script file) rather than DOM events: the host
	// publishes held/pressed/released bitmasks once per frame and this plugin turns them into
	// the Phaser Key objects the game already knows how to listen to.
	// Vita pad -> the game's own keyboard bindings. Cross is the action key because it is the
	// system confirm button on a Japanese/Asian Vita and the most used action here (attack).
	var PAD_KEYS = [
		[1, P.Keyboard.TAB],          // cross    -> auto-attack the nearest visible enemy
		[2, P.Keyboard.ESC],          // circle   -> cancel / close menu
		[4, P.Keyboard.E],            // square   -> auto-explore
		[8, P.Keyboard.T],            // triangle -> character sheet
		[16, P.Keyboard.UP], [32, P.Keyboard.DOWN], [64, P.Keyboard.LEFT], [128, P.Keyboard.RIGHT],
		[256, P.Keyboard.Q],          // L        -> quick weapon attack (ascend UpStairs when standing on UpStairs)
		[512, P.Keyboard.W],          // R        -> swap weapon (descend DownStairs when standing on DownStairs)
		// M93: SELECT (2048) triggers direct quick rest in GAME_STATE; menus still use L/R for tab/section jumps.
		[1024, P.Keyboard.ESC]        // start    -> open / close game menu
	];
	function Keyboard(game) {
		this.game = game;
		this.enabled = true;
		this._keys = {};
		this._map = {};              // keycode -> Key
		this.onDown = new Signal();
		this.onUp = new Signal();
		this.onPress = new Signal();
		this.lastKey = null;
	}
	Keyboard.prototype.addKey = function (code) {
		var k = this._map[code];
		if (!k) { k = new P.Key(this.game, code); this._map[code] = k; }
		return k;
	};
	Keyboard.prototype.addKeys = function (obj) {
		for (var k in obj) this.addKey(obj[k]);
		return this._map;
	};
	Keyboard.prototype.reset = function (hard) {
		for (var c in this._map) {
			var k = this._map[c];
			if (hard || true) { k.isDown = false; k.isUp = true; }
		}
	};
	Keyboard.prototype.isDown = function (code) { var k = this._map[code]; return !!(k && k.isDown); };
	Keyboard.prototype.justPressed = function (code) { var k = this._map[code]; return !!(k && k.justDown); };
	Keyboard.prototype.update = function (held, pressed, released, crossAsEnter) {
		if (!this.enabled) return;
		if (!held && !pressed && !released && !this._anyActive) return;
		// D-pad and left stick share the four direction keycodes.
		var want = this._want || (this._want = {});
		for (var wk in want) delete want[wk];
		if (held) {
			for (var i = 0; i < PAD_KEYS.length; i++) {
				var bit = PAD_KEYS[i][0];
				if (held & bit) {
					want[(bit === 1 && crossAsEnter) ? P.Keyboard.ENTER : PAD_KEYS[i][1]] = true;
				}
			}
		}
		this._dispatch(want);
	};
	Keyboard.prototype._dispatch = function (want) {
		var any = false;
		for (var c in this._map) {
			var k = this._map[c], w = !!want[c];
			if (w && !k.isDown) {
				k.isDown = true; k.isUp = false; k.timeDown = __rf3.now(); k.duration = 0;
				k.justDown = true; this.lastKey = k; any = true;
				k.onDown.dispatch(k, this.game.input);
				this.onDown.dispatch(k, this.game.input);
			} else if (!w && k.isDown) {
				k.isDown = false; k.isUp = true; k.justDown = false;
				k.onUp.dispatch(k, this.game.input);
				this.onUp.dispatch(k, this.game.input);
			} else {
				k.justDown = false;
				if (k.isDown) any = true;
			}
		}
		this._anyActive = any;
	};
	P.KeyboardPlugin = Keyboard;
	var INPUT_INDEX_SETTLE_UPDATES = 8;
	function InputManager(game) {
		this.game = game;
		this._inputUpdateEpoch = 0;
		this.activePointer = new Pointer(game);
		this.mousePointer = this.activePointer;
		this.keyboard = new Keyboard(game);
		this.onDown = new Signal();
		this.onUp = new Signal();
		this.onTap = new Signal();
		this.touch = { onDown: new Signal(), onUp: new Signal(), active: false };
		this.multiInputOverride = 0;
		this._moveCb = [];
		// Cumulative diagnostics; candidates/fallback describe the most recent build.
		// Settling uses exact traversal, counted in both fallbackQueries/churnFallbackQueries.
		this.indexStats = { queries: 0, rebuilds: 0, buildNodeVisits: 0, candidateTests: 0,
			structureChecks: 0, naiveNodeVisits: 0, oracleQueries: 0, fallbackQueries: 0,
			churnFallbackQueries: 0, invalidations: 0, candidates: 0, fallback: false,
			settling: false, stableUpdates: 0, settleUpdates: INPUT_INDEX_SETTLE_UPDATES };
		this.reset = function () {};
		this.getLocalPosition = function (obj, pt, out) { out = out || new Point(); out.x = pt.x - obj.x; out.y = pt.y - obj.y; return out; };
		this.addMoveCallback = function (fn, ctx) { this._moveCb.push({ fn: fn, ctx: ctx }); };
	}
	InputManager.prototype.update = function () {
		// One stability sample per input update, not per hover/down/up/re-hover query.
		this._inputUpdateEpoch++;
		var gp = this.game._pointer, p = this.activePointer;
		p.justPressed = gp.pressed; p.justReleased = gp.released;
		p.isDown = gp.down; p.isUp = !gp.down;
		p.pointerMode = gp.down ? 2 : 1;
		var hasPosition = gp.x >= 0 && gp.y >= 0;
		var moved = hasPosition && (gp.x !== p.x || gp.y !== p.y);
		// Touch keeps its last location on lift. Scripted/host hover uses the same path.
		// An absent (-1,-1) sample must not masquerade as movement and wake every idle frame.
		if (hasPosition) { p.x = gp.x; p.y = gp.y; }
		if (this.game.getMapZoom71 && this.game.getMapZoom71() !== 1) {
			var world71 = this.game.screenToWorld71(p.x, p.y); p.worldX = world71.x; p.worldY = world71.y;
		} else { p.worldX = p.x + this.game.camera.x; p.worldY = p.y + this.game.camera.y; }
		if (moved) {
			for (var i = 0; i < this._moveCb.length; i++) {
				var cb = this._moveCb[i]; cb.fn.call(cb.ctx, p, p.x, p.y, true);
			}
		}
		var hoverChanged = this._updateOver(p);
		var btn = gp.button === 2 ? p.rightButton : p.leftButton;
		if (gp.pressed) {
			btn.isDown = true; btn.isUp = false;
			btn.onDown.dispatch(p, this.game.input);
			this.onDown.dispatch(p);
			this._hitTest(p, 'down');
		}
		if (gp.released) {
			btn.isDown = false; btn.isUp = true;
			btn.onUp.dispatch(p, this.game.input);
			this.onUp.dispatch(p);
			this._hitTest(p, 'up');
			// A callback may close a menu or reveal a different row under a stationary pointer.
			hoverChanged = this._updateOver(p) || hoverChanged;
		}
		return moved || hoverChanged || gp.pressed || gp.released;
	};
	function topInput(group, p, stats) {
		stats.naiveNodeVisits++;
		if (group.visible === false || group.exists === false) return null;
		var ch = group.children;
		if (ch) {
			for (var i = ch.length - 1; i >= 0; i--) {
				var hit = topInput(ch[i], p, stats);
				if (hit) return hit;
			}
		}
		if (!group.input) return null;
		stats.candidateTests++;
		return inputContains(group, p) ? group : null;
	}
	InputManager.prototype.invalidateIndex = function () { inputRevision(this.game); };
	function inputContainsAt(o, p, cam, px, py, fixed) {
		if (!p || !o.input || !o.input.enabled || !o.parent) return false;
		var sx = o.scale ? o.scale.x : 1, sy = o.scale ? o.scale.y : 1;
		if (sx === 0 || sy === 0) return false;
		var x = p.x - px + (!fixed && cam ? cam.x : 0);
		var y = p.y - py + (!fixed && cam ? cam.y : 0);
		if (!fixed && o.game && o.game.getMapZoom71 && o.game.getMapZoom71() !== 1) {
			if (p.x < 0 || p.x >= HUD_START_X || p.y < 0 || p.y >= SCREEN_HEIGHT) return false;
			var world71 = o.game.screenToWorld71(p.x, p.y);
			x = world71.x - px; y = world71.y - py;
		}
		var rot = (o.rotation || 0) + (o.angle || 0) * Math.PI / 180;
		if (rot) {
			var cs = Math.cos(rot), sn = Math.sin(rot), rx = x;
			x = cs * x + sn * y; y = -sn * rx + cs * y;
		}
		x /= sx; y /= sy;
		if (o.hitArea && o.hitArea.contains) return !!o.hitArea.contains(x, y);
		var w = o._fw || 0, h = o._fh || 0;
		var x1 = -w * (o.anchor ? o.anchor.x : 0);
		var y1 = -h * (o.anchor ? o.anchor.y : 0);
		return x >= x1 && x < x1 + w && y >= y1 && y < y1 + h;
	}
	function queryInputTree(tn, p, cam, px, py, fixed, parentObj, parentMatch, stats) {
		var o = tn.object;
		if (o.visible === false || o.exists === false) return null;
		var ox = px + (o.x || 0), oy = py + (o.y || 0);
		var ofixed = fixed || !!o.fixedToCamera;
		var pm = parentMatch && (o.parent === parentObj);
		var sub = tn.children;
		if (sub) {
			for (var i = 0; i < sub.length; i++) {
				var hit = queryInputTree(sub[i], p, cam, ox, oy, ofixed, o, pm, stats);
				if (hit) return hit;
			}
		}
		if (!tn.hasInput) return null;
		stats.candidateTests++;
		return (pm ? inputContainsAt(o, p, cam, ox, oy, ofixed) : inputContains(o, p)) ? o : null;
	}
	InputManager.prototype._buildInputIndex = function () {
		var game = this.game, stats = this.indexStats, candidates = [], structures = [], fallback = false;
		var canWatch = RF3_HAS_NODE && !window.__rf3DisableNativeNode;
		var allNative = canWatch, hasWorld = false;
		function visit(node, ancestors, fixedChain) {
			stats.buildNodeVisits++;
			// Do not inspect unknown/sparse subtrees more eagerly than the oracle would
			// (a hidden raw array can contain holes that traversal never reaches).
			if (!node || node.game !== game) { fallback = true; return null; }
			var fixedHere = fixedChain || !!node.fixedToCamera;
			var ch = node.children, sub = null;
			if (ch || node.type === 1) {
				structures.push({ object: node, children: ch, length: ch ? (ch.length - (ch.__rf52InertDelta || 0)) : 0 });
				if (ch && ch.__inputChildrenGame !== game) { fallback = true; return null; }
				var path = { object: node, parent: ancestors };
				if (ch) {
					for (var i = ch.length - 1; i >= 0; i--) {
						var childTree = visit(ch[i], path, fixedHere);
						if (childTree) { if (!sub) sub = []; sub.push(childTree); }
					}
				}
			}
			// Include disabled, hidden and non-existing entries. Their state and geometry
			// stay live; a stationary pointer must notice re-enable/show/revive immediately.
			var hasInput = !!node.input;
			if (hasInput) candidates.push({ object: node, ancestors: ancestors });
			if (hasInput || sub) {
				if (allNative) {
					if (!RF3_UI_WATCH(node, 1)) allNative = false;
					if (node.hitArea && !(node.hitArea instanceof Rectangle)) allNative = false;
				}
				if (hasInput && !fixedHere) hasWorld = true;
				return { object: node, hasInput: hasInput, children: sub };
			}
			return null;
		}
		this._inputTree = visit(game.stage, null, false);
		this._inputTreeAllNative = allNative && !fallback && !!this._inputTree;
		this._inputTreeHasWorld = hasWorld;
		this._hoverValid = false;
		this._inputCandidates = candidates;
		this._inputStructures = structures;
		this._inputIndexStage = game.stage;
		this._inputIndexRevision = game.__inputRevision || 0;
		this._inputIndexFallback = fallback;
		this._inputPendingRevision = undefined; this._inputPendingStage = null;
		this._inputChurning = false;
		stats.settling = false; stats.stableUpdates = 0;
		stats.rebuilds++; stats.candidates = candidates.length; stats.fallback = fallback;
	};
	InputManager.prototype._objectAt = function (p) {
		var game = this.game, stats = this.indexStats;
		stats.queries++;
		// Debug A/B oracle. Defaults to the index; does not alter dispatch/pressed ownership.
		if (window.__rf3DisableInputIndex) { stats.oracleQueries++; return topInput(game.stage, p, stats); }
		if (this._inputIndexStage === game.stage && this._inputIndexRevision === (game.__inputRevision || 0)) {
			// Public array replacement/length changes need only O(groups) checks, never an
			// inert-leaf scan. Raw replacement arrays use the oracle (aliases bypass us).
			var structures = this._inputStructures;
			for (var i = 0; i < structures.length; i++) {
				stats.structureChecks++;
				var structure = structures[i], children = structure.object.children;
				if (children !== structure.children || (children && children.__inputChildrenGame === game && (children.length - (children.__rf52InertDelta || 0)) !== structure.length)) { this.invalidateIndex(); break; }
			}
		}
		if (this._inputIndexStage !== game.stage || this._inputIndexRevision !== (game.__inputRevision || 0)) {
			var revision = game.__inputRevision || 0, epoch = this._inputUpdateEpoch;
			if (this._inputIndexRevision !== undefined) {
				if (this._inputPendingRevision !== revision || this._inputPendingStage !== game.stage) {
					stats.invalidations++;
					// An isolated edit (including the 30-frame safety sort) may rebuild now.
					// Repeated edits during movement must not rebuild the full inert scene
					// every frame: use the ORIGINAL exact traversal until the scene settles.
					// Direct queries stay authoritative but do not advance the update epoch.
					if (this._inputLastInvalidationEpoch !== undefined &&
					    epoch - this._inputLastInvalidationEpoch <= INPUT_INDEX_SETTLE_UPDATES) this._inputChurning = true;
					this._inputLastInvalidationEpoch = epoch;
					this._inputPendingRevision = revision; this._inputPendingStage = game.stage;
					this._inputStableSince = epoch;
				}
				stats.stableUpdates = epoch - this._inputStableSince;
				if (this._inputChurning && stats.stableUpdates < INPUT_INDEX_SETTLE_UPDATES) {
					stats.settling = true;
					stats.fallbackQueries++; stats.churnFallbackQueries++;
					return topInput(game.stage, p, stats);
				}
			}
			this._buildInputIndex();
		} else if (stats.settling) {
			// A public stage swap can return to the still-valid cached root without a revision.
			this._inputPendingRevision = undefined; this._inputPendingStage = null;
			this._inputChurning = false; stats.settling = false; stats.stableUpdates = 0;
		}
		if (this._inputIndexFallback) { stats.fallbackQueries++; return topInput(game.stage, p, stats); }
		if (!this._inputTree) return null;
		if (!window.__rf3DisableInputHoverCache && this._inputTreeAllNative && p) {
			var grev = RF3_UI_REV();
			var cam = game.camera;
			var cx = this._inputTreeHasWorld && cam ? cam.x : 0;
			var cy = this._inputTreeHasWorld && cam ? cam.y : 0;
			var zoom71 = this._inputTreeHasWorld && game.getMapZoom71 ? game.getMapZoom71() : 1;
			if (this._hoverValid &&
			    this._hoverPx === p.x && this._hoverPy === p.y &&
			    this._hoverCamX === cx && this._hoverCamY === cy &&
			    this._hoverTree === this._inputTree &&
			    this._hoverGeomRev === grev && this._hoverZoom71 === zoom71) {
				stats.hoverCacheHits = (stats.hoverCacheHits || 0) + 1;
				return this._hoverObj;
			}
			var hit = queryInputTree(this._inputTree, p, cam, 0, 0, false, null, true, stats);
			this._hoverValid = true;
			this._hoverPx = p.x; this._hoverPy = p.y;
			this._hoverCamX = cx; this._hoverCamY = cy;
			this._hoverTree = this._inputTree;
			this._hoverGeomRev = grev; this._hoverZoom71 = zoom71;
			this._hoverObj = hit;
			return hit;
		}
		return queryInputTree(this._inputTree, p, game.camera, 0, 0, false, null, true, stats);
	};
	// Same-length raw children[i] writes, defineProperty, and Array.prototype methods
	// called directly bypass ordinary mutators. The unmodified game has none. Extensions
	// using them must call input.invalidateIndex(), or set __rf3DisableInputIndex = true.
	// Never pay for an inert-leaf scan on every query to guess whether such writes occurred.
	InputManager.prototype._updateOver = function (p) {
		// Test live scene state, not every 15th frame: hidden/refreshed talent rows and menu
		// transitions must update hover immediately even when the pointer has not moved.
		var over = this._objectAt(p), prev = this._overObject;
		if (over === prev) { if (over && over.input) over.input.isOver = true; return false; }
		this._overObject = over;
		if (prev && prev.input) {
			prev.input.isOver = false;
			if (prev.events && prev.events.onInputOut) prev.events.onInputOut.dispatch(prev, p);
		}
		if (over && over.input) {
			over.input.isOver = true;
			if (over.events && over.events.onInputOver) over.events.onInputOver.dispatch(over, p);
		}
		return true;
	};
	InputManager.prototype._hitTest = function (p, which) {
		if (which === 'down') {
			var target = this._objectAt(p);
			this._pressedObject = target;
			if (target) {
				target.input.isDown = true; target.input.isUp = false;
				target.events.onInputDown.dispatch(target, p);
			}
		} else {
			var pressed = this._pressedObject;
			this._pressedObject = null;
			if (pressed && pressed.input && pressed.input.isDown) {
				pressed.input.isDown = false; pressed.input.isUp = true;
				// Phaser releases a pressed-but-now-hidden target too, with isOver=false.
				// It never sends Up to a newly revealed button that was not pressed.
				var isOver = inputContains(pressed, p);
				if (pressed.exists !== false) pressed.events.onInputUp.dispatch(pressed, p, isOver);
				if (pressed.input) pressed.input.isOver = inputContains(pressed, p);
			}
		}
	};

	P.InputManager = InputManager;

	// ---------------------------------------------------------------- states
	function StateManager(game) {
		this.game = game;
		this.states = {};
		this.current = '';
		this.onUpdateCallback = null;
	}
	StateManager.prototype.add = function (key, state) { this.states[key] = state; return state; };
	StateManager.prototype.get = function (key) { return this.states[key]; };
	// Phaser queues a state change and performs it at the top of the next frame. That ordering
	// matters here: loader.create() calls game.load.start() which finishes synchronously and
	// starts the game state *inside* loader.create(); if that ran immediately, the loader's own
	// setup would then overwrite the new state's update callback.
	StateManager.prototype.start = function (key, clearWorld, clearCache) {
		if (!this.states[key]) { __rf3.log('no such state ' + key); return; }
		if (clearWorld === undefined) clearWorld = true;
		this._pending = key;
		this._clearWorld = clearWorld;
		this._clearCache = !!clearCache;
	};
	StateManager.prototype.preUpdate = function () {
		if (!this._pending) return;
		var key = this._pending;
		this._pending = null;
		if (this.current && this.states[this.current] && this.states[this.current].shutdown)
			this.states[this.current].shutdown();
		if (this._clearWorld) {
			this.game.world.removeAll(true);
			this.game.camera.reset();
			this.game.time.removeAll();
			this.game.tweens.removeAll();
			if (this.game.input) {
				this.game.input._overObject = null;
				this.game.input._pressedObject = null;
				this.game.input._hoverObj = null;
			}
		}
		if (this._clearCache) this.game.cache.destroy();
		this.current = key;
		var s = this.states[key];
		s.game = this.game;
		if (s.init) s.init.call(s);
		if (s.preload) s.preload.call(s);
		// M55: ensure all fast paths (tile/generator/explore/perf) are installed BEFORE the
		// very first state.create() runs — prevents frame-2 boot menu map generation (e.g.
		// TheSwamp4) from running unpatched before setInterval(..., 0) fires!
		if (typeof installTileFastPaths === 'function') installTileFastPaths();
		if (typeof installGeneratorFastPaths === 'function') installGeneratorFastPaths();
		if (typeof installExploreFastPaths === 'function') installExploreFastPaths();
		installLocale83();
		if (typeof installPerfPatches === 'function') installPerfPatches();
		var bootUI = (key === 'game' && window.__rf3BootUI && !window.__rf59BootDone &&
		              typeof __rf3 !== 'undefined' && typeof __rf3.boot_present === 'function');
		if (s.create) {
			if (bootUI) {
				window.__rf59BootDone = true;
				var bp = __rf3.boot_present;
				var saved = [], maxBootPct = 74;
				function hookBoot(obj, prop, pct) {
					if (!obj || typeof obj[prop] !== 'function') return;
					var orig = obj[prop];
					saved.push([obj, prop, orig]);
					obj[prop] = function () {
						if (pct > maxBootPct) {
							maxBootPct = pct;
							bp('加载中: ' + pct + '%', true);
						}
						return orig.apply(this, arguments);
					};
				}
				if (typeof gs !== 'undefined' && gs) {
					hookBoot(gs, 'createTileMapSprites', 78);
					hookBoot(gs, 'createHUDSprites', 82);
					hookBoot(gs, 'startMainMenu', 86);
					hookBoot(gs, 'generateRandomLevel', 90);
					hookBoot(gs, 'generateStairs', 92);
					hookBoot(gs, 'generateGlobalStuff', 94);
					hookBoot(gs, 'populateLevel', 96);
				}
				if (typeof frameSelector !== 'undefined' && frameSelector) {
					hookBoot(frameSelector, 'setAlternateTileFrames', 98);
				}
				try {
					bp('加载中: 75%', true);
					s.create.call(s);
				} finally {
					for (var si = 0; si < saved.length; si++)
						saved[si][0][saved[si][1]] = saved[si][2];
				}
				bp('加载完成', true);
				bp(null, false);
			} else {
				s.create.call(s);
			}
		}
		this.onUpdateCallback = s.update ? s.update.bind(s) : null;
	};
	StateManager.prototype.getCurrentState = function () { return this.states[this.current] || null; };
	StateManager.prototype.is = function (k) { return this.current === k; };
	StateManager.prototype.update = function () { if (this.onUpdateCallback) this.onUpdateCallback(); };
	StateManager.prototype.destroy = function () {};
	P.StateManager = StateManager;

	// ---------------------------------------------------------------- scale / canvas
	P.ScaleManager = {
		EXACT_FIT: 0, NO_SCALE: 1, SHOW_ALL: 2, RESIZE: 3, USER_SCALE: 4
	};
	function ScaleManagerImpl(game) {
		this.game = game;
		this.scaleMode = P.ScaleManager.NO_SCALE;
		this.width = game.width;
		this.height = game.height;
		this.pageAlignHorizontally = false;
		this.pageAlignVertically = false;
		this.offset = new Point(0, 0);
		this.setUserScale = function () { return this; };
		this.setMinMax = function () { return this; };
		this.setSize = function () { return this; };
		this.refresh = function () {};
		this.setGameSize = function () { return this; };
		this.onSizeChange = new Signal();
	}
	P.ScaleManagerImpl = ScaleManagerImpl;
	P.Canvas = {
		setImageRenderingCrisp: function () {},
		setImageRenderingBicubic: function () {},
		getSmoothingEnabled: function () { return false; },
		setSmoothingEnabled: function () {}
	};
	P.Device = { canvasBitBltShift: true, canUseMultiply: true, webGL: true, isMobile: true, isDesktop: false, touch: true, os: { android: false, iOS: false } };
	P.DeviceImpl = function () { return P.Device; };
	P.Display = { NONE: 0, LETTERBOX: 1 };
	P.OPEN_GL = 2;
	P.CANVAS = 1;
	P.AUTO = 0;
	P.HEADLESS = 3;
	P.VERSION = '2.11.1';
	P.blendModes = { NORMAL: 0, ADD: 1, MULTIPLY: 2, SCREEN: 3 };
	P.Textures = {};

	// ---------------------------------------------------------------- game
	function Factory(game) { this.game = game; }
	Factory.prototype.text = function (x, y, text, style, group) {
		var o = new Text(this.game, x, y, text, style);
		(this.game.world || this.game.stage).add(o);
		if (group) group.add(o);
		return o;
	};
	Factory.prototype.image = function (x, y, key, frame) {
		var o = new Image(this.game, x, y, key, frame);
		this.game.world.add(o);
		return o;
	};
	Factory.prototype.sprite = function (x, y, key, frame) {
		var o = new Sprite(this.game, x, y, key, frame);
		this.game.world.add(o);
		return o;
	};
	Factory.prototype.button = function (x, y, key, callback, ctx, over, out, down, up) {
		var o = new Button(this.game, x, y, key, callback, ctx, over, out, down, up);
		this.game.world.add(o);
		return o;
	};
	Factory.prototype.group = function (parent, name, addToStage) {
		var o = new Group(this.game, null, name, addToStage);
		(parent || this.game.world).add(o);
		return o;
	};
	Factory.prototype.spriteBatch = Factory.prototype.group;
	Factory.prototype.bitmapText = function (x, y, font, text, size, group) {
		var o = new BitmapText(this.game, x, y, font, text, size);
		(group || this.game.world).add(o);
		return o;
	};
	Factory.prototype.bitmapData = function (w, h, key, addToCache) {
		return new BitmapData(this.game, w, h);
	};
	Factory.prototype.audio = function (key, volume, loop) {
		var s = new Sound(this.game, key);
		if (volume !== undefined) s.volume = volume;
		return s;
	};
	Factory.prototype.existing = function (o) { this.game.world.add(o); return o; };
	Factory.prototype.tileSprite = function (x, y, w, h, key) { return this.image(x, y, key); };
	Factory.prototype.graphics = function () { return makeObj(this.game, 0, 0); };
	Factory.prototype.renderTexture = function () { return new BitmapData(this.game, 1, 1); };
	P.Factory = Factory;

	function Game(width, height, renderer, parent) {
		this.width = width;
		this.height = height;
		this.renderType = renderer;
		this.id = Math.random();
		this.isBooted = true;
		this.isRunning = true;
		this.config = {};
		this.resolution = 1;
		this._now = 0;
		this._dt = 16;
		this._keys = {};
		this._heldKeys = {};
		this._pointer = { x: 0, y: 0, down: false, pressed: false, released: false };
		this.canvas = { width: width, height: height, style: {}, getContext: function () { return null; }, oncontextmenu: null };
		this.cache = new Cache();
		this.stage = new Group(this, null, 'stage');
		this.stage.backgroundColor = 0x000000;
		this.world = new Group(this, null, 'world');
		this.stage.add(this.world);
		this.add = new Factory(this);
		this.make = this.add;
		this.camera = new Camera(this);
		this.math = P.Math;
		this.input = new InputManager(this);
		this.time = new Time(this);
		this.tweens = new TweenManager(this);
		this.sound = new SoundManager(this);
		this.scale = new ScaleManagerImpl(this);
		this.device = P.Device;
		this.renderer = { renderSession: { roundPixels: false }, resize: function () {}, setTexturePriority: function () {} };
		this.physics = { arcade: { enable: function () {}, disable: function () {}, setBoundsToWorld: function () {} } };
		this.rnd = rng;
		this.state = new StateManager(this);
		this.load = new Loader(this);
		this.particles = {};
		this.onPause = new Signal();
		this.onResume = new Signal();
		this.onBlur = new Signal();
		this.onFocus = new Signal();
		this.onResize = new Signal();
		this.onOrientationChange = new Signal();
		this.debug = { text: function () {}, body: function () {}, reset: function () {} };
		this.destroy = function () {};
		this.pause = function () {};
		this.resume = function () {};
		this.__frame = Game.prototype.__frame;
		this._tStep = 0; this._tWalk = 0; this._nFrames = 0; this._leaves = 0;
		g.game = this;
	}
	var _animClockMs = 0, _animTickIdx = 0, _animDtHist = new Float64Array(4096);
	Game.prototype.tickAnims = function (dt) {
		var curTick = _animTickIdx;
		_animDtHist[curTick & 4095] = dt;
		_animTickIdx = curTick + 1;
		_animClockMs += dt;
		var reg = __animReg;
		var slim = !window.__rf3DisableStepSlim;
		for (var i = reg.length - 1; i >= 0; i--) {
			var o = reg[i];
			var am = o.animations;
			var a = am.currentAnim;
			if (!o.exists || !a || !a.isPlaying) { animRegDel(o); continue; }
			if (slim && a._canDefer && (o.visible === false || (o.parent && o.parent.visible === false))) {
				if (a._pausedAt < 0) {
					if (a.killOnComplete || (a.onComplete && a.onComplete._l && a.onComplete._l.length > 0)) {
						a._canDefer = false;
					} else {
						a._pausedAt = _animClockMs - dt;
						a._pausedTick = curTick;
						continue;
					}
				} else {
					continue;
				}
			}
			if (a._pausedAt >= 0) {
				var elapsed = (_animClockMs - dt) - a._pausedAt;
				var pt = a._pausedTick;
				var missed = curTick - pt;
				a._pausedAt = -1;
				if (missed > 0 && a.frames && a.frames.length > 0) {
					var spf = 1000 / (a.speed || 60);
					var flen = a.frames.length;
					if (missed <= 4095) {
						var acc = a.accum, idx = a.index;
						for (var ti = pt; ti < curTick; ti++) {
							acc += _animDtHist[ti & 4095];
							while (acc >= spf) {
								acc -= spf;
								idx++;
								if (idx >= flen) idx = 0;
							}
						}
						a.accum = acc;
						if (idx !== a.index) {
							a.index = idx;
							a.frame = a.frames[idx];
							if (o.setFrame) o.setFrame(a.frame);
						}
					} else if (elapsed > 0) {
						var tot = a.accum + elapsed;
						if (tot >= spf) {
							var steps = Math.floor(tot / spf);
							a.accum = tot - steps * spf;
							a.index = (a.index + steps) % flen;
							a.frame = a.frames[a.index];
							if (o.setFrame) o.setFrame(a.frame);
						} else {
							a.accum = tot;
						}
					}
				}
			}
			am.update(dt);
		}
	};
	Game.prototype.step = function (dt, inputUpdated) {
		work43(this).fullSteps++;
		if (!inputUpdated) {
			this._dt = dt;
			this._now += dt;
			this.time.update();
			this.input.update();
		}
		this.tweens.update();
		this.state.update();
		this.tickAnims(dt);
		this.camera.update();
		this.stage.update();
	};
	// ---------------------------------------------------------------- loader
	function Loader(game) {
		this.game = game;
		this.onLoadStart = new Signal();
		this.onFileComplete = new Signal();
		this.onLoadComplete = new Signal();
		this.onFileStart = new Signal();
		this.onPackComplete = new Signal();
		this.onError = new Signal();
		this._files = [];
		this.progress = 0;
		this.totalFiles = 0;
		this.filesTotal = 0;
	}
	Loader.prototype._add = function (type, key, url, extra) {
		this._files.push({ type: type, key: key, url: url, extra: extra });
	};
	Loader.prototype.image = function (key, url) { this._add('image', key, url); return this; };
	Loader.prototype.spritesheet = function (key, url, fw, fh) { this._add('spritesheet', key, url, [fw, fh]); return this; };
	Loader.prototype.json = function (key, url) { this._add('json', key, url); return this; };
	Loader.prototype.audio = function (key, url, autoDecode) { this._add('audio', key, url); return this; };
	Loader.prototype.bitmapFont = function (key, png, xml) { this._add('bitmapFont', key, png, xml); return this; };
	Loader.prototype.atlas = function (key, png, json) { this._add('image', key, png); return this; };
	Loader.prototype.text = function (key, url) { this._add('text', key, url); return this; };
	Loader.prototype.pack = function () {};
	Loader.prototype.checkKeyExists = function () { return false; };
	Loader.prototype.start = function () {
		var n = this._files.length;
		this.totalFiles = n;
		this.filesTotal = n;
		var bootUI = !!(window.__rf3BootUI && !window.__rf59BootDone &&
		                typeof __rf3 !== 'undefined' && typeof __rf3.boot_present === 'function');
		this.onLoadStart.dispatch(this, n);
		if (bootUI) __rf3.boot_present('加载中: 10%', true);
		/* UI chrome is drawn at 1.5x device scale (2x sprite scale * 0.75 view). Point
		 * sampling turns its 1px source borders into 1px on one edge / 2px on the other
		 * (pixel centers land at 1/3 and 2/3 of a border texel), so the user saw the four
		 * borders of one button rendered differently thick. Chrome goes linear (even
		 * 1.5px everywhere); world tile art stays point for the crisp pixel look. */
		var UI_LINEAR = { Button: 1, SmallTextButton: 1, TextBox: 1, Bar: 1,
			UISlot: 1, BigSlot: 1, Menu: 1, SmallMenu: 1, HUD: 1, MiniMap: 1, Title: 1 };
		/* Small chrome sheets get an even better deal: their frames are resampled once at
		 * load to the exact device grid (2x sprite scale * view), with mirrored edges, so a
		 * 1px art border becomes the SAME 1.5px blend on all four sides and the quad draws
		 * 1:1 point-sampled. Larger art (Menu/HUD/MiniMap/Title) only needs linear. */
		var UI_PRESCALE = { Button: 1, SmallTextButton: 1, TextBox: 1,
			UISlot: 1, BigSlot: 1, Bar: 1 };
		window.__rf3UiPrescale = UI_PRESCALE;
		var lastDisp = -1;
		for (var i = 0; i < n; i++) {
			var f = this._files[i];
			var ok = true, texId;
			var ul = UI_LINEAR[f.key] ? 1 : 0;
			if (f.type === 'image') {
				texId = __rf3.tex_load(f.url, ul);
				ok = texId > 0;
				if (ok) this.game.cache.addImage(f.key, texId);
			} else if (f.type === 'spritesheet') {
				texId = __rf3.tex_load(f.url, ul);
				ok = texId > 0;
				if (ok) this.game.cache.addSpriteSheet(f.key, texId, f.extra[0], f.extra[1]);
			} else if (f.type === 'json') {
				var txt = __rf3.read_text(f.url);
				ok = txt !== null;
				if (ok) this.game.cache.addJSON(f.key, JSON.parse(txt));
			} else if (f.type === 'audio') {
				this.game.cache.addSound(f.key, { url: f.url });
				__rf3.sound_reg(f.key, f.url);
				AUDIO_URL[f.key] = f.url;
			} else if (f.type === 'bitmapFont') {
				this.game.cache.addBitmapFont(f.key, { png: f.url, xml: f.extra });
			}
			this.progress = Math.floor(((i + 1) / n) * 100);
			if (bootUI) {
				var dispPct = 10 + Math.floor(((i + 1) / n) * 58);
				this.onFileComplete.dispatch(dispPct, f.key, ok, i + 1, n);
				if (dispPct !== lastDisp) {
					lastDisp = dispPct;
					__rf3.boot_present('加载中: ' + dispPct + '%', i + 1 === n);
				}
			} else {
				this.onFileComplete.dispatch(this.progress, f.key, ok, i + 1, n);
			}
		}
		this._files.length = 0;
		if (bootUI) __rf3.boot_present('加载中: 70%', true);
		this.onLoadComplete.dispatch(this, n);
		if (bootUI) {
			/* Keep loader.text in sync with continuous progress so frame 1's regular render
			 * does not flash '加载完成' before frame 2 finishes gs.create() & map generation. */
			if (typeof loader !== 'undefined' && loader && loader.text && loader.text.setText) {
				loader.text.setText('加载中: 74%');
				if (typeof gs !== 'undefined' && gs && gs.centerText) gs.centerText(loader.text);
			}
			__rf3.boot_present('加载中: 74%', true);
		}
	};
	P.Loader = Loader;
	P.LoaderImpl = Loader;

	// ---------------------------------------------------------------- renderer
	// Truncating the far-edge inset on the map atlas loses 0.625 source rows.
	// Round at emission so changing zoom never invalidates cached sprite UVs.
	function packQuadUV(b, o, u0, v0, u1, v1) {
		var bias = CLIP71 ? 0.5 : 0; // magnified world only; preserve HUD and standard view
		b[o + 6] = u0 * 4096 + bias | 0; b[o + 7] = v0 * 4096 + bias | 0;
		b[o + 8] = u1 * 4096 + bias | 0; b[o + 9] = v1 * 4096 + bias | 0;
	}
	function emitQuad(tex, x, y, w, h, u0, v0, u1, v1, color, addBlend) {
		if (CMDN < CMD_MAX) {
			var b = CMD;
			var o = CMDN * CMD_STRIDE;
			b[o] = addBlend ? 0x100 : 0; b[o + 1] = tex;
			b[o + 2] = x * 16 | 0; b[o + 3] = y * 16 | 0;
			b[o + 4] = w * 16 | 0; b[o + 5] = h * 16 | 0;
			packQuadUV(b, o, u0, v0, u1, v1);
			b[o + 10] = color;
			CMDN++;
		}
	}
	// Rotated quad. (cx, cy) is where the sprite's OWN CENTRE lands after the rotation about
	// its anchor, so the C side can rotate around the centre and still match Phaser exactly:
	// T(p) = A + R(p - A) for the anchor A is the same rigid map as rotating about the centre C
	// and moving C to A + R(C - A). cos/sin are precomputed here because QuickJS trig costs
	// ~1.5 us per call and only a few sprites per frame are rotated.
	function emitQuadRot(tex, cx, cy, w, h, u0, v0, u1, v1, color, cs, sn, addBlend) {
		if (CMDN < CMD_MAX) {
			var b = CMD;
			var o = CMDN * CMD_STRIDE;
			b[o] = addBlend ? (3 | 0x100) : 3; b[o + 1] = tex;
			b[o + 2] = cx * 16 | 0; b[o + 3] = cy * 16 | 0;
			b[o + 4] = w * 16 | 0; b[o + 5] = h * 16 | 0;
			packQuadUV(b, o, u0, v0, u1, v1);
			b[o + 10] = color; b[o + 11] = cs * 4096 | 0; b[o + 12] = sn * 4096 | 0;
			CMDN++;
		}
	}
	function emitRect(x, y, w, h, color) {
		if (CMDN < CMD_MAX) {
			var b = CMD, o = CMDN * CMD_STRIDE;
			b[o] = 1; b[o + 1] = 0;
			b[o + 2] = x * 16 | 0; b[o + 3] = y * 16 | 0;
			b[o + 4] = w * 16 | 0; b[o + 5] = h * 16 | 0;
			b[o + 10] = color;
			CMDN++;
		}
	}
	function emitText(handle, x, y, color) {
		if (CMDN < CMD_MAX) {
			var b = CMD, o = CMDN * CMD_STRIDE;
			b[o] = 2; b[o + 1] = handle;
			b[o + 2] = x * 16 | 0; b[o + 3] = y * 16 | 0;
			b[o + 10] = color;
			CMDN++;
		}
	}
	// M71: map-only projection about the LEFT map viewport, never the whole screen.
	// Keep the original camera/40px simulation grid; a standard setting executes the
	// exact legacy arithmetic. Fixed UI/minimap and glyph sizes do not scale.
	function normalizeMapZoom71(v) { return v === 1.2 || v === 1.4 ? v : 1; }
	Game.prototype.getMapZoom71 = function () {
		return !g.__rf3DisableMapZoom71 && typeof gs !== 'undefined' && gs &&
			gs.globalState === 'GAME_STATE' && gs.pc ? normalizeMapZoom71(this.__mapZoom71) : 1;
	};
	Game.prototype.screenToWorld71 = function (x, y, out) {
		out = out || new Point();
		var z = this.getMapZoom71(), c = this.camera;
		if (z === 1) { out.x = x + c.x; out.y = y + c.y; }
		else {
			var ax = (typeof HUD_START_X === 'number' ? HUD_START_X : 950) / 2;
			var ay = (typeof SCREEN_HEIGHT === 'number' ? SCREEN_HEIGHT : 720) / 2;
			out.x = c.x + ax + (x - ax) / z; out.y = c.y + ay + (y - ay) / z;
		}
		return out;
	};
	Game.prototype.worldToScreen71 = function (x, y, out) {
		out = out || new Point();
		var z = this.getMapZoom71(), c = this.camera;
		if (z === 1) { out.x = x - c.x; out.y = y - c.y; }
		else {
			var ax = (typeof HUD_START_X === 'number' ? HUD_START_X : 950) / 2;
			var ay = (typeof SCREEN_HEIGHT === 'number' ? SCREEN_HEIGHT : 720) / 2;
			out.x = ax + (x - c.x - ax) * z; out.y = ay + (y - c.y - ay) * z;
		}
		return out;
	};
	Game.prototype.__invalidateMapZoom71 = function () {
		this.__mapZoomWake71 = true;
		if (this.input) {
			this.input._hoverValid = false;
			var p = this.input.activePointer;
			if (p) { var q = this.screenToWorld71(p.x, p.y); p.worldX = q.x; p.worldY = q.y; }
		}
		if (typeof gs !== 'undefined' && gs && gs.HUD) gs.HUD.__rf56DescCache = null;
	};
	Game.prototype.setMapZoom71 = function (value) {
		var z = normalizeMapZoom71(value), data = typeof gs !== 'undefined' && gs && gs.globalData;
		if (normalizeMapZoom71(this.__mapZoom71) === z && (!data || data.mapZoom71 === z)) return z;
		if (data && typeof gs.saveGlobalData === 'function') {
			var own = Object.prototype.hasOwnProperty.call(data, 'mapZoom71'), old = data.mapZoom71;
			data.mapZoom71 = z;
			try { gs.saveGlobalData(); }
			catch (e) { if (own) data.mapZoom71 = old; else delete data.mapZoom71; throw e; }
		}
		this.__mapZoom71 = z;
		this.__invalidateMapZoom71();
		if (typeof gs !== 'undefined' && gs && gs.optionsMenu && gs.optionsMenu.__rf71RefreshZoom) gs.optionsMenu.__rf71RefreshZoom();
		return z;
	};
	// Both features retry installation during startup and on every frame. They must
	// share one post-load hook, or each hides the other's marker and wraps it again.
	function installGlobalSettingsLoad() {
		var load = gs.loadGlobalData;
		if (typeof load !== 'function' || load.__rfSettingsLoad) return;
		var loadWithSettings = function () {
			var result = load.apply(this, arguments);
			if (typeof game !== 'undefined' && game) {
				var data = this.globalData;
				game.__mapZoom71 = normalizeMapZoom71(data && data.mapZoom71);
				game.__smoothMove77 = normalizeSmoothMove77(data && data.smoothMove77);
				game.__invalidateMapZoom71();
			}
			return result;
		};
		loadWithSettings.__rfSettingsLoad = true;
		gs.loadGlobalData = loadWithSettings;
	}
	function installMapZoom71() {
		if (typeof gs === 'undefined' || !gs) return false;
		installGlobalSettingsLoad();
		if (typeof gs.pointerTileIndex === 'function' && !gs.pointerTileIndex.__rf71Zoom) {
			var pointerTile = gs.pointerTileIndex;
			var index = function () {
				if (!game.getMapZoom71 || game.getMapZoom71() === 1) return pointerTile.apply(this, arguments);
				var p = game.input.activePointer;
				return this.toTileIndex(game.screenToWorld71(p.x, p.y));
			};
			index.__rf71Zoom = true; gs.pointerTileIndex = index;
		}
		return true;
	}
	P.__installMapZoom71 = installMapZoom71;

	// M77/M78: Smooth directional movement (Scheme C: on by default, toggleable in Options).
	// Keep fastMove=true for the original bounce, turn handling and NPC interpolation.
	// Only the player's manual walking speed differs from auto-explore; both use the
	// original camera follow. Input timing is independent of the interpolation speed:
	//   - M78 press-aligned tap grace (RF77_TAP_GRACE = 3, counted during step 1's moving frames
	//     so single taps <= 4 frames (~67 ms) move exactly 1 tile while continuous holds drop from
	//     5-6 frozen frames (~100 ms) down to 1 frame (16.7 ms));
	//   - M78 corner-turn release grace (RF77_CORNER_GRACE = 4, ~67 ms) so brief thumb lifts or
	//     Left Stick deadzone crossings during continuous glide do not re-trigger tap grace;
	//   - M78 wall-brush instant recovery (RF77_WALL_RECOVER_GRACE = 10): holding into the same
	//     wall keeps the 10-frame throttle, while steering away into open floor clears cooldown
	//     immediately without a 180 ms freeze;
	//   - Unchanged safety brakes on damage / newly-visible enemies / combat / doors / interactables.
	// When disabled (or window.__rf3DisableSmoothMove77), delegates verbatim to original fastMove===2.
	var RF77_TAP_GRACE = 3;
	var RF77_CORNER_GRACE = 4;
	var RF77_WALL_RECOVER_GRACE = 10;
	var RF77_INTERACT_HOLD = 10;
	var RF77_ATTACK_HOLD = 12;
	var RF79_MANUAL_WALK_SPEED = 14; // game pixels per simulation tick, 40 per tile

	function rf79DirectionalClick(pc, target, cooldown) {
		var body = pc.body;
		if ((cooldown !== 0 && cooldown !== RF77_TAP_GRACE) || !body || pc !== gs.pc ||
		    typeof pc.moveTo !== 'function' || typeof body.setTileIndex !== 'function' || typeof body.tweenSpeed !== 'function')
			return pc.clickTileIndex(target, false, true);

		var source = body.__rf79Walk;
		if (!source) {
			source = body.__rf79Walk = { direct: null, queued: new WeakMap() };
			var move = pc.moveTo, setTile = body.setTileIndex, speed = body.tweenSpeed;
			var entering = null, manual = false;
			pc.moveTo = function (to) {
				var previous = entering;
				entering = to === source.direct || (this.actionQueue && source.queued.get(to) === this.actionQueue) ? to : null;
				source.queued.delete(to);
				try { return move.apply(this, arguments); }
				finally { entering = previous; }
			};
			body.setTileIndex = function (to) {
				// Also called by teleports, knockback and weapon effects, even mid-stride.
				manual = entering === to;
				entering = null;
				return setTile.call(this, to);
			};
			body.tweenSpeed = function () {
				return manual && pc.fastMove === true && !this.isKnockBack && !pc.isMultiMoving && !pc.isExploring && game.getSmoothMove77()
					? RF79_MANUAL_WALK_SPEED : speed.call(this);
			};
		}
		// Squeezing starts synchronously; ordinary clicks produce new waypoint objects,
		// consumed later. A rejected click must never relabel a pre-existing route.
		var previousQueue = pc.actionQueue, previousDirect = source.direct, result;
		source.direct = target;
		try { result = pc.clickTileIndex(target, false, true); }
		finally { source.direct = previousDirect; }
		var q = pc.actionQueue;
		if (q && q !== previousQueue) {
			for (var i = 0; i < q.length; i++) {
				if (q[i].type === 'CLICK' && q[i].tileIndex) source.queued.set(q[i].tileIndex, q);
			}
		}
		return result;
	}

	function normalizeSmoothMove77(v) { return v === false ? false : true; }
	Game.prototype.getSmoothMove77 = function () {
		return !g.__rf3DisableSmoothMove77 && normalizeSmoothMove77(this.__smoothMove77);
	};
	Game.prototype.setSmoothMove77 = function (value) {
		var v = normalizeSmoothMove77(value), data = typeof gs !== 'undefined' && gs && gs.globalData;
		if (normalizeSmoothMove77(this.__smoothMove77) === v && (!data || data.smoothMove77 === v)) return v;
		if (data && typeof gs.saveGlobalData === 'function') {
			var own = Object.prototype.hasOwnProperty.call(data, 'smoothMove77'), old = data.smoothMove77;
			data.smoothMove77 = v;
			try { gs.saveGlobalData(); }
			catch (e) { if (own) data.smoothMove77 = old; else delete data.smoothMove77; throw e; }
		}
		this.__smoothMove77 = v;
		if (v && typeof gs !== 'undefined' && gs && gs.pc && gs.pc.fastMove === 2) {
			gs.pc.fastMove = true;
		}
		if (typeof gs !== 'undefined' && gs && gs.optionsMenu && gs.optionsMenu.__rf77RefreshSmooth) {
			gs.optionsMenu.__rf77RefreshSmooth();
		}
		return v;
	};
	function rf77VisibleHostiles(pc) {
		if (typeof gs === 'undefined' || !gs || !pc || !Array.isArray(gs.characterList)) return 0;
		var hostileFaction = (typeof FACTION !== 'undefined' && FACTION && FACTION.HOSTILE !== undefined) ? FACTION.HOSTILE : 1;
		var n = 0;
		for (var i = 0; i < gs.characterList.length; i++) {
			var c = gs.characterList[i];
			if (!c || c === pc || !c.isAlive || c.faction !== hostileFaction) continue;
			if (typeof pc.canSeeCharacter === 'function' && pc.canSeeCharacter(c)) n++;
		}
		return n;
	}
	function rf77HeldVector(keys) {
		if (!keys) return null;
		if ((keys.numPad1 && keys.numPad1.isDown) || (keys.end && keys.end.isDown)) return { x: -1, y: 1 };
		if ((keys.numPad2 && keys.numPad2.isDown) || (keys.down && keys.down.isDown)) return { x: 0, y: 1 };
		if ((keys.numPad3 && keys.numPad3.isDown) || (keys.pageDown && keys.pageDown.isDown)) return { x: 1, y: 1 };
		if ((keys.numPad4 && keys.numPad4.isDown) || (keys.left && keys.left.isDown)) return { x: -1, y: 0 };
		if ((keys.numPad6 && keys.numPad6.isDown) || (keys.right && keys.right.isDown)) return { x: 1, y: 0 };
		if ((keys.numPad7 && keys.numPad7.isDown) || (keys.home && keys.home.isDown)) return { x: -1, y: -1 };
		if ((keys.numPad8 && keys.numPad8.isDown) || (keys.up && keys.up.isDown)) return { x: 0, y: -1 };
		if ((keys.numPad9 && keys.numPad9.isDown) || (keys.pageUp && keys.pageUp.isDown)) return { x: 1, y: -1 };
		return null;
	}
	function rf77StepInfo(pc, target, isRepeat, wasGliding) {
		if (typeof gs === 'undefined' || !gs || !pc || !target) return { cd: RF77_INTERACT_HOLD, wall: false };
		if (typeof gs.isInBounds === 'function' && !gs.isInBounds(target)) return { cd: RF77_INTERACT_HOLD, wall: true };
		if (pc.isConfused) return { cd: RF77_INTERACT_HOLD, wall: false };
		var shiftDown = !!(gs.keys && gs.keys.shift && gs.keys.shift.isDown);
		if (!shiftDown && typeof pc.canAttack === 'function' && pc.canAttack(target)) return { cd: RF77_ATTACK_HOLD, wall: false };
		if (typeof gs.getObj === 'function') {
			var doorObj = gs.getObj(target, function (o) { return o && typeof o.isDoor === 'function' && o.isDoor(); });
			if (doorObj && typeof pc.canInteract === 'function' && pc.canInteract(target)) return { cd: RF77_INTERACT_HOLD, wall: false };
		}
		if (typeof pc.canReachItem === 'function' && pc.canReachItem(target)) return { cd: RF77_INTERACT_HOLD, wall: false };
		if (typeof pc.canInteract === 'function' && pc.canInteract(target)) return { cd: RF77_INTERACT_HOLD, wall: false };
		if (typeof pc.canTalk === 'function' && pc.canTalk(target)) return { cd: RF77_INTERACT_HOLD, wall: false };
		if (typeof pc.canMoveTo === 'function' && pc.canMoveTo(target) &&
		    typeof gs.isIndexSafe === 'function' && gs.isIndexSafe(pc.tileIndex, pc) &&
		    !gs.isIndexSafe(target, pc) && !shiftDown) return { cd: RF77_INTERACT_HOLD, wall: false };
		if (typeof pc.cantMoveFromCharm === 'function' && pc.cantMoveFromCharm(target)) return { cd: RF77_INTERACT_HOLD, wall: false };
		if (typeof pc.canJumpInPit === 'function' && pc.canJumpInPit(target)) return { cd: RF77_INTERACT_HOLD, wall: false };
		var movable = (typeof pc.canMoveTo === 'function' && pc.canMoveTo(target)) ||
		              (typeof pc.isSqueezeMove === 'function' && pc.isSqueezeMove(target));
		if (!movable) return { cd: RF77_INTERACT_HOLD, wall: true };
		return { cd: (isRepeat || wasGliding) ? 0 : RF77_TAP_GRACE, wall: false };
	}
	function rf77GetPcState(pc) {
		if (!pc.__rf77) {
			pc.__rf77 = {
				gliding: false,
				stopped: false,
				hp: pc.currentHp,
				hostiles: 0,
				dirHeld: false,
				tapPending: false,
				pressedThisStep: false,
				kbcRanThisStep: false,
				cornerGrace: 0,
				blockedWall: false,
				blockedDirX: 0,
				blockedDirY: 0,
				wallGrace: 0,
				wasGlidingBeforeWall: false,
			};
		}
		return pc.__rf77;
	}
	function rf77ResetTransient(st) {
		st.gliding = false;
		st.stopped = false;
		st.dirHeld = false;
		st.tapPending = false;
		st.pressedThisStep = false;
		st.kbcRanThisStep = false;
		st.cornerGrace = 0;
		st.blockedWall = false;
		st.wallGrace = 0;
		st.wasGlidingBeforeWall = false;
	}
	function rf77PostStep(gameObj) {
		if (typeof gs === 'undefined' || !gs || !gs.pc) return;
		var pc = gs.pc;
		var st = pc.__rf77;
		if (!st) return;
		var smooth = (gameObj && typeof gameObj.getSmoothMove77 === 'function') ? gameObj.getSmoothMove77() : false;
		if (!smooth || (gs.state !== 'GAME_STATE' && gs.state !== 'END_TURN')) {
			rf77ResetTransient(st);
			return;
		}
		var vec = rf77HeldVector(gs.keys);
		// Tick press-aligned tap grace even while step 1's CharacterBody is still MOVING / END_TURN,
		// so step 1's 2-3 gliding frames count toward the tap threshold instead of freezing afterwards.
		if (st.tapPending && !st.pressedThisStep && !st.kbcRanThisStep) {
			if (!vec) {
				pc.keyHoldTime = 0;
				st.tapPending = false;
				st.dirHeld = false;
			} else if (pc.keyHoldTime > 0) {
				pc.keyHoldTime -= 1;
				if (pc.keyHoldTime <= 0) {
					pc.keyHoldTime = 0;
					st.tapPending = false;
				}
			} else {
				st.tapPending = false;
			}
		}
		// If the player releases mid-glide while the body is still MOVING (before keyBoardControls runs),
		// start the brief corner-turn release grace so a quick direction change stays seamless.
		if (!vec && st.gliding && !st.stopped && !st.pressedThisStep && !st.kbcRanThisStep) {
			st.cornerGrace = RF77_CORNER_GRACE;
			st.gliding = false;
			st.dirHeld = false;
		} else if (!vec && st.cornerGrace > 0 && !st.pressedThisStep) {
			st.cornerGrace -= 1;
		}
		if (st.wallGrace > 0 && !st.pressedThisStep) {
			st.wallGrace -= 1;
			if (st.wallGrace <= 0) {
				st.wallGrace = 0;
				st.wasGlidingBeforeWall = false;
			}
		}
		st.pressedThisStep = false;
		st.kbcRanThisStep = false;
	}
	P.__smoothMovePostStep77 = rf77PostStep;
	function installSmoothMove77() {
		if (typeof gs === 'undefined' || !gs) return false;
		if (typeof game !== 'undefined' && game && game.__smoothMove77 === undefined && gs.globalData) {
			game.__smoothMove77 = normalizeSmoothMove77(gs.globalData.smoothMove77);
		}
		installGlobalSettingsLoad();
		if (typeof gs.onNumPadDown === 'function' && !gs.onNumPadDown.__rf77Smooth) {
			var origNumPadDown = gs.onNumPadDown;
			var wrappedNumPad = function (vector) {
				var smooth = (typeof game !== 'undefined' && game && typeof game.getSmoothMove77 === 'function')
					? game.getSmoothMove77() : false;
				if (!smooth) {
					if (gs.pc && gs.pc.__rf77) rf77ResetTransient(gs.pc.__rf77);
					return origNumPadDown.apply(this, arguments);
				}
				if (this.keyBoardMode || gs.state === 'USE_ABILITY_STATE') {
					return origNumPadDown.apply(this, arguments);
				}
				this.lastInputType = 'KEYBOARD';
				var pc = gs.pc;
				if (!pc) return;
				var st = rf77GetPcState(pc);
				if (gs.state !== 'GAME_STATE') {
					if (gs.state === 'END_TURN') {
						// Mid-glide direction change (e.g. rolling Left Stick around a corner):
						// clear brake and preserve glide cadence so keyBoardControls picks up the new direction cleanly.
						var keepGlide = (st.gliding && !st.stopped) || (st.cornerGrace > 0 && !st.stopped) ||
							(st.wasGlidingBeforeWall && (st.blockedWall || st.wallGrace > 0) &&
							 (vector.x !== st.blockedDirX || vector.y !== st.blockedDirY));
						st.stopped = false;
						st.dirHeld = true;
						st.hp = pc.currentHp;
						st.hostiles = rf77VisibleHostiles(pc);
						st.pressedThisStep = true;
						if (keepGlide) {
							st.gliding = true;
							st.cornerGrace = 0;
							st.blockedWall = false;
							st.wallGrace = 0;
							st.wasGlidingBeforeWall = false;
							st.tapPending = false;
							pc.keyHoldTime = 0;
						} else if (!st.gliding && pc.keyHoldTime > RF77_TAP_GRACE) {
							pc.keyHoldTime = RF77_TAP_GRACE;
							st.tapPending = true;
						}
					} else {
						rf77ResetTransient(st);
						pc.keyHoldTime = RF77_TAP_GRACE;
					}
					return;
				}
				var wallSteerAway = (st.blockedWall || st.wallGrace > 0) &&
					(vector.x !== st.blockedDirX || vector.y !== st.blockedDirY);
				var wasGliding = (st.gliding && !st.stopped) ||
					(st.cornerGrace > 0 && !st.stopped) ||
					(wallSteerAway && st.wasGlidingBeforeWall && !st.stopped);
				st.stopped = false;
				st.dirHeld = true;
				st.cornerGrace = 0;
				st.hp = pc.currentHp;
				st.hostiles = rf77VisibleHostiles(pc);
				st.pressedThisStep = true;
				var target = { x: pc.tileIndex.x + vector.x, y: pc.tileIndex.y + vector.y };
				var info = rf77StepInfo(pc, target, false, wasGliding);
				if (info.wall) {
					st.blockedWall = true;
					st.blockedDirX = vector.x;
					st.blockedDirY = vector.y;
					if (wasGliding) {
						st.wasGlidingBeforeWall = true;
						st.wallGrace = RF77_WALL_RECOVER_GRACE;
					} else {
						st.wasGlidingBeforeWall = false;
						st.wallGrace = 0;
					}
					st.gliding = false;
					st.tapPending = false;
				} else {
					st.blockedWall = false;
					st.wallGrace = 0;
					st.wasGlidingBeforeWall = false;
					st.gliding = (info.cd === 0);
					st.tapPending = (info.cd === RF77_TAP_GRACE);
				}
				pc.keyHoldTime = info.cd;
				if (typeof pc.stopExploring === 'function') pc.stopExploring();
				rf79DirectionalClick(pc, target, info.cd);
			};
			wrappedNumPad.__rf77Smooth = true;
			gs.onNumPadDown = wrappedNumPad;
		}
		if (typeof PlayerCharacter === 'function' && PlayerCharacter.prototype &&
		    typeof PlayerCharacter.prototype.keyBoardControls === 'function' &&
		    !PlayerCharacter.prototype.keyBoardControls.__rf77Smooth) {
			var origKbc = PlayerCharacter.prototype.keyBoardControls;
			var wrappedKbc = function () {
				var smooth = (typeof game !== 'undefined' && game && typeof game.getSmoothMove77 === 'function')
					? game.getSmoothMove77() : false;
				if (!smooth) {
					if (this.__rf77) rf77ResetTransient(this.__rf77);
					return origKbc.apply(this, arguments);
				}
				var st = rf77GetPcState(this);
				if (gs.state !== 'GAME_STATE') {
					rf77ResetTransient(st);
					if (this.keyHoldTime > 0) this.keyHoldTime -= 1;
					else if (this.keyHoldTime < 0) this.keyHoldTime = 0;
					return;
				}
				// If step 1 was already queued this frame by onNumPadDown, do not double-fire or burn grace frame.
				if (this.actionQueue && this.actionQueue.length > 0) return;
				st.kbcRanThisStep = true;
				var vec = rf77HeldVector(gs.keys);
				if (!vec) {
					if (st.gliding && !st.stopped) st.cornerGrace = RF77_CORNER_GRACE;
					st.gliding = false;
					st.stopped = false;
					st.dirHeld = false;
					st.tapPending = false;
					st.blockedWall = false;
					this.keyHoldTime = 0;
					return;
				}
				if (this.keyHoldTime < 0) this.keyHoldTime = 0;
				// Wall-brush instant recovery: if the previous cooldown was purely from brushing a wall
				// and the player has already steered to a different, plain walkable direction, clear cooldown now.
				if (this.keyHoldTime > 0 && st.blockedWall &&
				    (vec.x !== st.blockedDirX || vec.y !== st.blockedDirY)) {
					var steerTarget = { x: this.tileIndex.x + vec.x, y: this.tileIndex.y + vec.y };
					var steerInfo = rf77StepInfo(this, steerTarget, true, true);
					if (steerInfo.cd === 0) {
						this.keyHoldTime = 0;
						st.blockedWall = false;
						st.wallGrace = 0;
						st.wasGlidingBeforeWall = false;
						st.tapPending = false;
					}
				}
				if (this.keyHoldTime > 0) {
					this.keyHoldTime -= 1;
					if (this.keyHoldTime <= 0) st.tapPending = false;
					return;
				}
				st.tapPending = false;
				var curHostiles = rf77VisibleHostiles(this);
				if (!st.dirHeld) {
					st.dirHeld = true;
					st.stopped = false;
					st.hp = this.currentHp;
					st.hostiles = curHostiles;
				} else {
					if (this.currentHp < st.hp || curHostiles > st.hostiles) {
						st.stopped = true;
						st.gliding = false;
						st.cornerGrace = 0;
						st.blockedWall = false;
						st.wallGrace = 0;
						st.wasGlidingBeforeWall = false;
						st.hp = this.currentHp;
						st.hostiles = curHostiles;
						return;
					}
					if (this.currentHp > st.hp) st.hp = this.currentHp;
					if (curHostiles < st.hostiles) st.hostiles = curHostiles;
				}
				if (st.stopped) return;
				var target = { x: this.tileIndex.x + vec.x, y: this.tileIndex.y + vec.y };
				var info = rf77StepInfo(this, target, true, true);
				if (info.wall) {
					st.blockedWall = true;
					st.blockedDirX = vec.x;
					st.blockedDirY = vec.y;
					if (st.gliding || st.wasGlidingBeforeWall) {
						st.wasGlidingBeforeWall = true;
						st.wallGrace = RF77_WALL_RECOVER_GRACE;
					}
					st.gliding = false;
				} else {
					st.blockedWall = false;
					st.wallGrace = 0;
					st.wasGlidingBeforeWall = false;
					st.gliding = (info.cd === 0);
				}
				this.keyHoldTime = info.cd;
				rf79DirectionalClick(this, target, info.cd);
			};
			wrappedKbc.__rf77Smooth = true;
			PlayerCharacter.prototype.keyBoardControls = wrappedKbc;
		}
		return true;
	}
	P.__installSmoothMove77 = installSmoothMove77;

	// ---------------------------------------------------------------- M84 slot drag
	// Original flow (src/ui/ui-character-menu.js:387) picks an item up on the Button's
	// Up, so on a touch screen the carried icon only starts following after the finger
	// has left the screen. M84 keeps that flow and adds drag-and-drop: a press on a
	// filled slot picks the item up immediately, the icon then follows the contact, and
	// releasing over another slot places it there. Releasing over the slot the gesture
	// started on (a plain tap) or over empty space keeps carrying, so click-then-click
	// still behaves exactly as before. Each slot sprite keeps a direct reference to the
	// stock click callback captured at construction (UIItemSlot.prototype.slotClicked ->
	// this.callback = menu.slotClicked), so the sprite's own onInputUp signal is the only
	// place where a release can be re-routed before the original place logic runs.
	function installSlotDrag84() {
		if (window.__rf3DisableSlotDrag84) return false;
		if (typeof gs === 'undefined' || !gs || !gs.characterMenu) return false;
		var m = gs.characterMenu;
		if (m.__rf84Drag || !m.inventorySlots || !m.equipmentSlots) return false;
		if (typeof m.slotClicked !== 'function') return false;
		var st = m.__rf84Drag = { from: null, fromUi: null };
		function slotOf(sprite) {
			if (!sprite) return null;
			var lists = [m.equipmentSlots, m.inventorySlots], i, j, arr;
			for (i = 0; i < lists.length; i++) {
				arr = (lists[i] && lists[i].uiItemSlots) || [];
				for (j = 0; j < arr.length; j++) if (arr[j].slotSprite === sprite) return arr[j].itemSlot;
			}
			return null;
		}
		function bindList(list) {
			var arr = (list && list.uiItemSlots) || [], i;
			for (i = 0; i < arr.length; i++) {
				(function (ui) {
					var sp = ui && ui.slotSprite;
					if (!sp || !sp.events || ui.__rf84Bound) return;
					var cb = ui.callback;
					if (typeof cb !== 'function') return;
					if (!sp.onInputUp || !sp.onInputUp.removeAll || !sp.onInputUp.add) return;
					ui.__rf84Bound = true;
					// Press = pick the item up immediately so the floating icon follows the
					// finger. The Up handler owns placement, so the stock per-slot callback
					// (which would drop the item back into the source slot) is removed.
					sp.events.onInputDown.add(function () {
						if (!m.group || !m.group.visible) return;
						if (m.abilityIndexOnCursor !== -1 || m.itemOnCursor) return;
						if (!ui.itemSlot || !ui.itemSlot.hasItem || !ui.itemSlot.hasItem()) return;
						cb.call(m, ui.itemSlot, ui);
						if (m.itemOnCursor) { st.from = ui.itemSlot; st.fromUi = ui; st.justPicked = true; }
					});
					sp.onInputUp.removeAll();
					sp.onInputUp.add(function () {
						if (!m.group || !m.group.visible) return;
						/* M87: Scope drag-pickup suppression to the single press-release gesture
						 * that performed the pickup (`st.justPicked`). Once that release finishes,
						 * clear `st.from`/`st.justPicked` unconditionally so a second tap/Cross on
						 * the source slot (or placing a swapped item into the source slot) works. */
						if (st.justPicked) {
							var from = st.from;
							st.justPicked = false;
							st.from = null;
							st.fromUi = null;
							if (!m.itemOnCursor) return;
							var over = (game.input && game.input._objectAt)
								? game.input._objectAt(game.input.activePointer) : null;
							if (over && m.dropButton && over === m.dropButton) {
								m.dropClicked();
								return;
							}
							var target = slotOf(over);
							// Over nothing, or back on the source slot on pickup-release: keep carrying.
							if (!target || target === from) return;
							cb.call(m, target, ui);
							return;
						}
						cb.call(m, ui.itemSlot, ui);
					});
				})(arr[i]);
			}
		}
		bindList(m.equipmentSlots);
		bindList(m.inventorySlots);
		if (!m.__rf84CloseHooked && typeof m.close === 'function') {
			m.__rf84CloseHooked = true;
			var origClose = m.close;
			m.close = function () {
				st.justPicked = false;
				st.from = null;
				st.fromUi = null;
				return origClose.apply(this, arguments);
			};
		}
		return true;
	}
	P.__installSlotDrag84 = installSlotDrag84;


	var CMD = null, CMDN = 0;
	var Z71 = 1, W71 = 950, H71 = 720, CLIP71 = 0;
	function clip71(fixed) {
		if (Z71 === 1) return CMDN < CMD_MAX;
		var enabled = fixed ? 0 : 1;
		if (enabled === CLIP71) return CMDN < CMD_MAX;
		if (CMDN + 1 >= CMD_MAX) return false;
		var k = CMDN * CMD_STRIDE;
		for (var j = 0; j < CMD_STRIDE; j++) CMD[k+j] = 0;
		CMD[k] = 4; CMD[k+1] = enabled; CMD[k+4] = W71*16|0; CMD[k+5] = H71*16|0;
		CMDN++; CLIP71 = enabled; return true;
	}
	var __animActive = 0;
	// Objects with a playing animation. Phaser 2 ticks animations from
	// Sprite.preUpdateCore (src/phaser.js:48961); our walk() is a render-only pass,
	// so without this registry nothing ever advances a frame and effect sprites
	// freeze on their first frame (the black "Hit" slash) and are never destroyed.
	var __animReg = [];
	function animRegAdd(o) {
		for (var i = 0; i < __animReg.length; i++) if (__animReg[i] === o) return;
		__animReg.push(o);
	}
	function animRegDel(o) {
		var i = __animReg.indexOf(o);
		if (i >= 0) __animReg.splice(i, 1);
	}

	// Positions in Phaser 2 are relative to the parent group, so the walk accumulates the whole
	// parent chain. A fixedToCamera object (or anything inside a fixed group) is positioned in
	// screen space: Phaser moves the group to the camera origin each postUpdate, so its children
	// never scroll.
	var TEXW = [], TEXH = [];
	function walk(o, cam, ox, oy, fixedChain, alphaMul) {
		if (!o.visible || !o.exists) return;
		var px = ox + o.x, py = oy + o.y;
		var fixed = fixedChain || o.fixedToCamera;
		var camx = fixed ? 0 : cam.x, camy = fixed ? 0 : cam.y;
		if (o._kind === 1) {
			// text
			var w = o._w * o.scale.x, h = o._fh * o.scale.y;
			var tx = px - w * o.anchor.x - camx;
			var ty = py - h * o.anchor.y - camy;
			var zoomText71 = !fixed && Z71 !== 1;
			if (zoomText71) {
				tx = W71/2 + (px-camx-W71/2)*Z71 - w*o.anchor.x;
				ty = H71/2 + (py-camy-H71/2)*Z71 - h*o.anchor.y;
			}
			if (tx > -w - 8 && ty > -h - 8 && tx < (zoomText71 ? W71 : 1280) + 8 && ty < 720 + 8 && clip71(fixed)) {
				var col = o._color;
				var a = Math.floor(((col >>> 24) & 0xff) * o.alpha * alphaMul);
				emitText(o._h, tx, ty, (a << 24) | (col & 0xffffff));
			}
			return;
		}
		var ch = o.children;
		if (ch !== undefined) {
			if (o === R44_GROUP && render44Use(o, ch, cam, px, py, fixed, alphaMul, camx, camy)) return;
			// Inline the visibility test: a frame walks ~2000 nodes and most of them (tile sprites,
			// parked menu widgets) are hidden, so skipping them here instead of one call deeper
			// saves a JS call per hidden child.
			for (var i = 0; i < ch.length; i++) {
				var k = ch[i];
				if (k.visible === false || k.exists === false) continue;
				walk(k, cam, px, py, fixed, alphaMul);
			}
			return;
		}
		if (o._bmpSrc && o._bmpSrc._dirty) o._tex = o._bmpSrc.syncTex();
		if (!o._tex) return;
		// sprite / image / button
		var sw = o._fw * o.scale.x, sh = o._fh * o.scale.y;
		var sx = px - sw * o.anchor.x - camx;
		var sy = py - sh * o.anchor.y - camy;
		var zoomSprite71 = !fixed && Z71 !== 1;
		if (zoomSprite71) {
			sx = W71/2 + (sx-W71/2)*Z71; sy = H71/2 + (sy-H71/2)*Z71;
			sw *= Z71; sh *= Z71;
			if (Math.min(sx,sx+sw) > W71+8 || Math.min(sy,sy+sh) > H71+8 || Math.max(sx,sx+sw) < -8 || Math.max(sy,sy+sh) < -8) return;
		} else if (sx > 1280 + 8 || sy > 720 + 8 || sx + sw < -8 || sy + sh < -8) return;
		var f = o._frame | 0;
		if (f < 0) f = 0;
		// The atlas cell UVs depend only on (texture, frame, frame layout), which change far less
		// often than the sprite moves. Cache them on the sprite: this removes a modulo, a division,
		// two array lookups and four divisions from EVERY visible leaf — ~800 leaves/frame at 5.4 ms
		// walk time. Texture ids carry a generation counter, so a recreated texture is a new id and
		// the cache invalidates itself; bitmap sources bump _tex on re-upload the same way.
		if (o._uvt !== o._tex || o._uvf !== f) {
			var cols = o._cols || 1;
			// Texture dimensions are cached in JS: a round trip into C costs ~1 us and this runs for
			// every sprite whose frame changed since last time.
			var tw = TEXW[o._tex], th = TEXH[o._tex];
			if (tw === undefined) { tw = __rf3.tex_w(o._tex); th = __rf3.tex_h(o._tex); TEXW[o._tex] = tw; TEXH[o._tex] = th; }
			// Nearest-filtered sampling: cover the whole cell, but stop a hair short of the border so
			// the last screen column cannot round into the neighbouring atlas cell. A half-texel inset
			// (the previous approach) dropped the outermost source pixel of every sprite, which is
			// exactly where the button art keeps its 1px outline.
			var hu = 0.001 / tw, hv = 0.001 / th;
			/* _ufw/_ufh are the frame dims on the TEXTURE (device-prescaled for chrome), while
			 * _fw/_fh stay the game-space layout dims the sprite sizes come from. */
			var ufw = o._ufw || o._fw, ufh = o._ufh || o._fh;
			var cx = f % cols, cy = (f / cols) | 0;
			o._u0 = (cx * ufw) / tw + hu; o._v0 = (cy * ufh) / th + hv;
			o._u1 = ((cx + 1) * ufw) / tw - hu; o._v1 = ((cy + 1) * ufh) / th - hv;
			o._uvt = o._tex; o._uvf = f;
		}
		var color = o.tint === 0xffffff ? 0xffffffff : (0xff000000 | (o.tint & 0xffffff));
		var aa = Math.floor(((color >>> 24) & 0xff) * o.alpha * alphaMul);
		color = (aa << 24) | (color & 0xffffff);
		// angle is degrees, rotation radians (Phaser keeps them in sync; the game sets one or
		// the other per object, never both, so the sum is safe).
		var rot = o.rotation + o.angle * 0.017453292519943295;
		if (rot) {
			var cs = Math.cos(rot), sn = Math.sin(rot);
			var dx = (0.5 - o.anchor.x) * sw, dy = (0.5 - o.anchor.y) * sh;
			var ccx = px - camx + dx * cs - dy * sn;
			var ccy = py - camy + dx * sn + dy * cs;
			if (zoomSprite71) {
				ccx = W71/2 + (px-camx-W71/2)*Z71 + dx*cs-dy*sn;
				ccy = H71/2 + (py-camy-H71/2)*Z71 + dx*sn+dy*cs;
			}
			// Cull on the bounding circle of the rotated sprite, not its unrotated box.
			var rr = 0.5 * Math.sqrt(sw * sw + sh * sh);
			var addBlend = (o.blendMode === 1);
			if (ccx > -rr - 8 && ccy > -rr - 8 && ccx < (zoomSprite71 ? W71 : 1280) + rr + 8 && ccy < 720 + rr + 8 && clip71(fixed))
				emitQuadRot(o._tex, ccx, ccy, sw, sh, o._u0, o._v0, o._u1, o._v1, color, cs, sn, addBlend);
			return;
		}
		if (clip71(fixed)) emitQuad(o._tex, sx, sy, sw, sh, o._u0, o._v0, o._u1, o._v1, color, o.blendMode === 1);
	}

	// M44: retain numeric floor geometry in native CPU memory. Ordinary live fields
	// are read by the bounded descriptor adapter: NO observer accessors, Proxy,
	// scene-wide cache, synthetic UV warming, or per-N-frame invalidation. Unknown
	// descriptors/bitmap/text/rotation or cold-visible UVs take the original walk
	// on THIS frame, before the GPU scene opens. Walls/torches stay on their original
	// ordered path. The rejected watcher implementation lives only in test fixtures.
	var R44_GROUP = null, R44_FLOOR_REFRESH = false;
	function render44Use(group, ch, cam, px, py, fixed, alphaMul, camx, camy) {
		if (Z71 !== 1 && !fixed) return false;
		if(g.__rf3DisableRetained44 || __rf3.floor_version!==2 ||
		   typeof __rf3.floor_emit!=='function' || px!==0 || py!==0 || alphaMul!==1) return false;
		// A real floor refresh commonly changes lazy UVs. Do the authoritative walk
		// immediately on that frame, instead of paying native preflight THEN the
		// same walk. This is exact fallback, never stale data or N-frame rendering.
		if(R44_FLOOR_REFRESH) {group.game.__render44RefreshSkips=(group.game.__render44RefreshSkips||0)+1;return false;}
		// Use coordinates already read by the original root walk. Native own-data
		// guards reject exotic cameras/arrays BEFORE any traps. Reading ch.length or
		// reflecting a Proxy here would otherwise add effects before fallback.
		var end=__rf3.floor_emit(ch,CMDN,camx,camy,cam,!!fixed);
		if(end<0) return false;
		if(end<CMDN || end>CMD_MAX) throw new Error('invalid native floor append count');
		CMDN=end; return true;
	}
	Game.prototype.invalidateRetained44=function () {
		if(typeof __rf3.floor_invalidate==='function') __rf3.floor_invalidate();
	};
	Game.prototype.renderStats44=function () {
		var s=typeof __rf3.floor_stats==='function'?__rf3.floor_stats():null;
		if(s)s.refreshSkips=this.__render44RefreshSkips||0;
		return s;
	};

	// M43: Conservative ambient/presentation split. No lower-rate simulation, no Nth-frame
	// recovery. Every blocker is evaluated AFTER current timer/input callbacks. Characters,
	// body offset decay, popups, pointer descriptions, menu, camera, tiles and sort stay live.
	function work43(game) {
		return game.__workStats || (game.__workStats = {fullSteps:0, ambientSteps:0,
			hudRuns:0, hudSkips:0, hudByComponent:{}, ambientReason:'unclassified'});
	}
	function denyAmbient(game, reason) { work43(game).ambientReason=reason; return false; }
	function ambientAnimationOwner(sprite) {
		var owner=sprite.__rf43AmbientOwner;
		if (owner && owner.sprite===sprite && owner.isAlive) return owner;
		var lists=[gs.objectList,gs.floorItemList];
		for (var li=0;li<lists.length;li++) {
			var list=lists[li];
			if (!list) continue;
			for (var i=0;i<list.length;i++) {
				var ob=list[i];
				if (ob && ob.isAlive && ob.sprite===sprite &&
					((typeof DefaultObject==='function' && ob instanceof DefaultObject) ||
					 (typeof FloorItem==='function' && ob instanceof FloorItem))) {
					sprite.__rf43AmbientOwner=ob; return ob;
				}
			}
		}
		return null;
	}
	Game.prototype.canAmbientStep = function (inputChanged) {
		if (window.__rf3DisableAmbientStep) return denyAmbient(this,'disabled');
		if (inputChanged) return denyAmbient(this,'input');
		for(var fi=0;fi<6;fi++) if(__rf3.input_flags(fi)) return denyAmbient(this,'input');
		for(var si=8;si<14;si++) if(__rf3.input_flags(si)) return denyAmbient(this,'input');
		if(this.__nav76 && (this.__nav76.wake || this.__nav76.hudMode)) return denyAmbient(this,'input');
		var keys=this.input.keyboard._map;
		for(var kc in keys) if(keys[kc].isDown) return denyAmbient(this,'keyboard');
		if (typeof gs==='undefined' || !gs || this.state.getCurrentState()!==gs ||
			gs.globalState!=='GAME_STATE' || !gs.pc || !gs.HUD ||
			!Array.isArray(gs.characterList) || !Array.isArray(gs.projectileList) ||
			!Array.isArray(gs.particleList) || !Array.isArray(gs.particleGeneratorList))
			return denyAmbient(this,'unknown-scene');
		if (gs.state!=='GAME_STATE' && gs.state!=='CHARACTER_MENU_STATE') return denyAmbient(this,'state');
		var pc=gs.pc;
		if (!pc.isAlive || !(pc.currentHp>0) || gs.pauseTime!==0 ||
			!Array.isArray(pc.actionQueue) || pc.actionQueue.length || pc.isExploring ||
			pc.isStunned || pc.isAsleep || pc.isMultiMoving || pc.keyHoldTime!==0)
			return denyAmbient(this,'player-work');
		if (!gs.activeCharacter || gs.activeCharacter.state==='PAUSE' ||
			(gs.state==='GAME_STATE' && (gs.activeCharacter!==pc || pc.state!=='WAITING')))
			return denyAmbient(this,'turn-owner');
		if (gs.state==='CHARACTER_MENU_STATE' && (!gs.characterMenu || typeof gs.characterMenu.update!=='function'))
			return denyAmbient(this,'menu');
		if (gs.projectileList.length || gs.particleGeneratorList.length) return denyAmbient(this,'effects');
		// Only permanent LightCircle instances are pure here. Arbitrary AnimEffect onFrame
		// callbacks (e.g. SummonCircle), finite particles and dead cleanup take normal update.
		for(var pi=0;pi<gs.particleList.length;pi++) {
			var particle=gs.particleList[pi];
			if (typeof LightCircle!=='function' || !(particle instanceof LightCircle) ||
				particle.update!==LightCircle.prototype.update || !particle.isAlive ||
				!particle.noLife || particle.fade) return denyAmbient(this,'particles');
		}
		if (typeof CharacterBody!=='function' || typeof CharacterEventQueue!=='function')
			return denyAmbient(this,'unknown-body');
		for(var ci=0;ci<gs.characterList.length;ci++) {
			var ch=gs.characterList[ci];
			if(!ch.isAlive) continue;
			var body=ch.body,eq=ch.eventQueue;
			if (!(body instanceof CharacterBody) || body.onUpdateFrame!==CharacterBody.prototype.onUpdateFrame ||
				body.destinationPos!==CharacterBody.prototype.destinationPos || body.state!=='WAITING' ||
				body.isKnockBack || ch.isMultiMoving || !body.position || !body.tileIndex ||
				!(eq instanceof CharacterEventQueue) || eq.isProcessing!==CharacterEventQueue.prototype.isProcessing ||
				eq.isProcessing()) return denyAmbient(this,'body-event');
			var dest=body.destinationPos();
			if(!dest || body.position.x!==dest.x || body.position.y!==dest.y)
				return denyAmbient(this,'off-center');
		}
		if(this.tweens._t.length || this.state._pending || this.camera._fade ||
			this.camera._flash || this.camera._shake>0 ||
			(this.camera.fadeEffect.isRunning && this.camera.fadeEffect.alpha>0 && this.camera.fadeEffect.alpha<1) ||
			P.__timerPending()) return denyAmbient(this,'callback-work');
		for(var ti=0;ti<this.time.timers.length;ti++) {
			var timer=this.time.timers[ti];
			if(timer.running && timer._events.length) return denyAmbient(this,'timer');
		}
		for(var ai=0;ai<__animReg.length;ai++) {
			var sprite=__animReg[ai],a=sprite.animations && sprite.animations.currentAnim;
			if(!sprite.exists || !a || !a.isPlaying) continue;
			var owner=ambientAnimationOwner(sprite);
			var frames=owner && (owner.type ? owner.type.anim : owner.item && owner.item.type.anim);
			if(!owner || !a.loop || a.name!=='anim' || !frames || frames.length!==a.frames.length)
				return denyAmbient(this,'animation');
			for(var af=0;af<frames.length;af++) if(frames[af]!==a.frames[af]) return denyAmbient(this,'animation');
		}
		work43(this).ambientReason='ambient'; return true;
	};
	Game.prototype.ambientStep = function (dt) {
		work43(this).ambientSteps++;
		// Exact presentation subsequence of src/game-loop.js. Retain original updates of
		// permanent light circles so following sprites/offsets are synchronized as before.
		gs.updateParticles();
		gs.updateCharacterFrames();
		gs.HUD.refresh();
		gs.updateDamageText();
		gs.updateHUDTileSprites();
		if(gs.state==='CHARACTER_MENU_STATE') gs.characterMenu.update();
		this.camera.focusOnXY(gs.pc.body.position.x + HUD_WIDTH/2, gs.pc.body.position.y);
		gs.shadowMaskSprite.x=gs.pc.body.position.x;
		gs.shadowMaskSprite.y=gs.pc.body.position.y;
		gs.updateTileMapSprites();
		gs.objectSpritesGroup.sort('y',P.Group.SORT_ASCENDING);
		this.tickAnims(dt);this.camera.update();this.stage.update();
	};
	function sameTuple(a,b) {
		if(!a || a.length!==b.length) return false;
		for(var i=0;i<a.length;i++) if(a[i]!==b[i] && !(a[i]!==a[i] && b[i]!==b[i])) return false;
		return true;
	}
	function hudCounter(name,skip) {
		var st=work43(game),row=st.hudByComponent[name] || (st.hudByComponent[name]={runs:0,skips:0});
		if(skip){st.hudSkips++;row.skips++;}else{st.hudRuns++;row.runs++;}
	}
	function cacheHudMethod(proto,name,signature) {
		var orig=proto[name];
		if(typeof orig!=='function') return;
		proto[name]=function () {
			if(window.__rf3DisableHUDDirty || !gs.pc) return orig.apply(this,arguments);
			var store=this.__rf43Dirty || (this.__rf43Dirty={});
			var row=store[name],key=signature.call(this);
			if(row && row.pc===gs.pc && row.hud===gs.HUD && sameTuple(row.key,key)) {hudCounter(name,true);return;}
			var out=orig.apply(this,arguments);
			store[name]={pc:gs.pc,hud:gs.HUD,key:signature.call(this)};
			hudCounter(name,false);return out;
		};
	}
	var installedWorkHud=false,installedWorkSlots=false,installedWorkCharMenu=false;
	function sameVal(a,b) { return a===b || (a!==a && b!==b); }
	function installFirstBatchPolicies() {
		if(installedWorkHud && installedWorkSlots && installedWorkCharMenu) return true;
		if(!installedWorkHud && typeof HUD==='function') {
			var barsOrig=HUD.prototype.refreshBars;
			if(typeof barsOrig==='function') {
				HUD.prototype.refreshBars=function () {
					if(window.__rf3DisableHUDDirty || !gs.pc) return barsOrig.apply(this,arguments);
					var p=gs.pc,st=gs.zoneType(),expP=p.expPercent(),rName=p.race && p.race.name,hbx=this.hpBar.bar.x;
					var c=this.__rf52BarCache;
					if(c && c.pc===p && c.hud===gs.HUD &&
						sameVal(c.chp,p.currentHp) && sameVal(c.mhp,p.maxHp) && sameVal(c.pd,p.poisonDamage) &&
						sameVal(c.cmp,p.currentMp) && sameVal(c.mmp,p.maxMp) &&
						sameVal(c.cf,p.currentFood) && sameVal(c.mf,p.maxFood) &&
						sameVal(c.cl,p.coldLevel) && sameVal(c.mcl,MAX_COLD_LEVEL) &&
						sameVal(c.rg,p.rage) && sameVal(c.mrg,p.maxRage) && c.hrg===p.hasRage &&
						sameVal(c.lv,p.level) && sameVal(c.mlv,MAX_LEVEL) && sameVal(c.ep,expP) &&
						c.ic===st.isCold && c.rn===rName && sameVal(c.sf,SCALE_FACTOR) && sameVal(c.hbx,hbx) &&
						c.lrf===LARGE_RED_FONT && c.lbwf===LARGE_BOLD_WHITE_FONT &&
						c.hb===this.hpBar && c.mb===this.mpBar && c.fb===this.foodBar &&
						c.cb===this.coldBar && c.rb===this.rageBar && c.eb===this.expBar) {
						hudCounter('refreshBars',true); return;
					}
					var out=barsOrig.apply(this,arguments);
					if(!c) c=this.__rf52BarCache={};
					st=gs.zoneType();
					c.pc=p; c.hud=gs.HUD;
					c.chp=p.currentHp; c.mhp=p.maxHp; c.pd=p.poisonDamage;
					c.cmp=p.currentMp; c.mmp=p.maxMp; c.cf=p.currentFood; c.mf=p.maxFood;
					c.cl=p.coldLevel; c.mcl=MAX_COLD_LEVEL; c.rg=p.rage; c.mrg=p.maxRage; c.hrg=p.hasRage;
					c.lv=p.level; c.mlv=MAX_LEVEL; c.ep=p.expPercent();
					c.ic=st.isCold; c.rn=p.race && p.race.name; c.sf=SCALE_FACTOR; c.hbx=this.hpBar.bar.x;
					c.lrf=LARGE_RED_FONT; c.lbwf=LARGE_BOLD_WHITE_FONT;
					c.hb=this.hpBar; c.mb=this.mpBar; c.fb=this.foodBar;
					c.cb=this.coldBar; c.rb=this.rageBar; c.eb=this.expBar;
					hudCounter('refreshBars',false); return out;
				};
			}
			// Status strings are evaluated in original order on every call (duration and
			// translation may mutate in-place), but unchanged text/visibility is not rewritten.
			var statusOrig=HUD.prototype.refreshStatusEffects;
			HUD.prototype.refreshStatusEffects=function () {
				if(window.__rf3DisableHUDDirty) return statusOrig.call(this);
				var list=gs.pc.statusEffects.list, cold=gs.zoneType().isCold;
				var prev=this.__rf43Status;
				var stArr=this.statusEffectText, stLen=stArr.length;
				/* M88: Zero-allocation fast path when player has no active status effects (90%+ of frames). */
				if(list.length===0 && !(gs.pc.poisonDamage>0) && !gs.pc.isAsleep &&
				   prev && prev.length===5+stLen*2 &&
				   prev[0]===gs.pc && prev[1]===stArr && prev[2]===this.statusEffectGroup &&
				   prev[3]===this.statusEffectGroup.y && prev[4]===cold) {
					var ok0=true;
					for(var si0=0;si0<stLen;si0++) {
						if(prev[5+si0*2]!==stArr[si0].text || prev[6+si0*2]!==stArr[si0].visible){ok0=false;break;}
					}
					if(ok0){hudCounter('refreshStatusEffects',true);return;}
				}
				var strings=[];
				for(var i=0;i<list.length;i++) if(!list[i].dontShowOnHUD) strings.push(list[i].toShortDesc());
				if(gs.pc.poisonDamage>0) strings.push('Poisoned');
				if(gs.pc.isAsleep) strings.push('Sleeping');
				var key=[gs.pc,stArr,this.statusEffectGroup,this.statusEffectGroup.y,cold].concat(strings);
				// Validate actual visible text too: an external view mutation is not a data revision.
				for(var si=0;si<stLen;si++) key.push(stArr[si].text,stArr[si].visible);
				var same=sameTuple(prev,key);
				if(same){hudCounter('refreshStatusEffects',true);return;}
				for(var j=0;j<strings.length;j++){stArr[j].visible=true;stArr[j].setText(strings[j]);}
				for(j=strings.length;j<MAX_STATUS_EFFECTS;j++)stArr[j].visible=false;
				this.statusEffectGroup.y=cold?34:0;
				key=[gs.pc,stArr,this.statusEffectGroup,this.statusEffectGroup.y,cold].concat(strings);
				for(si=0;si<stLen;si++)key.push(stArr[si].text,stArr[si].visible);
				this.__rf43Status=key;hudCounter('refreshStatusEffects',false);
			};
			var zoneOrig=HUD.prototype.refreshZoneTitle;
			HUD.prototype.refreshZoneTitle=function () {
				if(window.__rf3DisableHUDDirty) return zoneOrig.call(this);
				var zn=gs.zoneName;
				var is16=(zn==='TheUpperDungeon' || zn==='VaultOfYendor' ||
					(TIER_II_ZONES && TIER_II_ZONES.indexOf(zn)>=0) ||
					(TIER_III_ZONES && TIER_III_ZONES.indexOf(zn)>=0));
				var str=translator.getText(zn)+': '+gs.niceZoneLevel(zn,gs.zoneLevel);
				str+='/'+(is16?16:gs.zoneType().numLevels);
				str+=' ['+gs.timeToString(gs.gameTime())+']';
				var t=this.zoneLevelText, prev=this.__rf43Zone;
				if(t.text===str && prev && prev[0]===str && prev[1]===t && prev[2]===t.style &&
				   sameVal(prev[3],t.fontSize) && sameVal(prev[4],t.width) && sameVal(prev[5],t.height) &&
				   sameVal(prev[6],t.anchor.x) && sameVal(prev[7],t.anchor.y)) {
					hudCounter('refreshZoneTitle',true);return;
				}
				t.setText(str);gs.centerText(t);
				this.__rf43Zone=[str,t,t.style,t.fontSize,t.width,t.height,t.anchor.x,t.anchor.y];
				hudCounter('refreshZoneTitle',false);
			};
			// M52: Keep getDescUnderPointer() and setText() completely live every frame,
			// caching only the pure gs.wrapText(str, 35) + slice/join work when str is unchanged.
			var chatOrig=HUD.prototype.refreshChatLog;
			if(typeof chatOrig==='function' && !chatOrig.__rf74PixelWrap) {
				HUD.prototype.refreshChatLog=function () {
					if(window.__rf3DisableHUDDirty) return chatOrig.call(this);
					var str=this.getDescUnderPointer();
					if(typeof str!=='string') return chatOrig.call(this);
					if(this.__rf52ChatHas && this.__rf52ChatStr===str) {
						this.chatLogTitle.setText(this.__rf52ChatTitle);
						this.chatLogText.setText(this.__rf52ChatBody);
						return;
					}
					var lines=gs.wrapText(str,35);
					var title=lines[0]||'';
					var body=lines.slice(1).join('\n')||'';
					this.__rf52ChatHas=true; this.__rf52ChatStr=str;
					this.__rf52ChatTitle=title; this.__rf52ChatBody=body;
					this.chatLogTitle.setText(title);
					this.chatLogText.setText(body);
				};
			}
			// Keep debug, gold, abilities (arbitrary type.canUse), selectors, stair buttons,
			// state text and getDescUnderPointer fully live, including stationary changes.
			installedWorkHud=true;
		}
		if(!installedWorkSlots && typeof UIItemSlot==='function') {
			var slotOrig=UIItemSlot.prototype.refresh;
			if(typeof slotOrig==='function') {
				UIItemSlot.prototype.refresh=function () {
					if(window.__rf3DisableHUDDirty || !gs.pc) return slotOrig.apply(this,arguments);
					var s=this.itemSlot,full=!!(s && s.hasItem()),item=full?s.item:null;
					var type=s && s.itemTypeSlot;
					var itType=item && item.type, itFrame=itType && itType.frame;
					var itAmt=item && item.amount, itMod=item && item.mod;
					var eqFrame=EQUIPMENT_SLOT_FRAMES[type];
					var noShield=full && type==='shield' && !gs.pc.inventory.canWieldShield();
					var ss=this.slotSprite, fr=ss.frames;
					var c=this.__rf52SlotCache;
					if(c && c.pc===gs.pc && c.hud===gs.HUD &&
						c.s===s && c.full===full && c.type===type && c.item===item &&
						c.itType===itType && sameVal(c.itFrame,itFrame) && sameVal(c.itAmt,itAmt) && sameVal(c.itMod,itMod) &&
						sameVal(c.ef,this.emptyFrame) && sameVal(c.eqf,eqFrame) && c.ns===noShield &&
						c.ss===ss && c.is===this.itemSprite && c.at===this.amountText &&
						c.swf===SMALL_WHITE_FONT && c.sgf===SMALL_GREEN_FONT &&
						sameVal(c.fo,fr.over) && sameVal(c.fu,fr.out) && sameVal(c.fd,fr.down) && sameVal(c.fp,fr.up)) {
						hudCounter('refresh',true); return;
					}
					var out=slotOrig.apply(this,arguments);
					if(!c) c=this.__rf52SlotCache={};
					s=this.itemSlot; full=!!(s && s.hasItem()); item=full?s.item:null;
					type=s && s.itemTypeSlot; itType=item && item.type;
					ss=this.slotSprite; fr=ss.frames;
					c.pc=gs.pc; c.hud=gs.HUD;
					c.s=s; c.full=full; c.type=type; c.item=item;
					c.itType=itType; c.itFrame=itType && itType.frame; c.itAmt=item && item.amount; c.itMod=item && item.mod;
					c.ef=this.emptyFrame; c.eqf=EQUIPMENT_SLOT_FRAMES[type];
					c.ns=full && type==='shield' && !gs.pc.inventory.canWieldShield();
					c.ss=ss; c.is=this.itemSprite; c.at=this.amountText;
					c.swf=SMALL_WHITE_FONT; c.sgf=SMALL_GREEN_FONT;
					c.fo=fr.over; c.fu=fr.out; c.fd=fr.down; c.fp=fr.up;
					hudCounter('refresh',false); return out;
				};
			}
			installedWorkSlots=true;
		}
		if(!installedWorkCharMenu && typeof UICharacterMenu==='function' && UICharacterMenu.prototype) {
			var cmOrigStats=UICharacterMenu.prototype.refreshStats;
			var cmOrigRefresh=UICharacterMenu.prototype.refresh;
			var cmOrigOpen=UICharacterMenu.prototype.open;
			if(typeof cmOrigRefresh==='function') {
				UICharacterMenu.prototype.refresh=function () {
					this.__rf88RefreshRev=(this.__rf88RefreshRev|0)+1;
					if(typeof gs!=='undefined' && gs && gs.HUD) gs.HUD.__rf56DescCache=null;
					return cmOrigRefresh.apply(this,arguments);
				};
			}
			if(typeof cmOrigOpen==='function') {
				UICharacterMenu.prototype.open=function () {
					this.__rf88RefreshRev=(this.__rf88RefreshRev|0)+1;
					if(typeof gs!=='undefined' && gs && gs.HUD) gs.HUD.__rf56DescCache=null;
					return cmOrigOpen.apply(this,arguments);
				};
			}
			if(typeof cmOrigStats==='function') {
				UICharacterMenu.prototype.refreshStats=function () {
					if(window.__rf3DisableHUDDirty || typeof gs==='undefined' || !gs || !gs.pc)
						return cmOrigStats.apply(this,arguments);
					var pc=gs.pc;
					var hoverIdx=(this.isPointerOverStats && this.isPointerOverStats())
						? (this.getStatLineUnderPointer ? this.getStatLineUnderPointer() : -1) : -1;
					var rev=this.__rf88RefreshRev|0;
					var c=this.__rf88StatCache;
					if(c && this.statList && this.statList.length>0 &&
					   c.pc===pc && c.rev===rev && c.hover===hoverIdx && c.turn===gs.turn &&
					   c.hp===pc.currentHp && c.mhp===pc.maxHp && c.mp===pc.currentMp && c.mmp===pc.maxMp &&
					   c.fd===pc.currentFood && c.mfd===pc.maxFood &&
					   c.str===pc.strength && c.dex===pc.dexterity && c.int===pc.intelligence &&
					   c.lv===pc.level && c.exp===pc.exp && c.tp===pc.talentPoints && c.sp===pc.skillPoints &&
					   c.prot===pc.protection && c.refl===pc.reflection && c.eva===pc.evasion &&
					   c.rel===pc.religion && c.cur===this.itemOnCursor && c.ab===this.abilityIndexOnCursor &&
					   c.nt===this.statsNameText && c.vt===this.statsText) {
						hudCounter('refreshStats',true);
						return;
					}
					var out=cmOrigStats.apply(this,arguments);
					if(!c) c=this.__rf88StatCache={};
					c.pc=pc; c.rev=rev; c.hover=hoverIdx; c.turn=gs.turn;
					c.hp=pc.currentHp; c.mhp=pc.maxHp; c.mp=pc.currentMp; c.mmp=pc.maxMp;
					c.fd=pc.currentFood; c.mfd=pc.maxFood;
					c.str=pc.strength; c.dex=pc.dexterity; c.int=pc.intelligence;
					c.lv=pc.level; c.exp=pc.exp; c.tp=pc.talentPoints; c.sp=pc.skillPoints;
					c.prot=pc.protection; c.refl=pc.reflection; c.eva=pc.evasion;
					c.rel=pc.religion; c.cur=this.itemOnCursor; c.ab=this.abilityIndexOnCursor;
					c.nt=this.statsNameText; c.vt=this.statsText;
					hudCounter('refreshStats',false);
					return out;
				};
			}
			installedWorkCharMenu=true;
		}
	}
	P.__installFirstBatchPolicies=installFirstBatchPolicies; // source-level regression harness only

	// =========================================================================
	// M76: Unified PS Vita controller/stick menu navigation, HUD focus mode,
	//      gameplay left-stick 4-way movement, and zero-texture gold focus rect.
	// =========================================================================
	var RF76_B_CROSS = 1, RF76_B_CIRCLE = 2, RF76_B_SQUARE = 4, RF76_B_TRIANGLE = 8;
	var RF76_B_UP = 16, RF76_B_DOWN = 32, RF76_B_LEFT = 64, RF76_B_RIGHT = 128;
	var RF76_B_L = 256, RF76_B_R = 512, RF76_B_START = 1024, RF76_B_SELECT = 2048;
	var RF76_B_DIR = 240; // UP|DOWN|LEFT|RIGHT
	var RF76_REPEAT_DELAY_MS = 300;
	var RF76_REPEAT_INTERVAL_MS = 110;
	var RF76_MENU_STATES = {
		MAIN_MENU_STATE: 1,
		CLASS_SELECT_MENU_STATE: 1,
		RACE_SELECT_MENU_STATE: 1,
		RECORD_MENU_STATE: 1,
		OPTIONS_MENU_STATE: 1,
		GAME_MENU_STATE: 1,
		HELP_MENU_STATE: 1,
		DIALOG_MENU_STATE: 1,
		ACQUIREMENT_MENU_STATE: 1,
		SHOP_MENU_STATE: 1,
		ENCHANTMENT_MENU_STATE: 1,
		TRANSFERANCE_MENU_STATE: 1,
		USE_MENU_STATE: 1,
		CHARACTER_MENU_STATE: 1
	};

	function rf76CreateNavState() {
		return {
			visible: false,
			padPreferred: false,
			hudMode: false,
			stateKey: null,
			prevGameState: null,
			dialogRef: null,
			focusIdx: 0,
			focusId: null,
			focusObj: null,
			focusRect: null,
			ptrX: -1,
			ptrY: -1,
			suppressedMask: 0,
			prevPadHeld: 0,
			prevLsHeld: 0,
			prevRsHeld: 0,
			prevDirHeld: 0,
			lastHostGp: -1,
			repeatDir: 0,
			repeatAt: 0,
			wake: false,
			remembered: {},
			lastList: null,
			stats: {
				moves: 0,
				confirms: 0,
				cancels: 0,
				hudEnters: 0,
				hudExits: 0,
				sliderSteps: 0,
				scrolls: 0,
				pageJumps: 0,
				suppressedFrames: 0
			}
		};
	}

	function rf76ObjScreenRect(o) {
		if (!o || !o.parent) return null;
		var ox = 0, oy = 0, cur = o;
		while (cur) {
			if (cur.visible === false || cur.exists === false) return null;
			ox += (cur.x || 0);
			oy += (cur.y || 0);
			cur = cur.parent;
		}
		var sx = o.scale ? o.scale.x : 1, sy = o.scale ? o.scale.y : 1;
		if (!sx || !sy) return null;
		var fw = o._fw || 0, fh = o._fh || 0;
		var lx0, ly0, lw, lh;
		if (o.hitArea && typeof o.hitArea.x === 'number' && o.hitArea.width > 0 && o.hitArea.height > 0) {
			lx0 = o.hitArea.x; ly0 = o.hitArea.y; lw = o.hitArea.width; lh = o.hitArea.height;
		} else {
			if (fw <= 0 || fh <= 0) return null;
			lx0 = -fw * (o.anchor ? o.anchor.x : 0);
			ly0 = -fh * (o.anchor ? o.anchor.y : 0);
			lw = fw; lh = fh;
		}
		var x = ox + lx0 * sx, y = oy + ly0 * sy, w = lw * sx, h = lh * sy;
		if (w < 0) { x += w; w = -w; }
		if (h < 0) { y += h; h = -h; }
		if (w <= 0 || h <= 0) return null;
		return { x: x, y: y, w: w, h: h, cx: x + w * 0.5, cy: y + h * 0.5 };
	}

	function rf76UnionRect(a, b) {
		if (!a) return b;
		if (!b) return a;
		var x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y);
		var x1 = Math.max(a.x + a.w, b.x + b.w), y1 = Math.max(a.y + a.h, b.y + b.h);
		return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) * 0.5, cy: (y0 + y1) * 0.5 };
	}

	function rf76AddTarget(list, id, obj, extra) {
		var r = rf76ObjScreenRect(obj);
		if (!r) return null;
		var item = {
			id: id,
			obj: obj,
			x: r.x, y: r.y, w: r.w, h: r.h,
			cx: r.cx, cy: r.cy,
			section: extra && extra.section ? extra.section : null,
			kind: extra && extra.kind ? extra.kind : 'button',
			adjust: extra && extra.adjust ? extra.adjust : null,
			activate: extra && extra.activate ? extra.activate : null,
			onFocus: extra && extra.onFocus ? extra.onFocus : null,
			scrollUp: extra && extra.scrollUp ? extra.scrollUp : null,
			scrollDown: extra && extra.scrollDown ? extra.scrollDown : null
		};
		list.push(item);
		return item;
	}

	function rf76CollectTargets(stateKey) {
		var list = [], mode = '2d', lrSections = null;
		if (typeof gs === 'undefined' || !gs) return { list: list, mode: mode, lrSections: lrSections };

		if (stateKey === 'MAIN_MENU_STATE' && gs.mainMenu) {
			var mm = gs.mainMenu;
			mode = '1d-v';
			if (mm.newGameButton) rf76AddTarget(list, 'mm:new', mm.newGameButton.button);
			if (mm.continueGameButton) rf76AddTarget(list, 'mm:continue', mm.continueGameButton.button);
			if (mm.recordsButton) rf76AddTarget(list, 'mm:records', mm.recordsButton.button);
			if (mm.optionsButton) rf76AddTarget(list, 'mm:options', mm.optionsButton.button);
			if (mm.exitButton) rf76AddTarget(list, 'mm:exit', mm.exitButton.button);
		} else if (stateKey === 'CLASS_SELECT_MENU_STATE' && gs.classSelectMenu) {
			var cs = gs.classSelectMenu;
			mode = '1d-v';
			if (cs.classPanelList) {
				for (var ci = 0; ci < cs.classPanelList.length; ci++) {
					var cp = cs.classPanelList[ci];
					if (cp && cp.button) rf76AddTarget(list, 'cls:' + (cp.button.className || ci), cp.button);
				}
			}
			if (cs.challengeButton) rf76AddTarget(list, 'cls:challenge', cs.challengeButton);
			if (cs.backButton) rf76AddTarget(list, 'cls:back', cs.backButton.button);
		} else if (stateKey === 'RACE_SELECT_MENU_STATE' && gs.raceSelectMenu) {
			var rs = gs.raceSelectMenu;
			mode = '1d-v';
			if (rs.raceButtons) {
				for (var ri = 0; ri < rs.raceButtons.length; ri++) {
					var rb = rs.raceButtons[ri];
					if (rb && rb.button) rf76AddTarget(list, 'race:' + (rb.button.playerRace ? rb.button.playerRace.name : ri), rb.button);
				}
			}
			if (rs.backButton) rf76AddTarget(list, 'race:back', rs.backButton.button);
		} else if (stateKey === 'RECORD_MENU_STATE' && gs.recordMenu) {
			var rm = gs.recordMenu;
			mode = '2d';
			lrSections = 'tabs';
			var names = ['All'];
			if (typeof CLASS_LIST !== 'undefined' && Array.isArray(CLASS_LIST)) {
				for (var ni = 0; ni < CLASS_LIST.length; ni++) names.push(CLASS_LIST[ni]);
				names.push('Challenge');
			} else if (rm.classButtons) {
				names = Object.keys(rm.classButtons);
			}
			if (rm.classButtons) {
				for (var ti = 0; ti < names.length; ti++) {
					(function (cname) {
						var btn = rm.classButtons[cname];
						if (!btn) return;
						rf76AddTarget(list, 'rec:' + cname, btn, {
							section: 'tabs',
							onFocus: function () {
								if (rm.selectedClass !== cname && typeof rm.classClicked === 'function') {
									rm.classClicked(btn);
								}
							}
						});
					})(names[ti]);
				}
			}
			if (rm.closeButton) rf76AddTarget(list, 'rec:close', rm.closeButton.button, { section: 'close' });
		} else if (stateKey === 'OPTIONS_MENU_STATE' && gs.optionsMenu) {
			var om = gs.optionsMenu;
			mode = '2d';
			if (om.soundVolumeSlider && om.soundVolumeSlider.frame) {
				rf76AddTarget(list, 'opt:sound', om.soundVolumeSlider.frame, {
					section: 'sound',
					kind: 'slider',
					adjust: function (dir) {
						var prev = gs.soundVolume;
						var next = Math.round(Math.max(0, Math.min(1, prev + dir * 0.1)) * 10) / 10;
						if (next !== prev) {
							gs.soundVolume = next;
							if (gs.sounds && gs.sounds.melee && typeof gs.playSound === 'function') gs.playSound(gs.sounds.melee);
							if (typeof om.refresh === 'function') om.refresh();
							return true;
						}
						return false;
					},
					activate: function () {
						if (gs.sounds && gs.sounds.melee && typeof gs.playSound === 'function') gs.playSound(gs.sounds.melee);
					}
				});
			}
			if (om.musicVolumeSlider && om.musicVolumeSlider.frame) {
				rf76AddTarget(list, 'opt:music', om.musicVolumeSlider.frame, {
					section: 'music',
					kind: 'slider',
					adjust: function (dir) {
						var prev = gs.musicVolume;
						var next = Math.round(Math.max(0, Math.min(1, prev + dir * 0.1)) * 10) / 10;
						if (next !== prev) {
							gs.musicVolume = next;
							if (typeof gs.setMusicVolume === 'function') gs.setMusicVolume(gs.musicVolume);
							if (typeof om.refresh === 'function') om.refresh();
							return true;
						}
						return false;
					},
					activate: function () {}
				});
			}
			if (om.__rf71ZoomButtons && om.__rf71ZoomButtons.length) {
				for (var zi = 0; zi < om.__rf71ZoomButtons.length; zi++) {
					var zb = om.__rf71ZoomButtons[zi];
					if (zb && zb.button) rf76AddTarget(list, 'opt:zoom:' + zi, zb.button, { section: 'zoom' });
				}
			}
			if (om.__rf77SmoothButtons && om.__rf77SmoothButtons.length) {
				for (var smi = 0; smi < om.__rf77SmoothButtons.length; smi++) {
					var smb = om.__rf77SmoothButtons[smi];
					if (smb && smb.button) rf76AddTarget(list, 'opt:smooth:' + smi, smb.button, { section: 'smooth' });
				}
			}
			if (om.fullScreenButton) rf76AddTarget(list, 'opt:fullscreen', om.fullScreenButton.button, { section: 'fullscreen' });
			if (om.closeButton) rf76AddTarget(list, 'opt:close', om.closeButton.button, { section: 'close' });
		} else if (stateKey === 'GAME_MENU_STATE' && gs.gameMenu) {
			var gm = gs.gameMenu;
			mode = '1d-v';
			if (gm.restButton) rf76AddTarget(list, 'gm:rest', gm.restButton.button);
			if (gm.helpButton) rf76AddTarget(list, 'gm:help', gm.helpButton.button);
			if (gm.optionsButton) rf76AddTarget(list, 'gm:options', gm.optionsButton.button);
			if (gm.exitButton) rf76AddTarget(list, 'gm:exit', gm.exitButton.button);
			if (gm.desktopButton) rf76AddTarget(list, 'gm:desktop', gm.desktopButton.button);
			if (gm.closeButton) rf76AddTarget(list, 'gm:close', gm.closeButton.button);
		} else if (stateKey === 'HELP_MENU_STATE' && gs.helpMenu) {
			var hm = gs.helpMenu;
			mode = '1d-v';
			if (hm.closeButton) rf76AddTarget(list, 'hlp:close', hm.closeButton.button);
		} else if (stateKey === 'DIALOG_MENU_STATE' && gs.dialogMenu) {
			var dm = gs.dialogMenu;
			mode = '2d';
			if (dm.buttons) {
				for (var di = 0; di < dm.buttons.length; di++) {
					var db = dm.buttons[di];
					if (!db || !db.boxTop) continue;
					var rt = rf76ObjScreenRect(db.boxTop);
					if (!rt) continue;
					var rm2 = db.boxMid ? rf76ObjScreenRect(db.boxMid) : null;
					var rb2 = db.boxBottom ? rf76ObjScreenRect(db.boxBottom) : null;
					var full = rf76UnionRect(rf76UnionRect(rt, rm2), rb2);
					list.push({
						id: 'dlg:' + di,
						obj: db.boxTop,
						x: full.x, y: full.y, w: full.w, h: full.h,
						cx: rt.cx, cy: rt.cy,
						section: 'dlg',
						kind: 'button',
						adjust: null, activate: null, onFocus: null, scrollUp: null, scrollDown: null
					});
				}
			}
		} else if (stateKey === 'ACQUIREMENT_MENU_STATE' && gs.acquirementMenu) {
			var am = gs.acquirementMenu;
			mode = '2d';
			if (am.buttons) {
				for (var ai = 0; ai < am.buttons.length; ai++) {
					var ab = am.buttons[ai];
					if (ab && ab.button) rf76AddTarget(list, 'acq:' + ai, ab.button, { section: 'grid' });
				}
			}
			if (am.closeButton) rf76AddTarget(list, 'acq:close', am.closeButton.button, { section: 'close' });
		} else if (stateKey === 'SHOP_MENU_STATE' && gs.shopMenu) {
			var sm = gs.shopMenu;
			mode = '2d';
			lrSections = ['shop', 'player', 'close'];
			if (sm.shopItemSlots && sm.shopItemSlots.uiItemSlots) {
				for (var si = 0; si < sm.shopItemSlots.uiItemSlots.length; si++) {
					var ss = sm.shopItemSlots.uiItemSlots[si];
					if (ss && ss.slotSprite && ss.itemSlot && !ss.itemSlot.isEmpty()) {
						rf76AddTarget(list, 'shop:s:' + si, ss.slotSprite, { section: 'shop' });
					}
				}
			}
			if (sm.playerItemSlots && sm.playerItemSlots.uiItemSlots) {
				for (var pi = 0; pi < sm.playerItemSlots.uiItemSlots.length; pi++) {
					var ps = sm.playerItemSlots.uiItemSlots[pi];
					if (ps && ps.slotSprite && ps.itemSlot && !ps.itemSlot.isEmpty()) {
						rf76AddTarget(list, 'shop:p:' + pi, ps.slotSprite, { section: 'player' });
					}
				}
			}
			if (sm.closeButton) rf76AddTarget(list, 'shop:close', sm.closeButton.button, { section: 'close' });
		} else if (stateKey === 'ENCHANTMENT_MENU_STATE' && gs.enchantmentMenu) {
			var em = gs.enchantmentMenu;
			mode = '2d';
			if (em.uiItemSlotList && em.uiItemSlotList.uiItemSlots) {
				for (var ei = 0; ei < em.uiItemSlotList.uiItemSlots.length; ei++) {
					var es = em.uiItemSlotList.uiItemSlots[ei];
					if (es && es.slotSprite && es.itemSlot && !es.itemSlot.isEmpty()) {
						rf76AddTarget(list, 'ench:' + ei, es.slotSprite, { section: 'grid' });
					}
				}
			}
			if (em.closeButton) rf76AddTarget(list, 'ench:close', em.closeButton.button, { section: 'close' });
		} else if (stateKey === 'TRANSFERANCE_MENU_STATE' && gs.transferanceMenu) {
			var tm = gs.transferanceMenu;
			mode = '2d';
			var hasMouseItem = !!(tm.mouseUISlot && tm.mouseUISlot.itemSlot);
			if (tm.uiSlot1 && tm.uiSlot1.slotSprite) rf76AddTarget(list, 'tr:s1', tm.uiSlot1.slotSprite, { section: 'top' });
			if (tm.uiSlot2 && tm.uiSlot2.slotSprite) rf76AddTarget(list, 'tr:s2', tm.uiSlot2.slotSprite, { section: 'top' });
			if (tm.transferButton) rf76AddTarget(list, 'tr:go', tm.transferButton.button, { section: 'go' });
			if (tm.uiItemSlotList && tm.uiItemSlotList.uiItemSlots) {
				for (var tri = 0; tri < tm.uiItemSlotList.uiItemSlots.length; tri++) {
					var ts = tm.uiItemSlotList.uiItemSlots[tri];
					if (!ts || !ts.slotSprite) continue;
					if (hasMouseItem || (ts.itemSlot && !ts.itemSlot.isEmpty())) {
						rf76AddTarget(list, 'tr:i:' + tri, ts.slotSprite, { section: 'grid' });
					}
				}
			}
			if (tm.closeButton) rf76AddTarget(list, 'tr:close', tm.closeButton.button, { section: 'close' });
		} else if (stateKey === 'USE_MENU_STATE' && gs.useMenu) {
			var um = gs.useMenu;
			mode = '2d';
			if (um.uiItemSlotList && um.uiItemSlotList.uiItemSlots) {
				for (var ui = 0; ui < um.uiItemSlotList.uiItemSlots.length; ui++) {
					var us = um.uiItemSlotList.uiItemSlots[ui];
					if (us && us.slotSprite && us.itemSlot && !us.itemSlot.isEmpty()) {
						rf76AddTarget(list, 'use:' + ui, us.slotSprite, { section: 'grid' });
					}
				}
			}
			if (um.closeButton) rf76AddTarget(list, 'use:close', um.closeButton.button, { section: 'close' });
		} else if (stateKey === 'CHARACTER_MENU_STATE' && gs.characterMenu) {
			var cm = gs.characterMenu;
			mode = '2d';
			lrSections = ['learned', 'available', 'skills', 'equip', 'inv', 'abilities', 'stats'];
			// Learned talents (auto-scroll at ends)
			if (cm.talentButtonList && cm.talentButtonList.buttons) {
				var lvis = [];
				for (var li = 0; li < cm.talentButtonList.buttons.length; li++) {
					var lb = cm.talentButtonList.buttons[li];
					if (lb && lb.button && rf76ObjScreenRect(lb.button)) lvis.push(li);
				}
				for (var lk = 0; lk < lvis.length; lk++) {
					var lidx = lvis[lk];
					var litem = rf76AddTarget(list, 'cm:lt:' + lidx, cm.talentButtonList.buttons[lidx].button, { section: 'learned' });
					if (litem && lk === 0 && cm.talentButtonList.upArrow && cm.talentButtonList.upArrow.visible) {
						litem.scrollUp = (function (tbl) { return function () { if (tbl.upArrow && tbl.upArrow.visible) { tbl.upClicked(); return true; } return false; }; })(cm.talentButtonList);
					}
					if (litem && lk === lvis.length - 1 && cm.talentButtonList.downArrow && cm.talentButtonList.downArrow.visible) {
						litem.scrollDown = (function (tbl) { return function () { if (tbl.downArrow && tbl.downArrow.visible) { tbl.downClicked(); return true; } return false; }; })(cm.talentButtonList);
					}
				}
			}
			// Available talents (auto-scroll at ends)
			if (cm.availableTalentButtonList && cm.availableTalentButtonList.buttons) {
				var avis = [];
				for (var avi = 0; avi < cm.availableTalentButtonList.buttons.length; avi++) {
					var avb = cm.availableTalentButtonList.buttons[avi];
					if (avb && avb.button && rf76ObjScreenRect(avb.button)) avis.push(avi);
				}
				for (var avk = 0; avk < avis.length; avk++) {
					var aidx = avis[avk];
					var aitem = rf76AddTarget(list, 'cm:at:' + aidx, cm.availableTalentButtonList.buttons[aidx].button, { section: 'available' });
					if (aitem && avk === 0 && cm.availableTalentButtonList.upArrow && cm.availableTalentButtonList.upArrow.visible) {
						aitem.scrollUp = (function (tbl) { return function () { if (tbl.upArrow && tbl.upArrow.visible) { tbl.upClicked(); return true; } return false; }; })(cm.availableTalentButtonList);
					}
					if (aitem && avk === avis.length - 1 && cm.availableTalentButtonList.downArrow && cm.availableTalentButtonList.downArrow.visible) {
						aitem.scrollDown = (function (tbl) { return function () { if (tbl.downArrow && tbl.downArrow.visible) { tbl.downClicked(); return true; } return false; }; })(cm.availableTalentButtonList);
					}
				}
			}
			// Skills
			if (cm.skillButtonList && cm.skillButtonList.buttons) {
				for (var ski = 0; ski < cm.skillButtonList.buttons.length; ski++) {
					var skb = cm.skillButtonList.buttons[ski];
					if (skb && skb.button) rf76AddTarget(list, 'cm:sk:' + ski, skb.button, { section: 'skills' });
				}
			}
			// Equipment slots (all visible so held items can be equipped into empty slots)
			if (cm.equipmentSlots && cm.equipmentSlots.uiItemSlots) {
				for (var eqi = 0; eqi < cm.equipmentSlots.uiItemSlots.length; eqi++) {
					var eqs = cm.equipmentSlots.uiItemSlots[eqi];
					if (eqs && eqs.slotSprite) rf76AddTarget(list, 'cm:eq:' + eqi, eqs.slotSprite, { section: 'equip' });
				}
			}
			// Inventory slots (all visible so held items can be rearranged)
			if (cm.inventorySlots && cm.inventorySlots.uiItemSlots) {
				for (var ini = 0; ini < cm.inventorySlots.uiItemSlots.length; ini++) {
					var ins = cm.inventorySlots.uiItemSlots[ini];
					if (ins && ins.slotSprite) rf76AddTarget(list, 'cm:inv:' + ini, ins.slotSprite, { section: 'inv' });
				}
			}
			if (cm.dropButton) rf76AddTarget(list, 'cm:drop', cm.dropButton, { section: 'inv' });
			// HUD Ability bar (rearrangeable while Character Menu is open)
			if (gs.HUD && gs.HUD.abilityBar && gs.HUD.abilityBar.abilitySlots) {
				for (var abi = 0; abi < gs.HUD.abilityBar.abilitySlots.length; abi++) {
					var abs = gs.HUD.abilityBar.abilitySlots[abi];
					if (abs) rf76AddTarget(list, 'cm:ab:' + abi, abs, { section: 'abilities' });
				}
			}
			if (cm.closeButton) rf76AddTarget(list, 'cm:close', cm.closeButton, { section: 'close' });
			// Left stat lines with tags (inspectable tooltips)
			if (cm.statsNameText && cm.statList && cm.statList.length && cm.group && cm.group.visible !== false) {
				var stPitch = (cm.__rf68Styled && cm.__rf68Pitch) ? cm.__rf68Pitch : ((cm.statsNameText.fontSize || 16) + 2);
				var stX = (cm.statsNameText.x || 0) + (cm.group.x || 0);
				var stY = (cm.statsNameText.y || 0) + (cm.group.y || 0);
				var stW = cm.__rf68Styled ? 240 : Math.max(80, 196 - stX);
				for (var sti = 0; sti < cm.statList.length; sti++) {
					if (!cm.statList[sti] || !cm.statList[sti].tag) continue;
					var ry = stY + sti * stPitch;
					list.push({
						id: 'cm:stat:' + cm.statList[sti].tag,
						obj: null,
						x: stX, y: ry, w: stW, h: stPitch,
						cx: stX + Math.min(80, stW * 0.5),
						cy: ry + stPitch * 0.5,
						section: 'stats',
						kind: 'inspect',
						adjust: null,
						activate: function () {},
						onFocus: null, scrollUp: null, scrollDown: null
					});
				}
			}
		} else if (stateKey === 'HUD_FOCUS' && gs.HUD) {
			var hud = gs.HUD;
			mode = '2d';
			lrSections = ['abilities', 'weapons', 'consumables', 'shortcuts'];
			if (hud.abilityBar && hud.abilityBar.abilitySlots) {
				for (var hai = 0; hai < hud.abilityBar.abilitySlots.length; hai++) {
					var hab = hud.abilityBar.abilitySlots[hai];
					if (hab && hab.slot !== -1 && hud.abilityBar.abilityList && hud.abilityBar.abilityList[hab.slot]) {
						rf76AddTarget(list, 'hud:ab:' + hai, hab, { section: 'abilities' });
					}
				}
			}
			if (hud.weaponList && hud.weaponList.uiItemSlots) {
				for (var hwi = 0; hwi < hud.weaponList.uiItemSlots.length; hwi++) {
					var hws = hud.weaponList.uiItemSlots[hwi];
					if (hws && hws.slotSprite && hws.itemSlot && !hws.itemSlot.isEmpty()) {
						rf76AddTarget(list, 'hud:wp:' + hwi, hws.slotSprite, { section: 'weapons' });
					}
				}
			}
			if (hud.quickWeaponSlot && hud.quickWeaponSlot.slotSprite && hud.quickWeaponSlot.itemSlot && !hud.quickWeaponSlot.itemSlot.isEmpty()) {
				rf76AddTarget(list, 'hud:qwp', hud.quickWeaponSlot.slotSprite, { section: 'weapons' });
			}
			if (hud.consumableList && hud.consumableList.uiItemSlots) {
				for (var hci = 0; hci < hud.consumableList.uiItemSlots.length; hci++) {
					var hcs = hud.consumableList.uiItemSlots[hci];
					if (hcs && hcs.slotSprite && hcs.itemSlot && !hcs.itemSlot.isEmpty()) {
						rf76AddTarget(list, 'hud:con:' + hci, hcs.slotSprite, { section: 'consumables' });
					}
				}
			}
			if (hud.menuButton) rf76AddTarget(list, 'hud:btn:M', hud.menuButton, { section: 'shortcuts' });
			if (hud.characterMenuButton) rf76AddTarget(list, 'hud:btn:C', hud.characterMenuButton, { section: 'shortcuts' });
			if (hud.exploreButton) rf76AddTarget(list, 'hud:btn:E', hud.exploreButton, { section: 'shortcuts' });
			if (hud.downStairsButton) rf76AddTarget(list, 'hud:btn:down', hud.downStairsButton, { section: 'shortcuts' });
			if (hud.upStairsButton) rf76AddTarget(list, 'hud:btn:up', hud.upStairsButton, { section: 'shortcuts' });
		}

		return { list: list, mode: mode, lrSections: lrSections };
	}

	function rf76FindSpatial(list, curIdx, dirBit) {
		var n = list.length;
		if (n <= 1) return curIdx;
		var c = list[curIdx];
		var dx = (dirBit === RF76_B_RIGHT ? 1 : (dirBit === RF76_B_LEFT ? -1 : 0));
		var dy = (dirBit === RF76_B_DOWN ? 1 : (dirBit === RF76_B_UP ? -1 : 0));
		if (!dx && !dy) return curIdx;
		var overlapIdx = -1, overlapScore = 1e18;
		var bestIdx = -1, bestScore = 1e18;
		var wideIdx = -1, wideScore = 1e18;
		for (var i = 0; i < n; i++) {
			if (i === curIdx) continue;
			var t = list[i];
			var vx = t.cx - c.cx, vy = t.cy - c.cy;
			var along = vx * dx + vy * dy;
			if (along <= 2) continue;
			var perp = Math.abs(vx * dy + vy * dx);
			var edgeGap = dy
				? Math.max(0, Math.max(c.x, t.x) - Math.min(c.x + c.w, t.x + t.w))
				: Math.max(0, Math.max(c.y, t.y) - Math.min(c.y + c.h, t.y + t.h));
			if (edgeGap === 0) {
				var s0 = along + perp * 0.25;
				if (s0 < overlapScore) { overlapScore = s0; overlapIdx = i; }
				continue;
			}
			var laneTol = Math.max(c.w, c.h, t.w, t.h) * 0.75 + 24;
			if (perp <= laneTol) {
				var s1 = along + edgeGap * 2.5 + perp * 1.5;
				if (s1 < bestScore) { bestScore = s1; bestIdx = i; }
			}
			var s2 = along + edgeGap * 3.5 + perp * 2.0;
			if (s2 < wideScore) { wideScore = s2; wideIdx = i; }
		}
		if (overlapIdx >= 0) return overlapIdx;
		if (bestIdx >= 0) return bestIdx;
		if (wideIdx >= 0) return wideIdx;
		// Horizontal 2-button wrap (e.g. Confirm / Cancel on dialog)
		if ((dirBit === RF76_B_LEFT || dirBit === RF76_B_RIGHT) && n === 2 && Math.abs(list[0].cy - list[1].cy) < 20) {
			return 1 - curIdx;
		}
		return curIdx;
	}

	function rf76FindIndexById(list, id) {
		if (!id) return -1;
		for (var i = 0; i < list.length; i++) if (list[i].id === id) return i;
		return -1;
	}

	function rf76SyncFocus(game, nav, list, idx) {
		if (!list || !list.length) {
			nav.focusIdx = 0; nav.focusId = null; nav.focusObj = null; nav.focusRect = null;
			return null;
		}
		if (idx < 0 || idx >= list.length) idx = 0;
		var prevId = nav.focusId;
		var t = list[idx];
		nav.focusIdx = idx;
		nav.focusId = t.id;
		nav.focusObj = t.obj;
		nav.focusRect = { x: t.x, y: t.y, w: t.w, h: t.h };
		nav.ptrX = Math.round(t.cx);
		nav.ptrY = Math.round(t.cy);
		if (nav.stateKey) nav.remembered[nav.stateKey] = t.id;
		if (nav.visible) {
			game._pointer.x = nav.ptrX;
			game._pointer.y = nav.ptrY;
			if (game.input && game.input.activePointer) {
				game.input.activePointer.x = nav.ptrX;
				game.input.activePointer.y = nav.ptrY;
			}
		}
		if (t.onFocus && prevId !== t.id) t.onFocus();
		return t;
	}

	function rf76ActivateTarget(game, nav, t) {
		if (!t) return;
		nav.stats.confirms++;
		if (t.activate) {
			t.activate();
			return;
		}
		var obj = t.obj;
		if (!obj || !obj.input || !obj.input.enabled) return;
		var p = game.input.activePointer;
		p.x = Math.round(t.cx);
		p.y = Math.round(t.cy);
		game._pointer.x = p.x;
		game._pointer.y = p.y;
		if (game.input && typeof game.input._updateOver === 'function') game.input._updateOver(p);
		if (obj.events && obj.events.onInputDown) obj.events.onInputDown.dispatch(obj, p);
		if (obj.events && obj.events.onInputUp) obj.events.onInputUp.dispatch(obj, p, true);
		if (game.input && typeof game.input._updateOver === 'function') game.input._updateOver(p);
	}

	function rf76CancelAction(game, nav, stateKey) {
		nav.stats.cancels++;
		if (stateKey === 'HUD_FOCUS') {
			nav.hudMode = false;
			nav.visible = false;
			nav.focusRect = null;
			nav.stats.hudExits++;
			return;
		}
		if (typeof gs === 'undefined' || !gs) return;
		if (stateKey === 'MAIN_MENU_STATE') return; // Never exit app on Circle
		if (stateKey === 'DIALOG_MENU_STATE' && gs.dialogMenu && gs.dialogMenu.currentDialog) {
			var dm = gs.dialogMenu, resps = dm.currentDialog.responses || [];
			// Find a safe non-destructive exit response (e.g. 取消 / 否 / 好的 / tutorial 确定).
			// Never auto-dismiss Death/Victory menus whose responses all carry side-effect funcs.
			var safeBtn = null;
			for (var i = 0; i < dm.buttons.length; i++) {
				var b = dm.buttons[i];
				if (!b || !b.boxTop || !rf76ObjScreenRect(b.boxTop)) continue;
				var bi = (typeof b.index === 'number') ? b.index : b.boxTop.index;
				var r = resps[bi];
				if (r && r.nextLine === 'exit' && !r.func) safeBtn = b;
			}
			if (safeBtn) {
				rf76ActivateTarget(game, nav, { obj: safeBtn.boxTop, cx: rf76ObjScreenRect(safeBtn.boxTop).cx, cy: rf76ObjScreenRect(safeBtn.boxTop).cy });
			}
			return;
		}
		if (stateKey === 'CHARACTER_MENU_STATE' && gs.characterMenu) {
			var cm = gs.characterMenu;
			if (cm.itemOnCursor) {
				if (gs.pc && gs.pc.inventory) gs.pc.inventory.addItem(cm.itemOnCursor);
				cm.itemOnCursor = null;
				if (cm.__rf84Drag) { cm.__rf84Drag.justPicked = false; cm.__rf84Drag.from = null; cm.__rf84Drag.fromUi = null; }
				if (typeof cm.refresh === 'function') cm.refresh();
				if (gs.HUD && typeof gs.HUD.refresh === 'function') gs.HUD.refresh();
				return;
			}
			if (cm.abilityIndexOnCursor !== undefined && cm.abilityIndexOnCursor !== -1) {
				if (gs.HUD && gs.HUD.abilityBar) gs.HUD.abilityBar.addAbility(cm.abilityIndexOnCursor);
				cm.abilityIndexOnCursor = -1;
				if (typeof cm.refresh === 'function') cm.refresh();
				return;
			}
		}
		if (stateKey === 'TRANSFERANCE_MENU_STATE' && gs.transferanceMenu) {
			var tm = gs.transferanceMenu;
			if (tm.mouseUISlot && tm.mouseUISlot.itemSlot) {
				if (typeof tm.open === 'function') tm.open();
				return;
			}
		}
		if (typeof gs.onEscape === 'function') gs.onEscape();
	}

	function rf76ActiveStateKey(nav) {
		if (typeof gs === 'undefined' || !gs) return null;
		var st = gs.state;
		if (st && RF76_MENU_STATES[st]) return st;
		if (nav.hudMode && gs.globalState === 'GAME_STATE' && st === 'GAME_STATE' &&
		    gs.HUD && gs.HUD.group && gs.HUD.group.visible !== false && gs.pc && gs.pc.isAlive) {
			return 'HUD_FOCUS';
		}
		if (nav.hudMode) {
			nav.hudMode = false;
			nav.stats.hudExits++;
		}
		return null;
	}

	function rf76RefreshForState(game, nav, stateKey, forceCollect) {
		var prevKey = nav.stateKey;
		var curDlg = (stateKey === 'DIALOG_MENU_STATE' && typeof gs !== 'undefined' && gs && gs.dialogMenu) ? gs.dialogMenu.currentDialog : null;
		var stateChanged = (stateKey !== prevKey) || (stateKey === 'DIALOG_MENU_STATE' && curDlg !== nav.dialogRef);
		nav.stateKey = stateKey;
		nav.dialogRef = curDlg;
		if (!stateKey) {
			nav.visible = false;
			nav.focusRect = null;
			nav.lastList = null;
			nav.lastUiRev = -1;
			return null;
		}
		var uiRev = RF3_UI_REV ? RF3_UI_REV() : -1;
		/* M88: Event-driven target collection. Previously preInput/postState/postStep ran
		 * rf76CollectTargets() 3x every single frame (~450-500 object/closure allocs/frame
		 * in Character Menu even while idle). Reuse cached targets whenever neither state,
		 * dialog, nav input, nor native UI geometry revision changed. */
		if (!forceCollect && !stateChanged && nav.lastList && nav.lastList.list && nav.lastList.list.length > 0 &&
		    (uiRev >= 0 ? (nav.lastUiRev === uiRev) : (nav.lastCollectFrame === nav.frameTag))) {
			return nav.lastList;
		}
		var built = rf76CollectTargets(stateKey);
		nav.lastList = built;
		nav.lastUiRev = uiRev;
		nav.lastCollectFrame = nav.frameTag;
		if (!built.list.length) {
			nav.focusRect = null;
			return built;
		}
		var idx = -1;
		if (stateChanged) {
			if (stateKey === 'DIALOG_MENU_STATE') {
				idx = 0; // Always start a fresh dialog or next dialog line on response 0
			} else if (stateKey === 'RECORD_MENU_STATE' && typeof gs !== 'undefined' && gs && gs.recordMenu && gs.recordMenu.selectedClass) {
				idx = rf76FindIndexById(built.list, 'rec:' + gs.recordMenu.selectedClass);
			} else if (stateKey === 'OPTIONS_MENU_STATE') {
				idx = rf76FindIndexById(built.list, nav.remembered[stateKey]);
			} else {
				idx = rf76FindIndexById(built.list, nav.remembered[stateKey]);
			}
			if (idx < 0) idx = 0;
			if (nav.padPreferred) nav.visible = true;
		} else {
			idx = rf76FindIndexById(built.list, nav.focusId);
			if (idx < 0) idx = Math.min(nav.focusIdx, built.list.length - 1);
		}
		rf76SyncFocus(game, nav, built.list, idx);
		return built;
	}

	function rf76StepDirection(game, nav, built, dirBit) {
		if (!built || !built.list.length) return false;
		var list = built.list;
		var curIdx = rf76FindIndexById(list, nav.focusId);
		if (curIdx < 0) curIdx = Math.min(nav.focusIdx, list.length - 1);
		var cur = list[curIdx];
		// Sliders handle Left / Right directly
		if (cur && cur.adjust && (dirBit === RF76_B_LEFT || dirBit === RF76_B_RIGHT)) {
			if (cur.adjust(dirBit === RF76_B_RIGHT ? 1 : -1)) {
				nav.stats.sliderSteps++;
				return true;
			}
			return false;
		}
		// Scrollable talent lists auto-scroll at ends
		if (cur && dirBit === RF76_B_UP && cur.scrollUp) {
			if (cur.scrollUp()) {
				nav.stats.scrolls++;
				return true;
			}
		}
		if (cur && dirBit === RF76_B_DOWN && cur.scrollDown) {
			if (cur.scrollDown()) {
				nav.stats.scrolls++;
				return true;
			}
		}
		var nextIdx = curIdx;
		if (built.mode === '1d-v') {
			if (dirBit === RF76_B_DOWN) nextIdx = (curIdx + 1) % list.length;
			else if (dirBit === RF76_B_UP) nextIdx = (curIdx - 1 + list.length) % list.length;
		} else {
			nextIdx = rf76FindSpatial(list, curIdx, dirBit);
		}
		if (nextIdx !== curIdx) {
			nav.stats.moves++;
			rf76SyncFocus(game, nav, list, nextIdx);
			return true;
		}
		return false;
	}

	function rf76StepPage(game, nav, built, delta) {
		if (!built || !built.list.length || !built.lrSections) return false;
		var list = built.list;
		var curIdx = rf76FindIndexById(list, nav.focusId);
		if (curIdx < 0) curIdx = 0;
		if (built.lrSections === 'tabs') {
			var tabIndices = [];
			for (var i = 0; i < list.length; i++) if (list[i].section === 'tabs') tabIndices.push(i);
			if (!tabIndices.length) return false;
			var pos = tabIndices.indexOf(curIdx);
			if (pos < 0 && typeof gs !== 'undefined' && gs && gs.recordMenu && gs.recordMenu.selectedClass) {
				var selIdx = rf76FindIndexById(list, 'rec:' + gs.recordMenu.selectedClass);
				pos = tabIndices.indexOf(selIdx);
			}
			var nextPos = pos < 0 ? 0 : (pos + delta + tabIndices.length) % tabIndices.length;
			nav.stats.pageJumps++;
			rf76SyncFocus(game, nav, list, tabIndices[nextPos]);
			return true;
		}
		if (Array.isArray(built.lrSections)) {
			var present = [];
			for (var si = 0; si < built.lrSections.length; si++) {
				var sec = built.lrSections[si];
				for (var li = 0; li < list.length; li++) {
					if (list[li].section === sec) { present.push({ sec: sec, idx: li }); break; }
				}
			}
			if (present.length <= 1) return false;
			var curSec = list[curIdx] ? list[curIdx].section : null;
			var spos = -1;
			for (var pi = 0; pi < present.length; pi++) if (present[pi].sec === curSec) { spos = pi; break; }
			var npos = spos < 0 ? 0 : (spos + delta + present.length) % present.length;
			nav.stats.pageJumps++;
			rf76SyncFocus(game, nav, list, present[npos].idx);
			return true;
		}
		return false;
	}

	var IN_BUF = null;
	var IN_BUF_CHECKED = false;
	function inFlag(k) {
		if (!IN_BUF_CHECKED) {
			IN_BUF_CHECKED = true;
			if (typeof __rf3 !== 'undefined' && __rf3 && ('input_buf' in __rf3) && __rf3.input_buf)
				IN_BUF = __rf3.input_buf;
		}
		return IN_BUF ? (IN_BUF[k] | 0) : (__rf3.input_flags(k) | 0);
	}

	var rf76Nav = {
		preInput: function (game, hostGp) {
			if (window.__rf3DisableMenuNav76) {
				return {
					padHeld: inFlag(0),
					padPressed: inFlag(1),
					padReleased: inFlag(2),
					crossAsEnter: false,
					woke: false
				};
			}
			var nav = game.__nav76 || (game.__nav76 = rf76CreateNavState());
			nav.frameTag = (nav.frameTag | 0) + 1;
			nav.acted = false;
			nav.wake = false;
			var padHeld = inFlag(0);
			var padPressed = inFlag(1);
			var padReleased = inFlag(2);
			var touchPressed = !!inFlag(4);
			var lsHeld = inFlag(8);
			var lsPressed = inFlag(9);
			var lsReleased = inFlag(10);
			var rsHeld = inFlag(11);
			var rsPressed = inFlag(12);

			var dirHeld = (padHeld & RF76_B_DIR) | (lsHeld & RF76_B_DIR);
			var padEdge = (padHeld & ~nav.prevPadHeld) | (padPressed & ~nav.prevPadHeld);
			var dirEdge = (dirHeld & ~nav.prevDirHeld) | (((padPressed & RF76_B_DIR) | (lsPressed & RF76_B_DIR)) & ~nav.prevDirHeld);
			var rsEdge = (rsHeld & ~nav.prevRsHeld) | (rsPressed & ~nav.prevRsHeld);

			// Clear suppression bits once physically released
			var allPhysical = padHeld | (lsHeld & RF76_B_DIR) | (rsHeld & RF76_B_DIR);
			nav.suppressedMask &= allPhysical;
			if (nav.suppressedMask) nav.stats.suppressedFrames++;

			// Coexist cleanly with touchscreen / mouse move
			var hostPointerMoved = (nav.lastHostGp !== -1 && hostGp !== nav.lastHostGp);
			nav.lastHostGp = hostGp;
			if (touchPressed || (hostPointerMoved && !(padHeld || lsHeld || rsHeld))) {
				if (nav.hudMode) { nav.hudMode = false; nav.stats.hudExits++; }
				nav.visible = false;
				nav.padPreferred = false;
				nav.focusRect = null;
			} else if (padEdge || dirEdge || rsEdge) {
				nav.padPreferred = true;
			}

			// Right Stick enters HUD Focus Mode in GAME_STATE
			var stateKey = rf76ActiveStateKey(nav);
			if (!stateKey && rsEdge && typeof gs !== 'undefined' && gs &&
			    gs.globalState === 'GAME_STATE' && gs.state === 'GAME_STATE' &&
			    gs.HUD && gs.HUD.group && gs.HUD.group.visible !== false && gs.pc && gs.pc.isAlive) {
				nav.hudMode = true;
				nav.visible = true;
				nav.padPreferred = true;
				nav.stats.hudEnters++;
				nav.suppressedMask |= (rsHeld & RF76_B_DIR);
				nav.wake = true;
				stateKey = 'HUD_FOCUS';
			}

			if (stateKey === 'HUD_FOCUS') {
				dirHeld |= (rsHeld & RF76_B_DIR);
				dirEdge |= (rsEdge & RF76_B_DIR);
			}

			var outHeld = padHeld, outPressed = padPressed, outReleased = padReleased;
			var crossAsEnter = false;

			if (stateKey) {
				var wasVisible = nav.visible;
				var nowMs = __rf3.now();
				var activeDir = 0;

				// Unsuppressed edge dir OR DAS/ARR hold repeat
				var effDirEdge = dirEdge & ~nav.suppressedMask;
				var effDirHeld = dirHeld & ~nav.suppressedMask;
				if (effDirEdge) {
					if (effDirEdge & RF76_B_UP) activeDir = RF76_B_UP;
					else if (effDirEdge & RF76_B_DOWN) activeDir = RF76_B_DOWN;
					else if (effDirEdge & RF76_B_LEFT) activeDir = RF76_B_LEFT;
					else if (effDirEdge & RF76_B_RIGHT) activeDir = RF76_B_RIGHT;
					nav.repeatDir = activeDir;
					nav.repeatAt = nowMs + RF76_REPEAT_DELAY_MS;
				} else if (nav.repeatDir && (effDirHeld & nav.repeatDir)) {
					if (nowMs >= nav.repeatAt) {
						activeDir = nav.repeatDir;
						nav.repeatAt = nowMs + RF76_REPEAT_INTERVAL_MS;
					}
				} else {
					nav.repeatDir = 0;
				}

				var effPadEdge = padEdge & ~nav.suppressedMask;
				var hasAction = !!(activeDir || (effPadEdge & (RF76_B_L | RF76_B_R | RF76_B_CROSS | RF76_B_CIRCLE)) || nav.wake);
				var built = rf76RefreshForState(game, nav, stateKey, hasAction);

				if (activeDir) {
					nav.visible = true;
					nav.wake = true;
					nav.acted = true;
					if (!wasVisible && built && built.list.length) {
						// First directional press reveals focus on default item without skipping it
						rf76SyncFocus(game, nav, built.list, nav.focusIdx);
					} else {
						rf76StepDirection(game, nav, built, activeDir);
					}
				} else if (effPadEdge & RF76_B_L) {
					nav.visible = true; nav.wake = true; nav.acted = true;
					rf76StepPage(game, nav, built, -1);
				} else if (effPadEdge & RF76_B_R) {
					nav.visible = true; nav.wake = true; nav.acted = true;
					rf76StepPage(game, nav, built, 1);
				} else if (effPadEdge & RF76_B_CROSS) {
					nav.visible = true; nav.wake = true; nav.acted = true;
					if (built && built.list.length) {
						var idx = rf76FindIndexById(built.list, nav.focusId);
						if (idx < 0) idx = Math.min(nav.focusIdx, built.list.length - 1);
						var t = rf76SyncFocus(game, nav, built.list, idx);
						var beforeSt = (typeof gs !== 'undefined' && gs) ? gs.state : null;
						rf76ActivateTarget(game, nav, t);
						var afterSt = (typeof gs !== 'undefined' && gs) ? gs.state : null;
						if (stateKey === 'HUD_FOCUS') {
							if (afterSt === 'USE_ABILITY_STATE') {
								nav.hudMode = false;
								nav.visible = false;
								nav.focusRect = null;
								nav.stats.hudExits++;
								if (typeof gs.toggleKeyBoardMode === 'function') gs.toggleKeyBoardMode(true);
								gs.lastInputType = 'KEYBOARD';
							} else if (afterSt === 'GAME_STATE') {
								// Completed a HUD action (weapon/consumable/explore/stairs): return cleanly to dungeon play
								nav.hudMode = false;
								nav.visible = false;
								nav.focusRect = null;
								nav.stats.hudExits++;
							} else {
								// Opened a menu (M / C): transition directly into that menu
								nav.hudMode = false;
								nav.stats.hudExits++;
							}
						}
						if (afterSt !== beforeSt || stateKey === 'HUD_FOCUS') {
							nav.suppressedMask |= (padHeld | (lsHeld & RF76_B_DIR) | RF76_B_CROSS);
						}
					}
				} else if (effPadEdge & RF76_B_CIRCLE) {
					nav.wake = true; nav.acted = true;
					rf76CancelAction(game, nav, stateKey);
					nav.suppressedMask |= (padHeld | (lsHeld & RF76_B_DIR) | RF76_B_CIRCLE);
				}

				// Mask out nav-owned buttons from Keyboard while in menus / HUD focus;
				// allow Start (1024) and Triangle (8) through when unsuppressed so Start/Triangle still toggle menus.
				var passMask = (RF76_B_START | RF76_B_TRIANGLE) & ~nav.suppressedMask;
				outHeld = padHeld & passMask;
				outPressed = padPressed & passMask;
				outReleased = padReleased & passMask;
				if (outPressed & (RF76_B_START | RF76_B_TRIANGLE)) nav.wake = true;
			} else {
				// Normal gameplay (GAME_STATE) or spell aiming (USE_ABILITY_STATE):
				// Merge Left Stick 4-way into D-Pad bits, honoring suppression until physical release.
				nav.repeatDir = 0;
				// M92/M93: In GAME_STATE, standing on matching stairs gives R (DownStairs) and L (UpStairs)
				// priority to useZoneLine() (suppressing R/L until release so W/Q do not also fire);
				// otherwise L keeps quick-attack (Q) and R keeps swap-weapon (W).
				// SELECT triggers direct quick rest (original pc.rest() with visible-enemy guard).
				if (typeof gs !== 'undefined' && gs && gs.state === 'GAME_STATE' &&
				    gs.pc && gs.pc.isAlive) {
					var lrEdge92 = padEdge & ~nav.suppressedMask & (RF76_B_L | RF76_B_R);
					if (lrEdge92 && typeof gs.getObj === 'function' &&
					    typeof gs.pc.useZoneLine === 'function') {
						if ((lrEdge92 & RF76_B_R) && gs.getObj(gs.pc.tileIndex, 'DownStairs')) {
							gs.pc.useZoneLine();
							nav.wake = true;
							nav.suppressedMask |= RF76_B_R;
						}
						if ((lrEdge92 & RF76_B_L) && gs.getObj(gs.pc.tileIndex, 'UpStairs')) {
							gs.pc.useZoneLine();
							nav.wake = true;
							nav.suppressedMask |= RF76_B_L;
						}
					}
					var selEdge93 = padEdge & ~nav.suppressedMask & RF76_B_SELECT;
					if (selEdge93) {
						nav.suppressedMask |= RF76_B_SELECT;
						if (gs.activeCharacter === gs.pc &&
						    (!gs.pc.isReadyForInput || gs.pc.isReadyForInput())) {
							if (gs.pc.isExploring && typeof gs.pc.stopExploring === 'function') {
								gs.pc.stopExploring();
							}
							if (typeof gs.numVisibleNPCs === 'function' && gs.numVisibleNPCs() !== 0) {
								if (typeof gs.pc.popUpText === 'function') {
									gs.pc.popUpText('附近有敌人!', '#ff0000');
								}
							} else if (typeof gs.pc.rest === 'function') {
								gs.pc.rest();
							}
							nav.wake = true;
						}
					}
				}
				var mergedHeld = (padHeld | (lsHeld & RF76_B_DIR)) & ~nav.suppressedMask;
				var mergedPressed = (padPressed | (lsPressed & RF76_B_DIR)) & ~nav.suppressedMask;
				var mergedReleased = (padReleased | (lsReleased & RF76_B_DIR)) & ~nav.suppressedMask;
				outHeld = mergedHeld;
				outPressed = mergedPressed;
				outReleased = mergedReleased;
				if (typeof gs !== 'undefined' && gs && (gs.state === 'USE_ABILITY_STATE' || gs.keyBoardMode)) {
					crossAsEnter = true;
				}
			}

			nav.prevPadHeld = padHeld;
			nav.prevLsHeld = lsHeld;
			nav.prevRsHeld = rsHeld;
			nav.prevDirHeld = dirHeld;
			nav.preInputState = (typeof gs !== 'undefined' && gs) ? gs.state : null;
			return {
				padHeld: outHeld,
				padPressed: outPressed,
				padReleased: outReleased,
				crossAsEnter: crossAsEnter,
				woke: nav.wake
			};
		},

		postState: function (game) {
			if (window.__rf3DisableMenuNav76) return;
			var nav = game.__nav76;
			if (!nav) return;
			var curGs = (typeof gs !== 'undefined' && gs) ? gs.state : null;
			if ((nav.preInputState === 'USE_ABILITY_STATE' || nav.prevGameState === 'USE_ABILITY_STATE') && curGs !== 'USE_ABILITY_STATE') {
				nav.suppressedMask |= RF76_B_CROSS;
			}
			nav.preInputState = curGs;
			nav.prevGameState = curGs;
			var stateKey = rf76ActiveStateKey(nav);
			rf76RefreshForState(game, nav, stateKey, nav.acted);
			// Keep pointer parked on focused item while controller focus is active
			if (nav.visible && nav.focusRect) {
				game._pointer.x = nav.ptrX;
				game._pointer.y = nav.ptrY;
			}
		},

		postStep: function (game) {
			if (window.__rf3DisableMenuNav76) return;
			var nav = game.__nav76;
			if (!nav) return;
			var curGs = (typeof gs !== 'undefined' && gs) ? gs.state : null;
			if (nav.prevGameState === 'USE_ABILITY_STATE' && curGs !== 'USE_ABILITY_STATE') {
				nav.suppressedMask |= RF76_B_CROSS;
			}
			nav.prevGameState = curGs;
			var stateKey = rf76ActiveStateKey(nav);
			rf76RefreshForState(game, nav, stateKey, false);
		},

		emitFocusRect: function (game) {
			if (window.__rf3DisableMenuNav76) return;
			var nav = game.__nav76;
			if (!nav || !nav.visible || !nav.focusRect) return;
			if (CMD === null || CMDN + 10 > CMD_MAX) return;
			// Ensure map-zoom viewport clip cannot clip menu/HUD focus highlights
			if (Z71 !== 1 && CMDN < CMD_MAX) {
				var cb = CMDN * CMD_STRIDE;
				CMD[cb] = 4; CMD[cb + 1] = 0;
				CMD[cb + 2] = 0; CMD[cb + 3] = 0; CMD[cb + 4] = 0; CMD[cb + 5] = 0;
				CMD[cb + 6] = 0; CMD[cb + 7] = 0; CMD[cb + 8] = 0; CMD[cb + 9] = 0;
				CMD[cb + 10] = 0; CMD[cb + 11] = 0; CMD[cb + 12] = 0;
				CMDN++;
			}
			var r = nav.focusRect;
			var x = Math.round(r.x), y = Math.round(r.y), w = Math.round(r.w), h = Math.round(r.h);
			var ox = x - 3, oy = y - 3, ow = w + 6, oh = h + 6;
			var ix = x - 2, iy = y - 2, iw = w + 4, ih = h + 4;
			var outerC = 0xE0101018 | 0; // dark 1-dev-px contrast rim
			var goldC = 0xFFFFD84A | 0;  // bright gold 2-dev-px frame
			var ot = 2, it = 3;
			emitRect(ox, oy, ow, ot, outerC);
			emitRect(ox, oy + oh - ot, ow, ot, outerC);
			emitRect(ox, oy, ot, oh, outerC);
			emitRect(ox + ow - ot, oy, ot, oh, outerC);
			emitRect(ix, iy, iw, it, goldC);
			emitRect(ix, iy + ih - it, iw, it, goldC);
			emitRect(ix, iy, it, ih, goldC);
			emitRect(ix + iw - it, iy, it, ih, goldC);
		}
	};
	P.__menuNav76 = rf76Nav;

	var _rf88NoopPhase = function () {};
	var _rf88MapZoomInstalled = false, _rf88SmoothInstalled = false, _rf88DragMenuRef = null;
	Game.prototype.__frame = function () {
		R44_FLOOR_REFRESH=false;
		var phase = __rf3.perf_phase || _rf88NoopPhase;
		if (!(installedWorkHud && installedWorkSlots && installedWorkCharMenu)) installFirstBatchPolicies();
		if (!_rf88MapZoomInstalled && installMapZoom71()) _rf88MapZoomInstalled = true;
		if (!_rf88SmoothInstalled && installSmoothMove77()) _rf88SmoothInstalled = true;
		if (typeof gs !== 'undefined' && gs && gs.characterMenu && gs.characterMenu !== _rf88DragMenuRef) {
			if (installSlotDrag84()) _rf88DragMenuRef = gs.characterMenu;
		}
		var dt = __rf3.dt();
		if (dt > 100) dt = 100;
		if (CMD === null) {
			CMD = __rf3.cmds;
		}
		phase(1); // INPUT, including pad/key/pointer dispatch
		var gp = __rf3.poll_input();
		this._pointer.x = gp & 0xffff;
		this._pointer.y = (gp >>> 16) & 0xffff;
		var ptrDown = inFlag(3);
		this._pointer.down = ptrDown ? true : false;
		this._pointer.pressed = inFlag(4) ? true : false;
		this._pointer.released = inFlag(5) ? true : false;
		if (ptrDown) {
			this._pointer.x = inFlag(6);
			this._pointer.y = inFlag(7);
		}
		var navStep76 = rf76Nav.preInput(this, gp);
		if (window.__rf3DisableMenuNav76) {
			var sup93 = (this._rf93SupMask || 0) & navStep76.padHeld;
			if (typeof gs !== 'undefined' && gs && gs.state === 'GAME_STATE' &&
			    gs.pc && gs.pc.isAlive) {
				var lr93 = navStep76.padPressed & ~sup93 & (RF76_B_L | RF76_B_R);
				if (lr93 && typeof gs.getObj === 'function' && typeof gs.pc.useZoneLine === 'function') {
					if ((lr93 & RF76_B_R) && gs.getObj(gs.pc.tileIndex, 'DownStairs')) {
						gs.pc.useZoneLine(); navStep76.woke = true; sup93 |= RF76_B_R;
					}
					if ((lr93 & RF76_B_L) && gs.getObj(gs.pc.tileIndex, 'UpStairs')) {
						gs.pc.useZoneLine(); navStep76.woke = true; sup93 |= RF76_B_L;
					}
				}
				if (navStep76.padPressed & ~sup93 & RF76_B_SELECT) {
					sup93 |= RF76_B_SELECT;
					if (gs.activeCharacter === gs.pc &&
					    (!gs.pc.isReadyForInput || gs.pc.isReadyForInput())) {
						if (gs.pc.isExploring && typeof gs.pc.stopExploring === 'function') gs.pc.stopExploring();
						if (typeof gs.numVisibleNPCs === 'function' && gs.numVisibleNPCs() !== 0) {
							if (typeof gs.pc.popUpText === 'function') gs.pc.popUpText('附近有敌人!', '#ff0000');
						} else if (typeof gs.pc.rest === 'function') {
							gs.pc.rest();
						}
						navStep76.woke = true;
					}
				}
			}
			this._rf93SupMask = sup93;
			navStep76.padHeld &= ~sup93;
			navStep76.padPressed &= ~sup93;
		}
		this.input.keyboard.update(navStep76.padHeld, navStep76.padPressed, navStep76.padReleased, navStep76.crossAsEnter);
		var t0 = __rf3.now();
		phase(2); // STATE setup/loading (not idle or pure input)
		this.state.preUpdate();
		/* Always consume this frame's input/timer callbacks before classification.
		 * Ambient is a strict positive whitelist, not the previous frame's idle flag. */
		this.__idleLast = false;
		this._dt = dt;
		this._now += dt;
		phase(8);
		this.time.update();
		phase(1);
		rf76Nav.postState(this);
		var inputChanged = this.input.update() || navStep76.woke;
		if (window.__rf91QuitRequested) { phase(0); return; }
		var effective71 = this.getMapZoom71();
		if (this.__mapZoomWake71 || (this.__lastMapZoom71 !== undefined && this.__lastMapZoom71 !== effective71)) {
			inputChanged = true; this.__mapZoomWake71 = false;
		}
		this.__lastMapZoom71 = effective71;
		phase(3);
		if (this.canAmbientStep(inputChanged)) this.ambientStep(dt);
		else this.step(dt, true);
		rf76Nav.postStep(this);
		rf77PostStep(this);
		if (window.__rf91QuitRequested) { phase(0); return; }
		var t1 = __rf3.now();
		this._tStep += t1 - t0;
		CMDN = 0;
		phase(5);
		var stage = this.stage;
		Z71 = this.getMapZoom71(); W71 = typeof HUD_START_X === 'number' ? HUD_START_X : 950; H71 = this.height; CLIP71 = 0;
		if (__rf3.map_view71 && (this.__nativeMapZoom71 !== Z71 || this.__nativeMapW71 !== W71 || this.__nativeMapH71 !== H71)) {
			__rf3.map_view71(Z71, W71, H71); this.__nativeMapZoom71 = Z71; this.__nativeMapW71 = W71; this.__nativeMapH71 = H71;
		}
		// Build commands and upload dirty bitmaps BEFORE opening a GPU scene. A used
		// texture can then be waited on safely before rewriting its mapped memory.
		var walkDone = false;
		if (!window.__rf3DisableNativeWalk && __rf3.walk_version === 1 && __rf3.walk_emit && (Z71 === 1 || __rf3.map_view71)) {
			var wn = __rf3.walk_emit(stage, this.camera.x, this.camera.y, 0);
			if (wn >= 0) {
				CMDN = wn;
				walkDone = true;
			}
		}
		if (!walkDone) {
			var floor44=(typeof gs!=='undefined' && gs && gs.tileMapSpritesGroup &&
				gs.tileMapSpritesGroup.game===this)?gs.tileMapSpritesGroup:null;
			R44_GROUP=floor44;
			var children = stage.children;
			for (var i = 0; i < children.length; i++) walk(children[i], this.camera, 0, 0, false, 1);
		}
		rf76Nav.emitFocusRect(this);
		this._tWalk += __rf3.now() - t1;
		phase(4);
		if (__rf3.prepare_frame) __rf3.prepare_frame(CMDN);
		__rf3.begin(this.stage.backgroundColor);
		phase(6);
		__rf3.flush(CMDN);
		/* Device diagnostics: drawn after the game's own commands so nothing covers it. */
		if (__rf3.overlay) __rf3.overlay();
		this._nFrames++;
		var fade = this.camera.fadeEffect;
		if (fade.isRunning && fade.alpha > 0 && fade.alpha < 1) { /* fades rendered next frame */ }
		phase(7);
		__rf3.end();
		phase(8);
		timersTick();
		phase(0);
		// Legacy idle telemetry retained for compatibility; CURRENT work classification above
		// is authoritative. Render/pointer/body presentation are never throttled by this flag.
		/* Busy sources, in the order they bit us while making this work:
		   - game.time timers (turn/END_TURN sequencing runs on them, not on tweens),
		   - a non-idle game state (END_TURN, USE_ABILITY_STATE, shop, dialogs),
		   - running tweens/animations, pending setTimeout work, camera fades. */
		var busyTimers = 0;
		var tl = this.time.timers;
		for (var ti = 0; ti < tl.length; ti += 1) {
			if (tl[ti].running && tl[ti]._events.length) { busyTimers = 1; break; }
		}
		var gstate = (typeof gs !== 'undefined' && gs) ? gs.state : null;
		var stateBusy = gstate && gstate !== 'GAME_STATE' && gstate.indexOf('MENU_STATE') < 0;
		var anyIn = inFlag(0) | inFlag(1) | inFlag(2) | inFlag(3) | inFlag(4) | inFlag(5) |
			inFlag(8) | inFlag(9) | inFlag(10) | inFlag(11) | inFlag(12) | inFlag(13);
		var idle = !anyIn &&
			this.tweens._t.length === 0 && __animActive === 0 && !busyTimers && !stateBusy &&
			!(fade.isRunning && fade.alpha > 0 && fade.alpha < 1) &&
			P.__timerPending() === 0;
		this.__idleLast = idle;
		if (__rf3.set_idle) __rf3.set_idle(idle ? 1 : 0);
		if (__rf3.perf_phase && __rf3.log && this._nFrames%120===0 && this.__workStats) {
			var ws=this.__workStats,ix=this.input.indexStats;
			__rf3.log('WORK43 cumulative full='+ws.fullSteps+' ambient='+ws.ambientSteps+
				' hudRun='+ws.hudRuns+' hudSkip='+ws.hudSkips+' indexBuild='+ix.rebuilds+
				' candidates='+ix.candidates+' buildVisits='+ix.buildNodeVisits+' candidateTests='+ix.candidateTests+
				' naiveVisits='+ix.naiveNodeVisits+' churnFallback='+ix.churnFallbackQueries);
		}
	};
	function timersTick() { g.__runTimers(); }
	P.__timerPending = function () {
		if (typeof g === 'undefined' || !g.__timerCount) return 0;
		return g.__timerCount();
	};

	Game.prototype.__idleInfo = function () {
		var busyTimers = 0, tl = this.time.timers, ti;
		for (ti = 0; ti < tl.length; ti += 1) {
			if (tl[ti].running && tl[ti]._events.length) { busyTimers = tl[ti]._events.length; break; }
		}
		var gstate = (typeof gs !== 'undefined' && gs) ? gs.state : null;
		var f = this.camera.fadeEffect;
		return 'in=' + [__rf3.input_flags(0), __rf3.input_flags(1), __rf3.input_flags(2),
				__rf3.input_flags(3), __rf3.input_flags(4), __rf3.input_flags(5)].join(',') +
			' tweens=' + this.tweens._t.length + ' anim=' + __animActive + ' busyTimers=' + busyTimers +
			' state=' + gstate + ' fade=' + (f && f.isRunning) + '/' + (f && f.alpha) +
			' pend=' + P.__timerPending();
	};

	Game.prototype.__perf = function (reset) {
		var n = this._nFrames || 1;
		var out = 'perf step=' + (this._tStep / n).toFixed(2) + ' walk=' + (this._tWalk / n).toFixed(2) +
			' frames=' + n + ' leaves=' + (this._leaves | 0);
		if (reset) { this._tStep = 0; this._tWalk = 0; this._nFrames = 0; }
		return out;
	};


	// ---------------------------------------------------------------- tile access fast paths
	// The generator calls gs.getTile/isInBounds/getObj/isPassable millions of times; every one of
	// them allocates a `{x, y}` wrapper and calls two or three other functions, which V8 inlines
	// away but QuickJS pays for in full (measured: 23 s of a 25 s level generation). These
	// replacements behave identically, take numeric arguments on the hot path and allocate nothing.
	// M46: findUnexploredTileIndex fast path. The original (src/level/pathfinding.js:11-135)
	// runs two linear membership scans (openList.find / closedList.find) per candidate tile
	// and O(n) openList.shift() per BFS pop. A per-call Uint8Array mark + head-index cursor
	// preserves the exact traversal order and result while dropping the O(n^2) scans.
	// Anything unexpected (Proxy tiles, unknown accessors) falls back to the original for
	// that whole call — same-frame fallback, never a stale cache.
	function installExploreFastPaths() {
		if (typeof gs === 'undefined' || !gs || !gs.findUnexploredTileIndex)
			return false;
		/* M87: Already installed or explicitly opted out = done, so _exploreTimer clears
		 * cleanly instead of staying in prelude.js timers[] forever (which pinned
		 * __timerPending() >= 1 and disabled M43 ambient stepping for the entire session). */
		if (gs.__rf3ExploreFast)
			return true;
		// M46 opt-out (renderer46.cfg explore_fast=0 / CLI / __rf3DisableExploreFast):
		// never install; the game keeps its original implementation.
		if (typeof __rf3 !== 'undefined' && __rf3 && (__rf3.disableExploreFast || __rf3DisableExploreFast))
			return true;
		gs.__rf3ExploreFast = 1;
		var _orig = gs.findUnexploredTileIndex;
		var fastImpl = function (fromTileIndex, unsafeMove) {
			if (__rf3.useOrigExplore) return _orig.call(this, fromTileIndex, unsafeMove);
			// Bind every gs method to gs: isIndexSafe (tile-map.js:968) reads
			// this.getTile(tileIndex) with this=gs; the original always calls
			// gs.isIndexSafe(...) so this is gs. Bare-var captures lose `this`.
			var isInBounds = gs.isInBounds.bind(gs), isPassable = gs.isPassable.bind(gs), isIndexSafe = gs.isIndexSafe.bind(gs),
			    getTile = gs.getTile.bind(gs), getItem = gs.getItem.bind(gs), getObj = gs.getObj.bind(gs), getChar = gs.getChar.bind(gs),
			    getAllIndex = this.getAllIndex.bind(this),
			    findPath = gs.findPath.bind(gs), distance = util.distance;
			var npc = gs.pc, inv = npc && npc.inventory;
			// The original never reads movementSpeed for allowDiagonal: pathfinding.js:25
			// is a hardcoded `allowDiagonal = gs.pc.movementSpeed > 0;` INSIDE the closure
			// — so the fast path must use the same expression, not a captured speed var.
			if (typeof isInBounds !== 'function' || typeof isPassable !== 'function' ||
			    typeof isIndexSafe !== 'function' || typeof getTile !== 'function' ||
			    typeof getItem !== 'function' || typeof getObj !== 'function' ||
			    typeof getChar !== 'function' || typeof getAllIndex !== 'function' ||
			    typeof findPath !== 'function' ||
			    typeof distance !== 'function' || !inv || !inv.getWeapon ||
			    typeof inv.getWeapon !== 'function' || typeof npc.canWalk !== 'function')
				return _orig.call(this, fromTileIndex, unsafeMove);
			var minRange = inv.getWeapon().type.minRange;
			var nx = gs.numTilesX, ny = gs.numTilesY;
			if (!(nx > 0 && ny > 0) || !fromTileIndex ||
			    typeof fromTileIndex.x !== 'number' || typeof fromTileIndex.y !== 'number')
				return _orig.call(this, fromTileIndex, unsafeMove);
			var allowDiagonal = npc.movementSpeed > 0;
			// M55: Native C BFS + Step A/C A* kernel (eliminates 300-500ms Vita press-E & explore spikes).
			if (!window.__rf3DisableNativeSearch && !window.__rf3DisableFastPath &&
			    RF3_HAS_SEARCH &&
			    gs.tileMap && gs.objectFuncs && npc.tileIndex &&
			    !(gs.debugProperties && gs.debugProperties.logPathFinding) &&
			    typeof DefaultObject === 'function' && DefaultObject.prototype &&
			    (fromTileIndex.x | 0) === fromTileIndex.x && (fromTileIndex.y | 0) === fromTileIndex.y &&
			    (npc.tileIndex.x | 0) === npc.tileIndex.x && (npc.tileIndex.y | 0) === npc.tileIndex.y) {
				var nr = RF3_SEARCH_FU(
					gs.tileMap, nx, ny,
					fromTileIndex.x, fromTileIndex.y,
					npc.tileIndex.x, npc.tileIndex.y,
					allowDiagonal ? 1 : 0,
					unsafeMove ? 1 : 0,
					npc.isFlying ? 1 : 0,
					allowDiagonal ? 1 : 0,
					1,
					minRange,
					FACTION.PLAYER,
					gs.objectFuncs.useDoor,
					gs.objectFuncs.useContainer,
					gs.objectFuncs.meatRack
				);
				if (nr !== undefined) return nr;
			}
			// Closed-list membership (original pushes popped tiles to closedList and
			// tests isInClosedList in tryToAddChild — a tile can be re-opened? No: open
			// membership prevents re-open; closed membership prevents re-ADD after pop.
			// mark: 1 = queued (open), 2 = popped (closed).
			var mark = new Uint8Array(nx * ny);          // 1 = in open, 2 = in closed
			var queue = new Int32Array(nx * ny);         // BFS queue of packed indices
			var qHead = 0, qTail = 0;
			var nearest = null;
			var nearestFromBfs = false;
			var tm = gs.tileMap;
			function tileObj(x, y) {
				var col = tm[x];
				return col ? col[y] : null;
			}
			// predicates — mirror the original closures exactly
			function isGoodTile(x, y) {
				var t = tileObj(x, y);
				if (!t) return false;
				// Predicates take {x,y} index objects, never the tile object itself
				// (tiles carry .tileIndex; shim getTile/isInBounds return null/false for them).
				var idx = {x: x, y: y};
				if ((!t.explored && isPassable(idx))
					|| (getItem(idx) && !getItem(idx).wasDropped)
					|| getObj(idx, ['HealingShroom', 'EnergyShroom'])
					|| getObj(idx, function (obj) { return obj.type.name === 'BookShelf' && obj.isFull; })
					|| (getChar(idx) && getChar(idx).type.name === 'Crate' && distance(idx, npc.tileIndex) >= minRange)
					|| getObj(idx, function (obj) { return obj.isContainer() && !obj.isOpen && !obj.isGuarded; }))
					return true;
				return false;
			}
			function isAllyAtIndex(x, y) {
				if (!tileObj(x, y)) return false;
				var c = getChar({x: x, y: y});
				return !!(c && c.faction === FACTION.PLAYER);
			}
			function canPassDoor(x, y) {
				if (!tileObj(x, y)) return false;
				var idx = {x: x, y: y};
				return !!(getObj(idx, function (obj) { return obj.isDoor(); })
					&& (getObj(idx).isOpen || !getObj(idx, function (obj) { return obj.isGuarded || obj.isLocked || obj.isSealed; })));
			}
			function tryToAddChild(x, y) {
				if (x < 0 || x >= nx || y < 0 || y >= ny) return;
				var k = x * ny + y;
				if (mark[k]) return;
				var idx = {x: x, y: y};
				// Original gates in order (pathfinding.js:46-50): isInBounds(idx) &&
				// (isPassable || isAlly || canPassDoor || isGoodTile) &&
				// (isIndexSafe || unsafeMove) && gs.pc.canWalk && !inOpen && !inClosed.
				// All predicates are read-only, so checking bounds & mark[k] first is exact.
				if (!(isPassable(idx) || isAllyAtIndex(x, y) || canPassDoor(x, y) || isGoodTile(x, y))) return;
				if (!(isIndexSafe(idx, npc) || unsafeMove)) return;
				if (!npc.canWalk(idx)) return;
				mark[k] = 1;
				queue[qTail++] = k;
				if (isGoodTile(x, y)) { nearest = { x: x, y: y }; nearestFromBfs = true; }
			}
			// --- discovery pass (identical filters and order, M52: 19x19 bbox + single getPathTo after sort) ---
			var pcx = npc.tileIndex.x, pcy = npc.tileIndex.y;
			var bx0 = pcx - 9; if (bx0 < 0) bx0 = 0;
			var bx1 = pcx + 9; if (bx1 >= nx) bx1 = nx - 1;
			var by0 = pcy - 9; if (by0 < 0) by0 = 0;
			var by1 = pcy + 9; if (by1 >= ny) by1 = ny - 1;
			var list = [];
			var tmpIdx = { x: 0, y: 0 };
			for (var tx = bx0; tx <= bx1; tx++) {
				var col = tm[tx];
				if (!col) continue;
				var dx = tx - pcx, dx2 = dx * dx;
				for (var ty = by0; ty <= by1; ty++) {
					var dy = ty - pcy;
					if (dx2 + dy * dy >= 100) continue; // exact equivalent of distance(idx, pc.tileIndex) >= 10
					var t = col[ty];
					if (!t || !t.explored) continue;
					if (!isGoodTile(tx, ty)) continue;
					tmpIdx.x = tx; tmpIdx.y = ty;
					if (!isIndexSafe(tmpIdx, npc)) continue;
					list.push({ x: tx, y: ty });
				}
			}
			if (list.length > 1) {
				list.sort(function (a, b) { return distance(a, npc.tileIndex) - distance(b, npc.tileIndex); });
			}
			for (var i = 0; i < list.length; i++) {
				// Original: this.pc.getPathTo(indexList[i]) — per-call this.pc, stops at first reachable.
				if (!this.pc.getPathTo(list[i])) continue;
				return list[i];
			}
			// --- BFS with cursor (shift() removal order === queue order) ---
			var fx = fromTileIndex.x, fy = fromTileIndex.y;
			var fk = fx * ny + fy;
			mark[fk] = 1;
			queue[qTail++] = fk;
			while (qHead < qTail) {
				var k = queue[qHead++];
				var x = (k / ny) | 0, y = k - x * ny;
				// Original pops then pushes to closedList (pathfinding.js:97-98); closed
				// membership blocks re-ADD. mark: 1=open, 2=closed.
				mark[k] = 2;
				tryToAddChild(x + 1, y);
				tryToAddChild(x - 1, y);
				tryToAddChild(x, y + 1);
				tryToAddChild(x, y - 1);
				if (allowDiagonal) {
					tryToAddChild(x + 1, y - 1);
					tryToAddChild(x - 1, y - 1);
					tryToAddChild(x + 1, y + 1);
					tryToAddChild(x - 1, y + 1);
				}
				if (nearest) break;
			}
			if (nearest && unsafeMove) {
				var path = findPath(fromTileIndex, nearest, { allowDiagonal: allowDiagonal });  // nearest may be literal or tile object; findPath reads .x/.y only
				if (path && path.length > 0) {
					var firstUnsafe = -1;
					for (i = 0; i < path.length; i++) {
						if (!isIndexSafe(path[i], npc)) { firstUnsafe = i; break; }
					}
					if (firstUnsafe > -1 && firstUnsafe + 1 < path.length && isIndexSafe(path[firstUnsafe + 1], npc)) {
						nearest = path[firstUnsafe + 1];
					} else {
						nearest = null;
					}
				} else {
					nearest = null;
				}
			}
			return nearest;
		};
		gs.findUnexploredTileIndex = fastImpl;
		// shadow oracle handles for tests
		gs.__rf3ExploreOrig = _orig;
		gs.__rf3ExploreFastImpl = fastImpl;
		return true;
	}

	function installTileFastPaths() {
		if (typeof gs === 'undefined' || !gs || !gs.tileMap && !gs.getTile)
			return false;
		if (gs.__rf3TilesPatched)
			return true;
		var inb = function (x, y) {
			return x >= 0 && y >= 0 && x < gs.numTilesX && y < gs.numTilesY;
		};
		gs.isInBounds = function (a, b) {
			if (typeof a === 'number')
				return inb(a, b);
			if (!a) return false;
			return inb(a.x, a.y);
		};
		gs.getTile = function (a, b) {
			var x, y;
			if (typeof a === 'number') { x = a; y = b; } else { if (!a) return null; x = a.x; y = a.y; }
			if (!inb(x, y)) return null;
			var col = gs.tileMap[x];
			return col ? (col[y] || null) : null;
		};
		gs.getObj = function (a, b, c) {
			var x, y, pred;
			if (typeof a === 'number') { x = a; y = b; pred = c; } else { if (!a) return null; x = a.x; y = a.y; pred = b; }
			if (!inb(x, y)) return null;
			var col = gs.tileMap[x];
			var t = col && col[y];
			if (!t) return null;
			var obj = t.object;
			if (!obj) return null;
			if (!pred) return obj;
			if (typeof pred === 'function') return pred.call(gs, obj) ? obj : null;
			if (typeof pred === 'object') return gs.inArray(obj.type.name, pred) ? obj : null;
			return obj.type.name === pred ? obj : null;
		};
		gs.getChar = function (a, b) {
			var x, y;
			if (typeof a === 'number') { x = a; y = b; } else { if (!a) return null; x = a.x; y = a.y; }
			if (!inb(x, y)) return null;
			var col = gs.tileMap[x], t = col && col[y];
			return t ? (t.character || null) : null;
		};
		gs.getCloud = function (a, b) {
			var x, y;
			if (typeof a === 'number') { x = a; y = b; } else { if (!a) return null; x = a.x; y = a.y; }
			if (!inb(x, y)) return null;
			var col = gs.tileMap[x], t = col && col[y];
			return t ? (t.cloud || null) : null;
		};
		gs.getItem = function (a, b) {
			var x, y;
			if (typeof a === 'number') { x = a; y = b; } else { if (!a) return null; x = a.x; y = a.y; }
			if (!inb(x, y)) return null;
			var col = gs.tileMap[x], t = col && col[y];
			return t ? (t.item || null) : null;
		};
		gs.isPassable = function (a, b) {
			var x, y;
			if (typeof a === 'number') { x = a; y = b; } else { if (!a) return null; x = a.x; y = a.y; }
			if (!inb(x, y)) return false;
			var col = gs.tileMap[x], t = col && col[y];
			if (!t || !t.type || !t.type.passable) return false;
			var obj = t.object;
			if (obj && !obj.isPassable()) return false;
			if (t.character) return false;
			if (t.cloud && !t.cloud.isPassable) return false;
			return true;
		};
		// isIndexOpen chains eight predicates (isInBounds -> isPassable -> isIndexUncoveredLiquid
		// -> isPit -> getObj -> getChar -> getItem -> getTile) and is called ~160k times per level
		// generation, so every call was paying for eight JS frames plus the object/character/cloud
		// lookups twice. Same semantics, one pass over the tile.
		gs.isIndexOpen = function (a, b) {
			var x, y;
			if (typeof a === 'number') { x = a; y = b; } else { if (!a) return false; x = a.x; y = a.y; }
			if (!inb(x, y)) return false;
			var col = gs.tileMap[x], t = col && col[y];
			if (!t || !t.type || !t.type.passable) return false;
			var obj = t.object;
			if (obj && !obj.isPassable()) return false;
			if (t.character) return false;
			if (t.cloud && !t.cloud.isPassable) return false;
			var nm = t.type.name;
			if ((nm === 'Water' || nm === 'Lava' || nm === 'ToxicWaste') &&
			    !(obj && obj.type && obj.type.name === 'Ice'))
				return false;
			if (t.type.isPit) return false;
			if (obj) return false;
			if (t.item) return false;
			if (t.isClosed) return false;
			return true;
		};
		gs.getIndexInBox = function (box, startY, endX, endY) {
			var sx, sy, ex, ey, list = [], x, y;
			if (typeof box === 'number') { sx = box; sy = startY; ex = endX; ey = endY; }
			else { sx = box.startX; sy = box.startY; ex = box.endX; ey = box.endY; }
			for (x = sx; x < ex; x++)
				for (y = sy; y < ey; y++)
					if (x >= 0 && y >= 0 && x < gs.numTilesX && y < gs.numTilesY)
						list.push({ x: x, y: y });
			return list;
		};
		// M54: fast tile-map & utility helpers (exact ordering + RNG parity, zero wasted allocs).
		if (gs.vectorEqual && !gs.__rf54OrigVectorEqual) {
			var _origVE = gs.vectorEqual;
			gs.__rf54OrigVectorEqual = _origVE;
			gs.vectorEqual = function (a, b) {
				if (window.__rf3DisableFastGen) return _origVE.call(this, a, b);
				return a.x === b.x && a.y === b.y;
			};
		}
		if (gs.inArray && !gs.__rf54OrigInArray) {
			var _origIA = gs.inArray;
			gs.__rf54OrigInArray = _origIA;
			gs.inArray = function (el, arr) {
				if (window.__rf3DisableFastGen) return _origIA.call(this, el, arr);
				for (var i = 0, n = arr.length; i < n; i++) if (arr[i] === el) return true;
				return false;
			};
		}
		if (gs.getIndexListAdjacent && !gs.__rf54OrigAdj) {
			var _origAdj = gs.getIndexListAdjacent;
			gs.__rf54OrigAdj = _origAdj;
			gs.getIndexListAdjacent = function (tileIndex) {
				if (window.__rf3DisableFastGen) return _origAdj.call(this, tileIndex);
				var tx = tileIndex.x, ty = tileIndex.y, nx = gs.numTilesX, ny = gs.numTilesY;
				var list = [], x, y;
				for (x = tx - 1; x <= tx + 1; x++) {
					if (x < 0 || x >= nx) continue;
					for (y = ty - 1; y <= ty + 1; y++) {
						if (y < 0 || y >= ny || (x === tx && y === ty)) continue;
						list.push({ x: x, y: y });
					}
				}
				return list;
			};
		}
		if (gs.getIndexListCardinalAdjacent && !gs.__rf54OrigCardAdj) {
			var _origCardAdj = gs.getIndexListCardinalAdjacent;
			gs.__rf54OrigCardAdj = _origCardAdj;
			gs.getIndexListCardinalAdjacent = function (tileIndex) {
				if (window.__rf3DisableFastGen) return _origCardAdj.call(this, tileIndex);
				var tx = tileIndex.x, ty = tileIndex.y, nx = gs.numTilesX, ny = gs.numTilesY;
				var list = [];
				// Exact same order as getIndexInBox(tx-1,ty-1,tx+2,ty+2) filtered by distance === 1:
				if (tx - 1 >= 0 && tx - 1 < nx && ty >= 0 && ty < ny) list.push({ x: tx - 1, y: ty });
				if (tx >= 0 && tx < nx && ty - 1 >= 0 && ty - 1 < ny) list.push({ x: tx, y: ty - 1 });
				if (tx >= 0 && tx < nx && ty + 1 >= 0 && ty + 1 < ny) list.push({ x: tx, y: ty + 1 });
				if (tx + 1 >= 0 && tx + 1 < nx && ty >= 0 && ty < ny) list.push({ x: tx + 1, y: ty });
				return list;
			};
		}
		function rf89TileOpenDirect(t) {
			if (!t || !t.type || !t.type.passable || t.type.isPit || t.isClosed) return false;
			if (t.object || t.character || t.item) return false;
			if (t.cloud && !t.cloud.isPassable) return false;
			var nm = t.type.name;
			return nm !== 'Water' && nm !== 'Lava' && nm !== 'ToxicWaste';
		}
		function rf54TileOpen(tm, nx, ny, x, y) {
			if (x < 0 || y < 0 || x >= nx || y >= ny) return false;
			var col = tm[x];
			return col ? rf89TileOpenDirect(col[y]) : false;
		}
		function rf54TileWideOpen(tm, nx, ny, x, y) {
			if (x < 1 || y < 1 || x >= nx - 1 || y >= ny - 1) return false;
			var col = tm[x];
			return rf89TileOpenDirect(col[y]) &&
			       rf89TileOpenDirect(tm[x - 1][y]) &&
			       rf89TileOpenDirect(tm[x + 1][y]) &&
			       rf89TileOpenDirect(col[y - 1]) &&
			       rf89TileOpenDirect(col[y + 1]);
		}
		var _rf88SpawnBuf = new Int32Array(16384);
		if (gs.isWideOpen && !gs.__rf54OrigWideOpen) {
			var _origWO = gs.isWideOpen;
			gs.__rf54OrigWideOpen = _origWO;
			gs.isWideOpen = function (a, b) {
				if (window.__rf3DisableFastGen) return _origWO.call(this, a, b);
				var x, y;
				if (typeof a === 'number') { x = a; y = b; } else { if (!a) return false; x = a.x; y = a.y; }
				return rf54TileWideOpen(gs.tileMap, gs.numTilesX, gs.numTilesY, x, y);
			};
		}
		if (gs.isWidePassable && !gs.__rf54OrigWidePass) {
			var _origWP = gs.isWidePassable;
			gs.__rf54OrigWidePass = _origWP;
			gs.isWidePassable = function (a, b) {
				if (window.__rf3DisableFastGen) return _origWP.call(this, a, b);
				var x, y;
				if (typeof a === 'number') { x = a; y = b; } else { if (!a) return false; x = a.x; y = a.y; }
				return gs.isPassable(x, y) && gs.isPassable(x - 1, y) && gs.isPassable(x + 1, y) &&
				       gs.isPassable(x, y - 1) && gs.isPassable(x, y + 1);
			};
		}
		if (gs.getOpenIndexInBox && !gs.__rf54OrigOpenInBox) {
			var _origOIB = gs.getOpenIndexInBox;
			gs.__rf54OrigOpenInBox = _origOIB;
			gs.getOpenIndexInBox = function (box, startY, endX, endY) {
				if (window.__rf3DisableFastGen) return _origOIB.apply(this, arguments);
				var sx, sy, ex, ey;
				if (typeof box === 'number') { sx = box; sy = startY; ex = endX; ey = endY; }
				else { sx = box.startX; sy = box.startY; ex = box.endX; ey = box.endY; }
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap, cnt = 0;
				if (sx < 0) sx = 0; if (sy < 0) sy = 0;
				if (ex > nx) ex = nx; if (ey > ny) ey = ny;
				if (nx * ny > _rf88SpawnBuf.length) _rf88SpawnBuf = new Int32Array(nx * ny);
				for (var x = sx; x < ex; x++) {
					var col = tm[x];
					for (var y = sy; y < ey; y++) {
						if (rf89TileOpenDirect(col[y])) _rf88SpawnBuf[cnt++] = (x << 12) | y;
					}
				}
				if (cnt === 0) return null;
				var k = cnt === 1 ? _rf88SpawnBuf[0] : _rf88SpawnBuf[util.randInt(0, cnt - 1)];
				return { x: k >> 12, y: k & 4095 };
			};
		}
		if (gs.getWideOpenIndexInBox && !gs.__rf54OrigWideOpenInBox) {
			var _origWOIB = gs.getWideOpenIndexInBox;
			gs.__rf54OrigWideOpenInBox = _origWOIB;
			gs.getWideOpenIndexInBox = function (box, startY, endX, endY) {
				if (window.__rf3DisableFastGen) return _origWOIB.apply(this, arguments);
				var sx, sy, ex, ey;
				if (typeof box === 'number') { sx = box; sy = startY; ex = endX; ey = endY; }
				else { sx = box.startX; sy = box.startY; ex = box.endX; ey = box.endY; }
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap, cnt = 0;
				if (sx < 1) sx = 1; if (sy < 1) sy = 1;
				if (ex > nx - 1) ex = nx - 1; if (ey > ny - 1) ey = ny - 1;
				if (nx * ny > _rf88SpawnBuf.length) _rf88SpawnBuf = new Int32Array(nx * ny);
				for (var x = sx; x < ex; x++) {
					var colL = tm[x - 1], col = tm[x], colR = tm[x + 1];
					for (var y = sy; y < ey; y++) {
						if (rf89TileOpenDirect(col[y]) &&
						    rf89TileOpenDirect(colL[y]) &&
						    rf89TileOpenDirect(colR[y]) &&
						    rf89TileOpenDirect(col[y - 1]) &&
						    rf89TileOpenDirect(col[y + 1])) {
							_rf88SpawnBuf[cnt++] = (x << 12) | y;
						}
					}
				}
				if (cnt === 0) return null;
				var k = cnt === 1 ? _rf88SpawnBuf[0] : _rf88SpawnBuf[util.randInt(0, cnt - 1)];
				return { x: k >> 12, y: k & 4095 };
			};
		}
		if (gs.getOpenIndexInArea && !gs.__rf54OrigOpenInArea) {
			var _origOIA = gs.getOpenIndexInArea;
			gs.__rf54OrigOpenInArea = _origOIA;
			gs.getOpenIndexInArea = function (area) {
				if (window.__rf3DisableFastGen) return _origOIA.call(this, area);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap, cnt = 0;
				if (nx * ny > _rf88SpawnBuf.length) _rf88SpawnBuf = new Int32Array(nx * ny);
				for (var x = 0; x < nx; x++) {
					var col = tm[x];
					for (var y = 0; y < ny; y++) {
						if (col[y].area === area && rf89TileOpenDirect(col[y])) _rf88SpawnBuf[cnt++] = (x << 12) | y;
					}
				}
				if (cnt === 0) return null;
				var k = cnt === 1 ? _rf88SpawnBuf[0] : _rf88SpawnBuf[util.randInt(0, cnt - 1)];
				return { x: k >> 12, y: k & 4095 };
			};
		}
		if (gs.getWideOpenIndexInArea && !gs.__rf54OrigWideOpenInArea) {
			var _origWOIA = gs.getWideOpenIndexInArea;
			gs.__rf54OrigWideOpenInArea = _origWOIA;
			gs.getWideOpenIndexInArea = function (area) {
				if (window.__rf3DisableFastGen) return _origWOIA.call(this, area);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap, cnt = 0;
				if (nx * ny > _rf88SpawnBuf.length) _rf88SpawnBuf = new Int32Array(nx * ny);
				for (var x = 1; x < nx - 1; x++) {
					var colL = tm[x - 1], col = tm[x], colR = tm[x + 1];
					for (var y = 1; y < ny - 1; y++) {
						if (col[y].area === area &&
						    rf89TileOpenDirect(col[y]) &&
						    rf89TileOpenDirect(colL[y]) &&
						    rf89TileOpenDirect(colR[y]) &&
						    rf89TileOpenDirect(col[y - 1]) &&
						    rf89TileOpenDirect(col[y + 1])) {
							_rf88SpawnBuf[cnt++] = (x << 12) | y;
						}
					}
				}
				if (cnt === 0) return null;
				var k = cnt === 1 ? _rf88SpawnBuf[0] : _rf88SpawnBuf[util.randInt(0, cnt - 1)];
				return { x: k >> 12, y: k & 4095 };
			};
		}
		if (gs.getStairIndex && !gs.__rf54OrigStairIdx) {
			var _origSI = gs.getStairIndex;
			gs.__rf54OrigStairIdx = _origSI;
			gs.getStairIndex = function () {
				if (window.__rf3DisableFastGen) return _origSI.call(this);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap, cnt = 0;
				if (nx * ny > _rf88SpawnBuf.length) _rf88SpawnBuf = new Int32Array(nx * ny);
				for (var x = 1; x < nx - 1; x++) {
					var colL = tm[x - 1], col = tm[x], colR = tm[x + 1];
					for (var y = 1; y < ny - 1; y++) {
						var area = col[y].area;
						if ((!area || area.type !== 'SideRoom') &&
						    rf89TileOpenDirect(col[y]) &&
						    rf89TileOpenDirect(colL[y]) &&
						    rf89TileOpenDirect(colR[y]) &&
						    rf89TileOpenDirect(col[y - 1]) &&
						    rf89TileOpenDirect(col[y + 1])) {
							_rf88SpawnBuf[cnt++] = (x << 12) | y;
						}
					}
				}
				if (cnt === 0) return null;
				var k = cnt === 1 ? _rf88SpawnBuf[0] : _rf88SpawnBuf[util.randInt(0, cnt - 1)];
				return { x: k >> 12, y: k & 4095 };
			};
		}
		// The flood fill keeps two plain arrays and asks `openList.find(node => gs.vectorEqual(...))`
		// for every neighbour of every node: for a 40x40 map that is millions of closure calls.
		// M89/M90: Reuse generation-stamped Uint8Array & inline neighbor checks (with re-entrancy guard).
		var _rf89FloodMark = new Uint8Array(16384);
		var _rf89FloodGen = 0;
		var _rf89FloodDepth = 0;
		var _rf89FloodDX = [1, -1, 0, 0, -1, -1, 1, 1];
		var _rf89FloodDY = [0, 0, 1, -1, -1, 1, -1, 1];
		gs.getIndexInFlood = function (startTileIndex, func, maxDepth, allowDiagonal) {
			var nx = gs.numTilesX, ny = gs.numTilesY, sz = nx * ny;
			var mark, gen;
			var reentrant = (_rf89FloodDepth > 0);
			if (reentrant) {
				mark = new Uint8Array(sz);
				gen = 1;
			} else {
				if (sz > _rf89FloodMark.length) { _rf89FloodMark = new Uint8Array(sz); _rf89FloodGen = 0; }
				_rf89FloodGen++;
				if (_rf89FloodGen > 250) { _rf89FloodMark.fill(0); _rf89FloodGen = 1; }
				mark = _rf89FloodMark; gen = _rf89FloodGen;
			}
			_rf89FloodDepth++;
			try {
				var open = [{ x: startTileIndex.x, y: startTileIndex.y, depth: 0 }];
				var head = 0, loopCount = 0;
				var ndirs = allowDiagonal ? 8 : 4;
				if (!maxDepth) maxDepth = 10000;
				if (startTileIndex.x >= 0 && startTileIndex.y >= 0 && startTileIndex.x < nx && startTileIndex.y < ny)
					mark[startTileIndex.y * nx + startTileIndex.x] = gen;
				while (head < open.length) {
					var cur = open[head++];
					var d = cur.depth + 1, cx = cur.x, cy = cur.y;
					if (d <= maxDepth) {
						for (var di = 0; di < ndirs; di++) {
							var tx = cx + _rf89FloodDX[di], ty = cy + _rf89FloodDY[di];
							if (tx < 0 || ty < 0 || tx >= nx || ty >= ny) continue;
							var k = ty * nx + tx;
							if (mark[k] === gen) continue;
							var idx = { x: tx, y: ty };
							if (!func(idx)) continue;
							mark[k] = gen;
							idx.depth = d;
							open.push(idx);
						}
					}
					if (++loopCount > 10000) throw 'getIndexInFlood: loopCount exceeded';
				}
				return open;
			} finally {
				_rf89FloodDepth--;
			}
		};
		/* M88: Zero-allocation spawn-index selectors, O(1) getNameFromFrame reverse lookup,
		 * and O(area) visited-guarded createVinePatch (fixes O(4^maxDepth) exponential DFS). */
		function rf88TilePassable(t) {
			if (!t.type.passable || t.character !== null) return false;
			var o = t.object;
			if (o && !o.isPassable()) return false;
			var cl = t.cloud;
			if (cl && !cl.isPassable) return false;
			return true;
		}
		if (typeof gs.getSpawnIndex === 'function') {
			var _origGetSpawn = gs.getSpawnIndex;
			gs.getSpawnIndex = function () {
				if (window.__rf3DisableGenFast || !this.tileMap) return _origGetSpawn.call(this);
				var nx = this.numTilesX, ny = this.numTilesY, tm = this.tileMap, cnt = 0;
				for (var x = 0; x < nx; x++) {
					var col = tm[x];
					for (var y = 0; y < ny; y++) {
						var t = col[y];
						if (t.isClosed || t.character !== null) continue;
						var tt = t.type;
						if (!tt.passable || tt.isPit) continue;
						var tn = tt.name;
						if (tn === 'Lava' || tn === 'ToxicWaste') continue;
						var obj = t.object;
						if (tn === 'Water' && !(obj && obj.type.name === 'Ice')) continue;
						if (obj && (!obj.isPassable() || obj.type.isDangerous || obj.isZoneLine() || obj.type.activate)) continue;
						var cl = t.cloud;
						if (cl && (!cl.isPassable || !cl.isSafe)) continue;
						_rf88SpawnBuf[cnt++] = (x << 8) | y;
					}
				}
				if (cnt === 0) return null;
				var k = cnt === 1 ? _rf88SpawnBuf[0] : _rf88SpawnBuf[util.randInt(0, cnt - 1)];
				return { x: k >> 8, y: k & 255 };
			};
		}
		if (typeof gs.getWaterSpawnIndex === 'function') {
			var _origGetWaterSpawn = gs.getWaterSpawnIndex;
			gs.getWaterSpawnIndex = function () {
				if (window.__rf3DisableGenFast || !this.tileMap) return _origGetWaterSpawn.call(this);
				var nx = this.numTilesX, ny = this.numTilesY, tm = this.tileMap, cnt = 0;
				for (var x = 0; x < nx; x++) {
					var col = tm[x];
					for (var y = 0; y < ny; y++) {
						var t = col[y];
						if (t.isClosed || t.character !== null || t.type.name !== 'Water' || !t.type.passable) continue;
						var obj = t.object;
						if (obj && (!obj.isPassable() || obj.type.isDangerous || obj.isZoneLine() || obj.type.activate)) continue;
						var cl = t.cloud;
						if (cl && (!cl.isPassable || !cl.isSafe)) continue;
						_rf88SpawnBuf[cnt++] = (x << 8) | y;
					}
				}
				if (cnt === 0) return null;
				var k = cnt === 1 ? _rf88SpawnBuf[0] : _rf88SpawnBuf[util.randInt(0, cnt - 1)];
				return { x: k >> 8, y: k & 255 };
			};
		}
		if (typeof gs.getLavaSpawnIndex === 'function') {
			var _origGetLavaSpawn = gs.getLavaSpawnIndex;
			gs.getLavaSpawnIndex = function () {
				if (window.__rf3DisableGenFast || !this.tileMap) return _origGetLavaSpawn.call(this);
				var nx = this.numTilesX, ny = this.numTilesY, tm = this.tileMap, cnt = 0;
				for (var x = 0; x < nx; x++) {
					var col = tm[x];
					for (var y = 0; y < ny; y++) {
						var t = col[y];
						if (t.isClosed || t.character !== null || t.type.name !== 'Lava' || !t.type.passable) continue;
						var obj = t.object;
						if (obj && (!obj.isPassable() || obj.isZoneLine() || obj.type.activate)) continue;
						var cl = t.cloud;
						if (cl && !cl.isPassable) continue;
						_rf88SpawnBuf[cnt++] = (x << 8) | y;
					}
				}
				if (cnt === 0) return null;
				var k = cnt === 1 ? _rf88SpawnBuf[0] : _rf88SpawnBuf[util.randInt(0, cnt - 1)];
				return { x: k >> 8, y: k & 255 };
			};
		}
		if (typeof gs.getMerchantSpawnIndex === 'function') {
			var _origGetMerchantSpawn = gs.getMerchantSpawnIndex;
			gs.getMerchantSpawnIndex = function () {
				if (window.__rf3DisableGenFast || !this.tileMap) return _origGetMerchantSpawn.call(this);
				var nx = this.numTilesX, ny = this.numTilesY, tm = this.tileMap, cnt = 0;
				for (var x = 1; x < nx - 1; x++) {
					var col = tm[x], colL = tm[x - 1], colR = tm[x + 1];
					for (var y = 1; y < ny - 1; y++) {
						var t = col[y];
						if (t.isClosed || t.item || t.character !== null) continue;
						var tt = t.type;
						if (!tt.passable || tt.isPit) continue;
						var tn = tt.name;
						if (tn === 'Lava' || tn === 'ToxicWaste') continue;
						var obj = t.object;
						if (tn === 'Water' && !(obj && obj.type.name === 'Ice')) continue;
						if (obj && (!obj.isPassable() || obj.type.isDangerous || obj.isZoneLine() || obj.type.activate)) continue;
						var cl = t.cloud;
						if (cl && (!cl.isPassable || !cl.isSafe)) continue;
						if (!rf88TilePassable(colL[y]) || !rf88TilePassable(colR[y]) ||
						    !rf88TilePassable(col[y - 1]) || !rf88TilePassable(col[y + 1])) continue;
						_rf88SpawnBuf[cnt++] = (x << 8) | y;
					}
				}
				if (cnt === 0) return null;
				var k = cnt === 1 ? _rf88SpawnBuf[0] : _rf88SpawnBuf[util.randInt(0, cnt - 1)];
				return { x: k >> 8, y: k & 255 };
			};
		}
		if (typeof gs.getNameFromFrame === 'function') {
			var _origGetNameFromFrame = gs.getNameFromFrame;
			gs.getNameFromFrame = function (frame, typeList) {
				if (window.__rf3DisableGenFast || !typeList || typeof typeList !== 'object')
					return _origGetNameFromFrame.call(this, frame, typeList);
				var map = typeList.__rf88FrameMap;
				if (!map) {
					map = Object.create(null);
					for (var key in typeList) {
						if (!Object.prototype.hasOwnProperty.call(typeList, key) || key === '__rf88FrameMap') continue;
						var entry = typeList[key];
						if (!entry || typeof entry !== 'object') continue;
						if (entry.frame !== undefined && map[entry.frame] === undefined) map[entry.frame] = entry.name;
						if (entry.frames) {
							for (var fi = 0; fi < entry.frames.length; fi++) {
								var fr = entry.frames[fi];
								if (map[fr] === undefined) map[fr] = entry.name;
							}
						}
					}
					try {
						Object.defineProperty(typeList, '__rf88FrameMap', { value: map, enumerable: false, configurable: true });
					} catch (e) {
						return _origGetNameFromFrame.call(this, frame, typeList);
					}
				}
				var hit = map[frame];
				return hit !== undefined ? hit : null;
			};
		}
		if (typeof gs.createVinePatch === 'function') {
			var _origCreateVinePatch = gs.createVinePatch;
			var _rf88VineVis = new Uint8Array(16384);
			var _rf88VineGen = 0;
			gs.createVinePatch = function (tileIndex, maxDepth, objectName, percent) {
				if (window.__rf3DisableGenFast || !this.tileMap || !tileIndex)
					return _origCreateVinePatch.call(this, tileIndex, maxDepth, objectName, percent);
				percent = percent || 1;
				var nx = this.numTilesX, ny = this.numTilesY, tm = this.tileMap;
				if (nx * ny > _rf88VineVis.length) _rf88VineVis = new Uint8Array(nx * ny);
				_rf88VineGen++;
				if (_rf88VineGen > 250) { _rf88VineVis.fill(0); _rf88VineGen = 1; }
				var gen = _rf88VineGen;
				function iterFunc(x, y, depth) {
					if (depth > maxDepth || x < 0 || y < 0 || x >= nx || y >= ny) return;
					var k = x * ny + y;
					if (_rf88VineVis[k] === gen) return;
					_rf88VineVis[k] = gen;
					var t = tm[x][y];
					if (t.type.passable && !t.object && t.type.name !== 'Water' && game.rnd.frac() <= percent) {
						if (objectName === 'Water') gs.setTileType({ x: x, y: y }, gs.tileTypes.Water);
						else gs.createObject({ x: x, y: y }, objectName);
					}
					if (depth < maxDepth) {
						if (gs.isIndexOpen(x + 1, y) || gs.getChar(x + 1, y)) iterFunc(x + 1, y, depth + 1);
						if (gs.isIndexOpen(x - 1, y) || gs.getChar(x - 1, y)) iterFunc(x - 1, y, depth + 1);
						if (gs.isIndexOpen(x, y + 1) || gs.getChar(x, y + 1)) iterFunc(x, y + 1, depth + 1);
						if (gs.isIndexOpen(x, y - 1) || gs.getChar(x, y - 1)) iterFunc(x, y - 1, depth + 1);
					}
				}
				iterFunc(tileIndex.x, tileIndex.y, 0);
			};
		}
		gs.__rf3TilesPatched = true;
		return true;
	}
	installTileFastPaths();
	// M46: findUnexploredTileIndex membership scans + shift() cursor fast path
	// (load-time install; uses the same game globals, guards on plain functions).
	if (!installExploreFastPaths()) {
		var _exploreTimer = setInterval(function () {
			if (installExploreFastPaths()) clearInterval(_exploreTimer);
		}, 0);
	}
	if (!installTileFastPaths()) {
		var _tileTimer = setInterval(function () { if (installTileFastPaths()) clearInterval(_tileTimer); }, 0);
	}

	// ---------------------------------------------------------- generator fast paths
	// BaseGenerator.prototype.getOpenBox scans every tile of the map and, for each one, walks
	// the (w+2)x(h+2) ring around it with two .filter() closures that each call gs.getTile().
	// On a 40x40 map that is ~1600 boxes x ~36 cells x several property reads: measured
	// 5.4 million gs.getTile() calls per level generation, i.e. the single hottest loop in the
	// whole port. The predicate is "every cell of the box is a blocked-but-not-solid filler
	// tile", so it can be answered with summed-area tables: build the per-cell flags once
	// (O(n)), prefix-sum them, and every box test becomes four array reads.
	function installGeneratorFastPaths() {
		if (typeof BaseGenerator === 'undefined' || !BaseGenerator.prototype || typeof gs === 'undefined' || !gs)
			return false;
		if (BaseGenerator.prototype.__rf3Fast)
			return true;
		BaseGenerator.prototype.__rf3Fast = 1;
		var _origGetOpenBox = BaseGenerator.prototype.getOpenBox;
		BaseGenerator.prototype.getOpenBox = function (width, height) {
			if (__rf3.useOrigOpenBox)
				return _origGetOpenBox.call(this, width, height);
			var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
			var bw = width + 2, bh = height + 2, want = bw * bh;
			var stride = ny + 1;
			var sat = new Int32Array((nx + 1) * stride);
			var x, y, i, j, t, ok, ch, ob, cl, col;
			for (x = 0; x < nx; x++) {
				col = tm[x];
				for (y = 0; y < ny; y++) {
					ok = 0;
					t = col && col[y];
					if (t && t.type && !t.isSolidWall && !t.isClosed && !t.area && !t.type.passable) {
						ch = t.character;
						cl = t.cloud;
						ob = t.object;
						if (!ch && !(cl && !cl.isPassable) &&
						    !(ob && typeof ob.isPassable === 'function' && !ob.isPassable()))
							ok = 1;
					}
					sat[(x + 1) * stride + (y + 1)] = ok;
				}
			}
			for (x = 0; x <= nx; x++) {
				for (y = 0; y <= ny; y++) {
					i = x * stride + y;
					if (x > 0) sat[i] += sat[(x - 1) * stride + y];
					if (y > 0) sat[i] += sat[x * stride + (y - 1)];
					if (x > 0 && y > 0) sat[i] -= sat[(x - 1) * stride + (y - 1)];
				}
			}
			var list = null, n = 0;
			for (x = 0; x < nx; x++) {
				if (x - 1 < 0 || x + width >= nx) continue;
				for (y = 0; y < ny; y++) {
					if (y - 1 < 0 || y + height >= ny) continue;
					var x0 = x - 1, y0 = y - 1, x1 = x + width, y1 = y + height;
					var sum = sat[(x1 + 1) * stride + (y1 + 1)] - sat[x0 * stride + (y1 + 1)] -
					          sat[(x1 + 1) * stride + y0] + sat[x0 * stride + y0];
					if (sum !== want) continue;
					if (!list) list = [];
					list[n++] = { x: x, y: y };
				}
			}
			return n > 0 ? util.randElem(list) : null;
		};
		// Same problem in the cave generator: findRoomLocation() builds a list for every box on
		// the map and then runs three .filter() passes over it (one gs.getTile() each). Measured
		// at up to 5.7 million gs.getTile() calls for a single cave level. Three summed-area
		// tables answer the same questions in O(1) per box.
		if (typeof CaveRoomGenerator !== 'undefined' && CaveRoomGenerator.prototype) {
			CaveRoomGenerator.prototype.findRoomLocation = function (width, height) {
				var nx = this.numTilesX || gs.numTilesX, ny = this.numTilesY || gs.numTilesY;
				var tm = gs.tileMap, stride = ny + 1;
				var sw = new Int32Array((nx + 1) * stride);
				var sf = new Int32Array((nx + 1) * stride);
				var sn = new Int32Array((nx + 1) * stride);
				var x, y, t, nm, col;
				for (x = 0; x < nx; x++) {
					col = tm[x];
					for (y = 0; y < ny; y++) {
						t = col && col[y];
						nm = t && t.type ? t.type.name : '';
						sw[(x + 1) * stride + (y + 1)] = nm === 'CaveWall' ? 1 : 0;
						sf[(x + 1) * stride + (y + 1)] = nm === 'CaveFloor' ? 1 : 0;
						sn[(x + 1) * stride + (y + 1)] = nm === 'Floor' ? 1 : 0;
					}
				}
				var grids = [sw, sf, sn];
				for (var g = 0; g < 3; g++) {
					var sat = grids[g];
					for (x = 0; x <= nx; x++) {
						for (y = 0; y <= ny; y++) {
							var i = x * stride + y;
							if (x > 0) sat[i] += sat[(x - 1) * stride + y];
							if (y > 0) sat[i] += sat[x * stride + (y - 1)];
							if (x > 0 && y > 0) sat[i] -= sat[(x - 1) * stride + (y - 1)];
						}
					}
				}
				function box(sat, x0, y0, x1, y1) {
					return sat[x1 * stride + y1] - sat[x0 * stride + y1] -
					       sat[x1 * stride + y0] + sat[x0 * stride + y0];
				}
				var valid = null, n = 0, area = width * height;
				for (x = 0; x < nx - width - 1; x++) {
					for (y = 0; y < ny - height - 1; y++) {
						var x1 = x + width, y1 = y + height;
						var cw = box(sw, x, y, x1, y1);
						if (cw <= area / 2) continue;
						var cf = box(sf, x, y, x1, y1);
						if (cf <= 1 || cf >= Math.min(width, height)) continue;
						if (box(sn, x, y, x1, y1) !== 0) continue;
						if (!valid) valid = [];
						valid[n++] = { x: x, y: y };
					}
				}
				return n > 0 ? util.randElem(valid) : null;
			};
		}
		// getSideRoomLocationList is the single biggest generation cost measured: 1.33 M of
		// 1.59 M gs.getTile() calls in one level. For every room size (up to 4x4 = 16 combos)
		// it asks every one of the 1600 tileIndices whether a w x h box fits, and
		// getSideRoomLocation answers that with two .filter() passes over the box -- 2*w*h
		// gs.getTile() calls per box, almost all of which fail the "all cells non-passable and
		// not closed" test on the first cell. One summed-area table over that predicate answers
		// the same question in 4 reads; only boxes that actually pass fall through to the
		// original function (which then does the overlap analysis, unchanged).
		if (typeof featureGenerator !== 'undefined' && featureGenerator && featureGenerator.getSideRoomLocation) {
			var _origSideRoomList = featureGenerator.getSideRoomLocationList;
			var _origSideRoomLoc = featureGenerator.getSideRoomLocation;
			featureGenerator.getSideRoomLocationList = function (specialFeatureType) {
				if (__rf3.useOrigOpenBox)
					return _origSideRoomList.call(this, specialFeatureType);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap, stride = ny + 1;
				var sat = new Int32Array((nx + 1) * stride);
				var passOpen = new Uint8Array(nx * ny);
				var ovGrid = new Uint8Array(nx * ny);
				var x, y, col, t, acc;
				for (x = 0; x < nx; x++) {
					col = tm[x]; acc = 0;
					for (y = 0; y < ny; y++) {
						t = col && col[y];
						if (t && t.type) {
							if (!t.type.passable && !t.isClosed) acc += 1;
							if (!t.isClosed && gs.isPassable(x, y)) passOpen[x * ny + y] = 1;
						}
						sat[(x + 1) * stride + (y + 1)] = acc;
					}
				}
				for (x = 0; x < nx; x++) {
					var base = x * ny;
					for (y = 0; y < ny; y++) {
						if ((x > 0 && passOpen[base - ny + y]) ||
						    (x + 1 < nx && passOpen[base + ny + y]) ||
						    (y > 0 && passOpen[base + y - 1]) ||
						    (y + 1 < ny && passOpen[base + y + 1])) {
							ovGrid[base + y] = 1;
						}
					}
				}
				for (x = 1; x <= nx; x++) {
					for (y = 1; y <= ny; y++)
						sat[x * stride + y] += sat[(x - 1) * stride + y];
				}
				var validList = [], roomLocation, sx, sy, minOv = specialFeatureType.minOverlap;
				var fastSide = !window.__rf3DisableFastGen;
				for (sx = specialFeatureType.minSize; sx <= specialFeatureType.maxSize; sx += 1) {
					for (sy = specialFeatureType.minSize; sy <= specialFeatureType.maxSize; sy += 1) {
						var w = sx, h = sy, want = w * h;
						for (x = 0; x < nx; x++) {
							var x1 = x + w;
							if (x1 > nx) break;
							for (y = 0; y < ny; y++) {
								var y1 = y + h;
								if (y1 > ny) break;
								var sum = sat[x1 * stride + y1] - sat[x * stride + y1] -
								          sat[x1 * stride + y] + sat[x * stride + y];
								if (sum !== want) continue;
								if (!fastSide) {
									roomLocation = _origSideRoomLoc.call(this, { x: x, y: y }, w, h, minOv);
									if (roomLocation) validList.push(roomLocation);
									continue;
								}
								// Inline getSideRoomLocation wall-overlap scan (exact match to feature-generator.js:1171-1219):
								var ovList = null, curOv = null, cnt = 0, bx, by;
								// Upper Wall (bx, y):
								for (bx = x + 1; bx < x + w - 1; bx++) {
									if (ovGrid[bx * ny + y]) {
										if (!curOv) curOv = [];
										curOv.push({ x: bx, y: y });
										cnt++;
									} else {
										if (cnt >= minOv) { if (!ovList) ovList = []; ovList.push(curOv); }
										curOv = null; cnt = 0;
									}
								}
								// Lower Wall (bx, y + h - 1):
								curOv = null; cnt = 0;
								var ly = y + h - 1;
								for (bx = x + 1; bx < x + w - 1; bx++) {
									if (ovGrid[bx * ny + ly]) {
										if (!curOv) curOv = [];
										curOv.push({ x: bx, y: ly });
										cnt++;
									} else {
										if (cnt >= minOv) { if (!ovList) ovList = []; ovList.push(curOv); }
										curOv = null; cnt = 0;
									}
								}
								// Left Wall (x, by):
								curOv = null; cnt = 0;
								var lb = x * ny;
								for (by = y + 1; by < y + h - 1; by++) {
									if (ovGrid[lb + by]) {
										if (!curOv) curOv = [];
										curOv.push({ x: x, y: by });
										cnt++;
									} else {
										if (cnt >= minOv) { if (!ovList) ovList = []; ovList.push(curOv); }
										curOv = null; cnt = 0;
									}
								}
								// Right Wall (x + w - 1, by):
								curOv = null; cnt = 0;
								var rx = x + w - 1, rb = rx * ny;
								for (by = y + 1; by < y + h - 1; by++) {
									if (ovGrid[rb + by]) {
										if (!curOv) curOv = [];
										curOv.push({ x: rx, y: by });
										cnt++;
									} else {
										if (cnt >= minOv) { if (!ovList) ovList = []; ovList.push(curOv); }
										curOv = null; cnt = 0;
									}
								}
								if (ovList) {
									validList.push({
										tileIndex: { x: x, y: y },
										width: w,
										height: h,
										overlapList: ovList
									});
								}
							}
						}
					}
				}
				return validList;
			};
		}
		// M54: SwampGenerator.prototype.createWater -- replace O(N^2) distanceToTile (getAllIndex +
		// filter + sort per passable tile = ~8s x86 / ~60s Vita) with exact 5x5 disk test (dx^2+dy^2 < 6.25).
		// Water.passable === 1, so setting tiles to Water in-place never alters !isPassable for later tiles.
		if (typeof SwampGenerator !== 'undefined' && SwampGenerator && SwampGenerator.prototype &&
		    SwampGenerator.prototype.createWater && !SwampGenerator.prototype.__rf54FastWater) {
			var _origSwampWater = SwampGenerator.prototype.createWater;
			SwampGenerator.prototype.__rf54OrigCreateWater = _origSwampWater;
			SwampGenerator.prototype.createWater = function () {
				if (window.__rf3DisableFastGen) return _origSwampWater.call(this);
				var nx = gs.numTilesX, ny = gs.numTilesY;
				var pass = new Uint8Array(nx * ny);
				var hasImpass = false, x, y;
				for (x = 0; x < nx; x++) {
					for (y = 0; y < ny; y++) {
						if (gs.isPassable(x, y)) pass[x * ny + y] = 1;
						else hasImpass = true;
					}
				}
				if (!hasImpass) return; // distanceToTile returns null; null >= 2.5 is false
				var water = gs.tileTypes.Water;
				var isWater = new Uint8Array(nx * ny);
				for (x = 0; x < nx; x++) {
					for (y = 0; y < ny; y++) {
						if (!pass[x * ny + y]) continue;
						// Check disk dx^2 + dy^2 < 6.25 (|dx|<=2, |dy|<=2, excluding corners |dx|==2 && |dy|==2):
						var ok = true;
						for (var dx = -2; dx <= 2 && ok; dx++) {
							var tx = x + dx;
							if (tx < 0 || tx >= nx) continue;
							var maxDy = (dx === -2 || dx === 2) ? 1 : 2;
							var base = tx * ny;
							for (var dy = -maxDy; dy <= maxDy; dy++) {
								var ty = y + dy;
								if (ty < 0 || ty >= ny) continue;
								if (!pass[base + ty]) { ok = false; break; }
							}
						}
						if (ok) {
							gs.setTileType({ x: x, y: y }, water);
							isWater[x * ny + y] = 1;
						}
					}
				}
				// Pass 2 (src/generator/generator-swamp.js:57-70): flood isolated water tiles (< 2 cardinal water neighbors).
				var tm = gs.tileMap, floodCenters = [];
				for (x = 0; x < nx; x++) {
					var col = tm[x];
					for (y = 0; y < ny; y++) {
						if (col[y].type.name !== 'Water') continue;
						var wn = 0;
						if (x > 0 && tm[x - 1][y].type.name === 'Water') wn++;
						if (x + 1 < nx && tm[x + 1][y].type.name === 'Water') wn++;
						if (y > 0 && col[y - 1].type.name === 'Water') wn++;
						if (y + 1 < ny && col[y + 1].type.name === 'Water') wn++;
						if (wn < 2) floodCenters.push(x, y);
					}
				}
				for (var fi = 0; fi < floodCenters.length; fi += 2) {
					var fx = floodCenters[fi], fy = floodCenters[fi + 1];
					for (var dx2 = -2; dx2 <= 2; dx2++) {
						var rx = fx + dx2;
						if (rx < 0 || rx >= nx) continue;
						var maxDy2 = (dx2 === -2 || dx2 === 2) ? 1 : 2;
						for (var dy2 = -maxDy2; dy2 <= maxDy2; dy2++) {
							var ry = fy + dy2;
							if (ry < 0 || ry >= ny) continue;
							if (gs.isPassable(rx, ry)) gs.setTileType({ x: rx, y: ry }, water);
						}
					}
				}
			};
			SwampGenerator.prototype.__rf54FastWater = true;
		}
		// M54/M95: gs.floodTiletype -- exact BFS for passable open tiles (CaveFloor/Floor), and
		// M95 zero-allocation exact 4-way DFS + fillSpaces for self-blocking liquids (Water/Lava/ToxicWaste).
		if (gs.floodTiletype && !gs.__rf54OrigFloodTiletype) {
			var _origFloodTT = gs.floodTiletype;
			gs.__rf54OrigFloodTiletype = _origFloodTT;
			var _rf95FloodTmp = { x: 0, y: 0 };
			function rf95IsOpenTile(t) {
				if (!t || !t.type || !t.type.passable || t.type.isPit || t.isClosed) return false;
				if (t.object || t.character || t.item) return false;
				if (t.cloud && !t.cloud.isPassable) return false;
				var nm = t.type.name;
				return nm !== 'Water' && nm !== 'Lava' && nm !== 'ToxicWaste';
			}
			gs.floodTiletype = function (tileIndex, tileType, maxDepth) {
				if (window.__rf3DisableFastGen || !tileType || !tileType.passable || tileType.isPit) {
					return _origFloodTT.call(this, tileIndex, tileType, maxDepth);
				}
				var isLiq = (tileType.name === 'Water' || tileType.name === 'Lava' || tileType.name === 'ToxicWaste');
				if (isLiq && window.__rf3DisableM95Opt) {
					return _origFloodTT.call(this, tileIndex, tileType, maxDepth);
				}
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
				if (isLiq) {
					var dfsLiq = function (dx, dy, depth) {
						if (depth > maxDepth) return;
						_rf95FloodTmp.x = dx; _rf95FloodTmp.y = dy;
						gs.setTileType(_rf95FloodTmp, tileType);
						if (depth === maxDepth) return;
						var nd2 = depth + 1;
						if (dx + 1 < nx && rf95IsOpenTile(tm[dx + 1][dy])) dfsLiq(dx + 1, dy, nd2);
						if (dx - 1 >= 0 && rf95IsOpenTile(tm[dx - 1][dy])) dfsLiq(dx - 1, dy, nd2);
						if (dy + 1 < ny && rf95IsOpenTile(tm[dx][dy + 1])) dfsLiq(dx, dy + 1, nd2);
						if (dy - 1 >= 0 && rf95IsOpenTile(tm[dx][dy - 1])) dfsLiq(dx, dy - 1, nd2);
					};
					if (tileIndex.x >= 0 && tileIndex.x < nx && tileIndex.y >= 0 && tileIndex.y < ny) {
						dfsLiq(tileIndex.x, tileIndex.y, 0);
					}
					for (var lx = 0; lx < nx; lx++) {
						var lcol = tm[lx];
						for (var ly = 0; ly < ny; ly++) {
							if (!rf95IsOpenTile(lcol[ly])) continue;
							var lwN = 0, lwwN = 0, nt;
							if (lx + 1 < nx) { nt = tm[lx + 1][ly]; if (nt.type === tileType) { lwN++; lwwN++; } else if (!rf95IsOpenTile(nt)) lwwN++; }
							if (lx - 1 >= 0) { nt = tm[lx - 1][ly]; if (nt.type === tileType) { lwN++; lwwN++; } else if (!rf95IsOpenTile(nt)) lwwN++; }
							if (ly + 1 < ny) { nt = lcol[ly + 1]; if (nt.type === tileType) { lwN++; lwwN++; } else if (!rf95IsOpenTile(nt)) lwwN++; }
							if (ly - 1 >= 0) { nt = lcol[ly - 1]; if (nt.type === tileType) { lwN++; lwwN++; } else if (!rf95IsOpenTile(nt)) lwwN++; }
							if (lwN >= 1 && lwwN >= 3) {
								_rf95FloodTmp.x = lx; _rf95FloodTmp.y = ly;
								gs.setTileType(_rf95FloodTmp, tileType);
							}
						}
					}
					return;
				}
				var vis = new Uint8Array(nx * ny);
				var qx = new Int16Array(nx * ny), qy = new Int16Array(nx * ny), qd = new Int16Array(nx * ny);
				var sx = tileIndex.x, sy = tileIndex.y, head = 0, tail = 0;
				if (sx >= 0 && sx < nx && sy >= 0 && sy < ny) {
					vis[sx * ny + sy] = 1;
					qx[tail] = sx; qy[tail] = sy; qd[tail] = 0; tail++;
				}
				while (head < tail) {
					var cx = qx[head], cy = qy[head], cd = qd[head]; head++;
					if (cd > maxDepth) continue;
					gs.setTileType({ x: cx, y: cy }, tileType);
					if (cd === maxDepth) continue;
					var nd = cd + 1;
					// 4 cardinal neighbors:
					if (cx + 1 < nx && !vis[(cx + 1) * ny + cy] && gs.isIndexOpen(cx + 1, cy)) {
						vis[(cx + 1) * ny + cy] = 1; qx[tail] = cx + 1; qy[tail] = cy; qd[tail] = nd; tail++;
					}
					if (cx - 1 >= 0 && !vis[(cx - 1) * ny + cy] && gs.isIndexOpen(cx - 1, cy)) {
						vis[(cx - 1) * ny + cy] = 1; qx[tail] = cx - 1; qy[tail] = cy; qd[tail] = nd; tail++;
					}
					if (cy + 1 < ny && !vis[cx * ny + (cy + 1)] && gs.isIndexOpen(cx, cy + 1)) {
						vis[cx * ny + (cy + 1)] = 1; qx[tail] = cx; qy[tail] = cy + 1; qd[tail] = nd; tail++;
					}
					if (cy - 1 >= 0 && !vis[cx * ny + (cy - 1)] && gs.isIndexOpen(cx, cy - 1)) {
						vis[cx * ny + (cy - 1)] = 1; qx[tail] = cx; qy[tail] = cy - 1; qd[tail] = nd; tail++;
					}
				}
				// Exact fillSpaces pass (src/level/level-dressing.js:509-545):
				for (var x = 0; x < nx; x++) {
					for (var y = 0; y < ny; y++) {
						if (!gs.isIndexOpen(x, y)) continue;
						var wN = 0, wwN = 0, nb;
						if (x + 1 < nx) { nb = tm[x + 1][y].type; if (nb === tileType) { wN++; wwN++; } else if (!nb.passable) wwN++; }
						if (x - 1 >= 0) { nb = tm[x - 1][y].type; if (nb === tileType) { wN++; wwN++; } else if (!nb.passable) wwN++; }
						if (y + 1 < ny) { nb = tm[x][y + 1].type; if (nb === tileType) { wN++; wwN++; } else if (!nb.passable) wwN++; }
						if (y - 1 >= 0) { nb = tm[x][y - 1].type; if (nb === tileType) { wN++; wwN++; } else if (!nb.passable) wwN++; }
						if (wN >= 1 && wwN >= 3) gs.setTileType({ x: x, y: y }, tileType);
					}
				}
			};
		}
		// M95 (P3): Zero-allocation trimPits, trimDiagonalWalls, trimObjects, dressFloorBorderTiles,
		// and BaseGenerator.prototype.replaceIslands (100% tile, frame, and RNG parity).
		var _rf95GenTmp = { x: 0, y: 0 };
		if (gs.trimPits && !gs.__rf95OrigTrimPits) {
			var _origTrimPits95 = gs.trimPits;
			gs.__rf95OrigTrimPits = _origTrimPits95;
			gs.trimPits = function () {
				if (window.__rf3DisableM95Opt || window.__rf3DisableFastGen || !gs.tileMap || !gs.tileTypes) {
					return _origTrimPits95.apply(this, arguments);
				}
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
				var pitT = gs.tileTypes.Pit, cavePitT = gs.tileTypes.CavePit;
				var floorT = gs.tileTypes.Floor, caveFloorT = gs.tileTypes.CaveFloor;
				var change = true, x, y, col, tt;
				while (change) {
					change = false;
					for (x = 0; x < nx; x++) {
						col = tm[x];
						for (y = 0; y < ny; y++) {
							tt = col[y].type;
							if (tt === pitT) {
								var pe = (x + 1 < nx && tm[x + 1][y].type === pitT);
								var pw = (x - 1 >= 0 && tm[x - 1][y].type === pitT);
								var ps = (y + 1 < ny && col[y + 1].type === pitT);
								var pn = (y - 1 >= 0 && col[y - 1].type === pitT);
								if ((!pe && !pw) || (!ps && !pn)) {
									_rf95GenTmp.x = x; _rf95GenTmp.y = y;
									gs.setTileType(_rf95GenTmp, floorT);
									change = true;
								}
							} else if (tt === cavePitT) {
								var ce = (x + 1 < nx && tm[x + 1][y].type === cavePitT);
								var cw2 = (x - 1 >= 0 && tm[x - 1][y].type === cavePitT);
								var cs = (y + 1 < ny && col[y + 1].type === cavePitT);
								var cn = (y - 1 >= 0 && col[y - 1].type === cavePitT);
								if ((!ce && !cw2) || (!cs && !cn)) {
									_rf95GenTmp.x = x; _rf95GenTmp.y = y;
									gs.setTileType(_rf95GenTmp, caveFloorT);
									change = true;
								}
							}
						}
					}
				}
			};
		}
		if (gs.trimDiagonalWalls && !gs.__rf95OrigTrimDiag) {
			var _origTrimDiag95 = gs.trimDiagonalWalls;
			gs.__rf95OrigTrimDiag = _origTrimDiag95;
			gs.trimDiagonalWalls = function () {
				if (window.__rf3DisableM95Opt || window.__rf3DisableFastGen || !gs.tileMap || !gs.tileTypes) {
					return _origTrimDiag95.apply(this, arguments);
				}
				var nx = gs.numTilesX - 1, ny = gs.numTilesY - 1, tm = gs.tileMap;
				var wallT = gs.tileTypes.Wall, caveWallT = gs.tileTypes.CaveWall;
				var floorT = gs.tileTypes.Floor, caveFloorT = gs.tileTypes.CaveFloor;
				for (var x = 0; x < nx; x++) {
					var col = tm[x], col1 = tm[x + 1];
					for (var y = 0; y < ny; y++) {
						var t00 = col[y].type, t11 = col1[y + 1].type, t10 = col1[y].type, t01 = col[y + 1].type;
						if (!t00.passable && !t11.passable && t10.passable && t01.passable) {
							if (t00 === wallT) {
								_rf95GenTmp.x = x; _rf95GenTmp.y = y;
								gs.setTileType(_rf95GenTmp, floorT);
							} else if (t00 === caveWallT) {
								_rf95GenTmp.x = x; _rf95GenTmp.y = y;
								gs.setTileType(_rf95GenTmp, caveFloorT);
							}
						}
					}
				}
			};
		}
		if (gs.trimObjects && !gs.__rf95OrigTrimObjects) {
			var _origTrimObjs95 = gs.trimObjects;
			gs.__rf95OrigTrimObjects = _origTrimObjs95;
			gs.trimObjects = function () {
				if (window.__rf3DisableM95Opt || window.__rf3DisableFastGen || !gs.tileMap || !gs.tileTypes) {
					return _origTrimObjs95.apply(this, arguments);
				}
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
				var waterT = gs.tileTypes.Water;
				for (var x = 0; x < nx; x++) {
					var col = tm[x];
					for (var y = 0; y < ny; y++) {
						var t = col[y], obj = t.object;
						if (obj && obj.type && obj.type.name === 'LongGrass' && t.type === waterT) {
							gs.destroyObject(obj);
						}
					}
				}
			};
		}
		if (typeof frameSelector !== 'undefined' && frameSelector && frameSelector.dressFloorBorderTiles &&
		    !frameSelector.__rf95OrigDressBorder) {
			var _origDressBorder95 = frameSelector.dressFloorBorderTiles;
			frameSelector.__rf95OrigDressBorder = _origDressBorder95;
			var _rf95SolidLut = new Uint8Array(4096);
			var _rf95WallLut = new Uint8Array(4096);
			frameSelector.dressFloorBorderTiles = function () {
				if (window.__rf3DisableM95Opt || window.__rf3DisableFastGen || !gs.tileMap || !gs.tileTypes) {
					return _origDressBorder95.apply(this, arguments);
				}
				var nx = gs.numTilesX, ny = gs.numTilesY, sz = nx * ny, tm = gs.tileMap;
				if (sz > _rf95SolidLut.length) {
					_rf95SolidLut = new Uint8Array(sz);
					_rf95WallLut = new Uint8Array(sz);
				}
				var solid = _rf95SolidLut, wall = _rf95WallLut, x, y, col, base;
				for (x = 0; x < nx; x++) {
					col = tm[x]; base = x * ny;
					for (y = 0; y < ny; y++) {
						solid[base + y] = col[y].type.passable ? 0 : 1;
					}
				}
				var sAt = function (sx, sy) {
					return (sx < 0 || sx >= nx || sy < 0 || sy >= ny) ? 1 : solid[sx * ny + sy];
				};
				for (x = 0; x < nx; x++) {
					base = x * ny;
					for (y = 0; y < ny; y++) {
						wall[base + y] = (solid[base + y] || (sAt(x + 1, y) && sAt(x - 1, y)) || (sAt(x, y + 1) && sAt(x, y - 1))) ? 1 : 0;
					}
				}
				var wAt = function (wx, wy) {
					return (wx < 0 || wx >= nx || wy < 0 || wy >= ny) ? 1 : wall[wx * ny + wy];
				};
				var floorT = gs.tileTypes.Floor;
				var selFloor = this.selectFrame(floorT);
				var baseFrame;
				for (x = 0; x < nx; x++) {
					col = tm[x];
					for (y = 0; y < ny; y++) {
						var t = col[y];
						if (t.type === floorT && t.type.passable && t.frame === selFloor) {
							baseFrame = t.frame;
							var wL = wAt(x - 1, y), wR = wAt(x + 1, y), wU = wAt(x, y - 1), wD = wAt(x, y + 1);
							if (wL && wU && !wAt(x + 1, y + 1) && !wR && !wD) t.frame = baseFrame + 10;
							else if (wR && wU && !wAt(x - 1, y + 1) && !wL && !wD) t.frame = baseFrame + 11;
							else if (wL && wD && !wAt(x + 1, y - 1) && !wR && !wU) t.frame = baseFrame + 8;
							else if (wR && wD && !wAt(x - 1, y - 1) && !wL && !wU) t.frame = baseFrame + 9;
							else if (wL && !wR && !wD && !wU) t.frame = baseFrame + 7;
							else if (wR && !wL && !wD && !wU) t.frame = baseFrame + 6;
							else if (wU && !wD && !wR && !wL) t.frame = baseFrame + 5;
							else if (wD && !wU && !wR && !wL) t.frame = baseFrame + 4;
						}
						if (t.type === floorT && ((sAt(x + 1, y) && sAt(x - 1, y)) || (sAt(x, y + 1) && sAt(x, y - 1)))) {
							t.frame = baseFrame + 3;
						}
					}
				}
			};
		}
		if (BaseGenerator.prototype.replaceIslands && !BaseGenerator.prototype.__rf95OrigReplaceIslands) {
			var _origReplaceIslands95 = BaseGenerator.prototype.replaceIslands;
			BaseGenerator.prototype.__rf95OrigReplaceIslands = _origReplaceIslands95;
			var _rf95IslVis = new Uint8Array(4096);
			var _rf95IslQx = new Int16Array(4096);
			var _rf95IslQy = new Int16Array(4096);
			BaseGenerator.prototype.replaceIslands = function (area) {
				if (window.__rf3DisableM95Opt || window.__rf3DisableFastGen || !area || !gs.tileMap || !gs.tileTypes) {
					return _origReplaceIslands95.apply(this, arguments);
				}
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
				var limX = (typeof NUM_TILES_X === 'number') ? NUM_TILES_X : nx;
				var limY = (typeof NUM_TILES_Y === 'number') ? NUM_TILES_Y : ny;
				var sx = area.startX < 0 ? 0 : area.startX;
				var sy = area.startY < 0 ? 0 : area.startY;
				var ex = area.endX > nx ? nx : area.endX;
				var ey = area.endY > ny ? ny : area.endY;
				var aw = area.width, ah = area.height;
				if (aw <= 0 || ah <= 0) return;
				var asz = aw * ah;
				if (asz > _rf95IslVis.length) _rf95IslVis = new Uint8Array(asz);
				else _rf95IslVis.fill(0, 0, asz);
				if (nx * ny > _rf95IslQx.length) {
					_rf95IslQx = new Int16Array(nx * ny);
					_rf95IslQy = new Int16Array(nx * ny);
				}
				var vis = _rf95IslVis, qx = _rf95IslQx, qy = _rf95IslQy;
				var wallT = gs.tileTypes.Wall, caveWallT = gs.tileTypes.CaveWall;
				var pitT = gs.tileTypes.Pit, cavePitT = gs.tileTypes.CavePit;
				var isIslWall = function (ix, iy) {
					if (ix < sx || ix >= ex || iy < sy || iy >= ey || ix < 0 || ix >= nx || iy < 0 || iy >= ny) return false;
					var tp = tm[ix][iy].type;
					return tp === wallT || tp === caveWallT;
				};
				for (var x = sx; x < ex; x++) {
					for (var y = sy; y < ey; y++) {
						var mIdx = (x - area.startX) * ah + (y - area.startY);
						if (vis[mIdx] || !isIslWall(x, y)) continue;
						vis[mIdx] = 1;
						var head = 0, tail = 0;
						qx[tail] = x; qy[tail] = y; tail++;
						var bad = false, wallCnt = 0;
						var minX = limX, minY = limY, maxX = 0, maxY = 0;
						while (head < tail) {
							var cx = qx[head], cy = qy[head]; head++;
							var ct = tm[cx][cy];
							if (ct.type === wallT) wallCnt++;
							if (cx === 0 || cy === 0 || cx === limX - 1 || cy === limY - 1 || ct.isClosed) bad = true;
							if (cx < minX) minX = cx;
							if (cy < minY) minY = cy;
							if (cx > maxX) maxX = cx;
							if (cy > maxY) maxY = cy;
							// Exact getIndexInFlood neighbor push order (+x, -x, +y, -y):
							var nx1 = cx + 1;
							if (isIslWall(nx1, cy)) {
								var m1 = (nx1 - area.startX) * ah + (cy - area.startY);
								if (!vis[m1]) { vis[m1] = 1; qx[tail] = nx1; qy[tail] = cy; tail++; }
							}
							var nx2 = cx - 1;
							if (isIslWall(nx2, cy)) {
								var m2 = (nx2 - area.startX) * ah + (cy - area.startY);
								if (!vis[m2]) { vis[m2] = 1; qx[tail] = nx2; qy[tail] = cy; tail++; }
							}
							var ny1 = cy + 1;
							if (isIslWall(cx, ny1)) {
								var m3 = (cx - area.startX) * ah + (ny1 - area.startY);
								if (!vis[m3]) { vis[m3] = 1; qx[tail] = cx; qy[tail] = ny1; tail++; }
							}
							var ny2 = cy - 1;
							if (isIslWall(cx, ny2)) {
								var m4 = (cx - area.startX) * ah + (ny2 - area.startY);
								if (!vis[m4]) { vis[m4] = 1; qx[tail] = cx; qy[tail] = ny2; tail++; }
							}
						}
						if (bad) continue;
						var len = tail, bw = maxX + 1 - minX, bh = maxY + 1 - minY;
						if (len > 16 && len < 100 && bw > 3 && bh > 3 &&
						    (Math.min(bw, bh) / Math.max(bw, bh)) > 0.5 &&
						    len > bw * bh * 0.5 &&
						    util.frac() < 0.25) {
							var outType = (wallCnt > len / 2) ? pitT : cavePitT;
							for (var k = 0; k < len; k++) {
								_rf95GenTmp.x = qx[k]; _rf95GenTmp.y = qy[k];
								gs.setTileType(_rf95GenTmp, outType);
							}
						}
					}
				}
			};
		}
		// M54: BaseGenerator.prototype.placeTileCaveFunc -- flat Uint8Array cellular automata +
		// 2D prefix-sum countWalls + iterative stack flood (exact RNG consumption & output parity).
		if (BaseGenerator.prototype.placeTileCaveFunc && !BaseGenerator.prototype.__rf54OrigPlaceCave) {
			var _origPlaceCave = BaseGenerator.prototype.placeTileCaveFunc;
			BaseGenerator.prototype.__rf54OrigPlaceCave = _origPlaceCave;
			BaseGenerator.prototype.placeTileCaveFunc = function (fromTileIndex, toTileIndex, wallTileType, mask, tileMask) {
				if (window.__rf3DisableFastGen) return _origPlaceCave.apply(this, arguments);
				var aw = toTileIndex.x - fromTileIndex.x, ah = toTileIndex.y - fromTileIndex.y;
				if (aw <= 2 || ah <= 2) return _origPlaceCave.apply(this, arguments);
				var sz = aw * ah, x, y, i;
				// 0=Floor, 1=Wall, 2=SuperFloor, 3=SuperWall
				var cur = new Uint8Array(sz), nxt = new Uint8Array(sz);
				for (x = 0; x < aw; x++) {
					var base = x * ah;
					for (y = 0; y < ah; y++) {
						cur[base + y] = (game.rnd.frac() <= 0.40) ? 1 : 0;
					}
				}
				var mw = aw / 4, mh = ah / 4;
				for (x = 0; x < aw; x++) {
					var mx = Math.floor(x / mw), base = x * ah;
					for (y = 0; y < ah; y++) {
						if (mask[Math.floor(y / mh)][mx]) cur[base + y] = 3;
					}
				}
				if (tileMask) {
					for (x = 0; x < aw; x++) {
						var tcol = tileMask[x], base = x * ah;
						for (y = 0; y < ah; y++) {
							if (tcol[y] === 1) cur[base + y] = 2;
						}
					}
				}
				// SAT over padded grid: out-of-inBounds (border x==0, x==aw-1, y==0, y==ah-1 and outside) counts as 1!
				// Pad by 2 cells on every side -> grid (aw+4) x (ah+4), cell (x,y) maps to (x+2, y+2).
				var pw = aw + 4, ph = ah + 4, pstr = ph + 1;
				var sat = new Int32Array((pw + 1) * pstr);
				function buildWallSat(arr) {
					for (var px = 0; px < pw; px++) {
						var gx = px - 2, acc = 0, rowOff = (px + 1) * pstr;
						var inX = (gx >= 1 && gx < aw - 1);
						var gbase = gx * ah;
						for (var py = 0; py < ph; py++) {
							var gy = py - 2, v = 1;
							if (inX && gy >= 1 && gy < ah - 1) {
								var c = arr[gbase + gy];
								v = (c === 1 || c === 3) ? 1 : 0;
							}
							acc += v;
							sat[rowOff + py + 1] = acc;
						}
					}
					for (var px2 = 1; px2 <= pw; px2++) {
						var r0 = (px2 - 1) * pstr, r1 = px2 * pstr;
						for (var py2 = 1; py2 <= ph; py2++) sat[r1 + py2] += sat[r0 + py2];
					}
				}
				function cw(cx, cy, d) {
					var x0 = cx + 2 - d, y0 = cy + 2 - d, x1 = cx + 2 + d + 1, y1 = cy + 2 + d + 1;
					return sat[x1 * pstr + y1] - sat[x0 * pstr + y1] - sat[x1 * pstr + y0] + sat[x0 * pstr + y0];
				}
				// First 4 iterations (iterateFunc1): exact upstream transition (SuperWall -> Wall on iter 1).
				for (i = 0; i < 4; i++) {
					buildWallSat(cur);
					for (x = 0; x < aw; x++) {
						var base = x * ah;
						for (y = 0; y < ah; y++) {
							var c = cur[base + y];
							if (c === 2) nxt[base + y] = 2;
							else if (c !== 3 && cw(x, y, 1) < 5 && cw(x, y, 2) > 2) nxt[base + y] = 0;
							else nxt[base + y] = 1;
						}
					}
					var tmp = cur; cur = nxt; nxt = tmp;
				}
				// Second 3 iterations (iterateFunc2):
				for (i = 0; i < 3; i++) {
					buildWallSat(cur);
					for (x = 0; x < aw; x++) {
						var base = x * ah;
						for (y = 0; y < ah; y++) {
							var c = cur[base + y];
							if (c === 2) nxt[base + y] = 2;
							else if (c !== 3 && cw(x, y, 1) < 5) nxt[base + y] = 0;
							else nxt[base + y] = 1;
						}
					}
					var tmp2 = cur; cur = nxt; nxt = tmp2;
				}
				// Flood 50 random seeds: exact upstream floodFunc (rejects only Wall, checks inBounds on neighbors).
				var fmap = new Uint8Array(sz);
				var stx = new Int16Array(sz), sty = new Int16Array(sz);
				var success = false, minOpen = aw * ah * 0.40;
				for (i = 0; i < 50; i++) {
					x = util.randInt(0, aw - 1);
					y = util.randInt(0, ah - 1);
					if (cur[x * ah + y] === 1) continue;
					fmap.fill(0);
					var sp = 0, cnt = 0;
					fmap[x * ah + y] = 2;
					stx[sp] = x; sty[sp] = y; sp++;
					while (sp > 0) {
						sp--;
						var fx = stx[sp], fy = sty[sp];
						cnt++;
						var k, nx1, ny1;
						nx1 = fx + 1; if (nx1 >= 1 && nx1 < aw - 1 && fy >= 1 && fy < ah - 1) { k = nx1 * ah + fy; if (!fmap[k] && cur[k] !== 1) { fmap[k] = 2; stx[sp] = nx1; sty[sp] = fy; sp++; } }
						nx1 = fx - 1; if (nx1 >= 1 && nx1 < aw - 1 && fy >= 1 && fy < ah - 1) { k = nx1 * ah + fy; if (!fmap[k] && cur[k] !== 1) { fmap[k] = 2; stx[sp] = nx1; sty[sp] = fy; sp++; } }
						ny1 = fy + 1; if (fx >= 1 && fx < aw - 1 && ny1 >= 1 && ny1 < ah - 1) { k = fx * ah + ny1; if (!fmap[k] && cur[k] !== 1) { fmap[k] = 2; stx[sp] = fx; sty[sp] = ny1; sp++; } }
						ny1 = fy - 1; if (fx >= 1 && fx < aw - 1 && ny1 >= 1 && ny1 < ah - 1) { k = fx * ah + ny1; if (!fmap[k] && cur[k] !== 1) { fmap[k] = 2; stx[sp] = fx; sty[sp] = ny1; sp++; } }
					}
					if (cnt > minOpen) {
						for (var u = 0; u < sz; u++) cur[u] = (fmap[u] === 2) ? 0 : 1;
						success = true;
						break;
					}
				}
				if (!success) return false;
				var caveFloor = gs.tileTypes.CaveFloor;
				for (x = 0; x < aw; x++) {
					var base = x * ah, tcol2 = tileMask ? tileMask[x] : null;
					for (y = 0; y < ah; y++) {
						if (tcol2 && tcol2[y] === 1) continue;
						if (cur[base + y] === 1) gs.setTileType({ x: fromTileIndex.x + x, y: fromTileIndex.y + y }, wallTileType);
						else gs.setTileType({ x: fromTileIndex.x + x, y: fromTileIndex.y + y }, caveFloor);
					}
				}
				return true;
			};
		}
		// M54: frameSelector.dressFloorBorderTiles -- precompute solid/wall bitmaps once.
		if (typeof frameSelector !== 'undefined' && frameSelector && frameSelector.dressFloorBorderTiles &&
		    !frameSelector.__rf54OrigDressFloor) {
			var _origDressFloor = frameSelector.dressFloorBorderTiles;
			frameSelector.__rf54OrigDressFloor = _origDressFloor;
			frameSelector.dressFloorBorderTiles = function () {
				if (window.__rf3DisableFastGen) return _origDressFloor.call(this);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
				var solid = new Uint8Array(nx * ny), wall = new Uint8Array(nx * ny);
				var x, y, t, baseFrame;
				for (x = 0; x < nx; x++) {
					var col = tm[x], b = x * ny;
					for (y = 0; y < ny; y++) {
						t = col && col[y];
						solid[b + y] = (!t || !t.type.passable) ? 1 : 0;
					}
				}
				function isS(ix, iy) { return (ix < 0 || iy < 0 || ix >= nx || iy >= ny) ? 1 : solid[ix * ny + iy]; }
				for (x = 0; x < nx; x++) {
					var b2 = x * ny;
					for (y = 0; y < ny; y++) {
						wall[b2 + y] = (solid[b2 + y] || (isS(x + 1, y) && isS(x - 1, y)) || (isS(x, y + 1) && isS(x, y - 1))) ? 1 : 0;
					}
				}
				function isW(ix, iy) { return (ix < 0 || iy < 0 || ix >= nx || iy >= ny) ? 1 : wall[ix * ny + iy]; }
				var floorType = gs.tileTypes.Floor;
				for (x = 0; x < nx; x++) {
					var col2 = tm[x];
					for (y = 0; y < ny; y++) {
						t = col2[y];
						if (t.type.name === 'Floor') {
							if (t.type.passable && t.frame === this.selectFrame(floorType)) {
								baseFrame = t.frame;
								var wL = isW(x - 1, y), wR = isW(x + 1, y), wU = isW(x, y - 1), wD = isW(x, y + 1);
								if (wL && wU && !isW(x + 1, y + 1) && !wR && !wD) t.frame = baseFrame + 10;
								else if (wR && wU && !isW(x - 1, y + 1) && !wL && !wD) t.frame = baseFrame + 11;
								else if (wL && wD && !isW(x + 1, y - 1) && !wR && !wU) t.frame = baseFrame + 8;
								else if (wR && wD && !isW(x - 1, y - 1) && !wL && !wU) t.frame = baseFrame + 9;
								else if (wL && !wR && !wD && !wU) t.frame = baseFrame + 7;
								else if (wR && !wL && !wD && !wU) t.frame = baseFrame + 6;
								else if (wU && !wD && !wR && !wL) t.frame = baseFrame + 5;
								else if (wD && !wU && !wR && !wL) t.frame = baseFrame + 4;
							}
							if ((isS(x + 1, y) && isS(x - 1, y)) || (isS(x, y + 1) && isS(x, y - 1))) {
								t.frame = baseFrame + 3;
							}
						}
					}
				}
			};
		}
		// frameSelector.matchMask() is asked the same 3x3 neighbourhood up to wallMasks.length
		// times per tile (selectWallFrame/selectPitFrame loop the mask table until one matches),
		// and every call re-evaluated the predicate for all 9 cells -- 18 gs.getTile() per call
		// with the default predicate. ~113k of the 259k remaining getTile() calls in a level were
		// matchMask's. Cache the 9 (inBounds, pred) pairs per (x, y, predicate) and answer each
		// mask from the cache; the early-exit order and the out-of-bounds rules are unchanged.
		if (typeof frameSelector !== 'undefined' && frameSelector && frameSelector.matchMask) {
			var _origMatchMask = frameSelector.matchMask;
			var _mmX = -1, _mmY = -1, _mmP = null, _mmInb = null, _mmVal = null;
			var _mmDefaultPred = function (px, py) {
				var t = gs.getTile(px, py);
				return !!t && (t.type.passable || t.type.name === 'Pit');
			};
			frameSelector.matchMask = function (x, y, bitMask, pred) {
				if (__rf3.useOrigMatchMask)
					return _origMatchMask.call(this, x, y, bitMask, pred);
				var p = pred || _mmDefaultPred;
				if (_mmX !== x || _mmY !== y || _mmP !== p) {
					if (!_mmInb) { _mmInb = new Uint8Array(9); _mmVal = new Uint8Array(9); }
					var i = 0;
					for (var itX = 0; itX < 3; itX++) {
						for (var itY = 0; itY < 3; itY++) {
							var bx = x + itX - 1, by = y + itY - 1;
							var b = gs.isInBounds(bx, by) ? 1 : 0;
							_mmInb[i] = b;
							_mmVal[i] = (b && p(bx, by)) ? 1 : 0;
							i++;
						}
					}
					_mmX = x; _mmY = y; _mmP = p;
				}
				// Original: 1 fails when the cell IS in bounds and satisfies pred; 0 fails when
				// it is out of bounds or fails pred; anything else (frameSelector.X = 'X') is a
				// don't-care and matches both branches' equality tests, i.e. constrains nothing.
				for (var j = 0; j < 9; j++) {
					var mv = bitMask[j % 3][(j / 3) | 0];
					if (mv === 1) { if (_mmInb[j] && _mmVal[j]) return false; }
					else if (mv === 0) { if (!_mmInb[j] || !_mmVal[j]) return false; }
				}
				return true;
			};
			frameSelector.__rf3OrigMatchMask = _origMatchMask;
		// SELECT WALL/PIT FRAME: mask-table scan -> 512-entry lookup.
		// matchMask() only ever looks at one thing per cell: whether (isInBounds && pred) holds.
		// Out-of-bounds and in-bounds-but-fails-pred are indistinguishable to it (both fail a 0
		// cell and pass a 1 cell), so a mask's verdict depends solely on the 9-bit signature of
		// the neighbourhood. The original loops all 58 wallMasks/pitMasks per tile and keeps the
		// LAST match, so the whole scan collapses to one table lookup per tile: 59 matchMask
		// calls (531 pred evaluations) become 9. Measured 464 ms of a 1330 ms generation.
		if (typeof frameSelector !== 'undefined' && frameSelector && frameSelector.selectWallFrame) {
			// M89: Fix 2-slot LUT cache (previously only 1 slot was cached so levels with both walls and
			// pits thrashed and rebuilt the 512x58 table hundreds of times per floor = ~800ms desktop / ~6s Vita!).
			var _rfLut = null, _rfLutRef = null, _rfLut2 = null, _rfLutRef2 = null;
			function rfLut(masks) {
				if (_rfLut && _rfLutRef === masks)
					return _rfLut;
				if (_rfLut2 && _rfLutRef2 === masks)
					return _rfLut2;
				var lut = new Int16Array(512), s, i, j, ok, mv, bit;
				for (s = 0; s < 512; s++)
					lut[s] = -1;
				for (i = 0; i < masks.length; i++) {
					for (s = 0; s < 512; s++) {
						ok = true;
						for (j = 0; j < 9; j++) {
							mv = masks[i].mask[j % 3][(j / 3) | 0];
							bit = (s >> j) & 1;
							if (mv === 1) { if (bit) { ok = false; break; } }
							else if (mv === 0) { if (!bit) { ok = false; break; } }
						}
						if (ok)
							lut[s] = masks[i].offset;   // later entries overwrite: keep LAST match
					}
				}
				if (!_rfLutRef) { _rfLut = lut; _rfLutRef = masks; }
				else { _rfLut2 = lut; _rfLutRef2 = masks; }
				return lut;
			}
			// cell j is (itX*3 + itY) with x + itX - 1, y + itY - 1 -- same order as matchMask's loop
			function rfSig(x, y, pred) {
				var sig = 0, j, bx, by;
				for (j = 0; j < 9; j++) {
					bx = x + ((j / 3) | 0) - 1;
					by = y + (j % 3) - 1;
					if (gs.isInBounds(bx, by) && pred(bx, by))
						sig |= (1 << j);
				}
				return sig;
			}
			var _origSelectWall = frameSelector.selectWallFrame;
			var _origSelectPit = frameSelector.selectPitFrame;
			var _rfWallPred = function (bx, by) {
				var t = gs.getTile(bx, by);
				return !!(t && (t.type.passable || t.type.name === 'Pit'));
			};
			var _rfPitPred = function (bx, by) {
				var t = gs.getTile(bx, by);
				return !!(t && !gs.isPit(bx, by) && t.type.name !== 'Bridge' && t.type.name !== 'HalfWall');
			};
			frameSelector.selectWallFrame = function (x, y) {
				if (__rf3.useOrigSelectFrame)
					return _origSelectWall.call(this, x, y);
				var tile = gs.getTile(x, y), frame = tile.frame, sig, off;
				if (!gs.isBaseTileFrame(frame))
					return;
				sig = rfSig(x, y, _rfWallPred);
				if (sig !== 0) {                 // the all-1s probe fails iff some cell satisfies pred
					off = rfLut(this.wallMasks)[sig];
					if (off >= 0)
						frame = tile.frame + off;
				}
				tile.frame = frame;
			};
			frameSelector.selectPitFrame = function (x, y) {
				if (__rf3.useOrigSelectFrame)
					return _origSelectPit.call(this, x, y);
				var baseFrame = this.selectFrame(gs.getTile(x, y).type), sig, off;
				sig = rfSig(x, y, _rfPitPred);
				if (sig !== 0) {
					off = rfLut(this.pitMasks)[sig];
					if (off >= 0)
						baseFrame = baseFrame + off;
				}
				gs.getTile(x, y).frame = baseFrame;
			};
			frameSelector.__rf3OrigSelectWall = _origSelectWall;
			frameSelector.__rf3OrigSelectPit = _origSelectPit;
			// M89: Fast setAlternateTileFrames using precomputed flat wallPred/pitPred grids + 512-entry LUTs
			// + O(1) base-frame hash, preserving exact (x, y) PRNG consumption and object frame updates.
			if (frameSelector.setAlternateTileFrames && !frameSelector.__rf89OrigSetAltFrames) {
				var _origSetAlt = frameSelector.setAlternateTileFrames;
				frameSelector.__rf89OrigSetAltFrames = _origSetAlt;
				var _rf89BaseMap = null, _rf89BaseLen = -1;
				frameSelector.setAlternateTileFrames = function (startX, startY, endX, endY) {
					if (window.__rf3DisableFastGen || window.__rf3DisableGenFast || __rf3.useOrigSelectFrame)
						return _origSetAlt.call(this, startX, startY, endX, endY);
					var sx = startX || 0, sy = startY || 0;
					var nx = gs.numTilesX, ny = gs.numTilesY;
					var ex = endX || nx, ey = endY || ny;
					if (sx < 0) sx = 0; if (sy < 0) sy = 0;
					if (ex > nx) ex = nx; if (ey > ny) ey = ny;
					var tm = gs.tileMap, ztf = gs.zoneType().tileFrames;
					var wallT = gs.tileTypes.Wall, caveWallT = gs.tileTypes.CaveWall;
					var pitT = gs.tileTypes.Pit, cavePitT = gs.tileTypes.CavePit;
					var wLut = rfLut(this.wallMasks), pLut = rfLut(this.pitMasks);
					var tsList = gs.tilesetList;
					if (tsList && tsList.length !== _rf89BaseLen) {
						_rf89BaseMap = Object.create(null);
						for (var bi = 0; bi < tsList.length; bi++) _rf89BaseMap[tsList[bi].base] = 1;
						_rf89BaseLen = tsList.length;
					}
					var bx0 = sx > 0 ? sx - 1 : 0, by0 = sy > 0 ? sy - 1 : 0;
					var bx1 = ex < nx ? ex + 1 : nx, by1 = ey < ny ? ey + 1 : ny;
					var wp = new Uint8Array(nx * ny), pp = new Uint8Array(nx * ny);
					var x, y, col, t, tt, tn;
					for (x = bx0; x < bx1; x++) {
						col = tm[x]; var base = x * ny;
						for (y = by0; y < by1; y++) {
							t = col[y]; tt = t.type; tn = tt.name;
							if (tt.passable || tn === 'Pit') wp[base + y] = 1;
							if (!tt.isPit && tn !== 'Bridge' && tn !== 'HalfWall') pp[base + y] = 1;
						}
					}
					for (x = sx; x < ex; x++) {
						col = tm[x];
						var hasL = x > 0, hasR = x + 1 < nx;
						var bL = (x - 1) * ny, bC = x * ny, bR = (x + 1) * ny;
						for (y = sy; y < ey; y++) {
							t = col[y]; tt = t.type; tn = tt.name;
							var hasU = y > 0, hasD = y + 1 < ny;
							if (tt === wallT || tt === caveWallT) {
								if (!_rf89BaseMap ? gs.isBaseTileFrame(t.frame) : _rf89BaseMap[t.frame]) {
									var wsig = 0;
									if (hasL) {
										if (hasU && wp[bL + y - 1]) wsig |= 1;
										if (wp[bL + y]) wsig |= 2;
										if (hasD && wp[bL + y + 1]) wsig |= 4;
									}
									if (hasU && wp[bC + y - 1]) wsig |= 8;
									if (wp[bC + y]) wsig |= 16;
									if (hasD && wp[bC + y + 1]) wsig |= 32;
									if (hasR) {
										if (hasU && wp[bR + y - 1]) wsig |= 64;
										if (wp[bR + y]) wsig |= 128;
										if (hasD && wp[bR + y + 1]) wsig |= 256;
									}
									if (wsig !== 0) {
										var woff = wLut[wsig];
										if (woff >= 0) t.frame = t.frame + woff;
									}
								}
							}
							if (tt === pitT || tt === cavePitT) {
								var pfBase = ztf[tn] ? ztf[tn].base : tt.frame;
								var psig = 0;
								if (hasL) {
									if (hasU && pp[bL + y - 1]) psig |= 1;
									if (pp[bL + y]) psig |= 2;
									if (hasD && pp[bL + y + 1]) psig |= 4;
								}
								if (hasU && pp[bC + y - 1]) psig |= 8;
								if (pp[bC + y]) psig |= 16;
								if (hasD && pp[bC + y + 1]) psig |= 32;
								if (hasR) {
									if (hasU && pp[bR + y - 1]) psig |= 64;
									if (pp[bR + y]) psig |= 128;
									if (hasD && pp[bR + y + 1]) psig |= 256;
								}
								if (psig !== 0) {
									var poff = pLut[psig];
									if (poff >= 0) pfBase = pfBase + poff;
								}
								t.frame = pfBase;
							}
							var zEntry = ztf[tn];
							var selBase = zEntry ? zEntry.base : tt.frame;
							if (t.frame === selBase && zEntry && zEntry.alternate && util.frac() <= 0.30) {
								t.frame = util.randElem(zEntry.alternate);
							}
							if (isNaN(t.frame)) {
								throw 'frame was set to NaN';
							}
							var ob = t.object;
							if (ob && ztf[ob.type.name]) {
								ob.sprite.frame = ztf[ob.type.name].base;
							}
						}
					}
				};
			}
			// M89: Zero-allocation setWaterTileFrames (eliminates getIndexInBox + inArray allocations).
			if (frameSelector.setWaterTileFrames && !frameSelector.__rf89OrigSetWater) {
				var _origSetWater = frameSelector.setWaterTileFrames;
				frameSelector.__rf89OrigSetWater = _origSetWater;
				frameSelector.setWaterTileFrames = function (startX, startY, endX, endY) {
					if (window.__rf3DisableFastGen || window.__rf3DisableGenFast)
						return _origSetWater.call(this, startX, startY, endX, endY);
					var sx = startX || 0, sy = startY || 0;
					var nx = gs.numTilesX, ny = gs.numTilesY;
					var ex = endX || nx, ey = endY || ny;
					if (sx < 0) sx = 0; if (sy < 0) sy = 0;
					if (ex > nx) ex = nx; if (ey > ny) ey = ny;
					var tm = gs.tileMap, ztf = gs.zoneType().tileFrames;
					function isFl(ix, iy) {
						if (ix < 0 || iy < 0 || ix >= nx || iy >= ny) return true;
						var n = tm[ix][iy].type.name;
						return n === 'Floor' || n === 'Wall' || n === 'Pit';
					}
					function isCv(ix, iy) {
						if (ix < 0 || iy < 0 || ix >= nx || iy >= ny) return true;
						var n = tm[ix][iy].type.name;
						return n === 'CaveFloor' || n === 'CavePit' || n === 'CaveWall';
					}
					for (var x = sx; x < ex; x++) {
						var col = tm[x];
						for (var y = sy; y < ey; y++) {
							var t = col[y], tn = t.type.name;
							if (tn !== 'Water' && tn !== 'Lava' && tn !== 'ToxicWaste') continue;
							var baseFrame = (t.frame === 1280) ? (ztf[tn] ? ztf[tn].base : t.type.frame) : t.frame;
							var offset = 0;
							var fL = isFl(x - 1, y), fR = isFl(x + 1, y), fU = isFl(x, y - 1), fD = isFl(x, y + 1);
							if (fL && fR && fU) offset = 13;
							else if (fL && fR && fD) offset = 14;
							else if (fU && fD && fL) offset = 11;
							else if (fU && fD && fR) offset = 12;
							else if (fL && fR) offset = 10;
							else if (fU && fD) offset = 9;
							else if (fL && fU) offset = 5;
							else if (fR && fU) offset = 6;
							else if (fL && fD) offset = 7;
							else if (fR && fD) offset = 8;
							else if (fL) offset = 3;
							else if (fR) offset = 4;
							else if (fU) offset = 1;
							else if (fD) offset = 2;
							var cL = isCv(x - 1, y), cR = isCv(x + 1, y), cU = isCv(x, y - 1), cD = isCv(x, y + 1);
							if (cL && cR && cU) offset = 45;
							else if (cL && cR && cD) offset = 46;
							else if (cU && cD && cL) offset = 43;
							else if (cU && cD && cR) offset = 44;
							else if (cL && cR) offset = 42;
							else if (cU && cD) offset = 41;
							else if (cL && cU) offset = 37;
							else if (cR && cU) offset = 38;
							else if (cL && cD) offset = 39;
							else if (cR && cD) offset = 40;
							else if (cL) offset = 35;
							else if (cR) offset = 36;
							else if (cU) offset = 33;
							else if (cD) offset = 34;
							t.frame = baseFrame + offset;
						}
					}
				};
			}
		}
		}
		// M89: Cave2Generator.prototype.placeTileCaveFunc SAT + 1D Uint8Array + iterative stack flood.
		// Cave2Generator overrode BaseGenerator.placeTileCaveFunc (bypassing M54's SAT fast path), costing
		// up to 1.5s/floor on TheUnderGrove/TheSwamp/TheCore. Exact initialWeight=0.35, iterateFunc1 preservation
		// of oldMap[x][y], 50-seed PRNG parity, and unconditional writeback to gs.tileMap.
		if (typeof Cave2Generator !== 'undefined' && Cave2Generator && Cave2Generator.prototype &&
		    Cave2Generator.prototype.placeTileCaveFunc && !Cave2Generator.prototype.__rf89OrigPlaceCave2) {
			var _origPlaceCave2 = Cave2Generator.prototype.placeTileCaveFunc;
			Cave2Generator.prototype.__rf89OrigPlaceCave2 = _origPlaceCave2;
			Cave2Generator.prototype.placeTileCaveFunc = function (fromTileIndex, toTileIndex, wallTileType, mask, tileMask) {
				if (window.__rf3DisableFastGen || window.__rf3DisableGenFast)
					return _origPlaceCave2.apply(this, arguments);
				var aw = toTileIndex.x - fromTileIndex.x, ah = toTileIndex.y - fromTileIndex.y;
				if (aw <= 2 || ah <= 2) return _origPlaceCave2.apply(this, arguments);
				var sz = aw * ah, x, y, i;
				// 0=Floor, 1=Wall, 2=SuperFloor, 3=SuperWall
				var cur = new Uint8Array(sz), nxt = new Uint8Array(sz);
				for (x = 0; x < aw; x++) {
					var base = x * ah;
					for (y = 0; y < ah; y++) {
						cur[base + y] = (game.rnd.frac() <= 0.35) ? 1 : 0;
					}
				}
				var mw = aw / 4, mh = ah / 4;
				for (x = 0; x < aw; x++) {
					var mx = Math.floor(x / mw), base = x * ah;
					for (y = 0; y < ah; y++) {
						if (mask[Math.floor(y / mh)][mx]) cur[base + y] = 3;
					}
				}
				if (tileMask) {
					for (x = 0; x < aw; x++) {
						var tcol = tileMask[x], base = x * ah;
						for (y = 0; y < ah; y++) {
							if (tcol[y] === 1) cur[base + y] = 2;
						}
					}
				}
				var pw = aw + 4, ph = ah + 4, pstr = ph + 1;
				var sat = new Int32Array((pw + 1) * pstr);
				function buildWallSat2(arr) {
					for (var px = 0; px < pw; px++) {
						var gx = px - 2, acc = 0, rowOff = (px + 1) * pstr;
						var inX = (gx >= 1 && gx < aw - 1);
						var gbase = gx * ah;
						for (var py = 0; py < ph; py++) {
							var gy = py - 2, v = 1;
							if (inX && gy >= 1 && gy < ah - 1) {
								var c = arr[gbase + gy];
								v = (c === 1 || c === 3) ? 1 : 0;
							}
							acc += v;
							sat[rowOff + py + 1] = acc;
						}
					}
					for (var px2 = 1; px2 <= pw; px2++) {
						var r0 = (px2 - 1) * pstr, r1 = px2 * pstr;
						for (var py2 = 1; py2 <= ph; py2++) sat[r1 + py2] += sat[r0 + py2];
					}
				}
				function cw2(cx, cy, d) {
					var x0 = cx + 2 - d, y0 = cy + 2 - d, x1 = cx + 2 + d + 1, y1 = cy + 2 + d + 1;
					return sat[x1 * pstr + y1] - sat[x0 * pstr + y1] - sat[x1 * pstr + y0] + sat[x0 * pstr + y0];
				}
				// First 4 iterations (Cave2 iterateFunc1): preserves oldMap[x][y] when neither >=5 nor <=2!
				for (i = 0; i < 4; i++) {
					buildWallSat2(cur);
					for (x = 0; x < aw; x++) {
						var base = x * ah;
						for (y = 0; y < ah; y++) {
							var c = cur[base + y];
							if (c === 2) nxt[base + y] = 2;
							else if (cw2(x, y, 1) >= 5 || cw2(x, y, 2) <= 2) nxt[base + y] = 1;
							else nxt[base + y] = c;
						}
					}
					var tmp = cur; cur = nxt; nxt = tmp;
				}
				// Second 3 iterations (Cave2 iterateFunc2):
				for (i = 0; i < 3; i++) {
					buildWallSat2(cur);
					for (x = 0; x < aw; x++) {
						var base = x * ah;
						for (y = 0; y < ah; y++) {
							var c = cur[base + y];
							if (c === 2) nxt[base + y] = 2;
							else if (cw2(x, y, 1) < 5 && c !== 3) nxt[base + y] = 0;
							else nxt[base + y] = 1;
						}
					}
					var tmp2 = cur; cur = nxt; nxt = tmp2;
				}
				// Flood 50 random seeds:
				var fmap = new Uint8Array(sz);
				var stx = new Int16Array(sz), sty = new Int16Array(sz);
				var success = false, minOpen = aw * ah * 0.40;
				for (i = 0; i < 50; i++) {
					x = util.randInt(0, aw - 1);
					y = util.randInt(0, ah - 1);
					if (cur[x * ah + y] === 1) continue;
					fmap.fill(0);
					var sp = 0, cnt = 0;
					fmap[x * ah + y] = 2;
					stx[sp] = x; sty[sp] = y; sp++;
					while (sp > 0) {
						sp--;
						var fx = stx[sp], fy = sty[sp];
						cnt++;
						var k, nx1, ny1;
						nx1 = fx + 1; if (nx1 >= 1 && nx1 < aw - 1 && fy >= 1 && fy < ah - 1) { k = nx1 * ah + fy; if (!fmap[k] && cur[k] !== 1) { fmap[k] = 2; stx[sp] = nx1; sty[sp] = fy; sp++; } }
						nx1 = fx - 1; if (nx1 >= 1 && nx1 < aw - 1 && fy >= 1 && fy < ah - 1) { k = nx1 * ah + fy; if (!fmap[k] && cur[k] !== 1) { fmap[k] = 2; stx[sp] = nx1; sty[sp] = fy; sp++; } }
						ny1 = fy + 1; if (fx >= 1 && fx < aw - 1 && ny1 >= 1 && ny1 < ah - 1) { k = fx * ah + ny1; if (!fmap[k] && cur[k] !== 1) { fmap[k] = 2; stx[sp] = fx; sty[sp] = ny1; sp++; } }
						ny1 = fy - 1; if (fx >= 1 && fx < aw - 1 && ny1 >= 1 && ny1 < ah - 1) { k = fx * ah + ny1; if (!fmap[k] && cur[k] !== 1) { fmap[k] = 2; stx[sp] = fx; sty[sp] = ny1; sp++; } }
					}
					if (cnt > minOpen) {
						for (var u = 0; u < sz; u++) cur[u] = (fmap[u] === 2) ? 0 : 1;
						success = true;
						break;
					}
				}
				// Exact upstream behavior: copy areaMap back to tileMap unconditionally before returning success.
				var caveFloor = gs.tileTypes.CaveFloor;
				for (x = 0; x < aw; x++) {
					var base = x * ah, tcol2 = tileMask ? tileMask[x] : null;
					for (y = 0; y < ah; y++) {
						if (tcol2 && tcol2[y] === 1) continue;
						if (cur[base + y] === 1) gs.setTileType({ x: fromTileIndex.x + x, y: fromTileIndex.y + y }, wallTileType);
						else gs.setTileType({ x: fromTileIndex.x + x, y: fromTileIndex.y + y }, caveFloor);
					}
				}
				return success;
			};
		}
		// M89: Zero-alloc BaseGenerator.trimWalls (early exit on 0 changes), cleanAreaTiles,
		// levelVerification.isConnected (O(V) flat BFS), gs.trimDoors, gs.placeWallDressing, gs.trimHazards.
		var _rf89TrimBuf = new Int32Array(16384);
		if (BaseGenerator.prototype.trimWalls && !BaseGenerator.prototype.__rf89OrigTrimWalls) {
			var _origTrimWalls = BaseGenerator.prototype.trimWalls;
			BaseGenerator.prototype.__rf89OrigTrimWalls = _origTrimWalls;
			BaseGenerator.prototype.trimWalls = function () {
				if (window.__rf3DisableFastGen || window.__rf3DisableGenFast)
					return _origTrimWalls.call(this);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
				var floorType = gs.tileTypes.Floor;
				if (nx * ny > _rf89TrimBuf.length) _rf89TrimBuf = new Int32Array(nx * ny);
				for (var pass = 0; pass < 10; pass++) {
					var cnt = 0;
					for (var x = 0; x < nx; x++) {
						var col = tm[x];
						for (var y = 0; y < ny; y++) {
							var t = col[y];
							if (t.type.name !== 'Wall' || t.isClosed || t.isSolidWall) continue;
							var pn = 0;
							if (x > 0 && gs.isPassable(x - 1, y)) pn++;
							if (x + 1 < nx && gs.isPassable(x + 1, y)) pn++;
							if (y > 0 && gs.isPassable(x, y - 1)) pn++;
							if (y + 1 < ny && gs.isPassable(x, y + 1)) pn++;
							if (pn >= 3) _rf89TrimBuf[cnt++] = (x << 12) | y;
						}
					}
					if (cnt === 0) break;
					for (var ci = 0; ci < cnt; ci++) {
						var k = _rf89TrimBuf[ci];
						gs.setTileType({ x: k >> 12, y: k & 4095 }, floorType);
					}
				}
			};
		}
		if (BaseGenerator.prototype.cleanAreaTiles && !BaseGenerator.prototype.__rf89OrigCleanArea) {
			var _origCleanArea = BaseGenerator.prototype.cleanAreaTiles;
			BaseGenerator.prototype.__rf89OrigCleanArea = _origCleanArea;
			BaseGenerator.prototype.cleanAreaTiles = function () {
				if (window.__rf3DisableFastGen || window.__rf3DisableGenFast)
					return _origCleanArea.call(this);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
				var cf = gs.tileTypes.CaveFloor, cw = gs.tileTypes.CaveWall;
				for (var x = 0; x < nx; x++) {
					var col = tm[x];
					for (var y = 0; y < ny; y++) {
						var t = col[y], a = t.area;
						if (!a || a.type !== 'Cave') continue;
						var tn = t.type.name;
						if (tn === 'Floor') gs.setTileType({ x: x, y: y }, cf);
						else if (tn === 'Wall') gs.setTileType({ x: x, y: y }, cw);
					}
				}
			};
		}
		if (typeof levelVerification !== 'undefined' && levelVerification && levelVerification.isConnected &&
		    !levelVerification.__rf89OrigIsConnected) {
			var _origIsConnected = levelVerification.isConnected;
			levelVerification.__rf89OrigIsConnected = _origIsConnected;
			var _rf89ConnDX = [1, -1, 0, 0, -1, -1, 1, 1];
			var _rf89ConnDY = [0, 0, 1, -1, -1, 1, -1, 1];
			levelVerification.isConnected = function () {
				if (window.__rf3DisableFastGen || window.__rf3DisableGenFast)
					return _origIsConnected.call(this);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap, sz = nx * ny;
				// Preserve exact upstream PRNG draw from gs.getPassableIndexInBox(0, 0, nx, ny):
				var start = gs.getPassableIndexInBox(0, 0, nx, ny);
				var walk = new Uint8Array(sz);
				var dwl = gs.dropWallList;
				if (dwl) {
					for (var di = 0; di < dwl.length; di++) {
						var dl = dwl[di];
						if (!dl) continue;
						for (var dj = 0; dj < dl.length; dj++) {
							var dp = dl[dj];
							if (dp && dp.x >= 0 && dp.y >= 0 && dp.x < nx && dp.y < ny)
								walk[dp.x * ny + dp.y] = 1;
						}
					}
				}
				var total = 0;
				for (var x = 0; x < nx; x++) {
					var col = tm[x], base = x * ny;
					for (var y = 0; y < ny; y++) {
						var idx = base + y;
						if (walk[idx]) { total++; continue; }
						var t = col[y], obj = t.object;
						var ok = (t.type.passable && !(obj && !obj.isPassable())) ||
						         (obj && typeof obj.isDoor === 'function' && obj.isDoor());
						if (ok) { walk[idx] = 1; total++; }
					}
				}
				if (!start) return total === 0;
				var vis = new Uint8Array(sz);
				var qx = new Int16Array(sz), qy = new Int16Array(sz), qd = new Int16Array(sz);
				var head = 0, tail = 0, reached = 0;
				if (start.x >= 0 && start.y >= 0 && start.x < nx && start.y < ny) {
					vis[start.x * ny + start.y] = 1;
					qx[tail] = start.x; qy[tail] = start.y; qd[tail] = 0; tail++;
				}
				while (head < tail) {
					var cx = qx[head], cy = qy[head], cd = qd[head]; head++;
					reached++;
					if (cd < 1000) {
						var nd = cd + 1;
						for (var k = 0; k < 8; k++) {
							var tx = cx + _rf89ConnDX[k], ty = cy + _rf89ConnDY[k];
							if (tx < 0 || ty < 0 || tx >= nx || ty >= ny) continue;
							var flat = tx * ny + ty;
							if (!vis[flat] && walk[flat]) {
								vis[flat] = 1;
								qx[tail] = tx; qy[tail] = ty; qd[tail] = nd; tail++;
							}
						}
					}
				}
				if (reached !== total) {
					for (var ux = 0; ux < nx; ux++) {
						var ucol = tm[ux], ubase = ux * ny;
						for (var uy = 0; uy < ny; uy++) {
							var uf = ubase + uy;
							if (walk[uf] && !vis[uf]) ucol[uy].color = '#ff0000';
						}
					}
					return false;
				}
				return true;
			};
		}
		if (gs.trimDoors && !gs.__rf89OrigTrimDoors) {
			var _origTrimDoors = gs.trimDoors;
			gs.__rf89OrigTrimDoors = _origTrimDoors;
			gs.trimDoors = function () {
				if (window.__rf3DisableFastGen || window.__rf3DisableGenFast)
					return _origTrimDoors.call(this);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
				var ex = nx - 1, ey = ny - 1;
				for (var x = 1; x < ex; x++) {
					var colL = tm[x - 1], col = tm[x], colR = tm[x + 1];
					for (var y = 1; y < ey; y++) {
						var t = col[y], a = t.area;
						if ((!a || a.isVault === false) && gs.isPassable(x, y)) {
							var oR = colR[y].object, oL = colL[y].object;
							if (oR && oR.type.name === 'Door' && oL && oL.type.name === 'Door') {
								gs.destroyObject(oR);
								gs.destroyObject(oL);
							}
						}
						if ((!a || a.isVault === false) && gs.isPassable(x, y)) {
							var oD = col[y + 1].object, oU = col[y - 1].object;
							if (oD && oD.type.name === 'Door' && oU && oU.type.name === 'Door') {
								gs.destroyObject(oD);
								gs.destroyObject(oU);
							}
						}
						var ob = t.object;
						if (ob && ob.type.name === 'Door') {
							var imp = 0;
							if (!gs.isPassable(x - 1, y)) imp++;
							if (!gs.isPassable(x + 1, y)) imp++;
							if (!gs.isPassable(x, y - 1)) imp++;
							if (!gs.isPassable(x, y + 1)) imp++;
							if (imp <= 1) gs.destroyObject(ob);
						}
					}
				}
			};
		}
		if (gs.placeWallDressing && !gs.__rf89OrigWallDressing) {
			var _origWallDressing = gs.placeWallDressing;
			gs.__rf89OrigWallDressing = _origWallDressing;
			gs.placeWallDressing = function () {
				if (window.__rf3DisableFastGen || window.__rf3DisableGenFast)
					return _origWallDressing.call(this);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
				if (nx * ny > _rf89TrimBuf.length) _rf89TrimBuf = new Int32Array(nx * ny);
				// Torches (exact x-outer y-inner PRNG order):
				var cnt = 0;
				for (var x = 0; x < nx; x += 2) {
					var col = tm[x];
					for (var y = 0; y < ny - 1; y++) {
						var t = col[y], tn = t.type.name;
						if ((tn === 'Wall' || tn === 'CaveWall') && !t.object &&
						    gs.isPassable(x, y + 1) && util.frac() < 0.50) {
							_rf89TrimBuf[cnt++] = (x << 12) | y;
						}
					}
				}
				for (var ti = 0; ti < cnt; ti++) {
					var tk = _rf89TrimBuf[ti];
					gs.createObject({ x: tk >> 12, y: tk & 4095 }, 'Torch');
				}
				// Wall Flags:
				if (this.zoneType().spawnWallFlags && util.frac() < 0.5) {
					cnt = 0;
					for (var fx = 1; fx < nx; fx += 2) {
						var fcol = tm[fx];
						for (var fy = 0; fy < ny - 1; fy++) {
							var ft = fcol[fy];
							if (ft.type.name === 'Wall' && !ft.object &&
							    gs.isPassable(fx, fy + 1) && util.frac() < 0.10) {
								_rf89TrimBuf[cnt++] = (fx << 12) | fy;
							}
						}
					}
					for (var fi = 0; fi < cnt; fi++) {
						var fk = _rf89TrimBuf[fi];
						gs.createObject({ x: fk >> 12, y: fk & 4095 }, 'WallFlag');
					}
				}
			};
		}
		if (gs.trimHazards && !gs.__rf89OrigTrimHazards) {
			var _origTrimHazards = gs.trimHazards;
			gs.__rf89OrigTrimHazards = _origTrimHazards;
			gs.trimHazards = function () {
				if (window.__rf3DisableFastGen || window.__rf3DisableGenFast)
					return _origTrimHazards.call(this);
				var nx = gs.numTilesX, ny = gs.numTilesY, tm = gs.tileMap;
				var cf = gs.tileTypes.CaveFloor;
				for (var x = 0; x < nx; x++) {
					var col = tm[x];
					for (var y = 0; y < ny; y++) {
						var t = col[y];
						if (t.type.name !== 'Lava') continue;
						if ((x > 0 && tm[x - 1][y].type.name === 'CaveWall') ||
						    (x + 1 < nx && tm[x + 1][y].type.name === 'CaveWall') ||
						    (y > 0 && col[y - 1].type.name === 'CaveWall') ||
						    (y + 1 < ny && col[y + 1].type.name === 'CaveWall')) {
							this.setTileType({ x: x, y: y }, cf);
							if (t.character && t.character.type.spawnInLava) t.character.destroy();
						}
					}
				}
				for (var x2 = 0; x2 < nx; x2++) {
					var col2 = tm[x2];
					for (var y2 = 0; y2 < ny; y2++) {
						if (col2[y2].type.name !== 'Lava') continue;
						var hasLava = (x2 > 0 && tm[x2 - 1][y2].type.name === 'Lava') ||
						              (x2 + 1 < nx && tm[x2 + 1][y2].type.name === 'Lava') ||
						              (y2 > 0 && col2[y2 - 1].type.name === 'Lava') ||
						              (y2 + 1 < ny && col2[y2 + 1].type.name === 'Lava');
						if (!hasLava) this.setTileType({ x: x2, y: y2 }, cf);
					}
				}
			};
		}
		return true;
	}
	installGeneratorFastPaths();
	if (!installGeneratorFastPaths()) {
		var _genTimer = setInterval(function () { if (installGeneratorFastPaths()) clearInterval(_genTimer); }, 0);
	}

	// ---------------------------------------------------------------- performance patches
	// The game calls gs.updateTileMapSprites() once per frame; it walks 25x20 tiles, reads
	// ~15 properties each and re-parents sprites, which measured 10-14 ms/frame in QuickJS
	// (i.e. most of the whole frame budget) while producing an identical result whenever the
	// camera tile and the turn number are unchanged. Cache it on exactly those two inputs and
	// force a refresh every 10th frame as a safety net.
	var _utmsTick = 0;
	var _utmsKey = '';
	var _utmsOrig = null;

	// Behaviour-identical rewrite of gs.updateTileMapSprites (src/level/tile-map-display.js:59-201).
	// The original costs ~10-14 property/method calls per tile (getTile x4, getItem x2, getObj x2-3
	// with a fresh closure per tile, getCloud x2, inArray, setSpriteKey even when the key is
	// unchanged) and the camera tile changes on EVERY movement step, so the perf cache below never
	// hits while the player walks: measured 2.36 ms/frame at full exploration in QuickJS. This
	// version keeps the exact same observable result (tileSprite x/y/frame/visible/key/tint, group
	// membership, item/object/cloud sprite visible/key) while reading tile.item/.object/.cloud
	// fields directly, hoisting the wall-name list into a map, skipping setSpriteKey when the key
	// already matches, and skipping Group.add when the sprite is already in the target group.
	var _WALL_NAMES = { Wall: 1, CaveWall: 1, HalfWall: 1 };
	var _utmsFull = true, _uMinX = 9999, _uMinY = 9999, _uMaxX = -1, _uMaxY = -1;
	var _uPrevMtx = -99999, _uPrevMty = -99999, _uPrevShowAreas = false, _uPrevMap = null;
	function markUtmsFull() { _utmsFull = true; _utmsDirty++; }
	function markUtmsBox(x0, y0, x1, y1) {
		if (x0 < _uMinX) _uMinX = x0;
		if (y0 < _uMinY) _uMinY = y0;
		if (x1 > _uMaxX) _uMaxX = x1;
		if (y1 > _uMaxY) _uMaxY = y1;
		_utmsDirty++;
	}
	var _utmsSheetNames = ['MapTileset', 'DarkMapTileset', 'Tileset', 'DarkTileset'];
	var _utmsSheetsFlat = new Int32Array(24);
	var _utmsOut = { reparents: null, keySwitches: null };
	function _utmsFillSheets() {
		var sheets = game && game.cache ? game.cache._sheets : null;
		if (!sheets) return false;
		for (var i = 0; i < 4; i++) {
			var sh = sheets[_utmsSheetNames[i]];
			if (!sh || !sh.tex || !(sh.fw > 0) || !(sh.fh > 0) || !(sh.cols > 0)) return false;
			var b = i * 6;
			_utmsSheetsFlat[b] = sh.tex | 0;
			_utmsSheetsFlat[b + 1] = sh.fw | 0;
			_utmsSheetsFlat[b + 2] = sh.fh | 0;
			_utmsSheetsFlat[b + 3] = sh.cols | 0;
			_utmsSheetsFlat[b + 4] = (sh.ufw || sh.fw) | 0;
			_utmsSheetsFlat[b + 5] = (sh.ufh || sh.fh) | 0;
		}
		return true;
	}
	function rf3FastUpdateTileMapSprites() {
		var camPos = game.camera.position;
		var mtx = Math.floor(camPos.x / TILE_SIZE), mty = Math.floor(camPos.y / TILE_SIZE);
		var tms = gs.tileMapSprites, tm = gs.tileMap;
		if (!tms) return gs.__rf3OrigUpdateTileMapSprites ? gs.__rf3OrigUpdateTileMapSprites.apply(this, arguments) : undefined;
		var nx = gs.numTilesX, ny = gs.numTilesY;
		var objG = gs.objectSpritesGroup, tileG = gs.tileMapSpritesGroup;
		var showAreas = gs.debugProperties.showAreas;
		var toroidal = !window.__rf3DisableToroidalUTMS;
		var objMoved = false, tileMoved = false;
		var dx = mtx - _uPrevMtx, dy = mty - _uPrevMty;
		var canPartial = toroidal && !window.__rf3DisableDirtyUTMS && !_utmsFull &&
			_uPrevMtx !== -99999 && showAreas === _uPrevShowAreas && tm === _uPrevMap &&
			dx >= -2 && dx <= 2 && dy >= -2 && dy <= 2;
		var hasBox = (_uMinX <= _uMaxX && _uMinY <= _uMaxY);
		var bx0 = hasBox ? (_uMinX > mtx ? _uMinX : mtx) : 1;
		var bx1 = hasBox ? (_uMaxX < (mtx + NUM_SCREEN_TILES_X - 1) ? _uMaxX : (mtx + NUM_SCREEN_TILES_X - 1)) : 0;
		var by0 = hasBox ? (_uMinY > mty ? _uMinY : mty) : 1;
		var by1 = hasBox ? (_uMaxY < (mty + NUM_SCREEN_TILES_Y - 1) ? _uMaxY : (mty + NUM_SCREEN_TILES_Y - 1)) : 0;
		if (bx0 > bx1 || by0 > by1) hasBox = false;
		// M56: Native C UTMS kernel writing directly into rf3_node_t structs.
		if (RF3_WORLD_UTMS && !window.__rf3DisableNativeUTMS && !window.__rf3DisableNativeNode && _utmsFillSheets()) {
			_utmsOut.reparents = null; _utmsOut.keySwitches = null;
			var uflags = RF3_WORLD_UTMS(gs, mtx, mty, NUM_SCREEN_TILES_X, NUM_SCREEN_TILES_Y, TILE_SIZE,
				toroidal, showAreas, canPartial, dx, dy, hasBox, bx0, by0, bx1, by1, _utmsSheetsFlat, _utmsOut);
			if (uflags >= 0) {
				if (uflags & 1) objMoved = true;
				if (uflags & 2) tileMoved = true;
				var reps = _utmsOut.reparents;
				if (reps) {
					for (var ri = 0; ri < reps.length; ri += 2) {
						if (reps[ri + 1]) { objG.add(reps[ri]); objMoved = true; }
						else { tileG.add(reps[ri]); tileMoved = true; }
					}
					_utmsOut.reparents = null;
				}
				var ksw = _utmsOut.keySwitches;
				if (ksw) {
					for (var ki = 0; ki < ksw.length; ki += 2) {
						gs.setSpriteKey(ksw[ki], _utmsSheetNames[ksw[ki + 1]]);
					}
					_utmsOut.keySwitches = null;
				}
				_utmsFull = false;
				_uMinX = 9999; _uMinY = 9999; _uMaxX = -1; _uMaxY = -1;
				_uPrevMtx = mtx; _uPrevMty = mty; _uPrevShowAreas = showAreas; _uPrevMap = tm;
				if (objMoved && objG) objG.__sortSig = -1;
				if (toroidal && tileMoved && tileG) { tileG.__sortSig = -1; tileG.sort('y'); }
				return;
			}
		}
		function updateOne(tx, ty) {
			var sx = toroidal ? (tx % NUM_SCREEN_TILES_X) : (tx - mtx);
			if (sx < 0) sx += NUM_SCREEN_TILES_X;
			var sy = toroidal ? (ty % NUM_SCREEN_TILES_Y) : (ty - mty);
			if (sy < 0) sy += NUM_SCREEN_TILES_Y;
			var ts = tms[sx][sy];
			var px = (tx + 0.5) * TILE_SIZE, py = (ty + 0.5) * TILE_SIZE;
			if (ts.x !== px) ts.x = px;
			if (ts.y !== py) {
				ts.y = py;
				if (ts.parent === objG) objMoved = true;
				else if (ts.parent === tileG) tileMoved = true;
			}
			var tile = (tx >= 0 && tx < nx && ty >= 0 && ty < ny) ? tm[tx][ty] : null;
			if (tile) {
				if (tile.explored) {
					if (!ts.visible) ts.visible = true;
					var f = tile.frame || tile.type.frame;
					if (ts._frame !== f) ts.frame = f;
					var inObj = _WALL_NAMES[tile.type.name] === 1;
					var want = inObj ? objG : tileG;
					if (ts.parent !== want) {
						if (inObj) { objG.add(ts); objMoved = true; }
						else { tileG.add(ts); tileMoved = true; }
					}
					if (showAreas) {
						ts.tint = tile.isSolidWall ? 0xff0000 : (tile.isClosed ? 0xaa0000 : (tile.area ? 0x00ff00 : 0xffffff));
					}
					var item = tile.item, obj = tile.object, cloud = tile.cloud;
					if (item && !item.sprite.visible) item.sprite.visible = true;
					if (obj && !obj.type.isHidden && !obj.sprite.visible) obj.sprite.visible = true;
					if (cloud && !cloud.sprite.visible) cloud.sprite.visible = true;
					if (tile.visible) {
						if (ts.key !== 'MapTileset') gs.setSpriteKey(ts, 'MapTileset');
						if (item && item.sprite.key !== 'Tileset') gs.setSpriteKey(item.sprite, 'Tileset');
						if (obj && obj.sprite.key !== 'MapTileset') gs.setSpriteKey(obj.sprite, 'MapTileset');
						if (cloud && cloud.sprite.key !== 'Tileset') gs.setSpriteKey(cloud.sprite, 'Tileset');
					} else {
						if (ts.key !== 'DarkMapTileset') gs.setSpriteKey(ts, 'DarkMapTileset');
						if (item && item.sprite.key !== 'DarkTileset') gs.setSpriteKey(item.sprite, 'DarkTileset');
						if (obj && obj.sprite.key !== 'DarkMapTileset') gs.setSpriteKey(obj.sprite, 'DarkMapTileset');
						if (cloud && cloud.sprite.key !== 'DarkTileset') gs.setSpriteKey(cloud.sprite, 'DarkTileset');
					}
				} else {
					if (ts.visible) ts.visible = false;
					if (tile.item && tile.item.sprite.visible) tile.item.sprite.visible = false;
					if (tile.object && tile.object.sprite.visible) tile.object.sprite.visible = false;
					if (tile.cloud && tile.cloud.sprite.visible) tile.cloud.sprite.visible = false;
				}
			} else {
				if (ts.visible) ts.visible = false;
			}
		}
		if (canPartial) {
			var x, y;
			var xEnd = mtx + NUM_SCREEN_TILES_X, yEnd = mty + NUM_SCREEN_TILES_Y;
			// Visit the union of (x-strip, y-strip, dirtyBox) in exact canonical (x asc, y asc)
			// order with zero duplicate visits so Group.add equal-y tie order matches full scan.
			for (x = mtx; x < xEnd; x++) {
				if ((dx > 0 && x >= xEnd - dx) || (dx < 0 && x < mtx - dx)) {
					for (y = mty; y < yEnd; y++) updateOne(x, y);
					continue;
				}
				var inBx = hasBox && x >= bx0 && x <= bx1;
				if (dy < 0) {
					var sy1 = mty - dy - 1;
					if (inBx) {
						if (by0 <= sy1 + 1) {
							var my1 = by1 > sy1 ? by1 : sy1;
							for (y = mty; y <= my1; y++) updateOne(x, y);
						} else {
							for (y = mty; y <= sy1; y++) updateOne(x, y);
							for (y = by0; y <= by1; y++) updateOne(x, y);
						}
					} else {
						for (y = mty; y <= sy1; y++) updateOne(x, y);
					}
				} else if (dy > 0) {
					var sy0 = yEnd - dy;
					if (inBx) {
						if (by1 >= sy0 - 1) {
							var my0 = by0 < sy0 ? by0 : sy0;
							for (y = my0; y < yEnd; y++) updateOne(x, y);
						} else {
							for (y = by0; y <= by1; y++) updateOne(x, y);
							for (y = sy0; y < yEnd; y++) updateOne(x, y);
						}
					} else {
						for (y = sy0; y < yEnd; y++) updateOne(x, y);
					}
				} else if (inBx) {
					for (y = by0; y <= by1; y++) updateOne(x, y);
				}
			}
		} else {
			for (var cx = 0; cx < NUM_SCREEN_TILES_X; cx += 1) {
				for (var cy = 0; cy < NUM_SCREEN_TILES_Y; cy += 1) {
					updateOne(mtx + cx, mty + cy);
				}
			}
		}
		_utmsFull = false;
		_uMinX = 9999; _uMinY = 9999; _uMaxX = -1; _uMaxY = -1;
		_uPrevMtx = mtx; _uPrevMty = mty; _uPrevShowAreas = showAreas; _uPrevMap = tm;
		if (objMoved && objG) objG.__sortSig = -1;
		if (toroidal && tileMoved && tileG) { tileG.__sortSig = -1; tileG.sort('y'); }
	}

	// M52: O(V log V) binary-heap + flat-grid A* matching src/level/pathfinding.js:139-334 exactly.
	var _fpStamp = 0, _fpClosedStamp = null, _fpOpenStamp = null, _fpOpenPos = null;
	var _fpHeapK = null, _fpHeapF = null, _fpHeapH = null, _fpHeapG = null, _fpHeapSeq = null;
	var _fpParent = null, _fpSize = 0;
	function _fpEnsure(n) {
		if (_fpSize >= n) return;
		_fpSize = n;
		_fpStamp = 0;
		_fpClosedStamp = new Uint32Array(n);
		_fpOpenStamp = new Uint32Array(n);
		_fpOpenPos = new Int32Array(n);
		_fpParent = new Int32Array(n);
		_fpHeapK = new Int32Array(n);
		_fpHeapF = new Float64Array(n);
		_fpHeapH = new Float64Array(n);
		_fpHeapG = new Int32Array(n);
		_fpHeapSeq = new Int32Array(n);
	}
	function _fpLess(a, b) {
		var fa = _fpHeapF[a], fb = _fpHeapF[b];
		if (fa !== fb) return fa < fb;
		var ha = _fpHeapH[a], hb = _fpHeapH[b];
		if (ha !== hb) return ha < hb;
		return _fpHeapSeq[a] < _fpHeapSeq[b];
	}
	function _fpSwap(a, b) {
		var ka = _fpHeapK[a], kb = _fpHeapK[b];
		_fpHeapK[a] = kb; _fpHeapK[b] = ka;
		_fpOpenPos[kb] = a; _fpOpenPos[ka] = b;
		var tf = _fpHeapF[a]; _fpHeapF[a] = _fpHeapF[b]; _fpHeapF[b] = tf;
		var th = _fpHeapH[a]; _fpHeapH[a] = _fpHeapH[b]; _fpHeapH[b] = th;
		var tg = _fpHeapG[a]; _fpHeapG[a] = _fpHeapG[b]; _fpHeapG[b] = tg;
		var ts = _fpHeapSeq[a]; _fpHeapSeq[a] = _fpHeapSeq[b]; _fpHeapSeq[b] = ts;
	}
	function _fpSiftUp(i) {
		while (i > 0) {
			var p = (i - 1) >> 1;
			if (!_fpLess(i, p)) break;
			_fpSwap(i, p);
			i = p;
		}
	}
	function _fpSiftDown(i, n) {
		for (;;) {
			var l = (i << 1) + 1;
			if (l >= n) break;
			var best = l, r = l + 1;
			if (r < n && _fpLess(r, l)) best = r;
			if (!_fpLess(best, i)) break;
			_fpSwap(i, best);
			i = best;
		}
	}

	function rf3InstallFastFindPath() {
		if (typeof gs === 'undefined' || !gs || !gs.findPath || gs.__rf3OrigFindPath) return;
		var origFindPath = gs.findPath;
		var origIsIndexSafe = gs.isIndexSafe;
		var origIsPit = gs.isPit;
		var origIsPassable = gs.isPassable;
		var origObjIsDoor = (typeof DefaultObject === 'function' && DefaultObject.prototype) ? DefaultObject.prototype.isDoor : null;
		var origObjIsPassable = (typeof DefaultObject === 'function' && DefaultObject.prototype) ? DefaultObject.prototype.isPassable : null;
		var origPcCanWalk = (typeof PlayerCharacter === 'function' && PlayerCharacter.prototype) ? PlayerCharacter.prototype.canWalk : null;
		var origPcGetPathTo = (typeof PlayerCharacter === 'function' && PlayerCharacter.prototype) ? PlayerCharacter.prototype.getPathTo : null;
		var origNpcCanMoveTo = (typeof NPC === 'function' && NPC.prototype) ? NPC.prototype.canMoveTo : null;
		var origNpcCanMoveToTile = (typeof NPC === 'function' && NPC.prototype) ? NPC.prototype.canMoveToTile : null;
		var origNpcGetMoveTowards = (typeof NPC === 'function' && NPC.prototype) ? NPC.prototype.getMoveTowardsIndex : null;
		var fastFindPath = null;
		if (origPcGetPathTo && !PlayerCharacter.prototype.__rf55GetPathTo) {
			PlayerCharacter.prototype.__rf55GetPathTo = origPcGetPathTo;
			PlayerCharacter.prototype.getPathTo = function (tileIndex, exploredOnly) {
				if (window.__rf3DisableFastPath || window.__rf3DisableNativeSearch ||
				    this.canWalk !== origPcCanWalk || gs.isPit !== origIsPit) {
					return origPcGetPathTo.call(this, tileIndex, exploredOnly);
				}
				return gs.findPath(this.tileIndex, tileIndex, {
					allowDiagonal: this.movementSpeed > 0,
					passDoors: true,
					exploredOnly: exploredOnly,
					avoidTraps: !gs.isIndexSafe(tileIndex, this) ? false : true,
					character: this,
					canWalkFunc: this.canWalk.bind(this),
					_rf3CheckPit: true
				});
			};
		}
		if (origNpcGetMoveTowards && origNpcCanMoveTo && origNpcCanMoveToTile && !NPC.prototype.__rf57GetMoveTowards) {
			NPC.prototype.__rf57GetMoveTowards = origNpcGetMoveTowards;
			NPC.prototype.getMoveTowardsIndex = function (targetTileIndex) {
				if (window.__rf3DisableNpcSearch || window.__rf3DisableNativeSearch || window.__rf3DisableFastPath ||
				    !targetTileIndex || this.canMoveTo !== origNpcCanMoveTo || this.canMoveToTile !== origNpcCanMoveToTile ||
				    gs.isPit !== origIsPit || gs.isIndexSafe !== origIsIndexSafe || gs.isPassable !== origIsPassable) {
					return origNpcGetMoveTowards.call(this, targetTileIndex);
				}
				if (this.tileIndex.x !== targetTileIndex.x || this.tileIndex.y !== targetTileIndex.y) {
					var path = gs.findPath(this.tileIndex, targetTileIndex, {
						allowDiagonal: this.movementSpeed !== 0,
						avoidTraps: false,
						exploredOnly: false,
						passDoors: true,
						canWalkFunc: (gs.findPath === fastFindPath) ? null : this.canMoveTo.bind(this),
						maxDepth: 100,
						_rf3Npc: this
					});
					if (path && path.length > 0 && path.length < 20 && this.canMoveTo(path[path.length - 1])) {
						return path[path.length - 1];
					} else {
						if (this.tileIndex.x < targetTileIndex.x && this.canMoveTo(this.tileIndex.x + 1, this.tileIndex.y)) {
							return { x: this.tileIndex.x + 1, y: this.tileIndex.y };
						} else if (this.tileIndex.x > targetTileIndex.x && this.canMoveTo(this.tileIndex.x - 1, this.tileIndex.y)) {
							return { x: this.tileIndex.x - 1, y: this.tileIndex.y };
						} else if (this.tileIndex.y > targetTileIndex.y && this.canMoveTo(this.tileIndex.x, this.tileIndex.y - 1)) {
							return { x: this.tileIndex.x, y: this.tileIndex.y - 1 };
						} else if (this.tileIndex.y < targetTileIndex.y && this.canMoveTo(this.tileIndex.x, this.tileIndex.y + 1)) {
							return { x: this.tileIndex.x, y: this.tileIndex.y + 1 };
						}
					}
				}
				return null;
			};
		}
		gs.__rf3OrigFindPath = origFindPath;
		var _fpScratch = { x: 0, y: 0 };
		fastFindPath = function (fromIndex, toIndex, flags) {
			if (window.__rf3DisableFastPath || !fromIndex || !toIndex || !gs.tileMap)
				return origFindPath.apply(this, arguments);
			flags = flags || {};
			if (flags.drunk || gs.debugProperties.logPathFinding)
				return origFindPath.apply(this, arguments);
			var nx = gs.numTilesX, ny = gs.numTilesY, total = nx * ny;
			var fx = fromIndex.x, fy = fromIndex.y, tx = toIndex.x, ty = toIndex.y;
			if (fx < 0 || fx >= nx || fy < 0 || fy >= ny || tx < 0 || tx >= nx || ty < 0 || ty >= ny)
				return origFindPath.apply(this, arguments);
			if ((fx | 0) !== fx || (fy | 0) !== fy || (tx | 0) !== tx || (ty | 0) !== ty)
				return origFindPath.apply(this, arguments);
			var tm = gs.tileMap;
			var passDoors = flags.passDoors || false;
			var canWalkFunc = flags.canWalkFunc || null;
			var exploredOnly = flags.exploredOnly || false;
			var avoidTraps = flags.avoidTraps || false;
			var character = flags.character || null;
			var isFlying = !!(character && character.isFlying);
			var inlineSafe = (gs.isIndexSafe === origIsIndexSafe);
			var maxDepth = flags.maxDepth || 1000;
			var allowDiagonal = flags.allowDiagonal || false;
			var customValid = flags.isValidTileIndex || null;
			var customH = flags.calculateH || null;
			var isPc = character === gs.pc;
			var playerFaction = FACTION.PLAYER;
			// M57: Native C A* pathfinding for NPC.getMoveTowardsIndex (exact canMoveTo semantics).
			var npcObj = (!window.__rf3DisableNpcSearch && flags._rf3Npc) ? flags._rf3Npc : null;
			if (npcObj && !window.__rf3DisableNativeSearch && RF3_HAS_SEARCH &&
			    !customValid && !customH && inlineSafe && gs.objectFuncs &&
			    (!origObjIsDoor || DefaultObject.prototype.isDoor === origObjIsDoor) &&
			    (!origObjIsPassable || DefaultObject.prototype.isPassable === origObjIsPassable)) {
				var cNpcRes = RF3_SEARCH_FP(
					tm, nx, ny, fx, fy, tx, ty,
					allowDiagonal ? 1 : 0,
					passDoors ? 1 : 0,
					exploredOnly ? 1 : 0,
					(npcObj.faction === playerFaction) ? 1 : 0,
					npcObj.isFlying ? 1 : 0,
					1,
					0,
					playerFaction,
					maxDepth,
					gs.objectFuncs.useDoor,
					1,
					(npcObj.type && npcObj.type.isSwimming) ? 1 : 0
				);
				if (cNpcRes !== undefined) return cNpcRes;
			}
			if (flags._rf3Npc && !canWalkFunc) {
				canWalkFunc = flags._rf3Npc.canMoveTo.bind(flags._rf3Npc);
			}
			// M55: Native C A* binary-heap search when predicates are standard.
			if (!window.__rf3DisableNativeSearch &&
			    RF3_HAS_SEARCH &&
			    !customValid && !customH && (!canWalkFunc || flags._rf3CheckPit) &&
			    inlineSafe && gs.objectFuncs &&
			    (!origObjIsDoor || DefaultObject.prototype.isDoor === origObjIsDoor) &&
			    (!origObjIsPassable || DefaultObject.prototype.isPassable === origObjIsPassable)) {
				var cRes = RF3_SEARCH_FP(
					tm, nx, ny, fx, fy, tx, ty,
					allowDiagonal ? 1 : 0,
					passDoors ? 1 : 0,
					exploredOnly ? 1 : 0,
					avoidTraps ? 1 : 0,
					isFlying ? 1 : 0,
					flags._rf3CheckPit ? 1 : 0,
					isPc ? 1 : 0,
					playerFaction,
					maxDepth,
					gs.objectFuncs.useDoor
				);
				if (cRes !== undefined) return cRes;
			}
			_fpEnsure(total);
			var stamp = ++_fpStamp;
			if (stamp >= 0x7fffffff) {
				_fpClosedStamp.fill(0); _fpOpenStamp.fill(0);
				stamp = _fpStamp = 1;
			}

			function validXY(x, y) {
				if (customValid) {
					_fpScratch.x = x; _fpScratch.y = y;
					return !!customValid(_fpScratch);
				}
				var tile = tm[x][y];
				if (exploredOnly && !tile.explored) return false;
				var ch = tile.character, obj = tile.object;
				var pass = (tile.type.passable && !ch && (!obj || obj.isPassable()));
				if (!pass) {
					var ally = isPc && ch && ch.faction === playerFaction;
					if (!ally) {
						if (!(passDoors && obj && obj.isDoor() && !obj.isLocked && !obj.isGuarded && !obj.isSealed))
							return false;
					}
				}
				if (avoidTraps) {
					if (inlineSafe) {
						var tn = tile.type.name;
						if (!isFlying && (tn === 'Lava' || tn === 'ToxicWaste')) return false;
						if (obj && obj.type.isDangerous) return false;
						var cl = tile.cloud;
						if (cl && !cl.isSafe) return false;
					} else {
						_fpScratch.x = x; _fpScratch.y = y;
						if (!gs.isIndexSafe(_fpScratch, character)) return false;
					}
				}
				if (canWalkFunc) {
					_fpScratch.x = x; _fpScratch.y = y;
					if (!canWalkFunc(_fpScratch)) return false;
				}
				return true;
			}

			// Quick return if no valid tile in radius 1.5 of toIndex (exact 3x3 box):
			var anyValidNear = false;
			var rx0 = tx - 1; if (rx0 < 0) rx0 = 0;
			var rx1 = tx + 1; if (rx1 >= nx) rx1 = nx - 1;
			var ry0 = ty - 1; if (ry0 < 0) ry0 = 0;
			var ry1 = ty + 1; if (ry1 >= ny) ry1 = ny - 1;
			for (var rx = rx0; rx <= rx1 && !anyValidNear; rx++) {
				for (var ry = ry0; ry <= ry1; ry++) {
					if (validXY(rx, ry)) { anyValidNear = true; break; }
				}
			}
			if (!anyValidNear) return null;

			function calcH(x, y) {
				if (customH) { _fpScratch.x = x; _fpScratch.y = y; return customH(_fpScratch); }
				var dx = x - tx, dy = y - ty;
				return Math.sqrt(dx * dx + dy * dy);
			}

			var heapN = 0, seq = 0, loopCount = 0;
			var fk = fx * ny + fy, tk = tx * ny + ty;
			var h0 = calcH(fx, fy);
			_fpParent[fk] = -1;
			_fpOpenStamp[fk] = stamp;
			_fpOpenPos[fk] = 0;
			_fpHeapK[0] = fk;
			_fpHeapF[0] = h0;
			_fpHeapH[0] = h0;
			_fpHeapG[0] = 0;
			_fpHeapSeq[0] = seq++;
			heapN = 1;

			var found = false;
			var closedSt = _fpClosedStamp, openSt = _fpOpenStamp, openPos = _fpOpenPos;
			var parentArr = _fpParent, heapK = _fpHeapK, heapF = _fpHeapF, heapH = _fpHeapH, heapG = _fpHeapG, heapSeq = _fpHeapSeq;

			function tryChild(x, y, curK, newG) {
				if (x < 0 || x >= nx || y < 0 || y >= ny) return;
				var k = x * ny + y;
				var isGoal = (k === tk);
				if (!isGoal) {
					if (closedSt[k] === stamp) return;
					if (!validXY(x, y)) return;
				}
				var h = calcH(x, y);
				var f = newG + h;
				if (openSt[k] !== stamp) {
					var pos = heapN++;
					openSt[k] = stamp;
					openPos[k] = pos;
					parentArr[k] = curK;
					heapK[pos] = k;
					heapF[pos] = f;
					heapH[pos] = h;
					heapG[pos] = newG;
					heapSeq[pos] = seq++;
					_fpSiftUp(pos);
				} else {
					var pos2 = openPos[k];
					if (f < heapF[pos2]) {
						parentArr[k] = curK;
						heapG[pos2] = newG;
						heapF[pos2] = heapH[pos2] + newG;
						_fpSiftUp(pos2);
					}
				}
			}

			while (heapN > 0) {
				if (loopCount > maxDepth) return null;
				var curK = heapK[0], curG = heapG[0];
				openSt[curK] = 0;
				heapN--;
				if (heapN > 0) {
					var lastK = heapK[heapN];
					heapK[0] = lastK;
					heapF[0] = heapF[heapN];
					heapH[0] = heapH[heapN];
					heapG[0] = heapG[heapN];
					heapSeq[0] = heapSeq[heapN];
					openPos[lastK] = 0;
					_fpSiftDown(0, heapN);
				}
				if (curK === tk) { found = true; break; }
				var cx = (curK / ny) | 0, cy = curK - cx * ny;
				var ng = curG + 1;
				tryChild(cx + 1, cy, curK, ng);
				tryChild(cx - 1, cy, curK, ng);
				tryChild(cx, cy + 1, curK, ng);
				tryChild(cx, cy - 1, curK, ng);
				if (allowDiagonal) {
					tryChild(cx + 1, cy - 1, curK, ng);
					tryChild(cx - 1, cy - 1, curK, ng);
					tryChild(cx + 1, cy + 1, curK, ng);
					tryChild(cx - 1, cy + 1, curK, ng);
				}
				closedSt[curK] = stamp;
				loopCount++;
			}

			if (!found) return null;
			var path = [];
			var pk = tk;
			while (parentArr[pk] !== -1) {
				var px = (pk / ny) | 0, py = pk - px * ny;
				path.push({ x: px, y: py });
				pk = parentArr[pk];
			}
			return path;
		};
		gs.findPath = fastFindPath;
	}

	// M52: Zero-allocation UIMap.prototype.refresh matching src/ui/ui-map.js:69-246 verbatim.
	function rf3InstallFastMinimap() {
		if (typeof UIMap !== 'function' || !UIMap.prototype.refresh || UIMap.prototype.__rf52OrigRefresh) return;
		var origRefresh = UIMap.prototype.refresh;
		var origGetTileColor = UIMap.prototype.getTileColor;
		UIMap.prototype.__rf52OrigRefresh = origRefresh;
		UIMap.prototype.refresh = function (fullRefresh) {
			if (window.__rf3DisableFastMinimap || this.getTileColor !== origGetTileColor || !gs.tileMap || !gs.pc)
				return origRefresh.call(this, fullRefresh);
			// M56: Native C minimap kernel writing directly into g_bmp[bh].px & dirty_rows.
			if (RF3_WORLD_MM && !window.__rf3DisableNativeMinimap && !__rf3DisableBmpRectUpload &&
			    this.miniMapBMP && this.miniMapBMP._bmp) {
				var chg = RF3_WORLD_MM(gs, this, this.miniMapBMP._bmp, MINI_MAP_SIZE_X, MINI_MAP_SIZE_Y,
					MINI_MAP_TILE_SIZE, FACTION.HOSTILE, !!fullRefresh);
				if (chg >= 0) {
					if (chg > 0) {
						this.miniMapBMP._nativeDirty = true;
						this.miniMapBMP._dirty = true;
					}
					return;
				}
			}
			var tm = gs.tileMap, cm = this.colorMap;
			var ctx = this.miniMapBMP.context;
			var pc = gs.pc, pcx = pc.tileIndex.x, pcy = pc.tileIndex.y;
			var showHostile = !!(gs.debugProperties.showCharactersOnMap || pc.isTelepathic);
			var keen = !!pc.hasKeenHearing, keenR2 = this.keenHearingRange * this.keenHearingRange;
			var hostileF = FACTION.HOSTILE;
			var tt = gs.tileTypes, ot = gs.objectTypes;
			var tWater = tt.Water, tLava = tt.Lava, tToxic = tt.ToxicWaste;
			var oStoneDoor = ot.StoneDoor, oUp = ot.UpStairs, oDown = ot.DownStairs, oCamp = ot.CampFire;
			var oHF = ot.HealthFountain, oEF = ot.EnergyFountain, oXF = ot.ExperienceFountain;
			var oWell = ot.WellOfWishing, oAF = ot.AttributeFountain, oEnch = ot.EnchantmentTable, oTrans = ot.TransferanceTable;
			var oPortal = ot.Portal, oChest = ot.Chest, oCChest = ot.CrystalChest;
			var friendly = this.friendlyNPCNames, ccOpen = gs.crystalChestGroupIsOpen;
			var tileSize = MINI_MAP_TILE_SIZE, innerSize = tileSize - 2;
			var maxX = MINI_MAP_SIZE_X, maxY = MINI_MAP_SIZE_Y;
			for (var x = 0; x < maxX; x += 1) {
				var tmCol = tm[x], cmCol = cm[x];
				var dx = pcx - x, dx2 = dx * dx;
				var px = x * tileSize;
				for (var y = 0; y < maxY; y += 1) {
					var tile = tmCol[y];
					var ch = tile.character;
					var color, outline = false;
					if (!tile.explored && !ch && !tile.color) {
						color = 'rgb(0,0,0)';
					} else if (ch && ch === pc) {
						color = 'rgb(0,255,0)'; outline = true;
					} else if (tile.color) {
						color = tile.color;
					} else if (ch && ch.faction === hostileF && showHostile) {
						color = 'rgb(255,0,0)';
					} else if (keen && ch && ch.faction === hostileF && (dx2 + (pcy - y) * (pcy - y)) < keenR2) {
						color = 'rgb(255,0,0)';
					} else if (!tile.explored) {
						color = 'rgb(0,0,0)';
					} else if (!tile.type.passable) {
						color = 'rgb(96,96,96)';
					} else {
						var matched = false;
						if (ch) {
							for (var fi = 0; fi < friendly.length; fi++) {
								if (friendly[fi] === ch.type.name) { color = 'rgb(255,110,20)'; matched = true; break; }
							}
						}
						if (!matched) {
							var ttype = tile.type;
							if (ttype === tWater) { color = 'rgb(65,40,200)'; matched = true; }
							else if (ttype === tLava) { color = 'rgb(200, 24, 24)'; matched = true; }
							else if (ttype === tToxic) { color = '#51af12'; matched = true; }
						}
						if (!matched) {
							var obj = tile.object;
							if (obj) {
								var otype = obj.type;
								if (otype === oStoneDoor) { color = '#b62828'; matched = true; }
								else if (obj.isDoor()) { color = 'rgb(140,90,34)'; matched = true; }
								else if (otype === oUp) { color = 'rgb(0,255,255)'; outline = true; matched = true; }
								else if (otype === oDown) { color = 'rgb(255,0,255)'; outline = true; matched = true; }
								else if (otype === oCamp) { color = 'rgb(255,0,0)'; matched = true; }
								else if (otype.religion) { color = 'rgb(255,110,20)'; matched = true; }
								if (!matched && obj.isFull) {
									if (otype === oHF) { color = 'rgb(100,243,4)'; matched = true; }
									else if (otype === oEF) { color = 'rgb(166,40,214)'; matched = true; }
									else if (otype === oXF) { color = 'rgb(255,255,0)'; matched = true; }
									else if (otype === oWell) { color = '#639bff'; matched = true; }
									else if (otype === oAF) { color = '#ea323c'; matched = true; }
									else if (otype === oEnch) { color = '#8b9bb4'; matched = true; }
									else if (otype === oTrans) { color = '#feae34'; matched = true; }
								}
								if (!matched) {
									if (otype === oPortal) { color = '#8be9ff'; matched = true; }
									else if (otype === oChest && !obj.isOpen) { color = 'rgb(255,255,0)'; matched = true; }
									else if (otype === oCChest && !ccOpen[obj.groupId]) { color = 'rgb(255,255,0)'; matched = true; }
								}
							}
							if (!matched) {
								if (tile.item) color = 'rgb(255,255,0)';
								else if (tile.type.isPit) color = 'rgb(32,32,32)';
								else if (!obj || obj.type.isPassable) color = 'rgb(180,180,180)';
								else color = 'rgb(96,96,96)';
							}
						}
					}
					if (color !== cmCol[y] || fullRefresh) {
						var py = y * tileSize;
						if (outline) {
							ctx.fillStyle = 'rgb(0,0,0)';
							ctx.fillRect(px, py, tileSize, tileSize);
							ctx.fillStyle = color;
							ctx.fillRect(px + 1, py + 1, innerSize, innerSize);
						} else {
							ctx.fillStyle = color;
							ctx.fillRect(px, py, tileSize, tileSize);
						}
						cmCol[y] = color;
					}
				}
			}
			this.miniMapBMP.dirty = true;
		};
	}

	var _utmsDirty = 1, _utmsLastDirty = 0, _utmsCx = -99999, _utmsCy = -99999, _utmsTurn = -1, _utmsZone = '', _utmsLvl = -1;
	function bumpUtmsDirty() { _utmsDirty++; }

	function installPerfPatches() {
		installMapZoom71();
		installSmoothMove77();
		installSlotDrag84();
		/* M85: this returned false once the patches were in place, so the retry timer below
		 * (setInterval(...,0)) never saw a success and re-ran the whole installer every single
		 * frame for the entire session — visible in the death->main-menu log as a JS exception
		 * inside installPerfPatches plus a permanent per-frame cost. "Already installed" is
		 * success, not failure. */
		if (typeof gs === 'undefined' || !gs || !gs.updateTileMapSprites)
			return false;
		if (gs.__rf3PerfPatched)
			return true; /* already installed = success, so the retry timer clears */
		rf3InstallFastFindPath();
		rf3InstallFastMinimap();
		/* M85/M87: a level teardown frees hundreds of sprites, texts and native RF3Nodes in one go.
		 * Collect right after teardown; track changeLevel nesting so changeLevel doesn't fire a
		 * second redundant full JS_RunGC immediately after destroyLevel already collected. */
		var _rf87InChangeLevel = 0, _rf87GcRanInChangeLevel = false;
		if (typeof __rf3 !== 'undefined' && __rf3 && ('gc_hint' in __rf3) && __rf3.gc_hint && !gs.__rf3GCHooked85) {
			gs.__rf3GCHooked85 = true;
			var _rf85DestroyLevel = gs.destroyLevel;
			if (typeof _rf85DestroyLevel === 'function') {
				gs.destroyLevel = function () {
					var r = _rf85DestroyLevel.apply(this, arguments);
					try { __rf3.gc_hint(); } catch (e) {}
					if (_rf87InChangeLevel > 0) _rf87GcRanInChangeLevel = true;
					return r;
				};
			}
		}
		if (typeof gs.startGame === 'function' && !gs.__rf87TimerHooked) {
			gs.__rf87TimerHooked = true;
			var _rf87StartGame = gs.startGame;
			gs.startGame = function () {
				if (this.timer && typeof this.timer.destroy === 'function') this.timer.destroy();
				return _rf87StartGame.apply(this, arguments);
			};
		}
		// ---- LoS fast path (M36) + M54 dedupe, flat Int8Array rays & dirty-box tracking.
		var _losD = (typeof LOS_DISTANCE !== 'undefined') ? LOS_DISTANCE : 8;
		var _losEnvDirty = 1, _losLastEnvDirty = -1, _losLastPx = -9999, _losLastPy = -9999;
		var _losLastPv = null, _losLastMap = null;
		var _losRaysRef = null, _losRaysLen = -1, _losDx = null, _losDy = null, _losOff = null, _losCnt = null, _losNumRays = 0;
		function buildFlatRays(rays) {
			var nr = rays.length, total = 0, r, i;
			for (r = 0; r < nr; r++) total += rays[r].length;
			_losDx = new Int8Array(total);
			_losDy = new Int8Array(total);
			_losOff = new Int32Array(nr);
			_losCnt = new Int16Array(nr);
			var p = 0;
			for (r = 0; r < nr; r++) {
				var ray = rays[r], rl = ray.length;
				_losOff[r] = p; _losCnt[r] = rl;
				for (i = 0; i < rl; i++) { _losDx[p] = ray[i].x; _losDy[p] = ray[i].y; p++; }
			}
			_losRaysRef = rays; _losRaysLen = nr; _losNumRays = nr;
		}
		gs.__rf3OrigCalculateLoS = gs.calculateLoS;
		gs.__rf3OrigSetTileIndexVisible = gs.setTileIndexVisible;
		function rf3TileTransp(t) {
			return t.type.transparent && (!t.cloud || t.cloud.isTransparent) && (!t.object || t.object.isTransparent());
		}
		gs.setTileIndexVisible = function (tileIndex) {
			_losEnvDirty++;
			markUtmsBox(tileIndex.x - 1, tileIndex.y - 1, tileIndex.x + 1, tileIndex.y + 1);
			var tm = gs.tileMap, nx = gs.numTilesX, ny = gs.numTilesY;
			var x = tileIndex.x, y = tileIndex.y, i, j, col, t;
			if (x >= 0 && x < nx && y >= 0 && y < ny) {
				t = tm[x][y];
				t.visible = true;
				if (!t.explored) gs.setTileIndexExplored(tileIndex);
			}
			for (i = x - 1; i <= x + 1; i++) {
				if (i < 0 || i >= nx) continue;
				col = tm[i];
				for (j = y - 1; j <= y + 1; j++) {
					if (j < 0 || j >= ny) continue;
					t = col[j];
					if (!rf3TileTransp(t)) {
						t.visible = true;
						if (!t.explored) gs.setTileIndexExplored({x: i, y: j});
					}
				}
			}
		};
		var _losBox = new Int32Array(4);
		gs.calculateLoS = function (forceRefresh) {
			var tm = gs.tileMap, nx = gs.numTilesX, ny = gs.numTilesY;
			var pv = gs.debugProperties.mapVisible;
			var px = gs.pc.tileIndex.x, py = gs.pc.tileIndex.y;
			if (!window.__rf3DisableFastLoS && !forceRefresh &&
			    tm === _losLastMap && px === _losLastPx && py === _losLastPy &&
			    pv === _losLastPv && _losEnvDirty === _losLastEnvDirty) {
				return;
			}
			_losLastMap = tm; _losLastPx = px; _losLastPy = py;
			_losLastPv = pv; _losLastEnvDirty = _losEnvDirty;
			// M56: Native C LoS raycaster (returns null or flat [x,y,...] newly explored tiles).
			if (RF3_WORLD_LOS && !window.__rf3DisableNativeLoS && !window.__rf3DisableFastLoS) {
				var cRes = RF3_WORLD_LOS(gs, _losD, !!forceRefresh, _losBox);
				if (cRes !== undefined) {
					if (forceRefresh) markUtmsFull();
					else if (_losBox[0] <= _losBox[2] && _losBox[1] <= _losBox[3]) {
						markUtmsBox(_losBox[0], _losBox[1], _losBox[2], _losBox[3]);
					}
					if (cRes !== null) {
						for (var ck = 0; ck < cRes.length; ck += 2) {
							gs.setTileIndexExplored({ x: cRes[ck], y: cRes[ck + 1] });
						}
					}
					return;
				}
			}
			var x, y, x0, x1, y0, y1, col, t, i, j;
			if (forceRefresh) {
				markUtmsFull();
				for (x = 0; x < nx; x++) { col = tm[x]; for (y = 0; y < ny; y++) col[y].visible = pv; }
			} else {
				x0 = px - _losD - 3; if (x0 < 0) x0 = 0;
				x1 = px + _losD + 4; if (x1 > nx) x1 = nx;
				y0 = py - _losD - 1; if (y0 < 0) y0 = 0;
				y1 = py + _losD + 2; if (y1 > ny) y1 = ny;
				markUtmsBox(x0, y0 > 0 ? y0 - 1 : 0, x1 - 1, y1 < ny ? y1 : ny - 1);
				for (x = x0; x < x1; x++) { col = tm[x]; for (y = y0; y < y1; y++) col[y].visible = pv; }
			}
			// Tiles adjacent to player are always visible + explored:
			for (i = px - 1; i <= px + 1; i++) {
				if (i < 0 || i >= nx) continue;
				col = tm[i];
				for (j = py - 1; j <= py + 1; j++) {
					if (j < 0 || j >= ny) continue;
					t = col[j];
					t.visible = true;
					if (!t.explored) gs.setTileIndexExplored({x: i, y: j});
				}
			}
			var rays = gs.losRays;
			if (!window.__rf3DisableFastLoS && rays && rays.length > 0) {
				if (rays !== _losRaysRef || rays.length !== _losRaysLen) buildFlatRays(rays);
				var dxA = _losDx, dyA = _losDy, offA = _losOff, cntA = _losCnt, nr = _losNumRays;
				for (var r = 0; r < nr; r++) {
					var off = offA[r], end = off + cntA[r];
					for (i = off; i < end; i++) {
						x = dxA[i] + px; y = dyA[i] + py;
						if (x < 0 || x >= nx || y < 0 || y >= ny) break;
						t = tm[x][y];
						if (!rf3TileTransp(t)) break;
						t.visible = true;
						if (!t.explored) gs.setTileIndexExplored({x: x, y: y});
						for (var kx = x - 1; kx <= x + 1; kx++) {
							if (kx < 0 || kx >= nx) continue;
							var kc = tm[kx];
							for (var ky = y - 1; ky <= y + 1; ky++) {
								if (ky < 0 || ky >= ny) continue;
								var kt = kc[ky];
								if (!rf3TileTransp(kt)) {
									kt.visible = true;
									if (!kt.explored) gs.setTileIndexExplored({x: kx, y: ky});
								}
							}
						}
					}
				}
			} else {
				for (var r2 = 0; r2 < rays.length; r2++) {
					var ray = rays[r2];
					for (i = 0; i < ray.length; i++) {
						x = ray[i].x + px; y = ray[i].y + py;
						if (x < 0 || x >= nx || y < 0 || y >= ny) break;
						t = tm[x][y];
						if (!rf3TileTransp(t)) break;
						t.visible = true;
						if (!t.explored) gs.setTileIndexExplored({x: x, y: y});
						for (var kx2 = x - 1; kx2 <= x + 1; kx2++) {
							if (kx2 < 0 || kx2 >= nx) continue;
							var kc2 = tm[kx2];
							for (var ky2 = y - 1; ky2 <= y + 1; ky2++) {
								if (ky2 < 0 || ky2 >= ny) continue;
								var kt2 = kc2[ky2];
								if (!rf3TileTransp(kt2)) {
									kt2.visible = true;
									if (!kt2.explored) gs.setTileIndexExplored({x: kx2, y: ky2});
								}
							}
						}
					}
				}
			}
		};
		// M56: Track objectList mutations so updateGlobalTurn skips ~145 inert objects/turn.
		var _actObjRev = 1, _actObjLastRev = -1, _actObjListRef = null, _actObjListLen = -1;
		var _actObjFirst = null, _actObjLast = null, _actObjs = [];
		var _origObjUpdateTurn = (typeof DefaultObject === 'function' && DefaultObject.prototype) ? DefaultObject.prototype.updateTurn : null;
		if (gs.updateGlobalTurn && !gs.__rf56OrigUpdateGlobalTurn) {
			var _origUGT = gs.updateGlobalTurn;
			gs.__rf56OrigUpdateGlobalTurn = _origUGT;
			gs.updateGlobalTurn = function () {
				if (window.__rf3DisableTurnSlim) return _origUGT.call(this);
				gs.turn += 1;
				var cl = this.cloudList;
				for (var ci = cl.length - 1; ci >= 0; ci--) {
					if (cl[ci].isAlive) cl[ci].updateTurn();
				}
				var ol = this.objectList, olen = ol.length;
				if (_actObjRev !== _actObjLastRev || ol !== _actObjListRef || olen !== _actObjListLen ||
				    (olen > 0 && (ol[0] !== _actObjFirst || ol[olen - 1] !== _actObjLast))) {
					_actObjs.length = 0;
					for (var oi = 0; oi < olen; oi++) {
						var ob = ol[oi];
						if (ob && ob.updateTurn && (ob.updateTurn !== _origObjUpdateTurn || (ob.type && ob.type.updateTurn))) {
							_actObjs.push(ob);
						}
					}
					_actObjLastRev = _actObjRev; _actObjListRef = ol; _actObjListLen = olen;
					_actObjFirst = olen > 0 ? ol[0] : null;
					_actObjLast = olen > 0 ? ol[olen - 1] : null;
				}
				for (var ai = 0; ai < _actObjs.length; ai++) {
					var aob = _actObjs[ai];
					if (aob && aob.updateTurn) aob.updateTurn();
				}
				var chl = this.characterList;
				for (var chi = 0; chi < chl.length; chi++) {
					if (chl[chi].isAlive) chl[chi].updateTurn();
				}
				levelController.updateTurn();
				this.calculateLoS();
			};
		}
		// Bump _utmsDirty / dirty-box & _losEnvDirty whenever world tile/object/item/cloud state changes.
		var fullDirtyMethods = ['createTileMapSprites', 'destroyLevel', 'exploreMap'];
		for (var fm = 0; fm < fullDirtyMethods.length; fm++) (function (mn) {
			var fn = gs[mn];
			if (typeof fn === 'function') {
				gs[mn] = function () {
					_losEnvDirty++;
					_actObjRev++;
					if (mn === 'destroyLevel') _actObjs.length = 0;
					markUtmsFull();
					return fn.apply(this, arguments);
				};
			}
		})(fullDirtyMethods[fm]);
		var tileDirtyMethods = ['setTileType', 'setTileIndexExplored',
			'createObject', 'destroyObject', 'createFloorItem',
			'destroyFloorItem', 'createCloud', 'destroyCloud'];
		for (var dm = 0; dm < tileDirtyMethods.length; dm++) (function (mn) {
			var fn = gs[mn];
			var affectsLos = (mn !== 'setTileIndexExplored' && mn !== 'createFloorItem' && mn !== 'destroyFloorItem');
			var affectsObj = (mn === 'createObject' || mn === 'destroyObject');
			if (typeof fn === 'function') {
				gs[mn] = function (arg0) {
					if (affectsLos) _losEnvDirty++;
					if (affectsObj) _actObjRev++;
					if (_utmsFull && !window.__rf3DisableM95Opt) {
						_utmsDirty++;
					} else {
						var idx = arg0 && typeof arg0.x === 'number' ? arg0 : (arg0 && arg0.tileIndex ? arg0.tileIndex : null);
						if (idx && typeof idx.x === 'number' && typeof idx.y === 'number') {
							markUtmsBox(idx.x, idx.y, idx.x, idx.y);
						} else {
							markUtmsFull();
						}
					}
					return fn.apply(this, arguments);
				};
			}
		})(tileDirtyMethods[dm]);
		if (typeof DefaultObject !== 'undefined' && DefaultObject && DefaultObject.prototype &&
		    !DefaultObject.prototype.__rf54LosHooked) {
			var objLosMethods = ['openDoor', 'closeDoor', 'openContainer', 'setIsFull', 'stepOn'];
			for (var om = 0; om < objLosMethods.length; om++) (function (mn) {
				var fn = DefaultObject.prototype[mn];
				if (typeof fn === 'function') {
					DefaultObject.prototype[mn] = function () {
						_losEnvDirty++;
						if (this && this.tileIndex) markUtmsBox(this.tileIndex.x, this.tileIndex.y, this.tileIndex.x, this.tileIndex.y);
						else markUtmsFull();
						return fn.apply(this, arguments);
					};
				}
			})(objLosMethods[om]);
			DefaultObject.prototype.__rf54LosHooked = true;
		}
		gs.__rf3OrigUpdateTileMapSprites = gs.updateTileMapSprites;
		gs.__rf3FastUTMS = rf3FastUpdateTileMapSprites;
		_utmsOrig = window.__rf3UseOrigUTMS ? gs.updateTileMapSprites : rf3FastUpdateTileMapSprites;
		gs.updateTileMapSprites = function () {
			var c = game.camera.position;
			var cx = Math.floor(c.x / 40), cy = Math.floor(c.y / 40);
			var turn = gs.turn | 0, zn = gs.zoneName || '', zl = gs.zoneLevel | 0;
			var force = (++_utmsTick % 120) === 0;
			if (force) _utmsFull = true;
			if (!force && cx === _utmsCx && cy === _utmsCy && turn === _utmsTurn &&
			    _utmsDirty === _utmsLastDirty && zn === _utmsZone && zl === _utmsLvl)
				return;
			_utmsCx = cx; _utmsCy = cy; _utmsTurn = turn;
			_utmsLastDirty = _utmsDirty; _utmsZone = zn; _utmsLvl = zl;
			R44_FLOOR_REFRESH = true;
			return _utmsOrig.apply(this, arguments);
		};
		var _changeLevelOrig = gs.changeLevel;
		gs.changeLevel = function (toZoneName, toZoneLevel) {
			_losEnvDirty++;
			markUtmsFull();
			_rf87InChangeLevel++;
			_rf87GcRanInChangeLevel = false;
			var didTransUI95 = false;
			if (!window.__rf3DisableM95Opt && window.__rf3BootUI && window.__rf59BootDone &&
			    _rf87InChangeLevel === 1 && gs.globalState === 'GAME_STATE' &&
			    typeof __rf3 !== 'undefined' && __rf3 && typeof __rf3.boot_present === 'function') {
				var transMsg95 = '正在加载地图...';
				if (this.zoneName && this.zoneName === toZoneName &&
				    typeof this.zoneLevel === 'number' && typeof toZoneLevel === 'number') {
					if (toZoneLevel > this.zoneLevel) transMsg95 = '正在进入下一层...';
					else if (toZoneLevel < this.zoneLevel) transMsg95 = '正在进入上一层...';
				}
				try {
					__rf3.boot_present(transMsg95, true);
					didTransUI95 = true;
				} catch (e) {}
			}
			var r;
			try {
				r = _changeLevelOrig.apply(this, arguments);
			} finally {
				_rf87InChangeLevel--;
				if (didTransUI95) {
					try { __rf3.boot_present(null, false); } catch (e2) {}
				}
			}
			/* Do NOT call gs.calculateLoS(true) here: every real caller
			 * (newGame, zoneTo, player.load, fallDownPit, pitTrapActivate) calls
			 * changeLevel BEFORE moving gs.pc via snapToTileIndex/teleportTo, and
			 * then runs LoS + miniMap.refresh itself. Running LoS here ran at
			 * (0,0) on newGame/load (revealing a 2x2 CaveWall block at the map
			 * corner) and at the previous floor's coordinates on zone transitions
			 * (creating isolated explored wall islands on the new floor). */
			if (('gc_hint' in __rf3) && __rf3.gc_hint && !_rf87GcRanInChangeLevel) __rf3.gc_hint();
			return r;
		};
		// M54: step_slim wrappers (independently toggleable via __rf3DisableStepSlim).
		if (typeof HUD !== 'undefined' && HUD && HUD.prototype && !HUD.prototype.__rf54StepSlim) {
			if (HUD.prototype.refreshDebugText) {
				var _origDebugText = HUD.prototype.refreshDebugText;
				HUD.prototype.__rf54OrigRefreshDebugText = _origDebugText;
				HUD.prototype.refreshDebugText = function () {
					if (window.__rf3DisableStepSlim || !game || !game.input || !game.input.activePointer || !game.camera)
						return _origDebugText.call(this);
					var show = !!gs.debugProperties.showDebugText;
					if (!show) {
						if (this.debugText) this.debugText.visible = false;
						this.__rf54DbgCache = null;
						return;
					}
					var p = game.input.activePointer, cam = game.camera;
					var ptx = Math.floor((p.x + cam.x) / TILE_SIZE);
					var pty = Math.floor((p.y + cam.y) / TILE_SIZE);
					var t = gs.turn, fps = game.time.fps;
					var c = this.__rf54DbgCache;
					var exploring = !!(gs.pc && gs.pc.isExploring);
					var nowMs = (typeof __rf3 !== 'undefined' && __rf3 && typeof __rf3.now === 'function')
						? __rf3.now() : Date.now();
					if (c && c.txt === this.debugText && this.debugText && this.debugText.visible) {
						if (c.px === ptx && c.py === pty && c.t === t && c.fps === fps)
							return;
						// M89: During Auto-Explore the camera glides every frame, churning debugText GPU
						// textures every step (44+ allocs/evictions per 24 steps). Debounce to 250 ms while
						// pointer stays stationary in Auto-Explore; refresh immediately on move or stop.
						if (exploring && !window.__rf3DisableAutoExploreSmooth &&
						    c.rawPx === p.x && c.rawPy === p.y && (nowMs - c.ms) < 250) {
							return;
						}
					}
					_origDebugText.call(this);
					if (!c) this.__rf54DbgCache = { px: ptx, py: pty, t: t, fps: fps, txt: this.debugText, rawPx: p.x, rawPy: p.y, ms: nowMs };
					else { c.px = ptx; c.py = pty; c.t = t; c.fps = fps; c.txt = this.debugText; c.rawPx = p.x; c.rawPy = p.y; c.ms = nowMs; }
				};
			}
			if (HUD.prototype.getDescUnderPointer) {
				var _origGetDesc = HUD.prototype.getDescUnderPointer;
				HUD.prototype.__rf54OrigGetDesc = _origGetDesc;
				HUD.prototype.getDescUnderPointer = function () {
					if (window.__rf3DisableStepSlim || !this.group || this.group.x !== 0)
						return _origGetDesc.call(this);
					var p = game.input.activePointer, st = gs.state, pc = gs.pc;
					var seLen = (pc && pc.statusEffects && pc.statusEffects.list) ? pc.statusEffects.list.length : 0;
					// Fast path 1 (M54/M89): pointer strictly in world area (x < HUD_START_X - 2) skips all HUD
					// widgets directly, and caches getTileDescUnderCursor() across gliding/stationary frames.
					if (st === 'GAME_STATE' && p && p.x < HUD_START_X - 2) {
						if (seLen > 0) {
							var se = this.getStatusEffectDescUnderPointer();
							if (se) return se;
						}
						if (!window.__rf3DisableTurnSlim && !window.__rf3DisableAutoExploreSmooth &&
						    gs.tileMap && gs.cursorTileIndex && typeof gs.isPointerInWorld === 'function' &&
						    !p.isDown && !p.justDown && !p.justUp) {
							var inW = !!gs.isPointerInWorld();
							var ctx = gs.cursorTileIndex.x, cty = gs.cursorTileIndex.y;
							var tile = inW ? gs.getTile(ctx, cty) : null;
							if (!tile || !tile.character) {
								var tobj = tile ? tile.object : null;
								var tobjSt = tobj ? (1 + (tobj.isOpen ? 2 : 0) + (tobj.isFull ? 4 : 0)) : 0;
								var wpcx = pc ? pc.tileIndex.x : -1, wpcy = pc ? pc.tileIndex.y : -1;
								var wc = this.__rf89WorldDescCache;
								if (wc && wc.inW === inW && wc.ctx === ctx && wc.cty === cty &&
								    wc.turn === gs.turn && wc.los === _losEnvDirty && wc.act === gs.activeCharacter &&
								    wc.pcx === wpcx && wc.pcy === wpcy && wc.tile === tile &&
								    (!tile || (wc.vis === tile.visible && wc.exp === tile.explored &&
								               wc.tt === tile.type && wc.obj === tobj && wc.objSt === tobjSt &&
								               wc.item === tile.item && wc.cloud === tile.cloud))) {
									return wc.val;
								}
								var wres = this.getTileDescUnderCursor() || '';
								if (!wc) wc = this.__rf89WorldDescCache = {};
								wc.inW = inW; wc.ctx = ctx; wc.cty = cty;
								wc.turn = gs.turn; wc.los = _losEnvDirty; wc.act = gs.activeCharacter;
								wc.pcx = wpcx; wc.pcy = wpcy; wc.tile = tile;
								if (tile) {
									wc.vis = tile.visible; wc.exp = tile.explored; wc.tt = tile.type;
									wc.obj = tobj; wc.objSt = tobjSt; wc.item = tile.item; wc.cloud = tile.cloud;
								}
								wc.val = wres;
								return wres;
							}
						}
						return this.getTileDescUnderCursor() || '';
					}
					// Fast path 2 (M56/M88): pointer on the fixed HUD panel during GAME_STATE, or anywhere
					// in CHARACTER_MENU_STATE (where game turns pause while the menu is open).
					var isCharMenu = (st === 'CHARACTER_MENU_STATE' && gs.characterMenu);
					var canCacheDesc = !window.__rf3DisableTurnSlim && (st === 'GAME_STATE' || isCharMenu) && p && pc &&
						!p.isDown && !p.justDown && !p.justUp;
					var dcache = canCacheDesc ? this.__rf56DescCache : null;
					var uiRev = canCacheDesc && RF3_UI_REV ? RF3_UI_REV() : -1;
					var qItem = canCacheDesc && pc.inventory && pc.inventory.quickWeaponSlot ? pc.inventory.quickWeaponSlot.item : null;
					var ptx = canCacheDesc ? pc.tileIndex.x : -1, pty = canCacheDesc ? pc.tileIndex.y : -1;
					var gGold = canCacheDesc && pc.inventory ? pc.inventory.gold : 0;
					var gKeys = canCacheDesc && pc.inventory ? pc.inventory.keys : 0;
					var cmRev = isCharMenu ? (gs.characterMenu.__rf88RefreshRev | 0) : 0;
					var cmCur = isCharMenu ? gs.characterMenu.itemOnCursor : null;
					var cmAb = isCharMenu ? gs.characterMenu.abilityIndexOnCursor : -1;
					if (dcache && uiRev >= 0 &&
					    dcache.st === st &&
					    dcache.px === p.x && dcache.py === p.y &&
					    dcache.turn === gs.turn && dcache.act === gs.activeCharacter &&
					    dcache.ptx === ptx && dcache.pty === pty && dcache.uiRev === uiRev &&
					    dcache.los === _losEnvDirty && dcache.hp === pc.currentHp && dcache.mp === pc.currentMp &&
					    dcache.food === pc.currentFood && dcache.selAb === pc.selectedAbility &&
					    dcache.selIt === pc.selectedItem && dcache.qItem === qItem && dcache.seLen === seLen &&
					    dcache.gold === gGold && dcache.keys === gKeys &&
					    dcache.cmRev === cmRev && dcache.cmCur === cmCur && dcache.cmAb === cmAb &&
					    dcache.tp === pc.talentPoints && dcache.sp === pc.skillPoints &&
					    (dcache.hoverKind === 0 || (isCharMenu && dcache.hoverKind === 3))) {
						return dcache.val;
					}
					var resStr = '', hoverKind = 0;
					{
						// Deduplicate double evaluations from upstream getDescUnderPointer:
						var ab = this.abilityBar.getAbilityUnderPointer();
						if (ab) { resStr = gs.abilityDesc(ab); hoverKind = 1; }
						else {
							var it = this.getItemUnderPointer();
							if (it) { resStr = it.toLongDesc(); hoverKind = 1; }
							else if (this.quickWeaponSlot.isPointerOver()) {
								resStr = gs.pc.inventory.quickWeaponSlot.hasItem()
									? gs.pc.inventory.quickWeaponSlot.item.toLongDesc()
									: '快速武器槽:\n放置武器在此处，右键使用攻击。';
								hoverKind = 1;
							} else {
								var mm = this.miniMap.getDescUnderPointer();
								if (mm) { resStr = mm; hoverKind = 0; }
								else {
									var se2 = seLen > 0 ? this.getStatusEffectDescUnderPointer() : null;
									if (se2) { resStr = se2; hoverKind = 2; }
									else {
										var bd = this.getButtonDescUnderPointer();
										if (bd) { resStr = bd; hoverKind = 0; }
										else if (st === 'CHARACTER_MENU_STATE') {
											hoverKind = 3;
											var ta = gs.characterMenu.getTalentDescUnderPointer();
											if (ta) resStr = ta;
											else {
												var sk = gs.characterMenu.getSkillDescUnderPointer();
												if (sk) resStr = sk;
												else if (gs.characterMenu.isPointerOverStats()) resStr = gs.characterMenu.getStatDescUnderPointer();
												else resStr = this.getTileDescUnderCursor() || '';
											}
										} else if (st === 'DIALOG_MENU_STATE') {
											var dd = gs.dialogMenu.getDescUnderPointer();
											resStr = dd || (this.getTileDescUnderCursor() || '');
										} else {
											resStr = this.getTileDescUnderCursor() || '';
										}
									}
								}
							}
						}
					}
					if (canCacheDesc && uiRev >= 0) {
						if (!dcache) dcache = this.__rf56DescCache = {};
						dcache.st = st;
						dcache.px = p.x; dcache.py = p.y;
						dcache.turn = gs.turn; dcache.act = gs.activeCharacter;
						dcache.ptx = ptx; dcache.pty = pty; dcache.uiRev = uiRev;
						dcache.los = _losEnvDirty; dcache.hp = pc.currentHp; dcache.mp = pc.currentMp;
						dcache.food = pc.currentFood; dcache.selAb = pc.selectedAbility;
						dcache.selIt = pc.selectedItem; dcache.qItem = qItem; dcache.seLen = seLen;
						dcache.gold = gGold; dcache.keys = gKeys;
						dcache.cmRev = cmRev; dcache.cmCur = cmCur; dcache.cmAb = cmAb;
						dcache.tp = pc.talentPoints; dcache.sp = pc.skillPoints;
						dcache.hoverKind = hoverKind; dcache.val = resStr;
					} else if (this.__rf56DescCache) {
						this.__rf56DescCache = null;
					}
					return resStr;
				};
			}
			HUD.prototype.__rf54StepSlim = true;
		}
		if (gs.updateHUDTileSprites && !gs.__rf54OrigUpdateHUDTiles) {
			var _origHUDTiles = gs.updateHUDTileSprites;
			gs.__rf54OrigUpdateHUDTiles = _origHUDTiles;
			var _htsWasEmpty = false, _htsPx = -99999, _htsPy = -99999, _htsTurn = -1, _htsAbLen = -1, _htsConLen = -1, _htsState = '';
			gs.updateHUDTileSprites = function () {
				if (window.__rf3DisableStepSlim) { _htsWasEmpty = false; return _origHUDTiles.call(this); }
				var p = game.input.activePointer;
				if (_htsWasEmpty && this.state === 'GAME_STATE' && _htsState === 'GAME_STATE' &&
				    !this.keyBoardMode && !this.isPointerInWorld() && p &&
				    p.x === _htsPx && p.y === _htsPy && this.turn === _htsTurn &&
				    this.HUD && this.HUD.abilityBar.abilitySlots.length === _htsAbLen &&
				    this.HUD.consumableList.uiItemSlots.length === _htsConLen) {
					var pt = this.pointerTileIndex();
					this.cursorTileIndex.x = pt.x;
					this.cursorTileIndex.y = pt.y;
					this.cursorSprite.x = pt.x * TILE_SIZE;
					this.cursorSprite.y = pt.y * TILE_SIZE;
					return;
				}
				_origHUDTiles.call(this);
				var anyVis = !!(this.cursorSprite && this.cursorSprite.visible);
				if (!anyVis && this.targetSprites) {
					for (var ti = 0; ti < this.targetSprites.length; ti++) { if (this.targetSprites[ti].visible) { anyVis = true; break; } }
				}
				if (!anyVis && this.targetLineSprites) {
					for (var li = 0; li < this.targetLineSprites.length; li++) { if (this.targetLineSprites[li].visible) { anyVis = true; break; } }
				}
				_htsWasEmpty = !anyVis && this.state === 'GAME_STATE' && !this.keyBoardMode && !this.isPointerInWorld();
				_htsPx = p ? p.x : -99999; _htsPy = p ? p.y : -99999;
				_htsTurn = this.turn; _htsState = this.state;
				_htsAbLen = this.HUD ? this.HUD.abilityBar.abilitySlots.length : -1;
				_htsConLen = this.HUD ? this.HUD.consumableList.uiItemSlots.length : -1;
			};
		}
		if (gs.updateCharacterFrames && !gs.__rf54OrigUpdateCharFrames) {
			var _origUCF = gs.updateCharacterFrames;
			gs.__rf54OrigUpdateCharFrames = _origUCF;
			gs.updateCharacterFrames = function () {
				if (window.__rf3DisableStepSlim || !this.pc || !this.characterList)
					return _origUCF.call(this);
				var list = this.characterList, pc = this.pc, turn = this.turn, ts = TILE_SIZE;
				var turnSlim = !window.__rf3DisableTurnSlim;
				var pcx = pc.tileIndex.x, pcy = pc.tileIndex.y, pcTel = !!pc.isTelepathic;
				var showM = !!this.debugProperties.showCharactersOnMap, mapV = !!this.debugProperties.mapVisible;
				var losD = _losEnvDirty;
				for (var i = 0; i < list.length; i++) {
					var c = list[i];
					if (!c.isAlive) continue;
					var b = c.body;
					if (b && b.state === 'WAITING' && b.offset.x === 0 && b.offset.y === 0 &&
					    !c.isMultiMoving && !b.isKnockBack &&
					    c.popUpQueue.length === 0 && c.popUpTimer === 0 &&
					    c.eventQueue && c.eventQueue.eventQueue && c.eventQueue.eventQueue.length === 0 &&
					    b.position.x === (b.tileIndex.x + 0.5) * ts &&
					    b.position.y === (b.tileIndex.y + 0.5) * ts) {
						if (c !== pc &&
						    c.sprite && !c.sprite.visible &&
						    c.hpText && !c.hpText.visible &&
						    c.statusText && !c.statusText.visible &&
						    c.ringSprite && !c.ringSprite.visible &&
						    (!c.light || !c.light.sprite || !c.light.sprite.visible) &&
						    (c._rf54Turn === turn || !window.__rf3DisableAutoExploreSmooth) &&
						    c.sprite.x === b.position.x && c.sprite.y === b.position.y &&
						    !pc.canSeeCharacter(c)) {
							continue;
						}
						// M56: Skip redundant updateFrame (and its per-frame new Phaser.Rectangle crop)
						// for stationary WAITING visible characters when every visual dependency is identical.
						var fc = turnSlim ? c._rf56FC : null;
						if (fc && fc.turn === turn && fc.los === losD && fc.pcx === pcx && fc.pcy === pcy &&
						    fc.pcTel === pcTel && fc.showM === showM && fc.mapV === mapV &&
						    fc.tx === c.tileIndex.x && fc.ty === c.tileIndex.y &&
						    fc.px === b.position.x && fc.py === b.position.y && fc.face === b.facing &&
						    fc.hp === c.currentHp && fc.hid === !!c.isHidden && fc.slp === !!c.isAsleep &&
						    fc.agr === !!c.isAgroed && fc.run === !!c.isRunning && fc.fac === c.faction &&
						    fc.tf === (c.type ? c.type.frame : -1) && fc.cls === c.npcClassType &&
						    fc.sum === c.summonerID && fc.lt === c.light &&
						    c.statusEffects && c.statusEffects.list && c.statusEffects.list.length === 0 &&
						    c.sprite && c.sprite.visible === fc.svis && c.sprite.x === fc.sx && c.sprite.y === fc.sy &&
						    c.sprite.frame === fc.sf) {
							continue;
						}
					}
					c.updateFrame();
					c._rf54Turn = turn;
					if (turnSlim && b && b.state === 'WAITING' && b.offset.x === 0 && b.offset.y === 0 &&
					    !c.isMultiMoving && !b.isKnockBack && c.popUpQueue.length === 0 && c.popUpTimer === 0 &&
					    c.eventQueue && c.eventQueue.eventQueue && c.eventQueue.eventQueue.length === 0 &&
					    c.statusEffects && c.statusEffects.list && c.statusEffects.list.length === 0 &&
					    c.sprite) {
						var fc2 = c._rf56FC;
						if (!fc2) fc2 = c._rf56FC = {};
						fc2.turn = turn; fc2.los = losD; fc2.pcx = pcx; fc2.pcy = pcy;
						fc2.pcTel = pcTel; fc2.showM = showM; fc2.mapV = mapV;
						fc2.tx = c.tileIndex.x; fc2.ty = c.tileIndex.y;
						fc2.px = b.position.x; fc2.py = b.position.y; fc2.face = b.facing;
						fc2.hp = c.currentHp; fc2.hid = !!c.isHidden; fc2.slp = !!c.isAsleep;
						fc2.agr = !!c.isAgroed; fc2.run = !!c.isRunning; fc2.fac = c.faction;
						fc2.tf = c.type ? c.type.frame : -1; fc2.cls = c.npcClassType;
						fc2.sum = c.summonerID; fc2.lt = c.light;
						fc2.svis = c.sprite.visible; fc2.sx = c.sprite.x; fc2.sy = c.sprite.y; fc2.sf = c.sprite.frame;
					} else if (c._rf56FC) {
						c._rf56FC = null;
					}
				}
			};
		}
		// M89: Zero-allocation Character.prototype.updateFrame + fast distance early-out in NPC.detectPlayerPercent.
		if (typeof Character === 'function' && Character.prototype && Character.prototype.updateFrame &&
		    !Character.prototype.__rf89OrigUpdateFrame) {
			var _origCharUF = Character.prototype.updateFrame;
			Character.prototype.__rf89OrigUpdateFrame = _origCharUF;
			var _rf89CropFull = null, _rf89CropSub = null;
			Character.prototype.updateFrame = function () {
				if (window.__rf3DisableAutoExploreSmooth || window.__rf3DisableStepSlim)
					return _origCharUF.call(this);
				var b = this.body, sp = this.sprite;
				b.onUpdateFrame();
				var sx = b.position.x + Math.round(b.offset.x);
				var sy = b.position.y + Math.round(b.offset.y);
				if (this.type.name === 'CryptAltar') sy += 1;
				sp.x = sx; sp.y = sy;
				if (this.light) {
					this.light.sprite.x = sx;
					this.light.sprite.y = sy;
				}
				var wantSx = (b.facing === 'RIGHT' || this.type.dontFace) ? SCALE_FACTOR : -SCALE_FACTOR;
				if (sp.scale.x !== wantSx || sp.scale.y !== SCALE_FACTOR) {
					sp.scale.setTo(wantSx, SCALE_FACTOR);
				}
				var sub = (gs.isIndexUncoveredLiquid(this.tileIndex) && !this.isFlying) ? 1 : 0;
				if (this.__rf89Sub !== sub) {
					if (!_rf89CropFull) {
						_rf89CropFull = new Phaser.Rectangle(0, 0, TILE_SIZE / 2, TILE_SIZE / 2);
						_rf89CropSub = new Phaser.Rectangle(0, 0, TILE_SIZE / 2, TILE_SIZE / 3);
					}
					this.__rf89Sub = sub;
					sp.crop(sub ? _rf89CropSub : _rf89CropFull);
				}
				var wantFr = (this.statusEffects && this.statusEffects.list && this.statusEffects.list.length > 0 &&
				              this.statusEffects.has('HideInShell')) ? (this.type.frame + 1) : this.type.frame;
				if (sp.frame !== wantFr) sp.frame = wantFr;
				if ((this.isMultiMoving || b.isKnockBack) && gs.gameTime() % 2 === 0) {
					gs.createParticle(sp.position, { frame: PARTICLE_FRAMES.WHITE, duration: 30, fadePct: 0.5 });
				}
				var vis = gs.pc ? (this.isAlive && gs.pc.canSeeCharacter(this) || this === gs.pc) : true;
				this.setVisible(vis);
				if (this.faction === FACTION.NEUTRAL || this.faction === FACTION.DESTRUCTABLE) {
					this.hpText.visible = false;
					this.statusText.visible = false;
					this.ringSprite.visible = false;
				}
				if (vis || this.hpText.visible || this.statusText.visible || this.ringSprite.visible ||
				    this.updateUIFrame !== Character.prototype.updateUIFrame) {
					this.updateUIFrame();
				}
				if (this.popUpQueue.length > 0 || this.popUpTimer > 0) {
					this.processPopUpText();
				}
				if (this.eventQueue && this.eventQueue.eventQueue && this.eventQueue.eventQueue.length > 0) {
					this.eventQueue.updateFrame();
				}
			};
		}
		if (typeof NPC === 'function' && NPC.prototype && NPC.prototype.detectPlayerPercent &&
		    !NPC.prototype.__rf89OrigDetectPlayer) {
			var _origDetectPlayer = NPC.prototype.detectPlayerPercent;
			NPC.prototype.__rf89OrigDetectPlayer = _origDetectPlayer;
			NPC.prototype.detectPlayerPercent = function () {
				if (window.__rf3DisableAutoExploreSmooth || !gs || !gs.pc)
					return _origDetectPlayer.call(this);
				var dx = gs.pc.tileIndex.x - this.tileIndex.x;
				var dy = gs.pc.tileIndex.y - this.tileIndex.y;
				var d2 = dx * dx + dy * dy;
				var maxR = MAX_AGRO_RANGE;
				if (d2 > maxR * maxR) return 0;
				if (!gs.isRayClear(this.tileIndex, gs.pc.tileIndex)) return 0;
				if (this.statusEffects && this.statusEffects.list && this.statusEffects.list.length > 0 &&
				    this.statusEffects.has('DeepSleep')) return 0;
				var dist = Math.sqrt(d2);
				var pcStealth = dist + gs.pc.stealth * 2.6;
				var npcPerception;
				if (this.isAsleep) {
					if (dist > 1) return 0;
					npcPerception = 1;
				} else {
					npcPerception = maxR * 0.3 + (this.type.level - 1);
				}
				return Math.max(0, Math.min(0.95, (npcPerception / pcStealth) * 0.5));
			};
		}
		// M95 (P2): Dormant offscreen NPC updateStats/updateTurn/chooseAction fast-paths +
		// zero-shift updateParticles & idle updateDamageText (100% RNG and state parity).
		if (typeof NPC === 'function' && NPC.prototype && NPC.prototype.updateStats &&
		    !NPC.prototype.__rf95OrigUpdateStats) {
			var _origNpcUpdateStats95 = NPC.prototype.updateStats;
			NPC.prototype.__rf95OrigUpdateStats = _origNpcUpdateStats95;
			NPC.prototype.updateStats = function () {
				var r = _origNpcUpdateStats95.apply(this, arguments);
				var clean = !this.characterClass && !this.race && !this.inventory && !this.talents &&
					!this.religion && !this.hasRage &&
					(!this.statusEffects || !this.statusEffects.list || this.statusEffects.list.length === 0) &&
					(!this.summonIDList || this.summonIDList.length === 0);
				if (clean && this.abilities && this.abilities.list) {
					var abl = this.abilities.list;
					for (var ai = 0; ai < abl.length; ai++) {
						if (abl[ai] && abl[ai].isOn) { clean = false; break; }
					}
				}
				if (clean) {
					this._rf95StatsClean = true;
					this._rf95CleanType = this.type;
					this._rf95CleanCls = this.npcClassType;
					this._rf95CleanLvl = this.level;
					this._rf95CleanMaxMp = this.maxMp;
				} else {
					this._rf95StatsClean = false;
				}
				return r;
			};
		}
		if (typeof NPC === 'function' && NPC.prototype && NPC.prototype.updateTurn &&
		    !NPC.prototype.__rf95OrigUpdateTurn) {
			var _origNpcUpdateTurn95 = NPC.prototype.updateTurn;
			NPC.prototype.__rf95OrigUpdateTurn = _origNpcUpdateTurn95;
			NPC.prototype.updateTurn = function () {
				if (window.__rf3DisableM95Opt || window.__rf3DisableAutoExploreSmooth || !gs) {
					return _origNpcUpdateTurn95.apply(this, arguments);
				}
				if (!this.isAlive) return;
				if (!this.isAgroed && this.type && !this.type.updateTurn &&
				    !(this.npcClassType && this.npcClassType.updateTurn) &&
				    !this.summonerID && this.poisonDamage === 0 &&
				    this.statusEffects && this.statusEffects.list && this.statusEffects.list.length === 0 &&
				    this.tileIndex) {
					var tile = gs.getTile(this.tileIndex);
					if (tile && tile.character === this && !tile.cloud && tile.type) {
						var tn = tile.type.name, tobj = tile.object;
						if (tn !== 'Lava' && tn !== 'ToxicWaste' && tn !== 'Water' &&
						    (!tobj || (!tobj.type.hasOwnProperty('isUnstable') && tobj.type.name !== 'Oil'))) {
							if (!this.type.noRegen) {
								this.hpRegenTimer += 1;
								if (this.hpRegenTimer >= this.hpRegenTime) {
									if (this.currentHp < this.maxHp) this.healHp(1);
									this.hpRegenTimer = 0;
								}
							}
							var abList = this.abilities && this.abilities.list;
							if (abList) {
								for (var ai = 0; ai < abList.length; ai++) {
									if (abList[ai] && abList[ai].coolDown > 0) abList[ai].coolDown -= 1;
								}
							}
							if (!(this._rf95StatsClean &&
							      this._rf95CleanType === this.type &&
							      this._rf95CleanCls === this.npcClassType &&
							      this._rf95CleanLvl === this.level &&
							      this._rf95CleanMaxMp === this.maxMp &&
							      !this.hasRage &&
							      (!this.summonIDList || this.summonIDList.length === 0))) {
								this.updateStats();
							}
							return;
						}
					}
				}
				return _origNpcUpdateTurn95.apply(this, arguments);
			};
		}
		if (typeof NPC === 'function' && NPC.prototype && NPC.prototype.chooseAction &&
		    !NPC.prototype.__rf95OrigChooseAction) {
			var _origNpcChooseAction95 = NPC.prototype.chooseAction;
			NPC.prototype.__rf95OrigChooseAction = _origNpcChooseAction95;
			NPC.prototype.chooseAction = function () {
				if (window.__rf3DisableM95Opt || window.__rf3DisableAutoExploreSmooth ||
				    !gs || !gs.pc || !gs.pc.tileIndex || !this.tileIndex) {
					return _origNpcChooseAction95.apply(this, arguments);
				}
				if (this.isAlive && !this.isAgroed && !this.lightningRodTileIndex &&
				    (!this.body || this.body.state !== 'MOVING') &&
				    (!this.actionQueue || this.actionQueue.length === 0)) {
					var dx = gs.pc.tileIndex.x - this.tileIndex.x;
					var dy = gs.pc.tileIndex.y - this.tileIndex.y;
					var maxR = MAX_AGRO_RANGE;
					if (dx * dx + dy * dy > maxR * maxR) {
						if (this.faction === FACTION.HOSTILE &&
						    (this.isStunned || this.isAsleep || this.isHidden || !this.isWandering)) {
							util.frac();
							this.endTurn(100);
							return;
						}
						if (!this.isSlowProjectile &&
						    (this.faction === FACTION.NEUTRAL || this.faction === FACTION.DESTRUCTABLE)) {
							this.endTurn(100);
							return;
						}
					}
				}
				return _origNpcChooseAction95.apply(this, arguments);
			};
		}
		if (typeof gs.updateParticles === 'function' && !gs.__rf95OrigUpdateParticles) {
			var _origUpdateParticles95 = gs.updateParticles;
			gs.__rf95OrigUpdateParticles = _origUpdateParticles95;
			gs.updateParticles = function () {
				if (window.__rf3DisableM95Opt) return _origUpdateParticles95.apply(this, arguments);
				var pl = this.particleList;
				if (!pl || pl.length === 0) return;
				var n = pl.length, w = 0, i;
				for (i = 0; i < n; i++) {
					if (pl[i].isAlive) {
						if (w !== i) pl[w] = pl[i];
						w++;
					}
				}
				if (w !== n) pl.length = w;
				for (i = 0; i < pl.length; i++) {
					pl[i].update();
				}
			};
		}
		if (typeof gs.updateDamageText === 'function' && typeof gs.initPopUpText === 'function' &&
		    !gs.__rf95OrigUpdateDamageText) {
			var _origUpdateDamageText95 = gs.updateDamageText;
			var _origInitPopUpText95 = gs.initPopUpText;
			var _rf95HasLivePopups = true;
			gs.__rf95OrigUpdateDamageText = _origUpdateDamageText95;
			gs.initPopUpText = function (text) {
				_rf95HasLivePopups = true;
				return _origInitPopUpText95.apply(this, arguments);
			};
			gs.updateDamageText = function () {
				if (window.__rf3DisableM95Opt) {
					_rf95HasLivePopups = true;
					return _origUpdateDamageText95.apply(this, arguments);
				}
				if (!_rf95HasLivePopups) return;
				var dts = this.damageTextSprites;
				if (!dts) return;
				var len = (typeof NUM_DAMAGE_TEXT_SPRITES === 'number') ? NUM_DAMAGE_TEXT_SPRITES : dts.length;
				var anyAlive = false;
				for (var i = 0; i < len; i++) {
					var sp = dts[i];
					if (sp.life === 0) {
						sp.isAlive = false;
						sp.visible = false;
					} else if (sp.life < 60) {
						sp.life -= 1;
						anyAlive = true;
					} else {
						sp.life -= 1;
						sp.y -= 1;
						anyAlive = true;
					}
				}
				_rf95HasLivePopups = anyAlive;
			};
		}
		// The main-menu background pan regenerates its level every time the camera reaches its
		// destination and count >= 300 (src/menu/menu-base.js:69-80: destroyLevel +
		// loadRandomMapAsBackground). On the web that is a ~1 s hitch every ~6 s; on Vita the
		// generation costs several seconds, which is the 12 s stall the user sees while sitting
		// on the title screen. Keeping count pinned below the threshold disables regeneration
		// only: the pan, destination picking and sorting all still run, the background just
		// stays the one level generated when the menu opened.
		if (typeof MainMenuBase !== 'undefined' && MainMenuBase && MainMenuBase.prototype &&
		    MainMenuBase.prototype.update && !MainMenuBase.prototype.__rf3NoBgRegen) {
			// M16/M96: Safe, exact pixel-center camera panning for MainMenuBase.
			// Upstream (src/menu/menu-base.js:72-95, 154-164) has three bugs:
			//  1. gs.getOpenIndexInLevel() can return null -> null deref or infinite while loop.
			//  2. open() sets camPos = tile * TILE_SIZE - TILE_SIZE / 2 (off by -1 tile; -20 out-of-bounds at tile 0).
			//  3. update() checks integer tile equality gs.vectorEqual(toTileIndex(camPos), camDestIndex) while
			//     advancing camPos along util.normal(toTileIndex(camPos), nextDest) from tile corners rather than
			//     centers, so steep diagonal paths step from (dx, dy-1) to (dx-1, dy) without ever matching
			//     (dx, dy) and fly forever into the (-1000..+3000) out-of-bounds black void!
			function mmbIsOpenPassable(x, y) {
				if (typeof gs.isIndexOpen === 'function' && gs.isIndexOpen(x, y)) return true;
				var t = (gs.tileMap && gs.tileMap[x]) ? gs.tileMap[x][y] : null;
				return !!(t && t.type && t.type.passable && !t.type.isPit && (!t.object || (t.object.isPassable && t.object.isPassable())));
			}
			function mmbPickOpenTile(excludeTile) {
				var nx = gs.numTilesX | 0, ny = gs.numTilesY | 0;
				var idx = null, i, x, y;
				for (i = 0; i < 50; i++) {
					var cand = (typeof gs.getOpenIndexInLevel === 'function') ? gs.getOpenIndexInLevel() : null;
					if (cand && cand.x >= 0 && cand.x < nx && cand.y >= 0 && cand.y < ny) {
						idx = cand;
						if (!excludeTile || cand.x !== excludeTile.x || cand.y !== excludeTile.y || i >= 40) break;
					}
				}
				if (!idx || (excludeTile && idx.x === excludeTile.x && idx.y === excludeTile.y)) {
					for (x = 1; x < nx - 1; x++) {
						for (y = 1; y < ny - 1; y++) {
							if (mmbIsOpenPassable(x, y)) {
								if (!idx) idx = { x: x, y: y };
								if (!excludeTile || x !== excludeTile.x || y !== excludeTile.y) return { x: x, y: y };
							}
						}
					}
					for (x = 0; x < nx && !idx; x++) {
						for (y = 0; y < ny && !idx; y++) {
							if (typeof gs.isPassable === 'function' && gs.isPassable({ x: x, y: y })) idx = { x: x, y: y };
						}
					}
				}
				if (!idx) {
					idx = { x: nx >> 1, y: ny >> 1 };
					if (!MainMenuBase.prototype.__rf3BgRetry) {
						MainMenuBase.prototype.__rf3BgRetry = 1;
						__rf3.log('mmb pan: no open tile, regenerating background');
						try { gs.destroyLevel(); gs.loadRandomMapAsBackground(); } catch (e2) {}
						MainMenuBase.prototype.__rf3BgRetry = 0;
					}
				}
				return idx;
			}
			function mmbSyncPan(mmb, resetStart) {
				if (!mmb || !gs || !(gs.numTilesX > 0) || !(gs.numTilesY > 0)) return;
				var nx = gs.numTilesX | 0, ny = gs.numTilesY | 0;
				var ts = (typeof TILE_SIZE === 'number' && TILE_SIZE > 0) ? TILE_SIZE : 40;
				var minPx = ts * 0.5, maxPx = Math.max(minPx, (nx - 0.5) * ts);
				var minPy = ts * 0.5, maxPy = Math.max(minPy, (ny - 0.5) * ts);
				if (resetStart || !mmb.camPos || !isFinite(mmb.camPos.x) || !isFinite(mmb.camPos.y) ||
				    mmb.camPos.x < 0 || mmb.camPos.x >= nx * ts || mmb.camPos.y < 0 || mmb.camPos.y >= ny * ts) {
					var st = mmbPickOpenTile(null);
					mmb.camPos = { x: (st.x + 0.5) * ts, y: (st.y + 0.5) * ts };
				}
				if (mmb.camPos.x < minPx) mmb.camPos.x = minPx;
				else if (mmb.camPos.x > maxPx) mmb.camPos.x = maxPx;
				if (mmb.camPos.y < minPy) mmb.camPos.y = minPy;
				else if (mmb.camPos.y > maxPy) mmb.camPos.y = maxPy;
				var curTile = { x: Math.floor(mmb.camPos.x / ts), y: Math.floor(mmb.camPos.y / ts) };
				if (resetStart || !mmb.camDestIndex || !isFinite(mmb.camDestIndex.x) || !isFinite(mmb.camDestIndex.y) ||
				    mmb.camDestIndex.x < 0 || mmb.camDestIndex.x >= nx || mmb.camDestIndex.y < 0 || mmb.camDestIndex.y >= ny) {
					mmb.camDestIndex = mmbPickOpenTile(curTile);
				}
				var destX = (mmb.camDestIndex.x + 0.5) * ts;
				var destY = (mmb.camDestIndex.y + 0.5) * ts;
				var dx = destX - mmb.camPos.x, dy = destY - mmb.camPos.y;
				var dist = Math.sqrt(dx * dx + dy * dy);
				if (dist <= 2.25) {
					mmb.camPos.x = destX;
					mmb.camPos.y = destY;
					curTile.x = mmb.camDestIndex.x;
					curTile.y = mmb.camDestIndex.y;
					mmb.camDestIndex = mmbPickOpenTile(curTile);
					destX = (mmb.camDestIndex.x + 0.5) * ts;
					destY = (mmb.camDestIndex.y + 0.5) * ts;
					dx = destX - mmb.camPos.x;
					dy = destY - mmb.camPos.y;
					dist = Math.sqrt(dx * dx + dy * dy);
				}
				if (!mmb.camVelocity) mmb.camVelocity = { x: 0, y: 0 };
				if (dist > 1e-6) {
					mmb.camVelocity.x = dx / dist;
					mmb.camVelocity.y = dy / dist;
				} else {
					mmb.camVelocity.x = 0;
					mmb.camVelocity.y = 0;
				}
			}
			MainMenuBase.prototype.__rf96SyncPan = function (resetStart) {
				mmbSyncPan(this, !!resetStart);
			};
			var _mmbUpdate = MainMenuBase.prototype.update;
			MainMenuBase.prototype.update = function () {
				this.count = 0;
				if (!gs || !gs.debugProperties || !gs.debugProperties.menuMap) {
					return _mmbUpdate.apply(this, arguments);
				}
				// Run submenu updates via _mmbUpdate with menuMap suppressed, then perform exact
				// pixel-center clamped panning so camPos can never miss camDestIndex or drift off-map.
				gs.debugProperties.menuMap = false;
				try {
					_mmbUpdate.apply(this, arguments);
				} catch (e) {
					if (!MainMenuBase.prototype.__rf3PanErr) {
						MainMenuBase.prototype.__rf3PanErr = 1;
						__rf3.log('mmb submenu repair: ' + e);
					}
				} finally {
					gs.debugProperties.menuMap = true;
				}
				mmbSyncPan(this, false);
				if (this.camPos && this.camVelocity) {
					var nx = gs.numTilesX | 0, ny = gs.numTilesY | 0;
					var ts = (typeof TILE_SIZE === 'number' && TILE_SIZE > 0) ? TILE_SIZE : 40;
					var minPx = ts * 0.5, maxPx = Math.max(minPx, (nx - 0.5) * ts);
					var minPy = ts * 0.5, maxPy = Math.max(minPy, (ny - 0.5) * ts);
					this.camPos.x += this.camVelocity.x * 2;
					this.camPos.y += this.camVelocity.y * 2;
					if (this.camPos.x < minPx) this.camPos.x = minPx;
					else if (this.camPos.x > maxPx) this.camPos.x = maxPx;
					if (this.camPos.y < minPy) this.camPos.y = minPy;
					else if (this.camPos.y > maxPy) this.camPos.y = maxPy;
					if (game && game.camera && typeof game.camera.focusOnXY === 'function') {
						game.camera.focusOnXY(this.camPos.x + 124, this.camPos.y);
					}
					if (typeof gs.updateTileMapSprites === 'function') gs.updateTileMapSprites();
					if (gs.objectSpritesGroup && typeof gs.objectSpritesGroup.sort === 'function') {
						gs.objectSpritesGroup.sort('y', Phaser.Group.SORT_ASCENDING);
					}
				}
			};
			// open() has the same unguarded null at menu-base.js:154 (tileIndex.x) and -TILE_SIZE/2 offset at :155.
			var _mmbOpen = MainMenuBase.prototype.open;
			if (_mmbOpen && !MainMenuBase.prototype.__rf3OpenFix) {
				MainMenuBase.prototype.open = function () {
					var r;
					try {
						r = _mmbOpen.apply(this, arguments);
					} catch (e) {
						this.group.visible = true;
					}
					// Title frames do not tick damage text. Expire the world-space pool
					// after the demo's final character update; keep its slots for Continue.
					var popups = gs.damageTextSprites;
					for (var i = 0; popups && i < popups.length; i++) {
						popups[i].life = 0;
						popups[i].isAlive = false;
						popups[i].visible = false;
					}
					if (gs && gs.debugProperties && gs.debugProperties.menuMap) {
						mmbSyncPan(this, true);
						if (this.camPos && game && game.camera && typeof game.camera.focusOnXY === 'function') {
							game.camera.focusOnXY(this.camPos.x + 124, this.camPos.y);
						}
						if (typeof gs.updateTileMapSprites === 'function') gs.updateTileMapSprites();
						if (gs.objectSpritesGroup && typeof gs.objectSpritesGroup.sort === 'function') {
							gs.objectSpritesGroup.sort('y', Phaser.Group.SORT_ASCENDING);
						}
					}
					return r;
				};
				MainMenuBase.prototype.__rf3OpenFix = true;
			}
			MainMenuBase.prototype.__rf3NoBgRegen = true;
		}
		// M70: Right-aligned M / C / E column, using the actual lower HUD slot size/art.
		// Keep the original Button instances, callbacks and context. Only their geometry,
		// skin and hit areas change; crisp labels use the unchanged device-baked font.
		function rf70StyleHudShortcuts(hud) {
			if (hud.__rf70Styled) return true;
			if (window.__rf3DisableHudShortcuts70 || !hud.group || !hud.weaponList ||
			    !hud.weaponList.uiItemSlots || !hud.weaponList.uiItemSlots.length ||
			    !hud.quickWeaponSlot || !hud.quickWeaponSlot.slotSprite ||
			    !hud.menuButton || !hud.characterMenuButton || !hud.exploreButton ||
			    !game.cache._sheets.UISlot) return false;
			var slots = hud.weaponList.uiItemSlots, ref = slots[0].slotSprite;
			var quick = hud.quickWeaponSlot.slotSprite;
			var w = ref.width, h = ref.height;
			if (!(w > 0 && h > 0)) return false;
			var pitch = h + SCALE_FACTOR;
			for (var si = 1; si < slots.length; si++) {
				if (slots[si].slotSprite.y > ref.y) {
					pitch = slots[si].slotSprite.y - ref.y;
					break;
				}
			}
			// E sits immediately above the first grid row, with the same gutter.
			// All three right edges coincide with the rightmost lower (quick weapon) slot.
			var x = quick.x + quick.width - w, top = ref.y - 3 * pitch;
			var buttons = [hud.menuButton, hud.characterMenuButton, hud.exploreButton];
			var names = ['M', 'C', 'E'], labels = [];
			for (var bi = 0; bi < buttons.length; bi++) {
				var b = buttons[bi];
				b.loadTexture('UISlot', ITEM_SLOT_FRAME);
				b.scale.setTo(ref.scale.x, ref.scale.y);
				b.anchor.setTo(0, 0);
				b.x = x;
				b.y = top + bi * pitch;
				b.setFrames(ITEM_SLOT_FRAME + 1, ITEM_SLOT_FRAME, ITEM_SLOT_FRAME + 1, ITEM_SLOT_FRAME);
				// createSmallButton's old 12x12 inset is no longer the visible button.
				b.hitArea = new Rectangle(0, 0, b._fw, b._fh);
				var label = gs.createText(x + w / 2, b.y + h / 2 + 2,
					names[bi], HUGE_WHITE_FONT, hud.group);
				label.anchor.setTo(0.5, 0.5);
				label.inputEnabled = false;
				labels.push(label);
			}
			hud.__rf70Shortcuts = {
				x: x, y: top, width: w, height: h, pitch: pitch,
				gap: pitch - h, firstSlotY: ref.y, order: names, labels: labels
			};
			hud.__rf70Styled = true;
			hud.__rf56DescCache = null;
			if (game.input.invalidateIndex) game.input.invalidateIndex();
			return true;
		}
		function rf70InstallHudShortcuts() {
			if (typeof HUD === 'undefined' || !HUD.prototype || !HUD.prototype.refresh || !HUD.prototype.open)
				return false;
			if (HUD.prototype.__rf70HudShortcuts) return true;
			var refresh70 = HUD.prototype.refresh, open70 = HUD.prototype.open;
			HUD.prototype.refresh = function () {
				rf70StyleHudShortcuts(this);
				return refresh70.apply(this, arguments);
			};
			HUD.prototype.open = function () {
				rf70StyleHudShortcuts(this);
				return open70.apply(this, arguments);
			};
			HUD.prototype.__rf70HudShortcuts = true;
			return true;
		}
		if (!rf70InstallHudShortcuts()) {
			var _rf70Timer = setInterval(function () { if (rf70InstallHudShortcuts()) clearInterval(_rf70Timer); }, 0);
		}
		// M60/M61 shared 1:1 device-pixel sculpted pixel-art bevel button texture builder.
		// M75: Finalize one-shot static UI BitmapData after upload: release the host g_bmp
		// slot + CPU RGBA scratch while keeping the GPU texture live in the renderer/cache.
		// Uses `in` before property access so strict Proxy unit-test mocks stay clean.
		function rf75CommitStaticBmp(bmp) {
			if (!bmp) return;
			if (bmp._bmp && typeof __rf3 !== 'undefined' && __rf3 && ('bmp_detach_tex' in __rf3) &&
			    typeof __rf3.bmp_detach_tex === 'function') {
				if (__rf3.bmp_detach_tex(bmp._bmp) > 0) {
					bmp._bmp = 0;
					return;
				}
			}
			if (!game.__rf60Bmps) game.__rf60Bmps = [];
			game.__rf60Bmps.push(bmp);
		}
		function rf75DiscardBmp(bmp) {
			if (bmp && typeof bmp.destroy === 'function') bmp.destroy();
		}
		// M89: Shared radial-gradient LightCircle texture + transient burst coalescing + burst SFX throttle.
		// Eliminates per-Shock/Fire/Torch 240x240 CPU gradient + GPU texture alloc/upload/destroy churn
		// (e.g. 75 x 230 KiB = 17.3 MiB during Storm Mage lightning over water), enables crisp hardware
		// PIXI.blendModes.ADD glows without whiteout stacking, and keeps permanent lights ambientStep-pure.
		var _RF89_NOOP = function () {};
		var _RF89_NOOP_BMP = { destroy: _RF89_NOOP };
		function rf89ParseHexRGB(color) {
			if (typeof color === 'number') return color & 0xffffff;
			if (typeof color !== 'string') return 0xffffff;
			var s = color.charAt(0) === '#' ? color.slice(1) : color;
			if (s.length === 3) {
				var r = parseInt(s.charAt(0), 16), gr = parseInt(s.charAt(1), 16), bl = parseInt(s.charAt(2), 16);
				if (isNaN(r) || isNaN(gr) || isNaN(bl)) return 0xffffff;
				return ((r * 17) << 16) | ((gr * 17) << 8) | (bl * 17);
			}
			if (s.length >= 6) {
				var v = parseInt(s.slice(0, 6), 16);
				return isNaN(v) ? 0xffffff : (v & 0xffffff);
			}
			return 0xffffff;
		}
		function rf89ParseAlphaByte(sa) {
			if (typeof sa === 'number' && isFinite(sa)) sa = String(sa);
			if (typeof sa !== 'string' || !sa.length) return 0xaa / 255;
			var v = parseInt(sa.slice(0, 2), 16);
			if (isNaN(v)) return 0xaa / 255;
			if (v < 0) v = 0; else if (v > 255) v = 255;
			return v / 255;
		}
		function rf89EnsureLightTex() {
			var key = '__rf89_light_circle';
			if (!game || !game.cache || !game.add || !game.add.bitmapData) return null;
			if (game.cache._sheets && game.cache._sheets[key]) return key;
			var bmp = game.add.bitmapData(128, 128);
			if (!bmp || !bmp.context) { rf75DiscardBmp(bmp); return null; }
			// M90: Premultiplied-RGB quadratic radial falloff (#ffffffff -> #00000000, power=2).
			// Matches upstream Phaser WebGL PIXI.blendModes.ADD ([gl.SRC_ALPHA, gl.DST_ALPHA] on
			// premultiplied Canvas -> dst + color * (1 - t)^2 * (startAlpha * fadeAlpha)^2) AND
			// satisfies libvita2d's (SCE_GXM_BLEND_FACTOR_ONE, SCE_GXM_BLEND_FACTOR_ONE) contract.
			var grad = bmp.context.createRadialGradient(64, 64, 128 * 0.05, 64, 64, 128 * 0.5);
			grad._pow = 2;
			grad.addColorStop(0, '#ffffffff');
			grad.addColorStop(1, '#00000000');
			bmp.context.fillStyle = grad;
			bmp.context.fillRect(0, 0, 128, 128);
			var tex = typeof bmp.tex === 'function' ? bmp.tex() : 0;
			if (!tex) { rf75DiscardBmp(bmp); return null; }
			rf75CommitStaticBmp(bmp);
			game.cache.addSpriteSheet(key, tex, 128, 128);
			return key;
		}
		if (typeof LightCircle === 'function' && LightCircle.prototype && !LightCircle.prototype.__rf89OrigUpdate) {
			var _origLcUpdate = LightCircle.prototype.update;
			LightCircle.prototype.__rf89OrigUpdate = _origLcUpdate;
			LightCircle.prototype.update = function () {
				if (this.followSprite) {
					this.sprite.x = this.followSprite.x + this.offset.x;
					this.sprite.y = this.followSprite.y + this.offset.y;
				}
				if (!this.noLife) {
					this.life -= 1;
				}
				if (this.fade) {
					var alpha = Math.min(1.0, (1.5 * this.life) / this.startLife);
					var base = (this.__rf89BaseAlpha !== undefined) ? this.__rf89BaseAlpha : 1.0;
					var eff = Math.max(0, alpha * base);
					this.sprite.alpha = this.__rf90SqAlpha ? (eff * eff) : eff;
				}
				if (!this.noLife && this.life <= 0) {
					this.destroy();
				}
			};
		}
		if (gs.createLightCircle && !gs.__rf89OrigCreateLightCircle) {
			var _origCreateLC = gs.createLightCircle;
			gs.__rf89OrigCreateLightCircle = _origCreateLC;
			gs.createLightCircle = function (position, color, radius, life, startAlpha) {
				if (window.__rf3DisableFastLights || typeof LightCircle !== 'function' || !position || !(radius > 0)) {
					return _origCreateLC.call(this, position, color, radius, life, startAlpha);
				}
				var texKey = rf89EnsureLightTex();
				if (!texKey) {
					return _origCreateLC.call(this, position, color, radius, life, startAlpha);
				}
				var sa = (startAlpha !== undefined && startAlpha !== null && startAlpha !== '') ? startAlpha : 'aa';
				var tint = rf89ParseHexRGB(color);
				var baseAlpha = rf89ParseAlphaByte(sa);
				// M90: Tight spatial coalescing for massive transient spell-burst lights (e.g. Shock/Fire
				// flooding 50-75 water tiles). Keeping mergeR = 0.35 * radius (~42px = 1 tile) and cap = 28
				// preserves upstream WebGL's exact per-wave electric glow contour while bounding GPU fillrate.
				// Permanent object/NPC/projectile lights (life === 0) and small follow-lights (radius < 80) never coalesce.
				if (life > 0 && radius >= 80 && !window.__rf3DisableLightCoalesce && gs.particleList) {
					var px = position.x, py = position.y;
					var mergeR = radius * 0.35, mergeR2 = mergeR * mergeR;
					var pl = gs.particleList, burstCount = 0;
					var bestNear = null, bestNearD2 = mergeR2 + 1;
					var bestAny = null, bestAnyD2 = 1e18;
					for (var pi = 0; pi < pl.length; pi++) {
						var p = pl[pi];
						if (!p || !p.__rf89Burst || !p.isAlive || p.noLife || p.followSprite) continue;
						burstCount++;
						if (p.__rf89Tint === tint && p.__rf89Radius === radius && p.sprite) {
							var dx = p.sprite.x - px, dy = p.sprite.y - py, d2 = dx * dx + dy * dy;
							if (d2 <= mergeR2 && d2 < bestNearD2) { bestNearD2 = d2; bestNear = p; }
							if (d2 < bestAnyD2) { bestAnyD2 = d2; bestAny = p; }
						}
					}
					var target = bestNear || (burstCount >= 28 ? bestAny : null);
					if (target) {
						if (life > target.life) target.life = life;
						if (life > target.startLife) target.startLife = life;
						var curB = target.__rf89BaseAlpha || baseAlpha;
						var combined = Math.sqrt(curB * curB + baseAlpha * baseAlpha * 0.5);
						target.__rf89BaseAlpha = Math.min(0.85, combined);
						if (target.sprite) {
							var curF = target.fade ? Math.min(1.0, (1.5 * target.life) / target.startLife) : 1.0;
							var ce = Math.max(0, curF * target.__rf89BaseAlpha);
							target.sprite.alpha = target.__rf90SqAlpha ? (ce * ce) : ce;
						}
						var stub = Object.create(LightCircle.prototype);
						stub.isAlive = false;
						stub.life = 0;
						stub.startLife = life;
						stub.fade = false;
						stub.followSprite = null;
						stub.bmp = _RF89_NOOP_BMP;
						stub.sprite = { x: px, y: py, visible: false, position: { x: px, y: py }, destroy: _RF89_NOOP };
						stub.__rf89Coalesced = true;
						return stub;
					}
				}
				var lc = Object.create(LightCircle.prototype);
				lc.isAlive = true;
				lc.life = life;
				lc.startLife = life;
				lc.fade = true;
				lc.followSprite = null;
				lc.bmp = _RF89_NOOP_BMP;
				lc.sprite = gs.createSprite(position.x, position.y, texKey, gs.projectileSpritesGroup);
				lc.sprite.anchor.setTo(0.5, 0.5);
				var sc = (radius * 2) / 128;
				lc.sprite.scale.setTo(sc, sc);
				lc.sprite.tint = tint;
				lc.sprite.blendMode = PIXI.blendModes.ADD;
				lc.__rf89BaseAlpha = baseAlpha;
				lc.__rf90SqAlpha = true;
				lc.sprite.alpha = baseAlpha * baseAlpha;
				if (life > 0 && radius >= 80) {
					lc.__rf89Burst = true;
					lc.__rf89Tint = tint;
					lc.__rf89Radius = radius;
				}
				gs.particleList.push(lc);
				return lc;
			};
		}
		if (gs.playSound && !gs.__rf89OrigPlaySound) {
			var _origPlaySound = gs.playSound;
			gs.__rf89OrigPlaySound = _origPlaySound;
			var _rf89LastShockMs = -1e9, _rf89LastFireMs = -1e9;
			gs.playSound = function (sound, tileIndex) {
				if (window.__rf3DisableSfxThrottle || !this.soundOn || !this.sounds ||
				    (sound !== this.sounds.shock && sound !== this.sounds.fire)) {
					return _origPlaySound.call(this, sound, tileIndex);
				}
				var audible = !tileIndex ||
					(gs.getTile(tileIndex) && gs.getTile(tileIndex).visible) ||
					(gs.pc && util.distance(gs.pc.tileIndex, tileIndex) < 10);
				if (!audible) return;
				var nowMs = (typeof __rf3 !== 'undefined' && __rf3 && typeof __rf3.now === 'function')
					? __rf3.now() : Date.now();
				if (sound === this.sounds.shock) {
					if (nowMs - _rf89LastShockMs < 45) return;
					_rf89LastShockMs = nowMs;
				} else {
					if (nowMs - _rf89LastFireMs < 45) return;
					_rf89LastFireMs = nowMs;
				}
				return _origPlaySound.call(this, sound, tileIndex);
			};
		}
		function rf3EnsureBevelButtonTex(sheetKey, bw, bh) {
			if (!game || !game.cache || !game.add || !game.add.bitmapData) return null;
			if (game.cache._sheets && game.cache._sheets[sheetKey]) return sheetKey;
			var bmp = game.add.bitmapData(bw, bh * 2);
			if (!bmp || !bmp._bmp) return null;
			var c = bmp.context || bmp.ctx;
			var styles = [
				{ // Normal: classic Rogue Fable III indigo with stepped pixel-art bevel
					rimTop: 'rgb(220,222,236)', rimSide: 'rgb(186,188,206)', rimBot: 'rgb(118,120,146)',
					groove: 'rgb(26,24,62)', hi: 'rgb(96,92,196)', body: 'rgb(64,61,158)',
					shade: 'rgb(49,47,128)', bot: 'rgb(36,34,98)', rivet: 'rgb(156,158,200)'
				},
				{ // Hover: warm gold-trimmed highlight with bright royal indigo fill
					rimTop: 'rgb(248,238,198)', rimSide: 'rgb(220,204,154)', rimBot: 'rgb(152,138,98)',
					groove: 'rgb(38,34,84)', hi: 'rgb(134,128,230)', body: 'rgb(92,88,198)',
					shade: 'rgb(74,70,170)', bot: 'rgb(56,52,136)', rivet: 'rgb(245,214,118)'
				}
			];
			for (var fi = 0; fi < 2; fi++) {
				var yo = fi * bh, s = styles[fi];
				// Outer dark ink silhouette with 2x2 chamfered pixel corners
				c.fillStyle = 'rgb(12,11,22)';
				c.fillRect(2, yo, bw - 4, bh);
				c.fillRect(0, yo + 2, bw, bh - 4);
				c.fillRect(1, yo + 1, bw - 2, bh - 2);
				// 1px sculpted metallic rim (bright top, mid sides, shaded bottom)
				c.fillStyle = s.rimSide;
				c.fillRect(2, yo + 1, bw - 4, bh - 2);
				c.fillRect(1, yo + 2, bw - 2, bh - 4);
				c.fillStyle = s.rimTop;
				c.fillRect(2, yo + 1, bw - 4, 1);
				c.fillStyle = s.rimBot;
				c.fillRect(2, yo + bh - 2, bw - 4, 1);
				// 1px recessed inner groove
				c.fillStyle = s.groove;
				c.fillRect(2, yo + 2, bw - 4, bh - 4);
				// Main indigo body with stepped pixel-art top highlight & lower bevel
				c.fillStyle = s.body;
				c.fillRect(3, yo + 3, bw - 6, bh - 6);
				c.fillStyle = s.hi;
				c.fillRect(3, yo + 3, bw - 6, 1);
				c.fillStyle = s.shade;
				c.fillRect(3, yo + bh - 7, bw - 6, 3);
				c.fillStyle = s.bot;
				c.fillRect(3, yo + bh - 4, bw - 6, 1);
				// Subtle 2x2 pixel corner studs
				c.fillStyle = s.rivet;
				c.fillRect(5, yo + 5, 2, 2);
				c.fillRect(bw - 7, yo + 5, 2, 2);
				c.fillRect(5, yo + bh - 7, 2, 2);
				c.fillRect(bw - 7, yo + bh - 7, 2, 2);
			}
			var tex = bmp.tex();
			if (!tex) { rf75DiscardBmp(bmp); return null; }
			rf75CommitStaticBmp(bmp);
			game.cache.addSpriteSheet(sheetKey, tex, bw, bh);
			return sheetKey;
		}
		// M95 (P1): Cache PlayerData JSON.parse inside base MainMenu.prototype.open BEFORE M60 wraps it,
		// so M60's Vita button styling/coordinates still run on every MainMenu.open()!
		if (typeof MainMenu !== 'undefined' && MainMenu && MainMenu.prototype &&
		    typeof MainMenu.prototype.open === 'function' && !MainMenu.prototype.__rf95OrigOpen) {
			var _origMainMenuOpen95 = MainMenu.prototype.open;
			MainMenu.prototype.__rf95OrigOpen = _origMainMenuOpen95;
			MainMenu.prototype.open = function () {
				if (window.__rf3DisableM95Opt || typeof localStorage === 'undefined' || !localStorage) {
					return _origMainMenuOpen95.apply(this, arguments);
				}
				var y = 65, spacing = 34, i = 0;
				gs.state = 'MAIN_MENU_STATE';
				var raw = localStorage.getItem('PlayerData');
				if (raw !== null) {
					if (this.__rf95SaveRaw !== raw || !this.__rf95SaveParsed) {
						this.__rf95SaveParsed = JSON.parse(raw);
						this.__rf95SaveRaw = raw;
					}
					this.saveData = this.__rf95SaveParsed;
					this.continueGameButton.group.visible = true;
					this.newGameButton.group.y = y + spacing * i++;
					this.continueGameButton.group.y = y + spacing * i++;
					this.recordsButton.group.y = y + spacing * i++;
					this.optionsButton.group.y = y + spacing * i++;
					this.exitButton.group.y = y + spacing * i++;
				} else {
					this.__rf95SaveRaw = null;
					this.__rf95SaveParsed = null;
					this.continueGameButton.group.visible = false;
					this.newGameButton.group.y = y + spacing * i++;
					this.recordsButton.group.y = y + spacing * i++;
					this.optionsButton.group.y = y + spacing * i++;
					this.exitButton.group.y = y + spacing * i++;
				}
				this.group.visible = true;
				if (typeof game !== 'undefined' && game && game.input && game.input.invalidateIndex) {
					game.input.invalidateIndex();
				}
			};
		}
		// M60: Refined enlarged MainMenu buttons & labels for PS Vita touch & readability.
		// Keeps src/ and font_atlas.bin untouched; uses 1:1 device-pixel beveled pixel-art
		// BitmapData (176x36 -> 234.67x48 game px) tightly proportioned to 18-device-px
		// HUGE_WHITE_FONT (text/height ratio ~56%, zero resampling blur).
		if (typeof MainMenu !== 'undefined' && MainMenu && MainMenu.prototype &&
		    MainMenu.prototype.open && !MainMenu.prototype.__rf60BigMenu) {
			var _mmOrigOpen = MainMenu.prototype.open;
			MainMenu.prototype.open = function () {
				var r = _mmOrigOpen.apply(this, arguments);
				if (typeof gs !== 'undefined' && gs && gs.mainMenuBase) rf92PatchCredits(gs.mainMenuBase);
				if (MainMenu.prototype.__rf91OrigExit && this.exitButton) {
					rf91RebindBtn(this.exitButton, MainMenu.prototype.__rf91OrigExit, MainMenu.prototype.onExitClicked);
				}
				if (window.__rf3DisableBigMainMenu) return r;
				if (!this.newGameButton || !this.newGameButton.button || !this.newGameButton.text)
					return r;
				if (!this.__rf60Styled) {
					var texKey = rf3EnsureBevelButtonTex('MainMenuBigButton', 176, 36);
					if (texKey) {
						this.__rf60Styled = true;
						if (this.titleText) this.titleText.y = 18;
						var btns = [this.newGameButton, this.continueGameButton,
						            this.recordsButton, this.optionsButton, this.exitButton];
						var btnFont = (typeof HUGE_WHITE_FONT !== 'undefined') ? HUGE_WHITE_FONT : null;
						for (var bi = 0; bi < btns.length; bi++) {
							var b = btns[bi];
							if (!b || !b.button || !b.text) continue;
							b.button.loadTexture(texKey, 0);
							b.button.scale.setTo(4 / 3, 4 / 3);
							b.button.anchor.setTo(0.5, 0.5);
							b.button.setFrames(1, 0, 0, 0);
							if (btnFont) b.text.setStyle(btnFont);
							b.text.x = 0;
							b.text.y = 2;
							b.text.anchor.setTo(0.5, 0.5);
						}
						if (this.text && typeof FONT_NAME !== 'undefined') {
							this.text.x = HUD_START_X + 18;
							this.text.y = SCREEN_HEIGHT - 14;
							this.text.setStyle({ font: '19px ' + FONT_NAME, fill: '#ffffff', stroke: '#000000', strokeThickness: 3 });
						}
					}
				}
				if (this.__rf60Styled) {
					var y0 = 88, sp = 64, idx = 0;
					this.newGameButton.group.y = y0 + sp * idx++;
					if (this.continueGameButton && this.continueGameButton.group.visible) {
						this.continueGameButton.group.y = y0 + sp * idx++;
					}
					if (this.recordsButton) this.recordsButton.group.y = y0 + sp * idx++;
					if (this.optionsButton) this.optionsButton.group.y = y0 + sp * idx++;
					if (this.exitButton) this.exitButton.group.y = y0 + sp * idx++;
					if (typeof game !== 'undefined' && game && game.input && game.input.invalidateIndex)
						game.input.invalidateIndex();
				}
				return r;
			};
			MainMenu.prototype.__rf60BigMenu = true;
		}
		// M91: Wire MainMenu "退出" (and UIGameMenu.onDesktopClicked) to native process exit.
		// Upstream commented out `//nw.App.closeAllWindows();` for browser builds, so clicking
		// 退出 only saved GlobalData without closing the app on PS Vita / Desktop hosts.
		function rf91RequestNativeQuit() {
			if (window.__rf3DisableNativeQuit) return;
			window.__rf91QuitRequested = true;
			if (typeof __rf3 !== 'undefined' && __rf3 && ('quit' in __rf3) && typeof __rf3.quit === 'function') {
				__rf3.quit();
			}
		}
		function rf91RebindBtn(btnWrap, oldFn, newFn) {
			if (!btnWrap || !btnWrap.button) return;
			var b = btnWrap.button;
			if (b._buttonCallback === oldFn) b._buttonCallback = newFn;
			if (b.onInputUp && b.onInputUp._l) {
				for (var i = 0; i < b.onInputUp._l.length; i++) {
					if (b.onInputUp._l[i].fn === oldFn) b.onInputUp._l[i].fn = newFn;
				}
			}
		}
		if (typeof MainMenu !== 'undefined' && MainMenu && MainMenu.prototype &&
		    MainMenu.prototype.onExitClicked && !MainMenu.prototype.__rf91NativeQuit) {
			var _mmOrigExit91 = MainMenu.prototype.onExitClicked;
			var _mmWrappedExit91 = function () {
				// Ignore touch press-and-drag-off cancel releases (isOver === false).
				if (arguments.length >= 3 && arguments[2] === false) return;
				try {
					_mmOrigExit91.apply(this, arguments);
				} finally {
					rf91RequestNativeQuit();
				}
			};
			MainMenu.prototype.__rf91OrigExit = _mmOrigExit91;
			MainMenu.prototype.onExitClicked = _mmWrappedExit91;
			MainMenu.prototype.__rf91NativeQuit = true;
			if (gs && gs.mainMenu && gs.mainMenu.exitButton) {
				rf91RebindBtn(gs.mainMenu.exitButton, _mmOrigExit91, _mmWrappedExit91);
			}
		}
		if (typeof UIGameMenu !== 'undefined' && UIGameMenu && UIGameMenu.prototype &&
		    UIGameMenu.prototype.onDesktopClicked && !UIGameMenu.prototype.__rf91NativeQuit) {
			var _gmOrigDesk91 = UIGameMenu.prototype.onDesktopClicked;
			var _gmWrappedDesk91 = function () {
				if (arguments.length >= 3 && arguments[2] === false) return;
				try {
					_gmOrigDesk91.apply(this, arguments);
				} finally {
					rf91RequestNativeQuit();
				}
			};
			UIGameMenu.prototype.__rf91OrigDesktop = _gmOrigDesk91;
			UIGameMenu.prototype.onDesktopClicked = _gmWrappedDesk91;
			UIGameMenu.prototype.__rf91NativeQuit = true;
			if (gs && gs.gameMenu && gs.gameMenu.desktopButton) {
				rf91RebindBtn(gs.gameMenu.desktopButton, _gmOrigDesk91, _gmWrappedDesk91);
			}
		}
		// M92: Prepend PSVita port attribution right above "汉化: Jeason1997" on MainMenuBase.creditsText.
		function rf92PatchCredits(mmb) {
			if (!mmb || !mmb.creditsText || typeof mmb.creditsText.setText !== 'function') return;
			var cur = mmb.creditsText.text || '';
			if (cur.indexOf('PSVita移植：凯友mrp下载') >= 0) return;
			mmb.creditsText.setText('PSVita移植：凯友mrp下载\n' + cur);
		}
		if (typeof MainMenuBase !== 'undefined' && MainMenuBase && MainMenuBase.prototype &&
		    MainMenuBase.prototype.open && !MainMenuBase.prototype.__rf92CreditsPatched) {
			var _mmbOrigOpen92 = MainMenuBase.prototype.open;
			MainMenuBase.prototype.open = function () {
				var r = _mmbOrigOpen92.apply(this, arguments);
				rf92PatchCredits(this);
				return r;
			};
			MainMenuBase.prototype.__rf92CreditsPatched = true;
		}
		if (gs && gs.mainMenuBase) rf92PatchCredits(gs.mainMenuBase);
		// M95/M96: Instant & 100%-authentic Return-to-Main-Menu background restoration,
		// host suspend/resume visual resync hook, MainMenu PlayerData parse cache,
		// and zero-allocation gs.saveLevel() serializer (gated by !window.__rf3DisableM95Opt).
		if (typeof Game === 'function' && Game.prototype && !Game.prototype.__onHostResume96) {
			Game.prototype.__onHostResume96 = function () {
				R44_FLOOR_REFRESH = true;
				if (typeof __rf3 !== 'undefined' && __rf3 && typeof __rf3.floor_invalidate === 'function') {
					__rf3.floor_invalidate();
				}
				markUtmsFull();
				if (typeof gs !== 'undefined' && gs) {
					if (gs.mainMenuBase && typeof gs.mainMenuBase.__rf96SyncPan === 'function' &&
					    gs.debugProperties && gs.debugProperties.menuMap &&
					    gs.mainMenuBase.group && gs.mainMenuBase.group.visible) {
						gs.mainMenuBase.__rf96SyncPan(false);
						if (gs.mainMenuBase.camPos && this.camera && typeof this.camera.focusOnXY === 'function') {
							this.camera.focusOnXY(gs.mainMenuBase.camPos.x + 124, gs.mainMenuBase.camPos.y);
						}
					}
					if (gs.tileMap && typeof gs.updateTileMapSprites === 'function') {
						gs.updateTileMapSprites();
					}
					if (gs.state !== 'MAIN_MENU_STATE' && gs.HUD && gs.HUD.miniMap &&
					    typeof gs.HUD.miniMap.refresh === 'function' && gs.tileMap) {
						gs.HUD.miniMap.refresh(true);
					}
				}
			};
		}
		if (typeof gs.loadRandomMapAsBackground === 'function' && !gs.__rf95OrigLoadRandomBg) {
			var _origLoadRandomBg95 = gs.loadRandomMapAsBackground;
			var _rf96BgSnap = null;
			gs.__rf95OrigLoadRandomBg = _origLoadRandomBg95;
			function rf96IsTileTransparent(tm, nx, ny, x, y) {
				if (x < 0 || y < 0 || x >= nx || y >= ny) return false;
				var col = tm[x];
				var t = col ? col[y] : null;
				if (!t || !t.type || !t.type.transparent) return false;
				if (t.cloud && !t.cloud.isTransparent) return false;
				if (t.object && typeof t.object.isTransparent === 'function' && !t.object.isTransparent()) return false;
				return true;
			}
			function rf96IsAdjTransparent(tm, nx, ny, x, y) {
				for (var dx = -1; dx <= 1; dx++) {
					for (var dy = -1; dy <= 1; dy++) {
						if (dx === 0 && dy === 0) continue;
						if (rf96IsTileTransparent(tm, nx, ny, x + dx, y + dy)) return true;
					}
				}
				return false;
			}
			function rf96CaptureBgSnap(self) {
				var tm = self.tileMap, nx = self.numTilesX | 0, ny = self.numTilesY | 0;
				if (!tm || nx <= 2 || ny <= 2 || tm.length !== nx || !tm[0] || tm[0].length !== ny) return null;
				var total = nx * ny;
				var types = new Array(total);
				var frames = new Int32Array(total);
				var explored = new Uint8Array(total);
				var openCount = 0, idx = 0, x, y, col, t;
				for (x = 0; x < nx; x++) {
					col = tm[x];
					if (!col || col.length !== ny) return null;
					var inIntX = (x > 0 && x < nx - 1);
					for (y = 0; y < ny; y++, idx++) {
						t = col[y];
						if (!t || !t.type) return null;
						types[idx] = t.type;
						frames[idx] = t.frame | 0;
						// Re-verify genuine gs.exploreMap() rule without counting transient NPCs so
						// exterior void wall blocks ALWAYS stay explored=0 (clean black void).
						var exp = !!(t.type.passable || t.object || rf96IsAdjTransparent(tm, nx, ny, x, y));
						explored[idx] = exp ? 1 : 0;
						t.explored = exp;
						if (inIntX && y > 0 && y < ny - 1 && openCount < 4 &&
						    t.type.passable && !t.type.isPit && !t.isClosed &&
						    (!t.object || (typeof t.object.isPassable === 'function' && t.object.isPassable()))) {
							openCount++;
						}
					}
				}
				if (openCount < 2) return null;
				var objs = [];
				var ol = self.objectList;
				if (ol && typeof ol.length === 'number') {
					for (var oi = 0; oi < ol.length; oi++) {
						var o = ol[oi];
						if (!o || !o.isAlive || !o.type || !o.type.name || !o.tileIndex) continue;
						if (self.objectTypes && !self.objectTypes[o.type.name]) continue;
						var ox = o.tileIndex.x | 0, oy = o.tileIndex.y | 0;
						if (ox < 0 || ox >= nx || oy < 0 || oy >= ny) continue;
						objs.push({
							x: ox,
							y: oy,
							typeName: o.type.name,
							frame: (o.sprite && typeof o.sprite.frame === 'number') ? o.sprite.frame : (o.type.frame | 0),
							isOpen: !!o.isOpen,
							closedFrame: o.closedFrame || 0
						});
					}
				}
				return {
					nx: nx,
					ny: ny,
					zoneName: self.zoneName || 'TheUpperDungeon',
					zoneLevel: self.zoneLevel || 1,
					types: types,
					frames: frames,
					explored: explored,
					objs: objs
				};
			}
			function rf96ApplyBgCommon(self, nx, ny) {
				self.debugProperties.mapExplored = true;
				self.debugProperties.mapVisible = true;
				self.debugProperties.dressRooms = true;
				self.debugProperties.spawnMobs = true;
				self.debugProperties.spawnZoos = true;
				self.debugProperties.generateGlobalStuff = true;
				self.debugProperties.useLighting = false;
				self.previouslySpawnedFeatures = [];
				self.previouslySpawnedVaults = [];
				self.previouslySpawnedUniques = [];
				self.previouslySpawnedStaticLevels = [];
				self.previouslySpawnedItems = [];
				self.crystalChestGroupIsOpen = [];
				self.remainingAltars = [];
				self.branches = [
					'TheUpperDungeon',
					'TheOrcFortress', 'TheUnderGrove', 'TheSunlessDesert', 'TheSwamp',
					'TheDarkTemple', 'TheCrypt', 'TheIronFortress',
					'TheArcaneTower', 'TheSewers', 'TheIceCaves', 'TheCore',
					'VaultOfYendor'
				];
				self.characterList = self.pc ? [self.pc] : [];
				if (self.pc) {
					if (self.pc.sprite) self.pc.sprite.visible = false;
					if (self.pc.hpText) self.pc.hpText.visible = false;
					if (self.pc.statusText) self.pc.statusText.visible = false;
					if (self.pc.ringSprite) self.pc.ringSprite.visible = false;
				}
				_losEnvDirty++;
				_actObjRev++;
				markUtmsFull();
				if (typeof TILE_SIZE === 'number' && game && game.world && game.world.bounds && game.camera) {
					game.world.bounds.setTo(-1000, -1000, (nx - 1) * TILE_SIZE + 2000, (ny - 1) * TILE_SIZE + 3000);
					if (typeof game.camera.setBoundsToWorld === 'function') game.camera.setBoundsToWorld();
				}
				if (typeof self.updateTileMapSprites === 'function') self.updateTileMapSprites();
			}
			gs.loadRandomMapAsBackground = function () {
				var retry = (typeof MainMenuBase !== 'undefined' && MainMenuBase && MainMenuBase.prototype && MainMenuBase.prototype.__rf3BgRetry);
				if (window.__rf3DisableM95Opt || retry) {
					var r0 = _origLoadRandomBg95.apply(this, arguments);
					if (!window.__rf3DisableM95Opt) _rf96BgSnap = rf96CaptureBgSnap(this);
					return r0;
				}
				// Fast Path A: Restore the genuine cold-boot random title-screen map snapshot (< 1 ms).
				// Preserves authentic gs.exploreMap() black exterior voids + dressed rooms + dungeon objects!
				if (_rf96BgSnap) {
					var snap = _rf96BgSnap;
					if (typeof this.destroyLevel === 'function') {
						var pcCount = (this.pc && this.characterList && this.characterList[0] === this.pc) ? 1 : 0;
						if ((this.characterList && this.characterList.length > pcCount) ||
						    (this.objectList && this.objectList.length > 0) ||
						    (this.floorItemList && this.floorItemList.length > 0) ||
						    (this.projectileList && this.projectileList.length > 0) ||
						    (this.cloudList && this.cloudList.length > 0)) {
							this.destroyLevel();
						}
					}
					if (!this.tileMap || this.numTilesX !== snap.nx || this.numTilesY !== snap.ny ||
					    this.tileMap.length !== snap.nx || !this.tileMap[0] || this.tileMap[0].length !== snap.ny) {
						if (typeof this.initiateTileMap === 'function') this.initiateTileMap();
					}
					if (this.tileMap && this.tileMap.length === snap.nx && this.tileMap[0] && this.tileMap[0].length === snap.ny) {
						this.numTilesX = snap.nx;
						this.numTilesY = snap.ny;
						this.zoneName = snap.zoneName;
						this.zoneLevel = snap.zoneLevel;
						var sIdx = 0, sx, sy, scol, st;
						for (sx = 0; sx < snap.nx; sx++) {
							scol = this.tileMap[sx];
							for (sy = 0; sy < snap.ny; sy++, sIdx++) {
								st = scol[sy];
								st.type = snap.types[sIdx];
								st.frame = snap.frames[sIdx];
								st.explored = snap.explored[sIdx] === 1;
								st.visible = true;
								st.character = null;
								st.item = null;
								st.effect = null;
								st.object = null;
								st.isClosed = false;
								st.cloud = null;
								st.triggerGroup = 0;
								if (st.color !== undefined) delete st.color;
							}
						}
						if (typeof this.createObject === 'function' && this.objectTypes && snap.objs) {
							for (var soi = 0; soi < snap.objs.length; soi++) {
								var so = snap.objs[soi];
								if (!this.objectTypes[so.typeName] || this.tileMap[so.x][so.y].object) continue;
								var created = this.createObject({ x: so.x, y: so.y }, so.typeName, so.frame);
								if (created) {
									created.isOpen = so.isOpen;
									if (so.closedFrame) created.closedFrame = so.closedFrame;
									if (created.sprite) created.sprite.frame = so.frame;
								}
							}
						}
						rf96ApplyBgCommon(this, snap.nx, snap.ny);
						return;
					}
				}
				// Fast Path B: If cold boot never populated _rf96BgSnap (e.g. synthetic unit test)
				// but a valid tileMap with >= 2 interior open tiles exists, apply exact gs.exploreMap()
				// adjacency masking so exterior void walls stay hidden rather than solid wall blocks.
				if (this.tileMap && this.numTilesX > 2 && this.numTilesY > 2 &&
				    this.tileMap.length === this.numTilesX && this.tileMap[0] && this.tileMap[0].length === this.numTilesY) {
					var nx = this.numTilesX, ny = this.numTilesY, tm = this.tileMap;
					var openCount = 0, valid = true, x, y, col, t;
					for (x = 0; x < nx && valid; x++) {
						col = tm[x];
						if (!col || col.length !== ny) { valid = false; break; }
						var inIntX = (x > 0 && x < nx - 1);
						for (y = 0; y < ny; y++) {
							t = col[y];
							if (!t || !t.type) { valid = false; break; }
							if (this.pc && t.character === this.pc) t.character = null;
							t.isClosed = false;
							if (inIntX && y > 0 && y < ny - 1 && openCount < 2 && this.isIndexOpen(x, y)) {
								openCount++;
							}
						}
					}
					if (valid && openCount >= 2) {
						for (x = 0; x < nx; x++) {
							col = tm[x];
							for (y = 0; y < ny; y++) {
								t = col[y];
								t.explored = !!(t.type.passable || t.object || rf96IsAdjTransparent(tm, nx, ny, x, y));
								t.visible = true;
							}
						}
						rf96ApplyBgCommon(this, nx, ny);
						return;
					}
				}
				var res = _origLoadRandomBg95.apply(this, arguments);
				_rf96BgSnap = rf96CaptureBgSnap(this);
				return res;
			};
		}
		if (typeof gs.saveLevel === 'function' && !gs.__rf95OrigSaveLevel) {
			var _origSaveLevel95 = gs.saveLevel;
			gs.__rf95OrigSaveLevel = _origSaveLevel95;
			var _rf95ColStrs = [];
			var _rf95RowStrs = [];
			gs.saveLevel = function () {
				if (window.__rf3DisableM95Opt || !this.tileMap || typeof levelController === 'undefined' || !levelController) {
					return _origSaveLevel95.apply(this, arguments);
				}
				var nx = this.numTilesX, ny = this.numTilesY, tm = this.tileMap;
				if (!(nx > 0) || !(ny > 0) || tm.length < nx) {
					return _origSaveLevel95.apply(this, arguments);
				}
				_rf95ColStrs.length = nx;
				_rf95RowStrs.length = ny;
				var x, y, i, col, t, fr, tg, obj, cell, odJson, tgJson;
				for (x = 0; x < nx; x++) {
					col = tm[x];
					if (!col || col.length < ny) {
						_rf95ColStrs.length = 0; _rf95RowStrs.length = 0;
						return _origSaveLevel95.apply(this, arguments);
					}
					for (y = 0; y < ny; y++) {
						t = col[y];
						fr = t.frame;
						cell = '{"f":' + ((typeof fr === 'number' && isFinite(fr)) ? fr : JSON.stringify(fr));
						if (t.explored) cell += ',"e":1';
						if (t.isClosed) cell += ',"c":1';
						if (t.triggerGroup) {
							tg = t.triggerGroup;
							tgJson = (typeof tg === 'number' && isFinite(tg)) ? String(tg) : JSON.stringify(tg);
							if (tgJson !== undefined) cell += ',"t":' + tgJson;
						}
						obj = this.getObj(x, y);
						if (obj) {
							odJson = JSON.stringify(obj.toData());
							if (odJson !== undefined) cell += ',"obj":' + odJson;
						}
						_rf95RowStrs[y] = cell + '}';
					}
					_rf95ColStrs[x] = '[' + _rf95RowStrs.join(',') + ']';
				}
				var tmJson = '[' + _rf95ColStrs.join(',') + ']';
				_rf95ColStrs.length = 0;
				_rf95RowStrs.length = 0;
				var npcs = [];
				var allNpcs = this.getAllNPCs();
				for (i = 0; i < allNpcs.length; i++) {
					npcs.push(allNpcs[i].toData());
				}
				var items = [], fl = this.floorItemList;
				for (i = 0; i < fl.length; i++) {
					if (fl[i].isAlive) items.push(fl[i].toData());
				}
				var dropWalls = [], dw = this.dropWallList;
				for (i = 0; i < dw.length; i++) {
					dropWalls.push(dw[i]);
				}
				var lcJson = JSON.stringify(levelController.toData());
				var slJson = gs.staticLevelName !== undefined ? JSON.stringify(gs.staticLevelName) : undefined;
				var ltJson = gs.levelTriggers !== undefined ? JSON.stringify(gs.levelTriggers) : undefined;
				var ltTurn = JSON.stringify(this.turn);
				var json = '{"numTilesX":' + JSON.stringify(nx) +
					',"numTilesY":' + JSON.stringify(ny) +
					(lcJson !== undefined ? ',"levelController":' + lcJson : '') +
					(slJson !== undefined ? ',"staticLevelName":' + slJson : '') +
					(ltJson !== undefined ? ',"levelTriggers":' + ltJson : '') +
					',"tileMap":' + tmJson +
					',"npcs":' + JSON.stringify(npcs) +
					',"items":' + JSON.stringify(items) +
					',"dropWalls":' + JSON.stringify(dropWalls) +
					(ltTurn !== undefined ? ',"lastTurn":' + ltTurn : '') + '}';
				localStorage.setItem(this.zoneName + this.zoneLevel, json);
			};
		}
		// M94: When auto-explore completes with 100% of the map explored, open a dialog
		// offering direct auto-walk to DownStairs (and UpStairs if present on this floor),
		// or Cancel to remain in place. Uses upstream clickTileIndex(tile, true, true).
		function rf94FindStairs(typeName) {
			if (typeof gs === 'undefined' || !gs || !gs.pc || !gs.pc.tileIndex) return null;
			var list = gs.objectList;
			var best = null, bestDist = 1e9, bestUnsealed = false;
			var px = gs.pc.tileIndex.x, py = gs.pc.tileIndex.y;
			function consider(obj) {
				if (!obj || obj.isAlive === false || !obj.type || obj.type.name !== typeName || !obj.tileIndex) return;
				var tile = (typeof gs.getTile === 'function') ? gs.getTile(obj.tileIndex) : null;
				if (!tile || !tile.explored) return;
				var unsealed = !obj.isSealed;
				var dx = obj.tileIndex.x - px, dy = obj.tileIndex.y - py;
				var d = dx * dx + dy * dy;
				if (!best || (unsealed && !bestUnsealed) || (unsealed === bestUnsealed && d < bestDist)) {
					best = obj; bestDist = d; bestUnsealed = unsealed;
				}
			}
			if (list && typeof list.length === 'number') {
				for (var i = 0; i < list.length; i++) consider(list[i]);
			} else if (typeof gs.findObj === 'function') {
				consider(gs.findObj(function (o) { return o && o.type && o.type.name === typeName; }));
			}
			return best;
		}
		function rf94GoToStairs(target) {
			if (typeof gs === 'undefined' || !gs || !gs.pc || gs.pc.isAlive === false || !target || !target.tileIndex) return;
			if (gs.pc.tileIndex && gs.pc.tileIndex.x === target.tileIndex.x &&
			    gs.pc.tileIndex.y === target.tileIndex.y) {
				return;
			}
			if (typeof gs.pc.clickTileIndex === 'function') {
				gs.pc.clickTileIndex(target.tileIndex, true, true);
			}
		}
		if (typeof PlayerCharacter === 'function' && PlayerCharacter.prototype &&
		    typeof PlayerCharacter.prototype.startExploring === 'function' &&
		    !PlayerCharacter.prototype.__rf94ExplorePrompt) {
			var _origStartExploring94 = PlayerCharacter.prototype.startExploring;
			PlayerCharacter.prototype.startExploring = function () {
				var eligible = !window.__rf3DisableExplorePrompt94 &&
					typeof gs !== 'undefined' && gs &&
					gs.globalState === 'GAME_STATE' &&
					gs.state === 'GAME_STATE' &&
					gs.activeCharacter === this &&
					this.isAlive !== false &&
					typeof gs.numVisibleNPCs === 'function' && gs.numVisibleNPCs() === 0 &&
					gs.dialogMenu && typeof gs.dialogMenu.open === 'function';
				var r = _origStartExploring94.apply(this, arguments);
				if (!eligible || this.isExploring || gs.state !== 'GAME_STATE') return r;
				if (gs.numVisibleNPCs() !== 0) return r;
				if (typeof gs.unexploredTilesRemaining === 'function' && gs.unexploredTilesRemaining()) return r;
				var downStairs = rf94FindStairs('DownStairs');
				var upStairs = rf94FindStairs('UpStairs');
				if (!downStairs && !upStairs) return r;
				var responses = [];
				if (downStairs) {
					responses.push({
						text: '下一层',
						nextLine: 'exit',
						func: function () { rf94GoToStairs(downStairs); }
					});
				}
				if (upStairs) {
					responses.push({
						text: '上一层',
						nextLine: 'exit',
						func: function () { rf94GoToStairs(upStairs); }
					});
				}
				responses.push({ text: '取消', nextLine: 'exit' });
				var promptText = upStairs
					? '当前地图已经全部探索完毕，请选择前往哪里？'
					: '当前地图已经全部探索完毕，是否前往下一层楼梯处？';
				gs.dialogMenu.open([{ text: promptText, responses: responses }]);
				return r;
			};
			PlayerCharacter.prototype.__rf94ExplorePrompt = _origStartExploring94;
		}
		var restPrompt81 = '按 SELECT 快速休息，或按 START 打开游戏菜单选择“休息”。';
		if (typeof dic !== 'undefined') {
			// M74 translates the full self description; the original HUD renders the body separately.
			var oldSelfBody81 = '点击自己或者按Sapce键等待一回合，\n按住Shift并点击等待直到血量跟法力值恢复为止。';
			var selfBody81 = '点击自己等待一回合。\n' + restPrompt81;
			dic['玩家\n' + oldSelfBody81] = '玩家\n' + selfBody81;
			dic[oldSelfBody81] = selfBody81;
		}
		// M61: Refined UIDialogMenu matching M60 MainMenu typography (HUGE_WHITE_FONT 24px /
		// 18 device px outlined) and sculpted 1:1 pixel-art buttons. Places 2-choice responses
		// (e.g. 确定 / 取消) side-by-side on one centered row with centered button labels and
		// dynamically sizes the sculpted dialog panel to fit the text cleanly without empty void.
		if (typeof UIDialogMenu !== 'undefined' && UIDialogMenu && UIDialogMenu.prototype &&
		    UIDialogMenu.prototype.setDialog && !UIDialogMenu.prototype.__rf61BigDialog) {
			var _dlgOrigSet = UIDialogMenu.prototype.setDialog;
			var DLG_PW_DEV = 460;
			var DLG_CAP_DEV = 16;
			var DLG_SCALE = 4 / 3;
			function rf3EnsureDialogPanelTex() {
				if (!game || !game.cache || !game.add || !game.add.bitmapData) return null;
				if (game.cache._sheets && game.cache._sheets.DialogPanel3Slice)
					return 'DialogPanel3Slice';
				var pw = DLG_PW_DEV, ch = DLG_CAP_DEV;
				var bmp = game.add.bitmapData(pw, ch * 3);
				if (!bmp || !bmp._bmp) return null;
				var c = bmp.context || bmp.ctx;
				var ink = 'rgb(12,11,22)', rimTop = 'rgb(218,220,234)', rimSide = 'rgb(180,182,200)';
				var rimBot = 'rgb(114,116,142)', groove = 'rgb(16,16,24)', innerRim = 'rgb(46,48,68)';
				var bg = 'rgb(22,22,28)', stud = 'rgb(148,150,176)';
				// Frame 0: Top cap (y = 0..ch-1)
				c.fillStyle = ink;
				c.fillRect(2, 0, pw - 4, ch);
				c.fillRect(0, 2, pw, ch - 2);
				c.fillRect(1, 1, pw - 2, ch - 1);
				c.fillStyle = rimSide;
				c.fillRect(2, 1, pw - 4, ch - 1);
				c.fillRect(1, 2, pw - 2, ch - 2);
				c.fillStyle = rimTop;
				c.fillRect(2, 1, pw - 4, 1);
				c.fillStyle = groove;
				c.fillRect(2, 2, pw - 4, ch - 2);
				c.fillStyle = innerRim;
				c.fillRect(3, 3, pw - 6, ch - 3);
				c.fillStyle = bg;
				c.fillRect(4, 4, pw - 8, ch - 4);
				c.fillStyle = stud;
				c.fillRect(6, 6, 2, 2);
				c.fillRect(pw - 8, 6, 2, 2);
				// Frame 1: Middle stretchable band (y = ch..2*ch-1)
				var y1 = ch;
				c.fillStyle = ink; c.fillRect(0, y1, pw, ch);
				c.fillStyle = rimSide; c.fillRect(1, y1, pw - 2, ch);
				c.fillStyle = groove; c.fillRect(2, y1, pw - 4, ch);
				c.fillStyle = innerRim; c.fillRect(3, y1, pw - 6, ch);
				c.fillStyle = bg; c.fillRect(4, y1, pw - 8, ch);
				// Frame 2: Bottom cap (y = 2*ch..3*ch-1)
				var y2 = ch * 2;
				c.fillStyle = ink;
				c.fillRect(2, y2, pw - 4, ch);
				c.fillRect(0, y2, pw, ch - 2);
				c.fillRect(1, y2, pw - 2, ch - 1);
				c.fillStyle = rimSide;
				c.fillRect(2, y2, pw - 4, ch - 1);
				c.fillRect(1, y2, pw - 2, ch - 2);
				c.fillStyle = rimBot;
				c.fillRect(2, y2 + ch - 2, pw - 4, 1);
				c.fillStyle = groove;
				c.fillRect(2, y2, pw - 4, ch - 2);
				c.fillStyle = innerRim;
				c.fillRect(3, y2, pw - 6, ch - 3);
				c.fillStyle = bg;
				c.fillRect(4, y2, pw - 8, ch - 4);
				c.fillStyle = stud;
				c.fillRect(6, y2 + ch - 8, 2, 2);
				c.fillRect(pw - 8, y2 + ch - 8, 2, 2);
				var tex = bmp.tex();
				if (!tex) { rf75DiscardBmp(bmp); return null; }
				rf75CommitStaticBmp(bmp);
				game.cache.addSpriteSheet('DialogPanel3Slice', tex, pw, ch);
				return 'DialogPanel3Slice';
			}
			window.__rf3EnsureDialogPanelTex = rf3EnsureDialogPanelTex;
			function rf3Measure24(s) {
				if (!s) return 0;
				if (typeof __rf3 !== 'undefined' && __rf3.text_make && __rf3.text_w && __rf3.text_free) {
					var h = __rf3.text_make(s, 24, 4, 0);
					var w = h ? __rf3.text_w(h) : 0;
					if (h) __rf3.text_free(h);
					if (w > 0) return w;
				}
				var w2 = 0;
				for (var i = 0; i < s.length; i++) w2 += (s.charCodeAt(i) > 127 ? 24 : 13);
				return w2;
			}
			function rf3WrapDialogLines(raw, maxGameW) {
				var paras = String(raw || '').split('\n'), out = [];
				var breakAfter = '，。！？；：、,.!?;: ';
				for (var pi = 0; pi < paras.length; pi++) {
					var p = paras[pi].trim();
					if (!p) { out.push(''); continue; }
					while (p.length > 0) {
						if (rf3Measure24(p) <= maxGameW) { out.push(p); break; }
						// Find longest prefix that fits maxGameW
						var lo = 1, hi = p.length, fit = 1;
						while (lo <= hi) {
							var mid = (lo + hi) >> 1;
							if (rf3Measure24(p.slice(0, mid)) <= maxGameW) { fit = mid; lo = mid + 1; }
							else hi = mid - 1;
						}
						// Prefer breaking right after punctuation or space within [fit*0.45 .. fit]
						var cut = fit, minCut = Math.max(1, Math.floor(fit * 0.45));
						for (var k = fit; k >= minCut; k--) {
							if (breakAfter.indexOf(p.charAt(k - 1)) >= 0) { cut = k; break; }
						}
						// Avoid leaving a single leading punctuation char on the next line
						if (cut < p.length && '，。！？；：、,.!?;:'.indexOf(p.charAt(cut)) >= 0 && cut > 2) {
							cut -= 1;
						}
						out.push(p.slice(0, cut).trim());
						p = p.slice(cut).trim();
					}
				}
				return out;
			}
			UIDialogMenu.prototype.setDialog = function (dialog) {
				// Match the raw rest tutorial before either dialog layout measures or wraps it.
				if (dialog && dialog.text === '你的生命值很低，按住shift并点击你自己休息直到痊愈。')
					dialog.text = '你的生命值很低。\n' + restPrompt81;
				if (window.__rf3DisableBigDialog)
					return _dlgOrigSet.apply(this, arguments);
				// M69: keep the upstream resolution order and evaluate dynamic content ONCE.
				// Capture raw strings before its 43/44-character wrapping; do not call the
				// dialog's functions again after dialog.func may have changed game state.
				var rawText, resolvedLabels = [], savedSetters = [];
				function captureSetter(object, receive) {
					var descriptor = Object.getOwnPropertyDescriptor(object, 'setText');
					var original = object.setText;
					Object.defineProperty(object, 'setText', {
						value: function (text) {
							receive(text);
							return original.apply(this, arguments);
						},
						writable: descriptor && 'writable' in descriptor ? descriptor.writable : true,
						enumerable: descriptor ? descriptor.enumerable : false,
						configurable: descriptor ? descriptor.configurable : true
					});
					savedSetters.push({ object: object, descriptor: descriptor });
				}
				var r;
				try {
					captureSetter(this, function (text) { rawText = text; });
					for (var si = 0; this.buttons && si < this.buttons.length; si++) {
						(function (slot, button) {
							// Upstream assigns button.index AFTER calling this setter.
							captureSetter(button, function (text) { resolvedLabels[slot] = text; });
						})(si, this.buttons[si]);
					}
					r = _dlgOrigSet.apply(this, arguments);
				} finally {
					for (var ri = savedSetters.length - 1; ri >= 0; ri--) {
						var saved = savedSetters[ri];
						if (saved.descriptor)
							Object.defineProperty(saved.object, 'setText', saved.descriptor);
						else delete saved.object.setText;
					}
				}
				// A dialog.func may synchronously open a different dialog: keep that layout.
				if (this.currentDialog !== dialog) return r;
				if (!this.textBox || !this.textBox.group || !this.textBox.text || !this.buttons) return r;

				var btnFont = (typeof HUGE_WHITE_FONT !== 'undefined') ? HUGE_WHITE_FONT : null;
				var panelW = DLG_PW_DEV * DLG_SCALE; // 613.33 game px
				var padX = 36;
				if (typeof translator !== 'undefined' && translator.translate) rawText = translator.translate(rawText);
				var lines = rf3WrapDialogLines(rawText, panelW - padX * 2);
				// Avoid trailing blank line from wrap
				while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();

				// Collect visible response buttons and clean labels BEFORE allocating textures
				// so 2-choice dialogs do not eagerly allocate DialogBtn260 and failures leave UI intact.
				var visBtns = [], labels = [], maxLblW = 0;
				for (var bi = 0; bi < this.buttons.length; bi++) {
					var b = this.buttons[bi];
					if (!b || !b.group || !b.group.visible) continue;
					var lbl = resolvedLabels[bi];
					lbl = String(lbl || '').trim();
					if (typeof translator !== 'undefined' && translator.translate) lbl = translator.translate(lbl);
					var lw = rf3Measure24(lbl);
					if (lw > maxLblW) maxLblW = lw;
					visBtns.push(b);
					labels.push(lbl);
				}

				// Decide button layout (exact 1:1 device pixels)
				var n = visBtns.length;
				var btnH = 36 * DLG_SCALE; // 48 game px
				var rowGap = 14;
				var useShortRow = (n === 1) || (n === 2 && maxLblW <= 146 * DLG_SCALE);
				var useGrid2x2 = !useShortRow && (n === 3 || n === 4) && maxLblW <= 146 * DLG_SCALE;
				var needShortBtn = n > 0 && (useShortRow || useGrid2x2);
				var needLongBtn = n > 0 && !useShortRow && !useGrid2x2;
				var panelKey = rf3EnsureDialogPanelTex();
				var shortBtnKey = needShortBtn ? rf3EnsureBevelButtonTex('MainMenuBigButton', 176, 36) : null;
				var btn260Key = needLongBtn ? rf3EnsureBevelButtonTex('DialogBtn260', 260, 36) : null;
				if (!panelKey || (needShortBtn && !shortBtnKey) || (needLongBtn && !btn260Key)) return r;

				if (btnFont) this.textBox.text.setStyle(btnFont);
				this.textBox.text.lineSpacing = 4;
				this.textBox.text.setText(lines.join('\n'));
				var numRows = useShortRow ? 1 : (useGrid2x2 ? 2 : n);
				var btnsBlockH = numRows > 0 ? (numRows * btnH + (numRows - 1) * rowGap) : 0;

				// Dynamic panel geometry centered in world viewport (x=0..HUD_START_X, y=0..SCREEN_HEIGHT)
				var cx = (typeof HUD_START_X !== 'undefined' ? HUD_START_X : 950) / 2; // 475
				var cy = (typeof SCREEN_HEIGHT !== 'undefined' ? SCREEN_HEIGHT : 720) / 2; // 360
				// NOTE: Text._h is the native text *handle*, not a height; _fh is the measured height.
				var textH = this.textBox.text._fh || (lines.length * 40);
				var textW = this.textBox.text._w || 0;
				var topPad = 28, midGap = 28, botPad = 26;
				var totalH = topPad + textH + (n > 0 ? midGap + btnsBlockH : 0) + botPad;
				var capH = DLG_CAP_DEV * DLG_SCALE; // 21.333 game px
				var minMidH = 4 * DLG_SCALE;
				var midH = Math.max(minMidH, totalH - capH * 2);
				// Snap midH to exact device pixels so top/mid/bottom caps meet seamlessly
				var midDevPx = Math.ceil(midH / DLG_SCALE);
				midH = midDevPx * DLG_SCALE;
				totalH = capH * 2 + midH;

				var panelX = Math.round(cx - panelW / 2);
				var panelY = Math.round(cy - totalH / 2);
				if (panelY < 20) panelY = 20;
				if (panelY + totalH > 700) panelY = Math.max(12, Math.round(700 - totalH));

				// Restyle textBox 3-slice sprites (children[0..2]) to DialogPanel3Slice
				var tCh = this.textBox.group.children;
				if (tCh && tCh.length >= 3) {
					tCh[0].loadTexture(panelKey, 0);
					tCh[0].x = panelX; tCh[0].y = panelY;
					tCh[0].scale.setTo(DLG_SCALE, DLG_SCALE);
					tCh[1].loadTexture(panelKey, 1);
					tCh[1].x = panelX; tCh[1].y = panelY + capH;
					tCh[1].scale.setTo(DLG_SCALE, midDevPx / DLG_CAP_DEV * DLG_SCALE);
					tCh[2].loadTexture(panelKey, 2);
					tCh[2].x = panelX; tCh[2].y = panelY + capH + midH;
					tCh[2].scale.setTo(DLG_SCALE, DLG_SCALE);
				}

				// Position dialog text cleanly (centered block for short 1-2 line prompts, left-padded for long lore)
				if (lines.length <= 2 && textW > 0 && textW <= panelW - padX * 2) {
					this.textBox.text.anchor.setTo(0.5, 0);
					this.textBox.text.x = cx;
				} else {
					this.textBox.text.anchor.setTo(0, 0);
					this.textBox.text.x = panelX + padX;
				}
				this.textBox.text.y = panelY + topPad;

				// Position and style response buttons
				var btnStartY = panelY + topPad + textH + midGap + btnH / 2;
				var colGap = 20 * DLG_SCALE; // 26.67 game px
				var shortBtnW = 176 * DLG_SCALE; // same 234.67 x 48 game px as MainMenu
				for (var vi = 0; vi < n; vi++) {
					var vb = visBtns[vi], bx, by, useKey;
					if (useShortRow) {
						useKey = shortBtnKey;
						by = btnStartY;
						bx = (n === 1) ? cx : (vi === 0 ? (cx - (shortBtnW + colGap) / 2) : (cx + (shortBtnW + colGap) / 2));
					} else if (useGrid2x2) {
						useKey = shortBtnKey;
						var row = vi >> 1, col = vi & 1;
						by = btnStartY + row * (btnH + rowGap);
						var rowItems = (row === 1 && n === 3) ? 1 : 2;
						bx = (rowItems === 1) ? cx : (col === 0 ? (cx - (shortBtnW + colGap) / 2) : (cx + (shortBtnW + colGap) / 2));
					} else {
						useKey = btn260Key;
						bx = cx;
						by = btnStartY + vi * (btnH + rowGap);
					}
					vb.boxTop.loadTexture(useKey, 0);
					vb.boxTop.scale.setTo(DLG_SCALE, DLG_SCALE);
					vb.boxTop.anchor.setTo(0.5, 0.5);
					vb.boxTop.x = bx;
					vb.boxTop.y = by;
					vb.boxTop.setFrames(1, 0, 0, 0);
					vb.boxTop.visible = true;
					if (vb.boxTop.input) vb.boxTop.input.enabled = true;
					if (vb.boxMid) { vb.boxMid.visible = false; if (vb.boxMid.input) vb.boxMid.input.enabled = false; }
					if (vb.boxBottom) { vb.boxBottom.visible = false; if (vb.boxBottom.input) vb.boxBottom.input.enabled = false; }
					if (btnFont) vb.text.setStyle(btnFont);
					vb.text.setText(labels[vi]);
					vb.text.anchor.setTo(0.5, 0.5);
					vb.text.x = bx;
					vb.text.y = by + 2;
				}
				if (typeof game !== 'undefined' && game && game.input && game.input.invalidateIndex)
					game.input.invalidateIndex();
				return r;
			};
			UIDialogMenu.prototype.__rf61BigDialog = true;
			UIDialogMenu.prototype.__rf69ConfirmDialog = true;
		}
		// M62: ClassSelectMenu rows matching the M60 MainMenu buttons (48 game px tall beveled
		// 1:1 pixel-art texture, HUGE_WHITE_FONT 24px). Portrait + class name sit inside the row
		// button; the three achievement icons (first win / <60 min / <45 min) move to a right-hand
		// column instead of under the name. Best win time remains in the hover stats text.
		// menu-class.js may load after the perf patches install, so retry until it exists.
		function rf62InstallClassMenu() {
		if (typeof ClassSelectMenu === 'undefined' || !ClassSelectMenu || !ClassSelectMenu.prototype ||
		    !ClassSelectMenu.prototype.open) return false;
		if (!ClassSelectMenu.prototype.__rf62BigClassMenu) {
			var _csOrigOpen = ClassSelectMenu.prototype.open;
			ClassSelectMenu.prototype.open = function () {
				var r = _csOrigOpen.apply(this, arguments);
				if (window.__rf3DisableBigClassMenu) return r;
				if (!this.classPanelList || !this.challengeButton || !this.backButton) return r;
				// 123x36 texture * 4/3 = 164x48 game px: leaves room for three 48px icons on the right.
				var rowKey = rf3EnsureBevelButtonTex('ClassRowButton123', 123, 36);
				if (!rowKey) return r;
				var backKey = rf3EnsureBevelButtonTex('MainMenuBigButton', 176, 36);
				var font = (typeof HUGE_WHITE_FONT !== 'undefined') ? HUGE_WHITE_FONT : null;
				// Rows 48px tall with an 8px gap (SP=56). Achievement icons are scaled to the button
				// height (20px tile * 2.4 = 48px) and laid out 52px apart: 1124/1176/1228 -> right edge 1276.
				var X0 = HUD_START_X + 4, Y0 = 38, SP = 56, BH = 48, S = 4 / 3;
				var ICON = 48, ICON_SP = 52, ICON_SCALE = ICON / 20, iconX = SCREEN_WIDTH - 4 - ICON - 2 * ICON_SP;
				function styleRow(btn, img, txt, icons, y) {
					if (!btn.__rf62) {
						btn.loadTexture(rowKey, 0);
						btn.scale.setTo(S, S);
						btn.setFrames(1, 0, 0, 0);
						if (txt && font) txt.setStyle(font);
						if (txt) txt.anchor.setTo(0, 0.5);
						btn.__rf62 = true;
					}
					btn.x = X0; btn.y = y;
					if (img) { img.x = X0 + 6; img.y = y + 4; }
					if (txt) { txt.x = X0 + 54; txt.y = y + BH / 2 + 2; }
					for (var k = 0; icons && k < icons.length; k++) {
						icons[k].scale.setTo(ICON_SCALE, ICON_SCALE);
						icons[k].x = iconX + k * ICON_SP;
						icons[k].y = y;
					}
				}
				var list = this.classPanelList, i;
				for (i = 0; i < list.length; i++) {
					var p = list[i];
					// Name only: at 24px the "[best time]" suffix would overflow the row.
					if (p.text && typeof translator !== 'undefined' && translator.getText)
						p.text.setText(translator.getText(p.className));
					styleRow(p.button, p.image, p.text, p.achievementIcons, Y0 + i * SP);
				}
				styleRow(this.challengeButton, this.challengeSprite, this.challengeText,
				         this.challengeAchivements, Y0 + list.length * SP);
				var b = this.backButton;
				if (backKey && b && b.button && b.text) {
					if (!b.__rf62) {
						b.button.loadTexture(backKey, 0);
						b.button.scale.setTo(S, S);
						b.button.anchor.setTo(0.5, 0.5);
						b.button.setFrames(1, 0, 0, 0);
						if (font) b.text.setStyle(font);
						b.text.x = 0;
						b.text.y = 2;
						b.text.anchor.setTo(0.5, 0.5);
						b.__rf62 = true;
					}
					b.group.y = Y0 + list.length * SP + BH + 12 + BH / 2;
				}
				if (this.titleText) this.titleText.y = 4;
				this.__rf62Styled = true;
				if (typeof game !== 'undefined' && game && game.input && game.input.invalidateIndex)
					game.input.invalidateIndex();
				return r;
			};
			// M62c: the hover/tap tooltip (achievementText) was anchored at the bottom-left of the
			// menu and grew upward over the buttons. Show it instead in an outlined dark panel to
			// the LEFT of the menu, vertically centred on the pointer, so it never overlaps the menu.
			function rf62EnsureSolidTex(key, color) {
				if (game.cache._sheets && game.cache._sheets[key]) return key;
				var bmp = game.add.bitmapData(4, 4);
				if (!bmp || !bmp._bmp) return null;
				var c = bmp.context || bmp.ctx;
				c.fillStyle = color;
				c.fillRect(0, 0, 4, 4);
				var tex = bmp.tex();
				if (!tex) { rf75DiscardBmp(bmp); return null; }
				rf75CommitStaticBmp(bmp);
				game.cache.addSpriteSheet(key, tex, 4, 4);
				return key;
			}
			var _csOrigUpdate = ClassSelectMenu.prototype.update;
			ClassSelectMenu.prototype.update = function () {
				var r = _csOrigUpdate.apply(this, arguments);
				if (!this.__rf62Styled || window.__rf3DisableBigClassMenu) return r;
				var t = this.achievementText;
				if (!t) return r;
				if (!this.__rf62Tip) {
					var bk = rf62EnsureSolidTex('RF62TipBorder', 'rgb(186,188,206)');
					var fk = rf62EnsureSolidTex('RF62TipFill', 'rgb(22,21,44)');
					if (!bk || !fk) return r;
					this.__rf62Tip = {
						border: gs.createSprite(0, 0, bk, this.group),
						fill: gs.createSprite(0, 0, fk, this.group)
					};
					if (typeof FONT_NAME !== 'undefined')
						t.setStyle({ font: '19px ' + FONT_NAME, fill: '#ffffff', stroke: '#000000', strokeThickness: 3 });
					t.lineSpacing = 0;
					t.anchor.setTo(0, 0);
					this.group.bringToTop(t);
					if (game.input && game.input.invalidateIndex) game.input.invalidateIndex();
				}
				var tip = this.__rf62Tip, show = !!(t.text && t.text.length);
				tip.border.visible = show;
				tip.fill.visible = show;
				t.visible = show;
				if (!show) return r;
				var PAD = 8, w = t._fw || t.width || 0, h = t._fh || t.height || 0;
				// +4: the 3px text stroke is not included in the measured width.
				var bw = w + PAD * 2 + 4, bh = h + PAD * 2;
				var py = (game.input && game.input.activePointer) ? game.input.activePointer.y : SCREEN_HEIGHT / 2;
				var bx = HUD_START_X - 8 - bw;
				var by = Math.max(4, Math.min(SCREEN_HEIGHT - 4 - bh, Math.round(py - bh / 2)));
				tip.border.x = bx - 2; tip.border.y = by - 2;
				tip.border.scale.setTo((bw + 4) / 4, (bh + 4) / 4);
				tip.fill.x = bx; tip.fill.y = by;
				tip.fill.scale.setTo(bw / 4, bh / 4);
				t.x = bx + PAD;
				t.y = by + PAD;
				return r;
			};
			ClassSelectMenu.prototype.__rf62BigClassMenu = true;
		}
		return true;
		}
		// M63: RaceSelectMenu matching the M60 MainMenu / M62 ClassSelectMenu style: same 176x36
		// beveled texture at 4/3 (234.67x48 game px), HUGE_WHITE_FONT 24px labels, 56px row pitch.
		// The race description (src/menu/menu-race.js `this.text`, bottom-left, 16px) moves into
		// an outlined dark panel under the buttons with the 19px outlined tooltip font.
		function rf63SolidTex(key, color) {
			if (game.cache._sheets && game.cache._sheets[key]) return key;
			var bmp = game.add.bitmapData(4, 4);
			if (!bmp || !bmp._bmp) return null;
			var c = bmp.context || bmp.ctx;
			c.fillStyle = color;
			c.fillRect(0, 0, 4, 4);
			var tex = bmp.tex();
			if (!tex) { rf75DiscardBmp(bmp); return null; }
			rf75CommitStaticBmp(bmp);
			game.cache.addSpriteSheet(key, tex, 4, 4);
			return key;
		}
		function rf63InstallRaceMenu() {
			if (typeof RaceSelectMenu === 'undefined' || !RaceSelectMenu || !RaceSelectMenu.prototype ||
			    !RaceSelectMenu.prototype.open) return false;
			if (RaceSelectMenu.prototype.__rf63BigRaceMenu) return true;
			var _rsOpen = RaceSelectMenu.prototype.open;
			RaceSelectMenu.prototype.open = function () {
				var r = _rsOpen.apply(this, arguments);
				if (window.__rf3DisableBigRaceMenu) return r;
				if (!this.raceButtons || !this.backButton) return r;
				var key = rf3EnsureBevelButtonTex('MainMenuBigButton', 176, 36);
				if (!key) return r;
				var font = (typeof HUGE_WHITE_FONT !== 'undefined') ? HUGE_WHITE_FONT : null;
				var cx = HUD_START_X + (SCREEN_WIDTH - HUD_START_X) / 2, Y0 = 62, SP = 56;
				var btns = this.raceButtons.concat([this.backButton]), i;
				for (i = 0; i < btns.length; i++) {
					var b = btns[i];
					if (!b || !b.button || !b.text) continue;
					if (!b.__rf63) {
						b.button.loadTexture(key, 0);
						b.button.scale.setTo(4 / 3, 4 / 3);
						b.button.anchor.setTo(0.5, 0.5);
						b.button.setFrames(1, 0, 0, 0);
						if (font) b.text.setStyle(font);
						b.text.x = 0;
						b.text.y = 2;
						b.text.anchor.setTo(0.5, 0.5);
						b.__rf63 = true;
					}
					b.group.x = cx;
					// Back button gets an extra 12px gap to separate it from the race list.
					b.group.y = Y0 + i * SP + (i === btns.length - 1 ? 12 : 0);
				}
				if (this.titleText) this.titleText.y = 4;
				this.__rf63Styled = true;
				this.__rf63DescTop = Y0 + (btns.length - 1) * SP + 12 + 24 + 16;
				if (typeof game !== 'undefined' && game && game.input && game.input.invalidateIndex)
					game.input.invalidateIndex();
				return r;
			};
			var _rsUpdate = RaceSelectMenu.prototype.update;
			RaceSelectMenu.prototype.update = function () {
				var r = _rsUpdate.apply(this, arguments);
				if (!this.__rf63Styled || window.__rf3DisableBigRaceMenu) return r;
				var t = this.text;
				if (!t) return r;
				if (!this.__rf63Panel) {
					var bk = rf63SolidTex('RF62TipBorder', 'rgb(186,188,206)');
					var fk = rf63SolidTex('RF62TipFill', 'rgb(22,21,44)');
					if (!bk || !fk) return r;
					this.__rf63Panel = {
						border: gs.createSprite(0, 0, bk, this.group),
						fill: gs.createSprite(0, 0, fk, this.group)
					};
					if (typeof FONT_NAME !== 'undefined')
						t.setStyle({ font: '19px ' + FONT_NAME, fill: '#ffffff', stroke: '#000000', strokeThickness: 3 });
					t.lineSpacing = 0;
					t.wordWrap = false;
					t.anchor.setTo(0, 0);
					// Auto-wrap each description line to the panel's inner width, measured with a
					// hidden probe text in the same font. Prefer breaking at the last space; CJK
					// runs break between characters. Wrapping only runs when the text changes.
					var maxW = (SCREEN_WIDTH - 8 - (HUD_START_X + 8)) - 16 - 6;
					var probe = gs.createText(0, 0, '', t.style, this.group);
					probe.visible = false;
					var measure = function (s) { probe.setText(s); return probe._fw || probe.width || 0; };
					var wrapLine = function (line) {
						var out = [], cur = '', i, ch, sp;
						for (i = 0; i < line.length; i++) {
							ch = line.charAt(i);
							if (cur && measure(cur + ch) > maxW) {
								sp = cur.lastIndexOf(' ');
								if (sp > 0 && ch !== ' ') {
									out.push(cur.slice(0, sp));
									cur = cur.slice(sp + 1) + ch;
								} else {
									out.push(cur.replace(/\s+$/, ''));
									cur = (ch === ' ') ? '' : ch;
								}
							} else {
								cur += ch;
							}
						}
						out.push(cur);
						return out.join('\n');
					};
					var origSet = t.setText, raw = null;
					t.setText = function (s) {
						s = (s === undefined || s === null) ? '' : String(s);
						if (s === raw) return t;
						raw = s;
						return origSet.call(t, s ? s.split('\n').map(wrapLine).join('\n') : '');
					};
					var curText = t.text;
					t.setText(curText);
					this.group.bringToTop(t);
					if (game.input && game.input.invalidateIndex) game.input.invalidateIndex();
				}
				var p = this.__rf63Panel, show = !!(t.text && t.text.length);
				p.border.visible = show;
				p.fill.visible = show;
				t.visible = show;
				if (!show) return r;
				var PAD = 8, bx = HUD_START_X + 8, bw = SCREEN_WIDTH - 8 - bx;
				var h = t._fh || t.height || 0, bh = h + PAD * 2;
				// Bottom-aligned to the screen edge so the panel grows upward with the text.
				var by = SCREEN_HEIGHT - 6 - bh;
				p.border.x = bx - 2; p.border.y = by - 2;
				p.border.scale.setTo((bw + 4) / 4, (bh + 4) / 4);
				p.fill.x = bx; p.fill.y = by;
				p.fill.scale.setTo(bw / 4, bh / 4);
				t.x = bx + PAD;
				t.y = by + PAD;
				return r;
			};
			RaceSelectMenu.prototype.__rf63BigRaceMenu = true;
			return true;
		}
		// M64: UIOptionsMenu (游戏设置) restyled like the M61 dialog: sculpted DialogPanel3Slice
		// panel sized to content, HUGE_WHITE_FONT 24px title/labels, 440x48 beveled slider tracks
		// with an indigo fill + 10% tick marks (volumes snap to 0.1), MainMenuBigButton 关闭.
		// The 切换全屏 button is hidden: on Vita it is a no-op (nw.Window calls are commented out).
		function rf64SliderTex() {
			if (game.cache._sheets && game.cache._sheets.OptSliderTrack && game.cache._sheets.OptSliderFill) return true;
			var TW = 330, TH = 36;
			var bmp = game.add.bitmapData(TW, TH);
			if (!bmp || !bmp._bmp) return false;
			var c = bmp.context || bmp.ctx;
			c.fillStyle = 'rgb(12,11,22)';
			c.fillRect(2, 0, TW - 4, TH); c.fillRect(0, 2, TW, TH - 4); c.fillRect(1, 1, TW - 2, TH - 2);
			c.fillStyle = 'rgb(186,188,206)'; c.fillRect(2, 1, TW - 4, TH - 2); c.fillRect(1, 2, TW - 2, TH - 4);
			c.fillStyle = 'rgb(220,222,236)'; c.fillRect(2, 1, TW - 4, 1);
			c.fillStyle = 'rgb(118,120,146)'; c.fillRect(2, TH - 2, TW - 4, 1);
			c.fillStyle = 'rgb(16,16,24)'; c.fillRect(2, 2, TW - 4, TH - 4);
			c.fillStyle = 'rgb(30,30,44)'; c.fillRect(3, 3, TW - 6, TH - 6);
			c.fillStyle = 'rgb(58,60,84)';
			for (var i = 1; i < 10; i++) c.fillRect(3 + Math.round((TW - 6) * i / 10), TH - 10, 1, 6);
			var tex = bmp.tex();
			if (!tex) { rf75DiscardBmp(bmp); return false; }
			var FH = TH - 6;
			var bmp2 = game.add.bitmapData(4, FH);
			if (!bmp2 || !bmp2._bmp) { rf75DiscardBmp(bmp); return false; }
			var c2 = bmp2.context || bmp2.ctx;
			c2.fillStyle = 'rgb(92,88,198)'; c2.fillRect(0, 0, 4, FH);
			c2.fillStyle = 'rgb(134,128,230)'; c2.fillRect(0, 0, 4, 2);
			c2.fillStyle = 'rgb(74,70,170)'; c2.fillRect(0, FH - 5, 4, 4);
			c2.fillStyle = 'rgb(56,52,136)'; c2.fillRect(0, FH - 1, 4, 1);
			var tex2 = bmp2.tex();
			if (!tex2) { rf75DiscardBmp(bmp2); rf75DiscardBmp(bmp); return false; }
			rf75CommitStaticBmp(bmp);
			rf75CommitStaticBmp(bmp2);
			game.cache.addSpriteSheet('OptSliderTrack', tex, TW, TH);
			game.cache.addSpriteSheet('OptSliderFill', tex2, 4, FH);
			return true;
		}
		function rf64StyleOptions(m) {
			if (!m.group || !m.soundVolumeSlider || !m.musicVolumeSlider || !m.closeButton) return;
			var S = 4 / 3;
			var panelKey = window.__rf3EnsureDialogPanelTex ? window.__rf3EnsureDialogPanelTex() : null;
			var btnKey = rf3EnsureBevelButtonTex('MainMenuBigButton', 176, 36);
			var zoomKey = rf3EnsureBevelButtonTex('MapZoomButton71', 128, 36);
			if (!panelKey || !btnKey || !zoomKey || !rf64SliderTex()) return;
			m.__rf64Styled = true;
			var font = (typeof HUGE_WHITE_FONT !== 'undefined') ? HUGE_WHITE_FONT : null;
			var snap = function (v) { return Math.round(v / S) * S; };
			var cx = HUD_START_X / 2, cy = SCREEN_HEIGHT / 2;
			var panelW = 460 * S, capH = 16 * S;
			var trackW = 330 * S, trackH = 36 * S, btnH = 36 * S;
			var topPad = 18, titleH = 32, gapTitle = 18, gapSl = 14, gapBtn = 24, botPad = 22;
			var zoomH71 = 108;
			var smoothH77 = 108;
			var contentH = topPad + titleH + gapTitle + trackH * 2 + gapSl + zoomH71 + smoothH77 + gapBtn + btnH + botPad;
			var midDev = Math.ceil(Math.max(4 * S, contentH - capH * 2) / S), midH = midDev * S;
			var totalH = capH * 2 + midH;
			var px = snap(cx - panelW / 2), py = snap(cy - totalH / 2);
			// Hide the original SmallMenu background (first child) and add the 3-slice panel behind.
			var ch = m.group.children;
			if (ch && ch[0] && !ch[0].children) ch[0].visible = false;
			var ys = [py, py + capH, py + capH + midH];
			for (var k = 2; k >= 0; k--) {
				var s = gs.createSprite(px, ys[k], panelKey, m.group);
				s.loadTexture(panelKey, k);
				s.scale.setTo(S, k === 1 ? midDev / 16 * S : S);
				m.group.sendToBack(s);
			}
			if (m.titleText) {
				if (font) m.titleText.setStyle(font);
				m.titleText.anchor.setTo(0.5, 0);
				m.titleText.x = cx;
				m.titleText.y = py + topPad;
			}
			var tx = snap(cx - trackW / 2);
			var y1 = snap(py + topPad + titleH + gapTitle), y2 = y1 + trackH + snap(gapSl);
			var styleBar = function (b, x, y) {
				b.frame.loadTexture('OptSliderTrack', 0);
				b.frame.scale.setTo(S, S);
				b.frame.x = x; b.frame.y = y;
				b.bar.loadTexture('OptSliderFill', 0);
				b.bar.x = x + 3 * S; b.bar.y = y + 3 * S;
				b.setPercent = function (p) {
					p = Math.max(0, Math.min(1, +p || 0));
					if (p <= 0) { this.bar.visible = false; return; }
					this.bar.visible = true;
					this.bar.scale.setTo(324 * p / 4 * S, S);
				};
				if (font) b.text.setStyle(font);
				b.text.anchor.setTo(0.5, 0.5);
				b.text.x = x + trackW / 2;
				b.text.y = y + trackH / 2 + 2;
			};
			styleBar(m.soundVolumeSlider, tx, y1);
			styleBar(m.musicVolumeSlider, tx, y2);
			var styleBtn = function (b, x, y) {
				b.button.loadTexture(btnKey, 0);
				b.button.scale.setTo(S, S);
				b.button.anchor.setTo(0.5, 0.5);
				b.button.setFrames(1, 0, 0, 0);
				if (font) b.text.setStyle(font);
				b.text.x = 0; b.text.y = 2;
				b.text.anchor.setTo(0.5, 0.5);
				b.group.x = x; b.group.y = y;
			};
			// M71: only three map magnifications. Device-authored button art and the
			// already accepted 24-design/18-device font keep the settings text 1:1.
			var zoomTitle = gs.createText(cx, y2 + trackH + 16, '地图放大', font, m.group);
			zoomTitle.anchor.setTo(0.5, 0);
			var choices = [1, 1.2, 1.4], labels71 = ['标准100%', '近景120%', '最大140%'];
			var zoomButtons = [], zy = snap(y2 + trackH + 78), pitch71 = (128 + 12) * S;
			var selectedFont71 = Object.assign({}, font || {}, { fill: '#ffff00' });
			m.__rf71RefreshZoom = function () {
				var selected = normalizeMapZoom71(game.__mapZoom71);
				for (var zi = 0; zi < zoomButtons.length; zi++) {
					var b = zoomButtons[zi], active = choices[zi] === selected;
					b.button.freezeFrames = active; b.button.frame = active ? 1 : 0;
					b.text.setStyle(active ? selectedFont71 : font);
				}
			};
			for (var zi = 0; zi < choices.length; zi++) {
				(function (value, label, x) {
					var b = gs.createTextButton(x, zy, label, function () {
						game.setMapZoom71(value); m.__rf71RefreshZoom();
					}, m, m.group);
					b.button.loadTexture(zoomKey, 0); b.button.scale.setTo(S, S);
					b.button.anchor.setTo(0.5, 0.5); b.button.setFrames(1, 0, 0, 0);
					b.button.__rf71ZoomValue = value;
					b.text.setStyle(font); b.text.x = 0; b.text.y = 2; b.text.anchor.setTo(0.5, 0.5);
					zoomButtons.push(b);
				})(choices[zi], labels71[zi], snap(cx + (zi-1)*pitch71));
			}
			m.__rf71ZoomButtons = zoomButtons; m.__rf71ZoomTitle = zoomTitle;
			m.__rf71RefreshZoom();
			// M77: Smooth directional movement toggle (on by default). Reuses MainMenuBigButton
			// (0 extra bitmaps/textures) and atlas-covered Chinese labels ('平滑移动', '开启', '原版跳格').
			var smoothTitle = gs.createText(cx, y2 + trackH + zoomH71 + 16, '平滑移动', font, m.group);
			smoothTitle.anchor.setTo(0.5, 0);
			var smoothChoices = [true, false], labels77 = ['开启', '原版跳格'];
			var smoothButtons = [], sy77 = snap(y2 + trackH + zoomH71 + 78), halfSpan77 = (176 + 16) * S / 2;
			m.__rf77RefreshSmooth = function () {
				var selected = (typeof game.getSmoothMove77 === 'function')
					? game.getSmoothMove77() : (game.__smoothMove77 !== false);
				for (var si = 0; si < smoothButtons.length; si++) {
					var b = smoothButtons[si], active = smoothChoices[si] === selected;
					b.button.freezeFrames = active; b.button.frame = active ? 1 : 0;
					if (b.__rf77Active !== active) {
						b.__rf77Active = active;
						b.text.setStyle(active ? selectedFont71 : font);
					}
				}
			};
			for (var si = 0; si < smoothChoices.length; si++) {
				(function (value, label, x) {
					var b = gs.createTextButton(x, sy77, label, function () {
						if (typeof game.setSmoothMove77 === 'function') game.setSmoothMove77(value);
						else game.__smoothMove77 = value;
						m.__rf77RefreshSmooth();
					}, m, m.group);
					b.button.loadTexture(btnKey, 0); b.button.scale.setTo(S, S);
					b.button.anchor.setTo(0.5, 0.5); b.button.setFrames(1, 0, 0, 0);
					b.button.__rf77SmoothValue = value;
					b.text.setStyle(font); b.text.x = 0; b.text.y = 2; b.text.anchor.setTo(0.5, 0.5);
					b.__rf77Active = false;
					smoothButtons.push(b);
				})(smoothChoices[si], labels77[si], snap(cx + (si === 0 ? -halfSpan77 : halfSpan77)));
			}
			m.__rf77SmoothButtons = smoothButtons; m.__rf77SmoothTitle = smoothTitle;
			m.__rf77RefreshSmooth();
			styleBtn(m.closeButton, cx, snap(y2 + trackH + zoomH71 + smoothH77 + gapBtn + btnH / 2));
			if (m.fullScreenButton && m.fullScreenButton.group) {
				m.fullScreenButton.group.visible = false;
				var fb = m.fullScreenButton.button;
				if (fb) { fb.visible = false; if (fb.input) fb.input.enabled = false; }
			}
			m.__rf64Geom = { px: px, py: py, w: panelW, h: totalH, tx: tx, y1: y1, y2: y2 };
			if (typeof game !== 'undefined' && game && game.input && game.input.invalidateIndex)
				game.input.invalidateIndex();
		}
		function rf64InstallOptionsMenu() {
			if (typeof UIOptionsMenu === 'undefined' || !UIOptionsMenu || !UIOptionsMenu.prototype ||
			    !UIOptionsMenu.prototype.open) return false;
			if (UIOptionsMenu.prototype.__rf64BigOptions) return true;
			var _omOpen = UIOptionsMenu.prototype.open;
			UIOptionsMenu.prototype.open = function () {
				if (!window.__rf3DisableBigOptions && !this.__rf64Styled) rf64StyleOptions(this);
				if (this.__rf71RefreshZoom) this.__rf71RefreshZoom();
				if (this.__rf77RefreshSmooth) this.__rf77RefreshSmooth();
				return _omOpen.apply(this, arguments);
			};
			UIOptionsMenu.prototype.__rf64BigOptions = true;
			return true;
		}
		// M65: UIGameMenu (游戏菜单) restyled to match M64 options: same DialogPanel3Slice panel
		// sized to content, HUGE 24px title, MainMenuBigButton (235x48) stacked at 56px pitch,
		// 关闭 separated below. Original SmallMenu background hidden.
		function rf65StyleGameMenu(m) {
			if (!m.group || !m.closeButton || !m.helpButton) return;
			var S = 4 / 3;
			var panelKey = window.__rf3EnsureDialogPanelTex ? window.__rf3EnsureDialogPanelTex() : null;
			var btnKey = rf3EnsureBevelButtonTex('MainMenuBigButton', 176, 36);
			if (!panelKey || !btnKey) return;
			m.__rf65Styled = true;
			var font = (typeof HUGE_WHITE_FONT !== 'undefined') ? HUGE_WHITE_FONT : null;
			var snap = function (v) { return Math.round(v / S) * S; };
			// 返回到桌面 has no meaning on PS Vita (nw.App.closeAllWindows is commented out upstream).
			if (m.desktopButton && m.desktopButton.group) {
				m.desktopButton.group.visible = false;
				var db = m.desktopButton.button;
				if (db) { db.visible = false; if (db.input) db.input.enabled = false; }
			}
			// An explicit rest command, not a latched Shift modifier (which would also
			// bypass the unsafe-terrain check on the next move).
			m.restButton = gs.createTextButton(0, 0, '休息', function () {
				if (gs.state !== 'GAME_MENU_STATE' || !this.group.visible) return;
				var pc = gs.pc;
				this.close();
				if (!pc || !pc.isAlive || gs.activeCharacter !== pc) return;
				if (gs.numVisibleNPCs() !== 0) pc.popUpText('附近有敌人!', '#ff0000');
				else pc.rest();
			}, m, m.group);
			var btns = [m.restButton, m.helpButton, m.optionsButton, m.exitButton].filter(function (b) {
				return b && b.group && b.button && b.text;
			});
			var cx = HUD_START_X / 2, cy = SCREEN_HEIGHT / 2;
			var panelW = 460 * S, capH = 16 * S, btnH = 36 * S, SP = 56;
			var topPad = 22, titleH = 32, gapTitle = 24, gapClose = 24, botPad = 26;
			var listH = btns.length * btnH + (btns.length - 1) * (SP - btnH);
			var contentH = topPad + titleH + gapTitle + listH + gapClose + btnH + botPad;
			var midDev = Math.ceil(Math.max(4 * S, contentH - capH * 2) / S), midH = midDev * S;
			var totalH = capH * 2 + midH;
			var px = snap(cx - panelW / 2), py = snap(cy - totalH / 2);
			var ch = m.group.children;
			if (ch && ch[0] && !ch[0].children) ch[0].visible = false;
			var ys = [py, py + capH, py + capH + midH];
			for (var k = 2; k >= 0; k--) {
				var s = gs.createSprite(px, ys[k], panelKey, m.group);
				s.loadTexture(panelKey, k);
				s.scale.setTo(S, k === 1 ? midDev / 16 * S : S);
				m.group.sendToBack(s);
			}
			if (m.titleText) {
				if (font) m.titleText.setStyle(font);
				m.titleText.setText('游戏菜单');
				m.titleText.anchor.setTo(0.5, 0);
				m.titleText.x = cx;
				m.titleText.y = py + topPad;
			}
			var styleBtn = function (b, x, y) {
				b.button.loadTexture(btnKey, 0);
				b.button.scale.setTo(S, S);
				b.button.anchor.setTo(0.5, 0.5);
				b.button.setFrames(1, 0, 0, 0);
				if (font) b.text.setStyle(font);
				b.text.x = 0; b.text.y = 2;
				b.text.anchor.setTo(0.5, 0.5);
				b.group.x = x; b.group.y = y;
			};
			var y0 = py + topPad + titleH + gapTitle + btnH / 2;
			for (var i = 0; i < btns.length; i++) styleBtn(btns[i], cx, y0 + i * SP);
			styleBtn(m.closeButton, cx, y0 + listH - btnH / 2 + gapClose + btnH / 2);
			m.__rf65Geom = { px: px, py: py, w: panelW, h: totalH, y0: y0,
				closeY: m.closeButton.group.y };
			if (typeof game !== 'undefined' && game && game.input && game.input.invalidateIndex)
				game.input.invalidateIndex();
		}
		function rf65InstallGameMenu() {
			if (typeof UIGameMenu === 'undefined' || !UIGameMenu || !UIGameMenu.prototype ||
			    !UIGameMenu.prototype.open) return false;
			if (UIGameMenu.prototype.__rf65BigGameMenu) return true;
			var _gmOpen = UIGameMenu.prototype.open;
			UIGameMenu.prototype.open = function () {
				if (!window.__rf3DisableBigGameMenu && !this.__rf65Styled) rf65StyleGameMenu(this);
				return _gmOpen.apply(this, arguments);
			};
			UIGameMenu.prototype.__rf65BigGameMenu = true;
			return true;
		}
		// M66: UIHelpMenu (控制) rewritten for PS Vita: the original page lists PC keyboard keys
		// (Shift/Tab/Esc/numbers). Shows the actual pad mapping from PAD_KEYS above plus touch,
		// with drawn ×○□△ face-button icons (the font atlas has no such glyphs) and beveled pills
		// for 方向键/触屏/L/R/SELECT/START, in the M61/M64 panel style.
		function rf66IconTex() {
			if (game.cache._sheets && game.cache._sheets.VitaPadIcons) return 'VitaPadIcons';
			var D = 21, bmp = game.add.bitmapData(D * 4, D);
			if (!bmp || !bmp._bmp) return null;
			var c = bmp.context || bmp.ctx;
			var cols = ['rgb(124,178,232)', 'rgb(255,108,108)', 'rgb(255,112,236)', 'rgb(72,222,164)'];
			function inTri(dx, dy, ap, base, hw) {
				return dy >= ap && dy <= base && Math.abs(dx) <= (dy - ap) / (base - ap) * hw;
			}
			for (var f = 0; f < 4; f++) {
				for (var y = 0; y < D; y++) for (var x = 0; x < D; x++) {
					var dx = x - 10, dy = y - 10, r = Math.sqrt(dx * dx + dy * dy), col = null;
					if (r > 10.4) continue;
					col = r > 9.0 ? 'rgb(186,188,206)' : 'rgb(28,28,40)';
					var on = false;
					if (f === 0) on = Math.abs(dx) <= 4 && Math.abs(dy) <= 4 && (Math.abs(dx - dy) <= 0.5 || Math.abs(dx + dy) <= 0.5 || Math.abs(dx - dy) === 1 || Math.abs(dx + dy) === 1);
					else if (f === 1) on = r >= 3.4 && r <= 5.4;
					else if (f === 2) on = Math.max(Math.abs(dx), Math.abs(dy)) >= 4 && Math.max(Math.abs(dx), Math.abs(dy)) <= 5;
					else on = inTri(dx, dy, -5, 4, 5.6) && !inTri(dx, dy, -2.4, 2.6, 3.0);
					if (on) col = cols[f];
					c.fillStyle = col;
					c.fillRect(f * D + x, y, 1, 1);
				}
			}
			var tex = bmp.tex();
			if (!tex) { rf75DiscardBmp(bmp); return null; }
			rf75CommitStaticBmp(bmp);
			game.cache.addSpriteSheet('VitaPadIcons', tex, D, D);
			return 'VitaPadIcons';
		}
		window.__rf66Rows = [
			['p66', '方向键', '移动角色，菜单中选择选项'],
			['p66', '左摇杆', '移动角色，菜单中选择选项'],
			['p66', '右摇杆', '右栏选择：技能 / 武器 / 物品'],
			['p66', '触屏', '点击图块移动攻击，或直接点菜单'],
			['ico', 0, '攻击最近敌人 / 菜单确认与施法'],
			['ico', 1, '取消或关闭菜单，退出右栏选择'],
			['ico', 2, '自动探索'],
			['ico', 3, '打开或关闭角色菜单'],
			['p40', 'L', '快速武器攻击 / 上楼梯 / 切换分类'],
			['p40', 'R', '切换武器 / 下楼梯 / 切换分类'],
			['p66', 'SELECT', '快速休息（恢复生命与魔力）'],
			['p66', 'START', '打开或关闭游戏菜单']
		];
		function rf66StyleHelp(m) {
			if (!m.group || !m.closeButton) return;
			var S = 4 / 3;
			var panelKey = window.__rf3EnsureDialogPanelTex ? window.__rf3EnsureDialogPanelTex() : null;
			var btnKey = rf3EnsureBevelButtonTex('MainMenuBigButton', 176, 36);
			var p40 = rf3EnsureBevelButtonTex('KeyPill40', 40, 24);
			var p66 = rf3EnsureBevelButtonTex('KeyPill66', 66, 24);
			var icoKey = rf66IconTex();
			if (!panelKey || !btnKey || !p40 || !p66 || !icoKey) return;
			m.__rf66Styled = true;
			var font = (typeof HUGE_WHITE_FONT !== 'undefined') ? HUGE_WHITE_FONT : null;
			var FN = (typeof FONT_NAME !== 'undefined') ? FONT_NAME : 'sans';
			var descFont = { font: '19px ' + FN, fill: '#ffffff', stroke: '#000000', strokeThickness: 3 };
			var pillFont = { font: '16px ' + FN, fill: '#ffffff', stroke: '#000000', strokeThickness: 3 };
			var snap = function (v) { return Math.round(v / S) * S; };
			var rows = window.__rf66Rows;
			var cx = HUD_START_X / 2, cy = SCREEN_HEIGHT / 2;
			var panelW = 460 * S, capH = 16 * S, btnH = 36 * S, RP = 36;
			var topPad = 22, titleH = 32, gapTitle = 18, gapClose = 22, botPad = 26;
			var contentH = topPad + titleH + gapTitle + rows.length * RP + gapClose + btnH + botPad;
			var midDev = Math.ceil(Math.max(4 * S, contentH - capH * 2) / S), midH = midDev * S;
			var totalH = capH * 2 + midH;
			var px = snap(cx - panelW / 2), py = snap(cy - totalH / 2);
			var ch = m.group.children;
			if (ch && ch[0] && !ch[0].children) ch[0].visible = false;
			if (m.text) m.text.visible = false;
			var ys = [py, py + capH, py + capH + midH];
			for (var k = 2; k >= 0; k--) {
				var s = gs.createSprite(px, ys[k], panelKey, m.group);
				s.loadTexture(panelKey, k);
				s.scale.setTo(S, k === 1 ? midDev / 16 * S : S);
				m.group.sendToBack(s);
			}
			if (m.titleText) {
				if (font) m.titleText.setStyle(font);
				m.titleText.anchor.setTo(0.5, 0);
				m.titleText.x = cx;
				m.titleText.y = py + topPad;
			}
			var keyCx = snap(px + 36 + 44), descX = snap(px + 36 + 88 + 16);
			var ry0 = py + topPad + titleH + gapTitle + RP / 2;
			for (var i = 0; i < rows.length; i++) {
				var row = rows[i], ry = snap(ry0 + i * RP), spr;
				if (row[0] === 'ico') {
					spr = gs.createSprite(keyCx, ry, icoKey, m.group);
					spr.loadTexture(icoKey, row[1]);
				} else {
					var pk = row[0] === 'p40' ? p40 : p66;
					spr = gs.createSprite(keyCx, ry, pk, m.group);
					spr.loadTexture(pk, 0);
				}
				spr.anchor.setTo(0.5, 0.5);
				spr.scale.setTo(S, S);
				if (row[0] !== 'ico') {
					var lt = gs.createText(keyCx, ry + 2, row[1], pillFont, m.group);
					lt.anchor.setTo(0.5, 0.5);
				}
				var dt = gs.createText(descX, ry + 2, row[2], descFont, m.group);
				dt.anchor.setTo(0, 0.5);
			}
			var b = m.closeButton;
			b.button.loadTexture(btnKey, 0);
			b.button.scale.setTo(S, S);
			b.button.anchor.setTo(0.5, 0.5);
			b.button.setFrames(1, 0, 0, 0);
			if (font) b.text.setStyle(font);
			b.text.x = 0; b.text.y = 2;
			b.text.anchor.setTo(0.5, 0.5);
			b.group.x = cx;
			b.group.y = ry0 + (rows.length - 1) * RP + RP / 2 + gapClose + btnH / 2;
			m.group.bringToTop(b.group);
			m.__rf66Geom = { px: px, py: py, w: panelW, h: totalH, closeY: b.group.y };
			if (typeof game !== 'undefined' && game && game.input && game.input.invalidateIndex)
				game.input.invalidateIndex();
		}
		function rf66InstallHelpMenu() {
			if (typeof UIHelpMenu === 'undefined' || !UIHelpMenu || !UIHelpMenu.prototype ||
			    !UIHelpMenu.prototype.open) return false;
			if (UIHelpMenu.prototype.__rf66VitaHelp) return true;
			var _hmOpen = UIHelpMenu.prototype.open;
			UIHelpMenu.prototype.open = function () {
				if (!window.__rf3DisableVitaHelp && !this.__rf66Styled) rf66StyleHelp(this);
				return _hmOpen.apply(this, arguments);
			};
			UIHelpMenu.prototype.__rf66VitaHelp = true;
			return true;
		}
		// M67: UIRecordMenu (成就) restyled: 8/3-scaled class tabs (BigSlot 24 -> 48 device px,
		// integer), selected class name, outlined stats panel (key/value grid, translated
		// "Fastest win Time"), recent games as cards (numeric date, win = gold), MainMenuBigButton 关闭.
		function rf67StyleRecords(m) {
			if (!m.group || !m.closeButton || !m.classButtons || !m.text) return;
			var S = 4 / 3, T = 8 / 3;
			var btnKey = rf3EnsureBevelButtonTex('MainMenuBigButton', 176, 36);
			var bdK = rf63SolidTex('RF62TipBorder', 'rgb(186,188,206)');
			var flK = rf63SolidTex('RF62TipFill', 'rgb(22,21,44)');
			var cbK = rf63SolidTex('RF67CardBorder', 'rgb(82,84,116)');
			var cgK = rf63SolidTex('RF67CardGold', 'rgb(214,180,92)');
			var cfK = rf63SolidTex('RF67CardFill', 'rgb(30,29,58)');
			if (!btnKey || !bdK || !flK || !cbK || !cgK || !cfK) return;
			m.__rf67Styled = true;
			var FN = (typeof FONT_NAME !== 'undefined') ? FONT_NAME : 'sans';
			var st = function (px, fill) { return { font: px + 'px ' + FN, fill: fill, stroke: '#000000', strokeThickness: 3 }; };
			m.__rf67F = { w19: st(19, '#ffffff'), g19: st(19, '#b8bad0'), y19: st(19, '#f5d676'),
				w16: st(16, '#ffffff'), y16: st(16, '#f5d676') };
			var F = m.__rf67F, huge = (typeof HUGE_WHITE_FONT !== 'undefined') ? HUGE_WHITE_FONT : F.w19;
			var g = m.group, cx = HUD_START_X / 2;
			var snap = function (v) { return Math.round(v / 0.75) * 0.75; };
			var spr = function (key, x, y, w, h) {
				var s = gs.createSprite(x, y, key, g); s.loadTexture(key, 0); s.scale.setTo(w / 4, h / 4); return s;
			};
			var txt = function (x, y, s, style, ax) {
				var t = gs.createText(x, y, s, style, g); t.anchor.setTo(ax || 0, 0); return t;
			};
			m.text.visible = false;
			if (m.titleText) {
				m.titleText.setStyle(huge); m.titleText.anchor.setTo(0.5, 0);
				m.titleText.x = cx; m.titleText.y = 8;
			}
			var names = ['All'].concat(CLASS_LIST.concat(['Challenge']));
			var pitch = 72, W = names.length * pitch - 8, x0 = snap((HUD_START_X - W) / 2);
			for (var i = 0; i < names.length; i++) {
				var b = m.classButtons[names[i]];
				if (!b) continue;
				var ic = g.children[g.children.indexOf(b) + 1];
				b.scale.setTo(T, T); b.x = x0 + i * pitch; b.y = 46;
				if (ic && !ic.children && ic !== m.text) { ic.scale.setTo(T, T); ic.x = b.x + 2 * T; ic.y = b.y + 2 * T; }
			}
			m.__rf67Class = txt(cx, 118, '', huge, 0.5);
			var PY = 156, PH = 78;
			spr(bdK, x0 - 2, PY - 2, W + 4, PH + 4);
			spr(flK, x0, PY, W, PH);
			m.__rf67Cells = [];
			for (var ci = 0; ci < 6; ci++) {
				var col = ci % 3, row = (ci / 3) | 0;
				var kx = x0 + 18 + col * (W / 3), ky = PY + 12 + row * 32;
				m.__rf67Cells.push({ k: txt(kx, ky, '', F.g19), v: txt(kx, ky, '', F.w19) });
			}
			m.__rf67Head = txt(x0, 244, '最近记录', F.y19);
			m.__rf67Empty = txt(cx, 300, '暂无游戏记录', F.g19, 0.5);
			m.__rf67Cards = [];
			for (var ri = 0; ri < 7; ri++) {
				var y = 272 + ri * 56;
				var c = {
					bd: spr(cbK, x0, y, W, 50), gd: spr(cgK, x0, y, W, 50), fl: spr(cfK, x0 + 2, y + 2, W - 4, 46),
					date: txt(x0 + 12, y + 4, '', F.g19), time: txt(x0 + W - 12, y + 4, '', F.g19, 1),
					desc: txt(x0 + 12, y + 26, '', F.w19)
				};
				m.__rf67Cards.push(c);
			}
			var cb = m.closeButton;
			cb.button.loadTexture(btnKey, 0); cb.button.scale.setTo(S, S);
			cb.button.anchor.setTo(0.5, 0.5); cb.button.setFrames(1, 0, 0, 0);
			cb.text.setStyle(huge); cb.text.x = 0; cb.text.y = 2; cb.text.anchor.setTo(0.5, 0.5);
			cb.group.x = cx; cb.group.y = SCREEN_HEIGHT - 30;
			g.bringToTop(cb.group);
			m.__rf67Geom = { x0: x0, W: W, panelY: PY, cardsY: 272, closeY: cb.group.y };
			if (typeof game !== 'undefined' && game && game.input && game.input.invalidateIndex)
				game.input.invalidateIndex();
		}
		function rf67Fill(m) {
			if (!m.__rf67Styled) return;
			var F = m.__rf67F, c = m.selectedClass, W = m.__rf67Geom.W;
			var tr = function (cn) {
				try { var s = translator.getText(gs.capitalSplit(cn)); return s || cn; } catch (e) { return cn; }
			};
			var wins = 0, deaths = 0, fast = null, streak = 0, streakCls = '', label = '';
			try {
				if (c === 'All') {
					label = '全部职业';
					wins = gs.totalWins(); deaths = gs.totalDeaths();
					var o = gs.fastestWinTime();
					if (o) fast = gs.timeToString(o.time) + ' - ' + tr(o.className);
					streak = gs.highestWinStreak();
					if (streak > 1) { var sc = gs.highestWinStreakClass(); streakCls = sc ? tr(sc) : ''; }
				} else if (c === 'Challenge') {
					label = '每日挑战';
					wins = gs.numChallengeWins(); deaths = gs.numChallengeDeaths();
					streak = gs.bestChallengeWinStreak();
				} else {
					label = tr(c);
					wins = gs.numWinsWithClass(c); deaths = gs.numDeathsWithClass(c);
					if (gs.achievements && gs.achievements[c] > 0) fast = gs.timeToString(gs.achievements[c]);
					streak = gs.bestWinStreakWithClass(c);
				}
			} catch (e) { __rf3.log('rf67 stats ' + e); }
			m.__rf67Class.setText(label);
			var tot = wins + deaths;
			var cells = [['通关次数', '' + wins], ['死亡次数', '' + deaths],
				['通关比例', tot > 0 ? gs.toPercentStr(wins / tot) : '-'],
				['最快通关', fast || '-'], ['最佳连胜', streak > 1 ? streak + (streakCls ? ' - ' + streakCls : '') : '-']];
			for (var i = 0; i < m.__rf67Cells.length; i++) {
				var cell = m.__rf67Cells[i], d = cells[i];
				cell.k.visible = cell.v.visible = !!d;
				if (!d) continue;
				cell.k.setText(d[0] + ':');
				cell.v.setText(d[1]);
				cell.v.x = cell.k.x + (cell.k._fw || 80) + 8;
			}
			var recs = [];
			try {
				if (c === 'All') recs = gs.gameRecords.slice(-7);
				else if (c === 'Challenge') recs = gs.gameRecords.filter(function (r) { return r.isChallenge; }).slice(-7);
				else recs = gs.gameRecords.filter(function (r) { return r.playerClass === c; }).slice(-7);
			} catch (e) { recs = []; }
			recs = recs.slice().reverse();
			m.__rf67Empty.visible = recs.length === 0;
			var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
			for (var ri = 0; ri < m.__rf67Cards.length; ri++) {
				var card = m.__rf67Cards[ri], r = recs[ri];
				var on = !!r;
				card.bd.visible = card.fl.visible = card.date.visible = card.time.visible = card.desc.visible = on;
				card.gd.visible = on && !!r.isWin;
				if (!on) continue;
				card.bd.visible = !r.isWin;
				var dt = new Date(r.date), ds = isNaN(dt.getTime()) ? '' :
					dt.getFullYear() + '-' + p2(dt.getMonth() + 1) + '-' + p2(dt.getDate());
				if (r.isChallenge) ds += (ds ? '   ' : '') + '每日挑战';
				var s = '';
				try { s = String(r.toString()); } catch (e) { s = ''; }
				var nl = s.indexOf(':\n'), body = nl >= 0 ? s.slice(nl + 2) : s;
				var k = body.lastIndexOf(' 耗时: ');
				var tm = k >= 0 ? '耗时 ' + body.slice(k + 5).trim() : '';
				var desc = (k >= 0 ? body.slice(0, k) : body).replace(/\n/g, ' ').trim();
				card.date.setText(ds);
				card.time.setText(tm);
				card.desc.setStyle(r.isWin ? F.y19 : F.w19);
				card.desc.setText(desc);
				if ((card.desc._fw || 0) > W - 24) { card.desc.setStyle(r.isWin ? F.y16 : F.w16); card.desc.setText(desc); }
			}
		}
		function rf67InstallRecordMenu() {
			if (typeof UIRecordMenu === 'undefined' || !UIRecordMenu || !UIRecordMenu.prototype ||
			    !UIRecordMenu.prototype.open || !UIRecordMenu.prototype.refresh) return false;
			if (UIRecordMenu.prototype.__rf67BigRecords) return true;
			var _rmOpen = UIRecordMenu.prototype.open, _rmRefresh = UIRecordMenu.prototype.refresh;
			UIRecordMenu.prototype.refresh = function () {
				var r = _rmRefresh.apply(this, arguments);
				if (this.__rf67Styled) { try { rf67Fill(this); } catch (e) { __rf3.log('rf67 fill ' + e); } }
				return r;
			};
			UIRecordMenu.prototype.open = function () {
				if (!window.__rf3DisableBigRecords && !this.__rf67Styled) {
					try { rf67StyleRecords(this); } catch (e) { __rf3.log('rf67 style ' + e); }
				}
				return _rmOpen.apply(this, arguments);
			};
			UIRecordMenu.prototype.__rf67BigRecords = true;
			return true;
		}
		// M74: pixel-width HUD descriptions; keep the original live description endpoint.
		// Bounds include BOTH metadata and rounded device-raster extents, without handles.
		function rf74InstallHudWrap() {
			if (window.__rf3DisableHudWrap74 || typeof __rf3.text_bounds !== 'function') return true;
			if (typeof HUD === 'undefined' || !HUD.prototype || !HUD.prototype.refreshChatLog) return false;
			if (HUD.prototype.refreshChatLog.__rf74PixelWrap) return true;
			var original = HUD.prototype.refreshChatLog;
			function translated74(s) {
				return typeof translator !== 'undefined' && translator && typeof translator.translate === 'function'
					? String(translator.translate(s)) : s;
			}
			function tuple74(a, b) {
				if (!a || a.length !== b.length) return false;
				for (var i=0;i<a.length;i++) if (a[i] !== b[i]) return false;
				return true;
			}
			function offset74(o) {
				var x=0,y=0,n=0;
				while(o && n++<32) { x+=Number(o.x)||0; y+=Number(o.y)||0; o=o.parent; }
				return {x:x,y:y};
			}
			function scale74(o, k) { var s=o.scale && Math.abs(Number(o.scale[k])); return s>0 && isFinite(s)?s:1; }
			function refresh74() {
				if (window.__rf3DisableHudWrap74 || typeof __rf3.text_bounds !== 'function') {
					if (this.__rf74Base) this.chatLogText.y=this.__rf74Base.y;
					this.__rf74Key=null;
					return original.apply(this, arguments);
				}
				// M95 (P2): While Auto-Explore is active and raw pointer coordinates stay stationary
				// (whether in world space, parked on the E button, or untouched 65535,65535 on gamepad),
				// skip tooltip hit-testing & text-wrap churn unless obstacle buttons (e.g. stairs) flip.
				var ptr95 = (typeof game !== 'undefined' && game && game.input) ? game.input.activePointer : null;
				if (!window.__rf3DisableM95Opt && !window.__rf3DisableAutoExploreSmooth &&
				    typeof gs !== 'undefined' && gs && gs.state === 'GAME_STATE' &&
				    gs.pc && gs.pc.isExploring && ptr95 &&
				    !ptr95.isDown && !ptr95.justDown && !ptr95.justUp &&
				    this.__rf95ExpPtrValid && ptr95.x === this.__rf95ExpPtrX && ptr95.y === this.__rf95ExpPtrY) {
					var pk95 = this.__rf74Key;
					if (pk95 && pk95.length === 59 && this.__rf74Layout &&
					    pk95[2] === this.chatLogTitle && pk95[3] === this.chatLogText) {
						var obsMatch95 = true, ci95;
						for (ci95 = 0; ci95 < 5; ci95++) {
							var cc95 = ci95 === 0 ? this.menuButton : ci95 === 1 ? this.characterMenuButton :
								ci95 === 2 ? this.exploreButton : ci95 === 3 ? this.downStairsButton : this.upStairsButton;
							var co95 = !!(cc95 && cc95.visible && cc95.exists !== false);
							var bi95 = 29 + ci95 * 6;
							if (pk95[bi95] !== cc95 || pk95[bi95 + 1] !== co95 || pk95[bi95 + 2] !== (cc95 && cc95.x) ||
							    pk95[bi95 + 3] !== (cc95 && cc95.y) || pk95[bi95 + 4] !== (cc95 && cc95.width) || pk95[bi95 + 5] !== (cc95 && cc95.height)) {
								obsMatch95 = false;
								break;
							}
						}
						if (obsMatch95) return;
					}
				}
				if (ptr95 && !ptr95.isDown && !ptr95.justDown && !ptr95.justUp) {
					this.__rf95ExpPtrX = ptr95.x;
					this.__rf95ExpPtrY = ptr95.y;
					this.__rf95ExpPtrValid = true;
				} else {
					this.__rf95ExpPtrValid = false;
				}
				// Exactly one call per refresh, even if cached layout can be reused.
				var raw=this.getDescUnderPointer(),source=raw==null?'':String(raw);
				var resolved;
				if(source==='') {
					resolved=translated74('');
				} else {
					var norm=source.indexOf('\r')>=0?source.replace(/\r\n?/g,'\n'):source;
					resolved=translated74(norm);
					if(resolved.indexOf('\n')>=0) {
						resolved=resolved.split('\n').map(translated74).join('\n');
					} else {
						resolved=translated74(resolved);
					}
				}
				var t=this.chatLogTitle,b=this.chatLogText;
				var gx=0,gy=0,go=this.group,gn=0;
				while(go && gn++<32){gx+=Number(go.x)||0;gy+=Number(go.y)||0;go=go.parent;}
				if (!this.__rf74Base || this.__rf74Base.text!==b) this.__rf74Base={text:b,y:b.y};
				else if (this.__rf74Layout && b.y!==this.__rf74Layout.bodyY) this.__rf74Base.y=b.y;
				var baseY=this.__rf74Base.y,edge=SCREEN_WIDTH-8;
				var tsx=scale74(t,'x'),tsy=scale74(t,'y'),bsx=scale74(b,'x'),bsy=scale74(b,'y');
				var vs=typeof __rf3.view_scale==='function'?__rf3.view_scale():0.75;
				var tsf=t.style&&t.style.font,bsf=b.style&&b.style.font;
				var tst=t.style&&t.style.strokeThickness,bst=b.style&&b.style.strokeThickness;
				var c0=this.menuButton,c1=this.characterMenuButton,c2=this.exploreButton,
					c3=this.downStairsButton,c4=this.upStairsButton;
				/* M88: Zero-allocation scalar cache check BEFORE building key[] / obstacles[]. */
				var pk=this.__rf74Key;
				if(pk && pk.length===59 &&
				   pk[0]===source && pk[1]===resolved && pk[2]===t && pk[3]===b &&
				   pk[4]===t.x && pk[5]===t.y && pk[6]===b.x && pk[7]===baseY &&
				   pk[8]===gx && pk[9]===gy && pk[10]===edge &&
				   pk[11]===tsx && pk[12]===tsy && pk[13]===bsx && pk[14]===bsy &&
				   pk[15]===t._px && pk[16]===t._stroke && pk[17]===t._lineSpacing &&
				   pk[18]===b._px && pk[19]===b._stroke && pk[20]===b._lineSpacing &&
				   pk[21]===t.style && pk[22]===b.style && pk[23]===tsf && pk[24]===bsf &&
				   pk[25]===tst && pk[26]===bst && pk[27]===__rf3.text_bounds && pk[28]===vs) {
					var match=true, ci0;
					for(ci0=0;ci0<5;ci0++) {
						var cc=ci0===0?c0:ci0===1?c1:ci0===2?c2:ci0===3?c3:c4;
						var co=!!(cc && cc.visible && cc.exists!==false);
						var bi0=29+ci0*6;
						if(pk[bi0]!==cc || pk[bi0+1]!==co || pk[bi0+2]!==(cc&&cc.x) ||
						   pk[bi0+3]!==(cc&&cc.y) || pk[bi0+4]!==(cc&&cc.width) || pk[bi0+5]!==(cc&&cc.height)) {
							match=false; break;
						}
					}
					if(match) {
						t.setText(this.__rf74Layout.title); b.setText(this.__rf74Layout.body);
						b.y=this.__rf74Layout.bodyY;
						return;
					}
				}
				var g={x:gx,y:gy};
				var key=[source,resolved,t,b,t.x,t.y,b.x,baseY,gx,gy,edge,tsx,tsy,bsx,bsy,
					t._px,t._stroke,t._lineSpacing,b._px,b._stroke,b._lineSpacing,t.style,b.style,
					tsf,bsf,tst,bst,__rf3.text_bounds,vs];
				var obstacles=[],controls=[c0,c1,c2,c3,c4];
				for(var ci=0;ci<5;ci++) {
					var c=controls[ci],on=!!(c && c.visible && c.exists!==false);
					key.push(c,on,c&&c.x,c&&c.y,c&&c.width,c&&c.height);
					if(on) obstacles.push({x:gx+c.x,y:gy+c.y,w:c.width,h:c.height});
				}
				// Per-layout only; no unbounded source/prefix cache survives a content change.
				var metrics=Object.create(null),metricCalls=0;
				function measure(o,s) {
					var mk=JSON.stringify([o._px,o._stroke,o._lineSpacing,s]);
					if(metrics[mk]) return metrics[mk];
					var m=__rf3.text_bounds(s,o._px,o._stroke,o._lineSpacing);
					if(!m || !(m[0]>=0) || !(m[1]>=0) || !isFinite(m[0]+m[1])) throw new Error('M74 invalid font bounds');
					metricCalls++; return metrics[mk]=[m[0],m[1]];
				}
				function rightAt(y,h) {
					var r=edge;
					for(var j=0;j<obstacles.length;j++) {
						var o=obstacles[j]; if(y<o.y+o.h && y+h>o.y) r=Math.min(r,o.x-8);
					}
					return r;
				}
				function pitch(o,h) { var p=h+(Number(o._lineSpacing)||0); return p>0?p:1; }
				var th=measure(t,'M')[1],bh=measure(b,'M')[1];
				var titleLines=[],bodyLines=[],titleRights=[],bodyRights=[],lineWidths=[],bodyLineWidths=[];
				function wrapParagraph(s,o,lines,rights,widths,startY,sx,sy,h) {
					var chars=Array.from(s),at=0;
					if(chars.length===0) {
						lines.push('');rights.push(rightAt(startY+(lines.length-1)*pitch(o,h)*sy,h*sy));widths.push(0);return;
					}
					while(at<chars.length) {
						var y=startY+lines.length*pitch(o,h)*sy,r=rightAt(y,h*sy);
						var available=Math.max(1,(r-(g.x+o.x))/sx),lo=1,hi=chars.length-at,fit=0;
						while(lo<=hi) {
							var mid=(lo+hi)>>1,w=measure(o,chars.slice(at,at+mid).join(''))[0];
							if(w<=available+0.00001){fit=mid;lo=mid+1;}else hi=mid-1;
						}
						// A single glyph cannot be split; this also guarantees progress at pathological widths.
						var end=Math.max(1,fit);
						if(at+end<chars.length) {
							var space=0;
							for(var j=1;j<end;j++) if(/[ \t]/.test(chars[at+j])) space=j+1;
							if(space) end=space;
							else if(/[A-Za-z0-9_%./+\-]/.test(chars[at+end-1]) && /[A-Za-z0-9_%./+\-]/.test(chars[at+end])) {
								var word=end; while(word>0 && /[A-Za-z0-9_%./+\-]/.test(chars[at+word-1])) word--;
								if(word>0) end=word;
							}
							while(end>1 && (/^[，。！？；：、）》】〕」』〉”’%,.!?:;]$/.test(chars[at+end]) || /^[（(\[《【〔「『〈“‘]$/.test(chars[at+end-1]))) end--;
						}
						var line=chars.slice(at,at+end).join('');
						lines.push(line);rights.push(r);widths.push(measure(o,line)[0]);at+=end;
					}
				}
				var paragraphs=resolved.split('\n');
				wrapParagraph(paragraphs[0],t,titleLines,titleRights,lineWidths,g.y+t.y,tsx,tsy,th);
				var title=titleLines.join('\n'),titleHeight=measure(t,title)[1];
				var bodyY=Math.max(baseY,t.y+titleHeight*tsy+2);
				for(var pi=1;pi<paragraphs.length;pi++) wrapParagraph(paragraphs[pi],b,bodyLines,bodyRights,bodyLineWidths,g.y+bodyY,bsx,bsy,bh);
				var body=bodyLines.join('\n');
				var layout={source:source,translated:resolved,titleLines:titleLines,bodyLines:bodyLines,title:title,body:body,
					titleRight:edge,bodyRight:edge,titleRights:titleRights,bodyRights:bodyRights,
					titleWidth:Math.max(1,(edge-g.x-t.x)/tsx),bodyWidth:Math.max(1,(edge-g.x-b.x)/bsx),
					titleHeight:titleHeight,bodyY:bodyY,lineWidths:lineWidths,bodyLineWidths:bodyLineWidths,metricCalls:metricCalls};
				this.__rf74Layout=layout;this.__rf74Key=key;
				t.setText(title);b.setText(body);b.y=bodyY;
			}
			refresh74.__rf74PixelWrap=true;
			HUD.prototype.refreshChatLog=refresh74;
			HUD.prototype.__rf74PixelWrap=true;
			return true;
		}
		P.__installHudWrap74=rf74InstallHudWrap;
		if(!rf74InstallHudWrap()){var _rf74Timer=setInterval(function(){if(rf74InstallHudWrap())clearInterval(_rf74Timer);},0);}
		// M73: Existing up/down stairs buttons share E's square size and its left gutter.
		// Keep original buttons/actions and the original refresh-owned visibility values.
		function rf73SyncStairsButtons(hud) {
			var data = hud.__rf73Stairs;
			if (!data) return;
			for (var i = 0; i < data.buttons.length; i++) {
				var b = data.buttons[i], visible = !!b.visible && b.exists !== false;
				// Original HUD stores object/null here; input rejects only literal false.
				// Preserve rendered truthiness while preventing invisible null-valued hits.
				b.visible = !!b.visible;
				if (data.visible[i] !== visible) {
					data.visible[i] = visible;
					hud.__rf56DescCache = null;
				}
				data.labels[i].visible = !!b.visible;
				data.labels[i].exists = b.exists !== false;
			}
		}
		function rf73StyleStairsButtons(hud) {
			if (hud.__rf73Styled) return true;
			if (window.__rf3DisableStairs73 || !hud.group || !hud.exploreButton ||
				!hud.downStairsButton || !hud.upStairsButton || !game.cache._sheets.UISlot) return false;
			// The accepted M70 initializer is idempotent; use E's actual resulting geometry.
			rf70StyleHudShortcuts(hud);
			var e = hud.exploreButton, w = e.width, h = e.height;
			if (!(w > 0 && h > 0)) return false;
			var gap = hud.__rf70Shortcuts ? hud.__rf70Shortcuts.gap : SCALE_FACTOR;
			var x = e.x - w - gap, y = e.y;
			var buttons = [hud.downStairsButton, hud.upStairsButton], names = ['>', '<'], labels = [];
			for (var i = 0; i < buttons.length; i++) {
				var b = buttons[i];
				b.loadTexture('UISlot', ITEM_SLOT_FRAME);
				b.scale.setTo(w / b._fw, h / b._fh); b.anchor.setTo(0, 0);
				b.x = x; b.y = y;
				b.setFrames(ITEM_SLOT_FRAME + 1, ITEM_SLOT_FRAME, ITEM_SLOT_FRAME + 1, ITEM_SLOT_FRAME);
				b.hitArea = new Rectangle(0, 0, b._fw, b._fh);
				var label = gs.createText(x + w / 2, y + h / 2 + 2, names[i], HUGE_WHITE_FONT, hud.group);
				label.anchor.setTo(0.5, 0.5); label.inputEnabled = false;
				labels.push(label);
			}
			hud.__rf73Stairs = { buttons: buttons, labels: labels, x: x, y: y,
				width: w, height: h, gap: gap, visible: [null, null] };
			hud.__rf73Styled = true;
			rf73SyncStairsButtons(hud);
			if (game.input.invalidateIndex) game.input.invalidateIndex();
			return true;
		}
		function rf73InstallStairsButtons() {
			if (typeof HUD === 'undefined' || !HUD.prototype || !HUD.prototype.refresh || !HUD.prototype.open) return false;
			if (HUD.prototype.__rf73StairsButtons) return true;
			var refresh73 = HUD.prototype.refresh, open73 = HUD.prototype.open;
			HUD.prototype.refresh = function () {
				rf73StyleStairsButtons(this);
				var result = refresh73.apply(this, arguments);
				rf73SyncStairsButtons(this); return result;
			};
			HUD.prototype.open = function () {
				rf73StyleStairsButtons(this);
				var result = open73.apply(this, arguments);
				rf73SyncStairsButtons(this); return result;
			};
			// Upstream checks downStairsButton twice, leaving the up tooltip unreachable.
			// Fill only that missing result; retain every existing description and priority.
			var desc73 = HUD.prototype.getButtonDescUnderPointer;
			if (desc73) HUD.prototype.getButtonDescUnderPointer = function () {
				var result = desc73.apply(this, arguments);
				if (!window.__rf3DisableStairs73 && this.__rf73Styled && result === null &&
					this.upStairsButton.input.checkPointerOver(game.input.activePointer))
					return '上楼梯\n快捷键: <\n发现楼梯后也可以按 < 自动走到楼梯处并上楼';
				return result;
			};
			HUD.prototype.__rf73StairsButtons = true; return true;
		}
		if (!rf73InstallStairsButtons()) {
			var _rf73Timer = setInterval(function () { if (rf73InstallStairsButtons()) clearInterval(_rf73Timer); }, 0);
		}
		// M72: Wishing-well / acquirement-scroll popup. Reuse every original button and
		// action; only the fixed UI presentation changes. Category IDs / drop tables do not.
		function rf72RefreshAcquirementText(m) {
			var well = !!gs.usingFountain, mode = well ? 'well' : 'scroll';
			if (m.__rf72TextMode === mode) return;
			m.titleText.setText(well ? '许愿池' : '召唤物品');
			m.descText.setText('选择一种类型，随机召唤对应物品。\n' +
				(well ? '关闭不会消耗许愿池。' : '关闭不会消耗卷轴。'));
			m.__rf72TextMode = mode;
		}
		function rf72StyleAcquirementMenu(m) {
			if (m.__rf72Styled) return true;
			if (!m.group || !m.titleText || !m.descText || !m.closeButton ||
				!m.buttons || m.buttons.length !== 12) return false;
			var all = m.buttons.concat([m.closeButton]);
			for (var i = 0; i < all.length; i++) {
				if (!all[i] || !all[i].group || !all[i].button || !all[i].text) return false;
			}
			var panelKey = window.__rf3EnsureDialogPanelTex ? window.__rf3EnsureDialogPanelTex() : null;
			var btnKey = rf3EnsureBevelButtonTex('MainMenuBigButton', 176, 36);
			if (!panelKey || !btnKey) return false;
			var S = 4 / 3, snap = function (v) { return Math.round(v / S) * S; };
			var cx = HUD_START_X / 2, cy = SCREEN_HEIGHT / 2;
			var panelW = 460 * S, panelH = 440 * S, capH = 16 * S, midDev = 408;
			var px = snap(cx - panelW / 2), py = snap(cy - panelH / 2);
			var oldBackground = m.group.children && m.group.children[0];
			if (oldBackground && !oldBackground.children) oldBackground.visible = false;
			var ys = [py, py + capH, py + capH + midDev * S], panels = [];
			for (var k = 2; k >= 0; k--) {
				var piece = gs.createSprite(px, ys[k], panelKey, m.group);
				piece.loadTexture(panelKey, k);
				piece.scale.setTo(S, k === 1 ? midDev / 16 * S : S);
				m.group.sendToBack(piece); panels[k] = piece;
			}
			m.titleText.setStyle(HUGE_WHITE_FONT);
			m.titleText.anchor.setTo(0.5, 0);
			m.titleText.x = snap(cx); m.titleText.y = py + 22 * S;
			m.descText.setStyle({ font: '19px ' + FONT_NAME, fill: '#ffffff',
				stroke: '#000000', strokeThickness: 3 });
			m.descText.lineSpacing = -4;
			m.descText.anchor.setTo(0.5, 0);
			m.descText.x = snap(cx); m.descText.y = py + 58 * S;
			var labels = ['近战武器', '法杖', '投掷武器', '护甲', '盾', '戒指',
				'护符', '魔杖', '药剂', '卷轴', '食物', '技能书'];
			function styleButton(b, label, x, y) {
				b.button.loadTexture(btnKey, 0);
				b.button.scale.setTo(S, S); b.button.anchor.setTo(0.5, 0.5);
				b.button.setFrames(1, 0, 0, 0);
				b.text.setStyle(HUGE_WHITE_FONT); b.text.setText(label);
				b.text.x = 0; b.text.y = 2; b.text.anchor.setTo(0.5, 0.5);
				b.group.x = snap(x); b.group.y = snap(y);
			}
			for (var j = 0; j < m.buttons.length; j++) {
				styleButton(m.buttons[j], labels[j], cx + (j % 2 ? 94 : -94) * S,
					py + (132 + Math.floor(j / 2) * 44) * S);
			}
			styleButton(m.closeButton, '关闭', cx, py + 408 * S);
			m.__rf72Geom = { x: px, y: py, width: panelW, height: panelH,
				columns: 2, rows: 6, buttonWidth: 176 * S, buttonHeight: 36 * S,
				rowPitch: 44 * S, columnPitch: 188 * S };
			m.__rf72Panels = panels;
			m.__rf72Styled = true;
			rf72RefreshAcquirementText(m);
			if (game.input && game.input.invalidateIndex) game.input.invalidateIndex();
			return true;
		}
		function rf72InstallAcquirementMenu() {
			if (typeof UIAcquirementMenu === 'undefined' || !UIAcquirementMenu.prototype ||
				!UIAcquirementMenu.prototype.open) return false;
			if (UIAcquirementMenu.prototype.__rf72Acquirement) return true;
			var open72 = UIAcquirementMenu.prototype.open;
			UIAcquirementMenu.prototype.open = function () {
				if (!window.__rf3DisableAcquirement72 && rf72StyleAcquirementMenu(this))
					rf72RefreshAcquirementText(this);
				return open72.apply(this, arguments);
			};
			UIAcquirementMenu.prototype.__rf72Acquirement = true;
			return true;
		}
		if (!rf72InstallAcquirementMenu()) {
			var _rf72Timer = setInterval(function () { if (rf72InstallAcquirementMenu()) clearInterval(_rf72Timer); }, 0);
		}
		// M68: UICharacterMenu (角色菜单) restyled in the M60-M67 pixel-art panel language:
		// - Four 1-device-px silver-bordered dark indigo panels inside the 950x720 menu canvas
		//   (left: 角色属性; top-right: 天赋 + 关闭; bottom-middle: 技能; bottom-right: 装备/背包/丢弃).
		// - All beveled buttons are authored at exact 1:1 device pixels (drawn at scale 4/3)
		//   with crisp 19px stroked text (size[6], 14 device px) so nothing clips or collides.
		// - Stat panel uses 1 multiline gold-header overlay + 5 subtle divider lines + 1 hover
		//   highlight bar (only +5 new Text objects total, staying well within TEXT_TEX_MAX=48),
		//   suppresses throwaway intermediate setText calls during update()->refreshStats() so
		//   steady frames incur zero text-texture rebuilds, translates Fire/Cold/Storm/Toxic,
		//   and dynamically tightens pitch when >30 stat rows appear.
		// - Separates equipmentSlots and inventorySlots cleanly (fixing the upstream 6px overlap)
		//   with gold 装备/背包 headers and a beveled 丢弃 button; keeps cursorSprite on top.
		// - Opt-out: window.__rf3DisableBigCharMenu = true restores untouched M41 layout.
		var RF68_NOOP = function () { return this; };
		var RF68_ELEMENT_TR = {
			'Fire:': '火焰威力:', 'Cold:': '冰霜威力:',
			'Storm:': '闪电威力:', 'Toxic:': '毒素威力:'
		};
		var RF68_GROUP_HDR = {
			'属性:': '属性', '防御:': '防御', '抗性:': '抗性', '物理:': '物理', '法术:': '法术'
		};
		function rf68StyleCharacterMenu(m) {
			if (!m.group || !m.statsNameText || !m.statsText || !m.closeButton) return;
			var S = 4 / 3;
			var snap = function (v) { return Math.round(v / S) * S; };
			var bdK = rf63SolidTex('RF62TipBorder', 'rgb(186,188,206)');
			var flK = rf63SolidTex('RF62TipFill', 'rgb(22,21,44)');
			var dvK = rf63SolidTex('RF68Div', 'rgb(58,60,84)');
			var hvK = rf63SolidTex('RF68Hover', 'rgb(56,54,122)');
			var talKey = rf3EnsureBevelButtonTex('RF68TalentBtn', 192, 22);
			var sklKey = rf3EnsureBevelButtonTex('RF68SkillBtn', 216, 26);
			var drpKey = rf3EnsureBevelButtonTex('RF68DropBtn', 60, 27);
			var clsKey = rf3EnsureBevelButtonTex('RF68CloseBtn', 66, 24);
			if (!bdK || !flK || !dvK || !hvK || !talKey || !sklKey || !drpKey || !clsKey) return;
			m.__rf68Styled = true;

			var FN = (typeof FONT_NAME !== 'undefined') ? FONT_NAME : 'sans';
			var F19 = { font: '19px ' + FN, fill: '#ffffff', stroke: '#000000', strokeThickness: 3 };
			var F19lbl = { font: '19px ' + FN, fill: '#c8cadc', stroke: '#000000', strokeThickness: 3 };
			var F19g = { font: '19px ' + FN, fill: '#f5d676', stroke: '#000000', strokeThickness: 3 };
			var F19grn = { font: '19px ' + FN, fill: '#4cff5c', stroke: '#000000', strokeThickness: 3 };
			var F24 = (typeof HUGE_WHITE_FONT !== 'undefined') ? HUGE_WHITE_FONT : F19;
			var F24g = { font: '24px ' + FN, fill: '#f5d676', stroke: '#000000', strokeThickness: 4 };
			m.__rf68F = { w19: F19, lbl19: F19lbl, g19: F19g, grn19: F19grn, w24: F24, g24: F24g };

			var g = m.group;
			var bgSprite = (g.children && g.children[0] && !g.children[0].children) ? g.children[0] : null;
			var borders = [], fills = [];
			var makeBox = function (x, y, w, h) {
				x = snap(x); y = snap(y); w = snap(w); h = snap(h);
				var b = gs.createSprite(x, y, bdK, g);
				b.loadTexture(bdK, 0); b.scale.setTo(w / 4, h / 4);
				var f = gs.createSprite(x + S, y + S, flK, g);
				f.loadTexture(flK, 0); f.scale.setTo((w - 2 * S) / 4, (h - 2 * S) / 4);
				borders.push(b); fills.push(f);
			};

			// Four structured panels inside the 950x720 menu canvas (margins = 12 game px):
			// 1. Stat panel:       x=12..272    (w=260),    y=12..708  (h=696)
			// 2. Talent panel:     x=284..937.3 (w=653.33), y=12..408  (h=396)
			// 3. Skill panel:      x=284..604   (w=320),    y=418..708 (h=290)
			// 4. Equip/Inv panel:  x=616..937.3 (w=321.33), y=418..708 (h=290)
			makeBox(12, 12, 260, 696);
			makeBox(284, 12, 653.3333, 396);
			makeBox(284, 418, 320, 290);
			makeBox(616, 418, 321.3333, 290);

			// Subtle vertical divider between learned and available talent columns
			var talDiv = gs.createSprite(snap(608), snap(56), dvK, g);
			talDiv.loadTexture(dvK, 0); talDiv.scale.setTo(S / 4, snap(340) / 4);
			// 5 subtle horizontal dividers for the blank separator rows in the stat list
			var divs = [];
			for (var di = 0; di < 5; di++) {
				var dv = gs.createSprite(snap(22), 0, dvK, g);
				dv.loadTexture(dvK, 0); dv.scale.setTo(snap(240) / 4, S / 4);
				dv.visible = false;
				divs.push(dv);
			}
			// Stat row hover highlight bar
			var hoverBar = gs.createSprite(snap(16), 0, hvK, g);
			hoverBar.loadTexture(hvK, 0); hoverBar.scale.setTo(snap(252) / 4, snap(22.6667) / 4);
			hoverBar.visible = false;

			// Sink panel chrome right above bgSprite ('Menu') and behind all interactive/text nodes
			g.sendToBack(hoverBar);
			g.sendToBack(talDiv);
			for (var dj = divs.length - 1; dj >= 0; dj--) g.sendToBack(divs[dj]);
			for (var fj = fills.length - 1; fj >= 0; fj--) g.sendToBack(fills[fj]);
			for (var bj = borders.length - 1; bj >= 0; bj--) g.sendToBack(borders[bj]);
			if (bgSprite) g.sendToBack(bgSprite);

			// --- A: Stat panel text & hover geometry ---
			var statX = snap(24), valX = snap(128), statY = snap(18.6667);
			var pitch0 = 17 / 0.75; // 22.6667 game px = 17 exact device px
			var ls0 = (17 - 23) / 0.75; // -8.0
			m.statsNameText.setStyle(F19lbl);
			m.statsNameText.lineSpacing = ls0;
			m.statsNameText.x = statX; m.statsNameText.y = statY;
			m.statsText.setStyle(F19);
			m.statsText.lineSpacing = ls0;
			m.statsText.x = valX; m.statsText.y = statY;
			var hdrText = gs.createText(statX, statY, '', F19g, g);
			hdrText.lineSpacing = ls0;
			m.__rf68StatHdr = hdrText;
			m.__rf68Divs = divs;
			m.__rf68HoverBar = hoverBar;
			m.__rf68Pitch = pitch0;
			m.__rf68DevPitch = 17;
			m.__rf68StatY = statY;

			// --- B: Talent panel (points + headers + two 10-row beveled columns + arrows) ---
			if (m.talentPointText) {
				m.talentPointText.setStyle(F24);
				m.talentPointText.anchor.setTo(0, 0);
				m.talentPointText.x = snap(296); m.talentPointText.y = snap(20);
			}
			// Reuse the ctor's existing '已学天赋' and '可学天赋' Text children (not saved as fields)
			for (var ci = 0; ci < g.children.length; ci++) {
				var ch = g.children[ci];
				if (!ch || ch._kind !== 1) continue;
				if (ch.text === '已学天赋') {
					ch.setStyle(F19g); ch.x = snap(296); ch.y = snap(52);
				} else if (ch.text === '可学天赋') {
					ch.setStyle(F19g); ch.x = snap(622); ch.y = snap(52);
				}
			}
			var wrapTalentStyle = function (txt) {
				var origSetStyle = txt.setStyle;
				txt.setStyle = function (st) {
					if (typeof LARGE_GREEN_FONT !== 'undefined' && st === LARGE_GREEN_FONT) st = F19grn;
					else if (typeof LARGE_WHITE_FONT !== 'undefined' && st === LARGE_WHITE_FONT) st = F19;
					return origSetStyle.call(this, st);
				};
			};
			var styleTalentCol = function (list, leftX, arrowX) {
				if (!list || !list.buttons) return;
				var bw = 192 * S; // 256 game px
				var cx = snap(leftX + bw / 2);
				var y0 = snap(78.6667);
				var pitch = 32; // 24 exact device px
				var bh = 22 * S; // 29.3333 game px
				for (var i = 0; i < list.buttons.length; i++) {
					var b = list.buttons[i];
					var cy = snap(y0 + bh / 2 + i * pitch);
					b.button.loadTexture(talKey, 0);
					b.button.scale.setTo(S, S);
					b.button.anchor.setTo(0.5, 0.5);
					b.button.setFrames(1, 0, 0, 0);
					b.button.x = cx; b.button.y = cy;
					b.text.setStyle(F19);
					b.text.anchor.setTo(0, 0.5);
					b.text.x = snap(leftX + 14); b.text.y = snap(cy - S);
					b.numText.setStyle(F19);
					b.numText.anchor.setTo(1, 0.5);
					b.numText.x = snap(leftX + bw - 12); b.numText.y = snap(cy - S);
					wrapTalentStyle(b.text);
					wrapTalentStyle(b.numText);
				}
				if (list.upArrow) {
					list.upArrow.scale.setTo(2, 2);
					list.upArrow.x = snap(arrowX); list.upArrow.y = y0;
				}
				if (list.downArrow) {
					list.downArrow.scale.setTo(2, 2);
					list.downArrow.x = snap(arrowX); list.downArrow.y = snap(y0 + (list.buttons.length - 1) * pitch + bh - 40);
				}
			};
			styleTalentCol(m.talentButtonList, 296, 556);
			styleTalentCol(m.availableTalentButtonList, 622, 882);

			// --- C: Skill panel (points + 6 beveled rows) ---
			if (m.skillPointText) {
				m.skillPointText.setStyle(F24);
				m.skillPointText.anchor.setTo(0, 0);
				m.skillPointText.x = snap(296); m.skillPointText.y = snap(424);
			}
			if (m.skillButtonList && m.skillButtonList.buttons) {
				var sbw = 216 * S; // 288 game px
				var sbh = 26 * S;  // 34.6667 game px
				var scx = snap(284 + 160); // 444, centered inside 284..604
				var sLeft = snap(scx - sbw / 2); // 300
				var sy0 = snap(460);
				var sPitch = 40; // 30 exact device px
				for (var si = 0; si < m.skillButtonList.buttons.length; si++) {
					var sb = m.skillButtonList.buttons[si];
					var scy = snap(sy0 + sbh / 2 + si * sPitch);
					sb.button.loadTexture(sklKey, 0);
					sb.button.scale.setTo(S, S);
					sb.button.anchor.setTo(0.5, 0.5);
					sb.button.setFrames(1, 0, 0, 0);
					sb.button.x = scx; sb.button.y = scy;
					sb.text.setStyle(F19);
					sb.text.anchor.setTo(0, 0.5);
					sb.text.x = snap(sLeft + 14); sb.text.y = snap(scy - S);
					sb.numText.setStyle(F19);
					sb.numText.anchor.setTo(1, 0.5);
					sb.numText.x = snap(sLeft + sbw - 14); sb.numText.y = snap(scy - S);
				}
			}

			// --- D: Equipment + Inventory slots (separated cleanly) + 装备/背包 labels + 丢弃 ---
			var moveSlotGrid = function (slotList, gx, gy, cols) {
				if (!slotList || !slotList.uiItemSlots) return;
				var slotSize = 44 + ((typeof SCALE_FACTOR !== 'undefined') ? SCALE_FACTOR : 2);
				for (var i = 0; i < slotList.uiItemSlots.length; i++) {
					var s = slotList.uiItemSlots[i];
					var nx = gx + (i % cols) * slotSize;
					var ny = gy + ((i / cols) | 0) * slotSize;
					s.x = nx; s.y = ny;
					s.slotSprite.x = nx; s.slotSprite.y = ny;
					s.itemSprite.x = nx + 2; s.itemSprite.y = ny + 2;
					s.amountText.x = nx + 42; s.amountText.y = ny + 48;
				}
			};
			var eqX = snap(640), eqY = snap(446);
			var invX = snap(640), invY = snap(564);
			moveSlotGrid(m.equipmentSlots, eqX, eqY, 4);
			moveSlotGrid(m.inventorySlots, invX, invY, (typeof INVENTORY_WIDTH !== 'undefined') ? INVENTORY_WIDTH : 6);
			gs.createText(eqX, snap(422), '装备', F19g, g);
			gs.createText(invX, snap(540), '背包', F19g, g);

			if (m.dropButton) {
				var dw = 60 * S, dh = 27 * S; // 80 x 36 game px
				m.dropButton.loadTexture(drpKey, 0);
				m.dropButton.scale.setTo(S, S);
				m.dropButton.anchor.setTo(0, 0);
				m.dropButton.setFrames(1, 0, 0, 0);
				m.dropButton.x = snap(834);
				m.dropButton.y = snap(eqY + 45 - dh / 2); // vertically centered beside 2-row equip grid
				var dt = gs.createText(m.dropButton.x + dw / 2, snap(m.dropButton.y + dh / 2 - S), '丢弃', F19, g);
				dt.anchor.setTo(0.5, 0.5);
				m.__rf68DropText = dt;
			}

			// --- E: Beveled 关闭 button docked neatly inside top-right of Talent Panel ---
			var cw = 66 * S, chH = 24 * S; // 88 x 32 game px
			m.closeButton.loadTexture(clsKey, 0);
			m.closeButton.scale.setTo(S, S);
			m.closeButton.anchor.setTo(0, 0);
			m.closeButton.setFrames(1, 0, 0, 0);
			m.closeButton.x = snap(838);
			m.closeButton.y = snap(18);
			var ct = gs.createText(m.closeButton.x + cw / 2, snap(m.closeButton.y + chH / 2 - S), '关闭', F19, g);
			ct.anchor.setTo(0.5, 0.5);
			m.__rf68CloseText = ct;

			// Keep dragged item/ability cursor icon on top of all panels and labels
			if (m.cursorSprite) g.bringToTop(m.cursorSprite);

			m.__rf68Geom = {
				stat: { x: 12, y: 12, w: 260, h: 696, textX: statX, valX: valX, textY: statY },
				talent: { x: 284, y: 12, w: snap(653.3333), h: 396 },
				skill: { x: 284, y: 418, w: 320, h: 290 },
				inv: { x: 616, y: 418, w: snap(321.3333), h: 290, eqX: eqX, eqY: eqY, invX: invX, invY: invY },
				close: { x: m.closeButton.x, y: m.closeButton.y, w: cw, h: chH }
			};
			if (typeof game !== 'undefined' && game && game.input && game.input.invalidateIndex)
				game.input.invalidateIndex();
		}
		function rf68AfterRefreshStats(m) {
			if (!m.__rf68Styled || !m.statList) return;
			var S = 4 / 3, snap = function (v) { return Math.round(v / S) * S; };
			var list = m.statList, n = list.length;
			var devPitch = n <= 30 ? 17 : (n <= 32 ? 16 : 15);
			var pitch = devPitch / 0.75;
			if (devPitch !== m.__rf68DevPitch) {
				var ls = (devPitch - 23) / 0.75;
				m.__rf68DevPitch = devPitch;
				m.__rf68Pitch = pitch;
				m.statsNameText.lineSpacing = ls;
				m.statsText.lineSpacing = ls;
				if (m.__rf68StatHdr) m.__rf68StatHdr.lineSpacing = ls;
				if (m.__rf68HoverBar) m.__rf68HoverBar.scale.setTo(snap(252) / 4, snap(pitch) / 4);
			}
			var hoverIdx = m.isPointerOverStats() ? m.getStatLineUnderPointer() : -1;
			var names = new Array(n), hdrs = new Array(n), vals = new Array(n);
			var divIdx = 0, divs = m.__rf68Divs || [];
			var showHover = false;
			for (var i = 0; i < n; i++) {
				var row = list[i];
				var nm = String(row.name === undefined || row.name === null ? '' : row.name);
				var vl = String(row.val === undefined || row.val === null ? '' : row.val);
				var hovered = (i === hoverIdx);
				var rawNm = hovered && nm.charAt(0) === '[' ? nm.slice(1) : nm;
				var rawVl = hovered && vl.charAt(vl.length - 1) === ']' ? vl.slice(0, -1) : vl;
				if (rawNm === '' && rawVl === '') {
					names[i] = ''; hdrs[i] = ''; vals[i] = '';
					if (divIdx < divs.length) {
						divs[divIdx].y = snap(m.__rf68StatY + i * pitch + pitch * 0.58);
						divs[divIdx].visible = true;
						divIdx++;
					}
				} else if (RF68_GROUP_HDR[rawNm] && rawVl === '') {
					names[i] = ''; hdrs[i] = RF68_GROUP_HDR[rawNm]; vals[i] = '';
				} else {
					if (RF68_ELEMENT_TR[rawNm]) {
						nm = (hovered && nm.charAt(0) === '[' ? '[' : '') + RF68_ELEMENT_TR[rawNm];
					}
					names[i] = nm; hdrs[i] = ''; vals[i] = vl;
					if (hovered) showHover = true;
				}
			}
			for (; divIdx < divs.length; divIdx++) divs[divIdx].visible = false;
			if (m.__rf68HoverBar) {
				m.__rf68HoverBar.visible = showHover;
				if (showHover) m.__rf68HoverBar.y = snap(m.__rf68StatY + hoverIdx * pitch + 2 * S);
			}
			m.statsNameText.setText(names.join('\n'));
			m.statsText.setText(vals.join('\n'));
			if (m.__rf68StatHdr) m.__rf68StatHdr.setText(hdrs.join('\n'));
		}
		function rf68AfterRefreshPoints(m) {
			if (!m.__rf68Styled || !m.__rf68F || typeof gs === 'undefined' || !gs || !gs.pc) return;
			var F = m.__rf68F;
			if (m.talentPointText) m.talentPointText.setStyle(gs.pc.talentPoints > 0 ? F.g24 : F.w24);
			if (m.skillPointText) m.skillPointText.setStyle(gs.pc.skillPoints > 0 ? F.g24 : F.w24);
			if (m.skillButtonList && m.skillButtonList.buttons && typeof gs.pc.canGainSkill === 'function') {
				for (var i = 0; i < m.skillButtonList.buttons.length; i++) {
					var b = m.skillButtonList.buttons[i];
					var sn = b.button && b.button.skillName;
					var st = (sn && gs.pc.canGainSkill(sn)) ? F.grn19 : F.w19;
					b.text.setStyle(st);
					b.numText.setStyle(st);
				}
			}
		}
		function rf68InstallCharacterMenu() {
			if (typeof UICharacterMenu === 'undefined' || !UICharacterMenu || !UICharacterMenu.prototype ||
			    !UICharacterMenu.prototype.open || !UICharacterMenu.prototype.refresh ||
			    !UICharacterMenu.prototype.refreshStats) return false;
			if (UICharacterMenu.prototype.__rf68BigCharMenu) return true;
			var _cmOpen = UICharacterMenu.prototype.open;
			var _cmRefresh = UICharacterMenu.prototype.refresh;
			var _cmRefreshStats = UICharacterMenu.prototype.refreshStats;
			var _cmRefreshSkill = UICharacterMenu.prototype.refreshSkillPanel;
			var _cmRefreshTalent = UICharacterMenu.prototype.refreshTalentPanel;
			var _cmOverStats = UICharacterMenu.prototype.isPointerOverStats;
			var _cmStatLine = UICharacterMenu.prototype.getStatLineUnderPointer;
			UICharacterMenu.prototype.isPointerOverStats = function () {
				if (!this.__rf68Styled) return _cmOverStats.apply(this, arguments);
				var p = game.input.activePointer;
				var n = this.statList ? this.statList.length : 30;
				return p.x >= 14 && p.x <= 270 && p.y >= this.__rf68StatY && p.y < this.__rf68StatY + n * this.__rf68Pitch;
			};
			UICharacterMenu.prototype.getStatLineUnderPointer = function () {
				if (!this.__rf68Styled) return _cmStatLine.apply(this, arguments);
				return Math.floor((game.input.activePointer.y - this.__rf68StatY) / this.__rf68Pitch);
			};
			UICharacterMenu.prototype.refreshStats = function () {
				if (!this.__rf68Styled) return _cmRefreshStats.apply(this, arguments);
				var nt = this.statsNameText, vt = this.statsText;
				var oNt = nt.setText, oVt = vt.setText;
				nt.setText = RF68_NOOP; vt.setText = RF68_NOOP;
				var r;
				try { r = _cmRefreshStats.apply(this, arguments); }
				finally { nt.setText = oNt; vt.setText = oVt; }
				try { rf68AfterRefreshStats(this); } catch (e) { __rf3.log('rf68 stats ' + e); }
				return r;
			};
			if (_cmRefreshTalent) {
				UICharacterMenu.prototype.refreshTalentPanel = function () {
					var r = _cmRefreshTalent.apply(this, arguments);
					if (this.__rf68Styled) { try { rf68AfterRefreshPoints(this); } catch (e) {} }
					return r;
				};
			}
			if (_cmRefreshSkill) {
				UICharacterMenu.prototype.refreshSkillPanel = function () {
					var r = _cmRefreshSkill.apply(this, arguments);
					if (this.__rf68Styled) { try { rf68AfterRefreshPoints(this); } catch (e) {} }
					return r;
				};
			}
			UICharacterMenu.prototype.refresh = function () {
				var r = _cmRefresh.apply(this, arguments);
				if (this.__rf68Styled) { try { rf68AfterRefreshPoints(this); } catch (e) { __rf3.log('rf68 pts ' + e); } }
				return r;
			};
			UICharacterMenu.prototype.open = function () {
				if (!window.__rf3DisableBigCharMenu && !this.__rf68Styled) {
					try { rf68StyleCharacterMenu(this); } catch (e) { __rf3.log('rf68 style ' + e); }
				}
				return _cmOpen.apply(this, arguments);
			};
			UICharacterMenu.prototype.__rf68BigCharMenu = true;
			return true;
		}
		// M68 is an interrupted, unvalidated draft, not part of the M69 dialog release.
		// Keep its source intact, but preserve the accepted character menu by default.
		if (window.__rf3EnableBigCharMenu === true && !rf68InstallCharacterMenu()) {
			var _rf68Timer = setInterval(function () { if (rf68InstallCharacterMenu()) clearInterval(_rf68Timer); }, 0);
		}
		if (!rf67InstallRecordMenu()) {
			var _rf67Timer = setInterval(function () { if (rf67InstallRecordMenu()) clearInterval(_rf67Timer); }, 0);
		}
		if (!rf66InstallHelpMenu()) {
			var _rf66Timer = setInterval(function () { if (rf66InstallHelpMenu()) clearInterval(_rf66Timer); }, 0);
		}
		if (!rf65InstallGameMenu()) {
			var _rf65Timer = setInterval(function () { if (rf65InstallGameMenu()) clearInterval(_rf65Timer); }, 0);
		}
		if (!rf64InstallOptionsMenu()) {
			var _rf64Timer = setInterval(function () { if (rf64InstallOptionsMenu()) clearInterval(_rf64Timer); }, 0);
		}
		if (!rf63InstallRaceMenu()) {
			var _rf63Timer = setInterval(function () { if (rf63InstallRaceMenu()) clearInterval(_rf63Timer); }, 0);
		}
		if (!rf62InstallClassMenu()) {
			var _rf62Timer = setInterval(function () { if (rf62InstallClassMenu()) clearInterval(_rf62Timer); }, 0);
		}
		gs.__rf3PerfPatched = true;
		return true;
	}
	installPerfPatches();
	if (!installPerfPatches()) {
		var _perfTimer = setInterval(function () { if (installPerfPatches()) clearInterval(_perfTimer); }, 0);
	}

	P.Game = Game;
	P.State = {};
	P.Plugin = function () {};
	P.GroupImpl = Group;
	P.World = Group;

	// PIXI bits the game references directly.
	g.PIXI = {
		blendModes: P.blendModes,
		scaleModes: { DEFAULT: 0, LINEAR: 0, NEAREST: 1 },
		Texture: function () {},
		BaseTexture: function () {},
		DisplayObject: {}
	};
	g.Phaser = P;
})(this);
