import * as THREE from 'three';
import { Events } from './Events.js';
import { Random } from './Random.js';
import { CameraRig } from './CameraRig.js';
import { Picker } from './Picker.js';
import { Input } from './Input.js';
import { World } from '../world/World.js';
import { generateWorld } from '../world/worldgen.js';
import { RenderPipeline } from '../render/RenderPipeline.js';
import { Atmosphere } from '../render/atmosphere/Atmosphere.js';
import { Terrain } from '../render/terrain/Terrain.js';
import { Water } from '../render/water/Water.js';
import { Vegetation } from '../render/nature/Vegetation.js';
import { FloraSim } from '../sim/flora/FloraSim.js';
import { Units } from '../sim/units/Units.js';
import { UnitRenderer } from '../render/units/UnitRenderer.js';
import { Civilization } from '../sim/civ/Civilization.js';
import { BuildingRenderer } from '../render/buildings/BuildingRenderer.js';
import { Disasters } from '../sim/disasters/Disasters.js';
import { Fleet } from '../sim/fleet/Fleet.js';
import { FleetRenderer } from '../render/fleet/FleetRenderer.js';
import { Effects } from '../render/fx/Effects.js';
import { AudioSystem } from '../audio/Audio.js';
import { UI } from '../ui/UI.js';
import { BrushCursor } from '../ui/BrushCursor.js';
import { getPower } from '../powers/registry.js';
import '../powers/index.js';
import { loadLaws, saveLaws, defaultLaws, lawDef } from './laws.js';
import { Ages } from './ages.js';
import { SEASON, SEASONS } from './time.js';
import { IS_TOUCH, worldDims, sizeForPreset } from './params.js';
import { restoreWorld, restoreGame } from './save/snapshot.js';
import { SaveManager } from './save/SaveManager.js';

export const TICK = 1 / 15; // fixed simulation step (game seconds)
export const YEAR_SECONDS = 30; // game seconds per in-world year
export const DAY_SECONDS = 360; // game seconds per full day/night cycle

