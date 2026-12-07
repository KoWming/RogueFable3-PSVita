#!/usr/bin/env node
// M89 gameplay performance & behavioral equivalence regression suite.
// Covers:
// 1. JS fallback walker PIXI.blendModes.ADD (0x100) command encoding (normal & rotated quads)
// 2. Shared 128x128 LightCircle texture (0 live bmp slots), spatial coalescing, followSprite safety,
//    ambientStep compatibility, and 45ms burst SFX throttling (shock/fire only)
// 3. Auto-Explore smoothing: Character.updateFrame zero-alloc crop cache, HUD.getDescUnderPointer
//    world-area cache + exact invalidation, HUD.refreshDebugText explore debounce, NPC.detectPlayerPercent
// 4. Level-gen fast paths: 512/512 wallLut & pitLut + 2-slot cache + setAlternateTileFrames +
//    setWaterTileFrames + Cave2Generator.placeTileCaveFunc SAT + trimWalls + cleanAreaTiles +
//    getWideOpenIndexInBox + getIndexInFlood + levelVerification.isConnected + trimDoors +
//    placeWallDressing + trimHazards.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '../..');
const preludeSrc = fs.readFileSync(path.join(ROOT, 'port/runtime/js/prelude.js'), 'utf8');
const phaserSrc = fs.readFileSync(path.join(ROOT, 'port/runtime/js/phaser.js'), 'utf8');
const frameSelectorSrc = fs.readFileSync(path.join(ROOT, 'src/level/frame-selector.js'), 'utf8');
const genBaseSrc = fs.readFileSync(path.join(ROOT, 'src/generator/generator-base.js'), 'utf8');
const genCaveSrc = fs.readFileSync(path.join(ROOT, 'src/generator/generator-cave.js'), 'utf8');
const genCave2Src = fs.readFileSync(path.join(ROOT, 'src/generator/generator-cave2.js'), 'utf8');
const levelVerifSrc = fs.readFileSync(path.join(ROOT, 'src/level/level-verification.js'), 'utf8');

let checks = 0;
function check(cond, msg) {
  checks++;
  assert.ok(cond, msg);
}

function makeSeededRnd(seed) {
  let s = seed >>> 0;
  function nextU32() {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  }
  return {
    state: () => s,
    frac: () => nextU32() / 4294967296,
    integerInRange: (min, max) => {
      if (min >= max) return min;
      return min + (nextU32() % (max - min + 1));
    },
  };
}

function makeEnv(extraGlobals = {}) {
  let now = 5000;
  let nextBmp = 1, nextTex = 100;
  let bmpCreated = 0, bmpDetached = 0, bmpFreed = 0, bmpGradients = 0;
  let lastGradArgs = null;
  const liveBmps = new Set();
  const cmdBuf = new Int32Array(4096);
  let lastFlushedCount = 0;
  const native = {
    log: () => {},
    now: () => now,
    dt: () => 16.67,
    cmds: cmdBuf,
    poll_input: () => 0,
    input_flags: () => 0,
    begin: () => {},
    flush: (n) => { lastFlushedCount = n; },
    end: () => {},
    set_idle: () => {},
    prepare_frame: () => {},
    view_scale: () => 0.75,
    tex_w: () => 128,
    tex_h: () => 128,
    text_make: () => 1,
    text_w: () => 40,
    text_h: () => 16,
    text_free: () => {},
    text_bounds: () => [40, 16],
    storage_keys: () => [],
    storage_get: () => null,
    storage_set: () => {},
    bmp_new: (w, h) => {
      const id = nextBmp++;
      liveBmps.add(id);
      bmpCreated++;
      return id;
    },
    bmp_clear: () => {},
    bmp_fill: () => {},
    bmp_gradient: (...args) => { bmpGradients++; lastGradArgs = args; },
    bmp_upload: () => nextTex++,
    bmp_detach_tex: (id) => {
      if (liveBmps.delete(id)) { bmpDetached++; return 1; }
      return 0;
    },
    bmp_free: (id) => {
      if (liveBmps.delete(id)) bmpFreed++;
    },
  };

  const ctx = {
    console, Math, Date, JSON, Object, Array, String, Number, Boolean,
    Int32Array, Int16Array, Uint8Array, Float64Array, Map, Set, RegExp, Error, TypeError,
    parseInt, parseFloat, isNaN, isFinite,
    __rf3: native,
    SCREEN_WIDTH: 1280,
    SCREEN_HEIGHT: 720,
    HUD_START_X: 950,
    HUD_WIDTH: 330,
    TILE_SIZE: 40,
    SCALE_FACTOR: 2,
    NUM_TILES_X: 16,
    NUM_TILES_Y: 16,
    MAX_AGRO_RANGE: 10,
    FACTION: { PLAYER: 0, HOSTILE: 1, NEUTRAL: 2, DESTRUCTABLE: 3 },
    PARTICLE_FRAMES: { WHITE: 1 },
    ...extraGlobals,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(preludeSrc, ctx, { filename: 'prelude.js' });
  vm.runInContext(phaserSrc, ctx, { filename: 'phaser.js' });

  return {
    ctx, cmdBuf,
    advance: (ms) => { now += ms; },
    getFlushedCount: () => lastFlushedCount,
    bmpStats: () => ({ created: bmpCreated, detached: bmpDetached, freed: bmpFreed, live: liveBmps.size, gradients: bmpGradients, lastGradArgs }),
  };
}

// ============================================================================
// 1. JS fallback walker encodes PIXI.blendModes.ADD as 0x100 on normal & rotated quads
// ============================================================================
{
  const env = makeEnv();
  const { ctx, cmdBuf } = env;
  const game = new ctx.Phaser.Game(1280, 720, 2, '');
  game.cache.addSpriteSheet('S', 77, 32, 32);
  let sNorm, sAdd, sRotNorm, sRotAdd;
  game.state.add('t', {
    create() {
      sNorm = game.add.sprite(100, 100, 'S');
      sAdd = game.add.sprite(140, 100, 'S');
      sAdd.blendMode = ctx.PIXI.blendModes.ADD;
      sRotNorm = game.add.sprite(180, 100, 'S');
      sRotNorm.rotation = 0.5;
      sRotAdd = game.add.sprite(220, 100, 'S');
      sRotAdd.rotation = 0.5;
      sRotAdd.blendMode = ctx.PIXI.blendModes.ADD;
    },
    update() {},
  });
  game.state.start('t');
  game.__frame();
  const n = env.getFlushedCount();
  check(n >= 4, 'flushed at least 4 sprite quads (got ' + n + ')');
  const kinds = [];
  for (let i = 0; i < n; i++) kinds.push(cmdBuf[i * 13]);
  check(kinds.includes(0), 'normal quad kind === 0');
  check(kinds.includes(0x100), 'additive quad kind === 0x100');
  check(kinds.includes(3), 'normal rotated quad kind === 3');
  check(kinds.includes(3 | 0x100), 'additive rotated quad kind === 3 | 0x100');
}

// ============================================================================
// 2. Shared LightCircle texture, spatial coalescing, ambientStep & SFX throttle
// ============================================================================
{
  const env = makeEnv();
  const { ctx } = env;
  const game = new ctx.Phaser.Game(1280, 720, 2, '');
  ctx.game = game;
  ctx.util = { distance: (a, b) => Math.hypot(a.x - b.x, a.y - b.y) };
  let shockPlays = 0, firePlays = 0, meleePlays = 0;
  const tileVis = { '5,5': true, '1,1': false };
  const mockMap = Array.from({ length: 40 }, (_, x) =>
    Array.from({ length: 40 }, (_, y) => ({ visible: !!tileVis[x + ',' + y] }))
  );
  ctx.gs = {
    numTilesX: 40, numTilesY: 40,
    tileMap: mockMap,
    particleList: [],
    projectileSpritesGroup: game.add.group(),
    soundOn: true,
    soundVolume: 1.0,
    sounds: {
      shock: { play: () => { shockPlays++; } },
      fire: { play: () => { firePlays++; } },
      melee: { play: () => { meleePlays++; } },
    },
    pc: { tileIndex: { x: 5, y: 5 } },
    getTile: (ti) => ({ visible: !!tileVis[ti.x + ',' + ti.y] }),
    createSprite: (x, y, key, grp) => {
      const sp = game.add.sprite(x, y, key);
      if (grp && grp.add) grp.add(sp);
      return sp;
    },
    createLightCircle: function (position, color, radius, life, startAlpha) {
      return new ctx.LightCircle(position, color, radius, life, startAlpha);
    },
    playSound: function (sound, tileIndex) {
      if (!tileIndex || ctx.gs.getTile(tileIndex).visible || ctx.util.distance(ctx.gs.pc.tileIndex, tileIndex) < 10) {
        if (this.soundOn) sound.play(null, null, ctx.gs.soundVolume);
      }
    },
  };
  // Define upstream LightCircle class in context
  vm.runInContext(`
    function LightCircle(position, color, radius, life, startAlpha) {
      startAlpha = startAlpha || 'aa';
      this.isAlive = true; this.life = life; this.startLife = life; this.fade = true; this.followSprite = null;
      this.bmp = game.add.bitmapData(radius * 2, radius * 2);
      var gradient = this.bmp.context.createRadialGradient(radius, radius, radius * 2 * 0.05, radius, radius, radius * 2 * 0.5);
      gradient.addColorStop(0, color + startAlpha); gradient.addColorStop(1, color + '00');
      this.bmp.context.fillStyle = gradient; this.bmp.context.fillRect(0, 0, radius * 2, radius * 2);
      this.sprite = gs.createSprite(position.x, position.y, this.bmp, gs.projectileSpritesGroup);
      this.sprite.anchor.setTo(0.5, 0.5); this.sprite.blendMode = PIXI.blendModes.ADD; this.sprite.alpha = 1.0;
      gs.particleList.push(this);
    }
    LightCircle.prototype.setFollowSprite = function (sprite) {
      this.followSprite = sprite;
      this.offset = { x: this.sprite.x - sprite.x, y: this.sprite.y - sprite.y };
    };
    LightCircle.prototype.update = function () {
      if (this.followSprite) { this.sprite.x = this.followSprite.x + this.offset.x; this.sprite.y = this.followSprite.y + this.offset.y; }
      if (!this.noLife) this.life -= 1;
      if (this.fade) { var a = Math.min(1.0, (1.5 * this.life) / this.startLife); this.sprite.alpha = Math.max(0, a); }
      if (!this.noLife && this.life <= 0) this.destroy();
    };
    LightCircle.prototype.destroy = function () { this.isAlive = false; this.bmp.destroy(); this.sprite.destroy(); };
  `, ctx);
  // Trigger installPerfPatches timer
  ctx.gs.calculateLoS = () => {};
  ctx.gs.updateTileMapSprites = () => {};
  game.state.add('s', { create: () => {}, update: () => {} });
  game.state.start('s');
  // Flush interval timers once
  vm.runInContext('game.__frame();', ctx);
  // Wait — setInterval(fn, 0) in prelude runs on __frame or timers? Let's invoke timers if needed!
  if (!ctx.gs.__rf89OrigCreateLightCircle) {
    // prelude ticks timers via __rf3 or game.__frame(); advance time and tick
    env.advance(20);
    game.__frame();
  }
  check(typeof ctx.gs.__rf89OrigCreateLightCircle === 'function', 'M89 wrapped gs.createLightCircle');
  check(typeof ctx.gs.__rf89OrigPlaySound === 'function', 'M89 wrapped gs.playSound');

  // Permanent torch lights (life=0) never coalesce and use 1 shared detached texture
  const torches = [];
  for (let i = 0; i < 12; i++) {
    const t = ctx.gs.createLightCircle({ x: 100, y: 100 }, '#ff8822', 120, 0, '66');
    t.noLife = true; t.fade = false;
    torches.push(t);
  }
  check(torches.every(t => t instanceof ctx.LightCircle && t.isAlive && !t.__rf89Coalesced), 'all 12 permanent lights materialize as LightCircle instances');
  check(torches[0].sprite.blendMode === ctx.PIXI.blendModes.ADD, 'permanent light uses PIXI.blendModes.ADD');
  check(torches[0].sprite.tint === 0xff8822, 'permanent light tint parsed accurately');
  check(Math.abs(torches[0].sprite.scale.x - (240 / 128)) < 1e-6, 'permanent light scaled accurately');
  // M90: WebGL PIXI.blendModes.ADD ([SRC_ALPHA, DST_ALPHA] on premultiplied Canvas) squares alpha
  check(Math.abs(torches[0].sprite.alpha - Math.pow(0x66 / 255, 2)) < 1e-6, 'permanent light alpha matches WebGL squared startAlpha');
  check(torches[0].update === ctx.LightCircle.prototype.update, 'ambientStep-compatible update method preserved');

  // M90: Numeric startAlpha (e.g. projectile-type.js startAlpha: 66 / 44) parses identically to string
  const numLight = ctx.gs.createLightCircle({ x: 150, y: 150 }, '#ffffff', 30, 0, 66);
  numLight.noLife = true; numLight.fade = false;
  check(Math.abs(numLight.sprite.alpha - Math.pow(0x66 / 255, 2)) < 1e-6, 'numeric startAlpha 66 matches hex "66"');

  // 48 overlapping Shock bursts in a tight cluster coalesce cleanly (M90: mergeR = 0.35*r, cap = 28)
  let coalesced = 0, realBursts = 0;
  const burstRet = [];
  for (let gx = 0; gx < 8; gx++) {
    for (let gy = 0; gy < 6; gy++) {
      const lc = ctx.gs.createLightCircle({ x: 300 + gx * 40, y: 300 + gy * 40 }, '#ffffff', 120, 30, '66');
      burstRet.push(lc);
      if (lc.__rf89Coalesced) coalesced++; else realBursts++;
    }
  }
  check(realBursts <= 28 && realBursts >= 10, '48-tile shock cluster preserves contour while capping <= 28 live lights (got ' + realBursts + ')');
  check(coalesced >= 20, 'at least 20 overlapping shock lights coalesced (got ' + coalesced + ')');
  const activeBefore = ctx.gs.particleList.filter(p => p.__rf89Burst && p.isAlive);
  check(activeBefore.every(p => p.__rf89BaseAlpha <= 0.850001), 'coalesced baseAlpha capped <= 0.85');
  // Destroying a coalesced stub must NOT kill the real active burst light
  const stub = burstRet.find(x => x.__rf89Coalesced);
  stub.destroy();
  check(activeBefore.every(p => p.isAlive), 'destroying coalesced stub leaves real light alive');

  // Small follow-sprite light (radius=30, life=10) must NEVER coalesce
  const followTarget = { x: 300, y: 300 };
  const f1 = ctx.gs.createLightCircle({ x: 300, y: 300 }, '#ff00ff', 30, 10, '88');
  const f2 = ctx.gs.createLightCircle({ x: 300, y: 300 }, '#ff00ff', 30, 10, '88');
  f1.setFollowSprite(followTarget);
  followTarget.x = 340;
  f1.update();
  check(!f1.__rf89Coalesced && !f2.__rf89Coalesced, 'small follow lights never coalesce');
  check(f1.sprite.x === 340 && f1.life === 9, 'followSprite tracks target and decays alpha/life');
  check(f1.sprite.alpha < Math.pow(0x88 / 255, 2) + 1e-6, 'fade scales by squared baseAlpha');

  // Verify ONLY ONE BitmapData ever created for all LightCircles, premultiplied quadratic gradient, and 0 live g_bmp slots!
  const bs = env.bmpStats();
  check(bs.created === 1 && bs.gradients === 1 && bs.detached === 1 && bs.live === 0,
    'exactly 1 shared radial gradient bmp created & detached (got ' + JSON.stringify(bs) + ')');
  check(bs.lastGradArgs && (bs.lastGradArgs[9] >>> 0) === 0xffffffff && (bs.lastGradArgs[10] >>> 0) === 0x00000000 && bs.lastGradArgs[11] === 2,
    'shared LightCircle texture uses premultiplied quadratic gradient (#ffffffff -> #00000000, power=2)');

  // Verify burst SFX throttling (45ms for shock/fire, never melee, offscreen never silences onscreen)
  ctx.gs.playSound(ctx.gs.sounds.shock, { x: 1, y: 1 }); // distance > 10? Wait: dist((5,5),(1,1))=5.6 < 10 -> audible!
  // Let's test truly out-of-range offscreen first after advancing clock:
  env.advance(100);
  shockPlays = 0;
  ctx.gs.playSound(ctx.gs.sounds.shock, { x: 30, y: 30 }); // invisible & dist > 10 -> inaudible!
  check(shockPlays === 0, 'inaudible offscreen shock does not play');
  ctx.gs.playSound(ctx.gs.sounds.shock, { x: 5, y: 5 }); // audible -> MUST play (not silenced by offscreen!)
  check(shockPlays === 1, 'onscreen shock plays after offscreen shock');
  for (let k = 0; k < 20; k++) ctx.gs.playSound(ctx.gs.sounds.shock, { x: 5, y: 5 });
  check(shockPlays === 1, '20 duplicate shocks within 45ms throttled to 1 play (got ' + shockPlays + ')');
  env.advance(50);
  ctx.gs.playSound(ctx.gs.sounds.shock, { x: 5, y: 5 });
  check(shockPlays === 2, 'shock plays again after >= 45ms');
  for (let k = 0; k < 5; k++) ctx.gs.playSound(ctx.gs.sounds.fire, { x: 5, y: 5 });
  check(firePlays === 1, 'duplicate fire bursts throttled independently of shock');
  for (let k = 0; k < 5; k++) ctx.gs.playSound(ctx.gs.sounds.melee, { x: 5, y: 5 });
  check(meleePlays === 5, 'non-burst SFX (melee) never throttled');
}

// ============================================================================
// 3. Auto-Explore smoothing: Character.updateFrame, HUD world desc cache,
//    HUD.refreshDebugText debounce, NPC.detectPlayerPercent
// ============================================================================
{
  const env = makeEnv();
  const { ctx } = env;
  const game = new ctx.Phaser.Game(1280, 720, 2, '');
  ctx.game = game;
  ctx.util = { distance: (a, b) => Math.hypot(a.x - b.x, a.y - b.y) };
  let dbgSetCalls = 0, tileDescCalls = 0, cropCalls = 0, uiFrameCalls = 0;
  let liquidTile = false, rayClear = true;
  const tile0 = { visible: true, explored: true, type: { name: 'Floor' }, object: null, item: null, cloud: null, character: null };
  ctx.gs = {
    numTilesX: 10, numTilesY: 10,
    state: 'GAME_STATE',
    turn: 10,
    activeCharacter: null,
    debugProperties: { showDebugText: true },
    cursorTileIndex: { x: 4, y: 4 },
    tileMap: Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => tile0)),
    pc: {
      tileIndex: { x: 5, y: 5 }, isExploring: true, stealth: 2,
      statusEffects: { list: [] }, currentHp: 50, currentMp: 20,
      canSeeCharacter: () => true,
    },
    isPointerInWorld: () => true,
    isIndexUncoveredLiquid: () => liquidTile,
    isRayClear: () => rayClear,
    getTile: (x, y) => (typeof x === 'number' ? ctx.gs.tileMap[x][y] : ctx.gs.tileMap[x.x][x.y]),
    gameTime: () => 1,
    calculateLoS: () => {},
    updateTileMapSprites: () => {},
  };
  ctx.HUD = function () {
    this.group = { x: 0 };
    this.debugText = { visible: true, setText: () => { dbgSetCalls++; } };
  };
  ctx.HUD.prototype.refreshDebugText = function () {
    if (ctx.gs.debugProperties.showDebugText) this.debugText.setText('T:' + ctx.gs.turn);
    else this.debugText.visible = false;
  };
  ctx.HUD.prototype.getDescUnderPointer = function () { return this.getTileDescUnderCursor() || ''; };
  ctx.HUD.prototype.getTileDescUnderCursor = function () { tileDescCalls++; return 'Floor#' + tileDescCalls; };
  ctx.Character = function () {};
  ctx.Character.prototype.updateFrame = function () {};
  ctx.Character.prototype.updateUIFrame = function () { uiFrameCalls++; };
  ctx.NPC = function () {};
  ctx.NPC.prototype.detectPlayerPercent = function () {
    const d = ctx.util.distance(ctx.gs.pc.tileIndex, this.tileIndex);
    const pcStealth = d + ctx.gs.pc.stealth * 2.6;
    if (d > ctx.MAX_AGRO_RANGE || !ctx.gs.isRayClear(this.tileIndex, ctx.gs.pc.tileIndex)) return 0;
    if (this.statusEffects.has('DeepSleep')) return 0;
    let perc;
    if (this.isAsleep) { if (d > 1) return 0; perc = 1; }
    else perc = ctx.MAX_AGRO_RANGE * 0.3 + (this.type.level - 1);
    return Math.max(0, Math.min(0.95, (perc / pcStealth) * 0.5));
  };
  game.state.add('s', { create: () => {}, update: () => {} });
  game.state.start('s');
  env.advance(20);
  game.__frame();

  // HUD.refreshDebugText debounce during Auto-Explore
  const hud = new ctx.HUD();
  game.input.activePointer.x = 200; game.input.activePointer.y = 200;
  game.camera.x = 0; game.camera.y = 0;
  hud.refreshDebugText();
  check(dbgSetCalls === 1, 'initial refreshDebugText updates');
  for (let f = 0; f < 8; f++) {
    env.advance(16);
    game.camera.x += 40; // camera glides -> pointerTileIndex changes every frame!
    ctx.gs.turn++;
    hud.refreshDebugText();
  }
  check(dbgSetCalls === 1, 'refreshDebugText debounced during Auto-Explore <250ms (got ' + dbgSetCalls + ')');
  env.advance(260);
  hud.refreshDebugText();
  check(dbgSetCalls === 2, 'refreshDebugText updates once >=250ms elapsed');
  game.input.activePointer.x = 240; // pointer moved -> immediate update!
  ctx.gs.turn++;
  hud.refreshDebugText();
  check(dbgSetCalls === 3, 'refreshDebugText updates immediately on pointer move');
  ctx.gs.pc.isExploring = false;
  ctx.gs.turn++;
  hud.refreshDebugText();
  check(dbgSetCalls === 4, 'refreshDebugText updates immediately when Auto-Explore stops');

  // HUD.getDescUnderPointer Fast Path 1 world-area cache + exact invalidation
  game.input.activePointer.x = 200; game.input.activePointer.y = 200;
  const d1 = hud.getDescUnderPointer();
  const d2 = hud.getDescUnderPointer();
  check(d1 === d2 && tileDescCalls === 1, 'world-area getDescUnderPointer caches identical stationary frames');
  ctx.gs.turn++;
  const d3 = hud.getDescUnderPointer();
  check(tileDescCalls === 2 && d3 !== d1, 'world-area cache invalidates on turn change');
  tile0.object = { isOpen: false };
  hud.getDescUnderPointer();
  check(tileDescCalls === 3, 'world-area cache invalidates on object appearance');
  tile0.object.isOpen = true;
  hud.getDescUnderPointer();
  check(tileDescCalls === 4, 'world-area cache invalidates on object.isOpen state flip');
  tile0.character = { currentHp: 10 };
  hud.getDescUnderPointer();
  hud.getDescUnderPointer();
  check(tileDescCalls === 6, 'world-area cache bypassed when tile.character is present');
  tile0.character = null;

  // Character.prototype.updateFrame caches crop rectangles (calls crop only on submerged transitions)
  const ch = Object.create(ctx.Character.prototype);
  ch.isAlive = true; ch.isFlying = false; ch.tileIndex = { x: 2, y: 2 };
  ch.type = { name: 'Goblin', frame: 10, dontFace: false };
  ch.faction = ctx.FACTION.HOSTILE;
  ch.body = { position: { x: 100, y: 100 }, offset: { x: 0, y: 0 }, facing: 'RIGHT', isKnockBack: false, onUpdateFrame: () => {} };
  ch.sprite = { x: 0, y: 0, frame: 0, visible: true, position: { x: 100, y: 100 }, scale: { x: 0, y: 0, setTo(sx, sy) { this.x = sx; this.y = sy; } }, crop: () => { cropCalls++; } };
  ch.hpText = { visible: true }; ch.statusText = { visible: true }; ch.ringSprite = { visible: true };
  ch.statusEffects = { list: [], has: () => false };
  ch.popUpQueue = []; ch.popUpTimer = 0; ch.eventQueue = { eventQueue: [] };
  ch.setVisible = (v) => { ch.sprite.visible = v; ch.hpText.visible = v; ch.statusText.visible = v; ch.ringSprite.visible = v; };
  for (let i = 0; i < 10; i++) ch.updateFrame();
  check(cropCalls === 1, 'Character.updateFrame calls sprite.crop once while dry (got ' + cropCalls + ')');
  liquidTile = true;
  ch.updateFrame();
  ch.updateFrame();
  check(cropCalls === 2, 'Character.updateFrame calls sprite.crop again only when entering liquid (got ' + cropCalls + ')');

  // NPC.detectPlayerPercent exact parity with original across near/far/asleep/deepSleep/blocked
  const npc = Object.create(ctx.NPC.prototype);
  npc.type = { level: 4 };
  for (const [tx, ty, asleep, deep, ray] of [
    [5, 6, false, false, true], [5, 6, true, false, true], [5, 8, true, false, true],
    [5, 8, false, true, true], [5, 8, false, false, false], [20, 20, false, false, true],
    [15, 5, false, false, true], [16, 5, false, false, true],
  ]) {
    npc.tileIndex = { x: tx, y: ty };
    npc.isAsleep = asleep;
    npc.statusEffects = { list: deep ? ['DeepSleep'] : [], has: (n) => deep && n === 'DeepSleep' };
    rayClear = ray;
    const fast = npc.detectPlayerPercent();
    ctx.window.__rf3DisableAutoExploreSmooth = true;
    const orig = npc.detectPlayerPercent();
    ctx.window.__rf3DisableAutoExploreSmooth = false;
    check(Math.abs(fast - orig) < 1e-12, `NPC.detectPlayerPercent exact parity (${tx},${ty},${asleep},${deep},${ray}): ${fast} vs ${orig}`);
  }
}

