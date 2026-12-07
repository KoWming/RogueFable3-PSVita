// prelude.js -- the browser surface Rogue Fable III expects, reduced to what the game uses.
// Everything that cannot be done in JS (files, pixels, input, audio) goes through __rf3.
(function (g) {
	var win = g;

	// --- console -------------------------------------------------------------------------
	var con = {
		log: function () {
			var s = '';
			for (var i = 0; i < arguments.length; i++) s += (i ? ' ' : '') + String(arguments[i]);
			__rf3.log(s);
		},
		warn: function () { con.log.apply(con, arguments); },
		error: function () { con.log.apply(con, arguments); },
		info: function () { con.log.apply(con, arguments); },
		debug: function () {},
		trace: function () {}
	};
	g.console = con;

	// --- window --------------------------------------------------------------------------
	g.window = g;
	g.navigator = { userAgent: 'rf3-vita', platform: 'vita', language: 'zh-CN' };
	g.location = { href: 'app0:/', protocol: 'file:' };
	g.devicePixelRatio = 1;
	g.innerWidth = 960;
	g.innerHeight = 544;
	g.screen = { width: 960, height: 544, availWidth: 960, availHeight: 544 };

	// The game's entry point is a `window.onload` handler assigned by loader.js.
	var onload = null;
	Object.defineProperty(g, 'onload', {
		get: function () { return onload; },
		set: function (fn) { onload = fn; }
	});
	g.__fireLoad = function () { if (onload) onload(); };

	g.addEventListener = function () {};
	g.removeEventListener = function () {};
	g.alert = function (s) { __rf3.log('ALERT: ' + s); };

	// --- timers --------------------------------------------------------------------------
	var timers = [];
	var timerId = 1;
	g.setTimeout = function (fn, ms) {
		timers.push({ id: timerId, fn: fn, at: __rf3.now() + (ms || 0), repeat: 0, cleared: false });
		return timerId++;
	};
	g.setInterval = function (fn, ms) {
		timers.push({ id: timerId, fn: fn, at: __rf3.now() + (ms || 1), repeat: ms || 1, cleared: false });
		return timerId++;
	};
	g.clearTimeout = g.clearInterval = function (id) {
		for (var i = 0; i < timers.length; i++) if (timers[i].id === id) { timers[i].cleared = true; timers.splice(i, 1); return; }
	};
	g.__timerCount = function () { return timers.length; };
	g.__runTimers = function () {
		if (!timers.length) return;
		var now = __rf3.now();
		/* M87: Snapshot before invoking callbacks so clearTimeout/clearInterval inside a callback
		 * cannot shift indices or cause undefined dereferences. */
		var snap = timers.slice();
		for (var i = snap.length - 1; i >= 0; i--) {
			var t = snap[i];
			if (!t || t.cleared) continue;
			if (now >= t.at) {
				if (!t.repeat) {
					t.cleared = true;
					var idx = timers.indexOf(t);
					if (idx >= 0) timers.splice(idx, 1);
				} else {
					t.at = now + t.repeat;
				}
				t.fn();
			}
		}
	};

	// requestAnimationFrame is driven by the host frame loop.
	var rafQueue = [];
	g.requestAnimationFrame = function (fn) { rafQueue.push(fn); return rafQueue.length; };
	g.cancelAnimationFrame = function () {};
	g.__runRAF = function (ts) {
		var q = rafQueue;
		rafQueue = [];
		for (var i = 0; i < q.length; i++) q[i](ts);
	};

	// --- DOM -----------------------------------------------------------------------------
	function Element(tag) {
		this.tagName = (tag || 'div').toUpperCase();
		this.style = {};
		this.childNodes = [];
		this.parentNode = null;
		this.width = 0;
		this.height = 0;
	}
	Element.prototype.appendChild = function (c) { this.childNodes.push(c); c.parentNode = this; return c; };
	Element.prototype.removeChild = function (c) {
		for (var i = 0; i < this.childNodes.length; i++) if (this.childNodes[i] === c) { this.childNodes.splice(i, 1); break; }
		return c;
	};
	Element.prototype.setAttribute = function (k, v) { this[k] = v; };
	Element.prototype.getAttribute = function (k) { return this[k]; };
	Element.prototype.addEventListener = function () {};
	Element.prototype.removeEventListener = function () {};
	Element.prototype.getContext = function () { return null; };

	g.document = {
		body: new Element('body'),
		documentElement: new Element('html'),
		createElement: function (tag) { return new Element(tag); },
		getElementById: function (id) { return this._divs && this._divs[id] || null; },
		getElementsByTagName: function () { return []; },
		addEventListener: function () {},
		removeEventListener: function () {},
		querySelector: function () { return null; },
		hasFocus: function () { return true; },
		hidden: false,
		_divs: {}
	};

	// Phaser.Game wants a parent element to attach the canvas to.
	g.document._divs['gameDiv'] = new Element('div');

	// --- localStorage --------------------------------------------------------------------
	// Browser semantics matter here: the game's gs.clearGameData() (game.js:382) does
	//   for (let key in localStorage) if (localStorage.hasOwnProperty(key)) localStorage.removeItem(key)
	// to wipe saves, and gs.localStorageSpace() (game.js:531) reads values with the
	// localStorage[key] DIRECT-access form. A plain {getItem,...} object made for..in
	// enumerate the METHOD names instead, so clearGameData never removed 'PlayerData'
	// -> starting a new game with a different class/race silently loaded the old save.
	// M45: enumerate ALL persisted names at boot, not just keys read this session.
	// Otherwise original clearGameData deletes the hot PlayerData but misses cold
	// map files; newGame then reloads an old level before applying the new class.
	// Values remain lazy, methods non-enumerable, and absent-key reads cached (M13).
	var LSProto = {};
	function lsDef(name, fn) {
		Object.defineProperty(LSProto, name, { value: fn, enumerable: false, writable: true, configurable: true });
	}
	var store = Object.create(LSProto);
	var lsSeen = Object.create(null);
	function lsOwnKeys() {
		var out = [];
		for (var k in store) if (Object.prototype.hasOwnProperty.call(store, k)) out.push(k);
		return out;
	}
	function lsValue(k, value) {
		Object.defineProperty(store, k, { value: value, writable: true, enumerable: true, configurable: true });
	}
	function lsRead(k) {
		if (lsSeen[k]) return null;
		var v = __rf3.storage_get(k);
		// Do not lose an enumerated filename on a missing/unreadable value: cleanup
		// must still attempt its deletion, while repeated reads stay negatively cached.
		if (v === null || v === undefined) { lsSeen[k] = 1; return null; }
		var sv = String(v);
		lsValue(k, sv);
		lsSeen[k] = 1;
		return sv;
	}
	lsDef('getItem', function (k) {
		k = String(k);
		return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : lsRead(k);
	});
	lsDef('setItem', function (k, v) {
		k = String(k);
		var sv = String(v);
		__rf3.storage_set(k, sv); // fail before changing the in-memory view
		lsValue(k, sv);
		lsSeen[k] = 1;
	});
	lsDef('removeItem', function (k) {
		k = String(k);
		__rf3.storage_set(k, null);
		delete store[k];
		lsSeen[k] = 1;
	});
	lsDef('clear', function () {
		var keys = lsOwnKeys();
		for (var i = 0; i < keys.length; i++) LSProto.removeItem.call(store, keys[i]);
	});
	lsDef('key', function (i) { var keys = lsOwnKeys(); return keys[i] === undefined ? null : keys[i]; });
	Object.defineProperty(LSProto, 'length', {
		get: function () { return lsOwnKeys().length; },
		enumerable: false, configurable: true
	});
	// The native runtime always provides this API. Older no-disk unit-test hosts
	// may omit it, but production must discover every legacy save_*.dat file.
	if (typeof __rf3.storage_keys === 'function') {
		var diskKeys = __rf3.storage_keys();
		if (!Array.isArray(diskKeys)) throw new TypeError('Invalid saved-data key list');
		diskKeys.forEach(function (name) {
			var k = String(name);
			if (Object.prototype.hasOwnProperty.call(store, k)) return;
			Object.defineProperty(store, k, {
				get: function () { return lsRead(k); },
				set: function (v) { LSProto.setItem.call(store, k, v); },
				enumerable: true, configurable: true
			});
		});
	}
	g.localStorage = store;

	// --- Image / XMLHttpRequest ----------------------------------------------------------
	// The shim's loader never uses these, but Phaser and the game's feature checks touch them.
	g.Image = function () { return new Element('img'); };
	g.XMLHttpRequest = function () {
		var self = this;
		this.readyState = 0;
		this.open = function (m, url) { this._url = url; };
		this.send = function () {
			var txt = __rf3.read_text(self._url);
			self.readyState = 4;
			self.status = txt === null ? 404 : 200;
			self.responseText = txt || '';
			if (self.onload) self.onload();
			else if (self.onreadystatechange) self.onreadystatechange();
		};
	};
	g.performance = { now: function () { return __rf3.now(); } };

	// The game's saved data uses lz-string; keep it working through storage.
	g.__store = store;   // probe helper: own props = stored keys
})(this);