// The game context handed to every module. Modules keep a reference and read
// whatever they need: game.world, game.scene, game.events, game.env, ...
export class Game {
  constructor(container, params) {
    this.params = params;
    this.container = container;
    this.events = new Events();
    this.rng = new Random(params.seed);
    // square worlds are size x size; the World Map preset is a 2:1 rectangle
    // or a regional map (params.region) with its own dimensions
    const dims = worldDims(params.size, params.preset, params.region);
    this.world = new World(dims.w, dims.h, this.events);
    generateWorld(this.world, params.seed, { preset: params.preset, region: params.region, wrap: params.wrap ?? true });
    // (round 45) a saved world: its grid goes back before anything is built from it
    const snap = params.snapshot || null;
    params.snapshot = null;
    if (snap) restoreWorld(this, snap);

    this.scene = new THREE.Scene();
    this.clock = new THREE.Clock();
    this.time = {
      total: 0, // game seconds simulated
      hour: params.hour ?? 9.5, // 0..24
      day: 1,
      year: 0,
      realTime: 0, // wall-clock seconds since start (for visual animation)
      // Season as a continuous value in [0, 4): integer part indexes
      // SEASONS (Spring, Summer, Autumn, Winter), fraction is progress.
      // Fixed at mid-summer when the 'weatherSeasons' law is off.
      season: 0.5,
      seasonName: 'Spring',
    };
    this.speed = params.speed > 0 ? params.speed : 1;
    this.paused = params.speed === 0;
    // World Laws (src/core/laws.js): player-editable simulation rules.
    this.laws = loadLaws();
    // Round world (docs/ROUND-WORLD.md): kept with the world (URL wrap=0|1), on
    // by default; the World instance carries it for src/world/geo.js
    this.laws.worldWrap = params.wrap ?? !params.region; // (a regional map never wraps)
    this.world.wrapTravel = this.laws.worldWrap;
    this.settings = {
      // ?hour= pins the time of day (screenshots) without touching the law.
      dayNight: this.laws.skyDayNight && params.hour == null,
      autoWeather: this.laws.skyWeather,
      autosave: false,
      // Power saver: caps rendering at 30 fps and asks renderers for lighter
      // work (read game.settings.powerSaver). Default on for touch devices.
      powerSaver: params.power ?? IS_TOUCH,
      fpsCap: 0, // 0 = uncapped (vsync); otherwise frames per second
    };
    // Shared view level-of-detail signal, updated every frame before visual
    // systems run: dist (camera distance), zoom01 (0 closest .. 1 farthest),
    // far (true when the whole map is roughly in view), worldScale (map
    // size relative to the 256 baseline). Renderers use it to drop detail
    // when the player is looking at a large area. A 2:1 map counts as the
    // square that needs the same camera distance to frame (see CameraRig).
    this.view = { dist: 100, zoom01: 0.5, far: false, worldScale: Math.max(dims.w * 0.8, dims.h) / 256 };
    // World Ages (src/core/ages.js): game.age is always defined.
    this.ages = new Ages(this);
    // Shared environment state. Written by the atmosphere module, read by all.
    this.env = {
      sunDir: new THREE.Vector3(0.5, 0.8, 0.3).normalize(), // direction TO the sun
      daylight: 1, // 0 night .. 1 full day
      lamps: 0, // 0 by day .. 1 lamps and windows lit (by the light the land gets)
      sunColor: new THREE.Color(1, 0.96, 0.9),
      weather: { type: params.weather || 'clear', intensity: params.weather ? 1 : 0 },
      wind: { x: 0.8, z: 0.35, strength: 0.35 }, // direction (normalised) and 0..1 strength
      lightning: 0, // flash intensity 0..1 (set by atmosphere / disasters)
    };
    this.brushSize = 4;
    this.activePower = null;
    this.frame = 0;

    this.pipeline = new RenderPipeline(this, container);
    this.cameraRig = new CameraRig(this);
    this.picker = new Picker(this);

    // ---- systems (construction order matters: dependencies first) ----
    this.atmosphere = new Atmosphere(this);
    this.terrain = new Terrain(this);
    this.water = new Water(this);
    this.fx = new Effects(this);
    this.audio = new AudioSystem(this);
    this.vegetation = new Vegetation(this);
    this.flora = new FloraSim(this);
    this.units = new Units(this);
    this.unitRenderer = new UnitRenderer(this);
    this.civ = new Civilization(this);
    this.buildings = new BuildingRenderer(this);
    this.disasters = new Disasters(this);
    this.fleet = new Fleet(this);
    this.fleetRenderer = new FleetRenderer(this);
    this.brushCursor = new BrushCursor(this);
    this.input = new Input(this);
    this.ui = new UI(this);

    this.simSystems = [this.atmosphere, this.flora, this.units, this.civ, this.disasters, this.fleet];
    this.visualSystems = [
      this.atmosphere,
      this.terrain,
      this.water,
      this.vegetation,
      this.unitRenderer,
      this.buildings,
      this.fleetRenderer,
      this.fx,
      this.brushCursor,
      this.audio,
      this.ui,
    ];
    this.allSystems = [...new Set([...this.simSystems, ...this.visualSystems])];
    this._acc = 0;

    const cam = params.cam;
    if (cam && cam.length >= 3) this.cameraRig.set(cam[0], cam[1], cam[2], cam[3] || 0, cam[4]);
    else this.cameraRig.set(this.world.w / 2, this.world.h / 2, this.cameraRig.maxDist * 0.62, 0);

    addEventListener('resize', () => this.resize());
    this.world.flushDirty();
    // a saved world takes its saved realms, people and craft; a new one is seeded
    if (snap) restoreGame(this, snap);
    else {
      this.civ.seedInitial?.(params.civs);
      this.units.seedInitial?.();
    }
    this.loadedFrom = snap ? { ...snap.summary, thumb: undefined, timing: snap.timing } : null;
    this.saves = new SaveManager(this);
  }

  resize() {
    const w = innerWidth,
      h = innerHeight;
    this.pipeline.resize(w, h);
    this.cameraRig.resize(w, h);
    for (const s of this.allSystems) s.resize?.(w, h);
  }