// ============================================================================
// 4. Level-generation fast paths: 512/512 wall/pit LUTs, setAlternateTileFrames,
//    setWaterTileFrames, Cave2Generator SAT, trimWalls, cleanAreaTiles,
//    getWideOpenIndexInBox, getIndexInFlood, levelVerification.isConnected,
//    trimDoors, placeWallDressing, trimHazards
// ============================================================================
{
  const env = makeEnv();
  const { ctx } = env;
  const tileTypes = {
    Wall: { name: 'Wall', passable: false, isPit: false, frame: 100 },
    CaveWall: { name: 'CaveWall', passable: false, isPit: false, frame: 200 },
    Floor: { name: 'Floor', passable: true, isPit: false, frame: 300 },
    CaveFloor: { name: 'CaveFloor', passable: true, isPit: false, frame: 400 },
    Pit: { name: 'Pit', passable: false, isPit: true, frame: 500 },
    CavePit: { name: 'CavePit', passable: false, isPit: true, frame: 600 },
    Bridge: { name: 'Bridge', passable: true, isPit: false, frame: 700 },
    HalfWall: { name: 'HalfWall', passable: false, isPit: false, frame: 800 },
    Water: { name: 'Water', passable: true, isPit: false, frame: 1280 },
    Lava: { name: 'Lava', passable: true, isPit: false, frame: 1380 },
    ToxicWaste: { name: 'ToxicWaste', passable: true, isPit: false, frame: 1480 },
  };
  let rnd = makeSeededRnd(12345);
  ctx.game = { rnd: { frac: () => rnd.frac(), integerInRange: (a, b) => rnd.integerInRange(a, b) } };
  ctx.util = {
    frac: () => ctx.game.rnd.frac(),
    randInt: (a, b) => ctx.game.rnd.integerInRange(Math.floor(a), Math.ceil(b)),
    randElem: (arr) => arr.length === 1 ? arr[0] : arr[ctx.util.randInt(0, arr.length - 1)],
  };
  ctx.gs = {
    numTilesX: 16, numTilesY: 16,
    tileTypes,
    tileMap: [],
    dropWallList: [],
    tilesetList: Object.values(tileTypes).map(t => ({ base: t.frame })),
    zoneType: () => ({
      spawnWallFlags: true,
      tileFrames: {
        Wall: { base: 100, alternate: [150, 151, 152] },
        CaveWall: { base: 200, alternate: [250, 251] },
        Floor: { base: 300, alternate: [350, 351] },
        CaveFloor: { base: 400 },
        Pit: { base: 500 },
        CavePit: { base: 600 },
        Water: { base: 1280 },
        Lava: { base: 1380 },
        Torch: { base: 999 },
      },
    }),
    inArray: (e, a) => a.indexOf(e) !== -1,
    vectorEqual: (a, b) => a.x === b.x && a.y === b.y,
    isInBounds: (a, b) => { const x = typeof a === 'number' ? a : a.x, y = typeof a === 'number' ? b : a.y; return x >= 0 && y >= 0 && x < ctx.gs.numTilesX && y < ctx.gs.numTilesY; },
    getTile: (a, b) => { const x = typeof a === 'number' ? a : a.x, y = typeof a === 'number' ? b : a.y; return ctx.gs.isInBounds(x, y) ? ctx.gs.tileMap[x][y] : null; },
    getObj: (a, b, c) => {
      const x = typeof a === 'number' ? a : a.x, y = typeof a === 'number' ? b : a.y, p = typeof a === 'number' ? c : b;
      const t = ctx.gs.getTile(x, y), o = t ? t.object : null;
      if (!o) return null;
      if (!p) return o;
      if (typeof p === 'function') return p(o) ? o : null;
      return o.type.name === p ? o : null;
    },
    getArea: (a, b) => { const t = ctx.gs.getTile(a, b); return t ? t.area : null; },
    getChar: (a, b) => { const t = ctx.gs.getTile(a, b); return t ? t.character : null; },
    getCloud: (a, b) => { const t = ctx.gs.getTile(a, b); return t ? t.cloud : null; },
    getItem: (a, b) => { const t = ctx.gs.getTile(a, b); return t ? t.item : null; },
    isPit: (a, b) => { const t = ctx.gs.getTile(a, b); return !!(t && t.type.isPit); },
    isPassable: (a, b) => {
      const t = ctx.gs.getTile(a, b);
      return !!(t && t.type.passable && !(t.object && !t.object.isPassable()) && !(t.cloud && !t.cloud.isPassable));
    },
    isStaticPassable: (a, b) => {
      const t = ctx.gs.getTile(a, b);
      return !!(t && t.type.passable && !(t.object && !t.object.isPassable()));
    },
    isDropWall: (a, b) => {
      const idx = typeof a === 'number' ? { x: a, y: b } : a;
      return ctx.gs.dropWallList.find(l => l.find(p => p.x === idx.x && p.y === idx.y));
    },
    isIndexOpen: (a, b) => {
      const t = ctx.gs.getTile(a, b);
      if (!t || !t.type.passable || t.type.isPit || t.isClosed) return false;
      if (t.object || t.character || t.item) return false;
      if (t.cloud && !t.cloud.isPassable) return false;
      return t.type.name !== 'Water' && t.type.name !== 'Lava' && t.type.name !== 'ToxicWaste';
    },
    isWideOpen: (a, b) => {
      const x = typeof a === 'number' ? a : a.x, y = typeof a === 'number' ? b : a.y;
      if (!ctx.gs.isIndexOpen(x, y)) return false;
      return ctx.gs.getIndexListCardinalAdjacent({ x, y }).filter(i => ctx.gs.isIndexOpen(i)).length === 4;
    },
    isBaseTileFrame: (f) => ctx.gs.tilesetList.some(e => e.base === f),
    isVisibleWall: (idx) => {
      const t = ctx.gs.getTile(idx);
      return (t.type.name === 'Wall' || t.type.name === 'CaveWall') && ctx.gs.isPassable(idx.x, idx.y + 1);
    },
    setTileType: (idx, tt) => { const t = ctx.gs.tileMap[idx.x][idx.y]; t.type = tt; t.frame = tt.frame; },
    getAllIndex: () => {
      const out = [];
      for (let x = 0; x < ctx.gs.numTilesX; x++) for (let y = 0; y < ctx.gs.numTilesY; y++) out.push({ x, y });
      return out;
    },
    getIndexInBox: (box, sy, ex, ey) => {
      let sx;
      if (typeof box === 'number') { sx = box; } else { sx = box.startX; sy = box.startY; ex = box.endX; ey = box.endY; }
      const out = [];
      for (let x = sx; x < ex; x++) for (let y = sy; y < ey; y++) if (ctx.gs.isInBounds(x, y)) out.push({ x, y });
      return out;
    },
    getIndexListCardinalAdjacent: (idx) => {
      const out = [];
      for (const [dx, dy] of [[-1,0],[1,0],[0,-1],[0,1]]) {
        if (ctx.gs.isInBounds(idx.x + dx, idx.y + dy)) out.push({ x: idx.x + dx, y: idx.y + dy });
      }
      return out;
    },
    getOpenIndexInBox: function (box, sy, ex, ey) {
      const l = this.getIndexInBox(box, sy, ex, ey).filter(i => this.isIndexOpen(i));
      return l.length > 0 ? ctx.util.randElem(l) : null;
    },
    getWideOpenIndexInBox: function (box, sy, ex, ey) {
      const l = this.getIndexInBox(box, sy, ex, ey).filter(i => this.isWideOpen(i));
      return l.length > 0 ? ctx.util.randElem(l) : null;
    },
    getPassableIndexInBox: function (box, sy, ex, ey) {
      const l = this.getIndexInBox(box, sy, ex, ey).filter(i => this.isPassable(i));
      return l.length > 0 ? ctx.util.randElem(l) : null;
    },
    getIndexInFlood: function () { return []; },
    createdObjs: [],
    destroyedObjs: [],
    createObject: function (idx, name) {
      const o = { x: idx.x, y: idx.y, type: { name }, sprite: { frame: 0 }, isPassable: () => name !== 'Door', isDoor: () => name === 'Door' };
      this.tileMap[idx.x][idx.y].object = o;
      this.createdObjs.push(name + '@' + idx.x + ',' + idx.y);
      return o;
    },
    destroyObject: function (o) {
      this.tileMap[o.x][o.y].object = null;
      this.destroyedObjs.push(o.type.name + '@' + o.x + ',' + o.y);
    },
    trimDoors: function () {
      ctx.gs.getIndexInBox(1, 1, ctx.gs.numTilesX - 1, ctx.gs.numTilesY - 1).forEach(index => {
        if (ctx.gs.isPassable(index) && (!ctx.gs.getArea(index) || ctx.gs.getArea(index).isVault === false) &&
            ctx.gs.getObj(index.x + 1, index.y, o => o.type.name === 'Door') &&
            ctx.gs.getObj(index.x - 1, index.y, o => o.type.name === 'Door')) {
          ctx.gs.destroyObject(ctx.gs.getObj(index.x + 1, index.y));
          ctx.gs.destroyObject(ctx.gs.getObj(index.x - 1, index.y));
        }
        if (ctx.gs.isPassable(index) && (!ctx.gs.getArea(index) || ctx.gs.getArea(index).isVault === false) &&
            ctx.gs.getObj(index.x, index.y + 1, o => o.type.name === 'Door') &&
            ctx.gs.getObj(index.x, index.y - 1, o => o.type.name === 'Door')) {
          ctx.gs.destroyObject(ctx.gs.getObj(index.x, index.y + 1));
          ctx.gs.destroyObject(ctx.gs.getObj(index.x, index.y - 1));
        }
        if (ctx.gs.getObj(index, o => o.type.name === 'Door') &&
            ctx.gs.getIndexListCardinalAdjacent(index).filter(i => !ctx.gs.isPassable(i)).length <= 1) {
          ctx.gs.destroyObject(ctx.gs.getObj(index));
        }
      });
    },
    placeWallDressing: function () {
      let il = this.getAllIndex().filter(i => this.isVisibleWall(i) && i.x % 2 === 0 && !this.getObj(i) && ctx.util.frac() < 0.50);
      il.forEach(i => this.createObject(i, 'Torch'));
      if (this.zoneType().spawnWallFlags && ctx.util.frac() < 0.5) {
        il = this.getAllIndex().filter(i => this.isVisibleWall(i) && this.getTile(i).type.name === 'Wall' && i.x % 2 === 1 && !this.getObj(i) && ctx.util.frac() < 0.10);
        il.forEach(i => this.createObject(i, 'WallFlag'));
      }
    },
    trimHazards: function () {
      this.getAllIndex().forEach(ti => {
        if (this.getTile(ti).type.name === 'Lava' &&
            this.getIndexListCardinalAdjacent(ti).filter(i => this.getTile(i).type.name === 'CaveWall').length > 0) {
          this.setTileType(ti, this.tileTypes.CaveFloor);
          if (this.getChar(ti) && this.getChar(ti).type.spawnInLava) this.getChar(ti).destroy();
        }
      });
      this.getAllIndex().forEach(ti => {
        if (this.getTile(ti).type.name === 'Lava' &&
            this.getIndexListCardinalAdjacent(ti).filter(i => this.getTile(i).type.name === 'Lava').length === 0) {
          this.setTileType(ti, this.tileTypes.CaveFloor);
        }
      });
    },
  };
  vm.runInContext(frameSelectorSrc, ctx, { filename: 'frame-selector.js' });
  vm.runInContext(genBaseSrc, ctx, { filename: 'generator-base.js' });
  vm.runInContext(genCaveSrc, ctx, { filename: 'generator-cave.js' });
  vm.runInContext(genCave2Src, ctx, { filename: 'generator-cave2.js' });
  vm.runInContext(levelVerifSrc, ctx, { filename: 'level-verification.js' });
  ctx.frameSelector.init();

  // Trigger installTileFastPaths & installGeneratorFastPaths via Phaser.Game boot
  const game = new ctx.Phaser.Game(1280, 720, 2, '');
  ctx.game.rnd = { frac: () => rnd.frac(), integerInRange: (a, b) => rnd.integerInRange(a, b) };
  game.state.add('s', { create: () => {}, update: () => {} });
  game.state.start('s');
  env.advance(20);
  game.__frame();

  check(typeof ctx.frameSelector.__rf89OrigSetAltFrames === 'function', 'M89 installed fast setAlternateTileFrames');
  check(typeof ctx.Cave2Generator.prototype.__rf89OrigPlaceCave2 === 'function', 'M89 installed fast Cave2Generator.placeTileCaveFunc');
  check(typeof ctx.levelVerification.__rf89OrigIsConnected === 'function', 'M89 installed fast levelVerification.isConnected');

  function allocMap(w, h, fillType) {
    ctx.gs.numTilesX = w; ctx.gs.numTilesY = h;
    ctx.gs.tileMap = Array.from({ length: w }, () =>
      Array.from({ length: h }, () => ({
        type: fillType, frame: fillType.frame, area: null, object: null,
        character: null, item: null, cloud: null, isClosed: false, isSolidWall: false, color: null,
      }))
    );
  }

  // 4a. Exhaustive 512/512 wallLut + 512/512 pitLut exact match against upstream
  allocMap(3, 3, tileTypes.Wall);
  for (let sig = 0; sig < 512; sig++) {
    for (let j = 0; j < 9; j++) {
      const bx = (j / 3) | 0, by = j % 3;
      const bit = (sig >> j) & 1;
      const tt = (bx === 1 && by === 1) ? tileTypes.Wall : (bit ? tileTypes.Floor : tileTypes.Wall);
      ctx.gs.tileMap[bx][by].type = tt;
      ctx.gs.tileMap[bx][by].frame = tt.frame;
    }
    ctx.gs.tileMap[1][1].frame = tileTypes.Wall.frame;
    ctx.frameSelector.selectWallFrame(1, 1);
    const fastF = ctx.gs.tileMap[1][1].frame;
    ctx.gs.tileMap[1][1].frame = tileTypes.Wall.frame;
    ctx.__rf3.useOrigMatchMask = true;
    ctx.frameSelector.__rf3OrigSelectWall.call(ctx.frameSelector, 1, 1);
    ctx.__rf3.useOrigMatchMask = false;
    const origF = ctx.gs.tileMap[1][1].frame;
    check(fastF === origF, `wallLut sig=${sig} mismatch: fast=${fastF} orig=${origF}`);
  }
  for (let sig = 0; sig < 512; sig++) {
    for (let j = 0; j < 9; j++) {
      const bx = (j / 3) | 0, by = j % 3;
      const bit = (sig >> j) & 1;
      const tt = (bx === 1 && by === 1) ? tileTypes.Pit : (bit ? tileTypes.Floor : tileTypes.Pit);
      ctx.gs.tileMap[bx][by].type = tt;
      ctx.gs.tileMap[bx][by].frame = tt.frame;
    }
    ctx.gs.tileMap[1][1].frame = tileTypes.Pit.frame;
    ctx.frameSelector.selectPitFrame(1, 1);
    const fastP = ctx.gs.tileMap[1][1].frame;
    ctx.gs.tileMap[1][1].frame = tileTypes.Pit.frame;
    ctx.__rf3.useOrigMatchMask = true;
    ctx.frameSelector.__rf3OrigSelectPit.call(ctx.frameSelector, 1, 1);
    ctx.__rf3.useOrigMatchMask = false;
    const origP = ctx.gs.tileMap[1][1].frame;
    check(fastP === origP, `pitLut sig=${sig} mismatch: fast=${fastP} orig=${origP}`);
  }

  // 4b. setAlternateTileFrames & setWaterTileFrames exact parity (including PRNG state!)
  function seedRichMap() {
    const rr = makeSeededRnd(7777);
    const palette = [tileTypes.Wall, tileTypes.CaveWall, tileTypes.Floor, tileTypes.CaveFloor,
      tileTypes.Pit, tileTypes.CavePit, tileTypes.Bridge, tileTypes.HalfWall, tileTypes.Water, tileTypes.Lava];
    allocMap(12, 12, tileTypes.Floor);
    for (let x = 0; x < 12; x++) for (let y = 0; y < 12; y++) {
      const tt = palette[rr.integerInRange(0, palette.length - 1)];
      ctx.gs.tileMap[x][y].type = tt;
      ctx.gs.tileMap[x][y].frame = tt.frame;
      if (tt === tileTypes.Wall && (x + y) % 5 === 0) {
        ctx.gs.tileMap[x][y].object = { type: { name: 'Torch' }, sprite: { frame: 0 }, isPassable: () => true };
      }
    }
  }
  const snapFrames = () => ctx.gs.tileMap.map(c => c.map(t => [t.frame, t.object ? t.object.sprite.frame : -1]));
  seedRichMap(); rnd = makeSeededRnd(4242);
  ctx.frameSelector.setAlternateTileFrames();
  const altFast = snapFrames(), altFastRng = rnd.state();
  seedRichMap(); rnd = makeSeededRnd(4242);
  ctx.frameSelector.__rf89OrigSetAltFrames.call(ctx.frameSelector);
  const altOrig = snapFrames(), altOrigRng = rnd.state();
  check(JSON.stringify(altFast) === JSON.stringify(altOrig) && altFastRng === altOrigRng,
    'setAlternateTileFrames exact frame + object + PRNG parity');

  seedRichMap(); ctx.frameSelector.setWaterTileFrames();
  const watFast = snapFrames();
  seedRichMap(); ctx.frameSelector.__rf89OrigSetWater.call(ctx.frameSelector);
  const watOrig = snapFrames();
  check(JSON.stringify(watFast) === JSON.stringify(watOrig), 'setWaterTileFrames exact frame parity');

  // 4c. Cave2Generator.prototype.placeTileCaveFunc exact tile-by-tile & PRNG parity across 4 seeds
  const masks = [
    [[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0]],
    [[1,1,0,0],[1,1,0,0],[0,0,0,0],[0,0,0,0]],
  ];
  for (let si = 0; si < 4; si++) {
    const seed = 9001 + si * 137;
    const mask = masks[si % 2];
    const tmask = (si % 2 === 1)
      ? Array.from({ length: 16 }, (_, x) => Array.from({ length: 16 }, (_, y) => (x >= 6 && x <= 9 && y >= 6 && y <= 9) ? 1 : 0))
      : null;
    allocMap(16, 16, tileTypes.Floor); rnd = makeSeededRnd(seed);
    const okFast = ctx.cave2Generator.placeTileCaveFunc({ x: 0, y: 0 }, { x: 16, y: 16 }, tileTypes.CaveWall, mask, tmask);
    const mapFast = ctx.gs.tileMap.map(c => c.map(t => t.type.name));
    const rngFast = rnd.state();

    allocMap(16, 16, tileTypes.Floor); rnd = makeSeededRnd(seed);
    const okOrig = ctx.Cave2Generator.prototype.__rf89OrigPlaceCave2.call(
      ctx.cave2Generator, { x: 0, y: 0 }, { x: 16, y: 16 }, tileTypes.CaveWall, mask, tmask);
    const mapOrig = ctx.gs.tileMap.map(c => c.map(t => t.type.name));
    const rngOrig = rnd.state();

    check(okFast === okOrig && rngFast === rngOrig && JSON.stringify(mapFast) === JSON.stringify(mapOrig),
      `Cave2Generator.placeTileCaveFunc exact parity seed=${seed} (okFast=${okFast}, okOrig=${okOrig})`);
  }

  // 4d. BaseGenerator.trimWalls & cleanAreaTiles exact parity
  function seedWallMap() {
    const rr = makeSeededRnd(5151);
    const caveArea = { type: 'Cave' }, roomArea = { type: 'Room' };
    allocMap(12, 12, tileTypes.Wall);
    for (let x = 1; x < 11; x++) for (let y = 1; y < 11; y++) {
      const tt = rr.frac() < 0.4 ? tileTypes.Wall : tileTypes.Floor;
      ctx.gs.tileMap[x][y].type = tt;
      ctx.gs.tileMap[x][y].frame = tt.frame;
      ctx.gs.tileMap[x][y].area = (x < 6) ? caveArea : roomArea;
      ctx.gs.tileMap[x][y].isSolidWall = (x === 1 && y === 1);
    }
  }
  seedWallMap(); ctx.cave2Generator.trimWalls(); ctx.cave2Generator.cleanAreaTiles();
  const twFast = ctx.gs.tileMap.map(c => c.map(t => t.type.name));
  seedWallMap();
  ctx.BaseGenerator.prototype.__rf89OrigTrimWalls.call(ctx.cave2Generator);
  ctx.BaseGenerator.prototype.__rf89OrigCleanArea.call(ctx.cave2Generator);
  const twOrig = ctx.gs.tileMap.map(c => c.map(t => t.type.name));
  check(JSON.stringify(twFast) === JSON.stringify(twOrig), 'trimWalls + cleanAreaTiles exact parity');

  // 4e. getWideOpenIndexInBox & getOpenIndexInBox exact parity
  seedWallMap(); rnd = makeSeededRnd(333);
  const woFast = ctx.gs.getWideOpenIndexInBox(0, 0, 12, 12), woFastR = rnd.state();
  seedWallMap(); rnd = makeSeededRnd(333);
  const woOrig = ctx.gs.__rf54OrigWideOpenInBox.call(ctx.gs, 0, 0, 12, 12), woOrigR = rnd.state();
  check(JSON.stringify(woFast) === JSON.stringify(woOrig) && woFastR === woOrigR,
    'getWideOpenIndexInBox exact result & PRNG parity');

  // 4f. levelVerification.isConnected (connected + disconnected + dropWalls + color '#ff0000')
  function seedConnMap(bridge) {
    allocMap(10, 10, tileTypes.Wall);
    for (let x = 1; x <= 3; x++) for (let y = 1; y <= 3; y++) ctx.gs.setTileType({ x, y }, tileTypes.Floor);
    for (let x = 6; x <= 8; x++) for (let y = 1; y <= 3; y++) ctx.gs.setTileType({ x, y }, tileTypes.Floor);
    ctx.gs.dropWallList = bridge ? [[{ x: 4, y: 2 }, { x: 5, y: 2 }]] : [];
  }
  for (const bridge of [true, false]) {
    seedConnMap(bridge); rnd = makeSeededRnd(888);
    const cFast = ctx.levelVerification.isConnected(), cFastR = rnd.state();
    const colFast = ctx.gs.tileMap.map(c => c.map(t => t.color));
    seedConnMap(bridge); rnd = makeSeededRnd(888);
    const cOrig = ctx.levelVerification.__rf89OrigIsConnected.call(ctx.levelVerification), cOrigR = rnd.state();
    const colOrig = ctx.gs.tileMap.map(c => c.map(t => t.color));
    check(cFast === cOrig && cFastR === cOrigR && JSON.stringify(colFast) === JSON.stringify(colOrig),
      `levelVerification.isConnected parity (bridge=${bridge})`);
  }

  // 4g. gs.trimDoors, gs.placeWallDressing, gs.trimHazards exact parity
  function seedDoorHazardMap() {
    allocMap(10, 10, tileTypes.Wall);
    ctx.gs.createdObjs = []; ctx.gs.destroyedObjs = [];
    for (let x = 1; x < 9; x++) for (let y = 2; y < 8; y++) ctx.gs.setTileType({ x, y }, tileTypes.Floor);
    // Horizontal short hall doors at (3,3) and (5,3) around (4,3)
    ctx.gs.createObject({ x: 3, y: 3 }, 'Door');
    ctx.gs.createObject({ x: 5, y: 3 }, 'Door');
    // Freestanding door at (7,5)
    ctx.gs.createObject({ x: 7, y: 5 }, 'Door');
    // Lava adjacent to CaveWall and isolated Lava
    ctx.gs.setTileType({ x: 1, y: 1 }, tileTypes.CaveWall);
    ctx.gs.setTileType({ x: 1, y: 2 }, tileTypes.Lava);
    ctx.gs.setTileType({ x: 6, y: 6 }, tileTypes.Lava);
    ctx.gs.setTileType({ x: 4, y: 6 }, tileTypes.Lava);
    ctx.gs.setTileType({ x: 4, y: 7 }, tileTypes.Lava);
  }
  seedDoorHazardMap(); rnd = makeSeededRnd(999);
  ctx.gs.trimDoors(); ctx.gs.trimHazards(); ctx.gs.placeWallDressing();
  const dhFast = {
    types: ctx.gs.tileMap.map(c => c.map(t => t.type.name)),
    created: ctx.gs.createdObjs.slice(),
    destroyed: ctx.gs.destroyedObjs.slice(),
    rng: rnd.state(),
  };
  seedDoorHazardMap(); rnd = makeSeededRnd(999);
  ctx.gs.__rf89OrigTrimDoors.call(ctx.gs);
  ctx.gs.__rf89OrigTrimHazards.call(ctx.gs);
  ctx.gs.__rf89OrigWallDressing.call(ctx.gs);
  const dhOrig = {
    types: ctx.gs.tileMap.map(c => c.map(t => t.type.name)),
    created: ctx.gs.createdObjs.slice(),
    destroyed: ctx.gs.destroyedObjs.slice(),
    rng: rnd.state(),
  };
  check(JSON.stringify(dhFast) === JSON.stringify(dhOrig),
    'trimDoors + trimHazards + placeWallDressing exact parity');

  // M90: gs.getIndexInFlood re-entrancy guard (predicate invokes getIndexInFlood recursively)
  allocMap(10, 10, tileTypes.Floor);
  let innerCounts = 0;
  const outer = ctx.gs.getIndexInFlood({ x: 5, y: 5 }, (ti) => {
    if (ti.x === 6 && ti.y === 5) {
      const inner = ctx.gs.getIndexInFlood({ x: 2, y: 2 }, (ti2) => ti2.x >= 2 && ti2.x <= 3 && ti2.y >= 2 && ti2.y <= 3, 2, false);
      innerCounts = inner.length;
    }
    return Math.abs(ti.x - 5) <= 2 && Math.abs(ti.y - 5) <= 2;
  }, 2, false);
  const outerRef = ctx.gs.getIndexInFlood({ x: 5, y: 5 }, (ti) => Math.abs(ti.x - 5) <= 2 && Math.abs(ti.y - 5) <= 2, 2, false);
  check(innerCounts === 4, 're-entrant inner getIndexInFlood returns exact 4 tiles (got ' + innerCounts + ')');
  check(outer.length === outerRef.length, 're-entrant outer getIndexInFlood unaffected by nested call (' + outer.length + ' vs ' + outerRef.length + ')');
}

// ============================================================================
// 5. M90: Non-looping AnimationManager dt-immunity (Shock frame 1638 never skipped/expired)
// ============================================================================
{
  const env = makeEnv();
  const { ctx } = env;
  const game = new ctx.Phaser.Game(1280, 720, 2, '');
  game.cache.addSpriteSheet('Tileset', 88, 20, 20);
  for (const dtMs of [1, 4, 8, 16.67, 33.3, 50, 100, 250]) {
    const sp = game.add.sprite(0, 0, 'Tileset');
    sp.animations.add('Explode', [1637, 1638, 1639, 1640, 1641], 10);
    sp.play('Explode');
    let hit1638 = false, hitAtTick = -1;
    let life = 20;
    for (let tick = 0; tick < 20 && life > 0; tick++) {
      if (sp.frame === 1638 && !hit1638) { hit1638 = true; hitAtTick = tick; }
      life -= 1;
      if (sp.frame >= 1641 || life <= 0) break;
      sp.animations.update(dtMs);
    }
    check(hit1638 && hitAtTick > 0 && hitAtTick < 15,
      'Shock Explode visits frame 1638 reliably at dt=' + dtMs + 'ms (tick=' + hitAtTick + ')');
  }
}

// ============================================================================
// 6. M91: MainMenu "退出" & UIGameMenu.onDesktopClicked native quit wiring
// ============================================================================
{
  let quitCalls = 0, beginCalls = 0;
  const order = [];
  const env = makeEnv();
  const { ctx } = env;
  ctx.__rf3.quit = () => { quitCalls++; order.push('quit'); };
  const origBegin = ctx.__rf3.begin;
  ctx.__rf3.begin = (...a) => { beginCalls++; return origBegin(...a); };
  const game = new ctx.Phaser.Game(1280, 720, 2, '');
  ctx.game = game;
  ctx.gs = {
    calculateLoS: () => {},
    updateTileMapSprites: () => {},
    saveGlobalData: () => { order.push('saveGlobal'); },
    saveLevel: () => { order.push('saveLevel'); },
    pc: { save: () => { order.push('pcSave'); } },
  };
  vm.runInContext(`
    function MainMenu() {
      this.group = game.add.group();
      this.exitButton = { group: game.add.group(), button: game.add.button(0, 0, null, this.onExitClicked, this, 1, 0, 0, 0) };
    }
    MainMenu.prototype.open = function () { this.group.visible = true; };
    MainMenu.prototype.onExitClicked = function () { gs.saveGlobalData(); };
    function UIGameMenu() {
      this.group = game.add.group();
      this.desktopButton = { group: game.add.group(), button: game.add.button(0, 0, null, this.onDesktopClicked, this, 1, 0, 0, 0) };
    }
    UIGameMenu.prototype.open = function () { this.group.visible = true; };
    UIGameMenu.prototype.onDesktopClicked = function () { gs.saveLevel(); gs.pc.save(); gs.saveGlobalData(); };
  `, ctx);
  game.state.add('q', {
    create: () => {
      // Construct BEFORE installPerfPatches runs (which runs in timersTick at end of __frame)
      // to prove rebinding works on pre-existing instances too!
      ctx.gs.mainMenu = new ctx.MainMenu();
      ctx.gs.gameMenu = new ctx.UIGameMenu();
    },
    update: () => {},
  });
  game.state.start('q');
  env.advance(20);
  game.__frame();
  check(ctx.MainMenu.prototype.__rf91NativeQuit === true, 'M91 wrapped MainMenu.prototype.onExitClicked');
  check(ctx.UIGameMenu.prototype.__rf91NativeQuit === true, 'M91 wrapped UIGameMenu.prototype.onDesktopClicked');

  // Touch drag-off cancel release (isOver === false) must NOT save or quit
  ctx.gs.mainMenu.exitButton.button.events.onInputUp.dispatch(ctx.gs.mainMenu.exitButton.button, {}, false);
  check(quitCalls === 0 && order.length === 0, 'drag-off cancel release on 退出 does not save or quit');

  // Opt-out flag preserves save without calling native quit
  ctx.window.__rf3DisableNativeQuit = true;
  ctx.gs.mainMenu.exitButton.button.events.onInputUp.dispatch(ctx.gs.mainMenu.exitButton.button, {}, true);
  check(quitCalls === 0 && order.join(',') === 'saveGlobal', '__rf3DisableNativeQuit saves without quitting');
  ctx.window.__rf3DisableNativeQuit = false;
  order.length = 0;

  // Real click (isOver === true) on pre-bound exitButton saves GlobalData FIRST, then calls __rf3.quit()
  ctx.gs.mainMenu.exitButton.button.events.onInputUp.dispatch(ctx.gs.mainMenu.exitButton.button, {}, true);
  check(quitCalls === 1 && order.join(',') === 'saveGlobal,quit', 'clicking 退出 saves GlobalData then calls __rf3.quit()');

  // Subsequent __frame() skips rendering once __rf91QuitRequested is set
  const b0 = beginCalls;
  game.__frame();
  check(beginCalls === b0, 'frame loop skips rendering after quit requested');

  // UIGameMenu.onDesktopClicked saves level+pc+global then quits
  ctx.window.__rf91QuitRequested = false;
  order.length = 0;
  ctx.gs.gameMenu.desktopButton.button.events.onInputUp.dispatch(ctx.gs.gameMenu.desktopButton.button, {}, true);
  check(quitCalls === 2 && order.join(',') === 'saveLevel,pcSave,saveGlobal,quit', 'onDesktopClicked saves all then calls __rf3.quit()');

  // Even if saveGlobalData throws, finally still calls __rf3.quit() so user is never trapped
  ctx.window.__rf91QuitRequested = false;
  ctx.gs.saveGlobalData = () => { throw new Error('disk full'); };
  let threw = false;
  try { ctx.gs.mainMenu.onExitClicked(); } catch (e) { threw = true; }
  check(threw && quitCalls === 3, 'storage error during exit still invokes __rf3.quit()');
}