  // ---- controls ---------------------------------------------------------
  setSpeed(s) {
    this.speed = s;
    this.paused = false;
    this.events.emit('speed', { speed: this.speed, paused: this.paused });
  }
  setPaused(p) {
    this.paused = p;
    this.events.emit('speed', { speed: this.speed, paused: this.paused });
  }
  setBrushSize(n) {
    const p = this.activePower;
    const min = p?.brush?.min ?? 1,
      max = p?.brush?.max ?? 30;
    this.brushSize = Math.max(min, Math.min(max, Math.round(n)));
    this.events.emit('brush', { size: this.brushSize });
  }
  setLaw(key, value) {
    const def = lawDef(key);
    if (!def) return;
    if (def.type === 'bool') value = !!value;
    else {
      const n = Number(value);
      value = Math.min(def.max, Math.max(def.min, Number.isFinite(n) ? n : def.default));
    }
    this.laws[key] = value;
    if (key === 'skyDayNight') this.settings.dayNight = value && this.params.hour == null;
    if (key === 'skyWeather') this.settings.autoWeather = value;
    if (key === 'worldWrap') this._setWrap(value);
    saveLaws(this.laws);
    this.events.emit('laws', { key, value });
  }
  resetLaws() {
    Object.assign(this.laws, defaultLaws());
    if (this.params.region) this.laws.worldWrap = false; // a regional map never wraps
    this.settings.dayNight = this.laws.skyDayNight;
    this.settings.autoWeather = this.laws.skyWeather;
    this._setWrap(this.laws.worldWrap);
    saveLaws(this.laws);
    this.events.emit('laws', { key: null, value: null });
  }
  setAge(id) {
    this.ages.begin(id);
  }
  // Round world on or off for this world; the address keeps it (wrap=0) so a
  // reload grows the same world with the same seam.
  _setWrap(on) {
    this.world.wrapTravel = !!on;
    this.params.wrap = !!on;
    if (this.world.meta?.preset !== 'earth' || this.params.region) return;
    try {
      const q = new URLSearchParams(location.search);
      if (on) q.delete('wrap');
      else q.set('wrap', '0');
      const s = q.toString();
      history.replaceState(history.state, '', location.pathname + (s ? '?' + s : '') + location.hash);
    } catch {
      /* no address bar (tests) */
    }
  }
  setPowerSaver(on) {
    this.settings.powerSaver = !!on;
    this.events.emit('powersaver', { on: this.settings.powerSaver });
  }

  selectPower(p) {
    if (typeof p === 'string') p = getPower(p);
    if (this.activePower === p) return;
    this.activePower?.onDeselect?.(this);
    this.activePower = p || null;
    if (p?.brush) this.brushSize = Math.max(p.brush.min ?? 1, Math.min(p.brush.max ?? 30, p.brush.size ?? this.brushSize));
    p?.onSelect?.(this);
    this.events.emit('power:select', { power: this.activePower });
    this.events.emit('brush', { size: this.brushSize });
  }
  applyPower(p, ctx) {
    if (typeof p === 'string') p = getPower(p);
    if (!p) return;
    try {
      p.apply(this, ctx);
    } catch (err) {
      console.error(`[power ${p.id}]`, err);
    }
    this.events.emit('power:apply', { power: p, ...ctx });
  }
  // Script helper: apply a power at a tile (used by tooling / tests).
  usePower(id, tx, ty, radius = null) {
    const p = getPower(id);
    if (!p) throw new Error('unknown power ' + id);
    this.applyPower(p, { x: tx + 0.5, z: ty + 0.5, tx, ty, radius: radius ?? p.brush?.size ?? 0, dt: 0.1, first: true, button: 0, shift: false, strength: 1 });
    this.world.flushDirty();
  }
  notify(text, kind = 'info', pos = null) {
    this.events.emit('notify', { text, kind, x: pos?.x, z: pos?.z, time: this.time.total });
  }
  focus(x, z, dist = null) {
    this.cameraRig.goal.x = x;
    this.cameraRig.goal.z = z;
    if (dist) this.cameraRig.goal.dist = dist;
  }

  regenerate(seed = Math.floor(Math.random() * 1e9), preset = this.params.preset, civs = this.params.civs) {
    // The world's dimensions are fixed at construction: a preset that needs a
    // different shape (the 2:1 World Map vs. square maps) reloads the page.
    // (a World Map region stays while the preset does; another preset drops it)
    const region = preset === this.params.preset ? this.params.region || null : null;
    const want = worldDims(sizeForPreset(this.params.size, this.params.preset, preset), preset, region);
    if (want.w !== this.world.w || want.h !== this.world.h || region !== (this.params.region || null)) return this._reloadWorld(seed, preset, civs, want.size, region);
    this.params.seed = seed;
    this.params.preset = preset;
    this.rng = new Random(seed);
    generateWorld(this.world, seed, { preset, region, wrap: this.laws.worldWrap !== false });
    this.ages.reset();
    for (const s of this.allSystems) s.reset?.();
    this.world.flushDirty();
    this.events.emit('world:regenerated', {});
    this.civ.seedInitial?.(civs);
    this.units.seedInitial?.();
  }