// ============================================================================
// 7. M92: Shoulder buttons R (DownStairs) / L (UpStairs), copy, & MainMenu credit
// ============================================================================
{
  const env = makeEnv();
  const { ctx } = env;
  const zhCatSrc = fs.readFileSync(path.join(ROOT, 'port/runtime/js/zh83_catalog.js'), 'utf8');
  vm.runInContext(zhCatSrc, ctx, { filename: 'zh83_catalog.js' });
  const game = new ctx.Phaser.Game(1280, 720, 2, '');
  ctx.game = game;
  let heldMask = 0, pressedMask = 0, releasedMask = 0;
  ctx.__rf3.input_flags = (k) => (k === 0 ? heldMask : k === 1 ? pressedMask : k === 2 ? releasedMask : 0);

  let standingOn = null;
  let zoneLineUses = 0;
  let qPressed = 0, wPressed = 0, sPressed = 0, escPressed = 0;
  let restCalls = 0, stopExploreCalls = 0, visibleNpcs = 0;
  const popups = [];
  const pcObj = {
    isAlive: true,
    isExploring: false,
    tileIndex: { x: 5, y: 5 },
    isReadyForInput: () => true,
    stopExploring: () => { pcObj.isExploring = false; stopExploreCalls++; },
    useZoneLine: () => { zoneLineUses++; },
    rest: () => { restCalls++; },
    popUpText: (t) => { popups.push(t); },
  };
  ctx.gs = {
    globalState: 'GAME_STATE',
    state: 'GAME_STATE',
    activeCharacter: pcObj,
    calculateLoS: () => {},
    updateTileMapSprites: () => {},
    numVisibleNPCs: () => visibleNpcs,
    pc: pcObj,
    getObj: (ti, type) => (standingOn === type ? { type: { name: type } } : null),
  };
  vm.runInContext(`
    function MainMenuBase() {
      this.group = game.add.group();
      this.creditsText = game.add.text(4, SCREEN_HEIGHT, '汉化: Jeason1997\\n程序及美术: Justin Wang', { font: '14px sans' });
    }
    MainMenuBase.prototype.open = function () { this.group.visible = true; };
    function MainMenu() { this.group = game.add.group(); }
    MainMenu.prototype.open = function () { this.group.visible = true; };
  `, ctx);
  game.state.add('m92', {
    create: () => {
      ctx.gs.mainMenuBase = new ctx.MainMenuBase();
      ctx.gs.mainMenu = new ctx.MainMenu();
      game.input.keyboard.addKey(ctx.Phaser.Keyboard.Q).onDown.add(() => { qPressed++; });
      game.input.keyboard.addKey(ctx.Phaser.Keyboard.W).onDown.add(() => { wPressed++; });
      game.input.keyboard.addKey(ctx.Phaser.Keyboard.S).onDown.add(() => { sPressed++; });
      game.input.keyboard.addKey(ctx.Phaser.Keyboard.ESC).onDown.add(() => { escPressed++; });
    },
    update: () => {},
  });
  game.state.start('m92');
  env.advance(20);
  game.__frame();
  ctx.gs.mainMenuBase.open();
  ctx.gs.mainMenuBase.open(); // idempotent check

  // MainMenuBase credit line prepended once right above "汉化: Jeason1997"
  const cred = ctx.gs.mainMenuBase.creditsText.text;
  check(cred.startsWith('PSVita移植：凯友mrp下载\n汉化: Jeason1997'), 'creditsText prepends PSVita移植：凯友mrp下载 above 汉化');
  check(cred.split('PSVita移植：凯友mrp下载').length === 2, 'creditsText prepends idempotently');

  // Helper to press a pad bit for one frame then release
  function pressBit(bit) {
    heldMask = bit; pressedMask = bit; releasedMask = 0; game.__frame();
    heldMask = 0; pressedMask = 0; releasedMask = bit; game.__frame();
    releasedMask = 0;
  }

  // M93 on open floor: L -> Q (quick attack), R -> W (swap weapon), START -> ESC (game menu), no stairs
  standingOn = null;
  pressBit(256);
  check(zoneLineUses === 0 && qPressed === 1 && wPressed === 0, 'L on open floor triggers Q (quick weapon attack)');
  pressBit(512);
  check(zoneLineUses === 0 && qPressed === 1 && wPressed === 1, 'R on open floor triggers W (swap weapon)');
  pressBit(1024);
  check(escPressed === 1, 'START triggers ESC (open game menu)');

  // M93 SELECT: direct quick rest when safe (stops exploring first), warns when enemy visible, no-op in menu
  pcObj.isExploring = true; visibleNpcs = 0;
  pressBit(2048);
  check(restCalls === 1 && stopExploreCalls === 1 && !pcObj.isExploring && sPressed === 0,
    'SELECT on open floor stops exploring and triggers pc.rest() once (no legacy S)');
  visibleNpcs = 2;
  pressBit(2048);
  check(restCalls === 1 && popups[popups.length - 1] === '附近有敌人!',
    'SELECT with visible enemy warns 附近有敌人! without calling pc.rest()');
  visibleNpcs = 0;
  heldMask = 2048; pressedMask = 2048; releasedMask = 0; game.__frame();
  heldMask = 2048; pressedMask = 0; releasedMask = 0; game.__frame();
  heldMask = 0; pressedMask = 0; releasedMask = 2048; game.__frame();
  check(restCalls === 2, 'holding SELECT triggers rest once until released');
  ctx.gs.state = 'GAME_MENU_STATE';
  pressBit(2048);
  check(restCalls === 2, 'SELECT does not trigger rest while in a menu');
  ctx.gs.state = 'GAME_STATE';

  // On DownStairs: L still triggers Q (quick attack), R descends (useZoneLine) WITHOUT triggering W (swap weapon)
  standingOn = 'DownStairs';
  pressBit(256);
  check(zoneLineUses === 0 && qPressed === 2, 'L on DownStairs keeps Q quick attack and does not descend');
  pressBit(512);
  check(zoneLineUses === 1 && wPressed === 1, 'R on DownStairs descends without triggering W swap weapon');

  // On UpStairs: R still triggers W (swap weapon), L ascends (useZoneLine) WITHOUT triggering Q (quick attack)
  standingOn = 'UpStairs';
  pressBit(512);
  check(zoneLineUses === 1 && wPressed === 2, 'R on UpStairs keeps W swap weapon and does not ascend');
  pressBit(256);
  check(zoneLineUses === 2 && qPressed === 2, 'L on UpStairs ascends without triggering Q quick attack');

  // Holding R on DownStairs across multiple frames triggers descend once and never leaks W
  standingOn = 'DownStairs';
  heldMask = 512; pressedMask = 512; releasedMask = 0; game.__frame();
  heldMask = 512; pressedMask = 0; releasedMask = 0; game.__frame();
  heldMask = 0; pressedMask = 0; releasedMask = 512; game.__frame();
  check(zoneLineUses === 3 && wPressed === 2, 'holding R on DownStairs descends once and never triggers W');

  // M66 Help rows & zh83_catalog stairs translations reflect M92/M93 bindings
  const rows = ctx.window.__rf66Rows || [];
  const rowL = rows.find(r => r[1] === 'L'), rowR = rows.find(r => r[1] === 'R');
  const rowSel = rows.find(r => r[1] === 'SELECT'), rowStart = rows.find(r => r[1] === 'START');
  check(rowL && rowL[2].includes('快速武器攻击') && rowL[2].includes('上楼梯'), 'Help row L mentions 快速武器攻击 and 上楼梯');
  check(rowR && rowR[2].includes('切换武器') && rowR[2].includes('下楼梯'), 'Help row R mentions 切换武器 and 下楼梯');
  check(rowSel && rowSel[2].includes('快速休息'), 'Help row SELECT mentions 快速休息');
  check(rowStart && rowStart[2].includes('游戏菜单'), 'Help row START mentions 游戏菜单');
  check(ctx.rf83Catalog83('下楼梯\n快捷键: >\n发现楼梯后也可以按 > 自动走到楼梯处并下楼').includes('快捷键: R'),
    'HUD down-stairs tooltip translates > to R');
  check(ctx.rf83Catalog83('上楼梯\n快捷键: <\n发现楼梯后也可以按 < 自动走到楼梯处并上楼').includes('快捷键: L'),
    'HUD up-stairs tooltip translates < to L');
  const stairsHelp = ctx.rf83Catalog83('你发现了通往地牢更深处的一段楼梯。\n使用 < 或 > 键下楼或单击界面上的按钮。');
  check(stairsHelp.includes('按 R 下一层') && stairsHelp.includes('按 L 上一层'),
    'stairs tutorial dialog translates < / > to R / L');
}