  _reloadWorld(seed, preset, civs, size, region = null) {
    const q = new URLSearchParams(location.search);
    q.set('seed', seed);
    q.set('preset', preset);
    if (region) {
      q.set('region', region);
      q.delete('size');
    } else {
      q.set('size', size);
      q.delete('region');
    }
    // the default of three starting villages scales with the map; keep it implicit
    if (civs != null && civs !== 3) q.set('civs', civs);
    else q.delete('civs');
    for (const k of ['cam', 'hour', 'ff']) q.delete(k);
    // from the title screen, come back to it; otherwise straight into the world
    if (this.ui?.title?.active) q.delete('title');
    else q.set('title', '0');
    this._reloading = true;
    location.search = q.toString();
  }

  // ---- loop -------------------------------------------------------------
  tick(step) {
    this.time.total += step;
    this.time.year = this.time.total / YEAR_SECONDS;
    if (this.settings.dayNight) {
      this.time.hour += (step / DAY_SECONDS) * 24 * (this.laws.skyDaySpeed || 1);
      if (this.time.hour >= 24) {
        this.time.hour -= 24;
        this.time.day++;
      }
    }
    // Seasons are long by default (a dozen years each); the law sets how many.
    const seasonYears = this.laws.weatherSeasonLength || SEASON / YEAR_SECONDS;
    this.time.seasonYears = seasonYears;
    this.time.season = this.laws.weatherSeasons ? (0.5 + this.time.total / (seasonYears * YEAR_SECONDS)) % 4 : 1.5;
    this.time.seasonName = SEASONS[Math.floor(this.time.season) % 4];
    this.ages.tick();
    for (const s of this.simSystems) s.tick?.(step);
  }

  // Simulate quickly without rendering (for screenshots / tests).
  fastForward(seconds, step = TICK) {
    const n = Math.ceil(seconds / step);
    for (let i = 0; i < n; i++) {
      this.tick(step);
      if (i % 30 === 0) this.world.flushDirty();
    }
    this.world.flushDirty();
  }