// ============================================================================
// 8. M94: Auto-explore completion stairs prompt (DownStairs, UpStairs, Cancel)
// ============================================================================
{
  const env = makeEnv();
  const { ctx } = env;
  ctx.__rf3.disableExploreFast = true;
  const game = new ctx.Phaser.Game(1280, 720, 2, '');
  ctx.game = game;
  let visibleNpcs = 0, unexploredLeft = false, findUnexploredTile = null;
  let openedDialogs = [], clickedArgs = [], popups = [];
  let objects = [];
  vm.runInContext(`
    function PlayerCharacter() {
      this.isAlive = true;
      this.isExploring = false;
      this.tileIndex = { x: 2, y: 2 };
    }
    PlayerCharacter.prototype.stopExploring = function () { this.isExploring = false; };
    PlayerCharacter.prototype.popUpText = function (t) { __m94Pop(t); };
    PlayerCharacter.prototype.clickTileIndex = function (ti, expOnly, fast) { __m94Click(ti, expOnly, fast); };
    PlayerCharacter.prototype.startExploring = function () {
      if (gs.activeCharacter !== this || gs.state !== 'GAME_STATE') return;
      if (gs.numVisibleNPCs() === 0) {
        var ti = gs.findUnexploredTileIndex(this.tileIndex);
        if (ti) { this.clickTileIndex(ti, false, true); this.isExploring = true; }
        else if (gs.unexploredTilesRemaining()) { this.popUpText('部分探索'); this.stopExploring(); }
        else { this.popUpText('全部探索完毕'); this.stopExploring(); }
      } else { this.popUpText('附近有敌人!'); this.stopExploring(); }
    };
  `, ctx);
  ctx.__m94Pop = (t) => popups.push(t);
  ctx.__m94Click = (ti, expOnly, fast) => clickedArgs.push({ x: ti.x, y: ti.y, expOnly, fast });
  const pc = new ctx.PlayerCharacter();
  ctx.gs = {
    globalState: 'GAME_STATE',
    state: 'GAME_STATE',
    activeCharacter: pc,
    pc,
    calculateLoS: () => {},
    updateTileMapSprites: () => {},
    numVisibleNPCs: () => visibleNpcs,
    findUnexploredTileIndex: () => findUnexploredTile,
    unexploredTilesRemaining: () => unexploredLeft,
    get objectList() { return objects; },
    getTile: (ti) => ({ explored: !ti._unexplored }),
    dialogMenu: {
      open: (dlg) => { openedDialogs.push(dlg); ctx.gs.state = 'DIALOG_MENU_STATE'; },
      close: () => { ctx.gs.state = 'GAME_STATE'; },
    },
  };
  game.state.add('m94', { create: () => {}, update: () => {} });
  game.state.start('m94');
  env.advance(20);
  game.__frame(); // triggers installPerfPatches()
  ctx.gs.getTile = (ti) => ({ explored: !ti._unexplored });

  // Case 1: Floor 1 (only DownStairs) -> prompt asks whether to go to next-floor stairs, [下一层, 取消]
  objects = [{ isAlive: true, isSealed: false, type: { name: 'DownStairs' }, tileIndex: { x: 10, y: 12 } }];
  pc.startExploring();
  check(openedDialogs.length === 1 && ctx.gs.state === 'DIALOG_MENU_STATE', 'Floor 1 opens dialog on 100% explored');
  let d = openedDialogs[0][0];
  check(d.text === '当前地图已经全部探索完毕，是否前往下一层楼梯处？', 'Floor 1 exact prompt text');
  check(d.responses.map(r => r.text).join(',') === '下一层,取消', 'Floor 1 responses are [下一层, 取消]');
  check(!d.responses[1].func && d.responses[1].nextLine === 'exit', 'Cancel response has no side-effect func (Circle-safe)');
  // Selecting 下一层 walks to DownStairs with exploredOnly=true, fastMove=true
  ctx.gs.dialogMenu.close();
  d.responses[0].func();
  check(clickedArgs.length === 1 && clickedArgs[0].x === 10 && clickedArgs[0].y === 12 &&
    clickedArgs[0].expOnly === true && clickedArgs[0].fast === true,
    'Selecting 下一层 calls clickTileIndex(downStairs, true, true)');

  // Case 2: Floor 2 (both DownStairs & UpStairs, plus 2 DownStairs preferring nearer unsealed)
  openedDialogs = []; clickedArgs = [];
  objects = [
    { isAlive: true, isSealed: true,  type: { name: 'DownStairs' }, tileIndex: { x: 3, y: 3 } },
    { isAlive: true, isSealed: false, type: { name: 'DownStairs' }, tileIndex: { x: 14, y: 8 } },
    { isAlive: true, isSealed: false, type: { name: 'DownStairs' }, tileIndex: { x: 30, y: 30 } },
    { isAlive: true, isSealed: false, type: { name: 'UpStairs' },   tileIndex: { x: 4, y: 6 } },
  ];
  pc.startExploring();
  check(openedDialogs.length === 1, 'Floor 2 opens dialog on 100% explored');
  d = openedDialogs[0][0];
  check(d.text === '当前地图已经全部探索完毕，请选择前往哪里？', 'Floor 2 exact prompt text with UpStairs');
  check(d.responses.map(r => r.text).join(',') === '下一层,上一层,取消', 'Floor 2 responses are [下一层, 上一层, 取消]');
  ctx.gs.dialogMenu.close();
  d.responses[0].func();
  check(clickedArgs.length === 1 && clickedArgs[0].x === 14 && clickedArgs[0].y === 8,
    '下一层 selects nearest unsealed DownStairs');
  d.responses[1].func();
  check(clickedArgs.length === 2 && clickedArgs[1].x === 4 && clickedArgs[1].y === 6,
    '上一层 walks to UpStairs');

  // Case 3: Branch bottom (only UpStairs, no DownStairs) -> [上一层, 取消]
  openedDialogs = []; clickedArgs = [];
  objects = [{ isAlive: true, isSealed: false, type: { name: 'UpStairs' }, tileIndex: { x: 7, y: 9 } }];
  pc.startExploring();
  d = openedDialogs[0][0];
  check(d.text === '当前地图已经全部探索完毕，请选择前往哪里？', 'UpStairs-only floor prompt text');
  check(d.responses.map(r => r.text).join(',') === '上一层,取消', 'UpStairs-only responses are [上一层, 取消]');
  ctx.gs.dialogMenu.close();

  // Case 4: Already standing on stairs -> selecting that stairs does not waste a turn calling clickTileIndex
  pc.tileIndex = { x: 7, y: 9 };
  d.responses[0].func();
  check(clickedArgs.length === 0, 'already standing on target stairs does not call clickTileIndex');
  pc.tileIndex = { x: 2, y: 2 };

  // Case 5: Partial explore / visible enemy / still exploring / no stairs -> no dialog
  openedDialogs = [];
  unexploredLeft = true; pc.startExploring();
  unexploredLeft = false; visibleNpcs = 1; pc.startExploring();
  visibleNpcs = 0; findUnexploredTile = { x: 5, y: 5 }; pc.startExploring();
  pc.stopExploring(); findUnexploredTile = null; objects = []; pc.startExploring();
  check(openedDialogs.length === 0, 'no dialog on partial explore, visible enemies, active exploring, or stairless floor');
}

// ============================================================================
// SECTION 9: M95 P1 + P2 + P3 Parity & Regression Verification
// ============================================================================
{
  const levelIoSrc = fs.readFileSync(path.join(ROOT, 'src/level/level-io.js'), 'utf8');
  const levelGenSrc = fs.readFileSync(path.join(ROOT, 'src/level/level-generate.js'), 'utf8');
  const levelDressSrc = fs.readFileSync(path.join(ROOT, 'src/level/level-dressing.js'), 'utf8');
  const npcCtrlSrc = fs.readFileSync(path.join(ROOT, 'src/character/npc-controller.js'), 'utf8');
  const npcSrc = fs.readFileSync(path.join(ROOT, 'src/character/npc.js'), 'utf8');
  const charSrc = fs.readFileSync(path.join(ROOT, 'src/character/character.js'), 'utf8');
  const charStatsSrc = fs.readFileSync(path.join(ROOT, 'src/character/character-stats.js'), 'utf8');

  // --- 9A: Zero-alloc gs.saveLevel byte-identical JSON + loadRandomMapAsBackground reuse + MainMenu cache ---
  {
    const bootCalls = [];
    const store = Object.create(null);
    const env = makeEnv({
      TILE_SIZE: 40,
      HUD_START_X: 950,
      SCREEN_WIDTH: 1280,
      SCREEN_HEIGHT: 720,
      NUM_DAMAGE_TEXT_SPRITES: 6,
      MAX_AGRO_RANGE: 8,
      __rf3UseOrigUTMS: true,
      FACTION: { PLAYER: 0, HOSTILE: 1, NEUTRAL: 2, DESTRUCTABLE: 3 },
    });
    const { ctx } = env;
    ctx.__rf3.storage_keys = () => Object.keys(store);
    ctx.__rf3.storage_get = (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null);
    ctx.__rf3.storage_set = (k, v) => { if (v === null || v === undefined) delete store[k]; else store[k] = String(v); };
    ctx.__rf3.boot_present = (msg, force) => { bootCalls.push({ msg, force: !!force }); return bootCalls.length; };
    ctx.__rf3.text_bounds = (s, px) => [String(s).length * (px * 0.5), px + 4];
    ctx.__rf3.view_scale = () => 0.75;
    const game = new ctx.Phaser.Game(1280, 720, ctx.Phaser.AUTO, 'game');

    const floorType = { name: 'Floor', passable: true, isPit: false, frame: 300 };
    const wallType = { name: 'Wall', passable: false, isPit: false, frame: 100 };
    let genLevelCalls = 0;
    ctx.levelController = { toData: () => ({ flagA: 1, timers: [2, 3] }) };
    ctx.MainMenu = function () {
      this.group = { visible: false };
      this.continueGameButton = { group: { visible: false, y: 0 } };
      this.newGameButton = { group: { y: 0 } };
      this.recordsButton = { group: { y: 0 } };
      this.optionsButton = { group: { y: 0 } };
      this.exitButton = { group: { y: 0 } };
    };
    ctx.MainMenu.prototype.open = function () {
      ctx.gs.state = 'MAIN_MENU_STATE';
      if (store.PlayerData !== undefined) {
        this.saveData = JSON.parse(store.PlayerData);
        this.continueGameButton.group.visible = true;
      } else {
        this.continueGameButton.group.visible = false;
      }
      this.group.visible = true;
    };
    ctx.HUD = function () {
      this.group = { x: 0, y: 0 };
      this.chatLogTitle = { x: 960, y: 500, _px: 18, _stroke: 4, _lineSpacing: 0, style: { font: '18px f', strokeThickness: 4 }, scale: { x: 1, y: 1 }, setText(v) { this.text = v; } };
      this.chatLogText = { x: 960, y: 526, _px: 16, _stroke: 4, _lineSpacing: 0, style: { font: '16px f', strokeThickness: 4 }, scale: { x: 1, y: 1 }, setText(v) { this.text = v; } };
      this.menuButton = { visible: true, exists: true, x: 1220, y: 600, width: 40, height: 40 };
      this.characterMenuButton = { visible: true, exists: true, x: 1220, y: 642, width: 40, height: 40 };
      this.exploreButton = { visible: true, exists: true, x: 1220, y: 684, width: 40, height: 40 };
      this.downStairsButton = { visible: false, exists: true, x: 1178, y: 684, width: 40, height: 40 };
      this.upStairsButton = { visible: false, exists: true, x: 1136, y: 684, width: 40, height: 40 };
      this.descCalls = 0;
    };
    ctx.HUD.prototype.refreshChatLog = function () {};
    ctx.HUD.prototype.getTileDescUnderCursor = function () {
      this.descCalls++;
      return '地形#' + this.descCalls + '\n普通石板地面';
    };
    ctx.HUD.prototype.getDescUnderPointer = function () {
      return this.getTileDescUnderCursor();
    };

    ctx.gs = {
      numTilesX: 8, numTilesY: 8,
      zoneName: 'TheUpperDungeon', zoneLevel: 1,
      turn: 42,
      state: 'GAME_STATE', globalState: 'GAME_STATE',
      staticLevelName: undefined,
      levelTriggers: ['T1'],
      debugProperties: {},
      tileTypes: { Floor: floorType, Wall: wallType },
      tileMap: null,
      characterList: [],
      floorItemList: [
        { isAlive: true, toData: () => ({ typeName: 'GoldCoin', amount: 15, tileIndex: { x: 2, y: 3 } }) },
        { isAlive: false, toData: () => ({ typeName: 'DeadItem' }) },
      ],
      dropWallList: [{ x: 4, y: 4 }],
      particleList: [],
      damageTextSprites: Array.from({ length: 6 }, () => ({ life: 0, isAlive: false, visible: false, x: 0, y: 0 })),
      pc: { tileIndex: { x: 2, y: 2 }, isExploring: false, statusEffects: { list: [] } },
      getTile: () => null,
      getAllNPCs: () => [{ toData: () => ({ id: 7, typeName: 'Rat', currentHp: 8, tileIndex: { x: 3, y: 3 } }) }],
      updateTileMapSprites: () => {},
      changeLevel: function (zn, zl) { this.zoneName = zn; this.zoneLevel = zl; return true; },
      loadRandomMapAsBackground: function () { genLevelCalls++; },
      saveLevel: null,
      updateParticles: function () {},
      initPopUpText: function (t) { t.life = 70; t.isAlive = true; t.visible = true; },
      updateDamageText: function () {},
    };
    vm.runInContext(levelIoSrc, ctx);
    game.state.add('s9a', { create: () => {}, update: () => {} });
    game.state.start('s9a');
    env.advance(20);
    game.__frame();

    // Cold boot (!tileMap) must call original loadRandomMapAsBackground
    ctx.gs.loadRandomMapAsBackground();
    check(genLevelCalls === 1, 'M95 cold-boot loadRandomMapAsBackground runs original generator');

    // Populate 8x8 tileMap with varied flags, objects, closed tiles, and stale pc reference
    ctx.gs.tileMap = Array.from({ length: 8 }, (_, x) =>
      Array.from({ length: 8 }, (_, y) => {
        const border = (x === 0 || y === 0 || x === 7 || y === 7);
        return {
          type: border ? wallType : floorType,
          frame: border ? 100 : (300 + ((x + y) % 4)),
          explored: (x + y) % 2 === 0,
          visible: false,
          isClosed: (x === 3 && y === 4),
          triggerGroup: (x === 5 && y === 2) ? 3 : 0,
          object: (x === 2 && y === 5) ? { isPassable: () => true, type: { name: 'Chest' }, toData: () => ({ frame: 912, isOpen: false }) } : null,
          character: (x === 2 && y === 2) ? ctx.gs.pc : null,
          item: null,
          cloud: null,
        };
      })
    );

    // Compare fast saveLevel vs original saveLevel byte-for-byte!
    ctx.__rf3DisableM95Opt = true;
    ctx.gs.saveLevel();
    const origSaved = store.TheUpperDungeon1;
    delete store.TheUpperDungeon1;
    ctx.__rf3DisableM95Opt = false;
    ctx.gs.saveLevel();
    const fastSaved = store.TheUpperDungeon1;
    check(fastSaved === origSaved, 'M95 zero-alloc saveLevel produces byte-for-byte identical JSON (with undefined staticLevelName)');

    ctx.gs.staticLevelName = 'TheUpperDungeon-Vault1';
    ctx.__rf3DisableM95Opt = true;
    ctx.gs.saveLevel();
    const origSaved2 = store.TheUpperDungeon1;
    ctx.__rf3DisableM95Opt = false;
    ctx.gs.saveLevel();
    const fastSaved2 = store.TheUpperDungeon1;
    check(fastSaved2 === origSaved2, 'M95 zero-alloc saveLevel produces byte-for-byte identical JSON (with string staticLevelName)');

    // Return-to-Main-Menu background reuse: 0 generateLevel calls, clears isClosed & stale pc.character, explores all
    ctx.gs.loadRandomMapAsBackground();
    check(genLevelCalls === 1, 'M95 return-to-menu reuses existing tileMap with 0 generateLevel calls');
    check(ctx.gs.tileMap[2][2].character === null && ctx.gs.tileMap[3][4].isClosed === false &&
          ctx.gs.tileMap[4][5].explored === true && ctx.gs.tileMap[4][5].visible === true,
          'M95 reused background clears stale pc ref + isClosed and marks tiles explored+visible');
    check(ctx.gs.debugProperties.useLighting === false && ctx.gs.debugProperties.mapVisible === true,
          'M95 reused background preserves MainMenu debugProperties contract');

    // Broken map (< 2 open tiles) falls back to original generator safely
    for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) ctx.gs.tileMap[x][y].type = wallType;
    ctx.gs.loadRandomMapAsBackground();
    check(genLevelCalls === 2, 'M95 falls back to original generator if <2 interior open tiles exist');

    // MainMenu.open PlayerData parse cache
    let parseCalls = 0;
    const origParse = ctx.JSON.parse;
    ctx.JSON.parse = function (s) { parseCalls++; return origParse(s); };
    ctx.localStorage.setItem('PlayerData', JSON.stringify({ level: 5, race: 'Human', characterClass: 'Warrior', zoneName: 'TheUpperDungeon', zoneLevel: 3 }));
    const mm = new ctx.MainMenu();
    mm.open();
    mm.open();
    mm.open();
    check(parseCalls === 1 && mm.saveData.level === 5 && mm.continueGameButton.group.visible === true,
          'M95 MainMenu.open caches unchanged PlayerData JSON.parse across opens');
    ctx.localStorage.setItem('PlayerData', JSON.stringify({ level: 6, race: 'Human', characterClass: 'Warrior', zoneName: 'TheUpperDungeon', zoneLevel: 4 }));
    mm.open();
    check(parseCalls === 2 && mm.saveData.level === 6, 'M95 MainMenu.open re-parses when PlayerData changes');
    ctx.localStorage.removeItem('PlayerData');
    mm.open();
    check(mm.continueGameButton.group.visible === false, 'M95 MainMenu.open hides Continue when PlayerData removed');
    ctx.JSON.parse = origParse;

    // P2: refresh74 stationary-pointer freeze during Auto-Explore + obstacle & stop invalidation
    const hud = new ctx.HUD();
    ctx.gs.state = 'GAME_STATE';
    game.input.activePointer.x = 300;
    game.input.activePointer.y = 300;
    ctx.gs.pc.isExploring = true;
    hud.refreshChatLog(); // initial populate (descCalls = 1)
    check(hud.descCalls === 1, 'initial Auto-Explore refreshChatLog populates layout');
    for (let f = 0; f < 10; f++) {
      game.camera.x += 40;
      hud.refreshChatLog();
    }
    check(hud.descCalls === 1, 'stationary world pointer during Auto-Explore skips getDescUnderPointer & rewrap');
    hud.downStairsButton.visible = true; // stairs button appears -> must re-wrap immediately!
    hud.refreshChatLog();
    check(hud.descCalls === 2, 'stairs button visibility change refreshes wrap immediately during Auto-Explore');
    hud.refreshChatLog();
    check(hud.descCalls === 2, 're-freezes once new stairs button obstacle is cached');
    game.input.activePointer.x = 320; // pointer moved -> immediate refresh!
    hud.refreshChatLog();
    check(hud.descCalls === 3, 'moving pointer refreshes immediately during Auto-Explore');
    ctx.gs.pc.isExploring = false; // Auto-Explore stops -> immediate live refresh!
    hud.refreshChatLog();
    check(hud.descCalls === 4, 'stopping Auto-Explore unfreezes refreshChatLog immediately');

    // P2: updateParticles order-preserving compaction & idle updateDamageText
    const order = [];
    ctx.gs.particleList = [
      { isAlive: false, update: () => order.push('dead0') },
      { isAlive: true, update: () => order.push('p1') },
      { isAlive: false, update: () => order.push('dead2') },
      { isAlive: true, update: () => order.push('p3') },
    ];
    ctx.gs.updateParticles();
    check(ctx.gs.particleList.length === 2 && order.join(',') === 'p1,p3',
          'M95 updateParticles compacts dead particles and preserves update order');
    ctx.gs.initPopUpText(ctx.gs.damageTextSprites[0]);
    ctx.gs.damageTextSprites[0].life = 1;
    ctx.gs.updateDamageText(); // life 1 -> 0 (still alive until next tick clears isAlive)
    ctx.gs.updateDamageText(); // life 0 -> isAlive=false, visible=false, _rf95HasLivePopups=false
    check(ctx.gs.damageTextSprites[0].isAlive === false && ctx.gs.damageTextSprites[0].visible === false,
          'M95 updateDamageText expires popup cleanly before entering idle fast-skip');

    // P3: Floor transition boot_present prompt
    ctx.__rf3BootUI = true;
    ctx.__rf59BootDone = true;
    ctx.gs.globalState = 'GAME_STATE';
    ctx.gs.zoneName = 'TheUpperDungeon';
    ctx.gs.zoneLevel = 1;
    bootCalls.length = 0;
    ctx.gs.changeLevel('TheUpperDungeon', 2);
    check(bootCalls.length === 2 && bootCalls[0].msg === '正在进入下一层...' && bootCalls[1].msg === null,
          'M95 changeLevel presents 正在进入下一层... and clears on completion');
    bootCalls.length = 0;
    ctx.gs.changeLevel('TheUpperDungeon', 1);
    check(bootCalls.length === 2 && bootCalls[0].msg === '正在进入上一层...' && bootCalls[1].msg === null,
          'M95 changeLevel presents 正在进入上一层... on ascend');
    bootCalls.length = 0;
    ctx.gs.changeLevel('TheOrcFortress', 1);
    check(bootCalls.length === 2 && bootCalls[0].msg === '正在加载地图...' && bootCalls[1].msg === null,
          'M95 changeLevel presents 正在加载地图... on cross-zone transition');
  }

  // --- 9B: Exact RNG & State Parity of Dormant NPC Fast-Paths ---
  {
    function runNpcSim(disableM95) {
      const env = makeEnv({
        TILE_SIZE: 40, SCALE_FACTOR: 2,
        MAX_AGRO_RANGE: 8, SHOUT_RANGE: 6, NPC_UNAGRO_TIME: 10, LOS_DISTANCE: 10,
        RANDOM_MOVE_PERCENT: 0.2, KITE_RANGE: 3, STRAFE_DODGE_PERCENT: 0.1,
        HP_REGEN_TIME: 100, MP_REGEN_TIME: 100,
        CRITICAL_PERCENT: 0.1, MAX_RAGE: 5, RAGE_DECREASE_TURNS: 5,
        MAX_DEFENSE: 20, CHARACTER_SIZE: { SMALL: 0, MEDIUM: 1, LARGE: 2 },
        CRIT_MULTIPLIER: 1.5, MOVE_TIME: [150, 100, 75], RAGE_POINT_PERCENT: 0.1,
        MAX_EVASION_PERCENT: 0.8, EVASION_PERCENT_PER_POINT: 0.05,
        CRIT_PERCENT_PER_STEALTH: 0.05, RESISTANCE_MULTIPLIER: 0.1,
        MAX_REFLECTION_PERCENT: 0.8, REFLECTION_PERCENT_PER_POINT: 0.05,
        PLAYER_INITIAL_HP: 30, PLAYER_INITIAL_MP: 10, PLAYER_INITIAL_MAX_FOOD: 100,
        PLAYER_HP_PER_LEVEL: 4, PLAYER_MP_PER_LEVEL: 2,
        RANGE_MULTIPLIER_PER_SKILL: 0.05, SPELL_MULTIPLIER_PER_SKILL: 0.05,
        STEALTH_PER_SKILL: 1, SAVE_AMMO_PER_SKILL: 0.02, HP_PER_SKILL: 4, MP_PER_SKILL: 2,
        FONT_NAME: 'f', DROP_GOLD_PERCENT: 0.5, ELITE_RING_FRAME: 1,
        FACTION: { PLAYER: 0, HOSTILE: 1, NEUTRAL: 2, DESTRUCTABLE: 3 },
        MAX_ABILITIES: 4, INVENTORY_SIZE: 12,
        CHARACTER_HEALTH_FONT: {}, CHARACTER_STATUS_FONT: {},
        ASSERT_EQUAL: (a, b, m) => { if (a !== b) throw new Error(m); },
      });
      const { ctx } = env;
      const rnd = makeSeededRnd(95095);
      let rngCalls = 0;
      ctx.__rf3DisableM95Opt = disableM95;
      const game = new ctx.Phaser.Game(1280, 720, ctx.Phaser.AUTO, 'game');
      game.rnd = {
        frac: () => { rngCalls++; return rnd.frac(); },
        integerInRange: (a, b) => { rngCalls++; return rnd.integerInRange(a, b); },
      };
      ctx.util = {
        frac: () => game.rnd.frac(),
        randInt: (a, b) => game.rnd.integerInRange(a, b),
        randElem: (arr) => arr[0],
        distance: (a, b) => Math.hypot(a.x - b.x, a.y - b.y),
        toPosition: (ti) => ({ x: ti.x * 40 + 20, y: ti.y * 40 + 20 }),
      };
      ctx.StatusEffects = function () {
        this.list = [];
        this.onUpdateTurn = () => {};
        this.onUpdateStats = () => {};
        this.onAgroPlayer = () => {};
        this.has = (nm) => this.list.some(e => e.name === nm);
        this.add = (nm) => { if (!this.has(nm)) this.list.push({ name: nm }); };
        this.remove = (nm) => { this.list = this.list.filter(e => e.name !== nm); };
        this.removeAll = () => { this.list = []; };
      };
      ctx.PlayerCharacter = function () {};
      const floorT = { name: 'Floor', passable: true, isPit: false };
      const lavaT = { name: 'Lava', passable: true, isPit: false };
      const tm = Array.from({ length: 30 }, (_, x) =>
        Array.from({ length: 30 }, (_, y) => ({
          type: (x === 25 && y === 25) ? lavaT : floorT,
          visible: false, explored: false, object: null, character: null, cloud: null, item: null,
        }))
      );
      ctx.gs = {
        numTilesX: 30, numTilesY: 30, tileMap: tm,
        turn: 1, characterList: [], objectSpritesGroup: null, characterHUDGroup: null,
        debugProperties: {}, classEffects: {}, religionTypes: {},
        npcTypes: {
          Goblin: {
            name: 'Goblin', level: 2, maxHp: 20, movementSpeed: 1, faction: 1, frame: 10, size: 1,
            protection: 0, evasion: 2, reflection: 0, damageShield: 0,
            resistance: { Fire: 0, Cold: 0, Shock: 0, Toxic: 0 },
          },
          Crate: {
            name: 'Crate', level: 1, maxHp: 10, movementSpeed: 0, faction: 3, frame: 12, size: 1,
            cantMove: true, noRegen: true, protection: 0, evasion: 0, reflection: 0, damageShield: 0,
            resistance: { Fire: 0, Cold: 0, Shock: 0, Toxic: 0 },
          },
        },
        pc: { tileIndex: { x: 2, y: 2 }, stealth: 2, isMarked: false, canSeeCharacter: () => false },
        createSprite: () => ({ anchor: { setTo: () => {} }, scale: { setTo: () => {} }, position: { x: 0, y: 0 }, crop: () => {} }),
        createText: () => ({ visible: false, setText: () => {}, setStyle: () => {} }),
        centerText: () => {},
        inArray: (e, a) => a.indexOf(e) !== -1,
        getTile: (a, b) => { const x = typeof a === 'number' ? a : a.x, y = typeof a === 'number' ? b : a.y; return tm[x][y]; },
        getChar: (a, b) => { const t = ctx.gs.getTile(a, b); return t ? t.character : null; },
        getObj: () => null,
        getCloud: () => null,
        isInBounds: (a, b) => { const x = typeof a === 'number' ? a : a.x, y = typeof a === 'number' ? b : a.y; return x >= 0 && y >= 0 && x < 30 && y < 30; },
        isPassable: (a, b) => { const t = ctx.gs.getTile(a, b); return !!(t && t.type.passable && !t.character); },
        isRayClear: () => false,
        isIndexUncoveredLiquid: (ti) => ctx.gs.getTile(ti).type.name === 'Lava',
        npcMaxHp: (lvl) => lvl * 10,
        updateTileMapSprites: () => {},
      };
      vm.runInContext(charSrc, ctx);
      vm.runInContext(npcSrc, ctx);
      vm.runInContext(charStatsSrc, ctx);
      vm.runInContext(npcCtrlSrc, ctx);

      function makeTestNpc(x, y, typeName, opts = {}) {
        const n = Object.create(ctx.NPC.prototype);
        n.type = ctx.gs.npcTypes[typeName];
        n.name = n.type.name;
        n.isAlive = true;
        n.isAgroed = !!opts.isAgroed;
        n.isAsleep = !!opts.isAsleep;
        n.isHidden = !!opts.isHidden;
        n.isWandering = !!opts.isWandering;
        n.isStunned = 0;
        n.faction = n.type.faction;
        n.level = n.type.level;
        n.maxMp = 10;
        n.baseStrength = 10; n.baseDexterity = 10; n.baseIntelligence = 10;
        n.skills = { SpellCasting: 0, Melee: 0, Range: 0, Stealth: 0 };
        n.resistance = { Fire: 0, Cold: 0, Shock: 0, Toxic: 0 };
        n.statusEffects = new ctx.StatusEffects();
        n.abilities = {
          list: [{ coolDown: 4, isOn: false, type: { coolDown: 5 } }, null],
          updateTurn() { for (const a of this.list) if (a && a.coolDown > 0) a.coolDown--; },
        };
        n.getActiveSummonList = () => [];
        n.summonIDList = [];
        n.summonerID = null;
        n.poisonDamage = opts.poison || 0;
        n.hpRegenTimer = 0;
        n.unagroTimer = 0;
        n.waitTime = 0;
        n.actionQueue = [];
        n.tileIndex = { x, y };
        n.body = { state: 'WAITING', tileIndex: n.tileIndex, position: { x: x * 40 + 20, y: y * 40 + 20 }, snapToTileIndex(ti) { n.tileIndex = { x: ti.x, y: ti.y }; } };
        n.endTurn = function (wt) { this.waitTime = wt; };
        n.takeDamage = function (dmg) { this.currentHp = Math.max(1, this.currentHp - dmg); };
        n.getWanderIndex = () => ({ x, y });
        n.moveTo = function () { this.endTurn(this.moveTime); };
        n.getNearestHostile = () => ctx.gs.pc;
        n.shout = () => {};
        n.canMove = () => !n.type.cantMove;
        tm[x][y].character = n;
        n.updateStats();
        n.currentHp = Math.max(1, n.maxHp - 3);
        return n;
      }

      game.state.add('s9b', { create: () => {}, update: () => {} });
      game.state.start('s9b');
      env.advance(20);
      game.__frame();

      const npcs = [
        makeTestNpc(20, 20, 'Goblin', { isAsleep: true }),       // distant sleeping hostile
        makeTestNpc(22, 18, 'Goblin', { isWandering: false }),   // distant stationary awake hostile
        makeTestNpc(24, 15, 'Goblin', { isHidden: true }),       // distant hidden hostile
        makeTestNpc(18, 22, 'Goblin', { isWandering: true }),    // distant wandering hostile (must still wander!)
        makeTestNpc(21, 21, 'Goblin', { poison: 4 }),            // poisoned hostile (must tick poison!)
        makeTestNpc(25, 25, 'Goblin', { isAsleep: true }),       // hostile on Lava (must take lava damage!)
        makeTestNpc(19, 19, 'Crate', {}),                        // distant destructible crate (0 RNG calls!)
        makeTestNpc(5, 5, 'Goblin', { isAsleep: false }),        // near hostile inside MAX_AGRO_RANGE
      ];

      for (let turn = 0; turn < 25; turn++) {
        for (const n of npcs) {
          n.updateTurn();
          n.chooseAction();
        }
      }
      return {
        rngCalls,
        rngState: rnd.state(),
        snap: npcs.map(n => ({
          hp: n.currentHp, maxHp: n.maxHp, regenT: n.hpRegenTimer,
          cd0: n.abilities.list[0].coolDown, poison: n.poisonDamage,
          wt: n.waitTime, se: n.statusEffects.list.map(e => e.name).join(','),
        })),
      };
    }

    const ref = runNpcSim(true);
    const opt = runNpcSim(false);
    check(opt.rngCalls === ref.rngCalls && opt.rngState === ref.rngState,
          `M95 dormant NPC fast-paths preserve 100% RNG state & call count (${opt.rngCalls} === ${ref.rngCalls})`);
    check(JSON.stringify(opt.snap) === JSON.stringify(ref.snap),
          'M95 dormant NPC fast-paths preserve 100% HP regen, cooldowns, poison, lava, and status effects');
  }

  // --- 9C: Exact Tile, Frame & RNG Parity of P3 Generator Fast-Paths ---
  {
    function runGenParity(disableM95) {
      const env = makeEnv({ NUM_TILES_X: 24, NUM_TILES_Y: 24 });
      const { ctx } = env;
      const rnd = makeSeededRnd(20261207);
      let rngCalls = 0;
      ctx.__rf3DisableM95Opt = disableM95;
      const game = new ctx.Phaser.Game(1280, 720, ctx.Phaser.AUTO, 'game');
      const tileTypes = {
        Wall: { name: 'Wall', passable: false, isPit: false, frame: 100 },
        CaveWall: { name: 'CaveWall', passable: false, isPit: false, frame: 200 },
        Floor: { name: 'Floor', passable: true, isPit: false, frame: 300 },
        CaveFloor: { name: 'CaveFloor', passable: true, isPit: false, frame: 400 },
        Pit: { name: 'Pit', passable: true, isPit: true, frame: 500 },
        CavePit: { name: 'CavePit', passable: true, isPit: true, frame: 600 },
        Water: { name: 'Water', passable: true, isPit: false, frame: 1280 },
        Lava: { name: 'Lava', passable: true, isPit: false, frame: 1380 },
        ToxicWaste: { name: 'ToxicWaste', passable: true, isPit: false, frame: 1480 },
      };
      ctx.game.rnd = {
        frac: () => { rngCalls++; return rnd.frac(); },
        integerInRange: (a, b) => { rngCalls++; return rnd.integerInRange(a, b); },
      };
      ctx.util = {
        frac: () => ctx.game.rnd.frac(),
        randInt: (a, b) => ctx.game.rnd.integerInRange(a, b),
        isInBox: (ti, box) => ti.x >= box.startX && ti.y >= box.startY && ti.x < box.endX && ti.y < box.endY,
        getBoundingBox: (list) => {
          let minX = 24, minY = 24, maxX = 0, maxY = 0;
          for (const p of list) {
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
          }
          return ctx.gs.createBox(minX, minY, maxX + 1, maxY + 1);
        },
      };
      const destroyedObjs = [];
      ctx.gs = {
        numTilesX: 24, numTilesY: 24,
        tileTypes,
        tileMap: [],
        dropWallList: [],
        tilesetList: Object.values(tileTypes).map(t => ({ base: t.frame })),
        createBox: (sx, sy, ex, ey) => ({ startX: sx, startY: sy, endX: ex, endY: ey, width: ex - sx, height: ey - sy }),
        zoneType: () => ({
          tileFrames: {
            Wall: { base: 100 }, CaveWall: { base: 200 }, Floor: { base: 300 },
            CaveFloor: { base: 400 }, Pit: { base: 500 }, CavePit: { base: 600 },
            Water: { base: 1280 }, Lava: { base: 1380 },
          },
        }),
        inArray: (e, a) => a.indexOf(e) !== -1,
        vectorEqual: (a, b) => a.x === b.x && a.y === b.y,
        isInBounds: (a, b) => { const x = typeof a === 'number' ? a : a.x, y = typeof a === 'number' ? b : a.y; return x >= 0 && y >= 0 && x < 24 && y < 24; },
        getTile: (a, b) => { const x = typeof a === 'number' ? a : a.x, y = typeof a === 'number' ? b : a.y; return ctx.gs.isInBounds(x, y) ? ctx.gs.tileMap[x][y] : null; },
        getObj: (a, b, c) => {
          const x = typeof a === 'number' ? a : a.x, y = typeof a === 'number' ? b : a.y, p = typeof a === 'number' ? c : b;
          const t = ctx.gs.getTile(x, y), o = t ? t.object : null;
          if (!o) return null;
          if (!p) return o;
          return typeof p === 'function' ? (p(o) ? o : null) : (o.type.name === p ? o : null);
        },
        destroyObject: (obj) => {
          destroyedObjs.push(obj.id);
          ctx.gs.tileMap[obj.tileIndex.x][obj.tileIndex.y].object = null;
        },
        isIndexOpen: (a, b) => {
          const t = ctx.gs.getTile(a, b);
          if (!t || !t.type.passable || t.type.isPit || t.isClosed || t.object || t.character || t.item) return false;
          return t.type.name !== 'Water' && t.type.name !== 'Lava' && t.type.name !== 'ToxicWaste';
        },
        setTileType: (idx, tt) => { const t = ctx.gs.tileMap[idx.x][idx.y]; t.type = tt; t.frame = tt.frame; },
        getAllIndex: () => { const out = []; for (let x = 0; x < 24; x++) for (let y = 0; y < 24; y++) out.push({ x, y }); return out; },
        getIndexInBox: (box) => {
          const out = [];
          for (let x = box.startX; x < box.endX; x++) for (let y = box.startY; y < box.endY; y++) if (ctx.gs.isInBounds(x, y)) out.push({ x, y });
          return out;
        },
        getIndexListCardinalAdjacent: (ti) => {
          const out = [];
          for (const [dx, dy] of [[-1, 0], [0, -1], [0, 1], [1, 0]]) if (ctx.gs.isInBounds(ti.x + dx, ti.y + dy)) out.push({ x: ti.x + dx, y: ti.y + dy });
          return out;
        },
        getIndexInFlood: (start, fn) => {
          const vis = new Set([start.x * 24 + start.y]);
          const q = [{ x: start.x, y: start.y }];
          for (let h = 0; h < q.length; h++) {
            const cur = q[h];
            for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
              const nx = cur.x + dx, ny = cur.y + dy, k = nx * 24 + ny;
              if (ctx.gs.isInBounds(nx, ny) && !vis.has(k) && fn({ x: nx, y: ny })) { vis.add(k); q.push({ x: nx, y: ny }); }
            }
          }
          return q;
        },
        updateTileMapSprites: () => {},
      };
      vm.runInContext(frameSelectorSrc, ctx);
      vm.runInContext(genBaseSrc, ctx);
      vm.runInContext(levelGenSrc, ctx);
      vm.runInContext(levelDressSrc, ctx);

      // Build deterministic 24x24 map with islands, diagonal walls, single/multi pits, lakes, and LongGrass
      ctx.gs.tileMap = Array.from({ length: 24 }, (_, x) =>
        Array.from({ length: 24 }, (_, y) => {
          let tt = tileTypes.Floor;
          if (x === 0 || y === 0 || x === 23 || y === 23) tt = tileTypes.Wall;
          // 5x5 interior Wall island at 3..7, 3..7 (25 tiles -> eligible for replaceIslands!)
          else if (x >= 3 && x <= 7 && y >= 3 && y <= 7) tt = tileTypes.Wall;
          // 5x5 interior CaveWall island at 10..14, 3..7 (25 tiles -> eligible!)
          else if (x >= 10 && x <= 14 && y >= 3 && y <= 7) tt = tileTypes.CaveWall;
          // Diagonal wall pair at (17,4)-(18,5)
          else if ((x === 17 && y === 4) || (x === 18 && y === 5)) tt = tileTypes.Wall;
          // Pit cluster + single pit tendrils at 4..7, 17..20
          else if ((x >= 4 && x <= 6 && y >= 17 && y <= 19) || (x === 7 && y === 18) || (x === 2 && y === 18)) tt = tileTypes.Pit;
          else if ((x >= 10 && x <= 11 && y >= 17 && y <= 18) || (x === 12 && y === 17)) tt = tileTypes.CavePit;
          return {
            type: tt, frame: tt.frame, explored: false, visible: false, isClosed: false,
            object: null, character: null, item: null, cloud: null, area: null,
          };
        })
      );
      ctx.gs.tileMap[15][15].object = { id: 'grass1', tileIndex: { x: 15, y: 15 }, isPassable: () => true, type: { name: 'LongGrass' } };
      ctx.gs.tileMap[16][15].object = { id: 'chest1', tileIndex: { x: 16, y: 15 }, isPassable: () => false, type: { name: 'Chest' } };

      game.state.add('s9c', { create: () => {}, update: () => {} });
      game.state.start('s9c');
      env.advance(20);
      game.__frame(); // installs tile/generator/perf fast-paths

      const gen = new ctx.BaseGenerator();
      gen.replaceIslands(ctx.gs.createBox(0, 0, 24, 24));
      ctx.gs.floodTiletype({ x: 15, y: 14 }, tileTypes.Water, 5);
      ctx.gs.floodTiletype({ x: 19, y: 19 }, tileTypes.Lava, 3);
      ctx.gs.tileMap[15][15].type = tileTypes.Water; // ensure LongGrass on Water gets trimmed
      ctx.gs.trimObjects();
      ctx.gs.trimDiagonalWalls();
      ctx.gs.trimPits();
      ctx.frameSelector.dressFloorBorderTiles();

      const cells = [];
      for (let x = 0; x < 24; x++) {
        for (let y = 0; y < 24; y++) {
          const t = ctx.gs.tileMap[x][y];
          cells.push(`${t.type.name}:${t.frame}:${t.object ? t.object.id : '-'}`);
        }
      }
      return { rngCalls, rngState: rnd.state(), destroyed: destroyedObjs.join(','), cells: cells.join('|') };
    }

    const refG = runGenParity(true);
    const optG = runGenParity(false);
    check(optG.rngCalls === refG.rngCalls && optG.rngState === refG.rngState,
          `M95 generator fast-paths preserve 100% RNG calls & state (${optG.rngCalls} === ${refG.rngCalls})`);
    check(optG.destroyed === refG.destroyed, 'M95 trimObjects destroys exact same objects');
    check(optG.cells === refG.cells, 'M95 floodTiletype(Water/Lava), replaceIslands, trimDiagonalWalls, trimPits & dressFloorBorderTiles match 100% cell-for-cell');
  }
}