  // draw = false on a held frame (the GPU is still drawing the last one): the
  // simulation, input, camera, interface and audio still run, so live play
  // keeps its pace on a slow GPU; the scene's renderers and the draw wait for
  // the next drawn frame, which gets the time held since (capped as before).
  frameStep(dt, draw = true) {
    this.time.realTime += dt;
    // (game.saveHold: the world holds still while a save is written)
    if (!this.paused && !this.saveHold) {
      this._acc += dt * this.speed;
      // Budget simulation by wall-clock time, not tick count, so high game
      // speeds on slow machines degrade gracefully (the sim runs slower than
      // requested) instead of spiralling into ever-longer frames.
      const budgetMs = this.simBudgetMs ?? 9;
      // At 8x and above, take coarser steps so the same wall-clock budget
      // covers more game time: every system integrates by step, and AI that
      // runs on accumulators simply thinks less often per game second.
      const step = TICK * Math.min(4, Math.max(1, Math.ceil(this.speed / 4)));
      this.simStep = step;
      // (round 31) A step that draws nothing (the timer's, while software GL
      // holds the animation frames back) leaves the main thread otherwise
      // idle: it runs at least three ticks, up to 25 ms, before it stops.
      // Ticks of 6-19 ms used to stop it after one. When the budget runs out
      // the backlog is kept, up to half a second of game time, for the next
      // step (it used to be cut to one tick, so live play under software GL
      // ran at 0.7x real time); a drawn frame keeps its own budget.
      const minTicks = draw ? 1 : 3;
      const hardMs = draw ? budgetMs : Math.max(budgetMs, 25);
      const t0 = performance.now();
      let n = 0;
      while (this._acc >= step) {
        this.tick(step);
        this._acc -= step;
        n++;
        const el = performance.now() - t0;
        if (el > hardMs || (el > budgetMs && n >= minTicks)) {
          this._acc = Math.min(this._acc, Math.max(step, 0.5 * this.speed)); // cap the backlog
          break;
        }
      }
    }
    this.input.update(dt);
    this.cameraRig.update(dt);
    const rig = this.cameraRig;
    const v = this.view;
    v.dist = rig.cur.dist;
    v.zoom01 = Math.min(1, Math.max(0, (rig.cur.dist - rig.minDist) / Math.max(1, rig.maxDist - rig.minDist)));
    v.far = v.zoom01 > 0.62;
    this.world.flushDirty();
    // (round 37) where people stand, for a click that comes a moment late
    try {
      this.picker?.noteFrame?.(draw);
    } catch {}
    if (!draw) {
      this._heldDt = (this._heldDt || 0) + dt;
      for (const s of [this.ui, this.audio]) {
        try {
          s?.update?.(dt);
        } catch (err) {
          this._systemError(s, err);
        }
      }
      this.pipeline.warmPrograms?.();
      // (round 35) and to the buildings still waiting to be drawn (after a
      // fast-forward the world fills in while the GPU draws, not at 16 ms a
      // drawn frame)
      try {
        this.buildings?.idle?.();
      } catch (err) {
        this._systemError(this.buildings, err);
      }
      return;
    }
    const vdt = Math.min(0.1, dt + (this._heldDt || 0));
    const held = this._heldDt > 0;
    this._heldDt = 0;
    // Each visual system is isolated: one failing renderer must not stop the
    // frame (the rest of the world, the HUD and the camera keep running).
    for (const s of this.visualSystems) {
      try {
        // (the interface and audio already ran on the held frames)
        s.update?.(held && (s === this.ui || s === this.audio) ? dt : vdt);
      } catch (err) {
        this._systemError(s, err);
      }
    }
    this.pipeline.render(vdt);
    this.frame++;
    // (a save's thumbnail: the canvas holds the picture only until the frame ends)
    if (this._afterRender) {
      const f = this._afterRender;
      this._afterRender = null;
      try {
        f();
      } catch {}
    }
  }

  _systemError(s, err) {
    const name = s?.constructor?.name || 'system';
    const now = performance.now();
    this._sysErrAt = this._sysErrAt || {};
    if (now - (this._sysErrAt[name] || -1e9) < 5000) return; // log at most every 5 s per system
    this._sysErrAt[name] = now;
    console.error(`[${name}]`, err);
    window.__error = String(err && err.stack ? err.stack : err);
  }