// ============================================================================
// 10. M96: Authentic MainMenu Random Background Snapshot (Exterior Black Void +
//     Props), 5,000-Frame MainMenuBase Panning Stability, and __onHostResume96
// ============================================================================
{
  const menuBaseSrc = fs.readFileSync(path.join(ROOT, 'src/menu/menu-base.js'), 'utf8');
  const env = makeEnv({
    TILE_SIZE: 40, SCALE_FACTOR: 2, SCREEN_WIDTH: 1280, SCREEN_HEIGHT: 720,
    NUM_SCREEN_TILES_X: 25, NUM_SCREEN_TILES_Y: 20, ZONE_FADE_TIME: 250,
    SMALL_WHITE_FONT: { font: '14px f', fill: '#fff' },
    LARGE_WHITE_FONT: { font: '16px f', fill: '#fff' },
    HUGE_WHITE_FONT: { font: '20px f', fill: '#fff' },
  });
  const { ctx } = env;
  let floorInvalidated = 0, miniMapRefreshes = 0, utmsCalls = 0, genCalls = 0;
  ctx.__rf3.floor_invalidate = () => { floorInvalidated++; };

  const game = new ctx.Phaser.Game(1280, 720, ctx.Phaser.AUTO, 'game');
  game.cache.addSpriteSheet('MapTileset', 1, 20, 40);
  const rnd = makeSeededRnd(96096);
  ctx.util = {
    randInt: (a, b) => rnd.integerInRange(a, b),
    randElem: (arr) => arr[rnd.integerInRange(0, arr.length - 1)],
    normal: (p0, p1) => {
      const dx = p1.x - p0.x, dy = p1.y - p0.y, d = Math.hypot(dx, dy);
      return { x: dx / d, y: dy / d };
    },
    toPosition: (ti) => ({ x: (ti.x + 0.5) * 40, y: (ti.y + 0.5) * 40 }),
  };

  const caveWall = { name: 'CaveWall', passable: 0, transparent: 0, isPit: 0, frame: 768 };
  const caveFloor = { name: 'CaveFloor', passable: 1, transparent: 1, isPit: 0, frame: 256 };
  const floorType = { name: 'Floor', passable: 1, transparent: 1, isPit: 0, frame: 0 };

  ctx.gs = {
    versionStr: '1.3',
    state: 'MAIN_MENU_STATE',
    musicOn: false,
    numTilesX: 20,
    numTilesY: 20,
    zoneName: 'TheUpperDungeon',
    zoneLevel: 1,
    debugProperties: { menuMap: true },
    tileMap: null,
    objectList: [],
    floorItemList: [],
    projectileList: [],
    cloudList: [],
    characterList: [],
    damageTextSprites: [],
    shadowMaskSprite: { visible: true },
    objectSpritesGroup: game.add.group(),
    floorObjectSpritesGroup: game.add.group(),
    HUD: { miniMap: { refresh: () => { miniMapRefreshes++; } } },
    mainMenu: { update: () => {}, close: () => {} },
    classSelectMenu: { isOpen: () => false, update: () => {}, close: () => {} },
    recordMenu: { isOpen: () => false, update: () => {}, close: () => {} },
    raceSelectMenu: { isOpen: () => false, update: () => {}, close: () => {} },
    optionsMenu: { close: () => {} },
    stopAllMusic: () => {},
    music: { MainMenu: { loopFull: () => {} } },
    objectTypes: {
      WallTorch: { name: 'WallTorch', frame: 1600, isPassable: 0 },
      Door: { name: 'Door', frame: 1620, isPassable: 1 },
      Chest: { name: 'Chest', frame: 1640, isPassable: 0 },
    },
    pc: {
      sprite: { visible: true },
      hpText: { visible: true },
      statusText: { visible: true },
      ringSprite: { visible: true },
    },
    createSprite: (x, y, k, g) => game.add.sprite(x, y, k, 0, g),
    createText: (x, y, s, st, g) => {
      const t = game.add.text(x, y, s, st, g);
      return t;
    },
    vectorEqual: (a, b) => a.x === b.x && a.y === b.y,
    toTileIndex: (p) => ({ x: Math.floor(p.x / 40), y: Math.floor(p.y / 40) }),
    isInBounds: (x, y) => x >= 0 && y >= 0 && x < ctx.gs.numTilesX && y < ctx.gs.numTilesY,
    getTile: function (a, b) {
      const x = typeof a === 'number' ? a : a.x, y = typeof a === 'number' ? b : a.y;
      return this.isInBounds(x, y) ? this.tileMap[x][y] : null;
    },
    isPassable: function (a, b) {
      const t = this.getTile(a, b);
      return !!(t && t.type.passable);
    },
    isIndexOpen: function (a, b) {
      const t = this.getTile(a, b);
      return !!(t && t.type.passable && !t.type.isPit && !t.object && !t.character);
    },
    initiateTileMap: function () {
      this.tileMap = Array.from({ length: this.numTilesX }, (_, x) =>
        Array.from({ length: this.numTilesY }, (_, y) => ({
          type: caveWall, frame: 768, explored: false, visible: false,
          character: null, item: null, effect: null, object: null,
          isClosed: false, cloud: null, triggerGroup: 0, tileIndex: { x, y },
        }))
      );
    },
    createObject: function (ti, typeName, frame) {
      const ot = this.objectTypes[typeName];
      const sp = game.add.sprite((ti.x + 0.5) * 40, (ti.y + 0.5) * 40, 'MapTileset', frame || ot.frame, this.objectSpritesGroup);
      const obj = {
        isAlive: true,
        type: ot,
        tileIndex: { x: ti.x, y: ti.y },
        sprite: sp,
        isOpen: false,
        isPassable: () => !!ot.isPassable,
        isTransparent: () => true,
        destroy() { this.isAlive = false; sp.destroy(); },
      };
      this.objectList.push(obj);
      this.tileMap[ti.x][ti.y].object = obj;
      return obj;
    },
    destroyLevel: function () {
      for (const o of this.objectList) if (o.isAlive) o.destroy();
      this.objectList = [];
      for (let x = 0; x < this.numTilesX; x++) {
        for (let y = 0; y < this.numTilesY; y++) {
          if (this.tileMap && this.tileMap[x] && this.tileMap[x][y]) {
            this.tileMap[x][y].object = null;
            this.tileMap[x][y].character = null;
          }
        }
      }
      this.characterList = [this.pc];
    },
    getOpenIndexInLevel: function () {
      const open = [];
      for (let x = 1; x < this.numTilesX - 1; x++) {
        for (let y = 1; y < this.numTilesY - 1; y++) {
          if (this.isIndexOpen(x, y)) open.push({ x, y });
        }
      }
      return open.length ? ctx.util.randElem(open) : null;
    },
    updateTileMapSprites: () => { utmsCalls++; },
    loadRandomMapAsBackground: function () {
      genCalls++;
      this.zoneName = 'TheUnderGrove';
      this.zoneLevel = 2;
      this.initiateTileMap();
      // Carve interior room at (6..15, 6..15), leaving (0..4, 0..4) as deep uncarved CaveWall void!
      for (let x = 6; x <= 15; x++) {
        for (let y = 6; y <= 15; y++) {
          this.tileMap[x][y].type = caveFloor;
          this.tileMap[x][y].frame = 260 + ((x + y) & 3);
        }
      }
      // Dress 1-tile North boundary wall at y=5, x=6..15
      for (let x = 6; x <= 15; x++) this.tileMap[x][5].frame = 770;
      this.createObject({ x: 8, y: 5 }, 'WallTorch', 1601);
      this.createObject({ x: 6, y: 10 }, 'Door', 1621);
      this.createObject({ x: 12, y: 12 }, 'Chest', 1640);
      // Genuine gs.exploreMap(): exterior void (0..4, 0..4) stays explored = false!
      for (let x = 0; x < 20; x++) {
        for (let y = 0; y < 20; y++) {
          const t = this.tileMap[x][y];
          let adj = false;
          for (let dx = -1; dx <= 1 && !adj; dx++) {
            for (let dy = -1; dy <= 1 && !adj; dy++) {
              if (!dx && !dy) continue;
              const nt = this.getTile(x + dx, y + dy);
              if (nt && nt.type.transparent) adj = true;
            }
          }
          if (t.type.passable || t.object || adj) t.explored = true;
          t.visible = true;
        }
      }
      this.characterList = [this.pc];
      this.pc.sprite.visible = false;
    },
  };
  ctx.gs.characterList = [ctx.gs.pc];

  vm.runInContext(menuBaseSrc, ctx);
  ctx.gs.mainMenuBase = new ctx.MainMenuBase();
  game.state.add('s10', { create: () => {}, update: () => {} });
  game.state.start('s10');
  env.advance(20);
  game.__frame(); // installs M96 MainMenuBase & loadRandomMapAsBackground patches

  // 10A: Cold-boot open captures authentic title-map snapshot
  ctx.gs.mainMenuBase.open();
  check(genCalls === 1, 'M96 cold-boot MainMenuBase.open runs genuine loadRandomMapAsBackground once');
  check(ctx.gs.tileMap[0][0].explored === false && ctx.gs.tileMap[2][2].explored === false &&
        ctx.gs.tileMap[4][4].explored === false,
        'M96 cold-boot exterior void CaveWall blocks keep explored === false (black void)');
  check(ctx.gs.tileMap[8][5].explored === true && ctx.gs.tileMap[10][10].explored === true,
        'M96 cold-boot room floor and 1-tile boundary wall have explored === true');

  // Simulate entering gameplay: destroy title map, overwrite with stripped Floor arena + live pc
  ctx.gs.destroyLevel();
  ctx.gs.zoneName = 'TheIronFortress';
  ctx.gs.zoneLevel = 4;
  for (let x = 0; x < 20; x++) {
    for (let y = 0; y < 20; y++) {
      const t = ctx.gs.tileMap[x][y];
      t.type = (x === 0 || y === 0 || x === 19 || y === 19) ? caveWall : floorType;
      t.frame = t.type.frame;
      t.explored = true;
      t.isClosed = (x === 4 && y === 4);
    }
  }
  ctx.gs.pc.sprite.visible = true;
  ctx.gs.tileMap[10][10].character = ctx.gs.pc;

  // Return to Main Menu from gameplay: MUST restore authentic title-screen map in <1ms with 0 genCalls!
  ctx.gs.destroyLevel();
  ctx.gs.mainMenuBase.open();
  check(genCalls === 1, 'M96 return-to-menu restores cached authentic title map with 0 generateLevel calls');
  check(ctx.gs.zoneName === 'TheUnderGrove' && ctx.gs.zoneLevel === 2,
        'M96 return-to-menu restores genuine title-map zone metadata');
  check(ctx.gs.tileMap[0][0].explored === false && ctx.gs.tileMap[1][1].explored === false &&
        ctx.gs.tileMap[3][3].explored === false && ctx.gs.tileMap[4][4].explored === false,
        'M96 return-to-menu keeps exterior void walls explored === false (NO solid wall blocks!)');
  check(ctx.gs.tileMap[6][5].explored === true && ctx.gs.tileMap[6][5].frame === 770 &&
        ctx.gs.tileMap[10][10].explored === true && ctx.gs.tileMap[10][10].type === caveFloor,
        'M96 return-to-menu restores exact dressed wall & room floor frames');
  check(ctx.gs.objectList.length === 3 &&
        ctx.gs.tileMap[8][5].object && ctx.gs.tileMap[8][5].object.type.name === 'WallTorch' &&
        ctx.gs.tileMap[8][5].object.sprite.frame === 1601 &&
        ctx.gs.tileMap[6][10].object && ctx.gs.tileMap[6][10].object.type.name === 'Door' &&
        ctx.gs.tileMap[12][12].object && ctx.gs.tileMap[12][12].object.type.name === 'Chest',
        'M96 return-to-menu restores decorative dungeon objects (Torch, Door, Chest) with exact frames');
  check(ctx.gs.characterList.length === 1 && ctx.gs.characterList[0] === ctx.gs.pc &&
        ctx.gs.pc.sprite.visible === false && ctx.gs.tileMap[10][10].character === null,
        'M96 return-to-menu preserves characterList=[gs.pc] while hiding pc sprite');

  // 10B: 5,000-frame MainMenuBase panning stress test (steep diagonals, corner starts, 0 out-of-bounds frames!)
  let destChanges = 0;
  let lastDest = `${ctx.gs.mainMenuBase.camDestIndex.x},${ctx.gs.mainMenuBase.camDestIndex.y}`;
  let allInBounds = true, allFinite = true;
  for (let f = 0; f < 5000; f++) {
    ctx.gs.mainMenuBase.update();
    const cp = ctx.gs.mainMenuBase.camPos;
    const cv = ctx.gs.mainMenuBase.camVelocity;
    const cd = ctx.gs.mainMenuBase.camDestIndex;
    if (!cp || !cv || !cd || !Number.isFinite(cp.x) || !Number.isFinite(cp.y) ||
        !Number.isFinite(cv.x) || !Number.isFinite(cv.y)) {
      allFinite = false;
      break;
    }
    if (cp.x < 20 || cp.x > 20 * 40 - 20 || cp.y < 20 || cp.y > 20 * 40 - 20) {
      allInBounds = false;
      break;
    }
    const curDest = `${cd.x},${cd.y}`;
    if (curDest !== lastDest) {
      destChanges++;
      lastDest = curDest;
    }
  }
  check(allFinite, 'M96 MainMenuBase pan has 0 NaN/Infinity values across 5,000 frames');
  check(allInBounds, 'M96 MainMenuBase pan stays strictly inside [20, nx*40-20] across all 5,000 frames (0 black-void frames!)');
  check(destChanges >= 15, `M96 MainMenuBase pan smoothly reaches & transitions across >=15 destinations (got ${destChanges})`);

  // 10C: __onHostResume96 recovers from background/standby in both MAIN_MENU_STATE and GAME_STATE
  ctx.gs.mainMenuBase.camPos = { x: 2500, y: 3800 }; // simulate legacy off-map black screen
  const utmsBefore = utmsCalls, flBefore = floorInvalidated;
  game.__onHostResume96();
  check(ctx.gs.mainMenuBase.camPos.x >= 20 && ctx.gs.mainMenuBase.camPos.x <= 780 &&
        ctx.gs.mainMenuBase.camPos.y >= 20 && ctx.gs.mainMenuBase.camPos.y <= 780,
        'M96 __onHostResume96 snaps MainMenuBase camPos back inside map bounds immediately');
  check(utmsCalls > utmsBefore && floorInvalidated > flBefore,
        'M96 __onHostResume96 invalidates retained floor and forces full updateTileMapSprites');
  ctx.gs.state = 'GAME_STATE';
  game.__onHostResume96();
  check(miniMapRefreshes === 1, 'M96 __onHostResume96 refreshes in-game minimap on resume');

  // Clean teardown check (0 leaked objects on next startGame -> destroyLevel)
  ctx.gs.destroyLevel();
  check(ctx.gs.objectList.length === 0, 'M96 restored background objects tear down cleanly on destroyLevel');
}

console.log(`M89/M90/M91/M92/M93/M94/M95/M96 gameplay perf & parity: ${checks}/${checks} checks passed`);