  start() {
    if (this.params.ff > 0) this.fastForward(this.params.ff);
    let last = performance.now();
    // leaving the page (navigation, reload, closing the tab): stop the loop
    // and let go of the GPU context and the audio at once, so the next page
    // does not wait on this one (a page kept for the back button reloads
    // when it is shown again)
    this._onPageHide = () => this.dispose();
    this._onPageShow = (e) => {
      if (e.persisted && this.disposed) location.reload();
    };
    addEventListener('pagehide', this._onPageHide);
    addEventListener('pageshow', this._onPageShow);
    // (round 27) the earliest signs of leaving or hiding: a navigation sends
    // beforeunload before the next page is even fetched, and a hidden tab
    // draws nothing. Both stop the GPU work that is not a frame (the shader
    // warm-up) at once; beforeunload also stops drawing for a moment, so the
    // GPU side is idle by the time the next page needs it (if the page stays,
    // after a download or a cancelled navigation, the loop picks up again).
    this._onHidden = () => {
      if (document.visibilityState === 'hidden') this.pipeline?.suspend?.();
      else if (!this._leavingT) this.pipeline?.resume?.();
    };
    this._onLeaving = () => {
      this.pipeline?.suspend?.();
      clearTimeout(this._leavingT);
      this._leavingT = setTimeout(() => {
        this._leavingT = 0;
        if (!this.disposed && document.visibilityState !== 'hidden') this.pipeline?.resume?.();
      }, 3000);
    };
    addEventListener('visibilitychange', this._onHidden);
    addEventListener('beforeunload', this._onLeaving);
    const loop = (now) => {
      if (this.disposed) return;
      // Tooling hook: window.__hold = true freezes rendering so headless
      // screenshots can capture the last presented frame without starving.
      if (window.__hold) {
        last = now;
        this._raf = requestAnimationFrame(loop);
        return;
      }
      // Frame cap: power saver renders at 30 fps; fpsCap overrides.
      const cap = this.settings.fpsCap || (this.settings.powerSaver ? 30 : 0);
      if (cap > 0 && now - last < 1000 / cap - 2) {
        this._raf = requestAnimationFrame(loop);
        return;
      }
      // leaving (beforeunload, see above): nothing at all this time. The GPU
      // still drawing the last frame (software GL, a heavy frame): a held
      // frame, which runs the simulation, camera and interface but draws
      // nothing, so the GPU side never holds more than one frame
      if (this._leavingT) {
        this._raf = requestAnimationFrame(loop);
        return;
      }
      const draw = !this.pipeline.gpuBusy?.();
      // (the simulation, input and camera take up to half a second of real
      // time per animation frame, so live play keeps its pace when frames are
      // held behind a slow GPU; the scene's renderers still step at most 0.1 s
      // a drawn frame, see frameStep)
      const dt = Math.min(0.5, Math.max(0, (now - last) / 1000));
      last = now;
      try {
        this.frameStep(dt, draw);
      } catch (err) {
        console.error(err);
        window.__error = String(err && err.stack ? err.stack : err);
      }
      window.__frames = this.frame;
      this._rafAt = performance.now();
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
    // (round 29) Animation frames stop coming while the GPU side is busy with
    // a heavy frame (software GL: the browser's compositor waits on the same
    // GPU thread, 4-9 s at close zoom), although the main thread is idle.
    // Live play then advanced only with the few animation frames that came
    // (0.2x real time). While none has come for a while, a timer steps the
    // simulation, input, camera, interface and audio as a held frame does;
    // drawing stays with the animation frames. On a GPU that keeps up the
    // timer finds a recent animation frame and does nothing; a hidden tab
    // pauses as before.
    this._rafAt = performance.now();
    const pump = () => {
      if (this.disposed) return;
      this._pumpT = setTimeout(pump, 50);
      const now = performance.now();
      if (now - this._rafAt < 120 || now - last < 120) return;
      if (window.__hold || this._leavingT || document.visibilityState === 'hidden') {
        last = now;
        return;
      }
      const dt = Math.min(0.5, Math.max(0, (now - last) / 1000));
      last = now;
      try {
        this.frameStep(dt, false);
      } catch (err) {
        console.error(err);
        window.__error = String(err && err.stack ? err.stack : err);
      }
    };
    this._pumpT = setTimeout(pump, 50);
  }

  // Page teardown: stop the frame loop, free the renderer's GPU resources and
  // drop its context, and close the audio. Safe to call more than once.
  // (round 25) The context is dropped first: losing it lets the GPU side
  // discard whatever this page still had queued (shader compiles, a frame's
  // draws) at once instead of working through it before the next page can
  // draw, and every later release is then a no-op on the lost context that
  // never waits on the GPU. The shader warm-up's timers stop with the loop.
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    clearTimeout(this._pumpT);
    removeEventListener('pagehide', this._onPageHide);
    removeEventListener('visibilitychange', this._onHidden);
    removeEventListener('beforeunload', this._onLeaving);
    clearTimeout(this._leavingT);
    const P = this.pipeline;
    try {
      P?._warmCancel?.();
      const r = P?.renderer;
      if (r) {
        r.setAnimationLoop?.(null);
        (P._loseExt || r.getContext()?.getExtension?.('WEBGL_lose_context'))?.loseContext();
      }
    } catch (err) {
      /* the page is going away: nothing to report to */
    }
    try {
      P?.destroyComposer?.();
      P?.renderer?.dispose();
    } catch (err) {
      /* as above */
    }
    try {
      const ctx = this.audio?.ctx;
      if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
    } catch (err) {
      /* as above */
    }
  }

  // Aggregate inspector information under a picked point. Each system may
  // implement inspect(hit) -> {priority, title, subtitle?, stats?:[[k,v]], unit?, building?} | null
  inspect(hit) {
    const results = [];
    for (const s of this.allSystems) {
      const r = s.inspect?.(hit);
      if (r) results.push(r);
    }
    results.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    return results;
  }

  // Aggregate world statistics: each system may implement stats() -> {key: value}
  stats() {
    const out = {};
    for (const s of this.allSystems) Object.assign(out, s.stats?.() || {});
    return out;
  }
}
